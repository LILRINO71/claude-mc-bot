// Survival building blocks: safe movement, digging, item pickup, placing,
// crafting, smelting. Every function takes a context `S` = { bot, log, task }
// and throws Abort when S.task.aborted is set, so a stopped task ends fast.
//
// Workarounds for mineflayer 4.39.1 on 1.21.11:
//  - crafting more than once per bot.craft() call, or two inventory (2x2)
//    crafts in a row, desyncs the window and loses items. We craft one at a
//    time and force a window resync after each one.
//  - pathfinder's getMoveDown digs straight down; our Movements forbid it.

import pathfinderPkg from 'mineflayer-pathfinder'
import { Vec3 } from 'vec3'
import { enchantsOf } from '../enchants.js'
import { fightBack } from '../mobility/track.js'
import { wholeBlocks } from './path.js'
import { isHostile, golemAfterUs } from '../../reflex/combat.js'
import { armourPoints } from '../../reflex/wall.js'
import { USABLE } from '../build/place.js'
const { Movements, goals } = pathfinderPkg
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class Abort extends Error {
  constructor() { super('aborted') }
}

// The bag is not what the plan was made for: we died, or somebody gave us
// something. The task ends its step and starts over from what it holds now.
export class Restart extends Abort {
  constructor(why) { super(); this.why = why }
}

export function check(S) {
  if (S.task?.aborted) throw new Abort()
  if (S.restart === 'died' || S.restart && Date.now() > (S.cookingUntil ?? 0)) throw new Restart(S.restart)
}

// ---------- inventory ----------

export function count(bot, pred) {
  const f = typeof pred === 'string' ? (n) => n === pred : pred
  let n = 0
  for (const it of bot.inventory.items()) if (f(it.name)) n += it.count
  // armour and off-hand slots are not in items()
  for (const s of [5, 6, 7, 8, 45]) {
    const it = bot.inventory.slots[s]
    if (it && f(it.name)) n += it.count
  }
  return n
}
export const has = (bot, name, n = 1) => count(bot, name) >= n
export const findItem = (bot, pred) => {
  const f = typeof pred === 'string' ? (n) => n === pred : pred
  return bot.inventory.items().find((i) => f(i.name))
}
export const isLog = (n) => /_(log|wood|hyphae)$|^(stripped_)?(crimson|warped)_stem$/.test(n) // not a melon stem
// The library knows planks from plain logs only; the game saws stripped ones and wood
// too. One stood in a mine without a pickaxe, six stripped logs in the bag.
export function woodRecipes(registry) {
  for (const [name, { id }] of Object.entries(registry.itemsByName)) {
    if (!isPlanks(name) || registry.recipes[id]?.length !== 1) continue
    const [r] = registry.recipes[id]
    const log = registry.items[r.ingredients?.[0]]?.name
    if (!log || !isLog(log)) continue
    const bark = log.replace(/_log$/, '_wood').replace(/_stem$/, '_hyphae')
    for (const n of [bark, `stripped_${log}`, `stripped_${bark}`]) if (registry.itemsByName[n]) registry.recipes[id].push({ ...r, ingredients: [registry.itemsByName[n].id] })
  }
}
export const isPlanks = (n) => n.endsWith('_planks')
export const plankEquiv = (bot) => count(bot, isLog) * 4 + count(bot, isPlanks)
// Planks of each kind that we have or can saw: two kinds do not mix in a recipe.
export function planksByKind(bot) {
  const wood = {}
  for (const i of bot.inventory.items().filter((k) => isLog(k.name) || isPlanks(k.name))) {
    const kind = i.name.replace(/^stripped_|_(log|wood|stem|hyphae|planks)$/g, '')
    wood[kind] = (wood[kind] ?? 0) + i.count * (isLog(i.name) ? 4 : 1)
  }
  return Object.values(wood).sort((a, b) => b - a)
}
export const COBBLE = ['cobblestone', 'cobbled_deepslate', 'blackstone']
export const cobbleCount = (bot) => count(bot, (n) => COBBLE.includes(n))
// What there is for crafting: ensureItem takes a block apart by itself.
export const ironCount = (bot) => count(bot, 'iron_ingot') + count(bot, 'iron_block') * 9
const TIERS = ['wooden', 'stone', 'iron', 'diamond', 'netherite']
// Copper mines what stone mines, gold what wood mines.
const LIKE = { copper: 'stone', golden: 'wooden' }
export const tierOf = (name) => { const t = name.split('_')[0]; return TIERS.indexOf(LIKE[t] ?? t) }

export function bestTool(bot, kind) {
  let best = null
  for (const it of bot.inventory.items()) {
    if (!it.name.endsWith('_' + kind)) continue
    if (!best || tierOf(it.name) > tierOf(best.name)) best = it
  }
  return best
}

const JUNK = { granite: 0, diorite: 0, andesite: 0, tuff: 0, calcite: 0, gravel: 0, flint: 1, dirt: 32, grass_block: 32, podzol: 0, snowball: 0, cobblestone: 96, cobbled_deepslate: 64, rotten_flesh: 0, wheat_seeds: 0, sand: 16, netherrack: 16, basalt: 0, smooth_basalt: 0, soul_sand: 0, soul_soil: 0, magma_cream: 0, blackstone: 32, quartz: 0, gold_nugget: 0, redstone: 0, lapis_lazuli: 0, raw_copper: 0, cobweb: 0, string: 8, bone: 0, arrow: 64, spectral_arrow: 0, bone_block: 0, polished_blackstone_bricks: 0, cracked_polished_blackstone_bricks: 0, polished_basalt: 0, snout_armor_trim_smithing_template: 0, amethyst_block: 0, spider_eye: 0, pointed_dripstone: 0, dripstone_block: 0, moss_block: 0, clay_ball: 0, amethyst_shard: 0, glow_berries: 8, sweet_berries: 8 }

// Toss junk so the inventory never fills up while mining. bot.wanted(name) says
// what the task is after: that is never junk.
const LITTER = /_(sapling|button|wool|carpet|dye|seeds|tulip|banner_pattern)$|^(leaf_litter|leather|feather|ink_sac|rail|poppy|dandelion|wheat|egg|brown_egg|blue_egg|bone_meal|short_grass|fern|vine|glow_lichen|minecart|book|name_tag|slime_ball|gunpowder|sugar_cane|bamboo|kelp|cactus|wooden_(sword|axe|shovel|hoe|pickaxe)|leather_.*)$/
const PLENTY = { stick: 256, redstone: 64, lapis_lazuli: 64, raw_copper: 0, coal: 64, diamond: 128, quartz: 64, stone: 64, deepslate: 64 }
// Without a bed wool is one in the making. It comes one at a time, and on the search
// for books each lot was thrown out before the third: no bed for forty minutes, with
// a dozen sheep killed on the way.
const forBed = (bot, name) => name.endsWith('_wool') && !bot.inventory.items().some((i) => i.name.endsWith('_bed'))
export async function dropJunk(bot, minFree = 5) {
  if (bot.inventory.emptySlotCount() >= minFree) return
  const better = bot.inventory.items().some((i) => /^(stone|copper|iron|diamond|netherite)_pickaxe$/.test(i.name))
  for (const it of bot.inventory.items()) {
    if (!LITTER.test(it.name) || it.name === 'wooden_pickaxe' && !better || bot.wanted?.(it.name)) continue
    if (forBed(bot, it.name)) continue
    try { await bot.tossStack(it) } catch {}
  }
  // a second helmet or sword is dead weight; a second pickaxe is not
  // Of two the same the better enchanted one stays, on us when it is armor.
  const magic = (i) => enchantsOf(bot, i).reduce((n, e) => n + e.level, 0)
  for (const [k, part] of ['head', 'torso', 'legs', 'feet'].entries()) {
    const worn = bot.inventory.slots[5 + k]
    const best = worn && bot.inventory.items().filter((i) => i.name === worn.name && magic(i) > magic(worn)).sort((a, b) => magic(b) - magic(a))[0]
    if (best) try { await bot.equip(best, part) } catch {}
  }
  const seen = new Set(bot.inventory.slots.slice(5, 9).filter(Boolean).map((i) => i.name)) // worn
  for (const it of bot.inventory.items().sort((a, b) => magic(b) - magic(a))) {
    if (it.stackSize !== 1 || /_pickaxe$|bucket|potion|totem|enchanted_book|_bed$/.test(it.name) || bot.wanted?.(it.name)) continue
    if (seen.has(it.name)) { try { await bot.tossStack(it) } catch {} }
    seen.add(it.name)
  }
  // So is an iron helmet under a diamond one, or a stone sword beside an iron one.
  // Gold stays: piglins like it. So do pickaxes: the cheap one digs plain rock.
  const KIND = /_(helmet|chestplate|leggings|boots|sword|axe|shovel|hoe)$/
  const all = () => [...bot.inventory.items(), ...bot.inventory.slots.slice(5, 9)].filter(Boolean)
  for (const it of bot.inventory.items()) {
    const kind = KIND.exec(it.name)?.[0]
    if (!kind || it.name.startsWith('golden_') || magic(it) || bot.wanted?.(it.name)) continue
    if (all().some((o) => KIND.exec(o.name)?.[0] === kind && tierOf(o.name) > tierOf(it.name))) try { await bot.tossStack(it) } catch {}
  }
  for (const [name, keep] of Object.entries(JUNK)) {
    const total = count(bot, name)
    if (total <= keep || bot.wanted?.(name)) continue
    let extra = total - keep
    for (const it of bot.inventory.items().filter((i) => i.name === name)) {
      if (extra <= 0) break
      const n = Math.min(extra, it.count)
      try { await bot.toss(it.type, null, n) } catch {}
      extra -= n
    }
    if (bot.inventory.emptySlotCount() >= minFree + 3) return
  }
  // Good things as well, once there are more of them than we ever use. With 36
  // full slots one bot dug obsidian that it could not pick up.
  for (const [name, keep] of Object.entries(PLENTY)) {
    if (bot.inventory.emptySlotCount() >= minFree) return
    if (bot.wanted?.(name)) continue // being made right now: each lot of sticks went out as it came in
    for (let extra = count(bot, name) - keep; extra > 0;) {
      const it = bot.inventory.items().filter((i) => i.name === name).sort((a, b) => a.count - b.count)[0]
      const n = Math.min(extra, it.count)
      try { await bot.toss(it.type, null, n) } catch { break }
      extra -= n
    }
  }
  // A long trip with a fixed shopping list keeps what is on it, nothing else.
  if (!bot.bagKeeps) return
  for (const it of bot.inventory.items()) {
    if (bot.inventory.emptySlotCount() >= minFree + 3) return
    if (bot.bagKeeps.test(it.name) || forBed(bot, it.name) || PRECIOUS.test(it.name) || bot.registry.foodsByName[it.name] || bot.wanted?.(it.name)) continue
    try { await bot.tossStack(it) } catch {}
  }
}

// Of a full bag of useful things a player throws away the least useful stack:
// a second one of stones first, the last stones never, we wall ourselves in
// with them. Then what we neither fight, dig, build nor eat with.
const STONES = /^(cobblestone|cobbled_deepslate|blackstone|netherrack)$/
const USEFUL = /_(pickaxe|axe|sword|shovel|hoe|helmet|chestplate|leggings|boots|bed|log|stem|planks|table|template|book|box|head|skull)$|bucket|shield|bow$|arrow|trident|mace|wind_charge|totem|potion|pearl|ender_|elytra|firework|netherite|debris|diamond|emerald|gold|iron|coal|torch|stick|obsidian|flint_and_steel|blaze|furnace|chest|anvil|beacon|clock|compass|hopper|saddle/
const CHEAP = [/^(flint|raw_copper)$/, /^(wooden|stone)_/, /_(log|stem|planks)$/, /^iron_(nugget|ingot|block)$/, /^coal(_block)?$/, /_wool$/, /^raw_/]
function cheapest(bot) {
  const best = bestTool(bot, 'pickaxe')
  const items = bot.inventory.items().filter((i) => i !== best && !bot.wanted?.(i.name)).sort((a, b) => a.count - b.count)
  const stones = items.filter((i) => STONES.test(i.name))
  if (stones.length > 1) return stones[0]
  return items.find((i) => i.stackSize > 1 && !STONES.test(i.name) && !USEFUL.test(i.name) && !forBed(bot, i.name) && !bot.registry.foodsByName[i.name]) ??
    CHEAP.map((r) => items.find((i) => r.test(i.name))).find(Boolean) ??
    // Everything left is good for something. Late in a long trip that is no reason
    // to stop: whatever is not part of the end goes, single things first.
    (bot.bagKeeps ? items.filter((i) => !PRECIOUS.test(i.name) && !(bot.registry.foodsByName[i.name] && items.filter((o) => bot.registry.foodsByName[o.name]).length < 2) && !(STONES.test(i.name) && stones.length < 2)).sort((a, b) => /pickaxe/.test(a.name) - /pickaxe/.test(b.name) || a.count - b.count)[0] : undefined)
}
const PRECIOUS = /netherite|debris|^gold_(ingot|block)$|^diamond(_block)?$|^diamond_(helmet|chestplate|leggings|boots|sword|pickaxe)$|golden_apple|flint_and_steel|shield|totem|crafting_table|^emerald|enchanted_book/

// One free slot at least, for what we came for. False when there is nothing we
// could do without. `at`: what we want to pick up there, the rest is thrown the
// other way. Not while a window is open: tossing closes it.
export async function makeRoom(bot, minFree, at = null) {
  await dropJunk(bot, minFree)
  if (bot.inventory.emptySlotCount()) return true
  const it = cheapest(bot)
  if (!it) return false
  if (at) {
    const p = bot.entity.position
    await bot.look(Math.atan2(at.x + 0.5 - p.x, at.z + 0.5 - p.z), 0, true)
    await sleep(100) // the server throws where it last saw us look
  }
  try { await bot.tossStack(it) } catch {}
  return bot.inventory.emptySlotCount() > 0
}

// ---------- movement ----------

// wet: may open blocks next to water. Only for getting out of a flooded cave,
// where the no-water rule would lock us in. Lava stays forbidden.
export function makeMovements(bot, { canDig = true, wet = false, place = true, square = false } = {}) {
  const reg = bot.registry
  const m = new Movements(bot)
  m.canDig = canDig
  m.allowParkour = false
  // Sprinting eats a food point every forty blocks, walking none. With nothing left
  // to eat and nobody after us we walk: one ran a full stomach empty after rabbits.
  const spare = () => bot.food > 14 || bot.inventory.items().some((i) => reg.foodsByName[i.name]) || hostiles(bot, 16).length > 0
  Object.defineProperty(m, 'allowSprinting', { get: () => !(bot.food <= 6) && spare() })
  m.allow1by1towers = true
  m.maxDropDown = 3
  // Into water it lets us drop from any height. From twelve blocks up we came down on the edge
  // beside it, twice out of three: as far as a miss costs no more than a scratch.
  const drop = m.getMoveDropDown.bind(m)
  m.getMoveDropDown = (node, dir, neighbors) => {
    const n = neighbors.length
    drop(node, dir, neighbors)
    if (neighbors.length > n && node.y - neighbors[n].y > Math.max(3, Math.min(8, bot.health - 6))) neighbors.length = n
  }
  m.liquidCost = 4
  // Cheap digging keeps A* heading straight through stone instead of
  // exploring every cave and the surface first (much faster to plan).
  m.digCost = canDig ? 0.4 : 1
  m.scafoldingBlocks = (Array.isArray(place) ? place : ['dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack', 'andesite', 'diorite', 'granite', 'tuff'])
    .map((n) => reg.itemsByName[n]?.id).filter((x) => x !== undefined)
  if (!place) m.scafoldingBlocks = []
  if (square) m.getMoveDiagonal = () => {} // the follower can hang on a corner
  else {
    // A jump up over the corner needs room on both sides of it. One corner free was enough for
    // the search: under a tree the head stayed in the leaves of the other, and five walks in a
    // row ended where they began.
    const slant = m.getMoveDiagonal.bind(m)
    m.getMoveDiagonal = (node, dir, neighbors) => {
      if (m.getBlock(node, dir.x, 0, dir.z).physical && [1, 2].some((y) => m.getBlock(node, dir.x, y, 0).physical || m.getBlock(node, 0, y, dir.z).physical)) return
      slant(node, dir, neighbors)
    }
  }
  for (const n of ['crafting_table', 'furnace', 'chest', 'white_bed', 'red_bed']) if (reg.blocksByName[n]) m.blocksCantBreak.add(reg.blocksByName[n].id)
  for (const b of reg.blocksArray) if (b.name.endsWith('_bed')) m.blocksCantBreak.add(b.id)
  // Never dig the block under our feet (no straight-down mining). Dropping
  // into an existing hole is still allowed.
  const origDown = m.getMoveDown.bind(m)
  m.getMoveDown = (node, neighbors) => {
    if (m.getBlock(node, 0, -1, 0).physical) return
    origDown(node, neighbors)
  }
  // Do not break a block that touches lava anywhere (pathfinder only checks
  // the sides and the top for any liquid).
  const lavaId = reg.blocksByName.lava.id
  const waterId = reg.blocksByName.water.id
  if (wet) m.dontCreateFlow = false
  const origSafe = m.safeToBreak.bind(m)
  m.safeToBreak = (block) => {
    if (!origSafe(block)) return false
    for (const [dx, dy, dz] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
      const t = m.getBlock(block.position, dx, dy, dz).type
      if (t === lavaId || t === waterId && !wet) return false // never open a hole into lava or water
    }
    return true
  }
  // No diving: a path with our head under water is cancelled by the drowning
  // reflex, again and again. Swimming at the surface is fine.
  m.exclusionAreasStep.push((b) => (b.liquid && b.position && m.getBlock(b.position, 0, 1, 0).liquid ? (wet ? 6 : 100) : 0))
  // Nor on gravel or sand that hangs over lava.
  const loose = /^(gravel|sand|red_sand)$/
  m.exclusionAreasStep.push((b) => {
    if (!b.position || !loose.test(m.getBlock(b.position, 0, -1, 0).name ?? '')) return 0
    let d = -2
    while (d > -12 && loose.test(m.getBlock(b.position, 0, d, 0).name ?? '')) d--
    return m.getBlock(b.position, 0, d, 0).type === lavaId ? 100 : 0
  })
  // Never land or stand on pointed dripstone: a fall onto it does more than
  // twice the damage (6 blocks killed the bot in iron armour).
  const spike = reg.blocksByName.pointed_dripstone?.id
  // Magma burns, and the bubbles above it pull us under.
  const magma = reg.blocksByName.magma_block?.id
  const bubbles = reg.blocksByName.bubble_column?.id
  const bad = (n) => {
    const floor = m.getBlock(n, 0, -1, 0).type
    const feet = m.getBlock(n, 0, 0, 0).type
    return floor === spike || feet === spike || floor === magma || floor === bubbles || feet === bubbles
  }
  const origNext = m.getNeighbors.bind(m)
  m.getNeighbors = (node) => origNext(node).filter((n) => !bad(n))
  wholeBlocks(m)
  return m
}

export function useMoves(S, opts) {
  const key = opts?.flee ? 'movesFlee' : Array.isArray(opts?.place) ? 'movesSpare' : opts?.square ? 'movesSquare' : opts?.canDig === false ? 'movesNoDig' : opts?.wet ? 'movesWet' : opts?.place === false ? 'movesNoPlace' : 'moves'
  if (!S[key]) {
    const m = S[key] = makeMovements(S.bot, opts)
    const safe = m.safeToBreak
    // At a run the last block of a ledge comes too fast to stop at.
    if (opts?.flee) { m.allowParkour = false; m.maxDropDown = 2 }
    // S.keep: what we have built. Where nothing is loaded yet a block has no position, and asking
    // for one there ended the whole program as soon as there was a hall to keep.
    m.safeToBreak = (b) => !!b.position && !S.keep?.(b.position) && safe(b)
  }
  S.bot.pathfinder.setMovements(S[key])
  S.bot.pathfinder.thinkTimeout = 6000
}

// Standing so that `pos` is face-adjacent to our feet or head (or just above
// the head). Never below the feet: that would be digging straight down.
export class GoalAdjacent extends goals.Goal {
  constructor(pos) { super(); this.pos = pos.floored() }
  heuristic(node) {
    const dx = this.pos.x - node.x
    const dy = this.pos.y - node.y
    const dz = this.pos.z - node.z
    return Math.sqrt(dx * dx + dz * dz) + Math.abs(dy < 0 ? dy : Math.max(0, dy - 1))
  }
  isEnd(node) {
    const dx = Math.abs(this.pos.x - node.x)
    const dy = this.pos.y - node.y
    const dz = Math.abs(this.pos.z - node.z)
    if (dx + dz === 1) return dy === 0 || dy === 1
    if (dx + dz === 0) return dy === 2
    return false
  }
}

// Eye within `reach` of the block centre (for logs up in a tree).
export class GoalReach extends goals.Goal {
  constructor(pos, reach = 4.2) { super(); this.pos = pos.floored(); this.reach = reach }
  heuristic(node) {
    const d = this.dist(node)
    return Math.max(0, d - this.reach)
  }
  dist(node) {
    const dx = this.pos.x - node.x
    const dy = this.pos.y + 0.5 - (node.y + 1.62)
    const dz = this.pos.z - node.z
    return Math.sqrt(dx * dx + dy * dy + dz * dz)
  }
  isEnd(node) {
    if (node.x === this.pos.x && node.z === this.pos.z && (node.y === this.pos.y || node.y + 1 === this.pos.y)) return false
    return this.dist(node) <= this.reach
  }
}

// The combat reflex also picks mobs behind walls and then steers against the
// pathfinder for as long as they stay there (a creeper in the next cave cost
// 60 s). While a task runs, only let it defend against mobs that can get at
// us. A fusing creeper and ordered fights are not affected. Returns a stop
// function that puts the setting back.
export function watchMobs(S) {
  const bot = S.bot
  const c = bot.reflex?.combat
  if (!c?.defenseTarget || !c.canSee) return () => {}
  let was = c.autoDefend
  let set = was
  let seenAt = 0
  const iv = setInterval(() => {
    const t = c.defenseTarget()
    if (passBy(S)) seenAt = 0
    else if (t && (t.position.distanceTo(bot.entity.position) < 2.5 || c.canSee(t))) seenAt = Date.now()
    if (c.autoDefend !== set) was = c.autoDefend // somebody used the defend action
    set = c.autoDefend = was && Date.now() - seenAt < 1500
    if (!c.autoDefend && c.target && !c.explicit) dropTarget(c)
  }, 200)
  return () => { clearInterval(iv); c.autoDefend = was }
}

// S.hurry: on the way into a shelter. Standing still to fight archers and
// tridents with bare hands is how the bot died on a beach at night, so only a
// mob right in front of us counts then.
const passBy = (S) => !!S.hurry && !hostiles(S.bot, 3.5).some((e) => !RANGED.test(e.name))

const dropTarget = (c) => (c.dropTarget ? c.dropTarget() : c.stop())

// Let the combat reflex deal with a nearby attacker. A target it picked on its
// own that stays far away (unreachable creeper, mob behind a wall) is dropped
// after 2 s so it cannot stall the task.
export async function waitCombat(S, maxMs = 60000) {
  await waitHazard(S)
  const bot = S.bot
  if (bears(bot, 8).length) await flee(S)
  const c = bot.reflex?.combat
  // The reflex picks its target only while the hands are free, a few ticks later.
  const foes = async () => {
    if (c?.enabled && !c.target && !bot.handBusy && !passBy(S) && attacker(bot)) for (let i = 0; i < 12 && !c.target; i++) await sleep(50)
    return !!c?.target
  }
  if (!(await foes())) { await S.recover?.(); return }
  if (passBy(S)) { dropTarget(c); return }
  const end = Date.now() + maxMs
  S.bot.pathfinder.setGoal(null)
  // A player who attacks us does not go away when we wait: go after him.
  if (c.target.type === 'player' && !c.explicit && !c.outmatched(c.target, 20)) {
    const stopped = () => { try { check(S); return false } catch { return true } }
    await fightBack(bot, { get aborted() { return stopped() } }, c.target.username, S.log)
    check(S)
    await S.recover?.()
    return
  }
  let farSince = null
  let foe = null // whom we fight, and when that last got us anywhere
  let near = 0
  let hurt = 0
  let gainAt = 0
  let hpThen = 0
  while (await foes() && Date.now() < end) {
    check(S)
    if (passBy(S)) break
    if (await wallUp(S)) break
    if (outmatched(bot) && !bot.reflex?.wall?.on) { await flee(S); break }
    const d = c.target.position.distanceTo(S.bot.entity.position)
    const him = c.target.type === 'player' // we run from one who is too strong: far is good then
    if (d > (him ? 24 : 10) && !c.explicit) {
      farSince ??= Date.now()
      if (Date.now() - farSince > 2000) { dropTarget(c); break }
    } else farSince = null
    // No hit and not a step nearer for five seconds: it is across a chasm or in
    // a pit, and waiting here only gets us shot.
    const hit = c.lastHurt?.get(c.target.id)
    if (c.target !== foe || d < 3.5 || d < near - 0.5 || hit !== hurt || c.bow?.drawn || bot.handBusy || bot.hazard) {
      near = c.target === foe ? Math.min(near, d) : d
      foe = c.target
      hurt = hit
      gainAt = Date.now()
      hpThen = bot.health
    } else if (!c.explicit && RANGED.test(foe.name) && bot.health < hpThen && Date.now() - gainAt > 1200 && await takeCover(S, foe)) {
      break
    } else if (!c.explicit && !him && Date.now() - gainAt > 5000) {
      S.log('survival', `cannot get at the ${foe.name}: going on`)
      c.ignored?.set(foe.id, Date.now() + 30000)
      break
    }
    await sleep(200)
  }
  if (c.target && !c.explicit) dropTarget(c)
  await S.recover?.()
  // Behind our own walls there is time to heal in full.
  const wall = bot.reflex?.wall
  if (wall?.on && bot.health < 17 && canHeal(bot)) {
    if (wall.open().length) await wall.close()
    for (const t0 = Date.now(); bot.health < 18 && canHeal(bot) && Date.now() - t0 < 45000 && !wall.busy && !c.target;) { check(S); await sleep(250) }
  }
  // Hurt and nothing near: heal before going on (food 18+ heals in seconds).
  const until = Date.now() + 20000
  let hp = bot.health // falling again: something does get at us
  while (bot.health < 9 && bot.health >= hp && bot.food >= 18 && !attacker(bot, 12) && Date.now() < until) { hp = bot.health; check(S); await sleep(250) }
}

// An archer shoots us and we do not get to it: a wall round us, and on with the
// work, through the rock. Standing at the edge of its chasm is how we died.
async function takeCover(S, foe) {
  const bot = S.bot
  const c = bot.reflex.combat
  const wall = bot.reflex.wall
  if (!wall || wall.on || wall.busy || Date.now() < (S.wallAfter ?? 0) || wall.survival.stones().reduce((n, i) => n + i.count, 0) <= wall.open().length + 2) return false
  wall.on = true
  try {
    const shut = await wall.close(foe)
    S.wallAfter = Date.now() + 3000
    if (!shut) return false
    wall.leaveArchers()
    dropTarget(c)
    for (const end = Date.now() + 20000; bot.health < 16 && canHeal(bot) && !wall.open().length && Date.now() < end;) { check(S); await sleep(250) }
    return true
  } finally { wall.on = false }
}

// Half dead with a mob on us: close the cell we stand in, heal in there and
// come out again. A group of zombies kills a player without armour in five hits,
// also one that runs. False when there are not enough stones for it.
async function wallUp(S) {
  const bot = S.bot
  const wall = bot.reflex?.wall
  if (!wall || wall.on || wall.busy || bot.reflex.combat.explicit || Date.now() < (S.wallAfter ?? 0)) return false
  const group = wall.group()
  // Also when we cannot heal: we hit them through a hole, and nobody outruns an enderman.
  if (!group && bot.health > 11) return false
  const foe = group ?? hostiles(bot, 7).find((e) => e.name !== 'creeper')
  // A player digs through our wall in a second, and hits us while we build it.
  if (foe?.type === 'player') return false
  if (!foe || wall.survival.stones().reduce((n, i) => n + i.count, 0) <= wall.open().length) return false
  wall.on = true
  try {
    if (!(await wall.close(foe))) { S.wallAfter = Date.now() + 3000; return false }
    dropTarget(bot.reflex.combat)
    await wall.fight()
    for (const end = Date.now() + 45000; bot.health < 18 && canHeal(bot) && !wall.open().length && Date.now() < end;) { check(S); await sleep(250) }
    return true
  } finally { wall.on = false }
}

// Health comes back only on a full stomach, or with something in the bag that
// the reflex eats: it leaves raw chicken and rotten flesh alone.
const EATEN = /^(cooked_\w+|(enchanted_)?golden_apple|golden_carrot|baked_potato|bread|pumpkin_pie|beetroot_soup|mushroom_stew|rabbit_stew|carrot|apple|melon_slice|sweet_berries|glow_berries|cookie|beef|porkchop|mutton|potato)$/
export const canHeal = (bot) => bot.food >= 18 || bot.inventory.items().some((i) => EATEN.test(i.name))

// The combat reflex never runs from zombies or skeletons. Without a weapon we
// lose to a skeleton or to two mobs at once (two skeletons killed the bot
// right after a night in the burrow).
function outmatched(bot) {
  const armed = bot.inventory.items().some((i) => /_(sword|axe)$/.test(i.name))
  const mobs = hostiles(bot, 16)
  if (!mobs.length) return false
  // The reflex does run from a creeper, but not from who comes with it: with bare
  // hands we went back and forth before one while a husk hit us from behind.
  // Only once it is out of reach: a flight starts too slowly for a lit one.
  const creeper = mobs.find((e) => e.name === 'creeper')
  if (creeper && (armed || mobs.length < 2 || creeper.position.distanceTo(bot.entity.position) < 5)) return false
  // One zombie loses to a sword, and it hits us in the back when we run.
  const pack = mobs.length > 1 || RANGED.test(mobs[0].name)
  if (bot.health <= 6) return !armed || pack
  // On hard a drowned takes 4.5 with its fist and 12 with a trident. Without
  // armor nobody waits for the second one.
  const bare = armourPoints(bot) < 10
  if (bare && mobs.some((e) => e.equipment?.[0]?.name === 'trident')) return true
  return pack && (!armed && bot.health <= 16 || bare && bot.health <= 10)
}

const RANGED = /skeleton|stray|bogged|parched|pillager|witch|blaze/

// Polar bears with a cub attack whoever comes near: 6 damage a hit and 30 HP.
// They are slower than a sprinting player, so keep away and run. The same goes
// for a creaking, which nothing can hurt, and a warden. Those two follow from
// further away: 32 blocks for a creaking.
// An iron golem that is after us belongs here too.
const BEARS = { polar_bear: 1, creaking: 2, warden: 2, iron_golem: 1 }
export const bears = (bot, range) => Object.values(bot.entities).filter((e) => BEARS[e.name] && e.isValid && (e.name !== 'iron_golem' || golemAfterUs(bot, e)) && e.position.distanceTo(bot.entity.position) <= range * BEARS[e.name])

// What a route should bend around: { x, y, z, r }.
let found = { at: 0 }
export function dangers(bot) {
  if (found.bot === bot && Date.now() - found.at < 250) return found.out // asked once per map column
  const out = bears(bot, 128).map((e) => ({ ...xyz(e), r: 16 * BEARS[e.name], bear: true }))
  for (const e of hostiles(bot, 128)) if (!BEARS[e.name]) out.push({ ...xyz(e), r: e.equipment?.[0]?.name === 'trident' ? 24 : RANGED.test(e.name) ? 16 : 9 }) // a trident does 8 damage from 10 blocks away
  found = { bot, at: Date.now(), out }
  return out
}
const xyz = (e) => ({ x: e.position.x, y: e.position.y, z: e.position.z })

export function hostiles(bot, range) {
  return Object.values(bot.entities).filter((e) => e !== bot.entity && e.isValid && (isHostile(e) || bot.reflex?.combat?.attackedBy(e)) && e.position.distanceTo(bot.entity.position) <= range)
}

export const archers = (bot, range) => hostiles(bot, range).filter((e) => RANGED.test(e.name))

async function flee(S) {
  const bot = S.bot
  const c = bot.reflex?.combat
  const was = c.enabled
  S.log('survival', bears(bot, 8).length ? `${bears(bot, 8)[0].name}: running` : `outmatched at ${bot.health.toFixed(0)} HP: running`)
  dropTarget(c)
  c.enabled = false
  const end = Date.now() + 20000
  // Pillagers and skeletons follow and shoot again as soon as they see us, and
  // running makes hungry. The second time within two minutes we only run until
  // we are out of their sight, and go under ground there.
  const again = Date.now() - (S.fledAt ?? 0) < 120000 && !S.hiding && !!S.hide
  S.fledAt = Date.now()
  let hide = false
  try {
    while (Date.now() < end && !S.task?.aborted) {
      const archers = hostiles(bot, 36).filter((e) => RANGED.test(e.name))
      if (again && archers.length && !bears(bot, 16).length && !hostiles(bot, 9).length && !archers.some((e) => c.canSee(e))) { hide = true; break }
      // Whoever shoots also sees further, and follows us as long as it does.
      const near = [...hostiles(bot, 36).filter((e) => RANGED.test(e.name) || e.position.distanceTo(bot.entity.position) < 20), ...bears(bot, 16)]
      if (!near.length) break
      useMoves(S, { canDig: false, flee: true })
      const run = new goals.GoalInvert(new goals.GoalCompositeAny(near.map((e) => new goals.GoalNear(e.position.x, e.position.y, e.position.z, RANGED.test(e.name) ? 38 : 18 * (BEARS[e.name] ?? 1) + 4))))
      bot.pathfinder.setGoal(run)
      bot.setControlState('sprint', true)
      // At least one sleep: with an archer near but out of sight neither loop waited, and the
      // whole program stood still for twenty seconds while he walked up and shot.
      for (let i = 0; i < 6 && !(i && again && archers.length && !archers.some((e) => c.canSee(e))); i++) await sleep(250)
    }
  } finally { bot.pathfinder.setGoal(null); c.enabled = was }
  check(S)
  if (!hide) return
  S.hiding = true
  try { await S.hide() } catch (err) {
    if (err instanceof Abort) throw err
    S.log('survival', `hiding: ${err.message}`)
  } finally { S.hiding = false; S.fledAt = 0 }
}

// The survival reflex sets bot.hazard (lava, fire, drowning, suffocation)
// while it handles a danger; long tasks pause until it is clear.
export async function waitHazard(S, maxMs = 20000) {
  const bot = S.bot
  if (!bot.hazard || bot.hazard === 'fall') return
  bot.pathfinder.setGoal(null)
  const end = Date.now() + maxMs
  while (bot.hazard && bot.hazard !== 'fall' && Date.now() < end) {
    check(S)
    await sleep(150)
  }
  await sleep(200)
}

const combatNear = (bot) => {
  const t = bot.reflex?.combat?.target
  return !!t && t.position.distanceTo(bot.entity.position) <= (t.type === 'player' ? 24 : 10)
}

// What the pathfinder did during one goto, for the DEBUG_PATH log.
function tracePath(bot) {
  const n = {}
  const from = bot.entity.position.clone()
  const add = (k) => { n[k] = (n[k] ?? 0) + 1 }
  const t = { status: null, add }
  const upd = (r) => { t.status = r.status;  add('think_' + r.status) }
  const rst = (r) => add('reset_' + r)
  bot.on('path_update', upd)
  bot.on('path_reset', rst)
  t.stop = () => { bot.removeListener('path_update', upd); bot.removeListener('path_reset', rst) }
  t.text = () => `moved ${from.distanceTo(bot.entity.position).toFixed(0)} from ${from.floored()} ${JSON.stringify(n)}`
  return t
}

// Down inside a composter or a cauldron the pathfinder sees open ground on all sides and walks
// against the rim: one stood in a village's composter for two minutes, and every villager was
// out of reach. Jump out, to a side where there is room and a floor.
const inPot = (bot) => /composter|cauldron|hopper/.test(bot.blockAt(bot.entity.position)?.name ?? '') && bot.entity.position.y % 1 !== 0
async function outOfPot(S) {
  const { bot } = S
  const at = bot.entity.position.floored()
  const open = (x, y, z) => bot.blockAt(at.offset(x, y, z))?.boundingBox === 'empty'
  const floor = (x, z) => { for (let y = 0; y > -5; y--) { const b = bot.blockAt(at.offset(x, y, z)); if (!b || b.name === 'lava') return false; if (b.boundingBox === 'block') return true } return false }
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if (!inPot(bot)) return
    if (!open(x, 1, z) || !open(x, 2, z) || !floor(x, z)) continue
    await bot.lookAt(at.offset(x + 0.5, 1.6, z + 0.5), true)
    bot.setControlState('jump', true)
    bot.setControlState('forward', true)
    try { for (let i = 0; i < 24 && (inPot(bot) || bot.entity.position.floored().equals(at.offset(0, 1, 0))); i++) { check(S); await sleep(50) } } finally { bot.setControlState('jump', false); bot.setControlState('forward', false) }
  }
}

// pathfinder.goto with a watchdog: aborts on task stop, pauses for combat,
// gives up after `timeout` ms. Returns true when the goal is reached.
export async function goto(S, goal, { timeout = 45000, tries = 2, dig = true, wet = false, place = true } = {}) {
  const bot = S.bot
  let lastErr = null
  let fights = 0
  let nudges = 0
  let soaked = 0
  let pots = 0
  let drop = 3
  const t00 = Date.now()
  const deadline = t00 + timeout * tries // interruptions never extend this
  for (let i = 0; i < tries; i++) {
    check(S)
    if (Date.now() > deadline) { lastErr = new Error('path timeout'); break }
    await waitCombat(S)
    if (inPot(bot)) await outOfPot(S)
    if (dig) await cutBamboo(S, i > 0)
    useMoves(S, { canDig: dig, wet: wet || bot.entity.isInWater, place })
    bot.pathfinder.movements.maxDropDown = drop
    if (goal.isEnd(bot.entity.position.offset(0, 0.2, 0).floored())) return true
    let why = null
    const t0 = Date.now()
    const stat = tracePath(bot)
    // Give up early: a search that has not found the goal and has not brought
    // us closer for 9 s is not going to. With a complete path, walking away
    // from the goal for a while is fine (a detour), standing still is not.
    let best = Infinity
    let bestAt = t0
    let at = bot.entity.position.clone()
    let movedAt = t0
    let workSince = t0
    const noProgress = () => {
      const now = Date.now()
      const p = bot.entity.position
      const h = goal.heuristic(p.floored())
      if (h < best - 0.5) { best = h; bestAt = now }
      const working = bot.pathfinder.isMining() || bot.pathfinder.isBuilding()
      if (!working) workSince = now
      if (at.distanceTo(p) > 0.3) { movedAt = now; at = p.clone() } else if (working && now - workSince < 12000) movedAt = now
      const still = now - movedAt
      // The path ran out short of the goal, or the follower is stuck on an
      // edge: plan again from here.
      if (still > 900 && !working && stat.status !== 'partial' && stat.status !== null) {
        stat.add('nudge')
        movedAt = now - 300
        if (++nudges > 8) return true
        if (nudges === 3 && dig && place) useMoves(S, { wet: wet || bot.entity.isInWater, square: true })
        bot.pathfinder.setGoal(goal)
      }
      return still > 10000 || stat.status !== 'success' && now - bestAt > 9000
    }
    const watch = setInterval(() => {
      if (S.task?.aborted) why = 'abort'
      else if (bot.hazard && bot.hazard !== 'fall') why = 'hazard'
      else if (combatNear(bot) && !passBy(S) || bears(bot, 7).length) why = 'combat'
      else if (bot.reflex?.combat?.target && !bot.reflex.combat.explicit) {
        // Too far to stop for. The reflex would pick it again at once and take
        // the keys each time: past an archer we crept instead of running.
        bot.reflex.combat.ignored?.set(bot.reflex.combat.target.id, Date.now() + 1500)
        dropTarget(bot.reflex.combat)
      }
      else if (Date.now() - t0 > timeout || Date.now() > deadline) why = 'timeout'
      else if (inPot(bot) && bot.entity.onGround && pots < 4) why = 'pot'
      else if (noProgress()) why = 'no progress'
      if (why) bot.pathfinder.setGoal(null)
    }, 150)
    try {
      await bot.pathfinder.goto(goal)
      // It also resolves when the search ended with an empty path: no way at all.
      if (stat.status !== 'noPath' || goal.isEnd(bot.entity.position.offset(0, 0.2, 0).floored())) return true
      lastErr = new Error('no path')
    } catch (err) {
      lastErr = err
    } finally {
      clearInterval(watch)
      stat.stop()
      // A search that failed leaves its goal behind. It looked again with every block
      // that changed near by, steered against us and let go of all we dug.
      if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null)
      if (process.env.DEBUG_PATH && Date.now() - t0 > 4000) S.log('path', `${goal.constructor.name} ${why ?? lastErr?.message ?? 'ok'} ${((Date.now() - t0) / 1000).toFixed(1)} s ${stat.text()}`)
    }
    if (why === 'abort') throw new Abort()
    if (goal.isEnd(bot.entity.position.offset(0, 0.2, 0).floored())) return true
    if ((why === 'combat' || why === 'hazard' || /goal was changed/i.test(lastErr?.message ?? '')) && ++fights < 20) {
      i--
      // the reflex clears the goal itself, often before the watch sees it
      if (why !== 'combat' && bot.entity.isInWater && (++soaked % 2 === 0 || S.dry)) {
        if (soaked >= 6 || S.dry) throw new Error('goto failed: the way leads under water') // S.dry: not worth a swim
        if (!S.escaping) await S.escapeWater?.()
      }
      await waitCombat(S)
      continue
    }
    if (why === 'pot') { pots++; i--; continue }
    if (why === 'timeout' || why === 'no progress') lastErr = new Error(`path ${why}`)
    if (dig && await digDownPillar(S)) i--
    // Up in a tree or on a rock with a longer drop all round: then we take the
    // bruise. Ten health have to be left.
    const deep = Math.min(9, Math.floor(bot.health) - 7)
    if (drop === 3 && deep > 3 && /no path/i.test(lastErr?.message ?? '')) { drop = deep; i-- }
  }
  const secs = Math.round((Date.now() - t00) / 1000)
  if (secs >= 10) S.log('survival', `slow goto failed after ${secs} s: ${lastErr?.message}`)
  throw new Error(`goto failed: ${lastErr?.message ?? 'unknown'}`)
}

// Walk to whichever of `places` ([{ pos, goal }]) is cheapest to reach: one
// search over all of them. Returns the pos we ended at.
export async function gotoAny(S, places, opts) {
  const here = () => { const p = S.bot.entity.position.offset(0, 0.2, 0).floored(); return places.find((q) => q.goal.isEnd(p)) }
  if (!here()) await goto(S, places.length === 1 ? places[0].goal : new goals.GoalCompositeAny(places.map((q) => q.goal)), opts)
  const q = here()
  if (!q) throw new Error('goto failed: ended beside the goal')
  return q.pos
}

// ---------- blocks ----------

// How far down it goes at column p (feet level): 0 for level ground, Infinity
// for no ground we know, or nothing but lava, water and the like.
function dropAt(bot, p, most = 64) {
  if (bot.blockAt(p)?.boundingBox !== 'empty') return bot.blockAt(p.offset(0, 1, 0))?.boundingBox === 'empty' && bot.blockAt(p.offset(0, 2, 0))?.boundingBox === 'empty' ? 0 : Infinity // a step up, or a wall
  for (let d = 0; d <= most; d++) {
    const b = bot.blockAt(p.offset(0, -d - 1, 0))
    if (!b || ['lava', 'water', 'magma_block', 'pointed_dripstone'].includes(b.name)) return Infinity
    if (b.boundingBox === 'block') return d
  }
  return Infinity
}

// Alone on top of a pillar, with a drop on every side: dig it away under our own
// feet, block by block, as long as there is firm ground below. False when we do
// not stand like that, or it is not safe.
export async function digDownPillar(S) {
  const { bot } = S
  const start = bot.entity.position.y
  const stranded = () => {
    const f = bot.entity.position.offset(0, 0.2, 0).floored()
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => f.offset(x, 0, z))
    // Walls all round are no pillar but a hole: down is the wrong way out of it.
    if (!sides.some((q) => bot.blockAt(q)?.boundingBox === 'empty')) return null
    return bot.entity.onGround && sides.every((q) => dropAt(bot, q, 3) > 2) ? f : null // the path search drops two
  }
  for (let f = stranded(), i = 0; f && i < 64; f = stranded(), i++) {
    const p = f.offset(0, -1, 0)
    const b = bot.blockAt(p)
    if (b?.boundingBox !== 'block' || !b.diggable || S.keep?.(p) || liquidNear(bot, p, ['lava', 'water']) || dropAt(bot, p) > 3) break
    if (!i) S.log('survival', 'on a pillar with no other way down: digging it away')
    await waitCombat(S)
    await mealOver(S)
    bot.handBusy = true
    try { await equipFor(S, b); if (!(await digBlock(S, b))) break } finally { bot.handBusy = false }
    for (let k = 0; k < 20 && (bot.entity.position.y > p.y + 0.1 || !bot.entity.onGround); k++) await sleep(50)
    if (bot.entity.position.y > p.y + 0.5) break
  }
  return bot.entity.position.y < start - 0.5
}

const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]

export function liquidNear(bot, pos, which = ['lava']) {
  for (const [dx, dy, dz] of SIDES) {
    const b = bot.blockAt(pos.offset(dx, dy, dz))
    if (b && which.includes(b.name)) return b.name
  }
  // Gravel or sand on top comes down with it and opens its own place.
  const up = pos.offset(0, 1, 0)
  return LOOSE.test(bot.blockAt(up)?.name ?? '') ? liquidNear(bot, up, which) : null
}
export const LOOSE = /^(gravel|sand|red_sand|suspicious_.*|.*concrete_powder)$/

function eyeDist(bot, pos) {
  return bot.entity.position.offset(0, 1.62, 0).distanceTo(pos.offset(0.5, 0.5, 0.5))
}

// Plain stone: use a stone pickaxe if we have one and save the better
// pickaxe's durability for ores that need it.
export function plainStoneTool(bot, block, tool) {
  if (!tool || !tool.name.endsWith('_pickaxe') || tierOf(tool.name) <= 1 || /_ore$|ancient_debris|obsidian/.test(block.name)) return tool
  // A better pickaxe digs up to twice as fast: use it as long as enough is left
  // for the ore that needs it.
  const left = bot.inventory.items().filter((it) => it.name.endsWith('_pickaxe') && tierOf(it.name) >= 2).reduce((n, it) => n + (it.maxDurability ?? 0) - (it.durabilityUsed ?? 0), 0)
  if (left > 90) return tool
  return bot.inventory.items().find((it) => it.name === 'stone_pickaxe' && (!block.harvestTools || block.harvestTools[it.type])) ?? tool
}

// Equip the fastest tool that can harvest `block`. Returns false when the
// block needs a tool we do not have.
export const silky = (bot, i) => enchantsOf(bot, i).some((e) => e.name === 'silk_touch')
export async function equipFor(S, block) {
  const bot = S.bot
  // One with a porkchop in the bag starved in ten tries to eat it: every dig of its
  // burrow took the hand away. The meal clears the flag when it is over.
  if (bot.meal) {
    const busy = bot.handBusy
    await mealOver(S)
    bot.handBusy = busy
  }
  let tool = null
  try { tool = bot.pathfinder.bestHarvestTool(block) } catch {} // prismarine-item#147 on enchanted tools
  if (block.harvestTools) {
    const ok = (it) => it && block.harvestTools[it.type]
    if (!ok(tool)) tool = bot.inventory.items().find(ok) ?? null
    if (!tool) return false
  }
  tool = plainStoneTool(bot, block, tool)
  // Silk Touch brings stone and ore home as blocks, which nothing here can use.
  if (tool && silky(bot, tool) && /stone$|deepslate|_ore$/.test(block.name)) {
    tool = bot.inventory.items().filter((i) => i.name.endsWith('_pickaxe') && !silky(bot, i) && (!block.harvestTools || block.harvestTools[i.type])).sort((a, b) => tierOf(b.name) - tierOf(a.name))[0] ?? tool
  }
  if (tool && bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand')
  return true
}

// A hostile mob that can hit us now (null when there is none). The combat
// reflex knows, but it only looks while the hands are free.
export function attacker(bot, range = 4.5) {
  const c = bot.reflex?.combat
  const t = c?.defenseTarget?.()
  if (!t || t.position.distanceTo(bot.entity.position) > range && t.name !== 'creeper') return null
  return c.canSee && !c.canSee(t) ? null : t
}

// A meal takes 1.6 s and starts in the gap between two blocks. Whoever takes the
// hand then ends it, and the next try the same way: more meals were lost like
// that than eaten. Call it before handBusy is set, the meal clears that flag.
export async function mealOver(S) {
  const { bot } = S
  while (bot.meal && !attacker(bot) && !S.task?.aborted) await Promise.race([bot.meal, sleep(100)])
}

// Before the hands are taken for something that takes a while: the combat reflex
// does nothing until they are free again. An enderman hit us three times while
// we made one furnace after the other.
async function fightFirst(S) {
  const c = S.bot.reflex?.combat
  for (const end = Date.now() + 15000; c?.enabled && !S.bot.hazard && !S.hurry && attacker(S.bot) && Date.now() < end;) { check(S); await sleep(50) }
}

// bot.dig that lets go when a mob comes close. handBusy keeps the combat
// reflex off our hands; by hand a log takes 3 s, and a zombie killed the bot
// while it stood there chopping. Returns false when it was interrupted.
export async function digBlock(S, block) {
  const bot = S.bot
  const danger = () => { const a = attacker(bot); return a && !(S.hurry && RANGED.test(a.name)) }
  if (danger()) return false
  let cut = false
  // Swimming: keep the head up. Under water digging is 5x slower and the
  // drowning reflex starts. While there is air left it must not stop the dig.
  const swimming = bot.entity.isInWater
  if (swimming) bot.setControlState('jump', true)
  const hazard = () => bot.hazard && bot.hazard !== 'fall' && !(swimming && bot.hazard === 'drowning' && (bot.oxygenLevel ?? 20) > 6)
  const iv = setInterval(() => {
    if (!cut && (danger() || S.task?.aborted || hazard())) { cut = true; bot.stopDigging() }
    else if (swimming) bot.setControlState('jump', true)
    else if (bot.getControlState('jump') && !bot.hazard) {
      // Off the ground a dig is five times slower for the server, which then
      // refuses it.
      S.log('survival', `jump was held while digging ${block.name} (target ${bot.reflex?.combat?.target?.name ?? 'none'})`)
      bot.setControlState('jump', false)
    }
  }, 100)
  try {
    await bot.dig(block, true)
  } catch (err) {
    // Somebody else let go of the block: an interruption like any other.
    if (!cut && !/Digging aborted/.test(err.message)) throw err
    cut = true
  } finally {
    clearInterval(iv)
    if (swimming) bot.setControlState('jump', false)
  }
  return !cut
}

// Bamboo is a thin pole somewhere in its block. We can end up in the same block
// as one, or wedged between two, and the path search knows no way out of there.
async function cutBamboo(S, wedged) {
  const { bot } = S
  const p = bot.entity.position
  const r = wedged ? 0.45 : 0
  for (const y of [p.y, p.y + 1]) {
    for (const [dx, dz] of [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]]) {
      const b = bot.blockAt(new Vec3(p.x + dx, y, p.z + dz).floored())
      if (b?.name === 'bamboo' && !S.keep?.(b.position)) await digBlock(S, b).catch(() => {})
    }
  }
}

// Nothing there to dig: air, water, grass. Cane and pressure plates let us through
// as well, but those we do want to dig.
const nothing = (b) => !b || b.boundingBox === 'empty' && !/_log$|^sugar_cane$|_pressure_plate$/.test(b.name)

// Walk next to a block and dig it. Returns true if it was broken.
// The block under our own feet, with nothing below it but lava or a deep hole.
export function holdsUs(bot, pos) {
  const me = bot.entity.position
  if (Math.abs(me.x - pos.x - 0.5) > 0.9 || Math.abs(me.z - pos.z - 0.5) > 0.9 || pos.y >= Math.floor(me.y + 0.01) || me.y - pos.y > 3) return false
  for (let d = 1; d < 5; d++) {
    const b = bot.blockAt(pos.offset(0, -d, 0))
    if (!b || b.name === 'lava') return true
    if (b.boundingBox === 'block' || b.name === 'water') return false
  }
  return true
}

export async function digAt(S, pos, { reach = false } = {}) {
  const bot = S.bot
  check(S)
  let block = bot.blockAt(pos)
  if (nothing(block)) return false
  if (liquidNear(bot, pos)) throw new Error(`lava next to ${block.name} at ${pos}`)
  const t0 = Date.now()
  if (eyeDist(bot, pos) > (reach ? 4.4 : 1.9) || !reach && !new GoalAdjacent(pos).isEnd(bot.entity.position.offset(0, 0.2, 0).floored())) {
    // a tunnel takes ~1.5 s per block; walks that get nowhere end much sooner
    await goto(S, reach ? new GoalReach(pos) : new GoalAdjacent(pos), { timeout: 25000 + eyeDist(bot, pos) * 2000, tries: 1 })
  }
  const t1 = Date.now()
  for (let k = 0; ; k++) {
    await waitCombat(S)
    block = bot.blockAt(pos)
    if (nothing(block)) return true
    if (holdsUs(bot, pos)) throw new Error(`${block.name} at ${pos} holds us up over a drop`)
    if (eyeDist(bot, pos) > 5) {
      if (k > 5) throw new Error(`${block.name} out of reach`)
      // a fight moved us away
      await goto(S, reach ? new GoalReach(pos) : new GoalAdjacent(pos), { timeout: 20000, tries: 1 })
    }
    await mealOver(S)
    bot.handBusy = true
    try {
      if (!(await equipFor(S, block))) throw new Error(`no tool can harvest ${block.name}`)
      // digging in the air is 5x slower (server rule): settle first
      for (let i = 0; i < 20 && !bot.entity.onGround && !bot.entity.isInWater; i++) await sleep(50)
      if (await digBlock(S, block)) break
    } finally {
      bot.handBusy = false
    }
    if (k > 12) throw new Error(`cannot dig ${block.name}: interrupted ${k} times`)
    await sleep(300) // let the reflex pick its target
  }
  const t2 = Date.now()
  if (t2 - t0 > 8000) S.log('survival', `slow dig ${block.name} at ${pos}: path ${((t1 - t0) / 1000).toFixed(1)} s, dig ${((t2 - t1) / 1000).toFixed(1)} s`)
  // Gravel/sand may fall in; caller rechecks.
  return true
}

// A dig the server refused looks done to us. True when the block is still there.
export async function refused(S, pos) {
  const { bot } = S
  if (!bot.askBlock) return false
  bot.askBlock(pos)
  await sleep(200)
  const b = bot.blockAt(pos)
  if (b?.boundingBox !== 'block') return false
  S.log('survival', `the server refused to break ${b.name} at ${pos}`)
  return true
}

// Pick up dropped items near `pos`.
export async function collectDrops(S, pos, radius = 6, maxMs = 8000) {
  const bot = S.bot
  const end = Date.now() + maxMs
  await sleep(250)
  // With a full bag the drops stay where they are: one bot starved beside the
  // meat of nine pigs.
  if (!bot.inventory.emptySlotCount()) await makeRoom(bot, 3)
  const tried = new Set()
  while (Date.now() < end) {
    check(S)
    const items = Object.values(bot.entities)
      .filter((e) => e.name === 'item' && !tried.has(e.id) && e.position.distanceTo(pos) <= radius)
      .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
    if (!items.length) return
    const it = items[0]
    tried.add(it.id)
    if (it.position.distanceTo(bot.entity.position) < 1.2) {
      // Fresh drops cannot be picked up for half a second: a lectern was left lying at our feet.
      for (let i = 0; i < 14 && bot.entities[it.id] && Date.now() < end; i++) await sleep(50)
      continue
    }
    try {
      await goto(S, new goals.GoalNear(it.position.x, it.position.y, it.position.z, 0.8), { timeout: Math.min(Math.max(1000, end - Date.now()), 2500 + 500 * it.position.distanceTo(bot.entity.position)), tries: 1, dig: false })
    } catch {}
    await sleep(100)
  }
}

const solid = (b) => b && b.boundingBox === 'block' && !['lava', 'water'].includes(b.name)
const free = (b) => b && (b.boundingBox === 'empty') && !['lava', 'water'].includes(b.name)

// Place `itemName` at `pos` (must be air/replaceable, next to a solid block).
// Break a plant (flowers, petals, grass) standing in a spot we want to use:
// not every plant is replaceable, and the server then refuses the block.
export async function clearPlant(S, pos) {
  const bot = S.bot
  const b = bot.blockAt(pos)
  if (!b || ['air', 'cave_air', 'void_air', 'water', 'lava'].includes(b.name) || b.boundingBox !== 'empty') return
  bot.handBusy = true
  try { await bot.dig(b, true) } catch {} finally { bot.handBusy = false }
}

// Right-clicking these opens or uses them instead of placing a block, unless
// we sneak.

// tight: our hitbox (0.3 each side) must not stick into the next block, or
// the server refuses to place there. Sneaking gives the precision.
export async function center(bot, tight = false) {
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

// The server refuses a block where somebody stands. We often do: we have just
// picked up the drop of the block that was there. Others walk on by themselves.
export async function vacate(S, pos) {
  const { bot } = S
  const inIt = (e) => occupies(e, pos)
  const me = bot.entity.position.floored()
  if (inIt(bot.entity) && me.x === pos.x && me.z === pos.z) {
    const goal = new GoalReach(pos, 3.8)
    const near = goal.isEnd.bind(goal)
    goal.isEnd = (n) => near(n) && !(n.x === pos.x && n.z === pos.z)
    await goto(S, goal, { timeout: 8000, tries: 1, dig: false }).catch((err) => { if (err instanceof Abort) throw err })
  }
  if (inIt(bot.entity)) await center(bot, true) // beside it, but over the edge
  const others = () => Object.values(bot.entities).some((e) => e !== bot.entity && /^(player|mob|animal|hostile|passive|water_creature|ambient)$/.test(e.type) && inIt(e))
  for (let i = 0; i < 40 && others(); i++) { check(S); await sleep(100) }
}

export async function placeAt(S, itemName, pos) {
  const bot = S.bot
  check(S)
  pos = pos.floored()
  const tgt = bot.blockAt(pos)
  if (!tgt) throw new Error('position not loaded')
  if (tgt.name === itemName) return tgt
  if (!free(tgt) && !/^(water|lava)$/.test(tgt.name)) throw new Error(`${pos} is occupied by ${tgt.name}`)
  let ref = null
  let face = null
  for (const [dx, dy, dz] of [[0, -1, 0], ...SIDES.filter(([, y]) => y !== -1)]) {
    const b = bot.blockAt(pos.offset(dx, dy, dz))
    if (!solid(b)) continue
    if (ref && USABLE.test(b.name)) continue
    ref = b
    face = new Vec3(-dx, -dy, -dz)
    if (!USABLE.test(b.name)) break
  }
  if (!ref) throw new Error(`nothing to place against at ${pos}`)
  if (eyeDist(bot, pos) > 4.3) {
    await goto(S, new GoalReach(pos, 3.8), { timeout: 30000 })
  }
  if (bot.registry.blocksByName[itemName]?.boundingBox === 'block') await vacate(S, pos)
  await clearPlant(S, pos)
  const item = findItem(bot, itemName)
  if (!item) throw new Error(`no ${itemName} to place`)
  await mealOver(S)
  bot.handBusy = true
  try {
    await bot.equip(item, 'hand')
    if (bot.heldItem?.name !== itemName) {
      // stuck on the cursor or in the grid: closing hands it back
      try { bot.closeWindow(bot.inventory) } catch {}
      await sleep(200)
      await resync(bot)
      const again = findItem(bot, itemName)
      if (!again) throw new Error(`${itemName} vanished while equipping`)
      await bot.equip(again, 'hand')
    }
    await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true)
    const had = count(bot, itemName)
    if (USABLE.test(ref.name)) { bot.setControlState('sneak', true); await sleep(150) }
    try { await bot.placeBlock(ref, face) } catch (err) {
      await sleep(300)
      if (bot.blockAt(pos)?.name !== itemName) throw err
    }
    // The used-up item leaves our slot one server update later; until then a
    // second placement would be made with a block we no longer have.
    for (let i = 0; i < 20 && count(bot, itemName) >= had; i++) await sleep(50)
    if (count(bot, itemName) >= had) await resync(bot)
  } finally {
    // wait for the server to see us stand up, or the next right-click (opening
    // a furnace) is taken as a sneaking one and does nothing
    if (USABLE.test(ref.name)) { bot.setControlState('sneak', false); await sleep(200) }
    bot.handBusy = false
  }
  return bot.blockAt(pos)
}

// Does somebody's body reach into block p? The server refuses to place one there.
function occupies(e, p) {
  const at = e.position
  const w = (e.width ?? 0.6) / 2 + 0.01
  return p.x < at.x + w && p.x + 1 > at.x - w && p.z < at.z + w && p.z + 1 > at.z - w && p.y < at.y + (e.height ?? 1.8) + 0.01 && p.y + 1 > at.y
}

// Place a block somewhere near us: an empty spot on solid ground.
export async function placeNear(S, itemName, { avoid = [] } = {}) {
  const bot = S.bot
  if (bot.entity.isInWater) await S.escapeWater?.() // nothing can be placed while swimming
  const me = bot.entity.position.floored()
  const cands = []
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 1; dy++) {
    const p = me.offset(dx, dy, dz)
    if (occupies(bot.entity, p) || avoid.some((a) => a.equals(p))) continue
    if (Math.abs(dx) + Math.abs(dz) === 0) continue
    const b = bot.blockAt(p)
    if (!free(b) || !solid(bot.blockAt(p.offset(0, -1, 0)))) continue
    if (liquidNear(bot, p, ['lava'])) continue
    const d = eyeDist(bot, p)
    if (d > 4.3) continue
    cands.push({ p, d: Math.abs(d - 2) + (dy !== 0 ? 0.5 : 0) + (liquidNear(bot, p, ['water']) ? 3 : 0) })
  }
  cands.sort((a, b) => a.d - b.d)
  let lastErr = null
  for (const { p } of cands.slice(0, 6)) {
    try { return await placeAt(S, itemName, p) } catch (err) {
      if (err instanceof Abort) throw err
      lastErr = err
      // the server may have taken it even though the client gave up waiting
      await sleep(300)
      if (bot.blockAt(p)?.name === itemName) return bot.blockAt(p)
      S.log('survival', `place ${itemName} at ${p} failed: ${err.message}; there: ${bot.blockAt(p)?.name}, still holding ${count(bot, itemName)}`)
      if (!findItem(bot, itemName)) break
    }
  }
  // No free spot (narrow tunnel): dig a niche into a side wall, at foot level
  // first, and place it there.
  for (const [dx, dz, dy = 0] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
    const p = me.offset(dx, dy, dz)
    const b = bot.blockAt(p)
    if (!b || avoid.some((a) => a.equals(p)) || S.placed.some((a) => a.equals(p)) || !solid(bot.blockAt(p.offset(0, -1, 0)))) continue
    if (!solid(b) || b.name.endsWith('_ore') || liquidNear(bot, p, ['lava', 'water']) || occupies(bot.entity, p)) continue
    if (bot.registry.blocksByName[b.name]?.diggable === false) continue
    try {
      bot.handBusy = true
      try { await equipFor(S, b); await bot.dig(b, true) } finally { bot.handBusy = false }
      return await placeAt(S, itemName, p)
    } catch (err) { if (err instanceof Abort) throw err; lastErr = err }
  }
  throw new Error(`could not place ${itemName} nearby${lastErr ? ': ' + lastErr.message : ''}`)
}

// ---------- crafting ----------

// Read the inventory back from the server.
async function resync(bot) { await Promise.race([bot._syncWindow(bot.inventory), sleep(1500)]) }

// Closing makes the server put back what is on the cursor and in the grid. The
// library goes on believing the cursor is full, and every craft after that fails.
async function emptyCursor(bot, always = false) {
  const inv = bot.inventory
  const held = inv.selectedItem || [1, 2, 3, 4].some((i) => inv.slots[i])
  try { bot.closeWindow(inv) } catch {}
  if (!held && !always) return
  inv.selectedItem = null
  await resync(bot)
}

// Many at once, as a player does it: whole stacks spread over the grid, then the
// result clicked again and again. The server does the arithmetic and tells us the
// outcome. One stack of each ingredient a round; returns how often it crafted.
// A table does not open for one who sneaks with something in either hand, and the
// shield always is: seven tries at a pickaxe, a minute under water, and drowned.
// Chests and furnaces are the same.
export function standToOpen(bot) {
  const use = bot.activateBlock
  bot.activateBlock = async (block, ...rest) => {
    if (bot.getControlState('sneak') && USABLE.test(block.name)) { bot.setControlState('sneak', false); await sleep(150) }
    return use(block, ...rest)
  }
}

async function craftMany(S, recipe, table, times) {
  const bot = S.bot
  await makeRoom(bot, 3)
  await fightFirst(S)
  if (!bot.inventory.emptySlotCount()) return 0
  const wide = table ? 3 : 2
  const cells = new Map() // item id -> the slots of the grid it goes to
  const put = (id, slot) => { if (id !== -1) cells.set(id, [...(cells.get(id) ?? []), slot]) }
  if (recipe.inShape) recipe.inShape.forEach((row, y) => row.forEach((c, x) => put(c.id, 1 + x + wide * y)))
  else recipe.ingredients.forEach((c, i) => put(c.id, 1 + i))
  bot.handBusy = true
  let w = bot.inventory
  try {
    if (table) {
      const opened = new Promise((resolve) => bot.once('windowOpen', resolve))
      bot.activateBlock(table)
      w = await Promise.race([opened, sleep(3000)])
      if (!w) return 0
    } else await emptyCursor(bot)
    const click = (slot, mouseButton, mode) => bot._client.write('window_click', { windowId: w.id, stateId: -1, slot, mouseButton, mode, changedSlots: [], cursorItem: undefined })
    let n = Math.min(times, Math.floor(bot.registry.items[recipe.result.id].stackSize / recipe.result.count))
    const from = new Map()
    for (const [id, to] of cells) {
      const stack = w.slots.slice(w.inventoryStart, w.inventoryEnd).filter((i) => i?.type === id).sort((a, b) => b.count - a.count)[0]
      n = Math.min(n, Math.floor((stack?.count ?? 0) / to.length))
      from.set(id, stack?.slot)
    }
    if (n < 1) return 0
    for (const [id, to] of cells) {
      click(from.get(id), 0, 0)
      if (to.length === 1) click(to[0], 0, 0)
      else {
        click(-999, 0, 5)
        for (const s of to) click(s, 1, 5)
        click(-999, 2, 5)
        click(from.get(id), 0, 0) // the rest goes back
      }
    }
    for (let i = 0; i < n; i++) click(0, 0, 0)
    await Promise.race([bot._syncWindow(w), sleep(1500)])
    return n
  } finally {
    // Closing puts the cursor and the grid back into the bag.
    if (w) { try { bot.closeWindow(w) } catch {} }
    bot.inventory.selectedItem = null
    await resync(bot)
    await quiet(bot)
    bot.handBusy = false
  }
}

// The server answers every click of ours with the whole bag. The first answer
// after a row of clicks is an old one, with the rest of the logs still in the
// grid: "need 4 birch_log", and 58 of them in the bag a moment later. The last
// one is right: wait until no more come.
async function quiet(bot) {
  let last = Date.now()
  const note = () => { last = Date.now() }
  bot._client.on('window_items', note)
  for (const end = last + 1500; Date.now() - last < 120 && Date.now() < end;) await sleep(20)
  bot._client.off('window_items', note)
}

async function craftOnce(S, recipe, table) {
  const bot = S.bot
  const resId = recipe.result.id
  await makeRoom(bot, 3)
  await fightFirst(S)
  const fits = bot.inventory.items().some((i) => i.type === resId && i.count + recipe.result.count <= i.stackSize)
  if (!fits && !bot.inventory.emptySlotCount()) throw new Error('the bag is full') // the result would fall on the floor
  const before = count(bot, (n) => bot.registry.itemsByName[n]?.id === resId)
  let failure = null
  let dropped = false
  let job = null
  bot.handBusy = true
  try {
    // Start from a clean 2x2 grid and cursor: anything a past click left
    // there would spoil this recipe (the server returns it on close).
    if (!table) await emptyCursor(bot)
    if (table && bot.blockAt(table.position)?.name !== 'crafting_table') throw new Error('the table is gone')
    // The library waits 20 s for a slot update that came too early to be seen.
    job = bot.craft(recipe, 1, table ?? null)
    await Promise.race([job, sleep(4000).then(() => { throw new Error('crafting took too long') })])
    // After a table craft too: the client's slots lag behind once the table
    // closes, and the next equip would then click the wrong ones.
    await resync(bot)
  } catch (err) {
    // A failed 2x2 craft leaves items in the grid or on the cursor; closing
    // the inventory makes the server hand them back.
    // What does not fit in the bag any more falls at our feet.
    if (bot.currentWindow) { try { bot.closeWindow(bot.currentWindow) } catch {} }
    // The library goes on waiting for the table to open, and clicks along with the
    // next try when it does: 63 nuggets and three scrap were gone after that.
    await Promise.race([job?.catch(() => {}), sleep(21000)])
    if (bot.currentWindow) { try { bot.closeWindow(bot.currentWindow) } catch {} }
    await emptyCursor(bot, true)
    await sleep(500)
    await Promise.race([bot._syncWindow(bot.inventory), sleep(3000)])
    dropped = Object.values(bot.entities).some((e) => e.name === 'item' && e.position.distanceTo(bot.entity.position) < 3)
    failure = err
    if (table) S.log('survival', `the table: ${bot.blockAt(table.position)?.name} ${eyeDist(bot, table.position).toFixed(1)} away, holding ${bot.heldItem?.name}, keys ${Object.keys(bot.controlState).filter((k) => bot.controlState[k])}`)
  } finally {
    bot.handBusy = false
  }
  if (failure) {
    if (dropped) { await makeRoom(bot, 3); await collectDrops(S, bot.entity.position.floored(), 3, 4000) }
    throw failure
  }
  const end = Date.now() + 1500
  while (Date.now() < end) {
    if (count(bot, (n) => bot.registry.itemsByName[n]?.id === resId) > before) return true
    await sleep(100)
  }
  await Promise.race([bot._syncWindow(bot.inventory), sleep(1500)])
  return count(bot, (n) => bot.registry.itemsByName[n]?.id === resId) > before
}

function nameOf(bot, id) { return bot.registry.items[id]?.name }

// Score how easily we could produce `need` of item `id` from the inventory
// (two levels of lookahead through its recipes: slabs, planks, logs).
function availability(bot, id, need) { return Math.min(1, reachable(bot, id, 2) / need) }

// How many of an item we hold or could make, by its best single recipe.
function reachable(bot, id, depth) {
  const have = count(bot, nameOf(bot, id))
  if (!depth) return have
  let best = 0
  for (const r of bot.recipesAll(id, null, true)) {
    let m = Infinity
    for (const d of r.delta) if (d.count < 0 && m > 0) m = Math.min(m, Math.floor(reachable(bot, d.id, depth - 1) / -d.count))
    if (m < Infinity) best = Math.max(best, m * r.result.count)
  }
  return have + best
}

// Make sure we hold at least `n` of `name`, crafting it (and any craftable
// intermediates like planks and sticks) as needed. Throws "need X" when a raw
// material is missing.
export async function ensureItem(S, name, n = 1, depth = 0, stack = []) {
  const bot = S.bot
  check(S)
  if (count(bot, name) >= n) return
  const item = bot.registry.itemsByName[name]
  if (!item) throw new Error(`unknown item ${name}`)
  if (depth > 4 || stack.includes(name)) throw new Error(`need ${n - count(bot, name)} ${name}`)
  const recipes = bot.recipesAll(item.id, null, true)
  if (!recipes.length) throw new Error(`need ${n - count(bot, name)} ${name} (not craftable)`)
  // Prefer the recipe variant whose ingredients we already have.
  const scored = recipes.map((r) => {
    const times = Math.ceil((n - count(bot, name)) / r.result.count)
    let score = 0
    const ings = []
    for (const d of r.delta) {
      if (d.count >= 0) continue
      ings.push({ id: d.id, need: -d.count * times })
    }
    for (const g of ings) score += availability(bot, g.id, g.need)
    return { r, score: score / Math.max(1, ings.length), ings }
  })
    // Nuggets out of the ingot, for the ingot out of the nuggets: never from what
    // we are about to make.
    .filter(({ ings }) => !ings.some((g) => stack.includes(nameOf(bot, g.id)))).sort((a, b) => b.score - a.score)
  if (!scored.length) throw new Error(`need ${n - count(bot, name)} ${name}`)
  let lastErr = null
  const others = bot.wanted
  for (const { r, ings } of scored.slice(0, 3)) {
    // Making room threw the leather out that the next book needed.
    const parts = new Set([name, ...ings.map((g) => nameOf(bot, g.id))])
    // The wood it is all made of as well: with a full bag the logs for the lectern went out
    // to make room for the table.
    const wooden = [...parts].some((k) => /_(log|stem|planks|slab)$|^(stick|bookshelf|crafting_table|chest)$/.test(k))
    bot.wanted = (k) => parts.has(k) || wooden && (isLog(k) || isPlanks(k)) || !!others?.(k)
    try {
      // table first: making it can eat the planks this recipe needs
      let table = null
      if (r.requiresTable) table = await getTable(S, [...stack, name])
      for (const g of ings) await ensureItem(S, nameOf(bot, g.id), g.need, depth + 1, [...stack, name])
      let guard = 0
      let fails = 0 // in a row: one in a long series is nothing
      while (count(bot, name) < n) {
        check(S)
        // The table may be gone again by now: seven tries at thin air, five seconds each.
        if (table && bot.blockAt(table.position)?.name !== 'crafting_table') table = await getTable(S, [...stack, name])
        if (++guard > 64) throw new Error(`craft loop for ${name}`)
        const times = Math.ceil((n - count(bot, name)) / r.result.count)
        if (!fails && !r.outShape) {
          const had = count(bot, name)
          await craftMany(S, r, table, times)
          if (count(bot, name) > had) continue
        }
        const ok = await craftOnce(S, r, table).catch((e) => { S.log('survival', `craft ${name}: ${e.message}`); return false })
        if (ok) fails = 0
        else {
          // the recipe may have become unavailable (an ingredient went short)
          const missing = r.delta.filter((d) => d.count < 0 && count(bot, nameOf(bot, d.id)) < -d.count)
          if (missing.length) {
            for (const d of missing) await ensureItem(S, nameOf(bot, d.id), -d.count, depth + 1, [...stack, name])
            if (r.requiresTable) table = await getTable(S, [...stack, name])
          } else if (++fails > 6) throw new Error(`crafting ${name} keeps failing`)
        }
      }
      S.log('survival', `crafted ${name} (now ${count(bot, name)})`)
      return
    } catch (err) {
      if (err instanceof Abort) throw err
      lastErr ??= err // keep the error of the best-scored recipe
      S.log('survival', `craft ${name} variant failed: ${err.message}`)
    } finally { bot.wanted = others }
  }
  throw lastErr ?? new Error(`cannot craft ${name}`)
}

// A crafting table within reach: an existing one nearby, or one we place.
export async function getTable(S, stack = []) {
  const bot = S.bot
  const id = bot.registry.blocksByName.crafting_table.id
  // With one in the bag no walk is worth it, least of all across a lava pool.
  // One that we could not get to is left alone for five minutes: walking to it again for
  // each variant of each recipe took fifteen seconds a time, for an hour.
  S.farTables ??= new Map()
  const p = bot.findBlocks({ matching: id, maxDistance: has(bot, 'crafting_table') ? 6 : 20, count: 8 }).find((q) => !(Date.now() < S.farTables.get(`${q}`)))
  let t = p && bot.blockAt(p)
  if (t && eyeDist(bot, t.position) > 4) {
    try { await goto(S, new GoalReach(t.position, 3.5), { timeout: 15000, tries: 1 }) } catch (err) {
      if (err instanceof Abort) throw err
      S.farTables.set(`${t.position}`, Date.now() + 300000)
      t = null // out of reach: one of our own
    }
  }
  if (!t) {
    if (!has(bot, 'crafting_table')) await ensureItem(S, 'crafting_table', 1, 1, stack)
    t = await placeNear(S, 'crafting_table')
    S.placed.push(t.position)
    S.log('survival', `placed crafting table at ${t.position}`)
  }
  return bot.blockAt(t.position)
}

// Break back the tables/furnaces we placed (keeps wood and cobble).
export async function pickUpPlaced(S, name) {
  const bot = S.bot
  for (const p of [...S.placed]) {
    const b = bot.blockAt(p)
    if (!b || b.name !== name || b.position.distanceTo(bot.entity.position) > 12) continue
    if (name === 'furnace' && !bestTool(bot, 'pickaxe')) continue
    try {
      // temporarily allow breaking it
      await digPlaced(S, b)
      await collectDrops(S, p, 4, 4000)
      S.placed = S.placed.filter((q) => !q.equals(p))
    } catch (err) { if (err instanceof Abort) throw err }
  }
}

async function digPlaced(S, b) {
  const bot = S.bot
  if (eyeDist(bot, b.position) > 4.3) await goto(S, new GoalReach(b.position, 3.8), { timeout: 20000 })
  bot.handBusy = true
  try {
    await equipFor(S, b)
    await bot.dig(bot.blockAt(b.position), true)
  } finally { bot.handBusy = false }
}

// ---------- smelting ----------

export const SMELTS = {
  iron_ingot: ['raw_iron', 'iron_ore', 'deepslate_iron_ore'],
  gold_ingot: ['raw_gold', 'gold_ore', 'deepslate_gold_ore'],
  copper_ingot: ['raw_copper'],
  netherite_scrap: ['ancient_debris'],
  charcoal: ['oak_log', 'spruce_log', 'birch_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log', 'pale_oak_log'],
  stone: ['cobblestone'],
  smooth_stone: ['stone'],
  glass: ['sand'],
  cooked_beef: ['beef'], cooked_porkchop: ['porkchop'], cooked_mutton: ['mutton'], cooked_chicken: ['chicken'],
  cooked_cod: ['cod'], cooked_salmon: ['salmon'], cooked_rabbit: ['rabbit'], baked_potato: ['potato'],
}
const FUEL = [['coal_block', 80], ['coal', 8], ['charcoal', 8], ['blaze_rod', 12], ['_planks', 1.5], ['_log', 1.5], ['stick', 0.5]]
export function fuelValue(name) {
  for (const [k, v] of FUEL) if (name === k || (k.startsWith('_') && name.endsWith(k))) return v
  return 0
}
export function fuelAvailable(bot, exclude = []) {
  let v = 0
  for (const it of bot.inventory.items()) if (!exclude.includes(it.name)) v += fuelValue(it.name) * it.count
  return v
}

// Load `n` of input item `input` into up to `maxFurnaces` furnaces (placing
// new ones from cobblestone when it can) and return a job; does not wait.
export async function smeltStart(S, input, n, { fuel = null, maxFurnaces = 4, per = null, beside = [] } = {}) {
  const bot = S.bot
  n = Math.min(n, count(bot, input))
  if (n <= 0) throw new Error(`no ${input} to smelt`)
  const fid = bot.registry.blocksByName.furnace.id
  // Eight in one furnace is 80 s of standing beside it, a third of all our smelting. As many as
  // we have the stone and the coal for, two in each: they come back into the bag afterwards.
  // Without any furnace a table is made for the first one in any case.
  const table = has(bot, 'crafting_table') || bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 4 }) || !has(bot, 'furnace') && !bot.findBlock({ matching: fid, maxDistance: 12 })
  const spare = Math.min(count(bot, 'coal') + count(bot, 'charcoal'), count(bot, 'furnace') + (table ? Math.floor(Math.max(0, cobbleCount(bot) - 24) / 8) : 0))
  const want = Math.max(1, Math.min(maxFurnaces, per ? Math.ceil(n / per) : Math.max(Math.ceil(n / 8), Math.min(Math.ceil(n / 2), spare))))
  const taken = beside.flatMap((job) => job.furnaces) // by jobs that still run
  let furnaces = bot.findBlocks({ matching: fid, maxDistance: 12, count: want + taken.length }).filter((p) => !taken.some((q) => q.equals(p))).slice(0, want).map((p) => bot.blockAt(p))
  while (furnaces.length < want) {
    if (!has(bot, 'furnace')) {
      if (cobbleCount(bot) < 8 && furnaces.length) break
      await ensureItem(S, 'furnace', 1) // throws "need cobblestone" when short
    }
    let f = null
    try { f = await placeNear(S, 'furnace', { avoid: furnaces.map((x) => x.position) }) } catch (err) {
      if (err instanceof Abort || !furnaces.length) throw err
      S.log('survival', `room for ${furnaces.length} furnaces only`)
      break
    }
    S.placed.push(f.position)
    furnaces.push(f)
  }
  // Fuel: prefer explicit, then coal/charcoal, then planks (convert logs).
  const perFurnace = Math.ceil(n / furnaces.length)
  const needFuel = n
  if (fuelAvailable(bot, [input]) < needFuel && count(bot, isLog) > 0 && input !== 'oak_log') {
    // logs -> planks gives 4x more smelting
    const logs = count(bot, isLog)
    const toConvert = Math.min(logs, Math.ceil((needFuel - fuelAvailable(bot, [input])) / 4.5))
    for (let i = 0; i < toConvert; i++) {
      const log = findItem(bot, isLog)
      const planks = log.name.replace(/_(log|wood|stem|hyphae)$/, '_planks').replace(/^stripped_/, '')
      await ensureItem(S, planks, count(bot, planks) + 4)
    }
  }
  if (fuelAvailable(bot, [input]) < needFuel) throw new Error(`need fuel: have ${fuelAvailable(bot, [input])}, need ${needFuel}`)
  const inputId = bot.registry.itemsByName[input].id
  const outName = Object.entries(SMELTS).find(([, ins]) => ins.includes(input))?.[0]
  const outBefore = outName ? count(bot, outName) : 0
  let left = n
  let lasts = perFurnace // what the fire in each does before it wants more
  for (const f of furnaces) {
    if (left <= 0) break
    const k = Math.min(perFurnace, left)
    if (!S.placed.some((p) => p.equals(f.position))) await makeRoom(bot, 1)
    await withFurnace(S, f, async (fw) => {
      // Something from an earlier smelt that was stopped: into the bag with it.
      if (fw.outputItem()) await fw.takeOutput()
      if (fw.inputItem() && fw.inputItem().type !== inputId) await fw.takeInput()
      const short = await loadFuel(S, fw, k, input, fuel)
      if (short) lasts = Math.min(lasts, Math.max(1, Math.floor(k - short)))
      await fw.putInput(inputId, null, k)
    })
    left -= k
  }
  S.cookingUntil = Date.now() + perFurnace * 10000 + 15000 // no new plan while our things are in there
  S.log('survival', `smelting ${n} ${input} in ${furnaces.length} furnace(s)`)
  return { input, n, outName, outBefore, perFurnace, lasts, furnaces: furnaces.map((f) => f.position), fuel, started: Date.now() }
}

// Smelt and wait for it (smeltStart + smeltFinish).
export async function smelt(S, input, n, opts = {}) {
  return smeltFinish(S, await smeltStart(S, input, n, opts))
}

// Collect a smelt job's output, waiting until every furnace is empty.
export async function smeltFinish(S, job) {
  const bot = S.bot
  // In short naps: a stopped task has to notice before the next one starts, and
  // a mob can come by meanwhile.
  const ready = job.started + (job.lasts ?? job.perFurnace) * 10000
  while (Date.now() < ready) {
    check(S)
    await waitCombat(S)
    await sleep(Math.max(20, Math.min(ready - Date.now(), 500)))
  }
  const deadline = Date.now() + job.perFurnace * 10000 + 60000
  let got = 0
  while (Date.now() < deadline) {
    check(S)
    let remaining = 0
    await dropJunk(bot, 3) // what does not fit into the bag falls on the floor
    for (const pos of job.furnaces) {
      const f = bot.blockAt(pos)
      if (!f || f.name !== 'furnace') continue
      await withFurnace(S, f, async (fw) => {
        const out = fw.outputItem()
        if (out) { got += out.count; await fw.takeOutput() }
        const left = fw.inputItem()?.count ?? 0
        remaining += left
        // out of fuel with input left: top it up
        if (left && !fw.fuelItem() && !(fw.fuel > 0)) {
          // Nothing more to burn: take the rest back and go on without it.
          if (fuelAvailable(bot, [job.input]) < 1) { await fw.takeInput(); remaining -= left } else await loadFuel(S, fw, left, job.input, job.fuel)
        }
      })
    }
    if (remaining === 0) break
    for (const next = Date.now() + Math.min(remaining * 10000 / job.furnaces.length + 500, 10000); Date.now() < next;) { check(S); await sleep(250) }
  }
  await Promise.race([bot._syncWindow(bot.inventory), sleep(1500)])
  S.log('survival', `smelted ${got} ${job.outName ?? job.input}`)
  return { got, furnaces: job.furnaces }
}

async function loadFuel(S, fw, items, input, fuel) {
  const bot = S.bot
  let need = items - fuelInFurnace(fw)
  const order = fuel ? [fuel] : ['coal', 'charcoal', 'coal_block', 'blaze_rod']
  // Two kinds of wood do not go into one slot: three oak planks went in, eight of birch stayed in
  // the bag, and the fire was out halfway. The kind that lasts longest first.
  const burns = (x) => fuelValue(x) * count(bot, x)
  const wood = [...new Set(bot.inventory.items().map((i) => i.name).filter((x) => isPlanks(x) || isLog(x)))].sort((a, b) => Math.min(burns(b), need) - Math.min(burns(a), need))
  for (const fname of [...order, ...wood, 'stick']) {
    if (need <= 0) break
    if (fname === input) continue
    const v = fuelValue(fname)
    const it = findItem(bot, fname)
    if (!v || !it) continue
    const cur = fw.fuelItem()
    if (cur && cur.name !== fname) continue
    const c = Math.min(it.count, Math.ceil(need / v), 64 - (cur?.count ?? 0))
    if (c <= 0) continue
    await fw.putFuel(it.type, null, c)
    need -= c * v
  }
  return Math.max(0, need)
}

function fuelInFurnace(fw) {
  const f = fw.fuelItem()
  return f ? fuelValue(f.name) * f.count : 0
}

async function withFurnace(S, block, fn) {
  const bot = S.bot
  const far = eyeDist(bot, block.position)
  // Climbing back to a furnace 35 blocks up takes well over 30 s: scale with
  // the distance, or every retry starts over.
  if (far > 4) await goto(S, new GoalReach(block.position, 3.5), { timeout: 30000 + far * 3000 })
  bot.handBusy = true
  let fw
  try {
    fw = await Promise.race([bot.openFurnace(bot.blockAt(block.position)), sleep(5000).then(() => { throw new Error(`furnace at ${block.position} did not open (from ${bot.entity.position.floored()}, sees ${bot.blockAt(block.position)?.name}, window ${bot.currentWindow?.type ?? 'none'})`) })])
    await fn(fw)
  } finally {
    try { fw?.close() } catch {}
    bot.handBusy = false
  }
}

export { goals, Vec3 }
