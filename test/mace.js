// Mace benchmark. Damage comes from the server over RCON (the target's Health
// before and after), survival from the deathCount and damage_taken scoreboards,
// never from the bot's own counters. The bot's own fall estimate is only used
// to say what the wiki formula predicts for that hit.
//
//   node test/mace.js                  all scenarios, prints "REPORT {json}"
//   ONLY=height,stun node test/mace.js  scenarios whose name starts with these
//   ROUNDS=3 node test/mace.js          repeats per scenario (default 6)
//
// Arena: buildArena(5000, 5000) at y=200, open sky above for dives.

import mineflayer from 'mineflayer'
import { cmd, closeRcon, startBot, sleep, buildArena, resetPlayer, SERVER } from './lib.js'
import { maceHitDamage, smashBonus } from '../src/reflex/mace.js'

const NAME = 'MaceBot'
const DUMMY = 'MaceDummy'
const ROUNDS = Number(process.env.ROUNDS ?? 6)
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null
const report = {}
const bot = startBot({ name: NAME, control: 3111 })
let a
let dummy = null // in-process mineflayer player used as a target
let dummyMode = 'idle' // idle | turtle (shield up, facing MaceBot)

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

// Last "<number>f" in the reply: RCON replies can arrive glued to an earlier one.
const num = (r) => { const m = [...r.matchAll(/(-?[\d.]+(?:E-?\d+)?)[fd]\b/g)]; return m.length ? Number(m[m.length - 1][1]) : NaN }
// Only accept a reply that names this player and objective (RCON replies have
// come back glued to other replies); retry otherwise. A player with no score
// yet reads as 0.
async function score(obj, who = NAME) {
  const re = new RegExp(`${who} has (-?\\d+) \\[${obj}\\]`)
  for (let i = 0; i < 4; i++) {
    const r = await cmd(`scoreboard players get ${who} ${obj}`)
    const m = r.match(re)
    if (m) return Number(m[1])
    if (/has no score|Can't get value/i.test(r)) return 0
    await sleep(50)
  }
  throw new Error(`no ${obj} score for ${who}`)
}
async function act(action, args) {
  const r = await bot.act(action, args)
  if (!r.ok) throw new Error(`${action}: ${r.error}`)
  return r.result
}
let lastSeq = 0
async function drainEvents() {
  const ev = await bot.api(`/events?since=${lastSeq}`)
  if (ev.length) lastSeq = ev[ev.length - 1].seq
  return ev
}
// Wait for the running task to end; return its parsed result (JSON in "done: name (json)").
async function waitTask(ms = 30000) {
  const end = Date.now() + ms
  await sleep(200)
  let out = null
  while (Date.now() < end) {
    for (const e of await drainEvents()) {
      if (e.kind === 'task' && /^(done|failed): (mace_attack|elytra_strike)/.test(e.text)) {
        const m = e.text.match(/\((.*)\)$/)
        out = e.text.startsWith('failed') ? { failed: e.text } : (m ? JSON.parse(m[1]) : {})
      }
      if (process.env.VERBOSE) console.log('   ', e.kind, e.text)
    }
    if (out) return out
    await sleep(200)
  }
  await act('stop')
  return { failed: 'timeout' }
}

// ---- targets ------------------------------------------------------------
// A still zombie: no AI, no armor (unless asked), 1024 health, no sun burn.
let ztag = 'mz0'
let zn = 0
async function zombieDummy({ dx = 0, dz = 2.5, armor = 0, health = 1024, ai = false, extra = '' } = {}) {
  await cmd('kill @e[tag=mtest]')
  await sleep(1300) // a killed mob stays (dying) for 20 ticks
  ztag = `mz${++zn}`
  const armorTag = armor ? `,equipment:{head:{id:"minecraft:diamond_helmet",count:1},chest:{id:"minecraft:diamond_chestplate",count:1},legs:{id:"minecraft:diamond_leggings",count:1},feet:{id:"minecraft:diamond_boots",count:1}},drop_chances:{head:0f,chest:0f,legs:0f,feet:0f}` : ',equipment:{head:{id:"minecraft:stone_button",count:1}}'
  const attrs = `attributes:[{id:"minecraft:max_health",base:${health}}${armor ? '' : ',{id:"minecraft:armor",base:0}'}]`
  await cmd(`summon minecraft:zombie ${a.x + 0.5 + dx} ${a.y} ${a.z + 0.5 + dz} {NoAI:${ai ? 0 : 1}b,Silent:1b,PersistenceRequired:1b,Tags:["mtest","${ztag}"],CustomName:"${ztag}",active_effects:[{id:"minecraft:fire_resistance",duration:-1,amplifier:0}],${attrs},Health:${health}f${armorTag}${extra}}`)
  await sleep(600)
}
const zombieHp = async () => {
  // The zombie's CustomName is its tag, so the reply names it: check that.
  for (let i = 0; i < 4; i++) {
    const r = await cmd(`data get entity @e[tag=${ztag},limit=1] Health`)
    if (process.env.DEBUGHP) console.log('   hp', ztag, r)
    const m = r.match(new RegExp(`${ztag} has the following entity data: (-?[\\d.]+(?:E-?\\d+)?)f`))
    if (m) return Number(m[1])
    await sleep(50)
  }
  return NaN
}
// A player regenerates (full food) between the hit and the read, so for the
// dummy player we use its damage_taken stat (tenths of HP) instead of Health.
const dummyHp = async () => -(await score('mc_dmg', DUMMY)) / 10

async function spawnDummy() {
  if (dummy) return
  dummy = mineflayer.createBot({ host: SERVER.host, port: SERVER.port, username: DUMMY, version: '1.21.11', auth: 'offline' })
  await new Promise((r, j) => { dummy.once('spawn', r); dummy.once('error', j) })
  let n = 0
  // The server puts the shield on cooldown when an axe disables it.
  dummy._client.on('set_cooldown', (p) => { if (String(p.cooldownGroup ?? p.itemID ?? '').includes('shield') || p.cooldownTicks >= 90) dummy.disables = (dummy.disables ?? 0) + 1 })
  // At each MaceBot swing: was our shield up (server flag) and did it face it?
  dummy.on('entitySwingArm', (e) => {
    if (e.username !== NAME || !dummy.entity) return
    const using = (Number(dummy.entity.metadata?.[8] ?? 0) & 1) === 1
    const fx = -Math.sin(dummy.entity.yaw)
    const fz = -Math.cos(dummy.entity.yaw)
    const dx = e.position.x - dummy.entity.position.x
    const dz = e.position.z - dummy.entity.position.z
    const ang = Math.acos(Math.max(-1, Math.min(1, (fx * dx + fz * dz) / (Math.hypot(dx, dz) || 1)))) * 180 / Math.PI
    dummy.swings = [...(dummy.swings ?? []), { using, angle: Math.round(ang), dy: +(e.position.y - dummy.entity.position.y).toFixed(1) }]
  })
  dummy.on('physicsTick', () => {
    if (dummyMode !== 'turtle' || !dummy.entity) return
    const t = dummy.players[NAME]?.entity
    if (t) dummy.lookAt(t.position.offset(0, 1.6, 0), true)
    // Raise once and hold: re-using restarts the shield's 5-tick block delay.
    // Ask the server's view (living_entity_flags bit 0), not mineflayer's flag.
    const using = (Number(dummy.entity.metadata?.[8] ?? 0) & 1) === 1
    if (!using && n++ % 4 === 0) { dummy.deactivateItem(); dummy.activateItem(true) }
  })
}
async function resetDummy({ shield = false } = {}) {
  dummyMode = 'idle'
  dummy.deactivateItem()
  await resetPlayer(DUMMY, { x: a.x + 0.5, y: a.y, z: a.z + 2.5 })
  await cmd(`attribute ${DUMMY} minecraft:max_health base set 1024`)
  await cmd(`effect give ${DUMMY} minecraft:instant_health 1 8 true`)
  await cmd(`scoreboard players set ${DUMMY} mc_dmg 0`)
  await cmd(`effect give ${DUMMY} minecraft:resistance 1 0 true`) // clears nothing; keeps effect list predictable
  await cmd(`effect clear ${DUMMY} minecraft:resistance`)
  if (shield) await cmd(`item replace entity ${DUMMY} weapon.offhand with minecraft:shield`)
  await sleep(600)
}

// ---- our bot --------------------------------------------------------------
async function kit(items) {
  await cmd(`clear ${NAME}`)
  let slot = 0
  for (const it of items) {
    if (it.startsWith('chest:')) await cmd(`item replace entity ${NAME} armor.chest with minecraft:${it.slice(6)}`)
    else await cmd(`item replace entity ${NAME} hotbar.${slot++} with minecraft:${it}`)
  }
  await sleep(400)
}
async function freshBot(items, pos = { x: a.x + 0.5, y: a.y, z: a.z + 0.5 }) {
  await act('stop').catch(() => {})
  await resetPlayer(NAME, pos)
  await kit(items)
  await cmd(`scoreboard players set ${NAME} mc_dmg 0`)
  await cmd(`scoreboard players set ${NAME} mc_fall 0`)
  await sleep(200)
  await act('equip', { item: items[0].split(/[ [:]/)[0] }) // hold it, so it charges
  await sleep(2400) // full attack charge on whatever is held (the mace needs 1.7 s)
  await drainEvents()
}
const deaths = () => score('mc_death')
const taken = async () => (await score('mc_dmg')) / 10

const mean = (xs) => (xs.length ? +(xs.reduce((s, x) => s + x, 0) / xs.length).toFixed(2) : null)
function summary(rows) {
  const hits = rows.filter((r) => r.dealt > 0.01)
  return {
    rounds: rows.length,
    hits: hits.length,
    hitRate: +(hits.length / Math.max(1, rows.length)).toFixed(2),
    meanDealt: mean(hits.map((r) => r.dealt)),
    survived: rows.filter((r) => !r.died).length,
    meanTaken: mean(rows.map((r) => r.taken)),
  }
}

try {
  await cmd('time set day')
  await cmd('scoreboard objectives add mc_dmg minecraft.custom:minecraft.damage_taken')
  await cmd('scoreboard objectives add mc_death deathCount')
  await cmd('scoreboard objectives add mc_block minecraft.custom:minecraft.damage_blocked_by_shield')
  // Blocks the server counted for each landing (only falls of 2+ blocks).
  await cmd('scoreboard objectives add mc_fall minecraft.custom:minecraft.fall_one_cm')
  await bot.waitConnected()
  // Load the arena chunks first, then move the bot there (a tp into unloaded
  // chunks makes the server wait for the load inside one tick).
  await cmd('forceload add 4986 4986 5014 5014')
  await sleep(1500)
  await cmd(`effect give ${NAME} minecraft:slow_falling 15 0 true`)
  await cmd(`tp ${NAME} 5000 260 5000`)
  a = await buildArena(5000, 5000, 12, 200)
  // Lit floor: at night, husks spawned on the dark stone and hit the bot.
  await cmd(`fill ${a.x - 12} ${a.y - 1} ${a.z - 12} ${a.x + 12} ${a.y - 1} ${a.z + 12} minecraft:sea_lantern`)
  await cmd(`kill @e[type=!player,tag=!mtest,x=${a.x},y=${a.y},z=${a.z},distance=..24]`)
  await sleep(1000)
  await act('set_combat', { autoDefend: false })

  // ---- 1. smash damage vs fall height (formula check) ----------------------
  // Dropped from height H next to an unarmored 1024-hp zombie, mace only.
  await scenario('height', async () => {
    const rows = []
    for (const H of (process.env.HEIGHTS ?? '2.5,3,5,8,12,20,30').split(',').map(Number)) {
      for (let i = 0; i < Math.max(2, Math.ceil(ROUNDS / 2)); i++) {
        await freshBot(['mace'])
        await zombieDummy()
        const before = await zombieHp()
        const d0 = await deaths()
        await cmd(`tp ${NAME} ${a.x + 0.5} ${a.y + H} ${a.z + 0.5}`)
        await sleep(100)
        await act('mace_attack', { target: 'zombie', method: 'drop' })
        const r = (await waitTask(15000))
        const res = Array.isArray(r) ? r[0] : r
        await sleep(800)
        const dealt = +(before - (await zombieHp())).toFixed(2)
        const fall = res?.fall ?? 0
        rows.push({ H, fall, dealt, predicted: +maceHitDamage({ fall }).toFixed(2), confirmed: !!res?.confirmed, died: (await deaths()) > d0, taken: await taken(), landedFall: (await score('mc_fall')) / 100 })
      }
    }
    const err = rows.filter((r) => r.dealt > 0).map((r) => Math.abs(r.dealt - r.predicted))
    return { ...summary(rows), maxAbsErrorVsFormula: err.length ? +Math.max(...err).toFixed(2) : null, rows }
  })

  // ---- 2. attribute swap: charged sword switched to the mace in the hit tick
  await scenario('swap', async () => {
    const rows = []
    for (const held of [['mace'], ['netherite_sword', 'mace']]) {
      for (let i = 0; i < 2; i++) {
        await freshBot(held)
        await zombieDummy()
        const before = await zombieHp()
        await cmd(`tp ${NAME} ${a.x + 0.5} ${a.y + 6} ${a.z + 0.5}`)
        await sleep(100)
        await act('mace_attack', { target: 'zombie', method: 'drop' })
        const res = [].concat(await waitTask(15000))[0]
        await sleep(800)
        const dealt = +(before - (await zombieHp())).toFixed(2)
        rows.push({ held: held[0], heldAtHit: res?.held, charge: res?.charge, fall: res?.fall, dealt, predMace: +maceHitDamage({ fall: res?.fall ?? 0 }).toFixed(2), predSwordAttr: +maceHitDamage({ fall: res?.fall ?? 0, baseAttr: 8 }).toFixed(2) })
      }
    }
    return { rows }
  })

  // ---- 2b. is the smash bonus scaled by the attack charge? ----------------
  // Switch to the mace right before the drop: the hit lands at part charge.
  // Unscaled bonus (what Player.attack does): 6*(0.2+0.8c^2) + bonus, no crit.
  // Scaled alternative, to refute: (6 + bonus) * (0.2+0.8c^2).
  await scenario('charge', async () => {
    const rows = []
    for (let i = 0; i < 4; i++) {
      await freshBot(['stick', 'mace'])
      await zombieDummy()
      const before = await zombieHp()
      await act('equip', { item: 'stick' })
      await sleep(1000)
      await cmd(`tp ${NAME} ${a.x + 0.5} ${a.y + 3 + 2 * i} ${a.z + 0.5}`)
      await act('equip', { item: 'mace' })
      await act('mace_attack', { target: 'zombie', method: 'drop' })
      const res = [].concat(await waitTask(15000))[0]
      await sleep(800)
      const c = res?.charge ?? 0
      const scale = 0.2 + 0.8 * c * c
      const bonus = smashBonus(res?.fall ?? 0)
      rows.push({ reason: res?.reason ?? res?.failed, fall: res?.fall, charge: +c.toFixed(3), dealt: +(before - (await zombieHp())).toFixed(2), predUnscaledBonus: +maceHitDamage({ fall: res?.fall ?? 0, charge: c }).toFixed(2), predScaledBonus: +((6 + bonus) * scale * (c > 0.9 ? 1.5 : 1)).toFixed(2) })
    }
    return { rows }
  })

  // ---- 3. wind-charge smash from the ground -------------------------------
  await scenario('wind', async () => {
    const rows = []
    for (let i = 0; i < ROUNDS; i++) {
      await freshBot(['netherite_sword', 'mace', 'wind_charge 16'])
      await zombieDummy({ dz: 2 })
      const before = await zombieHp()
      const d0 = await deaths()
      await act('mace_attack', { target: 'zombie', method: 'wind' })
      const res = [].concat(await waitTask(15000))[0]
      await sleep(800)
      rows.push({ fall: res?.fall, dealt: +(before - (await zombieHp())).toFixed(2), predicted: +maceHitDamage({ fall: res?.fall ?? 0, baseAttr: 8 }).toFixed(2), reason: res?.reason ?? res?.failed, died: (await deaths()) > d0, taken: await taken() })
    }
    return { ...summary(rows), rows }
  })

  // ---- 4. stun slam vs a player holding a shield up -------------------------
  await scenario('stun', async () => {
    await spawnDummy()
    const rows = []
    for (const [stun, shield] of [[false, true], [true, true], ['auto', true], ['auto', false]]) {
      for (let i = 0; i < (stun === 'auto' ? Math.ceil(ROUNDS / 2) : ROUNDS); i++) {
        await resetDummy({ shield })
        await freshBot(['netherite_sword', 'mace', 'diamond_axe', 'wind_charge 16'])
        await cmd(`scoreboard players set ${DUMMY} mc_block 0`)
        dummy.disables = 0
        dummy.swings = []
        dummyMode = 'turtle'
        await sleep(1000) // shield up and working (5-tick delay)
        const before = await dummyHp()
        const d0 = await deaths()
        // Drop from 6 blocks, 1 block in front: a wind charge at our feet would
        // also throw the dummy around, and it stands still for a clean test.
        await cmd(`tp ${NAME} ${a.x + 0.5} ${a.y + 6} ${a.z + 1.5}`)
        await act('mace_attack', { target: DUMMY, method: 'drop', stun })
        const res = [].concat(await waitTask(15000))[0]
        await sleep(800)
        const dealt = +(before - (await dummyHp())).toFixed(2)
        dummyMode = 'idle'
        // Expected for the stun: the axe hit resets our charge, so the mace does
        // 0.2 x attack damage + the full bonus, no crit.
        rows.push({ stun, shield, chose: res?.stun ? 'stun' : 'smash', held: res?.held, atSwing: dummy.swings, fall: res?.fall, dealt, blocked: (await score('mc_block', DUMMY)) / 10, shieldDisabled: dummy.disables > 0, bonus: +smashBonus(res?.fall ?? 0).toFixed(2), reason: res?.reason ?? res?.failed, died: (await deaths()) > d0, taken: await taken() })
        await sleep(5200) // the axe disables the shield for 100 ticks
      }
    }
    return {
      plainVsShield: summary(rows.filter((r) => r.stun === false)),
      stunSlam: summary(rows.filter((r) => r.stun === true)),
      autoVsShield: summary(rows.filter((r) => r.stun === 'auto' && r.shield)),
      autoNoShield: summary(rows.filter((r) => r.stun === 'auto' && !r.shield)),
      rows,
    }
  })

  // ---- 5. elytra strike -----------------------------------------------------
  async function elytraRounds(kind) {
    const rows = []
    for (let i = 0; i < ROUNDS; i++) {
      if (kind === 'player') { await spawnDummy(); await resetDummy() } else await zombieDummy({ dz: 3 })
      await freshBot(['netherite_sword', 'mace', 'firework_rocket 16', 'wind_charge 8', 'chest:elytra'])
      const before = kind === 'player' ? await dummyHp() : await zombieHp()
      const d0 = await deaths()
      await act('elytra_strike', { target: kind === 'player' ? DUMMY : 'zombie', altitude: 20 })
      // Sample the server's own fall_distance for us during the flight.
      let srvFall = 0
      let sampling = true
      const sampler = (async () => { while (sampling) { srvFall = Math.max(srvFall, num(await cmd(`data get entity ${NAME} fall_distance`)) || 0); await sleep(30) } })()
      const res = await waitTask(40000)
      sampling = false
      await sampler
      await sleep(1000)
      const after = kind === 'player' ? await dummyHp() : await zombieHp()
      rows.push({ fall: res?.fall, serverMaxFall: +srvFall.toFixed(2), charge: res?.charge, dealt: +(before - after).toFixed(2), predicted: +maceHitDamage({ fall: res?.fall ?? 0, baseAttr: 8, charge: res?.charge ?? 1 }).toFixed(2), reason: res?.reason ?? res?.failed, recovery: res?.recovery, died: (await deaths()) > d0, taken: await taken() })
    }
    return { ...summary(rows), rows }
  }
  await scenario('elytra_player', () => elytraRounds('player'))
  await scenario('elytra_zombie', () => elytraRounds('zombie'))

  // ---- 5a. misses: the target vanishes mid-flight. Does the bot survive?
  await scenario('miss', async () => {
    const rows = []
    for (const kind of (process.env.MISS ?? 'elytra,elytra_jump,wind').split(',')) {
      for (let i = 0; i < Math.ceil(ROUNDS / 2); i++) {
        await zombieDummy({ dz: 3 })
        const ely = kind.startsWith('elytra')
        // elytra_jump: no wind charge, so takeoff by jump and no fall protection.
        await freshBot(kind === 'elytra' ? ['netherite_sword', 'mace', 'firework_rocket 16', 'wind_charge 8', 'chest:elytra']
          : ely ? ['netherite_sword', 'mace', 'firework_rocket 16', 'chest:elytra'] : ['netherite_sword', 'mace', 'wind_charge 16'])
        const d0 = await deaths()
        await act(ely ? 'elytra_strike' : 'mace_attack', ely ? { target: 'zombie', altitude: 20 } : { target: 'zombie', method: 'wind' })
        // Remove the target once we are well up (elytra) or just launched (wind).
        const need = ely ? 15 : 3
        for (let k = 0; k < 100; k++) {
          const y = num(await cmd(`data get entity ${NAME} Pos[1]`))
          if (y - a.y > need) break
          await sleep(50)
        }
        await cmd(`tp @e[tag=${ztag}] ${a.x + 0.5} ${a.y - 40} ${a.z + 0.5}`)
        await cmd(`kill @e[tag=${ztag}]`)
        const res = [].concat(await waitTask(40000))[0]
        await sleep(1000)
        await sleep(2000) // make sure we are down
        const hp = num(await cmd(`data get entity ${NAME} Health`))
        const y = num(await cmd(`data get entity ${NAME} Pos[1]`))
        rows.push({ kind, reason: res?.reason ?? res?.failed, recovery: res?.recovery, died: (await deaths()) > d0, taken: await taken(), hp, yAboveFloor: +(y - a.y).toFixed(2) })
      }
    }
    const by = (k) => { const x = rows.filter((r) => r.kind === k); return { rounds: x.length, survived: x.filter((r) => !r.died).length, meanTaken: mean(x.map((r) => r.taken)) } }
    return { elytra: by('elytra'), elytraJump: by('elytra_jump'), wind: by('wind'), rows }
  })

  // ---- 5b. pillar method (no wind charges): 3 blocks up next to it, step off
  await scenario('pillar', async () => {
    const rows = []
    for (let i = 0; i < Math.ceil(ROUNDS / 2); i++) {
      await freshBot(['netherite_sword', 'mace', 'dirt 16'])
      await cmd(`fill ${a.x - 6} ${a.y} ${a.z - 6} ${a.x + 6} ${a.y + 5} ${a.z + 6} minecraft:air`)
      await zombieDummy({ dz: 3 })
      const before = await zombieHp()
      const d0 = await deaths()
      await act('mace_attack', { target: 'zombie', method: 'pillar' })
      const res = [].concat(await waitTask(30000))[0]
      await sleep(800)
      rows.push({ fall: res?.fall, dealt: +(before - (await zombieHp())).toFixed(2), predicted: +maceHitDamage({ fall: res?.fall ?? 0, baseAttr: 8 }).toFixed(2), reason: res?.reason ?? res?.failed, died: (await deaths()) > d0, taken: await taken() })
    }
    await cmd(`fill ${a.x - 6} ${a.y} ${a.z - 6} ${a.x + 6} ${a.y + 5} ${a.z + 6} minecraft:air`)
    return { ...summary(rows), rows }
  })

  // ---- 5c. the combat hook turns on and off without errors
  // ---- 5c. jump method: no smash, only a jump crit with the sword's numbers.
  await scenario('jump', async () => {
    const rows = []
    for (let i = 0; i < Math.ceil(ROUNDS / 2); i++) {
      await freshBot(['netherite_sword', 'mace'])
      await zombieDummy({ dz: 3 })
      const before = await zombieHp()
      const d0 = await deaths()
      await act('mace_attack', { target: 'zombie', method: 'jump' })
      const res = [].concat(await waitTask(15000))[0]
      await sleep(800)
      rows.push({ heldAtHit: res?.held, charge: res?.charge, fall: res?.fall, dealt: +(before - (await zombieHp())).toFixed(2), fullCrit: 12, struck: !!res?.struck, reason: res?.reason ?? res?.failed, died: (await deaths()) > d0, taken: await taken() })
    }
    return { rows }
  })

  await scenario('hook', async () => {
    const on = await act('set_mace', { hookCombat: true })
    const off = await act('set_mace', { hookCombat: false })
    return { pass: on.hookCombat === true && off.hookCombat === false }
  })

  // ---- 6. a real zombie (AI on, 20 hp, natural armor 2): kill it ----------
  await scenario('zombie', async () => {
    const rows = []
    for (let i = 0; i < ROUNDS; i++) {
      await freshBot(['netherite_sword', 'mace', 'wind_charge 16'])
      await zombieDummy({ dz: 4, health: 20, ai: true, armor: 0, extra: '' })
      await cmd(`attribute @e[tag=${ztag},limit=1] minecraft:armor base set 2`)
      const d0 = await deaths()
      const t0 = Date.now()
      await act('mace_attack', { target: 'zombie', method: 'wind', rounds: 3 })
      const res = await waitTask(30000)
      await sleep(800)
      const alive = (await cmd('execute if entity @e[tag=mtest]')).includes('passed')
      rows.push({ killed: !alive, strikes: [].concat(res).length, falls: [].concat(res).map((r) => r?.fall), secs: +((Date.now() - t0) / 1000).toFixed(1), died: (await deaths()) > d0, taken: await taken() })
      await cmd('kill @e[tag=mtest]')
    }
    return { kills: rows.filter((r) => r.killed).length, rounds: rows.length, survived: rows.filter((r) => !r.died).length, meanTaken: mean(rows.map((r) => r.taken)), rows }
  })

  // ---- 7. enchantments: Density V (unarmored), Breach IV (diamond armor) ----
  await scenario('ench', async () => {
    const rows = []
    for (const [label, item, armor] of [['plain_vs_armor', 'mace', 1], ['breach4_vs_armor', 'mace[enchantments={breach:4}]', 1], ['density5', 'mace[enchantments={density:5}]', 0]]) {
      for (let i = 0; i < 2; i++) {
        await freshBot([item])
        await zombieDummy({ armor })
        const before = await zombieHp()
        await cmd(`tp ${NAME} ${a.x + 0.5} ${a.y + 8} ${a.z + 0.5}`)
        await sleep(100)
        await act('mace_attack', { target: 'zombie', method: 'drop' })
        const res = [].concat(await waitTask(15000))[0]
        await sleep(800)
        rows.push({ label, charge: res?.charge, fall: res?.fall, dealt: +(before - (await zombieHp())).toFixed(2), rawPredicted: +maceHitDamage({ fall: res?.fall ?? 0, density: label === 'density5' ? 5 : 0 }).toFixed(2) })
      }
    }
    return { rows }
  })
} catch (err) {
  console.log('fatal', err.message)
} finally {
  await cmd('kill @e[tag=mtest]').catch(() => {})
  try { dummy?.quit() } catch {}
  bot.kill()
  console.log('REPORT', JSON.stringify(report))
  await closeRcon()
  process.exit(0)
}
