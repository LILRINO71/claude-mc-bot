// Fixes for mineflayer-pathfinder 2.4.5 that only act while a survival task
// runs (S.busy). Measured on the test server: before them most failed walks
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

const AIR = /^(cave_|void_)?air$/

export function patchPathfinder(S) {
  const bot = S.bot
  if (bot._survivalPathPatch) return
  const orig = bot.listeners('blockUpdate').find((f) => f.toString().includes('isPositionNearPath'))
  if (!orig) { S.log('survival', 'pathfinder patch: listener not found, tunnelling will be slow'); return }
  bot._survivalPathPatch = true

  bot.removeListener('blockUpdate', orig)
  bot.on('blockUpdate', (oldBlock, newBlock) => {
    if (S.busy && oldBlock && newBlock) {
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
    if (S.busy && AIR.test(block?.name ?? '')) return Promise.resolve()
    S.digging = block?.position ?? null
    return dig(block, ...rest)
  }

  // Runs before the follower takes over the same array.
  bot.prependListener('path_update', (r) => {
    for (const n of r.path) for (const p of n.toPlace) if (p.returnPos) p.returnPos.clone = () => stepBack(bot, p.returnPos)
    if (!S.busy) return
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
