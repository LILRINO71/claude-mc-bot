// Who may steer the bot, what survives a lost connection, and which gear it
// throws away. No server needed.
// Usage: node test/safety.js

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import registry from 'prismarine-registry'
import { startControl } from '../src/control.js'
import { Actions } from '../src/actions.js'
import { Vec3 } from 'vec3'
import { createRequire } from 'node:module'
import { freeze, thaw, remember } from '../src/lib/survival/remember.js'
import { WallReflex } from '../src/reflex/wall.js'
import { Recorder } from '../src/recorder.js'
import { digDownPillar, dropJunk, vacate } from '../src/lib/survival/core.js'
import { watchGifts } from '../src/lib/survival/loot.js'
import { stepOn } from '../src/lib/survival/base.js'
import { enchantsOf } from '../src/lib/enchants.js'
import { watchDesync } from '../src/reflex/resync.js'
import { fastSearch } from '../src/reflex/search.js'

const reg = registry('1.21.11')
const quiet = () => {}
const later = (ms) => new Promise((r) => setTimeout(r, ms))

function ask(port, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/act', method: 'POST', headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    req.on('error', reject)
    req.end(body)
  })
}

const tests = {
  async 'a web page cannot steer the bot'() {
    let ran = 0
    const bot = { entity: {}, actions: { run: () => { ran++; return 'ok' } } }
    const server = startControl({ port: 0, getBot: () => bot, events: [], log: quiet })
    await new Promise((r) => server.once('listening', r))
    const { port } = server.address()
    const body = '{"action":"say","args":{"text":"hi"}}'
    assert.equal(await ask(port, { 'content-type': 'text/plain' }, body), 415)
    assert.equal(await ask(port, { 'content-type': 'application/json', host: 'evil.example' }, body), 403)
    assert.equal(ran, 0)
    assert.equal(await ask(port, { 'content-type': 'application/json' }, body), 200)
    assert.equal(ran, 1)
    server.close()
  },
  async 'say talks, it never runs a command'() {
    const said = []
    const a = new Actions({ chat: (t) => said.push(t) }, quiet)
    assert.equal(await a.run('say', { text: 'hello' }), 'sent')
    await assert.rejects(a.run('say', { text: '/op somebody' }))
    await assert.rejects(a.run('say', { text: '  /op somebody' }))
    assert.deepEqual(said, ['hello'])
  },
  async 'the order is known until its task ends'() {
    const a = new Actions({ pathfinder: { setGoal() {} } }, quiet)
    a.register('dig', '', () => a.startTask('dig', () => later(30)))
    await a.run('dig', { block: 'stone' })
    assert.deepEqual(a.order, { name: 'dig', args: { block: 'stone' } })
    await later(60)
    assert.equal(a.order, null)
    await a.run('dig', {})
    a.stop()
    assert.equal(a.order, null)
  },
  async 'collect counts only what it really dug'() {
    const run = async (reach) => {
      const said = []
      const stone = reg.blocksByName.stone.id
      const world = new Map([0, 1, 2].map((x) => [x, stone]))
      const at = (p) => ({ type: world.get(p.x) ?? 0, position: p })
      const bot = {
        registry: reg, pathfinder: { setGoal() {} }, blockAt: at,
        findBlocks: ({ count }) => [...world.keys()].filter((x) => world.get(x) === stone).slice(0, count).map((x) => new Vec3(x, 0, 0)),
        collectBlock: { collect: async (list) => { for (const b of list) if (reach) world.set(b.position.x, 0) } },
      }
      await new Actions(bot, (_, t) => said.push(t)).run('collect', { block: 'stone', count: 2 })
      await later(20)
      return said.at(-1)
    }
    assert.match(await run(true), /^done: .*dug 2/)
    assert.match(await run(false), /^failed: .*0 of 2 done/)
  },
  async 'of two the same the enchanted one stays, worn when it is armor'() {
    const item = (name, slot, lvl = 0) => ({ name, slot, type: reg.itemsByName[name].id, count: 1, stackSize: 1, enchants: lvl ? { enchantments: [{ id: 1, level: lvl }], showTooltip: true } : [] })
    const slots = Array(46).fill(null)
    const put = (i) => { slots[i.slot] = i; return i }
    const plainHelmet = put(item('diamond_helmet', 5))
    const goodHelmet = put(item('diamond_helmet', 20, 4))
    const plainSword = put(item('diamond_sword', 21))
    const goodSword = put(item('diamond_sword', 22, 5))
    const oldSword = put(item('iron_sword', 23, 5)) // enchanted: stays beside a better one
    const tossed = []
    const bot = {
      registry: reg,
      inventory: { slots, items: () => slots.slice(9, 45).filter(Boolean), emptySlotCount: () => 0 },
      equip: async (i) => { const from = i.slot; const old = slots[5]; slots[5] = i; i.slot = 5; slots[from] = old; old.slot = from },
      tossStack: async (i) => { tossed.push(i); slots[i.slot] = null },
      toss: async () => {},
    }
    await dropJunk(bot)
    assert.equal(slots[5], goodHelmet)
    assert.deepEqual(new Set(tossed), new Set([plainHelmet, plainSword]))
    assert.ok(bot.inventory.items().includes(goodSword) && bot.inventory.items().includes(oldSword))
  },
  async 'on a trip with a shopping list emeralds, enchanted books and wool for a bed stay'() {
    const run = async (...names) => {
      const slots = names.map((name) => ({ name, type: reg.itemsByName[name].id, count: 1, stackSize: /book|_bed/.test(name) ? 1 : 64, enchants: [] }))
      const out = []
      await dropJunk({ registry: reg, bagKeeps: /diamond|_bed$/, inventory: { slots: Array(46).fill(null), items: () => [...slots], emptySlotCount: () => 0 }, tossStack: async (i) => { out.push(...slots.splice(slots.indexOf(i), 1).map((k) => k.name)) }, toss: async () => {} })
      return out
    }
    assert.deepEqual(await run('emerald', 'enchanted_book', 'feather', 'white_wool'), ['feather'])
    assert.deepEqual(await run('emerald', 'white_wool', 'white_bed'), ['white_wool'])
  },
  async 'a full bag does not throw out what we are making'() {
    const Item = createRequire(import.meta.url)('prismarine-item')(reg)
    const run = async (wanted) => {
      const slots = Array(46).fill(null)
      for (let i = 9; i < 14; i++) slots[i] = Object.assign(new Item(reg.itemsByName.stick.id, 64), { slot: i })
      let out = 0
      const bot = {
        registry: reg, wanted,
        inventory: { slots, items: () => slots.filter(Boolean), emptySlotCount: () => 0 },
        tossStack: async () => {},
        toss: async (type, meta, n) => { out += n },
      }
      await dropJunk(bot)
      return out
    }
    assert.equal(await run((n) => n === 'stick'), 0)
    assert.ok(await run(null) > 0)
  },
  async 'what it knows outlives a restart, but not a new world'() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-memory-'))
    const start = (age, worldId = 'seed1') => {
      const bot = Object.assign(new EventEmitter(), { username: 'Bot', worldId, time: { age }, places: { kinds: new Map(), chests: new Map() } })
      const S = { bot, log: quiet, bad: new Set(), placed: [], graves: [] }
      remember(S, dir)
      return S
    }
    const a = start(1000)
    assert.equal(a.home, undefined)
    a.home = new Vec3(4, 70, -3)
    a.field = Object.assign(new Vec3(9, 69, 0), { size: 2 })
    a.hall = { cells: [new Vec3(1, 2, 3)], closed: new Set([1]) }
    a.bad.add('chest (1, 2, 3)').add('12,5,9')
    a.bot.places.kinds.set('3,4', ['village'])
    a.bot.emit('end')
    const b = start(1500)
    assert.ok(b.home.equals(new Vec3(4, 70, -3)))
    assert.equal(b.field.size, 2)
    assert.ok(b.hall.cells[0].offset(1, 0, 0).equals(new Vec3(2, 2, 3)) && b.hall.closed.has(1))
    assert.deepEqual([...b.bad], ['chest (1, 2, 3)'])
    assert.deepEqual(b.bot.places.kinds.get('3,4'), ['village'])
    b.bot.emit('end')
    assert.equal(start(20).home, undefined, 'the same seed, made anew')
    assert.equal(start(1500, 'seed2').home, undefined, 'another world')
    fs.rmSync(dir, { recursive: true })
  },
  async 'the enchantments of a book are read, and those of a sword'() {
    const id = reg.enchantmentsByName.mending.id
    const book = { name: 'enchanted_book', componentMap: new Map([['stored_enchantments', { data: { enchantments: [{ id, level: 1 }] } }]]), enchants: [] }
    assert.deepEqual(enchantsOf({ registry: reg }, book), [{ name: 'mending', level: 1 }])
    const sword = { name: 'iron_sword', componentMap: new Map(), enchants: { enchantments: [{ id, level: 1 }] } }
    assert.deepEqual(enchantsOf({ registry: reg }, sword), [{ name: 'mending', level: 1 }])
  },
  async 'in a hole it does not dig down, on a pillar it does'() {
    for (const hole of [true, false]) {
      const gone = new Set()
      const solid = (p) => !gone.has(`${p}`) && (p.y < 60 || (hole || p.x === 0 && p.z === 0) && p.y < (p.x === 0 && p.z === 0 ? 64 : 70))
      const entity = { position: new Vec3(0.5, 64, 0.5), width: 0.6, height: 1.8, onGround: true, isInWater: false }
      const blockAt = (p) => ({ name: solid(p) ? 'dirt' : 'air', type: 1, position: p, boundingBox: solid(p) ? 'block' : 'empty', diggable: true, hardness: 0.5, shapes: [], digTime: () => 1 })
      let dug = 0
      const bot = Object.assign(new EventEmitter(), {
        registry: reg, entity, entities: {}, health: 20, food: 20, inventory: { items: () => [], slots: [] }, blockAt,
        findBlocks: () => [], pathfinder: { setGoal() {}, bestHarvestTool: () => null }, setControlState() {}, async lookAt() {},
        async dig(b) { dug++; gone.add(`${b.position}`); entity.position = entity.position.offset(0, -1, 0) },
      })
      await digDownPillar({ bot, log: quiet, task: {}, bad: new Set() }).catch(() => {})
      assert.equal(dug > 0, !hole, hole ? 'dug down in a hole' : 'stayed on the pillar')
    }
  },
  async 'over the edge of a block is in the way of it'() {
    const entity = { position: new Vec3(0.8, 64, 0.5), width: 0.6, height: 1.8 }
    const bot = {
      entity, entities: {}, async lookAt() {},
      setControlState(k, on) { if (k === 'forward' && on) entity.position = new Vec3(0.5, 64, 0.5) },
    }
    await vacate({ bot }, new Vec3(1, 64, 0))
    assert.ok(entity.position.x + 0.3 <= 1, `still at x ${entity.position.x}`)
  },
  async 'asking for the real blocks gives the hand back'() {
    // A bot that keeps a busy hand neither fights nor eats: a drowned killed it in diamond.
    for (const owned of [true, false]) {
      const pickaxe = { type: 1, name: 'diamond_pickaxe' }
      const bot = new EventEmitter()
      Object.assign(bot, {
        handBusy: owned, heldItem: null, entity: { position: new Vec3(0.5, 64, 0.5) }, inventory: { items: () => [pickaxe] },
        _client: { write() {} }, _nextSequence: () => 1,
        async equip() { await later(20); bot.heldItem = pickaxe },
      })
      watchDesync(bot, quiet)
      for (let i = 0; i < 4; i++) bot.emit('forcedMove')
      assert.equal(bot.handBusy, true)
      if (owned) bot.handBusy = false // whoever had the hand is done with it
      await later(60)
      assert.equal(bot.handBusy, false, owned ? 'taken again after the owner let go' : 'kept')
    }
  },
  'a place from any library is still a place after a restart'() {
    const here = createRequire(import.meta.url)
    const Other = createRequire(here.resolve('prismarine-world'))('vec3').Vec3
    assert.notEqual(Other, Vec3)
    const back = thaw(freeze({ placed: [new Other(1.5, 2, 3), new Vec3(4, 5, 6)] })).placed
    assert.deepEqual(back.map((p) => `${p.floored()}`), ['(1, 2, 3)', '(4, 5, 6)'])
    assert.equal(`${thaw('{"placed":[{"x":7,"y":8,"z":9}]}').placed[0].floored()}`, '(7, 8, 9)') // older notes
  },
  async 'a loop that never lets go is written down once'() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-logs-'))
    const r = new Recorder(dir, 'Bot')
    for (let i = 0; i < 1000; i++) r.line('combat', `engaging zombie (id ${i})`)
    r.line('combat', 'killed zombie')
    const found = r.problems()
    assert.equal(found.length, 1)
    assert.match(found[0].text, /engaging zombie/)
    fs.rmSync(dir, { recursive: true })
  },
  async 'what comes in while nothing runs is no gift'() {
    const Item = createRequire(import.meta.url)('prismarine-item')(reg)
    const items = [null, null, null, null, null] // crafting comes first in a bag
    const bot = Object.assign(new EventEmitter(), { registry: reg, entity: {}, health: 20, inventory: { slots: items, items: () => items.filter(Boolean) } })
    let got = []
    watchGifts({ bot }, (g) => got.push(...Object.keys(g)))
    await later(900)
    items.push(new Item(reg.itemsByName.diamond.id, 1))
    await later(900)
    assert.deepEqual(got, ['diamond'])
    got = []
    items.push(new Item(reg.itemsByName.gold_ingot.id, 1))
    for (const end = Date.now() + 2500; Date.now() < end;);
    await later(900)
    bot.emit('end')
    assert.deepEqual(got, [])
  },
  async 'our own pickaxe out of sight for a moment is no gift'() {
    const Item = createRequire(import.meta.url)('prismarine-item')(reg)
    const items = [null, null, null, null, null, new Item(reg.itemsByName.diamond_pickaxe.id, 1)]
    const bot = Object.assign(new EventEmitter(), { registry: reg, entity: {}, health: 20, inventory: { slots: items, items: () => items.filter(Boolean) } })
    const got = []
    watchGifts({ bot }, (g) => got.push(...Object.keys(g)))
    await later(900)
    const it = items.pop()
    await later(5600)
    items.push(it)
    await later(900)
    bot.emit('end')
    assert.deepEqual(got, [])
  },
  'the quick block search finds the nearest ones, also across chunk borders'() {
    const require = createRequire(import.meta.url)
    const bot = Object.assign(new EventEmitter(), { _client: new EventEmitter(), registry: reg, supportFeature: (f) => reg.supportFeature(f), game: { minY: -64, height: 384 }, entity: { position: new Vec3(9.5, 70, -5.2) } })
    require('mineflayer/lib/plugins/blocks')(bot, { version: '1.21.11', hideErrors: true })
    const Chunk = require('prismarine-chunk')(reg)
    bot.world = new (require('prismarine-world')(reg))(null).sync
    let seed = 7
    const rnd = (n) => (seed = seed * 48271 % 2147483647) % n
    const names = ['oak_log', 'birch_log', 'oak_leaves', 'water', 'stone', 'dirt', 'sugar_cane']
    const states = reg.blocksArray.slice(1, 400).map((b) => b.defaultState)
    for (let cx = -4; cx <= 4; cx++) for (let cz = -4; cz <= 4; cz++) {
      const c = new Chunk({ minY: -64, worldHeight: 384 })
      for (let k = 0; k < 700; k++) c.setBlockStateId(new Vec3(rnd(16), 40 + rnd(60), rnd(16)), reg.blocksByName[names[rnd(names.length)]].defaultState)
      if (cx === 0 && cz === 0) for (let k = 0; k < 3000; k++) c.setBlockStateId(new Vec3(rnd(16), 48 + rnd(16), rnd(16)), states[rnd(states.length)]) // too many kinds for a palette
      bot.world.setColumn(cx, cz, c)
    }
    const id = (n) => reg.blocksByName[n].id
    const asks = [
      { matching: id('sugar_cane'), maxDistance: 64, count: 400 }, { matching: [id('oak_log'), id('water')], maxDistance: 20, count: 30 },
      { matching: (b) => /_log$/.test(b.name), maxDistance: 48, count: 200 }, { matching: (b) => b.name === 'water' && b.metadata === 0, maxDistance: 5, count: 40 },
      { matching: id('stone'), maxDistance: 30, count: 50, useExtraInfo: (b) => b.position.y > 66 }, { matching: id('sculk'), maxDistance: 60, count: 5 }, { matching: id('dirt') },
      { matching: (b) => b.boundingBox === 'empty' && b.name !== 'water' && b.name !== 'air', maxDistance: 9, count: 5000, point: new Vec3(-20.4, 55, 30) },
    ]
    let t = performance.now()
    for (const q of asks) bot.findBlocks(q)
    const slow = performance.now() - t
    fastSearch(bot)
    t = performance.now()
    const found = asks.map((q) => bot.findBlocks(q))
    const quick = performance.now() - t
    for (const [i, q] of asks.entries()) { // against a look at every single block
      const from = (q.point ?? bot.entity.position).floored()
      const fits = typeof q.matching === 'function' ? q.matching : (b) => [q.matching].flat().includes(b.type)
      const r = q.maxDistance ?? 16
      const all = []
      for (let x = -r; x <= r; x++) for (let y = Math.max(-r, 30 - from.y); y <= Math.min(r, 110 - from.y); y++) for (let z = -r; z <= r; z++) {
        const d = Math.sqrt(x * x + y * y + z * z)
        const b = d <= r && bot.blockAt(from.offset(x, y, z), false)
        if (b && b.name !== 'air' && fits(b) && (!q.useExtraInfo || q.useExtraInfo(b))) all.push(d)
      }
      assert.deepEqual(found[i].map((p) => p.distanceTo(from)), all.sort((a, b) => a - b).slice(0, q.count ?? 1), `question ${i}`)
      assert.equal(new Set(found[i].map(String)).size, found[i].length)
      for (const p of found[i]) assert.ok(fits(bot.blockAt(p)))
    }
    assert.ok(found[0].length > 100 && found[4].length === 50 && !found[5].length && found[7].length > 20, String(found.map((l) => l.length)))
    // One step away, but in the section across the corner.
    bot.entity.position = new Vec3(32.5, 100, 32.5)
    bot.world.getColumn(1, 1).setBlockStateId(new Vec3(15, 100, 15), reg.blocksByName.anvil.defaultState)
    assert.equal(String(bot.findBlock({ matching: id('anvil'), maxDistance: 4 })?.position), '(31, 100, 31)')
    if (process.env.VERBOSE) console.log(`     ${slow.toFixed(0)} ms before, ${quick.toFixed(0)} ms now`)
    assert.ok(quick < slow / 2, `${slow.toFixed(0)} ms before, ${quick.toFixed(0)} ms now`)
  },
  'the way back out of the Nether has every corner and no loops': async () => {
    const way = []
    const go = (...ps) => { for (const [x, y, z] of ps) stepOn(way, new Vec3(x, y, z)) }
    for (let x = 0; x <= 20; x++) go([x, 70 - x, 0])
    assert.equal(way.length, 7)
    for (let z = 1; z <= 12; z++) go([20, 50, z])
    for (let z = 12; z >= 0; z--) go([22, 50, z]) // and back beside it
    assert.ok(way.length <= 8, String(way))
    assert.equal(String(way[0]), '(0, 70, 0)')
    for (let i = 1; i < way.length; i++) assert.ok(way[i].distanceTo(way[i - 1]) < 8, String(way))
  },
  async 'a wall that finds nothing to hold on to lets the rest of the bot run'() {
    const bot = { on() {}, entities: {}, health: 20, stopDigging() {}, entity: { position: new Vec3(0.5, 62, 0.5), isInWater: true }, blockAt: (p) => ({ name: 'water', boundingBox: 'empty', position: p }) }
    const foe = { name: 'drowned', type: 'hostile', isValid: true, position: new Vec3(1.9, 62, 0.5), width: 0.6, height: 1.95 }
    bot.entities[1] = foe
    let ticks = 0
    const wall = new WallReflex(bot, {}, { stones: () => [{ type: 1, count: 64 }], fillCell: async () => false, hold() {}, steerTo() {} }, () => {})
    const iv = setInterval(() => { ticks++ }, 10)
    const t0 = Date.now()
    assert.equal(await wall.close(foe), false)
    clearInterval(iv)
    assert.ok(Date.now() - t0 < 3000 && ticks > 5, `${ticks} ticks in ${Date.now() - t0} ms`)
    assert.equal(wall.afloat(), true)
  },
  'the same failure six times is a problem, five times or old ones are not'() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-logs-'))
    const r = new Recorder(dir, 'Bot')
    for (let i = 1; i <= 5; i++) r.line('survival', `diamonds and gold failed (try ${i}): need ${i} iron_ingot`)
    r.line('survival', 'craft stick variant failed: need 2 oak_planks')
    assert.deepEqual(r.again(), [])
    assert.deepEqual(r.again(Date.now() + 301000), [])
    for (let i = 1; i <= 6; i++) r.line('survival', `diamonds and gold failed (try ${i}): need ${i} iron_ingot`)
    const found = r.again()
    assert.equal(found.length, 1)
    assert.match(found[0].join(), /diamonds and gold failed.*6 times/)
    assert.deepEqual(r.again(), [])
    fs.rmSync(dir, { recursive: true })
  },

  // A name that is not imported fails only when its line runs: one of them kept a bot
  // with diamonds from making a new pickaxe.
  'every exported name that a file uses is imported there': () => {
    const src = new URL('../src/', import.meta.url)
    const files = fs.readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith('.js'))
    const code = new Map(files.map((f) => [f, fs.readFileSync(new URL(f.replaceAll('\\', '/'), src), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/ \/\/ .*$/gm, '').replace(/'(?:[^'\\\n]|\\.)*'/g, "''")]))
    const names = new Set([...code.values()].flatMap((c) => [...c.matchAll(/^export (?:async )?(?:const|let|function|class) (\w+)/gm)].map((m) => m[1])))
    const lost = []
    for (const [f, c] of code) {
      for (const n of names) {
        if (!new RegExp(`(?<![.\\w])${n}\\(`).test(c)) continue
        const known = new RegExp(`import[^;]*?\\b${n}\\b[^;]*?from|(?:const|let|function|class|async) \\*?${n}\\b|[{,(] *${n} *[,})=]|^ *(?:async |get )?${n}\\([^()]*\\) *\\{`, 'm')
        if (!known.test(c)) lost.push(`${f}: ${n}`)
      }
    }
    if (lost.length) throw new Error(lost.join(', '))
  },
}

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`ok   ${name}`) } catch (err) { failed++; console.log(`FAIL ${name}: ${err.message.split('\n')[0]}`) }
}
console.log(`${Object.keys(tests).length - failed} of ${Object.keys(tests).length} passed`)
process.exit(failed ? 1 : 0)
