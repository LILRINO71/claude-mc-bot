// findBlocks that reads block states straight from the chunks. The one in
// mineflayer builds a whole block, with light, biome and block entity, for every
// cell of a section: a search for logs in a forest took two seconds in which
// nothing else ran, and a bot in full diamond died in one of those among zombies.
// It also leaves out sections that touch ours only at an edge or a corner when the
// distance is small: an anvil a step away across two chunk borders was not there.
// This one returns the nearest ones there are, nearest first.

import { createRequire } from 'node:module'
import { Vec3 } from 'vec3'

const require = createRequire(import.meta.url)

export function fastSearch(bot) {
  const slow = bot.findBlocks
  const Block = require('prismarine-block')(bot.registry)
  bot.findBlocks = (options) => {
    const { matching, useExtraInfo: extra } = options
    if (extra && typeof extra !== 'function') return slow(options)
    const ids = typeof matching === 'function' ? null : new Set([matching].flat())
    const known = new Map() // block state -> does it match
    const fits = (state) => {
      let yes = known.get(state)
      if (yes === undefined) {
        yes = ids ? ids.has(bot.registry.blocksByStateId[state]?.id) : !!matching(Block.fromStateId(state, 0))
        known.set(state, yes)
      }
      return yes
    }
    const point = (options.point || bot.entity.position).floored()
    const most = options.maxDistance || 16
    const count = options.count || 1
    const minY = bot.game.minY

    // The sections in reach that hold one, nearest first.
    const off = (v, from) => Math.max(from - v, v - from - 15, 0) // from v to the nearest cell of a section
    const sections = []
    for (let cx = (point.x - most) >> 4; cx <= (point.x + most) >> 4; cx++) for (let cz = (point.z - most) >> 4; cz <= (point.z + most) >> 4; cz++) {
      const flat = off(point.x, cx * 16) ** 2 + off(point.z, cz * 16) ** 2
      const col = flat <= most * most && bot.world.getColumn(cx, cz)
      if (!col) continue
      for (const [i, s] of col.sections.entries()) {
        const y0 = minY + i * 16
        const d = flat + off(point.y, y0) ** 2
        const data = s?.data
        if (!data || d > most * most) continue
        if (data.palette ? data.palette.some(fits) : data.value === undefined || fits(data.value)) sections.push({ d: Math.sqrt(d), x0: cx * 16, y0, z0: cz * 16, data })
      }
    }
    sections.sort((a, b) => a.d - b.d)

    const out = []
    let limit = Infinity // with enough of them, no section further than the furthest can add a nearer one
    for (const { d, x0, y0, z0, data } of sections) {
      if (d > limit) break
      for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) {
        if (!fits(data.get(y << 8 | z << 4 | x))) continue
        const p = new Vec3(x0 + x, y0 + y, z0 + z)
        const far = p.distanceTo(point)
        if (far <= most && (!extra || extra(bot.blockAt(p)))) out.push({ p, far })
      }
      if (limit === Infinity && out.length >= count) limit = out.reduce((n, o) => Math.max(n, o.far), 0)
    }
    return out.sort((a, b) => a.far - b.far).slice(0, count).map((o) => o.p)
  }
}
