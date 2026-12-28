// Ender pearls in a fight with a player: away from him when we are low, and up
// to him when he keeps out of reach.

import { Vec3 } from 'vec3'
import { enchantLevel } from '../lib/enchants.js'
import { solvePitch, PEARL } from '../lib/mobility/pearl.js'

const COOLDOWN = 20 // ticks, by the server
const BAD_GROUND = /lava|fire|magma|cactus|campfire|berry|dripstone|powder_snow|cobweb/

export class Pearls {
  constructor(combat) {
    this.c = combat
    this.bot = combat.bot
    this.nextAt = 0
    this.thrown = 0
  }

  // What the landing costs: 5 health, less with Feather Falling and Protection.
  cost() {
    const worn = this.bot.inventory.slots.slice(5, 9)
    const level = (i, name) => enchantLevel(this.bot, i, name)
    const guard = 3 * level(worn[3], 'feather_falling') + worn.reduce((n, i) => n + level(i, 'protection'), 0)
    return 5 * (1 - Math.min(20, guard) / 25)
  }

  count() { return this.bot.inventory.items().reduce((n, i) => n + (i.name === 'ender_pearl' ? i.count : 0), 0) }

  ready(busy = this.bot.handBusy) {
    const { bot } = this
    return !busy && this.c.cd.tick >= this.nextAt && bot.health > this.cost() + 1 && bot.inventory.items().some((i) => i.name === 'ender_pearl') &&
      !this.c.wet(this.eye())
  }

  eye() { return this.bot.entity.position.offset(0, 1.62, 0) }

  // The top of the ground in this column near level `y`, or null.
  ground(x, z, y = this.bot.entity.position.y) {
    const y0 = Math.floor(y)
    for (let y = y0 + 6; y >= y0 - 10; y--) {
      const at = (dy) => this.bot.blockAt(new Vec3(x, y + dy, z).floored())
      const floor = at(-1)
      if (floor?.boundingBox !== 'block') continue
      if (BAD_GROUND.test(floor.name)) return null
      return [0, 1].every((dy) => at(dy)?.boundingBox === 'empty' && !BAD_GROUND.test(at(dy).name) && !this.c.wet(new Vec3(x, y + dy, z))) ? new Vec3(x, y, z) : null
    }
    return null
  }

  // Nothing in the way of the throw, looked at from our eyes to above the spot.
  open(spot) {
    const eye = this.eye()
    const to = spot.offset(0, 2, 0).minus(eye)
    const len = to.norm()
    return !this.bot.world.raycast(eye, to.normalize(), len)
  }

  // Away from `t`, as far as we find ground for it.
  away(t) {
    if (!this.ready() || this.diver(t)) return false
    const me = this.bot.entity.position
    const back = Math.atan2(me.x - t.position.x, me.z - t.position.z)
    for (const d of [26, 20, 14]) {
      for (const off of [0, 0.4, -0.4, 0.8, -0.8, 1.2, -1.2]) {
        const spot = this.ground(me.x + Math.sin(back + off) * d, me.z + Math.cos(back + off) * d)
        if (spot && this.open(spot)) return this.throwAt(spot, 'getting away')
      }
    }
    this.nextAt = this.c.cd.tick + 10 // no such place from here: do not search every tick
    return false
  }

  // He is in the air with a mace and dives next: the pearl is for that moment. Thrown now
  // it lands where he can still turn to, and the next one is not ready when he comes.
  diver(t) {
    return !!this.c.foe.of(t)?.mace && t.position.y > this.bot.entity.position.y + 1.5 && !this.c.solid(t.position.offset(0, -0.6, 0))
  }

  // He dives at us and is here in `left` ticks: where to throw a pearl that lands 1 to 7 ticks
  // before that, so he has no height left to turn with. Behind a shield he takes the axe
  // first, and he outruns our legs.
  from(t, left) {
    if (left === null || left < 7 || left > 24 || !this.ready(false)) return null
    const me = this.bot.entity.position
    const eye = this.eye()
    const back = Math.atan2(me.x - t.position.x, me.z - t.position.z)
    for (const d of [24, 20, 16, 13, 10, 8]) {
      for (const off of [0, 0.8, -0.8, 1.6, -1.6, 2.4, -2.4, 3.1]) {
        const spot = this.ground(me.x + Math.sin(back + off) * d, me.z + Math.cos(back + off) * d)
        const aim = spot && solvePitch(Math.hypot(spot.x - eye.x, spot.z - eye.z), spot.y - (eye.y - PEARL.spawnBelowEye))
        if (aim && aim.ticks <= left - (d > 10 ? 2 : 1) && aim.ticks >= left - 7 && this.open(spot)) return spot
      }
    }
    return null
  }

  // To where `t` will be when the pearl lands. Out of sight: part of the way.
  to(t) {
    if (!this.ready() || this.diver(t)) return false
    const me = this.bot.entity.position
    const v = this.bot.reflex?.mace?.tracker.velocity(t) ?? { x: 0, z: 0 }
    const ticks = Math.hypot(t.position.x - me.x, t.position.z - me.z) / 1.3
    const x = t.position.x + v.x * ticks
    const z = t.position.z + v.z * ticks
    const spots = this.c.canSee(t) ? [this.ground(x, z, t.position.y), this.ground(t.position.x, t.position.z, t.position.y)] : []
    // Too far for one throw: dry ground on the way to him.
    const far = Math.hypot(t.position.x - me.x, t.position.z - me.z)
    const yaw = Math.atan2(t.position.x - me.x, t.position.z - me.z)
    for (const d of [32, 26, 20]) if (far > d + 6) for (const off of [0, 0.3, -0.3]) spots.push(this.ground(me.x + Math.sin(yaw + off) * d, me.z + Math.cos(yaw + off) * d))
    for (const spot of spots) if (spot && this.open(spot) && this.throwAt(spot, 'closing in')) return true
    this.nextAt = this.c.cd.tick + 10
    return false
  }

  throwAt(spot, why) {
    const { bot } = this
    const eye = this.eye()
    const dist = Math.hypot(spot.x - eye.x, spot.z - eye.z)
    const aim = solvePitch(dist, spot.y - (eye.y - PEARL.spawnBelowEye))
    if (!aim) { this.nextAt = this.c.cd.tick + 10; return false }
    this.nextAt = this.c.cd.tick + COOLDOWN + aim.ticks
    this.c.lowerShield()
    bot.handBusy = true
    ;(async () => {
      try {
        const slot = this.c.hotbarSlotOf((n) => n === 'ender_pearl')
        const held = bot.quickBarSlot
        const since = this.c.cd.lastReset
        if (slot < 0) await bot.equip(bot.inventory.items().find((i) => i.name === 'ender_pearl'), 'hand')
        else bot.setQuickBarSlot(slot)
        bot.look(Math.atan2(-(spot.x - eye.x), -(spot.z - eye.z)), aim.pitch, true)
        bot.activateItem() // carries the rotation itself
        // Back in the same tick: the server looks at the hand once a tick, so the sword
        // keeps its charge. A pearl lands in 7 ticks, a new charge takes 12: he hit first.
        if (slot >= 0) { bot.setQuickBarSlot(held); this.c.cd.lastReset = since }
        this.thrown++
        this.c.log('combat', `pearl, ${why}: ${dist.toFixed(0)} blocks, at hp ${bot.health.toFixed(1)}`)
      } catch (err) { this.c.log('combat', `pearl failed: ${err.message}`) } finally {
        bot.handBusy = false
        this.c.ensureWeapon()
      }
    })()
    return true
  }
}
