/**
 * 极简 2D 圆体物理
 * 只实现合成类游戏需要的部分：重力、位置修正、碰撞反弹、同级合成
 * 不引入完整刚体物理引擎，包体小、可控性高
 */

// 注意：这是「合成世界」的重力，和 src/evolve.js 里玩家的 GRAVITY(2100) 是两套独立
// 参数——前者决定水果堆叠手感，后者决定跳跃手感，不要合并。
// GRAVITY 不再对外导出：外部唯一可能的使用方（evolve）用的是自己的值，
// 导出只会被误当成全局重力来改，进而同时破坏两套手感。
const GRAVITY = 2200      // 重力加速度 px/s^2
const RESTITUTION = 0.12  // 弹性系数，越小堆叠越稳
const DAMPING = 0.995     // 速度衰减
const SUBSTEPS = 4        // 每帧迭代次数，越高堆叠越稳定
const SEPARATION = 0.65   // 重叠修正强度

class World {
  constructor () {
    this.bodies = []
    this.bounds = { left: 0, right: 750, bottom: 1200 }
    this.pending = []
  }

  setBounds (left, right, bottom) {
    this.bounds.left = left
    this.bounds.right = right
    this.bounds.bottom = bottom
  }

  add (body) {
    this.bodies.push(body)
    return body
  }

  /**
   * 推进一帧
   * @param {number} dt 秒
   * @param {object|function} handlers
   *   传函数则视为 { merge: fn }（兼容旧调用）；
   *   传对象可带 { merge(x,y,level), bomb(x,y) }
   */
  step (dt, handlers) {
    const h = typeof handlers === 'function' ? { merge: handlers } : (handlers || {})
    const step = dt / SUBSTEPS
    for (let s = 0; s < SUBSTEPS; s++) {
      this._integrate(step)
      this._solveWalls()
      this._solvePairs(h)
    }
    // 合成产生的新水果延后加入，避免遍历中修改数组
    if (this.pending.length) {
      for (const b of this.pending) this.bodies.push(b)
      this.pending = []
    }
    // 清理已合成掉的
    if (this.bodies.some(b => !b.alive)) {
      this.bodies = this.bodies.filter(b => b.alive)
    }
  }

  _integrate (h) {
    for (const b of this.bodies) {
      if (!b.alive) continue
      b.vy += GRAVITY * h
      b.x += b.vx * h
      b.y += b.vy * h
      b.vx *= DAMPING
      b.vy *= DAMPING
    }
  }

  _solveWalls () {
    const { left, right, bottom } = this.bounds
    for (const b of this.bodies) {
      if (!b.alive) continue
      if (b.x - b.r < left) {
        b.x = left + b.r
        b.vx = Math.abs(b.vx) * RESTITUTION
      }
      if (b.x + b.r > right) {
        b.x = right - b.r
        b.vx = -Math.abs(b.vx) * RESTITUTION
      }
      if (b.y + b.r > bottom) {
        b.y = bottom - b.r
        b.vy = -Math.abs(b.vy) * RESTITUTION
        // 地面摩擦，防止水果一直滑动
        b.vx *= 0.92
      }
    }
  }

  _solvePairs (h) {
    const list = this.bodies
    for (let i = 0; i < list.length; i++) {
      const a = list[i]
      if (!a.alive) continue
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]
        if (!b.alive) continue

        const dx = b.x - a.x
        const dy = b.y - a.y
        let dist = Math.sqrt(dx * dx + dy * dy)
        if (dist < 0.001) dist = 0.001
        const minDist = a.r + b.r
        if (dist >= minDist) continue

        // 炸弹：碰到任何东西就引爆，不参与合成
        if (a.bomb || b.bomb) {
          a.alive = false
          b.alive = false
          if (h && h.bomb) h.bomb((a.x + b.x) / 2, (a.y + b.y) / 2)
          continue
        }

        // 同级相撞 -> 合成升级
        // 负数级别（炸弹 -1 / 石头 -2）不参与合成：
        //   炸弹已在上面引爆，石头只能靠炸弹或道具清除
        if (a.level === b.level && a.level >= 0) {
          a.alive = false
          b.alive = false
          if (h && h.merge) {
            const created = h.merge((a.x + b.x) / 2, (a.y + b.y) / 2, a.level + 1)
            if (created) this.pending.push(created)
          }
          continue
        }

        // 位置修正：沿法线按重叠量分开
        const nx = dx / dist
        const ny = dy / dist
        const push = (minDist - dist) * SEPARATION * 0.5
        a.x -= nx * push
        a.y -= ny * push
        b.x += nx * push
        b.y += ny * push

        // 速度：沿法线的相对速度做反弹
        const rvn = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny
        if (rvn < 0) {
          const impulse = -(1 + RESTITUTION) * rvn * 0.5
          a.vx -= nx * impulse
          a.vy -= ny * impulse
          b.vx += nx * impulse
          b.vy += ny * impulse
        }
      }
    }
  }
}

module.exports = { World }
