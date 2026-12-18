// Survival skills against the live local server, in the natural world around
// x=-4000 z=-4000. Ground truth (inventory, equipment, blocks) comes from the
// server over RCON. Prints a JSON REPORT line at the end.
//
//   node test/skills.js                 all scenarios
//   ONLY=progress node test/skills.js   scenarios whose name starts with ONLY
//   SPOTS="-4400,-4400;-3504,-4464"     fresh spots for the progression runs

import { cmd, closeRcon, startBot, sleep, health as hp } from './lib.js'

const NAME = 'SkillBot'
const CONTROL = 3081
const report = {}
const only = process.env.ONLY ? process.env.ONLY.split(',') : null
const want = (name) => !only || only.some((o) => name.startsWith(o))

const SPOT = {
  craft: (process.env.CRAFT_SPOT ?? '-4128,-4600').split(',').map(Number),
  mine: (process.env.MINE_SPOT ?? '-4096,-4224').split(',').map(Number),
  shelter: (process.env.SHELTER_SPOT ?? '-4140,-4580').split(',').map(Number),
  grind: (process.env.GRIND_SPOT ?? '-3700,-4800').split(',').map(Number),
  diamond: (process.env.DIAMOND_SPOT ?? '-4928,-3904').split(',').map(Number),
  misc: (process.env.MISC_SPOT ?? '-4224,-3204').split(',').map(Number),
}
const PROGRESS_SPOTS = (process.env.SPOTS ?? '-4400,-4400;-3504,-4464').split(';').map((s) => s.split(',').map(Number))

// ---------- server truth ----------

async function serverInv() {
  const raw = await cmd(`data get entity ${NAME} Inventory`)
  const inv = {}
  for (const m of raw.matchAll(/count: (\d+), Slot: -?\d+b, id: "minecraft:(\w+)"/g)) inv[m[2]] = (inv[m[2]] ?? 0) + Number(m[1])
  return inv
}
async function serverEquip() {
  const raw = await cmd(`data get entity ${NAME} equipment`)
  const eq = {}
  for (const m of raw.matchAll(/(\w+): \{[^{}]*?id: "minecraft:(\w+)"/g)) eq[m[1]] = m[2]
  return eq
}
async function serverPos() {
  const raw = await cmd(`data get entity ${NAME} Pos`)
  const m = raw.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/)
  return m ? m.slice(1).map((v) => Math.floor(Number(v))) : null
}
async function gameTime() {
  return Number((await cmd('time query gametime')).match(/(\d+)/)[1])
}
async function isSolidAt(x, y, z) {
  const r = await cmd(`execute if block ${x} ${y} ${z} #minecraft:replaceable`)
  return !/passed/i.test(r)
}

// Put the bot on the natural surface at x z with an empty inventory.
async function freshSpot(x, z, retry = false) {
  await cmd(`gamemode survival ${NAME}`)
  await cmd(`clear ${NAME}`)
  await cmd(`effect clear ${NAME}`)
  await cmd(`forceload add ${x} ${z}`)
  await cmd(`tp ${NAME} ${x} 200 ${z}`)
  await sleep(500)
  const r = await cmd(`execute positioned ${x} 0 ${z} positioned over motion_blocking_no_leaves run tp ${NAME} ~ ~ ~`)
  await cmd(`forceload remove ${x} ${z}`)
  await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
  await cmd(`effect give ${NAME} minecraft:saturation 1 20`)
  await cmd(`attribute ${NAME} minecraft:scale base set 0.9999999`) // mineflayer #3911
  await sleep(4000) // let chunks arrive
  const pos = await serverPos()
  // a dead or respawning bot ignores the teleport: retry once
  if (!pos || Math.abs(pos[0] - x) > 8 || Math.abs(pos[2] - z) > 8) {
    if (retry) throw new Error(`bot is not at the spot: ${pos}`)
    await sleep(3000)
    return freshSpot(x, z, true)
  }
  return { tp: r, pos }
}

// ---------- bot driving ----------

const bot = startBot({ name: NAME, control: CONTROL })
let seq = 0

async function drainEvents() {
  const ev = await bot.api(`/events?since=${seq}`)
  if (ev.length) seq = ev[ev.length - 1].seq
  return ev
}

// Start an action and wait for its task to finish (done/failed event).
async function run(action, args, timeoutMs) {
  await drainEvents()
  const r = await bot.act(action, args)
  if (!r.ok) return { ok: false, error: r.error }
  const name = String(r.result).replace(/^started /, '')
  const end = Date.now() + timeoutMs
  const notes = []
  let deaths = 0
  while (Date.now() < end) {
    await sleep(1000)
    for (const e of await drainEvents()) {
      if (e.kind === 'survival' || e.kind === 'error' || e.kind === 'status') notes.push(e.text)
      if (e.kind === 'status' && e.text === 'died') deaths++
      if (process.env.VERBOSE_EVENTS) console.log(`  [${e.kind}] ${e.text}`)
      if (e.kind === 'task' && e.text.startsWith(`done: ${name}`)) return { ok: true, result: e.text.slice(`done: ${name}`.length).trim().replace(/^\((.*)\)$/s, '$1'), deaths, notes: notes.slice(-12) }
      if (e.kind === 'task' && e.text.startsWith(`failed: ${name}`)) return { ok: false, error: e.text, deaths, notes: notes.slice(-12) }
    }
  }
  await bot.act('stop', {})
  return { ok: false, error: `timeout after ${timeoutMs} ms`, deaths, notes: notes.slice(-12) }
}

async function scenario(name, fn) {
  if (!want(name)) return
  const t0 = Date.now()
  console.log(`--- ${name}`)
  try {
    report[name] = { ...(await fn()), ms: Date.now() - t0 }
  } catch (err) {
    report[name] = { pass: false, error: err.message, ms: Date.now() - t0 }
  }
  console.log(name, JSON.stringify(report[name]))
}

try {
  const pre = await cmd('list')
  if (pre.includes(NAME)) { await cmd(`kick ${NAME} stale test bot`); await sleep(2000) }
  await bot.waitConnected(60000)
  await sleep(1500)

  await scenario('craft', async () => {
    await freshSpot(...SPOT.craft)
    await cmd(`give ${NAME} minecraft:oak_log 4`)
    await sleep(800)
    const steps = {}
    for (const [item, n] of [['oak_planks', 4], ['stick', 4], ['crafting_table', 1], ['wooden_pickaxe', 1]]) {
      const r = await run('craft', { item, count: n }, 60000)
      const inv = await serverInv()
      steps[item] = { ok: r.ok, server: inv[item] ?? 0, ...(r.ok ? {} : { error: r.error }) }
    }
    const inv = await serverInv()
    return { pass: Object.values(steps).every((s) => s.ok && s.server > 0) || (inv.wooden_pickaxe === 1 && steps.oak_planks.server > 0 && steps.stick.server > 0), steps, inventory: inv }
  })

  await scenario('smelt', async () => {
    await freshSpot(...SPOT.craft)
    await cmd(`give ${NAME} minecraft:raw_iron 6`)
    await cmd(`give ${NAME} minecraft:coal 1`)
    await cmd(`give ${NAME} minecraft:cobblestone 8`)
    await cmd(`give ${NAME} minecraft:crafting_table`) // for the furnace
    await cmd(`give ${NAME} minecraft:wooden_pickaxe`)
    await sleep(800)
    const r = await run('smelt', { item: 'iron_ingot' }, 180000)
    const inv = await serverInv()
    return { pass: (inv.iron_ingot ?? 0) === 6, iron_ingot: inv.iron_ingot ?? 0, raw_iron_left: inv.raw_iron ?? 0, furnaceBack: inv.furnace ?? 0, ...r }
  })

  await scenario('mine_iron', async () => {
    const at = await freshSpot(...SPOT.mine)
    await cmd(`give ${NAME} minecraft:stone_pickaxe 2`)
    await sleep(800)
    const t = await gameTime()
    const r = await run('mine', { block: 'iron_ore', count: Number(process.env.MINE_N ?? 3) }, 10 * 60000)
    const inv = await serverInv()
    return { pass: (inv.raw_iron ?? 0) >= Number(process.env.MINE_N ?? 3), raw_iron: inv.raw_iron ?? 0, start: at.pos, end: await serverPos(), gameTicks: (await gameTime()) - t, ...r }
  })

  for (let i = 0; i < PROGRESS_SPOTS.length; i++) {
    await scenario(`progress_${i + 1}`, async () => {
      const [x, z] = PROGRESS_SPOTS[i]
      const at = await freshSpot(x, z)
      const empty = Object.keys(await serverInv()).length === 0
      const g0 = await gameTime()
      const w0 = Date.now()
      const r = await run('progress', { goal: 'iron_gear' }, 40 * 60000)
      const inv = await serverInv()
      const eq = await serverEquip()
      const need = ['iron_pickaxe', 'iron_sword', 'iron_axe', 'iron_shovel', 'bucket', 'shield']
      const armor = ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots']
      const holds = (n) => (inv[n] ?? 0) > 0 || Object.values(eq).includes(n)
      const missing = [...need, ...armor].filter((n) => !holds(n))
      const deaths = r.deaths
      return {
        pass: missing.length === 0, startedEmpty: empty, spot: [x, z], start: at.pos, end: await serverPos(),
        wallMin: +((Date.now() - w0) / 60000).toFixed(1), gameMin: +(((await gameTime()) - g0) / 1200).toFixed(1),
        missing, equipment: eq, inventory: inv, deaths, ...r,
      }
    })
  }

  // grind 32 iron ingots, starting with stone tools only: the loop has to
  // find iron, coal (or wood) for fuel, cobble for furnaces, and smelt.
  await scenario('grind_iron32', async () => {
    const at = await freshSpot(...SPOT.grind)
    for (const t of ['stone_pickaxe', 'stone_axe', 'stone_shovel', 'stone_sword']) await cmd(`give ${NAME} minecraft:${t}`)
    await sleep(800)
    const g0 = await gameTime()
    const w0 = Date.now()
    const r = await run('grind', { item: 'iron_ingot', count: 32 }, 40 * 60000)
    const inv = await serverInv()
    return {
      pass: (inv.iron_ingot ?? 0) >= 32, iron_ingot: inv.iron_ingot ?? 0, start: at.pos, end: await serverPos(),
      wallMin: +((Date.now() - w0) / 60000).toFixed(1), gameMin: +(((await gameTime()) - g0) / 1200).toFixed(1), inventory: inv, ...r,
    }
  })

  // 10 diamonds from a fresh iron-gear start (iron tools + armour, nothing else).
  await scenario('diamonds10', async () => {
    const at = await freshSpot(...SPOT.diamond)
    let out = {}
    for (const t of ['iron_pickaxe', 'iron_axe', 'iron_shovel', 'iron_sword', 'iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots', 'shield']) await cmd(`give ${NAME} minecraft:${t}`)
    await sleep(800)
    await run('get_armor', { tier: 'iron' }, 60000) // has the set: just puts it on
    const g0 = await gameTime()
    const w0 = Date.now()
    const r = await run('mine_for', { ore: 'diamond', count: 10 }, 45 * 60000)
    const inv = await serverInv()
    const deep = await serverPos()
    // the way back: from wherever it ended to where mine_for started
    const bk = await run('go_back', {}, 10 * 60000)
    const home = await serverPos()
    const off = Math.hypot(home[0] - at.pos[0], home[1] - at.pos[1], home[2] - at.pos[2])
    out = { backOk: bk.ok, deep, home, blocksFromStart: +off.toFixed(1), backError: bk.error }
    return {
      ...out, pass: (inv.diamond ?? 0) >= 10, diamond: inv.diamond ?? 0, start: at.pos, end: await serverPos(),
      wallMin: +((Date.now() - w0) / 60000).toFixed(1), gameMin: +(((await gameTime()) - g0) / 1200).toFixed(1),
      torches: inv.torch ?? 0, equipment: await serverEquip(), inventory: inv, ...r,
    }
  })

  // Worn-out pickaxe and a bag full of junk: it must craft a fresh pickaxe
  // before the old one breaks, and throw the junk away.
  await scenario('upkeep', async () => {
    await freshSpot(...SPOT.misc)
    await cmd(`give ${NAME} minecraft:stone_pickaxe[damage=121]`)
    await cmd(`give ${NAME} minecraft:stick 8`)
    await cmd(`give ${NAME} minecraft:crafting_table`)
    await cmd(`give ${NAME} minecraft:cobblestone 12`)
    for (const j of ['granite', 'diorite', 'andesite', 'tuff', 'gravel', 'flint', 'rotten_flesh']) await cmd(`give ${NAME} minecraft:${j} 256`)
    await cmd(`give ${NAME} minecraft:calcite 256`) // bag completely full
    await sleep(800)
    const junk = (i) => ['granite', 'diorite', 'andesite', 'tuff', 'gravel', 'flint', 'rotten_flesh', 'calcite'].reduce((s, k) => s + (i[k] ?? 0), 0)
    const before = await serverInv()
    const r = await run('mine', { block: 'stone', count: 24 }, 5 * 60000)
    const inv = await serverInv()
    const picks = await cmd(`execute if items entity ${NAME} container.* minecraft:stone_pickaxe[damage~{durability:{min:80}}]`)
    const raw = await cmd(`data get entity ${NAME} Inventory`)
    const free = 36 - [...raw.matchAll(/Slot: (\d+)b/g)].filter((m) => +m[1] < 36).length // bag started with 0 free
    return { pass: r.ok && junk(inv) < junk(before) && free >= 4 && /passed/.test(picks), freeSlots: free, junkBefore: junk(before), junkAfter: junk(inv), freshPickaxe: picks.trim(), ...r }
  })

  // Stop a task mid-way and start another at once: the old one must be gone.
  await scenario('stop_restart', async () => {
    await freshSpot(...SPOT.misc)
    await cmd(`give ${NAME} minecraft:stone_pickaxe 2`)
    await sleep(800)
    await bot.act('grind', { item: 'food', count: 50 })
    await sleep(6000)
    await bot.act('stop', {})
    const r = await run('mine', { block: 'stone', count: 8 }, 90000)
    const cobble = (await serverInv()).cobblestone ?? 0
    return { pass: r.ok && cobble >= 8, cobblestone: cobble, ...r }
  })

  // The other grind chains, each checked on the server.
  await scenario('grind_basic', async () => {
    await freshSpot(...SPOT.misc)
    for (const g of ['stone_pickaxe', 'stone_axe', 'stone_sword']) await cmd(`give ${NAME} minecraft:${g}`)
    await sleep(800)
    const out = {}
    const sum = (inv, re) => Object.entries(inv).filter(([k]) => re.test(k)).reduce((s, [, v]) => s + v, 0)
    for (const [item, n, re] of [['log', 6, /_log$/], ['planks', 12, /_planks$/], ['cobblestone', 20, /^cobble(stone|d_deepslate)$/], ['coal', 4, /^coal$/], ['food', 3, /beef|porkchop|mutton|chicken|rabbit$|apple|carrot|potato|bread|berries/]]) {
      const r = await run('grind', { item, count: n }, 6 * 60000)
      const have = sum(await serverInv(), re)
      out[item] = { ok: r.ok && have >= n, have, s: Math.round(JSON.parse(r.ok ? r.result : '{}').ms / 1000) || null, error: r.error }
    }
    return { pass: Object.values(out).every((o) => o.ok), ...out }
  })

  // Real strip mining (it only knows ores within 5 blocks): start in a small
  // pocket at Y -58.
  await scenario('strip_diamond', async () => {
    const at = await freshSpot(...SPOT.misc)
    const [x, z] = SPOT.misc
    await cmd(`execute at ${NAME} run fill ${x - 1} -58 ${z - 1} ${x + 1} -57 ${z + 1} air`)
    await cmd(`execute at ${NAME} run fill ${x - 1} -59 ${z - 1} ${x + 1} -59 ${z + 1} deepslate`)
    await cmd(`tp ${NAME} ${x} -58 ${z}`)
    for (const g of ['iron_pickaxe', 'stone_pickaxe 2', 'iron_sword', 'stick 16', 'crafting_table', 'coal 8', 'cobblestone 32', 'oak_planks 8']) await cmd(`give ${NAME} minecraft:${g}`)
    await sleep(3000)
    const w0 = Date.now()
    const n = Number(process.env.STRIP_N ?? 3)
    const r = await run('mine_for', { ore: 'diamond', count: n, range: 5 }, 12 * 60000)
    const inv = await serverInv()
    return { pass: (inv.diamond ?? 0) >= n, diamond: inv.diamond ?? 0, surface: at.pos, end: await serverPos(), wallMin: +((Date.now() - w0) / 60000).toFixed(1), inventory: inv, ...r }
  })

  await scenario('shelter', async () => {
    await freshSpot(...SPOT.shelter)
    await cmd(`give ${NAME} minecraft:dirt 16`)
    await sleep(800)
    const r = await run('shelter', { force: true, waitMs: 3000, leave: false }, 90000)
    // read where it sealed itself from the result, then check the walls on the server
    let walls = null
    const at = r.result && JSON.parse(r.result).at
    if (at) {
      const { x, y, z } = at
      const spots = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1], [0, 2, 0]]
      walls = 0
      for (const [dx, dy, dz] of spots) if (await isSolidAt(x + dx, y + dy, z + dz)) walls++
    }
    return { pass: r.ok && walls === 9, solidAround: walls, ...r }
  })
  // A real (short) night. Time is global and shared with other test bots, so
  // the night lasts at most ~70 s and the old time is put back afterwards.
  await scenario('night', async () => {
    await freshSpot(...SPOT.shelter)
    await cmd(`give ${NAME} minecraft:white_bed`)
    await cmd(`give ${NAME} minecraft:dirt 16`)
    await sleep(800)
    const t0 = Number((await cmd('time query daytime')).match(/(\d+)/)[1])
    const out = {}
    try {
      await cmd('time set 13500')
      await sleep(1500)
      const hp0 = await hp(NAME)
      // 1) sleep in a bed it places itself; we wake it after 8 s
      // ground truth: the server stores sleeping_pos on a player in bed (1.21.5+)
      let sleptOnServer = false
      const poll = (async () => {
        const end = Date.now() + 40000
        while (Date.now() < end && !sleptOnServer) {
          const r = await cmd(`data get entity ${NAME} sleeping_pos`)
          if (/has the following entity data/.test(r)) sleptOnServer = true
          await sleep(500)
        }
      })()
      const s = await run('sleep', { maxMs: 8000 }, 60000)
      await poll
      out.sleep = { ok: s.ok && sleptOnServer, result: s.result ?? s.error, bedBack: ((await serverInv()).white_bed ?? 0) > 0 }
      // 2) no bed: shelter for 40 s of night
      await cmd(`clear ${NAME} minecraft:white_bed`)
      const sh = await run('shelter', { waitMs: 40000, leave: false }, 90000)
      const hp1 = await hp(NAME)
      out.shelter = { ok: sh.ok && /"sealed":true/.test(sh.result ?? ''), result: sh.result ?? sh.error }
      out.healthBefore = hp0
      out.healthAfter = hp1
    } finally {
      await cmd(`time set ${t0}`)
    }
    return { pass: out.sleep.ok && out.shelter.ok && out.healthAfter >= out.healthBefore - 2, ...out }
  })
} finally {
  console.log('REPORT ' + JSON.stringify(report))
  bot.kill()
  await cmd(`kick ${NAME} test done`).catch(() => {})
  await closeRcon()
  process.exit(0)
}
