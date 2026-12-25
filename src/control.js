// Local control API, bound to 127.0.0.1 only.
//   GET  /health            -> { ok, connected }
//   GET  /state             -> bot status
//   GET  /actions           -> { name: description }
//   GET  /events?since=N    -> events after seq N
//   POST /act {action,args} -> { ok, result } | { ok:false, error }

import http from 'node:http'

export function startControl({ port, getBot, events, log }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    try {
      // Any web page open in the browser can send requests to this port. It cannot
      // name our host, nor send JSON without asking first.
      if (!/^(127\.0\.0\.1|localhost)(:|$)/.test(req.headers.host ?? '')) return send(403, { ok: false, error: 'local only' })
      if (req.method === 'POST' && !/^application\/json/.test(req.headers['content-type'] ?? '')) return send(415, { ok: false, error: 'send application/json' })
      const bot = getBot()
      const ready = !!(bot && bot.entity && bot.actions)
      if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true, connected: ready })
      if (req.method === 'GET' && url.pathname === '/events') {
        const since = Number(url.searchParams.get('since') ?? 0)
        return send(200, events.filter((e) => e.seq > since))
      }
      if (!ready) return send(503, { ok: false, error: 'bot not connected yet' })
      if (req.method === 'GET' && url.pathname === '/state') return send(200, bot.actions.state())
      if (req.method === 'GET' && url.pathname === '/actions') return send(200, bot.actions.list())
      if (req.method === 'POST' && url.pathname === '/act') {
        let body = ''
        for await (const chunk of req) body += chunk
        const { action, args } = JSON.parse(body || '{}')
        const result = await bot.actions.run(action, args ?? {})
        return send(200, { ok: true, result })
      }
      send(404, { ok: false, error: 'not found' })
    } catch (err) {
      log('error', `control: ${err.message}`)
      send(400, { ok: false, error: err.message })
    }
  })
  server.listen(port, '127.0.0.1')
  return server
}
