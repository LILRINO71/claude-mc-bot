// Building tests on natural ground. Everything is checked on the server over
// RCON: each cell of the plan with its block states, what else changed around
// the building (forgotten scaffolding), where the bot stands, and its deaths.
// The land is copied before each build and put back afterwards.
// Prints one JSON REPORT line at the end.
//
// Usage: MC_PORT=25571 node test/build.js        (all scenarios)
//        ONLY=house,tower  scenarios whose name starts with one of these
//        RUN=1             use the next set of spots (0, 1 or 2)
//        SPOT=1500,-400    use this spot instead
//        NAME=Build2 CONTROL=3201   a second run beside the first
//        KEEP=1            leave the buildings standing
//        VERBOSE=1         show the bot's own log lines

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { cmd, closeRcon, startBot, sleep } from './lib.js'
import { design } from '../src/lib/build/designs.js'
import { THROWAWAY } from '../src/lib/mobility/movements.js'
import { parsePlan, rotate, needs, size, FAMILIES } from '../src/lib/build/plan.js'

if (!process.env.MC_PORT) { console.error('Set MC_PORT to the test server to use, for example 25571.'); process.exit(2) }
const registry = createRequire(import.meta.url)('minecraft-data')('1.21.11')
const NAME = process.env.NAME ?? 'Build1'
const RUN = Number(process.env.RUN ?? 0)
const ONLY = process.env.ONLY?.split(',')
const DEATHS = `bd_${NAME}`.slice(0, 16)
// Natural places on this seed, three for each scenario (RUN picks one). They
// are far enough apart for two test programs to run side by side.
const SPOTS = {
  orient: [[-2600, 500], [-4400, -500], [-2500, 1500]],
  house_flat: [[-5500, 500], [-3500, 500], [-2400, 1500]],
  house_slope: [[-4000, 0], [-4500, -500], [-4000, 100]],
  tower: [[-3400, 500], [-5500, -500], [-3100, 1000]],
  wall: [[-2500, 500], [-4000, -100], [-5500, 400]],
  custom: [[-3900, 0], [-5600, -500], [-4400, -500]],
  interrupted: [[-2600, 500], [-3000, 1000], [-2400, 500]],
  zombie: [[-2500, 400], [-5400, -500], [-2500, 1500]],
  missing: [[-2400, 1500], [-5500, 500], [-3500, 500]],
  from_scratch: [[-4500, -600], [-4100, 0], [-4600, -500]],
}
const SNAP = path.join(os.tmpdir(), `mc-build-test-${NAME}.json`)
const report = {}
const bot = startBot({ name: NAME, control: Number(process.env.CONTROL ?? 3200) })
// The server mixes up RCON replies when two test programs ask at once. So ask
// until two replies in a row are the same and look like an answer.
async function ask(c, like) {
  let last = null
  for (let i = 0; i < 40; i++) {
    const r = await cmd(c)
    if (like.test(r) && r === last) return r
    last = like.test(r) ? r : null
    if (i > 10) await sleep(50)
  }
  throw new Error(`no steady answer to: ${c}`)
}
const test = async (c) => /passed/i.test(await ask(`execute if ${c}`, /^Test (passed|failed)/))

async function scenario(name, fn) {
  if (ONLY && !ONLY.some((o) => name.startsWith(o))) return
  const spot = process.env.SPOT?.split(',').map(Number) ?? SPOTS[name][RUN % 3]
  const t0 = Date.now()
  let snap
  try {
    const at = await goToSpot(...spot)
    snap = await snapshot(at)
    report[name] = { ...(await fn(at, snap)), spot: `${at.x} ${at.y} ${at.z}` }
  } catch (err) {
    report[name] = { pass: false, error: err.message, spot: spot.join(' ') }
  }
  await bot.act('stop').catch(() => {})
  if (snap && !process.env.KEEP) await restore(snap).catch((e) => console.log(`restore: ${e.message}`))
  report[name].testSeconds = Math.round((Date.now() - t0) / 1000)
  console.log(name, JSON.stringify(report[name]))
}

// ---------- server side ----------

async function pos() {
  for (let i = 0; i < 20; i++) {
    const m = (await cmd(`data get entity ${NAME} Pos`)).match(/Build\S* has .*\[(-?[\d.E-]+)d, (-?[\d.E-]+)d, (-?[\d.E-]+)d\]/)
    if (m) return { x: +m[1], y: +m[2], z: +m[3] }
    await sleep(300)
  }
  throw new Error(`no position for ${NAME}`)
}
const deaths = async () => Number((await ask(`scoreboard players get ${NAME} ${DEATHS}`, new RegExp(`^${NAME} has`))).match(/has (-?\d+)/)[1])

// Height of the surface at x z (feet level), asked from the server.
async function surface(x, z) {
  await cmd(`execute positioned ${x} 0 ${z} positioned over motion_blocking_no_leaves run summon marker ~ ~ ~ {Tags:["${NAME}"]}`)
  const y = Number((await ask(`data get entity @e[type=marker,tag=${NAME},limit=1] Pos`, /^Marker has/)).match(/, (-?[\d.]+)d,/)[1])
  await cmd(`kill @e[type=marker,tag=${NAME}]`)
  return y
}

async function goToSpot(x, z) {
  await cmd(`gamemode survival ${NAME}`)
  await cmd(`clear ${NAME}`)
  await cmd(`effect clear ${NAME}`)
  await cmd(`effect give ${NAME} slow_falling 10 0 true`)
  await cmd(`forceload add ${x} ${z}`)
  await cmd(`tp ${NAME} ${x} 200 ${z}`)
  await sleep(3000)
  const y = await surface(x, z)
  await cmd(`tp ${NAME} ${x}.5 ${y} ${z}.5`)
  await cmd(`forceload remove ${x} ${z}`)
  await cmd(`effect give ${NAME} instant_health 1 10`)
  await cmd(`effect give ${NAME} saturation 1 20`)
  await cmd(`attribute ${NAME} minecraft:scale base set 1`) // older tests shrank it
  await cmd(`scoreboard objectives add ${DEATHS} deathCount`)
  await cmd(`scoreboard players set ${NAME} ${DEATHS} 0`)
  await sleep(3000)
  const p = await pos()
  if (Math.hypot(p.x - x, p.z - z) > 8) throw new Error(`the bot is not at the spot: ${JSON.stringify(p)}`)
  return { x, y, z }
}

// Copy the land to a place high up beside it, and back. `strict` keeps rivers
// and lava in the copy from flowing at once; without it they poured onto the land.
async function snapshot({ x, y, z }, dy = 75) {
  const s = { x0: x - 21, x1: x + 21, z0: z - 21, z1: z + 21, y0: y - 10, y1: y + 29, dx: 60, dy }
  await copy(s, false)
  fs.writeFileSync(SNAP, JSON.stringify(s)) // a killed run is cleaned up by the next one
  return s
}
async function copy(s, from) {
  for (let y = s.y0; y <= s.y1; y += 10) {
    const a = [s.x0, y, s.z0, s.x1, y + 9, s.z1]
    const b = a.map((v, i) => v + [s.dx, s.dy, 0][i % 3])
    const [src, dst] = from ? [b, a] : [a, b]
    const r = await cmd(`clone ${src.join(' ')} ${dst.slice(0, 3).join(' ')} strict replace force`)
    if (/not loaded|outside|error|too many/i.test(r)) throw new Error(`clone: ${r}`)
  }
}
async function restore(s) {
  await cmd(`effect give ${NAME} slow_falling 30 0 true`)
  await cmd(`tp ${NAME} ${s.x0 + 21} ${s.y1 + 5} ${s.z0 + 21}`)
  const area = `${s.x0} ${s.z0 - 8} ${s.x1 + s.dx + 8} ${s.z1 + 8}`
  await cmd(`forceload add ${area}`)
  await sleep(1500)
  await copy(s, true)
  for (let y = s.y0; y <= s.y1; y += 10) await cmd(`fill ${s.x0 + s.dx} ${y + s.dy} ${s.z0} ${s.x1 + s.dx} ${y + 9 + s.dy} ${s.z1} air strict`)
  // Freezing and the like can still set liquids in the copy off: take away what fell.
  for (let y = s.y1 + 1; y <= s.y1 + s.dy; y += 9) {
    for (const f of ['water', 'lava']) await cmd(`fill ${s.x0 + s.dx - 8} ${y} ${s.z0 - 8} ${s.x1 + s.dx + 8} ${y + 8} ${s.z1 + 8} air replace ${f}[level=8]`)
  }
  await cmd(`kill @e[type=item,x=${s.x0},y=${s.y0},z=${s.z0},dx=42,dy=40,dz=42]`)
  await cmd(`forceload remove ${area}`)
  fs.rmSync(SNAP, { force: true })
}

// Every cell that differs from the copy, found by halving boxes.
async function changes(s) {
  const out = []
  const same = (b) => test(`blocks ${b.join(' ')} ${b[0] + s.dx} ${b[1] + s.dy} ${b[2]} all`)
  const look = async (b) => {
    if (await same(b)) return
    const len = [0, 1, 2].map((i) => b[i + 3] - b[i])
    const i = len.indexOf(Math.max(...len))
    if (!len[i]) { out.push(b.slice(0, 3)); return }
    const mid = b[i] + Math.floor(len[i] / 2)
    const hi = [...b]; const lo = [...b]
    lo[i + 3] = mid
    hi[i] = mid + 1
    await look(lo)
    await look(hi)
  }
  for (let y = s.y0; y <= s.y1; y++) await look([s.x0, y, s.z0, s.x1, y, s.z1])
  return out
}

// Which of the blocks the bot can have carried stands here, if any. (Leaves,
// gravel and reeds change by themselves and are never the bot's.)
async function carriedBlock(x, y, z, given) {
  const names = new Set([...THROWAWAY, ...given.map((i) => (registry.blocksByName[i] ? i : null)).filter(Boolean)])
  for (const n of names) if (await test(`block ${x} ${y} ${z} ${n}`)) return n
  return null
}

// Check the world against plan cells at `o`.
async function check(cells, o, given, snap) {
  const bad = []
  const plan = new Set()
  const { w, d } = size(cells)
  // A site further away than the copy reaches: there we cannot tell natural
  // stone from placed stone, nor find forgotten blocks.
  const beyond = o.x < snap.x0 || o.z < snap.z0 || o.x + w - 1 > snap.x1 || o.z + d - 1 > snap.z1
  for (const c of cells) {
    const at = `${o.x + c.x} ${o.y + c.y} ${o.z + c.z}`
    plan.add(at)
    const state = c.state && Object.keys(c.state).length ? `[${Object.entries(c.state).map(([k, v]) => `${k}=${v}`).join(',')}]` : ''
    const names = c.names ? (c.names.length > 1 ? c.names.filter((n) => given.includes(n)) : c.names) : ['air']
    let ok = false
    for (const n of names) if (await test(`block ${at} minecraft:${n}${state}`)) { ok = true; break }
    // Natural stone already in the right place is a wall of "any stone" too.
    if (!ok && c.names?.length > 1 && !state) for (const n of c.names) if (await test(`block ${at} minecraft:${n}`) && (beyond || await test(`blocks ${at} ${at} ${o.x + c.x + snap.dx} ${o.y + c.y + snap.dy} ${o.z + c.z} all`))) { ok = true; break }
    if (!ok) bad.push(`${c.item ?? 'air'}${state} ${at}`)
  }
  // Anything new outside the plan is forgotten scaffolding; holes under the
  // floor may be filled, and digging dirt for scaffolds leaves air.
  const extra = []
  const wayUp = []
  for (const [x, y, z] of await changes(snap)) {
    if (plan.has(`${x} ${y} ${z}`)) continue
    if (y < o.y && x >= o.x && x < o.x + w && z >= o.z && z < o.z + d) continue
    if (!await test(`block ${x + snap.dx} ${y + snap.dy} ${z} #minecraft:replaceable`) || await test(`block ${x} ${y} ${z} #minecraft:replaceable`)) continue
    const name = await carriedBlock(x, y, z, given)
    // The way up a cliff to the site may stay, out of reach below the floor.
    if (name) (y < o.y - 3 ? wayUp : extra).push(`${name} ${x} ${y} ${z}`)
  }
  return { cells: cells.length, bad: bad.length, badFirst: bad.slice(0, 5), scaffoldLeft: extra.length, scaffoldFirst: extra.slice(0, 5), ...(wayUp.length && { wayUp: wayUp.length }), ...(beyond && { leftoversNotChecked: true }) }
}
// The server finds every cell right, and the bot's own report agrees.
const clean = (c, r) => c.bad === 0 && c.scaffoldLeft === 0 && r.result.wrong === 0 && r.result.missing === 0

// ---------- the bot ----------

let seq = 0
async function drain() {
  const ev = await bot.api(`/events?since=${seq}`)
  if (ev.length) seq = ev.at(-1).seq
  return ev
}
// Start an action and wait for its task to end.
async function run(action, args, seconds = 300) {
  await drain()
  const r = await bot.act(action, args)
  if (!r.ok) return { ok: false, error: r.error }
  if (!String(r.result).startsWith('started ')) return { ok: true, result: r.result }
  return wait(String(r.result).slice(8), seconds)
}
async function wait(name, seconds) {
  const end = Date.now() + seconds * 1000
  while (Date.now() < end) {
    await sleep(500)
    for (const e of await drain()) {
      if (e.kind !== 'task') continue
      if (e.text.startsWith(`done: ${name}`)) {
        const text = e.text.slice(`done: ${name}`.length).trim().replace(/^\((.*)\)$/s, '$1')
        try { return { ok: true, result: JSON.parse(text) } } catch { return { ok: true, result: text } }
      }
      if (e.text.startsWith(`failed: ${name}`)) return { ok: false, error: e.text }
    }
  }
  await bot.act('stop')
  return { ok: false, error: `${name} took longer than ${seconds} s` }
}
async function give(items) {
  for (const [name, n] of Object.entries(items)) {
    for (let left = n; left > 0; left -= 64) await cmd(`give ${NAME} minecraft:${name} ${Math.min(64, left)}`)
  }
  await sleep(500)
}
// The exact items for a plan, with one member chosen for every family, plus
// tools and scaffold blocks of a kind that is not found in nature here.
const MEMBER = { planks: 'spruce_planks', log: 'spruce_log', stairs: 'spruce_stairs', door: 'spruce_door', any_stone: 'cobblestone', glass_pane: 'glass_pane', bed: 'red_bed', fence: 'oak_fence' }
function kit(cells, extra = 4) {
  const items = { netherrack: 40, iron_pickaxe: 1, iron_axe: 1, iron_shovel: 1, iron_sword: 1, cooked_beef: 16 }
  for (const [item, n] of Object.entries(needs(cells))) items[MEMBER[item] ?? item] = n + (n > 4 ? extra : 0)
  return items
}
const plan = (name, args, extra = () => false) => rotate(design(name, args, registry, extra).cells, args.facing ?? 'south')

// Through the door into the middle and out again, seen by the server.
async function inAndOut(o, cells, inside, front) {
  const { w, d } = size(cells)
  const start = [o.x + front[0], 0, o.z + front[1]]
  start[1] = await surface(start[0], start[2])
  const goal = { x: o.x + inside[0], y: o.y + 1, z: o.z + inside[1] }
  const at = async (g) => { const p = await pos(); return Math.hypot(p.x - g.x - 0.5, p.z - g.z - 0.5) < 0.6 && Math.abs(p.y - g.y) < 0.7 }
  const out = { x: start[0], y: start[1], z: start[2] }
  const a = await run('walk', out, 40)
  const r = { out0: await at(out) }
  const b = await run('walk', goal, 40)
  r.in = await at(goal)
  const c = await run('walk', out, 40)
  r.out = await at(out)
  if (!(r.out0 && r.in && r.out)) r.why = [a, b, c].map((q) => q.error ?? q.result)
  r.ok = r.in && r.out
  return r
}

const brief = (r) => (r.ok ? { placed: r.result.placed, wrong: r.result.wrong, missing: r.result.missing, seconds: r.result.seconds, origin: Object.values(r.result.origin ?? {}).join(' ') } : { error: r.error })

// ---------- scenarios ----------

async function house(at, snap, args, name = 'house') {
  const furniture = (i) => ['bed', 'chest', 'furnace', 'crafting_table'].includes(i) || /_bed$/.test(i)
  const cells = plan(name, args, furniture)
  const items = kit(cells)
  await give(items)
  const r = await run('build', { design: name, at: { x: at.x, z: at.z }, ...args }, 600)
  if (!r.ok) return { pass: false, ...brief(r), deaths: await deaths() }
  const c = await check(cells, r.result.origin, Object.keys(items), snap)
  const { w, d } = size(cells)
  // the door side tells where the inside and the front are
  const f = args.facing ?? 'south'
  const inside = { south: [(w - 1) / 2, 2], north: [(w - 1) / 2, d - 3], east: [2, (d - 1) / 2], west: [w - 3, (d - 1) / 2] }[f]
  const front = { south: [(w - 1) / 2, d + 1], north: [(w - 1) / 2, -2], east: [w + 1, (d - 1) / 2], west: [-2, (d - 1) / 2] }[f]
  const walk = await inAndOut(r.result.origin, cells, inside.map(Math.floor), front.map(Math.floor))
  const died = await deaths()
  return { pass: clean(c, r) && walk.ok && died === 0, ...brief(r), ...c, walk, deaths: died }
}

try {
  await bot.waitConnected()
  await cmd('time set day')
  if (fs.existsSync(SNAP)) {
    const s = JSON.parse(fs.readFileSync(SNAP))
    await goToSpot(s.x0 + 21, s.z0 + 21)
    await restore(s)
  }

  // What each oriented block looks like on the server after a click. This is
  // where the rules in src/lib/build/place.js come from.
  await scenario('orient', async (at, snap) => {
    const blocks = []
    let x = 0
    const post = (px, pz) => { for (let y = 0; y < 2; y++) blocks.push({ x: px, y, z: pz, block: 'cobblestone' }) }
    for (const facing of ['north', 'south', 'east', 'west']) {
      blocks.push({ x, y: 0, z: 0, block: 'oak_stairs', facing, half: 'bottom' })
      post(x, 3)
      blocks.push({ x: x + 1, y: 1, z: 3, block: 'oak_stairs', facing, half: 'top' })
      blocks.push({ x, y: 0, z: 6, block: 'chest', facing })
      blocks.push({ x, y: 0, z: 9, block: 'furnace', facing })
      const [dx, dz] = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }[facing]
      post(x, 12)
      blocks.push({ x: x + dx, y: 1, z: 12 + dz, block: 'torch', facing })
      post(x, 16)
      blocks.push({ x: x + dx, y: 1, z: 16 + dz, block: 'ladder', facing })
      blocks.push({ x: x + dx, y: 0, z: 16 + dz, block: 'oak_trapdoor', facing, half: 'bottom' })
      blocks.push({ x, y: 0, z: 20, block: 'oak_fence_gate', facing })
      x += 4
    }
    for (const [i, axis] of ['x', 'y', 'z'].entries()) blocks.push({ x: 17, y: 0, z: i * 4, block: 'oak_log', axis })
    blocks.push({ x: 17, y: 0, z: 12, block: 'oak_slab', type: 'bottom' }, { x: 17, y: 0, z: 14, block: 'stone' }, { x: 18, y: 0, z: 14, block: 'oak_slab', type: 'top' })
    blocks.push({ x: 17, y: 0, z: 17, block: 'red_bed', facing: 'east' }, { x: 17, y: 0, z: 20, block: 'oak_door', facing: 'west' })
    const cells = parsePlan({ blocks }, registry)
    const items = kit(cells)
    await give(items)
    const r = await run('build_plan', { blocks, at: { x: at.x, z: at.z } }, 600)
    if (!r.ok) return { pass: false, ...brief(r) }
    const c = await check(cells, r.result.origin, Object.keys(items), snap)
    return { pass: clean(c, r), ...brief(r), ...c, deaths: await deaths() }
  })

  await scenario('house_flat', (at, snap) => house(at, snap, { facing: ['south', 'east', 'north', 'west'][RUN % 4] }))
  await scenario('house_slope', (at, snap) => house(at, snap, { width: 7, depth: 7, facing: ['west', 'north', 'east', 'south'][RUN % 4] }))
  await scenario('tower', (at, snap) => house(at, snap, { height: 8 }, 'tower'))

  await scenario('wall', async (at, snap) => {
    const args = { width: 14, height: 4, facing: RUN % 2 ? 'east' : 'south' }
    const cells = plan('wall', args)
    const items = kit(cells)
    await give(items)
    const order = { design: 'wall', at: { x: at.x, z: at.z }, ...args }
    const r = await run('build', order, 400)
    if (!r.ok) return { pass: false, ...brief(r) }
    const c = await check(cells, r.result.origin, Object.keys(items), snap)
    // One wrong block and one hole: the same order repairs both.
    const o = r.result.origin
    for (const [i, b] of [[5, 'gold_block'], [cells.length - 5, 'air']]) await cmd(`setblock ${o.x + cells[i].x} ${o.y + cells[i].y} ${o.z + cells[i].z} ${b}`)
    const again = await run('build', order, 100)
    const repaired = again.ok && again.result.placed >= 2 && clean(await check(cells, o, Object.keys(items), snap), again)
    return { pass: clean(c, r) && repaired && (await deaths()) === 0, repaired, ...brief(r), ...c, deaths: await deaths() }
  })

  // A plan as Claude would write it: an open pavilion with beams in both
  // directions, a rim of stairs, torches on posts and a hanging lantern. The
  // expected blocks are read from the plan text here, not by the bot's parser.
  await scenario('custom', async (at, snap) => {
    const layers = [
      ['#######', '#######', '#######', '#######', '#######'],
      ['P.....P', '.......', 'e.....w', '.......', 'P.....P'],
      ['PE...WP', '.......', '...L...', '.......', 'PE...WP'],
      ['PXXXXXP', 'Z.....Z', 'ZXXXXXZ', 'Z.....Z', 'PXXXXXP'],
      ['nnnnnnn', '>=====<', '>=====<', '>=====<', 'sssssss'],
    ]
    const k = {
      '#': 'cobblestone', P: 'oak_log[axis=y]', X: 'oak_log[axis=x]', Z: 'spruce_log[axis=z]', '=': 'oak_slab[type=top]',
      e: 'oak_stairs[facing=west,half=bottom]', w: 'oak_stairs[facing=east,half=bottom]', L: 'lantern[hanging=true]',
      E: 'wall_torch[facing=east]', W: 'wall_torch[facing=west]',
      n: 'oak_stairs[facing=south,half=bottom]', s: 'oak_stairs[facing=north,half=bottom]', '>': 'oak_stairs[facing=east,half=top]', '<': 'oak_stairs[facing=west,half=top]',
    }
    const cells = layers.flatMap((rows, y) => rows.flatMap((row, z) => [...row].map((ch, x) => {
      const [, name, st] = (k[ch] ?? 'air').match(/^(\w+)(?:\[(.*)\])?$/)
      return { x, y, z, names: ch === '.' ? null : [name], item: name, state: Object.fromEntries((st ?? '').split(',').filter(Boolean).map((q) => q.split('='))) }
    })))
    const items = kit(parsePlan({ layers, key: k }, registry))
    await give(items)
    const r = await run('build_plan', { layers, key: k, at: { x: at.x, z: at.z } }, 600)
    if (!r.ok) return { pass: false, ...brief(r), deaths: await deaths() }
    const c = await check(cells, r.result.origin, Object.keys(items), snap)
    return { pass: clean(c, r) && (await deaths()) === 0, ...brief(r), ...c, deaths: await deaths() }
  })

  // Stop in the middle, walk off, give the same order again.
  await scenario('interrupted', async (at, snap) => {
    const args = { design: 'house', at: { x: at.x, z: at.z }, facing: 'north' }
    const cells = plan('house', args)
    const items = kit(cells)
    await give(items)
    await drain()
    const s = await bot.act('build', args)
    if (!s.ok) return { pass: false, error: s.error }
    await sleep(45000)
    const t0 = Date.now()
    await bot.act('stop')
    // Stopped means: one second later the inventory no longer changes.
    const carried = async () => (await cmd(`clear ${NAME} * 0`)).match(/(\d+)/)?.[1]
    await sleep(1000)
    const n1 = await carried()
    await sleep(2500)
    const stopped = n1 === await carried()
    const halfway = (await bot.act('build_materials', args)).result
    await run('goto', { x: at.x + 25, z: at.z, range: 4 }, 60)
    const r = await run('build', args, 600)
    if (!r.ok) return { pass: false, ...brief(r), halfway, deaths: await deaths() }
    const c = await check(cells, r.result.origin, Object.keys(items), snap)
    const total = Object.values(needs(cells)).reduce((a, b) => a + b, 0)
    const leftThen = Object.values(halfway.need).reduce((a, b) => a + b, 0)
    return { pass: clean(c, r) && stopped && leftThen > 10 && leftThen < total && (await deaths()) === 0, stopped, blocks: total, leftAtStop: leftThen, ...brief(r), ...c, totalSeconds: Math.round((Date.now() - t0) / 1000), deaths: await deaths() }
  })

  // Two zombies with helmets (they do not burn) come while it builds.
  await scenario('zombie', async (at, snap) => {
    const args = { design: 'house', at: { x: at.x, z: at.z }, facing: 'south' }
    const cells = plan('house', args)
    const items = kit(cells)
    await give(items)
    const tag = `z_${NAME}`
    const zombies = async () => Number((await ask(`execute if entity @e[type=zombie,tag=${tag}]`, /^Test/)).match(/: (\d+)/)?.[1] ?? 0)
    const spawned = []
    const attack = async (ms) => {
      await sleep(ms)
      const p = await pos()
      const [x, z] = [Math.floor(p.x) + 7, Math.floor(p.z) + 7]
      await cmd(`summon zombie ${x} ${await surface(x, z)} ${z} {Tags:["${tag}"],PersistenceRequired:1b,equipment:{head:{id:"minecraft:iron_helmet",count:1}}}`)
      spawned.push(await zombies())
    }
    const waves = [attack(20000), attack(60000)]
    const r = await run('build', args, 600)
    await Promise.all(waves)
    const alive = await zombies()
    await cmd(`kill @e[type=zombie,tag=${tag}]`)
    if (!r.ok) return { pass: false, ...brief(r), spawned, alive, deaths: await deaths() }
    const c = await check(cells, r.result.origin, Object.keys(items), snap)
    return { pass: clean(c, r) && alive === 0 && spawned.every((n) => n > 0) && (await deaths()) === 0, spawned, alive, ...brief(r), ...c, deaths: await deaths() }
  })

  await scenario('missing', async (at, snap) => {
    await give({ oak_planks: 20, dirt: 10 })
    const args = { design: 'house', at: { x: at.x, z: at.z } }
    const m = (await bot.act('build_materials', args)).result
    const r = await run('build', args, 60)
    const bad = await run('build_plan', { layers: [['#?']], key: { '#': 'oak_stair' } }, 60)
    const changed = (await changes(snap)).length
    const total = needs(plan('house', args))
    return { pass: !r.ok && /missing materials/.test(r.error) && m.missing.planks === total.planks - 20 && m.missing.door === 1 && !bad.ok && /did you mean oak_stairs/.test(bad.error) && /"\?" is not in the key/.test(bad.error), error: r.error, planError: bad.error, materials: m, changed }
  })

  // From nothing but tools: wood, stone, charcoal, crafting, house.
  await scenario('from_scratch', async (at, snap) => {
    const t0 = Date.now()
    await give({ iron_axe: 1, iron_pickaxe: 1, iron_shovel: 1, iron_sword: 1 })
    const args = { design: 'house', width: 5, depth: 5, roof: 'stepped', window: 'fence' }
    const steps = []
    const step = async (action, a, seconds) => {
      const t = Date.now()
      const r = await run(action, a, seconds)
      steps.push(`${action} ${Object.values(a).join(' ')}: ${r.ok ? 'ok' : r.error}, ${Math.round((Date.now() - t) / 1000)} s`.slice(0, 160))
      return r
    }
    const missing = async () => (await bot.act('build_materials', args)).result.missing
    const items = async () => (await bot.state()).inventory.map((i) => i.match(/^(.*)x(\d+)$/)).map((m) => [m[1], Number(m[2])])
    const total = async (re) => (await items()).filter(([n]) => re.test(n)).reduce((a, [, n]) => a + n, 0)
    const LOGS = 46 // 12 for the corners, the rest for planks, table, door, fences, charcoal
    await step('mine', { block: 'stone', count: 19 }, 240)
    for (let i = 0; i < 4 && await total(/_log$/) * 4 + await total(/_planks$/) < 4 * LOGS; i++) await step('gather_wood', { count: LOGS - Math.floor((await total(/_log$/) * 4 + await total(/_planks$/)) / 4) }, 400)
    for (let i = 0; i < 3 && !await total(/^torch$/); i++) {
      if (!await total(/^(char)?coal$/)) await step('smelt', { item: 'charcoal', count: 1 }, 120)
      await step('craft', { item: 'torch', count: 1 }, 60)
    }
    // crafted parts in the wood there is most of
    const most = (await items()).filter(([n]) => /_log$/.test(n)).sort((a, b) => b[1] - a[1])[0]?.[0].replace('_log', '') ?? 'oak'
    await step('craft', { item: `${most}_door`, count: 1 }, 90)
    await step('craft', { item: `${most}_fence`, count: 3 }, 90)
    // Planks from the logs the corners do not need. A craft call that fails may
    // still have used up logs, so look again each time and fetch more wood.
    for (let i = 0; i < 12; i++) {
      const { need, missing: lack } = (await bot.act('build_materials', args)).result
      if (!lack.planks && !lack.log) break
      const spare = await total(/_log$/) - need.log
      if (spare < 1) { await step('gather_wood', { count: 8 }, 200); continue }
      const log = (await items()).filter(([n]) => /_log$/.test(n)).sort((a, b) => b[1] - a[1])[0]
      await step('craft', { item: log[0].replace('_log', '_planks'), count: Math.min(lack.planks, spare * 4, log[1] * 4) }, 240)
    }
    const m = await missing()
    const gathered = Math.round((Date.now() - t0) / 1000)
    const p = await pos()
    // it may have walked far for wood: copy the land where it will build
    const here = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
    const snap2 = await snapshot(here, 125) // above the first copy, not over it
    const r = await run('build', args, 600)
    const given = Object.values(FAMILIES).flat()
    if (!r.ok) return { pass: false, gathered, steps, missing: m, ...brief(r), deaths: await deaths() }
    const has = (i) => !!r.result.furniture?.includes(/_bed$/.test(i) ? 'bed' : i)
    const cells = plan('house', args, has)
    const c = await check(cells, r.result.origin, given, snap2)
    const walk = await inAndOut(r.result.origin, cells, [2, 2], [2, 6])
    const total2 = Math.round((Date.now() - t0) / 1000)
    if (!process.env.KEEP) await restore(snap2)
    return { pass: clean(c, r) && walk.ok && total2 <= 900 && (await deaths()) === 0, gathered, totalSeconds: total2, steps, ...brief(r), ...c, walk, deaths: await deaths() }
  })
} finally {
  console.log('REPORT ' + JSON.stringify(report))
  bot.kill()
  await cmd(`kick ${NAME} test done`).catch(() => {})
  await closeRcon()
  process.exit(0)
}
