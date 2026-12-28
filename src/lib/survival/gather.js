// Gathering: wood, stone, ores (with a safe staircase down and strip
// tunnels), food, shelter and sleep. All take the context S from core.js.

import { tunnel, nextTo, downTo, near, feet, toSky } from './tunnel.js'
import {
  check, Abort, sleep, count, has, findItem, isLog, plankEquiv, COBBLE, cobbleCount, ironCount, silky, smelt, tierOf, bestTool, dropJunk, makeRoom,
  goto, gotoAny, waitCombat, attacker, hostiles, archers, dangers, digBlock, digAt, collectDrops, liquidNear, LOOSE, equipFor, placeAt, placeNear, center, clearPlant, ensureItem, pickUpPlaced, useMoves, GoalReach, GoalAdjacent, goals, Vec3,
} from './core.js'
import { toLand, travelToAny, roam, columnsNear, travel } from './surface.js'
import { armourPoints } from '../../reflex/wall.js'
import { toolUpkeep, maybeTorch, trail, goBack } from './extra.js'

const key = (p) => `${p.x},${p.y},${p.z}`
const DIRS = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
const LIQ = ['lava', 'water']
const isFree = (b) => b && b.boundingBox === 'empty' && !LIQ.includes(b.name)
const isSolid = (b) => b && b.boundingBox === 'block' && !LIQ.includes(b.name) && b.name !== 'pointed_dripstone'

// Only the overworld has nights: elsewhere the clock runs on, but no morning
// comes and a bed explodes.
const noNight = (bot) => /nether|end/.test(bot.game.dimension)
export function isNight(bot) {
  if (noNight(bot)) return false
  const t = bot.time.timeOfDay
  return t >= 12542 && t < 23460
}

// Is the sky open above our head (nothing solid for 40 blocks)?
export function exposed(bot, p = bot.entity.position.floored()) {
  // Down in the deepslate forty free blocks are a tall cave, not the sky.
  for (let dy = 2; dy < 40 || p.y + dy < 90; dy++) {
    const b = bot.blockAt(p.offset(0, dy, 0))
    if (!b) return true
    if (b.boundingBox === 'block' && !b.name.includes('leaves')) return false
  }
  return true
}

// ---------- exploring ----------

// The nearest cell under open sky that needs no digging: out from under an
// overhang, or through the mouth of a cave. Null when there is none near.
function wayOut(bot, max = 6000) {
  const at = (p) => bot.blockAt(p)
  const stand = (p) => isFree(at(p)) && isFree(at(p.offset(0, 1, 0))) && isSolid(at(p.offset(0, -1, 0)))
  const from = feet(bot)
  const seen = new Set([key(from)])
  const queue = [from]
  for (let i = 0; i < queue.length && i < max; i++) {
    const p = queue[i]
    if (i && exposed(bot, p)) return p
    for (const d of DIRS) {
      const q = p.plus(d)
      const up = q.offset(0, 1, 0)
      let to = null
      if (isFree(at(q)) && isFree(at(up))) { for (let y = 0; y <= 3 && !to && isFree(at(q.offset(0, -y, 0))); y++) if (stand(q.offset(0, -y, 0))) to = q.offset(0, -y, 0) } else if (stand(up) && isFree(at(p.offset(0, 2, 0)))) to = up
      if (to && !seen.has(key(to))) { seen.add(key(to)); queue.push(to) }
    }
  }
  return null
}

const WET = /^(water|kelp|kelp_plant|seagrass|tall_seagrass)$/

// Standing at p: up to three blocks of rock in reach above our head and then
// nothing but water up to the open air. Returns the rock, lowest first, or null.
function underSea(bot, p) {
  const rock = []
  for (let y = 2; y < 40; y++) {
    const b = bot.blockAt(p.offset(0, y, 0))
    if (!b) return null
    if (WET.test(b.name)) continue
    if (y > 4) return isFree(b) && WET.test(bot.blockAt(p.offset(0, y - 1, 0)).name) && exposed(bot, b.position) ? rock : null
    if (isFree(b)) continue
    if (!isSolid(b) || LOOSE.test(b.name) || liquidNear(bot, b.position)) return null
    rock.push(b.position)
  }
  return null
}

// In water under a roof, or beside it: swim through the water itself, round corners and up
// shafts, to the nearest place with nothing above it. False when none is near.
async function swimOut(S, to = null) {
  const { bot } = S
  const open = (p) => [0, 1].every((y) => { const b = bot.blockAt(p.offset(0, y, 0)); return b && (WET.test(b.name) || isFree(b)) })
  const start = feet(bot)
  const from = new Map([[key(start), null]])
  const queue = [start]
  let end = null
  for (let i = 0; i < queue.length && i < 4000 && !end; i++) {
    const p = queue[i]
    if (to ? to(p) : i && exposed(bot, p)) { end = p; break }
    for (const d of [new Vec3(0, 1, 0), ...DIRS, new Vec3(0, -1, 0)]) {
      const q = p.plus(d)
      // Up only through water, and never far: the air has to last.
      if (from.has(key(q)) || !open(q) || !WET.test(bot.blockAt(q).name) || q.distanceTo(start) > 24) continue
      from.set(key(q), p)
      queue.push(q)
    }
  }
  if (!end) return false
  const path = []
  for (let p = end; p; p = from.get(key(p))) path.unshift(p)
  // A full breath lasts 25 cells. One that set out on 29 drowned on the way: then rather let the
  // drowning reflex open the roof.
  if (path.length > (bot.oxygenLevel ?? 20) * 1.25) return false
  S.log('survival', `swimming out: ${path.length} cells to ${end}`)
  bot.swimming = 'to air' // the drowning reflex knows no better way and lets us finish
  try {
    for (let i = 1; i < path.length; i++) {
      const c = path[i].offset(0.5, 0, 0.5)
      for (let t = 0; ; t++) {
        check(S)
        const me = bot.entity.position
        const flat = Math.hypot(c.x - me.x, c.z - me.z)
        if (flat < 0.3 && Math.abs(c.y - me.y) < 0.6) break
        if (t > 60) return false
        await bot.lookAt(new Vec3(c.x, me.y + 1.62, c.z), true)
        bot.setControlState('forward', flat > 0.15)
        bot.setControlState('jump', c.y > me.y - 0.1)
        bot.setControlState('sneak', c.y < me.y - 0.6)
        await sleep(50)
      }
    }
  } finally { bot.swimming = false; for (const c of ['forward', 'jump', 'sneak']) bot.setControlState(c, false) }
  return to ? true : exposed(bot)
}

// Out of the water of a flooded cave onto a floor of our own, cut into the wall at the water
// line. Afloat nothing else works: the digging planner needs a floor, and the path search ran
// out of time for 35 minutes in a pocket of air one block wide.
async function cutLedge(S) {
  const { bot } = S
  const name = (p) => bot.blockAt(p)?.name ?? ''
  const wet = (p) => WET.test(name(p)) || name(p) === 'lava'
  // What has to be dug to climb out of water cell p on the side of d; null when that lets water in.
  const ledge = (p, d) => {
    // Where the wall begins above the water line, a block of ours in the water is the floor.
    const floor = isSolid(bot.blockAt(p.plus(d))) || WET.test(name(p.plus(d))) && isSolid(bot.blockAt(p.plus(d).offset(0, 1, 0))) && pickBuild(bot)
    if (!floor || !isFree(bot.blockAt(p.offset(0, 1, 0)))) return null
    const cells = [p.offset(0, 2, 0), p.plus(d).offset(0, 1, 0), p.plus(d).offset(0, 2, 0)]
    const dig = cells.filter((c) => !isFree(bot.blockAt(c)))
    return dig.every((c) => isSolid(bot.blockAt(c)) && !LOOSE.test(name(c.offset(0, 1, 0))) && !/obsidian$|spawner|bedrock/.test(name(c)) && ![...DIRS, new Vec3(0, 1, 0)].some((v) => wet(c.plus(v)))) ? dig : null
  }
  let p = null
  if (!(await swimOut(S, (q) => { const ok = WET.test(name(q)) && DIRS.some((d) => ledge(q, d)); if (ok) p = q; return ok }))) return false
  const d = DIRS.filter((v) => ledge(p, v)).sort((a, b) => ledge(p, a).length - ledge(p, b).length)[0]
  const to = p.plus(d).offset(0, 1, 0)
  S.log('survival', `cutting a ledge at ${to} to get out of the water`)
  bot.swimming = true
  bot.setControlState('jump', true)
  try {
    const cells = ledge(p, d)
    if (!isSolid(bot.blockAt(p.plus(d)))) await placeAt(S, pickBuild(bot).name, p.plus(d))
    for (const c of cells) await digAt(S, c, { reach: true })
    for (let t = 0; t < 80 && !(bot.entity.onGround && feet(bot).equals(to)); t++) {
      check(S)
      const me = bot.entity.position
      await bot.lookAt(new Vec3(to.x + 0.5, me.y + 1.62, to.z + 0.5), true)
      bot.setControlState('forward', true)
      bot.setControlState('jump', me.y < to.y)
      await sleep(50)
    }
  } catch (err) { if (err instanceof Abort) throw err; S.log('survival', `the ledge: ${err.message}`) } finally { bot.swimming = false; for (const c of ['forward', 'jump']) bot.setControlState(c, false) }
  return !inWater(bot)
}

// Out of a cave under the sea: dig to where only a thin roof is left, open it
// from below and swim up through what comes in. Air lasts for 15 s, forty
// blocks take about that.
async function swimUp(S) {
  const { bot } = S
  if (await swimOut(S)) return true
  bot.swimming = true // under water already: the air lasts for the digging too
  try {
    if (!underSea(bot, feet(bot))) await tunnel(S, (b) => toSky(b, (p) => exposed(b, p) || underSea(b, p)))
    if (exposed(bot)) return true
    const rock = underSea(bot, feet(bot))
    if (!rock) return false
    S.log('survival', `under the sea at ${feet(bot)}: opening the roof and swimming up`)
    for (const q of rock) if (!(await digHere(S, q, { drop: false })) && !WET.test(bot.blockAt(q)?.name)) throw new Error(`cannot open ${q}`)
  } catch (err) { if (err instanceof Abort) throw err; S.log('survival', `swimming up: ${err.message}`); return false } finally { bot.swimming = false }
  bot.swimming = true
  try {
    for (let t = 0; t < 400 && !exposed(bot); t++) {
      check(S)
      bot.setControlState('jump', true)
      await sleep(50)
    }
  } finally { bot.swimming = false; bot.setControlState('jump', false) }
  return exposed(bot)
}

// From a cave or mine back to open sky: the way we came, a way to walk, else
// stairs up.
// Searching for trees down there finds nothing.
export async function climb(S) {
  const bot = S.bot
  if (isNight(bot) && !S.guarding && !S.fetching && !S.nightReady?.() && !(await S.bedtime?.())) { // the mine is the safer place to wait for the morning
    if (S.nightShift) throw new Error('night: not going up now')
    if (await S.workBelow?.()) return climb(S)
    S.log('survival', 'night: staying under ground until the morning')
    try { await shelter(S) } catch (err) { if (err instanceof Abort) throw err }
  }
  if (!S.fetching) await S.gearBelow?.()
  S.log('survival', `under ground at y=${Math.floor(bot.entity.position.y)}: going up first`)
  // In a river under an overhang the open sky was four blocks away, over the water. No
  // path search looks there: ten minutes of drowning and coming up again.
  if (inWater(bot) && (await swimOut(S) || !(await cutLedge(S)) && exposed(bot))) return true
  // The digging planner knows the way in no time, where the path search gives up
  // after ten seconds in a big cave. It cannot cross water.
  if (!bot.entity.isInWater) {
    S.climbing = true
    try { await tunnel(S, (b) => toSky(b, (p) => exposed(b, p))) } catch (err) { if (err instanceof Abort) throw err; S.log('survival', `going up: ${err.message}`) } finally { S.climbing = false }
    if (exposed(bot)) return true
    // The drowning reflex takes us to the next pocket of air: from there it can
    // look different.
    for (let i = 0; i < 4; i++) {
      if (await swimUp(S)) return true
      if (![0, 1].some((y) => DIRS.some((d) => WET.test(bot.blockAt(feet(bot).plus(d).offset(0, y, 0))?.name)))) break // a dry cave
      await sleep(1000)
    }
  }
  if (S.trail?.length > 1) {
    try { await goBack(S, () => exposed(bot)) } catch (err) { if (err instanceof Abort) throw err }
    if (exposed(bot)) return true
  }
  const out = wayOut(bot)
  if (out) {
    S.log('survival', `walking out at ${out}`)
    try { await goto(S, new goals.GoalBlock(out.x, out.y, out.z), { timeout: 40000, dig: false }) } catch (err) { if (err instanceof Abort) throw err }
    if (exposed(bot)) return true
  }
  // A search from a big cave runs out of time, so dig stairs like a player.
  let dir = DIRS[0]
  let fails = 0
  for (let i = 0; i < 120 && !exposed(bot) && fails < 12; i++) {
    check(S)
    await sleep(10)
    await waitCombat(S)
    const p = bot.entity.position.floored()
    const clear = (d) => [p.offset(0, 2, 0), p.plus(d).offset(0, 1, 0), p.plus(d).offset(0, 2, 0)]
    // Our own roof must not bring a pile of gravel down on us.
    const buried = [2, 3, 4].every((y) => (y === 2 ? isSolid : (b) => LOOSE.test(b?.name ?? ''))(bot.blockAt(p.offset(0, y, 0))))
    const ok = (d) => !buried && clear(d).every((c) => bot.blockAt(c) && !LIQ.includes(bot.blockAt(c).name) && !/obsidian$|spawner/.test(bot.blockAt(c).name) && !liquidNear(bot, c, LIQ))
    const open = [dir, ...DIRS.filter((d) => d !== dir)].filter(ok)
    const d = open.find((q) => isSolid(bot.blockAt(p.plus(q)))) ?? open[0]
    let up = false
    if (d) {
      dir = d
      try {
        if (await patchFloor(S, p.plus(d))) {
          for (const c of clear(d)) if (!(await digHere(S, c, { drop: false }))) throw new Error('cannot dig')
          up = await stepTo(S, p.plus(d).offset(0, 1, 0))
        }
      } catch (err) { if (err instanceof Abort) throw err }
    }
    if (up) { fails = 0; continue }
    fails++
    dir = DIRS[(DIRS.indexOf(dir) + 1) % 4]
    if (fails % 4 === 0) { try { await strip(S, 4) } catch (err) { if (err instanceof Abort) throw err } }
  }
  return exposed(bot)
}

// Go and see new ground: over the surface map when the sky is open, else a
// walk in a random direction.
export async function explore(S, dist = 40) {
  const bot = S.bot
  if (!exposed(bot)) await climb(S)
  if (exposed(bot)) {
    await waitCombat(S)
    if (await roam(S, dist)) return
  }
  for (let t = 0; t < 4; t++) {
    check(S)
    if (S.exploreAngle === undefined || t > 0) S.exploreAngle = (S.exploreAngle ?? Math.random() * 2 * Math.PI) + (t ? (Math.random() - 0.5) * Math.PI : 0)
    const p = bot.entity.position
    const x = Math.round(p.x + Math.cos(S.exploreAngle) * dist)
    const z = Math.round(p.z + Math.sin(S.exploreAngle) * dist)
    S.log('survival', `exploring toward ${x} ${z}`)
    try {
      const goal = new goals.GoalNearXZ(x, z, 6)
      // Still under ground: not down into the caves, where the mobs are.
      if (!exposed(bot)) {
        const low = Math.floor(p.y) - 3
        const flat = goal.heuristic.bind(goal)
        const end = goal.isEnd.bind(goal)
        goal.heuristic = (n) => flat(n) + 5 * Math.max(0, low - n.y)
        goal.isEnd = (n) => n.y >= low && end(n)
      }
      await goto(S, goal, { timeout: 35000, tries: 1 })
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
  const ids = bot.registry.blocksArray.filter((b) => isLog(b.name) && !/^stripped|_(wood|hyphae)$/.test(b.name)).map((b) => b.id)
  let explores = 0
  let fails = 0
  let pending = null
  let lost = 0 // times we picked up nothing
  let cut = 0 // logs on the ground, not picked up yet
  // Before the first tree a dozen blocks of earth, ten seconds by hand: without any
  // there is no wall, and two archers killed a bot with an empty bag in its third minute.
  if (!inNether(bot) && exposed(bot) && buildBlocks(bot) < 12 && !bestTool(bot, 'pickaxe') && Date.now() - (S.earthAt ?? 0) > 120000) {
    S.earthAt = Date.now()
    try { await mine(S, 'dirt', 14, { maxDist: 8, maxMs: 25000, descend: false }) } catch (err) { if (err instanceof Abort) throw err; S.log('survival', `earth for a wall: ${err.message}`) }
  }
  // Not the timbers of a sunken ship: the bot drowned inside one.
  const sunken = (p) => { for (let k = 1; k <= 16; k++) if (LIQ.includes(bot.blockAt(p.offset(0, k, 0))?.name)) return true; return false }
  // Nor the posts of a mine, without armour: a bot walked 75 blocks to the only three logs in
  // sight, down among the skeletons, and was shot there with bare hands.
  const mineIds = ['rail', 'cobweb'].map((n) => bot.registry.blocksByName[n].id)
  let mines = []
  let minesAt = 0
  const good = (p) => !S.bad.has(key(p)) && !liquidNear(bot, p, LIQ) && !sunken(p) && !mines.some((m) => m.distanceTo(p) < 12)
  while (count(bot, isLog) < target) {
    check(S)
    await sleep(50) // see mine(): never spin
    await dropJunk(bot)
    await waitCombat(S)
    await S.nightGuard?.() // dusk can fall while we are still looking for trees
    if (inWater(bot) && !exposed(bot)) await escapeWater(S) // fell into a flooded cave
    if (Date.now() - minesAt > 5000) {
      minesAt = Date.now()
      mines = armourPoints(bot) < 10 ? bot.findBlocks({ matching: mineIds, maxDistance: 124, count: 200 }) : []
    }
    const me = bot.entity.position
    const score = (p) => Math.hypot(p.x - me.x, p.z - me.z) + 2 * Math.max(0, p.y - me.y - 3) + 0.5 * Math.abs(p.y - me.y)
    const near = inWater(bot) ? [] : bot.findBlocks({ matching: ids, maxDistance: 20, count: 120 }).filter(good)
      .map((p) => ({ p, s: score(p) })).sort((a, b) => a.s - b.s).map((o) => o.p)
    // pick up once per tree, or as soon as enough logs lie there, with time for
    // each of them: six seconds for any number left half of a grove on the ground
    if (pending && (count(bot, isLog) + cut >= target || cut >= 10 || !near.some((p) => Math.hypot(pending.x - p.x, pending.z - p.z) <= 3))) {
      const had = count(bot, isLog)
      await collectDrops(S, pending, 10, 3000 + 1200 * cut)
      pending = null
      cut = 0
      // They lie in the treetops, out of reach: not one tree more for the last two.
      if (count(bot, isLog) > had) lost = 0
      else if (++lost >= 2 && n > 4 && count(bot, isLog) >= target - 2) {
        S.log('survival', `wood: ${target - count(bot, isLog)} short, the rest is out of reach`)
        return count(bot, isLog)
      }
      continue
    }
    if (!near.length) {
      // The whole loaded area: the cheapest tree to walk or swim to.
      const far = bot.findBlocks({ matching: ids, maxDistance: 112, count: 400 }).filter(good)
      let ok = false
      try { ok = far.length > 0 && exposed(bot) && await travelToAny(S, far, { what: 'trees' }) } catch (err) {
        if (err instanceof Abort) throw err
        S.log('survival', `wood: ${err.message}`)
      }
      if (ok && bot.findBlocks({ matching: ids, maxDistance: 20, count: 60 }).some(good)) continue
      if (++explores > 12) throw new Error('no trees found after exploring')
      // A long way without trees: eat what we meet, running makes hungry.
      const hungry = bot.food < 15 && !foodCount(bot)
      if (hungry && await hunt(S, undefined, 24)) { explores--; continue }
      await (hungry ? seekGame(S, 80) : explore(S, 80))
      continue
    }
    const inReach = near.filter((p) => eyeTo(bot, p) <= 4.4)
    const batch = inReach.length ? [inReach[0]] : near.slice(0, 12)
    let p = batch[0]
    try {
      if (!inReach.length) p = await gotoAny(S, batch.map((pos) => ({ pos, goal: new GoalReach(pos) })), { timeout: 40000, tries: 1 })
      await digAt(S, p, { reach: true })
      if (pending && key(pending) === key(p)) S.bad.add(key(p)) // still there after a dig: not twice more
      pending = p
      cut++
      S.log('survival', `wood: ${count(bot, isLog)}/${target} logs`)
    } catch (err) {
      if (err instanceof Abort) throw err
      // none of them can be reached from here, not only the nearest one
      for (const q of inReach.length ? [p] : batch) S.bad.add(key(q))
      if (++fails > 25) throw new Error(`wood: too many failures (${err.message})`)
    }
  }
  // grab anything that fell nearby
  await collectDrops(S, pending ?? bot.entity.position, 10, 4000 + 1200 * cut)
  return count(bot, isLog)
}

const eyeTo = (bot, p) => bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5))

// ---------- pickaxe upkeep ----------

// Make sure we hold a pickaxe of at least `minTier` (0 wood, 1 stone, 2 iron).
const inNether = (bot) => /nether/.test(bot.game.dimension)

export async function ensurePickaxe(S, minTier = 0) {
  const bot = S.bot
  const p = bestTool(bot, 'pickaxe')
  if (p && tierOf(p.name) >= minTier) return p
  // the cheapest that does the job: diamonds are for armor
  const opts = []
  let why = null
  if (cobbleCount(bot) >= 3) opts.push('stone_pickaxe')
  // In the Nether wood is what runs out: iron lasts twice as long on the same sticks.
  // A block of iron from a chest is nine ingots: one dug for 25 minutes with stone ones, the block in the bag.
  if (ironCount(bot) >= 3) opts[inNether(bot) ? 'unshift' : 'push']('iron_pickaxe')
  opts.push('wooden_pickaxe')
  // The last wood on that side goes into the one that lasts twelve times as long. So does any
  // wood while 21 diamonds are left over for the copies of the template: with 42 in the bag
  // one dug through a bastion with wooden ones, sixty blocks each.
  if (count(bot, 'diamond') >= 3) opts[inNether(bot) && (plankEquiv(bot) < 12 || count(bot, 'diamond') >= 24) ? 'unshift' : 'push']('diamond_pickaxe')
  for (const name of opts.filter((n) => tierOf(n) >= minTier)) {
    try {
      await ensureItem(S, name, 1)
      await pickUpPlaced(S, 'crafting_table')
      S.log('survival', `new ${name}`)
      return findItem(bot, name)
    } catch (err) { if (err instanceof Abort) throw err; why ??= err.message }
  }
  throw Object.assign(new Error(`need a pickaxe of tier ${minTier}`), { why })
}

// Before digging for what falls out: a pickaxe without Silk Touch. For iron we
// may have to dig the iron first, with a stone one.
export async function plainPickaxe(S, tier) {
  const { bot } = S
  const picks = bot.inventory.items().filter((i) => i.name.endsWith('_pickaxe') && tierOf(i.name) >= tier)
  if (!picks.length || picks.some((i) => !silky(bot, i))) return
  const k = tier >= 2 ? 'iron_pickaxe' : tier === 1 && cobbleCount(bot) >= 3 ? 'stone_pickaxe' : 'wooden_pickaxe'
  S.log('survival', `our pickaxe has Silk Touch: a ${k} for this`)
  if (k === 'iron_pickaxe' && ironCount(bot) < 3) {
    const short = 3 - count(bot, 'iron_ingot') - count(bot, 'raw_iron')
    if (short > 0) await mine(S, 'iron', short)
    await smelt(S, 'raw_iron', 3 - count(bot, 'iron_ingot'))
    await pickUpPlaced(S, 'furnace')
  }
  try { await ensureItem(S, k, count(bot, k) + 1) } catch (err) {
    // Odd planks of several woods make no crafting table.
    if (err instanceof Abort || !/_(planks|log)|stick|crafting_table/.test(err.message)) throw err
    await gatherWood(S, 3) // table 4 planks, pickaxe 3, sticks 2
    await ensureItem(S, k, count(bot, k) + 1)
  }
  await pickUpPlaced(S, 'crafting_table')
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
  if (S.escaping) return !inWater(S.bot)
  S.escaping = true
  try { return await leaveWater(S) } finally { S.escaping = false }
}
async function leaveWater(S) {
  const bot = S.bot
  if (!inWater(bot)) return true
  S.log('survival', 'in water: getting out')
  if (!exposed(bot)) await swimOut(S)
  if (exposed(bot)) {
    // Open sea, no land in sight: the only dry places near us are caves under
    // the sea floor. Stay up here, the caller has to swim on.
    try { return await toLand(S) } catch (err) { if (err instanceof Abort) throw err }
  }
  // In a flooded cave the ledge comes first, while there is air for the swim: trying the shores
  // below took ten seconds of it, and the path search never found a way out at all.
  if (!exposed(bot) && await cutLedge(S)) return true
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
  // Under a roof: any ledge right beside us will do, also one at the water's edge.
  if (!exposed(bot)) {
    const top = Math.floor(me.y)
    shores.unshift(...bot.findBlocks({
      matching: (b) => b && b.boundingBox === 'empty' && !LIQ.includes(b.name),
      useExtraInfo: (b) => b.position.y >= top && b.position.y <= top + 4 && isSolid(bot.blockAt(b.position.offset(0, -1, 0))) && isFree(bot.blockAt(b.position.offset(0, 1, 0))),
      maxDistance: 6, count: 60,
    }).sort((a, b) => a.distanceTo(me) - b.distanceTo(me)).slice(0, 3))
  }
  for (const p of shores.slice(0, 6)) {
    bot.setControlState('jump', true)
    bot.setControlState('forward', true)
    const end = Date.now() + 4000 + p.distanceTo(bot.entity.position) * 900
    bot.swimming = true // the drowning reflex waits until the air gets low
    let from = bot.entity.position.clone()
    let at = Date.now()
    try {
      while (Date.now() < end && (inWater(bot) || !bot.entity.onGround)) {
        check(S)
        if (from.distanceTo(bot.entity.position) > 0.5) { from = bot.entity.position.clone(); at = Date.now() }
        if (Date.now() - at > 1500) break // against a wall: try the next place
        if (bot.hazard) { await sleep(50); continue } // it is steering now
        bot.setControlState('jump', true)
        bot.setControlState('forward', true)
        await bot.lookAt(new Vec3(p.x + 0.5, bot.entity.position.y + 1.7, p.z + 0.5), true)
        await sleep(50)
      }
    } finally { bot.swimming = false }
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
    try { await goBack(S, () => !inWater(bot)) } catch (err) { if (err instanceof Abort) throw err }
    if (!inWater(bot)) return true
  }
  // last resort: swim straight up for a few seconds
  bot.setControlState('jump', true)
  await sleep(4000)
  bot.setControlState('jump', false)
  return !inWater(bot)
}

// Dig a block we are already next to (no walking).
async function digHere(S, pos, { drop = true } = {}) {
  const bot = S.bot
  for (let k = 0; k < 14; k++) {
    check(S)
    const b = bot.blockAt(pos)
    if (!b || isFree(b)) return true
    if (LIQ.includes(b.name)) return false
    if (b.boundingBox === 'empty') return true
    await waitCombat(S)
    bot.handBusy = true
    try {
      if (!(await equipFor(S, b)) && drop) {
        // stone-like blocks need a pickaxe: craft one if we can
        bot.handBusy = false
        await ensurePickaxe(S, 0)
        bot.handBusy = true
        if (!(await equipFor(S, b))) throw new Error(`no tool for ${b.name}`)
      }
      if (!(await digBlock(S, b))) await sleep(300) // a mob: the loop waits for the fight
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
    // fallback: walk forward by hand, into that block and no further
    const off = () => { const p = bot.entity.position.floored(); return Math.abs(f.x - p.x) + Math.abs(f.z - p.z) }
    if (off() === 1) {
      await bot.lookAt(f.offset(0.5, 1.6, 0.5), true)
      bot.setControlState('forward', true)
      for (const end = Date.now() + 700; Date.now() < end && off() === 1;) await sleep(25)
      bot.setControlState('forward', false)
    }
  }
  return S.bot.entity.position.floored().equals(f)
}

// Fill the floor ahead if it is a hole and we carry a building block.
async function patchFloor(S, floor) {
  const bot = S.bot
  const fl = bot.blockAt(floor)
  if (isSolid(fl)) return true
  const blk = BUILD.find((n) => has(bot, n))
  if (!blk) return false
  try { await placeAt(S, blk, floor); return true } catch (err) { if (err instanceof Abort) throw err; return false }
}

// May we step out over this hole? Yes when there is ground at most `deep` blocks
// below it, and nothing that burns.
function landing(bot, hole, deep) {
  if (!isFree(bot.blockAt(hole))) return false
  for (let d = 1; d <= deep; d++) {
    const b = bot.blockAt(hole.offset(0, -d, 0))
    if (!isFree(b)) return !!isSolid(b) && b.name !== 'magma_block'
  }
  return false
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
    await sleep(10)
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
    // open cave below: stop here, the caller will look around
    if (!(await patchFloor(S, f.offset(0, -2, 0))) && !landing(bot, f.offset(0, -2, 0), 2)) return 'cave'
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
    await sleep(10)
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
    if (!(await patchFloor(S, f.offset(0, -1, 0))) && !landing(bot, f.offset(0, -1, 0), 3)) {
      if (++turns > 4) throw new Error('strip: stuck, a deep hole on every side')
      S.stripDir = DIRS.filter((d) => !d.equals(S.stripDir))[Math.floor(Math.random() * 3)]
      i--
      continue
    }
    await center(bot)
    if (!(await stepTo(S, f))) {
      if (++turns > 6) throw new Error('strip: stuck')
      S.stripDir = DIRS[Math.floor(Math.random() * 4)]
    }
    trail(S)
    await maybeTorch(S)
  }
}

// low: there is little or none of it below this level.
export const ORES = {
  iron: { blocks: ['iron_ore', 'deepslate_iron_ore'], drop: 'raw_iron', y: 16, tier: 1 },
  coal: { blocks: ['coal_ore', 'deepslate_coal_ore'], drop: 'coal', y: 96, low: 40, tier: 0 },
  copper: { blocks: ['copper_ore', 'deepslate_copper_ore'], drop: 'raw_copper', y: 48, low: 40, tier: 1 },
  gold: { blocks: ['gold_ore', 'deepslate_gold_ore'], drop: 'raw_gold', y: -16, tier: 2 },
  diamond: { blocks: ['diamond_ore', 'deepslate_diamond_ore'], drop: 'diamond', y: -58, tier: 2 },
  redstone: { blocks: ['redstone_ore', 'deepslate_redstone_ore'], drop: 'redstone', y: -58, tier: 2 },
  lapis: { blocks: ['lapis_ore', 'deepslate_lapis_ore'], drop: 'lapis_lazuli', y: 0, tier: 1 },
  emerald: { blocks: ['emerald_ore', 'deepslate_emerald_ore'], drop: 'emerald', y: 100, low: 40, tier: 2 },
  stone: { blocks: ['stone', 'deepslate', 'cobblestone'], drop: COBBLE, y: 50, tier: 0 },
  quartz: { blocks: ['nether_quartz_ore'], drop: 'quartz', y: 16, tier: 0 },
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
  const d = p.distanceTo(me) + (liquidNear(bot, p, ['water']) ? 25 : 0) +
    (/sand$|gravel$/.test(bot.blockAt(p.offset(0, 1, 0))?.name ?? '') ? 20 : 0) // it would fall on us
  return d + 1.5 * Math.max(0, p.y - me.y - 1) + (p.y < me.y - 1 ? 1.5 * (me.y - p.y) : 0) - Math.min(vein, 6) * 1.2 - (open ? Math.min(6, d * 0.3) : 0)
}

// Tunnel goal: up to level y1.
export function upTo(bot, y1) {
  const n = near(bot, { x: 0, y: y1, z: 0 }, 0)
  return { end: (x, y) => y >= y1, h: (x, y) => (y >= y1 ? 0 : 1.3 * n.h(0, y, 0)) } // straight up is the quickest
}

// Mine `n` drops of a resource. `what` is a key of ORES or a block name.
// Searches loaded chunks around us; if nothing is in range it walks a
// staircase down toward the resource's best Y level, then strip-mines.
// descend: false takes only what is in range and never leaves the place.
// credit(): items of this kind put away meanwhile (e.g. loaded into a furnace).
//
// Ores are reached with tunnel(), which digs about three times as fast as the
// staircase and the pathfinder; those two stay as the way out when it finds no
// safe way.
export async function mine(S, what, n, opts) {
  const was = S.bot.wanted
  try { return await digFor(S, what, n, opts) } finally { S.bot.wanted = was }
}
async function digFor(S, what, n, { maxDist = 32, maxMs = 8 * 60000, side = null, credit = () => 0, descend = true, y = undefined } = {}) {
  const bot = S.bot
  const blk = bot.registry.blocksByName[what]
  if (!ORES[what] && !blk) throw new Error(`unknown block ${what}`)
  const drops = (blk?.drops ?? []).map((d) => bot.registry.items[typeof d === 'object' ? d.drop?.id ?? d.id : d]?.name).filter(Boolean)
  const spec = { ...(ORES[what] ?? { blocks: [what], drop: drops.length ? drops : null, y: null, tier: 0 }) }
  if (y !== undefined) spec.y = y
  const dropPred = spec.drop === null ? null : Array.isArray(spec.drop) ? (nm) => spec.drop.includes(nm) : (nm) => nm === spec.drop
  const others = bot.wanted
  if (dropPred) bot.wanted = (nm) => dropPred(nm) || !!others?.(nm) // or dropJunk throws it out again
  const ids = spec.blocks.map((b) => bot.registry.blocksByName[b].id)
  const pick = spec.blocks.some((b) => Object.keys(bot.registry.blocksByName[b].harvestTools ?? {}).some((id) => bot.registry.items[id].name.endsWith('_pickaxe')))
  // Nothing is dug that we cannot carry: it would stay on the floor.
  const room = () => !dropPred || bot.inventory.emptySlotCount() > 0 || bot.inventory.items().some((i) => dropPred(i.name) && i.count < i.stackSize)
  const needRoom = async (p) => { if (!room() && !(await makeRoom(bot, 1, p))) throw new Error(`mine ${what}: the bag is full`) }
  const start = dropPred ? count(bot, dropPred) + credit() : 0
  let dug = 0
  const t0 = Date.now()
  const got = () => (dropPred ? count(bot, dropPred) + credit() - start : dug)
  let fails = 0
  let streak = 0 // skips in a row: the area is bad (water, no paths)
  let idle = 0 // staircases in a row that went nowhere
  let moves = 0
  const moveOn = async (why) => {
    if (!descend) throw new Error(`mine ${what}: none to get here (${why})`)
    if (++moves > 8) throw new Error(`mine ${what}: no luck after ${moves - 1} relocations (${why})`)
    streak = 0
    // On an islet or a beach the block search ends in the water.
    if (exposed(bot)) try { if (await roam(S)) return } catch (err) { if (err instanceof Abort) throw err }
    await relocate(S, 28)
  }
  const plain = !/_ore$|debris/.test(spec.blocks[0]) // plenty of it: never open a hole into water for it
  const inRange = () => bot.findBlocks({ matching: ids, maxDistance: maxDist, count: 24 }).some((p) => !S.bad.has(key(p)) && !liquidNear(bot, p, ['lava']) && p.y > -63)
  // Dig on, and look for the ore every few steps. False: no safe way there.
  const digOn = async (goal) => {
    S.tunnelStop = inRange
    try { await tunnel(S, goal); return true } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `mine ${what}: ${err.message}`)
      return false
    } finally { S.tunnelStop = null }
  }
  const vein = [] // connected ore blocks still to dig: finish a vein first
  const rest = () => {
    if (plain || !room() || Date.now() - t0 > maxMs) return false
    vein.splice(0, vein.length, ...vein.filter((q) => ids.includes(bot.blockAt(q)?.type) && !S.bad.has(key(q)) && !liquidNear(bot, q, ['lava'])))
    return vein.length > 0
  }
  while (got() < n || rest()) {
    check(S)
    // Every round takes real time. Without this a round in which all steps
    // return at once spins and freezes the whole bot, control API included.
    await sleep(50)
    if (Date.now() - t0 > maxMs) throw new Error(`mine ${what}: time budget spent, got ${got()}/${n}`)
    await dropJunk(bot)
    if (inWater(bot) && !(await escapeWater(S))) {
      if (!exposed(bot) || !(await roam(S))) await moveOn('stuck in water') // at sea: swim on until there is land
      continue
    }
    await toolUpkeep(S)
    if (descend) await S.foodGuard?.()
    if (descend && pick) await S.woodGuard?.()
    if (pick) { await ensurePickaxe(S, spec.tier); await plainPickaxe(S, spec.tier) }
    trail(S)
    await maybeTorch(S)
    const me = bot.entity.position
    let next = null
    while (vein.length && !next) {
      const q = vein.pop()
      if (ids.includes(bot.blockAt(q)?.type) && !S.bad.has(key(q)) && !liquidNear(bot, q, ['lava'])) next = q
    }
    const found = next ? [{ p: next }] : bot.findBlocks({ matching: ids, maxDistance: maxDist, count: 64 })
      .filter((p) => !S.bad.has(key(p)) && !liquidNear(bot, p, plain || !BUILD.some((nm) => has(bot, nm)) ? LIQ : ['lava']) && p.y > -63)
      .map((p) => ({ p, s: oreScore(bot, p, me, ids) }))
      .sort((a, b) => a.s - b.s)
    if (found.length) {
      let p = found[0].p
      const tDig = Date.now()
      let tried = [p]
      try {
        S.dry = true
        let there = false
        if (!plain) {
          try {
            await tunnel(S, (b) => nextTo(b, found.slice(0, 16).map((o) => o.p)))
            const here = feet(bot)
            p = (found.find((o) => new GoalAdjacent(o.p).isEnd(here)) ?? found[0]).p
            tried = [p]
            there = true
          } catch (err) {
            if (err instanceof Abort) throw err
            // Under a lake or the sea the path search only gets us wet.
            const dry = found.filter((o) => !liquidNear(bot, o.p, ['water']))
            if (!dry.length) { tried = found.map((o) => o.p); throw new Error('only under water') }
            found.splice(0, found.length, ...dry)
            p = found[0].p
            tried = [p]
          }
        }
        // Far below: walk our own staircase down to its level (fast, never
        // straight down); the pathfinder then only tunnels sideways.
        const dy = bot.entity.position.y - p.y
        if (!there && dy > 3) {
          try { await staircase(S, p.y, Math.ceil(dy) + 1, p) } catch (err) { if (err instanceof Abort) throw err }
        }
        // About level with us: let one search pick the cheapest of the best
        // few, the straight-line nearest is often behind a wall or water.
        if (!there && !next && dy <= 3 && found.length > 1) {
          tried = found.slice(0, 8).filter((o) => o.s < found[0].s + 10).map((o) => o.p)
          p = await gotoAny(S, tried.map((pos) => ({ pos, goal: new GoalAdjacent(pos) })), { timeout: 45000, tries: 1 })
          tried = [p]
        }
        const had = got()
        await needRoom(p) // the tunnel fills the bag as well
        const leak = !plain && liquidNear(bot, p, ['water'])
        if (await digAt(S, p)) dug++
        // Right next to us it comes by itself after half a second.
        if (there) for (let i = 0; i < 16 && got() === had; i++) await sleep(50)
        // Water comes in where the ore was: close the hole before we float.
        const plug = leak && BUILD.find((nm) => has(bot, nm))
        if (plug) await placeAt(S, plug, p).catch((err) => { if (err instanceof Abort) throw err })
        if (!there || got() === had) { await needRoom(p); await collectDrops(S, p, 5, 3000) }
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
          const q = p.offset(dx, dy, dz)
          if ((dx || dy || dz) && ids.includes(bot.blockAt(q)?.type)) vein.push(q)
        }
        streak = 0
        const secs = Math.round((Date.now() - tDig) / 1000)
        if (what !== 'stone' || got() % 8 === 0) S.log('survival', `mine ${what}: ${got()}/${n} (y=${Math.floor(bot.entity.position.y)}${secs > 15 ? `, took ${secs} s` : ''})`)
        if (side) await side()
      } catch (err) {
        if (err instanceof Abort || /bag is full/.test(err.message)) throw err
        // a reflex (hazard, combat) interrupted us: not the block's fault
        if (/aborted|goal was changed/i.test(err.message) && ++fails <= 40) { await waitCombat(S); continue }
        for (const q of tried) S.bad.add(key(q))
        S.log('survival', `mine ${what}: skip ${tried.length > 1 ? `${tried.length} near ` : ''}${p} (${err.message})`)
        if (++fails > 60) throw new Error(`mine ${what}: too many failures`)
        if (++streak >= 8) await moveOn('unreachable ores')
      } finally { S.dry = false }
      continue
    }
    try {
      if (!descend) throw new Error(`no ${what} within ${maxDist} blocks`)
      if (spec.y !== null && bot.entity.position.y > spec.y + 3) {
        S.log('survival', `no ${what} in range at y=${Math.floor(me.y)}, stairs down toward y=${spec.y}`)
        // An open cave ends the staircase at once. Try another side, and walk
        // away when every side is open: calling it again changes nothing.
        const from = bot.entity.position.clone()
        if (!plain && await digOn((b) => downTo(b, spec.y))) continue
        try { if (await staircase(S, spec.y, 8) === 'cave') S.stairDir = null } catch (err) { if (err instanceof Abort) throw err; S.stairDir = null; await strip(S, 4) }
        if (bot.entity.position.distanceTo(from) > 1) idle = 0
        else if (++idle >= 6) { idle = 0; await moveOn('a cave below on every side') }
      } else if (spec.y !== null) {
        if (me.y < spec.low - 8) {
          S.log('survival', `no ${what} this deep (y=${Math.floor(me.y)}), going up`)
          const up = Math.min(spec.low, Math.floor(me.y) + 16)
          if (await digOn((b) => upTo(b, up))) continue
        }
        S.log('survival', `no ${what} in range at y=${Math.floor(me.y)}, strip-mining`)
        const d = S.stripDir ??= DIRS[Math.floor(Math.random() * 4)]
        if (!plain && await digOn((b) => near(b, { x: Math.floor(me.x) + d.x * 24, y: Math.floor(me.y), z: Math.floor(me.z) + d.z * 24 }, 4))) continue
        S.stripDir = null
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
export const FOODS = ['beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'bread', 'apple', 'carrot', 'potato', 'baked_potato', 'cooked_rabbit', 'golden_apple', 'golden_carrot', 'cooked_cod', 'cooked_salmon', 'melon_slice', 'sweet_berries']
export const foodCount = (bot) => count(bot, (n) => FOODS.includes(n))

// Kill one animal of `kinds` within `range` and pick up the drops.
const MEAT = { cow: 2, mooshroom: 2, pig: 2, sheep: 1.5, rabbit: 0.5 } // else 1
export const game = (S, kinds = ANIMALS, range = 32) => {
  const shooters = archers(S.bot, 64) // no meat is worth a walk into a patrol
  const wolves = Object.values(S.bot.entities).filter((e) => e.isValid && e.name === 'wolf') // one blow that goes wide, and the pack is on us
  return Object.values(S.bot.entities)
    .filter((x) => x.isValid && kinds.includes(x.name) && x.position.distanceTo(S.bot.entity.position) < range && !S.badMobs?.has(x.id) &&
      !wolves.some((e) => e.position.distanceTo(x.position) < 8) &&
      !shooters.some((e) => e.position.distanceTo(x.position) < 20 && Math.abs(e.position.y - x.position.y) < 8))
}

// Walk on until there is an animal, not past it.
export async function seekGame(S, dist = 64) {
  S.roamStop = () => game(S, undefined, 24).length > 0
  try { await explore(S, dist) } finally { S.roamStop = null }
}

export async function hunt(S, kinds = ANIMALS, range = 32) {
  const bot = S.bot
  const me = bot.entity.position
  // The walk and the fight, for each piece of meat.
  const price = (x) => (x.position.distanceTo(me) + 12) / (MEAT[x.name] ?? 1)
  const e = game(S, kinds, range).sort((a, b) => price(a) - price(b))[0]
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
  if (!e.isValid || e.position.distanceTo(bot.entity.position) > 12) { await sleep(200); return true } // the caller looks again at once
  const end = Date.now() + 30000
  let last = e.position.clone()
  let fights = 0
  let follows = false
  while (e.isValid && Date.now() < end) {
    check(S)
    last = e.position.clone()
    // An ordered target is never swapped: let go of the animal, or the reflex
    // does not hit back.
    if (fights < 4 && attacker(bot, 10)) {
      fights++
      if (combat.target === e) combat.dropTarget()
      bot.pathfinder.setGoal(null)
      follows = false
      await sleep(500) // the reflex picks its target
      await waitCombat(S)
      continue
    }
    // One steers at a time: the pathfinder up to it, the reflex from there.
    if (e.position.distanceTo(bot.entity.position) > (follows ? 3 : 4)) {
      if (combat.target === e) combat.dropTarget()
      // Set once: every new goal starts the search over.
      if (!follows || !bot.pathfinder.goal) { useMoves(S); bot.pathfinder.setGoal(new goals.GoalFollow(e, 2), true) }
      follows = true
    } else {
      if (follows) bot.pathfinder.setGoal(null)
      follows = false
      if (combat.target !== e) combat.engage(e)
    }
    await sleep(100)
  }
  bot.pathfinder.setGoal(null)
  if (combat.target === e) combat.stop()
  await collectDrops(S, last, 6, 4000)
  if (e.isValid && !fights) (S.badMobs ??= new Set()).add(e.id) // half a minute and no nearer: the callers came back to one behind water for ever
  return !e.isValid || fights > 0 // after a fight the caller looks again
}

// ---------- night ----------

const BUILD = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'blackstone', 'stone', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff']
export const buildBlocks = (bot) => count(bot, (n) => BUILD.includes(n) || n.endsWith('_planks'))
const pickBuild = (bot) => findItem(bot, (n) => BUILD.includes(n)) ?? findItem(bot, (n) => n.endsWith('_planks'))

// ---- burrow: what a player does with an empty bag ----

// Soil that drops a block we can use as the lid. Sand and gravel would fall
// on our head, so they never make a lid (they are fine as walls).
const SOIL = ['dirt', 'grass_block', 'coarse_dirt', 'podzol', 'rooted_dirt', 'mycelium', 'mud', 'moss_block']
const pickLid = (bot) => pickBuild(bot) ?? findItem(bot, isLog)

// Seconds to dig a 1x1 hole 3 deep at column c (c = feet level), or null
// when it is not safe: water, lava or a cave next to it, or no lid.
function burrowCost(bot, c) {
  const at = (x, y, z) => bot.blockAt(c.offset(x, y, z))
  if (dangers(bot).some((d) => Math.hypot(d.x - c.x, d.z - c.z) < (d.bear ? d.r : d.r / 2) && Math.abs(d.y - c.y) < 8)) return null
  if (!at(0, 0, 0) || at(0, 0, 0).boundingBox !== 'empty' || LIQ.includes(at(0, 0, 0).name)) return null
  if (!isSolid(at(0, -4, 0)) || at(0, -4, 0).name === 'magma_block') return null
  let lid = !!pickLid(bot)
  let secs = 0
  for (let d = 1; d <= 3; d++) {
    const b = at(0, -d, 0)
    if (!isSolid(b) || !b.diggable || /_bed$|chest|spawner/.test(b.name)) return null
    // the lid goes in at the top level: there one solid side is enough
    const sides = DIRS.map((s) => at(s.x, -d, s.z))
    if (sides.some((b) => !b || LIQ.includes(b.name)) || sides.filter(isSolid).length < (d === 1 ? 1 : 4)) return null
    let tool = null
    try { tool = bot.pathfinder.bestHarvestTool(b) } catch {}
    secs += b.digTime(tool?.type ?? null, false, false, false, [], {}) / 1000
    if (SOIL.includes(b.name) || BUILD.includes(b.name) && tool && b.harvestTools?.[tool.type]) lid = true
  }
  for (const s of DIRS) if (LIQ.includes(at(s.x, 0, s.z)?.name)) return null // would run in on us
  return lid && secs < 40 ? secs : null
}

// Dig three down, close the hole above our head and wait for the morning.
// With `until` it stays until that returns true instead.
export async function burrow(S, opts = {}) {
  S.hurry = true
  try { return await digIn(S, opts) } finally { S.hurry = false }
}
async function digIn(S, { force = false, maxWaitMs = 12 * 60000, leave = true, until = null } = {}) {
  const bot = S.bot
  let why = 'no safe column'
  for (let t = 0; t < 4; t++) {
    check(S)
    await waitCombat(S)
    if (inWater(bot) && !(await escapeWater(S))) throw new Error('burrow: still in the water')
    const me = bot.entity.position
    const spots = (await columnsNear(S, 14)).filter((c) => !S.bad.has('burrow' + key(c)))
      .map((c) => ({ c, s: burrowCost(bot, c) })).filter((o) => o.s !== null)
      .map((o) => ({ ...o, s: o.s + o.c.distanceTo(me) * 0.3 })).sort((a, b) => a.s - b.s)
    if (!spots.length) {
      if (buildBlocks(bot) >= 11) break // enough for a box: safer than a walk
      // beach, desert, bare rock or a thin shore: go to the nearest good spot
      S.log('survival', 'burrow: no good ground here, looking for some')
      const end = await travel(S, (x, z, c) => (c.kind === 1 && !S.bad.has('burrow' + key(new Vec3(x, c.y, z))) && burrowCost(bot, new Vec3(x, c.y, z)) !== null ? 0 : null), { what: 'ground to dig in', tries: 3 })
      if (!end) break
      continue
    }
    const c = spots[0].c
    const inColumn = () => { const p = bot.entity.position.floored(); return p.x === c.x && p.z === c.z && !inWater(bot) }
    try {
      await goto(S, new goals.GoalBlock(c.x, c.y, c.z), { timeout: 15000, tries: 1 })
      await center(bot, true)
      for (let d = 1; d <= 3 && inColumn(); d++) {
        if (!(await digHere(S, c.offset(0, -d, 0), { drop: false }))) throw new Error('cannot dig')
        for (let i = 0; i < 20 && !bot.entity.onGround; i++) await sleep(50)
      }
      if (!inColumn()) throw new Error('moved out of the hole')
      for (let i = 0; i < 20 && !pickLid(bot); i++) await sleep(100) // the drops
      const lid = pickLid(bot)
      if (!lid) throw new Error('no block for the lid')
      await placeAt(S, lid.name, c.offset(0, -1, 0))
      if (!isSolid(bot.blockAt(c.offset(0, -1, 0)))) throw new Error('the lid is missing')
    } catch (err) {
      if (err instanceof Abort) throw err
      why = err.message
      S.bad.add('burrow' + key(c))
      S.log('survival', `burrow at ${c} failed: ${why}`)
      if (bot.entity.position.y < c.y - 0.5) await goto(S, new goals.GoalNear(c.x, c.y, c.z, 1), { timeout: 15000, tries: 1 }).catch((e) => { if (e instanceof Abort) throw e })
      continue
    }
    const here = c.offset(0, -3, 0)
    S.log('survival', `burrow at ${here}: sealed`)
    S.hurry = false
    const clear = await waitMorning(S, { force, maxWaitMs, until, leave })
    if (leave && (until || !isNight(bot)) && (clear || !(await slipOut(S)))) {
      await digHere(S, c.offset(0, -1, 0)).catch((e) => { if (e instanceof Abort) throw e })
      await goto(S, new goals.GoalNear(c.x, c.y, c.z, 1.5), { timeout: 30000 }).catch((e) => { if (e instanceof Abort) throw e })
    }
    return { sealed: true, placed: 1, at: here, burrow: true }
  }
  throw new Error(`burrow: ${why}`)
}

// Who would shoot at us as soon as we come up. Those in caves do not count.
const snipers = (bot) => archers(bot, 28).filter((e) => e.position.y > bot.entity.position.y - 2)

// Returns whether the way out is clear.
async function waitMorning(S, { force = false, maxWaitMs, until = null, leave = true }) {
  const bot = S.bot
  const t0 = Date.now()
  const hp = bot.health
  while ((until ? !until() : force || isNight(bot)) && Date.now() - t0 < maxWaitMs) {
    check(S)
    if (force && !until && Date.now() - t0 > 3000 && !isNight(bot)) break
    if (bot.health < hp - 5) throw new Error('the shelter is not safe') // something gets at us
    if (bot.entity.isInWater) throw new Error('no shelter here, we are in the water') // it floated there all night
    await sleep(500)
  }
  // The sun needs a while to burn the undead: do not step out among them. After
  // a rest by day only those right beside us count.
  const about = (r) => hostiles(bot, r).some((e) => e.position.y > bot.entity.position.y - 4)
  const day = Date.now()
  while ((!force || leave) && Date.now() - day < (force ? 30000 : 60000) && about(force ? 8 : 20)) { check(S); await sleep(500) }
  return !about(6) && !snipers(bot).length
}

// A mob still waits outside, and a creeper does not burn: go ten blocks through
// closed rock before we come up. False when there is no such way.
async function slipOut(S) {
  const bot = S.bot
  const me = bot.entity.position.floored()
  const mob = [...hostiles(bot, 6), ...snipers(bot)].sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0]
  if (!mob) return false
  // Out of sight of a shooter takes more; without a pickaxe rock is too slow for that.
  const far = snipers(bot).length && bestTool(bot, 'pickaxe') ? 26 : 10
  const away = me.minus(mob.position)
  S.log('survival', `${mob.name} outside: leaving under ground`)
  const stop = S.tunnelStop
  const dug = S.dug
  S.tunnelStop = null
  S.dug = new Set() // then the plan takes the hole we sit in for ours, not for a cave
  try {
    for (const d of [...DIRS].sort((a, b) => b.dot(away) - a.dot(away)).slice(0, 2)) {
      try {
        await tunnel(S, (b) => near(b, { x: me.x + d.x * far, z: me.z + d.z * far }, 2), { tries: 3, strict: true })
        return true
      } catch (err) { if (err instanceof Abort) throw err }
    }
    return false
  } finally {
    S.tunnelStop = stop
    S.dug = new Set([...dug ?? [], ...S.dug])
  }
}

// Last resort where there is only sand: stand on a pillar of it. Zombies
// cannot reach three up; skeletons still can, so this is the third choice.
export async function pillar(S, { high = 4, maxWaitMs = 12 * 60000 } = {}) {
  const bot = S.bot
  const block = () => pickBuild(bot) ?? findItem(bot, (n) => ['sand', 'red_sand', 'gravel'].includes(n))
  const have = () => count(bot, (n) => BUILD.includes(n) || n.endsWith('_planks') || ['sand', 'red_sand', 'gravel'].includes(n))
  if (have() < high) {
    for (const b of ['sand', 'red_sand', 'gravel', 'dirt']) {
      if (have() >= high) break
      try { await mine(S, b, high - have(), { maxDist: 10, maxMs: 30000, descend: false }) } catch (err) { if (err instanceof Abort) throw err }
    }
  }
  if (have() < high) throw new Error('pillar: no blocks')
  await waitCombat(S)
  await center(bot, true)
  const base = bot.entity.position.floored()
  for (let k = 0; k < high; k++) {
    check(S)
    const below = bot.blockAt(base.offset(0, k - 1, 0))
    if (!isSolid(below)) throw new Error('pillar: lost the footing')
    bot.handBusy = true
    try {
      await bot.equip(block(), 'hand')
      await bot.look(bot.entity.yaw, -Math.PI / 2, true)
      bot.setControlState('jump', true)
      for (let i = 0; i < 20 && bot.entity.position.y < base.y + k + 1.02; i++) await sleep(25)
      await bot.placeBlock(below, new Vec3(0, 1, 0)).catch(() => {})
    } finally { bot.setControlState('jump', false); bot.handBusy = false }
    for (let i = 0; i < 20 && !bot.entity.onGround; i++) await sleep(50)
  }
  if (bot.entity.position.y < base.y + 2.5) throw new Error('pillar: too low')
  S.log('survival', `waiting for the morning on a pillar at ${bot.entity.position.floored()}`)
  const combat = bot.reflex?.combat
  const was = combat?.enabled
  if (combat) combat.enabled = false // it would step off to fight
  try { await waitMorning(S, { maxWaitMs }) } finally { if (combat) combat.enabled = was }
  return { pillar: true }
}

// Seal ourselves in a 1x2 box (walls at feet and head height + roof), using
// existing solid blocks where they already are. Waits until morning.
export async function shelter(S, { force = false, maxWaitMs = 12 * 60000, leave = true, until = null } = {}) {
  const bot = S.bot
  if (!force && !isNight(bot)) return 'it is day; no shelter needed'
  if (inWater(bot) && !(await escapeWater(S))) throw new Error('cannot build a shelter while swimming')
  // Prefer digging into a hillside: step into a 1x2 hole in a wall if one is next to us.
  const me = bot.entity.position.floored()
  const need = []
  for (const d of DIRS) need.push(me.plus(d), me.plus(d).offset(0, 1, 0))
  need.push(me.offset(0, 2, 0))
  const missing = need.filter((p) => !isSolid(bot.blockAt(p)))
  // Not enough blocks for walls: a hole in the ground needs only one.
  if (buildBlocks(bot) < missing.length + 2) {
    try { return await burrow(S, { force, maxWaitMs, leave, until }) } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `${err.message}; building a box instead`)
    }
  }
  if (buildBlocks(bot) < missing.length) {
    S.log('survival', `shelter: need ${missing.length} blocks, digging some`)
    try { await mine(S, 'dirt', missing.length - buildBlocks(bot) + 1, { maxDist: 8, maxMs: 60000, descend: false }) } catch (err) { if (err instanceof Abort) throw err }
    try { if (buildBlocks(bot) < missing.length && bestTool(bot, 'pickaxe')) await mine(S, 'stone', missing.length - buildBlocks(bot) + 1, { maxDist: 8, maxMs: 60000, descend: false }) } catch (err) { if (err instanceof Abort) throw err }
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
  const built = new Set()
  // Up to three passes: a mob or a late block update can refuse one block.
  for (const p of [...walls, ...walls, ...walls]) {
    check(S)
    if (attacker(bot, 3.5)) await waitCombat(S) // no block goes where it stands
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
    try { await placeAt(S, pickBuild(bot).name, p); placed++; built.add(key(p)) } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `shelter: could not fill ${p}: ${err.message}`)
    }
  }
  const sealed = walls.every((p) => isSolid(bot.blockAt(p)))
  S.log('survival', `shelter at ${here}: placed ${placed}, sealed=${sealed}`)
  if (walls.filter((p) => !isSolid(bot.blockAt(p))).length > 2) throw new Error('the shelter stays open')
  const clear = await waitMorning(S, { force, maxWaitMs, until, leave })
  if (leave && (until || !isNight(bot)) && (clear || !(await slipOut(S)))) {
    // Open a side where no water or lava waits behind the wall, best one that we
    // built. When there is none stay closed: the next way out is planned.
    const cells = (d) => [here.plus(d).offset(0, 1, 0), here.plus(d)]
    const dry = DIRS.filter((d) => cells(d).every((p) => !LIQ.includes(bot.blockAt(p)?.name) && !liquidNear(bot, p, LIQ)))
    const d = dry.find((q) => cells(q).some((p) => built.has(key(p)))) ?? dry[0]
    if (d) for (const p of cells(d)) await digHere(S, p).catch((err) => { if (err instanceof Abort) throw err })
  }
  return { sealed, placed, at: here }
}

// Sleep in a bed: an existing one nearby, one from the inventory, or one we
// craft (hunting sheep for wool if needed).
export async function sleepInBed(S, { force = false, maxMs = 15 * 60000 } = {}) {
  const bot = S.bot
  if (noNight(bot)) throw new Error('a bed explodes here')
  if (!force && !isNight(bot)) return 'it is day; cannot sleep'
  const bedIds = bot.registry.blocksArray.filter((b) => b.name.endsWith('_bed')).map((b) => b.id)
  // A block over either half makes a bed "obstructed".
  const lids = (b) => [b.position, ...DIRS.map((d) => b.position.plus(d)).filter((p) => bedIds.includes(bot.blockAt(p)?.type))].map((p) => p.offset(0, 1, 0)).filter((p) => !isFree(bot.blockAt(p)))
  // In a village the nearest bed has a villager in it, and ours stayed in the bag all night.
  const taken = (b) => String(b.getProperties().occupied) === 'true'
  // Ours first: we came near one in a house, on the far side of the wall or a floor down, and it was
  // "too far", with our own in the bag. One spent four nights in a row so.
  const found = bot.findBlock({ matching: bedIds, maxDistance: 32, useExtraInfo: (b) => !taken(b) && !lids(b).length })
  let bed = findItem(bot, (n) => n.endsWith('_bed')) ? null : found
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
    try { bed = await placeBed(S, item); placedBed = bed.position } catch (err) {
      if (err instanceof Abort || !found) throw err
      bed = found
    }
  }
  await goto(S, new GoalReach(bed.position, 2.5), { timeout: 30000 })
  for (const p of lids(bed)) await digAt(S, p, { reach: true })
  bot.handBusy = true // #4242: equipping while asleep desyncs the hotbar
  let slept = false
  try {
    // The server says why it refuses only in the action bar.
    let why = ''
    const onBar = (m) => { why = m.toString() }
    bot.on('actionBar', onBar)
    try { await bot.sleep(bot.blockAt(bed.position)) } catch (err) { throw new Error(`${err.message}${why ? ` (${why})` : ''}`) } finally { bot.removeListener('actionBar', onBar) }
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
    if (placedBed && !S.task?.aborted) {
      try { await digAt(S, placedBed, { reach: true }); await collectDrops(S, placedBed, 4, 3000) } catch {}
    }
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
  // In a shaft of ours there is no room for one, and the night was spent digging: make a niche.
  const rock = (p) => /^(stone|deepslate|tuff|granite|diorite|andesite|dirt|netherrack)$/.test(bot.blockAt(p)?.name) && !liquidNear(bot, p, LIQ)
  for (const [d, dig] of [false, ...exposed(bot) ? [] : [true]].flatMap((dig) => DIRS.map((d) => [d, dig]))) {
    const a = me.plus(d)
    const b = a.plus(d)
    const cells = [a.offset(0, 1, 0), a, b.offset(0, 1, 0), b]
    if (cells.every((p) => isFree(bot.blockAt(p)) || dig && rock(p)) && isSolid(bot.blockAt(a.offset(0, -1, 0))) && isSolid(bot.blockAt(b.offset(0, -1, 0)))) {
      if (dig) for (const p of cells) if (!isFree(bot.blockAt(p))) await digAt(S, p, { reach: true })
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
