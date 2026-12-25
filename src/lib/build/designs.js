// Built-in designs. Each returns plan cells with the front on the south side.
// `carries(item)` tells whether the bot has at least one: furniture is only
// planned when it is there.

import { parseBlock, finish, FAMILIES, itemOf } from './plan.js'

const DESIGNS = { house, tower, wall }
export const DESIGN_NAMES = Object.keys(DESIGNS)

export function design(name, args, registry, carries = () => false) {
  const make = DESIGNS[name]
  if (!make) throw new Error(`unknown design "${name}"; known: ${DESIGN_NAMES.join(', ')} (or use build_plan)`)
  const map = new Map()
  const put = (x, y, z, spec) => map.set(`${x},${y},${z}`, { x, y, z, ...(spec === null ? { names: null } : parseBlock(spec, registry)) })
  // sunk: the bottom layer replaces the top layer of the ground
  const sunk = make(put, args, (item) => (FAMILIES[item] ?? [item]).some((n) => carries(itemOf(n))))
  return { cells: finish([...map.values()]), sunk }
}

const number = (v, def, min, max, what) => {
  if (v === undefined || v === null) return def
  const n = Math.round(Number(v))
  if (!(n >= min && n <= max)) throw new Error(`${what} must be a number from ${min} to ${max}`)
  return n
}

// Wood house: plank floor, log corners, door in the middle of the front, a
// window in every other wall, a pitched roof of stairs (roof: "stepped" uses
// planks), torches inside, and whatever furniture the bot carries.
function house(put, a, carries) {
  const w = number(a.width, 7, 5, 21, 'width')
  let d = number(a.depth, 5, 5, 21, 'depth')
  if (d % 2 === 0) d++ // an odd depth gives the roof one clean ridge
  const h = number(a.height, 3, 3, 8, 'height')
  const walls = a.material ?? 'planks'
  const window = a.window ?? 'glass_pane'
  const mid = Math.floor(w / 2)
  const back = Math.floor(d / 2)
  const front = d - 1
  for (let x = 0; x < w; x++) {
    for (let z = 0; z < d; z++) {
      put(x, 0, z, 'planks')
      for (let y = 1; y <= h; y++) {
        const edgeX = x === 0 || x === w - 1
        const edgeZ = z === 0 || z === front
        put(x, y, z, edgeX && edgeZ ? 'log[axis=y]' : edgeX || edgeZ ? walls : null)
      }
    }
  }
  // Pitched roof, ridge along x, closed at both ends.
  const steps = (d - 1) / 2
  for (let x = 0; x < w; x++) {
    for (let k = 0; k <= steps; k++) {
      const y = h + 1 + k
      for (let z = k + 1; z < front - k; z++) put(x, y, z, x === 0 || x === w - 1 ? walls : null)
      if (k === steps) { put(x, y, k, 'planks'); continue }
      put(x, y, k, a.roof === 'stepped' ? 'planks' : 'stairs[facing=south,half=bottom]')
      put(x, y, front - k, a.roof === 'stepped' ? 'planks' : 'stairs[facing=north,half=bottom]')
    }
  }
  put(mid, 1, front, 'door[facing=north]')
  put(mid, 2, front, null)
  put(mid, 0, d, 'planks') // doorstep
  for (let y = 1; y <= 3; y++) put(mid, y, d, null)
  if (window !== 'none') {
    put(0, 2, back, window)
    put(w - 1, 2, back, window)
    if (w >= 7) { put(1, 2, front, window); put(w - 2, 2, front, window) }
    put(mid, 2, 0, window)
  }
  put(mid - 1, 2, front - 1, 'wall_torch[facing=north]')
  if (w >= 7) put(mid + 1, 2, 1, 'wall_torch[facing=south]')
  // Furniture along the back wall; the middle column stays free.
  if (carries('bed')) put(1, 1, 2, 'bed[facing=north]')
  // chests: a row of them along the back wall instead of one in the corner.
  if (a.chests) for (let i = 0; i < Math.min(a.chests, w - 4); i++) put(2 + i, 1, 1, 'chest[facing=south]')
  else if (carries('chest')) put(w - 2, 1, 1, 'chest[facing=west]')
  if (carries('furnace')) put(w - 2, 1, 2, 'furnace[facing=west]')
  if (carries('crafting_table')) put(w - 2, 1, 3, 'crafting_table')
  return true
}

// Stone tower with a ladder inside, a platform on top and battlements.
function tower(put, a) {
  let w = number(a.width, 5, 5, 15, 'width')
  if (w % 2 === 0) w++
  const h = number(a.height, 8, 4, 30, 'height')
  const stone = a.material ?? 'any_stone'
  const mid = (w - 1) / 2
  for (let x = 0; x < w; x++) {
    for (let z = 0; z < w; z++) {
      const edge = x === 0 || x === w - 1 || z === 0 || z === w - 1
      put(x, 0, z, stone)
      for (let y = 1; y < h; y++) put(x, y, z, edge ? stone : null)
      put(x, h, z, stone)
      put(x, h + 1, z, edge && (x + z) % 2 === 0 ? stone : null)
      put(x, h + 2, z, null)
    }
  }
  for (let y = 1; y <= h; y++) put(mid, y, 1, 'ladder[facing=south]')
  put(mid, 1, w - 1, 'door[facing=north]')
  put(mid, 2, w - 1, null)
  put(mid, 0, w, stone)
  for (let y = 1; y <= 3; y++) put(mid, y, w, null)
  for (let y = 3; y < h; y += 5) put(1, y, mid, 'wall_torch[facing=east]')
  put(mid, h + 1, mid + 1, 'torch')
  return true
}

// Straight wall, `width` blocks long, with a taller post at both ends.
function wall(put, a) {
  const w = number(a.width, 10, 1, 48, 'width')
  const h = number(a.height, 3, 1, 20, 'height')
  const d = number(a.depth, 1, 1, 5, 'depth')
  const stone = a.material ?? 'any_stone'
  for (let x = 0; x < w; x++) for (let z = 0; z < d; z++) for (let y = 0; y < h + (w > 4 && (x === 0 || x === w - 1) ? 1 : 0); y++) put(x, y, z, stone)
  return false
}
