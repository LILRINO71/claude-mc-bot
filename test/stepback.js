// The path follower must plan again after something knocks the bot away right
// after it placed a block (see src/lib/survival/path.js, 5).
// Usage: node test/stepback.js        with the patch
//        PATCH=0 node test/stepback.js  the plain library: gets stuck
import mineflayer from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import { cmd, closeRcon, sleep, buildArena } from './lib.js'
import { patchPathfinder } from '../src/lib/survival/path.js'

const { pathfinder, Movements, goals } = pathfinderPkg
const NAME = 'StepBot'
const bot = mineflayer.createBot({ host: '127.0.0.1', port: Number(process.env.MC_PORT ?? 25570), username: NAME, version: '1.21.11' })
bot.loadPlugin(pathfinder)
await new Promise((resolve) => bot.once('spawn', resolve))
if (process.env.PATCH !== '0') patchPathfinder({ bot, log: console.log })
await cmd(`gamemode survival ${NAME}`)
const a = await buildArena(5000, 5000)
const y = a.y + 12
const N = Number(process.env.N ?? 5)
let stuck = 0
for (let i = 0; i < N; i++) {
  // a high platform with a ledge to build up to, and a lower one beside it
  await cmd(`fill ${a.x - 8} ${y - 4} ${a.z - 6} ${a.x + 8} ${y + 6} ${a.z + 6} minecraft:air`)
  await cmd(`fill ${a.x - 2} ${y - 1} ${a.z - 1} ${a.x} ${y - 1} ${a.z + 1} minecraft:stone`)
  await cmd(`fill ${a.x + 4} ${y - 1} ${a.z - 1} ${a.x + 6} ${y + 2} ${a.z + 1} minecraft:stone`)
  await cmd(`fill ${a.x - 8} ${y - 4} ${a.z - 1} ${a.x - 3} ${y - 4} ${a.z + 1} minecraft:stone`)
  await cmd(`clear ${NAME}`)
  await cmd(`give ${NAME} minecraft:cobblestone 64`)
  await cmd(`tp ${NAME} ${a.x - 0.5} ${y} ${a.z + 0.5}`)
  await sleep(1500)
  const m = new Movements(bot)
  m.canDig = false
  m.allow1by1towers = false // only then it builds steps
  m.scafoldingBlocks = [bot.registry.itemsByName.cobblestone.id]
  bot.pathfinder.setMovements(m)
  // Knock it down to the lower platform right after a block that it wants to
  // step back from: the follower clones returnPos at that moment.
  let placed = 0
  let hit
  const knocked = new Promise((resolve) => { hit = resolve })
  const watch = (r) => {
    for (const n of r.path) {
      for (const q of n.toPlace) {
        if (!q.returnPos) continue
        const clone = q.returnPos.clone
        q.returnPos.clone = function () {
          if (++placed === 1) {
            bot.entity.position.set(a.x - 6.5, y - 3, a.z + 0.5)
            cmd(`tp ${NAME} ${a.x - 6.5} ${y - 3} ${a.z + 0.5}`).then(hit)
          }
          return clone.call(q.returnPos)
        }
      }
    }
  }
  bot.on('path_update', watch)
  bot.pathfinder.setGoal(new goals.GoalBlock(a.x + 5, y + 3, a.z))
  await Promise.race([knocked, sleep(15000)])
  bot.removeListener('path_update', watch)
  bot.pathfinder.setGoal(null)
  bot.clearControlStates()
  await sleep(300)
  bot.pathfinder.setGoal(new goals.GoalBlock(a.x - 8, y - 3, a.z - 1))
  await sleep(6000)
  const p = bot.entity.position
  const ok = placed >= 1 && Math.hypot(p.x - (a.x - 7.5), p.z - (a.z - 0.5)) < 1
  if (!ok) stuck++
  console.log(`round ${i + 1}: ${ok ? 'walked on' : 'STUCK'} at ${p.floored()}, ${placed} step placed`)
  bot.pathfinder.setGoal(null)
  bot.clearControlStates()
}
console.log(`stepback ${JSON.stringify({ pass: !stuck, stuck, runs: N })}`)
bot.quit()
await closeRcon()
process.exit(0)
