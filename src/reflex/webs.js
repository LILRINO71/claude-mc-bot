// Cobwebs in a fight with a player. In one we hardly move and never crit, and he
// crits us all the time: cut it with the sword while the sword recharges, wash it
// away with water, or pearl out. And we put one at his feet, from outside it.

import { Vec3 } from 'vec3'

const SWORD_TICKS = 8 // hardness 4, a sword cuts webs at speed 15; five times that off the ground
const REPLACEABLE = /^(air|cave_air|short_grass|fern|dead_bush|snow|fire)$/

export class Webs {
  constructor(combat) {
    this.c = combat
    this.bot = combat.bot
    this.digging = null // {pos, done, slot}
    this.nextAt = 0
    this.equipAt = 0
    this.washAt = 0
    this.placed = 0
    this.cuts = 0
    this.washed = 0
  }

  // The web blocks the body of `e` is in, the one at its feet first.
  around(e) {
    const { x, y, z } = e.position
    const out = []
    for (let by = Math.floor(y); by <= Math.floor(y + (e.height ?? 1.8) - 0.01); by++) {
      for (const bx of new Set([Math.floor(x), Math.floor(x - 0.299), Math.floor(x + 0.299)])) {
        for (const bz of new Set([Math.floor(z), Math.floor(z - 0.299), Math.floor(z + 0.299)])) {
          const b = this.bot.blockAt(new Vec3(bx, by, bz))
          if (b?.name === 'cobweb') out.push(b)
        }
      }
    }
    return out
  }

  stuck() { return this.around(this.bot.entity).length > 0 }

  // Every tick of a fight, with the sword in the hand. True while we cut: a swing
  // now would break it off. `hit`: a swing would land right now, so take that first.
  // Off the ground only with nobody in reach: it takes two seconds there.
  cut(hit, inReach) {
    const { bot } = this
    const webs = this.around(bot.entity)
    const d = this.digging
    const sword = /_sword$/.test(bot.heldItem?.name ?? '')
    if (d && (!sword || d.slot !== bot.quickBarSlot || !webs.some((b) => b.position.equals(d.pos)))) { this.stop(); return false }
    if (!d) {
      if (!webs.length || !sword || hit || bot.usingHeldItem || !bot.entity.onGround && inReach) return false
      this.c.lowerShield()
      this.digging = { pos: webs[0].position, done: 0, slot: bot.quickBarSlot }
      this.dig(0, webs[0].position)
      return true
    }
    d.done += bot.entity.onGround ? 1 : 0.2
    if (d.done < SWORD_TICKS) return true
    this.dig(2, d.pos)
    this.digging = null
    this.cuts++
    return false
  }

  stop() {
    if (this.digging) this.dig(1, this.digging.pos)
    this.digging = null
  }

  dig(status, location) {
    this.bot._client.write('block_dig', { status, location, face: 1, sequence: this.bot._nextSequence() })
    this.bot.swingArm('right')
  }

  // Off the ground we sink for seconds and the sword cuts five times slower, and two
  // webs take twice as long. Water over us washes them away in half a second.
  wash() {
    const { bot, c } = this
    const webs = this.around(bot.entity)
    // One at our head only is above the water: that is for the sword.
    if (!webs.some((b) => b.position.y < bot.entity.position.y + 1) || webs.length < 2 && bot.entity.onGround || c.cd.tick < this.washAt || bot.handBusy || bot.usingHeldItem || c.swapping || c.equipping || bot.currentWindow) return false
    const slot = c.hotbarSlotOf((n) => n === 'water_bucket')
    if (slot < 0 || /nether/.test(bot.game?.dimension ?? '')) return false
    this.stop()
    this.washAt = c.cd.tick + 20
    c.lowerShield()
    c.releaseControls()
    bot.handBusy = true
    const wet = () => bot.blockAt(bot.entity.position.offset(0, 1.62, 0))?.name === 'water'
    ;(async () => {
      try {
        bot.setQuickBarSlot(slot)
        bot.look(bot.entity.yaw, -Math.PI / 2, true)
        bot.activateItem()
        await c.tricks.until(() => bot.heldItem?.name === 'bucket', 10)
        if (await c.tricks.until(() => !this.stuck(), 14)) this.washed++
        for (let i = 0; i < 3 && bot.heldItem?.name === 'bucket' && wet(); i++) { bot.look(bot.entity.yaw, -Math.PI / 2, true); bot.activateItem(); await c.tricks.ticks(4) }
      } finally {
        bot.handBusy = false
        c.ensureWeapon()
      }
    })().catch((err) => c.log('combat', `wash failed: ${err.message}`))
    return true
  }

  // One at his feet. Switch, place and switch back in one tick keeps the charge.
  trap(t, hd) {
    const { bot, c } = this
    if (!c.cfg.webs || c.cd.tick < this.nextAt || bot.handBusy || bot.usingHeldItem || this.digging || c.swapping || c.equipping || bot.currentWindow) return false
    const slot = c.hotbarSlotOf((n) => n === 'cobweb')
    if (slot < 0) { this.fetch(); return false }
    if (hd < 1.2 || hd > 4 || this.around(t).length) return false
    const v = bot.reflex?.mace?.tracker.velocity(t) ?? { x: 0, z: 0 }
    const at = t.position.offset(v.x * 2, 0.01, v.z * 2).floored()
    const below = bot.blockAt(at.offset(0, -1, 0))
    if (below?.boundingBox !== 'block' || !REPLACEABLE.test(bot.blockAt(at)?.name ?? '')) return false
    const me = bot.entity.position
    if (Math.abs(at.x + 0.5 - me.x) < 0.9 && Math.abs(at.z + 0.5 - me.z) < 0.9) return false // not on ourselves
    if (me.offset(0, 1.62, 0).distanceTo(at.offset(0.5, 0, 0.5)) > 4.4) return false
    const held = bot.quickBarSlot
    c.lowerShield()
    bot.setQuickBarSlot(slot)
    bot._client.write('block_place', { location: below.position, direction: 1, hand: 0, cursorX: 0.5, cursorY: 1, cursorZ: 0.5, insideBlock: false, sequence: bot._nextSequence(), worldBorderHit: false })
    bot.swingArm('right')
    bot.setQuickBarSlot(held)
    this.nextAt = c.cd.tick + 30
    this.placed++
    return true
  }

  // Webs in the bag do nothing there: into the hotbar, in place of the bow at worst.
  fetch() {
    const { bot, c } = this
    if (c.cd.tick < this.equipAt || c.equippingShield) return
    this.equipAt = c.cd.tick + 40
    const web = bot.inventory.items().find((i) => i.name === 'cobweb')
    if (!web) return
    const bar = bot.inventory.slots.slice(36, 45)
    const to = [(i) => !i, (i) => /^(cobblestone|dirt|arrow|cooked_\w+|bread|obsidian|torch)$/.test(i?.name ?? ''), (i) => i?.name === 'bow'].map((f) => bar.findIndex((i, n) => n !== bot.quickBarSlot && f(i))).find((n) => n >= 0)
    if (to === undefined) return
    c.equipping = true
    bot.moveSlotItem(web.slot, 36 + to).catch(() => {}).finally(() => { c.equipping = false })
  }
}
