// Autonomous brain: Claude decides WHAT to do; the daemon's reflexes decide
// every tick HOW. Uses the Claude Code CLI in print mode (`claude -p`), so it
// runs on the user's Claude plan, never an API key.
//
// It thinks only on events, never on a timer poll: when the bot goes idle,
// a task finishes or fails, a player talks to it, or it dies.
//
// Usage: node src/brain.js --goal "get full iron gear, then build a small house"
//        [--control 3070] [--model sonnet] [--max-per-hour 90]

import { spawn } from 'node:child_process'

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
)
const BASE = `http://127.0.0.1:${args.control ?? process.env.BOT_CONTROL_PORT ?? 3070}`
const MODEL = args.model ?? 'sonnet'
const MAX_PER_HOUR = Number(args['max-per-hour'] ?? 90)
let goal = args.goal ?? 'Survive, get full iron gear, then diamond gear. Help any player who asks.'
let notes = [] // short memory the brain writes for itself
const recentCalls = []
const did = [] // what we said and did lately, so we do not repeat ourselves

const SCHEMA = {
  type: 'object',
  properties: {
    thought: { type: 'string', description: 'One or two sentences of reasoning.' },
    actions: {
      type: 'array',
      items: { type: 'object', properties: { action: { type: 'string' }, args: { type: 'object' } }, required: ['action'] },
      description: 'Actions to run in order. Usually exactly one long task.',
    },
    say: { type: 'string', description: 'Optional chat message to players. Empty for none.' },
    notes: { type: 'array', items: { type: 'string' }, description: 'Up to 8 short facts to remember (base location, chest contents, plans).' },
  },
  required: ['thought', 'actions'],
}

const SYSTEM = `You are the strategic brain of a Minecraft Java 1.21.11 bot playing survival like a top player.
Fast reflexes (combat swings, crits, shield, eating, totem, water-bucket clutch, lava/drowning escape) already run every game tick without you. You choose the next high-level action(s).
Rules: think like a speedrunner and a careful survivor. Start at most ONE long task per reply (goto, collect, fight, craft, progress...): you are called again the moment it finishes or fails, so never queue later steps and never claim a result before you see it in the events. Never repeat an action that just failed the same way; change approach (move elsewhere, get a missing item first).
At night with no armor, take shelter or sleep. Obey players' chat requests when reasonable. Answer each chat message once: if you already replied to it, do not reply again.
Reply ONLY with the JSON object required by the schema.`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function api(path, body) {
  const r = await fetch(BASE + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)
  return r.json()
}

function askClaude(prompt) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    // Never bill an API key: the CLI must use the logged-in Claude plan.
    delete env.ANTHROPIC_API_KEY
    delete env.ANTHROPIC_AUTH_TOKEN
    const child = spawn('claude', [
      '-p', '--model', MODEL, '--output-format', 'json', '--no-session-persistence',
      '--tools', '', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}',
      '--system-prompt', SYSTEM, '--json-schema', JSON.stringify(SCHEMA),
    ], { env, shell: false })
    let out = ''
    let err = ''
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`cannot start claude: ${e.message}`)) })
    child.stdin.on('error', () => {}) // it went away before it read everything
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    const timer = setTimeout(() => { child.kill(); reject(new Error('claude -p timed out')) }, 120000)
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error(`claude exited ${code}: ${err.slice(0, 300)}`))
      try {
        const res = JSON.parse(out)
        const data = res.structured_output ?? JSON.parse(String(res.result).replace(/^```json\s*|\s*```$/g, ''))
        resolve(data)
      } catch (e) {
        reject(new Error(`bad brain output: ${out.slice(0, 300)}`))
      }
    })
    child.stdin.end(prompt)
  })
}

async function think(reason, events) {
  const now = Date.now()
  while (recentCalls.length && now - recentCalls[0] > 3600e3) recentCalls.shift()
  if (recentCalls.length >= MAX_PER_HOUR) { console.error('brain: hourly limit reached, waiting'); return }
  recentCalls.push(now)

  const [state, actions] = await Promise.all([api('/state'), api('/actions')])
  const prompt = [
    `GOAL: ${goal}`,
    `WHY YOU ARE THINKING NOW: ${reason}`,
    `YOUR NOTES: ${notes.length ? notes.join(' | ') : '(none)'}`,
    `WHAT YOU ALREADY SAID AND DID (oldest first): ${did.length ? did.join('\n') : '(nothing yet)'}`,
    `STATE: ${JSON.stringify(state)}`,
    `RECENT EVENTS: ${events.slice(-25).map((e) => `${e.kind}: ${e.text}`).join('\n')}`,
    `AVAILABLE ACTIONS (name: description): ${JSON.stringify(actions)}`,
  ].join('\n\n')
  const t0 = Date.now()
  const plan = await askClaude(prompt)
  console.error(`brain (${((Date.now() - t0) / 1000).toFixed(1)}s): ${plan.thought}`)
  if (Array.isArray(plan.notes)) notes = plan.notes.slice(0, 8)
  const note = (text) => { did.push(`${new Date().toISOString().slice(11, 19)} (${reason}) ${text}`.slice(0, 300)); if (did.length > 12) did.shift() }
  if (plan.say) { await api('/act', { action: 'say', args: { text: plan.say } }); note(`said: ${plan.say}`) }
  for (const a of plan.actions ?? []) {
    const r = await api('/act', { action: a.action, args: a.args ?? {} })
    console.error(`  ${a.action} ${JSON.stringify(a.args ?? {})} -> ${JSON.stringify(r).slice(0, 200)}`)
    note(`${a.action} ${JSON.stringify(a.args ?? {})} -> ${r.ok ? 'ok' : `failed: ${r.error}`}`)
    if (!r.ok) break
    // A long task started: anything after it would cancel it. Wait for its event.
    if (typeof r.result === 'string' && r.result.startsWith('started')) break
  }
}

async function main() {
  while (!(await api('/health').catch(() => ({}))).connected) await sleep(1000)
  // Skip events from before we started, or we answer old chat.
  let since = (await api('/events?since=0')).at(-1)?.seq ?? 0
  let history = []
  let idleSince = Date.now()
  let lastThink = 0
  console.error(`brain online. goal: ${goal}`)
  try { await think('just started', []) } catch (err) { console.error(`brain error: ${err.message}`) }
  for (;;) {
    await sleep(500)
    let ev
    try { ev = await api(`/events?since=${since}`) } catch { continue }
    if (!Array.isArray(ev)) continue
    if (ev.length) { since = ev[ev.length - 1].seq; history = history.concat(ev).slice(-60) }
    let reason = null
    for (const e of ev) {
      if (e.kind === 'chat') {
        const m = e.text.match(/^<([^>]+)> (.*)$/)
        if (m && /^(goal|new goal)\s*:/i.test(m[2])) { goal = m[2].replace(/^(new )?goal\s*:\s*/i, ''); reason = `player ${m[1]} set a new goal` }
        else reason = `player chat: ${e.text}`
      } else if (e.kind === 'task' && /^(done|failed)/.test(e.text)) reason = `task ${e.text}`
      else if (e.kind === 'status' && /died/.test(e.text)) reason = 'you died and respawned'
    }
    let state
    try { state = await api('/state') } catch { continue }
    const busy = state.task || state.combat?.target
    if (busy) idleSince = Date.now()
    if (!reason && !busy && Date.now() - idleSince > 4000) reason = 'idle with no task'
    if (reason && Date.now() - lastThink > 3000) {
      lastThink = Date.now()
      try { await think(reason, history) } catch (err) { console.error(`brain error: ${err.message}`) }
      idleSince = Date.now()
    }
  }
}

main()
