// Getting to the site and getting dirt for scaffolds and holes.

import { Vec3 } from 'vec3'
import { Abort, check, goto, digAt, collectDrops, GoalReach, goals } from '../survival/core.js'
import { THROWAWAY, throwawayCount } from '../mobility/movements.js'
import { travel } from '../mobility/travel.js'
import { infoAt, key } from './walk.js'

const SOIL = ['dirt', 'grass_block', 'coarse_dirt', 'podzol']
const ROCK = ['netherrack', 'stone', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff', 'blackstone'] // gives nothing without a pickaxe
const JUNK = /^(rotten_flesh|spider_eye|poisonous_potato|gravel|leaf_litter|feather|ink_sac|egg|brown_egg|blue_egg)$|_(sapling|seeds|dye)$/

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

// Room in the bag for scaffold blocks: true, 'made' when something had to go
// for it, or false. Never throws away what the plan needs.
async function makeRoom(S) {
  const { bot } = S
  const items = bot.inventory.items()
  const part = (names) => items.some((i) => names.includes(i.name) && i.count < i.stackSize)
  if (bot.inventory.emptySlotCount() || part(['dirt'])) return true
  const mine = items.filter((i) => !S.wanted.has(i.name))
  const seen = new Set()
  const out = mine.find((i) => JUNK.test(i.name))
    // a second sword or bow is dead weight, a second pickaxe is not
    ?? mine.find((i) => i.stackSize === 1 && !/_pickaxe$|bucket|potion|totem|enchanted_book|_bed$|shulker_box$/.test(i.name) && (seen.has(i.name) || !seen.add(i.name)))
  if (!out) return part(THROWAWAY)
  S.log('build', `throwing away ${out.count} ${out.name} to make room for scaffold blocks`)
  try { await bot.tossStack(out) } catch {}
  return 'made'
}

// The nearest of these blocks with open air on top, a few blocks away from the
// site and not beside a liquid.
function surface(bot, plan, names, bad) {
  const me = bot.entity.position
  const o = me.floored()
  let best = null
  for (let x = o.x - 24; x <= o.x + 24; x++) {
    for (let z = o.z - 24; z <= o.z + 24; z++) {
      if (x >= plan.x0 - 3 && x <= plan.x1 + 3 && z >= plan.z0 - 3 && z <= plan.z1 + 3) continue
      for (let y = o.y - 4; y <= o.y + 4; y++) {
        const d = me.distanceTo(new Vec3(x, y, z)) + (y < me.y - 1.5 ? 4 : 0)
        if (d > 24 || best && d >= best.d || !names.includes(infoAt(bot, x, y, z)?.name) || !infoAt(bot, x, y + 1, z)?.pass || bad.has(`(${x}, ${y}, ${z})`)) continue
        if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => infoAt(bot, x + dx, y, z + dz)?.liquid)) continue
        best = { p: new Vec3(x, y, z), d }
      }
    }
  }
  return best?.p ?? null
}

// Dig `n` blocks of soil from the surface, a few blocks away from the site.
// Rock will do where there is no soil and we have a pickaxe.
export async function getDirt(S, plan, n) {
  const { bot } = S
  const had = throwawayCount(bot)
  const goal = had + n
  let most = had
  let dry = 0 // blocks dug since the last one that reached the bag
  const kinds = bot.inventory.items().some((i) => i.name.endsWith('_pickaxe')) ? [SOIL, ROCK] : [SOIL]
  const bad = new Set()
  S.log('build', `digging ${n} dirt for scaffolds`)
  for (let i = 0; i < n * 3 && throwawayCount(bot) < goal; i++) {
    check(S)
    if (throwawayCount(bot) > most) { most = throwawayCount(bot); dry = 0 }
    const room = await makeRoom(S)
    if (!room || dry > 8) {
      if (most > had) return
      throw new Error(room ? 'the blocks dug for scaffolds do not reach the bag' : 'the bag is full: no room for scaffold blocks')
    }
    const me = bot.entity.position
    const spot = kinds.reduce((p, names) => p ?? surface(bot, plan, names, bad), null)
    if (!spot) throw new Error(`no dirt near the site for scaffolds; carry some (${THROWAWAY.slice(0, 3).join(', ')}...)`)
    bad.add(String(spot))
    try {
      if (me.offset(0, 1.62, 0).distanceTo(spot.offset(0.5, 0.5, 0.5)) > 4) await goto(S, new GoalReach(spot, 3.5), { dig: false, place: false, timeout: 15000, tries: 1 })
      await digAt(S, spot, { reach: true })
      dry++
      if (room === 'made' || i % 4 === 3 || dry % 4 === 0 || throwawayCount(bot) >= goal - 4) await collectDrops(S, new Vec3(spot.x, spot.y, spot.z), 6, 4000)
    } catch (err) {
      if (err instanceof Abort) throw err
    }
  }
}
