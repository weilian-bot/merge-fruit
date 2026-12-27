/**
 * 程序化音频：BGM + 音效，全部由 WebAudio 振荡器实时合成，**零音频文件**。
 *
 * 为什么不用 mp3 / wav：
 *   1. 小游戏单包上限 4 MB。一首能听的循环 BGM 的 mp3 就要 1~3 MB，直接吃掉大半预算，
 *      而当前包体才 400 KB —— 花掉 75% 的包体换一段背景音乐，性价比太低。
 *   2. 音频文件要处理「加载中 / 加载失败」两种状态，还会拖慢首屏；合成则永远可用。
 *   3. 免版权素材要找、要核对授权，是提审前的额外风险点。
 *   4. 合成类音效本来就必须程序化：水果越大声音越低沉，这个「随等级变音高」
 *      用固定音频文件做不出来（要么录十几个，要么做变调）。
 *   代价是音色不如真实录音厚实，但休闲小游戏的「啵 / 叮 / 咚」本来就适合合成音。
 *
 * 平台适配：
 *   微信     wx.createWebAudioContext()（基础库 2.19.0+）
 *   浏览器   window.AudioContext / webkitAudioContext
 *   都没有（Node 测试、老环境）→ 全部 API 静默 no-op，游戏逻辑照常跑。
 *   这一条很重要：音频永远不能成为游戏跑不起来的原因。
 *
 * ⚠️ autoplay 策略：AudioContext 必须在**用户手势回调里**创建/恢复，否则一直是
 * suspended 状态、静音。所以 unlock() 要挂在第一次触摸上（见 game.js touchDown）。
 */

const A = require('./adapter.js')

const SFX_KEY = 'merge_sfx'
const BGM_KEY = 'merge_bgm'

// ---------- 上下文 ----------
let _ctx = null          // AudioContext，null = 环境不支持，全部静默
let _master = null       // 总音量
let _sfxBus = null       // 音效总线
let _bgmBus = null       // 音乐总线
let _limiter = null      // 砖墙限制器（2x 音量后防削波破音）
let _ready = false       // 是否已完成初始化（含 unlock）
let _noiseBuf = null     // 白噪声 buffer，惰性生成一次复用

/** 音量。BGM 刻意压得很低：背景音乐是陪衬，盖过音效就本末倒置了 */
const VOL_MASTER = 0.9
// 2026-10-13：整体音量 ×2（原 SFX 0.5 / BGM 0.13）。翻倍后合成连锁、抽奖传说等
// 多音叠加会超过 1.0 被硬削波破音，所以 master 之后挂了砖墙限制器兜底，峰值不失真。
const VOL_SFX = 1.0
const VOL_BGM = 0.26

/** 开关，默认都开（休闲游戏没声音会显得很空） */
let _sfxOn = true
let _bgmOn = true

/** 音量倍率（滑块控制）：1 = 当前基准（已是原音量 2×），范围 0~2，保存即持久化 */
let _sfxMul = 1.0
let _bgmMul = 1.0

function ctxOk () { return !!_ctx && _ctx.state !== 'closed' }

/** 惰性创建。真正的创建时机是 unlock()（用户手势里），这里只做兜底 */
function ensureCtx () {
  if (_ctx) return _ctx
  try {
    if (A.IS_WX && typeof wx !== 'undefined' && wx.createWebAudioContext) {
      _ctx = wx.createWebAudioContext()
    } else if (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) {
      const Ctor = window.AudioContext || window.webkitAudioContext
      _ctx = new Ctor()
    }
  } catch (e) { _ctx = null }
  if (!_ctx) return null

  _master = _ctx.createGain()
  _master.gain.value = VOL_MASTER
  // 砖墙限制器：2x 后多音叠加可能超过 1.0 被硬削波（破音），
  // 用限制器把峰值压在 -1 dBFS，平均响度翻倍但峰值不失真。
  // 正常单音远低于阈值，完全不被影响。环境不支持就直连兜底。
  try {
    _limiter = _ctx.createDynamicsCompressor()
    _limiter.threshold.value = -1
    _limiter.knee.value = 0
    _limiter.ratio.value = 20
    _limiter.attack.value = 0.003
    _limiter.release.value = 0.1
    _master.connect(_limiter)
    _limiter.connect(_ctx.destination)
  } catch (e) {
    _limiter = null
    _master.connect(_ctx.destination)
  }

  _sfxBus = _ctx.createGain()
  _sfxBus.gain.value = VOL_SFX * _sfxMul
  _sfxBus.connect(_master)

  _bgmBus = _ctx.createGain()
  _bgmBus.gain.value = VOL_BGM * _bgmMul
  _bgmBus.connect(_master)
  return _ctx
}

// ---------- 设置持久化 ----------
function loadSettings () {
  const s = A.getAudioSettings() || {}
  _sfxOn = s.sfx !== false      // 只认显式 false，缺省/脏数据都当开
  _bgmOn = s.bgm !== false
  // 音量倍率：缺省/脏数据都当 1（=当前基准）。上限 2（再翻一倍，有砖墙限制器兜底不破音）
  _sfxMul = (typeof s.sfxVol === 'number' && s.sfxVol >= 0) ? Math.min(2, s.sfxVol) : 1.0
  _bgmMul = (typeof s.bgmVol === 'number' && s.bgmVol >= 0) ? Math.min(2, s.bgmVol) : 1.0
}
function saveSettings () {
  A.saveAudioSettings({ sfx: _sfxOn, bgm: _bgmOn, sfxVol: _sfxMul, bgmVol: _bgmMul })
}

// ---------- 解锁 ----------
/**
 * 在用户手势回调里调用：创建 / 恢复 AudioContext。
 * 可以重复调用（每次触摸都调），内部做了幂等。
 */
function unlock () {
  const c = ensureCtx()
  if (!c) return false
  if (c.state === 'suspended' && c.resume) {
    try { c.resume() } catch (e) {}
  }
  _ready = true
  // 解锁后如果玩家开着音乐，就把 BGM 接上（首次进游戏时 BGM 就是在这一刻真正响起的）
  if (_bgmOn && _wantBgm && !_bgmTimer) startBgm()
  return true
}

// ---------- 基础发声 ----------
/**
 * 一个音符。所有音效最终都落到这里，音色靠参数调。
 * @param {object} o
 *   freq    起始频率
 *   freq2   结束频率（不传 = 不滑音）
 *   dur     时长（秒）
 *   type    波形 sine / triangle / square / sawtooth
 *   gain    峰值音量
 *   delay   延迟多少秒后响（琶音用）
 *   bus     走哪条总线（默认音效）
 */
function tone (o) {
  if (!ctxOk() || !_sfxOn) return
  const t0 = _ctx.currentTime + (o.delay || 0)
  const dur = Math.max(0.02, o.dur || 0.12)
  const osc = _ctx.createOscillator()
  const g = _ctx.createGain()
  osc.type = o.type || 'triangle'
  osc.frequency.setValueAtTime(o.freq, t0)
  if (o.freq2 && o.freq2 !== o.freq) {
    // 指数滑音听起来比线性自然（人耳对频率是对数感知的）
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, o.freq2), t0 + dur)
  }
  const peak = Math.max(0.001, o.gain == null ? 0.3 : o.gain)
  g.gain.setValueAtTime(0.0001, t0)
  g.gain.exponentialRampToValueAtTime(peak, t0 + 0.008)          // 快速起音，避免咔哒声
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur)          // 指数衰减，像敲击
  osc.connect(g)
  g.connect(o.bus || _sfxBus)
  osc.start(t0)
  osc.stop(t0 + dur + 0.02)
}

/** 白噪声 buffer（撞碎石头、落地用）。惰性生成一次，之后一直复用 */
function noiseBuffer () {
  if (_noiseBuf) return _noiseBuf
  if (!ctxOk()) return null
  const len = Math.floor(_ctx.sampleRate * 0.4)
  const buf = _ctx.createBuffer(1, len, _ctx.sampleRate)
  const d = buf.getChannelData(0)
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1
  _noiseBuf = buf
  return buf
}

/** 一段滤波噪声。cutoff 越低越闷（像"咚"），越高越脆（像"咔嚓"） */
function noise (o) {
  if (!ctxOk() || !_sfxOn) return
  const buf = noiseBuffer()
  if (!buf) return
  const t0 = _ctx.currentTime + (o.delay || 0)
  const dur = Math.max(0.02, o.dur || 0.1)
  const src = _ctx.createBufferSource()
  src.buffer = buf
  const filt = _ctx.createBiquadFilter()
  filt.type = o.filter || 'lowpass'
  filt.frequency.setValueAtTime(o.cutoff || 1200, t0)
  if (o.cutoff2) filt.frequency.exponentialRampToValueAtTime(Math.max(40, o.cutoff2), t0 + dur)
  const g = _ctx.createGain()
  const peak = Math.max(0.001, o.gain == null ? 0.25 : o.gain)
  g.gain.setValueAtTime(0.0001, t0)
  g.gain.exponentialRampToValueAtTime(peak, t0 + 0.006)
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur)
  src.connect(filt); filt.connect(g); g.connect(o.bus || _sfxBus)
  src.start(t0)
  src.stop(t0 + dur + 0.02)
}

// ---------- 音高工具 ----------
/** MIDI 音高号 → 频率。用 MIDI 号写旋律比写 Hz 直观得多 */
function hz (midi) { return 440 * Math.pow(2, (midi - 69) / 12) }

// ---------- 节流 ----------
/**
 * 连击 / 连续吃果时同一音效会一帧内触发好几个，叠在一起就是爆音 + 刺耳。
 * 同名音效给一个最小间隔，超密的直接丢弃（听感上完全察觉不到丢了）。
 */
const _last = {}
// bomb 给 90ms：狂暴期间炸弹成串，间隔太短会让爆炸声互相叠加成糊音
const THROTTLE = { merge: 28, eat: 34, land: 60, click: 40, bomb: 90, item: 60 }

function throttled (name) {
  const gap = THROTTLE[name] || 30
  const t = A.now()
  if (_last[name] && t - _last[name] < gap) return true
  _last[name] = t
  return false
}

// ---------- 音效库 ----------
/**
 * 播一个音效。
 * @param {string} name 见 SFX 表
 * @param {object} [opt] 可选参数（多数音效靠 level 变化音高）
 */
const SFX = {
  /** 合成成功：水果越大越低沉。这是合成类游戏最重要的一个音 */
  merge (o) {
    const lv = Math.max(0, Math.min(14, (o && o.level) || 0))
    // 从 C5(72) 起，每级降 1.6 个半音，14 级落到 D3 附近 —— 大水果有"分量感"
    const base = 72 - lv * 1.6
    tone({ freq: hz(base - 3), freq2: hz(base), dur: 0.16, type: 'triangle', gain: 0.34 })
    // 大水果叠一个低八度正弦当"厚度"，小水果不加（会糊）
    if (lv >= 8) tone({ freq: hz(base - 12), dur: 0.22, type: 'sine', gain: 0.22 })
  },

  /** 跑跳吃：吃到水果。越进化音越亮，给"我在变大"的正反馈 */
  eat (o) {
    const lv = Math.max(0, Math.min(14, (o && o.level) || 0))
    const base = 74 + lv * 0.7
    tone({ freq: hz(base), freq2: hz(base + 2), dur: 0.09, type: 'sine', gain: 0.26 })
    noise({ dur: 0.05, cutoff: 2600, cutoff2: 900, gain: 0.09 })
  },

  /** 跑跳吃：进化升级。三音上行琶音，一次就能听出来"升级了"而不是"吃到了" */
  levelup (o) {
    const lv = Math.max(0, Math.min(14, (o && o.level) || 0))
    const base = 62 + lv * 0.9
    tone({ freq: hz(base), dur: 0.2, type: 'triangle', gain: 0.3, delay: 0 })
    tone({ freq: hz(base + 4), dur: 0.2, type: 'triangle', gain: 0.3, delay: 0.07 })
    tone({ freq: hz(base + 7), dur: 0.34, type: 'triangle', gain: 0.32, delay: 0.14 })
  },

  /** 跑跳吃：撞碎石头（不灭金身 / 万象吞噬）。闷响，带"破坏感" */
  crush () {
    noise({ dur: 0.22, cutoff: 900, cutoff2: 160, gain: 0.3 })
    tone({ freq: hz(40), freq2: hz(30), dur: 0.24, type: 'sine', gain: 0.3 })
  },

  /** 水果落地 / 投放。低频闷响，不用太抢戏 */
  land () {
    tone({ freq: hz(38), freq2: hz(30), dur: 0.1, type: 'sine', gain: 0.2 })
  },

  /** 跑跳吃：跳跃 */
  jump () {
    tone({ freq: hz(60), freq2: hz(74), dur: 0.12, type: 'sine', gain: 0.2 })
  },

  /** 冲刺。短促的"嗖" */
  dash () {
    noise({ dur: 0.16, cutoff: 500, cutoff2: 3200, gain: 0.16, filter: 'bandpass' })
  },

  /** 放技能 */
  skill () {
    tone({ freq: hz(72), freq2: hz(79), dur: 0.18, type: 'triangle', gain: 0.26 })
  },

  /** 放终极技能：更厚、更长，配得上"几十抽换来的" */
  ultra () {
    tone({ freq: hz(48), freq2: hz(67), dur: 0.5, type: 'sawtooth', gain: 0.18 })
    tone({ freq: hz(60), freq2: hz(79), dur: 0.5, type: 'triangle', gain: 0.22, delay: 0.06 })
  },

  /** 按钮点击。极短极轻，但必须有 —— 没有点击音的界面会显得"没反应" */
  click () {
    tone({ freq: hz(84), dur: 0.04, type: 'triangle', gain: 0.14 })
  },

  /** 游戏失败 / 死亡。下行，明确的负面反馈 */
  fail () {
    tone({ freq: hz(55), freq2: hz(38), dur: 0.7, type: 'sawtooth', gain: 0.2 })
    tone({ freq: hz(43), freq2: hz(31), dur: 0.8, type: 'sine', gain: 0.16, delay: 0.08 })
  },

  /** 通关 / 达成目标。上行三音，比 levelup 更"圆满" */
  win () {
    const s = [60, 64, 67, 72]
    for (let i = 0; i < s.length; i++) {
      tone({ freq: hz(s[i]), dur: 0.42, type: 'triangle', gain: 0.26, delay: i * 0.11 })
    }
  },

  /** 抽奖结果：按稀有度给不同"分量"，传说要有仪式感 */
  gacha (o) {
    const tier = (o && o.tier) || 'common'
    const map = {
      common: { n: 1, base: 67, gain: 0.18, dur: 0.12 },
      uncommon: { n: 2, base: 69, gain: 0.2, dur: 0.14 },
      rare: { n: 3, base: 71, gain: 0.24, dur: 0.16 },
      epic: { n: 4, base: 74, gain: 0.28, dur: 0.2 },
      legend: { n: 6, base: 76, gain: 0.34, dur: 0.3 }
    }
    const m = map[tier] || map.common
    for (let i = 0; i < m.n; i++) {
      tone({ freq: hz(m.base + i * 3), dur: m.dur, type: 'triangle', gain: m.gain, delay: i * 0.08 })
    }
    if (tier === 'legend') {
      tone({ freq: hz(52), dur: 0.9, type: 'sine', gain: 0.2, delay: 0.1 })
    }
  },

  /** 炸弹引爆：宽噪声爆裂 + 低频下滑冲击。炸得越多，尾巴越沉 */
  bomb (o) {
    const n = Math.max(0, Math.min(12, (o && o.killed) || 0))
    // 噪声从亮扫到闷：先「炸开」再「沉下去」，这一步是"轰"的辨识度来源
    noise({ dur: 0.3, cutoff: 3200, cutoff2: 120, gain: 0.34 })
    // 低频下滑正弦：小喇叭也放得出来的「胸腔感」，负责音量感而不是音高感
    tone({ freq: hz(52), freq2: hz(28), dur: 0.34, type: 'sine', gain: 0.34 })
    // 炸掉 3 个以上才算「清场」，补一层更低的余响把"值了"这件事说出来
    if (n >= 3) tone({ freq: hz(36), freq2: hz(24), dur: 0.5, type: 'sine', gain: 0.22, delay: 0.04 })
  },

  /** 用道具（换果 / 清扫 / 变炸弹）：短促上行两音，表示「生效了」 */
  item () {
    tone({ freq: hz(72), dur: 0.08, type: 'triangle', gain: 0.2 })
    tone({ freq: hz(79), dur: 0.14, type: 'triangle', gain: 0.22, delay: 0.06 })
  },

  /** 复活。上行滑音，配合"再来一次"的期待感 */
  revive () {
    tone({ freq: hz(50), freq2: hz(74), dur: 0.5, type: 'triangle', gain: 0.26 })
  }
}

function play (name, opt) {
  if (!ctxOk() || !_sfxOn) return
  const fn = SFX[name]
  if (!fn) return
  if (throttled(name)) return
  try { fn(opt) } catch (e) {}   // 音频永远不能把游戏搞崩
}

// ---------- 语音片段：奶龙「哈哈哈哈」 ----------
/**
 * 全项目唯一一个音频文件（audio/nailong.mp3，约 21 KB，从用户给的短视频里
 * 裁静音 + 高通 + 淡入淡出导出）。只在三个「值得庆祝」的时刻叠加播放：
 *   狂暴 / 暴食 触发、跑跳吃进化升级、方块消行。
 *
 * 为什么不用 WebAudio decodeAudioData：
 *   微信侧要先 readFileSync 拿 ArrayBuffer 再解码，浏览器 file:// 下 fetch
 *   又会被 CORS 拦死。用平台各自的原生播放器最稳、代码最少：
 *     微信     wx.createInnerAudioContext()   src = 包内相对路径
 *     浏览器   HTMLAudioElement              play.html 在 browser/ 下，回退一级
 *     Node     typeof Audio === 'undefined'  → 静默 no-op（单测环境需要）
 *   ⚠️ 浏览器那条路径是**相对 HTML 文档**解析的，不是相对脚本，别改成 './audio/'。
 *
 * 与合成音效是「叠加」不是「替换」：合成音给节奏反馈，语音给情绪。
 * 两者共用 _sfxOn / _sfxMul，玩家关音效就一起静音。
 */
const CLIPS = {
  nailong: {
    wx: 'audio/nailong.mp3',
    web: '../audio/nailong.mp3',
    gap: 2200,       // 笑声长约 2.5s；连消时别让后一次把前一次拦腰砍断
    vol: 0.9
  }
}

let _clipWx = null
let _clipWeb = null
let _clipLast = 0

/**
 * 纯判定：这段语音现在该不该发起播放。
 *
 * 单独抽出来不是为了好看 —— Node 单测里没有 InnerAudioContext 也没有 Audio，
 * playClip 无论开关如何都会走到「找不到播放器 → 返回 false」，
 * 「关了音效不该播」这条断言就会变成假绿。把门判与平台播放解耦，
 * 开关 / 未知名 / 节流这三条才能被真正测到。
 */
function clipAllowed (name) {
  if (!_sfxOn) return false
  const c = CLIPS[name]
  if (!c) return false
  const t = A.now()
  if (_clipLast && t - _clipLast < (c.gap || 1500)) return false
  return true
}

/**
 * 播一段语音。重复触发受 gap 节流；允许重播时先 stop 再 play，从头笑起。
 * @returns {boolean} 是否真的找到了播放器并发起播放（Node 里恒 false）
 */
function playClip (name, opt) {
  if (!clipAllowed(name)) return false
  const c = CLIPS[name]
  _clipLast = A.now()
  const vol = Math.max(0, Math.min(1, (c.vol || 1) * _sfxMul * ((opt && opt.volume) || 1)))
  try {
    if (A.IS_WX && typeof wx !== 'undefined' && wx.createInnerAudioContext) {
      if (!_clipWx) {
        _clipWx = wx.createInnerAudioContext()
        _clipWx.src = c.wx
      }
      _clipWx.volume = vol
      try { _clipWx.stop() } catch (e) {}
      try { _clipWx.seek(0) } catch (e) {}
      _clipWx.play()
      return true
    }
    if (typeof Audio !== 'undefined') {
      if (!_clipWeb) {
        // 预览构建器会把整段 mp3 内嵌成 data URI（见 browser/build.js）；
        // 没有它（直接改源码跑、老版本 play.html）才回落到相对路径。
        // 这样 file:// 和内置静态服务器两种打开方式都能出声。
        const src = (typeof window !== 'undefined' && window.__NAILONG_CLIP) || c.web
        _clipWeb = new Audio(src)
        _clipWeb.preload = 'auto'
      }
      _clipWeb.volume = vol
      try { _clipWeb.pause() } catch (e) {}
      _clipWeb.currentTime = 0
      const p = _clipWeb.play()
      // autoplay 策略拦下来时只吞掉这个 Promise 拒绝，绝不让游戏抛错
      if (p && p.catch) p.catch(() => {})
      return true
    }
  } catch (e) {}
  return false
}

/** 关音效 / 退出对局时掐断正在播的语音，避免「关了还在笑」 */
function stopClip () {
  try { if (_clipWx) _clipWx.stop() } catch (e) {}
  try { if (_clipWeb) { _clipWeb.pause(); _clipWeb.currentTime = 0 } } catch (e) {}
}

// ---------- BGM ----------
/**
 * 一段 4 小节的循环，五声音阶。
 *
 * 用五声音阶（宫商角徵羽）的原因很实际：它没有半音冲突，随便怎么排都不会
 * 出现刺耳的音程 —— 对于"没人专门去写、只要不难听"的 BGM，这是最稳的选择。
 * 休闲游戏放久了会腻，所以旋律留了大量休止（-1），密度低、不抢注意力。
 */
const BPM = 96
const STEP_DUR = 60 / BPM / 2        // 一个八分音符
const STEPS = 32                     // 4 小节 × 8 个八分音符

// 和弦进行 C - Am - F - G，每小节一个
const CHORDS = [
  { root: 48, triad: [48, 52, 55] },
  { root: 45, triad: [45, 48, 52] },
  { root: 41, triad: [41, 45, 48] },
  { root: 43, triad: [43, 47, 50] }
]

// 旋律：五声音阶度数索引，-1 = 休止
const PENTA = [0, 2, 4, 7, 9]
const MELODY = [
  4, -1, 2, -1, 3, -1, -1, 2,
  0, -1, 2, -1, 4, -1, -1, -1,
  3, -1, 1, -1, 2, -1, -1, 0,
  1, -1, -1, -1, 2, -1, -1, -1
]

let _bgmTimer = null
let _bgmStep = 0
let _bgmNext = 0
let _wantBgm = false      // 玩家/流程是否希望 BGM 在响（和 _bgmOn 的区别见 startBgm）

function bgmTone (midi, dur, gain, type, delay) {
  const t0 = _bgmNext + (delay || 0)
  const osc = _ctx.createOscillator()
  const g = _ctx.createGain()
  osc.type = type || 'triangle'
  osc.frequency.setValueAtTime(hz(midi), t0)
  g.gain.setValueAtTime(0.0001, t0)
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.02)
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur)
  osc.connect(g); g.connect(_bgmBus)
  osc.start(t0)
  osc.stop(t0 + dur + 0.02)
}

/** 排一个八分音符位置上该响的所有声部 */
function scheduleStep (step, time) {
  _bgmNext = time
  const bar = Math.floor(step / 8) % 4
  const ch = CHORDS[bar]
  const inBar = step % 8

  // 低音：每小节头 + 第 5 个八分音符（一拍半的位置），最基础的律动
  if (inBar === 0) bgmTone(ch.root - 12, STEP_DUR * 3, 0.5, 'sine')
  else if (inBar === 4) bgmTone(ch.root - 12 + 7, STEP_DUR * 2, 0.4, 'sine')

  // 琶音：每步一个音，上下行摆动。这是"动起来"的主要来源
  const arpIdx = (inBar % 3 === 2) ? 1 : (inBar % 3)
  bgmTone(ch.triad[arpIdx] + 12, STEP_DUR * 0.9, 0.16, 'triangle')

  // 旋律：稀疏，留白多
  const m = MELODY[step]
  if (m >= 0) {
    const oct = Math.floor(m / PENTA.length)
    const deg = PENTA[m % PENTA.length]
    bgmTone(ch.root + 12 + deg + oct * 12, STEP_DUR * 1.6, 0.2, 'triangle')
  }
}

/**
 * WebAudio 的标准调度法（"A Tale of Two Clocks"）：
 * setInterval 只负责"提前把音符排进音频线程的时刻表"，真正的时间精度由
 * AudioContext.currentTime 保证。直接用 setInterval 触发发声会抖得很明显。
 */
const LOOKAHEAD_MS = 25
const SCHEDULE_AHEAD = 0.12

function scheduler () {
  if (!ctxOk()) return
  while (_bgmNext < _ctx.currentTime + SCHEDULE_AHEAD) {
    scheduleStep(_bgmStep, _bgmNext)
    _bgmNext += STEP_DUR
    _bgmStep = (_bgmStep + 1) % STEPS
  }
}

function startBgm () {
  _wantBgm = true
  if (!_bgmOn) return
  if (!ctxOk()) return
  if (_bgmTimer) return                       // 幂等：重复调用不会叠两条音轨
  if (_bgmBus) {
    try {
      _bgmBus.gain.cancelScheduledValues(_ctx.currentTime)
      _bgmBus.gain.setValueAtTime(VOL_BGM * _bgmMul, _ctx.currentTime)
    } catch (e) {}
  }
  _bgmStep = 0
  _bgmNext = _ctx.currentTime + 0.08
  scheduler()
  _bgmTimer = setInterval(scheduler, LOOKAHEAD_MS)
}

function stopBgm () {
  _wantBgm = false
  if (_bgmTimer) { clearInterval(_bgmTimer); _bgmTimer = null }
  // 已排进时刻表的音符还会响最多 120ms，只靠 clearInterval 会有个小尾巴。
  // 直接把总线压到 0 才是干净的"停"。
  if (ctxOk() && _bgmBus) {
    try {
      _bgmBus.gain.cancelScheduledValues(_ctx.currentTime)
      _bgmBus.gain.setValueAtTime(0.0001, _ctx.currentTime)
    } catch (e) {}
  }
}

/** 切后台用：挂起整个 context（比只停 BGM 更彻底，也省电） */
function suspend () {
  if (_bgmTimer) { clearInterval(_bgmTimer); _bgmTimer = null }
  if (ctxOk() && _ctx.suspend) { try { _ctx.suspend() } catch (e) {} }
}

/** 回到前台：恢复 context 并（如果玩家开着音乐）续上 BGM */
function resume () {
  if (!ctxOk()) return
  if (_ctx.resume) { try { _ctx.resume() } catch (e) {} }
  if (_wantBgm && _bgmOn && !_bgmTimer) {
    _bgmNext = _ctx.currentTime + 0.08
    scheduler()
    _bgmTimer = setInterval(scheduler, LOOKAHEAD_MS)
  }
}

// ---------- 对外开关 ----------
function setSfx (on) {
  _sfxOn = !!on
  if (!_sfxOn) stopClip()      // 关音效时把还在笑的语音也掐掉
  saveSettings()
  return _sfxOn
}
function setBgm (on) {
  _bgmOn = !!on
  saveSettings()
  if (_bgmOn) { if (_wantBgm) startBgm() }
  else stopBgm()
  return _bgmOn
}
function sfxOn () { return _sfxOn }
function bgmOn () { return _bgmOn }

/** 给设置界面用：一次切换 */
function toggleSfx () { return setSfx(!_sfxOn) }
function toggleBgm () { return setBgm(!_bgmOn) }

function isReady () { return _ready && ctxOk() }

/** 音量倍率：0~2，1 = 当前基准（已 2×）。persist=false 时只改总线不写盘（拖拽过程用） */
function clampVol (v) { v = Number(v); if (!isFinite(v)) v = 1; return Math.max(0, Math.min(2, v)) }
function setSfxVol (m, persist) {
  _sfxMul = clampVol(m)
  if (ctxOk() && _sfxBus) { try { _sfxBus.gain.value = VOL_SFX * _sfxMul } catch (e) {} }
  if (persist !== false) saveSettings()
  return _sfxMul
}
function setBgmVol (m, persist) {
  _bgmMul = clampVol(m)
  if (ctxOk() && _bgmBus) { try { _bgmBus.gain.value = VOL_BGM * _bgmMul } catch (e) {} }
  if (persist !== false) saveSettings()
  return _bgmMul
}
function sfxVol () { return _sfxMul }
function bgmVol () { return _bgmMul }

/** 启动时调用：读存档 + 尝试建 context（真正解锁等首次触摸） */
function init () {
  loadSettings()
  ensureCtx()
}

module.exports = {
  init, unlock, play, playClip, stopClip, clipAllowed,
  startBgm, stopBgm, suspend, resume,
  setSfx, setBgm, toggleSfx, toggleBgm, sfxOn, bgmOn,
  setSfxVol, setBgmVol, sfxVol, bgmVol,
  isReady,
  // 测试用
  _sfxNames: Object.keys(SFX),
  _clipNames: Object.keys(CLIPS),
  _resetForTest () {
    for (const k in _last) delete _last[k]   // _last 是 const，只能清空不能重新赋值
    stopBgm()
    _clipLast = 0
    _sfxOn = true; _bgmOn = true; _wantBgm = false; _sfxMul = 1; _bgmMul = 1
  }
}
