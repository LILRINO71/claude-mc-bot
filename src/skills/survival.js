// Survival progression skills: craft, smelt, gather wood, mine, tool and
// armour tiers, and the full "progress" chain from an empty inventory to iron
// (or diamond) gear, plus sleep/shelter for the night.
//
// Every long action runs as a task (bot.actions.startTask) and reports
// through events; helpers live in src/lib/survival/.

import {
  Abort, Restart, woodRecipes, standToOpen, check, sleep, collectDrops, count, has, findItem, plainStoneTool, isLog, isPlanks, plankEquiv, cobbleCount, tierOf, bestTool,
  attacker, hostiles, waitCombat, watchMobs, ensureItem, smelt, smeltStart, smeltFinish, SMELTS, fuelAvailable, placeAt, getTable, pickUpPlaced, goto, canHeal, goals, Vec3,
} from '../lib/survival/core.js'
import { climb, gatherWood, mine, ensurePickaxe, staircase, explore, relocate, hunt, game, seekGame, foodCount, shelter, burrow, pillar, sleepInBed, buildBlocks, upTo, isNight, exposed, escapeWater, inWater } from '../lib/survival/gather.js'
import { roam } from '../lib/survival/surface.js'
import { patchPathfinder } from '../lib/survival/path.js'
import { tunnel, downTo, near } from '../lib/survival/tunnel.js'
import { fillBucket, findWater, getObsidian, buildPortal, lootBastion, upgrade, inNether } from '../lib/survival/nether.js'
import { netheriteArmour, gatherOres, netherWood } from '../lib/survival/netherite.js'
import { diamondMax, tableHere, buildLibrary, enchantPiece, gatherLevels, gatherBooks, plain } from '../lib/survival/enchant.js'
import { findPlace, lootPlaces, watchPlaces } from '../lib/survival/places.js'
import { remember } from '../lib/survival/remember.js'
import { perfect, useBooks } from '../lib/survival/books.js'
import { buy, gatherEmeralds, tradingHall, villagers, villagerOf, sellTo, wantBook, ofHall } from '../lib/survival/villagers.js'
import { buildBase, goHome, larder, leaveNether, store, tendField, watchWay } from '../lib/survival/base.js'
import { armourPoints } from '../reflex/wall.js'
import { fetchLoot, grave, watchDeaths, watchGifts } from '../lib/survival/loot.js'
import { ORE_INFO, ORE_ALIASES, goBack, harvestCrops, toolUpkeep } from '../lib/survival/extra.js'

const TOOL_KINDS = { pickaxe: 3, axe: 3, sword: 2, shovel: 1 }
const ARMOR = { helmet: ['head', 5], chestplate: ['torso', 8], leggings: ['legs', 7], boots: ['feet', 4] }
const PREFIX = { wood: 'wooden', wooden: 'wooden', stone: 'stone', iron: 'iron', diamond: 'diamond' }

export async function install(bot, log) {
  const S = { bot, log, task: null, bad: new Set(), placed: [] }
  bot.survival = S
  S.escapeWater = () => escapeWater(S) // core.js cannot import gather.js
  // Three down with a lid on top, until nobody who shoots has been about for a while.
  S.hide = () => {
    let quiet = Date.now()
    return burrow(S, { maxWaitMs: 90000, until: () => { if (hostiles(bot, 32).length) quiet = Date.now(); return Date.now() - quiet > 8000 } })
  }

  // minecraft-data 1.21.11 gives ores the material "incorrect_for_wooden_tool"
  // (etc.), which has no tool speed, so mineflayer waits 4x too long to dig
  // them with a pickaxe (22 s instead of 1.1 s when not on the ground). They
  // are pickaxe blocks. Also survive digTime throwing on enchanted tools
  // (mineflayer #3717 / prismarine-item#147) by ignoring the enchantments.
  if (!bot._survivalDigPatch) {
    bot._survivalDigPatch = true
    const orig = bot.digTime
    bot.digTime = (block) => {
      const m = block?.material
      const fix = typeof m === 'string' && m.startsWith('incorrect_for_')
      if (fix) block.material = 'mineable/pickaxe'
      try {
        return orig(block)
      } catch (err) {
        return block.digTime(bot.heldItem?.type ?? null, false, false, !bot.entity.onGround, [], [])
      } finally {
        if (fix) block.material = m
      }
    }
  }

  watchPlaces(bot)
  if (bot.reflex.wall) bot.reflex.wall.auto = () => S.busy
  patchPathfinder(S)
  S.keep = (p) => ofHall(S, p)
  if (!bot._woodRecipes) { bot._woodRecipes = true; woodRecipes(bot.registry); standToOpen(bot) }

  // Run fn as the bot's current task; returns immediately.
  const task = (name, fn) => bot.actions.startTask(name, async (t) => {
    // A stopped task only notices at its next check(S). S.task must stay the
    // old (aborted) one until it has really ended, or it would carry on as a
    // zombie and fight the new task over the pathfinder.
    const before = S.running
    let ended
    S.running = new Promise((resolve) => { ended = resolve })
    if (before) await Promise.race([before, sleep(15000)])
    if (t.aborted) { ended(); return 'aborted' }
    S.task = t
    S.busy = true
    const stopWatch = watchMobs(S)
    const prevMoves = bot.pathfinder.movements
    const prevThink = bot.pathfinder.thinkTimeout
    // The pathfinder digs with the best pickaxe; on long tunnels that wears
    // out the iron one we need for diamonds. Stone pickaxe for plain stone.
    const prevBest = bot.pathfinder.bestHarvestTool
    bot.pathfinder.bestHarvestTool = (block) => plainStoneTool(bot, block, prevBest.call(bot.pathfinder, block))
    try {
      for (let died = false; ;) {
        try {
          if (died) await fetchLoot(S)
          died = false
          const r = await fn()
          return typeof r === 'string' ? r : JSON.stringify(r)
        } catch (err) {
          if (!(err instanceof Restart) || t.aborted) throw err
          died = err.why === 'died' || died
          log('survival', died ? `${name}: died, starting over from what is left` : err.why === 'moved' ? `${name}: in ${bot.game.dimension} all of a sudden, planning again` : `${name}: got something, looking at the bag again`)
          Object.assign(S, { restart: null, cookingUntil: 0, tunnelStop: null, roamStop: null, ironJob: null, hurry: false, guarding: false, recovering: false, byHand: false, lightTunnels: false, nightShift: false, foraging: false })
          bot.handBusy = false
          bot.pathfinder.setGoal(null)
          for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) bot.setControlState(c, false)
        }
      }
    } catch (err) {
      if (err instanceof Abort) return 'aborted'
      throw err
    } finally {
      bot.handBusy = false
      bot.wanted = null
      S.busy = false
      S.planning = false
      S.restart = null
      stopWatch()
      if (!t.aborted && S.task === t) bot.pathfinder.setGoal(null) // done means standing still
      // our digging, no-parkour movements must not leak into other skills
      if (prevMoves && S.task === t) bot.pathfinder.setMovements(prevMoves)
      bot.pathfinder.thinkTimeout = prevThink
      bot.pathfinder.bestHarvestTool = prevBest
      for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) bot.setControlState(c, false)
      ended()
    }
  })

  const R = (name, desc, fn) => bot.actions.register(name, desc, fn)

  R('craft', 'Craft an item; crafts planks/sticks/table as needed and places or finds a crafting table. args: {item, count?=1}',
    ({ item, count: n = 1 }) => task(`craft ${n} ${item}`, async () => {
      const want = count(bot, item) + Number(n)
      await ensureItem(S, item, want)
      return { item, have: count(bot, item) }
    }))

  R('smelt', 'Smelt items in a furnace (places/finds one, up to 4 in parallel). args: {item: output like iron_ingot or input like raw_iron, count?=all, fuel?}',
    ({ item, count: n, fuel }) => task(`smelt ${item}`, async () => {
      const input = SMELTS[item] ? SMELTS[item].find((i) => has(bot, i)) : item
      if (!input || !has(bot, input)) throw new Error(`nothing to smelt into ${item}`)
      const k = n ? Number(n) : count(bot, input)
      if (fuelAvailable(bot, [input]) < k) await ensureFuel(k, input)
      let r
      await attempt('smelt', async () => { r = await smelt(S, input, Math.min(k, count(bot, input)), { fuel }) }, 3) // short of cobble or wood: gathers it
      await pickUpPlaced(S, 'furnace')
      return r
    }))

  R('gather_wood', 'Chop trees until we hold `count` more logs; walks and searches when none are near. args: {count?=8}',
    ({ count: n = 8 }) => task(`gather_wood ${n}`, async () => ({ logs: await gatherWood(S, Number(n)) })))

  R('mine', 'Mine a block or ore (iron, coal, diamond, stone, ... or a block name). Uses a safe staircase to the best Y level, never digs straight down. args: {block, count?=1}',
    ({ block, count: n = 1 }) => task(`mine ${n} ${block}`, async () => {
      const kind = block.replace(/^(deepslate_)?(\w+)_ore$/, '$2')
      return { got: await mine(S, kind, Number(n)) }
    }))

  R('get_tools', 'Get a full tool set (pickaxe, axe, shovel, sword) of a tier, doing the whole chain. args: {tier: wood|stone|iron|diamond}',
    ({ tier = 'stone' }) => task(`get_tools ${tier}`, () => getTools(tier)))

  R('get_armor', 'Get and wear a full armour set. args: {tier: iron|diamond}',
    ({ tier = 'iron' }) => task(`get_armor ${tier}`, () => getArmor(tier)))

  R('walls', 'Close ourselves in with blocks when piglin brutes or several monsters come at us, and heal behind them. args: {on: true}',
    ({ on = true }) => { bot.reflex.wall.on = !!on; return `walls ${on ? 'on' : 'off'}` })
  R('progress', 'Speedrun-style progression from whatever we hold. args: {goal: "iron_gear"|"diamond_gear"|"diamond_max" (full diamond armour and tools, all enchanted at level 30)|"netherite_armor"|"everything" (netherite armour, then all of it enchanted, a base, emeralds, a trading hall and the books)}',
    ({ goal = 'iron_gear' }) => task(`progress ${goal}`, async () => {
      S.planning = true
      // A plan that fails is no reason to stand around: from the top, with what we
      // hold now. Somebody who watches can still stop it.
      for (let again = 0; ; again++) {
        try { return await towards(goal) } catch (err) {
          if (err instanceof Abort || again >= 30) throw err
          log('survival', `${goal}: ${err.message}. Starting over with what we have`)
          S.bad.clear?.()
          await sleep(3000)
          if (again % 3 === 2) await relocate(S).catch((e) => { if (e instanceof Abort) throw e })
        }
      }
    }))
  const towards = async (goal) => {
      const h = { attempt, ensureWood, wearArmor }
      if (goal === 'netherite_armor') return netheriteArmour(S, h)
      if (goal === 'diamond_max') return diamondMax(S, h)
      if (goal !== 'everything') return progress(goal)
      // Netherite before the enchanting: 36 and 40 game minutes from an empty bag instead of
      // 189 and 205 in the same two worlds. The upgrade keeps enchantments, and the table
      // offers better ones for netherite. No bastion found: enchant first, look again later.
      let armour = null
      if (!tableHere(S)) try { armour = await netheriteArmour(S, h) } catch (err) {
        if (err instanceof Abort) throw err
        log('survival', `netherite first: ${err.message}, enchanting before the next try`)
      }
      const out = await diamondMax(S, h)
      const parts = {
        base: () => buildBase(S),
        emeralds: () => gatherEmeralds(S, 32),
        hall: () => tradingHall(S, { cells: 4 }),
        home: async () => { await buildBase(S); await tendField(S) },
        loot: () => lootPlaces(S, { minutes: 15, chests: 12 }),
        store: () => store(S),
        books: async () => { const r = await perfect(S); if (r.left.length) throw new Error(`${r.left.length} enchantments short`); return r },
      }
      for (const k of ['base', 'emeralds', 'hall']) await side(k, parts[k])
      out.netherite = armour ?? await netheriteArmour(S, h)
      S.nether = 'done'
      for (const k of ['home', 'loot', 'store', 'books']) await side(k, parts[k]) // the loot fills the bag, and books need room
      // Two worlds said they were done with half the books missing. What failed gets more tries
      // now that nothing else is left to do; another place and another day often help.
      const open = () => Object.keys(parts).filter((k) => !S.sides[k])
      for (let again = 0; again < 5 && open().length; again++) {
        log('survival', `not done yet: ${open().join(', ')}`)
        for (const k of open()) await side(k, parts[k])
      }
      return { ...out, home: S.home, sides: S.sides, failed: open() }
  }
  // The part of the plan that is not gear. Done once, also when we die later on,
  // and two failures are enough: the rest of the plan does not hang on it.
  const side = async (name, fn) => {
    S.sides ??= {}
    for (let i = 0; i < 2 && !S.sides[name]; i++) {
      try {
        log('survival', `next: ${name}`)
        if (name !== 'base') await leaveNether(S)
        // In the Nether without a table we came for netherite: no house now.
        else if (inNether(bot) && !tableHere(S)) return
        else await leaveNether(S)
        // Each of these begins with a long walk. One bot left for a village with nothing
        // in the bag, came back to empty chests and starved three minutes later.
        if (!inNether(bot)) await stockUp(8)
        S.sides[name] = await fn() ?? true
        bot.chat(`Done: ${name}.`)
      } catch (err) {
        if (err instanceof Abort) throw err
        log('survival', `${name} failed: ${err.message}`)
      }
    }
  }

  R('find_place', 'Walk until we find a place of this kind and go to it. args: {kind: village|ruined_portal|desert_pyramid|jungle_temple|mineshaft|dungeon|stronghold, minutes?=25}',
    ({ kind = 'village', minutes = 25 }) => task(`find ${kind}`, () => findPlace(S, kind, { minutes: Number(minutes) })))
  R('loot_places', 'Empty the chests of villages, temples, ruined portals, mines, dungeons and wrecks, and look for more of them. args: {minutes?=20, kind?, chests?}',
    ({ minutes = 20, kind = null, chests = Infinity }) => task('loot places', () => lootPlaces(S, { minutes: Number(minutes), kind, chests: Number(chests) })))
  R('emeralds', 'Earn emeralds: hay, crops, sticks, coal and whatever else the villagers of the nearest village buy. args: {count?=32}',
    ({ count: n = 32 }) => task(`emeralds ${n}`, () => gatherEmeralds(S, Number(n))))
  R('trades', 'What the villagers near by want and sell, as far as we have seen. args: {}',
    () => ({ villagers: villagers(bot).map((v) => ({ ...villagerOf(v), at: v.position.floored() })), offers: [...(S.offers?.values() ?? [])] }))
  R('sell', 'Sell what we can spare to every villager near by. args: {}',
    () => task('sell', async () => { let n = 0; for (const v of villagers(bot)) if (!['none', 'nitwit'].includes(villagerOf(v).job)) { try { n += await sellTo(S, v) } catch (err) { if (err instanceof Abort) throw err; log('trade', err.message) } } return `${n} emeralds` }))
  R('buy', 'Buy an item from a villager near by, for emeralds. args: {item, count?=1, max?=64: the highest price}',
    ({ item, count: n = 1, max = 64 }) => task(`buy ${item}`, async () => `bought ${await buy(S, item, Number(n), { max: Number(max) })} ${item}`))
  R('librarian', 'Take away and put back the lecterns near by until a librarian sells a book with this enchantment. args: {enchantment: "mending" or "mending|unbreaking", level?=1, max?=64: the highest price, tries?=100}',
    ({ enchantment = 'mending', level = 1, max = 64, tries = 100 }) => task(`librarian ${enchantment}`, () => wantBook(S, enchantment, { level: Number(level), max: Number(max), tries: Number(tries) })))
  R('perfect_gear', 'Buy enchanted books from librarians and put them on our diamond or netherite gear at an anvil, until nothing is missing. args: {minutes?=90, max?=45: the highest price}',
    ({ minutes = 90, max = 45 }) => task('perfect gear', () => perfect(S, { minutes: Number(minutes), most: Number(max) })))
  R('use_books', 'Put the enchanted books in the bag on the gear they suit, at an anvil. args: {}',
    () => task('use books', async () => `${await useBooks(S)} used`))
  R('trading_hall', 'Build a trading hall in the nearest village: a row of cells, a work station in front of each, and shut a villager into every one of them. args: {cells?=4}',
    ({ cells = 4 }) => task('trading hall', () => tradingHall(S, { cells: Number(cells) })))

  R('base', 'Build a house to live in, with chests, a furnace, a workbench and a bed, lights round it and a field, from what grows and lies near by. Again: plant and store. args: {}',
    () => task('base', () => buildBase(S)))
  R('go_home', 'Go back to our base, out of the Nether too. args: {}', () => task('go home', async () => { await goHome(S); return 'home' }))
  R('store', 'Put everything we do not need on us into the chests of the base. args: {}', () => task('store', () => store(S)))
  R('farm', 'Harvest the field of the base and plant it again. args: {}', () => task('farm', async () => `${await tendField(S)} harvested`))

  R('gather_ores', 'Mine several ores in one trip, always the quickest to reach, until we hold the numbers given. args: {wants: {diamond?, raw_gold?, raw_iron?, coal?, redstone?, lapis_lazuli?, ancient_debris?}, range?=48}',
    ({ wants, range = 48 }) => task('gather_ores', () => {
      bot.wanted = (n) => n in wants // redstone and lapis are junk to everybody else
      return gatherOres(S, wants, { range: Number(range) })
    }))

  R('enchant', 'Enchant diamond armour and tools at level 30. Digs a room and builds the table with its bookshelves first when they are in the bag. args: {pieces?=all plain ones}',
    ({ pieces }) => task('enchant', async () => {
      if (!S.library && has(bot, 'enchanting_table')) await buildLibrary(S)
      const got = {}
      for (const k of pieces ?? plain(bot)) got[k] = await enchantPiece(S, k)
      return got
    }))

  R('gather_books', 'Hunt cows and cut sugar cane until there is enough for an enchanting table and 15 bookshelves. args: {}',
    () => task('gather_books', async () => { bot.wanted = (n) => /^(leather|sugar_cane|paper|book)$/.test(n); await gatherBooks(S); return { leather: count(bot, 'leather'), cane: count(bot, 'sugar_cane'), books: count(bot, 'book') } }))

  R('gather_levels', 'Mine redstone, lapis and diamonds for experience until we have this level. args: {level}',
    ({ level }) => task(`gather_levels ${level}`, async () => { bot.wanted = (n) => n === 'lapis_lazuli'; await gatherLevels(S, Number(level)); return { level: bot.experience.level } }))

  R('sleep', 'If it is night: find, place or craft a bed and sleep. args: {force?, maxMs?}',
    ({ force = false, maxMs }) => task('sleep', () => sleepInBed(S, { force, maxMs: maxMs ? Number(maxMs) : undefined })))

  R('shelter', 'If it is night: seal ourselves in a 1x2 box of dirt/cobble and wait for morning. args: {force?, waitMs?, leave?=true}',
    ({ force = false, waitMs, leave = true }) => task('shelter', () => shelter(S, { force, leave, maxWaitMs: waitMs ? Number(waitMs) : undefined })))

  R('place_block', 'Place a block from the inventory. args: {item, x, y, z}',
    ({ item, x, y, z }) => task(`place ${item}`, async () => {
      const b = await placeAt(S, item, new Vec3(+x, +y, +z))
      return { placed: b?.name, at: b?.position }
    }))

  R('mine_for', 'Mine a specific ore at its best Y level (wiki values): diamond, iron, gold, redstone, lapis, coal, ancient_debris (Nether). Follows veins, prefers ore exposed in caves, strip-mines when none is in sight, lights the tunnel, gets the right pickaxe first, keeps a trail back. Ores within range blocks are known from the chunk data, even behind stone; a small range (5) makes it tunnel like a player who cannot see them. args: {ore, count?=1, back?=false, range?=32}',
    ({ ore, count: n = 1, back = false, range = 32 }) => task(`mine_for ${n} ${ore}`, () => mineFor(ore, Number(n), { back, range: Number(range) })))

  R('grind', 'Repeat a gather loop until we hold `count` of an item; plans the chain (mine ore, get fuel, smelt in batches). item: iron_ingot, gold_ingot, log/planks, cobblestone/stone, coal, diamond, redstone, lapis_lazuli, food, cooked meat, or anything craftable. args: {item, count}',
    ({ item, count: n = 16 }) => task(`grind ${n} ${item}`, () => grind(item, Number(n))))

  R('tunnel', 'Dig the fastest safe way to a level or a place. Never opens a block next to lava or water. args: {y} or {x, y?, z}',
    ({ x, y, z }) => task(`tunnel to ${x ?? ''} ${y ?? ''} ${z ?? ''}`, async () => {
      const t0 = Date.now()
      const from = bot.entity.position.floored()
      const r = await tunnel(S, x === undefined ? (b) => (Number(y) > b.entity.position.y ? upTo : downTo)(b, Number(y)) : (b) => near(b, { x: Number(x), y: y === undefined ? undefined : Number(y), z: Number(z) }, 1))
      return { ...r, from, at: bot.entity.position.floored(), ms: Date.now() - t0 }
    }))

  R('fill_bucket', 'Find water and fill a bucket. args: {}', () => task('fill_bucket', () => findWater(S)))

  R('get_obsidian', 'Turn a lava pool in range into obsidian with a water bucket and mine it. Needs a diamond pickaxe and a bucket. args: {count?=10}',
    ({ count: n = 10 }) => task(`get_obsidian ${n}`, async () => ({ got: await getObsidian(S, Number(n)) })))

  R('nether_portal', 'Build a closed-in nether portal in the rock near by, light it and go through. Needs 10 obsidian and flint and steel.',
    () => task('nether_portal', async () => { await buildPortal(S); return { dimension: bot.game.dimension, at: bot.entity.position.floored() } }))

  R('nether_wood', 'Cut crimson or warped stems in the Nether, from below through the rock. args: {planks?=44}',
    ({ planks = 44 }) => task('nether_wood', async () => { await netherWood(S, { low: planks, want: planks }); return { planks: plankEquiv(bot) } }))
  R('loot_bastion', 'Open the chests of every bastion in sight from below until we hold the item. args: {item?=netherite_upgrade_smithing_template}',
    ({ item }) => task('loot_bastion', () => lootBastion(S, item)))

  R('smith', 'Upgrade a diamond item to netherite. Needs the upgrade template, a netherite ingot and a smithing table (or iron and planks for one). args: {item}',
    ({ item }) => task(`smith ${item}`, async () => { await upgrade(S, item); await wearArmor(); return { item } }))

  R('go_back', 'Walk back along the trail recorded while mining (to where mine_for started).',
    () => task('go_back', () => goBack(S)))

  // ---------- chains ----------

  async function mineFor(ore, n, { back = false, range = 32 } = {}) {
    const kind = ORE_ALIASES[ore] ?? ore.replace(/^(deepslate_)?(\w+)_ore$/, '$2')
    const info = ORE_INFO[kind]
    if (!info) throw new Error(`unknown ore ${ore}; known: ${Object.keys(ORE_INFO).join(', ')}`)
    const inNether = /nether/.test(bot.game.dimension)
    if (info.nether && !inNether) throw new Error(`${kind} only generates in the Nether`)
    await attempt(`pickaxe for ${kind}`, async () => {
      await ensurePickaxe(S, info.tier).catch((err) => { if (err instanceof Abort) throw err })
      await ensurePickTier(info.tier)
    })
    await attempt('mining kit', () => miningKit())
    S.trail = [bot.entity.position.floored()]
    const t0 = Date.now()
    const before = count(bot, info.drop)
    S.lightTunnels = true
    const others = bot.wanted
    bot.wanted = (nm) => nm === info.drop || !!others?.(nm) // also between two tries
    try {
      await attempt(`mine_for ${kind}`, async () => {
        const left = n - (count(bot, info.drop) - before)
        // it may have broken since the last try; craft from what we carry
        // (diamonds included) before going out for wood and iron
        await ensurePickaxe(S, info.tier).catch((err) => { if (err instanceof Abort) throw err })
        await ensurePickTier(info.tier)
        if (left > 0) await mine(S, kind, left, { y: info.bestY, maxDist: range, maxMs: 30 * 60000, side: kind === 'coal' ? null : coalSide })
      }, 6)
    } finally { S.lightTunnels = false; bot.wanted = others }
    const res = { got: count(bot, info.drop) - before, item: info.drop, y: Math.floor(bot.entity.position.y), ms: Date.now() - t0 }
    if (back) res.back = await goBack(S)
    return res
  }

  // Before a long dig: wood for sticks and tables, and two spare stone
  // pickaxes for tunnelling, so a worn-out pickaxe deep underground is
  // replaced on the spot (no anvil: tools are crafted fresh, not repaired).
  async function miningKit() {
    // At sea: swim on until there is land.
    for (let i = 0; i < 12 && inWater(bot) && !(await escapeWater(S)) && exposed(bot); i++) await roam(S)
    // already underground: never trek back up for wood, use what we carry
    if (!exposed(bot)) {
      if (count(bot, 'stone_pickaxe') < 2 && cobbleCount(bot) >= 3 && plankEquiv(bot) + count(bot, 'stick') >= 2) {
        try { await ensureItem(S, 'stone_pickaxe', 2); await pickUpPlaced(S, 'crafting_table') } catch (err) { if (err instanceof Abort) throw err }
      }
      return
    }
    if (count(bot, 'stick') < 8 && plankEquiv(bot) < 12) await ensureWood(12)
    if (count(bot, 'stone_pickaxe') < 2) {
      if (cobbleCount(bot) < 6) await mine(S, 'stone', 6 - cobbleCount(bot))
      await ensureItem(S, 'stone_pickaxe', 2)
    }
    await ensureItem(S, 'stick', 8)
    await pickUpPlaced(S, 'crafting_table')
    // coal for torches if some is close (best effort)
    if (!count(bot, 'coal')) { try { await mine(S, 'coal', 2, { maxDist: 24, maxMs: 60000, descend: false }) } catch (err) { if (err instanceof Abort) throw err } }
    if (!has(bot, 'crafting_table')) await ensureItem(S, 'crafting_table', 1)
  }

  // Repeat a gather loop until we hold n of item.
  async function grind(item, n) {
    item = { stone: 'cobblestone', wood: 'log', logs: 'log', iron: 'iron_ingot', gold: 'gold_ingot', diamonds: 'diamond', lapis: 'lapis_lazuli' }[item] ?? item
    const t0 = Date.now()
    const have = () => (item === 'food' ? foodCount(bot) : item === 'log' ? count(bot, isLog) : item === 'planks' ? count(bot, isPlanks) : item === 'cobblestone' ? cobbleCount(bot) : count(bot, item))
    let rounds = 0
    const others = bot.wanted
    bot.wanted = (nm) => nm === item || !!others?.(nm) // until the task ends
    S.trail = [bot.entity.position.floored()]
    const mining = !['log', 'planks', 'food'].includes(item)
    if (mining && have() < n) await attempt('mining kit', () => miningKit())
    while (have() < n) {
      check(S)
      if (++rounds > 40) throw new Error(`grind ${item}: gave up at ${have()}/${n}`)
      const short = n - have()
      await attempt(`grind ${item}`, async () => {
        await toolUpkeep(S)
        if (item === 'log') return gatherWood(S, short)
        if (item === 'planks') {
          await ensureWood(n + 1)
          while (have() < n) {
            check(S)
            await sleep(50)
            const l = findItem(bot, isLog)
            if (!l) return
            const planks = l.name.replace(/^stripped_/, '').replace(/_(log|wood|stem|hyphae)$/, '_planks')
            await ensureItem(S, planks, count(bot, planks) + 4)
          }
          return
        }
        if (item === 'cobblestone') { await ensurePickTier(0); return mine(S, 'stone', short) }
        if (item === 'food') {
          await harvestCrops(S)
          if (have() < n && !(await hunt(S, undefined, 48))) await seekGame(S)
          return
        }
        if (item === 'iron_ingot' || item === 'gold_ingot') return ingots(item, short)
        const ore = Object.entries(ORE_INFO).find(([, v]) => v.drop === item)?.[0]
        if (ore) return mineFor(ore, short)
        const input = SMELTS[item]?.[0]
        if (input) {
          if (count(bot, input) < short) {
            if (['beef', 'porkchop', 'mutton', 'chicken', 'rabbit'].includes(input)) { if (!(await hunt(S, undefined, 48))) await seekGame(S); if (!count(bot, input)) return }
            else await grind(input, short)
          }
          const k = Math.min(short, count(bot, input))
          await ensureFuel(k, input)
          await smelt(S, input, k)
          return pickUpPlaced(S, 'furnace')
        }
        return ensureItem(S, item, n)
      })
    }
    return { item, have: have(), rounds, ms: Date.now() - t0 }
  }

  // Ingots in batches: mine up to 16 raw, smelt them in parallel furnaces
  // while the next batch is mined, then collect.
  async function ingots(item, short) {
    const raw = item === 'iron_ingot' ? 'raw_iron' : 'raw_gold'
    const kind = item === 'iron_ingot' ? 'iron' : 'gold'
    await ensurePickTier(ORE_INFO[kind].tier)
    if (S.ingotJob) {
      const r = await smeltFinish(S, S.ingotJob)
      S.ingotJob = null
      await pickUpPlaced(S, 'furnace')
      log('survival', `grind: batch done, +${r.got} ${item}`)
      return
    }
    const want = Math.max(0, short - count(bot, raw))
    let mineErr = null
    if (want > 0) {
      try { await mine(S, kind, Math.min(want, 24), { y: ORE_INFO[kind].bestY, side: coalSide, maxMs: 12 * 60000 }) } catch (err) { if (err instanceof Abort) throw err; mineErr = err }
    }
    const k = Math.min(short, count(bot, raw))
    if (!k) { if (mineErr) throw mineErr; return }
    if (mineErr) log('survival', `grind: ${mineErr.message}; smelting the ${k} we have first`)
    await ensureFuel(k, raw)
    if (cobbleCount(bot) < 8 * Math.min(3, Math.ceil(k / 8)) && !has(bot, 'furnace')) await mine(S, 'stone', 8)
    // Four each are done in 40 s; every furnace needs a coal of its own.
    const coal = count(bot, 'coal')
    S.ingotJob = await smeltStart(S, raw, k, coal >= Math.ceil(k / 8) ? { fuel: 'coal', maxFurnaces: Math.min(4, coal), per: 4 } : { maxFurnaces: 3 })
    // more to do: mine the next batch while this one cooks
    if (short - k > 0) await mine(S, kind, Math.min(short - k, 24), { y: ORE_INFO[kind].bestY, side: coalSide, maxMs: 12 * 60000 }).catch((err) => { if (err instanceof Abort) throw err; log('survival', `grind: next batch: ${err.message}`) })
    const r = await smeltFinish(S, S.ingotJob)
    S.ingotJob = null
    await pickUpPlaced(S, 'furnace')
    log('survival', `grind: batch done, +${r.got} ${item}`)
  }

  async function ensureWood(planks) {
    if (plankEquiv(bot) >= planks) return
    await nightGuard()
    await gatherWood(S, Math.ceil((planks - plankEquiv(bot)) / 4))
  }

  async function ensureFuel(items, input = 'raw_iron') {
    if (fuelAvailable(bot, [input]) >= items) return
    const coalNeed = Math.ceil((items - fuelAvailable(bot, [input])) / 8)
    try { await mine(S, 'coal', coalNeed, { maxDist: 24, maxMs: 90000 }) } catch (err) {
      if (err instanceof Abort) throw err
      log('survival', `no coal (${err.message}); using wood for fuel`)
    }
    if (fuelAvailable(bot, [input]) >= items) return
    await gatherWood(S, Math.ceil((items - fuelAvailable(bot, [input])) / 6) + 1)
  }

  async function ensureIngots(n, mineOpts = {}) {
    const short = n - count(bot, 'iron_ingot')
    if (short <= 0) return
    const raw = count(bot, 'raw_iron')
    if (raw < short) await mine(S, 'iron', short - raw, { side: coalSide, ...mineOpts })
    const toSmelt = count(bot, 'raw_iron')
    await ensureFuel(toSmelt)
    await smelt(S, 'raw_iron', toSmelt)
    await pickUpPlaced(S, 'furnace')
  }

  // While mining iron, grab coal that is right next to the path.
  async function coalSide() {
    const needCoal = Math.ceil(count(bot, 'raw_iron') / 8) + 1
    if (count(bot, 'coal') >= needCoal) return
    const ids = ['coal_ore', 'deepslate_coal_ore'].map((n) => bot.registry.blocksByName[n].id)
    const p = bot.findBlock({ matching: ids, maxDistance: 6 })
    if (p) { try { await mine(S, 'coal', 1, { maxDist: 6, maxMs: 30000, descend: false }) } catch (err) { if (err instanceof Abort) throw err } }
  }

  async function ensureMaterial(prefix, n) {
    if (prefix === 'wooden') return ensureWood(n + 2)
    if (prefix === 'stone') { if (cobbleCount(bot) < n) await mine(S, 'stone', n - cobbleCount(bot)); return }
    if (prefix === 'iron') return ensureIngots(n)
    if (prefix === 'diamond') { if (count(bot, 'diamond') < n) await mine(S, 'diamond', n - count(bot, 'diamond'), { maxMs: 15 * 60000 }); return }
  }

  async function ensurePickTier(tier) {
    // tier: 0 wood, 1 stone, 2 iron, 3 diamond
    const p = bestTool(bot, 'pickaxe')
    if (p && tierOf(p.name) >= tier) return
    if (tier >= 1) await ensurePickTier(tier - 1)
    const prefix = ['wooden', 'stone', 'iron', 'diamond'][tier]
    // The table takes 4 planks, the sticks 2, a wooden pickaxe 3.
    await ensureWood(tier ? 8 : 9)
    await ensureMaterial(prefix, 3)
    await ensureItem(S, `${prefix}_pickaxe`, 1)
  }

  async function getTools(tier) {
    const prefix = PREFIX[tier]
    if (!prefix) throw new Error(`unknown tier ${tier}`)
    const t = ['wooden', 'stone', 'iron', 'diamond'].indexOf(prefix)
    if (t > 0) await ensurePickTier(t - 1)
    const missing = Object.keys(TOOL_KINDS).filter((k) => !has(bot, `${prefix}_${k}`))
    const mat = missing.reduce((s, k) => s + TOOL_KINDS[k], 0)
    await ensureWood(8 + (prefix === 'wooden' ? mat : 0))
    if (prefix !== 'wooden') {
      const have = prefix === 'stone' ? cobbleCount(bot) : count(bot, prefix === 'iron' ? 'iron_ingot' : 'diamond')
      if (have < mat) await ensureMaterial(prefix, mat)
    }
    for (const k of ['pickaxe', 'sword', 'axe', 'shovel']) {
      // a fight or a way up on the road here can have cost some of it
      if (prefix === 'stone' && !has(bot, `stone_${k}`) && cobbleCount(bot) < TOOL_KINDS[k]) await ensureMaterial(prefix, TOOL_KINDS[k])
      await ensureItem(S, `${prefix}_${k}`, 1)
    }
    await pickUpPlaced(S, 'crafting_table')
    return { tools: Object.keys(TOOL_KINDS).map((k) => `${prefix}_${k}`).filter((n) => has(bot, n)) }
  }

  async function getArmor(tier) {
    const prefix = PREFIX[tier]
    if (!['iron', 'diamond'].includes(prefix)) throw new Error('tier must be iron or diamond')
    await ensurePickTier(prefix === 'iron' ? 1 : 2)
    const missing = Object.keys(ARMOR).filter((k) => !has(bot, `${prefix}_${k}`))
    const mat = missing.reduce((s, k) => s + ARMOR[k][1], 0)
    await ensureMaterial(prefix, mat)
    if (!has(bot, 'crafting_table') && !bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 12 })) await ensureWood(4)
    for (const k of Object.keys(ARMOR)) await ensureItem(S, `${prefix}_${k}`, 1)
    await wearArmor()
    return { worn: [5, 6, 7, 8].map((s) => bot.inventory.slots[s]?.name ?? null) }
  }

  async function wearArmor() {
    for (const [k, [dest]] of Object.entries(ARMOR)) {
      const slot = { head: 5, torso: 6, legs: 7, feet: 8 }[dest]
      const cur = bot.inventory.slots[slot]
      const best = bot.inventory.items().filter((i) => i.name.endsWith('_' + k)).sort((a, b) => tierOf(b.name) - tierOf(a.name))[0]
      if (best && (!cur || tierOf(cur.name) < tierOf(best.name))) {
        bot.handBusy = true
        try { await bot.equip(best, dest) } catch (err) { log('survival', `equip ${best.name}: ${err.message}`) } finally { bot.handBusy = false }
      }
    }
    const shield = findItem(bot, 'shield')
    const off = bot.inventory.slots[45]
    if (shield && !off) {
      bot.handBusy = true
      try { await bot.equip(shield, 'off-hand') } catch {} finally { bot.handBusy = false }
    }
  }

  // Alone on the server a bed ends the night in seconds. Gear does not: two in
  // enchanted diamond were worn down by a dozen monsters beside their own house.
  async function bedtime() {
    if (isNight(bot) && !S.guarding && !S.nightShift && hasBed() && !starving() && Date.now() - (S.bedFailed ?? 0) > 60000 && !inWater(bot) && !attacker(bot, 16)) {
      S.guarding = true
      try {
        await sleepInBed(S)
        for (let i = 0; i < 30 && isNight(bot); i++) await sleep(100) // the clock comes once a second
        if (!isNight(bot)) return true
      } catch (err) {
        if (err instanceof Abort) throw err
        log('survival', `night: bed failed: ${err.message}`)
      } finally { S.guarding = false }
      S.bedFailed = Date.now()
    }
    return false
  }
  S.bedtime = bedtime

  // Before surface work at night: sleep if we can, otherwise hide. This never
  // ends a run: when nothing works we carry on, away from the mobs.
  async function nightGuard() {
    if (!isNight(bot) || !exposed(bot) || S.guarding || S.fetching || S.nightShift) return
    if (await bedtime()) return
    if (nightReady()) return
    if (S.guardFailed && Date.now() - S.guardFailed < 60000) return
    if (inWater(bot) && !(await escapeWater(S))) { S.guardFailed = Date.now(); return } // at sea: keep swimming
    // Healthy with a tree close by, and armed or nobody about: quicker to just
    // get the wood. Without any we could not even make a pickaxe.
    const sword = bestTool(bot, 'sword')
    if (bot.health >= 14 && (sword && tierOf(sword.name) >= 1 || !hostiles(bot, 20).length) && !bestTool(bot, 'pickaxe')) {
      const tree = bot.findBlock({ matching: (b) => isLog(b.name), maxDistance: sword ? 16 : 28 })
      if (tree) return
    }
    if (await workBelow()) return
    S.guarding = true
    try {
      log('survival', 'night on the surface')
      const ways = [['burrow', () => burrow(S)], ['box', () => shelter(S)], ['pillar', () => pillar(S)]]
      for (const [name, fn] of ways) {
        if (!isNight(bot)) return
        try { await fn(); return } catch (err) {
          if (err instanceof Abort) throw err
          log('survival', `night: ${name} failed: ${err.message}`)
        }
      }
      S.guardFailed = Date.now()
      log('survival', 'night: no shelter possible, carrying on')
      if (attacker(bot, 16)) { try { await explore(S, 32) } catch (err) { if (err instanceof Abort) throw err } }
    } finally { S.guarding = false }
  }
  S.nightGuard = nightGuard

  const hasBed = () => !!findItem(bot, (n) => n.endsWith('_bed'))
  // A bed for the bag, from the sheep and the string on our way.
  async function bedding() {
    if (hasBed() || S.foraging || S.guarding || S.fetching || S.nightShift || /nether|end/.test(bot.game.dimension) || isNight(bot) || bot.health < 14 || attacker(bot, 16) || Date.now() - (S.bedded ?? 0) < 20000) return
    S.bedded = Date.now()
    const wool = () => bot.inventory.items().find((i) => i.name.endsWith('_wool') && i.count >= 3)
    S.foraging = true
    try {
      if (!wool() && count(bot, 'string') < 12) {
        if (!exposed(bot) || !bestTool(bot, 'sword')) return
        for (let i = 0; i < 4 && !wool() && game(S, ['sheep'], 24).length; i++) await hunt(S, ['sheep'], 24)
      }
      if (!wool() && count(bot, 'string') < 12 || plankEquiv(bot) < 8) return
      if (!wool()) await ensureItem(S, 'white_wool', 3)
      await ensureItem(S, wool().name.replace('_wool', '_bed'), 1)
      await pickUpPlaced(S, 'crafting_table')
    } catch (err) {
      if (err instanceof Abort) throw err
      S.bedded = Date.now() + 120000
      log('survival', `a bed for the nights: ${err.message}`)
    } finally { S.foraging = false }
  }

  // An empty stomach takes the last heart as well on hard: then meat comes before
  // the night, the mine and everything else.
  const starving = () => bot.food <= 6 && !foodCount(bot)
  S.starving = starving
  // No armour is a reason to stay out: four in full diamond, three of them enchanted,
  // were killed on the surface at night, the last by a siege of twenty in a village.
  const nightReady = starving
  S.nightReady = nightReady

  // The night is for mining, not for sitting in a hole. False when there is
  // nothing to dig with, or nothing left to dig for.
  async function workBelow() {
    const tier = tierOf(bestTool(bot, 'pickaxe')?.name ?? '')
    if (S.nightShift || starving() || tier < 1 || inNether(bot) || Date.now() - (S.shiftFailed ?? 0) < 120000) return false
    const more = (n, k) => count(bot, n) + k
    const wants = tier < 2 ? { raw_iron: more('raw_iron', 32), coal: more('coal', 16) } : { diamond: more('diamond', 24), raw_iron: more('raw_iron', 16), coal: more('coal', 16) }
    // The bed that failed up there, for a monster or for want of room, may do down here.
    const bedAgain = () => hasBed() && !S.guarding && !starving() && !exposed(bot) && !inWater(bot) && !attacker(bot, 16) && Date.now() - (S.bedFailed ?? 0) > 60000
    log('survival', 'night: mining until the morning')
    try {
      for (;;) {
        S.nightShift = true
        await gatherOres(S, wants, { extra: ['coal'], enough: () => !isNight(bot) || starving() || bedAgain() })
        S.nightShift = false
        if (!isNight(bot) || !bedAgain() || await bedtime()) return true
      }
    } catch (err) {
      if (err instanceof Abort) throw err
      S.shiftFailed = Date.now()
      log('survival', `night shift: ${err.message}`)
      return false
    } finally { S.nightShift = false }
  }
  S.workBelow = workBelow

  // Iron in the bag protects nobody. Before going up: smelt it down here, where
  // little comes by, and put on what it makes.
  async function gearBelow() {
    if (S.gearing || armourPoints(bot) >= 14 || Date.now() - (S.gearFailed ?? 0) < 120000) return
    const raw = count(bot, 'raw_iron')
    const iron = raw + count(bot, 'iron_ingot')
    if (iron < 8 || count(bot, 'coal') * 8 < raw || cobbleCount(bot) < 8 || plankEquiv(bot) < 6) return
    S.gearing = true
    log('survival', `${iron} iron: gearing up before we go up`)
    try {
      if (raw) await smelt(S, 'raw_iron', raw, { fuel: 'coal' })
      for (const [piece, cost] of [['chestplate', 8], ['leggings', 7], ['helmet', 5], ['boots', 4], ['sword', 2]]) {
        const kind = new RegExp(`^(iron|diamond|netherite)_${piece}$`)
        const worn = [5, 6, 7, 8].some((i) => kind.test(bot.inventory.slots[i]?.name ?? ''))
        if (worn || bot.inventory.items().some((i) => kind.test(i.name)) || count(bot, 'iron_ingot') < cost) continue
        await ensureItem(S, `iron_${piece}`, 1)
      }
      if (!has(bot, 'shield') && !bot.inventory.slots[45] && has(bot, 'iron_ingot')) await ensureItem(S, 'shield', 1)
      await wearArmor()
      await pickUpPlaced(S, 'crafting_table')
      await pickUpPlaced(S, 'furnace')
    } catch (err) {
      if (err instanceof Abort) throw err
      S.gearFailed = Date.now()
      log('survival', `gearing up: ${err.message}`)
    } finally { S.gearing = false }
  }
  S.gearBelow = gearBelow
  S.wearArmor = wearArmor

  watchDeaths(S, () => {
    if (S.busy) S.restart = 'died'
    else if (!bot.actions.task && grave(S)) setTimeout(() => { if (!bot.actions.task) task('get our things back', () => fetchLoot(S)) }, 1500)
  })
  remember(S, bot.memoryDir)
  watchWay(S)
  // Somebody took us to another dimension: nothing the plan was after is here.
  let world = null
  bot.on('game', () => {
    const now = bot.game.dimension
    if (world && now !== world && S.busy && S.planning && !(Date.now() < S.crossing)) S.restart ??= 'moved'
    world = now
    S.crossing = 0
  })
  // Something handed to us: wear it, say so, and plan again from what we hold.
  watchGifts(S, async (gifts, fresh) => {
    log('gift', Object.entries(gifts).map(([n, c]) => `${c} ${n}`).join(', '))
    bot.chat(`Thanks for the ${Object.keys(gifts).slice(0, 3).map((n) => n.replace(/_/g, ' ')).join(', ')}!`)
    const names = Object.keys(gifts)
    if (names.some((n) => /_(helmet|chestplate|leggings|boots)$|^shield$/.test(n))) {
      for (let i = 0; i < 50 && (bot.handBusy || bot.currentWindow || bot.hazard); i++) await sleep(100)
      await wearArmor()
    }
    if (S.planning && fresh && names.some((n) => !/^(dirt|cobble\w*|stone|sand|gravel|torch|arrow|snowball|egg)$|_egg$|seeds$/.test(n))) S.restart ??= 'gift'
    else if (!bot.actions.task && names.includes('bucket') && !has(bot, 'water_bucket')) task('fill the bucket', async () => { await fillBucket(S, 64); return 'filled' })
  })

  // Running empties the stomach in five minutes, and two bots starved on the way
  // to somewhere: an empty bag counts long before the hearts go. What grazes
  // beside the way we take along.
  async function feed() {
    if (S.foraging || S.stocking || S.fetching && !starving() || /nether|end/.test(bot.game.dimension) || !exposed(bot) && !starving()) return
    if (isNight(bot) && !nightReady()) return
    const have = foodCount(bot)
    const empty = !have && bot.food <= 12 && Date.now() - (S.foraged ?? 0) > (starving() ? 20000 : 120000)
    if (!empty && !(have < 8 && Date.now() - (S.grazed ?? 0) > 15000 && game(S, undefined, 20).length)) return
    S.foraging = true
    try {
      if (empty) await stockUp()
      else for (let i = 0; i < 4 && foodCount(bot) < 8 && await hunt(S, undefined, 20); i++);
    } catch (err) {
      if (err instanceof Abort) throw err
      log('survival', `food: ${err.message}`)
    } finally { S.foraging = false; S.grazed = Date.now(); if (empty) S.foraged = Date.now() }
  }

  // Badly hurt with mobs about: wall ourselves in and heal before going on.
  async function recover() {
    if (S.recovering || S.guarding || S.hurry || inWater(bot)) return
    await feed()
    await bedding()
    if (bot.health > 10) return
    // Would not heal: no use hiding, find something to eat. In the dark it is of use all the same.
    if (!canHeal(bot) && !(isNight(bot) && exposed(bot) && !starving())) {
      if (S.foraging || /nether|end/.test(bot.game.dimension) || Date.now() - (S.foraged ?? 0) < 120000) return
      S.foraging = true
      try { await stockUp() } finally { S.foraging = false; S.foraged = Date.now() }
      return
    }
    const foes = hostiles(bot, 32)
    if (!foes.length) return // no need to hide
    if (foes.some((e) => e.type === 'player')) return // he digs us out
    if (S.recoverFailed && Date.now() - S.recoverFailed < 30000) return
    const up = exposed(bot)
    if (!up && cobbleCount(bot) < 9) return
    S.recovering = true
    log('survival', `hurt (${bot.health.toFixed(0)} HP): hiding to heal`)
    const healed = () => (bot.health >= 18 || !canHeal(bot)) && (!(up && isNight(bot)) || !!S.fetching)
    const opts = { force: true, until: healed }
    try {
      try { await (up ? burrow : shelter)(S, opts) } catch (err) {
        if (err instanceof Abort || !up || buildBlocks(bot) < 11) throw err
        log('survival', `${err.message}; building a box instead`) // rock, water or a bridge under us
        await shelter(S, opts)
      }
    } catch (err) {
      if (err instanceof Abort) throw err
      S.recoverFailed = Date.now()
      log('survival', `could not hide: ${err.message}`)
    } finally { S.recovering = false }
  }
  S.recover = recover

  // Before going under ground for long: hungry, we do not heal down there.
  // `want` asks for that much meat in any case, for a long trip.
  async function stockUp(want = 0) {
    const low = () => foodCount(bot) < want || bot.food < 18 && !foodCount(bot)
    if (S.stocking || !low()) return
    S.stocking = true
    try {
      if (!foodCount(bot)) await larder(S).catch((err) => { if (err instanceof Abort) throw err; log('survival', `larder: ${err.message}`) })
      if (low()) await findMeat(low)
    } finally { S.stocking = false }
  }
  async function findMeat(low) {
    log('survival', `hungry (food ${bot.food}, ${bot.health.toFixed(0)} HP): looking for food first`)
    const end = Date.now() + 240000
    while (Date.now() < end && (low() || foodCount(bot) < 3)) {
      try {
        // Not out of the wall to those who wait before it.
        if (bot.health < 12 && hostiles(bot, 10).some((e) => e.name !== 'creeper')) { await waitCombat(S); await sleep(300); continue }
        await nightGuard()
        // Rotten flesh will do now, and the zombies bring it to us.
        if (bot.food <= 8 && Object.values(bot.entities).some((e) => e.name === 'item' && e.position.distanceTo(bot.entity.position) < 16 && e.getDroppedItem?.()?.name === 'rotten_flesh')) await collectDrops(S, bot.entity.position.clone(), 16, 5000)
        if (!(await hunt(S, undefined, 64))) await seekGame(S)
      } catch (err) { if (err instanceof Abort) throw err; log('survival', `food: ${err.message}`); await sleep(500) }
    }
  }

  S.stockUp = stockUp

  async function foodGuard() {
    if (bot.food > 12 || foodCount(bot) > 0 || S.stocking || S.fetching || S.guarding) return
    try { if (await hunt(S, undefined, 24)) return } catch (err) { if (err instanceof Abort) throw err }
    // From the deepest mine it takes five minutes to the next cow. One who went
    // when the last heart was gone starved on the way.
    if (!inNether(bot)) await stockUp(3)
    // Nothing to hunt here. With ten left we get to the portal; one dug on for scrap
    // until it was down to nothing, and was dead 80 seconds after that.
    else if (S.homeWhenHungry && bot.food <= 10) throw new Error('nothing left to eat on this side')
  }
  S.foodGuard = foodGuard

  // Before the last pickaxe breaks in a mine: up again, as long as it lasts, and
  // to the trees. One bot stood at y=-19 for an hour with 128 diamonds in the
  // bag and a single plank.
  async function woodGuard() {
    if (inNether(bot) || exposed(bot) || S.fetching || S.woodTrip) return
    const uses = bot.inventory.items().filter((i) => i.name.endsWith('_pickaxe')).reduce((n, i) => n + (i.maxDurability ?? 0) - (i.durabilityUsed ?? 0), 0)
    const up = 70 - bot.entity.position.y
    if (uses > 40 + 3 * Math.max(0, up) || plankEquiv(bot) >= 12 || has(bot, 'crafting_table') && (count(bot, 'stick') >= 2 || plankEquiv(bot) >= 4)) return
    if (!uses) return // too late: whoever needs one goes up by hand
    if (S.nightShift) throw new Error(`${uses} uses left in our pickaxe and no wood for another: that is for the way up`)
    log('survival', `${uses} uses left in our pickaxe and no wood for another: up to the trees`)
    S.woodTrip = true
    try { if (await climb(S)) await gatherWood(S, 8) } finally { S.woodTrip = false }
  }
  S.woodGuard = woodGuard

  // Run a phase; on failure, try to fix the cause or move, then retry.
  async function attempt(name, fn, tries = 4) {
    let lastErr
    for (let i = 0; i < tries; i++) {
      check(S)
      try {
        await foodGuard()
        await fn()
        return
      } catch (err) {
        if (err instanceof Abort) throw err
        lastErr = err
        log('survival', `${name} failed (try ${i + 1}): ${err.message}`)
        bot.pathfinder.setGoal(null)
        const m = String(err.message)
        try {
          if (/nether/.test(bot.game.dimension)) await netherWood(S)
          else if (/need \d+ \w+_(planks|log)|need \d+ stick|crafting_table/.test(m)) await gatherWood(S, 3)
          else if (/need a pickaxe/.test(m) && !bestTool(bot, 'pickaxe')) {
            // no pickaxe left: without wood, walk back up our trail and chop some
            if (plankEquiv(bot) < 5) {
              if (!exposed(bot) && S.trail?.length) await goBack(S, () => exposed(bot)).catch((e) => { if (e instanceof Abort) throw e })
              await gatherWood(S, 3)
            }
            await ensurePickaxe(S, 0)
          } else if (/need \d+ (cobblestone|cobbled_deepslate|blackstone)|need a pickaxe/.test(m)) await mine(S, 'stone', 8)
          else if (/stuck|goto failed|path|cannot clear|liquid|no luck|failures|no way to dig|no solid rock/.test(m)) {
            S.stairDir = null
            S.stripDir = null
            if (exposed(bot)) await explore(S, 24)
            else await relocate(S, 24)
          }
        } catch (e2) { if (e2 instanceof Abort) throw e2; log('survival', `recovery failed: ${e2.message}`) }
        await sleep(300)
      }
    }
    throw new Error(`${name}: ${lastErr?.message}`)
  }

  const IRON_COST = {
    iron_pickaxe: 3, iron_sword: 2, iron_axe: 3, iron_shovel: 1,
    iron_helmet: 5, iron_chestplate: 8, iron_leggings: 7, iron_boots: 4, bucket: 3, shield: 1,
  }

  async function progress(goal) {
    const t0 = Date.now()
    const age0 = Number(bot.time.age)
    const marks = {}
    const mark = (k) => { marks[k] = Math.round((Date.now() - t0) / 1000); log('survival', `progress: ${k} at ${marks[k]} s`) }
    const ironLeft = () => Object.entries(IRON_COST).filter(([k]) => !has(bot, k)).reduce((s, [, v]) => s + v, 0)

    // Wood for: table, wooden pick, ~16 sticks, shield, a spare table, some fuel.
    await attempt('wood', () => (bestTool(bot, 'pickaxe') && tierOf(bestTool(bot, 'pickaxe').name) >= 1 && plankEquiv(bot) >= 20) ? null : ensureWood(52), 8)
    mark('wood')
    await attempt('wooden_pickaxe', () => (bestTool(bot, 'pickaxe') ? null : ensureItem(S, 'wooden_pickaxe', 1)))
    mark('wooden_pickaxe')
    await attempt('stone_tools', async () => {
      const missing = Object.keys(TOOL_KINDS).filter((k) => !has(bot, `stone_${k}`) && !has(bot, `iron_${k}`))
      const need = missing.reduce((s, k) => s + TOOL_KINDS[k], 0) + 8 + 3 // + furnace + spare pickaxe
      // stone pickaxe first: it mines the rest twice as fast
      if (!has(bot, 'stone_pickaxe') && !has(bot, 'iron_pickaxe')) {
        if (cobbleCount(bot) < 3) await mine(S, 'stone', 3 - cobbleCount(bot))
        await ensureItem(S, 'stone_pickaxe', 1)
      }
      if (cobbleCount(bot) < need - 3) await mine(S, 'stone', need - 3 - cobbleCount(bot))
      for (const k of ['pickaxe', 'sword', 'axe', 'shovel']) if (!has(bot, `iron_${k}`)) await ensureItem(S, `stone_${k}`, 1)
      await ensureItem(S, 'stick', 6)
      await pickUpPlaced(S, 'crafting_table')
      if (!has(bot, 'crafting_table')) await ensureItem(S, 'crafting_table', 1)
    })
    mark('stone_tools')
    // Iron: everything at once, then smelt in parallel furnaces.
    // Once a first batch is in, it smelts in furnaces left behind while we
    // keep mining (only with coal, so the wood stays for sticks and shield).
    if (ironLeft() > count(bot, 'iron_ingot') + count(bot, 'raw_iron')) await stockUp()
    S.ironJob = null
    const inFurnace = () => S.ironJob?.n ?? 0
    const ironSide = async () => {
      await coalSide()
      const raw = count(bot, 'raw_iron')
      if (S.ironJob || raw < 14 || count(bot, 'coal') * 8 < raw || cobbleCount(bot) < 24) return
      try {
        S.ironJob = await smeltStart(S, 'raw_iron', raw, { fuel: 'coal', maxFurnaces: 3 })
        mark('first_smelt_loaded')
      } catch (err) { if (err instanceof Abort) throw err; log('survival', `early smelt skipped: ${err.message}`) }
    }
    await attempt('iron', async () => {
      const need = ironLeft() - count(bot, 'iron_ingot') - inFurnace()
      if (need > 0 && count(bot, 'raw_iron') < need) await mine(S, 'iron', need - count(bot, 'raw_iron'), { side: ironSide, credit: inFurnace, maxMs: 12 * 60000 })
    }, 6)
    mark('iron_mined')
    await attempt('smelt', async () => {
      if (S.ironJob) { await smeltFinish(S, S.ironJob); S.ironJob = null }
      const raw = count(bot, 'raw_iron')
      if (raw) {
        await ensureFuel(raw)
        await smelt(S, 'raw_iron', raw)
      }
      await pickUpPlaced(S, 'furnace')
    })
    mark('smelted')
    await attempt('iron_gear', async () => {
      if (ironLeft() > count(bot, 'iron_ingot')) await ensureIngots(ironLeft())
      await ensureWood(10)
      for (const k of Object.keys(IRON_COST)) await ensureItem(S, k, 1)
      await pickUpPlaced(S, 'crafting_table')
      await wearArmor()
    }, 5)
    mark('iron_gear')
    if (goal === 'diamond_gear') {
      await attempt('diamond_tools', () => getTools('diamond'), 3)
      await attempt('diamond_armor', () => getArmor('diamond'), 3)
      mark('diamond_gear')
    }
    const done = Object.keys(IRON_COST).every((k) => has(bot, k))
    return { done, ms: Date.now() - t0, gameTicks: Number(bot.time.age) - age0, marks, missing: Object.keys(IRON_COST).filter((k) => !has(bot, k)) }
  }
}
