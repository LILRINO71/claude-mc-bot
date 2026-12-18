// Gathering: wood, stone, ores (with a safe staircase down and strip
// tunnels), food, shelter and sleep. All take the context S from core.js.

import {
  check, Abort, sleep, count, has, findItem, isLog, COBBLE, cobbleCount, tierOf, bestTool, dropJunk,
  goto, waitCombat, digAt, collectDrops, liquidNear, equipFor, placeAt, placeNear, clearPlant, ensureItem, pickUpPlaced, GoalReach, goals, Vec3,
} from './core.js'
import { toolUpkeep, maybeTorch, trail, goBack } from './extra.js'

const key = (p) => `${p.x},${p.y},${p.z}`
const DIRS = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
const LIQ = ['lava', 'water']
const isFree = (b) => b && b.boundingBox === 'empty' && !LIQ.includes(b.name)
const isSolid = (b) => b && b.boundingBox === 'block' && !LIQ.includes(b.name)

export function isNight(bot) {
  const t = bot.time.timeOfDay
  return t >= 12542 && t < 23460
}

// Is the sky open above our head (nothing solid for 40 blocks)?
export function exposed(bot) {
  const p = bot.entity.position.floored()
  for (let dy = 2; dy < 40; dy++) {
    const b = bot.blockAt(p.offset(0, dy, 0))
    if (!b) return true
    if (b.boundingBox === 'block' && !b.name.includes('leaves')) return false
  }
  return true
}

// ---------- exploring ----------

export async function explore(S, dist = 40) {
  const bot = S.bot
  for (let t = 0; t < 6; t++) {
    check(S)
    if (S.exploreAngle === undefined || t > 0) S.exploreAngle = (S.exploreAngle ?? Math.random() * 2 * Math.PI) + (t ? (Math.random() - 0.5) * Math.PI : 0)
    const p = bot.entity.position
    const x = Math.round(p.x + Math.cos(S.exploreAngle) * dist)
    const z = Math.round(p.z + Math.sin(S.exploreAngle) * dist)
    S.log('survival', `exploring toward ${x} ${z}`)
    try {
      await goto(S, new goals.GoalNearXZ(x, z, 6), { timeout: 35000, tries: 1 })
      return
    } catch (err) {
      if (err instanceof Abort) throw err
      S.exploreAngle += Math.PI / 2
    }
  }
  throw new Error('stuck: could not explore in any direction')
}

// ---------- wood ----------

export async function gatherWood(S, n) {
  const bot = S.bot
  const target = count(bot, isLog) + n
  const ids = bot.registry.blocksArray.filter((b) => /_(log|stem)$/.test(b.name) && !b.name.startsWith('stripped')).map((b) => b.id)
  let explores = 0
  let fails = 0
  let pending = null
  while (count(bot, isLog) < target) {
    check(S)
    await dropJunk(bot)
    const me = bot.entity.position
    const found = bot.findBlocks({ matching: ids, maxDistance: 48, count: 120 })
      .filter((p) => !S.bad.has(key(p)))
      .map((p) => ({ p, s: Math.hypot(p.x - me.x, p.z - me.z) + 2 * Math.max(0, p.y - me.y - 3) + 0.5 * Math.abs(p.y - me.y) }))
      .sort((a, b) => a.s - b.s)
    if (!found.length) {
      if (pending) { await collectDrops(S, pending, 8, 6000); pending = null; continue }
      if (++explores > 8) throw new Error('no trees found after exploring')
      await explore(S, 48)
      continue
    }
    const p = found[0].p
    // pick up once per tree: before leaving a tree, collect what fell from it
    if (pending && Math.hypot(pending.x - p.x, pending.z - p.z) > 3) {
      await collectDrops(S, pending, 8, 6000)
      pending = null
      if (count(bot, isLog) >= target) break
    }
    try {
      await digAt(S, p, { reach: true })
      pending = p
      S.log('survival', `wood: ${count(bot, isLog)}/${target} logs`)
    } catch (err) {
      if (err instanceof Abort) throw err
      S.bad.add(key(p))
      if (++fails > 25) throw new Error(`wood: too many failures (${err.message})`)
    }
  }
  // grab anything that fell nearby
  await collectDrops(S, pending ?? bot.entity.position, 8, 4000)
  return count(bot, isLog)
}

// ---------- pickaxe upkeep ----------

// Make sure we hold a pickaxe of at least `minTier` (0 wood, 1 stone, 2 iron).
export async function ensurePickaxe(S, minTier = 0) {
  const bot = S.bot
  const p = bestTool(bot, 'pickaxe')
  if (p && tierOf(p.name) >= minTier) return p
  const opts = []
  if (count(bot, 'diamond') >= 3) opts.push('diamond_pickaxe')
  if (count(bot, 'iron_ingot') >= 3) opts.push('iron_pickaxe')
  if (cobbleCount(bot) >= 3) opts.push('stone_pickaxe')
  opts.push('wooden_pickaxe')
  for (const name of opts.filter((n) => tierOf(n) >= minTier)) {
    try {
      await ensureItem(S, name, 1)
      await pickUpPlaced(S, 'crafting_table')
      S.log('survival', `new ${name}`)
      return findItem(bot, name)
    } catch (err) { if (err instanceof Abort) throw err }
  }
  throw new Error(`need a pickaxe of tier ${minTier}`)
}

// ---------- mining ----------

// Walk ~dist blocks away in a random direction at about the same depth
// (digging through stone if needed) to leave a bad spot: water, no paths.
export async function relocate(S, dist = 28) {
  const bot = S.bot
  const p = bot.entity.position
  for (let t = 0; t < 6; t++) {
    check(S)
    const a = Math.random() * 2 * Math.PI
    const x = Math.round(p.x + Math.cos(a) * dist)
    const z = Math.round(p.z + Math.sin(a) * dist)
    S.log('survival', `relocating toward ${x} ${z} (y=${Math.floor(p.y)})`)
    try {
      await goto(S, new goals.GoalNearXZ(x, z, 5), { timeout: 40000, tries: 1, wet: true })
      S.stairDir = null
      S.stripDir = null
      return
    } catch (err) { if (err instanceof Abort) throw err }
  }
  throw new Error('stuck: cannot relocate')
}

// Out of water: swim to the nearest dry spot (air for feet and head, solid
// floor), else walk back along the trail. Mining never starts from water.
export function inWater(bot) {
  const p = bot.entity.position.floored()
  return bot.entity.isInWater || LIQ.includes(bot.blockAt(p)?.name) || LIQ.includes(bot.blockAt(p.offset(0, 1, 0))?.name)
}
export async function escapeWater(S) {
  const bot = S.bot
  if (!inWater(bot)) return true
  S.log('survival', 'in water: getting out')
  const me = bot.entity.position
  const dry = bot.findBlocks({
    matching: (b) => b && b.boundingBox === 'empty' && !LIQ.includes(b.name),
    useExtraInfo: (b) => isSolid(bot.blockAt(b.position.offset(0, -1, 0))) && isFree(bot.blockAt(b.position.offset(0, 1, 0))) && !liquidNear(bot, b.position, LIQ),
    maxDistance: 24, count: 200,
  }).sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
  // Open water: swim straight at the shore by hand, head up. The pathfinder
  // swims under water there and the drowning reflex keeps cancelling it.
  const shores = []
  for (const q of dry) {
    if (q.y < Math.floor(me.y) - 1 || q.y > me.y + 3) continue
    if (shores.every((s) => s.distanceTo(q) >= 4)) shores.push(q) // different landing places
  }
  for (const p of shores.slice(0, 4)) {
    bot.setControlState('jump', true)
    bot.setControlState('forward', true)
    const end = Date.now() + 4000 + p.distanceTo(bot.entity.position) * 900
    while (Date.now() < end && (inWater(bot) || !bot.entity.onGround)) {
      check(S)
      await bot.lookAt(new Vec3(p.x + 0.5, bot.entity.position.y + 1.7, p.z + 0.5), true)
      await sleep(50)
    }
    for (const c of ['jump', 'forward']) bot.setControlState(c, false)
    if (!inWater(bot)) return true
  }
  for (const p of dry.slice(0, 5)) {
    check(S)
    bot.setControlState('jump', true)
    try { await goto(S, new goals.GoalBlock(p.x, p.y, p.z), { timeout: 12000, tries: 1, wet: true }) } catch (err) { if (err instanceof Abort) throw err } finally { bot.setControlState('jump', false) }
    if (!inWater(bot)) return true
  }
  if (S.trail?.length > 1) {
    try { await goBack(S) } catch (err) { if (err instanceof Abort) throw err }
    if (!inWater(bot)) return true
  }
  // last resort: swim straight up for a few seconds
  bot.setControlState('jump', true)
  await sleep(4000)
  bot.setControlState('jump', false)
  return !inWater(bot)
}

// Dig a block we are already next to (no walking).
async function digHere(S, pos) {
  const bot = S.bot
  for (let k = 0; k < 8; k++) {
    check(S)
    const b = bot.blockAt(pos)
    if (!b || isFree(b)) return true
    if (LIQ.includes(b.name)) return false
    if (b.boundingBox === 'empty') return true
    await waitCombat(S)
    bot.handBusy = true
    try {
      if (!(await equipFor(S, b))) {
        // stone-like blocks need a pickaxe: craft one if we can
        bot.handBusy = false
        await ensurePickaxe(S, 0)
        bot.handBusy = true
        if (!(await equipFor(S, b))) throw new Error(`no tool for ${b.name}`)
      }
      await bot.dig(b, true)
    } finally { bot.handBusy = false }
    await sleep(60)
  }
  return isFree(bot.blockAt(pos))
}

function stepSafe(bot, f, down) {
  const clear = down ? [f.offset(0, 1, 0), f, f.offset(0, -1, 0)] : [f.offset(0, 1, 0), f]
  const floor = down ? f.offset(0, -2, 0) : f.offset(0, -1, 0)
  for (const c of clear) {
    const b = bot.blockAt(c)
    if (!b || LIQ.includes(b.name) || liquidNear(bot, c, LIQ)) return false
  }
  const fl = bot.blockAt(floor)
  if (!fl || LIQ.includes(fl.name) || liquidNear(bot, floor, ['lava'])) return false
  return true
}

// tight: our hitbox (0.3 each side) must not stick into the next block, or
// the server refuses to place there. Sneaking gives the precision.
async function center(bot, tight = false) {
  const far = tight ? 0.15 : 0.25
  const near = tight ? 0.1 : 0.2
  const p = bot.entity.position
  const c = p.floored().offset(0.5, 0, 0.5)
  if (Math.abs(p.x - c.x) < far && Math.abs(p.z - c.z) < far) return
  await bot.lookAt(c.offset(0, bot.entity.eyeHeight ?? 1.62, 0), true)
  bot.setControlState('forward', true)
  if (tight) bot.setControlState('sneak', true)
  const end = Date.now() + (tight ? 1500 : 600)
  while (Date.now() < end) {
    const q = bot.entity.position
    if (Math.abs(q.x - c.x) < near && Math.abs(q.z - c.z) < near) break
    await sleep(25)
  }
  bot.setControlState('forward', false)
  if (tight) { bot.setControlState('sneak', false); await sleep(150) }
}

async function stepTo(S, f) {
  // fast path: the next block is one step away and clear, walk into it by hand
  const bot = S.bot
  const me = bot.entity.position.floored()
  if (Math.abs(f.x - me.x) + Math.abs(f.z - me.z) === 1 && f.y <= me.y && f.y >= me.y - 1) {
    await bot.lookAt(f.offset(0.5, 1.6, 0.5), true)
    bot.setControlState('forward', true)
    const end = Date.now() + 1200
    while (Date.now() < end) {
      const q = bot.entity.position
      if (q.floored().equals(f) && Math.abs(q.x - (f.x + 0.5)) < 0.3 && Math.abs(q.z - (f.z + 0.5)) < 0.3) break
      await sleep(25)
    }
    bot.setControlState('forward', false)
    for (let i = 0; i < 10 && !bot.entity.onGround; i++) await sleep(50)
    if (bot.entity.position.floored().equals(f)) return true
  }
  try {
    await goto(S, new goals.GoalBlock(f.x, f.y, f.z), { timeout: 6000, tries: 1, dig: false })
  } catch (err) {
    if (err instanceof Abort) throw err
    // fallback: walk forward by hand
    const bot = S.bot
    await bot.lookAt(f.offset(0.5, 1.6, 0.5), true)
    bot.setControlState('forward', true)
    await sleep(700)
    bot.setControlState('forward', false)
  }
  return S.bot.entity.position.floored().equals(f)
}

// Fill the floor ahead if it is a hole and we carry a building block.
async function patchFloor(S, floor) {
  const bot = S.bot
  const fl = bot.blockAt(floor)
  if (isSolid(fl)) return true
  const blk = ['cobblestone', 'cobbled_deepslate', 'dirt'].find((n) => has(bot, n))
  if (!blk) return false
  try { await placeAt(S, blk, floor); return true } catch (err) { if (err instanceof Abort) throw err; return false }
}

// Walk down a 1-wide staircase (never straight down) toward targetY.
// With `toward`, each step heads for that block horizontally.
export async function staircase(S, targetY, maxSteps = 10, toward = null) {
  const bot = S.bot
  let steps = 0
  let turns = 0
  S.stairDir ??= DIRS[Math.floor(Math.random() * 4)]
  while (steps < maxSteps && bot.entity.position.y > targetY + 0.5) {
    check(S)
    await waitCombat(S)
    await dropJunk(bot)
    await ensurePickaxe(S, 0)
    const p = bot.entity.position.floored()
    if (toward && turns === 0) {
      const dx = toward.x - p.x
      const dz = toward.z - p.z
      if (Math.abs(dx) + Math.abs(dz) > 1) S.stairDir = Math.abs(dx) >= Math.abs(dz) ? new Vec3(Math.sign(dx), 0, 0) : new Vec3(0, 0, Math.sign(dz))
    }
    const f = p.plus(S.stairDir)
    if (!stepSafe(bot, f, true)) {
      if (++turns > 4) throw new Error('staircase: liquid in every direction')
      S.stairDir = DIRS.filter((d) => !d.equals(S.stairDir))[Math.floor(Math.random() * 3)]
      continue
    }
    for (const c of [f.offset(0, 1, 0), f, f.offset(0, -1, 0)]) {
      if (!(await digHere(S, c))) throw new Error(`staircase: cannot clear ${c}`)
    }
    if (!(await patchFloor(S, f.offset(0, -2, 0)))) {
      // open cave below: stop here, the caller will look around
      if (!isSolid(bot.blockAt(f.offset(0, -2, 0))) && !isSolid(bot.blockAt(f.offset(0, -3, 0))) && !isSolid(bot.blockAt(f.offset(0, -4, 0)))) return 'cave'
    }
    await center(bot)
    if (!(await stepTo(S, f.offset(0, -1, 0)))) {
      if (++turns > 6) throw new Error('staircase: stuck')
      S.stairDir = DIRS[Math.floor(Math.random() * 4)]
      continue
    }
    turns = 0
    steps++
    trail(S)
    await maybeTorch(S)
  }
  return 'ok'
}

// 1x2 tunnel straight ahead at the current level.
export async function strip(S, len = 8) {
  const bot = S.bot
  S.stripDir ??= S.stairDir ?? DIRS[0]
  let turns = 0
  for (let i = 0; i < len; i++) {
    check(S)
    await waitCombat(S)
    await dropJunk(bot)
    await ensurePickaxe(S, 0)
    const p = bot.entity.position.floored()
    const f = p.plus(S.stripDir)
    if (!stepSafe(bot, f, false)) {
      if (++turns > 4) throw new Error('strip: liquid all around')
      S.stripDir = DIRS.filter((d) => !d.equals(S.stripDir))[Math.floor(Math.random() * 3)]
      i--
      continue
    }
    for (const c of [f.offset(0, 1, 0), f]) if (!(await digHere(S, c))) throw new Error(`strip: cannot clear ${c}`)
    await patchFloor(S, f.offset(0, -1, 0))
    await center(bot)
    if (!(await stepTo(S, f))) {
      if (++turns > 6) throw new Error('strip: stuck')
      S.stripDir = DIRS[Math.floor(Math.random() * 4)]
    }
    trail(S)
    await maybeTorch(S)
  }
}

export const ORES = {
  iron: { blocks: ['iron_ore', 'deepslate_iron_ore'], drop: 'raw_iron', y: 16, tier: 1 },
  coal: { blocks: ['coal_ore', 'deepslate_coal_ore'], drop: 'coal', y: 96, tier: 0 },
  copper: { blocks: ['copper_ore', 'deepslate_copper_ore'], drop: 'raw_copper', y: 48, tier: 1 },
  gold: { blocks: ['gold_ore', 'deepslate_gold_ore'], drop: 'raw_gold', y: -16, tier: 2 },
  diamond: { blocks: ['diamond_ore', 'deepslate_diamond_ore'], drop: 'diamond', y: -58, tier: 2 },
  redstone: { blocks: ['redstone_ore', 'deepslate_redstone_ore'], drop: 'redstone', y: -58, tier: 2 },
  lapis: { blocks: ['lapis_ore', 'deepslate_lapis_ore'], drop: 'lapis_lazuli', y: 0, tier: 1 },
  emerald: { blocks: ['emerald_ore', 'deepslate_emerald_ore'], drop: 'emerald', y: 100, tier: 2 },
  stone: { blocks: ['stone', 'deepslate', 'cobblestone'], drop: COBBLE, y: 50, tier: 0 },
  ancient_debris: { blocks: ['ancient_debris'], drop: 'ancient_debris', y: 16, tier: 3 },
}
// Y levels checked against the wiki ore pages: see ORE_INFO in extra.js.
// copper and emerald Y values are rough and not verified.

// Lower is better: near, not far above or below us, part of a big vein, or
// already open to a cave (walking there is much faster than tunnelling).
function oreScore(bot, p, me, ids) {
  let vein = 0
  let open = false
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
    if (!dx && !dy && !dz) continue
    const b = bot.blockAt(p.offset(dx, dy, dz))
    if (!b) continue
    if (ids.includes(b.type)) vein++
    else if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) === 1 && (b.name === 'air' || b.name === 'cave_air')) open = true
  }
  const d = p.distanceTo(me)
  return d + 1.5 * Math.max(0, p.y - me.y - 1) + (p.y < me.y - 1 ? 1.5 * (me.y - p.y) : 0) - Math.min(vein, 6) * 1.2 - (open ? Math.min(6, d * 0.3) : 0)
}

// Mine `n` drops of a resource. `what` is a key of ORES or a block name.
// Searches loaded chunks around us; if nothing is in range it walks a
// staircase down toward the resource's best Y level, then strip-mines.
// credit(): items of this kind put away meanwhile (e.g. loaded into a furnace).
export async function mine(S, what, n, { maxDist = 32, maxMs = 8 * 60000, side = null, credit = () => 0, descend = true, y = undefined } = {}) {
  const bot = S.bot
  const blk = bot.registry.blocksByName[what]
  if (!ORES[what] && !blk) throw new Error(`unknown block ${what}`)
  const drops = (blk?.drops ?? []).map((d) => bot.registry.items[typeof d === 'object' ? d.drop?.id ?? d.id : d]?.name).filter(Boolean)
  const spec = { ...(ORES[what] ?? { blocks: [what], drop: drops.length ? drops : null, y: null, tier: 0 }) }
  if (y !== undefined) spec.y = y
  const dropPred = spec.drop === null ? null : Array.isArray(spec.drop) ? (nm) => spec.drop.includes(nm) : (nm) => nm === spec.drop
  const ids = spec.blocks.map((b) => bot.registry.blocksByName[b].id)
  const start = dropPred ? count(bot, dropPred) + credit() : 0
  let dug = 0
  const t0 = Date.now()
  const got = () => (dropPred ? count(bot, dropPred) + credit() - start : dug)
  let fails = 0
  let streak = 0 // skips in a row: the area is bad (water, no paths)
  let moves = 0
  const moveOn = async (why) => {
    if (++moves > 8) throw new Error(`mine ${what}: no luck after ${moves - 1} relocations (${why})`)
    streak = 0
    await relocate(S, 28)
  }
  const vein = [] // connected ore blocks still to dig: finish a vein first
  while (got() < n) {
    check(S)
    if (Date.now() - t0 > maxMs) throw new Error(`mine ${what}: time budget spent, got ${got()}/${n}`)
    await dropJunk(bot)
    if (inWater(bot) && !(await escapeWater(S))) await moveOn('stuck in water')
    await toolUpkeep(S)
    if (spec.tier > 0) await ensurePickaxe(S, spec.tier)
    trail(S)
    await maybeTorch(S)
    const me = bot.entity.position
    let next = null
    while (vein.length && !next) {
      const q = vein.pop()
      if (ids.includes(bot.blockAt(q)?.type) && !S.bad.has(key(q)) && !liquidNear(bot, q, ['lava'])) next = q
    }
    const found = next ? [{ p: next }] : bot.findBlocks({ matching: ids, maxDistance: maxDist, count: 64 })
      .filter((p) => !S.bad.has(key(p)) && !liquidNear(bot, p, ['lava']) && p.y > -63)
      .map((p) => ({ p, s: oreScore(bot, p, me, ids) }))
      .sort((a, b) => a.s - b.s)
    if (found.length) {
      const p = found[0].p
      const tDig = Date.now()
      try {
        // Far below: walk our own staircase down to its level (fast, never
        // straight down); the pathfinder then only tunnels sideways.
        const dy = bot.entity.position.y - p.y
        if (dy > 3) {
          try { await staircase(S, p.y, Math.ceil(dy) + 1, p) } catch (err) { if (err instanceof Abort) throw err }
        }
        if (await digAt(S, p)) dug++
        await collectDrops(S, p, 5, 3000)
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
          const q = p.offset(dx, dy, dz)
          if ((dx || dy || dz) && ids.includes(bot.blockAt(q)?.type)) vein.push(q)
        }
        streak = 0
        const secs = Math.round((Date.now() - tDig) / 1000)
        if (what !== 'stone' || got() % 8 === 0) S.log('survival', `mine ${what}: ${got()}/${n} (y=${Math.floor(bot.entity.position.y)}${secs > 15 ? `, took ${secs} s` : ''})`)
        if (side) await side()
      } catch (err) {
        if (err instanceof Abort) throw err
        // a reflex (hazard, combat) interrupted us: not the block's fault
        if (/aborted|goal was changed/i.test(err.message) && ++fails <= 40) { await waitCombat(S); continue }
        S.bad.add(key(p))
        S.log('survival', `mine ${what}: skip ${p} (${err.message})`)
        if (++fails > 60) throw new Error(`mine ${what}: too many failures`)
        if (++streak >= 8) await moveOn('unreachable ores')
      }
      continue
    }
    try {
      if (!descend) throw new Error(`no ${what} within ${maxDist} blocks`)
      if (spec.y !== null && bot.entity.position.y > spec.y + 3) {
        S.log('survival', `no ${what} in range at y=${Math.floor(me.y)}, stairs down toward y=${spec.y}`)
        try { await staircase(S, spec.y, 8) } catch (err) { if (err instanceof Abort) throw err; S.stairDir = null; await strip(S, 4) }
      } else if (spec.y !== null) {
        S.log('survival', `no ${what} in range at y=${Math.floor(me.y)}, strip-mining`)
        await strip(S, 10)
      } else {
        throw new Error(`no ${what} within ${maxDist} blocks`)
      }
    } catch (err) {
      if (err instanceof Abort || spec.y === null || !descend) throw err
      S.log('survival', `mine ${what}: ${err.message}; moving elsewhere`)
      await moveOn(err.message)
    }
  }
  return got()
}

// ---------- food ----------

const ANIMALS = ['cow', 'pig', 'sheep', 'chicken', 'mooshroom', 'rabbit']
const FOODS = ['beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'bread', 'apple', 'carrot', 'potato', 'baked_potato', 'cooked_rabbit', 'golden_apple', 'sweet_berries']
export const foodCount = (bot) => count(bot, (n) => FOODS.includes(n))

// Kill one animal of `kinds` within `range` and pick up the drops.
export async function hunt(S, kinds = ANIMALS, range = 32) {
  const bot = S.bot
  const me = bot.entity.position
  const e = Object.values(bot.entities)
    .filter((x) => kinds.includes(x.name) && x.position.distanceTo(me) < range && !S.badMobs?.has(x.id))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0]
  if (!e) return false
  const combat = bot.reflex.combat
  // Walk up first: combat drops targets beyond its own range, so engaging a
  // far animal only makes the two fight over the pathfinder.
  for (let k = 0; k < 3 && e.isValid && e.position.distanceTo(bot.entity.position) > 8; k++) {
    const q = e.position
    try { await goto(S, new goals.GoalNear(q.x, q.y, q.z, 4), { timeout: 40000, tries: 1 }) } catch (err) {
      if (err instanceof Abort) throw err
      ;(S.badMobs ??= new Set()).add(e.id) // unreachable: try another one
      return true // the caller looks again; it only explores when none is left
    }
  }
  if (!e.isValid || e.position.distanceTo(bot.entity.position) > 12) return true
  combat.engage(e)
  const end = Date.now() + 30000
  let last = e.position.clone()
  while (e.isValid && Date.now() < end) {
    check(S)
    last = e.position.clone()
    if (combat.target !== e) combat.engage(e)
    const d = e.position.distanceTo(bot.entity.position)
    if (d > 3) bot.pathfinder.setGoal(new goals.GoalFollow(e, 1.5), true)
    else bot.pathfinder.setGoal(null)
    await sleep(200)
  }
  bot.pathfinder.setGoal(null)
  if (combat.target === e) combat.stop()
  await collectDrops(S, last, 6, 4000)
  return !e.isValid
}

// ---------- night ----------

const BUILD = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'stone', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff']
const buildBlocks = (bot) => count(bot, (n) => BUILD.includes(n) || n.endsWith('_planks'))
const pickBuild = (bot) => findItem(bot, (n) => BUILD.includes(n)) ?? findItem(bot, (n) => n.endsWith('_planks'))

// Seal ourselves in a 1x2 box (walls at feet and head height + roof), using
// existing solid blocks where they already are. Waits until morning.
export async function shelter(S, { force = false, maxWaitMs = 12 * 60000, leave = true } = {}) {
  const bot = S.bot
  if (!force && !isNight(bot)) return 'it is day; no shelter needed'
  if (inWater(bot) && !(await escapeWater(S))) throw new Error('cannot build a shelter while swimming')
  // Prefer digging into a hillside: step into a 1x2 hole in a wall if one is next to us.
  const me = bot.entity.position.floored()
  const need = []
  for (const d of DIRS) need.push(me.plus(d), me.plus(d).offset(0, 1, 0))
  need.push(me.offset(0, 2, 0))
  const missing = need.filter((p) => !isSolid(bot.blockAt(p)))
  if (buildBlocks(bot) < missing.length) {
    S.log('survival', `shelter: need ${missing.length} blocks, digging some`)
    try { await mine(S, 'dirt', missing.length - buildBlocks(bot) + 1, { maxDist: 8, maxMs: 60000 }) } catch (err) { if (err instanceof Abort) throw err }
    try { if (buildBlocks(bot) < missing.length) await mine(S, 'stone', missing.length - buildBlocks(bot) + 1, { maxDist: 8, maxMs: 60000 }) } catch (err) { if (err instanceof Abort) throw err }
  }
  // Re-centre on our spot (mining may have moved us).
  await goto(S, new goals.GoalBlock(me.x, me.y, me.z), { timeout: 20000, dig: false }).catch(() => {})
  await center(bot, true)
  const here = bot.entity.position.floored()
  const walls = []
  for (const d of DIRS) walls.push(here.plus(d))
  for (const d of DIRS) walls.push(here.plus(d).offset(0, 1, 0))
  walls.push(here.offset(0, 2, 0))
  let placed = 0
  // Up to three passes: a mob or a late block update can refuse one block.
  for (const p of [...walls, ...walls, ...walls]) {
    check(S)
    if (isSolid(bot.blockAt(p))) continue
    if (placed) await sleep(150)
    const it = pickBuild(bot)
    if (!it) throw new Error('shelter: out of building blocks')
    // Nothing to place against (edge of a cliff, or the roof in the open):
    // build the missing support first. The floor beside us always touches
    // the block we stand on; the roof hangs on a block above a wall.
    const anchored = (q) => [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].some(([x, y, z]) => isSolid(bot.blockAt(q.offset(x, y, z))))
    if (!anchored(p)) {
      const helpers = p.y === here.y ? [p.offset(0, -1, 0)] : p.y === here.y + 2 ? DIRS.map((d) => p.plus(d)) : []
      for (const h of helpers) {
        if (!pickBuild(bot)) break
        try { await placeAt(S, pickBuild(bot).name, h) } catch (err) { if (err instanceof Abort) throw err }
        if (anchored(p)) break
      }
    }
    try { await placeAt(S, pickBuild(bot).name, p); placed++ } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `shelter: could not fill ${p}: ${err.message}`)
    }
  }
  const sealed = walls.every((p) => isSolid(bot.blockAt(p)))
  S.log('survival', `shelter at ${here}: placed ${placed}, sealed=${sealed}`)
  const end = Date.now() + maxWaitMs
  while ((force || isNight(bot)) && Date.now() < end) {
    check(S)
    if (force && Date.now() > end - maxWaitMs + 3000 && !isNight(bot)) break
    await sleep(1000)
  }
  if (leave && !isNight(bot)) {
    // open the side we came from
    for (const p of [here.plus(DIRS[0]).offset(0, 1, 0), here.plus(DIRS[0])]) await digHere(S, p).catch(() => {})
  }
  return { sealed, placed, at: here }
}

// Sleep in a bed: an existing one nearby, one from the inventory, or one we
// craft (hunting sheep for wool if needed).
export async function sleepInBed(S, { force = false, maxMs = 15 * 60000 } = {}) {
  const bot = S.bot
  if (!force && !isNight(bot)) return 'it is day; cannot sleep'
  const bedIds = bot.registry.blocksArray.filter((b) => b.name.endsWith('_bed')).map((b) => b.id)
  let bed = bot.findBlock({ matching: bedIds, maxDistance: 32 })
  let placedBed = null
  if (!bed) {
    let item = findItem(bot, (n) => n.endsWith('_bed'))
    if (!item) {
      const wool = bot.inventory.items().find((i) => i.name.endsWith('_wool') && i.count >= 3)
      if (!wool) {
        for (let i = 0; i < 6 && !bot.inventory.items().some((x) => x.name.endsWith('_wool') && x.count >= 3); i++) {
          if (!(await hunt(S, ['sheep'], 48))) break
        }
      }
      const w = bot.inventory.items().find((x) => x.name.endsWith('_wool') && x.count >= 3)
      if (!w) throw new Error('no bed and no wool (need 3 of one colour)')
      await ensureItem(S, w.name.replace('_wool', '_bed'), 1)
      item = findItem(bot, (n) => n.endsWith('_bed'))
    }
    if (inWater(bot)) await escapeWater(S)
    bed = await placeBed(S, item)
    placedBed = bed.position
  }
  await goto(S, new GoalReach(bed.position, 2.5), { timeout: 30000 })
  bot.handBusy = true // #4242: equipping while asleep desyncs the hotbar
  let slept = false
  try {
    await bot.sleep(bot.blockAt(bed.position))
    slept = true
    S.log('survival', 'sleeping')
    const end = Date.now() + maxMs
    await new Promise((resolve) => {
      const done = () => { clearInterval(iv); bot.removeListener('wake', done); resolve() }
      const iv = setInterval(() => { if (S.task?.aborted || !bot.isSleeping || Date.now() > end) done() }, 500)
      bot.once('wake', done)
    })
    if (bot.isSleeping) { try { await bot.wake() } catch {} await sleep(500) }
  } finally {
    bot.handBusy = false
  }
  if (placedBed) {
    try { await digAt(S, placedBed, { reach: true }); await collectDrops(S, placedBed, 4, 3000) } catch {}
  }
  return { slept, time: bot.time.timeOfDay }
}

// The second half of a placed bed arrives a moment later.
async function fullBed(bot, a) {
  for (let i = 0; i < 20; i++) {
    for (const d of DIRS) if (bot.blockAt(a.plus(d))?.name?.endsWith('_bed')) return true
    await sleep(100)
  }
  return false
}

async function placeBed(S, item) {
  const bot = S.bot
  const me = bot.entity.position.floored()
  for (const d of DIRS) {
    const a = me.plus(d)
    const b = a.plus(d)
    if (isFree(bot.blockAt(a)) && isFree(bot.blockAt(b)) && isSolid(bot.blockAt(a.offset(0, -1, 0))) && isSolid(bot.blockAt(b.offset(0, -1, 0)))) {
      await clearPlant(S, b)
      await bot.lookAt(b.offset(0.5, 0, 0.5), true)
      try {
        const r = await placeAt(S, item.name, a)
        if (r?.name?.endsWith('_bed') && await fullBed(bot, a)) return bot.blockAt(a)
        if (r?.name?.endsWith('_bed')) { await digAt(S, a, { reach: true }); await collectDrops(S, a, 3, 2000) }
      } catch (err) { if (err instanceof Abort) throw err }
    }
  }
  // fall back: anywhere
  const r = await placeNear(S, item.name)
  if (!(await fullBed(bot, r.position))) {
    try { await digAt(S, r.position, { reach: true }); await collectDrops(S, r.position, 4, 3000) } catch (err) { if (err instanceof Abort) throw err }
    throw new Error('no room for a bed here')
  }
  return r
}
