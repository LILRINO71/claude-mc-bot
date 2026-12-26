// findBlocks that reads block states straight from the chunks. The one in
// mineflayer builds a whole block, with light, biome and block entity, for every
// cell of a section: a search for logs in a forest took two seconds in which
// nothing else ran, and a bot in full diamond died in one of those among zombies.
// Same results in the same order.

import { createRequire } from 'node:module'
import { Vec3 } from 'vec3'

const require = createRequire(import.meta.url)
const { OctahedronIterator } = require('prismarine-world').iterators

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
    const start = new Vec3(point.x >> 4, point.y >> 4, point.z >> 4)
    const it = new OctahedronIterator(start, Math.ceil((most + 8) / 16))
    const seen = new Set() // the iterator can come by the same section again
    const out = []
    const off = (v, from) => Math.max(from - v, v - from - 15, 0) // from v to the nearest cell of a section
    let layer = 0
    for (let at = start; at; at = it.next()) {
      const x0 = at.x * 16
      const y0 = at.y * 16
      const z0 = at.z * 16
      const k = `${at.x},${at.y},${at.z}`
      if (!seen.has(k)) {
        seen.add(k)
        const data = off(point.x, x0) ** 2 + off(point.y, y0) ** 2 + off(point.z, z0) ** 2 <= most * most &&
          bot.world.getColumn(at.x, at.z)?.sections[(y0 - minY) >> 4]?.data
        if (data && (data.palette ? data.palette.some(fits) : data.value === undefined || fits(data.value))) {
          for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) {
            if (!fits(data.get(y << 8 | z << 4 | x))) continue
            const p = new Vec3(x0 + x, y0 + y, z0 + z)
            if (p.distanceTo(point) <= most && (!extra || extra(bot.blockAt(p)))) out.push(p)
          }
        }
      }
      // A layer that was begun is finished, or we would miss closer ones.
      if (layer !== it.apothem && out.length >= count) break
      layer = it.apothem
    }
    return out.sort((a, b) => a.distanceTo(point) - b.distanceTo(point)).slice(0, count)
  }
}
