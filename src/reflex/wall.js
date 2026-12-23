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
    if (!this.on || this.busy || bot.health <= 0 || Date.now() < this.after || bot.hazard === 'lava' || bot.hazard === 'fall') return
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

  // The open cells round us, the side `from` comes from first, feet before head.
  open(from) {
    const bot = this.bot
    const f = bot.entity.position.offset(0, 0.1, 0).floored()
    const free = (p) => { const b = bot.blockAt(p); return b && b.boundingBox !== 'block' }
    const to = from ? from.position.minus(bot.entity.position) : new Vec3(0, 0, 0)
    const sides = [...SIDES].sort((a, b) => b.dot(to) - a.dot(to))
    const top = f.offset(0, 2, 0)
    const roof = [...SIDES, new Vec3(0, 1, 0)].some((v) => !free(top.plus(v))) // else nothing holds a lid
    return [...sides.map((v) => f.plus(v)), ...sides.map((v) => f.plus(v).offset(0, 1, 0)), ...(roof ? [top] : [])].filter(free)
  }

  inWay(p) {
    return Object.values(this.bot.entities).some((e) => {
      if (e === this.bot.entity || !e.isValid || e.type === 'object' || e.type === 'orb' || e.name === 'item' || e.name === 'experience_orb') return false
      const w = (e.width ?? 0.6) / 2
      const q = e.position
      return q.x + w > p.x - 0.2 && q.x - w < p.x + 1.2 && q.z + w > p.z - 0.2 && q.z - w < p.z + 1.2 && q.y + (e.height ?? 1.9) > p.y && q.y < p.y + 1
    })
  }

  // Two or three blocks down and a lid on top. Only through rock with rock
  // round it and a floor below.
  async burrow() {
    const { bot, survival } = this
    const f = bot.entity.position.offset(0, 0.1, 0).floored()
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
    await bot.equip(tool, 'hand')
    for (let d = 1; d <= deep; d++) {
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
    try {
      for (let i = 0; i < 8 && bot.handBusy; i++) await sleep(50)
      if (bot.targetDigBlock) bot.stopDigging()
      bot.handBusy = true
      // Into the middle, or we stand in the way of our own blocks.
      const off = () => { const p = bot.entity.position; return Math.max(Math.abs(p.x - Math.floor(p.x) - 0.5), Math.abs(p.z - Math.floor(p.z) - 0.5)) }
      for (let i = 0; i < 12 && off() > 0.19; i++) { survival.steerTo(bot.entity.position.floored(), { sprint: false, jump: false }); await sleep(40) }
      survival.hold('forward', false)
      while (Date.now() - t0 < 8000 && bot.health > 0) {
        if (bot.hazard === 'lava' || bot.hazard === 'fall') break
        left = this.open(from).filter((p) => (failed.get(String(p)) ?? 0) < 4)
        if (!left.length || !survival.stones().length) break
        const p = left.find((q) => !this.inWay(q))
        if (p) {
          bot.handBusy = true
          const ok = await survival.fillCell(p)
          if (process.env.DEBUG_WALL) this.log('debug', `wall ${p}: ${ok ? 'closed' : 'refused'} at ${Date.now() - t0} ms, us at ${bot.entity.position.x.toFixed(2)} ${bot.entity.position.y.toFixed(2)} ${bot.entity.position.z.toFixed(2)}, holding ${bot.heldItem?.name}`)
          if (!ok) failed.set(String(p), (failed.get(String(p)) ?? 0) + 1)
        } else {
          // Someone stands in the gap: away, straight down.
          if (await this.burrow()) break
          bot.handBusy = false // no way down: the sword
          await sleep(200)
        }
      }
    } catch (err) {
      this.log('survival', `walling in: ${err.message}`)
    } finally {
      bot.handBusy = false
      this.busy = false
      this.after = Date.now() + 400
    }
    const shut = !this.open().length
    if (shut) this.stats.closed++
    if (from) this.log('survival', `${shut ? 'walled in' : `${this.open().length} sides still open`} after ${Date.now() - t0} ms, health ${bot.health.toFixed(1)}`)
    return shut
  }
}
