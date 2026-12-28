// From diamond gear to netherite: obsidian, a portal, ancient debris, the
// upgrade template out of a bastion, and the smithing table.

import { Abort, check, sleep, dropJunk, makeRoom, count, cobbleCount, has, findItem, bestTool, tierOf, equipFor, attacker, digBlock, digAt, placeAt, placeNear, ensureItem, collectDrops, refused, waitCombat, goto, goals, Vec3 } from './core.js'
import { tunnel, distances, wallStock, near, downTo, ears, heard, guards, feet as me } from './tunnel.js'
import { travelToAny } from './surface.js'
import { mine } from './gather.js'
import { goFar, findPool } from './netherite.js'

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
export const inNether = (bot) => /nether/.test(bot.game.dimension)
const at = (bot, x, y, z) => bot.blockAt(new Vec3(x, y, z))
const name = (bot, x, y, z) => at(bot, x, y, z)?.name ?? 'unloaded'
const isAir = (n) => /^(cave_|void_)?air$/.test(n)
const solid = (b) => !!b && b.boundingBox === 'block'
const SMITHING = 'netherite_upgrade_smithing_template'

// ---------- obsidian ----------

// Pour water beside a lava pool: the lava under it turns to obsidian, and the
// water covers what is left, so nothing we stand next to can burn us. Then dig
// from the spot the water comes from.
export async function getObsidian(S, n) {
  const { bot } = S
  const start = count(bot, 'obsidian')
  const need = () => n - count(bot, 'obsidian')
  // Once we are there we take the whole pool, not only what we came for. Up to a
  // stack, and never the last of the pickaxe.
  const more = () => {
    const left = bot.inventory.items().filter((i) => /^(diamond|netherite)_pickaxe$/.test(i.name)).reduce((k, i) => k + i.maxDurability - (i.durabilityUsed ?? 0), 0)
    return Math.max(need(), Math.min(64 - count(bot, 'obsidian'), left - 200))
  }
  if (tierOf(bestTool(bot, 'pickaxe')?.name ?? '') < 3) throw new Error('obsidian needs a diamond pickaxe')
  for (let round = 0; need() > 0; round++) {
    check(S)
    await makeRoom(bot, 3)
    if (round >= 6) throw new Error(`obsidian: only ${count(bot, 'obsidian') - start} of ${n}`)
    if (!has(bot, 'water_bucket')) await fillBucket(S)
    // One big pool costs less time than two small ones.
    let spots = poolSpots(S, Math.min(need(), 9))
    if (!spots.length) spots = poolSpots(S, Math.min(need(), 5))
    const deep = !spots.length // better a pool where half of it burns than none
    if (deep) spots = poolSpots(S, Math.min(need(), 5), true)
    if (!spots.length) throw new Error('no lava pool in range')
    const goal = () => ({
      end: (x, y, z) => spots.some((s) => s.x === x && s.y === y && s.z === z),
      h: (x, y, z) => Math.min(...spots.map((s) => (Math.abs(s.x - x) + Math.abs(s.z - z)) * 12 + Math.abs(s.y - y) * 12)),
    })
    try { await tunnel(S, goal) } catch (err) {
      if (err instanceof Abort) throw err
      for (const s of spots) S.bad.add(`pool ${s}`)
      continue
    }
    const here = me(bot)
    S.bad.add(`pool ${here}`)
    const post = { cell: here, hold: true }
    const stay = holdStill(bot, post)
    try {
      await pour(S, here)
      await sleep(2500) // seven blocks at five ticks each
      if (!deep) {
        post.hold = false
        post.release()
        await scoop(S, here)
      }
      if (deep || !has(bot, 'water_bucket')) { post.hold = true; await digObsidian(S, here, more, post, deep) }
      else {
        await digDry(S, here, more)
        // What is left lies over lava, where a drop burns. Under water it does not,
        // and the lava below hardens too: that is quicker than another pool.
        const id = bot.registry.blocksByName.obsidian.id
        if (need() > 0 && bot.findBlocks({ matching: id, maxDistance: 9, count: 60 }).filter((p) => p.y === here.y - 1 && p.distanceTo(here) < 7.5).length >= 2) {
          S.log('survival', 'obsidian: the rest lies over lava, digging it under water')
          // The pool is full of holes by now, some with lava in them.
          if (!(await walk(S, here))) await goto(S, new goals.GoalBlock(here.x, here.y, here.z), { timeout: 10000, tries: 2, dig: false })
          await pour(S, here)
          await sleep(2500)
          post.cell = here
          post.hold = true
          await digObsidian(S, here, need, post, true)
        }
      }
    } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `obsidian: ${err.message}, going on`)
    } finally { stay() }
    S.log('survival', `obsidian: ${count(bot, 'obsidian') - start} in the bag, of ${n}`)
    // The water carried the drops off, and turned the lava under the holes to
    // obsidian too. Without it they lie still, on ground we can walk on.
    await scoop(S, here)
    if (!has(bot, 'water_bucket')) S.log('survival', `obsidian: the water at ${here} did not go back into the bucket, now ${name(bot, here.x, here.y, here.z)}`)
    await sleep(2000)
    await collectDrops(S, here, 9, 15000)
  }
  return count(bot, 'obsidian') - start
}

// Places to stand beside a pool with at least `min` open lava sources within
// reach of the arm.
// Lava with firm ground under it only: over more lava the obsidian we dig falls
// in and burns.
const firm = (bot, x, y, z) => name(bot, x, y - 1, z) !== 'lava'
export function poolSpots(S, min, deep = false) {
  const { bot } = S
  const listeners = ears(bot)
  const lava = bot.registry.blocksByName.lava
  const pool = bot.findBlocks({ matching: (b) => b.type === lava.id && b.metadata === 0, maxDistance: 48, count: 4000 })
    .filter((p) => isAir(name(bot, p.x, p.y + 1, p.z)) && (deep || firm(bot, p.x, p.y, p.z)) && !heard(listeners, p.x, p.y, p.z))
  const open = new Set(pool.map(String))
  const out = new Map()
  for (const p of pool) {
    for (const [dx, dz] of SIDES) {
      const s = new Vec3(p.x + dx, p.y + 1, p.z + dz)
      if (out.has(String(s)) || S.bad.has(`pool ${s}`)) continue
      if (!solid(bot.blockAt(s.offset(0, -1, 0))) || !isAir(bot.blockAt(s)?.name ?? '') || !isAir(name(bot, s.x, s.y + 1, s.z))) continue
      let k = 0
      for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) if (Math.hypot(x, z) <= 3.2 && open.has(String(s.offset(x, -1, z)))) k++
      if (k >= min) out.set(String(s), s)
    }
  }
  return [...out.values()].slice(0, 200)
}

async function pour(S, cell) {
  const { bot } = S
  if (!has(bot, 'water_bucket')) throw new Error('the water is gone') // a reflex used it
  bot.handBusy = true
  try {
    await bot.equip(findItem(bot, 'water_bucket'), 'hand')
    await bot.lookAt(cell.offset(0.5, 0, 0.5), true)
    await sleep(100)
    bot.activateItem()
    for (let i = 0; i < 20 && has(bot, 'water_bucket'); i++) await sleep(50)
  } finally { bot.handBusy = false }
  if (has(bot, 'water_bucket')) throw new Error('could not pour the water')
}

// Take the water at `cell` back.
async function scoop(S, cell) {
  const { bot } = S
  for (let i = 0; i < 4 && !has(bot, 'water_bucket'); i++) {
    await waitCombat(S)
    if (bot.entity.position.distanceTo(cell.offset(0.5, 0, 0.5)) > 2.5) await walk(S, cell)
    if (!has(bot, 'bucket')) return
    bot.handBusy = true
    try {
      await bot.equip(findItem(bot, 'bucket'), 'hand')
      await bot.lookAt(cell.offset(0.5, 0.4, 0.5), true)
      await sleep(100)
      bot.activateItem()
      for (let k = 0; k < 20 && !has(bot, 'water_bucket'); k++) await sleep(50)
    } finally { bot.handBusy = false }
  }
}

// Still water with air above it, nearest first.
export function waterNear(S, range) {
  const { bot } = S
  const water = bot.registry.blocksByName.water.id
  // From below, the nearest few hundred are all deep in the lake.
  for (const n of [200, 20000]) {
    const all = bot.findBlocks({ matching: (b) => b.type === water && b.metadata === 0, maxDistance: range, count: n })
    const open = all.filter((p) => isAir(name(bot, p.x, p.y + 1, p.z)))
    if (open.length || all.length < n) return open.slice(0, 200)
  }
  return []
}

export async function fillBucket(S, range = 64) {
  const { bot } = S
  if (!has(bot, 'bucket')) throw new Error('no bucket')
  const src = waterNear(S, range)
  if (!src.length) throw new Error('no water in range')
  const eye = bot.entity.position.offset(0, 1.62, 0)
  if (src.some((p) => p.offset(0.5, 0.8, 0.5).distanceTo(eye) < 3.5)) return scoopUp(S, src)
  // Without a pickaxe there is no digging, but a lake is walked to anyway.
  if (!bestTool(bot, 'pickaxe')) {
    if (!(await travelToAny(S, src, { reach: 2, what: 'water' }))) throw new Error('no way to the water')
    return scoopUp(S, src)
  }
  await tunnel(S, (b) => {
    const g = near(b, src[0], 1)
    return { h: (x, y, z) => Math.min(...src.slice(0, 40).map((p) => (Math.abs(p.x - x) + Math.abs(p.z - z)) * 8 + Math.abs(p.y + 1 - y) * 8)), end: (x, y, z) => src.some((p) => Math.abs(p.x - x) + Math.abs(p.z - z) === 1 && (y === p.y + 1 || y === p.y)), g }
  })
  await scoopUp(S, src)
}

// In the water anyway: any still water in reach will do, also deep under.
export async function dip(S) {
  const { bot } = S
  if (!has(bot, 'bucket') || has(bot, 'water_bucket')) return
  const eye = bot.entity.position.offset(0, 1.62, 0)
  const src = bot.findBlocks({ matching: (b) => b.name === 'water' && b.metadata === 0, maxDistance: 5, count: 60 }).filter((p) => p.offset(0.5, 0.8, 0.5).distanceTo(eye) < 3.5)
  if (!src.length) return
  try { await scoopUp(S, src); S.log('survival', 'filled the bucket while in the water') } catch (err) { if (err instanceof Abort) throw err }
}

async function scoopUp(S, src) {
  const { bot } = S
  if (has(bot, 'water_bucket') || !has(bot, 'bucket')) return // a reflex was faster
  const here = bot.entity.position
  const p = src.sort((a, b) => a.distanceTo(here) - b.distanceTo(here))[0]
  bot.handBusy = true
  try {
    await bot.equip(findItem(bot, 'bucket'), 'hand')
    await bot.lookAt(p.offset(0.5, 0.8, 0.5), true)
    await sleep(100)
    bot.activateItem()
    for (let i = 0; i < 20 && !has(bot, 'water_bucket'); i++) await sleep(50)
  } finally { bot.handBusy = false }
  if (!has(bot, 'water_bucket')) throw new Error('the bucket stayed empty')
}

// Fill the bucket wherever there is water: go on straight ahead until some
// comes into view.
export async function findWater(S) {
  const { bot } = S
  for (let i = 0; i < 14 && !has(bot, 'water_bucket'); i++) {
    check(S)
    try { await fillBucket(S, 112); return } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `water: ${err.message}`)
    }
    const me = bot.entity.position.floored()
    const [dx, dz] = [[1, 0], [0, 1], [-1, 0], [0, -1]][(S.waterDir ??= 0) % 4]
    try { await tunnel(S, (b) => near(b, { x: me.x + dx * 48, z: me.z + dz * 48 }, 8)) } catch (err) { if (err instanceof Abort) throw err; S.waterDir++ }
  }
  if (!has(bot, 'water_bucket')) throw new Error('no water found')
}

// The way to the pool fills the bag with rubble. Then no block could be picked up, none
// counted, and the whole pool was dug for the ten we came for.
async function roomFor(S, p) {
  const { bot } = S
  if (bot.inventory.emptySlotCount() || bot.inventory.items().some((i) => i.name === 'obsidian' && i.count < 64)) return
  await makeRoom(bot, 3, p)
}

// One block of obsidian takes ten seconds, and the combat reflex leaves busy hands alone: a
// creeper walked up to one in full diamond and killed it from full health. So look out while
// we dig, and let go when somebody comes. False when that happened.
async function chip(S, p) {
  const { bot } = S
  if (attacker(bot)) return false
  let cut = false
  bot.handBusy = true
  const iv = setInterval(() => { if (!cut && attacker(bot)) { cut = true; bot.stopDigging() } }, 100)
  try {
    await equipFor(S, bot.blockAt(p))
    if (!cut) await bot.dig(bot.blockAt(p), true)
  } catch { if (S.task?.aborted) throw new Abort() } finally { clearInterval(iv); bot.handBusy = false }
  return !cut
}

// With the water back in the bucket the obsidian lies dry, and what we dig stays
// where it falls. We step down into the first hole and go on from there at the
// height of the pool: every drop then lies at our feet. Nothing that touches
// lava is dug, so none flows in.
async function digDry(S, here, need) {
  const { bot } = S
  const id = bot.registry.blocksByName.obsidian.id
  const tried = new Set()
  const next = () => {
    const me = bot.entity.position
    return bot.findBlocks({ matching: id, maxDistance: 10, count: 200 })
      .filter((p) => p.y === here.y - 1 && !tried.has(String(p)) && p.distanceTo(here) < 8.5 &&
        isAir(name(bot, p.x, p.y + 1, p.z)) && isAir(name(bot, p.x, p.y + 2, p.z)) && solid(at(bot, p.x, p.y - 1, p.z)) &&
        !/lava|magma/.test(SIDES.map(([dx, dz]) => name(bot, p.x + dx, p.y, p.z + dz) + name(bot, p.x + dx, p.y + 1, p.z + dz)).join() + name(bot, p.x, p.y - 1, p.z)))
      .sort((a, b) => Math.hypot(a.x + 0.5 - me.x, a.z + 0.5 - me.z) - Math.hypot(b.x + 0.5 - me.x, b.z + 0.5 - me.z))[0]
  }
  // Straight into the hole beside us, whose floor and sides we know: the planner
  // now and then finds no way down one block, and ten drops stayed behind.
  const stepIn = async (p) => {
    const off = () => Math.hypot(p.x + 0.5 - bot.entity.position.x, p.z + 0.5 - bot.entity.position.z)
    if (off() > 2.2 || SIDES.some(([dx, dz]) => name(bot, p.x + dx, p.y, p.z + dz) === 'lava')) return false
    try {
      for (let i = 0; i < 40 && off() > 0.35 && !bot.hazard; i++) {
        check(S)
        await bot.look(Math.atan2(bot.entity.position.x - p.x - 0.5, bot.entity.position.z - p.z - 0.5), 0, true)
        bot.setControlState('forward', true)
        await sleep(25)
      }
    } finally { bot.setControlState('forward', false) }
    return off() <= 0.6
  }
  for (let wait = 0; need() > 0;) {
    check(S)
    await waitCombat(S)
    const p = next()
    if (!p) {
      if (++wait > 12) break // the last of the water takes a few seconds to go
      await sleep(500)
      continue
    }
    tried.add(String(p))
    const by = () => Math.hypot(p.x + 0.5 - bot.entity.position.x, p.z + 0.5 - bot.entity.position.z)
    if (by() > 1.5) {
      try { await goto(S, new goals.GoalNear(p.x, p.y, p.z, 1), { timeout: 5000, tries: 1, dig: false, place: false }) } catch (err) { if (err instanceof Abort) throw err }
      if (by() > 3) continue
    }
    await roomFor(S, p)
    const had = count(bot, 'obsidian')
    for (let i = 0; i < 20 && !bot.entity.onGround; i++) await sleep(50)
    if (!(await chip(S, p))) { tried.delete(String(p)); continue }
    for (let i = 0; i < 8 && count(bot, 'obsidian') === had; i++) await sleep(50)
    if (count(bot, 'obsidian') === had && !(await refused(S, p))) {
      if (!(await stepIn(p))) try { await goto(S, new goals.GoalBlock(p.x, p.y, p.z), { timeout: 3000, tries: 1, dig: false, place: false }) } catch (err) { if (err instanceof Abort) throw err }
      for (let i = 0; i < 6 && count(bot, 'obsidian') === had; i++) await sleep(50)
    }
    if (process.env.DEBUG_TUNNEL) S.log('tunnel', `dry obsidian ${p}: have ${count(bot, 'obsidian')}`)
  }
}

// The current carries drops off, onto lava at the edge as often as not. So dig
// only the eight blocks around our feet, whose drops we pick up on the spot,
// then move out to the next place in the middle of the obsidian.
function lavaBy(bot, c) {
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (const y of [-1, 0]) if (name(bot, c.x + x, c.y + y, c.z + z) === 'lava') return true
  return false
}
async function digObsidian(S, here, need, post, deep) {
  const { bot } = S
  const id = bot.registry.blocksByName.obsidian.id
  const tried = new Set()
  const again = new Set()
  let slips = 0
  const around = (c) => {
    const out = []
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
      if ((x || z) && bot.blockAt(c.offset(x, -1, z))?.type === id && (deep || firm(bot, c.x + x, c.y - 1, c.z + z)) && !tried.has(String(c.offset(x, -1, z)))) out.push(c.offset(x, -1, z))
    }
    return out
  }
  // The water carries many drops out of our reach. We pick them up afterwards, so
  // they count as ours, or we would dig twice as many as we need.
  const afloat = () => Object.values(bot.entities).filter((e) => e.name === 'item' && e.position.distanceTo(here) < 9 && e.getDroppedItem?.()?.name === 'obsidian').length
  while (need() - afloat() > 0) {
    check(S)
    await waitCombat(S)
    if (Math.hypot(post.cell.x + 0.5 - bot.entity.position.x, post.cell.z + 0.5 - bot.entity.position.z) > 1.5 && !(await walk(S, post.cell))) await walk(S, here) // a fight took us away
    const p = around(post.cell)[0]
    if (!p) {
      const from = post.cell
      const next = bot.findBlocks({ matching: id, maxDistance: 8, count: 120 })
        .filter((q) => q.y === here.y - 1 && !tried.has(`stand ${q}`) && q.distanceTo(here) < 7.5)
        .map((q) => q.offset(0, 1, 0))
        .filter((c) => !lavaBy(bot, c)) // the water does not reach all of a big pool
        .map((c) => ({ c, k: Math.min(need(), around(c).length) }))
        .filter((o) => o.k >= Math.min(2, need()))
        .sort((x, y) => y.k - x.k || x.c.distanceTo(from) - y.c.distanceTo(from))[0]
      if (!next) break
      tried.add(`stand ${next.c.offset(0, -1, 0)}`)
      post.hold = false
      post.release()
      const there = await walk(S, next.c)
      post.cell = there ? next.c : from
      post.hold = true
      if (!there) await walk(S, from)
      continue
    }
    tried.add(String(p))
    await roomFor(S, p)
    const had = count(bot, 'obsidian')
    // a dig that starts in the air is timed for the air: five times as long
    let still = 0
    for (let i = 0; i < 60 && still < 3; i++) { still = bot.entity.onGround ? still + 1 : 0; await sleep(50) }
    if (still < 3 && ++slips > 3) break // no footing here
    if (still < 3) { tried.delete(String(p)); if (!(await walk(S, post.cell))) await walk(S, here); continue }
    if (!(await chip(S, p))) { tried.delete(String(p)); continue }
    for (let i = 0; i < 24 && count(bot, 'obsidian') === had; i++) await sleep(50)
    if (count(bot, 'obsidian') === had && !again.has(String(p)) && await refused(S, p)) { again.add(String(p)); tried.delete(String(p)) }
    if (process.env.DEBUG_TUNNEL) S.log('tunnel', `obsidian ${p} from ${post.cell}: have ${count(bot, 'obsidian')}`)
  }
  post.hold = false
  post.release()
  await walk(S, here)
}

// The water pushes us off, and digging while afloat takes five times as long:
// step against it every tick. post: { cell, hold }.
function holdStill(bot, post) {
  const keys = ['forward', 'back', 'left', 'right', 'jump']
  let held = false
  // Let go when the walk begins: a key left down cancels the opposite one, and
  // then no walk gets anywhere.
  const release = () => { if (held) for (const k of keys) bot.setControlState(k, false); held = false }
  const tick = () => {
    // The fight has the keys: with ours on top it stood still beside a lit creeper.
    const c = bot.reflex?.combat
    if (!post.hold || bot.hazard || c?.fleeing || c?.target) return release()
    held = true
    const { cell } = post
    const p = bot.entity.position
    const dx = cell.x + 0.5 - p.x
    const dz = cell.z + 0.5 - p.z
    const far = Math.hypot(dx, dz)
    const yaw = bot.entity.yaw
    const ahead = -Math.sin(yaw) * dx - Math.cos(yaw) * dz
    const left = -Math.cos(yaw) * dx + Math.sin(yaw) * dz
    const on = (v) => far > 0.1 && far < 2 && v > 0.07
    bot.setControlState('forward', on(ahead))
    bot.setControlState('back', on(-ahead))
    bot.setControlState('left', on(left))
    bot.setControlState('right', on(-left))
    // Fallen into a hole we dug: out of it. Two bots floated there for minutes.
    bot.setControlState('jump', p.y < cell.y - 0.2)
  }
  bot.on('physicsTick', tick)
  post.release = release
  return () => { bot.removeListener('physicsTick', tick); release() }
}

async function walk(S, cell, ms = 4000) {
  const { bot } = S
  const end = Date.now() + ms
  try {
    while (Date.now() < end) {
      check(S)
      if (bot.hazard && bot.hazard !== 'fall') return false // the reflex steers
      const p = bot.entity.position
      const dx = cell.x + 0.5 - p.x
      const dz = cell.z + 0.5 - p.z
      const d = Math.hypot(dx, dz)
      if (d < 0.3 && p.y > cell.y - 0.3) return true
      const k = Math.min(0.9, d) / (d || 1)
      const n = new Vec3(p.x + dx * k, p.y + 0.2, p.z + dz * k).floored()
      const feet = name(bot, n.x, n.y, n.z)
      const under = name(bot, n.x, n.y - 1, n.z)
      const ok = !/lava|fire|magma/.test(feet + under) && (feet === 'water' || under === 'water' || under === 'nether_portal' || solid(at(bot, n.x, n.y - 1, n.z)))
      if (!ok) return false
      bot.look(Math.atan2(-dx, -dz), 0, true)
      bot.setControlState('forward', true)
      bot.setControlState('jump', p.y < cell.y - 0.05)
      await sleep(25)
    }
    return false
  } finally { bot.setControlState('forward', false); bot.setControlState('jump', false) }
}

// ---------- portal ----------

// Carve the frame out of solid rock around us: closed on all sides, so nothing
// can walk up while we build. Returns once we are on the other side.
// When something cut us off, the next call goes on with the same frame unless
// the bag holds enough for a new one.
const FRAME = [[-1, 0], [-1, 1], [-1, 2], [0, 3], [1, 3], [2, 0], [2, 1], [2, 2], [1, -1], [0, -1]]
// A portal can come out in the open air, on four blocks of obsidian high over the lava. Without
// a block to lay there is no way off it: one had none, went looking for trees in the Nether,
// and was in the lava twice.
export async function stonesFor(S, n = 64) {
  const { bot } = S
  if (inNether(bot) || cobbleCount(bot) >= n) return
  S.log('survival', `stones for the other side: ${cobbleCount(bot)}/${n}`)
  try { await mine(S, 'stone', n - cobbleCount(bot)) } catch (err) { if (err instanceof Abort) throw err; S.log('survival', `stones for the other side: ${err.message}`) }
}

export async function buildPortal(S, { mend = false } = {}) {
  const { bot } = S
  if (!mend) await stonesFor(S)
  const have = count(bot, 'obsidian')
  let site = mend || have < 10 ? S.portalAt : portalSite(S)
  if (!site && have >= 10) { // on sand or beside water: there is rock further down
    const y = Math.floor(bot.entity.position.y) - 12
    await tunnel(S, (b) => downTo(b, y))
    site = portalSite(S)
  }
  if (!site) throw new Error(have < 10 ? `a portal needs 10 obsidian, have ${have}` : 'no solid rock for a portal near by')
  const { o, d } = site // o: left inner cell at the bottom, d: direction to the right one
  const cell = (i, j) => o.offset(d.x * i, j, d.z * i)
  const is = (c, n) => bot.blockAt(c)?.name === n
  const need = FRAME.filter(([i, j]) => !is(cell(i, j), 'obsidian')).length
  if (have < need) throw new Error(`a portal needs ${need} obsidian, have ${have}`)
  const lit = is(o, 'nether_portal')
  if (!lit && !has(bot, 'flint_and_steel')) throw new Error('no flint and steel')
  S.portalAt = site
  // Into the frame, or in front of it when it burns already: no tunnel ends in
  // a portal. The floor under o is the last to go in and may still be open.
  const c = solid(bot.blockAt(cell(0, -1))) ? o : cell(1, 0)
  await tunnel(S, () => ({ end: (x, y, z) => Math.abs(c.x - x) + Math.abs(c.z - z) <= (lit ? 1 : 0) && y === c.y, h: (x, y, z) => (Math.abs(c.x - x) + Math.abs(c.z - z)) * 10 + Math.abs(c.y - y) * 10 }))
  if (lit) {
    await enterPortal(S, o)
    S.portalAt = null
    return
  }
  // The server can refuse a dig, and the block is back a moment later: when it
  // does not burn, ask for the real blocks and go over the frame once more.
  for (let t = 0; ; t++) {
    try { await frame(S, cell, c); break } catch (err) {
      if (t >= 2 || err.message !== DARK) throw err
      S.log('survival', `${err.message}: looking over the frame`)
      await bot.equip(bestTool(bot, 'pickaxe'), 'hand')
      for (const [i, j] of [...FRAME, ...INSIDE]) bot.askBlock(cell(i, j))
      await sleep(500)
    }
  }
  await enterPortal(S, cell(0, 0))
  S.portalAt = null
}

// The portal we came by has gone out, or lost some of its frame: mend it, and
// through it. Without this a bot gave up all its plans beside three missing blocks.
export async function mendPortal(S, door) {
  const { bot } = S
  let best = null
  for (const d of [new Vec3(1, 0, 0), new Vec3(0, 0, 1)]) for (let i = -2; i <= 1; i++) for (let y = -3; y <= 1; y++) for (let k = -1; k <= 1; k++) {
    const o = door.offset(d.x * i + d.z * k, y, d.z * i + d.x * k)
    const n = FRAME.filter(([a, j]) => name(bot, o.x + d.x * a, o.y + j, o.z + d.z * a) === 'obsidian').length
    if (n > (best?.n ?? 3)) best = { n, o, d }
  }
  S.log('survival', `the portal is out, ${best ? `${10 - best.n} blocks of the frame are missing` : 'and nothing is left of it'}`)
  const need = best ? 10 - best.n : 10
  if (count(bot, 'obsidian') < need) {
    if (inNether(bot)) throw new Error(`the portal at ${door} is gone`)
    if (!has(bot, 'water_bucket')) await findWater(S)
    await findPool(S)
    await getObsidian(S, need)
  }
  if (!has(bot, 'flint_and_steel')) await ensureItem(S, 'flint_and_steel', 1)
  if (best) {
    await goFar(S, best.o, () => false, inNether(bot) ? [8, 100] : [-60, 200])
    S.portalAt = { o: best.o, d: best.d }
  }
  await buildPortal(S, { mend: !!best })
}

const DARK = 'the portal does not light'
const INSIDE = [[0, 0], [0, 1], [0, 2], [1, 1], [1, 0], [1, 2]]
// Everything that is still missing of the frame, and the fire. c: where we stand.
async function frame(S, cell, c) {
  const { bot } = S
  const o = cell(0, 0)
  for (const [i, j] of INSIDE) await clear(S, cell(i, j))
  let post = c // where we place from: a fight takes us away from it
  const put = async (i, j) => {
    const p = cell(i, j)
    for (let k = 0; k < 4 && bot.blockAt(p)?.name !== 'obsidian'; k++) {
      try {
        // The way back to our post may have closed this very cell against lava.
        if (attacker(bot) || !me(bot).equals(post)) await stand(S, post)
        await clear(S, p)
        await placeAt(S, 'obsidian', p)
      } catch (err) {
        if (err instanceof Abort || k === 3) throw err
        await sleep(250)
      }
    }
  }
  if (!c.equals(o)) await put(0, -1)
  await stand(S, post = o)
  for (let j = 0; j < 3; j++) await put(-1, j)
  await put(0, 3)
  await put(1, -1)
  await stand(S, post = cell(1, 0))
  for (let j = 0; j < 3; j++) await put(2, j)
  await put(1, 3)
  await put(0, -1)
  await stand(S, cell(1, 0))
  await light(S, cell(0, -1), cell(0, 0))
}

async function clear(S, p) {
  const { bot } = S
  for (let i = 0; i < 8; i++) {
    const b = bot.blockAt(p)
    if (!b || b.boundingBox === 'empty' && b.name !== 'fire') return
    await waitCombat(S)
    bot.handBusy = true
    try {
      await equipFor(S, b)
      for (let k = 0; k < 20 && !bot.entity.onGround; k++) await sleep(50) // in the air the server refuses it
      await digBlock(S, b)
    } finally { bot.handBusy = false }
  }
}

// A fight pushes us about: once it is over, walk again.
async function stand(S, c) {
  for (let i = 0; i < 5; i++) {
    await waitCombat(S)
    if (await walk(S, c)) { if (!attacker(S.bot)) { await sleep(100); return } } else await tunnel(S, (b) => near(b, c, 0))
  }
  throw new Error(`cannot stand at ${c}`)
}

// Around the frame (4 wide, 5 high) and one block further everything has to be
// rock, or closed-off air of our own tunnel; no liquid anywhere near.
function portalSite(S) {
  const { bot } = S
  const m = me(bot)
  let best = null
  for (let r = 0; r <= 10; r++) {
    for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) for (let y = -4; y <= 6; y++) {
      if (Math.max(Math.abs(x), Math.abs(z)) !== r) continue
      for (const d of [new Vec3(1, 0, 0), new Vec3(0, 0, 1)]) {
        const o = m.offset(x, y, z)
        const k = siteCost(bot, o, d)
        if (k === null) continue
        const c = k + (Math.abs(x) + Math.abs(z) + Math.abs(y)) * 2
        if (!best || c < best.c) best = { c, o, d }
      }
    }
    if (best && r >= 3) return best
  }
  return best
}
function siteCost(bot, o, d) {
  const w = new Vec3(d.z, 0, d.x) // across the frame
  let air = 0
  for (let i = -2; i <= 3; i++) for (let j = -2; j <= 4; j++) for (let k = -1; k <= 1; k++) {
    const b = bot.blockAt(o.offset(d.x * i + w.x * k, j, d.z * i + w.z * k))
    if (!b || /lava|water|bedrock|gravel|sand$|obsidian|spawner|chest|magma|fire|portal/.test(b.name)) return null
    if (b.boundingBox !== 'block') { air++; if (k === 0 && (i === -2 || i === 3 || j === -2)) return null }
  }
  return air > 8 ? null : air * 3
}

async function light(S, floor, inside) {
  const { bot } = S
  for (let i = 0; i < 2; i++) {
    await clear(S, inside) // an old fire is in the way of a new one
    await waitCombat(S)
    bot.handBusy = true
    try {
      await bot.equip(findItem(bot, 'flint_and_steel'), 'hand')
      await bot.activateBlock(bot.blockAt(floor), new Vec3(0, 1, 0))
    } finally { bot.handBusy = false }
    for (let k = 0; k < 30; k++) { await sleep(100); if (bot.blockAt(inside)?.name === 'nether_portal') return } // a busy server takes its time
  }
  throw new Error(DARK)
}

export async function enterPortal(S, cell) {
  const { bot } = S
  const from = bot.game.dimension
  S.crossing = Date.now() + 60000 // this change of dimension is our own
  for (let i = 0; i < 4 && bot.game.dimension === from; i++) {
    await walk(S, cell, 3000)
    for (let k = 0; k < 100 && bot.game.dimension === from; k++) { check(S); await sleep(100) }
    if (bot.game.dimension !== from) break
    const p = bot.entity.position
    S.log('survival', `in the portal at ${cell} for ten seconds: standing at ${p.x.toFixed(2)} ${p.y.toFixed(2)} ${p.z.toFixed(2)} in ${bot.blockAt(p)?.name}, hazard ${bot.hazard ?? 'none'}`)
    // Whoever has just come through has to be out of it for a moment first.
    const alongX = [1, -1].some((d) => /portal/.test(bot.blockAt(cell.offset(d, 0, 0))?.name ?? ''))
    const d = i % 2 ? -1 : 1
    await walk(S, alongX ? cell.offset(0, 0, d) : cell.offset(d, 0, 0), 1500)
    await sleep(1000)
  }
  if (bot.game.dimension === from) throw new Error('the portal did not take us')
  for (let k = 0; k < 100 && !(bot.blockAt(bot.entity.position) && bot.entity.onGround); k++) await sleep(100)
  await sleep(1000)
  S.dug?.clear() // coordinates of the other side
  S.portals ??= {}
  S.portals[bot.game.dimension] = me(bot)
  S.trail = [me(bot)]
  S.log('survival', `through the portal: ${bot.game.dimension} at ${me(bot)}`)
}

// ---------- bastion ----------

const LOOT = /template|netherite|ancient_debris|diamond|gold_ingot|iron_ingot|golden_apple|golden_carrot|cooked_|^arrow$|crossbow|^(gold|iron|diamond|netherite)_block$/

// Chests of a bastion in the loaded chunks, nearest first.
export function bastionChests(S) {
  const { bot } = S
  const id = bot.registry.blocksByName.chest.id
  const wall = bot.registry.blocksArray.filter((b) => /^(chiseled_|cracked_)?polished_blackstone/.test(b.name)).map((b) => b.id)
  return bot.findBlocks({ matching: id, maxDistance: 180, count: 60 })
    .filter((p) => !S.bad.has(`chest ${p}`) && bot.findBlock({ point: p, matching: wall, maxDistance: 7 }) &&
      !bot.findBlock({ point: p, matching: bot.registry.blocksByName.crying_obsidian.id, maxDistance: 9 })) // a ruined portal
}

// Open a chest from below, out of our own tunnel. Piglins only mind when they
// see it, and through the floor nobody does.
export async function lootChest(S, p, { strict = false, item = SMITHING } = {}) {
  const { bot } = S
  const below = (x, y, z) => x === p.x && z === p.z && (y === p.y - 2 || y === p.y - 3)
  const beside = (x, y, z) => Math.abs(x - p.x) + Math.abs(z - p.z) === 1 && y <= p.y && y >= p.y - 2
  // From afar the search gives up before it has found the way round the lava sea.
  // Under or over the chest first, at any height, and the climb from there.
  const me = bot.entity.position
  if (Math.hypot(p.x - me.x, p.z - me.z) > 24) {
    try { await tunnel(S, (b) => near(b, { x: p.x, z: p.z }, 8)) } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `closer to the chest at ${p}: ${err.message}`)
    }
  }
  // staying hidden is part of what a way costs, so it comes from below if it can
  const end = (x, y, z) => below(x, y, z) || beside(x, y, z)
  try { await tunnel(S, (b) => ({ end, h: near(b, p.offset(0, -2, 0), 2).h }), { strict }) } catch (err) {
    if (err instanceof Abort || !strict || !/no way to dig/.test(err.message)) throw err
    // From under the lava sea, mostly: look for the way round.
    const ends = [[0, -2, 0], [0, -3, 0]]
    for (const [x, z] of SIDES) for (const y of [0, -1, -2]) ends.push([x, y, z])
    const h = await distances(S, ends.map((e) => p.offset(...e)))
    if (!h) throw err
    S.log('survival', `chest at ${p}: the long way round`)
    await tunnel(S, () => ({ end, h }), { strict })
  }
  await waitCombat(S)
  const wall = bot.reflex?.wall
  if (wall?.on) {
    await wallStock(S)
    if (bot.reflex.survival.stones().reduce((n, i) => n + i.count, 0) < 16) throw new Error('somebody on guard there, and too few blocks for a wall')
    wall.looting = p
  }
  const got = {}
  let w = null
  try {
    if (wall?.on && wall.open().length) await wall.close()
    await makeRoom(bot)
    // The tunnel closed the room behind it, over the chest too: open that last,
    // and not while a brute stands there.
    const lid = p.offset(0, 1, 0)
    if (bot.blockAt(lid)?.boundingBox === 'block') {
      for (const t0 = Date.now(); guards(bot, lid, 4).length; await sleep(100)) {
        check(S)
        if (Date.now() - t0 > 8000) throw new Error('somebody on guard there')
      }
      if (!(await digBlock(S, bot.blockAt(lid)))) throw new Error('somebody on guard there')
    }
    bot.handBusy = true
    w = await Promise.race([bot.openContainer(bot.blockAt(p)), sleep(3000).then(() => { throw new Error('the chest does not open') })])
    // What we came for first, then the rest as far as there is room.
    const loot = w.containerItems().filter((it) => it.name === item || LOOT.test(it.name))
    for (const it of loot.sort((a, b) => (b.name === item) - (a.name === item))) {
      const fits = w.slots.slice(w.inventoryStart, w.inventoryEnd).some((s) => !s || s.type === it.type && s.count + it.count <= s.stackSize)
      if (!fits && it.name !== item) continue
      const left = w.slots.slice(w.inventoryStart, w.inventoryEnd).filter((s) => !s).length
      if (left < 4 && it.name !== item && !/gold|netherite|debris|golden_apple/.test(it.name)) continue // room to craft with
      try { await w.withdraw(it.type, null, it.count); got[it.name] = (got[it.name] ?? 0) + it.count } catch (err) {
        S.log('survival', `loot ${it.name}: ${err.message}`)
        if (it.name === item) throw err // the chest is not done yet
        break
      }
    }
  } finally {
    if (w) bot.closeWindow(w)
    await sleep(200)
    bot.handBusy = false
    if (wall) wall.looting = null
  }
  if (wall?.on && wall.open().length) await wall.close() // over the chest too
  S.log('survival', `chest at ${p}: ${JSON.stringify(got)}`)
  return got
}

// Loot the bastions in sight until we hold `item`.
export async function lootBastion(S, item = SMITHING) {
  const wall = S.bot.reflex?.wall ?? {}
  const was = wall.on
  wall.on = true // brutes live there
  try { return await lootChests(S, item) } finally { wall.on = was }
}

async function lootChests(S, item) {
  const { bot } = S
  const all = {}
  let opened = 0
  let guarded = [] // someone heavy stood there: once more when the rest is done
  let second = false
  for (;;) {
    check(S)
    if (has(bot, item)) return { found: true, opened, got: all }
    // First the chests we can open from below without a hole into any room.
    const list = bastionChests(S)
    const p = list.find((c) => !S.bad.has(`hidden ${c}`)) ?? list[0]
    if (!p && guarded.length && !second) {
      for (const c of guarded) S.bad.delete(`chest ${c}`)
      guarded = []
      second = true
      continue
    }
    if (!p) return { found: false, opened, got: all }
    const strict = !S.bad.has(`hidden ${p}`)
    S.bad.add(`${strict ? 'hidden' : 'chest'} ${p}`)
    try {
      const got = await lootChest(S, p, { strict, item })
      S.bad.add(`chest ${p}`)
      opened++
      for (const [k, v] of Object.entries(got)) all[k] = (all[k] ?? 0) + v
    } catch (err) { if (err instanceof Abort) throw err; if (/on guard/.test(err.message)) guarded.push(p); S.log('survival', `chest at ${p}${strict ? ' from below' : ''}: ${err.message}`) }
  }
}

// ---------- smithing ----------

// prismarine-windows still thinks a smithing table has three slots; it has had
// four since 1.20: template, item, ingot, result.
export function patchSmithing(bot) {
  if (bot._smithingPatch) return
  bot._smithingPatch = true
  bot._client.on('open_window', () => {
    const w = bot.currentWindow
    if (w?.type !== 'minecraft:smithing' || w.inventoryStart !== 3) return
    w.inventoryStart = 4
    w.inventoryEnd = 40
    w.hotbarStart = 31
    w.craftingResultSlot = 3
    if (w.slots.length < 40) w.slots.push(null)
  })
}

// Upgrade one diamond item.
export async function upgrade(S, item) {
  const { bot } = S
  const to = item.replace('diamond_', 'netherite_')
  for (const n of [SMITHING, 'netherite_ingot']) if (!has(bot, n)) throw new Error(`no ${n}`)
  let t = bot.findBlock({ matching: bot.registry.blocksByName.smithing_table.id, maxDistance: 4 })
  if (!t) {
    if (!has(bot, 'smithing_table')) await ensureItem(S, 'smithing_table', 1)
    t = await placeNear(S, 'smithing_table')
    S.placed.push(t.position)
  }
  patchSmithing(bot)
  // worn pieces have to come off first
  const slot = [5, 6, 7, 8].find((s) => bot.inventory.slots[s]?.name === item)
  await makeRoom(bot, 2) // or it falls on the ground
  if (slot) await bot.unequip({ 5: 'head', 6: 'torso', 7: 'legs', 8: 'feet' }[slot])
  bot.handBusy = true
  let w = null
  try {
    w = await bot.openBlock(t)
    const find = (n) => { for (let i = w.inventoryStart; i < w.inventoryEnd; i++) if (w.slots[i]?.name === n) return i; return -1 }
    const put = async (n, dest) => {
      const from = find(n)
      if (from < 0) throw new Error(`no ${n} in the bag`)
      const many = w.slots[from].count > 1
      await bot.clickWindow(from, 0, 0)
      await bot.clickWindow(dest, 1, 0)
      if (many) await bot.clickWindow(from, 0, 0)
    }
    await put(SMITHING, 0)
    await put(item, 1)
    await put('netherite_ingot', 2)
    for (let i = 0; i < 40 && w.slots[3]?.name !== to; i++) await sleep(50)
    if (w.slots[3]?.name !== to) throw new Error(`the smithing table shows ${w.slots[3]?.name ?? 'nothing'}`)
    await bot.clickWindow(3, 0, 0)
    let empty = -1
    for (let i = w.inventoryStart; i < w.inventoryEnd && empty < 0; i++) if (!w.slots[i]) empty = i
    // What lay about came into the last free slot meanwhile: change places with some
    // stones and let those go. Netherite leggings fell out of the hand here, for good.
    for (let i = w.inventoryStart; i < w.inventoryEnd && empty < 0; i++) if (/^(cobble|netherrack|blackstone|coal$|stick$)/.test(w.slots[i]?.name ?? '')) empty = i
    for (let i = w.inventoryStart; i < w.inventoryEnd && empty < 0; i++) if (!/netherite|diamond|gold|emerald|totem|enchanted|shield|bucket|pickaxe|crafting_table/.test(w.slots[i]?.name ?? '')) empty = i
    const full = !!w.slots[empty]
    await bot.clickWindow(empty, 0, 0)
    if (full) await bot.clickWindow(-999, 0, 0)
    await sleep(150)
  } finally {
    if (w) bot.closeWindow(w)
    await sleep(200)
    bot.handBusy = false
  }
  if (!has(bot, to)) throw new Error(`no ${to} after smithing`)
  S.log('survival', `smithed ${to}`)
}
