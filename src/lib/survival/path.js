// Fixes for mineflayer-pathfinder 2.4.5 that only act while a survival task
// (S.busy) or travel() runs. Measured on the test server: before them most failed walks
// were not blocked at all, the bot stood still until the 30-60 s timeout.
//
//  1. It drops its path on every block change next to it, also for blocks it
//     digs or places itself: one new search per tunnel block.
//  2. Only the path up to the first dig is centred on the blocks. The rest
//     aims at block corners, where the follower stops moving (3.5 s "stuck")
//     or ends one block beside the goal.
//  3. It centres the nodes of a running search in place, so the search goes
//     on from fractional coordinates.
//  4. When the path runs out short of the goal it never plans again (see
//     `nudge` in goto, core.js).
//  5. After placing a block it walks back to the spot it placed from, and plans
//     nothing until it is there. When something knocks us away (a creeper blast
//     in a cave) it never gets there, and every later walk stands still.
//  6. It waits for a dig to finish, however long that takes. When the bot is
//     moved far away in the middle of one (teleport, portal, respawn) the block
//     is no longer loaded, no answer comes, and every later walk stands still.
//  7. Going up on its own blocks it places the next one as soon as it has left
//     the ground. The server refuses a block we are still inside of, and each
//     refusal drops the path in mid-jump: slow, and the bot fell to its death
//     off its own pillar. A tool that a cancelled dig puts in our hand at the
//     wrong moment does the same.

const AIR = /^(cave_|void_)?air$/

export function patchPathfinder(S) {
  const bot = S.bot
  if (bot._survivalPathPatch) return
  const orig = bot.listeners('blockUpdate').find((f) => f.toString().includes('isPositionNearPath'))
  if (!orig) { S.log('survival', 'pathfinder patch: listener not found, tunnelling will be slow'); return }
  bot._survivalPathPatch = true
  const busy = () => S.busy || bot.mobility?.travelling > 0

  bot.removeListener('blockUpdate', orig)
  bot.on('blockUpdate', (oldBlock, newBlock) => {
    if (busy() && oldBlock && newBlock) {
      const pos = newBlock.position
      if (S.digging?.equals(pos) && AIR.test(newBlock.name)) return
      if (bot.pathfinder.isBuilding() && oldBlock.boundingBox === 'empty' && newBlock.boundingBox === 'block' && pos.distanceTo(bot.entity.position) < 3) return
    }
    orig(oldBlock, newBlock)
  })

  const dig = bot.dig
  bot.dig = (block, ...rest) => {
    // Two steps of one path can list the same block. Digging air never
    // finishes, so the bot would stand there until the timeout.
    if (busy() && AIR.test(block?.name ?? '')) return Promise.resolve()
    // An elder guardian's Mining Fatigue lasts five minutes, and one block of ice then takes
    // fourteen: one bot waited for it in the water. No such dig: the caller goes another way.
    if (bot.entity.effects?.[bot.registry.effectsByName?.MiningFatigue?.id] && bot.digTime(block) > 30000) return Promise.reject(new Error(`mining fatigue: no digging ${block.name} now`))
    S.digging = block?.position ?? null
    return dig(block, ...rest)
  }

  // See 7 above.
  const place = bot.placeBlock
  bot.placeBlock = async (ref, face) => {
    if (bot.pathfinder.isBuilding() && ref) {
      const dest = ref.position.plus(face)
      await clearOf(bot, dest)
      const spare = bot.pathfinder.movements.getScaffoldingItem()
      if (spare && bot.heldItem?.type !== spare.type) await bot.equip(spare, 'hand')
    }
    return place(ref, face)
  }

  // See 6 above: it says it digs, but nothing has been dug for 1.5 s.
  let idle = 0
  bot.on('physicsTick', () => {
    idle = bot.pathfinder.isMining() && !bot.targetDigBlock ? idle + 1 : 0
    if (idle < 30) return
    idle = 0
    const { goal } = bot.pathfinder
    bot.pathfinder.setGoal(goal) // makes it listen for the end of the dig
    bot.emit('diggingAborted', null)
  })

  // Runs before the follower takes over the same array.
  bot.prependListener('path_update', (r) => {
    for (const n of r.path) for (const p of n.toPlace) if (p.returnPos) p.returnPos.clone = () => stepBack(bot, p.returnPos)
    if (!busy()) return
    for (let i = 0; i < r.path.length; i++) {
      const n = r.path[i]
      if (!Number.isInteger(n.x) || !Number.isInteger(n.z)) continue
      const c = Object.assign(Object.create(Object.getPrototypeOf(n)), n)
      c.x += 0.5
      c.z += 0.5
      r.path[i] = c
    }
  })
}

// Wait until the server has seen us above the block at `dest` (it gets our
// position after the tick), when we are jumping up from there. One jump is 12
// ticks; after that let the server decide.
async function clearOf(bot, dest) {
  const inside = () => {
    const p = bot.entity.position
    return Math.abs(p.x - dest.x - 0.5) < 0.8 && Math.abs(p.z - dest.z - 0.5) < 0.8 && p.y < dest.y + 1 && p.y > dest.y - 1.8
  }
  if (!inside()) return
  let out = 0
  for (let i = 0; i < 14 && out < 2; i++) {
    await new Promise((resolve) => bot.once('physicsTick', resolve))
    out = inside() ? 0 : out + 1
  }
}

// The spot to walk back to (see 5 above). The follower clones it every tick to
// see if we are there: after 2 s, or when we are far off, we say that we are.
function stepBack(bot, pos) {
  const until = Date.now() + 2000
  const spot = pos.offset(0, 0, 0)
  spot.clone = () => {
    const me = bot.entity.position
    return Date.now() < until && me.distanceTo(pos.offset(0.5, 0, 0.5)) < 2 ? pos.offset(0, 0, 0) : me.offset(-0.5, 0, -0.5)
  }
  return spot
}

// Give the search its whole-block coordinates back (see 3 above).
export function wholeBlocks(m) {
  const orig = m.getNeighbors.bind(m)
  m.getNeighbors = (node) => {
    if (Number.isInteger(node.x) && Number.isInteger(node.y) && Number.isInteger(node.z)) return orig(node)
    const [x, y, z] = node.hash.split(',').map(Number)
    return orig(Object.assign(Object.create(Object.getPrototypeOf(node)), node, { x, y, z }))
  }
}
