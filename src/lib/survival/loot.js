// What a player does without thinking: after dying, run back for the things, and
// look into the bag when somebody hands something over.

import { Abort, check, sleep, count, has, bestTool, tierOf, ensureItem, collectDrops, pickUpPlaced, cobbleCount, plankEquiv, goto, goals } from './core.js'
import { ensurePickaxe, exposed, gatherWood, mine } from './gather.js'
import { walkNear } from './places.js'
import { tunnel, near, downTo } from './tunnel.js'

const WORTH = [[/^netherite_|upgrade_smithing|elytra|totem|^mace$|enchanted_golden/, 30], [/^diamond_|debris/, 12], [/^diamond$/, 3], [/^iron_(helmet|chestplate|leggings|boots|pickaxe|sword|axe)$|shield|bucket|^bow$/, 3], [/_ingot$|^raw_(iron|gold)|golden_apple|obsidian|lapis|^book/, 0.7], [/_log$|^coal$|cooked_/, 0.2]]
export const worth = (items) => Math.round(items.reduce((n, i) => n + i.count * (WORTH.find(([r]) => r.test(i.name))?.[1] ?? 0), 0))
const dropped = (e) => { try { return e.getDroppedItem()?.name ?? '' } catch { return '' } }
const all = (bot) => bot.inventory.slots.slice(5).filter(Boolean).map((i) => ({ name: i.name, count: i.count }))

// Remembers what we carried and where we stood, and writes a grave when we die.
export function watchDeaths(S, onDeath) {
  const { bot } = S
  S.graves = []
  let last = null
  let n = 0
  bot.on('physicsTick', () => { if (++n % 10 === 0 && bot.health > 0) last = { pos: bot.entity.position.clone(), dim: bot.game.dimension, items: all(bot) } })
  bot.on('death', () => {
    if (last) S.graves.push({ ...last, worth: worth(last.items), at: Date.now(), tries: 0 })
    last = null
    onDeath()
  })
}

// The best grave that is worth the way. Things on the ground last five minutes,
// but that clock stands still while nobody is near.
export const grave = (S) => S.graves.filter((g) => g.dim === S.bot.game.dimension && g.worth >= 6 && g.tries < 3 && g.pos.distanceTo(S.bot.entity.position) < 1000 && Date.now() - g.at < 40 * 60000).sort((a, b) => b.worth - a.worth)[0]

// To a spot within r blocks: through the rock with a pickaxe, else on foot.
async function reach(S, p, r, opts) {
  if (bestTool(S.bot, 'pickaxe')) return tunnel(S, (b) => near(b, p, r), opts)
  await goto(S, new goals.GoalNear(p.x, p.y, p.z, Math.max(1, r)), { timeout: 12000, tries: 1, dig: false, place: false }).catch((err) => { if (err instanceof Abort) throw err })
}

// Things that float on water, or lie under it: swim straight at them.
async function swimTo(S, it) {
  const { bot } = S
  try {
    for (const end = Date.now() + 6000; it.isValid && Date.now() < end;) {
      check(S)
      const at = it.position
      await bot.lookAt(at.offset(0, 0.2, 0), true)
      bot.setControlState('forward', Math.hypot(at.x - bot.entity.position.x, at.z - bot.entity.position.z) > 0.3)
      bot.setControlState('jump', bot.entity.isInWater ? at.y > bot.entity.position.y - 0.4 : bot.entity.isCollidedHorizontally)
      bot.setControlState('sneak', bot.entity.isInWater && at.y < bot.entity.position.y - 1)
      await sleep(50)
    }
  } finally { for (const c of ['forward', 'jump', 'sneak']) bot.setControlState(c, false) }
}

// The things lie far off, where their clock stands still: no hurry. Bare, hungry
// and by night one bot died twice more on 800 blocks of way. A sword, daylight and
// meat first.
async function getReady(S) {
  const { bot } = S
  const steps = [
    () => S.nightGuard?.(),
    async () => { if (!bestTool(bot, 'pickaxe') && plankEquiv(bot) < 16) await gatherWood(S, 4) },
    () => ensurePickaxe(S, 0),
    async () => { if (cobbleCount(bot) < 24) await mine(S, 'stone', 24 - cobbleCount(bot)) },
    () => ensurePickaxe(S, 1),
    async () => { if (tierOf(bestTool(bot, 'sword')?.name ?? '') < 1) await ensureItem(S, 'stone_sword', 1) },
    () => S.nightGuard?.(),
    () => S.stockUp?.(4),
  ]
  for (const step of steps) {
    try { await step() } catch (err) { if (err instanceof Abort) throw err; S.log('survival', `before we go for our things: ${err.message}`) }
  }
}

export async function fetchLoot(S) {
  const { bot } = S
  for (let i = 0; i < 100 && !(bot.health > 0); i++) await sleep(100)
  await sleep(1000) // the world round the spawn point has to come in
  const g = grave(S)
  if (!g) return null
  g.tries++
  const p = g.pos.floored()
  S.log('survival', `died with things worth ${g.worth} at ${p.x} ${p.y} ${p.z}: going back for them`)
  bot.chat('I died. Going back for my stuff.')
  if (Math.hypot(p.x - bot.entity.position.x, p.z - bot.entity.position.z) > 200) await getReady(S)
  const before = worth(all(bot))
  S.fetching = g // no hiding from the night on this way
  try {
    const deep = p.y < bot.entity.position.y - 12
    if (deep && !bestTool(bot, 'pickaxe')) {
      // By hand the way down takes three times as long as chopping this wood.
      if (count(bot, (n) => /_(log|planks)$/.test(n)) < 4) await gatherWood(S, 4)
      await ensurePickaxe(S, 0)
      await pickUpPlaced(S, 'crafting_table')
    }
    await walkNear(S, { x: p.x, z: p.z, kind: 'our things' })
    if (deep && tierOf(bestTool(bot, 'pickaxe')?.name ?? '') < 1) {
      await tunnel(S, (b) => downTo(b, Math.floor(b.entity.position.y) - 5))
      if (cobbleCount(bot) >= 3) await ensureItem(S, 'stone_pickaxe', 1).catch((err) => { if (err instanceof Abort) throw err })
    }
    if (bot.entity.position.distanceTo(p) > 3) await reach(S, p, 1)
    await collectDrops(S, p, 14, 25000)
    // What is left lies behind a corner or up on a ledge: dig to each piece.
    const good = () => Object.values(bot.entities).filter((e) => e.name === 'item' && e.position.distanceTo(p) < 14 && worth([{ name: dropped(e), count: 64 }]) > 0)
      .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
    const tried = new Map()
    for (const end = Date.now() + 60000; Date.now() < end;) {
      check(S)
      const it = good().find((e) => (tried.get(e.id) ?? 0) < 2)
      if (!it) break
      tried.set(it.id, (tried.get(it.id) ?? 0) + 1)
      const wet = [0, -1].some((y) => bot.blockAt(it.position.offset(0, y, 0))?.name === 'water')
      try { await (wet && it.position.distanceTo(bot.entity.position) < 14 ? swimTo(S, it) : reach(S, it.position.floored(), 0, { tries: 2 })) } catch (err) { if (err instanceof Abort) throw err }
      for (let i = 0; i < 10 && it.isValid; i++) await sleep(50)
    }
    await S.wearArmor?.()
    const got = worth(all(bot)) - before
    const lost = g.items.filter((i) => worth([i]) > 0 && !has(bot, i.name)).map((i) => i.name)
    if (lost.length) S.log('survival', `not found: ${[...new Set(lost)].join(', ')}`)
    if (got > 0) S.graves = S.graves.filter((o) => o !== g)
    S.log('survival', got > 0 ? `got our things back: worth ${got} of ${g.worth}` : 'our things are gone')
    if (got <= 0) g.tries = 9
    return got
  } catch (err) {
    if (err instanceof Abort) throw err
    S.log('survival', `our things: ${err.message}`)
    return null
  } finally { S.fetching = null }
}

// Tells when something is suddenly in the bag that we neither dug, picked up,
// crafted nor took out of a chest: somebody gave it to us (/give). `fresh`: we
// held none of it in the last minute.
export function watchGifts(S, onGift) {
  const { bot } = S
  const own = new Map() // name -> when we last picked one up
  const held = new Map() // name -> when we last had one
  let ours = 0 // crafting, chests and furnaces until then
  const craft = bot.craft
  bot.craft = async (...a) => { ours = Infinity; try { return await craft(...a) } finally { ours = Date.now() + 3000 } }
  bot.on('windowOpen', () => { ours = Infinity })
  bot.on('windowClose', () => { ours = Date.now() + 3000 })
  bot.on('playerCollect', (who, e) => {
    if (who !== bot.entity) return
    own.set(dropped(e) || '*', Date.now())
  })
  bot.on('spawn', () => { seen = null; ours = Date.now() + 4000 })
  let seen = null // name -> [count, when]: the most we held in the last seconds
  const sums = () => { const m = {}; for (const i of [...all(bot), bot.inventory.selectedItem].filter(Boolean)) m[i.name] = (m[i.name] ?? 0) + i.count; return m }
  bot.once('end', () => clearInterval(timer))
  let at = Date.now()
  const timer = setInterval(() => {
    const now = Date.now()
    // Nothing ran for a while: what came in meanwhile may well be our own.
    if (now - at > 2000) ours = Math.max(ours, now + 3000)
    at = now
    if (!bot.entity || !(bot.health > 0)) return
    const have = sums()
    const quiet = now > ours && now - (own.get('*') ?? 0) > 3000
    const gifts = {}
    if (seen) for (const [n, c] of Object.entries(have)) {
      const most = Math.max(0, ...(seen[n] ?? []).map(([k]) => k))
      // Our own bucket, emptied or filled a moment ago.
      const poured = /bucket$/.test(n) && Object.keys(seen).some((o) => o !== n && /bucket$/.test(o) && (have[o] ?? 0) < Math.max(0, ...seen[o].map(([k]) => k)))
      if (quiet && c > most && !poured && now - (own.get(n) ?? 0) > 3000) gifts[n] = c - most
      // Our own pickaxe, out of sight for a moment while the hands changed.
      if (gifts[n] && now - (held.get(n) ?? 0) < 60000 && bot.registry.itemsByName[n]?.stackSize === 1) delete gifts[n]
    }
    const fresh = Object.keys(gifts).some((n) => now - (held.get(n) ?? 0) > 60000)
    for (const n of Object.keys(have)) held.set(n, now)
    seen ??= {}
    for (const n of new Set([...Object.keys(have), ...Object.keys(seen)])) seen[n] = [...(seen[n] ?? []).filter(([, t]) => now - t < 5000), [have[n] ?? 0, now]]
    if (Object.keys(gifts).length) onGift(gifts, fresh)
  }, 400).unref()
}
