// Makes the client believe the block under the bot is air, and checks that it
// gets the real block back. Run with: node test/resync.js
import mineflayer from 'mineflayer'
import { watchDesync } from '../src/reflex/resync.js'

const bot = mineflayer.createBot({ host: '127.0.0.1', port: Number(process.env.MC_PORT ?? 25570), username: 'SyncBot', version: '1.21.11' })
let pulls = 0
bot.on('forcedMove', () => { pulls++ })
if (process.env.OFF !== '1') watchDesync(bot, (...a) => console.log(...a))
await new Promise((resolve) => bot.once('spawn', resolve))
await new Promise((resolve) => setTimeout(resolve, 4000))
const p = bot.entity.position.offset(0, -0.5, 0).floored()
const real = bot.blockAt(p).name
pulls = 0
await bot.world.setBlockStateId(p, 0)
const t0 = Date.now()
while (Date.now() - t0 < 8000 && bot.blockAt(p).name === 'air') await new Promise((resolve) => setTimeout(resolve, 50))
const ms = Date.now() - t0
await new Promise((resolve) => setTimeout(resolve, 1000))
console.log('resync', JSON.stringify({ pass: bot.blockAt(p).name === real && real !== 'air' && bot.entity.onGround, real, now: bot.blockAt(p).name, ms, pulls }))
bot.quit()
setTimeout(() => process.exit(0), 300)
