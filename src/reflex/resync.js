// The client and the server can disagree about a block: a dig the server
// refused leaves air here and stone there. The bot then sinks into the block,
// the server puts it back, and that repeats for ever.
//
// The server answers every use of a block with the real state of that block and
// of the one next to it. So when it keeps putting us back, ask about the blocks
// around our body.

import { Vec3 } from 'vec3'

const UP = 1
const DOWN = 0
const PULLS = 4 // put back this often,
const WINDOW = 3000 // within this many ms,
const NEAR = 1.5 // each time to about the same place

export function watchDesync(bot, log) {
  let pulls = []
  let busy = false
  let last = null // where and when we asked before

  const ask = (pos, direction) => bot._client.write('block_place', {
    location: pos, direction, hand: 0, cursorX: 0.5, cursorY: direction, cursorZ: 0.5, insideBlock: false, sequence: bot._nextSequence(), worldBorderHit: false,
  })

  async function resync() {
    if (busy || bot.usingHeldItem) return // a meal first
    busy = true
    const hand = bot.handBusy
    bot.handBusy = true
    try {
      // a block in the hand would be placed
      const tool = bot.inventory.items().find((i) => /_(pickaxe|sword)$/.test(i.name))
      if (tool && bot.heldItem?.type !== tool.type) await bot.equip(tool, 'hand')
      if (bot.heldItem && !/_(pickaxe|sword)$/.test(bot.heldItem.name)) return
      const f = bot.entity.position.offset(0, 0.3, 0).floored()
      ask(f, DOWN)
      ask(f.offset(0, 1, 0), UP)
      for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { ask(new Vec3(f.x + x, f.y, f.z + z), UP); ask(new Vec3(f.x + x, f.y, f.z + z), DOWN) }
      log('survival', `put back by the server at ${f}: asked for the real blocks`)
      const again = last && last.p.equals(f) && Date.now() - last.t < 10000
      last = { p: f, t: Date.now() }
      if (!again) return
      // Asking did not help: a block is in our body, like leaves over a pond that
      // we came to be under. Break it, or we drown in there.
      const p = bot.entity.position
      const cells = [1, 0, 2].flatMap((y) => [-0.29, 0.29].flatMap((x) => [-0.29, 0.29].map((z) => p.offset(x, y + 0.05, z).floored())))
      const b = cells.map((q) => bot.blockAt(q)).find((q) => q?.boundingBox === 'block' && q.diggable && q.hardness < 3)
      if (!b) return
      log('survival', `stuck in ${b.name} at ${b.position}: breaking it`)
      if (bot.targetDigBlock) bot.stopDigging()
      await bot.dig(b, true)
    } catch {} finally {
      // Whoever had the hand lets go of it himself, and may have done so by now.
      if (!hand) bot.handBusy = false
      busy = false
    }
  }

  // Ask about one block, with a tool in the hand.
  bot.askBlock = (pos) => { if (/_(pickaxe|sword|axe|shovel)$/.test(bot.heldItem?.name ?? '')) ask(pos, UP) }

  bot.on('forcedMove', () => {
    const p = bot.entity.position.clone()
    const now = Date.now()
    pulls = pulls.filter((o) => now - o.t < WINDOW && o.p.distanceTo(p) < NEAR)
    pulls.push({ t: now, p })
    if (pulls.length >= PULLS) { pulls = []; resync() }
  })
  return resync
}
