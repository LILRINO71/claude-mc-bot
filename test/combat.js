// Combat benchmark. Every number comes from the server over RCON (scoreboards,
// entity counts, health), never from the bot's own logs.
//
//   node test/combat.js                 all scenarios, prints "REPORT {json}"
//   ONLY=duel node test/combat.js       scenarios whose name starts with "duel"
//   ROUNDS=4 node test/combat.js        duel rounds (default 10)
//   OLD_DIR=path ONLY=duel_mirror node test/combat.js   mirror duels against another checkout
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
  // The library loses the knockback the server sends: he stood like a rock after
  // every hit, which no player can. SPAR_ROCK=1 brings that back.
  if (!process.env.SPAR_ROCK) (await import('../src/reflex/hands.js')).realKnockback(bot)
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
  const bot = startBot({ name: NAME, control: Number(process.env.CONTROL ?? 3091) })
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
  async function gear(who, { armor = false, shield = true, weapon = 'iron_sword' } = {}) {
    await cmd(`item replace entity ${who} weapon.mainhand with minecraft:${weapon}`)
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

  // Creeper blasts that hit us: the server's damage_event names the creeper as
  // the source, and a creeper can only hurt by exploding. Counted by the bot
  // from that packet (combat.stats.blastHits / blastDamage).
  const blasts = async () => { const c = (await bot.state()).combat ?? {}; return { hits: c.blastHits ?? 0, dmg: c.blastDamage ?? 0 } }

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
      const bb = await blasts()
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
      if (type === 'creeper') { row.exploded = left === 0 && (await score('cb_kcreep')) === k0; const b = await blasts(); row.blastHits = b.hits - bb.hits; row.blastDamage = +(b.dmg - bb.dmg).toFixed(1) }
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
    // No room to run: the closed end of a tunnel, one wide, with cobblestone.
    await scenario('creeper_tunnel', async () => {
      const rows = []
      for (let i = 0; i < Number(process.env.TUNNELS ?? 5); i++) {
        const tz = a.z + 8
        await cmd(`fill ${a.x - 6} ${a.y - 1} ${tz - 1} ${a.x + 6} ${a.y + 2} ${tz + 1} minecraft:stone`)
        await cmd(`fill ${a.x - 4} ${a.y} ${tz} ${a.x - 1} ${a.y + 1} ${tz} minecraft:air`)
        await prepMobFight()
        await cmd(`clear ${NAME}`)
        await cmd(`give ${NAME} minecraft:stone_sword`)
        await cmd(`give ${NAME} minecraft:cobblestone 16`)
        await cmd(`tp ${NAME} ${a.x - 3.5} ${a.y} ${tz + 0.5}`)
        await sleep(800)
        const death0 = await score('cb_death')
        const d0 = await score('cb_dmg')
        await cmd(`summon minecraft:creeper ${a.x - 0.8} ${a.y} ${tz + 0.5} {Tags:["cb"]}`)
        await sleep(10000)
        rows.push({ lost: ((await score('cb_dmg')) - d0) / 10, died: (await score('cb_death')) > death0 })
        await clearMobs()
      }
      await cmd(`fill ${a.x - 6} ${a.y} ${a.z + 7} ${a.x + 6} ${a.y + 2} ${a.z + 9} minecraft:air`)
      const deaths = rows.filter((r) => r.died).length
      return { pass: !deaths, deaths, runs: rows.length, meanLost: +(rows.reduce((s, r) => s + r.lost, 0) / rows.length).toFixed(1), rows }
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
      let windowDamage = 0
      let lastDmg = 0
      const b0 = await blasts()
      let lastCreepers = 1
      // Two empty reads in a row end the fight (one RCON read came back empty once).
      let empty = 0
      while (Date.now() - t0 < 60000 && (empty = (await count('@e[tag=cb]')) > 0 ? 0 : empty + 1) < 2) {
        const c = await count('@e[tag=cb,type=creeper]')
        if (c < lastCreepers && (await score('cb_kcreep')) === 0) {
          // Gone but not killed by us: it exploded, or a skeleton arrow killed it.
          // Scoreboard damage in this poll window is the most a blast could have done.
          await sleep(150)
          creeperExploded = true
          windowDamage = ((await score('cb_dmg')) - lastDmg) / 10
        }
        lastCreepers = c
        lastDmg = await score('cb_dmg')
        if ((await score('cb_death')) > 0) break
        await sleep(200)
      }
      driving = false
      const left = await count('@e[tag=cb]')
      const s = await bot.state()
      const leftover = left ? (await cmd('data get entity @e[tag=cb,limit=1] Pos')) + ' / ' + (await cmd('execute as @e[tag=cb] run data get entity @s id')) : ''
      await clearMobs()
      return { killed: 4 - left, leftover, hpLost: (await score('cb_dmg')) / 10, died: (await score('cb_death')) > 0, creeperGoneNotByUs: creeperExploded, windowDamage, blastHits: (await blasts()).hits - b0.hits, blastDamage: +((await blasts()).dmg - b0.dmg).toFixed(1), secs: +((Date.now() - t0) / 1000).toFixed(1), combat: s.combat }
    })

    // --- Duels -------------------------------------------------------------
    // cfg goes to CombatBot through set_combat; seeds make rounds repeatable.
    async function duel(label, oppName, startOpp, goOpp, stopOpp, rounds, { cfg = {}, oppBot = null, oppWeapon } = {}) {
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
        await gear(oppName, { armor: true, weapon: oppWeapon })
        await sleep(1500)
        await resetScores(NAME)
        await resetScores(oppName)
        await bot.act('set_combat', { ...cfg, seed: 100 + r }).catch(() => {})
        if (oppBot) await oppBot.act('set_combat', { seed: 500 + r }).catch(() => {})
        const start = [await health(NAME), await health(oppName)]
        await orderDuel(bot, oppName)
        await goOpp()
        const t0 = Date.now()
        let winner = null
        // Hit chains: every rise in a side's damage_taken is one hit landed on it.
        // A chain is the run of our hits before the opponent lands one back.
        let lastMe = 0
        let lastOp = 0
        const ch = { me: 0, op: 0, maxMe: 0, maxOp: 0 }
        while (Date.now() - t0 < 60000) {
          const dMe = await score('cb_death', NAME)
          const dOp = await score('cb_death', oppName)
          const tMe = await score('cb_dmg', NAME)
          const tOp = await score('cb_dmg', oppName)
          const weHit = tOp > lastOp
          const theyHit = tMe > lastMe
          if (weHit) { ch.me++; ch.maxMe = Math.max(ch.maxMe, ch.me) }
          if (theyHit) { ch.op++; ch.maxOp = Math.max(ch.maxOp, ch.op) }
          if (weHit && !theyHit) ch.op = 0
          if (theyHit && !weHit) ch.me = 0
          if (weHit && theyHit) { ch.me = 0; ch.op = 0 }
          lastMe = tMe
          lastOp = tOp
          if (dMe || dOp) { winner = dMe && dOp ? 'draw' : dOp ? NAME : oppName; break }
          await sleep(25)
        }
        const secs = +((Date.now() - t0) / 1000).toFixed(1)
        await bot.act('stop', {}).catch(() => {})
        await stopOpp()
        const hpMe = await health(NAME)
        const hpOp = await health(oppName)
        if (!winner) winner = (hpMe ?? 0) > (hpOp ?? 0) ? NAME : (hpOp ?? 0) > (hpMe ?? 0) ? oppName : 'draw'
        const row = {
          winner,
          start,
          hpLeft: winner === NAME ? hpMe : winner === oppName ? hpOp : null,
          secs,
          dealt: (await score('cb_dealt', NAME)) / 10,
          taken: (await score('cb_dmg', NAME)) / 10,
          blocked: (await score('cb_block', NAME)) / 10,
          oppBlocked: (await score('cb_block', oppName)) / 10,
          oppDealt: (await score('cb_dealt', oppName)) / 10,
          maxChain: ch.maxMe,
          oppMaxChain: ch.maxOp,
        }
        res.push(row)
        console.log(`  ${label} round ${r + 1}: ${JSON.stringify(row)}`)
        await sleep(2500) // respawn
      }
      // The opponent must really fight, or a win means nothing.
      if (res.reduce((t, x) => t + x.oppDealt + x.blocked, 0) === 0) throw new Error(`${oppName} never hit us or our shield`)
      const wins = res.filter((x) => x.winner === NAME).length
      const winsHp = res.filter((x) => x.winner === NAME).map((x) => x.hpLeft ?? 0)
      return {
        rounds: res.length,
        wins,
        losses: res.filter((x) => x.winner === oppName).length,
        winRate: +(wins / res.length).toFixed(2),
        avgHpLeftOnWin: winsHp.length ? +(winsHp.reduce((t, x) => t + x, 0) / winsHp.length).toFixed(1) : null,
        avgSecs: +(res.reduce((t, x) => t + x.secs, 0) / res.length).toFixed(1),
        avgMaxChain: +(res.reduce((t, x) => t + x.maxChain, 0) / res.length).toFixed(2),
        bestChain: Math.max(...res.map((x) => x.maxChain)),
        oppAvgMaxChain: +(res.reduce((t, x) => t + x.oppMaxChain, 0) / res.length).toFixed(2),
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
    // fastStun=false is the old timing (wait for full charge, switch back a tick late).
    async function axeStun(fastStun, trials) {
      const opp = 'Sparring2'
      const child = await spar(opp, 'turtle')
      const rows = []
      for (let i = 0; i < trials; i++) {
        await clearMobs()
        await resetPlayer(NAME, { x: a.x + 3, y: a.y, z: a.z })
        await resetPlayer(opp, { x: a.x - 3, y: a.y, z: a.z })
        await gear(NAME, { armor: true })
        await cmd(`give ${NAME} minecraft:iron_axe`)
        await gear(opp, { armor: true })
        await sleep(1500)
        await resetScores(NAME)
        await resetScores(opp)
        await bot.act('set_combat', { fastStun, seed: 300 + i }).catch(() => {})
        child.stdin.write('go\n')
        await sleep(1500)
        await orderDuel(bot, opp)
        const t0 = Date.now()
        let tDown = null
        let hpDown = null
        let dmg1s = null
        while (Date.now() - t0 < 20000 && !(await score('cb_death', opp))) {
          if (tDown === null && (await score('cb_block', opp)) > 0) { tDown = Date.now(); hpDown = await health(opp) }
          if (tDown !== null && dmg1s === null && Date.now() - tDown >= 1000) dmg1s = +(hpDown - (await health(opp))).toFixed(2)
          await sleep(25)
        }
        const died = (await score('cb_death', opp)) > 0
        const ttk = +((Date.now() - t0) / 1000).toFixed(2)
        if (dmg1s === null && tDown !== null) dmg1s = +hpDown.toFixed(2) // died within the second
        await bot.act('stop', {}).catch(() => {})
        child.stdin.write('stop\n')
        const st = await bot.state()
        rows.push({ died, ttk: died ? ttk : null, shieldDownAt: tDown ? +((tDown - t0) / 1000).toFixed(2) : null, dmgFirst1s: dmg1s, held: st.held })
        console.log(`  stun fast=${fastStun} trial ${i + 1}: ${JSON.stringify(rows.at(-1))}`)
        await sleep(2500)
      }
      child.stdin.write('quit\n')
      await sleep(500)
      await cmd(`kick ${opp} done`).catch(() => {})
      const avg = (k) => { const v = rows.map((x) => x[k]).filter((x) => x !== null); return v.length ? +(v.reduce((t, x) => t + x, 0) / v.length).toFixed(2) : null }
      return { pass: rows.every((x) => x.died && x.held === 'iron_sword'), kills: rows.filter((x) => x.died).length, avgTtk: avg('ttk'), avgShieldDownAt: avg('shieldDownAt'), avgDmgFirst1s: avg('dmgFirst1s'), rows }
    }
    const STUN_TRIALS = Number(process.env.STUN_TRIALS ?? 3)
    if (process.env.COMPARE) await scenario('axe_vs_shield_old', () => axeStun(false, STUN_TRIALS))
    await scenario('axe_vs_shield', () => axeStun(true, STUN_TRIALS))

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

    // Three targets that hang in the air, so only arrows can reach them.
    await scenario('bow_still', async () => {
      await prepMobFight()
      const o = await buildArena(3400, 3000) // an open platform: the arena has a roof
      await cmd(`fill ${o.x - 13} ${o.y} ${o.z - 13} ${o.x + 13} ${o.y + 3} ${o.z + 13} air`)
      await cmd(`tp ${NAME} ${o.x} ${o.y} ${o.z}`)
      await cmd(`give ${NAME} minecraft:bow`)
      await cmd(`give ${NAME} minecraft:arrow 64`)
      for (const [dx, dy, dz] of [[14, 4, 0], [0, 6, 22], [-28, 8, 0]]) {
        await cmd(`summon minecraft:zombie ${o.x + dx} ${o.y + dy} ${o.z + dz} {NoAI:1b,PersistenceRequired:1b,Tags:["cb"],equipment:{head:{id:"minecraft:stone_button",count:1}}}`)
      }
      await sleep(800)
      const t0 = Date.now()
      let left
      while (Date.now() - t0 < 55000 && (left = await count('@e[tag=cb]')) > 0) {
        if (!(await bot.state()).task) await bot.act('fight', { target: 'zombie' })
        await sleep(300)
      }
      await bot.act('stop', {})
      const arrows = 64 - Number((await cmd(`clear ${NAME} minecraft:arrow 0`)).match(/(\d+)/)?.[1] ?? 0)
      const r = { killed: 3 - left, arrows, secs: +((Date.now() - t0) / 1000).toFixed(1) }
      await clearMobs()
      return { pass: r.killed === 3, ...r }
    })

    // Low on health with splash healing: throw it at our feet and win.
    await scenario('heal_potion', async () => {
      await prepMobFight()
      for (let i = 0; i < 2; i++) await cmd(`give ${NAME} minecraft:splash_potion[potion_contents={potion:"minecraft:strong_healing"}]`)
      await sleep(800)
      await cmd(`damage ${NAME} 12 minecraft:generic`)
      const hp0 = await health(NAME)
      await summon('zombie', 6, 0)
      driving = true
      driver()
      const t0 = Date.now()
      let hpMax = 0
      while (Date.now() - t0 < 20000 && (await count('@e[tag=cb]')) > 0) { hpMax = Math.max(hpMax, await health(NAME)); await sleep(200) }
      driving = false
      const left = Number((await cmd(`clear ${NAME} minecraft:splash_potion 0`)).match(/(\d+)/)?.[1] ?? 0)
      const r = { hpStart: hp0, hpMax, potionsUsed: 2 - left, zombieKilled: (await count('@e[tag=cb]')) === 0, died: (await score('cb_death')) > 0 }
      await clearMobs()
      return { pass: r.potionsUsed >= 1 && r.hpMax >= hp0 + 6 && r.zombieKilled && !r.died, ...r }
    })

    const baselineDuel = (label, cfg, oppWeapon) => async () => {
      const opp = 'Sparring1'
      const child = await spar(opp)
      const r = await duel(label, opp, null, async () => child.stdin.write('go\n'), async () => child.stdin.write('stop\n'), ROUNDS, { cfg, oppWeapon })
      child.stdin.write('quit\n')
      await sleep(500)
      await cmd(`kick ${opp} done`).catch(() => {})
      return r
    }
    if (process.env.COMPARE) await scenario('duel_vs_pvp_baseline_old', baselineDuel('baseline-old', { combo: false }))
    await scenario('duel_vs_pvp_baseline', baselineDuel('baseline', { combo: true }))

    // Its axe knocks our shield out for 5 s, so blocking alone cannot win this.
    await scenario('duel_vs_axe', baselineDuel('axe', { combo: true }, 'iron_axe'))

    const mirrorDuel = (label, cfg) => async () => {
      const opp = 'CombatBot2'
      const b2 = startBot({ name: opp, control: Number(process.env.CONTROL ?? 3091) + 2, dir: process.env.OLD_DIR })
      extra.push(() => b2.kill())
      await b2.waitConnected()
      await sleep(1000)
      const r = await duel(label, opp, null,
        async () => { await orderDuel(b2, NAME) },
        async () => { await b2.act('stop', {}).catch(() => {}) },
        Number(process.env.MIRROR_ROUNDS ?? 4), { cfg, oppBot: b2 })
      b2.kill()
      await cmd(`kick ${opp} done`).catch(() => {})
      await sleep(1500)
      return r
    }
    if (process.env.COMPARE) await scenario('duel_mirror_old', mirrorDuel('mirror-old', { combo: false }))
    await scenario('duel_mirror', mirrorDuel('mirror', { combo: true }))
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
