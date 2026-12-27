/**
 * 方块模式（俄罗斯方块式玩法）的纯逻辑层。
 *
 * 为什么单独一个模块：
 *  · 棋盘/旋转/消行这些规则**不该和 Canvas 混在一起** —— game.js 已经九千行，
 *    再塞一套棋盘状态进去，以后谁也不敢动；
 *  · 纯函数式状态 + 单测可以直接验证「旋转后形状对不对」「消行后上面的砖有没有落下来」
 *    这类只靠截图看不出来的问题（画面上少一行和一格错位，肉眼都很难发现）。
 *
 * 随机数走全局 RNG（和合成模式共用一个），这样「每日挑战」的方块序列是可复现的。
 */

const { RNG } = require('./rng.js')

const COLS = 10
const ROWS = 16
/** 落地后给玩家的微调时间：一碰到底就锁死会有强烈「手滑」感 */
const LOCK_DELAY = 0.45
/** 每消 10 行升一档速度 */
const LINES_PER_LEVEL = 10
/** 每消 5 行，掉下来的水果升一级：「越吃越高级」的视觉进度，也是分数刻度 */
const LINES_PER_FRUIT = 5
/** 每局「再吃一小口」的次数。给多了就没有「舍不得用」的张力了 */
const BITES = 3
/** 一次结算最多连锁几环：纯粹是防死循环的上限，正常落块远到不了 */
const MERGE_MAX_CHAIN = 24
/** 到这一级就不再叠（再往上没有对应的镀金档，也会撞破 4 位等级编码） */
const MERGE_MAX_LEVEL = 15
/** 单格「叠加次数」的编码上限（cell 高位留 10 bit） */
const STACK_MAX = 1023
/**
 * 消行倍率最多按几次叠加算：2^10 = 1024 倍。
 * 不封顶的话 15 级能到 32768 倍，一次消行几百万分，HUD 直接撑爆。
 */
const STACK_SCORE_CAP = 10
/** 连通块叠到这一级触发「爆果」：炸掉全盘所有同类型块 */
const BLOOM_LEVEL = 6
/** 爆果每个被清的格子给的基础分（再乘暴食倍率） */
const BLOOM_BONUS_PER_CELL = 500

/** 当前这一局该掉几级水果 */
function fruitLevelOf (s) {
  return Math.min(15, Math.floor(s.lines / LINES_PER_FRUIT))
}

/**
 * 七种标准块。矩阵统一用「正方形 + 0 填充」，旋转时直接转置，不用给每种形状写四份。
 * 颜色取自水果色板（绿/黄/紫/粉/蓝/橙），和游戏整体的暖色不打架。
 */
const PIECES = [
  { key: 'I', color: '#22C55E', m: [[0, 0, 0, 0], [1, 1, 1, 1], [0, 0, 0, 0], [0, 0, 0, 0]] },
  { key: 'O', color: '#FACC15', m: [[1, 1], [1, 1]] },
  { key: 'T', color: '#A78BFA', m: [[0, 1, 0], [1, 1, 1], [0, 0, 0]] },
  { key: 'S', color: '#4ADE80', m: [[0, 1, 1], [1, 1, 0], [0, 0, 0]] },
  { key: 'Z', color: '#FB7185', m: [[1, 1, 0], [0, 1, 1], [0, 0, 0]] },
  { key: 'J', color: '#60A5FA', m: [[1, 0, 0], [1, 1, 1], [0, 0, 0]] },
  { key: 'L', color: '#FB923C', m: [[0, 0, 1], [1, 1, 1], [0, 0, 0]] }
]

/** 消 1/2/3/4 行的基础分。四连消的收益必须明显高于「两次二连消」，否则没人愿意攒 */
const SCORE_TABLE = [0, 100, 300, 600, 1000]

const idx = (x, y) => y * COLS + x

/**
 * 格子编码：低 3 位 = 块型 + 1，中间 4 位 = 熟成等级，**高位 = 叠加次数**。
 *
 * 叠加次数必须单独存，不能拿熟成等级顶替：fruitLevelOf() 会随消行数白送
 * 「越吃越高级」的初始等级，那不是玩家叠出来的；混在一起算 2^n 会让
 * 后期每一行都白拿上千倍。0 仍然是「空」，所有 `if (!cell)` 判断不用改。
 */
const cellOf = (level, type, stack) =>
  (((stack | 0) & STACK_MAX) << 7) | (((level | 0) & 15) << 3) | (((type | 0) & 7) + 1)
const levelOfCell = (v) => (v >> 3) & 15
const typeOfCell = (v) => (v & 7) - 1
const stackOfCell = (v) => (v >>> 7) & STACK_MAX

function cloneMatrix (m) {
  const out = []
  for (let y = 0; y < m.length; y++) out.push(m[y].slice())
  return out
}

/** 顺时针（dir > 0）/ 逆时针转 90° */
function rotateMatrix (m, dir) {
  const n = m.length
  const out = []
  for (let y = 0; y < n; y++) out.push(new Array(n).fill(0))
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (dir > 0) out[x][n - 1 - y] = m[y][x]
      else out[n - 1 - x][y] = m[y][x]
    }
  }
  return out
}

function randomPiece () {
  const i = Math.floor(RNG.random() * PIECES.length) % PIECES.length
  const p = PIECES[i]
  return { type: i, color: p.color, key: p.key, m: cloneMatrix(p.m) }
}

/** 能不能把矩阵 m 放在 (x,y)：不越界、不与已落格重叠 */
function canPlace (s, m, x, y) {
  for (let ry = 0; ry < m.length; ry++) {
    for (let rx = 0; rx < m[ry].length; rx++) {
      if (!m[ry][rx]) continue
      const gx = x + rx
      const gy = y + ry
      if (gx < 0 || gx >= COLS || gy >= ROWS) return false
      // 允许 y < 0：出生时上半部分在屏幕外，落下来时才检查
      if (gy >= 0 && s.grid[idx(gx, gy)]) return false
    }
  }
  return true
}

function spawn (s) {
  const p = s.next || randomPiece()
  s.next = randomPiece()
  s.next.level = fruitLevelOf(s)
  const m = p.m
  const x = Math.floor((COLS - m[0].length) / 2)
  s.cur = {
    type: p.type,
    color: p.color,
    key: p.key,
    m: m,
    x: x,
    y: 0,
    // 等级**当场按当前进度算**，不沿用排队时记下的那个：
    // 排队期间可能刚消过行，沿用会让「消了 5 行却还掉葡萄」，
    // 玩家会以为升级根本没生效。
    level: fruitLevelOf(s)
  }
  s.dropT = 0
  s.lockT = 0
  s.bornCount = (s.bornCount || 0) + 1
  // 出生位置就被占住 = 顶到了，没有比这更明确的了局信号。
  // 注意不能因为「最上面几行被占」就判死：那正是玩家在硬撑的正常局面，
  // 只有新块根本放不进去才算结束。
  if (!canPlace(s, m, x, 0)) s.over = true
}

function create () {
  const s = {
    grid: new Array(COLS * ROWS).fill(0),
    cur: null,
    next: null,
    score: 0,
    lines: 0,
    level: 0,
    dropT: 0,
    lockT: 0,
    t: 0,
    over: false,
    clearFx: [],      // [{ rows: [y...], life }] 供渲染闪一下
    bornCount: 0,
    bites: BITES,     // 「再吃一小口」剩余次数
    lastLvSum: 0,     // 上一次消除吃掉的水果等级之和（诊断/兼容用）
    lastStackSum: 0,  // 上一次消除里累计的叠加次数（指数倍率的指数）
    scoreMul: 1,      // 暴食期间 ×2
    rateMul: 1,       // 暴食期间下落间隔 ×0.625
    mergeCount: 0     // 本局叠加次数（HUD 与结算用）
  }
  s.next = randomPiece()
  spawn(s)
  return s
}

function cellAt (s, x, y) {
  if (x < 0 || x >= COLS || y < 0 || y >= ROWS) return 0
  return s.grid[idx(x, y)]
}

function intervalOf (level) {
  return Math.max(0.09, 0.78 - level * 0.07)
}

/** 左右移动。成功返回 true —— 调用方据此决定要不要播「哒」的音效 */
function move (s, dx) {
  if (!s || s.over || !s.cur) return false
  if (!canPlace(s, s.cur.m, s.cur.x + dx, s.cur.y)) return false
  s.cur.x += dx
  // 移动成功就把锁定计时清零：玩家在最后一刻挪一下，不该被「刚才已经贴底」判死刑
  if (!canPlace(s, s.cur.m, s.cur.x, s.cur.y + 1)) s.lockT = 0
  return true
}

/**
 * 旋转。带最简单的墙踢：原地不行就左右各试一格、再试两格。
 * 没有墙踢的话，贴着墙的方块转一下会直接「没反应」，玩家会以为卡了。
 */
function rotate (s, dir) {
  if (!s || s.over || !s.cur) return false
  const m = rotateMatrix(s.cur.m, dir == null ? 1 : dir)
  const kicks = [0, -1, 1, -2, 2]
  for (const k of kicks) {
    if (canPlace(s, m, s.cur.x + k, s.cur.y)) {
      s.cur.m = m
      s.cur.x += k
      s.lockT = 0
      return true
    }
  }
  return false
}

/** 下落一格。成功返回 true */
function down (s) {
  if (!s || s.over || !s.cur) return false
  if (!canPlace(s, s.cur.m, s.cur.x, s.cur.y + 1)) return false
  s.cur.y++
  s.lockT = 0
  return true
}

/** 直接落到底。返回下落格数（用来计分与判断有没有真的动） */
function hardDrop (s) {
  if (!s || s.over || !s.cur) return 0
  let n = 0
  while (canPlace(s, s.cur.m, s.cur.x, s.cur.y + 1)) {
    s.cur.y++
    n++
    // 防死循环：ROWS 是上限，超过一定是逻辑写错
    if (n > ROWS + 4) break
  }
  s.score += n * 2
  return n
}

/** 幽灵落点：渲染半透明预览用 */
function ghostY (s) {
  if (!s || !s.cur) return 0
  let y = s.cur.y
  let guard = 0
  while (canPlace(s, s.cur.m, s.cur.x, y + 1) && guard++ < ROWS + 4) y++
  return y
}

/** 当前棋盘上有哪些满行 */
function fullRows (s) {
  const rows = []
  for (let y = 0; y < ROWS; y++) {
    let full = true
    for (let x = 0; x < COLS; x++) {
      if (!s.grid[idx(x, y)]) { full = false; break }
    }
    if (full) rows.push(y)
  }
  return rows
}

/**
 * 按指定行号消行。
 * 行号由调用方决定「什么时候算」：落块走合体优先（合完再算，见 lock），
 * 「再吃一小口」是付费补满即消（按补满前的名单，见 biteRow）。
 */
function clearRows (s, rows) {
  if (!rows || !rows.length) { s.lastLvSum = 0; s.lastStackSum = 0; return 0 }
  // 趁搬行之前把「等级之和」和「叠加次数之和」都记下来 —— 搬完行就没了。
  // 后者是消行指数倍率的指数：这一行里每一格被叠过几次，全加起来算。
  let lvSum = 0
  let stackSum = 0
  for (const y of rows) {
    for (let x = 0; x < COLS; x++) {
      const v = s.grid[idx(x, y)]
      lvSum += levelOfCell(v)
      stackSum += stackOfCell(v)
    }
  }
  s.lastLvSum = lvSum
  s.lastStackSum = stackSum
  // 从下往上删，删一行就把上面整体下移，索引不会错位
  for (const y of rows) {
    for (let yy = y; yy > 0; yy--) {
      for (let x = 0; x < COLS; x++) s.grid[idx(x, yy)] = s.grid[idx(x, yy - 1)]
    }
    for (let x = 0; x < COLS; x++) s.grid[idx(x, 0)] = 0
  }
  s.lines += rows.length
  s.level = Math.floor(s.lines / LINES_PER_LEVEL)
  s.clearFx.push({ rows: rows, life: 0.32 })
  return rows.length
}

/** 消掉当前所有满行，返回消掉的行数 */
function clearLines (s) {
  return clearRows(s, fullRows(s))
}

/**
 * 一次消除的得分 = 基础分 × 2^(这一行累计被叠加的次数)。
 *
 * 叠加**当场不给分**：用户要的是「升级之后再消去，得分按叠加次数指数型翻倍」，
 * 所有收益都押在消行那一刻 —— 叠得越久没消，炸开时越狠。
 * 每叠一次多一次方：0 次 ×1、1 次 ×2、2 次 ×4、3 次 ×8 …
 * 倍率按 STACK_SCORE_CAP 封顶，见常量注释。
 */
function scoreOf (s, lines, stackSum) {
  if (!lines || lines <= 0) return 0
  const base = SCORE_TABLE[Math.min(lines, 4)] || 0
  const grew = Math.round(base * (1 + s.level * 0.15))
  const steps = Math.min(Math.max(0, stackSum || 0), STACK_SCORE_CAP)
  return Math.round(grew * Math.pow(2, steps))
}

/**
 * 同块型的连通块：上下左右相邻、且块型相同，就算「同一整块」。
 *
 * 玩家的原话是「同块触碰、整体升级；保留最开始的那个块，消除最上面最新的
 * 那个块」—— 贴上去时不是互相吃掉一格，而是**老块整块所有格子等级 +1、
 * 新块整块消失**。所以必须先求出「哪些格子属于同一整块」，再整组一起改；
 * 否则又会退化成逐格合成，一个 4 格骨牌被啃成散落的单格（上一版被否掉的样子）。
 *
 * @param {Set<number>|null} skip 本次落下的格子：它们属于「新块」，
 *        不能算进老块的连通范围，否则新老两块会被并成一块、整盘一起升级。
 */
function sameTypeCells (s, start, seen, skip) {
  const t = typeOfCell(s.grid[start])
  const out = []
  const q = [start]
  seen.add(start)
  while (q.length) {
    const i = q.pop()
    out.push(i)
    const x = i % COLS
    const y = (i / COLS) | 0
    for (let d = 0; d < 4; d++) {
      const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0)
      const ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0)
      if (nx < 0 || nx >= COLS || ny < 0 || ny >= ROWS) continue
      const j = idx(nx, ny)
      if (seen.has(j)) continue
      if (skip && skip.has(j)) continue
      const w = s.grid[j]
      if (!w || typeOfCell(w) !== t) continue
      seen.add(j)
      q.push(j)
    }
  }
  return out
}

/**
 * 同块触碰：**老块整块 +1，最新那块整块消失**。
 *
 * 和旧版「两块合成一块、另一格清空」的根本区别：
 *  · 旧版按对合并，一个 4 格骨牌贴在另一个 4 格骨牌上会被啃成散落的单格，
 *    玩家看到的是棋盘被拆碎（对局截图里那个 3 格红块就是这么来的）；
 *  · 新版按**整块**处理：先落下的那块原样留在盘面、所有格子等级 +1，
 *    本次落下的那块整体移除 —— 棋盘上永远只有完整的块。
 *
 * 触发条件：新块至少有一格与同块型的老砖上下/左右相邻。
 * 一次结算里同一个老连通块只升一次 —— 4 格贴 4 格最多有 4 条接触边，
 * 按边算会连升 4 级。
 *
 * 升级当场一分不给：收益仍全部押在消行那一刻，按累计叠加次数 2^n 结算。
 *
 * @returns {Array} 每组 {cells:[[x,y]...], nova:[[x,y]...], type, level, newLevel, stack}
 *          cells = 保留并升级的老块；nova = 被整块移除的新块
 */
function mergeChain (s, batch) {
  const out = []
  if (!s || s.over || !batch || !batch.size) return out
  const isNew = new Set(batch)

  // 1. 找「新块 ↔ 老块」的同块型接触边，记下老块一侧的格子
  const seeds = []
  for (const i of isNew) {
    const v = s.grid[i]
    if (!v) continue
    const t = typeOfCell(v)
    const x = i % COLS
    const y = (i / COLS) | 0
    for (let d = 0; d < 4; d++) {
      const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0)
      const ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0)
      if (nx < 0 || nx >= COLS || ny < 0 || ny >= ROWS) continue
      const j = idx(nx, ny)
      if (isNew.has(j)) continue
      const w = s.grid[j]
      if (!w || typeOfCell(w) !== t) continue
      seeds.push(j)
    }
  }
  if (!seeds.length) return out

  // 2. 老块整块 +1（同一连通块只升一次，按各自等级 +1、不抹平新旧差异）
  const seen = new Set()
  for (const seed of seeds) {
    if (seen.has(seed)) continue
    const cells = sameTypeCells(s, seed, seen, isNew)
    let topLv = 0
    let topSt = 0
    const list = []
    for (const c of cells) {
      const v = s.grid[c]
      const lv = levelOfCell(v)
      const st = stackOfCell(v)
      if (lv > topLv) topLv = lv
      if (st > topSt) topSt = st
      s.grid[c] = cellOf(
        Math.min(MERGE_MAX_LEVEL, lv + 1),
        typeOfCell(v),
        Math.min(STACK_MAX, st + 1)
      )
      list.push([c % COLS, (c / COLS) | 0])
    }
    const newLevel = Math.min(MERGE_MAX_LEVEL, topLv + 1)
    const entry = {
      cells: list,
      nova: [],
      type: typeOfCell(s.grid[cells[0]]),
      level: topLv,
      newLevel: newLevel,
      stack: Math.min(STACK_MAX, topSt + 1),
      chain: out.length + 1,
      gain: 0
    }
    // 爆果：从 5 级升到 6 级时触发（封顶/已超过 6 级不再重复爆）
    if (topLv === BLOOM_LEVEL - 1 && newLevel >= BLOOM_LEVEL) {
      const bt = entry.type
      let bloomCells = 0
      for (let i = 0; i < s.grid.length; i++) {
        if (s.grid[i] && typeOfCell(s.grid[i]) === bt) {
          s.grid[i] = 0
          bloomCells++
        }
      }
      entry.bloom = { type: bt, cleared: bloomCells }
    }
    out.push(entry)
  }

  // 3. 最新那块整块移除（不是只吃掉挨着的那一格）
  const nova = []
  for (const i of isNew) {
    if (!s.grid[i]) continue
    nova.push([i % COLS, (i / COLS) | 0])
    s.grid[i] = 0
  }
  for (const o of out) o.nova = nova

  s.mergeCount = (s.mergeCount || 0) + out.length
  return out
}

/**
 * 「再吃一小口」的候选行：只差 1~2 格、且还没满的行。
 * 从下往上找 —— 底下的行最危险，也最值得救。返回 [{ y, holes }]。
 */
function biteCandidates (s) {
  const out = []
  if (!s) return out
  for (let y = ROWS - 1; y >= 0; y--) {
    const holes = []
    for (let x = 0; x < COLS; x++) if (!s.grid[idx(x, y)]) holes.push(x)
    if (holes.length >= 1 && holes.length <= 2) out.push({ y: y, holes: holes })
  }
  return out
}

/**
 * 再吃一小口：把最下面那行还差的 1~2 格补满并立即消掉。
 *
 * 这是游戏名变成机制的地方 —— 明知道不该吃、棋盘会更高，还是忍不住补这一口。
 * 所以它**不产生**额外收益：分数按普通一行结算，不加暴食连击、不加饱食。
 * @returns {null|{y:number, holes:number, lines:number, gain:number}}
 */
function biteRow (s) {
  if (!s || s.over) return null
  if ((s.bites || 0) <= 0) return null
  const cand = biteCandidates(s)[0]
  if (!cand) return null
  // 补进去的格子用「0 级葡萄」：它是玩家自己补的一口，不该白捡高等级分。
  // 这两格也要当「同一批」排除 —— 它们天然相邻同级，不排除的话
  // 每咬一口都会自己跟自己叠一次，等于白送两级 + 200 分。
  const batch = new Set()
  for (const x of cand.holes) {
    const i = idx(x, cand.y)
    s.grid[i] = cellOf(0, 3)
    batch.add(i)
  }
  // 这里和 lock 不同：咬一口是玩家花次数买下的「补满即消」，按补满前的
  // 名单消，不让顺手叠出来的那一对把这一口变成空放。合体仍会发生并升级，
  // 这次消行里叠加次数就按 2^n 兑现 —— 合体与基本规则在同一动作内完成。
  const rows = fullRows(s)
  // 但和棋盘上原有的 0 级葡萄挨着时，这一口可以顺手叠上去
  const merges = mergeChain(s, batch)
  const n = clearRows(s, rows)
  const gain = Math.round(scoreOf(s, n, s.lastStackSum) * (s.scoreMul || 1))
  s.score += gain
  s.bites--
  return {
    y: cand.y, holes: cand.holes.length, lines: n, gain: gain, merges: merges,
    mul: Math.pow(2, Math.min(s.lastStackSum || 0, STACK_SCORE_CAP))
  }
}

/** 把当前块写进棋盘、消行、计分、出下一块 */
function lock (s) {
  const c = s.cur
  const m = c.m
  const lv = c.level || 0
  const batch = new Set()
  for (let ry = 0; ry < m.length; ry++) {
    for (let rx = 0; rx < m[ry].length; rx++) {
      if (!m[ry][rx]) continue
      const gx = c.x + rx
      const gy = c.y + ry
      if (gy < 0) { s.over = true; continue }   // 顶出屏幕
      if (gx >= 0 && gx < COLS && gy < ROWS) {
        const i = idx(gx, gy)
        s.grid[i] = cellOf(lv, c.type)
        batch.add(i)
      }
    }
  }
  // 顺序：同块升级（新块整块移除）→ 再判满行 → 消。
  // 升级那一刻**不给分、也不消行**：收益全部押在消行，按格子里累计的
  // 叠加次数 2^n 兑现（见 scoreOf）。新块被整块移走后这一行只会更空，
  // 所以本次基本不会凑成满行；真满了的其它行仍照常消。
  const merges = mergeChain(s, batch)
  // 爆果：同类型块被全盘清空，每个格子给固定分（乘暴食倍率）
  let bloomBonus = 0
  let bloomInfo = null
  for (const m of merges) {
    if (m.bloom) {
      bloomBonus += m.bloom.cleared * BLOOM_BONUS_PER_CELL
      bloomInfo = m.bloom
    }
  }
  const rows = fullRows(s)
  const n = clearRows(s, rows)
  const gain = Math.round(scoreOf(s, n, s.lastStackSum) * (s.scoreMul || 1))
  const bloomGain = Math.round(bloomBonus * (s.scoreMul || 1))
  s.score += gain + bloomGain
  if (!s.over) spawn(s)
  return {
    lines: n, gain: gain, merges: merges,
    mul: Math.pow(2, Math.min(s.lastStackSum || 0, STACK_SCORE_CAP)),
    bloom: bloomInfo, bloomGain: bloomGain
  }
}

/**
 * 时间推进。
 * @returns {null|{lines:number,gain:number}} 刚锁定了一块时返回本次结果，否则 null
 */
function step (s, dt) {
  if (!s || s.over || !s.cur) return null
  s.t += dt
  for (let i = s.clearFx.length - 1; i >= 0; i--) {
    s.clearFx[i].life -= dt
    if (s.clearFx[i].life <= 0) s.clearFx.splice(i, 1)
  }
  s.dropT += dt
  // 暴食期间落得更快：rateMul 由 game.js 维护，逻辑层只负责用它
  const iv = intervalOf(s.level) * (s.rateMul || 1)
  let locked = null
  if (s.dropT >= iv) {
    s.dropT -= iv
    if (!down(s)) {
      // 已经贴底：开始累计锁定延迟
      s.lockT += iv
      if (s.lockT >= LOCK_DELAY) locked = lock(s)
    }
  }
  // 静止贴底超过延迟也锁（玩家一直不按键，靠重力也可能停在半空的那一格）
  if (!locked && !s.over && !canPlace(s, s.cur.m, s.cur.x, s.cur.y + 1)) {
    s.lockT += dt
    if (s.lockT >= LOCK_DELAY) locked = lock(s)
  }
  return locked
}

module.exports = {
  COLS, ROWS, LOCK_DELAY, LINES_PER_LEVEL, LINES_PER_FRUIT, BITES,
  PIECES, SCORE_TABLE,
  create, step, move, rotate, down, hardDrop, ghostY,
  canPlace, clearLines, clearRows, fullRows, lock, spawn, cellAt, intervalOf,
  fruitLevelOf, scoreOf, biteCandidates, biteRow,
  mergeChain, sameTypeCells,
  MERGE_MAX_CHAIN, MERGE_MAX_LEVEL, STACK_MAX, STACK_SCORE_CAP,
  BLOOM_LEVEL, BLOOM_BONUS_PER_CELL,
  cellOf, levelOfCell, typeOfCell, stackOfCell,
  // 单测直接摆棋盘用
  IDX: idx
}
