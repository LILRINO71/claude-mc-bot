// Many bots at once, each alone in its own part of a world, each with one job.
// Usage: node test/fleet.js <tests.json> [bots at once]
//   PORTS=25590,25591: local test servers, bots are shared out over them
//   WILD=25590: only these servers let creatures spawn by themselves, for the
//   tests on natural ground. That costs a server 80 creatures for each bot.
//   REPEAT=2: run every test that often. ONLY=a,b: only these tests
//   FREE_GB=4, MAX_TICK=42: start no more bots with less free memory than
//   this, or while the servers need longer than this for a tick
// One connection per server carries all commands, so replies cannot mix.
// Results go to <tests>.results.json, the log of each bot to <tests>.logs/.

import { Rcon } from 'rcon-client'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const file = process.argv[2]
const AT_ONCE = Number(process.argv[3] ?? 100)
const PORTS = (process.env.PORTS ?? '25590,25591,25592').split(',').map(Number)
const WILD = (process.env.WILD ?? String(PORTS[0])).split(',').map(Number)
const DAYS = !!process.env.DAYS // let the nights come
const only = process.env.ONLY?.split(',')
const BASE = Number(process.env.CONTROL ?? 4100)
const FREE = Number(process.env.FREE_GB ?? 4)
const MAX_TICK = Number(process.env.MAX_TICK ?? 42) // a server has 50 ms a tick; past that every bot reacts late
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const logs = file.replace(/\.json$/, '.logs')
fs.mkdirSync(logs, { recursive: true })

const servers = await Promise.all(PORTS.map(async (port) => {
  const rcon = await Rcon.connect({ host: '127.0.0.1', port: port + 5, password: 'localtest', timeout: 45000 })
  let tail = Promise.resolve()
  const me = { port, rcon, lane: Number(process.env.LANE ?? 0), busy: 0, wild: WILD.includes(port), free: [] }
  // A server without memory still takes a command and never answers. Then all
  // its tests end as broken, and the others get the rest of the list.
  me.cmd = (c) => {
    const p = tail.then(() => { if (me.hung) throw new Error(`the server on ${port} hangs`); return rcon.send(c) })
    tail = p.catch((err) => { if (!me.hung && /timeout/i.test(err.message)) { me.hung = true; console.log(`-- the server on ${port} no longer answers: no more tests there`) } })
    return p
  }
  return me
}))
for (const s of servers) for (const c of [`gamerule spawn_mobs ${s.wild}`, `time set ${DAYS ? 'day' : 'noon'}`, `gamerule advance_time ${DAYS}`, 'gamerule advance_weather false', 'weather clear', 'gamerule spawn_radius 0']) await s.cmd(c).catch(() => {})

const GEAR = { leather: 'leather', iron: 'iron', diamond: 'diamond', netherite: 'netherite', nether: 'diamond' }
const PARTS = { head: 'helmet', chest: 'chestplate', legs: 'leggings', feet: 'boots' }
const BANNED = /^(time|weather|tick|gamerule|difficulty|stop|op|deop|ban|whitelist|kick|reload|save|spreadplayers)\b|kill @e(?!\[[^\]]*tag=)/

class Bot {
  constructor(server, name, control, log) {
    this.server = server
    this.name = name
    this.url = `http://127.0.0.1:${control}`
    this.child = spawn(process.execPath, ['--max-old-space-size=1500', path.join(root, 'src/daemon.js'), '--host', '127.0.0.1', '--port', String(server.port), '--name', name, '--control', String(control), '--memory', 'off', '--logs', process.env.BOT_LOGS ?? 'off'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LOG_HURT: '1', DEBUG_TUNNEL: '1' } })
    try { os.setPriority(this.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch {}
    const out = fs.createWriteStream(log)
    this.deaths = 0
    this.ended = null
    this.last = ''
    const take = (d) => {
      const s = d.toString()
      out.write(s)
      for (const l of s.split('\n')) {
        if (l.includes('status: died')) this.deaths++
        const m = l.match(/task: (done|failed|stopped): (.*)/)
        if (m) this.ended = { how: m[1], text: m[2].slice(0, 200) }
        if (l.trim()) this.last = l.slice(0, 200)
      }
    }
    this.child.stdout.on('data', take)
    this.child.stderr.on('data', take)
    this.child.on('exit', () => { this.gone = true; out.end() })
  }

  async api(p, body) {
    const r = await fetch(this.url + p, { signal: AbortSignal.timeout(15000), ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })
    return r.json()
  }

  async up(ms = 60000) {
    for (const end = Date.now() + ms; Date.now() < end && !this.gone;) { try { if ((await this.api('/health')).connected) return } catch {} await sleep(500) }
    throw new Error('did not connect')
  }

  at(c) { return this.server.cmd(`execute at ${this.name} run ${c}`) }
  async pos() { const m = (await this.server.cmd(`data get entity ${this.name} Pos`)).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/); return m ? m.slice(1).map(Number) : null }

  // at: [x, z] on the surface, to play a place from an earlier run again
  async place(where, x, z, at) {
    const { cmd } = this.server
    if (at) [x, z] = at
    let far = 0
    if (where === 'bastion') { // in closed rock beside the nearest one
      const m = (await cmd(`execute in the_nether positioned ${x} 40 ${z} run locate structure bastion_remnant`)).match(/\[(-?\d+), ~, (-?\d+)\]/)
      if (!m) throw new Error('no bastion near')
      x = Number(m[1]) + 60
      z = Number(m[2]) + 10
      where = 'nether'
      far = 12000 // the bot has to have the whole bastion in sight
    }
    const dim = where === 'nether' ? 'the_nether' : 'overworld'
    const y = where === 'rock' ? -30 : where === 'nether' ? 40 : 200
    await cmd(`gamemode spectator ${this.name}`)
    await cmd(`execute in ${dim} run tp ${this.name} ${x + 0.5} ${y} ${z + 0.5}`)
    for (let i = 0; i < 90; i++) { if (/passed/.test(await cmd(`execute in ${dim} if loaded ${x} ${y} ${z} if loaded ${x + 24} ${y} ${z + 24} if loaded ${x - 24} ${y} ${z - 24}`))) break; await sleep(1000) }
    await sleep(2000 + far)
    const in_ = (c) => cmd(`execute in ${dim} run ${c}`)
    await in_(`kill @e[type=!player,x=${x - 40},z=${z - 40},y=${where === 'surface' ? 40 : y - 60},dx=80,dy=120,dz=80]`) // from an earlier test
    if (where === 'surface') {
      // Dry land near by, as a world spawn is: not the middle of a sea, and not the
      // bottom of a ravine or a ledge on a cliff. Only on chunks the server has
      // loaded in its own time: asked for at once they stop it for seconds.
      const height = async (a, b) => {
        const m = await cmd(`execute in overworld positioned ${a} 0 ${b} positioned over motion_blocking_no_leaves summon marker run data get entity @s Pos[1]`)
        return Number(m.match(/(-?[\d.]+)d?\s*$/)?.[1] ?? NaN)
      }
      const ring = []
      for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) ring.push([i * 20, j * 20])
      ring.sort((p, q) => Math.hypot(...p) - Math.hypot(...q))
      let found = !!at
      if (at) this.spot = at
      else for (const [ox, oz] of [[0, 0], [220, 0], [-220, 0], [0, 220], [0, -220]]) {
        await in_(`tp ${this.name} ${x + ox} 200 ${z + oz}`)
        const there = (a, b) => cmd(`execute in overworld if loaded ${a} 0 ${b}`).then((m) => /passed/.test(m))
        for (let i = 0; i < 40 && !(await Promise.all([there(x + ox, z + oz), there(x + ox + 48, z + oz + 48), there(x + ox - 48, z + oz - 48)])).every(Boolean); i++) await sleep(500)
        for (const [dx, dz] of ring) {
          const [a, b] = [x + ox + dx, z + oz + dz]
          if (!/passed/.test(await cmd(`execute in overworld positioned ${a} 0 ${b} if loaded ~10 ~ ~10 if loaded ~-10 ~ ~-10 positioned over motion_blocking_no_leaves unless block ~ ~-1 ~ water unless block ~ ~-1 ~ lava unless block ~ ~-1 ~ #minecraft:logs`))) continue
          this.spot = [a, b]
          const h = await height(a, b)
          const round = await Promise.all([[10, 0], [-10, 0], [0, 10], [0, -10]].map(([p, q]) => height(a + p, b + q)))
          if (round.every((r) => Math.abs(r - h) <= 8)) { found = true; break }
        }
        await cmd('kill @e[type=marker]')
        if (found) break
      }
      if (!found) throw new Error('no fair ground near')
    } else if (where === 'sky') {
      for (const h of [184, 200, 216]) await in_(`fill ${x - 24} ${h} ${z - 24} ${x + 24} ${h + 12} ${z + 24} air`)
      await in_(`fill ${x - 15} 199 ${z - 15} ${x + 15} 199 ${z + 15} stone`)
      await in_(`tp ${this.name} ${x + 0.5} 200 ${z + 0.5}`) // it sank while it waited
      // Ladders and torches of an earlier test drop as items when their wall goes.
      await sleep(300)
      await in_(`kill @e[type=item,x=${x - 40},z=${z - 40},y=${y - 60},dx=80,dy=120,dz=80]`)
    } else {
      const rock = where === 'rock' ? 'deepslate' : 'netherrack'
      await in_(`fill ${x - 15} ${y - 7} ${z - 15} ${x + 15} ${y + 7} ${z + 15} ${rock}`)
      await in_(`fill ${x} ${y} ${z} ${x} ${y + 1} ${z} air`)
      await in_(`tp ${this.name} ${x + 0.5} ${y} ${z + 0.5}`)
    }
    // A spectator sinks through the ground: remember the spot, equip() goes back.
    const p = where === 'surface' ? await this.top(this.spot[0], this.spot[1]) : [x + 0.5, y, z + 0.5]
    this.home = `execute in ${dim} run tp ${this.name} ${p.join(' ')}`
  }

  // The first free block above the ground at (a, b), asked of the server.
  async top(a, b) {
    await this.server.cmd(`execute in overworld positioned ${a} 0 ${b} positioned over motion_blocking_no_leaves run tp ${this.name} ~0.5 ~ ~0.5`)
    return (await this.pos()).map((v, i) => (i === 1 ? Math.round(v) : v))
  }

  async equip(kit, gear) {
    const { cmd } = this.server
    await cmd(`clear ${this.name}`)
    await cmd(`effect clear ${this.name}`)
    if (GEAR[gear]) for (const [slot, part] of Object.entries(PARTS)) await cmd(`item replace entity ${this.name} armor.${slot} with minecraft:${gear === 'nether' && slot === 'feet' ? 'golden' : GEAR[gear]}_${part}`)
    for (const i of kit) await cmd(`give ${this.name} minecraft:${i.replace(/^minecraft:/, '')}`)
    await cmd(`gamemode survival ${this.name}`)
    if (this.home) await cmd(this.home)
    await cmd(`effect give ${this.name} minecraft:instant_health 1 10`)
    await cmd(`effect give ${this.name} minecraft:saturation 1 20`)
  }

  async bag() {
    const inv = {}
    for (const m of (await this.server.cmd(`data get entity ${this.name} Inventory`)).matchAll(/count: (\d+)[^{}]*?id: "minecraft:(\w+)"|id: "minecraft:(\w+)"[^{}]*?count: (\d+)/g)) { const k = m[2] ?? m[3]; inv[k] = (inv[k] ?? 0) + Number(m[1] ?? m[4]) }
    return inv
  }
}

let n = 0
async function runOne(t, server, id) {
  const row = { name: t.name, area: t.area, id, server: server.port, deaths: 0, low: 20 }
  // Natural ground is used up by a test, the other places are built anew.
  const lane = server.wild ? server.lane++ : server.free.shift() ?? server.lane++
  // Lanes lie on a grid, 1200 blocks apart: no two bots in sight.
  const x = 1500 + (lane % 12) * 1200
  const z = -6000 + Math.floor(lane / 12) * 1200
  const name = `F${BASE}_${id}` // two fleets on one server must not share names
  const tag = `f${id}`
  const bot = new Bot(server, name, BASE + id, path.join(logs, `${t.name}_${id}.log`))
  let foe = null
  const t0 = Date.now()
  try {
    const bad = [...(t.setup ?? []), ...(t.during ?? []).map((d) => d.cmd)].find((c) => BANNED.test(c))
    if (bad) throw new Error(`command not allowed: ${bad}`)
    await bot.up()
    await bot.place(t.where, x, z, t.at)
    await bot.equip(t.kit ?? [], t.gear)
    await sleep(1500)
    const from = await bot.pos()
    row.place = from?.map(Math.round)
    const cmds = async (c) => { let r; for (let i = 0; i < 25; i++) { r = await bot.at(c.replaceAll('TAG', tag).replaceAll('@p', name).replaceAll('FOE', foe?.name ?? '')); if (!/not loaded/.test(r)) break; await sleep(1000) } if (/not loaded|Failed to place|unknown|incorrect|expected|invalid|cannot|error|<--/i.test(r)) row.setup = `${c.slice(0, 120)} => ${r.slice(0, 160)}` }
    if (t.duel) {
      foe = new Bot(server, `E${id}`, BASE + 1000 + id, path.join(logs, `${t.name}_${id}_foe.log`))
      await foe.up()
      await foe.equip(t.duel.kit ?? [], t.duel.gear)
      await bot.at(`tp ${foe.name} ~8 ~ ~`)
      await sleep(1500)
    }
    for (const c of t.setup ?? []) await cmds(c)
    if (t.setup) await sleep(500) // the bot sees what was built a tick or two later
    bot.deaths = 0
    const start = Date.now()
    // "~12" is 12 from where we start, also in at and origin.
    const here = (args) => { for (const [i, k] of ['x', 'y', 'z'].entries()) if (/^~/.test(args[k])) args[k] = Math.floor(from[i]) + Number(args[k].slice(1) || 0); for (const v of [args.at, args.origin]) if (v) here(v); return args }
    // The other player fights us, unless the test gives him something else to do.
    if (foe) foe.api('/act', t.duel.act ? { action: t.duel.act.action, args: here({ ...t.duel.act.args }) } : { action: 'fight', args: { target: name } }).catch(() => {})
    if (t.act) {
      bot.ended = null
      const args = JSON.parse(JSON.stringify(t.act.args ?? {}).replaceAll('FOE', foe?.name ?? ''))
      await sleep(250) // let the bot see the setup first
      const r = await bot.api('/act', { action: t.act.action, args: here(args) })
      if (!r.ok && !t.pass.mayRefuse) throw new Error(`action refused: ${r.error}`)
      row.act = String(r.result ?? r.error ?? '').slice(0, 80)
    }
    const later = [...(t.during ?? [])].sort((a, b) => a.at - b.at)
    const dead = async () => foe ? foe.deaths > 0 : /failed|count: 0/i.test(await server.cmd(`execute if entity @e[tag=${tag}]`))
    while (Date.now() - start < t.seconds * 1000 && !bot.gone && bot.deaths <= (t.pass.deaths ?? 0)) {
      if (server.hung) throw new Error(`the server on ${server.port} hangs`)
      await sleep(500)
      while (later.length && Date.now() - start > later[0].at * 1000) await cmds(later.shift().cmd)
      const s = await bot.api('/state').catch(() => null)
      if (s?.health !== undefined) row.low = Math.min(row.low, s.health)
      if (later.length || Date.now() - start < 4000) continue
      if (t.pass.mobsDead ? await dead() && (!t.pass.taskDone || bot.ended) : t.act && bot.ended) break // the task notices the last kill a moment later
    }
    row.seconds = Math.round((Date.now() - start) / 1000)
    if (!t.pass.mobsDead) await sleep(1500) // a last burn or fall
    row.deaths = bot.deaths
    row.task = bot.ended
    const fails = []
    const p = t.pass
    if (bot.gone) fails.push('the bot program ended')
    if (bot.deaths > (t.pass.deaths ?? 0)) fails.push('died')
    if (p.minHealth && row.low < p.minHealth) fails.push(`health down to ${row.low}`)
    if (p.mobsDead && !(await dead())) fails.push(foe ? 'the opponent lives' : 'mobs left')
    if (p.says && !new RegExp(p.says).test(bot.ended?.text ?? '')) fails.push(`the task said ${bot.ended?.text ?? 'nothing'}`)
    if (p.taskDone && bot.ended?.how !== 'done') fails.push(`task: ${bot.ended ? `${bot.ended.how} ${bot.ended.text}` : 'not over'}`)
    if (p.has) { const bag = await bot.bag(); for (const [k, v] of Object.entries(p.has)) if ((bag[k] ?? 0) < v) fails.push(`${bag[k] ?? 0} of ${v} ${k}`) }
    if (p.moved) { const q = await bot.pos(); const d = q ? Math.hypot(q[0] - from[0], q[1] - from[1], q[2] - from[2]) : 0; if (d < p.moved) fails.push(`moved ${Math.round(d)} of ${p.moved}`) }
    if (p.dimension && !(await server.cmd(`data get entity ${name} Dimension`)).includes(p.dimension)) fails.push(`not in ${p.dimension}`)
    if (p.ifServer && !/passed/.test(await server.cmd(`execute at ${name} ${p.ifServer.replaceAll('TAG', tag).replaceAll('FOE', foe?.name ?? '').replace(/^execute /, '')}`))) fails.push(`not true: ${p.ifServer}`)
    row.fails = fails
    row.pass = !fails.length
  } catch (err) {
    row.pass = false
    row.broken = true
    row.fails = [err.message]
  } finally {
    row.last = bot.last
    if (!server.wild) server.free.push(lane)
    await server.cmd(`kill @e[tag=${tag}]`).catch(() => {})
    bot.child.kill()
    foe?.child.kill()
    row.total = Math.round((Date.now() - t0) / 1000)
  }
  return row
}

let tests = JSON.parse(fs.readFileSync(file, 'utf8'))
if (only) tests = tests.filter((t) => only.includes(t.name) || only.includes(t.area))
const queue = []
for (let r = 0; r < Number(process.env.REPEAT ?? 1); r++) queue.push(...tests)
const rows = []
const running = new Set()
let most = 0
let bots = 0 // a duel has two
let sum = 0
let looks = 0
let late = 0
const ticks = async () => { await Promise.all(servers.map(async (s) => { s.tick = Number((await s.cmd('tick query')).match(/([\d.]+) ?ms/)?.[1] ?? 0) }).map((p) => p.catch(() => {}))) }
(async () => { for (;;) { await ticks().catch(() => {}); sum += bots; looks++; if (servers.some((s) => s.tick > 50)) late++; await sleep(2500) } })()
const out = file.replace(/\.json$/, '.results.json')
const begin = Date.now()
while (queue.length || running.size) {
  if (servers.every((s) => s.hung) && !running.size) break
  while (queue.length && bots < AT_ONCE && os.freemem() / 2 ** 30 > FREE) {
    // The next test that a server with room can take.
    const free = servers.filter((s) => !s.hung && (s.tick ?? 0) < MAX_TICK)
    const next = queue.findIndex((t) => free.some((s) => s.wild === /surface|bastion/.test(t.where)))
    if (next < 0) break
    const [t] = queue.splice(next, 1)
    const server = free.filter((s) => s.wild === /surface|bastion/.test(t.where)).reduce((a, b) => (b.busy < a.busy ? b : a))
    const size = t.duel ? 2 : 1
    server.busy += size
    bots += size
    const job = runOne(t, server, ++n).then((row) => {
      server.busy -= size
      bots -= size
      running.delete(job)
      rows.push(row)
      fs.writeFileSync(out, JSON.stringify(rows, null, 1))
      console.log(`${row.pass ? 'ok  ' : row.broken ? 'TEST' : 'FAIL'} ${row.name}#${row.id} ${row.seconds ?? '-'} s, lowest ${row.low}${row.fails?.length ? ` | ${row.fails.join('; ')}` : ''}${row.setup ? ` | setup: ${row.setup}` : ''}`)
    })
    running.add(job)
    most = Math.max(most, bots)
    await sleep(700)
  }
  await Promise.race([...running, sleep(3000)])
  if (Math.floor((Date.now() - begin) / 60000) > (globalThis.min ?? 0)) {
    globalThis.min = Math.floor((Date.now() - begin) / 60000)
const mspt = servers.map((s) => s.tick)
    console.log(`-- ${globalThis.min} min: ${bots} bots at once, ${queue.length} waiting, ${(os.freemem() / 2 ** 30).toFixed(1)} GB free, tick ${mspt.join(' / ')} ms, load ${os.cpus().length} threads`)
  }
}
const ok = rows.filter((r) => r.pass).length
console.log(`FLEET ${ok} of ${rows.length} passed, ${rows.filter((r) => r.broken).length} broken tests, ${rows.reduce((s, r) => s + r.deaths, 0)} deaths, at most ${most} bots at once, ${Math.round(sum / looks)} on average, a server over 50 ms ${Math.round(100 * late / looks)}% of the time, ${Math.round((Date.now() - begin) / 60000)} min`)
process.exit(0)
