// Fights over the hand, and who is too strong for us. No server needed.
// Usage: node test/hands.js

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import registry from 'prismarine-registry'
import { Vec3 } from 'vec3'
import { safeHands } from '../src/reflex/hands.js'
import { CombatReflex } from '../src/reflex/combat.js'
import { SurvivalReflex } from '../src/reflex/survival.js'
import { digAt } from '../src/lib/survival/core.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const reg = registry('1.21.11')
const item = (name, ench = {}) => ({ name, type: reg.itemsByName[name].id, count: 1, slot: 9, enchants: Object.entries(ench).map(([n, lvl]) => ({ name: n, lvl })) })

// A bot whose hand changes in two steps with a pause between, as the real one's
// does when the item has to come out of the bag.
function fakeBot({ health = 20, food = 20, items = [], armor = [] } = {}) {
  const bot = new EventEmitter()
  const slots = Array(46).fill(null)
  armor.forEach((a, i) => { slots[5 + i] = a })
  Object.assign(bot, {
    registry: reg, health, food, game: { gameMode: 'survival', dimension: 'overworld' }, players: {}, entities: {}, _client: new EventEmitter(), quickBarSlot: 0, heldItem: null,
    entity: { id: 1, type: 'player', position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: true },
    inventory: { slots, items: () => items, selectedItem: null }, world: { raycast: () => null }, blockAt: () => null,
    attack() {}, setControlState() {}, clearControlStates() {}, stopDigging() {}, getControlState: () => false, pathfinder: { setGoal() {}, bestHarvestTool: () => null }, deactivateItem() {}, activateItem() {}, lookAt() {}, closeWindow() {}, _syncWindow: async () => {},
    moves: 0, mostMoves: 0,
  })
  bot.equip = async (i) => { bot.mostMoves = Math.max(bot.mostMoves, ++bot.moves); await sleep(20); bot.heldItem = i; await sleep(20); bot.moves-- }
  return bot
}
const foe = (equipment, d = 3) => ({ id: 2, type: 'player', name: 'player', username: 'foe', isValid: true, health: 20, position: new Vec3(d, 64, 0), height: 1.8, width: 0.6, metadata: [], equipment })
const cooldown = { tick: 1000, ready: () => true, ticksToReady: () => 0, charge: () => 1, onAttack() {} }

const tests = {
  async 'two items never move to the hand at the same time'() {
    const bot = fakeBot({ items: [item('diamond_sword'), item('beef')] })
    safeHands(bot, () => {})
    await Promise.all([bot.equip(bot.inventory.items()[0], 'hand'), bot.equip(bot.inventory.items()[1], 'hand')])
    assert.equal(bot.mostMoves, 1)
    assert.equal(bot.heldItem.name, 'beef')
  },
  async 'one that fails does not stop the next'() {
    const bot = fakeBot({ items: [item('diamond_sword')] })
    const equip = bot.equip
    let first = true
    bot.equip = async (i) => { if (first) { first = false; throw new Error('no') } return equip(i) }
    safeHands(bot, () => {})
    await assert.rejects(bot.equip(item('beef'), 'hand'))
    await bot.equip(bot.inventory.items()[0], 'hand')
    assert.equal(bot.heldItem.name, 'diamond_sword')
  },
  async 'plain diamond loses to enchanted netherite, and is a match for plain diamond'() {
    const set = (m, e) => ['helmet', 'chestplate', 'leggings', 'boots'].map((p) => item(`${m}_${p}`, e))
    const bot = fakeBot({ items: [item('diamond_sword')], armor: set('diamond') })
    const c = new CombatReflex(bot, cooldown, () => {})
    // equipment: main hand, off hand, then boots to helmet
    const his = (m, w, e, we) => foe([item(w, we), null, ...set(m, e).reverse()])
    assert.equal(c.outmatched(his('diamond', 'diamond_sword')), false)
    assert.equal(c.outmatched(his('netherite', 'netherite_axe', { protection: 4 }, { sharpness: 5 })), true)
    const strong = new CombatReflex(fakeBot({ items: [item('netherite_sword', { sharpness: 5 })], armor: set('netherite', { protection: 4 }) }), cooldown, () => {})
    assert.equal(strong.outmatched(his('netherite', 'netherite_axe', { protection: 4 }, { sharpness: 5 })), false)
  },
  async 'a player round the corner stops a meal, one far away does not'() {
    const run = async (d, name) => {
      const bot = fakeBot({ health: 6, food: 18, items: [item(name)] })
      const c = new CombatReflex(bot, cooldown, () => {})
      const s = new SurvivalReflex(bot, c, () => {})
      let eaten = 0
      bot.consume = async () => { eaten++ }
      c.target = foe([], d)
      c.canSee = () => false // round a corner
      bot.entities[2] = c.target
      await s.eat()
      return eaten
    }
    assert.equal(await run(8, 'beef'), 0)
    assert.equal(await run(20, 'beef'), 1)
  },
  async 'cane and pressure plates get dug, grass and water do not'() {
    const run = async (name) => {
      const bot = fakeBot()
      const p = new Vec3(1, 64, 0)
      let dug = false
      const air = { name: 'air', boundingBox: 'empty' }
      bot.blockAt = (q) => (q.equals(p) && !dug ? { ...reg.blocksByName[name], position: p } : air)
      bot.dig = async () => { dug = true }
      const said = await digAt({ bot, log() {}, task: {} }, p, { reach: true })
      return [said, dug]
    }
    for (const n of ['sugar_cane', 'stone_pressure_plate']) assert.deepEqual(await run(n), [true, true], n)
    for (const n of ['short_grass', 'water']) assert.deepEqual(await run(n), [false, false], n)
  },
}

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`ok   ${name}`) } catch (err) { failed++; console.log(`FAIL ${name}: ${err.message.split('\n')[0]}`) }
}
console.log(`${Object.keys(tests).length - failed} of ${Object.keys(tests).length} passed`)
process.exit(failed ? 1 : 0)
