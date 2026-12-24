// Ore knowledge (Java 1.21, from the Minecraft Wiki ore pages), torches,
// tool upkeep, the way back, and crop harvesting.

import { check, Abort, count, has, findItem, bestTool, tierOf, ensureItem, placeNear, goto, collectDrops, pickUpPlaced, goals, Vec3 } from './core.js'

// bestY: where the wiki says the ore is most common. tier: pickaxe needed
// (0 wood, 1 stone, 2 iron, 3 diamond). buried: air exposure removes much of
// it (diamond 50-100%, lapis batch 2, gold 50%, ancient debris never exposed),
// so caves show little of it and strip mining at bestY is the way.
//  diamond: Y 16..-63, most at -58/-59                    (wiki: Diamond Ore)
//  iron:    -24..56 peak 16; -64..72 even; 80..384 peak 232 (wiki: Iron Ore)
//  gold:    -64..32 peak -16; -64..-48 even; badlands 32..256 (wiki: Gold Ore)
//  redstone:-64..15 even; -63..-32 more common lower        (wiki: Redstone Ore)
//  lapis:   -32..32 peak 0; -64..64 even, never exposed     (wiki: Lapis Lazuli Ore)
//  coal:    0..192 peak 96; 136..320 even                   (wiki: Coal Ore)
//  ancient debris (Nether): 8..24 peak 16; 8..119 even       (wiki: Ancient Debris)
export const ORE_INFO = {
  diamond: { blocks: ['diamond_ore', 'deepslate_diamond_ore'], drop: 'diamond', bestY: -58, tier: 2, buried: true },
  iron: { blocks: ['iron_ore', 'deepslate_iron_ore'], drop: 'raw_iron', bestY: 16, tier: 1 },
  gold: { blocks: ['gold_ore', 'deepslate_gold_ore'], drop: 'raw_gold', bestY: -16, tier: 2, buried: true },
  redstone: { blocks: ['redstone_ore', 'deepslate_redstone_ore'], drop: 'redstone', bestY: -58, tier: 2 },
  lapis: { blocks: ['lapis_ore', 'deepslate_lapis_ore'], drop: 'lapis_lazuli', bestY: 0, tier: 1, buried: true },
  coal: { blocks: ['coal_ore', 'deepslate_coal_ore'], drop: 'coal', bestY: 96, tier: 0 },
  ancient_debris: { blocks: ['ancient_debris'], drop: 'ancient_debris', bestY: 16, tier: 3, buried: true, nether: true },
}
export const ORE_ALIASES = {
  diamonds: 'diamond', diamond_ore: 'diamond', deepslate_diamond_ore: 'diamond',
  iron_ore: 'iron', raw_iron: 'iron', iron_ingot: 'iron', gold_ore: 'gold', raw_gold: 'gold', gold_ingot: 'gold',
  redstone_ore: 'redstone', lapis_ore: 'lapis', lapis_lazuli: 'lapis', coal_ore: 'coal', debris: 'ancient_debris', netherite: 'ancient_debris',
}

// Keep the pickaxe from breaking mid-tunnel: craft a fresh one of the same
// tier when the best one is nearly worn out (we cannot repair without an anvil).
export async function toolUpkeep(S, minLeft = 12) {
  const bot = S.bot
  if (S.upkeepAt && Date.now() - S.upkeepAt < 30000) return
  S.upkeepAt = Date.now()
  // keep a stone pickaxe for plain stone (equipFor prefers it) while we can
  const nether = /nether/.test(bot.game.dimension) // wood is short there
  if (!(nether && bestTool(bot, 'pickaxe')) && !has(bot, 'stone_pickaxe') && has(bot, 'stick') && (count(bot, 'cobblestone') >= 3 || count(bot, 'cobbled_deepslate') >= 3) && (has(bot, 'crafting_table') || bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 6 }))) {
    try { await ensureItem(S, 'stone_pickaxe', 1); await pickUpPlaced(S, 'crafting_table'); S.log('survival', 'stone pickaxe worn out: crafted a new one') } catch (err) { if (err instanceof Abort) throw err }
  }
  const p = bestTool(bot, 'pickaxe')
  if (!p || !p.maxDurability) return
  const left = p.maxDurability - (p.durabilityUsed ?? 0)
  if (left > minLeft || nether) return // there one is worn out before the next is made
  const prefix = p.name.replace('_pickaxe', '')
  // a spare of the same tier already in the bag?
  const spares = bot.inventory.items().filter((i) => i.name === p.name && i.slot !== p.slot)
  if (spares.some((s) => s.maxDurability - (s.durabilityUsed ?? 0) > minLeft)) return
  try {
    await ensureItem(S, p.name, count(bot, p.name) + 1)
    await pickUpPlaced(S, 'crafting_table')
    S.log('survival', `pickaxe nearly worn out (${left} left): crafted a fresh ${p.name}`)
  } catch (err) {
    if (err instanceof Abort) throw err
    if (tierOf(p.name) > 1) { try { await ensureItem(S, 'stone_pickaxe', 1) } catch {} }
    S.log('survival', `pickaxe nearly worn out (${left} left), no materials for a new ${prefix} one: ${err.message}`)
  }
}

// Light the tunnel: a torch every ~10 blocks travelled underground.
export async function maybeTorch(S, every = 10) {
  const bot = S.bot
  if (!S.lightTunnels) return // only mine_for lights its tunnels: torches cost coal
  const here = bot.entity.position
  if (S.lastTorch && S.lastTorch.distanceTo(here) < every) return
  if (!has(bot, 'torch')) {
    if (!(count(bot, 'coal') + count(bot, 'charcoal'))) return
    try { await ensureItem(S, 'torch', 4) } catch (err) { if (err instanceof Abort) throw err; return }
  }
  try {
    await placeNear(S, 'torch')
    S.lastTorch = here.clone()
  } catch (err) { if (err instanceof Abort) throw err; S.lastTorch = here.clone() }
}

// Breadcrumbs so the bot can always walk back out the way it came.
export function trail(S) {
  const p = S.bot.entity.position.floored()
  S.trail ??= []
  const last = S.trail[S.trail.length - 1]
  if (!last || last.distanceTo(p) >= 6) S.trail.push(p)
  if (S.trail.length > 400) S.trail.splice(1, 1) // keep the start
}

// `until`: stop early, for example at the first place under open sky.
export async function goBack(S, until = null) {
  const t = S.trail ?? []
  if (!t.length) throw new Error('no way back recorded')
  // walk the breadcrumbs backwards; the pathfinder fills gaps
  for (let i = t.length - 1; i >= 0; i -= 4) {
    check(S)
    if (until?.()) return { at: S.bot.entity.position.floored(), home: t[0] }
    const p = t[i]
    try { await goto(S, new goals.GoalNear(p.x, p.y, p.z, 2), { timeout: 30000, tries: 1, wet: true }) } catch (err) { if (err instanceof Abort) throw err }
  }
  const home = t[0]
  if (until?.()) return { at: S.bot.entity.position.floored(), home }
  await goto(S, new goals.GoalNear(home.x, home.y, home.z, 2), { timeout: 60000, wet: true })
  return { at: S.bot.entity.position.floored(), home }
}

// Harvest fully grown crops nearby and replant them.
const CROPS = { wheat: [7, 'wheat_seeds'], carrots: [7, 'carrot'], potatoes: [7, 'potato'], beetroots: [3, 'beetroot_seeds'] }
export async function harvestCrops(S, max = 32) {
  const bot = S.bot
  const ids = Object.keys(CROPS).map((n) => bot.registry.blocksByName[n]?.id).filter((x) => x !== undefined)
  const ripe = bot.findBlocks({
    matching: (b) => ids.includes(b.type) && (b.getProperties?.().age ?? 0) >= CROPS[b.name][0],
    maxDistance: 32, count: max,
  })
  let n = 0
  for (const p of ripe) {
    check(S)
    const b = bot.blockAt(p)
    if (!b || !CROPS[b.name]) continue
    try {
      await goto(S, new goals.GoalNear(p.x, p.y, p.z, 2), { timeout: 20000, tries: 1, dig: false })
      await bot.dig(bot.blockAt(p), true)
      n++
      const seed = findItem(bot, CROPS[b.name][1])
      const soil = bot.blockAt(p.offset(0, -1, 0))
      if (seed && soil?.name === 'farmland') {
        await bot.equip(seed, 'hand')
        await bot.placeBlock(soil, new Vec3(0, 1, 0)).catch(() => {})
      }
    } catch (err) { if (err instanceof Abort) throw err }
  }
  if (n) await collectDrops(S, bot.entity.position, 8, 4000)
  return n
}
