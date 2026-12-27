/**
 * 开放数据域：好友排行榜
 *
 * 这是一个**独立的 JS 运行环境**，和主域（game.js）不共享内存：
 *   - 读不到主域的任何变量
 *   - 只能调极少数 wx API（wx.getFriendCloudStorage / wx.getSharedCanvas / wx.onMessage）
 *   - 画在 sharedCanvas 上，由主域用 drawImage 贴到主画布显示
 *
 * 主域通过 wx.getOpenDataContext().postMessage({type:'show'}) 通知它绘制。
 * 浏览器环境不会加载这个文件（没有 wx），对应入口会提示「需在微信中查看」。
 *
 * ## 上线前必须做的两件事（少一件排行榜就是空的）
 * 1. mp 后台 → 设置 → 服务内容声明 → 用户隐私保护指引，勾选「**微信朋友信息**」。
 *    这是 getFriendCloudStorage 的 scope.WxFriendInteraction 授权前提。
 * 2. 玩家侧要有一条被托管的成绩（主域 wx.setUserCloudStorage），微信才认「玩过这游戏」。
 *
 * ## 为什么 fail 要分类画
 * 原来 fail 一律当「没有好友」画空列表 —— 隐私没授权、接口报错、真的没好友，
 * 三种完全不同的原因长得一模一样，玩家只会得出「排行榜坏了」的结论。
 * 现在把 errno/errMsg 摊开画在界面上，问题一眼能认出来。
 *
 * ## 为什么初始化要包 try / 为什么先注册 onMessage
 * 这个文件一旦在顶层抛异常，整个开放数据域就**静默死掉**：主域那边只是看到一张
 * 空白画布，玩家看到的是一个什么都没有的白框，没有任何线索。
 * 所以顺序固定为「先注册消息通道 → 再做可能失败的初始化」，
 * 任何一步失败都退化成「画一行说明」，而不是让白框出现在玩家面前。
 */

// ---------- 初始化：任何一步失败都不允许让消息通道失效 ----------
let shared = null
let ctx = null
let bootError = ''

try {
  shared = wx.getSharedCanvas ? wx.getSharedCanvas() : null
  ctx = (shared && shared.getContext) ? shared.getContext('2d') : null
} catch (e) {
  bootError = String((e && e.message) || e || 'getSharedCanvas 失败')
}
if (!ctx) bootError = bootError || 'sharedCanvas 不可用'

const W = 630
const H = 480
let dpr = 2
let curW = W
let curH = H

try {
  // wx.getSystemInfoSync 已废弃，优先用基础库 2.20.1+ 的 getWindowInfo，
  // 老基础库自动回退（开放数据域里拿不到 dpr 就保持默认 2，不会崩）
  const info = (wx.getWindowInfo && wx.getWindowInfo()) ||
    (wx.getSystemInfoSync && wx.getSystemInfoSync())
  // 上限压到 2：3 倍屏上共享画布会到 1890×1440，真机出现过「白底和分隔线都在、
  // 文字一个都没落上去」的空帧（内存/texture 压力的典型症状）。2 倍足够清晰，
  // 画布面积直接砍掉一半多。
  if (info && info.pixelRatio) dpr = Math.min(info.pixelRatio, 2)
} catch (e) {}

function resize (w, h) {
  curW = w || W
  curH = h || H
  if (!shared) return
  const pw = Math.round(curW * dpr)
  const ph = Math.round(curH * dpr)
  // 尺寸没变就**不要重复赋值**：给 canvas.width 赋值会清空画布并重置全部状态，
  // 主域每次重新进榜都会 postMessage 一次，反复赋值等于反复闪一下白屏。
  if (shared.width !== pw) shared.width = pw
  if (shared.height !== ph) shared.height = ph
}

/**
 * 托管数据 → 排行榜条目
 * 微信返回 [{ avatarUrl, nickname, openid, KVDataList: [{ key, value }] }]
 * （新版文档写的是 openId / nickName / data，字段名两套都兼容一下，
 *   免得基础库一升级整张榜变成「好友 0 分」）
 */
function parse (raw) {
  const list = (raw || []).map((it) => {
    let score = 0
    const kv = it.KVDataList || []
    for (const p of kv) {
      if (p && p.key === 'score') score = parseInt(p.value, 10) || 0
    }
    if (!score && it.data && typeof it.data === 'object') {
      score = parseInt(it.data.score, 10) || 0
    }
    return { nick: it.nickname || it.nickName || '好友', score: score }
  })
  list.sort((a, b) => b.score - a.score)
  return list.slice(0, 8)
}

function clear () {
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, curW, curH)
}

function frame () {
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, curW, curH)
  ctx.fillStyle = '#FFFFFF'
  ctx.fillRect(0, 0, curW, curH)

  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 34px sans-serif'
  ctx.fillText('好友得分榜', curW / 2, 56)

  ctx.strokeStyle = '#F3E8D5'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.moveTo(40, 80)
  ctx.lineTo(curW - 40, 80)
  ctx.stroke()
}

/** 居中两行提示：第一行主因，第二行怎么办 */
function tip (title, lines, color) {
  if (!ctx) return
  ctx.textAlign = 'center'
  ctx.fillStyle = color || '#9A8572'
  ctx.font = '26px sans-serif'
  ctx.fillText(title, curW / 2, curH / 2 - 20)
  ctx.fillStyle = '#B4A99B'
  ctx.font = '22px sans-serif'
  const arr = lines || []
  for (let i = 0; i < arr.length; i++) {
    ctx.fillText(arr[i], curW / 2, curH / 2 + 22 + i * 34)
  }
}

/**
 * 把 errno / errMsg 翻译成玩家能看懂的话。
 * 1026 是「隐私未授权」，这是最常见的一种，官方原文：
 *   getFriendCloudStorage:fail please go to mp open official popup
 *   or use wx.onNeedPrivacyAuthorization to announce your privacy
 */
function reasonOf (err) {
  const msg = String((err && (err.errMsg || err.message)) || '')
  const no = err && (err.errno != null ? err.errno : err.errCode)
  if (no === 1026 || no === 112 || /privacy/i.test(msg)) {
    return {
      title: '需要授权「微信朋友信息」',
      lines: ['弹出授权时请点「允许」', '也可以在右上角「···」里重新打开小游戏'],
      color: '#B45309'
    }
  }
  if (no === -2 || /no data|not found|empty/i.test(msg)) {
    return {
      title: '还没有好友的成绩',
      lines: ['玩一局并上报分数后就会出现在这里'],
      color: '#9A8572'
    }
  }
  return {
    title: '排行榜暂时打不开',
    lines: [msg ? msg.slice(0, 30) : '请检查网络后重试'],
    color: '#B45309'
  }
}

function draw (list) {
  frame()
  if (!list.length) {
    tip('还没有好友的成绩', ['玩一局并上报分数后就会出现在这里'])
    return
  }

  for (let i = 0; i < list.length; i++) {
    const it = list[i]
    const y = 140 + i * 42
    ctx.textAlign = 'left'
    ctx.font = 'bold 26px sans-serif'
    ctx.fillStyle = i === 0 ? '#F59E0B' : (i === 1 ? '#9CA3AF' : (i === 2 ? '#B45309' : '#5B4636'))
    ctx.fillText(String(i + 1), 60, y)

    ctx.font = '26px sans-serif'
    ctx.fillStyle = i === 0 ? '#F59E0B' : '#5B4636'
    // 昵称长度不可控，超宽就截断，避免画到框外
    let nick = it.nick
    if (nick.length > 10) nick = nick.slice(0, 9) + '…'
    ctx.fillText(nick, 110, y)

    ctx.textAlign = 'right'
    ctx.font = 'bold 26px sans-serif'
    ctx.fillStyle = '#16A34A'
    ctx.fillText(String(it.score), curW - 60, y)
  }
}

function drawFail (err) {
  frame()
  const r = reasonOf(err)
  tip(r.title, r.lines, r.color)
}

function drawLoading () {
  frame()
  tip('正在读取好友成绩…', ['第一次打开可能需要授权'], '#9A8572')
}

/** 连画布都拿不到时的最后一道：能画一行就画一行，画不了就静默 */
function drawBootError () {
  try {
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, curW, curH)
    ctx.fillStyle = '#FFFFFF'
    ctx.fillRect(0, 0, curW, curH)
    ctx.textAlign = 'center'
    ctx.fillStyle = '#B45309'
    ctx.font = '26px sans-serif'
    ctx.fillText('排行榜组件没能启动', curW / 2, curH / 2 - 10)
    ctx.fillStyle = '#B4A99B'
    ctx.font = '22px sans-serif'
    ctx.fillText(String(bootError).slice(0, 26), curW / 2, curH / 2 + 34)
  } catch (e) {}
}

function load () {
  if (bootError) { drawBootError(); return }
  drawLoading()
  if (typeof wx.getFriendCloudStorage !== 'function') {
    drawFail({ errMsg: '当前微信版本不支持好友排行榜（缺少 getFriendCloudStorage）' })
    return
  }
  wx.getFriendCloudStorage({
    keyList: ['score'],
    success (res) { draw(parse(res && res.data)) },
    fail (err) { drawFail(err) }
  })
}

function handle (data) {
  if (!data) return
  try {
    if (data.type === 'show') { resize(data.w, data.h); load() }
    else if (data.type === 'hide') clear()
    else if (data.type === 'ping') { resize(data.w, data.h); drawLoading() }
  } catch (e) {}
}

// **先注册通道，再做初始化**：初始化万一抛错，消息仍然收得到
try {
  if (wx.onMessage) wx.onMessage(handle)
} catch (e) { bootError = bootError || 'onMessage 注册失败' }

try {
  resize(W, H)
  if (bootError) drawBootError()
  else clear()
} catch (e) { bootError = bootError || String((e && e.message) || e) }
