/**
 * 水果配置表
 * 从葡萄到巨无霸共 16 级，半径递增，颜色递进（等级 = 数组下标，MAX_LEVEL = 15）
 */

const { RNG } = require('./rng.js')

const FRUITS = [
  { name: '葡萄', r: 22, color: '#A78BFA' },
  { name: '樱桃', r: 28, color: '#FB7185' },
  { name: '橘子', r: 35, color: '#FB923C' },
  { name: '柠檬', r: 43, color: '#FACC15' },
  { name: '猕猴桃', r: 52, color: '#84CC16' },
  { name: '番茄', r: 61, color: '#EF4444' },
  { name: '桃子', r: 71, color: '#FDBA74' },
  { name: '菠萝', r: 82, color: '#EAB308' },
  { name: '椰子', r: 94, color: '#B45309' },
  { name: '半瓜', r: 107, color: '#F43F5E' },
  { name: '西瓜', r: 121, color: '#22C55E' },
  { name: '蜜瓜', r: 136, color: '#65A30D' },
  { name: '菠萝蜜', r: 152, color: '#CA8A04' },
  { name: '南瓜', r: 169, color: '#EA580C' },
  { name: '榴莲', r: 187, color: '#4D7C0F' },
  { name: '巨无霸', r: 206, color: '#15803D' }
]

/** 炸弹：碰到任何水果就引爆，清除周围一片 */
const BOMB_LEVEL = -1
const BOMB = { name: '炸', r: 30, color: '#1F2937' }
const BOMB_RATE = 0.06   // 投放时出现炸弹的概率

/** 石头：不能合成，只能被炸弹或「清扫」清掉，后期用来制造难度 */
const STONE_LEVEL = -2
const STONE = { name: '石', r: 36, color: '#78716C' }

const MAX_LEVEL = FRUITS.length - 1

/**
 * 全局分数倍率：合成得分、关卡目标、无尽阶段门槛、难度分档步长都按它同步放大，
 * 所以调它**只改变数字观感，不改变难度**（比值不变 = 通关率不变）。
 * 1.5 = 用户要求「整体分上线提到原来的 1.5 倍」：同样的表现换来更大的数字，
 * 排行榜和结算页的观感更唬人。
 */
const SCORE_SCALE = 1.5

/** 合成为 level 级水果时获得的分数 */
function scoreOf (level) {
  // 1, 3, 6, 10, 15 ... 等级越高分越高，鼓励往大合成（再乘 SCORE_SCALE）
  return Math.round(((level * (level + 1)) / 2) * SCORE_SCALE)
}

/** 随机投放一个 0 ~ max 级的水果 */
function randomLevel (max) {
  const m = max == null ? 4 : max
  return Math.floor(RNG.random() * (m + 1))
}

/**
 * 投放抽取
 * @param {object|number} opts
 *   对象：{ stone: 石头率 0~1, maxLevel: 最大投放等级 0~10 }
 *   数字：兼容旧用法，视为难度档 0~5（内部换算成石头率）
 */
function rollNext (opts) {
  const o = typeof opts === 'number'
    ? { stone: Math.min(0.18, opts * 0.035), maxLevel: 4 }
    : (opts || {})
  const stoneRate = o.stone || 0
  const maxLevel = o.maxLevel == null ? 4 : o.maxLevel
  if (RNG.random() < stoneRate) return STONE_LEVEL
  if (RNG.random() < BOMB_RATE) return BOMB_LEVEL
  return randomLevel(maxLevel)
}

/** 统一的规格查询：炸弹、石头、水果都能取到名字/半径/颜色 */
function specOf (level) {
  if (level === BOMB_LEVEL) return BOMB
  if (level === STONE_LEVEL) return STONE
  return FRUITS[level]
}

module.exports = {
  FRUITS, MAX_LEVEL, scoreOf, randomLevel,
  BOMB, BOMB_LEVEL, BOMB_RATE, rollNext, specOf,
  STONE, STONE_LEVEL, SCORE_SCALE
}
