// Discrete moves: sneak-bridge, pillar up, escape, ender pearl throw.

import { Vec3 } from 'vec3'
import { throwawayItem, throwawayCount } from './movements.js'
import { solvePitch, PEARL } from './pearl.js'
import { isHostile } from '../../reflex/combat.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const DIRS = {
  east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1],
  '+x': [1, 0], '-x': [-1, 0], '+z': [0, 1], '-z': [0, -1],
}

// Resolve after the next physics tick where pred() is true, or false on timeout.
function waitTick(bot, pred, ms = 2000) {
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(t); bot.removeListener('physicsTick', on); resolve(v) }
    const on = () => { if (pred()) done(true) }
    const t = setTimeout(() => done(false), ms)
    bot.on('physicsTick', on)
  })
}

async function holdItem(bot) {
  const item = throwawayItem(bot)
  if (!item) throw new Error('no throwaway blocks (dirt, cobblestone, stone...)')
  if (bot.heldItem?.type !== item.type) await bot.equip(item, 'hand')
}

function claim(bot) {
  bot.pathfinder?.setGoal(null)
  bot.clearControlStates()
}

// ---- bridge: walk forward sneaking, placing a block ahead at foot level ----
export async function bridge(bot, task, { direction = 'east', length = 10 }, stats, log) {
  const d = DIRS[String(direction).toLowerCase()]
  if (!d) throw new Error(`direction must be one of ${Object.keys(DIRS).join(', ')}`)
  const [dx, dz] = d
  const n = Math.max(1, Math.min(128, Number(length)))
  if (throwawayCount(bot) < 1) throw new Error('no throwaway blocks')
  claim(bot)
  bot.mobility.bridging = true
  const yaw = Math.atan2(-dx, -dz)
  const along = () => bot.entity.position.x * dx + bot.entity.position.z * dz
  let placed = 0
  try {
    bot.setControlState('sneak', true)
    await bot.look(yaw, -1.2, true)
    await sleep(150)
    // `length` counts blocks placed; steps onto blocks already there are free.
    for (let step = 0; placed < n && step < n + 16 && !task.aborted; step++) {
      if (bot.hazard) { await sleep(200); continue }
      const p = bot.entity.position
      const S = new Vec3(Math.floor(p.x), Math.floor(p.y + 0.01) - 1, Math.floor(p.z))
      const T = S.offset(dx, 0, dz)
      const tb = bot.blockAt(T)
      if (!tb) throw new Error('next block not loaded')
      const head = [bot.blockAt(T.offset(0, 1, 0)), bot.blockAt(T.offset(0, 2, 0))]
      if (head.some((b) => !b || b.boundingBox === 'block')) throw new Error(`blocked at ${T.offset(0, 1, 0)}`)
      if (tb.boundingBox !== 'block') {
        await holdItem(bot)
        // Creep to the edge: sneaking stops us there, and from there the side
        // face of the block we stand on is in view.
        const edge = (S.x + 0.5) * dx + (S.z + 0.5) * dz + 0.5
        await bot.look(yaw, -1.2, true)
        bot.setControlState('forward', true)
        await waitTick(bot, () => along() >= edge + 0.05, 600)
        bot.setControlState('forward', false)
        let ok = false
        for (let attempt = 0; attempt < 3 && !ok; attempt++) {
          try {
            await bot.placeBlock(bot.blockAt(S), new Vec3(dx, 0, dz))
            ok = true
          } catch (err) {
            const now = bot.blockAt(T)
            if (now && now.boundingBox === 'block') ok = true
            else { log('mobility', `bridge place retry: ${err.message}`); await sleep(100) }
          }
        }
        if (!ok) throw new Error(`could not place at ${T}`)
        placed++
        stats.blocksPlaced++
      }
      // Step onto the new block and centre on it.
      const centre = (T.x + 0.5) * dx + (T.z + 0.5) * dz
      await bot.look(yaw, -1.2, true)
      bot.setControlState('forward', true)
      await waitTick(bot, () => along() >= centre - 0.05, 2000)
      bot.setControlState('forward', false)
    }
    return `bridged ${placed} blocks`
  } finally {
    bot.setControlState('forward', false)
    bot.setControlState('sneak', false)
    bot.mobility.bridging = false
  }
}

// ---- pillar: jump and place a block under our feet at the top of the jump ----
export async function pillar(bot, task, { height = 3 }, stats, log) {
  const n = Math.max(1, Math.min(64, Number(height)))
  if (throwawayCount(bot) < n) throw new Error(`need ${n} throwaway blocks, have ${throwawayCount(bot)}`)
  claim(bot)
  let built = 0
  try {
    for (let i = 0; i < n && !task.aborted; i++) {
      if (!(await waitTick(bot, () => bot.entity.onGround, 3000))) throw new Error('not on the ground')
      const p = bot.entity.position
      const fx = Math.floor(p.x)
      const fz = Math.floor(p.z)
      const y0 = Math.floor(p.y + 0.01)
      // Headroom: clear the block two above our feet.
      const roof = bot.blockAt(new Vec3(fx, y0 + 2, fz))
      if (roof && roof.boundingBox === 'block') {
        if (!bot.canDigBlock(roof)) throw new Error(`can't break ${roof.name} above`)
        if (bot.tool?.equipForBlock) await bot.tool.equipForBlock(roof, {}).catch(() => {})
        await bot.dig(roof, true)
      }
      await holdItem(bot)
      await bot.look(bot.entity.yaw, -Math.PI / 2, true)
      const ref = bot.blockAt(new Vec3(fx, y0 - 1, fz))
      if (!ref || ref.boundingBox !== 'block') throw new Error('nothing to stand on')
      let ok = false
      for (let attempt = 0; attempt < 3 && !ok; attempt++) {
        bot.setControlState('jump', true)
        // The server checks the new block against where it last saw us, so wait
        // until we were above y0+1 one tick ago too.
        await waitTick(bot, () => bot.entity.position.y >= y0 + 1.16, 1200)
        bot.setControlState('jump', false)
        try {
          await bot.placeBlock(ref, new Vec3(0, 1, 0))
          ok = true
        } catch (err) {
          const b = bot.blockAt(new Vec3(fx, y0, fz))
          if (b && b.boundingBox === 'block') ok = true
          else {
            log('mobility', `pillar retry: ${err.message}`)
            await waitTick(bot, () => bot.entity.onGround, 2000)
          }
        }
      }
      if (!ok) throw new Error(`pillar failed at y ${y0}`)
      built++
      stats.blocksPlaced++
      await waitTick(bot, () => bot.entity.onGround, 2000)
    }
    return `pillared ${built}`
  } finally {
    bot.setControlState('jump', false)
  }
}

// ---- escape: pillar up 3, or dig 3 down and seal the hole above our head ----
export async function escape(bot, task, args, stats, log) {
  const me = bot.entity.position
  const hostiles = Object.values(bot.entities).filter((e) => e !== bot.entity && isHostile(e) && e.position.distanceTo(me) < 16)
  const t = bot.time?.timeOfDay ?? 6000
  const night = t > 13000 && t < 23000
  const blocks = throwawayCount(bot)
  let mode = args.mode
  if (!mode) mode = night && hostiles.length >= 3 && canDigIn(bot) ? 'dig' : (blocks >= 3 ? 'pillar' : 'dig')
  log('mobility', `escape: ${mode} (${hostiles.length} hostiles, ${night ? 'night' : 'day'}, ${blocks} blocks)`)
  if (mode === 'pillar') return pillar(bot, task, { height: 3 }, stats, log)
  if (!canDigIn(bot)) throw new Error('unsafe to dig down here and not enough blocks to pillar')
  claim(bot)
  const p = bot.entity.position.floored()
  for (let i = 1; i <= 3 && !task.aborted; i++) {
    const b = bot.blockAt(p.offset(0, -i, 0))
    if (b.boundingBox === 'block') {
      if (bot.tool?.equipForBlock) await bot.tool.equipForBlock(b, {}).catch(() => {})
      await bot.dig(b, true)
    }
    await waitTick(bot, () => bot.entity.onGround && bot.entity.position.y <= p.y - i + 0.01, 2000)
  }
  // Seal at y-1: its four sides are the walls of the hole.
  const seal = p.offset(0, -1, 0)
  const wall = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => bot.blockAt(seal.offset(dx, 0, dz))).find((b) => b && b.boundingBox === 'block')
  await sleep(300) // let the drops reach us
  if (!wall || !throwawayItem(bot)) return 'dug in 3 deep (no block to seal with)'
  await holdItem(bot)
  await bot.placeBlock(wall, seal.minus(wall.position))
  stats.blocksPlaced++
  return 'dug in and sealed'
}

function canDigIn(bot) {
  const p = bot.entity.position.floored()
  for (let i = 1; i <= 3; i++) {
    const b = bot.blockAt(p.offset(0, -i, 0))
    if (!b || b.boundingBox !== 'block' || !bot.canDigBlock(b) || b.hardness < 0) return false
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const s = bot.blockAt(p.offset(dx, -i, dz))
      if (!s || s.name === 'lava' || s.name === 'water') return false
    }
  }
  const floor = bot.blockAt(p.offset(0, -4, 0))
  return !!floor && floor.boundingBox === 'block'
}

// ---- pearl: throw an ender pearl to land on (x, y, z) ----
export async function pearl(bot, { x, y, z }, stats, log) {
  const pearlItem = bot.inventory.items().find((i) => i.name === 'ender_pearl')
  if (!pearlItem) throw new Error('no ender pearl')
  const tx = Number(x)
  const tz = Number(z)
  claim(bot)
  if (!(await waitTick(bot, () => bot.entity.onGround && Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z) < 0.01, 2000))) {
    log('mobility', 'pearl: not standing still, throwing anyway')
  }
  const p = bot.entity.position
  const ty = y === undefined ? p.y : Number(y)
  const launchY = p.y + (bot.entity.eyeHeight ?? 1.62) - PEARL.spawnBelowEye
  const dist = Math.hypot(tx - p.x, tz - p.z)
  const sol = solvePitch(dist, ty - launchY)
  if (!sol) throw new Error(`target out of pearl range (${dist.toFixed(1)} blocks)`)
  bot.handBusy = true
  try {
    if (bot.heldItem?.name !== 'ender_pearl') await bot.equip(pearlItem, 'hand')
    const yaw = Math.atan2(-(tx - p.x), -(tz - p.z))
    // Look and throw in the same tick: the use packet carries our rotation,
    // and other reflexes (combat turning to an endermite) may look elsewhere.
    bot.look(yaw, sol.pitch, true)
    bot.activateItem()
    stats.pearls++
  } finally {
    setTimeout(() => { bot.handBusy = false }, 100)
  }
  const deg = (sol.pitch * 180 / Math.PI).toFixed(2)
  log('mobility', `pearl: ${dist.toFixed(1)} blocks, pitch ${deg} deg, ~${sol.ticks} ticks`)
  return `thrown at pitch ${deg} deg, lands in ~${sol.ticks} ticks`
}
