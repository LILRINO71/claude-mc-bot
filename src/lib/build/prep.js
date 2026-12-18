// Getting to the site and getting dirt for scaffolds and holes.

import { Vec3 } from 'vec3'
import { Abort, check, goto, digAt, collectDrops, GoalReach, goals } from '../survival/core.js'
import { THROWAWAY, throwawayCount } from '../mobility/movements.js'
import { travel } from '../mobility/travel.js'
import { infoAt, key } from './walk.js'

const SOIL = ['dirt', 'grass_block', 'coarse_dirt', 'podzol', 'rooted_dirt']

// Anywhere within 4 blocks of the site, so that the builder takes over there.
class AtSite extends goals.Goal {
  constructor(p) {
    super()
    this.lo = [p.x0 - 4, (p.y0 ?? -64) - 4, p.z0 - 4]
    this.hi = [p.x1 + 4, (p.y1 ?? 320) + 2, p.z1 + 4]
  }

  off(n) { return [n.x, n.y, n.z].map((v, i) => Math.max(this.lo[i] - v, 0, v - this.hi[i])) }
  heuristic(n) { const [x, y, z] = this.off(n); return Math.hypot(x, z) + y }
  isEnd(n) { return this.off(n).every((d) => d === 0) }
}

// Go there with spare blocks only, and remember them: what a climb leaves
// standing is scaffolding like any other.
async function climb(S, goal, opts) {
  const { bot } = S
  const seen = (old, now) => { if (old?.boundingBox === 'empty' && S.spare.includes(now?.name)) S.litter.push(now.position) }
  bot.on('blockUpdate', seen)
  try { return await goto(S, goal, { ...opts, place: S.spare }) } finally { bot.removeListener('blockUpdate', seen) }
}

// Walk to the site without breaking or placing anything if there is a way.
export async function goNear(S, plan) {
  const { bot } = S
  const x = (plan.x0 + plan.x1 + 1) / 2
  const z = (plan.z0 + plan.z1 + 1) / 2
  const half = Math.max(plan.x1 - plan.x0, plan.z1 - plan.z0) / 2
  if (Math.hypot(bot.entity.position.x - x, bot.entity.position.z - z) > half + 40) await travel(bot, S.task, { x, z, range: half + 12 }, bot.mobility.stats, S.log)
  const goal = new AtSite(plan)
  for (const dig of [false, true]) {
    check(S)
    try {
      if (dig) await climb(S, goal, { timeout: 20000 })
      else await goto(S, goal, { dig, place: false, timeout: 20000 })
    } catch (err) {
      if (err instanceof Abort) throw err
    }
    // The pathfinder also says "arrived" when it finds no way at all.
    if (goal.isEnd(bot.entity.position.floored())) return
  }
  throw new Error(`cannot get to the site at ${Math.floor(x)} ${Math.floor(z)}`)
}

// In a hole or up a tree, with no way to walk off: dig or pillar to the open
// ground beside the site. With `been` (cells we can walk to) it goes round to a
// side we cannot walk to. Returns false when there is no such side.
export async function climbOut(S, plan, been = null) {
  const { bot } = S
  const spots = []
  // Best: standing right beside the building, at its foot.
  const free = (x, y, z) => { const i = infoAt(bot, x, y, z); return i && !i.solid && !i.liquid }
  for (let x = plan.x0 - 1; x <= plan.x1 + 1; x++) {
    for (let z = plan.z0 - 1; z <= plan.z1 + 1; z++) {
      if (x >= plan.x0 && x <= plan.x1 && z >= plan.z0 && z <= plan.z1) continue
      const y = [plan.y0, plan.y0 + 1].find((h) => infoAt(bot, x, h - 1, z)?.solid && free(x, h, z) && free(x, h + 1, z))
      if (y !== undefined && !been?.has(key(x, y, z))) spots.push(new goals.GoalBlock(x, y, z))
    }
  }
  const [mx, mz] = [(plan.x0 + plan.x1) >> 1, (plan.z0 + plan.z1) >> 1]
  if (!spots.length) for (const [x, z] of [[plan.x0 - 4, mz], [plan.x1 + 4, mz], [mx, plan.z0 - 4], [mx, plan.z1 + 4]]) {
    for (let y = plan.y0 + 10; y > plan.y0 - 8; y--) {
      const i = infoAt(bot, x, y, z)
      if (!i || i.liquid) break
      if (i.solid && !/_leaves$|_log$/.test(i.name)) { if (!been?.has(key(x, y + 1, z))) spots.push(new goals.GoalNear(x, y + 1, z, 1)); break }
    }
  }
  if (!spots.length && been) return false
  if (!spots.length) throw new Error('stuck beside the site, with no open ground around it')
  S.log('build', 'no way to walk from here: digging a way out')
  await climb(S, new goals.GoalCompositeAny(spots), { timeout: 30000 })
  return true
}

// Dig `n` blocks of soil from the surface, a few blocks away from the site.
export async function getDirt(S, plan, n) {
  const { bot } = S
  const goal = throwawayCount(bot) + n
  const ids = SOIL.map((b) => bot.registry.blocksByName[b].id)
  const bad = new Set()
  S.log('build', `digging ${n} dirt for scaffolds`)
  for (let i = 0; i < n * 3 && throwawayCount(bot) < goal; i++) {
    check(S)
    const me = bot.entity.position
    const spot = bot.findBlocks({ matching: ids, maxDistance: 24, count: 400 })
      .filter((p) => (p.x < plan.x0 - 3 || p.x > plan.x1 + 3 || p.z < plan.z0 - 3 || p.z > plan.z1 + 3)
        && !bad.has(String(p)) && infoAt(bot, p.x, p.y + 1, p.z)?.pass && Math.abs(p.y - me.y) < 5
        && ![[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => infoAt(bot, p.x + dx, p.y, p.z + dz)?.liquid))
      .map((p) => ({ p, d: p.distanceTo(me) + (p.y < me.y - 1.5 ? 4 : 0) })).sort((a, b) => a.d - b.d)[0]?.p
    if (!spot) throw new Error(`no dirt near the site for scaffolds; carry some (${THROWAWAY.slice(0, 3).join(', ')}...)`)
    bad.add(String(spot))
    try {
      if (me.offset(0, 1.62, 0).distanceTo(spot.offset(0.5, 0.5, 0.5)) > 4) await goto(S, new GoalReach(spot, 3.5), { dig: false, place: false, timeout: 15000, tries: 1 })
      await digAt(S, spot, { reach: true })
      if (i % 4 === 3 || throwawayCount(bot) >= goal - 4) await collectDrops(S, new Vec3(spot.x, spot.y, spot.z), 6, 4000)
    } catch (err) {
      if (err instanceof Abort) throw err
    }
  }
}
