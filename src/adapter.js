/**
 * 平台适配层
 *
 * 目的：让 game.js 一份代码同时跑在两个环境
 *   1. 微信小游戏（有全局 wx）
 *   2. 普通浏览器（没有 wx，用 DOM + localStorage 模拟）
 *
 * 微信专有能力在浏览器里全部降级为「可玩的模拟实现」，
 * 因此浏览器版本可以用来验证玩法和手感，但不能验证真实广告/分享。
 */

const IS_WX = typeof wx !== 'undefined'

/**
 * 时钟：默认系统时间。
 * 批量模拟会把它替换成虚拟时钟，让投放冷却、免死保护这些时间判定可控。
 */
function now () { return Date.now() }

/** 创建画布：微信用系统画布，浏览器用页面里的 <canvas id="game"> */
function createCanvas () {
  if (IS_WX) return wx.createCanvas()
  const c = document.getElementById('game')
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  c.width = 750 * dpr    // 逻辑宽固定 750，物理像素按 dpr 放大保证清晰
  c.height = 1200 * dpr
  return c
}

/** 离屏画布（精灵缓存用）。环境不支持时返回 null，调用方要能降级 */
function createOffscreen (w, h) {
  let c = null
  try {
    if (IS_WX && wx.createCanvas) c = wx.createCanvas()        // 首次之后调用即离屏画布
    else if (typeof document !== 'undefined' && document.createElement) {
      c = document.createElement('canvas')
    }
  } catch (e) { c = null }
  if (!c) return null
  c.width = w
  c.height = h
  return c
}

/**
 * 主画布分辨率。
 *
 * **小游戏的主画布默认按逻辑像素创建**（375pt 的屏 → canvas.width = 375），
 * 铺到物理屏上就是「半分辨率拉伸」，看着发虚 —— 这是本项目真机发糊的根因。
 * 这里按 pixelRatio 放大，但**卡上限 maxDpr**（默认 2）：分辨率翻倍 = 填充量翻 4 倍，
 * 扁平色块的美术在 2 倍下已经看不出锯齿，再高只是白烧 GPU（掉帧换清晰不划算）。
 *
 * 浏览器里画布尺寸由页面 CSS 决定，这里不动。
 * 返回实际采用的尺寸信息，供调用方记录/排查。
 */
function setupCanvas (canvas, maxDpr) {
  if (!IS_WX || !canvas) return null
  let info = null
  try { info = windowInfo() } catch (e) { info = null }
  if (!info || !info.windowWidth) return null
  const dpr = Math.min(info.pixelRatio || 1, maxDpr || 2)
  const w = Math.round(info.windowWidth * dpr)
  const h = Math.round(info.windowHeight * dpr)
  if (canvas.width !== w || canvas.height !== h) {
    // 改画布尺寸会清空内容并重置部分状态（含 transform），必须重新 measure + layout
    canvas.width = w
    canvas.height = h
  }
  return { width: w, height: h, dpr: dpr, windowWidth: info.windowWidth, windowHeight: info.windowHeight }
}

/** 把浏览器事件的坐标换算到画布物理像素坐标 */
function toCanvasPoint (canvas, e) {
  const r = canvas.getBoundingClientRect()
  return {
    clientX: (e.clientX - r.left) * (canvas.width / r.width),
    clientY: (e.clientY - r.top) * (canvas.height / r.height)
  }
}

/**
 * 绑定触摸/指针事件。
 *
 * 回调收到的对象统一为
 *   { touches:[{id,clientX,clientY}], changedTouches:[{id,clientX,clientY}] }
 *
 * **必须带 id 且必须给出全部在屏手指**：
 * 进化模式是「左手按住方向 + 右手点跳/冲」的双指玩法。原实现只把 touches[0]
 * 交出去，于是第二根手指的事件被当成第一根的位置处理（跳/冲永远按不动），
 * 而且任何一根抬起都会把所有键一起松开。id 用来标识「是哪根手指」，
 * 游戏侧才能把每根手指各自认领到一个按键上。
 */
function bindTouch (canvas, h) {
  if (IS_WX) {
    /**
     * 微信给的触摸坐标是**逻辑像素**（0..windowWidth），而画布可能是按 pixelRatio
     * 放大过的物理像素 —— 不换算的话，画布一放大，点击位置就整体偏到左上角去。
     * 这里统一换算到「画布像素」，game.js 那边就能一直用 `/ scale` 不变。
     */
    const toCanvas = (e) => {
      let ww = 0
      try {
        const info = windowInfo()
        ww = (info && info.windowWidth) || 0
      } catch (err) { ww = 0 }
      const k = ww ? canvas.width / ww : 1
      if (!e) return e
      const conv = (t) => (t
        ? { id: t.identifier === undefined ? 0 : t.identifier, clientX: t.clientX * k, clientY: t.clientY * k }
        : t)
      return {
        touches: Array.prototype.map.call(e.touches || [], conv),
        changedTouches: Array.prototype.map.call(e.changedTouches || [], conv)
      }
    }
    wx.onTouchStart((e) => h.start(toCanvas(e)))
    wx.onTouchMove((e) => h.move(toCanvas(e)))
    wx.onTouchEnd((e) => h.end(toCanvas(e)))
    return
  }

  // 浏览器：pointer 事件天然带 pointerId，用它当手指 id。
  // 自己维护一份「当前在屏指针表」，这样每次派发都能给出全部手指
  // （pointer 事件本身只带当前这一根，游戏侧会以为其他手指松开了）。
  const live = new Map()
  const snap = () => {
    const out = []
    live.forEach((v, id) => out.push({ id, clientX: v.x, clientY: v.y }))
    return out
  }
  const one = (id) => {
    const v = live.get(id)
    return v ? [{ id, clientX: v.x, clientY: v.y }] : []
  }
  const mk = (which) => (e) => {
    e.preventDefault()
    const p = toCanvasPoint(canvas, e)
    // 先记下这一根的位置再动表：end 会把 id 删掉，删完再取就取不到了
    const changed = one(e.pointerId).length
      ? one(e.pointerId)
      : [{ id: e.pointerId, clientX: p.clientX, clientY: p.clientY }]
    if (which === 'end') live.delete(e.pointerId)
    else live.set(e.pointerId, { x: p.clientX, y: p.clientY })
    h[which]({ touches: snap(), changedTouches: changed })
  }
  canvas.addEventListener('pointerdown', mk('start'))
  canvas.addEventListener('pointermove', mk('move'))
  canvas.addEventListener('pointerup', mk('end'))
  canvas.addEventListener('pointercancel', mk('end'))
  // 页面失焦/切走时可能收不到 pointerup，兜底清空，避免「按键卡住一直跑」
  const clearAll = () => {
    const ids = []
    live.forEach((v, id) => ids.push(id))
    live.clear()
    if (!ids.length) return
    h.end({ touches: [], changedTouches: ids.map((id) => ({ id, clientX: -1, clientY: -1 })) })
  }
  // 页面失焦/切走时可能收不到 pointerup，兜底清空，避免「按键卡住一直跑」。
  // 两个都要判存在：单测里的 document/window 是极简桩，不一定有 addEventListener。
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('blur', clearAll)
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => { if (document.hidden) clearAll() })
  }
}

/**
 * 窗口尺寸变化（旋屏 / 分屏 / 折叠屏展开）。
 * 画布尺寸跟着变，必须重算 scale / ground 并重排布局，否则整屏错位。
 */
function bindResize (cb) {
  if (typeof cb !== 'function') return
  if (IS_WX) {
    if (wx.onWindowResize) wx.onWindowResize(() => cb())
    return
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('resize', () => cb())
  }
}

/** 键盘操作（仅浏览器，方便电脑上试玩） */
function bindKeys (h) {
  if (IS_WX) return
  const down = (e) => {
    // 长按会持续重复触发 keydown，对「按住移动」这类操作要忽略重复事件
    if (e.repeat) return
    const k = e.key.toLowerCase()
    const goLeft = () => { if (h.left) h.left(); if (h.leftDown) h.leftDown(); e.preventDefault() }
    const goRight = () => { if (h.right) h.right(); if (h.rightDown) h.rightDown(); e.preventDefault() }
    const goJump = () => { if (h.jumpDown) h.jumpDown(); e.preventDefault() }

    // 进化模式：↑ / W / 空格 = 跳，← → / A D = 走
    if (e.key === 'ArrowLeft' || k === 'a') goLeft()
    else if (e.key === 'ArrowRight' || k === 'd') goRight()
    else if (e.key === 'ArrowUp' || k === 'w') goJump()
    // ↓ / S：方块模式的软降（其它模式没有用途，回调判空即可）
    else if (e.key === 'ArrowDown' || k === 's') { if (h.down) h.down(); e.preventDefault() }
    else if (e.key === 'Escape' || k === 'p') { if (h.pause) h.pause(); e.preventDefault() }
    else if (e.code === 'Space' || e.key === 'Enter') { if (h.action) h.action(); goJump() }
    else if (k === '1' || k === '2' || k === '3') { if (h.item) h.item(parseInt(k, 10) - 1) }
    // 进化模式冲刺：Shift 或 J
    else if (e.key === 'Shift' || k === 'j') { if (h.dashDown) h.dashDown(); e.preventDefault() }
  }
  const up = (e) => {
    const k = e.key.toLowerCase()
    if (e.key === 'ArrowLeft' || k === 'a') { if (h.leftUp) h.leftUp(); e.preventDefault() }
    else if (e.key === 'ArrowRight' || k === 'd') { if (h.rightUp) h.rightUp(); e.preventDefault() }
    else if (e.key === 'ArrowUp' || k === 'w') { if (h.jumpUp) h.jumpUp(); e.preventDefault() }
    else if (e.code === 'Space' || e.key === 'Enter') { if (h.jumpUp) h.jumpUp(); e.preventDefault() }
    else if (e.key === 'Shift' || k === 'j') { if (h.dashUp) h.dashUp(); e.preventDefault() }
  }
  window.addEventListener('keydown', down)
  window.addEventListener('keyup', up)
}

// ---------- 上线配置（提审前必改） ----------
/**
 * 广告位表 —— **一个场景一个 adUnitId**，别让多个入口共用一个位。
 *
 * 2026-11-08 后台「流量主 → 广告位管理」已建并开启 8 个，全部接入：
 *   激励广告 tab
 *     revive   激励-复活与体力   adunit-f5f230d1e7011059
 *     energy   增加5点体力       adunit-47bec31ae090e5c6
 *     checkin  签到双倍           adunit-6f50af9a594b7ba8
 *     gacha    免费单抽           adunit-c9aacfbb0cb66084
 *     clear    结算翻倍           adunit-358e09272b5ca580
 *     item     道具补给           adunit-572f1e5cf9c061e2
 *   插屏广告 tab
 *     interstitial  局间休息      adunit-76e5874dd6e98edb
 *   原生模板广告 tab（模式：优选）
 *     custom   奖励中心           adunit-76f8b0c38ccbaa14
 *
 * 想临时停某个场景就把那一行的 ID 清空：入口会自动隐藏 / 退回免费，
 * 不用改第二处。**ID 必须与后台完全一致**，一个字符错就是拉不到广告。
 *
 * ⚠️ 隐私文案是硬编码的 6 行，改动广告类型（新增 Banner / 去掉插屏）时
 *    必须同步改 PRIVACY_TEXT 第 4、5 行，否则提审按虚假陈述驳回。
 *    测试里「隐私文案按已接广告类型如实列全」专门守这条。
 *
 * AD_UNITS / AD_ENABLED 必须定义在 PRIVACY_TEXT 之前，否则隐私文案
 * 按开关切换时会踩 const 的暂时性死区（ReferenceError）。
 */
const AD_UNITS = {
  revive: 'adunit-f5f230d1e7011059',        // 激励 · 死亡页看广告复活
  energy: 'adunit-47bec31ae090e5c6',        // 激励 · 体力不足 +5
  checkin: 'adunit-6f50af9a594b7ba8',       // 激励 · 签到双倍领取
  gacha: 'adunit-c9aacfbb0cb66084',         // 激励 · 奖盘每天免费单抽（5 次）
  clear: 'adunit-358e09272b5ca580',         // 激励 · 结算抽奖券翻倍
  item: 'adunit-572f1e5cf9c061e2',          // 激励 · 局内道具补给
  interstitial: 'adunit-76e5874dd6e98edb',  // 插屏 · 局间休息（被动展示）
  custom: 'adunit-76f8b0c38ccbaa14'        // 原生模板 · 奖励中心页底
}
/**
 * 场景别名：**一个后台广告位可以在多个入口复用**。
 *
 * 微信的广告位是「一个 adunit-xxx 一个统计口径」，但并没有限制一个位只能
 * 出现在一处。所以「入口多了要不要重新建位」这件事，正确答案是：
 *   · 想立刻上线 → 复用已有的位（下面的 AD_ALIAS），先跑起来；
 *   · 想分开看每个入口的 eCPM → 去后台建独立位，把 ID 填进 AD_UNITS 同名 key，
 *     别名会被自动覆盖，**代码一处都不用改**。
 *
 * ⚠️ 别名只能指向**同类型**的位：激励 → 激励，插屏 → 插屏。
 *    把激励场景指到原生模板位上，createRewardedVideoAd 会直接报错。
 */
const AD_ALIAS = {
  reviveExtra: 'revive',   // 激励 · 复活次数用尽后追加一次（含方块模式清底 3 行）
  bite: 'item',            // 激励 · 方块模式「再吃一小口」次数用尽后补 1 次
  quest: 'clear',          // 激励 · 每日任务双倍领取
  energyTop: 'energy'      // 激励 · 主菜单体力胶囊点击 +5
}
/** 兼容旧引用：主激励位 = 复活位 */
const AD_UNIT_ID = AD_UNITS.revive
/** 是否接入了任意激励广告（激励位全空 = 所有入口免费放行） */
const AD_ENABLED = !!(AD_UNITS.revive || AD_UNITS.energy || AD_UNITS.checkin || AD_UNITS.gacha || AD_UNITS.clear || AD_UNITS.item)

/**
 * 取场景实际使用的 adUnitId：先看独立位，再回落到别名位，都没有返回空串。
 * 所有对外接口（showAd / adEnabled）都必须走这里 —— 各自读 AD_UNITS[scene]
 * 会让「独立位填了却仍走别名」这种错只在某个入口上出现，很难查。
 */
function adUnitIdOf (scene) {
  return AD_UNITS[scene] || AD_UNITS[AD_ALIAS[scene]] || ''
}

/** 单个场景是否真的接了广告 —— 决定该入口要不要显示 / 写明「看广告」 */
function adEnabled (scene) {
  // 插屏与原生模板不参与别名：它们不是「点了才发奖」的入口，
  // 调用方一律直接读 AD_UNITS.interstitial / AD_UNITS.custom。
  if (scene === 'interstitial' || scene === 'custom') return false
  return !!adUnitIdOf(scene)
}

/** 游戏版本号，显示在「关于」页，提审时与后台填写的版本号保持一致 */
const GAME_VERSION = '1.0.0'

/**
 * 游戏名。**必须与后台注册的小游戏名、软著上的软件名完全一致**，
 * 三处不一致会直接导致备案/提审被驳回。改这里就全改了（菜单、关于页、分享、导出文件名）。
 */
const GAME_NAME = '让我再吃一小口'

/**
 * 隐私协议正文 —— 已接入激励视频 / 插屏 / 原生模板三类微信广告，必须与线上行为一致。
 * ⚠️ 隐私弹窗按 26px / 行距 44 / 6 行排版（第 7 行会撞到下方按钮说明），
 *    改文案时**不要超过 6 行**，单控制在 24 字以内（750 逻辑宽居中不溢出）。
 * ⚠️ 插屏是「一局结束返回菜单」时被动展示，不能写成「仅主动点入口时出现」；
 *    原生模板是奖励中心的静态横条，一样要列出来。三类缺一个就是虚假陈述。
 */
const PRIVACY_TEXT = [
  '成绩与关卡进度只保存在你本机，',
  '本游戏不主动收集或上传你的个人信息。',
  '微信广告平台可能使用设备信息投放广告。',
  '不含内购付费；含激励视频、插屏与',
  '原生模板广告，插屏在局间被动展示。',
  '仅主动点「保存战绩图」才申请相册权限。'
]

// ---------- 存储 ----------
function _get (key) {
  try {
    if (IS_WX) return wx.getStorageSync(key)
    const v = localStorage.getItem(key)
    return v === null ? '' : JSON.parse(v)
  } catch (e) { return '' }
}

function _set (key, value) {
  try {
    if (IS_WX) wx.setStorageSync(key, value)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch (e) {}
}

/** 删除一项存储。「恢复默认键位」要靠它真正把记录抹掉，而不是写一个 null 占位 */
function _del (key) {
  try {
    if (IS_WX) wx.removeStorageSync(key)
    else localStorage.removeItem(key)
  } catch (e) {}
}

function getBest () {
  const v = _get('merge_best')
  return typeof v === 'number' ? v : 0
}

function saveBest (v) { _set('merge_best', v) }

function getNick () {
  const v = _get('merge_nick')
  return typeof v === 'string' && v ? v : '玩家'
}

function setNick (v) { _set('merge_nick', v) }

function loadBoard () {
  const v = _get('merge_board')
  return Array.isArray(v) ? v : []
}

function saveBoard (list) { _set('merge_board', list) }

/** 星星：完成任务获得，用于局外解锁永久能力 */
function getStars () {
  const v = _get('merge_stars')
  return typeof v === 'number' && v >= 0 ? v : 0
}

function saveStars (v) { _set('merge_stars', v) }

/**
 * 局外成长库存：已解锁技能 / 皮肤、装备位、额外道具、首通领奖记录、签到状态。
 *
 * **原样存取，不做校验** —— 校验统一放在 skills.normalizeInventory 里。
 * 理由是：这里只负责「把对象存进去、把对象拿出来」，一旦两处都做兼容处理，
 * 以后加字段就会出现「adapter 放行 / skills 拒绝」这种两边不一致的难查 bug。
 * 读回来永远可能是任意脏数据，调用方必须先 normalize 再用。
 */
function getInventory () {
  const v = _get('merge_inv')
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : null
}

function saveInventory (obj) { _set('merge_inv', obj) }

// ---------- 关卡进度 / 每日挑战 ----------
/** 已通关到第几关（1 起；0 = 一关没过） */
function getLevelProgress () {
  const v = _get('merge_progress')
  return typeof v === 'number' && v >= 0 ? v : 0
}

function saveLevelProgress (v) { _set('merge_progress', v) }

/** 每日挑战成绩：{ '20260923': [{nick,score,ts}] } */
function loadDaily () {
  const v = _get('merge_daily')
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {}
}

function saveDaily (obj) { _set('merge_daily', obj) }

/** 关卡星级：{ '0': 3, '1': 2, ... } key 是关卡序号 */
function getLevelStars () {
  const v = _get('merge_level_stars')
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {}
}

function saveLevelStars (obj) { _set('merge_level_stars', obj) }

/**
 * 进化模式虚拟键位（玩家自定义）。
 *
 * 存的是 `{ scale, left:{x,dy}, right:{x,dy}, jump:{x,dy}, dash:{x,dy} }`：
 *   x  —— 逻辑横坐标（画布逻辑宽固定 750，换设备也不会变）
 *   dy —— 相对**地面**的纵向偏移，不是绝对 y。屏幕高度随机型变，
 *         存绝对值换台手机就飘到屏幕外了；存相对地面的偏移永远贴着跑道底。
 * `scale` 是整体缩放（0.7~1.6），照顾不同手型的手机。
 *
 * 没自定义过时返回 ''（调用方当作「用默认布局」）。
 */
function getEvoKeys () {
  const v = _get('merge_evo_keys')
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : ''
}

function saveEvoKeys (obj) {
  if (!obj) { _del('merge_evo_keys'); return }
  _set('merge_evo_keys', obj)
}

/**
 * 体力（{ v: 当前点数, t: 计时锚点毫秒 }）。
 *
 * 单独存一个 key：体力是**随时间自愈的资源**，语义上既不是存档进度（merge_inv）
 * 也不是设备偏好（merge_audio）。混进库存会让「清档」变成「清档还送体力」，
 * 混进设置则会让换号登录后体力凭空消失。
 *
 * 只存快照、不存恢复结果 —— 恢复在读取时用 `energy.js` 的 tick 实时算，
 * 这样改系统时间、离线三天再回来都能自愈。
 */
function getEnergy () {
  const v = _get('merge_energy')
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : null
}

function saveEnergy (obj) {
  if (!obj) { _del('merge_energy'); return }
  _set('merge_energy', obj)
}

/**
 * 音频设置（音效开关 / 音乐开关）。
 *
 * 单独存一个 key 而不是塞进库存（merge_inv）：音频是**设备级偏好**，
 * 跟存档无关 —— 清档重来、换号登录，玩家的静音习惯都该保留。
 * 另外库存是游戏逻辑数据，让它跟音量混在一起只会让两边都难维护。
 */
function getAudioSettings () {
  const v = _get('merge_audio')
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v : null
}

function saveAudioSettings (obj) {
  if (!obj) { _del('merge_audio'); return }
  _set('merge_audio', obj)
}

/**
 * 隐私协议是否已同意（1 = 已同意）。未同意时首屏弹出协议层。
 *
 * 带一层缓存：首屏渲染每帧都会问一次「能不能放广告」，而 `wx.getStorageSync`
 * 是同步 IO —— 60 次/秒的读没有必要。真正会改这个值只有 setPrivacy / clearPrivacy
 * 两个入口，写的时候顺手把缓存冲掉，所以缓存不会读到过期值。
 */
let _privacyCache = null
function getPrivacy () {
  if (_privacyCache === null) _privacyCache = (_get('merge_privacy') === 1)
  return _privacyCache
}

function setPrivacy () { _privacyCache = true; _set('merge_privacy', 1) }

/**
 * 撤回同意（把标记删掉，下次启动重新弹协议）。
 *
 * 为什么必须有这个入口：《个人信息保护法》第 15 条要求「撤回同意的途径」，
 * 微信侧也要求隐私弹窗不能只有「同意」一条路。只做「同意」在审核里属于硬伤。
 * 注意这里必须用 _del 而不是 _set(0)：_get 用 `v === 1` 判断，
 * 存 0 在微信端本来也能读成 false，但删除语义更干净（不留一条"已处理过"的记录）。
 */
function clearPrivacy () { _privacyCache = false; _del('merge_privacy') }

/**
 * 微信官方隐私授权（和上面那个本地标记是两回事，别混）
 *
 * `getPrivacy/setPrivacy` 只管「我们自己的协议页有没有点过同意」，是本地 storage。
 * 但微信从 2.32.3 起，凡是涉及用户信息的接口（好友关系链 getFriendCloudStorage、
 * 昵称头像、位置等）都要求先过**官方隐私授权**：后台「用户隐私保护指引」里声明过的
 * 数据项，调用时会走 onNeedPrivacyAuthorization / requirePrivacyAuthorize。
 *
 * 好友排行榜正是被这一层卡住的典型：本地协议页点过「同意」≠ 授权了「微信朋友信息」，
 * getFriendCloudStorage 照样 fail（错误码 1026，errMsg 里带 privacy 字样），
 * 而开放数据域把 fail 当成「没有好友」画成空列表 —— 看起来就是「排行榜用不了」。
 *
 * 这里只做一件事：主动申请（requirePrivacyAuthorize）。没有注册
 * onNeedPrivacyAuthorization 时，微信会弹官方默认弹窗；老基础库没有这个 API
 * 就直接回调失败，由调用方决定怎么提示。
 *
 * 注意：无论成功失败都必须回调，否则调用方会卡在「等授权」上永远不画东西。
 */
function requirePrivacy (cb) {
  const done = (ok, res) => { try { if (cb) cb(ok, res) } catch (e) {} }
  if (!IS_WX) return done(false, { errMsg: 'not wechat' })
  if (!wx.requirePrivacyAuthorize) return done(false, { errMsg: 'api not supported' })
  try {
    wx.requirePrivacyAuthorize({
      success: (res) => done(true, res),
      fail: (err) => done(false, err)
    })
  } catch (e) {
    done(false, e)
  }
}

/** 上一次托管数据上报的结果（'ok' 或错误串），给诊断信息用 */
function cloudUploadState () {
  const err = _get('merge_cloud_err')
  if (err) return '未写入：' + err
  const ok = _get('merge_cloud_ok')
  return (ok === undefined || ok === null) ? '未上报' : ('已写入 ' + ok)
}

/**
 * 新手教学完成标记 —— **按模式各记一次**。
 *
 * 五种模式的玩法完全不同（合成 / 无尽 / 每日 / 跑跳吃 / 方块），
 * 全局只记一个「学过」等于：玩家在关卡模式看过投放水果，进跑跳吃就再也没人教他
 * 怎么走路，进方块模式也不知道能旋转。所以每个模式各留一个 key。
 *
 * ⚠️ level 必须继续用老的 `merge_tutorial`，不能改成 `merge_tutorial_level`：
 * 老玩家已经存了 `merge_tutorial=1`，换 key 会让所有老玩家重看一遍关卡教学。
 */
const TUTORIAL_KEY = {
  level: 'merge_tutorial',
  endless: 'merge_tutorial_endless',
  daily: 'merge_tutorial_daily',
  evolve: 'merge_tutorial_evolve',
  block: 'merge_tutorial_block'
}

/**
 * 未知模式回落到自己的 key：宁可多记一条，也不能和别的模式共用状态。
 * 不传模式时按 level 处理 —— 老的 `getTutorial()` 调用点都是关卡模式的，
 * 这里必须回落到 `merge_tutorial` 而不是 `merge_tutorial_level`，
 * 否则老存档里已有的 `merge_tutorial=1` 读不到，老玩家会被重新教一遍。
 */
function tutorialKey (mode) {
  const m = mode || 'level'
  return TUTORIAL_KEY[m] || ('merge_tutorial_' + m)
}

/**
 * 该模式的新手教学是否已完成。
 *
 * 「看过全部 / 点了跳过」都算做完 —— 玩家明确表示不想看就别再烦他；
 * 反过来中途退出（没走完也没点跳过）不写标记，下次进来重头讲，这是合理的。
 */
function getTutorial (mode) {
  return _get(tutorialKey(mode)) === 1
}

function setTutorial (mode) { _set(tutorialKey(mode), 1) }

/**
 * 抹掉某个模式（不传 = 全部）的教学记录，供「关于 → 重看教学」用。
 *
 * 一律清空而不是只清 level：玩家点「重看教学」的意图是「我想再过一遍所有引导」，
 * 结果只重置了关卡模式，另外四个模式仍然认为自己学过了 —— 他会以为按钮坏了。
 */
function clearTutorial (mode) {
  if (mode) { _del(tutorialKey(mode)); return }
  for (const k of Object.keys(TUTORIAL_KEY)) _del(TUTORIAL_KEY[k])
}

/**
 * 上报分数到微信关系链（好友排行榜的数据源）
 *
 * 注意：好友榜的**展示**必须在「开放数据域」里完成 —— 那是一个独立的
 * JS 运行环境，拿不到主域数据，只能读 wx.getFriendCloudStorage 返回的
 * 托管数据，并用自己的 canvas 绘制。开放数据域目录需要在 game.json 里声明
 * openDataContext，已实现在 `openDataContext/index.js`。
 * 浏览器环境没有开放数据域，主域会提示「需在微信中查看」。
 * 浏览器环境下降级为 no-op，成绩仍进本机榜。
 */
/**
 * 上报成绩到微信托管数据（好友排行榜的数据源）
 *
 * 微信的规则很直白：**只有被 setUserCloudStorage 写过数据的用户，才会被视为
 * 「玩过这个游戏」，才会出现在好友的 getFriendCloudStorage 返回里**。
 * 所以这一步失败 = 自己在别人的榜上永远消失，比分数不准严重得多。
 *
 * 因此 fail 不再静默吞掉：记一条 errMsg 到 storage，供「诊断信息」带走，
 * 用户反馈「排行榜没有我」时能直接看出是隐私没授权还是接口报错。
 */
function submitScore (score, mode) {
  if (!IS_WX || !wx.setUserCloudStorage) return
  const s = Math.max(0, Math.floor(Number(score) || 0))
  const KVDataList = [
    { key: 'score', value: String(s) },
    { key: 'mode', value: String(mode == null ? 0 : mode) },
    // 微信「搜索 / 社交组件 / 服务通知」里的排行榜**只认官方规范格式**：
    //   { wxgame: { score: <整数>, update_time: <秒级时间戳> } }
    // 后台「游戏能力地图 - 社交能力 - 微信排行榜配置」里填的「排行榜唯一标识」
    // 就是这里的 key（rank）。两个坑：
    //   ① score 必须是**数字**，写成字符串 123 游戏大厅不显示（官方文档原话）；
    //   ② update_time 单位是**秒**，用毫秒会被判成几万年后的数据直接过滤。
    // 游戏内好友榜仍然读上面那条纯数字串的 score，两条并存互不影响 ——
    // 改成 JSON 会让 ODC 里 parseInt('{"wxgame":…') 直接变 0，整个榜全 0 分。
    { key: 'rank', value: JSON.stringify({
      wxgame: { score: s, update_time: Math.floor(Date.now() / 1000) }
    }) }
  ]
  // 邀请关系必须跟着成绩一起上报：邀请人是靠读**好友**的托管数据来反查的，
  // 没有这两条 key，好友那边永远统计不到「有人是我邀请来的」。
  // 只在真有邀请来源时写 —— 自然进入的玩家不该在云存储里留任何可被反查的标记。
  const myInviter = invitedBy()
  if (myInviter) {
    KVDataList.push({ key: 'invite_by', value: myInviter })
    if (inviteDone()) KVDataList.push({ key: 'invite_done', value: '1' })
  }
  try {
    wx.setUserCloudStorage({
      KVDataList: KVDataList,
      success: () => { _set('merge_cloud_ok', s) },
      fail: (err) => {
        _set('merge_cloud_err', String((err && (err.errMsg || err.message)) || 'unknown'))
      }
    })
  } catch (e) {
    _set('merge_cloud_err', String(e && e.message ? e.message : 'throw'))
  }
}

// ---------- 小游戏系统订阅消息 ----------
/**
 * 与常见的「订阅消息」不同：**这类消息由微信自己发**。
 * 玩家被好友超越、有好友互动、游戏更新时，平台自动推一条服务通知，
 * 不需要服务端、不需要云函数 —— 本游戏没有后端，这是唯一能做的召回能力。
 *
 * 文档原文：「系统订阅消息只需要订阅一次，永久有效」。
 * 支持类型（基础库 2.9.4+）：
 *   SYS_MSG_TYPE_RANK        排行榜超越提醒
 *   SYS_MSG_TYPE_INTERACTIVE 好友互动提醒
 *   SYS_MSG_TYPE_WHATS_NEW   游戏更新提醒
 *
 * **硬限制：只能在点击行为里调用**。挂在进榜/结算的自动流程里会直接失败
 * （errCode 10005 或干脆不弹），所以只能做成一颗真按钮。
 */
const SUB_TYPES = ['SYS_MSG_TYPE_RANK', 'SYS_MSG_TYPE_INTERACTIVE']

function subscribeSupported () {
  return !!(IS_WX && wx.requestSubscribeSystemMessage)
}

/**
 * @param {(state:string|null, res:any)=>void} cb
 *   state = 'accept' | 'reject' | 'ban' | null（接口不可用 / 调用失败）
 */
function subscribeSystem (cb) {
  const done = (s, res) => { try { if (cb) cb(s, res) } catch (e) {} }
  if (!subscribeSupported()) return done(null, { errMsg: 'api not supported' })
  try {
    wx.requestSubscribeSystemMessage({
      msgTypeList: SUB_TYPES,
      success (res) {
        // 返回体是**动态键**：{ errMsg, SYS_MSG_TYPE_RANK: 'accept', … }
        // 不能写死 res.SYS_MSG_TYPE_RANK —— 一次订阅多种类型时键名会变。
        let state = ''
        for (let i = 0; i < SUB_TYPES.length; i++) {
          const v = res && res[SUB_TYPES[i]]
          if (v) { state = v; break }
        }
        if (state) _set('merge_subs', state)
        done(state || null, res)
      },
      fail (err) { done(null, err) }
    })
  } catch (e) { done(null, e) }
}

/** '' = 从没订阅过；'accept' 订阅成功；'reject' 拒绝过；'ban' 被封禁 */
function subscribeState () {
  return _get('merge_subs') || ''
}

/**
 * 底部安全区高度（按设计宽度 750 换算后的逻辑单位）
 *
 * iPhone 的全面屏底部有一条 Home 指示条，如果不避开，底部道具条会被它盖住
 * 一截，玩家点不到。微信返回的是 pt，这里统一换算成 750 宽下的逻辑值。
 */
/**
 * 取窗口/设备信息（窗口尺寸、安全区、像素比）
 *
 * wx.getSystemInfoSync 已废弃（基础库 2.20.1 起拆成 getWindowInfo / getDeviceInfo /
 * getAppBaseInfo / getSystemSetting），继续用会在开发者工具里刷废弃告警，且未来
 * 可能被移除。这里优先走新 API，取不到再回退旧 API，最后回退 null，
 * 保证在很老的基础库上也不会崩。
 */
function windowInfo () {
  if (!IS_WX) return null
  try {
    if (wx.getWindowInfo) return wx.getWindowInfo() || null
  } catch (e) {}
  try {
    if (wx.getSystemInfoSync) return wx.getSystemInfoSync() || null
  } catch (e) {}
  return null
}

function safeBottom (designWidth) {
  if (!IS_WX) return 0
  try {
    const info = windowInfo()
    if (!info || !info.safeArea || !info.windowWidth) return 0
    const pt = Math.max(0, (info.windowHeight || 0) - (info.safeArea.bottom || 0))
    return pt * ((designWidth || 750) / info.windowWidth)
  } catch (e) { return 0 }
}

/**
 * 顶部安全区高度（按设计宽度 750 换算后的逻辑单位）
 *
 * 小游戏的画布是**从屏幕最顶端开始**的全屏画布，所以 y=0 就在刘海/灵动岛底下。
 * iPhone X 之后刘海深 44~59pt —— 换算到 750 设计宽就是 88~103 逻辑像素，
 * 比顶部那一排 HUD（暂停按钮在 y=20~78）还高。不避让的话，刘海机型上
 * 暂停按钮和分数会被**完全盖住**（看得见也点不到），而浏览器预览永远复现不了。
 *
 * **只认「真刘海」，不认状态栏**：没有刘海的机型 safeArea.top 也会返回状态栏高度
 * （iOS 20pt / 安卓 24pt），但本作 `showStatusBar: false`，那块区域其实能画。
 * 所以阈值取 30pt：低于它视为「没有需要避让的物理遮挡」，返回 0，
 * 让无刘海机型的布局与改动前完全一致（零回归）。
 */
const SAFE_TOP_NOTCH_PT = 30
function safeTop (designWidth) {
  if (!IS_WX) return 0
  try {
    const info = windowInfo()
    if (!info || !info.windowWidth) return 0
    let pt = 0
    if (info.safeArea && Number.isFinite(info.safeArea.top)) pt = info.safeArea.top
    else if (Number.isFinite(info.statusBarHeight)) pt = info.statusBarHeight
    if (!(pt >= SAFE_TOP_NOTCH_PT)) return 0
    return pt * ((designWidth || 750) / info.windowWidth)
  } catch (e) { return 0 }
}

/**
 * 打开右上角「转发」入口
 * 只提供分享能力，不做任何「分享得奖励」——那是审核必拒项
 *
 * ⚠️ 两个按钮必须**显式点名**：`menus` 的缺省值是 `['shareAppMessage']`，
 * 只传 `withShareTicket` 的话，右上角菜单里**根本没有「分享到朋友圈」**这一项，
 * 玩家会以为这游戏不支持朋友圈（实际是没开）。官方约束：显示 shareTimeline
 * 时必须同时显示 shareAppMessage，所以两个一起给，不能只给后者。
 *
 * 基础库 < 2.11.3 不认 menus，在 fail 回调里退回「只开好友分享」，至少不报错。
 */
function enableShare (title) {
  if (!IS_WX) return
  try {
    if (wx.showShareMenu) {
      wx.showShareMenu({
        withShareTicket: true,
        menus: ['shareAppMessage', 'shareTimeline'],
        fail: () => { try { wx.showShareMenu({ withShareTicket: true }) } catch (e) {} }
      })
    }
  } catch (e) {}
  try {
    if (wx.onShareAppMessage) {
      // 刻意不传 imageUrl：空字符串会被当成「有值」，真机上卡片可能缺图；
      // 字段缺省时微信自动用当前游戏画面截图，比塞一个空路径稳。
      wx.onShareAppMessage(() => ({ title: title || GAME_NAME }))
    }
  } catch (e) {}
  // 朋友圈：官方 Beta，**仅 Android** 支持（iOS 和开发者工具里根本没有这个 API），
  // 所以这里必须静默跳过，不能因为没有它就影响好友分享。
  try {
    if (wx.onShareTimeline) {
      wx.onShareTimeline(() => ({ title: title || GAME_NAME }))
    }
  } catch (e) {}
}

// ---------- 开放页面（OPENLINK）：评价与推荐 / 游戏圈推荐 ----------
/**
 * 从基础库 3.6.7 起，小游戏可以用 `wx.createPageManager()` 拉起微信内置的各种
 * 活动与功能页面；**具体拉起哪一个，完全由 openlink 决定**。项目里现在用到两个：
 *
 *   · 评价与推荐：玩家公开表示「这游戏不错」，内容会出现在发现-小程序 / 搜索结果，
 *     并参与评分。和转发是两回事 —— 转发要选人，推荐不用。
 *   · 游戏圈推荐（= 官方社区里说的「推荐到游戏中心」）：玩家推荐后，内容会作为
 *     好友动态出现在「发现-游戏」、游戏圈的「朋友」tab、「找朋友推荐的游戏」专题卡。
 *
 * 两者是同一个 API，只是 openlink 不同，所以下面的会话逻辑**只写一份**：
 * 这套状态机踩过的坑（连点、回调被覆盖、没有 on 事件时的降级）对两个能力完全一样，
 * 复制一份就会变成「一个修了另一个没修」。
 *
 * 三条硬约束，都是官方文档原文：
 *  ① 「官方不提倡使用道具奖励刺激用户推荐」—— 所以这里**不产生任何游戏内收益**，
 *     连一句「推荐可得 XX」的文案都不许写。给奖励属于诱导行为。
 *  ② 组件是**原生全屏层**，盖在 canvas 之上。打开时必须自己挂起 BGM，
 *     否则原生层下面还在放歌，玩家会以为游戏卡死了。
 *  ③ 老基础库没有 `createPageManager`：必须静默降级，绝不能因为「不支持」
 *     就让界面出现一颗点了没反应的死按钮。
 */

/**
 * openlink 错误码 → 人话。**这张表逐条来自官方文档**
 * 《PageManager wx.createPageManager()》的「错误码信息」一节。
 *
 * 原来是任何失败都 toast 一句「稍后再试」，结果「版本与 openlink 不匹配（-8）」
 * 和「网络抖动（-6）」在界面上完全一样 —— 一个是必死、一个是等一下就好，
 * 混在一起就只能猜。这张表是玩家反馈「推荐打不开」时最短的判断路径。
 */
const OPENLINK_ERR = {
  '0': '无异常',
  '-1': 'openlink 填写不完整或有误',
  '-2': '微信版本过低，不支持该组件',
  '-3': '当前设备暂不支持该能力',
  '-4': '组件方返回错误',
  '-5': '未知错误',
  '-6': '网络异常',
  '-7': '请求过于频繁',
  '-8': '小游戏版本与 openlink 不匹配'
}

/** 从任意形态的错误里挖出 errCode（数字 / {errCode} / "errCode: -8"） */
function openlinkErrCode (e) {
  if (e === null || e === undefined) return null
  if (typeof e === 'number') return isNaN(e) ? null : e
  if (typeof e === 'object' && e.errCode !== undefined && e.errCode !== null) {
    const n = Number(e.errCode)
    if (!isNaN(n)) return n
  }
  const m = /-?\d+/.exec(String(e.errMsg || e.message || e))
  if (!m) return null
  const n = Number(m[0])
  return isNaN(n) ? null : n
}

/** 错误码 → 带编号的人话；认不出就退回「未知原因」 */
function openlinkErrText (e) {
  const c = openlinkErrCode(e)
  if (c === null) return '未知原因'
  const t = OPENLINK_ERR[String(c)]
  return t ? ('错误码 ' + c + ' ' + t) : ('错误码 ' + c)
}

/**
 * 是不是跑在微信开发者工具里。
 *
 * 用途只有一个：`createPageManager` 拉起的是**微信内置原生页面**，
 * 开发者工具（含 PC 微信）里建不出这层原生容器 —— 官方社区里同一个问题挂着
 * （「微信小游戏 PC 上使用 createPageManager() 进入游戏圈和推荐功能不生效」，
 * 终端类型：工具）。所以工具里点「推荐」必然失败，这时该说「只能在真机用」，
 * 而不是对着一台电脑说「稍后再试」。
 */
let _isTool = null
function isDevtools () {
  if (_isTool !== null) return _isTool
  _isTool = false
  try {
    const d = wx.getDeviceInfo ? wx.getDeviceInfo() : null
    if (d && d.platform) _isTool = (d.platform === 'devtools')
  } catch (e) {}
  if (!_isTool) {
    try {
      const s = wx.getSystemInfoSync ? wx.getSystemInfoSync() : null
      if (s && s.platform) _isTool = (s.platform === 'devtools')
    } catch (e) {}
  }
  return _isTool
}

// 推荐组件 OPENLINK 常量，官方文档注明「直接复制即可，无需理解含义」
const RECOMMEND_OPENLINK = 'TWFRCqV5WeM2AkMXhKwJ03MhfPOieJfAsvXKUbWvQFQtLyyA5etMPabBehga950uzfZcH3Vi3QeEh41xRGEVFw'

/**
 * 游戏圈推荐的 openlink。**每个小游戏都不一样，没有公开的通用值**，
 * 必须去「小游戏后台 → 游戏能力地图 → 活跃/推荐 → 游戏圈推荐」或
 * 微信服务市场对应能力页里取（官方示例代码里写的是 `'----'` 占位）。
 *
 * 留空 = 判定为不可用 → 界面上**不会出现任何入口**，布局与未接入时逐像素一致。
 * 这比「先放一颗按钮、等后台开通」要好：按钮先上线而 openlink 还没拿到，
 * 玩家点下去只会看到一句「加载失败」，第一次印象就是坏的。
 */
let _GAME_CENTER_OPENLINK = ''

/** 读当前基础库版本（getAppBaseInfo 2.20.1+，更老的退回 getSystemInfoSync） */
function _sdkVersion () {
  try {
    if (wx.getAppBaseInfo) {
      const b = wx.getAppBaseInfo()
      if (b && b.SDKVersion) return String(b.SDKVersion)
    }
  } catch (e) {}
  try {
    if (wx.getSystemInfoSync) {
      const s = wx.getSystemInfoSync()
      if (s && s.SDKVersion) return String(s.SDKVersion)
    }
  } catch (e) {}
  return ''
}

/** 版本比较：a>b 返回 1，a<b 返回 -1。按段转数字，'3.10' 必须大于 '3.9' */
function _cmpVer (a, b) {
  const va = String(a).split('.')
  const vb = String(b).split('.')
  const len = Math.max(va.length, vb.length)
  for (let i = 0; i < len; i++) {
    const na = parseInt(va[i], 10) || 0
    const nb = parseInt(vb[i], 10) || 0
    if (na > nb) return 1
    if (na < nb) return -1
  }
  return 0
}

function _opErrMsg (e) {
  if (!e) return '未知错误'
  if (typeof e === 'string') return e.slice(0, 60)
  return String(e.errMsg || e.message || e).slice(0, 60)
}

/**
 * 造一个「openlink 页面」会话。
 * @param {{openlink:Function, minVersion?:string, unsetText?:string, lowText?:string}} cfg
 *   openlink 用函数而不是字符串 —— 玩家可能在后台换了 openlink，这个值要能热改。
 */
function createOpenlink (cfg) {
  const st = {
    mgr: null,          // PageManager 实例：只建一次，重复 show 复用
    loading: false,     // 预载中（连点不会重复 load）
    loaded: false,      // 预载完成
    showing: false,     // 组件正开着（防连点叠两个原生层）
    bound: false,       // 事件是否已绑（on 只能绑一次，重复绑会重复回调）
    hooks: {},          // 最近一次 show 传进来的回调（监听器统一读它，避免闭包过期）
    last: '',           // 最近一次结果，给诊断信息看
    code: null,         // 最近一次失败的错误码（官方错误码表）
    loadCbs: [],
    override: null      // 单测注入点
  }
  const link = () => { try { return (cfg.openlink && cfg.openlink()) || '' } catch (e) { return '' } }

  /** 当前环境能不能用（非微信 / 没配 openlink / 老基础库一律 false） */
  function ready () {
    if (st.override !== null) return st.override
    if (!IS_WX || typeof wx.createPageManager !== 'function') return false
    if (!link()) return false
    if (cfg.minVersion) {
      const cur = _sdkVersion()
      // 读不到版本就不拦：createPageManager 本身要求 3.6.7，能走到这里说明不算太老，
      // 真正的版本问题会由 load 的 -2 错误码明确报出来（见 state 的「打开失败」）。
      if (cur && _cmpVer(cur, cfg.minVersion) < 0) return false
    }
    return true
  }

  /** 单测注入：模拟「老基础库 / 后台没配 openlink」 */
  function setOverride (v) {
    st.override = (v === null || v === undefined) ? null : !!v
    return ready()
  }

  /** 诊断用摘要：玩家反馈「按钮没反应」时，一眼看出卡在哪一层 */
  function state () {
    if (!ready()) {
      // 三种失败要分开说，否则「推荐没反应」永远只能猜：
      // 基础库没有这个 API / 后台没配 openlink / 版本不够
      if (!IS_WX || typeof wx.createPageManager !== 'function') {
        return cfg.lowText || '不可用（基础库过低）'
      }
      if (!link()) return cfg.unsetText || '未配置 openlink'
      return cfg.lowText || '不可用（基础库过低）'
    }
    if (st.showing) return '展示中'
    const base = st.last || (st.loaded ? '已预载' : '未使用')
    // 错误码必须留在诊断里：同样的「打不开」，-6 等一下就好、-8 换了版本才能好
    return st.code === null ? base : base + '（错误码 ' + st.code + '）'
  }

  /**
   * 预加载。启动时调一次：组件要拉远端配置，不预载的话玩家点下去会先愣一下。
   * 回调一定会被调（成功/失败/不支持三条路都走），否则调用方会永远停在「等加载」。
   */
  function load (cb) {
    if (cb) st.loadCbs.push(cb)
    const flush = (ok, err) => {
      const list = st.loadCbs
      st.loadCbs = []
      for (const f of list) { try { f(ok, err) } catch (e) {} }
    }
    if (!ready()) {
      st.last = link() ? '基础库不支持' : '未配置 openlink'
      return flush(false, 'api not supported')
    }
    if (st.loaded && st.mgr) return flush(true)
    if (st.loading) return                 // 已在载，回调挂在队列里，完成时统一放
    st.loading = true

    let p
    try {
      if (!st.mgr) st.mgr = wx.createPageManager()
      p = st.mgr.load({ openlink: link() })
    } catch (e) {
      st.loading = false
      st.code = openlinkErrCode(e)
      st.last = '预载失败：' + openlinkErrText(e)
      st.mgr = null
      st.bound = false
      return flush(false, e)
    }
    const ok = () => { st.loading = false; st.loaded = true; st.code = null; flush(true) }
    const bad = (e) => {
      st.loading = false
      st.loaded = false
      st.code = openlinkErrCode(e)
      st.last = '预载失败：' + openlinkErrText(e)
      // 坏实例必须丢掉。留着的话下次点击还在同一个 PageManager 上重试，
      // -6 网络、-7 频繁这类「等一下就好」的错误会永远好不了。
      st.mgr = null
      st.bound = false
      flush(false, e)
    }
    if (p && typeof p.then === 'function') p.then(ok, bad)
    else ok()   // 旧实现不返回 Promise：先当成功，show 自己还有回调兜底
  }

  /** 绑事件（on 自基础库 3.8.6 起支持；没有就跳过，见 show 的降级注释） */
  function bind () {
    if (st.bound || !st.mgr || typeof st.mgr.on !== 'function') return
    st.bound = true
    try {
      st.mgr.on('show', () => { try { if (st.hooks.onShow) st.hooks.onShow() } catch (e) {} })
    } catch (e) {}
    try {
      st.mgr.on('destroy', (res) => {
        st.showing = false
        const isRec = !!(res && res.isRecommended)
        st.last = isRec ? '玩家已推荐' : '玩家关闭（未推荐）'
        try { if (st.hooks.onClose) st.hooks.onClose(isRec) } catch (e) {}
      })
    } catch (e) {}
    try {
      st.mgr.on('error', (err) => {
        st.showing = false
        st.code = openlinkErrCode(err)
        st.last = '打开失败：' + openlinkErrText(err)
        try { if (st.hooks.onError) st.hooks.onError(err) } catch (e) {}
      })
    } catch (e) {}
  }

  /**
   * 拉起页面。
   * @param {{onShow:Function,onClose:Function,onError:Function}} hooks
   * @returns {boolean} 是否真的发起了（false = 不支持 / 已经开着）
   */
  function show (hooks) {
    if (!ready()) return false
    // st.hooks 必须**在守卫之后**才覆盖。写在守卫之前的话，玩家连点的那一次
    // 会用一个空对象把上一次的回调冲掉 —— 组件照常打开，但关掉时 onClose
    // 再也不会触发，BGM 就永远停在那儿不再恢复（单测当场抓到的就是这个）。
    if (st.showing) return false
    st.hooks = hooks || {}
    st.showing = true

    const fail = (e) => {
      st.showing = false
      st.code = openlinkErrCode(e)
      st.last = '打开失败：' + openlinkErrText(e)
      // 同理：这次没拉起来就把实例丢掉，下次点击重建重载，
      // 而不是在一个已经废掉的 PageManager 上反复重试
      st.mgr = null
      st.loaded = false
      st.bound = false
      try { if (st.hooks.onError) st.hooks.onError(e) } catch (e2) {}
    }

    const start = () => {
      let p
      try {
        if (!st.mgr) st.mgr = wx.createPageManager()
        bind()
        p = st.mgr.show({ openlink: link() })
      } catch (e) { return fail(e) }
      const hasEvents = typeof st.mgr.on === 'function'
      if (p && typeof p.then === 'function') {
        p.then(() => {
          // 没有事件能力时听不到 destroy，就无从知道玩家何时关闭。
          // 这种情况下放开 showing，允许再次打开（宁可重复也别永久锁死）。
          if (!hasEvents) st.showing = false
        }, fail)
      } else if (!hasEvents) {
        st.showing = false
      }
    }

    if (st.loaded) start()
    // 把预载的真实错误透传下去：丢了它，界面上只剩「打不开」，
    // 而 -8（版本不匹配）和 -6（网络）的处理方式完全不同。
    else load((ok, err) => { if (ok) start(); else fail(err || 'preload failed') })
    return true
  }

  /** 销毁页面（组件自己会在玩家关闭时销毁，这个只给「强制收尾」用） */
  function destroy () {
    st.showing = false
    if (!st.mgr) return
    try { if (st.mgr.destroy) st.mgr.destroy() } catch (e) {}
  }

  return { ready, setOverride, state, load, show, destroy, link }
}

// 评价与推荐：openlink 是官方常量，恒定存在
const _recommend = createOpenlink({ openlink: () => RECOMMEND_OPENLINK })
// 游戏圈推荐：需基础库 3.7.6+（官方原文），且 openlink 要开发者自己填
const _gameCenter = createOpenlink({
  openlink: () => _GAME_CENTER_OPENLINK,
  minVersion: '3.7.6',
  unsetText: '未配置 openlink',
  lowText: '不可用（需基础库 3.7.6+）'
})

function recommendSupported () { return _recommend.ready() }
function setRecommendSupported (v) { return _recommend.setOverride(v) }
function recommendState () { return _recommend.state() }
function recommendLoad (cb) { return _recommend.load(cb) }
function recommendShow (hooks) { return _recommend.show(hooks) }
function recommendDestroy () { return _recommend.destroy() }

function gameCenterSupported () { return _gameCenter.ready() }
function setGameCenterSupported (v) { return _gameCenter.setOverride(v) }
function gameCenterState () { return _gameCenter.state() }
function gameCenterLoad (cb) { return _gameCenter.load(cb) }
function gameCenterShow (hooks) { return _gameCenter.show(hooks) }
function gameCenterDestroy () { return _gameCenter.destroy() }
/** 当前填的 openlink（诊断用；导出 getter 而不是常量，因为它是 let） */
function gameCenterOpenlink () { return _GAME_CENTER_OPENLINK }
/** 改 openlink（后台换了就改这里；传空串 = 关掉这个入口） */
function setGameCenterOpenlink (v) {
  _GAME_CENTER_OPENLINK = typeof v === 'string' ? v.trim() : ''
  return _GAME_CENTER_OPENLINK
}


// ---------- 触感反馈 ----------
/**
 * 震动。合成类游戏的爽感一半来自「手感」，没有音效时震动是最低成本的补位。
 * 做了节流：连续合成时每帧震会变成嗡嗡响，反而烦人。
 */
let _lastVibe = 0
function vibrate (type) {
  if (!IS_WX || !wx.vibrateShort) return
  const t = A_now()
  if (t - _lastVibe < 90) return
  _lastVibe = t
  try { wx.vibrateShort({ type: type || 'light' }) } catch (e) {}
}
function A_now () { return Date.now() }

// ---------- 弹窗 / 退出 / 生命周期 ----------
/**
 * 二次确认弹窗（退出游戏用）
 * @param {{title:string,content:string,onOk:Function,onCancel:Function}} o
 */
function showModal (o) {
  const ok = () => { if (o && o.onOk) o.onOk() }
  const cancel = () => { if (o && o.onCancel) o.onCancel() }
  if (IS_WX && wx.showModal) {
    wx.showModal({
      title: o.title || '提示',
      content: o.content || '',
      // 分享类弹窗必须让玩家在按下去之前就知道「这一下会把卡片发出去」，
      // 不能只写「确定」——运营规范要求分享是明确、主动的动作。
      confirmText: o.confirmText || '确定',
      cancelText: o.cancelText || '取消',
      success (r) { r && r.confirm ? ok() : cancel() },
      fail () { cancel() }
    })
    return
  }
  // 浏览器：window.confirm；无 window（测试桩）时默认确定，保证流程可跑
  let yes = true
  try {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      yes = window.confirm((o.title || '提示') + '\n' + (o.content || ''))
    }
  } catch (e) { yes = true }
  yes ? ok() : cancel()
}

/** 退出小游戏。微信走 exitMiniProgram；浏览器只能尝试关窗口 */
function exitGame () {
  if (IS_WX && wx.exitMiniProgram) {
    try { wx.exitMiniProgram() } catch (e) {}
    return true
  }
  try {
    if (typeof window !== 'undefined' && typeof window.close === 'function') window.close()
  } catch (e) {}
  return false
}

/**
 * 前后台切换。切后台必须自动暂停，否则玩家回来时水果已经堆死了；
 * 回前台要重置时钟，避免 dt 过大导致一帧穿透
 */
function bindLifecycle (h) {
  const show = () => { if (h && h.show) h.show() }
  const hide = () => { if (h && h.hide) h.hide() }
  if (IS_WX) {
    if (wx.onShow) wx.onShow(show)
    if (wx.onHide) wx.onHide(hide)
    return
  }
  try {
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) hide(); else show()
      })
    }
  } catch (e) {}
}

/**
 * 开放数据域句柄（好友排行榜）。浏览器恒为 null。
 * 主域拿不到好友数据，只能把开放数据域画好的 sharedCanvas 贴到主画布上
 */
function getOdc () {
  if (IS_WX && wx.getOpenDataContext) {
    try { return wx.getOpenDataContext() } catch (e) { return null }
  }
  return null
}

/**
 * 采样一张画布上有没有「墨」（深色像素）。
 *
 * 开放数据域把排行榜画在 sharedCanvas 上，主域只能贴图、**读不到里面的字**。
 * 真机上出现过「画布尺寸正常、drawImage 也成功，但里面只剩一条分隔线」的情况：
 * 玩家看到的就是一个纯白框，没有任何线索。这里把画布缩到 48×36 再读一遍像素，
 * 找不到几个深色点就认定「没画出东西」，由调用方补一句说明 + 一个重试入口。
 *
 * 返回 true = 有内容；false = 基本全白；null = 这个环境读不了像素（别据此下结论）。
 * 一定要给 null 留出口：iOS 上把 sharedCanvas 画进另一张画布可能污染像素源，
 * getImageData 直接抛 —— 那种时候只能当「不知道」，不能误报成「空白」。
 */
let _inkCanvas = null
function canvasHasInk (canvas) {
  if (!canvas || !IS_WX || !wx.createCanvas) return null
  try {
    if (!_inkCanvas) {
      _inkCanvas = wx.createCanvas()
      _inkCanvas.width = 48
      _inkCanvas.height = 36
    }
    const c = _inkCanvas.getContext('2d')
    if (!c || !c.getImageData) return null
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.clearRect(0, 0, 48, 36)
    c.drawImage(canvas, 0, 0, 48, 36)
    const d = c.getImageData(0, 0, 48, 36).data
    let ink = 0
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] + d[i + 1] + d[i + 2] < 600) ink++
    }
    // 纯白 + 一条 #F3E8D5 分隔线时 ink = 0；正常榜单、加载提示、失败提示都远大于 3
    return ink >= 3
  } catch (e) { return null }
}

// ---------- 玩家反馈 ----------
/**
 * 设备信息。**只用于生成「诊断信息」文本**，由玩家自己复制后发给开发者，
 * 不会自动上传任何东西 —— 这样既保留了「反馈时能知道对方是什么机型」，
 * 又不违反「不收集个人信息」的隐私承诺（openid / 昵称一律不取）。
 *
 * 同样优先走新 API（getDeviceInfo / getAppBaseInfo），取不到再回退旧 API。
 */
function deviceInfo () {
  const out = { model: '', system: '', wxVersion: '', sdk: '', platform: '' }
  if (!IS_WX) {
    let ua = ''
    try { ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '' } catch (e) { ua = '' }
    const sys = /Windows/i.test(ua) ? 'Windows'
      : /Macintosh|Mac OS/i.test(ua) ? 'macOS'
        : /Android/i.test(ua) ? 'Android'
          : /iPhone|iPad|iOS/i.test(ua) ? 'iOS' : '浏览器'
    return { model: '浏览器', system: sys, wxVersion: '', sdk: '', platform: 'browser' }
  }
  try {
    const d = (typeof wx.getDeviceInfo === 'function' ? wx.getDeviceInfo() : null) || {}
    out.model = d.model || ''
    out.system = d.system || ''
    out.platform = d.platform || ''
  } catch (e) {}
  try {
    const b = (typeof wx.getAppBaseInfo === 'function' ? wx.getAppBaseInfo() : null) || {}
    out.wxVersion = b.version || ''
    out.sdk = b.SDKVersion || ''
  } catch (e) {}
  // 老基础库没有上面两个 API，回退一次
  if (!out.model || !out.system || !out.wxVersion) {
    try {
      const s = (typeof wx.getSystemInfoSync === 'function' ? wx.getSystemInfoSync() : null) || {}
      if (!out.model) out.model = s.model || ''
      if (!out.system) out.system = s.system || ''
      if (!out.platform) out.platform = s.platform || ''
      if (!out.wxVersion) out.wxVersion = s.version || ''
      if (!out.sdk) out.sdk = s.SDKVersion || ''
    } catch (e) {}
  }
  return out
}

/**
 * 拉起微信官方客服会话。
 *
 * 玩家在游戏里点「在线客服」就能直接给开发者发消息（文字 + 图片），
 * 消息进 mp 后台「客服」模块 /「客服小助手」小程序，48 小时内可回复。
 * 这是零后端、免备案、免域名、免隐私审批的官方反馈通道 —— 独立开发者最划算的一条。
 *
 * 前提：mp 后台 → 客服 → 绑定至少一个客服人员，否则玩家点了没反应。
 * 开发者工具里这个接口也不会真的弹出会话（点了无响应属正常），真机才有效。
 *
 * sessionFrom 会原样带回给客服侧，用来一眼看出「玩家是在哪个入口、哪个版本反馈的」。
 *
 * @param {string} from 自定义来源串，如 'v1.0.0|第3关'
 * @returns {boolean} 是否成功唤起（false = 当前环境不支持，调用方要给出兜底提示）
 */
function openCustomerService (from) {
  if (!IS_WX || typeof wx.openCustomerServiceConversation !== 'function') return false
  try {
    wx.openCustomerServiceConversation({
      sessionFrom: String(from || 'feedback').slice(0, 100)
    })
    return true
  } catch (e) { return false }
}

/**
 * 复制文本到剪贴板（用于「复制诊断信息」）。
 * 微信走 setClipboardData（自带 toast，不用再提示一次）；
 * 浏览器降级到 navigator.clipboard，失败返回 false 由调用方提示。
 */
function copyText (text) {
  const s = String(text || '')
  if (IS_WX && typeof wx.setClipboardData === 'function') {
    try { wx.setClipboardData({ data: s }); return true } catch (e) { return false }
  }
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(s)
      return true
    }
  } catch (e) {}
  return false
}

// ---------- 右上角胶囊 ----------
/**
 * 右上角「··· / ⭕」胶囊的位置（换算到 750 逻辑宽下的坐标）。
 *
 * 胶囊是**原生视图**，永远盖在 canvas 上面。游戏里任何贴顶的按钮只要落在它下面，
 * 就变成「看得见点不到」—— 而浏览器预览没有胶囊，这个坑只能真机才踩得到。
 * 所以布局必须拿到它的矩形主动避开，而不是靠肉眼看截图。
 *
 * 微信返回的是**窗口逻辑像素**（和 windowWidth 同单位），这里统一换算到设计坐标，
 * 调用方（layout）就能一直只认 750 这一套坐标。
 * 拿不到（非微信 / 老基础库 / 返回空矩形）时返回 null，调用方按「无胶囊」处理。
 */
function capsuleRect (designWidth) {
  if (!IS_WX || typeof wx.getMenuButtonBoundingClientRect !== 'function') return null
  let r = null
  try { r = wx.getMenuButtonBoundingClientRect() } catch (e) { return null }
  if (!r || !r.width || !r.height) return null
  const info = windowInfo()
  const ww = (info && info.windowWidth) || 0
  if (!ww) return null
  const k = (designWidth || 750) / ww
  return {
    x: (r.left || 0) * k,
    y: (r.top || 0) * k,
    w: r.width * k,
    h: r.height * k,
    r: (r.right || 0) * k,
    b: (r.bottom || 0) * k
  }
}

// ---------- 游戏圈 ----------
/**
 * 游戏圈按钮（官方社区）。玩家在里面发帖讨论，开发者在 mp 后台能看到内容。
 * 这是微信白送的一个社区入口，零成本，且不会引入任何隐私/合规负担。
 *
 * 注意：它是**原生视图**，坐标是窗口逻辑像素，所以这里把传入的 750 设计坐标
 * 换回屏幕像素 —— 和 capsuleRect 正好是相反的一次换算，两边都用设计坐标，
 * layout 里就不用混着算两套单位了。
 *
 * 创建失败（浏览器 / 开发者工具不支持 / 基础库太老）返回 null，调用方全量降级。
 * 返回的是一層薄封装：微信的按钮对象 show/hide/destroy 都可能抛异常，
 * 包一层免得每次调用都要 try。
 *
 * @param {{x:number,y:number,size:number,icon?:string,type?:string}} o 设计坐标
 */
function createGameClubButton (o) {
  if (!IS_WX || typeof wx.createGameClubButton !== 'function') return null
  const info = windowInfo()
  const ww = (info && info.windowWidth) || 0
  if (!ww) return null
  const k = ww / 750
  let btn = null
  try {
    btn = wx.createGameClubButton({
      type: (o && o.type) || 'dark',
      icon: (o && o.icon) || 'green',
      style: {
        left: Math.round((o && o.x) || 0) * k,
        top: Math.round((o && o.y) || 0) * k,
        width: Math.round((o && o.size) || 64) * k,
        height: Math.round((o && o.size) || 64) * k
      }
    })
  } catch (e) { return null }
  if (!btn) return null
  return {
    show () { try { btn.show() } catch (e) {} },
    hide () { try { btn.hide() } catch (e) {} },
    destroy () { try { btn.destroy() } catch (e) {} }
  }
}

// ---------- 主动转发 ----------
/**
 * 主动拉起转发面板（结算页「分享给好友」用）。
 *
 * 和 enableShare 的区别：enableShare 只是**打开右上角菜单里的转发项**（被动），
 * 这里是玩家点按钮直接转发（主动）。小游戏里两者都允许。
 *
 * 不做任何「分享后给奖励」—— 诱导分享是审核必拒项，这条线不能碰。
 * imageUrl 留空：用系统默认的画面截图，避免为了分享再额外生成一张图。
 *
 * @returns {boolean} 是否拉起成功（false = 当前环境不支持，调用方要提示）
 */
function shareAppMessage (title, query) {
  if (!IS_WX || typeof wx.shareAppMessage !== 'function') return false
  try {
    const o = { title: String(title || GAME_NAME).slice(0, 60) }
    // query 官方要求「必须是 key1=val1&key2=val2 的格式」。格式不对微信**不报错**，
    // 只把参数静默丢掉 —— 表现成「邀请全部失效」，而且线上没有任何线索。
    // 所以这里自己先卡一道：不认识的一律不带，宁可没有参数也不要带坏参数。
    if (inviteQueryOk(query)) o.query = query
    wx.shareAppMessage(o)
    return true
  } catch (e) { return false }
}

// ---------- 邀请：分享卡片带来源，奖励只认「深度互动」 ----------
/**
 * 为什么邀请要单独做一套，而不是「分享完就发奖」：
 *
 * 官方《运营规范》2.5.1 第 4 条原文 ——「以分享后无需互动或无需深度互动即可
 * 获得利益的方式诱导分享至群或好友」属违规；而「深度互动」的定义是
 * 「被分享者理解被分享内容并主动参与活动或业务流程，从而执行的进入页面、
 * 点击等一系列相关操作」。社区细则把边界写得更死：被分享者**仅需访问**小程序、
 * 分享者就获利，属于「无深度互动分享获利」。
 *
 * 所以这套实现的三条硬约束：
 *  ① **必须好友真的玩了才算**：被邀请者要通关第 1 关（进入 + 点击 + 完成一局），
 *     不是「点进来就发」；
 *  ② **奖励必须是固定值**：2.5.1 第 6 条禁止「以概率事件或不确定的获利结果诱导
 *     分享」，所以发的是「十连券 ×1」这张确定的东西，不是「一次十连抽」；
 *  ③ **必须即时、有限次**：2.5.1 第 7 条禁止「要求长期参与才可获取」，所以好友
 *     通关后下次进主菜单就结算；第 8/9 条要求控制规模，所以每人最多 3 张。
 *
 * 技术前提（没有后端时的唯一办法）：被邀请者把自己的「邀请人码 + 已完成」写进
 * **微信托管数据**，邀请人用 getFriendCloudStorage 读**好友**的数据反查。
 * 代价是只有微信好友之间才生效 —— 分享到群里、对方不是你好友，就统计不到。
 * 这一点在「邀请」弹窗里必须写清楚，不能对玩家含糊。
 */
const INVITE_KEY = 'merge_invite_code'
const INVITE_FROM_KEY = 'merge_invited_from'
const INVITE_DONE_KEY = 'merge_invited_done'
const INVITE_RE = /^[a-z0-9]{6}$/
/** 每人最多因邀请拿到几张十连券（官方 2.5.1 第 8/9 条：控制规模，别做过度营销） */
const INVITE_MAX_REWARD = 3

function inviteValid (code) {
  return typeof code === 'string' && INVITE_RE.test(code)
}

/** 分享 query 的格式校验：只放行 from=<6 位码>，别的一概不带 */
function inviteQueryOk (query) {
  if (typeof query !== 'string' || !query) return false
  if (query.length > 64) return false
  return /^from=[a-z0-9]{6}$/.test(query)
}

/**
 * 本机邀请码。6 位 base36，第一次用到时生成后落盘。
 * 它不是账号、不是凭证，只用来回答「这张卡片是谁发出来的」，Math.random 足够。
 */
function inviteCode () {
  const cur = _get(INVITE_KEY)
  if (inviteValid(cur)) return cur
  const AB = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let s = ''
  for (let i = 0; i < 6; i++) s += AB[Math.floor(Math.random() * AB.length)]
  _set(INVITE_KEY, s)
  return s
}

/** 从 query 取邀请码；格式不对、或就是自己的码（自己点自己的卡片）一律当没有 */
function inviteFromQuery (query, selfCode) {
  if (!query || typeof query !== 'object') return ''
  const raw = typeof query.from === 'string' ? query.from.trim().toLowerCase() : ''
  if (!inviteValid(raw)) return ''
  if (selfCode && raw === String(selfCode).toLowerCase()) return ''
  return raw
}

/** 启动参数（第一次从分享卡片进来时，query 在这里） */
function launchQuery () {
  if (!IS_WX) return {}
  try {
    const f = (typeof wx.getLaunchOptionsSync === 'function')
      ? wx.getLaunchOptionsSync
      : (typeof wx.getEnterOptionsSync === 'function' ? wx.getEnterOptionsSync : null)
    if (!f) return {}
    const o = f() || {}
    return (o && o.query && typeof o.query === 'object') ? o.query : {}
  } catch (e) { return {} }
}

/**
 * 游戏在后台时又被分享卡片拉起来，走的是 onShow 而不是启动参数。
 * 不接这条，玩家第二次从卡片进来就统计不到 —— 而「第二次」才是常态。
 */
function onShowQuery (cb) {
  if (!IS_WX || typeof wx.onShow !== 'function' || typeof cb !== 'function') return false
  try {
    wx.onShow((res) => {
      const q = res && res.query
      cb((q && typeof q === 'object') ? q : {})
    })
    return true
  } catch (e) { return false }
}

/** 记下「我是被谁邀请的」。已有记录就不覆盖：玩家自己分享出去的卡片不能改写来源 */
function markInvited (code) {
  if (!inviteValid(code)) return ''
  const cur = _get(INVITE_FROM_KEY)
  if (inviteValid(cur)) return cur
  _set(INVITE_FROM_KEY, code)
  return code
}

function invitedBy () {
  const v = _get(INVITE_FROM_KEY)
  return inviteValid(v) ? v : ''
}

/**
 * 标记「深度互动已完成」。只有通关第 1 关才调 —— 只是点进来不算。
 * 没有邀请来源时返回 false（自然进入的玩家不往云存储里写任何邀请字段）。
 */
function markInviteDone () {
  if (!invitedBy()) return false
  _set(INVITE_DONE_KEY, 1)
  return true
}

function inviteDone () {
  return _get(INVITE_DONE_KEY) === 1 && !!invitedBy()
}

/**
 * 读好友里有多少人「通过我的卡片进来、并且完成了第 1 关」。
 *
 * 只读，不写别人的数据；没有授权 / 接口不可用 / 一个好友都没有，一律回 0。
 * 失败不能报错：这是个奖励链路，未授权时应该静默，不能拿弹窗逼玩家开权限。
 *
 * @param {string} myCode
 * @param {(n:number)=>void} cb 一定会被调用一次
 */
function friendInvites (myCode, cb) {
  let fired = false
  const done = (n) => {
    if (fired) return
    fired = true
    const v = Number(n)
    try { if (cb) cb(isNaN(v) || v < 0 ? 0 : v) } catch (e) {}
  }
  if (!IS_WX || typeof wx.getFriendCloudStorage !== 'function' || !inviteValid(myCode)) return done(0)
  try {
    wx.getFriendCloudStorage({
      keyList: ['invite_by', 'invite_done'],
      success: (res) => {
        const list = (res && res.KVDataList) || []
        let n = 0
        for (const u of list) {
          const kv = {}
          const arr = (u && u.KVDataList) || []
          for (const d of arr) { if (d && d.key) kv[d.key] = String(d.value) }
          // 两个条件必须同时成立：来源是我 + 他确实完成了深度互动
          if (kv.invite_by === myCode && kv.invite_done === '1') n++
        }
        done(n)
      },
      fail: () => done(0)
    })
  } catch (e) { done(0) }
}

/**
 * 已发出的邀请奖励张数。**必须落盘**：只放内存的话，每次重启
 * inviteFriends 还是那 3 个好友、claimed 又回到 0，等于每次启动白送 3 张券。
 */
function inviteClaimed () {
  const v = Number(_get('merge_invite_claimed'))
  return isNaN(v) || v < 0 ? 0 : Math.min(INVITE_MAX_REWARD, Math.floor(v))
}

function setInviteClaimed (n) {
  const v = Math.max(0, Math.min(INVITE_MAX_REWARD, Math.floor(Number(n) || 0)))
  _set('merge_invite_claimed', v)
  return v
}

/** 诊断用：邀请链路卡在哪一层，玩家反馈「邀请了没到账」时一句话能看出来 */
function inviteState () {
  const me = inviteCode()
  const by = invitedBy()
  const parts = ['我的码 ' + me]
  if (by) parts.push('来自 ' + by + (inviteDone() ? '（已通关第 1 关）' : '（还没通关第 1 关）'))
  else parts.push('自然进入')
  return parts.join(' · ')
}

// ---------- 屏幕常亮 ----------
/**
 * 保持屏幕常亮。合成类游戏一局能打十几分钟，中途锁屏等于白打。
 * 游戏类小游戏的常规做法，进游戏就开。
 */
function keepScreenOn (on) {
  if (!IS_WX || typeof wx.setKeepScreenOn !== 'function') return false
  try { wx.setKeepScreenOn({ keepScreenOn: !!on }); return true } catch (e) { return false }
}

// ---------- 崩溃兜底 ----------
/**
 * 捕获未处理异常 / Promise rejection。
 *
 * 小游戏白屏时玩家只会觉得「这游戏垃圾」，然后卸载；而开发者根本没有现场。
 * 这里不联网、不上报，只是把最后一条错误**留在玩家本机**，并带进「诊断信息」里
 * —— 玩家下次点反馈复制出来，开发者就能拿到堆栈。
 * 这条链路既拿到了崩溃信息，又不违反「不收集个人信息」的隐私承诺。
 *
 * @param {(msg:string, kind:'error'|'rejection') => void} cb
 * @returns {boolean} 是否成功注册
 */
function bindError (cb) {
  if (!IS_WX || typeof cb !== 'function') return false
  let ok = false
  if (typeof wx.onError === 'function') {
    try { wx.onError((m) => cb(String(m || 'unknown error'), 'error')); ok = true } catch (e) {}
  }
  if (typeof wx.onUnhandledRejection === 'function') {
    try {
      wx.onUnhandledRejection((r) => {
        const m = (r && (r.reason || r.message)) || 'unhandled rejection'
        cb(String(m), 'rejection')
      })
      ok = true
    } catch (e) {}
  }
  return ok
}

/** 最近一次崩溃信息（存本机，仅供玩家手动复制给开发者） */
function saveLastError (s) { _set('merge_lasterr', String(s || '').slice(0, 300)) }
function getLastError () {
  const v = _get('merge_lasterr')
  return typeof v === 'string' ? v : ''
}

// ---------- 内存警告 ----------
/**
 * 系统内存告警。真机（尤其低端安卓）跑久了会触发，触发后不做处理就会闪退。
 * 这里只回调给主域，由主域决定丢什么缓存（本项目是水果精灵位图缓存）。
 */
function bindMemoryWarning (cb) {
  if (!IS_WX || typeof wx.onMemoryWarning !== 'function') return false
  try { wx.onMemoryWarning(() => { if (cb) cb() }); return true } catch (e) { return false }
}

// ---------- 启动场景值 ----------
/**
 * 启动场景值（1001=发现页、1007=好友会话里的分享卡片、1008=群会话…）。
 * 只用于诊断文本：能一眼看出玩家是「自然进入」还是「别人分享的卡片点进来的」，
 * 排查「只有分享进来的玩家才出问题」这类怪事时很有用。
 */
function launchScene () {
  if (!IS_WX) return 0
  try {
    const f = (typeof wx.getLaunchOptionsSync === 'function')
      ? wx.getLaunchOptionsSync
      : (typeof wx.getEnterOptionsSync === 'function' ? wx.getEnterOptionsSync : null)
    if (!f) return 0
    const o = f() || {}
    return typeof o.scene === 'number' ? o.scene : 0
  } catch (e) { return 0 }
}

// ---------- 广告（配置在文件顶部「上线配置」） ----------
// 一个场景一个 adUnitId，所以实例与 pending 都必须按场景分开存：
// 共用同一个 _rewardAd 会让「复活」的 onClose 挂到「签到」那个位上去。

/** 按 adUnitId 缓存实例：同一 ID 反复 create 会让 onClose 监听一层层叠上去 */
const _rewardAds = Object.create(null)
let _rewardPending = null   // { ad, handler }
let _lastRewardAt = 0
let _lastInterstitialAt = 0
let _interstitialAd = null
/**
 * 原生模板按「槽位」分开存：一页里顶部、底部各是一条，两条必须各有自己的实例、
 * 关闭记忆和隐藏时间窗。
 *
 * 共用一份状态是行不通的 —— 顶部一 show 就把底部的 stamp 覆盖掉，下一帧底部那条
 * 会被判成「位置变了」销毁重建，两个槽位互相踩，玩家看到的就是一直闪。
 * 槽位键由调用方给（'top' / 'bottom'），不传时落到 'main'，旧调用不改也能用。
 */
const _customSlots = Object.create(null)

/** 取（必要时建）一个槽位的状态 */
function customSlot (key) {
  const k = key || 'main'
  if (!_customSlots[k]) {
    _customSlots[k] = {
      ad: null,        // CustomAd 实例
      stamp: '',       // 创建时的「放置点 + 坐标」，位置变了必须销毁重建
      visible: false,  // 我们在屏上（不是 Ad 的 isShow，是我们自己的意图）
      closed: '',      // 用户亲手关掉的那一块（本次进这页不再弹）
      hideAt: 0        // 上一次我们主动 hide 的时刻，用来区分 onHide 是谁触发的
    }
  }
  return _customSlots[k]
}
let _interstitialShowing = false  // 插屏在屏上时，原生模板一律不许 show（会叠两层）
let _interstitialGuard = 0        // 插屏兜底定时器：onClose 不回调时也要能放开
const _bootAt = Date.now()

/**
 * 播一次激励视频，播完回调是否「看完了」。
 * 签名 showAd(scene, onClose)，兼容旧的 showAd(onClose)（默认复活场景）。
 *
 * **非微信环境 / 该场景未填 ID 时直接回调 true**（等价于免费通过），
 * 这样浏览器预览的行为和改造前一致，测试也不会被广告分支污染。
 *
 * 拉取失败同样放行（fire(true)）：广告服务抖动是玩家无法控制的，
 * 不能因为广告没拉到就把复活入口堵死 —— 那是把平台的问题转嫁给玩家。
 * 只有「玩家自己提前关掉」（isEnded=false）才判定为没看完。
 *
 * 三个只有接了真广告才会暴露的坑：
 *   ① ad 实例必须按 ID 全局复用，每次 create 虽返回同一对象，onClose 却会叠加；
 *   ② fire() 里统一 offClose —— show/load 失败走放行时 onClose 根本不会来，
 *      旧实现那条 handler 会永远挂着，下次调用就变成两个回调；
 *   ③ 每次 show 前先摘掉上一次异常中断遗留的 handler，能自愈。
 *
 * @param {string|Function} scene 广告位场景名；传函数时等价于 ('revive', fn)
 * @param {(ok:boolean)=>void} onClose
 * @returns {boolean} 是否真的在播广告（false = 走了放行直通）
 */
function showAd (scene, onClose) {
  if (typeof scene === 'function') { onClose = scene; scene = 'revive' }
  const id = adUnitIdOf(scene)
  // 激励视频是全屏原生层：原生模板横条不收起就会被压在它下面/上面闪一下。
  // 关闭后游戏会回到原页面，render 里那次 syncCustomAd 会自动把它放回来。
  hideCustomAd()
  let done = false
  let ad = null
  let handler = null
  const fire = (ok) => {
    if (done) return
    done = true
    _lastRewardAt = Date.now()
    if (handler && ad) {
      try { ad.offClose(handler) } catch (e) {}
      if (_rewardPending && _rewardPending.handler === handler) _rewardPending = null
      handler = null
    }
    if (onClose) onClose(!!ok)
  }
  if (!IS_WX || !id) { fire(true); return false }
  try {
    ad = _rewardAds[id]
    if (!ad) { ad = wx.createRewardedVideoAd({ adUnitId: id }); _rewardAds[id] = ad }
    // 摘掉上一次异常中断遗留的监听（那次 onClose 没来，fire 也没跑）
    if (_rewardPending) {
      try { _rewardPending.ad.offClose(_rewardPending.handler) } catch (e) {}
      _rewardPending = null
    }
    handler = (res) => fire(!!(res && res.isEnded))
    _rewardPending = { ad, handler }
    ad.onClose(handler)
    ad.show().catch(() => {
      try {
        ad.load().then(() => ad.show()).catch(() => fire(true))
      } catch (e) { fire(true) }
    })
    return true
  } catch (e) { fire(true); return false }
}

/**
 * 预热所有激励广告位。
 *
 * 为什么需要：showAd 是「用户点下去的瞬间才 show()」，而微信激励视频必须先 load()
 * 才能立刻展示；第一次用某个位时，实例刚 new 出来、广告还在拉，show() 会 reject，
 * 再走 load().then(show) 兜底 —— 用户要点两次 / 白等一秒，后台曝光率就只有 25%。
 *
 * 在主菜单渲染完后调一次，把 6 个激励位都提前 load 好，用户下次点任意入口都是即点即放。
 * - 浏览器环境直接 return，不影响预览
 * - 已预热过的位不重复 load（重复 load 会重置广告位状态）
 * - 拉取失败静默吞掉：本来就是为了体验，不能因为预热报错影响启动
 * - 只 load 当前 AD_UNITS 里配了真实 ID 的位；别名位（reviveExtra/bite/quest/energyTop）
 *   跟着主位一起被预热，不用单独处理
 */
const _rewardPreloaded = Object.create(null)
function preloadRewardedAds () {
  if (!IS_WX) return
  const scenes = ['revive', 'energy', 'checkin', 'gacha', 'clear', 'item']
  for (const scene of scenes) {
    const id = adUnitIdOf(scene)
    if (!id) continue
    if (_rewardPreloaded[id]) continue
    try {
      let ad = _rewardAds[id]
      if (!ad) { ad = wx.createRewardedVideoAd({ adUnitId: id }); _rewardAds[id] = ad }
      _rewardPreloaded[id] = true
      // 不 await：预热是后台动作，不能阻塞主菜单渲染
      Promise.resolve(ad.load()).catch(() => {
        // 拉失败就把标记清掉，下次 showAd 时还会走兜底 load
        _rewardPreloaded[id] = false
      })
    } catch (e) { /* 静默 */ }
  }
}

/**
 * 局间插屏：只在「一局结束、玩家主动返回菜单」这类自然停顿点调用。
 * 三重频控：进程启动 ≥60 秒、距上次激励 ≥30 秒、两次插屏间隔 ≥3 分钟。
 * 官方要求插屏不能出现在启动首屏 / 游戏进行中，也不能盖住可点区域；
 * 拉不到广告静默跳过，绝不阻塞玩家返回菜单。
 */
function showInterstitial () {
  if (!IS_WX || !AD_UNITS.interstitial) return false
  const now = Date.now()
  if (now - _bootAt < 60000) return false
  if (_lastRewardAt && now - _lastRewardAt < 30000) return false
  if (_lastInterstitialAt && now - _lastInterstitialAt < 180000) return false
  // 插屏也是全屏层：先收起原生模板，免得两张广告叠在一起
  hideCustomAd()
  try {
    if (!_interstitialAd) {
      _interstitialAd = wx.createInterstitialAd({ adUnitId: AD_UNITS.interstitial })
      _interstitialAd.onError(() => { interDone() })
      _interstitialAd.onClose(() => { interDone() })
    }
    _lastInterstitialAt = now
    // 关键：插屏是异步全屏，closePanel 之后 render 每秒还在跑，
    // syncCustomAd 会立刻把刚收起的横条又画回插屏上面。
    // 所以「插屏在屏上」这段时间必须挡住原生模板，等 onClose 才放开。
    _interstitialShowing = true
    if (_interstitialGuard) clearTimeout(_interstitialGuard)
    // onClose 在个别机型上不回调（看完被系统切走等），兜底 90 秒后放开
    _interstitialGuard = setTimeout(interDone, 90000)
    _interstitialAd.show().catch(() => { interDone() })
    return true
  } catch (e) { interDone(); return false }
}

/** 插屏结束（关闭 / 失败 / 兜底超时）：放开原生模板 */
function interDone () {
  _interstitialShowing = false
  if (_interstitialGuard) { clearTimeout(_interstitialGuard); _interstitialGuard = 0 }
}

/**
 * 原生模板广告「高 ÷ 宽」的经验上限。
 *
 * 微信只接受 left / top / width 三个位置参数，**高度由模板自己决定**，而且永远是
 * 从 top **往下长**。所以「预留带不够高」不会让广告变矮，只会让它压住下面的东西 ——
 * 好友榜底部那条就是这么把「返回」压掉半个身位的：带子只留了 202，模板实际 250+。
 *
 * 既然高度改不了，就反过来改宽度：模板高度 ≈ 0.33~0.35 × 宽度（720 宽实测 235~253），
 * 把宽度收敛到「带宽 ÷ 0.36」，它再怎么长也长不出这条带子。0.36 是实测上限再留余量。
 */
const AD_H_RATIO = 0.36
/** 原生模板广告的最小宽度（CSS px）：再窄微信侧直接不给广告。 */
const AD_MIN_W = 280

/**
 * 这条留白带**能不能真装下一条模板**。
 *
 * 带子矮到连「最窄的模板」都装不下时，唯一的正确做法是不放 —— 硬放就是压按钮。
 * 几何口径：最窄模板宽 AD_MIN_W，高按 AD_H_RATIO 换算，必须 ≤ 带高。
 */
function customAdFits (rect) {
  if (!rect) return false
  const info = windowInfo() || {}
  const ww = info.windowWidth || 375
  const s = ww / 750
  const h = rect.h || 0
  if (!h) return true
  const minW = AD_MIN_W / s          // 最小宽度换算回 750 设计坐标
  return h >= minW * AD_H_RATIO
}

/**
 * 按留白带算出广告的**设计坐标宽度**（750 口径）。
 *
 * 取 min(带宽, 带宽 ÷ 0.36)，但不低于平台最小宽度。返回设计坐标而不是像素，
 * 是因为测试要验「模板不会比带子高」—— 那是纯几何，不该依赖屏幕宽。
 */
function customAdWidth (rect) {
  const r = rect || { x: 15, y: 700, w: 720, h: 200 }
  const info = windowInfo() || {}
  const ww = info.windowWidth || 375
  const s = ww / 750
  const bandW = r.w || (ww - 12) / s
  let w = bandW
  if (r.h > 0) {
    const fitW = Math.floor(r.h / AD_H_RATIO)
    if (fitW < w) w = fitW
  }
  const minW = Math.round(AD_MIN_W / s)
  if (w < minW) w = minW
  return Math.min(w, bandW)
}

/**
 * 原生模板广告：位置由 game.js 按**自己页面的留白带**给（750 设计坐标），
 * adapter 只做等比换算与实例管理。
 *
 * 为什么必须「换位置就销毁重建」：`wx.createCustomAd` 的 style **只能在创建时给**，
 * 文档里没有改 style 的接口。所以一个实例的位置是钉死的，页面/页签一换就必须
 * destroy 掉重来 —— 直接复用旧实例会让横条停在上一页的位置上。
 *
 * 为什么同时只留一个实例：原生模板层级在 canvas 之上，两个同时 show 就是叠在一起；
 * 而且每个实例都会各自去拉一次广告，白白多耗流量。
 */
/**
 * 广告最终落位（750 设计坐标）：宽度按带高收敛，**左右居中**，高度按同一比例估。
 * 单独抽出来是为了让测试能在设计坐标里验「上下留白相等 / 估高装得下」，
 * 不必去猜屏幕宽、也不依赖 wx 的样式对象。
 */
function customAdRect (rect) {
  const r = rect || { x: 15, y: 700, w: 720, h: 200 }
  const w = customAdWidth(r)
  return { x: r.x + (r.w - w) / 2, y: r.y, w: w, h: Math.round(w * AD_H_RATIO) }
}

function customAdStyle (rect) {
  const info = windowInfo() || {}
  const ww = info.windowWidth || 375
  // 750 设计宽 → 屏幕逻辑像素。横竖同一个比例：logicHeight 就是按 750 宽反推的，
  // 所以 y 也能直接用这个比例换算，不需要再除一次窗高。
  const s = ww / 750
  const r = rect || { x: 15, y: 700, w: 720, h: 200 }
  // 宽度被带高收窄时居中摆：留在左边会像「广告只加载出来一半」。
  const box = customAdRect(r)
  return {
    left: Math.max(0, Math.round(box.x * s)),
    top: Math.max(0, Math.round(r.y * s)),
    width: Math.max(AD_MIN_W, Math.min(Math.round(ww - 12), Math.round(box.w * s)))
  }
}

/**
 * 在指定留白带展示原生模板广告。
 * @param {string} name 放置点名（rewards / levels / friends / feedback / about），只用于日志与状态标记
 * @param {{x:number,y:number,w:number,h:number}} rect 750 设计坐标里的留白带
 * @returns {boolean} 是否处于「已要求展示」状态（拉不到广告时微信会走 onError，这里不阻塞调用方）
 */
function showCustomAd (name, rect, slot) {
  if (!IS_WX || !AD_UNITS.custom) return false
  // 插屏正在全屏显示：这时候 show 就是两层广告叠在一起。
  // 等插屏 onClose 后，render 下一次调进来会自然恢复。
  if (_interstitialShowing) return false
  const s = customSlot(slot)
  const st = customAdStyle(rect)
  const stamp = String(name || 'default') + ':' + st.left + ':' + st.top + ':' + st.width
  // 用户自己关掉过这一块：本次进这页就不再弹。
  // 不认这条的话，关闭只是让它消失一帧，下一帧 syncCustomAd 又把它放回来 ——
  // 玩家会看到一条「关不掉的广告」，这是最容易招投诉的行为。
  if (s.closed === stamp) return false
  // 同一块已经在展示：直接返回，避免 60 帧/秒反复调 show()
  if (s.ad && s.stamp === stamp) {
    if (s.visible) return true
    s.visible = true
    try { s.ad.show().catch(() => { s.visible = false }) } catch (e) { s.visible = false }
    return true
  }
  // 位置变了：销毁旧实例，按新 style 重建
  hideCustomAd(slot)
  if (s.ad) {
    try { s.ad.destroy() } catch (e) {}
    s.ad = null
    s.stamp = ''
  }
  try {
    const ad = wx.createCustomAd({
      adUnitId: AD_UNITS.custom,
      adIntervals: 30,          // 文档里是必填项，且不得小于 30 秒
      style: st
    })
    s.ad = ad
    s.stamp = stamp
    // 拉不到广告：把可见标记复位，否则会一直以为它在屏上
    ad.onError(() => { if (s.stamp === stamp) s.visible = false })
    // onHide 在「我们自己调 hide()」时也会触发。只有不是我们调的那种才算用户关闭，
    // 否则每次换页都会把该放置点永久拉黑。
    ad.onHide(() => {
      if (s.stamp !== stamp) return
      s.visible = false
      if (Date.now() - s.hideAt > 500) s.closed = stamp
    })
    ad.onClose(() => {
      if (s.stamp !== stamp) return
      s.visible = false
      s.closed = stamp
    })
    s.visible = true
    ad.show().catch(() => { s.visible = false })
    return true
  } catch (e) {
    s.ad = null
    s.stamp = ''
    s.visible = false
    return false
  }
}

/**
 * 收起原生模板广告。
 * 没显示过就直接返回：游戏里每帧都会调一次「同步广告位」，
 * 真机上 hide() 返回的是 Promise，每秒调 60 次纯属浪费。
 *
 * @param {string} [slot] 槽位。不传 = 全部槽位一起收（激励视频 / 插屏这种全屏层
 *                        要的是「屏幕上一条都不留」，漏一个槽位就是两层广告叠在一起）。
 */
function hideCustomAd (slot) {
  const keys = slot ? [slot] : Object.keys(_customSlots)
  for (const k of keys) {
    const s = _customSlots[k]
    if (!s || !s.ad) { if (s) s.visible = false; continue }
    if (!s.visible) continue
    s.visible = false
    s.hideAt = Date.now()      // onHide 靠这个时间窗区分「谁调的 hide」
    try { s.ad.hide() } catch (e) {}
  }
}

/**
 * 清掉「用户关掉过这块广告」的记忆。
 * 在「重新进入一个页面」时调用：关掉一次就不该永久拉黑，但同一页里反复弹更不该。
 */
function resetCustomAdClosed () {
  // 所有槽位一起清：进页面时顶部和底部一起重生，只清一个会让另一条永远消失。
  for (const k of Object.keys(_customSlots)) _customSlots[k].closed = ''
}

/**
 * 按场景 + 自然日统计「今天已经用过几次广告奖励」。
 * 免费单抽每天 3 次封顶就靠它；key 里带日期，跨天自动归零，不用定时器清。
 * 存的是数字，走 _get/_set 的 JSON 包装，跨版本也不会解析出奇怪类型。
 */
function _adDayTag () {
  const d = new Date()
  const p = (v) => ('0' + v).slice(-2)
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}
function getAdCount (scene) {
  try {
    const v = _get('ad_count_' + scene + '_' + _adDayTag())
    const n = parseInt(v, 10)
    return isFinite(n) && n > 0 ? n : 0
  } catch (e) { return 0 }
}
function bumpAdCount (scene) {
  const n = getAdCount(scene) + 1
  _set('ad_count_' + scene + '_' + _adDayTag(), n)
  return n
}

// ---------- 提示 ----------
function showToast (msg) {
  if (IS_WX) { wx.showToast({ title: msg, icon: 'none' }); return }
  if (typeof window.__toast === 'function') window.__toast(msg)
}

// ---------- 分享图片 / 战绩卡 ----------

/**
 * 把画布导成临时文件路径。
 * 成功回调 (true, path)，失败 (false, null, err)。浏览器里返回 dataURL。
 */
function canvasToTemp (canvas, cb) {
  const done = (ok, path, err) => { try { if (cb) cb(ok, path, err) } catch (e) {} }
  if (IS_WX && wx.canvasToTempFilePath) {
    try {
      wx.canvasToTempFilePath({
        canvas,
        success: (r) => done(true, r.tempFilePath),
        fail: (e) => done(false, null, e)
      })
    } catch (e) { done(false, null, e) }
    return
  }
  try { done(true, canvas.toDataURL('image/png')) } catch (e) { done(false, null, e) }
}

/**
 * 调起微信「分享图片」面板：发送给朋友 / 分享到朋友圈 / 收藏 / 下载。
 *
 * 为什么用它而不是 shareAppMessage：
 *  · shareAppMessage 只能发好友和群，面板里根本没有朋友圈；
 *  · shareTimeline 是 Android 独占的 Beta，iOS 上直接没有这个 API。
 * 于是**唯一能在 iPhone 上把东西发到朋友圈的官方路径，就是分享一张图片**。
 * `showShareImageMenu` 自基础库 3.8.2 起支持「分享至朋友圈」，且全平台可用。
 *
 * 返回 false 只表示「面板没能拉起来」（低版本 / 非微信 / 没给 path），
 * 不代表玩家没分享 —— 面板打开后玩家可以取消。
 */
function shareImage (path, cb) {
  const done = (ok, err) => { try { if (cb) cb(ok, err) } catch (e) {} }
  if (!IS_WX || !path) { done(false, { errMsg: 'not wechat or empty path' }); return false }
  if (!wx.showShareImageMenu) { done(false, { errMsg: 'api not supported' }); return false }
  try {
    wx.showShareImageMenu({
      path,
      // 3.8.2 起默认 true：发给朋友时图片消息下面会带小程序入口卡片，
      // 朋友点一下直接进游戏，省掉「搜一搜」这一步。老版本忽略这个字段。
      needShowEntrance: true,
      success: () => done(true),
      fail: (e) => done(false, e)
    })
    return true
  } catch (e) { done(false, e); return false }
}

/** 当前环境能不能走「分享图片」这条路（低版本基础库不能） */
function shareImageSupported () {
  return !!(IS_WX && wx.showShareImageMenu)
}

// ---------- 保存图片到相册 ----------

/**
 * 把本地图片存进相册。
 * 失败时只对**权限类**失败弹设置引导 —— 玩家自己点「取消」不该再被弹窗骚扰。
 */
function saveImageAlbum (path, onDone) {
  const done = (ok) => { try { if (onDone) onDone(ok) } catch (e) {} }
  if (!IS_WX || !wx.saveImageToPhotosAlbum) {
    // 浏览器：直接下载
    if (typeof document !== 'undefined' && path) {
      try {
        const a = document.createElement('a')
        a.href = path
        a.download = GAME_NAME + '战绩.png'
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        showToast('战绩图已下载')
        done(true)
      } catch (e) { showToast('当前环境不支持保存图片'); done(false) }
      return
    }
    showToast('当前环境不支持保存图片')
    done(false)
    return
  }
  try {
    wx.saveImageToPhotosAlbum({
      filePath: path,
      success () { showToast('战绩图已保存到相册'); done(true) },
      fail (e) {
        // 只给一句 toast 等于把玩家扔在半路：他不知道去哪儿开权限。
        // 微信的规矩是 showModal 询问 → wx.openSetting 跳设置页。
        const msg = (e && (e.errMsg || e.errno)) || ''
        if (typeof wx.showModal === 'function' && /auth|deny|denied|authorize|权限/i.test(msg)) {
          wx.showModal({
            title: '需要相册权限',
            content: '保存战绩图需要「保存到相册」权限，是否前往设置开启？',
            confirmText: '去设置',
            cancelText: '取消',
            success (m) { if (m && m.confirm && typeof wx.openSetting === 'function') wx.openSetting({}) }
          })
        } else {
          showToast('保存失败，请检查相册权限')
        }
        done(false)
      }
    })
  } catch (e) { showToast('保存失败'); done(false) }
}

// ---------- 我的小程序 ----------
/**
 * 玩家有没有把这个游戏「添加到我的小程序」。
 *
 * 官方 API：`wx.checkIsAddedToMyMiniProgram`（基础库 2.29.1 起，小游戏可用）。
 * 这是**唯一**能知道「玩家会不会在微信首页下拉里看到我们」的途径 ——
 * 添加过的用户复访路径从「搜一搜 → 点进去」缩短成「下拉 → 点一下」，
 * 复访率是平台推荐权重里最实的一项。
 *
 * 三种结果必须分开，调用方的处理完全不同：
 *   ① true  —— 已添加，什么都不用做（也别再弹引导）；
 *   ② false —— 没添加，可以引导一次；
 *   ③ null  —— 老基础库 / 非微信 / 调用失败。**这种情况下绝不能弹引导**：
 *              玩家照着提示去点右上角，菜单里却找不到那一项，体验比不提示更差。
 *
 * @param {(added:boolean|null, res:any)=>void} cb
 */
function addedToMyMiniProgram (cb) {
  const done = (v, res) => { try { if (cb) cb(v, res) } catch (e) {} }
  if (!IS_WX || typeof wx.checkIsAddedToMyMiniProgram !== 'function') {
    return done(null, { errMsg: 'api not supported' })
  }
  try {
    wx.checkIsAddedToMyMiniProgram({
      success: (res) => done(!!(res && res.added), res),
      fail: (err) => done(null, err)
    })
  } catch (e) { done(null, e) }
}

/** 引导是否已经做过（只做一次：这类提示第二次出现就变成骚扰） */
function getAddTipDone () { return _get('merge_addtip') === 1 }
function setAddTipDone () { _set('merge_addtip', 1) }

/** 已确认添加过：以后不再查接口，也不再排布引导层 */
function getAddedMark () { return _get('merge_added') === 1 }
function setAddedMark () { _set('merge_added', 1) }

/**
 * 累计开局数。
 * 「添加到我的小程序」的引导时机靠它判断：新玩家连玩法都没摸到就被要求去点菜单，
 * 转化率极低还会劝退。至少要玩过两局、确认他觉得有意思，再问一次。
 */
function getPlays () {
  const v = _get('merge_plays')
  return typeof v === 'number' && v >= 0 ? v : 0
}

function bumpPlays () {
  const v = getPlays() + 1
  _set('merge_plays', v)
  return v
}

// ---------- 跳转其他小游戏（开发者互推） ----------
/**
 * 可互跳的合作小游戏清单。
 *
 * **默认空数组 = 游戏内不存在任何互跳入口**，布局、渲染、点击都不会排这一块，
 * 与改动前逐像素一致。这一点是刻意的：
 *   · 微信《小程序平台运营规范》明确打击「小程序盒子」式的批量互推，
 *     一上线就摆一排别人的游戏，是给自己招审核风险；
 *   · 空着也不影响任何主流程，等真找到同量级的伙伴再填。
 *
 * 填入一项（最多 3 项）：
 *   { appId: 'wx开头18位', name: '游戏名', desc: '一句话介绍', path: '' }
 * `path` 留空 = 打开对方首页（小游戏也可以只传 '?foo=bar' 这种 query）。
 *
 * 填完之后要做的两件事：
 *   ① 对方也要在他们的游戏里放一个回到本作的入口（对等互推才不算单方面蹭量）；
 *   ② 真机验证一次 `navigateToMiniProgram` —— 微信会弹「即将打开第三方小程序」
 *      的确认框，用户点取消会走 fail 分支，这是正常行为，不是 bug。
 */
const PARTNERS = []

/** 可用的合作方列表（最多 3 个，超过的忽略：列表页不做滚动） */
function partners () { return PARTNERS.filter((p) => p && p.appId).slice(0, 3) }

/** 当前环境能不能跳（浏览器 / 老基础库一律 false，调用方据此不出入口） */
function jumpSupported () {
  return !!(IS_WX && typeof wx.navigateToMiniProgram === 'function')
}

/**
 * 跳到第 i 个合作小游戏。
 *
 * 微信的两条硬限制（文档原文）：
 *   · 「仅在点击行为时调用」—— 必须由玩家的触摸事件直接触发，不能定时器里偷偷调；
 *   · 「需要用户确认跳转」—— 微信自己会弹确认框，用户点取消会拿到 fail cancel，
 *     这不是错误，调用方不该为它弹红字提示。
 *
 * @param {number} i partners() 里的下标
 * @param {(ok:boolean, err:any)=>void} cb
 * @returns {boolean} 是否真的发起了跳转
 */
function jumpToPartner (i, cb) {
  const done = (ok, err) => { try { if (cb) cb(ok, err) } catch (e) {} }
  const list = partners()
  const p = list[i]
  if (!p) { done(false, { errMsg: 'no partner' }); return false }
  if (!jumpSupported()) { done(false, { errMsg: 'api not supported' }); return false }
  try {
    wx.navigateToMiniProgram({
      appId: p.appId,
      path: p.path || '',
      // 对方能在 onShow / getLaunchOptionsSync 的 referrerInfo 里看到来源，
      // 用来核对「互推到底带来了多少量」—— 没有这个字段，互推就是笔糊涂账。
      extraData: { from: GAME_NAME, ver: GAME_VERSION },
      success: () => done(true),
      fail: (err) => done(false, err)
    })
    return true
  } catch (e) { done(false, e); return false }
}

// ---------- 保存战绩图 ----------
function saveCard (canvas, onDone) {
  canvasToTemp(canvas, (ok, path) => {
    if (!ok) { showToast('生成战绩图失败'); if (onDone) onDone(false); return }
    saveImageAlbum(path, onDone)
  })
}

module.exports = {
  IS_WX,
  GAME_VERSION, PRIVACY_TEXT, GAME_NAME,
  now,
  createCanvas,
  createOffscreen,
  setupCanvas,
  bindTouch,
  bindKeys,
  bindResize,
  bindLifecycle,
  safeBottom,
  safeTop,
  windowInfo,   // 导出只为单测能验证「新 API 优先 / 旧 API 回退」这条链
  enableShare,
  shareImage, shareImageSupported, canvasToTemp, saveImageAlbum,
  isDevtools, openlinkErrCode, openlinkErrText,
  recommendSupported, setRecommendSupported, recommendLoad, recommendShow,
  recommendDestroy, recommendState, RECOMMEND_OPENLINK,
  // 游戏圈推荐（推荐到游戏中心）：同一个 pageManager 能力，另一个 openlink
  gameCenterSupported, setGameCenterSupported, gameCenterLoad, gameCenterShow,
  gameCenterDestroy, gameCenterState, gameCenterOpenlink, setGameCenterOpenlink,
  vibrate,
  getLevelStars, saveLevelStars,
  getEvoKeys, saveEvoKeys,
  getEnergy, saveEnergy,
  getAudioSettings, saveAudioSettings,
  exitGame,
  showModal,
  getOdc, canvasHasInk,
  getBest, saveBest,
  getNick, setNick,
  loadBoard, saveBoard,
  getStars, saveStars,
  getInventory, saveInventory,
  getLevelProgress, saveLevelProgress,
  getPrivacy, setPrivacy, clearPrivacy,
  requirePrivacy, cloudUploadState,
  getTutorial, setTutorial, clearTutorial,
  loadDaily, saveDaily,
  submitScore,
  inviteCode, inviteValid, inviteQueryOk, inviteFromQuery,
  launchQuery, onShowQuery, markInvited, invitedBy, markInviteDone, inviteDone,
  friendInvites, inviteState, inviteClaimed, setInviteClaimed, INVITE_MAX_REWARD,
  showToast,
  deviceInfo, openCustomerService, copyText,
  capsuleRect, createGameClubButton, shareAppMessage, keepScreenOn,
  bindError, saveLastError, getLastError, bindMemoryWarning, launchScene,
  AD_UNITS, AD_ALIAS, AD_UNIT_ID, AD_ENABLED, adEnabled, adUnitIdOf, showAd,
  preloadRewardedAds,
  showInterstitial, showCustomAd, hideCustomAd, resetCustomAdClosed,
  customAdStyle, customAdWidth, customAdRect, customAdFits, AD_H_RATIO, AD_MIN_W,
  getAdCount, bumpAdCount,
  saveCard,
  // 我的小程序：复访率是推荐权重里最实的一项，但只有 2.29.1+ 能查
  addedToMyMiniProgram, getAddTipDone, setAddTipDone, getAddedMark, setAddedMark,
  getPlays, bumpPlays,
  // 开发者互推：默认空表 = 不出任何入口（避免「小程序盒子」式互推的审核风险）
  PARTNERS, partners, jumpSupported, jumpToPartner,
  // 系统订阅消息：微信自己发（被超越 / 有互动 / 版本更新），无需服务端
  SUB_TYPES, subscribeSupported, subscribeSystem, subscribeState
}
