// Walks into pointed dripstone and bamboo from four sides and counts how often
// the server puts the bot back. OFF=1 leaves the shapes as the block data has
// them. Run with: node test/spikes.js
import mineflayer from 'mineflayer'
import { cmd, closeRcon, sleep, SERVER } from './lib.js'
import { shiftShapes } from '../src/reflex/shapes.js'

const [X, Y, Z] = [30000, 200, 30000]
const bot = mineflayer.createBot({ host: SERVER.host, port: SERVER.port, username: 'SpikeBot', version: '1.21.11' })
await new Promise((resolve) => bot.once('spawn', resolve))
if (process.env.OFF !== '1') shiftShapes(bot)
await cmd('gamemode survival SpikeBot')
await cmd('effect give SpikeBot minecraft:resistance infinite 4 true')
await cmd(`forceload add ${X - 4} ${Z - 4} ${X + 40} ${Z + 12}`)
await cmd(`fill ${X - 4} ${Y - 1} ${Z - 4} ${X + 40} ${Y - 1} ${Z + 12} grass_block`)
const spots = []
for (let i = 0; i < 8; i++) for (const [k, name] of ['pointed_dripstone', 'bamboo'].entries()) spots.push([name, X + i * 5, Z + k * 7])
for (const [name, x, z] of spots) for (let y = 0; y < 3; y++) await cmd(`setblock ${x} ${Y + y} ${z} ${name}`)
let pulls = 0
bot.on('forcedMove', () => { pulls++ })
const total = { pointed_dripstone: 0, bamboo: 0 }
for (const [name, x, z] of spots) {
  // Off the middle too, so that we slide along the edge.
  for (const [dx, dz, yaw, side] of [[2, 0, 90, 0.35], [-2, 0, -90, -0.35], [0, 2, 180, 0.35], [0, -2, 0, -0.35]]) {
    await cmd(`tp SpikeBot ${x + 0.5 + dx + (dz ? side : 0)} ${Y} ${z + 0.5 + dz + (dx ? side : 0)} ${yaw} 0`)
    await sleep(300)
    pulls = 0
    bot.setControlState('forward', true)
    await sleep(900)
    bot.setControlState('forward', false)
    await sleep(100)
    total[name] += pulls
  }
}
await cmd(`fill ${X - 4} ${Y - 1} ${Z - 4} ${X + 40} ${Y + 3} ${Z + 12} air`)
await cmd(`forceload remove ${X - 4} ${Z - 4} ${X + 40} ${Z + 12}`)
console.log('spikes', JSON.stringify({ pass: total.pointed_dripstone + total.bamboo === 0, putBack: total, walks: spots.length * 4 }))
bot.quit()
await closeRcon()
setTimeout(() => process.exit(0), 300)
