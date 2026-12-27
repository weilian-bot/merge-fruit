/**
 * 让我再吃一小口 - 微信小游戏入口
 * 原生 Canvas 实现，无第三方引擎依赖
 *
 * 四种模式：
 *   关卡（10 关，达标通关） / 无尽（难度随分数上升） / 每日挑战（当日固定种子，成绩可比）
 *   / 进化（反向合成：你自己就是那颗水果，吃小的长大、碰大的即死，带跳跃）
 *
 * 机制清单：
 *   1. 合成升级（葡萄 → 巨无霸，共 16 级）
 *   2. 连击倍率：5 秒内连续合成，最高 x5
 *   3. 炸弹水果：碰到就炸掉周围一片
 *   4. 石头障碍：不能合成，只能被炸弹/清扫清除
 *   5. 危险倒计时：堆过死亡线给 3 秒自救
 *   6. 主动道具：换果 / 清扫 / 炸弹
 *   7. 局内任务：达成得星星，星星解锁永久能力
 *   8. 复活（每关限次数）+ 排行榜 + 战绩卡片
 *   9. 狂暴模式：连击打到 4 次触发，得分 x2、投放变快、炸弹变多、免投
 */

const { World } = require('./src/physics.js')
const {
  FRUITS, MAX_LEVEL, scoreOf, rollNext, specOf,
  BOMB_LEVEL, STONE_LEVEL, SCORE_SCALE
} = require('./src/fruits.js')
const { RNG } = require('./src/rng.js')
const A = require('./src/adapter.js')
const EV = require('./src/evolve.js')
const SK = require('./src/skills.js')
const EN = require('./src/energy.js')
const AU = require('./src/audio.js')
// 水果外观改成矢量形状（每种画成它本来的样子），不再往球里写名字。
const { drawFruitArt, drawFruitTile, drawNailongAvatar } = require('./src/fruitart.js')
// 方块玩法（俄罗斯方块式）的棋盘逻辑，独立成模块以便单测
const BL = require('./src/block.js')

// ---------- 常量 ----------
const DESIGN_WIDTH = 750
const WALL_PAD = 24
const DEATH_LINE = 300                // 死亡线（逻辑坐标 y）
/**
 * 渲染分辨率上限（pixelRatio 的封顶）。
 *
 * 小游戏主画布默认按**逻辑像素**创建，铺到物理屏上就是半分辨率拉伸 —— 真机发虚的根因。
 *
 * 封顶从 2 提到 3 的原因：绝大多数手机 pixelRatio 就是 3（iPhone 全系、主流安卓），
 * 封在 2 等于画布只有屏幕物理像素的 2/3，合成时再被拉大 1.5 倍 —— 就是玩家说的
 * 「稍微有点糊」。用满 pixelRatio 才是 1:1，不放大自然不糊。
 *
 * 代价是填充量最多到 2 倍档的 2.25 倍，所以配套做了两件事：
 *   1. 精灵超采样（syncSpriteScale）——精灵本身也按渲染倍率画，不然还是会糊；
 *   2. 真机自动降档（见 QUALITY_STEPS / noteFrame）：帧率撑不住就自己退回去，
 *      开发工具里不降（模拟器是软件渲染，降了只会更糊，且不代表真机）。
 */
const MAX_RENDER_DPR = 3
const DROP_Y = 200
const DROP_COOLDOWN = 420             // 投放冷却 ms
const SURVIVE_MS = 900                // 新水果免死保护时间
// 复活时清掉「死亡线下方 REVIVE_CLEAR_GAP 以内」的水果，给玩家腾出空间。
// 注意必须基于 deathLineOf()（关卡模式会下移死亡线）而不是 DEATH_LINE 常量，
// 否则后期关卡按默认线算会清错区间。
const REVIVE_CLEAR_GAP = 180

// 连击窗口：两次合成之间允许的空档。1.8s 太紧 —— 投放冷却 420ms 加上水果滚动、
// 落位的时间，正常玩很容易在第三次合成前断连，连击倍率成了摆设。
// 2.8s 后「连续合成」才真的连得起来；用户再要求放宽到 **5s**，
// 实际效果接近「一局里连击基本不断」，狂暴从此由 8 秒冷却（而非连击）来决定节奏。
// 代价是分数继续通胀，关卡/无尽目标需按 `simulate.js ... target` 重新反推。
const COMBO_WINDOW = 5.0
const COMBO_MAX_MUL = 5
const BOMB_RADIUS = 135
const BOMB_SCORE = 12        // 炸弹每个消灭的水果得分（原 8 × SCORE_SCALE 1.5）
const TOP_CLEAR_SCORE = 150  // 两颗巨无霸对撞消除的奖励（原 100 × SCORE_SCALE；合成到顶是 180，这里不能低太多，否则到顶反而亏）
const DANGER_GRACE = 3.0
const REVIVE_MOVES = 12         // 步数耗尽后复活补投的次数（下限，见 doRevive）
const SETTLE_GRACE = 2.5        // 投放次数用完后，留给最后一颗落地/连锁合成的宽限秒数

/** 复活补投次数：本关总步数的 15%，下限 REVIVE_MOVES。
 *  失败页文案与 doRevive 必须读同一个值，否则会出现「按钮写 +12、实际补 +20」的错位。 */
function reviveMovesOf () {
  return Math.max(REVIVE_MOVES, Math.round((currentCfg().moves || 0) * 0.15))
}

/**
 * 狂暴模式
 *
 * 触发：连击打到 RAGE_NEED 次（不是「倍率到 x5」，是连续合成次数）
 * 效果：得分 x2（与连击倍率相乘，理论上限 x10）、投放冷却缩短、炸弹概率大增
 *
 * 设计意图：合成类游戏前 30 秒最无聊，狂暴给玩家一个「主动去够」的高潮点。
 * 它同时是风险 —— 手速跟不上更容易堆死，所以爽感和紧张感是绑在一起的。
 * 数值由 simulate.js 批量校准，不要凭手感改。
 */
const RAGE_NEED = 4           // 触发所需连击次数（原 5：配合更长的连击窗口，
                              // 4 连已经是「一波小高潮」的量级，5 连太难够到）
const RAGE_TIME = 6           // 持续秒数
const RAGE_COOLDOWN = 8       // 结束后的冷却：没有它狂暴会变成常态（实测覆盖率 76%）
const RAGE_SCORE_MUL = 2      // 得分额外倍率
const RAGE_CD_MUL = 0.6       // 投放冷却缩短系数（越小越快）
const RAGE_BOMB_RATE = 0.22   // 狂暴期间额外炸弹概率

const ITEM_BAR_H = 150                // 底部道具条占用高度

/**
 * 关卡星级：达标 1 星，超出目标 25% 给 2 星，55% 给 3 星
 * 存在的意义是给「已经通关的关卡」一个重玩理由，否则关卡模式只是一条进度条
 */
const STAR_RATIO = [1, 1.25, 1.55]

const MODES = { LEVEL: 'level', ENDLESS: 'endless', DAILY: 'daily', EVOLVE: 'evolve', BLOCK: 'block' }

/**
 * 10 关配置
 *
 * 难度由两个杠杆控制（数值经批量模拟校准）：
 *   maxLevel —— 投放水果的最大等级。最有效的杠杆：大水果占地方，
 *               投放范围上移会显著加快堆积速度
 *   stone    —— 石头率。石头不能合成，纯占空间，逼玩家消耗道具
 * 另外逐关收紧道具与复活次数，形成资源压力
 */
// 后 6 关是「概率性通关」：目标定在中等玩家分数分布的高分位上，
// 通关率由上表 want 字段给出，数值全部由 simulate.js 的 target 模式反推校准。
// 难度主杠杆是投放等级 maxLevel（越大的水果越占地方），石头率只做辅助 ——
// 石头堆太高会让玩家更早死、反而拿不到高分，导致「最高目标」变成不可能完成的任务。
// revive/items 不参与模拟（AI 不用道具也不复活），是留给真人的容错空间。
// moves = 投放次数上限。这是「通关率」能成立的前提：
// 关卡没有时间限制、玩家只要不死就总能磨到目标，通关率必然是 100%。
// 限了步数之后 P(通关) = P(在 moves 次内达标)，才谈得上 50% / 5% 这种概率。
// want = 该关期望通关率（中等玩家策略），goal 由 simulate.js target 模式按分位数反推。
const LEVELS = [
  // 目标分数由 `node simulate.js 100 target 26 human` 按 want 反推（**不要手改数字**）。
  // 历程：狂暴/连击放宽 → 分数通胀 → 目标上调；试玩反馈太简单 → want 减半再反推一次；
  // 2026-10-02 改为「达标后继续刷星」→ 模拟器会跑完所有步数 + rage 免投 → 分数分布整体
  // 右移，必须再反推一次才能保持原通关率。当前目标由新机制反推得到。
  // ⚠️ 2026-10-03 修正：第 1/2 关的 want 原来是 0.25 / 0.18 —— 那是「全局减半」时被连减了
  // 两次的残留（第 3 关起都是 0.43/0.35/0.25…，正好是上一轮的一半）。而这两关的定位是
  // 教学关（第 2 关的 tip 自己写着「超简单关」），实测中等玩家通关率 100%。
  // want 有两个真实用途：**选关页会把它显示成「通关率」**，`simulate.js target` 也按它反推。
  // 维持旧值会导致 (a) 选关页对玩家谎报 25%、(b) 按文档跑校准会建议把第 1 关目标从 1600
  // 抬到 4150，把教学关改成硬仗。改成实测值附近。
  { goal: 1600, moves: 50, maxLevel: 2, stone: 0, top: 300, items: { swap: 3, sweep: 2, bomb: 1 }, revive: 2, want: 0.98, tip: '合成相同水果；连击 4 次触发狂暴 ×2' },
  { goal: 1800, moves: 80, maxLevel: 2, stone: 0, top: 300, items: { swap: 3, sweep: 2, bomb: 2 }, revive: 3, want: 0.95, tip: '超简单关：多练几次找手感' },
  { goal: 6050, moves: 65, maxLevel: 3, stone: 0.04, top: 310, items: { swap: 2, sweep: 1, bomb: 1 }, revive: 2, want: 0.43, tip: '石头来了：炸弹或清扫清掉' },
  { goal: 9550, moves: 75, maxLevel: 4, stone: 0.07, top: 320, items: { swap: 2, sweep: 1, bomb: 1 }, revive: 2, want: 0.35, tip: '标准难度，攒连击' },
  { goal: 12050, moves: 85, maxLevel: 5, stone: 0.10, top: 340, items: { swap: 2, sweep: 1, bomb: 1 }, revive: 1, want: 0.25, tip: '四个人里只有 1 个能过' },
  { goal: 16750, moves: 95, maxLevel: 6, stone: 0.13, top: 360, items: { swap: 2, sweep: 1, bomb: 0 }, revive: 1, want: 0.2, tip: '没有炸弹道具了' },
  { goal: 20350, moves: 105, maxLevel: 7, stone: 0.16, top: 380, items: { swap: 1, sweep: 1, bomb: 0 }, revive: 1, want: 0.15, tip: '菠萝也会直接掉下来' },
  // 最后三关仍保留 1 次复活：这三关最容易死，没复活会非常挫败。
  // 1 次复活对万分级目标杯水车薪，不会让难度变软（AI 模拟不复活，校准数据不受影响）。
  // 等接入激励视频后，这里是广告的主要展示位置。
  { goal: 25850, moves: 115, maxLevel: 8, stone: 0.18, top: 400, items: { swap: 1, sweep: 1, bomb: 0 }, revive: 1, want: 0.1, tip: '椰子登场，空间紧张' },
  { goal: 29800, moves: 125, maxLevel: 9, stone: 0.20, top: 420, items: { swap: 1, sweep: 0, bomb: 0 }, revive: 1, want: 0.05, tip: '半瓜直接砸下来，没有清扫道具' },
  { goal: 32600, moves: 135, maxLevel: 9, stone: 0.22, top: 440, items: { swap: 0, sweep: 0, bomb: 0 }, revive: 1, want: 0.03, tip: '最终关：无道具、场地最小，纯拼手' }
]

/** 每日挑战：固定配置 + 当日种子，所有玩家同一套投放序列 */
const DAILY_CFG = { goal: 0, maxLevel: 4, stone: 0.08, items: { swap: 2, sweep: 1, bomb: 1 }, revive: 1 }

/**
 * 进化模式：不用道具、不限步，难度全在 src/evolve.js 里自行演化
 * （掉落频率与威胁率随存活时间上升）。这里只提供复活次数。
 */
const EVOLVE_CFG = { goal: 0, maxLevel: 4, stone: 0, items: { swap: 0, sweep: 0, bomb: 0 }, revive: 1 }

/**
 * 无尽模式「阶段里程碑」：把纯无限的刷分切成一段段有目标的阶梯。
 *
 * 设计动机：无尽封顶在中等难度后，熟练玩家几乎不会堆死，变成没有终点的刷分，
 * 既没成就感也难上排行榜。改为按分数切成「阶」，每阶一个目标分 + 一个投放预算：
 *   - 在预算内达标 → 升阶，奖励 1 个随机道具、预算刷新（软奖励，正反馈）
 *   - 预算用光仍没达标 → 软性失败，本局结束（非堆死，友好提示，分数照常入账）
 * 这样无尽既有「阶段性目标」，又有自然的分数天花板，排行榜才有区分度。
 */
// 门槛由 `node simulate.js 60 estage 26 human` 校准：软性失败率 30/60 = 50%、
// 平均抵达 5.8 阶。连击窗口放宽 + 狂暴门槛降低后分数通胀，旧值 3400/760 下
// 软失败率只剩 15%，等于没有分数天花板，所以整体上调约 32%。
// 再叠加全局 SCORE_SCALE = 1.5（只放大数字、不改难度）得到现在这组值。
const ENDLESS_STAGE_BASE = 6750   // 第 1 阶目标分
const ENDLESS_STAGE_STEP = 1525   // 每升一阶，目标增量再 +1525（阶越高越难，但永不超额到劝退）
const ENDLESS_STAGE_DROPS = 80    // 每阶软性失败线：限 80 次投放内达到本阶目标（狂暴期不消耗）
function stageGoalOf (stage) {
  // 第 stage 阶需要累计达到的分数 = 各阶增量之和
  // 增量 = BASE + (k-1)*STEP，k 从 1 起
  let g = 0
  for (let k = 1; k <= stage; k++) g += ENDLESS_STAGE_BASE + (k - 1) * ENDLESS_STAGE_STEP
  return g
}

/**
 * 进化模式场地宽度：屏幕的 3 倍。
 * 屏幕只显示其中一屏，靠摄像机跟随玩家横向滚动，
 * 所以跑位才有意义（一屏宽的话，左右躲两下就到头了）。
 */
const EVOLVE_WORLD_W = DESIGN_WIDTH * EV.WORLD_SCALE
// 进化模式「横版视角」：
//   SPREAD —— 横向可见范围是屏幕的几倍。原来只看到 1 屏（三屏场地里的 1/3），
//             太窄太挤；1.5 表示拉远镜头、横向看到一屏半，观感接近横版跑酷。
//   BAND_H —— 视角带的高度。比屏幕宽度小，所以呈现「宽 > 高」的横版比例；
//             上方留给 HUD、下方留给虚拟按键，水果从带顶掉进来。
const EVOLVE_VIEW_SPREAD = 1.5   // 横向可见 1.5 屏（等比缩放）
// 竖向视角带的**最小**高度：原来 620 上方浪费太多，提高到 900 让画面上半部分也进入游戏视野。
// ⚠️ 它只是下限，不是固定值 —— 长屏手机（19.5:9）上 ground 更低，固定 900 会让带顶停在
// 屏幕中上部，上方空出一大块纯色，看起来就像「上半屏白屏」。真正的带顶见 EVOLVE_SKY_TOP。
const EVOLVE_BAND_H = 900
// 视角带顶部与屏幕顶的间距：贴着 HUD 下沿，再往上就是状态栏。
// 天空会从带顶一路铺到屏幕顶（同色无缝），所以这块留白只有 120 那么窄，不会再像白屏。
const EVOLVE_SKY_TOP = 120

/**
 * 进化模式「横向跑道」观感。
 *
 * 侧视跑酷的纵深全靠**视差**：每层以不同倍率跟随相机，越远动得越慢、颜色越淡。
 * 层图案不用随机数，而是由「格子编号」算出的确定值 —— 纯函数、可复现，
 * 更关键是**绝不会因为「多画一帧就多消耗一次随机数」而打乱每日挑战的投放序列**。
 *
 * 垂直可视范围是 ground-1350 ~ ground（BAND_H=900 屏像素经 vs=1/1.5 缩放），
 * 所以天空占了很大一块，靠云和远山去填，不然中间会出现一片死白。
 */
const EVO_TRACK_H = 118           // 跑道面厚度（世界单位）。地面线以下有实体才像「跑道」，否则角色像浮在纸上
const EVO_LOOKAHEAD = 0.26        // 镜头预判：按玩家速度把画面提前带出去（跑酷的「看得见前方」）
const EVO_LOOKAHEAD_MAX = 150     // 预判上限（世界单位），冲刺时不能把玩家顶到屏幕边缘
const EVO_CAM_LERP = 14           // 镜头缓动速率：即时跟随在大屏上很晕，太小又会「拖尾」
const EVO_FALL_DUST_VY = 900      // 落地竖直速度超过这个值才扬尘（小跳落地不该扬）
const EVO_DUST_MAX = 44           // 扬尘粒子上限（跑动持续扬尘，必须有上限）

/** 背景视差层，从远到近。sp 是相机倍率，top/vary 是层的基准高度与浮动范围（世界单位） */
const EVO_BACK_LAYERS = [
  { key: 'hill', sp: 0.14, tile: 980, seed: 0, body: '#EADFC6', edge: '#DFD2B6', top: 430, vary: 200 },
  { key: 'tree', sp: 0.34, tile: 640, seed: 37, body: '#DFD0AC', edge: '#CEBB93', top: 250, vary: 120 },
  { key: 'bush', sp: 0.72, tile: 420, seed: 71, body: '#D3C39A', edge: '#C4B189', top: 54, vary: 36 }
]
/** 前景草：比世界跑得还快（sp>1），画在角色之后，压出「贴地感」 */
const EVO_FORE_LAYER = { key: 'grass', sp: 1.22, tile: 520, seed: 113, body: '#C6B286' }

/**
 * 进化模式虚拟键位（可自定义）。
 *
 * 手游没有实体键盘，左下走位 / 右下跳跃是横版跑酷的通用解法，但「通用」不等于
 * 「人人顺手」——手小的够不到、习惯反过来握的会别扭、曲面屏边缘还会误触。
 * 所以四个键的位置和大小都交给玩家自己摆。
 *
 * 存储格式见 adapter.getEvoKeys：横向存绝对逻辑坐标 x，纵向存**相对地面的偏移 dy**，
 * 这样换设备（屏幕变高/变矮）键位仍然贴着跑道底部，不会飘出去。
 */
const EVO_KEY_ORDER = ['left', 'right', 'jump', 'dash', 'skill', 'ultra']
/**
 * 局内真正存在的按键。left/right 已并入摇杆，不再是独立按键。
 *
 * ⚠️ `EVO_KEY_ORDER` 仍然保留 left/right：老存档里存着这两个位置，
 * layout() 要读它们来推算摇杆中心（老玩家不用重新摆一遍），
 * 从 ORDER 里删掉会让那些布局静默失效。所以两套列表各管一件事：
 *   ORDER        —— 存储字段的完整集合（读写兼容）
 *   ACTIVE_KEYS  —— 屏幕上真的能点到的东西（绘制 / 命中判定）
 */
const EVO_ACTIVE_KEYS = ['jump', 'dash', 'skill', 'ultra']
/**
 * 每键的基准半径（默认布局下的尺寸），实际半径 = 基准 × scale。
 *
 * 六个键挤在地面线下方的横条内，横向排开是最稳的方案：另起一行会顶到系统手势区，
 * 竖排三列在小屏上也放不开。这里让终极键比普通键更大（ultra 58 vs skill 48），
 * 既符合「大技能」的观感，也保证相邻键心距 118px 时仍有 10~20px 间隙。
 * 嫌小可以在「暂停 → 调整键位」里放大（scale 上限 1.6）。
 */
const EVO_KEY_R = { left: 50, right: 50, jump: 58, dash: 50, skill: 48, ultra: 58 }
/** 编辑页的键面图标（单个字，够大才看得清；局内按键的文案仍是「↑跳」） */
const EVO_KEY_ICON = { left: '◀', right: '▶', jump: '跳', dash: '冲', skill: '技', ultra: '终' }
const EVO_KEY_SCALE_MIN = 0.7
const EVO_KEY_SCALE_MAX = 1.6
const EVO_KEY_SCALE_STEP = 0.1
const LONG_PRESS_MS = 500        // 技能页长按弹出说明的阈值（毫秒）
const LONG_PRESS_MOVE = 10       // 长按期间允许移动的最大像素，超过则取消
const EVO_KEY_PAD = 24           // 键心距屏幕边缘的最小留白
const EVO_KEY_TOP = 264          // 键心纵向上限：给标题/提示/工具按钮让位
const EVO_KEY_DEFAULT_DY = 76    // 默认「距地面 76」（六个键共用同一行）

/**
 * 「赌命」键半径。它**不进** EVO_ACTIVE_KEYS：那套是玩家可以拖拽、会写进
 * storage 的键位存档，往里插第 5 个键会让老存档的默认布局整体错位。
 * 赌命是固定的 HUD 右下角热区，独立命中、独立绘制，和键位存档完全解耦。
 */
const EVO_WAGER_R = 50

/**
 * 五种天象的整屏染色。只压在「天空 + 三层视差」上，跑道 / 水果 / 玩家
 * 在它之后画，所以文字和掉落物始终清晰 —— 变的是场景，不是可读性。
 */
const SKY_TINT = {
  lowg: 'rgba(99,102,241,0.20)',
  wind: 'rgba(14,165,233,0.17)',
  tide: 'rgba(8,145,178,0.17)',
  night: 'rgba(15,23,42,0.62)',
  gold: 'rgba(245,158,11,0.18)'
}
const SKY_TEXT = {
  lowg: '#4338CA', wind: '#0369A1', tide: '#155E75', night: '#CBD5E1', gold: '#B45309'
}

// ---------- 抽奖揭示动画 ----------
// 十连的 10 张逐个翻开的间隔（秒）。翻开节奏、关闭阈值、单张放大动画这三处
// 必须从同一个常量推导：各自写字面量的话，改了节奏就会出现「还没翻完就能关」
// 或「翻完了点半天关不掉」，而这类问题只在真机上手指点了才发现。
const GACHA_FLIP_STEP = 0.07
/** 最后一张翻开后额外留的注视时间，之后才允许点击关闭 */
const GACHA_FLIP_TAIL = 0.12
/**
 * 这一轮的结果从第几秒起可以被点掉。
 *
 * 单抽返回 0：它只有一张卡，没有「逐张翻开」的过程可看，加了延迟的话界面会在
 * t=0 就打出「点击任意处关闭」，而头 0.19 秒点下去实际是被吃掉的 ——
 * 这就是「点了没反应」的手感来源，玩家会以为卡死。
 * 十连才需要延迟：让玩家把 10 张看完，避免连点把结果整轮跳过。
 */
function gachaClosableAt (n) {
  return n <= 1 ? 0 : n * GACHA_FLIP_STEP + GACHA_FLIP_TAIL
}

/**
 * 默认横坐标。单点定义 —— layout()、恢复默认的判断、单测都读这一份，
 * 改布局时不会出现「默认位置改了、但「恢复默认」还原到旧位置」这种错位。
 *
 * 排法是「均匀一行」，相邻键心一律相距 118px，由右往左推：
 *   jump 666（最右，半径最大）／dash 548／skill 430／ultra 312／right 194／left 76
 * 校验：最右 666+58 = 724 ≤ 726（屏宽 750 − 留白 24）；最左 76−50 = 26 ≥ 24。
 *
 * 分组含义从左到右读：
 *   left/right  左下，左手拇指管走位
 *   ultra       中路偏左，终极技 —— 大键、长冷却，作为「绝境翻盘」的压箱底按钮
 *   skill       中路，主动技 —— 小键、短冷却，日常压力时随手按
 *   两键独立冷却，避免共用一口让玩家二选一
 *   dash/jump   右下，右手拇指；jump 最大且最靠边，因为用得最频繁
 *
 * ultra 键只有装备了终极技能才显示；否则局内不画，避免空占位挡点击。
 * 编辑页里仍然显示，方便玩家提前摆好位置。
 */
const EVO_KEY_DEFAULT_X = {
  left: 76,
  right: 194,
  jump: 666,
  dash: 548,
  skill: 430,
  ultra: 312
}

// ---------- 虚拟轮盘（左右移动） ----------
/**
 * 把「左 / 右」两个圆形按键换成一根虚拟摇杆。
 *
 * **为什么换**：玩家反馈「左右走路容易断触」。根因不是手抖，是几何尺寸 ——
 * left 中心 76、right 中心 194，两半径各 50，圆心距 118 而边距只剩 18px；
 * 而 touchMove 里有一条「滑到相邻键就切过去」的粘滞规则：
 *
 *     const k = evoKeyAt(x, y); if (k) rec.key = k
 *
 * 拇指按住左键时横向抖 18px 就落进右键/ultra 的圆里，rec.key 被改写，
 * refreshEvoInput 立刻把 left 置 false —— 角色走着走着就停了。
 *
 * **摇杆为什么能治**：方向不再取决于「手指有没有落在某个圆里」，而是
 * 「手指相对圆心偏了多少」。一根手指从按下到抬起，中途怎么抖都只是
 * 改变偏移量，方向不会因为「跨过了某个边界」被清零。
 * 同时它把两个键合并成一个连通热区，物理上不存在「两个键之间的缝」。
 *
 * 交互细节（都是照着手感定的，不是随手取整）：
 *  · 按下即定向：手指落点本身就带方向（点左半边 = 左），新玩家不用学「先推」；
 *  · 死区 18px：拇指自然抖动幅度约 8~12px，低于死区就保持上一次的方向，不乱跳；
 *  · 拖出底座仍有效：偏移量夹在 ±(r-knob)，手指滑到屏幕外也不会掉速；
 *  · 抓取范围比底座大 14px：按在边缘外一点也算抓住，不用瞄准。
 */
const STICK_R = 100            // 底座半径
const STICK_KNOB = 44          // 摇杆头半径
const STICK_DEAD = 18          // 水平死区（px）
const STICK_GRAB = 14          // 底座外额外的可抓取范围
const STICK_DEFAULT_X = 135    // = 原 left(76) 与 right(194) 的中点，老玩家手感不变
const STICK_DEFAULT_DY = EVO_KEY_DEFAULT_DY

/** 当前键位；null = 完全用 layout() 的默认位置 */
let evoKeys = normalizeEvoKeys(A.getEvoKeys())

/** 键名 → ui 上的按键对象（left → ui.evoLeft） */
function evoBtn (key) {
  return ui['evo' + key[0].toUpperCase() + key.slice(1)]
}

function clampNum (v, lo, hi, dft) {
  return (typeof v === 'number' && isFinite(v)) ? Math.max(lo, Math.min(hi, v)) : dft
}

/**
 * 校验并规整读回来的键位。
 * 存储是玩家可改的（甚至可能是上一个版本写的），任何一项不合法就整条丢弃 ——
 * 宁可回到默认布局，也不能让按键跑到屏幕外变成「点不到」。
 */
function normalizeEvoKeys (raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = { scale: clampNum(raw.scale, EVO_KEY_SCALE_MIN, EVO_KEY_SCALE_MAX, 1) }
  let any = false
  for (const k of EVO_KEY_ORDER) {
    const v = raw[k]
    if (!v || typeof v.x !== 'number' || typeof v.dy !== 'number' ||
        !isFinite(v.x) || !isFinite(v.dy)) { out[k] = null; continue }
    out[k] = { x: v.x, dy: v.dy }
    any = true
  }
  // 摇杆位置单独校验。老存档没有这个字段 → null，layout() 会自动
  // 用「left/right 中点」兜底，玩家不用重新摆一遍。
  const st = raw.stick
  if (st && typeof st.x === 'number' && typeof st.dy === 'number' &&
      isFinite(st.x) && isFinite(st.dy)) {
    out.stick = { x: st.x, dy: st.dy }
    any = true
  } else {
    out.stick = null
  }
  return any ? out : null
}

/** 把四个圆键 + 摇杆夹回屏幕内（拖拽时实时调用，保证任何时候都能再拖回来） */
function clampEvoButtons () {
  const s = evoKeys ? clampNum(evoKeys.scale, EVO_KEY_SCALE_MIN, EVO_KEY_SCALE_MAX, 1) : 1
  for (const k of EVO_KEY_ORDER) {
    const b = evoBtn(k)
    if (!b) continue
    b.r = EVO_KEY_R[k] * s
    b.x = Math.max(EVO_KEY_PAD + b.r, Math.min(DESIGN_WIDTH - EVO_KEY_PAD - b.r, b.x))
    // 下边界必须避开底部安全区：原来只减 EVO_KEY_PAD，玩家把跳/冲键往下拖时
    // 会压进 Home 指示条（iPhone 那条约 34pt≈68 逻辑像素），在那上面按下去
    // 系统会当成「上滑回桌面」，不是游戏输入。
    b.y = Math.max(EVO_KEY_TOP + b.r, Math.min(logicHeight - safeBottom - EVO_KEY_PAD - b.r, b.y))
  }
  clampEvoStick()
}

/**
 * 摇杆夹取。
 *
 * 额外一条约束：**底座不能压到右边的圆键**。摇杆半径 100，命中还外扩 14，
 * 一旦玩家把摇杆拖到 ultra 键上，按下时摇杆会先抢走事件（摇杆判定在前），
 * ultra 就变成「永远按不出来」。所以右边界按 ultra 的左缘再让开 8px 收。
 */
function clampEvoStick () {
  const b = ui.evoStick
  if (!b) return
  const s = evoKeys ? clampNum(evoKeys.scale, EVO_KEY_SCALE_MIN, EVO_KEY_SCALE_MAX, 1) : 1
  b.r = STICK_R * s
  b.knob = STICK_KNOB * s
  const rightLimit = (() => {
    const u = ui.evoUltra
    if (!u) return DESIGN_WIDTH - EVO_KEY_PAD
    // 只有真的会画出来（装备了终极技能）才让位；没装备时那块是空的
    if (!state.inv || !state.inv.ultra) return DESIGN_WIDTH - EVO_KEY_PAD
    return u.x - u.r - STICK_GRAB - 8
  })()
  b.x = Math.max(EVO_KEY_PAD + b.r, Math.min(rightLimit - b.r, b.x))
  b.y = Math.max(EVO_KEY_TOP + b.r, Math.min(logicHeight - safeBottom - EVO_KEY_PAD - b.r, b.y))
}

/** 是否命中摇杆抓取区（按下时用；比底座大一圈，不用瞄准） */
function stickHit (x, y) {
  const b = ui.evoStick
  if (!b) return false
  return Math.hypot(x - b.x, y - b.y) <= b.r + STICK_GRAB
}

/** 触摸点 → 相对圆心的水平偏移（夹在底座内，手指滑到屏幕外也不掉速） */
function stickDx (x) {
  const b = ui.evoStick
  if (!b) return 0
  const lim = b.r - b.knob * 0.6
  return Math.max(-lim, Math.min(lim, x - b.x))
}

/** 偏移 → 方向。死区之内返回空串 = 保持不动（防抖） */
function stickDir (dx) {
  if (dx < -STICK_DEAD) return 'left'
  if (dx > STICK_DEAD) return 'right'
  return ''
}

/** 自定义键位覆盖默认布局。放在 layout() 末尾调用 —— 默认值先铺好，再被玩家配置盖掉 */
function applyEvoKeys () {
  if (evoKeys) {
    for (const k of EVO_KEY_ORDER) {
      const b = evoBtn(k)
      const v = evoKeys[k]
      if (!b || !v) continue
      b.x = v.x
      b.y = ground + v.dy
    }
    const st = ui.evoStick
    if (st) {
      if (evoKeys.stick) {
        st.x = evoKeys.stick.x
        st.y = ground + evoKeys.stick.dy
      } else if (evoKeys.left || evoKeys.right) {
        // 老存档（只有 left/right、还没有 stick 字段）：用两键中点当摇杆中心，
        // 玩家之前把方向键摆到哪，摇杆就落在哪，不用重新调一遍。
        const l = ui.evoLeft
        const r2 = ui.evoRight
        if (l && r2) { st.x = (l.x + r2.x) / 2; st.y = (l.y + r2.y) / 2 }
      }
    }
  }
  clampEvoButtons()
}

/**
 * 把 ui 上的当前键位回写进 evoKeys 并落盘（拖拽松手 / 调大小 / 退出编辑时调用）。
 * 结果和默认布局完全一致时就**清掉存储**而不是写一份「等于默认」的记录 ——
 * 否则「恢复默认」之后再点「完成」又会把默认值写回去，用户以为没生效。
 */
function commitEvoKeys () {
  const s = evoKeys ? clampNum(evoKeys.scale, EVO_KEY_SCALE_MIN, EVO_KEY_SCALE_MAX, 1) : 1
  const out = { scale: s }
  let isDefault = s === 1
  for (const k of EVO_KEY_ORDER) {
    const b = evoBtn(k)
    out[k] = { x: Math.round(b.x), dy: Math.round(b.y - ground) }
    if (out[k].x !== EVO_KEY_DEFAULT_X[k] || out[k].dy !== EVO_KEY_DEFAULT_DY) isDefault = false
  }
  // 摇杆也参与「是不是默认布局」的判断：否则玩家把摇杆拖走后点完成，
  // 会因为圆键全在默认位置被判定成 isDefault，直接把摇杆位置丢掉。
  const sb = ui.evoStick
  if (sb) {
    out.stick = { x: Math.round(sb.x), dy: Math.round(sb.y - ground) }
    if (out.stick.x !== STICK_DEFAULT_X || out.stick.dy !== STICK_DEFAULT_DY) isDefault = false
  }
  if (isDefault) { evoKeys = null; A.saveEvoKeys(null); return }
  evoKeys = out
  A.saveEvoKeys(out)
}

/** 当前键位配置（测试用；evoKeys 是 let，直接导出快照会失真） */
function getEvoKeysState () { return evoKeys }

/**
 * 重新从存储读一次键位（测试 / 跨设备恢复用）。
 * 正常流程只在启动时读一次（模块顶部的 `let evoKeys = normalizeEvoKeys(...)`），
 * 但单测要模拟「老存档 + 新版本」时，必须有个入口把 storage 重新吃进来 ——
 * 否则只能测到写、测不到读，读坏了线上才发现的正是这类问题。
 */
function reloadEvoKeys () {
  evoKeys = normalizeEvoKeys(A.getEvoKeys())
  return evoKeys
}

/**
 * 命中哪个按键（倒序查：后画的在上层，dash 压在 jump 边上时优先抓到它）。
 *
 * @param {boolean} [includeStick] 是否把摇杆也算作一个可命中目标。
 *   只有**键位编辑页**传 true —— 那里要把摇杆当第四个可拖对象；
 *   局内绝不能返回 'stick'，否则 touchDown 会把它当成一个圆键，
 *   摇杆的「按住推方向」逻辑就永远走不到了。
 */
function evoKeyAt (x, y, includeStick) {
  // 摇杆优先：底座半径 100，必然压住旁边的圆键，不先判的话永远抓不到它
  if (includeStick && stickHit(x, y)) return 'stick'
  for (let i = EVO_ACTIVE_KEYS.length - 1; i >= 0; i--) {
    const k = EVO_ACTIVE_KEYS[i]
    // 没装备终极技能时，这个键在局内**不显示**，也就不该能点到 ——
    // 否则玩家会在屏幕上一块空区域「按到」一个看不见的键，
    // 而它还会一直吃掉这一路的点击（那块地方本来可以正常走位）。
    // 编辑态例外：键位配置页要能摆所有键的位置。
    if (k === 'ultra' && state.phase === 'playing' && !state.inv.ultra) continue
    if (hitCircle(evoBtn(k), x, y)) return k
  }
  return null
}

const canvas = A.createCanvas()
const ctx = canvas.getContext('2d')

let scale = 1
let logicHeight = 1200
let ground = 1160
let safeBottom = 0            // 全面屏底部指示条高度（逻辑单位）
let safeTop = 0               // 刘海/灵动岛遮挡的顶部高度（逻辑单位，无刘海恒为 0）

/**
 * 主菜单那条广告横条的两个参数。
 *
 * 必须声明在 measure() 之前：measure() 在模块加载期就会跑一次（还没进游戏就先
 * 排好版），那时文件后半段的 const 全在 TDZ 里，引用直接抛 ReferenceError。
 *
 * AD_FULL_H：原生模板在**整宽 720** 时的真实高度上限（720 × 0.36 ≈ 259）。
 * 这是「我们敢让广告长多高」的唯一口径 —— 带子比它矮时 adapter 会把宽度按比例
 * 收窄（见 AD_H_RATIO），带子比它高时才可能出现留白。主菜单与加载页都用它。
 * MENU_AD_H：主菜单横条的目标高度，就是整宽模板的高度。
 * MENU_LIFT：内容整体上移的上限，用来把「卡片底 → 底部按钮」这段净空撑开。
 * 取 64 是因为再大标题区就会碰到「邀请好友 / 推荐游戏」那行（长屏余量约 130）。
 */
const AD_FULL_H = 260
const MENU_AD_H = AD_FULL_H
const MENU_LIFT = 64

// ---------- 文字锐化：字号与文字坐标都对齐到物理像素网格 ----------
//
// **问题根源**：真机 canvas 宽 = windowWidth × dpr（如 375 × 2.75 → 1031），
// 于是 scale = 1031 / 750 = 1.3747 —— 一个**非整数**。这时 `ctx.font = '26px'`
// 乘上 scale 之后是 35.74 个**物理像素**，原生 Canvas 只能把字形栅格化到半像素
// 边界上 —— 结果就是**每一个字都糊**，而且真机比模拟器明显得多。
//
// **为什么以前没修**：浏览器里 scale 常常正好是 1（截图看着永远清晰），
// 而矢量绘制在非整数缩放下只影响图形边缘，文字仍走矢量光栅化，所以截图对比
// 完全测不出这个问题。只有真机的原生 Canvas 才会暴露。
//
// **解法**：不去改 182 处绘制点（那样将来新增 UI 一定会漏），而是在**两个出口**
// 做物理像素吸附，一处生效、全局覆盖：
//   1. `ctx.font` 的 setter —— 字号吸附到「整数物理像素」对应的逻辑字号；
//   2. `ctx.fillText`      —— x / y 吸附到物理像素网格，让基线不落在半像素上。
//
// scale = 1（浏览器预览 / 单元测试）时两者都是**恒等映射**，零影响；
// 真机上误差 ≤ 0.5 物理像素（26px 字号约 1.3%），肉眼不可察觉。
//
// **measureText 无需额外处理**：它量的是吸附后的字号，与实际绘制完全一致，
// 所以 wrapText / 卡片自适应宽度这些排版计算不会错位。
//
// ⚠️ 拿不到原生 setter 时**保持原样、绝不硬装**：否则 font 会彻底设不进去，
// 全局 182 处文字一起消失 —— 那比糊严重得多。
/**
 * 把逻辑坐标吸附到最近的物理整数像素。
 * @param {number} v 逻辑坐标
 * @param {number} [s] 指定渲染倍率；省略时用全局 scale。**只给单测用** ——
 *   真机上永远是省略参数走全局 scale，因为 scale 会随画布尺寸/降档而变，
 *   绘制时读全局值才是对的。参数化只是为了让单测能直接验这段数学，
 *   而不必去改全局 scale（那会污染同一进程里其它 780 条用例）。
 */
function snapPx (v, s) {
  const k = s === undefined ? scale : s
  // scale 必须是正的有限值才算得准。measure() 之前 / 画布还没量到尺寸时 scale = 0，
  // 此时 Math.round(0) = 0 → snapFontPx 会返回 Infinity，字号变成 "Infinitypx"，
  // 整段文字直接消失。所以这里一旦发现 scale 不可用就**原样返回、不吸附**。
  if (!(k > 0) || !Number.isFinite(k)) return v
  return Number.isFinite(v) ? Math.round(v * k) / k : v
}

function snapFontPx (v, s) {
  const k = s === undefined ? scale : s
  if (!(k > 0) || !Number.isFinite(k)) return v
  return Math.max(1, Math.round(v * k)) / k
}

/** 沿原型链找原生 font 的 setter（浏览器 / 小游戏都有；测试桩没有 → null） */
function findNativeFontSetter (o) {
  let p = o
  while (p) {
    const d = Object.getOwnPropertyDescriptor(p, 'font')
    if (d) return typeof d.set === 'function' ? d.set : null
    p = Object.getPrototypeOf(p)
  }
  return null
}

try {
  const nativeFontSet = findNativeFontSetter(ctx)
  if (nativeFontSet) {
    let curFont = ''
    Object.defineProperty(ctx, 'font', {
      configurable: true,
      enumerable: true,
      get () { return curFont },
      set (v) {
        curFont = String(v)
        // 只替换 'NNpx' 里的数字，bold / 字号顺序 / 字体名原样保留
        nativeFontSet.call(ctx, curFont.replace(/(\d+(?:\.\d+)?)px/g,
          (m, n) => snapFontPx(parseFloat(n)) + 'px'))
      }
    })
  }

  // strokeText 当前代码里一次都没用到（0 处），所以不包 —— 少一层就少一层风险。
  // 这里只包 fillText：注意 nativeFillText 要在赋值**之前**取，否则会取到包装自己。
  const nativeFillText = typeof ctx.fillText === 'function' ? ctx.fillText : null
  if (nativeFillText) {
    ctx.fillText = function (str, x, y, maxWidth) {
      const sx = snapPx(x)
      const sy = snapPx(y)
      if (maxWidth === undefined) nativeFillText.call(ctx, str, sx, sy)
      else nativeFillText.call(ctx, str, sx, sy, maxWidth)
    }
  }
} catch (e) {
  // 装不上就装不上：宁可保持原生发糊，也不能让文字消失
}

/**
 * 右上角「··· / ⭕」胶囊在设计坐标系下的矩形（null = 当前环境没有胶囊）。
 *
 * 胶囊是**原生视图**，永远盖在 canvas 之上。任何贴顶的游戏按钮只要落进它的范围，
 * 就变成「看得见、点不到」—— 而浏览器预览根本没有胶囊，这类问题只能真机才暴露。
 * 所以布局要主动拿到它的矩形来避让，不能靠肉眼看截图。
 */
let capsule = null

/**
 * 顶部工具条的 y：有胶囊时贴着胶囊底边下方排，没有就用默认值。
 *
 * 抽成纯函数是为了能被单测直接验 —— 胶囊矩形在 Node 里造不出来（IS_WX=false），
 * 但「给了矩形就要避开」这条规则必须锁住，否则改布局时又会悄悄退回去。
 */
const TOP_BAR_DEFAULT = 64
const TOP_BAR_GAP = 12
function topBarYOf (cap) {
  // 没有胶囊（浏览器 / 老基础库）时也要避开刘海：胶囊正常情况下本就在
  // 安全区下方，所以「有胶囊」那条路径自动是对的；没胶囊才需要显式兜底。
  const fallback = Math.max(TOP_BAR_DEFAULT, safeTop + 16)
  if (!cap || !(cap.b > 0)) return fallback
  return Math.max(fallback, cap.b + TOP_BAR_GAP)
}

/**
 * 写入胶囊矩形并重排布局。
 *
 * 真机由 measure() 从 wx.getMenuButtonBoundingClientRect 读；
 * 导出是为了让单测能造一个假胶囊来验证「顶部按钮避让」这条规则 ——
 * Node 里 IS_WX=false，capsuleRect 恒返回 null，不注入就永远测不到真机形态。
 */
function setCapsule (c) {
  capsule = c
  layout()
  return capsule
}

/**
 * 强制指定底部安全区高度（null = 恢复按真机读）。
 *
 * 和 setCapsule 同一个理由：Node 里 IS_WX=false，`A.safeBottom()` 恒返回 0，
 * 于是「全面屏底部指示条会不会盖住道具条」这件事在单测和诊断脚本里**完全测不到**。
 * 真机由 measure() 从 wx.getWindowInfo().safeArea 算，这里只给测试/体检留一个注入口。
 */
let safeBottomOverride = null
function setSafeBottom (v) {
  safeBottomOverride = (v === null || v === undefined) ? null : Math.max(0, v)
  measure()
  return safeBottom
}

/**
 * 强制指定顶部安全区高度（null = 恢复按真机读）。
 *
 * 同上：Node 里 `A.safeTop()` 恒返回 0，而「刘海会不会遮住暂停按钮/分数」
 * 正是浏览器预览永远复现不了的那类问题 —— 必须能在测试与体检脚本里造出来。
 */
let safeTopOverride = null
function setSafeTop (v) {
  safeTopOverride = (v === null || v === undefined) ? null : Math.max(0, v)
  measure()
  return safeTop
}

/**
 * 待投水果的屏幕 y。
 *
 * 不能直接用 DROP_Y 常量：刘海机型上整块 HUD 都要下移 safeTop，
 * 水果悬在 HUD 正下方，它也必须跟着走，否则会压在「复活/★」那一行上。
 */
function dropYOf () { return DROP_Y + safeTop }

/**
 * HUD 最后一行（目标进度条）下沿 = 216 + safeTop。
 * 死亡线必须不低于它，否则 HUD 会把死亡线上方那片红色警示盖住。
 */
const HUD_BOTTOM = 216

/**
 * 上一次运行留下的崩溃信息（由 wx.onError 写进本机）。
 * 启动时读出来，玩家反馈时能一并复制给开发者 —— 这是唯一能拿到白屏现场的办法。
 */
let lastError = A.getLastError()
/** 收到过几次系统内存告警（诊断信息用，也能看出是不是内存瓶颈机型） */
let memoryWarned = 0

/**
 * 精灵缓存的**状态**放在这里（而不是和 fruitSprite 放一起）：
 * measure() 里要调 syncSpriteScale 清缓存，而 measure() 在模块初始化阶段就会被
 * 调用一次 —— 声明放太晚会踩 TDZ（`Cannot access 'spriteSS' before initialization`）。
 */
const FRUIT_SPRITE_MAX = 160
/**
 * 精灵总像素预算（约 32MB RGBA）。
 *
 * 条数上限管不住内存：一个巨无霸精灵在 3 倍超采样下就是 1170×1170 ≈ 5.5MB。
 * 加一条像素总额，超了就整体清空重建（重建一次的代价远小于内存告警）。
 */
const SPRITE_PIX_BUDGET = 8 * 1000 * 1000
const fruitSprites = Object.create(null)
let spritePixels = 0
/**
 * 精灵超采样倍率 = 渲染倍率的向上取整。
 *
 * **这是一个真实踩过的坑**：精灵按 1 倍逻辑像素画好之后，drawImage 又被
 * `scale`（真机 1.5~2 倍）放大，等于把一张小图拉大 → 水果边缘和名字全是糊的。
 * 原来水果是矢量画的（arc + fillText 直接吃 scale），反而清晰；
 * 改成精灵缓存提速之后，清晰度就是被这一处偷走的。
 * 现在按 SS 倍渲染，再以「逻辑尺寸」为目标绘制，相当于自带超采样，边缘重新变锐。
 *
 * 注意 ss 跟的是 **scale（= 画布宽/750）**，不是 pixelRatio：常见机型上
 * scale ≈ 1.3~1.7，所以取到 2；只有在平板这类宽屏上才会到 3。
 */
let spriteSS = 0
function syncSpriteScale () {
  const ss = Math.max(1, Math.min(3, Math.ceil(scale - 0.01)))
  if (ss === spriteSS) return
  spriteSS = ss
  clearFruitSprites()                                    // 倍率变了，旧精灵作废
}

function clearFruitSprites () {
  for (const k in fruitSprites) delete fruitSprites[k]
  spritePixels = 0
}

function measure () {
  scale = canvas.width / DESIGN_WIDTH
  logicHeight = canvas.height / scale
  syncSpriteScale()
  safeBottom = safeBottomOverride === null ? A.safeBottom(DESIGN_WIDTH) : safeBottomOverride
  safeTop = safeTopOverride === null ? A.safeTop(DESIGN_WIDTH) : safeTopOverride
  capsule = A.capsuleRect(DESIGN_WIDTH)
  // 底部留白 = 40 + 安全区 + 道具条，避免道具条被 Home 指示条盖住
  ground = logicHeight - 40 - safeBottom - ITEM_BAR_H
  layout()
}

const world = new World()

// ---------- 道具 / 任务 / 解锁 ----------
const ITEMS = [
  { key: 'swap', name: '换果', hint: '换一个', color: '#8B5CF6' },
  { key: 'sweep', name: '清扫', hint: '清障碍', color: '#0EA5E9' },
  { key: 'bomb', name: '炸弹', hint: '变炸弹', color: '#F59E0B' }
]

const QUESTS = [
  // minLevel = 该关投放上限够得着才可能出现（否则第 1 关抽到「合成西瓜」= 不可能完成）
  { id: 'melon', text: '合成出 1 个西瓜', goal: 1, minLevel: 9, cur: (s) => (s.maxLevelMade >= 10 ? 1 : 0) },
  // 门槛比 RAGE_NEED(4) 高一档：等于触发线的话，一进狂暴就自动完成，任务失去意义
  { id: 'combo', text: '打出 x5 连击', goal: 5, cur: (s) => Math.min(5, s.maxCombo) },
  { id: 'clean', text: '不用炸弹拿到 900 分', goal: 900, cur: (s) => (s.usedBombItem ? 0 : Math.min(900, s.score)) },
  { id: 'blast', text: '累计炸掉 8 个水果', goal: 8, cur: (s) => Math.min(8, s.bombKills) },
  { id: 'coco', text: '合成 2 个椰子', goal: 2, minLevel: 7, cur: (s) => Math.min(2, s.madeCount[8] || 0) },
  { id: 'rage', text: '触发 3 次狂暴', goal: 3, cur: (s) => Math.min(3, s.rageCount || 0) }
]

/**
 * 进化模式专属任务。
 * 合成类任务（西瓜/椰子/连击/炸弹/狂暴）在进化模式下**永远完不成** —— 吃水果不走
 * onMerge，也不产生炸弹和狂暴。原来进化局抽到这些任务 = 白送 0 星。
 */
const EVO_QUESTS = [
  { id: 'evoLv', text: '进化到 5 级', goal: 5, cur: (s) => Math.min(5, s.evoTopLevel || 0) },
  { id: 'evoDash', text: '冲刺 6 次', goal: 6, cur: (s) => Math.min(6, s.evoDashCount || 0) },
  { id: 'evoEat', text: '吃掉 40 个水果', goal: 40, cur: (s) => Math.min(40, s.evoEaten || 0) }
]

const UNLOCKS = [
  { stars: 3, name: '快手', desc: '投放冷却 -15%' },
  { stars: 6, name: '备用果', desc: '每局多 1 次换果' },
  { stars: 10, name: '再活一次', desc: '每局多 1 次复活' },
  { stars: 15, name: '火药桶', desc: '炸弹出现率 +3%' },
  { stars: 20, name: '狂暴大师', desc: '狂暴持续 +2 秒' }
]

/**
 * 界面按钮
 *
 * 所有按钮都在 layout() 里按「逻辑坐标」算出来，渲染和点击命中用的是同一份，
 * 不会出现「画在这里、点在那里」的错位。屏幕比例变化时只需重跑 layout()。
 */
const ui = {}
function layout () {
  const cy = logicHeight / 2
  // 四个模式卡片：竖向占位按**逻辑高**收缩。
  //
  // 手机比例（1.77~2.33）逻辑高 1331~1750，原尺寸正好；但平板/折叠屏展开
  // 逻辑高只有 937~1079 —— 4 张 104 高、间距 112 的卡片从 cy-170 铺到 cy+270，
  // 会把底部两行入口与「新手引导」条一起挤穿（实测 750×1000 上引导条直接盖住
  // 「🎁 奖励中心 / 退出游戏」）。这里按 1331 为基准等比收缩，下限 0.72。
  //
  // 用 logicHeight/1331 而不是 /1200：浏览器预览恒 1200，拿它当基准会让
  // 所有真机手机（1331+）被无声放大，改一次布局就要重新核对全部截图。
  const mk = Math.max(0.66, Math.min(1, logicHeight / 1331))
  const cardH = Math.round(104 * mk)
  const cardStep = Math.round(112 * mk)      // 卡片间距（含 8 的缝）
  // 底部两行入口**先算**：卡片区要靠它反推「下面还能让多少给广告」。
  // 贴底排布而不是固定偏移：平板（768×1024，逻辑高只有 1000）上固定偏移会把
  // 最后一行顶出屏幕，而浏览器预览恒为 1200 根本发现不了。
  // 现在多余的高度全都留在模式卡片与入口之间，小屏自动压缩这段空白。
  const botRowH = 72
  const botGap = 12
  const botY2 = logicHeight - 24 - safeBottom - botRowH
  const botY1 = botY2 - botRowH - botGap

  // ---- 主菜单整体上移，给卡片组下面腾一条原生模板横条 ----
  //
  // 主菜单原先「不放广告」：底部整排是按钮，看着没地方。实际量下来
  // 「方块模式」卡片底 → 「好友排行榜」顶在长屏有 230~310 的净空，而横条只要 200 ——
  // 放得下，但上下只剩十几像素，像被卡片和按钮夹住。这里把标题区 + 卡片组
  // 整体上移 MENU_LIFT，让横条上下都留出呼吸位（带子的居中见 adBandMenu）。
  //
  // 上移不是无条件的：内容最上端是标题右上那颗体力胶囊（cardTop - 200，
  // 见 renderMenu 里的 eBadgeY），它上面还有「邀请好友 / 推荐游戏」那一行。
  // 空间不够就按实际余量让，再不够就不动 —— 宁可少一条广告，也不能把标题顶进顶栏。
  const baseTop = cy - Math.round(276 * mk)
  const topRowBottom = topBarYOf(capsule) + 8 + 60
  const headRoom = baseTop - 200 - (topRowBottom + 12)
  const menuUp = Math.max(0, Math.min(MENU_LIFT, headRoom))
  const cardTop = baseTop - menuUp
  ui.menuUp = menuUp
  ui.menuLevel = { x: 56, y: cardTop, w: 638, h: cardH }
  ui.menuEndless = { x: 56, y: cardTop + cardStep, w: 638, h: cardH }
  ui.menuDaily = { x: 56, y: cardTop + cardStep * 2, w: 638, h: cardH }
  ui.menuEvolve = { x: 56, y: cardTop + cardStep * 3, w: 638, h: cardH }
  ui.menuBlock = { x: 56, y: cardTop + cardStep * 4, w: 638, h: cardH }
  // 标题区（标题 / 副标题 / 进度条）全部**以卡片顶为锚**，而不是以 cy 为锚：
  // 卡片组上移时标题必须同步上移，否则中缝会被拉开一道缝。三行偏移取自原布局
  // （标题 cy-390、副标题 cy-326、进度条 cy-298，卡片顶 cy-276），差分保持不变。
  ui.menuTitleY = cardTop - 114
  ui.menuSubY = cardTop - 50
  ui.menuProgY = cardTop - 22
  // 卡片下方那行玩法提示：它的下沿就是「主菜单正文底」，广告带从这里往下量。
  const hintY = Math.min(cardTop + cardStep * 4 + cardH + 30, botY1 - 14)
  ui.menuHintY = hintY
  ui.menuHintBottom = hintY + 26
  ui.menuFriend = { x: 56, y: botY1, w: 306, h: botRowH }
  ui.menuAbout = { x: 388, y: botY1, w: 306, h: botRowH }
  ui.menuRewards = { x: 56, y: botY2, w: 306, h: botRowH }
  ui.menuQuit = { x: 388, y: botY2, w: 306, h: botRowH }
  // 游戏圈推荐（官方叫「推荐到游戏中心」）：贴在原生「游戏圈」图标右侧。
  //
  // 为什么是这里：整局游戏只有主菜单每局都必看，而结算页第二行已经排满三颗 204 宽的
  // 按钮（再塞第四颗，「保存战绩图」5 个字会被压到 150 以下），通关页两行也满了。
  // 原生图标由 wx 自己画、不在这张画布上，所以位置只能按同样的规则算 ——
  // 用 topBarYOf(capsule)（胶囊底边 + 间距）而不是写死 y，否则刘海机型会压到胶囊下面。
  //
  // 没配 openlink（或基础库 < 3.7.6）时恒为 null：主菜单与未接入时**逐像素一致**。
  // 顶部这一行是两个 172 宽的槽位（左 144 / 右 328，中间留 12 的缝）：
  // 配了 openlink 时左边「推荐游戏」、右边「邀请好友」；没配时左槽空着不好看，
  // 邀请就补到左槽。**其它主菜单元素的坐标一律不受后台配置影响**，不会整页重排。
  // 单个玩家会话里 openlink 是定值，所以那颗常驻按钮不会左右跳。
  const clubY = topBarYOf(capsule)
  ui.menuRecommend = A.gameCenterSupported()
    ? { x: 144, y: clubY + 8, w: 172, h: 60 }
    : null
  ui.menuInvite = { x: ui.menuRecommend ? 328 : 144, y: clubY + 8, w: 172, h: 60 }
  // 方块模式：棋盘居中，下面一排虚拟键。
  // 格子边长按逻辑高反推 —— 扁屏（逻辑高 900）上写死 52 会把按键顶出屏幕，
  // 而浏览器预览的逻辑高恒为 1200，这类问题只能靠公式覆盖。
  const bCell = Math.max(18, Math.min(52, Math.floor((logicHeight - 400) / BL.ROWS)))
  const bW = bCell * BL.COLS
  const bH = bCell * BL.ROWS
  const bX = Math.round((DESIGN_WIDTH - bW) / 2)
  const bY = Math.max(168, Math.round((logicHeight - bH) / 2 - 44))
  ui.blockBoard = { x: bX, y: bY, w: bW, h: bH, cell: bCell }
  const keyGap = 10
  const keyW = Math.floor((DESIGN_WIDTH - 60 - keyGap * 4) / 5)
  const keyH = 84
  const keyY = Math.min(bY + bH + 24, logicHeight - 24 - safeBottom - keyH)
  // 「再吃一小口」：放在五个键下面，而不是塞进按键行 ——
  // 它是「一次性资源」（每局 3 次），和可以无限按的方向键不是同一类操作，
  // 挤在一起会让玩家以为它也能连发。高度 64 且贴底兜底，扁屏上先压缩它自己的位置。
  const biteH = 64
  const biteY = Math.min(keyY + keyH + 14, logicHeight - 20 - safeBottom - biteH)
  ui.blockBite = { x: 30, y: biteY, w: DESIGN_WIDTH - 60, h: biteH }
  ui.blockKeys = [
    { key: 'left', label: '←', x: 30, y: keyY, w: keyW, h: keyH, color: '#94A3B8', fs: 42 },
    { key: 'rotate', label: '↻', x: 30 + (keyW + keyGap), y: keyY, w: keyW, h: keyH, color: '#A78BFA', fs: 42 },
    { key: 'right', label: '→', x: 30 + (keyW + keyGap) * 2, y: keyY, w: keyW, h: keyH, color: '#94A3B8', fs: 42 },
    { key: 'down', label: '↓', x: 30 + (keyW + keyGap) * 3, y: keyY, w: keyW, h: keyH, color: '#60A5FA', fs: 42 },
    { key: 'drop', label: '直落', x: 30 + (keyW + keyGap) * 4, y: keyY, w: keyW, h: keyH, color: '#F59E0B', fs: 28 }
  ]
  ui.revive = { x: 175, y: cy + 30, w: 400, h: 96 }
  ui.quit = { x: 175, y: cy + 146, w: 400, h: 96 }
  // 结算翻倍：死亡页放在「结束本局」下方，通关页放在第二行按钮下方。
  // 两页按钮排布不一样，只能各给一个 rect；共用一个会压在「返回菜单」上。
  ui.clearAd = { x: 175, y: cy + 262, w: 400, h: 84 }
  ui.next = { x: 175, y: cy + 96, w: 400, h: 92 }
  ui.replay = { x: 60, y: cy + 204, w: 300, h: 92 }
  ui.toMenu = { x: 390, y: cy + 204, w: 300, h: 92 }
  ui.clearAdWin = { x: 175, y: cy + 312, w: 400, h: 84 }
  // 结算页：整页纵向按屏幕高度缩放（与「健康游戏忠告页」同一套思路）。
  // 固定偏移在逻辑高 900 的扁屏上会把最后一行按钮顶出屏幕 —— 而浏览器预览
  // 的逻辑高恒为 1200，这类问题只能靠「把偏移算进 ui」再用单测锁住。
  const rk = Math.max(0.72, Math.min(1, logicHeight / 1200))
  const rS = (v) => Math.round(v * rk)
  ui.result = {
    k: rk,
    title: cy - rS(250),
    score: cy - rS(160),
    sub: cy - rS(112),
    quest: cy - rS(68),
    stars: cy - rS(34),
    boardTitle: cy + rS(16),
    row0: cy + rS(62),
    step: rS(42),
    empty: cy + rS(90)
  }
  // 两行按钮：上行「再来一局 / 分享给好友」，下行「保存战绩图 / 返回菜单」。
  // 分享单独占一格：结算页是玩家最有炫耀欲的时刻，而本游戏分数只记在本机，
  // 转发出去的卡片是唯一能「给别人看」的出口。
  // 下行贴底兜底、上行再贴在下行之上 —— 两者都取 min，任何屏高都不会被顶出屏幕。
  const row2 = Math.min(cy + rS(410), logicHeight - 24 - safeBottom - 84)
  const row1 = Math.min(cy + rS(300), row2 - 92 - 12)
  ui.again = { x: 60, y: row1, w: 300, h: 92 }
  ui.share = { x: 390, y: row1, w: 300, h: 92 }
  // 第二行：能用官方推荐组件就排三颗（保存图 / 推荐 / 返回），否则保持原来两颗。
  // 不能反过来「永远三颗、不支持时画灰」—— 老基础库上玩家点了没反应，
  // 只会得出「这游戏按钮坏了」的结论，比没有这个入口更糟。
  if (A.recommendSupported()) {
    // 三颗等宽：可用宽 750-56×2 = 638 = 3×204 + 2×12，左右各留 57（视觉居中）。
    // 第一版用 198/30px，截图看「保存战绩图」几乎顶到按钮两边 —— 字够但太挤，
    // 所以加宽到 204 并把字号降到 28（每个 5 字标签两侧各留 32）。
    ui.saveCard = { x: 57, y: row2, w: 204, h: 84 }
    ui.rec = { x: 273, y: row2, w: 204, h: 84 }
    ui.backMenu = { x: 489, y: row2, w: 204, h: 84 }
  } else {
    ui.saveCard = { x: 56, y: row2, w: 300, h: 84 }
    ui.rec = null                          // 不占位；hit() 对 null 恒为 false
    ui.backMenu = { x: 394, y: row2, w: 300, h: 84 }
  }

  // 游戏中：顶部中央的暂停入口（唯一能打开退出面板的地方）
  // 暂停按钮：必须避开刘海。原来写死 y=20，在刘海机型上整块落进
  // safeArea.top（44~59pt ≈ 88~103 逻辑像素）里 —— 被灵动岛/刘海**完全盖住**，
  // 玩家既看不见也点不到「暂停」。无刘海机型 safeTop=0，位置与改动前一致。
  ui.pause = { x: DESIGN_WIDTH / 2 - 70, y: 20 + safeTop, w: 140, h: 58 }

  // 暂停面板
  // 进化模式多一个「调整键位」入口，所以按钮要重排：合成模式没有虚拟键，不显示。
  // 「退出游戏」和「意见反馈」并排挤在一行：暂停面板的纵向空间是按按钮数算死的，
  // 再叠一行就会把底部的提示推出屏幕（逻辑高 900 的紧约束下必翻车），
  // 而反馈入口又必须存在 —— 玩家碰到 bug 的当下正是他最愿意开口的时刻。
  // 2026-10-13：新增两条音量滑块（音效/音乐），整体按钮下移 ~100，给滑块腾出空间；
  // 下边界已按逻辑高 900 校验：最底一行按钮底部 cy+388、提示 cy+410、性能行 cy+444 均 < 900。
  if (state.mode === MODES.EVOLVE) {
    ui.pauseResume = { x: 175, y: cy - 60, w: 400, h: 88 }
    ui.pauseKeys = { x: 175, y: cy + 30, w: 400, h: 88 }
    ui.pauseRestart = { x: 175, y: cy + 120, w: 400, h: 88 }
    ui.pauseMenu = { x: 175, y: cy + 210, w: 400, h: 88 }
    ui.pauseQuit = { x: 175, y: cy + 300, w: 190, h: 88 }
    ui.pauseFeedback = { x: 385, y: cy + 300, w: 190, h: 88 }
  } else {
    ui.pauseResume = { x: 175, y: cy - 60, w: 400, h: 88 }
    ui.pauseKeys = null
    ui.pauseRestart = { x: 175, y: cy + 30, w: 400, h: 88 }
    ui.pauseMenu = { x: 175, y: cy + 120, w: 400, h: 88 }
    ui.pauseQuit = { x: 175, y: cy + 210, w: 190, h: 88 }
    ui.pauseFeedback = { x: 385, y: cy + 210, w: 190, h: 88 }
  }

  // 音频开关：做成「已暂停」标题**两侧**的小图标，而不是再叠一行按钮。
  // 暂停面板的纵向空间是按按钮数算死的（见上方注释），多一整行就会把底部提示
  // 顶出屏幕；标题那一行左右各有大片空白，正好放得下两个 64px 图标。
  // 位置对称：两块中心分别距屏幕中心 168，视觉上像标题的左右护法。
  ui.pauseSfx = { x: 175, y: cy - 272, w: 64, h: 64 }
  ui.pauseBgm = { x: 511, y: cy - 272, w: 64, h: 64 }
  // 音量滑块：紧挨着两个开关下方，玩家调完立刻能听到变化。
  // x = 左缘（含左侧文字），w = 整体宽（含右侧百分比），h = 命中带高度。
  // 轨道几何由 drawVolSlider / applyVolFromX 共用，改一处两处一起生效。
  ui.pauseSfxVol = { x: 110, y: cy - 150, w: 530, h: 40, key: 'sfx' }
  ui.pauseBgmVol = { x: 110, y: cy - 102, w: 530, h: 40, key: 'bgm' }

  // 键位编辑页：工具条一律贴顶，把整块跑道完整让给拖拽。
  // 「贴顶」不是写死 y=64 —— 右上角那颗胶囊是原生视图，盖在 canvas 上面，
  // 工具条最右边的「完成」按钮（x 564~694）正好压在它底下，点上没反应。
  // 所以贴的是「胶囊底边 + 间距」，没有胶囊的环境（浏览器）回退到 64。
  const topY = topBarYOf(capsule)
  ui.keySmaller = { x: 56, y: topY, w: 132, h: 72 }
  ui.keyBigger = { x: 200, y: topY, w: 132, h: 72 }
  ui.keyDefault = { x: 366, y: topY, w: 186, h: 72 }
  ui.keyDone = { x: 564, y: topY, w: 130, h: 72 }

  // 退出二次确认
  ui.quitYes = { x: 70, y: cy + 50, w: 285, h: 92 }
  ui.quitNo = { x: 395, y: cy + 50, w: 285, h: 92 }

  // 隐私协议 / 关于 / 好友榜 的按钮
  // 协议页必须同时给出「同意」和「拒绝」两条路 —— 只有一个同意按钮
  // 在《个人信息保护法》第 15 条（撤回同意）和微信的隐私规范里都是硬伤。
  ui.privacyOk = { x: 175, y: cy + 190, w: 400, h: 92 }
  ui.privacyNo = { x: 275, y: cy + 300, w: 200, h: 68 }

  // 健康游戏忠告页：和「关于页」同样的自适应思路 —— 固定像素偏移在小屏（平板 768×1024
  // 逻辑高只有 1000，而浏览器预览恒为 1200）上会把按钮顶出屏幕。
  // 按钮额外用 min(..., logicHeight - 140 - safeBottom) 兜底，保证任何高度都点得到。
  const hk = Math.max(0.74, Math.min(1, logicHeight / 1200))
  const hS = (v) => Math.round(v * hk)
  const hy = cy - hS(260)
  ui.health = {
    k: hk,
    title: hy,
    ver: hy + hS(58),
    line0: hy + hS(180),
    step: hS(62),
    age: hy + hS(470)
  }
  ui.healthOk = { x: 175, y: Math.min(hy + hS(560), logicHeight - 140 - safeBottom), w: 400, h: 92 }
  // 启动加载页：整组按逻辑高收缩后垂直居中。平板 / 折叠屏展开时逻辑高只有
  // 1000 左右，按固定偏移排会把「开始游戏」顶出屏幕（主菜单踩过同一个坑）。
  const loadK = Math.max(0.62, Math.min(1, logicHeight / 1331))
  const Ld = (v) => Math.round(v * loadK)
  const loadH = Ld(1120)
  const loadTop = Math.max(Ld(20), Math.round((logicHeight - safeBottom - loadH) / 2))
  ui.load = {
    k: loadK, top: loadTop, total: loadH,
    dragonY: loadTop + Ld(200), dragonR: Ld(140),
    nameY: loadTop + Ld(420), subY: loadTop + Ld(468),
    tipY: loadTop + Ld(520), tipH: Ld(76), tipStep: Ld(88),
    barX: 145, barW: 460, barY: loadTop + Ld(920), barH: Math.max(8, Ld(14)),
    hintY: loadTop + Ld(964)
  }
  // 加载页不再画「开始游戏」大按钮（2026-11-09）：整页都是可点区域，
  // 底部那块地留给原生模板。只留提示行，广告带就从提示行下沿算起。
  ui.loadHintBottom = ui.load.hintY + Math.max(16, Ld(18))
  ui.closePanel = { x: DESIGN_WIDTH / 2 - 150, y: logicHeight - 150 - safeBottom, w: 300, h: 84 }
  // 「更多好游戏」（开发者互推）。只有**真的配了合作方 + 当前环境能跳**时才排。
  //
  // 位置放在「返回」左侧的那块空白里（返回按钮 225~525，左边空着 225 宽），
  // 不占任何现有元素的坑 —— 没配合作方时这里恒为 null，关于页与改动前逐像素一致。
  // 也正因为如此，它不能做成主菜单的第五个入口：底部四格是贴底排布的，
  // 加一格就得重排全部按钮，为一条「可能永远不启用」的功能不值。
  ui.partnerBtn = (A.jumpSupported() && A.partners().length)
    ? { x: 40, y: ui.closePanel.y + 14, w: 172, h: 56 }
    : null
  // 互推列表页：最多 3 行（A.partners() 已截断），不做滚动 ——
  // 一个自研小游戏摆一屏「更多游戏」就是标准的「小程序盒子」，审核必查。
  ui.partnerRows = A.partners().map((p, i) => ({
    x: 56, y: cy - 150 + i * 130, w: 638, h: 112, index: i
  }))
  ui.partnersBack = { x: DESIGN_WIDTH / 2 - 150, y: logicHeight - 150 - safeBottom, w: 300, h: 84 }
  ui.friendBox = { x: 60, y: cy - 260, w: 630, h: 480 }
  // 好友榜页底部：「开启好友超越提醒」。白框底边在 cy+220，返回按钮顶部在
  // logicHeight-150-safeBottom，这块一直空着 —— 之所以放在**榜单页**而不是结算页，
  // 是因为玩家正在看榜、也正是最在意名次的时刻；而且它必须是一颗真按钮，
  // wx.requestSubscribeSystemMessage 只能在点击行为里调用。
  ui.subBtn = { x: DESIGN_WIDTH / 2 - 200, y: cy + 276, w: 400, h: 84 }

  // 新手礼包弹窗：居中大卡片 + 两个按钮（去抽奖 / 知道了）
  // 新手礼包弹窗：卡片必须**完整包住两颗按钮**。
  // 原来卡片 h=400（底边 cy+200），而「先不抽，我知道了」在 cy+198~270 ——
  // 一直画在白卡片外面，压在主菜单的模式卡片上（1200 高也一样，不是扁屏专属）。
  // 现在卡片 460 高（底边 cy+260），两颗按钮上移收进内侧。
  ui.newbieCard = { x: 75, y: cy - 200, w: 600, h: 460 }
  ui.newbieDraw = { x: 195, y: cy + 88, w: 360, h: 92 }
  ui.newbieClose = { x: 195, y: cy + 180, w: 360, h: 72 }

  // ---------- 奖励中心（奖盘 / 技能 / 签到 / 任务）----------
  // 四个页签共用一行；内容区按各自的网格排。
  //
  // 底部按钮的**定义顺序**很重要：rwBack 必须先算出来，因为签到页的领取按钮
  // 要贴在它上方（y = rwBack.y - 96），而不是钉在 cy+228 这种固定偏移上 ——
  // 固定偏移在小屏会把按钮压到「返回」上面去，而浏览器预览恒为 1200 高，看不出来。
  ui.rwBack = { x: DESIGN_WIDTH / 2 - 150, y: logicHeight - 150 - safeBottom, w: 300, h: 84 }

  // 6 个页签（加了「特效」）。宽度是**按页签数算出来的**，不是拍一个常数：
  // 原来 5 个用 132，加到 6 个如果照抄 132 会超出 750 宽被裁掉右半边 ——
  // 那属于「截图不看右边就发现不了」的静默布局错误。
  const RW_TABS = ['gacha', 'skill', 'fx', 'bless', 'checkin', 'quest', 'redeem']
  const rwTabGap = 8
  const rwTabW = (DESIGN_WIDTH - 40 - rwTabGap * (RW_TABS.length - 1)) / RW_TABS.length
  const rwTabX0 = (DESIGN_WIDTH - (rwTabW * RW_TABS.length + rwTabGap * (RW_TABS.length - 1))) / 2
  ui.rwTabs = RW_TABS.map((key, i) => ({
    key, x: rwTabX0 + i * (rwTabW + rwTabGap), y: cy - 310, w: rwTabW, h: 62
  }))
  ui.rwTabW = rwTabW

  // 页签下方那一行说明文字的基线，四个页签共用。
  // 提到这里（而不是各页各写一个 cy - 2xx）有两个原因：
  //   ① 原来奖盘页写的是 cy - 240，比页签底边（cy - 248）还高 —— 文字被页签盖掉一截，
  //      而这是「画在一堆圆角矩形下面」的静默错误，截图不逐页看根本发现不了；
  //   ② 提上来之后测试才能断言「页签底边 < 说明行 < 内容区顶边」，改布局时不会又踩回去。
  ui.rwHead = cy - 224

  // 兑换码页：6 位输入格 + 26 字母键盘 + 退格/清空/确认。
  // 键盘是**自绘**的：小游戏没有 DOM 输入框，wx.showModal 的 editable 又是系统弹窗、
  // 和游戏画风格裂，所以只能自己画 —— 顺带也保证了矮屏上不会顶到「返回」按钮。
  {
    const COLS = 9                       // 26 个字母排 9/9/8，末行不满居中
    const gap = 8
    const kw = (DESIGN_WIDTH - 80 - gap * (COLS - 1)) / COLS
    const kh = 58
    // 输入框紧贴页签下方那行说明（rwHead 是基线，+34 起画格子）
    const boxY = ui.rwHead + 34
    const cellW = 62
    const cellGap = 10
    const boxW = 6 * cellW + 5 * cellGap
    ui.redeemBox = {
      x: (DESIGN_WIDTH - boxW) / 2, y: boxY, w: boxW, h: 78,
      cell: cellW, cellGap: cellGap
    }
    const top = boxY + 78 + 46
    ui.redeemKeys = []
    const L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
    for (let i = 0; i < 26; i++) {
      const row = Math.floor(i / COLS)
      const cnt = Math.min(COLS, 26 - row * COLS)
      const rowW = cnt * kw + (cnt - 1) * gap
      const x0 = (DESIGN_WIDTH - rowW) / 2
      ui.redeemKeys.push({
        ch: L[i],
        x: x0 + (i % COLS) * (kw + gap),
        y: top + row * (kh + gap),
        w: kw, h: kh
      })
    }
    const keyBottom = top + 3 * kh + 2 * gap
    const fw = (DESIGN_WIDTH - 80 - gap * 2) / 3
    ui.redeemDel = { x: 20, y: keyBottom + 12, w: fw, h: 62 }
    ui.redeemClear = { x: 20 + fw + gap, y: keyBottom + 12, w: fw, h: 62 }
    ui.redeemOk = { x: 20 + (fw + gap) * 2, y: keyBottom + 12, w: fw, h: 62 }
  }

  // 奖盘：4 列 × N 行，每格把「奖品 + 公示概率」都写出来。
  // 用网格而不是转盘：转盘好看但一屏放不下 8 个奖品的文字说明，
  // 而「概率公示」是硬要求 —— 好看让位给看得清。
  ui.rwGacha = []
  const GACHA_ROWS = Math.ceil(SK.GACHA_POOL.length / 4)
  {
    const gw = 158
    const gh = 116
    const gg = 12
    const gx0 = (DESIGN_WIDTH - (gw * 4 + gg * 3)) / 2
    for (let i = 0; i < SK.GACHA_POOL.length; i++) {
      ui.rwGacha.push({
        x: gx0 + (i % 4) * (gw + gg),
        // 整体上移 40px，避开底部原生广告条遮挡
        y: cy - 246 + Math.floor(i / 4) * (gh + gg),
        w: gw, h: gh, index: i
      })
    }
  }
  // 抽奖按钮位置 = 网格底边 + 间距（动态，避免格子数变化时重叠）
  const gachaGridBottom = cy - 246 + GACHA_ROWS * 116 + (GACHA_ROWS - 1) * 12
  const btnY = gachaGridBottom + 10
  ui.rwDraw1 = { x: 25, y: btnY, w: 150, h: 84 }
  ui.rwDraw10 = { x: 185, y: btnY, w: 180, h: 84 }
  ui.rwUse10 = { x: 375, y: btnY, w: 150, h: 84 }
  ui.rwDrawAd = { x: 535, y: btnY, w: 190, h: 84 }

  // 技能：普通 3 列 × 2 行 + 终极 4 列 × 1 行。
  // 终极技能单独一区而不是和普通技能混排：它们的获取方式不同（水晶兑换 vs 通关），
  // 混在一起玩家会以为终极技能也能靠通关拿到。
  //
  // 纵向排布是**算出来的**，不是各写一个 cy - 2xx：
  //   普通卡两行（h 126 / 行距 134）→ 小标题一行 → 终极卡一行（h 130）。
  // 原来小标题写在 cy + 90，而第二行普通卡的底边正好是 cy + 88 ——
  // 基线在底边下面 2px，24px 的字就有一半压在卡片上。这类「文字画在图形上」的错
  // 在浏览器预览里能看见、但没人会逐页盯着看，所以把基线提进 ui，交给单测锁。
  ui.rwSkills = []
  for (let i = 0; i < SK.SKILLS.length; i++) {
    ui.rwSkills.push({
      x: 30 + (i % 3) * 232,
      y: cy - 206 + Math.floor(i / 3) * 134,
      w: 224, h: 126, index: i
    })
  }
  // 升级条：贴在卡片底部内侧的一条独立点击区（升级用碎片，装备点卡片主体）。
  // 必须独立成一条 —— 装在卡片里的话「点卡片」到底是要装备还是要升级就说不清了，
  // 玩家只能靠试；而这两个操作的代价完全不同（一个免费、一个花碎片）。
  ui.rwSkillUp = ui.rwSkills.map((b) => ({
    x: b.x + 12, y: b.y + 102, w: b.w - 24, h: 22, index: b.index
  }))
  ui.rwUltraLabel = cy + 82          // 「终极技能」小标题的基线
  ui.rwUltras = []
  for (let i = 0; i < SK.ULTRA_SKILLS.length; i++) {
    ui.rwUltras.push({
      x: 30 + i * 176,
      y: cy + 94,
      w: 168, h: 140, index: i
    })
  }
  ui.rwUltraUp = ui.rwUltras.map((b) => ({
    x: b.x + 10, y: b.y + 118, w: b.w - 20, h: 20, index: b.index
  }))

  // 水晶增幅：4 张卡一行（王耀水晶兑换的永久被动，仅作用于进化模式）。
  // 和终极技能同页不同区反而会让玩家以为「增幅也是限时技能」——
  // 单独成页更清楚：这是花水晶换来的、常驻的「小球底子变强」。
  ui.rwBless = []
  for (let i = 0; i < SK.CRYSTAL_BLESS.length; i++) {
    ui.rwBless.push({
      x: 30 + i * 176,
      y: cy - 150,
      w: 168, h: 250, index: i
    })
  }

  // 特效页自己的两条说明文字基线，**不复用 ui.rwHead**。
  // rwHead（cy-224）落在下面那个切换按钮（cy-238 ~ cy-186）的正中间，
  // 共用的话「合成时播放 · 仅换外观」会被按钮整行盖掉 —— 而按钮是先画的，
  // 截图上只看到按钮，看不出下面还压着一行字，以为是文案没写。
  ui.rwFxHead = cy - 152
  ui.rwFxHead2 = cy - 124
  ui.rwFxTop = cy - 100                                // 卡片网格顶边

  // 特效页的「合成 / 吞噬」内部分类切换，紧贴页签底边（cy-248）下方留 10 的净空。
  ui.rwFxToggle = [
    { key: 'merge', x: 175, y: cy - 238, w: 186, h: 52 },
    { key: 'devour', x: 389, y: cy - 238, w: 186, h: 52 }
  ]

  // 特效页：**按分类各自铺网格**，不是把 11 款混在一张网格里。
  // 混铺的后果：吞噬 5 款落在索引 6~10，也就是「第 2 行的第 2~5 格 + 第 3 行第 1 格」，
  // 左上角空一格、末尾又顶到最下面，看着像渲染坏了。
  // 当初用「画个占位块留住空位」来掩盖它 —— 但那反而更像 bug（米黄底上一个白块）。
  // 换分类本来就该换成另一套卡片，不存在「卡片跳位」问题，所以占位块直接删掉。
  //
  // 3 列而不是 5 列：合成 6 款在 5 列下会是「5 + 1」，落单那张居中也不好看；
  // 3 列下合成是满格 2×3，吞噬是 3+2（末行居中），两种都整齐。
  ui.rwFxGrids = {}
  {
    const COLS = 3
    const cw = 214
    const gapX = (DESIGN_WIDTH - 40 - cw * COLS) / (COLS - 1)
    const gapY = 14
    const availH = ui.rwBack.y - 20 - ui.rwFxTop
    for (const kind of ['merge', 'devour']) {
      const list = kind === 'devour' ? SK.FX_DEVOUR : SK.FX_MERGE
      const rows = Math.ceil(list.length / COLS)
      // 行高按剩余高度兜底：屏更矮时自动收，别让最后一行压到「返回」按钮上。
      // 上限 230 是为了在逻辑高 1624 的真机上别拉成两米高的卡片。
      const hh = Math.max(150, Math.min(230,
        Math.floor((availH - gapY * (rows - 1)) / rows)))
      const usedH = rows * hh + gapY * (rows - 1)
      // 有富余高度时往下挪一点（只挪 30%，免得卡片全挤在顶上、下半屏空着）
      const y0 = ui.rwFxTop + Math.max(0, Math.round((availH - usedH) * 0.3))
      const cells = []
      for (let i = 0; i < list.length; i++) {
        const row = Math.floor(i / COLS)
        const inRow = Math.min(COLS, list.length - row * COLS)
        const rowW = inRow * cw + (inRow - 1) * gapX
        const x0 = (DESIGN_WIDTH - rowW) / 2         // 末行不满时居中
        cells.push({
          id: list[i].id,
          kind,
          index: i,
          x: x0 + (i % COLS) * (cw + gapX),
          y: y0 + row * (hh + gapY),
          w: cw, h: hh
        })
      }
      ui.rwFxGrids[kind] = cells
    }
    ui.rwFxCols = COLS
    ui.rwFxMaxRows = Math.max(
      Math.ceil(SK.FX_MERGE.length / COLS), Math.ceil(SK.FX_DEVOUR.length / COLS))
  }

  // 签到：顶部一行 [7天] [30天] [领取]，下面是格子。
  // 格子起点 cy-134 是被小屏逼出来的：逻辑高 900 时 cy=450、返回按钮顶边 750，
  // 30 天要 5 行 × 72 + 4×8 = 392，从 cy-134 起正好落在 cy+258（余量 26）。
  ui.rwCheckToggle = [
    { key: 'week', x: 92, y: cy - 232, w: 176, h: 56 },
    { key: 'month', x: 288, y: cy - 232, w: 176, h: 56 }
  ]
  // 领取按钮右边留一个「看广告双倍」位：只在该广告位真接了 ID 时才出现。
  // 没 ID 就露出「看广告」按钮 = 点了免费放行 = 白送一份奖励，绝对不能这么干。
  const hasCheckinAd = A.adEnabled('checkin')
  ui.rwClaim = { x: 484, y: cy - 232, w: hasCheckinAd ? 126 : 180, h: 56 }
  ui.rwClaimAd = hasCheckinAd ? { x: 620, y: cy - 232, w: 104, h: 56 } : null

  // 7 天：4 + 3 两行，每行各自居中
  ui.rwCheck7 = []
  for (let i = 0; i < SK.CHECKIN7_CYCLE; i++) {
    const row = i < 4 ? 0 : 1
    const n = row === 0 ? 4 : 3
    const col = row === 0 ? i : i - 4
    const gw = 150
    const gg = 13
    const x0 = (DESIGN_WIDTH - (gw * n + gg * (n - 1))) / 2
    ui.rwCheck7.push({
      x: x0 + col * (gw + gg),
      y: cy - 134 + row * 192,
      w: gw, h: 170, index: i
    })
  }
  // 30 天：6 列 × 5 行的小格子
  ui.rwCheck30 = []
  for (let i = 0; i < SK.CHECKIN30_CYCLE; i++) {
    const gw = 108
    const gh = 72
    const gg = 8
    const x0 = (DESIGN_WIDTH - (gw * 6 + gg * 5)) / 2
    ui.rwCheck30.push({
      x: x0 + (i % 6) * (gw + gg),
      y: cy - 134 + Math.floor(i / 6) * (gh + gg),
      w: gw, h: gh, index: i
    })
  }

  // 任务：两张卡，各带一个领取按钮；接了双倍广告位时再挤出一个紫色小按钮。
  // 两个按钮共用右侧 274px（右端 705 → 起点 431）：「领取」从 156 收到 118，
  // 不会盖住左边「奖励：…」那行字（最右到 330 附近）。
  const qHasAd = A.adEnabled('quest')
  ui.rwQuests = []
  ui.rwQuestClaim = []
  ui.rwQuestAd = []
  for (let i = 0; i < SK.DAILY_QUEST_COUNT; i++) {
    const qy = cy - 176 + i * 190
    ui.rwQuests.push({ x: 45, y: qy, w: 660, h: 168, index: i })
    if (qHasAd) {
      ui.rwQuestClaim.push({ x: 431, y: qy + 100, w: 118, h: 56, index: i })
      ui.rwQuestAd.push({ x: 557, y: qy + 100, w: 148, h: 56, index: i })
    } else {
      ui.rwQuestClaim.push({ x: 45 + 660 - 172, y: qy + 100, w: 156, h: 56, index: i })
    }
  }

  // 关于页的整块排版在这里算（不是写在 renderAbout 里）：
  //   1. 内容偏多（隐私 6 行 + 玩法 2 行 + 狂暴 3 行 + 进化 2 行 + 成长 2 行＝15 行），
  //      固定像素偏移在小屏上会把最后一行顶到底部的「返回」按钮上
  //      —— 平板 768×1024 的逻辑高只有 1000，而浏览器里恒为 1200，预览根本看不出来。
  //   2. 撤回同意按钮的 y 必须和排版同步，否则「看到的按钮」和「点得中的区域」会分家。
  //   3. 基准点取「整块居中」而不是「标题居中」：正文行数一变，块的重心就变，
  //      只钉标题会让整块越加越往下沉，最后必然压到「返回」。
  //      最坏情况是逻辑高 900（ak=0.75，返回按钮顶边 750）——那是实测的紧约束，
  //      往这个高度上算得出余量才算数，浏览器预览里永远看不出来。
  const ak = Math.max(0.74, Math.min(1, logicHeight / 1200))
  const aS = (v) => Math.round(v * ak)
  // 正文最后一行（evo4）的基准偏移，同时也是「块高」。加行时改这一个数：
  // 居中基准 = 它的一半，兜底上移也用它 —— 两处都从同一个数推导，不会对不上。
  const A_LAST = 742
  let ay = cy - aS(A_LAST / 2)
  // 兜底：ak 在 0.74 就封顶了，所以逻辑高低于约 860 时正文会一直往下长而缩放不再变小
  // （超扁窗口、小屏分屏、定制分辨率模拟器都能撞上）。与其让文字糊在按钮上，
  // 不如整块上移；上移量受「标题至少留 24」约束 —— 真挤到极限时优先保住顶部标题，
  // 因为标题被裁比正文压按钮更容易被一眼发现。
  // 目标留 24（而不是刚好贴住按钮顶）是为了留出余量：贴着算会差一个像素就翻车。
  const aLast = aS(A_LAST)
  const aOverflow = ay + aLast - (ui.closePanel.y - 24)
  if (aOverflow > 0) ay -= Math.min(aOverflow, ay - 24)
  ui.about = {
    k: ak,
    title: ay,
    ver: ay + aS(50),
    revoke: ay + aS(94),
    textTop: ay + aS(196),
    textStep: aS(38),
    play1: ay + aS(424),
    play2: ay + aS(458),
    rage1: ay + aS(496),
    rage2: ay + aS(530),
    cool: ay + aS(564),
    evo1: ay + aS(602),
    evo2: ay + aS(636),
    // 局外成长（奖盘 / 技能 / 签到 / 任务 / 新手礼包）。写在关于页是为了让审核和玩家都能一眼看懂
    // 「技能从哪来、一次能带几个、新手福利」——这三条不问就不知道。
    evo3: ay + aS(674),
    evo4: ay + aS(708),
    evo5: ay + aS(742),
    // 单测断言「最后一行不压返回」时读这个，而不是读 evo4：
    // 以后再往下加行，只要它跟着走，测试就不用改。
    lastText: ay + aLast
  }
  // 「撤回授权」「重看教学」「意见反馈」三个并排挤在一行：关于页纵向空间是按正文
  // 行数算死的，再叠一行按钮就会压到底部的「返回」。三个 176 宽的小按钮共用同一行。
  // 176 是算过的下限：按钮字号固定 36px，4 个汉字 = 144px，再窄就会顶到边框。
  ui.revokePrivacy = { x: DESIGN_WIDTH / 2 - 274, y: ui.about.revoke, w: 176, h: 56 }
  ui.retutorial = { x: DESIGN_WIDTH / 2 - 88, y: ui.about.revoke, w: 176, h: 56 }
  ui.aboutFeedback = { x: DESIGN_WIDTH / 2 + 98, y: ui.about.revoke, w: 176, h: 56 }

  // 意见反馈页：三个按钮竖排。关于页和暂停页都进这里，所以做成独立面板而不是浮层
  ui.fbService = { x: 175, y: cy - 100, w: 400, h: 92 }
  ui.fbCopy = { x: 175, y: cy + 12, w: 400, h: 92 }
  ui.fbBack = { x: 175, y: cy + 124, w: 400, h: 92 }

  // 选关：5 列 × 2 行
  const gw = 124
  const gh = 124
  const ggap = 18
  const gx0 = (DESIGN_WIDTH - (gw * 5 + ggap * 4)) / 2
  ui.levelGrid = LEVELS.map((_, i) => ({
    x: gx0 + (i % 5) * (gw + ggap),
    y: cy - 180 + Math.floor(i / 5) * (gh + ggap),
    w: gw, h: gh, index: i
  }))
  // 返回按钮按**返回按钮区的高度**反推（其它页也这么算，见 rwBack），
  // 固定偏移 cy+250 在小屏上会压到安全区之外。
  ui.levelsBack = { x: DESIGN_WIDTH / 2 - 150, y: logicHeight - 150 - safeBottom, w: 300, h: 84 }

  // 选关页的「首通奖励」入口。
  //
  // ⚠️ 位置是**从第二行格子底边往下算**的，不是放在标题与格子之间：
  // 那个缝（星级行基线 cy-196 到第一行格子顶 cy-180）只有 24 高，
  // 而入口高 68 —— 实测入口 442~510 正好压在第一行卡片上（格子顶 420）。
  // 选关页是纵向最挤的一页（2 行 124 卡片 + 说明 + 返回按钮），
  // 所以改放到**第二行格子之下、底部说明之上**。
  // 顺带一个好处：视线扫完 10 个格子正好落到它身上，
  // 放标题下面会被当成标题的一部分扫过去。
  const gridBottom = ui.levelGrid[ui.levelGrid.length - 1].y + gh
  ui.levelsReward = {
    x: DESIGN_WIDTH / 2 - 190,
    y: gridBottom + 18,
    w: 380, h: 68
  }
  // 两条说明排在入口之下、返回按钮之上：说明基线各自与「上一行元素底边 + 字号 + 8」挂钩，
  // 入口一挪这两行自动跟着走，不会再被压。
  ui.levelsNote1 = ui.levelsReward.y + ui.levelsReward.h + 34
  ui.levelsNote2 = ui.levelsNote1 + 30

  // 首通奖励页：10 关逐行列出。
  //
  // ⚠️ 行高**必须严格由可用高度算出来，不能设下限**：
  // 10 行 × 68 的下限在逻辑高 900 的屏上要752+ 间距，而那段可用高度只有 528 ——
  // 设下限等于「宁可溢出也要 68」，于是最后几行压到返回按钮下面去了
  // （反证时实测：900 屏下行 7/8/9 三行都越界）。所以这里下限只做**可读性兜底
  // 52**（再矮真机不存在），实际取值完全跟可用高度走。
  ui.levelRewards = []
  ui.levelsRewardBack = { x: DESIGN_WIDTH / 2 - 150, y: logicHeight - 150 - safeBottom, w: 300, h: 84 }
  {
    // ⚠️ **竖排 10 行在矮屏上物理装不下，这是容量问题、调参解决不了**：
    // 逻辑高 900 时标题区之下只剩392 高，而 10 行 × 46 下限 + 9 个间距 = 514。
    // 硬压行高只会得到「行高 33、字挤成一团」，或者末行压到返回按钮上。
    // 所以**矮屏改成 2 列 × 5 行**：容量从 514 降到 5×46+4×6 = 254，放得下，
    // 而且每格宽 330，奖励文案能写全（一行就够，不用截断）。
    //
    // 宽屏仍用竖排 10 行：10 关本来是一条「进度线」，竖排一列一眼看完进度；
    // 矮屏没得选，就用 2×5 的紧凑网格换取可读性。
    const tight = logicHeight < 1180
    const headLines = 3                   // 标题 / 规则 / 进度（矮屏省掉解锁规则那行）
    const headStep = tight ? 30 : 34
    const headFont = tight ? 40 : 46
    ui.levelRewardTight = tight
    ui.levelRewardHeadStep = headStep
    ui.levelRewardHeadFont = headFont
    ui.levelRewardHeadTop = cy - (tight ? 196 : 250)
    // ⚠️ top 必须**从标题区最后画出来的那一行**往下算，不能按「标题区有几行标题」算：
    // 非矮屏在 3 行标题之下还多画了一行 20px 的「逐关解锁…」说明（基线 +30），
    // 而这里若只按 headLines=3 推，top 会落在说明基线**上方 16px** ——
    // 说明文字直接压进第 1 行卡片的上半部，与卡片里的「十连券 ×1」挤成一片。
    // 所以宽屏要额外 +30（那行说明）+ 余量。
    const headBottom = ui.levelRewardHeadTop + headStep * (headLines - 1) +
      (tight ? 0 : 30)
    const top = headBottom + 14
    const availH = ui.levelsRewardBack.y - 16 - top
    const rows = LEVELS.length

    if (tight) {
      const COLS = 2
      const gx = 10
      const cw = (DESIGN_WIDTH - 40 - gx) / COLS
      const rowGap = 8
      const rh = Math.max(56, Math.min(104,
        Math.floor((availH - rowGap * (Math.ceil(rows / COLS) - 1)) / Math.ceil(rows / COLS))))
      const usedH = Math.ceil(rows / COLS) * rh + rowGap * (Math.ceil(rows / COLS) - 1)
      const y0 = top + Math.max(0, Math.round((availH - usedH) * 0.5))
      for (let i = 0; i < rows; i++) {
        ui.levelRewards.push({
          x: 20 + (i % COLS) * (cw + gx),
          y: y0 + Math.floor(i / COLS) * (rh + rowGap),
          w: cw, h: rh, index: i
        })
      }
      ui.levelRewardRowH = rh
      ui.levelRewardRowGap = rowGap
      ui.levelRewardCols = COLS
    } else {
      const rowGap = 10
      const rh = Math.max(46, Math.min(96,
        Math.floor((availH - rowGap * (rows - 1)) / rows)))
      const usedH = rows * rh + rowGap * (rows - 1)
      const y0 = top + Math.max(0, Math.round((availH - usedH) * 0.5))
      for (let i = 0; i < rows; i++) {
        ui.levelRewards.push({ x: 30, y: y0 + i * (rh + rowGap), w: DESIGN_WIDTH - 60, h: rh, index: i })
      }
      ui.levelRewardRowH = rh
      ui.levelRewardRowGap = rowGap
      ui.levelRewardCols = 1
    }
  }

  const bw = 220
  const bh = 96
  const gap = 15
  const x0 = (DESIGN_WIDTH - (bw * 3 + gap * 2)) / 2
  ui.items = ITEMS.map((it, i) => ({
    key: it.key, x: x0 + i * (bw + gap), y: ground + 26, w: bw, h: bh
  }))

  // 进化模式：底部虚拟按键（手机没有键盘，必须有替代方案）。
  // 位置默认值集中在 EVO_KEY_DEFAULT_X / EVO_KEY_DEFAULT_DY，玩家可自定义覆盖。
  const ey = ground + EVO_KEY_DEFAULT_DY
  ui.evoLeft = { x: EVO_KEY_DEFAULT_X.left, y: ey, r: EVO_KEY_R.left }
  ui.evoRight = { x: EVO_KEY_DEFAULT_X.right, y: ey, r: EVO_KEY_R.right }
  ui.evoJump = { x: EVO_KEY_DEFAULT_X.jump, y: ey, r: EVO_KEY_R.jump }
  ui.evoDash = { x: EVO_KEY_DEFAULT_X.dash, y: ey, r: EVO_KEY_R.dash }
  ui.evoSkill = { x: EVO_KEY_DEFAULT_X.skill, y: ey, r: EVO_KEY_R.skill }
  ui.evoUltra = { x: EVO_KEY_DEFAULT_X.ultra, y: ey, r: EVO_KEY_R.ultra }
  // 左右移动走摇杆而不是两个圆键（原因见 STICK_R 那段注释）
  ui.evoStick = { x: STICK_DEFAULT_X, y: ey, r: STICK_R, knob: STICK_KNOB }
  // 「赌命」键：HUD 右下固定位置，y 跟 safeTop 一起下移（刘海机型不压 HUD）。
  // 不参与 EVO_ACTIVE_KEYS / 键位编辑页，老存档布局不受影响。
  ui.evoWager = { x: DESIGN_WIDTH - WALL_PAD - 56, y: 292 + safeTop, r: EVO_WAGER_R }

  // 玩家自定义过键位就用玩家的（默认值刚铺好，这里做覆盖 + 夹取）
  applyEvoKeys()
}

// ---------- 状态 ----------
/**
 * 「健康游戏忠告」：新闻出版署 2003 年颁布的标准文案，游戏类目提审的硬性要求。
 *
 * 四句八段，**一个字都不能改**（网上各种改写版都是自创的，审核不认）。
 * 除此之外还可以加一句自定的「适龄提示」，但忠告本体必须原样展示。
 */
const HEALTH_TEXT = [
  '抵制不良游戏，拒绝盗版游戏。',
  '注意自我保护，谨防受骗上当。',
  '适度游戏益脑，沉迷游戏伤身。',
  '合理安排时间，享受健康生活。'
]

/**
 * 启动加载页（健康忠告之后的第一屏，奶龙作主视觉 + 简要玩法说明）。
 *
 * 为什么不排在最前面：健康游戏忠告是游戏类目提审的硬性要求，审核点到
 * 「启动画面」就要看得到那几句固定文案 —— 用加载页盖住它会被判不合规。
 * 流程固定为 health → loading(本页) → privacy(仅首次) → menu。
 *
 * ⚠️ 进度不伪造：游戏是纯矢量绘制、没有网络资源要下载，不存在「已下载 60%」。
 * 进度条量的是两个真实的进入条件 —— ① 开局要用的水果精灵预热完；
 * ② 玩法说明展示够最短时长。两者取小，任一没满足都不算 100%。
 */
const LOAD_MIN_SEC = 2.4          // 玩法说明至少完整展示这么久
const LOAD_AUTO_SEC = 12          // 玩家不点时的兜底自动进入，避免停在一屏不动
const LOAD_STEP_PER_FRAME = 1     // 每帧只预热一项，避免首帧集中建十张精灵
const LOAD_TIPS = [
  { tag: '合成', text: '相同水果碰到一起，就会升级' },
  { tag: '跑跳吃', text: '吃掉比自己小的，碰到大的就输' },
  { tag: '方块', text: '同形块整块升级，满行消行翻倍' },
  { tag: '连击', text: '连续合成叠倍率，狂暴得分翻倍' }
]
const LOAD_TIP_COLORS = ['#A78BFA', '#FB7185', '#84CC16', '#F59E0B']
// 前 8 级是开局马上会用到的（rollNext 上限 2，但连锁合成很快吃到 7、8 级），
// 高等级精灵按需再建 —— 一次全建会撞 8M 像素预算，反而被整体清空白做一遍。
const LOAD_TASKS = FRUITS.slice(0, 8).map((f, i) => () => fruitSprite(i, f.r))
LOAD_TASKS.push(() => fruitSprite(BOMB_LEVEL, 30))
LOAD_TASKS.push(() => fruitSprite(STONE_LEVEL, 36))

/**
 * phase 流转：
 *   health(每次启动) → loading(玩法说明+素材预热) → privacy(仅首次) → menu → playing ⇄ pause → dead/clear → result → menu
 *                              └→ 退出（pause 面板 → 二次确认 → 退出小游戏）
 *   pause ⇄ keyedit（进化模式：调整虚拟键位，返回仍是暂停，不会误开局）
 */
const state = {
  // 启动顺序：健康游戏忠告（每次启动都看）→ 启动加载页 → 隐私协议（只首次）→ 主菜单。
  // 忠告是新闻出版署对游戏类目的硬性要求（固定 8 句文案），缺了提审会被驳回，
  // 所以它必须排在第一个 —— 审核点到「启动画面」就要看得到。
  phase: 'health',                              // health | loading | privacy | menu | playing | pause | dead | clear | result | about | friends | levels
  prevPhase: null,      // 打开 about/friends 之前的界面，关闭后回退用
  mode: MODES.LEVEL,
  levelIndex: 0,
  progress: A.getLevelProgress(),
  score: 0,
  best: A.getBest(),
  // 广告奖励的本局护栏（见 requestGachaAd / requestClearAd / requestItemAd）：
  // roundTickets 只累计本局真正发到手的抽奖券，是「结算翻倍」的基数；
  // roundTickets 只累计本局真正发到手的抽奖券，是「结算翻倍」的基数。
  // 三个计数按**次数**而不是布尔记：道具补给从每局 1 次放到 2 次、
  // 方块补咬放到 2 次、追加复活 1 次 —— 布尔在「第二次」上会直接失效，
  // 而后台广告收入恰恰是靠这些「第二次」堆出来的，所以必须是计数。
  roundTickets: 0,
  clearAdUsed: false,
  itemAdCount: 0,
  reviveAdUsed: 0,
  biteAdCount: 0,
  current: rollNext({ maxLevel: 2 }),
  next: rollNext({ maxLevel: 2 }),
  aimX: DESIGN_WIDTH / 2,
  lastDrop: 0,
  pops: [],
  blasts: [],
  particles: [],            // 合成粒子爆发（视觉爽感）
  merges: [],               // 合成光环（扩张圆环）
  comboFlash: 0,            // 连击脉冲环计时
  evoBanner: null,          // 进化模式的「进化！」横幅 { level, life }
  evoPop: 0,                // 进化瞬间玩家缩放弹跳计时
  evoDeathT: 0,             // 跑跳吃「被砸碎」演出的剩余秒数 > 0 时先不放失败画面
  evoDeathAt: null,         // 演出起点 { x, y, level, byLevel }（渲染与结算都要用）
  combo: 0,
  comboTimer: 0,
  maxCombo: 0,
  rage: 0,                  // 狂暴剩余秒数
  rageCd: 0,                // 狂暴冷却剩余秒数
  rageCount: 0,             // 本局触发次数（任务用）
  rageDrops: 0,             // 本局狂暴期「免投」投放次数（透明化统计，不参与限步）             // 本局触发次数（任务用）
  dangerLeft: 0,
  shake: 0,
  reviveUsed: 0,
  movesLeft: 0,             // 关卡剩余投放次数（0 = 不限）
  settleLeft: 0,            // 次数用完后等待场上静止的宽限计时（见 checkMovesOut)
  goalReached: false,        // 关卡模式：已达目标分，之后死亡/次数用完视为通关而非失败
  justUnlocked: 0,           // 本次通关是否首次推进进度到第 N 关（0 = 否），用于结算页解锁提示
  loseReason: 'dead',       // dead = 堆到顶；moves = 投放次数用完
  evo: null,                // 进化模式的世界（仅该模式使用）
  block: null,              // 方块模式的棋盘（仅该模式使用）
  blockHold: null,          // 方块模式按住连发：{ key, t, next, repeat }
  blockLines: 0,            // 本局已消行数（结算页与战绩卡要用）
  blockCombo: 0,            // 连续「锁定即消行」次数：暴食的触发条件
  blockRage: 0,             // 暴食剩余秒数
  blockBites: 0,            // 「再吃一小口」剩余次数（以棋盘里的 bites 为准，这里只是渲染镜像）
  blockBiteFx: 0,           // 咬一口的闪光计时
  blockMerges: 0,           // 本局叠果次数（飘字与结算用）
  // 邀请（分享带来源）。奖励只认「好友通关第 1 关」这次深度互动，见 initInvite 的注释。
  inviteFrom: '',           // 我是被谁邀请进来的（6 位码；空 = 自然进入）
  inviteFriends: 0,         // 好友里已完成深度互动的人数（发券上限见 A.INVITE_MAX_REWARD）
  inviteClaimed: 0,         // 已发出去的十连券张数（落盘，重启不会重复发）
  inviteCheckedAt: 0,       // 上次读好友数据的时间（60 秒节流，不能每帧读云存储）
  mergeFx: [],              // 叠果金环：{ x, y, life, max }
  evoInput: { left: false, right: false, jump: false, dash: false, skill: false, ultra: false },
  // 摇杆当前指针：{ id: 手指标识, dx: 相对圆心的水平偏移 }。
  // 存在就代表「这根手指正按在摇杆上」，方向由 dx 决定（见 refreshEvoInput）。
  evoStick: null,
  // 手势跳 / 轻点跳/冲/技能/终极的「一帧脉冲」：置位后由 updateEvolve 消费并清除。
  // 存在的意义是「按下和抬起落在同一帧之间」时这次操作也不会丢。
  evoJumpPulse: false,
  evoDashPulse: false,
  evoSkillPulse: false,
  evoUltraPulse: false,
  // 后期三件套的表现层状态（逻辑判据都在 src/evolve.js，这里只管「看见了什么」）
  evoWagerPulse: false,      // 「赌命」键一帧脉冲：tap 命中时置位，updateEvolve 消费
  evoWagerUsed: 0,           // 本局按下赌命次数（结算页用）
  evoMaxChain: 0,            // 本局最高连段（结算页用）
  evoDiedWager: false,       // 这一局是不是死在赌命期（结算页文案用）
  skyBanner: null,           // 天象切换横幅 { text, sub, life, max }
  chainFlash: 0,             // 连段升档时的屏幕边缘描边计时
  chainPop: null,            // 连段升档飘字 { text, life }
  evoBest: 0,               // 本局达到过的最高等级，结算页展示用
  evoMaxAwaken: 0,          // 进化模式：本局最高觉醒阶数（结算页展示用）
  overBanner: null,         // 后期「超载！/ 觉醒 N 阶」横幅 { text, sub, life, max }
  evoTopLevel: 0,           // 进化模式：达到过的最高等级（任务用）
  evoDashCount: 0,          // 进化模式：冲刺次数（任务用）
  evoEaten: 0,              // 进化模式：吃掉的水果数（任务用）
  dailyBest: 0,             // 今日最好分（缓存，避免每帧读存储）
  resultList: null,         // 结算页榜单快照（进结算时算一次，别每帧读存储）
  privacyNoHint: false,     // 协议页点了「不同意」后的说明文案标记
  tutorial: 0,              // 新手教学步数 0=不显示 1=投放 2=合成 ...（做完落 storage）
  tutorialT: 0,             // 第 3 步的停留计时（走完自动结束）
  menuGuide: 0,             // 主页引导步数 0=不显示 1=欢迎 2=点关卡模式（进游戏先引导）
  menuGuideT: 0,            // 主页引导第 1 步的停留计时（讲完自动进下一步）
  loseBy: -99,              // 进化模式：被哪一级水果砸死的
  evoDiedRoll: false,       // 上一局是否死于滚石（结算文案要写「滚石」而不是「石头」）
  menuT: 0,                 // 主菜单动画计时（驱动漂浮水果 / 气泡 / 呼吸）
  loadT: 0,                 // 启动加载页已展示秒数（由 update 的 dt 累加，不读墙钟）
  loadStep: 0,              // 已完成的真实预热任务数（LOAD_TASKS 下标）
  // 「添加到我的小程序」：累计开局数 + 引导层状态。
  // 引导层是**一次性**的（做过就写 storage），所以这里只存本次是否正在显示。
  plays: A.getPlays(),
  addTip: null,             // true = 正在显示引导层；null = 不显示
  addAsked: false,          // 本次启动是否已经问过「有没有添加」（失败也不反复问，避免刷接口）
  evoCamX: null,            // 进化模式镜头位置（缓动后）。null = 用 EV.cameraX 的即时值
  evoDust: [],              // 进化模式扬尘（世界坐标，跟着镜头滚）
  evoShake: 0,              // 进化模式落地震屏（只作用在跑道层，不抖 HUD 和按键）
  evoRunDustT: 0,           // 跑动扬尘的节流计时
  evoLandRing: 0,           // 落地冲击环（1 → 0 的进度）。光靠几颗小粒子读不出"砸下来了"
  board: A.loadBoard(),
  entry: null,
  nick: A.getNick(),
  toast: '',
  toastLife: 0,
  flash: 0,
  items: { swap: 2, sweep: 1, bomb: 1 },
  quest: QUESTS[0],
  questDone: false,
  stars: A.getStars(),
  levelStars: A.getLevelStars(),   // { 关卡序号: 星级 }
  lastStars: 0,                    // 本局通关拿到的星级，通关页展示用
  madeCount: new Array(FRUITS.length).fill(0),
  maxLevelMade: 0,
  bombKills: 0,
  usedBombItem: false,
  pausedFrom: null,     // 从哪个阶段进入暂停（目前只有 playing）
  odc: null,            // 开放数据域句柄（浏览器为 null）
  odcShown: false,      // 好友榜是否已请求开放数据域绘制
  odcT: 0,              // 首次请求绘制的时刻（用来判断开放数据域有没有真的跑起来）
  odcInk: null,         // 画布上到底有没有画出东西：true 有 / false 全白 / null 还没探
  odcInkT: 0,           // 上一次探测的时刻（每帧探一次太重，节流到 800ms）
  odcRetry: false,      // 这一页是不是已经自动重来过一次（只自动一次，之后交给玩家点）
  evoKeyEdit: null,     // 键位编辑态：{ drag: {key,dx,dy} | null }

  // ---- 局外成长：技能 / 终极技能 / 奖盘 / 签到 / 日常任务（见 src/skills.js）----
  // 库存整体读写（一个对象进一次存储），规范化交给 SK.normalizeInventory：
  // 存储可能来自任意旧版本，甚至是手改的，读回来必须当成脏数据。
  inv: SK.normalizeInventory(A.getInventory()),

  // ---- 体力（见 src/energy.js）：上限 30，玩一局扣 5，6 分钟回 1 ----
  // 存档里没有体力（老玩家升级上来）或第一次进游戏，都按「满体力」开局：
  // 让新玩家第一口气能连玩 6 局，而不是一进门就撞墙。
  energy: EN.tick(A.getEnergy() || { v: EN.ENERGY_MAX, t: A.now() }, A.now()),
  // 「体力不足 → 看完广告 → 自动进这一局」时暂存的开局参数 { mode, levelIndex }
  pendingStart: null,

  rewardTab: 'gacha',   // 奖励中心页签：gacha | skill | fx | bless | checkin | quest | redeem
  redeemBuf: '',        // 兑换码输入框里已敲的字符（最多 6 位大写字母）
  redeemMsg: '',        // 兑换结果提示（'' = 不显示）
  redeemOk: false,      // 上一条提示是成功还是失败（决定提示颜色）
  rewardFxTab: 'merge', // 特效页内部分类：merge（合成特效）| devour（吞噬特效）
  checkinTab: 'week',   // 签到页二级切换：week(7天) | month(30天)
  rewardPop: null,      // 「恭喜解锁」浮层 { text, life }
  justReward: null,     // 本局通关解锁的奖励文案（通关页展示一次，重开即清）
  // 抽奖结果浮层 { results, added, t, closed }：
  // 结果在抽的那一刻就已经结算进库存了，这一层纯粹是**揭示动画**。
  // 这样即使玩家在动画播到一半时切后台/退出，奖励也不会丢。
  gachaPop: null,
  // 技能页长按说明浮层 { id, isUltra, x, y, w, h, lv, t }
  skillTip: null,
  // 长按检测（仅在技能页使用）
  longPress: null   // { id, isUltra, x, y, startAt, moved }，null = 没有正在长按
}

// 新手礼包：首次进入游戏就送一次十连 + 10 张单抽券。
// 必须在 A.getInventory() 之后立刻发：玩家还没打开奖励中心，奖励就已经到账。
const _newbie = SK.grantNewbie(state.inv)
if (_newbie.ok) {
  A.saveInventory(state.inv)
  state.newbiePop = { added: _newbie.added, t: 0 }
}

// 布局必须在 state 之后跑：暂停面板要按当前模式决定是否留「调整键位」这一行，
// 而 layout() 读 state.mode。原来放在 state 之前，只能靠硬编码，改动一处就会错位。
// 分辨率必须在 measure() 之前设：measure 用 canvas.width 算 scale 和逻辑高。
A.setupCanvas(canvas, MAX_RENDER_DPR)
measure()
world.setBounds(WALL_PAD, DESIGN_WIDTH - WALL_PAD, ground)

// ---------- 配置 ----------
/**
 * 配置查询的纯函数版本。
 * 模拟器直接调用它，避免「测试里另抄一份公式」导致的假验证。
 * @param {string} mode MODES.*
 * @param {number} score 当前分数
 * @param {number} levelIndex 关卡序号（仅 LEVEL 模式）
 */
function cfgFor (mode, score, levelIndex) {
  if (mode === MODES.LEVEL) return LEVELS[Math.min(levelIndex || 0, LEVELS.length - 1)]
  if (mode === MODES.EVOLVE) return EVOLVE_CFG

  if (mode === MODES.DAILY) {
    // 每日挑战同样要递增，否则高手无限刷分、排行榜比的是耐心。
    // 投放序列由当日种子固定，所有玩家面对的仍是同一套，不影响公平性。
    // 比无尽略陡（SCORE_STEP 分/档、石头基数 0.06），让一局稳定收敛在几分钟内。
    const d = Math.min(14, Math.floor(score / SCORE_STEP))
    return {
      goal: 0,
      maxLevel: Math.min(MAX_LEVEL, 4 + Math.floor(d / 2)),
      stone: Math.min(0.34, 0.06 + d * 0.024),
      items: DAILY_CFG.items,
      revive: DAILY_CFG.revive
    }
  }

  // 无尽：全程中等难度，不再无限爬升到劝退。
  // 早期（约前 3750 分）轻微热身，之后难度封顶在「中等」档（maxLevel 7、
  // 石头率 ~0.16），介于教学关(L1-3)和硬仗关(L8-10)之间。既有真实失败压力
  // （玩家会堆死），又远不到旧版 maxLevel 10 / 石头率 0.34 那种中后期崩盘。
  const d = Math.min(5, difficultyOf(score))   // 0..5，约 3750 分后封顶
  const ML = [4, 4, 5, 5, 6, 7][d]
  const ST = [0.05, 0.072, 0.094, 0.116, 0.138, 0.16][d]
  return {
    goal: 0,
    maxLevel: ML,
    stone: ST,
    items: { swap: 2, sweep: 1, bomb: 1 },
    revive: 1
  }
}

function currentCfg () {
  return cfgFor(state.mode, state.score, state.levelIndex)
}

function perks () {
  // 每日挑战一律不带增益。
  // 这个模式的设计前提是「所有玩家同一套投放序列 + 同一套条件」，排行榜才有可比性；
  // 而增益是按星星解锁的（老玩家 cooldown ×0.85、多一次换果/复活、狂暴 +2 秒），
  // 带进每日挑战等于让星星多的人在同一张榜上占系统性优势 —— 榜就废了。
  // 之前这里是漏的：只 seed 了投放序列，没管增益。
  if (state.mode === MODES.DAILY) {
    return { cooldown: 1, extraSwap: 0, extraRevive: 0, bombBonus: 0, rageBonus: 0 }
  }
  const s = totalStars()   // 总星（任务星 + 关卡星），关卡星级也能解锁增益
  return {
    cooldown: s >= 3 ? 0.85 : 1,
    extraSwap: s >= 6 ? 1 : 0,
    extraRevive: s >= 10 ? 1 : 0,
    bombBonus: s >= 15 ? 0.03 : 0,
    rageBonus: s >= 20 ? 2 : 0      // 狂暴时长 +2 秒
  }
}

function maxRevive () { return (currentCfg().revive || 0) + perks().extraRevive }

/**
 * 无尽模式难度档位（0~14，共 15 档）。
 *
 * 每 SCORE_STEP 分升一档；档位上限必须够高，否则后期难度冻结、分数无限增长。
 * 从 11 档提到 15 档的原因：狂暴模式带 +22% 炸弹率，等于给玩家持续清场，
 * 实测 23/24 局能跑满 300 次投放不死 —— 排行榜变成比谁更有耐心。
 */
// 难度分档步长：每 SCORE_STEP 分升一档。分数整体 ×1.5 后必须同步 ×1.5，
// 否则同样的表现会更快爬到高档位，难度曲线等于被悄悄推陡了。
const SCORE_STEP = 750
function difficultyOf (score) {
  return Math.min(14, Math.floor(score / SCORE_STEP))
}

function nextFruit () {
  const cfg = currentCfg()
  const lv = rollNext({ stone: cfg.stone, maxLevel: cfg.maxLevel })
  if (lv >= 0) {
    // 狂暴期炸弹概率大幅提升：既是「爽」，也是给玩家的清场补偿，
    // 否则投放变快只会让人更快堆死
    const bombRate = perks().bombBonus + (state.rage > 0 ? RAGE_BOMB_RATE : 0)
    if (RNG.random() < bombRate) return BOMB_LEVEL
  }
  return lv
}

function clampAim (x) {
  const r = specOf(state.current).r
  return Math.min(DESIGN_WIDTH - WALL_PAD - r, Math.max(WALL_PAD + r, x))
}

function toast (msg) {
  state.toast = msg
  state.toastLife = 1.8
}

function comboMul () {
  return Math.min(COMBO_MAX_MUL, Math.max(1, state.combo))
}

/** 狂暴期内得分再乘一层，与连击倍率相乘（上限 x5 × x2 = x10） */
function rageMul () {
  return state.rage > 0 ? RAGE_SCORE_MUL : 1
}

/** 连击 / 狂暴叠加后的总倍率 */
function totalMul () {
  return comboMul() * rageMul()
}

/**
 * 触发狂暴。三种情况都不触发：
 *   1. 已经在狂暴里 —— 否则一次长连击会把时长刷成无限，覆盖率实测会飙到 76%
 *   2. 在冷却中   —— 让狂暴保持「高潮」而不是常态
 *   3. 非对局阶段
 */
function startRage () {
  if (state.rage > 0 || state.rageCd > 0) return false
  state.rage = RAGE_TIME + perks().rageBonus
  state.rageCount++
  state.shake = Math.max(state.shake, 0.6)
  A.vibrate('heavy')
  toast('狂暴模式！得分 x' + RAGE_SCORE_MUL)
  AU.playClip('nailong')       // 奶龙笑声：只在真正进入狂暴这一刻，不在连击里每步播
  bumpDaily('rage', 1)
  return true
}

function bumpCombo () {
  state.combo++
  state.comboTimer = COMBO_WINDOW
  if (state.combo > state.maxCombo) state.maxCombo = state.combo
  if (state.combo >= RAGE_NEED) startRage()
}

// ---------- 日期 / 每日挑战 ----------
function dateKey () {
  const d = new Date(A.now())
  const p = (n) => (n < 10 ? '0' : '') + n
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
}

function seedOfDate () {
  return parseInt(dateKey(), 10)
}

/** 今日最好成绩（本机） */
function todayBest () {
  const all = A.loadDaily()
  const list = all[dateKey()] || []
  return list.length ? list[0].score : 0
}

/** 关卡星级（1~3）。只取最好成绩，重玩打低了不会掉星 */
function starsOfLevel (index) {
  const v = state.levelStars[String(index)]
  return typeof v === 'number' ? v : 0
}

function totalLevelStars () {
  let n = 0
  for (let i = 0; i < LEVELS.length; i++) n += starsOfLevel(i)
  return n
}

/** 总星 = 任务星(state.stars) + 各关历史最高星级之和。关卡星只升不降，重玩不重复计入。
 *  让关卡星级也成为解锁/增益的货币，解决「星星只能靠每局任务慢慢攒」导致的进度过慢。 */
function totalStars () {
  return state.stars + totalLevelStars()
}

/** 关卡是否解锁：通关到第 N 关后，第 N+1 关可玩 */
function levelUnlocked (index) {
  return index <= state.progress
}

function rateStars (score, goal) {
  let s = 0
  for (const r of STAR_RATIO) {
    if (score >= Math.round(goal * r)) s++
    else break
  }
  return Math.min(3, Math.max(1, s))
}

/** 结算并保存星级（只升不降） */
function settleLevelStars (index, score, goal) {
  const st = rateStars(score, goal)
  state.lastStars = st
  const key = String(index)
  if (!state.levelStars[key] || st > state.levelStars[key]) {
    state.levelStars[key] = st
    A.saveLevelStars(state.levelStars)
  }
  return st
}

// ---------- 模式切换 ----------
/**
 * 新手教学：三步，每步等玩家真的做了那个动作才推进。
 *
 * 为什么不做成开局一段全屏文字：玩家还没碰到玩法就得先读完，读完也记不住。
 * 叠在对局上、边玩边提示，每一步都是「眼前正在发生的事」，成本最低。
 *
 * 为什么只在第 1 关：第 2 关开始玩家已经知道怎么玩了，再提示是噪音。
 * 做完落 storage，重玩第 1 关不再出现（想重看可在「关于/隐私」页重置）。
 */
// 新手教学：一步一步把核心玩法讲透。每步二选一——
//   on: 'drop'/'merge'  等玩家真的做出那个动作才推进（做着学会，不是读完就走）
//   hold: 秒            信息类步骤停留够久自动进下一步（讲清楚即可，不逼玩家操作）
// hl：可选的「指向高亮」，把视线引到本步对应的 UI（目标条 / 道具条 / 暂停键）。
// 走完或点跳过都会 finishTutorial → A.setTutorial(模式) 写 storage，之后该模式不再弹出。
//
// ⚠️ **每个模式各一份**，不能共用一张表：五种模式的玩法、按键、目标全不一样，
// 在方块模式里讲「点屏幕投水果」等于教错人。storage 也按模式分开记（见 adapter）。
// 文案长度上限约 22 个汉字 —— 提示条宽 620px、字号 26px，超了会被裁掉。
const TUTORIAL_BY_MODE = {
  level: [
    { text: '点屏幕任意位置，把水果投下去', arrow: 'drop', on: 'drop' },
    { text: '两个一样的水果碰到一起，会合成更大的', on: 'merge' },
    { text: '顶部是本局分数和本关目标，达标就过关', hold: 4, hl: () => ({ x: WALL_PAD + 10, y: 196, w: 400, h: 54 }) },
    { text: '连着合成 4 次触发狂暴 · 得分 x2 · 不扣次数', hold: 4.5 },
    { text: '底部道具：换果 / 清扫 / 炸弹，卡住了点它救场', hold: 4.5, hl: () => itemBarRect() },
    { text: '点顶部「暂停」能继续 / 重开 / 返回菜单 / 调音量', hold: 4.5, hl: () => pauseRect() }
  ],
  endless: [
    { text: '点屏幕任意位置，把水果投下去', arrow: 'drop', on: 'drop' },
    { text: '两个一样的水果碰到一起，会合成更大的', on: 'merge' },
    { text: '无尽模式没有步数限制，堆到顶才结束', hold: 4.5 },
    { text: '连着合成 4 次触发狂暴 · 得分 x2', hold: 4.5 },
    { text: '底部道具能救场，卡住了就点一个', hold: 4.5, hl: () => itemBarRect() },
    { text: '点顶部「暂停」可以重开或回菜单', hold: 4.5, hl: () => pauseRect() }
  ],
  daily: [
    { text: '每天一局，所有人今天的水果顺序一样', hold: 4.5 },
    { text: '点屏幕任意位置，把水果投下去', arrow: 'drop', on: 'drop' },
    { text: '两个一样的水果碰到一起，会合成更大的', on: 'merge' },
    { text: '成绩进当天榜单，第二天会重新开始', hold: 4.5 },
    { text: '底部道具能救场，别舍不得用', hold: 4, hl: () => itemBarRect() },
    { text: '点顶部「暂停」可以重开这一局', hold: 4, hl: () => pauseRect() }
  ],
  evolve: [
    { text: '按住左边的轮盘左右推，角色就跟着走', hold: 5, hl: () => circleRect(ui.evoStick) },
    { text: '点屏幕任意处向上划，或按「跳」越过障碍', hold: 5, hl: () => circleRect(ui.evoJump) },
    { text: '吃到比自己小的会变强，头顶数字会涨', hold: 4.5 },
    { text: '右边「冲」能撞碎障碍，冷却好了就用', hold: 4.5, hl: () => circleRect(ui.evoDash) },
    { text: '不顺手？暂停 →「调整键位」可拖可缩放', hold: 6, hl: () => pauseRect(), cta: '去调整键位' },
    { text: '吃饱了就过关，小心别撞上大块', hold: 4.5 }
  ],
  block: [
    { text: '左右移动方块，摆到合适的位置', hold: 4.5, hl: () => blockKeyRowRect() },
    { text: '「旋转」换方向，「直落」一下落到底', hold: 4.5, hl: () => blockKeyRowRect() },
    { text: '一行填满就消除，水果会一起结算', hold: 4.5, hl: () => blockBoardRect() },
    { text: '同种水果贴在一起，会整块升级', hold: 4.5 },
    { text: '补满一行再消，得分按叠加次数翻倍', hold: 4.5 },
    { text: '堆到顶就结束，别把中间堵死', hold: 4.5 }
  ]
}

/** 当前模式的教程步骤表；未知模式回落到关卡（不会出现「没教程」的空白） */
function tutorialSteps (mode) {
  const m = mode || state.mode || MODES.LEVEL
  return TUTORIAL_BY_MODE[m] || TUTORIAL_BY_MODE.level
}

/** 圆形 UI（摇杆 / 圆键）→ 它的外接正方形，给 hl 描边用 */
function circleRect (b) {
  if (!b) return null
  return { x: b.x - b.r, y: b.y - b.r, w: b.r * 2, h: b.r * 2 }
}

/** 暂停键矩形（教程高亮用；ui.pause 在还没 layout 时可能是 null） */
function pauseRect () {
  if (!ui.pause) return null
  return { x: ui.pause.x, y: ui.pause.y, w: ui.pause.w, h: ui.pause.h }
}

/** 方块模式的五个虚拟键整行外框 */
function blockKeyRowRect () {
  if (!ui.blockKeys || !ui.blockKeys.length) return null
  const a = ui.blockKeys[0]
  const z = ui.blockKeys[ui.blockKeys.length - 1]
  return { x: a.x - 6, y: a.y - 6, w: z.x + z.w - a.x + 12, h: a.h + 12 }
}

/** 方块模式的棋盘外框 */
function blockBoardRect () {
  const b = ui.blockBoard
  if (!b) return null
  return { x: b.x, y: b.y, w: b.w, h: b.h }
}

function finishTutorial () {
  if (state.tutorial === 0 && state.menuGuide === 0) return
  // 主页引导只有「去关卡模式」这一条链，跳过它 = 关卡模式的新手链走完了。
  // 不能直接用 state.mode：在主菜单上它还是上一局留下的值（可能是无尽/方块），
  // 那样会把「关卡教学已完成」记到别的模式头上，玩家进第 1 关又被教一遍。
  const onlyMenuGuide = state.tutorial === 0 && state.menuGuide > 0
  state.tutorial = 0
  state.tutorialT = 0
  endMenuGuide()
  // 按模式落盘：只记住「这个模式学过了」，其它模式下次进去照样会教
  A.setTutorial(onlyMenuGuide ? MODES.LEVEL : state.mode)
}

/**
 * 教学推进一步：走完最后一步就收尾。
 *
 * 抽成函数是因为推进来源有两条：信息类步骤的 hold 倒计时（update 里）和
 * 玩家点了步骤自带的行动按钮（「去调整键位」）。两处各写一遍「到最后一步要
 * finishTutorial」很容易漏掉一处，漏了的结果就是牌子永远挂在屏幕上。
 */
function advanceTutorialStep () {
  if (state.tutorial <= 0) return
  const steps = tutorialSteps()
  if (state.tutorial >= steps.length) finishTutorial()
  else { state.tutorial++; state.tutorialT = 0 }
}

/**
 * 教学计时：信息类步骤（带 hold）停留够久就自动推进。
 *
 * 三种模式（合成 / 跑跳吃 / 方块）各有一套 update，但教学计时必须是**同一份**——
 * 复制三遍逻辑，改一处忘两处，就会出现「方块模式的教学牌子永远挂着」。
 */
function tickTutorial (dt) {
  if (state.tutorial <= 0) return
  state.tutorialT += dt
  const steps = tutorialSteps()
  const conf = steps[state.tutorial - 1]
  if (conf && conf.hold && state.tutorialT > conf.hold) advanceTutorialStep()
}

/** 跳过（玩家不想看就别拦着他） */
function skipTutorial () { finishTutorial() }

/**
 * 主页引导（进游戏的第一站）。
 *
 * 局内教学挂在对局上，可不少新人连对局都没进去过 —— 所以同意隐私回到
 * 主菜单后，如果这台设备从没完成过教学，先在主页引导他去点「关卡模式」。
 * 两步：欢迎语（停留自动进下一步）→ 呼吸高亮「关卡模式」卡片等玩家真点。
 *
 * 点任何地方都结束引导且**不落盘**：教学还没做，不能写死；玩家随后进
 * 第一关，局内教学会自动接上（startMode 里那段逻辑）。
 * 「跳过」走 finishTutorial —— 整条链都不再出现，语义和局内一致。
 */
const MENU_GUIDE_STEPS = [
  { text: '欢迎！先跟我去「关卡模式」闯第一关', hold: 2.6 },
  { text: '就是这个按钮，点它！', point: 'menuLevel' }
]

/** 主页引导结束（不写 storage —— 教学还没走完，写完玩家就再也学不到了） */
function endMenuGuide () {
  state.menuGuide = 0
  state.menuGuideT = 0
}

/** 底部道具条整体外框（教程第 5 步的指向高亮用） */
function itemBarRect () {
  if (!ui.items || !ui.items.length) return null
  const a = ui.items[0]
  const b = ui.items[ui.items.length - 1]
  return { x: a.x, y: a.y, w: b.x + b.w - a.x, h: a.h }
}

/**
 * 把体力推进到当前时间并回写存档。
 *
 * 只在「关键时刻」调用（启动、开一局、补体力）。主菜单是每帧渲染的，
 * 那里只推进内存里的数值、不落盘 —— 每帧写一次 storage 纯属浪费。
 */
function syncEnergy () {
  const now = A.now()
  state.energy = EN.tick(state.energy, now)
  A.saveEnergy(state.energy)
  return state.energy
}

/**
 * 体力不够时补一次：看完激励视频 +5 点，然后自动开刚才没开成的那一局。
 * 走「增加5点体力」这个独立广告位，和复活位分开统计。
 *
 * 该广告位没配置时 A.showAd 直接放行（等价于免费补），这个行为和复活链一致
 * —— 现在这版不会被广告分支卡住，测试也干净。
 */
function requestEnergyAd () {
  A.showAd('energy', (ok) => {
    const p = state.pendingStart
    state.pendingStart = null
    const now = A.now()
    if (!ok) {
      toast('广告没看完，体力没恢复')
      return
    }
    state.energy = EN.add(state.energy, EN.ENERGY_PER_PLAY, now)
    A.saveEnergy(state.energy)
    AU.play('revive')
    if (p) {
      toast('体力 +' + EN.ENERGY_PER_PLAY + '，开始游戏')
      startMode(p.mode, p.levelIndex)
    }
  })
}

/**
 * 主菜单体力胶囊的「看广告 +5」。
 *
 * 和 requestEnergyAd 的区别：那条是「体力不够、开局被拦下时救急」，
 * 这条是「在菜单里主动补」。两处共用 energy 位，但各自限次：
 * 胶囊补给每天 5 次（ENERGY_AD_MAX），开局救急不占这个额度 ——
 * 不然玩家白天补满 5 次，晚上真开不了局时反而没得看。
 *
 * 只在体力**不足一局**时可点（胶囊文案此时正好写着「看广告 +5」），
 * 体力够的时候点一下就弹广告属于「激励与玩家意图不对应」。
 */
function energyAdLeft () {
  return Math.max(0, ENERGY_AD_MAX - A.getAdCount('energyTop'))
}
function requestEnergyTopUp () {
  if (!A.adEnabled('energyTop')) return
  const now = A.now()
  state.energy = EN.tick(state.energy, now)
  if (state.energy.v >= EN.ENERGY_PER_PLAY) { toast('体力还够玩一局，先玩着'); return }
  if (energyAdLeft() <= 0) { toast('今天的体力补给次数已用完'); return }
  runRewardAd('energyTop', () => {
    if (energyAdLeft() <= 0) return
    A.bumpAdCount('energyTop')
    state.energy = EN.add(state.energy, EN.ENERGY_PER_PLAY, A.now())
    A.saveEnergy(state.energy)
    toast('体力 +' + EN.ENERGY_PER_PLAY + '，可以开一局了')
    AU.play('revive')
  })
}

/**
 * 开一局。
 *
 * 进门前先收 5 点体力（见 src/energy.js）。体力不够就**不进局**，
 * 而是走广告补体力、补完自动开这一局 —— 不能在局内才发现没体力，
 * 那等于让玩家白玩一局才告诉他「其实你玩不了」。
 *
 * 暂停页「重开」、结算页「再来一局」、「下一关」都走这里，所以都算一局、
 * 都收体力，规则统一，没有「重开免费」这种可以刷的口子。
 */
function startMode (mode, levelIndex) {
  // 进对局前一定把原生模板横条摘掉：它盖在 canvas 上层，
  // 留着会挡住局内投放 / 虚拟按键的热区。
  A.hideCustomAd()
  const now = A.now()
  state.energy = EN.tick(state.energy, now)
  if (!EN.canPlay(state.energy, now)) {
    state.pendingStart = { mode: mode, levelIndex: levelIndex }
    requestEnergyAd()
    return
  }
  state.energy = EN.spend(state.energy, now)
  A.saveEnergy(state.energy)
  // 累计开局数 +1：只有真正开打了才算一局（体力不足被拦下的那一次不算）。
  // 「添加到我的小程序」的引导靠它判断时机，见 maybeAskAddToMyMiniProgram。
  state.plays = A.bumpPlays()

  state.mode = mode
  if (mode === MODES.LEVEL) state.levelIndex = levelIndex || 0
  if (mode === MODES.DAILY) RNG.seed(seedOfDate())
  else RNG.seed(null)
  restart()
  // 开局提示：tip 字段以前是死数据（从没被读出来过），现在开场摆到局内。
  // 第 2 关的 tip 就是狂暴触发条件，等于在局内再讲一遍规则。
  // ⚠️ 教学激活时不能再弹 tip：教学第 2/3 步讲的正是「合成 + 狂暴」，
  // 和 tip 一字不差地重复，两块牌子同时砸脸上是灾难。
  //
  // **每个模式各教一次**（storage 按模式分开记）：玩家在关卡学过投放，
  // 不等于会在跑跳吃里走路、在方块模式里旋转。老存档里 `merge_tutorial=1`
  // 仍然只让**关卡模式**跳过教学，其余四个模式第一次进照样会教。
  state.tutorial = A.getTutorial(mode) ? 0 : 1
  state.tutorialT = 0
  if (mode === MODES.LEVEL) {
    if (state.tutorial > 0) {
      toast('跟着下面的提示走一遍就会玩了')
    } else {
      const t = LEVELS[state.levelIndex] && LEVELS[state.levelIndex].tip
      if (t) toast('第 ' + (state.levelIndex + 1) + ' 关 · ' + t)
    }
  } else if (mode === MODES.EVOLVE) {
    // 键位可自定义这件事必须自己说出来：藏在暂停面板里等于没有。
    // 教学期间由第 5 步专门讲（还带「去调整键位」直通按钮），不再弹 toast 抢位置。
    if (state.tutorial === 0) toast('不顺手？暂停里可调整键位')
  } else if (mode === MODES.BLOCK) {
    // 方块模式的教学第 3 步讲的就是「一行填满就消」，这句 toast 只在学完之后补一次
    if (state.tutorial === 0) toast('左右摆好，凑满一行就消掉')
  }
}

/**
 * 道具条初始化。
 *
 * ⚠️ 这里从「每局重新发一次」改成了「每局至少这么多」。
 * 旧写法直接 `state.items = { ...cfg.items }`，意味着每局都白送一遍基础道具，
 * 那么签到/关卡奖励发的道具就**没有任何意义**（领了也不比不领多）。
 * 现在道具是持久库存：开局先把它补足到本关基础值，奖励给的额外数量可以真正叠上去。
 *
 * 语义上玩家能感知到的说法是：「每局保底 2 换果 / 1 清扫 / 1 炸弹，
 * 奖励拿到的会额外加上去，用掉就没了」——这句话已写进「关于」页。
 */
function refreshItems (cfg) {
  const base = {
    swap: (cfg.items.swap || 0) + perks().extraSwap,
    sweep: cfg.items.sweep || 0,
    bomb: cfg.items.bomb || 0
  }
  const inv = state.inv
  for (const k of Object.keys(base)) {
    inv.items[k] = Math.max(inv.items[k] || 0, base[k])
  }
  A.saveInventory(inv)
  state.items = { swap: inv.items.swap, sweep: inv.items.sweep, bomb: inv.items.bomb }
}

function restart () {
  world.bodies.length = 0
  world.pending.length = 0
  const cfg = currentCfg()
  if (state.mode === MODES.DAILY) RNG.seed(seedOfDate())

  state.score = 0
  state.phase = 'playing'
  state.reviveUsed = 0
  // 每局的广告翻倍 / 道具补给 / 补咬 / 追加复活都重新可用；本局发券计数也归零，
  // 否则上一局的券会被拿到下一局结算页再翻一次。
  state.roundTickets = 0
  state.clearAdUsed = false
  state.itemAdCount = 0
  state.reviveAdUsed = 0
  state.biteAdCount = 0
  state.resultList = null      // 上一局的榜单快照作废，下一局进结算时重算
  // 只有关卡限步；无尽 / 每日是比谁活得更久，不能限
  state.movesLeft = state.mode === MODES.LEVEL ? (cfg.moves || 0) : 0
  state.settleLeft = 0
  state.goalReached = false
  state.justUnlocked = 0
  state.justReward = null      // 上一局的通关奖励文案作废，别在新一局的结算页冒出来
  state.loseReason = 'dead'
  // 进化模式有独立的世界（玩家 + 掉落物），不复用合成模式的那套 body
  if (state.mode === MODES.EVOLVE) {
    // 装备的技能在这里注入世界。skills.js 保证装备位只指向已解锁的技能，
    // 所以这里不用再校验一遍「解锁没解锁」。
    // 护罩层数要单独算（库存里的 shieldLv 是 1~5，且只有装了护罩技能才有意义）。
    state.evo = EV.create(EVOLVE_WORLD_W, ground, {
      active: state.inv.active,
      passive: state.inv.passive,
      ultra: state.inv.ultra,
      // 三个装备位各自的碎片等级：升级在奖励中心用碎片买，这里只把结果带进局内。
      // 不传的话局内会按 1 级算 —— 玩家花了碎片却没变强，是最伤的一种 bug。
      lvA: SK.skillLvOf(state.inv, state.inv.active),
      lvP: SK.skillLvOf(state.inv, state.inv.passive),
      lvU: SK.ultraLvOf(state.inv, state.inv.ultra),
      shieldLv: SK.shieldLvOf(state.inv),
      // 王耀水晶增幅：把已激活的增幅（仅作用于进化模式）带进局内。
      // 不传的话局内这些永久被动不会生效 —— 玩家花了水晶却没变强，是最伤的一种 bug。
      bless: SK.blessFlagsOf(state.inv)
    })
    state.evoBest = 0
    state.evoMaxAwaken = 0
    state.evoMaxChain = 0
    state.evoWagerUsed = 0
    state.evoDiedWager = false
    state.evoDiedRoll = false
    state.skyBanner = null
    state.chainFlash = 0
    state.chainPop = null
    state.evoWagerPulse = false
    state.evoTopLevel = 0
    state.evoDashCount = 0
    state.evoEaten = 0
    // 手指表也要清：否则上一局按住的手指会被当成新一局还按着
    clearEvoPointers()
    // 观感状态也要一起清：不清的话重开时镜头会从上一局的终点「飞」回来，
    // 扬尘粒子也会挂在新场地上
    state.evoCamX = null
    state.evoDust.length = 0
    state.evoShake = 0
    state.evoRunDustT = 0
    state.evoLandRing = 0
  } else {
    state.evo = null
  }
  // 方块模式：棋盘独立于水果世界，开局新建一副。
  // 必须在这里清空（而不是进模式时判断 null），否则「再来一局」会接着上一局的残局。
  if (state.mode === MODES.BLOCK) {
    state.block = BL.create()
    state.blockLines = 0
    state.blockBites = state.block.bites
    state.blockCombo = 0
    state.blockRage = 0
    state.blockBiteFx = 0
    state.blockMerges = 0
    state.mergeFx.length = 0
  } else {
    state.block = null
    state.blockCombo = 0
    state.blockRage = 0
    state.blockBites = 0
  }
  state.blockHold = null
  state.pausedFrom = null
  state.entry = null
  state.current = nextFruit()
  state.next = nextFruit()
  state.pops = []
  state.blasts = []
  state.particles = []
  state.merges = []
  state.comboFlash = 0
  state.evoBanner = null
  state.overBanner = null
  state.evoPop = 0
  // 死亡演出状态也要清：不清的话重开时玩家是隐形的（演出计时还挂着），
  // 而且残留的计时一到就会把新的一局直接判死。
  state.evoDeathT = 0
  state.evoDeathAt = null
  state.combo = 0
  state.comboTimer = 0
  state.maxCombo = 0
  state.rage = 0
  state.rageCd = 0
  state.rageCount = 0
  state.rageDrops = 0
  state.dangerLeft = 0
  state.lastDrop = 0
  state.nick = A.getNick()
  // 方块模式不用道具：刷道具会白送库存，也会让「每局保底」的语义失真
  if (state.mode !== MODES.BLOCK) refreshItems(cfg)
  // 必须用 RNG 而不是 Math.random：每日挑战要求同种子下一切可复现，
  // 用真随机会让同一天的任务不一致，也会破坏模拟的可复现性
  const pool = state.mode === MODES.EVOLVE
    ? EVO_QUESTS
    : QUESTS.filter((q) => !q.minLevel || (cfg.maxLevel || 0) >= q.minLevel)
  state.quest = pool[Math.floor(RNG.random() * pool.length)]
  state.questDone = false
  state.lastStars = 0
  state.madeCount = new Array(FRUITS.length).fill(0)
  state.maxLevelMade = 0
  state.bombKills = 0
  state.usedBombItem = false

  // 无尽阶段里程碑：每局从第 1 阶、目标 ENDLESS_STAGE_BASE 起步
  state.stage = 1
  state.stageGoal = ENDLESS_STAGE_BASE
  state.stageDropsLeft = ENDLESS_STAGE_DROPS
  state.softFail = false
  state.stageBanner = 0
  // 本局已发出的升阶券数（单局封顶，见 checkStage）
  state.stageTickets = 0
  // 本局是否已发过「每日挑战完成」奖励。挂在 state 上而不是库存里：
  // 它只需要保证「一局只发一次」，跨局由 pushDaily 的入榜本身挡着
  state.dailyTicketsGiven = false
  // 抽奖结果浮层：换局时清掉，否则上一局的十连结果会挂在新局面板上
  state.gachaPop = null
}

function toMenu () {
  // 只有「一局结束 / 暂停退出」回菜单才算局间停顿；启动首屏走 acceptHealth→toMenu
  // 不能弹插屏（官方明确禁止启动首屏广告），从奖励中心关闭回来也不弹。
  const fromGame = state.phase === 'dead' || state.phase === 'clear' ||
                   state.phase === 'playing' || state.phase === 'pause' ||
                   state.phase === 'result'
  A.hideCustomAd()
  state.phase = 'menu'
  // 抽奖结果浮层跟着一起清。当前路径上它已经被点掉了，但浮层一旦残留就吃掉
  // 所有点击（那是它的职责），整个界面会看起来「点了没反应」—— 兜住它。
  state.gachaPop = null
  // 今日最好分只在进菜单/日更时算一次：原来写在 renderMenu 里，等于每帧
  // 读一次 Storage 再 JSON.parse 一遍（60 次/秒），纯属浪费。
  state.dailyBest = todayBest()
  RNG.seed(null)
  // 进主菜单后预热所有激励位：用户下次点复活/体力/抽奖等入口时即点即放，
  // 避免「点下去才去拉广告」导致的 75% 加载失败。浏览器环境直接 no-op。
  A.preloadRewardedAds()
  // 局内教学状态跟着对局一起结束：回菜单时若还挂着「第 3/6 步」，
  // 下一步点「跳过」会把「关卡教学已完成」记到别的模式头上（state.mode 是上一局的值）。
  // 这里不写 storage —— 没走完的教学下次进同一个模式重头讲，是想要的行为。
  state.tutorial = 0
  state.tutorialT = 0
  // 主页引导：没完成过教学的设备，一回主菜单就开始引导他去关卡模式。
  // 教程做完（storage 写了）就再也不出现；从对局返回菜单同理。
  // 读的是 level（不传参）—— 主页引导只指向关卡模式，别的模式学没学过与它无关。
  state.menuGuide = A.getTutorial() ? 0 : 1
  state.menuGuideT = 0
  // 「添加到我的小程序」引导：放在这里而不是启动时 ——
  // 每局结束回菜单是玩家情绪最好（刚玩完）也最可能停留的时刻，
  // 启动画面则刚好在健康忠告和协议页之后，连着三层浮层必然被跳过。
  // 邀请奖励结算放在「添加我的小程序」之前：后者会弹原生 modal，
  // 先到账的 toast 才不会被那个弹窗盖掉。
  claimInviteRewards()
  maybeAskAddToMyMiniProgram()
  // 局间插屏：三重频控在 adapter 里（启动≥60s / 距上次激励≥30s / 间隔≥3min）。
  // 拉不到广告静默跳过，绝不阻塞玩家返回菜单。
  if (fromGame) A.showInterstitial()
}

// ---------- 暂停 / 退出 ----------
/**
 * 暂停。切后台、点暂停按钮都会走这里。
 * 只有 playing 能暂停，其他界面本来就是静止的。
 */
function pauseGame () {
  if (state.phase !== 'playing') return false
  // 暂停面板的按钮数随模式变（进化模式多一个「调整键位」），进面板前重算一次布局
  layout()
  // 清掉局内提示：toast 就画在「已暂停」标题的位置上，不停下来会叠成一团乱字
  state.toastLife = 0
  // 松开所有虚拟键。这是双指玩法下的真 bug：左手按着方向、右手点暂停进面板后，
  // 左手抬起不会复位 evoInput（touchUp 里有 isEvolvePlaying 守卫，暂停中不成立），
  // 于是恢复游戏的瞬间角色会自己朝那个方向一直跑，玩家以为按键卡死了。
  // 现在手指表也一起清，从根上杜绝「暂停后残留按住」。
  clearEvoPointers()
  state.pausedFrom = 'playing'
  state.volDrag = null      // 进面板时清掉，避免上一次拖拽残留
  state.phase = 'pause'
  // 每次进暂停页都算「新的一页」：玩家上一次关掉的那条横条不该永久拉黑
  // —— 不清的话，他在第一局关过一次，后面几十局暂停都不会再出现，等于白丢曝光；
  // 但同一页里关掉后必须保持关着（adapter 的 closed 记忆），这是两件事。
  A.resetCustomAdClosed()
  return true
}

/** 继续。必须重置时钟，否则暂停的那几十秒会被当成一帧灌进物理里 */
function resumeGame () {
  if (state.phase !== 'pause') return false
  state.phase = 'playing'
  state.pausedFrom = null
  state.volDrag = null
  lastTime = A.now()
  return true
}

/** 中途退出前先结账：本局分数要进排行榜，不能白玩 */
function settleCurrent () {
  settleQuest()
  pushBoard()
  pushDaily()
  saveBestIfNeeded()
  // 日常任务的「单局拿到 N 分」是取最大值型：中途退出也算，
  // 否则「打了 2900 分然后被杀」这种局等于完全白费
  bumpDailyMax('score', state.score)
  A.saveBoard(state.board)
}

/**
 * 退出小游戏。
 * 微信要求游戏内提供明确的退出入口，不能只靠右上角胶囊，这里的
 * 「暂停 → 退出游戏」就是那个入口；退出前弹二次确认防误触。
 */
function quitGame () {
  if (state.phase === 'playing' || state.pausedFrom === 'playing') settleCurrent()
  A.exitGame()
}

function confirmQuit () {
  A.showModal({
    title: '退出游戏',
    content: '确定退出「' + A.GAME_NAME + '」吗？本局成绩会先保存。',
    onOk: quitGame
  })
}

// ---------- 键位自定义（进化模式） ----------
/**
 * 进入键位编辑。
 * 只能从暂停面板进：那时物理已经冻结，编辑时不会有人在跑，
 * 也就完全不用在 update 里为编辑态写特例。
 */
function enterKeyEdit () {
  // 只允许「进化模式 + 暂停中」进入：其他模式没有虚拟键，游戏中进入则会边跑边调
  if (state.phase !== 'pause' || state.mode !== MODES.EVOLVE) return false
  clearEvoPointers()
  state.evoKeyEdit = { drag: null }
  state.phase = 'keyedit'
  return true
}

/** 退出编辑：落盘 + 回到暂停面板（不是回游戏，避免「刚调完键位就开局」） */
function exitKeyEdit () {
  if (state.phase !== 'keyedit') return false
  commitEvoKeys()
  state.evoKeyEdit = null
  state.phase = 'pause'
  return true
}

/**
 * 恢复默认键位：连存储一起抹掉，下次启动仍是默认布局。
 * 故意不弹 toast —— toast 画在 y≈200~270，正好压在编辑页标题上；
 * 而且按键「啪」地跳回默认位置本身就是最直接的反馈。
 */
function resetEvoKeys () {
  evoKeys = null
  A.saveEvoKeys(null)
  layout()
}

/** 整体放大 / 缩小按键（不同手型的手机，靠这个不用改位置也能用） */
function scaleEvoKeys (step) {
  const cur = evoKeys ? clampNum(evoKeys.scale, EVO_KEY_SCALE_MIN, EVO_KEY_SCALE_MAX, 1) : 1
  const next = Math.round(Math.max(EVO_KEY_SCALE_MIN, Math.min(EVO_KEY_SCALE_MAX, cur + step)) * 100) / 100
  if (next === cur) return false
  if (!evoKeys) evoKeys = { scale: 1 }
  evoKeys.scale = next
  clampEvoButtons()
  commitEvoKeys()
  return true
}

/** 拖拽中：把按键挪到落点（夹取保证不越界，任何时候都拖得回来） */
function moveEvoKey (key, x, y, dx, dy) {
  const b = evoBtn(key)
  if (!b) return
  b.x = x - dx
  b.y = y - dy
  // 摇杆半径和圆键差一倍，夹取规则也不同（还要避开 ultra 键），分开处理
  if (key === 'stick') clampEvoStick()
  else clampEvoButtons()
}

// ---------- 弹出面板（关于 / 好友榜 / 隐私） ----------
function openPanel (name) {
  state.prevPhase = state.phase === name ? state.prevPhase : state.phase
  state.phase = name
  // 每进一次页面，都允许原生模板重新出现一次（上一页里玩家亲手关掉过就关掉过）
  A.resetCustomAdClosed()
  // 原生模板只落在「这一页真的有留白」的位置：换页 / 换页签都会重新算一次，
  // 算不出空位就收起。位置由 game 这层给，adapter 只负责换算与重建实例。
  syncCustomAd()
}

function closePanel () {
  const from = state.phase
  const back = state.prevPhase || 'menu'
  state.phase = back
  state.prevPhase = null
  // 同上：浮层的职责是吃掉所有点击，一旦残留到别的界面就是「全面失灵」
  state.gachaPop = null
  A.hideCustomAd()
  // 面板 → 主菜单是「自然停顿点」：奖励中心 / 关于 / 好友 / 选关 / 反馈，
  // 点返回的这一刻玩家已经离开内容、还没开始下一局，插一次屏不打断任何操作。
  // 「首通奖励」页例外地也算一个停顿点：它是每关通关后才会打开的一次性清单，
  // 看完退回选关时这一关已经结束，插屏落在关卡之间而不是关卡中。
  // 频控仍在 adapter（启动≥60s / 距上次激励≥30s / 同屏间隔≥3min），连点也不会连弹。
  if (back === 'menu' || from === 'levelrewards') A.showInterstitial()
}

// ---------- 奖励中心：装备 / 兑换 / 抽奖 / 签到 / 任务 ----------
/**
 * 装备或卸下技能。
 * 同一类（主动/被动）只能装一个：点已装备的 = 卸下，点别的 = 换上。
 * 这个「点一下切换」的交互刻意不做二次确认 —— 换技能是零成本的试错，
 * 加确认框只会让玩家懒得试，那 6 个技能就白设计了。
 */
function toggleSkill (skill) {
  if (!skill) return
  if (!SK.hasSkill(state.inv, skill.id)) {
    toast('通关第 ' + skillLevelOf(skill.id) + ' 关即可解锁')
    return
  }
  const slot = skill.kind === 'active' ? 'active' : 'passive'
  if (state.inv[slot] === skill.id) {
    state.inv[slot] = ''
    toast('已卸下「' + skill.name + '」')
  } else {
    state.inv[slot] = skill.id
    toast('已装备「' + skill.name + '」')
  }
  A.saveInventory(state.inv)
}

/** 某个技能是第几关的奖励（解锁提示用）。找不到就返回空串 */
function skillLevelOf (id) {
  for (let i = 0; i < SK.LEVEL_REWARDS.length; i++) {
    if (SK.LEVEL_REWARDS[i].skill === id) return String(i + 1)
  }
  return '?'
}

/** 装备或卸下终极技能。同一个槽，点已装备的 = 卸下 */
function toggleUltra (sk) {
  if (!sk) return
  if (!SK.hasUltra(state.inv, sk.id)) {
    toast('需要 ' + sk.cost + ' 个王耀水晶，去奖盘抽')
    return
  }
  if (state.inv.ultra === sk.id) {
    state.inv.ultra = ''
    toast('已卸下「' + sk.name + '」')
  } else {
    state.inv.ultra = sk.id
    toast('已装备「' + sk.name + '」')
  }
  A.saveInventory(state.inv)
}

/**
 * 用碎片给一个普通技能升级。
 *
 * 只花在**已经拥有**的技能上：解锁仍然靠通关，碎片买不到新技能 ——
 * 否则「通关拿到技能」这条线就没意义了，玩家会只想抽碎片。
 */
function upgradeSkill (sk) {
  if (!sk) return
  const res = SK.upgradeSkill(state.inv, sk.id)
  if (!res.ok) {
    if (res.reason === 'locked') toast('先通关第 ' + skillLevelOf(sk.id) + ' 关解锁「' + sk.name + '」')
    else if (res.reason === 'max') toast('「' + sk.name + '」已经满级了')
    else if (res.reason === 'poor') toast('技能碎片不够，还差 ' + (res.need - state.inv.shard) + ' 片')
    return
  }
  A.saveInventory(state.inv)
  state.rewardPop = { text: '🧩 「' + sk.name + '」升到 Lv.' + res.lv + ' · ' + (sk.growth || ''), life: 3.4 }
  toast('「' + sk.name + '」Lv.' + res.lv)
  A.vibrate('medium')
}

/** 用终极碎片给一个终极技能升级（规则同 upgradeSkill） */
function upgradeUltra (sk) {
  if (!sk) return
  const res = SK.upgradeUltra(state.inv, sk.id)
  if (!res.ok) {
    if (res.reason === 'locked') toast('还没有「' + sk.name + '」，先用王耀水晶兑换')
    else if (res.reason === 'max') toast('「' + sk.name + '」已经满级了')
    else if (res.reason === 'poor') toast('终极碎片不够，还差 ' + (res.need - state.inv.ushard) + ' 片')
    return
  }
  A.saveInventory(state.inv)
  state.rewardPop = { text: '🔮 「' + sk.name + '」升到 Lv.' + res.lv + ' · ' + (sk.growth || ''), life: 3.4 }
  toast('「' + sk.name + '」Lv.' + res.lv)
  A.vibrate('heavy')
}

/** 花王耀水晶兑换终极技能。水晶是稀有货币，所以这一步给足反馈 */
function exchangeUltra (sk) {
  if (!sk) return
  const res = SK.buyUltra(state.inv, sk.id)
  if (!res.ok) {
    if (res.reason === 'already') toast('已经拥有「' + sk.name + '」了')
    else if (res.reason === 'poor') toast('王耀水晶不够，还差 ' + (res.need - state.inv.crystal) + ' 个')
    return
  }
  A.saveInventory(state.inv)
  state.rewardPop = { text: '💎 兑换成功 · 终极技能「' + sk.name + '」', life: 3.4 }
  toast('已兑换并装备「' + sk.name + '」')
  A.vibrate('heavy')
}

/**
 * 花王耀水晶激活一个**永久**增幅（仅作用于进化 / 跑跳吃模式，见 SK.CRYSTAL_BLESS）。
 * 与终极技能的区别要在这里说清：终极技能是局内的「手段」，增幅是小球的「底子」，
 * 激活后每一局进化模式自动生效、不占技能槽、不抢冷却 —— 所以它不该被再点一次扣掉水晶。
 */
function activateBless (b) {
  if (!b) return
  const res = SK.buyBless(state.inv, b.id)
  if (!res.ok) {
    if (res.reason === 'already') toast('已经激活「' + b.name + '」了')
    else if (res.reason === 'poor') toast('王耀水晶不够，还差 ' + (res.need - state.inv.crystal) + ' 个')
    return
  }
  A.saveInventory(state.inv)
  state.rewardPop = { text: '💎 激活成功 · ' + b.name + '（进化模式常驻）', life: 3.4 }
  toast('已激活「' + b.name + '」')
  A.vibrate('heavy')
}

/**
 * 一种抽法。n = 抽几次，pay = 'ticket' | 'tickets10'。
 *
 * 扣费在调 SK.drawGacha **之前**，且严格校验余额 ——
 * 先抽后扣会让「余额不足时靠连点白拿」变成可能。
 * 结果立刻写盘：揭示动画只是表演，玩家在这期间杀掉进程不该丢奖励。
 */
function doGacha (n, pay) {
  const inv = state.inv
  // 'free' 只由「看广告免费单抽」传入：不扣任何券，且强制只抽 1 张，
  // 防止调用方笔误写成 doGacha(10, 'free') 白送十连。
  if (pay === 'free') n = 1
  if (pay === 'tickets10') {
    if (inv.tickets10 <= 0) { toast('没有十连券，去签到或奖盘里攒'); return }
    inv.tickets10--
  } else if (pay !== 'free') {
    if (inv.ticket < n) { toast('抽奖券不够，通关 / 签到 / 日常任务都能拿'); return }
    inv.ticket -= n
  }
  // 用真实随机（不是 RNG），否则同一局里连抽会抽到同一串结果
  const res = SK.drawGacha(inv, n, Math.random)
  A.saveInventory(state.inv)
  // 抽到的东西立刻反映到本局道具条上：玩家从对局直接进奖励中心时数字也应该是新的
  for (const k of Object.keys(res.added.items)) {
    if (state.items[k] !== undefined) state.items[k] += res.added.items[k]
  }
  state.gachaPop = { results: res.results, added: res.added, t: 0 }
  state.rewardPop = null
  // 传说和史诗的震动要能区分开：盲抽本来就靠这些反馈撑住体验
  let hasLegend = false
  let hasEpic = false
  for (const r of res.results) {
    if (r.tier === 'legend') hasLegend = true
    else if (r.tier === 'epic') hasEpic = true
  }
  // 十连是一次翻 10 张，逐张播会糊成一片；只按本次最高稀有度给一声，
  // 分量足够、又不吵。等级越高音越多越长（见 audio.js 的 gacha）。
  let topTier = 'common'
  const order = ['common', 'uncommon', 'rare', 'epic', 'legend']
  for (const r of res.results) {
    if (order.indexOf(r.tier) > order.indexOf(topTier)) topTier = r.tier
  }
  AU.play('gacha', { tier: topTier })

  if (hasLegend) A.vibrate('heavy')
  else if (hasEpic) A.vibrate('medium')
  else   A.vibrate('light')
}

// ---------- 激励广告：奖盘 / 结算 / 道具三个位的奖励链 ----------
/**
 * 统一包一层「看完才发奖」：播广告期间把 phase 锁成 'ad' 挡住输入，
 * 否则玩家能在广告底下继续抽奖 / 投水果。回调里先还原 phase 再发奖。
 *
 * 非微信环境或该场景没填 ID 时 showAd 同步 fire(true)，onDone 立即执行、
 * phase 不变 —— 浏览器预览与逻辑测试都不会被广告分支污染。
 */
function runRewardAd (scene, onDone) {
  if (state.phase === 'ad') return false
  const back = state.phase
  const playing = A.showAd(scene, (ok) => {
    state.phase = back
    if (!ok) { toast('广告没看完，没有获得奖励'); return }
    onDone()
  })
  if (playing) state.phase = 'ad'
  return playing
}

/** 免费单抽每天 5 次，按自然日计数（key 带日期，跨天自动归零） */
const GACHA_AD_MAX = 5
/**
 * 一局内「看广告追加」的总闸门。
 *
 * 这几条不是随手写的数字，它们是**玩家能感知到的上限**：
 *   · REVIVE_AD_MAX  每局多给 1 次复活（含方块模式清底 3 行）——
 *     无限复活会把「堆到顶」这个失败条件彻底取消；
 *   · ITEM_AD_MAX    每局道具补给 2 次（原 1 次）——
 *     道具是局内资源，补给太多次等于把道具系统废掉；
 *   · BITE_AD_MAX    方块模式「再吃一小口」每局补 2 次（原有 3 次）——
 *     这一条最容易变成「无限免死」，所以压得比道具更紧；
 *   · QUEST_AD_MAX   每日任务双倍每天 2 次（正好两个任务各一次）；
 *   · ENERGY_AD_MAX  主菜单体力补给每天 5 次（= 一局半的体力）。
 * 写在这里而不是散落在各函数里：改数值时一眼能看到「一组广告上限」的全貌。
 */
const REVIVE_AD_MAX = 1
const ITEM_AD_MAX = 2
const BITE_AD_MAX = 2
const QUEST_AD_MAX = 2
const ENERGY_AD_MAX = 5

/**
 * 原生模板广告的「留白带」。
 *
 * 原生模板是盖在 canvas 上层的原生视图，位置按屏幕像素钉死、不跟 canvas 变换走。
 * 所以能放它的前提不是「这块看起来空」，而是「这块**确实**没有正文、没有按钮」，
 * 否则轻则压住说明文字，重则把「返回」整颗吃掉（玩家直接出不去）。
 *
 * 判据全部取自 layout() 算好的 ui，不写死像素：
 *   · 正文底   = 当前页最后一行的基线（奖励中心七个页签各不相同）；
 *   · 返回键顶 = ui.closePanel / ui.rwBack 的上边；
 *   · 中间扣掉间距后不足 AD_BAND_MIN 就**不显示** —— 宁可不放，也不压字。
 *
 * AD_BAND_MIN 取 205 逻辑像素：原生模板的高度不是我们能给的（只给 left/top/width），
 * 720 设计宽下实测 235~253 高（≈0.35），**并且只会从 top 往下长**。
 * 好友榜那条横条压掉「返回」就是因为它：带子只留了 202，模板却长到 250+。
 *
 * 现在两头一起收：adapter 按带高把宽度收窄（AD_H_RATIO），这里再把门槛抬到
 * 「最窄的模板也装得下」（280pt ÷ 0.36 ≈ 205）。两头都收才敢说不会压按钮。
 */
const AD_BAND_MIN = 205
const AD_BAND_GAP = 12
/**
 * 关键按钮之上额外多让出来的距离。
 *
 * 首页（健康忠告）只有一个可点目标「我已知晓，开始游戏」，玩家闭着眼往下一戳也是它；
 * 横条要是压在按钮下沿 12 处，手指稍偏就点到广告 —— 这正是《微信小游戏运营规范》
 * 里「诱导误触 / 广告遮挡功能按钮」那条驳回项。所以这一页的按钮下沿再额外让 20，
 * 净空 32 才开始放广告。别的页面按钮多、玩家会看，仍走统一的 12。
 */
const AD_BAND_HIT_GAP = 32
const AD_BAND_PAGES = {
  // 主菜单那条不是「本来就空着的缝」，是 layout 把内容整体上移让出来的（见 MENU_LIFT）。
  // 加载页是「整页可点 + 只留提示行」，底部那块空地正好摆一条（见 adBandLoading）。
  health: 1, rewards: 1, levels: 1, friends: 1, feedback: 1, about: 1, pause: 1, menu: 1,
  loading: 1
}
/**
 * 允许放「顶部一条」的页面。
 *
 * 暂停页不在里面：它上半屏是冻结的对局 HUD，HUD 下面还压着一条新手教学条，
 * 教学条底边到面板标题之间在 1334 时只剩 -32~104（合成模式教学条本身就压在
 * 「已暂停」上），1624 长屏也只有 79~113 —— 全都低于 AD_BAND_MIN。
 * 硬塞进去就是拿横条盖教学文案，新玩家第一次暂停就看不到指引。
 * 所以暂停页只有底部一条（那块是真空的，长屏 362~452）。
 */
const AD_BAND_TOP_PAGES = {
  health: 1, rewards: 1, levels: 1, friends: 1, feedback: 1, about: 1
}

/** 当前页最后一行的基线（找不到返回 0） */
function pageContentBottom (page) {
  const cy = logicHeight / 2
  if (page === 'health') {
    // 首页：按钮下沿即正文底，再多扣一个「防误触」的额外净空（见 AD_BAND_HIT_GAP）。
    if (!ui.healthOk) return 0
    return ui.healthOk.y + ui.healthOk.h + (AD_BAND_HIT_GAP - AD_BAND_GAP)
  }
  if (page === 'menu') {
    // 卡片下面那行玩法提示就是正文底。引导条 / 新手礼包开着时不放：
    // 引导条是 88 高的深色条，正好落在这条带上（它贴第一行入口上方），
    // 广告是原生层、盖在 canvas 之上 —— 放上去就是「广告把引导文案吃了」。
    if (state.menuGuide > 0 || state.newbiePop) return 0
    return ui.menuHintBottom || 0
  }
  if (page === 'loading') {
    // 加载页没有按钮了（2026-11-09）：提示行就是正文底。没排过版时给 0，整条不放。
    return ui.loadHintBottom || 0
  }
  if (page === 'levels') return ui.levelsNote2 + 8
  if (page === 'about') return ui.about.lastText + 10
  if (page === 'feedback') return cy + 300 + 8
  if (page === 'friends') {
    if (!ui.subBtn) return 0
    // 订阅过的人这里不是按钮而是一行状态字（基线 subBtn.y+46），高度差很多：
    // 一律按按钮高算，未订阅时留白带会从按钮下沿开始。
    return ui.subBtn.y + (A.subscribeState() === '' ? ui.subBtn.h : 56) + 8
  }
  if (page === 'rewards') return rewardsContentBottom()
  // 暂停页：提示行之下的帧率自检行是最后一笔（基线 hintY+34，20px 字），
  // 再往下到安全区上沿整块是空的 —— 长屏 362~452、1334 时 193~283。
  if (page === 'pause') return pauseHintY() + 34 + 6
  return 0
}

/**
 * 奖励中心七个页签各自的最后一行。
 * 内容长度差得远（兑换页只到输入框下方，特效页的卡片能铺到屏幕底部），
 * 统一按某个固定值算，必然有页签被压字。
 */
function rewardsContentBottom () {
  const cy = logicHeight / 2
  const tab = state.rewardTab
  if (tab === 'gacha') return Math.min(cy + 202, ui.rwBack.y - 34) + 10
  if (tab === 'skill') {
    const lastSkill = ui.rwSkills[ui.rwSkills.length - 1]
    const lastUltra = ui.rwUltras[ui.rwUltras.length - 1]
    return Math.max(lastSkill.y + lastSkill.h, lastUltra.y + lastUltra.h) + 46
  }
  if (tab === 'fx') {
    const cells = ui.rwFxGrids[state.rewardFxTab === 'devour' ? 'devour' : 'merge'] || []
    const last = cells[cells.length - 1]
    return last ? last.y + last.h + 16 : 0
  }
  if (tab === 'bless') {
    const last = ui.rwBless[ui.rwBless.length - 1]
    return last ? last.y + last.h + 40 : 0
  }
  if (tab === 'checkin') {
    const cells = state.checkinTab === 'month' ? ui.rwCheck30 : ui.rwCheck7
    const last = cells[cells.length - 1]
    return last ? last.y + last.h + 16 : 0
  }
  if (tab === 'quest') {
    // 两张任务卡下面还有一行汇总说明（cy + 236），只按卡片底边算会把它压住
    const last = ui.rwQuests[ui.rwQuests.length - 1]
    return Math.max(last.y + last.h, cy + 236) + 12
  }
  if (tab === 'redeem') return ui.redeemOk.y + ui.redeemOk.h + 30
  return 0
}

/**
 * 主菜单的横条：卡片底下那条，**垂直居中**在空档里。
 *
 * 为什么居中而不是像其它页那样贴着正文顶对齐：这一段不是「返回键上方剩下的空白」，
 * 而是 layout 用 MENU_LIFT 撑出来的固定带（16:9 约 240，长屏能到 290+）。
 * 顶对齐会让横条孤零零吊在上面、下面空一大片；居中后上下留白相等，像排好版的。
 *
 * 高度只取 MENU_AD_H（模板刚好装下），不铺满空档：模板高度是微信那边自适应的，
 * 我们给的矩形只是「允许落在这里」，给多高都不会把广告拉高，只会让自己误判。
 */
function adBandMenu () {
  const bottom = pageContentBottom('menu')
  if (!bottom || !ui.menuFriend) return null
  const top = bottom + AD_BAND_GAP
  const space = ui.menuFriend.y - AD_BAND_GAP - top
  if (space < AD_BAND_MIN) return null
  const h = Math.min(space, MENU_AD_H)
  return { x: 15, y: Math.round(top + (space - h) / 2), w: DESIGN_WIDTH - 30, h }
}

/**
 * 加载页的横条：**贴着底部安全区**摆，而不是从正文底往下顶。
 *
 * 这一页没有返回键、也没有别的功能入口（整页可点，点哪儿都进游戏），提示行底下
 * 到安全区之间是一整块空地。模板高度不归我们管（720 宽约 259），余量就该留在上方 ——
 * 顶对齐会变成「广告吊在提示行下面、底下空一大片」，玩家截图里圈的就是那块空。
 */
function adBandLoading () {
  const content = pageContentBottom('loading')
  if (!content || !ui.load) return null
  const floor = logicHeight - safeBottom - AD_BAND_GAP
  const space = floor - (content + AD_BAND_GAP)
  if (space < AD_BAND_MIN) return null
  const h = Math.min(space, AD_FULL_H)
  return { x: 15, y: Math.round(floor - h), w: DESIGN_WIDTH - 30, h }
}

/** 当前页可用的留白带；放不下返回 null */
function adBandFor (page) {
  if (page === 'menu') return adBandMenu()
  if (page === 'loading') return adBandLoading()
  const bottom = pageContentBottom(page)
  if (!bottom) return null
  // 进化模式暂停时，底部那排虚拟轮盘/按键**照旧画着**（冻结但可见，见 renderEvolve）。
  // 暂停页的留白带一直延伸到屏幕底，横条正好盖在轮盘和「冲/跳」上 ——
  // 玩家会以为按键变成了广告的一部分。这个模式直接不放。
  if (page === 'pause' && state.mode === MODES.EVOLVE) return null
  // 下界：静态页是「返回键上沿」；首屏与暂停页**没有返回键**，内容下面一直到屏幕底，
  // 唯一的约束是底部安全区（全面屏的横条/指示条，压上去等于点了就退出去）。
  // 首屏早先漏算就是因为这条：ui.closePanel 每页都算得出来，但首屏根本不画它，
  // 拿它当下界会凭空砍掉 150+，1334 上底部这块直接判成「放不下」。
  let limitY
  if (page === 'pause' || page === 'health') {
    limitY = logicHeight - safeBottom
  } else {
    const back = page === 'rewards' ? ui.rwBack : ui.closePanel
    if (!back) return null
    limitY = back.y
  }
  const top = Math.round(bottom + AD_BAND_GAP)
  const h = Math.round(limitY - AD_BAND_GAP - top)
  if (h < AD_BAND_MIN) return null
  return { x: 15, y: top, w: DESIGN_WIDTH - 30, h }
}

/** 当前页第一行正文的顶（找不到返回 0） */
function pageContentTop (page) {
  const cy = logicHeight / 2
  // 五个静态页的首行都是居中标题，字号写在这里而不是猜：改字号时跟着改，
  // 和 pageContentBottom 一样是「布局常量」而不是运行时推断。
  if (page === 'health') {
    // 首页首行是「游戏名 + 奶龙图标」，字号跟着 h.k 缩放（小屏会缩），不能写死 40。
    // 图标顶在 title-1.42r（r=20）≈ title-28，比文字顶 title-40 更低，所以文字顶就是上界。
    if (!ui.health) return 0
    return ui.health.title - Math.round(40 * ui.health.k)
  }
  if (page === 'levels') return cy - 240 - 52
  if (page === 'rewards') return cy - 402 - 48
  if (page === 'feedback') return cy - 250 - 48
  if (page === 'friends') return cy - 300 - 48
  if (page === 'about') {
    // 关于页的字号跟着 ab.k 缩放（小屏自动缩），不能用常数
    if (!ui.about) return 0
    return ui.about.title - Math.round(48 * ui.about.k)
  }
  return 0
}

/**
 * 顶部留白带：顶栏（胶囊）下沿 → 第一行正文顶。
 *
 * 选关页这块比底部还高（逻辑高 1624 时 430+，1334 时 290+）—— 之前只量了
 * 「正文底 → 返回键顶」，顶部这条整块被漏掉，白白空着。
 * 起点必须压在胶囊下方：原生模板是原生视图、层级在 canvas 之上，
 * 盖到胶囊上玩家就点不到「更多 / 关闭」了。
 */
function adBandTopFor (page) {
  const bottom = pageContentTop(page)
  if (!bottom) return null
  const top = Math.round(topBarYOf(capsule) + AD_BAND_GAP)
  const h = Math.round(bottom - AD_BAND_GAP - top)
  if (h < AD_BAND_MIN) return null
  return { x: 15, y: top, w: DESIGN_WIDTH - 30, h }
}

/**
 * 把原生模板广告同步到当前页的留白带（顶部 + 底部各一条）。
 *
 * 两条是两个独立实例（adapter 里按槽位分开存）：同一页顶部一条、底部一条，
 * 位置固定不动，换页时才重建。放不下就单独收那一条，另一条不受影响。
 * 每帧调一次即可 —— adapter 里按「放置点 + 坐标」去重，同一块不会重复 show。
 */
function syncCustomAd () {
  if (!AD_BAND_PAGES[state.phase]) { A.hideCustomAd(); return false }
  // 首屏（健康忠告）加一道隐私闸门：广告组件会读设备信息，微信要求在用户同意
  // 「用户隐私保护指引」之前不得收集。首启这一屏排在协议页前面 —— 那时还没同意，
  // 一律不放；同意过的人从第二次启动起才会在这一屏看到横条。
  // 放在这里而不是 adBandFor 里：几何判定保持纯函数，合规条件只影响「放不放」。
  // 加载页同样排在协议页**之前**（首启顺序是 忠告 → 加载 → 协议），
  // 所以它跟首屏共用同一道闸门：没同意隐私之前一条都不放。
  if ((state.phase === 'health' || state.phase === 'loading') && !A.getPrivacy()) {
    A.hideCustomAd(); return false
  }
  // 顶部一律走白名单：光靠 pageContentTop 返回 0 来挡，将来给某页补了首行顶
  // 就会顺手多出一条横条 —— 暂停页那条完全放不下的顶部带就是这么被挡住的。
  let top = AD_BAND_TOP_PAGES[state.phase] ? adBandTopFor(state.phase) : null
  let bottom = adBandFor(state.phase)
  // 带宽连「最窄的模板」都装不下 → 整条不放。
  // 原生模板的高度不归我们管、只会往下长，放上去就是压住下面的按钮/文字；
  // 宁可不显示，也不能出现「广告把返回键吃掉半截」这种审核直接驳回的画面。
  if (top && !A.customAdFits(top)) top = null
  if (bottom && !A.customAdFits(bottom)) bottom = null
  let any = false
  if (top) any = A.showCustomAd(state.phase + ':top', top, 'top') || any
  else A.hideCustomAd('top')
  if (bottom) any = A.showCustomAd(state.phase + ':bottom', bottom, 'bottom') || any
  else A.hideCustomAd('bottom')
  return any
}
function gachaAdLeft () {
  return Math.max(0, GACHA_AD_MAX - A.getAdCount('gacha'))
}
function requestGachaAd () {
  if (!A.adEnabled('gacha')) return
  if (gachaAdLeft() <= 0) { toast('今天的免费单抽已用完，明天再来'); return }
  runRewardAd('gacha', () => {
    if (gachaAdLeft() <= 0) return
    A.bumpAdCount('gacha')
    doGacha(1, 'free')
    toast('免费单抽完成 · 没有扣抽奖券')
  })
}

/**
 * 结算翻倍：只翻本局抽奖券，分数一个点都不动（排行榜不能被广告污染）。
 * 本局一张券都没发时给保底 2 张 —— 露出「+0」的按钮等于骗玩家看广告。
 */
function clearAdBonus () {
  return Math.max(2, state.roundTickets || 0)
}
function requestClearAd () {
  if (!A.adEnabled('clear') || state.clearAdUsed) return
  const bonus = clearAdBonus()
  runRewardAd('clear', () => {
    if (state.clearAdUsed) return
    state.clearAdUsed = true
    grantTickets(bonus, '结算翻倍')
    toast('结算翻倍：抽奖券 +' + bonus + ' · 分数不变')
  })
}

/**
 * 道具补给：只在局内、非方块模式、本局还有补给额度时可用；补给后不自动使用，
 * 玩家自己决定什么时候用 —— 点一下就替他把道具打出去是误触重灾区。
 *
 * 每局 2 次（原 1 次）：一件道具往往一局要用两三个，只补 1 次的话
 * 玩家看完广告还是不够用，反而觉得「这广告白看了」。
 */
function itemAdLeft () {
  return Math.max(0, ITEM_AD_MAX - (state.itemAdCount || 0))
}
function itemAdAvailable () {
  return A.adEnabled('item') && itemAdLeft() > 0 &&
         state.mode !== MODES.BLOCK && state.phase === 'playing'
}
function requestItemAd (key) {
  if (!itemAdAvailable()) { toast('这个道具已经用完了'); return }
  runRewardAd('item', () => {
    if (itemAdLeft() <= 0) return
    state.itemAdCount = (state.itemAdCount || 0) + 1
    state.items[key] = (state.items[key] || 0) + 1
    state.inv.items[key] = state.items[key]
    A.saveInventory(state.inv)
    const it = ITEMS.find((i) => i.key === key)
    toast('补给成功：' + (it ? it.name : '道具') + ' +1')
    A.vibrate('light')
  })
}

/**
 * 方块模式「再吃一小口」的补给。
 *
 * 和道具补给分开成两个场景，是因为意图完全不同：
 *   · 道具补给是「我手上这个道具空了」；
 *   · 补咬是「这一局的三口吃完了，但盘面还差一口」。
 * 补咬必须在「次数为 0」时才给入口 —— 次数还在、只是暂时没有差一口的行，
 * 这时弹广告就是纯骗量（玩家看完也用不了），审核里属于「激励与奖励不对等」。
 */
function biteAdLeft () {
  return Math.max(0, BITE_AD_MAX - (state.biteAdCount || 0))
}
function biteAdAvailable () {
  return A.adEnabled('bite') && biteAdLeft() > 0 &&
         state.mode === MODES.BLOCK && state.phase === 'playing' &&
         !!state.block && (state.block.bites || 0) <= 0
}
function requestBiteAd () {
  if (!biteAdAvailable()) return
  runRewardAd('bite', () => {
    if (biteAdLeft() <= 0 || !state.block) return
    state.biteAdCount = (state.biteAdCount || 0) + 1
    state.block.bites = (state.block.bites || 0) + 1
    state.blockBites = state.block.bites
    toast('再吃一小口 +1 次')
    A.vibrate('light')
  })
}


/** 领取今日签到奖励（一次同时结算 7 天线与 30 天线） */
/**
 * 领取今天的签到。boost=true 时先播「签到双倍」激励视频，看完才领并翻倍。
 *
 * 翻倍口径（很重要）：**只补一份抽奖券 + 道具**，十连券 / 水晶 / 护罩 /
 * 特效解锁一律不翻倍 —— 那是首通十连和技能成长的主线货币，一天白拿两倍
 * 会把经济打穿。按钮上也写了「券 / 道具翻倍」，不玩文字游戏。
 */
function doCheckin (boost) {
  if (boost && !A.adEnabled('checkin')) boost = false
  const claim = () => {
    const res = SK.claimCheckin(state.inv, Date.now())
    if (!res.ok) {
      toast('今天已经签到过了，明天再来')
      return
    }
    A.saveInventory(state.inv)
    let text = SK.addedText(res.added) || '已领取'
    if (boost) {
      const extraTicket = res.added.ticket || 0
      if (extraTicket) grantTickets(extraTicket, '签到双倍')
      for (const k of Object.keys(res.added.items || {})) {
        const n = res.added.items[k] || 0
        if (!n || !state.inv.items || state.inv.items[k] === undefined) continue
        state.inv.items[k] = Math.min(999999, state.inv.items[k] + n)
      }
      A.saveInventory(state.inv)
      text += ' · 券与道具已翻倍'
    }
    state.rewardPop = {
      text: '签到 第 ' + res.week.day + '/7 天 · 累计 ' + res.month.streak + ' 天 · ' + text,
      life: 4.0
    }
    // 道具立刻进本局道具条（如果玩家刚从对局回到菜单，这一条也保证数字是对的）
    for (const k of Object.keys(res.added.items)) {
      if (state.items[k] !== undefined) state.items[k] += res.added.items[k] * (boost ? 2 : 1)
    }
    toast('签到成功：' + text)
    A.vibrate('medium')
  }
  if (boost) {
    A.showAd('checkin', (ok) => {
      if (!ok) { toast('广告没看完，双倍没生效'); return }
      claim()
    })
  } else claim()
}

/** 领取一个日常任务奖励 */
/**
 * 每日任务的「看广告双倍领取」额度：每天 2 次（正好两个任务各一次）。
 * 任务奖励本身是 1 券 + 2 道具，翻一份不会打穿经济；
 * 星级 / 十连券 / 水晶一律不翻 —— 和签到双倍是同一口径。
 */
function questAdLeft () {
  return Math.max(0, QUEST_AD_MAX - A.getAdCount('quest'))
}
function doClaimQuest (id, boost) {
  if (boost) {
    if (!A.adEnabled('quest')) boost = false
    else if (questAdLeft() <= 0) { toast('今天的双倍领取次数已用完'); return }
  }
  const claim = (doubled) => {
    const res = SK.claimDailyQuest(state.inv, id, Date.now())
    if (!res.ok) {
      if (res.reason === 'not-done') toast('还没完成，再打一局吧')
      else if (res.reason === 'claimed') toast('这个任务已经领过了')
      return
    }
    if (doubled) {
      A.bumpAdCount('quest')
      const extraTicket = res.added.ticket || 0
      if (extraTicket) grantTickets(extraTicket, '任务双倍')
      for (const k of Object.keys(res.added.items || {})) {
        const n = res.added.items[k] || 0
        if (!n || !state.inv.items || state.inv.items[k] === undefined) continue
        state.inv.items[k] = Math.min(999999, state.inv.items[k] + n)
      }
    }
    A.saveInventory(state.inv)
    const text = (SK.addedText(res.added) || SK.rewardText(res.reward)) + (doubled ? ' · 双倍' : '')
    state.rewardPop = { text: '任务完成 · ' + text, life: 3.4 }
    for (const k of Object.keys(res.added.items)) {
      if (state.items[k] !== undefined) state.items[k] += res.added.items[k] * (doubled ? 2 : 1)
    }
    toast((doubled ? '双倍领取：' : '领取成功：') + text)
    A.vibrate('medium')
  }
  if (boost) runRewardAd('quest', () => claim(true))
  else claim(false)
}

/**
 * 日常任务的进度打点统一入口。
 *
 * 为什么要包一层而不是直接调 SK.incDaily：这个函数会被合成 / 狂暴 / 吃果 / 用道具
 * 这些**核心路径**调用，必须保证「没同意隐私、库存还没初始化」等异常情况下也不能抛错 ——
 * 它一旦抛，整局的合成/吃果就全断了，代价完全不对称。
 * 顺带在这里判一次「今天变了没」，跨天后的第一次打点就自动把进度清零。
 */
function bumpDaily (key, n) {
  try {
    const inv = state.inv
    if (!inv) return
    SK.syncDaily(inv, Date.now())
    SK.incDaily(inv, key, n)
  } catch (e) {}
}

/** 「取最大值」型打点（单局得分这类只记最好一次的） */
function bumpDailyMax (key, v) {
  try {
    const inv = state.inv
    if (!inv) return
    SK.syncDaily(inv, Date.now())
    SK.incDailyMax(inv, key, v)
  } catch (e) {}
}

/**
 * 发抽奖券的统一入口（通关 / 无尽升阶 / 每日挑战）。
 *
 * 集中在这里的意义是**上限可控**：券是唯一能换成水晶的货币，
 * 任何一处漏了封顶都是经济系统的口子。cap 是「本次最多给几张」的兜底。
 */
function grantTickets (n, reason, cap) {
  const inv = state.inv
  if (!inv) return 0
  let real = Math.max(0, Math.floor(n) || 0)
  if (cap !== undefined) real = Math.min(real, cap)
  if (real <= 0) return 0
  inv.ticket = Math.min(999999, (inv.ticket || 0) + real)
  // 只有「本局内真正打出来的券」计入结算翻倍基数：奖励中心里的签到双倍、
  // 任务领取（phase='rewards'）不能拿回结算页再翻一次；翻倍自己发的那份
  // 也不能计入，否则基数会自我膨胀。
  if (reason !== '结算翻倍' &&
      (state.phase === 'playing' || state.phase === 'pause' ||
       state.phase === 'dead' || state.phase === 'clear')) {
    state.roundTickets = (state.roundTickets || 0) + real
  }
  A.saveInventory(inv)
  if (reason) toast('🎟 抽奖券 +' + real + '（' + reason + '）')
  return real
}

/**
 * 「健康游戏忠告」→ 下一步。
 *
 * 忠告**每次启动**都要展示（这是提审时对「启动画面」的要求），所以它不落 storage。
 * 点掉之后按老逻辑分流：没同意过隐私就进隐私页，同意过就直接进菜单。
 * 直接复用 toMenu()，免得在这里再抄一遍「刷新今日最好分 + 重置 RNG」。
 */
// ---------- 启动加载页 ----------
/**
 * 点掉健康忠告后先去加载页，不直接进隐私 / 主菜单。
 * 忠告本身仍是每次启动的第一屏（合规），加载页是「点开始游戏之后」的那一段。
 */
function acceptHealth () {
  startLoading()
}

function startLoading () {
  state.phase = 'loading'
  state.loadT = 0
  state.loadStep = 0
}

/**
 * 每帧推进一格真实预热任务。分帧是为了把「进游戏第一帧集中建十张精灵」
 * 摊到加载页这 2 秒里；预热失败只退化成按需现建，绝不能卡住启动。
 */
function tickLoading (dt) {
  if (state.phase !== 'loading') return
  state.loadT += dt
  for (let i = 0; i < LOAD_STEP_PER_FRAME && state.loadStep < LOAD_TASKS.length; i++) {
    try { LOAD_TASKS[state.loadStep]() } catch (e) { /* 纯性能预热，失败不影响正确性 */ }
    state.loadStep++
  }
  // 玩家一直不点也不能停在一屏不动；此时两个进入条件必然都已满足
  if (state.loadT >= LOAD_AUTO_SEC) finishBoot()
}

/** 进度 = 「真实预热完成度」与「说明展示时长」取小，不伪造下载百分比 */
function loadProgress () {
  const tasks = LOAD_TASKS.length ? state.loadStep / LOAD_TASKS.length : 1
  const shown = LOAD_MIN_SEC > 0 ? state.loadT / LOAD_MIN_SEC : 1
  return Math.max(0, Math.min(1, Math.min(tasks, shown)))
}

/** 两个条件都满足才算就绪，按钮才亮、点击才放行 */
function loadReady () {
  return state.loadStep >= LOAD_TASKS.length && state.loadT >= LOAD_MIN_SEC
}

/** 加载页的出口：沿用原来的「已同意隐私 → 主菜单 / 未同意 → 协议页」分流 */
function finishBoot () {
  if (state.phase !== 'loading' || !loadReady()) return false
  if (A.getPrivacy()) toMenu()
  else state.phase = 'privacy'
  return true
}

function agreePrivacy () {
  A.setPrivacy()
  state.privacyNoHint = false
  state.prevPhase = null
  toMenu()
}

/**
 * 拒绝隐私协议。
 *
 * 「拒绝」在功能上唯一的影响就是不能开始游戏 ——
 * 所以不退出、不报错，原地给一句明确说明并保留再次选择的机会。
 * 这比「点了没反应」好，也比「拒绝即闪退」合规（后者会被判为强迫同意）。
 * 注意：已接入微信激励视频广告，此处不再写「本游戏不收集任何信息」这类绝对化表述。
 */
function refusePrivacy () {
  state.privacyNoHint = true
}

/** 撤回同意：清掉标记并回到协议页。入口在「关于 / 隐私」里 */
function revokePrivacy () {
  A.clearPrivacy()
  state.privacyNoHint = false
  state.prevPhase = null
  state.phase = 'privacy'
  toast('已撤回同意，需要重新同意才能继续游戏')
}

/** 好友排行榜：主域拿不到好友数据，只能让开放数据域画好再贴过来 */
function openFriends () {
  openPanel('friends')
  state.odc = A.getOdc()
  if (!state.odc) { state.odcShown = false; return }

  const show = () => {
    if (!state.odc || state.phase !== 'friends') return
    try {
      state.odc.postMessage({ type: 'show', w: ui.friendBox.w, h: ui.friendBox.h })
      state.odcShown = true
      // 上一次的「画布有没有内容」不能带到这一次：换页回来画布是重画的
      state.odcInk = null
      state.odcInkT = 0
      state.odcRetry = false
    } catch (e) { state.odcShown = false }
  }

  // 先把面板画出来（开放数据域会立刻显示「读取中」），再申请授权。
  // **为什么必须先申请**：好友关系链是微信受保护数据，需要在后台「用户隐私保护指引」
  // 里声明「微信朋友信息」，并在调用前过官方隐私授权。只在我们自己的协议页点过同意
  // 是不够的 —— 那种情况下 getFriendCloudStorage 直接 fail（errno 1026），
  // 开放数据域把它当「没有好友」画成空列表，玩家看到的就是「排行榜用不了」。
  state.odcT = Date.now()
  show()
  A.requirePrivacy(() => show())
}

/**
 * 排行榜画布一片空白时重来一次：重新叫一次开放数据域，并重置探测窗口。
 * quiet = true 是「自动重来」，不弹 toast（玩家什么都没点，弹提示反而莫名其妙）。
 */
function retryFriends (quiet) {
  if (!state.odc) state.odc = A.getOdc()
  if (!state.odc) { toast('当前环境打不开好友排行榜'); return }
  state.odcT = Date.now()
  state.odcInk = null
  state.odcInkT = 0
  try {
    state.odc.postMessage({ type: 'show', w: ui.friendBox.w, h: ui.friendBox.h })
    state.odcShown = true
    if (!quiet) toast('正在重新读取好友成绩…')
  } catch (e) {
    state.odcShown = false
    toast('重试失败，请重启小游戏')
  }
}

function closeFriends () {
  if (state.odc) {
    try { state.odc.postMessage({ type: 'hide' }) } catch (e) {}
  }
  state.odcShown = false
  closePanel()
}

/**
 * 开启「好友超越提醒」。
 * 这类系统订阅消息由微信自己发（被好友超越 / 有好友互动 / 版本更新），
 * 本游戏没有服务端也能用 —— 普通订阅消息必须服务端调用才能发，这里不需要。
 * 硬限制：只能在点击行为里调用，所以只挂在好友榜那颗按钮的点击回调上。
 */
function doSubscribe () {
  if (!A.subscribeSupported()) {
    toast('当前微信版本不支持，更新后再试')
    return
  }
  A.subscribeSystem((s) => {
    if (s === 'accept') toast('已开启，好友超过你时会提醒你')
    else if (s === 'reject') toast('已取消，想开随时回来点')
    else if (s === 'ban') toast('订阅被平台关闭了，请在设置里重新打开')
    else toast('暂时无法开启，请稍后再试')
  })
}

// ---------- 添加到我的小程序 ----------
/**
 * 引导玩家把游戏「添加到我的小程序」。
 *
 * 为什么值得做：小游戏的自然复访路径有两条 ——
 *   ① 微信首页下拉 → 我的小程序（一步）；② 搜一搜 / 分享卡片（三步以上）。
 * 添加过的玩家复访成本几乎为零，而**复访率是平台推荐权重里最实的一项**，
 * 它直接决定「猜你喜欢」「小游戏中心」给不给你量。这是纯代码能推的少数几项之一。
 *
 * 三条自我约束（都是为了不把好事做成骚扰）：
 *   ① **只做一次**：storage 记过就不再出现，第二次提示就会让人烦；
 *   ② **先玩过两局**：新玩家连玩法还没摸到就被要求点菜单，转化率极低还会劝退；
 *   ③ **不给奖励**：给道具换添加属于「利益诱导」，是审核红线（和诱导分享同一类）。
 *
 * 查询结果 unknown（老基础库 / 接口失败）时**什么都不做** ——
 * 让玩家照着提示去点右上角、菜单里却没有那一项，比不提示更糟。
 */
const ADD_TIP_MIN_PLAYS = 2

function maybeAskAddToMyMiniProgram () {
  if (state.addTip) return false
  if (state.phase !== 'menu') return false
  if (A.getAddTipDone() || A.getAddedMark()) return false
  if (state.plays < ADD_TIP_MIN_PLAYS) return false
  // 新手礼包弹窗 / 主页引导正在讲：叠加第三层浮层只会让人不知道先看哪个
  if (state.newbiePop || state.menuGuide > 0) return false
  if (typeof A.addedToMyMiniProgram !== 'function') return false
  // 本次启动只问一次接口：查询失败（老基础库 / 网络问题）时不写「已提示」，
  // 但也不该每回一次菜单就再问一遍 —— 那是在刷接口，不是在做引导。
  if (state.addAsked) return false
  state.addAsked = true

  A.addedToMyMiniProgram((added) => {
    // 查接口是异步的：回调回来时玩家可能已经开局、或者被别的浮层占了屏
    if (state.phase !== 'menu' || state.addTip || state.newbiePop || state.menuGuide > 0) return
    if (added === null) return                    // 查不到 → 不打扰
    if (added) { A.setAddedMark(); return }       // 已添加 → 以后连查都不用查
    A.setAddTipDone()
    state.addTip = true
  })
  return true
}

/**
 * 引导层的几何。抽成纯函数是为了单测能直接验「箭头真的指到了胶囊」——
 * 这类「看着像指着、其实指到空白处」的错位只有真机截图才看得出来。
 *
 * 没有胶囊信息（浏览器 / 老基础库）时 tip 为 null，只画卡片不画箭头，
 * 免得出现一支指向屏幕角落的箭头。
 */
function addTipLayout () {
  const cap = capsule || A.capsuleRect(DESIGN_WIDTH)
  const cw = 590
  const ch = 292
  const card = { x: DESIGN_WIDTH / 2 - cw / 2, y: logicHeight / 2 - 210, w: cw, h: ch }
  let tip = null
  if (cap && cap.w) {
    // 箭头尖端落在胶囊**正下方** 26 处，而不是指着胶囊中心 ——
    // 胶囊本身是原生视图，画上去也会被盖住，指到它下沿才是玩家视线真正落点。
    tip = {
      from: { x: card.x + card.w - 46, y: card.y - 4 },
      to: { x: cap.x + cap.w / 2, y: cap.b + 26 }
    }
  }
  return { card: card, tip: tip, cap: cap }
}

/** 画引导层：遮罩 + 卡片 + 一支指向右上角胶囊的箭头 */
function renderAddTip () {
  const L = addTipLayout()
  const card = L.card

  ctx.fillStyle = 'rgba(0,0,0,0.55)'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  // 箭头画在卡片下面，避免压住卡片圆角
  if (L.tip) {
    const t = Math.sin(A.now() / 320) * 8
    const from = { x: L.tip.from.x, y: L.tip.from.y + t }
    const to = L.tip.to
    const mid = { x: to.x, y: from.y - 40 }
    ctx.strokeStyle = '#F59E0B'
    ctx.lineWidth = 5
    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.quadraticCurveTo(from.x + 30, mid.y, to.x, to.y)
    ctx.stroke()
    // 箭头三角：朝上（指胶囊）
    ctx.beginPath()
    ctx.moveTo(to.x, to.y)
    ctx.lineTo(to.x - 13, to.y + 20)
    ctx.lineTo(to.x + 13, to.y + 20)
    ctx.closePath()
    ctx.fillStyle = '#F59E0B'
    ctx.fill()
  }

  ctx.fillStyle = '#FFFFFF'
  roundRect(card.x, card.y, card.w, card.h, 28)
  ctx.fill()

  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 38px sans-serif'
  ctx.fillText('喜欢就把它留下吧', DESIGN_WIDTH / 2, card.y + 66)

  ctx.font = '28px sans-serif'
  ctx.fillStyle = '#8A7566'
  ctx.fillText('点右上角 ··· 菜单', DESIGN_WIDTH / 2, card.y + 128)
  ctx.fillText('选「添加到我的小程序」', DESIGN_WIDTH / 2, card.y + 172)
  ctx.fillText('下次在微信里下拉就能直接进游戏', DESIGN_WIDTH / 2, card.y + 216)

  ctx.font = '22px sans-serif'
  ctx.fillStyle = '#B4A99B'
  ctx.fillText('点任意处继续', DESIGN_WIDTH / 2, card.y + card.h - 26)
}

// ---------- 道具 ----------
function useItem (key) {
  if (state.phase !== 'playing') return
  if (!state.items[key]) { toast('这个道具已经用完了'); return }

  if (key === 'swap') {
    // 用 Math.random 而不是 RNG：换果不该消耗「投放序列」的随机数 ——
    // 否则每日挑战里用过换果的玩家，后续投放序列就和别人不一样，排行榜失去可比性。
    // 同时直接从候选里排掉当前等级：旧写法靠重试碰运气，仍可能换出同一个还照扣次数。
    const pool = [0, 1, 2, 3, 4].filter((l) => l !== state.current)
    const lv = pool[Math.floor(Math.random() * pool.length)]
    state.current = lv
    state.aimX = clampAim(state.aimX)
    toast('换了一个 ' + specOf(lv).name)

  } else if (key === 'sweep') {
    let target = 0
    const hasStone = world.bodies.some((b) => b.alive && b.level === STONE_LEVEL)
    if (hasStone) {
      target = STONE_LEVEL
    } else {
      const levels = world.bodies.filter((b) => b.alive && b.level >= 0).map((b) => b.level)
      if (levels.length) target = Math.min.apply(null, levels)
    }
    let n = 0
    for (const b of world.bodies) {
      if (b.alive && b.level === target) { b.alive = false; n++ }
    }
    if (!n) { toast('场上没有可清扫的东西'); return }
    world.pending.length = 0
    state.pops.push({ x: DESIGN_WIDTH / 2, y: ground - 200, text: '清扫 ' + n + ' 个', life: 1.2 })
    toast(target === STONE_LEVEL ? ('清掉 ' + n + ' 块石头') : ('清掉 ' + n + ' 个' + specOf(target).name))

  } else if (key === 'bomb') {
    state.current = BOMB_LEVEL
    state.usedBombItem = true
    state.aimX = clampAim(state.aimX)
    toast('下一颗变炸弹')
  }

  // 打点放在「确实用掉了」的位置：上面几个分支都有失败提前 return
  // （道具为 0 / 场上没有可清扫的东西），在函数开头打点会把失败的尝试也算进去
  bumpDaily('item', 1)
  state.items[key]--
  AU.play('item')
  // 用掉的道具要同步回库存并落盘：不然「本局用掉、下局又满」的话，
  // 奖励发的那部分就悄悄复活了，玩家会发现道具数量对不上自己领过的东西。
  state.inv.items[key] = state.items[key]
  A.saveInventory(state.inv)
}

// ---------- 排行榜 ----------
function sortBoard () {
  state.board.sort((a, b) => b.score - a.score)
  if (state.board.length > 30) state.board.length = 30
}

function modeBoard () {
  return state.board.filter((r) => (r.mode || MODES.LEVEL) === state.mode)
}

function rankOf (entry) {
  const i = modeBoard().indexOf(entry)
  return i < 0 ? 0 : i + 1
}

function saveBestIfNeeded () {
  if (state.score > state.best) {
    state.best = state.score
    A.saveBest(state.best)
  }
}

function pushBoard () {
  const rec = { nick: state.nick, score: state.score, mode: state.mode, ts: A.now() }
  if (state.mode === MODES.LEVEL) rec.level = state.levelIndex + 1
  if (state.mode === MODES.DAILY) rec.date = dateKey()

  if (!state.entry) {
    state.entry = rec
    state.board.push(rec)
  } else {
    state.entry.score = state.score
  }
  sortBoard()
  saveBestIfNeeded()
  A.saveBoard(state.board)
  // 上报**历史最高分**，不是本局分数。
  // 原来传 state.score，玩家打完一局低分就会把自己的托管数据覆盖成低分，
  // 好友榜上看到的是「最后一局」而不是「最高分」—— 榜会越玩越低，毫无意义。
  A.submitScore(state.best, state.mode)
}

/**
 * 每日挑战成绩单独记一份（按日期分桶，只保留最近 7 天）。
 * 顺带发抽奖券与推进日常任务：每日挑战是**唯一有横比性质**的模式，
 * 把它和券挂上钩，才能让「每天来打一把」这件事有回访动力。
 */
function pushDaily () {
  if (state.mode !== MODES.DAILY) return
  const k = dateKey()
  const all = A.loadDaily()
  if (!all[k]) all[k] = []
  all[k].push({ nick: state.nick, score: state.score, ts: A.now() })
  all[k].sort((a, b) => b.score - a.score)
  all[k] = all[k].slice(0, 20)

  const keys = Object.keys(all).sort().reverse()
  for (const kk of keys.slice(7)) delete all[kk]
  A.saveDaily(all)
  state.dailyBest = todayBest()
  // 每天第一次完成每日挑战才有券：按成绩发券会变成刷分竞赛，
  // 「完成」这件事本身才是习惯的锚点
  if (!state.dailyTicketsGiven) {
    state.dailyTicketsGiven = true
    bumpDaily('daily', 1)
    grantTickets(2, '每日挑战')
  }
}

function settleQuest () {
  if (state.questDone || !state.quest) return
  if (state.quest.cur(state) >= state.quest.goal) {
    state.questDone = true
    state.stars++
    A.saveStars(state.stars)
  }
}

// ---------- 核心逻辑 ----------
function onMerge (x, y, level) {
  bumpCombo()
  bumpDaily('merge', 1)
  const mul = totalMul()
  // 教学第 2 步的完成条件是「真的合成了一次」
  if (state.tutorial === 2) { state.tutorial = 3; state.tutorialT = 0 }

  if (level > MAX_LEVEL) {
    const gain = Math.round(TOP_CLEAR_SCORE * mul)
    state.score += gain
    state.pops.push({ x, y, text: FRUITS[MAX_LEVEL].name + '对撞 +' + gain, life: 1.2, color: '#F59E0B' })
    spawnMergeFx(x, y, MAX_LEVEL)
    state.shake = Math.max(state.shake, 0.5)
    return null
  }

  state.madeCount[level] = (state.madeCount[level] || 0) + 1
  if (level > state.maxLevelMade) state.maxLevelMade = level
  A.vibrate('light')
  // 合成音的音高跟着水果等级走：越大越低沉，玩家不看屏幕也知道"合出大的了"
  AU.play('merge', { level })

  const gain = Math.round(scoreOf(level) * mul)
  state.score += gain
  state.pops.push({
    x, y,
    text: (mul > 1 ? 'x' + mul + '  ' : '') + '+' + gain,
    life: 1,
    color: mul >= 3 ? '#F59E0B' : '#16A34A'
  })
  spawnMergeFx(x, y, level)
  // 吞噬特效在合成模式也放一次：合成这一口本来就是「小的被大的吞掉」，
  // 语义上完全成立。⚠️ 之前它只在跑跳吃模式的 eat 事件里放过 ——
  // 于是只玩关卡/无尽的玩家领了吞噬特效、装备上，整局都看不到它，
  // 结论只能是「这玩意儿没效果」。两种核心玩法必须都能看见。
  spawnDevourFx(x, y, level, true)
  // 每个合成都给一点震感，等级越高越足；倍率够高再叠一层
  state.shake = Math.max(state.shake, 0.1 + level * 0.02)
  if (mul >= 3) state.shake = Math.max(state.shake, 0.32)
  state.comboFlash = 0.4
  return {
    x, y, r: FRUITS[fruitIndexOf(level)].r, level,
    vx: 0, vy: 0, alive: true, born: A.now()
  }
}

/**
 * 合成视觉特效：扩张光环 + 粒子爆发，纯视觉、不影响物理与分数。
 *
 * 形态由**当前装备的合成特效**决定（SK.currentFx(state.inv, 'merge')）。
 * 每款特效的运动形态必须真的不同 —— 只有颜色不同的两款等于没做，
 * 玩家一眼看穿就弃用了。所以差异落在运动上：径向 / 螺旋 / 星芒 / 涟漪 / 白闪。
 *
 * ⚠️ 这里**不读 score、不改 world、不写 state.score** ——
 * 特效是纯外观。一旦某个分支「顺便」加了分，两个特效之间的平衡就彻底完了。
 */
function spawnMergeFx (x, y, level) {
  const color = fruitColorOf(level)
  const fx = SK.currentFx(state.inv, 'merge')
  const style = fx.style
  const n = 8 + level

  // 光环层数也是形态的一部分：ripple / nova 靠多层拉开层次
  const rings = style === 'ripple' ? 3 : (style === 'nova' ? 2 : 1)
  for (let i = 0; i < rings; i++) {
    state.merges.push({
      x, y, level,
      life: 1 - i * (style === 'ripple' ? 0.22 : 0),
      maxLife: 0.5,
      style,
      ring: i
    })
  }

  for (let i = 0; i < n; i++) {
    const ang = (Math.PI * 2 * i) / n + Math.random() * 0.5
    let sp = 130 + Math.random() * 170 + level * 14
    let vx = Math.cos(ang) * sp
    let vy = Math.sin(ang) * sp - 70
    let r = 4 + Math.random() * 4 + level * 0.4
    let col = color
    let shape = 'dot'
    let spin = 0

    if (style === 'spiral') {
      // 螺旋：角度随粒子序号错开，速度更快 —— 视觉上是一只手拧开
      const a2 = ang + (i / n) * Math.PI * 1.2
      vx = Math.cos(a2) * sp * 1.25
      vy = Math.sin(a2) * sp * 1.25 - 90
    } else if (style === 'star') {
      // 星芒：只走 4 个正交方向，长条形 —— 像镜头星芒
      const q = Math.floor(i / (n / 4)) % 4
      const dirs = [[0, -1], [1, 0], [0, 1], [-1, 0]]
      vx = dirs[q][0] * sp * 1.4
      vy = dirs[q][1] * sp * 1.4
      shape = 'streak'
      spin = q * 0.7
    } else if (style === 'nova') {
      col = i % 2 === 0 ? '#FFFFFF' : color
      r *= 1.25
      sp *= 1.5
      vx = Math.cos(ang) * sp
      vy = Math.sin(ang) * sp - 70
    } else if (style === 'rainbow') {
      // 七彩：颜色按序号取色相环，不用水果色
      col = 'hsl(' + ((i * 360) / n | 0) + ',90%,62%)'
      shape = i % 3 === 0 ? 'streak' : 'dot'
      spin = 1
    }

    state.particles.push({
      x, y, vx, vy, r, color: col, shape, spin,
      life: 0.5 + Math.random() * 0.35,
      maxLife: 0.85
    })
  }

  // 超新星额外来一圈白闪 —— 这是它「比别的贵」的唯一体现，纯视觉
  if (style === 'nova') state.flash = Math.max(state.flash, 0.18)
}

// 石头没有水果配色（level 是负数，索引不到 FRUITS）：爆发特效里单独给它一个石色。
// 比场景里石头的 #44403C 亮一档 —— 粒子一闪而过，太暗等于没画。
const STONE_FX_COLOR = '#57534E'

/**
 * 特效层取水果索引 / 配色的统一入口。
 *
 * ⚠️ 石头 -2、炸弹 -1 会被「吞噬 / 万象吞噬」当成吃到的东西塞进 eat 事件，
 * 传到特效层的 level 就是负数。FRUITS 是 0 起的正数索引数组，FRUITS[-2] 是
 * undefined，读 .color / .r 当场抛 TypeError；而 loop() 把下一帧的
 * requestAnimationFrame 放在帧尾 —— update() 里抛一次错就再也不注册下一帧，
 * 玩家看到的正是「碰到石头直接卡死机」。
 * 渲染层 drawMergeRings 早先已单独补过 clamp，生成层漏了。这里收口：
 * 所有特效一律走这两个纯函数，不再各自写只有上限的 Math.min。
 */
function fruitIndexOf (level) {
  const n = Number.isFinite(level) ? Math.trunc(level) : 0
  return Math.max(0, Math.min(n, FRUITS.length - 1))
}

/** 负级（石头 / 炸弹）给石色，其余给对应水果色 */
function fruitColorOf (level) {
  return level < 0 ? STONE_FX_COLOR : FRUITS[fruitIndexOf(level)].color
}

/**
 * 吞噬特效（跑跳吃模式吃掉水果那一刻）。与合成特效同一套约束：
 * **纯视觉**，不碰得分、不碰等级、不碰任何数值。
 *
 * 它是「每分钟都在发生」的高频反馈（合成是几十秒一次，吞噬是每秒好几次），
 * 所以设计上刻意比合成克制：粒子少、寿命短，不做全屏白闪 ——
 * 高频特效抢注意力会盖掉真正该被看见的「危险逼近」这类游戏信息。
 *
 * @param {boolean} light 合成模式里的「被吞掉那一口」用精简版（见 onMerge）：
 *   那里吞噬和合成是同一瞬间的两件事，两套特效全量叠会糊成一团，
 *   所以砍掉横线层、粒子数减半 —— 只留「被吃掉」的碎屑感当底噪。
 */
function spawnDevourFx (x, y, level, light) {
  // 负级只影响配色；数量 / 半径 / 光环等级一律用 clamp 后的 lv，
  // 否则「6 + level」会算出负粒子数、「r = 3 + level*0.3」会算出负半径。
  const lv = Math.max(0, fruitIndexOf(level))
  const color = fruitColorOf(level)
  const fx = SK.currentFx(state.inv, 'devour')
  const style = fx.style
  const n = light ? Math.max(4, Math.round((6 + Math.min(8, lv)) * 0.5)) : 6 + Math.min(8, lv)

  if (!light && (style === 'quake' || style === 'crack')) {
    // 横向裂纹 / 地震波：两层反向横线，纯视觉里最好认的「重击感」
    const dir = style === 'crack' ? 1 : 0
    for (let i = 0; i < 2; i++) {
      state.merges.push({
        x, y: y + i * 6 - 3, level: lv,
        life: 1 - i * 0.3, maxLife: 0.38,
        style: 'flat', ring: i
      })
    }
  }

  for (let i = 0; i < n; i++) {
    const ang = (Math.PI * 2 * i) / n + Math.random() * 0.6
    const dist = 26 + Math.random() * 34
    const sx = x + Math.cos(ang) * dist
    const sy = y + Math.sin(ang) * dist
    let vx, vy
    let col = color
    let r = 3 + Math.random() * 3 + lv * 0.3
    let shape = 'dot'

    if (style === 'suck') {
      // 向内旋：出生在外圈、朝中心吸 —— 和其它所有特效的运动方向相反
      const k = (300 + Math.random() * 220) / Math.max(1, dist)
      vx = -Math.cos(ang) * k
      vy = -Math.sin(ang) * k
      shape = 'streak'
    } else if (style === 'bloom') {
      // 花瓣：6 个固定方向的椭圆，像一朵花绽开
      const q = Math.floor(i / (n / 6)) % 6
      const a2 = (Math.PI * 2 * q) / 6
      vx = Math.cos(a2) * (150 + Math.random() * 90)
      vy = Math.sin(a2) * (150 + Math.random() * 90)
      shape = 'petal'
    } else if (style === 'crack') {
      vx = (Math.random() < 0.5 ? -1 : 1) * (200 + Math.random() * 160)
      vy = (Math.random() - 0.5) * 90
      shape = 'streak'
    } else if (style === 'quake') {
      vx = (Math.random() - 0.5) * 260
      vy = -Math.abs(Math.random()) * 180
      r *= 1.2
    } else {
      // chomp：普通碎屑轻轻散开（默认款，刻意最朴素）
      vx = Math.cos(ang) * (110 + Math.random() * 120)
      vy = Math.sin(ang) * (110 + Math.random() * 120) - 40
    }

    state.particles.push({
      x: sx, y: sy, vx, vy, r, color: col, shape,
      noGrav: style === 'suck',
      life: 0.3 + Math.random() * 0.25,
      maxLife: 0.55,
      // 纯标记：合成模式要能断言「这一口也放了吞噬特效」，靠数粒子个数区分不稳
      // （两款特效的粒子形态会随装备变化），打标最直接。
      devourFx: true
    })
  }
}

/**
 * 吞噬收尾爆发：技能到点的那一刻，把**这一轮吞掉的东西**在主角身边一次性喷出来。
 *
 * 为什么非得有这一步：吞噬期间玩家看到的是「紫环 + 水果被吸过来」，然后技能一到点
 * 就戛然而止 —— 没有任何东西告诉他这一轮到底吞到了几个、吞的是什么。反馈断在
 * 半路上，手感就变成了「点了，然后什么都没发生」。
 *
 * 所以爆发的内容**直接来自战果清单**：吞了几个 → 粒子数量；吞的是什么 → 粒子颜色。
 * 吞到西瓜喷出来的就是西瓜色，看一眼就知道自己赚了多少。
 *
 * 空放（一个都没吞到）时**不喷彩色粒子**，只留一圈很淡的环。没吞到东西却炸出一堆
 * 碎屑是在骗玩家，而这种骗一次就会被看穿。
 *
 * 粒子形态跟着**当前装备的吞噬特效**走（花瓣 / 长条 / 圆点），这样换特效也换手感。
 * 纯视觉：不碰得分、不碰等级、不碰 world。
 *
 * @param {number} count   这一轮吞掉的个数（逻辑层给的数，不是粒子数倒推的）
 * @param {Array}  levels  这一轮吞掉的等级清单（含石头 level<0）
 * @param {boolean} big    万象吞噬的收尾（规模更大）
 */
function spawnDevourBurst (x, y, level, count, levels, big) {
  const fx = SK.currentFx(state.inv, 'devour')
  const style = fx.style
  const list = (levels || []).filter((lv) => typeof lv === 'number').slice(0, 24)
  const n0 = typeof count === 'number' ? count : list.length
  // 石头没有水果配色：统一走 fruitColorOf 给石色，不再各自写一份 clamp
  const colOf = fruitColorOf

  // 主色 = 吞得最多的那一种（并列取等级更高的 —— 炫耀价值更大）
  const tally = new Map()
  for (const lv of list) tally.set(lv, (tally.get(lv) || 0) + 1)
  let mainLv = level
  let mainN = -1
  tally.forEach((n, lv) => {
    if (n > mainN || (n === mainN && lv > mainLv)) { mainN = n; mainLv = lv }
  })
  const mainCol = colOf(mainLv)

  if (n0 > 0) {
    // 冲击波两层：外圈「战果主色」、内圈错开半拍放主角自己的颜色 —— 两层才有炸开的层次
    state.merges.push({
      x, y, level: Math.max(0, mainLv), color: mainCol,
      life: 1, maxLife: 0.5, style: 'nova', ring: 0
    })
    if (n0 >= 3 || big) {
      state.merges.push({
        x, y, level, color: colOf(level),
        life: 0.68, maxLife: 0.5, style: 'nova', ring: 0
      })
    }
  } else {
    // 空放：一圈细环。它只负责说「技能结束了」，不负责假装你吞到了东西
    state.merges.push({
      x, y, level, color: colOf(level),
      life: 0.55, maxLife: 0.5, style: 'ring', ring: 0
    })
  }

  // 粒子从主角**体表**往外喷（出生半径 = 主角半径），而不是从圆心 ——
  // 「周边爆发」和「中心开花」在观感上是两件事，前者才是「吸进去又炸出来」。
  const w = state.evo
  const baseR = EV.radiusOf(level) * (w && w.radiusMul ? w.radiusMul : 1) + 6
  const per = big ? 3 : 2
  const total = Math.min(big ? 40 : 26, n0 * per)
  const shape = style === 'bloom' ? 'petal'
    : ((style === 'crack' || style === 'quake' || style === 'suck') ? 'streak' : 'dot')
  for (let i = 0; i < total; i++) {
    const lv = list.length ? list[i % list.length] : level
    const ang = (Math.PI * 2 * i) / total + Math.random() * 0.4
    const sp = (big ? 260 : 190) + Math.random() * (big ? 260 : 170)
    state.particles.push({
      x: x + Math.cos(ang) * baseR,
      y: y + Math.sin(ang) * baseR,
      vx: Math.cos(ang) * sp,
      vy: Math.sin(ang) * sp - (big ? 90 : 55),
      r: (big ? 5 : 4) + Math.random() * 4,
      color: colOf(lv),
      shape,
      life: 0.45 + Math.random() * 0.3,
      maxLife: 0.8,
      // 纯标记：断言靠它把「爆发」和「每吃一口的碎屑」区分开
      devourBurst: true
    })
  }
}

/**
 * 进化特效：比普通合成夸张得多 —— 这是本模式唯一一次「变成另一种水果」，
 * 必须让玩家明确感到「我变强了」。
 * 三层错开的光环 + 双倍粒子（掺白）+ 白闪 + 震屏（在 updateEvolve 里配）。
 */
function spawnEvolveBurst (x, y, level) {
  const color = fruitColorOf(level)
  // 起始寿命递减 → 同一时刻半径不同，形成一圈圈向外炸开的层次
  state.merges.push({ x, y, level, life: 1, maxLife: 0.5 })
  state.merges.push({ x, y, level, life: 0.78, maxLife: 0.5 })
  state.merges.push({ x, y, level, life: 0.56, maxLife: 0.5 })
  const n = 24 + level * 2
  for (let i = 0; i < n; i++) {
    const ang = (Math.PI * 2 * i) / n + Math.random() * 0.35
    const sp = 200 + Math.random() * 300 + level * 16
    state.particles.push({
      x, y,
      vx: Math.cos(ang) * sp,
      vy: Math.sin(ang) * sp - 130,
      r: 5 + Math.random() * 6 + level * 0.5,
      color: Math.random() < 0.3 ? '#FFFFFF' : color,   // 掺白更有「迸发」感
      life: 0.6 + Math.random() * 0.5,
      maxLife: 1.1
    })
  }
}

// 跑跳吃「被砸碎」演出：先炸成碎片，演完再弹失败画面。
// 0.9 秒是刻意选的：短于 0.6 秒碎片还没落地画面就切了（演出等于没做），
// 长于 1.2 秒玩家会以为卡住、开始乱点 —— 失败画面的按钮就在下面等着他点。
const EVO_DEATH_FX_TIME = 0.9

/**
 * 死亡碎片：把玩家当前的水果炸成一把碎片 + 一圈冲击波。
 * 纯视觉，不碰分数与结算 —— 它唯一的作用是让「我是怎么死的」被看见。
 * 老实现是 die 事件一到立刻切失败画面：眼前一黑，只知道自己死了，
 * 不知道被什么砸的、砸在哪，反馈断在这里，挫败感反而更重。
 */
function spawnDeathShatter (x, y, level, byLevel) {
  const color = fruitColorOf(level)
  const R = EV.radiusOf(level)
  // 冲击波：双圈，白色 + 危险红。进化爆发也是双圈但配的是水果色 ——
  // 同样是「炸开」，一个得读成「变强了」，一个得读成「完蛋了」，配色必须分开。
  state.merges.push({ x, y, level, life: 1, maxLife: 0.45, style: 'nova', color: '#EF4444' })
  state.merges.push({ x, y, level, life: 0.72, maxLife: 0.45, color: '#EF4444' })
  // 碎片：沿径向外炸 + 整体上抛，再被重力拽下来。
  // 「被砸碎」这件事全靠这条弧线读出来 —— 没有上抛的话碎片会贴地摊开，像漏了一地。
  const n = 22
  for (let i = 0; i < n; i++) {
    const ang = (Math.PI * 2 * i) / n + Math.random() * 0.4
    const sp = 180 + Math.random() * 340
    state.particles.push({
      x: x + Math.cos(ang) * R * 0.5,
      y: y + Math.sin(ang) * R * 0.5,
      vx: Math.cos(ang) * sp,
      vy: Math.sin(ang) * sp - 220,
      r: Math.max(3, R * (0.16 + Math.random() * 0.2)),
      color: Math.random() < 0.25 ? '#FFFFFF' : color,
      shape: 'petal',        // 椭圆随速度方向旋转 —— 最接近「一块碎掉的果肉」
      deathShard: true,      // 标记：单测要断言「碎片确实生成了」
      life: 0.5 + Math.random() * 0.45,
      maxLife: 0.95
    })
  }
}

function onBomb (x, y) {
  let killed = 0
  for (const b of world.bodies) {
    if (!b.alive) continue
    const dx = b.x - x
    const dy = b.y - y
    if (Math.sqrt(dx * dx + dy * dy) <= BOMB_RADIUS + b.r) {
      b.alive = false
      killed++
    }
  }
  state.bombKills += killed
  A.vibrate('medium')
  AU.play('bomb', { killed })
  bumpCombo()
  const total = Math.round(killed * BOMB_SCORE * totalMul())
  state.score += total
  state.pops.push({ x, y, text: killed ? ('轰!  +' + total) : '轰!', life: 1.4 })
  state.blasts.push({ x, y, life: 1 })
  state.shake = Math.max(state.shake, 0.45)
  if (killed >= 3) toast('炸弹清场 ' + killed + ' 个!')
}

function drop () {
  if (state.phase !== 'playing') return
  const now = A.now()
  const cd = DROP_COOLDOWN * perks().cooldown * (state.rage > 0 ? RAGE_CD_MUL : 1)
  if (now - state.lastDrop < cd) return
  const lv = state.current
  const spec = specOf(lv)
  world.add({
    x: state.aimX, y: dropYOf(), r: spec.r, level: lv,
    bomb: lv === BOMB_LEVEL,
    vx: 0, vy: 0, alive: true, born: now
  })
  state.lastDrop = now
  // 教学第 1 步的完成条件就是「投下一颗」，所以在这里推进
  if (state.tutorial === 1) { state.tutorial = 2; state.tutorialT = 0 }
  // 狂暴期免费投放计数（透明化）：让玩家/统计能看到「免投」贡献了多少额外投放，
  // 解决「限步关卡的步数统计看不到狂暴投放」的失真。注意：狂暴免投不扣 movesLeft，
  // 这是已校准平衡的一部分（通关率/目标都基于它），这里只计数、不改扣步逻辑。
  if (state.rage > 0) state.rageDrops++
  state.current = state.next
  state.next = nextFruit()
  state.aimX = clampAim(state.aimX)

  // 关卡限步：用完还没达标即判负，这是通关率能成立的前提
  // 狂暴模式期间不消耗投放次数 —— 让「高潮期」真正解放操作、拉满爽感
  if (state.movesLeft > 0 && state.rage <= 0) {
    state.movesLeft--
    // 不在这里立刻判负：最后一颗还没落地，可能刚好凑够目标分却被算失败。
    // 交给 update 里的 checkMovesOut —— 等场上静止（或最多 2.5 秒）再判。
    if (state.movesLeft <= 0) state.settleLeft = SETTLE_GRACE
  }

  // 无尽阶段里程碑：每投一次消耗本阶预算；达标升阶由 checkStage 处理
  // 狂暴期间同样免投，等于白送一整段冲分窗口
  if (state.mode === MODES.ENDLESS && state.stageDropsLeft > 0 && state.rage <= 0) {
    state.stageDropsLeft--
  }
}

/**
 * 当前死亡线（y 坐标）。关卡模式可以把它往下压来压缩可用高度 ——
 * 这是比石头率更可控的难度杠杆：空间小 = 更容易堆死，且玩家一眼就看得出「这关更挤」。
 * 无尽 / 每日用默认线。
 */
function deathLineOf () {
  const cfg = currentCfg()
  // 死亡线不能高于 HUD 下沿：刘海机型上整块 HUD 下移了 safeTop，
  // 而关卡配置里的 top（300~440）是按无刘海屏定的。取两者较大值，
  // 让「HUD 盖住死亡线」不会发生；无刘海机型 HUD_BOTTOM+8 = 224 < 300，等于没变。
  const base = cfg.top || DEATH_LINE
  return Math.max(base, HUD_BOTTOM + safeTop + 8)
}

/**
 * 复活时清理的 y 阈值：死亡线往下 REVIVE_CLEAR_GAP 以内的水果全部清掉。
 * 单独抽成函数，好让复活逻辑和测试用的是同一个口径（旧版常量写死 DEATH_LINE，
 * 在关卡死亡线下移后会算错区间）。
 */
function reviveClearYOf () {
  return deathLineOf() + REVIVE_CLEAR_GAP
}

function checkDeath (dt) {
  const d = dt || 0
  const now = A.now()
  const line = deathLineOf()
  let danger = false
  for (const b of world.bodies) {
    if (!b.alive) continue
    // 只判位置 + 出生保护，不判速度：
    // 堆满时水果会被持续挤压抖动，vy 永远不趋于 0，
    // 若要求「静止」则死亡判定永远触发不了（模拟里 400 次投放 0% 死亡率就是这个原因）
    if (b.y - b.r < line && now - b.born > SURVIVE_MS) {
      danger = true
      break
    }
  }
  if (danger) {
    if (state.dangerLeft <= 0) {
      state.dangerLeft = DANGER_GRACE
      toast('危险！快在 3 秒内消掉')
    }
    state.dangerLeft -= d
    if (state.dangerLeft <= 0) {
      state.dangerLeft = 0
      die()
    }
  } else {
    state.dangerLeft = 0
  }
}

/**
 * 关卡模式：达标后不再立即结束，让玩家把剩余次数用完继续刷星。
 * 达目标记 state.goalReached = true；之后「堆死」或「次数用完」都按通关结算，
 * 分数以最终值为准。这样就不会出现「刚到 1501 分就结束，还剩 23 次没法刷星」
 * 的体验。
 */
function checkClear () {
  if (state.mode !== MODES.LEVEL) return
  const cfg = currentCfg()
  if (state.score >= cfg.goal && !state.goalReached) {
    state.goalReached = true
    state.dangerLeft = 0
    const done = state.levelIndex + 1
    if (done > state.progress) {
      state.progress = done
      state.justUnlocked = done            // 首次解锁到第 done 关
      A.saveLevelProgress(done)
      // 邀请的「深度互动」判定点：真的通关了第 1 关（点进来不算）。
      // 标记后随下一次分数上报写进托管数据，邀请人回主菜单时才读得到。
      if (done >= 1 && A.markInviteDone()) A.submitScore(state.best, state.mode)
    }
    toast('目标达成，继续刷星！')
  }
}

/**
 * 把已达目标的一局收尾到通关结算页。checkDeath / checkMovesOut 在 goalReached 后调用。
 */
function finishLevel () {
  if (state.mode !== MODES.LEVEL) return
  const cfg = currentCfg()
  state.phase = 'clear'
  state.dangerLeft = 0
  settleLevelStars(state.levelIndex, state.score, cfg.goal)
  grantLevelReward(state.levelIndex)
  settleQuest()
  pushBoard()
  pushDaily()
}

/**
 * 发放关卡首通奖励（只发一次，重复通关不再给）。
 *
 * 为什么要 gotLevels 而不是「按进度算」：进度 progress 会随通关推进，
 * 而玩家可以重玩旧关。用 progress 判断的话，重玩第 1 关会被当成「第 N 关首次通关」，
 * 于是每重玩一次就白拿一份奖励 —— 这正是「按状态推导」反而不如「记一笔领过没」的例子。
 */
function grantLevelReward (index) {
  if (index < 0 || index >= SK.LEVEL_REWARDS.length) return
  if (SK.levelRewardTaken(state.inv, index)) { state.justReward = null; return }
  const reward = SK.LEVEL_REWARDS[index]
  const added = SK.applyReward(state.inv, reward)
  state.inv.gotLevels[index] = true
  A.saveInventory(state.inv)
  // 奖励拿到的道具要立刻反映到本局道具条上 —— 玩家在这个界面就能看到数量变了
  const text = SK.addedText(added) || SK.rewardText(reward)
  state.justReward = text
  // 道具奖励立刻反映到本局的道具条上 —— 玩家在这个界面就能看到数量变了，
  // 否则「领了 3 个炸弹」要等下一局才发现，反馈链条断了。
  for (const k of Object.keys(added.items)) {
    if (state.items[k] !== undefined) state.items[k] += added.items[k]
  }
  // 拿到「技能 / 终极技能 / 护罩升级」才算大事，值得震一下；
  // 只给券和道具就走静默（每关都震等于不震）。
  // 这里原来读的是 added.skins —— 皮肤删掉之后 added 上就没有这个字段了，
  // 而 `undefined.length` 会直接抛错、把整局的结算打断（模拟器第一时间就炸了出来）。
  if (added.skills.length || added.ultras.length || added.shield > 0) A.vibrate('medium')
}

/**
 * 投放次数用完后判负。留 SETTLE_GRACE 秒宽限，等最后一颗水果落地、连锁合成跑完；
 * 场上提前静止就立刻判，不用干等。
 * 直接在 drop() 里判负的话，「最后一颗刚好达标」会被算成失败，玩家会觉得被坑。
 */
function checkMovesOut (dt) {
  if (state.mode !== MODES.LEVEL || state.movesLeft > 0 || state.settleLeft <= 0) return
  state.settleLeft -= dt
  const quiet = !world.pending.length && world.bodies.every(
    (b) => !b.alive || (Math.abs(b.vx) < 6 && Math.abs(b.vy) < 6)
  )
  if (!quiet && state.settleLeft > 0) return
  state.settleLeft = 0
  if (state.goalReached) {
    finishLevel()
  } else {
    state.phase = 'dead'
    state.loseReason = 'moves'
    A.vibrate('heavy')
    settleQuest()
    pushBoard()
    pushDaily()
  }
}

/**
 * 无尽阶段里程碑：升阶 or 软性失败。
 * - 累计分达到本阶目标 → 升阶：奖励 1 个随机道具、预算刷新，正反馈
 * - 本阶预算（投放次数）用光仍未达标 → 软性失败：本局结束，分数照常入账
 * 注意：预算在 drop() 里递减，这里只判结局，不重复扣。
 */
function checkStage () {
  if (state.mode !== MODES.ENDLESS) return
  if (state.phase !== 'playing') return
  if (state.score >= state.stageGoal) {
    state.stage++
    state.stageGoal = stageGoalOf(state.stage)
    state.stageDropsLeft = ENDLESS_STAGE_DROPS
    state.stageBanner = 1.8
    const pool = ['swap', 'sweep', 'bomb']
    const pick = pool[Math.floor(RNG.random() * pool.length)]
    if (state.items[pick] < 9) state.items[pick]++
    // 升阶发一张抽奖券，但**单局封顶 5 张**：无尽到后期升阶很快，
    // 不封顶的话「一直撑下去」就成了刷券的最优解，关卡和签到那两条线会被绕过。
    let gotT = 0
    if (state.stageTickets < 5) {
      state.stageTickets++
      gotT = grantTickets(1)
    }
    A.vibrate('light')
    toast('第 ' + state.stage + ' 阶达成! (+1 ' + ({ swap: '换果', sweep: '清扫', bomb: '炸弹' }[pick]) + ')' +
          (gotT ? ' 🎟+1' : ''))
  } else if (state.stageDropsLeft <= 0) {
    // 软性失败：没在预算内冲上本阶，本局收尾。区别于「堆到顶」的硬死亡。
    state.softFail = true
    state.loseReason = 'stage'
    state.dangerLeft = 0
    A.vibrate('heavy')
    settleQuest()
    pushBoard()
    pushDaily()
    state.phase = 'dead'
  }
}

// ---------- 方块模式（俄罗斯方块式玩法） ----------
/**
 * 第五个模式：10×16 棋盘，七种方块落下，满行消除得分。
 *
 * 为什么独立成一套 update / render / 输入，而不是塞进合成玩法：
 * 合成模式的核心是「空间被逐渐占满、靠合并腾地方」，方块模式是「精确摆放、靠消行腾地方」，
 * 两者的操作节奏完全不同 —— 而且都要吃同一个点击（「投水果」vs「左右移动」），
 * 混在一起必然互相干扰。
 *
 * 共用的只有外围链路：体力、暂停面板、结算页、排行榜、战绩卡。
 */
function isBlockPlaying () {
  return state.phase === 'playing' && state.mode === MODES.BLOCK && !!state.block
}

/**
 * 暴食（方块模式的狂暴）：连续两次「锁定即消行」触发 5 秒。
 * 为什么不是照搬合成模式的 RAGE_NEED=4 —— 方块模式一轮落块才 1~2 秒，
 * 4 次连消等于要 8 秒以上不断消行，实际几乎打不出来；2 次才有节奏感。
 */
const BLOCK_RAGE_NEED = 2
const BLOCK_RAGE_TIME = 5
const BLOCK_RAGE_RATE = 0.625     // 下落间隔 ×0.625 ≈ 快 1.6 倍
const BLOCK_RAGE_MUL = 2

/** 命中哪一颗虚拟键（没有则返回 null） */
function blockKeyAt (x, y) {
  if (ui.blockBite && hit(ui.blockBite, x, y)) return { key: 'bite', label: '咬' }
  if (!ui.blockKeys) return null
  for (const k of ui.blockKeys) {
    if (hit(k, x, y)) return k
  }
  return null
}

/**
 * 方块模式的动作入口。
 * 所有操作（虚拟键、键盘、长按连发）都从这里进，守卫只写一遍 ——
 * 否则漏掉某一个入口就是「暂停时还能移动方块」这种玄学 bug。
 */
function blockAct (key) {
  if (!isBlockPlaying()) return false
  const s = state.block
  let ok = false
  if (key === 'bite') return blockBiteOrAd()
  if (key === 'left') ok = BL.move(s, -1)
  else if (key === 'right') ok = BL.move(s, 1)
  else if (key === 'rotate') ok = BL.rotate(s, 1)
  else if (key === 'down') {
    ok = BL.down(s)
    // 软降每格给 1 分：不给分的话「慢慢挪下去」纯粹是浪费时间，玩家会一直硬降
    if (ok) s.score += 1
  } else if (key === 'drop') {
    const n = BL.hardDrop(s)
    ok = true
    if (n > 0) {
      AU.play('land')
      state.shake = Math.max(state.shake, 0.18)
    }
    // 硬降必须**当场锁定**，不能等 0.45s 的落地延迟 —— 按了直落却看到方块还悬着，
    // 手感会像卡了半秒。lock 内部会消行并出下一块。
    applyBlockLock(BL.lock(s))
    state.score = s.score
    return ok
  }
  if (ok) AU.play('click')
  state.score = s.score
  return ok
}

/**
 * 咬按钮的唯一入口：能吃就吃，吃不了且**次数为 0** 时才给「看广告补一口」。
 *
 * 「次数还在、只是暂时没有差一口的行」不给广告入口 —— 那种情况看完广告
 * 依然咬不了，属于激励与奖励不对等。
 */
function blockBiteOrAd () {
  if (blockBite()) return true
  const s = state.block
  if (s && (s.bites || 0) > 0) return false
  if (!biteAdAvailable()) return false
  requestBiteAd()
  return true
}

/** 再吃一小口：把最下面差 1~2 格的行补齐消掉。不参与暴食连击。 */
function blockBite () {
  const s = state.block
  if (!isBlockPlaying()) return false
  const r = BL.biteRow(s)
  if (!r) return false
  state.blockBites = s.bites
  state.blockLines = s.lines
  state.blockBiteFx = 0.5
  if (r.merges && r.merges.length) applyBlockMergeFx(r.merges)
  state.score = s.score
  state.shake = Math.max(state.shake, 0.26)
  state.flash = Math.max(state.flash, 0.10)
  AU.play('merge', { level: Math.min(14, 4 + s.level) })
  A.vibrate('light')
  const bd = ui.blockBoard
  if (bd) {
    state.pops.push({
      x: bd.x + bd.w / 2,
      y: bd.y + bd.h * 0.42,
      text: '再吃一小口 +' + r.gain + (r.mul > 1 ? '  ×' + r.mul : ''),
      life: 1.1,
      color: '#D97706'
    })
  }
  return true
}

/** 锁定一块之后：同步分数、播消行反馈、判断是否顶死 */
/**
 * 叠果的表现层：金环炸开 + 飘字 + 音效 + 震屏。
 *
 * 单独一个函数是因为有两个入口 —— 锁定时的一次性结算、
 * 以及「叠到上限还有剩」时的补叠，两处要用同一套反馈。
 */
function applyBlockMergeFx (merges) {
  if (!merges || !merges.length) return
  const s = state.block
  const b = ui.blockBoard
  let topLv = 0
  const b2 = ui.blockBoard
  for (const mg of merges) {
    if (mg.newLevel > topLv) topLv = mg.newLevel
    const cells = mg.cells || []
    const nova = mg.nova || []
    if (!cells.length) continue
    // 保留整块的包围盒：飘字、粒子、大金环都从这里出发。
    // 逐格画一圈环会让 4 格块变成四个圈，反而看不出「整块升级」。
    let minX = 99; let maxX = -1; let minY = 99; let maxY = -1
    for (const c of cells) {
      if (c[0] < minX) minX = c[0]
      if (c[0] > maxX) maxX = c[0]
      if (c[1] < minY) minY = c[1]
      if (c[1] > maxY) maxY = c[1]
    }
    const ccx = (minX + maxX) / 2 + 0.5
    const ccy = (minY + maxY) / 2 + 0.5
    if (b) {
      state.mergeFx.push({
        cells: cells, nova: nova,
        cx: ccx, cy: ccy,
        w: maxX - minX + 1, h: maxY - minY + 1,
        type: mg.type, level: mg.level, newLevel: mg.newLevel,
        life: 0.62, max: 0.62
      })
    }
    // 升级的是**整块**，所以飘字也写在整块中心，而不是某一个小格上。
    if (b2) {
      state.pops.push({
        x: b2.x + ccx * b2.cell,
        y: b2.y + ccy * b2.cell - b2.cell * (maxY - minY + 1) * 0.5 - b2.cell * 0.45,
        text: '整块 Lv+' + Math.max(1, mg.newLevel - mg.level),
        life: 0.8,
        color: '#B45309',
        small: true
      })
      // 金色碎屑：金环是「一圈线」，在动态画面里很容易被忽略；
      // 从整块中心炸出的一把金点才是「这块升级了」的最快读法。
      if (typeof state.particles !== 'undefined') {
        const pcx = b2.x + ccx * b2.cell
        const pcy = b2.y + ccy * b2.cell
        for (let i = 0; i < 10; i++) {
          const ang = (Math.PI * 2 * i) / 10 + Math.random() * 0.6
          const sp = 80 + Math.random() * 120
          state.particles.push({
            x: pcx,
            y: pcy,
            vx: Math.cos(ang) * sp,
            vy: Math.sin(ang) * sp - 55,
            r: Math.max(2.4, b2.cell * 0.075) + Math.random() * 2.4,
            // 三色混着来：纯浅金在奶油底上几乎看不见，深棕当锚点才炸得出来
            color: i % 3 === 0 ? '#B45309' : (i % 3 === 1 ? '#F59E0B' : '#FDE68A'),
            life: 0.30 + Math.random() * 0.22,
            maxLife: 0.55
          })
        }
      }
    }
  }
  if (s) {
    state.score = s.score
    state.blockMerges = s.mergeCount || 0
  }
  // 音高跟着新等级走：叠到高级别时声音更沉，和「吃到大家伙」对上
  AU.play('merge', { level: Math.min(14, 2 + topLv * 2) })
  state.shake = Math.max(state.shake, 0.12 + merges.length * 0.05)
  state.flash = Math.max(state.flash, 0.08)
  A.vibrate(merges.length >= 3 ? 'medium' : 'light')
  if (b) {
    state.pops.push({
      x: b.x + b.w / 2,
      y: b.y + b.h * 0.30,
      // 叠加当场一分不给：这里只报「叠了几次」，收益在消行时按 2^n 兑现。
      // 写成「+N 分」会让玩家以为已经入账，看到分数没动反而像 bug。
      text: (merges.length > 1 ? '叠果 ×' + merges.length : '叠果') + ' · 消行翻倍',
      life: 1.0,
      color: '#D97706'
    })
  }
}

function applyBlockLock (res) {
  const s = state.block
  if (!s) return
  state.score = s.score
  state.blockLines = s.lines
  if (res && res.merges && res.merges.length) applyBlockMergeFx(res.merges)
  // 爆果：同类型块叠到 6 级，全盘同类型炸掉
  if (res && res.bloom) {
    state.flash = Math.max(state.flash, 0.35)
    state.shake = Math.max(state.shake, 0.6)
    A.vibrate('heavy')
    AU.play('levelup', { level: 14 })
    AU.playClip('nailong')
    const bd = ui.blockBoard
    if (bd) {
      state.pops.push({
        x: bd.x + bd.w / 2,
        y: bd.y + bd.h * 0.35,
        text: '爆果！清' + res.bloom.cleared + '格 +' + res.bloomGain,
        life: 1.6,
        color: '#F59E0B'
      })
    }
    toast('成熟爆果！全盘同类型清除')
  }
  if (res && res.lines > 0) {
    state.blockCombo = (state.blockCombo || 0) + 1
    // 一次消得越多越"重"：四连消给低频合成音 + 明显震屏，才配得上那个收益
    AU.play('merge', { level: Math.min(14, res.lines * 3 + s.level) })
    AU.playClip('nailong')   // 方块消行：基本规则兑现的那一刻
    state.shake = Math.max(state.shake, 0.22 + res.lines * 0.10)
    state.flash = Math.max(state.flash, 0.08 + res.lines * 0.04)
    const bd = ui.blockBoard
    if (bd) {
      state.pops.push({
        x: bd.x + bd.w / 2,
        y: bd.y + bd.h * 0.40,
        // 指数倍率必须写在飘字里：玩家要能一眼把「刚才叠了几次」和
        // 「这一行为什么突然给了这么多分」对上，否则指数机制是隐形的。
        text: (res.lines >= 4 ? '四行齐消 +' : res.lines + ' 行 +') + res.gain +
              (res.mul > 1 ? '  ×' + res.mul : ''),
        life: 1.1,
        color: res.mul > 1 ? '#D97706' : (res.lines >= 4 ? '#F59E0B' : '#16A34A')
      })
    }
    A.vibrate(res.lines >= 4 ? 'heavy' : 'light')
    // 连消到第二把就进暴食：分数翻倍、下落变快。
    // 只在「没在暴食中」时触发，否则每消一行都刷新计时，暴食会变成常态
    if (state.blockCombo >= BLOCK_RAGE_NEED && state.blockRage <= 0) {
      state.blockCombo = 0
      state.blockRage = BLOCK_RAGE_TIME
      s.scoreMul = BLOCK_RAGE_MUL
      s.rateMul = BLOCK_RAGE_RATE
      state.flash = Math.max(state.flash, 0.16)
      AU.play('levelup', { level: 10 })
      AU.playClip('nailong')   // 暴食是方块模式自己的「狂暴」，同一份庆祝语音
      toast('暴食！得分 x2 · 下落加速')
      A.vibrate('medium')
    }
  } else if (res) {
    // 锁了一块但没消行 = 连击断了
    state.blockCombo = 0
    // 同块触碰不是「合成一格」，而是「老块整块 +1、新块整块移除」。
    // 不解释一句，玩家会以为自己刚放的方块被系统吞了。
    if (res.merges && res.merges.length && ui.blockBoard) {
      state.pops.push({
        x: ui.blockBoard.x + ui.blockBoard.w / 2,
        y: ui.blockBoard.y + ui.blockBoard.h * 0.52,
        text: '整块升级 · 新块移除',
        life: 1.1,
        color: '#B45309',
        // 和上面那条「叠果 · 消行翻倍」叠在一起会糊成一坨大字，
        // 这条是规则解释，降一档字号、往下让开
        small: true
      })
    }
  }
  if (s.over) die()
}

/** 方块模式一帧：先把长按连发推掉，再推进棋盘 */
function updateBlock (dt) {
  const s = state.block
  if (!s) return
  const hold = state.blockHold
  if (hold && hold.key !== 'drop' && hold.key !== 'rotate') {
    hold.t += dt
    // while 而不是 if：掉帧时若一帧跨过了两个重复间隔，不能只补一次
    let guard = 0
    while (hold.t >= hold.next && guard++ < 4) {
      hold.t -= hold.next
      hold.next = hold.repeat
      blockAct(hold.key)
    }
  }
  if (state.phase !== 'playing') return
  // 方块模式的教学也是 hold 制，必须在自己这条 update 里推进
  tickTutorial(dt)
  if (state.blockBiteFx > 0) state.blockBiteFx = Math.max(0, state.blockBiteFx - dt)
  for (let i = state.mergeFx.length - 1; i >= 0; i--) {
    state.mergeFx[i].life -= dt
    if (state.mergeFx[i].life <= 0) state.mergeFx.splice(i, 1)
  }
  // 暴食计时先走：到点把倍率还原，否则这一局剩下的时间会一直是双倍
  if (state.blockRage > 0) {
    state.blockRage = Math.max(0, state.blockRage - dt)
    if (state.blockRage === 0) {
      s.scoreMul = 1
      s.rateMul = 1
      state.pops.push({ x: DESIGN_WIDTH / 2, y: ui.blockBoard.y + ui.blockBoard.h * 0.5, text: '打嗝', life: 0.9, color: '#9A8572' })
      AU.play('click')
    }
  }
  const res = BL.step(s, dt)
  if (res) applyBlockLock(res)
  state.score = s.score
  state.blockLines = s.lines
  if (s.over && state.phase === 'playing') die()
}

/**
 * 当前块放到 gy 这一行时，会和几块「同水果 + 同熟成度」的老砖挨上。
 *
 * 只算块**外**的邻居：骨牌自己四格同色同级、又互相挨着，算进去的话
 * 任何一次落点都会显示「能叠」，提示就没意义了。
 */
function blockGhostMergeCount (s, gy) {
  if (!s || !s.cur) return 0
  const t = s.cur.type
  const m = s.cur.m
  const mine = new Set()
  for (let ry = 0; ry < m.length; ry++) {
    for (let rx = 0; rx < m[ry].length; rx++) {
      if (!m[ry][rx]) continue
      const gx = s.cur.x + rx
      const yy = gy + ry
      if (gx < 0 || gx >= BL.COLS || yy < 0 || yy >= BL.ROWS) continue
      mine.add(yy * BL.COLS + gx)
    }
  }
  let n = 0
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  for (const i of mine) {
    const x = i % BL.COLS
    const y = (i / BL.COLS) | 0
    for (const d of dirs) {
      const nx = x + d[0]
      const ny = y + d[1]
      if (nx < 0 || nx >= BL.COLS || ny < 0 || ny >= BL.ROWS) continue
      const j = ny * BL.COLS + nx
      if (mine.has(j)) continue
      const v = s.grid[j]
      if (!v) continue
      // 只看形状：熟成度不挡合并，落点提示必须和 BL.mergeChain 的触发条件一致
      if (BL.typeOfCell(v) === t) n++
    }
  }
  return n
}

/**
 * 一个方块格 = 一颗水果砖。
 *
 * r 取 cell*0.42：再大就和相邻格挤成一片（方块必须能一眼看出「这是 4 格」），
 * 再小则水果的识别特征（叶/瓣缝/尖刺）糊掉，还不如纯色块。
 * 具体画法在 fruitart.drawFruitTile —— 主画布、预览、离屏都用同一份。
 */
function drawBlockCell (bx, by, cell, type, level, ghost, stack) {
  const cx = bx + cell / 2
  const cy = by + cell / 2
  drawFruitTile(ctx, cx, cy, cell * 0.42, type, level, ghost)
  // 叠过的砖要有「被叠过」的痕迹，否则合体完画面和没合一样：
  // 0~6 级本来就不镀金（这是刻意的，开局满屏金边会糊掉块型），
  // 而合体一次只 +1 级 —— 玩家叠了三次，砖看起来还是原样。
  // 这里按**叠加次数**在右下角点金星：1~2 次 1 颗、3~5 次 2 颗、6+ 3 颗。
  const st = stack | 0
  if (!ghost && st > 0) {
    // 升级金框：满屏都是浅色砖，只有金星的话离远了根本分不出哪块叠过。
    // 0~6 级故意不镀金（护住块型），所以这条只能由「叠加次数」来触发 ——
    // 它天然只在合体后出现，不会让开局糊成一片。
    ctx.save()
    ctx.shadowColor = 'rgba(245,158,11,0.55)'
    ctx.shadowBlur = Math.max(3, cell * 0.14)
    ctx.strokeStyle = '#F59E0B'
    ctx.lineWidth = Math.max(1.6, cell * 0.068)
    roundRect(bx + cell * 0.075, by + cell * 0.075, cell * 0.85, cell * 0.85, cell * 0.22)
    ctx.stroke()
    ctx.restore()

    const n = st >= 6 ? 3 : (st >= 3 ? 2 : 1)
    const rr = Math.max(2.1, cell * 0.10)
    const step = rr * 2.35
    const x0 = bx + cell * 0.80 - (n - 1) * step / 2
    const y0 = by + cell * 0.80
    for (let i = 0; i < n; i++) {
      ctx.beginPath()
      ctx.arc(x0 + i * step, y0, rr, 0, Math.PI * 2)
      ctx.fillStyle = '#FBBF24'
      ctx.fill()
      ctx.lineWidth = Math.max(1, rr * 0.45)
      ctx.strokeStyle = 'rgba(120,53,15,0.9)'
      ctx.stroke()
    }
  }
}

/** 下一个方块的缩略预览（4×4 网格里画它的实际形状） */
function drawBlockPreview (x, y, cell, piece) {
  if (!piece) return
  const m = piece.m
  const n = m.length
  const offX = x + (4 - n) * cell / 2
  for (let ry = 0; ry < n; ry++) {
    for (let rx = 0; rx < n; rx++) {
      if (!m[ry][rx]) continue
      drawBlockCell(offX + rx * cell, y + ry * cell, cell, piece.type, piece.level || 0, false)
    }
  }
}

function renderBlock () {
  const s = state.block
  if (!s) return
  const b = ui.blockBoard
  const cell = b.cell

  const bg = ctx.createLinearGradient(0, 0, 0, logicHeight)
  bg.addColorStop(0, '#FFFBF0')
  bg.addColorStop(1, '#FFEBCB')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  // ---- 顶部数据行 ----
  const hy = b.y - 46
  ctx.textBaseline = 'alphabetic'
  ctx.font = '22px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.textAlign = 'left'
  ctx.fillText('分数', b.x, hy - 30)
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 40px sans-serif'
  ctx.fillText(String(Math.floor(s.score)), b.x, hy + 8)

  ctx.textAlign = 'center'
  ctx.fillStyle = '#9A8572'
  ctx.font = '22px sans-serif'
  ctx.fillText('消行 / 等级', b.x + b.w * 0.44, hy - 30)
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 36px sans-serif'
  ctx.fillText(s.lines + ' / ' + (s.level + 1), b.x + b.w * 0.44, hy + 6)

  // 下一个：右上角小预览。
  // 尺寸要卡在「HUD 行内」—— 0.40cell 时 4 格高 84px，会压到棋盘上沿
  // （棋盘顶 = b.y，预览从 hy-26 起算只能有 70px 的预算）。
  const pc = Math.max(9, Math.round(cell * 0.32))
  const pvW = pc * 4
  const pvX = b.x + b.w - pvW
  ctx.textAlign = 'center'
  ctx.fillStyle = '#9A8572'
  ctx.font = '22px sans-serif'
  ctx.fillText('下一个', pvX + pvW / 2, hy - 30)
  drawBlockPreview(pvX, hy - 26, pc, s.next)

  // ---- 棋盘 ----
  roundRect(b.x - 6, b.y - 6, b.w + 12, b.h + 12, 18)
  ctx.fillStyle = 'rgba(120,80,40,0.14)'
  ctx.fill()
  roundRect(b.x, b.y, b.w, b.h, 14)
  ctx.fillStyle = '#FFFDF7'
  ctx.fill()

  // 网格线（只画线不画格子：格子太密会压过方块本身）
  ctx.strokeStyle = 'rgba(120,80,40,0.10)'
  ctx.lineWidth = 1
  for (let x = 1; x < BL.COLS; x++) {
    ctx.beginPath()
    ctx.moveTo(b.x + x * cell, b.y)
    ctx.lineTo(b.x + x * cell, b.y + b.h)
    ctx.stroke()
  }
  for (let y = 1; y < BL.ROWS; y++) {
    ctx.beginPath()
    ctx.moveTo(b.x, b.y + y * cell)
    ctx.lineTo(b.x + b.w, b.y + y * cell)
    ctx.stroke()
  }

  // 已落格
  for (let y = 0; y < BL.ROWS; y++) {
    for (let x = 0; x < BL.COLS; x++) {
      const v = s.grid[y * BL.COLS + x]
      if (!v) continue
      // 格子里同时存了块型（决定画哪种水果）和熟成等级（决定镀金），见 block.cellOf
      drawBlockCell(b.x + x * cell, b.y + y * cell, cell,
        BL.typeOfCell(v), BL.levelOfCell(v), false, BL.stackOfCell(v))
    }
  }

  // 叠果金环：从两块的中心炸开。
  // 没有这一下，「升级」就只剩 HUD 上跳个数字，玩家根本注意不到。
  if (state.mergeFx.length) {
    // 裁到棋盘里：叠在最底一行时环会有一半画到棋盘外面去，
    // 那圈金边挂在棋盘框上会显得像画错了
    ctx.save()
    ctx.beginPath()
    ctx.rect(b.x, b.y, b.w, b.h)
    ctx.clip()
    for (const fx of state.mergeFx) {
      const a = Math.max(0, fx.life / fx.max)
      const k = 1 - a
      const cells = fx.cells || []
      const nova = fx.nova || []

      // 1) 被整块移除的「最新那块」：每格在原位缩小淡出。
      // 只让它凭空消失，玩家会以为方块被系统吞了；缩一下再淡出，
      // 才读得出「这一整块被先落下的那块吸收了」。
      for (const c of nova) {
        const sc = Math.max(0.05, 1 - 0.70 * k)
        const nx = b.x + (c[0] + 0.5) * cell
        const ny = b.y + (c[1] + 0.5) * cell
        ctx.save()
        ctx.globalAlpha = a * 0.9
        ctx.translate(nx, ny)
        ctx.scale(sc, sc)
        drawBlockCell(-cell / 2, -cell / 2, cell, fx.type, fx.level, false, 0)
        ctx.restore()
      }

      // 2) 保留整块的每一格都闪一下：升级的是整块，不能只亮一格
      for (const c of cells) {
        ctx.save()
        ctx.globalAlpha = a * a * 0.34
        ctx.fillStyle = '#FFFFFF'
        roundRect(b.x + c[0] * cell + 1, b.y + c[1] * cell + 1,
          cell - 2, cell - 2, Math.max(3, cell * 0.24))
        ctx.fill()
        ctx.restore()
      }

      // 3) 一圈椭圆金环包住**整块**。逐格画环会变成四个圈，
      //    看上去像「每格各自炸了一下」，反而读不出「整块升级」。
      const cx = b.x + fx.cx * cell
      const cy = b.y + fx.cy * cell
      const rx = cell * ((fx.w || 1) * 0.5 + 0.26) * (1 + k * 0.30)
      const ry = cell * ((fx.h || 1) * 0.5 + 0.26) * (1 + k * 0.30)
      // 线宽一律按 cell 的比例算。写死像素会在大屏上细如发丝、
      // 在小屏上把整块圈住（小屏 cell 只有 18~27px）。
      const base = Math.max(1.4, cell * 0.072)
      const lw = base * (1 + a * 0.5)
      ctx.save()
      // 三遍描边，缺一道都会塌成"浅色一团"：
      //  ①深棕轮廓 —— 奶油底色和橙/黄水果砖都是浅色，没有深线就没有边界；
      //  ②琥珀环芯 —— 真正承担"金色"的那一层；
      //  ③亮色高光 —— 压在环芯中间，让环看着是凸起的金属环而不是一块色带。
      ctx.globalAlpha = a * 0.72
      ctx.strokeStyle = '#7C2D12'
      ctx.lineWidth = lw * 1.7
      ctx.beginPath()
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
      ctx.stroke()

      ctx.globalAlpha = a * 0.95
      ctx.strokeStyle = '#FFC53D'
      ctx.shadowColor = 'rgba(245,158,11,0.85)'
      ctx.shadowBlur = Math.max(4, cell * 0.22)
      ctx.lineWidth = lw * 1.05
      ctx.beginPath()
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
      ctx.stroke()
      ctx.shadowBlur = 0

      ctx.globalAlpha = a * 0.85
      ctx.strokeStyle = '#FFF3C4'
      ctx.lineWidth = Math.max(0.8, lw * 0.40)
      ctx.beginPath()
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
      ctx.stroke()
      ctx.restore()
    }
    ctx.restore()
  }

  // 「再吃一小口」的候选行：把缺的两格标成琥珀色。
  // 不标的话玩家点按钮前根本不知道会咬哪一行 —— 而它每局只有 3 次，猜错很亏。
  if (state.phase === 'playing' && s.bites > 0) {
    for (const c of BL.biteCandidates(s)) {
      for (const hx of c.holes) {
        const gx0 = b.x + hx * cell
        const gy0 = b.y + c.y * cell
        ctx.save()
        ctx.fillStyle = 'rgba(245,165,36,0.20)'
        ctx.fillRect(gx0 + 2, gy0 + 2, cell - 4, cell - 4)
        ctx.strokeStyle = 'rgba(217,119,6,0.85)'
        ctx.lineWidth = 2
        ctx.strokeRect(gx0 + 2, gy0 + 2, cell - 4, cell - 4)
        ctx.restore()
      }
    }
  }

  // 幽灵落点（贴底轮廓）：没有它玩家只能靠猜，硬降十次有九次歪
  if (s.cur && state.phase === 'playing') {
    const gy = BL.ghostY(s)
    // 落点能叠就把幽灵框成金色 —— 这是玩家唯一能「主动利用」这个机制的线索，
    // 不给的话叠加对他就只是随机发生的，没法规划。
    if (blockGhostMergeCount(s, gy) > 0) {
      const pulse = 0.55 + 0.30 * Math.sin((s.t || 0) * 8)
      ctx.save()
      ctx.strokeStyle = 'rgba(245,158,11,' + pulse.toFixed(3) + ')'
      ctx.lineWidth = 3
      for (let ry = 0; ry < s.cur.m.length; ry++) {
        for (let rx = 0; rx < s.cur.m[ry].length; rx++) {
          if (!s.cur.m[ry][rx]) continue
          const px = s.cur.x + rx
          const py = gy + ry
          if (py < 0) continue
          roundRect(b.x + px * cell + 2, b.y + py * cell + 2, cell - 4, cell - 4, Math.max(3, cell * 0.24))
          ctx.stroke()
        }
      }
      ctx.restore()
    }
    if (gy !== s.cur.y) {
      const m = s.cur.m
      for (let ry = 0; ry < m.length; ry++) {
        for (let rx = 0; rx < m[ry].length; rx++) {
          if (!m[ry][rx]) continue
          drawBlockCell(b.x + (s.cur.x + rx) * cell, b.y + (gy + ry) * cell, cell, s.cur.type, s.cur.level || 0, true)
        }
      }
    }
    // 当前块
    for (let ry = 0; ry < s.cur.m.length; ry++) {
      for (let rx = 0; rx < s.cur.m[ry].length; rx++) {
        if (!s.cur.m[ry][rx]) continue
        const px = s.cur.x + rx
        const py = s.cur.y + ry
        if (py < 0) continue
        drawBlockCell(b.x + px * cell, b.y + py * cell, cell, s.cur.type, s.cur.level || 0, false)
      }
    }
  }

  // 消行闪光：白条扫过被消掉的行，给「确实消了」一个明确的视觉确认
  for (const fx of s.clearFx) {
    const a = Math.max(0, fx.life / 0.32)
    ctx.save()
    ctx.globalAlpha = a * 0.85
    ctx.fillStyle = '#FFFFFF'
    for (const y of fx.rows) {
      ctx.fillRect(b.x, b.y + y * cell, b.w, cell)
    }
    ctx.restore()
  }

  // 暴食徽标：画在棋盘**右上角**内侧。
  // 为什么不是正中间：toast 的 y 恒为 235，正好落在棋盘顶部 ——
  // 开局提示（「左右摆好…」）还没淡出时，居中的徽标会被它整个盖住。
  if (state.blockRage > 0) {
    const rw = 212
    const rh = 42
    const rx = b.x + b.w - rw - 12
    const ry = b.y + 10
    roundRect(rx, ry, rw, rh, 23)
    ctx.fillStyle = 'rgba(220,38,38,0.94)'
    ctx.fill()
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold 23px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('暴食 ×2 · ' + state.blockRage.toFixed(1) + 's', rx + rw / 2, ry + rh / 2 + 1)
    ctx.textBaseline = 'alphabetic'
  }

  // ---- 虚拟按键 ----
  for (const k of ui.blockKeys) {
    drawButton(k, null, k.color, true)
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold ' + (k.fs || 36) + 'px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(k.label, k.x + k.w / 2, k.y + k.h / 2 + 1)
    ctx.textBaseline = 'alphabetic'
  }

  // ---- 再吃一小口 ----
  // 三种状态必须文案不同：用完 / 暂时没得咬 / 可以咬。
  // 只做「灰掉」而不说原因的话，玩家会以为按钮坏了。
  if (ui.blockBite) {
    const bb = ui.blockBite
    const left = s.bites || 0
    // 三口吃完后不再只剩一句「吃完了」：那是本局唯一还能挽回盘面的时刻，
    // 给一个看广告补 1 次的口子（每局 2 次封顶），文案必须写明「看广告」。
    const adHint = left <= 0 && biteAdAvailable()
    const can = state.phase === 'playing' && left > 0 && BL.biteCandidates(s).length > 0
    const usable = can || adHint
    roundRect(bb.x, bb.y, bb.w, bb.h, 18)
    ctx.fillStyle = usable ? (adHint ? '#8B5CF6' : '#F5A524') : 'rgba(120,80,40,0.10)'
    ctx.fill()
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = usable ? '#FFFFFF' : '#A79783'
    ctx.font = 'bold 30px sans-serif'
    const label = adHint
      ? '看广告 再吃一口 +1'
      : (left <= 0 ? '这一局的三口都吃完了' : (can ? '再吃一小口' : '还没有差一口的行'))
    ctx.fillText(label, bb.x + bb.w / 2 - (usable ? 46 : 0), bb.y + bb.h / 2 + 1)
    if (can) {
      ctx.font = 'bold 24px sans-serif'
      ctx.fillText('剩 ' + left + ' 次', bb.x + bb.w - 92, bb.y + bb.h / 2 + 1)
    } else if (adHint) {
      ctx.font = 'bold 20px sans-serif'
      ctx.fillText('剩 ' + biteAdLeft() + ' 次', bb.x + bb.w - 92, bb.y + bb.h / 2 + 1)
    }
    ctx.textBaseline = 'alphabetic'
  }

  // 飘字与粒子（消行提示借用这一层）
  drawParticlesFx()
  for (const p of state.pops) {
    ctx.save()
    ctx.globalAlpha = Math.max(0, Math.min(1, p.life))
    ctx.fillStyle = p.color || '#16A34A'
    ctx.font = p.small ? 'bold 26px sans-serif' : 'bold 40px sans-serif'
    ctx.textAlign = 'center'
    // 小字飘在砖上：砖是彩色/金色，纯色字会糊进底纹，先垫一层深棕描边
    if (p.small) {
      ctx.strokeStyle = 'rgba(255,251,240,0.92)'
      ctx.lineWidth = 4
      ctx.lineJoin = 'round'
      ctx.strokeText(p.text, p.x, p.y)
    }
    ctx.fillText(p.text, p.x, p.y)
    ctx.restore()
  }

  if (state.phase === 'playing' || state.phase === 'pause') {
    drawButton(ui.pause, '暂停', '#6B7280', true)
  }
}

/**
 * 进化模式一帧：把 evolve 世界往前推，再把事件翻译成得分、特效和死亡。
 * 事件驱动是为了让 evolve.js 保持纯逻辑（可测试、可被模拟器复用）。
 */
function updateEvolve (dt) {
  const w = state.evo
  if (!w) return
  // 死亡演出进行中：世界已经停了（w.dead），这一帧只推进「碎片飞散」的计时。
  // 演完才真正结算 → 玩家先看见自己被砸成碎片，再看到失败画面。
  // ⚠️ 必须先于 EV.update 处理：EV.update 在 w.dead 时会直接返回空事件，
  // 靠它推计时的话永远推不动，失败画面就再也不会出现了。
  if (state.evoDeathT > 0) {
    state.evoDeathT -= dt
    if (state.evoDeathT <= 0) {
      state.evoDeathT = 0
      die()
    }
    return
  }
  // 输入每帧从「手指表 + 脉冲」重算，不依赖事件顺序，永远不会和手指不同步
  refreshEvoInput()
  // 跑跳吃的教学（轮盘 / 跳跃 / 吞噬 / 冲刺 / 调键位）全是 hold 制
  if (state.phase === 'playing') tickTutorial(dt)
  const events = EV.update(w, dt, state.evoInput)
  // 脉冲只活一帧：evolve 用上升沿判断，跳完必须立刻回落，
  // 否则 jump 一直是 true，上升沿消失，之后再跳就不会触发。
  state.evoJumpPulse = false
  state.evoDashPulse = false
  state.evoSkillPulse = false
  state.evoUltraPulse = false
  state.evoWagerPulse = false
  refreshEvoInput()
  // 日常任务「吃掉 N 个水果」按事件逐条累加。放在这里而不是结算时一次性加：
  // 玩家中途退出/被杀也要算数，否则「差一个没吃到」那种挫败感会被放大成「白打一局」。
  for (const e of events) if (e.type === 'eat' || e.type === 'crush' || e.type === 'titanBreak') bumpDaily('eat', 1)
  for (const e of events) {
    if (e.type === 'eat') {
      state.score += e.gain
      state.evoEaten++
      state.pops.push({ x: e.x, y: e.y, text: '+' + e.gain, life: 0.9 })
      // 吞噬特效：纯视觉，不参与上面那行得分计算
      spawnDevourFx(e.x, e.y, e.level)
      A.vibrate('light')
      AU.play('eat', { level: e.level })
    } else if (e.type === 'levelup') {
      const bonus = scoreOf(e.level) * 2
      state.score += bonus
      state.evoBest = e.level
      if (e.level > state.evoTopLevel) state.evoTopLevel = e.level
      // 进化是这一模式的核心反馈：光环 + 粒子炸开 + 白闪 + 震屏 + 横幅 + 弹跳
      spawnEvolveBurst(e.x, e.y, e.level)
      state.evoBanner = { level: e.level, life: 1.3 }
      state.evoPop = 0.45
      state.flash = 0.45
      state.shake = Math.max(state.shake, 0.55)
      state.pops.push({
        x: e.x, y: w.player.y - EV.radiusOf(e.level) - 30,
        text: '进化 ' + FRUITS[e.level].name + ' +' + bonus,
        life: 1.5, color: '#F59E0B'
      })
      A.vibrate('heavy')
      AU.play('levelup', { level: e.level })
      AU.playClip('nailong')   // 跑跳吃进化：升级这一刻叠一层奶龙笑声
      // 到顶那一刻必须把「新目标」讲出来：否则玩家只看见成长槽写「已达最大」，
      // 会以为这一局到头了 —— 而这正是超载觉醒接手的地方。
      if (e.level === MAX_LEVEL) {
        state.pops.push({
          x: e.x, y: e.y - EV.radiusOf(e.level) - 80,
          text: '巨无霸！继续吃攒满超载槽', life: 2.6, color: '#B45309'
        })
      }
    } else if (e.type === 'maxed') {
      const bonus = Math.round(20 * SCORE_SCALE)
      state.score += bonus
      state.pops.push({ x: e.x, y: e.y, text: '+' + bonus, life: 0.9 })
    } else if (e.type === 'skyStart' || e.type === 'skyChange') {
      // 天象切换：横幅 + 一行飘字 + 轻闪。玩家必须知道「规则刚刚变了」，
      // 否则重力/风向突然不同只会被当成手感抽风。
      state.skyBanner = { text: e.name, sub: e.tip, life: 2.0, max: 2.0 }
      state.flash = Math.max(state.flash, 0.28)
      state.pops.push({
        x: e.x, y: e.y - EV.radiusOf(w.player.level) - 110,
        text: '天象 · ' + e.name, life: 1.8, color: '#0F766E'
      })
      A.vibrate('light')
      AU.play('skill')
    } else if (e.type === 'wager') {
      state.evoWagerUsed++
      state.flash = Math.max(state.flash, 0.5)
      state.shake = Math.max(state.shake, 0.8)
      state.overBanner = {
        text: e.stack > 1 ? '再加一注 x' + e.mul : '赌命！',
        sub: '15 秒高危 · 得分 x' + e.mul + ' · 被砸即死',
        life: 1.5, max: 1.5
      }
      state.pops.push({
        x: e.x, y: e.y - EV.radiusOf(w.player.level) - 60,
        text: '威胁翻倍 · 护罩无敌全部失效', life: 1.8, color: '#DC2626'
      })
      A.vibrate('heavy')
      AU.play('ultra')
    } else if (e.type === 'wagerEnd') {
      if (!w.dead) {
        state.overBanner = {
          text: '赌命成功！', sub: '活着把 x' + (1 + EV.WAGER_SCORE_STEP * e.stack) + ' 收下了',
          life: 1.3, max: 1.3
        }
        state.pops.push({ x: e.x, y: e.y - 120, text: '撑过 15 秒', life: 1.4, color: '#16A34A' })
        AU.play('levelup', { level: MAX_LEVEL })
      }
    } else if (e.type === 'chain') {
      if (e.combo > state.evoMaxChain) state.evoMaxChain = e.combo
      // 只在**评级升档**那一口给反馈：每口都弹字会把掉落物全糊住（限频是硬要求）
      if (e.up) {
        state.chainFlash = 0.45
        state.chainPop = { text: e.combo + ' 连 · ' + e.grade, life: 0.9 }
        A.vibrate('light')
        AU.play('merge')
      }
    } else if (e.type === 'titanMiss') {
      state.pops.push({ x: e.x, y: e.y, text: '巨兽溜了 · 冲刺才撞得碎', life: 1.1, color: '#F97316' })
    } else if (e.type === 'overdrive') {
      // 超载开场：这一下必须是全局最响的反馈 —— 它是后期唯一的高潮，
      // 玩家攒了一整槽能量就是等这一秒。
      state.flash = 0.7
      state.shake = Math.max(state.shake, 1.0)
      state.evoShake = Math.max(state.evoShake, 0.9)
      state.evoPop = 0.6
      state.overBanner = {
        text: '超载！', sub: '金果雨 · 连石头都能吃',
        life: 1.6, max: 1.6
      }
      spawnEvolveBurst(e.x, e.y, MAX_LEVEL)
      state.pops.push({
        x: e.x, y: e.y - EV.radiusOf(MAX_LEVEL) - 40,
        text: '超载 ' + Math.round(e.time) + ' 秒 · 吞掉 ' + e.swallowed + ' 个',
        life: 1.8, color: '#FDE68A'
      })
      A.vibrate('heavy')
      AU.play('ultra')
    } else if (e.type === 'overdriveEnd') {
      state.evoMaxAwaken = Math.max(state.evoMaxAwaken, e.awaken)
      state.flash = Math.max(state.flash, 0.45)
      state.overBanner = {
        text: '觉醒 ' + e.awaken + ' 阶！',
        sub: '永久得分 x' + EV.awakenMul(w).toFixed(2),
        life: 1.5, max: 1.5
      }
      state.pops.push({
        x: e.x, y: e.y - EV.radiusOf(MAX_LEVEL) - 70,
        text: '本轮吞掉 ' + e.eaten + ' 个', life: 1.6, color: '#FCD34D'
      })
      A.vibrate('medium')
      AU.play('levelup', { level: MAX_LEVEL })
      // 觉醒：整局唯一「变强且写进永久倍率」的时刻，用笑声当收尾礼花。
      // 放在这里而不是超载开场：玩家看到的「觉醒」二字就在这条横幅上；
      // 开场那条已有 ultra 上行音，再叠 2.5s 笑声会把高潮削平。
      AU.playClip('nailong')
    } else if (e.type === 'titanBreak') {
      state.score += e.gain
      state.evoEaten++
      state.shake = Math.max(state.shake, 0.6)
      state.pops.push({ x: e.x, y: e.y, text: '巨兽撞碎 +' + e.gain, life: 1.2, color: '#F97316' })
      spawnEvolveBurst(e.x, e.y, 10)
      A.vibrate('heavy')
      AU.play('crush')
    } else if (e.type === 'dash') {
      // 冲刺只是位移手段，给点反馈但不加分（否则会变成刷分操作）
      state.evoDashCount++
      A.vibrate('medium')
      AU.play('dash')
      state.pops.push({ x: e.x, y: e.y - 40, text: '冲!', life: 0.5, color: '#EA580C' })
    } else if (e.type === 'jump2') {
      // 二段跳：踩空气的反馈。不加分，也不额外震屏（它太频繁了）
      state.evoLandRing = Math.max(state.evoLandRing, 0.35)
      A.vibrate('light')
      AU.play('jump')
    } else if (e.type === 'blocked') {
      // 护罩挡下：这个反馈**必须给足**。玩家本来以为必死，结果活下来了 ——
      // 不解释清楚，他会以为是「判定漏了」，而不是「技能生效了」。
      state.flash = 0.5
      state.shake = Math.max(state.shake, 0.7)
      state.pops.push({
        x: e.x,
        y: e.y - 70,
        text: e.left > 0 ? '护罩抵挡！还剩 ' + e.left + ' 层' : '护罩碎了！',
        life: 1.6,
        color: '#38BDF8'
      })
      A.vibrate('heavy')
      AU.play('skill')
    } else if (e.type === 'shock') {
      state.shake = Math.max(state.shake, 0.5)
      state.pops.push({ x: e.x, y: e.y - 84, text: '冲击波！', life: 1.0, color: '#F97316' })
      A.vibrate('medium')
      AU.play('skill')
    } else if (e.type === 'slow') {
      state.pops.push({ x: e.x, y: e.y - 84, text: '时缓！', life: 1.0, color: '#0EA5E9' })
      A.vibrate('light')
      AU.play('skill')
    } else if (e.type === 'devour') {
      state.flash = 0.35
      state.pops.push({ x: e.x, y: e.y - 84, text: '吞噬！', life: 1.2, color: '#7C3AED' })
      A.vibrate('heavy')
      AU.play('skill')
    } else if (e.type === 'devourEnd') {
      // 吞噬收尾：把这一轮吞掉的东西在主角身边一次性爆出来。
      // 少了这一步，技能就是「紫环亮了 2 秒然后无声消失」——玩家不知道自己赚没赚。
      spawnDevourBurst(e.x, e.y, e.level, e.count, e.levels, e.big)
      if (e.count > 0) {
        state.pops.push({
          x: e.x,
          y: e.y - EV.radiusOf(e.level) - 30,
          text: (e.big ? '万象吞噬 ×' : '吞噬 ×') + e.count,
          life: 1.2,
          color: e.big ? '#C4B5FD' : '#A78BFA'
        })
        A.vibrate(e.big ? 'heavy' : 'medium')
        AU.play(e.big ? 'ultra' : 'merge')
        // 只有「吞得够多」或终极技收尾才震屏：普通吞噬每 10 秒来一次，次次震就腻了
        if (e.big || e.count >= 6) state.shake = Math.max(state.shake, e.big ? 0.45 : 0.22)
      }
    } else if (e.type === 'ult') {
      // 终极技能：反馈必须比普通技能大一个量级 ——
      // 玩家为它花了攒几十抽的代价，如果观感和「冲击波」差不多，那这个兑换就是骗人的
      const u = SK.ultraById(e.id)
      state.flash = 0.6
      state.shake = Math.max(state.shake, 1.0)
      state.pops.push({
        x: e.x, y: e.y - 110,
        text: u ? u.name + '！' : '终极技！',
        life: 1.6, color: u ? u.color : '#EAB308'
      })
      if (e.swallowed) {
        state.pops.push({
          x: e.x, y: e.y - 150,
          text: '一口吞掉 ' + e.swallowed + ' 个',
          life: 1.6, color: '#FDE68A'
        })
      }
      // 霸者降临 v2：瞬发只是开场，主体是霸体形态 —— 时长必须明示，
      // 否则玩家不知道接下来这几秒是「开挂时间」，浪费了形态的信息量
      if (e.id === 'ultAscend' && e.time > 0) {
        state.pops.push({
          x: e.x, y: e.y - 190,
          text: '霸体 ' + Math.round(e.time) + ' 秒 · 万物皆吃',
          life: 1.8, color: '#FCD34D'
        })
      }
      A.vibrate('heavy')
      AU.play('ultra')
    } else if (e.type === 'crush') {
      // 撞碎石头：不灭金身的核心爽点，所以给分、给粒子、给震屏
      state.score += e.gain
      state.evoEaten++
      state.shake = Math.max(state.shake, 0.45)
      state.pops.push({ x: e.x, y: e.y, text: '撞碎 +' + e.gain, life: 1.0, color: '#F97316' })
      spawnEvolveBurst(e.x, e.y, 4)
      A.vibrate('medium')
      AU.play('crush')
    } else if (e.type === 'die') {
      state.loseReason = 'evolve'
      state.loseBy = e.byLevel
      state.evoDiedWager = !!e.wager
      state.evoDiedRoll = !!e.roll
      // 死亡演出：先炸成碎片（0.9 秒），演完再由上面的计时器调 die() 结算。
      // 直接 die() 的话失败画面会和碎片同一帧弹出来，玩家只看得见画面一黑。
      if (state.evoDeathT <= 0) {
        state.evoDeathT = EVO_DEATH_FX_TIME
        state.evoDeathAt = { x: e.x, y: e.y, level: w.player.level, byLevel: e.byLevel }
        spawnDeathShatter(e.x, e.y, w.player.level, e.byLevel)
        state.flash = Math.max(state.flash, 0.5)
        state.shake = Math.max(state.shake, 0.9)
        state.evoShake = Math.max(state.evoShake, 0.9)
        A.vibrate('heavy')
        AU.play('crush')
      }
      return
    }
  }
  // 存活时间也给分，否则「苟着不吃」会成为最优解
  state.score += dt * 2
}

function die () {
  if (state.mode === MODES.LEVEL && state.goalReached) {
    // 已经达标了，死也按通关算，让玩家用剩余次数放心刷星
    finishLevel()
    AU.play('win')
    return
  }
  state.phase = 'dead'
  state.blockHold = null
  state.blockRage = 0
  if (state.mode === MODES.BLOCK) state.loseReason = 'block'
  else if (state.mode !== MODES.EVOLVE) state.loseReason = 'dead'
  state.dangerLeft = 0
  A.vibrate('heavy')
  AU.play('fail')
  settleQuest()
  pushBoard()
  pushDaily()
}

function finish () {
  if (state.entry) state.entry.score = state.score
  settleQuest()
  sortBoard()
  saveBestIfNeeded()
  A.saveBoard(state.board)
  // 榜单在这里算一次就够了。原来 renderResult 每帧都调 A.loadDaily() ——
  // wx.getStorageSync 是同步桥调用，结算页停留期间等于按 60fps 反复读盘。
  state.resultList = state.mode === MODES.DAILY ? (A.loadDaily()[dateKey()] || []) : modeBoard()
  state.phase = 'result'
}

/**
 * 复活走「激励-复活与体力」广告位：看完才复活，中途关掉不给奖励。
 * 播广告期间 phase 切到 'ad' 挡住输入，否则玩家能在广告底下继续投水果。
 */
/** 本局还能看几次广告追加复活（普通/进化/方块共用同一个计数） */
function reviveExtraLeft () {
  return Math.max(0, REVIVE_AD_MAX - (state.reviveAdUsed || 0))
}

/**
 * 复活。三条路共用一条链：
 *   ① 本关自带次数还没用完 → 走 `revive` 位；
 *   ② 自带次数用尽 → 每局最多 1 次「看广告追加」；
 *   ③ 方块模式没有「自带次数」（棋盘堆满就结束）→ 追加那一次换成「清掉底部 3 行」。
 *
 * 为什么追加要单独一个场景（reviveExtra，默认别名到 revive）：
 * 两个入口的价值完全不对称 —— 「还剩 2 次复活」是常规消耗，
 * 「最后一次机会」玩家愿不愿意看广告是完全不同的数据，值得分开统计。
 */
function requestRevive () {
  const isBlock = state.mode === MODES.BLOCK
  const normal = !isBlock && state.reviveUsed < maxRevive()
  const extra = !normal && reviveExtraLeft() > 0 && A.adEnabled('reviveExtra')
  if (!normal && !extra) return
  // 该广告位没配置时 showAd 直接放行，等价于免费复活；
  // 回调已经同步跑完，这时再赋值 phase 会把玩家锁死在 'ad'，所以下面按 playing 判断。
  const back = state.phase
  const scene = extra ? 'reviveExtra' : 'revive'
  const evoRevive = !!(state.mode === MODES.EVOLVE && state.evo)
  const playing = A.showAd(scene, (ok) => {
    // 播广告期间 phase 被切到 'ad' 挡住输入，结束时先还原再继续
    state.phase = back
    if (!ok) { toast('广告没看完，这次没能复活'); return }
    if (extra) state.reviveAdUsed = (state.reviveAdUsed || 0) + 1
    if (isBlock) doBlockRevive()
    else if (evoRevive) doEvoRevive(extra)
    else doRevive(extra)
  })
  // 只有真的在播广告才锁输入。放行直通的情况下回调已经同步跑完、
  // doRevive 也把 phase 改回 playing 了，这时再赋值会把玩家锁死在 'ad'。
  if (playing) state.phase = 'ad'
}

/**
 * 方块模式的「复活」：清掉底部 3 行继续。
 *
 * 方块模式原本没有复活 —— 棋盘堆满就没有落点，清几行确实能继续，
 * 所以这里不是取消失败条件，而是**每局只给一次**（REVIVE_AD_MAX = 1）。
 * 不加分：清行只搬行与计数，排行榜不能被广告污染（和结算翻倍同一口径）。
 */
function doBlockRevive () {
  const s = state.block
  if (!s) return
  const rows = []
  for (let i = 0; i < 3 && i < BL.ROWS; i++) rows.push(BL.ROWS - 1 - i)
  BL.clearRows(s, rows)
  s.over = false
  s.cur = null
  s.dropT = 0
  s.lockT = 0
  BL.spawn(s)
  state.phase = 'playing'
  state.score = s.score
  state.blockLines = s.lines
  state.blockBites = s.bites
  state.flash = 0.4
  state.shake = Math.max(state.shake, 0.2)
  toast('清掉底部 3 行，继续这一局')
  AU.play('revive')
}

/**
 * 进化模式的复活：清场 + 短暂无敌。
 *
 * 只清水果是不够的 —— 天上还挂着一批正在往下砸的，清完立刻又被砸死。
 * 所以这里的复活语义是「清除比自己大的（含石头）+ 2 秒无敌」，
 * 小的留着，那是玩家的口粮。
 */
function doEvoRevive (extra) {
  const w = state.evo
  const lv = w.player.level
  w.drops = w.drops.filter((d) => !(d.level > lv || d.level === STONE_LEVEL))
  w.dead = false
  w.invul = 2.0
  w.spawnTimer = Math.max(w.spawnTimer, 1.2)
  if (!extra) state.reviveUsed++
  state.phase = 'playing'
  state.flash = 0.4
  state.pops.push({ x: DESIGN_WIDTH / 2, y: w.ground - 200, text: '清场！2 秒无敌', life: 1.6 })
  toast('大水果已清除')
  AU.play('revive')
}

function doRevive (extra) {
  state.phase = 'playing'
  if (!extra) state.reviveUsed++
  state.flash = 0.4
  state.dangerLeft = 0
  state.lastDrop = A.now()

  let removed = 0
  const clearY = reviveClearYOf()
  world.bodies = world.bodies.filter((b) => {
    if (b.y - b.r < clearY) { removed++; return false }
    return true
  })
  if (removed < 3) {
    const upper = world.bodies
      .filter((b) => b.y < clearY + 300)
      .sort((a, b) => a.y - b.y)
    const need = Math.min(3 - removed, upper.length)
    const kill = new Set(upper.slice(0, need))
    world.bodies = world.bodies.filter((b) => !kill.has(b))
  }
  world.pending.length = 0

  state.pops.push({ x: DESIGN_WIDTH / 2, y: deathLineOf() + 140, text: '复活成功!', life: 1.6 })
  // 步数用完的失败，光清顶部没用 —— 必须同时补投放次数，否则玩家复活也只能干看着
  if (state.loseReason === 'moves') {
    // 固定 12 次对 135 投的后期关卡等于没补，按本关总步数的 15% 给（下限 12 次）
    const add = reviveMovesOf()
    state.movesLeft += add
    state.settleLeft = 0
    state.pops.push({ x: DESIGN_WIDTH / 2, y: deathLineOf() + 210, text: '+' + add + ' 次投放', life: 1.6 })
  }
  // 无尽软性失败：复活 = 再给一次冲本阶的机会（刷新预算），而非堆死那种清顶部
  if (state.mode === MODES.ENDLESS) {
    state.softFail = false
    state.stageDropsLeft = ENDLESS_STAGE_DROPS
    state.pops.push({ x: DESIGN_WIDTH / 2, y: deathLineOf() + 210, text: '本阶预算已刷新', life: 1.6 })
  }
  state.loseReason = 'dead'
  toast('成功清除顶部水果')
  AU.play('revive')
}

// ---------- 输入 ----------
/**
 * 归一化手指 id。
 * 不给 id 时当作 0：单指调用（单测、老代码）和不支持 id 的环境都走这条，
 * 行为与「只有一根手指」时完全一致。
 */
function pidOf (id) {
  return (id === undefined || id === null) ? 0 : id
}

/** 遍历事件里的手指列表。没有 id 的老式事件按数组下标当 id，保证仍能区分两根手指 */
function eachTouch (list, fn) {
  if (!list || !list.length) return
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    if (t) fn(t, t.id === undefined ? i : t.id)
  }
}

function hit (btn, x, y) {
  return btn && x >= btn.x && x <= btn.x + btn.w && y >= btn.y && y <= btn.y + btn.h
}

/** 圆形命中（进化模式的虚拟按键是圆的，判定也用圆，边角不会误触） */
function hitCircle (b, x, y) {
  if (!b) return false
  const dx = x - b.x
  const dy = y - b.y
  return dx * dx + dy * dy <= b.r * b.r
}

/** 是否正在玩进化模式（决定输入走哪套） */
function isEvolvePlaying () {
  return state.phase === 'playing' && state.mode === MODES.EVOLVE
}

/** 命中技能页哪张卡片（用于长按显示说明）。返回 { id, isUltra, x, y, w, h, lv } 或 null */
function hitSkillCard (x, y) {
  if (state.phase !== 'rewards' || state.rewardTab !== 'skill') return null
  for (const b of ui.rwSkills) {
    if (hit(b, x, y)) {
      const sk = SK.SKILLS[b.index]
      return { id: sk.id, isUltra: false, x: b.x, y: b.y, w: b.w, h: b.h, lv: SK.skillLvOf(state.inv, sk.id) }
    }
  }
  for (const b of ui.rwUltras) {
    if (hit(b, x, y)) {
      const sk = SK.ULTRA_SKILLS[b.index]
      return { id: sk.id, isUltra: true, x: b.x, y: b.y, w: b.w, h: b.h, lv: SK.ultraLvOf(state.inv, sk.id) }
    }
  }
  return null
}

/**
 * 当前按着的手指：id → { x, y, key, swipe }
 *
 * 进化模式是**双指**玩法（左手按住方向、右手点跳/冲），所以按键状态不能是
 * 「一个落点算四个键」，必须是「每根手指各自认领一个键，再把四个键合并」。
 * 原来的单点实现有两个致命问题，都能被玩家一眼看出来：
 *   1. 按住方向时点跳/冲：第二根手指的坐标被当成第一根的坐标，
 *      于是跳/冲永远不触发，同时方向还会被松开；
 *   2. 抬起任意一根手指：所有人都被松开，角色突然停住。
 */
const evoPointers = Object.create(null)
/** 合成模式：当前在控制投放位置的那根手指 */
let mergePointerId = null

/** 清空所有手指（暂停 / 进编辑 / 切后台都要调，否则会出现「按键卡住一直跑」） */
function clearEvoPointers () {
  for (const k in evoPointers) delete evoPointers[k]
  mergePointerId = null
  // 摇杆也要一起松：暂停时手指离开屏幕常常收不到 touchUp，
  // 残留的 evoStick 会让下一次进局一开始就往某个方向跑。
  state.evoStick = null
  const i = state.evoInput
  i.left = false; i.right = false; i.jump = false; i.dash = false; i.skill = false; i.ultra = false; i.wager = false
  state.evoJumpPulse = false
  state.evoDashPulse = false
  state.evoSkillPulse = false
  state.evoUltraPulse = false
  state.evoWagerPulse = false
}

/**
 * 把「手指表 + 本帧脉冲」折算成进化模式的输入。
 * 每帧调一次（updateEvolve 开头），所以永远不会出现「输入和手指状态不同步」。
 */
function refreshEvoInput () {
  const i = state.evoInput
  let left = false; let right = false; let jump = false; let dash = false
  let skill = false; let ultra = false
  for (const k in evoPointers) {
    const key = evoPointers[k] && evoPointers[k].key
    if (key === 'left') left = true
    else if (key === 'right') right = true
    else if (key === 'jump') jump = true
    else if (key === 'dash') dash = true
    else if (key === 'skill') skill = true
    else if (key === 'ultra') ultra = true
  }
  // 摇杆：方向完全由「偏移量」决定，和手指有没有落在某个圆里无关 ——
  // 这正是断触消失的原因。死区内的偏移不算方向，保持不动。
  if (state.evoStick) {
    const d = stickDir(state.evoStick.dx)
    if (d === 'left') left = true
    else if (d === 'right') right = true
  }
  i.left = left
  i.right = right
  i.jump = jump || !!state.evoJumpPulse
  i.dash = dash || !!state.evoDashPulse
  i.skill = skill || !!state.evoSkillPulse
  i.ultra = ultra || !!state.evoUltraPulse
  // 赌命键不走 evoPointers 圆键表：它在 HUD 上，tap 命中时置一帧脉冲
  i.wager = !!state.evoWagerPulse
}

// ---------- 触摸三态 ----------
// 合成模式只需要「点一下投在哪」，进化模式需要「按住往哪走」，
// 所以把 start/move/end 拆开处理，合成模式仍然走原来的 aimX + tap。
const SWIPE_UP = 55          // 上滑多少像素算「跳」

function touchDown (x, y, id) {
  // 音频解锁必须放在这里（用户手势回调内）：AudioContext 在 iOS/微信里默认 suspended，
  // 不在触摸里 resume 的话整局都是静音的。放在最前面，后面任何分支 return 都不影响。
  AU.unlock()
  const pid = pidOf(id)
  // 暂停音量滑块：优先于其它 pause 处理，否则会和按钮 hit 抢
  if (state.phase === 'pause') {
    const sv = volSliderAt(x, y)
    if (sv) {
      state.volDrag = sv.key
      applyVolFromX(sv, x)
      AU.play('click')   // 走音效总线，能反映当前音量，给一声确认
      return
    }
  }
  // 键位编辑：按下即「抓住」那个键，之后的 move 全程跟着手指。
  // includeStick=true —— 编辑页里摇杆也是一个可拖对象。
  if (state.phase === 'keyedit') {
    const k = evoKeyAt(x, y, true)
    if (k && state.evoKeyEdit) {
      const b = evoBtn(k)
      state.evoKeyEdit.drag = { key: k, dx: x - b.x, dy: y - b.y, id: pid }
    }
    return
  }
  // 技能页长按：点中卡片主体（非升级条）时启动长按计时
  if (state.phase === 'rewards' && state.rewardTab === 'skill') {
    let onUpgrade = false
    for (const b of ui.rwSkillUp) { if (hit(b, x, y)) onUpgrade = true }
    for (const b of ui.rwUltraUp) { if (hit(b, x, y)) onUpgrade = true }
    if (!onUpgrade) {
      const b = hitSkillCard(x, y)
      if (b) {
        state.longPress = { ...b, startAt: A.now(), moved: false, pid }
        return
      }
    }
  }
  // 方块模式：按下即响应 + 起连发计时。等抬起再动的话，长按移位会变成「一下一格」，
  // 摆到第八列要连点八次，手感直接废掉。
  if (isBlockPlaying()) {
    const k = blockKeyAt(x, y)
    if (k) {
      blockAct(k.key)
      if (k.key === 'left' || k.key === 'right' || k.key === 'down') {
        // next = 首次重复前的等待，repeat = 之后每次间隔
        state.blockHold = { key: k.key, t: 0, next: 0.28, repeat: 0.085 }
      }
    }
    return
  }
  if (!isEvolvePlaying()) {
    mergePointerId = pid
    state.aimX = clampAim(x)
    return
  }
  if (hit(ui.pause, x, y)) {          // 暂停交给抬起时的 tap 处理
    evoPointers[pid] = { x, y, key: null, swipe: null }
    return
  }
  // 摇杆优先于所有圆键：底座半径 100，必然压在旁边的键上，
  // 不先判的话它永远抢不到事件（而它才是最高频的操作）。
  // 抓住之后这根手指**只**驱动摇杆，直到抬起 —— 中途不管滑到哪里都不改判。
  if (stickHit(x, y)) {
    state.evoStick = { id: pid, dx: stickDx(x) }
    evoPointers[pid] = { x, y, key: null, swipe: null }
    refreshEvoInput()
    return
  }
  // 「赌命」键在 HUD 上、不属于底部圆键表。按下先把它认领成一根手指，
  // 免得被当成「空处按下」而触发上滑跳；真正的加注在抬起时的 tap 里执行。
  if (ui.evoWager && hitCircle(ui.evoWager, x, y)) {
    evoPointers[pid] = { x: x, y: y, key: 'wager', swipe: null }
    return
  }
  const k = evoKeyAt(x, y)
  // 按下先记一帧脉冲。玩家的快速轻点很可能「按下和抬起落在同一帧之间」——
  // 只在抬起时才判断就会整下丢掉（手机上手快的人感觉是「按了没反应」）。
  if (k === 'jump') state.evoJumpPulse = true
  else if (k === 'dash') state.evoDashPulse = true
  else if (k === 'skill') state.evoSkillPulse = true
  else if (k === 'ultra') state.evoUltraPulse = true
  evoPointers[pid] = k
    ? { x, y, key: k, swipe: null }
    : { x, y, key: null, swipe: { x0: x, y0: y } }   // 空处按下 → 记起点，准备识别上滑跳
  refreshEvoInput()
}

function touchMove (x, y, id) {
  const pid = pidOf(id)
  // 暂停音量滑块拖动：拖拽过程实时调增益，不写盘（松手才持久化）
  if (state.volDrag) {
    const s = state.volDrag === 'sfx' ? ui.pauseSfxVol : ui.pauseBgmVol
    if (s) applyVolFromX(s, x)
    return
  }
  if (state.phase === 'keyedit') {
    const d = state.evoKeyEdit && state.evoKeyEdit.drag
    if (d && d.id === pid) moveEvoKey(d.key, x, y, d.dx, d.dy)
    return
  }
  // 技能页长按：手指移动超过阈值就取消
  if (state.longPress && state.longPress.pid === pid) {
    const lp = state.longPress
    if (Math.hypot(x - lp.x, y - lp.y) > LONG_PRESS_MOVE) {
      state.longPress = null
    }
    return
  }
  if (!isEvolvePlaying()) {
    // 合成模式：谁在动谁说了算（多指时以最新动的那根为准，和单指手感一致）
    if (mergePointerId === null || pid === mergePointerId) {
      mergePointerId = pid
      state.aimX = clampAim(x)
    }
    return
  }
  // 摇杆指针：只更新偏移量，**不再走 evoKeyAt**。
  // 原来是「滑到相邻键就切过去」，拇指抖 18px 就把方向键改判成别的键，
  // 角色因此走走停停；现在这根手指被摇杆独占，坐标怎么变都只影响偏移。
  if (state.evoStick && state.evoStick.id === pid) {
    state.evoStick.dx = stickDx(x)
    if (evoPointers[pid]) { evoPointers[pid].x = x; evoPointers[pid].y = y }
    refreshEvoInput()
    return
  }
  const rec = evoPointers[pid]
  if (!rec) return
  rec.x = x
  rec.y = y
  if (rec.key) {
    // 粘滞：手指滑出按键圆圈仍保持按下（虚拟摇杆的惯例，手指抖一下不该掉速），
    // 但滑到相邻键上就切过去 —— 从左划到右不用抬手。
    // 这条只对**圆键**（跳/冲/技/终）有效：它们半径 48~58、间距 118，缝够宽；
    // 左右移动已经交给摇杆，不会再被这里改判。
    const k = evoKeyAt(x, y)
    if (k) rec.key = k
  } else if (rec.swipe) {
    // 上滑跳：在画面任意处向上划一下就跳，比去找右侧按钮更快
    if (y - rec.swipe.y0 < -SWIPE_UP) {
      state.evoJumpPulse = true
      rec.swipe = null
    }
  }
  refreshEvoInput()
}

function touchUp (x, y, id) {
  const pid = pidOf(id)
  // 暂停音量滑块：松手才把最新值落盘，并清除拖拽态
  if (state.volDrag) {
    AU.setSfxVol(AU.sfxVol(), true)
    AU.setBgmVol(AU.bgmVol(), true)
    state.volDrag = null
    return
  }
  // 松手就停连发。不清的话手指离开后方块会自己一直往左滑到墙，
  // 玩家会以为游戏失控了。
  if (state.blockHold) state.blockHold = null
  if (state.phase === 'keyedit') {
    // 松手才落盘：拖拽过程每帧写一次存储既没必要，也会让「拖到一半撤回去」丢不掉
    const d = state.evoKeyEdit && state.evoKeyEdit.drag
    if (d && d.id === pid) {
      state.evoKeyEdit.drag = null
      commitEvoKeys()
    }
    tap(x, y)
    return
  }
  // 技能页长按：抬起时如果已经触发说明浮层，不执行普通 tap（让玩家松手后还能看）
  if (state.longPress && state.longPress.pid === pid) {
    state.longPress = null
    if (state.skillTip) return
    tap(x, y)
    return
  }
  if (isEvolvePlaying()) {
    // 摇杆松开：清掉方向（不清的话角色会一直往那个方向跑）
    if (state.evoStick && state.evoStick.id === pid) state.evoStick = null
    // 只松开**这一根手指**认领的键。另一根手指还按着方向时，
    // 抬起跳/冲的那根不该把方向也一起松开（原来会，所以「边跑边点跳」直接卡住）。
    delete evoPointers[pid]
    refreshEvoInput()
  } else if (pid === mergePointerId) {
    mergePointerId = null
  }
  tap(x, y)
}

function tap (x, y) {
  // 技能页说明浮层：任意点击关闭。必须在健康/隐私页之后，否则会在拦截页被点掉。
  if (state.skillTip) {
    state.skillTip = null
    return
  }
  // 健康游戏忠告也是「启动拦截页」，点掉之前不响应任何其它操作
  if (state.phase === 'health') {
    if (hit(ui.healthOk, x, y)) acceptHealth()
    return
  }
  // 启动加载页同样是拦截页：没就绪时点任意处只给一句提示，不跳过预热，
  // 也不让点击穿透到主菜单/对局去（那是启动期最容易出的误触）。
  if (state.phase === 'loading') {
    if (!finishBoot()) toast('还在准备水果，马上就好')
    return
  }
  // 隐私协议未同意前，屏蔽一切操作
  if (state.phase === 'privacy') {
    if (hit(ui.privacyOk, x, y)) agreePrivacy()
    else if (hit(ui.privacyNo, x, y)) refusePrivacy()
    return
  }
  // 界面点击音。游戏内（playing）的点击是「投放水果」，那边有落地音和合成音，
  // 这里再叠一声 click 只会显得吵，所以只对菜单/弹窗这类界面生效。
  if (state.phase !== 'playing') AU.play('click')
  if (state.phase === 'playing') {
    if (hit(ui.pause, x, y)) { pauseGame(); return }
    // 教学的「跳过」：只吃自己那一小块，其余位置照常投放 —— 教学不拦操作
    if (state.tutorial > 0 && ui.tutorialSkip && hit(ui.tutorialSkip, x, y)) { skipTutorial(); return }
    // 教学的行动按钮（跑跳吃第 5 步「去调整键位」）：
    // 讲一句「暂停里有调整键位」玩家得自己翻三层菜单，直接把入口摆出来才有人用。
    if (state.tutorial > 0 && ui.tutorialCta && hit(ui.tutorialCta, x, y)) {
      advanceTutorialStep()
      pauseGame()
      enterKeyEdit()
      return
    }
    // 「赌命」键：抬起时才加注，和界面按钮一致（按下那一下只认领手指）。
    // 放在 EVOLVE 的「不投放」return 之前，否则这一路点击会被整段吃掉。
    if (state.mode === MODES.EVOLVE && ui.evoWager && hitCircle(ui.evoWager, x, y)) {
      state.evoWagerPulse = true
      refreshEvoInput()
      return
    }
    // 进化模式没有「投水果」，操作全靠底部虚拟按键（已在 touchDown/Up 处理）
    if (state.mode === MODES.EVOLVE) return
    // 方块模式同理：虚拟键在**按下**时就响应了（要支持按住连发），抬起时不能再执行一次，
    // 否则点一下会移动两格 —— 摆方块时多一格就是致命的。
    if (state.mode === MODES.BLOCK) return
    for (const b of ui.items) {
      if (hit(b, x, y)) {
        // 道具耗尽且本局还能补给时，点这颗灰格子走「看广告补 1 个」。
        // useItem 本身不改：直接调函数（教程 / 测试 / 键盘路径）的行为完全不变，
        // 也不会出现「用完了却自动播广告」这种没预期的弹窗。
        if (!state.items[b.key] && itemAdAvailable()) requestItemAd(b.key)
        else useItem(b.key)
        return
      }
    }
    state.aimX = clampAim(x)
    drop()
    return
  }
  if (state.phase === 'keyedit') {
    if (hit(ui.keyDone, x, y)) exitKeyEdit()
    else if (hit(ui.keyDefault, x, y)) resetEvoKeys()
    else if (hit(ui.keySmaller, x, y)) scaleEvoKeys(-EVO_KEY_SCALE_STEP)
    else if (hit(ui.keyBigger, x, y)) scaleEvoKeys(EVO_KEY_SCALE_STEP)
    return
  }
  if (state.phase === 'pause') {
    // 音量滑块：点轨道任意处即把旋钮跳到该处（拖拽走 touchDown/Move/Up）。
    // 真机走 touchDown 分支不会进这里；此处是给「直接调 tap」的调用方（含单测）兜底。
    const sv = volSliderAt(x, y)
    if (sv) {
      applyVolFromX(sv, x)
      AU.setSfxVol(AU.sfxVol(), true)
      AU.setBgmVol(AU.bgmVol(), true)
      return
    }
    // 音频开关放在最前面判：它们在标题行，不会和下面的按钮重叠，
    // 但先判可以让「点了就立刻听到变化」，不用等后面一串 hit 跑完。
    if (hit(ui.pauseSfx, x, y)) {
      const on = AU.toggleSfx()
      toast(on ? '音效已开启' : '音效已关闭')
      // 开启时补一声确认：这次点击本身是「关着的时候」触发的，没出声，
      // 玩家点完听不到任何变化会以为按钮坏了。
      if (on) AU.play('click')
      return
    }
    if (hit(ui.pauseBgm, x, y)) { toast(AU.toggleBgm() ? '音乐已开启' : '音乐已关闭'); return }
    if (hit(ui.pauseResume, x, y)) resumeGame()
    // 重开也要结算：否则本局分数既不入榜也不刷新最高分，等于白玩
    else if (hit(ui.pauseRestart, x, y)) { settleCurrent(); startMode(state.mode, state.levelIndex) }
    else if (state.mode === MODES.EVOLVE && hit(ui.pauseKeys, x, y)) enterKeyEdit()
    else if (hit(ui.pauseMenu, x, y)) { settleCurrent(); toMenu() }
    else if (hit(ui.pauseQuit, x, y)) confirmQuit()
    else if (hit(ui.pauseFeedback, x, y)) openPanel('feedback')
    return
  }
  if (state.phase === 'rewards') {
    // 抽奖结果浮层盖住整页：没关掉之前吃掉所有点击，
    // 否则玩家连点会一边关结果一边误触到底下的按钮（抽掉第二发）
    if (state.gachaPop) {
      if (state.gachaPop.t >= gachaClosableAt(state.gachaPop.results.length)) state.gachaPop = null
      return
    }
    for (const t of ui.rwTabs) {
      if (hit(t, x, y)) {
        state.rewardTab = t.key
        state.rewardPop = null
        // 切进来时把日常任务的跨天清零跑一次：玩家可能挂着游戏过了 0 点，
        // 不跑这一步会看到昨天的进度和「已完成但领过」的任务
        SK.syncDaily(state.inv, Date.now())
        A.saveInventory(state.inv)
        return
      }
    }
    // 兑换页要在其它分支**之前**判：它自己的按键区占了内容区大半，
    // 若落到通用分支里会被「返回」之外的命中逻辑吃掉（顺序反了就是敲键没反应）。
    if (state.rewardTab === 'redeem') {
      for (const k of ui.redeemKeys) {
        if (hit(k, x, y)) {
          if (state.redeemBuf.length < 6) state.redeemBuf += k.ch
          state.redeemMsg = ''
          return
        }
      }
      if (hit(ui.redeemDel, x, y)) {
        state.redeemBuf = state.redeemBuf.slice(0, -1)
        state.redeemMsg = ''
        return
      }
      if (hit(ui.redeemClear, x, y)) {
        state.redeemBuf = ''
        state.redeemMsg = ''
        return
      }
      if (hit(ui.redeemOk, x, y)) { doRedeem(); return }
    }
    if (state.rewardTab === 'gacha') {
      if (hit(ui.rwDraw1, x, y)) { doGacha(1, 'ticket'); return }
      if (hit(ui.rwDraw10, x, y)) { doGacha(10, 'ticket'); return }
      if (hit(ui.rwUse10, x, y)) { doGacha(10, 'tickets10'); return }
      if (hit(ui.rwDrawAd, x, y) && A.adEnabled('gacha')) { requestGachaAd(); return }
    } else if (state.rewardTab === 'fx') {
      // 分类切换要先判：两个切换按钮在卡片区之上，顺序反了点不到
      for (const t of ui.rwFxToggle) {
        if (hit(t, x, y)) { state.rewardFxTab = t.key; return }
      }
      for (const b of (ui.rwFxGrids[state.rewardFxTab] || [])) {
        if (!hit(b, x, y)) continue
        const f = SK.fxById(b.id)
        if (!f) continue
        const r = SK.equipFx(state.inv, f.id)
        // 未解锁时给一句明确反馈，而不是**静默失败** ——
        // 点了没反应会让人以为按钮坏了，而不是以为这款还没解锁。
        toast(r.ok ? '已装备 ' + f.name : '还没解锁：' + fxSourceOf(f.kind, f.id))
        if (r.ok) A.saveInventory(state.inv)
        return
      }
    } else if (state.rewardTab === 'skill') {
      // 升级条**先判**：它整个落在卡片矩形里，先判卡片的话升级条永远点不到。
      // 而且这里错了代价不小 —— 点升级条却把技能装备/卸下了，玩家会以为自己白花了碎片。
      for (const b of ui.rwSkillUp) {
        if (hit(b, x, y)) { upgradeSkill(SK.SKILLS[b.index]); return }
      }
      for (const b of ui.rwUltraUp) {
        if (hit(b, x, y)) { upgradeUltra(SK.ULTRA_SKILLS[b.index]); return }
      }
      for (const b of ui.rwSkills) {
        if (hit(b, x, y)) { toggleSkill(SK.SKILLS[b.index]); return }
      }
      for (const b of ui.rwUltras) {
        if (hit(b, x, y)) {
          const sk = SK.ULTRA_SKILLS[b.index]
          // 已拥有 → 装备/卸下；没有 → 尝试兑换。同一个格子两种语义，
          // 因为「点一下」在两种状态下的期望动作本来就只有一种可能。
          if (SK.hasUltra(state.inv, sk.id)) toggleUltra(sk)
          else exchangeUltra(sk)
          return
        }
      }
    } else if (state.rewardTab === 'bless') {
      for (const b of ui.rwBless) {
        if (hit(b, x, y)) { activateBless(SK.CRYSTAL_BLESS[b.index]); return }
      }
    } else if (state.rewardTab === 'checkin') {
      for (const t of ui.rwCheckToggle) {
        if (hit(t, x, y)) { state.checkinTab = t.key; return }
      }
      if (ui.rwClaimAd && hit(ui.rwClaimAd, x, y)) { doCheckin(true); return }
      if (hit(ui.rwClaim, x, y)) { doCheckin(); return }
      // 点今天的格子也等于签到：两处入口比一处好，玩家在哪都会试着点一下
      const boxes = state.checkinTab === 'month' ? ui.rwCheck30 : ui.rwCheck7
      const st = SK.checkinState(state.inv, Date.now())
      for (const b of boxes) {
        if (!hit(b, x, y)) continue
        const day = b.index + 1
        const today = state.checkinTab === 'month' ? st.month.day : st.week.day
        if (!st.done && day === today) doCheckin()
        return
      }
    } else {
      const list = SK.dailyQuests(state.inv, Date.now())
      for (let i = 0; i < ui.rwQuestClaim.length; i++) {
        if (hit(ui.rwQuestClaim[i], x, y)) {
          if (list[i]) doClaimQuest(list[i].id)
          return
        }
      }
      for (let i = 0; i < ui.rwQuestAd.length; i++) {
        if (hit(ui.rwQuestAd[i], x, y)) {
          if (list[i]) doClaimQuest(list[i].id, true)
          return
        }
      }
    }
    if (hit(ui.rwBack, x, y)) closePanel()
    return
  }
  if (state.phase === 'feedback') {
    if (hit(ui.fbService, x, y)) contactService()
    else if (hit(ui.fbCopy, x, y)) copyDiagnostics()
    else if (hit(ui.fbBack, x, y)) closePanel()
    return
  }
  if (state.phase === 'partners') {
    for (const r of (ui.partnerRows || [])) {
      if (hit(r, x, y)) { openPartner(r.index); return }
    }
    if (hit(ui.partnersBack, x, y)) closePanel()
    return
  }
  if (state.phase === 'about' || state.phase === 'friends') {    if (state.phase === 'about' && hit(ui.revokePrivacy, x, y)) { revokePrivacy(); return }
    // 重看教学：清掉「已完成」标记，下次进第 1 关会重新走一遍
    if (state.phase === 'about' && hit(ui.retutorial, x, y)) {
      A.clearTutorial()
      toast('下次进第 1 关会重新演示')
      return
    }
    if (state.phase === 'about' && hit(ui.aboutFeedback, x, y)) { openPanel('feedback'); return }
    // 「更多好游戏」：ui.partnerBtn 只有在配了合作方且当前环境能跳时才存在，
    // hit() 对 null 恒为 false，所以没配置时这一行等于不存在。
    if (state.phase === 'about' && hit(ui.partnerBtn, x, y)) { openPanel('partners'); return }
    // 订阅按钮只在这个分支里被点到，而点按事件本身就是「用户手势」，
    // 正好满足 requestSubscribeSystemMessage 只能由点击触发的要求。
    if (state.phase === 'friends' && A.subscribeState() === '' &&
        hit(ui.subBtn, x, y)) { doSubscribe(); return }
    // 排行榜白框：只有探测到「画布是空的」时才把这块当成重试按钮，
    // 正常出榜时点它是无效区域（不能凭空多出一颗看不见的按钮）。
    if (state.phase === 'friends' && state.odcInk === false && hit(ui.friendBox, x, y)) {
      retryFriends(); return
    }
    if (hit(ui.closePanel, x, y)) {
      if (state.phase === 'friends') closeFriends()
      else closePanel()
    }
    return
  }
  if (state.phase === 'levels') {
    for (const b of ui.levelGrid) {
      if (hit(b, x, y)) {
        if (levelUnlocked(b.index)) startMode(MODES.LEVEL, b.index)
        else toast('先通关第 ' + b.index + ' 关')
        return
      }
    }
    // 「首通奖励」入口**必须在格子之后判**：它压在标题与第一行格子之间，
    // 顺序反了的话点它会先进关 —— 而玩家想去的是奖励说明页。
    if (hit(ui.levelsReward, x, y)) { openPanel('levelrewards'); return }
    if (hit(ui.levelsBack, x, y)) closePanel()
    return
  }
  if (state.phase === 'levelrewards') {
    if (hit(ui.levelsRewardBack, x, y)) closePanel()
    return
  }
  if (state.phase === 'menu') {
    // 「添加到我的小程序」引导层是模态的：吃掉这一次点击只负责关闭。
    // 不拦的话，玩家想关掉它却顺手点开了「关卡模式」—— 引导立刻消失，
    // 玩家以为是自己点错了，而那次引导本可以提醒他添加。
    if (state.addTip) { state.addTip = null; return }
    if (state.newbiePop) {
      if (hit(ui.newbieDraw, x, y)) {
        state.newbiePop = null
        openPanel('rewards')
        state.rewardTab = 'gacha'
        return
      }
      if (hit(ui.newbieClose, x, y) || hit(ui.newbieCard, x, y)) {
        state.newbiePop = null
        return
      }
      // 点击卡片外部也关闭
      state.newbiePop = null
      return
    }
    // 主页引导的「跳过」：只吃那一小块（点了就是整条引导链都不看了，写 storage）
    if (state.menuGuide > 0 && ui.tutorialSkip && hit(ui.tutorialSkip, x, y)) { skipTutorial(); return }
    // 引导不拦操作：玩家点任何地方引导都让路。点「关卡模式」则自然交接 ——
    // 选关进第一关时 startMode 会把局内教学接上（storage 还没写）。
    if (state.menuGuide > 0) endMenuGuide()
    // 体力胶囊：只有在「不足一局」时才是可点的广告入口（文案此时写着「看广告 +5」）。
    // 判定放最前面：胶囊在标题上方，和五个模式卡片没有重叠，先判不影响其它入口。
    if (ui.energyBadgeActive && hit(ui.energyBadge, x, y)) { requestEnergyTopUp(); return }
    if (hit(ui.menuLevel, x, y)) openPanel('levels')
    else if (hit(ui.menuEndless, x, y)) startMode(MODES.ENDLESS)
    else if (hit(ui.menuDaily, x, y)) startMode(MODES.DAILY)
    else if (hit(ui.menuEvolve, x, y)) startMode(MODES.EVOLVE)
    else if (hit(ui.menuBlock, x, y)) startMode(MODES.BLOCK)
    else if (hit(ui.menuInvite, x, y)) shareInvite()
    else if (hit(ui.menuRecommend, x, y)) openGameCenter()
    else if (hit(ui.menuFriend, x, y)) openFriends()
    else if (hit(ui.menuRewards, x, y)) openPanel('rewards')
    else if (hit(ui.menuAbout, x, y)) openPanel('about')
    else if (hit(ui.menuQuit, x, y)) confirmQuit()
    return
  }
  if (state.phase === 'dead') {
    // 可用性判断放在 requestRevive 里：它同时管「自带次数 / 看广告追加 /
    // 方块清底」三条路径，这里再判一次 reviveUsed 会把追加那条直接挡掉。
    if (hit(ui.revive, x, y)) requestRevive()
    else if (hit(ui.clearAd, x, y) && A.adEnabled('clear') && !state.clearAdUsed) requestClearAd()
    else if (hit(ui.quit, x, y)) finish()
    return
  }
  if (state.phase === 'clear') {
    if (hit(ui.next, x, y)) {
      if (state.levelIndex + 1 < LEVELS.length) startMode(MODES.LEVEL, state.levelIndex + 1)
      else toMenu()
    } else if (hit(ui.replay, x, y)) startMode(MODES.LEVEL, state.levelIndex)
    else if (hit(ui.toMenu, x, y)) toMenu()
    else if (hit(ui.clearAdWin, x, y) && A.adEnabled('clear') && !state.clearAdUsed) requestClearAd()
    return
  }
  if (state.phase === 'result') {
    if (hit(ui.again, x, y)) startMode(state.mode, state.levelIndex)
    else if (hit(ui.share, x, y)) shareResult()
    else if (hit(ui.saveCard, x, y)) shareCard()
    else if (hit(ui.rec, x, y)) openRecommend()
    else if (hit(ui.backMenu, x, y)) toMenu()
  }
}

A.bindTouch(canvas, {
  // 三态都按「手指」派发：
  //   start/end 走 changedTouches（只有新按下 / 刚抬起的那几根）
  //   move 走 touches（全部在屏手指，每根都要更新自己的位置）
  start (e) {
    eachTouch(e.changedTouches && e.changedTouches.length ? e.changedTouches : e.touches,
      (t, id) => touchDown(t.clientX / scale, t.clientY / scale, id))
  },
  move (e) {
    eachTouch(e.touches, (t, id) => touchMove(t.clientX / scale, t.clientY / scale, id))
  },
  end (e) {
    eachTouch(e.changedTouches && e.changedTouches.length ? e.changedTouches : e.touches,
      (t, id) => touchUp(t.clientX / scale, t.clientY / scale, id))
  }
})

A.bindKeys({
  left () {
    if (isBlockPlaying()) { blockAct('left'); return }
    if (state.phase === 'playing') state.aimX = clampAim(state.aimX - 45)
  },
  right () {
    if (isBlockPlaying()) { blockAct('right'); return }
    if (state.phase === 'playing') state.aimX = clampAim(state.aimX + 45)
  },
  // 进化模式的方向键走「按住」，所以额外接一组 down/up
  leftDown () { if (isEvolvePlaying()) state.evoInput.left = true },
  leftUp () { state.evoInput.left = false },
  rightDown () { if (isEvolvePlaying()) state.evoInput.right = true },
  rightUp () { state.evoInput.right = false },
  // ↑：方块模式＝旋转，进化模式＝跳
  jumpDown () {
    if (isBlockPlaying()) { blockAct('rotate'); return }
    if (isEvolvePlaying()) state.evoInput.jump = true
  },
  // ↓：方块模式软降（其它模式没有用途，空转也无害）
  down () { if (isBlockPlaying()) blockAct('down') },
  jumpUp () { state.evoInput.jump = false },
  dashDown () { if (isEvolvePlaying()) state.evoInput.dash = true },
  dashUp () { state.evoInput.dash = false },
  item (i) { const it = ITEMS[i]; if (it) useItem(it.key) },
  pause () {
    // Esc / P：游戏中暂停，暂停中继续，其他界面关闭当前弹层
    if (state.phase === 'playing') pauseGame()
    else if (state.phase === 'pause') resumeGame()
    else if (state.phase === 'keyedit') exitKeyEdit()   // Esc 退出编辑，但留在暂停面板
    else if (state.phase === 'about') closePanel()
    else if (state.phase === 'feedback') closePanel()
    else if (state.phase === 'partners') closePanel()
    else if (state.phase === 'levels') closePanel()
    else if (state.phase === 'levelrewards') closePanel()
    else if (state.phase === 'rewards') closePanel()
    else if (state.phase === 'friends') closeFriends()
    else if (state.phase === 'health') acceptHealth()
    else if (state.phase === 'loading') finishBoot()
    else if (state.phase === 'privacy') agreePrivacy()
  },
  action () {
    if (state.phase === 'loading') { finishBoot(); return }
    if (isBlockPlaying()) { blockAct('drop'); return }
    if (state.phase === 'playing' && state.mode !== MODES.EVOLVE) drop()
    else if (state.phase === 'dead') {
      if (state.reviveUsed < maxRevive()) requestRevive()
      else finish()
    } else if (state.phase === 'clear') {
      if (state.levelIndex + 1 < LEVELS.length) startMode(MODES.LEVEL, state.levelIndex + 1)
      else toMenu()
    } else if (state.phase === 'result') startMode(state.mode, state.levelIndex)
    else if (state.phase === 'menu') openPanel('levels')
    else if (state.phase === 'levels') startMode(MODES.LEVEL, Math.min(state.progress, LEVELS.length - 1))
  }
})

// ---------- 主循环 ----------
let lastTime = A.now()

function update (dt) {
  // 「恭喜解锁」浮层：停在哪个界面都要自己消失（不依赖任何页面的渲染逻辑）
  if (state.rewardPop) {
    state.rewardPop.life -= dt
    if (state.rewardPop.life <= 0) state.rewardPop = null
  }
  // 抽奖揭示动画的时钟。放在这里而不是渲染里递增：
  // 渲染可能因为掉帧被调用多次或 0 次，用渲染当计时器会让翻牌速度忽快忽慢。
  if (state.gachaPop) state.gachaPop.t += dt
  // 技能页长按：时间到就弹出说明浮层
  if (state.longPress && !state.skillTip) {
    if (A.now() - state.longPress.startAt >= LONG_PRESS_MS) {
      const lp = state.longPress
      const ef = EV.formatSkillEffect(lp.id, lp.lv)
      state.skillTip = { ...lp, effect: ef }
      state.longPress = null
    }
  }
  // 暂停 / 键位编辑：物理、连击、危险倒计时全部冻结，画面保持原样
  if (state.phase === 'pause' || state.phase === 'keyedit') {
    if (state.toastLife > 0) state.toastLife -= dt
    return
  }
  // 启动加载页：预热任务与最短展示时长都靠真实 dt 推进（不读墙钟，切后台不会瞬跳）。
  // 这里刻意不 return —— 后面的 toast / 粒子等全局计时照常收尾，和其它拦截页一致。
  if (state.phase === 'loading') tickLoading(dt)
  if (state.phase === 'playing') {
    if (state.mode === MODES.EVOLVE) {
      const w = state.evo
      const p = w.player
      const wasAir = !p.onGround
      const vyBefore = p.vy
      updateEvolve(dt)
      // 死了就不要再动镜头/扬尘了，否则结算页背后还在自己演
      if (state.phase === 'playing') {
        updateEvoCamera(dt, w)
        if (wasAir && p.onGround && vyBefore > EVO_FALL_DUST_VY) {
          spawnEvoDust(p.x, w.ground - EV.radiusOf(p.level), 1 + Math.min(1, vyBefore / 2400))
          // 震屏幅度也按落速给：轻放不抖、高处砸下来才抖
          state.evoShake = Math.max(state.evoShake, 0.10 + Math.min(0.16, vyBefore / 14000))
          // 冲击环幅度同理
          state.evoLandRing = Math.max(state.evoLandRing, 0.55 + Math.min(0.45, vyBefore / 4200))
        }
        updateEvoRunDust(dt, w)
      }
    } else if (state.mode === MODES.BLOCK) {
      updateBlock(dt)
    } else {
      // 难度档位由 cfgFor(currentCfg) 现算，不再缓存到 state（旧版 state.difficulty
      // 三处写入、零处读取，是纯死字段；无尽封顶逻辑也在 cfgFor 里，删掉不影响表现）
      // 教学计时：动作类步骤（on）在各触发点推进；信息类步骤（带 hold）停留够久
      // 就进下一步，最后一步讲完自动收尾（没人想一直挂着块牌子）。
      if (state.tutorial > 0) tickTutorial(dt)
      if (state.rage > 0) {
        state.rage -= dt
        if (state.rage <= 0) {
          state.rage = 0
          state.rageCd = RAGE_COOLDOWN
          toast('狂暴结束')
        }
      } else if (state.rageCd > 0) {
        state.rageCd = Math.max(0, state.rageCd - dt)
      }
      world.step(dt, { merge: onMerge, bomb: onBomb })
      checkDeath(dt)
      if (state.phase === 'playing') checkClear()
      if (state.phase === 'playing') checkMovesOut(dt)
      if (state.phase === 'playing') checkStage()
    }
  }
  if (state.comboTimer > 0) {
    state.comboTimer -= dt
    if (state.comboTimer <= 0) { state.comboTimer = 0; state.combo = 0 }
  }
  if (state.shake > 0) state.shake = Math.max(0, state.shake - dt * 1.6)
  if (state.flash > 0) state.flash -= dt
  if (state.toastLife > 0) state.toastLife -= dt
  if (state.stageBanner > 0) state.stageBanner -= dt

  for (let i = state.pops.length - 1; i >= 0; i--) {
    state.pops[i].life -= dt * 1.2
    state.pops[i].y -= dt * 40
    if (state.pops[i].life <= 0) state.pops.splice(i, 1)
  }
  for (let i = state.blasts.length - 1; i >= 0; i--) {
    state.blasts[i].life -= dt * 2
    if (state.blasts[i].life <= 0) state.blasts.splice(i, 1)
  }
  // 合成粒子：受重力下落、寿命衰减
  for (let i = state.particles.length - 1; i >= 0; i--) {
    const p = state.particles[i]
    p.life -= dt
    // 重力按形态给，两类互不干扰：
    //  · noGrav（吸入类 suck）→ 完全不加重力，否则会被拽偏、吸不到该吸的位置，
    //    而「向内吸」正是它与其它所有吞噬特效运动方向相反的关键差别；
    //  · streak（长条拖尾）→ 一半重力，全量会把长条压成一条朝下的粗线，失去拖尾感；
    //  · 其余（圆点/花瓣）→ 全量重力（维持原有的自然下坠手感）。
    if (!p.noGrav) p.vy += (p.shape === 'streak' ? 260 : 520) * dt
    p.x += p.vx * dt
    p.y += p.vy * dt
    if (p.life <= 0) state.particles.splice(i, 1)
  }
  // 合成光环与连击脉冲
  for (let i = state.merges.length - 1; i >= 0; i--) {
    state.merges[i].life -= dt * 2
    if (state.merges[i].life <= 0) state.merges.splice(i, 1)
  }
  if (state.comboFlash > 0) state.comboFlash -= dt
  if (state.evoBanner) {
    state.evoBanner.life -= dt
    if (state.evoBanner.life <= 0) state.evoBanner = null
  }
  if (state.overBanner) {
    state.overBanner.life -= dt
    if (state.overBanner.life <= 0) state.overBanner = null
  }
  if (state.skyBanner) {
    state.skyBanner.life -= dt
    if (state.skyBanner.life <= 0) state.skyBanner = null
  }
  if (state.chainFlash > 0) state.chainFlash = Math.max(0, state.chainFlash - dt)
  if (state.chainPop) {
    state.chainPop.life -= dt
    if (state.chainPop.life <= 0) state.chainPop = null
  }
  if (state.evoPop > 0) state.evoPop = Math.max(0, state.evoPop - dt * 2)

  // 进化模式扬尘：世界坐标 + 自己的重力。
  // 放在这里（而不是 evolving 分支里）是为了让死亡瞬间已经飞起来的尘土继续落完 ——
  // 定格在半空比没有还难看。粒子只在进化模式产生，其他模式下这两行是空转。
  if (state.evoShake > 0) state.evoShake = Math.max(0, state.evoShake - dt * 2.4)
  if (state.evoLandRing > 0) state.evoLandRing = Math.max(0, state.evoLandRing - dt / 0.26)
  for (let i = state.evoDust.length - 1; i >= 0; i--) {
    const d = state.evoDust[i]
    d.life -= dt
    d.vy += 1500 * dt
    d.vx *= Math.pow(0.08, dt)
    d.x += d.vx * dt
    d.y += d.vy * dt
    if (d.life <= 0) state.evoDust.splice(i, 1)
  }

  // 主菜单动画时钟：只在菜单页走动，不进游戏时零开销
  if (state.phase === 'menu') state.menuT += dt
  // 主页引导计时：第 1 步欢迎语停留够久自动进下一步（信息步不逼玩家操作）
  //
  // **新手礼包弹窗打开期间不推进**：弹窗是模态的、盖住整个下半屏，引导条在它下面
  // 根本看不见。若让计时照跑，玩家关掉弹窗时第 1 步早被跳过（甚至整条引导走完），
  // 等于没引导。冻结计时 = 关掉弹窗后从那一步接着讲。
  if (state.phase === 'menu' && state.menuGuide > 0 && !state.newbiePop) {
    state.menuGuideT += dt
    const gconf = MENU_GUIDE_STEPS[state.menuGuide - 1]
    if (gconf && gconf.hold && state.menuGuideT > gconf.hold) {
      if (state.menuGuide >= MENU_GUIDE_STEPS.length) endMenuGuide()
      else { state.menuGuide++; state.menuGuideT = 0 }
    }
  }
}

/**
 * 帧率统计：只给暂停面板显示用。
 *
 * 为什么不复用 dt：dt 被钳到 0.05（防止一帧穿透 50ms 以上），卡顿会被抹平，
 * 量出来永远是 20fps 起的假象 —— 必须用**未裁剪**的原始间隔。
 * 每 0.5 秒结算一次平均，避免数字乱跳。
 */
let fpsValue = 60
let fpsAcc = 0
let fpsFrames = 0

/**
 * 分辨率自动降档（只在真机生效）。
 *
 * 3 倍渲染比 2 倍多 2.25 倍填充量。清晰度是「看得见」的收益，掉帧也是 ——
 * 与其二选一，不如让机器自己决定：连续两个采样窗（约 2 秒）低于 48fps 就退一档，
 * 最多退两档，退到底就不再折腾。
 *
 * 刻意**不在开发工具里生效**：模拟器是软件渲染，帧率天然低，照着它降档只会
 * 把画面变糊，而那个数字不代表真机。判定用 platform === 'devtools'。
 */
const QUALITY_STEPS = [null, 2, 1.5]      // null = 用满 pixelRatio；之后依次退到 2、1.5
let qualityIdx = 0                        // 当前档位下标
let qualityBad = 0                        // 连续「帧率不达标」的采样窗数
let qualityLocked = false

function qualityEnvOk () {
  if (!A.IS_WX) return false
  try {
    const info = A.windowInfo()
    return !!info && info.platform !== 'devtools'
  } catch (e) { return false }
}

/** 当前画质档位对应的画布像素比上限（null 档 = 满档） */
function currentDprCap () {
  const s = QUALITY_STEPS[qualityIdx]
  return s === null || s === undefined ? MAX_RENDER_DPR : s
}

/** 应用当前档位：重设画布 → 重算 scale/布局 → 重建精灵缓存 */
function applyQuality () {
  const cap = currentDprCap()
  A.setupCanvas(canvas, cap)
  measure()                                // measure 内部会 syncSpriteScale，精灵按新倍率重建
  world.setBounds(WALL_PAD, DESIGN_WIDTH - WALL_PAD, ground)
}

function noteFrame () {
  if (qualityLocked || qualityIdx >= QUALITY_STEPS.length - 1) return
  if (!qualityEnvOk()) { qualityLocked = true; return }
  // 只在真正在玩的时候评估：菜单/暂停本来就没在渲染重活
  if (state.phase !== 'playing') { qualityBad = 0; return }
  if (fpsValue < 48) qualityBad++
  else qualityBad = 0
  if (qualityBad >= 2) {
    qualityBad = 0
    qualityIdx++
    applyQuality()
  }
}

function loop () {
  const now = A.now()
  const rawDt = (now - lastTime) / 1000
  let dt = rawDt
  lastTime = now
  if (dt > 0.05) dt = 0.05
  if (dt < 0) dt = 0
  update(dt)
  render()
  if (rawDt > 0 && rawDt < 1) {          // 丢帧过大（切后台回来）不计入，否则数字被一次长停顿带崩
    fpsAcc += rawDt
    fpsFrames++
    if (fpsAcc >= 0.5) {
      fpsValue = fpsFrames / fpsAcc
      fpsAcc = 0
      fpsFrames = 0
      noteFrame()                        // 每个采样窗结算后评估一次是否需要降档
    }
  }
  requestAnimationFrame(loop)
}

// ---------- 绘制工具 ----------
function roundRect (x, y, w, h, r) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

function drawButton (btn, label, color, enabled, fontPx) {
  ctx.globalAlpha = enabled ? 1 : 0.45
  ctx.fillStyle = color
  roundRect(btn.x, btn.y, btn.w, btn.h, 18)
  ctx.fill()
  // label 允许为 null：有些按钮的文字是**动态的**（如「首通奖励 · 还剩 N 张」），
  // 由调用方在 draw 之后按需绘制（字号也不同）。原来这里无条件fillText，
  // 传 null 会真的把「null」三个字母画在按钮上 —— 不是空字符串，是一段占位文本。
  // fontPx 可选：结算页第二行排三颗按钮时，198 宽放不下 36px 的五个字。
  if (label !== null && label !== undefined) {
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold ' + (fontPx || 36) + 'px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(label, btn.x + btn.w / 2, btn.y + btn.h / 2)
  }
  ctx.globalAlpha = 1
}

// ---------- 水果精灵缓存 ----------
/**
 * 每个水果每帧原来要：2 个圆 + 1 次描边 + 1 次 setFont + 1 次 fillText。
 * 场上二三十颗时，光「字体字符串反复解析 + 文字栅格化」就够吃掉一帧大半的预算
 * （ctx.font 是 canvas 里最贵的状态设置之一）。
 *
 * 水果外观只由 (等级, 半径) 决定，而且**同一帧内完全不变化** —— 所以整颗预渲染成
 * 离屏精灵，之后每帧只做一次 drawImage。
 *
 * 半径量化到 0.5px：场上出现的半径只有「物理半径」和「预览缩小版」少数几种，
 * 缓存条数天然有界；再留一个兜底上限，防止异常半径把内存撑爆。
 */
function fruitSprite (level, r) {
  const rr = Math.round(r * 2) / 2
  const key = level + '@' + rr
  const hit = fruitSprites[key]
  if (hit !== undefined) return hit          // 命中过就返回缓存（null 也要缓存，避免反复试建）
  let sp = null
  // 外扩留白：叶子和引信会伸到 r 之外。按形状给不同留白，别一律用 0.5r ——
  // 巨无霸 r=206，0.5r 的留白会让精灵边长从 478 涨到 618，
  // 一张图就吃掉 1.5M 像素，逼近 8M 的总预算（超了就整块清空重建 = 卡顿）。
  //   炸弹引信到 1.42r；菠萝冠叶到 1.33r；柠檬两端到 1.14r；其余在 1.10r 内。
  const over = level === BOMB_LEVEL ? 0.45 : (level === 7 ? 0.35 : 0.16)
  const pad = Math.max(10, rr * over)
  const size = Math.ceil(rr * 2 + pad * 2)
  const ss = spriteSS || 1
  const c = A.createOffscreen(size * ss, size * ss)
  if (c) {
    const g = c.getContext('2d')
    // 画布是 size*ss 的物理像素，这里统一按逻辑像素作图（画完自动被放大 ss 倍）
    g.scale(ss, ss)
    drawFruitArt(g, size / 2, size / 2, rr, level)
    sp = { canvas: c, half: size / 2, size: size }
  }
  if (Object.keys(fruitSprites).length > FRUIT_SPRITE_MAX ||
      spritePixels + size * ss * size * ss > SPRITE_PIX_BUDGET) {
    clearFruitSprites()
  }
  if (sp) spritePixels += size * ss * size * ss
  fruitSprites[key] = sp
  return sp
}

/** 直接画（不缓存）：无离屏画布的环境（Node 单测）与精灵创建失败时走这条 */
function drawFruitDirect (x, y, r, level) {
  drawFruitArt(ctx, x, y, r, level)
}

/**
 * 标题左侧的奶龙小徽标。
 * 原来用 '🍉 ' 当文字前缀 —— 所有水果图标都换成奶龙后，标题上还挂一片西瓜
 * 就成了漏网之鱼；emoji 又换不了形象，所以直接在文字左边画一颗 0 级奶龙。
 * 三处标题字号不同、文字左边界不同，x 由各页面自己给；文字本身保持居中不动。
 */
function drawTitleNailong (x, baseline, r) {
  drawFruitArt(ctx, x, baseline - r * 0.42, r, 0)
}

function drawFruit (x, y, r, level, alpha) {
  ctx.globalAlpha = alpha === undefined ? 1 : alpha
  const sp = fruitSprite(level, r)
  // 目标尺寸显式写成「逻辑尺寸」：精灵本身是 size*ss 的高清图，
  // 不写死目标尺寸的话会被当成 size 逻辑像素再用 scale 拉一次，等于放大两遍。
  if (sp) ctx.drawImage(sp.canvas, x - sp.half, y - sp.half, sp.size, sp.size)
  else drawFruitDirect(x, y, r, level)
  ctx.globalAlpha = 1
}

/** 进度条：关卡目标 / 任务共用 */
function drawBar (x, y, w, label, cur, goal, doneColor, textColor) {
  const done = cur >= goal
  // 数值右对齐贴在条右端、和标签同一行 —— 原来放在「条右侧外」(x+w+14)，
  // 会撞上右边常驻的狂暴段位条；长标签（任务名）时还会被推出屏外。
  ctx.textAlign = 'right'
  ctx.fillStyle = '#9A8572'
  ctx.font = '20px sans-serif'
  ctx.fillText(Math.round(cur) + ' / ' + goal, x + w, y)

  ctx.textAlign = 'left'
  ctx.fillStyle = done ? '#16A34A' : textColor
  ctx.font = 'bold 24px sans-serif'
  ctx.fillText((done ? '✔ ' : '') + label, x, y)

  const by = y + 12
  ctx.fillStyle = 'rgba(0,0,0,0.10)'
  roundRect(x, by, w, 12, 6)
  ctx.fill()
  ctx.fillStyle = done ? '#16A34A' : doneColor
  const p = Math.max(0.02, Math.min(1, cur / goal))
  roundRect(x, by, w * p, 12, 6)
  ctx.fill()
}

/**
 * 关卡达标后的刷星进度条：把 1★/2★/3★ 阈值画在同一条上，
 * 让玩家知道「还得刷多少分才能升星」。
 */
function drawStarBar (x, y, w, cur, goal) {
  const g2 = Math.round(goal * STAR_RATIO[1])
  const g3 = Math.round(goal * STAR_RATIO[2])
  const max = g3

  ctx.textAlign = 'right'
  ctx.fillStyle = '#16A34A'
  ctx.font = 'bold 24px sans-serif'
  ctx.fillText(Math.round(cur) + ' / ' + max, x + w, y)

  ctx.textAlign = 'left'
  ctx.fillStyle = '#16A34A'
  ctx.font = 'bold 24px sans-serif'
  ctx.fillText('✔ 目标达成，继续刷星', x, y)

  const by = y + 12
  ctx.fillStyle = 'rgba(0,0,0,0.10)'
  roundRect(x, by, w, 12, 6)
  ctx.fill()

  // 背景按 1★/2★/3★ 分三段颜色
  const p1 = Math.min(1, goal / max)
  const p2 = Math.min(1, g2 / max)
  ctx.fillStyle = 'rgba(22,163,74,0.35)'
  roundRect(x, by, w * p1, 12, 6)
  ctx.fill()
  ctx.fillStyle = 'rgba(245,158,11,0.35)'
  roundRect(x + w * p1, by, w * (p2 - p1), 12, (p2 >= 1 ? 6 : 0))
  ctx.fill()
  ctx.fillStyle = 'rgba(220,38,38,0.30)'
  roundRect(x + w * p2, by, w * (1 - p2), 12, 0)
  ctx.fill()

  // 当前进度
  ctx.fillStyle = '#16A34A'
  const p = Math.max(0.02, Math.min(1, cur / max))
  roundRect(x, by, w * p, 12, 6)
  ctx.fill()

  // 阈值竖线
  ctx.fillStyle = '#FFFFFF'
  for (const ratio of STAR_RATIO) {
    const px = x + w * Math.min(1, (goal * ratio) / max)
    ctx.fillRect(px - 1, by - 3, 2, 18)
  }

  // 星级阈值说明放到条**下方**左对齐：原来拼在数值后面（x+w+14 起），
  // 「8800 / 9075   2★需 6050 · 3★需 9075」一整串会超出 750 逻辑宽被裁掉右边。
  ctx.fillStyle = '#9A8572'
  ctx.font = '20px sans-serif'
  const starText = cur >= g3 ? '3★已拿满' : (cur >= g2 ? '3★还需 ' + (g3 - cur) : '2★还需 ' + (g2 - cur) + ' · 3★还需 ' + (g3 - cur))
  ctx.fillText(starText, x, by + 34)
}

// ---------- 渲染 ----------
function renderHud () {
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 40px sans-serif'
  ctx.textAlign = 'left'
  ctx.fillText(String(state.score), WALL_PAD + 10, 90)
  ctx.font = '24px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('最高 ' + Math.floor(state.best || 0), WALL_PAD + 10, 130)

  const nf = specOf(state.next)
  ctx.textAlign = 'right'
  ctx.fillStyle = '#9A8572'
  ctx.font = '24px sans-serif'
  ctx.fillText('下一个', DESIGN_WIDTH - WALL_PAD - 10, 80)
  drawFruit(DESIGN_WIDTH - WALL_PAD - 60, 130, nf.r * 0.55, state.next, 0.85)

  ctx.textAlign = 'left'
  ctx.fillStyle = '#F59E0B'
  ctx.font = 'bold 24px sans-serif'
  // 星级并进「复活」这一行：左列原来是 复活(166)/★(202)/目标条(216) 三行挤在一起，
  // ★ 和目标条标签只隔 14px，视觉上粘成一团。
  // 分隔符用单空格：双空格会把整行撑到 x~285，连击大字(左缘 x~263)会压到「★」——真机实测。
  ctx.fillText('复活 ' + state.reviveUsed + '/' + maxRevive() + ' · ★ ' + totalStars(), WALL_PAD + 10, 166)

  // 关卡限步：剩余投放次数必须常驻显示，否则玩家不知道自己快没机会了
  if (state.mode === MODES.LEVEL && state.movesLeft > 0) {
    const low = state.movesLeft <= 5
    const blink = low ? 0.65 + 0.35 * Math.sin(A.now() / 120) : 1
    ctx.textAlign = 'center'
    ctx.globalAlpha = blink
    ctx.fillStyle = state.rage > 0 && state.phase === 'playing' ? '#DC2626' : (low ? '#DC2626' : '#5B4636')
    ctx.font = 'bold 34px sans-serif'
    ctx.fillText(state.rage > 0 && state.phase === 'playing' ? '狂暴免投！' : '剩余 ' + state.movesLeft + ' 次', DESIGN_WIDTH / 2, 108)
    ctx.globalAlpha = 1
  }

  let tag = ''
  if (state.mode === MODES.LEVEL) tag = '第 ' + (state.levelIndex + 1) + ' 关'
  else if (state.mode === MODES.DAILY) tag = '每日挑战'
  else tag = '无尽 · 第 ' + state.stage + ' 阶'
  ctx.textAlign = 'right'
  ctx.fillStyle = '#78716C'
  ctx.font = '22px sans-serif'
  ctx.fillText(tag, DESIGN_WIDTH - WALL_PAD - 10, 180)

  // ---------- 狂暴进度条（常驻 HUD）----------
  // 触发条件必须摆在局内：写在「关于」页里没人看，玩家就只会把狂暴当成随机事件，
  // 而不会主动去攒连击。这里同时给出「还差几次」和「规则本身」两层信息。
  // 只在对局中画：结算页/暂停页背后挂着一块冻结的「狂暴 3.1s」会让人以为还在计时。
  if (state.phase === 'playing') {
    const gx = DESIGN_WIDTH - WALL_PAD - 10
    // gy=240：右列从上到下是 下一个(80)/果实(130)/模式标签(180)/[无尽]本阶剩余(210)/狂暴(240)。
    // 原来 gy=218 和无尽模式的「本阶剩 N 投」(214) 只差 4px，两行字几乎完全叠在一起。
    const gy = 240
    const segW = 26
    const segH = 9
    const gap = 5
    const barW = RAGE_NEED * segW + (RAGE_NEED - 1) * gap
    const filled = state.rage > 0 ? RAGE_NEED : Math.min(RAGE_NEED, state.combo)
    const active = state.rage > 0
    const cooling = !active && state.rageCd > 0

    ctx.textAlign = 'right'
    ctx.font = '22px sans-serif'
    ctx.fillStyle = active ? '#DC2626' : (cooling ? '#9CA3AF' : '#B45309')
    const label = active ? ('狂暴 ' + state.rage.toFixed(1) + 's')
      : (cooling ? ('狂暴冷却 ' + state.rageCd.toFixed(1) + 's')
        : ('狂暴 ' + state.combo + '/' + RAGE_NEED))
    ctx.fillText(label, gx, gy)

    for (let i = 0; i < RAGE_NEED; i++) {
      const x = gx - barW + i * (segW + gap)
      ctx.fillStyle = i < filled ? (active ? '#DC2626' : '#F97316') : 'rgba(120,83,50,0.22)'
      ctx.fillRect(x, gy + 8, segW, segH)
    }
    ctx.font = '18px sans-serif'
    ctx.fillStyle = '#9A8572'
    ctx.fillText('连续合成 ' + RAGE_NEED + ' 次触发 · 得分 x' + RAGE_SCORE_MUL, gx, gy + 40)
  }

  // 无尽阶段软性失败线：剩多少投放预算一目了然，比「堆到顶」温和得多
  if (state.mode === MODES.ENDLESS) {
    const low = state.stageDropsLeft <= 12
    ctx.fillStyle = state.rage > 0 ? '#DC2626' : (low ? '#DC2626' : '#9A8572')
    ctx.font = '20px sans-serif'
    ctx.fillText(state.rage > 0 && state.phase === 'playing' ? '狂暴免投 · 本阶剩 ' + state.stageDropsLeft + ' 投' : '本阶剩 ' + state.stageDropsLeft + ' 投', DESIGN_WIDTH - WALL_PAD - 10, 210)
  }

  // 注意：暂停按钮**不在这里画**。ui.pause 的坐标已经含 safeTop，
  // 而 renderHud 整块被 translate(0, safeTop) 平移过 —— 在这里画会双倍下移。
  // 它由 renderScene 在平移区之外单独绘制（见下方「暂停入口」）。
}

function renderGoal () {
  const x = WALL_PAD + 10
  const w = 400
  if (state.mode === MODES.LEVEL) {
    const cfg = currentCfg()
    if (state.goalReached) {
      drawStarBar(x, 216, w, state.score, cfg.goal)
    } else {
      drawBar(x, 216, w, '第 ' + (state.levelIndex + 1) + ' 关目标', state.score, cfg.goal, '#F59E0B', '#5B4636')
    }
  } else if (state.mode === MODES.ENDLESS) {
    // 阶段里程碑进度条：当前分数 → 本阶目标，给刷分一个看得见的阶段性目标
    drawBar(x, 216, w, '第 ' + state.stage + ' 阶目标', state.score, state.stageGoal, '#F59E0B', '#5B4636')
  } else if (state.quest) {
    drawBar(x, 216, w, '任务 ' + state.quest.text, state.quest.cur(state), state.quest.goal, '#F59E0B', '#5B4636')
  }
}

function renderDanger () {
  if (state.dangerLeft <= 0) return
  const line = deathLineOf()
  const a = 0.18 + 0.18 * Math.sin(A.now() / 90)
  ctx.fillStyle = 'rgba(239,68,68,' + a.toFixed(3) + ')'
  ctx.fillRect(0, 0, DESIGN_WIDTH, line + 20)
  ctx.textAlign = 'center'
  ctx.fillStyle = '#DC2626'
  ctx.font = 'bold 68px sans-serif'
  ctx.fillText(state.dangerLeft.toFixed(1), DESIGN_WIDTH / 2, line + 92)
  ctx.font = 'bold 30px sans-serif'
  ctx.fillText('快消掉顶部水果！', DESIGN_WIDTH / 2, line + 134)
}

function renderCombo () {
  const raging = state.rage > 0
  if (!raging && (state.combo < 2 || state.comboTimer <= 0)) return
  const mul = totalMul()
  // pop 上限压到 0.12：原来 1.3 倍的弹跳会把 40px 字放大成 70px，
  // 纵向横跨 105~195，正好把左列「复活/★」行(y166)整个盖住（真机截图实测）。
  const pop = 1 + Math.min(0.12, (raging ? state.rage : state.comboTimer) * 0.1)
  ctx.save()
  // 挂在 y=144：顶部中央列的固定排版是
  //   剩余N次(108) → 连击(144) → 连击窗口条(170) → 待投水果(DROP_Y=200，顶部≥176)
  // 原来 y150 + 54px 大字 + 1.3 倍弹跳，字底探到 195，和窗口条(184)、待投水果全都叠。
  // 字号 54→40、狂暴 58→44 后单行高度 ≤40，四层互不接触。
  ctx.translate(DESIGN_WIDTH / 2, 144)
  ctx.scale(pop, pop)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if (raging) {
    ctx.fillStyle = '#DC2626'
    ctx.font = 'bold 44px sans-serif'
    ctx.fillText('狂暴 x' + mul, 0, 0)
    ctx.font = '20px sans-serif'
    ctx.fillStyle = '#B45309'
    ctx.fillText('剩余 ' + state.rage.toFixed(1) + 's · 连击 ' + state.combo + ' 次', 0, 26)
  } else {
    ctx.fillStyle = mul >= 4 ? '#DC2626' : '#F97316'
    ctx.font = 'bold 40px sans-serif'
    ctx.fillText('COMBO x' + mul, 0, 0)
    // 「连击 N/4 次」和「狂暴冷却 X.Xs」不再画在这里 —— 右上角的狂暴段位条
    // 已经有同一份信息（原来是两处各画一遍）。这里只留右上角没有的：窗口剩余进度。
    const wf = Math.max(0, Math.min(1, state.comboTimer / COMBO_WINDOW))
    ctx.fillStyle = 'rgba(120,83,50,0.22)'
    ctx.fillRect(-70, 26, 140, 6)
    ctx.fillStyle = mul >= 4 ? '#DC2626' : '#F97316'
    ctx.fillRect(-70, 26, 140 * wf, 6)
  }
  // 连击脉冲环：每次合成炸一圈，强化节奏感（半径收小，别炸到左右两列 HUD）
  if (state.comboFlash > 0) {
    const t = 1 - state.comboFlash / 0.4
    ctx.globalAlpha = Math.max(0, state.comboFlash / 0.4) * 0.6
    ctx.strokeStyle = raging ? '#FCA5A5' : '#F97316'
    ctx.lineWidth = 5
    ctx.beginPath()
    ctx.arc(0, 0, 40 + t * 70, 0, Math.PI * 2)
    ctx.stroke()
    ctx.globalAlpha = 1
  }
  ctx.restore()
}

/** 狂暴期屏幕边缘红光，一眼能看出「现在不一样了」 */
function renderRageGlow () {
  if (state.rage <= 0) return
  const a = 0.30 + 0.22 * Math.sin(A.now() / 100)
  ctx.strokeStyle = 'rgba(220,38,38,' + a.toFixed(3) + ')'
  ctx.lineWidth = 16
  ctx.strokeRect(8, 8, DESIGN_WIDTH - 16, logicHeight - 16)
}

function renderItemBar () {
  ctx.fillStyle = '#F3E8D5'
  ctx.fillRect(0, ground + 6, DESIGN_WIDTH, ITEM_BAR_H)
  for (const b of ui.items) {
    const it = ITEMS.find((i) => i.key === b.key)
    const n = state.items[b.key] || 0
    const usable = n > 0
    // 道具耗尽时，把灰格子变成「看广告补 1 个」的可点提示：
    // 按钮上必须写清要看广告，不能让玩家点下去才知道；补给用完就恢复普通灰态。
    const adHint = !usable && itemAdAvailable()
    ctx.globalAlpha = usable ? 1 : (adHint ? 0.82 : 0.4)
    ctx.fillStyle = it.color
    roundRect(b.x, b.y, b.w, b.h, 16)
    ctx.fill()
    ctx.fillStyle = '#FFFFFF'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = 'bold 30px sans-serif'
    ctx.fillText(it.name, b.x + b.w / 2, b.y + 34)
    ctx.font = '20px sans-serif'
    ctx.globalAlpha = usable ? 0.85 : (adHint ? 0.95 : 0.6)
    ctx.fillText(adHint ? '看广告补 1 个' : it.hint, b.x + b.w / 2, b.y + 66)
    ctx.globalAlpha = 1
    ctx.fillStyle = usable ? '#FFFFFF' : '#E7E5E4'
    ctx.font = 'bold 22px sans-serif'
    ctx.textAlign = 'right'
    ctx.fillText('x' + n, b.x + b.w - 12, b.y + 20)
  }
}

/**
 * 光环：以特效点为中心向外扩张并淡出。
 * style 缺省是 ring —— spawnEvolveBurst 推的旧格式光环没带 style，
 * 走默认分支即保持原样（这里绝不能假设 style 一定存在）。
 */
function drawMergeRings () {
  for (const m of state.merges) {
    // clamp 不是洁癖：吞噬爆发会把「吞掉的石头」(level = -2) 也算进战果，
    // 直接拿去索引 FRUITS[-2] 会让渲染当场抛错。统一走 fruitIndexOf。
    const idx = fruitIndexOf(m.level)
    const style = m.style || 'ring'
    const t = 1 - m.life
    const base = FRUITS[idx].r
    const a = Math.max(0, m.life) * 0.8
    // m.color 允许调用方精确指定（爆发要用「战果主色」，未必等于 m.level 的配色）
    const col = m.color || FRUITS[idx].color
    ctx.globalAlpha = a
    ctx.strokeStyle = style === 'nova' ? '#FFFFFF' : col
    if (style === 'flat') {
      // 横向裂纹 / 地震波：一段变宽的横线，两端渐隐
      const w = base * (1.2 + t * 2.4)
      ctx.lineWidth = 6 + t * 6
      ctx.strokeStyle = col
      ctx.beginPath()
      ctx.moveTo(m.x - w, m.y)
      ctx.lineTo(m.x + w, m.y)
      ctx.stroke()
    } else if (style === 'ripple') {
      // 涟漪：三层同心圆，粗细递减 —— 与单环的差别就在「多圈」
      const rr = base * (0.5 + t * 1.5 + m.ring * 0.28)
      ctx.lineWidth = 5 - m.ring * 1.4
      ctx.beginPath()
      ctx.arc(m.x, m.y, rr, 0, Math.PI * 2)
      ctx.stroke()
    } else if (style === 'nova') {
      // 冲击波：双圈，一圈白一圈水果色
      const rr = base * (0.8 + t * 2.2)
      ctx.lineWidth = 8
      ctx.beginPath()
      ctx.arc(m.x, m.y, rr, 0, Math.PI * 2)
      ctx.stroke()
      ctx.strokeStyle = col
      ctx.lineWidth = 4
      ctx.beginPath()
      ctx.arc(m.x, m.y, rr * 0.68, 0, Math.PI * 2)
      ctx.stroke()
    } else {
      const rr = base * (0.6 + t * 1.1 + (m.ring || 0) * 0.2)
      ctx.lineWidth = 6
      ctx.beginPath()
      ctx.arc(m.x, m.y, rr, 0, Math.PI * 2)
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }
}

/** 粒子：dot 圆点 / streak 长条（带拖尾朝向）/ petal 椭圆花瓣 */
function drawParticlesFx () {
  for (const p of state.particles) {
    const a = Math.max(0, Math.min(1, p.life / p.maxLife))
    ctx.globalAlpha = a
    ctx.fillStyle = p.color
    if (p.shape === 'streak') {
      // 长条：沿速度方向拉长，用 vx/vy 定角度。速度为 0 时退化成圆点，
      // 否则 atan2(0,0) = 0 会把所有静止粒子都画成横条。
      const sp = Math.sqrt(p.vx * p.vx + p.vy * p.vy)
      const ang = sp > 1 ? Math.atan2(p.vy, p.vx) : 0
      const len = Math.min(30, 6 + sp * 0.028)
      ctx.save()
      ctx.translate(p.x, p.y)
      ctx.rotate(ang)
      ctx.beginPath()
      ctx.ellipse(len * 0.4, 0, len, Math.max(1.6, p.r * 0.6), 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
    } else if (p.shape === 'petal') {
      ctx.beginPath()
      ctx.ellipse(p.x, p.y, p.r * 1.8, p.r, Math.atan2(p.vy, p.vx), 0, Math.PI * 2)
      ctx.fill()
    } else {
      ctx.beginPath()
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.globalAlpha = 1
  }
}

function renderScene () {
  ctx.fillStyle = '#FFF8E7'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  const line = deathLineOf()
  ctx.save()
  ctx.setLineDash([12, 10])
  ctx.strokeStyle = state.dangerLeft > 0 ? '#DC2626' : '#FCA5A5'
  ctx.lineWidth = state.dangerLeft > 0 ? 6 : 3
  ctx.beginPath()
  ctx.moveTo(WALL_PAD, line)
  ctx.lineTo(DESIGN_WIDTH - WALL_PAD, line)
  ctx.stroke()
  ctx.restore()

  ctx.strokeStyle = '#E5D5B7'
  ctx.lineWidth = 6
  ctx.beginPath()
  ctx.moveTo(WALL_PAD, 0)
  ctx.lineTo(WALL_PAD, ground)
  ctx.lineTo(DESIGN_WIDTH - WALL_PAD, ground)
  ctx.lineTo(DESIGN_WIDTH - WALL_PAD, 0)
  ctx.stroke()

  for (const b of world.bodies) {
    if (b.alive) drawFruit(b.x, b.y, b.r, b.level)
  }
  for (const b of state.blasts) {
    ctx.globalAlpha = Math.max(0, b.life)
    ctx.strokeStyle = '#F59E0B'
    ctx.lineWidth = 12
    ctx.beginPath()
    ctx.arc(b.x, b.y, BOMB_RADIUS * (1 - b.life) + 12, 0, Math.PI * 2)
    ctx.stroke()
    ctx.globalAlpha = 1
  }
  // 光环与粒子抽成了独立函数：合成模式（renderScene）和跑跳吃（renderEvolve）
  // 都要画它们。以前只有 renderScene 画 —— 而吞噬特效 / 收尾爆发 / 进化爆发
  // 全是往 state.particles、state.merges 里推的，等于**跑跳吃模式里特效全部不显示**。
  drawMergeRings()
  drawParticlesFx()
  if (state.phase === 'playing') {
    const gx = clampAim(state.aimX)
    // 瞄准引导线：从待投水果垂直向下，精确指示落点（操作手感核心）
    ctx.save()
    ctx.globalAlpha = 0.4
    ctx.strokeStyle = state.rage > 0 ? '#FCA5A5' : '#FDE68A'
    ctx.lineWidth = 3
    ctx.setLineDash([8, 10])
    ctx.beginPath()
    ctx.moveTo(gx, dropYOf() + specOf(state.current).r)
    ctx.lineTo(gx, ground)
    ctx.stroke()
    ctx.setLineDash([])
    // 落点小三角标记
    ctx.globalAlpha = 0.55
    ctx.fillStyle = state.rage > 0 ? '#FCA5A5' : '#FDE68A'
    ctx.beginPath()
    ctx.moveTo(gx, ground - 12)
    ctx.lineTo(gx - 11, ground)
    ctx.lineTo(gx + 11, ground)
    ctx.closePath()
    ctx.fill()
    ctx.restore()
    drawFruit(gx, dropYOf(), specOf(state.current).r, state.current, 0.9)
  }
  for (const p of state.pops) {
    const a = Math.max(0, p.life)
    const sc = 1 + 0.45 * (1 - p.life)   // 出生略大，淡出时再放大，做出弹跳感
    ctx.save()
    ctx.globalAlpha = a
    ctx.translate(p.x, p.y)
    ctx.scale(sc, sc)
    ctx.fillStyle = p.color || '#16A34A'
    ctx.font = 'bold 34px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    ctx.fillText(p.text, 0, 0)
    ctx.restore()
  }
  // HUD 整块下移 safeTop：小游戏画布从屏幕最顶端开始，刘海机型上 y=0
  // 就落在灵动岛/刘海底下。整块平移比逐个改 y 字面量更不容易漏（HUD 有
  // 十几处写死的坐标），而且 renderCombo 内部自带 translate，嵌套也不会串。
  ctx.save()
  if (safeTop > 0) ctx.translate(0, safeTop)
  renderHud()
  renderGoal()
  // 连击/狂暴大字、危险倒计时只在**对局中**画 —— 结算页/暂停页/死亡页背后
  // 还挂着「狂暴 x10 剩余 3.5s」「快消掉顶部水果！」既脏又误导（时间明明冻结了）。
  if (state.phase === 'playing') {
    renderDanger()
    renderCombo()
  }
  ctx.restore()
  if (state.phase === 'playing') renderRageGlow()
  // 暂停入口：UI 坐标是绝对屏幕坐标（已含 safeTop），所以画在平移区之外
  if (state.phase === 'playing') drawButton(ui.pause, '暂停', '#78716C', true)
  renderStageBanner()
}

/** 升阶横幅：达标瞬间弹出的「第 N 阶!」大字，1.8 秒内淡出 */
function renderStageBanner () {
  if (state.stageBanner <= 0) return
  const a = Math.min(1, state.stageBanner / 0.6)
  const scale = 1 + (1 - Math.min(1, state.stageBanner / 1.8)) * 0.25
  ctx.save()
  ctx.globalAlpha = a
  ctx.translate(DESIGN_WIDTH / 2, logicHeight * 0.34)
  ctx.scale(scale, scale)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#F59E0B'
  ctx.font = 'bold 72px sans-serif'
  ctx.fillText('第 ' + state.stage + ' 阶!', 0, 0)
  ctx.font = '30px sans-serif'
  ctx.fillStyle = '#B45309'
  ctx.fillText('目标 ' + state.stageGoal + ' 分', 0, 52)
  ctx.restore()
}

// ---------- 进化模式：镜头 / 扬尘 ----------
/**
 * 确定性伪随机，只给「背景装饰」用：同一个格子编号永远得到同一座山。
 *
 * 刻意不用 RNG.random()，也不用 Math.random()：
 *   - 用 RNG 的话，渲染一帧就消耗一次随机数，会打乱每日挑战的投放序列；
 *   - 用 Math.random 的话每帧值都在变，山会原地疯狂抖动。
 * 这里要的是「无限铺开、但每格固定」，纯函数正好。
 */
function hash01 (n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453
  return s - Math.floor(s)
}

/**
 * 世界 → 屏幕的变换。
 * 顺序是 translate(地面) → scale(缩放) → translate(-偏移)：世界点 (x, ground)
 * 正好落在屏幕 y=ground 上，也就是跑道的接触线。
 * off 传「相机位置 × 层倍率」就得到该视差层的偏移。
 */
function evoWorldTransform (vs, off, shakeX, shakeY) {
  ctx.translate(shakeX || 0, shakeY || 0)
  ctx.translate(0, ground)
  ctx.scale(vs, vs)
  ctx.translate(-off, -ground)
}

/**
 * 镜头：跟随目标 + 按速度预判，再缓动过去。
 * 即时跟随在大屏上很晕（冲刺时画面「啪」地跳一下），纯缓动又会拖尾，
 * 所以「预判 + 缓动」一起上：提前看得到要去的地方，画面又不跳。
 */
function updateEvoCamera (dt, w) {
  const viewW = DESIGN_WIDTH * EVOLVE_VIEW_SPREAD
  const base = EV.cameraX(w, viewW)
  let target = base
  if (w.width > viewW) {
    const look = Math.max(-EVO_LOOKAHEAD_MAX,
      Math.min(EVO_LOOKAHEAD_MAX, w.player.vx * EVO_LOOKAHEAD))
    target = Math.max(0, Math.min(w.width - viewW, base + look))
  }
  if (state.evoCamX == null) state.evoCamX = target
  else state.evoCamX += (target - state.evoCamX) * Math.min(1, dt * EVO_CAM_LERP)
}

/** 落地扬尘：从落点向两侧溅出的短命颗粒（世界坐标，跟着镜头滚） */
function spawnEvoDust (x, y, strength) {
  if (state.evoDust.length > EVO_DUST_MAX) return
  const n = Math.max(6, Math.min(9, Math.round(4 + strength * 4)))
  for (let i = 0; i < n; i++) {
    const side = i % 2 === 0 ? -1 : 1
    state.evoDust.push({
      x: x + (i - n / 2) * 6,
      y: y + 2,
      vx: side * (120 + (i % 4) * 60),
      vy: -160 - (i % 3) * 75,
      // 粒子要够大够久才「读得到」：原来 r=5~11 / life=0.4，
      // 在 528px 宽的屏上只剩 3~7px，一闪就没了，等于白做。
      r: 12 + (i % 3) * 6,
      life: 0.58
    })
  }
}

/** 跑动扬尘：按住方向键在地面跑时，每 0.16 秒在脚后跟拖一小撮土 */
function updateEvoRunDust (dt, w) {
  const p = w.player
  state.evoRunDustT -= dt
  if (!p.onGround || Math.abs(p.vx) < 200 || p.dashLeft > 0) return
  if (state.evoRunDustT > 0) return
  state.evoRunDustT = 0.16
  if (state.evoDust.length > EVO_DUST_MAX - 3) return
  const foot = w.ground - EV.radiusOf(p.level) * 0.25
  for (let i = 0; i < 2; i++) {
    state.evoDust.push({
      x: p.x - p.face * (10 + i * 12),
      y: foot,
      vx: -p.face * (40 + i * 40),
      vy: -60 - i * 40,
      r: 4 + i * 2,
      life: 0.30
    })
  }
}

/** 扬尘粒子（世界坐标，调用方已在世界变换里） */
function drawEvoDust () {
  for (const d of state.evoDust) {
    // 颜色必须比路面深。这条踩过坑：路面是浅沙色（#EFE1BC），先按「扬起的浮尘更亮」
    // 的逻辑给了 #F8F0DA，结果在 528px 截图上完全看不见 —— 浅色叠浅色等于没画。
    // 改成深沙色之后，跑动时脚后跟那几撮土才真的「拖」得出来。
    ctx.globalAlpha = Math.max(0, Math.min(0.78, d.life * 1.5))
    ctx.beginPath()
    ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2)
    ctx.fillStyle = '#B9A176'
    ctx.fill()
  }
  ctx.globalAlpha = 1
}

/**
 * 滚石：贴地碾过来的石头。
 *
 * 为什么要单独一套画法：石头贴图是**圆对称**的，直接平移过去看就像一颗石头在滑，
 * 完全读不出「在滚」。所以这里做两件事：
 *   ① 叠辐条，按位移量自转 —— 有刻痕才看得出转动方向；
 *   ② 脚下压一条扁阴影，把它钉在地面上（不然像浮在半空）。
 */
function drawEvoRoller (d, alpha) {
  const r = d.r
  // 滚动角度 = 位移 / 半径（无滑动滚动）。x 变小角也变小，方向天然正确。
  const ang = d.x / r
  if (d.warn <= 0) {
    ctx.globalAlpha = 0.26 * alpha
    ctx.fillStyle = '#4B3F2F'
    ctx.beginPath()
    ctx.ellipse(d.x, d.y + r * 0.94, r * 1.08, r * 0.24, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.globalAlpha = 1
  }
  ctx.save()
  ctx.translate(d.x, d.y)
  ctx.rotate(ang)
  drawFruit(0, 0, r, STONE_LEVEL, alpha)
  // 辐条：三条线跨 180°，视觉上就是六根，够读出转动
  ctx.strokeStyle = 'rgba(58,46,34,0.5)'
  ctx.lineWidth = Math.max(3, r * 0.10)
  ctx.lineCap = 'round'
  for (let k = 0; k < 3; k++) {
    const a = (k * Math.PI) / 3
    ctx.beginPath()
    ctx.moveTo(Math.cos(a) * r * 0.20, Math.sin(a) * r * 0.20)
    ctx.lineTo(Math.cos(a) * r * 0.76, Math.sin(a) * r * 0.76)
    ctx.stroke()
  }
  ctx.restore()
}

/**
 * 画一层视差。内容铺在「层坐标」里，用格子编号无限平铺 ——
 * 所以场地再长也不会出现「跑到头背景就没了」。
 */
/**
 * 当前帧的「天空带顶」（屏幕逻辑坐标）。云朵要按天空实际高度分布，
 * 否则带一拉高，上半片天空就只剩纯色 —— 这正是长屏手机上「上半屏白屏」的另一半原因。
 */
let evoSkyTop = 0

function drawEvoLayer (L, camX, viewW) {
  const tile = L.tile
  const off = camX * L.sp
  const i0 = Math.floor(off / tile) - 1
  const i1 = Math.ceil((off + viewW) / tile) + 1
  for (let i = i0; i <= i1; i++) {
    const bx = i * tile
    if (L.key === 'hill') {
      // 远山：两座圆弧山丘。半径够大才显得平缓，「远」就是靠平缓读出来的
      for (let j = 0; j < 2; j++) {
        const hj = hash01(i * 7.9 + j * 13.3 + L.seed)
        const R = L.top * 0.55 + hj * L.vary
        const crest = ground - (L.top * 0.5 + hash01(i * 3.1 + j + L.seed) * L.vary)
        ctx.beginPath()
        ctx.arc(bx + (j * 0.5 + hj * 0.45) * tile, crest + R, R, 0, Math.PI * 2)
        ctx.fillStyle = L.body
        ctx.fill()
      }
      // 云：天空占了很大一块，不填就是一片死白。云也在最远层，跟着山一起慢慢移。
      // 每格两朵（一高一低、一大一小），天际线才不会平均得像张纸。
      // ⚠️ 这里画在**世界坐标**里（外层 translate(0,ground) → scale(vs)），
      //    所以按比例算出来的屏幕高度必须换算回世界高度，直接拿屏幕值当世界值用，
      //    云会被整体压到地平线附近（换算漏了 vs，实测云 y 会落到地面以下）。
      const skyH = ground - evoSkyTop
      const skyWorldH = skyH * EVOLVE_VIEW_SPREAD   // 天空在世界坐标里的高度
      for (let j = 0; j < 2; j++) {
        const hc = hash01(i * 5.7 + j * 23.1 + L.seed + 3)
        // 屏幕纵向比例：j=0 低云（天空 42%~60% 处），j=1 高云（18%~34% 处）
        const frac = j === 0 ? 0.42 + hc * 0.18 : 0.18 + hc * 0.16
        const cy = ground - skyWorldH * (1 - frac)
        const cx = bx + (j * 0.5 + hc * 0.5) * tile
        const cr = (j === 0 ? 56 : 38) + hc * 26
        ctx.fillStyle = j === 0 ? 'rgba(255,255,255,0.82)' : 'rgba(255,255,255,0.62)'
        for (let k = 0; k < 3; k++) {
          ctx.beginPath()
          ctx.arc(cx + (k - 1) * cr * 0.85, cy + (k === 1 ? -cr * 0.28 : 0),
                  cr * (k === 1 ? 1 : 0.72), 0, Math.PI * 2)
          ctx.fill()
        }
      }
    } else if (L.key === 'tree') {
      for (let j = 0; j < 2; j++) {
        const hj = hash01(i * 9.1 + j * 17.7 + L.seed)
        const cx = bx + (j * 0.5 + hj * 0.4) * tile
        const th = L.top * 0.55 + hj * L.vary
        const cw = th * 0.40
        ctx.fillStyle = L.edge
        ctx.fillRect(cx - 5, ground - th * 0.42, 10, th * 0.42)
        ctx.fillStyle = L.body
        ctx.beginPath(); ctx.arc(cx, ground - th * 0.62, cw * 1.12, 0, Math.PI * 2); ctx.fill()
        ctx.beginPath(); ctx.arc(cx - cw * 0.78, ground - th * 0.42, cw * 0.82, 0, Math.PI * 2); ctx.fill()
        ctx.beginPath(); ctx.arc(cx + cw * 0.78, ground - th * 0.44, cw * 0.78, 0, Math.PI * 2); ctx.fill()
      }
    } else if (L.key === 'bush') {
      for (let j = 0; j < 3; j++) {
        const hj = hash01(i * 4.3 + j * 11.9 + L.seed)
        const r = L.top * 0.5 + hj * L.vary
        ctx.beginPath()
        ctx.arc(bx + (j / 3 + hj * 0.28) * tile, ground - r * 0.55, r, 0, Math.PI * 2)
        ctx.fillStyle = j % 2 ? L.body : L.edge
        ctx.fill()
      }
    } else {
      // 前景草：细长三角形。刻意不让它长过地面线太多，
      // 否则会挡住小等级玩家（1 级葡萄半径只有 22 世界单位，比草还矮）
      for (let j = 0; j < 4; j++) {
        const hj = hash01(i * 6.1 + j * 7.3 + L.seed)
        const cx = bx + (j / 4 + hj * 0.2) * tile
        const gh = 34 + hj * 44
        const base = ground + 52
        ctx.fillStyle = L.body
        ctx.beginPath()
        ctx.moveTo(cx - 9, base)
        ctx.lineTo(cx + (hj - 0.5) * 26, base - gh)
        ctx.lineTo(cx + 9, base)
        ctx.closePath()
        ctx.fill()
      }
    }
  }
}

/**
 * 跑道。地面线以下铺一层有厚度的路面 —— 只有一条线的地面会让角色像浮在纸上，
 * 「横向跑道」的观感立不起来。
 */
function drawEvoTrack (w, camX, viewW, trackGrad) {
  const x0 = camX - 60
  const x1 = camX + viewW + 60
  const top = ground
  const h = EVO_TRACK_H
  // 路由外面缓存好的渐变（见 evoGradients）；没传就现算，保证这个函数单独可调用
  ctx.fillStyle = trackGrad || evoGradients(evoSkyTop, ground + h).track
  ctx.fillRect(x0, top, x1 - x0, h)
  // 上沿亮线：跑道的「起跑线」，同时也是掉落物的接触线，必须清晰
  ctx.fillStyle = '#D9C69A'
  ctx.fillRect(x0, top, x1 - x0, 8)
  ctx.fillStyle = 'rgba(255,255,255,0.62)'
  ctx.fillRect(x0, top, x1 - x0, 3)
  // 跑道纹路：等距短杠。滚动时才有「我在跑」的参照，
  // 没有它玩家分不清是自己动了还是背景动了。
  // 必须画得短而浅 —— 画满整条路面会变成一排栅栏/草丛，喧宾夺主
  ctx.fillStyle = 'rgba(178,155,113,0.34)'
  for (let gx = 0; gx <= w.width; gx += 150) {
    ctx.fillRect(gx, top + 13, 5, 26)
  }
}

/**
 * 渐进式渐变缓存。
 * 天空 / 雾 / 跑道这几条渐变只跟布局有关，却要每帧重建一次 ——
 * Canvas 的 createLinearGradient 每次都要重新解析色标，60fps 下是白白的开销。
 * 缓存 key 里带上 ground 和逻辑高度，所以换机型 / resize 后会自动失效重算，
 * 不需要在 layout() 里额外清（那还会有「在声明前被调用」的暂时性死区风险）。
 * 真正每帧必须现算的只剩「场地两端渐隐」那两条（它们跟镜头位置有关）。
 */
let evoGradCache = null
function evoGradients (bandTop, bandBottom) {
  const key = bandTop + '|' + bandBottom + '|' + ground + '|' + logicHeight
  if (evoGradCache && evoGradCache.key === key) return evoGradCache
  const sky = ctx.createLinearGradient(0, bandTop, 0, bandBottom)
  sky.addColorStop(0, '#FFFDF7')
  sky.addColorStop(0.52, '#FDF5E2')
  sky.addColorStop(1, '#F8EBCB')
  const fog = ctx.createLinearGradient(0, ground - 780, 0, ground)
  fog.addColorStop(0, 'rgba(255,250,238,0)')
  fog.addColorStop(0.55, 'rgba(255,250,238,0.38)')
  fog.addColorStop(1, 'rgba(255,248,231,0.22)')
  const track = ctx.createLinearGradient(0, ground, 0, ground + EVO_TRACK_H)
  // 路面顶色必须和天空底色（#F8EBCB）拉开一档明度，否则地平线只剩那根白线在撑，
  // 「抬起来的路面」就退化成一张贴纸。这是反复截图比对后定下的三档沙色。
  track.addColorStop(0, '#EFE1BC')
  track.addColorStop(0.42, '#E4D3A6')
  track.addColorStop(1, '#CBB48A')
  const under = ctx.createLinearGradient(0, bandBottom, 0, Math.max(bandBottom + 1, logicHeight))
  under.addColorStop(0, '#CBB48A')
  under.addColorStop(1, '#B7A074')
  evoGradCache = { key: key, sky: sky, fog: fog, track: track, under: under }
  return evoGradCache
}

// ---------- 进化模式场景 ----------
/** 进化模式场景：视差远景 + 跑道 + 掉落物 + 玩家 + 扬尘 */
function renderEvolve () {
  const w = state.evo
  const p = w.player
  // 横版视角：横向可见 1.5 屏（原来只 1 屏，太窄），等比缩放后裁进一条
  // 比宽度更矮的「视角带」—— 上留 HUD、下留虚拟按键，观感接近横版跑酷。
  const vs = 1 / EVOLVE_VIEW_SPREAD
  const viewW = DESIGN_WIDTH * EVOLVE_VIEW_SPREAD
  // 带顶自适应：**优先贴住 HUD 下沿**，而不是固定减 900。
  // 长屏手机上 ground 会低到 1400+，ground-900 就落到了屏幕中上部，上方一大块纯色=白屏；
  // 这里取「天空顶」与「至少 320 高」的较小值，保证矮屏也不会把带压没。
  const bandTop = Math.max(0, Math.min(EVOLVE_SKY_TOP, ground - 320))
  const bandBottom = ground + EVO_TRACK_H
  // 云朵按天空高度比例分布（drawEvoLayer 里用），否则带变高后上半片依然是空的
  evoSkyTop = bandTop
  // 镜头优先用 update() 里缓动过的值；单测直接 render() 时没跑过 update，回退到即时跟随
  const camX = state.evoCamX == null ? EV.cameraX(w, viewW) : state.evoCamX
  // 震屏用确定性正弦而不是随机数：随机抖动每帧都不同，看起来像画面撕裂
  const shk = state.evoShake
  const shakeX = shk > 0 ? Math.sin(shk * 92) * shk * 16 : 0
  const shakeY = shk > 0 ? Math.cos(shk * 71) * shk * 10 : 0

  const gr = evoGradients(bandTop, bandBottom)

  // 视角带之外的底色要分别铺：
  //   上方留白 = 天空顶色（否则画面最上面会出现一条比天空略深的边）
  //   下方留白 = 跑道底色（否则跑道下面露出一条浅色带，看起来像悬空的台阶）
  ctx.fillStyle = '#CBB48A'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)
  if (bandTop > 0) {
    ctx.fillStyle = '#FFFDF7'
    ctx.fillRect(0, 0, DESIGN_WIDTH, bandTop)
  }
  if (bandBottom < logicHeight) {
    // 跑道再往下一路压暗：看起来是「厚实的路面」，而不是到带底被一刀切断
    ctx.fillStyle = gr.under
    ctx.fillRect(0, bandBottom, DESIGN_WIDTH, logicHeight - bandBottom)
  }

  ctx.save()
  // 只在带内绘制：水果从带顶掉进来，不会糊到上方 HUD
  ctx.beginPath()
  ctx.rect(0, bandTop, DESIGN_WIDTH, bandBottom - bandTop)
  ctx.clip()

  // ① 天空（屏幕坐标，不跟镜头动）
  ctx.fillStyle = gr.sky
  ctx.fillRect(0, bandTop, DESIGN_WIDTH, bandBottom - bandTop)

  // ② 三层背景视差（世界坐标，各乘自己的相机倍率）
  for (const L of EVO_BACK_LAYERS) {
    ctx.save()
    evoWorldTransform(vs, camX * L.sp)
    drawEvoLayer(L, camX, viewW)
    ctx.restore()
  }

  // ③ 远景雾化（屏幕坐标）：近实远虚。没有它，三层视差会糊成一张平面。
  // 关键是**雾要压在贴近地平线的那一段**：山和树的根都在地面上，
  // 那里才是"远"；天空本身是通透的，把雾铺满整条带会把云糊成鬼影。
  ctx.fillStyle = gr.fog
  ctx.fillRect(0, ground - 780, DESIGN_WIDTH, 780)

  // ③' 天象染色：压在天空 + 三层视差之上，跑道/水果/玩家在 ④ 里画，不受影响。
  // 变的是场景氛围，不是可读性 —— 所以没有一种天象会真的遮住掉落物。
  if (w.skyId && SKY_TINT[w.skyId]) {
    ctx.fillStyle = SKY_TINT[w.skyId]
    ctx.fillRect(0, bandTop, DESIGN_WIDTH, bandBottom - bandTop)
    // 横风：几条随时间滚动的斜线，让「风往哪边吹」看得见（纯装饰，不参与物理）
    if (w.skyId === 'wind') {
      ctx.strokeStyle = 'rgba(255,255,255,0.55)'
      ctx.lineWidth = 3
      const off = (w.t * 220) % 260
      for (let i = -1; i < 9; i++) {
        const yy = bandTop + 60 + i * 130
        ctx.beginPath()
        ctx.moveTo(-60 + off, yy)
        ctx.lineTo(70 + off, yy - 34)
        ctx.stroke()
      }
    }
  }

  // 极夜：四周压暗、中央留亮。必须画在 ④（跑道/掉落物/玩家）**之前**，
  // 只压天空与视差背景 —— 画在后面的话边缘 0.52 的暗角会把正在落下的
  // 水果一起压暗，玩家看不清就被砸死，那就成了用公平换氛围。
  if (w.skyId === 'night') {
    const midY = (bandTop + bandBottom) / 2
    const vg = ctx.createRadialGradient(DESIGN_WIDTH / 2, midY, 110,
                                        DESIGN_WIDTH / 2, midY, 640)
    vg.addColorStop(0, 'rgba(15,23,42,0)')
    vg.addColorStop(1, 'rgba(15,23,42,0.52)')
    ctx.fillStyle = vg
    ctx.fillRect(0, bandTop, DESIGN_WIDTH, bandBottom - bandTop)
  }

  // ④ 跑道 / 掉落物 / 玩家（世界坐标，1:1 跟镜头；震屏也只作用在这一层）
  ctx.save()
  evoWorldTransform(vs, camX, shakeX, shakeY)

  drawEvoTrack(w, camX, viewW, gr.track)

  // 涨潮：有效地面被抬高 w.tide，原地面到新地面之间铺一层半透明水带。
  // 玩家和掉落物此时都落在水面上（逻辑层用 EV.groundY 判定），观感才对得上。
  if (w.tide > 0) {
    const waterY = EV.groundY(w)
    ctx.fillStyle = 'rgba(8,145,178,0.30)'
    ctx.fillRect(camX - 60, waterY, viewW + 120, w.tide)
    ctx.fillStyle = 'rgba(255,255,255,0.62)'
    ctx.fillRect(camX - 60, waterY, viewW + 120, 5)
  }

  // 场地两端：不画硬线 —— 一条贯穿全屏的竖线会在远景上划出一道疤，
  // 把刚做出来的纵深全毁掉。改成「贴着边界最暗、向场内渐隐」的窄带：
  // 走到头能看出「没了」，画面又不会被切断。
  // 渐隐带高度必须跟着「实际天空高度」走（带高现在是自适应的）：
  // 写死 900 的话，长屏上淡出只到半空，剩下的跑道边界会露出一条硬边。
  const edgeH = (ground - bandTop) / vs
  for (let side = 0; side < 2; side++) {
    const inward = side === 0 ? 1 : -1          // 渐隐方向：从边界指向场地内侧
    const ex = side === 0 ? WALL_PAD : w.width - WALL_PAD
    const eg = ctx.createLinearGradient(ex, 0, ex + inward * 130, 0)
    eg.addColorStop(0, 'rgba(122,101,71,0.30)')
    eg.addColorStop(1, 'rgba(122,101,71,0)')
    ctx.fillStyle = eg
    ctx.fillRect(Math.min(ex, ex + inward * 130), ground - edgeH, 130, edgeH)
  }

  // 落地冲击环：在所有地面元素之下先铺一圈扩散的椭圆环。
  // 只靠几颗小粒子，玩家读不出「砸下来了」；一个从脚底向外扩的环是一句话就懂的语言。
  if (state.evoLandRing > 0) {
    const k = 1 - state.evoLandRing          // 0 → 1 展开进度
    const rr = EV.radiusOf(p.level) * (1.2 + k * 3.2)
    // 深沙色：浅色环在浅色跑道上根本看不见（同 drawEvoDust 的坑）
    ctx.globalAlpha = 0.55 * (1 - k)
    ctx.strokeStyle = '#9E8659'
    ctx.lineWidth = 8 * (1 - k * 0.6)
    ctx.beginPath()
    ctx.ellipse(p.x, w.ground + 5, rr, rr * 0.30, 0, 0, Math.PI * 2)
    ctx.stroke()
    ctx.globalAlpha = 1
  }

  // 扬尘画在掉落物之下：它是地面的一部分，压在水果上面会显得脏
  drawEvoDust()

  // 掉落物：比自己大的套红圈 —— 「能不能吃」必须一眼可辨，
  // 否则玩家要记住 15 个等级的大小顺序，认知负担太重
  // ⚠️ 必须先画下面那层：水果有了碰撞体积之后会叠起来，
  // 按数组顺序画会出现「下层盖住上层」，看着又像穿模了（排序只影响绘制，不动逻辑数组）
  const dropOrder = w.drops.slice().sort((a, b) => b.y - a.y)
  for (const d of dropOrder) {
    const lethal = d.level === STONE_LEVEL || d.level > p.level
    if (lethal) {
      ctx.beginPath()
      ctx.arc(d.x, d.y, d.r + 7, 0, Math.PI * 2)
      ctx.strokeStyle = 'rgba(220,38,38,0.6)'
      ctx.lineWidth = 4
      ctx.stroke()
    }
    // 金果：超载期间的专属食物。外面套一圈金环，和普通的绿色巨无霸一眼可分
    if (d.golden) {
      ctx.beginPath()
      ctx.arc(d.x, d.y, d.r + 12, 0, Math.PI * 2)
      ctx.strokeStyle = 'rgba(250,204,21,0.95)'
      ctx.lineWidth = 6
      ctx.stroke()
    }
    // 巨兽：橙金环叠在红圈之外。冲刺可以撞碎，所以必须和普通石头区分开 ——
    // 玩家得一眼看出「这颗值得冲一下」。
    if (d.elite) {
      ctx.beginPath()
      ctx.arc(d.x, d.y, d.r + 18, 0, Math.PI * 2)
      ctx.strokeStyle = 'rgba(249,115,22,0.95)'
      ctx.lineWidth = 8
      ctx.stroke()
    }
    // 即将腐烂时闪烁，提示「快没了，别在这浪费时间」
    let alpha = 1
    if (d.landed && d.rot > 0) alpha = 0.35 + 0.65 * Math.abs(Math.sin(d.rot * 10))
    if (d.roll) drawEvoRoller(d, alpha)
    else drawFruit(d.x, d.y, d.r, d.level, alpha)
  }

  // 玩家：无敌帧闪烁
  // 进化瞬间整体放大再回落（evoPop），配合光环/粒子做出「变身成另一种水果」的观感
  const pr = EV.radiusOf(p.level) * (1 + state.evoPop * 0.7)

  // 冲刺残影 + 速度线：残像说明「刚才在哪」，拉丝说明「有多快」。
  // （必须在 pr 声明之后 —— const 有暂时性死区，提前引用会直接抛错）
  if (p.dashLeft > 0) {
    for (let k = 1; k <= 5; k++) {
      ctx.globalAlpha = 0.30 - k * 0.045
      ctx.beginPath()
      ctx.arc(p.x - p.face * k * 46, p.y, pr * (1 - k * 0.05), 0, Math.PI * 2)
      ctx.fillStyle = '#F97316'
      ctx.fill()
    }
    // 速度线：贴着玩家高度聚拢、越远越淡越细。
    // 早先竖直方向散到 ±300 且每根一样粗，截图里看像一堆飘在半空的木棍，
    // 读不出"速度"；收窄到 ±170 并逐根衰减，才有"拉丝"的方向感。
    ctx.strokeStyle = '#F97316'
    ctx.lineCap = 'round'
    for (let k = 0; k < 10; k++) {
      const h = hash01(k * 7.3 + 11)
      const h2 = hash01(k * 3.1 + 5.7)
      const ly = p.y - 170 + h * 340
      const lx = p.x - p.face * (70 + h2 * 380)
      const len = 120 + h2 * 260
      const near = 1 - h2
      ctx.globalAlpha = 0.30 * (0.30 + 0.70 * near)
      ctx.lineWidth = 2 + near * 5
      ctx.beginPath()
      ctx.moveTo(lx - p.face * len, ly)
      ctx.lineTo(lx, ly)
      ctx.stroke()
    }
    ctx.globalAlpha = 1
    ctx.lineCap = 'butt'
  }

  const blink = w.invul > 0 && w.immortalT <= 0 && Math.floor(w.invul * 14) % 2 === 0
  // 死亡演出期间**不画玩家**：它已经被砸成碎片了，主角再站在原地就是穿帮。
  // 碎片（state.particles）会接手这一段画面 —— 主角消失的瞬间正是演出的开始。
  const smashed = state.evoDeathT > 0
  if (!blink && !smashed) drawFruit(p.x, p.y, pr, p.level, 1)

  // 吞噬连段：连得越长，玩家身上的环越烫、身后的残影越多。
  // 用光环/残影而不是真的缩放镜头 —— 改视角倍率会连带影响裁剪、命中坐标
  // 和屏外指示箭头，为了一个观感把整条坐标链掀开不划算。
  if (w.chain >= 3 && !smashed) {
    const k = Math.min(1, w.chain / 22)
    const pulse = 0.5 + 0.5 * Math.sin(w.t * 12)
    ctx.beginPath()
    ctx.arc(p.x, p.y, pr + 14 + k * 26 + pulse * 6, 0, Math.PI * 2)
    ctx.strokeStyle = 'rgba(220,38,38,' + (0.35 + k * 0.5).toFixed(2) + ')'
    ctx.lineWidth = 4 + k * 6
    ctx.stroke()
    const tails = Math.min(4, Math.floor(w.chain / 4))
    ctx.strokeStyle = 'rgba(249,115,22,' + (0.22 + k * 0.45).toFixed(2) + ')'
    ctx.lineWidth = 3
    for (let i = 1; i <= tails; i++) {
      ctx.beginPath()
      ctx.arc(p.x - p.face * i * 22, p.y, pr + 8, 0, Math.PI * 2)
      ctx.stroke()
    }
  }

  // 护罩：包在玩家外面的一层光环。有几层画几圈 + 呼吸动画 ——
  // 「我还能挨一次」这件事必须随时看得见，否则玩家根本不会去利用它。
  if (w.shield > 0) {
    for (let i = 0; i < w.shield; i++) {
      ctx.beginPath()
      ctx.arc(p.x, p.y, pr + 14 + i * 12 + Math.sin(w.t * 4 + i) * 2.5, 0, Math.PI * 2)
      ctx.strokeStyle = 'rgba(56,189,248,' + (0.75 - i * 0.18).toFixed(2) + ')'
      ctx.lineWidth = 5
      ctx.stroke()
    }
  }

  // 吞噬：向外扩散的紫色环，越接近结束越淡 —— 顺便把剩余时间也表达出来了
  //
  // ⚠️ 进度 k 必须按**这一局真实的持续时长** w.g.devourTime 算，不能用基础常量
  // EV.DEVOUR_TIME（1.8）。技能升到 3 级以上时长会变长（1.8 → 2.8 秒），
  // 用常量算出的 k 是负数（满级瞬间 = -0.556）：
  //   半径 pr+30+k*90 被压到 2px —— 比玩家水果还小，整个环被自己盖住；
  //   alpha 0.85-k*0.7 算到 1.24 —— 非法颜色字符串，Canvas 会**整行忽略**，
  //   环只能沿用上一次的 strokeStyle。
  // 于是「技能升级之后反而什么都看不见」：实测满级释放后整整 1 秒没有环。
  // 这正是玩家报的「吞噬效果没效果」—— 用兑换码全解锁（满级）的人必然撞上。
  if (w.devourT > 0) {
    const k = clampNum(1 - w.devourT / Math.max(0.1, w.g.devourTime), 0, 1, 0)
    ctx.beginPath()
    ctx.arc(p.x, p.y, pr + 30 + k * 90, 0, Math.PI * 2)
    ctx.strokeStyle = 'rgba(124,58,237,' + clampNum(0.85 - k * 0.7, 0, 1, 0.85).toFixed(2) + ')'
    ctx.lineWidth = 8
    ctx.stroke()
  }

  // 万象吞噬：一个有「引力」感的黑洞环。和普通吞噬画法不同（虚线 + 更粗 + 更大），
  // 玩家必须能一眼分出「这次是什么都能吃」而不只是「范围大一点的吞噬」。
  // 霸者降临 v2 也走 ultraT（霸体形态），但用**金色**环 + 更大的半径 ——
  // 同一个紫色环会让玩家以为「这不是万象吞噬吗」，两种终极形态必须一眼可分。
  if (w.ultraT > 0) {
    const sov = w.ultra === 'ultAscend'
    // 同样是**本局时长**：满级万象 6 秒 / 霸体 8 秒，用基础常量会让 k 先负后正，
    // 环先缩到玩家身体里再涨出来，观感像「卡了一下才开始」。
    const tMax = Math.max(0.1, sov ? w.g.ultAscendTime : w.g.ultDevourTime)
    const k = clampNum(1 - w.ultraT / tMax, 0, 1, 0)
    const R = pr + (sov ? 90 : 70) + k * (sov ? 150 : 120)
    ctx.beginPath()
    ctx.arc(p.x, p.y, R, 0, Math.PI * 2)
    ctx.strokeStyle = sov ? 'rgba(234,179,8,0.95)' : 'rgba(124,58,237,0.95)'
    ctx.lineWidth = 12
    ctx.setLineDash([26, 16])
    ctx.lineDashOffset = -w.t * 60
    ctx.stroke()
    ctx.setLineDash([])
    ctx.beginPath()
    ctx.arc(p.x, p.y, R * 0.62, 0, Math.PI * 2)
    ctx.strokeStyle = sov
      ? 'rgba(253,230,138,' + clampNum(0.85 - k * 0.5, 0, 1, 0.85).toFixed(2) + ')'
      : 'rgba(196,181,253,' + clampNum(0.8 - k * 0.5, 0, 1, 0.8).toFixed(2) + ')'
    ctx.lineWidth = 5
    ctx.stroke()
  }

  // 不灭金身：金色护体 + 一圈冲击波纹理。「碾过去」的状态必须看起来就是无敌的
  if (w.immortalT > 0) {
    const pulse = 0.5 + 0.5 * Math.sin(w.t * 10)
    ctx.beginPath()
    ctx.arc(p.x, p.y, pr + 26 + pulse * 8, 0, Math.PI * 2)
    ctx.strokeStyle = 'rgba(249,115,22,0.9)'
    ctx.lineWidth = 10
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(p.x, p.y, pr + 44 + pulse * 12, 0, Math.PI * 2)
    ctx.strokeStyle = 'rgba(253,224,71,' + (0.55 + pulse * 0.35).toFixed(2) + ')'
    ctx.lineWidth = 5
    ctx.stroke()
  }

  // 超载：金色脉冲双环。和霸体（金）容易撞色，所以用「双环 + 更快的呼吸」区分；
  // 更关键的是整屏金色滤镜和 HUD 的超载槽，那两处才是主要信号。
  if (w.overT > 0) {
    const pulse = 0.5 + 0.5 * Math.sin(w.t * 14)
    ctx.beginPath()
    ctx.arc(p.x, p.y, pr + 20 + pulse * 10, 0, Math.PI * 2)
    ctx.strokeStyle = 'rgba(250,204,21,0.95)'
    ctx.lineWidth = 9
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(p.x, p.y, pr + 42 + pulse * 16, 0, Math.PI * 2)
    ctx.strokeStyle = 'rgba(234,88,12,0.75)'
    ctx.lineWidth = 5
    ctx.stroke()
  }

  // 特效层（光环 + 粒子）：画在世界坐标里、且在玩家之后 ——
  // 碎屑和冲击波要盖住角色，才有「炸开」的层次。
  // ⚠️ 这一层以前**整个缺失**：renderEvolve 只画跑道/掉落物/玩家，
  // 而吞噬特效、吞噬收尾爆发、进化爆发全是往 state.particles / state.merges 里推的，
  // 那两样又只由合成模式的 renderScene 绘制。结果就是跑跳吃里这些特效
  // **一个都看不见**（逻辑在跑、粒子在飞，但没人画它们）。
  drawMergeRings()
  drawParticlesFx()

  for (const q of state.pops) {
    ctx.globalAlpha = Math.max(0, q.life)
    ctx.fillStyle = q.color || '#16A34A'
    ctx.font = 'bold 34px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    ctx.fillText(q.text, q.x, q.y)
    ctx.globalAlpha = 1
  }

  ctx.restore()   // 退出世界坐标（震屏到此为止）

  // ⑤ 前景草：比世界跑得还快（sp>1），画在角色之后 → 压出「贴地」的前后关系
  ctx.save()
  evoWorldTransform(vs, camX * EVO_FORE_LAYER.sp)
  drawEvoLayer(EVO_FORE_LAYER, camX, viewW)
  ctx.restore()

  ctx.restore()   // 解除视角带裁剪

  // 终极技能的状态标签画在 y = ULT_LABEL_Y（HUD 条带之下）。
  // 原来写在 132，和「成长槽 + 存活秒数 + 最高等级」挤在同一条带里，
  // 开局 14 秒内还要和技能/冲刺的两个引导气泡抢位置 —— 四五段文字叠在一起，
  // 谁也读不清。往下挪到天空区（HUD 到 148 为止）之后，这块就没有别的东西了。
  // HUD 整块下移了 safeTop（刘海机型），这一行也必须跟——否则会压到「存活秒数」上
  const ULT_LABEL_Y = 210 + safeTop

  // 时缓：整屏压一层冷色，让玩家立刻知道「现在是慢动作」。
  // 画在 HUD 之前（HUD 后画），所以分数和按键仍然清晰。
  if (w.slowT > 0) {
    const k = Math.min(1, w.slowT / 0.4)   // 最后 0.4 秒淡出，不做硬切
    ctx.fillStyle = 'rgba(14,165,233,' + (0.16 * k).toFixed(3) + ')'
    ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)
  }

  // 时停领域：比时缓更深、偏青紫的一层，还带一圈从玩家扩散出去的波纹。
  // 必须和时缓有明显的观感差别 —— 两个技能一个是减速一个是静止，
  // 玩家如果分不出来，就会以为时停「怎么还是动的」（其实是他自己在动）。
  if (w.freezeT > 0) {
    const k = Math.min(1, w.freezeT / 0.5)
    ctx.fillStyle = 'rgba(99,102,241,' + (0.24 * k).toFixed(3) + ')'
    ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)
    ctx.textAlign = 'center'
    ctx.fillStyle = 'rgba(255,255,255,' + (0.9 * k).toFixed(2) + ')'
    ctx.font = 'bold 34px sans-serif'
    ctx.fillText('时 停', DESIGN_WIDTH / 2, ULT_LABEL_Y)
  }

  // 万象吞噬：整屏偏紫 + 一行说明。这时候场上的东西全是食物，
  // 玩家最需要知道的是「连石头都能吃」，而不是「有个紫色的圈」。
  if (w.ultraT > 0 && w.ultra !== 'ultAscend') {
    const k = Math.min(1, w.ultraT / 0.5)
    ctx.fillStyle = 'rgba(124,58,237,' + (0.15 * k).toFixed(3) + ')'
    ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)
    ctx.textAlign = 'center'
    ctx.fillStyle = 'rgba(255,255,255,' + (0.92 * k).toFixed(2) + ')'
    ctx.font = 'bold 34px sans-serif'
    ctx.fillText('万象吞噬 · 什么都吃', DESIGN_WIDTH / 2, ULT_LABEL_Y)
  }

  // 霸者降临（霸体）：整屏偏金 + 两行说明。和万象吞噬（紫）刻意分开 ——
  // 霸体比吞噬多了「全场吸 + 得分 ×2」，观感上也必须大一档：
  // 金色是这局里最高级的颜色（王耀水晶同色系），配得上「最超标的技能」。
  if (w.ultraT > 0 && w.ultra === 'ultAscend') {
    const k = Math.min(1, w.ultraT / 0.5)
    ctx.fillStyle = 'rgba(234,179,8,' + (0.16 * k).toFixed(3) + ')'
    ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)
    ctx.textAlign = 'center'
    ctx.fillStyle = 'rgba(255,255,255,' + (0.92 * k).toFixed(2) + ')'
    ctx.font = 'bold 34px sans-serif'
    ctx.fillText('霸者降临 · 万物皆吃 · 得分 ×2', DESIGN_WIDTH / 2, ULT_LABEL_Y)
  }

  // 不灭金身：暖金一层，和上面两个冷色形成对立，一眼分得清在哪个状态里
  if (w.immortalT > 0) {
    const k = Math.min(1, w.immortalT / 0.5)
    ctx.fillStyle = 'rgba(249,115,22,' + (0.13 * k).toFixed(3) + ')'
    ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)
    ctx.textAlign = 'center'
    ctx.fillStyle = 'rgba(255,255,255,' + (0.92 * k).toFixed(2) + ')'
    ctx.font = 'bold 34px sans-serif'
    ctx.fillText('不灭金身 · 碾过去', DESIGN_WIDTH / 2, ULT_LABEL_Y)
  }

  // 超载：整屏压一层暖金 + 一行说明。和霸体的金色分开 ——
  // 一个是「买来的技能」，一个是「自己攒出来的高潮」，文案必须说清是谁给的。
  if (w.overT > 0) {
    const k = Math.min(1, w.overT / 0.5)
    ctx.fillStyle = 'rgba(245,158,11,' + (0.20 * k).toFixed(3) + ')'
    ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)
    ctx.textAlign = 'center'
    ctx.fillStyle = 'rgba(255,255,255,' + (0.95 * k).toFixed(2) + ')'
    ctx.font = 'bold 34px sans-serif'
    ctx.fillText('超载！万物皆吃 · 得分 x' + EV.OVERDRIVE_SCORE_MUL, DESIGN_WIDTH / 2, ULT_LABEL_Y)
  }

  renderEvolveHints(camX, vs)
  renderEvoRollWarn(camX, vs)
  renderEvolveHud()
  renderEvolveBanner()
  renderOverdriveBanner()
  renderSkyBanner()
  renderChainFx()
  renderEvolvePad()
}

/**
 * 滚石预警：它从视野外滚进来，玩家必须先知道「从哪边来」。
 * 没有这条箭头，滚石就是凭空出现 —— 那叫不讲理，不叫难度。
 * 只在它还没进屏（含蓄势期）时画；进屏后交给本体自己的辐条转动和地面阴影。
 */
function renderEvoRollWarn (camX, vs) {
  const w = state.evo
  if (!w) return
  for (const d of w.drops) {
    if (!d.roll) continue
    const sx = (d.x - camX) * vs
    if (sx > 14 && sx < DESIGN_WIDTH - 14) continue
    // 呼吸：静止的箭头会被当成 UI 装饰，闪一下才像「警告」
    const k = 0.55 + 0.45 * Math.abs(Math.sin(w.t * 9))
    const dir = sx < 0 ? 1 : -1              // 箭头在边上，指向屏内
    const ax = dir > 0 ? 44 : DESIGN_WIDTH - 44
    const ay = ground - 132
    ctx.save()
    ctx.globalAlpha = k
    ctx.fillStyle = 'rgba(220,38,38,0.9)'
    ctx.beginPath()
    ctx.moveTo(ax + dir * 26, ay)
    ctx.lineTo(ax - dir * 13, ay - 21)
    ctx.lineTo(ax - dir * 13, ay + 21)
    ctx.closePath()
    ctx.fill()
    ctx.globalAlpha = 1
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    // 白字在浅紫天空上根本读不出（截图验收时才发现），改成深红 + 白描边：
    // 深红贴住箭头颜色，白描边保证压在云/树上也能读。
    ctx.font = 'bold 21px sans-serif'
    ctx.lineWidth = 4
    ctx.strokeStyle = 'rgba(255,253,247,0.92)'
    ctx.strokeText('滚石', ax, ay + 42)
    ctx.fillStyle = '#991B1B'
    ctx.fillText('滚石', ax, ay + 42)
    ctx.restore()
  }
}

/**
 * 屏外目标指示：场地是三屏宽，食物经常在视野外。
 * 没有这个箭头玩家会瞎跑，等于白给了空间。
 */
function renderEvolveHints (camX, vs) {
  const w = state.evo
  const p = w.player
  let target = null
  let best = Infinity
  for (const d of w.drops) {
    if (d.level === STONE_LEVEL || d.level > p.level) continue
    const dist = Math.abs(d.x - p.x)
    if (dist < best) { best = dist; target = d }
  }
  if (!target) return
  // 横版视角有缩放，世界 x 要先乘 vs 才是屏幕 x
  const sx = (target.x - camX) * vs
  if (sx >= 30 && sx <= DESIGN_WIDTH - 30) return   // 视野内就不用指

  const dir = sx < 0 ? -1 : 1
  const ax = dir < 0 ? 34 : DESIGN_WIDTH - 34
  const ay = ground - 150
  ctx.fillStyle = 'rgba(22,163,74,0.7)'
  ctx.beginPath()
  ctx.moveTo(ax + dir * 24, ay)
  ctx.lineTo(ax - dir * 12, ay - 20)
  ctx.lineTo(ax - dir * 12, ay + 20)
  ctx.closePath()
  ctx.fill()
}

/** 进化横幅：大字「进化！」+ 新水果名，出生放大后回落并淡出 */
function renderEvolveBanner () {
  const b = state.evoBanner
  if (!b || b.life <= 0) return
  const t = 1 - b.life / 1.3                       // 0 → 1 进度
  const a = Math.min(1, b.life / 0.6)              // 尾段淡出
  const sc = 1 + (1 - Math.min(1, t * 4)) * 0.55   // 前 1/4 时间放大后回落
  ctx.save()
  ctx.globalAlpha = a
  ctx.translate(DESIGN_WIDTH / 2, 300 + safeTop)
  ctx.scale(sc, sc)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = 'bold 66px sans-serif'
  ctx.fillStyle = '#F59E0B'
  ctx.fillText('进化！', 0, 0)
  ctx.font = 'bold 42px sans-serif'
  ctx.fillStyle = '#166534'
  ctx.fillText(FRUITS[fruitIndexOf(b.level)].name, 0, 58)
  ctx.restore()
}

/** 后期横幅：超载开场 / 觉醒收尾。与「进化！」同一套缩放回落，但配色是金的 */
function renderOverdriveBanner () {
  const b = state.overBanner
  if (!b || b.life <= 0) return
  const t = 1 - b.life / b.max
  const a = Math.min(1, b.life / 0.5)
  const sc = 1 + (1 - Math.min(1, t * 4)) * 0.55
  ctx.save()
  ctx.globalAlpha = a
  ctx.translate(DESIGN_WIDTH / 2, 300 + safeTop)
  ctx.scale(sc, sc)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = 'bold 66px sans-serif'
  ctx.fillStyle = '#EA580C'
  ctx.fillText(b.text, 0, 0)
  ctx.font = 'bold 30px sans-serif'
  ctx.fillStyle = '#92400E'
  ctx.fillText(b.sub, 0, 62)
  ctx.restore()
}

/** 天象切换横幅：青绿色，和「进化！」(橙)、超载 (金) 都分开。往下摆到 430 免得撞车 */
function renderSkyBanner () {
  const b = state.skyBanner
  if (!b || b.life <= 0) return
  const t = 1 - b.life / b.max
  const a = Math.min(1, b.life / 0.6)
  const sc = 1 + (1 - Math.min(1, t * 5)) * 0.25
  ctx.save()
  ctx.globalAlpha = a
  ctx.translate(DESIGN_WIDTH / 2, 430 + safeTop)
  ctx.scale(sc, sc)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  // 横幅压在跑道上，背后可能正好有水果 / 石头经过。用一圈近白描边而不是底板：
  // 既保住「飘在场景上」的轻快感，又不会因为背景变深就糊成一片。
  ctx.strokeStyle = 'rgba(255,253,247,0.95)'
  ctx.lineWidth = 9
  ctx.lineJoin = 'round'
  ctx.font = 'bold 52px sans-serif'
  ctx.strokeText(b.text, 0, 0)
  ctx.fillStyle = '#0F766E'
  ctx.fillText(b.text, 0, 0)
  ctx.font = 'bold 28px sans-serif'
  ctx.lineWidth = 7
  ctx.strokeText(b.sub, 0, 50)
  ctx.fillStyle = '#115E59'
  ctx.fillText(b.sub, 0, 50)
  ctx.restore()
}

/** 连段升档：屏幕边缘一圈红色描边 + 一次大字。只在升档那一口触发，不刷屏 */
function renderChainFx () {
  if (state.chainFlash > 0) {
    const k = state.chainFlash / 0.45
    ctx.strokeStyle = 'rgba(220,38,38,' + (0.65 * k).toFixed(2) + ')'
    ctx.lineWidth = 10
    ctx.strokeRect(5, 5, DESIGN_WIDTH - 10, logicHeight - 10)
  }
  if (state.chainPop) {
    const q = state.chainPop
    ctx.save()
    ctx.globalAlpha = Math.min(1, q.life / 0.4)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    // 同天象横幅：连段数字经常落在一颗水果上，红字直接压上去会糊，
    // 所以先描一圈近白边再填色。
    ctx.strokeStyle = 'rgba(255,253,247,0.95)'
    ctx.lineWidth = 8
    ctx.lineJoin = 'round'
    ctx.font = 'bold 46px sans-serif'
    ctx.strokeText(q.text, DESIGN_WIDTH / 2, 540 + safeTop)
    ctx.fillStyle = '#DC2626'
    ctx.fillText(q.text, DESIGN_WIDTH / 2, 540 + safeTop)
    ctx.restore()
  }
}

function renderEvolveHud () {
  const w = state.evo
  const p = w.player
  // 与 renderScene 同一套理由：刘海机型上整块 HUD 下移 safeTop。
  // 暂停按钮的 ui 坐标已含 safeTop，所以在平移区之外单独画，避免双倍下移。
  ctx.save()
  if (safeTop > 0) ctx.translate(0, safeTop)
  ctx.textBaseline = 'alphabetic'
  // HUD 永远画在天空带之上的一条近白底（bandTop=120 以上是 #FFFDF7），
  // 所以文字始终用深色 —— 极夜只压暗天空带，压不到 HUD 这一条。
  ctx.textAlign = 'left'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 46px sans-serif'
  ctx.fillText(String(Math.floor(state.score)), WALL_PAD + 10, 96)
  ctx.font = '26px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('存活 ' + w.t.toFixed(0) + 's', WALL_PAD + 10, 132)

  // 已激活的王耀水晶增幅：局内必须看得见。
  // 否则玩家花了几十抽换来的永久加成只是「仓库里的一个勾」，
  // 他会怀疑到底生效没有 —— 一行小字就够，没有激活时整行不画。
  const blessOn = SK.CRYSTAL_BLESS.filter((b) => w.bless && w.bless[b.flag])
  if (blessOn.length) {
    ctx.font = '18px sans-serif'
    ctx.fillStyle = '#0E7490'
    ctx.fillText('💎 ' + blessOn.map((b) => b.icon + b.name).join('　'), WALL_PAD + 10, 158)
  }

  ctx.textAlign = 'right'
  ctx.fillStyle = '#166534'
  ctx.font = 'bold 32px sans-serif'
  ctx.fillText(FRUITS[p.level].name, DESIGN_WIDTH - WALL_PAD - 10, 96)
  ctx.font = '24px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('最高 ' + FRUITS[w.best].name, DESIGN_WIDTH - WALL_PAD - 10, 128)

  // 成长槽 / 超载槽：到顶之前是「吃小的攒成长值」的次级路径，画细一点；
  // 到顶之后**同一条槽换语义** —— 写「已达最大」等于告诉玩家这局没目标了，
  // 而这时候超载觉醒才刚接手。槽不挪位置，玩家不用重新学看哪儿。
  const maxed = p.level >= MAX_LEVEL
  const need = maxed ? EV.chargeNeed(w) : EV.growthNeed(p.level)
  const cur = maxed
    ? (w.overT > 0 ? (w.overT / EV.OVERDRIVE_TIME) : (w.charge / need))
    : (p.growth / need)
  const bw = 220
  const bx = DESIGN_WIDTH / 2 - bw / 2
  const by = 104
  ctx.fillStyle = maxed ? '#FDE68A' : '#E5D5B7'
  roundRect(bx, by, bw, 18, 9)
  ctx.fill()
  const ratio = Math.max(0, Math.min(1, cur))
  if (!maxed || ratio > 0) {
    ctx.fillStyle = maxed ? (w.overT > 0 ? '#DC2626' : '#EA580C') : '#F97316'
    roundRect(bx, by, bw * ratio, 18, 9)
    ctx.fill()
  }
  ctx.textAlign = 'center'
  ctx.fillStyle = maxed ? '#92400E' : '#9A8572'
  ctx.font = '22px sans-serif'
  let slotText
  if (!maxed) slotText = '成长 ' + Math.floor(p.growth) + ' / ' + need
  else if (w.overT > 0) slotText = '超载中 ' + w.overT.toFixed(1) + 's · 分数 x' + EV.OVERDRIVE_SCORE_MUL
  else slotText = '超载 ' + Math.floor(w.charge) + ' / ' + need + ' · 觉醒 ' + w.awaken + ' 阶'
  ctx.fillText(slotText, DESIGN_WIDTH / 2, by + 44)

  // 天象条：到顶后常驻，告诉玩家「现在是哪条规则、还有多久换」。
  // 和 ULT_LABEL_Y(210) 那行状态文字错开 30px，别挤成一团。
  if (w.skyId) {
    ctx.textAlign = 'center'
    ctx.fillStyle = SKY_TEXT[w.skyId] || '#0F766E'
    ctx.font = 'bold 22px sans-serif'
    ctx.fillText('天象 · ' + EV.SKY_NAME[w.skyId] + ' · ' +
                 Math.ceil(EV.SKY_PERIOD - w.skyT) + 's 后变', DESIGN_WIDTH / 2, 180)
  }
  // 连段：右上角。评级越高颜色越烫；升档那一下另有全屏描边（renderChainFx）
  if (w.chain >= 3) {
    ctx.textAlign = 'right'
    ctx.fillStyle = w.chain >= 12 ? '#DC2626' : (w.chain >= 8 ? '#EA580C' : '#B45309')
    ctx.font = 'bold 26px sans-serif'
    ctx.fillText(w.chain + ' 连 · ' + EV.chainGradeOf(w.chain),
                 DESIGN_WIDTH - WALL_PAD - 10, 180)
  }
  ctx.restore()

  if (state.phase === 'playing') drawButton(ui.pause, '暂停', '#78716C', true)
}

/**
 * 虚拟轮盘（左右移动）。
 *
 * 画法刻意做得很「钝」：一块半透明深色底座、一个实心摇杆头、左右两个箭头。
 * 原来两个圆键上写的是 ◀ / ▶，玩家会以为要精确按在字上；轮盘要传达的是
 * 「这一整块都能按，往左推就往左走」—— 所以底座画成整块可交互区域，
 * 箭头只是方向提示，不做成按钮的样子。
 */
function drawEvoStick () {
  const b = ui.evoStick
  if (!b) return
  const held = !!state.evoStick
  const dx = held ? state.evoStick.dx : 0
  const dir = stickDir(dx)
  const lim = b.r - b.knob * 0.6
  const kx = b.x + Math.max(-lim, Math.min(lim, dx))

  ctx.save()
  // 底座
  ctx.globalAlpha = held ? 0.34 : 0.22
  ctx.beginPath()
  ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2)
  ctx.fillStyle = '#78350F'
  ctx.fill()
  ctx.globalAlpha = held ? 0.90 : 0.50
  ctx.lineWidth = 4
  ctx.strokeStyle = '#B45309'
  ctx.stroke()

  // 左右箭头
  ctx.globalAlpha = held ? 0.95 : 0.60
  ctx.fillStyle = '#B45309'
  ctx.font = 'bold 34px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('◀', b.x - b.r * 0.60, b.y)
  ctx.fillText('▶', b.x + b.r * 0.60, b.y)

  // 摇杆头：跟手左右滑
  ctx.globalAlpha = 1
  ctx.beginPath()
  ctx.arc(kx, b.y, b.knob, 0, Math.PI * 2)
  ctx.fillStyle = dir ? '#F97316' : (held ? '#E7E5E4' : '#D6D3D1')
  ctx.fill()
  ctx.lineWidth = 4
  ctx.strokeStyle = '#B45309'
  ctx.stroke()
  // 中间小十字：静态时也看得出「这是可以抓的头」
  ctx.strokeStyle = dir ? '#FFFFFF' : '#8C7B6B'
  ctx.lineWidth = 3
  ctx.beginPath()
  ctx.moveTo(kx - b.knob * 0.34, b.y)
  ctx.lineTo(kx + b.knob * 0.34, b.y)
  ctx.moveTo(kx, b.y - b.knob * 0.34)
  ctx.lineTo(kx, b.y + b.knob * 0.34)
  ctx.stroke()
  ctx.restore()
  ctx.textBaseline = 'alphabetic'
}

/** 底部虚拟按键（手机没有键盘，这是唯一的操作入口） */
function renderEvolvePad () {
  // 编辑态由 renderKeyEdit 画可拖拽的那一套；这里再画一遍会重影，
  // 而且玩家会以为自己拖的是这层（拖不动的那层）。
  if (state.phase === 'keyedit') return
  const i = state.evoInput
  const w = state.evo
  const p = w ? w.player : null
  // 左右移动已改成摇杆（drawEvoStick），这里只剩跳跃这一个圆键
  const keys = [
    { b: ui.evoJump, on: i.jump, label: '↑跳', fs: 40 }
  ]
  for (const k of keys) {
    ctx.globalAlpha = k.on ? 1 : 0.55
    ctx.beginPath()
    ctx.arc(k.b.x, k.b.y, k.b.r, 0, Math.PI * 2)
    ctx.fillStyle = k.on ? '#F97316' : '#D6D3D1'
    ctx.fill()
    ctx.lineWidth = 4
    ctx.strokeStyle = '#B45309'
    ctx.stroke()
    ctx.fillStyle = k.on ? '#FFFFFF' : '#5B4636'
    ctx.font = 'bold ' + k.fs + 'px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(k.label, k.b.x, k.b.y)
    ctx.globalAlpha = 1
  }

  drawEvoStick()

  // 冲刺键：冷却中变灰 + 外圈进度环，让「什么时候能再用」一目了然
  // 教学期间不画：教学条正好占 96~192，而首冲气泡在 148，两者会叠成一团
  const firstDash = state.tutorial === 0 && state.evoDashCount === 0 && w && w.t > 3 && w.t < 14
  if (firstDash) {
    // 首次引导：进化局里「冲刺 6 次」是任务目标，但没有任何地方讲过这个键干嘛的，
    // 玩家不主动试就永远发现不了（审查时标记过「evoDash 任务易白给」）。
    // 做成呼吸光环 + 一行字，冲过一次就消失 —— 不占存储、不打断操作。
    const pulse = 0.5 + 0.5 * Math.sin(w.t * 6)
    ctx.globalAlpha = 0.25 + pulse * 0.5
    ctx.beginPath()
    ctx.arc(ui.evoDash.x, ui.evoDash.y, ui.evoDash.r + 14 + pulse * 10, 0, Math.PI * 2)
    ctx.strokeStyle = '#0EA5E9'
    ctx.lineWidth = 6
    ctx.stroke()
    ctx.globalAlpha = 1
    // 气泡同样贴顶（技能引导在 96，这里错开到 148）——
    // 原来画在按键正上方，而那正是玩家自己站的位置，开局的引导反而把人挡住了。
    const tw = 264
    const tx = (DESIGN_WIDTH - tw) / 2
    const ty = 148
    ctx.fillStyle = 'rgba(14,165,233,0.92)'
    roundRect(tx, ty, tw, 46, 12)
    ctx.fill()
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold 26px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('冲刺：向前猛冲一段', DESIGN_WIDTH / 2, ty + 23)
    ctx.textBaseline = 'alphabetic'
  }
  const cd = p ? p.dashCd : 0
  const ready = cd <= 0
  ctx.globalAlpha = i.dash ? 1 : (ready ? 0.95 : 0.4)
  ctx.beginPath()
  ctx.arc(ui.evoDash.x, ui.evoDash.y, ui.evoDash.r, 0, Math.PI * 2)
  ctx.fillStyle = !ready ? '#E7E5E4' : (i.dash ? '#F97316' : '#FBBF24')
  ctx.fill()
  ctx.lineWidth = 4
  ctx.strokeStyle = '#B45309'
  ctx.stroke()
  ctx.fillStyle = ready ? '#5B4636' : '#A8A29E'
  ctx.font = 'bold 30px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('冲', ui.evoDash.x, ui.evoDash.y)
  if (!ready) {
    // 冷却进度环：从 12 点方向顺时针扫过
    const frac = Math.max(0, Math.min(1, 1 - cd / EV.DASH_CD))
    ctx.beginPath()
    ctx.arc(ui.evoDash.x, ui.evoDash.y, ui.evoDash.r + 8,
            -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac)
    ctx.strokeStyle = '#F97316'
    ctx.lineWidth = 6
    ctx.stroke()
  }
  ctx.globalAlpha = 1
  ctx.textBaseline = 'alphabetic'

  // 技能键：没装备主动技能时画成禁用态，但**仍然显示** ——
  // 键位编辑页里也有这个键，局内少一个会让玩家以为布局错乱；
  // 而且「这里本来可以放个技能」本身就是最好的引导。
  const act = SK.skillById(state.inv.active)
  const skCd = w ? w.skillCd : 0
  const skReady = !!act && skCd <= 0
  // 首次引导：技能键和冲刺键一样，不讲一遍没人会主动去按。
  // 只在「装了主动技能且一次都没放过」的前 14 秒出现 —— 用过就永远消失。
  // 教学期间不画：技能气泡在 96，正好和教学条同一位置
  const firstSkill = state.tutorial === 0 && !!act && w && w.skillUsed === 0 && w.t > 3 && w.t < 14
  if (firstSkill) {
    const pulse = 0.5 + 0.5 * Math.sin(w.t * 6)
    ctx.globalAlpha = 0.25 + pulse * 0.5
    ctx.beginPath()
    ctx.arc(ui.evoSkill.x, ui.evoSkill.y, ui.evoSkill.r + 14 + pulse * 10, 0, Math.PI * 2)
    ctx.strokeStyle = act.color
    ctx.lineWidth = 6
    ctx.stroke()
    ctx.globalAlpha = 1
    // 气泡放在**屏幕顶部居中**，而不是按键上方。
    // 两个原因：① 按键上方正是玩家自己站的位置，气泡会把人挡得看不见；
    //          ② 冲刺键的首次引导也在按键上方，两个气泡会叠成一团。
    // 顶部那块只有暂停按钮（y 20~78），气泡从 96 起，互不干扰。
    const tw = 340
    const tx = (DESIGN_WIDTH - tw) / 2
    const ty = 96
    ctx.fillStyle = 'rgba(124,58,237,0.92)'
    roundRect(tx, ty, tw, 46, 12)
    ctx.fill()
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold 26px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(act.name + '：按这个键试试', DESIGN_WIDTH / 2, ty + 23)
    ctx.textBaseline = 'alphabetic'
  }
  ctx.globalAlpha = !act ? 0.32 : (i.skill ? 1 : (skReady ? 0.95 : 0.45))
  ctx.beginPath()
  ctx.arc(ui.evoSkill.x, ui.evoSkill.y, ui.evoSkill.r, 0, Math.PI * 2)
  ctx.fillStyle = !act ? '#E7E5E4' : (!skReady ? '#E7E5E4' : (i.skill ? '#F97316' : act.color))
  ctx.fill()
  ctx.lineWidth = 4
  ctx.strokeStyle = act ? act.color : '#A8A29E'
  ctx.stroke()
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if (act) {
    ctx.font = '34px sans-serif'
    ctx.fillStyle = '#FFFFFF'
    ctx.fillText(act.icon, ui.evoSkill.x, ui.evoSkill.y + 2)
  } else {
    ctx.font = 'bold 26px sans-serif'
    ctx.fillStyle = '#A8A29E'
    ctx.fillText('技', ui.evoSkill.x, ui.evoSkill.y + 1)
  }
  if (act && !skReady) {
    const frac = Math.max(0, Math.min(1, 1 - skCd / (w.skillCdMax || 1)))
    ctx.beginPath()
    ctx.arc(ui.evoSkill.x, ui.evoSkill.y, ui.evoSkill.r + 8,
            -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac)
    ctx.strokeStyle = act.color
    ctx.lineWidth = 6
    ctx.stroke()
    ctx.fillStyle = 'rgba(255,255,255,0.9)'
    ctx.font = 'bold 24px sans-serif'
    ctx.fillText(Math.ceil(skCd) + 's', ui.evoSkill.x, ui.evoSkill.y)
  }
  ctx.globalAlpha = 1
  ctx.textBaseline = 'alphabetic'

  // 终极键：**只有在装备了终极技能时才画**。
  // 和技能键的策略相反（那个没装备也画），原因是两者的到达难度差了三个数量级：
  // 技能键第 5 关就有，几十分钟的事；终极键要攒几十抽的水晶。
  // 给还没解锁的玩家常驻一个灰色的第 6 键，他只是被一块用不上的东西占着视线。
  const ultra = SK.ultraById(state.inv.ultra)
  if (ultra) {
    const uCd = w ? w.ultraCd : 0
    const uReady = uCd <= 0
    const lasting = w && (w.ultraT > 0 || w.freezeT > 0 || w.immortalT > 0)
    // 首次引导：终极键在屏幕偏上，不讲一遍玩家可能整局都没注意到它
    const firstUltra = w && w.ultraUsed === 0 && w.t > 2 && w.t < 12
    if (firstUltra) {
      const pulse = 0.5 + 0.5 * Math.sin(w.t * 6)
      ctx.globalAlpha = 0.3 + pulse * 0.55
      ctx.beginPath()
      ctx.arc(ui.evoUltra.x, ui.evoUltra.y, ui.evoUltra.r + 16 + pulse * 12, 0, Math.PI * 2)
      ctx.strokeStyle = ultra.color
      ctx.lineWidth = 7
      ctx.stroke()
      ctx.globalAlpha = 1
      const tw = 360
      const tx = (DESIGN_WIDTH - tw) / 2
      const ty = 196    // 再往下让一行：96 是技能引导、148 是冲刺引导
      ctx.fillStyle = 'rgba(234,179,8,0.94)'
      roundRect(tx, ty, tw, 46, 12)
      ctx.fill()
      ctx.fillStyle = '#422006'
      ctx.font = 'bold 26px sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('终极技：' + ultra.name, DESIGN_WIDTH / 2, ty + 23)
      ctx.textBaseline = 'alphabetic'
    }
    // 生效中整个键改成「发光 + 常亮」，和冷却态形成强对比 ——
    // 终极技能持续时间短，玩家必须一眼看出「现在正是那几秒」
    ctx.globalAlpha = lasting ? 1 : (uReady ? 0.95 : 0.4)
    ctx.beginPath()
    ctx.arc(ui.evoUltra.x, ui.evoUltra.y, ui.evoUltra.r, 0, Math.PI * 2)
    ctx.fillStyle = lasting ? '#FDE68A' : (!uReady ? '#E7E5E4' : (i.ultra ? '#F97316' : ultra.color))
    ctx.fill()
    ctx.lineWidth = lasting ? 6 : 4
    ctx.strokeStyle = lasting ? '#F59E0B' : ultra.color
    ctx.stroke()
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = '32px sans-serif'
    ctx.fillStyle = '#FFFFFF'
    ctx.fillText(ultra.icon, ui.evoUltra.x, ui.evoUltra.y + 2)
    if (!uReady) {
      const frac = Math.max(0, Math.min(1, 1 - uCd / (w.ultraCdMax || 1)))
      ctx.beginPath()
      ctx.arc(ui.evoUltra.x, ui.evoUltra.y, ui.evoUltra.r + 8,
              -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac)
      ctx.strokeStyle = ultra.color
      ctx.lineWidth = 6
      ctx.stroke()
      ctx.fillStyle = 'rgba(255,255,255,0.92)'
      ctx.font = 'bold 24px sans-serif'
      ctx.fillText(Math.ceil(uCd) + 's', ui.evoUltra.x, ui.evoUltra.y)
    }
    ctx.globalAlpha = 1
    ctx.textBaseline = 'alphabetic'
  }

  // 「赌命」键：常驻 HUD 右下，红得跟所有技能键区分开 —— 这是唯一一个
  // 按下去会**主动变危险**的键，不该长得像奖励按钮。生效中显示倍率与剩余秒数。
  if (ui.evoWager && state.mode === MODES.EVOLVE) {
    const wg = w ? w.wagerT : 0
    const stack = w ? w.wager : 0
    const active = wg > 0
    ctx.globalAlpha = active ? 1 : 0.88
    ctx.beginPath()
    ctx.arc(ui.evoWager.x, ui.evoWager.y, ui.evoWager.r, 0, Math.PI * 2)
    ctx.fillStyle = active ? '#B91C1C' : '#7F1D1D'
    ctx.fill()
    ctx.lineWidth = 5
    ctx.strokeStyle = active ? '#FCA5A5' : '#EF4444'
    ctx.stroke()
    ctx.fillStyle = '#FFFFFF'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = 'bold 26px sans-serif'
    ctx.fillText('赌命', ui.evoWager.x, ui.evoWager.y - 10)
    // 第二行塞「倍率 · 剩余秒数」两段信息，最容易顶到圆边。
    // r=44 / 19px 时实测右侧会被圆周切掉一点（二倍图看得出来），
    // 所以半径放到 50、字号降到 17，并把行距压到 y+19。
    ctx.font = 'bold 17px sans-serif'
    ctx.fillText(active
      ? 'x' + (1 + EV.WAGER_SCORE_STEP * stack) + ' · ' + Math.ceil(wg) + 's'
      : 'x5 / 15s', ui.evoWager.x, ui.evoWager.y + 19)
    if (active) {
      const frac = Math.max(0, Math.min(1, wg / EV.WAGER_TIME))
      ctx.beginPath()
      ctx.arc(ui.evoWager.x, ui.evoWager.y, ui.evoWager.r + 8,
              -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac)
      ctx.strokeStyle = '#FCA5A5'
      ctx.lineWidth = 5
      ctx.stroke()
    }
    ctx.globalAlpha = 1
    ctx.textBaseline = 'alphabetic'
  }
}

/** 主菜单背景漂浮水果（相对坐标：fx/fy 是屏宽/屏高比例，sp 是浮动速度） */
const MENU_FLOATS = [
  { lv: 10, fx: 0.14, fy: 0.16, r: 100, sp: 0.55 },
  { lv: 8, fx: 0.88, fy: 0.26, r: 78, sp: 0.72 },
  { lv: 13, fx: 0.83, fy: 0.09, r: 56, sp: 0.92 },
  { lv: 5, fx: 0.18, fy: 0.80, r: 60, sp: 0.63 },
  { lv: 12, fx: 0.90, fy: 0.86, r: 70, sp: 0.80 },
  { lv: 3, fx: 0.07, fy: 0.50, r: 42, sp: 1.05 }
]

/** 主菜单上浮的小气泡粒子（确定性参数，不依赖随机，保证可复现） */
const MENU_SPARKS = (() => {
  const a = []
  for (let i = 0; i < 20; i++) {
    a.push({
      fx: (i * 0.137 + 0.06) % 1,
      fy: (i * 0.243) % 1,
      r: 4 + (i % 4) * 2.4,
      sp: 0.22 + (i % 5) * 0.07,
      al: 0.08 + (i % 3) * 0.05
    })
  }
  return a
})()

/** 只画水果本体（圆 + 高光），不写名字 —— 用于背景装饰 */
function drawFruitPlain (x, y, r, level, alpha) {
  const f = specOf(level)
  ctx.globalAlpha = alpha
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2)
  ctx.fillStyle = f.color; ctx.fill()
  ctx.beginPath(); ctx.arc(x - r * 0.32, y - r * 0.36, r * 0.30, 0, Math.PI * 2)
  ctx.fillStyle = 'rgba(255,255,255,0.5)'; ctx.fill()
  ctx.globalAlpha = 1
}

/** 主菜单模式卡片：渐变底 + 左侧图标圆 + 主/副标题 + 右侧箭头 */
function drawMenuCard (btn, icon, title, sub, c1, c2) {
  const r = 22
  ctx.fillStyle = 'rgba(120,80,40,0.15)'
  roundRect(btn.x, btn.y + 6, btn.w, btn.h, r); ctx.fill()
  const g = ctx.createLinearGradient(btn.x, btn.y, btn.x, btn.y + btn.h)
  g.addColorStop(0, c1); g.addColorStop(1, c2)
  ctx.fillStyle = g
  roundRect(btn.x, btn.y, btn.w, btn.h, r); ctx.fill()

  const ice = btn.h / 2
  const icx = btn.x + 14 + ice
  const icy = btn.y + btn.h / 2
  ctx.beginPath(); ctx.arc(icx, icy, ice - 12, 0, Math.PI * 2)
  ctx.fillStyle = 'rgba(255,255,255,0.22)'; ctx.fill()
  ctx.font = '46px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
  ctx.fillText(icon, icx, icy + 2)

  const tx = icx + ice - 2
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#FFFFFF'
  ctx.font = 'bold 36px sans-serif'
  ctx.fillText(title, tx, icy - (sub ? 14 : 0))
  if (sub) {
    ctx.font = '24px sans-serif'
    ctx.fillStyle = 'rgba(255,255,255,0.85)'
    ctx.fillText(sub, tx, icy + 20)
  }

  ctx.textAlign = 'right'
  ctx.fillStyle = 'rgba(255,255,255,0.8)'
  ctx.font = 'bold 46px sans-serif'
  ctx.fillText('›', btn.x + btn.w - 22, icy)
}

/** 新手礼包弹窗：首次进入游戏时自动弹出一次。 */
function renderNewbiePop () {
  const pop = state.newbiePop
  if (!pop) return
  const card = ui.newbieCard
  const cy = logicHeight / 2

  // 暗化背景
  ctx.fillStyle = 'rgba(0,0,0,0.55)'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  // 卡片
  roundRect(card.x, card.y, card.w, card.h, 22)
  ctx.fillStyle = '#FFFBF4'
  ctx.fill()
  ctx.lineWidth = 4
  ctx.strokeStyle = '#F2A93B'
  ctx.stroke()

  // 标题
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#7A3E08'
  ctx.font = 'bold 38px sans-serif'
  ctx.fillText('🎁 新手礼包', card.x + card.w / 2, card.y + 64)

  // 内容
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#5B4636'
  ctx.font = '24px sans-serif'
  ctx.fillText('欢迎！送你一次十连 + 10 张抽奖券，', card.x + card.w / 2, card.y + 130)
  ctx.fillText('去奖盘试试手气吧！', card.x + card.w / 2, card.y + 162)

  // 奖励图标行
  const iconY = card.y + 230
  ctx.font = 'bold 28px sans-serif'
  ctx.fillStyle = '#8B5CF6'
  ctx.fillText('🎫 十连券 ×' + pop.added.tickets10, card.x + card.w / 2 - 130, iconY)
  ctx.fillStyle = '#F59E0B'
  ctx.fillText('🎟 抽奖券 ×' + pop.added.ticket, card.x + card.w / 2 + 130, iconY)

  // 去抽奖按钮
  const drawBtn = ui.newbieDraw
  roundRect(drawBtn.x, drawBtn.y, drawBtn.w, drawBtn.h, 14)
  ctx.fillStyle = '#F59E0B'
  ctx.fill()
  ctx.fillStyle = '#fff'
  ctx.font = 'bold 28px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('去 奖 盘', drawBtn.x + drawBtn.w / 2, drawBtn.y + drawBtn.h / 2)

  // 知道了按钮（关闭）
  const closeBtn = ui.newbieClose
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#9A8572'
  ctx.font = '22px sans-serif'
  ctx.fillText('先不抽，我知道了', card.x + card.w / 2, closeBtn.y + closeBtn.h / 2 + 6)
}

/** 主菜单 */
function renderMenu () {
  const cy = logicHeight / 2
  const t = state.menuT
  ctx.textBaseline = 'alphabetic'

  // 竖向渐变背景：奶油 → 暖橙，比纯色更有层次
  const bg = ctx.createLinearGradient(0, 0, 0, logicHeight)
  bg.addColorStop(0, '#FFFBF0')
  bg.addColorStop(0.45, '#FFF6E4')
  bg.addColorStop(1, '#FFEBCB')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  // 背景漂浮水果：缓慢上下浮动 + 低透明度，营造「水果世界」
  for (const f of MENU_FLOATS) {
    const yy = f.fy * logicHeight + Math.sin(t * f.sp + f.fx * 6.28) * 16
    drawFruitPlain(f.fx * DESIGN_WIDTH, yy, f.r, f.lv, 0.12)
  }

  // 上浮小气泡
  for (const s of MENU_SPARKS) {
    let fy = s.fy - t * s.sp
    fy -= Math.floor(fy)
    ctx.globalAlpha = s.al
    ctx.beginPath(); ctx.arc(s.fx * DESIGN_WIDTH, fy * logicHeight, s.r, 0, Math.PI * 2)
    ctx.fillStyle = '#FFFFFF'; ctx.fill()
    ctx.globalAlpha = 1
  }

  // 标题：轻微呼吸浮动 + 投影。基线取 ui.menuTitleY —— 卡片组整体上移时
  // 标题必须跟着走，写死 cy-390 会让「标题不动、卡片上移」在中缝撕开一道口子。
  const tb = Math.sin(t * 1.9) * 5
  const titleY = ui.menuTitleY
  ctx.textAlign = 'center'
  ctx.font = 'bold 72px sans-serif'
  ctx.fillStyle = 'rgba(120,80,40,0.18)'
  ctx.fillText(A.GAME_NAME, DESIGN_WIDTH / 2 + 2, titleY + tb + 4)
  ctx.fillStyle = '#5B4636'
  ctx.fillText(A.GAME_NAME, DESIGN_WIDTH / 2, titleY + tb)
  drawTitleNailong(DESIGN_WIDTH / 2 - 300, titleY + tb, 30)

  // 体力胶囊：放在标题上方偏右，不跟标题/副标题抢空间。
  // 这里只把恢复结果推进到内存（tick），不写存储 ——
  // renderMenu 每帧都跑，每帧写一次 storage 纯属浪费；落盘交给 syncEnergy。
  const eNow = A.now()
  const eCur = EN.tick(state.energy, eNow)
  state.energy = eCur
  const eFull = eCur.v >= EN.ENERGY_MAX
  const eOk = eCur.v >= EN.ENERGY_PER_PLAY
  const eLeftMs = EN.nextRecoverIn(eCur, eNow)
  const eTail = eFull ? '已满' : (eOk ? EN.fmtLeft(eLeftMs) : (A.adEnabled('energy') ? '看广告 +' : '免费 +') + EN.ENERGY_PER_PLAY)
  ctx.font = 'bold 17px sans-serif'
  ctx.textBaseline = 'middle'
  const eLabel = '⚡ ' + eCur.v + '/' + EN.ENERGY_MAX + ' ' + eTail
  const eTextW = ctx.measureText(eLabel).width
  const ePad = 22
  const eBadgeH = 34
  const eRightMargin = 40
  // canvas 对 emoji 宽度测量不准，加 18px 缓冲避免文字顶到胶囊边缘
  const eBadgeW = Math.ceil(eTextW + ePad * 2 + 18)
  const eBadgeX = DESIGN_WIDTH - eBadgeW - eRightMargin
  // 标题中心 y = titleY + tb；标题半高约 36；与标题留 16px 间隙
  const eBadgeY = titleY + tb - 36 - 16 - eBadgeH

  // 胶囊背景（带轻投影）
  ctx.save()
  ctx.shadowColor = 'rgba(120,80,40,0.22)'
  ctx.shadowBlur = 8
  ctx.shadowOffsetY = 2
  ctx.fillStyle = '#FFFFFF'
  roundRect(eBadgeX, eBadgeY, eBadgeW, eBadgeH, eBadgeH / 2); ctx.fill()
  ctx.restore()
  // 命中区交给 tap：胶囊宽度随文案（已满 / 倒计时 / 看广告 +5）变化，
  // 写死 rect 会出现「文字在胶囊里、点击却落空」。只在体力不足一局时可点。
  ui.energyBadge = { x: eBadgeX, y: eBadgeY, w: eBadgeW, h: eBadgeH }
  ui.energyBadgeActive = !eOk && A.adEnabled('energyTop')

  // 数字文字（居中，缓冲均分两侧）
  ctx.textAlign = 'center'
  ctx.fillStyle = eOk ? '#EA580C' : '#DC2626'
  ctx.fillText(eLabel, eBadgeX + eBadgeW / 2, eBadgeY + eBadgeH / 2 + 1)

  // 胶囊内小进度条
  const eBarW = eBadgeW - ePad * 2
  const eBarX = eBadgeX + ePad
  const eBarY = eBadgeY + eBadgeH - 8
  ctx.fillStyle = 'rgba(120,80,40,0.14)'
  roundRect(eBarX, eBarY, eBarW, 4, 2); ctx.fill()
  const eRatio = Math.max(0, Math.min(1, eCur.v / EN.ENERGY_MAX))
  if (eRatio > 0) {
    ctx.fillStyle = eOk ? '#F97316' : '#DC2626'
    roundRect(eBarX, eBarY, Math.max(4, eBarW * eRatio), 4, 2); ctx.fill()
  }
  ctx.textBaseline = 'alphabetic'

  // 副标题
  ctx.textAlign = 'center'
  ctx.font = '26px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('已通关 ' + state.progress + ' / ' + LEVELS.length + ' 关   ·   ★ ' + totalStars() +
               '   ·   最高分 ' + Math.floor(state.best || 0), DESIGN_WIDTH / 2, ui.menuSubY)

  // 关卡总进度条（长期目标可视化）
  const pw = 460
  const px = DESIGN_WIDTH / 2 - pw / 2
  const py = ui.menuProgY
  ctx.fillStyle = 'rgba(120,80,40,0.14)'
  roundRect(px, py, pw, 14, 7); ctx.fill()
  const prog = Math.max(0, Math.min(1, state.progress / LEVELS.length))
  if (prog > 0) {
    const pg = ctx.createLinearGradient(px, 0, px + pw, 0)
    pg.addColorStop(0, '#FDBA74'); pg.addColorStop(1, '#F97316')
    ctx.fillStyle = pg
    roundRect(px, py, Math.max(14, pw * prog), 14, 7); ctx.fill()
  }

  // 五个模式卡片（2026-11-05 加方块模式后，标题区整体上移 90 —— 否则
  // 卡片顶 cy-276 会把副标题和进度条压掉一半）
  drawMenuCard(ui.menuLevel, '🏆', '关卡模式', '★ ' + totalLevelStars() + '/' + LEVELS.length * 3 +
               ' · 已通关 ' + state.progress + '/' + LEVELS.length, '#FDBA74', '#F97316')
  drawMenuCard(ui.menuEndless, '∞', '无尽模式', '难度随分数上升，看你能撑多久', '#4ADE80', '#16A34A')
  drawMenuCard(ui.menuDaily, '📅', '每日挑战', '每日固定种子 · 今日 ' + (state.dailyBest || 0) + ' 分', '#A78BFA', '#8B5CF6')
  drawMenuCard(ui.menuEvolve, '🏃', '进化模式', '跑跳吃：吃小的长大，碰大的就结束', '#FB7185', '#DC2626')
  drawMenuCard(ui.menuBlock, '🧱', '方块模式', '俄罗斯方块玩法 · 消行得分', '#38BDF8', '#0284C7')

  // 操作提示跟着卡片区走（扁屏上卡片被压缩，写死偏移会飘到入口上）。
  // 两行并成一行：五张卡片之后留给提示的空白只有 30 来像素，分两行必压底部入口。
  ctx.textAlign = 'center'
  ctx.fillStyle = '#A89880'
  ctx.font = '22px sans-serif'
  const evoHintY = ui.menuHintY
  ctx.fillText('进化：吃小的长大，碰大的结束 · 方块：摆满一行就消', DESIGN_WIDTH / 2, evoHintY)

  // 底部入口（位置在 layout 里按屏幕高度贴底算，这里只写文案）
  // 顶部那颗「推荐游戏」同理：没配置 openlink 时 ui.menuRecommend 为 null，这里不画。
  if (ui.menuRecommend) drawButton(ui.menuRecommend, '推荐游戏', '#EC4899', true, 26)
  drawButton(ui.menuInvite, '邀请好友', '#22C55E', true, 26)
  drawButton(ui.menuFriend, '好友排行榜', '#60A5FA', true)
  drawButton(ui.menuAbout, '关于 / 隐私', '#94A3B8', true)
  drawButton(ui.menuRewards, '🎁 奖励中心', '#F59E0B', true)
  drawButton(ui.menuQuit, '退出游戏', '#9CA3AF', true)

  // 有东西可领（签到 / 日常任务）或有券能抽 → 按钮右上角点一个红点。
  // 这两条都是「一天一次」的机会，藏进二级页面等于没有；
  // 但也不该用弹窗打断刚进游戏的人，红点是最轻的提醒。
  let dot = false
  for (const key of ['checkin', 'quest', 'gacha']) if (rewardTabDot(key)) dot = true
  if (dot) {
    ctx.beginPath()
    ctx.arc(ui.menuRewards.x + ui.menuRewards.w - 16, ui.menuRewards.y + 12, 11, 0, Math.PI * 2)
    ctx.fillStyle = '#EF4444'
    ctx.fill()
    ctx.lineWidth = 3
    ctx.strokeStyle = '#FFFFFF'
    ctx.stroke()
  }
}

/**
 * 逐字换行（中文没有词边界，所以直接按字符宽度切）。
 * 调用前必须先把 ctx.font 设成实际要用的字体，否则量出来的宽度不对。
 */
function wrapText (text, maxW) {
  const lines = []
  let cur = ''
  for (const ch of String(text)) {
    const t = cur + ch
    if (cur && ctx.measureText(t).width > maxW) { lines.push(cur); cur = ch }
    else cur = t
  }
  if (cur) lines.push(cur)
  return lines
}

/**
 * 奖励中心：奖盘 / 技能 / 签到 / 任务 四个页签。
 *
 * 四个页签放在同一个界面里（而不是主菜单开四个入口）：
 * 它们回答的是同一个问题 ——「我玩出来的东西在哪」。
 * 拆成四个入口会让玩家在四个页面之间来回跳，也把主菜单撑爆。
 *
 * 页签顺序就是产出链的顺序：奖盘（花券）→ 技能（装备）→ 签到（发券）→ 任务（发券）。
 */
function renderRewards () {
  const cy = logicHeight / 2
  const bg = ctx.createLinearGradient(0, 0, 0, logicHeight)
  bg.addColorStop(0, '#FFFBF0')
  bg.addColorStop(1, '#FFEBCB')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 48px sans-serif'
  ctx.fillText('奖励中心', DESIGN_WIDTH / 2, cy - 402)
  ctx.font = '24px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('通关、签到、日常任务、无尽升阶都会给抽奖券', DESIGN_WIDTH / 2, cy - 354)

  // 页签
  const TAB_LABEL = { gacha: '奖盘', skill: '技能', fx: '特效', bless: '增幅', checkin: '签到', quest: '任务', redeem: '兑换' }
  for (const t of ui.rwTabs) {
    const on = state.rewardTab === t.key
    ctx.fillStyle = on ? '#F59E0B' : 'rgba(120,80,40,0.10)'
    roundRect(t.x, t.y, t.w, t.h, 18)
    ctx.fill()
    ctx.fillStyle = on ? '#FFFFFF' : '#8A7566'
    ctx.font = 'bold 28px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(TAB_LABEL[t.key] || t.key, t.x + t.w / 2, t.y + t.h / 2 + 1)
    ctx.textBaseline = 'alphabetic'
    // 有东西可领的页签打红点。签到和任务都是一天一次的机会，
    // 没有红点玩家就不会点进来 —— 那这两条线就白做了。
    if (rewardTabDot(t.key)) {
      ctx.beginPath()
      ctx.arc(t.x + t.w - 13, t.y + 13, 9, 0, Math.PI * 2)
      ctx.fillStyle = '#EF4444'
      ctx.fill()
    }
  }

  if (state.rewardTab === 'gacha') renderRewardGacha()
  else if (state.rewardTab === 'skill') renderRewardSkills()
  else if (state.rewardTab === 'fx') renderRewardFx()
  else if (state.rewardTab === 'bless') renderRewardBless()
  else if (state.rewardTab === 'checkin') renderRewardCheckin()
  else if (state.rewardTab === 'redeem') renderRedeem()
  else renderRewardQuests()

  // 「恭喜解锁」浮层：领奖后压在页面上方，几秒后自己消失。
  // y 取 min(...)：固定 cy+330 在逻辑高 900 时会压到「返回」按钮上。
  const pop = state.rewardPop
  if (pop && pop.life > 0) {
    const a = Math.min(1, pop.life / 0.8)
    const py = Math.min(cy + 330, ui.rwBack.y - 76)
    ctx.globalAlpha = a
    ctx.fillStyle = 'rgba(245,158,11,0.96)'
    roundRect(60, py, 630, 62, 16)
    ctx.fill()
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold 26px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(pop.text, DESIGN_WIDTH / 2, py + 31)
    ctx.textBaseline = 'alphabetic'
    ctx.globalAlpha = 1
  }

  // 抽奖结果压在最上层，并且**连返回按钮一起盖掉**：
  // 结果没关掉之前不该能点别的东西，否则玩家会误触进别的页签、看不到自己抽到了什么。
  if (state.gachaPop) { renderGachaPop(); return }

  drawButton(ui.rwBack, '返回', '#6B7280', true)
}

/** 页签红点：登录能领 / 任务有可领 / 手里有券能抽 */
function rewardTabDot (tab) {
  const inv = state.inv
  if (tab === 'checkin') return !SK.checkinState(inv, Date.now()).done
  if (tab === 'quest') {
    for (const q of SK.dailyQuests(inv, Date.now())) if (q.done && !q.claimed) return true
    return false
  }
  if (tab === 'gacha') return inv.ticket > 0 || inv.tickets10 > 0
  return false
}

/** 奖品图标。按「玩家第一眼看什么」排优先级，别所有格子都画同一个礼盒 */
function gachaIcon (g) {
  const r = g.reward
  if (r.crystal) return '💎'
  if (r.tickets10) return '🎫'
  if (r.ushard) return '🔮'
  if (r.shard) return '🧩'
  if (r.ticket) return '🎟'
  if (r.shield) return '🛡'
  if (r.items) {
    if (r.items.bomb) return '💣'
    if (r.items.swap) return '🔄'
    if (r.items.sweep) return '🧹'
  }
  return '🎁'
}

/**
 * 奖盘页：奖品网格 + 三种抽法。
 *
 * 保底进度写在明面上：不写的话「抽了 39 次啥都没有」就是纯劝退。
 * 概率按需求不在界面上展示百分比（玩家只需要知道「再抽 N 次必出」这一条），
 * 但权重仍然写在 GACHA_POOL 里且和为 100，便于核算与自查。
 */
function renderRewardGacha () {
  const cy = logicHeight / 2
  const inv = state.inv

  ctx.textAlign = 'center'
  ctx.font = '22px sans-serif'
  ctx.fillStyle = '#8A7566'
  ctx.fillText('🎟 抽奖券 ' + inv.ticket + '　·　🎫 十连券 ' + inv.tickets10 +
               '　·　💎 水晶 ' + inv.crystal + '　·　🧩 碎片 ' + inv.shard, DESIGN_WIDTH / 2, ui.rwHead)

  for (const b of ui.rwGacha) {
    const g = SK.GACHA_POOL[b.index]
    if (!g) continue
    const tier = SK.GACHA_TIERS[g.tier]
    ctx.fillStyle = '#FFFFFF'
    roundRect(b.x, b.y, b.w, b.h, 16)
    ctx.fill()
    ctx.lineWidth = 2
    ctx.strokeStyle = tier.color + '99'
    ctx.stroke()

    // 顶部品阶条：一眼分出「这个值不值得期待」
    ctx.fillStyle = tier.color
    roundRect(b.x, b.y, b.w, 24, 16)
    ctx.fill()
    ctx.fillRect(b.x, b.y + 12, b.w, 12)
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold 17px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(tier.name, b.x + b.w / 2, b.y + 13)
    ctx.textBaseline = 'alphabetic'

    ctx.font = '30px sans-serif'
    ctx.fillStyle = '#5B4636'
    ctx.fillText(gachaIcon(g), b.x + b.w / 2, b.y + 66)

    // 护罩满级后这一格已经拿不到护罩了（grant 会折成 2 张券），
    // 但格子上仍写着「护罩升级 ×1」—— 玩家抽到会发现「说好的护罩呢」。
    // 满级时把文案换成真实结果，概率那一栏保持不变（抽到的还是这个格子）。
    const shieldMaxed = !!(g.reward && g.reward.shield) && SK.shieldLvOf(inv) >= SK.SHIELD_MAX
    const desc = shieldMaxed ? '已满级 · 折 2 券' : SK.rewardText(g.reward)
    ctx.font = 'bold 19px sans-serif'
    ctx.fillStyle = shieldMaxed ? '#B45309' : '#5B4636'
    const lines = wrapText(desc, b.w - 12)
    let ly = b.y + 88
    for (let i = 0; i < Math.min(2, lines.length); i++) {
      ctx.fillText(lines[i], b.x + b.w / 2, ly)
      ly += 20
    }

    ctx.textAlign = 'center'
  }

  // 只留保底进度这一行。位置贴着按钮下方、返回按钮上方做兜底。
  const infoY = Math.min(ui.rwDraw1.y + ui.rwDraw1.h + 28, ui.rwBack.y - 34)
  const left = Math.max(0, SK.GACHA_PITY - inv.gachaPity)
  ctx.font = '22px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('已累计 ' + inv.gachaPity + ' 抽未出传说 · 再抽 ' + left + ' 次必出王耀水晶',
    DESIGN_WIDTH / 2, infoY)

  drawButton(ui.rwDraw1, '单抽  1 张', inv.ticket > 0 ? '#F59E0B' : '#9CA3AF', inv.ticket > 0, 22)
  drawButton(ui.rwDraw10, '十连  10 张', inv.ticket >= 10 ? '#EF4444' : '#9CA3AF', inv.ticket >= 10, 22)
  drawButton(ui.rwUse10, '用十连券', inv.tickets10 > 0 ? '#8B5CF6' : '#9CA3AF', inv.tickets10 > 0, 22)
  if (A.adEnabled('gacha')) {
    const left = gachaAdLeft()
    // 传 null 让 drawButton 只画底：这个按钮要写两行（激励内容 + 今日剩余），
    // 36px 单行塞不进 190 宽。
    drawButton(ui.rwDrawAd, null, '#7C3AED', left > 0)
    ctx.fillStyle = '#FFFFFF'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = 'bold 21px sans-serif'
    ctx.fillText(left > 0 ? '看广告免费抽' : '今日已抽完',
      ui.rwDrawAd.x + ui.rwDrawAd.w / 2, ui.rwDrawAd.y + 30)
    ctx.font = '16px sans-serif'
    ctx.fillText(left > 0 ? ('剩 ' + left + ' 次 · 不扣券') : '明天再来',
      ui.rwDrawAd.x + ui.rwDrawAd.w / 2, ui.rwDrawAd.y + 58)
    ctx.textBaseline = 'alphabetic'
  }
}

/**
 * 抽奖结果浮层。
 *
 * 结果在点下去的那一刻就已经结算进库存了，这一层纯粹是**揭示动画** ——
 * 播到一半切后台、杀进程，奖励都不会丢。
 *
 * 十连的 10 张逐个翻开（每 0.07 秒一张）：一次性糊上 10 张卡，
 * 玩家只会看到「一堆东西」，记不住自己抽到了什么，抽奖的快感就没了。
 */
function renderGachaPop () {
  const pop = state.gachaPop
  const cy = logicHeight / 2
  const n = pop.results.length
  const shown = Math.min(n, Math.floor(pop.t / GACHA_FLIP_STEP) + 1)
  const allShown = shown >= n

  ctx.fillStyle = 'rgba(28,18,10,0.74)'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'
  ctx.fillStyle = '#FFFFFF'
  ctx.font = 'bold 44px sans-serif'
  ctx.fillText(n > 1 ? '十连结果' : '抽奖结果', DESIGN_WIDTH / 2, cy - 306)

  const cols = n > 1 ? 5 : 1
  const cw = 128
  const ch = 150
  const gg = 12
  const x0 = (DESIGN_WIDTH - (cw * cols + gg * (cols - 1))) / 2
  const y0 = cy - 250

  for (let i = 0; i < n; i++) {
    const r = pop.results[i]
    const tier = SK.GACHA_TIERS[r.tier]
    const x = x0 + (i % cols) * (cw + gg)
    const y = y0 + Math.floor(i / cols) * (ch + gg)

    if (i >= shown) {
      ctx.fillStyle = 'rgba(255,255,255,0.10)'
      roundRect(x, y, cw, ch, 14); ctx.fill()
      ctx.fillStyle = 'rgba(255,255,255,0.35)'
      ctx.font = 'bold 44px sans-serif'
      ctx.textBaseline = 'middle'
      ctx.fillText('?', x + cw / 2, y + ch / 2)
      ctx.textBaseline = 'alphabetic'
      continue
    }

    // 刚翻开的那张做一个放大落定，让「翻到了什么」有一个明确的瞬间。
    // ⚠️ 必须用「这张卡翻开以后过了多久」而不是 pop.t：pop.t 是整轮的总时长，
    // 直接拿它算的话第 4 张往后（t > 0.16）算出来的缩放量恒为 0 —— 十连里
    // 只有前三张会动，后面七张是硬弹出来的，看着像没做动画。
    const age = pop.t - i * GACHA_FLIP_STEP
    const pop01 = (i === shown - 1) ? Math.max(0, 1 - age / 0.16) : 0
    const grow = 1 + pop01 * 0.14
    ctx.save()
    ctx.translate(x + cw / 2, y + ch / 2)
    ctx.scale(grow, grow)
    ctx.translate(-(x + cw / 2), -(y + ch / 2))

    ctx.fillStyle = r.tier === 'legend' ? '#FEF3C7' : '#FFFFFF'
    roundRect(x, y, cw, ch, 14); ctx.fill()
    ctx.lineWidth = r.tier === 'legend' ? 5 : 3
    ctx.strokeStyle = tier.color
    ctx.stroke()

    ctx.textAlign = 'center'
    ctx.fillStyle = tier.color
    ctx.font = 'bold 17px sans-serif'
    ctx.fillText(tier.name, x + cw / 2, y + 24)

    ctx.font = '36px sans-serif'
    ctx.fillStyle = '#5B4636'
    ctx.textBaseline = 'middle'
    ctx.fillText(gachaIcon({ reward: r.reward }), x + cw / 2, y + 66)
    ctx.textBaseline = 'alphabetic'

    ctx.fillStyle = '#5B4636'
    ctx.font = 'bold 17px sans-serif'
    const lines = wrapText(SK.rewardText(r.reward), cw - 10)
    let ly = y + 104
    for (let k = 0; k < Math.min(2, lines.length); k++) {
      ctx.fillText(lines[k], x + cw / 2, ly)
      ly += 19
    }
    ctx.restore()
  }

  // 提示语必须和「现在点下去有没有用」一致。写成无条件「点击任意处关闭」的话，
  // 在不可关闭的那段时间里玩家点了没反应，第一反应就是「抽奖卡住了」。
  const closable = pop.t >= gachaClosableAt(n)
  const hint = closable ? '点击任意处关闭'
    : (allShown ? '……' : '翻开中…… ' + shown + ' / ' + n)
  ctx.textAlign = 'center'
  ctx.fillStyle = closable ? '#FFFFFF' : 'rgba(255,255,255,0.6)'
  ctx.font = 'bold 26px sans-serif'
  ctx.fillText(hint, DESIGN_WIDTH / 2, cy + 190)

  if (allShown) {
    ctx.fillStyle = '#FDE68A'
    ctx.font = '22px sans-serif'
    ctx.fillText(SK.addedText(pop.added) || '已放入仓库', DESIGN_WIDTH / 2, cy + 236)
  }
}

/**
 * 技能页：6 张普通技能卡 + 4 张终极技能卡。
 *
 * 终极技能单独一区而不是和普通技能混排：两者的获取方式完全不同
 * （通关解锁 vs 王耀水晶兑换），混在一起玩家会以为终极技能也能靠通关拿到。
 */
function renderRewardSkills () {
  const cy = logicHeight / 2
  const inv = state.inv
  const act = SK.skillById(inv.active)
  const pas = SK.skillById(inv.passive)
  const ult = SK.ultraById(inv.ultra)

  // 一行里同时给出「手里有多少碎片」和「装了什么」：升级要花碎片，
  // 看不到余额就没法判断该不该点下面的升级条。
  ctx.textAlign = 'center'
  ctx.fillStyle = '#8A7566'
  ctx.font = '20px sans-serif'
  ctx.fillText('🧩 ' + inv.shard + '　·　🔮 ' + inv.ushard +
               '　·　主动 ' + (act ? act.name : '未装备') +
               '　·　被动 ' + (pas ? pas.name : '未装备') +
               '　·　终极 ' + (ult ? ult.name : '未装备'), DESIGN_WIDTH / 2, ui.rwHead)

  for (const b of ui.rwSkills) {
    const sk = SK.SKILLS[b.index]
    if (!sk) continue
    const owned = SK.hasSkill(inv, sk.id)
    const equipped = inv.active === sk.id || inv.passive === sk.id
    const lv = SK.skillLvOf(inv, sk.id)
    const upCost = SK.upgradeCostOf(lv)      // -1 = 已满级

    ctx.fillStyle = owned ? '#FFFFFF' : 'rgba(255,255,255,0.45)'
    roundRect(b.x, b.y, b.w, b.h, 16)
    ctx.fill()
    ctx.lineWidth = equipped ? 4 : 1.5
    ctx.strokeStyle = equipped ? sk.color : 'rgba(120,80,40,0.18)'
    ctx.stroke()
    // 左侧色条：一眼分清「这几个是一类」
    ctx.fillStyle = sk.color
    roundRect(b.x, b.y + 12, 6, b.h - 24, 3)
    ctx.fill()

    ctx.globalAlpha = owned ? 1 : 0.35
    ctx.beginPath()
    ctx.arc(b.x + 30, b.y + 38, 18, 0, Math.PI * 2)
    ctx.fillStyle = sk.color + '33'
    ctx.fill()
    ctx.font = '24px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = '#5B4636'
    ctx.fillText(sk.icon, b.x + 30, b.y + 40)
    ctx.textBaseline = 'alphabetic'
    ctx.globalAlpha = 1

    // 名称与状态徽章必须限宽。224 宽的卡装不下「四个 24px 汉字」+「四个 20px 汉字」：
    // 原来名称从 b.x+68 起（4 字 = 96px，止于 b.x+164），状态右对齐到 b.x+208
    // （「点击装备」80px，起于 b.x+128）—— 重叠 36px，字直接摞在一起。
    // 现在名称降到 21px、从 b.x+60 起（止于 b.x+144），状态做成固定 62 宽的圆角徽章
    // （左边缘 b.x+148），中间留 4px 净空 —— 碰撞从「看运气」变成结构上不可能。
    ctx.textAlign = 'left'
    ctx.fillStyle = owned ? '#5B4636' : '#A8A29E'
    ctx.font = 'bold 21px sans-serif'
    ctx.fillText(sk.name, b.x + 60, b.y + 34)

    ctx.font = '17px sans-serif'
    ctx.fillStyle = sk.kind === 'active' ? '#0EA5E9' : '#A78BFA'
    const kindTxt = sk.kind === 'active' ? '主动 · CD ' + sk.cd + 's' : '被动'
    // 护罩的「层数」不在技能表里（它是库存字段），拼在同一行而不是另起右对齐的一行 ——
    // 另起一行会和徽章抢右侧空间，又变成一次「谁先撞谁」的赌。
    // 「可装备」也拼在这一行：徽章位已经让给等级了，装备状态得有个地方说。
    let kindLine = sk.id === 'shield' ? kindTxt + ' · ' + SK.shieldLvOf(inv) + ' 层' : kindTxt
    if (owned && !equipped) kindLine += ' · 可装备'
    ctx.fillText(kindLine, b.x + 60, b.y + 58)

    // 徽章位：已拥有的显示**等级**（右上角那块就是升级的凭证），未解锁才显示「第 N 关」。
    // 等级放这里而不是描述里，是因为它是这张卡唯一会变的东西 —— 一眼要能看见。
    const bw = 62
    const bx = b.x + b.w - 14 - bw
    ctx.fillStyle = equipped ? 'rgba(22,163,74,0.16)'
      : (owned ? 'rgba(180,83,9,0.16)' : 'rgba(120,80,40,0.10)')
    roundRect(bx, b.y + 12, bw, 26, 9)
    ctx.fill()
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = 'bold 16px sans-serif'
    ctx.fillStyle = equipped ? '#16A34A' : (owned ? '#B45309' : '#9CA3AF')
    ctx.fillText(owned ? (upCost < 0 ? 'Lv.满' : 'Lv.' + lv) : ('第' + skillLevelOf(sk.id) + '关'),
      bx + bw / 2, b.y + 25)
    ctx.textBaseline = 'alphabetic'

    ctx.textAlign = 'left'
    ctx.fillStyle = owned ? '#7A6A5C' : '#B8B0A6'
    ctx.font = '17px sans-serif'
    const lines = wrapText(sk.desc, b.w - 24)
    let ly = b.y + 79
    for (let i = 0; i < Math.min(2, lines.length); i++) {
      ctx.fillText(lines[i], b.x + 14, ly)
      ly += 16
    }

    // ---- 底部升级条 ----
    // 只在「已拥有」时出现：没解锁的卡该显示的是「怎么拿到它」，不是「怎么升级它」。
    if (owned) drawUpgradeStrip(ui.rwSkillUp[b.index], upCost, inv.shard, '🧩', lv + 1)
  }

  // ---- 终极技能区 ----
  // 小标题基线来自 ui.rwUltraLabel（由 layout 按卡片底边推出来），不是写死的 cy + 90 ——
  // 写死的那一版正好压在第二行普通技能卡上。
  ctx.textAlign = 'left'
  ctx.fillStyle = '#6D28D9'
  ctx.font = 'bold 24px sans-serif'
  ctx.fillText('终极技能', 30, ui.rwUltraLabel)
  ctx.font = '19px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('王耀水晶兑换　·　每次只能带 1 个　·　独立按键独立冷却', 134, ui.rwUltraLabel)

  for (const b of ui.rwUltras) {
    const sk = SK.ULTRA_SKILLS[b.index]
    if (!sk) continue
    const owned = SK.hasUltra(inv, sk.id)
    const equipped = inv.ultra === sk.id
    const canBuy = !owned && inv.crystal >= sk.cost
    const lv = SK.ultraLvOf(inv, sk.id)
    const upCost = SK.ultraUpgradeCostOf(lv)

    ctx.fillStyle = owned ? '#FFFFFF' : 'rgba(255,255,255,0.5)'
    roundRect(b.x, b.y, b.w, b.h, 16)
    ctx.fill()
    ctx.lineWidth = equipped ? 4 : 1.5
    ctx.strokeStyle = equipped ? sk.color : (canBuy ? '#06B6D4' : 'rgba(120,80,40,0.18)')
    ctx.stroke()

    ctx.textAlign = 'center'
    ctx.globalAlpha = owned ? 1 : 0.4
    ctx.font = '28px sans-serif'
    ctx.fillStyle = '#5B4636'
    ctx.textBaseline = 'middle'
    ctx.fillText(sk.icon, b.x + b.w / 2, b.y + 30)
    ctx.textBaseline = 'alphabetic'
    ctx.globalAlpha = 1

    ctx.fillStyle = owned ? '#5B4636' : '#A8A29E'
    ctx.font = 'bold 20px sans-serif'
    ctx.fillText(sk.name, b.x + b.w / 2, b.y + 58)

    ctx.font = '17px sans-serif'
    if (equipped) {
      ctx.fillStyle = '#16A34A'
      ctx.fillText('已装备 · Lv.' + lv, b.x + b.w / 2, b.y + 80)
    } else if (owned) {
      ctx.fillStyle = '#B45309'
      ctx.fillText('点击装备 · Lv.' + lv, b.x + b.w / 2, b.y + 80)
    } else {
      ctx.fillStyle = canBuy ? '#0891B2' : '#9CA3AF'
      ctx.fillText('💎 ' + sk.cost + (canBuy ? '  点击兑换' : '  水晶不足'), b.x + b.w / 2, b.y + 80)
    }

    ctx.fillStyle = '#8A7566'
    ctx.font = '15px sans-serif'
    const lines = wrapText(sk.desc, b.w - 16)
    let ly = b.y + 99
    for (let i = 0; i < Math.min(2, lines.length); i++) {
      ctx.fillText(lines[i], b.x + b.w / 2, ly)
      ly += 14
    }

    if (owned) drawUpgradeStrip(ui.rwUltraUp[b.index], upCost, inv.ushard, '🔮', lv + 1)
  }
}

/**
 * 卡片底部的升级条。三种状态必须一眼分清：
 *   能升   → 亮色 + 「升到 Lv.N」，点了真的会扣碎片
 *   不够   → 灰色 + 明码标价，而不是假装按钮不存在（不知道差多少就没法攒）
 *   已满级 → 绿色，不再显示价格（还挂着价格等于骗玩家还能升）
 */
function drawUpgradeStrip (s, cost, have, icon, nextLv) {
  if (!s) return
  const maxed = cost < 0
  const afford = !maxed && have >= cost
  ctx.fillStyle = maxed ? 'rgba(22,163,74,0.16)'
    : (afford ? 'rgba(245,158,11,0.22)' : 'rgba(120,80,40,0.08)')
  roundRect(s.x, s.y, s.w, s.h, 8)
  ctx.fill()
  ctx.fillStyle = maxed ? '#16A34A' : (afford ? '#B45309' : '#A8A29E')
  ctx.font = 'bold 15px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(maxed ? '已满级' : (icon + ' ' + cost + '　升到 Lv.' + nextLv),
    s.x + s.w / 2, s.y + s.h / 2)
  ctx.textBaseline = 'alphabetic'
}

/**
 * 增幅页：王耀水晶兑换的**永久**被动（见 SK.CRYSTAL_BLESS）。
 *
 * 与技能页的三点区别，都写进版式里：
 *  ① 没有升级条 —— 增幅是「激活一次、永久常驻」，再挂一条「升到 Lv.2」
 *     等于骗玩家还能再花一次；
 *  ② 卡片比终极技能卡更高（250 vs 140）—— 要放下「效果 + 说明」两行字，
 *     挤进 140 高的卡里只能砍掉描述，而「它到底改了什么」正是这里唯一该说清的事；
 *  ③ 顶栏明写「仅作用于跑跳吃」—— 玩家最容易误会的就是「这加成是不是全模式都有」。
 */
/**
 * 特效页：查看 / 切换合成特效与吞噬特效。
 *
 * 三条设计约束：
 *  ① **明写「纯外观，不影响任何数值」** —— 这类东西一旦没写清，
 *     玩家会默认「贵的那个更强」，然后去比数值。写清楚他就只比好不好看，
 *     这正是我们希望的比较维度；
 *  ② 未解锁的**不隐藏、而是灰掉写出来源**（第几天签到给的）——
 *     隐藏等于玩家根本不知道存在，而「知道第 5 天能拿到」正是签到的动力；
 *  ③ 切换是**点一下就生效**，没有确认弹窗（见 SK.equipFx 的注释）。
 */
function renderRewardFx () {
  const inv = state.inv
  const kind = state.rewardFxTab === 'devour' ? 'devour' : 'merge'
  const list = kind === 'devour' ? SK.FX_DEVOUR : SK.FX_MERGE
  const equippedId = kind === 'devour' ? inv.fxDevour : inv.fxMerge
  const cards = ui.rwFxGrids[kind] || []

  for (const t of ui.rwFxToggle) {
    const on = t.key === kind
    ctx.fillStyle = on ? '#EC4899' : 'rgba(120,80,40,0.10)'
    roundRect(t.x, t.y, t.w, t.h, 16)
    ctx.fill()
    ctx.fillStyle = on ? '#FFFFFF' : '#8A7566'
    ctx.font = 'bold 23px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(t.key === 'merge' ? '合成特效' : '吞噬特效', t.x + t.w / 2, t.y + t.h / 2 + 1)
    ctx.textBaseline = 'alphabetic'
  }

  ctx.textAlign = 'center'
  ctx.fillStyle = '#8A7566'
  ctx.font = '21px sans-serif'
  ctx.fillText(kind === 'merge'
    ? '合成时播放　·　仅换外观，不影响任何数值'
    : '跑跳吃吃掉水果时播放　·　仅换外观，不影响任何数值', DESIGN_WIDTH / 2, ui.rwFxHead)

  ctx.font = '19px sans-serif'
  ctx.fillStyle = '#DB2777'
  const owned = list.filter((f) => SK.hasFx(inv, f.id)).length
  ctx.fillText('已解锁 ' + owned + ' / ' + list.length + '　·　点一下就换',
    DESIGN_WIDTH / 2, ui.rwFxHead2)

  for (const b of cards) {
    const f = SK.fxById(b.id)
    if (!f) continue
    const has = SK.hasFx(inv, f.id)
    const on = has && equippedId === f.id

    ctx.fillStyle = on ? '#FDF2F8' : (has ? '#FFFFFF' : 'rgba(255,255,255,0.55)')
    roundRect(b.x, b.y, b.w, b.h, 16)
    ctx.fill()
    ctx.lineWidth = on ? 4.5 : 1.5
    ctx.strokeStyle = on ? '#DB2777' : (has ? 'rgba(219,39,119,0.35)' : 'rgba(120,80,40,0.18)')
    ctx.stroke()

    ctx.textAlign = 'center'
    // 未解锁整体压暗，但**保留名称** —— 压到看不见等于不存在，
    // 而「知道第 5 天能拿到这款」正是签到驱动力的一部分。
    ctx.globalAlpha = has ? 1 : 0.45
    ctx.font = 'bold 27px sans-serif'
    ctx.fillStyle = '#5B4636'
    ctx.fillText(f.name, b.x + b.w / 2, b.y + 36)

    ctx.font = '17px sans-serif'
    ctx.fillStyle = '#A8A29E'
    ctx.fillText(f.desc, b.x + b.w / 2, b.y + 64)

    // 形态缩略图：光靠「螺旋风暴」四个字玩家判断不出差别，
    // 而这 11 款**唯一的区别就是形态** —— 不给图等于让玩家盲选。
    const th = fxThumbLayout(b)
    drawFxThumb(f, th.cx, th.cy, 1, th.r)
    ctx.globalAlpha = 1

    // 底部状态：已装备 / 可装备 / 未解锁（写清来源）
    ctx.font = 'bold 18px sans-serif'
    if (on) {
      ctx.fillStyle = '#DB2777'
      ctx.fillText('✓ 使用中', b.x + b.w / 2, b.y + b.h - 16)
    } else if (has) {
      ctx.fillStyle = '#0E7490'
      ctx.fillText('点击装备', b.x + b.w / 2, b.y + b.h - 16)
    } else {
      ctx.fillStyle = '#A8A29E'
      ctx.fillText(fxSourceOf(kind, f.id), b.x + b.w / 2, b.y + b.h - 16)
    }
  }
}

/**
 * 特效卡片里缩略图的摆放位置与半径。**由卡高算出来，不是写死的坐标**。
 *
 * 之前缩略图中心钉在 b.y + 132、半径 34，而卡高在矮屏下限只有 150
 * （状态文字基线 b.y + 134）—— 缩略图底边到 b.y+166，会盖住状态文字并溢出卡片。
 * 浏览器预览恒 1200 逻辑高、卡高被顶到 230，所以那个 bug 在预览里看不见。
 */
function fxThumbLayout (b) {
  const top = b.y + 78                                  // 让开名称 + 说明两行
  const bottom = b.y + b.h - 30                // 让开底部状态文字
  const r = Math.max(18, Math.min(34, (bottom - top) / 2 - 4))
  return { cx: b.x + b.w / 2, cy: (top + bottom) / 2, r }
}

/**
 * 特效缩略图：把 spawnMergeFx / spawnDevourFx 的形态用**静态**方式画一遍。
 *
 * 为什么是「静态示意图」而不是真的放一次特效：
 * 真放一次的话，玩家得盯着看半秒才能判断，而卡片一屏 6 张、每 0.1 秒就闪一次，
 * 结果是每张都来不及看清、满屏都在动。所以这里画的是**运动形态的定格**
 * （环是几层、粒子是圆点还是拖尾、朝内还是朝外），一眼可比。
 *
 * 半径由调用方通过 fxThumbLayout 给；不要在这里乘 scale —— 整套 UI 都在逻辑坐标系里。
 */
function drawFxThumb (f, cx, cy, alpha, R) {
  if (!f) return
  const style = f.style
  R = R || 34
  const col = style === 'rainbow' ? '#F472B6' : '#F9A8D4'
  const ringCol = '#DB2777'
  const prevA = ctx.globalAlpha
  const prevFill = ctx.fillStyle
  const prevStroke = ctx.strokeStyle
  const prevLW = ctx.lineWidth
  const prevCap = ctx.lineCap
  ctx.globalAlpha = prevA * (alpha === undefined ? 1 : alpha)

  const ring = (r, w, c) => {
    ctx.lineWidth = w
    ctx.strokeStyle = c || ringCol
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.stroke()
  }
  const dot = (x, y, r, c) => {
    ctx.fillStyle = c || col
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fill()
  }
  // 拖尾：沿给定方向拉长的椭圆，和粒子渲染里的 streak 同一个画法
  const streak = (x, y, ang, len, c) => {
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(ang)
    ctx.fillStyle = c || col
    ctx.beginPath()
    ctx.ellipse(0, 0, len, 3, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
  const petal = (x, y, ang, c) => {
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(ang)
    ctx.fillStyle = c || col
    ctx.beginPath()
    ctx.ellipse(0, 0, 13, 6, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  if (f.kind === 'merge') {
    if (style === 'ring') {
      ring(R, 5)
      dot(cx, cy, 9, ringCol)
    } else if (style === 'star') {
      ring(R * 0.5, 3)
      for (let i = 0; i < 4; i++) {
        const a = (Math.PI / 2) * i
        streak(cx + Math.cos(a) * R * 0.72, cy + Math.sin(a) * R * 0.72, a, 20)
      }
    } else if (style === 'spiral') {
      for (let i = 0; i < 14; i++) {
        const t = i / 13
        const a = t * Math.PI * 3.2
        const r = 6 + t * (R - 6)
        dot(cx + Math.cos(a) * r, cy + Math.sin(a) * r, 5 - t * 1.6)
      }
    } else if (style === 'ripple') {
      ring(R * 0.34, 4.5)
      ring(R * 0.67, 3.6)
      ring(R, 2.8)
    } else if (style === 'nova') {
      ctx.fillStyle = '#FFFFFF'
      ctx.beginPath()
      ctx.arc(cx, cy, R * 0.44, 0, Math.PI * 2)
      ctx.fill()
      ring(R * 0.78, 4)
      ring(R, 2.4, '#F9A8D4')
    } else { // rainbow：七彩放射
      for (let i = 0; i < 7; i++) {
        const a = (Math.PI * 2 * i) / 7 - Math.PI / 2
        dot(cx + Math.cos(a) * R * 0.7, cy + Math.sin(a) * R * 0.7, 7,
          'hsl(' + (i * 51) + ',85%,62%)')
      }
    }
  } else {
    if (style === 'chomp') {
      // 咬掉一口：一圈朝内的短拖尾
      for (let i = 0; i < 7; i++) {
        const a = (Math.PI * 2 * i) / 7 - Math.PI / 2
        dot(cx + Math.cos(a) * R * 0.66, cy + Math.sin(a) * R * 0.66, 5.5)
      }
    } else if (style === 'suck') {
      // 吸入漩涡：**螺旋收束**，不是放射直线 ——
      // 放射直线和合成页的「星芒爆裂」几乎撞脸，两款放在不同分类下更没法区分。
      // 螺旋一眼就能读出「往里卷」。
      for (let i = 0; i < 26; i++) {
        const t = i / 25
        const a = t * Math.PI * 3.6
        const r = R * 1.02 - t * (R * 0.82)
        dot(cx + Math.cos(a) * r, cy + Math.sin(a) * r, 5.4 - t * 2.6)
      }
      dot(cx, cy, 6.5, ringCol)
    } else if (style === 'crack') {
      // 横向裂纹：**不画环** —— 画环的话它和「轻咬一口」的碎屑圈只差一根横线，
      // 而这一根横线正是要传达的主体，不能被当成装饰。
      // 主体是那条横向裂线 + 从裂线上崩起的上下碎块。
      ctx.lineCap = 'round'
      ctx.lineWidth = 7
      ctx.strokeStyle = ringCol
      ctx.beginPath()
      ctx.moveTo(cx - R, cy)
      ctx.lineTo(cx + R, cy)
      ctx.stroke()
      // 两端向上下折的支裂纹，让它读起来像「地裂」而不是「一根横线」
      ctx.lineWidth = 4
      for (const s2 of [-1, 1]) {
        ctx.beginPath()
        ctx.moveTo(cx + s2 * R * 0.55, cy)
        ctx.lineTo(cx + s2 * R * 0.82, cy - R * 0.6)
        ctx.stroke()
      }
      ctx.lineCap = 'butt'
      for (let i = 0; i < 4; i++) {
        dot(cx - R * 0.72 + i * R * 0.48, cy + (i % 2 ? -1 : 1) * R * 0.3, 4.5)
      }
    } else if (style === 'bloom') {
      // 花瓣绽放：6 片朝外的旋转椭圆
      for (let i = 0; i < 6; i++) {
        const a = (Math.PI * 2 * i) / 6 - Math.PI / 2
        petal(cx + Math.cos(a) * R * 0.62, cy + Math.sin(a) * R * 0.62, a)
      }
      dot(cx, cy, 6, ringCol)
    } else { // quake：双层地震波
      ring(R * 0.45, 5)
      ring(R, 3)
      ctx.lineWidth = 4
      ctx.strokeStyle = col
      ctx.beginPath()
      ctx.moveTo(cx - R * 0.72, cy - R * 0.3)
      ctx.lineTo(cx + R * 0.72, cy - R * 0.3)
      ctx.stroke()
    }
  }

  ctx.globalAlpha = prevA
  ctx.fillStyle = prevFill
  ctx.strokeStyle = prevStroke
  ctx.lineWidth = prevLW
  ctx.lineCap = prevCap
}

/**
 * 一款未解锁特效的来源文案（「7 天签到 第 5 天」这种）。
 * 找不到就写「未解锁」而不是留空 —— 留白会被当成 bug。
 */
function fxSourceOf (kind, id) {
  for (let i = 0; i < SK.CHECKIN7.length; i++) {
    const r = SK.CHECKIN7[i]
    if ((kind === 'merge' ? r.fx : r.fxDevour) === id) return '签到 第 ' + (i + 1) + ' 天'
  }
  for (let i = 0; i < SK.CHECKIN30.length; i++) {
    const r = SK.CHECKIN30[i]
    if ((kind === 'merge' ? r.fx : r.fxDevour) === id) return '月签 第 ' + (i + 1) + ' 天'
  }
  return '未解锁'
}

function renderRewardBless () {
  const inv = state.inv
  let ownedCount = 0
  for (const bl of SK.CRYSTAL_BLESS) if (SK.hasBless(inv, bl.id)) ownedCount++

  ctx.textAlign = 'center'
  ctx.fillStyle = '#8A7566'
  ctx.font = '21px sans-serif'
  ctx.fillText('王耀水晶兑换　·　永久生效　·　仅作用于「跑跳吃」进化模式', DESIGN_WIDTH / 2, ui.rwHead)

  ctx.font = '19px sans-serif'
  ctx.fillStyle = '#0E7490'
  ctx.fillText('💎 水晶 ' + inv.crystal + '　·　已激活 ' + ownedCount + ' / ' + SK.CRYSTAL_BLESS.length,
    DESIGN_WIDTH / 2, ui.rwHead + 32)

  for (const b of ui.rwBless) {
    const bl = SK.CRYSTAL_BLESS[b.index]
    if (!bl) continue
    const owned = SK.hasBless(inv, bl.id)
    const canBuy = !owned && inv.crystal >= bl.cost

    ctx.fillStyle = owned ? '#FFFFFF' : 'rgba(255,255,255,0.5)'
    roundRect(b.x, b.y, b.w, b.h, 16)
    ctx.fill()
    ctx.lineWidth = owned ? 4 : 1.5
    ctx.strokeStyle = owned ? bl.color : (canBuy ? '#06B6D4' : 'rgba(120,80,40,0.18)')
    ctx.stroke()

    ctx.textAlign = 'center'
    ctx.globalAlpha = owned ? 1 : 0.4
    ctx.font = '40px sans-serif'
    ctx.fillStyle = '#5B4636'
    ctx.textBaseline = 'middle'
    ctx.fillText(bl.icon, b.x + b.w / 2, b.y + 48)
    ctx.textBaseline = 'alphabetic'
    ctx.globalAlpha = 1

    ctx.fillStyle = owned ? '#5B4636' : '#A8A29E'
    ctx.font = 'bold 22px sans-serif'
    ctx.fillText(bl.name, b.x + b.w / 2, b.y + 94)

    ctx.font = 'bold 18px sans-serif'
    ctx.fillStyle = owned ? '#16A34A' : '#0891B2'
    ctx.fillText(bl.growth, b.x + b.w / 2, b.y + 120)

    ctx.font = '16px sans-serif'
    ctx.fillStyle = owned ? '#7A6A5C' : '#A8A29E'
    const lines = wrapText(bl.desc, b.w - 22)
    let ly = b.y + 150
    for (let i = 0; i < Math.min(3, lines.length); i++) {
      ctx.fillText(lines[i], b.x + b.w / 2, ly)
      ly += 20
    }

    // 底部状态条：已激活 / 可激活 / 水晶不足。没有升级条（见上方注释）
    const s = { x: b.x + 12, y: b.y + b.h - 44, w: b.w - 24, h: 28 }
    ctx.fillStyle = owned ? 'rgba(22,163,74,0.16)'
      : (canBuy ? 'rgba(245,158,11,0.22)' : 'rgba(120,80,40,0.08)')
    roundRect(s.x, s.y, s.w, s.h, 8)
    ctx.fill()
    ctx.fillStyle = owned ? '#16A34A' : (canBuy ? '#B45309' : '#A8A29E')
    ctx.font = 'bold 15px sans-serif'
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'center'
    ctx.fillText(owned ? '已激活' : ('💎 ' + bl.cost + (canBuy ? '　点击激活' : '　水晶不足')),
      s.x + s.w / 2, s.y + s.h / 2)
    ctx.textBaseline = 'alphabetic'
  }
}

/**
 * 签到页：7 天（连续，丰厚）与 30 天（累计，普通）两条线。
 *
 * 一次点击同时领两条线的奖励（见 skills.claimCheckin）——
 * 让玩家每天点两次签到是设计事故：任何要点两次的东西，一定会有一天忘点一次。
 */
function renderRewardCheckin () {
  const cy = logicHeight / 2
  const st = SK.checkinState(state.inv, Date.now())
  const week = state.checkinTab !== 'month'

  for (const t of ui.rwCheckToggle) {
    const on = (t.key === 'week') === week
    ctx.fillStyle = on ? '#8B5CF6' : 'rgba(120,80,40,0.10)'
    roundRect(t.x, t.y, t.w, t.h, 16)
    ctx.fill()
    ctx.fillStyle = on ? '#FFFFFF' : '#8A7566'
    ctx.font = 'bold 23px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(t.key === 'week' ? '7 天 · 连续' : '30 天 · 累计', t.x + t.w / 2, t.y + t.h / 2 + 1)
    ctx.textBaseline = 'alphabetic'
  }
  drawButton(ui.rwClaim, st.done ? '今天已领' : '领取今日',
    st.done ? '#9CA3AF' : '#F59E0B', !st.done, ui.rwClaimAd ? 23 : 36)
  if (ui.rwClaimAd) {
    // 两行写清「看广告」+「翻的是什么」：《应用规范》要求激励内容清晰明确。
    // 十连券/水晶/特效不参与翻倍，所以这里明确写「券 / 道具」。
    drawButton(ui.rwClaimAd, null, st.done ? '#9CA3AF' : '#8B5CF6', !st.done)
    ctx.fillStyle = '#FFFFFF'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = 'bold 19px sans-serif'
    ctx.fillText(st.done ? '今天已领' : '看广告×2',
      ui.rwClaimAd.x + ui.rwClaimAd.w / 2, ui.rwClaimAd.y + 20)
    ctx.font = '15px sans-serif'
    ctx.fillText('券 / 道具翻倍',
      ui.rwClaimAd.x + ui.rwClaimAd.w / 2, ui.rwClaimAd.y + 40)
    ctx.textBaseline = 'alphabetic'
  }

  ctx.textAlign = 'center'
  ctx.fillStyle = '#8A7566'
  ctx.font = '21px sans-serif'
  const txt = week
    ? (st.done
        ? '今天已签到 · 连续 ' + st.week.streak + ' 天　·　断签会从第 1 天重来'
        : (st.week.broken ? '断签了，从第 1 天重新开始' : '连续签到 ' + st.week.streak + ' 天') +
          '　·　第 7 天给十连券')
    : '已累计签到 ' + st.month.streak + ' 天　·　断签不清零　·　满 30 天送十连券'
  ctx.fillText(txt, DESIGN_WIDTH / 2, cy - 152)

  if (week) {
    for (const b of ui.rwCheck7) {
      drawCheckCell(b, SK.CHECKIN7[b.index], b.index + 1, st.week, st.done, true)
    }
  } else {
    for (const b of ui.rwCheck30) {
      drawCheckCell(b, SK.CHECKIN30[b.index], b.index + 1, st.month, st.done, false)
    }
  }
}

/**
 * 一个签到格。
 * @param {object} b       布局
 * @param {object} reward  奖励
 * @param {number} day     第几天（1 起）
 * @param {object} line    { day, streak } 当前线状态
 * @param {boolean} done   今天是否已领
 * @param {boolean} large  7 天用大格（带说明文字），30 天用小格（只有图标 + 数量）
 */
function drawCheckCell (b, reward, day, line, done, large) {
  const isToday = !done && line.day === day
  const passed = done ? day <= line.day : day < line.day

  ctx.fillStyle = isToday ? '#FFFBEB' : (passed ? 'rgba(255,255,255,0.9)' : 'rgba(255,255,255,0.5)')
  roundRect(b.x, b.y, b.w, b.h, large ? 18 : 12)
  ctx.fill()
  ctx.lineWidth = isToday ? (large ? 5 : 4) : 1.5
  ctx.strokeStyle = isToday ? '#F59E0B' : 'rgba(120,80,40,0.18)'
  ctx.stroke()

  ctx.textAlign = 'center'
  ctx.fillStyle = isToday ? '#B45309' : '#8A7566'
  ctx.font = 'bold ' + (large ? 22 : 17) + 'px sans-serif'
  ctx.fillText(large ? '第 ' + day + ' 天' : String(day), b.x + (large ? b.w / 2 : 22), b.y + (large ? 32 : 22))

  ctx.globalAlpha = passed && !isToday ? 0.55 : 1
  ctx.font = (large ? 48 : 28) + 'px sans-serif'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#5B4636'
  if (large) {
    ctx.fillText(gachaIcon({ reward }), b.x + b.w / 2, b.y + 86)
  } else {
    ctx.fillText(gachaIcon({ reward }), b.x + b.w / 2, b.y + 44)
  }
  ctx.textBaseline = 'alphabetic'
  ctx.globalAlpha = 1

  if (large) {
    ctx.fillStyle = '#7A6A5C'
    ctx.font = '19px sans-serif'
    const lines = wrapText(SK.rewardText(reward), b.w - 16)
    let ly = b.y + 132
    for (let i = 0; i < Math.min(2, lines.length); i++) {
      ctx.fillText(lines[i], b.x + b.w / 2, ly)
      ly += 22
    }
  } else {
    // 小格只放得下一行：把奖励压成「图标 + 数量」，文字说明留给上面的切换页
    // 小格宽 108，左右各留 12 逻辑像素；放不下的奖励收成「+N」，不许贴边或溢出
    const brief = briefReward(reward, b.w - 24)
    ctx.fillStyle = '#7A6A5C'
    ctx.font = 'bold 15px sans-serif'
    ctx.fillText(brief, b.x + b.w / 2, b.y + b.h - 8)
  }

  if (passed && !isToday) {
    ctx.fillStyle = '#16A34A'
    ctx.font = 'bold ' + (large ? 40 : 24) + 'px sans-serif'
    ctx.textAlign = 'right'
    ctx.fillText('✓', b.x + b.w - (large ? 20 : 8), b.y + (large ? 34 : 22))
  }
}

/**
 * 15px 粗体下估一行文案的像素宽：中文按 15px/字、ASCII 按 8px/字。
 * 刻意比 canvas 实测宽（中文实际约 15、ASCII 约 8，中文数字混排更窄），
 * 留出余量；纯函数，不依赖 ctx.measureText，测试和真机口径一致。
 */
function briefTextWidth (s) {
  let w = 0
  for (const ch of String(s)) w += /[\x00-\xff]/.test(ch) ? 8 : 15
  return w
}

/**
 * 小签到格用的极简奖励文案：「🎟1」这种，一行放得下。
 *
 * 30 天格子只有 108 逻辑宽，而每日奖励可能有「券 4 + 换果 3 + 炸弹 1」，
 * 全部拼起来是 10 多个汉字，会直接画出格子边框。这里按可用宽度逐项收：
 * 能放几项放几项，剩下的合并成「+N」；字号保持 15px 不缩小 —— 缩小字号
 * 在备案截图里会糊掉，宁可少显示几个字也要清晰，完整奖励清单在 7 天页看。
 */
function briefReward (r, maxW) {
  const limit = maxW || 96
  const parts = []
  if (r.tickets10) parts.push('十连×' + r.tickets10)
  if (r.ticket) parts.push('券×' + r.ticket)
  if (r.crystal) parts.push('水晶×' + r.crystal)
  if (r.shield) parts.push('护罩+' + r.shield)
  if (r.items) {
    for (const k of Object.keys(r.items)) parts.push((SK.ITEM_NAMES[k] || k) + '×' + r.items[k])
  }
  if (!parts.length) return ''

  // 单项本身就超宽时截字加省略号（正常数据不会走到，防的是以后加长奖励名）
  let text = parts[0]
  if (briefTextWidth(text) > limit) {
    text = ''
    for (const ch of parts[0]) {
      if (briefTextWidth(text + ch) > limit - 15) break
      text += ch
    }
    return text + '…'
  }
  for (let i = 1; i < parts.length; i++) {
    const next = text + ' ' + parts[i]
    if (briefTextWidth(next) > limit) {
      const tail = ' +' + (parts.length - i)
      // 「+N」本身也占宽，必要时把前面收短，保证整行仍不越界
      while (text.length > 1 && briefTextWidth(text + tail) > limit) text = text.slice(0, -1)
      return text + tail
    }
    text = next
  }
  return text
}

/**
 * 任务页：今天的 2 个日常任务。
 *
 * 进度是**跨局累计**的（见 skills.incDaily）：单局任务（HUD 上那条）是「这一把的挑战」，
 * 日常任务是「今天的整体目标」—— 两者共存是刻意的，前者让每局有变化，
 * 后者让「今天该上线」有理由。
 */
// ---------- 奖励中心 · 兑换码 ----------
/**
 * 敲满 6 位后点「兑换」。失败不自动清空输入 ——
 * 玩家很可能是手滑打错一位，全清掉要他从头敲 6 下，很烦；
 * 只有成功才清空（成功后再输入也没意义了）。
 */
function doRedeem () {
  const buf = state.redeemBuf
  if (buf.length < 6) {
    state.redeemMsg = '还差 ' + (6 - buf.length) + ' 位'
    state.redeemOk = false
    return
  }
  const res = SK.redeemCode(state.inv, buf)
  if (!res.ok) {
    state.redeemMsg = res.reason === 'used' ? '这个兑换码已经用过了' : '兑换码不正确'
    state.redeemOk = false
    return
  }
  state.redeemBuf = ''
  state.redeemMsg = '兑换成功：技能全满级 · 特效全解锁'
  state.redeemOk = true
  A.saveInventory(state.inv)
  toast('兑换成功，全部内容已解锁')
}

function renderRedeem () {
  ctx.textAlign = 'center'
  ctx.font = '22px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('输入 6 位兑换码，一次性解锁全部技能与特效', DESIGN_WIDTH / 2, ui.rwHead)

  // 输入格：6 个方框，敲进去的字符逐个填。当前待输入的那格描边高亮，
  // 否则玩家看不出该敲第几位（尤其退格之后）。
  const box = ui.redeemBox
  for (let i = 0; i < 6; i++) {
    const cx = box.x + i * (box.cell + box.cellGap)
    const filled = i < state.redeemBuf.length
    const cur = i === state.redeemBuf.length
    ctx.fillStyle = filled ? '#FFF7ED' : 'rgba(120,80,40,0.08)'
    roundRect(cx, box.y, box.cell, box.h, 14)
    ctx.fill()
    ctx.lineWidth = cur ? 3 : 1.5
    ctx.strokeStyle = cur ? '#F59E0B' : 'rgba(120,80,40,0.25)'
    roundRect(cx, box.y, box.cell, box.h, 14)
    ctx.stroke()
    if (filled) {
      ctx.fillStyle = '#5B4636'
      ctx.font = 'bold 36px sans-serif'
      ctx.textBaseline = 'middle'
      ctx.fillText(state.redeemBuf[i], cx + box.cell / 2, box.y + box.h / 2 + 1)
      ctx.textBaseline = 'alphabetic'
    }
  }

  // 提示行：成功绿、失败红。放在输入框下方固定一行，不跟着内容晃。
  if (state.redeemMsg) {
    ctx.font = 'bold 22px sans-serif'
    ctx.fillStyle = state.redeemOk ? '#16A34A' : '#DC2626'
    ctx.fillText(state.redeemMsg, DESIGN_WIDTH / 2, box.y + box.h + 28)
  }

  // 键盘
  ctx.font = 'bold 30px sans-serif'
  for (const k of ui.redeemKeys) {
    ctx.fillStyle = 'rgba(120,80,40,0.10)'
    roundRect(k.x, k.y, k.w, k.h, 12)
    ctx.fill()
    ctx.fillStyle = '#5B4636'
    ctx.textBaseline = 'middle'
    ctx.fillText(k.ch, k.x + k.w / 2, k.y + k.h / 2 + 1)
    ctx.textBaseline = 'alphabetic'
  }

  const full = state.redeemBuf.length >= 6
  drawButton(ui.redeemDel, '退格', '#9CA3AF', state.redeemBuf.length > 0)
  drawButton(ui.redeemClear, '清空', '#9CA3AF', state.redeemBuf.length > 0)
  drawButton(ui.redeemOk, '兑换', '#F59E0B', full)

  // 剩余可兑数量：让玩家知道这是限量的，而不是无限刷的后门
  const rs = SK.redeemSummary(state.inv)
  ctx.font = '20px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('本存档已使用 ' + rs.used + ' / ' + rs.total + ' 个兑换码',
    DESIGN_WIDTH / 2, ui.redeemOk.y + ui.redeemOk.h + 30)
  ctx.textAlign = 'left'
}

function renderRewardQuests () {
  const cy = logicHeight / 2
  const list = SK.dailyQuests(state.inv, Date.now())

  ctx.textAlign = 'center'
  ctx.fillStyle = '#8A7566'
  ctx.font = '21px sans-serif'
  ctx.fillText('每天 0 点刷新　·　进度跨局累计　·　完成后点「领取」', DESIGN_WIDTH / 2, ui.rwHead)

  for (let i = 0; i < list.length; i++) {
    const q = list[i]
    const b = ui.rwQuests[i]
    const cb = ui.rwQuestClaim[i]
    if (!b) continue

    ctx.fillStyle = '#FFFFFF'
    roundRect(b.x, b.y, b.w, b.h, 20)
    ctx.fill()
    ctx.lineWidth = q.claimed ? 1.5 : (q.done ? 5 : 1.5)
    ctx.strokeStyle = q.claimed ? 'rgba(120,80,40,0.18)' : (q.done ? '#16A34A' : 'rgba(120,80,40,0.18)')
    ctx.stroke()

    ctx.textAlign = 'left'
    ctx.fillStyle = q.claimed ? '#A8A29E' : '#5B4636'
    ctx.font = 'bold 28px sans-serif'
    ctx.fillText(q.text, b.x + 24, b.y + 46)

    const pw = b.w - 260
    ctx.fillStyle = 'rgba(120,80,40,0.14)'
    roundRect(b.x + 24, b.y + 68, pw, 20, 10)
    ctx.fill()
    const frac = q.goal > 0 ? Math.min(1, q.prog / q.goal) : 0
    if (frac > 0) {
      ctx.fillStyle = q.done ? '#16A34A' : '#F59E0B'
      roundRect(b.x + 24, b.y + 68, Math.max(12, pw * frac), 20, 10)
      ctx.fill()
    }
    ctx.textAlign = 'right'
    ctx.font = 'bold 20px sans-serif'
    ctx.fillStyle = '#7A6A5C'
    ctx.fillText(q.prog + ' / ' + q.goal, b.x + 24 + pw, b.y + 62)

    ctx.textAlign = 'left'
    ctx.font = '21px sans-serif'
    ctx.fillStyle = '#B45309'
    ctx.fillText('奖励：' + SK.rewardText(q.reward), b.x + 24, b.y + 126)

    drawButton(cb, q.claimed ? '已领取' : (q.done ? '领取' : '进行中'),
      q.claimed ? '#9CA3AF' : (q.done ? '#16A34A' : '#D6D3D1'), q.done && !q.claimed,
      ui.rwQuestAd.length ? 30 : 36)

    // 「看广告×2」：和签到页同一套写法 —— 两行分别写清「要看广告」和「翻的是什么」，
    // 《应用规范》要求激励内容与所得清晰明确，不能点下去才知道要看视频。
    const ab = ui.rwQuestAd[i]
    if (ab) {
      const left = questAdLeft()
      const canAd = q.done && !q.claimed && left > 0
      drawButton(ab, null, canAd ? '#8B5CF6' : '#D6D3D1', canAd)
      ctx.fillStyle = canAd ? '#FFFFFF' : '#8A7566'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.font = 'bold 18px sans-serif'
      ctx.fillText(canAd ? '看广告×2' : (q.claimed ? '已领取' : (left <= 0 ? '明天再来' : '未完成')),
        ab.x + ab.w / 2, ab.y + 19)
      ctx.font = '14px sans-serif'
      ctx.fillText(canAd ? '券 / 道具翻倍' : ('剩 ' + left + ' 次'), ab.x + ab.w / 2, ab.y + 39)
      ctx.textBaseline = 'alphabetic'
    }
  }

  ctx.textAlign = 'center'
  ctx.fillStyle = '#9A8572'
  ctx.font = '22px sans-serif'
  ctx.fillText('今天两个任务共给 2 张抽奖券', DESIGN_WIDTH / 2, cy + 236)
}

/** 选关页：有星级才有重玩动机，所以星级和选关必须一起做 */
function renderLevels () {
  const cy = logicHeight / 2
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#FFF8E7'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 52px sans-serif'
  ctx.fillText('选择关卡', DESIGN_WIDTH / 2, cy - 240)

  ctx.font = '26px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('★ ' + totalLevelStars() + ' / ' + (LEVELS.length * 3) +
               '   已通关 ' + state.progress + ' 关', DESIGN_WIDTH / 2, cy - 196)

  for (const b of ui.levelGrid) {
    const unlocked = levelUnlocked(b.index)
    const st = starsOfLevel(b.index)
    const cfg = LEVELS[b.index]
    const cleared = st > 0                // 有星 = 通关过，永远可重玩
    ctx.globalAlpha = unlocked ? 1 : 0.4

    // 已通关用深橙、当前可挑战用亮橙、未解锁用灰
    ctx.fillStyle = cleared ? '#EA580C' : (unlocked ? '#FB923C' : '#D6D3D1')
    roundRect(b.x, b.y, b.w, b.h, 18)
    ctx.fill()

    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'

    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold 40px sans-serif'
    ctx.fillText(unlocked ? String(b.index + 1) : '🔒', b.x + b.w / 2, b.y + 32)

    if (unlocked) {
      ctx.font = '20px sans-serif'
      ctx.fillText('★'.repeat(st) + '☆'.repeat(3 - st), b.x + b.w / 2, b.y + 64)
      // 内容分**两行**，不是三行 —— 这是容量问题，不是排版偏好。
      //
      // 卡高只有 124（5 列 × 2 行铺满 750 宽后的余量），纵向要装：
      // 关号 40 + 星级 20 + 小字。按「每行留半字号 + 3px 净空」的保守估法，
      // 三行小字需要 121px，加上关号和星级早就超了 —— 实测第三行基线 133.5、
      // 底边 141，整行掉到卡外 17px（放大截图上根本看不到第三行）。
      //
      // 合并成「限 135 步 · 3%」一行后实测 15px 宽 103 < 内宽 116，
      // 末行底边 86 + 17 + 3 + 15 = 121 ≤ 124，容得下。
      // 为什么不加高卡片：矮屏（逻辑高 900）纵向预算已经用尽，
      // 加高 20px 就会把「首通奖励」入口和说明行挤出安全区。
      //
      // fitFont 保留作为**兜底**：数字位数会随关卡数增长（再加关就是 6 位），
      // 写死 18px 等于把「以后加关卡」变成一个排版地雷。
      const fitFont = (text, maxW, base, min) => {
        ctx.font = base + 'px sans-serif'
        if (ctx.measureText(text).width <= maxW) return base
        for (let s = base - 1; s >= min; s--) {
          ctx.font = s + 'px sans-serif'
          if (ctx.measureText(text).width <= maxW) return s
        }
        return min
      }
      const innerW = b.w - 8
      const goalTxt = cfg.goal + ' 分'
      // 「限 N 步 · N%」而不是「限 N 步」+「N% 通关」两行：
      // 限步是通关率的前提，两个数写在一起才看得出「要在 N 步内拿到 M% 的胜率」。
      const subTxt = '限 ' + cfg.moves + ' 步 · ' +
        Math.round((cfg.want == null ? 0.8 : cfg.want) * 100) + '%'
      const fsGoal = fitFont(goalTxt, innerW, 18, 15)
      const fsSub = fitFont(subTxt, innerW, 15, 13)
      // 两行基线**按字号累加**，不写死y 偏移：写死的话改一次字号就要重算数字，
      // 漏一个就叠字/出框 —— 而这两种在「是否在卡内」的断言下都可能全绿。
      const ROW_TOP = 86
      const GAP = 3
      const baseGoal = ROW_TOP + fsGoal / 2
      const baseSub = baseGoal + fsGoal / 2 + GAP + fsSub / 2
      ctx.fillStyle = 'rgba(255,255,255,0.95)'
      ctx.font = fsGoal + 'px sans-serif'
      ctx.fillText(goalTxt, b.x + b.w / 2, b.y + baseGoal)
      ctx.fillStyle = 'rgba(255,255,255,0.72)'
      ctx.font = fsSub + 'px sans-serif'
      // 18/15 时末行底边 = 86 + 9+3+7.5+ 7.5 ≈ 113，卡高 124，留 11px 余量
      ctx.fillText(subTxt, b.x + b.w / 2, b.y + baseSub)
    } else {
      // 未解锁：说清怎么解锁，避免玩家以为进了 bug。
      // ⚠️ 文案必须**短**：「通关第 10 关解锁」实测 16px 宽 122 > 内宽 114，
      // 缩到 15px 是 112 刚好塞进去，但那样字号比上面两行都小、看着像降级。
      // 改成「通关第 4 关」—— 17px 宽 85（两位数 94），余量充足，
      // 语义也更准：玩家关心的是「我要先打第几关」，不是「第几关会解锁」。
      const lockTxt = '通关第 ' + b.index + ' 关'
      let fs = 17
      ctx.font = fs + 'px sans-serif'
      while (fs > 13 && ctx.measureText(lockTxt).width > b.w - 10) {
        fs--
        ctx.font = fs + 'px sans-serif'
      }
      ctx.fillStyle = 'rgba(91,70,54,0.85)'
      ctx.fillText(lockTxt, b.x + b.w / 2, b.y + 78)
    }
    ctx.globalAlpha = 1
  }

  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#9A8572'
  ctx.font = '22px sans-serif'
  ctx.textAlign = 'center'
  // 基线取自 layout 里算好的 ui（与入口按钮底边挂钩），不再写cy + 190 这种常数 ——
  // 入口一挪这两行会跟着走，手写常数必然漂移。
  ctx.fillText('逐关解锁：第 1 关通关后才能进第 2 关，依此类推', DESIGN_WIDTH / 2, ui.levelsNote1)
  ctx.fillText('已通关的关卡可反复重玩刷星 · 达标 1★   超出 25% 2★   超出 55% 3★', DESIGN_WIDTH / 2, ui.levelsNote2)

  // 首通奖励入口：常驻，按钮上直接写清「还剩几张」——
  // 玩家点进来之前就该知道值不值，而不是进来才知道。
  const rs = SK.levelRewardSummary(state.inv, state.progress)
  drawButton(ui.levelsReward, null, '#F59E0B', true)
  {
    const t = ui.levelsReward
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold 27px sans-serif'
    const label = rs.done
      ? '首通奖励已全部领完'
      : ('首通奖励 · 还剩 ' + rs.left + ' 张十连券 ›')
    ctx.fillText(label, t.x + t.w / 2, t.y + t.h / 2 + 1)
    ctx.textBaseline = 'alphabetic'
  }

  drawButton(ui.levelsBack, '返回', '#6B7280', true)
}

/**
 * 首通奖励一览页：10 关逐关写清「给什么」。
 *
 * **为什么必须有这个页**：首通送十连券是**跨 10 关的规则**，但它只在通关结算
 * 弹一次 —— 玩家在决定「要不要现在打第 6 关」时，恰好是**看不到那条弹窗**的时候。
 * 于是奖励变成了「打完才知道」，而决定打不打的那一刻没有这个信息，
 * 就只能靠玩家刷贴吧/攻略去查。公示出来，把「还剩几张」变成可决策的信息。
 *
 * 三个刻意为之的地方：
 *  ① **已领的写「已领」而不是变灰划掉** —— 玩家要确认「这关没漏」，
 *     灰掉等于看不出领没领，只剩一个空行；
 *  ② **未解锁的也写全奖励** —— 否则「还没解锁」就等于「没有奖励」，
 *     而这正是最想知道后面能得到什么的时候；
 *  ③ **十连券单独标出来**（金色加粗）—— 每关固定送的那一张是这条规则的主角，
 *     混在一堆道具里就看不见了。
 */
function renderLevelRewards () {
  const cy = logicHeight / 2
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#FFF8E7'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  const rs = SK.levelRewardSummary(state.inv, state.progress)

  const headStep = ui.levelRewardHeadStep
  const tight = ui.levelRewardTight
  ctx.textAlign = 'center'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold ' + ui.levelRewardHeadFont + 'px sans-serif'
  ctx.fillText('首通奖励', DESIGN_WIDTH / 2, ui.levelRewardHeadTop)

  ctx.font = (tight ? 19 : 22) + 'px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('每关首次通关各送 1 张十连券（共 10 张 / 100 抽），重复通关不再送',
    DESIGN_WIDTH / 2, ui.levelRewardHeadTop + headStep)
  ctx.fillStyle = rs.done ? '#16A34A' : '#DB2777'
  ctx.font = 'bold ' + (ui.levelRewardTight ? 21 : 23) + 'px sans-serif'
  ctx.fillText(rs.done
    ? '已全部领完'
    : ('已领 ' + rs.taken + ' / ' + rs.total + ' 张　·　还剩 ' + rs.left + ' 张'),
  DESIGN_WIDTH / 2, ui.levelRewardHeadTop + headStep * 2)
  // 解锁规则写在标题区（而不是只靠每行那个「通关第 N 关解锁」）：
  // 玩家是从选关页过来的，规则重复一次不亏；而且未解锁行的文案在行高很小时
  // 只留徽章，那条规则就只剩这里一处了。
  // ⚠️ 矮屏跳过这一行 —— 它与选关页底部那句重复，而高度要留给 10 行列表。
  if (!tight) {
    ctx.fillStyle = '#9A8572'
    ctx.font = '20px sans-serif'
    ctx.fillText('逐关解锁：第 1 关通关后才能进第 2 关，依此类推',
      DESIGN_WIDTH / 2, ui.levelRewardHeadTop + headStep * 2 + 30)
  }

  for (const b of ui.levelRewards) {
    const i = b.index
    const r = SK.LEVEL_REWARDS[i]
    if (!r) continue
    const taken = SK.levelRewardTaken(state.inv, i)
    const unlocked = levelUnlocked(i)

    // 已领 = 绿底弱化；可拿 = 橙底醒目；未解锁 = 灰底
    ctx.fillStyle = taken ? '#ECFDF5' : (unlocked ? '#FFF7ED' : '#F5F5F4')
    roundRect(b.x, b.y, b.w, b.h, 14)
    ctx.fill()
    ctx.lineWidth = taken ? 1.5 : 2
    ctx.strokeStyle = taken
      ? 'rgba(22,163,74,0.35)'
      : (unlocked ? 'rgba(249,115,22,0.45)' : 'rgba(120,113,108,0.22)')
    ctx.stroke()

    // 关号徽章：高度跟着行高走（行高在矮屏会缩到 56，固定 46 就贴边了）
    const badgeH = Math.max(32, Math.min(46, b.h - 16))
    const badgeW = Math.max(38, Math.min(52, badgeH * 1.13))
    ctx.fillStyle = taken ? '#16A34A' : (unlocked ? '#EA580C' : '#A8A29E')
    roundRect(b.x + 10, b.y + (b.h - badgeH) / 2, badgeW, badgeH, 12)
    ctx.fill()
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold ' + Math.max(18, Math.min(26, badgeH * 0.56)) + 'px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(unlocked ? String(i + 1) : '🔒', b.x + 10 + badgeW / 2, b.y + b.h / 2 + 1)

    // 奖励文案：十连券拆出来单独金色标，剩下那部分用小字
    //
    // ⚠️ 必须**按十连券所在位置切**，不能只切第一段。
    // rewardText 用 ' + ' 拼接，而十连券**不一定在开头**：
    //   第1关「技能「守护护罩」 + 抽奖券 ×2 + 十连券 ×1」← 末尾
    //   第 2 关「抽奖券 ×3 + 十连券 ×1 + 换果 ×2、炸弹 ×1」← 中间！
    // 原来用 indexOf(' + ') 只切第一段当rest，于是第 2/4/6/8/10 关的
    // rest 里**仍然含「十连券 ×1」**，而它和单独画的 ten 落在**同一个基线**上——
    // 叠成乱码（截图上每行都是一团）。断言查「文案含十连券」「出现 10 次」全绿：
    // 文字确实存在、次数也对，**只是位置重了**，而位置类错误没有任何断言在看。
    const text = SK.rewardText(r)
    const ten = '十连券 ×1'
    const parts = text.split(' + ')
    const rest = parts.filter(p => p !== ten).join(' + ')
    // 十连券一律提到最前：玩家最在意的是「这关送不送十连券」，
    // 不管它在rewardText 里排第几段。

    // 状态徽章在右侧，文案可用宽度要给它留出位置（窄列时「通关第 9 关解锁」
    // 有 7 个字 ≈ 140px，留少了会被压掉半句）
    const stateText = taken ? '✓ 已领' : (unlocked ? '未领' : '通关第 ' + i + ' 关解锁')
    ctx.font = 'bold 20px sans-serif'
    const stateW = ctx.measureText(stateText).width + 20
    const textX = b.x + 20 + badgeW
    const maxW = b.x + b.w - 18 - stateW - textX
    // ⚠️ rest 必须在 ten **下一行**，不能共用一个基线。
    // 行高不够放两行时才退回单行（此时只画十连券，rest 整段省略——
    // 宁可少写也不能叠字，叠字比缺字难看得多）。
    const twoLine = !!rest && b.h >= 76
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    const fsTen = twoLine ? 24 : 22
    const fsRest = twoLine ? 19 : 17
    // 两行时十连券在上、其余在下，按行高居中；单行时只画十连券、居中
    const baseY = twoLine ? b.y + b.h / 2 - 6 : b.y + b.h / 2 + fsTen / 2
    ctx.font = 'bold ' + fsTen + 'px sans-serif'
    ctx.fillStyle = taken ? '#A8A29E' : '#D97706'
    ctx.fillText(ten, textX, baseY)
    if (rest && twoLine) {
      ctx.font = fsRest + 'px sans-serif'
      ctx.fillStyle = taken ? '#A8A29E' : '#5B4636'
      let line = rest
      while (line.length > 1 && ctx.measureText(line).width > maxW) {
        line = line.slice(0, -1)
      }
      if (line !== rest) line = line.slice(0, -1) + '…'
      // 与十连券基线净空 = fsTen/2 + GAP + fsRest/2，固定 6px 净空
      ctx.fillText(line, textX, baseY + fsTen / 2 + 6 + fsRest / 2)
    }

    // 右侧状态徽章
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    ctx.font = 'bold ' + (b.w < 300 ? 17 : 20) + 'px sans-serif'
    ctx.fillStyle = taken ? '#16A34A' : (unlocked ? '#EA580C' : '#A8A29E')
    ctx.fillText(stateText, b.x + b.w - 16, b.y + b.h / 2 + 1)
    ctx.textBaseline = 'alphabetic'
  }

  drawButton(ui.levelsRewardBack, '返回', '#6B7280', true)
}

function modeLabel () {
  if (state.mode === MODES.LEVEL) return '第 ' + (state.levelIndex + 1) + ' 关'
  if (state.mode === MODES.DAILY) return '每日挑战'
  if (state.mode === MODES.EVOLVE) return '进化模式'
  if (state.mode === MODES.BLOCK) return '方块模式'
  return '无尽模式'
}

/**
 * 音频开关小图标。
 *
 * 「开」= 暖橙实心，「关」= 灰色，并且 **emoji 本身也要换**（🔊→🔇）。
 * 只靠颜色区分开关是不够的：小游戏常在户外强光下玩，而且色弱玩家分不出橙/灰。
 */
function drawAudioToggle (b, icon, on) {
  if (!b) return
  ctx.fillStyle = on ? '#F59E0B' : '#9CA3AF'
  roundRect(b.x, b.y, b.w, b.h, 16)
  ctx.fill()
  ctx.font = '32px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#FFFFFF'
  ctx.fillText(icon, b.x + b.w / 2, b.y + b.h / 2 + 1)
  ctx.textBaseline = 'alphabetic'
}

/**
 * 暂停面板音量滑块：左侧文字标签 + 中段轨道（已填充用强调色）+ 右侧百分比。
 * 轨道几何（LABEL_W / 右侧留白 24）和 applyVolFromX 必须一致，否则「画的位置」和
 * 「点得中的位置」会分家。value 是倍率（0~2），默认 1 = 当前基准（已 2×）。
 */
const VOL_LABEL_W = 64
const VOL_PAD_R = 24
function drawVolSlider (s, label, value, accent) {
  if (!s) return
  const cy = s.y
  // 标签
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.font = '26px sans-serif'
  ctx.fillStyle = '#FFFFFF'
  ctx.fillText(label, s.x, cy)
  // 轨道
  const trackX = s.x + VOL_LABEL_W
  const trackW = s.w - VOL_LABEL_W - VOL_PAD_R
  const h = 8
  ctx.fillStyle = 'rgba(255,255,255,0.22)'
  roundRect(trackX, cy - h / 2, trackW, h, h / 2)
  ctx.fill()
  // 已填充 + 旋钮
  const frac = clampNum(value / 2, 0, 1, 0)
  const knobX = trackX + frac * trackW
  ctx.fillStyle = accent
  roundRect(trackX, cy - h / 2, Math.max(h, knobX - trackX), h, h / 2)
  ctx.fill()
  ctx.beginPath()
  ctx.arc(knobX, cy, 14, 0, Math.PI * 2)
  ctx.fillStyle = '#FFFFFF'
  ctx.fill()
  ctx.lineWidth = 4
  ctx.strokeStyle = accent
  ctx.stroke()
  // 百分比（右侧，相对当前基准）
  ctx.textAlign = 'right'
  ctx.fillStyle = '#FFE4B5'
  ctx.font = '22px sans-serif'
  ctx.fillText(Math.round(value * 100) + '%', s.x + s.w, cy)
  ctx.textBaseline = 'alphabetic'
}

/** 命中测试：点中某条音量滑块就返回该滑块 rect。注意 s.y 是「中心」，命中带为 y±h/2，
 *  与 drawVolSlider 把 s.y 当轨道中心一致（不能照搬通用 hit 的「y 是顶边」） */
function volSliderAt (x, y) {
  for (const s of [ui.pauseSfxVol, ui.pauseBgmVol]) {
    if (s && x >= s.x && x <= s.x + s.w && y >= s.y - s.h / 2 && y <= s.y + s.h / 2) return s
  }
  return null
}

/** 把手指的 x 映射成倍率并实时应用（拖拽过程不写盘，松手才持久化） */
function applyVolFromX (s, x) {
  const trackX = s.x + VOL_LABEL_W
  const trackW = s.w - VOL_LABEL_W - VOL_PAD_R
  const f = clampNum((x - trackX) / trackW, 0, 1, 0)
  const v = f * 2
  if (s.key === 'sfx') AU.setSfxVol(v, false)
  else AU.setBgmVol(v, false)
}

/** 暂停面板：继续 / 调整键位（仅进化）/ 重开 / 返回菜单 / 退出游戏 */
/**
 * 暂停面板最后两行文字的基线：按钮下移后跟着下移的提示行。
 *
 * 抽成函数是因为它同时被 renderPause 和 pageContentBottom('pause') 用：
 * 两处各写一份「进化模式 410、其它 320」，改布局时必然只改对一处 ——
 * 而错的那一侧要么把横条放到提示字上，要么白白空着一条。
 */
function pauseHintY () {
  const cy = logicHeight / 2
  return cy + (ui.pauseKeys ? 410 : 320)
}

function renderPause () {
  const cy = logicHeight / 2
  ctx.fillStyle = 'rgba(0,0,0,0.62)'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#FFFFFF'
  ctx.font = 'bold 58px sans-serif'
  ctx.fillText('已暂停', DESIGN_WIDTH / 2, cy - 232)
  ctx.font = '28px sans-serif'
  ctx.fillStyle = '#FFE4B5'
  ctx.fillText(modeLabel() + ' · 本局 ' + state.score + ' 分 · ★ ' + totalStars(),
               DESIGN_WIDTH / 2, cy - 182)

  const hasKeys = state.mode === MODES.EVOLVE && ui.pauseKeys
  drawAudioToggle(ui.pauseSfx, AU.sfxOn() ? '🔊' : '🔇', AU.sfxOn())
  drawAudioToggle(ui.pauseBgm, AU.bgmOn() ? '🎵' : '🔕', AU.bgmOn())
  // 音量滑块：紧挨开关下方，调完立刻能听到变化
  drawVolSlider(ui.pauseSfxVol, '音效', AU.sfxVol(), '#F59E0B')
  drawVolSlider(ui.pauseBgmVol, '音乐', AU.bgmVol(), '#A78BFA')
  drawButton(ui.pauseResume, '继续游戏', '#16A34A', true)
  if (hasKeys) drawButton(ui.pauseKeys, '调整键位', '#0EA5E9', true)
  drawButton(ui.pauseRestart, '重开本局', '#F97316', true)
  drawButton(ui.pauseMenu, '返回菜单（保存成绩）', '#8B5CF6', true)
  drawButton(ui.pauseQuit, '退出游戏', '#DC2626', true)
  // 反馈入口放在暂停页：玩家刚碰到 bug、刚被难度劝退的这一刻，是他唯一愿意打字的时候。
  // 回到主菜单再让他去翻「关于页」，十个人里有九个就算了。
  drawButton(ui.pauseFeedback, '意见反馈', '#0EA5E9', true)

  ctx.fillStyle = '#9CA3AF'
  ctx.font = '22px sans-serif'
  // 按钮整体下移后，提示行也跟着下移；逻辑高 900 时仍留有余量（见 layout 注释）。
  const hintY = pauseHintY()
  ctx.fillText('也可以点右上角的「···」关闭小游戏',
               DESIGN_WIDTH / 2, hintY)

  // 性能自检行：真机/模拟器上暂停一下就能看到实时帧率和渲染分辨率，不用连调试器。
  // 带上「倍率」是为了排查画质问题：倍率 1.56 = 画布只有屏幕物理像素的 1.56 倍，
  // 与设备 pixelRatio 相符才是 1:1 不糊；若显示已降档说明帧率没撑住。
  // 这一行只在暂停面板出现，不影响对局画面和提审截图（发布前想去掉就删这几行）。
  ctx.fillStyle = '#6B7280'
  ctx.font = '20px sans-serif'
  const pr = (A.windowInfo() || {}).pixelRatio || 1
  ctx.fillText('帧率 ' + Math.round(fpsValue) +
               ' · 画布 ' + canvas.width + '×' + canvas.height +
               ' · 倍率 ' + scale.toFixed(2) + '/屏 ' + pr +
               (qualityIdx > 0 ? ' · 已降档 ' + qualityIdx : ''),
               DESIGN_WIDTH / 2, hintY + 34)
}

/**
 * 键位编辑页：半透明覆盖在冻结的跑道上，四个按键可直接拖。
 *
 * 为什么不做成「游戏中浮动按钮」：进化模式整块屏幕都是操作区（上半滑跳 + 底部按键），
 * 再加个浮动入口必然和跳跃手势抢事件。挂在暂停面板下就完全没有这个问题。
 */
function renderKeyEdit () {
  ctx.fillStyle = 'rgba(0,0,0,0.55)'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)
  // 顶部再压一层：跑道的 HUD（分数 / 成长槽 / 暂停键）正好在标题后面，
  // 只靠一层半透明会糊成一片，标题读不出来
  ctx.fillStyle = 'rgba(0,0,0,0.42)'
  ctx.fillRect(0, 0, DESIGN_WIDTH, 300)

  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#FFFFFF'
  ctx.font = 'bold 42px sans-serif'
  ctx.fillText('调整键位', DESIGN_WIDTH / 2, 208)
  ctx.font = '23px sans-serif'
  ctx.fillStyle = '#FFE4B5'
  // 提示只放这一行：底部再塞一行「只存本机」会和拖到最下面的按键压在一起
  ctx.fillText('拖住按键或轮盘挪到顺手的位置，松手自动保存', DESIGN_WIDTH / 2, 250)

  // 工具条贴顶：整块跑道留给拖拽，不会出现「按钮压着按键、一按就点错」
  drawButton(ui.keySmaller, 'A－', '#64748B', true)
  drawButton(ui.keyBigger, 'A＋', '#64748B', true)
  drawButton(ui.keyDefault, '恢复默认', '#F97316', true)
  drawButton(ui.keyDone, '完成', '#16A34A', true)

  const drag = state.evoKeyEdit && state.evoKeyEdit.drag
  // 摇杆先画：它面积最大，圆键要压在它上面才抓得到（和 evoKeyAt 的顺序一致）
  drawEvoStickEdit(!!(drag && drag.key === 'stick'))
  for (const k of EVO_ACTIVE_KEYS) drawEvoKeyCircle(evoBtn(k), k, !!(drag && drag.key === k))
}

/** 编辑态的轮盘：虚线外圈提示可拖，中间写「走」说明它管什么 */
function drawEvoStickEdit (active) {
  const b = ui.evoStick
  if (!b) return
  ctx.save()
  ctx.beginPath()
  ctx.arc(b.x, b.y, b.r + 10, 0, Math.PI * 2)
  ctx.setLineDash([10, 8])
  ctx.lineWidth = 3
  ctx.strokeStyle = active ? '#FFFFFF' : 'rgba(255,255,255,0.62)'
  ctx.stroke()
  ctx.setLineDash([])

  ctx.globalAlpha = 0.50
  ctx.beginPath()
  ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2)
  ctx.fillStyle = active ? '#F97316' : '#FBBF24'
  ctx.fill()
  ctx.globalAlpha = 1
  ctx.lineWidth = 4
  ctx.strokeStyle = '#B45309'
  ctx.stroke()

  // 摇杆头当装饰画出来：只看一个大黄圈认不出这是轮盘
  ctx.beginPath()
  ctx.arc(b.x, b.y, b.knob, 0, Math.PI * 2)
  ctx.fillStyle = 'rgba(255,255,255,0.62)'
  ctx.fill()
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold ' + Math.round(b.knob * 0.76) + 'px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('走', b.x, b.y)
  ctx.restore()
  ctx.textBaseline = 'alphabetic'
}

/** 编辑态的可拖拽按键：虚线外圈提示「可拖」，拖动中的那个高亮 */
function drawEvoKeyCircle (b, key, active) {
  ctx.save()
  ctx.beginPath()
  ctx.arc(b.x, b.y, b.r + 10, 0, Math.PI * 2)
  ctx.setLineDash([10, 8])
  ctx.lineWidth = 3
  ctx.strokeStyle = active ? '#FFFFFF' : 'rgba(255,255,255,0.62)'
  ctx.stroke()
  ctx.setLineDash([])

  ctx.beginPath()
  ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2)
  ctx.fillStyle = active ? '#F97316' : '#FBBF24'
  ctx.fill()
  ctx.lineWidth = 4
  ctx.strokeStyle = '#B45309'
  ctx.stroke()

  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold ' + Math.round(b.r * 0.66) + 'px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(EVO_KEY_ICON[key], b.x, b.y)
  ctx.restore()
  ctx.textBaseline = 'alphabetic'
}

/**
 * 启动页：健康游戏忠告。
 *
 * 必须排在最前面，且**每次启动**都展示 —— 这是游戏类目提审对「启动画面」的要求，
 * 缺了会直接驳回。文案见 HEALTH_TEXT（新闻出版署标准 8 句，不要改字）。
 * 排版走 ui.health（在 layout() 里按 logicHeight 缩放，小屏不会顶出屏幕）。
 */
function renderHealth () {
  const h = ui.health
  const F = (px) => Math.round(px * h.k)
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#FFF8E7'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'

  ctx.font = 'bold ' + F(40) + 'px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText(A.GAME_NAME, DESIGN_WIDTH / 2, h.title)
  drawTitleNailong(DESIGN_WIDTH / 2 - 175, h.title, 20)

  ctx.font = 'bold ' + F(50) + 'px sans-serif'
  ctx.fillStyle = '#B45309'
  ctx.fillText('健康游戏忠告', DESIGN_WIDTH / 2, h.ver + F(24))

  ctx.font = F(28) + 'px sans-serif'
  ctx.fillStyle = '#5B4636'
  for (let i = 0; i < HEALTH_TEXT.length; i++) {
    ctx.fillText(HEALTH_TEXT[i], DESIGN_WIDTH / 2, h.line0 + i * h.step)
  }

  ctx.font = F(23) + 'px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('未成年人请在监护人指导下合理安排游戏时间', DESIGN_WIDTH / 2, h.age)

  drawButton(ui.healthOk, '我已知晓，开始游戏', '#16A34A', true)
}

/**
 * 启动加载页：奶龙大图当主视觉，底下四条玩法速览 + 真实预热进度。
 *
 * 复用主菜单的暖色渐变与漂浮水果，玩家从这一屏切到主菜单不会觉得换了游戏。
 * 所有尺寸来自 ui.load（layout 里按逻辑高收缩 + 垂直居中），小屏不顶出按钮。
 */
function renderLoading () {
  const L = ui.load
  const k = L.k
  const F = (px) => Math.max(1, Math.round(px * k))
  const t = state.loadT
  const p = loadProgress()
  const ready = loadReady()
  const cx = DESIGN_WIDTH / 2
  ctx.textBaseline = 'alphabetic'

  const bg = ctx.createLinearGradient(0, 0, 0, logicHeight)
  bg.addColorStop(0, '#FFFBF0')
  bg.addColorStop(0.45, '#FFF6E4')
  bg.addColorStop(1, '#FFEBCB')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  for (const f of MENU_FLOATS) {
    const yy = f.fy * logicHeight + Math.sin(t * f.sp + f.fx * 6.28) * 16
    drawFruitPlain(f.fx * DESIGN_WIDTH, yy, F(f.r), f.lv, 0.10)
  }

  // 主视觉：奶龙头像以原点为中心作画，先落一圈浅色柔光底托住它
  const bob = Math.sin(t * 1.6) * F(8)
  const dy = L.dragonY + bob
  ctx.save()
  ctx.translate(cx, dy + F(8))
  ctx.beginPath()
  ctx.arc(0, 0, L.dragonR + F(12), 0, Math.PI * 2)
  ctx.fillStyle = 'rgba(255,255,255,0.60)'
  ctx.fill()
  ctx.restore()

  ctx.save()
  ctx.translate(cx, dy)
  drawNailongAvatar(ctx, L.dragonR)
  ctx.beginPath()
  ctx.arc(0, 0, L.dragonR, 0, Math.PI * 2)
  ctx.lineWidth = F(6)
  ctx.strokeStyle = '#F6C860'
  ctx.stroke()
  ctx.restore()

  ctx.textAlign = 'center'
  ctx.font = 'bold ' + F(62) + 'px sans-serif'
  ctx.fillStyle = '#5B4636'
  ctx.fillText(A.GAME_NAME, cx, L.nameY)
  ctx.font = Math.max(18, F(26)) + 'px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('一口一口，吃成最大的那颗', cx, L.subY)

  // 四条玩法速览：标签色对应四种玩法，文案只讲规则本身，不写奖励/广告
  for (let i = 0; i < LOAD_TIPS.length; i++) {
    const tip = LOAD_TIPS[i]
    const by = L.tipY + i * L.tipStep
    ctx.fillStyle = 'rgba(255,255,255,0.74)'
    roundRect(65, by, 620, L.tipH, 18)
    ctx.fill()
    ctx.fillStyle = LOAD_TIP_COLORS[i % LOAD_TIP_COLORS.length]
    roundRect(84, by + F(14), F(110), L.tipH - F(28), 12)
    ctx.fill()
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'center'
    ctx.font = 'bold ' + Math.max(17, F(24)) + 'px sans-serif'
    ctx.fillStyle = '#FFFFFF'
    ctx.fillText(tip.tag, 84 + F(55), by + L.tipH / 2)
    ctx.textAlign = 'left'
    ctx.font = Math.max(18, F(23)) + 'px sans-serif'
    ctx.fillStyle = '#5B4636'
    ctx.fillText(tip.text, 84 + F(126), by + L.tipH / 2)
    ctx.textBaseline = 'alphabetic'
  }

  // 进度条：两条真实进入条件取小，满了才变绿
  ctx.fillStyle = 'rgba(120,80,40,0.14)'
  roundRect(L.barX, L.barY, L.barW, L.barH, L.barH / 2)
  ctx.fill()
  const fillW = Math.max(L.barH, Math.round(L.barW * p))
  ctx.fillStyle = ready ? '#16A34A' : '#F59E0B'
  roundRect(L.barX, L.barY, fillW, L.barH, L.barH / 2)
  ctx.fill()

  ctx.textAlign = 'center'
  ctx.font = Math.max(18, F(22)) + 'px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText(ready ? '准备就绪 · 点击任意处开始' : '正在准备水果 · ' + Math.round(p * 100) + '%', cx, L.hintY)
  renderToast()
  syncClubButton()
}

/**
 * 新手教学提示条：叠在对局上，不挡操作。
 *
 * **位置按模式分别计算**：经典/无尽/每日贴着死亡线下沿（场地顶部，靠近正在发生的事）；
 * 跑跳吃贴屏幕顶部（HUD 下方，跑道在中间，压住顶部不挡人和障碍）；方块模式贴棋盘
 * 顶部内侧（开局那两行是空的，而消行发生在底部，挡上面损失最小）。
 * 之所以不能统一：原来只有经典模式有教学，写死了 `deathLineOf() + 26`，
 * 方块模式根本没有死亡线，直接套用会把提示条画到棋盘外面去。
 *
 * 「跳过」按钮走 ui.tutorialSkip，点任意别处照常操作 —— 教学不该拦着玩家玩。
 * 带 cta 的步骤（跑跳吃「去调整键位」）额外画一颗按钮，点它直接进键位编辑。
 */
function renderTutorial () {
  const step = state.tutorial
  if (step <= 0) return
  const steps = tutorialSteps()
  const conf = steps[step - 1]
  if (!conf) return

  const bw = 620
  const bx = (DESIGN_WIDTH - bw) / 2
  const by = tutorialBarTop()
  // 跳过按钮的热区在这里现算（位置是运行时值），tap() 读同一个矩形 ——
  // 别在两处各写一份公式，否则「看到的位置」和「点得中的位置」会分家。
  ui.tutorialSkip = { x: bx + bw - 126, y: by, w: 126, h: 52 }

  ctx.save()
  // 提示条本身
  ctx.globalAlpha = 0.96
  ctx.fillStyle = '#1F2937'
  roundRect(bx, by, bw, 96, 16)
  ctx.fill()
  ctx.globalAlpha = 1

  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#FDE68A'
  ctx.font = 'bold 22px sans-serif'
  ctx.fillText('新手教学 ' + step + '/' + steps.length, bx + bw / 2, by + 24)
  ctx.fillStyle = '#FFFFFF'
  ctx.font = '26px sans-serif'
  ctx.fillText(conf.text, bx + bw / 2, by + 58)

  // 跳过
  ctx.fillStyle = 'rgba(255,255,255,0.85)'
  ctx.font = '22px sans-serif'
  ctx.textAlign = 'right'
  ctx.fillText('跳过 ›', bx + bw - 16, by + 24)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  ctx.restore()

  // 可选行动按钮：跑跳吃的「去调整键位」。
  // 只讲「暂停里有调整键位」等于让玩家自己找三层菜单，直接把入口摆出来才有用。
  ui.tutorialCta = null
  if (conf.cta) {
    const cw = 260
    const ch = 56
    const cx = (DESIGN_WIDTH - cw) / 2
    const cy2 = by + 96 + 12
    ui.tutorialCta = { x: cx, y: cy2, w: cw, h: ch }
    ctx.save()
    ctx.fillStyle = '#0EA5E9'
    roundRect(cx, cy2, cw, ch, 14)
    ctx.fill()
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold 26px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(conf.cta, cx + cw / 2, cy2 + ch / 2)
    ctx.textBaseline = 'alphabetic'
    ctx.restore()
  }

  // 指向高亮：把视线引到本步对应的 UI（目标条 / 道具条 / 暂停键 / 摇杆）。
  // 只是描个呼吸边框，不拦截点击；运行时 rect 由各步的 hl() 现算。
  const hl = conf.hl && conf.hl()
  if (hl) {
    ctx.save()
    ctx.globalAlpha = 0.45 + 0.5 * (0.5 + 0.5 * Math.sin(A.now() / 200))
    ctx.strokeStyle = '#F59E0B'
    ctx.lineWidth = 4
    roundRect(hl.x - 6, hl.y - 6, hl.w + 12, hl.h + 12, 14)
    ctx.stroke()
    ctx.restore()
  }

  // 第 1 步：向下箭头，指着待投水果（它就在 aimX 正上方）
  if (conf.arrow === 'drop') {
    const ax = state.aimX
    const ay = dropYOf() + 62
    const bob = Math.sin(A.now() / 220) * 8
    ctx.save()
    ctx.fillStyle = '#F59E0B'
    ctx.beginPath()
    ctx.moveTo(ax, ay + 30 + bob)
    ctx.lineTo(ax - 18, ay - 6 + bob)
    ctx.lineTo(ax + 18, ay - 6 + bob)
    ctx.closePath()
    ctx.fill()
    ctx.globalAlpha = 0.5 + 0.5 * Math.sin(A.now() / 220)
    ctx.strokeStyle = '#F59E0B'
    ctx.lineWidth = 5
    ctx.beginPath()
    ctx.moveTo(ax, ay - 18 + bob)
    ctx.lineTo(ax, ay - 60 + bob)
    ctx.stroke()
    ctx.restore()
  }
}

/**
 * 提示条纵坐标：按模式挑一块「不挡正在发生的事」的地方。
 *
 * 三个分支都是**实测想出来的位置**，不是凑数：
 *  · 经典 / 无尽 / 每日：死亡线下方 26px —— 场地顶部，水果从这附近落。
 *  · 跑跳吃：190 —— HUD 实际占到这里（分数 baseline 96、存活 132、祝福 158、
 *    中间还有 104~122 的成长槽）。第一版放 96，截图里直接把分数和成长槽压掉一半，
 *    而 190 往下全是天空，跑道地面在 900 附近，中间隔着大段空白。
 *  · 方块：棋盘内顶部 +8 —— bY 最小 168，再往上只有 HUD 没有空地，
 *    而开局顶部两行是空的、消行发生在底部，所以挡上面最不痛。
 */
function tutorialBarTop () {
  if (state.mode === MODES.EVOLVE) return 190
  if (state.mode === MODES.BLOCK) {
    return (ui.blockBoard ? ui.blockBoard.y : 200) + 8
  }
  return deathLineOf() + 26
}

/**
 * 主页引导提示条：贴底，不挡模式卡片。
 *
 * 主页纵向空间是按「标题+副标题+进度条+四张卡片+两行入口」排满的，
 * 唯一还塞得下一条牌子的地方就是底部 —— 引导总共两步，期间视觉上盖住
 * 「奖励/退出」一行无妨（点击热区照常，tap 里引导先让路）。
 * 第 2 步给「关卡模式」卡片描一个呼吸边框，把视线钉到要点的按钮上。
 * 「跳过」复用 ui.tutorialSkip（同一时刻只会有一条引导，不会打架）。
 */
function renderMenuGuide () {
  const step = state.menuGuide
  if (step <= 0) return
  const conf = MENU_GUIDE_STEPS[step - 1]
  if (!conf) return

  const bw = 620
  const bx = (DESIGN_WIDTH - bw) / 2
  const bh = 88
  // 位置：**贴第一行入口之上**，而不是贴屏幕底。
  //
  // 原来按「贴底」算（logicHeight - 24 - safeBottom - bh），而底部两行入口也是贴底算的
  // （botY2 = logicHeight - 24 - safeBottom - 72）—— 两者必然重叠，实测引导条把
  // 「🎁 奖励中心 / 退出游戏」整行盖住，那两颗按钮在引导期间既看不清也难点。
  // 手机逻辑高 1331+ 时，卡片底与第一行入口之间有 50~300 的空档，正好放得下。
  // 平板（逻辑高 < 1180）那段空档不够，退回贴底：宁可压住入口，也不能压住模式卡片
  // —— 引导期间玩家本来就该点「关卡模式」。
  const aboveCards = ui.menuFriend.y - bh - 12
  const cardBottom = ui.menuEvolve.y + ui.menuEvolve.h
  const by = Math.max(cardBottom + 8,
    Math.min(logicHeight - 24 - safeBottom - bh, aboveCards))
  ui.tutorialSkip = { x: bx + bw - 126, y: by, w: 126, h: bh }

  ctx.save()
  // 提示条本身（和局内教学同一个视觉语言：深色底 + 黄标题 + 白正文）
  ctx.globalAlpha = 0.96
  ctx.fillStyle = '#1F2937'
  roundRect(bx, by, bw, bh, 16)
  ctx.fill()
  ctx.globalAlpha = 1

  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#FDE68A'
  ctx.font = 'bold 22px sans-serif'
  ctx.fillText('新手引导 ' + step + '/' + MENU_GUIDE_STEPS.length, bx + bw / 2, by + 22)
  ctx.fillStyle = '#FFFFFF'
  ctx.font = '26px sans-serif'
  ctx.fillText(conf.text, bx + bw / 2, by + 56)

  ctx.fillStyle = 'rgba(255,255,255,0.85)'
  ctx.font = '22px sans-serif'
  ctx.textAlign = 'right'
  ctx.fillText('跳过 ›', bx + bw - 16, by + 22)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  ctx.restore()

  // 第 2 步：呼吸高亮，钉住「关卡模式」卡片（不拦截点击，只引视线）
  const tgt = conf.point === 'menuLevel' ? ui.menuLevel : null
  if (tgt) {
    ctx.save()
    ctx.globalAlpha = 0.45 + 0.5 * (0.5 + 0.5 * Math.sin(A.now() / 200))
    ctx.strokeStyle = '#F59E0B'
    ctx.lineWidth = 4
    roundRect(tgt.x - 6, tgt.y - 6, tgt.w + 12, tgt.h + 12, 14)
    ctx.stroke()
    ctx.restore()
  }
}

/** 首屏隐私协议：审核要求进入游戏第一屏就要有，不能只藏在设置里 */
function renderPrivacy () {
  const cy = logicHeight / 2
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#FFF8E7'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 56px sans-serif'
  ctx.fillText(A.GAME_NAME, DESIGN_WIDTH / 2, cy - 300)
  drawTitleNailong(DESIGN_WIDTH / 2 - 225, cy - 300, 24)

  ctx.font = 'bold 34px sans-serif'
  ctx.fillStyle = '#B45309'
  ctx.fillText('隐私保护提示', DESIGN_WIDTH / 2, cy - 220)

  ctx.font = '26px sans-serif'
  ctx.fillStyle = '#5B4636'
  const lines = A.PRIVACY_TEXT || []
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], DESIGN_WIDTH / 2, cy - 150 + i * 44)
  }

  // 点了「不同意」之后给一句明确的说明 —— 不能只是「没反应」
  const ny = cy + 108
  if (state.privacyNoHint) {
    ctx.font = 'bold 26px sans-serif'
    ctx.fillStyle = '#B45309'
    ctx.fillText('不同意将无法开始游戏', DESIGN_WIDTH / 2, ny)
    ctx.font = '24px sans-serif'
    ctx.fillStyle = '#9A8572'
    ctx.fillText('想改主意随时点下面「同意并继续」', DESIGN_WIDTH / 2, ny + 38)
  } else {
    ctx.font = '24px sans-serif'
    ctx.fillStyle = '#9A8572'
    ctx.fillText('同意后即可开始游戏，本提示只出现一次', DESIGN_WIDTH / 2, ny)
  }

  drawButton(ui.privacyOk, '同意并继续', '#16A34A', true)
  drawButton(ui.privacyNo, '不同意', '#9CA3AF', true)
}

/** 关于 / 隐私：同样内容，入口放在主菜单，随时可回看 */
function renderAbout () {
  // 排版（含行距 / 字号缩放）在 layout() 里算好，这里只读 —— 详见 layout() 里 ui.about 的注释
  const ab = ui.about
  const F = (px) => Math.round(px * ab.k)
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#FFF8E7'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold ' + F(48) + 'px sans-serif'
  ctx.fillText('关于 / 隐私政策', DESIGN_WIDTH / 2, ab.title)

  ctx.font = F(24) + 'px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText(A.GAME_NAME + '  v' + A.GAME_VERSION, DESIGN_WIDTH / 2, ab.ver)

  // 撤回同意的入口必须摆在明面上（法条要求「撤回的途径」，藏起来不算）
  drawButton(ui.revokePrivacy, '撤回授权', '#6B7280', true)
  drawButton(ui.retutorial, '重看教学', '#0EA5E9', true)
  // 反馈入口：一部分玩家不会在当前局里反馈，而是回到菜单慢慢写，所以这里也要有
  drawButton(ui.aboutFeedback, '意见反馈', '#0EA5E9', true)

  ctx.font = F(26) + 'px sans-serif'
  ctx.fillStyle = '#5B4636'
  const lines = A.PRIVACY_TEXT || []
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], DESIGN_WIDTH / 2, ab.textTop + i * ab.textStep)
  }

  ctx.font = F(26) + 'px sans-serif'
  ctx.fillStyle = '#78716C'
  ctx.fillText('玩法：投下水果，两个相同的合成更大的', DESIGN_WIDTH / 2, ab.play1)
  ctx.fillText('堆过顶部红线就会结束，合成连击有翻倍加分', DESIGN_WIDTH / 2, ab.play2)
  // 狂暴的触发条件必须写在明面上：它是全局最爽的机制，
  // 玩家不知道「怎么触发」就只能靠撞，机制的引导作用就没了。
  // ⚠️ 必须拆两行：一行 35 个字在 750 逻辑宽下会左右都溢出被裁掉。
  ctx.fillStyle = '#B45309'
  ctx.fillText('狂暴模式：' + COMBO_WINDOW.toFixed(1) + ' 秒内连续合成 ' +
    RAGE_NEED + ' 次触发', DESIGN_WIDTH / 2, ab.rage1)
  ctx.fillText('→ 得分 x' + RAGE_SCORE_MUL + '、投放更快、炸弹变多', DESIGN_WIDTH / 2, ab.rage2)
  ctx.font = F(26) + 'px sans-serif'
  ctx.fillStyle = '#78716C'
  ctx.fillText('狂暴期间投放不消耗次数；结束后有 ' + RAGE_COOLDOWN + ' 秒冷却', DESIGN_WIDTH / 2, ab.cool)

  // 进化模式的玩法和键位自定义入口都写在这里：这两个是「不问就不知道」的
  ctx.fillStyle = '#166534'
  ctx.fillText('进化模式：吃小的长大，碰大的即死', DESIGN_WIDTH / 2, ab.evo1)
  ctx.fillText('虚拟键位可在「暂停 → 调整键位」里自由拖动', DESIGN_WIDTH / 2, ab.evo2)

  // 局外成长的产出规则。必须写清楚「一次只能带 1 主动 + 1 被动 + 1 终极」：
  // 这是技能系统的核心平衡（保住「躲避」这个主玩法），不写玩家会以为能全带上。
  // 王耀水晶的来源（奖盘）也要点名，否则玩家不知道「终极技在哪拿」。
  ctx.fillStyle = '#6D28D9'
  ctx.fillText('通关、签到、日常任务、无尽升阶都给抽奖券', DESIGN_WIDTH / 2, ab.evo3)
  // ⚠️ 750 逻辑宽 / 26px 下单行上限约 26 字：原来这条 35 字被左右各裁一截，
  // 拆成两行；顺手把注释里写了却漏在文案外的「+1 终极」补全。
  ctx.fillText('奖盘抽碎片升级技能、王耀水晶换终极技', DESIGN_WIDTH / 2, ab.evo4)
  ctx.fillText('带 1 主动+1 被动+1 终极；新手上线送十连券×1+抽奖券×10', DESIGN_WIDTH / 2, ab.evo5)

  // 「更多好游戏」只在配了互推合作方时出现（ui.partnerBtn 为 null 时不存在）
  if (ui.partnerBtn) drawButton(ui.partnerBtn, '更多好游戏', '#F59E0B', true, 28)

  drawButton(ui.closePanel, '返回', '#6B7280', true)
}

// ---------- 更多好游戏（开发者互推） ----------
/**
 * 跳到第 i 个合作小游戏。
 *
 * 微信对这个能力有两条硬限制（见 adapter.jumpToPartner 注释）：必须由点击触发、
 * 必须经用户二次确认。所以这里只负责「发起」，不假设一定跳成功。
 *
 * 失败分两种，**提示方式必须不同**：
 *   · 用户自己点「取消」→ 不提示。他刚刚明确表达了不想跳，再弹一句等于抗命；
 *   · 其他失败（对方下线 / 未授权 / 老版本）→ 给一句可理解的提示，别让人对着
 *     一颗「点了没反应」的按钮反复点。
 */
function openPartner (i) {
  const ok = A.jumpToPartner(i, (done, err) => {
    if (done) return
    const msg = String((err && (err.errMsg || err.message)) || '')
    if (/cancel/i.test(msg)) return
    toast('对方暂时打不开，稍后再试')
  })
  if (!ok) toast('当前环境不支持跳转')
  return ok
}

/**
 * 按字数硬裁 + 省略号。
 *
 * 卡片右侧固定留给「去玩 ›」，名字再长也不能顶过去 —— 中文没有词边界，
 * 按宽度自动换行在这行只有一行高度的情况下会直接溢出卡片。
 * 30px 字号下可用宽 434（638 - 104 左边距 - 100 给右侧按钮），约 14 字；
 * 取 12 留出省略号和字体差异的余量。
 */
function clipText (s, max) {
  const t = String(s == null ? '' : s)
  return t.length > max ? t.slice(0, max) + '…' : t
}

/** 互推列表页：一屏最多 3 行，每行一颗可点卡片 */
function renderPartners () {
  const cy = logicHeight / 2
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#FFF8E7'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 48px sans-serif'
  ctx.fillText('更多好游戏', DESIGN_WIDTH / 2, cy - 300)

  ctx.font = '24px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('都是同类型的小游戏，开一局试试', DESIGN_WIDTH / 2, cy - 252)

  const list = A.partners()
  if (!list.length) {
    ctx.font = '26px sans-serif'
    ctx.fillStyle = '#B4A99B'
    ctx.fillText('暂时没有推荐', DESIGN_WIDTH / 2, cy)
  }
  for (const r of (ui.partnerRows || [])) {
    const p = list[r.index]
    if (!p) continue
    ctx.fillStyle = '#FFFFFF'
    roundRect(r.x, r.y, r.w, r.h, 22)
    ctx.fill()

    // 左侧方形图标：没有图床，用游戏名首字 + 暖色块，比一个空占位图强
    ctx.fillStyle = '#FDBA74'
    roundRect(r.x + 24, r.y + 26, 60, 60, 18)
    ctx.fill()
    ctx.fillStyle = '#FFFFFF'
    ctx.font = 'bold 30px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(p.name || '?').slice(0, 1), r.x + 54, r.y + 57)
    ctx.textBaseline = 'alphabetic'

    ctx.textAlign = 'left'
    ctx.fillStyle = '#5B4636'
    ctx.font = 'bold 30px sans-serif'
    ctx.fillText(clipText(p.name || '未命名', 12), r.x + 104, r.y + 50)
    if (p.desc) {
      ctx.font = '23px sans-serif'
      ctx.fillStyle = '#9A8572'
      ctx.fillText(clipText(p.desc, 16), r.x + 104, r.y + 84)
    }

    ctx.textAlign = 'right'
    ctx.fillStyle = '#F59E0B'
    ctx.font = 'bold 26px sans-serif'
    ctx.fillText('去玩 ›', r.x + r.w - 28, r.y + r.h / 2 + 9)
  }

  drawButton(ui.partnersBack, '返回', '#6B7280', true)

  // 一句合规说明：微信允许互跳，但「互推」本身是敏感区（运营规范 5.10）。
  // 写清「友情推荐、无利益关系」，是为了和「收钱摆别人的游戏」区分开。
  ctx.textAlign = 'center'
  ctx.font = '21px sans-serif'
  ctx.fillStyle = '#B4A99B'
  ctx.fillText('开发者之间友情推荐，无利益关系', DESIGN_WIDTH / 2, ui.partnersBack.y - 34)
}

// ---------- 意见反馈 ----------
/**
 * 反馈通道选择：**微信官方客服会话**，而不是自建服务器。
 *
 * 独立开发者要收玩家反馈，可选的三条路里（客服会话 / 云开发数据库 / 自建 HTTP），
 * 客服会话是唯一一条「零后端、零域名、零备案、零隐私审批」的：
 *   1. 玩家点一下就进官方会话窗，能发文字和截图；
 *   2. 消息落在 mp 后台「客服」模块 /「客服小助手」小程序，48 小时内可回复；
 *   3. 不碰 openid、不传任何数据，和本游戏「不收集个人信息」的隐私承诺不冲突。
 * 云开发那套等真需要「结构化沉淀 + 按机型筛选」时再加，届时调用点只有下面这俩函数。
 *
 * 另一个按钮「复制诊断信息」是给客服会话补位的：玩家说「卡」「闪退」时，
 * 最有用的就是机型 + 版本 + 渲染倍率，让他自己复制过来，省掉一轮问答。
 */

/** 唤起客服会话。非微信环境（浏览器预览）给兜底提示，不能点了没反应 */
function contactService () {
  const ok = A.openCustomerService('v' + A.GAME_VERSION + '|' + modeLabel())
  if (ok) toast('已打开客服会话，说说你遇到的问题吧')
  else toast('在微信里打开本游戏才能联系客服')
}

/** 本机时间：诊断文本要能看出「玩家是什么时候遇到的」，方便对照版本 */
function diagTime () {
  const d = new Date()
  const p = (v) => (v < 10 ? '0' + v : String(v))
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
         ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}

/**
 * 诊断信息文本。**由玩家手动复制后再发出去**，游戏自己不上传任何东西。
 *
 * 内容刻意只保留「机型 / 版本 / 渲染倍率 / 当前模式 / 进度」这几项：
 * 它们恰好是定位「为什么他卡、为什么他糊」最短的一组信息，
 * 又全都不属于个人信息 —— 昵称、openid 一律不碰。
 */
function buildDiagnostics () {
  const d = A.deviceInfo() || {}
  const wi = A.windowInfo() || {}
  const inv = state.inv || {}
  const n = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v) : 0)
  const L = []
  L.push('【' + A.GAME_NAME + ' 反馈】v' + A.GAME_VERSION)
  L.push('设备 ' + (d.model || '未知') + ' / ' + (d.system || '未知'))
  L.push('微信 ' + (d.wxVersion || '-') + ' · 基础库 ' + (d.sdk || '-'))
  L.push('屏幕 ' + canvas.width + 'x' + canvas.height +
         ' @' + (wi.pixelRatio || 1) + ' · 倍率 ' + scale.toFixed(2))
  L.push('模式 ' + modeLabel() + ' · 本局 ' + n(state.score) + ' 分 · 最高 ' + n(A.getBest()))
  L.push('进度 通关 ' + n(A.getLevelProgress()) + '/' + LEVELS.length +
         ' · 券 ' + n(inv.ticket) + ' · 十连券 ' + n(inv.tickets10) +
         ' · 水晶 ' + n(inv.crystal) + ' · 碎片 ' + n(inv.shard))
  // 场景值能看出「是自然进入还是别人分享的卡片点进来的」；
  // 内存告警次数能看出是不是内存瓶颈机型；上次崩溃是白屏类问题唯一的现场。
  // 三项都不含任何个人信息，复制出去不会破坏「不收集个人信息」的承诺。
  L.push('场景值 ' + A.launchScene() + ' · 内存告警 ' + memoryWarned + ' 次')
  // 好友排行榜能不能看到自己，全看这行：托管数据没写进微信，
  // 自己在别人的榜上就不存在。玩家反馈「排行榜没有我」时先看这里。
  L.push('云端成绩 ' + A.cloudUploadState())
  // 推荐的「按钮没反应」分三种：基础库太低 / 预载失败 / 组件自己报错。
  // 这一行能直接分开，省得来回问玩家「你点什么了」。
  L.push('推荐组件 ' + A.recommendState())
  L.push('游戏圈推荐 ' + A.gameCenterState())
  if (lastError) L.push('上次崩溃 ' + lastError)
  L.push('时间 ' + diagTime())
  L.push('—— 问题描述：')
  return L.join('\n')
}

function copyDiagnostics () {
  const ok = A.copyText(buildDiagnostics())
  toast(ok ? '诊断信息已复制，粘贴给客服即可' : '复制失败，可以截图发给客服')
}

/** 反馈页：两个动作 + 一句隐私说明，别让玩家在反馈前还要做选择题 */
function renderFeedback () {
  const cy = logicHeight / 2
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#FFF8E7'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 48px sans-serif'
  ctx.fillText('意见反馈', DESIGN_WIDTH / 2, cy - 250)

  ctx.font = '26px sans-serif'
  ctx.fillStyle = '#78716C'
  ctx.fillText('卡关、闪退、手感不对，或者想要新玩法，都可以说', DESIGN_WIDTH / 2, cy - 190)
  ctx.fillStyle = '#B45309'
  ctx.fillText('点「在线客服」直接对话，48 小时内会回复', DESIGN_WIDTH / 2, cy - 150)

  drawButton(ui.fbService, '在线客服', '#0EA5E9', true)
  drawButton(ui.fbCopy, '复制诊断信息', '#8B5CF6', true)
  drawButton(ui.fbBack, '返回', '#6B7280', true)

  ctx.font = '22px sans-serif'
  ctx.fillStyle = '#9A8572'
  ctx.fillText('诊断信息只含机型、版本与游戏进度，不含个人信息', DESIGN_WIDTH / 2, cy + 300)
}

/**
 * 好友排行榜
 * 好友成绩属于微信托管数据，主域读不到，只能让开放数据域（独立 JS 环境）
 * 用 wx.getFriendCloudStorage 画到 sharedCanvas 上，主域再把它贴过来。
 * 浏览器环境没有开放数据域，提示改为「需在微信中查看」。
 */
/** 好友榜白框里的兜底说明：宁可说「没能启动」，也不要给玩家一张纯白框 */
function drawFriendsNote (title, sub) {
  const box = ui.friendBox
  ctx.textAlign = 'center'
  ctx.fillStyle = '#B45309'
  ctx.font = 'bold 30px sans-serif'
  ctx.fillText(title, box.x + box.w / 2, box.y + box.h / 2 - 12)
  ctx.fillStyle = '#B4A99B'
  ctx.font = '24px sans-serif'
  ctx.fillText(sub, box.x + box.w / 2, box.y + box.h / 2 + 34)
}

function renderFriends () {
  const cy = logicHeight / 2
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = '#FFF8E7'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'
  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 48px sans-serif'
  ctx.fillText('好友排行榜', DESIGN_WIDTH / 2, cy - 300)

  const box = ui.friendBox
  if (state.odc && state.odcShown) {
    ctx.fillStyle = '#FFFFFF'
    roundRect(box.x, box.y, box.w, box.h, 24)
    ctx.fill()
    const cv = state.odc.canvas
    // canvas 缺失：部分基础库的 getOpenDataContext() 没有 canvas 属性，
    // drawImage(undefined) 抛异常后被 catch 吞掉 —— 玩家看到的是一张**纯白空框**，
    // 没有任何信息量，只会得出「排行榜坏了」。必须把原因写出来。
    if (!cv) {
      drawFriendsNote('排行榜画布不可用', '请更新微信后重新打开游戏')
    } else {
      try {
        // 开放数据域是异步绘制的，持续贴即可，偶发失败不影响主流程
        ctx.drawImage(cv, box.x, box.y, box.w, box.h)
      } catch (e) {}
      // 尺寸一直为 0：开放数据域收到了 show 却没跑起来（顶层初始化抛错 / 目录没打进包）。
      // 给 1.6s 缓冲，正常机器上画布早就有尺寸了，不会误报。
      const waited = Date.now() - (state.odcT || 0)
      if (typeof cv.width === 'number' && cv.width < 100 && waited > 1600) {
        drawFriendsNote('排行榜没能启动', '请更新微信后重试')
      } else if (waited > 2400) {
        // 画布有尺寸、也没有异常，但**里面什么都没有**：真机上出现过这种
        // 「白框 + 一条分隔线」的状态（开放数据域的文本没落上去 / 贴图拿到了空帧）。
        // 缩到 48×36 采样几像素就能判出来；判不出来（null）就什么都不做，
        // 绝不能因为探测失败反而盖掉一张正常的榜单。
        if (state.odcInk === null && (!state.odcInkT || Date.now() - state.odcInkT > 800)) {
          state.odcInkT = Date.now()
          const probe = A.canvasHasInk(cv)
          // 探不出来（null，iOS 上读不了共享画布像素）就**当有内容并停止探测**：
          // 既不能拿着一堆 null 每 800ms 反复做一次 GPU 回读，也不能把正常榜单判成坏。
          state.odcInk = probe === null ? true : probe
        }
        if (state.odcInk === false) {
          // 先**自动重来一次**：真机上的空帧多半是贴图还没准备好，重画一次就好，
          // 不该让玩家先看到「没显示出来」。自动只做一次，之后交给玩家点，
          // 否则每 2.4 秒闪一次提示，比空白还吓人。
          if (!state.odcRetry) {
            state.odcRetry = true
            retryFriends(true)
          } else {
            drawFriendsNote('排行榜还没显示出来', '点一下这里重新读取')
          }
        }
      }
    }
  } else {
    ctx.fillStyle = '#9A8572'
    ctx.font = '28px sans-serif'
    ctx.fillText('好友排行榜需要在微信里查看', DESIGN_WIDTH / 2, cy - 40)
    ctx.font = '24px sans-serif'
    ctx.fillStyle = '#B4A99B'
    ctx.fillText('电脑上试玩只能看到本机榜', DESIGN_WIDTH / 2, cy + 10)
    ctx.fillText('（结算页会显示本模式 TOP5）', DESIGN_WIDTH / 2, cy + 50)
  }

  // 订阅入口：订阅过（同意或拒绝）就不再给按钮 —— 已经表过态的人不该反复被问。
  const sub = A.subscribeState()
  if (ui.subBtn) {
    if (sub === '') {
      drawButton(ui.subBtn, '开启好友超越提醒', '#F59E0B', true, 30)
    } else {
      ctx.textAlign = 'center'
      ctx.textBaseline = 'alphabetic'
      ctx.fillStyle = sub === 'accept' ? '#16A34A' : '#B4A99B'
      ctx.font = '24px sans-serif'
      ctx.fillText(sub === 'accept' ? '已开启：好友超过你时会收到提醒' : '已关闭好友超越提醒',
        DESIGN_WIDTH / 2, ui.subBtn.y + 46)
    }
  }

  drawButton(ui.closePanel, '返回', '#6B7280', true)
}

/** 结算页共用的「看广告抽奖券翻倍」按钮（死亡页 / 通关页各一个 rect） */
function drawClearAdButton (btn) {
  if (!A.adEnabled('clear') || state.clearAdUsed) return
  drawButton(btn, '看广告 抽奖券 +' + clearAdBonus(), '#B45309', true, 26)
  ctx.textBaseline = 'alphabetic'
  ctx.font = '20px sans-serif'
  ctx.fillStyle = '#FDE68A'
  ctx.textAlign = 'center'
  ctx.fillText('翻倍本局所获抽奖券 · 分数与排行榜不变', DESIGN_WIDTH / 2, btn.y + 106)
}

function renderDead () {
  const cy = logicHeight / 2
  const outOfMoves = state.loseReason === 'moves'
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = 'rgba(0,0,0,0.55)'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)
  ctx.fillStyle = '#FFFFFF'
  ctx.textAlign = 'center'
  ctx.font = 'bold 64px sans-serif'
  const isEvo = state.loseReason === 'evolve'
  const isStage = state.loseReason === 'stage'
  const isBlock = state.loseReason === 'block'
  let title = '水果堆到顶了'
  if (isBlock) {
    title = '方块堆到顶了'
  } else if (isEvo) {
    // 死因要具体到「被谁砸的」：进化模式的挫败感来自误判大小，
    // 说清楚是哪一级，玩家下次才会真的学会判断
    // 滚石也是 STONE_LEVEL，但玩家看的不是枚举值 —— 被侧面碾过来和被头顶砸下来是
    // 两种完全不同的死法，文案必须分清，否则复盘时想不起来该改哪个习惯。
    const killer = state.loseBy === STONE_LEVEL
      ? (state.evoDiedRoll ? '滚石' : '石头')
      : (FRUITS[state.loseBy] ? FRUITS[state.loseBy].name : '大水果')
    title = '被' + killer + '砸中了'
  } else if (outOfMoves) {
    title = '次数用完了'
  } else if (isStage) {
    // 软性失败：不是堆死，是「本阶没在预算内达标」，语气友好，强调已达成的最高阶
    title = '本阶没达标 · 软性失败'
  }
  ctx.fillText(title, DESIGN_WIDTH / 2, cy - 130)
  ctx.font = '36px sans-serif'
  ctx.fillStyle = '#FFE4B5'
  ctx.fillText('本局得分 ' + Math.floor(state.score), DESIGN_WIDTH / 2, cy - 70)

  // 关卡失败要明确「差多少」，否则玩家不知道该往哪努力
  if (state.mode === MODES.LEVEL) {
    const cfg = currentCfg()
    ctx.font = '26px sans-serif'
    ctx.fillStyle = '#FCA5A5'
    ctx.fillText('目标 ' + cfg.goal + ' 分 · 还差 ' + Math.max(0, cfg.goal - Math.floor(state.score)),
                 DESIGN_WIDTH / 2, cy - 24)
  } else if (isStage) {
    ctx.font = '26px sans-serif'
    ctx.fillStyle = '#FDE68A'
    ctx.fillText('最高抵达 第 ' + state.stage + ' 阶（目标 ' + state.stageGoal + ' 分）',
                 DESIGN_WIDTH / 2, cy - 24)
  } else if (isEvo) {
    ctx.font = '26px sans-serif'
    ctx.fillStyle = '#FCA5A5'
    const awakenLine = state.evoMaxAwaken > 0 ? ' · 觉醒 ' + state.evoMaxAwaken + ' 阶' : ''
    const chainLine = state.evoMaxChain >= 3 ? ' · 最高连段 ' + state.evoMaxChain : ''
    const wagerLine = state.evoDiedWager ? ' · 赌命失败'
      : (state.evoWagerUsed > 0 ? ' · 赌命 ' + state.evoWagerUsed + ' 次' : '')
    const evoLine = '长到了 ' + FRUITS[state.evoBest].name + ' · 存活 ' +
                    state.evo.t.toFixed(0) + ' 秒' + awakenLine + chainLine + wagerLine
    // 加了觉醒 / 连段 / 赌命后可能超过 750 逻辑宽 / 26px 的单行上限（约 26 字），
    // 分三档降字号，绝不让它被左右裁掉 —— 结算页是玩家最想看的地方。
    ctx.font = (evoLine.length > 34 ? '19px' : (evoLine.length > 26 ? '23px' : '26px')) + ' sans-serif'
    ctx.fillText(evoLine, DESIGN_WIDTH / 2, cy - 24)
  } else if (isBlock) {
    ctx.font = '26px sans-serif'
    ctx.fillStyle = '#BAE6FD'
    // 叠果次数要说出来：它是这一局玩家真正「主动打出来的」收益，
    // 只报消行数和等级的话，叠得多的局看起来和普通局一样
    const mergeN = state.blockMerges || 0
    ctx.fillText('消掉 ' + state.blockLines + ' 行 · 达到 ' +
                 (state.block ? state.block.level + 1 : 1) + ' 级' +
                 (mergeN > 0 ? ' · 叠果 ' + mergeN + ' 次' : ''),
                 DESIGN_WIDTH / 2, cy - 24)
  } else {
    const canRevive0 = state.reviveUsed < maxRevive()
    const canExtra0 = !canRevive0 && reviveExtraLeft() > 0 && A.adEnabled('reviveExtra')
    ctx.font = '26px sans-serif'
    ctx.fillStyle = '#DDDDDD'
    ctx.fillText(
      canRevive0
        ? (A.adEnabled('revive') ? '看完广告，清掉顶部水果继续这一局' : '清掉顶部水果，继续这一局')
        : (canExtra0 ? '最后一次机会：看完广告再清一次顶部' : '本关复活次数已用完'),
      DESIGN_WIDTH / 2, cy - 24
    )
  }

  // 三条复活路径的可用性：
  //   普通/进化 → 本关自带次数；用尽后每局还能「看广告追加」1 次；
  //   方块模式 → 没有自带次数，只有那 1 次「清掉底部 3 行」。
  // 方块模式以前是「不能复活」，现在用广告给一次机会 —— 依然每局 1 次，
  // 「堆到顶」这个失败条件没有被取消。
  const canNormal = state.mode !== MODES.BLOCK && state.reviveUsed < maxRevive()
  const canBlockAd = isBlock && reviveExtraLeft() > 0 && A.adEnabled('reviveExtra')
  const canExtra = !isBlock && !canNormal && reviveExtraLeft() > 0 && A.adEnabled('reviveExtra')
  const canRevive = canNormal || canExtra || canBlockAd
  // 接了激励视频后入口必须写明「看广告」：官方《应用规范》要求激励内容清晰明确，
  // 不能让玩家点下去才知道要看一段视频。没接广告时保持原来的免费文案。
  const reviveLabel = A.adEnabled('revive') ? '看广告复活' : '复活'
  let reviveText
  if (canBlockAd) reviveText = '看广告 清掉底部 3 行'
  else if (isBlock) reviveText = '这一局不能复活了'
  else if (canExtra) reviveText = '看广告 再复活 1 次'
  else if (!canNormal) reviveText = '复活已用完'
  else if (outOfMoves) reviveText = reviveLabel + ' +' + reviveMovesOf() + ' 次投放'
  else if (isStage) reviveText = reviveLabel + ' · 刷新本阶预算'
  else reviveText = reviveLabel + ' (剩' + (maxRevive() - state.reviveUsed) + ')'
  drawButton(ui.revive, reviveText, canBlockAd ? '#0284C7' : '#16A34A', canRevive)
  drawButton(ui.quit, '结束本局', '#6B7280', true)
  drawClearAdButton(ui.clearAd)
}

/** 通关页 */
function renderClear () {
  const cy = logicHeight / 2
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = 'rgba(0,0,0,0.62)'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  ctx.textAlign = 'center'
  ctx.fillStyle = '#4ADE80'
  ctx.font = 'bold 68px sans-serif'
  ctx.fillText('🎉 通关!', DESIGN_WIDTH / 2, cy - 170)

  ctx.fillStyle = '#FFFFFF'
  ctx.font = 'bold 44px sans-serif'
  ctx.fillText('第 ' + (state.levelIndex + 1) + ' 关 · ' + state.score + ' 分', DESIGN_WIDTH / 2, cy - 124)

  // 星级：给「已通关的关卡」一个重玩理由
  const st = state.lastStars || 0
  ctx.fillStyle = '#FDE68A'
  ctx.font = 'bold 40px sans-serif'
  ctx.fillText('★'.repeat(st) + '☆'.repeat(3 - st), DESIGN_WIDTH / 2, cy - 84)

  ctx.fillStyle = '#FDE68A'
  ctx.font = '26px sans-serif'
  ctx.fillText('目标 ' + currentCfg().goal + ' 分 · 最高连击 x' + comboMulMax() + (state.rageDrops ? ' · 狂暴免投 ' + state.rageDrops + ' 次' : ''), DESIGN_WIDTH / 2, cy - 44)

  if (state.quest) {
    const done = state.quest.cur(state) >= state.quest.goal
    ctx.fillStyle = done ? '#4ADE80' : '#9CA3AF'
    ctx.font = '24px sans-serif'
    ctx.fillText((done ? '✔ 任务达成 +1 ★' : '✘ 任务未完成：') + state.quest.text, DESIGN_WIDTH / 2, cy - 4)
  }

  // justUnlocked 仅在「本次通关让进度首次推进到第 N 关」时设置，
  // 重玩已解锁的旧关不会误报（用 progress === levelIndex+1 判断会在重玩时误触）。
  let ty = cy + 34
  if (state.justUnlocked && state.justUnlocked === state.levelIndex + 1 && state.levelIndex + 1 < LEVELS.length) {
    ctx.fillStyle = '#FDE68A'
    ctx.font = 'bold 28px sans-serif'
    ctx.fillText('🔓 第 ' + (state.levelIndex + 2) + ' 关已解锁！', DESIGN_WIDTH / 2, ty)
    ty += 40
  }

  // 🎁 首通奖励：只在本关**首次通关**时出现。重玩不显示 ——
  // 显示一个永远领不到的礼包，比不显示更打击人。
  if (state.justReward) {
    ctx.fillStyle = '#FBBF24'
    ctx.font = 'bold 28px sans-serif'
    ctx.fillText('🎁 通关奖励：' + state.justReward, DESIGN_WIDTH / 2, ty)
  }

  const last = state.levelIndex + 1 >= LEVELS.length
  drawButton(ui.next, last ? '全部通关!' : '下一关 →', '#16A34A', !last)
  drawButton(ui.replay, '重玩本关', '#F97316', true)
  drawButton(ui.toMenu, '返回菜单', '#6B7280', true)
  drawClearAdButton(ui.clearAdWin)
}

// ---------- 战绩卡（高光时刻分享） ----------

/**
 * 竖版战绩卡：9:16。
 *
 * 为什么单独画一张，而不是直接把当前画面截下来：
 *  · 截屏里有按钮、有半透明遮罩、有「返回菜单」，发出去像张截图，不像作品；
 *  · 朋友圈九宫格缩略图很小，画面上必须有**一个能一眼看清的大数字**；
 *  · 卡是离屏画的，不干扰当前渲染，也不受屏幕分辨率影响（永远是 750×1334）。
 *
 * 卡里**不放二维码**：带参小程序码要服务端 access_token（本游戏没有后端）。
 * 取而代之的是底部一行「微信搜一搜」—— 朋友看到后自己搜，路径短且不会失效。
 */
const CARD_W = 750
const CARD_H = 1334

/** 在任意 context 上画一颗水果。不能复用 drawFruit —— 那个写死了全局 ctx。 */
function paintFruitOn (g, x, y, r, level) {
  drawFruitArt(g, x, y, r, level)
}

function cardRound (g, x, y, w, h, r) {
  g.beginPath()
  g.moveTo(x + r, y)
  g.arcTo(x + w, y, x + w, y + h, r)
  g.arcTo(x + w, y + h, x, y + h, r)
  g.arcTo(x, y + h, x, y, r)
  g.arcTo(x, y, x + w, y, r)
  g.closePath()
}

/** 千分位。分数到四位数时「9800」远不如「9,800」有分量 */
function cardNum (v) {
  const s = String(Math.floor(v || 0))
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * 画一张战绩卡，返回离屏 canvas；环境不支持离屏画布时返回 null（调用方必须降级）。
 * 读的全是当前 state，所以只能在结算页调用。
 */
function buildResultCard () {
  const c = A.createOffscreen(CARD_W, CARD_H)
  if (!c) return null
  let g = null
  try { g = c.getContext('2d') } catch (e) { g = null }
  if (!g) return null

  const sc = Math.floor(state.score)
  const isBest = sc > 0 && sc >= state.best
  const rk = state.entry ? rankOf(state.entry) : 0
  const modeName = state.mode === MODES.LEVEL
    ? '关卡模式 · 第 ' + (state.levelIndex + 1) + ' 关'
    : modeLabel()

  // ---- 背景：米色纵向渐变 + 顶部一条橙色细边 ----
  try {
    const bg = g.createLinearGradient(0, 0, 0, CARD_H)
    bg.addColorStop(0, '#FFFBF5')
    bg.addColorStop(1, '#FFE9CC')
    g.fillStyle = bg
  } catch (e) { g.fillStyle = '#FFF7ED' }
  g.fillRect(0, 0, CARD_W, CARD_H)
  g.fillStyle = '#F97316'
  g.fillRect(0, 0, CARD_W, 10)

  g.textAlign = 'center'
  g.textBaseline = 'alphabetic'

  // ---- 品牌区 ----
  g.fillStyle = '#3F3A34'
  g.font = 'bold 46px sans-serif'
  g.fillText('让我再吃一小口', CARD_W / 2, 96)
  g.fillStyle = '#A8A29E'
  g.font = '24px sans-serif'
  g.fillText('水果合成 · 越吃越上头', CARD_W / 2, 142)
  g.fillStyle = '#FDBA74'
  g.fillRect(CARD_W / 2 - 40, 176, 80, 4)

  // ---- 分数区 ----
  g.fillStyle = '#9A8572'
  g.font = '26px sans-serif'
  g.fillText(isBest ? '本局得分 · 新纪录' : '本局得分', CARD_W / 2, 252)

  g.fillStyle = '#EA580C'
  g.font = 'bold 116px sans-serif'
  g.fillText(cardNum(sc), CARD_W / 2, 388)

  g.fillStyle = '#57534E'
  g.font = '30px sans-serif'
  g.fillText(modeName + (rk ? ' · 本机第 ' + rk + ' 名' : ''), CARD_W / 2, 462)

  // ---- 三格数据 ----
  const bw = 210, bh = 132, gap = 15
  const bx0 = (CARD_W - (bw * 3 + gap * 2)) / 2
  const by = 528
  const cells = [
    { v: cardNum(state.best), l: '最高分' },
    { v: 'x' + comboMulMax(), l: '最高连击' },
    { v: String(state.rageCount || 0), l: '狂暴次数' }
  ]
  for (let i = 0; i < cells.length; i++) {
    const x = bx0 + i * (bw + gap)
    g.fillStyle = 'rgba(255,255,255,0.72)'
    cardRound(g, x, by, bw, bh, 22)
    g.fill()
    g.fillStyle = '#C2410C'
    g.font = 'bold 44px sans-serif'
    g.fillText(cells[i].v, x + bw / 2, by + 66)
    g.fillStyle = '#9A8572'
    g.font = '22px sans-serif'
    g.fillText(cells[i].l, x + bw / 2, by + 106)
  }

  // ---- 水果装饰：一条「从小合到大」的链，暗示玩法 ----
  const chain = [1, 2, 4, 6, 8, 10]
  const radii = [30, 36, 43, 50, 56, 62]
  const totalW = radii.reduce((s, r) => s + r * 2, 0) + (chain.length - 1) * 16
  let fx = (CARD_W - totalW) / 2
  for (let i = 0; i < chain.length; i++) {
    const r = radii[i]
    paintFruitOn(g, fx + r, 860, r, chain[i])
    fx += r * 2 + 16
  }

  // ---- 底部引导 ----
  g.fillStyle = '#C2410C'
  g.font = 'bold 34px sans-serif'
  g.fillText('你能合成出西瓜吗？', CARD_W / 2, 1020)

  g.fillStyle = '#D6C7B6'
  g.fillRect(120, 1128, CARD_W - 240, 2)

  g.fillStyle = '#78716C'
  g.font = '26px sans-serif'
  g.fillText('微信搜一搜《让我再吃一小口》', CARD_W / 2, 1196)
  g.fillStyle = '#A8A29E'
  g.font = '22px sans-serif'
  g.fillText('一局一分钟 · 越吃越上头', CARD_W / 2, 1244)

  return c
}

/**
 * 生成战绩卡 → 调起微信「分享图片」面板（朋友 / 朋友圈 / 收藏 / 下载）。
 *
 * 这条路是**唯一能在 iPhone 上把内容发到朋友圈**的官方能力：
 * 转发面板只能发好友，shareTimeline 是 Android 独占 Beta。
 *
 * 低版本基础库（< 2.14.3 没有 showShareImageMenu）降级成「存到相册」，
 * 玩家再去朋友圈手动发 —— 降级不是失败，只是多两步。
 */
function shareCard () {
  const card = buildResultCard()
  if (!card) { toast('当前环境不支持生成战绩卡'); return }
  A.canvasToTemp(card, (ok, path) => {
    if (!ok) { toast('生成战绩卡失败'); return }
    if (A.shareImageSupported()) {
      const started = A.shareImage(path, (ok2) => {
        if (!ok2) {
          // 面板拉不起来（低版本/被限制）：别让玩家卡住，直接给存图这条路
          A.saveImageAlbum(path, null)
        }
      })
      if (started) return
    }
    A.saveImageAlbum(path, null)
  })
}

function renderResult () {
  const cy = logicHeight / 2
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = 'rgba(0,0,0,0.62)'
  ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)

  const title = state.mode === MODES.DAILY ? '每日挑战战绩'
    : (state.mode === MODES.ENDLESS ? '无尽模式战绩' : '本局战绩')

  const R = ui.result
  ctx.textAlign = 'center'
  ctx.fillStyle = '#FFFFFF'
  ctx.font = 'bold 46px sans-serif'
  ctx.fillText(title, DESIGN_WIDTH / 2, R.title)

  ctx.fillStyle = '#FDE68A'
  ctx.font = 'bold 84px sans-serif'
  ctx.fillText(String(Math.floor(state.score)), DESIGN_WIDTH / 2, R.score)

  const rk = state.entry ? rankOf(state.entry) : 0
  ctx.fillStyle = '#FFFFFF'
  ctx.font = '28px sans-serif'
  ctx.fillText(
    (rk ? '本模式第 ' + rk + ' 名 · ' : '') + '最高连击 x' + comboMulMax() + (state.rageDrops ? ' · 免投 ' + state.rageDrops + ' 次' : '') +
    ' · 狂暴 ' + state.rageCount + ' 次 · 最高分 ' + Math.floor(state.best || 0),
    DESIGN_WIDTH / 2, R.sub
  )

  if (state.quest) {
    const done = state.quest.cur(state) >= state.quest.goal
    ctx.font = 'bold 28px sans-serif'
    ctx.fillStyle = done ? '#4ADE80' : '#9CA3AF'
    ctx.fillText((done ? '✔ 任务达成  +1 ★' : '✘ 未完成：') + state.quest.text, DESIGN_WIDTH / 2, R.quest)
    ctx.fillStyle = '#F59E0B'
    ctx.font = '24px sans-serif'
    ctx.fillText('★ 共 ' + totalStars() + ' 颗' + nextUnlockText(), DESIGN_WIDTH / 2, R.stars)
  }

  const list = state.resultList || []
  ctx.fillStyle = '#FFE4B5'
  ctx.font = 'bold 30px sans-serif'
  ctx.fillText(state.mode === MODES.DAILY ? '今日排行榜 TOP5' : '本模式排行榜 TOP5', DESIGN_WIDTH / 2, R.boardTitle)

  ctx.font = '28px sans-serif'
  for (let i = 0; i < Math.min(5, list.length); i++) {
    const it = list[i]
    const y = R.row0 + i * R.step
    const isMe = state.entry && it === state.entry
    ctx.fillStyle = isMe ? '#FDE68A' : '#E7E5E4'
    ctx.textAlign = 'left'
    ctx.fillText((i + 1) + '. ' + (it.nick || '玩家'), 130, y)
    ctx.textAlign = 'right'
    ctx.fillText(String(it.score), DESIGN_WIDTH - 130, y)
  }
  if (!list.length) {
    ctx.fillStyle = '#9CA3AF'
    ctx.textAlign = 'center'
    ctx.fillText('还没有记录', DESIGN_WIDTH / 2, R.empty)
  }

  ctx.textAlign = 'center'
  drawButton(ui.again, '再来一局', '#F97316', true)
  drawButton(ui.share, '分享给好友', '#1DA851', true)
  // 第二行排三颗时 36px 放不下五颗字，统一降到 28px（204 宽时每个字两侧各剩 32）
  // 判断依据是**布局有没有排出这颗按钮**（ui.rec），不是「当前环境支不支持」——
  // 后者是另一个时刻的状态，两者一旦不同步就会给 drawButton 传 null 直接崩。
  const f2 = ui.rec ? 28 : 36
  drawButton(ui.saveCard, '分享战绩卡', '#3B82F6', true, f2)
  if (ui.rec) drawButton(ui.rec, '推荐游戏', '#EC4899', true, f2)
  drawButton(ui.backMenu, '返回菜单', '#6B7280', true, f2)
}

/**
 * 主动转发一条卡片。
 *
 * 刻意不带任何「分享得奖励」的引导语 —— 诱导分享是审核必拒项，
 * 这里只做「把成绩发出去」这件事本身。
 * 浏览器/开发者工具里拉不起转发面板，降级为提示，不能假装成功。
 */
function shareResult () {
  const title = A.GAME_NAME + ' - 我拿了 ' + Math.floor(state.score) + ' 分，你能超过我吗？'
  const ok = A.shareAppMessage(title)
  toast(ok ? '已打开分享面板' : '在微信里打开本游戏才能分享')
}

/**
 * 推荐类组件失败时该说什么。
 *
 * 三种情形在界面上必须分开，否则永远只有一句「稍后再试」：
 *   · **开发者工具 / PC 微信**：`pageManager` 拉起的是微信内置原生页面，
 *     工具里根本建不出这层容器（官方社区同款问题：终端类型=工具），
 *     说「稍后再试」等于让开发者一直等一个永远不会来的东西；
 *   · **-2 / -8**：版本问题（-8 是小游戏版本与 openlink 不匹配），
 *     重试一万次也不会好，得换版本或者去后台核对 openlink；
 *   · 其余（-6 网络、-7 频繁等）：真的过一会儿再试就行。
 *
 * 文案长度都压在 12 字以内 —— toast 是固定 420 宽的一行，不出框。
 */
function openlinkFailToast (err, name) {
  const n = name || '推荐组件'
  if (A.isDevtools()) return n + '只能在真机用'
  const c = A.openlinkErrCode(err)
  if (c === -2) return '微信版本太低，请升级'
  if (c === -8) return '这个版本用不了' + n
  return n + '打不开，稍后再试'
}

// ---------- 邀请（分享带来源；奖励只认「好友通关第 1 关」） ----------
/**
 * 合规边界写在 src/adapter.js 的邀请段注释里，这里只记结论：
 *
 *   · 分享**不能**承诺「分享即得」——那是 2.5.1 第 4 条的「无互动分享获利」；
 *   · 奖励**不能**是概率收益（十连抽）——第 6 条禁止「以概率事件诱导分享」，
 *     所以发的是确定的一张「十连券」；
 *   · 奖励**必须**绑定好友真的玩了（通关第 1 关），且规则必须在分享前讲清楚。
 *
 * 这三条不是自我加码，是审核口径；代码里每一处都对得上。
 */

/** 读启动参数里的邀请来源；已有记录不覆盖（自己分享出去的卡片不能改写来源） */
function initInvite () {
  if (!state.inv) return
  state.inviteFrom = A.markInvited(A.inviteFromQuery(A.launchQuery(), A.inviteCode())) || A.invitedBy()
  state.inviteClaimed = A.inviteClaimed()
  // 老玩家（先玩了、后来才更新到这个版本）如果已经是「通过邀请进来 + 通关过第 1 关」，
  // 这里补一次标记 —— 否则他的邀请人永远等不到那张券。
  if (state.inviteFrom && state.progress >= 1) A.markInviteDone()
  // 游戏在后台时从卡片再进来走 onShow，不是启动参数；不接这条，「第二次进来」全丢
  A.onShowQuery((q) => {
    const from = A.inviteFromQuery(q, A.inviteCode())
    if (from) state.inviteFrom = A.markInvited(from)
  })
}

/**
 * 结算邀请奖励。进主菜单时跑，默认 60 秒节流。
 *
 * 自动到账而不是「点一下领」：官方禁止的是「分享后立即获利」，这里发奖的触发
 * 条件是好友真的通关、规则在分享前就告知了 —— 多加一道领取反而更像在催分享。
 */
function claimInviteRewards (force) {
  if (!state.inv) return
  const now = A.now()
  if (!force && now - state.inviteCheckedAt < 60000) return
  state.inviteCheckedAt = now
  A.friendInvites(A.inviteCode(), (n) => {
    state.inviteFriends = n
    // 上限 3：官方要求控制分享活动规模（2.5.1 第 8/9 条），也防「拉人头」
    const want = Math.min(A.INVITE_MAX_REWARD, n)
    const add = want - state.inviteClaimed
    if (add <= 0) return
    state.inviteClaimed = A.setInviteClaimed(want)
    state.inv.tickets10 = (state.inv.tickets10 || 0) + add
    A.saveInventory(state.inv)
    AU.play('revive')
    toast('邀请奖励：十连券 +' + add)
  })
}

/**
 * 「邀请好友」按钮：先讲规则，再拉起分享。
 *
 * 为什么必须先弹一次说明：2.5.1 第 5 条要求分享活动「明确告知完整规则」，
 * 包括整体规则、活动步骤、互动利益结果；第 9 条要求规则显著标识。
 * 一句「邀请有礼」就让人转发，正好落在这条上。
 */
function shareInvite () {
  const code = A.inviteCode()
  A.showModal({
    title: '邀请好友',
    confirmText: '去分享',
    content: '规则：好友通过你的分享进入并通关第 1 关，你得 1 张十连券。\n' +
      '最多 3 张，好友通关后下次回主菜单自动到账。\n' +
      '只统计微信好友；分享到群里、对方不是你好友则统计不到。\n' +
      '当前已获得 ' + state.inviteClaimed + '/' + A.INVITE_MAX_REWARD + ' 张。',
    onOk () {
      const ok = A.shareAppMessage('一起吃一口？我在《让我再吃一小口》等你', 'from=' + code)
      toast(ok ? '已打开分享面板' : '在微信里打开本游戏才能分享')
    }
  })
}

/**
 * 拉起官方「推荐」组件（结算页 → 推荐游戏）。
 *
 * 和「分享给好友」的区别：分享是把卡片发给某个人/某个群，要选人；
 * 推荐是「我公开说这游戏不错」，推荐信息会出现在「发现-小程序」、搜索结果里。
 *
 * ⚠️ 刻意**不给任何奖励**。官方原文：「不提倡使用道具奖励刺激用户推荐」，
 * 而且「推荐得奖励」在审核里属于诱导行为。玩家愿意推荐，应该是因为喜欢。
 */
function openRecommend () {
  if (!A.recommendSupported()) {
    toast('当前微信版本不支持，升级微信后可用')
    return
  }
  // 上一次还没关掉时再点，recommendShow 直接返回 false 不做事。
  // 这里故意不提示 —— 玩家只是在连点，弹「打不开」反而像报错。
  A.recommendShow({
    // 组件是原生全屏层，盖在 canvas 上；不挂起 BGM 的话原生层下面还在放歌
    onShow () { AU.suspend() },
    onClose () { AU.resume() },
    onError (err) { AU.resume(); toast(openlinkFailToast(err, '推荐组件')) }
  })
}

/**
 * 拉起「游戏圈推荐」（官方社区里叫「推荐到游戏中心」，主菜单顶部 → 推荐游戏）。
 *
 * 和上面 openRecommend 的区别：那个是「评价与推荐」组件，推荐结果进
 * 「发现-小程序 / 搜索结果」并参与评分；这个是「游戏圈推荐」，推荐结果作为
 * **好友动态**出现在「发现-游戏」、游戏圈的「朋友」tab、
 * 「朋友推荐的游戏」专题卡里 —— 更偏社交分发。
 *
 * 两者是同一个 pageManager 能力，只是 openlink 不同，所以会话逻辑在 adapter 里共用一份。
 *
 * ⚠️ 同样**不给任何奖励**：官方文档的入口示例图里写了「结合奖励激励」，
 * 但审核口径按「诱导推荐」处理时是不认这个例外的（运营规范 2.5.1），不值得用一局游戏
 * 的留存去赌一次驳回。玩家愿意推荐，应该是因为喜欢。
 */
function openGameCenter () {
  if (!A.gameCenterSupported()) {
    // 没配 openlink / 基础库太老 —— 这个入口本不该存在，走到这里说明布局与判定不同步
    toast('当前微信版本不支持，升级微信后可用')
    return
  }
  // 连点：gameCenterShow 返回 false 且不做事，这里故意不提示（玩家只是在连点）
  A.gameCenterShow({
    onShow () { AU.suspend() },
    onClose () { AU.resume() },
    onError (err) { AU.resume(); toast(openlinkFailToast(err, '推荐页')) }
  })
}

function nextUnlockText () {
  const nx = UNLOCKS.find((u) => u.stars > totalStars())
  return nx ? ('  ·  再 ' + (nx.stars - totalStars()) + ' ★ 解锁「' + nx.name + '」') : '  ·  全部解锁'
}

function comboMulMax () {
  return Math.min(COMBO_MAX_MUL, Math.max(1, state.maxCombo))
}

/**
 * 技能页长按弹出的详细说明浮层。
 * 显示：名称/等级、完整描述、当前效果行、下一级效果行、升级消耗。
 * 位置跟随卡片：默认画在卡片上方，若上方空间不足则翻到下方。
 */
function renderSkillTip () {
  if (!state.skillTip) return
  const st = state.skillTip
  const sk = st.isUltra ? SK.ultraById(st.id) : SK.skillById(st.id)
  if (!sk) return

  const margin = 24
  const maxW = DESIGN_WIDTH - margin * 2
  const lineH = 28
  const smallLineH = 24
  const titleH = 38
  const pad = 18

  // 标题 + 描述
  const descLines = wrapText(sk.desc, maxW - pad * 2)
  // 当前效果
  const nowLines = st.effect.lines || []
  // 下一级效果
  const nextLines = st.effect.nextLines || null

  let h = pad + titleH + 10 + descLines.length * lineH + 16
  h += nowLines.length * lineH + (nextLines ? (8 + nextLines.length * lineH) : 0)
  h += pad + (nextLines ? 0 : 10)

  // 宽度按内容自适应，但不小于 280、不超过 maxW
  ctx.font = 'bold 24px sans-serif'
  let tw = ctx.measureText(sk.name + ' Lv.' + st.lv).width
  ctx.font = '17px sans-serif'
  for (const line of descLines) tw = Math.max(tw, ctx.measureText(line).width)
  for (const line of nowLines) tw = Math.max(tw, ctx.measureText(line).width)
  if (nextLines) for (const line of nextLines) tw = Math.max(tw, ctx.measureText(line).width)
  const w = Math.min(maxW, Math.max(280, tw + pad * 2))

  // 水平居中于卡片；若卡片太靠边，则夹到屏幕内
  let x = st.x + st.w / 2 - w / 2
  x = Math.max(margin, Math.min(DESIGN_WIDTH - margin - w, x))
  // 默认画在卡片上方；上方不够高则翻到下方
  let y = st.y - h - 14
  if (y < 90) y = st.y + st.h + 14

  // 背景
  ctx.fillStyle = 'rgba(255,253,245,0.98)'
  roundRect(x, y, w, h, 16)
  ctx.fill()
  ctx.lineWidth = 3
  ctx.strokeStyle = sk.color || '#8B5CF6'
  ctx.stroke()

  // 小三角指向卡片
  const cx = st.x + st.w / 2
  const ty = y < st.y ? y + h : y
  const by = y < st.y ? y + h + 8 : y - 8
  ctx.beginPath()
  ctx.moveTo(cx - 10, ty)
  ctx.lineTo(cx, by)
  ctx.lineTo(cx + 10, ty)
  ctx.closePath()
  ctx.fillStyle = 'rgba(255,253,245,0.98)'
  ctx.fill()
  ctx.stroke()

  // 内容
  ctx.textAlign = 'left'
  ctx.textBaseline = 'alphabetic'
  let ly = y + pad + 24

  ctx.fillStyle = '#5B4636'
  ctx.font = 'bold 24px sans-serif'
  ctx.fillText(sk.name + '  Lv.' + st.lv, x + pad, ly)
  ly += 10

  ctx.fillStyle = '#7A6A5C'
  ctx.font = '17px sans-serif'
  for (const line of descLines) {
    ly += lineH
    ctx.fillText(line, x + pad, ly)
  }
  ly += 16

  // 当前效果
  ctx.fillStyle = '#16A34A'
  ctx.font = 'bold 17px sans-serif'
  ctx.fillText('当前效果', x + pad, ly)
  ly += 6
  ctx.fillStyle = '#5B4636'
  ctx.font = '17px sans-serif'
  for (const line of nowLines) {
    ly += lineH
    ctx.fillText(line, x + pad, ly)
  }

  // 下一级效果
  if (nextLines) {
    ly += 8
    ctx.fillStyle = '#D97706'
    ctx.font = 'bold 17px sans-serif'
    ctx.fillText('下一级', x + pad, ly)
    ly += 6
    ctx.fillStyle = '#5B4636'
    ctx.font = '17px sans-serif'
    for (const line of nextLines) {
      ly += lineH
      ctx.fillText(line, x + pad, ly)
    }
  }

  // 升级消耗
  const inv = state.inv
  const cost = st.isUltra ? SK.ultraUpgradeCostOf(st.lv) : SK.upgradeCostOf(st.lv)
  if (cost > 0) {
    ly += 14
    const have = st.isUltra ? (inv.ushard || 0) : (inv.shard || 0)
    const icon = st.isUltra ? '🔮' : '🧩'
    const enough = have >= cost
    ctx.fillStyle = enough ? '#0891B2' : '#DC2626'
    ctx.font = 'bold 17px sans-serif'
    ctx.fillText('升级消耗：' + icon + ' ' + cost + '（拥有 ' + have + '）', x + pad, ly)
  } else {
    ly += 14
    ctx.fillStyle = '#16A34A'
    ctx.font = 'bold 17px sans-serif'
    ctx.fillText('已满级', x + pad, ly)
  }
}

function renderToast () {
  if (state.toastLife <= 0) return
  ctx.globalAlpha = Math.min(1, state.toastLife)
  ctx.fillStyle = 'rgba(0,0,0,0.75)'
  const w = 420
  roundRect(DESIGN_WIDTH / 2 - w / 2, 200, w, 70, 16)
  ctx.fill()
  ctx.fillStyle = '#FFFFFF'
  ctx.font = '30px sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(state.toast, DESIGN_WIDTH / 2, 235)
  ctx.globalAlpha = 1
  ctx.textBaseline = 'alphabetic'
}

function render () {
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.scale(scale, scale)
  if (state.shake > 0) {
    const s = state.shake * 20
    ctx.translate((Math.random() - 0.5) * s, (Math.random() - 0.5) * s)
  }

  // 启动三屏（忠告 / 加载 / 隐私）也要走同步：忠告页放横条，另外两屏必须把它收掉。
  // 只往忠告页加 show、不给这几页加 hide 的话，点「我已知晓」之后那条横条会
  // **一直跟着加载页和主菜单**（原生视图不跟 canvas 走），变成「开局就挂一条广告」。
  if (state.phase === 'health') { renderHealth(); syncCustomAd(); return }
  if (state.phase === 'loading') { renderLoading(); syncCustomAd(); return }
  if (state.phase === 'privacy') { renderPrivacy(); syncCustomAd(); return }
  if (state.phase === 'levels') { renderLevels(); renderToast(); syncCustomAd(); return }
  if (state.phase === 'levelrewards') { renderLevelRewards(); renderToast(); syncCustomAd(); return }
  if (state.phase === 'about') { renderAbout(); renderToast(); syncCustomAd(); return }
  if (state.phase === 'feedback') { renderFeedback(); renderToast(); syncCustomAd(); return }
  if (state.phase === 'partners') { renderPartners(); renderToast(); syncCustomAd(); return }
  if (state.phase === 'friends') { renderFriends(); renderToast(); syncCustomAd(); return }
  if (state.phase === 'rewards') { renderRewards(); renderSkillTip(); syncCustomAd(); return }
  if (state.phase === 'menu') {
    renderMenu()
    // 礼包弹窗开着时不画引导条：弹窗是模态的、盖住下半屏，画了也是被压一半，
    // 反而像是 UI 出错。计时也同步冻结（见 update），关掉弹窗后接着讲。
    if (state.menuGuide > 0 && !state.newbiePop) renderMenuGuide()
    renderNewbiePop()
    // 引导层压在最上层（含礼包弹窗之上）：它是模态的，画在下面会被遮住一半，
    // 看着像 UI 出错。两者正常不会同时出现（见 maybeAskAddToMyMiniProgram 的守卫）。
    if (state.addTip) renderAddTip()
    renderToast()
    // 主菜单不放横条（底部整排都是按钮），但**必须显式收**：从忠告页 / 面板
    // 回菜单时如果没人收，原生层会停在屏幕上压住「开始游戏」。
    syncCustomAd()
    return
  }

  if (state.mode === MODES.BLOCK && state.block) {
    renderBlock()
    // 方块模式的教学条画在棋盘内顶部（见 tutorialBarTop），必须压在棋盘之上
    if (state.tutorial > 0) renderTutorial()
  } else if (state.mode === MODES.EVOLVE && state.evo) {
    renderEvolve()
    // 跑跳吃的教学条贴屏幕顶部，要在 HUD 之后画才盖得住底下的东西
    if (state.tutorial > 0) renderTutorial()
  } else {
    renderScene()
    if (state.phase === 'playing') renderItemBar()
    if (state.tutorial > 0) renderTutorial()
  }

  if (state.flash > 0) {
    ctx.fillStyle = 'rgba(255,255,255,' + (state.flash * 0.6).toFixed(3) + ')'
    ctx.fillRect(0, 0, DESIGN_WIDTH, logicHeight)
  }

  // 'ad'（播激励视频中）沿用暂停面板。广告是全屏原生视图，正常情况下玩家看不到这一层；
  // 万一广告回调没来（异常中断），玩家至少落在一个有按钮、看得清的界面，而不是卡在黑屏里。
  if (state.phase === 'pause' || state.phase === 'ad') renderPause()
  else if (state.phase === 'keyedit') renderKeyEdit()
  else if (state.phase === 'dead') renderDead()
  else if (state.phase === 'clear') renderClear()
  else if (state.phase === 'result') renderResult()

  // 对局 / 暂停 / 结算这一路都走这里：暂停页要放横条，其余（对局、死亡、通关、
  // 键位、激励视频中）一律收。收的动作必须也挂在这条路径上 —— 否则
  // 「暂停时放了广告 → 点继续 → 横条留在对局画面上」，因为对局渲染再没有第二处 hide 它。
  syncCustomAd()
  renderToast()
  syncClubButton()
}

// ---------- 游戏圈（官方社区） ----------
/**
 * 游戏圈按钮是**原生视图**，画在 canvas 之上，所以只能靠 show/hide 控制，
 * 没法参与 canvas 的绘制顺序 —— 也就意味着它会挡住底下的东西。
 *
 * 只在主菜单显示：局内会压住跑道和水果，各种面板会压住按钮。
 * 每帧同步而不是在切界面时手动开关：phase 的切换点散落在十几个函数里，
 * 集中在一处同步就不会漏（漏了就是「这个界面多出一个方块」）。
 */
let clubBtn = null
let clubShown = null
function syncClubButton () {
  if (!clubBtn) return false
  const want = state.phase === 'menu'
  if (want === clubShown) return false
  clubShown = want
  if (want) clubBtn.show()
  else clubBtn.hide()
  return true
}

/** 供单测注入桩：Node 下没有 wx，createGameClubButton 恒返回 null */
function attachClubButton (b) { clubBtn = b; clubShown = null; return !!b }

// 切后台自动暂停（否则回来时水果已经堆死）；回前台重置时钟。
// 音频也要跟着挂起：后台还在放 BGM 是最招人烦的一类 bug，
// 而且 iOS 会直接把 AudioContext 停掉，不管的话回前台音乐会卡住不再响。
A.bindLifecycle({
  hide () { pauseGame(); AU.suspend() },
  show () { lastTime = A.now(); AU.resume() }
})

// 旋屏 / 分屏 / 折叠屏：画布尺寸变了，scale、ground、布局全要重算，
// 否则场地和道具条会错位（虚拟按键尤其明显，因为坐标是算出来存进 ui 的）
A.bindResize(() => {
  // 用**当前档位**重建，而不是恒用满档：已经因为掉帧降过档的机型，
  // 一次旋屏/折叠屏展开又回到满分辨率，会立刻再掉一次帧，白降。
  A.setupCanvas(canvas, currentDprCap())
  measure()
  world.setBounds(WALL_PAD, DESIGN_WIDTH - WALL_PAD, ground)
})

// 体力：启动时按离开的时长把该回的体力补回来，并落盘。
// 之后在开一局 / 看广告补体力时再同步，主菜单每帧只推进内存不写存储。
syncEnergy()

// 音频：读存档（音效/音乐开关）+ 尝试建 AudioContext。
// 真正的解锁在第一次触摸里（见 touchDown）—— 不在用户手势里 resume 的话 iOS 会全程静音。
// startBgm 在这里只是「登记我要放音乐」，真正响起要等 unlock 之后。
AU.init()
AU.startBgm()

// 打开右上角转发入口（只提供能力，不做「分享得奖励」——那是审核必拒项）
A.enableShare(A.GAME_NAME + ' - 你能合成出西瓜吗？')

// 推荐组件预载：组件本身要拉远端配置，不预载的话玩家在结算页点「推荐游戏」
// 会先愣一下（甚至以为没点上）。失败/不支持都不影响任何主流程。
A.recommendLoad()

// 游戏圈推荐预载：主菜单那颗「推荐游戏」同理，先 load 好再点才不会卡一下。
// 没配 openlink 时 gameCenterLoad 内部直接判不可用并回调 false，不会碰 wx 接口。
A.gameCenterLoad()

// 邀请来源：必须在 toMenu() 之前读 —— toMenu 里要结算邀请奖励，
// 而结算依赖 state.inviteClaimed（从落盘读出来）。
initInvite()

// 屏幕常亮：一局能打十几分钟，中途锁屏等于白打（游戏类小游戏的常规设置）
A.keepScreenOn(true)

// 崩溃兜底：不联网、不上报，只把最后一条错误留在本机，
// 玩家下次点「复制诊断信息」就能带出来（见 buildDiagnostics）。
// 没有这一步，白屏的玩家只会卸载，而开发者永远拿不到现场。
A.bindError((msg, kind) => {
  lastError = (kind === 'rejection' ? '[Promise] ' : '') + String(msg).slice(0, 300)
  A.saveLastError(lastError)
})

// 内存告警：低端安卓跑久了会触发，不做处理就是闪退。
// 精灵缓存是本项目最大的一块常驻内存，收到告警直接整体清空重建。
A.bindMemoryWarning(() => {
  clearFruitSprites()
  memoryWarned++
})

// 游戏圈：官方社区入口，只在主菜单露面（局内会挡住跑道）
clubBtn = A.createGameClubButton({ x: 56, y: topBarYOf(capsule), size: 76, icon: 'green', type: 'dark' })
syncClubButton()

requestAnimationFrame(loop)

// 测试出口
if (typeof module !== 'undefined' && typeof wx === 'undefined') {
  module.exports = {
    state, world, ui, layout, measure,
    drop, tap, die, finish, restart, checkDeath, requestRevive, doRevive, update,
    // render / renderEvolve 导出只为无头冒烟测试：渲染路径最容易出「变量在声明前被引用」
    // 这类只在真正画一帧时才炸的错误，单测不渲染就永远发现不了。
    render, renderEvolve, renderEvolveHud, renderOverdriveBanner, renderEvolvePad,
    renderSkyBanner, renderChainFx, renderEvoRollWarn, EVO_WAGER_R, SKY_TINT, SKY_TEXT,
    renderClear, renderMenu, renderDead, renderResult, renderLoading,
    // refreshEvoInput / clearEvoPointers 导出：输入层的多点与「暂停清空」都要能被单测直接验
    updateEvolve, isEvolvePlaying, hitCircle, touchDown, touchMove, touchUp,
    refreshEvoInput, clearEvoPointers,
    // 精灵倍率：单测要验「素材不会被放大」这条，否则糊了也发现不了
    syncSpriteScale, fruitSprite, clearFruitSprites, drawTitleNailong,
    // 特效：导出只为让单测能直接验「每款特效生成的东西真的不同」
    // —— 这是最容易静默退化的地方（少写一个分支 → 两款特效看起来一模一样）
    spawnMergeFx, spawnDevourFx, spawnDevourBurst, spawnEvolveBurst, spawnDeathShatter,
    fruitIndexOf, fruitColorOf, STONE_FX_COLOR,
    // 文字锐化：单测要验「字号/坐标确实吸附到物理整数像素」，否则真机发糊无法回归
    snapPx, snapFontPx,
    spriteState: () => ({ ss: spriteSS, pixels: spritePixels, count: Object.keys(fruitSprites).length }),
    onMerge, onBomb, comboMul, bumpCombo, useItem, perks, maxRevive, settleQuest,
    rageMul, totalMul, startRage,
    difficultyOf, nextFruit, cfgFor, nextUnlockText, checkClear, startMode, toMenu, todayBest,
    deathLineOf, reviveClearYOf,
    modeBoard, pushDaily, dateKey, seedOfDate,
    pauseGame, resumeGame, quitGame, confirmQuit, settleCurrent,
    // 键位自定义：getEvoKeysState 是函数而不是值 —— evoKeys 是 let，导出快照会失真
    enterKeyEdit, exitKeyEdit, resetEvoKeys, scaleEvoKeys, moveEvoKey, evoKeyAt, evoBtn,
    getEvoKeysState, reloadEvoKeys, normalizeEvoKeys, commitEvoKeys, applyEvoKeys, clampEvoButtons,
    EVO_KEY_ORDER, EVO_ACTIVE_KEYS, EVO_KEY_R, EVO_KEY_SCALE_MIN, EVO_KEY_SCALE_MAX, EVO_KEY_SCALE_STEP,
    EVO_KEY_DEFAULT_DY, EVO_KEY_DEFAULT_X, EVO_KEY_TOP, EVO_KEY_PAD,
    // 虚拟轮盘：单测要验「按下即定向 / 死区防抖 / 抖不断 / 不压 ultra 键」
    stickHit, stickDx, stickDir, clampEvoStick,
    STICK_R, STICK_KNOB, STICK_DEAD, STICK_GRAB, STICK_DEFAULT_X, STICK_DEFAULT_DY,
    // 横向跑道观感：镜头 / 扬尘 / 视差
    hash01, updateEvoCamera, spawnEvoDust, updateEvoRunDust, drawEvoLayer, drawEvoTrack,
    EVO_TRACK_H, EVO_LOOKAHEAD, EVO_LOOKAHEAD_MAX, EVO_CAM_LERP, EVO_DUST_MAX,
    EVO_FALL_DUST_VY, EVO_BACK_LAYERS, EVO_FORE_LAYER, EVOLVE_VIEW_SPREAD, EVOLVE_BAND_H,
    EVOLVE_SKY_TOP, evoSkyTopOf: () => evoSkyTop,
    openPanel, closePanel, agreePrivacy, refusePrivacy, revokePrivacy, acceptHealth, HEALTH_TEXT, openFriends, closeFriends, doSubscribe, modeLabel,
    // 启动加载页：单测要验「合规首屏没被盖、预热确实做了、进度不造假、点击不穿透」
    startLoading, tickLoading, loadProgress, loadReady, finishBoot,
    LOAD_TIPS, LOAD_TASKS, LOAD_MIN_SEC, LOAD_AUTO_SEC, LOAD_STEP_PER_FRAME,
    // pushBoard：单测要验「上报的是历史最高分而不是本局分数」
    pushBoard,
    // 意见反馈：客服会话 + 诊断信息（导出只为单测能验「点了有反应、文本不含个人信息」）
    renderFeedback, renderAbout, contactService, copyDiagnostics, buildDiagnostics, diagTime,
    shareResult, syncClubButton, attachClubButton, topBarYOf, setCapsule, doEvoRevive,
    // 战绩卡：单测要验「卡上画了什么」与「点按钮真的会生成卡」
    shareCard, buildResultCard, CARD_W, CARD_H,
    // 添加到我的小程序：单测要验「时机对不对」「只提示一次」「查不到就不弹」
    maybeAskAddToMyMiniProgram, addTipLayout, renderAddTip, ADD_TIP_MIN_PLAYS,
    // 开发者互推：单测要验「空配置不出入口」「配了才画」「点了真跳」
    openPartner, renderPartners, PARTNER_ROWS: () => ui.partnerRows,
    // 推荐组件：单测要验「按钮点下去真的调了 show」「不支持时不出死按钮」
    openRecommend,
    openlinkFailToast,
    // 方块模式：逻辑层单独导出，单测要验旋转/消行/顶死这些只看截图发现不了的规则
    BL, blockAct, blockKeyAt, isBlockPlaying, updateBlock, renderBlock, blockBite,
    applyBlockMergeFx, blockGhostMergeCount,
    // applyBlockLock：暴食的触发/断连击都在这里，只能从这个入口验
    applyBlockLock,
    BLOCK_RAGE_NEED, BLOCK_RAGE_TIME, BLOCK_RAGE_RATE, BLOCK_RAGE_MUL,
    openGameCenter,
    // 邀请：导出只为单测能验「码怎么来 / 来源怎么判 / 发几张 / 会不会重复发」
    initInvite, claimInviteRewards, shareInvite,
    setSafeBottom,
    setSafeTop, dropYOf, HUD_BOTTOM,
    // 逻辑高/安全区是随屏幕算出来的 let，导出快照会失真，只能给取值函数
    logicHeightOf: () => logicHeight, safeTopOf: () => safeTop, safeBottomOf: () => safeBottom,
    TOP_BAR_DEFAULT, TOP_BAR_GAP, AD_ENABLED: A.AD_ENABLED,
    renderRewards, renderRewardGacha, renderRewardSkills, renderRewardCheckin, renderRewardQuests,
    renderRewardFx, fxSourceOf, drawFxThumb, fxThumbLayout, renderRedeem, doRedeem,
    // 画布上下文：导出只为让单测能观测渲染副作用
    // （例如「缩略图有没有把 globalAlpha 留下来染花后面的卡片」）。
    // 只读观测，不要在测试里改它 —— 改了会影响后续用例的渲染环境。
    ctx,
    renderGachaPop, rewardTabDot, gachaIcon, briefReward, briefTextWidth, drawCheckCell, wrapText,
    toggleSkill, doCheckin, grantLevelReward, refreshItems, skillLevelOf,
    toggleUltra, exchangeUltra, upgradeSkill, upgradeUltra,
    doGacha, doClaimQuest, grantTickets, bumpDaily, bumpDailyMax,
    // 激励广告链：导出只为单测能验频控、经济口径与「没看完不发奖」
    runRewardAd, GACHA_AD_MAX, gachaAdLeft, requestGachaAd,
    // 原生模板的留白带判定：单测要能在 900/1200/1334 三档逻辑高上验「不压字」
    AD_BAND_MIN, AD_BAND_GAP, AD_BAND_PAGES, AD_BAND_TOP_PAGES,
    pageContentBottom, pageContentTop,
    pauseHintY, adBandMenu, adBandLoading, AD_FULL_H, MENU_AD_H, MENU_LIFT,
    rewardsContentBottom, adBandFor, adBandTopFor, syncCustomAd,
    clearAdBonus, requestClearAd, itemAdAvailable, requestItemAd, itemAdLeft,
    // 本轮新增的四条广告入口：追加复活 / 方块补咬 / 任务双倍 / 菜单体力
    REVIVE_AD_MAX, ITEM_AD_MAX, BITE_AD_MAX, QUEST_AD_MAX, ENERGY_AD_MAX,
    reviveExtraLeft, doBlockRevive,
    biteAdLeft, biteAdAvailable, requestBiteAd, blockBiteOrAd,
    questAdLeft, energyAdLeft, requestEnergyTopUp,
    SK,
    TUTORIAL_BY_MODE, tutorialSteps, tickTutorial, advanceTutorialStep,
    tutorialBarTop, finishTutorial, skipTutorial,
    MENU_GUIDE_STEPS, endMenuGuide,
    starsOfLevel, totalLevelStars, totalStars, levelUnlocked, rateStars, settleLevelStars,
    renderLevelRewards,
    reviveMovesOf,
    A, GAME_VERSION: A.GAME_VERSION,
    MAX_REVIVE: 2, REVIVE_CLEAR_GAP, REVIVE_MOVES, DEATH_LINE, DESIGN_WIDTH, ITEM_BAR_H,
    BOMB_LEVEL, STONE_LEVEL, BOMB_RADIUS, DANGER_GRACE, COMBO_WINDOW, COMBO_MAX_MUL,
    RAGE_NEED, RAGE_TIME, RAGE_COOLDOWN, RAGE_SCORE_MUL, RAGE_CD_MUL, RAGE_BOMB_RATE,
    STAR_RATIO,
    // 体力系统：导出只为单测能验「开一局真的扣 / 不足真的拦 / 广告补完真的进局」
    syncEnergy, requestEnergyAd, ENERGY_MAX: EN.ENERGY_MAX,
    ENERGY_PER_PLAY: EN.ENERGY_PER_PLAY, ENERGY_RECOVER_MS: EN.ENERGY_RECOVER_MS, EN,
    specOf, MAX_LEVEL, ITEMS, QUESTS, UNLOCKS, LEVELS, MODES, DAILY_CFG, EVOLVE_CFG, RNG,
    scoreOf, SCORE_SCALE, SCORE_STEP, BOMB_SCORE, TOP_CLEAR_SCORE, SETTLE_GRACE, EVO_QUESTS,
    EV, EVOLVE_GROUND: ground
  }
}
