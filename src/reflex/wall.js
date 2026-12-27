// Walling in: when more comes at us than a sword can handle, close every open
// side of the cell we stand in, then eat and heal behind it. Piglin brutes take
// a quarter of our health with each hit, through diamond armour. A block between
// us is thicker than their reach. On only while a task asks for it: in the
// Nether, where we stand in our own narrow tunnel most of the time.

import { Vec3 } from 'vec3'
import { isHostile, golemAfterUs, sweptPeace } from './combat.js'

const ARCHER = /skeleton$|^stray$|^bogged$|^parched$|^pillager$/ // shoots from further than the others reach
// What no block can be put into. An arrow or an item is not in the way, and the
// server throws out a player who hits one.
const SOLID = /^(hostile|mob|animal|passive|living|ambient|player)$/
const HEAVY = /^(piglin_brute|hoglin|zoglin|ravager|wither_skeleton)$/
const MELEE = /^(zombie|husk|zombie_villager|piglin_brute|zombified_piglin|wither_skeleton|vindicator|drowned)$/
const TIER = { wooden: 0, golden: 0, stone: 1, copper: 1, iron: 2, diamond: 3, netherite: 4 }
// swords: 4 to 8 damage, 1.6 hits a second; axes: 7 to 10 damage, about one
const dps = (i) => { const t = TIER[i.name.split('_')[0]] ?? 0; return i.name.endsWith('_sword') ? (4 + t) * 1.6 : (t ? 9 : 7) * (t > 1 ? 0.9 : 0.8) }
const POINTS = { leather: [1, 3, 2, 1], golden: [2, 5, 3, 1], chainmail: [2, 5, 4, 1], copper: [2, 4, 3, 1], iron: [2, 6, 5, 2], turtle: [2, 0, 0, 0], diamond: [3, 8, 6, 3], netherite: [3, 8, 6, 3] }
export const armourPoints = (bot) => bot.inventory.slots.slice(5, 9).reduce((n, i, k) => n + (POINTS[i?.name.split('_')[0]]?.[k] ?? 0), 0)
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => new Vec3(x, 0, z))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class WallReflex {
  constructor(bot, combat, survival, log) {
    this.bot = bot
    this.combat = combat
    this.survival = survival
    this.log = log
    this.on = false
    this.auto = null
    this.busy = false
    this.after = 0
    this.stats = { closed: 0 }
    this.shots = []
    bot.on('entityHurt', (e) => { if (e === bot.entity && this.archer()) this.shots.push(Date.now()) })
    bot.on('physicsTick', () => { try { this.tick() } catch (err) { this.log('error', `wall tick: ${err.message}`) } })
  }

  tick() {
    const bot = this.bot
    if (this.looting && bot.currentWindow) return // done in a moment
    if (this.busy || this.combat.eatingGapple || bot.health <= 0 || Date.now() < this.after || bot.hazard === 'lava' || bot.hazard === 'fall') return
    const archer = (this.on || this.auto?.() || bot.actions?.task) && !this.combat.explicit && this.shot()
    const golem = this.combat.explicit ? null : this.golem()
    const from = golem || archer || (this.on ? this.threat() : this.auto?.() && !this.combat.explicit ? this.group() : null)
    if (!from || this.afloat() || this.creeper(5) || this.inside()) return
    // An enderman steps into every gap: four hits while we laid stones, and as many
    // of ours would have killed him.
    if (from.name === 'enderman' && from.position.distanceTo(bot.entity.position) < 5 && this.open().length > 1) return
    // In the water blocks find no hold, and the shield stops a trident at once.
    if (bot.entity.isInWater && from.name === 'drowned' && from.equipment?.[0]?.name === 'trident') return
    const open = this.open().length
    const stones = this.survival.stones().reduce((n, i) => n + i.count, 0)
    if (open && stones <= open && Date.now() - (this.told ?? 0) > 10000) { this.told = Date.now(); this.log('survival', `${from.name} at ${from.position.distanceTo(this.bot.entity.position).toFixed(1)}: ${stones} blocks do not close ${open} gaps`) }
    if (open && stones > open) this.close(from).then((shut) => {
      if (shut && archer) this.leaveArchers()
      return shut && !golem && this.fight()
    }).then(() => golem ? this.outlast() : this.heal())
  }

  // Nobody goes out of a closed wall half dead: a bot with 2.7 health dug on at
  // once, and the next arrow killed it. Until we are well, no longer get any
  // better, or the wall has a hole. The task waits: bot.hazard says 'siege'.
  async heal() {
    const { bot } = this
    if (this.busy || bot.health <= 0 || bot.health >= 16 || this.open().length) return
    this.busy = true
    const from = bot.health
    const t0 = Date.now()
    let best = from
    let food = bot.food
    let at = t0
    try {
      while (bot.health > 0 && bot.health < 16 && bot.health > best - 0.5 && !this.open().length && !this.inside() && Date.now() - at < 9000 && Date.now() - t0 < 60000) {
        if (bot.health > best || bot.food > food) { best = Math.max(best, bot.health); at = Date.now() }
        food = bot.food
        await sleep(100)
      }
    } finally { this.busy = false }
    this.log('survival', `behind the wall for ${((Date.now() - t0) / 1000).toFixed(0)} s: health ${from.toFixed(1)} -> ${bot.health.toFixed(1)}`)
  }

  // A creeper this near that sees us: then it is the sword and the legs, not the
  // blocks. One in half its diamond stood still behind three open sides for an archer
  // when the fuse ran out.
  creeper(r, lit = false) {
    const me = this.bot.entity.position
    return Object.values(this.bot.entities).some((e) => e.name === 'creeper' && e.isValid && e.position.distanceTo(me) < r && this.combat.canSee(e) && (!lit || this.combat.fusing(e)))
  }

  // Somebody walled in together with us. Three times in a row a husk stood in the cell
  // and hit, and we looked for him through the hole.
  inside() {
    const me = this.bot.entity.position
    return Object.values(this.bot.entities).find((e) => e.isValid && e !== this.bot.entity && isHostile(e) && Math.abs(e.position.y - me.y) < 1.5 && Math.hypot(e.position.x - me.x, e.position.z - me.z) < 0.5 + (e.width ?? 0.6) / 2)
  }

  // An iron golem that is after us, near enough to get at us in a moment. It
  // calms down after half a minute, and through a wall it reaches nobody.
  golem(r = 9) {
    const me = this.bot.entity.position
    return Object.values(this.bot.entities).find((e) => e.name === 'iron_golem' && e.position.distanceTo(me) < r && golemAfterUs(this.bot, e))
  }

  async outlast() {
    if (this.open().length) return
    this.busy = true
    const t0 = Date.now()
    try { while (this.bot.health > 0 && this.golem(20) && !this.open().length && Date.now() - t0 < 60000) await sleep(200) } finally { this.busy = false }
    this.log('survival', `waited ${((Date.now() - t0) / 1000).toFixed(0)} s for the golem to calm down`)
    return this.heal()
  }

  // The nearest archer that sees us and that no sword reaches.
  archer() {
    const me = this.bot.entity.position
    return Object.values(this.bot.entities)
      .filter((e) => e.isValid && ARCHER.test(e.name ?? '') && e.position.distanceTo(me) > 4 && e.position.distanceTo(me) < 24 && this.combat.canSee(e))
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0]
  }

  // Shot twice within three seconds at our work: a dig takes longer than archers
  // need, and standing still in their sight is how we died at a chasm.
  shot() {
    this.shots = this.shots.filter((t) => Date.now() - t < 3000)
    return this.shots.length >= 2 ? this.archer() : null
  }

  // Behind the wall the work goes on, through the rock. Not back out to them.
  leaveArchers() {
    this.shots = []
    for (const e of Object.values(this.bot.entities)) if (ARCHER.test(e.name ?? '')) this.combat.ignored?.set(e.id, Date.now() + 30000)
    this.combat.dropTarget?.()
  }

  // Swimming, with nothing under us and nothing beside: no block holds here, and
  // whoever tries it gets hit all the time. That is a case for the sword.
  afloat() {
    const f = this.feet()
    // Bobbing, we are above the water half of the time.
    const wet = [f, f.offset(0, -1, 0)].some((p) => this.bot.blockAt(p)?.name === 'water')
    return wet && ![new Vec3(0, -1, 0), ...SIDES].some((d) => this.bot.blockAt(f.plus(d))?.boundingBox === 'block')
  }

  // auto(): is a task running that wants to be left alone? Then a group that our
  // armour does not hold up against sends us behind a wall, also in the
  // Overworld: three zombies on hard kill a player without any in five hits.
  group() {
    const { bot, combat } = this
    const armour = armourPoints(bot)
    const many = armour < 10 ? 3 : armour < 16 ? 4 : 99
    const me = bot.entity.position
    const near = Object.values(bot.entities)
      .filter((e) => e !== bot.entity && e.isValid && e.name !== 'creeper' && isHostile(e) && Math.abs(e.position.y - me.y) < 4 && e.position.distanceTo(me) < 8)
      .filter((e) => combat.canSee(e))
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))
    return near.length >= many ? near[0] : null
  }

  // Walled in, with the enemy outside: open one side at foot height and crouch.
  // We see and hit their legs. Their eyes are above the hole, and a block between
  // us is thicker than they reach, so nothing comes back. Zombies, piglins and
  // brutes; whatever shoots, blows up or fits through the hole gets no hole.
  prey() {
    const me = this.bot.entity.position
    return Object.values(this.bot.entities).filter((e) => e.isValid && MELEE.test(e.name ?? '') && (e.height ?? 1.9) > 1.3 && Math.abs(e.position.y - me.y) < 0.6 && e.position.distanceTo(me) < 4.5)
  }

  small() {
    const me = this.bot.entity.position
    return Object.values(this.bot.entities).some((e) => e !== this.bot.entity && e.isValid && (e.name === 'creeper' && e.position.distanceTo(me) < 7 || isHostile(e) && (e.height ?? 1.9) <= 1.3 && e.position.distanceTo(me) < 5))
  }

  // The point of e to hit through the hole on side v, or null: the lowest strip
  // of its near side, seen from the crouching eye under the edge of the block.
  aim(e, v) {
    const f = this.feet()
    const eye = this.bot.entity.position.offset(0, 1.27, 0)
    const w = (e.width ?? 0.6) / 2
    const side = v.x ? 'x' : 'z'
    const across = v.x ? 'z' : 'x'
    const s = v.x || v.z
    const wall = f[side] + (s > 0 ? 1 : 0) // the plane our cell ends at
    const face = e.position[side] - s * w
    const far = wall + s // the plane behind the hole
    const lat = Math.max(e.position[across] - w + 0.05, Math.min(eye[across], e.position[across] + w - 0.05))
    const p = eye.clone()
    p[side] = face + s * 0.02
    p[across] = lat
    for (const h of [0.5, 0.35, 0.2, 0.08]) {
      p.y = e.position.y + h
      if (p.distanceTo(eye) > 2.95) continue
      // where the line of sight is when it enters and leaves the hole
      const ok = [wall, far].every((plane) => {
        const t = (plane - eye[side]) / (p[side] - eye[side])
        if (t >= 1) return true
        const y = eye.y + (p.y - eye.y) * t
        const a = eye[across] + (p[across] - eye[across]) * t
        return y < f.y + 0.98 && y > f.y && a > f[across] + 0.02 && a < f[across] + 0.98
      })
      if (ok) return p.clone()
    }
    return null
  }

  async fight() {
    const { bot, combat, survival } = this
    if (this.busy || !this.prey().length || this.small() || bot.health <= 0) return
    const sword = bot.inventory.items().filter((i) => /_(sword|axe)$/.test(i.name)).sort((a, b) => dps(b) - dps(a))[0]
    if (!sword) return
    this.busy = true
    const t0 = Date.now()
    const f = this.feet()
    let hole = null
    let hits = 0
    let seen = Date.now()
    let hp = bot.health
    let stop = null
    const shut = async () => {
      if (!hole) return
      const p = f.plus(hole)
      for (let i = 0; i < 8 && bot.blockAt(p)?.boundingBox !== 'block' && bot.health > 0; i++) { if (!(await survival.fillCell(p))) await sleep(60) }
      hole = null
    }
    try {
      bot.handBusy = true
      await this.centre()
      while (Date.now() - t0 < 40000 && bot.health > 0) {
        if (bot.hazard && bot.hazard !== 'siege') { stop = bot.hazard; break }
        if (!this.feet().equals(f)) { stop = 'pushed out'; break }
        if (this.small()) { stop = 'something small or a creeper'; break }
        if (this.inside()) { stop = 'one of them in here'; break }
        if (bot.health < hp - 0.5) { stop = 'hurt'; break }
        hp = Math.max(hp, bot.health)
        const foes = this.prey()
        if (!foes.length && Date.now() - seen > 1500) break
        const pick = foes.map((e) => ({ e, v: SIDES.reduce((a, b) => b.dot(e.position.minus(f.offset(0.5, 0, 0.5))) > a.dot(e.position.minus(f.offset(0.5, 0, 0.5))) ? b : a) }))
        if (!hole && pick.length) {
          // the side most of them stand on
          const v = SIDES.map((s) => ({ s, n: pick.filter((q) => q.v === s).length })).sort((a, b) => b.n - a.n)[0].s
          const p = f.plus(v)
          const b = bot.blockAt(p)
          const head = bot.blockAt(p.offset(0, 1, 0))
          if (b?.boundingBox !== 'block' || !b.diggable || head?.boundingBox !== 'block' || /gravel|sand$/.test(head.name) || /chest|spawner|obsidian/.test(b.name) || SIDES.some((d) => /lava|water/.test(bot.blockAt(p.plus(d))?.name ?? ''))) { stop = 'no hole there'; break }
          const tool = bot.pathfinder?.bestHarvestTool?.(b)
          if (tool) await bot.equip(tool, 'hand')
          await bot.dig(b, true)
          hole = v
          seen = Date.now()
          await bot.equip(bot.inventory.items().find((i) => i.type === sword.type) ?? sword, 'hand')
          bot.setControlState('sneak', true)
          await sleep(60)
          continue
        }
        const shot = hole && foes.map((e) => ({ e, p: this.aim(e, hole) })).find((q) => q.p)
        if (shot) {
          seen = Date.now()
          bot.lookAt(shot.p, true)
          if (combat.cd.ready() && !sweptPeace(bot, shot.e) && combat.cd.tick - (combat.lastHurt.get(shot.e.id) ?? -100) >= 10) { bot.attack(shot.e); hits++; await sleep(50) }
        } else if (hole && Date.now() - seen > 2500) {
          // They stand on another side now, or nobody comes.
          await shut()
          if (!pick.length || hits === 0 && Date.now() - t0 > 12000) break
          seen = Date.now()
        }
        await sleep(25)
      }
    } catch (err) { stop = err.message } finally {
      try { await shut() } catch {}
      bot.setControlState('sneak', false)
      bot.handBusy = false
      this.busy = false
      this.after = Date.now() + 200
      this.log('survival', `through the hole: ${hits} hits in ${((Date.now() - t0) / 1000).toFixed(1)} s, health ${bot.health.toFixed(1)}${stop ? `, ended by ${stop}` : ''}`)
    }
    return hits
  }

  // Who is worth hiding from: one of the heavy ones in sight, two of the others,
  // or any of them once we are hurt.
  threat() {
    const bot = this.bot
    const me = bot.entity.position
    const near = Object.values(bot.entities)
      .filter((e) => e !== bot.entity && e.isValid && e.name !== 'creeper' && isHostile(e) && Math.abs(e.position.y - me.y) < 6)
      .map((e) => ({ e, d: e.position.distanceTo(me) }))
      .filter(({ e, d }) => d < (HEAVY.test(e.name) ? 12 : ARCHER.test(e.name) && bot.health <= 13 ? 16 : 7) && this.combat.canSee(e))
      .sort((a, b) => a.d - b.d)
    if (!near.length) return null
    // Under the open sky two zombies are work for the sword. This was left on
    // after the Nether, and one in full diamond died laying blocks among trees.
    const many = /nether/.test(bot.game?.dimension ?? 'nether') || armourPoints(bot) < 16 ? 1 : 99
    return near.find(({ e }) => HEAVY.test(e.name))?.e ?? (near.length > many || bot.health <= 11 ? near[0].e : null)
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
    // A chest beside our head is no wall: they climb on it and hit over it.
    const over = sides.map((v) => f.plus(v).offset(0, 1, 0)).filter((p) => /chest/.test(bot.blockAt(p)?.name ?? '')).map((p) => p.offset(0, 1, 0))
    return [...sides.map((v) => f.plus(v)), ...sides.map((v) => f.plus(v).offset(0, 1, 0)), ...over, f.offset(0, 2, 0)]
      .filter((p) => free(p) && !(this.looting && p.equals(this.looting.offset(0, 1, 0)))) // a covered chest does not open
  }

  // What to put down to close cell p of open(). A lid needs something beside it
  // to hold on to: in a high room that is one more block, on the ring once the
  // lid is all that is left. Not on a chest, which would not open any more.
  // Null when there is no way yet.
  blockFor(p, last) {
    const solid = (q) => this.bot.blockAt(q)?.boundingBox === 'block'
    // Over a drop there is nothing to hold on to either: first a block against
    // the side of the one we stand on, and the wall goes on top of it.
    const f = this.feet()
    const under = p.offset(0, -1, 0)
    if (p.y === f.y && !solid(under) && solid(f.offset(0, -1, 0)) && !SIDES.some((v) => solid(p.plus(v)))) return under
    if (!p.equals(f.offset(0, 2, 0)) || SIDES.some((v) => solid(p.plus(v)))) return p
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

  inWay(p, room) { return !!this.blocker(p, room) }

  blocker(p, room = 0.2) {
    return Object.values(this.bot.entities).find((e) => {
      if (e === this.bot.entity || !e.isValid || !SOLID.test(e.type)) return false
      const w = (e.width ?? 0.6) / 2
      const q = e.position
      return q.x + w > p.x - room && q.x - w < p.x + 1 + room && q.z + w > p.z - room && q.z - w < p.z + 1 + room && q.y + (e.height ?? 1.9) > p.y && q.y < p.y + 1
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
    this.closing = true
    const t0 = Date.now()
    if (from) this.log('survival', `${from.name} at ${from.position.distanceTo(bot.entity.position).toFixed(1)}: walling in`)
    const failed = new Map()
    let left = []
    let pause = 400
    let shoves = 0
    let fewest = 99
    let gain = t0 // when a gap was closed last
    const before = bot.health
    try {
      for (let i = 0; i < 8 && bot.handBusy; i++) await sleep(50)
      if (bot.targetDigBlock) bot.stopDigging()
      bot.handBusy = true
      // The next cell to close, or none while someone stands in every gap. One
      // knocked back is barely out of it and returns within half a second, so
      // that cell is tried too; the server's no costs a single tick.
      const next = () => {
        left = this.open(from).filter((p) => (failed.get(String(p)) ?? 0) < 4)
        const free = (room) => left.find((q) => !this.inWay(q, room) && this.blockFor(q, left.length === 1))
        return free(0.2) ?? free(0)
      }
      while (Date.now() - t0 < 8000 && bot.health > 0) {
        if (bot.hazard === 'lava' || bot.hazard === 'fall') break
        let p = next()
        if (!left.length || !survival.stones().length) break
        if (left.length > 1 && this.creeper(5, true)) { pause = 1500; break } // its fuse is shorter than our work
        if (left.length < fewest) { fewest = left.length; gain = Date.now() }
        // It does not work out here, and every second of it costs health: fight.
        if (Date.now() - gain > 2500) { pause = 8000; break }
        // Someone stands in a gap. The heavy ones: away, straight down, before the
        // others come. A lesser one: a hit, with whatever is in the hand, knocks it
        // out of the gap for long enough to close it.
        // A piglin that has nothing against us does not step aside either, and the
        // brutes come in past it: angry company outside a closed wall costs nothing.
        const inGap = left.map((q) => this.blocker(q)).filter((e) => e && e.type !== 'player' && e.name !== 'creeper')
        // Two or more in the gaps and they are winning: ten health went in here while we shoved
        // and laid blocks. In good armour the sword clears them sooner than the wall goes up.
        if (inGap.length > 1 && bot.health < before - 3 && armourPoints(bot) >= 16 && !inGap.some((e) => HEAVY.test(e.name)) && bot.inventory.items().some((i) => /^(iron|diamond|netherite)_sword$/.test(i.name))) { pause = 8000; break }
        const foe = inGap.find((e) => isHostile(e)) ?? (p ? undefined : inGap[0])
        const heavy = foe && HEAVY.test(foe.name)
        if ((heavy || foe && !isHostile(foe)) && await this.burrow()) break
        if (foe && !p && shoves++ < 10) {
          const stone = survival.stones()[0] // in the hand now: the gap is open for a few ticks only
          if (stone && bot.heldItem?.type !== stone.type) await bot.equip(stone, 'hand')
          bot.lookAt(foe.position.offset(0, foe.height * 0.7, 0), true)
          bot.attack(foe)
          for (let i = 0; i < 20 && !next(); i++) await sleep(15)
          continue
        }
        if (foe && !p && !heavy && await this.burrow()) break
        if (p) {
          bot.handBusy = true
          // A hit or a fight moves us off the middle, or into another cell.
          await this.centre()
          p = next()
          if (!p) { await sleep(15); continue }
          const began = Date.now()
          const ok = await survival.fillCell(this.blockFor(p, left.length === 1))
          if (process.env.DEBUG_WALL) this.log('debug', `wall ${p}: ${ok ? 'closed' : 'refused'} at ${Date.now() - t0} ms, us at ${bot.entity.position.x.toFixed(2)} ${bot.entity.position.y.toFixed(2)} ${bot.entity.position.z.toFixed(2)}, holding ${bot.heldItem?.name}`)
          // A no that comes at once, nothing there to hold on to, does not get
          // better by asking again: this went round for eight seconds without
          // letting anything else run, while two drowned killed us.
          const at = Date.now() - began < 5
          if (!ok && (at || !this.inWay(p, 0.7))) failed.set(String(p), (failed.get(String(p)) ?? 0) + 1)
          if (!ok && at) await sleep(15)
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
      this.closing = false
      this.after = Date.now() + pause
    }
    const shut = !this.open().length
    if (shut) this.stats.closed++
    if (from) this.log('survival', `${shut ? 'walled in' : `${this.open().length} sides still open`} after ${Date.now() - t0} ms, health ${bot.health.toFixed(1)}`)
    return shut
  }
}
