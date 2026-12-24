// Long-distance travel, Baritone style:
//  - the trip is cut into segments of at most 64 blocks (Baritone plans a path
//    to the edge of what it knows, then plans the next one before the current
//    one runs out: planningTickLookahead). We switch to the next waypoint when
//    the bot is within PLAN_AHEAD blocks of the current one, so it never stops.
//  - each segment gets fresh Movements (tuned costs, mobs, bucket in hand).
//  - sprint-jumps on straight, flat, open stretches of the path.
//  - stuck detection: no 1.5-block displacement for 3 s, escalating recovery:
//    re-plan, jump forward, break the block in the way, then a side waypoint.
//  - pauses while a survival reflex owns the controls (bot.hazard).

import pathfinderPkg from 'mineflayer-pathfinder'
import { Vec3 } from 'vec3'
import { makeMovements } from './movements.js'

const { goals } = pathfinderPkg
const SEGMENT = 64
const PLAN_AHEAD = 14
const STUCK_MS = 3000
const GIVE_UP = 5
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Mobs that hurt us from a distance; chasing them on foot rarely pays.
const RANGED = new Set(['pillager', 'skeleton', 'stray', 'bogged', 'blaze', 'witch', 'ghast', 'drowned', 'evoker', 'shulker', 'breeze', 'parched'])

export async function travel(bot, task, args, stats, log) {
  const tx = Number(args.x)
  const tz = Number(args.z)
  const ty = args.y === undefined || args.y === null ? undefined : Number(args.y)
  if (!Number.isFinite(tx) || !Number.isFinite(tz)) throw new Error('travel needs numeric x and z')
  const range = Number(args.range ?? 2)
  const pf = bot.pathfinder
  const prevMovements = pf.movements
  const t0 = Date.now()
  let goal = null
  let wp = null
  let isFinal = false
  let sideTurn = 0 // radians added to the heading of the next waypoint
  let stuckLevel = 0
  let noPath = false
  const trail = [] // [time, pos] samples for stuck detection
  let lastStuckAt = 0
  let fightSince = null
  let heldSince = null
  let fleeUntil = 0
  let savedAutoDefend = true
  let died = false
  const onDeath = () => { died = true }
  bot.on('death', onDeath)
  let lastBusyAt = 0
  let bestFinal = Infinity
  let bestFinalAt = Date.now()
  let noGain = 0 // 25 s stretches in a row without getting closer

  let plannedAt = Date.now()
  const onPath = (r) => {
    if (process.env.DEBUG_TRAVEL) log('debug', `path ${r.status} len ${r.path.length} nodes ${r.visitedNodes} ${r.time?.toFixed?.(0)}ms, ${Date.now() - plannedAt}ms after plan`)
    const work = r.path.findIndex((n) => n.toPlace.length || n.toBreak.length)
    // While it is thinking we only walk: a dig it begins now goes on to the end,
    // also when the way turns out to be another one.
    if (r.status === 'partial' && work >= 0) r.path.length = work
    // We walked on in the meantime, and this path starts with a block to place or
    // dig back there: search again from here.
    else if (work === 0 && Math.hypot(Math.floor(r.path[0].x) + 0.5 - bot.entity.position.x, Math.floor(r.path[0].z) + 0.5 - bot.entity.position.z) > 2.2) {
      r.path.length = 0
      strayed = true
    }
    livePath = r.path
    if (r.status === 'partial') lastBusyAt = Date.now() // still thinking, and a new plan would start that over
    if (r.status === 'noPath' && r.path.length === 0) noPath = true
  }
  let livePath = null
  let strayed = false
  const onReset = (reason) => { if (process.env.DEBUG_TRAVEL) log('T', `reset ${reason}`); if (reason === 'stuck') stats.pathfinderStuck++ }
  bot.on('path_update', onPath)
  bot.on('path_reset', onReset)
  bot.mobility.travelling = (bot.mobility.travelling ?? 0) + 1
  let TMPk = 0
  const sprintJump = () => { sprintJumpTick(bot, livePath, stats); if (process.env.DEBUG_TRAVEL && TMPk++ % Number(process.env.DEBUG_TRAVEL) === 0) { const p = bot.entity.position; const n = livePath?.[0]; log('T', `${(p.x - 0).toFixed(2)} ${p.y.toFixed(2)} ${p.z.toFixed(2)} ${bot.entity.onGround ? 'G' : 'a'} ${Object.entries(bot.controlState).filter(([, v]) => v).map(([k]) => k.slice(0, 2)).join('')} hz ${bot.hazard ?? '-'} next ${n ? `${n.x} ${n.y} ${n.z}${n.parkour ? ' P' : ''}${n.toBreak?.length ? ' B' + n.toBreak.length : ''}${n.toPlace?.length ? ' L' + n.toPlace.length : ''}` : '-'} len ${livePath?.length}`) } }
  bot.on('physicsTick', sprintJump)

  const distFinal = () => Math.hypot(tx - bot.entity.position.x, tz - bot.entity.position.z)
  // Count in whole blocks too, as the pathfinder's goals do; otherwise it stops
  // where it thinks it has arrived and we send it there again.
  const blocksOff = () => Math.hypot(Math.floor(tx) - Math.floor(bot.entity.position.x), Math.floor(tz) - Math.floor(bot.entity.position.z))
  const arrived = () => Math.min(distFinal(), blocksOff()) <= range && (ty === undefined || Math.abs(bot.entity.position.y - ty) <= 2)

  function nextWaypoint() {
    const p = bot.entity.position
    const d = distFinal()
    const turn = sideTurn
    sideTurn = 0
    const heading = Math.atan2(tz - p.z, tx - p.x) + turn
    const len = turn ? Math.min(24, d) : Math.min(SEGMENT, d)
    isFinal = !turn && d <= SEGMENT
    if (isFinal) return new Vec3(tx, ty ?? p.y, tz)
    return new Vec3(Math.round(p.x + Math.cos(heading) * len), p.y, Math.round(p.z + Math.sin(heading) * len))
  }

  function plan(reason) {
    pf.setMovements(makeMovements(bot))
    wp = nextWaypoint()
    goal = isFinal
      ? (ty === undefined ? new goals.GoalNearXZ(tx, tz, range) : new goals.GoalNear(tx, ty, tz, range))
      : new goals.GoalNearXZ(wp.x, wp.z, 4)
    noPath = false
    plannedAt = Date.now()
    stats.segments++
    if (reason !== 'segment') stats.replans++
    log('mobility', `travel ${reason}: waypoint ${wp.x} ${wp.z}${isFinal ? ' (final)' : ''}, ${distFinal().toFixed(0)} to go`)
    pf.setGoal(goal)
  }

  try {
    while (!task.aborted) {
      if (arrived()) return `arrived in ${((Date.now() - t0) / 1000).toFixed(1)}s`
      if (died) throw new Error('died on the way')
      // A fight we can win in melee pauses the trip; a ranged attacker out of
      // reach, a fight that drags on, or one we are losing is not worth it:
      // stop fighting and keep moving (Baritone never fights; it walks on).
      const combat = bot.reflex?.combat
      if (combat?.target) {
        const t = combat.target
        fightSince ??= Date.now()
        const d = t.position.distanceTo(bot.entity.position)
        const ranged = RANGED.has(t.name) && d > 4
        const losing = bot.health < 10 && Date.now() - fightSince > 4000
        if (ranged || losing || Date.now() - fightSince > 15000) {
          log('mobility', `travel: leaving the fight with ${t.name} (${ranged ? 'ranged' : losing ? 'losing' : 'too long'})`)
          stats.flees++
          combat.stop()
          if (fleeUntil === 0) savedAutoDefend = combat.autoDefend
          combat.autoDefend = false
          fleeUntil = Date.now() + 20000
          fightSince = null
          goal = null
        }
      } else fightSince = null
      if (fleeUntil && Date.now() > fleeUntil) { combat.autoDefend = savedAutoDefend; fleeUntil = 0 }
      // A survival reflex (lava, water, a wall...) or the combat reflex owns the
      // controls: let it work, then plan again from wherever we end up.
      if (!(bot.hazard || combat?.target)) heldSince = null
      else heldSince ??= Date.now()
      if (heldSince && Date.now() - heldSince > 20000) { // neither should take that long
        log('mobility', `travel: held up by ${bot.hazard ?? combat.target?.name} at ${bot.entity.position.floored()}, going on`)
        heldSince = null
      } else if (heldSince) {
        if (goal) { pf.setGoal(null); goal = null }
        trail.length = 0
        await sleep(150)
        continue
      }
      const now = Date.now()
      const p = bot.entity.position
      if (strayed) { strayed = false; if (goal) pf.setGoal(goal) }
      if (!goal) plan('segment')
      else if (noPath) { sideTurn = (stats.replans % 2 ? 1 : -1) * Math.PI / 4; plan('no path') }
      else if (!pf.goal && !isFinal) plan('segment') // waypoint reached
      else if (!pf.goal && isFinal) plan('final again')
      else if (!isFinal && Math.hypot(wp.x - p.x, wp.z - p.z) < PLAN_AHEAD) plan('segment')

      // Stuck detection: displacement over the last 3 s.
      trail.push([now, p.clone()])
      while (trail.length && now - trail[0][0] > STUCK_MS) trail.shift()
      const old = trail[0]
      // Digging or placing on the path is progress even when we stand still;
      // the pathfinder is only "mining" while a dig runs, so remember it.
      if (pf.isMining?.() || pf.isBuilding?.() || bot.targetDigBlock || bot.handBusy) lastBusyAt = now
      const busy = now - lastBusyAt < 2000
      if (old && now - old[0] >= STUCK_MS - 200 && old[1].distanceTo(p) < 1.5 && !busy && now - lastStuckAt > STUCK_MS) {
        stats.stuckEvents++
        stuckLevel++
        lastStuckAt = now
        log('mobility', `stuck (level ${stuckLevel}) at ${p.floored()}`)
        await recover(bot, stuckLevel, wp ?? new Vec3(tx, p.y, tz), log)
        if (stuckLevel >= 4) { sideTurn = (stuckLevel % 2 ? 1 : -1) * Math.PI / 2; stuckLevel = 0 }
        plan('stuck')
        trail.length = 0
      }
      // Long-term: 25 s without getting closer to the target means the plan
      // loops; try a side waypoint.
      const df = distFinal()
      if (df < bestFinal - 2) { bestFinal = df; bestFinalAt = now; stuckLevel = 0; noGain = 0 } else if (now - bestFinalAt > 25000) {
        bestFinalAt = now
        stats.stuckEvents++
        if (++noGain >= GIVE_UP) throw new Error(`cannot get closer than ${bestFinal.toFixed(0)} blocks`)
        sideTurn = (Math.random() < 0.5 ? 1 : -1) * Math.PI / 3
        plan('no progress')
      }
      await sleep(100)
    }
    return 'aborted'
  } finally {
    if (fleeUntil && bot.reflex?.combat) bot.reflex.combat.autoDefend = savedAutoDefend
    bot.mobility.travelling--
    bot.removeListener('death', onDeath)
    bot.removeListener('path_update', onPath)
    bot.removeListener('path_reset', onReset)
    bot.removeListener('physicsTick', sprintJump)
    // Stopped because another task took over: the pathfinder is that task's now.
    if (!(task.aborted && bot.actions?.task)) {
      pf.setGoal(null)
      if (prevMovements) pf.setMovements(prevMovements)
      bot.clearControlStates()
    }
  }
}

// Where someone in the air (jumping, or flying in creative) could be joined.
export function groundBelow(bot, pos) {
  for (let y = 0; y < 48; y++) {
    const b = bot.blockAt(pos.offset(0, -y - 0.2, 0))
    if (b && (b.boundingBox === 'block' || b.name === 'water')) return new Vec3(pos.x, b.position.y + 1, pos.z)
  }
  return pos.clone()
}

// Recovery steps, worst case last.
async function recover(bot, level, wp, log) {
  const pf = bot.pathfinder
  pf.setGoal(null)
  const p = bot.entity.position
  const yaw = Math.atan2(-(wp.x - p.x), -(wp.z - p.z))
  if (level === 1) return // a fresh plan is the first fix
  if (level === 2) {
    if (!safeLeap(bot, yaw)) return
    await bot.look(yaw, 0, true)
    bot.setControlState('forward', true)
    bot.setControlState('jump', true)
    await sleep(700)
    bot.clearControlStates()
    return
  }
  // level 3+: break what is in front of us at feet and head height.
  const dx = Math.round(-Math.sin(yaw))
  const dz = Math.round(-Math.cos(yaw))
  for (const dy of [1, 0]) {
    const b = bot.blockAt(p.floored().offset(dx, dy, dz))
    if (!b || b.boundingBox !== 'block' || !bot.canDigBlock(b)) continue
    if (nextToLiquid(bot, b.position)) continue // Baritone: never open a path for liquids
    try {
      if (bot.tool?.equipForBlock) await bot.tool.equipForBlock(b, {})
      await bot.dig(b, true)
      log('mobility', `broke ${b.name} in the way`)
    } catch {}
  }
}

// Can we jump that way, about three blocks far, without coming down in lava, on
// something that hurts, or more than three blocks lower?
function safeLeap(bot, yaw) {
  const p = bot.entity.position
  const y = Math.floor(p.y + 0.01)
  const fx = -Math.sin(yaw)
  const fz = -Math.cos(yaw)
  const lands = (x, z) => {
    for (let k = 1; k >= -4; k--) {
      const b = bot.blockAt(new Vec3(Math.floor(x), y + k, Math.floor(z)))
      if (!b || bot.pathfinder.movements.blocksToAvoid.has(b.type)) return false
      if (b.boundingBox === 'block' || b.name === 'water') return true
    }
    return false
  }
  for (let d = 0.5; d <= 3.5; d += 0.5) {
    for (const side of [-0.3, 0.3]) if (!lands(p.x + fx * d - fz * side, p.z + fz * d + fx * side)) return false
  }
  return true
}

export function nextToLiquid(bot, pos) {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
    const b = bot.blockAt(pos.offset(dx, dy, dz))
    if (b && (b.name === 'water' || b.name === 'lava')) return true
  }
  return false
}

// Jump while sprinting when the next 4 path nodes are on our level, straight
// ahead, need no digging or placing, and have headroom: sprint-jumping covers
// ~7 m/s against ~5.6 m/s for a plain sprint. Not when a gap comes in the next
// 6: we would come down on its edge, too fast and without a run-up. Runs after pathfinder's own
// physicsTick handler, which set jump=false for this tick.
export function sprintJumpTick(bot, path, stats) {
  const me = bot.entity
  const c = bot.controlState
  if (bot.hazard || !c.forward || !c.sprint || c.jump || !me.onGround || me.isInWater || me.isInLava) return
  const pf = bot.pathfinder
  if (!pf.isMoving() || pf.isMining() || pf.isBuilding()) return
  if (!path || path.length < 4) return
  if ((bot.food ?? 20) <= 6) return // cannot sprint anyway
  const p = me.position
  const fy = Math.floor(p.y + 0.01)
  if (Math.abs(p.y - fy) > 0.01) return // on a slab or stairs: skip
  const fx = -Math.sin(me.yaw)
  const fz = -Math.cos(me.yaw)
  const head = bot.blockAt(new Vec3(Math.floor(p.x), fy + 2, Math.floor(p.z)))
  if (!head || head.boundingBox !== 'empty') return
  let last = p
  for (let i = 0; i < 6 && i < path.length; i++) {
    const n = path[i]
    if (n.parkour || i && Math.hypot(n.x - last.x, n.z - last.z) > 1.6) return
    last = n
    if (i >= 4) continue
    if (n.y !== fy || n.toBreak?.length || n.toPlace?.length) return
    const vx = n.x - p.x // these nodes lie on the middle of their blocks
    const vz = n.z - p.z
    const len = Math.hypot(vx, vz)
    if (len > 0.5 && (vx * fx + vz * fz) / len < 0.9) return // more than ~25 degrees off
    const above = bot.blockAt(new Vec3(n.x, fy + 2, n.z))
    const floor = bot.blockAt(new Vec3(n.x, fy - 1, n.z))
    if (!above || above.boundingBox !== 'empty') return
    if (!floor || floor.boundingBox !== 'block') return
  }
  bot.setControlState('jump', true)
  stats.sprintJumps++
}
