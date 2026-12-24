// Pathfinder movement costs tuned with ideas from Baritone's cost model.
//
// Baritone measures cost in ticks (walk one block = 4.633, sprint = 3.564,
// place a block = +20 penalty, break = mining ticks + 2, jump = +2).
// mineflayer-pathfinder measures cost in "blocks walked" (walk = 1, diagonal
// = 1.41, jump up = 2, dig = (1 + 3 * digSeconds) * digCost, place = placeCost,
// water = liquidCost). The numbers below convert Baritone's ratios into those
// units: placing is worth ~4 blocks of walking, so the bot walks around a gap
// instead of bridging it unless the detour is long; digging costs a bit more
// than pathfinder's default so it prefers walking over tunnelling.
//
// Safety ideas taken from Baritone:
//  - avoidWalkingInto: never step into lava or fire (pathfinder already avoids
//    them); we also add a big cost for standing *next to* lava, so a misstep or
//    a mob hit can't knock the bot in.
//  - water is slow (Baritone: 9.1 ticks per block in water vs 4.6 walking).
//  - maxFallHeightNoWater = 3 (maxDropNoWater 4 here); with a water bucket Baritone allows 20.
//  - avoidance: a cost near hostile mobs (Baritone's mobAvoidanceRadius = 8).
//  - pathfinder already has Baritone's avoidBreaking rules: dontCreateFlow
//    (no breaking next to liquids) and dontMineUnderFallingBlock.

import pathfinderPkg from 'mineflayer-pathfinder'
import Move from 'mineflayer-pathfinder/lib/move.js'
import { isHostile } from '../../reflex/combat.js'
import { wholeBlocks } from '../survival/path.js'

const { Movements } = pathfinderPkg

// Cheap blocks the bot may place for pillars and bridges (Baritone's
// acceptableThrowawayItems plus the common stone variants).
export const THROWAWAY = ['dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack', 'stone', 'andesite', 'diorite', 'granite', 'tuff', 'blackstone', 'coarse_dirt', 'deepslate']

export const COSTS = {
  digCost: 1.5,
  placeCost: 4,
  liquidCost: 2,
  // Charged per standing spot; a straight step pays twice (see below), so a
  // straight step beside lava costs about 30 blocks of walking.
  lavaEdge: 15, // beside or above lava
  waterEdge: 0.15, // beside water (wet feet slow you, a shove puts you in)
  mobRadius: 8,
  mobCost: 1.5, // within mobRadius of a hostile mob (Baritone: x1.5 within 8)
  maxDropNoWater: 4, // counted down to the block we land on: a fall of three costs nothing
  maxDropBucket: 20,
}

export function throwawayItem(bot) {
  for (const n of THROWAWAY) {
    const it = bot.inventory.items().find((i) => i.name === n)
    if (it) return it
  }
  return null
}

export function throwawayCount(bot) {
  return bot.inventory.items().filter((i) => THROWAWAY.includes(i.name)).reduce((s, i) => s + i.count, 0)
}

export function makeMovements(bot) {
  const m = new Movements(bot)
  const reg = bot.registry
  m.allowParkour = true
  m.allowSprinting = true
  m.canDig = true
  m.allow1by1towers = true
  m.digCost = COSTS.digCost
  m.placeCost = COSTS.placeCost
  m.liquidCost = COSTS.liquidCost
  // Water dries up in the Nether, so a bucket breaks no fall there.
  const hasBucket = !/nether/.test(bot.game.dimension) && bot.inventory.items().some((i) => i.name === 'water_bucket')
  m.maxDropDown = hasBucket ? COSTS.maxDropBucket : COSTS.maxDropNoWater
  m.scafoldingBlocks = THROWAWAY.map((n) => reg.itemsByName[n]?.id).filter((id) => id !== undefined)
  for (const n of ['magma_block', 'cactus', 'sweet_berry_bush', 'powder_snow', 'soul_fire', 'wither_rose', 'pointed_dripstone']) {
    if (reg.blocksByName[n]) m.blocksToAvoid.add(reg.blocksByName[n].id)
  }

  const lava = reg.blocksByName.lava.id
  const water = reg.blocksByName.water.id

  // The pathfinder has no way up out of deep water: it compares the top of the
  // bank with the water under us and finds it too high, and it never rises.
  // Holding jump against the bank lifts us onto it.
  const swims = (node) => m.getBlock(node, 0, 0, 0).type === water
  const jumpUp = m.getMoveJumpUp.bind(m)
  m.getMoveJumpUp = (node, dir, neighbors) => {
    const n = neighbors.length
    jumpUp(node, dir, neighbors)
    if (neighbors.length > n || !swims(node) || !m.getBlock(node, dir.x, 0, dir.z).physical) return
    const bank = m.getBlock(node, dir.x, 1, dir.z)
    if (!bank.safe || !m.getBlock(node, dir.x, 2, dir.z).safe || !m.getBlock(node, 0, 2, 0).safe) return
    neighbors.push(new Move(bank.position.x, bank.position.y, bank.position.z, node.remainingBlocks, 3 + m.exclusionStep(bank)))
  }
  const up = m.getMoveUp.bind(m)
  m.getMoveUp = (node, neighbors) => {
    up(node, neighbors)
    if (swims(node) && m.getBlock(node, 0, 1, 0).type === water && m.getBlock(node, 0, 2, 0).safe) neighbors.push(new Move(node.x, node.y + 1, node.z, node.remainingBlocks, 1))
  }

  const cache = new Map()
  const mobs = Object.values(bot.entities).filter((e) => e !== bot.entity && isHostile(e)).map((e) => e.position.clone())

  // Extra cost for stepping at this block: next to lava, next to water, near mobs.
  // pathfinder calls exclusionStep from safeOrBreak (every block a move passes
  // through) and once more for the feet block of a straight step. We only
  // charge for standing spots (solid block below), so a straight step pays
  // the cost twice and a diagonal, jump or drop pays it once.
  m.exclusionAreasStep.push((block) => {
    const p = block.position
    if (!p) return 0 // unloaded: pathfinder already treats it as impassable
    const key = `${p.x},${p.y},${p.z}`
    let c = cache.get(key)
    if (c !== undefined) return c
    c = 0
    // Rise first, then swim: the follower floats up and never gets to a spot deeper down.
    if (block.type === water && bot.blockAt(p.offset(0, 1, 0), false)?.type === water) { cache.set(key, 1); return 1 }
    const under = bot.blockAt(p.offset(0, -1, 0), false)
    if (!under || under.boundingBox !== 'block') { cache.set(key, 0); return 0 }
    let nearWater = false
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0], [1, -1, 0], [-1, -1, 0], [0, -1, 1], [0, -1, -1]]) {
      const b = bot.blockAt(p.offset(dx, dy, dz), false)
      if (!b) continue
      if (b.type === lava) { c += COSTS.lavaEdge; break }
      if (b.type === water) nearWater = true
    }
    if (nearWater && c === 0) c += COSTS.waterEdge
    for (const mp of mobs) {
      if (Math.abs(mp.x - p.x) < COSTS.mobRadius && Math.abs(mp.z - p.z) < COSTS.mobRadius && mp.distanceTo(p) < COSTS.mobRadius) { c += COSTS.mobCost; break }
    }
    cache.set(key, c)
    return c
  })

  // A long drop must not end on something that hurts, nor on leaves, slabs or
  // stairs: a water bucket fills those up and breaks no fall there.
  const land = m.getLandingBlock.bind(m)
  m.getLandingBlock = (node, dir) => {
    const b = land(node, dir)
    if (!b || b.liquid) return b
    const floor = m.getBlock(b.position, 0, -1, 0)
    if (/^(pointed_dripstone|magma_block)$/.test(floor.name)) return null
    return node.y - b.position.y > 3 && floor.getProperties?.().waterlogged !== undefined ? null : b
  }

  wholeBlocks(m)
  return m
}
