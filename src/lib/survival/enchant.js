// Spawn to a full set of diamond armour and tools, every piece enchanted at level
// 30. Like the netherite road, every stage looks at what is in the bag first.
//
// What it takes (vanilla 1.21.11): a table (4 obsidian, 2 diamonds, a book), 15
// bookshelves two blocks away from it (45 books: 135 sugar cane, 45 leather), 3
// lapis and 3 levels for each piece, and level 30 every time.

import { Abort, check, sleep, count, cobbleCount, has, findItem, plankEquiv, ensureItem, placeAt, digAt, collectDrops, dropJunk, makeRoom, waitCombat, pickUpPlaced, bestTool } from './core.js'
import { exposed, explore, hunt, game, gatherWood } from './gather.js'
import { roam, travelToAny } from './surface.js'
import { tunnel, nextTo, downTo, near, feet } from './tunnel.js'
import { getObsidian, findWater, buildPortal } from './nether.js'
import { diamondSet, gatherOres, findPool, goFar, KEEPS } from './netherite.js'
import { throughPortal } from './base.js'
import { enchantsOf } from '../enchants.js'

const LEATHER = ['cow', 'mooshroom', 'horse', 'donkey', 'mule', 'llama']
// The pickaxe comes last: with Silk Touch it would mine no experience any more.
export const ORDER = ['chestplate', 'leggings', 'helmet', 'boots', 'sword', 'axe', 'shovel', 'pickaxe']
export const SLOT = { helmet: [5, 'head'], chestplate: [6, 'torso'], leggings: [7, 'legs'], boots: [8, 'feet'] }
const SHELVES = 15
// Where cows and horses are born. Deserts, badlands and snow have none of them.
const PASTURE = /^(?!snowy_plains|pale_garden|cherry)(.*(plains|forest|taiga|savanna|swamp|meadow|windswept|sparse_jungle))/
const BAG = new RegExp(KEEPS.source + '|leather|sugar_cane|^paper$|book|lapis|enchanting')
const WANTED = /^(leather|sugar_cane|paper|book|bookshelf|lapis_lazuli|obsidian|enchanting_table)$/

const at = (bot, p) => bot.blockAt(p)?.name
const key = (p) => `${p.x},${p.y},${p.z}`

// [{ name, level }] of an item, read from its components.
export const pieceOf = (bot, kind) => [...bot.inventory.slots.slice(5, 9), ...bot.inventory.items()].find((i) => i?.name === `diamond_${kind}` || i?.name === `netherite_${kind}`)
export const plain = (bot) => ORDER.filter((k) => { const i = pieceOf(bot, k); return i && !enchantsOf(bot, i).length })

// ---------- books ----------

const shelvesLeft = (bot) => Math.max(0, SHELVES - count(bot, 'bookshelf'))
const tableLeft = (bot) => (has(bot, 'enchanting_table') ? 0 : 1)
export const booksLeft = (bot) => Math.max(0, shelvesLeft(bot) * 3 + tableLeft(bot) - count(bot, 'book'))
const paper = (bot) => count(bot, 'paper') + count(bot, 'sugar_cane')
export const leatherLeft = (bot) => Math.max(0, booksLeft(bot) - count(bot, 'leather'))
export const caneLeft = (bot) => Math.max(0, booksLeft(bot) * 3 - paper(bot))

// The lowest piece of each stand: the ones above fall with it.
const canes = (S, r) => {
  const { bot } = S
  return bot.findBlocks({ matching: bot.registry.blocksByName.sugar_cane.id, maxDistance: r, count: 400 })
    .filter((p) => !S.bad.has(key(p)) && at(bot, p.offset(0, -1, 0)) !== 'sugar_cane')
}

async function cutCane(S) {
  const { bot } = S
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const far = canes(S, 112)
  if (!far.length) return false
  const here = () => canes(S, 6).filter((p) => p.offset(0.5, 0.5, 0.5).distanceTo(eye()) < 4.3)
  if (!here().length && !(await travelToAny(S, far, { reach: 2, what: 'sugar cane' }))) { for (const p of far) S.bad.add(key(p)); return false }
  const list = here()
  if (!list.length) {
    // Beside it on the map, but far above or below us. The nearest one goes in any
    // case: with nothing crossed off, the same look round went on for ever.
    const me = bot.entity.position
    const flat = (p) => Math.hypot(p.x + 0.5 - me.x, p.z + 0.5 - me.z)
    for (const p of [...canes(S, 8), far.reduce((a, b) => (flat(b) < flat(a) ? b : a))]) S.bad.add(key(p))
    return true
  }
  // The whole patch, also when that is more than we need: walking to the next one
  // costs far more than what is left standing here.
  let fails = 0
  for (let i = 0; i < 80 && fails < 4 && bot.inventory.emptySlotCount(); i++) {
    check(S)
    await waitCombat(S)
    const p = canes(S, 14).sort((a, b) => a.distanceTo(eye()) - b.distanceTo(eye()))[0]
    if (!p) break
    // Pick up before we walk on: they stand by the water, and it carries them off.
    if (p.offset(0.5, 0.5, 0.5).distanceTo(eye()) > 4.3) await collectDrops(S, bot.entity.position.clone(), 7, 6000)
    try { await digAt(S, p, { reach: true }) } catch (err) { if (err instanceof Abort) throw err }
    if (at(bot, p) === 'sugar_cane') { S.bad.add(key(p)); fails++ }
  }
  await collectDrops(S, bot.entity.position.clone(), 9, 8000)
  S.log('survival', `sugar cane: ${paper(bot)}, leather: ${count(bot, 'leather')}, books to go: ${booksLeft(bot)}`)
  return true
}

// A woodland mansion is the only building of dark oak with shelves in it, and its evokers
// and vexes killed a bot in full diamond in five seconds.
export function inMansion(bot, p) {
  const id = bot.registry.blocksByName.dark_oak_planks.id
  return bot.findBlocks({ point: p.offset(0.5, 0.5, 0.5), matching: id, maxDistance: 7, count: 12 }).length >= 12 ||
    Object.values(bot.entities).some((e) => /^(evoker|vindicator|vex)$/.test(e.name) && e.position.distanceTo(p) < 48)
}

// Bookshelves of a village library: three books each.
async function takeShelves(S) {
  const { bot } = S
  const list = bot.findBlocks({ matching: bot.registry.blocksByName.bookshelf.id, maxDistance: 64, count: 64 }).filter((p) => !S.bad.has(key(p)))
  if (!list.length) return false
  if (inMansion(bot, list[0])) {
    S.log('survival', `${list.length} bookshelves at ${list[0]}, but in a woodland mansion: not going there`)
    for (const p of list) S.bad.add(key(p))
    return false
  }
  S.log('survival', `${list.length} bookshelves close by`)
  try { await tunnel(S, (b) => nextTo(b, list)) } catch (err) {
    if (err instanceof Abort) throw err
    S.log('survival', `bookshelves: ${err.message}`)
    for (const p of list) S.bad.add(key(p))
    return true
  }
  const eye = bot.entity.position.offset(0, 1.62, 0)
  for (const p of list.filter((q) => q.offset(0.5, 0.5, 0.5).distanceTo(eye) < 4.3)) {
    try { await digAt(S, p, { reach: true }) } catch (err) { if (err instanceof Abort) throw err }
    if (at(bot, p) === 'bookshelf') S.bad.add(key(p))
  }
  await collectDrops(S, bot.entity.position.clone(), 5, 5000)
  return true
}

// Cows and cane over the surface, whatever is there, until there are books enough.
export async function gatherBooks(S, { maxMs = 45 * 60000, leather = () => leatherLeft(S.bot), cane = () => caneLeft(S.bot) } = {}) {
  const { bot } = S
  const end = Date.now() + maxMs
  while (leather() || cane()) {
    check(S)
    if (Date.now() > end) throw new Error(`books: ${leather()} leather and ${cane()} sugar cane short`)
    await sleep(50)
    await waitCombat(S)
    await S.nightGuard?.()
    await dropJunk(bot)
    try {
      if (await takeShelves(S)) continue // a library under ground has them all
      if (!exposed(bot)) { await explore(S, 24); continue }
      if (bot.food <= 12) await S.stockUp?.() // we walk for an hour: one bot starved on the way
      if (leather() && game(S, LEATHER, 48).length) { await hunt(S, LEATHER, 48); continue }
      if (cane() && await cutCane(S)) continue
      if (leather() && game(S, LEATHER, 100).length) { await hunt(S, LEATHER, 100); continue }
      // On to new ground, and stop as soon as there is something to take.
      S.roamStop = () => leather() > 0 && game(S, LEATHER, 40).length > 0 || cane() > 0 && canes(S, 48).length > 0
      try { if (!(await roam(S, 90, leather() ? PASTURE : null, 150))) await explore(S, 60) } finally { S.roamStop = null }
    } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `books: ${err.message}`)
      await sleep(500)
    }
  }
}

// ---------- the room ----------

// Shelves count when they stand two away from the table, level with it or one
// higher, with nothing in between. Three on each side, two high: 24 places.
export const shelfCells = (c) => [[2, 0], [2, 1], [2, -1], [0, 2], [1, 2], [-1, 2], [0, -2], [1, -2], [-1, -2], [-2, 1], [-2, -1], [-2, 0]]
  .flatMap(([x, z]) => [c.offset(x, 0, z), c.offset(x, 1, z)])
const inner = (c) => [-1, 0, 1].flatMap((x) => [-1, 0, 1].flatMap((z) => [c.offset(x, 0, z), c.offset(x, 1, z)]))

// Solid rock on all sides, no water, no lava, nothing that falls.
function roomAt(bot, c) {
  for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) for (let y = -1; y <= 2; y++) {
    const b = bot.blockAt(c.offset(x, y, z))
    if (!b || b.boundingBox !== 'block' || /gravel|sand|bedrock|chest|spawner|_ore$|obsidian/.test(b.name)) return false
  }
  return true
}

// Lava lights the air up to two blocks above and beside it, and the shelf next to that burns:
// one room lost all its 15 in two minutes, with lava two blocks behind the wall.
function lavaAt(bot, c) {
  for (let x = -5; x <= 5; x++) for (let z = -5; z <= 5; z++) for (let y = -3; y <= 2; y++) if (at(bot, c.offset(x, y, z)) === 'lava') return true
  return false
}

export async function buildLibrary(S) {
  const { bot } = S
  await ensureItem(S, 'bookshelf', Math.min(SHELVES, count(bot, 'bookshelf') + Math.floor(count(bot, 'book') / 3)))
  let c = null
  for (let i = 0; i < 6 && !c; i++) {
    const me = feet(bot)
    for (let r = 4; r <= 14 && !c; r++) for (let x = -r; x <= r && !c; x++) for (let z = -r; z <= r && !c; z++) for (const y of [0, -3, 3, -6, 6]) {
      if (Math.max(Math.abs(x), Math.abs(z)) !== r) continue
      const p = me.offset(x, y, z)
      if (p.y > -58 && !S.bad.has(`room ${p}`) && roomAt(bot, p) && (i > 3 || !lavaAt(bot, p))) { c = p; break }
    }
    if (!c) await tunnel(S, (b) => near(b, { x: me.x + 24, y: me.y, z: me.z }, 6))
  }
  if (!c) throw new Error('no solid rock for the enchanting room')
  S.log('survival', `enchanting room at ${c.x} ${c.y} ${c.z}`)
  const post = c.offset(-1, 0, 0)
  try { await tunnel(S, (b) => near(b, { x: post.x, y: post.y, z: post.z }, 0)) } catch (err) {
    // Behind lava: the rock around it is no better, the next try goes elsewhere.
    for (let x = -4; x <= 4; x++) for (let y = -6; y <= 6; y++) for (let z = -4; z <= 4; z++) S.bad.add(`room ${c.offset(x, y, z)}`)
    throw err
  }
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const cells = shelfCells(c)
  const n = Math.min(SHELVES, count(bot, 'bookshelf'))
  const open = [...inner(c), ...cells.slice(0, n)].sort((a, b) => a.distanceTo(eye()) - b.distanceTo(eye()))
  for (const p of open) { await digAt(S, p, { reach: true }); await dropJunk(bot, 3) }
  const up = []
  for (const p of cells) {
    if (up.length >= n) break
    try {
      if (at(bot, p) !== 'bookshelf') await digAt(S, p, { reach: true })
      await placeAt(S, 'bookshelf', p)
      up.push(p)
    } catch (err) { if (err instanceof Abort) throw err; S.log('survival', `shelf at ${p}: ${err.message}`) }
  }
  await placeAt(S, 'enchanting_table', c)
  S.log('survival', `enchanting room: ${up.length} bookshelves around the table`)
  return (S.library = { table: c, post, shelves: up, nether: /nether/.test(bot.game.dimension) })
}

// The room we built before a restart, when it is near: a table with at least
// half of its shelves. The missing ones count as gone.
function oldLibrary(bot) {
  const t = bot.findBlock({ matching: bot.registry.blocksByName.enchanting_table.id, maxDistance: 64 })?.position
  if (!t) return null
  const cells = shelfCells(t)
  const up = cells.filter((p) => at(bot, p) === 'bookshelf')
  if (up.length < 8) return null
  const rest = cells.filter((p) => at(bot, p) !== 'bookshelf').slice(0, Math.max(0, SHELVES - up.length))
  return { table: t, post: t.offset(-1, 0, 0), shelves: [...up, ...rest], nether: /nether/.test(bot.game.dimension) }
}

// The enchanting table is with us or near: gear that is still plain comes first.
export const tableHere = (S) => has(S.bot, 'enchanting_table') || !!(S.library ??= oldLibrary(S.bot))

// The digging plan ends where the loaded chunks end, so a long way goes in pieces.
async function toTable(S) {
  const { post } = S.library
  await goFar(S, post, () => false, [post.y - 10, post.y + 10])
  await tunnel(S, (b) => near(b, post, 0))
}

// The shelves are gone and there is nothing here to make new ones of: what is left goes into the
// bag, and the next room is built somewhere else.
async function leaveLibrary(S) {
  const { bot } = S
  const { table, shelves } = S.library
  S.log('survival', 'enchanting room: not enough left of it, the next one goes elsewhere')
  for (const p of [...shelves.filter((q) => at(bot, q) === 'bookshelf'), table]) {
    if (at(bot, p) === 'air') continue
    await digAt(S, p, { reach: true })
  }
  await collectDrops(S, table, 6, 5000)
  for (let x = -6; x <= 6; x++) for (let y = -6; y <= 6; y++) for (let z = -6; z <= 6; z++) S.bad.add(`room ${table.offset(x, y, z)}`)
  S.library = null
}

// Every shelf in its place and nothing between them and the table: one block
// there, or one shelf gone, and the table offers less than level 30.
async function tidyLibrary(S, h) {
  const { bot } = S
  const { table, post, shelves } = S.library
  const gone = shelves.filter((p) => at(bot, p) !== 'bookshelf')
  const blocks = () => inner(table).filter((p) => !p.equals(table) && bot.blockAt(p)?.boundingBox === 'block')
  const inTheWay = blocks()
  if (!gone.length && !inTheWay.length) return
  S.log('survival', `enchanting room: ${gone.length} shelves gone, ${inTheWay.length} blocks in the way`)
  for (const p of inTheWay) await digAt(S, p, { reach: true })
  await collectDrops(S, table, 6, 5000)
  // Six planks a shelf, and a crafting table.
  const short = Math.max(0, gone.length - count(bot, 'bookshelf'))
  const planks = short * 6
  if (count(bot, 'book') < short * 3 || planks && S.library.nether && plankEquiv(bot) < planks + 4) return leaveLibrary(S)
  if (planks && plankEquiv(bot) < planks + 4) await h.ensureWood(planks + 4)
  await tunnel(S, (b) => near(b, post, 0))
  if (gone.length) await ensureItem(S, 'bookshelf', gone.length)
  await pickUpPlaced(S, 'crafting_table') // it can stand between a shelf and the table
  for (const p of gone) { await digAt(S, p, { reach: true }); await placeAt(S, 'bookshelf', p) }
  // On the way back round the table we can put a block under our feet: one bot dug
  // the same one out nineteen times. From here everything is in reach.
  for (const p of blocks()) await digAt(S, p, { reach: true })
}

// ---------- experience ----------

// Redstone gives 1 to 5 an ore and lies thick down there; diamonds and lapis in
// between give more.
export async function gatherLevels(S, level) {
  const { bot } = S
  const t0 = Date.now()
  const from = bot.experience.level
  while (bot.experience.level < level) {
    check(S)
    const nether = /nether/.test(bot.game.dimension)
    // Redstone and quartz are worth nothing to us: throw them out before they fill the bag.
    for (const i of bot.inventory.items().filter((x) => x.name === 'redstone' || x.name === 'quartz')) { try { await bot.tossStack(i) } catch {} }
    const wants = nether ? { quartz: 220 } : { redstone: 220, lapis_lazuli: count(bot, 'lapis_lazuli') + 64, diamond: count(bot, 'diamond') + 64 }
    await gatherOres(S, wants, { enough: () => bot.experience.level >= level || count(bot, 'redstone') + count(bot, 'quartz') >= 200, maxMs: 20 * 60000, xp: true }).catch(async (err) => {
      if (err instanceof Abort || !nether || bestTool(bot, 'pickaxe')) throw err
      // Without a pickaxe there is no quartz: wood from home, and the ores there.
      S.log('survival', `${err.message}: home for wood`)
      await throughPortal(S)
      await gatherWood(S, 8)
    })
  }
  S.log('survival', `level ${from} to ${bot.experience.level} in ${Math.round((Date.now() - t0) / 1000)} s`)
}

// ---------- the table ----------

const sync = (bot) => Promise.race([bot._syncWindow(bot.inventory), sleep(1500)])

// Enchant one piece with the best of the three offers. Returns what it got.
export async function enchantPiece(S, kind, { min = 30 } = {}) {
  const { bot } = S
  const name = pieceOf(bot, kind)?.name ?? `diamond_${kind}` // netherite too, by now
  const c = S.library?.table
  const t = c && at(bot, c) === 'enchanting_table' ? bot.blockAt(c) : bot.findBlock({ matching: bot.registry.blocksByName.enchanting_table.id, maxDistance: 5 })
  if (!t) throw new Error('no enchanting table here')
  if (count(bot, 'lapis_lazuli') < 3) await sync(bot) // what the table gave back can come late
  if (count(bot, 'lapis_lazuli') < 3) throw new Error('no lapis')
  const [slot, dest] = SLOT[kind] ?? []
  if (slot && bot.inventory.slots[slot]?.name === name) { await makeRoom(bot, 1); await bot.unequip(dest) }
  bot.handBusy = true
  let w = null
  try {
    w = await bot.openEnchantmentTable(t)
    const find = (f) => { for (let i = w.inventoryStart; i < w.inventoryEnd; i++) if (w.slots[i] && f(w.slots[i])) return i; return -1 }
    const from = find((i) => i.name === name && !enchantsOf(bot, i).length)
    if (from < 0) throw new Error(`no plain ${name} in the bag`)
    await bot.clickWindow(from, 0, 0)
    await bot.clickWindow(0, 0, 0)
    const lapis = find((i) => i.name === 'lapis_lazuli')
    await bot.clickWindow(lapis, 0, 0)
    await bot.clickWindow(1, 0, 0)
    for (let i = 0; i < 40 && !(w.enchantments[2].level > 0); i++) await sleep(50)
    const offers = w.enchantments.map((e) => e.level)
    if (offers[2] < min) throw new Error(`the table offers only ${offers.join(', ')}`)
    if (bot.experience.level < offers[2]) throw new Error(`level ${bot.experience.level}, the table wants ${offers[2]}`)
    bot._client.write('enchant_item', { windowId: w.id, enchantment: 2 })
    for (let i = 0; i < 60 && !enchantsOf(bot, w.slots[0]).length; i++) await sleep(50)
    const got = enchantsOf(bot, w.slots[0])
    if (!got.length) throw new Error('the table did nothing')
    S.log('survival', `enchanted ${name} at level ${offers[2]}: ${got.map((e) => `${e.name} ${e.level}`).join(', ')}`)
    return got
  } finally {
    // closing gives the piece and the lapis back
    if (w) { try { bot.closeWindow(w) } catch {} }
    await sleep(300)
    await sync(bot)
    bot.handBusy = false
    const item = slot && findItem(bot, name)
    if (item && !bot.inventory.slots[slot]) { try { await bot.equip(item, dest) } catch (err) { S.log('survival', `equip ${name}: ${err.message}`) } }
  }
}

// ---------- all of it ----------

// A pickaxe wears out in half an hour of mining. With the diamonds in the bag
// the next one is a matter of a second.
const COST = { chestplate: 8, leggings: 7, helmet: 5, boots: 4, sword: 2, axe: 3, shovel: 1, pickaxe: 3 }
async function remake(S) {
  const { bot } = S
  for (const k of ORDER) {
    if (pieceOf(bot, k) || count(bot, 'diamond') < COST[k]) continue
    try { await ensureItem(S, `diamond_${k}`, 1) } catch (err) { if (err instanceof Abort) throw err; S.log('survival', `new diamond_${k}: ${err.message}`) }
  }
  await pickUpPlaced(S, 'crafting_table')
}

export async function diamondMax(S, h) {
  const { bot, log } = S
  const t0 = Date.now()
  const marks = {}
  const nether = () => /nether/.test(bot.game.dimension)
  const mark = (k) => { marks[k] = Math.round((Date.now() - t0) / 1000); log('survival', `enchanted: ${k} at ${marks[k]} s`) }
  bot.wanted = (n) => WANTED.test(n)
  const came = nether()
  await remake(S)
  S.library ??= oldLibrary(bot)
  if (!ORDER.every((k) => pieceOf(bot, k)) || !S.library && plain(bot).length) {
    // Three to spare on the way in: the pickaxe has to last through the quartz.
    const table = S.library ? 0 : tableLeft(bot)
    await diamondSet(S, h, { diamonds: table * 2 + (nether() ? 0 : 3), keeps: BAG })
    if (came && !nether() && !S.library && !table) await h.attempt('way back', () => throughPortal(S), 3)
  }
  bot.bagKeeps = BAG
  try {
    mark('diamond_set')
    const room = async (again) => {
      // Neither cows nor trees over there.
      if (nether() && (booksLeft(bot) || plankEquiv(bot) < shelvesLeft(bot) * 6 + 4)) await h.attempt('home for books', () => throughPortal(S), 3)
      // The way back to the quartz is the portal we came by.
      const known = again && !nether() && S.portals?.overworld
      // The table takes four, the portal ten.
      const stone = tableLeft(bot) * 4 + (nether() || known ? 0 : 10)
      if (count(bot, 'obsidian') < stone) {
        await h.attempt('obsidian', async () => {
          if (!has(bot, 'water_bucket')) await findWater(S)
          await findPool(S)
          await getObsidian(S, stone)
        }, 6)
        mark('obsidian')
      }
      if (!nether()) await h.attempt('lapis', () => gatherOres(S, { lapis_lazuli: 24 }), 3)
      mark('lapis')
      if (booksLeft(bot)) {
        await h.attempt('books', () => gatherBooks(S), 3)
        mark('books')
      }
      await h.attempt('planks', async () => { const n = shelvesLeft(bot) * 6 + (nether() ? 0 : 64); if (plankEquiv(bot) < n) await h.ensureWood(n) }, 5)
      await h.attempt('table', async () => {
        await ensureItem(S, 'book', booksLeft(bot) + count(bot, 'book'))
        if (tableLeft(bot)) await ensureItem(S, 'enchanting_table', 1)
        // One by one: each takes one kind of wood, and we have a few planks of many.
        while (count(bot, 'bookshelf') < SHELVES) await ensureItem(S, 'bookshelf', count(bot, 'bookshelf') + 1)
        await pickUpPlaced(S, 'crafting_table')
      }, 4)
      mark('table')
      // The table goes with us to the quartz: it gives more experience than all
      // the ores down here, and netherrack is dug in no time.
      if (!nether()) await S.stockUp?.(3) // nothing to hunt on the other side
      if (!nether()) { await h.attempt('portal', () => (known ? throughPortal(S) : buildPortal(S)), 4); mark('nether') }
      if (bot.reflex?.wall) bot.reflex.wall.on = true
      await h.attempt('way down', async () => {
        try { await tunnel(S, (b) => downTo(b, 18)) } catch (err) {
          if (err instanceof Abort || !nether() || cobbleCount(bot) >= 32) throw err
          log('survival', `way down: ${err.message}, home for stones`)
          await throughPortal(S)
          await throughPortal(S)
          throw err
        }
      }, 4)
      await h.attempt('room', () => buildLibrary(S), 4)
      mark('room')
    }
    if (!S.library && plain(bot).length) await room(false)
    // Two pieces a trip: level 33, then 30. More levels at once cost far more.
    while (plain(bot).length) {
      check(S)
      await remake(S)
      const trip = plain(bot).slice(0, 2)
      await h.attempt('levels', () => gatherLevels(S, 27 + 3 * trip.length), 5)
      if (count(bot, 'lapis_lazuli') < 3 * trip.length && nether()) await h.attempt('home for lapis', () => throughPortal(S), 3)
      if (!nether() && count(bot, 'lapis_lazuli') < 3 * trip.length) await h.attempt('lapis', () => gatherOres(S, { lapis_lazuli: 3 * plain(bot).length }), 3)
      if (S.library.nether !== nether()) await h.attempt('to the side of the table', () => throughPortal(S), 3)
      await h.attempt('back to the table', () => toTable(S), 5)
      await h.attempt('tidy the room', () => (S.library ? tidyLibrary(S, h) : null), 3)
      if (!S.library) { await room(true); continue }
      await sync(bot)
      for (const k of trip) {
        if (bot.experience.level < 30) break
        await h.attempt(`enchant ${k}`, () => enchantPiece(S, k), 4)
        mark(k)
      }
    }
    await h.wearArmor()
    return { marks, set: Object.fromEntries(ORDER.map((k) => [k, enchantsOf(bot, pieceOf(bot, k)).map((e) => `${e.name} ${e.level}`)])) }
  } finally { bot.bagKeeps = null }
}
