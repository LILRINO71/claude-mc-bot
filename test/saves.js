// Save points: the whole world with the bot in it, to play one moment again
// with other code instead of hours of run-up.
//   node test/saves.js watch <server folder> <bot name>
//       takes one at every new stage of a run and at every failure the bot
//       repeats (recorder.js, "again"), until it is stopped
//   node test/saves.js take <server folder> <bot name> <label>
//   node test/saves.js replay <label> <checkout> [minutes]
//       starts a copy on its own server and gives the bot the same order
// MC_PORT and CONTROL: where the bot plays. MEMORY: its memory folder.
// SAVES: where they are kept. SPEED: 20 * SPEED ticks a second in a replay.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import { cmd, closeRcon, startBot, sleep } from './lib.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SAVES = path.resolve(process.env.SAVES ?? path.join(root, '..', 'saves'))
const CONTROL = Number(process.env.CONTROL ?? 3130)
const MEMORY = process.env.MEMORY
const FREE = 15e9 // bytes the disk keeps
const MOST = 8 // failures kept
const STAGE = /^(?:next: (\w+)|(?:netherite|enchanted): (\w+) at )/
const [what, ...args] = process.argv.slice(2)
const api = (p) => fetch(`http://127.0.0.1:${CONTROL}${p}`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json())
const slug = (s) => s.replace(/[^a-z]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 60)
const props = (dir) => Object.fromEntries(fs.readFileSync(path.join(dir, 'server.properties'), 'utf8').split(/\r?\n/).filter((l) => /^[^#].*=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))

async function take(server, name, label, why = '') {
  const to = path.join(SAVES, label)
  if (fs.existsSync(to)) return
  const disk = fs.statfsSync(path.parse(SAVES).root)
  if (disk.bavail * disk.bsize < FREE) { console.log(`${label}: not saved, the disk is nearly full`); return }
  const state = await api('/state')
  const part = `${to}.part`
  fs.rmSync(part, { recursive: true, force: true })
  await cmd('save-off')
  try {
    await cmd('save-all flush')
    fs.cpSync(path.join(server, props(server)['level-name']), path.join(part, 'world'), { recursive: true, filter: (f) => !f.endsWith('session.lock') })
  } finally { await cmd('save-on') }
  fs.mkdirSync(path.join(part, 'memory'))
  if (MEMORY) for (const f of fs.readdirSync(MEMORY).filter((n) => n.startsWith(`${name}-`) && n.endsWith('.json'))) fs.copyFileSync(path.join(MEMORY, f), path.join(part, 'memory', f))
  const order = state.order ?? { name: String(state.task).split(' ')[0], args: { goal: String(state.task).split(' ')[1] } }
  fs.writeFileSync(path.join(part, 'info.json'), JSON.stringify({ name, server: path.resolve(server), order, why, at: state.position, dimension: state.dimension, bag: state.inventory, taken: new Date().toISOString() }, null, 1))
  fs.renameSync(part, to) // whole or not at all
  console.log(`SAVED ${label}: ${why}`)
}

async function watch(server, name) {
  let seq = null // what happened before we came does not count
  for (;; await sleep(2000)) {
    let r
    if (seq === null) { try { r = await api('/events?since=0'); seq = (r.events ?? r).at(-1)?.seq ?? 0 } catch {} continue }
    try { r = await api(`/events?since=${seq}`) } catch { continue }
    for (const e of r.events ?? r) {
      seq = Math.max(seq, e.seq)
      const again = e.kind === 'problem' && /^again (.*): (\d+ times in \d+ s)$/.exec(e.text)
      const stage = e.kind === 'survival' && STAGE.exec(e.text)
      if (e.kind === 'status' && e.text === 'died') console.log('DIED')
      if (!again && !stage) continue
      try {
        if (stage) { await take(server, name, `stage-${stage[1] ?? stage[2]}`, e.text); continue }
        console.log(`AGAIN ${again[1]}: ${again[2]}`)
        if (fs.existsSync(SAVES) && fs.readdirSync(SAVES).filter((n) => n.startsWith('again-')).length >= MOST) continue
        await take(server, name, `again-${slug(again[1])}`, e.text)
      } catch (err) { console.log(`not saved: ${err.message}`) }
    }
  }
}

async function replay(label, checkout, minutes = 10) {
  const from = path.join(SAVES, label)
  const info = JSON.parse(fs.readFileSync(path.join(from, 'info.json'), 'utf8'))
  const port = Number(process.env.MC_PORT)
  const dir = path.join(SAVES, `.replay-${port}`)
  const p = { ...props(info.server), 'server-port': port, 'query.port': port, 'rcon.port': port + 5, 'level-name': 'world', 'white-list': false, 'enforce-whitelist': false, 'server-ip': '127.0.0.1' }
  fs.rmSync(dir, { recursive: true, force: true })
  fs.cpSync(path.join(from, 'world'), path.join(dir, 'world'), { recursive: true })
  fs.cpSync(path.join(from, 'memory'), path.join(dir, 'memory'), { recursive: true })
  for (const f of ['server.jar', 'eula.txt', 'libraries', 'versions']) fs.cpSync(path.join(info.server, f), path.join(dir, f), { recursive: true })
  fs.writeFileSync(path.join(dir, 'server.properties'), Object.entries(p).map(([k, v]) => `${k}=${v}`).join('\n'))
  const java = spawn(process.env.JAVA ?? 'java', ['-Xms1G', '-Xmx3G', '-jar', 'server.jar', 'nogui'], { cwd: dir, stdio: ['ignore', fs.openSync(path.join(dir, 'console.log'), 'w'), 'ignore'] })
  let bot
  try {
    for (let i = 0; !fs.readFileSync(path.join(dir, 'console.log'), 'utf8').includes('RCON running'); i++) { if (i > 90 || java.exitCode !== null) throw new Error('the server did not start'); await sleep(1000) }
    await cmd(`tick rate ${20 * Number(process.env.SPEED ?? 1)}`)
    process.env.BOT_MEMORY = path.join(dir, 'memory')
    process.env.BOT_LOGS = path.join(from, 'logs')
    bot = startBot({ name: info.name, control: CONTROL, dir: path.resolve(checkout) })
    await bot.waitConnected()
    await sleep(3000)
    console.log(`${label}, taken because of "${info.why}": ${JSON.stringify(await bot.act(info.order.name, info.order.args))}`)
    const end = Date.now() + minutes * 60000
    let over = null
    while (Date.now() < end && !over && bot.child.exitCode === null) { await sleep(1000); over = bot.child.output.join('').match(/task: (?:done|failed): .*/)?.[0] ?? null }
    const lines = bot.child.output.join('').split('\n')
    const seen = (re) => lines.filter((l) => re.test(l)).map((l) => l.slice(0, 170))
    console.log([...new Set([...seen(/next: |netherite: |enchanted: /), ...seen(/problem: (again|died|stuck)/), ...seen(/status: died/)])].join('\n'))
    const s = await bot.state()
    console.log(`END ${label}: ${over?.slice(0, 200) ?? `still at it after ${minutes} min`} | repeated failures ${seen(/problem: again/).length}, deaths ${seen(/status: died/).length}, at ${JSON.stringify(s.position)}, emeralds ${s.inventory.find((i) => i.startsWith('emeraldx'))?.slice(8) ?? 0}`)
  } finally {
    bot?.kill()
    await cmd('stop').catch(() => {})
    await closeRcon().catch(() => {})
    for (let i = 0; i < 30 && java.exitCode === null; i++) await sleep(1000)
    if (java.exitCode === null) java.kill()
    await sleep(500)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 })
  }
}

if (what === 'watch') await watch(...args)
else if (what === 'take') { await take(...args); await closeRcon() } else if (what === 'replay') { await replay(args[0], args[1], Number(args[2] ?? 10)); process.exit(0) } else console.log('watch, take or replay: see the top of this file')
