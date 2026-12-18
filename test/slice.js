// Vertical slice: join, kill zombies with crits, eat, totem, water clutch.
// Ground truth comes from the server over RCON. Prints a JSON report.

import { cmd, closeRcon, startBot, sleep, health, count, buildArena, resetPlayer } from './lib.js'

const NAME = 'ClaudeBot'
const report = {}
const bot = startBot({ name: NAME, control: 3071 })

async function scenario(name, fn) {
  if (process.env.ONLY && !name.startsWith(process.env.ONLY)) return
  const t0 = Date.now()
  try {
    report[name] = { ...(await fn()), ms: Date.now() - t0 }
  } catch (err) {
    report[name] = { pass: false, error: err.message, ms: Date.now() - t0 }
  }
  console.log(name, JSON.stringify(report[name]))
}

try {
  await cmd('time set day')
  await cmd('difficulty normal')
  await bot.waitConnected()
  const a = await buildArena()
  await sleep(1000)

  await scenario('join', async () => {
    const s = await bot.state()
    return { pass: s.health > 0, pos: s.position }
  })

  await scenario('zombie_duel', async () => {
    await resetPlayer(NAME, a)
    await cmd(`give ${NAME} minecraft:iron_sword`)
    await sleep(1500)
    await cmd(`kill @e[type=zombie]`)
    let kills = 0
    let hpLost = 0
    for (let i = 0; i < 3; i++) {
      await cmd(`effect give ${NAME} minecraft:instant_health 1 10`)
      await sleep(500)
      const hp0 = await health(NAME)
      await cmd(`summon minecraft:zombie ${a.x + 5} ${a.y} ${a.z} {Tags:["t"],PersistenceRequired:1b}`)
      const end = Date.now() + 20000
      while (Date.now() < end && (await count('@e[tag=t]')) > 0) await sleep(250)
      if ((await count('@e[tag=t]')) === 0) kills++
      hpLost += hp0 - (await health(NAME))
      await cmd('kill @e[tag=t]')
    }
    const s = await bot.state()
    return { pass: kills === 3, kills, hpLost: +hpLost.toFixed(1), combat: s.combat }
  })

  await scenario('eat', async () => {
    await resetPlayer(NAME, a)
    await cmd(`give ${NAME} minecraft:cooked_beef 8`)
    await cmd(`effect give ${NAME} minecraft:hunger 4 255`)
    await sleep(4500)
    const before = (await bot.state()).food
    await sleep(6000)
    const s = await bot.state()
    return { pass: s.survival.meals > 0 && s.food > before, foodBefore: before, foodAfter: s.food, meals: s.survival.meals }
  })

  await scenario('totem', async () => {
    await resetPlayer(NAME, a)
    await cmd(`give ${NAME} minecraft:totem_of_undying`)
    await sleep(2000)
    const s = await bot.state()
    return { pass: s.offhand === 'totem_of_undying', offhand: s.offhand }
  })

  for (const h of (process.env.HEIGHTS ?? '5,8,12,20,35,60,110').split(',').map(Number)) {
    await scenario(`clutch_${h}`, async () => {
      await resetPlayer(NAME, a)
      await cmd(`give ${NAME} minecraft:water_bucket`)
      await sleep(1500)
      if (process.env.DEBUG_CLUTCH) console.log('server slot', await cmd(`data get entity ${NAME} SelectedItemSlot`), (await cmd(`data get entity ${NAME} Inventory`)).replace(/.*data: /, ''), 'client held', (await bot.state()).held)
      await cmd('scoreboard objectives add dmg minecraft.custom:minecraft.damage_taken')
      await cmd(`scoreboard players set ${NAME} dmg 0`)
      await cmd(`tp ${NAME} ${a.x + 3} ${a.y + h} ${a.z + 3}`)
      await sleep(Math.max(3000, h * 80) + 2500)
      const dmg = Number(((await cmd(`scoreboard players get ${NAME} dmg`)).match(/has (\d+)/) ?? [0, -1])[1]) / 10
      const s = await bot.state()
      return { pass: dmg === 0, damageTaken: dmg, gotBucketBack: s.inventory.some((i) => i.startsWith('water_bucket')) }
    })
  }
} finally {
  console.log('REPORT ' + JSON.stringify(report))
  bot.kill()
  await cmd(`kick ${NAME} test done`).catch(() => {})
  await closeRcon()
  process.exit(0)
}
