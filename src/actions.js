// High-level actions Claude can order. Each returns quickly with a result
// string or starts a long task and reports progress through log() events.
// The per-tick reflexes keep running underneath every action.

import { isHostile } from './reflex/combat.js'

export class Actions {
  constructor(bot, log) {
    this.bot = bot
    this.log = log
    this.task = null // { name, abort }
    this.order = null // what started it: { name, args }
    this.registry = {
      state: { desc: 'Full status: health, food, position, inventory, nearby entities, current task.', run: () => this.state() },
      say: { desc: 'Send a chat message. args: {text}', run: (a) => this.say(String(a.text)) },
      defend: { desc: 'Turn auto-defend on/off (attack hostiles within reach). args: {on}', run: (a) => { this.bot.reflex.combat.autoDefend = !!a.on; return `autoDefend=${!!a.on}` } },
      collect: { desc: 'Mine/collect blocks. args: {block, count?}', run: (a) => this.collect(a) },
      equip: { desc: 'Equip an item. args: {item, dest?: hand|off-hand|head|torso|legs|feet}', run: (a) => this.equip(a) },
      stop: { desc: 'Stop the current task and combat.', run: () => this.stop() },
    }
  }

  register(name, desc, run) {
    this.registry[name] = { desc, run }
  }

  list() {
    return Object.fromEntries(Object.entries(this.registry).map(([k, v]) => [k, v.desc]))
  }

  async run(name, args = {}) {
    const a = this.registry[name]
    if (!a) throw new Error(`unknown action "${name}". Known: ${Object.keys(this.registry).join(', ')}`)
    const result = await a.run(args)
    if (this.task && String(result).startsWith('started')) this.order = { name, args }
    return result
  }

  // Talk only: with a slash in front the server would run it as a command.
  say(text) {
    if (/^\s*\//.test(text)) throw new Error('say does not run commands')
    this.bot.chat(text.slice(0, 256))
    return 'sent'
  }

  state() {
    const bot = this.bot
    const me = bot.entity
    const near = Object.values(bot.entities)
      .filter((e) => e !== me && e.position.distanceTo(me.position) < 24)
      .map((e) => ({
        name: e.username ?? e.name,
        type: e.type,
        hostile: isHostile(e),
        dist: +e.position.distanceTo(me.position).toFixed(1),
      }))
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 15)
    const c = bot.reflex?.combat
    return {
      health: +bot.health.toFixed(1),
      food: bot.food,
      position: me.position.floored(),
      dimension: bot.game.dimension,
      time: bot.time.timeOfDay,
      held: bot.heldItem?.name ?? null,
      offhand: bot.inventory.slots[45]?.name ?? null,
      armor: [5, 6, 7, 8].map((s) => bot.inventory.slots[s]?.name ?? null),
      inventory: bot.inventory.items().map((i) => `${i.name}x${i.count}`),
      task: this.task?.name ?? null,
      order: this.task ? this.order ?? null : null,
      combat: c ? { target: c.target ? (c.target.username ?? c.target.name) : null, autoDefend: c.autoDefend, ...c.stats } : null,
      survival: bot.reflex?.survival.stats,
      nearby: near,
    }
  }

  startTask(name, promiseFactory) {
    this.stop(true)
    const task = { name, aborted: false }
    this.task = task
    this.log('task', `start: ${name}`)
    promiseFactory(task)
      .then((r) => { if (!task.aborted) this.log('task', `done: ${name}${r ? ` (${r})` : ''}`) })
      .catch((err) => { if (!task.aborted) this.log('task', `failed: ${name}: ${err.message}`) })
      .finally(() => { if (this.task === task) this.task = this.order = null })
    return `started ${name}`
  }

  stop(quiet = false) {
    if (this.task) { this.task.aborted = true; if (!quiet) this.log('task', `stopped: ${this.task.name}`) }
    this.task = this.order = null
    this.bot.pathfinder.setGoal(null)
    this.bot.reflex?.combat.stop()
    try { this.bot.collectBlock?.cancelTask?.() } catch {}
    return 'stopped'
  }

  findTarget(target) {
    const bot = this.bot
    const me = bot.entity.position
    if (bot.players[target]?.entity) return bot.players[target].entity
    const cands = Object.values(bot.entities).filter((e) => e !== bot.entity && (
      target === 'nearest_hostile' ? isHostile(e) : (e.name === target || e.username === target)
    ))
    cands.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))
    return cands[0] ?? null
  }

  collect({ block, count = 1 }) {
    const mcData = this.bot.registry
    const type = mcData.blocksByName[block]
    if (!type) throw new Error(`unknown block ${block}`)
    return this.startTask(`collect ${count} ${block}`, async (task) => {
      let got = 0
      while (got < count && !task.aborted) {
        const targets = this.bot.findBlocks({ matching: type.id, maxDistance: 64, count: Math.min(8, count - got) })
        if (!targets.length) throw new Error(`no ${block} within 64 blocks`)
        const blocks = targets.map((p) => this.bot.blockAt(p)).filter(Boolean)
        await this.bot.collectBlock.collect(blocks, { ignoreNoPath: true })
        const dug = blocks.filter((b) => this.bot.blockAt(b.position)?.type !== type.id).length
        if (!dug && !task.aborted) throw new Error(`cannot get at the ${block} here, ${got} of ${count} done`)
        got += dug
      }
      return `dug ${got}`
    })
  }

  async equip({ item, dest = 'hand' }) {
    const it = this.bot.inventory.items().find((i) => i.name === item)
    if (!it) throw new Error(`no ${item} in inventory`)
    await this.bot.equip(it, dest)
    return `equipped ${item} to ${dest}`
  }
}
