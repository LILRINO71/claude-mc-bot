// Survival reflexes, checked every physics tick:
//  - totem: keep a Totem of Undying in the off-hand
//  - eat: eat when hungry, or when hurt and not full, if not mid-fight swing
//  - clutch: water-bucket MLG when a fall would hurt, then pick the water back up
//
// bot.handBusy is set while a reflex owns the main hand, so combat does not
// swap the weapon back in the middle of it.

const FOOD_PRIORITY = [
  'enchanted_golden_apple', 'golden_apple', 'golden_carrot', 'cooked_beef', 'cooked_porkchop',
  'cooked_mutton', 'cooked_salmon', 'cooked_chicken', 'cooked_cod', 'cooked_rabbit', 'baked_potato',
  'bread', 'pumpkin_pie', 'beetroot_soup', 'mushroom_stew', 'rabbit_stew', 'carrot', 'apple',
  'melon_slice', 'sweet_berries', 'glow_berries', 'cookie', 'beef', 'porkchop', 'mutton', 'potato',
]

export class SurvivalReflex {
  constructor(bot, combat, log) {
    this.bot = bot
    this.combat = combat
    this.log = log
    this.fall = 0 // our own fall-distance counter (prismarine-physics has none)
    this.lastY = null
    this.eating = false
    this.clutchState = null // { placedAt: Vec3, tick }
    this.tickN = 0
    this.stats = { clutches: 0, clutchFails: 0, totemsEquipped: 0, meals: 0 }
    bot.on('physicsTick', () => { this.tickN++; try { this.tick() } catch (err) { this.log('error', `survival tick: ${err.message}`) } })
    bot.on('health', () => { if (bot.health <= 0) this.fall = 0 })
  }

  find(name) {
    return this.bot.inventory.items().find((i) => i.name === name)
  }

  offhand() {
    return this.bot.inventory.slots[45]
  }

  tick() {
    const bot = this.bot
    const me = bot.entity
    if (!me) return

    // Fall tracking.
    const y = me.position.y
    if (this.lastY !== null && !me.onGround && !me.isInWater && y < this.lastY) this.fall += this.lastY - y
    if (me.onGround || me.isInWater) this.fall = 0
    this.lastY = y

    this.clutch()
    this.totem()
    this.eat()
  }

  totem() {
    if (this.bot.handBusy || this.totemBusy) return
    const off = this.offhand()
    if (off && off.name === 'totem_of_undying') return
    const t = this.find('totem_of_undying')
    if (!t) return
    this.totemBusy = true
    this.bot.equip(t, 'off-hand')
      .then(() => { this.stats.totemsEquipped++; this.log('survival', 'totem in off-hand') })
      .catch(() => {})
      .finally(() => { this.totemBusy = false })
  }

  async eat() {
    const bot = this.bot
    if (this.eating || bot.handBusy) return
    // Natural regen needs food >= 18, so top up early, like a pro does.
    const hungry = bot.food <= 17 || (bot.health < 20 && bot.food < 20)
    const urgent = bot.health <= 8 && bot.food < 20
    if (!hungry) return
    // Do not start a 32-tick meal next to an enemy unless we are low.
    if (this.combat.target && !urgent) return
    const food = FOOD_PRIORITY.map((n) => this.find(n)).find(Boolean)
    if (!food) return
    this.eating = true
    bot.handBusy = true
    try {
      await bot.equip(food, 'hand')
      await bot.consume()
      this.stats.meals++
      this.log('survival', `ate ${food.name} (food ${bot.food}, hp ${bot.health.toFixed(1)})`)
    } catch (err) {
      this.log('survival', `eat failed: ${err.message}`)
    } finally {
      bot.handBusy = false
      this.eating = false
    }
  }

  groundBelow() {
    const p = this.bot.entity.position
    for (let dy = 0; dy < 64; dy++) {
      const b = this.bot.blockAt(p.offset(0, -dy - 0.01, 0).floored())
      if (b && b.boundingBox === 'block') return b
      if (b && (b.name === 'water' || b.name === 'lava')) return b
    }
    return null
  }

  clutch() {
    const bot = this.bot
    const me = bot.entity
    // Pick the water back up after landing.
    if (this.clutchState) {
      const s = this.clutchState
      if (this.tickN - s.tick > 60) { this.clutchState = null; bot.handBusy = false; return }
      // Still falling with a full bucket: the first use did not land. Retry.
      if (!me.onGround && !me.isInWater && bot.heldItem?.name === 'water_bucket' && (s.retries ?? 0) < 3) {
        const g = this.groundBelow()
        if (g) {
          bot.lookAt(g.position.offset(0.5, 1, 0.5), true)
          s.retries = (s.retries ?? 0) + 1
          setImmediate(() => bot.activateItem())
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

    if (process.env.DEBUG_CLUTCH && !me.onGround) this.log('debug', `y ${me.position.y.toFixed(2)} vy ${me.velocity.y.toFixed(2)} fall ${this.fall.toFixed(1)} held ${bot.heldItem?.name} water ${me.isInWater}`)
    if (me.onGround || me.isInWater || me.velocity.y > -0.3) return
    if (this.fall < 2.5) return
    const ground = this.groundBelow()
    if (!ground || ground.name === 'water') return
    const dy = me.position.y - (ground.position.y + 1)
    const ticksToImpact = dy / Math.max(0.1, -me.velocity.y)
    const totalFall = this.fall + dy
    if (totalFall < 4) return // a fall under 4 blocks does no damage worth a bucket
    const bucket = this.find('water_bucket')
    if (!bucket) return
    // Pre-equip and look down early; place when impact is 1-3 ticks away.
    bot.handBusy = true
    const held = bot.heldItem
    if (!held || held.name !== 'water_bucket') {
      if (!this.equippingBucket) {
        this.equippingBucket = true
        bot.equip(bucket, 'hand').catch(() => {}).finally(() => { this.equippingBucket = false })
      }
    }
    const target = ground.position.offset(0.5, 1, 0.5)
    bot.lookAt(target, true)
    // The server ray-casts the bucket from our eyes with block reach 4.5, using
    // the last position we sent. physicsTick fires *before* this tick's
    // position packet, so we send the bucket use on setImmediate, after it.
    // Then the reach is measured from where we really are: dy + 1.62 <= 4.5.
    const vy = -me.velocity.y
    const eyeDist = dy + (me.eyeHeight ?? 1.62)
    if (held && held.name === 'water_bucket' && eyeDist <= 4.4) {
      this.clutchState = { tick: this.tickN }
      setImmediate(() => bot.activateItem())
      this.stats.clutches++
      this.log('survival', `water clutch: fall ${totalFall.toFixed(1)}, dy ${dy.toFixed(2)}, vy ${vy.toFixed(2)}, ticksToImpact ${ticksToImpact.toFixed(1)}`)
    }
  }
}
