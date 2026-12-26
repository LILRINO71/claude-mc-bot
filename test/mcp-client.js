// End-to-end check of src/mcp.js with a real MCP client over stdio.
// Needs a daemon running with control port BOT_CONTROL_PORT (default 3070).
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const transport = new StdioClientTransport({ command: process.execPath, args: ['src/mcp.js'], env: { ...process.env } })
const client = new Client({ name: 'test', version: '0.0.1' })
await client.connect(transport)
const tools = (await client.listTools()).tools.map((t) => t.name)
console.log('tools:', tools.join(', '))
const show = (r) => r.content[0].text
const actions = JSON.parse(show(await client.callTool({ name: 'mc_actions', arguments: {} })))
console.log('actions:', Object.keys(actions).length, Object.keys(actions).join(', '))
const state = JSON.parse(show(await client.callTool({ name: 'mc_state', arguments: {} })))
console.log('state: hp', state.health, 'food', state.food, 'pos', JSON.stringify(state.position))
console.log('say:', show(await client.callTool({ name: 'mc_act', arguments: { action: 'say', args: { text: 'hello from Claude via MCP' } } })))
const ev = JSON.parse(show(await client.callTool({ name: 'mc_wait', arguments: { since: 0, timeout_s: 2 } })))
console.log('events:', ev.length, ev.slice(-2).map((e) => e.text).join(' | '))
await client.close()
