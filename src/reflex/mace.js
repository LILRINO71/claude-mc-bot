// Mace reflex: tracks the fall distance the *server* sees, and lands the mace
// hit at the last tick before we touch the ground. Mechanics and sources:
// docs/MACE.md. The maneuvers that get us into the air (jump, wind charge,
// elytra) live in src/skills/mace.js; this file only does per-tick timing.
//
// Server rules this code depends on (1.21.11, MaceItem / Player.attack):
//  - smash needs fallDistance > 1.5 and not gliding (isFallFlying false)
//  - bonus = 4/block for the first 3 blocks, 2/block for the next 5, 1/block after,
//    + Density 0.5/level per block. It is added AFTER the charge scaling, so it
//    is never scaled by the attack cooldown; the x1.5 crit (charge > 0.9) applies
//    to base + bonus.
//  - fallDistance grows only from the y deltas of our own movement packets, and
//    resets when a packet says onGround (or we are in water). So the hit must
//    reach the server before the landing packet.
//  - a hotbar change only resets the attack charge (and the attack attributes)
//    on the player's next server tick, so "switch + attack" in one tick keeps
//    the charge of the item we held before.
//
// Packet order: physicsTick fires after this tick's physics but before this
// tick's position packet. A hit decided in physicsTick is sent from the 'move'
// event (fired right after the packet), so the server judges reach and fall
// on the position we just moved to.

import { Vec3 } from 'vec3'
import { hitboxDistance } from './combat.js'
import { lungeSpeed, stab } from './spear.js'

export const SMASH_MIN_FALL = 1.5
const REACH = 3.0
const MACE_BASE = 6 // attack_damage attribute with a mace: 1 (player) + 5

// Smash bonus for a fall of `fall` blocks (MaceItem.getAttackDamageBonus).
export function smashBonus(fall, density = 0) {
  if (!(fall > SMASH_MIN_FALL)) return 0
  let d
  if (fall <= 3) d = 4 * fall
  else if (fall <= 8) d = 12 + 2 * (fall - 3)
  else d = 22 + (fall - 8)
  return d + 0.5 * density * fall
}

// Damage a mace hit deals before armor (Player.attack). charge in 0..1.
// baseAttr is the attack_damage attribute the server uses for this hit: the
// mace's 6, or the previous weapon's if we switch in the same tick.
export function maceHitDamage({ fall = 0, charge = 1, density = 0, baseAttr = MACE_BASE, crit = true } = {}) {
  let dmg = baseAttr * (0.2 + 0.8 * charge * charge) + smashBonus(fall, density)
  if (crit && charge > 0.9 && fall > 0) dmg *= 1.5
  return dmg
}

// Target holds a raised shield: living_entity_flags (metadata 8) bit 0 = using
// an item, bit 1 = off hand; that hand shows a shield.
export function shieldUp(e) {
  const flags = Number(e?.metadata?.[8] ?? 0)
  if ((flags & 1) !== 1) return false
  const held = (flags & 2) ? e.equipment?.[1] : e.equipment?.[0]
  return !held || held.name === 'shield'
}

// Would that shield block a hit from `from` now? The server blocks when the
// horizontal angle between the target's view and us is <= 90 degrees
// (BlocksAttacks default damage_reductions) and the shield has been up for
// its 5-tick delay (block_delay_seconds 0.25). upTicks: ticks seen raised.
export function shieldBlocks(e, from, upTicks) {
  if (!shieldUp(e) || upTicks < 5) return false
  const fx = -Math.sin(e.yaw)
  const fz = -Math.cos(e.yaw)
  const dx = from.x - e.position.x
  const dz = from.z - e.position.z
  return fx * dx + fz * dz >= 0
}

// Enchantment level on an item. prismarine-item returns [{name, lvl}] for NBT
// items but the raw component data on 1.20.5+ ({enchantments: [{id, level}]}).
function enchantLevel(item, name) {
  let data
  try { data = item?.enchants } catch { return 0 }
  if (Array.isArray(data)) return data.find((e) => e.name === name)?.lvl ?? 0
  const list = data?.enchantments ?? data?.levels ?? []
  if (!Array.isArray(list)) return Number(list[name] ?? list[`minecraft:${name}`] ?? 0)
  const reg = item?.constructor?.registry ?? enchantLevel.registry
  for (const e of list) {
    const n = e.name ?? reg?.enchantments?.[e.id]?.name
    if (n === name || n === `minecraft:${name}`) return Number(e.level ?? e.lvl ?? 0)
  }
  return 0
}

// Gliding (Entity.checkFallDistanceAccumulation): the fall is capped at 1
// while we sink slower than 0.5 blocks/tick, and climbing clears it. Measured
// on 1.21.11 (docs/MACE.md): a level glide holds 1.0, a rocket climb 0.0, a
// steep dive keeps adding every block. fall is the value before this move.
function glideFall(fall, dy) {
  if (dy > 0) return 0
  const f = fall - dy
  return dy > -0.5 ? Math.min(f, 1) : f
}

// ---- moving targets -------------------------------------------------------
// The server sends no velocity for players, only positions (every 2 ticks), so
// we keep our own history and work the velocity out from it.
const HISTORY = 40 // ticks of positions kept per target
const SHORT = 6 // window for "how is it moving right now"
const LAG = 2 // the position we see is ~2 ticks old (players are sent every 2nd tick)
const TAU = 8 // ticks we trust that: a random strafer keeps a direction ~this long

export class TargetTracker {
  constructor() { this.seen = new Map() } // entity id -> [{ tick, x, z }]

  sample(tick, e) {
    let h = this.seen.get(e.id)
    if (!h) this.seen.set(e.id, h = [])
    const last = h[h.length - 1]
    // A jump of several blocks in one tick is a teleport: start over.
    if (last && Math.hypot(e.position.x - last.x, e.position.z - last.z) > 4) h.length = 0
    h.push({ tick, x: e.position.x, z: e.position.z })
    if (h.length > HISTORY) h.shift()
    // It stood still for 5 ticks: forget the rest, or the long-run average stays
    // too low for 2 seconds once it starts to run.
    const k = h[h.length - 6]
    if (k && Math.hypot(e.position.x - k.x, e.position.z - k.z) < 0.02) h.splice(0, h.length - 3)
  }

  forget(id) { this.seen.delete(id) }

  // Mean horizontal velocity (blocks/tick) over the last `ticks` ticks.
  velocity(e, ticks = SHORT) {
    const h = this.seen.get(e.id)
    if (!h || h.length < 3) return { x: 0, z: 0 }
    const b = h[h.length - 1]
    const a = h[Math.max(0, h.length - 1 - ticks)]
    const dt = Math.max(1, b.tick - a.tick)
    return { x: (b.x - a.x) / dt, z: (b.z - a.z) / dt }
  }

  // How far it will have moved in `ticks` ticks: its current velocity for the
  // first TAU ticks, its long-run average after that. Both agree for a target
  // that runs straight; for one that strafes left and right the average is ~0,
  // so we do not chase its last sidestep.
  shift(e, ticks) {
    const s = this.velocity(e)
    const l = this.velocity(e, HISTORY)
    ticks += LAG
    const a = Math.min(ticks, TAU)
    const b = Math.max(0, ticks - TAU)
    return { x: s.x * a + l.x * b, z: s.z * a + l.z * b }
  }
}

const AIR_DRAG = 0.91 // horizontal speed kept per tick in the air
const AIR_ACCEL = 0.0255 // sprinting in the air, blocks/tick^2

// Ticks until feet at height `y` with vertical speed `vy` come down to `floor`.
export function fallTicks(y, vy, floor) {
  let t = 0
  while (t < 200) {
    y += vy
    vy = (vy - 0.08) * 0.98
    t++
    if (vy < 0 && y <= floor) break
  }
  return t
}

// Where do we end up relative to the target? rel: target minus us now, vel: our
// horizontal velocity, shift: how far the target moves meanwhile, ticks: time
// left in the air. Returns the error with no keys pressed (ex, ez), how far the
// keys can still move us (authority) and the miss that even perfect steering
// leaves.
export function airPlan(rel, vel, shift, ticks) {
  const coast = (1 - AIR_DRAG ** ticks) / (1 - AIR_DRAG)
  const ex = rel.x + shift.x - vel.x * coast
  const ez = rel.z + shift.z - vel.z * coast
  const authority = (AIR_ACCEL / (1 - AIR_DRAG)) * Math.max(0, ticks - coast * AIR_DRAG)
  const err = Math.hypot(ex, ez)
  return { ex, ez, err, authority, miss: Math.max(0, err - authority) }
}

export class MaceReflex {
  constructor(bot, log) {
    enchantLevel.registry = bot.registry
    this.bot = bot
    this.log = log
    this.cfg = {
      reach: REACH - 0.05, // stay inside the server's 3.0 entity reach
      minFall: SMASH_MIN_FALL + 0.02, // margin over the 1.5 threshold (server casts dy to float)
      pauseClutch: true, // keep survival's water clutch off our hand while we dive
    }
    // Server view of us, from the packets we already sent.
    this.sentY = null
    this.fall = 0
    this.plan = null // armed strike: { target, mode: 'smash'|'stun', tick, done, result }
    this.pending = null // function to run right after this tick's packet
    this.tickN = 0
    this.shieldSince = new Map() // entity id -> tick we first saw its shield up
    bot.on('entityUpdate', (e) => {
      if (shieldUp(e)) { if (!this.shieldSince.has(e.id)) this.shieldSince.set(e.id, this.tickN) } else this.shieldSince.delete(e.id)
    })
    bot.on('entityGone', (e) => { this.shieldSince.delete(e.id); this.tracker.forget(e.id) })
    this.tracker = new TargetTracker()
    this.smashTick = -100 // when we last sent a hit that should be a smash
    this.watch = null // a mob to track as well (players are always tracked)
    this.stats = { armed: 0, strikes: 0, smashes: 0, stunSlams: 0, misses: 0, confirmed: 0, lastFall: 0, lastPredicted: 0 }

    bot.on('move', () => this.afterPacket())
    bot.on('physicsTick', () => {
      this.tickN++
      for (const n in bot.players) { const e = bot.players[n].entity; if (e && e !== bot.entity) this.tracker.sample(this.tickN, e) }
      if (this.watch?.isValid && this.watch.type !== 'player') this.tracker.sample(this.tickN, this.watch)
      if (this.pending) this.flush() // no packet went out last tick
      if (!this.plan) return
      try { this.step() } catch (err) { this.log('error', `mace tick: ${err.message}`) }
    })
    // The server answers a smash with our own velocity set to y = 0.01
    // (MaceItem.hurtEnemy). That is our ground truth that the smash landed.
    bot._client.on('entity_velocity', (p) => {
      if (p.entityId !== bot.entity?.id) return
      const vy = Number(p.velocity?.y ?? p.velocityY ?? NaN)
      // 0.01 blocks/tick: 80 in the old 1/8000 units, ~0.01 in the new float form.
      const isSmashReply = Math.abs(vy - 80) <= 2 || Math.abs(vy - 0.01) < 0.002
      if (!isSmashReply || this.tickN - this.smashTick > 6) return
      // The server cleared our fall, so survival must not save us from it.
      this.fall = 0
      const s = this.bot.reflex?.survival
      if (s) s.fall = 0
      this.stats.confirmed++
      if (this.plan?.struck) this.plan.confirmed = true
    })
    bot.on('death', () => this.disarm('died'))
  }

  // ---- server-side fall distance -----------------------------------------
  afterPacket() {
    const me = this.bot.entity
    if (!me) return
    const y = me.position.y
    if (this.sentY !== null) {
      const dy = y - this.sentY
      // The server clears the fall on any upward move (handleMovePlayer:
      // movedUpwards -> resetFallDistance), in water and on landing.
      if (me.isInWater || dy > 0) this.fall = 0
      else if (me.elytraFlying) this.fall = glideFall(this.fall, dy)
      else this.fall -= dy
    }
    if (me.onGround) this.fall = 0
    this.sentY = y
    if (this.pending) this.flush()
  }

  flush() {
    const fn = this.pending
    this.pending = null
    try { fn() } catch (err) { this.log('error', `mace send: ${err.message}`) }
  }

  // Fall the server will have after this tick's packet (we are in physicsTick).
  fallAfterThisTick() {
    const me = this.bot.entity
    if (me.onGround || me.isInWater) return 0
    const dy = this.sentY === null ? 0 : me.position.y - this.sentY
    if (dy > 0) return 0
    return me.elytraFlying ? glideFall(this.fall, dy) : this.fall + (dy < 0 ? -dy : 0)
  }

  // ---- items ---------------------------------------------------------------
  hotbar(pred) {
    for (let i = 0; i < 9; i++) {
      const it = this.bot.inventory.slots[36 + i]
      if (it && pred(it.name)) return i
    }
    return -1
  }

  maceSlot() {
    const best = bestMace(this.bot.inventory.slots.slice(36, 45))
    return best ? best.slot - 36 : -1
  }
  axeSlot() { return this.hotbar((n) => n.endsWith('_axe')) }
  maceItem() { const s = this.maceSlot(); return s < 0 ? null : this.bot.inventory.slots[36 + s] }
  density() { return enchantLevel(this.maceItem(), 'density') }

  // ---- strike --------------------------------------------------------------
  // Arm a strike: from now on, every tick checks whether this is the last tick
  // we can hit `target` with a smash, and hits it then. Resolves with a result.
  // minFall: hit once the fall passes this (default cfg.minFall, a smash);
  // a jump uses ~0 to get a plain crit.
  // steer: fly us there too (air control toward where it will be on landing),
  // and give up as soon as the target is certain to stay out of reach.
  // dive: we come down gliding under a rocket. Aim where he will be, and hit as soon
  // as he is in reach: at 1.7 blocks/tick the next tick may be past him.
  // commit { ticks, miss }: for a fall that would hurt. With `ticks` left, give
  // up if the best possible miss is over `miss`; after that there is no way back.
  arm(target, { mode = 'auto', timeoutTicks = 200, minFall = null, steer = false, commit = null, dive = false } = {}) {
    this.disarm('replaced')
    this.stats.armed++
    this.watch = target
    return new Promise((resolve) => {
      this.plan = { target, mode, tick: this.tickN, timeoutTicks, resolve, struck: false, minFall, steer, commit, dive }
    })
  }

  // The landing as it looks now: ticks left, and the airPlan for them.
  // y, vy, vel: override our own state (to ask "what if we launched now?").
  landing(target, { y, vy, vel } = {}) {
    const me = this.bot.entity
    const floor = this.groundY(me.position, 64)
    const ticks = fallTicks(y ?? me.position.y, vy ?? me.velocity.y, Number.isFinite(floor) ? floor : target.position.y)
    const rel = { x: target.position.x - me.position.x, z: target.position.z - me.position.z }
    return { ticks, ...airPlan(rel, vel ?? me.velocity, this.tracker.shift(target, ticks), ticks) }
  }

  // A rocket turns our speed half way to where we look every tick, so looking is steering.
  // Our feet go for his head: the eyes are in reach well before that.
  aimDive(t) {
    const p = this.bot.entity.position
    const to = t.position.offset(0, 1.4, 0)
    const sh = this.tracker.shift(t, Math.min(20, p.distanceTo(to) / 1.6))
    const x = to.x + sh.x - p.x
    const z = to.z + sh.z - p.z
    this.bot.look(Math.atan2(-x, -z), Math.atan2(to.y - p.y, Math.hypot(x, z)), true)
  }

  // Press the keys that push us toward (dx, dz), whatever way we are facing.
  push(dx, dz, sprint = true) {
    const bot = this.bot
    const n = Math.hypot(dx, dz)
    const yaw = bot.entity.yaw
    const f = n > 0.15 ? (dx * -Math.sin(yaw) + dz * -Math.cos(yaw)) / n : 0
    const r = n > 0.15 ? (dx * Math.cos(yaw) + dz * -Math.sin(yaw)) / n : 0
    bot.setControlState('forward', f > 0.38)
    bot.setControlState('back', f < -0.38)
    bot.setControlState('right', r > 0.38)
    bot.setControlState('left', r < -0.38)
    bot.setControlState('sprint', sprint && f > 0.38)
  }

  steerAir(t) {
    const bot = this.bot
    const p = this.plan
    const l = this.landing(t)
    p.missBy = l.miss
    const d = Math.hypot(t.position.x - bot.entity.position.x, t.position.z - bot.entity.position.z)
    // Far away: face where we are steering, so sprinting helps. Close: face the target.
    if (d > 3 && l.err > 0.15) bot.look(Math.atan2(-l.ex, -l.ez), Math.atan2(t.position.y - bot.entity.position.y, d), true)
    this.push(l.ex, l.ez)
    return l
  }

  // Our own hit throws him 9 blocks off, too far to steer. The Lunge of a spear
  // carries us there and keeps the fall for the mace: we wait until what is left
  // of the fall takes it just to him. Returns true while that is the plan.
  dash(l) {
    const p = this.plan
    const speed = p.dashed || this.pending ? 0 : lungeSpeed(this.bot)
    if (!speed || l.miss < 1.5) return false
    const far = speed * (1 - AIR_DRAG ** l.ticks) / (1 - AIR_DRAG)
    if (far + l.authority < l.err - 3) return false // not even with the lunge
    if (far > l.err + 0.5) return true
    p.dashed = true
    this.bot.look(Math.atan2(-l.ex, -l.ez), 0, true)
    this.log('mace', `lunge in the air: ${l.err.toFixed(1)} blocks, ${l.ticks} ticks left`)
    this.pending = () => stab(this.bot)
    return true
  }

  disarm(reason = 'stopped') {
    const p = this.plan
    if (!p) return
    this.plan = null
    this.releaseHand()
    p.resolve({ struck: p.struck, confirmed: !!p.confirmed, fall: p.fall ?? 0, charge: p.charge ?? null, held: p.held ?? null, stun: !!p.stun, missBy: p.missBy === undefined ? undefined : +p.missBy.toFixed(2), reason })
  }

  // Combat and survival both read handBusy: hold it while we own the hand.
  holdHand() {
    this.bot.handBusy = true
    this.ownsHand = true
  }

  // Survival's water clutch grabs the bucket once a fall passes ~4 blocks, which
  // would swap the mace out mid-dive. Ask it to wait while we dive for a hit
  // (this.diving, set by the skill), a strike is armed, or the server is about
  // to answer a smash (that clears the fall). After a miss or "out of reach" it
  // runs as usual and can save the landing.
  pauseClutchWhileDiving() {
    const s = this.bot.reflex?.survival
    if (s) s.pauseClutch = () => this.cfg.pauseClutch && !!(this.diving || (this.plan && !this.plan.struck) || this.tickN - this.smashTick <= 3)
  }

  releaseHand() {
    if (this.ownsHand) { this.bot.handBusy = false; this.ownsHand = false }
  }

  // Lowest solid block top under the box, scanning down `range` blocks.
  groundY(pos, range = 6) {
    for (let dy = 0; dy <= range; dy++) {
      for (const [ox, oz] of [[0, 0], [0.3, 0.3], [-0.3, 0.3], [0.3, -0.3], [-0.3, -0.3]]) {
        const b = this.bot.blockAt(new Vec3(pos.x + ox, pos.y - dy, pos.z + oz).floored())
        if (b && b.boundingBox === 'block') return Math.floor(pos.y - dy) + 1
      }
    }
    return -Infinity
  }

  step() {
    const bot = this.bot
    const p = this.plan
    const me = bot.entity
    const t = p.target
    if (!t?.isValid || bot.health <= 0) return this.disarm('target gone')
    if (p.struck) {
      // Give the server a few ticks to confirm, then finish.
      if (p.confirmed || this.tickN - p.struckTick > 8) this.disarm(p.confirmed ? 'smash landed' : 'hit sent')
      return
    }
    if (this.tickN - p.tick > p.timeoutTicks) return this.disarm('timeout')
    this.holdHand()
    // This tick's packet already says onGround: the server resets the fall first.
    // (Armed on the ground, e.g. on top of a pillar: wait until we leave it.)
    if (me.onGround || me.isInWater) {
      if (p.airborne) { this.stats.misses++; return this.disarm('landed before reach') }
      return
    }
    p.airborne = true

    const fall = this.fallAfterThisTick()
    const pos = me.position
    const reach = this.cfg.reach
    const dist = hitboxDistance(bot, t, pos)
    // Look at the target so the swing (and any aim-based anticheat) is honest.
    if (p.dive && me.elytraFlying) this.aimDive(t)
    else bot.lookAt(t.position.offset(0, (t.height ?? 1.8) * 0.6, 0), true)
    if (p.steer && !me.elytraFlying) {
      const l = this.steerAir(t)
      if (this.dash(l)) return
      // Reach at the landing is ~3.2 blocks from its centre. If even perfect
      // steering leaves more than that plus a margin for a target that turns
      // back, stop now, while there is height left for a safe landing.
      const hopeless = me.velocity.y < 0 && l.miss > 3.2 + 0.1 * l.ticks
      const lastCall = p.commit && !p.committed && me.velocity.y < 0 && l.ticks <= p.commit.ticks
      if (hopeless || (lastCall && l.miss > p.commit.miss)) { this.stats.misses++; return this.disarm('out of reach') }
      if (lastCall) p.committed = true
    }
    if (dist > reach || fall <= (p.minFall ?? this.cfg.minFall)) return

    // Next tick: still airborne and still in reach? Then wait, the fall grows.
    const v = me.velocity
    const next = pos.plus(new Vec3(v.x, v.y, v.z))
    const tv = this.tracker.velocity(t)
    const tNext = t.position.offset(tv.x, 0, tv.z)
    const landsNext = next.y <= this.groundY(pos) + 1e-3
    const eye = next.offset(0, me.eyeHeight ?? 1.62, 0)
    const w = (t.width ?? 0.6) / 2
    const h = t.height ?? 1.8
    const cx = Math.max(tNext.x - w, Math.min(eye.x, tNext.x + w))
    const cy = Math.max(tNext.y, Math.min(eye.y, tNext.y + h))
    const cz = Math.max(tNext.z - w, Math.min(eye.z, tNext.z + w))
    const reachNext = eye.distanceTo(new Vec3(cx, cy, cz)) <= reach
    if (!p.dive && !landsNext && reachNext) return

    this.fire(t, fall)
  }

  // Send the hit right after this tick's position packet.
  fire(t, fall) {
    const bot = this.bot
    const p = this.plan
    p.struck = true
    p.struckTick = this.tickN
    this.smashTick = this.tickN
    p.fall = fall
    // Our charge of the held item (src/cooldown.js), which the server uses for
    // this hit even if we switch to the mace in the same tick.
    p.charge = this.bot.reflex?.cooldown?.charge?.() ?? null
    this.stats.strikes++
    this.stats.lastPredicted = +smashBonus(fall, this.density()).toFixed(2)
    this.stats.lastFall = +fall.toFixed(2)
    const mace = this.maceSlot()
    const axe = this.axeSlot()
    const upTicks = this.tickN - (this.shieldSince.get(t.id) ?? this.tickN)
    const stun = axe >= 0 && (p.mode === 'stun' || (p.mode === 'auto' && shieldBlocks(t, bot.entity.position, upTicks)))
    p.stun = stun
    p.held = bot.heldItem?.name ?? null
    const gliding = bot.entity.elytraFlying
    this.pending = () => {
      // No smash while gliding (MaceItem.canSmashAttack). A second
      // start_fall_flying makes the server stop the glide at once, so the
      // attack right behind it counts as a smash. Our fall is kept.
      if (gliding) bot._client.write('entity_action', { entityId: bot.entity.id, actionId: 'start_fall_flying', jumpBoost: 0 })
      if (bot.getControlState('sprint')) bot.setControlState('sprint', false)
      if (stun) {
        // Stun slam: the axe hit disables the raised shield (and is blocked,
        // so the target keeps no hurt protection), then the mace lands in the
        // same tick. The axe hit resets our charge, so the mace does base x0.2
        // plus the full, unscaled smash bonus (measured: docs/MACE.md).
        bot.setQuickBarSlot(axe)
        bot.attack(t, true)
        this.stats.stunSlams++
      }
      if (mace >= 0) bot.setQuickBarSlot(mace)
      // A sprinting hit is never a crit (Player.canCriticalAttack).
      if (bot.getControlState('sprint')) bot.setControlState('sprint', false)
      bot.attack(t, true)
      // The server has ended the glide, but tells us a tick after the Wind Burst: a rocket
      // that still pulls us down in that tick eats the whole launch (2.2 up became 0.2).
      if (gliding) { bot.entity.elytraFlying = false; bot.fireworkRocketDuration = 0 }
      this.stats.smashes++
      this.log('mace', `${stun ? 'stun slam' : 'smash'} on ${t.username ?? t.name}: fall ${fall.toFixed(2)}, expected bonus ${this.stats.lastPredicted}`)
    }
  }
}

// Hook for the combat reflex. Combat calls chooseWeapon(ctx) every tick it
// wants a weapon (src/reflex/combat.js). Wrap its default like this:
//   const pick = maceWeaponChooser(bot, combat.chooseWeapon.bind(combat))
//   combat.chooseWeapon = pick
// It returns the mace when the hit we are about to make would be a smash worth
// more than the default weapon, else whatever the default picked.
// Of two maces the one with Wind Burst: it throws us up again, so one launch gives
// three smashes. Then Density. Breach hits harder only once.
export function bestMace(items) {
  const worth = (i) => 10 * enchantLevel(i, 'wind_burst') + enchantLevel(i, 'density')
  return items.filter((i) => i?.name === 'mace').sort((a, b) => worth(b) - worth(a))[0] ?? null
}

export function maceWeaponChooser(bot, fallback) {
  return (ctx = {}) => {
    const def = fallback(ctx)
    const mace = bestMace(bot.inventory.items())
    if (!mace) return def
    const m = bot.reflex?.mace
    const fall = m ? m.fallAfterThisTick() : 0
    if (fall <= SMASH_MIN_FALL + 0.1) return def
    // A sword hit at full charge with a crit: its damage attribute x1.5.
    const swordDmg = def ? (attackDamageOf(def.name) * 1.5) : 1.5
    const smash = maceHitDamage({ fall, charge: 1, density: enchantLevel(mace, 'density') })
    return smash > swordDmg ? mace : def
  }
}

// Better hook: keep the sword in hand and switch to the mace only in the
// attack tick, right before bot.attack(). The server then uses the sword's
// charge and damage attribute and adds the smash bonus (measured). Returns the
// hotbar slot to switch to now, or -1 to hit with what we hold. Call it from
// the code that sends the attack, and switch back right after it: the server
// resets our charge for the hit anyway, and never sees the mace on its tick.
// Combat attacks before this tick's position packet goes out, so what counts
// is the fall the server already has (m.fall), not the one after this tick.
export function smashSlotForHit(bot) {
  const m = bot.reflex?.mace
  if (!m) return -1
  const slot = m.maceSlot()
  if (slot < 0 || bot.heldItem?.name === 'mace') return -1
  if (m.fall <= m.cfg.minFall || bot.entity.onGround || bot.entity.elytraFlying) return -1
  m.smashTick = m.tickN
  return slot
}

// attack_damage attribute (1 + item bonus) for common melee items.
export function attackDamageOf(name) {
  const SWORD = { wooden: 4, golden: 4, stone: 5, copper: 5, iron: 6, diamond: 7, netherite: 8 }
  const AXE = { wooden: 7, golden: 7, stone: 9, copper: 9, iron: 9, diamond: 9, netherite: 10 }
  if (name === 'mace') return MACE_BASE
  const mat = name.slice(0, name.lastIndexOf('_'))
  if (name.endsWith('_sword')) return SWORD[mat] ?? 1
  if (name.endsWith('_axe')) return AXE[mat] ?? 1
  return 1
}
