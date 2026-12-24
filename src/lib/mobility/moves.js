// Discrete moves: sneak-bridge, pillar up, escape, ender pearl throw.

import { Vec3 } from 'vec3'
import { throwawayItem, throwawayCount } from './movements.js'
import { solvePitch, PEARL } from './pearl.js'
import { nextToLiquid } from './travel.js'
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

// Take the hand for the next block. Before that the survival reflex gets its
// turn at a totem or a meal. The combat reflex does not: it would draw the sword
// and step off the edge. It still runs from a fusing creeper. False = stopped.
async function takeHand(bot, task) {
  if (bot.reflex?.mace?.diving) return true // a mace dive holds the hand and calls us
  const end = Date.now() + 35000 // a reflex keeps hold of a bucket for 30 s at most
  while (bot.handBusy || bot.hazard) {
    if (task.aborted) return false
    if (Date.now() > end) throw new Error(`held up by ${bot.hazard ?? 'a busy hand'}`)
    await sleep(50)
  }
  const { survival, combat } = bot.reflex ?? {}
  survival?.totem()
  if (bot.health <= 8 || !combat?.defenseTarget()) await survival?.eat()
  if (task.aborted) return false
  if (bot.handBusy || bot.hazard) return takeHand(bot, task)
  bot.handBusy = true
  // Now, not on its next tick: that would let go of the keys we press first.
  combat?.lowerShield()
  combat?.releaseControls()
  return true
}

function freeHand(bot) {
  if (!bot.reflex?.mace?.diving) bot.handBusy = false
}

// The block that carries us: the one under our middle, or when we sneak over an
// edge the one under a corner of our feet.
function footing(bot) {
  const p = bot.entity.position
  const under = [[0, 0], [0.3, 0.3], [0.3, -0.3], [-0.3, 0.3], [-0.3, -0.3]]
    .map(([x, z]) => new Vec3(Math.floor(p.x + x), Math.floor(p.y + 0.01) - 1, Math.floor(p.z + z)))
  return under.find((q) => bot.blockAt(q)?.boundingBox === 'block') ?? under[0]
}

// Walk to the middle of block p and stay there until done(). Next to it we would
// hang on the rim of our own hole.
async function middle(bot, p, done, ms) {
  await waitTick(bot, () => {
    const dx = p.x + 0.5 - bot.entity.position.x
    const dz = p.z + 0.5 - bot.entity.position.z
    const off = Math.max(Math.abs(dx), Math.abs(dz)) > 0.15
    if (off) bot.look(Math.atan2(-dx, -dz), 0, true)
    bot.setControlState('forward', off)
    return !off && done()
  }, ms)
  bot.setControlState('forward', false)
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
  const combat = bot.reflex?.combat
  const chased = () => { const e = combat?.autoDefend ? combat.defenseTarget() : null; return !!e && e.position.distanceTo(bot.entity.position) < 5 }
  let ignoreUntil = 0
  let placed = 0
  let walls = 0
  const clear = new Set() // what was open when we set out
  for (let i = 1, S = footing(bot); i <= n + 16; i++) {
    for (const y of [0, 1, 2]) { const p = S.offset(dx * i, y, dz * i); if (bot.blockAt(p)?.boundingBox === 'empty') clear.add(String(p)) }
  }
  try {
    bot.setControlState('sneak', true)
    await bot.look(yaw, -1.2, true)
    await sleep(150)
    // `length` counts blocks placed; steps onto blocks already there are free.
    for (let step = 0; placed < n && step < n + 16 && !task.aborted; step++) {
      // A mob at our heels knocks us off: let the combat reflex deal with it
      // first, unless it gets no swing in for 5 s.
      if (Date.now() > ignoreUntil && chased()) {
        for (const t0 = Date.now(); !task.aborted && chased() && (Date.now() - t0 < 5000 || combat.cd.tick - combat.lastAttackTick < 100);) await sleep(100)
        if (chased()) ignoreUntil = Date.now() + 15000
      }
      if (!(await takeHand(bot, task))) break
      try {
        bot.setControlState('sneak', true) // a reflex may have let go of it
        if (!bot.entity.onGround && !(await waitTick(bot, () => bot.entity.onGround, 3000))) throw new Error('not on the ground')
        const S = footing(bot)
        const T = S.offset(dx, 0, dz)
        const tb = bot.blockAt(T)
        if (!tb) throw new Error('next block not loaded')
        if (tb.boundingBox === 'block' && clear.delete(String(T))) placed++ // a piece of our own cover
        const head = [bot.blockAt(T.offset(0, 1, 0)), bot.blockAt(T.offset(0, 2, 0))]
        const shut = head.filter((b) => b?.boundingBox === 'block')
        // The cover we put up against an archer on the way stands in our own way.
        if (shut.length && shut.every((b) => clear.has(String(b.position))) && walls++ < 24) {
          bot.setControlState('sneak', true)
          for (const b of shut) await bot.dig(b, true)
          step--
          continue
        }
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
            // Falling, the hand belongs to the water bucket.
            if (!bot.entity.onGround && !(await waitTick(bot, () => bot.entity.onGround, 1000))) break
            try {
              await holdItem(bot)
              await bot.placeBlock(bot.blockAt(S), new Vec3(dx, 0, dz))
              ok = true
              clear.delete(String(T))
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
      } finally {
        freeHand(bot)
      }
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
      if (!(await takeHand(bot, task))) break
      try {
        if (!(await waitTick(bot, () => bot.entity.onGround && Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z) < 0.03, 3000))) throw new Error('not on the ground')
        const p = bot.entity.position
        const y0 = Math.floor(p.y + 0.01)
        const { x: fx, z: fz } = footing(bot)
        // Headroom: clear the block two above our feet, but never let a liquid
        // out onto our head or jump up into lava.
        const roof = bot.blockAt(new Vec3(fx, y0 + 2, fz))
        const closed = roof?.boundingBox === 'block'
        if (roof?.name === 'lava' || (closed && nextToLiquid(bot, roof.position))) throw new Error(`liquid above at ${roof.position}`)
        if (closed) {
          if (!bot.canDigBlock(roof)) throw new Error(`can't break ${roof.name} above`)
          if (bot.tool?.equipForBlock) await bot.tool.equipForBlock(roof, {}).catch(() => {})
          await bot.dig(roof, true)
        }
        const ref = bot.blockAt(new Vec3(fx, y0 - 1, fz))
        if (!ref || ref.boundingBox !== 'block') throw new Error('nothing to stand on')
        let ok = false
        for (let attempt = 0; attempt < 3 && !ok; attempt++) {
          await holdItem(bot)
          // The server puts no block where a mob stands: knock it out of our cell.
          const crowd = () => Object.values(bot.entities).filter((e) => e !== bot.entity && e.isValid && (e.type === 'hostile' || e.type === 'mob' || e.type === 'animal') && Math.abs(e.position.y - y0) < 1.9 &&
            Math.abs(e.position.x - fx - 0.5) < 0.5 + (e.width ?? 0.6) / 2 + 0.1 && Math.abs(e.position.z - fz - 0.5) < 0.5 + (e.width ?? 0.6) / 2 + 0.1)
          for (let k = 0; k < 6 && crowd().length; k++) {
            for (const e of crowd()) { bot.lookAt(e.position.offset(0, 1, 0), true); bot.attack(e) }
            await waitTick(bot, () => !crowd().length, 300)
          }
          await bot.look(bot.entity.yaw, -Math.PI / 2, true)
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
              // Falling, the hand belongs to the water bucket.
              if (!(await waitTick(bot, () => bot.entity.onGround, 2000))) break
            }
          }
        }
        if (!ok) throw new Error(`pillar failed at y ${y0}`)
        built++
        stats.blocksPlaced++
        await waitTick(bot, () => bot.entity.onGround, 2000)
      } finally {
        freeHand(bot)
      }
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
  claim(bot)
  if (!(await takeHand(bot, task))) return 'aborted'
  try {
    if (!canDigIn(bot)) throw new Error('unsafe to dig down here and not enough blocks to pillar')
    const p = bot.entity.position.floored()
    await middle(bot, p, () => true, 1500)
    for (let i = 1; i <= 3 && !task.aborted; i++) {
      const b = bot.blockAt(p.offset(0, -i, 0))
      if (b.boundingBox === 'block') {
        if (bot.tool?.equipForBlock) await bot.tool.equipForBlock(b, {}).catch(() => {})
        await bot.dig(b, true)
      }
      await middle(bot, p, () => bot.entity.onGround && bot.entity.position.y <= p.y - i + 0.01, 2000)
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
  } finally {
    freeHand(bot)
  }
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
  // Armour does not soften the landing.
  const checkHealth = () => { if (bot.health <= 5.5 && bot.inventory.slots[45]?.name !== 'totem_of_undying') throw new Error('too hurt for a pearl: the landing costs 5 health') }
  checkHealth()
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
  checkHealth() // again: we stood still for up to 2 s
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
