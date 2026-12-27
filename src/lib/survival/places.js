// Villages, temples, mines and the like: noticed from the blocks in every chunk
// the server sends, then emptied chest by chest. No /locate and no seed, but it
// does see through the ground, as the ore search does.

import { Vec3 } from 'vec3'
import { Abort, check, sleep, waitCombat, digAt, digBlock, makeRoom, dropJunk, goto, goals, bestTool, liquidNear, plankEquiv } from './core.js'
import { climb, ensurePickaxe, exposed, explore, gatherWood } from './gather.js'
import { roam, travel, travelToAny } from './surface.js'
import { tunnel, nextTo } from './tunnel.js'

// What gives a place away: any one of `any`, or all of `all`, in one chunk.
const SIGNS = {
  village: { any: ['bell', 'dirt_path'] },
  ruined_portal: { any: ['crying_obsidian'] },
  desert_pyramid: { any: ['blue_terracotta'] },
  jungle_temple: { all: ['mossy_cobblestone', 'tripwire'] },
  stronghold: { any: ['end_portal_frame'] },
  mineshaft: { all: ['rail', 'oak_planks'] },
  dungeon: { all: ['spawner', 'mossy_cobblestone'] },
  trial_chambers: { any: ['trial_spawner'] },
  ancient_city: { any: ['reinforced_deepslate', 'sculk_shrieker'] },
}
// The warden, and rooms full of spawners: more than the chests there are worth.
const DEADLY = new Set(['ancient_city', 'trial_chambers'])
// Where to look for what: the biomes they stand in.
export const LIKES = { village: /plains|desert|savanna|taiga|meadow/, desert_pyramid: /desert/, jungle_temple: /jungle/ }

const TAKE = /diamond|emerald|netherite|_ingot$|^raw_|^coal$|golden_|enchanted|^book$|obsidian|saddle|_horse_armor|totem|template|disc|ender|experience_bottle|^iron_|^chainmail_|name_tag|bread|apple|carrot|potato|cooked_|beetroot$|melon_slice|flint|arrow|shield|bucket|lapis|redstone$|gunpowder|string|leather$|_log$|_sapling$|wheat|paper|bell|heart_of_the_sea|tnt/
const FIRST = [/netherite|totem|template|enchanted_golden/, /diamond|emerald/, /golden_apple|enchanted|_ingot$|obsidian|ender/]
const rank = (n) => { const i = FIRST.findIndex((r) => r.test(n)); return i < 0 ? FIRST.length : i }

const key = (p) => `${p.x},${p.y},${p.z}`

export function watchPlaces(bot) {
  if (bot.places) return bot.places
  const ids = (n) => { const b = bot.registry.blocksByName[n]; return b ? Array.from({ length: b.maxStateId - b.minStateId + 1 }, (_, i) => b.minStateId + i) : [] }
  const signs = Object.entries(SIGNS).map(([kind, { any, all }]) => ({ kind, any: any && new Set(any.flatMap(ids)), all: all?.map((n) => new Set(ids(n))) }))
  const chest = new Set(['chest', 'trapped_chest'].flatMap(ids))
  const map = bot.places = { seen: new Set(), kinds: new Map(), chests: new Map() }
  const look = (cx, cz) => {
    if (bot.game.dimension !== 'overworld' || map.seen.has(`${cx},${cz}`)) return
    map.kinds.delete(`${cx},${cz}`)
    const col = bot.world.getColumn(cx, cz)
    if (!col) return
    map.seen.add(`${cx},${cz}`)
    const has = (set) => col.sections.some((s) => s?.data && (s.data.palette ?? [s.data.value]).some((v) => set.has(v)))
    for (const s of signs) if (s.any ? has(s.any) : s.all.every(has)) map.kinds.set(`${cx},${cz}`, [...(map.kinds.get(`${cx},${cz}`) ?? []), s.kind])
    const base = col.minY ?? -64
    col.sections.forEach((s, i) => {
      if (!s?.data || !(s.data.palette ?? [s.data.value]).some((v) => chest.has(v))) return
      for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
        const p = new Vec3(cx * 16 + x, base + i * 16 + y, cz * 16 + z)
        if (chest.has(col.getBlockStateId(new Vec3(x, p.y, z)))) map.chests.set(key(p), p)
      }
    })
  }
  bot.on('chunkColumnLoad', (p) => { try { look(p.x >> 4, p.z >> 4) } catch {} })
  // What is loaded, once more: things get built and dug away.
  map.refresh = () => { for (const c of bot.world.getColumns()) { map.seen.delete(`${c.chunkX},${c.chunkZ}`); look(Number(c.chunkX), Number(c.chunkZ)) } }
  map.refresh()
  return map
}

// The kinds of place round a spot: a big one reaches over several chunks.
export function kindsAt(bot, p, r = 1) {
  const map = watchPlaces(bot)
  const out = new Set()
  for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) for (const k of map.kinds.get(`${(p.x >> 4) + x},${(p.z >> 4) + z}`) ?? []) out.add(k)
  return out
}

// The nearest known chunk of a kind, { x, z, kind }.
export function nearestPlace(bot, kind, skip = () => false) {
  const me = bot.entity.position
  return [...watchPlaces(bot).kinds].filter(([, k]) => k.includes(kind))
    .map(([k]) => { const [x, z] = k.split(',').map((v) => v * 16 + 8); return { x, z, kind, d: Math.hypot(x - me.x, z - me.z) } })
    .filter((p) => !skip(p)).sort((a, b) => a.d - b.d)[0] ?? null
}

// Walk until a place of this kind is known, and then to it.
export async function findPlace(S, kind, { minutes = 25, skip } = {}) {
  const { bot } = S
  watchPlaces(bot).refresh()
  const end = Date.now() + minutes * 60000
  for (let lost = 0; ;) {
    check(S)
    await waitCombat(S)
    await S.nightGuard?.()
    const p = nearestPlace(bot, kind, skip)
    try {
      if (p && p.d < 20) return p
      if (p) {
        S.log('survival', `${kind} at ${p.x} ${p.z}, ${Math.round(p.d)} away`)
        if (await walkNear(S, p, 10)) return p
        throw new Error(`no way to the ${kind}`)
      }
      if (Date.now() > end) throw Object.assign(new Error(`no ${kind} found in ${minutes} minutes`), { over: true })
      if (!exposed(bot)) { await explore(S, 24); continue }
      S.roamStop = () => !!nearestPlace(bot, kind, skip)
      try { if (!(await roam(S, 100, LIKES[kind], 25, 240))) await explore(S, 60) } finally { S.roamStop = null }
    } catch (err) {
      if (err instanceof Abort || err.over) throw err
      S.log('survival', `looking for a ${kind}: ${err.message}`)
      if (++lost > 12) throw err
      await sleep(500)
      // The same plan from the same spot fails the same way: twelve times in three
      // seconds once. Up into the open first, then from somewhere else.
      if (lost > 1) {
        try { if (!exposed(bot)) await climb(S); else await explore(S, 24 + lost * 4) } catch (e) { if (e instanceof Abort) throw e; S.log('survival', `from another spot: ${e.message}`) }
      }
    }
  }
}

// Over the ground to within r blocks of (x, z), also when that is further than
// one map reaches.
export async function walkNear(S, to, r = 6) {
  const { bot } = S
  const far = () => Math.hypot(to.x - bot.entity.position.x, to.z - bot.entity.position.z)
  for (let i = 0; i < 25 && far() > r; i++) {
    check(S)
    if (!S.hurry) await S.nightGuard?.()
    const was = far()
    const o = bot.entity.position.clone()
    await travel(S, (x, z) => {
      const left = Math.hypot(x - to.x, z - to.z)
      if (left <= r) return left * 0.5
      return was > 90 && Math.hypot(x - o.x, z - o.z) >= 60 && left < was - 20 ? left * 1.5 : null
    }, { what: to.kind ?? 'the place', tries: 3 }).catch((err) => { if (err instanceof Abort) throw err })
    if (far() > was - 5) break
  }
  return far() <= r + 2
}

// ---------- chests ----------

const chestAt = (bot, p) => /^(trapped_)?chest$/.test(bot.blockAt(p)?.name ?? '')
const eye = (bot) => bot.entity.position.offset(0, 1.62, 0)
const middle = (p) => p.offset(0.5, 0.5, 0.5)

// A chest with no known place round it is only ours to take when nobody lives
// there: buried under sand, or in a wreck under the sea. Not another player's.
function fair(S, p) {
  const { bot } = S
  if (S.home && S.home.distanceTo(p) < 24 || S.placed.some((q) => q.equals(p))) return false
  const kinds = kindsAt(bot, p)
  if ([...kinds].some((k) => DEADLY.has(k))) return false
  if (kinds.size) return true
  const near = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].map((d) => bot.blockAt(p.offset(...d))?.name)
  return /sand|gravel|stone|water|dirt/.test(near[0] ?? '') && !near.includes('air')
}

export function chestsKnown(S, range = 160) {
  const { bot } = S
  const me = bot.entity.position
  const done = S.emptied ??= new Set()
  return [...watchPlaces(bot).chests.values()]
    .filter((p) => p.distanceTo(me) < range && !done.has(key(p)) && !S.bad.has(`chest ${key(p)}`))
    .filter((p) => chestAt(bot, p) && fair(S, p))
    .filter((p) => !liquidNear(bot, p, ['water', 'lava']))
    .sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
}

// Traps first: a spawner nearby is dug out, a pressure plate over TNT as well.
// Digging a plate away does not set it off, standing on it does.
async function disarm(S, p) {
  const { bot } = S
  const ids = Object.values(bot.registry.blocksByName).filter((b) => /^spawner$|^stone_pressure_plate$/.test(b.name)).map((b) => b.id)
  for (const q of bot.findBlocks({ matching: ids, maxDistance: 12, count: 8, point: p })) {
    if (S.bad.has(`trap ${key(q)}`)) continue
    S.bad.add(`trap ${key(q)}`)
    const name = bot.blockAt(q).name
    if (name === 'spawner' && !bestTool(bot, 'pickaxe')) throw new Error('a spawner, and no pickaxe')
    await tunnel(S, (b) => nextTo(b, [q]))
    await digAt(S, q)
    S.log('survival', `${name.replace(/_/g, ' ')} at ${q} is gone`)
  }
}

export async function openChest(S, p, fn) {
  const { bot } = S
  const lid = p.offset(0, 1, 0)
  if (bot.blockAt(lid)?.boundingBox === 'block' && !(await digBlock(S, bot.blockAt(lid)))) throw new Error('something lies on the chest')
  await waitCombat(S)
  bot.handBusy = true
  let w = null
  try {
    await bot.lookAt(middle(p), true)
    w = await Promise.race([bot.openContainer(bot.blockAt(p)), sleep(3000).then(() => { throw new Error('the chest does not open') })])
    return await fn(w)
  } finally {
    if (w) bot.closeWindow(w)
    await sleep(150)
    bot.handBusy = false
  }
}

// Take what is worth carrying, the best first.
async function takeAll(S, w, want) {
  const got = {}
  const wanted = (n) => TAKE.test(n) || want?.test(n) || S.bot.wanted?.(n)
  for (const it of w.containerItems().filter((i) => wanted(i.name)).sort((a, b) => rank(a.name) - rank(b.name))) {
    const bag = w.slots.slice(w.inventoryStart, w.inventoryEnd)
    const fits = bag.some((s) => s && s.type === it.type && s.count + it.count <= s.stackSize)
    if (!fits && bag.filter((s) => !s).length < (rank(it.name) < 2 ? 1 : 4)) continue // room to craft with
    try { await w.withdraw(it.type, null, it.count); got[it.name] = (got[it.name] ?? 0) + it.count } catch (err) { S.log('survival', `loot ${it.name}: ${err.message}`); break }
  }
  return got
}

export async function lootChest(S, p, want = null) {
  const { bot } = S
  await dropJunk(bot, 8)
  const far = () => middle(p).distanceTo(eye(bot))
  if (exposed(bot) && exposed(bot, p) && far() > 5) await travelToAny(S, [p], { reach: 3, what: 'a chest' }).catch((err) => { if (err instanceof Abort) throw err })
  if (far() < 40) await disarm(S, p)
  const seen = () => far() < 4 && bot.canSeeBlock(bot.blockAt(p))
  for (const dig of [false, true]) if (!seen() && far() < 40) await goto(S, new goals.GoalGetToBlock(p.x, p.y, p.z), { timeout: 12000, tries: 1, dig }).catch((err) => { if (err instanceof Abort) throw err })
  if (!seen()) await tunnel(S, (b) => nextTo(b, [p]))
  await makeRoom(bot)
  const got = await openChest(S, p, (w) => takeAll(S, w, want))
  S.emptied.add(key(p))
  // the other half of a double chest had the same things in it
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) if (chestAt(bot, p.offset(dx, 0, dz)) && bot.blockAt(p)?.getProperties?.().type !== 'single') S.emptied.add(key(p.offset(dx, 0, dz)))
  S.log('survival', `chest at ${p} (${[...kindsAt(bot, p)].join(', ') || 'hidden'}): ${JSON.stringify(got)}`)
  return got
}

// Empty every chest we know of, then look for more places until time is up.
export async function lootPlaces(S, { minutes = 20, kind = null, want = null, chests = Infinity } = {}) {
  const { bot } = S
  watchPlaces(bot).refresh()
  const end = Date.now() + minutes * 60000
  const all = {}
  let opened = 0
  let lost = 0
  while (Date.now() < end && opened < chests) {
    check(S)
    await sleep(50)
    await waitCombat(S)
    await S.nightGuard?.()
    // Wood for the pickaxes to come, while there are trees: down there are none.
    if (exposed(bot) && plankEquiv(bot) < 8 && !(Date.now() < S.woodAt)) {
      S.woodAt = Date.now() + 180000
      await gatherWood(S, 4).catch((err) => { if (err instanceof Abort) throw err; S.log('survival', `wood for the way: ${err.message}`) })
    }
    if (!bestTool(bot, 'pickaxe')) await ensurePickaxe(S, 0).catch((err) => { if (err instanceof Abort) throw err })
    const p = chestsKnown(S).find((q) => !kind || kindsAt(bot, q).has(kind))
    try {
      if (p) {
        S.bad.add(`chest ${key(p)}`) // once: a chest we cannot get at is no reason to stay
        for (const [k, n] of Object.entries(await lootChest(S, p, want))) all[k] = (all[k] ?? 0) + n
        opened++
        await S.wearArmor?.()
        continue
      }
      // Ones we saw from afar, and could not look at closely.
      const place = Object.keys(SIGNS).filter((k) => !DEADLY.has(k) && (!kind || k === kind))
        .map((k) => nearestPlace(bot, k, (q) => q.d < 70 || S.bad.has(`place ${q.x},${q.z}`))).filter(Boolean).sort((a, b) => a.d - b.d)[0]
      if (place) { S.bad.add(`place ${place.x},${place.z}`); await walkNear(S, place, 24); continue }
      if (!exposed(bot)) { await explore(S, 24); continue }
      const known = chestsKnown(S).length
      S.roamStop = () => chestsKnown(S).length > known
      try { if (!(await roam(S, 100, LIKES[kind], 25, 240))) await explore(S, 60) } finally { S.roamStop = null }
    } catch (err) {
      if (err instanceof Abort) throw err
      S.log('survival', `looting: ${err.message}`)
      if (++lost > 20) break
      await sleep(300)
    }
  }
  return { opened, got: all }
}
