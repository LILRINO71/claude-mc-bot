// Combat benchmark. Every number comes from the server over RCON (scoreboards,
// entity counts, health), never from the bot's own logs.
//
//   node test/combat.js                 all scenarios, prints "REPORT {json}"
//   ONLY=duel node test/combat.js       scenarios whose name starts with "duel"
//   ROUNDS=4 node test/combat.js        duel rounds (default 10)
//   node test/combat.js --spar NAME TARGET   (internal) baseline mineflayer-pvp bot
//
// Arena: buildArena(3000, 3000), sky platform at y=200.

import { cmd, closeRcon, startBot, sleep, health, count, buildArena, resetPlayer, SERVER } from './lib.js'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// Baseline opponent: plain mineflayer + mineflayer-pvp, the stock combat
// plugin. It follows, keeps its shield up between swings and attacks on its
// own cooldown timer. Started/stopped through stdin ("go" / "stop").
if (process.argv[2] === '--spar') {
  const [name, target, mode = 'pvp'] = process.argv.slice(3)
  const { default: mineflayer } = await import('mineflayer')
  const { default: pathfinderPkg } = await import('mineflayer-pathfinder')
  const { default: pvpPkg } = await import('mineflayer-pvp')
  const bot = mineflayer.createBot({ host: SERVER.host, port: SERVER.port, username: name, version: '1.21.11', auth: 'offline' })
  bot.loadPlugin(pathfinderPkg.pathfinder)
  bot.loadPlugin(pvpPkg.plugin)
  let go = false
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (d) => {
    for (const line of d.split('\n').map((s) => s.trim()).filter(Boolean)) {
      if (line === 'go') go = true
      if (line === 'stop') { go = false; bot.pvp?.forceStop(); bot.deactivateItem?.() }
      if (line === 'quit') { bot.quit(); process.exit(0) }
    }
  })
  bot.once('spawn', () => console.log('spawned'))
  let n = 0
  bot.on('physicsTick', () => {
    if (!go || !bot.entity || bot.health <= 0) return
    if (mode === 'turtle') {
      // Shield wall: face the target with the shield up, never attack.
      const t = bot.players[target]?.entity
      if (t) bot.lookAt(t.position.offset(0, 1.6, 0), true)
      if (n++ % 10 === 0) bot.activateItem(true)
      return
    }
    const t = bot.players[target]?.entity
    if (t && t.position.distanceTo(bot.entity.position) < 24 && bot.pvp.target !== t) bot.pvp.attack(t)
  })
  bot.on('error', (e) => console.log('error', e.message))
  bot.on('end', () => process.exit(0))
} else {
  await main()
}

async function main() {
  const NAME = 'CombatBot'
  const ROUNDS = Number(process.env.ROUNDS ?? 10)
  const report = {}
  const bot = startBot({ name: NAME, control: 3091 })
  const extra = [] // other processes to clean up
  let a

  const score = async (obj, who = NAME) => {
    const r = await cmd(`scoreboard players get ${who} ${obj}`)
    const m = r.match(/has (-?\d+)/)
    return m ? Number(m[1]) : 0
  }
  const OBJ = {
    cb_dmg: 'minecraft.custom:minecraft.damage_taken',
    cb_dealt: 'minecraft.custom:minecraft.damage_dealt',
    cb_block: 'minecraft.custom:minecraft.damage_blocked_by_shield',
    cb_death: 'deathCount',
    cb_kcreep: 'minecraft.killed:minecraft.creeper',
  }
  const resetScores = async (who = NAME) => { for (const o of Object.keys(OBJ)) await cmd(`scoreboard players set ${who} ${o} 0`) }

  // Gear goes straight into slots so both fighters start identical.
  async function gear(who, { armor = false, shield = true } = {}) {
    await cmd(`item replace entity ${who} weapon.mainhand with minecraft:iron_sword`)
    if (shield) await cmd(`item replace entity ${who} weapon.offhand with minecraft:shield`)
    if (armor) {
      for (const [slot, item] of [['head', 'iron_helmet'], ['chest', 'iron_chestplate'], ['legs', 'iron_leggings'], ['feet', 'iron_boots']]) {
        await cmd(`item replace entity ${who} armor.${slot} with minecraft:${item}`)
      }
    }
  }

  // A head item stops undead burning in daylight without adding armor.
  // Custom NBT skips spawn finalisation, so skeletons need their bow given here.
  const BOW = new Set(['skeleton', 'stray', 'bogged'])
  const nbt = (type) => `{equipment:{head:{id:"minecraft:stone_button",count:1}${BOW.has(type) ? ',mainhand:{id:"minecraft:bow",count:1}' : ''}},PersistenceRequired:1b,Tags:["cb"]}`
  async function summon(type, dx, dz) {
    const before = await count('@e[tag=cb]')
    await cmd(`summon minecraft:${type} ${a.x + dx} ${a.y} ${a.z + dz} ${nbt(type)}`)
    if ((await count('@e[tag=cb]')) <= before) throw new Error(`summon ${type} failed`)
  }
  const clearMobs = async () => {
    await cmd('kill @e[tag=cb]')
    await cmd(`kill @e[type=!player,x=${a.x - 14},y=${a.y - 3},z=${a.z - 14},dx=28,dy=12,dz=28]`)
  }

  // Order the bot to fight whatever hostile is nearest whenever it is idle.
  // Same driver for the old and new code, so results compare.
  let driving = false
  async function driver() {
    while (driving) {
      try {
        const s = await bot.state()
        if (!s.combat?.target && s.nearby?.some((e) => e.hostile && e.dist < 20)) {
          const r = await bot.act('fight_group', { radius: 20 })
          if (!r.ok) await bot.act('fight', { target: 'nearest_hostile' })
        }
      } catch {}
      await sleep(400)
    }
  }

  // Use the duel action when it exists, else the generic fight action.
  async function orderDuel(b, target) {
    const r = await b.act('duel', { target }).catch(() => ({ ok: false }))
    if (!r.ok) await b.act('fight', { target })
  }

  async function scenario(name, fn) {
    if (process.env.ONLY && !process.env.ONLY.split(',').some((p) => name.startsWith(p))) return
    const t0 = Date.now()
    try {
      report[name] = { ...(await fn()), ms: Date.now() - t0 }
    } catch (err) {
      report[name] = { pass: false, error: err.message, ms: Date.now() - t0 }
    }
    console.log(name, JSON.stringify(report[name]))
  }

  async function prepMobFight() {
    await clearMobs()
    await resetPlayer(NAME, a)
    await gear(NAME)
    await cmd(`difficulty normal`)
    await sleep(1500)
    await resetScores()
  }

  // Fight one mob type, `n` times in a row, one at a time.
  async function oneByOne(type, n, dist, timeoutMs) {
    n = Number(process.env.N ?? n)
    await prepMobFight()
    const per = []
    driving = true
    driver()
    for (let i = 0; i < n; i++) {
      // Fresh body and gear for every mob, so a death does not leave us bare-handed.
      await resetPlayer(NAME, a)
      await gear(NAME)
      await sleep(1200)
      const d0 = await score('cb_dmg')
      const death0 = await score('cb_death')
      const k0 = await score('cb_kcreep')
      await summon(type, dist, 0)
      const t0 = Date.now()
      while (Date.now() - t0 < timeoutMs && (await count('@e[tag=cb]')) > 0) await sleep(200)
      const left = await count('@e[tag=cb]')
      const row = {
        killed: left === 0,
        hpLost: ((await score('cb_dmg')) - d0) / 10,
        died: (await score('cb_death')) > death0,
        secs: +((Date.now() - t0) / 1000).toFixed(1),
      }
      if (type === 'creeper') row.exploded = left === 0 && (await score('cb_kcreep')) === k0
      if (row.exploded) row.killed = false
      per.push(row)
      await clearMobs()
      if (row.died) await sleep(2500)
    }
    driving = false
    const s = await bot.state()
    const sum = (k) => +per.reduce((t, r) => t + (r[k] === true ? 1 : typeof r[k] === 'number' ? r[k] : 0), 0).toFixed(1)
    return { kills: sum('killed'), deaths: sum('died'), hpLost: sum('hpLost'), hpPerKill: +(sum('hpLost') / Math.max(1, sum('killed'))).toFixed(2), per, combat: s.combat }
  }

  try {
    await cmd('time set day')
    await cmd('difficulty normal')
    for (const [o, c] of Object.entries(OBJ)) await cmd(`scoreboard objectives add ${o} ${c}`)
    await bot.waitConnected()
    a = await buildArena(3000, 3000)
    // Glass roof on top of the walls: spiders climb, and one escaped over them.
    // 4 blocks of headroom still allows full crit jumps.
    await cmd(`fill ${a.x - 13} ${a.y + 4} ${a.z - 13} ${a.x + 13} ${a.y + 4} ${a.z + 13} minecraft:glass`)
    await sleep(1000)

    await scenario('zombie_x3', () => oneByOne('zombie', 3, 5, 25000))
    await scenario('skeleton_x2', () => oneByOne('skeleton', 2, 10, 40000))
    await scenario('creeper_x2', async () => {
      const r = await oneByOne('creeper', 2, 6, 30000)
      r.explosions = r.per.filter((p) => p.exploded).length
      return r
    })
    await scenario('spider_x2', () => oneByOne('spider', 2, 6, 25000))

    await scenario('pack_4', async () => {
      await prepMobFight()
      await cmd(`tp ${NAME} ${a.x} ${a.y} ${a.z}`)
      await summon('zombie', 6, 3)
      await summon('skeleton', -8, 6)
      await summon('creeper', 3, -7)
      await summon('spider', -6, -5)
      driving = true
      driver()
      const t0 = Date.now()
      let creeperExploded = false
      let explosionDamage = 0
      let lastCreepers = 1
      let lastDmg = 0
      while (Date.now() - t0 < 60000 && (await count('@e[tag=cb]')) > 0) {
        const c = await count('@e[tag=cb,type=creeper]')
        if (c < lastCreepers && (await score('cb_kcreep')) === 0) {
          // Damage taken in the poll window around the blast is the blast's.
          await sleep(150)
          creeperExploded = true
          explosionDamage = ((await score('cb_dmg')) - lastDmg) / 10
        }
        lastCreepers = c
        lastDmg = await score('cb_dmg')
        if ((await score('cb_death')) > 0) break
        await sleep(200)
      }
      driving = false
      const left = await count('@e[tag=cb]')
      const s = await bot.state()
      await clearMobs()
      return { killed: 4 - left, hpLost: (await score('cb_dmg')) / 10, died: (await score('cb_death')) > 0, creeperExploded, explosionDamage, secs: +((Date.now() - t0) / 1000).toFixed(1), combat: s.combat }
    })

    // --- Duels -------------------------------------------------------------
    async function duel(label, oppName, startOpp, goOpp, stopOpp, rounds) {
      const res = []
      for (let r = 0; r < rounds; r++) {
        await clearMobs()
        await cmd(`kill @e[type=item,x=${a.x - 14},y=${a.y - 3},z=${a.z - 14},dx=28,dy=12,dz=28]`)
        // Alternate sides so spawn position does not decide the result.
        const s = r % 2 ? 1 : -1
        await resetPlayer(NAME, { x: a.x + 4 * s, y: a.y, z: a.z })
        await resetPlayer(oppName, { x: a.x - 4 * s, y: a.y, z: a.z })
        await cmd(`tp ${NAME} ${a.x + 4 * s} ${a.y} ${a.z} facing ${a.x - 4 * s} ${a.y + 1} ${a.z}`)
        await cmd(`tp ${oppName} ${a.x - 4 * s} ${a.y} ${a.z} facing ${a.x + 4 * s} ${a.y + 1} ${a.z}`)
        await gear(NAME, { armor: true })
        await gear(oppName, { armor: true })
        await sleep(1500)
        await resetScores(NAME)
        await resetScores(oppName)
        await orderDuel(bot, oppName)
        await goOpp()
        const t0 = Date.now()
        let winner = null
        while (Date.now() - t0 < 60000) {
          const dMe = await score('cb_death', NAME)
          const dOp = await score('cb_death', oppName)
          if (dMe || dOp) { winner = dMe && dOp ? 'draw' : dOp ? NAME : oppName; break }
          await sleep(150)
        }
        const secs = +((Date.now() - t0) / 1000).toFixed(1)
        await bot.act('stop', {}).catch(() => {})
        await stopOpp()
        const hpMe = await health(NAME)
        const hpOp = await health(oppName)
        if (!winner) winner = (hpMe ?? 0) > (hpOp ?? 0) ? NAME : (hpOp ?? 0) > (hpMe ?? 0) ? oppName : 'draw'
        const row = {
          winner,
          hpLeft: winner === NAME ? hpMe : winner === oppName ? hpOp : null,
          secs,
          dealt: (await score('cb_dealt', NAME)) / 10,
          taken: (await score('cb_dmg', NAME)) / 10,
          blocked: (await score('cb_block', NAME)) / 10,
          oppBlocked: (await score('cb_block', oppName)) / 10,
          oppDealt: (await score('cb_dealt', oppName)) / 10,
        }
        res.push(row)
        console.log(`  ${label} round ${r + 1}: ${JSON.stringify(row)}`)
        await sleep(2500) // respawn
      }
      // The opponent must really fight, or a win means nothing.
      if (res.reduce((t, x) => t + x.oppDealt, 0) === 0) throw new Error(`${oppName} never dealt damage`)
      const wins = res.filter((x) => x.winner === NAME).length
      const winsHp = res.filter((x) => x.winner === NAME).map((x) => x.hpLeft ?? 0)
      return {
        rounds: res.length,
        wins,
        losses: res.filter((x) => x.winner === oppName).length,
        winRate: +(wins / res.length).toFixed(2),
        avgHpLeftOnWin: winsHp.length ? +(winsHp.reduce((t, x) => t + x, 0) / winsHp.length).toFixed(1) : null,
        avgSecs: +(res.reduce((t, x) => t + x.secs, 0) / res.length).toFixed(1),
        rows: res,
      }
    }

    async function spar(opp, mode = 'pvp') {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--spar', opp, NAME, mode], { stdio: ['pipe', 'pipe', 'pipe'] })
      extra.push(() => { try { child.stdin.write('quit\n') } catch {} ; child.kill() })
      child.stdout.on('data', (d) => { if (process.env.VERBOSE) process.stdout.write(`[${opp}] ${d}`) })
      child.stderr.on('data', (d) => { if (!String(d).includes('physicTick')) process.stderr.write(`[${opp} ERR] ${d}`) })
      for (let i = 0; i < 60 && !(await cmd('list')).includes(opp); i++) await sleep(500)
      await sleep(1000)
      return child
    }

    // An axe hit on a raised shield disables it for 5 s; then the sword goes back in.
    await scenario('axe_vs_shield', async () => {
      const opp = 'Sparring2'
      const child = await spar(opp, 'turtle')
      await clearMobs()
      await resetPlayer(NAME, { x: a.x + 3, y: a.y, z: a.z })
      await resetPlayer(opp, { x: a.x - 3, y: a.y, z: a.z })
      await gear(NAME, { armor: true })
      await cmd(`give ${NAME} minecraft:iron_axe`)
      await gear(opp, { armor: true })
      await sleep(1500)
      await resetScores(NAME)
      await resetScores(opp)
      child.stdin.write('go\n')
      await sleep(1500)
      await orderDuel(bot, opp)
      const t0 = Date.now()
      while (Date.now() - t0 < 20000 && !(await score('cb_death', opp))) await sleep(250)
      await bot.act('stop', {}).catch(() => {})
      child.stdin.write('quit\n')
      const s = await bot.state()
      const r = { oppDied: (await score('cb_death', opp)) > 0, dealt: (await score('cb_dealt')) / 10, oppBlocked: (await score('cb_block', opp)) / 10, secs: +((Date.now() - t0) / 1000).toFixed(1), shieldDisables: s.combat?.shieldDisables, held: s.held }
      await sleep(500)
      await cmd(`kick ${opp} done`).catch(() => {})
      return { pass: r.oppDied && r.held === 'iron_sword', ...r }
    })

    // Low on health with a golden apple: eat it at a safe moment, then fight on.
    await scenario('gapple', async () => {
      await prepMobFight()
      await cmd(`give ${NAME} minecraft:golden_apple 2`)
      await sleep(800)
      await cmd(`damage ${NAME} 12 minecraft:generic`)
      await sleep(300)
      const hp0 = await health(NAME)
      await summon('zombie', 6, 0)
      driving = true
      driver()
      const t0 = Date.now()
      while (Date.now() - t0 < 20000 && (await count('@e[tag=cb]')) > 0) await sleep(250)
      driving = false
      const left = (await cmd(`clear ${NAME} minecraft:golden_apple 0`)).match(/(\d+)/)
      const r = { hpStart: hp0, hpEnd: await health(NAME), applesEaten: 2 - Number(left?.[1] ?? 2), zombieKilled: (await count('@e[tag=cb]')) === 0, died: (await score('cb_death')) > 0 }
      await clearMobs()
      return { pass: r.applesEaten >= 1 && r.zombieKilled && !r.died, ...r }
    })

    await scenario('duel_vs_pvp_baseline', async () => {
      const opp = 'Sparring1'
      const child = await spar(opp)
      const r = await duel('baseline', opp, null, async () => child.stdin.write('go\n'), async () => child.stdin.write('stop\n'), ROUNDS)
      child.stdin.write('quit\n')
      await sleep(500)
      await cmd(`kick ${opp} done`).catch(() => {})
      return r
    })

    await scenario('duel_mirror', async () => {
      const opp = 'CombatBot2'
      const b2 = startBot({ name: opp, control: 3093 })
      extra.push(() => b2.kill())
      await b2.waitConnected()
      await sleep(1000)
      const r = await duel('mirror', opp, null,
        async () => { await orderDuel(b2, NAME) },
        async () => { await b2.act('stop', {}).catch(() => {}) },
        Number(process.env.MIRROR_ROUNDS ?? 4))
      b2.kill()
      await cmd(`kick ${opp} done`).catch(() => {})
      return r
    })
  } finally {
    driving = false
    const brief = Object.fromEntries(Object.entries(report).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([kk]) => kk !== 'rows' && kk !== 'per'))]))
    console.log('REPORT ' + JSON.stringify(brief))
    console.log('REPORT_FULL ' + JSON.stringify(report))
    for (const f of extra) f()
    bot.kill()
    await clearMobs().catch(() => {})
    await cmd(`kick ${NAME} test done`).catch(() => {})
    await closeRcon()
    process.exit(0)
  }
}
