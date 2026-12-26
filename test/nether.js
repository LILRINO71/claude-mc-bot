// The way from iron tools to netherite armour, one stage at a time, against
// the local test server. Ground truth comes from the server over RCON.
//
//   MC_PORT=25573 ONLY=tunnel node test/nether.js
//   NAME, CONTROL: a second bot next to the first; SPOT=x,z: another place

import { cmd, closeRcon, startBot, sleep, health } from './lib.js'

const NAME = process.env.NAME ?? 'NetherBot'
const CONTROL = Number(process.env.CONTROL ?? 3281)
const [X, Z] = (process.env.SPOT ?? '-4224,-3204').split(',').map(Number)
const only = process.env.ONLY?.split(',') ?? null
const report = {}

const num = (s, re) => Number(s.match(re)?.[1] ?? NaN)
const DEATHS = `d_${NAME}`.slice(0, 16)
const deaths = async () => { await cmd(`scoreboard objectives add ${DEATHS} deathCount`); return num(await cmd(`scoreboard players get ${NAME} ${DEATHS}`), /has (-?\d+)/) || 0 }
const pos = async () => (await cmd(`data get entity ${NAME} Pos`)).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/)?.slice(1).map((v) => Math.floor(Number(v))) ?? null
const items = async () => {
  const inv = {}
  for (const m of (await cmd(`data get entity ${NAME} Inventory`)).matchAll(/count: (\d+), Slot: -?\d+b, id: "minecraft:(\w+)"/g)) inv[m[2]] = (inv[m[2]] ?? 0) + Number(m[1])
  return inv
}
const worn = async () => Object.fromEntries([...(await cmd(`data get entity ${NAME} equipment`)).matchAll(/(\w+): \{(?:components: \{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}, )?[^{}]*?id: "minecraft:(\w+)"/g)].map((m) => [m[1], m[2]]))
const give = async (list) => { for (const i of list) await cmd(`give ${NAME} minecraft:${i}`); await sleep(800) }

async function fresh(x = X, z = Z) {
  for (const c of [`gamemode spectator ${NAME}`, `execute in overworld run tp ${NAME} ${x} 200 ${z}`, `clear ${NAME}`, `effect clear ${NAME}`, 'time set day']) await cmd(c)
  await cmd(`execute in overworld run forceload add ${x} ${z}`)
  await sleep(3000)
  await cmd(`execute in overworld positioned ${x} 0 ${z} positioned over motion_blocking_no_leaves run tp ${NAME} ~ ~ ~`)
  await cmd(`execute in overworld run forceload remove ${x} ${z}`)
  await sleep(1500)
  await cmd(`gamemode survival ${NAME}`)
  await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
  await cmd(`effect give ${NAME} minecraft:saturation 1 20`)
  await sleep(2500)
}

const bot = startBot({ name: NAME, control: CONTROL })
let seq = 0
async function events() {
  const ev = await bot.api(`/events?since=${seq}`)
  if (ev.length) seq = ev[ev.length - 1].seq
  return ev
}
async function run(action, args = {}, ms = 600000) {
  await events()
  const r = await bot.act(action, args)
  if (!r.ok) return { ok: false, error: r.error }
  const name = String(r.result).replace(/^started /, '')
  const end = Date.now() + ms
  while (Date.now() < end) {
    await sleep(500)
    for (const e of await events()) {
      if (e.kind !== 'task') continue
      if (e.text.startsWith(`done: ${name}`)) return { ok: true, result: e.text.slice(`done: ${name}`.length).trim().replace(/^\((.*)\)$/s, '$1') }
      if (e.text.startsWith(`failed: ${name}`)) return { ok: false, error: e.text }
    }
  }
  await bot.act('stop', {})
  return { ok: false, error: `timeout after ${ms} ms` }
}

async function scenario(name, fn) {
  if (only && !only.some((o) => name.startsWith(o))) return
  const d0 = await deaths()
  const t0 = Date.now()
  let r
  try { r = await fn() } catch (err) { r = { pass: false, error: err.message } }
  r = { pass: false, ...r, deaths: (await deaths()) - d0, hp: await health(NAME), seconds: Math.round((Date.now() - t0) / 1000) }
  if (r.deaths) r.pass = false
  report[name] = r
  console.log(name, JSON.stringify(r))
}

try {
  if ((await cmd('list')).includes(NAME)) { await cmd(`kick ${NAME}`); await sleep(2000) }
  await bot.waitConnected(60000)
  await sleep(1500)

  // From the surface to diamond level, then 60 blocks sideways.
  await scenario('tunnel', async () => {
    await fresh()
    await give(['iron_pickaxe', 'iron_shovel', 'cobblestone 16'])
    const a = await pos()
    const down = await run('tunnel', { y: -54 }, 300000)
    const b = await pos()
    const side = await run('tunnel', { x: b[0] + 60, y: -54, z: b[2] }, 300000)
    const c = await pos()
    return { pass: down.ok && side.ok && b[1] <= -54 && Math.abs(c[0] - b[0] - 60) <= 1, from: a, deep: b, end: c, down, side }
  })

  // Diamonds from the surface with iron tools.
  await scenario('diamonds', async () => {
    await fresh()
    await give(['iron_pickaxe 2', 'iron_shovel', 'iron_sword', 'iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots', 'shield', 'cobblestone 32', 'oak_log 8', 'crafting_table', 'cooked_beef 16'])
    const n = Number(process.env.N ?? 10)
    const t0 = Date.now()
    const r = await run('mine', { block: 'diamond', count: n }, 900000)
    const inv = await items()
    return { pass: inv.diamond >= n, diamonds: inv.diamond, minutes: +((Date.now() - t0) / 60000).toFixed(1), at: await pos(), ...r }
  })

  // Smithing, with everything given.
  await scenario('smith', async () => {
    await fresh()
    await give(['diamond_helmet', 'diamond_boots', 'netherite_ingot 2', 'netherite_upgrade_smithing_template 2', 'smithing_table', 'iron_pickaxe', 'cobblestone 8'])
    const a = await run('smith', { item: 'diamond_helmet' }, 60000)
    const b = await run('smith', { item: 'diamond_boots' }, 60000)
    const w = await worn()
    return { pass: w.head === 'netherite_helmet' && w.feet === 'netherite_boots', worn: w, a, b, items: await items() }
  })

  // A portal in the rock, with the obsidian given.
  await scenario('portal', async () => {
    await fresh()
    await give(['diamond_pickaxe', 'obsidian 10', 'flint_and_steel', 'cobblestone 32', 'cooked_beef 8'])
    await run('tunnel', { y: 45 }, 90000)
    const r = await run('nether_portal', {}, 120000)
    return { pass: r.ok && /nether/.test(await cmd(`data get entity ${NAME} Dimension`)), ...r }
  })

  // Obsidian out of a lava pool that we make: 5x4 lava in a closed room.
  await scenario('obsidian', async () => {
    await fresh()
    await give(['diamond_pickaxe', 'water_bucket', 'cobblestone 32', 'cooked_beef 8'])
    const y = 30
    for (const c of [`fill ${X - 6} ${y - 4} ${Z - 6} ${X + 9} ${y + 7} ${Z + 6} stone`, `fill ${X - 3} ${y} ${Z - 3} ${X + 6} ${y + 3} ${Z + 3} air`, `fill ${X + 1} ${y - 2} ${Z - 2} ${X + 5} ${y - 1} ${Z + 1} lava`, `tp ${NAME} ${X - 2} ${y} ${Z}`]) await cmd(`execute in overworld run ${c}`)
    await sleep(1500)
    const n = Number(process.env.N ?? 10)
    const r = await run('get_obsidian', { count: n }, 240000)
    const inv = await items()
    return { pass: inv.obsidian >= n && inv.water_bucket === 1, obsidian: inv.obsidian, bucket: inv.water_bucket ?? 0, ...r }
  })

  // A pool so wide that the water leaves open lava at its far end, with one
  // layer of lava on firm ground.
  await scenario('wide_pool', async () => {
    await fresh()
    await give(['diamond_pickaxe', 'water_bucket', 'cobblestone 32', 'cooked_beef 8'])
    const y = 30
    for (const c of [`fill ${X - 6} ${y - 4} ${Z - 6} ${X + 20} ${y + 7} ${Z + 6} stone`, `fill ${X - 3} ${y} ${Z - 3} ${X + 17} ${y + 3} ${Z + 3} air`, `fill ${X + 1} ${y - 1} ${Z - 2} ${X + 15} ${y - 1} ${Z + 1} lava`, `tp ${NAME} ${X - 2} ${y} ${Z}`]) await cmd(`execute in overworld run ${c}`)
    await sleep(1500)
    const r = await run('get_obsidian', { count: 10 }, 300000)
    const inv = await items()
    return { pass: inv.obsidian >= 10 && inv.water_bucket === 1, obsidian: inv.obsidian, bucket: inv.water_bucket ?? 0, ...r }
  })

  // Pushed into the open lava while digging obsidian: the escape must win from
  // the task that wants to stay where it digs.
  await scenario('pushed_in', async () => {
    await fresh()
    await give(['diamond_pickaxe', 'water_bucket', 'cobblestone 32', 'cooked_beef 8'])
    const y = 30
    for (const c of [`fill ${X - 6} ${y - 4} ${Z - 6} ${X + 20} ${y + 7} ${Z + 6} stone`, `fill ${X - 3} ${y} ${Z - 3} ${X + 17} ${y + 3} ${Z + 3} air`, `fill ${X + 1} ${y - 1} ${Z - 2} ${X + 15} ${y - 1} ${Z + 1} lava`, `tp ${NAME} ${X - 2} ${y} ${Z}`]) await cmd(`execute in overworld run ${c}`)
    await sleep(1500)
    for (const [slot, k] of [['head', 'helmet'], ['chest', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:diamond_${k}`)
    await bot.act('get_obsidian', { count: 10 })
    const rows = []
    for (let i = 0; i < 4; i++) {
      for (let k = 0; k < 60 && ((await items()).obsidian ?? 0) <= i; k++) await sleep(500)
      // the far end, where the water does not reach
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
      await sleep(300)
      await cmd(`execute in overworld run tp ${NAME} ${X + 11.5 + i} ${y - 1} ${Z - 0.5}`)
      const t0 = Date.now()
      let out = null
      while (Date.now() - t0 < 14000 && out === null) { await sleep(150); if ((await pos())?.[1] >= y) out = Date.now() - t0 }
      rows.push({ out, hp: (await bot.state()).health })
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
    }
    await bot.act('stop')
    return { pass: rows.every((r) => r.out !== null && r.out < 4000 && r.hp > 0), rows }
  })

  // A closed pocket: three deep lava, one block of air above it, rock around.
  // Without a water bucket the only way out is through the wall.
  await scenario('lava_pocket', async () => {
    const rows = []
    for (const water of [false, false, false, true, true]) {
      await fresh()
      await give(['diamond_pickaxe', 'cobbled_deepslate 32', 'cooked_beef 8', ...(water ? ['water_bucket'] : [])])
      for (const [slot, k] of [['head', 'helmet'], ['chest', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:diamond_${k}`)
      const y = -40
      for (const c of [`fill ${X - 6} ${y - 5} ${Z - 6} ${X + 8} ${y + 7} ${Z + 6} deepslate`, `fill ${X - 1} ${y - 3} ${Z} ${X + 3} ${y - 1} ${Z + 1} lava`, `fill ${X} ${y} ${Z} ${X + 1} ${y} ${Z} air`, `tp ${NAME} ${X + 0.5} ${y - 1} ${Z + 0.5}`]) await cmd(`execute in overworld run ${c}`)
      const t0 = Date.now()
      let out = null
      while (Date.now() - t0 < 15000 && out === null) { await sleep(150); const s = await bot.state(); if (!s.health) break; if ((await pos())?.[1] >= y - 0.05) out = Date.now() - t0 }
      let low = 20
      for (let k = 0; k < 40; k++) { await sleep(400); low = Math.min(low, (await bot.state()).health) }
      rows.push({ water, out, low, y: (await pos())?.[1] })
    }
    return { pass: rows.every((r) => r.out !== null && r.low > 4), rows }
  })

  // On firm ground, a finger's breadth over the edge of the lava beside us: the
  // server burns us, and our own physics sees nothing.
  await scenario('lava_edge', async () => {
    const rows = []
    for (const [dx, src] of [[0.75, 1], [0.75, 4], [0.78, 4], [0.72, 4]]) {
      await fresh()
      await give(['diamond_pickaxe', 'cobblestone 32', 'cooked_beef 8'])
      for (const [slot, k] of [['head', 'helmet'], ['chest', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:diamond_${k}`)
      const y = -40
      // A trench with lava in it; the bot stands before its open end.
      for (const c of [`fill ${X - 6} ${y - 5} ${Z - 6} ${X + 8} ${y + 7} ${Z + 6} deepslate`, `fill ${X - 4} ${y} ${Z - 2} ${X} ${y + 3} ${Z + 2} air`, `fill ${X + 1} ${y} ${Z} ${X + src} ${y + 1} ${Z} air`, `tp ${NAME} ${X + dx} ${y} ${Z + 0.5}`, `setblock ${X + src} ${y} ${Z} lava`]) await cmd(`execute in overworld run ${c}`)
      let low = 20
      let touched = 0 // counts from the start: the lava takes four seconds to come
      for (let k = 0; k < 60; k++) {
        await sleep(200)
        low = Math.min(low, (await bot.state()).health)
        const x = Number((await cmd(`data get entity ${NAME} Pos[0]`)).match(/(-?[\d.]+)d/)?.[1])
        if (x + 0.299 > X + 1) touched++
      }
      rows.push({ dx, src, low, touching: touched / 5 })
    }
    return { pass: rows.every((r) => r.low > 10 && r.touching < 6), rows }
  })

  // Out on a lava lake: a cliff six blocks away, a flat shore fourteen.
  await scenario('lava_cliff', async () => {
    const rows = []
    for (let i = 0; i < 4; i++) {
      await fresh()
      await give(['diamond_pickaxe', 'cobblestone 32', 'cooked_beef 8'])
      for (const [slot, k] of [['head', 'helmet'], ['chest', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:diamond_${k}`)
      const y = -40
      for (const c of [`fill ${X - 9} ${y - 6} ${Z - 16} ${X + 22} ${y + 8} ${Z + 16} netherrack`, `fill ${X - 6} ${y - 5} ${Z - 14} ${X + 13} ${y - 1} ${Z + 14} lava`, `fill ${X - 6} ${y} ${Z - 14} ${X + 20} ${y + 6} ${Z + 14} air`, `tp ${NAME} ${X + 0.5} ${y - 1} ${Z + 0.5} ${i * 90} 0`]) await cmd(`execute in overworld run ${c}`)
      const t0 = Date.now()
      let out = null
      while (Date.now() - t0 < 30000 && out === null) { await sleep(150); const s = await bot.state(); if (!s.health) break; if ((await pos())?.[1] >= y - 0.05) out = Date.now() - t0 }
      await sleep(3000)
      rows.push({ out, hp: (await bot.state()).health, at: await pos() })
    }
    return { pass: rows.every((r) => r.out !== null && r.hp > 0), rows }
  })

  // A lava lake under gravel, copied from a world where the bot fell in and
  // died. Rows go south, columns east, levels from the bottom up.
  const LAKE = [
    '############### ############### #LLLLLLLLLL#### LLLLLLgOLL##### LLLLLLO#O###### #LLLLL######### ############### ###############',
    '##########LLL## ##########LL### #########LLL### ########LLLL### ###LLLLLLLL#### LLLLLLLLLLL#### LLLLLLLLLL##### ##LLLLLL#######',
    '##########LLLL# ##########LLL## #########LLLL## #########LLLL## ########LLLL### ######LLLLLL### ##LLLLLLLLL#### ##LLLLLLLgg#### ####ggggggg#### ######gggg#####',
    '##########LLLL# #########LLLL## #########LLLL## #########LLLL## ########LLLL### #######LLLLL### ##ggggLLLLL#### ##gggggLggg#### ##ggggggggg#### ###ggggggg#####',
    '##..######LLL## #########LLLL## #########LLLLLL #########LLLLLL ########LLL#LLL ##gggg..L###### #gggggg.gg##### #ggggggggg##### ##.gggggg###### ##.############',
    '.#######..##... ##.#######..... ##.####.####### ##.####.####### ##.####.####### ##.ggg##....### #g......######t ##.gggggg####tt ##.ggg#######tt ##.#########ttt',
  ].map((l) => l.split(' '))
  await scenario('gravel_lake', async () => {
    const rows = []
    const kinds = { '#': 'deepslate', t: 'tuff', L: 'lava', g: 'gravel', '.': 'air', O: 'obsidian' }
    const y = -59
    for (const water of [false, true, false, true]) {
      await fresh()
      await cmd('tick freeze')
      const at = (c) => cmd(`execute in overworld run ${c}`)
      await at(`fill ${X - 10} ${y - 2} ${Z - 9} ${X + 9} ${y + 10} ${Z + 9} deepslate`)
      for (const [h, level] of LAKE.entries()) {
        for (const [r, line] of level.entries()) {
          for (const m of line.matchAll(/([^#])\1*/g)) await at(`fill ${X - 7 + m.index} ${y + h} ${Z - 5 + r} ${X - 8 + m.index + m[0].length} ${y + h} ${Z - 5 + r} ${kinds[m[1]]}`)
        }
      }
      await give(['diamond_pickaxe', 'cobbled_deepslate 32', 'cooked_beef 8', ...(water ? ['water_bucket'] : [])])
      for (const [slot, k] of [['head', 'helmet'], ['chest', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:diamond_${k}`)
      await at(`tp ${NAME} ${X + 0.5} ${y + 3} ${Z + 1.5}`)
      await cmd('tick unfreeze')
      let low = 20
      for (let k = 0; k < 75; k++) { await sleep(400); low = Math.min(low, (await bot.state()).health) }
      rows.push({ water, low, up: Math.round((await pos())?.[1] - y) })
    }
    return { pass: rows.every((r) => r.low > 4), rows }
  })

  // In the Nether, dropped into solid rock at (NX, NZ).
  const NETHER_KIT = ['diamond_pickaxe', 'stone_pickaxe', 'diamond_sword', 'shield', 'diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'golden_boots', 'cooked_beef 24', 'cobblestone 64', 'crafting_table']
  const [NX, NZ] = (process.env.NSPOT ?? '-531,-404').split(',').map(Number)
  async function inNether(x, z, y = 14) {
    await cmd(`gamemode spectator ${NAME}`)
    await cmd(`clear ${NAME}`)
    await cmd(`execute in the_nether run tp ${NAME} ${x} ${y} ${z}`)
    await sleep(4000)
    // What a run before us left behind: only now, with us there, is it loaded.
    await cmd('execute in the_nether run kill @e[type=piglin_brute]')
    for (const c of [`fill ${x - 1} ${y - 1} ${z - 1} ${x + 1} ${y + 3} ${z + 1} netherrack`, `fill ${x} ${y} ${z} ${x} ${y + 1} ${z} air`, `tp ${NAME} ${x + 0.5} ${y} ${z + 0.5}`]) await cmd(`execute in the_nether run ${c}`)
    await cmd(`gamemode survival ${NAME}`)
    await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
    await cmd(`effect give ${NAME} minecraft:saturation 1 20`)
    await give(NETHER_KIT)
    await sleep(1500) // the armour goes on by itself
  }

  // Piglin brutes come at us, in our tunnel and out in the open.
  await scenario('brutes', async () => {
    const rows = []
    for (const [place, n] of [['tunnel', 1], ['tunnel', 2], ['tunnel', 2], ['room', 1], ['room', 2], ['room', 3]]) {
      await inNether(NX, NZ)
      const at = (c) => cmd(`execute in the_nether run ${c}`)
      await at(`fill ${NX - 14} 12 ${NZ - 7} ${NX + 14} 20 ${NZ + 7} netherrack`)
      await at(place === 'room' ? `fill ${NX - 1} 14 ${NZ - 4} ${NX + 11} 17 ${NZ + 4} air` : `fill ${NX} 14 ${NZ} ${NX + 11} 15 ${NZ} air`)
      await at(`tp ${NAME} ${NX + 0.5} 14 ${NZ + 0.5}`)
      await sleep(1500)
      await bot.act('walls', { on: true })
      for (let i = 0; i < n; i++) await at(`summon piglin_brute ${NX + 10.5 - i} 14 ${NZ + 0.5} {IsImmuneToZombification:1b,equipment:{mainhand:{id:"minecraft:golden_axe",count:1}}}`)
      let low = 20
      for (let k = 0; k < 100; k++) { await sleep(300); low = Math.min(low, (await bot.state()).health) }
      const alive = (await cmd('execute in the_nether run kill @e[type=piglin_brute]')).slice(0, 40)
      await bot.act('walls', { on: false })
      rows.push({ place, n, alive, low, end: (await bot.state()).health })
    }
    return { pass: rows.every((r) => r.low > 6), rows }
  })

  // Drowned round us in deep water, where no block of a wall has anything to hold
  // on to. `froze`: the longest time without an answer, in ms.
  await scenario('drowned', async () => {
    await fresh()
    const rows = []
    for (let i = 0; i < Number(process.env.N ?? 4); i++) {
      for (const c of [`fill ${X - 9} 190 ${Z - 9} ${X + 9} 200 ${Z + 9} stone`, `fill ${X - 8} 191 ${Z - 8} ${X + 8} 200 ${Z + 8} water`, `clear ${NAME}`]) await cmd(c)
      await give(['diamond_sword', 'shield', 'cobblestone 64', 'cooked_beef 16', 'diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'diamond_boots'])
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
      await cmd(`tp ${NAME} ${X + 0.5} 200 ${Z + 0.5}`)
      await sleep(1500)
      await bot.act('walls', { on: true })
      for (const [x, z] of [[4, 0], [-3, 3], [0, -4]]) await cmd(`summon drowned ${X + x} 199 ${Z + z} {PersistenceRequired:1b}`)
      let low = 20
      let froze = 0
      const t0 = Date.now()
      for (let left = 3; left && Date.now() - t0 < 45000;) {
        await sleep(250)
        const t = Date.now()
        low = Math.min(low, (await bot.state()).health)
        froze = Math.max(froze, Date.now() - t)
        left = num(await cmd(`execute positioned ${X} 195 ${Z} if entity @e[type=drowned,distance=..20]`), /ount: (\d+)/) || 0
      }
      rows.push({ low, froze, s: Math.round((Date.now() - t0) / 1000) })
      await bot.act('walls', { on: false })
      await cmd('kill @e[type=drowned]')
    }
    await cmd(`fill ${X - 9} 190 ${Z - 9} ${X + 9} 201 ${Z + 9} air`)
    return { pass: rows.every((r) => r.low > 6 && r.froze < 1500), rows }
  })

  // In deep water beside a cliff, with two that throw tridents.
  await scenario('trident', async () => {
    await fresh()
    const rows = []
    for (let i = 0; i < Number(process.env.N ?? 5); i++) {
      for (const c of [`fill ${X - 14} 190 ${Z - 14} ${X + 14} 197 ${Z + 14} stone`, `fill ${X - 14} 198 ${Z - 14} ${X + 14} 205 ${Z + 14} stone`, `fill ${X - 13} 191 ${Z - 13} ${X + 13} 200 ${Z + 13} water`, `fill ${X - 13} 201 ${Z - 13} ${X + 13} 205 ${Z + 13} air`, `clear ${NAME}`]) await cmd(c)
      await give(['diamond_sword', 'shield', 'cooked_beef 16', 'cobblestone 64', 'diamond_pickaxe'])
      for (const [slot, k] of [['head', 'helmet'], ['chest', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:diamond_${k}`)
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
      await cmd(`tp ${NAME} ${X - 12.5} 200 ${Z + 0.5}`)
      await sleep(1000)
      for (const [x, z] of [[-3, 0], [-4, 5]].slice(0, Number(process.env.THROWERS ?? 1))) await cmd(`summon drowned ${X + x} 197 ${Z + z} {PersistenceRequired:1b,equipment:{mainhand:{id:"minecraft:trident",count:1}}}`)
      await bot.act('walls', { on: true })
      let low = 20
      const t0 = Date.now()
      for (let left = 1; left && Date.now() - t0 < 40000;) {
        await sleep(200)
        low = Math.min(low, (await bot.state()).health)
        left = num(await cmd(`execute positioned ${X} 195 ${Z} if entity @e[type=drowned,distance=..40]`), /ount: (\d+)/) || 0
      }
      rows.push({ low: Math.round(low * 10) / 10, s: Math.round((Date.now() - t0) / 1000) })
      await bot.act('walls', { on: false })
      await cmd('kill @e[type=!player]')
    }
    await cmd(`fill ${X - 14} 190 ${Z - 14} ${X + 14} 197 ${Z + 14} air`)
    await cmd(`fill ${X - 14} 198 ${Z - 14} ${X + 14} 205 ${Z + 14} air`)
    return { pass: rows.every((r) => r.low > 4), rows }
  })

  // Zombies among trees, with the wall left on after the Nether: a fight, not
  // eight seconds of laying blocks.
  await scenario('forest', async () => {
    await fresh()
    const rows = []
    for (let i = 0; i < Number(process.env.N ?? 5); i++) {
      for (const c of [`fill ${X - 9} 198 ${Z - 9} ${X + 9} 199 ${Z + 9} oak_leaves[persistent=true]`, `fill ${X - 9} 200 ${Z - 9} ${X + 9} 206 ${Z + 9} air`, `clear ${NAME}`]) await cmd(c)
      await give(['diamond_sword', 'shield', 'cobblestone 64', 'cooked_beef 16'])
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
      for (const [slot, k] of [['head', 'helmet'], ['chest', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:diamond_${k}`)
      await cmd(`tp ${NAME} ${X + 0.5} 200 ${Z + 0.5}`)
      await sleep(1500)
      await bot.act('walls', { on: true })
      for (const [x, z] of [[2, 0], [-1, 1], [0, -2], [3, 3]]) await cmd(`summon zombie ${X + x} 200 ${Z + z} {PersistenceRequired:1b,equipment:{head:{id:"minecraft:iron_helmet",count:1}}}`)
      let low = 20
      const t0 = Date.now()
      for (let left = 4; left && Date.now() - t0 < 45000;) {
        await sleep(250)
        low = Math.min(low, (await bot.state()).health)
        left = num(await cmd(`execute positioned ${X} 200 ${Z} if entity @e[type=zombie,distance=..20]`), /ount: (\d+)/) || 0
      }
      rows.push({ low, s: Math.round((Date.now() - t0) / 1000) })
      await bot.act('walls', { on: false })
      await cmd('kill @e[type=zombie]')
    }
    await cmd(`fill ${X - 9} 198 ${Z - 9} ${X + 9} 206 ${Z + 9} air`)
    return { pass: rows.every((r) => r.low > 6 && r.s < 40), rows }
  })

  // Zombies that charge with an iron spear: they reach twice as far as a fist.
  await scenario('spear', async () => {
    await fresh()
    const rows = []
    for (const n of [1, 1, 1, 1, 2, 2]) {
      for (const c of [`fill ${X - 16} 199 ${Z - 16} ${X + 16} 199 ${Z + 16} stone`, `fill ${X - 16} 200 ${Z - 16} ${X + 16} 206 ${Z + 16} air`, `clear ${NAME}`]) await cmd(c)
      await give(['diamond_sword', 'shield', 'cobblestone 64', 'cooked_beef 16'])
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
      for (const [slot, k] of [['head', 'helmet'], ['chest', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:diamond_${k}`)
      await cmd(`tp ${NAME} ${X + 0.5} 200 ${Z + 0.5}`)
      await sleep(1500)
      await bot.act('walls', { on: true })
      for (let i = 0; i < n; i++) await cmd(`summon zombie ${X + 10} 200 ${Z + i * 3} {PersistenceRequired:1b,equipment:{mainhand:{id:"minecraft:iron_spear",count:1},head:{id:"minecraft:iron_helmet",count:1}}}`)
      let low = 20
      const t0 = Date.now()
      for (let left = n; left && Date.now() - t0 < 40000;) {
        await sleep(150)
        low = Math.min(low, (await bot.state()).health)
        left = num(await cmd(`execute positioned ${X} 200 ${Z} if entity @e[type=zombie,distance=..24]`), /ount: (\d+)/) || 0
      }
      rows.push({ n, low: Math.round(low * 10) / 10, s: Math.round((Date.now() - t0) / 1000) })
      await bot.act('walls', { on: false })
      await cmd('kill @e[type=zombie]')
    }
    await cmd(`fill ${X - 16} 199 ${Z - 16} ${X + 16} 206 ${Z + 16} air`)
    return { pass: rows.every((r) => r.low > 10 && r.s < 38), rows }
  })

  // The desert riders: a husk with a spear and a parched on one camel, two husks on foot.
  await scenario('riders', async () => {
    await fresh()
    const rows = []
    for (let i = 0; i < Number(process.env.N ?? 6); i++) {
      for (const c of [`fill ${X - 16} 199 ${Z - 16} ${X + 16} 199 ${Z + 16} stone`, `fill ${X - 16} 200 ${Z - 16} ${X + 16} 206 ${Z + 16} air`, `clear ${NAME}`]) await cmd(c)
      await give(['diamond_sword', 'shield', 'cobblestone 64', 'cooked_beef 16'])
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
      const metal = process.env.ARMOUR ?? 'iron'
      for (const [slot, k] of [['head', 'helmet'], ['chest', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:${metal}_${k}`)
      await cmd(`tp ${NAME} ${X + 0.5} 200 ${Z + 0.5}`)
      await sleep(1500)
      await bot.act('walls', { on: true })
      await cmd(`summon camel_husk ${X + 11} 200 ${Z} {PersistenceRequired:1b,Tame:1b,Passengers:[{id:"minecraft:husk",PersistenceRequired:1b,equipment:{mainhand:{id:"minecraft:iron_spear",count:1}}},{id:"minecraft:parched",PersistenceRequired:1b,equipment:{mainhand:{id:"minecraft:bow",count:1}}}]}`)
      for (const z of [-4, 4]) await cmd(`summon husk ${X + 9} 200 ${Z + z} {PersistenceRequired:1b}`)
      let low = 20
      const d0 = await deaths()
      const t0 = Date.now()
      for (let left = 4; left && Date.now() - t0 < 40000 && await deaths() === d0;) {
        await sleep(150)
        low = Math.min(low, (await bot.state()).health)
        left = [...(await cmd(`execute positioned ${X} 200 ${Z} if entity @e[type=husk,distance=..24]`)).matchAll(/ount: (\d+)/g)].length + [...(await cmd(`execute positioned ${X} 200 ${Z} if entity @e[type=parched,distance=..24]`)).matchAll(/ount: (\d+)/g)].length
      }
      rows.push({ low: await deaths() > d0 ? 'died' : Math.round(low * 10) / 10, s: Math.round((Date.now() - t0) / 1000) })
      await bot.act('walls', { on: false })
      await cmd('kill @e[type=!player]')
      await sleep(1500)
    }
    await cmd(`fill ${X - 16} 199 ${Z - 16} ${X + 16} 206 ${Z + 16} air`)
    return { pass: rows.every((r) => r.low > 4 && r.s < 38), rows }
  })

  // An angry enderman and a bot that is hurt: he stands in every gap of the wall.
  await scenario('enderman', async () => {
    await fresh()
    const rows = []
    for (let i = 0; i < Number(process.env.N ?? 6); i++) {
      for (const c of [`fill ${X - 16} 199 ${Z - 16} ${X + 16} 199 ${Z + 16} stone`, `fill ${X - 16} 200 ${Z - 16} ${X + 16} 206 ${Z + 16} air`, `clear ${NAME}`]) await cmd(c)
      await give(['diamond_sword', 'shield', 'cobblestone 64', 'cooked_beef 16'])
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
      for (const [slot, k] of [['head', 'helmet'], ['chest', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:diamond_${k}`)
      await cmd(`tp ${NAME} ${X + 0.5} 200 ${Z + 0.5}`)
      await sleep(1500)
      await bot.act('walls', { on: true })
      const hp = Number(process.env.HP ?? 10)
      await cmd(`damage ${NAME} ${20 - hp} minecraft:generic_kill`)
      const uuid = (await cmd(`data get entity ${NAME} UUID`)).match(/\[I;[^\]]*\]/)[0]
      await cmd(`summon enderman ${X + 2} 200 ${Z} {PersistenceRequired:1b,angry_at:${uuid},anger_end_time:99999999999L}`)
      let low = 20
      const d0 = await deaths()
      const t0 = Date.now()
      let gone = false
      while (!gone && Date.now() - t0 < 30000 && await deaths() === d0) {
        await sleep(150)
        low = Math.min(low, (await bot.state()).health)
        gone = !/passed/.test(await cmd('execute if entity @e[type=enderman]'))
      }
      rows.push({ low: await deaths() > d0 ? 'died' : Math.round(low * 10) / 10, s: Math.round((Date.now() - t0) / 1000), gone })
      await bot.act('walls', { on: false })
      await cmd('kill @e[type=!player]')
      await sleep(1500)
    }
    await cmd(`fill ${X - 16} 199 ${Z - 16} ${X + 16} 206 ${Z + 16} air`)
    return { pass: rows.every((r) => r.low !== 'died'), rows }
  })

  // Two archers shoot while creepers come: the wall must not hold us still for them.
  await scenario('creeper_archer', async () => {
    await fresh()
    const rows = []
    for (let i = 0; i < Number(process.env.N ?? 4); i++) {
      for (const c of [`fill ${X - 16} 199 ${Z - 16} ${X + 16} 199 ${Z + 16} stone`, `fill ${X - 16} 200 ${Z - 16} ${X + 16} 206 ${Z + 16} air`, `clear ${NAME}`]) await cmd(c)
      await give(['diamond_sword', 'shield', 'cobblestone 64', 'cooked_beef 16'])
      for (const [slot, k] of [['chest', 'iron_chestplate'], ['legs', 'diamond_leggings'], ['feet', 'diamond_boots']]) await cmd(`item replace entity ${NAME} armor.${slot} with minecraft:${k}`)
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
      await cmd(`tp ${NAME} ${X + 0.5} 200 ${Z + 0.5}`)
      await sleep(1500)
      await bot.act('walls', { on: true })
      for (const [x, z] of [[12, 0], [11, 5], [11, -5]]) await cmd(`fill ${X + x} 200 ${Z + z} ${X + x} 202 ${Z + z} stone`)
      for (const [x, z] of [[12, 0], [11, 5], [11, -5]]) await cmd(`summon skeleton ${X + x} 203 ${Z + z} {PersistenceRequired:1b,equipment:{mainhand:{id:"minecraft:bow",count:1},head:{id:"minecraft:iron_helmet",count:1}}}`)
      // As soon as an arrow has hit, and close: that is when the wall begins.
      let low = 20
      for (const end = Date.now() + 12000; Date.now() < end && (await bot.state()).health > 18.5;) await sleep(50)
      await cmd(`execute at ${NAME} run summon creeper ~-3.5 200 ~1 {PersistenceRequired:1b}`)
      await cmd(`execute at ${NAME} run summon creeper ~-2 200 ~-3.5 {PersistenceRequired:1b}`)
      const t0 = Date.now()
      for (let left = 5; left > 3 && Date.now() - t0 < 20000;) {
        await sleep(200)
        low = Math.min(low, (await bot.state()).health)
        left = num(await cmd(`execute positioned ${X} 200 ${Z} if entity @e[type=!player,type=!item,type=!experience_orb,type=!arrow,distance=..40]`), /ount: (\d+)/) || 0
      }
      rows.push({ low: Math.round(low * 10) / 10, s: Math.round((Date.now() - t0) / 1000) })
      await bot.act('walls', { on: false })
      await cmd('kill @e[type=!player]')
    }
    await cmd(`fill ${X - 16} 199 ${Z - 16} ${X + 16} 206 ${Z + 16} air`)
    return { pass: rows.every((r) => r.low > 0), rows }
  })

  // An iron golem beside the zombie we fight: a sweep must not hit it. Then one
  // that is after us.
  await scenario('golem', async () => {
    await fresh()
    const rows = []
    for (const angry of [false, false, false, true, true, true]) {
      for (const c of [`fill ${X - 12} 199 ${Z - 12} ${X + 12} 199 ${Z + 12} stone`, `fill ${X - 12} 200 ${Z - 12} ${X + 12} 206 ${Z + 12} air`, `clear ${NAME}`]) await cmd(c)
      await give(['diamond_sword', 'shield', 'cobblestone 64', 'cooked_beef 16', 'diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'diamond_boots'])
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
      await cmd(`tp ${NAME} ${X + 0.5} 200 ${Z + 0.5}`)
      await sleep(1500)
      const rage = angry ? `,angry_at:${(await cmd(`data get entity ${NAME} UUID`)).match(/\[I;[^\]]*\]/)[0]},anger_end_time:${num(await cmd('time query gametime'), /(\d+)/) + 700}L` : ''
      await cmd(`summon iron_golem ${X + (angry ? 6 : 3.6)} 200 ${Z + 0.5} {NoAI:${angry ? 0 : 1}b,Tags:["probe"]${rage}}`)
      if (!angry) await cmd(`summon zombie ${X + 2.4} 200 ${Z + 0.5} {PersistenceRequired:1b,equipment:{head:{id:"minecraft:iron_helmet",count:1}},attributes:[{id:"minecraft:movement_speed",base:0}]}`)
      let low = 20
      const t0 = Date.now()
      for (let on = true; on && Date.now() - t0 < 45000;) {
        await sleep(250)
        low = Math.min(low, (await bot.state()).health)
        on = angry || /passed/.test(await cmd(`execute positioned ${X} 200 ${Z} if entity @e[type=zombie,distance=..20]`))
      }
      rows.push({ angry, low, golem: num(await cmd('data get entity @e[tag=probe,limit=1] Health'), /data: ([\d.]+)f/), s: Math.round((Date.now() - t0) / 1000) })
      await cmd('kill @e[tag=probe]')
      await cmd('kill @e[type=zombie]')
    }
    await cmd(`fill ${X - 12} 199 ${Z - 12} ${X + 12} 206 ${Z + 12} air`)
    return { pass: rows.every((r) => r.low > 6 && (r.angry || r.golem === 100 && r.s < 40)), rows }
  })

  await scenario('debris', async () => {
    await inNether(NX, NZ)
    const n = Number(process.env.N ?? 8)
    const t0 = Date.now()
    const r = await run('mine', { block: 'ancient_debris', count: n }, 300000)
    const inv = await items()
    return { pass: inv.ancient_debris >= n, debris: inv.ancient_debris ?? 0, minutes: +((Date.now() - t0) / 60000).toFixed(1), at: await pos(), ...r }
  })

  // An empty bucket and no water near by.
  await scenario('water', async () => {
    await fresh()
    await give(['iron_pickaxe', 'bucket', 'cobblestone 32', 'cooked_beef 8'])
    const t0 = Date.now()
    const r = await run('fill_bucket', {}, 300000)
    return { pass: !!(await items()).water_bucket, minutes: +((Date.now() - t0) / 60000).toFixed(1), at: await pos(), ...r }
  })

  // ---------- the three parts of the whole run ----------

  const chain = async (until, ms) => {
    const t0 = Date.now()
    const r = run('progress', { goal: 'netherite_armor' }, ms)
    let over = false
    r.then(() => { over = true })
    while (!over && !(await until())) await sleep(1500)
    if (!over) await bot.act('stop', {})
    return { minutes: +((Date.now() - t0) / 60000).toFixed(1), ...(over ? await r : {}) }
  }

  // Nothing in the bag, to a filled bucket and flint and steel.
  await scenario('part_iron', async () => {
    await fresh()
    const r = await chain(async () => { const i = await items(); return i.flint_and_steel && i.water_bucket && i.smithing_table }, 900000)
    const inv = await items()
    return { pass: !!(inv.flint_and_steel && inv.water_bucket && inv.iron_pickaxe), items: inv, worn: await worn(), at: await pos(), ...r }
  })

  // Iron tools, to standing in the Nether in diamond armour.
  await scenario('part_deep', async () => {
    await fresh()
    await give(['iron_pickaxe 2', 'iron_sword', 'iron_shovel', 'iron_chestplate', 'shield', 'water_bucket', 'flint_and_steel', 'smithing_table', 'crafting_table', 'furnace 3', 'cobblestone 32', 'oak_log 10', 'coal 6', 'cooked_beef 12'])
    const inside = async () => /nether/.test(await cmd(`data get entity ${NAME} Dimension`))
    const r = await chain(inside, 1500000)
    return { pass: await inside(), items: await items(), worn: await worn(), ...r }
  })

  // Diamond armour in the Nether, to netherite.
  await scenario('part_nether', async () => {
    await inNether(NX, NZ)
    await give(['diamond_boots', 'golden_helmet', 'gold_ingot 16', 'diamond 21', 'coal 8', 'furnace 3', 'smithing_table'])
    const r = await chain(async () => false, 2400000)
    const w = await worn()
    return { pass: ['head', 'chest', 'legs', 'feet'].every((k) => /netherite/.test(w[k] ?? '')), worn: w, items: await items(), at: await pos(), ...r }
  })

  // Only the last stage, with a bag full of netherrack.
  await scenario('finish', async () => {
    await inNether(NX, NZ)
    await give(['diamond_boots', 'golden_helmet', 'gold_ingot 16', 'diamond 21', 'coal 8', 'furnace 4', 'smithing_table', 'ancient_debris 16', 'netherite_upgrade_smithing_template', 'bone_block 6', 'basalt 7', 'gravel 9', 'netherrack 640'])
    const r = await chain(async () => false, 400000)
    const w = await worn()
    return { pass: ['head', 'chest', 'legs', 'feet'].every((k) => /netherite/.test(w[k] ?? '')), worn: w, items: await items(), ...r }
  })

  // Everything but the template: find a bastion from here.
  await scenario('template', async () => {
    await inNether(NX, NZ)
    await give(['diamond_pickaxe', 'golden_helmet', 'gold_ingot 16', 'diamond 21', 'coal 8', 'furnace 4', 'crafting_table', 'smithing_table', 'ancient_debris 16', 'cobblestone 64', 'cooked_beef 16'])
    const r = await chain(async () => !!(await items()).netherite_upgrade_smithing_template, 2400000)
    const near = (await cmd(`execute in the_nether positioned ${NX} 40 ${NZ} run locate structure bastion_remnant`)).match(/\(\d+ blocks/)?.[0]
    return { pass: !!(await items()).netherite_upgrade_smithing_template, nearest: near, at: await pos(), ...r }
  })

  // The whole thing: a new player on a new world, nothing given, nothing set.
  // One life: it ends with the armour on, a death, or the time limit.
  await scenario('whole', async () => {
    const t0 = Date.now()
    const r = run('progress', { goal: 'netherite_armor' }, 7200000)
    let over = null
    r.then((x) => { over = x })
    let died = 0
    while (!over && !(died = await deaths())) await sleep(2000)
    if (!over) await bot.act('stop', {})
    const w = await worn()
    return { pass: ['head', 'chest', 'legs', 'feet'].every((k) => /netherite/.test(w[k] ?? '')), minutes: +((Date.now() - t0) / 60000).toFixed(1), worn: w, items: await items(), at: await pos(), ...(over ?? { error: 'died' }) }
  })

  // Dropped 60 blocks beside a bastion that the server points out.
  await scenario('bastion', async () => {
    const m = (await cmd(`execute in the_nether positioned ${NX} 40 ${NZ} run locate structure bastion_remnant`)).match(/\[(-?\d+), ~, (-?\d+)\]/)
    await inNether(Number(m[1]) + 50, Number(m[2]) + 10)
    const t0 = Date.now()
    const r = await run('loot_bastion', {}, 400000)
    return { pass: r.ok && JSON.parse(r.result).opened > 0, bastion: m.slice(1).map(Number), minutes: +((Date.now() - t0) / 60000).toFixed(1), at: await pos(), worn: await worn(), items: await items(), ...r }
  })
} finally {
  const all = Object.values(report)
  console.log('REPORT', JSON.stringify({ pass: all.filter((r) => r.pass).length, of: all.length, deaths: all.reduce((s, r) => s + r.deaths, 0) }))
  bot.kill()
  await closeRcon()
  process.exit(0)
}
