// Building skill. See docs/BUILDING.md.
//   build           {design, at?, ...}       house, tower or wall, with sizes
//   build_plan      {layers, key | blocks}   anything Claude designs
//   build_materials {same args}              what is needed and what is missing
//   walk            {x, y, z}                go through doors and up ladders

import { Vec3 } from 'vec3'
import { Abort, check, sleep, waitCombat, watchMobs } from '../lib/survival/core.js'
import { THROWAWAY } from '../lib/mobility/movements.js'
import { parsePlan, rotate, needs, shareOut, size, matches, FAMILIES } from '../lib/build/plan.js'
import { design, DESIGN_NAMES } from '../lib/build/designs.js'
import { pickSite, rim } from '../lib/build/site.js'
import { Builder } from '../lib/build/engine.js'
import { goNear, climbOut, getDirt } from '../lib/build/prep.js'
import { infoAt, walkTo } from '../lib/build/walk.js'

// Where each build went, so that the same call again finds it and goes on.
const sites = new Map()

export function install(bot, log) {
  const A = bot.actions

  // Run fn(S) as the current task, with the context the survival helpers want.
  // The old task may still be in the middle of a block: wait for it.
  let running = Promise.resolve()
  const task = (name, fn) => A.startTask(name, async (t) => {
    const before = running
    let ended
    running = new Promise((resolve) => { ended = resolve })
    await Promise.race([before, new Promise((r) => setTimeout(r, 8000))])
    const S = ready({ bot, log, task: t, placed: [], bad: new Set() })
    const stopWatch = watchMobs(S)
    const moves = bot.pathfinder.movements
    try {
      return await fn(S)
    } catch (err) {
      if (err instanceof Abort || t.aborted) return 'aborted'
      throw err
    } finally {
      stopWatch()
      if (A.task === t || !A.task) {
        bot.handBusy = false
        bot.pathfinder.setGoal(null)
        bot.pathfinder.setMovements(moves)
        bot.clearControlStates()
      }
      ended()
    }
  })

  const ready = (S) => Object.assign(S, {
    calm: () => waitCombat(S, 20000),
    goNear: (plan) => goNear(S, plan),
    climbOut: (plan, been) => climbOut(S, plan, been),
    getDirt: (plan, n) => getDirt(S, plan, n),
  })
  // Build as a part of another task: on top of its context, so that it stops with it.
  bot.raise = async (S, a) => JSON.parse(await start(a, ready(Object.assign(Object.create(S), { litter: [] }))))

  bot.buildNeeds = (a) => materials(read(a))

  const carried = () => {
    const have = {}
    for (const i of bot.inventory.items()) have[i.name] = (have[i.name] ?? 0) + i.count
    return have
  }

  // Args -> { name, id, cells, sunk, origin? }. Throws on bad input.
  function read(a) {
    const custom = a.layers || a.blocks
    if (!custom && !a.design) throw new Error(`give a design (${DESIGN_NAMES.join(', ')}) or a plan (layers + key, or blocks)`)
    const { partial, origin, ...rest } = a
    const id = `${bot.game.dimension} ${JSON.stringify(rest)}`
    const known = sites.get(id)
    const at = xyz(origin, 'origin') ?? known?.origin
    // On a second call the furniture may already stand in the house.
    const has = (n) => (carried()[n] ?? 0) > 0 || known?.furniture.has(n)
    const made = custom ? { cells: parsePlan(a, bot.registry), sunk: a.sunk === true } : design(a.design, a, bot.registry, has)
    const furniture = new Set(made.cells.filter((c) => /bed|chest|furnace|crafting_table/.test(c.item)).flatMap((c) => c.names))
    return { name: a.name ?? a.design ?? 'plan', id, cells: rotate(made.cells, a.facing ?? 'south'), sunk: made.sunk, origin: at, furniture }
  }

  function xyz(v, what) {
    if (v === undefined || v === null) return null
    const [x, y, z] = Array.isArray(v) ? (v.length === 2 ? [v[0], undefined, v[1]] : v) : [v.x, v.y, v.z]
    if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(z)) || what === 'origin' && !Number.isFinite(Number(y))) throw new Error(`${what} must be {x, y, z}`)
    return { x: Math.floor(x), y: y === undefined ? undefined : Math.floor(y), z: Math.floor(z) }
  }

  // Is the ground of the site loaded? What is not reads as air.
  const loaded = (p) => p.cells.every((c) => bot.world.getColumnAt(new Vec3(p.origin.x + c.x, 0, p.origin.z + c.z)))

  // What the plan still needs against what we carry.
  function materials(p) {
    const todo = p.origin ? p.cells.filter((c) => !matches(c, infoAt(bot, p.origin.x + c.x, p.origin.y + c.y, p.origin.z + c.z))) : p.cells
    const need = needs(todo)
    const have = carried()
    const { missing, left } = shareOut(need, have)
    const spare = THROWAWAY.reduce((s, n) => s + (left[n] ?? 0), 0)
    const h = size(p.cells).h
    return { need, missing, scaffold: { need: h > 2 ? h + 6 : 2, carried: spare }, ...(p.origin && !loaded(p) && { note: 'the site is too far away to see what stands there already' }) }
  }

  const list = (o) => Object.entries(o).map(([k, n]) => `${n} ${k}${FAMILIES[k] ? ' (any kind)' : ''}`).join(', ')

  function start(a, inside = null) {
    const p = read(a)
    const at = xyz(a.at, 'at')
    const enough = () => {
      const { missing } = materials(p)
      if (Object.keys(missing).length && !a.partial) throw new Error(`missing materials: ${list(missing)}. Gather them first, or pass partial: true`)
    }
    const away = p.origin && !loaded(p) // what is left to build shows only when we are there
    if (!away) enough()
    const run = async (S) => {
      const t0 = Date.now()
      const { w, d, h } = size(p.cells)
      const wanted = new Set(p.cells.flatMap((c) => c.names ?? []))
      S.spare = THROWAWAY.filter((n) => !wanted.has(n)) // never climb with the blocks of the plan
      S.wanted = wanted
      S.litter = []
      const near = p.origin ?? at
      if (near) {
        const c = p.origin ? { x: near.x + w / 2, z: near.z + d / 2 } : near
        const far = Math.hypot(bot.entity.position.x - c.x, bot.entity.position.z - c.z)
        if (far > 24) await goNear(S, { x0: c.x - w / 2, x1: c.x + w / 2, z0: c.z - d / 2, z1: c.z + d / 2, ...(p.origin && { y0: near.y, y1: near.y + h }) })
      }
      if (away) {
        for (let i = 0; i < 50 && !loaded(p); i++) { check(S); await sleep(200) }
        enough()
      }
      if (!p.origin) {
        const me = bot.entity.position
        const about = at ?? { x: me.x, z: me.z }
        const look = (radius) => pickSite(bot, p.cells, about, { radius, sunk: p.sunk, stop: () => check(S), extra: a.siteCost })
        // Near first. Without a radius from the caller, wider when there is
        // nothing level or the door would open onto a drop or a bank.
        let s = null
        try { s = await look(Number(a.radius ?? (a.siteCost ? 20 : at ? 6 : 14))) } catch (err) { if (a.radius !== undefined || err instanceof Abort) throw err }
        if (!s || !s.way && a.radius === undefined) s = await look(40).catch((err) => { if (s && !(err instanceof Abort)) return s; throw err })
        p.origin = { x: s.x, y: s.y, z: s.z }
        sites.set(p.id, { origin: p.origin, furniture: p.furniture })
        log('build', `site for ${p.name} (${w}x${d}x${h}): origin ${s.x} ${s.y} ${s.z}, ${s.perColumn.toFixed(1)} blocks to move per column`)
      }
      const b = new Builder(S, [...p.cells, ...rim(bot, p.cells, p.origin, p.sunk)], p.origin)
      const m = materials(p).scaffold
      const { puts } = b.left()
      const short = m.need + puts.filter((c) => c.fill).length - m.carried
      if (short > 0 && puts.length) {
        // Much can be built without scaffolds. The builder asks again when it needs one.
        try { await getDirt(S, b.plan, Math.min(short, 64)) } catch (err) { if (err instanceof Abort) throw err; log('build', err.message) }
      }
      const r = await b.run()
      return JSON.stringify({ ...r, seconds: Math.round((Date.now() - t0) / 1000), origin: p.origin, ...(p.furniture.size && { furniture: [...new Set(p.cells.filter((c) => c.names?.some((n) => p.furniture.has(n))).map((c) => c.item))] }) })
    }
    return inside ? run(inside) : task(`build ${p.name}`, run)
  }

  A.register('build', 'Build a ready-made design, about where you say (it looks for level ground nearby). Calling it again with the same args goes on with the same building and repairs it. Returns {placed, wrong, missing, seconds, origin}. args: {design: house|tower|wall, at?: {x, z}, facing?: side of the door, default south, width?, depth?, height?, material?: wall block or family (planks, any_stone, cobblestone...), window?: glass_pane|fence|none, roof?: stairs|stepped, radius?: how far from at it may look for level ground, default 6 and then 40, partial?: build with what is carried, origin?: {x, y, z} exact corner from an earlier result}',
    (a) => start(a))
  A.register('build_plan', 'Build your own design. args: {layers: [["###","#.#"], ...] bottom layer first, strings run west to east, rows north to south, "." = empty, " " = leave alone, key: {"#": "cobblestone", "s": "oak_stairs[facing=east]", "T": {block: "torch"}}} or {blocks: [{x, y, z, block, facing?, half?, axis?}]}; plus at?, facing? (turns the south side), sunk?: true = the bottom layer replaces the ground surface, partial?, origin?. Stairs face their high side, a wall torch or ladder faces away from its wall, a door or bed is one entry (its lower or foot half). Families: ' + Object.keys(FAMILIES).join(', '),
    (a) => { if (!a.layers && !a.blocks) throw new Error('give layers + key, or blocks'); return start(a) })
  A.register('build_materials', 'What a build needs and what is missing from the inventory. args: the same as build or build_plan',
    (a) => materials(read(a)))
  A.register('walk', 'Walk to a spot up to about 30 blocks away without breaking or placing anything. Opens doors and climbs ladders, so use it to go into and out of buildings. args: {x, y, z}',
    (a) => { const to = xyz(a, 'walk'); if (to.y === undefined) throw new Error('walk needs x, y and z'); return task(`walk ${to.x} ${to.y} ${to.z}`, (S) => walkTo(S, to)) })
}
