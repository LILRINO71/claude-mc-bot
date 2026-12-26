// Fights over the hand, and who is too strong for us. No server needed.
// Usage: node test/hands.js

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import registry from 'prismarine-registry'
import { Vec3 } from 'vec3'
import { safeHands, realKnockback, pathWaits, steadyMeals } from '../src/reflex/hands.js'
import { CombatReflex } from '../src/reflex/combat.js'
import { bestMace, MaceReflex } from '../src/reflex/mace.js'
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
  async 'a path that wants to dig waits for the meal'() {
    const pickaxe = item('diamond_pickaxe')
    const beef = item('cooked_beef')
    const bot = fakeBot({ food: 10, items: [pickaxe, beef] })
    const equip = bot.equip
    bot.equip = async (i) => { await equip(i); bot.emit('heldItemChanged', i) }
    bot.activateItem = () => setTimeout(() => bot._client.emit('entity_status', { entityId: 1, entityStatus: 9 }), 100)
    bot.deactivateItem = () => {}
    let dug = null
    const follow = () => { if (!dug) dug = bot.equip(pickaxe, 'hand') } // asks in the middle of the meal
    safeHands(bot, () => {})
    steadyMeals(bot)
    const s = new SurvivalReflex(bot, new CombatReflex(bot, cooldown, () => {}), () => {})
    bot.removeAllListeners('physicsTick') // the reflexes stay out of this
    pathWaits(bot, follow)
    bot.targetDigBlock = {}
    await s.eat()
    assert.equal(s.stats.meals, 0, 'began a meal while digging')
    bot.targetDigBlock = null
    const meal = s.eat()
    await sleep(60)
    bot.emit('physicsTick')
    await meal
    assert.equal(s.stats.meals, 1, 'the pickaxe ended the meal')
    await dug
    assert.equal(bot.heldItem.name, 'diamond_pickaxe')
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
  async 'fire: no bucket while we eat, fight a player or cannot burn'() {
    const run = async (setup) => {
      const bot = fakeBot({ items: [item('water_bucket')] })
      bot.blockAt = (p) => ({ name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty', position: p })
      bot.findBlocks = () => []
      bot.entity.metadata = [1] // burning
      const c = new CombatReflex(bot, cooldown, () => {})
      const s = new SurvivalReflex(bot, c, () => {})
      setup(bot, c)
      s.fire()
      await sleep(60)
      return bot.heldItem?.name ?? null
    }
    assert.equal(await run(() => {}), 'water_bucket')
    assert.equal(await run((bot, c) => { c.eatingGapple = true }), null, 'eating')
    assert.equal(await run((bot, c) => { c.target = foe([]) }), null, 'fighting')
    assert.equal(await run((bot) => { bot.entity.effects = { [reg.effectsByName.FireResistance.id]: {} } }), null, 'fire resistance')
  },
  async 'low on health next to a player: run, eat when clear of him'() {
    const run = (health, d) => {
      const bot = fakeBot({ health, items: [item('netherite_sword'), item('golden_apple')] })
      bot.lookAt = bot.look = () => {}
      const c = new CombatReflex(bot, cooldown, () => {})
      let did = 'fight'
      c.flee = () => { did = 'run' }
      c.maybeGapple = () => { if (bot.health <= 10 && d >= 3.5) did = 'eat'; return did === 'eat' }
      c.target = foe([item('netherite_sword')], d)
      c.explicit = true
      c.step()
      return did
    }
    assert.equal(run(20, 3), 'fight')
    assert.equal(run(6, 3), 'run')
    assert.equal(run(6, 9), 'eat')
  },
  async 'the bow works in water as long as our head is out of it'() {
    const run = (deep) => {
      const bot = fakeBot({ items: [item('bow'), item('arrow')] })
      bot.entity.isInWater = true
      bot.blockAt = (p) => ({ name: p.y < (deep ? 67 : 65) ? 'water' : 'air', boundingBox: 'empty', getProperties: () => ({}) })
      const c = new CombatReflex(bot, cooldown, () => {})
      return c.bow.wanted(foe([], 15), 15)
    }
    assert.equal(run(false), true)
    assert.equal(run(true), false)
  },
  async 'a pearl goes away from him when we are low, up to him when he is far, never when it kills us'() {
    const run = async (how, health, d) => {
      const bot = fakeBot({ health, items: [item('ender_pearl'), item('netherite_sword')] })
      bot.blockAt = (p) => ({ name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty', position: p, getProperties: () => ({}) })
      let yaw = null
      bot.look = (y) => { yaw = y }
      let used = 0
      bot.activateItem = () => { if (bot.heldItem?.name === 'ender_pearl') used++ }
      const c = new CombatReflex(bot, cooldown, () => {})
      c.pearls[how](foe([], d))
      await sleep(120)
      return used ? Math.round(-Math.sin(yaw)) : null // +1: toward him, he stands at +x
    }
    assert.equal(await run('away', 8, 3), -1)
    assert.equal(await run('to', 20, 20), 1)
    assert.equal(await run('away', 5, 3), null)
  },
  async 'far off the elytra, near the mace, and the spear when there is neither'() {
    const run = (names, d, over = {}) => {
      const bot = Object.assign(fakeBot({ items: names.map((n) => item(n)) }), over)
      bot.quickBarSlot = 0
      bot.reflex = { mace: { smashOnce() {}, elytraStrike() {} } }
      bot.entity.onGround = !over.falling
      bot.blockAt = (p) => ({ name: 'air', boundingBox: 'empty', position: p, getProperties: () => ({}) })
      const c = new CombatReflex(bot, { ...cooldown, tick: 5000, ready: () => true }, () => {})
      let did = null
      c.tricks.run = (name) => { did = name; return true }
      bot.inventory.slots[37] = names.includes('netherite_spear') ? item('netherite_spear', { lunge: 3 }) : null
      c.canSee = () => true
      const t = foe([], d)
      t.type = 'player'
      c.tricks.tick(t, d)
      return did
    }
    const all = ['mace', 'elytra', 'firework_rocket', 'wind_charge', 'netherite_spear']
    assert.equal(run(all, 20), 'dive')
    assert.equal(run(all, 4), 'smash')
    assert.equal(run(['netherite_spear'], 8), 'lunge')
    assert.equal(run(['netherite_spear'], 3), null)
    assert.equal(run(all, 4, { health: 9 }), null)
    assert.equal(run(all, 4, { falling: true }), null)
  },
  async 'the mace that throws us up again, not the first one in the bag'() {
    const breach = { ...item('mace', { breach: 4 }), slot: 36 }
    const burst = { ...item('mace', { density: 5, wind_burst: 3 }), slot: 20 }
    assert.equal(bestMace([breach, null, burst]), burst)
    assert.equal(bestMace([breach]), breach)
    assert.equal(bestMace([item('netherite_sword')]), null)
  },
  async 'thrown off by our own hit: a lunge in the air, when it lands us on him'() {
    const run = (err, ticks, spear = true) => {
      const bot = fakeBot()
      let yaw = null
      bot.look = (y) => { yaw = y }
      bot.inventory.slots[37] = spear ? item('netherite_spear', { lunge: 3 }) : null
      const mace = new MaceReflex(bot, () => {})
      mace.plan = { target: foe([]) }
      const waits = mace.dash({ ex: err, ez: 0, err, miss: err - 1, authority: 1, ticks })
      return yaw === null ? waits ? 'wait' : 'no' : 'lunge'
    }
    assert.equal(run(9, 30), 'wait') // it would carry us 14 blocks
    assert.equal(run(9, 9), 'lunge')
    assert.equal(run(9, 3), 'no') // too late, it only gives 4
    assert.equal(run(2, 9), 'no')
    assert.equal(run(9, 9, false), 'no')
  },
  async 'no apple in the middle of a fall'() {
    const run = (vy) => {
      const bot = fakeBot({ health: 6, items: [item('golden_apple')] })
      bot.entity.onGround = vy === 0
      bot.entity.velocity.y = vy
      return new CombatReflex(bot, cooldown, () => {}).maybeGapple(null, Infinity)
    }
    assert.equal(run(-1.2), false)
    assert.equal(run(0), true)
  },
  async 'a hit throws us as far as the server says'() {
    const bot = fakeBot()
    bot.entity.id = 7
    bot._client = new EventEmitter()
    realKnockback(bot)
    bot._client.emit('entity_velocity', { entityId: 7, velocity: { x: 1.37, y: 0.4, z: 0 } })
    assert.equal(bot.entity.velocity.x, 1.37)
    bot._client.emit('entity_velocity', { entityId: 8, velocity: { x: 9, y: 9, z: 9 } })
    assert.equal(bot.entity.velocity.x, 1.37)
  },
}

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`ok   ${name}`) } catch (err) { failed++; console.log(`FAIL ${name}: ${err.message.split('\n')[0]}`) }
}
console.log(`${Object.keys(tests).length - failed} of ${Object.keys(tests).length} passed`)
process.exit(failed ? 1 : 0)
