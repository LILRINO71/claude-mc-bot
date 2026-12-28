// node test/orders.js: what the words after # are understood as. No server needed.
import { createRequire } from 'node:module'
import { parseOrder } from '../src/orders.js'
const registry = createRequire(import.meta.url)('prismarine-registry')('1.21.11')
const at = (x) => ({ position: { distanceTo: () => x } })
const bot = { username: 'Me', registry, entity: { position: {} }, players: { Me: { username: 'Me', entity: at(0) }, Steve_99: { username: 'Steve_99', entity: at(9) }, Alex: { username: 'Alex', entity: at(4) } } }
const cases = {
  '#get me full diamond': 'progress diamond_gear', '#get me full iron': 'progress iron_gear', '#iron': 'progress iron_gear', '# Diamond armor please': 'progress diamond_gear',
  '#netherite': 'progress netherite_armor', '#max diamond': 'progress diamond_max', '#enchanted netherite': 'progress everything', '#everything': 'progress everything',
  '#fight steve': 'fight Steve_99', '#kill Alex': 'fight Alex', '#fight': 'fight Alex', '#kill the zombie': 'fight zombie', '#mobs': 'fight_group 24', '#kill all monsters': 'fight_group 24', '#fight nobody': 'error',
  '#mine 20 coal': 'mine coal 20', '#mine iron': 'mine iron 8', '#get 5 diamonds': 'mine diamond 5', '#get 16 iron_ingot': 'grind iron_ingot 16', '#get 16 iron ingots': 'grind iron_ingot 16', '#mine 10 dirt': 'mine dirt 10',
  '#wood 32': 'gather_wood 32', '#get me 20 wood': 'gather_wood 20', '#food': 'grind food 16', '#craft shield': 'craft shield 1', '#goto 100 -250': 'travel 100 -250', '#go to 1 64 2': 'goto 1 64 2', '#go home': 'go_home', '#home': 'go_home',
  '#follow ale': 'follow Alex', '#stop': 'stop', '#go': 'again', '#status': 'status', '#help': 'help', '#guard': 'hold', '#sing a song': 'error',
}
let bad = 0
for (const [line, want] of Object.entries(cases)) {
  let got
  try { const o = parseOrder(line, bot); got = o.action ? [o.action, ...Object.values(o.args)].join(' ') : Object.keys(o)[0] } catch { got = 'error' }
  if (got !== want) { bad++; console.log(`FAIL ${line}: ${got}, wanted ${want}`) }
}
console.log(`${Object.keys(cases).length - bad} of ${Object.keys(cases).length} passed`)
process.exit(bad ? 1 : 0)
