// Getting around on the surface. The block pathfinder is precise but slow and
// cannot swim well, so longer trips are planned here on a map of the loaded
// chunks (one height per column) and walked in short pieces.
//
// Ideas taken from Baritone: one search with many goals, so the cheapest one
// to reach wins and not the nearest in a straight line; costs for water,
// climbing and drops; and planning again from where we are when a piece fails.

import { check, Abort, sleep, goto, digAt, goals, dangers, waitCombat, isLog, bestTool, Vec3 } from './core.js'
import { tunnel, near as nearTo } from './tunnel.js'
import { climb, exposed } from './gather.js'

const PASS = 0
const SOLID = 1
const WATER = 2
const DANGER = 3
const LEAVES = 4
const TRUNK = 5

const isDanger = (n) => /^(lava|bubble_column|fire|soul_fire|magma_block|cactus|sweet_berry_bush|powder_snow|campfire|soul_campfire|pointed_dripstone)$/.test(n)
const isWater = (n) => /^(water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/.test(n)

let classes = null
function classTable(bot) {
  if (classes) return classes
  const reg = bot.registry
  let max = 0
  for (const b of reg.blocksArray) max = Math.max(max, b.maxStateId)
  classes = new Uint8Array(max + 1)
  for (const b of reg.blocksArray) {
    let c = b.boundingBox === 'block' ? SOLID : PASS
    if (isDanger(b.name)) c = DANGER
    else if (isWater(b.name)) c = WATER
    else if (b.name.endsWith('_leaves')) c = LEAVES
    else if (isLog(b.name) || /^(mushroom_stem|.*mushroom_block|bamboo)$/.test(b.name)) c = TRUNK
    for (let s = b.minStateId; s <= b.maxStateId; s++) classes[s] = c
  }
  return classes
}

// Height (feet level) and kind of ground for each of the 256 columns.
function chunkMap(bot, col) {
  const cls = classTable(bot)
  const y = new Int16Array(256)
  const kind = new Uint8Array(256)
  const leafy = new Uint8Array(256) // leaves where our feet or head would be
  const minY = col.minY ?? -64
  let top = col.sections.length - 1
  while (top > 0 && !(col.sections[top]?.solidBlockCount > 0)) top--
  const y0 = minY + top * 16 + 15
  const p = { x: 0, y: 0, z: 0 }
  for (p.z = 0; p.z < 16; p.z++) {
    for (p.x = 0; p.x < 16; p.x++) {
      const i = p.z * 16 + p.x
      let trunk = false
      let leaf = Infinity
      for (p.y = y0; p.y > minY; p.y--) {
        const c = cls[col.getBlockStateId(p)]
        if (c === LEAVES) leaf = p.y
        if (c === PASS || c === LEAVES) continue
        if (c === TRUNK) { trunk = true; continue }
        y[i] = p.y + 1
        kind[i] = trunk ? TRUNK : c
        leafy[i] = leaf <= p.y + 2 ? 1 : 0
        break
      }
    }
  }
  return { y, kind, leafy, at: Date.now() }
}

// { get(x, z) -> index or -1, y[], kind[] } over every loaded chunk near us.
async function surfaceMap(S, radius = 112) {
  const bot = S.bot
  S.surface ??= new Map()
  const p = bot.entity.position
  const cx = Math.floor(p.x) >> 4
  const cz = Math.floor(p.z) >> 4
  const r = radius >> 4
  let n = 0
  for (let dx = -r; dx <= r; dx++) {
    for (let dz = -r; dz <= r; dz++) {
      const k = `${cx + dx},${cz + dz}`
      const old = S.surface.get(k)
      if (old && Date.now() - old.at < (Math.abs(dx) + Math.abs(dz) < 3 ? 10000 : 120000)) continue
      const col = bot.world.getColumn(cx + dx, cz + dz)
      if (!col) continue
      S.surface.set(k, chunkMap(bot, col))
      if (++n % 4 === 0) { await sleep(0); check(S) } // keep the reflexes ticking
    }
  }
  if (S.surface.size > 1500) S.surface.clear()
  return (x, z) => {
    const m = S.surface.get(`${x >> 4},${z >> 4}`)
    if (!m) return null
    const i = (z & 15) * 16 + (x & 15)
    return { y: m.y[i], kind: m.kind[i], leafy: m.leafy[i] }
  }
}

class Heap {
  constructor() { this.k = []; this.v = [] }
  get size() { return this.k.length }
  push(k, v) {
    let i = this.k.length
    this.k.push(k); this.v.push(v)
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.k[p] <= k) break
      this.k[i] = this.k[p]; this.v[i] = this.v[p]
      i = p
    }
    this.k[i] = k; this.v[i] = v
  }
  pop() {
    const v = this.v[0]
    this.last = this.k[0]
    const k = this.k.pop()
    const w = this.v.pop()
    const n = this.k.length
    if (n) {
      let i = 0
      for (;;) {
        let c = 2 * i + 1
        if (c >= n) break
        if (c + 1 < n && this.k[c + 1] < this.k[c]) c++
        if (this.k[c] >= k) break
        this.k[i] = this.k[c]; this.v[i] = this.v[c]
        i = c
      }
      this.k[i] = k; this.v[i] = w
    }
    return v
  }
}

const STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]

// Cheapest way over the surface. goal(x, z, cell, cost) returns an extra cost
// for ending there, or null when the column is no goal. Costs are about one
// per 0.2 s. Returns { cost, path: [{x, y, z, water}] } or null.
export async function planSurface(S, goal, { radius = 112, maxCost = 1200 } = {}) {
  const bot = S.bot
  const at = await surfaceMap(S, radius)
  const x0 = Math.floor(bot.entity.position.x)
  const z0 = Math.floor(bot.entity.position.z)
  const W = radius * 2 + 1
  const cost = new Float32Array(W * W).fill(Infinity)
  const from = new Int32Array(W * W).fill(-1)
  const done = new Uint8Array(W * W)
  const cells = new Array(W * W)
  const idx = (x, z) => (z - z0 + radius) * W + (x - x0 + radius)
  const cell = (x, z, i) => (cells[i] === undefined ? (cells[i] = at(x, z)) : cells[i])
  // Water on all of the 25 blocks and more we may drift to in the fall.
  const wide = (x, z, dx, dz, y) => {
    for (let a = 0; a <= 5; a++) for (let b = -2; b <= 2; b++) {
      const c = at(x + dx * a - dz * b, z + dz * a + dx * b)
      if (c?.kind !== WATER || Math.abs(c.y - y) > 1) return false
    }
    return true
  }
  const threats = dangers(bot)
  // up to 12 a step right beside a mob, nothing at the edge of its range
  const risk = (x, y, z) => { let c = 0; for (const t of threats) { const d = Math.hypot(t.x - x, t.z - z); if (d < t.r && Math.abs(t.y - y) < 8) c += 12 * (1 - d / t.r) } return c }
  const heap = new Heap()
  const s = idx(x0, z0)
  cost[s] = 0
  heap.push(0, s)
  let best = null
  let n = 0
  while (heap.size) {
    const i = heap.pop()
    if (done[i]) continue
    done[i] = 1
    const g = cost[i]
    if (g > maxCost || best && g >= best.cost) break
    if (++n % 8000 === 0) { await sleep(0); check(S) }
    const x = (i % W) + x0 - radius
    const z = Math.floor(i / W) + z0 - radius
    const c = cell(x, z, i)
    if (!c) continue
    const extra = goal(x, z, c, g)
    if (extra !== null && (!best || g + extra < best.cost)) best = { cost: g + extra, i }
    for (const [dx, dz] of STEPS) {
      const nx = x + dx
      const nz = z + dz
      if (Math.abs(nx - x0) > radius || Math.abs(nz - z0) > radius) continue
      const j = idx(nx, nz)
      if (done[j]) continue
      const d = cell(nx, nz, j)
      if (!d || d.kind === DANGER || d.kind === TRUNK) continue
      let k = (dx && dz ? 1.45 : 1)
      const dy = d.y - c.y
      if (d.kind === WATER) k *= 2.4
      if (dy > 0 && c.kind === WATER) { if (dy > 3) continue; k += 25 + 60 * (dy - 1) } // a bank above the water line has to be dug away first
      else if (dy > 1) { if (dy > 4) continue; k += 9 * (dy - 1) } // has to dig or build its way up
      else if (dy < -3) {
        // From high up we drift past the water, and a fall costs a health point for each block over three.
        // Beside narrow water we came down on the rock: four of six leaps of twenty blocks cost 17 of
        // 20 health, and a skeleton took the rest. So far down only over a wide sheet of it.
        const sheet = d.kind === WATER && (dy >= -20) && wide(nx, nz, dx, dz, d.y)
        if (!sheet && (dy < -8 || -dy - 3 > bot.health - 6)) continue
        k += d.kind === WATER ? 1 : 4 * -dy
      }
      else if (dy) k += 0.4
      if (d.leafy) k += c.kind === WATER ? 25 : 4 // has to be cut away first
      if (S.blocked?.has(`${nx >> 2},${nz >> 2}`)) k += 30 // a piece through here failed before
      if (threats.length) k += risk(nx, d.y, nz)
      if (g + k < cost[j]) { cost[j] = g + k; from[j] = i; heap.push(g + k, j) }
    }
  }
  if (!best) return null
  const path = []
  for (let i = best.i; i !== -1; i = from[i]) {
    const x = (i % W) + x0 - radius
    const z = Math.floor(i / W) + z0 - radius
    path.push({ x, y: cells[i]?.y ?? Math.floor(bot.entity.position.y), z, water: cells[i]?.kind === WATER })
  }
  return { cost: best.cost, path: path.reverse() }
}

export const wet = (bot) => bot.entity.isInWater || isWater(bot.blockAt(bot.entity.position.floored())?.name ?? '')

// Swim along the water part of a path by hand: head up, straight at a point a
// few blocks ahead. The block pathfinder dives, and then the drowning reflex
// keeps stopping it. Ends on dry ground, or after `cells` is used up. `careful`:
// returns 'mobs' when mobs have come into the way.
async function swim(S, cells, careful = false) {
  const bot = S.bot
  const combat = bot.reflex?.combat
  const was = combat?.enabled
  if (combat) combat.enabled = false // it would steer us back to every drowned
  bot.pathfinder.setGoal(null)
  let i = 0
  let best = Infinity
  let bestAt = Date.now()
  let lookAt = 0
  let under = false
  let leap = false
  const { waterInertia } = bot.physics
  bot.swimming = true // the drowning reflex waits until the air gets low
  try {
    const last = cells[cells.length - 1]
    for (;;) {
      check(S)
      if (careful && Date.now() > lookAt) {
        lookAt = Date.now() + 500
        if (inTheWay(bot, cells, i)) return 'mobs'
      }
      const p = bot.entity.position
      // A leap from a ledge: stay over the water we leap into. Steering on for the cells
      // after it, still in the air, brought us down on the rock behind it.
      const into = cells[i]
      leap = !!into?.water && !wet(bot) && (p.y - into.y > 3 || leap && !bot.entity.onGround)
      if (leap) {
        // Where we coast to: in the air that is about nine times the speed of this tick.
        const v = bot.entity.velocity
        const on = bot.entity.onGround ? 0 : 9
        const dx = into.x + 0.5 - p.x - v.x * on
        const dz = into.z + 0.5 - p.z - v.z * on
        const off = Math.hypot(dx, dz)
        if (off < best - 0.3 || v.y < -0.3) { best = off; bestAt = Date.now() }
        if (Date.now() - bestAt > 2500) return false
        if (off > 0.1) await bot.lookAt(new Vec3(p.x + dx, p.y + 1.62, p.z + dz), true)
        bot.setControlState('sprint', false)
        bot.setControlState('jump', false)
        bot.setControlState('forward', off > 0.1)
        await sleep(20)
        continue
      }
      // furthest point of the next few that we are already close to
      for (let k = Math.min(cells.length - 1, i + 8); k >= i; k--) {
        if (Math.hypot(cells[k].x + 0.5 - p.x, cells[k].z + 0.5 - p.z) < 1.6) { i = k + 1; best = Infinity; bestAt = Date.now(); break }
      }
      if (!wet(bot) && bot.entity.onGround && (i >= cells.length || !cells[i].water)) break
      if (i >= cells.length && last.water) break
      const t = cells[Math.min(cells.length - 1, i + 2)]
      const d = Math.hypot(t.x + 0.5 - p.x, t.z + 0.5 - p.z)
      if (d < best - 0.3) { best = d; bestAt = Date.now() }
      if (Date.now() - bestAt > 2500) return false
      await bot.lookAt(new Vec3(t.x + 0.5, p.y + 1.62, t.z + 0.5), true)
      bot.setControlState('forward', true)
      // Sprinting with the head under water is twice as fast. Up in time to
      // breathe: the drowning reflex takes over at half the air.
      const air = bot.oxygenLevel ?? 20
      const deep = [1, 2, 3].every((k) => isWater(bot.blockAt(new Vec3(p.x, t.y - k, p.z).floored())?.name ?? '') && isWater(bot.blockAt(new Vec3(t.x, t.y - k, t.z))?.name ?? ''))
      under = deep && t.water && air > (under ? 12 : 18)
      const fast = under && bot.food > 6 && p.y + 1.62 < t.y - 0.2
      bot.physics.waterInertia = fast ? 0.9 : waterInertia
      bot.setControlState('sprint', fast)
      bot.setControlState('jump', !under || p.y + 1.62 < t.y - 0.6)
      await sleep(50)
    }
    for (let k = 0; k < 10 && !bot.entity.onGround && !wet(bot); k++) await sleep(50)
    return true
  } finally {
    for (const c of ['forward', 'jump', 'sprint']) bot.setControlState(c, false)
    bot.physics.waterInertia = waterInertia
    bot.swimming = false
    if (combat) combat.enabled = was
  }
}

// A mob that stands on the next part of the way, and was not there before.
function inTheWay(bot, path, i) {
  const p = bot.entity.position
  const now = dangers(bot).filter((t) => Math.hypot(t.x - p.x, t.z - p.z) > t.r * 0.6) // too late for those beside us
  return now.some((t) => path.slice(i + 1, i + 24).some((c) => Math.abs(c.y - t.y) < 8 && Math.hypot(c.x - t.x, c.z - t.z) < t.r * 0.5))
}

// Our own wall against an archer still stands round us in the water: the map shows a
// way between its blocks, and one bot swam against them for the rest of its time.
async function unwall(S) {
  const { bot } = S
  const o = bot.entity.position.floored()
  let n = 0
  for (const y of [1, 0]) for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
    const p = o.offset(x, y, z)
    if (!/^(cobblestone|cobbled_deepslate|netherrack|blackstone)$/.test(bot.blockAt(p)?.name ?? '')) continue
    try { await digAt(S, p, { reach: true }); n++ } catch (err) { if (err instanceof Abort) throw err }
  }
  if (n) S.log('survival', `${n} blocks of our own wall taken away`)
  return n > 0
}

// Follow a planned path. Returns true at the end; false when a piece failed
// (that area then costs more, so the next plan avoids it); 'mobs' when mobs
// have come into the way.
export async function followSurface(S, path, careful = false) {
  const bot = S.bot
  let i = 0
  while (i < path.length - 1 || wet(bot) && path.length > 1 && !path[path.length - 1].water) {
    check(S)
    await sleep(20) // a round must never be instant, see mine()
    const p = bot.entity.position
    // where on the path are we?
    let near = i
    let nd = Infinity
    for (let k = i; k < Math.min(path.length, i + 24); k++) {
      const d = Math.hypot(path[k].x + 0.5 - p.x, path[k].z + 0.5 - p.z)
      if (d <= nd) { nd = d; near = k }
    }
    i = near
    if (careful && inTheWay(bot, path, i)) return 'mobs'
    if (S.roamStop?.()) return 'seen'
    if (i >= path.length - 1) {
      if (!wet(bot) || path[path.length - 1].water) break
      i = path.length - 2 // beside the shore, not on it yet
    }
    let ok = false
    if (wet(bot) || path[i + 1].water) {
      let e = i + 1
      while (e < path.length - 1 && path[e].water) e++
      ok = await swim(S, path.slice(i + 1, Math.min(path.length, e + 2)), careful)
      if (ok === 'mobs') return 'mobs'
      // too high to climb out: dig the top of the bank away
      const bank = path[Math.min(path.length - 1, e)]
      if (!ok && !bank.water && Math.hypot(bank.x + 0.5 - bot.entity.position.x, bank.z + 0.5 - bot.entity.position.z) < 2.5) {
        const line = Math.min(bank.y - 1, path[Math.max(0, e - 1)].y) // feet level at the water line
        try {
          for (let y = bank.y + 1; y >= bank.y; y--) { // leaves over the bank hold us back too
            const over = new Vec3(bank.x, y, bank.z)
            if (bot.blockAt(over)?.name.endsWith('_leaves')) await digAt(S, over, { reach: true })
          }
          for (let y = bank.y - 1; y >= line; y--) await digAt(S, new Vec3(bank.x, y, bank.z), { reach: true })
          ok = await swim(S, [{ ...bank, y: line }])
        } catch (err) { if (err instanceof Abort) throw err; S.log('survival', `bank at ${bank.x} ${bank.y} ${bank.z}: ${err.message}`) }
      }
      if (ok) i = Math.min(path.length - 1, e)
    } else {
      let e = i + 1
      while (e < path.length - 1 && e - i < 14 && !path[e + 1].water) e++
      const t = path[e]
      try {
        // Sky above us, but at the bottom of a gorge or a deep pit: no path
        // search finds a way up the wall in time. Dig steps.
        const deep = t.y - bot.entity.position.y > 8
        if (deep && bestTool(bot, 'pickaxe')) await tunnel(S, (b) => nearTo(b, t, 2))
        else if (deep && !exposed(bot)) { await climb(S); return false } // the last pickaxe broke in the mine
        else await goto(S, new goals.GoalNear(t.x, t.y, t.z, e === path.length - 1 ? 1 : 2), { timeout: 20000, tries: 1, place: false })
        ok = true
        i = e
      } catch (err) { if (err instanceof Abort) throw err; S.log('survival', `piece to ${t.x} ${t.y} ${t.z} failed: ${err.message}`) }
    }
    if (!ok) {
      if (wet(bot) || path[i + 1].water) S.log('survival', `swim stopped at ${bot.entity.position.floored()}, next ${JSON.stringify(path.slice(i, i + 3))}`)
      if (wet(bot) && await unwall(S)) return false // plan anew from here
      S.blocked ??= new Set()
      for (const c of path.slice(i + 1, i + 8)) S.blocked.add(`${c.x >> 2},${c.z >> 2}`)
      return false
    }
  }
  return true
}

// Plan and go, planning again when a piece fails. Returns the cell we ended
// at, or null when there is no such place in the loaded area.
export async function travel(S, goal, { tries = 5, what = 'target', ...opts } = {}) {
  let detours = 0
  let up = false
  for (let t = 0; t < tries; t++) {
    check(S)
    await waitCombat(S)
    const r = await planSurface(S, goal, opts)
    if (!r) return null
    // The plan is for the surface. From a mine under the sea it began with a swim
    // a hundred blocks above our head, and we swam against the rock for an hour.
    if (!up && !wet(S.bot) && r.path[0].y - S.bot.entity.position.y > 8 && !exposed(S.bot)) {
      up = true
      t--
      await climb(S)
      continue
    }
    const end = r.path[r.path.length - 1]
    if (r.path.length > 12) S.log('survival', `heading for ${what} at ${end.x} ${end.y} ${end.z}: ${r.path.length} steps, ${r.path.filter((c) => c.water).length} through water`)
    const ok = await followSurface(S, r.path, detours < 8)
    if (ok === 'mobs') { detours++; t--; continue }
    if (ok) return end
  }
  throw new Error(`stuck: could not reach ${what}`)
}

const dry = (c) => c.kind === SOLID

// Nearest dry ground that is not one block from the water. False when there is
// no land in sight.
export async function toLand(S) {
  if (!wet(S.bot)) return true
  const end = await travel(S, (x, z, c) => (dry(c) ? 0 : null), { what: 'land' })
  return !!end && !wet(S.bot)
}

// Walk to the cheapest column within `reach` (horizontally) of one of the
// points (trees). Returns false when none can be reached.
export async function travelToAny(S, points, { reach = 3, what = 'target' } = {}) {
  const near = new Map()
  for (const p of points) {
    for (let dx = -reach; dx <= reach; dx++) for (let dz = -reach; dz <= reach; dz++) {
      const k = `${p.x + dx},${p.z + dz}`
      if (!near.has(k) || near.get(k) > p.y) near.set(k, p.y)
    }
  }
  const end = await travel(S, (x, z, c) => {
    const y = near.get(`${x},${z}`)
    if (y === undefined || !dry(c) || Math.abs(y - c.y) > 6) return null
    return 2 * Math.max(0, y - c.y - 3)
  }, { what })
  return !!end
}

const WOODED = /forest|taiga|jungle|savanna|swamp|grove|plains|meadow/
const BARREN = /pale_garden|ocean|snowy_plains|ice|beach|shore|desert|badlands|mushroom/
// Nothing there for an empty-handed player: a cost for going there.
function barren(bot, x, y, z, like, cost) {
  const name = bot.biomeNames?.[bot.world.getBiome(new Vec3(x, y, z))]
  if (like) return !name || like.test(name) ? 0 : cost
  return !name ? 0 : BARREN.test(name) ? 60 : WOODED.test(name) ? 0 : 30
}

// Go somewhere we have not been: the cheapest place about `dist` blocks away
// that is not near an earlier stop. Land is much cheaper than water, places
// with trees are cheaper than ice, and away from where we began is cheaper
// than back: on an ocean only a steady course finds the shore.
// `sight`: we look for a place and see this far, so ground that near to an earlier stop shows nothing new.
export async function roam(S, dist = 80, like = null, cost = 25, sight = dist * 1.2) {
  const bot = S.bot
  S.roamed ??= []
  S.roamed.push(bot.entity.position.clone())
  const o = bot.entity.position.clone()
  const start = S.roamed[0]
  const reached = Math.hypot(o.x - start.x, o.z - start.z) + dist * 1.5
  // At sea any shore will do, also one close by.
  for (const d of wet(bot) ? [dist * 0.3] : [dist, dist * 0.6, dist * 0.3]) {
    const end = await travel(S, (x, z, c) => {
      const far = Math.hypot(x - o.x, z - o.z)
      if (far < d) return null
      let extra = (c.kind === WATER ? 400 : 0) + barren(bot, x, c.y, z, like, cost)
      if (S.roamed.length > 1) extra += Math.max(0, reached - Math.hypot(x - start.x, z - start.z)) * 0.8
      for (const r of S.roamed) extra += Math.max(0, sight - Math.hypot(x - r.x, z - r.z)) * 2
      return extra
    }, { what: 'new ground', tries: 3 })
    if (end) return true
  }
  return false
}

// Feet-level ground of a column, from the map.
export async function groundAt(S, x, z) {
  return (await surfaceMap(S, 16))(x, z)
}

// Candidate columns for a burrow, cheapest first; see burrow in gather.js.
export async function columnsNear(S, r) {
  const at = await surfaceMap(S, 48)
  const me = S.bot.entity.position.floored()
  const out = []
  for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
    const c = at(me.x + dx, me.z + dz)
    if (c && c.kind === SOLID && Math.abs(c.y - me.y) <= 6) out.push(new Vec3(me.x + dx, c.y, me.z + dz))
  }
  return out.sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
}
