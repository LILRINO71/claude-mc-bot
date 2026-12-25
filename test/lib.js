// Test helpers: RCON to the local test server, spawn the bot daemon, read
// ground truth from the server (not from the bot's own logs).

import { Rcon } from 'rcon-client'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// MC_PORT picks another local server; its RCON port is five higher.
const PORT = Number(process.env.MC_PORT ?? 25570)
export const SERVER = { host: '127.0.0.1', port: PORT, rconPort: PORT + 5, rconPassword: 'localtest' }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let rcon
export async function cmd(c) {
  if (!rcon) rcon = await Rcon.connect({ host: SERVER.host, port: SERVER.rconPort, password: SERVER.rconPassword })
  return rcon.send(c)
}
export async function closeRcon() { if (rcon) await rcon.end(); rcon = null }

// `dir` runs another checkout of this repo, to fight an older version.
export function startBot({ name = 'ClaudeBot', control = Number(process.env.CONTROL ?? 3071), dir = root } = {}) {
  const child = spawn(process.execPath, [...(process.env.PRELOAD ? ['--import', process.env.PRELOAD] : []), path.join(dir, 'src/daemon.js'), '--host', SERVER.host, '--port', String(SERVER.port), '--name', name, '--control', String(control), '--memory', process.env.BOT_MEMORY ?? 'off', '--logs', process.env.BOT_LOGS ?? 'off'], { stdio: ['ignore', 'pipe', 'pipe'] })
  child.output = []
  // Without its own bot the test would steer whoever else listens on that port.
  child.on('exit', (code) => { if (code > 0 && !child.killed) { console.error(`${name} stopped with code ${code}: the test ends here`); process.exit(2) } })
  child.stdout.on('data', (d) => { const s = d.toString(); child.output.push(s); if (process.env.VERBOSE) process.stdout.write(`[${name}] ${s}`) })
  child.stderr.on('data', (d) => { const s = d.toString(); child.output.push(s); process.stderr.write(`[${name} ERR] ${s}`) })
  const api = async (p, body) => {
    const r = await fetch(`http://127.0.0.1:${control}${p}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)
    return r.json()
  }
  return {
    child,
    api,
    act: (action, args) => api('/act', { action, args }),
    state: () => api('/state'),
    async waitConnected(ms = 30000) {
      const end = Date.now() + ms
      while (Date.now() < end) {
        try { if ((await api('/health')).connected) return true } catch {}
        await sleep(300)
      }
      throw new Error(`${name} did not connect`)
    },
    kill: () => child.kill(),
  }
}

// Server-side health of a player (ground truth).
export async function health(player) {
  const r = await cmd(`data get entity ${player} Health`)
  const m = r.match(/([\d.]+)f/)
  return m ? Number(m[1]) : null
}

export async function count(selector) {
  const r = await cmd(`execute if entity ${selector}`)
  const m = r.match(/Count: (\d+)/i) || r.match(/(\d+)/)
  return r.toLowerCase().includes('failed') ? 0 : (m ? Number(m[1]) : 0)
}

// Flat stone arena in open sky (y=200), walled with glass, with a clear air
// column above it up to the build limit so fall tests land on the floor.
export async function buildArena(x = 2000, z = 2000, size = 12, y = 200) {
  await cmd(`forceload add ${x - size - 2} ${z - size - 2} ${x + size + 2} ${z + size + 2}`)
  for (let y0 = y - 4; y0 <= 319; y0 += 40) {
    await cmd(`fill ${x - size - 1} ${y0} ${z - size - 1} ${x + size + 1} ${Math.min(319, y0 + 39)} ${z + size + 1} minecraft:air`)
  }
  await cmd(`fill ${x - size} ${y - 1} ${z - size} ${x + size} ${y - 1} ${z + size} minecraft:stone`)
  await cmd(`fill ${x - size - 1} ${y} ${z - size - 1} ${x + size + 1} ${y + 3} ${z - size - 1} minecraft:glass`)
  await cmd(`fill ${x - size - 1} ${y} ${z + size + 1} ${x + size + 1} ${y + 3} ${z + size + 1} minecraft:glass`)
  await cmd(`fill ${x - size - 1} ${y} ${z - size - 1} ${x - size - 1} ${y + 3} ${z + size + 1} minecraft:glass`)
  await cmd(`fill ${x + size + 1} ${y} ${z - size - 1} ${x + size + 1} ${y + 3} ${z + size + 1} minecraft:glass`)
  return { x, z, y }
}
export async function resetPlayer(name, { x, y, z }) {
  await cmd(`gamemode survival ${name}`)
  await cmd(`clear ${name}`)
  await cmd(`effect clear ${name}`)
  await cmd(`tp ${name} ${x} ${y} ${z}`)
  await cmd(`effect give ${name} minecraft:instant_health 1 10`)
  await cmd(`effect give ${name} minecraft:saturation 1 20`)
  // Older versions of these tests shrank the player; the server remembers that.
  await cmd(`attribute ${name} minecraft:scale base set 1`)
}
