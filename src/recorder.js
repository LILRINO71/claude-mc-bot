// Writes down what the bot does, and finds its mistakes by itself. In the log folder:
//   <name>-<date>.log       every log line, in a fight also one line a second
//   <name>-problems.jsonl   what went wrong, each with the ten seconds before it

import fs from 'node:fs'
import path from 'node:path'

const MAX = 50e6 // bytes a day: a loop that logs every tick must not fill the disk
const KEEP = 10 // seconds of samples
const PAUSE = 20 // seconds before the same kind of problem is written again
const AGAIN = 6 // times the same failure within WITHIN, and the bot is going round in circles
const WITHIN = 300 // seconds
const FAILURE = /failed|gave up|^gather: |cannot |no way /

export class Recorder {
  constructor(dir, name) {
    this.dir = dir
    this.name = name
    this.size = 0
    this.lines = new Map() // log text without its numbers -> times seen this second
    this.failures = new Map() // the same for failures -> when, in the last minutes
    this.queue = [] // [file, text], not on the disk yet
    fs.mkdirSync(dir, { recursive: true })
    process.on('exit', () => this.flush())
  }

  // A busy disk once took three seconds for one line, and nothing of the bot ran
  // meanwhile. So the disk works on its own, one piece at a time and in order.
  async write(file, text) {
    this.queue.push([file, text])
    if (this.writing) return
    this.writing = true
    while (this.queue.length) {
      const [to] = this.queue[0]
      let n = 0
      while (this.queue[n]?.[0] === to) n++
      this.piece = [to, this.queue.splice(0, n).map((q) => q[1]).join('')]
      try { await fs.promises.appendFile(...this.piece) } catch {}
      this.piece = null
    }
    this.writing = false
  }

  // At the end, and when a loop never lets the disk have its turn. The piece on
  // its way may be written twice: better than not at all.
  flush() {
    for (const [file, text] of [...(this.piece ? [this.piece] : []), ...this.queue.splice(0)]) try { fs.appendFileSync(file, text) } catch {}
    this.piece = null
  }

  // One log line, from log() in daemon.js.
  line(kind, text) {
    const key = `${kind} ${text}`.replace(/-?\d+(\.\d+)?/g, '#')
    const n = (this.lines.get(key) ?? 0) + 1
    this.lines.set(key, n)
    if (kind !== 'problem' && kind !== 'chat' && FAILURE.test(text) && !text.includes('variant')) {
      const k = key.replace(/\(try #\)/, '').slice(0, 160)
      this.failures.set(k, [...(this.failures.get(k) ?? []), Date.now()])
    }
    const now = new Date().toISOString()
    // A loop that never lets go: the watch below never gets its turn.
    if (n === 300) this.note({ t: now, kind: 'loop', text: `300 times without a pause: ${key.slice(0, 120)}` })
    if (n >= 300 && n % 300 === 0) this.flush()
    const file = path.join(this.dir, `${this.name}-${now.slice(0, 10)}.log`)
    if (file !== this.file) { this.file = file; this.size = fs.existsSync(file) ? fs.statSync(file).size : 0 }
    const s = `${now.slice(11, 23)} ${kind}: ${text}\n`
    this.size += s.length
    if (this.size < MAX) this.write(file, s)
  }

  note(p) { this.write(path.join(this.dir, `${this.name}-problems.jsonl`), `${JSON.stringify(p)}\n`) }

  problems(n = 20) {
    this.flush()
    try { return fs.readFileSync(path.join(this.dir, `${this.name}-problems.jsonl`), 'utf8').trim().split('\n').slice(-n).map((l) => JSON.parse(l)) } catch { return [] }
  }

  // Failures that came back AGAIN times: [[which, how often]].
  again(now = Date.now()) {
    const out = []
    for (const [k, times] of this.failures) {
      const late = times.filter((t) => now - t < WITHIN * 1000)
      if (late.length >= AGAIN) out.push([k, `${late.length} times in ${Math.round((now - late[0]) / 1000)} s`])
      if (!late.length || late.length >= AGAIN) this.failures.delete(k)
      else this.failures.set(k, late)
    }
    return out
  }

  watch(bot, log) {
    let last = [] // samples, one a second
    let fight = null
    let hits = [] // ms of every hit on us by a player
    let at = Date.now()
    let still = null // where a task has not got on since, and how it looked
    const said = new Map()

    const problem = (kind, text) => {
      if (Date.now() - (said.get(kind) ?? 0) < PAUSE * 1000) return
      said.set(kind, Date.now())
      log('problem', `${kind}: ${text}`)
      this.note({ t: new Date().toISOString(), kind, text, task: bot.actions?.task?.name ?? null, before: last.slice(-KEEP) })
    }

    const endFight = (how) => {
      if (!fight) return
      const c = bot.reflex.combat
      const his = c.foe.seen.get(fight.name)
      if (his) log('fight', `${fight.name} used ${his.pops} totems, ${his.apples} apples, ${his.pearls} pearls`)
      const used = Object.entries({ swaps: c.stats.swaps, smash: c.tricks.stats.smash, dive: c.tricks.stats.dive, lunge: c.tricks.stats.lunge, shots: c.bow.shots, webs: c.webs.placed, cuts: c.webs.cuts, pearls: c.pearls.thrown, apples: c.stats.gapples, pops: c.stats.totemPops, swings: c.stats.swings })
        .map(([k, v]) => `${k} ${v - fight.was[k]}`).join(', ')
      log('fight', `over with ${fight.name}: ${how}, ${((Date.now() - fight.from) / 1000).toFixed(0)} s, dealt ${fight.dealt.toFixed(0)}, taken ${fight.taken.toFixed(0)}, ${used}`)
      fight = null
    }

    const onHurt = (e, source) => {
      if (e === bot.entity && source?.type === 'player' && source !== bot.entity) { hits.push(Date.now()); begin(source) }
    }
    const begin = (e) => {
      if (fight?.id === e.id) { fight.seen = Date.now(); return }
      endFight('another one came')
      const c = bot.reflex.combat
      fight = {
        id: e.id, name: e.username, from: Date.now(), seen: Date.now(), dealt: 0, taken: 0, gainAt: Date.now(), hp: bot.health, his: c.healthOf(e),
        was: { swaps: c.stats.swaps, smash: c.tricks.stats.smash, dive: c.tricks.stats.dive, lunge: c.tricks.stats.lunge, shots: c.bow.shots, webs: c.webs.placed, cuts: c.webs.cuts, pearls: c.pearls.thrown, apples: c.stats.gapples, pops: c.stats.totemPops, swings: c.stats.swings },
      }
      log('fight', `with ${e.username}, ${e.position.distanceTo(bot.entity.position).toFixed(0)} blocks away`)
    }

    const second = () => {
      const now = Date.now()
      if (now - at > 4000) problem('froze', `nothing ran for ${((now - at) / 1000).toFixed(0)} s`)
      at = now
      for (const [k, n] of this.lines) if (n >= 10) problem('loop', `${n} times in a second: ${k.slice(0, 120)}`)
      this.lines.clear()
      for (const [k, text] of this.again(now)) problem(`again ${k}`, text)
      const c = bot.reflex?.combat
      const me = bot.entity
      if (!c || !me || bot.health <= 0) return
      if (c.target?.type === 'player') begin(c.target)
      const e = fight && bot.entities[fight.id]
      const d = e ? e.position.distanceTo(me.position) : null
      const s = {
        s: Math.round(now / 1000), hp: +bot.health.toFixed(1), at: me.position.floored().toArray().join(' '), water: !!me.isInWater, fly: !!me.elytraFlying,
        hand: bot.heldItem?.name ?? null, doing: c.tricks.busy ?? (c.eatingGapple ? 'apple' : c.bow.drawn ? 'bow' : c.running ? 'running' : bot.hazard ?? (bot.pathfinder?.goal ? 'path' : null)),
        target: c.target?.username ?? c.target?.name ?? null, dist: d === null ? null : +d.toFixed(1), up: e ? +(e.position.y - me.position.y).toFixed(1) : null, his: e ? +c.healthOf(e).toFixed(1) : null,
      }
      last.push(s)
      if (last.length > 30) last.shift()

      if (fight) {
        if (e) {
          const his = c.healthOf(e)
          if (his < fight.his) { fight.dealt += fight.his - his; fight.gainAt = now }
          fight.his = his
          fight.seen = now
        }
        if (bot.health < fight.hp) fight.taken += fight.hp - bot.health
        fight.hp = bot.health
        log('sample', `hp ${s.hp} at ${s.at}${s.water ? ' water' : ''}${s.fly ? ' gliding' : ''} hand ${s.hand} doing ${s.doing} target ${s.target} | ${fight.name} ${e ? `${s.dist} away, ${s.up} up, hp ${s.his}` : 'out of sight'}`)
        hits = hits.filter((t) => now - t < 10000)
        const ten = last.slice(-KEEP)
        const went = Math.max(...ten.map((q) => q.at.split(' ').reduce((n, v, i) => n + Math.abs(v - s.at.split(' ')[i]), 0)))
        const idle = now - fight.gainAt > 10000 && ten.length === KEEP && now - fight.from > 10000
        if (hits.length >= 3 && ten.length >= 5 && ten.slice(-5).every((q) => q.target !== fight.name && !q.doing)) problem('ignored', `${fight.name} hit us ${hits.length} times in 10 s from ${s.dist} blocks away and we did nothing`)
        else if (idle && went < 4 && d > 6) problem('stood still', `${fight.name} is ${s.dist} away, we did not move and did not hurt him for 10 s`)
        else if (idle && e && !e.isInWater && ten.every((q) => q.water)) problem('in the water', `10 s without a hit on ${fight.name}, who is ${s.dist} away`)
        else if (idle && now - fight.gainAt > 20000 && d > 12) problem('not closing', `20 s without a hit on ${fight.name}, who is ${s.dist} away`)
        if (s.doing === 'apple' && d < 4 && hits.some((t) => now - t < 1500)) problem('ate under his nose', `hp ${s.hp}, ${fight.name} ${s.dist} away`)
        if (!e && now - fight.seen > 20000) endFight('he is gone')
        else if (now - Math.max(fight.gainAt, hits.at(-1) ?? 0, fight.from) > 45000) endFight('nobody hit for 45 s')
      }

      // A task that neither moves nor changes the bag for a minute.
      const look = `${bot.inventory.items().map((i) => `${i.name}${i.count}`).join()}|${bot.experience?.points}`
      if (!bot.actions?.task || !still || still.look !== look || still.task !== bot.actions.task || still.pos.distanceTo(me.position) > 3) still = { look, task: bot.actions?.task, pos: me.position.clone(), at: now }
      else if (now - still.at > 60000) { problem('stuck', `${bot.actions.task.name} has got nowhere for a minute at ${s.at}`); still.at = now }
    }

    const onDeath = () => {
      problem('died', `${fight ? `against ${fight.name}, ` : ''}${bot.actions?.task?.name ?? 'no task'}, at ${bot.entity.position.floored()}`)
      endFight('we died')
      last = []
    }
    const onDead = (e) => { if (fight && e.id === fight.id) endFight('he died') }
    const timer = setInterval(() => { try { second() } catch (err) { log('error', `recorder: ${err.message}`) } }, 1000)
    bot.on('entityHurt', onHurt)
    bot.on('death', onDeath)
    bot.on('entityDead', onDead)
    bot.once('end', () => clearInterval(timer))
    bot.actions.register('problems', 'What went wrong lately, found by the bot itself. args: {count?=10}', ({ count = 10 } = {}) => this.problems(Number(count)).map(({ t, kind, text, task }) => ({ t, kind, text, task })))
  }
}
