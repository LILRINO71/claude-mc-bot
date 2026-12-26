// Ender pearl aim solver. A thrown pearl starts at eye height - 0.1 with speed
// 1.5 blocks/tick along the look direction (plus a little random spread), and
// each tick: gravity 0.03, drag x0.99, then it moves (1.21+ order; before
// 1.21.2 it moved first). We simulate the flight for a pitch and bisect the
// pitch until the pearl comes down on the target's height at the target's
// horizontal distance. The direct (low) arc is preferred: shorter flight,
// less drift.

export const PEARL = { v0: 1.5, g: 0.03, drag: 0.99, spawnBelowEye: 0.1, order: 'gravity-drag-move' }

// Horizontal distance at which a pearl thrown at `pitch` (radians, up is
// positive) comes back down to height dy (relative to the launch point).
// Returns null if it never does (target too high for that pitch).
export function landDistance(pitch, dy, k = PEARL) {
  let h = 0
  let y = 0
  let vh = k.v0 * Math.cos(pitch)
  let vy = k.v0 * Math.sin(pitch)
  for (let t = 0; t < 600; t++) {
    let nh, ny
    if (k.order === 'gravity-drag-move') {
      vy -= k.g
      vh *= k.drag
      vy *= k.drag
      nh = h + vh
      ny = y + vy
    } else { // move-drag-gravity (pre 1.21.2)
      nh = h + vh
      ny = y + vy
      vh *= k.drag
      vy = vy * k.drag - k.g
    }
    if (vy < 0 && ny <= dy && y > dy) return { dist: h + (nh - h) * (y - dy) / (y - ny), step: nh - h, ticks: t + 1 }
    h = nh
    y = ny
    if (y < dy - 300) break
  }
  return null
}

// Where the thrower ends up: measured on 1.21.11, the player lands where the
// pearl was at the *start* of the tick in which it hit (one step short of the
// hit point), then drops straight down. Which tick the hit falls in depends on
// tiny errors (the random spread is about +-0.026 blocks/tick per axis), so we
// cannot pick the landing tick reliably. Instead we aim the hit point half a
// step past the target: whichever tick it lands in, the thrower ends up within
// half a step (about 0.7 blocks) of the target, 0.35 on average.
export function solvePitch(dist, dy, k = PEARL) {
  const deg = Math.PI / 180
  const crossing = (pitch) => {
    const r = landDistance(pitch, dy, k)
    return r ? { ...r, aimAt: r.dist - r.step / 2 } : null
  }
  let prev = null
  for (let a = -60; a <= 45; a += 0.25) {
    const r = crossing(a * deg)
    if (r && r.aimAt >= dist) {
      if (!prev) return { pitch: a * deg, ...r }
      let lo = prev.a * deg
      let hi = a * deg
      for (let i = 0; i < 40; i++) {
        const mid = (lo + hi) / 2
        const m = crossing(mid)
        if (m && m.aimAt >= dist) hi = mid
        else lo = mid
      }
      return { pitch: hi, ...crossing(hi) }
    }
    prev = r ? { a, ...r } : null
  }
  return null // out of range for arcs up to 45 degrees
}
