// The path follower must walk again after the bot was moved far away in the
// middle of a dig (see src/lib/survival/path.js, 6).
// Usage: node test/digstuck.js        with the patch
//        PATCH=0 node test/digstuck.js  the plain library: gets stuck
import mineflayer from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import { cmd, closeRcon, sleep, buildArena } from './lib.js'
import { patchPathfinder } from '../src/lib/survival/path.js'

const { pathfinder, Movements, goals } = pathfinderPkg
const NAME = 'DigBot'
const bot = mineflayer.createBot({ host: '127.0.0.1', port: Number(process.env.MC_PORT ?? 25570), username: NAME, version: '1.21.11' })
bot.loadPlugin(pathfinder)
await new Promise((resolve) => bot.once('spawn', resolve))
if (process.env.PATCH !== '0') patchPathfinder({ bot, log: console.log })
await cmd(`gamemode survival ${NAME}`)
const a = await buildArena(5000, 5000)
const b = await buildArena(5600, 5000)
const N = Number(process.env.N ?? 5)
let stuck = 0
for (let i = 0; i < N; i++) {
  // a closed stone box: the only way out is to dig, by hand, 7.5 s a block
  await cmd(`fill ${a.x - 2} ${a.y} ${a.z - 2} ${a.x + 2} ${a.y + 3} ${a.z + 2} minecraft:stone`)
  await cmd(`fill ${a.x} ${a.y} ${a.z} ${a.x} ${a.y + 1} ${a.z} minecraft:air`)
  await cmd(`clear ${NAME}`)
  await cmd(`tp ${NAME} ${a.x}.5 ${a.y} ${a.z}.5`)
  await sleep(2000)
  bot.pathfinder.setMovements(new Movements(bot))
  bot.pathfinder.setGoal(new goals.GoalBlock(a.x + 5, a.y, a.z))
  const t0 = Date.now()
  while (!bot.targetDigBlock && Date.now() - t0 < 10000) await sleep(50)
  const dug = !!bot.targetDigBlock
  await sleep(1000)
  await cmd(`tp ${NAME} ${b.x}.5 ${b.y} ${b.z}.5`)
  await sleep(9000) // the dig would have been done by now
  bot.pathfinder.setGoal(new goals.GoalBlock(b.x + 5, b.y, b.z))
  await sleep(6000)
  const p = bot.entity.position
  const ok = dug && Math.hypot(p.x - (b.x + 5.5), p.z - (b.z + 0.5)) < 1
  if (!ok) stuck++
  console.log(`round ${i + 1}: ${!dug ? 'never dug' : ok ? 'walked on' : 'STUCK'} at ${p.floored()}, mining ${bot.pathfinder.isMining()}`)
  bot.pathfinder.setGoal(null)
  bot.clearControlStates()
}
console.log(`digstuck ${JSON.stringify({ pass: !stuck, stuck, runs: N })}`)
bot.quit()
await closeRcon()
process.exit(0)
