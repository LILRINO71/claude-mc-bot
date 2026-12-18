// A plan is a list of cells { x, y, z, names, item, state } in whole blocks,
// x to the east, y up, z to the south, starting at 0,0,0.
//   names  the block names that count as right (a family has many)
//   item   what to ask for in a material list: an item name or a family name
//   state  the block states that must match, for example { facing: 'east' }
//   part   the second half of a door or bed: checked, but placed by its partner
// A cell with names = null must be empty.

const WOODS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak', 'crimson', 'warped', 'bamboo']
const COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black']
const wood = (suffix) => WOODS.map((w) => `${w}_${suffix}`)
const STONES = ['cobblestone', 'stone', 'cobbled_deepslate', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff', 'stone_bricks', 'blackstone', 'bricks']

// Say a family name in a plan and any member will do.
export const FAMILIES = {
  planks: wood('planks'),
  log: WOODS.map((w) => `${w}_${/crimson|warped/.test(w) ? 'stem' : w === 'bamboo' ? 'block' : 'log'}`),
  stairs: wood('stairs'),
  slab: wood('slab'),
  fence: wood('fence'),
  fence_gate: wood('fence_gate'),
  door: wood('door'),
  trapdoor: wood('trapdoor'),
  any_stone: STONES,
  stone_stairs: ['cobblestone', 'stone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'tuff', 'stone_brick', 'blackstone', 'brick'].map((s) => `${s}_stairs`),
  glass: ['glass', ...COLORS.map((c) => `${c}_stained_glass`)],
  glass_pane: ['glass_pane', ...COLORS.map((c) => `${c}_stained_glass_pane`)],
  wool: COLORS.map((c) => `${c}_wool`),
  carpet: COLORS.map((c) => `${c}_carpet`),
  bed: COLORS.map((c) => `${c}_bed`),
}
const ALIASES = { logs: 'log', wood_stairs: 'stairs', wood_slab: 'slab', wood_door: 'door', any_glass: 'glass' }

// States a player controls by where they click and look. The game sets the rest.
const STATES = { facing: ['north', 'south', 'east', 'west', 'up', 'down'], half: ['top', 'bottom', 'upper', 'lower'], axis: ['x', 'y', 'z'], type: ['top', 'bottom'], part: ['foot', 'head'], face: ['floor', 'wall', 'ceiling'], hanging: ['true', 'false'] }
const STEP = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }
const CLOCKWISE = { north: 'east', east: 'south', south: 'west', west: 'north' }
export const MAX_CELLS = 12000

export function itemOf(block) {
  return block.replace(/(^|_)wall_(torch|sign|hanging_sign|banner|head|skull)$/, '$1$2')
}

// "oak_stairs[facing=east]" or { block: 'oak_stairs', facing: 'east' } -> cell fields
export function parseBlock(spec, registry, where = '') {
  let name
  let state = {}
  if (typeof spec === 'string') {
    const m = spec.trim().match(/^(?:minecraft:)?([a-z_0-9]+)(?:\[(.*)\])?$/)
    if (!m) throw new Error(`${where}cannot read block "${spec}"; write it like oak_stairs[facing=east]`)
    name = m[1]
    for (const part of (m[2] ?? '').split(',').filter(Boolean)) { const [k, v] = part.split('='); state[k.trim()] = String(v ?? '').trim() }
  } else if (spec && typeof spec === 'object' && typeof (spec.block ?? spec.name) === 'string') {
    const { block, name: n, x, y, z, state: st, ...rest } = spec
    name = (block ?? n).replace(/^minecraft:/, '')
    state = Object.fromEntries(Object.entries({ ...rest, ...st }).map(([k, v]) => [k, String(v)]))
  } else throw new Error(`${where}a block must be a name or {block: name, ...}, got ${JSON.stringify(spec)}`)
  if (name === 'air') return { names: null }
  name = ALIASES[name] ?? name
  // A torch with a facing is a wall torch.
  if (state.facing && /(^|_)(torch|sign|banner|hanging_sign)$/.test(name) && !/wall_/.test(name)) name = name.replace(/(torch|sign|banner|hanging_sign)$/, 'wall_$1')
  const names = FAMILIES[name] ?? [name]
  if (!FAMILIES[name]) {
    if (!registry.blocksByName[name]) throw new Error(`${where}unknown block "${name}"${suggest(name, registry)}`)
    if (!registry.itemsByName[itemOf(name)]) throw new Error(`${where}"${name}" cannot be placed from the inventory`)
  }
  const known = registry.blocksByName[names[0]].states ?? []
  for (const [k, v] of Object.entries(state)) {
    if (!STATES[k]) throw new Error(`${where}state "${k}" of ${name} is set by the game, leave it out (usable: ${Object.keys(STATES).join(', ')})`)
    const s = known.find((q) => q.name === k)
    if (!s) throw new Error(`${where}${name} has no state "${k}"`)
    if (s.values && !s.values.includes(v)) throw new Error(`${where}${name}: ${k} must be one of ${s.values.join(', ')}, not "${v}"`)
    if (k === 'type' && v === 'double') throw new Error(`${where}double slabs are not supported, use the full block`)
  }
  return { names, item: FAMILIES[name] ? name : itemOf(name), state }
}

function suggest(name, registry) {
  const tail = name.split('_').pop()
  const near = Object.keys(registry.blocksByName).filter((n) => n.includes(name) || n.endsWith(`_${tail}`)).slice(0, 4)
  return near.length ? `; did you mean ${near.join(', ')}?` : ''
}

// Claude's plan -> cells. Either
//   { layers: [["###", "#.#"], ...], key: { "#": "cobblestone" } }  bottom layer first,
//     each string runs west to east, the strings run north to south;
//     "." must be empty, " " is left alone
//   { blocks: [{ x, y, z, block, facing?, ... }] }
export function parsePlan({ layers, key = {}, blocks }, registry) {
  const cells = []
  const errors = []
  const read = (spec, where, at) => {
    try { cells.push({ ...at, ...parseBlock(spec, registry, where) }) } catch (err) { if (errors.length < 8) errors.push(err.message) }
  }
  if (layers) {
    if (!Array.isArray(layers) || !layers.length) throw new Error('layers must be a list of layers, bottom first')
    const bad = new Set()
    layers.forEach((layer, y) => {
      const rows = typeof layer === 'string' ? layer.split('\n') : layer
      if (!Array.isArray(rows)) throw new Error(`layer ${y} must be a list of strings`)
      rows.forEach((row, z) => {
        for (const [x, ch] of [...String(row)].entries()) {
          if (ch === ' ') continue
          if (ch === '.') cells.push({ x, y, z, names: null })
          else if (!(ch in key)) { if (!bad.has(ch)) { bad.add(ch); errors.push(`layer ${y}, row ${z}: "${ch}" is not in the key`) } } else read(key[ch], `key "${ch}": `, { x, y, z })
        }
      })
    })
  } else if (Array.isArray(blocks)) {
    for (const [i, b] of blocks.entries()) {
      if (![b?.x, b?.y, b?.z].every(Number.isInteger)) { errors.push(`blocks[${i}]: x, y and z must be whole numbers`); continue }
      read(b, `blocks[${i}]: `, { x: b.x, y: b.y, z: b.z })
    }
  } else throw new Error('give layers + key, or blocks: [{x, y, z, block}]')
  if (errors.length) throw new Error([...new Set(errors)].join('; '))
  return finish(cells)
}

// Add the second halves of doors and beds, refuse clashes, start at 0,0,0.
export function finish(cells) {
  const map = new Map()
  const put = (c) => map.set(`${c.x},${c.y},${c.z}`, c)
  const isDoor = (c) => c?.names?.[0].endsWith('_door')
  for (const c of cells) {
    const old = map.get(`${c.x},${c.y},${c.z}`)
    if (old && old.names && c.names) throw new Error(`two blocks at ${c.x},${c.y},${c.z}`)
    if (!old || c.names) put(c)
  }
  for (const c of [...map.values()]) {
    if (isDoor(c)) {
      const under = map.get(`${c.x},${c.y - 1},${c.z}`)
      if (c.state.half === 'upper' || isDoor(under) && !under.part && c.state.half !== 'lower') { map.delete(`${c.x},${c.y},${c.z}`); continue }
      c.state = { ...c.state, half: 'lower' }
      partner(c, c.x, c.y + 1, c.z, { half: 'upper' })
    } else if (c.names?.[0].endsWith('_bed')) {
      if (c.state.part === 'head') { map.delete(`${c.x},${c.y},${c.z}`); continue }
      c.state = { facing: 'north', ...c.state, part: 'foot' }
      const [dx, dz] = STEP[c.state.facing]
      partner(c, c.x + dx, c.y, c.z + dz, { part: 'head' })
    }
  }
  function partner(c, x, y, z, diff) {
    const there = map.get(`${x},${y},${z}`)
    if (there?.names && there.names[0] !== c.names[0]) throw new Error(`no room for the second half of ${c.item} at ${x},${y},${z}`)
    put({ x, y, z, names: c.names, item: c.item, state: { ...c.state, ...diff }, part: true })
  }
  const out = [...map.values()]
  if (!out.some((c) => c.names)) throw new Error('the plan has no blocks')
  if (out.length > MAX_CELLS) throw new Error(`the plan has ${out.length} cells, the limit is ${MAX_CELLS}; split it up`)
  return shift(out)
}

function shift(cells) {
  const min = (k) => cells.reduce((m, c) => Math.min(m, c[k]), Infinity)
  const [x, y, z] = [min('x'), min('y'), min('z')]
  return cells.map((c) => ({ ...c, x: c.x - x, y: c.y - y, z: c.z - z }))
}

export function size(cells) {
  const max = (k) => cells.reduce((m, c) => Math.max(m, c[k]), 0) + 1
  return { w: max('x'), h: max('y'), d: max('z') }
}

// Turn a plan so that its south side faces `facing`.
export function rotate(cells, facing = 'south') {
  if (!STEP[facing]) throw new Error('facing must be north, south, east or west')
  for (let f = 'south'; f !== facing; f = CLOCKWISE[f]) {
    cells = cells.map((c) => {
      const s = c.state && { ...c.state }
      if (s && CLOCKWISE[s.facing]) s.facing = CLOCKWISE[s.facing]
      if (s && (s.axis === 'x' || s.axis === 'z')) s.axis = s.axis === 'x' ? 'z' : 'x'
      return { ...c, x: -c.z, z: c.x, state: s }
    })
  }
  return shift(cells)
}

// Does the block in the world (from infoAt) match the cell?
export function matches(cell, info) {
  if (!info) return false
  if (!cell.names) return info.air || info.liquid
  if (!cell.names.includes(info.name)) return false
  return Object.entries(cell.state).every(([k, v]) => String(info.props[k]) === v)
}

// How many of each item the cells need: { planks: 40, torch: 4 }
export function needs(cells) {
  const n = {}
  for (const c of cells) if (c.names && !c.part) n[c.item] = (n[c.item] ?? 0) + 1
  return n
}

// Share the carried items out over the needs. Exact names first, then the
// families with the fewest members. Returns { missing, left }.
export function shareOut(need, carried) {
  const left = { ...carried }
  const missing = {}
  const order = Object.keys(need).sort((a, b) => (FAMILIES[a]?.length ?? 0) - (FAMILIES[b]?.length ?? 0))
  for (const item of order) {
    let n = need[item]
    for (const name of (FAMILIES[item] ?? [item]).map(itemOf)) {
      const take = Math.min(n, left[name] ?? 0)
      n -= take
      if (take) left[name] -= take
    }
    if (n) missing[item] = n
  }
  return { missing, left }
}
