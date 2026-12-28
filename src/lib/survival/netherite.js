// Spawn to netherite armour in one go. Every stage looks at what is in the bag
// first, so a stage that failed, or a bot that starts with some of it, goes on
// from where it is.

import { Abort, check, sleep, count, has, isLog, plankEquiv, planksByKind, cobbleCount, ironCount, bestTool, tierOf, ensureItem, smelt, smeltStart, smeltFinish, pickUpPlaced, digAt, collectDrops, refused, dropJunk, makeRoom, waitCombat, liquidNear, GoalAdjacent, Vec3 } from './core.js'
import { ORES, ensurePickaxe, plainPickaxe, exposed, isNight, gatherWood, mine, hunt, seekGame, foodCount, inWater, escapeWater } from './gather.js'
import { toolUpkeep } from './extra.js'
import { leaveNether, throughPortal } from './base.js'
import { tunnel, nextTo, downTo, near, feet } from './tunnel.js'
import { watchNether, nextSquare, bastionsSeen, watchWater } from './structures.js'
import { getObsidian, poolSpots, fillBucket, findWater, dip, waterNear, buildPortal, lootBastion, bastionChests, upgrade, inNether } from './nether.js'

// Four in each furnace: 40 seconds instead of 80, for a few more cobblestones.
// Many furnaces at once: each takes a coal of its own, so leave `keep` for later.
const fast = (bot, keep = 0) => ({ fuel: 'coal', maxFurnaces: Math.max(1, Math.min(9, count(bot, 'coal') - keep)), per: 3 })
const TEMPLATE = 'netherite_upgrade_smithing_template'
const TOOLS = { sword: 2, axe: 3, shovel: 1, pickaxe: 3 }
const ARMOUR = { helmet: 5, chestplate: 8, leggings: 7, boots: 4 }
const DROP = Object.fromEntries(Object.entries(ORES).filter(([k]) => k !== 'stone').map(([k, v]) => [v.drop, k]))

// Mine several ores in one trip, always the one that is quickest to get to.
// wants: { drop name: how many to hold }.
export async function gatherOres(S, wants, { range = 48, maxMs = 15 * 60000, extra = [], enough = null, xp = false } = {}) {
  const { bot } = S
  const t0 = Date.now()
  const id = (n) => bot.registry.blocksByName[n].id
  const left = () => Object.entries(wants).filter(([d, n]) => count(bot, d) < n).map(([d]) => ORES[DROP[d]])
  const seen = (r = range) => {
    const ids = left().flatMap((o) => o.blocks.map(id))
    const me = bot.entity.position
    return bot.findBlocks({ matching: ids, maxDistance: r, count: 160 })
      .filter((p) => !S.bad.has(`${p.x},${p.y},${p.z}`) && p.y > -63 && !liquidNear(bot, p, ['lava', 'water']))
      .sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
  }
  let fails = 0
  const missed = new Map() // ore we found no way to, and how often
  let dir = null
  let wet = 0
  let trees = 0
  // What is left of the vein we are in: that is taken whole, also when we have
  // enough. Walking to the next one costs far more.
  let vein = []
  const rest = () => (vein = vein.filter((q) => /_ore$|debris/.test(bot.blockAt(q)?.name ?? '') && !S.bad.has(`${q.x},${q.y},${q.z}`) && !liquidNear(bot, q, ['lava', 'water'])))
  // `extra` is taken along while we are at it, never searched for: coal is rare
  // where the diamonds are.
  while (!enough?.() && (Object.keys(wants).some((d) => !extra.includes(d) && count(bot, d) < wants[d]) || rest().length && Date.now() - t0 < maxMs)) {
    check(S)
    await sleep(20)
    if (Date.now() - t0 > maxMs) throw new Error(`mining took too long, have ${JSON.stringify(held(bot, wants))}`)
    if (inWater(bot)) { await dip(S); await escapeWater(S) }
    await waitCombat(S)
    if (S.starving?.() && !S.nightShift && !/nether/.test(bot.game.dimension)) await S.stockUp?.()
    await dropJunk(bot)
    await toolUpkeep(S)
    await S.foodGuard?.()
    await S.woodGuard?.()
    if (has(bot, 'bucket') && !has(bot, 'water_bucket') && Date.now() - wet > 20000) {
      wet = Date.now()
      try { await fillBucket(S, 48); S.log('survival', 'filled the bucket on the way') } catch (err) { if (err instanceof Abort) throw err }
    }
    // Odd planks of several woods count as wood but make no table: only a pickaxe
    // in the hand says that we have enough.
    const pick = !inNether(bot) || !!bestTool(bot, 'pickaxe') || await ensurePickaxe(S).catch((err) => { if (err instanceof Abort) throw err })
    if (!pick || inNether(bot) && woodLeft(bot) < 3 && Date.now() - trees > 60000) {
      trees = Date.now()
      await netherWood(S, pick ? { low: 3, want: 24, range: 48 } : { want: 24, range: 128 })
      if (!pick) await ensurePickaxe(S).catch((err) => { throw err instanceof Abort ? err : new Error('need a pickaxe, and no tree of the Nether is near') })
    }
    const list = rest().length ? [...vein] : seen().slice(0, 32)
    try {
      if (left().length) { const tier = Math.max(...left().map((o) => o.tier)); await ensurePickaxe(S, tier); if (tier < 3) await plainPickaxe(S, tier) } // worn out half way: make another
      if (list.length) {
        await tunnel(S, (b) => nextTo(b, list))
        const here = feet(bot)
        const p = list.find((q) => new GoalAdjacent(q).isEnd(here))
        if (!p) continue
        const total = () => Object.keys(wants).reduce((n, d) => n + count(bot, d), 0)
        const had = total()
        const ore = bot.blockAt(p)?.name
        if (xp) {
          // Only for the levels: all we see from here, and no wait for what falls out. The orbs come to us.
          const eye = bot.entity.position.offset(0, 1.62, 0)
          for (const q of [p, ...list.filter((o) => o !== p && o.offset(0.5, 0.5, 0.5).distanceTo(eye) < 4.3 && bot.canSeeBlock(bot.blockAt(o)))]) {
            try { await digAt(S, q, { reach: true }) } catch (err) { if (err instanceof Abort) throw err }
            if (bot.blockAt(q)?.name === ore) S.bad.add(`${q.x},${q.y},${q.z}`)
          }
          fails = 0
          continue
        }
        for (let k = 0; k < 3; k++) {
          await digAt(S, p)
          for (let i = 0; i < 16 && total() === had; i++) await sleep(50)
          if (total() !== had || !(await refused(S, p))) break
        }
        if (total() === had) { await collectDrops(S, p, 5, 3000); if (total() === had) { S.bad.add(`${p.x},${p.y},${p.z}`); await dropJunk(bot, 8) } }
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
          const q = p.offset(dx, dy, dz)
          if (bot.blockAt(q)?.name.replace('deepslate_', '') === ore?.replace('deepslate_', '') && !vein.some((v) => v.equals(q))) vein.push(q)
        }
        S.log('survival', `${ore}: now ${JSON.stringify(held(bot, wants))}`)
        fails = S.noWay = 0
        continue
      }
      // Nothing in range: to the best level, then straight on.
      const y = left()[0].y
      const me = bot.entity.position.floored()
      S.tunnelStop = () => seen().length > 0
      try {
        if (me.y > y + 4) await tunnel(S, (b) => downTo(b, y))
        else {
          dir ??= [[1, 0], [-1, 0], [0, 1], [0, -1]][Math.floor(Math.random() * 4)]
          await tunnel(S, (b) => near(b, { x: me.x + dir[0] * 32, y: Math.max(me.y, -58), z: me.z + dir[1] * 32 }, 6))
        }
      } finally { S.tunnelStop = null }
    } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `gather: ${err.message}`)
      dir = null
      if (++fails > 12) throw new Error(`gather: ${err.message}`)
      // No way from here can be one from twenty blocks on, so nothing is given up at the first
      // try, and after four sides all of it counts again. High over the lava sea one crossed
      // off every piece of debris and went round the same square for a quarter of an hour.
      for (const p of list.slice(0, 32)) {
        const k = `${p.x},${p.y},${p.z}`
        missed.set(k, (missed.get(k) ?? 0) + 1)
        if (missed.get(k) > 1) S.bad.add(k)
      }
      if (fails % 4 === 0) { for (const k of missed.keys()) S.bad.delete(k); missed.clear() }
      // Each round of four goes further out, also when the caller starts us again.
      S.noWay = (S.noWay ?? 0) + 1
      const far = 28 * Math.min(6, Math.ceil(S.noWay / 4))
      // boxed in by water or lava: look for a way from somewhere else
      const [dx, dz] = [[1, 0], [0, 1], [-1, 0], [0, -1]][S.noWay % 4]
      const q = bot.entity.position.floored()
      try { await tunnel(S, (b) => near(b, { x: q.x + dx * far, z: q.z + dz * far }, 8)) } catch (e) { if (e instanceof Abort) throw e }
    }
  }
  return held(bot, wants)
}
const held = (bot, wants) => Object.fromEntries(Object.keys(wants).map((d) => [d, count(bot, d)]))

// The trees of the Nether. A pickaxe takes a plank, a crafting table four.
const STEMS = ['crimson_stem', 'warped_stem']
const woodLeft = (bot) => plankEquiv(bot) + count(bot, 'stick') / 2 + (has(bot, 'crafting_table') ? 4 : 0)
const stems = (S, r) => S.bot.findBlocks({ matching: STEMS.map((n) => S.bot.registry.blocksByName[n].id), maxDistance: r, count: 128 })
  .filter((p) => !S.bad.has(`${p.x},${p.y},${p.z}`))

// Wood for more pickaxes, when little is left and there is a forest near. The
// way leads through the rock and up into the foot of a tree.
export async function netherWood(S, { low = 12, want = 44, range = 72 } = {}) {
  const { bot } = S
  if (woodLeft(bot) >= low) return
  const had = woodLeft(bot)
  const t0 = Date.now()
  for (let i = 0; i < 12 && woodLeft(bot) < want && Date.now() - t0 < 150000; i++) {
    check(S)
    const me = bot.entity.position
    const list = stems(S, range).sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
    // the foot of each tree
    const roots = list.filter((p) => !STEMS.includes(bot.blockAt(p.offset(0, -1, 0))?.name)).slice(0, 24)
    if (!roots.length) break
    if (!i) S.log('survival', `wood is short: ${list.length} stems within ${range}`)
    try { await tunnel(S, (b) => nextTo(b, roots)) } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `to the stems: ${err.message}`)
      // a hoglin at one tree: try the others
      const by = roots.filter((p) => /on guard/.test(err.message) && p.distanceTo(bot.entity.position) < 5)
      for (const p of by.length ? by : roots) S.bad.add(`${p.x},${p.y},${p.z}`)
      continue
    }
    const eye = () => bot.entity.position.offset(0, 1.62, 0)
    for (;;) {
      const p = stems(S, 6).filter((q) => q.offset(0.5, 0.5, 0.5).distanceTo(eye()) < 4.3).sort((a, b) => a.y - b.y || a.distanceTo(eye()) - b.distanceTo(eye()))[0]
      if (!p || woodLeft(bot) >= want) break
      try { await digAt(S, p, { reach: true }) } catch (err) { if (err instanceof Abort) throw err; S.bad.add(`${p.x},${p.y},${p.z}`) }
      if (STEMS.includes(bot.blockAt(p)?.name)) S.bad.add(`${p.x},${p.y},${p.z}`)
    }
    await collectDrops(S, bot.entity.position, 4, 3000)
  }
  if (woodLeft(bot) > had) S.log('survival', `wood for ${Math.floor(woodLeft(bot))} pickaxes`)
}

// Gravel gives flint one time in ten.
export async function getFlint(S, n = 1) {
  const { bot } = S
  const id = bot.registry.blocksByName.gravel.id
  const rounds = { none: 0, far: 0, dug: 0, failed: 0 }
  const others = bot.wanted
  bot.wanted = (k) => k === 'flint' || !!others?.(k)
  try {
    for (let i = 0; i < 60 + 30 * n && count(bot, 'flint') < n; i++) {
      check(S)
      await waitCombat(S)
      // With 36 stacks in the bag the flint stayed on the ground: 120 blocks of gravel for nothing.
      if (!bot.inventory.emptySlotCount()) await makeRoom(bot, 2)
      const me = bot.entity.position
      const list = bot.findBlocks({ matching: id, maxDistance: 48, count: 200 })
        .filter((p) => !S.bad.has(`${p.x},${p.y},${p.z}`) && !liquidNear(bot, p, ['lava', 'water']))
        .sort((a, b) => a.distanceTo(me) - b.distanceTo(me)).slice(0, 32)
      if (!list.length) { rounds.none++; await tunnel(S, (b) => near(b, { x: Math.floor(me.x) + 32, y: Math.floor(me.y), z: Math.floor(me.z) }, 6)); continue }
      await tunnel(S, (b) => nextTo(b, list))
      const here = feet(bot)
      const p = list.find((q) => new GoalAdjacent(q).isEnd(here))
      if (!p) { rounds.far++; continue }
      await digAt(S, p).then(() => rounds.dug++, (err) => { if (err instanceof Abort) throw err; rounds.failed++; S.bad.add(`${p.x},${p.y},${p.z}`) })
      await sleep(550)
    }
  } finally { bot.wanted = others }
  if (count(bot, 'flint') < n) throw new Error(`no flint: ${JSON.stringify(rounds)}`)
}

export const KEEPS = /diamond|netherite|gold|iron|debris|coal$|_log$|_stem$|_planks$|^stick$|^stone_|^cobble|^netherrack$|furnace|crafting_table|smithing|bucket|obsidian|flint|gravel|shield|_bed$|bow$|^arrow$|potion|totem|_pickaxe$/

// The same road, but it ends with diamond armour, diamond tools and whatever else
// `diamonds` says, still in the overworld.
// It ends on the surface side: there are no diamonds in the Nether.
export async function diamondSet(S, h, { diamonds = 0, keeps = KEEPS } = {}) {
  S.bot.bagKeeps = keeps
  try { return await chain(S, { ...h, only: { diamonds } }) } finally { S.bot.bagKeeps = null }
}

export async function netheriteArmour(S, h) {
  if (Object.keys(ARMOUR).every((k) => S.bot.inventory.slots.some((i) => i?.name === `netherite_${k}`))) { await h.wearArmor(); return 'worn already' }
  S.bot.bagKeeps = KEEPS
  try { return await chain(S, h) } finally { S.homeWhenHungry = false; S.bot.bagKeeps = null; if (S.bot.reflex?.wall) S.bot.reflex.wall.on = false }
}

async function chain(S, h) {
  const { bot, log } = S
  const t0 = Date.now()
  const marks = {}
  const mark = (k) => { marks[k] = Math.round((Date.now() - t0) / 1000); log('survival', `netherite: ${k} at ${marks[k]} s`) }
  const wears = (n) => [5, 6, 7, 8].some((s) => bot.inventory.slots[s]?.name === n)
  const done = (k) => has(bot, `netherite_${k}`) || wears(`netherite_${k}`)
  const todo = () => Object.keys(ARMOUR).filter((k) => !done(k))
  const pieces = () => todo().filter((k) => !has(bot, `diamond_${k}`))
  const hasPick = (t) => tierOf(bestTool(bot, 'pickaxe')?.name ?? '') >= t
  const templates = () => count(bot, TEMPLATE)
  const ingots = () => count(bot, 'netherite_ingot')
  const scrap = () => count(bot, 'netherite_scrap') + count(bot, 'ancient_debris')
  // One pickaxe does not last through the diamonds and the whole Nether.
  const wear = () => bot.inventory.items().filter((i) => /^(diamond|netherite)_pickaxe$/.test(i.name)).reduce((n, i) => n + i.maxDurability - (i.durabilityUsed ?? 0), 0)
  // The search for a bastion can take two thousand blocks of tunnel.
  const spares = () => Math.max(0, Math.ceil((3600 - wear()) / 1561))
  const copies = () => Math.max(0, todo().length - Math.max(1, templates())) // one has to be found
  const tools = () => Object.keys(TOOLS).filter((k) => !has(bot, `diamond_${k}`) && !has(bot, `netherite_${k}`))
  const diamonds = () => pieces().reduce((n, k) => n + ARMOUR[k], 0) + (h.only ? tools().reduce((n, k) => n + TOOLS[k], 0) + h.only.diamonds : spares() * 3 + copies() * 7)
  const gold = () => h.only ? 0 : Math.max(0, todo().length - ingots()) * 4 + (count(bot, (n) => n.startsWith('golden_') && n.endsWith('_helmet')) ? 0 : 5)

  watchNether(bot)
  const lakes = watchWater(bot)
  // To the nearest water we have seen, unless some is close or all is too far.
  const toLake = async (max) => {
    if (waterNear(S, 64).length) return
    const me = bot.entity.position
    const far = (p) => Math.hypot(p.x - me.x, p.z - me.z)
    const p = [...lakes, ...(S.waterSeen ? [S.waterSeen] : [])].sort((a, b) => far(a) - far(b))[0]
    if (!p || far(p) > max) return
    log('survival', `going to the water at ${p.x} ${p.z}`)
    await goFar(S, p, () => waterNear(S, 40).length > 0, [-60, 200])
    if (!waterNear(S, 100).length) await tunnel(S, (b) => near(b, p, 30)) // right under it
  }
  await h.wearArmor()
  // There are no diamonds in the Nether, and without a diamond pickaxe no debris:
  // home for them, and back by the same portal.
  // The same for gold, and for food: one stood there with 16 scrap, 7 ingots of gold
  // short, and began to starve.
  // And for the diamonds the copies of the template take: with template and scrap in the
  // bag one asked for them a hundred times over and gave up.
  S.homeWhenHungry = false
  const short = h.only ? diamonds() > count(bot, 'diamond') && 'diamonds' : !hasPick(3) ? 'diamond pickaxe' : Math.max(0, todo().length - ingots()) * 4 > count(bot, 'gold_ingot') ? 'gold' : templates() && copies() * 7 > count(bot, 'diamond') ? 'diamonds' : bot.food <= 10 && !foodCount(bot) && 'food'
  const away = inNether(bot) && short
  if (away) {
    log('survival', `no ${short} on this side: home for it`)
    await h.attempt('way home', () => leaveNether(S), 3)
  } else if (h.only && inNether(bot)) return { marks }
  if (!inNether(bot)) {
    // ---------- on the surface ----------
    // Water is easiest to see from up here; the bucket comes later.
    const spot = () => { try { S.waterSeen = waterNear(S, 112)[0] ?? S.waterSeen } catch {} }
    if (!hasPick(2)) {
      await h.attempt('wood', () => (plankEquiv(bot) >= (hasPick(1) ? 24 : 76) ? null : h.ensureWood(84)), 8)
      mark('wood')
      spot()
      await h.attempt('first tools', async () => {
        if (!bestTool(bot, 'pickaxe')) await ensureItem(S, 'wooden_pickaxe', 1)
        if (!bestTool(bot, 'sword')) await ensureItem(S, 'wooden_sword', 1)
        await pickUpPlaced(S, 'crafting_table')
      }, 5)
    }
    // From the mine or by night only when starving: the surface is no place to be.
    // Asked anew all the time: after the first bite we are not starving any more.
    const starving = () => bot.food <= (isNight(bot) ? 4 : 9) && !foodCount(bot)
    if (starving() || foodCount(bot) < 10 && exposed(bot) && !isNight(bot)) {
      // The trip under ground is long, and nobody heals on an empty stomach. The
      // search for a template can take half an hour: one bot starved in it.
      const end = Date.now() + 150000
      // Dusk can fall while we hunt: then down to the stone, where it is safe.
      while (foodCount(bot) < 10 && Date.now() < end && (!isNight(bot) || starving())) {
        try {
          if (!(await hunt(S, undefined, 48))) { if (foodCount(bot) >= 4) break; await seekGame(S) }
        } catch (err) { if (err instanceof Abort) throw err; await sleep(200) }
      }
      spot()
      mark('food')
    }
    if (!hasPick(2)) {
      await h.attempt('stone tools', async () => {
        // Straight into the ground: the way down gives the stone.
        const dig = async (n) => {
          if (cobbleCount(bot) >= n) return
          S.tunnelStop = Object.assign(() => cobbleCount(bot) >= n, { everyStep: true })
          try { await tunnel(S, (b) => downTo(b, Math.max(16, Math.floor(b.entity.position.y) - 24))) } catch (err) {
            if (err instanceof Abort) throw err
          } finally { S.tunnelStop = null }
          if (cobbleCount(bot) < n) await mine(S, 'stone', n - cobbleCount(bot))
        }
        if (!hasPick(1)) { await dig(3); await ensureItem(S, 'stone_pickaxe', 1) }
        await dig(30)
        for (const k of ['sword', 'axe', 'shovel']) await ensureItem(S, `stone_${k}`, 1)
        await ensureItem(S, 'stone_pickaxe', 2) // one does not last until the iron is in
        // Without the wooden one a broken pickaxe is noticed at once.
        for (const i of bot.inventory.items().filter((i) => /^wooden_/.test(i.name))) { try { await bot.tossStack(i) } catch {} }
        await pickUpPlaced(S, 'crafting_table')
      }, 5)
      mark('stone_tools')
    }
    // Iron for two pickaxes, a bucket, flint and steel, a smithing table, a
    // shield, a sword and armor. The armor costs a minute and a half, and a
    // creeper takes half the health of a player without it.
    const IRON = { iron_pickaxe: 3, bucket: 3, shield: 1, iron_sword: 2, iron_chestplate: 8, iron_leggings: 7, iron_helmet: 5, iron_boots: 4 }
    const missing = () => Object.keys(IRON).filter((k) => !has(bot, k) && !(k === 'iron_pickaxe' && hasPick(2)) && !(k === 'bucket' && has(bot, 'water_bucket')) && !(/^iron_(helmet|chestplate|leggings|boots|sword)$/.test(k) && ['diamond', 'netherite'].some((t) => has(bot, k.replace('iron', t)))))
    const iron = () => missing().reduce((n, k) => n + IRON[k], 0) + (has(bot, 'smithing_table') ? 0 : 2) + (has(bot, 'flint_and_steel') ? 0 : 1) + (count(bot, 'iron_pickaxe') < 2 && !hasPick(3) ? 3 : 0)
    if (iron()) {
      await h.attempt('iron', async () => {
        const need = iron() - ironCount(bot)
        if (need > 0) {
          await gatherOres(S, { raw_iron: need, coal: 22 }, { maxMs: 8 * 60000 })
          // The meat cooks beside the iron: it fills twice as much. The furnaces
          // stay, new ones cost less time than digging these up.
          const jobs = []
          if (count(bot, 'raw_iron')) jobs.push(await smeltStart(S, 'raw_iron', count(bot, 'raw_iron'), { ...fast(bot, 5), per: 5 }))
          for (const raw of ['beef', 'porkchop', 'mutton', 'chicken', 'rabbit']) {
            if (count(bot, raw) < 2 || !has(bot, 'coal')) continue
            try { jobs.push(await smeltStart(S, raw, Math.min(20, count(bot, raw)), { fuel: 'coal', maxFurnaces: 4, per: 5, beside: jobs })) } catch (err) { if (err instanceof Abort) throw err; log('survival', `cooking: ${err.message}`) }
          }
          for (const job of jobs) await smeltFinish(S, job)
        }
        for (const k of missing()) await ensureItem(S, k, 1)
        if (count(bot, 'iron_pickaxe') < 2 && !hasPick(3)) await ensureItem(S, 'iron_pickaxe', 2)
        await ensureItem(S, 'smithing_table', 1)
        await h.wearArmor()
        await pickUpPlaced(S, 'crafting_table')
      }, 5)
      mark('iron')
    }
    if (!has(bot, 'flint_and_steel')) {
      await h.attempt('flint', async () => { await getFlint(S); await ensureItem(S, 'flint_and_steel', 1) }, 4)
      mark('flint')
    }
    if (!has(bot, 'water_bucket') && count(bot, 'obsidian') < 10) {
      // no water about: the caves below have some, see gatherOres
      try {
        await toLake(150)
        await fillBucket(S, 112)
        mark('water')
      } catch (err) { if (err instanceof Abort) throw err; log('survival', `water: ${err.message}, later`) }
    }
    // ---------- deep down ----------
    if (!hasPick(3)) {
      await h.attempt('first diamonds', async () => {
        await gatherOres(S, { diamond: 3 })
        await ensureItem(S, 'diamond_pickaxe', 1)
        await pickUpPlaced(S, 'crafting_table')
      }, 4)
      mark('diamond_pickaxe')
    }
    await h.attempt('diamonds and gold', async () => {
      const g = Math.max(0, gold() - count(bot, 'gold_ingot'))
      await gatherOres(S, { diamond: diamonds(), raw_gold: g, coal: 12 }, { maxMs: 25 * 60000, extra: ['coal'] })
      if (count(bot, 'raw_gold')) { await smelt(S, 'raw_gold', count(bot, 'raw_gold'), fast(bot, 4)); await pickUpPlaced(S, 'furnace') }
      for (const k of pieces()) { await ensureItem(S, `diamond_${k}`, 1); await h.wearArmor() }
      if (h.only) for (const k of tools()) await ensureItem(S, `diamond_${k}`, 1)
      while (!h.only && spares()) await ensureItem(S, 'diamond_pickaxe', count(bot, 'diamond_pickaxe') + 1)
      if (!h.only && !count(bot, 'golden_helmet')) await ensureItem(S, 'golden_helmet', 1)
      await pickUpPlaced(S, 'crafting_table')
      await h.wearArmor()
    }, 5)
    mark('diamond_armour')
    if (h.only) return { marks }
    // With the template and all the scrap in the bag there is nothing left to fetch.
    const all = templates() && scrap() >= Math.max(0, todo().length - ingots()) * 4 && has(bot, 'netherrack', copies())
    // Over there is nothing to eat for us. One went in with an empty bag, and starved on the
    // way home in full netherite.
    if (!all && foodCount(bot) < 6) {
      // The search ends after four minutes, and by night they all went into the mine.
      await h.attempt('food for the Nether', async () => {
        await S.stockUp(10)
        if (foodCount(bot) < 3) throw new Error('nothing to eat found yet')
      }).catch((err) => { if (err instanceof Abort) throw err; log('survival', err.message) })
      mark('food')
    }
    if (away && !all) await h.attempt('way back', () => throughPortal(S), 3)
    if (!away && count(bot, 'obsidian') < 10) {
      await h.attempt('obsidian', async () => {
        S.tunnelStop = null
        if (!has(bot, 'water_bucket')) { await toLake(300); await findWater(S) }
        await findPool(S)
        await getObsidian(S, 10)
      }, 6)
      mark('obsidian')
    }
    if (!away) await h.attempt('portal', () => buildPortal(S), 4)
    mark('nether')
  }

  // ---------- in the Nether ----------
  S.homeWhenHungry = true
  if (bot.reflex?.wall) bot.reflex.wall.on = true
  await h.wearArmor()
  // Piglins leave us alone while we wear a piece of gold.
  if (![5, 6, 7, 8].some((s) => bot.inventory.slots[s]?.name.startsWith('golden_'))) {
    const gold = bot.inventory.items().find((i) => /^golden_(helmet|boots|leggings|chestplate)$/.test(i.name))
    if (gold) await bot.equip(gold, { helmet: 'head', boots: 'feet', leggings: 'legs', chestplate: 'torso' }[gold.name.slice(7)])
  }
  log('survival', `wearing ${[5, 6, 7, 8].map((s) => bot.inventory.slots[s]?.name ?? 'nothing').join(', ')}`)
  const debris = () => Math.max(0, todo().length - ingots()) * 4 - count(bot, 'netherite_scrap')
  await h.attempt('ancient debris', async () => { if (debris() > 0) await gatherOres(S, { ancient_debris: debris() }, { maxMs: 20 * 60000 }) }, 5)
  mark('debris')
  // Smelt it here, in closed rock, not next to a bastion.
  await h.attempt('scrap', async () => {
    const n = count(bot, 'ancient_debris')
    if (n) { try { await smelt(S, 'ancient_debris', n, fast(bot)) } finally { await pickUpPlaced(S, 'furnace') } } // broken, a furnace gives back what is in it
  }, 3)
  mark('scrap')
  if (!templates()) {
    await h.attempt('template', () => findTemplate(S), 6)
    // Out of the bastion before anything else. One dug the netherrack for the copies
    // out of the wall between itself and a brute, and was dead three seconds later.
    const o = bot.entity.position.floored()
    const away = { end: (x, y, z) => Math.hypot(x - o.x, z - o.z) >= 20 || y <= o.y - 12, h: (x, y, z) => Math.max(0, Math.min(20 - Math.hypot(x - o.x, z - o.z), y - o.y + 12)) * 4 }
    for (const strict of [true, false]) {
      try { await tunnel(S, () => away, { strict }); break } catch (err) { if (err instanceof Abort) throw err; log('survival', `out of the bastion: ${err.message}`) }
    }
    mark('template')
  }
  await h.attempt('netherite', async () => {
    const n = count(bot, 'ancient_debris')
    if (n) { try { await smelt(S, 'ancient_debris', n, fast(bot)) } finally { await pickUpPlaced(S, 'furnace') } } // broken, a furnace gives back what is in it
    if (copies()) {
      if (!has(bot, 'netherrack', copies())) await mine(S, 'netherrack', copies())
      await ensureItem(S, TEMPLATE, todo().length)
    }
    if (!has(bot, 'crafting_table') && !bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 5 }) && Math.max(0, ...planksByKind(bot)) < 4) await netherWood(S, { want: 8, range: 128 })
    if (ingots() < todo().length) await ensureItem(S, 'netherite_ingot', todo().length)
    for (const k of todo()) await upgrade(S, `diamond_${k}`)
    await pickUpPlaced(S, 'crafting_table')
    await h.wearArmor()
  }, 4)
  mark('netherite_armour')
  return { done: !todo().length, ms: Date.now() - t0, marks }
}

// Lava lies in every deep cave below Y -54.
export async function findPool(S) {
  const { bot } = S
  const pool = () => poolSpots(S, 5).length > 0
  for (let i = 0; i < 12 && !pool(); i++) {
    const me = bot.entity.position.floored()
    const [dx, dz] = [[1, 0], [0, 1], [-1, 0], [0, -1]][(S.poolDir ??= Math.floor(Math.random() * 4)) % 4]
    S.tunnelStop = pool
    try {
      if (me.y > -48) await tunnel(S, (b) => downTo(b, -50))
      else await tunnel(S, (b) => near(b, { x: me.x + dx * 40, y: -50, z: me.z + dz * 40 }, 6))
    } catch (err) { if (err instanceof Abort) throw err; S.poolDir++ } finally { S.tunnelStop = null }
  }
}

// Go from square to square, low down in the rock, until a chest has a template.
async function findTemplate(S) {
  const { bot } = S
  const map = watchNether(bot)
  const done = S.regions ??= new Set()
  if ((await lootBastion(S)).found) return
  for (let hop = 0; hop < 24; hop++) {
    if (!inNether(bot)) throw new Error('no longer in the Nether')
    const to = nextSquare(map, bot.entity.position, done)
    if (!to) throw new Error('no bastion around here')
    S.log('survival', `${to.bastion ? 'going to the bastion at' : 'looking for a bastion toward'} ${to.x} ${to.z}; fortresses in ${[...map.fortress].join(' ') || 'none'}`)
    await goFar(S, to, to.bastion
      ? () => bastionChests(S).length > 0
      : () => map.fortress.has(to.k) || bastionsSeen(map, done).length > 0)
    if (!to.bastion && bastionsSeen(map, done).length) continue
    if (!to.bastion && map.fortress.has(to.k)) continue
    if ((await lootBastion(S)).found) return
    done.add(to.k)
  }
  throw new Error('no template found')
}

// A long way in pieces that lie inside the loaded chunks.
export async function goFar(S, to, stop, [low, high] = [8, 28]) {
  const { bot } = S
  let side = 0
  let hold = 0 // keep to a detour for a while, or we walk back into the same wall
  let top = high
  let seen = 0
  const trees = () => { // by hand it goes slowly: stop at the first tree
    if (!S.byHand || Date.now() - seen < 3000) return false
    seen = Date.now()
    return stems(S, 48).length > 0
  }
  for (let i = 0; i < 60; i++) {
    check(S)
    if (stop()) return
    if (inNether(bot)) await netherWood(S)
    const me = bot.entity.position.floored()
    const dx = to.x - me.x
    const dz = to.z - me.z
    const d = Math.hypot(dx, dz)
    if (d < 24) return
    const len = Math.min(56, d)
    const a = Math.atan2(dz, dx) + side * 0.7
    const p = { x: Math.round(me.x + Math.cos(a) * len), z: Math.round(me.z + Math.sin(a) * len) }
    S.tunnelStop = () => stop() || trees()
    try {
      await tunnel(S, (b) => {
        const g = near(b, p, 8)
        return { end: (x, y, z) => g.end(x, y, z) && y >= low && y <= top, h: (x, y, z) => g.h(x, y, z) + Math.max(0, y - top) * 6 }
      })
      top = high
      if (--hold <= 0) side = 0
    } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `way to ${p.x} ${p.z} from ${me} blocked: ${err.message}`)
      // On a bastion in the lava sea there is no way down into the rock on any side: one lost
      // 42 minutes up there. Over the lava first, and down where there is land.
      if (inNether(bot) && me.y > top) { top = 100; continue }
      hold = 3
      side = side > 0 ? -side : -side + 1 // around whatever is there
      if (Math.abs(side) > 4) throw err
    } finally { S.tunnelStop = null }
  }
}
