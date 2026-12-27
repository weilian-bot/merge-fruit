/**
 * 水果矢量外观 —— 每级画成**它本来的样子**，球里不再写名字。
 *
 * 为什么要换掉文字：
 *  ① 圆里塞「猕猴桃」三个字，小尺寸（葡萄 r=22）下糊成一团，连字都认不出；
 *  ② 大尺寸（巨无霸 r=206）下字被拉得很大，看着像贴纸标签，不像水果；
 *  ③ 十六颗球全是「同形状 + 不同底色 + 不同文字」，玩十分钟就视觉疲劳 ——
 *     真正能一眼区分的只有形状轮廓，颜色是辅助。
 *
 * 约束（都是踩过的坑）：
 *  · **不用 ctx.ellipse**：老基础库的 2D 上下文没有这个方法，调用即抛异常。
 *    要椭圆统一用 save + scale + arc + restore。
 *  · **不用文字**：本文件里没有任何 fillText。
 *  · **不依赖全局 ctx**：主画布、离屏精灵、战绩卡是三套 context，
 *    所以每处绘制都以参数传入的 g 为准。
 *  · 路径全部在 `translate(x,y)` 后的局部坐标里画，中心为 (0,0)，单位是 r。
 */

const PI = Math.PI
const TAU = PI * 2

/** #RRGGBB → [r,g,b] */
function rgbOf (hex) {
  let h = String(hex || '#888888').replace('#', '')
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2]
  const n = parseInt(h, 16) || 0
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/**
 * 调明暗：k > 0 提亮（混白），k < 0 压暗（混黑）。
 * 用它代替渐变 —— 渐变在极小的球上根本看不出层次，反而多一次对象创建。
 */
function shade (hex, k) {
  const c = rgbOf(hex)
  const t = k >= 0 ? 255 : 0
  const p = Math.abs(k)
  const m = (v) => Math.round(v + (t - v) * p)
  return 'rgb(' + m(c[0]) + ',' + m(c[1]) + ',' + m(c[2]) + ')'
}

function alpha (hex, a) {
  const c = rgbOf(hex)
  return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')'
}

/**
 * 椭圆填充：scale 后再画圆，兼容没有 ellipse 的上下文。
 * 注意 fill **必须写在 save/scale 里面** —— 路径虽按建路径时的变换记录，
 * 但 fillStyle / fill 放在 restore 之后会被后一次的变换状态影响，
 * 极容易出现「明明写了 0.30r，画出来快赶上主圆」（猕猴桃白心就踩过）。
 */
function fillOval (g, cx, cy, rx, ry, color) {
  const k = rx === 0 ? 1 : (ry / rx)
  g.save()
  g.translate(cx, cy)
  g.scale(1, k)
  g.beginPath()
  g.arc(0, 0, Math.abs(rx), 0, TAU)
  g.fillStyle = color
  g.fill()
  g.restore()
}

/** 通用描边（深色细边，让相邻水果之间有线可分） */
function edge (g, r, w) {
  g.strokeStyle = 'rgba(60,30,10,0.22)'
  g.lineWidth = Math.max(1.2, r * (w == null ? 0.05 : w))
  g.stroke()
}

/** 左上角高光：所有水果共用，是「球体感」的来源 */
function shine (g, r, cx, cy, rad, a) {
  g.beginPath()
  g.arc(cx == null ? -r * 0.32 : cx, cy == null ? -r * 0.36 : cy,
    rad == null ? r * 0.24 : rad, 0, TAU)
  g.fillStyle = 'rgba(255,255,255,' + (a == null ? 0.38 : a) + ')'
  g.fill()
}

/** 一片叶子：以 (x,y) 为根、朝 angle 方向伸出，长 len、宽 wid */
function leaf (g, x, y, len, wid, angle, color) {
  g.save()
  g.translate(x, y)
  g.rotate(angle)
  g.beginPath()
  g.moveTo(0, 0)
  g.quadraticCurveTo(len * 0.45, -wid, len, 0)
  g.quadraticCurveTo(len * 0.45, wid, 0, 0)
  g.closePath()
  g.fillStyle = color
  g.fill()
  // 叶脉：一根细线，让叶子不是一块纯色
  g.beginPath()
  g.moveTo(len * 0.06, 0)
  g.lineTo(len * 0.9, 0)
  g.strokeStyle = 'rgba(255,255,255,0.45)'
  g.lineWidth = Math.max(0.8, len * 0.05)
  g.stroke()
  g.restore()
}

/** 短梗 */
function stem (g, x, y, len, wid, color) {
  g.beginPath()
  g.moveTo(x, y)
  g.quadraticCurveTo(x + len * 0.25, y - len * 0.6, x + len * 0.1, y - len)
  g.strokeStyle = color
  g.lineWidth = wid
  g.lineCap = 'round'
  g.stroke()
  g.lineCap = 'butt'
}

/** 一排籽：沿半径 rad 的圆均匀分布 */
function seeds (g, rad, n, size, color, from, to) {
  const a0 = from == null ? 0 : from
  const a1 = to == null ? TAU : to
  g.fillStyle = color
  for (let i = 0; i < n; i++) {
    const a = a0 + (a1 - a0) * (i / n)
    g.beginPath()
    g.arc(Math.cos(a) * rad, Math.sin(a) * rad, size, 0, TAU)
    g.fill()
  }
}

// ---------- 奶龙 × 16 级水果 ----------
/**
 * 用户口径：「所有水果图标全部改成奶龙」「直接用奶龙当基准加水果」。
 *
 * 主体永远是同一只奶龙（黄身 / 白肚 / 绿眼 / 棕爪 / 小尾巴），水果不再画成
 * 一颗球，而是降成四层配饰：
 *   ① 彩色底盘 + 外圈水果纹样（沿用 FRUITS 的 16 色，是等级的颜色锚点）
 *   ② 完整奶龙本体（占 0.80r，画面主角）
 *   ③ 头顶果冠（一眼看出这一级「顶着」什么水果）
 *   ④ 肚皮水果印（只有大尺寸才画，小尺寸画了反而糊）
 *
 * 为什么必须留 ①：16 级如果只靠「奶龙 + 大小」区分，r=22 的葡萄和 r=28 的
 * 樱桃在屏幕上几乎是同一只龙；合成玩法认不出等级就废了。颜色和外圈纹样是
 * 等级辨识的兜底，奶龙是统一形象，两者不冲突。
 *
 * ⚠️ NL_LEVELS 下标 = 水果等级，color 必须与 src/fruits.js 的 FRUITS 对齐；
 *    单测里有一条断言专门盯这个，改一边不改另一边会立刻挂。
 */
const NL_LEVELS = [
  { name: '葡萄', color: '#A78BFA', kind: 'dots' },
  { name: '樱桃', color: '#FB7185', kind: 'plain' },
  { name: '橘子', color: '#FB923C', kind: 'seam' },
  { name: '柠檬', color: '#FACC15', kind: 'stripe' },
  { name: '猕猴桃', color: '#84CC16', kind: 'seed' },
  { name: '番茄', color: '#EF4444', kind: 'plain' },
  { name: '桃子', color: '#FDBA74', kind: 'seam' },
  { name: '菠萝', color: '#EAB308', kind: 'grid' },
  { name: '椰子', color: '#B45309', kind: 'dots' },
  { name: '半瓜', color: '#F43F5E', kind: 'seed' },
  { name: '西瓜', color: '#22C55E', kind: 'stripe' },
  { name: '蜜瓜', color: '#65A30D', kind: 'grid' },
  { name: '菠萝蜜', color: '#CA8A04', kind: 'dots' },
  { name: '南瓜', color: '#EA580C', kind: 'stripe' },
  { name: '榴莲', color: '#4D7C0F', kind: 'spike' },
  { name: '巨无霸', color: '#15803D', kind: 'crown' }
]

// 奶龙固定配色：这五个色不许随等级变，否则「全是奶龙」这件事就散了
const NL_YELLOW = '#FFC93C'
const NL_ORANGE = '#F59E0B'
const NL_BELLY = '#FFF7DE'
const NL_GREEN = '#15803D'
const NL_LINE = 'rgba(96,56,10,0.55)'
const NL_CLAW = '#8B5A2B'

/** 带描边的圆 / 椭圆。奶龙身上所有零件都走它（不能用 ctx.ellipse） */
function nlOval (g, cx, cy, rx, ry, fill, stroke) {
  g.save()
  g.translate(cx, cy)
  g.scale(1, ry / rx)
  g.beginPath()
  g.arc(0, 0, Math.abs(rx), 0, TAU)
  g.fillStyle = fill
  g.fill()
  if (stroke) {
    g.lineWidth = Math.max(1, Math.abs(rx) * 0.055)
    g.strokeStyle = stroke
    g.stroke()
  }
  g.restore()
}

function nlDot (g, x, y, rad, color) {
  g.beginPath()
  g.arc(x, y, rad, 0, TAU)
  g.fillStyle = color
  g.fill()
}

/**
 * 奶龙本体。rr = 它自己的外接半径（由 drawNailongFruit 传 0.80r）。
 * detail=false（小尺寸）砍掉爪尖、橙晕、虹膜高光，免得 22px 下糊成一团。
 */
function dragon (g, rr, detail) {
  // 尾巴：左后侧一条短锥尾，压在身体后面（第一版画成月牙，比头还抢眼）
  g.beginPath()
  g.moveTo(-rr * 0.44, rr * 0.58)
  g.quadraticCurveTo(-rr * 0.64, rr * 0.62, -rr * 0.71, rr * 0.42)
  g.quadraticCurveTo(-rr * 0.56, rr * 0.52, -rr * 0.42, rr * 0.48)
  g.closePath()
  g.fillStyle = NL_ORANGE
  g.fill()
  g.lineWidth = Math.max(1, rr * 0.020)
  g.strokeStyle = NL_LINE
  g.stroke()

  // 一体成型的「大头 + 梨形身」：从头顶一笔画到脚，不在下巴留接缝。
  // 上一版把头和身子拆成两段 path，连接处冒出两个尖角，看着像雪人/花生。
  // 基准奶龙的头身是平滑过渡的，只靠一道淡淡的下巴阴影分界。
  g.beginPath()
  g.moveTo(0, -rr * 0.92)
  g.bezierCurveTo(rr * 0.68, -rr * 0.92, rr * 0.66, -rr * 0.32, rr * 0.47, rr * 0.05)
  g.bezierCurveTo(rr * 0.50, rr * 0.34, rr * 0.52, rr * 0.78, rr * 0.46, rr * 0.86)
  g.quadraticCurveTo(rr * 0.43, rr * 0.94, rr * 0.30, rr * 0.90)
  g.lineTo(rr * 0.16, rr * 0.90)
  g.quadraticCurveTo(0, rr * 0.84, -rr * 0.16, rr * 0.90)
  g.lineTo(-rr * 0.30, rr * 0.90)
  g.quadraticCurveTo(-rr * 0.43, rr * 0.94, -rr * 0.46, rr * 0.86)
  g.bezierCurveTo(-rr * 0.52, rr * 0.78, -rr * 0.50, rr * 0.34, -rr * 0.47, rr * 0.05)
  g.bezierCurveTo(-rr * 0.66, -rr * 0.32, -rr * 0.68, -rr * 0.92, 0, -rr * 0.92)
  g.closePath()
  g.fillStyle = NL_YELLOW
  g.fill()
  g.lineWidth = Math.max(1, rr * 0.020)
  g.strokeStyle = NL_LINE
  g.stroke()

  // 3D 感的橙黄渐变用两层半透明叠出来。不用 createLinearGradient：
  // 小游戏 canvas 与测试画布桩对渐变对象的支持不一致，纯色叠加最稳。
  if (detail) {
    g.save()
    g.globalAlpha = 0.22
    nlOval(g, 0, rr * 0.64, rr * 0.44, rr * 0.28, NL_ORANGE, null)
    g.restore()
    g.save()
    g.globalAlpha = 0.14
    nlOval(g, -rr * 0.24, -rr * 0.66, rr * 0.24, rr * 0.11, '#FFFFFF', null)
    g.restore()
    // 下巴阴影：一道下弯的弧分出大头与身子；整椭圆会被看成围巾
    g.beginPath()
    g.moveTo(-rr * 0.44, -rr * 0.05)
    g.quadraticCurveTo(0, rr * 0.09, rr * 0.44, -rr * 0.05)
    g.strokeStyle = 'rgba(180,102,18,0.22)'
    g.lineWidth = Math.max(1, rr * 0.045)
    g.stroke()
  }

  // 奶白肚皮：竖椭圆，宽度约为身体六成（第一版铺满下半身，像围了个围兜）
  nlOval(g, 0, rr * 0.42, rr * 0.32, rr * 0.36, NL_BELLY, null)

  // 轮廓底部本身就是两只脚掌，只补三颗棕爪尖
  if (detail) {
    for (const sx of [-1, 1]) {
      for (let k = -1; k <= 1; k++) {
        nlDot(g, sx * rr * 0.33 + k * rr * 0.065, rr * 0.855, rr * 0.028, NL_CLAW)
      }
    }
  }

  // 手：画面左手举起来挥手、右手垂在身侧（和基准图同一个姿势）。
  // 粉掌心 + 三颗棕爪尖，是奶龙仅次于绿眼睛的识别点。
  nlOval(g, -rr * 0.58, -rr * 0.02, rr * 0.135, rr * 0.165, NL_YELLOW, NL_LINE)
  nlOval(g, rr * 0.56, rr * 0.30, rr * 0.13, rr * 0.16, NL_YELLOW, NL_LINE)
  nlDot(g, -rr * 0.59, 0, rr * 0.062, '#F9A8A0')
  nlDot(g, rr * 0.58, rr * 0.32, rr * 0.060, '#F9A8A0')
  if (detail) {
    for (let k = -1; k <= 1; k++) {
      nlDot(g, -rr * 0.58 + k * rr * 0.062, -rr * 0.155, rr * 0.027, NL_CLAW)
      nlDot(g, rr * 0.56 + k * rr * 0.060, rr * 0.435, rr * 0.027, NL_CLAW)
    }
  }

  // 眼睛：细白眼圈 + 大面积深绿瞳 + 黑瞳 + 高光。
  // 上一版眼径占头宽近三成，像青蛙；基准的眼要小一圈、白边也更细。
  const ey = -rr * 0.48
  const erx = detail ? rr * 0.135 : rr * 0.155
  const ery = detail ? rr * 0.155 : rr * 0.175
  for (const sx of [-1, 1]) {
    const ex = sx * rr * 0.255
    nlOval(g, ex, ey, erx, ery, '#FFFFFF', 'rgba(60,40,10,0.40)')
    nlOval(g, ex, ey + rr * 0.004, erx * 0.84, ery * 0.84, NL_GREEN, null)
    nlDot(g, ex, ey + rr * 0.012, rr * (detail ? 0.058 : 0.072), '#14281E')
    if (detail) nlDot(g, ex - rr * 0.040, ey - rr * 0.048, rr * 0.030, '#FFFFFF')
  }

  // 横向大笑嘴：上沿一条细白牙，下沿是圆润深弧（不是倒三角）
  const my = -rr * 0.22
  g.beginPath()
  g.moveTo(-rr * 0.25, my)
  g.bezierCurveTo(-rr * 0.16, my + rr * 0.22, rr * 0.16, my + rr * 0.22, rr * 0.25, my - rr * 0.008)
  g.quadraticCurveTo(0, my + rr * 0.06, -rr * 0.25, my)
  g.closePath()
  g.fillStyle = '#5A2A12'
  g.fill()
  g.beginPath()
  g.moveTo(-rr * 0.225, my + rr * 0.006)
  g.lineTo(rr * 0.225, my - rr * 0.002)
  g.lineTo(rr * 0.218, my + rr * 0.022)
  g.lineTo(-rr * 0.218, my + rr * 0.030)
  g.closePath()
  g.fillStyle = '#FFFFFF'
  g.fill()
}

/** 彩色底盘 + 水果纹样。clip 到圆内，中间会被奶龙盖住，只露外圈 */
function nlBackdrop (g, r, cfg) {
  const c = cfg.color
  g.save()
  g.beginPath()
  g.arc(0, 0, r * 0.96, 0, TAU)
  g.clip()
  g.fillStyle = shade(c, -0.08)
  g.fillRect(-r, -r, r * 2, r * 2)

  const dim = shade(c, -0.40)
  const lit = shade(c, 0.34)
  const k = cfg.kind
  if (k === 'stripe') {
    g.fillStyle = dim
    for (let i = -4; i <= 4; i++) g.fillRect(i * r * 0.26 - r * 0.045, -r, r * 0.09, r * 2)
  } else if (k === 'grid') {
    g.strokeStyle = dim
    g.lineWidth = Math.max(1, r * 0.045)
    for (let i = -6; i <= 6; i++) {
      const o = i * r * 0.30
      g.beginPath(); g.moveTo(o - r, -r); g.lineTo(o + r, r); g.stroke()
      g.beginPath(); g.moveTo(o + r, -r); g.lineTo(o - r, r); g.stroke()
    }
  } else if (k === 'dots') {
    for (let y = -4; y <= 4; y++) {
      for (let x = -4; x <= 4; x++) {
        nlDot(g, x * r * 0.26 + (y % 2 ? r * 0.13 : 0), y * r * 0.26, r * 0.065, dim)
      }
    }
  } else if (k === 'seed') {
    for (let i = 0; i < 14; i++) {
      const a = i * TAU / 14
      nlDot(g, Math.cos(a) * r * 0.72, Math.sin(a) * r * 0.72, r * 0.055, dim)
    }
  } else if (k === 'seam') {
    g.strokeStyle = lit
    g.lineWidth = Math.max(1, r * 0.055)
    for (let i = 0; i < 8; i++) {
      const a = i * TAU / 8
      g.beginPath(); g.moveTo(0, 0); g.lineTo(Math.cos(a) * r, Math.sin(a) * r); g.stroke()
    }
  } else if (k === 'spike') {
    // 亮色刺：深绿底上再用压暗色画刺，等于没画（第一版总览里 15 号看着像西瓜）
    g.fillStyle = lit
    for (let i = 0; i < 16; i++) {
      const a = i * TAU / 16
      // 尖端必须落在 clip 圆（0.96r）**以内**。第一版从 0.86r 起、尖到 1.06r，
      // 结果整个刺被裁掉，榴莲看着跟西瓜没区别。
      const bx = Math.cos(a) * r * 0.56
      const by = Math.sin(a) * r * 0.56
      g.beginPath()
      g.moveTo(bx - Math.sin(a) * r * 0.16, by + Math.cos(a) * r * 0.16)
      g.lineTo(Math.cos(a) * r * 0.94, Math.sin(a) * r * 0.94)
      g.lineTo(bx + Math.sin(a) * r * 0.16, by - Math.cos(a) * r * 0.16)
      g.closePath()
      g.fill()
    }
  } else if (k === 'crown') {
    g.strokeStyle = lit
    g.lineWidth = Math.max(1, r * 0.07)
    for (let i = 0; i < 12; i++) {
      const a = i * TAU / 12
      g.beginPath()
      g.moveTo(Math.cos(a) * r * 0.70, Math.sin(a) * r * 0.70)
      g.lineTo(Math.cos(a) * r * 0.98, Math.sin(a) * r * 0.98)
      g.stroke()
    }
  } else {
    // plain：几颗小果围一圈
    for (let i = 0; i < 6; i++) {
      const a = i * TAU / 6 + 0.4
      nlDot(g, Math.cos(a) * r * 0.74, Math.sin(a) * r * 0.74, r * 0.13, dim)
    }
  }
  g.restore()
  g.beginPath()
  g.arc(0, 0, r * 0.96, 0, TAU)
  edge(g, r)
}

/** 头顶果冠：一般水果一颗圆果，榴莲一圈刺，最高级一顶皇冠 */
function nlCrown (g, r, cfg) {
  const c = cfg.color
  const cy = -r * 0.70
  const rad = r * (cfg.kind === 'crown' ? 0.25 : 0.20)
  const tiny = r < 30
  // 小尺寸只留一颗圆果：叶脉、侧果、榴莲刺在 r=22 时全是噪点
  if (!tiny) leaf(g, 0, cy - rad * 0.62, r * 0.18, r * 0.07, -0.45, '#22C55E')
  if (cfg.kind === 'crown') {
    g.fillStyle = '#FDE047'
    g.beginPath()
    g.moveTo(-rad, cy + rad * 0.55)
    g.lineTo(-rad, cy - rad * 0.45)
    g.lineTo(-rad * 0.5, cy - rad * 0.05)
    g.lineTo(0, cy - rad * 0.95)
    g.lineTo(rad * 0.5, cy - rad * 0.05)
    g.lineTo(rad, cy - rad * 0.45)
    g.lineTo(rad, cy + rad * 0.55)
    g.closePath()
    g.fill()
    g.strokeStyle = '#B45309'
    g.lineWidth = Math.max(1, r * 0.03)
    g.stroke()
  } else {
    g.beginPath()
    g.arc(0, cy, rad, 0, TAU)
    g.fillStyle = shade(c, 0.18)
    g.fill()
    g.lineWidth = Math.max(1, r * 0.035)
    g.strokeStyle = shade(c, -0.42)
    g.stroke()
    nlDot(g, -rad * 0.32, cy - rad * 0.34, rad * 0.26, 'rgba(255,255,255,0.75)')
    if (!tiny && (cfg.kind === 'dots' || cfg.kind === 'seam' || cfg.kind === 'plain')) {
      nlDot(g, -rad * 0.86, cy + rad * 0.48, rad * 0.52, shade(c, 0.06))
      nlDot(g, rad * 0.86, cy + rad * 0.48, rad * 0.52, shade(c, 0.06))
    }
    if (!tiny && cfg.kind === 'spike') {
      g.fillStyle = shade(c, -0.30)
      for (let i = 0; i < 7; i++) {
        const a = Math.PI + i * Math.PI / 6
        const px = Math.cos(a) * rad
        const py = cy + Math.sin(a) * rad
        g.beginPath()
        g.moveTo(px - rad * 0.18, py)
        g.lineTo(Math.cos(a) * rad * 1.45, cy + Math.sin(a) * rad * 1.45)
        g.lineTo(px + rad * 0.18, py)
        g.closePath()
        g.fill()
      }
    }
  }
}

/** 肚皮水果印：只在超大尺寸画。r<100 时它和笑嘴几乎贴在同一条 y 上，
 *  三根竖纹会被读成「奶龙长胡子」，第一版总览图就是这个毛病。 */
function nlBellyMark (g, r, cfg) {
  const c = shade(cfg.color, -0.18)
  const cy = r * 0.36
  g.save()
  g.globalAlpha = 0.55
  if (cfg.kind === 'dots' || cfg.kind === 'seed' || cfg.kind === 'plain') {
    for (let i = 0; i < 5; i++) {
      const a = i * TAU / 5
      nlDot(g, Math.cos(a) * r * 0.10, cy + Math.sin(a) * r * 0.10, r * 0.035, c)
    }
  } else if (cfg.kind === 'stripe' || cfg.kind === 'seam' || cfg.kind === 'grid') {
    g.strokeStyle = c
    g.lineWidth = Math.max(1.2, r * 0.03)
    for (let k = -1; k <= 1; k++) {
      g.beginPath()
      g.moveTo(k * r * 0.10, cy - r * 0.13)
      g.lineTo(k * r * 0.10, cy + r * 0.13)
      g.stroke()
    }
  } else {
    nlDot(g, 0, cy, r * 0.09, c)
  }
  g.restore()
}

/** 一颗「奶龙 + 水果」：四层配饰叠同一只龙 */
function drawNailongFruit (g, r, i) {
  const cfg = NL_LEVELS[i] || NL_LEVELS[0]
  nlBackdrop(g, r, cfg)
  dragon(g, r * 0.80, r >= 34)
  nlCrown(g, r, cfg)
  if (r >= 100) nlBellyMark(g, r, cfg)
  // 最上层高光：整颗球的立体感。透明度压得很低，不糊脸
  shine(g, r, -r * 0.42, -r * 0.46, r * 0.16, 0.16)
}

/**
 * 小程序头像 / 对外物料专用：一只纯奶龙，不带水果底盘和果冠。
 * 游戏内 16 级水果仍走 drawNailongFruit（彩色底盘是等级辨识的兜底），
 * 但头像要的是「一眼认出奶龙」，多一圈水果纹反而把脸糊掉。
 * 圆形浅奶黄底按微信自动裁圆的构图预留：龙整体留出 ~13% 安全边，
 * 底色与预览页背景同色，避免出现第二道同心圆环。
 */
function drawNailongAvatar (g, r) {
  if (!g || !(r > 0)) return
  g.save()
  g.beginPath()
  g.arc(0, 0, r, 0, TAU)
  g.fillStyle = '#FFF9E8'
  g.fill()
  dragon(g, r * 0.95, true)
  g.restore()
}

function bomb (g, r) {
  g.beginPath()
  g.arc(0, r * 0.06, r * 0.90, 0, TAU)
  g.fillStyle = '#1F2937'
  g.fill()
  edge(g, r, 0.05)
  // 引信
  g.beginPath()
  g.moveTo(r * 0.16, -r * 0.74)
  g.quadraticCurveTo(r * 0.62, -r * 1.02, r * 0.34, -r * 1.22)
  g.strokeStyle = '#9A3412'
  g.lineWidth = Math.max(2, r * 0.10)
  g.stroke()
  // 火花
  g.fillStyle = '#F59E0B'
  g.beginPath()
  g.arc(r * 0.34, -r * 1.26, Math.max(2, r * 0.16), 0, TAU)
  g.fill()
  g.fillStyle = '#FEF08A'
  g.beginPath()
  g.arc(r * 0.34, -r * 1.26, Math.max(1.2, r * 0.08), 0, TAU)
  g.fill()
  shine(g, r, -r * 0.34, -r * 0.30, r * 0.18, 0.28)
}

function stone (g, r) {
  const pts = [
    [-0.86, -0.20], [-0.56, -0.78], [0.10, -0.94], [0.72, -0.60],
    [0.94, 0.06], [0.56, 0.76], [-0.16, 0.94], [-0.78, 0.52]
  ]
  g.beginPath()
  g.moveTo(pts[0][0] * r, pts[0][1] * r)
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0] * r, pts[i][1] * r)
  g.closePath()
  g.fillStyle = '#78716C'
  g.fill()
  g.strokeStyle = '#44403C'
  g.lineWidth = Math.max(2, r * 0.06)
  g.stroke()
  // 裂纹
  g.beginPath()
  g.moveTo(-r * 0.30, -r * 0.54)
  g.lineTo(-r * 0.06, -r * 0.10)
  g.lineTo(-r * 0.34, r * 0.28)
  g.strokeStyle = 'rgba(28,25,23,0.55)'
  g.lineWidth = Math.max(1.4, r * 0.045)
  g.stroke()
  g.beginPath()
  g.moveTo(r * 0.28, -r * 0.30)
  g.lineTo(r * 0.50, r * 0.24)
  g.stroke()
}

// 下标 = 水果等级。16 级共用同一只奶龙，靠 NL_LEVELS 的色/纹样/果冠区分。
const ART = NL_LEVELS.map((_, i) => function (g, r) { drawNailongFruit(g, r, i) })

/* ---------------- 方块模式：一格一颗「水果砖」 ---------------- */

/**
 * 方块格专用画法（r 只有 14~26）。
 *
 * 为什么不直接调 drawFruitArt：完整果形在 r<20 时会糊成噪点 —— 葡萄的 8 颗果、
 * 猕猴桃的 16 颗籽、菠萝蜜的密凸点全挤在 28px 里，只剩一团脏色；而方块**必须整块
 * 可读**（一眼看清 4 格轮廓才敢摆位）。所以这里只保留「水果色 + 一个识别特征」：
 * 橘子是瓣缝、西瓜是竖纹、榴莲是尖刺、巨无霸是金边。特征用同色系的白/暗叠加，
 * 不再引入新颜色 —— 棋盘上已经有 16 级色了，再多一种就分不清。
 */
/**
 * 七种四格骨牌 = 七种水果，**下标就是块型**（I O T S Z J L）。
 *
 * 为什么不是「按等级换水果」：第一版就是这么做的 —— 所有块在 0 级都是葡萄，
 * 结果棋盘上七种块长得**一模一样**，玩家截图问「这里怎么只有这一种形状」。
 * 方块游戏里「颜色 = 块型」是硬需求（格子只有 30px，形状轮廓很难认，颜色才认得出），
 * 所以颜色钉死给块型；等级改用「熟成」表达（砖边镀金），不抢颜色的活。
 *
 * 颜色挑的是彼此隔得最远的七个色相：深绿 / 橙 / 黄 / 紫 / 红 / 蓝 / 青柠。
 * 每种再配一个和水果本身对得上的特征：西瓜竖纹、橘子瓣缝、菠萝网格、
 * 葡萄成串、樱桃双果带梗、蓝莓四颗、猕猴桃白心带籽。
 */
const TILE_ART = [
  ['#15803D', 'stripe', '西瓜'],    // I 长条 → 西瓜
  ['#FB923C', 'seam', '橘子'],      // O 方块 → 橘子
  ['#FACC15', 'grid', '菠萝'],      // T → 菠萝
  ['#8B5CF6', 'cluster', '葡萄'],   // S → 葡萄
  ['#EF4444', 'cherry', '樱桃'],    // Z → 樱桃
  ['#3B82F6', 'dots', '蓝莓'],      // J → 蓝莓
  ['#84CC16', 'kiwi', '猕猴桃']     // L → 猕猴桃
]

/** 圆角矩形（局部坐标用，不依赖 game.js 里的 roundRect） */
function rrect (g, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2)
  g.beginPath()
  g.moveTo(x + rad, y)
  g.arcTo(x + w, y, x + w, y + h, rad)
  g.arcTo(x + w, y + h, x, y + h, rad)
  g.arcTo(x, y + h, x, y, rad)
  g.arcTo(x, y, x + w, y, rad)
  g.closePath()
}

/**
 * 熟成镀金强度：0 = 不镀金。
 *
 * 抽成纯函数是为了能单测 —— 「砖边那圈金到底有多亮」在截图里只能靠肉眼，
 * 而「等级高了会不会变金」是可以精确断言的（第一版就出过「等级只影响分数、
 * 画面上完全看不出来」的问题）。
 */
function ripeness (level) {
  const lv = Math.max(0, level | 0)
  if (lv < 7) return 0          // 前 7 级不镀金，否则开局满屏描边，块型反而看不清
  return 0.24 + Math.min(1, (lv - 7) / 8) * 0.44
}

let _tileProbe = null
function __setTileProbe (fn) { _tileProbe = fn || null }

/**
 * 画一块水果砖。
 * @param {number} type  块型 0~6（决定水果与颜色）
 * @param {number} level 熟成等级 0~15（只影响砖边的镀金程度，不换水果）
 */
function drawFruitTile (g, x, y, r, type, level, ghost) {
  if (!g || !(r > 0)) return
  const t = Math.max(0, Math.min(TILE_ART.length - 1, type | 0))
  const base = TILE_ART[t][0]
  const kind = TILE_ART[t][1]
  const lv = Math.max(0, level | 0)
  if (_tileProbe) { try { _tileProbe(x, y, r, t, lv, !!ghost) } catch (e) {} }

  g.save()
  g.translate(x, y)

  // 落点预览：只描边。填色会盖住下面已落的格子，玩家反而看不清会落在哪
  if (ghost) {
    g.globalAlpha = 0.55
    rrect(g, -r * 0.92, -r * 0.92, r * 1.84, r * 1.84, r * 0.28)
    g.strokeStyle = base
    g.lineWidth = Math.max(1.4, r * 0.16)
    g.stroke()
    g.restore()
    return
  }

  // 砖体：圆角方块 + 左上高光。方块模式要的是「能拼起来」的观感，
  // 所以底座保持方形，只在里面画水果特征，不画圆形果体。
  rrect(g, -r, -r, r * 2, r * 2, r * 0.30)
  g.fillStyle = base
  g.fill()
  g.save()
  g.globalAlpha = 0.26
  rrect(g, -r * 0.78, -r * 0.82, r * 1.30, r * 0.58, r * 0.26)
  g.fillStyle = '#FFFFFF'
  g.fill()
  g.restore()

  // ---- 奶龙脸：砖体本色当脸，只叠五官 ----
  // 方块模式的硬需求是「颜色 = 块型」（格子只有 30px，形状轮廓认不出来），
  // 所以不能像 16 级水果那样铺一整块黄脸把底色盖掉。这里让**砖体本色就是
  // 奶龙的脸**，只往上叠白眼 / 绿瞳 / 笑嘴；七种颜色仍一眼可分，七张脸也
  // 都是奶龙。原来的「整格水果纹」退成头顶一颗小果冠，给块型留第二线索。
  const light = 'rgba(255,255,255,0.42)'
  const dim = 'rgba(30,20,10,0.22)'

  // ① 头顶果冠：七种块型各一个白/暗小标记，不引入第二种实色（会糊掉砖体）
  g.save()
  g.translate(0, -r * 0.64)
  const cr = r * 0.19
  if (kind === 'stripe') {
    g.fillStyle = light
    for (let k = -1; k <= 1; k++) g.fillRect(k * cr * 0.60 - cr * 0.11, -cr, cr * 0.22, cr * 2)
  } else if (kind === 'seam') {
    g.strokeStyle = light
    g.lineWidth = Math.max(1, r * 0.055)
    for (let k = -1; k <= 1; k++) {
      g.beginPath(); g.moveTo(k * cr * 0.62, -cr * 0.72); g.lineTo(k * cr * 0.62, cr * 0.72); g.stroke()
    }
  } else if (kind === 'grid') {
    g.strokeStyle = dim
    g.lineWidth = Math.max(1, r * 0.05)
    g.beginPath()
    g.moveTo(-cr, -cr * 0.5); g.lineTo(cr, cr * 0.5)
    g.moveTo(cr, -cr * 0.5); g.lineTo(-cr, cr * 0.5)
    g.stroke()
  } else if (kind === 'cluster') {
    for (const p of [[-0.6, 0.2], [0, -0.35], [0.6, 0.2]]) {
      nlDot(g, p[0] * cr, p[1] * cr, cr * 0.45, light)
    }
  } else if (kind === 'cherry') {
    nlDot(g, -cr * 0.55, cr * 0.30, cr * 0.52, dim)
    nlDot(g, cr * 0.55, cr * 0.40, cr * 0.46, dim)
    g.strokeStyle = light
    g.lineWidth = Math.max(1, r * 0.05)
    g.beginPath(); g.moveTo(0, -cr * 0.9); g.lineTo(0, cr * 0.1); g.stroke()
  } else if (kind === 'dots') {
    for (const p of [[-0.6, -0.5], [0.6, -0.4], [-0.5, 0.5], [0.55, 0.5]]) {
      nlDot(g, p[0] * cr, p[1] * cr, cr * 0.40, light)
    }
  } else if (kind === 'kiwi') {
    nlDot(g, 0, 0, cr * 0.58, light)
    g.fillStyle = dim
    for (let k = 0; k < 6; k++) {
      const a = k * TAU / 6
      nlDot(g, Math.cos(a) * cr * 0.85, Math.sin(a) * cr * 0.85, cr * 0.13, dim)
    }
  }
  g.restore()

  // ② 奶龙脸。r 只有 14~26，小尺寸砍掉虹膜/高光，只留「白眼 + 黑瞳」，
  //    否则 3px 里叠四层颜色反而糊成一团。
  const tiny = r < 20
  const fy = r * 0.12
  const ex = r * 0.31
  for (const sx of [-1, 1]) {
    nlOval(g, sx * ex, fy, r * (tiny ? 0.25 : 0.22), r * (tiny ? 0.28 : 0.25),
      'rgba(255,255,255,0.96)', 'rgba(60,40,10,0.34)')
    // 大绿瞳：奶龙的眼几乎整颗是绿的，白眼球只留一圈细边
    nlOval(g, sx * ex, fy + r * 0.01, r * (tiny ? 0.17 : 0.155),
      r * (tiny ? 0.19 : 0.175), '#15803D', null)
    nlDot(g, sx * ex, fy + r * 0.022, r * (tiny ? 0.085 : 0.075), '#14281E')
    if (!tiny) nlDot(g, sx * ex - r * 0.05, fy - r * 0.06, r * 0.042, '#FFFFFF')
  }
  // 横向大笑嘴：上沿一排白牙，下沿弯到最深（旧版细弯线太像小鸡）
  const my = fy + r * 0.28
  g.beginPath()
  g.moveTo(-r * 0.29, my)
  g.quadraticCurveTo(0, my + r * 0.32, r * 0.29, my - r * 0.01)
  g.quadraticCurveTo(0, my + r * 0.08, -r * 0.29, my)
  g.closePath()
  g.fillStyle = '#5A2A12'
  g.fill()
  g.beginPath()
  g.moveTo(-r * 0.26, my + r * 0.008)
  g.lineTo(r * 0.26, my - r * 0.002)
  g.lineTo(r * 0.25, my + r * 0.055)
  g.lineTo(-r * 0.25, my + r * 0.065)
  g.closePath()
  g.fillStyle = '#FFFFFF'
  g.fill()
  // ---- 熟成：等级越高砖边越金 ----
  // 等级不再换水果（那会让七种块同色），改用「镀金」表达「这一局吃得很凶」。
  const gold = ripeness(lv)
  if (gold > 0) {
    rrect(g, -r * 0.90, -r * 0.90, r * 1.80, r * 1.80, r * 0.26)
    g.strokeStyle = 'rgba(250,204,21,' + gold.toFixed(3) + ')'
    g.lineWidth = Math.max(1.3, r * (0.07 + Math.min(1, (lv - 7) / 8) * 0.05))
    g.stroke()
  }

  // 小尾巴：奶龙不是水果，用尾巴替掉原来那片叶子做「这是奶龙」的线索。
  // 用白色半透明叠加，不引入新颜色 —— 七色 = 七块型这条不能破。
  g.beginPath()
  g.moveTo(r * 0.60, r * 0.70)
  g.quadraticCurveTo(r * 0.98, r * 0.84, r * 0.90, r * 0.48)
  g.quadraticCurveTo(r * 0.78, r * 0.66, r * 0.60, r * 0.70)
  g.closePath()
  g.fillStyle = 'rgba(255,255,255,0.35)'
  g.fill()

  g.restore()
}

/**
 * 观测探针（仅测试用）。
 *
 * 换成矢量后，水果不再产生「半径 = r 的填充」这种可被测试桩抓到的痕迹 ——
 * 于是「卡上画了几颗水果、画的是哪几级」这类断言会全部变成假绿（读到 0 也算过）。
 * 这里留一个显式钩子，生产环境恒为 null，不产生任何额外开销。
 */
let _probe = null
function __setProbe (fn) { _probe = fn || null }

/**
 * 在任意 2D context 上画一颗水果/炸弹/石头。
 * @param {CanvasRenderingContext2D} g
 * @param {number} x 中心 x
 * @param {number} y 中心 y
 * @param {number} r 半径（外接）
 * @param {number} level 0~15，-1 炸弹，-2 石头
 */
function drawFruitArt (g, x, y, r, level) {
  if (!g || !(r > 0)) return
  if (_probe) { try { _probe(x, y, r, level) } catch (e) {} }
  g.save()
  g.translate(x, y)
  if (level === -1) bomb(g, r)
  else if (level === -2) stone(g, r)
  else {
    const i = Math.max(0, Math.min(ART.length - 1, level | 0))
    ART[i](g, r)
  }
  g.restore()
}

module.exports = {
  drawFruitArt, drawFruitTile, drawNailongAvatar, ripeness, TILE_ART, NL_LEVELS,
  shade, alpha, __setProbe, __setTileProbe
}
