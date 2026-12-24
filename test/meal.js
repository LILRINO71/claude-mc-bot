// Eats a golden apple and a steak while something hits the bot twice a second.
// OFF=1 uses the library's own eating. Run with: node test/meal.js
import mineflayer from 'mineflayer'
import { cmd, closeRcon, sleep, SERVER } from './lib.js'
import { steadyMeals } from '../src/reflex/hands.js'

const [X, Y, Z] = [31000, 200, 30000]
const bot = mineflayer.createBot({ host: SERVER.host, port: SERVER.port, username: 'MealBot', version: '1.21.11' })
await new Promise((resolve) => bot.once('spawn', resolve))
if (process.env.OFF !== '1') steadyMeals(bot)
await cmd(`forceload add ${X} ${Z}`)
await cmd(`fill ${X - 2} ${Y - 1} ${Z - 2} ${X + 2} ${Y - 1} ${Z + 2} stone`)
await cmd('gamemode survival MealBot')
await cmd(`tp MealBot ${X} ${Y} ${Z}`)
await cmd('clear MealBot')
await cmd('item replace entity MealBot armor.chest with diamond_chestplate')
await cmd('give MealBot golden_apple 16')
await cmd('give MealBot cooked_beef 16')
await cmd('effect give MealBot minecraft:hunger 6 255 true')
await cmd('effect give MealBot minecraft:regeneration 60 3 true')
await sleep(6500)
const left = async (n) => Number((await cmd(`clear MealBot ${n} 0`)).match(/\d+/)?.[0] ?? 0)
let hitting = true
const hits = (async () => { while (hitting) { await cmd('damage MealBot 1 minecraft:mob_attack'); await sleep(500) } })()
const eaten = {}
for (const n of ['golden_apple', 'cooked_beef']) {
  const had = await left(n)
  let said = 0
  for (let i = 0; i < 3; i++) {
    // As the bot does: whatever ends the meal, the sword comes back into the hand.
    await bot.equip(bot.inventory.items().find((i) => i.name === n), 'hand')
    try { await bot.consume(); said++ } catch {}
    bot.setQuickBarSlot((bot.quickBarSlot + 1) % 9)
    await sleep(100)
  }
  await sleep(300)
  eaten[n] = { said, really: had - await left(n) }
}
hitting = false
await hits
await cmd(`fill ${X - 2} ${Y - 1} ${Z - 2} ${X + 2} ${Y - 1} ${Z + 2} air`)
await cmd(`forceload remove ${X} ${Z}`)
console.log('meal', JSON.stringify({ pass: eaten.golden_apple.really === 3 && eaten.cooked_beef.really > 0, eaten }))
bot.quit()
await closeRcon()
setTimeout(() => process.exit(0), 300)
