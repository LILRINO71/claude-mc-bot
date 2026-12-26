// Enchanted books: buy from a librarian, put on at an anvil. The server says what
// the gear has in the end.
// Usage: MC_PORT=25590 node test/books.js

import { cmd, closeRcon, startBot, sleep, buildArena, resetPlayer } from './lib.js'

const NAME = 'BookBot'
const bot = startBot({ name: NAME, control: Number(process.env.CONTROL ?? 3171) })
let failed = 0
const say = (name, r) => { if (!r.pass) failed++; console.log(name, JSON.stringify(r)) }
const book = (n, l) => `give ${NAME} enchanted_book[stored_enchantments={${n}:${l}}]`
const done = async (ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) { const m = bot.child.output.join('').match(/task: (done|failed): .*/g); if (m?.length > seen) { seen = m.length; return m[seen - 1] } } return 'no end' }
let seen = 0
const level = async (slot, n) => Number((await cmd(`data get entity ${NAME} ${slot}.components."minecraft:enchantments"."minecraft:${n}"`)).match(/(\d+)\s*$/)?.[1] ?? 0)

try {
  await bot.waitConnected()
  await cmd('difficulty peaceful')
  await cmd('time set 2000')
  const a = await buildArena()
  const gear = async () => {
    await resetPlayer(NAME, a)
    await cmd('kill @e[type=item]')
    for (const [k, s] of [['helmet', 'head'], ['chestplate', 'chest'], ['leggings', 'legs'], ['boots', 'feet']]) await cmd(`item replace entity ${NAME} armor.${s} with netherite_${k}`)
    await cmd(`item replace entity ${NAME} hotbar.0 with netherite_sword[enchantments={sharpness:4,knockback:1}]`)
    await cmd(`item replace entity ${NAME} hotbar.1 with diamond_pickaxe[enchantments={silk_touch:1,efficiency:4}]`)
    for (const g of ['anvil', 'bread 32', 'cobblestone 64']) await cmd(`give ${NAME} ${g}`)
  }

  // Onto the piece each does most for; a clash (Fortune on Silk Touch, Smite) stays in the bag.
  await gear()
  await cmd(`experience set ${NAME} 200 levels`)
  for (const [n, l] of [['protection', 4], ['unbreaking', 3], ['mending', 1], ['sharpness', 4], ['efficiency', 4], ['fortune', 3], ['smite', 5], ['feather_falling', 4], ['looting', 3]]) await cmd(book(n, l))
  await sleep(1500)
  await bot.act('use_books', {})
  const end = await done(Number(process.env.WAIT ?? 60000))
  const got = {
    protection: Math.max(...[await level('equipment.head', 'protection'), await level('equipment.chest', 'protection'), await level('equipment.legs', 'protection'), await level('equipment.feet', 'protection')]),
    feather: await level('equipment.feet', 'feather_falling'),
    sharpness: Number((await cmd(`execute if items entity ${NAME} container.* netherite_sword[enchantments~[{enchantments:"minecraft:sharpness",levels:{min:5}},{enchantments:"minecraft:looting",levels:{min:3}}]]`)).includes('passed')),
    efficiency: Number((await cmd(`execute if items entity ${NAME} container.* diamond_pickaxe[enchantments~[{enchantments:"minecraft:efficiency",levels:{min:5}}]]`)).includes('passed')),
  }
  const left = (await bot.state()).inventory.filter((i) => /book|anvil/.test(i))
  say('use_books', { pass: got.protection === 4 && got.feather === 4 && !!got.sharpness && !!got.efficiency && left.some((i) => /anvil/.test(i)) && left.filter((i) => /book/.test(i)).length === 2, ...got, left, end })

  // One librarian with Mending: bought for every piece, one after the other.
  await gear()
  await cmd(`experience set ${NAME} 300 levels`)
  await cmd(`give ${NAME} emerald 64`)
  await cmd(`give ${NAME} emerald 64`)
  await cmd(`give ${NAME} book 8`)
  await cmd(`summon villager ${a.x + 3} ${a.y} ${a.z} {Tags:["books"],NoAI:1b,VillagerData:{profession:"minecraft:librarian",level:2,type:"minecraft:plains"},Offers:{Recipes:[{buy:{id:"minecraft:emerald",count:12},buyB:{id:"minecraft:book",count:1},sell:{id:"minecraft:enchanted_book",count:1,components:{"minecraft:stored_enchantments":{"minecraft:mending":1}}},maxUses:12},{buy:{id:"minecraft:emerald",count:5},buyB:{id:"minecraft:book",count:1},sell:{id:"minecraft:enchanted_book",count:1,components:{"minecraft:stored_enchantments":{"minecraft:smite":3}}},maxUses:12}]}}`)
  await sleep(1500)
  await bot.act('perfect_gear', { minutes: 3 })
  const end2 = await done(200000)
  const worn = []
  for (const s of ['head', 'chest', 'legs', 'feet']) worn.push(await level(`equipment.${s}`, 'mending'))
  const tools = []
  for (const t of ['netherite_sword', 'diamond_pickaxe']) tools.push((await cmd(`execute if items entity ${NAME} container.* ${t}[enchantments~[{enchantments:"minecraft:mending"}]]`)).includes('passed'))
  say('perfect_gear', { pass: worn.every((n) => n === 1) && tools.every(Boolean), worn, tools, bag: (await bot.state()).inventory.filter((i) => /book|emerald|anvil/.test(i)), end: end2 })
} catch (err) { failed++; console.log('FAIL', err.message) } finally {
  if (process.env.VERBOSE) console.log(bot.child.output.join('').split('\n').slice(-60).join('\n'))
  bot.kill()
  await cmd('kill @e[type=villager,tag=books]').catch(() => {})
  await cmd('difficulty normal').catch(() => {})
  await closeRcon()
}
process.exit(failed ? 1 : 0)
