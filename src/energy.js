/**
 * 体力系统（纯逻辑，不碰存储、不读系统时间）。
 *
 * 规则（用户定）：上限 30，玩一局扣 5，每 6 分钟恢复 1 点。
 *
 * 为什么所有函数都要求显式传入 `now`：
 *   体力本质是「时间换资源」，逻辑里直接调 Date.now() 就没法写确定性单测了
 *   —— 测试要么靠 sleep 要么靠改系统时钟。把 now 当参数传进来，
 *   「挂机 3 小时应该回满」这种用例一行就能验完。
 *   调用方（game.js）统一用 A.now() 传进来。
 *
 * 为什么满了要把时间戳推到 now：
 *   不推的话，玩家满体力挂机 10 小时后回来，累积的时间会让他接下来
 *   连续好几局都「瞬间回满」——等于白送。满了就重置计时，恢复节奏才稳定。
 */

/** 体力上限 */
const ENERGY_MAX = 30
/** 玩一局消耗多少体力 */
const ENERGY_PER_PLAY = 5
/** 恢复 1 点体力需要多少毫秒（6 分钟） */
const ENERGY_RECOVER_MS = 6 * 60 * 1000

/**
 * 把任意输入洗成合法体力状态。
 * 存档可能是旧版本（没这个字段）、被手改坏、或者数值溢出，统一兜住。
 */
function normalize (raw, now) {
  const n = (typeof now === 'number' && isFinite(now)) ? now : 0
  let v = 0
  let t = n
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rv = Number(raw.v)
    if (isFinite(rv)) v = rv
    const rt = Number(raw.t)
    if (isFinite(rt)) t = rt
  }
  // 存档时间戳可能在未来（改过系统时间 / 换设备）：夹到 now，避免出现负的恢复时间
  if (t > n) t = n
  // 体力夹到 [0, MAX]
  v = Math.max(0, Math.min(ENERGY_MAX, Math.floor(v)))
  return { v, t }
}

/**
 * 按时间推进恢复。传入当前时间，返回推进后的状态（不修改入参）。
 *
 * 关键点：只消费「整段」的恢复时间，余数留在 t 里。
 * 比如 t 距 now 有 8 分钟 → 只回 1 点，t 前进 6 分钟，剩下 2 分钟继续攒着。
 * 如果这里直接把 t 设成 now，那 2 分钟就蒸发了，恢复速度会平白变慢。
 */
function tick (raw, now) {
  const e = normalize(raw, now)
  if (e.v >= ENERGY_MAX) return { v: ENERGY_MAX, t: now }
  const elapsed = now - e.t
  if (elapsed < ENERGY_RECOVER_MS) return e
  const gained = Math.floor(elapsed / ENERGY_RECOVER_MS)
  return {
    v: Math.min(ENERGY_MAX, e.v + gained),
    t: e.t + gained * ENERGY_RECOVER_MS
  }
}

/** 当前是否玩得起一局 */
function canPlay (e, now) {
  const n = (typeof now === 'number' && isFinite(now)) ? now : 0
  return tick(e, n).v >= ENERGY_PER_PLAY
}

/**
 * 扣掉一局的体力。返回推进并扣除后的状态。
 * 体力不够时**不扣**（返回推进后的原状态），调用方靠 canPlay 提前拦，
 * 这里是最后一道保险，避免扣出负数。
 */
function spend (e, now) {
  const cur = tick(e, now)
  if (cur.v < ENERGY_PER_PLAY) return cur
  return { v: cur.v - ENERGY_PER_PLAY, t: cur.t }
}

/** 直接加体力（广告恢复、礼包发放），封顶到上限 */
function add (e, n, now) {
  const cur = tick(e, now)
  const gain = Number(n)
  if (!isFinite(gain) || gain <= 0) return cur
  return { v: Math.min(ENERGY_MAX, cur.v + Math.floor(gain)), t: cur.t }
}

/**
 * 距离「再恢复 1 点」还有多少毫秒。满体力返回 0。
 * UI 用它显示 mm:ss 倒计时。
 */
function nextRecoverIn (e, now) {
  const cur = tick(e, now)
  if (cur.v >= ENERGY_MAX) return 0
  return Math.max(0, cur.t + ENERGY_RECOVER_MS - now)
}

/** 距回满还需要多少毫秒（满体力为 0）。用于「体力不足」时告知玩家要等多久 */
function fullIn (e, now) {
  const cur = tick(e, now)
  if (cur.v >= ENERGY_MAX) return 0
  const need = ENERGY_MAX - cur.v
  // 当前这一格还剩多久 + 之后还需要的整格数
  return (need - 1) * ENERGY_RECOVER_MS + (cur.t + ENERGY_RECOVER_MS - now)
}

/** 把毫秒格式化成 m:ss，给 UI 用 */
function fmtLeft (ms) {
  const s = Math.max(0, Math.ceil(ms / 1000))
  const m = Math.floor(s / 60)
  return m + ':' + String(s % 60).padStart(2, '0')
}

module.exports = {
  ENERGY_MAX,
  ENERGY_PER_PLAY,
  ENERGY_RECOVER_MS,
  normalize,
  tick,
  canPlay,
  spend,
  add,
  nextRecoverIn,
  fullIn,
  fmtLeft
}
