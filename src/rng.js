/**
 * 可复现随机数
 *
 * 两个用途：
 *   1. 每日挑战：用日期做种子，所有玩家拿到同一套投放序列，成绩才可比较
 *   2. 批量模拟：固定种子重跑，用于难度校准与回归测试
 *
 * 算法 mulberry32：32 位状态、速度快、分布够好
 */

function mulberry32 (a) {
  let t = a >>> 0
  return function () {
    t = (t + 0x6D2B79F5) >>> 0
    let x = t
    x = Math.imul(x ^ (x >>> 15), 1 | x)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

let current = null   // null = 用系统随机

const RNG = {
  /** 传入数字则切换到可复现模式，传 null 恢复真随机 */
  seed (n) {
    current = (typeof n === 'number' && isFinite(n)) ? mulberry32(n) : null
  },
  random () {
    return current ? current() : Math.random()
  },
  /** 当前是否处于种子模式 */
  seeded () {
    return current !== null
  }
}

module.exports = { RNG, mulberry32 }
