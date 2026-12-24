// Walling in: when more comes at us than a sword can handle, close every open
// side of the cell we stand in, then eat and heal behind it. Piglin brutes take
// a quarter of our health with each hit, through diamond armour. A block between
// us is thicker than their reach. On only while a task asks for it: in the
// Nether, where we stand in our own narrow tunnel most of the time.

import { Vec3 } from 'vec3'
import { isHostile } from './combat.js'

const HEAVY = /^(piglin_brute|hoglin|zoglin|ravager|wither_skeleton)$/
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => new Vec3(x, 0, z))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class WallReflex {
  constructor(bot, combat, survival, log) {
    this.bot = bot
    this.combat = combat
    this.survival = survival
    this.log = log
    this.on = false
    this.busy = false
    this.after = 0
    this.stats = { closed: 0 }
    bot.on('physicsTick', () => { try { this.tick() } catch (err) { this.log('error', `wall tick: ${err.message}`) } })
  }

  tick() {
    const bot = this.bot
    if (!this.on || this.busy || this.combat.eatingGapple || bot.health <= 0 || Date.now() < this.after || bot.hazard === 'lava' || bot.hazard === 'fall') return
    const from = this.threat()
    if (from && this.open().length) this.close(from)
  }

  // Who is worth hiding from: one of the heavy ones in sight, two of the others,
  // or any of them once we are hurt.
  threat() {
    const bot = this.bot
    const me = bot.entity.position
    const near = Object.values(bot.entities)
      .filter((e) => e !== bot.entity && e.isValid && e.name !== 'creeper' && isHostile(e) && Math.abs(e.position.y - me.y) < 6)
      .map((e) => ({ e, d: e.position.distanceTo(me) }))
      .filter(({ e, d }) => d < (HEAVY.test(e.name) ? 12 : 7) && this.combat.canSee(e))
      .sort((a, b) => a.d - b.d)
    if (!near.length) return null
    return near.find(({ e }) => HEAVY.test(e.name))?.e ?? (near.length > 1 || bot.health <= 11 ? near[0].e : null)
  }

  // The cell our feet are in. On soul sand, mud or a slab they are inside the
  // block we stand on: the cell above it counts then.
  feet() {
    const p = this.bot.entity.position
    const f = p.offset(0, 0.1, 0).floored()
    return p.y - f.y > 0.4 && this.bot.blockAt(f)?.boundingBox === 'block' ? f.offset(0, 1, 0) : f
  }

  // The open cells round us, the side `from` comes from first, feet before head,
  // the top last.
  open(from) {
    const bot = this.bot
    const f = this.feet()
    const free = (p) => { const b = bot.blockAt(p); return b && b.boundingBox !== 'block' }
    const to = from ? from.position.minus(bot.entity.position) : new Vec3(0, 0, 0)
    const sides = [...SIDES].sort((a, b) => b.dot(to) - a.dot(to))
    return [...sides.map((v) => f.plus(v)), ...sides.map((v) => f.plus(v).offset(0, 1, 0)), f.offset(0, 2, 0)].filter(free)
  }

  // What to put down to close cell p of open(). A lid needs something beside it
  // to hold on to: in a high room that is one more block, on the ring once the
  // lid is all that is left. Not on a chest, which would not open any more.
  // Null when there is no way yet.
  blockFor(p, last) {
    const solid = (q) => this.bot.blockAt(q)?.boundingBox === 'block'
    if (!p.equals(this.feet().offset(0, 2, 0)) || SIDES.some((v) => solid(p.plus(v)))) return p
    const v = last && SIDES.find((v) => solid(p.plus(v).offset(0, -1, 0)) && !/chest/.test(this.bot.blockAt(p.plus(v).offset(0, -1, 0)).name))
    return v ? p.plus(v) : null
  }

  // Into the middle of our cell, or we stand in the way of our own blocks.
  async centre() {
    const { bot, survival } = this
    const off = () => { const p = bot.entity.position; return Math.max(Math.abs(p.x - Math.floor(p.x) - 0.5), Math.abs(p.z - Math.floor(p.z) - 0.5)) }
    const ours = () => !/lava|fall|magma/.test(bot.hazard ?? '') // else the reflex steers
    for (let i = 0; i < 12 && off() > 0.19 && ours(); i++) { survival.steerTo(bot.entity.position.floored(), { sprint: false, jump: false }); await sleep(40) }
    if (ours()) survival.hold('forward', false)
  }

  inWay(p) { return !!this.blocker(p) }

  blocker(p) {
    return Object.values(this.bot.entities).find((e) => {
      if (e === this.bot.entity || !e.isValid || e.type === 'object' || e.type === 'orb' || e.name === 'item' || e.name === 'experience_orb') return false
      const w = (e.width ?? 0.6) / 2
      const q = e.position
      return q.x + w > p.x - 0.2 && q.x - w < p.x + 1.2 && q.z + w > p.z - 0.2 && q.z - w < p.z + 1.2 && q.y + (e.height ?? 1.9) > p.y && q.y < p.y + 1
    })
  }

  // One block down they still come after us and drop into the hole. A block over
  // our head leaves them no room to get in. In the open it needs something to
  // hold on to: put that up while we fall.
  async cap(f) {
    const { bot, survival } = this
    const top = f.offset(0, 1, 0)
    const solid = (p) => bot.blockAt(p)?.boundingBox === 'block'
    const v = SIDES.find((d) => solid(top.plus(d))) ?? SIDES.find((d) => !this.inWay(f.plus(d)) && !this.inWay(top.plus(d)))
    if (!v) return
    for (const p of [f.plus(v), top.plus(v)]) if (!solid(p) && !solid(top.plus(v))) await survival.fillCell(p)
    // A hit on the way down lifts us again, and then we are in the way.
    for (let i = 0; i < 25 && !solid(top); i++) await (bot.entity.position.y > top.y - 1.9 ? sleep(10) : survival.fillCell(top))
  }

  // Two or three blocks down and a lid on top. Only through rock with rock
  // round it and a floor below.
  async burrow() {
    const { bot, survival } = this
    const f = this.feet()
    const at = (p) => bot.blockAt(p)
    const rock = (p) => { const b = at(p); return b && b.boundingBox === 'block' && !/gravel|sand$|magma/.test(b.name) }
    if (!bot.entity.onGround) return false
    // The lid needs something beside it to hold on to.
    const deep = SIDES.some((v) => rock(f.plus(v))) ? 2 : 3
    for (let d = 1; d <= deep; d++) {
      const p = f.offset(0, -d, 0)
      if (!rock(p) || !at(p).diggable || SIDES.some((v) => !rock(p.plus(v)))) return false
    }
    if (!rock(f.offset(0, -deep - 1, 0))) return false
    const tool = bot.pathfinder?.bestHarvestTool?.(at(f.offset(0, -1, 0)))
    if (!tool || bot.digTime(at(f.offset(0, -1, 0))) > 5000) return false
    this.log('survival', `no room for a wall: ${deep} down`)
    bot.handBusy = true
    await this.centre()
    await bot.equip(tool, 'hand')
    for (let d = 1; d <= deep; d++) {
      if (d === 2) { await this.cap(f); await bot.equip(tool, 'hand') }
      for (let i = 0; i < 20 && !bot.entity.onGround; i++) await sleep(25)
      await bot.dig(at(f.offset(0, -d, 0)), true)
    }
    const lid = f.offset(0, 2 - deep, 0)
    for (let i = 0; i < 30 && bot.entity.position.y > lid.y - 1.9; i++) await sleep(25)
    for (let i = 0; i < 6 && at(lid)?.boundingBox !== 'block' && bot.health > 0; i++) { await survival.fillCell(lid); await sleep(30) }
    return at(lid)?.boundingBox === 'block'
  }

  async close(from = null) {
    if (this.busy) return false
    const { bot, survival } = this
    this.busy = true // bot.hazard says 'siege' from the next tick on: tasks wait
    const t0 = Date.now()
    if (from) this.log('survival', `${from.name} at ${from.position.distanceTo(bot.entity.position).toFixed(1)}: walling in`)
    const failed = new Map()
    let left = []
    let pause = 400
    let shoves = 0
    try {
      for (let i = 0; i < 8 && bot.handBusy; i++) await sleep(50)
      if (bot.targetDigBlock) bot.stopDigging()
      bot.handBusy = true
      // The next cell to close, or none while someone stands in every gap.
      const next = () => {
        left = this.open(from).filter((p) => (failed.get(String(p)) ?? 0) < 4)
        return left.find((q) => !this.inWay(q) && this.blockFor(q, left.length === 1))
      }
      while (Date.now() - t0 < 8000 && bot.health > 0) {
        if (bot.hazard === 'lava' || bot.hazard === 'fall') break
        let p = next()
        if (!left.length || !survival.stones().length) break
        // Someone stands in a gap. The heavy ones: away, straight down, before the
        // others come. A lesser one: a hit, with whatever is in the hand, knocks it
        // out of the gap for long enough to close it.
        const foe = left.map((q) => this.blocker(q)).find((e) => e && isHostile(e) && e.name !== 'creeper')
        const heavy = foe && HEAVY.test(foe.name)
        if (heavy && await this.burrow()) break
        if (foe && !p && shoves++ < 10) {
          bot.lookAt(foe.position.offset(0, foe.height * 0.7, 0), true)
          bot.attack(foe)
          for (let i = 0; i < 10 && !next(); i++) await sleep(25)
          continue
        }
        if (foe && !p && !heavy && await this.burrow()) break
        if (p) {
          bot.handBusy = true
          // A hit or a fight moves us off the middle, or into another cell.
          await this.centre()
          p = next()
          if (!p) continue
          const ok = await survival.fillCell(this.blockFor(p, left.length === 1))
          if (process.env.DEBUG_WALL) this.log('debug', `wall ${p}: ${ok ? 'closed' : 'refused'} at ${Date.now() - t0} ms, us at ${bot.entity.position.x.toFixed(2)} ${bot.entity.position.y.toFixed(2)} ${bot.entity.position.z.toFixed(2)}, holding ${bot.heldItem?.name}`)
          if (!ok) failed.set(String(p), (failed.get(String(p)) ?? 0) + 1)
        } else {
          pause = 1500 // no way out: time for the sword, or a golden apple
          break
        }
      }
    } catch (err) {
      this.log('survival', `walling in: ${err.message}`)
    } finally {
      bot.handBusy = false
      this.busy = false
      this.after = Date.now() + pause
    }
    const shut = !this.open().length
    if (shut) this.stats.closed++
    if (from) this.log('survival', `${shut ? 'walled in' : `${this.open().length} sides still open`} after ${Date.now() - t0} ms, health ${bot.health.toFixed(1)}`)
    return shut
  }
}
