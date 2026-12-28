// Per-tick melee combat. Runs on every physicsTick (50 ms), so it reacts in one
// game tick. Claude only picks *who* to fight; this decides every step, block
// and swing. Techniques, mechanics and sources: docs/COMBAT.md.
//
// One tick, in order:
//  1. pick the target (creeper > whatever can hit us now > lowest health)
//  2. read the threat: creeper fuse, bow draw, enemy shield, enemy swing timer
//  3. shield: raise it when a hit or arrow is coming and we cannot swing first
//  4. swing: only at full charge, outside the target's hurt immunity, never into
//     a working shield; crit when falling, sprint-hit for knockback otherwise
//  5. move: hold a distance band per enemy (in our reach, out of theirs while we
//     recharge), strafe, never walk off a ledge or into a wall, flee fusing creepers
//
// Legit-client rules we keep on purpose (the server would not stop us):
//  - reach 3.0 from the eyes, sprint only while moving forward
//  - no sprint and 1/5 movement while the shield is raised, no swing with it raised

import { Bow } from './bow.js'
import { Pearls } from './pearls.js'
import { Foe } from './foe.js'
import { Tricks } from './tricks.js'
import { Webs } from './webs.js'
import { Vec3 } from 'vec3'
import { smashSlotForHit } from './mace.js'
import { enchantLevel } from '../lib/enchants.js'

const REACH = 3.0
const HOSTILE = new Set([
  'zombie', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'spider', 'cave_spider', 'creeper',
  'witch', 'pillager', 'vindicator', 'evoker', 'ravager', 'zombie_villager', 'slime', 'magma_cube',
  'blaze', 'wither_skeleton', 'piglin_brute', 'hoglin', 'zoglin', 'phantom', 'silverfish', 'endermite',
  'guardian', 'elder_guardian', 'vex', 'breeze', 'creaking', 'warden', 'ghast', 'parched',
])
// Nobody picks a fight with these: a creaking cannot be hurt at all (its heart
// is a block somewhere near), and a warden kills in two hits.
const RUN_FROM = new Set(['creaking', 'warden'])
const RANGED = new Set(['skeleton', 'stray', 'bogged', 'parched', 'pillager', 'witch', 'blaze', 'ghast'])
// Drowned with a trident, piglins with a crossbow and players shoot as well.
export const shoots = (e) => RANGED.has(e.name) || /^(bow|crossbow|trident)$/.test(e.equipment?.[0]?.name ?? '')
// Mob melee reach (1.20.5+): the mob's box grown by sqrt(2.04) - 0.6 = 0.828
// sideways must touch our box. In centre-to-centre horizontal distance that is
// mob half-width + 0.828 + our half-width (0.3).
const MOB_REACH_PAD = 0.828 + 0.3

// Entity metadata indexes for 1.21.11 (minecraft-data metadataKeys).
const META_LIVING_FLAGS = 8 // bit 0: using an item, bit 1: it is the off hand
const META_HEALTH = 9
const META_CREEPER_SWELL = 16 // -1 idle, 1 fusing
const META_CREEPER_IGNITED = 18
const META_CHARGING = 16 // bit 0: a blaze on fire, a ghast with its mouth open

const SHIELD_DELAY = 5 // ticks a raised shield needs before it blocks
const IMMUNITY = 10 // hurt-immunity ticks after a hit

// Small seeded RNG (mulberry32) so test rounds can be replayed with the same seed.
export function makeRng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// These leave us alone until something angers them, and hitting one angers all
// of its kind near by. The server tells us when one is after somebody: bit 2 of
// the mob flags, and for an enderman its open mouth.
// A wolf was not in it: three of them killed a bot in its sixth minute that went on hunting a pig.
const NEUTRAL = new Set(['zombified_piglin', 'piglin', 'enderman', 'wolf'])
const META_MOB_FLAGS = 15
const META_ENDERMAN_SCREAMING = 17
const isAngry = (e) => (Number(e.metadata?.[META_MOB_FLAGS] ?? 0) & 4) !== 0 || e.name === 'enderman' && !!e.metadata?.[META_ENDERMAN_SCREAMING]

export function isHostile(e) {
  if (!e) return false
  if (NEUTRAL.has(e.name)) return isAngry(e)
  return e.type === 'hostile' || HOSTILE.has(e.name)
}

// Those a sweep makes an enemy of: an iron golem kills in three hits, through
// diamond armour, and it comes for whoever hits it or a villager.
const PEACE = /^(iron_golem|villager|wandering_trader|trader_llama|llama|wolf|piglin|zombified_piglin|enderman|polar_bear|bee|panda|dolphin)$/
const golems = new Map() // id -> until when it is after us
export const golemAfterUs = (bot, e) => {
  if (e.name !== 'iron_golem' || !e.isValid) return false
  if (golems.get(e.id) > Date.now()) return true
  // On the attack, and no monster near that it could mean.
  return isAngry(e) && !Object.values(bot.entities).some((o) => o !== e && o.isValid && isHostile(o) && o.position.distanceTo(e.position) < 16) && e.position.distanceTo(bot.entity.position) < 12
}

// Whom a sweeping blow at `t` would hit as well: it takes a sword, full charge
// and both feet on the ground, and reaches one block round the target.
export function sweptPeace(bot, t) {
  if (!/_sword$/.test(bot.heldItem?.name ?? '')) return null
  const r = (t.width ?? 0.6) / 2 + 1.3
  return Object.values(bot.entities).find((e) => e !== t && e.isValid && PEACE.test(e.name ?? '') && !(NEUTRAL.has(e.name) && isAngry(e)) &&
    Math.abs(e.position.x - t.position.x) < r + (e.width ?? 0.6) / 2 && Math.abs(e.position.z - t.position.z) < r + (e.width ?? 0.6) / 2 &&
    e.position.y < t.position.y + (t.height ?? 1.8) + 0.5 && e.position.y + (e.height ?? 1.8) > t.position.y - 0.5) ?? null
}

// Distance from our eyes to the closest point of the target's hitbox.
export function hitboxDistance(bot, target, from = bot.entity.position) {
  const eye = from.offset(0, bot.entity.eyeHeight ?? 1.62, 0)
  const w = (target.width ?? 0.6) / 2
  const h = target.height ?? 1.8
  const p = target.position
  const cx = Math.max(p.x - w, Math.min(eye.x, p.x + w))
  const cy = Math.max(p.y, Math.min(eye.y, p.y + h))
  const cz = Math.max(p.z - w, Math.min(eye.z, p.z + w))
  return eye.distanceTo(new Vec3(cx, cy, cz))
}

// Blocks to put in a creeper's way.
const WALL = new Set(['cobblestone', 'cobbled_deepslate', 'stone', 'dirt', 'netherrack', 'andesite', 'diorite', 'granite', 'tuff', 'deepslate', 'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks'])
const hdist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
const usingItem = (e) => (Number(e.metadata?.[META_LIVING_FLAGS] ?? 0) & 1) === 1
const usingOffhand = (e) => (Number(e.metadata?.[META_LIVING_FLAGS] ?? 0) & 3) === 3
const drawing = (e) => (e.name === 'blaze' || e.name === 'ghast' ? (Number(e.metadata?.[META_CHARGING] ?? 0) & 1) === 1 : usingItem(e) && !usingOffhand(e))
// Ticks from the first sign of a shot until the shield has to go up. It needs 5
// to work. A bow is drawn for 20, a drowned throws every 40, a blaze burns for
// 60 before its first fireball and a ghast shoots 10 after it opens its mouth.
// A crossbow does not shoot while it is being loaded.
const shotLead = (e) => {
  if (e.name === 'blaze') return 45
  if (e.name === 'ghast') return 0
  return { crossbow: 99, trident: 26 }[e.equipment?.[0]?.name] ?? 12
}
// What a fight needs in the hotbar.
const FIGHT_ITEM = /sword|mace|bow|trident|shield|totem|apple|pearl|bucket|potion|wind_charge|cobweb/

// Vanilla numbers: attack damage of what is in the hand, armor points, and what
// is left of a hit after them. `guard`: levels of Protection on all four pieces.
const MATERIALS = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite']
function weaponDamage(name = '') {
  const m = MATERIALS.findIndex((x) => name.startsWith(x))
  if (name.endsWith('_sword')) return [4, 4, 5, 5, 6, 7, 8][m]
  if (name.endsWith('_axe')) return [7, 7, 9, 9, 9, 9, 10][m]
  return { mace: 6, trident: 9 }[name] ?? 1
}
function armorPoints(name = '') {
  const part = ['helmet', 'chestplate', 'leggings', 'boots'].findIndex((x) => name.endsWith(x))
  const of = { leather: [1, 3, 2, 1], golden: [2, 5, 3, 1], copper: [2, 4, 3, 1], chainmail: [2, 5, 4, 1], iron: [2, 6, 5, 2], diamond: [3, 8, 6, 3], netherite: [3, 8, 6, 3], turtle: [2] }
  return of[name.split('_')[0]]?.[part] ?? 0
}
// breach: levels of it on the weapon, each makes armor 15% less effective.
function hurtOf(damage, armor, items, guard, breach = 0) {
  const tough = items.reduce((n, i) => n + (/^diamond/.test(i?.name) ? 2 : /^netherite/.test(i?.name) ? 3 : 0), 0)
  return damage * (1 - Math.max(0, Math.min(20, Math.max(armor / 5, armor - 4 * damage / (tough + 8))) / 25 - 0.15 * breach)) * (1 - Math.min(20, guard) / 25)
}

const KEYS = [['forward'], ['forward', 'left'], ['left'], ['back', 'left'], ['back'], ['back', 'right'], ['right'], ['forward', 'right']]

export class CombatReflex {
  constructor(bot, cooldown, log) {
    this.bot = bot
    this.cd = cooldown
    this.log = log
    this.target = null
    this.explicit = false // target was ordered (fight/duel), not picked by us
    this.group = null // { radius } while clearing an area
    this.walk = false // a task walks us to the target on a path
    this.enabled = true
    this.autoDefend = true // fight hostiles that threaten us even with no order
    this.cfg = { defendRadius: 6, rangedRadius: 14, creeperRadius: 8, useShield: true, crits: true, gapple: true, combo: true, swap: true, webs: true, bow: true, tricks: true, fastStun: true, kite: process.env.COMBAT_KITE !== '0' }
    this.rng = process.env.COMBAT_SEED ? makeRng(Number(process.env.COMBAT_SEED)) : Math.random
    this.lastHurt = new Map() // entity id -> tick it was last hurt
    this.shutOut = new Map() // creeper id -> how often we shut it out
    // The server throws out a player who hits an arrow, an item or an orb.
    const attack = bot.attack.bind(bot)
    bot.attack = (e, swing) => { if (e && e !== bot.entity && e.type !== 'projectile' && !/^(item|experience_orb)$/.test(e.name ?? '')) attack(e, swing) }
    this.lastSwing = new Map() // entity id -> tick it last swung its arm
    this.swingGaps = new Map() // entity id -> ticks between its last few swings
    this.useSince = new Map() // entity id -> tick it started using an item (bow draw / shield)
    this.shieldDisabledUntil = new Map() // entity id -> tick its shield works again
    this.strafeDir = 1
    this.strafeUntil = 0
    this.wtapUntil = -1
    this.readySince = null
    this.lastAttackTick = -100
    this.axeTick = -100
    this.arrowGuard = new Map() // archer id -> [first, last] tick its arrow can hit us
    this.hitsBy = new Map() // player id -> { n, at }: hits on us and the tick of the last
    this.fruitless = new Map() // entity id -> how long a group fight got nowhere with it
    this.ignored = new Map() // entity id -> time until which we leave it alone: we cannot get at it
    this.dead = new Set() // entity ids of the fallen: they lie there for a second yet
    this.seenIdle = new Set() // ranged mobs we have seen not drawing
    this.shieldUp = false
    this.shieldSince = 0
    this.myShieldDisabledUntil = -1
    this.baitUntil = -1
    this.closeSince = null // tick we came within swinging range of a player
    this.waitingSince = null
    this.eatingGapple = false
    this.gappleAfter = 0 // the last apple still works until this tick
    // What the server knows: positions we already sent. physicsTick runs before
    // this tick's movement packet, so an attack sent now is judged on these.
    this.sent = { y: null, prevY: null, onGround: true, falling: false }
    this.swapping = false
    this.bow = new Bow(this)
    this.pearls = new Pearls(this)
    this.foe = new Foe(this, usingItem)
    this.tricks = new Tricks(this)
    this.webs = new Webs(this)
    this.hunting = false // hunt() runs: it brings us to the target when we lose touch
    this.fightBack = false // that hunt is our own idea, not an order
    this.awaySince = null // tick we began to get clear of a player to eat
    this.awayAfter = 0
    this.stats = { swings: 0, crits: 0, sprintHits: 0, kills: 0, serverCrits: 0, shieldRaises: 0, shieldDisables: 0, gapples: 0, totemPops: 0, fled: 0, stuns: 0, swaps: 0, blastHits: 0, blastDamage: 0 }
    this.targetY = new Map() // entity id -> [y last tick, ticks it has not moved vertically]
    this.owned = false // true while we drive the movement controls
    this.debug = !!process.env.COMBAT_DEBUG

    // Creeper blasts on us, from the server's damage_event source. The damage
    // is the health drop in the update that follows.
    this.lastHealth = bot.health ?? 20
    bot.on('health', () => {
      if (this.blastPending) { this.stats.blastDamage = +(this.stats.blastDamage + Math.max(0, this.lastHealth - bot.health)).toFixed(1); this.blastPending = false }
      this.lastHealth = bot.health
    })
    bot.on('entityHurt', (e, source) => {
      if (!e) return
      this.lastHurt.set(e.id, this.cd.tick)
      if (e === bot.entity && source?.name === 'iron_golem') golems.set(source.id, Date.now() + 40000)
      if (e === bot.entity && source?.name === 'drowned') this.speared = this.cd.tick
      if (e === bot.entity && source?.name === 'creeper') { this.stats.blastHits++; this.blastPending = true; this.log('combat', 'hit by a creeper blast') }
      // Whoever hits one of our team has hit us.
      if (this.mate(e) && source?.type === 'player' && source !== bot.entity && !this.mate(source)) this.hitsBy.set(source.id, { n: 2, at: this.cd.tick, hit: this.cd.tick })
      if (e === bot.entity && source) {
        this.fruitless.delete(source.id) // it can get at us after all
        if (source.type === 'player' && source !== bot.entity && !this.mate(source)) {
          const h = this.hitsBy.get(source.id)
          // While we fight a mob beside him, one hit can be meant for the mob.
          const t = this.target
          const astray = t && t.type !== 'player' && hdist(t.position, source.position) < 5
          this.hitsBy.set(source.id, { n: (h && this.cd.tick - h.at <= 200 ? h.n : 0) + (astray ? 1 : 2), at: this.cd.tick, hit: this.cd.tick })
        }
      }
      if (e === bot.entity && this.debug) {
        const s = source ?? this.target
        if (s) this.log('combat', `hurt by ${s.name ?? s.username} at hd ${hdist(s.position, bot.entity.position).toFixed(2)} hit ${hitboxDistance(bot, s).toFixed(2)} hp ${bot.health.toFixed(1)} shield ${this.shieldUp ? this.cd.tick - this.shieldSince : '-'} drawFlag ${usingItem(s)} drawn ${this.useSince.has(s.id) ? this.cd.tick - this.useSince.get(s.id) : '-'} hasShield ${this.hasShield()} off ${this.offhand()?.name}`)
      }
    })
    bot.on('entitySwingArm', (e) => {
      const gap = this.cd.tick - (this.lastSwing.get(e.id) ?? -100)
      if (gap >= 8 && gap <= 40) this.swingGaps.set(e.id, [...(this.swingGaps.get(e.id) ?? []), gap].slice(-5))
      this.lastSwing.set(e.id, this.cd.tick)
      // Hits that our shield takes do not hurt us, but he is still at it.
      const h = this.hitsBy.get(e.id)
      if (!h || !this.shieldUp || hdist(e.position, bot.entity.position) >= 5) return
      if (this.cd.tick - this.blockedAt <= 2) h.n++
      if (h.n >= 2) h.at = this.cd.tick
    })
    this.blockedAt = -100 // tick our shield last took a hit
    bot.on('soundEffectHeard', (name, at) => { if (/shield.block/.test(name) && at.distanceTo(bot.entity.position) < 1) this.blockedAt = this.cd.tick })
    // The shot itself, with who fired it. A crossbow gives no sign before it,
    // and a drowned holds its trident up all the time between two throws.
    bot._client.on('spawn_entity', (p) => {
      if (!/^(arrow|spectral_arrow|trident)$/.test(bot.entities[p.entityId]?.name ?? '')) return
      const by = bot.entities[p.objectData]
      if (!by || !bot.entity || !this.useSince.has(by.id) && !this.arrowGuard.has(by.id)) return
      const now = this.cd.tick
      this.arrowGuard.set(by.id, [now, now + Math.ceil(hdist(by.position, bot.entity.position) / 1.5) + 2])
      if (this.useSince.has(by.id) && by.equipment?.[0]?.name === 'trident') this.useSince.set(by.id, now)
    })
    // The server's crit particles on whatever we just hit: ground truth for crits.
    bot.on('entityCriticalEffect', (e) => { if (e !== bot.entity && this.cd.tick - this.lastAttackTick <= 3) this.stats.serverCrits++ })
    bot._client.on('entity_status', (p) => {
      if (p.entityStatus === 30 && p.entityId === bot.entity?.id) this.myShieldDisabledUntil = this.cd.tick + 100 // older servers
      if (p.entityStatus === 35) { // totem of undying popped
        if (p.entityId === bot.entity?.id) { this.stats.totemPops++; this.log('combat', 'our totem popped') }
        else if (this.target && p.entityId === this.target.id) this.log('combat', 'target totem popped')
      }
    })
    // An axe disabled our shield: the server puts the shield on cooldown.
    bot._client.on('set_cooldown', (p) => {
      if (!String(p.cooldownGroup).includes('shield')) return
      // The server says when it is over, with a 0. Raised a tick before that the
      // shield is up for us only, and he hits us through it for as long as we hold it.
      if (p.cooldownTicks <= 0) { this.myShieldDisabledUntil = this.cd.tick; return }
      this.myShieldDisabledUntil = this.cd.tick + p.cooldownTicks + 10
      this.shieldUp = false
      this.log('combat', `our shield is disabled for ${p.cooldownTicks} ticks`)
    })
    bot.on('entityDead', (e) => {
      // The body lies there for another second: nobody fights it any more.
      if (e !== bot.entity) e.isValid = false
      this.hitsBy.delete(e.id)
      this.dead.add(e.id)
      if (this.target && e.id === this.target.id) {
        this.stats.kills++
        this.log('combat', `killed ${e.name ?? e.username}`)
        this.dropTarget()
      }
    })
    bot.on('entityGone', (e) => {
      if (this.target && e.id === this.target.id) this.dropTarget()
      for (const m of [this.lastHurt, this.lastSwing, this.swingGaps, this.useSince, this.shieldDisabledUntil, this.arrowGuard, this.hitsBy, this.fruitless, this.ignored]) m.delete(e.id)
      this.seenIdle.delete(e.id)
      this.dead.delete(e.id)
    })
    bot.on('death', () => this.stop())
    bot.on('physicsTick', () => { try { this.tick() } catch (err) { this.log('error', `combat tick: ${err.message}`) } })
  }

  engage(entity, { explicit = true } = {}) {
    if (this.target === entity) { this.explicit ||= explicit; return }
    this.target = entity
    this.explicit = explicit
    this.readySince = null
    this.log('combat', `engaging ${entity.username ?? entity.name} (id ${entity.id})`)
  }

  // Clear every hostile within `radius`, best target first, until none are left.
  fightGroup(radius = 16) {
    this.group = { radius }
    this.explicit = false
    this.fruitless.clear()
  }

  dropTarget() {
    this.target = null
    this.explicit = false
    if (!this.group) this.releaseControls()
  }

  stop() {
    this.target = null
    this.explicit = false
    this.group = null
    this.walk = false
    this.hitsBy.clear()
    this.lowerShield()
    this.releaseControls()
  }

  releaseControls() {
    if (!this.owned) return
    for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) this.bot.setControlState(c, false)
    this.owned = false
  }

  // --- what is around us ---------------------------------------------------

  mobReach(e) {
    return (e.width ?? 0.6) / 2 + MOB_REACH_PAD
  }

  // Centre distance at which our reach touches the target's hitbox (eye level inside its height).
  hitHd(e) {
    return REACH + (e.width ?? 0.6) / 2
  }

  fusing(e) {
    return e.name === 'creeper' && (Number(e.metadata?.[META_CREEPER_SWELL]) === 1 || !!e.metadata?.[META_CREEPER_IGNITED])
  }

  healthOf(e) {
    const h = Number(e.metadata?.[META_HEALTH])
    return Number.isFinite(h) && h > 0 ? h : (e.health ?? 20)
  }

  canSee(e) {
    try {
      const eye = this.bot.entity.position.offset(0, 1.62, 0)
      const to = e.position.offset(0, (e.height ?? 1.8) * 0.8, 0)
      const dir = to.minus(eye)
      const len = dir.norm()
      const hit = this.bot.world.raycast(eye, dir.normalize(), len)
      return !hit
    } catch { return true }
  }

  alive(e) { return e.isValid && !this.dead.has(e.id) }

  mate(e) { return e.type === 'player' && !!this.bot.team?.has(e.username) }

  // A player who hit us. Standing still afterwards does not make him a friend: it
  // is over when one of us is dead or gone, or 45 seconds after the last hit of
  // either side. Nobody can hurt a player in creative mode.
  attackedBy(e) {
    const h = this.hitsBy.get(e.id)
    if (!h || h.n < 2 || [1, 3].includes(this.bot.players[e.username]?.gamemode)) return false
    return this.cd.tick - Math.max(h.at, this.lastHurt.get(e.id) ?? -1000) <= 900
  }

  // One hit by a player: no fight yet, but the shield goes up for the next one.
  struckBy() {
    return Object.values(this.bot.entities).find((e) => e.type === 'player' && this.cd.tick - (this.hitsBy.get(e.id)?.at ?? -100) < 60 && hdist(e.position, this.bot.entity.position) < 6)
  }

  // The nearest player who attacked us and whom we can take on, however far off:
  // a bow reaches much further than we look for a fight. Not one with a warden by him.
  enemy() {
    const me = this.bot.entity.position
    let best = null
    for (const e of Object.values(this.bot.entities)) {
      if (e.type !== 'player' || e === this.bot.entity || !this.alive(e) || !this.attackedBy(e) || this.outmatched(e, 20) || this.guarded(e)) continue
      if (!best || e.position.distanceTo(me) < best.position.distanceTo(me)) best = e
    }
    return best
  }

  guarded(p) { return Object.values(this.bot.entities).some((e) => e.name === 'warden' && this.alive(e) && e.position.distanceTo(p.position) < 24) }

  // A mob that stands on top of us and hits us while we are after a player.
  biter() {
    const me = this.bot.entity.position
    return Object.values(this.bot.entities).find((e) => isHostile(e) && e.name !== 'creeper' && !RUN_FROM.has(e.name) && this.alive(e) &&
      hdist(e.position, me) < this.mobReach(e) + 0.8 && Math.abs(e.position.y - me.y) < 2.5 && this.canSee(e)) ?? null
  }

  // A warden near us: no fight is worth it, not with a player either. A survival
  // task has its own way to run, over a path.
  beast() {
    if (this.bot.actions?.task && !this.hunting) return null
    const me = this.bot.entity.position
    const range = this.running ? 48 : 20
    return Object.values(this.bot.entities).find((e) => e.name === 'warden' && this.alive(e) && e.position.distanceTo(me) < range) ?? null
  }

  // Somebody in creative mode who hits us: nothing we do hurts him, so get away.
  bully() {
    const me = this.bot.entity.position
    return Object.values(this.bot.entities).find((e) => e.type === 'player' && e !== this.bot.entity && this.bot.players[e.username]?.gamemode === 1 &&
      this.cd.tick - (this.hitsBy.get(e.id)?.hit ?? -1000) < 100 && hdist(e.position, me) < 12)
  }

  // Would this player kill us with less than half the hits that we need for him?
  outmatched(t, health = this.bot.health) {
    if (this.tricks.busy) return false // the elytra is on for a moment, where the chestplate was
    const armor = (items) => items.reduce((n, i) => n + armorPoints(i?.name), 0)
    const { slots } = this.bot.inventory
    const mine = slots.slice(5, 9)
    const his = (t.equipment ?? []).slice(2, 6)
    const level = (i, name) => enchantLevel(this.bot, i, name)
    const hit = (i) => { const s = level(i, 'sharpness'); return weaponDamage(i?.name) + (s ? 0.5 * s + 0.5 : 0) }
    const guard = (items) => items.reduce((n, i) => n + level(i, 'protection'), 0)
    // The best we have in the bag, not what we hold: the axe and the mace do their
    // part by a swap. By the sword alone a player with an axe looked too strong.
    const ours = Math.max(...[null, ...this.bot.inventory.items()].map((i) => hurtOf(hit(i), armor(his), his, guard(his), level(i, 'breach'))))
    const need = this.healthOf(t) / ours
    const needs = health / hurtOf(hit(t.equipment?.[0]), armor(mine), mine, guard(mine))
    return need > needs * 2
  }

  // A group target that we neither hit nor get at: behind a wall, in a cave
  // below, up on a pillar. Asked every 5 ticks. True after 10 seconds next to
  // one we cannot see, or 30 seconds in the open or on the way.
  outOfReach(e) {
    const hurt = this.cd.tick - (this.lastHurt.get(e.id) ?? -100) < 10
    const hidden = e.position.distanceTo(this.bot.entity.position) <= 8 && !this.canSee(e)
    const n = hurt ? 0 : (this.fruitless.get(e.id) ?? 0) + (hidden ? 15 : 5)
    this.fruitless.set(e.id, n)
    return n >= 600
  }

  // Tier 3: creeper close by. Tier 2: can hit us now (melee in reach soon, or a
  // ranged mob with line of sight). Tier 1: the rest, lowest health first.
  threat(e) {
    const me = this.bot.entity.position
    const hd = hdist(e.position, me)
    // One that is not lit yet and not beside us waits while a zombie hits us: we stood with the
    // sword in the hand and an eye on the creeper, and three zombies took ten hearts. In iron
    // the wall is the better answer (3 of 50 died this way, none before).
    const strong = () => this.bot.inventory.slots.slice(5, 9).reduce((n, i) => n + armorPoints(i?.name), 0) >= 16
    if (e.name === 'creeper' && hd < this.cfg.creeperRadius) return hd > 3 && !this.fusing(e) && strong() && this.biter() ? { tier: 1, key: hd } : { tier: 3, key: hd }
    if (shoots(e) && hd < this.cfg.rangedRadius && this.canSee(e)) return { tier: 2, key: hd }
    // It calls three new vexes every 17 seconds: killing those first never ends.
    // But a mob with an axe or a sword that comes at us goes before it.
    if (e.name === 'evoker' && hd < 16 && this.canSee(e)) return this.menace(12) ? { tier: 1, key: 50 + hd } : { tier: 2, key: hd }
    if (e.name === 'vex' && this.caster()) return { tier: 1, key: 80 + hd }
    if (hd < this.mobReach(e) * 1.41 + 2) return { tier: 2, key: hd }
    return { tier: 1, key: this.healthOf(e) + hd * 0.01 }
  }

  // The nearest mob that hits hard from close up, within `range`. Vexes fly after
  // us wherever we go, and creepers have their own rules.
  menace(range) {
    const me = this.bot.entity.position
    let near = null
    for (const e of Object.values(this.bot.entities)) {
      if (!this.alive(e) || !isHostile(e) || shoots(e) || /^(evoker|evoker_fangs|vex|creeper)$/.test(e.name)) continue
      const d = e.position.distanceTo(me)
      if (d < range && Math.abs(e.position.y - me.y) < 4 && this.canSee(e)) { near = e; range = d }
    }
    return near
  }

  // The nearest mob with a spear, our target before others. It hits from four blocks,
  // the harder the faster we run into it.
  lancer(target) {
    const me = this.bot.entity.position
    const near = (e) => hdist(e.position, me) - (e === target ? 2 : 0)
    return Object.values(this.bot.entities).filter((e) => e !== this.bot.entity && e.type !== 'player' && /_spear$/.test(e.equipment?.[0]?.name ?? '') && this.alive(e) && isHostile(e) && hdist(e.position, me) < 6 && this.canSee(e))
      .sort((a, b) => near(a) - near(b))[0] ?? null
  }

  // An evoker near by and in sight.
  caster() {
    const me = this.bot.entity.position
    return Object.values(this.bot.entities).find((e) => e.name === 'evoker' && this.alive(e) && hdist(e.position, me) < 16 && this.canSee(e))
  }

  pickTarget(radius) {
    const me = this.bot.entity.position
    let best = null
    let bestT = null
    for (const e of Object.values(this.bot.entities)) {
      if (e === this.bot.entity || !isHostile(e) && !this.attackedBy(e) || !this.alive(e) || RUN_FROM.has(e.name)) continue
      if (this.fruitless.get(e.id) >= 600) continue
      const hd = hdist(e.position, me)
      const dy = Math.abs(e.position.y - me.y)
      if (hd > radius || dy > 6 && (dy > 16 || !this.canSee(e))) continue
      const t = this.threat(e)
      if (!best || t.tier > bestT.tier || (t.tier === bestT.tier && t.key < bestT.key)) { best = e; bestT = t }
    }
    return best ? { e: best, t: bestT } : null
  }

  // Keep the current target unless the new one is a higher tier or clearly
  // closer. Flipping every few ticks means finishing nobody.
  worthSwitch(pick) {
    const cur = this.target
    if (!cur || !cur.isValid) return true
    if (!this.canSee(cur) && this.canSee(pick) && this.biter()) return true
    const a = this.threat(pick)
    const b = this.threat(cur)
    if (a.tier !== b.tier) return a.tier > b.tier
    return a.key < b.key - 1.5
  }

  // Every bow user near us, not only the target: when it started drawing, and
  // how long to keep covering after it lets go. Returns the most urgent archer.
  trackArchers() {
    const now = this.cd.tick
    const me = this.bot.entity.position
    let worst = null
    for (const e of Object.values(this.bot.entities)) {
      if (e === this.bot.entity || !this.alive(e) || !shoots(e)) continue
      const isPlayer = e.type === 'player'
      // Other players shoot at other things: only the one we fight counts.
      if (isPlayer ? e !== this.target && !this.attackedBy(e) : !isHostile(e)) continue
      const hd = hdist(e.position, me)
      const range = isPlayer || e.name === 'ghast' ? 32 : 16
      if (hd > range + 4) continue
      const lead = shotLead(e)
      const weapon = e.equipment?.[0]?.name
      if (drawing(e)) {
        // First seen mid-draw: assume the worst, it is about to shoot.
        if (!this.useSince.has(e.id)) this.useSince.set(e.id, this.seenIdle.has(e.id) ? now : now - lead)
        // A throw that did not come: the drowned starts to count again.
        if (weapon === 'trident' && now - this.useSince.get(e.id) > 45) this.useSince.set(e.id, now)
      } else if (!usingOffhand(e)) { // a raised shield is timed in targetBlocking
        // Released: the arrow flies ~1.5 blocks a tick, keep covering until it lands.
        // A fireball starts slowly. A mob waits 20 to 40 ticks with a loaded crossbow.
        if (this.useSince.has(e.id) && now - this.useSince.get(e.id) >= 8) {
          const flight = e.name === 'blaze' || e.name === 'ghast' ? 8 + Math.ceil(hd * 0.9) : Math.ceil(hd / 1.5) + 2
          this.arrowGuard.set(e.id, weapon === 'crossbow' ? [isPlayer ? now : now + 12, now + 40 + flight] : [now, now + flight])
        }
        this.useSince.delete(e.id)
        this.seenIdle.add(e.id)
      }
      const drawn = this.useSince.has(e.id) && !usingOffhand(e) ? now - this.useSince.get(e.id) : -1
      const guard = this.arrowGuard.get(e.id)
      const urgent = drawn >= lead || !!guard && now >= guard[0] && now <= guard[1]
      if (urgent && hd < range && (!worst || hd < worst.hd) && this.canSee(e)) worst = { e, hd }
    }
    return worst?.e ?? null
  }

  // Hostiles that should pull us into a fight even with no order.
  defenseTarget() {
    const me = this.bot.entity.position
    let best = null
    let bestT = null
    let bestSeen = false
    for (const e of Object.values(this.bot.entities)) {
      const attacker = this.attackedBy(e)
      if (e === this.bot.entity || !isHostile(e) && !attacker || !this.alive(e) || RUN_FROM.has(e.name)) continue
      const hd = hdist(e.position, me)
      const dy = Math.abs(e.position.y - me.y)
      if (dy > 14) continue
      if (this.fightBack && e.type !== 'player' && hd > 4) continue // a player is after us: only what bites us now
      if (this.ignored.get(e.id) > Date.now() && e.position.distanceTo(me) > 3.5) continue
      const sniper = shoots(e) && hd < this.cfg.rangedRadius && this.canSee(e)
      // In the water with one that throws tridents near by nothing helps but to swim at
      // him and hit: four throws killed a bot in diamond that looked for a way ashore.
      const thrower = sniper && e.name === 'drowned' && this.bot.entity.isInWater && this.cd.tick - (this.speared ?? -1000) < 200 && dy <= 9
      // On foot we only get at what stands about level with us. For one up on a
      // ledge, in the air or with a trident down the beach it takes a bow, and
      // for that our head must get out of the water.
      const ok = dy <= 4 && (hd < this.cfg.defendRadius || e.name === 'creeper' && hd < this.cfg.creeperRadius || e.name === 'evoker' && hd < 16 && this.canSee(e) ||
          sniper && (RANGED.has(e.name) || e.equipment?.[0]?.name === 'crossbow') && e.name !== 'ghast' || attacker && hd < 24 && this.canSee(e)) ||
        thrower ||
        sniper && !(this.bot.entity.isInWater && this.wet(me.offset(0, 2.6, 0))) && !this.wet(e.position.offset(0, 1, 0)) && this.bow.armed(e)
      if (!ok) continue
      // Behind our own walls: what we cannot see cannot hit us.
      if (this.bot.reflex?.wall?.on && !this.canSee(e)) continue
      // Whom we see comes before whom we do not: a creeper hidden behind a zombie was the
      // worst threat, nobody saw it, and so nobody hit back at the zombie either.
      const seen = this.canSee(e)
      if (best && bestSeen && !seen) continue
      const t = this.threat(e)
      if (!best || seen && !bestSeen || t.tier > bestT.tier || (t.tier === bestT.tier && t.key < bestT.key)) { best = e; bestT = t; bestSeen = seen }
    }
    return best
  }

  // Nothing to fight and nothing to do, but arrows come from where we cannot
  // go, or a player has hit us: hold the shield towards them. A task has to keep its hands and camera.
  guardIdle() {
    const bot = this.bot
    if (!this.autoDefend || bot.actions?.task || bot.pathfinder?.goal || bot.hazard) return false
    const from = this.trackArchers() ?? this.struckBy()
    if (!from) return false
    this.ensureShield()
    if (!this.hasShield()) return false
    bot.lookAt(from.position.offset(0, (from.height ?? 1.8) * 0.7, 0), true)
    this.raiseShield()
    return true
  }

  // How far each fuse has burnt, of 30 ticks. It burns back as slowly as it
  // burnt down, so a creeper that lit up a moment ago goes off much sooner.
  trackFuses() {
    this.fuses ??= new Map()
    for (const e of Object.values(this.bot.entities)) {
      if (e.name !== 'creeper') continue
      const f = (this.fuses.get(e.id) ?? 0) + (this.fusing(e) ? 1 : -1)
      if (f > 0) this.fuses.set(e.id, Math.min(f, 30))
      else this.fuses.delete(e.id)
    }
    for (const id of this.fuses.keys()) if (!this.bot.entities[id]) this.fuses.delete(id)
  }

  // A fusing creeper near us overrides any target: we run first.
  creeperEmergency() {
    const me = this.bot.entity.position
    let worst = null
    for (const e of Object.values(this.bot.entities)) {
      if (e.name !== 'creeper' || !e.isValid || !this.fusing(e)) continue
      const d = e.position.distanceTo(me)
      if (d < 7.5 && (!worst || d < worst.d)) worst = { e, d }
    }
    return worst?.e ?? null
  }

  // --- items ---------------------------------------------------------------

  weaponRank(n) {
    const mat = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite']
    const m = mat.findIndex((x) => n.startsWith(x))
    if (n.endsWith('_sword')) return 100 + m
    if (n.endsWith('_axe')) return 50 + m
    return -1
  }

  // The one place that decides the main-hand weapon. Other reflexes (for
  // example a mace module) may replace it: bot.reflex.combat.chooseWeapon =
  // (ctx) => item. ctx = { target, kind, falling, stunFollowUp }. Return an
  // inventory item, or null to keep what is held.
  chooseWeapon(ctx = {}) {
    let best = null
    for (const it of this.bot.inventory.items()) if (this.weaponRank(it.name) > (best ? this.weaponRank(best.name) : -1)) best = it
    return best
  }

  ensureWeapon(ctx = {}) {
    if (this.bot.handBusy || this.swapping || this.equipping) return
    const best = this.chooseWeapon(ctx)
    const held = this.bot.heldItem
    if (best && (!held || held.slot !== best.slot) && best.name !== held?.name) {
      this.equipping = true
      this.bot.equip(best, 'hand').catch(() => {}).finally(() => { this.equipping = false })
    }
  }

  offhand() { return this.bot.inventory.slots[45] }

  hasShield() {
    return this.offhand()?.name === 'shield' && this.cd.tick >= this.myShieldDisabledUntil
  }

  // Put a shield in the off hand, unless survival keeps a totem there.
  ensureShield() {
    if (!this.cfg.useShield || this.bot.handBusy || this.equippingShield) return
    const off = this.offhand()
    if (off) return
    if (this.bot.inventory.items().some((i) => i.name === 'totem_of_undying')) return
    const s = this.bot.inventory.items().find((i) => i.name === 'shield')
    if (!s) return
    this.equippingShield = true
    this.bot.equip(s, 'off-hand').catch(() => {}).finally(() => { this.equippingShield = false })
  }

  // An axe in the bag is no use against a shield: bring one to the hotbar.
  ensureAxe(t) {
    const bot = this.bot
    if (t.type !== 'player' || t.equipment?.[1]?.name !== 'shield' || this.cd.tick < (this.axeAfter ?? 0)) return
    if (bot.handBusy || bot.currentWindow || this.swapping || this.equipping || this.equippingShield) return
    if (this.hotbarSlotOf((n) => n.endsWith('_axe')) >= 0) return
    const axe = bot.inventory.items().find((i) => i.name.endsWith('_axe'))
    if (!axe) return
    const slots = [0, 1, 2, 3, 4, 5, 6, 7, 8]
    const at = (i) => bot.inventory.slots[36 + i]
    const to = slots.find((i) => !at(i)) ?? slots.find((i) => i !== bot.quickBarSlot && !FIGHT_ITEM.test(at(i).name))
    if (to === undefined) return
    this.axeAfter = this.cd.tick + 40
    this.equipping = true
    bot.moveSlotItem(axe.slot, 36 + to).catch(() => {}).finally(() => { this.equipping = false })
  }

  // The hotbar slot to switch to for one hit, or -1 for what we hold. In the tick of
  // the switch the server still takes the charge and the damage of the held weapon,
  // but already the enchantments of the new one: Breach goes through full armor.
  swapSlot(t, crit) {
    const { bot } = this
    const armor = (t.equipment ?? []).slice(2, 6)
    const points = armor.reduce((n, i) => n + armorPoints(i?.name), 0)
    const level = (i, name) => enchantLevel(bot, i, name)
    const base = weaponDamage(bot.heldItem?.name) * (crit ? 1.5 : 1)
    const worth = (i) => { const s = level(i, 'sharpness'); return hurtOf(base + (s ? 0.5 * s + 0.5 : 0), points, armor, 0, level(i, 'breach')) }
    let best = -1
    let most = worth(bot.heldItem) * 1.1
    for (let n = 0; n < 9; n++) {
      const i = bot.inventory.slots[36 + n]
      if (n === bot.quickBarSlot || !/_sword$|_axe$|^mace$/.test(i?.name ?? '') || worth(i) <= most) continue
      best = n
      most = worth(i)
    }
    return best
  }

  // A mace with Breach in the bag does nothing there: bring it to the hotbar.
  ensureBreach(t) {
    const { bot } = this
    if (t.type !== 'player' || this.cd.tick < (this.breachAfter ?? 0) || bot.handBusy || bot.currentWindow || this.swapping || this.equipping || this.equippingShield) return
    const breach = (i) => i?.name === 'mace' && enchantLevel(bot, i, 'breach') > 0
    const bar = bot.inventory.slots.slice(36, 45)
    const mace = bot.inventory.items().find(breach)
    if (!mace || mace.slot >= 36) return
    const free = (pred) => bar.findIndex((i, n) => n !== bot.quickBarSlot && pred(i))
    const to = [free((i) => !i), free((i) => i && !FIGHT_ITEM.test(i.name) && !/_axe$|_spear$/.test(i.name)), free((i) => i?.name === 'golden_apple')].find((n) => n >= 0)
    if (to === undefined) return
    this.breachAfter = this.cd.tick + 40
    this.equipping = true
    bot.moveSlotItem(mace.slot, 36 + to).catch(() => {}).finally(() => { this.equipping = false })
  }

  raiseShield() {
    if (this.shieldUp || !this.hasShield() || this.bot.handBusy) return
    this.bot.activateItem(true)
    this.shieldUp = true
    this.shieldSince = this.cd.tick
    this.stats.shieldRaises++
  }

  lowerShield() {
    if (!this.shieldUp) return
    this.bot.deactivateItem()
    this.shieldUp = false
  }

  shieldReady() {
    return this.shieldUp && this.cd.tick - this.shieldSince >= SHIELD_DELAY
  }

  // Is the target's shield up long enough to block, and facing us?
  targetBlocking(t) {
    const now = this.cd.tick
    if (!usingOffhand(t)) {
      // 1.21.11 sends no "shield disabled" status, so read it from the shield
      // dropping right after our axe hit. It stays down for 100 ticks.
      if (this.useSince.has(t.id) && now - this.axeTick <= 4 && !this.shieldDisabledUntil.has(t.id)) {
        this.shieldDisabledUntil.set(t.id, now + 100)
        this.stats.shieldDisables++
        this.log('combat', 'shield disabled with the axe')
      }
      if (!shoots(t)) this.useSince.delete(t.id) // the draw of a bow is timed in trackArchers
      return false
    }
    if (!this.useSince.has(t.id)) this.useSince.set(t.id, now)
    if (now < (this.shieldDisabledUntil.get(t.id) ?? -1)) return false
    const held = t.equipment?.[1]?.name
    if (held && held !== 'shield') return false
    if (now - this.useSince.get(t.id) < SHIELD_DELAY - 1) return false
    // Shield covers the front: we must be within 90 degrees of where it looks.
    const me = this.bot.entity.position
    const fx = -Math.sin(t.yaw)
    const fz = -Math.cos(t.yaw)
    const dx = me.x - t.position.x
    const dz = me.z - t.position.z
    return fx * dx + fz * dz > 0
  }

  hotbarSlotOf(pred) {
    for (let i = 0; i < 9; i++) {
      const it = this.bot.inventory.slots[36 + i]
      if (it && pred(it.name)) return i
    }
    return -1
  }

  // Swap to an axe for one hit that disables the target's shield for 5 s.
  // Stun: axe hit on a raised shield disables it for 100 ticks. Measured on
  // 1.21.11: the axe hit resets our charge like any attack, the sword is back to
  // full damage 12 ticks later if we switch back in the same tick (13 if a tick
  // later), and a blocked hit gives the target no protection from the next one.
  // So: axe as soon as the shield works (our charge does not matter), switch
  // back in the same tick, follow up at full charge 12 ticks later.
  axeSwap(t) {
    const axe = this.hotbarSlotOf((n) => n.endsWith('_axe'))
    if (axe < 0 || this.swapping) return false
    const follow = this.chooseWeapon({ target: t, kind: 'player', stunFollowUp: true })
    const followSlot = follow && follow.slot >= 36 && follow.slot <= 44 ? follow.slot - 36 : this.bot.quickBarSlot
    const back = this.bot.heldItem?.name?.endsWith('_axe') ? followSlot : this.bot.quickBarSlot
    this.swapping = true
    this.axeTick = this.cd.tick
    this.shieldDisabledUntil.delete(t.id)
    this.lowerShield()
    this.stats.stuns++
    if (this.cfg.fastStun) {
      // One tick, in packet order: select axe, attack, select the follow-up weapon.
      setImmediate(() => {
        try {
          this.bot.setQuickBarSlot(axe)
          this.bot.attack(t, true)
          this.bot.setQuickBarSlot(followSlot)
        } catch {}
        this.cd.onAttack()
        this.stats.swings++
        this.swapping = false
      })
    } else {
      // Old timing: switch back one tick later.
      this.bot.setQuickBarSlot(axe)
      setImmediate(() => {
        try { this.bot.attack(t, true) } catch {}
        this.stats.swings++
        setTimeout(() => { this.bot.setQuickBarSlot(back); this.cd.onAttack(); this.swapping = false }, 50)
      })
    }
    return true
  }

  // Ticks between its swings: the middle one of the last few, or what its
  // weapon needs to recharge.
  swingGap(t) {
    const g = [...(this.swingGaps.get(t.id) ?? [t.heldItem?.name?.endsWith('_axe') ? 23 : 13])].sort((a, b) => a - b)
    return g[g.length >> 1]
  }

  // Is it standing on the ground? (No onGround for other entities in mineflayer.)
  grounded(t) {
    const rec = this.targetY.get(t.id)
    const y = t.position.y
    const still = rec && Math.abs(rec[0] - y) < 0.001 ? rec[1] + 1 : 0
    this.targetY.set(t.id, [y, still])
    return still >= 1 && this.solid(t.position.offset(0, -0.1, 0))
  }

  // Golden apple at a safe moment: low, and the enemy is not on top of us.
  // An apple takes 32 ticks, and whatever stands next to us hits us twice in
  // that time. We outrun nearly every mob: get clear of it first. Not for ever,
  // a corner or a fast one ends it.
  retreat() {
    const bot = this.bot
    const now = this.cd.tick
    if (bot.health > 10 || bot.handBusy || bot.entity.isInWater || !this.cfg.gapple || now < this.gappleAfter || !bot.inventory.items().some((i) => i.name.endsWith('golden_apple'))) { this.retreatSince = null; return false }
    const near = this.menace(9)
    if (!near) { this.retreatSince = null; return false }
    this.retreatSince ??= now
    if (now - this.retreatSince > 120) return false
    this.flee(near, 10)
    return true
  }

  // Too late to run from a smash: a shield in the main hand (the totem stays in the
  // other one) blocks it from the front, and without a hit Wind Burst does not throw
  // him up again. It has to be up for five ticks before it holds.
  guard(t, hd, left) {
    const { bot } = this
    const now = this.cd.tick
    if (!this.guarding) {
      if (left === null || left > 10 || hd > 5 || bot.handBusy || this.equipping || this.swapping || now < this.myShieldDisabledUntil) return false
      const slot = this.offhand()?.name === 'shield' ? -1 : this.hotbarSlotOf((n) => n === 'shield')
      if (slot < 0) return false
      this.guarding = { from: now, until: 0, at: now }
      bot.handBusy = true
      bot.setQuickBarSlot(slot)
      bot.activateItem()
      this.stats.guards = (this.stats.guards ?? 0) + 1
    }
    const g = this.guarding
    if (left !== null) g.until = now + left + 6
    if (now > g.until || now - g.from > 40 || now < this.myShieldDisabledUntil) { this.endGuard(); return false }
    g.at = now
    bot.lookAt(t.position.offset(0, 1, 0), true)
    this.drive({})
    return true
  }

  endGuard() {
    this.guarding = null
    this.bot.deactivateItem()
    this.bot.handBusy = false
    this.ensureWeapon()
  }

  // He has a mace: the shield from the bag into the hotbar, for guard().
  ensureGuard(t) {
    const { bot } = this
    if (!this.foe.of(t)?.mace || this.cd.tick < (this.guardAfter ?? 0) || bot.handBusy || bot.currentWindow || this.swapping || this.equipping || this.equippingShield) return
    if (this.offhand()?.name === 'shield' || this.hotbarSlotOf((n) => n === 'shield') >= 0) return
    const shield = bot.inventory.items().find((i) => i.name === 'shield')
    if (!shield) return
    const bar = bot.inventory.slots.slice(36, 45)
    const free = (pred) => bar.findIndex((i, n) => n !== bot.quickBarSlot && pred(i))
    const to = [free((i) => !i), free((i) => i && !FIGHT_ITEM.test(i.name) && !/_axe$|_spear$/.test(i.name)), free((i) => /bow$|potion$/.test(i?.name ?? ''))].find((n) => n >= 0)
    if (to === undefined) return
    this.guardAfter = this.cd.tick + 40
    this.equipping = true
    bot.moveSlotItem(shield.slot, 36 + to).catch(() => {}).finally(() => { this.equipping = false })
  }

  // He comes down on us with a mace: out from under him, whatever we were doing. By the
  // distance on the map alone he was near enough, and we stood there for every hit of a chain.
  // `any`: also when he is still on the way up, and there is nothing better to do.
  dodge(t, hd, any = false) {
    if (t.type !== 'player' || hd > 24) return false
    const left = this.foe.comesDown(t)
    // The hand has to be free for the pearl: no meal and no shield is worth more.
    const spot = this.pearls.from(t, this.foe.arrives(t))
    if (spot) {
      if (this.guarding) this.endGuard()
      if (this.bow.drawn) this.bow.stop()
      if (this.eatingGapple && this.bot.usingHeldItem) this.bow.letGo() // free in the next tick
      else if (!this.bot.handBusy) return this.pearls.throwAt(spot, 'from under him')
    }
    if (this.tricks.escape(t, hd, left)) return true
    if (this.guard(t, hd, left)) return true
    if (left === null || left > 45 && !any) return false
    if (this.bow.drawn) this.bow.stop()
    else if (this.eatingGapple) this.bow.letGo()
    this.stats.dodges = (this.stats.dodges ?? 0) + 1
    this.flee(t, 10)
    return true
  }

  // The same from a player, who hits us right through an apple when we stand
  // there. With a pearl if there is one, else on foot; he is as fast as we are,
  // so not for ever. An apple that still works needs the time as well.
  breakAway(t, hd) {
    const { bot } = this
    const now = this.cd.tick
    const his = this.healthOf(t)
    const finish = his <= 4 && his < bot.health && hd < 4 || bot.health > 6 && hd < 6 && this.foe.weak(t)
    // With a pearl it is over in a moment, so go in time: two hits can take 10.
    const pearl = bot.inventory.items().some((i) => i.name === 'ender_pearl')
    // In a web we cannot dodge and he crits: sooner still.
    const low = bot.health <= (this.awaySince === null ? 8 : 10) + (pearl ? 2 : 0) + (pearl && this.webs.stuck() ? 4 : 0)
    if (!low || finish || !this.cfg.gapple || now < this.awayAfter) { this.awaySince = null; return false }
    // Nothing to heal with and no pearl: he runs as fast as we do and hits us in the
    // back. Hitting back wins more of these.
    const apple = bot.inventory.items().some((i) => i.name.endsWith('golden_apple'))
    if (!apple && !pearl) { this.awaySince = null; return false }
    if (this.eatingGapple) {
      // He is back before the meal is half done: drop it and go, he hits us through it.
      if (hd < 4 && bot.usingHeldItem && now - this.mealFrom < 20 && this.pearls.ready(false)) this.bow.letGo()
      return false
    }
    this.awaySince ??= now
    // With no apple left it takes longer: the health has to come back by itself.
    if (hd >= (!apple ? 24 : now < this.gappleAfter ? 14 : 8)) return false
    if (now - this.awaySince > (apple ? 100 : 300)) { this.awaySince = null; this.awayAfter = now + 60; return false }
    // He has just come by pearl and cannot throw the next one for a second: in a web
    // he is held for that long, and that is the time a meal takes.
    if (this.webs.trap(t, hd)) return true
    if (hd < 7 && this.pearls.away(t)) return true
    this.flee(t, 10)
    return true
  }

  maybeGapple(t, hd) {
    if (!this.cfg.gapple || this.eatingGapple || this.bot.handBusy) return false
    if (this.bot.reflex?.wall?.busy) return false // it takes the hand back in a moment
    // In a fall the hand belongs to the bucket or the block that breaks it. The two
    // took it from each other every tick, so there was no apple and no landing.
    const me = this.bot.entity
    if (!me.onGround && !me.isInWater && me.velocity.y < -0.5) return false
    if (this.bot.health > 10) return false
    if (t && hd < 3.5 && this.bot.health > 6) return false
    // breakAway gets us clear of a player first, unless it has just given up.
    if (t?.type === 'player' && hd < 6 && this.cd.tick >= this.awayAfter && this.bot.inventory.items().some((i) => i.name === 'ender_pearl')) return false
    // He hits us two or three times through a meal, and an apple does not make up
    // for that. A totem in the hand does more: fight on.
    if (t?.type === 'player' && hd < 4 && this.offhand()?.name === 'totem_of_undying') return false
    // Absorption and regeneration do not show in the health yet. Eating on
    // would empty the bag without one hit back.
    if (this.cd.tick < this.gappleAfter && (this.bot.health > 4 || t && hd < 3.5)) return false
    const g = this.bot.inventory.items().find((i) => i.name === 'enchanted_golden_apple') ?? this.bot.inventory.items().find((i) => i.name === 'golden_apple')
    if (!g) return false
    this.eatingGapple = true
    this.mealFrom = this.cd.tick
    this.bot.handBusy = true
    this.lowerShield()
    this.log('combat', `eating ${g.name} at hp ${this.bot.health.toFixed(1)}`)
    ;(async () => {
      try {
        await this.bot.equip(g, 'hand')
        const from = this.cd.tick
        await this.bot.consume()
        // It also ends early, when a creeper makes us let go. A meal takes 32 ticks.
        if (this.cd.tick - from >= 28) {
          this.stats.gapples++
          this.gappleAfter = this.cd.tick + (g.name === 'golden_apple' ? 100 : 400)
        }
      } catch (err) {
        this.log('combat', `gapple failed: ${err.message}`)
      } finally {
        this.bot.handBusy = false
        this.eatingGapple = false
        this.ensureWeapon()
      }
    })()
    return true
  }

  // --- movement ------------------------------------------------------------

  solid(p) {
    const b = this.bot.blockAt(p.floored())
    return !!b && b.boundingBox === 'block'
  }

  wet(p) {
    return /^(water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/.test(this.bot.blockAt(p.floored())?.name ?? '')
  }

  // Lava at the feet of p, or what a drop from there ends in?
  hot(p) {
    for (let k = 0; k <= 4; k++) {
      const b = this.bot.blockAt(p.offset(0, -k, 0).floored())
      if (b?.name === 'lava' || b?.name === 'fire' || b?.name === 'magma_block') return true
      if (b?.boundingBox === 'block') return false
    }
    return false
  }

  // Would one step in direction (dx, dz) hit a wall, walk off a ledge or into lava?
  // Deep water carries us too, but we only go in with `swim`: a fight is worse there.
  blocked(dx, dz, swim = this.bot.entity.isInWater) {
    const p = this.bot.entity.position
    for (const s of [0.7, 1.3]) {
      const q = p.offset(dx * s, 0, dz * s)
      if (this.solid(q) || this.solid(q.offset(0, 1, 0)) || this.hot(q)) return true
      if (swim && this.wet(q)) continue
      if (![-1, -2, -3].some((k) => this.solid(q.offset(0, k, 0)) || swim && this.wet(q.offset(0, k, 0)))) return true
    }
    return false
  }

  // Ground to stand on at p, or not more than three blocks below it.
  footing(p) { return [-1, -2, -3].some((k) => this.solid(p.offset(0, k, 0)) || this.wet(p.offset(0, k, 0))) }

  // Does this move end on ground? A sprint jump and a knock back carry us much
  // further than the next step. Works out our flight (vanilla speeds) with the
  // keys down for this tick only, or all the way with `hold`.
  lands(dx, dz, { sprint = false, jump = false, hold = false } = {}) {
    const me = this.bot.entity
    let { x, y, z } = me.position
    let { x: vx, y: vy, z: vz } = me.velocity
    let ground = me.onGround
    const low = y - (ground ? 3.5 : 4.8) // in the air we are up to 1.3 above where we took off
    const under = () => [[0, 0], [0.28, 0.28], [0.28, -0.28], [-0.28, 0.28], [-0.28, -0.28]].some(([a, b]) => this.solid(new Vec3(x + a, y - 0.05, z + b)))
    // In the air the side of a block stops us: that is no landing.
    const side = (nx, nz) => [0.05, 1.5].some((h) => (nx !== x ? [0.28, -0.28].some((b) => this.solid(new Vec3(nx + Math.sign(nx - x) * 0.3, y + h, z + b))) : [0.28, -0.28].some((a) => this.solid(new Vec3(x + a, y + h, nz + Math.sign(nz - z) * 0.3)))))
    for (let i = 0; i < 40; i++) {
      const push = i && !hold ? 0 : (ground ? 0.1 : 0.02) * (sprint ? 1.3 : 1)
      const drag = ground ? 0.546 : 0.91
      if (!i && jump && ground) {
        vy = 0.42
        if (sprint) { vx += dx * 0.2; vz += dz * 0.2 }
        ground = false
      }
      vx += dx * push
      vz += dz * push
      // The game moves us down first and sideways after that.
      const flew = !ground
      if (flew) {
        y += vy
        if (vy < 0 && under()) { ground = true; y = Math.floor(y - 0.05) + 1 }
      }
      if (vx && side(x + vx, z)) vx = 0 // on the ground too: a wall in front of a drop holds us
      x += vx
      if (vz && side(x, z + vz)) vz = 0
      z += vz
      vx *= drag
      vz *= drag
      vy = ground ? -0.08 : (vy - 0.08) * 0.98
      if (ground) ground = under()
      if (ground && Math.hypot(vx, vz) < 0.03 || this.wet(new Vec3(x, y, z))) return true
      if (y < low) return false
    }
    return true
  }

  // The keys that keep us on the ground, as near to the wanted ones as we can.
  // When we fly over an edge already, the ones that bring us back.
  keepFooting(keys) {
    const { yaw } = this.bot.entity
    const f = [-Math.sin(yaw), -Math.cos(yaw)]
    const dir = (k) => {
      const a = (k.forward ? 1 : 0) - (k.back ? 1 : 0)
      const b = (k.left ? 1 : 0) - (k.right ? 1 : 0)
      const n = Math.hypot(a, b) || 1
      return [(f[0] * a + f[1] * b) / n, (f[1] * a - f[0] * b) / n]
    }
    const want = dir(keys)
    if (this.lands(...want, keys)) return keys
    const all = [{}, ...KEYS.map((k) => Object.fromEntries(k.map((c) => [c, true])))].map((k) => ({ k, d: dir(k) }))
      .sort((a, b) => b.d[0] * want[0] + b.d[1] * want[1] - a.d[0] * want[0] - a.d[1] * want[1])
    const way = all.find(({ d }) => this.lands(...d)) ?? all.find(({ d }) => this.lands(...d, { hold: true }))
      ?? all.filter(({ k }) => k.forward).map(({ k, d }) => ({ k: { ...k, sprint: true }, d })).find(({ d }) => this.lands(...d, { hold: true, sprint: true }))
    if (!way) return keys
    // With the shield up or the bow drawn we would hardly move.
    this.lowerShield()
    this.bow.stop()
    return way.k
  }

  // Is what blocks this direction only a step of one block that we can jump up?
  canStep(dx, dz) {
    const p = this.bot.entity.position
    if (this.solid(p.offset(0, 2, 0))) return false
    let step = false
    for (const s of [0.7, 1.3]) {
      const q = p.offset(dx * s, 0, dz * s)
      if (this.solid(q)) {
        const top = Math.max(0, ...this.bot.blockAt(q.floored()).shapes.map((b) => b[4]))
        if (top > 1 || this.solid(q.offset(0, 2, 0))) return false // fence, or no room on top
        step = true
      }
      if (this.solid(q.offset(0, 1, 0))) return false
    }
    return step
  }

  // Set controls relative to where we look. move = {forward, back, left, right, sprint, jump}
  drive(move) {
    this.owned = true
    const bot = this.bot
    let { forward = false, back = false, left = false, right = false, sprint = false, jump = false } = move
    // Look direction (yaw 0 = -z). left = (f.z, -f.x)
    const yaw = bot.entity.yaw
    const fx = -Math.sin(yaw)
    const fz = -Math.cos(yaw)
    // An ordered target is worth a swim.
    if (forward && this.blocked(fx, fz, this.explicit || bot.entity.isInWater)) {
      if (this.canStep(fx, fz)) jump ||= bot.entity.onGround
      else forward = false
    }
    if (back && this.blocked(-fx, -fz)) { back = false; if (!left && !right) { left = this.strafeDir < 0; right = !left } }
    if (left && this.blocked(fz, -fx)) { left = false; right = !this.blocked(-fz, fx); this.strafeDir = 1 }
    if (right && this.blocked(-fz, fx)) { right = false; left = !this.blocked(fz, -fx); this.strafeDir = -1 }
    if (forward && back) back = false
    // Out of our own tunnel we let melee mobs come to us, one at a time.
    if ((this.cfg.holdGround || bot.reflex?.wall?.busy) && this.target && !shoots(this.target)) forward = left = right = false
    // Raised shield: vanilla moves at 20% and cannot sprint. Pulse movement 1 tick in 5.
    // The same with a drawn bow or a meal, but not while a task has the hand.
    if (this.shieldUp || this.eatingGapple || this.bow.drawn || bot.handBusy && bot.usingHeldItem) {
      sprint = false
      if (this.cd.tick % 5 !== 0) { forward = back = left = right = false }
    }
    // Too deep to stand: stay at the surface, that also gets us up the shore.
    const p = bot.entity.position
    if (bot.entity.isInWater && (this.wet(p.offset(0, 1, 0)) || this.wet(p.offset(0, -1, 0)))) jump = true
    // Sprint only while moving forward (legit), and drop it for the W-tap tick.
    if (!forward || this.cd.tick <= this.wtapUntil) sprint = false
    if (!bot.entity.isInWater) ({ forward = false, back = false, left = false, right = false, sprint = false, jump = false } = this.keepFooting({ forward, back, left, right, sprint, jump }))
    bot.setControlState('forward', forward)
    bot.setControlState('back', back)
    bot.setControlState('left', left)
    bot.setControlState('right', right)
    bot.setControlState('sprint', sprint)
    bot.setControlState('jump', jump)
  }

  strafe(minTicks = 8, spread = 16) {
    const now = this.cd.tick
    if (now >= this.strafeUntil) {
      this.strafeDir = this.rng() < 0.5 ? -1 : 1
      this.strafeUntil = now + minTicks + Math.floor(this.rng() * spread)
    }
    return { left: this.strafeDir < 0, right: this.strafeDir > 0 }
  }

  // Other mobs than the target must not get a free hit: blend a push away from
  // any that are close to their reach into the chosen move (world space), then
  // map it back to the nearest of the 8 key combinations.
  avoidOthers(move, t) {
    const me = this.bot.entity.position
    let rx = 0
    let rz = 0
    for (const e of Object.values(this.bot.entities)) {
      const fangs = e.name === 'evoker_fangs' // they bite half a second after they come up
      if (e === t || e === this.bot.entity || !fangs && (!this.alive(e) || !isHostile(e) || shoots(e))) continue
      if (Math.abs(e.position.y - me.y) > 3) continue
      const dx = me.x - e.position.x
      const dz = me.z - e.position.z
      const d = Math.hypot(dx, dz) || 0.01
      // Box reach is per axis, so on a diagonal it reaches 1.41x further.
      const danger = fangs ? 1.4 : (e.name === 'creeper' ? 3.2 : this.mobReach(e) * 1.41) + 1.3
      if (d > danger) continue
      const w = 1 + 2 * (1 - d / danger)
      rx += (dx / d) * w
      rz += (dz / d) * w
    }
    if (!rx && !rz) return move
    const yaw = this.bot.entity.yaw
    const fx = -Math.sin(yaw)
    const fz = -Math.cos(yaw)
    const lx = fz
    const lz = -fx
    const a = (move.forward ? 1 : 0) - (move.back ? 1 : 0)
    const b = (move.left ? 1 : 0) - (move.right ? 1 : 0)
    const vx = fx * a + lx * b + rx
    const vz = fz * a + lz * b + rz
    if (Math.hypot(vx, vz) < 0.2) return { ...move, forward: false, back: false, left: false, right: false, sprint: false }
    const along = vx * fx + vz * fz
    const side = vx * lx + vz * lz
    const ang = Math.atan2(side, along) // 0 = forward, +pi/2 = left
    const sector = ((Math.round(ang / (Math.PI / 4)) % 8) + 8) % 8
    const keys = new Set(KEYS[sector])
    return { ...move, forward: keys.has('forward'), back: keys.has('back'), left: keys.has('left'), right: keys.has('right'), sprint: move.sprint && keys.has('forward') }
  }

  // The same world-space move, expressed in keys for a new look direction.
  remap(move, fromYaw, toYaw) {
    const a = (move.forward ? 1 : 0) - (move.back ? 1 : 0)
    const b = (move.left ? 1 : 0) - (move.right ? 1 : 0)
    if (!a && !b) return move
    const f0 = [-Math.sin(fromYaw), -Math.cos(fromYaw)]
    const vx = f0[0] * a + f0[1] * b
    const vz = f0[1] * a - f0[0] * b
    const f1 = [-Math.sin(toYaw), -Math.cos(toYaw)]
    const along = vx * f1[0] + vz * f1[1]
    const side = vx * f1[1] - vz * f1[0]
    const sector = ((Math.round(Math.atan2(side, along) / (Math.PI / 4)) % 8) + 8) % 8
    const keys = new Set(KEYS[sector])
    return { ...move, forward: keys.has('forward'), back: keys.has('back'), left: keys.has('left'), right: keys.has('right'), sprint: false }
  }

  // Water at our feet's level or in the hole below.
  pool(p) {
    for (let d = 0; d <= 3; d++) {
      const b = this.bot.blockAt(p.offset(0, -d, 0))
      if (b?.name === 'water') return true
      if (b?.boundingBox === 'block') return false
    }
    return false
  }

  // Run from a fusing creeper: pick the open direction that gains the most
  // distance from it without running into another mob, then sprint-jump.
  // `look`: also look this many blocks ahead for walls, to not end in a corner.
  flee(c, look = 0, past = false) {
    const me = this.bot.entity.position
    const dirYaw = this.wayOut(c, look, past) ?? Math.atan2(me.x - c.position.x, me.z - c.position.z)
    const to = me.offset(Math.sin(dirYaw) * 4, 1.62, Math.cos(dirYaw) * 4)
    this.lowerShield()
    this.bot.lookAt(to, true)
    this.drive({ forward: true, sprint: true, jump: this.bot.entity.onGround })
  }

  // The best direction away from it, or null in a corner. `past`: also by its
  // side, for the moment after its swing.
  wayOut(c, look = 0, past = false) {
    const me = this.bot.entity.position
    const away = Math.atan2(me.x - c.position.x, me.z - c.position.z)
    const others = Object.values(this.bot.entities).filter((e) => e !== c && e.isValid && e !== this.bot.entity && (isHostile(e) || this.attackedBy(e)) && e.position.distanceTo(me) < 10)
    let dirYaw = null
    let bestScore = -Infinity
    for (let i = 0; i < 16; i++) {
      const off = (i % 2 ? 1 : -1) * Math.ceil(i / 2) * (Math.PI / 8)
      if (Math.abs(off) > Math.PI * (past ? 0.8 : 0.6)) continue
      const a = away + off
      const dx = Math.sin(a)
      const dz = Math.cos(a)
      if (this.blocked(dx, dz)) continue
      const ahead = me.offset(dx * 3, 0, dz * 3)
      let score = Math.cos(off) * 2
      for (const e of others) score -= Math.max(0, 3.5 - e.position.distanceTo(ahead))
      for (let s = 2; s <= 6; s++) if (!this.footing(me.offset(dx * s, 0, dz * s)) && !this.solid(me.offset(dx * s, 0, dz * s))) { score -= (6 - s) * 0.4; break }
      if ([1.5, 3, 4.5].some((s) => this.pool(me.offset(dx * s, 0, dz * s)))) score -= 2 // slow in there, and no way out of most holes
      if (look) {
        // How far it is to a wall, and whether there is a way on from there: a
        // corner has none, and he has us.
        let s = 1
        while (s < look && !this.solid(me.offset(dx * (s + 1), 1, dz * (s + 1)))) s++
        score -= (look - s) * 0.3
        const end = me.offset(dx * Math.min(s, 6), 0, dz * Math.min(s, 6))
        let open = 0
        for (let k = 0; k < 8; k++) {
          const b = k * Math.PI / 4
          if ([1.5, 3, 4.5].every((n) => !this.solid(end.offset(Math.sin(b) * n, 1, Math.cos(b) * n)))) open++
        }
        score -= (8 - open) * 0.4
      }
      if (score > bestScore) { bestScore = score; dirYaw = a }
    }
    return dirYaw
  }

  // No way to get clear of a creeper's blast in the ~25 ticks its fuse leaves:
  // every open direction ends at a wall or an edge within a few blocks.
  cornered(c) {
    const me = this.bot.entity.position
    if (c.position.distanceTo(me) > 5) return false
    const creepers = Object.values(this.bot.entities).filter((e) => e.name === 'creeper' && e.isValid && e.position.distanceTo(me) < 8)
    for (let i = 0; i < 16; i++) {
      const dx = Math.sin(i * Math.PI / 8)
      const dz = Math.cos(i * Math.PI / 8)
      let s = 0
      while (s < 5 && this.footing(me.offset(dx * (s + 0.6), 0, dz * (s + 0.6))) && !this.solid(me.offset(dx * (s + 0.6), 0, dz * (s + 0.6))) && !this.solid(me.offset(dx * (s + 0.6), 1, dz * (s + 0.6)))) s += 0.5
      // A way that leads close by one of them is none: it stands in it, or its
      // friend does, and we end up pressed against a lit fuse.
      const at = me.offset(dx * s, 0, dz * s)
      let past = false
      for (let t = 0.5; t <= s && !past; t += 0.5) past = creepers.some((e) => { const d = hdist(me.offset(dx * t, 0, dz * t), e.position); return d < 1.5 && d < hdist(me, e.position) })
      if (!past && hdist(at, c.position) > 5) return false
    }
    return true
  }

  // Put a block between us: a creeper that cannot see us stops its fuse, and
  // what still explodes hits the block. One block at head height is enough.
  // False when there is no way to do it.
  wallOff(c) {
    const bot = this.bot
    if (this.walling) return true
    if (bot.handBusy) return false
    const item = bot.inventory.items().find((i) => WALL.has(i.name))
    if (!item) return false
    const me = bot.entity.position
    const eye = me.offset(0, 1.62, 0)
    const to = c.position.offset(0, (c.height ?? 1.7) * 0.85, 0).minus(eye)
    const len = to.norm()
    const taken = (p) => [bot.entity, ...Object.values(bot.entities)].some((e) => e.type !== 'object' && e.type !== 'orb' &&
      Math.abs(e.position.x - p.x - 0.5) < 0.5 + (e.width ?? 0.6) / 2 && Math.abs(e.position.z - p.z - 0.5) < 0.5 + (e.width ?? 0.6) / 2 &&
      p.y < e.position.y + (e.height ?? 1.8) && p.y + 1 > e.position.y)
    const NEXT = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]
    const held = (p) => NEXT.some(([x, y, z]) => bot.blockAt(p.offset(x, y, z))?.boundingBox === 'block')
    let spot = null
    let base = null
    for (let s = 0.4; s < len; s += 0.2) {
      const p = eye.plus(to.scaled(s / len)).floored()
      const b = bot.blockAt(p)
      if (b?.boundingBox === 'block') return true // it cannot see us any more
      if (!b || taken(p)) continue
      // Nothing to put it against in an open cave: first the block below it.
      const q = p.offset(0, -1, 0)
      if (held(p)) spot ??= p
      else if (bot.blockAt(q)?.boundingBox === 'empty' && !taken(q) && held(q)) base ??= q
    }
    spot ??= base
    if (!spot) return false
    for (const [x, y, z] of NEXT) {
      const against = bot.blockAt(spot.offset(x, y, z))
      if (against?.boundingBox !== 'block') continue
      this.walling = true
      this.lowerShield()
      this.stats.walls = (this.stats.walls ?? 0) + 1
      this.log('combat', `cornered by a creeper: ${item.name} between us`)
      bot.equip(item, 'hand').then(() => bot._genericPlace(against, new Vec3(-x, -y, -z), { swingArm: 'right', forceLook: true }))
        .catch((err) => this.log('combat', `wall: ${err.message}`)).finally(() => { setTimeout(() => { this.walling = false }, 150) })
      return true
    }
    return false
  }

  // --- the tick ------------------------------------------------------------

  // Server-side crit needs fallDistance > 0 and onGround false, both taken from
  // the movement packets already sent. Track them instead of our unsent velocity.
  trackSent() {
    const me = this.bot.entity
    const s = this.sent
    if (s.y !== null && s.prevY !== null) {
      if (s.onGround) s.falling = false
      else if (s.y < s.prevY - 1e-4) s.falling = true
    }
    // After this tick's packet the server will have these:
    return () => { s.prevY = s.y; s.y = me.position.y; s.onGround = me.onGround }
  }

  tick() {
    const bot = this.bot
    if (!this.enabled || !bot.entity || bot.health <= 0) return
    const commit = this.trackSent()
    try { this.step() } finally { commit() }
    if (process.env.TRACE && (this.target || this.fleeing || !bot.entity.onGround)) { const m = bot.entity, p = m.position, t = this.target; const f = (n) => n.toFixed(2); this.log('trace', `${this.cd.tick} p ${f(p.x)} ${f(p.y)} ${f(p.z)} v ${f(m.velocity.x)} ${f(m.velocity.y)} ${f(m.velocity.z)} yaw ${f(m.yaw)} ${m.onGround ? 'G' : 'a'} keys ${Object.entries(bot.controlState).filter(([, v]) => v).map(([k]) => k.slice(0, 2)).join('')} hp ${f(bot.health)} hz ${bot.hazard ?? '-'} hand ${bot.handBusy ? 1 : 0} ${bot.heldItem?.name} S${this.shieldUp ? this.cd.tick - this.shieldSince : '-'} ${this.fleeing ? 'FLEE' : ''}${this.kiting ? 'KITE' : ''} t ${t ? `${t.name}${t.id} ${f(t.position.x)} ${f(t.position.y)} ${f(t.position.z)} hd ${f(hdist(t.position, p))} use ${usingItem(t) ? 1 : 0}` : '-'} near ${Object.values(bot.entities).filter((e) => e !== m && e.position.distanceTo(p) < 20 && e.type !== 'orb' && e.name !== 'item').map((e) => `${e.name}${e.id}@${f(hdist(e.position, p))}${this.fusing(e) ? '!' : ''}${usingItem(e) ? 'u' : ''}`).join(',')}`) } // TMP
  }

  step() {
    const bot = this.bot
    const now = this.cd.tick
    if (this.guarding && now - this.guarding.at > 1) this.endGuard() // something else came first

    // A fusing creeper beats everything else, eating included: run first.
    // Let go of a drawn bow or a meal, both make us walk. Only a water clutch in
    // the air keeps the hand and the camera.
    this.trackFuses()
    const boom = this.creeperEmergency()
    // Shut out by a block already, and a zombie is in here with us: that one now. One in
    // iron stood behind its block for twelve seconds and let the zombie hit it to death.
    const shutOut = boom && !this.canSee(boom) && this.biter()
    if (boom && !shutOut && (!bot.handBusy || bot.entity.onGround)) {
      if (!this.fleeing) { this.fleeing = true; this.stats.fled++; this.log('combat', 'creeper fusing: running') }
      if (this.bow.drawn) this.bow.stop()
      else if ((this.eatingGapple || bot.reflex?.survival?.eating) && bot.usingHeldItem) this.bow.letGo()
      if (this.boomId !== boom.id) { this.boomId = boom.id; this.boomFrom = hdist(boom.position, bot.entity.position) }
      this.ensureShield()
      // The fuse burns for 30 ticks, and a shield needs five before it holds. Half
      // way through we know whether running works: a wall, a doorway or a zombie
      // in the way and we are still there when it goes off.
      const gap = hdist(boom.position, bot.entity.position)
      const late = this.fuses.get(boom.id) >= 14 && gap + Math.max(0, gap - this.boomFrom) * 0.8 < 5.5
      const trapped = this.cornered(boom) || late && !this.hasShield()
      const stuck = trapped && !this.wallOff(boom)
      if ((late || stuck) && this.hasShield() && !bot.handBusy) {
        // Nowhere to run and no block: a shield that faces the blast takes it.
        bot.lookAt(boom.position.offset(0, (boom.height ?? 1.7) * 0.5, 0), true)
        this.drive({})
        this.raiseShield()
        return
      }
      if (stuck && !bot.handBusy && !this.walling && hitboxDistance(bot, boom) < REACH) {
        // It stands in the only place for a block: knock it back, then there is room.
        // The block is in the hand before the hit, and we back off: going after it
        // takes the room away again.
        bot.lookAt(boom.position.offset(0, (boom.height ?? 1.7) * 0.6, 0), true)
        this.drive({ back: true })
        const item = bot.inventory.items().find((i) => WALL.has(i.name))
        if (item && bot.heldItem?.type !== item.type) { bot.equip(item, 'hand').catch(() => {}); return }
        if (this.cd.charge() >= 0.5) { bot.attack(boom, true); this.cd.onAttack(); this.lastAttackTick = now; this.stats.swings++ }
        return
      }
      // The block is between us and there is nowhere to run: stay behind it.
      if (trapped) this.drive({})
      else this.flee(boom)
      return
    }
    this.fleeing = false
    this.boomId = null

    const beast = this.beast()
    if (beast && (!bot.handBusy || this.eatingGapple || this.bow.drawn)) {
      if (!this.running) { this.running = true; this.stats.fled++; this.log('combat', 'warden: running') }
      if (this.bow.drawn) this.bow.stop()
      else if (this.eatingGapple && bot.usingHeldItem) this.bow.letGo()
      if (this.target) this.dropTarget()
      if (!bot.handBusy && beast.position.distanceTo(bot.entity.position) < 18 && this.pearls.away(beast)) return
      this.flee(beast, 10)
      return
    }
    if (!beast) this.running = false

    // In our own tunnel or shaft there is nowhere to run, and no room to knock it
    // back: shut a creeper out before its fuse burns. Six blocks each, then fight.
    if (!this.explicit && !this.group && !bot.handBusy && bot.entity.onGround) {
      const c = Object.values(bot.entities).find((e) => e.name === 'creeper' && e.isValid && e.position.distanceTo(bot.entity.position) < 5 && (this.shutOut.get(e.id) ?? 0) < 6)
      if (c && this.canSee(c) && this.cornered(c) && !this.walling && this.wallOff(c)) {
        if (this.walling) this.shutOut.set(c.id, (this.shutOut.get(c.id) ?? 0) + 1) // a block went down
        if (this.walling || !this.biter()) {
          this.drive({})
          return
        }
      }
    }

    if (this.tricks.busy) return // it has the hand and the keys

    // Survival owns the hand (clutch, eating): stay out of its way, and let go
    // of the keys so we do not keep walking blind through the whole meal.
    if (bot.handBusy && !this.eatingGapple && !this.bow.drawn && !this.guarding) {
      this.lowerShield() // with a real release, or the server starts no meal
      this.releaseControls()
      return
    }

    if (this.target && (!this.target.isValid || this.target.health === 0)) this.dropTarget()
    if (this.target && !this.explicit && bot.reflex?.wall?.on && !this.canSee(this.target)) this.dropTarget()
    if (this.target?.type === 'player' && !this.explicit && !this.attackedBy(this.target)) this.dropTarget() // he stopped

    // Target choice. Ordered targets stick; picked ones are re-checked every 5 ticks.
    // With one of a group dead the next is picked at once, or a meal starts here.
    if (!this.explicit && (now % 5 === 0 || this.group && !this.target)) {
      let pick = null
      if (this.group) {
        if (this.target && this.outOfReach(this.target)) {
          this.log('combat', `cannot get at ${this.target.name}, leaving it`)
          this.dropTarget()
        }
        pick = this.pickTarget(this.group.radius)?.e ?? null
        if (!pick && !this.target) { this.group = null; this.log('combat', 'area clear'); this.releaseControls() }
      } else if (this.autoDefend) {
        pick = this.defenseTarget()
      }
      if (pick && pick !== this.target && this.worthSwitch(pick)) this.engage(pick, { explicit: false })
    }

    const bully = !this.target && !bot.actions?.task && !bot.handBusy && this.bully()
    if (bully) { this.flee(bully, 10); return }

    const t = this.target
    if (!t) { this.bow.stop(); if (this.owned) this.releaseControls(); if (!this.guardIdle()) this.lowerShield(); return }

    const me = bot.entity
    const hd = hdist(t.position, me.position)
    const dist = hitboxDistance(bot, t)
    if (hd > (t.type === 'player' && this.explicit ? 90 : 32) || (!this.explicit && hd > (this.group?.radius ?? 20) + 4)) { this.log('combat', 'target out of range, dropping'); this.dropTarget(); return }

    this.foe.tick(t)
    this.ensureGuard(t)
    if (this.dodge(t, hd)) return
    if (this.bow.heal()) return
    if (t.type === 'player' ? this.breakAway(t, hd) : this.retreat()) return
    if (!this.bow.drawn && this.maybeGapple(t, hd)) return
    if (this.eatingGapple) {
      bot.lookAt(t.position.offset(0, (t.height ?? 1.8) * 0.7, 0), true)
      this.drive(this.avoidOthers({ back: true, ...this.strafe() }, t))
      return
    }

    // Out of a web before anything else, above all before the bow comes out.
    const webbed = t.type === 'player' && hd < 12 && this.webs.stuck()
    if (webbed) { this.bow.stop(); if (this.webs.wash()) return }
    if (t.type === 'player' && !this.bow.drawn) this.webs.trap(t, hd) // before a smash: he cannot step aside
    if (!this.bow.drawn && this.tricks.tick(t, hd)) return
    // Up to him at once, before he has eaten or healed. Two pearls are for getting away.
    if (t.type === 'player' && !this.bow.drawn && hd > (this.foe.weak(t) ? 5 : 6.5) && bot.health > 10 && this.pearls.count() > 2 && this.pearls.to(t)) return
    if (!webbed && this.bow.tick(t, hd)) return
    if (this.dodge(t, hd, true)) return
    // A path leads us to it: the pathfinder has the keys and the hand, and a jump
    // it has begun is its own to the end.
    if (this.walk && (dist > REACH + 1 || !bot.entity.onGround && !bot.entity.isInWater)) { this.lowerShield(); this.releaseControls(); return }
    this.ensureWeapon()
    this.ensureShield()
    this.ensureAxe(t)
    this.ensureBreach(t)

    // Aim at the chest, led one tick by its velocity.
    const v = t.velocity ?? new Vec3(0, 0, 0)
    bot.lookAt(t.position.offset(v.x, (t.height ?? 1.8) * 0.7 + v.y, v.z), true)

    const kind = t.type === 'player' ? 'player' : t.name === 'creeper' ? 'creeper' : shoots(t) ? 'ranged' : 'melee'
    const ttr = this.cd.ticksToReady()
    const ready = this.cd.ready()
    const immuneLeft = IMMUNITY - (now - (this.lastHurt.get(t.id) ?? -100))
    const inWater = me.isInWater || t.isInWater
    const canCrit = this.cfg.crits && !inWater && !me.isInLava && !this.bot.entity.isInWeb
    const falling = this.sent.falling
    const inReach = dist <= REACH - 0.05
    const cutting = this.webs.cut(ready && inReach && immuneLeft <= 0, inReach)
    const blocking = kind === 'player' && this.targetBlocking(t)
    // Combo lock: our last hit landed and knocked it off its feet. Chase it in a
    // straight line and chain sprint-knockback hits (charge >= 0.92 is enough for
    // sprint knockback, so we swing at tick 11 instead of 12) before it lands.
    const tGround = kind === 'player' ? this.grounded(t) : true
    const landed = (this.lastHurt.get(t.id) ?? -100) >= this.lastAttackTick && now - this.lastAttackTick <= 16
    const chase = this.cfg.combo && kind === 'player' && landed && !tGround && !blocking

    // An axe knocked our shield out for 5 s. Until it is back, take only the free
    // hits while the axe recharges, and keep out of its reach the rest of the
    // time. When it is nearly dead we finish it instead.
    const shieldBack = this.myShieldDisabledUntil - now
    const axeDue = this.swingGap(t) - (now - (this.lastSwing.get(t.id) ?? -100)) // ticks to its next swing
    const freeHit = ttr <= 1 && !blocking && axeDue > 7 && dist < REACH + 0.5
    // His axe has just come down: long enough to get out of a corner past him.
    const slip = axeDue > 12 && hd < 4.5
    this.kiting = this.cfg.kite && kind === 'player' && this.offhand()?.name === 'shield' && shieldBack > 0 && this.healthOf(t) > 5 && !freeHit &&
      (hd > 4.5 || this.wayOut(t, 10, slip) !== null) // in a corner we fight: standing there he hits us for nothing
    if (this.debug && kind === 'player') this.log('dbg', `t${now} hd ${hd.toFixed(2)} d ${dist.toFixed(2)} due ${axeDue} back ${shieldBack} ttr ${ttr} imm ${immuneLeft} ${this.kiting ? 'KITE' : ''} ${this.shieldUp ? 'S' + (now - this.shieldSince) : ''} gnd ${me.onGround ? 1 : 0} yv ${me.velocity.y.toFixed(2)} tg ${tGround ? 1 : 0}`)
    if (this.kiting) {
      this.closeSince = null
      if (hd > 9) { this.releaseControls(); return }
      this.flee(t, 10, slip)
      return
    }

    // Someone who attacks us and is far stronger: we win nothing by hitting back,
    // every swing opens the shield. Keep behind it, or run when it is gone or
    // when his axe would knock it away.
    // Unless he stands there and does nothing: then every hit is free.
    if (kind === 'player' && (!this.explicit || this.fightBack) && this.outmatched(t, this.fightBack ? 20 : undefined) && (bot.health <= 8 || now - Math.max(this.lastSwing.get(t.id) ?? -100, this.hitsBy.get(t.id)?.hit ?? -100) < 30)) {
      if (!this.hasShield() || /_axe$/.test(t.equipment?.[0]?.name ?? '')) { this.flee(t, 10); return }
      if (hd < 6) this.hitsBy.get(t.id).at = now // he only waits for the shield to drop
      this.raiseShield()
      this.drive({ back: true })
      return
    }

    // ---- shield ----
    let wantShield = false
    let counter = false
    let faceArcher = null
    const archer = this.trackArchers()
    if (this.hasShield()) {
      if (archer === t) wantShield = true
      else if (archer && kind !== 'player' && !(ready && inReach) && !(kind === 'creeper' && hd < 4.5)) {
        // Another mob is about to shoot and we cannot swing now anyway: turn the
        // shield to it (a shield only covers the front), keep moving as planned.
        wantShield = true
        faceArcher = archer
      } else if (kind !== 'player' && !(ready && inReach) && !(kind === 'creeper' && hd < 4.5)) {
        // The same for a spear: most of their hits came while we fought the one beside him.
        const lance = this.lancer(t)
        if (lance) { wantShield = true; if (lance !== t) faceArcher = lance }
      }
      // Not against a mace: we stood behind the shield for his swing, one step in five ticks,
      // while he walked round us, axed the shield and came down from above. guard() is for that.
      if (kind === 'player' && !chase && !this.foe.of(t)?.mace) {
        // Its sword recharges ~12 ticks after its last swing. Cover that window
        // while we recharge (raised at 4, the shield works from 9).
        const sinceSwing = now - (this.lastSwing.get(t.id) ?? -100)
        // Its reach is 3 from the eyes, about 3.3 centre to centre; small margin.
        const inTheirReach = hd < 3.8
        const axeReady = this.cfg.fastStun && blocking && this.hotbarSlotOf((n) => n.endsWith('_axe')) >= 0
        const baiting = now <= this.baitUntil
        if (!baiting && inTheirReach && sinceSwing >= 4 && ttr > 0) wantShield = true // not one tick of gap before the counter: it starts the 5 again
        // Shield counter: let its next swing hit the shield, then hit back while
        // it recharges. We learn how often it swings and wait a little longer than
        // that. On first contact it has not swung yet: give it 10 ticks to.
        if (hd > 6) this.closeSince = null
        else if (hd < 5.2) this.closeSince ??= now
        const opening = this.closeSince !== null && now - this.closeSince < 10 && sinceSwing > now - this.closeSince
        const due = sinceSwing >= 4 && (opening || sinceSwing <= this.swingGap(t) + 5)
        if (!baiting && due && (inTheirReach || opening) && (ready || opening)) { wantShield = true; counter = true }
        // Both blocking and both ready: someone has to open, see the bait timer below.
        if (ready && blocking && !baiting && inTheirReach && !axeReady) wantShield = true
      }
      if (kind === 'melee' && hd < this.mobReach(t) + 0.6 && ttr > 2) wantShield = true
    }
    if (cutting) this.lowerShield(); else if (wantShield) this.raiseShield(); else if (now <= this.baitUntil || !(ready && inReach)) this.lowerShield()

    // ---- swing ----
    const charged = ready || (chase && this.cd.charge() >= 0.92)
    const swingOk = charged && !cutting && inReach && immuneLeft <= 0 && !this.swapping && !counter && !faceArcher && !(kind === 'ranged' && wantShield && t.equipment?.[0]?.name !== 'crossbow')
    const hasAxe = this.hotbarSlotOf((n) => n.endsWith('_axe')) >= 0
    let swung = false
    const peace = me.onGround && !inWater && sweptPeace(bot, t)
    if (this.cfg.fastStun && blocking && inReach && hasAxe && !this.swapping && now - this.axeTick > 5) {
      // Stun right away: the axe hit needs no charge, and the 12-tick wait for
      // the follow-up starts now instead of after our own charge fills.
      swung = this.axeSwap(t)
    } else if (swingOk && blocking) {
      // Never waste a hit on a working shield: axe it, or wait for it to drop.
      if (this.axeSwap(t)) swung = true
      else {
        this.waitingSince ??= now
        if (now - this.waitingSince > 20 + Math.floor(this.rng() * 20)) { this.baitUntil = now + 15; this.waitingSince = null }
      }
    } else if (swingOk) {
      this.waitingSince = null
      this.readySince ??= now
      // Wait (at most 6 ticks) for the fall so the hit is a crit.
      const waitCrit = canCrit && !falling && !chase && now - this.readySince < 6 && kind !== 'creeper' && !(kind === 'player' && me.onGround && !this.jumpedFor)
      // Beside a golem or a villager only in the air: no sweep from there.
      if ((!waitCrit || falling) && !(peace && this.sent.onGround && me.onGround)) {
        this.readySince = null
        const crit = canCrit && falling && !chase
        this.lowerShield()
        if (crit) bot.setControlState('sprint', false)
        const sprintHit = !crit && bot.getControlState('sprint')
        // Falling more than 1.5 blocks with a mace in the hotbar: switch to it for
        // this one packet. The server keeps the sword's charge and damage and adds
        // the smash bonus (docs/MACE.md).
        const held = bot.quickBarSlot
        const smash = smashSlotForHit(bot)
        const other = smash >= 0 ? smash : this.cfg.swap ? this.swapSlot(t, crit) : -1
        if (other >= 0) bot.setQuickBarSlot(other)
        bot.attack(t, true)
        if (other >= 0) bot.setQuickBarSlot(held)
        if (other >= 0 && smash < 0) this.stats.swaps++
        this.cd.onAttack()
        this.lastAttackTick = now
        this.stats.swings++
        if (crit) this.stats.crits++
        if (sprintHit) { this.stats.sprintHits++; this.wtapUntil = now + 1 }
        swung = true
      }
    } else if (!ready) this.readySince = null

    // ---- movement ----
    const s = this.strafe(kind === 'ranged' ? 4 : 8, kind === 'ranged' ? 6 : 16)
    const jumpForCrit = canCrit && me.onGround && ttr <= 5 && ttr >= 1 && immuneLeft <= ttr + 6
    let move

    if (kind === 'creeper') {
      // Its fuse starts when we come within 3 (centre to centre). Our reach is
      // ~3.3, so we hit from the 3.05-3.3 band, never closer, and back off to recharge.
      const tooClose = hd < 3.1
      if (tooClose) move = { back: true, ...s }
      else if (ready) move = { forward: hd > 3.3, ...s }
      else move = { back: hd < 4.6, forward: hd > 6, ...s }
    } else if (kind === 'ranged') {
      // Close in fast while it draws, zig-zag so arrows miss; then melee like a zombie.
      if (hd > 3.2) move = { forward: true, sprint: true, ...(hd > 5 ? s : {}), jump: hd > 7 && me.onGround && !this.shieldUp }
      else move = { forward: hd > 2.6, back: hd < 1.8, ...s, jump: jumpForCrit }
    } else if (kind === 'melee') {
      const safe = this.mobReach(t) + 1.2
      const hit = this.hitHd(t) - 0.35
      if (ttr <= 6) move = { forward: hd > hit, back: hd < safe - 0.4, sprint: hd > hit + 1, ...s, jump: jumpForCrit && hd < hit + 1.2 }
      else move = { back: hd < Math.max(safe, hit + 0.5), forward: hd > hit + 1.5, sprint: hd > hit + 2.5, ...s }
    } else {
      // Player: stay at the edge of reach, strafe, sprint in for knockback hits.
      const hit = this.hitHd(t) - 0.4
      if (chase) {
        // Straight at it, no strafe (knockback goes where we face), sprint on;
        // S-tap if we catch up too close, so the next hit is at full reach.
        // Beside him already, he has only jumped: circle, or we stand there with no key down.
        this.jumpedFor = false
        move = { forward: hd > 1.9, back: hd < 1.6, ...(hd < 2.2 ? s : {}), sprint: true, jump: false }
        this.drive(this.avoidOthers(move, t))
        return
      }
      this.jumpedFor = jumpForCrit && hd < hit + 1.0 && !blocking
      move = {
        forward: hd > hit - 0.3,
        back: hd < (this.webs.around(t).length ? 2.4 : 1.6), // not into his web
        sprint: hd > hit - 0.3,
        ...s,
        jump: this.jumpedFor,
      }
    }
    if (swung && kind !== 'player' && kind !== 'ranged') { move.forward = false; move.sprint = false }
    move = this.avoidOthers(move, t)
    if (faceArcher) {
      // Keep the same world-space move after turning to the archer.
      const yaw0 = bot.entity.yaw
      bot.lookAt(faceArcher.position.offset(0, (faceArcher.height ?? 1.8) * 0.7, 0), true)
      move = this.remap(move, yaw0, bot.entity.yaw)
    }
    if (peace && ttr < 1 && inReach) move.jump = true
    this.drive(move)
  }
}
