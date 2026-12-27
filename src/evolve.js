/**
 * 进化模式（EVOLVE）—— 反向合成
 *
 * 合成模式是「你往下丢水果，让它们碰在一起变大」；进化模式反过来：
 * **你自己就是那颗水果**，在屏幕里跑跳，吃掉同级/更小的水果长大，
 * 碰到比自己大的当场结束。
 *
 * 操作：左右移动 + 跳跃（手机端底部三个虚拟按键，电脑端 ← → / 空格）
 *
 * ── 为什么这样设计 ────────────────────────────────────────────
 *
 * 1. 升级自带代价：玩家半径随等级增长（22 → 206，巨无霸），越大越容易被砸中。
 *    否则「一直变大」会滚雪球，后期变成无敌扫荡。现在越大越难躲，
 *    风险与收益同步上升，这个张力是模式的核心。
 *
 * 2. 同级直接升级（就是合成），小的只给成长值。
 *    玩家因此要主动去够那些「刚好同级」的水果 —— 目标和之前一样明确，
 *    但代价是要穿过危险区。
 *
 * 3. 掉落物落地后不会立刻消失，而是停留几秒再腐烂。
 *    没有这一条，玩家只要左右晃就行，跳跃毫无意义；
 *    有了地面滞留物，才需要「跳过障碍」和「被夹住时起跳脱身」。
 *
 * 4. 难度只由存活时间和自身等级驱动，不设上限封顶：
 *    威胁率与掉落频率随时间单调上升，玩家等级越高、掉落的水果也越大。
 */

const { RNG } = require('./rng.js')
const { specOf, scoreOf, MAX_LEVEL, STONE_LEVEL } = require('./fruits.js')

// ---------- 物理与手感 ----------
const GRAVITY = 2100          // 玩家重力 px/s²（决定跳跃手感，别动）
const JUMP_V = -1200          // 起跳初速度 → 跳高 343px、滞空 1.14s
/**
 * ⚠️ 下面这段是**实测修正后**的口径，别再照旧注释想当然（旧注释说
 * 「跳高 343px 就是为了跳过巨无霸 r=206 的 1.5r=309px」，那只验算了**高度**，
 * 漏了「还得在空中待满横穿时间」这一半 —— 结论是错的）。
 *
 * _probe_jump.js 实测（长按跳，逐 4px 扫起跳时机）：
 *   玩家 Lv2 : 能跳 R≤140（R=140 窗口仅 4px），R≥160 完全跳不过
 *   玩家 Lv7 : 能跳 R≤120（窗口 8px）
 *   玩家 Lv12: 只能跳 R≤80
 * 原因：横穿所需时间 = 2×(R + 自身半径) / MOVE_SPEED，随体型一起变长；
 * 巨无霸 R=206 时是 1.15s，而总滞空只有 1.14s —— **几何上不可能跳过去**。
 * 所以「跳」在设定上只负责石头（r=36，任何等级都跳得过）和小果，
 * 大果只能靠跑位绕开，这是刻意的走位压力，不是 bug。
 * 想改这个上限，只能动 MOVE_SPEED / 滞空，动越障系数毫无意义（见 ABOVE_CLEAR）。
 */
const MOVE_SPEED = 420        // px/s
// 掉落物单独限速：不给上限的话，水果从顶到底只要 1 秒，
// 空中压根没有「跳起来接住」的窗口，横向跑位就能解决一切，跳跃沦为摆设。
// 限速后空中会停留约 2.5 秒，主动起跳接食才成为真选项。
const DROP_MAX_VY = 430
const RELEASE_DAMP = 0.80     // 松开方向键后的横向衰减（按 60fps 计）
const COYOTE = 0.10           // 土狼时间：离地后仍可起跳的宽限（手感关键）
/**
 * 落地缓冲：落地前这段时间内按过跳跃，落地瞬间自动起跳。
 * 没有它的话，「眼看要落地了按跳」会因为人在空中（coyote 已耗尽）被整下吃掉，
 * 玩家体感是「我明明按了却没跳」——这是横版游戏最典型的一种「手感差」。
 */
const JUMP_BUF = 0.13

/**
 * 「跳过去」判定的宽松度：玩家底部高于障碍中心的 ABOVE_CLEAR × 半径即算越过。
 * 0.5 = 必须高过障碍中心。
 *
 * ⚠️ 别指望调小它能多跳过几个障碍：_probe_jump.js 实测 0.38 与 0.50
 * **结果一字不差**（可跳过集合与成功窗口完全相同）。瓶颈在横向横穿时间，
 * 不在抬升高度（推导见 JUMP_V 上方注释）。留成具名常量只是让判定有明确出处，
 * 也让探针脚本能读到它。
 */
const ABOVE_CLEAR = 0.50

// ---------- 冲刺 ----------
// 沿当前朝向位移一段，带冷却。位移 ≈ DASH_SPEED * DASH_TIME ≈ 460px（约五分之三屏）。
// 冷却 1.6s 是刻意的「资源感」：不能靠连续冲刺无视所有掉落，得挑时机。
const DASH_SPEED = 1850       // 冲刺速度（常速 420 的约 4.4 倍）
const DASH_TIME = 0.25        // 冲刺持续秒数（原 0.22，配合提速拉长约 1.6 倍位移）
const DASH_CD = 1.6           // 冲刺冷却秒数

// ---------- 技能（局外成长带进来的）----------
/**
 * 技能与冲刺的根本区别：冲刺是**人人都有**的基础动作，技能是**玩出来的**。
 *
 * 所以技能参数整体偏保守、且都是「一次性 / 短时」的：护罩只有 1 层、
 * 冲击波只是把东西震飞（不消灭）、时缓只减速掉落物 2.5 秒。
 * 目的是让「带不带技能」不改变这个模式的基本难度 ——
 * 技能只买一个**失误补救**的机会，买不到「从此不会死」。
 *
 * 一次也只允许装 1 主动 + 1 被动，见 skills.js 的红线注释。
 */
const SLOW_FACTOR = 0.35      // 时缓期间掉落物吃到的 dt 倍率（玩家自己不受影响）
const SLOW_TIME = 2.5         // 时缓持续秒数
const SLOW_CD = 14
const SHOCK_R = 340           // 冲击波半径（约 1.4 个巨无霸身位）
const SHOCK_POWER = 1150      // 震飞初速（常速 420 的 2.7 倍）
const SHOCK_CD = 9
const DEVOUR_TIME = 1.8       // 吞噬持续秒数
const DEVOUR_R = 96           // 吞噬的额外吸附半径（叠加在玩家半径上）
const DEVOUR_CD = 20
const SHIELD_INVUL = 1.5      // 护罩碎掉后的无敌秒数
const SHIELD_SHOVE = 620      // 护罩碎掉瞬间把周围推开的力量（顺手清出落脚点）
const SHIELD_SHOVE_R = 300
const JUMP2_V = -1000         // 二段跳初速（比首跳 -1200 矮一档，避免被用来无限拉高）
const MAGNET_R = 280          // 磁力吸附半径
const MAGNET_PULL = 130       // 磁力吸附速度 px/s

// ---------- 终极技能（王耀水晶兑换，见 skills.js ULTRA_SKILLS）----------
// 与普通技能的区别写在这里：普通技能是「在规则内争取余地」，终极技能是「把规则关掉」。
// 所以下面这些常量都刻意给得很夸张 —— 一个王耀水晶要攒几十抽，
// 换来一个温吞的效果等于欺骗玩家。
const ULT_DEVOUR_TIME = 5.0   // 万象吞噬：持续秒数
const ULT_DEVOUR_CD = 45
const ULT_FREEZE_TIME = 4.0   // 时停领域：掉落物完全静止的秒数
const ULT_FREEZE_CD = 40
const ULT_IMMORTAL_TIME = 8.0 // 不灭金身：无敌秒数
const ULT_IMMORTAL_CD = 50
const ULT_IMMORTAL_MUL = 1.6  // 不灭金身期间的移速倍率
const ULT_ASCEND_CD = 45      // 霸者降临：瞬发 + 霸体。45 秒一轮，满级 37.8 —— 「最超标」就该转得过来
const ULT_ASCEND_LEVEL = 10   // 霸者降临直接进化到的等级（半瓜）
// 霸者形态（v2 重做）：瞬发吞场之后进入的一段持续形态。
// 设计目标只有一个字：横。别的技能帮你**活命**，这个直接帮你**赢**——
// 形态内全场万物皆可吃（含石头与比自己大的）、全场磁吸、得分 ×2、死不了；
// 结束再送一段无敌缓冲，防止「形态一断立刻被旁边的巨无霸撞死」这种窝囊死法
// （这也是老版万象吞噬最被骂的一点，这里不重蹈覆辙）。
const ULT_ASCEND_TIME = 6     // 霸体基础时长（每级 +1 秒 → 满级 8 秒）
const SOV_PULL_R = 420        // 霸体磁吸半径：几乎全屏（跑道宽 750）
const SOV_PULL = 240          // 霸体吸附速度基数（px/s），比磁力被动的拉力猛得多
const SOV_SCORE_MUL = 2       // 霸体期间得分 ×2（与璀璨馈赠叠乘 → 最高 ×4）
const SOV_TAIL_INVUL = 1.5    // 霸体结束后的无敌缓冲
const ULT_DEVOUR_PULL_R = 260    // 万象吞噬形态自带磁吸半径（小于霸体的 420，分级）
const ULT_DEVOUR_PULL = 150      // 万象吞噬形态吸附速度基数
const ULT_DEVOUR_R = 130      // 万象吞噬的碰撞外扩（比普通吞噬的 96 更大）
// 普通主动技「吞噬」的磁吸：三级分级里最小的一档（190 < 万象 260 < 霸体 420）。
// 吸力同样最小（120 < 150 < 240）—— 普通技能不该有终极形态的覆盖面。
const DEVOUR_PULL_R = 190
const DEVOUR_PULL = 120

// ---------- 技能等级成长（由局外碎片升级驱动，见 skills.js）----------
/**
 * 升级只改**已有的技能**：延长时间、扩大范围、缩短冷却。
 * 刻意不让它改「能不能做到」这类质变（比如让时缓变成时停），
 * 那是终极技能该干的事 —— 普通技能升到满级也只是「原来的手段更好用」。
 *
 * 冷却用「每级减百分之几」而不是固定秒数：基础冷却从 9 秒到 20 秒差一倍多，
 * 固定减秒会让短冷却的技能被削过头（减到接近 0），按比例才一致。
 */
const GROW_P = {
  shield: { invul: 0.3 },                    // 护罩破碎后无敌 1.5 → 2.7 秒
  doubleJump: { jump2: 0.045 },              // 二段跳初速 -1000 → -1180（越负越高）
  magnet: { r: 0.12, pull: 0.10 }            // 吸附范围 280 → 414、吸力 +40%
}
const GROW_A = {
  shock: { r: 0.06, cd: 0.08 },              // 范围 340 → 422、冷却 9 → 6.1 秒
  slow: { time: 0.35, cd: 0.06 },            // 持续 2.5 → 3.9 秒、冷却 14 → 10.6 秒
  devour: { time: 0.25, r: 0.05, cd: 0.06 }  // 持续 1.8 → 2.8 秒、冷却 20 → 15.2 秒
}
const GROW_U = {
  ultDevour: { time: 0.5, cd: 0.07 },                       // 5 → 6 秒
  ultFreeze: { time: 0.4, cd: 0.07 },                       // 4 → 4.8 秒
  ultImmortal: { time: 0.6, cd: 0.07, spd: 0.08 },          // 8 → 9.2 秒、移速更快
  ultAscend: { level: 2, time: 1, cd: 0.08 }                // 直上 10 → 14 级、霸体 6 → 8 秒
}

function lvClamp (v, max) {
  const n = Math.floor(v)
  if (!isFinite(n) || n < 1) return 1
  return Math.min(max, n)
}

/**
 * 把「装备 + 各自等级」解算成这一局真正要用的数值。
 * 只解算**当前装备的那一个**主动 / 被动 / 终极：没装的不算，装了但没升级的就是基础值。
 */
function resolveGrowth (sk) {
  const p = sk.passive, a = sk.active, u = sk.ultra
  const lp = lvClamp(sk.lvP || 1, 5)
  const la = lvClamp(sk.lvA || 1, 5)
  const lu = lvClamp(sk.lvU || 1, 3)
  const kp = lp - 1, ka = la - 1, ku = lu - 1
  const gp = GROW_P[p], ga = GROW_A[a], gu = GROW_U[u]
  const cdA = ga ? skillCdOf(a) * (1 - ga.cd * ka) : skillCdOf(a)
  const cdU = gu ? ultraCdOf(u) * (1 - gu.cd * ku) : ultraCdOf(u)
  return {
    lvP: lp, lvA: la, lvU: lu,
    shieldInvul: SHIELD_INVUL + ((p === 'shield' && gp) ? gp.invul * kp : 0),
    jump2V: JUMP2_V * ((p === 'doubleJump' && gp) ? (1 + gp.jump2 * kp) : 1),
    magnetR: MAGNET_R * ((p === 'magnet' && gp) ? (1 + gp.r * kp) : 1),
    magnetPull: MAGNET_PULL * ((p === 'magnet' && gp) ? (1 + gp.pull * kp) : 1),
    shockR: SHOCK_R * ((a === 'shock' && ga) ? (1 + ga.r * ka) : 1),
    slowTime: SLOW_TIME + ((a === 'slow' && ga) ? ga.time * ka : 0),
    devourTime: DEVOUR_TIME + ((a === 'devour' && ga) ? ga.time * ka : 0),
    devourR: DEVOUR_R * ((a === 'devour' && ga) ? (1 + ga.r * ka) : 1),
    skillCdMax: Math.max(1, Math.round(cdA * 10) / 10),
    ultDevourTime: ULT_DEVOUR_TIME + ((u === 'ultDevour' && gu) ? gu.time * ku : 0),
    ultFreezeTime: ULT_FREEZE_TIME + ((u === 'ultFreeze' && gu) ? gu.time * ku : 0),
    ultImmortalTime: ULT_IMMORTAL_TIME + ((u === 'ultImmortal' && gu) ? gu.time * ku : 0),
    ultImmortalSpd: ULT_IMMORTAL_MUL + ((u === 'ultImmortal' && gu) ? gu.spd * ku : 0),
    ultAscendLevel: ULT_ASCEND_LEVEL + ((u === 'ultAscend' && gu) ? gu.level * ku : 0),
    ultAscendTime: ULT_ASCEND_TIME + ((u === 'ultAscend' && gu) ? gu.time * ku : 0),
    ultraCdMax: Math.max(1, Math.round(cdU * 10) / 10)
  }
}

// ---------- 技能说明浮层（奖励中心长按用）----------
/**
 * 把单个技能的等级解算成可读的效果行。
 * @returns {{cd:number, lines:string[], nextLines:string[]|null}}
 */
function formatSkillEffect (id, lv) {
  const isUltra = id && (id.indexOf('ult') === 0)
  const maxLv = isUltra ? 3 : 5
  const clamped = Math.max(1, Math.min(maxLv, lv || 1))
  const g = skillGrowth(id, clamped)
  const gn = (clamped < maxLv) ? skillGrowth(id, clamped + 1) : null
  return {
    cd: isUltra ? (g.ultraCdMax || 0) : (g.skillCdMax || 0),
    lines: effectLines(id, g),
    nextLines: gn ? effectLines(id, gn) : null
  }
}

/** 根据 id 构造一个只带该技能的 normalizeSkills 入参 */
function skillGrowth (id, lv) {
  if (id === 'shield') return resolveGrowth(normalizeSkills({ passive: 'shield', lvP: lv }))
  if (id === 'doubleJump') return resolveGrowth(normalizeSkills({ passive: 'doubleJump', lvP: lv }))
  if (id === 'magnet') return resolveGrowth(normalizeSkills({ passive: 'magnet', lvP: lv }))
  if (id === 'shock') return resolveGrowth(normalizeSkills({ active: 'shock', lvA: lv }))
  if (id === 'slow') return resolveGrowth(normalizeSkills({ active: 'slow', lvA: lv }))
  if (id === 'devour') return resolveGrowth(normalizeSkills({ active: 'devour', lvA: lv }))
  if (id === 'ultDevour') return resolveGrowth(normalizeSkills({ ultra: 'ultDevour', lvU: lv }))
  if (id === 'ultFreeze') return resolveGrowth(normalizeSkills({ ultra: 'ultFreeze', lvU: lv }))
  if (id === 'ultImmortal') return resolveGrowth(normalizeSkills({ ultra: 'ultImmortal', lvU: lv }))
  if (id === 'ultAscend') return resolveGrowth(normalizeSkills({ ultra: 'ultAscend', lvU: lv }))
  return {}
}

function effectLines (id, g) {
  if (id === 'shield') return ['破碎后无敌 ' + g.shieldInvul.toFixed(1) + ' 秒']
  if (id === 'doubleJump') return ['二段跳初速 ' + Math.round(Math.abs(g.jump2V)) + ' px/s']
  if (id === 'magnet') return ['吸附半径 ' + Math.round(g.magnetR) + ' px', '吸附速度 ' + Math.round(g.magnetPull) + ' px/s']
  if (id === 'shock') return ['震飞半径 ' + Math.round(g.shockR) + ' px', '冷却 ' + g.skillCdMax.toFixed(1) + ' 秒']
  if (id === 'slow') return ['减速持续 ' + g.slowTime.toFixed(1) + ' 秒', '冷却 ' + g.skillCdMax.toFixed(1) + ' 秒']
  if (id === 'devour') return ['吞噬持续 ' + g.devourTime.toFixed(1) + ' 秒', '吸附半径 ' + Math.round(g.devourR) + ' px', '冷却 ' + g.skillCdMax.toFixed(1) + ' 秒']
  if (id === 'ultDevour') return ['万物皆可吞 ' + g.ultDevourTime.toFixed(1) + ' 秒', '身边一切自动吸过来（含石头）', '冷却 ' + g.ultraCdMax.toFixed(1) + ' 秒']
  if (id === 'ultFreeze') return ['全场静止 ' + g.ultFreezeTime.toFixed(1) + ' 秒', '冷却 ' + g.ultraCdMax.toFixed(1) + ' 秒']
  if (id === 'ultImmortal') return ['无敌 ' + g.ultImmortalTime.toFixed(1) + ' 秒', '移速 × ' + g.ultImmortalSpd.toFixed(2), '冷却 ' + g.ultraCdMax.toFixed(1) + ' 秒']
  if (id === 'ultAscend') return ['直升 ' + g.ultAscendLevel + ' 级 + 吞全场', '霸体 ' + g.ultAscendTime.toFixed(0) + ' 秒 · 万物皆吃 · 得分 ×' + SOV_SCORE_MUL, '冷却 ' + g.ultraCdMax.toFixed(1) + ' 秒']
  return []
}

/** 装备的技能配置（game.js 从库存里取）。缺省 = 不装 */
function normalizeSkills (opts) {
  const o = opts || {}
  return {
    active: typeof o.active === 'string' ? o.active : '',
    passive: typeof o.passive === 'string' ? o.passive : '',
    ultra: typeof o.ultra === 'string' ? o.ultra : '',
    // 三个装备位各自的等级（局外用碎片升的）。缺省 1 级 = 基础值。
    lvA: typeof o.lvA === 'number' ? o.lvA : 1,
    lvP: typeof o.lvP === 'number' ? o.lvP : 1,
    lvU: typeof o.lvU === 'number' ? o.lvU : 1,
    // 护罩层数由 skills.js 的 shieldLvOf 算好传进来（那边才知道库存和上限），
    // 这里只负责用。归零规则：没装护罩技能就是 0 层，层数再高也没用。
    shieldLv: (function () {
      const n = Math.floor(o.shieldLv)
      if (!isFinite(n) || n < 1) return 1
      return Math.min(5, n)
    })()
  }
}

/** 主动技能对应的冷却秒数（'' = 没装，返回 0） */
function skillCdOf (active) {
  if (active === 'shock') return SHOCK_CD
  if (active === 'slow') return SLOW_CD
  if (active === 'devour') return DEVOUR_CD
  return 0
}

/** 终极技能对应的冷却秒数 */
function ultraCdOf (ultra) {
  if (ultra === 'ultDevour') return ULT_DEVOUR_CD
  if (ultra === 'ultFreeze') return ULT_FREEZE_CD
  if (ultra === 'ultImmortal') return ULT_IMMORTAL_CD
  if (ultra === 'ultAscend') return ULT_ASCEND_CD
  return 0
}

// ---------- 掉落物 ----------
const DROP_LIFE = 5.0         // 落地后存在秒数
const DROP_WARN = 3.4         // 从这一秒开始闪烁提示即将消失
const MAX_LANDED = 16         // 地面滞留上限（原 22：配合放慢的下落节奏，减少堆场）
// 掉落节奏。注意：掉落是按**时间间隔**生成的、不按面积，所以场地放大到 3 倍后
// 玩家身边的威胁密度会被稀释成 1/3，难度凭空掉一档。
// 下面这组数值已按面积补偿（约 ÷2.8），让「屏幕内的威胁密度」维持不变。
// （更早的一版 1.15s / 0.12 实测平均只活 22.8 秒、p10 仅 8 秒，开局就被砸死太劝退）
// 注意补偿不能是整整 3 倍：场地变大本身就让「躲开」变容易了，
// 实测按 ÷2.8 补偿后平均存活从 45s 掉到 31.9s、p10 只剩 13 秒（劝退），
// 说明补过头。这组是回调后的值，目标区间仍是平均 40~50 秒。
// 放慢版：上方那组实测「像下雨」，玩家反馈下落太频繁、场上水果太多，
// 这里整体拉长约 1.5 倍间隔，并把爬升放缓，让全程都不至于密到看不清。
// 目标区间相应放宽到平均 55~95 秒（<30s 劝退、>150s 说明难度没跟上）。
// ↑ 这是**最终**口径；上面几段「40~50 秒」是更早一版的迭代记录，别再照着它调。
const SPAWN_START = 0.95      // 初始掉落间隔（秒）—— 原 0.68
const SPAWN_MIN = 0.50        // 最快掉落间隔 —— 原 0.55，后期实测偏松，小幅收紧
const SPAWN_RAMP = 0.0011     // 每秒缩短的间隔（比 0.0018 更缓，全程都不太密）
const DANGER_START = 0.05     // 初始「掉比自己大的」概率（原 0.07：致死障碍少一点，更耐玩）
// 威胁率封顶与爬升：这次只动「长局」，短局几乎碰不到 ——
// DANGER_RAMP 0.0016 → 0.0019 让 60 秒时从 0.146 抬到 0.164；
// DANGER_MAX 0.28 → 0.34 只影响 140 秒以后（原值在 t≈144 触顶）。
// 前期（<30 秒）差值不到 0.01，开局手感不变。
const DANGER_MAX = 0.34
const DANGER_RAMP = 0.0019    // 每秒增加的威胁率（原 0.0020 → 0.0016 → 现在回调一档）

// 到顶（Lv15 巨无霸）后没有「更大的水果」了，威胁只能靠石头。
// 石头观感最硬、也最劝退，所以只让一部分威胁变成石头，
// 其余给一颗巨无霸（同级 = 可吃，走「到顶加分」），到顶后不至于只剩挨砸。
const STONE_SHARE = 0.4       // 到顶后威胁里石头的占比（原 100%）

// ---------- 滚石（横向威胁）----------
/**
 * 为什么加它：之前场上所有威胁都从**正上方**垂直落下，落点在生成那一瞬间就定死了。
 * 玩家只要看准空位站着，就永远不会死 —— 这就是「玩得仔细基本死不了」的根因，
 * 不是密度不够。加密只会让屏幕变花，不会让玩家多做一个动作。
 *
 * 滚石补的是**另一个方向**：沿地面从视野一侧滚进来，落点会随时间移动。
 * 它带来三个现有威胁给不了的东西：
 *   ① 跳跃从摆设变成刚需（以前跳只为够空中果，现在得靠它跨过滚石）；
 *   ② 逼玩家离开「贴边站桩」这个最稳的苟法（滚石会一路碾到边上）；
 *   ③ 存在**唯一的正解动作**（跳过去 / 冲刺穿到它背后），技巧有表达空间。
 *
 * 出现条件刻意 gate 在存活 16 秒之后：开局先让玩家看清场地，不至于一进场就被横着撞死。
 * 之后间隔逐秒缩短；超载的 6 秒里冻结生成 —— 那是玩家自己攒出来的爽点，
 * 不该被一颗从侧面滚来的石头打断。
 */
const ROLL_FROM = 16          // 第几秒开始出现滚石
const ROLL_R = 40             // 半径（普通石头 36，略大一圈，滚动时看得清）
const ROLL_SPEED_BASE = 300   // 初始滚动速度
const ROLL_SPEED_MAX = 470    // 速度上限（随存活时间与觉醒阶数提升）
const ROLL_GAP_BASE = 8.5     // 初始间隔秒数
const ROLL_GAP_MIN = 3.6      // 间隔下限
const ROLL_GAP_RAMP = 0.03    // 每秒缩短的间隔
const ROLL_OFFSET = 560       // 在玩家左右这么远处生成（视野半宽 375，即视野外）
const ROLL_WARN = 0.7         // 生成后先在场外蓄势这么久，让边缘箭头先到场

// ---------- 到顶之后：超载觉醒 ----------
/**
 * 长到巨无霸（MAX_LEVEL）之后，原来的三条成长线同时断掉：
 *   ① p.level < MAX_LEVEL 恒 false → 成长值白攒、成长槽永远写「已达最大」；
 *   ② rollLevel 不再有「更大的水果」，威胁只剩石头 + 同级巨无霸；
 *   ③ 难度在 SPAWN_MIN / DANGER_MAX 封顶，之后每一秒都和上一秒一样。
 * 结果就是后期只剩「躲石头 + 刷分」：没有目标、没有起伏、没有高潮 —— 这才是
 * 「变成巨无霸之后就开始无聊」的根因，不是数值不够大、也不是难度不够高。
 *
 * 所以到顶后**换一条新的成长线**，而不是继续往上堆难度：
 *   吃果 → 攒超载能量 → 槽满进「超载」（6 秒：万物皆吃 / 金果雨 / 得分 x3 / 全屏磁吸）
 *        → 撑过一轮「觉醒 +1 阶」（永久得分倍率，数字继续往上走）
 *        → 阈值涨一点、倍率涨一点 → 再攒下一轮。
 * 同时给后期加一个**主动目标**：觉醒后一部分石头升级成「巨兽」，冲刺撞碎给高额
 * 分数和能量（不撞也能绕开，只是没奖励）。躲不再是唯一的解，手感从「苟」变回「抢」。
 *
 * ⚠️ 全部逻辑 gate 在 p.level >= MAX_LEVEL：到顶之前这一整段和不存在一样，
 * 前期难度、掉落表、得分一字不改（老玩家的手感不能被后期玩法带偏）。
 */
const OVERDRIVE_TIME = 6.0        // 一轮超载持续秒数
const OVERDRIVE_SCORE_MUL = 3     // 超载期间得分倍率
const OVERDRIVE_SPEED_MUL = 1.35  // 超载期间移速倍率
const OVERDRIVE_R = 160           // 超载期间吞噬判定外扩（> 万象 130）
const OVERDRIVE_PULL_R = 520      // 超载全屏磁吸半径
const OVERDRIVE_PULL = 320        // 超载磁吸速度
// 收尾无敌刻意取消：超载已经把风险拿走 6 秒，再送 1.5 秒绝对安全，
// 后面任何新机制（天象 / 赌命 / 巨兽）都会被这段安全感冲淡。保留常量 = 0
// 是为了让「有没有送无敌」成为一条可以被单测直接验的显式判据。
const OVERDRIVE_TAIL_INVUL = 0
const CHARGE_BASE = 100           // 第 1 阶超载所需能量（第一次要来得快，给即时惊喜）
const CHARGE_STEP = 35            // 每觉醒一阶 +35：后面几轮明显更耐攒，节奏才有起伏
const CHARGE_MAX = 280            // 阈值封顶，别让后期一轮等太久
const AWAKEN_SCORE_STEP = 0.25    // 每阶永久得分倍率 +0.25
const AWAKEN_SCORE_MAX = 3        // 永久倍率封顶（与超载 x3 叠乘 → 最高 x9）
const GOLD_R = 54                 // 金果半径：小、密、好接，不挡视线
const GOLD_SPAWN_RATE = 0.45      // 超载期间掉落间隔倍率（金果雨）
const TITAN_R = 110               // 巨兽半径（普通石头 36，明显大一圈）
const TITAN_SCORE = 120           // 撞碎 / 吞掉巨兽的固定分（再乘所有倍率）
const TITAN_RATE_BASE = 0.12      // 觉醒 1 阶时石头变巨兽的概率
const TITAN_RATE_STEP = 0.08      // 每阶 +0.08
const TITAN_RATE_MAX = 0.55       // 封顶

// ---------- 到顶之后：天象轮换（后期「变化」）----------
/**
 * 到顶后每 25 秒换一条规则。五种天象分别改重力、风向、地面高度、光照和
 * 掉落收益，玩家每半分钟就得换一套打法 —— 这是「场景变了」，不是又一层倍率。
 * 全部 gate 在 p.level >= MAX_LEVEL：到顶之前 skyId 恒 null，前期一字不改。
 */
const SKY_PERIOD = 25
const SKY_LIST = ['lowg', 'wind', 'tide', 'night', 'gold']
const SKY_NAME = {
  lowg: '低重力夜', wind: '横风', tide: '涨潮', night: '极夜', gold: '金雨'
}
const SKY_TIP = {
  lowg: '跳得更高 · 滞空更久',
  wind: '掉落物斜着飞',
  tide: '地面被潮水抬高',
  night: '视野只剩身边一圈',
  gold: '金果雨 · 得分 x1.5'
}
const SKY_GRAVITY = { lowg: 0.55 }
const SKY_WIND = { wind: 165 }
const SKY_TIDE = { tide: 150 }
const SKY_SPAWN = { gold: 0.62 }
const SKY_DANGER = { gold: 0.5 }
const SKY_SCORE = { gold: 1.5 }
const SKY_DEFAULT = {
  gravity: 1, wind: 0, tide: 0, spawnMul: 1, dangerMul: 1, scoreMul: 1
}

// ---------- 自愿加注（后期「风险」）----------
/** 玩家自己按下的 15 秒高危期：威胁变多、得分暴涨，护罩/无敌/吞噬一律失效。 */
const WAGER_TIME = 15
const WAGER_STACK_MAX = 2
const WAGER_SCORE_STEP = 4        // 倍率 = 1 + 4 × 层数（1 层 x5，2 层 x9）
const WAGER_DANGER_STEP = 0.30    // 每层威胁率 +0.30
const WAGER_SPAWN_STEP = 0.25     // 每层掉落间隔 ×(1 - 0.25 × 层数)

// ---------- 吞噬连段（全局「技巧表达」）----------
/**
 * 连段只在玩家**主动碰撞吃到**时才记：超载/霸体的瞬发吞场是系统给的分，
 * 不该算成操作打出来的表现。空中吃 / 冲刺吃各记 2，地面吃记 1。
 * 不加成分数 —— 它的回报是评级、视觉与结算记录，避免分数再通胀。
 */
const CHAIN_WINDOW = 2.2
const CHAIN_GRADES = [
  { min: 22, g: 'SSS' }, { min: 16, g: 'SS' }, { min: 12, g: 'S' },
  { min: 8, g: 'A' }, { min: 5, g: 'B' }, { min: 3, g: 'C' }, { min: 0, g: '' }
]

// 可吃掉落里「同级（直接合成）」的占比。原版约 25%，升级太快；
// 调低到 ~13% 让升级节奏明显变慢（其余大多是小一级，只能走成长值慢慢磨）。
const SAME_P = 0.13

/** 场地宽度相对屏幕的倍数。3 = 横向三屏，必须配摄像机跟随 */
const WORLD_SCALE = 3

/** 摄像机 x：让玩家尽量居中，但不越过场地两端 */
function cameraX (w, viewW) {
  if (w.width <= viewW) return 0
  return Math.max(0, Math.min(w.width - viewW, w.player.x - viewW / 2))
}

// ---------- 升级 ----------
/** 升到下一级所需的成长值。比原版翻倍（2*level+4），升级明显变慢 */
function growthNeed (level) { return 2 * level + 4 }

/** 吃掉一个 d 级差值（自己等级 - 被吃等级）的水果能拿多少成长值。整体下调，磨得更久 */
function growthGain (d) {
  if (d === 0) return Infinity   // 同级：直接升级，不走成长值
  if (d === 1) return 1
  if (d === 2) return 0.5
  if (d === 3) return 0.25
  return 0.15                    // 差 4 级以上几乎没营养
}

const INVUL = 0.45            // 升级后的短暂无敌，避免变大瞬间被贴脸的水果秒掉

/** 当前天象参数；到顶之前恒返回默认值，前期物理与难度一字不改 */
function skyParams (w) {
  const id = w && w.skyId
  if (!id) return SKY_DEFAULT
  return {
    gravity: SKY_GRAVITY[id] || 1,
    wind: SKY_WIND[id] || 0,
    tide: SKY_TIDE[id] || 0,
    spawnMul: SKY_SPAWN[id] || 1,
    dangerMul: SKY_DANGER[id] || 1,
    scoreMul: SKY_SCORE[id] || 1
  }
}

/** 天象序号：25 秒一换、五种循环。切换与单测共用这一份判据 */
function skyIdAt (t) {
  const i = Math.floor(t / SKY_PERIOD)
  return SKY_LIST[((i % SKY_LIST.length) + SKY_LIST.length) % SKY_LIST.length]
}

/** 赌命得分倍率：1 层 x5、2 层 x9；没在赌命期恒为 1 */
function wagerScoreMul (w) {
  return w && w.wagerT > 0 ? 1 + WAGER_SCORE_STEP * w.wager : 1
}

/** 连段评级：只由连段数决定，HUD 与单测共用一份判据 */
function chainGradeOf (n) {
  for (const it of CHAIN_GRADES) if (n >= it.min) return it.g
  return ''
}

/** 有效地面：涨潮天象把地面抬高；退潮时 refreshDropGround 会自动交还重力 */
function groundY (w) { return w.ground - (w.tide || 0) }

/** 记一口主动吃到的果；up=true 表示评级刚升了一档（渲染层只在这一刻弹大字） */
function noteChain (w, ev, d) {
  const p = w.player
  const kind = p.dashLeft > 0 ? 'dash' : (!p.onGround ? 'air' : 'ground')
  const prev = w.chain
  w.chain += (kind === 'ground' ? 1 : 2)
  w.chainT = CHAIN_WINDOW
  if (w.chain > w.chainBest) w.chainBest = w.chain
  if (w.chainKinds[kind] !== undefined) w.chainKinds[kind]++
  const g = chainGradeOf(w.chain)
  w.chainGrade = g
  ev.push({ type: 'chain', x: d.x, y: d.y, combo: w.chain, grade: g,
            kind: kind, up: g !== chainGradeOf(prev) && g !== '' })
}

/** 充满这槽就进超载。阈值随觉醒阶数小幅上涨，但封顶，别把后期拖成「等槽」 */
function chargeNeed (w) {
  return Math.min(CHARGE_MAX, CHARGE_BASE + CHARGE_STEP * w.awaken)
}

/** 觉醒阶数带来的永久得分倍率（到顶前恒为 1，前期一分不多给） */
function awakenMul (w) {
  return Math.min(AWAKEN_SCORE_MAX, 1 + AWAKEN_SCORE_STEP * (w.awaken || 0))
}

/** 石头升级成巨兽的概率：只在到顶且已觉醒之后才可能 > 0 */
function titanRate (w) {
  if (w.player.level < MAX_LEVEL || w.awaken < 1) return 0
  return Math.min(TITAN_RATE_MAX, TITAN_RATE_BASE + TITAN_RATE_STEP * (w.awaken - 1))
}

/** 吃一口攒多少超载能量：越接近自己等级越有营养，巨兽给一大口 */
function chargeGainOf (d) {
  if (d.elite) return 45
  if (d.level === STONE_LEVEL) return 0
  if (d.golden) return 18
  return 8 + Math.max(0, d.level) * 2
}

/** 「万物皆吃」：终极形态和超载共用这一条判据，别在两处各写一遍 */
function isAllDevour (w) { return w.ultraT > 0 || w.overT > 0 }

/**
 * 创建世界
 * @param {number} width  可用宽度（逻辑像素）
 * @param {number} ground 地面 y
 * @param {object} [opts] 技能配置 { active, passive }，见 normalizeSkills
 */
function create (width, ground, opts) {
  const sk = normalizeSkills(opts)
  const g = resolveGrowth(sk)
  // 王耀水晶增幅：仅作用于进化模式（见 skills.js CRYSTAL_BLESS）。
  // 这些标志来自库存的 crystalBless（blessFlagsOf 解算好的布尔），合成 / 关卡等
  // 完全不读 w.bless，所以结构上保证「只改跑跳吃」这一条。
  const bless = (opts && opts.bless) || {}
  const radiusMul = bless.compact ? 0.9 : 1
  const startLv = bless.start ? 2 : 0
  const w = {
    width, ground,
    t: 0,                     // 存活秒数
    // 开局先给 1.4 秒空白：场地现在是三屏宽，玩家需要先看清自己在哪。
    // 这一条只改善开局体验（p10 从 15s 抬起来），不影响稳态难度。
    spawnTimer: 1.4,
    player: null,
    drops: [],
    invul: 0,
    dead: false,
    eaten: 0,
    best: startLv,            // 达到过的最高等级（先天优渥开局即 2 级）
    jumpHeld: false,          // 上一帧跳跃键是否按下，用来取上升沿
    jumpBuf: 0,               // 落地缓冲剩余秒数（落地前按过跳 → 落地即起跳）
    dashHeld: false,          // 上一帧冲刺键是否按下，同样取上升沿

    // ---- 技能（局外成长）----
    skills: sk,
    // 这一局真正生效的技能数值（基础值 + 碎片升级的成长量）。
    // 放在 w.g 上而不是散在函数里读常量：升级是局外的事，局内只认这一份解算结果。
    g: g,
    // 护罩层数来自库存升级（1~5），而不是写死 1 —— 这是签到和奖盘的产出落点
    shield: sk.passive === 'shield' ? sk.shieldLv : 0,
    shieldMax: sk.passive === 'shield' ? sk.shieldLv : 0,
    skillCd: 0,               // 主动技能冷却剩余秒数
    skillCdMax: g.skillCdMax,
    skillHeld: false,         // 上一帧技能键状态（取上升沿，按住不放不连发）
    slowT: 0,                 // 时缓剩余秒数
    devourT: 0,               // 吞噬剩余秒数
    // 本轮吞噬（普通吞噬 / 万象吞噬形态）吞掉的东西：结束时要在主角身边一次性爆出来。
    // 记「个数 + 各自等级」而不是只记个数 —— 爆发特效按这些等级取色，
    // 玩家一眼能看出自己吞的是葡萄还是西瓜，而不是一团抽象的光。
    devourEat: 0,
    devourLevels: [],
    airJumps: 0,              // 剩余空中跳次数（二段跳；落地恢复）
    // ---- 终极技能（独立按键、独立冷却）----
    ultra: sk.ultra,
    ultraCd: 0,
    ultraCdMax: g.ultraCdMax,
    ultraHeld: false,         // 上一帧终极键状态
    ultraT: 0,                // 万象吞噬剩余秒数
    freezeT: 0,               // 时停领域剩余秒数
    immortalT: 0,             // 不灭金身剩余秒数
    // 统计（结算页/任务/单测用）
    shieldUsed: 0,            // 护罩挡下的次数
    skillUsed: 0,             // 主动技能释放次数
    ultraUsed: 0,             // 终极技能释放次数
    crushed: 0,               // 不灭金身撞碎的石头数
    // ---- 到顶之后：超载觉醒（到顶前全是 0，逻辑层读它们也不产生任何效果）----
    charge: 0,                // 超载能量
    awaken: 0,                // 觉醒阶数（每撑完一轮超载 +1）
    overT: 0,                 // 超载剩余秒数
    overEaten: 0,             // 本轮超载吞掉的个数
    overCount: 0,             // 本局触发超载次数（结算/统计用）
    titanBroken: 0,           // 冲刺撞碎的巨兽数
    // ---- 滚石（横向威胁）----
    // 计时器初值就是 ROLL_FROM：开局 16 秒内绝不出现，让玩家先熟悉场地。
    rollTimer: ROLL_FROM,
    rollSpawned: 0,           // 本局生成过的滚石数（结算/单测用）
    // ---- 后期三件套：天象 / 赌命 / 连段 ----
    skyId: null,              // 当前天象 id；null = 还没到顶
    skyT: 0,                  // 本个天象已持续秒数
    skyCount: 0,              // 已切换次数
    tide: 0,                  // 有效地面上抬量（每帧由 skyParams 写入）
    wagerT: 0,                // 赌命剩余秒数
    wager: 0,                 // 赌命叠加层数（0~2）
    wagerUsed: 0,             // 本局按下赌命次数
    wagerHeld: false,         // 赌命键上升沿用
    chain: 0,                 // 当前连段数
    chainT: 0,                // 连段窗口剩余秒数
    chainBest: 0,             // 本局最高连段（结算页用）
    chainGrade: '',           // 当前评级
    chainKinds: { air: 0, dash: 0, ground: 0 },
    // ---- 王耀水晶增幅（仅进化模式生效）----
    bless,                    // 增幅标志（score/growth/start/compact）
    radiusMul,                // 小球体型倍率（玲珑身法 = 0.9，其余 1）
    startLv                  // 开局起始等级（先天优渥 = 2）
  }
  w.player = {
    x: width / 2, y: ground - radiusOf(startLv) * radiusMul,
    vx: 0, vy: 0,
    level: startLv,
    growth: 0,
    onGround: true,
    coyote: 0,
    face: 1,                  // 朝向：1 = 右，-1 = 左（冲刺沿朝向位移）
    dashLeft: 0,              // 冲刺剩余时间（>0 表示正在冲刺）
    dashCd: 0                 // 冲刺冷却剩余秒数
  }
  return w
}

function reset (w, width, ground, opts) {
  const fresh = create(width, ground, opts)
  Object.assign(w, fresh)
  return w
}

function radiusOf (level) { return specOf(level).r }

/** 当前难度参数：随存活时间单调上升 */
function difficultyOf (w) {
  const t = w.t
  const sky = skyParams(w)
  const wg = w.wagerT > 0 ? w.wager : 0
  const base = Math.max(SPAWN_MIN, SPAWN_START - t * SPAWN_RAMP)
  const rawDanger = Math.min(DANGER_MAX, DANGER_START + t * DANGER_RAMP)
  return {
    // 天象「金雨」下得更密，赌命再叠一层；0.28 秒是硬下限，别密到看不清
    interval: Math.max(0.28, base * sky.spawnMul * (1 - WAGER_SPAWN_STEP * wg)),
    // 赌命的威胁率是在到顶封顶值**之上**再叠，所以后期真的会更险；0.75 封顶
    danger: Math.min(0.75, rawDanger * sky.dangerMul + WAGER_DANGER_STEP * wg)
  }
}

/** 抽一个掉落等级。返回 -2(石头) 或 0~MAX_LEVEL */
function rollLevel (w) {
  const p = w.player
  const d = difficultyOf(w)
  const capped = p.level >= MAX_LEVEL   // 已经到西瓜，没有「更大」的水果了

  if (RNG.random() < d.danger) {
    // 威胁：比自己大。到顶后改用石头（同样碰到即死，但看得出来是石头），
    // 且只占 STONE_SHARE —— 剩下的给同级巨无霸，到顶后也能吃到东西。
    if (capped) return RNG.random() < STONE_SHARE ? STONE_LEVEL : MAX_LEVEL
    const up = 1 + Math.floor(RNG.random() * 2)   // 大 1~2 级
    return Math.min(MAX_LEVEL, p.level + up)
  }
  // 可吃：少数给同级（直接合成），多数给更小的（走成长值，拖慢升级节奏）
  if (RNG.random() < SAME_P) return p.level
  const down = 1 + Math.floor(RNG.random() * 4)   // 1~4 级更小
  return Math.max(0, p.level - down)
}

function spawn (w) {
  let level, r
  let golden = false
  let elite = false
  if (w.overT > 0) {
    // 金果雨：超载期间**不再生成任何威胁**，全是小颗的高分食物。
    // 半径刻意不取巨无霸的 206 —— 一屏塞不下两颗，反而看不见路。
    level = MAX_LEVEL
    r = GOLD_R
    golden = true
  } else {
    level = rollLevel(w)
    r = radiusOf(level)
    // 觉醒之后，一部分石头升级成巨兽。它仍然是致命障碍，但冲刺可以撞碎 ——
    // 后期从「只能躲」变成「要不要抢这一口」的选择，这是新的主动目标。
    if (level === STONE_LEVEL && w.player.level >= MAX_LEVEL && w.awaken >= 1 &&
        RNG.random() < titanRate(w)) {
      r = TITAN_R
      elite = true
    }
  }
  const lo = 24 + r
  const hi = w.width - 24 - r
  const x = hi > lo ? lo + RNG.random() * (hi - lo) : w.width / 2
  w.drops.push({
    x, y: -r - 10,
    vy: 0,
    vx: 0,           // 被冲击波/护罩震飞时的横向速度（平时恒为 0）
    r,
    level,
    golden,          // 超载期间的金果（渲染套金环）
    elite,           // 巨兽（渲染套橙金环，冲刺可撞碎）
    landed: false,
    age: 0,          // 落地后的存活时间
    rot: 0           // 腐烂进度 0~1，用于渲染闪烁
  })
}

/** 滚石当前速度：随存活时间缓慢提升，到顶觉醒后再加一档 */
function rollSpeed (w) {
  return Math.min(ROLL_SPEED_MAX, ROLL_SPEED_BASE + w.t * 2.4 + (w.awaken || 0) * 8)
}

/** 滚石当前间隔：随时间收紧，到下限为止 */
function rollGap (w) {
  return Math.max(ROLL_GAP_MIN, ROLL_GAP_BASE - w.t * ROLL_GAP_RAMP)
}

/**
 * 生成一颗滚石。从玩家的某一侧**视野外**出现，朝玩家所在方向滚。
 *
 * 为什么不是从世界边界滚进来：世界宽 2250，从边界到玩家可能隔着 1500px，
 * 滚石要滚 5 秒才到，玩家早跑没影了 —— 那不是威胁，是装饰。
 * 所以生成点固定在「玩家 ±ROLL_OFFSET」，保证它一定会进入视野。
 *
 * 玩家贴着某一边时，强制从**另一边**来：否则侧面偷来的石头只有 200px 的
 * 反应距离，属于不可躲的死亡（那叫 bug，不叫难度）。
 *
 * @returns {boolean} 是否真的生成了（场上已有滚石时不重复生成）
 */
function spawnRoll (w, ev) {
  if (w.drops.some((d) => d.roll)) return false
  const p = w.player
  let dir = RNG.random() < 0.5 ? -1 : 1   // -1 = 向左滚，1 = 向右滚
  const margin = ROLL_OFFSET * 0.5
  if (p.x < margin) dir = -1                // 玩家贴左 → 只能从右边来
  if (p.x > w.width - margin) dir = 1       // 玩家贴右 → 只能从左边来
  const r = ROLL_R
  w.drops.push({
    x: p.x - dir * ROLL_OFFSET,
    y: groundY(w) - r,
    vy: 0,
    vx: 0,
    r,
    level: STONE_LEVEL,
    golden: false,
    elite: false,
    roll: true,        // 横向滚动的石头（渲染层据此旋转 + 画地面阴影）
    dir,               // 滚动方向 ±1
    warn: ROLL_WARN,   // 蓄势剩余秒数；期间不动，只给边缘箭头留时间
    landed: true,
    age: 0,
    rot: 0
  })
  w.rollSpawned++
  if (ev) ev.push({ type: 'rollIn', x: p.x - dir * ROLL_OFFSET, dir: dir })
  return true
}

/**
 * 以 (cx,cy) 为中心把掉落物朝外抛（冲击波震飞 / 护罩碎掉时的清场都用它）。
 *
 * @param {number}  R     作用半径
 * @param {number}  power 初速基数
 * @param {boolean} lift  是否同时上抛。冲击波要（把东西掀到空中，落点全变），
 *                        护罩碎掉时不要（只要把贴脸的东西推开，别让它们又砸下来）
 */
function shove (w, cx, cy, R, power, lift) {
  for (const d of w.drops) {
    const dx = d.x - cx
    const dy = d.y - cy
    const dist = Math.sqrt(dx * dx + dy * dy) || 1
    if (dist > R) continue
    // 越近抛得越狠：贴着玩家的被甩最远，边缘的只是挪一挪
    const k = power * (1 - (dist / R) * 0.5)
    d.vx = (dx / dist) * k
    d.vy = Math.min(d.vy, lift ? -320 : 0) - k * (lift ? 0.35 : 0.15)
    d.landed = false
    d.age = 0
    d.rot = 0
  }
}

/**
 * 释放主动技能。三个技能共用同一个按键与冷却口，效果由装备决定 ——
 * 玩家换技能不用学新键位，学习成本为零。
 * 与跳跃/冲刺一致走上升沿：按住不放不会连发。
 */
function fireSkill (w, ev) {
  const id = w.skills.active
  const p = w.player
  w.skillCd = w.skillCdMax
  w.skillUsed++
  if (id === 'shock') {
    // 刻意**不消灭**任何东西：「震开」是位移不是清场，
    // 东西还会落回来、只是落点全变了，压力被推迟而不是被取消。
    shove(w, p.x, p.y, w.g.shockR, SHOCK_POWER, true)
    ev.push({ type: 'shock', x: p.x, y: p.y, r: w.g.shockR })
  } else if (id === 'slow') {
    w.slowT = w.g.slowTime
    ev.push({ type: 'slow', x: p.x, y: p.y, time: w.g.slowTime })
  } else if (id === 'devour') {
    w.devourT = w.g.devourTime
    // 开一轮新的吞噬就清零「本轮吞了什么」：上一轮的战果已经爆出去过了，
    // 不清零会让第二轮把第一轮的东西再喷一遍（连喷只会让玩家以为卡帧）。
    w.devourEat = 0
    w.devourLevels.length = 0
    ev.push({ type: 'devour', x: p.x, y: p.y, time: w.g.devourTime })
  }
}

/**
 * 统一计算「吃掉某掉落物的得分」。三处吃果（普通碰撞 / 万象吞噬 / 霸者降临吞场）
 * 都走它，避免「得分翻倍」这类增幅在三处各写一遍、迟早走岔。
 *
 *   threat && allDevour  万象吞噬吃掉威胁（含石头）→ 固定 30
 *   d.level === 石头       普通吞噬 / 碾压等场景的石头 → 固定 30
 *   其余                   按水果等级给分（至少 1，避免吃葡萄弹「+0」）
 * 王耀水晶增幅「璀璨馈赠」（bless.score）让这一切 ×2 —— 只作用于进化模式。
 * 霸者降临的霸体形态再 ×2（与璀璨馈赠叠乘 → 最高 ×4）：
 * 「最超标的技能」得分必须也最超标，且叠乘关系写在这一处，不会三处走岔。
 *
 * @param {boolean} threat  这是不是「威胁」（比自己大或石头）
 * @param {boolean} allDevour 是否处于万象吞噬（吃掉威胁也给 30）
 */
function eatGainOf (w, d, threat, allDevour) {
  let gain
  if (d.elite) gain = TITAN_SCORE                  // 巨兽：值得主动冲一下的高价值目标
  else if (threat && allDevour) gain = 30
  else if (d.level === STONE_LEVEL) gain = 30
  else gain = Math.max(1, scoreOf(d.level))
  if (w.ultra === 'ultAscend' && w.ultraT > 0) gain *= SOV_SCORE_MUL
  if (w.overT > 0) gain *= OVERDRIVE_SCORE_MUL    // 超载：后期的高潮，倍率要给足
  gain *= awakenMul(w)                            // 觉醒：永久变强，数字继续往上走
  gain *= skyParams(w).scoreMul                   // 金雨天象
  gain *= wagerScoreMul(w)                        // 赌命加注（玩家自己选的风险）
  if (w.bless && w.bless.score) gain *= 2
  return Math.round(gain)
}

/**
 * 直接吞掉一个掉落物（不走向量碰撞那套规则）。
 * 只给分流水和事件，**不改玩家等级** —— 升级规则留在碰撞那里一份就够了，
 * 两处各写一遍「什么情况该升级」迟早会走岔。
 * 石头的分数固定给 30：它本来是不可吃的障碍，能吃掉它就是终极技能的价值体现。
 */
function swallow (w, d, ev) {
  w.eaten++
  // 霸者降临的吞场保持原口径（false）；只有超载吞场把威胁也当食物。
  const gain = eatGainOf(w, d, d.level === STONE_LEVEL, w.overT > 0)
  if (w.overT > 0) w.overEaten++
  ev.push({ type: 'eat', x: d.x, y: d.y, level: d.level, gain,
            golden: !!d.golden, elite: !!d.elite })
}

/**
 * 进入超载：能量槽满的那一刻触发。
 *
 * 开场先把场上现存的东西**全部吞掉**（和霸者降临同一套爽点，但这是玩家自己攒出来的）：
 * 不清场的话，超载头两秒还在躲上一轮留下的石头，「万物皆吃」的承诺就打折了。
 * 之后生成的全是无威胁的金果，6 秒里只管收割。
 */
function startOverdrive (w, ev) {
  const p = w.player
  w.charge = 0
  w.overT = OVERDRIVE_TIME
  w.overEaten = 0
  w.overCount++
  w.invul = Math.max(w.invul, INVUL)
  // 置位必须在吞场之前：开场这一口就吃 x3 倍率，最壮观的一幕反而拿普通分会很出戏。
  const n = w.drops.length
  for (const d of w.drops) swallow(w, d, ev)
  w.drops.length = 0
  ev.push({ type: 'overdrive', x: p.x, y: p.y, time: OVERDRIVE_TIME,
            awaken: w.awaken, swallowed: n })
}

/**
 * 释放终极技能。与普通主动技能分开按键、分开冷却：
 * 它俩本来就该能同时带（一个处理日常压力，一个处理绝境），共用一个冷却口
 * 会让玩家陷入「留着终极就不能放冲击波」的荒谬选择。
 *
 * @returns {boolean} 是否真的释放了（冷却中返回 false，UI 靠它决定要不要播动画）
 */
function fireUltra (w, ev) {
  const id = w.ultra
  const p = w.player
  if (!id || w.ultraCd > 0) return false
  w.ultraCd = w.ultraCdMax
  w.ultraUsed++

  if (id === 'ultDevour') {
    w.ultraT = w.g.ultDevourTime
    w.devourEat = 0
    w.devourLevels.length = 0
    ev.push({ type: 'ult', x: p.x, y: p.y, id, time: w.g.ultDevourTime })
  } else if (id === 'ultFreeze') {
    w.freezeT = w.g.ultFreezeTime
    ev.push({ type: 'ult', x: p.x, y: p.y, id, time: w.g.ultFreezeTime })
  } else if (id === 'ultImmortal') {
    w.immortalT = w.g.ultImmortalTime
    ev.push({ type: 'ult', x: p.x, y: p.y, id, time: w.g.ultImmortalTime })
  } else if (id === 'ultAscend') {
    // v2 重做：瞬发部分（直升 + 吞全场）之后**进入霸体形态**，不再是一次性清场。
    //
    // ⚠️ 老 bug 一（已修）：等级已 ≥ 目标时（后期局几乎常态），进化分支整个跳过，
    // 花了 5 水晶换的终极技只换来清一次场 —— 玩家会觉得「按了没反应」。
    // 现在不管升不升级都进霸体，瞬发部分只是形态的开场动画。
    //
    // ⚠️ 老 bug 二（已修）：`p.growth = 0` 无条件执行。已超过目标等级时这一下
    // 把玩家攒的成长值直接抹掉 —— 开技能反而亏。现在只在**真的升级**时才重置
    // （重置的理由也变了：是「直升」这个动作把等级顶上去，旧成长值没意义），
    // 已达标时攒的成长值原样保留。
    if (p.level < w.g.ultAscendLevel) {
      p.level = w.g.ultAscendLevel
      p.growth = 0
      if (p.level > w.best) w.best = p.level
      ev.push({ type: 'levelup', x: p.x, y: p.y, level: p.level })
    }
    // 复用 ultraT 作为霸体计时：allDevour（万物皆吃 / 死不了）和「磁力被动期间
    // 连威胁也吸」这两个现成机制都挂在 ultraT 上，霸体天然继承 ——
    // 不另立状态机，两套「什么能吃」的判据迟早走岔。
    // 置位必须**在吞场之前**：释放那一口的吞场本身就是霸体的开场，
    // 得分 ×2 要从这一口就开始算，不然最壮观的一幕反而拿的是普通分。
    w.ultraT = w.g.ultAscendTime
    const n = w.drops.length
    for (let i = w.drops.length - 1; i >= 0; i--) swallow(w, w.drops[i], ev)
    w.drops.length = 0
    w.invul = Math.max(w.invul, INVUL)
    ev.push({ type: 'ult', x: p.x, y: p.y, id, time: w.g.ultAscendTime, swallowed: n })
  }
  return true
}

// ---------- 掉落物之间的碰撞（真实体积，但**不叠罗汉**）----------
// 老实现里每个掉落物是「一根独立的竖线」：只跟地面判定，**彼此完全不碰撞** ——
// 两颗水果落在同一个点就整颗叠在一起，看着就是穿模。
// 现在给它们真实的圆形体积，但**只有地面是支撑**：
//   ① 重叠就按半径推开（先落地的更沉，被推得少 —— 否则后来的一颗能把整排挤走）
//   ② 落在别人头上**不会停**：圆顶对圆顶是不稳定平衡，真实水果会沿着弧面滚下去，
//      最后落在旁边的地面上 —— 和合成模式（Suika 堆）的观感一致，
//      跑道上不会摞出一根根「水果塔」把路堵死。
//
// 刻意**不做**刚体旋转和摩擦系数：这是跑酷不是堆箱子。玩家要的是「看得出来有体积」，
// 不是越真越好 —— 越真越堵路，最后变成「跑道被水果墙封死」，那不是难度是劝退。
const DROP_SOLVER_ITERS = 3     // 位置修正迭代次数（1 次会留下肉眼可见的重叠）
const DROP_SEPARATION = 0.7     // 每次修正补掉多少重叠（<1 是为了不来回抖）
const DROP_RESTITUTION = 0.08   // 法线弹性：几乎没有 —— 水果落地就该停住，不该弹跳
const DROP_ROLL = 4             // 滚落：每次接触给头顶那颗的横向速度（px/s），让它滑下去

/**
 * 刷新每颗掉落物「有没有被地面托着」。
 * **只有地面是支撑**：水果不互相托底 —— 落在别的水果头上会滚下去（solveDrops 给滑落速度），
 * 而不是停在头顶叠罗汉。被顶离地面（被挤起来 / 被震飞）= 交还重力，
 * 否则会出现「悬在半空的地躺水果」这种一眼假的画面。
 */
function refreshDropGround (w) {
  for (const d of w.drops) {
    if (d.y + d.r >= groundY(w) - 0.5) {
      d.landed = true
      if (d.vy > 0) d.vy = 0
    } else if (d.landed) {
      // 离开了地面 → 交还给重力（vy 不动：被震飞的正在上升，不该被清零）
      d.landed = false
    }
  }
}

/** 掉落物两两分离：重叠就沿法线按半径推开，最后再刷新一次支撑状态 */
function solveDrops (w) {
  const list = w.drops
  const n = list.length
  for (let it = 0; it < DROP_SOLVER_ITERS; it++) {
    for (let i = 0; i < n; i++) {
      const a = list[i]
      for (let j = i + 1; j < n; j++) {
        const b = list[j]
        let dx = b.x - a.x
        let dy = b.y - a.y
        const minDist = a.r + b.r
        let dist = Math.sqrt(dx * dx + dy * dy)
        if (dist >= minDist) continue
        if (dist < 0.0001) { dx = 0; dy = -1; dist = 0.0001 }   // 完全重合：随便挑个方向
        const nx = dx / dist
        const ny = dy / dist
        const overlap = minDist - dist
        // 「谁让谁」按**逆质量**分：已经站稳的更沉（invMass 小 → 分到的位移少），
        // 于是新掉下来的那颗被推开，而不是把已经站稳的整排挤走。
        // ⚠️ 这里很容易写反：写成「质量大的让得多」的话，后来的水果每次都能把
        // 整排挤开一格，地面永远在滑动，看着像物理没收敛。
        const ia = a.landed ? 0.25 : 1
        const ib = b.landed ? 0.25 : 1
        const sum = ia + ib
        const ka = (ia / sum) * overlap * DROP_SEPARATION
        const kb = (ib / sum) * overlap * DROP_SEPARATION
        a.x -= nx * ka
        a.y -= ny * ka
        b.x += nx * kb
        b.y += ny * kb
        // 法线方向的速度：只在互相靠近时才处理，避免把已经分开的两颗再拽回来
        const rvn = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny
        if (rvn < 0) {
          const imp = (-(1 + DROP_RESTITUTION) * rvn) / sum
          a.vx -= nx * imp * ia
          a.vy -= ny * imp * ia
          b.vx += nx * imp * ib
          b.vy += ny * imp * ib
        }
        // 滚落：下面那颗已落地、上面那颗还在空中、接触面偏竖直 →
        // 给头顶那颗一个横向速度，让它沿着弧面滑下去，最后落到旁边的地面。
        // 没有这一步，从正上方落下的水果会被法线推得「钉在头顶上下抖」——
        // 圆顶对圆顶本来就是不稳定的，但数值上完美平衡真的会一直站住。
        if (a.landed !== b.landed && Math.abs(ny) > 0.45) {
          const top = ny < 0 ? b : a
          const bot = ny < 0 ? a : b
          if (!top.landed && bot.landed) {
            const dir = Math.abs(top.x - bot.x) < 0.5
              ? (top.x < w.width / 2 ? 1 : -1)   // 正上方：往空地更宽的那侧滚
              : (top.x > bot.x ? 1 : -1)
            top.vx += dir * DROP_ROLL
          }
        }
      }
    }
    // 每轮迭代后重新贴地 / 夹回跑道：分离不能把东西推进地里，也不能挤出画面
    for (const d of list) {
      if (d.y + d.r > groundY(w)) {
        d.y = groundY(w) - d.r
        if (d.vy > 0) d.vy = 0
      }
      const lo = 24 + d.r
      const hi = w.width - 24 - d.r
      if (d.x < lo) d.x = lo
      if (d.x > hi) d.x = hi
    }
  }
  refreshDropGround(w)
}

/**
 * 推进一帧
 * @param {object} w      世界
 * @param {number} dt     秒
 * @param {object} input  { left, right, jump, dash, skill, ultra }
 * @returns {Array} 事件列表：
 *   eat | levelup | maxed | dash | die
 *   jump2 | shock | slow | devour | blocked | ult | crush
 */
function update (w, dt, input) {
  const ev = []
  if (w.dead) return ev

  w.t += dt
  if (w.invul > 0) w.invul -= dt

  // ---------- 天象轮换：只从「到顶那一刻」起算 ----------
  if (w.player.level >= MAX_LEVEL) {
    if (!w.skyId) {
      w.skyId = SKY_LIST[0]
      w.skyT = 0
      w.skyCount = 0
      ev.push({ type: 'skyStart', x: w.player.x, y: w.player.y,
                id: w.skyId, name: SKY_NAME[w.skyId], tip: SKY_TIP[w.skyId], time: SKY_PERIOD })
    } else {
      w.skyT += dt
      if (w.skyT >= SKY_PERIOD) {
        w.skyT -= SKY_PERIOD
        w.skyCount++
        w.skyId = skyIdAt(w.skyCount * SKY_PERIOD)
        ev.push({ type: 'skyChange', x: w.player.x, y: w.player.y,
                  id: w.skyId, name: SKY_NAME[w.skyId], tip: SKY_TIP[w.skyId], time: SKY_PERIOD })
      }
    }
  }
  const sky = skyParams(w)
  w.tide = sky.tide        // groundY(w) 与掉落/玩家落地判定都读它

  // ---------- 赌命计时 ----------
  if (w.wagerT > 0) {
    w.wagerT = Math.max(0, w.wagerT - dt)
    if (w.wagerT === 0) {
      const stack = w.wager
      w.wager = 0
      ev.push({ type: 'wagerEnd', x: w.player.x, y: w.player.y, stack: stack })
    }
  }

  // ---------- 连段窗口 ----------
  if (w.chainT > 0) {
    w.chainT = Math.max(0, w.chainT - dt)
    if (w.chainT === 0) {
      ev.push({ type: 'chainEnd', x: w.player.x, y: w.player.y,
                best: w.chain, grade: w.chainGrade })
      w.chain = 0
      w.chainGrade = ''
    }
  }
  if (w.slowT > 0) w.slowT = Math.max(0, w.slowT - dt)
  if (w.devourT > 0) {
    w.devourT = Math.max(0, w.devourT - dt)
    // 归零那一帧 = 本轮吞噬结束：把战果抛给渲染层，在主角身边爆一次。
    // 事件里带 count/levels 而不是让渲染层自己去数 —— 渲染层拿不到 world 的统计，
    // 而且「吞了几个」必须是逻辑层说了算的数，不能是粒子个数倒推出来的。
    if (w.devourT === 0) {
      ev.push({
        type: 'devourEnd', x: w.player.x, y: w.player.y, level: w.player.level,
        count: w.devourEat, levels: w.devourLevels.slice(), big: false
      })
      w.devourEat = 0
      w.devourLevels.length = 0
    }
  }
  if (w.skillCd > 0) w.skillCd = Math.max(0, w.skillCd - dt)
  // 终极技能的持续态与冷却同样按真实时间走 —— 时停不该把自己的持续时间也停掉
  if (w.ultraCd > 0) w.ultraCd = Math.max(0, w.ultraCd - dt)
  if (w.ultraT > 0) {
    w.ultraT = Math.max(0, w.ultraT - dt)
    // 霸体结束的瞬间送一段无敌缓冲：形态里万物皆吃，玩家会习惯性地横冲直撞，
    // 形态一断、旁边恰好站着巨无霸就是一秒暴毙 —— 顶着「刚用了最贵的技能」
    // 这么死，玩家只会觉得被坑了，不会觉得是自己大意。
    if (w.ultraT === 0) {
      // 万象吞噬形态收尾：和普通吞噬同一套「战果爆发」，只是规模更大。
      // 霸者降临走另一条（下面送无敌缓冲），它的收尾不需要把吞掉的东西再喷一遍 ——
      // 霸体期间整个屏幕都是金色的，再叠一层爆发只会糊掉。
      if (w.ultra === 'ultDevour') {
        ev.push({
          type: 'devourEnd', x: w.player.x, y: w.player.y, level: w.player.level,
          count: w.devourEat, levels: w.devourLevels.slice(), big: true
        })
        w.devourEat = 0
        w.devourLevels.length = 0
      } else if (w.ultra === 'ultAscend') {
        w.invul = Math.max(w.invul, SOV_TAIL_INVUL)
      }
    }
  }
  if (w.freezeT > 0) w.freezeT = Math.max(0, w.freezeT - dt)
  if (w.immortalT > 0) w.immortalT = Math.max(0, w.immortalT - dt)
  if (w.overT > 0) {
    w.overT = Math.max(0, w.overT - dt)
    if (w.overT === 0) {
      // 撑完一轮 = 觉醒 +1 阶。永久倍率在这里生效，能量清零重新攒 ——
      // 不清零的话，超载期间吃的金果会顺势灌满下一槽，直接变成无限超载。
      w.awaken++
      w.charge = 0
      // 不再送 1.5 秒绝对安全：撑完一轮就回到真实的风险里（OVERDRIVE_TAIL_INVUL = 0）。
      w.invul = Math.max(w.invul, OVERDRIVE_TAIL_INVUL)
      ev.push({ type: 'overdriveEnd', x: w.player.x, y: w.player.y,
                awaken: w.awaken, eaten: w.overEaten })
      w.overEaten = 0
    }
  }

  const p = w.player

  // ---------- 赌命加注（玩家自己按下的高危期，上升沿触发）----------
  const wagerEdge = !!input.wager && !w.wagerHeld
  w.wagerHeld = !!input.wager
  if (wagerEdge) {
    w.wager = Math.min(WAGER_STACK_MAX, w.wager + 1)
    w.wagerT = WAGER_TIME
    w.wagerUsed++
    ev.push({ type: 'wager', x: p.x, y: p.y, stack: w.wager,
              time: WAGER_TIME, mul: wagerScoreMul(w) })
  }

  // ---------- 主动技能 ----------
  // 时缓只拉慢「掉落物」那条时间轴（slowDt），玩家自己仍走 dt ——
  // 两者的差值就是技能白送给玩家的反应时间，这也是它唯一的收益来源。
  // 时停（freezeT）是它的极限版：slowDt 直接归零，掉落物连腐烂和生成都停下。
  const slowDt = w.freezeT > 0 ? 0 : (w.slowT > 0 ? dt * SLOW_FACTOR : dt)
  const skillEdge = !!input.skill && !w.skillHeld
  w.skillHeld = !!input.skill
  if (skillEdge && w.skills.active && w.skillCd <= 0) fireSkill(w, ev)

  // ---------- 终极技能（独立按键）----------
  const ultraEdge = !!input.ultra && !w.ultraHeld
  w.ultraHeld = !!input.ultra
  if (ultraEdge) fireUltra(w, ev)

  // ---------- 冲刺（沿朝向位移一段，有冷却）----------
  // 同样取上升沿：按住不放不该连发，冷却存在的意义就是让冲刺变成「挑时机」的资源。
  const dashEdge = !!input.dash && !w.dashHeld
  w.dashHeld = !!input.dash
  if (p.dashCd > 0) p.dashCd = Math.max(0, p.dashCd - dt)
  if (dashEdge && p.dashCd <= 0 && p.dashLeft <= 0) {
    p.dashLeft = DASH_TIME
    p.dashCd = DASH_CD
    ev.push({ type: 'dash', x: p.x, y: p.y, dir: p.face })
  }

  // ---------- 横向 ----------
  // 不灭金身期间移速提升：它的定位是「碾过去」，速度不够就只是「血厚一点的靶子」
  const moveSpd = MOVE_SPEED * (w.immortalT > 0 ? w.g.ultImmortalSpd : 1) *
                  (w.overT > 0 ? OVERDRIVE_SPEED_MUL : 1)
  let dashEnded = false
  if (p.dashLeft > 0) {
    // 冲刺期间锁定朝向、速度远高于常速，且不吃方向键输入
    p.dashLeft = Math.max(0, p.dashLeft - dt)
    p.vx = p.face * DASH_SPEED
    if (p.dashLeft === 0) dashEnded = true
  } else if (input.left && !input.right) {
    p.vx = -moveSpd
    p.face = -1
  } else if (input.right && !input.left) {
    p.vx = moveSpd
    p.face = 1
  } else {
    p.vx *= Math.pow(RELEASE_DAMP, dt * 60)
  }
  // 冲刺位移拉长后，冲完残余的高速会让人「滑出去一大段」，落点不可控。
  // 这里在冲刺结束的那一帧把速度收回到常速的一半，之后照常衰减 —— 收得住但不生硬。
  if (dashEnded && !input.left && !input.right) p.vx = p.face * moveSpd * 0.5

  // ---------- 跳跃（上升沿触发 + 土狼时间 + 落地缓冲）----------
  // 取上升沿而不是「按住就跳」：否则按住不放会在落地瞬间自动弹起，手感发飘。
  // 土狼时间则让「刚走下边缘的瞬间按跳」仍然有效，横版游戏的必备宽容度。
  // 落地缓冲让「落地前一点点按跳」也算数（见 JUMP_BUF 注释）。
  const jumpEdge = !!input.jump && !w.jumpHeld
  w.jumpHeld = !!input.jump
  if (jumpEdge) w.jumpBuf = JUMP_BUF
  else if (w.jumpBuf > 0) w.jumpBuf = Math.max(0, w.jumpBuf - dt)

  if (p.onGround) {
    p.coyote = COYOTE
    // 二段跳的「空中跳次数」落地即恢复。放在这里（而非落地判定那一刻）是因为
    // 这里读到的 onGround 就是上一帧结算出来的状态，顺序天然正确。
    w.airJumps = w.skills.passive === 'doubleJump' ? 1 : 0
  } else if (p.coyote > 0) p.coyote -= dt

  if (w.jumpBuf > 0 && (p.coyote > 0 || w.airJumps > 0)) {
    // 地上（含土狼时间）走首跳；否则消耗一次空中跳，初速略低（JUMP2_V）
    const air = p.coyote <= 0
    if (air) w.airJumps--
    p.vy = air ? w.g.jump2V : JUMP_V
    p.coyote = 0
    p.onGround = false
    w.jumpBuf = 0
    if (air) ev.push({ type: 'jump2', x: p.x, y: p.y })
  }

  // ---------- 重力与位移 ----------
  // 冲刺是**纯横向位移**：期间免疫重力、竖直方向不动。
  // 否则空中冲刺会变成抛物线 —— 落点不可控，也失去「横向拉开距离」的意义。
  if (p.dashLeft > 0) {
    p.vy = 0
    p.x += p.vx * dt
  } else {
    p.vy += GRAVITY * sky.gravity * dt
    p.x += p.vx * dt
    p.y += p.vy * dt
  }

  const r = radiusOf(p.level) * w.radiusMul
  const lo = 24 + r
  const hi = w.width - 24 - r
  if (p.x < lo) { p.x = lo; p.vx = 0 }
  if (p.x > hi) { p.x = hi; p.vx = 0 }

  if (p.y + r >= groundY(w)) {
    p.y = groundY(w) - r
    p.vy = 0
    p.onGround = true
  } else {
    p.onGround = false
  }

  // ---------- 掉落物 ----------
  // 掉落物走 slowDt（时缓会拉慢它们），玩家自己走 dt —— 差值就是技能白赚的时间
  for (const d of w.drops) {
    // 滚石：不走重力、不腐烂，沿地面横向推进，滚出场地才被清掉。
    // warn 期间原地蓄势（此时还在视野外），给边缘箭头 0.7 秒的提前量。
    if (d.roll) {
      if (d.warn > 0) d.warn = Math.max(0, d.warn - slowDt)
      else d.x += d.dir * rollSpeed(w) * slowDt
      // 涨潮会把地面上抬 —— 每帧重算，滚石才不会陷进地里或浮在空中
      d.y = groundY(w) - d.r
      d.age += slowDt
      continue
    }
    // 横向：被冲击波/护罩震飞后的余速，指数衰减。落地后衰减更快（当摩擦力）
    // 走 slowDt 而不是 dt：时缓/时停的承诺是「所有掉落物变慢」，只慢下落、不慢滑行
    // 会让刚被震飞的水果在时停里照样飞 —— 玩家一眼就看出技能没生效。
    if (d.vx) {
      d.x += d.vx * slowDt
      d.vx *= Math.pow(d.landed ? 0.002 : 0.12, slowDt)
      if (Math.abs(d.vx) < 4) d.vx = 0
      const lo = 24 + d.r
      const hi = w.width - 24 - d.r
      // 撞到场地边界就反弹一小下，而不是贴边卡住（贴边会让它变成一堵墙）
      if (d.x < lo) { d.x = lo; d.vx = Math.abs(d.vx) * 0.4 }
      if (d.x > hi) { d.x = hi; d.vx = -Math.abs(d.vx) * 0.4 }
    }
    if (!d.landed) {
      d.vy = Math.min(d.vy + GRAVITY * sky.gravity * slowDt, DROP_MAX_VY)
      d.y += d.vy * slowDt
      if (sky.wind) {
        d.x += sky.wind * slowDt
        const wlo = 24 + d.r
        const whi = w.width - 24 - d.r
        if (d.x < wlo) d.x = wlo
        if (d.x > whi) d.x = whi
      }
      if (d.y + d.r >= groundY(w)) {
        d.y = groundY(w) - d.r
        d.landed = true
      }
    } else {
      d.age += slowDt
      d.rot = Math.min(1, Math.max(0, (d.age - DROP_WARN) / (DROP_LIFE - DROP_WARN)))
    }
  }
  // 过期腐烂 + 地面数量上限
  // 滚石不参与这两条：它不会烂，也不占滞留名额（否则一堆水果会把它挤掉）。
  let landedCount = 0
  for (const d of w.drops) if (d.landed && !d.roll) landedCount++
  w.drops = w.drops.filter((d) => {
    if (d.roll) return d.x > -d.r - 40 && d.x < w.width + d.r + 40
    if (!d.landed) return true
    if (d.age >= DROP_LIFE) return false
    if (landedCount > MAX_LANDED) { landedCount--; return d.age >= DROP_LIFE * 0.5 }
    return true
  })

  // ---------- 生成 ----------
  // 同样走 slowDt：时缓期间连新水果都出得慢，否则「2.5 秒」会被新掉的一批填满
  w.spawnTimer -= slowDt
  if (w.spawnTimer <= 0) {
    spawn(w)
    const df = difficultyOf(w)
    w.spawnTimer = w.overT > 0 ? df.interval * GOLD_SPAWN_RATE : df.interval
  }

  // ---------- 滚石 ----------
  // 与普通掉落各走各的计时器：共用同一个的话，「攒够间隔」和「生成水果」
  // 会互相挤掉对方，节奏就乱了。
  // 超载期间冻结：那 6 秒是玩家攒出来的爽点，不该被侧面来的石头打断。
  if (w.overT <= 0) {
    w.rollTimer -= slowDt
    if (w.rollTimer <= 0) {
      // 场上已经有一颗就不叠（spawnRoll 返回 false），1 秒后再试
      w.rollTimer = spawnRoll(w, ev) ? rollGap(w) : 1
    }
  }

  // ---------- 掉落物之间的碰撞 ----------
  // 放在生成之后、玩家碰撞判定之前：这样玩家吃到的是**分离后**的位置，
  // 不会出现「看着还没挨着就被吃掉」或者「压在身上却判定不到」。
  solveDrops(w)

  // ---------- 形态磁吸（万象吞噬 / 霸者降临）----------
  // 与下面的磁力被动**并存且独立**：两个终极形态都自带吸附，不要求玩家装磁力。
  //
  // ⚠️ 万象吞噬原本只有「贴脸才吃得到」：它的判定半径是 玩家半径 + ULT_DEVOUR_R(130)，
  // 场上的石头/大水果**不会主动飞过来**。而撞石头是玩家的本能回避动作，
  // 于是实测下来最常见的观感就是「万物皆可吞，可石头还在那儿」——
  // 只有恰好装了磁力被动的人（那时 allEatable 会连威胁一起吸）才吃得到。
  // 卖点是「万物皆可吞」，就该让万物真的飞过来，不然等于广告词和手感对不上。
  //
  // 半径刻意分级：万象 260 < 霸体 420 —— 霸体是「全屏清场」，
  // 万象是「身边一圈」，两者手感必须分得出来，霸体才配叫最超标。
  {
    const sov = w.ultra === 'ultAscend'
    const dev = w.ultra === 'ultDevour'
    if (w.ultraT > 0 && (sov || dev)) {
      const R = sov ? SOV_PULL_R : ULT_DEVOUR_PULL_R
      const PW = sov ? SOV_PULL : ULT_DEVOUR_PULL
      for (const d of w.drops) {
        const dx = p.x - d.x
        const dy = p.y - d.y
        const dist = Math.sqrt(dx * dx + dy * dy)
        if (dist > R || dist < 1) continue
        const pull = PW * (0.35 + 0.65 * (1 - dist / R)) * dt
        d.x += (dx / dist) * pull
        d.y = Math.min(groundY(w) - d.r, d.y + (dy / dist) * pull)
      }
    }
  }

  // ---------- 超载全屏磁吸 ----------
  // 只把东西往玩家的**横向**拉：金果雨本来就在往下掉，再把 y 也硬拽下来会
  // 出现「整排水果瞬移到脚边」的假画面。横向聚拢 + 自然下落，接食才像接食。
  if (w.overT > 0) {
    for (const d of w.drops) {
      const dx = p.x - d.x
      const dy = p.y - d.y
      const dist = Math.sqrt(dx * dx + dy * dy)
      if (dist > OVERDRIVE_PULL_R || dist < 1) continue
      const pull = OVERDRIVE_PULL * (0.35 + 0.65 * (1 - dist / OVERDRIVE_PULL_R)) * dt
      d.x += (dx / dist) * pull
    }
  }

  // ---------- 吞噬磁吸（普通主动技「吞噬」）----------
  // ⚠️ 老实现只把碰撞半径放大（+96 ~ +115），**没有任何吸力**：实测站在 120px 外的
  // 水果旁边开吞噬，2.8 秒里那颗水果纹丝不动、一个也没吃到 —— 而技能说明写的是
  // 「期间自动吞掉身边所有能吃的水果」。广告词和手感对不上，玩家的结论只会是
  // 「这技能没效果」。所以它和万象吞噬一样得有吸力，只是覆盖面小一档。
  //
  // 只吸「能吃的」：把石头和更大的水果吸到身上等于自杀，那不是这个技能该干的
  // （吞噬期间它们只是被无视，不是被吃掉 —— 只有万象/霸体才把威胁变食物）。
  if (w.devourT > 0) {
    for (const d of w.drops) {
      if (d.level === STONE_LEVEL || d.level > p.level) continue
      const dx = p.x - d.x
      const dy = p.y - d.y
      const dist = Math.sqrt(dx * dx + dy * dy)
      if (dist > DEVOUR_PULL_R || dist < 1) continue
      const pull = DEVOUR_PULL * (0.35 + 0.65 * (1 - dist / DEVOUR_PULL_R)) * dt
      d.x += (dx / dist) * pull
      d.y = Math.min(groundY(w) - d.r, d.y + (dy / dist) * pull)
    }
  }

  // ---------- 磁力吸附（被动）----------
  // 只吸「能吃的」：把石头和更大的水果吸过来等于自杀，那不该是技能的副作用。
  // 但万象吞噬期间「一切都能吃」，所以那时连石头和更大的水果也该被吸过来 ——
  // 不然技能开了，能吃的却飘在磁力范围外够不到，玩家会觉得技能坏了。
  if (w.skills.passive === 'magnet') {
    const allEatable = w.ultraT > 0
    for (const d of w.drops) {
      if (!allEatable && (d.level === STONE_LEVEL || d.level > p.level)) continue
      const dx = p.x - d.x
      const dy = p.y - d.y
      const dist = Math.sqrt(dx * dx + dy * dy)
      if (dist > w.g.magnetR || dist < 1) continue
      const pull = w.g.magnetPull * (1 - dist / w.g.magnetR) * dt
      d.x += (dx / dist) * pull
      d.y = Math.min(groundY(w) - d.r, d.y + (dy / dist) * pull)
    }
  }

  // ---------- 碰撞 ----------
  // 三种「无敌」的语义要分清，混在一起写必然出 bug：
  //   invul      短暂无敌（升级后/护罩挡下/超载收尾）→ **只免疫威胁**，食物照吃
  //   devourT    普通吞噬 → 碰撞照常判定（靠放大的半径白吃水果），威胁只是被忽略
  //   immortalT  不灭金身 → 碰撞照常判定，威胁不致死，且石头被撞碎（它是攻击，不是躲避）
  //   ultraT / overT  万象吞噬 / 超载 → 威胁变成食物，走正常的「吃掉」分支
  //
  // ⚠️ 原来这里写的是 `if (w.invul <= 0 || devouring || immortal)`：无敌时**整段跳过碰撞**，
  // 连能吃的小果一起吞不掉。前期只是升级后 0.45 秒的小顿挫，到后期就塌了 ——
  // 超载收尾送的 1.5 秒无敌会变成「吃什么都没反应」，而那正是玩家最想接着攒
  // 下一槽的时候（_probe_overdrive.js 实测：第二轮攒槽从 3 口劣化到 94 口）。
  // 改成「进循环、只在威胁分支提前放行」，无敌才回到它本来该有的意思：免疫伤害。
  const devouring = w.devourT > 0
  const allDevour = isAllDevour(w)
  const immortal = w.immortalT > 0
  // 万象吞噬的吸附半径比普通吞噬更大 —— 买都买了，就该有明显的范围差；
  // 超载是玩家自己攒出来的高潮，范围再大一档才配得上那 6 秒。
  const bonusR = w.overT > 0 ? OVERDRIVE_R : (allDevour ? ULT_DEVOUR_R : (devouring ? w.g.devourR : 0))
  const hitR = radiusOf(p.level) * w.radiusMul + bonusR
  {
    for (let i = w.drops.length - 1; i >= 0; i--) {
      const d = w.drops[i]
      const dx = d.x - p.x
      const dy = d.y - p.y
      const dist = Math.sqrt(dx * dx + dy * dy)
      if (dist > d.r + hitR) continue

      const dLevel = p.level - d.level
      const threat = d.level === STONE_LEVEL || dLevel < 0

      // 「万物皆吃」形态里的巨兽仍要冲刺才撞得碎：不冲就眼睁睁看它溜走。
      // 这是收窄超载绝对安全感的落点 —— 后期始终留一个需要主动操作的目标。
      // 巨兽算「可以主动打的目标」，不算挨砸，所以它排在赌命致死判定之前。
      if (d.elite && allDevour) {
        w.drops.splice(i, 1)
        if (p.dashLeft > 0) {
          w.titanBroken++
          w.eaten++
          if (p.level >= MAX_LEVEL && w.overT <= 0) w.charge += chargeGainOf(d)
          const gain = eatGainOf(w, d, true, false)
          ev.push({ type: 'titanBreak', x: d.x, y: d.y, gain: gain, level: d.level })
          noteChain(w, ev, d)
        } else {
          ev.push({ type: 'titanMiss', x: d.x, y: d.y })
        }
        continue
      }

      // 赌命：护罩 / 无敌 / 吞噬 / 跳跃越过一律失效，被砸即死。
      // 玩家自己选的风险不能被任何保命机制抵消，否则这个键只是白送倍率。
      if (threat && w.wagerT > 0) {
        w.dead = true
        ev.push({ type: 'die', x: p.x, y: p.y, byLevel: d.level, wager: true, roll: !!d.roll })
        return ev
      }

      // 石头不可吃；比自己大的水果碰到即死
      if (threat && !allDevour) {
        // 巨兽是后期唯一「可以主动打」的威胁：冲刺状态撞上去 = 撞碎给分 + 给能量。
        // 不冲刺时它仍是一颗更大更难的石头（只能绕开），风险没有被白送掉。
        if (d.elite && p.dashLeft > 0) {
          w.drops.splice(i, 1)
          w.titanBroken++
          w.eaten++
          if (p.level >= MAX_LEVEL && w.overT <= 0) w.charge += chargeGainOf(d)
          const gain = eatGainOf(w, d, true, false)
          ev.push({ type: 'titanBreak', x: d.x, y: d.y, gain, level: d.level })
          noteChain(w, ev, d)
          continue
        }
        // 无敌帧：威胁直接放行（不死、也不消耗护罩），上面的「吃掉」分支照常走。
        // 放在巨兽之后，是为了让无敌期间冲刺撞碎巨兽依然成立 —— 那是主动打出来的，
        // 不是挨打，不该被无敌挡掉。
        if (w.invul > 0 && !immortal && !devouring) continue
        // 不灭金身：威胁不致死，且石头被**撞碎**（从场上消失）。
        // 碎掉的石头还给 30 分 —— 「碾过去」这件事本身就该有反馈。
        if (immortal) {
          if (d.level === STONE_LEVEL) {
            w.drops.splice(i, 1)
            w.crushed++
            w.eaten++
            ev.push({ type: 'crush', x: d.x, y: d.y, level: d.level, gain: 30 })
          }
          continue
        }
        // 吞噬期间无视一切威胁 —— 这是它的全部意义
        if (devouring) continue
        // 跳过去：已落地的障碍，且玩家从上方明显掠过（跳跃中）→ 放行，不致死。
        // 这样地面石头/大水果可以用跳跃跨越，而不是只能左右绕。
        // 仍在空中下落的（未落地）照常砸中——那得靠横向跑位躲，不能硬跳。
        const aboveClear = d.landed && (p.y + radiusOf(p.level) * w.radiusMul < d.y - d.r * ABOVE_CLEAR)
        if (aboveClear) continue
        // 护罩：替玩家挡下这一次，代价是层数 -1，同时把身边的东西震开清出落脚点。
        // break 而不是 continue —— 挡下之后立刻进入无敌，本帧不该再判定任何碰撞
        // （护罩是一次性的救命，不是「本帧随便撞」的通行证）。
        if (w.shield > 0) {
          w.shield--
          w.shieldUsed++
          w.invul = w.g.shieldInvul
          shove(w, p.x, p.y, SHIELD_SHOVE_R, SHIELD_SHOVE, false)
          ev.push({ type: 'blocked', x: p.x, y: p.y, byLevel: d.level, left: w.shield })
          break
        }
        w.dead = true
        ev.push({ type: 'die', x: p.x, y: p.y, byLevel: d.level, roll: !!d.roll })
        return ev
      }

      // 吃掉
      w.drops.splice(i, 1)
      w.eaten++
      // 到顶之后，吃果的收益从「成长值」换成「超载能量」；
      // 超载期间冻结充能（否则金果雨会瞬间灌满下一槽 → 无限超载，难度归零）。
      if (w.overT > 0) w.overEaten++
      else if (p.level >= MAX_LEVEL) w.charge += chargeGainOf(d)
      // scoreOf(0) = 0，直接吃葡萄会弹「+0」—— 吃任何东西都至少给 1 分，反馈才成立。
      // 万象吞噬吃掉石头/更大的水果时给 30 分：这是它配得上「终极」的地方。
      // 得分统一走 eatGainOf：王耀水晶增幅「璀璨馈赠」在这里把一切 ×2。
      const gain = eatGainOf(w, d, threat, allDevour)
      ev.push({ type: 'eat', x: d.x, y: d.y, level: d.level, gain,
                golden: !!d.golden, elite: !!d.elite })
      noteChain(w, ev, d)
      // 记进「本轮战果」：吞噬 / 万象吞噬结束的那一刻，要在主角身边把吞掉的东西
      // 一次性爆出来，所以这里得留一份清单（纯统计，不参与上面那行的得分计算）。
      // 霸者降临的吞场不记 —— 它是「万物皆吃」的霸体，结束时另有自己的收尾逻辑。
      if (devouring || (allDevour && w.ultra === 'ultDevour')) {
        w.devourEat++
        if (w.devourLevels.length < 40) w.devourLevels.push(d.level)
      }

      // 万象吞噬吃掉的「威胁」不参与升级结算（dLevel 是负的，走 growthGain 会拿到 0.15
      // 却永远升不了级，白白让玩家以为自己快升级了）。直接跳过升级判定。
      if (allDevour && threat) continue

      if (dLevel === 0) {
        // 同级 = 合成，直接升级
        if (p.level < MAX_LEVEL) {
          p.level++
          p.growth = 0
          w.invul = INVUL
          if (p.level > w.best) w.best = p.level
          ev.push({ type: 'levelup', x: p.x, y: p.y, level: p.level })
        } else {
          // 到顶后吃同级只加分
          ev.push({ type: 'maxed', x: p.x, y: p.y })
        }
      } else {
        // 王耀水晶增幅「成长加速」（bless.growth）：每口成长值 +50%，升级更快。
        // 只放大「靠吃小的慢慢磨」这条成长路径；同级直接升级不走这里。
        p.growth += growthGain(dLevel) * (w.bless && w.bless.growth ? 1.5 : 1)
        const need = growthNeed(p.level)
        if (p.growth >= need && p.level < MAX_LEVEL) {
          p.level++
          p.growth = 0
          w.invul = INVUL
          if (p.level > w.best) w.best = p.level
          ev.push({ type: 'levelup', x: p.x, y: p.y, level: p.level })
        }
      }
    }
  }

  // 能量满 → 进入超载。放在整帧碰撞结算之后：这一帧吃到的最后一颗也算进槽里，
  // 玩家不会看到「槽满了却要再等一帧才开」的迟滞。
  if (!w.dead && p.level >= MAX_LEVEL && w.overT <= 0 && w.charge >= chargeNeed(w)) {
    startOverdrive(w, ev)
  }

  return ev
}

module.exports = {
  create, reset, update, difficultyOf, growthNeed, growthGain, radiusOf, rollLevel, cameraX,
  // 到顶之后的超载觉醒：导出给单测直接验「前期不受影响 / 后期循环闭合」
  chargeNeed, awakenMul, titanRate, chargeGainOf, isAllDevour, startOverdrive,
  WORLD_SCALE,
  GRAVITY, JUMP_V, MOVE_SPEED, DROP_MAX_VY, DROP_LIFE, DROP_WARN, MAX_LANDED, INVUL,
  COYOTE, JUMP_BUF, ABOVE_CLEAR,
  SPAWN_START, SPAWN_MIN, SPAWN_RAMP, DANGER_START, DANGER_MAX, DANGER_RAMP,
  DASH_SPEED, DASH_TIME, DASH_CD, STONE_SHARE,
  // 后期超载觉醒
  OVERDRIVE_TIME, OVERDRIVE_SCORE_MUL, OVERDRIVE_SPEED_MUL, OVERDRIVE_R,
  OVERDRIVE_PULL_R, OVERDRIVE_PULL, OVERDRIVE_TAIL_INVUL,
  CHARGE_BASE, CHARGE_STEP, CHARGE_MAX, AWAKEN_SCORE_STEP, AWAKEN_SCORE_MAX,
  GOLD_R, GOLD_SPAWN_RATE,
  TITAN_R, TITAN_SCORE, TITAN_RATE_BASE, TITAN_RATE_STEP, TITAN_RATE_MAX,
  // 横向威胁：滚石
  ROLL_FROM, ROLL_R, ROLL_SPEED_BASE, ROLL_SPEED_MAX,
  ROLL_GAP_BASE, ROLL_GAP_MIN, ROLL_GAP_RAMP, ROLL_OFFSET, ROLL_WARN,
  rollSpeed, rollGap, spawnRoll,
  // 后期三件套：天象 / 赌命 / 连段
  SKY_PERIOD, SKY_LIST, SKY_NAME, SKY_TIP, SKY_DEFAULT,
  SKY_GRAVITY, SKY_WIND, SKY_TIDE, SKY_SPAWN, SKY_DANGER, SKY_SCORE,
  skyParams, skyIdAt,
  WAGER_TIME, WAGER_STACK_MAX, WAGER_SCORE_STEP, WAGER_DANGER_STEP, WAGER_SPAWN_STEP,
  wagerScoreMul,
  CHAIN_WINDOW, CHAIN_GRADES, chainGradeOf, groundY, noteChain,
  // 技能（局外成长）
  normalizeSkills, resolveGrowth, formatSkillEffect, GROW_P, GROW_A, GROW_U,
  skillCdOf, ultraCdOf, shove, fireUltra,
  SLOW_FACTOR, SLOW_TIME, SLOW_CD, SHOCK_R, SHOCK_POWER, SHOCK_CD,
  DEVOUR_TIME, DEVOUR_R, DEVOUR_CD, DEVOUR_PULL_R, DEVOUR_PULL,
  SHIELD_INVUL, SHIELD_SHOVE, SHIELD_SHOVE_R, JUMP2_V, MAGNET_R, MAGNET_PULL,
  // 终极技能（王耀水晶兑换）
  ULT_DEVOUR_TIME, ULT_DEVOUR_CD, ULT_DEVOUR_R, ULT_DEVOUR_PULL_R, ULT_DEVOUR_PULL,
  ULT_FREEZE_TIME, ULT_FREEZE_CD,
  ULT_IMMORTAL_TIME, ULT_IMMORTAL_CD, ULT_IMMORTAL_MUL,
  ULT_ASCEND_CD, ULT_ASCEND_LEVEL, ULT_ASCEND_TIME,
  SOV_PULL_R, SOV_PULL, SOV_SCORE_MUL, SOV_TAIL_INVUL,
  // 掉落物碰撞（物理体积）：导出只为让单测能直接验「不重叠 / 头上会滚落 / 离地交还重力」
  solveDrops, refreshDropGround,
  DROP_SOLVER_ITERS, DROP_SEPARATION, DROP_RESTITUTION, DROP_ROLL
}
