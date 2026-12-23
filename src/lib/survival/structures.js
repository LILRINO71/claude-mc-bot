// Where the bastions and fortresses are, from every Nether chunk the server has
// sent so far. The game puts one of the two in each square of 27 by 27 chunks,
// starting in its first 23, so a square with a fortress has no bastion.

import { Vec3 } from 'vec3'
import { inNether } from './nether.js'

const SIDE = 27
const FIRST = 23

export function watchNether(bot) {
  if (bot.netherMap) return bot.netherMap
  const states = (...names) => {
    const s = new Set()
    for (const n of names) { const b = bot.registry.blocksByName[n]; for (let i = b.minStateId; i <= b.maxStateId; i++) s.add(i) }
    return s
  }
  const wall = states('polished_blackstone_bricks', 'cracked_polished_blackstone_bricks')
  const portal = states('crying_obsidian') // a ruined portal has the same bricks
  const brick = states('nether_bricks')
  const map = bot.netherMap = { seen: new Set(), bastion: new Map(), fortress: new Set() }
  const look = (cx, cz) => {
    if (!inNether(bot) || map.seen.has(`${cx},${cz}`)) return
    const col = bot.world.getColumn(cx, cz)
    if (!col) return
    map.seen.add(`${cx},${cz}`)
    const has = (set) => col.sections.some((s) => s?.data && (s.data.palette ?? [s.data.value]).some((v) => set.has(v)))
    const [ox, oz] = [cx, cz].map((c) => c - Math.floor(c / SIDE) * SIDE)
    const k = `${Math.floor(cx / SIDE)},${Math.floor(cz / SIDE)}`
    if (has(wall) && !has(portal)) map.bastion.set(k, [...(map.bastion.get(k) ?? []), { x: cx * 16 + 8, z: cz * 16 + 8 }])
    // A fortress reaches some 8 chunks around its start: near the edge of the
    // square it can belong to the next one.
    if (ox >= 5 && ox <= 18 && oz >= 5 && oz <= 18 && has(brick)) map.fortress.add(k)
  }
  bot.on('chunkColumnLoad', (p) => look(p.x >> 4, p.z >> 4))
  for (const c of bot.world.getColumns()) look(Number(c.chunkX), Number(c.chunkZ))
  return map
}

// Open water at sea level, one spot for each chunk the server has sent.
export function watchWater(bot) {
  if (bot.lakes) return bot.lakes
  const lakes = bot.lakes = []
  const water = bot.registry.blocksByName.water.minStateId // still water, not flowing
  const air = bot.registry.blocksByName.air.minStateId
  const look = (cx, cz) => {
    if (bot.game.dimension !== 'overworld') return
    const col = bot.world.getColumn(cx, cz)
    if (!col || lakes.some((p) => p.x >> 4 === cx && p.z >> 4 === cz)) return
    for (let x = 1; x < 16; x += 3) for (let z = 1; z < 16; z += 3) {
      if (col.getBlockStateId(new Vec3(x, 62, z)) === water && col.getBlockStateId(new Vec3(x, 63, z)) === air) { lakes.push(new Vec3(cx * 16 + x, 62, cz * 16 + z)); return }
    }
  }
  bot.on('chunkColumnLoad', (p) => look(p.x >> 4, p.z >> 4))
  for (const c of bot.world.getColumns()) look(Number(c.chunkX), Number(c.chunkZ))
  return lakes
}

// Squares with a bastion in them that we have seen. One brick chunk alone can
// be a ruined portal cut in two.
export const bastionsSeen = (map, done) => [...map.bastion].filter(([k, c]) => c.length > 1 && !done.has(k))

// Where to look next: a bastion we have seen, or else the nearest square that
// can still hold one, in the middle of what we have not seen of it.
export function nextSquare(map, me, done) {
  const dist = (p) => Math.hypot(p.x - me.x, p.z - me.z)
  const known = bastionsSeen(map, done).map(([k, c]) => ({ ...c.sort((a, b) => dist(a) - dist(b))[Math.floor(c.length / 2)], k, bastion: true }))
  if (known.length) return known.sort((a, b) => dist(a) - dist(b))[0]
  const at = (v) => Math.floor(v / (SIDE * 16))
  let best = null
  for (let x = at(me.x) - 2; x <= at(me.x) + 2; x++) for (let z = at(me.z) - 2; z <= at(me.z) + 2; z++) {
    const k = `${x},${z}`
    if (done.has(k) || map.fortress.has(k)) continue
    let [n, sx, sz] = [0, 0, 0]
    for (let i = 0; i < FIRST; i++) for (let j = 0; j < FIRST; j++) {
      const [cx, cz] = [x * SIDE + i, z * SIDE + j]
      if (!map.seen.has(`${cx},${cz}`)) { n++; sx += cx; sz += cz }
    }
    if (n < 30) continue // seen all of it, nothing there
    const p = { x: Math.round(sx / n) * 16 + 8, z: Math.round(sz / n) * 16 + 8, k }
    if (!best || dist(p) < dist(best)) best = p
  }
  return best
}
