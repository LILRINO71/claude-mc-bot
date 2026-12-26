// Tracking tests over natural ground: keep up with a running player, find one
// that got out of sight, hunt one down, and win a fight on a hillside.
// Positions and deaths come from the server over RCON.
//
// Usage: node test/tracking.js
//        ONLY=keep_up,hunt   scenarios whose name starts with one of these
//        SPOT="x,z"          start somewhere else
//        VERBOSE=1           show the bots' own log lines

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { cmd, closeRcon, startBot, sleep, resetPlayer } from './lib.js'

const NAME = 'TrackBot'
const PREY = 'TrackPrey'
const ONLY = process.env.ONLY?.split(',')
const [SX, SZ] = (process.env.SPOT ?? '600,600').split(',').map(Number)
const report = {}
const bot = startBot({ name: NAME, control: Number(process.env.CONTROL ?? 3111) })
const prey = startBot({ name: PREY, control: Number(process.env.CONTROL ?? 3111) + 1 })

async function scenario(name, fn) {
  if (ONLY && !ONLY.some((o) => name.startsWith(o))) return
  const t0 = Date.now()
  try { report[name] = await fn() } catch (err) { report[name] = { pass: false, error: err.message } }
  report[name].secs = +((Date.now() - t0) / 1000).toFixed(1)
  await bot.act('stop').catch(() => {})
  await prey.act('stop').catch(() => {})
  console.log(name, JSON.stringify(report[name]))
}
async function pos(who) {
  for (let i = 0; i < 20; i++) {
    // With several clients, RCON sometimes hands us another one's reply: check the name.
    const m = (await cmd(`data get entity ${who} Pos`)).match(new RegExp(`^${who} .*?\\[(-?[\\d.E-]+)d, (-?[\\d.E-]+)d, (-?[\\d.E-]+)d\\]`))
    if (m) return { x: +m[1], y: +m[2], z: +m[3] }
    await sleep(250)
  }
  throw new Error(`no position for ${who}`)
}
async function score(who, obj) {
  const m = (await cmd(`scoreboard players get ${who} ${obj}`)).match(/has (-?\d+)/)
  return m ? +m[1] : 0
}
const gap = async () => { const a = await pos(NAME); const b = await pos(PREY); return Math.hypot(a.x - b.x, a.z - b.z) }
async function act(b, action, args) {
  const r = await b.act(action, args)
  if (!r.ok) throw new Error(`${action}: ${r.error}`)
  return r.result
}

// Both on natural ground, the prey `dist` blocks to the east.
async function place(dist, preyMode, x = SX, z = SZ) {
  await act(bot, 'stop'); await act(prey, 'stop')
  for (const [who, px] of [[NAME, x], [PREY, x + dist]]) {
    await resetPlayer(who, { x: px, y: 250, z })
    await cmd(`effect give ${who} minecraft:slow_falling 5 0 true`)
  }
  await sleep(2500)
  for (const [who, px] of [[NAME, x], [PREY, x + dist]]) {
    await cmd(`spreadplayers ${px} ${z} 0 2 false ${who}`)
    await cmd(`effect clear ${who} minecraft:slow_falling`)
    await cmd(`give ${who} minecraft:dirt 64`)
    await cmd(`give ${who} minecraft:iron_pickaxe`)
    await cmd(`scoreboard players set ${who} tr_death 0`)
    await cmd(`scoreboard players set ${who} tr_dmg 0`)
  }
  await cmd(`gamemode ${preyMode} ${PREY}`)
  await sleep(2500)
}
async function arm(who, armor = true) {
  await cmd(`item replace entity ${who} weapon.mainhand with minecraft:iron_sword`)
  await cmd(`item replace entity ${who} weapon.offhand with minecraft:shield`)
  if (armor) for (const [slot, item] of [['head', 'iron_helmet'], ['chest', 'iron_chestplate'], ['legs', 'iron_leggings'], ['feet', 'iron_boots']]) await cmd(`item replace entity ${who} armor.${slot} with minecraft:${item}`)
}
// Order the prey to run and wait until it has really left.
async function run(dx, dz) {
  const p = await pos(PREY)
  await act(prey, 'travel', { x: Math.round(p.x + dx), z: Math.round(p.z + dz) })
  return p
}

try {
  await cmd('time set day')
  await cmd('scoreboard objectives add tr_death deathCount')
  await cmd('scoreboard objectives add tr_dmg minecraft.custom:minecraft.damage_taken')
  await Promise.all([bot.waitConnected(), prey.waitConnected()])
  await act(prey, 'defend', { on: false })

  // It runs 200 blocks over whatever is there, at our own speed.
  await scenario('keep_up', async () => {
    // Survival for both: in creative the prey digs through a hill in no time.
    await cmd('time set day')
    await cmd('gamerule spawn_mobs false')
    for (const m of ['zombie', 'skeleton', 'creeper', 'spider']) await cmd(`kill @e[type=${m}]`)
    await place(3, 'survival')
    await act(bot, 'follow', { player: PREY })
    const p0 = await run(200, 60)
    const gaps = []
    const t0 = Date.now()
    while (Date.now() - t0 < 120000 && (await prey.state()).task) { gaps.push(await gap()); await sleep(500) }
    const p1 = await pos(PREY)
    const t1 = Date.now()
    while (Date.now() - t1 < 20000 && (await gap()) > 3.5) await sleep(200)
    const last = await gap()
    await cmd('gamerule spawn_mobs true')
    const sorted = [...gaps].sort((a, b) => a - b)
    const walked = Math.hypot(p1.x - p0.x, p1.z - p0.z)
    return {
      pass: walked > 100 && last <= 3.5 && sorted[Math.floor(sorted.length * 0.9)] < 16,
      walked: Math.round(walked), preySecs: Math.round((t1 - t0) / 1000), meanGap: +(gaps.reduce((s, g) => s + g, 0) / gaps.length).toFixed(1),
      p90Gap: +sorted[Math.floor(sorted.length * 0.9)].toFixed(1), maxGap: +sorted.at(-1).toFixed(1), reachedAfter: +((Date.now() - t1) / 1000).toFixed(1), deaths: await score(NAME, 'tr_death'),
    }
  })

  // It gets a head start, leaves our view, and turns a corner out there.
  const search = (turn) => async () => {
    await place(3, 'creative')
    await run(320, 0)
    const t0 = Date.now()
    let seen
    do { await sleep(500); seen = (await act(bot, 'track')).find((p) => p.name === PREY) } while (seen.visible && Date.now() - t0 < 90000)
    if (seen.visible) throw new Error('the prey never got out of sight')
    if (turn) await run(0, turn)
    while ((await gap()) < 140 && (await prey.state()).task && Date.now() - t0 < 150000) await sleep(500)
    const lostGap = await gap()
    await act(bot, 'follow', { player: PREY })
    const t1 = Date.now()
    let foundAfter = null
    while (Date.now() - t1 < 320000) {
      if (foundAfter === null && (await act(bot, 'track')).find((p) => p.name === PREY).visible) foundAfter = Math.round((Date.now() - t1) / 1000)
      if ((await gap()) < 4) break
      if (!(await bot.state()).task) break
      await sleep(500)
    }
    const end = await gap()
    return { pass: end < 4, lostGap: Math.round(lostGap), foundAfter, reachedAfter: Math.round((Date.now() - t1) / 1000), endGap: +end.toFixed(1), deaths: await score(NAME, 'tr_death') }
  }
  await scenario('search_ahead', search(0))
  await scenario('search_turned', search(90))

  // It runs for its life with a 12 block start; same speed, so only a better
  // route, or a mistake of theirs, catches it.
  await scenario('hunt_runner', async () => {
    await place(12, 'survival')
    await arm(NAME); await arm(PREY)
    await sleep(800)
    await act(bot, 'fight', { target: PREY })
    await run(220, 0)
    const t0 = Date.now()
    while (Date.now() - t0 < 150000 && !(await score(PREY, 'tr_death'))) {
      if (!(await bot.state()).task) break
      await sleep(300)
    }
    return { pass: (await score(PREY, 'tr_death')) > 0, killSecs: Math.round((Date.now() - t0) / 1000), dealt: (await score(PREY, 'tr_dmg')) / 10, taken: (await score(NAME, 'tr_dmg')) / 10 }
  })

  // A fighter of the stock plugin, on natural ground instead of an arena.
  await scenario('hill_duel', async () => {
    const opp = 'TrackSpar'
    const child = spawn(process.execPath, [fileURLToPath(new URL('./combat.js', import.meta.url)), '--spar', opp, NAME], { stdio: ['pipe', 'ignore', 'ignore'] })
    const rows = []
    try {
      for (let i = 0; i < 60 && !(await cmd('list')).includes(opp); i++) await sleep(500)
      for (let i = 0; i < Number(process.env.ROUNDS ?? 5); i++) {
        const x = SX + i * 40
        await place(30, 'creative', x)
        await resetPlayer(opp, { x: x + 12, y: 250, z: SZ })
        await cmd(`spreadplayers ${x + 12} ${SZ} 0 2 false ${opp}`)
        await arm(NAME); await arm(opp)
        await cmd(`scoreboard players set ${opp} tr_death 0`)
        await cmd(`scoreboard players set ${opp} tr_dmg 0`)
        await sleep(1500)
        child.stdin.write('go\n')
        await act(bot, 'fight', { target: opp })
        const t0 = Date.now()
        while (Date.now() - t0 < 60000 && !(await score(opp, 'tr_death')) && !(await score(NAME, 'tr_death'))) await sleep(100)
        child.stdin.write('stop\n')
        const [won, died] = [(await score(opp, 'tr_death')) > 0, (await score(NAME, 'tr_death')) > 0]
        rows.push({ won: won && !died, died, secs: Math.round((Date.now() - t0) / 1000), dealt: (await score(opp, 'tr_dmg')) / 10, taken: (await score(NAME, 'tr_dmg')) / 10 })
        console.log('  ', JSON.stringify(rows.at(-1)))
        await sleep(2500)
      }
    } finally { child.stdin.write('quit\n'); await cmd(`kick ${opp} done`).catch(() => {}) }
    const wins = rows.filter((r) => r.won).length
    return { pass: wins >= rows.length * 0.8, wins, rounds: rows.length, rows }
  })
} finally {
  console.log('REPORT ' + JSON.stringify(report))
  bot.kill(); prey.kill()
  for (const n of [NAME, PREY]) await cmd(`kick ${n} test done`).catch(() => {})
  await closeRcon()
  process.exit(0)
}
