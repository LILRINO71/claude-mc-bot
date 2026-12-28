// Long-lived bot process. Owns the Minecraft connection and the per-tick
// reflexes. Claude talks to it through the control API on 127.0.0.1 (see
// control.js) via the MCP shim (mcp.js) or the autonomous brain (brain.js).
//
// Usage: node src/daemon.js [--host localhost] [--port 25565] [--name ClaudeBot]
//        [--control 3070] [--memory memory|off] [--logs logs|off]
//        [--auth microsoft]: play with a real account, for servers that check it
//        [--play 25599]: you play yourself and join 127.0.0.1:25599 with the game; the
//        bot takes the same character over when you type an order (see relay.js)

import mineflayer from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import collectBlockPkg from 'mineflayer-collectblock'
import toolPkg from 'mineflayer-tool'
import armorManager from 'mineflayer-armor-manager'
import { Cooldown } from './cooldown.js'
import { CombatReflex } from './reflex/combat.js'
import { SurvivalReflex } from './reflex/survival.js'
import { depthStrider } from './reflex/strider.js'
import { lowStep } from './reflex/lowstep.js'
import { moveRiders } from './reflex/riders.js'
import { safeHands, calmClicks, steadyMeals, pathWaits, quickPlace, quickUse, realKnockback } from './reflex/hands.js'
import { WallReflex } from './reflex/wall.js'
import { watchDesync } from './reflex/resync.js'
import { shiftShapes } from './reflex/shapes.js'
import { fastSearch } from './reflex/search.js'
import { Actions } from './actions.js'
import { startControl } from './control.js'
import { Recorder } from './recorder.js'
import { skipBadPackets } from './lib/badpackets.js'
import { Relay, signIn } from './relay.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const { pathfinder, Movements } = pathfinderPkg
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
)
const cfg = {
  host: args.host ?? process.env.MC_HOST ?? 'localhost',
  port: Number(args.port ?? process.env.MC_PORT ?? 25565),
  username: args.name ?? process.env.MC_NAME ?? 'ClaudeBot',
  control: Number(args.control ?? process.env.BOT_CONTROL_PORT ?? 3070),
  version: args.version ?? '1.21.11',
  auth: args.auth ?? 'offline',
  memory: args.memory ?? process.env.BOT_MEMORY ?? 'memory', // a folder, or off
  logs: args.logs ?? process.env.BOT_LOGS ?? 'logs', // the same
  play: Number(args.play ?? 0),
  team: new Set((args.team ?? '').split(',').filter(Boolean)), // names we fight beside
}
const recorder = cfg.logs === 'off' ? null : new Recorder(cfg.logs, cfg.username)

let relay = null
const events = []
let seq = Date.now() // higher than any number of an earlier run, or listeners wait for ever
export function log(kind, text) {
  recorder?.line(kind, text)
  if (kind === 'sample') return // for the file only
  relay?.onLog(kind, text)
  const e = { seq: ++seq, t: Date.now(), kind, text }
  events.push(e)
  if (events.length > 500) events.shift()
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${kind}: ${text}`)
}

// Every file in src/skills exports install(bot, log); each one registers its
// actions with bot.actions.register(name, description, run) and may add its
// own physicsTick reflexes. One file per skill area, so they never collide.
async function loadSkills(bot) {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'skills')
  if (!fs.existsSync(dir)) return
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js')).sort()) {
    try {
      const mod = await import(pathToFileURL(path.join(dir, f)).href)
      await mod.install(bot, log)
      log('status', `skills loaded: ${f}`)
    } catch (err) {
      log('error', `skills ${f} failed to load: ${err.message}`)
    }
  }
}

let bot
let reconnectDelay = 2000
let unfinished = null // the order a lost connection cut off

// The sign-in is kept outside the project, where it cannot be committed.
const profilesFolder = path.join(os.homedir(), '.claude-mc-bot-login')
// On the screen only: the logs and the brain have no business with it.
const onMsaCode = (c) => console.log(`\nSIGN IN: open ${c.verification_uri} and enter the code ${c.user_code}\n`)

function createBot() {
  bot = mineflayer.createBot({
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    version: cfg.version,
    auth: cfg.auth,
    profilesFolder,
    onMsaCode,
    hideErrors: false,
  })
  // Biome names in the server's order; mineflayer only gives their numbers.
  const me = bot
  skipBadPackets(bot._client, log)
  bot.memoryDir = cfg.memory === 'off' ? null : cfg.memory
  bot.team = cfg.team
  bot._client.on('login', (p) => { me.worldId = String(p.worldState?.hashedSeed ?? '').replace(/[^\w-]+/g, '_') })
  bot._client.on('registry_data', (p) => { if (p.id === 'minecraft:worldgen/biome') me.biomeNames = p.entries.map((e) => e.key.replace('minecraft:', '')) })
  bot.loadPlugin(pathfinder)
  bot.loadPlugin(collectBlockPkg.plugin)
  bot.loadPlugin(toolPkg.plugin)
  bot.loadPlugin(armorManager)

  bot.once('spawn', () => {
    reconnectDelay = 2000
    // The game's player is 0.6 wide as a float, 1.2e-8 more per side than the 0.3
    // in prismarine-physics. On some servers (reported on Paper) a bot pressed
    // against a block then counts as inside it and cannot jump: mineflayer issue
    // 3911. Not seen on the vanilla server we test on.
    bot.physics.playerHalfWidth = Math.fround(0.6) / 2
    const moves = new Movements(bot)
    moves.allowParkour = true
    moves.allowSprinting = true
    moves.canDig = true
    bot.pathfinder.setMovements(moves)
    const cooldown = new Cooldown(bot)
    const combat = new CombatReflex(bot, cooldown, log)
    const survival = new SurvivalReflex(bot, combat, log)
    calmClicks(bot)
    depthStrider(bot)
    lowStep(bot)
    moveRiders(bot)
    safeHands(bot, log)
    steadyMeals(bot)
    pathWaits(bot, bot.listeners('physicsTick').find((f) => f.name === 'monitorMovement'))
    quickPlace(bot)
    quickUse(bot)
    realKnockback(bot)
    bot.setMaxListeners(40) // every reflex listens to the tick
    watchDesync(bot, log)
    shiftShapes(bot)
    fastSearch(bot)
    const wall = new WallReflex(bot, combat, survival, log)
    bot.reflex = { cooldown, combat, survival, wall }
    bot.actions = new Actions(bot, log)
    recorder?.watch(bot, log)
    loadSkills(bot).then(() => {
      log('status', `spawned as ${bot.username} at ${bot.entity.position.floored()} on ${cfg.host}:${cfg.port}`)
      if (!unfinished) return
      const { name, args } = unfinished
      unfinished = null
      log('status', `going on with ${name} after the lost connection`)
      return bot.actions.run(name, args)
    }).catch((err) => log('error', err.message))
  })
  bot.on('chat', (username, message) => {
    if (username === bot.username) return
    log('chat', `<${username}> ${message}`)
  })
  bot.on('death', () => log('status', 'died'))
  let replaced = false
  bot.on('kicked', (reason) => {
    const why = typeof reason === 'string' ? reason : JSON.stringify(reason)
    replaced = why.includes('duplicate_login')
    if (relay && me._client.state === 'login') relay.why = `The server says: ${why.replace(/[{}"]/g, ' ').slice(0, 200)}`
    log('status', `kicked: ${why}`)
  })
  bot.on('error', (err) => log('error', err.message))
  bot.on('end', (reason) => {
    unfinished = me.actions?.order ?? unfinished
    if (me.actions?.task) me.actions.task.aborted = true // or it goes on with a dead connection
    if (relay) { unfinished = null; relay.ended(me, reason); return } // the player joins again
    // The owner logged in on the same account: coming back would throw them out.
    if (replaced && cfg.auth !== 'offline') { log('status', 'the owner is playing on this account: the bot stays away'); setTimeout(() => process.exit(0), 200); return }
    log('status', `disconnected (${reason}); reconnecting in ${reconnectDelay / 1000}s`)
    setTimeout(createBot, reconnectDelay)
    reconnectDelay = Math.min(reconnectDelay * 2, 60000)
  })
}

if (cfg.play) {
  let account = null
  if (cfg.auth === 'microsoft') {
    log('status', 'signing in with Microsoft')
    account = await signIn({ username: cfg.username, version: cfg.version, profilesFolder, onMsaCode })
  }
  relay = new Relay({
    port: cfg.play, version: cfg.version, online: cfg.auth === 'microsoft', account, log,
    join: (name) => { if (cfg.auth === 'offline') cfg.username = name; createBot(); return bot },
  })
  console.log(`\nREADY${account ? ` for ${account}` : ''}. In Minecraft ${cfg.version}: Multiplayer, Direct Connection, 127.0.0.1:${cfg.play}\nYou get to ${cfg.host}. Type #help in the chat there. Leave this window open.\n`)
} else createBot()
startControl({ port: cfg.control, getBot: () => bot, events, log })
log('status', `control API on http://127.0.0.1:${cfg.control}`)
