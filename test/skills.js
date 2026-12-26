// Survival skills against the live local server, in the natural world around
// x=-4000 z=-4000. Ground truth (inventory, equipment, blocks) comes from the
// server over RCON. Prints a JSON REPORT line at the end.
//
//   node test/skills.js                 all scenarios
//   ONLY=progress node test/skills.js   scenarios whose name starts with ONLY
//   SPOTS="-4400,-4400;-3504,-4464,night"  fresh spots for the progression
//                                       runs; ",night" starts it at time 13500
//   NAME=SkillBot2 CONTROL=3181         a second bot next to the first

import { cmd, closeRcon, startBot, sleep, health as hp } from './lib.js'

const NAME = process.env.NAME ?? 'SkillBot'
const CONTROL = Number(process.env.CONTROL ?? 3081)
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
const PROGRESS_SPOTS = (process.env.SPOTS ?? '-4400,-4400;-3504,-4464').split(';').map((s) => s.split(','))

// ---------- server truth ----------

// With several RCON clients at once the server now and then hands one of them
// the reply meant for another: ask again until the reply is about us.
async function ask(c, re) {
  for (let i = 0; i < 8; i++) {
    const r = await cmd(c)
    if (re.test(r)) return r
    await sleep(60 + 40 * i)
  }
  throw new Error(`no proper reply to: ${c}`)
}
const data = (path) => ask(`data get entity ${NAME} ${path}`, new RegExp(`^${NAME} has the following|^Found no elements`))

async function serverInv() {
  const raw = await data('Inventory')
  const inv = {}
  for (const m of raw.matchAll(/count: (\d+), Slot: -?\d+b, id: "minecraft:(\w+)"/g)) inv[m[2]] = (inv[m[2]] ?? 0) + Number(m[1])
  return inv
}
async function serverEquip() {
  const raw = await data('equipment')
  const eq = {}
  for (const m of raw.matchAll(/(\w+): \{[^{}]*?id: "minecraft:(\w+)"/g)) eq[m[1]] = m[2]
  return eq
}
async function serverPos() {
  const raw = await data('Pos').catch(() => '')
  const m = raw.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/)
  return m ? m.slice(1).map((v) => Math.floor(Number(v))) : null
}
async function gameTime() {
  return Number((await ask('time query gametime', /^The time is/)).match(/(\d+)/)[1])
}
// Deaths of the bot as the server counts them.
const DEATHS = `d_${NAME}`.slice(0, 16)
async function serverDeaths() {
  await cmd(`scoreboard objectives add ${DEATHS} deathCount`)
  const r = await ask(`scoreboard players get ${NAME} ${DEATHS}`, new RegExp(`^${NAME} has |^Can't get value`))
  return Number(r.match(/has (-?\d+)/)?.[1] ?? 0)
}
async function dayTime() {
  return Number((await ask('time query daytime', /^The time is/)).match(/(\d+)/)[1])
}
// The clock is shared with other test bots: note when somebody else moves it
// (a night start is worth less when the night was cut short).
async function watchClock() {
  const base = async () => ((await dayTime()) - (await gameTime()) % 24000 + 48000) % 24000
  let last = await base()
  const t0 = Date.now()
  const jumps = []
  let odd = 0
  const iv = setInterval(async () => {
    try {
      const b = await base()
      const d = Math.abs(b - last)
      if (d < 400 || d > 23600) { last = b; odd = 0; return }
      if (++odd < 2) return // one odd reading is not a jump
      jumps.push({ afterMin: +((Date.now() - t0) / 60000).toFixed(1), now: await dayTime() })
      last = b
      odd = 0
    } catch {}
  }, 5000)
  return { jumps, stop: () => clearInterval(iv) }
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
  await cmd('time set day') // at night it runs from mobs before the test starts
  await cmd(`forceload add ${x} ${z}`)
  await cmd(`tp ${NAME} ${x} 200 ${z}`)
  await sleep(500)
  const r = await cmd(`execute positioned ${x} 0 ${z} positioned over motion_blocking_no_leaves run tp ${NAME} ~ ~ ~`)
  await cmd(`forceload remove ${x} ${z}`)
  await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
  await cmd(`effect give ${NAME} minecraft:saturation 1 20`)
  await cmd(`attribute ${NAME} minecraft:scale base set 1`) // older tests shrank it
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

  // What cannot be replaced, with a bag that is almost full: nothing may go missing.
  await scenario('costly', async () => {
    const rows = []
    for (let i = 0; i < Number(process.env.N ?? 4); i++) {
      await freshSpot(...SPOT.craft)
      await cmd(`clear ${NAME}`)
      for (const c of ['crafting_table', 'netherite_upgrade_smithing_template 1', 'netherrack 9', 'diamond 30', 'stick 10', 'netherite_scrap 16', 'gold_ingot 16', 'cobblestone 1000', 'cooked_beef 320']) await cmd(`give ${NAME} minecraft:${c}`)
      await sleep(800)
      const t0 = Date.now()
      const r = []
      for (const [item, n] of [['netherite_upgrade_smithing_template', 3], ['netherite_ingot', 4], ['diamond_pickaxe', 3]]) r.push((await run('craft', { item, count: n }, 90000)).ok)
      const v = await serverInv()
      const left = { templates: v.netherite_upgrade_smithing_template ?? 0, ingots: v.netherite_ingot ?? 0, pickaxes: v.diamond_pickaxe ?? 0, diamonds: v.diamond ?? 0, sticks: v.stick ?? 0, scrap: v.netherite_scrap ?? 0, gold: v.gold_ingot ?? 0 }
      rows.push({ ok: r.every(Boolean) && JSON.stringify(left) === JSON.stringify({ templates: 4, ingots: 4, pickaxes: 3, diamonds: 0, sticks: 4, scrap: 0, gold: 0 }), s: Math.round((Date.now() - t0) / 100) / 10, ...left })
    }
    return { pass: rows.every((r) => r.ok), rows }
  })

  // Starving, food in the bag, and the hands busy with a burrow: eat first.
  await scenario('starving', async () => {
    const rows = []
    for (let i = 0; i < Number(process.env.N ?? 4); i++) {
      await freshSpot(...SPOT.craft)
      await cmd(`clear ${NAME}`)
      await cmd(`effect give ${NAME} minecraft:hunger 30 255 true`)
      for (let k = 0; k < 60 && (await bot.state()).food > 0; k++) await sleep(250)
      await cmd(`effect clear ${NAME}`)
      await cmd(`damage ${NAME} ${Math.max(0, (await bot.state()).health - 5)} minecraft:generic`)
      await cmd(`give ${NAME} minecraft:wooden_shovel`)
      const deaths = await serverDeaths()
      const y0 = (await bot.state()).position.y
      const t0 = Date.now()
      const job = run('shelter', { force: true }, 40000)
      // the first block of the hole is out
      for (let k = 0; k < 150 && (await bot.state()).position.y > y0 - 0.9; k++) await sleep(50)
      await cmd(`give ${NAME} minecraft:porkchop 6`)
      let ate = null
      while (Date.now() - t0 < 25000 && ate === null) { await sleep(100); if ((await bot.state()).food > 0) ate = Math.round((Date.now() - t0) / 100) / 10 }
      rows.push({ ate, died: await serverDeaths() > deaths, hp: (await bot.state()).health })
      await bot.act('stop').catch(() => {})
      await job.catch(() => {})
    }
    return { pass: rows.every((r) => r.ate !== null && !r.died), rows }
  })

  // Nothing to eat, half a stomach: how far does a walk over open country get on it?
  await scenario('hungry', async () => {
    const rows = []
    for (let i = 0; i < Number(process.env.N ?? 2); i++) {
      await freshSpot(...SPOT.craft)
      await cmd('forceload add 4 18')
      await sleep(3000)
      await cmd(`execute positioned 4 0 18 positioned over motion_blocking_no_leaves run tp ${NAME} ~ ~ ~`)
      await cmd(`clear ${NAME}`)
      await cmd(`give ${NAME} minecraft:stone_sword`)
      await cmd(`effect give ${NAME} minecraft:hunger 30 60 true`)
      for (let k = 0; k < 200 && (await bot.state()).food > 13; k++) await sleep(100)
      await cmd(`effect clear ${NAME}`)
      await sleep(500)
      const from = (await bot.state()).food
      let at = (await bot.state()).position
      let far = 0
      const job = run('find_place', { kind: 'stronghold', minutes: 3 }, 120000)
      for (let k = 0; k < 90; k++) { await sleep(1000); const p = (await bot.state()).position; far += Math.hypot(p.x - at.x, p.z - at.z); at = p }
      await bot.act('stop').catch(() => {})
      await job.catch(() => {})
      rows.push({ from, to: (await bot.state()).food, blocks: Math.round(far) })
      await cmd('forceload remove 4 18')
    }
    return { pass: rows.every((r) => r.from - r.to <= 3 && r.blocks > 150), rows }
  })

  // String and planks become a bed by day, and the bed ends the night at work.
  await scenario('nights', async () => {
    await freshSpot(...SPOT.craft)
    // Natural ground: the test platform hangs in the sky.
    await cmd('gamerule advance_time true') // without it nobody sleeps through a night
    await cmd('forceload add 4 18')
    await sleep(3000)
    await cmd(`execute positioned 4 0 18 positioned over motion_blocking_no_leaves run tp ${NAME} ~ ~ ~`)
    await cmd(`clear ${NAME}`)
    for (const it of ['string 12', 'oak_planks 24', 'stone_sword', 'bread 16', 'dirt 32']) await cmd(`give ${NAME} minecraft:${it}`)
    await cmd('time set 1000')
    await sleep(800)
    const out = {}
    const job = run('gather_wood', { count: 40 }, 150000)
    const bag = async (k) => (await serverInv())[k] ?? 0
    for (let i = 0; i < 30 && !out.made; i++) { await sleep(1000); out.made = await bag('white_bed') > 0 }
    await cmd('time set 13000')
    const t0 = Date.now()
    const time = async () => Number((await cmd('time query daytime')).match(/(\d+)/)[1])
    while (Date.now() - t0 < 60000 && out.slept === undefined) { await sleep(500); if (await time() < 12000) out.slept = Math.round((Date.now() - t0) / 1000) }
    await sleep(4000)
    out.bedBack = await bag('white_bed') > 0
    await bot.act('stop').catch(() => {})
    out.job = (await job.catch((e) => ({ error: e.message })))?.error ?? 'ok'
    await cmd('time set 1000')
    await cmd('gamerule advance_time false')
    await cmd('forceload remove 4 18')
    return { pass: !!(out.made && out.slept !== undefined && out.bedBack), ...out }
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
      const [x, z] = PROGRESS_SPOTS[i].map(Number)
      const night = PROGRESS_SPOTS[i][2] === 'night'
      const at = await freshSpot(x, z)
      const empty = Object.keys(await serverInv()).length === 0
      const wetStart = /passed/i.test(await cmd(`execute as ${NAME} at @s if block ~ ~ ~ minecraft:water`))
      const d0 = await serverDeaths()
      const day0 = await dayTime()
      const g0 = await gameTime()
      const w0 = Date.now()
      if (night) await cmd('time set 13500')
      const startTime = await dayTime()
      const clock = await watchClock()
      let r
      try {
        r = await run('progress', { goal: 'iron_gear' }, 40 * 60000)
      } finally {
        clock.stop()
        // put the clock back to where it would be without us
        if (night && !clock.jumps.length) await cmd(`time set ${(day0 + (await gameTime()) - g0) % 24000}`)
      }
      const inv = await serverInv()
      const eq = await serverEquip()
      const need = ['iron_pickaxe', 'iron_sword', 'iron_axe', 'iron_shovel', 'bucket', 'shield']
      const armor = ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots']
      const holds = (n) => (inv[n] ?? 0) > 0 || Object.values(eq).includes(n)
      const missing = [...need, ...armor].filter((n) => !holds(n))
      const deaths = Math.max(r.deaths ?? 0, (await serverDeaths()) - d0)
      return {
        ...r, pass: missing.length === 0 && deaths === 0, deaths, startedEmpty: empty, spot: [x, z], startTime, wetStart, clockJumps: clock.jumps,
        start: at.pos, end: await serverPos(),
        wallMin: +((Date.now() - w0) / 60000).toFixed(1), gameMin: +(((await gameTime()) - g0) / 1200).toFixed(1),
        missing, equipment: eq, inventory: inv,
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
    const raw = await data('Inventory')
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
  // A pool in solid ice whose bank stands two blocks above the water, so it has
  // to be dug away while swimming. This once held the bot for half an hour.
  await scenario('icy_bank', async () => {
    const [x, y, z] = (await freshSpot(...SPOT.shelter)).pos.map(Math.floor)
    const t = y + 20
    await cmd(`fill ${x - 8} ${t - 7} ${z - 8} ${x + 8} ${t + 2} ${z + 8} minecraft:packed_ice`)
    await cmd(`fill ${x - 8} ${t + 3} ${z - 8} ${x + 8} ${t + 6} ${z + 8} minecraft:air`)
    await cmd(`fill ${x - 3} ${t - 5} ${z - 3} ${x + 3} ${t + 2} ${z + 3} minecraft:air`)
    await cmd(`fill ${x - 3} ${t - 5} ${z - 3} ${x + 3} ${t} ${z + 3} minecraft:water`)
    await cmd(`tp ${NAME} ${x + 0.5} ${t} ${z + 0.5}`)
    await sleep(1500)
    const t0 = Date.now()
    await bot.act('shelter', { force: true, waitMs: 1000 }) // its first step is leaving the water
    let out = null
    while (out === null && Date.now() - t0 < 120000) {
      const p = (await serverPos()) ?? [x, t, z]
      if (p[1] >= t + 2.9 || Math.max(Math.abs(p[0] - x - 0.5), Math.abs(p[2] - z - 0.5)) > 3.6) out = (Date.now() - t0) / 1000
      else await sleep(500)
    }
    await bot.act('stop', {})
    await cmd(`fill ${x - 8} ${t - 7} ${z - 8} ${x + 8} ${t + 6} ${z + 8} minecraft:air`)
    const notes = (await drainEvents()).filter((e) => e.kind === 'survival').map((e) => e.text).slice(-8)
    return { pass: out !== null && out < 90, outAfter: out, notes }
  })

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
      // or: one player asleep ends the night, nothing else does
      if (Number((await cmd('time query daytime')).match(/(\d+)/)[1]) < 1000) sleptOnServer = true
      out.sleep = { ok: s.ok && sleptOnServer, result: s.result ?? s.error, bedBack: ((await serverInv()).white_bed ?? 0) > 0 }
      // 2) no bed: shelter for 40 s of night
      await cmd('time set 13500') // sleeping alone on the server ends the night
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

  // Wood is needed while it is night and we are down in a mine: wait there.
  await scenario('wood_night', async () => {
    const [x, y, z] = (await freshSpot(...SPOT.craft)).pos.map(Math.floor)
    for (const g of ['iron_sword', 'iron_pickaxe', 'shield', 'cobblestone 32', 'bread 8']) await cmd(`give ${NAME} minecraft:${g}`)
    await cmd(`fill ${x - 2} ${y - 22} ${z - 2} ${x + 2} ${y - 19} ${z + 2} minecraft:air`)
    await cmd(`fill ${x - 2} ${y - 23} ${z - 2} ${x + 2} ${y - 23} ${z + 2} minecraft:stone`)
    await cmd(`tp ${NAME} ${x + 0.5} ${y - 22} ${z + 0.5}`)
    await cmd('time set 22000') // 73 s before the morning
    await sleep(1500)
    const hp0 = await hp(NAME)
    let upAt = null
    const t0 = Date.now()
    const poll = setInterval(async () => {
      const p = await serverPos().catch(() => null)
      if (p && upAt === null && p[1] > y - 12) upAt = (Date.now() - t0) / 1000
    }, 1000)
    const r = await run('gather_wood', { count: 3 }, 400000)
    clearInterval(poll)
    await sleep(1500)
    return { pass: r.ok && upAt > 60 && await hp(NAME) >= hp0 - 2, upAfter: upAt, result: r.result ?? r.error }
  })
} finally {
  console.log('REPORT ' + JSON.stringify(report))
  bot.kill()
  await cmd(`scoreboard objectives remove ${DEATHS}`).catch(() => {})
  await cmd(`kick ${NAME} test done`).catch(() => {})
  await closeRcon()
  process.exit(0)
}
