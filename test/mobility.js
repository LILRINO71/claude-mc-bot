// Mobility and safety tests: travel over real terrain, bridge, pillar, lava,
// drowning, water clutch and ender pearls. Ground truth comes from the
// server over RCON (position, damage_taken and deathCount scoreboards),
// never from the bot's own logs. Prints one JSON REPORT line at the end.
//
// Usage: node test/mobility.js            (all scenarios)
//        ONLY=clutch node test/mobility.js (scenarios whose name starts with it)
//        VERBOSE=1 shows the bot's own log lines.

import mineflayer from 'mineflayer'
import { cmd, closeRcon, startBot, sleep, buildArena, resetPlayer, SERVER } from './lib.js'

const NAME = 'MobilityBot'
const report = {}
const bot = startBot({ name: NAME, control: Number(process.env.CONTROL ?? 3101) })
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null

async function scenario(name, fn) {
  if (ONLY && !ONLY.some((o) => name.startsWith(o))) return
  const t0 = Date.now()
  try {
    report[name] = { ...(await fn()), ms: Date.now() - t0 }
  } catch (err) {
    report[name] = { pass: false, error: err.message, ms: Date.now() - t0 }
  }
  console.log(name, JSON.stringify(report[name]))
}

// Server-side position of the bot.
async function pos() {
  for (let i = 0; i < 10; i++) {
    const r = await cmd(`data get entity ${NAME} Pos`)
    const m = r.match(/\[(-?[\d.E-]+)d, (-?[\d.E-]+)d, (-?[\d.E-]+)d\]/)
    if (m) return { x: +m[1], y: +m[2], z: +m[3] }
    if (process.env.VERBOSE) console.log('pos: unexpected reply', r)
    await sleep(300) // dead and respawning, or not joined yet
  }
  throw new Error(`no position for ${NAME}`)
}
async function score(obj) {
  const r = await cmd(`scoreboard players get ${NAME} ${obj}`)
  const m = r.match(/has (-?\d+)/)
  return m ? Number(m[1]) : 0
}
async function resetScores() {
  await cmd(`scoreboard players set ${NAME} mobdmg 0`)
  await cmd(`scoreboard players set ${NAME} mobdeath 0`)
}
const damage = async () => (await score('mobdmg')) / 10
const deaths = () => score('mobdeath')
async function act(action, args) {
  const r = await bot.act(action, args)
  if (!r.ok) throw new Error(`${action}: ${r.error}`)
  return r.result
}
// Wait until the bot's current task ends (or timeout). Returns the last task events.
async function waitTask(ms) {
  const end = Date.now() + ms
  await sleep(300)
  while (Date.now() < end) {
    const s = await bot.state()
    if (!s.task) return true
    await sleep(250)
  }
  return false
}
async function heal() {
  await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
  await cmd(`effect give ${NAME} minecraft:saturation 1 20`)
}

try {
  await cmd('time set day')
  await cmd('scoreboard objectives add mobdmg minecraft.custom:minecraft.damage_taken')
  await cmd('scoreboard objectives add mobdeath deathCount')
  await bot.waitConnected()
  // The bot rejoins where the last run left it, often on the arena floor that
  // buildArena is about to clear and refill: park it in the air first.
  await cmd(`effect give ${NAME} minecraft:slow_falling 15 0 true`)
  await cmd(`tp ${NAME} 4000 260 4000`)
  const a = await buildArena(4000, 4000)
  await sleep(1000)

  // ---- travel: 300 blocks over natural terrain ----
  // The briefed area (x 4000..4500, z -2000) is open ocean on this seed
  // (probed at sea level every 25 blocks), so the run uses the nearest long
  // land strip: x = 3700 from z = -1050 to z = -1350 (hills, forest, a pond).
  await scenario('travel_300', async () => {
    const x = 3700
    const z = -1050
    await cmd(`forceload add ${x - 10} ${z - 10} ${x + 10} ${z + 10}`)
    await resetPlayer(NAME, { x, y: 200, z })
    await cmd(`spreadplayers ${x} ${z} 0 1 false ${NAME}`)
    await cmd(`forceload remove ${x - 10} ${z - 10} ${x + 10} ${z + 10}`)
    await cmd(`give ${NAME} minecraft:dirt 64`)
    await cmd(`give ${NAME} minecraft:iron_pickaxe`)
    await cmd(`give ${NAME} minecraft:iron_sword`) // the route passes a pillager outpost
    await cmd(`give ${NAME} minecraft:cooked_beef 16`)
    await sleep(3000)
    await resetScores()
    const start = await pos()
    const goal = { x, z: z - 300 }
    const t0 = Date.now()
    await act('travel', goal)
    let arrived = false
    let minDist = Infinity
    while (Date.now() - t0 < 240000) {
      const p = await pos()
      const d = Math.hypot(p.x - goal.x, p.z - goal.z)
      minDist = Math.min(minDist, d)
      if (d <= 3) { arrived = true; break }
      const s = await bot.state()
      if (!s.task) { await sleep(1000); const p2 = await pos(); arrived = Math.hypot(p2.x - goal.x, p2.z - goal.z) <= 3; break }
      await sleep(500)
    }
    const secs = (Date.now() - t0) / 1000
    await act('stop')
    const ms = await act('mobility_stats')
    const end = await pos()
    return {
      pass: arrived && (await deaths()) === 0,
      arrived,
      seconds: +secs.toFixed(1),
      blocksPerSec: +(Math.hypot(end.x - start.x, end.z - start.z) / secs).toFixed(2),
      start: [Math.round(start.x), Math.round(start.y), Math.round(start.z)],
      end: [Math.round(end.x), Math.round(end.y), Math.round(end.z)],
      closest: +minDist.toFixed(1),
      stuckEvents: ms.stuckEvents,
      pathfinderStuck: ms.pathfinderStuck,
      replans: ms.replans,
      segments: ms.segments,
      sprintJumps: ms.sprintJumps,
      fledFights: ms.flees,
      damage: await damage(),
      deaths: await deaths(),
    }
  })

  // ---- bridge: 20 blocks over a 160-block drop, no water bucket ----
  await scenario('bridge_20', async () => {
    const bx = 4060, by = 230, bz = 4000
    await cmd(`forceload add ${bx - 5} ${bz - 5} ${bx + 30} ${bz + 5}`)
    await cmd(`fill ${bx - 2} ${by - 1} ${bz - 2} ${bx + 30} ${by + 4} ${bz + 2} minecraft:air`)
    await cmd(`fill ${bx - 2} ${by - 1} ${bz - 2} ${bx} ${by - 1} ${bz + 2} minecraft:stone`)
    await resetPlayer(NAME, { x: bx - 0.5, y: by, z: bz + 0.5 })
    await cmd(`give ${NAME} minecraft:cobblestone 64`)
    await sleep(2000)
    await resetScores()
    await act('bridge', { direction: 'east', length: 20 })
    let minY = Infinity
    const end = Date.now() + 90000
    while (Date.now() < end) {
      const p = await pos()
      minY = Math.min(minY, p.y)
      if (!(await bot.state()).task) break
      await sleep(200)
    }
    const p = await pos()
    let placed = 0
    for (let i = 1; i <= 22; i++) if (!(await cmd(`execute if block ${bx + i} ${by - 1} ${bz} minecraft:cobblestone`)).includes('failed')) placed++
    const fell = minY < by - 1
    return { pass: !fell && placed >= 20, fell, placed, minY: +minY.toFixed(2), endX: +(p.x - bx).toFixed(2), deaths: await deaths() }
  })

  // ---- pillar 10 ----
  await scenario('pillar_10', async () => {
    await resetPlayer(NAME, { x: a.x + 0.5, y: a.y, z: a.z + 0.5 })
    await cmd(`give ${NAME} minecraft:dirt 32`)
    await sleep(2000)
    const y0 = (await pos()).y
    await act('pillar', { height: 10 })
    await waitTask(30000)
    await sleep(500)
    const y1 = (await pos()).y
    await cmd(`fill ${a.x} ${a.y} ${a.z} ${a.x} ${a.y + 12} ${a.z} minecraft:air`)
    return { pass: y1 - y0 >= 10 - 0.01, climbed: +(y1 - y0).toFixed(2) }
  })

  // ---- lava escape: 3x3 pool, 1 deep, sunk into the arena floor, with a
  // 1-block water hole 4 blocks from its rim (to put the fire out). The bot is
  // dropped in the middle. Without a bucket a 5x5 pool is not survivable even
  // for a human: lava swimming is ~0.8 blocks/s and lava does ~8 damage/s.
  const lavaTrials = Number(process.env.LAVA_TRIALS ?? 3)
  for (const withBucket of [false, true]) {
    await scenario(`lava_${withBucket ? 'bucket' : 'nobucket'}`, async () => {
      const lx = a.x + 6, lz = a.z + 6
      const runs = []
      for (let i = 0; i < lavaTrials; i++) {
        await cmd(`fill ${lx - 1} ${a.y - 2} ${lz - 1} ${lx + 1} ${a.y - 2} ${lz + 1} minecraft:stone`)
        await cmd(`fill ${lx - 1} ${a.y - 1} ${lz - 1} ${lx + 1} ${a.y - 1} ${lz + 1} minecraft:lava`)
        await cmd(`setblock ${lx - 5} ${a.y - 2} ${lz} minecraft:stone`)
        await cmd(`setblock ${lx - 5} ${a.y - 1} ${lz} minecraft:water`)
        await resetPlayer(NAME, { x: a.x - 6, y: a.y, z: a.z - 6 })
        if (withBucket) await cmd(`give ${NAME} minecraft:water_bucket`)
        await sleep(1500)
        await resetScores()
        await cmd(`tp ${NAME} ${lx + 0.5} ${a.y - 1} ${lz + 0.5}`)
        const t0 = Date.now()
        let outAt = null
        while (Date.now() - t0 < 15000) {
          const p = await pos()
          // Clear = hitbox outside the pool's footprint (or in water we poured).
          const clear = Math.abs(p.x - (lx + 0.5)) > 1.8 || Math.abs(p.z - (lz + 0.5)) > 1.8
          if (clear && outAt === null) outAt = Date.now() - t0
          if (!clear) outAt = null
          await sleep(200)
        }
        const died = await deaths()
        const inv = (await bot.state()).inventory
        runs.push({ survived: died === 0, damage: await damage(), msToClear: outAt, ...(withBucket ? { gotBucketBack: inv.some((x) => x.startsWith('water_bucket')) } : {}) })
        // Clean up the pool and anything the water turned into.
        await cmd(`fill ${lx - 6} ${a.y - 2} ${lz - 4} ${lx + 4} ${a.y + 2} ${lz + 4} minecraft:air`)
        await cmd(`fill ${lx - 6} ${a.y - 1} ${lz - 4} ${lx + 4} ${a.y - 1} ${lz + 4} minecraft:stone`)
        await cmd(`kill @e[type=item,x=${lx},y=${a.y},z=${lz},distance=..10]`)
      }
      const survived = runs.filter((r) => r.survived).length
      return { pass: survived === lavaTrials, survived, trials: lavaTrials, runs }
    })
  }

  // ---- drowning: open-top 1x1 water column 9 deep, 45 s ----
  await scenario('drowning', async () => {
    const wx = a.x - 8, wz = a.z - 8
    await cmd(`fill ${wx - 1} ${a.y - 4} ${wz - 1} ${wx + 1} ${a.y + 6} ${wz + 1} minecraft:glass`)
    await cmd(`fill ${wx} ${a.y - 3} ${wz} ${wx} ${a.y + 5} ${wz} minecraft:water`)
    await cmd(`setblock ${wx} ${a.y + 6} ${wz} minecraft:air`)
    await resetPlayer(NAME, { x: wx + 0.5, y: a.y - 3, z: wz + 0.5 })
    await sleep(500)
    await resetScores()
    await cmd(`tp ${NAME} ${wx + 0.5} ${a.y - 3} ${wz + 0.5}`)
    let minAir = 300
    const t0 = Date.now()
    while (Date.now() - t0 < 45000) {
      const r = await cmd(`data get entity ${NAME} Air`)
      const m = r.match(/(-?\d+)s/)
      if (m) minAir = Math.min(minAir, Number(m[1]))
      await sleep(500)
    }
    const dmg = await damage()
    const died = await deaths()
    await cmd(`fill ${wx - 1} ${a.y - 4} ${wz - 1} ${wx + 1} ${a.y + 6} ${wz + 1} minecraft:air`)
    await cmd(`fill ${wx - 1} ${a.y - 1} ${wz - 1} ${wx + 1} ${a.y - 1} ${wz + 1} minecraft:stone`)
    return { pass: died === 0 && dmg === 0, survived: died === 0, damageTaken: dmg, minAirTicks: minAir }
  })

  // ---- a flooded shaft with a low roof: one block of air above the water ----
  await scenario('drowning_roof', async () => {
    const wx = a.x - 8, wz = a.z - 8
    await cmd(`fill ${wx - 1} ${a.y - 4} ${wz - 1} ${wx + 1} ${a.y + 6} ${wz + 1} minecraft:stone`)
    await cmd(`fill ${wx} ${a.y - 3} ${wz} ${wx} ${a.y + 1} ${wz} minecraft:water`)
    await cmd(`fill ${wx} ${a.y + 2} ${wz} ${wx} ${a.y + 3} ${wz} minecraft:air`)
    await resetPlayer(NAME, { x: wx + 0.5, y: a.y - 3, z: wz + 0.5 })
    await sleep(500)
    await resetScores()
    await sleep(60000)
    const dmg = await damage()
    const died = await deaths()
    await cmd(`fill ${wx - 1} ${a.y - 4} ${wz - 1} ${wx + 1} ${a.y + 6} ${wz + 1} minecraft:air`)
    await cmd(`fill ${wx - 1} ${a.y - 1} ${wz - 1} ${wx + 1} ${a.y - 1} ${wz + 1} minecraft:stone`)
    return { pass: died === 0 && dmg === 0, survived: died === 0, damageTaken: dmg }
  })

  // ---- sea floor, 14 deep, full of sea grass and kelp ----
  await scenario('drowning_weeds', async () => {
    const [cx, cy, cz] = [a.x + 40, a.y, a.z + 40]
    await cmd(`forceload add ${cx - 8} ${cz - 8} ${cx + 16} ${cz + 16}`)
    const rows = []
    for (const plant of ['tall_seagrass', 'seagrass', 'kelp_plant']) {
      await cmd(`fill ${cx - 4} ${cy - 4} ${cz - 4} ${cx + 4} ${cy + 10} ${cz + 4} minecraft:dirt`)
      await cmd(`fill ${cx - 3} ${cy - 3} ${cz - 3} ${cx + 3} ${cy + 10} ${cz + 3} minecraft:water`)
      if (plant === 'tall_seagrass') for (const [i, half] of ['lower', 'upper'].entries()) await cmd(`fill ${cx - 3} ${cy - 3 + i} ${cz - 3} ${cx + 3} ${cy - 3 + i} ${cz + 3} minecraft:tall_seagrass[half=${half}] strict`)
      else await cmd(`fill ${cx - 3} ${cy - 3} ${cz - 3} ${cx + 3} ${cy + (plant === 'seagrass' ? -3 : 5)} ${cz + 3} minecraft:${plant} strict`)
      await resetPlayer(NAME, { x: cx + 0.5, y: cy - 3, z: cz + 0.5 })
      await resetScores()
      let minAir = 300
      for (let i = 0; i < 60; i++) {
        const m = (await cmd(`data get entity ${NAME} Air`)).match(/(-?\d+)s/)
        if (m) minAir = Math.min(minAir, Number(m[1]))
        await sleep(500)
      }
      rows.push({ plant, died: await deaths() > 0, damage: await damage(), minAir })
    }
    await cmd(`fill ${cx - 4} ${cy - 4} ${cz - 4} ${cx + 4} ${cy + 10} ${cz + 4} minecraft:air`)
    return { pass: rows.every((r) => !r.died && r.damage === 0), rows }
  })

  // ---- a copy of the cave under a beach in which the bot once drowned, at work ----
  // w = water, a = air; rows go south, letters go east, the rest is solid.
  const CAVE = {
    6: ['.......', '.......', '.......', '...aa..', '...a...', '.aaa...', '.a.....'],
    5: ['.......', '.......', '.......', '...aa..', '...a..w', '.aaa.ww', 'aaa..ww'],
    4: ['.......', '.......', '......w', '...w.w.', '...www.', '..wwww.', '...www.'],
    3: ['.......', '.......', '....ww.', '...www.', '...www.', '...www.', '..wwww.'],
    2: ['.......', '....w..', '..www..', '..www..', '..www..', '..www..', '..www..'],
    1: ['...ww..', '.wwww..', '.wwww..', '.wwww..', '.wwww..', '.wwww..', '.www...'],
    0: ['.www...', 'wwww...', 'wwww...', 'wwww...', 'wwww...', 'ww.....', 'w......'],
  }
  for (const kind of ['cave', 'sealed']) {
    await scenario(`drowning_${kind}`, async () => {
      const [cx, cy, cz] = [a.x + 40, a.y, a.z + 40]
      await cmd(`forceload add ${cx - 8} ${cz - 8} ${cx + 16} ${cz + 16}`)
      const rows = []
      for (const [sx, sy, sz] of [[3, 2, 3], [4, 3, 4], [5, 3, 5], [4, 2, 6], [3, 0, 3]]) {
        await act('stop').catch(() => {})
        await cmd(`fill ${cx - 4} ${cy - 4} ${cz - 4} ${cx + 10} ${cy + 4} ${cz + 10} minecraft:stone`)
        await cmd(`fill ${cx - 4} ${cy + 5} ${cz - 4} ${cx + 10} ${cy + 10} ${cz + 10} minecraft:dirt`)
        for (const [y, map] of Object.entries(CAVE)) for (let z = 0; z < 7; z++) for (let x = 0; x < 7; x++) {
          const k = map[z][x]
          if (k === 'w' || k === 'a' && kind === 'cave') await cmd(`setblock ${cx + x} ${cy + Number(y)} ${cz + z} minecraft:${k === 'w' ? 'water' : 'air'}`)
        }
        await resetPlayer(NAME, { x: cx + sx + 0.5, y: cy + sy, z: cz + sz + 0.5 })
        for (const g of ['stone_pickaxe', 'cobblestone 6', 'birch_planks 12', 'stick 6', 'crafting_table', 'birch_log 8']) await cmd(`give ${NAME} minecraft:${g}`)
        await cmd(`tp ${NAME} ${cx + sx + 0.5} ${cy + sy} ${cz + sz + 0.5}`)
        await resetScores()
        act('progress', { goal: 'iron_gear' }).catch(() => {})
        let minAir = 300
        for (let i = 0; i < 80; i++) {
          const m = (await cmd(`data get entity ${NAME} Air`)).match(/(-?\d+)s/)
          if (m) minAir = Math.min(minAir, Number(m[1]))
          await sleep(500)
        }
        rows.push({ died: await deaths() > 0, damage: await damage(), minAir })
      }
      await act('stop').catch(() => {})
      await cmd(`fill ${cx - 4} ${cy - 4} ${cz - 4} ${cx + 10} ${cy + 10} ${cz + 10} minecraft:air`)
      return { pass: rows.every((r) => !r.died && r.damage <= 4), deaths: rows.filter((r) => r.died).length, runs: rows.length, rows }
    })
  }

  // ---- bubbles over magma, pulling down: an open pool, and a 1x1 shaft with a lid ----
  for (const kind of ['pool', 'shaft']) {
    await scenario(`magma_${kind}`, async () => {
      const mx = a.x - 8, mz = a.z + 8
      const r = kind === 'pool' ? 3 : 0
      await cmd(`fill ${mx - r - 1} ${a.y - 5} ${mz - r - 1} ${mx + r + 1} ${a.y + 3} ${mz + r + 1} minecraft:stone`)
      await cmd(`fill ${mx - r} ${a.y - 3} ${mz - r} ${mx + r} ${a.y + (r ? 3 : 2)} ${mz + r} minecraft:water`)
      await cmd(`fill ${mx - (r ? 1 : 0)} ${a.y - 4} ${mz - (r ? 1 : 0)} ${mx + (r ? 1 : 0)} ${a.y - 4} ${mz + (r ? 1 : 0)} minecraft:magma_block`)
      await resetPlayer(NAME, { x: a.x, y: a.y, z: a.z })
      await cmd(`give ${NAME} minecraft:stone_pickaxe`)
      await sleep(2500)
      await resetScores()
      await cmd(`tp ${NAME} ${mx + 0.5} ${a.y - 3} ${mz + 0.5}`)
      await sleep(25000)
      const dmg = await damage()
      const died = await deaths()
      await resetPlayer(NAME, { x: a.x, y: a.y, z: a.z })
      await cmd(`fill ${mx - r - 1} ${a.y} ${mz - r - 1} ${mx + r + 1} ${a.y + 3} ${mz + r + 1} minecraft:air`)
      await cmd(`fill ${mx - r - 1} ${a.y - 5} ${mz - r - 1} ${mx + r + 1} ${a.y - 1} ${mz + r + 1} minecraft:stone`)
      return { pass: died === 0 && dmg <= 4, survived: died === 0, damageTaken: dmg }
    })
  }

  // ---- water clutch: 5 trials per height ----
  const heights = (process.env.HEIGHTS ?? '20,60,90,115').split(',').map(Number)
  const trials = Number(process.env.TRIALS ?? 5)
  for (const h of heights) {
    await scenario(`clutch_${h}`, async () => {
      let saves = 0
      const runs = []
      for (let i = 0; i < trials; i++) {
        await resetPlayer(NAME, { x: a.x + 0.5, y: a.y, z: a.z + 0.5 })
        await cmd(`give ${NAME} minecraft:water_bucket`)
        await sleep(1500)
        await resetScores()
        // Random start offset so the landing tick phase differs between trials.
        const off = +Math.random().toFixed(2)
        await cmd(`tp ${NAME} ${a.x + 3.5} ${a.y + h + off} ${a.z + 3.5}`)
        await sleep(Math.max(3000, h * 60) + 2500)
        const dmg = await damage()
        const died = await deaths()
        if (dmg === 0 && died === 0) saves++
        const inv = (await bot.state()).inventory
        runs.push({ off, dmg, bucketBack: inv.some((x) => x.startsWith('water_bucket')) })
        await cmd(`fill ${a.x - 2} ${a.y} ${a.z - 2} ${a.x + 9} ${a.y + 1} ${a.z + 9} minecraft:air`)
      }
      return { pass: saves === trials, saves, trials, bucketsBack: runs.filter((r) => r.bucketBack).length, runs }
    })
  }

  // ---- ender pearl accuracy: 5 throws on a long flat range ----
  await scenario('pearl', async () => {
    const px = 4000, py = 200, pz = 4080
    await cmd(`forceload add ${px - 10} ${pz - 10} ${px + 50} ${pz + 10}`)
    await cmd(`fill ${px - 3} ${py - 1} ${pz - 4} ${px + 45} ${py + 30} ${pz + 4} minecraft:air`)
    await cmd(`fill ${px - 3} ${py - 1} ${pz - 4} ${px + 45} ${py - 1} ${pz + 4} minecraft:stone`)
    const dists = [8, 15, 22, 30, 38]
    const results = []
    for (const d of dists) {
      await cmd(`kill @e[type=endermite,x=${px},y=${py},z=${pz},distance=..80]`)
      await resetPlayer(NAME, { x: px + 0.5, y: py, z: pz + 0.5 })
      await cmd(`give ${NAME} minecraft:ender_pearl 1`)
      await sleep(2000)
      const target = { x: px + 0.5 + d, y: py, z: pz + 0.5 + (d % 3) - 1 }
      const r = await bot.act('pearl', target)
      await sleep(6000)
      const p = await pos()
      // Signed error along the throw (+ = long) and across it.
      const ux = (target.x - (px + 0.5)) / Math.hypot(target.x - (px + 0.5), target.z - (pz + 0.5))
      const uz = (target.z - (pz + 0.5)) / Math.hypot(target.x - (px + 0.5), target.z - (pz + 0.5))
      const ex = p.x - target.x
      const ez = p.z - target.z
      results.push({ target: d, miss: +Math.hypot(ex, ez).toFixed(2), long: +(ex * ux + ez * uz).toFixed(2), side: +(-ex * uz + ez * ux).toFixed(2), landY: +p.y.toFixed(2), ok: r.ok, err: r.error })
    }
    const misses = results.map((r) => r.miss)
    const mean = misses.reduce((s, v) => s + v, 0) / misses.length
    return { pass: mean <= 2, meanMiss: +mean.toFixed(2), maxMiss: Math.max(...misses), throws: results }
  })

  // ---- escape: pillar up when outnumbered ----
  await scenario('escape', async () => {
    await resetPlayer(NAME, { x: a.x + 0.5, y: a.y, z: a.z + 0.5 })
    await cmd(`give ${NAME} minecraft:dirt 16`)
    await sleep(1500)
    const y0 = (await pos()).y
    await act('escape', {})
    await waitTask(20000)
    const y1 = (await pos()).y
    await cmd(`fill ${a.x - 1} ${a.y} ${a.z - 1} ${a.x + 1} ${a.y + 6} ${a.z + 1} minecraft:air`)
    return { pass: y1 - y0 >= 2.9, climbed: +(y1 - y0).toFixed(2) }
  })

  // ---- follow a player: walking, out of a pit, flying; then goto right after ----
  await scenario('follow', async () => {
    const x = 3700
    const z = -1050
    await resetPlayer(NAME, { x, y: 200, z })
    await cmd(`spreadplayers ${x} ${z} 0 1 false ${NAME}`)
    for (const g of ['dirt 64', 'iron_pickaxe', 'iron_shovel', 'iron_sword', 'cooked_beef 16']) await cmd(`give ${NAME} minecraft:${g}`)
    const leader = mineflayer.createBot({ host: SERVER.host, port: SERVER.port, username: 'FollowLead', version: '1.21.11' })
    const out = {}
    try {
      await new Promise((res, rej) => { leader.once('spawn', res); leader.once('error', rej) })
      const flat = async () => { const p = await pos(); const l = leader.entity.position; return Math.hypot(p.x - l.x, p.z - l.z) }
      const within = async (d, ms) => {
        const t0 = Date.now()
        while (Date.now() - t0 < ms) { if (await flat() <= d) return +((Date.now() - t0) / 1000).toFixed(1); await sleep(300) }
        return null
      }
      await cmd(`gamemode creative FollowLead`) // so mobs leave it alone
      await cmd(`tp FollowLead ${NAME}`)
      await sleep(3000)

      // 1) it walks and jumps away for 20 s
      await act('follow', { player: 'FollowLead' })
      leader.setControlState('forward', true)
      leader.setControlState('jump', true)
      let l0 = leader.entity.position.clone()
      let walked = 0
      for (let i = 0; i < 20; i++) { // it turns when something blocks the way
        await sleep(1000)
        const step = leader.entity.position.distanceTo(l0)
        l0 = leader.entity.position.clone()
        walked += step
        if (step < 1.5) await leader.look(leader.entity.yaw + Math.PI / 2, 0, true)
      }
      out.walk = { gapWhileWalking: +(await flat()).toFixed(1), walked: +walked.toFixed(1) }
      leader.clearControlStates()
      out.walk.reached = await within(4, 15000)

      // 2) the bot sits at the bottom of a shaft 5 deep, 25 blocks away
      await act('stop')
      const [px, pz] = [Math.floor(leader.entity.position.x) - 25, Math.floor(leader.entity.position.z)]
      await cmd(`spreadplayers ${px} ${pz} 0 1 false ${NAME}`)
      await sleep(1500)
      const top = await pos()
      const [tx, ty, tz] = [top.x, top.y, top.z].map(Math.floor)
      await cmd(`fill ${tx} ${ty - 5} ${tz} ${tx} ${ty - 1} ${tz} minecraft:air`)
      await cmd(`tp ${NAME} ${tx + 0.5} ${ty - 5} ${tz + 0.5}`)
      await sleep(1500)
      out.pit = { depth: +(top.y - (await pos()).y).toFixed(1), from: +(await flat()).toFixed(1) }
      await act('follow', { player: 'FollowLead' })
      out.pit.reached = await within(4, 60000)

      // 3) it hovers 15 blocks up, 20 blocks away
      const l = leader.entity.position
      leader.creative.startFlying()
      await cmd(`tp FollowLead ${l.x + 20} ${l.y + 15} ${l.z}`)
      await sleep(1000)
      out.fly = { from: +(await flat()).toFixed(1), reached: await within(5, 45000) }

      // 4) a new order replaces follow at once
      const q = await pos()
      const goal = { x: Math.floor(q.x) - 15, z: Math.floor(q.z) }
      await act('goto', goal)
      const t0 = Date.now()
      while ((await bot.state()).task && Date.now() - t0 < 40000) await sleep(300)
      const e = await pos()
      out.goto = { off: +Math.hypot(e.x - goal.x, e.z - goal.z).toFixed(1), secs: +((Date.now() - t0) / 1000).toFixed(1) }

      // 5) a place it cannot reach: the task has to end by itself
      await cmd(`clear ${NAME}`)
      await act('goto', { x: goal.x, y: Math.floor(e.y) + 40, z: goal.z })
      const t1 = Date.now()
      while ((await bot.state()).task && Date.now() - t1 < 200000) await sleep(1000)
      out.unreachable = { ended: !(await bot.state()).task, secs: +((Date.now() - t1) / 1000).toFixed(0) }
      return {
        pass: out.walk.walked > 20 && out.walk.reached !== null && out.pit.depth > 1.5 && out.pit.reached !== null
          && out.fly.reached !== null && out.goto.off <= 2.5 && out.unreachable.ended,
        ...out,
      }
    } finally {
      await act('stop').catch(() => {})
      leader.quit()
    }
  })

  // ---- escape by digging in: dig 3 down into a dirt block and seal above ----
  await scenario('escape_dig', async () => {
    const ex = a.x - 6, ez = a.z + 6
    await cmd(`fill ${ex - 1} ${a.y - 5} ${ez - 1} ${ex + 1} ${a.y - 1} ${ez + 1} minecraft:dirt`)
    await resetPlayer(NAME, { x: ex + 0.5, y: a.y, z: ez + 0.5 })
    await sleep(1500)
    const y0 = (await pos()).y
    await act('escape', { mode: 'dig' })
    await waitTask(30000)
    await sleep(500)
    const y1 = (await pos()).y
    const sealed = !(await cmd(`execute if block ${ex} ${a.y - 1} ${ez} minecraft:dirt`)).includes('failed')
    await cmd(`fill ${ex - 1} ${a.y - 5} ${ez - 1} ${ex + 1} ${a.y - 2} ${ez + 1} minecraft:air`)
    await cmd(`fill ${ex - 1} ${a.y - 1} ${ez - 1} ${ex + 1} ${a.y - 1} ${ez + 1} minecraft:stone`)
    return { pass: y0 - y1 >= 2.9 && sealed, dug: +(y0 - y1).toFixed(2), sealed }
  })
} finally {
  console.log('REPORT ' + JSON.stringify(report))
  bot.kill()
  await cmd(`kick ${NAME} test done`).catch(() => {})
  await closeRcon()
  process.exit(0)
}
