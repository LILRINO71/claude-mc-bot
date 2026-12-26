// MCP server (stdio) that lets Claude Code drive the bot. Thin shim over the
// daemon's local control API, so the bot keeps running (and keeps its
// per-tick reflexes) even when the Claude session ends.
// stdout is the MCP protocol: log only to stderr.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const BASE = `http://127.0.0.1:${process.env.BOT_CONTROL_PORT ?? 3070}`

async function call(path, body) {
  try {
    const r = await fetch(BASE + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)
    return await r.json()
  } catch (err) {
    return { ok: false, error: `bot daemon not reachable at ${BASE} (start it with: npm run bot -- --host <host> --port <port>): ${err.message}` }
  }
}
const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1) }] })

const server = new McpServer({ name: 'minecraft-bot', version: '0.1.0' })

server.registerTool('mc_state', {
  description: 'Current bot status: health, food, position, held item, armor, inventory, nearby entities, current task, combat and survival stats.',
  inputSchema: {},
}, async () => text(await call('/state')))

server.registerTool('mc_actions', {
  description: 'List every action the bot can do, with its arguments. Call this first.',
  inputSchema: {},
}, async () => text(await call('/actions')))

server.registerTool('mc_act', {
  description: 'Run one bot action (see mc_actions). Long actions start a task and return at once; watch mc_wait for "task done/failed" events. Reflexes (combat, eating, totem, clutch, safety) always run on their own every game tick.',
  inputSchema: { action: z.string(), args: z.record(z.string(), z.any()).optional() },
}, async ({ action, args }) => text(await call('/act', { action, args: args ?? {} })))

server.registerTool('mc_events', {
  description: 'Events (chat, task done/failed, combat, survival, deaths) after sequence number `since`.',
  inputSchema: { since: z.number().optional() },
}, async ({ since }) => text(await call(`/events?since=${since ?? 0}`)))

server.registerTool('mc_wait', {
  description: 'Wait until a new event arrives (task finished, chat, death, combat) or the timeout passes, then return the new events. Use it instead of polling mc_state.',
  inputSchema: { since: z.number(), timeout_s: z.number().min(1).max(120).optional(), kinds: z.array(z.string()).optional() },
}, async ({ since, timeout_s, kinds }) => {
  const end = Date.now() + (timeout_s ?? 30) * 1000
  while (Date.now() < end) {
    const ev = await call(`/events?since=${since}`)
    const hits = Array.isArray(ev) ? ev.filter((e) => !kinds || kinds.includes(e.kind)) : []
    if (hits.length || !Array.isArray(ev)) return text(ev)
    await new Promise((r) => setTimeout(r, 300))
  }
  return text([])
})

await server.connect(new StdioServerTransport())
console.error(`minecraft-bot MCP ready, daemon at ${BASE}`)
