// Placing one block the way a player does: find a face of a neighbour block
// that is in view and in reach, and that gives the wanted orientation, look at
// it, then click it.

import { Vec3 } from 'vec3'
import worldPkg from 'prismarine-world'
import { infoAt, key, tick } from './walk.js'
import { itemOf } from './plan.js'

const { RaycastIterator, BlockFace } = worldPkg.iterators
export const REACH = 4.4 // the server allows 4.5
const EYE = 1.62
const FULL = [[0, 0, 0, 1, 1, 1]]
const DIRS = { down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0] }
const OPPOSITE = { down: 'up', up: 'down', north: 'south', south: 'north', west: 'east', east: 'west' }
const FACE_NAME = { [BlockFace.BOTTOM]: 'down', [BlockFace.TOP]: 'up', [BlockFace.NORTH]: 'north', [BlockFace.SOUTH]: 'south', [BlockFace.WEST]: 'west', [BlockFace.EAST]: 'east' }
const RIGHT_OF = { north: 'east', east: 'south', south: 'west', west: 'north' }

// Where `facing` comes from, measured on the server (test/build.js, "orient").
const FROM_CLICK = /(^|_)wall_|^ladder$|^end_rod$|lightning_rod$|amethyst|shulker_box$|_bud$/ // points away from the clicked block
const LOOKS_ALONG = /(_stairs|_door|_bed|_fence_gate|^campfire|^soul_campfire|^observer)$/ // the way the player looks
// everything else (chest, furnace, trapdoor...) turns towards the player

// Right-clicking these opens or uses them, unless we sneak.
export const USABLE = /_bed$|crafting_table|furnace|smoker|chest|barrel|_door$|trapdoor|_gate$|button|lever|anvil|loom|grindstone|stonecutter|cartography_table|smithing_table|enchanting_table|brewing_stand|shulker_box|hopper|dispenser|dropper|crafter|bell|lectern|beacon|note_block|jukebox|composter|campfire|flower_pot|sign$/
// These need the block under them.
const NEEDS_FLOOR = /_door$|_bed$|^(.*_)?torch$|carpet$|_pressure_plate$|^rail$|_rail$|^repeater$|^comparator$|_sapling$|^flower_pot$/

// What a cell asks of the click: which neighbours may be clicked, which half
// of a side face, and which way to look.
export function rule(cell) {
  const name = cell.fill ? 'dirt' : cell.names[0]
  const s = cell.fill ? {} : cell.state
  let sides = Object.keys(DIRS)
  let half = null
  let look = null
  if (s.axis) sides = { x: ['west', 'east'], y: ['down', 'up'], z: ['north', 'south'] }[s.axis]
  const h = s.half ?? s.type
  if (h === 'top') { half = 'top'; sides = sides.filter((d) => d !== 'down') }
  if (h === 'bottom') { half = 'bottom'; sides = sides.filter((d) => d !== 'up') }
  if (s.hanging) sides = [s.hanging === 'true' ? 'up' : 'down']
  if (NEEDS_FLOOR.test(name) && !/wall_/.test(name)) sides = /torch/.test(name) ? ['down'] : sides
  if (s.face) {
    if (s.face === 'wall') sides = s.facing ? [OPPOSITE[s.facing]] : ['north', 'south', 'east', 'west']
    else { sides = [s.face === 'floor' ? 'down' : 'up']; look = s.facing ?? null }
  } else if (s.facing) {
    if (FROM_CLICK.test(name)) sides = [OPPOSITE[s.facing]]
    else if (name === 'hopper') sides = [s.facing]
    else if (name.endsWith('anvil')) look = Object.keys(RIGHT_OF).find((d) => RIGHT_OF[d] === s.facing)
    else look = LOOKS_ALONG.test(name) ? s.facing : OPPOSITE[s.facing]
    if (name.endsWith('trapdoor')) return { sides: ['up', 'down', OPPOSITE[s.facing]].filter((d) => sides.includes(d)), half, look, lookOnlyOn: ['up', 'down'] }
  }
  return { sides, half, look }
}

// Is the block under (or behind) a hanging or standing thing there yet?
export function supported(bot, cell) {
  if (cell.fill || !NEEDS_FLOOR.test(cell.names[0]) || /wall_/.test(cell.names[0])) return true
  return !!infoAt(bot, cell.x, cell.y - 1, cell.z)?.solid
}

function ray(bot, eye, to, ghost) {
  const dir = to.minus(eye).normalize()
  const it = new RaycastIterator(eye, dir, REACH + 0.1)
  for (let c = it.block; c; c = it.next()) {
    const i = infoAt(bot, c.x, c.y, c.z)
    if (!i) return null
    const boxes = ghost?.has(key(c.x, c.y, c.z)) ? FULL : i.boxes
    if (!boxes.length) continue
    const hit = it.intersect(boxes, new Vec3(c.x, c.y, c.z))
    if (hit) return { x: c.x, y: c.y, z: c.z, face: FACE_NAME[hit.face], point: hit.pos }
  }
  return null
}

// The direction the server takes for "the way the player looks".
function lookDir(eye, p, vertical) {
  const dx = p.x - eye.x
  const dy = p.y - eye.y
  const dz = p.z - eye.z
  const [a, b] = [Math.abs(dx), Math.abs(dz)]
  if (Math.abs(a - b) < 0.12 * Math.max(a, b)) return null // too close to call
  if (vertical && Math.abs(dy) > Math.max(a, b)) return dy > 0 ? 'up' : 'down'
  return a > b ? (dx > 0 ? 'east' : 'west') : dz > 0 ? 'south' : 'north'
}

const SPOTS = [0.5, 0.25, 0.75, 0.08, 0.92]

// Where to click to put `cell` from a given standing place, or null.
// feet: { x, y, z } exact position of the feet.
export function aim(bot, cell, feet, ghost) {
  const solid = cell.fill || !/torch|carpet|ladder|button|lever|_sign$/.test(cell.names[0])
  if (solid && touches(feet, cell)) return null
  const eye = new Vec3(feet.x, feet.y + EYE, feet.z)
  if (eye.distanceTo(new Vec3(cell.x + 0.5, cell.y + 0.5, cell.z + 0.5)) > REACH + 0.9) return null
  const r = cell.rule ??= rule(cell)
  const vertical = !cell.fill && /^(barrel|piston|sticky_piston|dispenser|dropper|observer)$/.test(cell.names[0])
  for (const side of r.sides) {
    const [dx, dy, dz] = DIRS[side]
    const n = { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz }
    // The face we want is seen only from its own side.
    const front = dx ? (eye.x - Math.max(cell.x, n.x)) * -dx : dy ? (eye.y - Math.max(cell.y, n.y)) * -dy : (eye.z - Math.max(cell.z, n.z)) * -dz
    if (front < 0.02) continue
    const i = infoAt(bot, n.x, n.y, n.z)
    const isGhost = ghost?.has(key(n.x, n.y, n.z))
    if (!i || !i.solid && !isGhost) continue
    for (const u of SPOTS) {
      for (const v of SPOTS) {
        if (dy === 0 && (r.half === 'top' && v <= 0.5 || r.half === 'bottom' && v >= 0.5)) continue
        const p = dx ? new Vec3(Math.max(cell.x, n.x), cell.y + v, cell.z + u)
          : dy ? new Vec3(cell.x + u, Math.max(cell.y, n.y), cell.z + v)
            : new Vec3(cell.x + u, cell.y + v, Math.max(cell.z, n.z))
        if (p.distanceTo(eye) > REACH) continue
        if (r.look && !(r.lookOnlyOn && !r.lookOnlyOn.includes(side)) && lookDir(eye, p, vertical) !== r.look) continue
        const hit = ray(bot, eye, p.minus(eye).scaled(1.02).plus(eye), ghost)
        if (!hit || hit.x !== n.x || hit.y !== n.y || hit.z !== n.z || hit.face !== OPPOSITE[side]) continue
        return { ref: n, face: new Vec3(-dx, -dy, -dz), point: hit.point, use: USABLE.test(i.name) }
      }
    }
  }
  return null
}

// What to hit from here to get rid of a block: the block itself, or a plant or
// snow that covers it. Null when it is out of reach or behind something.
export function aimDig(bot, c, feet, ghost) {
  const eye = new Vec3(feet.x, feet.y + EYE, feet.z)
  const mid = new Vec3(c.x + 0.5, c.y + 0.5, c.z + 0.5)
  if (eye.distanceTo(mid) > REACH + 0.9) return null
  for (const [dx, dy, dz] of [[0, 0, 0], [0, 0.4, 0], [0.4, 0, 0], [-0.4, 0, 0], [0, 0, 0.4], [0, 0, -0.4], [0, -0.4, 0]]) {
    const hit = ray(bot, eye, mid.offset(dx, dy, dz), ghost)
    if (!hit || hit.point.distanceTo(eye) > REACH) continue
    if (hit.x === c.x && hit.y === c.y && hit.z === c.z) return hit
    if (!infoAt(bot, hit.x, hit.y, hit.z).solid && !ghost?.has(key(hit.x, hit.y, hit.z))) return hit // our own pillar is no plant
  }
  return null
}

// Would a block here overlap a body standing at `feet`?
function touches(feet, c) {
  return c.x < feet.x + 0.31 && c.x + 1 > feet.x - 0.31 && c.z < feet.z + 0.31 && c.z + 1 > feet.z - 0.31 && c.y < feet.y + 1.81 && c.y + 1 > feet.y + 0.01
}

// Would looking at this point look an enderman in the eyes?
export function staresAtEnderman(bot, point) {
  const eye = bot.entity.position.offset(0, EYE, 0)
  const dir = point.minus(eye).normalize()
  return Object.values(bot.entities).some((e) => {
    if (e.name !== 'enderman') return false
    const to = e.position.offset(0, 2.55, 0).minus(eye)
    const d = to.norm()
    return d < 64 && dir.dot(to.scaled(1 / d)) > 1 - 0.05 / d // the game uses 0.025
  })
}

// Hold an item. Throws when the inventory has none.
export async function hold(bot, name) {
  if (bot.heldItem?.name === name) return
  const item = bot.inventory.items().find((i) => i.name === name)
  if (!item) throw new Error(`no ${name} left`)
  // equip can wait for ever when the server closes a window in between
  let t
  await Promise.race([bot.equip(item, 'hand'), new Promise((r) => { t = setTimeout(r, 3000) })]).finally(() => clearTimeout(t))
  if (bot.heldItem?.name !== name) throw new Error(`could not take ${name} in hand`)
}

// Click. Throws when the server refuses. The state is checked by the caller.
let lastPlace = 0
export async function put(bot, cell, item, at) {
  bot.handBusy = true
  let sneaking = false
  try {
    await hold(bot, item)
    if (at.use) { bot.setControlState('sneak', true); sneaking = true }
    await bot.lookAt(at.point, true)
    // The server takes the facing from the last look packet: let it go out
    // first. A held mouse button places every 4 ticks, never faster.
    await tick(bot, Math.max(1, Math.ceil((200 - (Date.now() - lastPlace)) / 50)) + (sneaking ? 2 : 0))
    const had = bot.heldItem?.count ?? 0
    lastPlace = Date.now()
    const ref = bot.blockAt(new Vec3(at.ref.x, at.ref.y, at.ref.z))
    await bot._placeBlockWithOptions(ref, at.face, { delta: at.point.minus(ref.position), forceLook: 'ignore', swingArm: 'right' })
    // The last item of a stack leaves the hand one update later.
    for (let i = 0; i < 10 && had === 1 && bot.heldItem?.name === item; i++) await tick(bot)
  } finally {
    if (sneaking) { bot.setControlState('sneak', false); await tick(bot, 2) }
    bot.handBusy = false
  }
}

export { itemOf }
