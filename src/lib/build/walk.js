// Walking on a building site: exact steps from block to block that never dig
// or place anything, open doors, and climb ladders.
//
// The pathfinder plugin cannot be used here: it treats a closed door as a wall
// and would break through the house we are building.
//
// A "cell" is the whole-block position of the bot's feet.

import { Vec3 } from 'vec3'

export const key = (x, y, z) => `${x},${y},${z}`
const FULL = [[0, 0, 0, 1, 1, 1]]
const TORCH = [[0.3, 0, 0.3, 0.7, 0.8, 0.7]]
const AIR = /^(cave_|void_)?air$/
const LIQUID = /^(water|lava|bubble_column)$/
const HURTS = /^(fire|soul_fire|sweet_berry_bush|cobweb|powder_snow|wither_rose|cactus|magma_block|campfire|soul_campfire|pointed_dripstone)$/
const OPENS = /^(?!iron_).*_(door|fence_gate)$/

// What the bot needs to know about a block state. Cached per state id.
const infos = new Map()
export function infoAt(bot, x, y, z) {
  const pos = new Vec3(x, y, z)
  const id = bot.world.getBlockStateId(pos)
  let i = infos.get(id)
  if (!i) {
    const b = bot.blockAt(pos, false)
    if (!b) return null // not loaded
    i = describe(b)
    infos.set(id, i)
  }
  return i
}

function describe(b) {
  const name = b.name
  const props = b.getProperties()
  const air = AIR.test(name)
  const liquid = LIQUID.test(name)
  const boxes = b.shapes ?? []
  const top = boxes.length ? Math.max(...boxes.map((s) => s[4])) : 0
  const opens = OPENS.test(name)
  const ladder = name === 'ladder'
  return {
    name, props, air, liquid, opens, ladder,
    // What a click hits. Plants and snow have no collision but do stop a click.
    boxes: air || liquid ? [] : boxes.length ? boxes : name === 'snow' ? [[0, 0, 0, 1, props.layers / 8, 1]] : /torch$/.test(name) ? TORCH : FULL,
    solid: boxes.length > 0, // has collision
    top,
    pass: !liquid && !HURTS.test(name) && (top <= 0.2 || opens || ladder),
    // Something to stand on. Fences are too high, beds bounce.
    floor: !opens && !ladder && !HURTS.test(name) && !name.endsWith('_bed') && top >= 0.4 && top <= 1,
  }
}

// Height of the feet when standing in a cell, or null when nobody can stand there.
export function standY(bot, x, y, z, ghost) {
  const feet = infoAt(bot, x, y, z)
  const head = infoAt(bot, x, y + 1, z)
  if (!feet?.pass || !head?.pass || ghost?.has(key(x, y, z)) || ghost?.has(key(x, y + 1, z))) return null
  if (ghost?.has(key(x, y - 1, z))) return y
  const under = infoAt(bot, x, y - 1, z)
  if (under?.floor) return y - 1 + under.top
  return feet.ladder || under?.ladder && !under.solid ? y : null
}

const open = (bot, x, y, z, ghost) => infoAt(bot, x, y, z)?.pass && !ghost?.has(key(x, y, z))

// A door or gate lets us through only straight, along the way it faces.
function doorAllows(bot, c, dx, dz) {
  const i = infoAt(bot, c.x, c.y, c.z)
  if (!i?.opens) return true
  return /east|west/.test(i.props.facing) ? dx !== 0 : dz !== 0
}

// Every step out of a cell: level, one up, up to `drop` down, or along a ladder.
function steps(bot, c, drop, ghost) {
  const out = []
  const add = (x, y, z) => { const h = standY(bot, x, y, z, ghost); if (h !== null) { out.push({ x, y, z, h }); return true } }
  const ladder = infoAt(bot, c.x, c.y, c.z)?.ladder
  if (ladder) add(c.x, c.y + 1, c.z)
  if (infoAt(bot, c.x, c.y - 1, c.z)?.ladder) add(c.x, c.y - 1, c.z)
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if (!doorAllows(bot, c, dx, dz)) continue
    const x = c.x + dx
    const z = c.z + dz
    if (!doorAllows(bot, { x, y: c.y, z }, dx, dz)) continue
    if (open(bot, c.x, c.y + 2, c.z, ghost)) {
      const h = standY(bot, x, c.y + 1, z, ghost)
      if (h !== null && (ladder || h - c.h <= 1.2)) out.push({ x, y: c.y + 1, z, h })
    }
    if (!open(bot, x, c.y, z, ghost) || !open(bot, x, c.y + 1, z, ghost)) continue
    for (let d = 0; d <= drop; d++) {
      if (d && !open(bot, x, c.y - d, z, ghost)) break
      if (add(x, c.y - d, z)) break
    }
  }
  return out
}

// All cells reachable from the start cells inside `box`, with the way there.
export function flood(bot, starts, box, { drop = 3, ghost = null, until = null } = {}) {
  const seen = new Map()
  const queue = []
  const visit = (c, from) => {
    const k = key(c.x, c.y, c.z)
    if (seen.has(k) || !inside(box, c)) return
    c.dist = from ? from.dist + 1 : 0
    c.from = from
    seen.set(k, c)
    queue.push(c)
  }
  for (const s of starts) {
    const h = standY(bot, s.x, s.y, s.z, ghost)
    if (h !== null) visit({ x: s.x, y: s.y, z: s.z, h }, null)
  }
  for (let i = 0; i < queue.length; i++) {
    if (until?.(queue[i])) return { seen, found: queue[i] }
    for (const n of steps(bot, queue[i], drop, ghost)) visit(n, queue[i])
  }
  return { seen, found: null }
}

export const inside = (b, c) => c.x >= b.x0 && c.x <= b.x1 && c.y >= b.y0 && c.y <= b.y1 && c.z >= b.z0 && c.z <= b.z1

export function pathTo(cell) {
  const path = []
  for (let c = cell; c; c = c.from) path.unshift(c)
  return path
}

// The cell the bot stands in. On the rim of a block its own column can be
// empty: take the nearest column that holds it up.
export function myCell(bot) {
  const p = bot.entity.position
  let best = null
  for (const y of [Math.floor(p.y + 0.01), Math.floor(p.y + 0.55)]) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const x = Math.floor(p.x) + dx
        const z = Math.floor(p.z) + dz
        const h = standY(bot, x, y, z)
        if (h === null || Math.abs(h - p.y) > 0.6) continue
        const off = Math.max(Math.abs(x + 0.5 - p.x), Math.abs(z + 0.5 - p.z))
        if (off < 0.85 && (!best || off < best.off)) best = { x, y, z, h, off }
      }
    }
  }
  return best
}

// Walk a path from flood(). Returns true when the bot stands at its end, false
// when something stopped it (a fight, a hazard, a task stop, a blocked step).
export async function follow(S, path) {
  const bot = S.bot
  const blocked = () => S.task?.aborted || bot.hazard && bot.hazard !== 'fall' || bot.reflex?.combat?.target || bot.health <= 0
  bot.pathfinder?.setGoal(null)
  try {
    for (let i = 0; i < path.length; i++) {
      const c = path[i]
      const prev = path[i - 1]
      const door = [c, prev].find((d) => d && infoAt(bot, d.x, d.y, d.z)?.opens)
      if (door && prev) await openDoor(S, door, prev, c)
      // Run on straight, level stretches; go gently beside a drop.
      const run = [1, 2].every((k) => path[i + k] && path[i + k].y === c.y && 2 * path[i + k - 1].x === path[i + k].x + (path[i + k - 2] ?? c).x && 2 * path[i + k - 1].z === path[i + k].z + (path[i + k - 2] ?? c).z)
      const last = i === path.length - 1
      const edge = last && [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => infoAt(bot, c.x + dx, c.y, c.z + dz)?.pass && !infoAt(bot, c.x + dx, c.y - 1, c.z + dz)?.solid)
      const ok = await stepTo(bot, c, prev, { last, run, edge }, blocked)
      if (!ok) return false
      const passed = path[i - 2] && prev && infoAt(bot, prev.x, prev.y, prev.z)?.opens
      if (passed) await setDoor(S, prev, false) // close it behind us
    }
    return true
  } finally {
    for (const k of ['forward', 'jump', 'sneak', 'sprint']) bot.setControlState(k, false)
  }
}

function stepTo(bot, c, prev, { last, run, edge }, blocked) {
  return new Promise((resolve) => {
    let ticks = 0
    const limit = 50 + 15 * Math.abs((prev?.y ?? c.y) - c.y)
    const done = (v) => { bot.removeListener('physicsTick', on); resolve(v) }
    const climb = prev && c.y > prev.y && infoAt(bot, prev.x, prev.y, prev.z)?.ladder
    const on = () => {
      const me = bot.entity
      const dx = c.x + 0.5 - me.position.x
      const dz = c.z + 0.5 - me.position.z
      const d = Math.hypot(dx, dz)
      const level = Math.abs(me.position.y - c.h) < 0.3
      const still = Math.hypot(me.velocity.x, me.velocity.z) < 0.03
      const inLadder = infoAt(bot, c.x, c.y, c.z)?.ladder
      if (level && d < (last ? 0.18 : 0.25) && (!last || still && (me.onGround || inLadder))) return done(true)
      if (++ticks > limit || blocked() && me.onGround) return done(false)
      if (bot.handBusy) { bot.setControlState('forward', false); ticks--; return } // eating
      // Eyes on the ground: looking level across a field angers endermen.
      bot.look(Math.atan2(-dx, -dz), -0.6, true)
      // Ease off early so we stop on the centre instead of sliding past it.
      bot.setControlState('forward', d > (last ? 0.15 : 0.08))
      bot.setControlState('sprint', run)
      bot.setControlState('sneak', edge && d < 0.5 && level)
      bot.setControlState('jump', climb ? me.position.y < c.h + 0.1 : c.h > me.position.y + 0.6 && me.onGround && d < 1.2)
    }
    bot.on('physicsTick', on)
  })
}

async function openDoor(S, door, from, to) {
  // Open means the panel is turned out of our way.
  if (from.x !== to.x || from.z !== to.z) await setDoor(S, door, true)
}

async function setDoor(S, d, want) {
  const bot = S.bot
  const i = infoAt(bot, d.x, d.y, d.z)
  if (!i?.opens || String(i.props.open) === String(want)) return
  bot.setControlState('forward', false)
  const block = bot.blockAt(new Vec3(d.x, d.y, d.z))
  await bot.activateBlock(block)
  for (let t = 0; t < 10; t++) {
    if (String(infoAt(bot, d.x, d.y, d.z)?.props.open) === String(want)) return
    await tick(bot)
  }
}

// Resolves after the next physics tick has been sent to the server.
export const tick = (bot, n = 1) => new Promise((resolve) => {
  const t = setTimeout(end, 1000 + n * 60)
  function end() { clearTimeout(t); bot.removeListener('physicsTick', on); resolve() }
  function on() { if (--n <= 0) end() }
  bot.on('physicsTick', on)
})

// Action `walk`: go to a spot nearby without breaking or placing anything.
export async function walkTo(S, { x, y, z }) {
  const bot = S.bot
  const want = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
  for (let tries = 0; tries < 8 && !S.task.aborted; tries++) {
    await S.calm?.()
    const me = myCell(bot)
    if (!me) { await tick(bot, 10); continue }
    if (me.x === want.x && me.y === want.y && me.z === want.z && me.off < 0.3) return `at ${want}`
    const box = { x0: Math.min(me.x, want.x) - 12, x1: Math.max(me.x, want.x) + 12, y0: Math.min(me.y, want.y) - 6, y1: Math.max(me.y, want.y) + 6, z0: Math.min(me.z, want.z) - 12, z1: Math.max(me.z, want.z) + 12 }
    const { found } = flood(bot, [me], box, { until: (c) => c.x === want.x && c.y === want.y && c.z === want.z })
    if (!found) throw new Error(`no way to walk to ${want} without breaking blocks`)
    if (await follow(S, pathTo(found))) return `at ${want}`
  }
  throw new Error(`could not reach ${want}`)
}
