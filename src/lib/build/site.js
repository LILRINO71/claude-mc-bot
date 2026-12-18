// Pick where to build: the spot near the wanted point that needs the least
// digging and filling, without water, trees or somebody's building in the way.

import { infoAt } from './walk.js'

const NATURAL = /^(grass_block|dirt|coarse_dirt|rooted_dirt|podzol|mycelium|mud|sand|red_sand|gravel|clay|stone|andesite|diorite|granite|tuff|deepslate|sandstone|red_sandstone|calcite|snow_block|snow|packed_ice|blue_ice|moss_block|.*terracotta|.*_ore|netherrack|soul_sand|soul_soil|.*_nylium|basalt|blackstone|end_stone|bee_nest|.*mushroom.*|pumpkin|melon|bamboo|cactus)$/
const TREE = /(_log|_leaves|_stem|^mangrove_roots|^bee_nest|mushroom_block)$/
const MAX_COST = 4 // digs and fills per column, rim included; more is not "level enough"

// Ground height and what stands on it, for one column.
function column(bot, x, z, yFrom) {
  let trees = 0
  for (let y = yFrom + 24; y > yFrom - 24; y--) {
    const i = infoAt(bot, x, y, z)
    if (!i) return null
    if (i.liquid) return { y, bad: true }
    if (TREE.test(i.name)) { trees++; continue }
    if (!i.solid) continue
    return { y, trees, bad: !NATURAL.test(i.name) }
  }
  return null
}

// cells: the plan. at: {x, z} the wanted middle. Returns the plan's origin
// (north-west bottom corner) or throws.
export async function pickSite(bot, cells, at, { radius, sunk, stop }) {
  const feet = new Set(cells.filter((c) => c.names).map((c) => `${c.x},${c.z}`))
  const foot = [...feet].map((k) => k.split(',').map(Number))
  const w = Math.max(...foot.map((f) => f[0])) + 1
  const d = Math.max(...foot.map((f) => f[1])) + 1
  // One block around the footprint should be walkable too.
  const rim = new Set()
  for (const [x, z] of foot) for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (!feet.has(`${x + dx},${z + dz}`)) rim.add(`${x + dx},${z + dz}`)
  const around = [...rim].map((k) => k.split(',').map(Number))
  // The way up to a door: each of the next steps at most one block up or down,
  // with nothing (low leaves) in the way of our head.
  const doors = cells.filter((c) => /(^|_)door$/.test(c.item ?? '') && !c.part).map((c) => {
    const [dx, dz] = { north: [0, 1], south: [0, -1], east: [-1, 0], west: [1, 0] }[c.state.facing] ?? [0, 0]
    return { up: c.y - (sunk ? 1 : 0), way: [2, 3, 4].map((n) => [c.x + n * dx, c.z + n * dz]) }
  })
  const walkIn = ({ up, way }, x0, z0, y) => {
    let h = y + up
    return way.every(([x, z]) => { const c = col(x0 + x, z0 + z); const ok = c && Math.abs(c.y - h) <= 1 && ![1, 2].some((n) => infoAt(bot, x0 + x, c.y + n, z0 + z)?.solid); h = c?.y; return ok })
  }
  const columns = new Map()
  const yFrom = Math.floor(bot.entity.position.y)
  const col = (x, z) => {
    const k = `${x},${z}`
    if (!columns.has(k)) columns.set(k, column(bot, x, z, yFrom))
    return columns.get(k)
  }
  let best = null
  for (let ox = -radius; ox <= radius; ox++) {
    await new Promise(setImmediate) // a wide search must not hold up the reflexes
    stop?.()
    for (let oz = -radius; oz <= radius; oz++) {
      const x0 = Math.floor(at.x) - Math.floor(w / 2) + ox
      const z0 = Math.floor(at.z) - Math.floor(d / 2) + oz
      const under = foot.map(([x, z]) => col(x0 + x, z0 + z))
      const ring = around.map(([x, z]) => col(x0 + x, z0 + z))
      if ([...under, ...ring].some((c) => !c || c.bad)) continue
      const ys = under.map((c) => c.y).sort((a, b) => a - b)
      const y = ys[Math.floor(ys.length / 2)]
      let cost = 0
      for (const c of under) cost += Math.abs(c.y - y) + c.trees * 2
      for (const c of ring) cost += (c.y > y ? c.y - y : Math.max(0, y - c.y - 1) * 2) + c.trees * 0.5
      const perColumn = cost / (under.length + ring.length)
      const way = doors.every((d) => walkIn(d, x0, z0, y))
      if (!way) cost += 60
      cost += Math.hypot(ox, oz) * 0.02 * foot.length
      if (perColumn <= MAX_COST && (!best || cost < best.cost)) best = { x: x0, y: sunk ? y : y + 1, z: z0, cost, perColumn, way }
    }
  }
  if (!best) throw new Error(`no level, dry spot for ${w}x${d} within ${radius} blocks of ${Math.floor(at.x)} ${Math.floor(at.z)}; try another place`)
  return best
}

// Natural ground and trees against the walls: cells to clear so that there is
// room to stand and work all around the building.
export function rim(bot, cells, origin, sunk) {
  const has = new Set(cells.map((c) => `${c.x},${c.y},${c.z}`))
  const top = cells.reduce((m, c) => Math.max(m, c.y), 0)
  const out = new Map()
  const columns = new Map(cells.filter((c) => c.names).map((c) => [`${c.x},${c.z}`, c]))
  for (const c of columns.values()) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (let y = sunk ? 1 : 0; y <= top; y++) {
          const k = `${c.x + dx},${y},${c.z + dz}`
          if (has.has(k) || out.has(k)) continue
          const i = infoAt(bot, origin.x + c.x + dx, origin.y + y, origin.z + c.z + dz)
          if (i?.solid && (NATURAL.test(i.name) || TREE.test(i.name))) out.set(k, { x: c.x + dx, y, z: c.z + dz, names: null })
        }
      }
    }
  }
  return [...out.values()]
}
