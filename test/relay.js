// MC_PORT=<port> node test/relay.js: a whole session through the relay on a local test
// server (RCON five ports up). A second library bot stands in for the player's own game.
import mineflayer from 'mineflayer'
import { spawn } from 'node:child_process'
import { cmd, closeRcon, sleep, SERVER } from './lib.js'

const DOOR = 25598; const ME = 'RelayMe'; const FOE = 'RelayFoe'
const [x, y, z] = [3000, 150, 3000]
let bad = 0; let n = 0
const check = (what, ok, more = '') => { n++; if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${more ? `: ${more}` : ''}`) }
const until = async (f, ms = 15000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) { const r = await f(); if (r) return r } return null }
const pos = async (who) => /\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/.exec(await cmd(`data get entity ${who} Pos`))?.slice(1).map(Number)
const far = (a, b) => (a && b ? Math.hypot(a[0] - b[0], a[2] - b[2]) : 999)
const at = (b) => [b.entity.position.x, b.entity.position.y, b.entity.position.z]

const relay = spawn(process.execPath, ['src/daemon.js', '--host', '127.0.0.1', '--port', String(SERVER.port), '--play', String(DOOR), '--control', '3099', '--memory', 'off', '--logs', 'off'])
let out = ''
for (const s of [relay.stdout, relay.stderr]) s.on('data', (d) => { out += d; if (process.env.VERBOSE) process.stdout.write(`   ${d}`) })
const join = async () => {
  const g = mineflayer.createBot({ host: '127.0.0.1', port: DOOR, username: ME, version: '1.21.11', auth: 'offline', hideErrors: false })
  g.said = []; g.errors = []
  // The real game needs a moment to change over to the world, and throws an error when
  // anything of the world comes before that.
  const w = g._client.write
  g._client.write = function (name, p) {
    if (name !== 'finish_configuration') return w.call(this, name, p)
    const { framer, compressor, serializer } = this
    const raw = serializer.createPacketBuffer({ name, params: p })
    setTimeout(() => { g.changed = true; (compressor ?? framer).write(raw) }, 700)
  }
  g._client.on('packet', (_, m) => { if (m.state === 'play' && !g.changed) g.early = m.name })
  g.on('message', (m) => g.said.push(m.toString())); g.on('error', (e) => g.errors.push(e.message)); g.on('kicked', (r) => g.errors.push(`kicked ${JSON.stringify(r)}`))
  g.heard = (re, ms) => until(() => g.said.find((l) => re.test(l)), ms)
  g.ok = await until(() => g.entity && g.said.some((l) => /Bot ready/.test(l)), 30000)
  return g
}
try {
  await until(() => /READY/.test(out))
  for (const c of [`forceload add ${x - 32} ${z - 32} ${x + 32} ${z + 32}`, 'gamerule spawn_mobs false', 'time set day']) await cmd(c)
  await sleep(2500)
  for (const c of [`fill ${x - 20} ${y - 1} ${z - 20} ${x + 20} ${y - 1} ${z + 20} grass_block`, `fill ${x - 20} ${y} ${z - 20} ${x + 20} ${y + 8} ${z + 20} air`]) await cmd(c)
  let g = await join()
  check('the game gets in through the relay', g.ok, g.errors.join('; '))
  check('nothing of the world comes before the game is ready for it', !g.early, g.early)
  if (!g.ok) throw new Error(out.slice(-1500))
  await cmd(`gamemode survival ${ME}`); await cmd(`clear ${ME}`); await cmd(`tp ${ME} ${x} ${y} ${z}`); await sleep(1500)
  let a = await pos(ME); g.setControlState('forward', true); await sleep(1200); g.clearControlStates(); await sleep(600)
  let b = await pos(ME)
  check('the player walks', far(a, b) > 3 && far(b, at(g)) < 0.3, `${far(a, b).toFixed(1)} blocks, ${far(b, at(g)).toFixed(2)} off`)
  await cmd(`give ${ME} diamond_sword`); await cmd(`give ${ME} dirt 64`); await sleep(800)
  g.setQuickBarSlot(1); await sleep(400)
  check('the player holds something else', /dirt/.test(await cmd(`data get entity ${ME} SelectedItem`)))
  const told = []; const spy = mineflayer.createBot({ host: '127.0.0.1', port: SERVER.port, username: FOE, version: '1.21.11', auth: 'offline' })
  spy.on('message', (m) => told.push(m.toString())); await until(() => spy.entity)
  await cmd(`gamemode survival ${FOE}`); await cmd(`tp ${FOE} ${x + 12} ${y} ${z}`); await sleep(1000)
  g.chat('hello from me'); g.chat('#status')
  check('orders are answered', await g.heard(/You are playing\./))
  await sleep(500)
  check('chat gets through, orders do not', told.some((l) => /hello from me/.test(l)) && !told.some((l) => /#status/.test(l)))

  await cmd(`summon zombie ${x + 5} ${y} ${z - 5} {NoAI:1b,PersistenceRequired:1b,equipment:{head:{id:iron_helmet,count:1},chest:{id:iron_chestplate,count:1},legs:{id:iron_leggings,count:1},feet:{id:iron_boots,count:1}}}`)
  g.chat(`#goto ${x - 12} ${y} ${z - 12}`)
  // The library changes the bytes of a list of armour while it reads them. Passed on like
  // that, the real game says "larger than I expected" and leaves.
  const worn = await until(() => { const e = Object.values(g.entities).find((q) => q.name === 'zombie'); return e && e.equipment.filter(Boolean).length === 4 }, 5000)
  check('others are seen in all their armour', worn)
  await cmd('kill @e[type=zombie]')
  check('the bot takes over', await g.heard(/The bot is playing now/))
  check('and gets there and gives it back', await g.heard(/Done.*You are playing again/, 40000))
  b = await pos(ME)
  check('to where it was sent', far(b, [x - 12, y, z - 12]) < 2.5, String(b))
  await sleep(500)
  check('the game shows the same place', far(b, at(g)) < 0.3, far(b, at(g)).toFixed(2))
  a = b; g.setControlState('forward', true); await sleep(1000); g.clearControlStates(); await sleep(600); b = await pos(ME)
  check('and the player walks on from there', far(a, b) > 2 && far(b, at(g)) < 0.3, `${far(a, b).toFixed(1)} blocks, ${far(b, at(g)).toFixed(2)} off`)

  for (const c of ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots']) await cmd(`give ${ME} ${c}`)
  await sleep(500); g.said.length = 0; g.chat('#fight relayfoe')
  check('the bot fights a player by name', await g.heard(/Fighting RelayFoe/))
  check('and wins', await until(() => told.some((l) => /RelayFoe was slain by RelayMe/.test(l)), 60000), told.slice(-2).join(' | '))
  check('and gives it back after the fight', await g.heard(/You are playing again/, 20000), g.said.slice(-2).join(' | '))
  check('the bot says nothing in the player\'s name', !told.some((l) => /<RelayMe>/.test(l) && !/hello from me/.test(l)), told.filter((l) => /<RelayMe>/.test(l)).join(' | '))
  await sleep(700)
  const count = (bag) => { const c = {}; for (const i of bag) c[i.name] = (c[i.name] ?? 0) + i.count; return c }
  const mine = count(g.inventory.slots.filter(Boolean)); const real = {}
  for (const i of [...Object.keys(mine), 'dirt', 'diamond_sword', 'iron_boots']) real[i] = Number(/\d+/.exec(await cmd(`clear ${ME} ${i} 0`))?.[0] ?? 0)
  check('the bag on the screen is the real one', Object.keys(real).every((k) => real[k] === (mine[k] ?? 0)), JSON.stringify({ mine, real }))

  g.said.length = 0; g.chat('#guard'); await g.heard(/keeps you alive/); a = await pos(ME)
  g.setControlState('forward', true); await sleep(1000); g.clearControlStates(); b = await pos(ME)
  check('the keys do nothing while the bot plays', far(a, b) < 0.5, far(a, b).toFixed(2))
  g.chat('#stop'); check('#stop gives it back', await g.heard(/Stopped\. You are playing again/))
  await sleep(500)

  g.said.length = 0; g.chat(`#goto ${x + 15} ${y} ${z + 15}`); await g.heard(/The bot is playing now/); g.quit(); await sleep(1200)
  check('the bot stays when the game is closed', /RelayMe/.test(await cmd('list')) || far(await pos(ME), [x + 15, y, z + 15]) < 3)
  await until(async () => !/RelayMe/.test(await cmd('list')), 40000)
  g = await join()
  check('the player can join again', g.ok, g.errors.join('; '))
  check('where the bot had gone', far(await pos(ME), [x + 15, y, z + 15]) < 3, String(await pos(ME)))
  check('no errors in the game', !g.errors.length, g.errors.join('; '))
  g.quit(); spy.quit()
} catch (err) { bad++; console.log('FAIL', err.message) }
const errs = out.split('\n').filter((l) => /error|Error|\bat .*js:/.test(l))
if (errs.length) console.log('relay errors:\n' + errs.slice(0, 12).join('\n'))
console.log(`${n - bad} of ${n} passed`)
relay.kill(); await closeRcon(); process.exit(bad ? 1 : 0)
