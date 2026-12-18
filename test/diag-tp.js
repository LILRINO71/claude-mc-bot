// Diagnostic: does mineflayer keep simulating physics after an RCON teleport?
import mineflayer from 'mineflayer'
import { cmd, closeRcon, sleep, SERVER } from './lib.js'

const bot = mineflayer.createBot({ host: SERVER.host, port: SERVER.port, username: 'DiagBot', version: '1.21.11', auth: 'offline' })
let ticks = 0
bot.on('physicsTick', () => ticks++)
bot.once('spawn', async () => {
  await cmd('tp DiagBot 2003 100 2003')
  await sleep(2000)
  await cmd('attribute DiagBot minecraft:scale base set 0.9999999')
  const t0 = ticks
  await cmd('tp DiagBot 2003 112 2003')
  for (let i = 0; i < 12; i++) {
    await sleep(250)
    const srv = (await cmd('data get entity DiagBot Pos')).replace(/.*data: /, '')
    console.log(`t+${(i + 1) * 250}ms ticks=${ticks - t0} client y=${bot.entity.position.y.toFixed(2)} vy=${bot.entity.velocity.y.toFixed(2)} onGround=${bot.entity.onGround} server=${srv} physics=${bot.physicsEnabled}`)
  }
  bot.quit()
  await closeRcon()
  process.exit(0)
})
bot.on('error', (e) => console.log('error', e.message))
