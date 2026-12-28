// Villagers: what they want, what they sell, and how to keep them in one place.
//
// The hall makes use of how they pick a job. A villager without one walks to the
// nearest free work station and stays beside it. Each cell has its station in
// front and is open at the back, so the only place to stand beside the station
// is inside. When he is in, the back is closed. Nobody has to be pushed around.
// Until then two blocks stand before each station, or he would come to the front.
//
// From the side, back to the left, with v where the villager ends up:
//   ####      roof
//   .. x      we look in over the station
//   .vSx      S the station, x the blocks that go when he is in

import { Vec3 } from 'vec3'
import { Abort, check, sleep, count, has, findItem, plankEquiv, planksByKind, waitCombat, ensureItem, smelt, pickUpPlaced, collectDrops, digAt, placeAt, placeNear, dropJunk, makeRoom, goto, goals, cobbleCount, ironCount, liquidNear } from './core.js'
import { climb, exposed, isNight, gatherWood, mine } from './gather.js'
import { harvestCrops } from './extra.js'
import { tunnel, near } from './tunnel.js'
import { getFlint } from './netherite.js'
import { enchantsOf } from '../enchants.js'
import { findPlace, nearestPlace, walkNear } from './places.js'

const JOBS = ['none', 'armorer', 'butcher', 'cartographer', 'cleric', 'farmer', 'fisherman', 'fletcher', 'leatherworker', 'librarian', 'mason', 'nitwit', 'shepherd', 'toolsmith', 'weaponsmith']
export const STATIONS = {
  blast_furnace: 'armorer', smoker: 'butcher', cartography_table: 'cartographer', brewing_stand: 'cleric', composter: 'farmer', barrel: 'fisherman',
  fletching_table: 'fletcher', cauldron: 'leatherworker', lectern: 'librarian', stonecutter: 'mason', loom: 'shepherd', smithing_table: 'toolsmith', grindstone: 'weaponsmith',
}

const wool = (n) => n.endsWith('_wool')
// What we hold on to when a villager would buy it: name -> how many stay.
const RESERVE = [[/^diamond|netherite|^emerald/, Infinity], [/^iron_ingot$/, 12], [/^gold_ingot$/, 12], [/^coal$/, 16], [/^stick$/, 8], [/^flint$/, 1], [/^(bread|cooked_|baked)/, 24],
  [/^arrow$/, 64], [/_(pickaxe|sword|axe|shovel|helmet|chestplate|leggings|boots)$|shield|bow$|bucket|totem/, Infinity], [/^(cobblestone|cobbled_deepslate)$/, 64], [/^(book|leather|paper)$/, 0]]
// What the errand for emeralds keeps in the bag (wares) is there to be sold.
const wares = (n) => /^(wheat|potato|carrot|beetroot|stick|coal|hay_block|emerald|sand|glass|glass_pane)$|_table$|composter/.test(n)
// In full diamond or better the other diamonds are money: a smith who has risen pays an emerald each.
const dressed = (bot) => [5, 6, 7, 8].every((i) => /^(diamond|netherite)_/.test(bot.inventory.slots[i]?.name ?? ''))
const spare = (bot, name) => name === 'diamond' && dressed(bot) ? Math.max(0, count(bot, name) - 24) : ((bot.wanted?.wares ? bot.wanted.others : bot.wanted)?.(name) ? 0 : Math.max(0, count(bot, name) - (RESERVE.find(([r]) => r.test(name))?.[1] ?? 0)))

// { job, level, baby } of a villager.
export function villagerOf(e) {
  const d = Object.values(e.metadata ?? {}).find((m) => m && typeof m === 'object' && 'level' in m && ('villagerProfession' in m || 'profession' in m))
  const p = d?.villagerProfession ?? d?.profession
  return { job: typeof p === 'number' ? JOBS[p] : p ? String(p).replace('minecraft:', '') : 'none', level: d?.level ?? 1, baby: e.metadata?.[16] === true }
}

export const villagers = (bot, range = 64) => Object.values(bot.entities)
  .filter((e) => e.name === 'villager' && e.isValid && !villagerOf(e).baby && e.position.distanceTo(bot.entity.position) < range)
  .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))

// ---------- the trade window ----------

// Our own walls against the night stay standing in front of a cell: from behind two blocks
// of dirt nobody trades, and the hall of four was given up for it.
async function clearFront(S, at) {
  for (const y of [1, 0]) {
    const p = at.offset(0, y, 0)
    if (S.bot.blockAt(p)?.boundingBox !== 'block') continue
    await goto(S, new goals.GoalNear(at.x, at.y, at.z + 1, 1), { timeout: 8000, tries: 1, dig: false }).catch((err) => { if (err instanceof Abort) throw err })
    try { await digAt(S, p, { reach: true }); S.log('hall', `cleared the front of a cell at ${p}`) } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `front at ${p}: ${err.message}`) }
  }
}

let theBot = null // for the names of enchantments
export async function openTrades(S, v) {
  const { bot } = S
  theBot = bot
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  // To the nearest part of him, as the server measures it.
  const close = () => {
    const e = eye()
    const p = v.position
    const gap = (n, lo, hi) => Math.max(lo - n, 0, n - hi)
    return Math.hypot(gap(e.x, p.x - 0.3, p.x + 0.3), gap(e.y, p.y, p.y + 1.95), gap(e.z, p.z - 0.3, p.z + 0.3)) < 2.7
  }
  // He walks on while we come: most of the misses ended four to seven blocks from him.
  const beside = () => Math.abs(v.position.y - bot.entity.position.y) < 2 && Math.hypot(v.position.x - bot.entity.position.x, v.position.z - bot.entity.position.z) < 9
  for (let i = 0; i < (beside() ? 12 : 4) && !close(); i++) {
    check(S)
    await waitCombat(S)
    if (bot.entity.isInWater) await S.escapeWater?.() // a field has water in the middle
    const cell = S.hall?.cells.find((c) => inCell(c, v))
    const at = cell ? cell.plus(S.hall.front) : null
    if (at) await clearFront(S, at)
    // He sits behind a door or down in a pit: through the wall then, once.
    if (i === 1 && !at) { await tunnel(S, (b) => near(b, v.position.floored(), 2), { tries: 1 }).catch((err) => { if (err instanceof Abort) throw err }); continue }
    await goto(S, at ? new goals.GoalBlock(at.x, at.y, at.z) : new goals.GoalNear(v.position.x, v.position.y, v.position.z, 1.6), { timeout: i ? 12000 : 7000, tries: 1, dig: false }).catch((err) => { if (err instanceof Abort) throw err })
    if (at) await lean(S, at.offset(0, 0, -1), close, 600) // he stands at the back of his cell: right up to the station
  }
  if (!close()) throw new Error(`cannot get to the villager at ${v.position.floored()} from ${bot.entity.position.floored()}`)
  bot.handBusy = true
  let w = null
  try {
    for (const c of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) bot.setControlState(c, false)
    // Whoever has traded once keeps his work for good, also on level 1.
    bot._client.once('trade_list', (p) => { if (p.experience > 0) S.bad.add(`keeps ${v.uuid ?? v.id}`) })
    // Food or a bucket in the hand is no matter, a name tag or a lead would be.
    w = await Promise.race([bot.openVillager(v), sleep(2500).then(() => { throw new Error('the villager does not trade now') })])
    return w
  } catch (err) {
    bot.handBusy = false
    bot._client.removeAllListeners('trade_list') // mineflayer leaves one behind for every window that did not open
    if (bot.currentWindow) bot.closeWindow(bot.currentWindow)
    throw err
  }
}
export async function closeTrades(S, w) {
  try { S.bot.closeWindow(w) } catch {}
  S.bot._client.removeAllListeners('trade_list') // mineflayer only takes it off when the server closes the window
  await sleep(250)
  S.bot.handBusy = false
}

// The guard for the night only knows the open air: under the roof of a house we stood beside a
// lectern until the morning, ten minutes, with the bed in the bag.
async function nightOut(S) {
  await S.nightGuard?.()
  if (isNight(S.bot) && !exposed(S.bot)) await S.bedtime?.()
}

// Will he never take other work? What he has learnt only his trade window tells: a toolsmith in
// the hall, level 1, had sold something, and the lectern stood before him for eight minutes.
async function settled(S, v) {
  const { job, level } = villagerOf(v)
  const kept = () => S.bad.has(`keeps ${v.uuid ?? v.id}`)
  if (job === 'none' || level > 1 || kept()) return job !== 'none'
  try { await closeTrades(S, await openTrades(S, v)) } catch (err) { if (err instanceof Abort) throw err }
  return kept()
}

const inBag = (w, name) => w.slots.slice(w.inventoryStart, w.inventoryEnd).reduce((n, i) => n + (i?.name === name ? i.count : 0), 0)
const usesLeft = (t) => (t.tradeDisabled ? 0 : t.maximumNbTradeUses - t.nbTradeUses)
const books = (i) => { const e = i.name === 'enchanted_book' ? enchantsOf(theBot, i) : []; return e.length ? ` (${e.map((x) => `${x.name} ${x.level}`).join(', ')})` : '' }
const show = (t) => `${t.realPrice} ${t.inputItem1.name}${t.hasItem2 ? ` + ${t.inputItem2.count} ${t.inputItem2.name}` : ''} -> ${t.outputItem.count} ${t.outputItem.name}${books(t.outputItem)}`

// Trade number i up to `n` times. Choosing it makes the server lay out the price
// by itself. A shift click on the result then trades for as long as it lasts.
async function deal(S, w, i, n) {
  const { bot } = S
  const t = w.trades[i]
  let done = 0
  // The library waits twenty seconds for news of a slot that may not change, and then the rest
  // of the goods stayed unsold. We count in the bag what came of a click.
  const click = (...a) => Promise.race([bot.clickWindow(...a).catch(() => {}), sleep(3000)])
  n = Math.min(n, usesLeft(t))
  while (done < n) {
    // What an earlier choice laid out still counts: the server puts it back first.
    const hold = (name) => inBag(w, name) + [0, 1].reduce((k, j) => k + (w.slots[j]?.name === name ? w.slots[j].count : 0), 0)
    const can = Math.min(Math.floor(hold(t.inputItem1.name) / t.realPrice), t.hasItem2 ? Math.floor(hold(t.inputItem2.name) / t.inputItem2.count) : Infinity)
    if (can < 1) { if (!done) S.log('trade', `cannot pay ${show(t)}: ${hold(t.inputItem1.name)} ${t.inputItem1.name}, ${t.hasItem2 ? `${hold(t.inputItem2.name)} ${t.inputItem2.name}` : ''}`); break }
    if (!w.slots.slice(w.inventoryStart, w.inventoryEnd).some((s) => !s || s.name === t.outputItem.name && s.count + t.outputItem.count <= s.stackSize)) { S.log('trade', `no room in the bag for ${t.outputItem.name}`); break }
    const had = inBag(w, t.outputItem.name)
    w.selectedTrade = t // the library reads it at every click
    bot._client.write('select_trade', { slot: i })
    for (let k = 0; k < 20 && w.slots[2]?.name !== t.outputItem.name; k++) await sleep(25)
    if (w.slots[2]?.name !== t.outputItem.name) { S.log('trade', `he lays out ${w.slots[2]?.name} for ${show(t)}`); break }
    // One by one when we want fewer than the price that lies there would buy.
    const lies = Math.floor((w.slots[0]?.count ?? 0) / t.realPrice)
    if (n - done >= lies) await click(2, 0, 1)
    else {
      await click(2, 0, 0)
      let to = w.slots.findIndex((s, k) => k >= w.inventoryStart && k < w.inventoryEnd && s?.name === t.outputItem.name && s.count + t.outputItem.count <= s.stackSize)
      if (to < 0) to = w.slots.findIndex((s, k) => k >= w.inventoryStart && k < w.inventoryEnd && !s)
      await click(to, 0, 0)
    }
    for (let k = 0; k < 12 && inBag(w, t.outputItem.name) <= had; k++) await sleep(25)
    await sleep(60)
    const got = Math.round((inBag(w, t.outputItem.name) - had) / t.outputItem.count)
    if (got < 1) break
    done += got
  }
  t.nbTradeUses += done
  if (done) S.log('trade', `${done} x ${show(t)}`)
  return done
}

// What he offers, for the plans of `earn`.
function noteOffers(S, v, w) {
  S.offers ??= new Map()
  S.offers.set(v.uuid ?? v.id, { ...villagerOf(v), at: v.position.clone(), trades: w.trades.map(show), left: w.trades.map(usesLeft) })
}

// ---------- other offers ----------

// He may stand right there, with nothing to do and nowhere to go: step in and push
// him out.
async function putStation(S, table, station) {
  for (let k = 0; ; k++) {
    try { return await placeAt(S, table, station) } catch (err) { if (err instanceof Abort || k > 3 || !/refused/.test(err.message)) throw err }
    await goto(S, new goals.GoalBlock(station.x, station.y, station.z), { timeout: 4000, tries: 1, dig: false }).catch((err) => { if (err instanceof Abort) throw err })
    await sleep(400)
  }
}

// A block over the station of a cell: when the station is taken away, the hole is one
// block high and he stays in. Without it he was out within two seconds and took the
// composter next door. We reach him through it all the same.
const LIDS = ['cobblestone', 'cobbled_deepslate', 'stone', 'andesite', 'diorite', 'granite', 'dirt', 'netherrack']
async function lid(S, station) {
  const { bot } = S
  const p = station.offset(0, 1, 0)
  if (bot.blockAt(p)?.boundingBox === 'block') return
  const stone = LIDS.find((n) => has(bot, n))
  if (!stone) { S.log('hall', 'no block to shut the cell with'); return }
  try { await placeAt(S, stone, p) } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `lid at ${p}: ${err.message}`) }
}

// The lid, and only when it is on do we take the station away: without it he is out at once.
// He may stand in the low base of a brewing stand, with his head where the lid goes.
async function shutLid(S, station) {
  const { bot } = S
  const top = station.offset(0, 1, 0)
  const on = () => bot.blockAt(top)?.boundingBox === 'block'
  const inWay = () => villagers(bot, 6).some((v) => Math.abs(v.position.x - top.x - 0.5) < 0.8 && Math.abs(v.position.z - top.z - 0.5) < 0.8 && Math.abs(v.position.y - station.y) < 1.5)
  for (const end = Date.now() + 60000; Date.now() < end && !on() && LIDS.some((n) => has(bot, n));) {
    check(S)
    await waitCombat(S)
    if (!inWay()) await lid(S, station)
    await sleep(500)
  }
  return on()
}

// A step or two in a straight line, without a path: the hole of a cell is no way for
// the path finder. Ends when done() says so.
async function lean(S, p, done, ms = 1500) {
  const { bot } = S
  try {
    for (const end = Date.now() + ms; Date.now() < end && !done();) {
      check(S)
      await bot.lookAt(p.offset(0.5, 1.2, 0.5), true)
      bot.setControlState('forward', Math.hypot(bot.entity.position.x - p.x - 0.5, bot.entity.position.z - p.z - 0.5) > 0.15)
      await sleep(50)
    }
  } finally { bot.setControlState('forward', false) }
}

// Before a cell is opened: blocks round the place in front of it, with us inside. However we
// went about it, he slipped past us when the lid was off, after fifteen to eighty offers.
// Returns what we put there, or null when a side stays open.
async function shutIn(S, front) {
  const { bot } = S
  const put = []
  for (const [x, z] of [[0, 1], [-1, 0], [1, 0]]) {
    for (const y of [0, 1]) {
      const p = front.offset(x, y, z)
      if (bot.blockAt(p)?.boundingBox === 'block') continue
      const stone = LIDS.find((n) => has(bot, n))
      try { if (!stone) throw new Error('no blocks'); await placeAt(S, stone, p); put.push(p) } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `cannot close ourselves in at ${p}: ${err.message}`); await letOut(S, put); return null }
    }
  }
  return put
}
async function letOut(S, put) {
  for (const p of [...put].reverse()) try { await digAt(S, p, { reach: true }) } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `our way out at ${p}: ${err.message}`) }
}

// Out of the hole and the lid on again. We push him to the end of his cell first, or he comes
// out right behind us. He can walk through us: once he stood in front with us, the lid went
// on, and when we opened the front he was gone. Then we go in, and out again after him.
async function backOut(S, station) {
  const { bot } = S
  const front = station.offset(0, 0, 1)
  const end = station.offset(0, 0, -2)
  const him = () => villagers(bot, 6).map((v) => v.position.minus(station)).filter((p) => p.x > 0 && p.x < 1 && Math.abs(p.y) < 1 && p.z < 2 && p.z > -2.1).sort((a, b) => b.z - a.z)[0]
  for (let k = 0; k < 12; k++) {
    if (him() && him().z > bot.entity.position.z - station.z) await lean(S, end, () => !him() || him().z < bot.entity.position.z - station.z || him().z < -0.5, 8000)
    await lean(S, end, () => !him() || him().z < -1.1, 1500)
    await lean(S, front, () => bot.entity.position.z > station.z + 1.35)
    if ((him()?.z ?? -9) < -0.3) await lid(S, station)
    if (bot.blockAt(station.offset(0, 1, 0))?.boundingBox === 'block') return
  }
  S.log('hall', `the lid at ${station} does not go on again`)
}

// A villager nobody has traded with yet draws new offers when his station is
// taken away and put back. Again and again until `good` likes one of them.
// station: where it stands. Returns the villager, or null.
export async function reroll(S, station, good, tries = 20) {
  const { bot } = S
  const cell = S.hall?.cells.findIndex((c) => c.offset(0, 0, 1).equals(station)) ?? -1
  // Back from where the paper and the leather for a new lectern grow. One was 240 blocks
  // off, had no such place loaded, and all the books were given up.
  if (cell >= 0) await walkNear(S, station, 8)
  // Lost on the last try: the hall knows what belongs here.
  if (cell >= 0 && !STATIONS[bot.blockAt(station)?.name]) { await ensureItem(S, S.hall.stations[cell], 1); await putStation(S, S.hall.stations[cell], station) }
  const table = bot.blockAt(station)?.name
  const job = STATIONS[table]
  if (!job) throw new Error(`no work station at ${station}`)
  // Another one of the same trade may work right beside this station: not him.
  let others = new Set()
  // In the hall it is the one in this cell and nobody else: the librarian two cells on had sold,
  // so he kept his offers, and after five seconds the new one was given up.
  const workers = () => villagers(bot, 64).filter((v) => villagerOf(v).job === job && !others.has(v.id) && (cell >= 0 ? inCell(S.hall.cells[cell], v) : v.position.distanceTo(station) < 12)).sort((a, b) => a.position.distanceTo(station) - b.position.distanceTo(station))
  const at = () => workers()[0]
  const walled = cell >= 0
  let shy = 0 // times in a row that he did not trade
  const until = async (fn, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { check(S); await waitCombat(S); if (fn()) return true; await sleep(100) } return false }
  if (walled) {
    await clearFront(S, station.offset(0, 0, 1))
    await goto(S, new goals.GoalNear(station.x, station.y, station.z + 1, 1), { timeout: 8000, tries: 1, dig: false }).catch((err) => { if (err instanceof Abort) throw err })
    await lid(S, station)
  }
  const fetchOut = async () => {
    // It may lie where it stood, out of reach from the front of the cell.
    // Off with the lid then, and into the hole: we fill it, so he stays in.
    for (let k = 0; k < 3 && !has(bot, table); k++) {
      if (bot.inventory.emptySlotCount() < 2) await makeRoom(bot, 3, station)
      const front = station.offset(0, 0, 1)
      if (walled) await clearFront(S, front)
      if (walled) await goto(S, new goals.GoalBlock(front.x, front.y, front.z), { timeout: 6000, tries: 2, dig: false }).catch((err) => { if (err instanceof Abort) throw err; S.log('trade', `to the front of the cell: ${err.message}`) })
      let pen = null
      if (walled) {
        // Most of them can be had with the lid on, from right in front of the hole.
        await lean(S, station, () => has(bot, table), 600)
        if (await until(() => has(bot, table), 300)) break
        pen = await shutIn(S, front)
        if (!pen) break
        await digAt(S, station.offset(0, 1, 0), { reach: true })
      }
      if (walled) await lean(S, station, () => has(bot, table))
      else await goto(S, new goals.GoalBlock(station.x, station.y, station.z), { timeout: 4000, tries: 1, dig: false }).catch((err) => { if (err instanceof Abort) throw err })
      // Up to the thing itself: it lay in the corner of the block, and we stood a hand too far off.
      const it = has(bot, table) ? null : Object.values(bot.entities).find((e) => e.name === 'item' && e.getDroppedItem?.()?.name === table && e.position.distanceTo(station) < 4 && Math.abs(e.position.y - bot.entity.position.y) < 1.5)
      if (it) await lean(S, it.position.offset(-0.5, 0, -0.5), () => has(bot, table) || !it.isValid)
      await until(() => has(bot, table), 1000)
      if (walled) { await backOut(S, station); await letOut(S, pen) }
    }
  }
  for (let i = 1; i <= tries; i++) {
    // By night nobody looks for work, and one out of work wanders about first.
    for (let k = 0; k < (walled ? 25 : 4) && !(await until(at, walled ? 6000 : k ? 30000 : 4000)); k++) {
      // Somebody outside has his eye on it and holds it for a minute without ever getting
      // there. Set down anew, it goes to whoever looks first: the one in the cell in the end.
      if (walled && k % 2 && !isNight(bot)) {
        if (k === 1) S.log('trade', `nobody takes the ${table}: ${villagers(bot, 64).map((v) => `${villagerOf(v).job} ${v.position.minus(station).floored()}`).join(' ')}`)
        // The one in the cell has found other work meanwhile, somewhere near. Or he is out.
        const cell = station.offset(0, 0, -1)
        if (!villagers(bot, 64).some((v) => inCell(cell, v))) {
          S.hall.closed.delete(S.hall.cells.findIndex((c) => c.equals(cell)))
          throw new Error(`the cell behind the ${table} is empty`)
        }
        const sits = villagers(bot, 64).find((v) => inCell(station.offset(0, 0, -1), v))
        if (sits && await settled(S, sits)) throw new Error(`the ${villagerOf(sits).job} behind the ${table} keeps his work`)
        const other = sits && Object.keys(STATIONS).find((n) => STATIONS[n] === villagerOf(sits).job)
        if (other && other !== table) await takeOne(S, other)
        await goto(S, new goals.GoalNear(station.x, station.y, station.z, 3), { timeout: 8000, tries: 1, dig: false }).catch((err) => { if (err instanceof Abort) throw err })
        if (bot.blockAt(station)?.name === table) { await digAt(S, station, { reach: true }); await collectDrops(S, station, 5, 3000) }
        // Left lying in the hole, two lecterns were gone within ten seconds, and with them the books.
        if (!has(bot, table)) await fetchOut()
        if (!has(bot, table)) await ensureItem(S, table, 1)
        await putStation(S, table, station)
        continue
      }
      // We may stand in the way of the one who has claimed it.
      const d = bot.entity.position.minus(station)
      const f = 5 / Math.max(0.5, Math.hypot(d.x, d.z))
      if (!k) await goto(S, new goals.GoalNear(station.x + 0.5 + d.x * f, station.y, station.z + 0.5 + d.z * f, 2), { timeout: 8000, tries: 1, dig: false }).catch((err) => { if (err instanceof Abort) throw err })
      while (isNight(bot)) { check(S); await nightOut(S); await sleep(500) }
    }
    if (!at()) throw new Error(`nobody took the ${table}`)
    const v = at()
    let w
    try { w = await openTrades(S, v) } catch (err) {
      if (err instanceof Abort || shy++ > 4) throw err
      // He has just lost or found his work. Or the station did not stay where we put it.
      S.log('trade', `${job}: ${err.message}, the station: ${bot.blockAt(station)?.name}`)
      await sleep(1000)
      if (bot.blockAt(station)?.name !== table && has(bot, table)) await putStation(S, table, station)
      i--
      continue
    }
    shy = 0
    const list = w.trades.map((t) => t)
    noteOffers(S, v, w)
    await closeTrades(S, w)
    S.log('trade', `${job}, offer ${i}: ${list.map(show).join('; ')}`)
    if (list.some(good)) return v
    if (list.some((t) => t.nbTradeUses > 0) || villagerOf(v).level > 1) { // he keeps these for good
      others.add(v.id)
      if (await until(at, 5000)) continue
      return null
    }
    if (i === tries) break
    others = new Set()
    const all = workers()
    if (bot.inventory.emptySlotCount() < 2) await makeRoom(bot, 3, station) // or it stays where it falls
    const spare = count(bot, table)
    await digAt(S, station, { reach: true })
    if (walled && spare) {
      // Without the station there is a hole in his cell: he was out of it within two
      // seconds and took the composter next door. So the second one goes in at once.
      const lost = await until(() => all.some((e) => villagerOf(e).job !== job), 4000)
      others = new Set(all.filter((e) => villagerOf(e).job === job).map((e) => e.id))
      await putStation(S, table, station)
      await collectDrops(S, station, 4, 1500)
      // He sold something once and keeps his trade, and nobody else can come into his cell:
      // for a minute we waited here, each time we came by.
      if (!lost) return null
      continue
    }
    await collectDrops(S, station, 5, 3000)
    await fetchOut()
    if (!has(bot, table)) S.log('trade', `the ${table} is lost: ${bot.inventory.emptySlotCount()} free slots, lying about: ${Object.values(bot.entities).filter((e) => e.name === 'item' && e.position.distanceTo(station) < 8).map((e) => `${e.getDroppedItem?.()?.name} ${e.position.minus(station).toString()}`).join(', ') || 'nothing'}, we are at ${bot.entity.position.minus(station)}, there: ${bot.blockAt(station)?.name}`)
    if (!has(bot, table)) await ensureItem(S, table, 1).catch(async (err) => { if (err instanceof Abort || !/_(log|planks)/.test(err.message)) throw err; await gatherWood(S, 4); await ensureItem(S, table, 1) })
    // Whoever loses his work now is the one of this station.
    const his = await until(() => all.some((e) => villagerOf(e).job !== job), 10000)
    others = new Set(all.filter((e) => villagerOf(e).job === job).map((e) => e.id))
    await putStation(S, table, station)
    if (!his) return null // it belongs to one who keeps his work without it
  }
  return null
}

// One of the hall who has never traded learns another trade: his station goes, the
// new one takes its place. Returns where it stands.
export async function retrain(S, table) {
  const { bot } = S
  const h = S.hall
  if (!h) throw new Error('no hall to retrain anybody in')
  await walkNear(S, h.cells[0], 8)
  const worth = ['barrel', 'smoker', 'cartography_table', 'loom', 'cauldron', 'brewing_stand', 'composter', 'grindstone', 'stonecutter', 'smithing_table', 'blast_furnace', 'fletching_table']
  // First the ones who are in. Then a cell nobody took: whoever is out of work comes for it.
  const order = h.cells.map((_, i) => i).sort((a, b) => h.closed.has(b) - h.closed.has(a) || worth.indexOf(h.stations[a]) - worth.indexOf(h.stations[b]))
  for (const i of order) {
    const c = h.cells[i]
    const old = h.stations[i]
    const spot = c.offset(0, 0, 1)
    const shut = h.closed.has(i)
    if (shut && old === table) continue // he does it already
    // Into an open cell somebody new has to come: the librarian two cells on passed for him, three
    // times in a row. And without anybody near who is out of work nobody comes.
    const had = new Set(shut ? [] : villagers(bot, 64).filter((v) => villagerOf(v).job === STATIONS[table]).map((v) => v.id))
    const him = () => villagers(bot, 64).find((v) => villagerOf(v).job === STATIONS[table] && !had.has(v.id) && v.position.distanceTo(spot) < 12)
    if (!shut && !villagers(bot, 64).some((v) => villagerOf(v).job === 'none' && v.position.distanceTo(spot) < 32 && Math.abs(v.position.y - spot.y) < 6)) continue
    const inside = shut && villagers(bot, 64).find((v) => inCell(c, v))
    if (shut && (!inside || await settled(S, inside))) continue
    const at = c.plus(h.front)
    const swap = async (from, to) => {
      // The front of a cell nobody took is still a wall.
      if (!shut) {
        await goto(S, new goals.GoalNear(at.x, at.y, at.z + 1, 1), { timeout: 12000, tries: 2, dig: false })
        for (const y of [1, 0]) if (bot.blockAt(at.offset(0, y, 0))?.boundingBox === 'block') await digAt(S, at.offset(0, y, 0))
      }
      await goto(S, new goals.GoalBlock(at.x, at.y, at.z), { timeout: 12000, tries: 2, dig: false })
      if (!bot.inventory.emptySlotCount()) await makeRoom(bot, 2, spot)
      if (inside && !(await shutLid(S, spot))) throw new Error('he stands in the way of the lid')
      if (bot.blockAt(spot)?.name === from) { await digAt(S, spot, { reach: true }); await collectDrops(S, spot, 3, 2000) }
      await putStation(S, to, spot)
    }
    try {
      await swap(old, table)
      // Out of the way: it may be one from outside who has claimed it, and he comes to
      // the front. As long as he is on his way nobody in the cell can have it.
      await goto(S, new goals.GoalNear(at.x, at.y, at.z + 5, 1.5), { timeout: 8000, tries: 1, dig: false }).catch((err) => { if (err instanceof Abort) throw err })
      for (const end = Date.now() + 240000; Date.now() < end && !him();) { check(S); await waitCombat(S); if (isNight(bot)) await nightOut(S); await sleep(200) }
      // Nobody had been in this one, and its back is open: shut it behind him.
      if (!shut && him()) {
        for (const end = Date.now() + 60000; Date.now() < end && !(him() && inCell(c, him()));) { check(S); await waitCombat(S); await sleep(200) }
        const stone = findItem(bot, (n) => /^(cobblestone|cobbled_deepslate|stone|andesite|diorite|granite|dirt)$/.test(n))?.name
        const wall = c.plus(h.back)
        if (him() && inCell(c, him()) && stone) {
          await walkNear(S, wall.offset(0, 0, -2), 2)
          for (const y of [0, 1]) if (bot.blockAt(wall.offset(0, y, 0))?.boundingBox !== 'block') await placeAt(S, stone, wall.offset(0, y, 0))
          if (him() && inCell(c, him())) { h.closed.add(i); S.log('hall', `cell ${i + 1} is taken now: ${h.closed.size} of ${h.cells.length}`) }
        }
      }
      if (him()) { h.stations[i] = table; S.log('hall', `cell ${i + 1}: from ${old} to ${table}`); return spot }
      S.log('hall', `cell ${i + 1} keeps his trade (${inside ? villagerOf(inside).job : 'nobody'}, ${old})`)
      if (has(bot, old)) await swap(table, old)
    } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `cell ${i + 1}, ${table}: ${err.message}`) }
    if (!has(bot, table)) await ensureItem(S, table, 1)
  }
  throw new Error(`nobody in the hall becomes a ${STATIONS[table]}`)
}

// Until a villager of the hall, or near a station, sells a book with this
// enchantment.
export async function wantBook(S, name, { level = 1, max = 64, tries = 100 } = {}) {
  const { bot } = S
  const id = bot.registry.blocksByName.lectern.id
  for (const p of bot.findBlocks({ matching: id, maxDistance: 32, count: 6 })) {
    // One without a librarian is no reason to leave out the rest.
    const v = await reroll(S, p, (t) => t.realPrice <= max && t.outputItem.name === 'enchanted_book' && enchantsOf(bot, t.outputItem).some((e) => new RegExp(`^(${name})$`).test(e.name) && e.level >= level), tries).catch((err) => { if (err instanceof Abort) throw err; S.log('trade', `lectern at ${p}: ${err.message}`); return null })
    if (v) return `the librarian at ${p} sells ${name}`
  }
  throw new Error(`no lectern here gave ${name}`)
}

// ---------- selling and buying ----------

// Sell this villager everything he pays emeralds for that we can spare. He rises
// a level while we do, and has new offers when we open the window again.
export async function sellTo(S, v) {
  const { bot } = S
  const before = count(bot, 'emerald')
  // The emeralds need a place, or he takes nothing from us. A stack of 64 is none: with 128 in
  // a full bag nothing was sold for minutes.
  const room = () => bot.inventory.emptySlotCount() > 0 || bot.inventory.items().some((i) => i.name === 'emerald' && i.count <= 48)
  for (let round = 0; round < 4; round++) {
    if (!room() && !(await makeRoom(bot, 1))) throw new Error('no room for emeralds')
    let w = await openTrades(S, v)
    // What went out on the way here was in the bag again by the time we stood before him.
    if (!room()) { await closeTrades(S, w); await makeRoom(bot, 1, v.position); w = await openTrades(S, v) }
    let sold = 0
    try {
      noteOffers(S, v, w)
      for (const [i, t] of w.trades.entries()) {
        if (t.outputItem.name !== 'emerald' || t.hasItem2) continue
        sold += await deal(S, w, i, Math.floor(spare(bot, t.inputItem1.name) / t.realPrice))
      }
    } finally { await closeTrades(S, w) }
    if (!sold) break
    S.bad.add(`keeps ${v.uuid ?? v.id}`)
    await sleep(2500) // the new level shows a moment after the window is closed
  }
  return count(bot, 'emerald') - before
}

// Buy `n` of an item (a name or a test) from whoever has it, for emeralds.
export async function buy(S, item, n = 1, { max = 64 } = {}) {
  const { bot } = S
  const fits = typeof item === 'string' ? (t) => t.outputItem.name === item : item
  const start = count(bot, (k) => k === item)
  let got = 0
  for (const v of villagers(bot)) {
    if (got >= n) break
    if (['none', 'nitwit'].includes(villagerOf(v).job)) continue
    if (!bot.inventory.emptySlotCount()) await makeRoom(bot, 2) // a book with Mending was refused with the price in the bag
    let w
    try { w = await openTrades(S, v) } catch (err) { if (err instanceof Abort) throw err; continue }
    try {
      for (const [i, t] of w.trades.entries()) if (got < n && fits(t) && t.realPrice <= max) got += await deal(S, w, i, Math.ceil((n - got) / t.outputItem.count)) * t.outputItem.count
    } finally { await closeTrades(S, w) }
  }
  if (!got) throw new Error(`nobody here sells ${typeof item === 'string' ? item : 'that'}, or we are short of emeralds (${count(bot, 'emerald')})`)
  return typeof item === 'string' ? count(bot, (k) => k === item) - start : got
}

// ---------- emeralds ----------

// What those near us still buy for emeralds: [{ t: '32 stick -> 1 emerald', left }].
const asked = (S) => [...(S.offers?.values() ?? [])].filter((o) => o.at.distanceTo(S.bot.entity.position) < 96)
  .flatMap((o) => o.trades.map((t, i) => ({ t, left: o.left[i] }))).filter((o) => o.left > 0 && /-> \d+ emerald$/.test(o.t))

// An offer we can meet: with what we can always make or dig, or hold enough of.
const doable = (bot, t) => { const m = /^(\d+) (\w+) -> \d+ emerald$/.exec(t); return !!m && (/^(stick|coal|iron_ingot)$/.test(m[2]) || spare(bot, m[2]) >= Number(m[1])) }
// Someone near us has one, sold out or not.
const suited = (S) => [...(S.offers?.values() ?? [])].some((o) => o.at.distanceTo(S.bot.entity.position) < 96 && o.trades.some((t) => doable(S.bot, t)))
// Sold out, that is: he buys again tomorrow. One who still has room for our goods and got none
// in three rounds sits where we cannot get to him.
const soldOut = (S) => [...(S.offers?.values() ?? [])].some((o) => o.at.distanceTo(S.bot.entity.position) < 96 && o.trades.some((t, i) => !o.left[i] && doable(S.bot, t)))

export async function toVillage(S) {
  const { bot } = S
  // Out of the mine first: nobody can be walked to from below.
  const above = villagers(bot)[0]
  if (above && !exposed(bot) && above.position.y - bot.entity.position.y > 5) await climb(S)
  const gone = (p) => S.bad.has(`empty ${p.x},${p.z}`)
  const here = nearestPlace(bot, 'village')
  const folk = () => (here && here.d < 96 && gone(here) ? 0 : villagers(bot, 48).length)
  // One at the edge of it is not the village: go in once, to where the most live.
  // Not away from one who buys what we can always make or dig.
  const heart = folk() && folk() < 4 && !asked(S).some((o) => /^\d+ (stick|coal) /.test(o.t)) && nearestPlace(bot, 'village', (q) => q.d > 160 || gone(q) || S.bad.has(`heart ${q.x},${q.z}`))
  if (heart && !S.hall) { S.bad.add(`heart ${heart.x},${heart.z}`); if (heart.d > 24) await walkNear(S, heart, 12) }
  if (folk()) { S.folkAt = villagers(bot, 48)[0].position.clone(); return }
  // Down for gravel or coal we lost sight of them: back to where they were.
  const last = S.folkAt
  S.folkAt = null
  if (last && last.distanceTo(bot.entity.position) < 250 && !(here && here.d < 96 && gone(here))) {
    if (!exposed(bot)) await climb(S)
    await walkNear(S, last, 8)
    if (villagers(bot, 48).length) return
  }
  if (S.hall && !S.leftHall) { await walkNear(S, S.hall.cells[0], 8); if (villagers(bot, 48).length) return }
  // An empty village is no reason to give up: one stopped there with 31 emeralds in the bag.
  for (let k = 0; k < 4; k++) {
    await findPlace(S, 'village', { skip: gone })
    for (let i = 0; i < 20 && !villagers(bot, 64).length; i++) await sleep(250)
    if (villagers(bot, 64).length) return
    S.log('survival', 'nobody lives here: on to the next village')
    crossOff(S)
  }
  throw new Error('nobody lives here')
}

// No use to us. Every chunk of a village is a place of its own: all of those round
// here at once, or the next village is the same one again.
export function crossOff(S) {
  const gone = (p) => S.bad.has(`empty ${p.x},${p.z}`)
  for (let p; (p = nearestPlace(S.bot, 'village', gone))?.d < 96;) S.bad.add(`empty ${p.x},${p.z}`)
}

// Back to one who buys what we hold now. Cutting wood for the fletcher's sticks
// took us past other villagers, and there we stayed with 800 sticks in the bag.
const pays = (bot, o) => o.trades.some((t, i) => { const m = /^(\d+) (\w+) -> \d+ emerald$/.exec(t); return m && o.left[i] > 0 && spare(bot, m[2]) >= Number(m[1]) })
const payable = (S) => [...(S.offers?.values() ?? [])].some((o) => o.at.distanceTo(S.bot.entity.position) < 200 && pays(S.bot, o))
async function toBuyer(S) {
  const { bot } = S
  const far = (o) => o.at.distanceTo(bot.entity.position)
  const [id, o] = [...(S.offers ?? [])].filter(([, q]) => far(q) < 200 && pays(bot, q)).sort((a, b) => far(a[1]) - far(b[1]))[0] ?? []
  if (!o || far(o) <= 24) return
  S.log('trade', `back to the ${o.job}, who buys what we have`)
  await walkNear(S, o.at, 8).catch((err) => { if (err instanceof Abort) throw err })
  if (far(o) > 24 || !villagers(bot, 48).some((v) => (v.uuid ?? v.id) === id)) S.offers.delete(id) // not there any more
}

// Hay bales are nine wheat each, and a village has dozens of them.
async function takeHay(S, n = 24) {
  const { bot } = S
  const id = bot.registry.blocksByName.hay_block.id
  let took = 0
  for (const p of bot.findBlocks({ matching: id, maxDistance: 48, count: n })) {
    check(S)
    if (S.bad.has(`hay ${p}`)) continue
    S.bad.add(`hay ${p}`)
    try { await waitCombat(S); await goto(S, new goals.GoalNear(p.x, p.y, p.z, 3), { timeout: 12000, tries: 1, dig: false }); await digAt(S, p); took++ } catch (err) { if (err instanceof Abort) throw err }
    if (took % 6 === 5) await collectDrops(S, bot.entity.position.clone(), 7, 4000)
  }
  if (took) await collectDrops(S, bot.entity.position.clone(), 8, 5000)
  const hay = count(bot, 'hay_block')
  if (hay) await ensureItem(S, 'wheat', count(bot, 'wheat') + hay * 9).catch((err) => { if (err instanceof Abort) throw err })
  return took
}

// The day begins at 0; they trade from when they get up until they go to bed.
const awake = (bot) => { const t = bot.time.timeOfDay; return t < 11800 || t > 23900 }

export async function gatherEmeralds(S, want = 32, opts = {}) {
  const { bot } = S
  const others = bot.wanted
  bot.wanted = Object.assign((n) => wares(n) || !!others?.(n), { wares: true, others }) // two hundred wheat went out as litter
  const left = S.leftHall
  try { return await earnEmeralds(S, want, opts) } finally { bot.wanted = others; S.leftHall = left }
}

// What giving them work takes: wood, a pickaxe that lasts, some iron and flint. One
// came to its village with a worn pickaxe, no wood and no iron, and stood there for
// an hour with nothing to sell and nothing to make a work station of.
async function outfit(S) {
  const { bot } = S
  const step = async (what, fn) => { try { await fn() } catch (err) { if (err instanceof Abort) throw err; S.log('trade', `${what} for the village: ${err.message}`) } }
  if (plankEquiv(bot) < 32) await step('wood', () => gatherWood(S, 8))
  const uses = bot.inventory.items().filter((i) => i.name.endsWith('_pickaxe')).reduce((n, i) => n + (i.maxDurability ?? 0) - (i.durabilityUsed ?? 0), 0)
  if (uses < 200) {
    const k = count(bot, 'diamond') >= 3 ? 'diamond_pickaxe' : ironCount(bot) >= 3 ? 'iron_pickaxe' : 'stone_pickaxe'
    await step('a pickaxe', () => ensureItem(S, k, count(bot, k) + 1))
  }
  if (!has(bot, 'smithing_table') && ironCount(bot) < 2) {
    await step('iron', async () => {
      if (count(bot, 'raw_iron') < 2) await mine(S, 'iron', 8)
      await smelt(S, 'raw_iron', Math.min(8, count(bot, 'raw_iron')))
      await pickUpPlaced(S, 'furnace')
    })
  }
  const gravel = () => bot.findBlock({ matching: bot.registry.blocksByName.gravel.id, maxDistance: 40 })
  if (!has(bot, 'fletching_table') && count(bot, 'flint') < 2 && gravel()) await step('flint', () => getFlint(S, 2))
}

async function earnEmeralds(S, want, { minutes = 40 } = {}) {
  const { bot } = S
  let empty = 0
  let end = Date.now() + minutes * 60000
  let idle = 0
  let ready = false
  while (count(bot, 'emerald') < want) {
    check(S)
    if (Date.now() > end) throw new Error(`emeralds: ${count(bot, 'emerald')} of ${want} in ${minutes} minutes`)
    await waitCombat(S)
    if (!awake(bot)) { await S.nightGuard?.(); if (isNight(bot) && !exposed(bot) && !(await S.bedtime?.())) await S.workBelow?.(); await sleep(1000); if (!awake(bot)) continue }
    if (!ready) { ready = true; await outfit(S) }
    try { await toVillage(S) } catch (err) {
      if (err instanceof Abort || ++empty > 6) throw err
      S.log('trade', `${err.message}: on to the next village`)
      continue
    }
    await toBuyer(S)
    await dropJunk(bot, 6)
    const before = count(bot, 'emerald')
    if (idle === 0) { await takeHay(S); await harvestCrops(S, 48) }
    const jobs = new Set()
    for (const v of villagers(bot)) {
      if (count(bot, 'emerald') >= want) break
      const { job } = villagerOf(v)
      jobs.add(job)
      if (['none', 'nitwit'].includes(job)) continue
      try { await sellTo(S, v) } catch (err) { if (err instanceof Abort) throw err; S.log('trade', `${job}: ${err.message}`) }
    }
    const made = count(bot, 'emerald') - before
    if (made > 0) end = Math.max(end, Date.now() + 20 * 60000) // one short of 32 is no time to give up
    S.log('trade', `emeralds: ${count(bot, 'emerald')} of ${want}`)
    if (count(bot, 'emerald') >= want) break
    idle = made ? 1 : idle + 1
    // Who has lost his work since buys nothing any more: for a smith like that we went down for coal twice.
    for (const v of villagers(bot)) { const id = v.uuid ?? v.id; if (S.offers?.has(id) && S.offers.get(id).job !== villagerOf(v).job) S.offers.delete(id) }
    const buyers = () => asked(S).filter((o) => doable(bot, o.t)).length
    const knew = buyers()
    // One errand that comes to nothing is not the end of the trade.
    try { await earn(S, jobs, want - count(bot, 'emerald'), idle) } catch (err) {
      if (err instanceof Abort) throw err
      S.log('trade', `nothing to sell: ${err.message}`)
      // What we did get done sells: 128 sticks waited three minutes in the bag.
      if (idle > 1 && !payable(S)) await restock(S)
    }
    if (buyers() > knew) { idle = 1; end = Math.max(end, Date.now() + 10 * 60000); continue } // somebody learnt to buy what we have: to him first
    // They restock by day at their work: two minutes a round, so a whole day and night. One went
    // home with 15 of 16 emeralds, a minute after sunrise, and Mending on offer.
    // Beside our own hall we wait longer, but not among people who want nothing we have:
    // one sat there for eighty minutes with 27 of 36 emeralds and Mending on offer.
    if (idle > (!soldOut(S) ? 3 : S.hall && !S.leftHall ? 14 : 6)) {
      if (++empty > 6) throw new Error('nobody buys anything from us')
      S.log('trade', 'nobody buys anything from us here: on to the next village')
      S.leftHall = true
      crossOff(S)
      end = Math.max(end, Date.now() + 20 * 60000) // the way there and a look round: the last minute came on the road once
      idle = 0
    }
  }
  return count(bot, 'emerald')
}

// A work station beside one who has no work: where it stands, or null when all have some.
async function offerWork(S, table) {
  const { bot } = S
  // Asked once and never again, the two of one village left us with 27 of 36 emeralds for eighty
  // minutes. Another trade may suit him, and by the next day he may be able to get to it.
  S.jobless ??= new Map()
  const v = villagers(bot).find((e) => villagerOf(e).job === 'none' && !(Date.now() - S.jobless.get(`${e.id} ${table}`) < 10 * 60000))
  if (!v) return null
  S.jobless.set(`${v.id} ${table}`, Date.now())
  const a = v.position
  await goto(S, new goals.GoalNear(a.x, a.y, a.z, 3), { timeout: 20000, tries: 1, dig: false })
  // On a village path or on mud his feet are a little below the full block. Rounded down that was the
  // ground: the table went into the floor, under our own wall, and one man refused every job there.
  const p = v.position.offset(0, 0.2, 0).floored()
  const open = (q) => [0, 1].every((y) => { const b = bot.blockAt(q.offset(0, y, 0)); return b?.boundingBox === 'empty' && b.name !== 'water' })
  // Two away if he can walk up to it dry: through water he did not come. Or else right beside him.
  const round = [[2, 0], [-2, 0], [0, 2], [0, -2], [1, 1], [-1, -1], [1, -1], [-1, 1], [1, 0], [-1, 0], [0, 1], [0, -1]]
    .filter(([x, z]) => Math.abs(x) + Math.abs(z) === 1 || x && open(p.offset(Math.sign(x), 0, 0)) || z && open(p.offset(0, 0, Math.sign(z))))
    .map(([x, z]) => p.offset(x, 0, z))
    .filter((q) => !q.equals(bot.entity.position.floored()) && bot.blockAt(q.offset(0, -1, 0))?.boundingBox === 'block')
  let spot = round.find((q) => ['air', 'water', 'short_grass'].includes(bot.blockAt(q)?.name))
  if (!spot) { // he went down a tunnel of ours: a niche in its wall
    spot = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => p.offset(x, 0, z)).find((q) => /^(dirt|stone|deepslate|andesite|granite|diorite|sand|gravel|grass_block)$/.test(bot.blockAt(q)?.name) && !liquidNear(bot, q))
    if (!spot) throw new Error('no room beside him')
    await digAt(S, spot, { reach: true })
  }
  await placeAt(S, table, spot)
  S.log('trade', `a ${table} for one without work`)
  return spot
}

// Something to sell that we can always make: sticks for the fletcher, else what
// the offers we have seen ask for.
async function earn(S, jobs, short, idle = 0) {
  const { bot } = S
  const asks = asked(S)
  const buys = (n) => asks.some((o) => new RegExp(`^\\d+ ${n} `).test(o.t))
  // Give those without work a job, and let them think again until they buy what
  // we can bring: sticks first, then coal, then crops.
  const work = [['fletcher', 'fletching_table', /^\d+ stick /], ['toolsmith', 'smithing_table', /^\d+ coal /], ['farmer', 'composter', /^\d+ (wheat|potato|carrot|beetroot) /]]
    .sort((a, b) => (count(bot, 'coal') >= 45) * ((b[0] === 'toolsmith') - (a[0] === 'toolsmith'))) // the coal is there, the wood for sticks is a walk
    .filter(([job]) => job !== 'farmer' || ['wheat', 'potato', 'carrot', 'beetroot'].some((n) => count(bot, n) >= 26))
  // From dusk on they are on the way to bed and take no work.
  for (const [job, table, good] of jobs.has('none') && (bot.time.timeOfDay < 10800 || bot.time.timeOfDay > 23900) ? work : []) {
    if (idle < 3 && asks.some((o) => good.test(o.t) && doable(bot, o.t))) continue // those we have are sold out: one more of them
    try {
      if (!has(bot, table)) {
        if (table === 'fletching_table' && count(bot, 'flint') < 2) {
          // Not from deep down: that takes longer than another trade.
          const y = bot.entity.position.y - 8
          if (!bot.findBlock({ matching: bot.registry.blocksByName.gravel.id, maxDistance: 40, useExtraInfo: (b) => b.position.y > y })) continue
          await getFlint(S, 2)
        }
        if (table === 'smithing_table' && ironCount(bot) < 2 && count(bot, 'raw_iron') >= 2) { await smelt(S, 'raw_iron', Math.min(8, count(bot, 'raw_iron'))); await pickUpPlaced(S, 'furnace') }
        // Four planks of one kind, and as many for a table to make it on.
        if (Math.max(0, ...planksByKind(bot)) < 8) await gatherWood(S, 3)
        await ensureItem(S, table, 1)
      }
      await toVillage(S) // the gravel or the wood took us away from them
      const spot = await offerWork(S, table)
      if (!spot) break
      if (await reroll(S, spot, (t) => good.test(show(t)) && doable(bot, show(t)), 8)) return
    } catch (err) { if (err instanceof Abort) throw err; S.log('trade', `a job for one of them: ${err.message}`) }
  }
  // Whoever took our coal rises, and wants iron next: that lies in the bag, raw.
  if (buys('iron_ingot') && count(bot, 'raw_iron') >= 8) { await smelt(S, 'raw_iron', Math.min(64, count(bot, 'raw_iron'))); await pickUpPlaced(S, 'furnace'); return }
  if (jobs.has('fletcher') && buys('stick')) {
    // Four stacks at a time: a full bag throws out what is more than that.
    // Counted without those we keep: with 32 to 39 in the bag none was sold and none made, one
    // emerald short, for ten minutes on end.
    const sticks = Math.min(short, 8) * 32 - spare(bot, 'stick')
    if (sticks <= 0) { if (idle) await restock(S); return }
    const lots = () => planksByKind(bot).map((p) => Math.floor(p / 2) * 4)
    const lacking = sticks - lots().reduce((a, b) => a + b, 0)
    if (lacking > 0) await gatherWood(S, Math.min(32, Math.ceil(lacking / 8)))
    let left = sticks
    for (let n of lots()) {
      for (; n > 0 && left > 0; n -= 64) {
        const make = Math.min(64, n, left)
        await ensureItem(S, 'stick', count(bot, 'stick') + make)
        left -= make
      }
    }
    return
  }
  // With four stacks in the bag we went down for thirty more. Then it is he who has to restock.
  if (buys('coal') && spare(bot, 'coal') < 30) { await mine(S, 'coal', 30); return }
  if (buys('iron_ingot')) { await mine(S, 'iron', 16); await smelt(S, 'raw_iron', count(bot, 'raw_iron')); await pickUpPlaced(S, 'furnace'); return }
  // Panes for a cartographer who has learnt a little: six glass make sixteen.
  if (buys('glass_pane')) {
    const each = Math.min(...asks.map((o) => Number(/^(\d+) glass_pane /.exec(o.t)?.[1] ?? NaN)).filter((n) => n > 0))
    const glass = Math.ceil((Math.min(short, 12) * each - count(bot, 'glass_pane')) / 16) * 6
    if (glass > 0) {
      const sand = glass - count(bot, 'glass') - count(bot, 'sand')
      if (sand > 0) await mine(S, 'sand', sand, { maxDist: 64, descend: false }) // on the shore, or not at all
      if (count(bot, 'glass') < glass) { await smelt(S, 'sand', glass - count(bot, 'glass')); await pickUpPlaced(S, 'furnace') }
      await ensureItem(S, 'glass_pane', count(bot, 'glass_pane') + glass / 6 * 16)
    }
    return
  }
  // They all want what we do not have. Without his work station one is free to
  // learn a trade that suits us, and the hall needs the stations anyway.
  if (!S.hall && !suited(S) && await freeThem(S)) return
  await restock(S)
}

// They fill up again twice a day, two minutes apart at the least.
// Without his station nobody restocks. The hall took a fletcher's table once, and we
// waited forty minutes for him with one emerald to go.
const keepers = (S, r = 48) => villagers(S.bot, r).filter((v) => !['none', 'nitwit'].includes(villagerOf(v).job) && !movable(S, r).includes(v))
async function giveBack(S) {
  const { bot } = S
  for (const [table, job] of Object.entries(STATIONS)) {
    const theirs = keepers(S).filter((v) => villagerOf(v).job === job)
    if (!theirs.length) continue
    const there = bot.findBlocks({ matching: bot.registry.blocksByName[table].id, maxDistance: 64, count: 20 }).length
    for (const v of theirs.slice(0, Math.max(0, theirs.length - there))) {
      try {
        if (!has(bot, table)) await ensureItem(S, table, 1)
        await goto(S, new goals.GoalNear(v.position.x, v.position.y, v.position.z, 2), { timeout: 15000, tries: 1, dig: false })
        const q = (await placeNear(S, table)).position
        S.placed.push(q)
        S.log('trade', `a ${table} at ${q} for the ${job}, who has none to restock at`)
      } catch (err) { if (err instanceof Abort) throw err; S.log('trade', `a ${table} for the ${job}: ${err.message}`) }
    }
  }
}

async function restock(S) {
  await giveBack(S)
  S.log('trade', 'waiting for them to restock')
  for (const end = Date.now() + 120000; Date.now() < end;) { check(S); await waitCombat(S); await sleep(500) }
}

// ---------- the hall ----------

// Take the work stations of the village: that sets their owners free, and the
// hall needs them anyway. Whoever has traded keeps his job.
async function takeStations(S, n) {
  const { bot } = S
  const ids = Object.keys(STATIONS).map((k) => bot.registry.blocksByName[k].id)
  const mineToo = (p) => S.placed.some((q) => q.equals(p)) || S.bad.has(`station ${p}`)
  const found = bot.findBlocks({ matching: ids, maxDistance: 64, count: 40 }).filter((p) => !mineToo(p))
  // Theirs stay who have traded: they keep the trade, and restock there.
  for (const v of keepers(S, 64)) {
    const i = found.map((p, k) => [k, p.distanceTo(v.position)]).filter(([k]) => STATIONS[bot.blockAt(found[k])?.name] === villagerOf(v).job).sort((a, b) => a[1] - b[1])[0]?.[0]
    if (i !== undefined) found.splice(i, 1)
  }
  for (const p of found) {
    check(S)
    const name = bot.blockAt(p)?.name
    try {
      await waitCombat(S)
      await goto(S, new goals.GoalNear(p.x, p.y, p.z, 3), { timeout: 20000, tries: 1 })
      await digAt(S, p)
      await collectDrops(S, p, 5, 2500)
      S.log('hall', `took the ${name} at ${p}`)
    } catch (err) { if (err instanceof Abort) throw err; S.bad.add(`station ${p}`); S.log('hall', `${name} at ${p}: ${err.message}`) }
  }
  return held(bot).slice(0, n)
}
// The nearest station of this kind that nobody needs who has traded, or stands in a full cell.
async function takeOne(S, name) {
  const { bot } = S
  const [p] = bot.findBlocks({ matching: bot.registry.blocksByName[name].id, maxDistance: 48, count: 12 })
    .filter((q) => !S.bad.has(`station ${q}`) && !keepers(S, 64).some((v) => villagerOf(v).job === STATIONS[name] && v.position.distanceTo(q) < 4))
  if (!p) return
  try {
    await goto(S, new goals.GoalNear(p.x, p.y, p.z, 3), { timeout: 20000, tries: 1 })
    await digAt(S, p)
    S.log('hall', `took the ${name} at ${p}: the one in the cell worked there`)
  } catch (err) { if (err instanceof Abort) throw err; S.bad.add(`station ${p}`); S.log('hall', `${name} at ${p}: ${err.message}`) }
}
// A librarian in the open, where no hall came about: a lectern for one without work, and
// when all have some, theirs is taken away first.
export async function villageLibrarian(S, good) {
  await toVillage(S) // what a lectern is made of grows elsewhere
  for (let i = 0, freed = false; i < 6; i++) {
    check(S)
    try {
      const spot = await offerWork(S, 'lectern')
      const v = spot && await reroll(S, spot, good, 100)
      if (v) return v
      if (spot) continue
    } catch (err) { if (err instanceof Abort) throw err; S.log('trade', `a librarian of the village: ${err.message}`); if (!has(S.bot, 'lectern')) return null; continue }
    if (freed || !(await freeThem(S))) return null
    freed = true
    await toVillage(S)
    await sleep(3000)
  }
  return null
}

async function freeThem(S) {
  const before = held(S.bot).length
  return (await takeStations(S, 99)).length > before
}
const held = (bot) => Object.keys(STATIONS).flatMap((k) => Array(count(bot, k)).fill(k))

// Is this a block of the hall? No path may go through it: one came home, dug its way
// across two cells, and all three villagers were out.
export function ofHall(S, p) {
  const h = S.hall
  if (!h) return false
  const [x, y, z] = [p.x - h.origin.x, p.y - h.origin.y, p.z - h.origin.z]
  return x >= 0 && x <= 2 * h.cells.length && y >= -1 && y <= 2 && z >= 0 && z <= 4
}

// n cells in a row, the front to the south: see the top of this file.
export function hallPlan(stations) {
  const n = stations.length
  const row = (f) => Array.from({ length: 2 * n + 1 }, (_, x) => (x % 2 ? f((x - 1) / 2) : '#')).join('')
  const blank = ' '.repeat(2 * n + 1)
  const open = row(() => '.')
  const roof = '#'.repeat(2 * n + 1)
  const key = { '#': 'any_stone' }
  const signs = 'abcdefghijkl'
  stations.forEach((s, i) => { key[signs[i]] = s === 'grindstone' ? 'grindstone[face=floor]' : s })
  const front = row(() => '#').replace(/^#|#$/g, ' ')
  const aside = open.replace(/#/g, ' ')
  return { key, layers: [[aside, open, open, row((i) => signs[i]), front], [aside, open, open, open, front], [blank, roof, roof, roof, blank]] }
}

const inCell = (c, v) => { const p = v.position.floored(); return p.x === c.x && p.y === c.y && (p.z === c.z || p.z === c.z - 1) }

// Those who can still take another station: whoever has traded keeps his own.
const movable = (S, r = 48) => villagers(S.bot, r).filter((v) => villagerOf(v).job !== 'nitwit' && villagerOf(v).level < 2 && !S.bad.has(`keeps ${v.uuid ?? v.id}`))
const amid = (list) => { const near = (v) => list.filter((o) => o.position.distanceTo(v.position) < 24).length; return [...list].sort((a, b) => near(b) - near(a))[0]?.position.clone() }

// Where the villagers in `list` can walk to: "x,y,z" of the feet, and how many of them
// get there. One block up, three down, doors open to them.
function walks(bot, list, r = 40, most = 6000) {
  const open = new Map()
  const free = (x, y, z) => {
    const k = `${x},${y},${z}`
    if (!open.has(k)) { const b = bot.blockAt(new Vec3(x, y, z)); open.set(k, b ? (b.name === 'water' || b.name === 'lava' ? 2 : b.boundingBox === 'empty' || /_door$/.test(b.name) ? 1 : 0) : 2) }
    return open.get(k)
  }
  const stand = (x, y, z) => free(x, y, z) === 1 && free(x, y + 1, z) === 1 && !free(x, y - 1, z)
  const all = new Map()
  for (const v of list) {
    const s = v.position.offset(0, 0.2, 0).floored()
    const queue = [[s.x, s.y, s.z]]
    const seen = new Set([`${s.x},${s.y},${s.z}`])
    for (let i = 0; i < queue.length && queue.length < most; i++) {
      const [x, y, z] = queue[i]
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1, -1, -2, -3]) {
        const c = [x + dx, y + dy, z + dz]
        const k = c.join()
        if (Math.abs(c[0] - s.x) > r || Math.abs(c[2] - s.z) > r || !stand(...c)) continue
        if (dy > 0 && free(x, y + 2, z) !== 1 || dy < 0 && ![0, 1].every((n) => free(c[0], y + n, c[2]) === 1)) continue
        if (!seen.has(k)) { seen.add(k); queue.push(c) }
        break
      }
    }
    for (const k of seen) all.set(k, (all.get(k) ?? 0) + 1)
  }
  return all
}

// Four of seven stood in a hole two deep that we had dug ourselves on an earlier visit.
// One block off its edge is a step they can take.
async function helpOut(S) {
  const { bot } = S
  const solid = (p) => bot.blockAt(p)?.boundingBox === 'block'
  const free = (p) => bot.blockAt(p)?.boundingBox === 'empty'
  for (const v of movable(S)) {
    const here = walks(bot, [v])
    if (here.size > 150) continue
    let edge = null
    for (const k of here.keys()) {
      const c = new Vec3(...k.split(',').map(Number))
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const n = c.offset(dx, 1, dz)
        const m = c.offset(2 * dx, 1, 2 * dz)
        if (!solid(n) || !solid(n.offset(0, -1, 0)) || !free(n.offset(0, 1, 0)) || !free(n.offset(0, 2, 0)) || !free(c.offset(0, 2, 0))) continue
        if (!solid(m) || !free(m.offset(0, 1, 0)) || !free(m.offset(0, 2, 0)) || !/dirt|grass|stone|sand|gravel|path|ite$/.test(bot.blockAt(n).name)) continue
        const out = walks(bot, [{ position: m.offset(0.5, 1, 0.5) }]).size
        if (out > 150) { edge = n; break }
      }
      if (edge) break
    }
    if (!edge) continue
    try { await digAt(S, edge, { reach: true }); S.log('hall', `a step out of the hole at ${edge} for the ${villagerOf(v).job}`) } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `step at ${edge}: ${err.message}`) }
  }
}

// The way with the least digging from `from` to `to`, both the cell of the feet: the
// blocks that have to go, or null. For a villager: one up, three down, through nothing
// but earth and rock, never a house or the hall, and nothing that a liquid or sand comes in by.
const EARTH = /^(dirt|grass_block|coarse_dirt|podzol|rooted_dirt|dirt_path|mud|clay|stone|andesite|diorite|granite|tuff|calcite|deepslate|sandstone|snow_block|terracotta|\w+_terracotta|coal_ore|iron_ore|copper_ore)$/
async function wayOut(S, from, to, most = 16) {
  const { bot } = S
  const seen = new Map()
  const at = (x, y, z) => {
    const k = `${x},${y},${z}`
    if (!seen.has(k)) {
      const b = bot.blockAt(new Vec3(x, y, z))
      const wet = (q) => /water|lava/.test(q?.name ?? 'lava')
      let v = Infinity
      if (b && !wet(b)) {
        if (b.boundingBox === 'empty' || /_door$/.test(b.name)) v = 0
        else if (EARTH.test(b.name) && !ofHall(S, b.position) && ![[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]].some((d) => wet(bot.blockAt(b.position.offset(...d)))) && !/sand$|gravel/.test(bot.blockAt(b.position.offset(0, 1, 0))?.name ?? '')) v = 1
      }
      seen.set(k, v)
    }
    return seen.get(k)
  }
  const start = from.floored()
  // By the number of blocks dug first, then by the steps.
  const queues = Array.from({ length: most + 1 }, () => [])
  const best = new Map([[start.toString(), 0]])
  queues[0].push({ p: [start.x, start.y, start.z], up: null, dig: [] })
  let n = 0
  for (let cost = 0; cost <= most; cost++) {
    for (let i = 0; i < queues[cost].length; i++) {
      const q = queues[cost][i]
      const [x, y, z] = q.p
      if (x === to.x && z === to.z && Math.abs(y - to.y) <= 1) { const out = []; for (let k = q; k; k = k.up) out.unshift(...k.dig); return out }
      if (best.get(new Vec3(x, y, z).toString()) < cost) continue
      if (++n > 40000) return null
      if (n % 1500 === 0) await sleep(0)
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1, -1, -2, -3]) {
        const c = [x + dx, y + dy, z + dz]
        if (Math.abs(c[0] - start.x) > 56 || Math.abs(c[2] - start.z) > 56 || !(at(c[0], c[1] - 1, c[2]) > 0) || bot.blockAt(new Vec3(c[0], c[1] - 1, c[2]))?.boundingBox !== 'block') continue
        const need = [[c[0], c[1], c[2]], [c[0], c[1] + 1, c[2]]]
        if (dy > 0) need.push([x, y + 2, z])
        for (let h = c[1] + 2; h <= y + 1; h++) need.push([c[0], h, c[2]])
        const dig = need.filter((k) => at(...k) > 0)
        const sum = cost + dig.reduce((m, k) => m + at(...k), 0)
        const key = new Vec3(...c).toString()
        if (!(sum <= most) || (best.get(key) ?? Infinity) <= sum) continue
        best.set(key, sum)
        queues[sum].push({ p: c, up: q, dig: dig.map((k) => new Vec3(...k)) })
      }
    }
  }
  return null
}

// Five of seven stood in pits and in a cave below the village, and the hall waited for
// them till its time was up. The hall stands now: dig each of them a way to it.
async function fetchWays(S, to) {
  const { bot } = S
  for (const v of movable(S).sort((a, b) => a.position.distanceTo(to) - b.position.distanceTo(to))) {
    check(S)
    if (isNight(bot)) return
    if (!v.isValid || S.hall.cells.some((c) => inCell(c, v))) continue
    const dig = await wayOut(S, v.position.offset(0, 0.2, 0), to)
    if (!dig?.length) { if (!dig) S.log('hall', `no way to dig for the ${villagerOf(v).job} at ${v.position.floored()}`); continue }
    let n = 0
    try { for (const p of dig.sort((a, b) => b.y - a.y)) { await digAt(S, p, { reach: true }); n++ } } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `way for the ${villagerOf(v).job}: ${err.message}`) }
    S.log('hall', `a way for the ${villagerOf(v).job} at ${v.position.floored()}: ${n} of ${dig.length} blocks`)
  }
}

// A village with enough of them. The nearest one had a single one left once, and
// the hall stood empty for twenty minutes.
async function hallVillage(S, n) {
  let best = null
  for (let i = 0; i < 5; i++) {
    try { await toVillage(S) } catch (err) { if (err instanceof Abort) throw err; if (!/nobody lives/.test(err.message)) break; continue }
    const list = movable(S)
    if (list.length > (best?.n ?? 0)) best = { n: list.length, at: amid(list) }
    if (list.length >= n) return
    S.log('hall', `${list.length} here could move in, we want ${n}: on to the next village`)
    crossOff(S)
    S.folkAt = null
  }
  if (!best) throw new Error('nobody for a hall')
  await walkNear(S, best.at, 8)
}

// What the hall is made of stays in the bag until it stands: two grindstones, a
// composter and half the stone were thrown out again on the way to the site.
export async function tradingHall(S, opts) {
  const { bot } = S
  const others = bot.wanted
  bot.wanted = (n) => !!STATIONS[n] || /^(cobblestone|cobbled_deepslate)$/.test(n) && count(bot, n) <= 128 || !!others?.(n)
  try { return await hall(S, opts) } finally { bot.wanted = others }
}

async function hall(S, { cells = 4, minutes = 20 } = {}) {
  const { bot } = S
  cells = Math.max(1, Math.min(10, cells))
  if (S.hall) await toVillage(S)
  else {
    await hallVillage(S, Math.min(cells, 3))
    const folk = movable(S)
    const heart = amid(folk)
    if (!heart) throw new Error('nobody here for a hall') // ten minutes of digging stone for it came first
    cells = Math.min(cells, Math.max(1, folk.length))
    let list = await takeStations(S, 99)
    // Two of a trade only when there is nothing else.
    list = [...new Set(list)].concat(list.filter((k, i) => list.indexOf(k) !== i))
    // The ones we lack are made of wood, and in the Nether nobody picked any up.
    if (new Set(list).size < cells && plankEquiv(bot) < 16) {
      try { await gatherWood(S, 5) } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `wood: ${err.message}`) }
    }
    for (const k of ['fletching_table', 'composter', 'smithing_table', 'barrel']) {
      if (new Set(list).size >= cells) break
      if (list.includes(k)) continue
      try { await ensureItem(S, k, 1); list = [k, ...list] } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `${k}: ${err.message}`) }
    }
    if (!list.length) throw new Error('no work stations for a hall')
    // One of each first, and of those the ones who sell best: two lecterns stayed in
    // the bag once while a barrel got a cell, and later no librarian was to be had.
    const best = ['lectern', 'fletching_table', 'blast_furnace', 'smithing_table', 'grindstone', 'composter', 'brewing_stand', 'stonecutter']
    const rank = (a, b) => (best.indexOf(a) + 99) % 99 - (best.indexOf(b) + 99) % 99
    list = [...new Set(list)].sort(rank).concat(list.filter((k, i) => list.indexOf(k) !== i)).slice(0, cells).sort(rank)
    const plan = hallPlan(list)
    const stones = 20 + list.length * 18 + 16
    if (cobbleCount(bot) < stones) await mine(S, 'stone', stones - cobbleCount(bot))
    // They look for work no further than 48 blocks away: right among them.
    await walkNear(S, amid(movable(S)) ?? heart, 8)
    // They came to within three blocks once and stood below a bank for the whole time:
    // it has to be a place they can walk to, on the side that is open.
    await helpOut(S)
    const near = movable(S)
    const paths = walks(bot, near)
    const want = Math.min(near.length, list.length)
    const siteCost = (x, y, z) => 60 * Math.max(0, want - Math.max(...[-1, 0, 1].map((n) => paths.get(`${x + list.length},${y + n},${z - 1}`) ?? 0)))
    const middle = amid(near) ?? heart
    const { origin } = await bot.raise(S, { name: 'trading hall', at: { x: middle.x, z: middle.z }, siteCost, ...plan })
    S.log('hall', `${Math.max(...[-1, 0, 1].map((n) => paths.get(`${origin.x + list.length},${origin.y + n},${origin.z - 1}`) ?? 0))} of ${near.length} can walk to it`)
    const o = new Vec3(origin.x, origin.y, origin.z)
    S.hall = { origin: o, stations: list, cells: list.map((_, i) => o.offset(2 * i + 1, 0, 2)), back: new Vec3(0, 0, -2), front: new Vec3(0, 0, 2), closed: new Set() }
    for (const [i] of list.entries()) S.placed.push(o.offset(2 * i + 1, 0, 3))
  }
  const h = S.hall
  // In the cell, and with nothing of him over the edge where the wall comes.
  const who = (c) => villagers(bot, 64).find((v) => inCell(c, v) && v.position.z - c.z > -0.68)
  const end = Date.now() + minutes * 60000
  S.log('hall', `built at ${h.origin} with ${h.stations.join(', ')}; waiting for them to come in`)
  // Stand aside, but near enough to close a cell at once.
  const wait = h.cells[Math.floor(h.cells.length / 2)].offset(0, 0, -8)
  // The wall behind them stands on the ground outside, and that may be a slope:
  // one cell was entered 600 times and never shut.
  const footing = async (c) => {
    for (const z of [0, -1, -2]) {
      const p = c.offset(0, -1, z)
      if (bot.blockAt(p)?.boundingBox !== 'empty') continue
      const name = findItem(bot, (n) => /^(cobblestone|cobbled_deepslate|stone|andesite|diorite|granite|dirt)$/.test(n))?.name
      try { if (name) await placeAt(S, name, p) } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `floor at ${p}: ${err.message}`) }
    }
  }
  for (const c of h.cells) await footing(c)
  // Two stones shut a cell. With one in the bag the wall stayed half, and he walked out.
  const short = 2 * (h.cells.length - h.closed.size) + 4
  if (cobbleCount(bot) < short) {
    try { await mine(S, 'stone', short - cobbleCount(bot)) } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `stones to shut the cells: ${err.message}`) }
  }
  await fetchWays(S, h.origin.offset(h.cells.length, 0, -1))
  let lone = Date.now()
  let last = lone
  let told = Date.now()
  while (h.closed.size < h.cells.length && Date.now() < end) {
    check(S)
    await waitCombat(S)
    if (Date.now() - told > 60000) {
      told = Date.now()
      S.log('hall', `outside: ${villagers(bot, 64).map((v) => `${villagerOf(v).job} ${v.position.minus(h.origin).floored()}`).join(' ') || 'nobody'}`)
    }
    if (movable(S, 64).some((v) => v.position.distanceTo(h.origin) < 48)) lone = Date.now()
    if (Date.now() - lone > 90000 || h.closed.size && Date.now() - last > 360000) break // the rest is not coming
    if (isNight(bot)) { await S.nightGuard?.(); await sleep(500); continue }
    for (const [i, c] of h.cells.entries()) {
      if (h.closed.has(i) || !who(c)) continue
      const stone = () => findItem(bot, (n) => /^(cobblestone|cobbled_deepslate|stone|andesite|diorite|granite)$/.test(n))?.name
      try {
        for (const y of [0, 1]) {
          const p = c.plus(h.back).offset(0, y, 0)
          if (bot.blockAt(p)?.boundingBox === 'block') continue
          if (!stone()) throw new Error('no stone left to shut it')
          await placeAt(S, stone(), p)
        }
        if (who(c)) { h.closed.add(i); last = Date.now(); for (const y of [1, 0]) await digAt(S, c.plus(h.front).offset(0, y, 0)); S.log('hall', `cell ${i + 1} (${h.stations[i]}) is taken: ${h.closed.size} of ${h.cells.length}`) } else {
          for (const y of [1, 0]) await digAt(S, c.plus(h.back).offset(0, y, 0))
        }
      } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `cell ${i + 1}: ${err.message}`); await footing(c); await sleep(2000) }
    }
    if (bot.entity.position.distanceTo(wait) > 4) await goto(S, new goals.GoalNear(wait.x, wait.y, wait.z, 2), { timeout: 15000, tries: 1, dig: false }).catch((err) => { if (err instanceof Abort) throw err })
    await sleep(300)
  }
  if (!h.closed.size) {
    // The stations come along to the next village: without them the second try ended
    // before it began.
    for (const c of h.cells) {
      const p = c.offset(0, 0, 1)
      try { if (STATIONS[bot.blockAt(p)?.name]) { await digAt(S, p, { reach: true }); await collectDrops(S, p, 4, 3000) } } catch (err) { if (err instanceof Abort) throw err; S.log('hall', `station at ${p}: ${err.message}`) }
    }
    S.hall = null
    crossOff(S)
    throw new Error('nobody moved into the hall')
  }
  return { cells: h.cells.length, taken: h.closed.size, stations: h.stations, at: h.origin }
}
