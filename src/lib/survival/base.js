// A place to live: a house with chests, furnaces, a workbench and a bed, torches
// round it, and a field with water in the middle. And the way back to it.

import { Vec3 } from 'vec3'
import { Abort, check, sleep, count, has, findItem, isLog, plankEquiv, waitCombat, ensureItem, collectDrops, clearPlant, digAt, placeAt, goto, goals, cobbleCount, smelt, pickUpPlaced } from './core.js'
import { exposed, climb, gatherWood, mine, hunt, FOODS } from './gather.js'
import { harvestCrops } from './extra.js'
import { tunnel, near } from './tunnel.js'
import { enterPortal, mendPortal, stonesFor, fillBucket, inNether } from './nether.js'
import { goFar } from './netherite.js'
import { openChest, walkNear } from './places.js'

const HOUSE = { design: 'house', width: 9, depth: 7, height: 3, window: 'fence', chests: 4, name: 'base' }
const quiet = (err) => { if (err instanceof Abort) throw err }

// ---------- the way home ----------

// Back through the portal we came by.
export async function leaveNether(S) {
  if (inNether(S.bot)) await throughPortal(S)
}

// The way we went since we came into the Nether, a point every four blocks and no
// loops. Between a mine at y=15 and the portal on a hill lies a sea of lava, and a
// plan straight up ends under it: one bot never got home from there.
export function watchWay(S) {
  const { bot } = S
  let n = 0
  bot.on('physicsTick', () => {
    if (++n % 10 || !(bot.health > 0) || !bot.entity.onGround) return
    if (inNether(bot)) stepOn(S.way ??= [], bot.entity.position.floored())
    else if (S.way?.length) S.way = []
  })
}
export function stepOn(way, p) {
  if (way.at(-1)?.distanceTo(p) < 4) return
  const i = way.findIndex((q) => q.distanceTo(p) < 3)
  if (i < 0) way.push(p)
  else way.length = i + 1
}
async function wayBack(S) {
  const { bot } = S
  const way = [...S.way ?? []]
  if (way.length < 2) throw new Error('no way back known')
  const far = (p) => p.distanceTo(bot.entity.position)
  S.log('survival', `back the way we came: ${way.length} points`)
  // Not simply the nearest point: that one lies on the way back itself, and led all the way to
  // the bastion and out again. A point is about four blocks of way. Straight down there is often
  // a cavern in between with no way through, so height counts most.
  let open = way.map((p, k) => ({ p, k }))
  const cost = ({ p, k }) => Math.hypot(p.x - bot.entity.position.x, p.z - bot.entity.position.z) * 1.5 + Math.abs(p.y - bot.entity.position.y) * 4 + k * 4
  let i = -1
  for (let t = 0; t < 4 && i < 0 && open.length; t++) {
    const to = open.reduce((a, b) => (cost(b) < cost(a) ? b : a))
    try { await tunnel(S, (b) => near(b, to.p, 2), { tries: 4 }); i = to.k } catch (err) { if (err instanceof Abort) throw err }
    open = open.filter((o) => o.p.distanceTo(to.p) > 12)
  }
  if (i < 0) i = way.reduce((k, p, j) => (far(p) < far(way[k]) ? j : k), 0)
  for (let failed = 0; ; i = Math.max(0, i - 3)) {
    try { await tunnel(S, (b) => near(b, way[i], 2), { tries: 4 }); failed = 0 } catch (err) { if (err instanceof Abort || ++failed > 5) throw err }
    if (!i) return
  }
}

// To the other side, by the portal we know on this one.
export async function throughPortal(S) {
  if (!inNether(S.bot)) { await stonesFor(S); return toPortal(S) }
  // Behind walls on the way as well: with its armour done, still inside the bastion, one set
  // out for home without them, went for a magma cube, and three brutes had it in two seconds.
  const wall = S.bot.reflex?.wall ?? {}
  const was = wall.on
  wall.on = true
  try {
    try { await toPortal(S) } catch (err) {
      if (err instanceof Abort || !(S.way?.length > 1)) throw err
      S.log('survival', `to the portal: ${err.message}`)
      await wayBack(S)
      await toPortal(S)
    }
  } finally { wall.on = was }
}
async function toPortal(S) {
  const { bot } = S
  // After a restart without a memory any portal in sight will do.
  const door = S.portals?.[bot.game.dimension] ?? bot.findBlock({ matching: bot.registry.blocksByName.nether_portal.id, maxDistance: 128 })?.position
  if (!door) throw new Error('no way back known: no portal in sight')
  S.log('survival', `back to the portal at ${door}`)
  const id = bot.registry.blocksByName.nether_portal.id
  const seen = () => bot.findBlocks({ matching: id, maxDistance: 24, count: 12, point: door }).sort((a, b) => a.y - b.y)[0]
  // A long way over the ground, not through the rock: 1700 blocks of tunnel took 40 minutes.
  if (!inNether(bot) && Math.hypot(door.x - bot.entity.position.x, door.z - bot.entity.position.z) > 150) {
    try {
      if (!exposed(bot)) await climb(S)
      await S.nightGuard?.()
      await walkNear(S, { x: door.x, z: door.z, kind: 'portal' }, 24)
    } catch (err) { if (err instanceof Abort) throw err }
  }
  await goFar(S, door, () => false, inNether(bot) ? [8, 100] : [-60, 200])
  for (let i = 0; i < 40 && !seen(); i++) await sleep(250)
  const p = seen()
  if (!p) return mendPortal(S, new Vec3(door.x, door.y, door.z))
  // Right in front of it and level with it, on either side: from below or from
  // beside the frame nobody gets in.
  const name = (q) => bot.blockAt(q)?.name
  const alongX = [1, -1].some((d) => name(p.offset(d, 0, 0)) === 'nether_portal')
  const front = [1, -1].map((d) => (alongX ? p.offset(0, 0, d) : p.offset(d, 0, 0)))
  // One higher will do as well: with lava on both sides of it there is no other way in, and
  // one gave up its whole run standing beside the frame.
  if (name(p.offset(0, 1, 0)) === 'nether_portal') front.push(...front.map((q) => q.offset(0, 1, 0)))
  await tunnel(S, (b) => { const g = near(b, p, 1); return { ...g, end: (x, y, z) => front.some((q) => q.x === x && q.y === y && q.z === z) } })
  await enterPortal(S, p)
}

export async function goHome(S) {
  const { bot } = S
  if (!S.home) throw new Error('no home yet')
  await leaveNether(S)
  if (bot.entity.position.distanceTo(S.home) < 6) return
  await walkNear(S, { x: S.home.x, z: S.home.z, kind: 'home' }, 6)
  const h = S.home
  await goto(S, new goals.GoalNear(h.x, h.y, h.z, 1), { timeout: 30000, tries: 2, dig: false }).catch(quiet)
  if (bot.entity.position.distanceTo(h) > 8) await tunnel(S, (b) => near(b, h, 2))
}

// ---------- the house ----------

const families = (bot, name) => (name === 'planks' ? count(bot, (n) => n.endsWith('_planks')) : name === 'log' ? count(bot, isLog) : count(bot, (n) => n === name || n.endsWith(`_${name}`)))

const PART = /_(planks|stairs|fence|door|slab|bed)$|^(chest|furnace|crafting_table|torch|ladder)$/
// Everything the house is made of, from the trees and the rock near by.
async function houseParts(S) {
  const { bot } = S
  if (!bot.inventory.items().some((i) => i.name.endsWith('_bed')) && count(bot, (n) => n.endsWith('_wool')) < 3) {
    await hunt(S, ['sheep'], 64).catch(quiet)
  }
  for (const k of ['bed', 'crafting_table']) if (!families(bot, k)) await ensureItem(S, k === 'bed' ? bedName(bot) : k, 1).catch(quiet)
  if (cobbleCount(bot) < 24) await mine(S, 'stone', 24)
  // One kind of wood has to do for the planks, stairs and the door: count first.
  const need = () => bot.buildNeeds(HOUSE).missing
  const PLANKS = { planks: 1, stairs: 1.5, fence: 5 / 3, door: 2, chest: 8, slab: 0.5 }
  const wood = () => Object.entries(need()).reduce((n, [k, v]) => n + v * (PLANKS[k] ?? 0), 0) + 40
  const logs = () => need().log ?? 0
  if (plankEquiv(bot) < wood() + logs() * 4) {
    const n = Math.ceil((wood() + logs() * 4 - plankEquiv(bot)) / 4)
    S.log('base', `${n} logs to go`)
    for (let left = n; left > 0; left -= 24) await gatherWood(S, Math.min(24, left))
  }
  if (!has(bot, 'chest', 4)) await ensureItem(S, 'chest', 4)
  if (!has(bot, 'furnace')) await ensureItem(S, 'furnace', 1)
  if (count(bot, 'torch') < 12) await ensureItem(S, 'torch', 12).catch(quiet)
  for (let i = 0; i < 8; i++) {
    const miss = need()
    // The planks last: stairs, doors and fences are sawn out of them.
    const keys = Object.keys(miss).filter((k) => k !== 'log').sort((a, b) => (a === 'planks') - (b === 'planks'))
    if (!keys.length) break
    try { for (const k of keys) await make(S, k, miss[k]) } catch (err) {
      quiet(err)
      if (i === 7) throw err
      S.log('base', `${err.message}: more wood`) // the last trees gave less than we counted on
      await gatherWood(S, 8)
    }
  }
  if (logs()) await gatherWood(S, logs())
}
const bedName = (bot) => { const w = bot.inventory.items().find((i) => i.name.endsWith('_wool') && i.count >= 3); return w ? w.name.replace('_wool', '_bed') : 'white_bed' }

// n more of a family (planks, stairs), out of the wood we have most of.
async function make(S, k, n) {
  const { bot } = S
  // No coal: a log burns into charcoal, and one makes four torches.
  if (k === 'torch' && !has(bot, 'coal') && !has(bot, 'charcoal')) {
    const log = bot.inventory.items().find((i) => isLog(i.name))
    if (log) await smelt(S, log.name, Math.min(log.count, Math.ceil(n / 4)))
    await pickUpPlaced(S, 'furnace')
  }
  const kinds = {}
  for (const i of bot.inventory.items()) {
    const m = /^(?:stripped_)?(\w+?)_(log|wood|planks)$/.exec(i.name)
    if (m) kinds[m[1]] = (kinds[m[1]] ?? 0) + i.count * (m[2] === 'planks' ? 1 : 4)
  }
  const name = (w) => (['planks', 'stairs', 'fence', 'door', 'slab', 'log'].includes(k) ? `${w}_${k}` : k)
  for (const [w] of Object.entries(kinds).sort((a, b) => b[1] - a[1])) {
    if (!bot.registry.itemsByName[name(w)]) continue
    try {
      for (let left = n; left > 0; left -= 16) await ensureItem(S, name(w), count(bot, name(w)) + Math.min(16, left))
      return
    } catch (err) { quiet(err); S.log('base', `${name(w)}: ${err.message}`) }
  }
  throw new Error(`cannot make ${n} ${k}`)
}

export async function buildBase(S, { at = null } = {}) {
  const { bot } = S
  await leaveNether(S)
  if (!S.home) {
    if (!exposed(bot)) await climb(S)
    // Out for one more log, a full bag threw the door away: made eight times over.
    const others = bot.wanted
    bot.wanted = (n) => PART.test(n) || !!others?.(n)
    let r
    try {
      await houseParts(S)
      await S.nightGuard?.()
      r = await bot.raise(S, { ...HOUSE, ...(at && { at }) })
    } finally { bot.wanted = others }
    const o = new Vec3(r.origin.x, r.origin.y, r.origin.z)
    // The middle of the room, on the floor.
    S.home = o.offset(4, 1, 3)
    S.log('base', `house at ${o}: ${r.placed} blocks in ${r.seconds} s`)
    for (const id of ['chest', 'furnace', 'crafting_table'].map((n) => bot.registry.blocksByName[n].id)) for (const p of bot.findBlocks({ matching: id, maxDistance: 12, count: 12, point: S.home })) S.placed.push(p)
    await lights(S, o)
  }
  await field(S).catch((err) => { quiet(err); S.log('base', `field: ${err.message}`) })
  const kept = await store(S).catch((err) => { quiet(err); S.log('base', `chests: ${err.message}`); return null })
  return { home: S.home, field: S.field ?? null, stored: kept }
}

// No monster comes out of the dark at the door.
async function lights(S, o) {
  const { bot } = S
  for (const [x, z] of [[-2, -2], [10, -2], [-2, 8], [10, 8], [4, 10], [4, -3]]) {
    if (!has(bot, 'torch')) return
    for (let y = 3; y >= -3; y--) {
      const p = o.offset(x, y, z)
      if (bot.blockAt(p)?.boundingBox !== 'empty' || bot.blockAt(p.offset(0, -1, 0))?.boundingBox !== 'block') continue
      try { await placeAt(S, 'torch', p) } catch (err) { quiet(err) }
      break
    }
  }
}

// ---------- the field ----------

const SEEDS = { wheat_seeds: 'wheat', carrot: 'carrots', potato: 'potatoes', beetroot_seeds: 'beetroots' }
const seedOf = (bot) => Object.keys(SEEDS).find((n) => has(bot, n))

// Water in the middle keeps four blocks to every side wet. Two are enough here.
async function field(S) {
  const { bot } = S
  if (!S.field) {
    if (!seedOf(bot)) await seeds(S, 8)
    if (!has(bot, 'water_bucket')) await fillBucket(S, 100)
    if (!bot.inventory.items().some((i) => i.name.endsWith('_hoe'))) await ensureItem(S, 'stone_hoe', 1)
    const spot = flat(S)
    if (!spot) throw new Error('no level ground beside the house')
    await goto(S, new goals.GoalNear(spot.x, spot.y + 1, spot.z, 2), { timeout: 20000 })
    await digAt(S, spot)
    await pour(S, spot)
    S.field = spot
    S.log('base', `field at ${spot}`)
  }
  let planted = 0
  const hoe = () => bot.inventory.items().find((i) => i.name.endsWith('_hoe'))
  for (const p of soil(S.field, S.field.size)) {
    check(S)
    await waitCombat(S)
    const seed = seedOf(bot)
    if (!seed || !hoe()) break
    const over = p.offset(0, 1, 0)
    const up = bot.blockAt(over)
    if (Object.values(SEEDS).includes(up?.name)) continue
    try {
      await goto(S, new goals.GoalNear(p.x, p.y + 1, p.z, 2), { timeout: 8000, tries: 1, dig: false })
      bot.handBusy = true
      if (up && up.name !== 'air') await bot.dig(up, true) // grass, flowers or snow
      if (/^(dirt|grass_block|dirt_path)$/.test(bot.blockAt(p)?.name)) {
        await bot.equip(hoe(), 'hand')
        await bot.lookAt(p.offset(0.5, 1, 0.5), true)
        await bot.activateBlock(bot.blockAt(p), new Vec3(0, 1, 0))
        for (let i = 0; i < 10 && bot.blockAt(p)?.name !== 'farmland'; i++) await sleep(50)
      }
      if (bot.blockAt(p)?.name !== 'farmland') continue
      await bot.equip(findItem(bot, seed), 'hand')
      await bot.lookAt(p.offset(0.5, 1, 0.5), true)
      await bot.activateBlock(bot.blockAt(p), new Vec3(0, 1, 0))
      for (let i = 0; i < 10 && bot.blockAt(over)?.name === 'air'; i++) await sleep(50)
      if (bot.blockAt(over)?.name === SEEDS[seed]) planted++
    } catch (err) { quiet(err) } finally { bot.handBusy = false }
  }
  S.log('base', `planted ${planted}`)
  return planted
}
const soil = (c, [rx, rz] = [2, 2]) => { const out = []; for (let x = -rx; x <= rx; x++) for (let z = -rz; z <= rz; z++) if (x || z) out.push(c.offset(x, 0, z)); return out }

// The ground block in the middle of level grass, close to the house: 5 by 5 if
// there is any, else less.
function flat(S) {
  const { bot } = S
  const h = S.home
  const ground = (p) => /^(grass_block|dirt)$/.test(bot.blockAt(p)?.name ?? '') && (bot.blockAt(p.offset(0, 1, 0))?.boundingBox === 'empty' || bot.blockAt(p.offset(0, 1, 0))?.name === 'snow') && !/water|lava|torch/.test(bot.blockAt(p.offset(0, 1, 0)).name) && bot.blockAt(p.offset(0, 2, 0))?.boundingBox === 'empty'
  for (const size of [[2, 2], [1, 2], [2, 1], [1, 1]]) {
    const list = []
    for (let x = -20; x <= 20; x++) for (let z = -20; z <= 20; z++) for (let y = -5; y <= 3; y++) {
      if (Math.abs(x) < 9 && Math.abs(z) < 9) continue
      const c = h.offset(x, y, z)
      if (!ground(c) || !soil(c, size).every(ground) || bot.blockAt(c.offset(0, -1, 0))?.boundingBox !== 'block') continue
      list.push(c)
    }
    if (list.length) return Object.assign(list.sort((a, b) => a.distanceTo(h) - b.distanceTo(h))[0], { size })
  }
  return null
}

async function pour(S, hole) {
  const { bot } = S
  const floor = bot.blockAt(hole.offset(0, -1, 0))
  bot.handBusy = true
  try {
    await bot.equip(findItem(bot, 'water_bucket'), 'hand')
    await bot.lookAt(floor.position.offset(0.5, 1, 0.5), true)
    await sleep(100)
    bot.activateItem()
    for (let i = 0; i < 20 && bot.blockAt(hole)?.name !== 'water'; i++) await sleep(50)
  } finally { bot.handBusy = false }
  if (bot.blockAt(hole)?.name !== 'water') throw new Error('the water did not stay')
}

// Seeds come out of the grass, one in eight. Always the tuft nearest to us: in the order they
// were found one ran from side to side, fifty blocks and back, for up to sixteen minutes. And
// each seed at once, where it falls.
async function seeds(S, n) {
  const { bot } = S
  const ids = ['short_grass', 'tall_grass', 'fern'].map((k) => bot.registry.blocksByName[k].id)
  const left = bot.findBlocks({ matching: ids, maxDistance: 48, count: 120 })
  while (left.length && count(bot, 'wheat_seeds') < n) {
    check(S)
    const far = (p) => p.distanceTo(bot.entity.position)
    const i = left.reduce((m, p, k) => far(p) < far(left[m]) ? k : m, 0)
    const [p] = left.splice(i, 1)
    if (!ids.includes(bot.blockAt(p)?.type)) continue
    try {
      if (far(p) > 4) await goto(S, new goals.GoalNear(p.x, p.y, p.z, 3), { timeout: 8000, tries: 1, dig: false })
      await clearPlant(S, p)
      await sleep(150)
      if (Object.values(bot.entities).some((e) => e.name === 'item' && e.getDroppedItem?.()?.name === 'wheat_seeds' && e.position.distanceTo(p) < 3)) await collectDrops(S, p, 3, 2000)
    } catch (err) { quiet(err) }
  }
  if (!seedOf(bot)) throw new Error('no seeds in the grass here')
}

// ---------- the chests ----------

// What stays on us, and how much of it. The rest goes into the chests.
// Gold, obsidian and iron are still needed while the Nether lies ahead.
const NETHER = /obsidian|^gold|^iron_(ingot|block)|^diamond|lapis|netherite|debris|template|_dye|string|flint/
// Something to make the next pickaxes from too: with all wood, iron and diamonds in the
// chests one went looting, was without a pickaxe in a cave, and died digging by hand.
const CARRY = [[/_bed$/, 1], [/_(helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe)$|^shield$|^bow$|crossbow|mace|elytra|totem|bucket|flint_and_steel|ender_pearl|golden_apple|firework/, Infinity],
  [/^cooked_|^bread$|golden_carrot|baked_potato|^(beef|porkchop|mutton|rabbit|chicken)$/, 32], [/^arrow$/, 64], [/^torch$/, 32], [/^(cobblestone|cobbled_deepslate)$/, 64], [/_(log|stem)$/, 8], [/^stick$/, 16], [/^(diamond|iron_ingot)$/, 12], [/_planks$/, 16], [/^crafting_table$/, 1], [/^emerald$/, 64], [/_seeds$/, 16]]

// Our only bed went into the house, and from then on the nights were spent awake: three of
// four had none for half an hour to more than an hour. We are hardly ever at home, so it comes along.
async function ownBed(S) {
  const { bot } = S
  const inBag = () => bot.inventory.items().some((i) => i.name.endsWith('_bed'))
  const ids = bot.registry.blocksArray.filter((b) => b.name.endsWith('_bed')).map((b) => b.id)
  const p = !inBag() && bot.findBlocks({ matching: ids, maxDistance: 8, count: 1, point: S.home })[0]
  if (!p) return
  try {
    await digAt(S, p, { reach: true })
    await collectDrops(S, p, 4, 3000)
    if (inBag()) S.log('base', 'the bed comes along')
  } catch (err) { quiet(err); S.log('base', `bed: ${err.message}`) }
}

export async function store(S) {
  const { bot } = S
  await goHome(S)
  const id = bot.registry.blocksByName.chest.id
  const put = {}
  for (const p of bot.findBlocks({ matching: id, maxDistance: 10, count: 8, point: S.home })) {
    check(S)
    const extra = () => bot.inventory.items().map((i) => i.name).filter((n, i, a) => a.indexOf(n) === i)
      .map((n) => [n, count(bot, n) - (S.nether !== 'done' && NETHER.test(n) ? Infinity : CARRY.find(([r]) => r.test(n))?.[1] ?? 0)]).filter(([, k]) => k > 0)
    if (!extra().length) break
    try {
      await goto(S, new goals.GoalNear(p.x, p.y, p.z, 2), { timeout: 10000, tries: 1, dig: false })
      await openChest(S, p, async (w) => {
        for (const [n, k] of extra()) {
          if (!w.slots.slice(0, w.inventoryStart).some((s) => !s)) break
          await w.deposit(bot.registry.itemsByName[n].id, null, k)
          put[n] = (put[n] ?? 0) + k
        }
      })
    } catch (err) { quiet(err); S.log('base', `chest at ${p}: ${err.message}`) }
  }
  S.larderEmpty = false
  await ownBed(S)
  S.log('base', `stored ${JSON.stringify(put)}`)
  return put
}

// Hungry with nothing in the bag, and the chests at home not far: one starved a
// hundred blocks from the mutton it had put away there.
export async function larder(S, range = 400) {
  const { bot } = S
  if (!S.home || S.larderEmpty || inNether(bot) || bot.entity.position.distanceTo(S.home) > range) return 0
  S.log('base', 'nothing to eat: back to the chests at home')
  await goHome(S)
  const id = bot.registry.blocksByName.chest.id
  let got = 0
  for (const p of bot.findBlocks({ matching: id, maxDistance: 10, count: 8, point: S.home })) {
    check(S)
    try {
      await goto(S, new goals.GoalNear(p.x, p.y, p.z, 2), { timeout: 10000, tries: 1, dig: false })
      await openChest(S, p, async (w) => {
        for (const it of w.containerItems().filter((i) => FOODS.includes(i.name))) {
          if (got >= 48) break
          await w.withdraw(it.type, null, it.count)
          got += it.count
        }
      })
    } catch (err) { quiet(err); S.log('base', `chest at ${p}: ${err.message}`) }
  }
  S.larderEmpty = !got
  S.log('base', `${got} pieces of food from home`)
  return got
}

// Harvest and plant again what is ripe at home.
export async function tendField(S) {
  await goHome(S)
  const n = await harvestCrops(S, 24)
  await field(S)
  return n
}
