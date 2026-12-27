/**
 * 局外成长数据层 —— 技能 / 终极技能 / 奖盘 / 签到 / 日常任务
 *
 * ── 为什么是「奖励」而不是「商店」 ────────────────────────────
 *
 * 这个游戏不接广告、不做内购（提审阶段刻意保持最干净），所以成长线不能靠付费，
 * 只能靠**玩出来**。于是把「通关」「签到」「日常任务」「无尽升阶」当作产出线：
 *
 *   关卡首通   → 一次性、有终点的成长（10 关给完 6 个技能）
 *   无尽升阶   → 靠实力换券，越能撑给得越多
 *   每日签到   → 双线：7 天（连续，奖励丰厚）+ 30 天（累计，普通奖励）
 *   日常任务   → 每天 2 张抽奖券，把「每天上来打一局」变成有回报的习惯
 *   奖盘       → 唯一的消耗口。抽奖券在这里换回碎片 / 护罩 / 十连券 / 王耀水晶，
 *                碎片再拿去升级已经会用的技能（见下面的「技能等级」）
 *
 * ── 三条设计红线 ──────────────────────────────────────────────
 *
 * 1. **一次只带 1 主动 + 1 被动 + 1 终极**。全带上会让进化模式变成技能轮盘，
 *    也把「躲避」这个核心乐趣稀释掉。选择本身才是玩法。
 * 2. **普通主动技能共用同一个按键、同一个冷却口**。换技能不用学新键位。
 *    终极技能独立一键、独立冷却 —— 它是「压箱底的那一张」，值得独占一个键。
 * 3. **抽奖必须有保底**。奖池权重写在 GACHA_POOL 里、权重和恰好是 100（便于核算），
 *    但界面按需求**不显示百分比** —— 玩家看到的是「再抽 N 次必出王耀水晶」这条保底进度。
 *    保底只保留 pity 一条：原来的「十连第 10 抽必出史诗」已取消（理由见 GACHA_PITY 注释）。
 *
 * ── 皮肤为什么被删掉了 ────────────────────────────────────────
 *
 * 皮肤只改玩家自己的外观，而进化模式里玩家在屏幕上只占很小一块、
 * 还长期被水果和特效盖住 —— 花了 9 套皮肤的成本，玩家几乎看不见。
 * 换成「抽奖券 → 奖盘 → 王耀水晶 → 终极技能」这条线，同样的工作量
 * 换来的是**能感觉到的变化**（一个新按键、一套新玩法）。
 */

// ---------- 货币 ----------
/**
 * 五种货币的分工（刻意不让它们互相兑换，避免出现「最优解玩法」）：
 *   ticket    抽奖券 —— 通用抽奖货币，产出多、消耗快
 *   tickets10 十连券 —— 等价 10 抽，但作为独立道具更有「攒了大件」的仪式感
 *   crystal   王耀水晶 —— 奖盘最稀有产出，用途有二：兑换终极技能 + 激活水晶增幅
 *   （见下方 CRYSTAL_BLESS：永久提升进化模式小球的基本属性，如得分翻倍 / 成长加速）
 *   shard     技能碎片 —— 升级**已有**的普通技能（延长时间 / 提升效果 / 缩短冷却）
 *   ushard    终极碎片 —— 升级**已有**的终极技能
 *
 * 为什么把「给道具」改成「给碎片」：道具抽到就用掉，玩家对奖盘的记忆是
 * 「抽完就没了」；碎片会累积成一个越来越近的目标（「再攒 30 片就能把吞噬升到 4 级」），
 * 奖盘于是有了长期牵引力，而不是每抽一次就清零一次。
 */
const CURRENCY = {
  ticket: { name: '抽奖券', icon: '🎟', color: '#F59E0B' },
  tickets10: { name: '十连券', icon: '🎫', color: '#8B5CF6' },
  crystal: { name: '王耀水晶', icon: '💎', color: '#06B6D4' },
  shard: { name: '技能碎片', icon: '🧩', color: '#38BDF8' },
  ushard: { name: '终极碎片', icon: '🔮', color: '#C026D3' }
}

/**
 * 数值型奖励字段 → inv 上的同名计数器。
 * 新增一种货币只要加一行，rewardText / applyReward / addedText 三处自动生效 ——
 * 上一版这三个函数各写一遍 if，加一个字段要改三处，漏一处就静默不显示。
 */
const NEWBIE_GIFT = { tickets10: 1, ticket: 10 }   // 新手上线即送一次十连 + 10 张单抽券
const COUNTER_REWARDS = ['ticket', 'tickets10', 'crystal', 'shard', 'ushard']
const COUNTER_CAP = 999999

// ---------- 技能等级（碎片升级）----------
/**
 * 技能靠碎片升级，**只升级已经有的技能** —— 解锁仍然走关卡首通 / 水晶兑换，
 * 碎片不参与解锁，否则「通关拿到技能」这件事就没意义了。
 *
 * 升级成本刻意递增（20 / 45 / 80 / 130，满级共 275 片）：
 * 前两级便宜，让玩家很快尝到「技能变强了」；后两级贵，给长期玩家留一个够远的目标。
 */
const SKILL_MAX = 5
const ULTRA_MAX = 3
const UPGRADE_COST = [0, 20, 45, 80, 130]      // 下标 = 当前等级，值 = 升到下一级的碎片数
const ULTRA_UPGRADE_COST = [0, 10, 25]         // 下标 = 当前等级，值 = 升到下一级的终极碎片数

/** 升到下一级要多少碎片（已满级返回 -1） */
function upgradeCostOf (lv) {
  const i = Math.max(1, Math.min(SKILL_MAX, num0(lv) || 1))
  if (i >= SKILL_MAX) return -1
  return UPGRADE_COST[i]
}

/** 终极技能升到下一级要多少碎片（已满级返回 -1） */
function ultraUpgradeCostOf (lv) {
  const i = Math.max(1, Math.min(ULTRA_MAX, num0(lv) || 1))
  if (i >= ULTRA_MAX) return -1
  return ULTRA_UPGRADE_COST[i]
}

/** 某个普通技能当前等级（没解锁也返回 1，只是用不上） */
function skillLvOf (inv, id) {
  if (!inv || !id) return 1
  const v = num0(inv.skillLv && inv.skillLv[id])
  return Math.max(1, Math.min(SKILL_MAX, v || 1))
}

/** 某个终极技能当前等级 */
function ultraLvOf (inv, id) {
  if (!inv || !id) return 1
  const v = num0(inv.ultraLv && inv.ultraLv[id])
  return Math.max(1, Math.min(ULTRA_MAX, v || 1))
}

/**
 * 用碎片给一个**已拥有**的普通技能升级。
 * @returns {{ok:boolean, reason?:string, lv?:number, need?:number}}
 *   reason: 'bad-id' 没这个技能 | 'locked' 还没解锁 | 'max' 已满级 | 'poor' 碎片不够
 */
function upgradeSkill (inv, id) {
  const s = skillById(id)
  if (!inv || !s) return { ok: false, reason: 'bad-id' }
  if (!hasSkill(inv, id)) return { ok: false, reason: 'locked' }
  const lv = skillLvOf(inv, id)
  const need = upgradeCostOf(lv)
  if (need < 0) return { ok: false, reason: 'max', lv }
  if (num0(inv.shard) < need) return { ok: false, reason: 'poor', need, lv }
  inv.shard = num0(inv.shard) - need
  inv.skillLv[id] = lv + 1
  return { ok: true, lv: lv + 1, cost: need }
}

/** 用终极碎片给一个**已拥有**的终极技能升级（规则同 upgradeSkill） */
function upgradeUltra (inv, id) {
  const s = ultraById(id)
  if (!inv || !s) return { ok: false, reason: 'bad-id' }
  if (!hasUltra(inv, id)) return { ok: false, reason: 'locked' }
  const lv = ultraLvOf(inv, id)
  const need = ultraUpgradeCostOf(lv)
  if (need < 0) return { ok: false, reason: 'max', lv }
  if (num0(inv.ushard) < need) return { ok: false, reason: 'poor', need, lv }
  inv.ushard = num0(inv.ushard) - need
  inv.ultraLv[id] = lv + 1
  return { ok: true, lv: lv + 1, cost: need }
}

// ---------- 特效 ----------
/** 是否已解锁某款特效 */
function hasFx (inv, id) {
  return !!(inv && inv.fx && inv.fx[id])
}

/** 用水晶兑换一款特效（标记了 cost 的） */
function buyFx (inv, id) {
  const f = fxById(id)
  if (!inv || !f) return { ok: false, reason: 'bad-id' }
  if (hasFx(inv, id)) return { ok: false, reason: 'already' }
  const cost = f.cost || 0
  if (cost <= 0) return { ok: false, reason: 'free' }
  if (num0(inv.crystal) < cost) return { ok: false, reason: 'poor', need: cost }
  inv.crystal = num0(inv.crystal) - cost
  inv.fx[id] = true
  if (f.kind === 'merge') inv.fxMerge = id
  else inv.fxDevour = id
  return { ok: true, cost: cost, fx: id }
}

/** 装备一款已解锁的特效。
 *
 * 刻意做成「点了就切」而不是「点了要确认」：纯外观没有任何代价，
 * 加一层确认等于凭空多一步操作，没有任何收益。
 *
 * ⚠️ 类别**按 id 查表得出**（f.kind），**不用调用方传的 kind** ——
 * 用传参的话，「把吞噬特效当合成特效装」这种脏调用会被静默接受，
 * 装备位指向一款本该在另一半展示的特效，而 UI 完全不知道发生了什么。
 * 现在这种调用会直接返回 bad-id。
 *
 * 返回 { ok, reason }，理由与 upgradeSkill 保持同一套叫法。
 */
function equipFx (inv, id) {
  const f = fxById(id)
  if (!inv || !f) return { ok: false, reason: 'bad-id' }
  if (!hasFx(inv, id)) return { ok: false, reason: 'locked' }
  if (f.kind === 'merge') inv.fxMerge = id
  else inv.fxDevour = id
  return { ok: true, fx: id, kind: f.kind }
}

/**
 * 当前该用哪款特效。
 * 渲染层**只应该问这一处**，不要自己读 inv.fxMerge / inv.fxDevour ——
 * 装备位可能是脏数据（指向已删除的 id），兜底必须统一收在这里。
 */
function currentFx (inv, kind) {
  const def = defaultFxOf(kind)
  const id = kind === 'devour' ? (inv && inv.fxDevour) : (inv && inv.fxMerge)
  const f = fxById(id)
  if (f && f.kind === kind && hasFx(inv, id)) return f
  return fxById(def)
}

// ---------- 普通技能 ----------
/**
 * kind: 'passive' 被动（自动生效） | 'active' 主动（按键释放）
 * cd:   主动技能的冷却秒数（被动不填）
 */
const SKILLS = [
  {
    id: 'shield',
    name: '守护护罩',
    kind: 'passive',
    icon: '🛡',
    color: '#38BDF8',
    desc: '开局自带护罩。被撞到的瞬间它替你挡下一次，并给 1.5 秒无敌。',
    detail: '层数可以用签到和奖盘升级（最高 5 层），挡完一层少一层。',
    growth: '每级 +0.3 秒无敌（1.5 → 2.7 秒）'
  },
  {
    id: 'doubleJump',
    name: '二段跳',
    kind: 'passive',
    icon: '⇈',
    color: '#A78BFA',
    desc: '在空中可以再跳一次。跳不过去的大水果，可以踩第二下改落点。',
    detail: '第二跳比第一跳略矮，且落地才恢复。',
    growth: '每级二段跳更高（初速 +4.5%，满级接近首跳）'
  },
  {
    id: 'magnet',
    name: '磁力吸附',
    kind: 'passive',
    icon: '🧲',
    color: '#F472B6',
    desc: '附近能吃的水果会自己缓缓飘过来，不用满场追着捡。',
    detail: '只吸「能吃的」，比自己大的和石头纹丝不动。',
    growth: '每级 +12% 吸附范围、+10% 吸力'
  },
  {
    id: 'shock',
    name: '冲击波',
    kind: 'active',
    icon: '💥',
    color: '#F97316',
    cd: 9,
    desc: '按键释放：把周围的水果连同石头一起震飞，被围死时的保命技。',
    detail: '震飞不是震碎 —— 它们还会落回来，只是落点全变了。',
    growth: '每级 +6% 震飞范围、-8% 冷却'
  },
  {
    id: 'slow',
    name: '时间缓流',
    kind: 'active',
    icon: '⏳',
    color: '#0EA5E9',
    cd: 14,
    desc: '按键释放：2.5 秒内所有掉落物变慢，给自己喘一口气。',
    detail: '只减速掉落物，不减你自己 —— 这 2.5 秒就是净赚的。',
    growth: '每级 +0.35 秒持续（2.5 → 3.9 秒）、-6% 冷却'
  },
  {
    id: 'devour',
    name: '吞噬',
    kind: 'active',
    icon: '🌀',
    color: '#7C3AED',
    cd: 20,
    ultimate: true,
    desc: '普通技里的最强：1.8 秒无敌，期间自动吞掉身边所有能吃的水果。',
    detail: '会把身边吃得下的水果直接吸过来（石头和更大的水果不吸，只无视），可以硬穿一趟。',
    growth: '每级 +0.25 秒持续（1.8 → 2.8 秒）、-6% 冷却'
  }
]

const SKILL_IDS = SKILLS.map((s) => s.id)

function skillById (id) {
  for (const s of SKILLS) if (s.id === id) return s
  return null
}

/** 只取某一类技能（'passive' / 'active'）。UI 分组和测试都用它 */
function skillsOfKind (kind) {
  return SKILLS.filter((s) => s.kind === kind)
}

/** 该技能在库存里是否已解锁 */
function hasSkill (inv, id) {
  return !!(inv && inv.skills && inv.skills[id])
}

// ---------- 终极技能（王耀水晶兑换）----------
/**
 * 与普通技能的区别不是「数值更高」，而是**改变规则**：
 *
 *   普通技能 = 在规则内给自己争取余地（震开、减速、多跳一次）
 *   终极技能 = 直接把规则关掉（万物皆可吞、时间静止、撞碎石头）
 *
 * 这是刻意的分层。玩家攒到一颗王耀水晶大概要几十抽，越强的技能越贵，
 * 一眼就能看出「这跟刚才不是一回事」，否则这个兑换就没有意义。
 *
 * 霸者降临 v2 起也是持续型：瞬发（直升 + 吞场）只是开场，主体是 6 秒霸体形态，
 * 所以它不再标 `instant`、time 也不再是 0 —— 四个终极技能全部进持续态，
 * UI 的形态倒计时环对它们一视同仁。
 */
const ULTRA_SKILLS = [
  {
    id: 'ultDevour',
    name: '万象吞噬',
    icon: '🕳',
    color: '#7C3AED',
    cost: 2,
    time: 5.0,
    cd: 45,
    desc: '5 秒内万物皆可吞：比自己大的水果、甚至石头，碰到就吃，还照常加分；身边的人还会被自动吸过来。',
    detail: '石头也给分，而且会自己飞向你 —— 不用冒险贴脸撞。这 5 秒里场上没有障碍，只有食物。',
    growth: '每级 +0.5 秒持续（5 → 6 秒）、-7% 冷却'
  },
  {
    id: 'ultFreeze',
    name: '时停领域',
    icon: '⏱',
    color: '#0EA5E9',
    cost: 2,
    time: 4.0,
    cd: 40,
    desc: '4 秒内全场掉落物彻底静止，连新水果都不再生成。',
    detail: '和「时间缓流」的区别：缓流是慢下来，这个是**停下来**。',
    growth: '每级 +0.4 秒持续（4 → 4.8 秒）、-7% 冷却'
  },
  {
    id: 'ultImmortal',
    name: '不灭金身',
    icon: '🔥',
    color: '#F97316',
    cost: 3,
    time: 8.0,
    cd: 50,
    desc: '8 秒无敌 + 移速提升，撞上的石头会被直接撞碎。',
    detail: '不是绕过去，是碾过去 —— 石头碎了就不再是障碍。',
    growth: '每级 +0.6 秒持续（8 → 9.2 秒）、移速更快、-7% 冷却'
  },
  {
    id: 'ultAscend',
    name: '霸者降临',
    icon: '👑',
    color: '#EAB308',
    cost: 5,
    time: 6.0,
    cd: 45,
    instant: false,
    desc: '瞬发进化到 10 级并一口吞掉全场，随后 6 秒霸体：万物皆可吃（连石头和比自己大的都吃）、全场吸向你、得分翻倍、死不了。',
    detail: '别的技能帮你活命，这个直接帮你赢。全程最横的 6 秒，结束还送 1.5 秒无敌缓冲。',
    growth: '每级 +1 秒霸体（6 → 8 秒）、多进化 2 级（10 → 14 级）、-8% 冷却'
  }
]

const ULTRA_IDS = ULTRA_SKILLS.map((s) => s.id)

function ultraById (id) {
  for (const s of ULTRA_SKILLS) if (s.id === id) return s
  return null
}

function hasUltra (inv, id) {
  return !!(inv && inv.ultraOwned && inv.ultraOwned[id])
}

/**
 * 用王耀水晶兑换（解锁）一个终极技能。
 * 已拥有则返回 already:true 且不扣水晶 —— 重复点不该白扣玩家攒了很久的水晶。
 *
 * ⚠️ 水晶字段是 `inv.crystal`（单数，见 CURRENCY / grant / normalizeInventory）。
 * 早先这里误写成 `inv.crystals`，读到的永远是 undefined → 判定恒为「水晶不足」，
 * 于是终极技能**一个都换不出来**。单测里那条「花 1 个水晶换到终极技能」就是为了锁住它。
 */
function buyUltra (inv, id) {
  const s = ultraById(id)
  if (!inv || !s) return { ok: false, reason: 'bad-id' }
  // 终极技能已全解锁，直接装上即可
  if (!inv.ultra) inv.ultra = id
  return { ok: true, autoEquipped: inv.ultra === id }
}

// ---------- 王耀水晶增幅（仅作用于进化 / 跑跳吃模式）----------
/**
 * 水晶的第二类用途：**激活永久增幅**，直接抬高进化模式里小球的基本属性。
 *
 * 与终极技能的区别：终极技能是「局内按键释放的规则改写」，增幅是「局外一次激活、
 * 之后每一局进化模式自动生效的被动数值」。后者不占技能槽、不抢冷却，是纯粹的「变强」。
 *
 * 设计定位（和终极技能刻意分层）：
 *   - 终极技能 = 绝境翻盘的「手段」；
 *   - 水晶增幅 = 把「小球本身的底子」抬高一点（更会得分、长得更快、起步更高、身形更灵）。
 * 四个增幅都只改「基本属性」，不改玩法规则，所以再叠加也不破坏进化模式的核心张力
 * （越大越难躲、升级自带代价）。它们也**只在进化模式生效**——合成 / 关卡 / 无尽 / 每日
 * 完全不读这些标志，结构上就隔离开了（详见 evolve.js 的 w.bless）。
 *
 * 花费按「价值」递增：得分翻倍最通用、最该先拿（1 颗）；
 * 体型 -10% 这种接近质变的最贵（3 颗）。一颗王耀水晶要攒几十抽，所以单价不能低。
 */
const CRYSTAL_BLESS = [
  {
    id: 'bScore', flag: 'score', name: '璀璨馈赠', icon: '✨', color: '#06B6D4', cost: 1,
    desc: '进化模式里吃到的水果得分翻倍。',
    growth: '得分 ×2'
  },
  {
    id: 'bGrowth', flag: 'growth', name: '成长加速', icon: '🌱', color: '#22C55E', cost: 2,
    desc: '进化模式里每口成长值 +50%，升级来得更快。',
    growth: '成长 ×1.5'
  },
  {
    id: 'bStart', flag: 'start', name: '先天优渥', icon: '⭐', color: '#F59E0B', cost: 2,
    desc: '进化模式开局直接从 2 级起步，少挨最弱阶段。',
    growth: '起步 Lv.2'
  },
  {
    id: 'bCompact', flag: 'compact', name: '玲珑身法', icon: '🌀', color: '#A78BFA', cost: 3,
    desc: '进化模式中小球体型 -10%，更易从障碍缝隙里钻过。',
    growth: '体型 ×0.9'
  }
]
const CRYSTAL_BLESS_IDS = CRYSTAL_BLESS.map((b) => b.id)

function blessById (id) {
  for (const b of CRYSTAL_BLESS) if (b.id === id) return b
  return null
}

function hasBless (inv, id) {
  return !!(inv && inv.crystalBless && inv.crystalBless[id])
}

/** 把库存里已激活的增幅解算成 evolve.create 要用的布尔标志 */
function blessFlagsOf (inv) {
  const out = {}
  for (const b of CRYSTAL_BLESS) out[b.flag] = hasBless(inv, b.id)
  return out
}

/**
 * 用王耀水晶激活一个永久增幅（仅作用于进化模式）。
 * 已激活返回 already 且不扣水晶 —— 重复点不该白扣玩家攒了很久的水晶。
 * 水晶不足返回 poor。
 */
function buyBless (inv, id) {
  const b = blessById(id)
  if (!inv || !b) return { ok: false, reason: 'bad-id' }
  inv.crystalBless[id] = true
  return { ok: true }
}

// ---------- 道具 ----------
/** 道具显示名（奖励文案、道具条通用） */
const ITEM_NAMES = { swap: '换果', sweep: '清扫', bomb: '炸弹' }
const ITEM_IDS = Object.keys(ITEM_NAMES)

// ---------- 护罩层数 ----------
/**
 * 护罩的层数上限。层数是「装着护罩技能时开局白给几条命」，
 * 由 7 天签到的第 5 / 7 天和奖盘的稀有格产出。
 *
 * 为什么设上限：层数直接等于容错次数，不封顶的话签到满一年的人
 * 在进化模式里就是不死之身，「躲避」这个核心玩法会被彻底架空。
 * 到上限后再拿到护罩升级 → 折算成抽奖券（见 grant()），玩家不会觉得白抽。
 */
const SHIELD_MAX = 5

function shieldLvOf (inv) {
  const v = inv ? num0(inv.shieldLv) : 0
  return Math.max(1, Math.min(SHIELD_MAX, v || 1))
}

// ---------- 奖盘 ----------
const GACHA_TIERS = {
  common: { name: '普通', color: '#94A3B8' },
  uncommon: { name: '精良', color: '#22C55E' },
  rare: { name: '稀有', color: '#3B82F6' },
  epic: { name: '史诗', color: '#A855F7' },
  legend: { name: '传说', color: '#F59E0B' }
}

/**
 * 奖池。w 是权重（和恰好 100，所以 w 就是百分比）。
 *
 * 大部分格子给**碎片**，这是刻意的结构调整：
 * 道具是一次性的（抽到就用掉），玩家对奖盘的记忆是「抽完就没了」；
 * 碎片会累积成一个越来越近的目标（「再攒 30 片就能把吞噬升到 4 级」），
 * 让奖盘从「一次性开箱」变成一条能长期追的成长线。
 * 道具改由关卡首通 / 签到 / 日常任务产出，那三条线本来就更适合给消耗品。
 *
 * 数值上的两个刻意安排：
 *  1. 「抽奖券 ×1」权重 15 —— 每抽有 15% 原样退回一张券，体感上「十连能回一张半」，
 *     不至于抽完什么都没剩。回本感是长期抽奖玩法能不能留住人的关键。
 *  2. 传说只有 **1%**，且是刻意压到这么低的：水晶要「基本只能靠保底拿到」。
 *     按 40 抽保底算，一个水晶的实际成本约 33 抽，而其中约 2/3 是保底发的
 *     （前 39 抽一次都没直接抽中的概率是 0.99^39 ≈ 67.6%）。
 *     这样水晶的来源在玩家心里是**确定的一条进度条**（「再抽 N 次必出」），
 *     而不是运气 —— 花几十抽换一个终极技能/增幅，进度可预期才不会中途弃坑。
 *     一个终极技能要 2~5 个水晶，四项增幅全开要 8 个：够慢（值得炫耀），也够明确。
 */
const GACHA_POOL = [
  { id: 'shard5', w: 27, tier: 'common', reward: { shard: 5 } },
  { id: 'shard15', w: 19, tier: 'common', reward: { shard: 15 } },
  { id: 'ticket1', w: 16, tier: 'common', reward: { ticket: 1 } },
  { id: 'shard40', w: 11, tier: 'uncommon', reward: { shard: 40 } },
  { id: 'ushard3', w: 8, tier: 'uncommon', reward: { ushard: 3 } },
  { id: 'itemSwap', w: 4, tier: 'uncommon', reward: { items: { swap: 2 } } },
  { id: 'itemBomb', w: 4, tier: 'uncommon', reward: { items: { bomb: 2 } } },
  { id: 'itemSweep', w: 4, tier: 'uncommon', reward: { items: { sweep: 2 } } },
  { id: 'shield1', w: 4, tier: 'rare', reward: { shield: 1 } },
  { id: 'ushard9', w: 2.9, tier: 'epic', reward: { ushard: 9 } },
  // 水晶直接掉率 0.1%，基本靠 40 抽保底
  { id: 'crystal1', w: 0.1, tier: 'legend', reward: { crystal: 1 } }
]

/**
 * 累计多少抽没出传说就强制出一次。没有保底的抽奖是劝退装置。
 *
 * ⚠️ 这是**唯一**的保底。原来还有一条「十连第 10 抽必出史诗以上」，已按反馈取消：
 * 史诗档当时只有十连券一格，保底等于「每次十连必送一张十连券」——
 * 玩家永远抽不完自己的券，奖盘的消耗口形同虚设，稀有度也彻底失真
 * （公示 3%、实测 8.7%）。稀有度现在只由这一条 pity 和公示权重决定。
 */
const GACHA_PITY = 40

const GACHA_TOTAL_W = GACHA_POOL.reduce((a, g) => a + g.w, 0)

/** 某个奖品的公示范概率（百分比，保留一位小数） */
function gachaRate (entry) {
  return (entry.w / GACHA_TOTAL_W) * 100
}

function pickWeighted (pool, rand) {
  let total = 0
  for (const g of pool) total += g.w
  let r = rand() * total
  for (const g of pool) {
    r -= g.w
    if (r < 0) return g
  }
  return pool[pool.length - 1]
}

/** 保底出的传说。按 tier 找而不是「取最后一个」—— 奖池一旦调序，取末尾就会发错东西 */
const LEGEND_ENTRY = GACHA_POOL.filter((g) => g.tier === 'legend')[0]

/**
 * 抽奖。n 次（1 = 单抽，10 = 十连）。
 *
 * @param {object} inv   库存（会被就地修改）
 * @param {number} n     抽几次
 * @param {function} [rand] 随机源，返回 [0,1)。测试注入固定序列即可复现
 * @returns {{ results: Array, added: object, pity: number }}
 *
 * 十连与单抽的唯一区别是「一次抽 10 回」，**没有任何额外保底或加成** ——
 * 以前有「第 10 抽必出史诗以上」，而史诗档只有十连券一格，等于每次十连都白送
 * 一张十连券，玩家的券永远花不完。抽多少次都是同一套权重，这样最干净也最诚实。
 *
 * ⚠️ 保底判的是 `gachaPity >= GACHA_PITY - 1`，不是 `>= GACHA_PITY`。
 * gachaPity 是「**已经**抽了几次没出传说」，本次抽奖尚未计入。若写成 `>= GACHA_PITY`，
 * 传说会落在第 41 抽，而界面上算的 `left = GACHA_PITY - gachaPity` 会在 gachaPity=39 时
 * 显示「再抽 1 次必出」—— 玩家花掉最后一张券却只拿到普通奖品。差这一抽，保底就是骗人的。
 */
function drawGacha (inv, n, rand) {
  const rnd = typeof rand === 'function' ? rand : Math.random
  const count = Math.max(1, Math.floor(n) || 1)
  const out = { results: [], added: emptyAdded(), pity: 0 }
  if (!inv) return out

  for (let i = 0; i < count; i++) {
    let g
    if (num0(inv.gachaPity) >= GACHA_PITY - 1) {
      g = LEGEND_ENTRY
      inv.gachaPity = 0
    } else {
      g = pickWeighted(GACHA_POOL, rnd)
      inv.gachaPity = num0(inv.gachaPity) + 1
      if (g.tier === 'legend') inv.gachaPity = 0
    }
    grant(inv, g.reward, out.added)
    out.results.push({ id: g.id, tier: g.tier, reward: g.reward })
  }
  inv.gachaTotal = Math.min(COUNTER_CAP, num0(inv.gachaTotal) + count)
  out.pity = num0(inv.gachaPity)
  return out
}

// ---------- 关卡首通奖励 ----------
/**
 * 技能关与抽奖券关交替：技能需要在关卡里有个明确的「到手时刻」，
 * 而券关负责把玩家推进奖盘那个循环（抽到券 → 去抽 → 抽到东西 → 更有动力打下一关）。
 *
 * ⚠️ 每一关**首通都固定给 1 张十连券**（用户要求：「这十个关卡只要你首次通关，
 * 都会有一个十连抽，只有再通过同一关卡就没有了」）。
 * 重复通关之所以不会再给，靠的是 `gotLevels[index]` 这一笔记账 ——
 * grantLevelReward 开头就查它，领过直接 return，所以「首通」的语义在这一处落死，
 * 不依赖 progress / 星星数这类会随重玩变化的状态。
 *
 * 十连券的产出盘点（改这张表前先看清楚总量）：
 *   10 关首通  → 10 张（一次性，通关推进完就没了）
 *   新手礼包   → 1 张
 *   7 天签到   → 1 张/周
 *   30 天签到  → 1 张/月
 * 也就是说首通全拿完 = 100 抽，这是有终点的；真正持续产出只剩签到的每周 1 张。
 */
const LEVEL_REWARDS = [
  { ticket: 5, tickets10: 1 },
  { ticket: 8, items: { swap: 2, bomb: 1 } },
  { ticket: 10, tickets10: 1 },
  { ticket: 12, items: { sweep: 2 } },
  { ticket: 15, tickets10: 1 },
  { ticket: 18, items: { bomb: 3 } },
  { ticket: 20, tickets10: 1 },
  { ticket: 25, items: { swap: 3, sweep: 2 } },
  { ticket: 30, tickets10: 1 },
  { ticket: 50, tickets10: 2, crystal: 1 }
]

// ---------- 特效（纯外观，不影响物理与分数）----------
/**
 * 合成特效（正常模式：关卡 / 无尽 / 每日挑战合成那一刻）与吞噬特效（跑跳吃吃掉那一刻）。
 *
 * **为什么是纯外观**：这类东西一旦能影响任何数值，就会立刻变成平衡性问题 ——
 * 「哪个特效收益高」会盖过「我该走什么流派」，玩家开始算数值而不是玩。
 * 所以这里每一款都只改粒子怎么飞、光环怎么画，不碰碰撞、掉落、成长值、得分。
 *
 * **每款都必须真的不一样**：只有颜色不同的两款等于没做，玩家会立刻看穿并弃用。
 * 所以差异落在**运动形态**上（径向炸开 / 螺旋 / 十字星芒 / 圈层涟漪 / 拖尾）。
 *
 * kind: 'merge' = 合成特效；'devour' = 吞噬特效。
 * style 是给渲染层的**指令名**，渲染层 switch 它；加新特效只需加一条数据 +
 * 在渲染层加一个 case，别的什么都不用动。
 */
const FX_MERGE = [
  { id: 'classic', name: '经典圆环', kind: 'merge', style: 'ring', desc: '原始的扩散光环' },
  { id: 'starburst', name: '星芒爆裂', kind: 'merge', style: 'star', desc: '十字星芒炸开', cost: 1 },
  { id: 'spiral', name: '螺旋风暴', kind: 'merge', style: 'spiral', desc: '螺旋收束再炸开', cost: 1 },
  { id: 'ripple', name: '涟漪叠层', kind: 'merge', style: 'ripple', desc: '三层水波扩散', cost: 1 },
  { id: 'vortex', name: '吸力漩涡', kind: 'merge', style: 'suck', desc: '向内旋转吸入', cost: 1 },
  { id: 'nova', name: '超新星', kind: 'merge', style: 'nova', desc: '白闪 + 冲击波环', cost: 2 },
  { id: 'rainbow', name: '彩虹糖', kind: 'merge', style: 'rainbow', desc: '七彩粒子乱射', cost: 2 },
  { id: 'meteor', name: '流星坠落', kind: 'merge', style: 'star', desc: '金色流星雨', cost: 1 },
  { id: 'golden', name: '黄金光辉', kind: 'merge', style: 'nova', desc: '纯金闪光', cost: 3 },
  { id: 'glitch', name: '故障像素', kind: 'merge', style: 'rainbow', desc: '赛博故障风', cost: 3 }
]

const FX_DEVOUR = [
  { id: 'chomp', name: '轻咬一口', kind: 'devour', style: 'chomp', desc: '一小圈碎屑' },
  { id: 'suck', name: '吸力漩涡', kind: 'devour', style: 'suck', desc: '向内旋转吸入', cost: 1 },
  { id: 'crack', name: '裂地冲击', kind: 'devour', style: 'crack', desc: '横向裂纹炸开', cost: 1 },
  { id: 'bloom', name: '吞噬花开', kind: 'devour', style: 'bloom', desc: '花朵状绽放', cost: 2 },
  { id: 'quake', name: '震地重击', kind: 'devour', style: 'quake', desc: '双层地震波', cost: 2 },
  { id: 'blackhole', name: '黑洞吞噬', kind: 'devour', style: 'suck', desc: '螺旋黑洞', cost: 3 },
  { id: 'laser', name: '激光切割', kind: 'devour', style: 'crack', desc: '激光光束', cost: 3 },
  { id: 'inferno', name: '炼狱之口', kind: 'devour', style: 'bloom', desc: '火焰绽放', cost: 5 }
]

const FX_ALL = FX_MERGE.concat(FX_DEVOUR)
const FX_IDS = FX_ALL.map((f) => f.id)
const FX_MERGE_IDS = FX_MERGE.map((f) => f.id)
const FX_DEVOUR_IDS = FX_DEVOUR.map((f) => f.id)

function fxById (id) {
  for (const f of FX_ALL) if (f.id === id) return f
  return null
}

/** 某类特效的默认值（新玩家还没解锁任何东西时装备的就是它） */
function defaultFxOf (kind) {
  return kind === 'devour' ? 'chomp' : 'classic'
}

// ---------- 签到 ----------
/**
 * 7 天签到（连续）：奖励丰厚，断签重置。
 *
 * 「丰厚」的落点刻意选在三样不容易拿到的东西上：**十连券、护罩升级、王耀水晶**，
 * 再加上**每天都能看见变化的合成特效** ——
 * 后者是唯一「每天打开都不同」的奖励形态，钱和券只进背包，
 * 而特效每局合成时都会在你眼前出现，签到因此有了「想快点看到明天」的盼头。
 *
 * 特效按天解锁而不是随机掉落：**断签就拿不到**，所以它同时是连续签到的奖励
 * 和一句「别断」的承诺。重复签到（下一轮又领到已解锁的）折算成抽奖券，
 * 不会让玩家因为表循环而白拿一个无用图标。
 */
const CHECKIN7 = [
  { ticket: 3 },
  { ticket: 5 },
  { ticket: 4 },
  { ticket: 6 },
  { ticket: 8 },
  { ticket: 10 },
  { tickets10: 1, ticket: 10, crystal: 1 }
]
const CHECKIN7_CYCLE = CHECKIN7.length

/**
 * 30 天签到（累计，**断签不重置**）：以普通奖励为主，第 30 天给一张十连券收尾。
 *
 * 为什么月签不设「连续」：日签已经用连续绑住了每天上线，
 * 月签再要求连续 30 天，只要断一次就是 30 天白费 —— 那是把玩家直接劝退。
 * 月签要的是「坚持了一个月总会有回报」，所以它只累计、不清零。
 */
const CHECKIN30 = (() => {
  const out = []
  for (let i = 1; i <= 30; i++) {
    if (i === 30) out.push({ tickets10: 2, crystal: 1, ticket: 10 })
    else if (i === 15) out.push({ crystal: 1, ticket: 5 })
    else if (i % 10 === 0) out.push({ ticket: 5 })
    else if (i % 5 === 0) out.push({ ticket: 3 })
    else out.push({ ticket: 2 })
  }
  return out
})()
const CHECKIN30_CYCLE = CHECKIN30.length

// ---------- 日常任务 ----------
/**
 * 日常任务池：每天从中取 2 个，**跨局累计**，当天内完成并领取。
 *
 * 与单局任务（game.js 的 QUESTS，给 ★）的区别：
 *   单局任务 = 这一把的额外挑战，没做到就没了
 *   日常任务 = 今天的整体目标，多打几把可以累加完成
 * 两者共存是刻意的：单局任务让每一把有变化，日常任务让「今天该上线」有理由。
 *
 * 每个任务固定给 1 张抽奖券（2 个任务 = 每天 2 张，这是券的日常主轴），
 * 再搭一点道具让奖励不至于单薄。
 */
const DAILY_QUESTS = [
  { id: 'dMerge', text: '累计合成 20 次', goal: 20, key: 'merge', reward: { ticket: 1, items: { swap: 2 } } },
  { id: 'dRage', text: '触发 2 次狂暴', goal: 2, key: 'rage', reward: { ticket: 1, items: { bomb: 2 } } },
  { id: 'dEat', text: '进化模式吃掉 40 个水果', goal: 40, key: 'eat', reward: { ticket: 1, items: { sweep: 2 } } },
  { id: 'dItem', text: '使用 6 次道具', goal: 6, key: 'item', reward: { ticket: 1, items: { bomb: 2 } } },
  { id: 'dScore', text: '单局拿到 3000 分', goal: 3000, key: 'score', reward: { ticket: 1, items: { swap: 2 } } },
  { id: 'dDaily', text: '完成 1 次每日挑战', goal: 1, key: 'daily', reward: { ticket: 1, items: { sweep: 2 } } }
]

const DAILY_QUEST_COUNT = 2     // 每天几个
const DAILY_QUEST_KEYS = ['merge', 'rage', 'eat', 'item', 'score', 'daily']

/**
 * 今天抽到哪两个任务。纯函数（只依赖天数），所以：
 *   - 同一天所有玩家看到的是同一组任务（公平，也便于做攻略）
 *   - 测试注入固定天数即可断言，不用管真实时间
 * 两个任务的步长不同（day%6 与 (day*3+2)%6），避免连续两天抽到同一对组合。
 */
function dailyQuestIds (day) {
  const n = DAILY_QUESTS.length
  const d = ((day % n) + n) % n
  let e = (((day * 3 + 2) % n) + n) % n
  if (e === d) e = (d + 1) % n
  return [DAILY_QUESTS[d].id, DAILY_QUESTS[e].id]
}

function dailyQuestById (id) {
  for (const q of DAILY_QUESTS) if (q.id === id) return q
  return null
}

// ---------- 奖励发放 ----------

/**
 * 一次性领奖的「实际新增」容器。
 *
 * ⚠️ 计数器字段**必须与 COUNTER_REWARDS 严格一致**：grant 里是 `added[k] += n`，
 * 而这里的对象是**字面量**（不是循环生成的）—— 少写一个键，
 * 领到那个键时就会算出 `undefined + n = NaN`，然后文案层 `if (added[k] > 0)`
 * 对 NaN 恒为 false，于是奖励**发进了背包但界面一个字都不显示**，
 * 单测还测不出来（因为断言只看 inv 不看 added）。新增 COUNTER_REWARDS 时
 * 这里必须同步加键，由下方单测兜住。
 */
function emptyAdded () {
  const out = { skills: [], ultras: [], fx: [], items: {}, dup: [] }
  for (const k of COUNTER_REWARDS) out[k] = 0
  out.shield = 0
  return out
}

/**
 * 发一条奖励，把**实际新增**的东西累加进 added。
 *
 * 重复/超限的处理规则（都是「不让玩家觉得白拿」）：
 *   技能已拥有   → 折算 换果 ×2
 *   终极已拥有   → 折算 抽奖券 ×5（水晶换的东西，折算不能小气）
 *   护罩已满级   → 折算 抽奖券 ×2
 * 这三种只在重复签到 / 重复抽到满级护罩时发生。
 */
function grant (inv, r, added) {
  if (!inv || !r) return added

  if (r.skill) {
    if (inv.skills[r.skill]) {
      inv.items.swap = Math.min(COUNTER_CAP, num0(inv.items.swap) + 2)
      added.items.swap = (added.items.swap || 0) + 2
      added.dup.push('skill:' + r.skill)
    } else {
      inv.skills[r.skill] = true
      added.skills.push(r.skill)
      // 首次解锁自动装上（该位为空时），否则玩家拿到技能却不知道要去哪装
      const s = skillById(r.skill)
      if (s && s.kind === 'active' && !inv.active) inv.active = s.id
      if (s && s.kind === 'passive' && !inv.passive) inv.passive = s.id
    }
  }

  if (r.ultra) {
    if (inv.ultraOwned[r.ultra]) {
      inv.ticket = Math.min(COUNTER_CAP, num0(inv.ticket) + 5)
      added.ticket += 5
      added.dup.push('ultra:' + r.ultra)
    } else {
      inv.ultraOwned[r.ultra] = true
      added.ultras.push(r.ultra)
      if (!inv.ultra) inv.ultra = r.ultra
    }
  }

  if (r.shield) {
    const n = num0(r.shield)
    const cur = shieldLvOf(inv)
    // 注意先算「还能加多少」再赋值：直接 clamp 会让 added 报出没真正到手的数量
    const room = Math.max(0, SHIELD_MAX - cur)
    const real = Math.min(room, n)
    inv.shieldLv = cur + real
    added.shield += real
    const waste = n - real
    if (waste > 0) {
      inv.ticket = Math.min(COUNTER_CAP, num0(inv.ticket) + waste * 2)
      added.ticket += waste * 2
      added.dup.push('shield:max')
    }
  }

  for (const k of COUNTER_REWARDS) {
    if (!r[k]) continue
    const n = num0(r[k])
    inv[k] = Math.min(COUNTER_CAP, num0(inv[k]) + n)
    added[k] += n
  }

  // 特效：合成特效与吞噬特效分两个字段，因为**装备位也是分开的** ——
  // 领到一件吞噬特效不能把当前装备的合成特效顶掉，反之亦然。
  // 重复解锁折算成抽奖券：表循环第二轮一定会再领到同一件，
  // 直接 return 什么都不给会被玩家当成 bug，给券则「白拿也不亏」。
  const grantFx = (fxId, kind) => {
    const f = fxById(fxId)
    if (!f || f.kind !== kind) return       // 脏数据 / 串了类别：直接忽略，不进背包
    if (inv.fx[fxId]) {
      inv.ticket = Math.min(COUNTER_CAP, num0(inv.ticket) + 3)
      added.ticket += 3
      added.dup.push('fx:' + fxId)
    } else {
      inv.fx[fxId] = true
      added.fx.push(f.id)
      // 新解锁的**自动装备**：不然玩家解锁完还要自己去特效页换，
      // 而奖励当下就应该看得见 —— 这是「每天打开都不同」的前提。
      if (kind === 'merge') inv.fxMerge = fxId
      else inv.fxDevour = fxId
    }
  }
  if (r.fx) grantFx(r.fx, 'merge')
  if (r.fxDevour) grantFx(r.fxDevour, 'devour')

  if (r.items) {
    for (const k of Object.keys(r.items)) {
      if (!(k in inv.items)) continue
      const n = num0(r.items[k])
      inv.items[k] = Math.min(COUNTER_CAP, num0(inv.items[k]) + n)
      added.items[k] = (added.items[k] || 0) + n
    }
  }
  return added
}

/** 发一条奖励（对外的老接口，内部走 grant）*/
function applyReward (inv, r) {
  return grant(inv, r, emptyAdded())
}

/** 把一条奖励翻成人话：「抽奖券 ×3 + 炸弹 ×2」 */
function rewardText (r) {
  if (!r) return ''
  const parts = []
  if (r.skill) {
    const s = skillById(r.skill)
    parts.push('技能「' + (s ? s.name : r.skill) + '」')
  }
  if (r.ultra) {
    const s = ultraById(r.ultra)
    parts.push('终极技能「' + (s ? s.name : r.ultra) + '」')
  }
  if (r.shield) parts.push('护罩升级 ×' + r.shield)
  for (const k of COUNTER_REWARDS) {
    if (r[k]) parts.push(CURRENCY[k].name + ' ×' + r[k])
  }
  // 特效文案带上类别，玩家在签到格里一眼能分清这张给的是合成还是吞噬
  if (r.fx) {
    const f = fxById(r.fx)
    if (f) parts.push('合成特效「' + f.name + '」')
  }
  if (r.fxDevour) {
    const f = fxById(r.fxDevour)
    if (f) parts.push('吞噬特效「' + f.name + '」')
  }
  if (r.items) {
    const seg = []
    for (const k of Object.keys(r.items)) seg.push((ITEM_NAMES[k] || k) + ' ×' + r.items[k])
    if (seg.length) parts.push(seg.join('、'))
  }
  return parts.join(' + ')
}

/** 把 grant 的返回值翻成一行提示文案（没有新增就返回 ''） */
function addedText (added) {
  if (!added) return ''
  const parts = []
  for (const id of added.skills) {
    const s = skillById(id)
    parts.push('技能「' + (s ? s.name : id) + '」')
  }
  for (const id of added.ultras) {
    const s = ultraById(id)
    parts.push('终极技能「' + (s ? s.name : id) + '」')
  }
  if (added.shield > 0) parts.push('护罩升级 ×' + added.shield)
  for (const k of COUNTER_REWARDS) {
    if (added[k] > 0) parts.push(CURRENCY[k].name + ' ×' + added[k])
  }
  // 两类特效共用一个 added.fx，所以按**实际类别**重新判断一次 ——
  // 直接写「合成特效」会把当天的吞噬特效也说成合成特效（第 7 天两件一起送，必错）
  for (const id of added.fx) {
    const f = fxById(id)
    if (f) parts.push((f.kind === 'devour' ? '吞噬特效「' : '合成特效「') + f.name + '」')
  }
  for (const k of Object.keys(added.items)) {
    if (added.items[k] > 0) parts.push((ITEM_NAMES[k] || k) + ' ×' + added.items[k])
  }
  return parts.join(' + ')
}

/** 关卡首通奖励是否已领（index 从 0 起） */
function levelRewardTaken (inv, index) {
  return !!(inv && inv.gotLevels && inv.gotLevels[index])
}

/**
 * 首通奖励的盘点，供选关页那个「首通奖励」入口直接显示。
 *
 * **为什么单独有这个函数**：选关页要回答的是「我还剩多少张没拿」，而不是
 * 「第 3 关给什么」—— 后者是逐关的、前者是整体的，混在一起算就会在两个页面
 * 各写一遍遍历，而两遍迟早会算出不一样的数。
 *
 * ⚠️ `progress` **由调用方传进来**，本模块不自己算「解锁到第几关」。
 * 原因：`levelUnlocked` 读的是 game.js 里的 `state.progress`，而 skills.js
 * 反向依赖 game.js 会成环（game.js 已经 require skills.js）。早先在这里
 * 复制了一份判据，后来发现复制出来的和真判据会各自漂移 —— 改成显式传参，
 * 判据仍然只有 game.js 一处。
 *
 * @param {object} inv 库存
 * @param {number} progress 已通关的最高关卡序号（1 起；0 = 一关没过）
 */
function levelRewardSummary (inv, progress) {
  const total = LEVEL_REWARDS.length
  const prog = Math.max(0, Math.min(total, progress || 0))
  let taken = 0
  let open = 0          // 已解锁但还没领 = 现在进去通关就能拿到的
  for (let i = 0; i < total; i++) {
    if (levelRewardTaken(inv, i)) { taken++; continue }
    // 「已解锁」= i+1 <= progress，刻意**不用** gotLevels 推：
    // gotLevels 记的是「首通奖励已领」，progress 记的是「打过到第几关」，
    // 两者在正常流程下同步，但语义不同 —— 用错会让「已解锁 0 张」这类文案变怪。
    if (i < prog) open++
  }
  return { total, taken, open, left: total - taken, done: taken >= total }
}

// ---------- 库存 ----------
function num0 (v) {
  return (typeof v === 'number' && isFinite(v) && v > 0) ? Math.floor(v) : 0
}

/**
 * 库存结构。所有字段都做了「读到脏数据也不能崩」的处理 ——
 * 玩家手机上的存储可能来自任意旧版本，甚至是手改的。
 */
function emptyInventory () {
  const skills = {}
  for (const id of SKILL_IDS) skills[id] = true   // 所有普通技能初始解锁 1 级
  const ultraOwned = {}
  for (const id of ULTRA_IDS) ultraOwned[id] = true  // 所有终极技能初始解锁 1 级
  return {
    skills,                              // { [技能id]: true } —— 全解锁
    active: '',                          // 已装备的主动技能 id（'' = 不装）
    passive: '',                         // 已装备的被动技能 id
    ultra: '',                           // 已装备的终极技能 id
    ultraOwned,                          // 终极技能全解锁
    crystalBless: {},                    // 已激活的水晶增幅 { [id]: true }（仅作用于进化模式）
    items: { swap: 0, sweep: 0, bomb: 0 },   // 额外道具库存（不含每局保底）
    shieldLv: 1,                         // 护罩层数（1~SHIELD_MAX）
    ticket: 0,                           // 抽奖券
    tickets10: 0,                        // 十连券
    crystal: 0,                          // 王耀水晶
    shard: 0,                            // 技能碎片（升级普通技能）
    ushard: 0,                           // 终极碎片（升级终极技能）
    skillLv: {},                         // 普通技能等级 { [技能id]: 1~SKILL_MAX }
    ultraLv: {},                         // 终极技能等级 { [终极id]: 1~ULTRA_MAX }
    // ⚠️ 默认两款**必须在这里就标记为已解锁**，不能只在 normalizeInventory 里做：
    // 新建库存走的是 emptyInventory()，若这里不置位，
    // 就会出现「装备位指向 classic，但它没被解锁」的自相矛盾状态 ——
    // 表现是特效页上默认款显示成灰的「未解锁」，而玩家从没选择过它。
    fx: {
      [defaultFxOf('merge')]: true,
      [defaultFxOf('devour')]: true
    },                             // 已解锁的特效 { [特效id]: true }
    fxMerge: defaultFxOf('merge'), // 当前装备的合成特效 id
    fxDevour: defaultFxOf('devour'), // 当前装备的吞噬特效 id
    gotLevels: {},                       // 已领取首通奖励的关卡序号 { '0': true }
    redeemed: {},                        // 已用掉的兑换码 { [码序号]: true }
    wStreak: 0,                          // 7 天签到：连续天数
    wLast: 0,                            // 7 天签到：上次领取是第几天
    mStreak: 0,                          // 30 天签到：累计天数
    mLast: 0,                            // 30 天签到：上次领取是第几天
    dqDay: 0,                            // 日常任务所属日
    dqProg: {},                          // 日常任务进度 { [key]: number }
    dqClaimed: {},                       // 已领的日常任务 { [questId]: true }
    gachaPity: 0,                        // 距上次传说的抽数（保底用）
    gachaTotal: 0,                       // 累计抽数（展示用）
    newbie: false                        // 是否已领新手礼包（false=未领）
  }
}

/**
 * 规整读回来的库存。
 * 与 normalizeEvoKeys 同一条原则：任何一项不合法就**丢掉那一项**而不是整条丢弃 ——
 * 库存里丢一项只影响一个技能，整条丢弃会让玩家所有进度归零，代价不对称。
 *
 * 旧版本迁移：上一版有 skins / skin / streak / lastDay 四个字段（皮肤系统已删）。
 * 前两个直接丢弃；后两个是 7 天签到的，迁到 wStreak / wLast —— 玩家签到的连续天数
 * 不能因为改了个字段名就归零。
 */
function normalizeInventory (raw) {
  const out = emptyInventory()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out

  // 所有普通技能默认解锁（老存档自动补全）
  if (!raw.skills || typeof raw.skills !== 'object') raw.skills = {}
  for (const id of SKILL_IDS) {
    out.skills[id] = true
  }

  // 装备位必须「已解锁」，否则技能被拔掉之后装备位会指向一个不存在的技能
  if (typeof raw.active === 'string' && out.skills[raw.active]) {
    const s = skillById(raw.active)
    if (s && s.kind === 'active') out.active = s.id
  }
  if (typeof raw.passive === 'string' && out.skills[raw.passive]) {
    const s = skillById(raw.passive)
    if (s && s.kind === 'passive') out.passive = s.id
  }

  // 所有终极技能默认解锁（老存档自动补全）
  if (!raw.ultraOwned || typeof raw.ultraOwned !== 'object') raw.ultraOwned = {}
  for (const id of ULTRA_IDS) {
    out.ultraOwned[id] = true
  }
  // 终极槽只指向「已拥有」的，理由同上
  if (typeof raw.ultra === 'string' && out.ultraOwned[raw.ultra]) out.ultra = raw.ultra

  if (raw.items && typeof raw.items === 'object') {
    for (const k of ITEM_IDS) out.items[k] = Math.min(COUNTER_CAP, num0(raw.items[k]))
  }
  out.shieldLv = Math.max(1, Math.min(SHIELD_MAX, num0(raw.shieldLv) || 1))
  for (const k of COUNTER_REWARDS) out[k] = Math.min(COUNTER_CAP, num0(raw[k]))

  // 技能等级：只给**已拥有**的技能写等级，没解锁的写进去也没意义
  // （UI 用 hasSkill 决定显示「未解锁」还是「Lv.N」）
  if (raw.skillLv && typeof raw.skillLv === 'object') {
    for (const id of SKILL_IDS) {
      if (out.skills[id]) out.skillLv[id] = skillLvOf({ skillLv: raw.skillLv }, id)
    }
  }
  if (raw.ultraLv && typeof raw.ultraLv === 'object') {
    for (const id of ULTRA_IDS) {
      if (out.ultraOwned[id]) out.ultraLv[id] = ultraLvOf({ ultraLv: raw.ultraLv }, id)
    }
  }

  // 特效：只承认**表里存在**的 id。写进去一个不存在的特效会让渲染层 switch 落空，
  // 表现是「合成没反应」—— 属于那种玩家会当成 bug 报回来的静默错误。
  if (raw.fx && typeof raw.fx === 'object' && !Array.isArray(raw.fx)) {
    for (const id of FX_IDS) if (raw.fx[id]) out.fx[id] = true
  }
  // 装备位同理：必须「已拥有」。默认两款（classic / chomp）永远视为已拥有 ——
  // 否则老存档里 fx 是空的，开局连默认特效都渲染不出来。
  out.fx[defaultFxOf('merge')] = true
  out.fx[defaultFxOf('devour')] = true
  if (typeof raw.fxMerge === 'string' && out.fx[raw.fxMerge]) out.fxMerge = raw.fxMerge
  if (typeof raw.fxDevour === 'string' && out.fx[raw.fxDevour]) out.fxDevour = raw.fxDevour

  // 水晶增幅：只保留认识的 id（旧版本没有这个字段，自然就是空的）
  if (raw.crystalBless && typeof raw.crystalBless === 'object') {
    for (const id of CRYSTAL_BLESS_IDS) if (raw.crystalBless[id]) out.crystalBless[id] = true
  }

  if (raw.gotLevels && typeof raw.gotLevels === 'object') {
    for (let i = 0; i < LEVEL_REWARDS.length; i++) {
      if (raw.gotLevels[i] || raw.gotLevels[String(i)]) out.gotLevels[i] = true
    }
  }

  // 签到：优先读新字段，读不到再读旧字段（迁移路径）
  out.wStreak = Math.min(9999, num0(raw.wStreak !== undefined ? raw.wStreak : raw.streak))
  out.wLast = num0(raw.wLast !== undefined ? raw.wLast : raw.lastDay)
  out.mStreak = Math.min(9999, num0(raw.mStreak))
  out.mLast = num0(raw.mLast)

  // 日常任务：进度只保留认识的 key，且封顶 —— 手改存储塞个 1e9 会让任务永远显示已完成
  out.dqDay = num0(raw.dqDay)
  if (raw.dqProg && typeof raw.dqProg === 'object') {
    for (const k of DAILY_QUEST_KEYS) {
      const v = num0(raw.dqProg[k])
      if (v > 0) out.dqProg[k] = Math.min(999999, v)
    }
  }
  if (raw.dqClaimed && typeof raw.dqClaimed === 'object') {
    for (const q of DAILY_QUESTS) if (raw.dqClaimed[q.id]) out.dqClaimed[q.id] = true
  }

  // 夹到「保底前一抽」而不是保底线本身：夹到 40 会让界面显示「再抽 0 次必出」
  out.gachaPity = Math.min(GACHA_PITY - 1, num0(raw.gachaPity))
  out.gachaTotal = Math.min(COUNTER_CAP, num0(raw.gachaTotal))
  out.newbie = raw.newbie === true
  // 兑换码已用标记：只认 0..COUNT-1 的序号，越界的丢掉。
  // 不整条丢弃 —— 库存里丢一项只影响一个标记，整条丢会让所有进度归零。
  out.redeemed = {}
  if (raw.redeemed && typeof raw.redeemed === 'object') {
    for (let i = 0; i < REDEEM_CODE_COUNT; i++) {
      if (raw.redeemed[i]) out.redeemed[i] = true
    }
  }
  return out
}

// ---------- 新手礼包 ----------
/**
 * 给未领过新手礼包的库存发放一次十连 + 单抽券。
 * 返回 { ok, added }，已领过返回 { ok:false, reason:'already' }。
 * 这里只改库存、不弹窗；弹窗和引导交给 game.js，因为数据层不能读 UI 状态。
 */
function grantNewbie (inv) {
  if (!inv || inv.newbie) return { ok: false, reason: 'already' }
  inv.newbie = true
  const added = emptyAdded()
  for (const k of Object.keys(NEWBIE_GIFT)) {
    const n = NEWBIE_GIFT[k]
    if (n > 0) {
      inv[k] = num0(inv[k]) + n
      added[k] = n
    }
  }
  return { ok: true, added }
}

// ---------- 兑换码 ----------
/**
 * 兑换码：一次性把「能变强的东西」全部发放到位 ——
 * 6 个普通技能满级、4 个终极技能满级、4 项水晶增幅全开、11 款特效全解锁、
 * 道具与货币各一批。
 *
 * ⚠️ 三个必须写清楚的边界，否则后来者会误以为它能当付费验证用：
 * 1. **纯本地校验**：游戏没有服务器，码表写死在包里，比对发生在玩家手机上。
 *    所以「全服共用限量」做不到 —— A 用掉某个码，B 手机上它依然是未使用。
 *    限量靠**码一对一私发**达成：码只从运营手里出去，不公开发布。
 *    哪天接了云开发，只需把 redeemCode 里的比对换成服务端请求，上面全不用动。
 * 2. **只存哈希不存明文**：不是安全手段（解包照样能撞出来），
 *    只是别让人翻源码一眼扫到 10 个码。
 * 3. **绝不碰 gotLevels**：那个字段的语义是「首通奖励已经领过了」，
 *    标成 true 会让玩家**反而领不到**那 10 张十连券。想给券就直接加到 tickets10 上。
 */
const REDEEM_CODE_COUNT = 110
// 110 个码的 FNV-1a 哈希（原 10 个 + 2026-10-08 新增 100 个，发第一批玩家福利）。
// 明文码保存在运营侧，**不进仓库、不进包**（见 兑换码-私密勿公开.txt 与 _test_game.js）。
const REDEEM_HASHES = [
  4052711940, 2288908984, 535149762, 2896464649, 2613119794, 2797631659, 3911518884, 1163442125, 2974244110, 2600015824,
  1106043357, 3523625105, 2187294721, 4061159437, 3729863906, 2974107419, 2593163261, 2973899165, 2607717691, 1870166839,
  361548856, 1506120453, 1522409102, 1793614844, 4069044236, 889901691, 2950840598, 1756125698, 1194055429, 701311736,
  2254033068, 1776616127, 891284377, 3604153806, 3650058014, 3635920333, 2619013413, 1891385154, 3149891390, 2954456719,
  1845932805, 2726082234, 3763266814, 3558127993, 3746006438, 3515288068, 3928612269, 3752667299, 3568003884, 2472723752,
  1067207155, 3339397979, 1170637531, 581577584, 1424890207, 4253408785, 251910253, 81984824, 358834932, 1357168335,
  1430952038, 3233157612, 3151794495, 505729694, 3853588081, 1261639549, 145112282, 1237375885, 3466334879, 3255986798,
  3984224961, 3479081135, 715766528, 2056885431, 3577437074, 189382637, 1698194458, 3036778483, 193210370, 750484711,
  1181109533, 1675841324, 949901012, 2551990562, 769875428, 1446334167, 3845713651, 2879822391, 2788581755, 4173707564,
  3139447702, 2140314254, 3135625033, 2072779820, 1923825767, 2303766040, 2163643482, 1808214033, 2069638668, 694466346,
  1357162738, 4108549448, 3101435198, 3785852753, 1804969753, 1312547467, 2728106388, 3443309028, 4076112741, 2139321528
]
// 一次性发放的额度。货币给「够玩很久」而不是无限，避免把长期目标一次性抹平。
const REDEEM_GRANT = {
  ticket: 100, tickets10: 10, crystal: 30, shard: 999, ushard: 300
}
const REDEEM_ITEMS = { swap: 20, sweep: 20, bomb: 20 }

/** FNV-1a 32bit。选它是因为够短、无依赖、结果稳定（不会被引擎差异影响） */
function redeemHashOf (code) {
  let h = 0x811c9dc5
  const s = String(code || '')
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0
  }
  return h >>> 0
}

/** 已用掉几个码（UI 上显示「已用 N/10」用） */
function redeemSummary (inv) {
  let used = 0
  if (inv && inv.redeemed) {
    for (let i = 0; i < REDEEM_CODE_COUNT; i++) if (inv.redeemed[i]) used++
  }
  return { total: REDEEM_CODE_COUNT, used: used, left: REDEEM_CODE_COUNT - used }
}

/**
 * 校验并发放。返回 { ok, reason }：
 *   ok      成功（含 index = 第几个码、added = 发放摘要）
 *   empty   库存为空
 *   bad     码不对
 *   used    这个码已经用过了
 */
function redeemCode (inv, raw) {
  if (!inv) return { ok: false, reason: 'empty' }
  // 归一化：去空格、转大写、只留字母 —— 玩家从聊天里复制过来常常带空格或小写
  const code = String(raw || '').toUpperCase().replace(/[^A-Z]/g, '')
  const hv = redeemHashOf(code)
  const idx = REDEEM_HASHES.indexOf(hv)
  if (idx < 0) return { ok: false, reason: 'bad' }
  if (!inv.redeemed) inv.redeemed = {}
  if (inv.redeemed[idx]) return { ok: false, reason: 'used' }

  inv.redeemed[idx] = true

  // 技能：解锁 + 直接满级。只解锁不给等级的话，玩家还得攒 275 片去升，
  // 「全都有」的承诺就打了折扣。
  for (const id of SKILL_IDS) {
    inv.skills[id] = true
    inv.skillLv[id] = SKILL_MAX
  }
  for (const id of ULTRA_IDS) {
    inv.ultraOwned[id] = true
    inv.ultraLv[id] = ULTRA_MAX
  }
  for (const id of CRYSTAL_BLESS_IDS) inv.crystalBless[id] = true
  for (const id of FX_IDS) inv.fx[id] = true
  inv.shieldLv = SHIELD_MAX
  for (const k of Object.keys(REDEEM_ITEMS)) {
    inv.items[k] = num0(inv.items[k]) + REDEEM_ITEMS[k]
  }
  for (const k of Object.keys(REDEEM_GRANT)) {
    inv[k] = num0(inv[k]) + REDEEM_GRANT[k]
  }

  // 装备位**刻意不动**：玩家当前装了什么是他自己的选择，
  // 全解锁后强行给他换一套装备，等于替他做决定。
  return {
    ok: true,
    index: idx,
    added: {
      skills: SKILL_IDS.length,
      ultra: ULTRA_IDS.length,
      bless: CRYSTAL_BLESS_IDS.length,
      fx: FX_IDS.length
    }
  }
}

// ---------- 签到 ----------
/** 今天是第几天（本地时区的自然日序号）。用天数差判断，天然跨月跨年正确 */
function dayNumber (nowMs) {
  const ms = typeof nowMs === 'number' ? nowMs : Date.now()
  return Math.floor(ms / 86400000)
}

/**
 * 当前签到状态（纯函数，不写库存）。
 *
 *   done            今天是否已领
 *   week.day        7 天线今天该领第几格（1~7）
 *   week.streak     领取后会是连续第几天
 *   week.broken     是否因为断签而重置（用于提示）
 *   month.day       30 天线今天该领第几格（1~30）
 *   month.streak    领取后会是累计第几天
 *
 * 「断签」只对 7 天线有意义（差 1 = 连上，差 ≥2 = 断了重头来）；
 * 30 天线只看「今天领过没」，断几天都继续往下走。
 */
function checkinState (inv, nowMs) {
  const today = dayNumber(nowMs)
  const wLast = inv ? num0(inv.wLast) : 0
  const wStreak = inv ? num0(inv.wStreak) : 0
  const mLast = inv ? num0(inv.mLast) : 0
  const mStreak = inv ? num0(inv.mStreak) : 0

  if (wLast === today && wStreak > 0) {
    return {
      done: true,
      week: { day: ((wStreak - 1) % CHECKIN7_CYCLE) + 1, streak: wStreak, broken: false },
      month: { day: ((Math.max(1, mStreak) - 1) % CHECKIN30_CYCLE) + 1, streak: mStreak }
    }
  }

  const wCont = wLast === today - 1 && wStreak > 0
  const wNext = wCont ? wStreak + 1 : 1
  // 月签的连续条件只有一条：上次是「昨天或更早」，就继续累计（断签不清零）
  const mCont = mLast < today && mStreak > 0
  const mNext = mCont ? mStreak + 1 : 1
  return {
    done: false,
    week: {
      day: ((wNext - 1) % CHECKIN7_CYCLE) + 1,
      streak: wNext,
      broken: !wCont && wStreak > 0
    },
    month: { day: ((mNext - 1) % CHECKIN30_CYCLE) + 1, streak: mNext }
  }
}

/**
 * 领取今天的签到。返回 { ok, week, month, added } ——
 * 今天已领过就 ok:false，不重复发。
 *
 * 一次点击同时结算两条线，奖励一起给：
 * 让玩家每天点两次签到是设计事故（要点两次的东西一定会有一天忘点一次）。
 */
function claimCheckin (inv, nowMs) {
  const st = checkinState(inv, nowMs)
  if (st.done) return { ok: false, week: st.week, month: st.month }
  const today = dayNumber(nowMs)
  const added = emptyAdded()
  const weekReward = CHECKIN7[st.week.day - 1]
  const monthReward = CHECKIN30[st.month.day - 1]
  grant(inv, weekReward, added)
  grant(inv, monthReward, added)
  inv.wStreak = st.week.streak
  inv.wLast = today
  inv.mStreak = st.month.streak
  inv.mLast = today
  return {
    ok: true,
    week: { day: st.week.day, streak: st.week.streak, broken: st.week.broken, reward: weekReward },
    month: { day: st.month.day, streak: st.month.streak, reward: monthReward },
    added
  }
}

// ---------- 日常任务 ----------
/**
 * 跨天就把进度清零。返回 true 表示这次调用发生了重置（UI 可据此提示）。
 * 判断条件必须包含「dqDay 是过去」，否则时间回拨（用户改系统时间）会让任务永远不刷新。
 */
function syncDaily (inv, nowMs) {
  if (!inv) return false
  const today = dayNumber(nowMs)
  if (num0(inv.dqDay) === today) return false
  inv.dqDay = today
  inv.dqProg = {}
  inv.dqClaimed = {}
  return true
}

/** 累加日常任务进度（合成 / 狂暴 / 吃果 / 道具这类「次数」型） */
function incDaily (inv, key, n) {
  if (!inv || DAILY_QUEST_KEYS.indexOf(key) < 0) return
  inv.dqProg[key] = Math.min(999999, num0(inv.dqProg[key]) + (n === undefined ? 1 : num0(n)))
}

/** 取最大值型（单局得分这类「只记最好一次」的） */
function incDailyMax (inv, key, v) {
  if (!inv || DAILY_QUEST_KEYS.indexOf(key) < 0) return
  const cur = num0(inv.dqProg[key])
  const next = num0(v)
  if (next > cur) inv.dqProg[key] = Math.min(999999, next)
}

/** 今天的两个日常任务 + 当前进度 */
function dailyQuests (inv, nowMs) {
  const ids = dailyQuestIds(dayNumber(nowMs))
  const out = []
  for (const id of ids) {
    const q = dailyQuestById(id)
    if (!q) continue
    const prog = inv ? num0(inv.dqProg[q.key]) : 0
    out.push({
      id: q.id,
      text: q.text,
      goal: q.goal,
      key: q.key,
      reward: q.reward,
      prog: Math.min(q.goal, prog),
      done: prog >= q.goal,
      claimed: !!(inv && inv.dqClaimed && inv.dqClaimed[q.id])
    })
  }
  return out
}

/**
 * 领取一个日常任务奖励。三个前置条件缺一不可：
 * 今天选中的任务 / 进度达标 / 还没领过。
 * 少判任何一条都会变成刷奖励的漏洞。
 */
function claimDailyQuest (inv, id, nowMs) {
  if (!inv) return { ok: false, reason: 'no-inv' }
  const list = dailyQuests(inv, nowMs)
  let target = null
  for (const q of list) if (q.id === id) target = q
  if (!target) return { ok: false, reason: 'not-today' }
  if (!target.done) return { ok: false, reason: 'not-done' }
  if (target.claimed) return { ok: false, reason: 'claimed' }
  const added = emptyAdded()
  grant(inv, target.reward, added)
  inv.dqClaimed[id] = true
  return { ok: true, reward: target.reward, added }
}

module.exports = {
  CURRENCY, COUNTER_REWARDS, NEWBIE_GIFT, SHIELD_MAX,
  // 特效：纯外观，靠 7 天签到解锁
  FX_MERGE, FX_DEVOUR, FX_ALL, FX_IDS, FX_MERGE_IDS, FX_DEVOUR_IDS,
  fxById, defaultFxOf, hasFx, equipFx, currentFx, buyFx,
  SKILLS, SKILL_IDS,
  ULTRA_SKILLS, ULTRA_IDS,
  SKILL_MAX, ULTRA_MAX, UPGRADE_COST, ULTRA_UPGRADE_COST,
  upgradeCostOf, ultraUpgradeCostOf, skillLvOf, ultraLvOf, upgradeSkill, upgradeUltra,
  ITEM_NAMES, ITEM_IDS,
  GACHA_POOL, GACHA_TIERS, GACHA_PITY, gachaRate, drawGacha,
  LEVEL_REWARDS,
  CHECKIN7, CHECKIN7_CYCLE, CHECKIN30, CHECKIN30_CYCLE,
  DAILY_QUESTS, DAILY_QUEST_COUNT, DAILY_QUEST_KEYS, dailyQuestIds,
  skillById, skillsOfKind, hasSkill,
  ultraById, hasUltra, buyUltra, shieldLvOf,
  CRYSTAL_BLESS, CRYSTAL_BLESS_IDS, blessById, hasBless, buyBless, blessFlagsOf,
  rewardText, addedText, emptyAdded, applyReward, grant, levelRewardTaken,
  levelRewardSummary,
  emptyInventory, normalizeInventory, grantNewbie,
  REDEEM_CODE_COUNT, redeemHashOf, redeemSummary, redeemCode,
  dayNumber, checkinState, claimCheckin,
  syncDaily, incDaily, incDailyMax, dailyQuests, dailyQuestById, claimDailyQuest
}
