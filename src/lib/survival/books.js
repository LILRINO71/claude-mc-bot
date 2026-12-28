// From gear enchanted at the table to the best there is: books from librarians,
// put on at an anvil. A librarian who sells Mending never runs out of it, so one
// is enough for every piece. The anvil travels in the bag, and the smithing table
// keeps all enchantments, so this works before and after the netherite.

import { Abort, check, sleep, count, has, ironCount, plankEquiv, planksByKind, ensureItem, placeNear, pickUpPlaced, dropJunk, makeRoom, smelt, goto, GoalReach, digAt, collectDrops } from './core.js'
import { gatherOres, KEEPS } from './netherite.js'
import { gatherWood, exposed, climb } from './gather.js'
import { walkNear } from './places.js'
import { gatherBooks, gatherLevels, ORDER, SLOT, pieceOf } from './enchant.js'
import { villagers, villagerOf, openTrades, closeTrades, gatherEmeralds, toVillage, reroll, retrain, villageLibrarian, crossOff, ofHall, buy } from './villagers.js'
import { enchantsOf } from '../enchants.js'

const BAG = new RegExp(KEEPS.source + '|leather|sugar_cane|^paper$|book|lapis|lectern|emerald|anvil')
const ALL = { unbreaking: 3, mending: 1 }
export const WISH = {
  helmet: { ...ALL, protection: 4, respiration: 3, aqua_affinity: 1 }, chestplate: { ...ALL, protection: 4 },
  leggings: { ...ALL, protection: 4 }, boots: { ...ALL, protection: 4, feather_falling: 4, depth_strider: 3 },
  sword: { ...ALL, sharpness: 5, looting: 3, fire_aspect: 2, sweeping_edge: 3 },
  axe: { ...ALL, sharpness: 5, efficiency: 5 }, shovel: { ...ALL, efficiency: 5 }, pickaxe: { ...ALL, efficiency: 5, fortune: 3 },
}

// What `book` ([{ name, level }]) does for a piece that has `own`: how many of our
// wishes come true or nearer. An enchantment that clashes with one on the piece
// is lost, and two of the same level make the next one.
export function gain(registry, kind, own, book) {
  let n = 0
  for (const { name, level } of book) {
    const want = WISH[kind][name]
    if (!want || own.some((o) => registry.enchantmentsByName[name]?.exclude.includes(o.name))) continue
    const has = own.find((o) => o.name === name)?.level ?? 0
    const then = has === level ? level + 1 : Math.max(has, level)
    if (has < want && then > has) n += Math.min(then, want) === want ? 1 : 0.3
  }
  return n
}

// [{ kind, name, level }] that is still missing.
export const missing = (bot) => ORDER.flatMap((kind) => {
  const i = pieceOf(bot, kind)
  const own = i ? enchantsOf(bot, i) : []
  return i ? Object.entries(WISH[kind]).filter(([name, level]) => gain(bot.registry, kind, own, [{ name, level }])).map(([name, level]) => ({ kind, name, level })) : []
})

// The piece this book does most for: { kind, n } or null.
const bestFor = (bot, book) => ORDER.map((kind) => { const i = pieceOf(bot, kind); return { kind, n: i ? gain(bot.registry, kind, enchantsOf(bot, i), book) : 0 } })
  .reduce((a, b) => (b.n > (a?.n ?? 0) ? b : a), null)
const isBook = (i) => i?.name === 'enchanted_book'

async function getAnvil(S) {
  const { bot } = S
  const near = bot.findBlock({ matching: ['anvil', 'chipped_anvil', 'damaged_anvil'].map((n) => bot.registry.blocksByName[n].id), maxDistance: 8 })
  if (near) {
    if (near.position.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.62, 0)) > 4) await goto(S, new GoalReach(near.position, 3.5), { timeout: 15000 })
    return bot.blockAt(near.position)
  }
  const name = ['damaged_anvil', 'chipped_anvil', 'anvil'].find((n) => has(bot, n))
  if (!name) {
    // Counted again after each lot: a fresh pickaxe on the way is made of the same iron. Three
    // ingots short, they were made into blocks and back 64 times, and there was no anvil.
    for (let i = 0; i < 4; i++) {
      const iron = 31 - ironCount(bot)
      if (iron <= 0) break
      if (count(bot, 'raw_iron') < iron) await gatherOres(S, { raw_iron: iron, coal: Math.max(8, count(bot, 'coal')) })
      await smelt(S, 'raw_iron', iron, { fuel: 'coal' })
      await pickUpPlaced(S, 'furnace')
    }
    await ensureItem(S, 'anvil', 1)
  }
  const b = await placeNear(S, name ?? 'anvil')
  S.placed.push(b.position)
  return bot.blockAt(b.position)
}

// One book from the bag onto a piece. Returns the levels it took.
async function applyBook(S, kind, book) {
  const { bot } = S
  const want = JSON.stringify(enchantsOf(bot, book))
  const { name } = pieceOf(bot, kind)
  const before = JSON.stringify(enchantsOf(bot, pieceOf(bot, kind)))
  const [slot, dest] = SLOT[kind] ?? []
  const anvil = await getAnvil(S)
  if (slot && bot.inventory.slots[slot]?.name === name) { await makeRoom(bot, 1); await bot.unequip(dest) }
  let cost = null
  const bar = (p) => { if (p.property === 0) cost = p.value }
  let w = null
  bot.handBusy = true
  bot._client.on('craft_progress_bar', bar)
  try {
    w = await bot.openBlock(anvil)
    const put = async (to, fits) => {
      const from = w.slots.findIndex((i, k) => k >= w.inventoryStart && k < w.inventoryEnd && i && fits(i))
      if (from < 0) throw new Error('not in the bag any more')
      await bot.clickWindow(from, 0, 0)
      await bot.clickWindow(to, 0, 0)
    }
    await put(0, (i) => i.name === name && JSON.stringify(enchantsOf(bot, i)) === before)
    await put(1, (i) => isBook(i) && JSON.stringify(enchantsOf(bot, i)) === want)
    for (let i = 0; i < 40 && !(cost > 0 && (w.slots[2] || cost > bot.experience.level)); i++) await sleep(50)
    if (!(cost > 0)) throw new Error('the anvil does not take them')
    if (cost >= 40) throw new Error('too expensive')
    if (cost > bot.experience.level) { S.log('survival', `${name}: the anvil wants ${cost} levels, we have ${bot.experience.level}`); return { short: cost } }
    if (!w.slots[2]) throw new Error('nothing came out')
    const to = w.slots.findIndex((i, k) => k >= w.inventoryStart && k < w.inventoryEnd && !i)
    if (to < 0) throw new Error('no room in the bag')
    await bot.clickWindow(2, 0, 0)
    await bot.clickWindow(to, 0, 0)
  } finally {
    bot._client.off('craft_progress_bar', bar)
    if (w) { try { bot.closeWindow(w) } catch {} } // gives back what still lies in it
    await sleep(300)
    await Promise.race([bot._syncWindow(bot.inventory), sleep(1500)])
    bot.handBusy = false
    const item = slot && bot.inventory.items().find((i) => i.name === name)
    if (item && !bot.inventory.slots[slot]) { try { await bot.equip(item, dest) } catch (err) { S.log('survival', `equip ${name}: ${err.message}`) } }
  }
  const got = enchantsOf(bot, pieceOf(bot, kind))
  if (JSON.stringify(got) === before) throw new Error('the anvil changed nothing')
  S.log('survival', `${name}: ${got.map((e) => `${e.name} ${e.level}`).join(', ')} for ${cost} levels`)
  return { cost }
}

// Every book in the bag that is of use goes on its piece.
export async function useBooks(S) {
  const { bot } = S
  S.badBooks ??= new Set()
  let used = 0
  for (;;) {
    check(S)
    const book = bot.inventory.items().filter(isBook).map((i) => ({ i, e: enchantsOf(bot, i) })).map((b) => ({ ...b, to: bestFor(bot, b.e) }))
      .filter((b) => b.to && !S.badBooks.has(`${b.to.kind} ${JSON.stringify(b.e)}`)).sort((a, b) => b.to.n - a.to.n)[0]
    if (!book) break
    try {
      const { short } = await applyBook(S, book.to.kind, book.i)
      if (!short) { used++; continue }
      await pickUpPlaced(S, 'anvil')
      await gatherLevels(S, short)
    } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `book for the ${book.to.kind}: ${err.message}`)
      S.badBooks.add(`${book.to.kind} ${JSON.stringify(book.e)}`)
    }
  }
  for (const n of ['anvil', 'chipped_anvil', 'damaged_anvil']) await pickUpPlaced(S, n)
  return used
}

// The cheapest useful book that the librarians here sell now.
async function onOffer(S, most) {
  const { bot } = S
  S.unasked = false // one of them we could not get to
  let best = null
  for (const v of villagers(bot).filter((e) => villagerOf(e).job === 'librarian')) {
    let w
    try { w = await openTrades(S, v) } catch (err) {
      if (err instanceof Abort) throw err
      S.log('trade', `librarian at ${v.position.floored()}: ${err.message}`)
      S.unasked = true
      continue
    }
    for (const t of w.trades) {
      if (!isBook(t.outputItem) || t.tradeDisabled || t.realPrice > most) continue
      const e = enchantsOf(bot, t.outputItem)
      const n = bestFor(bot, e)?.n ?? 0
      if (n && (!best || t.realPrice / n < best.price / best.n)) best = { price: t.realPrice, n, e, key: JSON.stringify(e), at: v.position.clone() }
    }
    await closeTrades(S, w)
  }
  return best
}

// No village need have a lectern, but one can be made for a villager of the hall.
async function lecterns(S) {
  const { bot } = S
  // Two: while one lies on the ground the other one closes the cell, see reroll.
  const need = () => 2 - count(bot, 'lectern')
  if (need() > 0) {
    // And one to pay with: it went into the lectern, he offered Mending, and nothing was bought.
    const books = () => count(bot, 'bookshelf') * 3 + count(bot, 'book') - (need() - 1) * 3 - 1
    await gatherBooks(S, { leather: () => Math.max(0, 3 - books() - count(bot, 'leather')), cane: () => Math.max(0, (3 - books()) * 3 - count(bot, 'paper') - count(bot, 'sugar_cane')) })
    if (Math.max(0, ...planksByKind(bot)) < 12 * need()) await gatherWood(S, 4 * need())
    // Of two kinds the wood may not do, two kinds do not mix: some more of it, not the end of the errand.
    for (let i = 0; need() > 0; i++) {
      try { await ensureItem(S, 'lectern', 2) } catch (err) {
        if (err instanceof Abort || i >= 3 || !/_(log|planks)/.test(err.message)) throw err
        await gatherWood(S, 3)
      }
    }
  }
}

async function ownLibrarian(S) {
  await lecterns(S)
  return retrain(S, 'lectern')
}

// Books to pay with, from a librarian who sells shelves: one is three books when it breaks. A
// cow for the leather was 35 minutes away once, with Mending on offer here.
async function shelfBooks(S) {
  const { bot } = S
  const price = [...(S.offers?.values() ?? [])].filter((o) => o.at.distanceTo(bot.entity.position) < 48)
    .flatMap((o) => o.trades.map((t, i) => (o.left[i] > 0 ? Number(/^(\d+) emerald -> 1 bookshelf$/.exec(t)?.[1]) : NaN))).filter((n) => n <= 16).sort((a, b) => a - b)[0]
  if (!price) return false
  try {
    if (count(bot, 'emerald') < price) await gatherEmeralds(S, price)
    if (!has(bot, 'bookshelf')) await buy(S, 'bookshelf', 1, { max: price + 2 })
    if (!bot.inventory.emptySlotCount()) await makeRoom(bot, 2)
    const b = await placeNear(S, 'bookshelf')
    await digAt(S, b.position, { reach: true })
    await collectDrops(S, b.position, 5, 3000)
    S.log('trade', `a bookshelf for ${price} emeralds: ${count(bot, 'book')} books`)
  } catch (err) { if (err instanceof Abort) throw err; S.log('trade', `books from a shelf: ${err.message}`) }
  return has(bot, 'book')
}

export async function perfect(S, { minutes = 90, most = 45 } = {}) {
  const { bot } = S
  let end = Date.now() + minutes * 60000
  const from = missing(bot).length
  let moves = 0 // villages in which nobody sold us a book
  let lost = 0 // rounds in a row in which we got to no librarian
  const kept = bot.wanted
  bot.wanted = (n) => /^(book|bookshelf|lectern|paper|leather|sugar_cane|enchanted_book|.*anvil)$/.test(n) || !!kept?.(n)
  const keeps = bot.bagKeeps
  bot.bagKeeps ??= BAG // the loot of a dozen chests left no room for a lectern
  try {
    await dropJunk(bot, 8) // here and not in front of the librarian, where we walk over it again
    await useBooks(S)
    while (missing(bot).length && Date.now() < end) {
      check(S)
      await gatherEmeralds(S, Math.max(1, Math.min(8, count(bot, 'emerald')))) // to the village, where they live
      // The book first: he only keeps an offer once he has sold.
      if (!has(bot, 'book') && !(await shelfBooks(S))) await gatherBooks(S, { leather: () => (has(bot, 'book') || has(bot, 'leather') ? 0 : 1), cane: () => (has(bot, 'book') ? 0 : Math.max(0, 3 - count(bot, 'paper') - count(bot, 'sugar_cane'))) })
      if (!has(bot, 'book') && plankEquiv(bot) < 8) await gatherWood(S, 3)
      await ensureItem(S, 'book', 1)
      // The iron for the anvil came from a mine: up again first.
      if (S.hall && S.hall.cells[0].y - bot.entity.position.y > 5 && !exposed(bot)) await climb(S)
      if (!S.leftHall && S.hall?.stations.includes('lectern')) await walkNear(S, S.hall.cells[0], 8)
      await toVillage(S) // with the emeralds in the bag nobody went there: one looked for librarians in a dungeon
      let offer = await onOffer(S, most)
      if (!offer && S.unasked && lost++ < 3) { await sleep(5000); continue }
      if (!offer) {
        // What most pieces lack comes first: whoever has sold once keeps his offers.
        const lack = {}
        for (const m of missing(bot)) lack[m.name] = (lack[m.name] ?? 0) + 1
        const top = Math.max(...Object.values(lack))
        const good = (t) => isBook(t.outputItem) && t.realPrice <= most && enchantsOf(bot, t.outputItem).some((e) => (lack[e.name] ?? 0) >= Math.min(top, 4) && (bestFor(bot, [e])?.n ?? 0) >= 1)
        let found = null
        // A lectern of the village without a librarian anywhere: nobody came to three of those in a
        // row, a minute and a half each, and then one without work took ours in seconds.
        const idle = (p) => !ofHall(S, p) && !villagers(bot, 64).some((v) => villagerOf(v).job === 'librarian')
        for (const p of bot.findBlocks({ matching: bot.registry.blocksByName.lectern.id, maxDistance: 48, count: 8 })) if (!found && !idle(p)) found = await reroll(S, p, good, 100).catch((err) => { if (err instanceof Abort) throw err; S.log('trade', `lectern at ${p}: ${err.message}`); return null })
        // One who has sold keeps his books: for other ones another villager of the hall.
        if (!found && !S.leftHall && S.hall?.stations.some((n, i) => n !== 'lectern' || !S.hall.closed.has(i))) {
          const p = await ownLibrarian(S).catch((err) => { if (err instanceof Abort || !/nobody in the hall/.test(err.message)) throw err; return null })
          // He may have got out: then the next one of the hall.
          for (let k = 0, q = p; k < 2 && !found; k++) {
            if (!q) break
            let fail = null
            found = await reroll(S, q, good, 100).catch((err) => { if (err instanceof Abort) throw err; fail = err; S.log('trade', `our librarian: ${err.message}`); return null })
            // The lecterns are gone, and what they are made of grows elsewhere.
            if (/^need .*(sugar_cane|leather|paper|book)/.test(fail?.message)) await lecterns(S)
            if (/ is empty$/.test(fail?.message)) q = await ownLibrarian(S).catch((err) => { if (err instanceof Abort) throw err; S.log('trade', `another librarian: ${err.message}`); return null })
          }
        }
        // Six worlds ended here, without a hall or with nobody left in it, among villagers
        // whom nobody had offered a lectern.
        if (!found) {
          await lecterns(S)
          found = await villageLibrarian(S, good).catch((err) => { if (err instanceof Abort) throw err; S.log('trade', `a librarian of the village: ${err.message}`); return null })
        }
        if (!found && moves++ < 3) { S.log('trade', 'no librarian here sells what we lack: on to the next village'); crossOff(S); S.folkAt = null; S.leftHall = true; continue }
        if (!found) throw new Error('no librarian here sells what we lack')
        offer = await onOffer(S, most)
        if (!offer) throw new Error('the librarian took his offer back')
      }
      if (bot.entity.position.distanceTo(offer.at) > 5) await walkNear(S, offer.at, 4)
      if (count(bot, 'emerald') < offer.price) await gatherEmeralds(S, offer.price)
      if (bot.entity.position.distanceTo(offer.at) > 24) await walkNear(S, offer.at, 4) // they came from another village
      if (!has(bot, 'book') && !(await shelfBooks(S))) continue // the last one went into a lectern
      if (bot.inventory.emptySlotCount() < 2) await makeRoom(bot, 3, offer.at) // the coal for the emeralds filled the bag
      // The price goes up with every one he sells: ask again, and earn what is short now.
      try { await buy(S, (t) => isBook(t.outputItem) && JSON.stringify(enchantsOf(bot, t.outputItem)) === offer.key, 1, { max: offer.price + 8 }) } catch (err) {
        if (err instanceof Abort || lost++ > 3) throw err
        S.log('trade', `book for ${offer.price}: ${err.message}`)
        continue
      }
      await useBooks(S)
      lost = 0
      end = Math.max(end, Date.now() + 60 * 60000) // as long as it goes on, so do we
    }
  } finally { bot.wanted = kept; bot.bagKeeps = keeps; S.leftHall = false }
  const left = missing(bot)
  S.log('survival', `gear: ${from - left.length} wishes came true, ${left.length} left`)
  return { done: from - left.length, left: left.map((m) => `${m.kind} ${m.name} ${m.level}`) }
}
