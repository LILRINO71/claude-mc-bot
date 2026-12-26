// Shooting and throwing in a fight: the bow while the enemy is out of sword
// reach, and splash potions of healing when we are low.
//
// Arrow flight (vanilla): it leaves at 3 blocks a tick from a full draw (20
// ticks), and every tick it moves, slows to 99% and drops by 0.05 a tick.

const DRAW = 21 // one tick of margin on the server's 20
const SPEED = 3
const NO_ARROWS = new Set(['enderman', 'breeze']) // one teleports away from them, the other throws them back
const HEALING = new Set([24, 25]) // healing and strong healing in the 1.21.11 potion registry

// Pitch (radians, up is positive) that hits a point `d` away and `h` above the
// bow, and the ticks the arrow needs. Null when it is out of range.
export function solve(d, h, speed = SPEED) {
  const fly = (a) => {
    let x = 0
    let y = 0
    let vx = Math.cos(a) * speed
    let vy = Math.sin(a) * speed
    for (let t = 1; t < 120; t++) {
      if (x + vx >= d) { const k = (d - x) / vx; return { y: y + vy * k, t: t - 1 + k } }
      x += vx
      y += vy
      vx *= 0.99
      vy = vy * 0.99 - 0.05
    }
    return { y: -Infinity, t: 120 }
  }
  let lo = -1.5
  let hi = 0.75
  if (fly(hi).y < h) return null
  for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2; if (fly(m).y < h) lo = m; else hi = m }
  return { pitch: hi, t: fly(hi).t }
}

const SHOOTS = /skeleton$|stray|bogged|parched|pillager|drowned/

export class Bow {
  constructor(combat) {
    this.c = combat
    this.bot = combat.bot
    this.drawn = 0 // tick the draw started, 0 when not drawing
    this.shots = 0
    this.tracks = new Map() // entity id -> last positions, one a tick
    this.nextAt = 0
    this.allowUntil = 0 // hunting a player: until this tick we may stand off and shoot
  }

  // Running after him did not get us nearer: a few shots, then run again.
  allow(ticks = 90) { this.allowUntil = this.c.cd.tick + ticks }

  // One who is nearly dead we run down: an arrow a second gives him the time to eat.
  mayShoot(t) {
    if (t && !this.drawn && this.c.cd.tick >= this.allowUntil && this.c.bot.health > 10 && this.c.foe.weak(t)) return false
    return !this.c.hunting || !!this.drawn || this.c.cd.tick < this.allowUntil
  }

  item(pred) { return this.bot.inventory.items().find((i) => pred(i.name)) }

  // Speed over the last ticks. The server sends no speed for players.
  speed(e) {
    const t = this.tracks.get(e.id)
    if (!t || t.length < 4) return { x: 0, z: 0 }
    const a = t[0]
    const b = t[t.length - 1]
    return { x: (b.x - a.x) / (t.length - 1), z: (b.z - a.z) / (t.length - 1) }
  }

  watch(e) {
    const t = this.tracks.get(e.id) ?? []
    t.push({ x: e.position.x, z: e.position.z })
    if (t.length > 8) t.shift()
    this.tracks.set(e.id, t)
    if (this.tracks.size > 40) this.tracks.clear()
  }

  stop() {
    if (!this.drawn) return
    this.drawn = 0
    this.bot.handBusy = false
    this.letGo()
  }

  // Changing the hotbar slot drops the draw without a shot, and ends a meal.
  letGo() {
    const s = this.bot.quickBarSlot
    this.bot.setQuickBarSlot((s + 1) % 9)
    this.bot.setQuickBarSlot(s)
  }

  // Can we shoot, and at `t` when it is given?
  armed(t) { return this.c.cfg.bow && !NO_ARROWS.has(t?.name) && !!this.item((n) => n === 'bow') && !!this.item((n) => /arrow$/.test(n)) }

  // Out of sword reach for a while yet, in sight, and we have arrows. Also when
  // the sword has not reached it for two seconds: it stands where we cannot go.
  wanted(t, hd) {
    if (!this.c.cfg.bow || this.c.shieldUp && !this.drawn) return false
    const player = t.type === 'player'
    if (player && !this.mayShoot(t)) return false
    // Swimming with the head out is fine for a shot at one who shoots at us. The
    // other mobs are left alone then: they come to us.
    const wet = player || SHOOTS.test(t.name) ? this.c.wet(this.bot.entity.position.offset(0, 1.52, 0)) : this.bot.entity.isInWater
    const dy = Math.abs(t.position.y - this.bot.entity.position.y)
    if (this.c.cd.tick - this.c.lastAttackTick < 5 || this.last !== t.id) this.reachedAt = this.c.cd.tick
    this.last = t.id
    const stuck = this.c.cd.tick - this.reachedAt > 40 && hd + dy > 4
    return (hd > (this.drawn ? 5.5 : 9) || dy > 3.5 || stuck) && hd < 48 && this.armed(t) && !wet && this.c.canSee(t)
  }

  // Returns true while it owns this tick.
  tick(t, hd) {
    this.watch(t)
    const { bot } = this
    const now = this.c.cd.tick
    if (!this.wanted(t, hd)) { this.stop(); return false }
    if (!this.drawn && (bot.handBusy || now < this.nextAt)) return false
    if (!this.drawn && bot.heldItem?.name !== 'bow') {
      if (!this.equipping) {
        this.equipping = true
        bot.equip(this.item((n) => n === 'bow'), 'hand').catch(() => {}).finally(() => { this.equipping = false })
      }
      this.stand()
      return true
    }
    if (!this.drawn) {
      this.c.lowerShield()
      bot.handBusy = true
      this.drawn = now
      bot.activateItem()
    }
    const aim = this.aim(t)
    if (!aim) { this.stop(); return false }
    bot.look(aim.yaw, aim.pitch, true)
    this.stand()
    if (now - this.drawn >= DRAW) {
      this.drawn = 0
      this.nextAt = now + 2
      this.shots++
      // after this tick's position packet, so the server has the new aim
      const fire = () => { bot.deactivateItem(); bot.handBusy = false }
      bot.once('move', fire)
      setTimeout(() => { if (bot.handBusy && !this.drawn) { bot.removeListener('move', fire); fire() } }, 60)
    }
    return true
  }

  // Side to side while we draw. In water: up, or the head goes under.
  stand() {
    this.c.drive(this.bot.entity.isInWater ? { ...this.c.strafe(6, 8), jump: true } : { ...this.c.strafe(6, 8) })
  }

  aim(t) {
    const me = this.bot.entity
    const eye = me.position.y + 1.52
    const v = this.speed(t)
    let { x, z } = t.position
    let s = null
    // where it will be when the arrow gets there
    for (let i = 0; i < 4; i++) {
      s = solve(Math.hypot(x - me.position.x, z - me.position.z), t.position.y + (t.height ?? 1.8) * 0.6 - eye)
      if (!s) return null
      x = t.position.x + v.x * (s.t + 2)
      z = t.position.z + v.z * (s.t + 2)
    }
    // the arrow takes our own movement along
    const dx = x - me.position.x - me.velocity.x * s.t
    const dz = z - me.position.z - me.velocity.z * s.t
    return { yaw: Math.atan2(-dx, -dz), pitch: s.pitch }
  }

  // A splash potion of healing at our own feet: 4 or 8 HP at once.
  heal() {
    const { bot } = this
    const now = this.c.cd.tick
    if (bot.health > 10 || bot.handBusy || now < (this.healAt ?? 0)) return false
    const pot = bot.inventory.items().find((i) => i.name === 'splash_potion' && HEALING.has(potionOf(i)))
    if (!pot) return false
    this.healAt = now + 12
    bot.handBusy = true
    this.c.lowerShield()
    ;(async () => {
      try {
        await bot.equip(pot, 'hand')
        await bot.look(bot.entity.yaw, -Math.PI / 2, true)
        await new Promise((resolve) => bot.once('move', resolve))
        bot.activateItem()
        this.c.stats.potions = (this.c.stats.potions ?? 0) + 1
      } catch (err) { this.c.log('combat', `potion failed: ${err.message}`) } finally { bot.handBusy = false; this.c.ensureWeapon() }
    })()
    return true
  }
}

function potionOf(item) {
  return (item.components ?? []).find((k) => k.type === 'potion_contents')?.data?.potionId
}
