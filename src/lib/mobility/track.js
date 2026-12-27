// Tracking: know where players are, where they went, and catch up with them.
//
//  - PlayerTracker remembers the last place and speed of every player we have
//    seen. The server only tells us about players within its view distance, and
//    never their real spot beyond it, so after that we search like a person.
//  - pursue() closes in on one entity:
//      open ground in between   run straight at it, jumping up steps (no path
//                               search, so no pauses)
//      a hill or wall between   run along its own footprints, cutting corners:
//                               where it walked, we can walk
//      anything else            a path to where it is heading, renewed only when
//                               it has really moved
//      far away, or stalled     travel(), which can get itself unstuck
//      out of sight             the last spot, then on in the direction it was
//                               going, then rings around that

import pathfinderPkg from 'mineflayer-pathfinder'
import { Vec3 } from 'vec3'
import { makeMovements } from './movements.js'
import { travel, groundBelow, sprintJumpTick } from './travel.js'

const { goals } = pathfinderPkg
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const flat = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
const NAMES = ['south', 'south-west', 'west', 'north-west', 'north', 'north-east', 'east', 'south-east']
const SPEED = 6 // blocks a second we manage over mixed ground
const DIRECT = 24 // run straight only when it is closer than this
const HAZARD = new Set(['lava', 'fire', 'soul_fire', 'magma_block', 'bubble_column', 'cactus', 'sweet_berry_bush', 'powder_snow', 'campfire', 'soul_campfire', 'cobweb', 'wither_rose', 'pointed_dripstone'])

export class PlayerTracker {
  constructor(bot) {
    this.bot = bot
    this.seen = new Map() // name -> record
    bot.on('physicsTick', () => {
      for (const [name, p] of Object.entries(bot.players)) if (name !== bot.username && p.entity) this.note(name, p.entity)
    })
  }

  note(key, entity) {
    const now = Date.now()
    let r = this.seen.get(key)
    if (!r || now - r.at > 1000 || flat(r.pos, entity.position) > 8) { r = { trail: [], steps: [], vel: new Vec3(0, 0, 0) }; this.seen.set(key, r) } // new sighting, or a teleport
    r.pos = entity.position.clone()
    r.at = now
    r.dimension = this.bot.game.dimension
    r.trail.push([now, r.pos])
    const step = r.steps.at(-1)
    if (!step || step.distanceTo(r.pos) > 1) { r.steps.push(groundBelow(this.bot, r.pos)); if (r.steps.length > 80) r.steps.shift() }
    while (now - r.trail[0][0] > 1000) r.trail.shift()
    const [t0, p0] = r.trail[0]
    if (now - t0 >= 250) r.vel = r.pos.minus(p0).scaled(1000 / (now - t0))
    return r
  }

  // For Claude: everyone online, and where we last saw them.
  report() {
    const me = this.bot.entity.position
    return Object.keys(this.bot.players).filter((n) => n !== this.bot.username).map((name) => {
      const r = this.seen.get(name)
      if (!r) return { name, seen: false }
      const speed = Math.hypot(r.vel.x, r.vel.z)
      return {
        name,
        visible: !!this.bot.players[name].entity,
        at: r.pos.floored(),
        dist: Math.round(r.pos.distanceTo(me)),
        secondsAgo: Math.round((Date.now() - r.at) / 1000),
        heading: speed > 1 ? NAMES[((Math.round(Math.atan2(-r.vel.x, r.vel.z) / (Math.PI / 4)) % 8) + 8) % 8] : 'standing',
      }
    })
  }
}

// What can be walked between two spots in a straight line: steps of one block
// up, drops of up to three, swimming at the surface. Returns the distance of the first step up, or null
// when something is in the way.
export function walkLine(bot, from, to) {
  const len = flat(from, to)
  if (len < 0.3) return Math.abs(from.y - to.y) < 1.5 ? { stepAt: Infinity, gapless: true } : null
  const ux = (to.x - from.x) / len
  const uz = (to.z - from.z) / len
  const at = (x, y, z) => bot.blockAt(new Vec3(Math.floor(x), y, Math.floor(z)), false)
  const solid = (b) => b?.boundingBox === 'block'
  const water = (b) => b?.name === 'water'
  const open = (b) => b && b.boundingBox === 'empty' && !water(b) && !HAZARD.has(b.name)
  let y = Math.floor(from.y + 0.01)
  while (water(at(from.x, y, from.z)) && water(at(from.x, y + 1, from.z))) y++
  let stepAt = Infinity
  let gapless = true
  for (let d = 0.4; d < len; d += 0.4) {
    // Both edges of our 0.6 wide body have to fit.
    let rise = 0
    let floor = false
    for (const side of [-0.3, 0.3]) {
      const x = from.x + ux * d - uz * side
      const z = from.z + uz * d + ux * side
      const feet = at(x, y, z)
      if (solid(feet)) {
        const top = Math.max(0, ...(feet.shapes ?? []).map((s) => s[4]))
        if (top > 1) return null // fence or wall
        rise = Math.max(rise, 1)
        if (!open(at(x, y + 1, z)) || !open(at(x, y + 2, z))) return null
        floor = true
      } else if (water(feet)) {
        if (!open(at(x, y + 1, z))) return null // under water
        floor = true
      } else {
        if (!open(feet) || !open(at(x, y + 1, z))) return null
        let k = 1
        while (k <= 3 && open(at(x, y - k, z))) k++
        const b = at(x, y - k, z)
        if (k > 3 || !(solid(b) || water(b)) || HAZARD.has(b.name)) return null // one foot over an edge is enough to slip
        if (k === 1) floor = true
      }
    }
    if (rise) {
      const px = from.x + ux * (d - 0.4)
      const pz = from.z + uz * (d - 0.4)
      if (!open(at(px, y + 2, pz))) return null // no room to jump
      y++
      if (stepAt === Infinity) stepAt = d
      gapless = false
    } else if (!floor) {
      const x = from.x + ux * d
      const z = from.z + uz * d
      while (!solid(at(x, y - 1, z)) && !water(at(x, y, z)) && y > to.y - 8) y--
      gapless = false
    }
  }
  return Math.abs(y - to.y) <= 1.3 ? { stepAt, gapless } : null
}

// Our place on its trail: the last footprint close to us, or -1.
const placeOnTrail = (r, me) => r.steps.findLastIndex((s) => s.distanceTo(me) < 2.5)

// The newest footprint we can run to in a straight line, never one behind us.
function footprint(bot, r) {
  const me = bot.entity.position
  const here = placeOnTrail(r, me)
  for (let i = r.steps.length - 1; i > here; i--) {
    if (flat(r.steps[i], me) < DIRECT && walkLine(bot, me, r.steps[i])) return r.steps[i]
  }
  return null
}

// Where to path to when nothing can be run to: ten footprints on from the one
// we are at, or where the target is heading when we are not on its trail.
function pathSpot(bot, r, to, d) {
  const me = bot.entity.position
  const here = placeOnTrail(r, me)
  if (here >= 0 && here + 10 < r.steps.length) return r.steps[here + 10]
  return to.plus(new Vec3(r.vel.x, 0, r.vel.z).scaled(d > 8 ? Math.min(d / SPEED, 2) : 0))
}

// One tick of running at a spot over ground that walkLine() cleared.
function runAt(bot, to, line, far) {
  const p = bot.entity.position
  bot.look(Math.atan2(p.x - to.x, p.z - to.z), 0, true)
  bot.setControlState('back', false)
  bot.setControlState('left', false)
  bot.setControlState('right', false)
  bot.setControlState('forward', true)
  bot.setControlState('sprint', true)
  // Jump up a step, or sprint-jump to gain ground when there is far to go.
  bot.setControlState('jump', bot.entity.isInWater || bot.entity.onGround && (line.stepAt < 1.3 || (far && line.gapless)))
}

// Spots to look at once the trail is cold: ahead, then rings around the spot.
function searchSpots(r) {
  // The way they went over their last 30 footprints. The speed at the moment we
  // lost them points sideways when they were just going around a tree.
  const back = r.steps.at(-30) ?? r.steps[0] ?? r.pos
  const went = { x: r.pos.x - back.x, z: r.pos.z - back.z }
  const dir = Math.hypot(went.x, went.z) > 10 ? went : r.vel
  const speed = Math.hypot(r.vel.x, r.vel.z)
  const a0 = Math.hypot(dir.x, dir.z) > 1 ? Math.atan2(dir.z, dir.x) : 0
  const spots = []
  const add = (a, d) => spots.push({ x: r.pos.x + Math.cos(a) * d, z: r.pos.z + Math.sin(a) * d })
  // Someone who was running is most likely still running the same way, and
  // gains on us while we search: go well past where we lost them first.
  if (speed > 1) for (const d of [50, 100, 160, 230]) add(a0, d)
  for (const d of [70, 140]) for (const k of [1, -1, 2, -2, 3, -3, 4]) add(a0 + k * Math.PI / 4, d)
  return spots
}

// Close in on an entity until `until()` says so. `ref` = { key, get() }, where
// get() returns the entity while we can see it. Throws when it stays lost for
// `searchMs`. With no `until` it keeps following for as long as the task runs.
export async function pursue(bot, task, ref, { range = 2, until = null, searchMs = 300000 } = {}, stats, log) {
  const pf = bot.pathfinder
  const tracker = bot.tracker
  const prevMovements = pf.movements
  let mode = 'idle'
  let line = null
  let aim = null // the spot we run at: the entity itself, or a footprint
  let runFrom = null // running, but within 2 blocks of here since runAt0
  let runAt0 = 0
  let noRunUntil = 0
  let goalAt = null // where the current path leads
  let livePath = null
  let lostAt = null
  let spots = null
  let anchor = bot.entity.position.clone() // 3 s within 3 blocks of it = stalled
  let anchorAt = Date.now()
  let best = null // closest we got to where it stands now
  const moved = () => { anchor = bot.entity.position.clone(); anchorAt = Date.now() }
  const combat = bot.reflex?.combat
  let foughtAt = Date.now() // last time no mob held us up, or we hurt the one that does
  let ignoreUntil = 0
  let wasDefending = true
  const heed = () => { if (ignoreUntil) { combat.autoDefend = wasDefending; ignoreUntil = 0 } }
  const busy = () => !!(bot.hazard || bot.handBusy || combat?.target)
  const dbg = process.env.DEBUG_TRACK ? setInterval(() => {
    const e = ref.get()
    const p = bot.entity.position
    log('debug', `track ${mode}${e ? ` gap ${flat(e.position, p).toFixed(1)} dy ${(e.position.y - p.y).toFixed(1)}` : ''} at ${p.floored()}${bot.hazard ? ` hazard ${bot.hazard}` : ''}${bot.entity.isInWater ? ' water' : ''} path ${livePath?.length ?? '-'} ${pf.isMining() ? 'mining' : ''}${pf.isBuilding() ? 'building' : ''} keys ${Object.entries(bot.controlState).filter(([, v]) => v).map(([k]) => k[0]).join('')}`)
  }, 1000) : null
  const halt = () => {
    if (goalAt) { pf.setGoal(null); goalAt = null }
    if (mode === 'run') bot.clearControlStates()
    mode = 'idle'
  }
  const onPath = (r) => { livePath = r.path }
  const onTick = () => {
    if (!combat?.target || combat.cd.tick - (combat.lastHurt.get(combat.target.id) ?? -Infinity) < 5) foughtAt = Date.now()
    if (Date.now() > ignoreUntil) heed()
    if (task.aborted) return
    if (mode === 'path') return sprintJumpTick(bot, livePath, stats)
    if (mode !== 'run' || busy()) return
    const e = ref.get()
    if (!e) return
    const d = flat(e.position, bot.entity.position)
    if (d <= range && Math.abs(e.position.y - bot.entity.position.y) < 3) { bot.clearControlStates(); return }
    const to = aim ?? groundBelow(bot, e.position)
    line = bot.entity.onGround || bot.entity.isInWater ? walkLine(bot, bot.entity.position, to) : line
    if (line) runAt(bot, to, line, !aim && d > range + 4)
    else bot.clearControlStates()
  }
  bot.on('path_update', onPath)
  bot.on('physicsTick', onTick)
  try {
    while (!task.aborted) {
      const e = ref.get()
      if (until?.(e)) return 'caught'
      const me = bot.entity.position
      if (anchor.distanceTo(me) > 3) moved()
      // A mob that is in sight but out of reach would hold us here for ever: after
      // 5 s without a hit on it, go on and let it be for a while.
      if (combat?.target && Date.now() - foughtAt > 5000) {
        log('mobility', `pursue ${ref.key}: cannot get at the ${combat.target.name}, going on`)
        combat.dropTarget()
        if (!ignoreUntil) wasDefending = combat.autoDefend
        combat.autoDefend = false
        ignoreUntil = Date.now() + 10000
      }
      if (busy()) { halt(); moved(); await sleep(100); continue }

      if (e) {
        if (lostAt) { log('mobility', `found ${ref.key} again after ${Math.round((Date.now() - lostAt) / 1000)} s`); stats.refound = (stats.refound ?? 0) + 1 }
        lostAt = spots = null
        const r = tracker.note(ref.key, e)
        const to = groundBelow(bot, e.position)
        const d = flat(to, me)
        const near = d <= range + 0.5 && Math.abs(to.y - me.y) <= 2
        if (near) { halt(); moved(); best = null; await sleep(50); continue }
        // Going back and forth also counts as stalled: 8 s without getting closer
        // to a target that stays put.
        if (!best || d < best.d - 1 || flat(to, best.to) > 6) best = { d, to, at: Date.now() }
        if (Date.now() - anchorAt > 3000 || Date.now() - best.at > 8000 || d > 40) {
          best = null
          // Stalled or far: travel() to where it will be, until that is stale.
          halt()
          const dest = to.plus(new Vec3(r.vel.x, 0, r.vel.z).scaled(Math.min(d / SPEED, 5)))
          const slack = Math.max(8, d / 3)
          const from = d
          const leg = { get aborted() {
            const q = ref.get()
            if (task.aborted || until?.(q)) return true
            if (!q) return false
            const gap = flat(q.position, bot.entity.position)
            return flat(q.position, dest) > slack + 4 || (from > 40 ? gap < 30 : gap < range + 1)
          } }
          try { await travel(bot, leg, { x: dest.x, y: d > 40 ? undefined : to.y, z: dest.z, range: Math.max(range, d > 40 ? 6 : 1) }, stats, log) } catch (err) {
            log('mobility', `pursue ${ref.key}: ${err.message}`)
            await sleep(1500)
          }
          moved()
          continue
        }
        if (Date.now() < noRunUntil) line = null
        else if (bot.entity.onGround || bot.entity.isInWater) {
          line = d < DIRECT ? walkLine(bot, me, to) : null
          aim = line ? null : footprint(bot, r)
          if (aim) line = walkLine(bot, me, aim)
        } else if (mode !== 'run') line = null
        if (line) {
          if (goalAt) { pf.setGoal(null); goalAt = null }
          if (mode !== 'run' || runFrom.distanceTo(me) > 2) { runFrom = me.clone(); runAt0 = Date.now() }
          mode = 'run'
          // Not getting up there: let the path search have a go for a while.
          if (Date.now() - runAt0 > 1200) { noRunUntil = Date.now() + 2500; bot.clearControlStates(); mode = 'idle' }
        } else {
          const spot = pathSpot(bot, r, to, d)
          if (!goalAt || mode !== 'path' || !pf.goal || flat(spot, goalAt) > Math.max(1.5, d / 4)) {
            if (mode === 'run') bot.clearControlStates()
            goalAt = spot
            mode = 'path'
            livePath = null
            pf.setMovements(makeMovements(bot))
            pf.setGoal(d > 8 && !r.steps.includes(spot) ? new goals.GoalNearXZ(spot.x, spot.z, range) : new goals.GoalNear(spot.x, spot.y, spot.z, Math.min(range, d > 8 ? 1 : range)))
          }
        }
        await sleep(100)
        continue
      }

      // Out of sight.
      halt()
      const r = tracker.seen.get(ref.key)
      if (ref.gone?.()) throw new Error(`${ref.key} left`)
      if (!r) throw new Error(`never saw ${ref.key}`)
      if (!lostAt) {
        lostAt = Date.now()
        stats.lost = (stats.lost ?? 0) + 1
        log('mobility', `lost sight of ${ref.key} at ${r.pos.floored()}, going there`)
        spots = [{ x: r.pos.x + r.vel.x * 2, z: r.pos.z + r.vel.z * 2 }, ...searchSpots(r)]
      }
      const spot = spots.shift()
      if (!spot || Date.now() - lostAt > searchMs) throw new Error(`lost ${ref.key}; last seen at ${r.pos.floored()} ${Math.round((Date.now() - r.at) / 1000)} s ago`)
      const leg = { get aborted() { return task.aborted || !!ref.get() || Date.now() - lostAt > searchMs } }
      try { await travel(bot, leg, { x: spot.x, z: spot.z, range: 8 }, stats, log) } catch (err) { log('mobility', `search: ${err.message}`) }
      moved()
      await sleep(50)
    }
    return 'stopped'
  } finally {
    heed()
    clearInterval(dbg)
    bot.removeListener('path_update', onPath)
    bot.removeListener('physicsTick', onTick)
    // A task that replaced this one owns the pathfinder now.
    if (!(task.aborted && bot.actions?.task)) {
      halt()
      pf.setGoal(null)
      if (prevMovements) pf.setMovements(prevMovements)
    }
  }
}

export function playerRef(bot, name) {
  return { key: name, get: () => bot.players[name]?.entity ?? null, gone: () => !bot.players[name] }
}

// Can the combat reflex take over? It walks straight at its target, so it needs
// clear ground, unless the target is already in reach.
export function canFight(bot, e, holding = false) {
  const me = bot.entity.position
  const d = e.position.distanceTo(me)
  if (d <= 3.6) return true
  // High above us with a mace: a path to him ends right where he comes down.
  if (d < 46 && bot.reflex.combat.foe.comesDown(e) !== null) return true
  if (d < 46 && bot.reflex.combat.bow?.armed(e) && bot.reflex.combat.canSee(e) && (e.type !== 'player' || bot.reflex.combat.bow.mayShoot(e))) return true
  if (d > (holding ? 14 : 10)) return false
  if (!bot.entity.onGround && !bot.entity.isInWater) return holding
  return !!walkLine(bot, me, groundBelow(bot, e.position))
}

// Chase one target and fight it wherever the ground allows, until it is dead.
export async function hunt(bot, task, ref, stats, log, { searchMs } = {}) {
  const combat = bot.reflex.combat
  let dead = false
  let last = ref.get()
  const onDead = (e) => { if (e === last || e === ref.get()) dead = true }
  bot.on('entityDead', onDead)
  // While we run after a player: eat first when low, pearl over a wide gap, and
  // shoot when four seconds of running have not brought us any nearer.
  let best = Infinity
  let bestAt = Date.now()
  const chasing = (e) => {
    if (e.type !== 'player' || combat.target && combat.target !== e) return // a mob that bites goes first
    const d = e.position.distanceTo(bot.entity.position)
    if (d < best - 3) { best = d; bestAt = Date.now() }
    if (d > 8 && combat.maybeGapple(null, d)) return
    if (d > 10 && combat.tricks.canDive(e, d)) { combat.engage(e); return } // through the air, that saves the pearl
    const pearled = d > (bot.entity.isInWater ? 5 : 10) && d < 90 && bot.health > 10 && combat.pearls.to(e)
    const stuck = d > 4 && Date.now() - bestAt > 4000
    if (stuck && !pearled && combat.pearls.count() <= 2) combat.bow.allow() // with pearls we go to him
    if (stuck || pearled) { best = d; bestAt = Date.now() }
  }
  // He stands on something we cannot climb, and we are right below: no shot from
  // there. Back off until we see him, then a pearl up to him or the bow, in turns.
  // Standing means his height stays the same: e.onGround is always true for others.
  let below = null // { y, at }
  let perches = 0
  const perched = (e) => {
    const y = e?.position.y
    if (e?.type !== 'player' || !(y - bot.entity.position.y > 3) || flat(e.position, bot.entity.position) >= 7 || combat.tricks.busy) below = null
    else if (!below || Math.abs(y - below.y) > 0.1) below = { y, at: Date.now() }
    return !!below && Date.now() - below.at > 1000
  }
  const noShot = (e) => perched(e) && !(combat.bow.armed(e) && combat.bow.mayShoot() && combat.canSee(e))
  const standOff = async (e) => {
    log('combat', `${e.username ?? e.name} stands out of reach above us, backing off for a shot`)
    for (const from = Date.now(); Date.now() - from < 5000 && !task.aborted && !dead && e.isValid && !bot.hazard && !bot.handBusy;) {
      if (flat(e.position, bot.entity.position) > 8 && combat.canSee(e) && !combat.wet(bot.entity.position.offset(0, 1.62, 0))) break
      combat.flee(e, 10)
      if (bot.entity.isInWater) bot.setControlState('jump', true)
      await sleep(50)
    }
    below = null
    if (perches++ % 2 === 0 && bot.health > 10 && combat.pearls.to(e)) return
    combat.bow.allow(200)
  }
  combat.hunting = true
  // A mob that cut in goes first, except when an enemy player is close enough to
  // hit us: the reflex does not turn to a player before he has hit us twice.
  const turn = (e) => !combat.target || (e.type === 'player' && e.position.distanceTo(bot.entity.position) < 6)
  try {
    while (!task.aborted && !dead) {
      if (combat.running) { await sleep(100); continue } // from a warden, see step()
      if (combat.eatingGapple) { await sleep(50); continue } // the pathfinder would take the apple out of the hand
      await pursue(bot, task, ref, { range: 2, searchMs, until: (e) => { if (combat.running || combat.eatingGapple) return true; if (e) chasing(e); return dead || perched(e) || (e && (combat.target === e || (turn(e) && canFight(bot, e)))) } }, stats, log)
      const e = ref.get()
      if (task.aborted || dead || !e || combat.running) continue
      last = e
      if (noShot(e)) { await standOff(e); if (!canFight(bot, e)) { await sleep(100); continue } }
      combat.engage(e)
      let blockedAt = null
      while (!task.aborted && !dead && combat.target === e && e.isValid) {
        if (noShot(e)) { combat.dropTarget(); break }
        // He keeps his distance and a zombie bites us: that one first, it is quick.
        const biter = !combat.tricks.busy && e.position.distanceTo(bot.entity.position) > 6 && combat.biter()
        if (biter) { combat.bow.stop(); combat.dropTarget(); combat.engage(biter, { explicit: false }); break }
        // Coming down from a hop to dive at him: not blocked, it starts on the ground.
        if (combat.tricks.busy || canFight(bot, e, true) || combat.tricks.canDive(e, flat(e.position, bot.entity.position), false)) blockedAt = null
        else if (!blockedAt) blockedAt = Date.now()
        else if (Date.now() - blockedAt > (bot.entity.isInWater ? 1500 : 400)) { combat.dropTarget(); break }
        await sleep(50)
      }
      await sleep(50) // the reflex must get its turn, or two targets swap for ever
    }
    return dead ? 'target dead' : 'stopped'
  } finally {
    combat.hunting = false
    bot.removeListener('entityDead', onDead)
  }
}

// Go after a player who attacked us, in or out of the water and out of sight for
// a while, until one of us is dead or he has left us alone for 45 seconds. Not
// after one we have no chance against.
export async function fightBack(bot, task, name, log, maxMs = Infinity) {
  const combat = bot.reflex.combat
  const ref = playerRef(bot, name)
  let { id } = ref.get()
  const grudge = combat.hitsBy.get(id)
  const end = Date.now() + maxMs
  let seenAt = Date.now()
  let settled = false // one of us died: he is no enemy when he comes back
  const onDead = (e) => { if (e.id === id || e === bot.entity) settled = true }
  const onDeath = () => { settled = true }
  bot.on('entityDead', onDead)
  bot.on('death', onDeath)
  const over = () => {
    const e = ref.get()
    if (settled || Date.now() > end) return true
    if (!e) return Date.now() - seenAt > 20000
    seenAt = Date.now()
    // Out of view the reflex forgets him.
    if (e.id !== id || !combat.hitsBy.has(e.id)) { id = e.id; combat.hitsBy.set(id, grudge) }
    return !combat.attackedBy(e) || combat.outmatched(e, 20) || combat.guarded(e)
  }
  combat.fightBack = true
  try {
    return await hunt(bot, { get aborted() { return task.aborted || over() } }, ref, bot.mobility.stats, log, { searchMs: 20000 })
  } catch (err) {
    log('combat', `${name} got away: ${err.message}`)
    return 'got away'
  } finally {
    bot.removeListener('entityDead', onDead)
    bot.removeListener('death', onDeath)
    combat.fightBack = false
    if (!task.aborted) {
      bot.pathfinder.setGoal(null)
      if (combat.explicit) combat.dropTarget()
    }
  }
}
