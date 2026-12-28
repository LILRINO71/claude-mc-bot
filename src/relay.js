// Play yourself, and let the bot take over the same character. The game joins this
// relay on our own machine, the relay joins the real server with one connection, and
// that connection has two drivers: the player at the keyboard, or the bot. What the
// server sends goes to both all the time, so neither has to log in again.
//
//   game  <->  relay (127.0.0.1)  <->  server
//                 |
//                bot
//
// Orders are chat lines that start with #. They stop here; nobody else sees them.

import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { parseOrder, HELP } from './orders.js'

const require = createRequire(import.meta.url)
const mc = require('minecraft-protocol')
const nbt = require('prismarine-nbt')

const SHOWN = -7 // teleport number of "this is where the bot has taken you"
const YOURS = -8 // and of the last one, before the keys work again
// What the library has to answer while the player drives.
const ALWAYS = new Set(['keep_alive', 'pong', 'chunk_batch_received', 'configuration_acknowledged', 'chat_session_update', 'chat_message', 'chat_command', 'chat_command_signed', 'message_acknowledgement', 'settings'])
// What the library answers already, so the game's own answer would be a second one.
const TWICE = new Set(['keep_alive', 'pong', 'chunk_batch_received', 'configuration_acknowledged', 'chat_session_update', 'message_acknowledgement'])
// What the game may still send while the bot drives.
const HARMLESS = new Set(['resource_pack_receive', 'cookie_response', 'settings', 'tab_complete', 'custom_payload'])
const MOVES = new Set(['position', 'position_look', 'look', 'flying'])

// See every packet as it comes, before anybody reads it, also those we cannot read.
function tap(client, see) {
  const hook = () => {
    const d = client.deserializer
    const parse = d.parsePacketBuffer.bind(d)
    const state = client.state
    d.parsePacketBuffer = (buffer) => {
      const raw = Buffer.from(buffer) // reading changes some of them: lists of armour lose their marks
      let packet = null
      try { return (packet = parse(buffer)) } finally { see(raw, packet?.data, state) }
    }
  }
  hook()
  client.on('state', hook)
}

// Sign in before the game joins: a player who has to type a code on a web page first
// would be thrown out of the join after half a minute.
export async function signIn(options) {
  const { authenticate } = require('minecraft-protocol/src/client/microsoftAuth.js')
  const who = new EventEmitter()
  await authenticate(who, { ...options, connect() {} })
  return who.username
}

export class Relay {
  // join(player): starts the connection to the server and returns the bot
  constructor({ port, version, online, account = null, join, log }) {
    Object.assign(this, { online, account, join, log })
    this.game = null // the player's own game, while it is connected
    this.bot = null
    this.driver = 'player'
    this.last = null // the last order, for #go
    this.hold = false // the bot keeps the wheel without an order
    this.news = '' // what it does right now
    this.server = mc.createServer({
      host: '127.0.0.1', // no password on this door, so nobody else may reach it
      port, version, 'online-mode': false, keepAlive: false, hideErrors: true,
      motd: 'Play with the bot: join, then type #help',
      errorHandler: (client, err) => { this.log('error', `your game: ${err.message}`) },
      beforeLogin: (client) => { if (client.asked) client.uuid = client.asked },
    })
    this.server.on('error', (err) => { this.log('error', err.code === 'EADDRINUSE' ? `port ${port} is taken: is it running already?` : `relay: ${err.message}`); if (err.code === 'EADDRINUSE') process.exit(1) })
    this.server.on('connection', (c) => c.prependListener('login_start', (p) => { if (online) c.asked = p.playerUUID }))
    this.server.on('login', (c) => this.arrive(c))
    setInterval(() => this.watch(), 500).unref()
  }

  // ---------- the player's game ----------

  arrive(game) {
    // The library would send its own idea of the world here. Ours comes from the server.
    for (const n of ['login_acknowledged', 'chat_message', 'chat_session_update', 'message_acknowledgement', 'finish_configuration']) game.removeAllListeners(n)
    if (this.account && game.username !== this.account) return game.end(`This bot is signed in as ${this.account}. Start the game with that account.`)
    const old = this.game
    this.game = game
    this.early = [] // sent before the server was ready for it
    this.held = [] // came before the game was ready for it
    this.spawned = this.greeted = false
    this.abilities = null
    this.settings = null
    this.theirs = new Set() // teleports the bot has to confirm
    this.waiting = false
    this.driver = 'player'
    this.hold = false
    old?.end('You joined from another window')
    tap(game, (raw, data, state) => { if (this.game === game) this.fromGame(raw, data?.name, data?.params, state) })
    game.on('end', () => this.left(game))
    game.once('login_acknowledged', () => {
      game.state = 'configuration'
      if (this.game === game) this.connect(game)
    })
  }

  async connect(game) {
    // The server knows only one of us: whoever was still working for a player who had left goes first.
    if (this.bot) { this.drop(); await new Promise((r) => setTimeout(r, 1500)) }
    if (this.game !== game) return
    const bot = this.join(game.username)
    this.bot = bot
    this.driver = 'player'
    const up = bot._client
    const write = up.write.bind(up)
    this.write = write
    up.write = (name, params) => {
      if (this.bot !== bot) return
      if (up.state === 'play') {
        if (this.driver === 'player' && !ALWAYS.has(name) && !(name === 'teleport_confirm' && this.theirs.delete(params.teleportId))) return
        if (name === 'held_item_slot') this.tell('held_item_slot', { slot: params.slotId })
      }
      return write(name, params)
    }
    bot.physicsEnabled = false
    up.setMaxListeners(40)
    // The bot thanks people for gifts and answers them. Not in the player's name.
    bot.once('inject_allowed', () => { this.chat = bot.chat; bot.chat = bot.whisper = () => {} })
    tap(up, (raw, data, state) => { if (this.bot === bot) this.fromServer(raw, data?.name, data?.params, state) })
    up.on('state', (state) => {
      if (state === 'configuration') for (const raw of this.early.splice(0)) up.writeRaw(raw)
    })
    up.on('login', () => setTimeout(() => { if (this.settings && this.bot === bot) write('settings', this.settings) }, 300))
    bot.on('physicsTick', () => { if (this.bot === bot) this.show() })
    bot.once('spawn', () => {
      bot.inventory.on('updateSlot', (slot) => { if (this.driver === 'bot') this.dirty.add(slot) })
      this.spawned = true
      this.greet()
    })
    bot.on('death', () => {
      if (this.driver !== 'bot' || !/^fight/.test(bot.actions?.task?.name ?? '')) return
      this.give('you died')
    })
  }

  fromGame(raw, name, p, state) {
    const { game, bot } = this
    const up = bot?._client
    if (state === 'configuration') {
      if (name === 'finish_configuration') { this.ready('play'); return }
      if (name === 'settings') this.settings = p
      if (!HARMLESS.has(name) || name === 'settings') return
      if (up?.state === 'configuration') up.writeRaw(raw)
      else if (up?.state !== 'play') this.early.push(raw)
      return
    }
    if (state !== 'play') return
    if (name === 'configuration_acknowledged') { this.ready('configuration'); return }
    if (up?.state !== 'play') return
    if (name === 'chat_message') {
      if (/^\s*#/.test(p.message)) this.hear(p.message)
      else this.chat(p.message)
      return
    }
    // The player's own commands, typed by the player: signed by the library where it matters.
    if (name === 'chat_command') return this.write('chat_command', p)
    if (name === 'chat_command_signed') return up.chat?.(`/${p.command}`)
    if (TWICE.has(name)) return
    if (name === 'teleport_confirm') {
      if (p.teleportId === YOURS) this.waiting = false
      if (p.teleportId === YOURS || p.teleportId === SHOWN || this.theirs.has(p.teleportId)) return
      return up.writeRaw(raw)
    }
    if (name === 'settings') this.settings = p
    if (this.driver === 'bot') {
      if (HARMLESS.has(name)) up.writeRaw(raw)
      // The game shows a block as broken or placed at once, and takes that back when the
      // server has answered. It never hears of it, so we answer.
      else if (p?.sequence !== undefined) this.tell('acknowledge_player_digging', { sequenceId: p.sequence })
      else if (name === 'window_click') this.showBag()
      return
    }
    if (this.waiting && MOVES.has(name)) return
    this.follow(name, p)
    up.writeRaw(raw)
  }

  // The bot is a passenger now, but it has to know where it is and what it holds.
  follow(name, p) {
    const { bot } = this
    if (!bot.entity || !p) return
    if (MOVES.has(name)) {
      const from = bot.entity.position.clone()
      if (p.x !== undefined) bot.entity.position.set(p.x, p.y, p.z)
      if (p.yaw !== undefined) { bot.entity.yaw = Math.PI - p.yaw * Math.PI / 180; bot.entity.pitch = -p.pitch * Math.PI / 180 }
      bot.entity.onGround = !!(p.flags?.onGround ?? p.onGround)
      if (p.x !== undefined) bot.emit('move', from)
    } else if (name === 'held_item_slot') {
      bot.quickBarSlot = p.slotId
      bot._ensureHasSentCarriedItem() // not sent, only noted: the game's own packet goes out
      bot.updateHeldItem?.()
    } else if (name === 'close_window') bot._client.emit('close_window', { windowId: p.windowId }) // the server does not say it back
  }

  left(game) {
    if (this.game !== game) return
    this.game = null
    if (!this.bot) return
    if (this.driver === 'bot' && this.bot.actions?.task) return this.log('status', `your game is closed. The bot goes on with: ${this.bot.actions.task.name}. Join again to take over.`)
    this.log('status', 'your game is closed: leaving the server')
    this.drop()
  }

  drop() {
    const { bot } = this
    this.bot = null
    if (!bot) return
    if (bot.actions?.task) bot.actions.task.aborted = true
    try { bot._client.end('left') } catch {}
  }

  // The connection to the server is gone.
  ended(bot, reason) {
    if (this.bot !== bot) return
    this.bot = null
    this.log('status', `the server closed the connection: ${reason}`)
    const game = this.game
    this.game = null
    if (!game) return
    // What the server said is on its way to the game already, except before the world came.
    setTimeout(() => {
      const text = this.why ?? `The server closed the connection (${reason})`
      this.why = null
      try {
        if (game.state === 'configuration') game.write('disconnect', { reason: nbt.comp({ text: nbt.string(text) }) })
      } catch {}
      setTimeout(() => game.state === 'play' ? game.end(text) : game._end(text), 100)
    }, 200)
  }

  // ---------- from the server ----------

  fromServer(raw, name, p, state) {
    const { game } = this
    if (state !== 'play' && state !== 'configuration') return
    if (name === 'abilities') this.abilities = p
    if (name === 'position' && this.driver === 'bot') this.theirs.add(p.teleportId)
    if (!game || game.ended) return
    if (this.driver === 'bot' && state === 'play') {
      // Windows the bot opens stay shut on the screen, and where we are we show ourselves.
      if (['position', 'abilities', 'open_window', 'open_horse_window', 'close_window', 'open_book', 'open_sign_entity', 'player_rotation'].includes(name)) return
    }
    // The bot is through with the login long before the game. A server sends nothing of the
    // world until it hears that the game is ready, and the game counts on that.
    if (this.held.length || game.state !== state) this.held.push([state, raw])
    else game.writeRaw(raw)
  }

  ready(state) {
    this.game.state = state
    while (this.held[0]?.[0] === state) this.game.writeRaw(this.held.shift()[1])
    this.greet()
  }

  // Once both are in the world, whoever comes last.
  greet() {
    if (this.greeted || !this.spawned || this.game?.state !== 'play') return
    this.greeted = true
    this.say('Bot ready. You are playing. Type #help for what it can do.')
  }

  // One packet to the player's game. One that cannot be written is left out: an error
  // in the stream would end the connection.
  tell(name, params) {
    const { game } = this
    if (!game || game.state !== 'play' || this.held.length) return
    try { game.writeRaw(game.serializer.createPacketBuffer({ name, params })) } catch (err) { this.log('error', `relay ${name}: ${err.message}`) }
  }

  say(text, bar = false) {
    if (!bar) this.log('status', `to you: ${text}`)
    this.tell('system_chat', { content: nbt.comp({ text: nbt.string(bar ? text : `[Bot] ${text}`), color: nbt.string(bar ? 'aqua' : 'green') }), isActionBar: bar })
  }

  // ---------- who drives ----------

  put(id) {
    const { x, y, z } = this.bot.entity.position
    // Where to look stays with the player: the bot turns its head far too fast to watch.
    this.tell('position', { teleportId: id, x, y, z, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: { yaw: true, pitch: true } })
  }

  show() {
    if (this.driver !== 'bot' || !this.game) return
    if (!this.bot.entity.onGround) this.tell('abilities', { flags: 6, flyingSpeed: 0, walkingSpeed: 0.1 }) // or the game lets us fall between two steps
    this.put(SHOWN)
    if (this.bot.currentWindow) return
    for (const slot of this.dirty) this.showSlot(slot)
    this.dirty.clear()
  }

  showSlot(slot) {
    const { bot } = this
    const Item = require('prismarine-item')(bot.registry)
    this.tell('set_slot', { windowId: 0, stateId: 0, slot, item: Item.toNotch(bot.inventory.slots[slot]) })
  }

  showBag() {
    this.tell('set_cursor_item', { contents: require('prismarine-item')(this.bot.registry).toNotch(null) })
    for (let i = 0; i < this.bot.inventory.slots.length; i++) this.dirty.add(i)
  }

  // A click that does nothing, with a state id that cannot be: the server answers with the
  // whole bag, for the bot and for the game.
  recount() {
    const Item = require('prismarine-item')(this.bot.registry)
    this.write('window_click', { windowId: 0, stateId: -1, slot: 0, mouseButton: 2, mode: 3, changedSlots: [], cursorItem: Item.toNotch(null) })
  }

  async take() {
    const { bot } = this
    if (this.driver === 'bot') return
    this.dirty = new Set()
    this.driver = 'bot'
    this.waiting = false
    this.tell('close_window', { windowId: 0 })
    this.write('close_window', { windowId: bot.currentWindow?.id ?? 0 })
    if (bot.currentWindow) bot._client.emit('close_window', { windowId: bot.currentWindow.id })
    this.write('player_input', { inputs: {} })
    this.write('entity_action', { entityId: bot.entity.id, actionId: 'stop_sprinting', jumpBoost: 0 })
    bot.entity.velocity.set(0, 0, 0)
    const { yaw, pitch } = bot.entity
    bot.entity.yaw += 0.05
    bot.look(yaw, pitch, true)
    const seen = new Promise((r) => { bot.once('setWindowItems:0', r); setTimeout(r, 1000) })
    this.recount()
    await seen
    if (this.defend !== undefined) bot.reflex.combat.autoDefend = this.defend
    bot.physicsEnabled = true
  }

  async give(why) {
    const { bot } = this
    if (this.driver !== 'bot' || this.giving || !bot) return
    this.giving = true
    try {
      this.hold = false
      bot.actions?.stop(true)
      bot.clearControlStates()
      bot.deactivateItem?.()
      if (bot.currentWindow) try { bot.closeWindow(bot.currentWindow) } catch {}
      await new Promise((r) => setTimeout(r, 300)) // the last clicks of the task that was cut off
      bot.clearControlStates()
      if (this.bot !== bot) return
      bot.physicsEnabled = false
      if (bot.reflex) { this.defend = bot.reflex.combat.autoDefend; bot.reflex.combat.autoDefend = false }
      this.driver = 'player'
      this.recount()
      this.tell('abilities', this.abilities ?? { flags: 0, flyingSpeed: 0.05, walkingSpeed: 0.1 })
      this.tell('held_item_slot', { slot: bot.quickBarSlot ?? 0 })
      this.waiting = true
      this.put(YOURS)
      this.say(`${why}. You are playing again.`)
    } finally { this.giving = false }
    if (!this.game) this.drop() // nobody there to go on
  }

  async hear(text) {
    const { bot } = this
    if (!bot?.actions || !bot.entity) return this.say('Not ready yet, try again in a few seconds.')
    if (this.defend === undefined) { this.defend = bot.reflex.combat.autoDefend; bot.reflex.combat.autoDefend = false }
    let o
    try { o = parseOrder(text, bot) } catch (err) { return this.say(err.message) }
    if (o.help) { for (const l of HELP) this.say(l); return }
    if (o.status) return this.say(`${this.driver === 'bot' ? `The bot is playing: ${bot.actions.task?.name ?? 'keeping you safe'}. ${this.news}` : 'You are playing.'} Health ${bot.health?.toFixed(0)}, food ${bot.food}.`)
    if (o.stop) return this.driver === 'bot' ? this.give('Stopped') : this.say('You are playing already.')
    if (o.again) { if (!this.last) return this.say('No order before this one.'); o = this.last }
    return this.order(o)
  }

  async order(o) {
    const { bot } = this
    try {
      await this.take()
      if (this.bot !== bot) return
      this.hold = !!o.hold
      this.news = ''
      if (o.hold) return this.say('The bot is playing and keeps you alive. #stop gives it back.')
      if (o.walls !== false) await bot.actions.run('walls', { on: o.action !== 'fight' })
      this.since = Date.now()
      const r = await bot.actions.run(o.action, o.args)
      this.last = o
      this.say(`${o.says ?? r}. The bot is playing now. #stop gives it back.`)
    } catch (err) { await this.give(`Cannot do that: ${err.message}`) }
  }

  // The order is done, or nobody is there any more.
  watch() {
    const { bot } = this
    if (!bot?.actions || this.driver !== 'bot' || this.giving) return
    if (this.news) this.say(`BOT: ${this.news}   (#stop)`, true)
    if (this.hold || bot.actions.task) { this.idle = 0; return }
    if (++this.idle >= 3) this.give(this.result ?? 'Done')
  }

  // What the bot writes in its log, for the player as well.
  onLog(kind, text) {
    if (this.driver !== 'bot') return
    if (kind === 'task') {
      const m = /^(done|failed|stopped): (.*)$/s.exec(text)
      if (m) this.result = m[1] === 'done' ? `Done: ${m[2].replace(/ \(\{.*$/s, '').slice(0, 120)}` : `${m[1] === 'failed' ? 'It did not work' : 'Stopped'}: ${m[2].slice(0, 160)}`
      else this.result = null
    } else if (kind === 'survival' && !/^(hurt|hazard|ate)/.test(text)) this.news = text.slice(0, 70)
    else if (kind === 'status' && text === 'died') this.say('The bot died and goes on from the spawn point.')
  }
}
