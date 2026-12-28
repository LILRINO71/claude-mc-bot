// Survival reflexes, checked every physics tick:
//  - totem: keep a Totem of Undying in the off-hand
//  - eat: eat when hungry, or when hurt and not full, if not mid-fight swing
//  - clutch: water-bucket MLG when a fall would hurt, then pick the water back up
//  - lava: get out (move to the nearest safe block, water bucket on itself)
//  - magma: sneak out of the bubbles over a magma block, or break the block;
//    on dry land step off it or a campfire, and punch out a fire
//  - snow: dig free of powder snow
//  - fire: put it out with a water bucket or by walking into water nearby
//  - drowning: swim up when the head is under water and air runs low
//  - suffocation: dig out the block the head is stuck in
//  - void: sneak at the edge of a deadly drop so the bot never walks off it
//
// bot.handBusy is set while a reflex owns the main hand, so combat does not
// swap the weapon back in the middle of it. bot.hazard names the danger the
// reflexes are handling right now (null when safe); long tasks pause for it.
//
// Timing rule: physicsTick fires after this tick's physics but *before* this
// tick's position packet. The server ray-casts item use from the last position
// it got, so an item use that depends on where we are now must be sent right
// after the position packet. We hook mineflayer's 'move' event, which fires
// synchronously just after that packet is written (see afterSend). With
// setImmediate, a late timer makes mineflayer run two physics ticks in one go
// and the use can follow the *next* position; that is possible, not proven to
// have caused a miss. What measurably fixed the clutch misses was the reach
// gate (4.4 -> 4.49): a miss at 20 blocks came from waiting one tick too long,
// so the water and the landing reached the server in the same tick.

import { once } from 'node:events'
import { Vec3 } from 'vec3'
import { isHostile, shoots } from './combat.js'

const FOOD_PRIORITY = [
  'enchanted_golden_apple', 'golden_apple', 'golden_carrot', 'cooked_beef', 'cooked_porkchop',
  'cooked_mutton', 'cooked_salmon', 'cooked_chicken', 'cooked_cod', 'cooked_rabbit', 'baked_potato',
  'bread', 'pumpkin_pie', 'beetroot_soup', 'mushroom_stew', 'rabbit_stew', 'carrot', 'apple',
  'melon_slice', 'sweet_berries', 'glow_berries', 'cookie', 'beef', 'porkchop', 'mutton', 'potato',
  'rabbit', 'chicken', 'rotten_flesh', // these can make us hungry, but starving kills
]

const REACH = 4.5 // server block interaction range, measured from the eyes
const DEADLY_DROP = 23 // blocks of fall that kill an unarmoured player at full health

// Sea plants and waterlogged blocks are water too: a head in sea grass drowns.
const WATER = /^(water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/
const isWet = (b) => !!b && (WATER.test(b.name) || b.boundingBox !== 'block' && String(b.getProperties().waterlogged) === 'true')

// Water used on a block that can hold water goes into it, not on top of it, and
// then it breaks no fall. Sneaking puts it on top. On a low one, like a bottom
// slab, the water inside still covers us.
const swallows = (b) => {
  const { waterlogged, type } = b.getProperties()
  return waterlogged !== undefined && type !== 'double' && Math.max(0, ...b.shapes.map((s) => s[4])) > 0.85
}

// A right click uses these instead of placing against them.
const OPENS = /chest|barrel|shulker|crafting_table|furnace|smoker|smithing|anvil|loom|stonecutter|grindstone|cartography|enchanting|brewing|beacon|hopper|dispenser|dropper|crafter|lever|button|door|gate|_bed$|bell|note_block|jukebox|respawn_anchor/
// How high lava stands in its block.
const lavaTop = (b) => { const l = Number(b.getProperties().level ?? b.metadata); return (l >= 8 ? 8 : 8 - l) / 9 }
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => new Vec3(x, 0, z))

export class SurvivalReflex {
  constructor(bot, combat, log) {
    this.bot = bot
    this.combat = combat
    this.log = log
    this.fall = 0 // our own fall-distance counter (prismarine-physics has none)
    this.lastY = null
    this.eating = false
    this.clutchState = null // { placedAt: Vec3, tick }
    this.pauseClutch = null // set to a function: while it returns true, start no new clutch (mace dives)
    this.tookHand = false // the hand is ours only until the bucket is used
    this.handTick = 0 // last tick a reflex still wanted it
    this.tickN = 0
    this.pendingSend = null // function to run right after this tick's position packet
    this.water = null // { pos, tick, reason }: water we placed and want back
    this.controls = new Set() // control states a hazard reflex turned on
    this.inWall = 0
    this.lastHazard = null
    this.lastHazardTick = -1000
    this.stats = {
      clutches: 0, clutchFails: 0, totemsEquipped: 0, meals: 0,
      lavaEscapes: 0, magmaEscapes: 0, fireOut: 0, drownSaves: 0, digOuts: 0, voidStops: 0,
    }
    bot.hazard = null
    // In lava or on magma only this reflex steers: a task that lets go of the
    // keys in its own clean-up would keep us in there.
    this.setKey = bot.setControlState.bind(bot)
    const clear = bot.clearControlStates.bind(bot)
    const ours = () => bot.hazard === 'lava' || bot.hazard === 'magma'
    // The game lets nobody with six food or less sprint: mineflayer does not ask.
    const weak = () => bot.food <= 6 && bot.game?.gameMode === 'survival'
    bot.setControlState = (key, on) => { if (!ours()) this.setKey(key, key === 'sprint' ? on && !weak() : on) }
    bot.clearControlStates = () => { if (!ours()) clear() }
    bot.on('physicsTick', () => {
      this.tickN++
      // Fallback: no position packet went out last tick, so send it now.
      if (this.pendingSend) this.flushSend()
      try { this.tick() } catch (err) { this.log('error', `survival tick: ${err.message}`) }
    })
    bot.on('move', () => { if (this.pendingSend) this.flushSend() })
    this.lastHealth = 20
    bot.on('health', () => {
      if (bot.health <= 0) this.fall = 0
      // One line per real hit, with what was around, so a death can be traced.
      // Hits in a fight are expected; log the others (or all with LOG_HURT=1).
      if (bot.health < this.lastHealth - 0.9 && bot.entity && (process.env.LOG_HURT || !this.combat.target)) this.logHurt(this.lastHealth, bot.health)
      this.lastHealth = bot.health
    })
  }

  logHurt(from, to) {
    const bot = this.bot
    const me = bot.entity
    const mob = Object.values(bot.entities)
      .filter((e) => e !== me && e.type !== 'object' && e.type !== 'orb' && e.position.distanceTo(me.position) < 6 && e.type !== 'player')
      .sort((a, b) => a.position.distanceTo(me.position) - b.position.distanceTo(me.position))[0]
    const feet = bot.blockAt(me.position.floored())
    const cause = [
      bot.hazard, this.onFire() ? 'burning' : null, me.isInLava ? 'in lava' : null,
      mob ? `${mob.name} at ${mob.position.distanceTo(me.position).toFixed(1)}` : null,
      feet ? `feet in ${feet.name}` : null, `air ${bot.oxygenLevel ?? '?'}`, `food ${bot.food}`,
    ].filter(Boolean).join(', ')
    this.log('survival', `hurt ${from.toFixed(1)} -> ${to.toFixed(1)} (${cause})`)
  }

  afterSend(fn) { this.pendingSend = fn }

  flushSend() {
    const fn = this.pendingSend
    this.pendingSend = null
    try { fn() } catch (err) { this.log('error', `survival send: ${err.message}`) }
  }

  find(name) {
    return this.bot.inventory.items().find((i) => i.name === name)
  }

  // Water dries up at once in the Nether, so there the bucket is no help.
  waterBucket() {
    if (/nether/.test(this.bot.game?.dimension)) return undefined
    // One in the hotbar is in the hand at once, one in the bag takes a few clicks.
    const all = this.bot.inventory.items().filter((i) => i.name === 'water_bucket')
    return all.find((i) => i.slot >= 36) ?? all[0]
  }

  offhand() {
    return this.bot.inventory.slots[45]
  }

  eyeHeight() {
    return this.bot.entity.eyeHeight ?? 1.62
  }

  tick() {
    const bot = this.bot
    const me = bot.entity
    if (!me) return

    // Fall tracking.
    const y = me.position.y
    if (this.lastY !== null && !me.onGround && !me.isInWater && y < this.lastY) this.fall += this.lastY - y
    if (me.onGround || me.isInWater || me.isInLava) this.fall = 0
    this.lastY = y

    this.clutch()
    this.checkWater()
    const hazard = this.clutchState || this.braced ? 'fall' : (this.lava() || this.magma() || this.hot() || this.fire() || this.snow() || this.drown() || this.suffocate() || (this.bot.reflex?.wall?.busy ? 'siege' : null))
    // The danger passed before the bucket was used: give the hand back.
    if (this.tookHand && this.handTick !== this.tickN) { this.tookHand = false; bot.handBusy = false }
    if (!hazard) this.releaseControls()
    if (hazard !== bot.hazard) {
      // Log a hazard once, not on every bob at the water surface.
      if (hazard && hazard !== 'fall' && (hazard !== this.lastHazard || this.tickN - this.lastHazardTick > 100)) this.log('survival', `hazard: ${hazard}`)
      if (hazard) this.lastHazard = hazard
      bot.hazard = hazard ?? null
    }
    if (hazard) this.lastHazardTick = this.tickN
    if (!hazard) this.pickUpWater()
    this.blackBox()
    this.voidGuard()
    this.totem()
    this.eat()
  }

  // The last ticks in and beside lava, written out once when it gets dangerous: a death in
  // there leaves nothing else to go by.
  blackBox() {
    const me = this.bot.entity
    if (me.isInLava) this.inLavaAt = this.tickN
    if (!(this.tickN - this.inLavaAt < 60)) { this.box = null; return }
    const p = me.position
    const keys = ['forward', 'back', 'left', 'right', 'jump', 'sneak'].filter((k) => this.bot.getControlState(k)).join('+')
    const at = (d) => this.bot.blockAt(p.offset(0, d, 0).floored())?.name
    const box = this.box ??= []
    box.push(`${this.tickN}: ${p.x.toFixed(2)} ${p.y.toFixed(2)} ${p.z.toFixed(2)} yaw ${me.yaw.toFixed(1)} ${keys || 'no keys'}, ${me.onGround ? 'on ground' : 'afloat'}, ${at(0)} on ${at(-1)}, ${this.bot.hazard}${this.climbing ? ', climbing' : ''}, since ${this.lavaSince}, closer ${this.closerAt}, to ${this.lavaTo}, dig ${this.bot.targetDigBlock?.name}`)
    if (box.length > 160) box.shift()
    if (this.bot.health < 7 && this.bot.health > 0 && !(this.tickN - this.boxAt < 1200)) {
      this.boxAt = this.tickN
      for (let i = 0; i < box.length; i += i < box.length - 40 ? 4 : 1) this.log('lava', box[i])
    }
  }

  // ---- controls owned by hazard reflexes ----
  hold(control, on = true) {
    // Off means off, also when a task pressed the key: a jump held by the swim
    // out of the water kept the bot floating under a roof until it drowned.
    if (on) this.controls.add(control)
    else this.controls.delete(control)
    this.setKey(control, on)
  }

  releaseControls() {
    for (const c of this.controls) this.setKey(c, false)
    this.controls.clear()
  }

  // Stop any path so it does not steer us back into the danger.
  pausePath() {
    const pf = this.bot.pathfinder
    if (pf && (pf.goal || pf.isMoving?.())) pf.setGoal(null)
  }

  // Take the main hand for the bucket. To be called every tick while we want it.
  takeHand() {
    if (!this.bot.handBusy) this.tookHand = true
    this.bot.handBusy = true
    this.handTick = this.tickN
  }

  // The off hand is free during a meal, but only once the food is in the hand:
  // two moves in the inventory at the same time would mix up the items.
  chewing() {
    return (this.eating || this.combat.eatingGapple) && FOOD_PRIORITY.includes(this.bot.heldItem?.name) && !this.bot.inventory.selectedItem
  }

  totem() {
    if (this.totemBusy) return
    const off = this.offhand()
    if (off && off.name === 'totem_of_undying') return
    const t = this.find('totem_of_undying')
    if (!t) return
    const { bot } = this
    // One click, the "swap with the off hand" key over its slot. It needs neither
    // the hand nor the cursor, so it also works in the middle of a jump or a meal.
    // The impossible state id makes the server send the whole bag back.
    const swap = async () => {
      const seen = once(bot, 'setWindowItems:0', { signal: AbortSignal.timeout(500) })
      bot._client.write('window_click', { windowId: 0, stateId: -1, slot: t.slot, mouseButton: 40, mode: 2, changedSlots: [], cursorItem: t.constructor.toNotch(null) })
      await seen
      if (this.offhand()?.name !== 'totem_of_undying') throw new Error('not in the hand')
    }
    const free = !bot.currentWindow && !bot.inventory.selectedItem
    if (!free && bot.handBusy && !this.chewing()) return
    this.totemBusy = true
    ;(free ? swap() : bot.equip(t, 'off-hand'))
      .then(() => { this.stats.totemsEquipped++; this.log('survival', 'totem in off-hand') })
      .catch(() => {})
      .finally(() => { this.totemBusy = false })
  }

  // Is there an enemy that can be on us before a meal is over?
  enemyClose() {
    const { bot, combat } = this
    // A player who is after us comes round the corner in a second or two.
    const t = combat.target ?? combat.enemy() // between two rounds of a chase there is no target
    if (t?.type === 'player' && t.isValid && t.position.distanceTo(bot.entity.position) < 16) return true
    return Object.values(bot.entities).some((e) => e !== bot.entity && e.isValid && (e === combat.target || isHostile(e) && !(combat.ignored.get(e.id) > Date.now())) &&
      e.position.distanceTo(bot.entity.position) < (shoots(e) ? 16 : 6) && combat.canSee(e))
  }

  async eat() {
    const bot = this.bot
    if (this.eating || bot.handBusy || bot.hazard && bot.hazard !== 'siege' || this.combat.fleeing) return
    if (bot.reflex?.wall?.closing) return // the hand holds the stones for the wall: food after it
    // Natural regen needs food >= 18, so top up early, like a pro does.
    const hungry = bot.food <= 17 || (bot.health < 20 && bot.food < 20)
    const urgent = bot.health <= 8 && bot.food < 20
    // Shot at by one we do not fight, such as a drowned out in the water: a golden
    // apple gives more than it takes from us meanwhile, on a full stomach too.
    const besieged = bot.health <= 8 && !this.combat.target && this.combat.cd.tick >= this.combat.gappleAfter &&
      !!(this.find('golden_apple') ?? this.find('enchanted_golden_apple')) && !this.combat.menace(5)
    if (!hungry && !besieged) return
    // After a player there is no target while he is out of reach, but it is still the
    // fight: from 18 food on we heal without a meal, and he gets away or heals as well.
    if (this.combat.hunting && bot.food >= 18 && !urgent && !besieged) return
    // Do not start a 32-tick meal in a fight unless we are low, and then only
    // in a gap: we stand still for all of it. An enemy we cannot see does not
    // count, so we can eat behind our own walls. At food 0 waiting kills too.
    // Between two digs combat has no target yet: whoever is that near counts too.
    // From 18 food on we heal without a meal, so under fire the shield does more.
    const foe = this.combat.target
    const shot = bot.food >= 18 && foe?.type === 'player' && /bow$/.test(foe.equipment?.[0]?.name ?? '') && this.combat.canSee(foe)
    const close = shot || this.enemyClose()
    if (!besieged && (this.combat.target || this.combat.group || close) && (!urgent || bot.food > 0 && close)) return
    // While an apple still works the next one would be wasted.
    const apples = this.combat.cd.tick >= this.combat.gappleAfter
    const foods = FOOD_PRIORITY.filter((n) => apples || !/golden_apple/.test(n)).map((n) => this.find(n)).filter(Boolean)
    // Golden apples are for a fight that goes badly, not for a small hunger.
    const food = (bot.health > 10 ? foods.find((i) => !/golden_apple/.test(i.name)) : besieged ? foods.find((i) => /golden_apple/.test(i.name)) : null) ?? foods[0]
    if (!food) return
    // With food in the hand the server refuses the block a path is digging.
    if (bot.targetDigBlock) { if (!urgent) return; bot.stopDigging() }
    this.eating = true
    bot.handBusy = true
    let eaten
    bot.meal = new Promise((r) => { eaten = r })
    try {
      // The server starts no meal while the shield is in use. Always send the
      // release: combat can have forgotten a shield that is still up.
      if (this.offhand()?.name === 'shield') { this.combat.shieldUp = false; bot.deactivateItem() }
      await bot.equip(food, 'hand')
      await bot.consume()
      this.stats.meals++
      this.log('survival', `ate ${food.name} (food ${bot.food}, hp ${bot.health.toFixed(1)})`)
    } catch (err) {
      this.log('survival', `eat failed: ${err.message}`)
      // What we take for food may be gone on the server's side: ask, or the same try fails for ever.
      if (/something else/.test(err.message)) await Promise.race([bot._syncWindow(bot.inventory), new Promise((r) => setTimeout(r, 600))]).catch(() => {})
    } finally {
      bot.handBusy = false
      this.eating = false
      bot.meal = null
      eaten()
    }
  }

  // What we will land on: the highest block under our middle or under a corner
  // of our body, because a ledge under one corner stops us too.
  groundBelow() {
    const { position: p, velocity: v } = this.bot.entity
    let best = null
    for (const [ox, oz] of [[0, 0], [0.29, 0.29], [0.29, -0.29], [-0.29, 0.29], [-0.29, -0.29]]) {
      // A corner we drift away from is past the ledge when we get there.
      if (ox * v.x < -0.01 || oz * v.z < -0.01) continue
      const c = p.offset(ox, 0, oz)
      // Beside a fence or a chest a corner is in its cell, but not above it.
      const over = (b) => b.shapes.some((s) => c.x >= b.position.x + s[0] && c.x <= b.position.x + s[3] && c.z >= b.position.z + s[2] && c.z <= b.position.z + s[5] && b.position.y + s[4] <= p.y + 0.01)
      for (let dy = 0; dy < 64; dy++) {
        const b = this.bot.blockAt(c.offset(0, -dy - 0.01, 0).floored())
        if (best && b && b.position.y < best.position.y) break
        if (!b || !(b.boundingBox === 'block' ? !ox || over(b) : !ox && (isWet(b) || b.name === 'lava'))) continue
        if (!best || b.position.y > best.position.y || best.boundingBox !== 'block') best = b
        break
      }
    }
    return best
  }

  // Use the water bucket on the top face of `block` (places water above it),
  // right after this tick's position packet. Equips the bucket if needed.
  // Returns true once the use is queued.
  bucketOnto(block, reason) {
    const bot = this.bot
    const bucket = this.waterBucket()
    if (!bucket) return false
    this.takeHand()
    if (bot.heldItem?.name !== 'water_bucket') {
      if (!this.equippingBucket) {
        this.equippingBucket = true
        bot.equip(bucket, 'hand').catch(() => {}).finally(() => { this.equippingBucket = false })
      }
      return false
    }
    bot.lookAt(block.position.offset(0.5, 1, 0.5), true)
    this.afterSend(() => bot.activateItem())
    this.water = { pos: block.position.offset(0, 1, 0), tick: this.tickN, reason }
    this.tookHand = false // checkWater gives it back
    return true
  }

  // A bucket use that did not take (still holding water 4 ticks later, no
  // water at the spot) is forgotten so the reflex can try again. Either way the
  // hand is free again: it can take long until we may pick the water up.
  checkWater() {
    const w = this.water
    if (!w || this.tickN - w.tick < 4 || w.checked) return
    w.checked = true
    const b = this.bot.blockAt(w.pos)
    if ((!b || b.name !== 'water') && this.bot.heldItem?.name === 'water_bucket') this.water = null
    if (!this.climbing && !this.clutchState && !this.tookHand) this.bot.handBusy = false
  }

  // Take back water we placed once the danger is over.
  pickUpWater() {
    const bot = this.bot
    const w = this.water
    if (!w || this.clutchState || this.pickingUp) return
    if (this.eating || this.combat.eatingGapple || this.combat.bow?.drawn) return // finish that first
    if (this.tickN - w.tick < 6) return
    if (this.tickN - w.tick > 600) { this.water = null; return }
    const b = bot.blockAt(w.pos)
    const bucket = this.find('bucket')
    const eye = bot.entity.position.offset(0, this.eyeHeight(), 0)
    if (!b || b.name !== 'water' || b.metadata !== 0 || !bucket) { this.water = null; return }
    if (eye.distanceTo(w.pos.offset(0.5, 0.5, 0.5)) > REACH - 0.3) return // walk back in reach first
    // The water keeps out lava that stands as high as we do: move on first.
    const feet = Math.floor(bot.entity.position.y + 0.1)
    if (bot.findBlock({ point: bot.entity.position, matching: (x) => x.name === 'lava', maxDistance: 5, useExtraInfo: (x) => x.position.y >= feet })) return
    // Leave it if lava is still next to it.
    if (bot.findBlock({ point: w.pos, matching: (x) => x.name === 'lava', maxDistance: 2 })) { this.water = null; return }
    this.pickingUp = true
    bot.handBusy = true
    bot.equip(bucket, 'hand')
      .then(() => bot.lookAt(w.pos.offset(0.5, 0.5, 0.5), true))
      .then(() => bot.activateItem())
      .catch(() => {})
      .finally(() => { this.pickingUp = false; this.water = null; bot.handBusy = false })
  }

  clutch() {
    const bot = this.bot
    const me = bot.entity
    // Pick the water back up after landing.
    if (this.clutchState) {
      const s = this.clutchState
      // In lava the water did not help, and lava() has to swim now.
      if (me.isInLava || this.tickN - s.tick > 60) { this.clutchState = null; bot.handBusy = false; return }
      // Still falling with a full bucket after the server has answered: the first
      // use was refused. Retry. Not before the answer: two ticks can come right
      // after each other, and a second use takes the water back up.
      if (s.answered && Date.now() - s.answered > 30 && !me.onGround && !me.isInWater && bot.heldItem?.name === 'water_bucket' && (s.retries ?? 0) < 3) {
        const g = this.groundBelow()
        if (g && me.position.y - (g.position.y + 1) + this.eyeHeight() <= REACH - 0.05) {
          bot.lookAt(g.position.offset(0.5, 1, 0.5), true)
          s.retries = (s.retries ?? 0) + 1
          s.answered = 0
          this.afterSend(() => this.pour(g.position.offset(0, 1, 0)))
        }
        return
      }
      if (me.onGround || me.isInWater) {
        if (!s.landedAt) s.landedAt = this.tickN
        if (this.tickN - s.landedAt >= 3 && !s.pickingUp) {
          s.pickingUp = true
          const water = bot.findBlock({ matching: (b) => b.name === 'water' && b.metadata === 0, maxDistance: 4 })
          const bucket = this.find('bucket')
          if (water && bucket) {
            bot.equip(bucket, 'hand')
              .then(() => bot.lookAt(water.position.offset(0.5, 0.5, 0.5), true))
              .then(() => bot.activateItem())
              .catch(() => {})
              .finally(() => { this.clutchState = null; bot.handBusy = false })
          } else {
            this.clutchState = null
            bot.handBusy = false
          }
        }
      }
      return
    }

    if (this.pauseClutch?.()) return
    if (process.env.DEBUG_CLUTCH && !me.onGround) this.log('debug', `y ${me.position.y.toFixed(2)} vy ${me.velocity.y.toFixed(2)} fall ${this.fall.toFixed(1)} held ${bot.heldItem?.name} water ${me.isInWater}`)
    this.braced = false
    if (this.blockClutch()) return
    if (me.onGround || me.isInWater || me.velocity.y > -0.3) return
    if (this.fall < 2.5) return
    const ground = this.groundBelow()
    if (!ground || isWet(ground)) return
    const dy = me.position.y - (ground.position.y + 1)
    const ticksToImpact = dy / Math.max(0.1, -me.velocity.y)
    const totalFall = this.fall + dy
    if (totalFall < 4) return // a fall under 4 blocks does no damage worth a bucket
    const bucket = this.waterBucket()
    if (!bucket) return
    // A meal goes on until the floor is near: in a fight a Wind Burst or a pearl puts us
    // 20 blocks up, and the bucket took a golden apple away 10 ticks before it was eaten.
    // Out of the bag it takes longer to get the bucket than out of the hotbar.
    if (this.chewing() && ticksToImpact > (bucket.slot >= 36 ? 5 : 16)) return
    // Pre-equip and look down early; place when the floor is in reach.
    this.takeHand()
    const held = bot.heldItem
    if (!held || held.name !== 'water_bucket') {
      if (!this.equippingBucket) {
        this.equippingBucket = true
        bot.equip(bucket, 'hand').catch(() => {}).finally(() => { this.equippingBucket = false })
      }
    }
    if (swallows(ground) && ticksToImpact < 8) { this.braced = true; this.hold('sneak') } // the server has to know before the bucket
    const eyeDist = dy + this.eyeHeight()
    const target = ground.position.offset(0.5, 1, 0.5)
    bot.lookAt(target, true)
    // The server ray-casts the bucket from our eyes with block reach 4.5, from
    // the position we are about to send: dy + eyeHeight <= 4.5.
    const vy = -me.velocity.y
    if (held && held.name === 'water_bucket' && eyeDist <= REACH - 0.01) {
      this.clutchState = { tick: this.tickN }
      this.tookHand = false // the end of the clutch gives it back
      this.releaseControls()
      if (swallows(ground)) this.hold('sneak')
      if (process.env.DEBUG_CLUTCH2) this.debugClutch(ground)
      this.afterSend(() => this.pour(ground.position.offset(0, 1, 0)))
      this.stats.clutches++
      this.log('survival', `water clutch: fall ${totalFall.toFixed(1)}, dy ${dy.toFixed(2)}, vy ${vy.toFixed(2)}, ticksToImpact ${ticksToImpact.toFixed(1)}`)
    }
  }

  // Use the bucket. Like the real client we have the water there at once, without
  // waiting for the answer. Without that we fall through it when it is late.
  pour(p) {
    const { bot } = this
    bot.activateItem()
    const s = this.clutchState
    bot._client.once('acknowledge_player_digging', () => { if (s) s.answered = Date.now() })
    const was = bot.blockAt(p)
    if (was?.boundingBox !== 'empty' || isWet(was)) return
    const water = bot.registry.blocksByName.water.minStateId
    bot._updateBlockState(p, water)
    setTimeout(() => {
      if (bot.heldItem?.name === 'water_bucket' && bot.blockAt(p)?.stateId === water) bot._updateBlockState(p, was.stateId) // it was refused
    }, 400)
  }

  // Knocked off a ledge, or stopped by an arrow in the middle of a jump: a block
  // against the side of the ledge, under our feet, before we are past it.
  blockClutch() {
    const bot = this.bot
    const me = bot.entity
    if (me.onGround || me.isInWater || me.isInLava || me.velocity.y > -0.05 || this.tickN < (this.nextBlock ?? 0)) return false
    const stone = this.stones()[0]
    if (!stone) return false
    const ground = this.groundBelow()
    // Four blocks do not hurt much, and with water in the bucket no depth does.
    if (ground && (this.waterBucket() || this.fall + me.position.y - ground.position.y - 1 < 8)) return false
    if ([[1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [0.7, -0.7], [-0.7, 0.7], [-0.7, -0.7]].some(([x, z]) => this.combat.lands(x, z, { hold: true }))) return false
    const p = me.position
    const cells = []
    // The top has to be under our feet when the server gets it.
    const top = Math.floor(p.y + 0.01)
    for (const y of [top - 1, top - 2]) {
      for (const [ox, oz] of [[0, 0], [0.28, 0], [-0.28, 0], [0, 0.28], [0, -0.28], [0.28, 0.28], [0.28, -0.28], [-0.28, 0.28], [-0.28, -0.28]]) {
        const c = new Vec3(Math.floor(p.x + ox), y, Math.floor(p.z + oz))
        if (bot.blockAt(c)?.boundingBox !== 'empty' || cells.some((k) => k.c.equals(c))) continue
        const v = [...SIDES, new Vec3(0, -1, 0)].find((d) => bot.blockAt(c.plus(d))?.boundingBox === 'block')
        if (v && c.offset(0.5, 0.5, 0.5).distanceTo(p.offset(0, this.eyeHeight(), 0)) < REACH) cells.push({ c, v })
      }
    }
    if (!cells.length) return false
    const { c, v } = cells[0]
    this.nextBlock = this.tickN + 2
    this.takeHand()
    this.stats.blockClutches = (this.stats.blockClutches ?? 0) + 1
    this.log('survival', `block clutch: ${stone.name} at ${c}, feet at ${p.y.toFixed(2)}`)
    const place = () => bot._genericPlace(bot.blockAt(c.plus(v)), v.scaled(-1), { swingArm: 'right', forceLook: true })
    if (bot.heldItem?.type === stone.type) place().catch(() => {})
    else bot.equip(stone, 'hand').then(place).catch(() => {})
    return true
  }

  debugClutch(ground) {
    const bot = this.bot
    const me = bot.entity
    const t0 = this.tickN
    const wp = ground.position.offset(0, 1, 0)
    const onUpd = (oldB, newB) => { if (newB && newB.position.equals(wp)) this.log('debug', `block at target -> ${newB.name} after ${this.tickN - t0} ticks, onGround ${me.onGround}`) }
    const onHp = () => this.log('debug', `health ${bot.health} at +${this.tickN - t0} ticks`)
    const onTick = () => { if (me.onGround) { this.log('debug', `landed at +${this.tickN - t0}`); bot.removeListener('physicsTick', onTick) } }
    bot.on('blockUpdate', onUpd)
    bot.on('health', onHp)
    bot.on('physicsTick', onTick)
    setTimeout(() => { bot.removeListener('blockUpdate', onUpd); bot.removeListener('health', onHp); bot.removeListener('physicsTick', onTick) }, 3000)
  }

  // ---- hazards ----

  isLava(b) { return !!b && (b.name === 'lava' || b.name === 'fire' || b.name === 'soul_fire' || b.name === 'magma_block' || /campfire$/.test(b.name)) }

  // A place the bot can stand: feet and head free and not lava, solid floor.
  standable(p) {
    const bot = this.bot
    const feet = bot.blockAt(p)
    const head = bot.blockAt(p.offset(0, 1, 0))
    const floor = bot.blockAt(p.offset(0, -1, 0))
    if (!feet || !head || !floor) return false
    if (feet.boundingBox !== 'empty' || head.boundingBox !== 'empty') return false
    if (this.isLava(feet) || this.isLava(head) || this.isLava(floor)) return false
    return floor.boundingBox === 'block' || isWet(floor)
  }

  nearestSafe(radius = 6, fits = () => true) {
    const me = this.bot.entity.position
    const base = me.floored()
    let best = null
    let bestD = Infinity
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dy = -1; dy <= 2; dy++) {
          const p = base.offset(dx, dy, dz)
          const d = Math.hypot(p.x + 0.5 - me.x, p.z + 0.5 - me.z) + Math.max(0, dy) * 0.5
          if (d >= bestD) continue
          if (this.standable(p) && fits(p)) { best = p; bestD = d }
        }
      }
    }
    return best
  }

  steerTo(p, { sprint = true, jump = true } = {}) {
    const bot = this.bot
    const me = bot.entity.position
    const yaw = Math.atan2(-(p.x + 0.5 - me.x), -(p.z + 0.5 - me.z))
    bot.look(yaw, 0, true)
    this.hold('forward')
    this.hold('sprint', sprint)
    this.hold('jump', jump)
    this.hold('sneak', false)
  }

  lava() {
    if (this.climbing) return 'lava'
    const bot = this.bot
    const me = bot.entity
    const feet = bot.blockAt(me.position.floored())
    const head = bot.blockAt(me.position.offset(0, 1.2, 0).floored())
    const inLava = me.isInLava || (feet && feet.name === 'lava') || (head && head.name === 'lava')
    // Once out, keep going until no lava is under or beside us: standing on
    // the rim with fire on us is how bots die after "escaping".
    // Our physics leaves out the outer tenth of the body, the server does not: one
    // stood on firm ground beside a pool, burned for half a minute and died of it.
    const grazed = !inLava && !this.hasFireResistance() && this.touched().some((b) => b.name === 'lava' && me.position.y < b.position.y + lavaTop(b))
    // Lava on all sides, and no better place in reach: untouched for five seconds will do.
    const stay = me.onGround && this.tickN - this.lavaSince > 100
    if (!inLava && !grazed && !(this.lavaSince != null && this.lavaNear(me.position) && !stay)) { this.lavaSince = this.lavaYaw = null; return null }
    if (this.lavaSince == null) { this.lavaSince = this.tickN; this.cliffTick = null; this.stats.lavaEscapes++
      this.pausePath()
      if (bot.targetDigBlock) bot.stopDigging()
      for (const c of ['forward', 'back', 'left', 'right', 'sneak']) this.setKey(c, false)
    }
    // Afloat we get up one block above the lava, no more: under a ledge two blocks up one
    // bobbed until it was dead.
    const top = me.onGround && !inLava ? Infinity : this.lavaLevel()
    const reach = (p) => p.y <= top + 1
    let safe = this.nearestSafe(6, (p) => reach(p) && !this.lavaNear(p.offset(0.5, 0, 0.5))) ?? this.nearestSafe(6, reach)
    if (!safe && inLava) {
      // Far out on a lake. The wide search is slow, so not on every tick.
      if (!(this.tickN - this.shoreTick < 20)) { this.shoreTick = this.tickN; this.shore = this.nearestSafe(24, (p) => reach(p) && this.straightOpen(me.position, p)) }
      safe = this.shore
    }
    const open = safe && this.straightOpen(me.position, safe)
    this.lavaTo = `${safe}${open ? '' : ' (shut)'}`
    // Water on ourselves turns the lava we stand in into water (and the
    // sources next to it into obsidian). Aim at the floor under the lava. Two
    // or more deep it only wets the bottom, so there it is the last resort.
    const below = inLava && !this.water && this.waterBucket() ? this.solidBelow(4) : null
    const shallow = below && me.position.y - (below.position.y + 1) < 1
    const splash = () => {
      if (!below || me.position.y + this.eyeHeight() - (below.position.y + 1) > REACH - 0.05) return false
      // Keep looking down this tick: the use packet carries our rotation.
      if (!this.bucketOnto(below, 'lava')) return false
      this.hold('forward', false)
      return true
    }
    if (shallow && splash()) return 'lava'
    // Walled in, or swimming against a wall: make a way out.
    const far = safe ? Math.hypot(safe.x + 0.5 - me.position.x, safe.z + 0.5 - me.position.z) : 99
    if (this.lavaSince === this.tickN || far < this.lavaFar - 0.15) { this.lavaFar = far; this.closerAt = this.tickN }
    // The nearest shore can be a cliff, where only a step cut into it gets us out.
    // One bot swam along such a wall to a flat shore 13 blocks away, and burnt.
    if (!inLava || this.lavaSince === this.tickN) this.cliff = null
    if (inLava && (!open || far > 5) && !(this.tickN - this.cliffTick < 20)) { this.cliffTick = this.tickN; this.cliff = this.lavaStep(9) }
    const cliffAt = this.cliff ? Math.hypot(this.cliff.c.x + 0.5 - me.position.x, this.cliff.c.z + 0.5 - me.position.z) : 99
    const nearer = cliffAt < (open ? far - 3 : 99)
    if (inLava && (!open || nearer || this.tickN - this.closerAt > 20) && this.tickN >= (this.climbAfter ?? 0)) {
      const way = this.lavaStep()
      if (way) { this.climbOut(way); return 'lava' }
      const leaks = !open && !(this.tickN - this.plugAt < 60) && this.lavaLeaks()
      if (leaks) { this.stopLeaks(leaks); return 'lava' }
      if (!shallow && splash()) return 'lava'
    }
    if (inLava && nearer) { this.steerTo(this.cliff.c, { jump: true }); return 'lava' }
    if (process.env.DEBUG_LAVA && this.tickN % 5 === 0) this.log('debug', `lava: pos ${me.position.x.toFixed(2)} ${me.position.y.toFixed(2)} ${me.position.z.toFixed(2)} in ${inLava} safe ${safe}`)
    if (!safe && grazed) safe = me.position.floored()
    // Out, on a block with lava round it: stay on it. We ran on toward a better place, and
    // were in the lava again until it killed us.
    if (me.onGround && !inLava && !grazed && !(safe && this.dryTo(safe))) {
      for (const c of ['forward', 'sprint', 'jump']) this.hold(c, false)
      this.hold('sneak')
      return 'lava'
    }
    if (safe) this.steerTo(safe, { jump: inLava })
    else {
      // No shore in sight: one way all the time gets us to one, floating does not.
      if (inLava) bot.look(this.lavaYaw ??= bot.entity.yaw, 0, true)
      this.hold('jump')
      this.hold('forward', inLava)
    }
    return 'lava'
  }

  // Firm ground all the way to p, not higher than we stand.
  dryTo(p) {
    const me = this.bot.entity.position
    const y = Math.floor(me.y + 0.01)
    if (p.y > y) return false
    const n = Math.ceil(Math.hypot(p.x + 0.5 - me.x, p.z + 0.5 - me.z) * 3)
    for (let i = 1; i <= n; i++) {
      const q = new Vec3(me.x + (p.x + 0.5 - me.x) * i / n, y, me.z + (p.z + 0.5 - me.z) * i / n).floored()
      if (this.isLava(this.bot.blockAt(q)) || this.bot.blockAt(q.offset(0, -1, 0))?.boundingBox !== 'block') return false
    }
    return true
  }

  // The highest lava block in our column, from a little under our feet up.
  lavaLevel() {
    const base = this.bot.entity.position.floored()
    const lava = (y) => this.bot.blockAt(new Vec3(base.x, y, base.z))?.name === 'lava'
    let y = base.y
    while (!lava(y) && y > base.y - 3) y--
    if (!lava(y)) return Infinity
    while (lava(y + 1)) y++
    return y
  }

  // The cheapest step out of the lava: a block level with the surface, there
  // already or placed by us, with two free or diggable blocks above it and
  // above us, and no lava next to what we open.
  lavaStep(r = 3) {
    const bot = this.bot
    const me = bot.entity.position
    const base = me.floored()
    const at = (p) => bot.blockAt(p)
    const lava = (p) => at(p)?.name === 'lava'
    const block = (p) => at(p)?.boundingBox === 'block'
    const loose = (p) => /gravel|sand$|concrete_powder/.test(at(p)?.name ?? '')
    const canBuild = this.stones().length > 0
    // Gravel holds only when the pile under it stands on something.
    const holds = (p) => { while (loose(p)) p = p.offset(0, -1, 0); return block(p) && !this.isLava(at(p)) }
    const opens = (p, from) => {
      if (!at(p) || this.isLava(at(p))) return Infinity
      for (const v of [...SIDES, new Vec3(0, 1, 0)]) if (!p.plus(v).equals(from) && this.isLava(at(p.plus(v)))) return Infinity
      if (!block(p)) return 0
      let n = at(p).diggable ? 1 : Infinity
      for (let q = p.offset(0, 1, 0); loose(q); q = q.offset(0, 1, 0)) n += 0.5
      return n
    }
    // Is there room for our whole width on the straight way to column c?
    const swim = (c) => [0.3, -0.3].every((ox) => [0.3, -0.3].every((oz) => [0, 1].every((h) => {
      const dx = c.x + 0.5 - me.x
      const dz = c.z + 0.5 - me.z
      for (let i = 0; i <= 6; i++) if (block(new Vec3(me.x + dx * i / 6 + ox, base.y + h, me.z + dz * i / 6 + oz).floored())) return false
      return true
    })))
    // A block needs something to hold on to: beside the step, or beside the
    // blocks we put under it and under us first.
    const down = new Vec3(0, -1, 0)
    const beside = (p) => [down, ...SIDES].some((v) => block(p.plus(v)))
    const anchored = (floor, c) => beside(floor) || beside(floor.plus(down)) || beside(c.plus(down))
    // Nothing in the lava to hold on to, but something hangs over it: a block goes under that
    // first, and the step beside it.
    const under = (floor, c) => SIDES.map((v) => floor.plus(v)).find((p) => !p.equals(c) && lava(p) && block(p.offset(0, 1, 0)))
    let best = null
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
      let c = base.offset(dx, 0, dz)
      if (!lava(c) && !lava(c = c.offset(0, -1, 0))) continue
      if ((dx || dz) && !swim(c)) continue
      while (lava(c.offset(0, 1, 0))) c = c.offset(0, 1, 0)
      const own = [c.offset(0, 1, 0), c.offset(0, 2, 0)]
      for (const v of SIDES) {
        const floor = c.plus(v)
        const build = lava(floor)
        const via = build && canBuild && !anchored(floor, c) ? under(floor, c) : null
        if (build ? !canBuild || !via && !anchored(floor, c) : !holds(floor)) continue
        const cells = [...own, floor.offset(0, 2, 0), floor.offset(0, 1, 0)]
        const cost = cells.reduce((n, p) => n + opens(p, c), 0) + Math.hypot(dx, dz) * 1.5 + (build ? 0.7 : 0) + (via ? 0.7 : 0)
        if (cost < (best?.cost ?? Infinity)) best = { cost, c, to: floor.offset(0, 1, 0), cells, build, via }
      }
    }
    return best
  }

  // In a narrow tunnel of our own into which lava runs: the few cells beside and above our
  // body that it comes from, the upper ones first and the one under us last. Null when there are too many, or none.
  lavaLeaks() {
    const base = this.bot.entity.position.floored()
    const lava = (p) => this.bot.blockAt(p)?.name === 'lava'
    const cells = [base.offset(0, 2, 0), ...[1, 0].flatMap((y) => SIDES.map((v) => base.offset(v.x, y, v.z))), base.offset(0, -1, 0)].filter(lava)
    return cells.length && cells.length <= 4 && this.stones().length ? cells : null
  }

  // Shut them, and what is in here with us runs dry: half a second later in the Nether. One came
  // through a portal, dug down beside it, and the lava that followed him in had no other end.
  async stopLeaks(cells) {
    const bot = this.bot
    this.climbing = true
    this.tookHand = false
    bot.handBusy = true
    this.stats.lavaPlugs = (this.stats.lavaPlugs ?? 0) + 1
    const t0 = Date.now()
    this.log('survival', `lava runs into our tunnel at ${bot.entity.position.floored()}: shutting ${cells.length} cells`)
    try {
      this.hold('forward', false)
      this.hold('jump', false)
      for (const p of cells) {
        // Over a hole full of it: up a little, or our feet are in the way of the block.
        const under = p.y < Math.floor(bot.entity.position.y + 0.3) && p.x === Math.floor(bot.entity.position.x) && p.z === Math.floor(bot.entity.position.z)
        if (under) for (const t = Date.now(); Date.now() - t < 700 && bot.entity.position.y < p.y + 1.02;) { this.hold('jump'); await new Promise((r) => setTimeout(r, 25)) }
        for (let i = 0; i < 2 && !(await this.fillCell(p)); i++);
        this.hold('jump', false)
      }
      const base = bot.entity.position.floored()
      while (Date.now() - t0 < 2500 && bot.health > 0 && [0, 1].some((y) => bot.blockAt(base.offset(0, y, 0))?.name === 'lava')) await new Promise((r) => setTimeout(r, 25))
    } finally {
      this.log('survival', `${bot.entity.isInLava ? 'still in the lava' : 'out of the lava'} after ${Date.now() - t0} ms, health ${bot.health.toFixed(1)}`)
      this.climbing = false
      this.climbAfter = this.tickN + 5
      this.plugAt = this.tickN
      bot.handBusy = false
    }
  }

  stones() {
    return this.bot.inventory.items().filter((i) => /^(cobblestone|cobbled_deepslate|netherrack|blackstone|stone|deepslate|tuff|dirt|basalt)$/.test(i.name))
  }

  // Put a block into cell p, against anything solid next to it.
  async fillCell(p) {
    const bot = this.bot
    const near = [new Vec3(0, -1, 0), ...SIDES, new Vec3(0, 1, 0)].filter((d) => bot.blockAt(p.plus(d))?.boundingBox === 'block')
    // A click on a chest opens it. Crouched, the block goes on it.
    const plain = near.find((d) => !OPENS.test(bot.blockAt(p.plus(d)).name))
    const v = plain ?? near[0]
    const stone = this.stones()[0]
    if (!v || !stone) return false
    if (bot.heldItem?.type !== stone.type) await bot.equip(stone, 'hand')
    const crouch = !plain && !bot.getControlState('sneak')
    if (crouch) { bot.setControlState('sneak', true); await new Promise((r) => setTimeout(r, 75)) }
    // The library waits five seconds for a block the server refused.
    await Promise.race([bot._placeBlockWithOptions(bot.blockAt(p.plus(v)), v.scaled(-1), { forceLook: true, swingArm: 'right' }).catch(() => {}), new Promise((r) => setTimeout(r, 300))])
    if (crouch) bot.setControlState('sneak', false)
    return bot.blockAt(p)?.boundingBox === 'block'
  }

  async climbOut({ c, to, cells, build, via }) {
    const bot = this.bot
    const me = bot.entity
    this.climbing = true
    this.tookHand = false
    bot.handBusy = true
    this.stats.lavaClimbs = (this.stats.lavaClimbs ?? 0) + 1
    const wait = async (ms, done) => { for (const t0 = Date.now(); Date.now() - t0 < ms && bot.health > 0;) { if (done()) return true; await new Promise((r) => setTimeout(r, 25)) } return done() }
    const over = (p) => Math.abs(p.x + 0.5 - me.position.x) < 0.25 && Math.abs(p.z + 0.5 - me.position.z) < 0.25
    const t0 = Date.now()
    const note = (s) => { if (process.env.DEBUG_LAVA) this.log('debug', `step out: ${s} after ${Date.now() - t0} ms, y ${me.position.y.toFixed(2)}, held ${bot.heldItem?.name}`) }
    this.log('survival', `walled in with lava at ${me.position.floored()}: a step ${build ? 'built' : 'cut'} at ${to}`)
    try {
      // up to the surface, in the middle of the column
      const up = () => {
        const there = over(c)
        if (there) { this.hold('forward', false); this.hold('jump') } else this.steerTo(c, { sprint: false, jump: true }) // or we sink on the way
        return there && me.position.y >= c.y + 0.02
      }
      if (!(await wait(1500, up))) return
      note('at the surface')
      const todo = () => cells.map((p) => bot.blockAt(p)).filter((b) => b?.boundingBox === 'block')
      // Something to stand on: digging while afloat takes five times as long.
      const under = c.offset(0, -1, 0)
      if (todo().length || build) for (let i = 0; i < 3 && this.isLava(bot.blockAt(under)) && await wait(500, up); i++) if (await this.fillCell(under)) break
      const floor = to.offset(0, -1, 0)
      if (via) for (let i = 0; i < 2 && !(await this.fillCell(via)); i++) await wait(300, up)
      if (build) {
        for (let i = 0; i < 2 && !(await this.fillCell(floor)); i++) await this.fillCell(floor.offset(0, -1, 0))
        if (bot.blockAt(floor)?.boundingBox !== 'block') return
        // Out in the lake the one under us has only the step to hold on to.
        if (todo().length && this.isLava(bot.blockAt(under)) && await this.fillCell(floor.offset(0, -1, 0)) && await wait(500, up)) await this.fillCell(under)
      }
      if (todo().length) {
        this.hold('jump', false)
        await wait(600, () => me.onGround)
        note(me.onGround ? 'standing' : 'afloat')
        for (let n = 0, b; n < 12 && (b = todo()[0]); n++) {
          const tool = bot.pathfinder?.bestHarvestTool?.(b)
          if (tool && bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand')
          await bot.dig(b, true)
        }
      }
      note('open')
      await wait(2000, () => { this.steerTo(to, { sprint: false }); return me.onGround && me.position.y >= to.y - 0.05 && over(to) })
    } catch (err) {
      note(err.message)
    } finally {
      this.hold('forward', false) // or it carries us over the far edge
      this.log('survival', `${me.position.y >= to.y - 0.05 ? 'out of the lava' : 'still in the lava'} after ${Date.now() - t0} ms, health ${bot.health.toFixed(1)}`)
      this.climbing = false
      this.climbAfter = this.tickN + 5
      bot.handBusy = false
    }
  }

  // A magma block burns whoever stands on it, and under water its bubbles pull
  // a swimmer down onto it, so swimming up does not help. Sneaking stops the
  // damage: sneak sideways out of the bubbles. With no way out, break it.
  magma() {
    const bot = this.bot
    const me = bot.entity
    const base = me.position.floored()
    const pulls = (b) => b?.name === 'bubble_column' && String(b.getProperties().drag) === 'true'
    const floor = this.solidBelow(1)
    // They pull as long as any part of us touches them.
    const inBubbles = [0, 1].some((h) => [[0.31, 0.31], [0.31, -0.31], [-0.31, 0.31], [-0.31, -0.31]].some(([dx, dz]) => pulls(bot.blockAt(me.position.offset(dx, h, dz).floored()))))
    if (!inBubbles && !(me.isInWater && floor?.name === 'magma_block')) { this.magmaSince = null; return null }
    if (this.magmaSince == null) { this.magmaSince = this.tickN; this.stats.magmaEscapes++ }
    this.pausePath()
    const inside = this.tickN - this.magmaSince
    let out = null
    let outD = Infinity
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        for (const dy of [0, 1]) {
          const d = Math.hypot(base.x + dx + 0.5 - me.position.x, base.z + dz + 0.5 - me.position.z) + dy
          if (d >= outD) continue
          const p = base.offset(dx, dy, dz)
          const cells = [0, 1].map((h) => bot.blockAt(p.offset(0, h, 0)))
          if (cells.some((b) => !b || b.boundingBox !== 'empty' || b.name === 'bubble_column' || this.isLava(b))) continue
          if (bot.blockAt(p.offset(0, -1, 0))?.name === 'magma_block') continue
          if (!this.straightOpen(me.position, p)) continue
          out = p
          outD = d
        }
      }
    }
    if (out && inside < 200) {
      const climb = out.y > base.y || me.isCollidedHorizontally
      this.steerTo(out, { sprint: false, jump: climb })
      this.hold('sneak', !climb)
      return 'magma'
    }
    this.hold('forward', false)
    this.hold('jump', false)
    this.hold('sneak')
    // Never open lava below us.
    if (me.onGround && floor?.name === 'magma_block' && !this.isLava(bot.blockAt(floor.position.offset(0, -1, 0)))) this.breakBlock(floor)
    return 'magma'
  }

  // The blocks our body is in.
  touched() {
    const p = this.bot.entity.position
    return [0, 1, 1.79].flatMap((h) => [[0.29, 0.29], [0.29, -0.29], [-0.29, 0.29], [-0.29, -0.29]].map(([x, z]) => this.bot.blockAt(p.offset(x, h, z).floored()))).filter(Boolean)
  }

  // In a fire or on a campfire, or on magma on dry land. Netherrack burns for
  // ever, so waiting does not help: punch the fire out, step off the others. A
  // path that only crosses it goes on, and so does everything else when there
  // is no safe way off.
  hot() {
    const bot = this.bot
    const me = bot.entity
    const from = me.position
    if (me.isInWater || bot.pathfinder?.isMoving?.() || this.hasFireResistance()) { this.hotSince = null; return null }
    const burning = this.touched().filter((b) => /fire$/.test(b.name) && String(b.getProperties().lit) !== 'false')
    const onMagma = me.onGround && !bot.controlState.sneak && bot.blockAt(from.offset(0, -0.01, 0).floored())?.name === 'magma_block'
    // Every burn takes us off the ground for a tick: that is not a way out.
    if (burning.length || onMagma) this.hotTick = this.tickN
    else { if (!(this.tickN - this.hotTick < 5)) this.hotSince = null; return null }
    this.hotSince ??= this.tickN
    const inside = this.tickN - this.hotSince
    if (inside < 3 || inside > 110) return null
    const flame = burning.find((b) => !/campfire$/.test(b.name))
    if (flame && inside < 40) {
      // One punch does it, whatever is in the hand.
      if (!this.punching) { this.punching = true; bot.dig(flame, true).catch(() => {}).finally(() => { this.punching = false }) }
      return 'fire'
    }
    const footing = (p) => {
      for (let i = 0; i <= 12; i++) {
        const q = new Vec3(from.x + (p.x + 0.5 - from.x) * i / 12, p.y, from.z + (p.z + 0.5 - from.z) * i / 12)
        if (![0, 1, 2, 3].some((h) => bot.blockAt(q.offset(0, -h, 0).floored())?.boundingBox === 'block')) return false
      }
      return true
    }
    const out = this.nearestSafe(6, (p) => this.straightOpen(from, p) && this.lavaFree(from, p) && footing(p))
    if (!out) return null
    this.pausePath()
    this.steerTo(out, { sprint: false, jump: out.y > Math.floor(from.y + 0.01) || me.isCollidedHorizontally })
    return 'magma' // the name under which only this reflex steers
  }

  // We sink into powder snow, freeze after seven seconds and cannot climb out.
  // It breaks fast, so clear every block of it we touch. A path that crosses it
  // gets some time to do so.
  snow() {
    const snow = this.touched().find((b) => b.name === 'powder_snow')
    if (!snow) { this.snowSince = null; return null }
    this.snowSince ??= this.tickN
    if (this.tickN - this.snowSince < (this.bot.pathfinder?.isMoving?.() ? 60 : 5)) return null
    // In the air it takes five times as long.
    if (this.bot.entity.onGround || this.tickN - this.snowSince > 80) this.breakBlock(snow)
    return 'powder snow'
  }

  // Dig one block with the best tool we have, unless we are digging already.
  breakBlock(b) {
    const bot = this.bot
    if (!b?.diggable || this.digging || bot.targetDigBlock || bot.handBusy) return
    this.digging = true
    bot.handBusy = true
    this.log('survival', `breaking ${b.name} to get out`)
    const tool = bot.pathfinder?.bestHarvestTool?.(b)
    Promise.resolve(tool && bot.equip(tool, 'hand')).then(() => bot.dig(b, true)).catch(() => {}).finally(() => { this.digging = false; bot.handBusy = false })
  }

  // Can we go in a straight line from here to block p, feet and head free?
  // No lava on, under or right beside the straight way to `p`.
  lavaFree(from, p) {
    const dx = p.x + 0.5 - from.x
    const dz = p.z + 0.5 - from.z
    const n = Math.ceil(Math.hypot(dx, dz) * 2) || 1
    for (let i = 0; i <= n; i++) {
      for (const [ox, oz] of [[0.6, 0.6], [0.6, -0.6], [-0.6, 0.6], [-0.6, -0.6]]) {
        for (const h of [0, -1, -2]) if (this.bot.blockAt(new Vec3(from.x + (dx * i) / n + ox, from.y + h, from.z + (dz * i) / n + oz).floored())?.name === 'lava') return false
      }
    }
    return true
  }

  straightOpen(from, p) {
    const dx = p.x + 0.5 - from.x
    const dz = p.z + 0.5 - from.z
    const n = Math.ceil(Math.hypot(dx, dz) * 3)
    for (let i = 1; i <= n; i++) {
      for (const h of [0, 1]) {
        const b = this.bot.blockAt(new Vec3(from.x + (dx * i) / n, p.y + h, from.z + (dz * i) / n).floored())
        if (!b || b.boundingBox === 'block') return false
      }
    }
    return true
  }

  // Lava under any corner of our hitbox, or in a block beside our feet.
  lavaNear(pos) {
    const bot = this.bot
    for (const [dx, dz] of [[0.3, 0.3], [0.3, -0.3], [-0.3, 0.3], [-0.3, -0.3], [0, 0]]) {
      for (const dy of [0, -0.5]) {
        const b = bot.blockAt(pos.offset(dx, dy, dz).floored())
        if (b && b.name === 'lava') return true
      }
    }
    const f = pos.floored()
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const b = bot.blockAt(f.offset(dx, 0, dz))
      if (b && b.name === 'lava') return true
    }
    return false
  }

  solidBelow(max) {
    const p = this.bot.entity.position
    for (let dy = 0; dy <= max; dy++) {
      const b = this.bot.blockAt(p.offset(0, -dy - 0.01, 0).floored())
      if (b && b.boundingBox === 'block') return b
    }
    return null
  }

  onFire() {
    const flags = this.bot.entity.metadata?.[0]
    return typeof flags === 'number' && (flags & 0x01) !== 0
  }

  fire() {
    const bot = this.bot
    const me = bot.entity
    if (!this.onFire() || me.isInWater) return null
    if (this.hasFireResistance()) return null
    // The bucket would knock a meal out of our hand. And in a fight with a player
    // the flames cost less than turning our back on him: water comes after.
    if (this.eating || this.combat.eatingGapple || this.combat.target?.type === 'player') return null
    if (!this.fireSince) { this.fireSince = this.tickN; this.stats.fireOut++ }
    // A water bucket at our feet puts it out at once.
    if (!this.water && this.waterBucket() && me.onGround) {
      const feet = bot.blockAt(me.position.floored())
      const below = bot.blockAt(me.position.offset(0, -0.01, 0).floored())
      if (feet && feet.boundingBox === 'empty' && !this.isLava(feet) && below && below.boundingBox === 'block') {
        this.bucketOnto(below, 'fire')
        this.hold('forward', false)
        return 'fire'
      }
    }
    // Otherwise walk into water within ~5 blocks, but not through the lava we
    // have just climbed out of.
    const w = bot.findBlocks({ matching: bot.registry.blocksByName.water.id, maxDistance: 5, count: 40 }).find((p) => this.lavaFree(me.position, p))
    if (w) { this.steerTo(w, { jump: false }); return 'fire' }
    return null // nothing to do; burning out is better than freezing in place
  }

  hasFireResistance() {
    const eff = this.bot.entity.effects ?? {}
    const id = this.bot.registry.effectsByName?.FireResistance?.id // the data has these names in camel case
    return id !== undefined && !!eff[id]
  }

  drown() {
    const bot = this.bot
    const me = bot.entity
    const eye = bot.blockAt(me.position.offset(0, this.eyeHeight(), 0).floored())
    const headWet = isWet(eye)
    if (!headWet) { this.drowning = this.airLow = false; return null }
    if (bot.swimming === 'to air') { this.drowning = this.airLow = false; return null }
    const air = bot.oxygenLevel ?? 20
    const pathing = bot.pathfinder?.isMoving?.()
    // Let a path that swims keep control until the air gets low.
    // With no way to air we have to dig, and that takes much longer.
    // Once we take over, keep at it until the head is out.
    if ((pathing || bot.swimming) && !this.airLow) {
      if (air > 10 && (air > 17 || this.tickN % 10 || this.wayToAir())) return null
      this.airLow = true
    }
    if (!this.drowning) { this.drowning = true; if (air <= 10) this.stats.drownSaves++ }
    if (pathing) this.pausePath()
    // Swim up. If the way up is blocked, take the shortest swim to air.
    // Four up: a lid that can be dug from the floor is seen from the floor.
    const up = [1, 2, 3, 4].map((d) => bot.blockAt(me.position.offset(0, this.eyeHeight() + d, 0).floored()))
    // Air comes first, even when a ceiling follows right above it: in a flooded
    // cave with a low roof, swimming up is all it takes.
    const first = up.find((b) => b && !isWet(b))
    const blocked = first?.boundingBox === 'block'
    const way = this.wayToAir() ?? (blocked ? this.farAir(first) : null)
    if (way) { this.swimTo(way); return 'drowning' }
    if (blocked) {
      // Shut in: dig up. That is five times faster standing than floating, so
      // sink to the floor first when we can reach the lid from there.
      const lid = first
      const floor = this.solidBelow(4)
      const stand = floor && lid.position.y - (floor.position.y + 1 + this.eyeHeight()) < 4
      this.hold('forward', false)
      this.hold('sneak', false)
      this.hold('jump', !stand)
      if (!stand || me.onGround) this.breakBlock(lid)
      return 'drowning'
    }
    this.hold('sneak', false) // left over from the magma escape
    this.hold('jump')
    this.hold('forward', false)
    return 'drowning'
  }

  // The next cell on a long swim to air, or null when it is quicker to dig
  // through the lid. The wide search is slow, so keep to the way it found.
  farAir(lid) {
    const { x, y, z } = this.bot.entity.position.floored()
    const here = () => this.route?.findIndex((c) => c.x === x && c.y === y && c.z === z) ?? -1
    if (here() < 0 && !(this.tickN - this.routeTick < 20)) { this.routeTick = this.tickN; this.route = this.airRoute(40, 6000) }
    if (!this.route) return null
    const tool = this.bot.pathfinder?.bestHarvestTool?.(lid)
    if (lid.digTime(tool?.type ?? null, false, true, false) < this.route.length * 450) return null
    return this.route[here() + 1] ?? null
  }

  // The first cell on the shortest swim to a place where our head is in the
  // air, or null.
  wayToAir() { return this.airRoute(16, 600)?.[1] ?? null }

  // The way there, from our own cell on. A cell is where our feet are; the head
  // needs the one above.
  airRoute(max, cells) {
    const bot = this.bot
    const at = (x, y, z) => bot.blockAt(new Vec3(x, y, z))
    const open = (b) => b && b.boundingBox !== 'block' && b.name !== 'lava'
    const s = bot.entity.position.floored()
    const queue = [{ x: s.x, y: s.y, z: s.z, n: 0, from: null }]
    const seen = new Set([`${s.x},${s.y},${s.z}`])
    for (let i = 0; i < queue.length && i < cells; i++) {
      const c = queue[i]
      if (c.n && !isWet(at(c.x, c.y + 1, c.z))) {
        const route = []
        for (let step = c; step; step = step.from) route.unshift(step)
        return route
      }
      if (c.n >= max) continue
      for (const [dx, dy, dz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]) {
        const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz, n: c.n + 1, from: c }
        const k = `${n.x},${n.y},${n.z}`
        if (seen.has(k)) continue
        seen.add(k)
        if (open(at(n.x, n.y, n.z)) && open(at(n.x, n.y + 1, n.z))) queue.push(n)
      }
    }
    return null
  }

  // Swim to a cell next to ours: over to its middle first, then up or down.
  // Line up with the opening before going in, or a current holds us against
  // the corner beside it until we drown.
  swimTo(c) {
    const bot = this.bot
    const p = bot.entity.position
    let dx = c.x + 0.5 - p.x
    let dz = c.z + 0.5 - p.z
    if (c.x !== Math.floor(p.x) && Math.abs(dz) > 0.18) dx = 0
    else if (c.z !== Math.floor(p.z) && Math.abs(dx) > 0.18) dz = 0
    const off = Math.hypot(dx, dz)
    const level = c.y === Math.floor(p.y)
    bot.look(Math.atan2(-dx, -dz), 0, true)
    this.hold('forward', off > 0.15)
    this.hold('sprint', false)
    this.hold('jump', c.y > p.y || level && p.y < c.y + 0.15)
    this.hold('sneak', c.y < Math.floor(p.y))
  }

  suffocate() {
    const bot = this.bot
    // In bed the eyes are down on the pillow. Taken for standing, one dug out the low ceiling over
    // its bed, the lake above came in, and the bed was lost: no sleep in all the nights after it.
    if (bot.isSleeping) { this.inWall = 0; return null }
    const me = bot.entity
    // The game looks at a box round our eyes, 0.48 wide, not only at one block.
    const chokes = (b) => b && b.boundingBox === 'block' && !b.transparent && !/glass|leaves/.test(b.name)
    const eye = [[0, 0], [0.24, 0.24], [0.24, -0.24], [-0.24, 0.24], [-0.24, -0.24]]
      .map(([x, z]) => bot.blockAt(me.position.offset(x, this.eyeHeight(), z).floored())).find(chokes)
    if (!eye) { this.inWall = 0; return null }
    // A teleport or a chunk arriving late can put us in a block for a tick.
    if (++this.inWall < 5) return null
    this.takeHand() // a fight on top of it would stop the digging, and the steps
    // A step to the side is quicker than digging: blocks we are in do not hold us.
    const cell = me.position.floored()
    const out = this.inWall < 40 && SIDES.map((s) => cell.plus(s)).filter((p) => this.standable(p))
      .sort((a, b) => a.offset(0.5, 0, 0.5).distanceTo(me.position) - b.offset(0.5, 0, 0.5).distanceTo(me.position))[0]
    if (out && !this.digging) { this.pausePath(); this.steerTo(out, { sprint: false, jump: false }); return 'suffocation' }
    this.hold('forward', false)
    if (this.digging) return 'suffocation'
    if (!bot.canDigBlock?.(eye) && eye.hardness < 0) return null // bedrock: nothing to do
    this.digging = true
    this.stats.digOuts++
    this.pausePath()
    const tool = bot.pathfinder?.bestHarvestTool?.(eye)
    Promise.resolve(tool && bot.equip(tool, 'hand')).then(() => bot.dig(eye, true)).catch(() => {}).finally(() => { this.digging = false })
    return 'suffocation'
  }

  // Sneak at the edge of a deadly drop (or the void) so walking never takes
  // us off it. Only fires for drops a path would never plan, and not when the
  // gap is a short parkour jump with ground on the far side.
  voidGuard() {
    const bot = this.bot
    const me = bot.entity
    const moving = me.onGround && (bot.controlState.forward || bot.controlState.back || bot.controlState.left || bot.controlState.right ||
      Math.hypot(me.velocity.x, me.velocity.z) > 0.01)
    if (!moving || bot.hazard || this.bridging()) { this.releaseVoidSneak(); return }
    let dx = me.velocity.x
    let dz = me.velocity.z
    const len = Math.hypot(dx, dz)
    if (len < 0.01) {
      // Not moving yet: use the facing direction.
      dx = -Math.sin(me.yaw); dz = -Math.cos(me.yaw)
    } else { dx /= len; dz /= len }
    const p = me.position
    const ahead = (d) => p.offset(dx * d, 0, dz * d)
    if (!this.deadlyColumn(ahead(0.7))) { this.releaseVoidSneak(); return }
    // A gap with ground within 4 blocks on the far side is a parkour jump.
    for (let d = 1.7; d <= 4.2; d += 1) if (!this.deadlyColumn(ahead(d), 1)) { this.releaseVoidSneak(); return }
    if (!this.voidSneak) { this.stats.voidStops++; this.log('survival', 'void edge: sneaking') }
    this.voidSneak = true
    bot.setControlState('sneak', true)
  }

  releaseVoidSneak() {
    if (!this.voidSneak) return
    this.voidSneak = false
    this.bot.setControlState('sneak', false)
  }

  bridging() { return !!this.bot.mobility?.bridging }

  // True if there is nothing to land on below `p` (within a deadly drop), or
  // nothing at all down to the bottom of the world.
  deadlyColumn(p, slack = 0) {
    const bot = this.bot
    const x = Math.floor(p.x)
    const z = Math.floor(p.z)
    const y0 = Math.floor(p.y) - 1 + slack
    const minY = bot.game?.minY ?? -64
    const limit = this.waterBucket() ? y0 - minY + 1 : DEADLY_DROP + 1
    for (let i = 0; i < limit && y0 - i >= minY; i++) {
      const b = bot.blockAt(new (bot.entity.position.constructor)(x, y0 - i, z))
      if (!b) return false // unloaded: do not guess
      if (b.boundingBox === 'block' || isWet(b)) return false
    }
    return true
  }
}
