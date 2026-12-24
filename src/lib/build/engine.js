// The builder. It compares the plan with the world, does one thing about the
// difference, and looks again. Nothing is remembered about progress, so a
// fight, a fall, a stop or an explosion only changes what is left to do.
//
// Order: dig what is in the way, fill holes under the floor, then build layer
// by layer, things that hang on walls after the walls, doors last.
//
// High places are reached with scaffold pillars of dirt under the bot's own
// feet. They form a stack: the last pillar is dug away first, on the way down.

import { Vec3 } from 'vec3'
import { Abort, check, sleep, waitCombat, waitHazard, equipFor, digBlock, hostiles } from '../survival/core.js'
import { inWater, escapeWater } from '../survival/gather.js'
import { THROWAWAY } from '../mobility/movements.js'
import { infoAt, flood, pathTo, myCell, follow, inside, key, tick } from './walk.js'
import { aim, aimDig, put, hold, supported, itemOf, staresAtEnderman, USABLE } from './place.js'
import { FAMILIES, matches, needs } from './plan.js'

const MARGIN = 5
const MAX_PILLAR = 24
const ARCHER = /^(skeleton|stray|bogged|parched|pillager|witch|blaze)$/
const LATE = /torch|lantern|ladder|_bed$|carpet$|button$|lever$|sign$|banner$|rail$|_pressure_plate$|chest$|furnace$|crafting_table$|flower_pot$|_sapling$/

export class Builder {
  constructor(S, cells, origin) {
    this.S = S
    this.bot = S.bot
    this.cells = cells.map((c) => ({ ...c, x: c.x + origin.x, y: c.y + origin.y, z: c.z + origin.z, fails: 0 }))
    this.byKey = new Map(this.cells.map((c) => [key(c.x, c.y, c.z), c]))
    this.stack = [] // scaffold pillars we stand on: { x, z, base, top }
    this.loose = new Map() // every scaffold block still standing: key -> { x, y, z, until? }
    S.keep = (p) => this.solidPlan(p.x, p.y, p.z) // no path may go through these
    this.tried = new Set() // standing places that did not work out
    this.choice = {} // family -> the member we use
    this.stats = { placed: 0, dug: 0, scaffold: 0 }
    const lim = (k, f) => this.cells.reduce((m, c) => f(m, c[k]), this.cells[0][k])
    this.plan = { x0: lim('x', Math.min), x1: lim('x', Math.max), y0: lim('y', Math.min), y1: lim('y', Math.max), z0: lim('z', Math.min), z1: lim('z', Math.max) }
    const p = this.plan
    this.floor = this.cells.filter((c) => c.names && c.y === p.y0)
    this.roof = this.cells.filter((c) => c.y === p.y1)
    this.box = { x0: p.x0 - MARGIN, x1: p.x1 + MARGIN, y0: p.y0 - 6, y1: p.y1 + 4, z0: p.z0 - MARGIN, z1: p.z1 + MARGIN }
  }

  debug(text) { if (process.env.DEBUG_BUILD) this.S.log('build', text) }

  // ---------- what is left to do ----------

  right(c) {
    const i = infoAt(this.bot, c.x, c.y, c.z)
    return c.fill ? !!i?.solid && i.top === 1 : matches(c, i)
  }

  left() {
    this.findHoles()
    this.findHill()
    const digs = []
    const puts = []
    for (const c of this.cells) {
      if (this.right(c)) continue
      const i = infoAt(this.bot, c.x, c.y, c.z)
      if (!i) continue
      const k = key(c.x, c.y, c.z)
      if (!i.air && !i.liquid) { if (!this.loose.has(k) && !this.holdsBack(c)) digs.push(c) } else if (!c.part && c.names !== null) puts.push(c)
    }
    for (const [k, l] of this.loose) {
      const i = infoAt(this.bot, l.x, l.y, l.z)
      if (!i || this.inStack(l)) continue
      if (i.air || this.solidPlan(l.x, l.y, l.z)) this.loose.delete(k)
      else if (!l.until || this.right(l.until) || l.until.fails > 3 || l.until.noItem) digs.push(l)
    }
    return { digs, puts }
  }

  // Would digging this let lava or water run over the site? Then it stays. Where
  // the plan has a block water may come in, that block takes its place again.
  holdsBack(c) {
    const next = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]
      .some(([dx, dy, dz]) => { const i = infoAt(this.bot, c.x + dx, c.y + dy, c.z + dz); return i?.name === 'lava' || i?.liquid && c.names === null && dy >= 0 })
    if (next && !this.held) this.S.log('build', `leaving the block at ${c.x} ${c.y} ${c.z}: there is lava or water behind it`)
    if (next) this.held = true
    return next
  }

  // Holes under the bottom layer get filled with cheap blocks. Looked up again
  // and again, because gravel and sand can slide away while we dig.
  findHoles() {
    for (const c of this.floor) {
      if (this.right(c)) continue
      for (let y = c.y - 1; y > c.y - 12; y--) {
        const i = infoAt(this.bot, c.x, y, c.z)
        if (!i || i.solid && i.top === 1) break
        const k = key(c.x, y, c.z)
        if (this.byKey.has(k)) continue
        const f = { x: c.x, y, z: c.z, fill: true, fails: 0 }
        this.cells.push(f)
        this.byKey.set(k, f)
      }
    }
  }

  // A hill that is higher than the plan: the blocks that must go are covered by
  // ground above the plan. That ground goes first.
  findHill() {
    for (const c of this.roof) {
      if (this.right(c) || infoAt(this.bot, c.x, c.y, c.z)?.air) continue
      for (let y = c.y + 1; y <= c.y + 12; y++) {
        const i = infoAt(this.bot, c.x, y, c.z)
        const k = key(c.x, y, c.z)
        if (!i?.solid || /_leaves$|_log$/.test(i.name) || this.loose.has(k)) break
        if (this.byKey.has(k)) continue
        const f = { x: c.x, y, z: c.z, names: null, fails: 0 }
        this.cells.push(f)
        this.byKey.set(k, f)
      }
    }
  }

  // Is this block part of a pillar we are standing on?
  inStack(c) { return this.stack.some((s) => c.x === s.x && c.z === s.z && c.y >= s.base && c.y < s.top) }

  // Layers from the bottom up; inside a layer solid blocks first.
  order(c) {
    if (c.fill) return (c.y - this.plan.y0) * 10
    if (/_door$/.test(c.names[0])) return 1e6 + c.y
    return (c.y - this.plan.y0) * 10 + (LATE.test(c.names[0]) ? 15 : 0)
  }

  solidPlan(x, y, z) {
    const c = this.byKey.get(key(x, y, z))
    return !!c?.names && this.right(c)
  }

  // ---------- standing places ----------

  // Cells the bot can walk to and come back from.
  stands() {
    const me = myCell(this.bot)
    if (!me || !inside(this.box, me)) return null
    const { seen } = flood(this.bot, [me], this.box)
    const safe = []
    const memo = new Map()
    for (const c of seen.values()) if (this.canLeave(c, seen, memo)) safe.push(c)
    return { me, all: seen, safe: safe.length ? safe : [...seen.values()] }
  }

  isHome(c) {
    const s = this.stack.at(-1)
    if (s && c.x === s.x && c.z === s.z && c.y === s.top) return true
    return c.x === this.box.x0 || c.x === this.box.x1 || c.z === this.box.z0 || c.z === this.box.z1
  }

  // Can we get from c to open ground (or onto our pillar)? Walking backwards
  // along the flood gives a cheap yes for everything on the same level.
  canLeave(c, seen, memo) {
    const k = key(c.x, c.y, c.z)
    if (memo.has(k)) return memo.get(k)
    const { seen: area, found } = flood(this.bot, [c], this.box, { until: (n) => this.isHome(n) || memo.get(key(n.x, n.y, n.z)) === true })
    if (found) { for (let n = found; n; n = n.from) memo.set(key(n.x, n.y, n.z), true) } else for (const n of area.keys()) memo.set(n, false)
    return !!found
  }

  // Would a solid block at `c` take away our way out?
  locksIn(c, from) {
    if (this.stack.length || c.y > from.y + 2 || !this.needsWay(c)) return false
    const way = (ghost) => !!flood(this.bot, [from], this.box, { ghost, until: (n) => this.isHome(n) }).found
    return !way(new Set([key(c.x, c.y, c.z)])) && way(null)
  }

  needsWay(c) { // only blocks at walking height matter, and only to a bot inside
    const p = this.bot.entity.position
    return p.x > this.plan.x0 && p.x < this.plan.x1 + 1 && p.z > this.plan.z0 && p.z < this.plan.z1 + 1 && !(c.names && /torch|carpet|ladder|_door$/.test(c.names[0]))
  }

  // What can be done from a standing place (count, up to `max`).
  doable(jobs, feet, ghost, max) {
    let n = 0
    for (const j of jobs) if (this.aimFor(j, feet, ghost) && ++n >= max) break
    return n
  }

  aimFor(j, feet, ghost) {
    if (j.dig) {
      const under = Math.floor(feet.y + 0.01) - 1
      if (j.c.y === under && j.c.x === Math.floor(feet.x) && j.c.z === Math.floor(feet.z)) return null // not the ground we stand on
      const hit = aimDig(this.bot, j.c, feet, ghost)
      const own = hit && this.byKey.get(key(hit.x, hit.y, hit.z))
      return own && own !== j.c && this.right(own) ? null : hit // not our own torch
    }
    return supported(this.bot, j.c) && !this.occupied(j.c) ? aim(this.bot, j.c, feet, ghost) : null
  }

  // A sheep or a zombie in the cell: the server refuses the block.
  occupied(c) {
    return Object.values(this.bot.entities).some((e) => e !== this.bot.entity && e.name !== 'item' && e.name !== 'experience_orb' && e.name !== 'arrow'
      && Math.abs(e.position.x - c.x - 0.5) < 0.5 + (e.width ?? 0.6) / 2 && Math.abs(e.position.z - c.z - 0.5) < 0.5 + (e.width ?? 0.6) / 2
      && e.position.y < c.y + 1 && e.position.y + (e.height ?? 1.8) > c.y)
  }

  // Best place to stand for these jobs: { cell, up } (up = pillar height).
  // `extra` jobs (the next layer) only make a place better.
  async findStand(jobs, where, extra = []) {
    const spots = []
    const s = this.stack.at(-1)
    const close = (x, z) => jobs.some((j) => Math.abs(j.c.x - x) <= 4 && Math.abs(j.c.z - z) <= 4)
    const maxY = Math.max(...jobs.map((j) => j.c.y))
    for (const c of where.safe) {
      if (!close(c.x, c.z)) continue
      if (this.ladderAt(c)) continue
      spots.push({ cell: c, up: 0, cost: c.dist * 0.4 })
      const under = infoAt(this.bot, c.x, c.y - 1, c.z)
      if (under.top !== 1 || USABLE.test(under.name)) continue // a click on a chest would open it
      const onTop = s && c.x === s.x && c.z === s.z && c.y === s.top
      for (let up = 1; up <= MAX_PILLAR && c.y + up <= maxY + 3; up++) {
        const y = c.y + up
        if (!infoAt(this.bot, c.x, y + 1, c.z)?.air || !infoAt(this.bot, c.x, y, c.z)?.air || !infoAt(this.bot, c.x, c.y, c.z)?.air) break
        // not through a cell that still needs its block in this layer
        if (jobs.some((j) => !j.dig && j.c.x === c.x && j.c.z === c.z && j.c.y < y)) break
        if (y + 2.9 < Math.min(...jobs.map((j) => j.c.y)) - 2) continue
        spots.push({ cell: c, up, cost: c.dist * 0.4 + (onTop ? 1 : 5) + up * 3 })
      }
    }
    spots.sort((a, b) => a.cost - b.cost)
    let best = null
    let found = 0
    let t = Date.now()
    for (const p of spots) {
      if (this.tried.has(spotKey(p))) continue
      if (Date.now() - t > 12) { await new Promise(setImmediate); check(this.S); t = Date.now() }
      if (best && p.cost > best.score + 24) break // even 16 jobs would not make up for it
      const y = p.up ? p.cell.y + p.up : p.cell.h
      let ghost = null
      if (p.up) { ghost = new Set(); for (let k = p.cell.y; k < y; k++) ghost.add(key(p.cell.x, k, p.cell.z)) }
      const feet = { x: p.cell.x + 0.5, y, z: p.cell.z + 0.5 }
      const n = this.doable(jobs, feet, ghost, 8)
      if (!n) continue
      const score = p.cost - 2 * n - this.doable(extra, feet, ghost, 8)
      if (!best || score < best.score) best = { ...p, score, n }
      if (++found >= 14) break
    }
    return best
  }

  ladderAt(c) { return infoAt(this.bot, c.x, c.y, c.z)?.ladder || infoAt(this.bot, c.x, c.y, c.z)?.opens }

  // ---------- one thing at a time ----------

  // On our own pillar, too high to step off.
  high() {
    const s = this.stack.at(-1)
    const p = this.bot.entity.position
    return !!s && Math.abs(p.x - s.x - 0.5) < 0.9 && Math.abs(p.z - s.z - 0.5) < 0.9 && p.y > s.base + 2.9
  }

  // On top of our own building, too high to step off.
  onTop() {
    const p = this.bot.entity.position
    return p.y > this.plan.y0 + 2.9 && this.solidPlan(Math.floor(p.x), Math.floor(p.y - 0.1), Math.floor(p.z))
  }

  // Up on either, with every mob near us too far below to hit us or to be hit.
  // That fight can only happen on the ground.
  aloft() { return (this.high() || this.onTop()) && !hostiles(this.bot, 5).some((e) => e.position.y > this.bot.entity.position.y - 2.5) }

  // An archer in range that sees us, at any height: on foot the combat reflex
  // only goes for those on about our own level. When they have stopped us ten
  // times we build on all the same, or it would never end.
  archer() {
    const c = this.bot.reflex?.combat
    return (this.shots ?? 0) < 10 && hostiles(this.bot, c?.cfg?.rangedRadius ?? 14)
      .some((e) => (ARCHER.test(e.name) || /^(bow|crossbow|trident)$/.test(e.equipment?.[0]?.name ?? '')) && c?.canSee?.(e))
  }

  // Up on a pillar an arrow also pushes us off.
  exposed() { return this.high() && this.archer() }

  // Wait for reflexes (fights, fire, eating) and stop when told to.
  async calm() {
    const { S, bot } = this
    check(S)
    if (bot.health <= 0 || S.died) throw new Error('died while building')
    const c = bot.reflex?.combat
    const t = c?.target
    if (t && !c.explicit && this.aloft() && !(c.bow?.armed(t) && bot.entity.position.y - t.position.y > 3.5)) {
      // No waiting for a fight that cannot happen, only for the reflex to let go of our hands.
      c.lowerShield()
      c.dropTarget()
      await waitHazard(S)
      for (let i = 0; i < 20 && (c.equipping || c.equippingShield); i++) await sleep(50)
    } else await waitCombat(S, 20000)
    if (bot.currentWindow && !bot.handBusy) bot.closeWindow(bot.currentWindow) // opened by mistake
    for (let i = 0; i < 100 && bot.handBusy; i++) { check(S); await sleep(50) }
  }

  // Which carried item to use for a cell, or null.
  itemFor(c) {
    const have = {}
    for (const i of this.bot.inventory.items()) have[i.name] = (have[i.name] ?? 0) + i.count
    if (c.fill) return this.scaffoldItem()
    const names = c.names.map(itemOf)
    if (names.length === 1) return have[names[0]] ? names[0] : null
    const old = this.choice[c.item]
    if (old && have[old]) return old
    const best = names.filter((n) => have[n]).sort((a, b) => have[b] - have[a])[0] ?? null
    return (this.choice[c.item] = best)
  }

  // Cheap blocks the plan does not need itself.
  scaffoldItem() {
    const need = needs(this.cells.filter((c) => !c.fill && !this.right(c)))
    const wanted = (name) => Object.entries(need).reduce((s, [item, n]) => s + ((FAMILIES[item] ?? [item]).includes(name) ? n : 0), 0)
    const have = {}
    for (const i of this.bot.inventory.items()) if (THROWAWAY.includes(i.name)) have[i.name] = (have[i.name] ?? 0) + i.count
    return Object.keys(have).filter((n) => have[n] > wanted(n)).sort((a, b) => wanted(a) - wanted(b) || have[b] - have[a])[0] ?? null
  }

  // `force`: also with a mob close by.
  async dig(c, force = false) {
    const { S, bot } = this
    const safe = () => force || this.aloft()
    const block = bot.blockAt(new Vec3(c.x, c.y, c.z))
    bot.handBusy = true
    try {
      await equipFor(S, block)
      if (!(await (safe() ? digOn(S, block, () => !safe()) : digBlock(S, block)))) return false
      this.stats.dug++
      return true
    } finally { bot.handBusy = false }
  }

  // Try the jobs that can be done from where we stand. Returns how many.
  async work(jobs) {
    const { bot, S } = this
    let done = 0
    for (const j of jobs) {
      await this.calm()
      if (this.exposed()) return done
      const me = myCell(bot)
      const feet = bot.entity.position
      if (!me || !bot.entity.onGround) return done
      const at = this.aimFor(j, feet)
      if (!at || staresAtEnderman(bot, at.point)) continue
      const c = j.c
      try {
        if (j.dig) {
          if (await this.dig(at)) done++
          else await sleep(300)
          continue
        }
        if (this.right(c)) continue
        if (!/torch|carpet/.test(c.names?.[0] ?? '') && this.locksIn(c, me)) continue
        const item = this.itemFor(c)
        if (!item) { if (c.fill) this.noScaffold = true; else c.noItem = true; continue }
        await put(bot, c, item, at)
        this.stats.placed++
        done++
        if (!this.right(c)) {
          c.fails++
          S.log('build', `${item} at ${c.x} ${c.y} ${c.z} came out wrong: ${JSON.stringify(infoAt(bot, c.x, c.y, c.z)?.props)}`)
        }
      } catch (err) {
        if (err instanceof Abort) throw err
        c.fails = (c.fails ?? 0) + 1
        S.log('build', `${j.dig ? 'dig' : 'place'} ${c.x} ${c.y} ${c.z}: ${err.message}`)
        await sleep(250)
      }
    }
    return done
  }

  // ---------- scaffolding ----------

  // Jump and put a block under our feet, `n` times.
  async pillarUp(n) {
    const { bot } = this
    let s = this.stack.at(-1)
    // Give the reflex time to deal with an archer before we go up.
    for (const end = Date.now() + 10000; this.archer() && Date.now() < end;) { await sleep(200); await this.calm() }
    for (let i = 0; i < n; i++) {
      await this.calm()
      if (this.archer()) { this.shots = (this.shots ?? 0) + 1; return }
      const me = myCell(bot)
      if (!me || !bot.entity.onGround || me.off > 0.35) return
      if (!s || me.x !== s.x || me.z !== s.z || me.y !== s.top) this.stack.push(s = { x: me.x, z: me.z, base: me.y, top: me.y })
      const item = this.scaffoldItem()
      if (!item) { this.noScaffold = true; return }
      const y = me.y
      bot.handBusy = true
      try {
        await hold(bot, item)
        await bot.look(bot.entity.yaw, -Math.PI / 2, true)
        const ref = bot.blockAt(new Vec3(me.x, y - 1, me.z))
        bot.setControlState('jump', true)
        // The server checks the new block against where it last saw us, so be
        // above it one tick before we click.
        for (let t = 0; t < 12 && bot.entity.position.y < y + 1.16; t++) await tick(bot)
        bot.setControlState('jump', false)
        await bot._placeBlockWithOptions(ref, new Vec3(0, 1, 0), { delta: new Vec3(0.5, infoAt(bot, me.x, y - 1, me.z).top, 0.5), forceLook: 'ignore', swingArm: 'right' })
        this.stats.scaffold++
      } catch (err) {
        this.S.log('build', `pillar: ${err.message}`)
      } finally {
        bot.setControlState('jump', false)
        bot.handBusy = false
      }
      for (let t = 0; t < 30 && !bot.entity.onGround; t++) await tick(bot)
      if (infoAt(bot, me.x, y, me.z)?.solid) {
        s.top = y + 1
        this.loose.set(key(me.x, y, me.z), { x: me.x, y, z: me.z })
      }
    }
  }

  // Take the last pillar down from its top. False when we are not on it.
  async climbDown(where) {
    const { bot, S } = this
    const s = this.stack.at(-1)
    const top = where?.all.get(key(s.x, s.top, s.z))
    if (!top) return this.dropStack()
    if (!(await this.go(top)) && !this.aloft()) return
    const start = Date.now()
    let last = start
    while (s.top > s.base) {
      await this.calm()
      const me = myCell(bot)
      if (!me || me.x !== s.x || me.z !== s.z || me.y !== s.top) return
      const i = infoAt(bot, s.x, s.top - 1, s.z)
      // A creeper lights its fuse within 3 blocks: stay above that for a while,
      // it may be hit from here or walk off. No mob may keep us up here for ever.
      const fuse = Date.now() - start < 20000 && hostiles(bot, 6).some((e) => e.name === 'creeper' && Math.abs(s.top - e.position.y - 3) < 0.6)
      if (i?.solid && (fuse || !(await this.dig({ x: s.x, y: s.top - 1, z: s.z }, Date.now() - last > 25000)))) { await sleep(300); continue }
      s.top--
      last = Date.now()
      for (let t = 0; t < 30 && (bot.entity.position.y > s.top + 0.2 || !bot.entity.onGround); t++) await tick(bot)
    }
    this.stack.pop()
    check(S)
  }

  // Come down to fight. False when that did not get us any lower.
  async retreat(where) {
    const s = this.stack.at(-1)
    const was = s.top
    await this.climbDown(where)
    return this.stack.at(-1) !== s || s.top < was
  }

  // We fell off: the pillars become blocks to dig from below.
  dropStack() { this.stack = [] }

  async go(cell) {
    const c = this.bot.reflex?.combat
    // Up here a mob on the ground must not turn us round at every step.
    if (this.aloft()) for (const e of hostiles(this.bot, 16)) if (e.position.y < this.bot.entity.position.y - 2.5 && !c?.bow?.armed(e)) c?.ignored?.set(e.id, Date.now() + 3000)
    const ok = await follow(this.S, pathTo(cell))
    if (!ok) { check(this.S); this.slips = (this.slips ?? 0) + 1 }
    return ok
  }

  // Off a roof that is too high to step down from: a drop of five blocks costs
  // one heart. Not on to a creeper.
  async jumpDown(from) {
    if (this.bot.health < 12 || !this.onTop()) return false
    const creepers = hostiles(this.bot, 12).filter((e) => e.name === 'creeper')
    const { found } = flood(this.bot, [from], this.box, { drop: 5, until: (c) => c.from && c.from.h - c.h > 3 && !creepers.some((e) => dist(c, e.position) < 5) })
    return !!found && this.go(found)
  }

  // Blocks with nothing to click yet: lead a short chain of scaffold blocks to
  // them. They go away once the real block is there.
  helperFor(c) {
    const r = c.rule
    if (!r) return null
    const { bot } = this
    const D = { down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0] }
    const open = (i) => i && !i.solid && !i.liquid // air, grass, leaf litter
    const free = (p) => open(infoAt(bot, p.x, p.y, p.z)) && !this.byKey.get(key(p.x, p.y, p.z))?.fill
    const queue = r.sides.map((s) => ({ x: c.x + D[s][0], y: c.y + D[s][1], z: c.z + D[s][2], from: null })).filter(free)
    const seen = new Set([key(c.x, c.y, c.z), ...queue.map((q) => key(q.x, q.y, q.z))])
    for (let i = 0; i < queue.length && i < 4000; i++) {
      const q = queue[i]
      for (const [dx, dy, dz] of Object.values(D)) {
        const n = { x: q.x + dx, y: q.y + dy, z: q.z + dz, from: q }
        const k = key(n.x, n.y, n.z)
        if (seen.has(k)) continue
        seen.add(k)
        if (infoAt(bot, n.x, n.y, n.z)?.solid) return { x: q.x, y: q.y, z: q.z, fill: true, helper: true, until: c, fails: 0 }
        if (free(n)) queue.push(n)
      }
    }
    return null
  }

  // ---------- the loop ----------

  async run() {
    const { S, bot } = this
    let blocked = new Set()
    let idle = 0
    let settled = 0
    const progress = () => { blocked = new Set(); this.tried = new Set(); idle = 0 }
    const onDeath = () => { S.died = true }
    bot.on('death', onDeath)
    try {
      for (;;) {
        await this.calm()
        if (this.noScaffold) { await this.moreScaffold(); blocked = new Set(); continue }
        for (const q of S.litter.splice(0)) this.loose.set(key(q.x, q.y, q.z), { x: q.x, y: q.y, z: q.z })
        const { digs, puts } = this.left()
        // Ordered groups of jobs; a blocked group waits until something changed.
        const groups = []
        const live = (c) => (c.fails ?? 0) < 6
        const d = digs.filter(live)
        if (d.length) groups.push({ id: 'dig', jobs: d.map((c) => ({ dig: true, c })).sort((a, b) => b.c.y - a.c.y) })
        const p = puts.filter((c) => live(c) && !c.noItem).sort((a, b) => this.order(a) - this.order(b))
        for (const c of p) {
          const id = this.order(c)
          if (groups.at(-1)?.id !== id) groups.push({ id, jobs: [] })
          groups.at(-1).jobs.push({ c })
        }
        const open = groups.filter((g) => !blocked.has(g.id))
        const where = this.stands()
        if (!where) { await this.enter(); continue }
        if (this.stack.length && !where.all.has(key(this.stack.at(-1).x, this.stack.at(-1).top, this.stack.at(-1).z))) { this.dropStack(); continue }
        if (this.exposed()) { this.shots = (this.shots ?? 0) + 1; if (await this.retreat(where)) continue }

        // In a hole or on a ledge: get out before starting to build from there,
        // and later when nothing else can be done.
        const trapped = !this.stack.length && groups.length && (!open.length || !this.begun) && ![...where.all.values()].some((c) => this.isHome(c))
        this.begun = true
        if (trapped && await this.jumpDown(where.me)) { progress(); continue }
        if (trapped && (this.outs = (this.outs ?? 0) + 1) < 6) {
          if (!await S.climbOut(this.plan, where.all)) await S.climbOut(this.plan)
          progress()
          continue
        }

        if (!open.length) {
          if (this.stack.length) { await this.climbDown(where); continue }
          // Work left at the bottom of a pit: jump in, we climb out of it later.
          if (blocked.size && (this.pits ?? 0) < 5) {
            const jobs = [...d.map((c) => ({ dig: true, c })), ...p.map((c) => ({ c }))]
            const pit = await this.findStand(jobs, { safe: [...where.all.values()].filter((c) => !where.safe.includes(c)) })
            if (pit && !pit.up) {
              this.pits = (this.pits ?? 0) + 1
              this.debug(`into the pit at ${pit.cell.x} ${pit.cell.y} ${pit.cell.z}`)
              if (await this.go(pit.cell)) { progress(); continue }
            }
          }
          const helpers = blocked.size ? p.map((c) => (c.helped >= 3 ? null : this.helperFor(c))).filter(Boolean) : []
          if (helpers.length && await this.placeHelper(helpers[0], where)) { progress(); continue }
          if (helpers.length) { const u = helpers[0].until; u.helped = (u.helped ?? 0) + 1; continue }
          // A gap under a finished block: take that block off once and try again.
          const lid = p.find((c) => !c.opened && this.solidPlan(c.x, c.y + 1, c.z))
          if (lid) { lid.opened = true; this.loose.set(key(lid.x, lid.y + 1, lid.z), { x: lid.x, y: lid.y + 1, z: lid.z }); progress(); continue }
          // The walls cut us off from the other side of a steep site: climb round.
          if (blocked.size && (this.rounds = (this.rounds ?? 0) + 1) < 5 && await S.climbOut(this.plan, where.all).catch((err) => { if (err instanceof Abort) throw err })) { progress(); continue }
          const patience = p.some((c) => this.occupied(c)) ? 60 : 2
          if (++idle < patience && groups.length) { blocked = new Set(); this.tried = new Set(); await sleep(500); continue } // once more, the world may have moved
          await tick(bot, 10) // news from the server comes late, the upper half of a door for one
          const { digs: d2, puts: p2 } = this.left()
          if (d2.length + p2.length && ++settled < 4) continue
          break
        }

        // From right here: this group, and the next layer while we are at it.
        const g = open[0]
        // Never put a block over a gap in this layer: nobody could get at it.
        const gaps = new Set(g.jobs.map((j) => key(j.c.x, j.c.y, j.c.z)))
        const near = g.id === 'dig' ? g.jobs : open.filter((o) => o.id !== 'dig' && o.id <= g.id + 10)
          .flatMap((o) => o.jobs.filter((j) => o === g || !gaps.has(key(j.c.x, j.c.y - 1, j.c.z))))
        const here = near.filter((j) => this.aimFor(j, bot.entity.position))
        const p0 = bot.entity.position.clone()
        here.sort((a, b) => (g.id === 'dig' ? b.c.y - a.c.y : 0) || dist(a.c, p0) - dist(b.c, p0))
        if (here.length && bot.entity.onGround && await this.work(g.id === 'dig' ? here.slice(0, 6) : here.slice(0, 12))) { progress(); continue }
        // Mobs at the foot of the pillar stop every step we try: go down and fight.
        const c = bot.reflex?.combat
        if (this.high() && this.aloft() && c?.autoDefend && c.defenseTarget() && await this.retreat(where)) continue

        // What did not work from here (it would lock us in, for one) may work from another place.
        const spot = await this.findStand(g.jobs, where, near.filter((j) => !g.jobs.includes(j)))
        if (!spot) {
          if (this.stack.length) await this.climbDown(where)
          else blocked.add(g.id)
          continue
        }
        this.debug(`group ${g.id} (${g.jobs.length} left): stand ${spot.cell.x} ${spot.cell.y} ${spot.cell.z} up ${spot.up}, ${spot.n} jobs`)
        this.tried.add(spotKey(spot)) // not again until something has changed
        if (await this.go(spot.cell) && spot.up) await this.pillarUp(spot.up)
        if ((this.slips ?? 0) > 60) throw new Error(`keep getting stuck near ${bot.entity.position.floored()}`)
      }
    } finally { bot.removeListener('death', onDeath) }
    return this.result()
  }

  async placeHelper(h, where) {
    if (!infoAt(this.bot, h.x, h.y, h.z)?.air) { this.loose.set(key(h.x, h.y, h.z), { x: h.x, y: h.y, z: h.z }); return true } // a plant: dig it first
    const job = { c: h }
    if (!this.aimFor(job, this.bot.entity.position)) {
      const spot = await this.findStand([job], where)
      if (!spot) return false
      this.tried.add(spotKey(spot)) // we may stop a little off the middle and miss: then another place
      if (!(await this.go(spot.cell))) return false
      if (spot.up) await this.pillarUp(spot.up)
    }
    await this.work([job])
    if (!infoAt(this.bot, h.x, h.y, h.z)?.solid) return false
    this.loose.set(key(h.x, h.y, h.z), { x: h.x, y: h.y, z: h.z, until: h.until })
    return true
  }

  // Out of dirt: come down and dig some beside the site.
  async moreScaffold() {
    while (this.stack.length) await this.climbDown(this.stands())
    this.noScaffold = false
    this.dirtRuns = (this.dirtRuns ?? 0) + 1
    if (this.dirtRuns > 6) throw new Error('out of scaffold blocks: carry more dirt or cobblestone')
    await this.S.getDirt(this.plan, 16)
  }

  // Outside the site (a fight carried us off, or we fell in a hole): back in.
  async enter() {
    const { S, bot } = this
    const me = myCell(bot)
    if ((this.slips = (this.slips ?? 0) + 1) > 60) throw new Error(`stuck at ${bot.entity.position.floored()}`)
    if (inWater(bot)) { await escapeWater(S); if (!inWater(bot)) return }
    if (!me) { // on something odd: hop
      bot.setControlState('jump', true); bot.setControlState('forward', true)
      await tick(bot, 8)
      bot.setControlState('jump', false); bot.setControlState('forward', false)
      await tick(bot, 10)
      return
    }
    await S.goNear(this.plan)
  }

  result() {
    const bad = this.cells.filter((c) => !this.right(c))
    const wrong = bad.filter((c) => { const i = infoAt(this.bot, c.x, c.y, c.z); return i && !i.air && !i.liquid })
    const gone = bad.filter((c) => !wrong.includes(c))
    const at = (c) => `${c.item ?? (c.fill ? 'fill' : 'air')} at ${c.x} ${c.y} ${c.z}, there is ${infoAt(this.bot, c.x, c.y, c.z)?.name}`
    const r = { placed: this.stats.placed, wrong: wrong.length, missing: gone.length }
    if (bad.length) r.first = [...wrong, ...gone].slice(0, 6).map(at)
    for (const c of bad.slice(0, 12)) this.debug(`not right: ${at(c)}`)
    const left = [...this.loose.keys()]
    if (left.length) r.scaffoldLeft = left
    const short = needs(gone.filter((c) => c.noItem && !c.fill))
    if (Object.keys(short).length) r.shortOf = short
    return r
  }
}

// Dig with mobs near us, which digBlock refuses. Stops for a hazard, for the end
// of the task, and when `stop` says so.
async function digOn(S, block, stop) {
  const { bot } = S
  let cut = false
  const iv = setInterval(() => {
    if (!cut && (stop() || S.task?.aborted || bot.hazard && bot.hazard !== 'fall')) { cut = true; bot.stopDigging() }
  }, 100)
  try {
    await bot.dig(block, true)
  } catch (err) {
    if (!cut) throw err
  } finally { clearInterval(iv) }
  return !cut
}

const spotKey = (p) => `${key(p.cell.x, p.cell.y, p.cell.z)}+${p.up}`
const dist = (c, p) => Math.hypot(c.x + 0.5 - p.x, c.y + 0.5 - p.y - 1.62, c.z + 0.5 - p.z)
