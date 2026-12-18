// Per-tick melee combat. Runs on every physicsTick (50 ms), so it reacts in one
// game tick. Claude only picks *who* to fight; this decides every swing.
//
// Technique (1.9+ combat, see docs/COMBAT.md for sources):
//  - swing only at full charge, and only after the target's 10-tick hurt immunity
//  - crit: jump just before charge is full, hit on the way down (vy < 0), sprint off
//  - when a crit is impossible (water, ladder, low ceiling): sprint hit for knockback,
//    then W-tap (drop sprint for one tick) so the next hit gets knockback again
//  - strafe sideways and switch direction at random so the enemy cannot predict us
//  - aim at the target's chest, led by its velocity

import { Vec3 } from 'vec3'

const REACH = 3.0
const HOSTILE = new Set([
  'zombie', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'spider', 'cave_spider', 'creeper',
  'witch', 'pillager', 'vindicator', 'evoker', 'ravager', 'zombie_villager', 'slime', 'magma_cube',
  'blaze', 'wither_skeleton', 'piglin_brute', 'hoglin', 'zoglin', 'phantom', 'silverfish', 'endermite',
  'guardian', 'elder_guardian', 'vex', 'breeze', 'creaking', 'warden',
])

export function isHostile(e) {
  return !!e && (e.type === 'hostile' || HOSTILE.has(e.name))
}

// Distance from our eyes to the closest point of the target's hitbox.
export function hitboxDistance(bot, target) {
  const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0)
  const w = (target.width ?? 0.6) / 2
  const h = target.height ?? 1.8
  const p = target.position
  const cx = Math.max(p.x - w, Math.min(eye.x, p.x + w))
  const cy = Math.max(p.y, Math.min(eye.y, p.y + h))
  const cz = Math.max(p.z - w, Math.min(eye.z, p.z + w))
  return eye.distanceTo(new Vec3(cx, cy, cz))
}

export class CombatReflex {
  constructor(bot, cooldown, log) {
    this.bot = bot
    this.cd = cooldown
    this.log = log
    this.target = null
    this.enabled = true
    this.autoDefend = true // hit hostiles that come close even with no order
    this.lastHurt = new Map() // entity id -> tick it was last hurt
    this.strafeDir = 1
    this.strafeUntil = 0
    this.wtapUntil = -1
    this.stats = { swings: 0, crits: 0, sprintHits: 0, kills: 0 }
    this.owned = false // true while we drive the movement controls

    bot.on('entityHurt', (e) => this.lastHurt.set(e.id, this.cd.tick))
    bot.on('entityDead', (e) => {
      if (this.target && e.id === this.target.id) {
        this.stats.kills++
        this.log('combat', `killed ${e.name ?? e.username}`)
        this.stop()
      }
    })
    bot.on('entityGone', (e) => { if (this.target && e.id === this.target.id) this.stop() })
    bot.on('physicsTick', () => { try { this.tick() } catch (err) { this.log('error', `combat tick: ${err.message}`) } })
  }

  engage(entity) {
    this.target = entity
    this.log('combat', `engaging ${entity.username ?? entity.name} (id ${entity.id})`)
  }

  stop() {
    this.target = null
    this.releaseControls()
  }

  releaseControls() {
    if (!this.owned) return
    for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) this.bot.setControlState(c, false)
    this.owned = false
  }

  pickDefenseTarget() {
    let best = null
    let bestD = 4.5
    for (const e of Object.values(this.bot.entities)) {
      if (e === this.bot.entity || !isHostile(e)) continue
      const d = hitboxDistance(this.bot, e)
      if (d < bestD) { best = e; bestD = d }
    }
    return best
  }

  ensureWeapon() {
    if (this.bot.handBusy) return
    const items = this.bot.inventory.items()
    const rank = (n) => {
      const mat = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite']
      const m = mat.findIndex((x) => n.startsWith(x))
      if (n.endsWith('_sword')) return 100 + m
      if (n.endsWith('_axe')) return 50 + m
      return -1
    }
    let best = null
    for (const it of items) if (rank(it.name) > (best ? rank(best.name) : -1)) best = it
    const held = this.bot.heldItem
    if (best && (!held || rank(held.name) < rank(best.name)) && !this.equipping) {
      this.equipping = true
      this.bot.equip(best, 'hand').catch(() => {}).finally(() => { this.equipping = false })
    }
  }

  tick() {
    if (!this.enabled || !this.bot.entity) return
    if (this.target && (!this.target.isValid || this.target.health === 0)) this.stop()
    if (!this.target && this.autoDefend) {
      const t = this.pickDefenseTarget()
      if (t) this.engage(t)
    }
    const t = this.target
    if (!t) return

    const bot = this.bot
    const me = bot.entity
    const dist = hitboxDistance(bot, t)
    if (dist > 32) { this.log('combat', 'target out of range, dropping'); this.stop(); return }
    this.ensureWeapon()
    this.owned = true

    // Aim: chest height, led by target velocity (1 tick ahead).
    const v = t.velocity ?? new Vec3(0, 0, 0)
    const aim = t.position.offset(v.x, (t.height ?? 1.8) * 0.7 + v.y, v.z)
    bot.lookAt(aim, true)

    const now = this.cd.tick
    const inWater = me.isInWater || t.isInWater
    const sinceHurt = now - (this.lastHurt.get(t.id) ?? -100)
    const immune = sinceHurt < 10 // vanilla hurt immunity (invulnerable ticks)

    // Movement: close the gap, then strafe in reach.
    const far = dist > REACH - 0.4
    bot.setControlState('forward', dist > 1.8)
    bot.setControlState('back', dist < 1.2)
    if (now >= this.strafeUntil) {
      this.strafeDir = Math.random() < 0.5 ? -1 : 1
      this.strafeUntil = now + 8 + Math.floor(Math.random() * 16)
    }
    const strafe = !far
    bot.setControlState('left', strafe && this.strafeDir < 0)
    bot.setControlState('right', strafe && this.strafeDir > 0)

    // W-tap window: sprint off for one tick after a sprint hit.
    const wtap = now <= this.wtapUntil
    bot.setControlState('sprint', !wtap && dist > 1.8)

    const ttr = this.cd.ticksToReady()
    const canCrit = !inWater && !bot.entity.isInLava
    // Jump ~5 ticks before charge is ready so we are falling when it is.
    bot.setControlState('jump', canCrit && me.onGround && dist < REACH + 1.2 && ttr <= 5 && !immune)

    if (dist > REACH || !this.cd.ready() || immune) { this.readySince = null; return }
    this.readySince ??= now
    const falling = !me.onGround && me.velocity.y < -0.01
    // Ready but still rising or just landed: wait for the fall, at most 6 ticks.
    if (canCrit && !falling && now - this.readySince < 6) return
    this.readySince = null

    // Crit needs sprint off on the swing tick.
    const crit = canCrit && falling
    if (crit) bot.setControlState('sprint', false)
    const sprintHit = !crit && bot.getControlState('sprint')
    bot.attack(t, true)
    this.cd.onAttack()
    this.stats.swings++
    if (crit) this.stats.crits++
    if (sprintHit) { this.stats.sprintHits++; this.wtapUntil = now + 1 }
  }
}
