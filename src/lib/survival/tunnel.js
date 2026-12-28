// Fast digging. Plans a 1x2 tunnel over the loaded chunks and digs it without
// stopping: the next block is dug while the bot still walks up to it.
//
// The server sends every block in range, so the plan knows what is behind the
// stone. Two rules follow from that:
//  - never open a block that touches lava or water;
//  - never dig straight down unless the landing is known to be solid ground.

import { Abort, check, sleep, waitCombat, equipFor, mealOver, attacker, count, cobbleCount, findItem, tierOf, placeAt, dropJunk, bestTool, digAt, collectDrops, liquidNear, Vec3 } from './core.js'
import { toolUpkeep, trail } from './extra.js'
import { ensurePickaxe } from './gather.js'

const AIR = 0
const DIG = 1
const LAVA = 2
const WATER = 3
const WALL = 4 // cannot be dug, or must not be
const HURTS = 5 // stand on it or in it and it hurts
const MAGMA = 6 // burns who walks on it, not who sneaks
const FLAMES = 7 // one blow puts them out

const FALLS = /^(gravel|sand|red_sand|suspicious_.*|.*concrete_powder|pointed_dripstone)$/
const FIRE = /^(soul_)?fire$/
const HURT = /^(cactus|sweet_berry_bush|campfire|soul_campfire|powder_snow|wither_rose|cobweb|tripwire|\w+_pressure_plate)$/
// Angers piglins, spawns mobs, or explodes.
const KEEP = /^(spawner|trial_spawner|vault|chest|trapped_chest|barrel|gilded_blackstone|gold_block|infested_.*|sculk.*|tnt|crafting_table|furnace|bookshelf|enchanting_table|nether_portal|obsidian|crying_obsidian|budding_amethyst|.*_bed|.*shulker_box)$/
const SPEED = [2, 4, 6, 8, 9] // by tier, wooden to netherite

let table = null
function classes(bot) {
  if (table) return table
  const reg = bot.registry
  let max = 0
  for (const b of reg.blocksArray) max = Math.max(max, b.maxStateId)
  const kind = new Uint8Array(max + 1)
  const falls = new Uint8Array(max + 1)
  const hard = new Float32Array(max + 1)
  const tool = new Uint8Array(max + 1) // 1 pickaxe, 2 shovel, 3 axe
  for (const b of reg.blocksArray) {
    let k = b.boundingBox === 'block' ? DIG : AIR
    if (b.name === 'lava') k = LAVA
    else if (/^(water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/.test(b.name)) k = WATER
    else if (FIRE.test(b.name)) k = FLAMES
    else if (HURT.test(b.name)) k = HURTS
    else if (b.name === 'magma_block') k = MAGMA
    else if (KEEP.test(b.name)) k = b.boundingBox === 'block' ? WALL : HURTS // a sculk vein is no floor
    else if (k === DIG && !(b.hardness >= 0)) k = WALL
    const m = String(b.material)
    const t = /pickaxe|incorrect_for/.test(m) ? 1 : /shovel/.test(m) ? 2 : /mineable\/axe/.test(m) ? 3 : 0
    for (let s = b.minStateId; s <= b.maxStateId; s++) {
      kind[s] = k
      falls[s] = FALLS.test(b.name) ? 1 : 0
      hard[s] = b.hardness ?? 0
      tool[s] = t
    }
  }
  table = { kind, falls, hard, tool }
  return table
}

// Reads block states fast; unloaded or outside the world is null.
function reader(bot) {
  const cols = new Map()
  const p = { x: 0, y: 0, z: 0 }
  const minY = bot.game.minY ?? -64
  const maxY = minY + (bot.game.height ?? 384)
  return (x, y, z) => {
    if (y < minY || y >= maxY) return -1
    const k = (x >> 4) * 65536 + (z >> 4)
    let c = cols.get(k)
    if (c === undefined) cols.set(k, c = bot.world.getColumn(x >> 4, z >> 4) ?? null)
    if (!c) return -1
    p.x = x & 15
    p.y = y
    p.z = z & 15
    return c.getBlockStateId(p)
  }
}

// Ticks to dig one block with what we carry.
function digTicks(bot) {
  const { hard, tool } = classes(bot)
  const best = { 1: 0, 2: 0, 3: 0 }
  for (const it of bot.inventory.items()) {
    const k = it.name.endsWith('_pickaxe') ? 1 : it.name.endsWith('_shovel') ? 2 : it.name.endsWith('_axe') ? 3 : 0
    if (k) best[k] = Math.max(best[k], SPEED[tierOf(it.name)] ?? 2)
  }
  return (s) => {
    const h = hard[s]
    if (h === 0) return 1
    const v = best[tool[s]] || 1
    const slow = tool[s] === 1 && !best[1] ? 100 : 30
    return Math.max(1, Math.ceil(h * slow / v))
  }
}

// One number per block, unique within two million blocks of the middle.
const key = (x, y, z) => (x + 2097152) * 4194304 + (z + 2097152) + (y + 64) * 17592186044416

class Heap {
  constructor() { this.a = [] }
  get size() { return this.a.length }
  push(n) {
    const a = this.a
    let i = a.push(n) - 1
    while (i > 0) { const p = (i - 1) >> 1; if (a[p].f <= n.f) break; a[i] = a[p]; i = p }
    a[i] = n
  }
  pop() {
    const a = this.a
    const top = a[0]
    const n = a.pop()
    if (a.length) {
      let i = 0
      for (;;) {
        let c = 2 * i + 1
        if (c >= a.length) break
        if (c + 1 < a.length && a[c + 1].f < a[c].f) c++
        if (a[c].f >= n.f) break
        a[i] = a[c]
        i = c
      }
      a[i] = n
    }
    return top
  }
}

const SIX = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]
const FOUR = [[1, 0], [-1, 0], [0, 1], [0, -1]]

// Sculk sensors and shriekers hear steps and digging up to eight blocks away,
// and call a warden.
export function ears(bot) {
  const ids = ['sculk_sensor', 'calibrated_sculk_sensor', 'sculk_shrieker'].map((n) => bot.registry.blocksByName[n]?.id)
  return bot.findBlocks({ matching: ids.filter((i) => i !== undefined), maxDistance: 64, count: 100 })
}

// The cell our feet are in. On soul sand, mud or a slab they are inside the block
// we stand on: the cell above it counts then.
export function feet(bot) {
  const p = bot.entity.position
  const c = p.offset(0, 0.1, 0).floored()
  return p.y - c.y > 0.4 && bot.blockAt(c)?.boundingBox === 'block' ? c.offset(0, 1, 0) : c
}

export const heard = (list, x, y, z) => list.some((e) => Math.hypot(e.x - x, e.y - y, e.z - z) < 10)

// goal: { end(x, y, z), h(x, y, z) in ticks }.
// hide: stay in closed rock. Open rooms, and blocks with a room behind them,
// cost extra, so nothing sees us and nothing walks in. Always on in the Nether.
// Returns { steps: [{ x, y, z, clear: [[x, y, z]...] }], cost } or null.
export async function plan(S, goal, { maxNodes = 200000, weight = 1, strict = false, hide = /nether/.test(S.bot.game.dimension) } = {}) {
  const bot = S.bot
  const { kind, falls } = classes(bot)
  const at = reader(bot)
  // In the overworld a cave is only a little worse than closed rock.
  // Strict: never through a room, never a hole into one.
  const [inRoom, byRoom] = strict ? [Infinity, Infinity] : hide ? [150, 40] : [15, 4]
  const ticks = digTicks(bot)
  const listeners = hide ? [] : ears(bot)
  // where the heavy ones stand now
  const posts = hide ? Object.values(bot.entities).filter((e) => e.isValid && GUARD.test(e.name ?? '')).map((e) => e.position) : []
  const stones = count(bot, (n) => FILL.includes(n))
  // Cost to make a cell free, Infinity when it must stay closed.
  const memo = new Map()
  const ours = S.dug ??= new Set() // our own tunnels are no rooms
  const room = (x, y, z, s) => kind[s] === AIR && !ours.has(key(x, y, z))
  const open = (x, y, z) => {
    const s = at(x, y, z)
    if (s < 0) return Infinity
    const k = kind[s]
    if (k === AIR) {
      const b = at(x, y - 1, z)
      return (b >= 0 && kind[b] === LAVA ? 60 : 0) + (!ours.has(key(x, y, z)) ? inRoom : 0)
    }
    // On netherrack a fire never goes out. Taken for a wall, one on each side of
    // the portal shuts us out for good.
    if (k === FLAMES) return 20 + (!ours.has(key(x, y, z)) ? inRoom : 0)
    if (k !== DIG) return Infinity
    if (S.keep?.(new Vec3(x, y, z))) return Infinity
    let c = ticks(s) + 1.5
    for (const [dx, dy, dz] of SIX) {
      const n = at(x + dx, y + dy, z + dz)
      if (n < 0) return Infinity
      const nk = kind[n]
      if (nk === LAVA || nk === WATER) return Infinity
      if (room(x + dx, y + dy, z + dz, n)) c += byRoom
    }
    // What is loose above comes down too, and leaves its place open to
    // whatever is beside it or on top. Too tall a pile never ends.
    for (let i = 1; ; i++) {
      const u = at(x, y + i, z)
      if (u < 0 || !falls[u]) break
      if (i > 11) return Infinity
      for (const [dx, dy, dz] of SIX) {
        const nk = kind[at(x + dx, y + i + dy, z + dz)]
        if (nk === LAVA || nk === WATER) return Infinity
      }
      c += ticks(u) + 8
    }
    return c
  }
  const cost = (x, y, z) => {
    const k = key(x, y, z)
    let c = memo.get(k)
    if (c === undefined) {
      c = open(x, y, z) + (listeners.length && heard(listeners, x, y, z) ? 200 : 0)
      if (posts.length && c < Infinity && posts.some((e) => Math.abs(e.y - y) < 3 && Math.hypot(e.x - x - 0.5, e.z - z - 0.5) < 6) &&
        [[0, 0, 0], ...SIX].some(([dx, dy, dz]) => room(x + dx, y + dy, z + dz, at(x + dx, y + dy, z + dz)))) c += 300
      memo.set(k, c)
    }
    return c
  }
  // Gravel can hang over lava or a cave until something next to it changes:
  // it is a floor only when the pile stands on something.
  const floor = (x, y, z) => {
    let s = at(x, y, z)
    while (s >= 0 && falls[s]) s = at(x, --y, z)
    return s >= 0 && (kind[s] === DIG || kind[s] === WALL)
  }
  const me = feet(bot)
  const start = { x: me.x, y: me.y, z: me.z, g: 0, from: null, clear: [], laid: 0 }
  start.f = weight * goal.h(start.x, start.y, start.z)
  const best = new Map([[key(start.x, start.y, start.z), 0]])
  const heap = new Heap()
  if (S.dug.size === 0) { ours.add(key(start.x, start.y, start.z)); ours.add(key(start.x, start.y + 1, start.z)) }
  heap.push(start)
  let n = 0
  while (heap.size) {
    const c = heap.pop()
    if (c.g > best.get(key(c.x, c.y, c.z))) continue
    if (goal.end(c.x, c.y, c.z)) {
      const steps = []
      for (let k = c; k.from; k = k.from) steps.push({ x: k.x, y: k.y, z: k.z, clear: k.clear, how: k.how })
      steps.reverse()
      // A step up opens the roof over our own head. With something loose on it,
      // take it out from the cell before, or the pile buries us.
      for (let i = 1; i < steps.length; i++) {
        const roof = steps[i].clear[0]
        if (steps[i].y > steps[i - 1].y && falls[at(roof[0], roof[1] + 1, roof[2])]) steps[i - 1].clear.unshift(roof)
      }
      return { steps, cost: c.g, nodes: n }
    }
    if (++n > maxNodes) break
    if (n % 3000 === 0) { await sleep(0); check(S) } // keep the reflexes ticking
    const { x, y, z } = c
    const add = (nx, ny, nz, k, clear, how = null) => {
      if (!(k < Infinity)) return
      const g = c.g + k
      const id = key(nx, ny, nz)
      if (g >= (best.get(id) ?? Infinity)) return
      best.set(id, g)
      heap.push({ x: nx, y: ny, z: nz, g, f: g + weight * goal.h(nx, ny, nz), from: c, clear, how, laid: c.laid + (how && how !== 'hot' ? 1 : 0) })
    }
    // On top of an enchanting table a jump is too low, and a click opens a menu
    // instead of placing a block: off it first.
    const firm = !MENU.test(bot.registry.blocksByStateId[at(x, y - 1, z)]?.name ?? '')
    for (const [dx, dz] of FOUR) {
      const a = x + dx
      const b = z + dz
      const head = cost(a, y + 1, b)
      if (head === Infinity) continue
      const feet = cost(a, y, b)
      if (feet < Infinity) {
        if (floor(a, y - 1, b)) add(a, y, b, 4 + head + feet, [[a, y + 1, b], [a, y, b]])
        else if (kind[at(a, y - 1, b)] === MAGMA) add(a, y, b, 40 + head + feet, [[a, y + 1, b], [a, y, b]], 'hot')
        else {
          // a step or a drop of up to three blocks
          const low = cost(a, y - 1, b)
          if (low < Infinity && floor(a, y - 2, b)) add(a, y - 1, b, 6 + head + feet + low, [[a, y + 1, b], [a, y, b], [a, y - 1, b]])
          else for (let d = 2; d <= 3; d++) {
            const s = at(a, y - d, b)
            if (s < 0 || kind[s] !== AIR) break
            if (low < Infinity && kind[at(a, y - 1, b)] === AIR && floor(a, y - d - 1, b)) { add(a, y - d, b, 6 + 2 * d + head + feet, [[a, y + 1, b], [a, y, b]]); break }
          }
        }
        // Over a gap or lava on a block of our own: dear, for when nothing else goes.
        if (c.laid < stones && (c.how || floor(x, y - 1, z)) && [AIR, LAVA, WATER].includes(kind[at(a, y - 1, b)])) add(a, y, b, 60 + head + feet, [[a, y + 1, b], [a, y, b]], 'lay')
        if (floor(a, y - 1, b)) {
          const low = cost(a, y - 1, b)
          if (low < Infinity && floor(a, y - 2, b)) add(a, y - 1, b, 6 + head + feet + low, [[a, y + 1, b], [a, y, b], [a, y - 1, b]])
        }
      }
      // Where we stand now the roof cannot be opened from beside: with two loose
      // blocks on it, the second one falls on our head. One cell aside first.
      const buried = !c.from && kind[at(x, y + 2, z)] === DIG && falls[at(x, y + 3, z)] && falls[at(x, y + 4, z)]
      if (!buried && firm && floor(a, y, b)) {
        const roof = cost(x, y + 2, z)
        const over = cost(a, y + 2, b)
        if (roof < Infinity && over < Infinity) add(a, y + 1, b, 8 + roof + over + head, [[x, y + 2, z], [a, y + 2, b], [a, y + 1, b]])
      }
    }
    // Straight up, on a block we put under us: half the digging of a stair.
    if (firm && c.laid < stones && floor(x, y - 1, z) && !falls[at(x, y + 3, z)]) {
      const roof = cost(x, y + 2, z)
      if (roof < Infinity) add(x, y + 1, z, 14 + roof, [[x, y + 2, z]], 'rise')
    }
    // straight down, only onto ground we know
    const down = cost(x, y - 1, z)
    if (down < Infinity) {
      for (let d = 1; d <= 3; d++) {
        if (floor(x, y - d - 1, z)) { add(x, y - d, z, 4 + down + d, [[x, y - 1, z]]); break }
        const s = at(x, y - d - 1, z)
        if (s < 0 || kind[s] !== AIR) break
      }
    }
  }
  if (process.env.DEBUG_TUNNEL) S.log('tunnel', `no plan after ${n} nodes from ${start.x} ${start.y} ${start.z}, below: ${[0, 1, 2, 3].map((d) => at(start.x, start.y - d, start.z) + ':' + kind[at(start.x, start.y - d, start.z)])}`)
  return null
}

// ---------- goals ----------

// About what one block of way costs through the common stone here.
function pace(bot) {
  const t = digTicks(bot)
  const name = /nether/.test(bot.game.dimension) ? 'netherrack' : bot.entity.position.y < 0 ? 'deepslate' : 'stone'
  const one = t(bot.registry.blocksByName[name].defaultState) + 1.5
  return { side: 4 + one * 1.6, down: 5 + one, up: 6 + one * 2 }
}

// Next to any of the blocks, so that it can be dug from there.
export function nextTo(bot, blocks) {
  const p = pace(bot)
  return {
    end: (x, y, z) => blocks.some((b) => {
      const h = Math.abs(b.x - x) + Math.abs(b.z - z)
      const dy = b.y - y
      return h === 1 && (dy === 0 || dy === 1) || h === 0 && dy === 2
    }),
    h: (x, y, z) => {
      let m = Infinity
      for (const b of blocks) {
        const h = Math.max(0, Math.abs(b.x - x) + Math.abs(b.z - z) - 1)
        const dy = b.y - y
        // a stair step goes one down and one sideways at once
        m = Math.min(m, h * p.side + (dy < 0 ? Math.max(0, -dy) * p.down : Math.max(0, dy - 1) * p.up * 0.6))
      }
      return m
    },
  }
}
export function downTo(bot, y1) {
  const p = pace(bot)
  return { end: (x, y) => y <= y1, h: (x, y) => Math.max(0, y - y1) * p.down }
}
// Up to where `done` says so, which is open sky. Few surfaces lie below the sea.
export function toSky(bot, done) {
  const p = pace(bot)
  return { end: (x, y, z) => done(new Vec3(x, y, z)), h: (x, y) => Math.max(0, 63 - y) * p.up * 0.6 }
}
export function near(bot, b, r = 2) {
  const p = pace(bot)
  return {
    end: (x, y, z) => Math.abs(b.x - x) + Math.abs(b.z - z) <= r && (b.y === undefined || Math.abs(b.y - y) <= r),
    h: (x, y, z) => Math.max(0, Math.abs(b.x - x) + Math.abs(b.z - z) - r) * p.side + (b.y === undefined ? 0 : Math.max(0, Math.abs(b.y - y) - r) * p.down),
  }
}

// How far it is to the cells in `ends` from everywhere round about, all in closed rock: lava
// and rooms are walls. The search pulls straight toward its goal: from under a lava sea it
// fills all the rock below a bastion and never finds the shore. With these distances to go by
// it takes the way round at once. (Through the rooms as well it killed us: hoglins and piglins.)
// Returns h(x, y, z) in ticks, or null when no such way leads to us.
export async function distances(S, ends, pad = 64) {
  const bot = S.bot
  const { kind } = classes(bot)
  const at = reader(bot)
  const me = feet(bot)
  const p = ends[0]
  const x0 = Math.min(me.x, p.x) - pad, z0 = Math.min(me.z, p.z) - pad
  const w = Math.abs(me.x - p.x) + 2 * pad + 1, l = Math.abs(me.z - p.z) + 2 * pad + 1
  const y0 = Math.max((bot.game.minY ?? 0) + 1, Math.min(me.y, p.y) - 24)
  const t = Math.min((bot.game.minY ?? 0) + (bot.game.height ?? 256) - 2, Math.max(me.y, p.y) + 48) - y0 + 1
  const layer = w * l
  // 1 rock or our own tunnel, 2 what must stay behind rock, 3 cannot be dug; read when asked for
  const cell = new Uint8Array(layer * t)
  const look = (j) => {
    if (cell[j]) return cell[j]
    const x = j % w + x0, z = Math.floor(j / w) % l + z0, y = Math.floor(j / layer) + y0
    const s = at(x, y, z)
    const k = s < 0 ? LAVA : kind[s]
    return (cell[j] = k === DIG || k === AIR && S.dug?.has(key(x, y, z)) ? 1 : k === AIR || k === LAVA || k === WATER ? 2 : 3)
  }
  const SIDE = [1, -1, w, -w, layer, -layer]
  const inside = (j, d) => {
    const n = j + d
    if (n < 0 || n >= cell.length) return -1
    if ((d === 1 && n % w === 0) || (d === -1 && j % w === 0)) return -1
    if (d === w || d === -w) return Math.floor(n / layer) === Math.floor(j / layer) ? n : -1
    return n
  }
  const shut = (j) => look(j) !== 1 || SIDE.some((d) => { const n = inside(j, d); return n < 0 || look(n) === 2 })
  const index = (x, y, z) => (x < x0 || z < z0 || y < y0 || x >= x0 + w || z >= z0 + l || y >= y0 + t ? -1 : (y - y0) * layer + (z - z0) * w + x - x0)
  const far = new Uint16Array(cell.length).fill(65535)
  const goal = index(me.x, me.y, me.z)
  let list = ends.map((e) => index(e.x, e.y, e.z)).filter((j) => j >= 0 && !shut(j))
  for (const j of list) far[j] = 0
  let done = 0
  let d = 0
  for (; list.length && far[goal] === 65535; d++) {
    const next = []
    for (const j of list) {
      if (++done % 20000 === 0) { await sleep(0); check(S) }
      for (const s of SIDE) {
        const n = inside(j, s)
        if (n < 0 || far[n] !== 65535 || n !== goal && shut(n)) continue
        far[n] = d + 1
        next.push(n)
      }
    }
    list = next
  }
  if (far[goal] === 65535) return null
  const one = pace(bot).side
  return (x, y, z) => { const j = index(x, y, z); return Math.min(j < 0 ? d : far[j], d) * one }
}

// ---------- digging it ----------

const free = (b) => !!b && b.boundingBox === 'empty' && b.name !== 'lava' && b.name !== 'water'
const clear = (b) => free(b) && !FIRE.test(b.name)
const wetOrHot = (b) => !b || b.name === 'lava' || b.name === 'water'

// Dig and walk the steps. Returns true at the end, false when the plan no
// longer fits (blocks fell, a fight moved us): plan again then.
async function follow(S, steps) {
  const bot = S.bot
  const me = () => bot.entity.position
  let goalStep = -1 // walk towards this one
  let done = -1 // reached
  const reached = (s) => {
    const p = me()
    return Math.abs(p.x - s.x - 0.5) < 0.35 && Math.abs(p.z - s.z - 0.5) < 0.35 && Math.abs(p.y - s.y) < 0.2 && bot.entity.onGround
  }
  const stop = () => { for (const c of ['forward', 'jump', 'sprint']) bot.setControlState(c, false) }
  let rising = false
  let low = false // sneaking over magma
  const duck = (on) => { if (on !== low) { low = on; bot.setControlState('sneak', on) } }
  // Off the middle our shoulders are under the next column, and the jump ends there.
  const centre = async (s) => {
    const off = () => Math.max(Math.abs(s.x + 0.5 - me().x), Math.abs(s.z + 0.5 - me().z))
    if (off() < 0.18) return
    bot.setControlState('sneak', true)
    for (let i = 0; i < 40 && off() >= 0.12; i++) {
      await bot.look(Math.atan2(me().x - s.x - 0.5, me().z - s.z - 0.5), 0, true)
      bot.setControlState('forward', true)
      await sleep(25)
    }
    bot.setControlState('forward', false)
    bot.setControlState('sneak', false)
    await sleep(100)
  }
  // Jump and put a block under our feet.
  const rise = async (s) => {
    const item = findItem(bot, (n) => FILL.includes(n))
    const below = bot.blockAt(new Vec3(s.x, s.y - 2, s.z))
    if (!item || below?.boundingBox !== 'block' || attacker(bot)) return false
    await mealOver(S)
    rising = true
    bot.handBusy = true
    try {
      stop()
      await centre(s)
      await bot.equip(item, 'hand')
      await bot.look(bot.entity.yaw, -Math.PI / 2, true)
      for (let i = 0; i < 20 && !bot.entity.onGround; i++) await sleep(20)
      bot.setControlState('jump', true)
      for (let i = 0; i < 20 && me().y < s.y + 0.02; i++) await sleep(20)
      if (me().y > s.y) await bot.placeBlock(below, new Vec3(0, 1, 0)).catch(() => {})
      bot.setControlState('jump', false)
      for (let i = 0; i < 25 && !bot.entity.onGround; i++) await sleep(20)
      return bot.entity.onGround && Math.abs(me().y - s.y) < 0.2
    } finally { bot.setControlState('jump', false); bot.handBusy = false; rising = false }
  }
  // Put the ground of the next cell down, from the one before it.
  const lay = async (s) => {
    const p = new Vec3(s.x, s.y - 1, s.z)
    const item = FILL.find((n) => count(bot, n))
    if (bot.blockAt(p)?.boundingBox === 'block') return true
    if (!item || attacker(bot) || bot.hazard) return false
    try { await placeAt(S, item, p) } catch (err) { if (err instanceof Abort) throw err; return false }
    return true
  }
  const drive = () => {
    if (rising || bot.hazard || bot.reflex?.combat?.target) return
    while (done < goalStep && reached(steps[done + 1])) done++
    // passing through: the next cell counts as soon as we are in it
    while (done + 1 < goalStep && steps[done + 1].y === steps[done + 2].y) {
      const p = me()
      const s = steps[done + 1]
      if (Math.floor(p.x) !== s.x || Math.floor(p.z) !== s.z || Math.abs(p.y - s.y) > 0.2) break
      const t = steps[done + 2]
      const off = t.x === s.x ? Math.abs(p.x - s.x - 0.5) : Math.abs(p.z - s.z - 0.5)
      if (off > 0.2) break // centre first, or we scrape along the corner
      done++
    }
    const t = steps[Math.min(done + 1, goalStep)]
    if (!t || done >= goalStep && reached(t)) { stop(); return }
    const p = me()
    duck(t.how === 'hot' || steps[done]?.how === 'hot' && t.y >= p.y - 0.5)
    const dx = t.x + 0.5 - p.x
    const dz = t.z + 0.5 - p.z
    const d = Math.hypot(dx, dz)
    if (d < 0.12) { bot.setControlState('forward', false); bot.setControlState('sprint', false); return }
    bot.look(Math.atan2(-dx, -dz), t.y < p.y - 0.5 ? -0.6 : 0, true)
    bot.setControlState('forward', true)
    bot.setControlState('sprint', d > 1.2 && t.y === Math.floor(p.y + 0.1))
    bot.setControlState('jump', t.y > p.y + 0.5 && d < 1.3)
  }
  const cut = (why) => { S.cut = why; return false }
  const way = new Set(steps.flatMap((s) => [...s.clear, [s.x, s.y, s.z], [s.x, s.y + 1, s.z]].map((c) => key(...c))))
  bot.on('physicsTick', drive)
  try {
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]
      const prev = steps[i - 1]
      const flat = !prev || s.y === prev.y
      // Digging is five times slower in the air, so stand still for a step up
      // or down; on the level the walking goes on.
      const eye = () => me().offset(0, 1.62, 0)
      const inReach = () => s.clear.every(([x, y, z]) => eye().distanceTo(new Vec3(x + 0.5, y + 0.5, z + 0.5)) < 4.4)
      let t0 = Date.now()
      while (flat && s.how !== 'lay' ? !inReach() || !bot.entity.onGround : done < i - 1) {
        check(S)
        if (bot.hazard || bot.reflex?.combat?.target) return cut(bot.hazard || 'fight')
        if (Date.now() - t0 > 2500) return cut(`not at step ${i} (${s.how ?? 'walk'} to ${s.x} ${s.y} ${s.z}): at ${me()}, steps ${JSON.stringify(steps.slice(Math.max(0, done), i + 1).map((q) => [q.x, q.y, q.z, q.how]))}, done ${done}`)
        await sleep(20)
      }
      if (s.y < me().y - 0.5) await lid(S, s)
      // Out of our hiding place into their room is no different from a hole into it: plans led
      // out through the roof and onto the open platform, among all we had made angry.
      if (bot.reflex?.wall?.on) for (const y of [s.y, s.y + 1]) if (!(await unguarded(S, { position: new Vec3(s.x, y, s.z) }))) return cut('guards')
      const dug = []
      for (let k = 0; k < 24; k++) {
        const c = s.clear.find(([x, y, z]) => !clear(bot.blockAt(new Vec3(x, y, z))))
        if (!c) break
        check(S)
        await meal(S)
        const b = bot.blockAt(new Vec3(...c))
        if (clear(b)) continue
        if (wetOrHot(b)) return cut(`${b?.name} at ${c}`)
        // What fell or flowed since the plan was made can touch a liquid now.
        if (SIX.some(([dx, dy, dz]) => /^(lava|water)$/.test(bot.blockAt(b.position.offset(dx, dy, dz))?.name ?? ''))) return cut(`liquid beside ${b.name} at ${c}`)
        const above = bot.blockAt(new Vec3(c[0], c[1] + 1, c[2]))?.name ?? ''
        if (!(await unguarded(S, b))) return cut('guards')
        if (!(await digOne(S, b, () => lurker(S, b)))) return cut(`cannot dig ${b.name} at ${c}`)
        // Gravel comes down a moment later: wait for it, or it lands on the way.
        if (FALLS.test(above)) for (let i = 0; i < 12 && free(bot.blockAt(b.position)); i++) await sleep(50)
        dug.push(c)
      }
      if (s.clear.some(([x, y, z]) => !clear(bot.blockAt(new Vec3(x, y, z))))) return cut(`step ${i} is not clear`)
      if (s.how === 'rise' && !(await rise(s))) return cut(`cannot go up on a block at ${s.x} ${s.y} ${s.z}`)
      if (s.how === 'lay' && !(await lay(s))) return cut(`cannot lay the floor of ${s.x} ${s.y} ${s.z}`)
      // the ground may have gone since the plan was made
      const ground = bot.blockAt(new Vec3(s.x, s.y - 1, s.z))
      if (!ground || ground.boundingBox !== 'block' || /magma/.test(ground.name) && s.how !== 'hot') return cut(`no floor at ${s.x} ${s.y} ${s.z}: ${ground?.name}`)
      let under = ground
      while (under && FALLS.test(under.name)) under = bot.blockAt(under.position.offset(0, -1, 0))
      if (under?.boundingBox !== 'block') return cut('loose floor')
      if (dug.length && /nether/.test(bot.game.dimension) && !(await seal(S, dug, way))) return cut('cannot seal')
      goalStep = i
      if (i % 6 === 5) trail(S)
      if ((i % 6 === 5 || S.tunnelStop?.everyStep) && await S.tunnelStop?.()) return true
    }
    const t0 = Date.now()
    while (done < steps.length - 1) {
      check(S)
      if (bot.hazard || bot.reflex?.combat?.target || Date.now() - t0 > 3000) return cut(bot.hazard || 'late at the end')
      await sleep(20)
    }
    return true
  } finally {
    bot.removeListener('physicsTick', drive)
    stop()
    duck(false)
  }
}

// Brutes and hoglins close to a cell.
const MENU = /(_table|chest|furnace|smoker|barrel|anvil|_bed|shulker_box|lectern|stonecutter|grindstone)$/
const GUARD = /^(piglin_brute|hoglin|zoglin|ravager|warden)$/
export function guards(bot, p, r = 5, h = 3) {
  return Object.values(bot.entities).filter((e) => e.isValid && GUARD.test(e.name ?? '') && Math.abs(e.position.y - p.y) < h && Math.hypot(e.position.x - p.x - 0.5, e.position.z - p.z - 0.5) < r)
}

// Before a block goes that has a room behind it: nobody heavy may stand at the
// hole. One that does is beside us before a wall is up. They wander, so wait a
// little; the plan made after that goes round those that stay.
// One alone will do when it is after us: it steps into the hole, no wall closes round it, and
// the brute comes in behind it.
const angry = (e) => (Number(e.metadata?.[15]) & 4) > 0
function lurker(S, b) {
  const { bot } = S
  if (!/nether/.test(bot.game.dimension)) return null
  const room = SIX.map(([dx, dy, dz]) => b.position.offset(dx, dy, dz))
    .filter((p) => !S.dug.has(key(p.x, p.y, p.z)) && free(bot.blockAt(p)) && p.distanceTo(bot.entity.position) > 1)
  const hiding = !!bot.reflex?.wall?.on
  const heavy = room.flatMap((p) => guards(bot, p, 5, hiding ? 4 : 3)).find((e) => !bot.reflex?.combat?.canSee(e))
  if (heavy) return heavy
  // Two piglins right behind it fill the gaps we would have to close, and a hit on one
  // to make room is a hit on all of them: one bot in diamond was dead in a second and a half.
  const by = (p, r, h) => Object.values(bot.entities).filter((e) => e.isValid && e.name === 'piglin' && Math.abs(e.position.y - p.y) < h && Math.hypot(e.position.x - p.x - 0.5, e.position.z - p.z - 0.5) < r)
  return room.map((p) => by(p, 2.5, 2)).find((l) => l.length > 1)?.[0] ?? (hiding ? room.flatMap((p) => by(p, 5, 4)).find((e) => angry(e) && !bot.reflex.combat?.canSee(e)) : null)
}
async function unguarded(S, b) {
  const { bot } = S
  const near = () => lurker(S, b)
  let e = near()
  if (!e) return true
  if (process.env.DEBUG_TUNNEL) S.log('tunnel', `${e.name} behind ${b.position}: waiting`)
  // The first block of this step may have opened a hole into the same room: not eight seconds
  // beside that. Through one like it came a piglin, a brute after it, and one in diamond was
  // dead in a second.
  const wall = bot.reflex?.wall
  if (wall?.on && !wall.busy && wall.open().length) await wall.close()
  for (const t0 = Date.now(); e && Date.now() - t0 < 8000; e = near()) {
    check(S)
    if (attacker(bot) || bot.hazard) return false
    await sleep(100)
  }
  if (!e) return true
  // The next plan goes round it. When it leads to the same block there is no other way.
  const again = S.guarded === String(b.position)
  S.guarded = String(b.position)
  // Right at our wall it goes with us from side to side, and there is no way on any
  // side: one bot sat a whole trip out like that. Through the hole it cannot hit back.
  if ((again || angry(e)) && wall?.on && !wall.busy && !wall.open().length && wall.prey().includes(e) && await wall.fight()) return false
  if (again) throw new Error(`${e.name} on guard there`)
  return false
}

// A creeper that follows us drops down the shaft onto our head, where no block
// fits between us and no hit pushes it away. Close the shaft above while it is
// still up there.
async function lid(S, s) {
  const { bot } = S
  const me = bot.entity.position
  if (Math.floor(me.x) !== s.x || Math.floor(me.z) !== s.z || attacker(bot) || bot.hazard) return
  if (!Object.values(bot.entities).some((e) => e.name === 'creeper' && e.isValid && e.position.distanceTo(me) < 9 && e.position.y > me.y + 0.5)) return
  const top = me.offset(0, 2, 0).floored()
  for (let i = 0; i < 6; i++) if (!free(bot.blockAt(top.offset(0, i, 0)))) return // closed already
  const item = FILL.find((n) => count(bot, n))
  if (!item) return
  try { await placeAt(S, item, top) } catch (err) { if (err instanceof Abort) throw err }
}

// Close every hole our digging made into a room, so that nothing sees us and
// nothing walks in. False when a fight or a hazard cut in.
const FILL = ['netherrack', 'cobblestone', 'cobbled_deepslate', 'blackstone', 'basalt', 'dirt']
async function seal(S, dug, way) {
  const { bot } = S
  for (const [x, y, z] of dug) {
    for (const [dx, dy, dz] of SIX) {
      const p = new Vec3(x + dx, y + dy, z + dz)
      const id = key(p.x, p.y, p.z)
      if (way.has(id) || S.dug.has(id) || !/^(cave_)?air$/.test(bot.blockAt(p)?.name ?? '')) continue
      const item = FILL.find((n) => count(bot, n))
      if (!item) return true
      if (attacker(bot) || bot.hazard) return false
      try { await placeAt(S, item, p) } catch (err) {
        if (err instanceof Abort) throw err
        if (process.env.DEBUG_TUNNEL) S.log('tunnel', `hole at ${p} stays open: ${err.message}`)
      }
    }
  }
  return true
}

// Between two digs the hands are never free for as long as a tick, so the reflex
// that eats does not get to start. Give it that moment when we are hungry, and
// let a meal end: another item in the hand cuts it off.
async function meal(S) {
  const { bot } = S
  const eating = () => bot.reflex?.survival?.eating
  const had = bot.food
  const hungry = had <= 17 && !bot.hazard && !bot.reflex?.combat?.target && Date.now() > (S.mealAfter ?? 0) && bot.inventory.items().some((i) => bot.registry.foodsByName[i.name])
  if (hungry) for (let i = 0; i < 8 && !eating(); i++) await sleep(20)
  for (let i = 0; i < 60 && eating() && !bot.hazard; i++) { check(S); await sleep(50) }
  if (!hungry) return
  await sleep(100) // the new food level comes a tick later
  if (bot.food <= had) S.mealAfter = Date.now() + 15000 // nothing it likes, or it failed
}

// watch: let go when this says so.
async function digOne(S, block, watch = null) {
  const bot = S.bot
  await mealOver(S)
  if (attacker(bot)) return false
  bot.handBusy = true
  try {
    if (!(await equipFor(S, block)) && !S.byHand && bot.inventory.items().every((i) => !i.name.endsWith('_pickaxe'))) return false // the tunnel makes a new one
    for (let i = 0; i < 30 && !bot.entity.onGround; i++) await sleep(20)
    let cut = false
    const iv = setInterval(() => { if (!cut && (S.task?.aborted || bot.hazard && bot.hazard !== 'fall' || attacker(bot) || watch?.())) { cut = true; bot.stopDigging() } }, 50)
    const p = block.position
    if (S.dug.size > 20000) S.dug.clear()
    S.dug.add(key(p.x, p.y, p.z))
    const who = () => { if (!cut) S.log('tunnel', `dig cut off by ${new Error().stack.split('\n').slice(3, 7).map((l) => l.trim().replace(/^at |\(?file:.*\/|\(.*[\\/]/g, '')).join(' < ')}`) }
    if (process.env.DEBUG_TUNNEL) bot.on('diggingAborted', who)
    try { await bot.dig(block, 'ignore') } catch (err) {
      if (!cut && !/Digging aborted/.test(err.message)) throw err
      cut = true // somebody else let go of the block: plan again
    } finally { clearInterval(iv); bot.removeListener('diggingAborted', who) }
    return !cut
  } finally { bot.handBusy = false }
}

// Dig to a goal. Plans again when something changed on the way.
export async function tunnel(S, makeGoal, { tries = 12, maxNodes, strict = false } = {}) {
  const bot = S.bot
  const cfg = bot.reflex?.combat?.cfg
  // In the Nether a chase leads into lava, or into the arms of the rest.
  if (cfg && /nether/.test(bot.game.dimension)) cfg.holdGround = true
  try { return await digWay(S, makeGoal, { tries, maxNodes, strict }) } finally { if (cfg) cfg.holdGround = false }
}

// The wall against brutes takes ten blocks each time. Dug by hand netherrack drops
// nothing, so after a while without a pickaxe there were none left, and two brutes
// killed a bot in full diamond in four seconds.
export async function wallStock(S, n = 32) {
  const { bot } = S
  const stones = () => (bot.reflex?.survival?.stones?.() ?? []).reduce((k, i) => k + i.count, 0)
  // With the last ones gone there is no waiting: three walls in a row took eighty
  // blocks, and the fourth time a brute stood before nine gaps and three blocks.
  if (stones() >= n || Date.now() < (S.stockAt ?? 0) - (stones() < 16 ? 50000 : 0)) return
  S.stockAt = Date.now() + 60000
  const had = stones()
  const ids = ['netherrack', 'blackstone', 'basalt'].map((k) => bot.registry.blocksByName[k].id)
  const eye = bot.entity.position.offset(0, 1.62, 0)
  const floor = Math.floor(bot.entity.position.y + 0.2)
  for (const p of bot.findBlocks({ matching: ids, maxDistance: 5, count: 200 })) {
    if (stones() >= n + 8 || attacker(bot) || bot.hazard) break
    if (p.y < floor || p.offset(0.5, 0.5, 0.5).distanceTo(eye) > 4 || liquidNear(bot, p, ['lava', 'water']) || !bot.canSeeBlock(bot.blockAt(p))) continue
    try { await digAt(S, p, { reach: true }) } catch (err) { if (err instanceof Abort) throw err }
  }
  await collectDrops(S, bot.entity.position.clone(), 5, 4000)
  S.log('survival', `blocks for a wall: ${had} -> ${stones()}`)
}

async function digWay(S, makeGoal, { tries, maxNodes, strict }) {
  const bot = S.bot
  let still = 0
  for (let i = 0; i < tries; i++) {
    check(S)
    await waitCombat(S)
    await toolUpkeep(S)
    if (bestTool(bot, 'pickaxe')) S.byHand = false
    else {
      try { await ensurePickaxe(S); S.byHand = false } catch (err) {
        // Netherrack gives way to bare hands in two seconds: slow, but not stuck.
        // Stone takes four times as long, so that only on the way out of a mine.
        if (err instanceof Abort || !/nether/.test(bot.game.dimension) && !S.climbing) throw err
        if (!S.byHand) S.log('survival', `no pickaxe and none to be made now (${err.why ?? err.message}): digging by hand`)
        S.byHand = true
      }
    }
    await dropJunk(bot)
    if (!S.byHand && /nether/.test(bot.game.dimension) && bestTool(bot, 'pickaxe')) await wallStock(S)
    // let the reflex eat: it needs the hands
    for (let k = 0; k < 60 && S.bot.reflex?.survival?.eating; k++) await sleep(100)
    for (let k = 0; k < 20 && !bot.entity.onGround; k++) await sleep(50)
    const goal = makeGoal(bot)
    const from = bot.entity.position.clone()
    const t0 = Date.now()
    // The best way first. When that takes too long, because of a lake in between
    // for one, any way will do: pull harder toward the goal.
    const p = strict ? await plan(S, goal, { maxNodes: 150000, weight: 2, strict }) : await plan(S, goal, { maxNodes: maxNodes ?? 80000 }) ??
      await plan(S, goal, { maxNodes, weight: 2.5 }) ??
      await plan(S, goal, { maxNodes, weight: 8 })
    if (!p) throw new Error('no way to dig there')
    if (process.env.DEBUG_TUNNEL) S.log('tunnel', `plan ${p.steps.length} steps, ${p.cost.toFixed(0)} ticks, ${p.nodes} nodes, ${Date.now() - t0} ms`)
    if (!p.steps.length) return { steps: 0 }
    const t1 = Date.now()
    // One dug by hand for ten minutes with 170 iron in the bag, because there had been
    // no room for the crafting table at the start of the way: try again on the way.
    const some = S.byHand && Math.max(count(bot, 'iron_ingot'), count(bot, 'diamond'), cobbleCount(bot)) >= 3 ? p.steps.slice(0, 12) : p.steps
    const ok = await follow(S, some)
    if (ok && some.length < p.steps.length) { i--; continue }
    if (process.env.DEBUG_TUNNEL) S.log('tunnel', `${ok ? 'done' : 'cut'} after ${((Date.now() - t1) / 1000).toFixed(1)} s${ok ? '' : `: ${S.cut}`}`)
    if (ok) return { steps: p.steps.length }
    if (bot.entity.position.distanceTo(from) < 1 && ++still >= 4) throw new Error(`the tunnel got stuck: ${S.cut}`)
    await sleep(100)
  }
  throw new Error('the tunnel was cut off too often')
}
