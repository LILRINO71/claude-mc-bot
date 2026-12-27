// The showy moves in a fight with a player, picked by distance and by what is in
// the bag. Each one owns the hand and the keys until it is over (`busy`).
//
//   smash   wind charge up, mace down; a Wind Burst mace throws us up again for
//           the next one (src/skills/mace.js does the flying)
//   dive    elytra and rockets up, mace down, under open sky only
//   lunge   a spear with Lunge throws us at him: spear, stab and back to the sword
//           in one tick, so the sword is out again when we arrive
//   escape  the same away from him, when he is about to land on us with a mace

import { enchantLevel } from '../lib/enchants.js'
import { lungeSpeed, stab } from './spear.js'

const CHAIN = 3 // smashes in a row off one Wind Burst mace

export class Tricks {
  constructor(combat) {
    this.c = combat
    this.bot = combat.bot
    this.busy = null
    this.nextAt = { smash: 0, dive: 0, lunge: 0, escape: 0 }
    this.stats = { smash: 0, smashHits: 0, dive: 0, diveHits: 0, lunge: 0, escape: 0 }
  }

  has(name) { return this.bot.inventory.items().find((i) => i.name === name) }

  // Air above our head, `up` blocks of it.
  sky(up) {
    const p = this.bot.entity.position
    for (let y = 2; y <= up; y++) if (this.c.solid(p.offset(0, y, 0))) return false
    return true
  }

  can(t, ground = true) {
    const { bot, c } = this
    const me = bot.entity
    return c.cfg.tricks && t.type === 'player' && !bot.handBusy && !bot.hazard && (me.onGround || !ground) && !me.isInWater && !t.isInWater && bot.health > 10 && !c.webs.stuck()
  }

  canDive(t, hd, ground = true) {
    const { bot } = this
    // Far off it is the way to get to him, close up only the opening.
    return this.can(t, ground) && this.c.cd.tick >= this.nextAt.dive - (hd > 18 ? 800 : 0) && hd > 6 && hd < 90 && bot.health > 14 && !!bot.reflex?.mace?.elytraStrike &&
      !!this.has('mace') && !!this.has('firework_rocket') && !!(this.has('elytra') || bot.inventory.slots[6]?.name === 'elytra') && this.sky(20 + this.height(t, hd) + Math.max(0, t.position.y - bot.entity.position.y))
  }

  // How far above him the free fall starts. The climb leans over by at most 53
  // degrees, which carries 38 blocks with 20: from further off we go up higher.
  height(t, hd) { return Math.min(60, 20 + Math.max(0, hd - 38) * 0.75) }

  // Returns true when a move has begun.
  tick(t, hd) {
    // Still in a hop: come down first, or the bow takes the hand and there is no dive.
    this.hop = this.bot.entity.onGround ? 0 : (this.hop ?? 0) + 1
    if (this.hop > 0 && this.hop < 20 && hd > 10 && this.canDive(t, hd, false)) { this.c.releaseControls(); return true }
    if (!this.can(t)) return false
    const { bot, c } = this
    const mace = bot.reflex?.mace
    const ready = (name) => c.cd.tick >= this.nextAt[name]
    const maced = mace?.smashOnce && this.has('mace')
    if (this.canDive(t, hd)) {
      return this.run('dive', 900, async (task) => {
        const r = await mace.elytraStrike(task, t, this.height(t, hd), 'drop', { land: false })
        if (!r?.struck) return
        this.stats.diveHits++
        await this.chain(task, t, mace)
      })
    }
    if (maced && ready('smash') && hd < 10 && this.has('wind_charge') && this.sky(10)) return this.run('smash', 140, (task) => this.smash(task, t, mace))
    if (ready('lunge') && hd > 4.5 && hd < 12 && c.cd.ready() && c.canSee(t) && lungeSpeed(bot)) return this.run('lunge', 60, () => this.lunge(t, hd))
    return false
  }

  async smash(task, t, mace) {
    const r = await mace.smashOnce(task, t, 'wind')
    if (!r?.struck) return
    this.stats.smashHits++
    await this.chain(task, t, mace)
  }

  // After a hit: the next ones, as long as a Wind Burst throws us up.
  async chain(task, t, mace) {
    for (let i = 1; i < CHAIN; i++) {
      const burst = enchantLevel(this.bot, mace.maceItem(), 'wind_burst')
      if (!burst || task.aborted || !(await this.until(() => this.bot.entity.velocity.y > 0.3, 8))) return
      const r = await mace.smashOnce(task, t, 'drop')
      if (!r?.struck) return
      this.stats.smashHits++
    }
  }

  // The impulse goes where we look, and carries three times as far off the ground.
  async lunge(t, hd) {
    const { bot } = this
    const at = () => bot.lookAt(t.position.offset(0, (t.height ?? 1.8) * 0.7, 0), true)
    bot.setControlState('forward', true)
    bot.setControlState('sprint', true)
    if (hd > 6.5) bot.setControlState('jump', true)
    at()
    await this.ticks(1)
    bot.setControlState('jump', false)
    at()
    await this.ticks(1) // the server has our view now
    stab(bot)
  }

  // He lands on us in `left` ticks: a dozen blocks to the side, which is more than he
  // can steer in the time. So late that he cannot follow, so early that we are gone.
  escape(t, hd, left) {
    const { bot, c } = this
    const me = bot.entity
    if (!c.cfg.tricks || left === null || left < 4 || left > 14 || hd > 6 || c.cd.tick < this.nextAt.escape || bot.handBusy || !me.onGround || me.isInWater || c.webs.stuck() || !lungeSpeed(bot)) return false
    const yaw = c.wayOut(t, 10)
    if (yaw === null) return false
    const p = me.position
    for (let s = 3; s <= 12; s += 3) { const q = p.offset(Math.sin(yaw) * s, 0, Math.cos(yaw) * s); if (!c.footing(q) && !c.solid(q)) return false } // not over an edge
    return this.run('escape', 20, async () => {
      const look = () => bot.lookAt(bot.entity.position.offset(Math.sin(yaw) * 8, 1.62, Math.cos(yaw) * 8), true)
      for (const k of ['forward', 'sprint', 'jump']) bot.setControlState(k, true)
      look()
      await this.ticks(1)
      bot.setControlState('jump', false)
      look()
      await this.ticks(1) // the server has our view now
      stab(bot)
      await this.ticks(6)
    })
  }

  ticks(n) {
    return new Promise((resolve) => {
      const f = () => { if (--n <= 0) { this.bot.removeListener('physicsTick', f); resolve() } }
      this.bot.on('physicsTick', f)
    })
  }

  async until(pred, max) {
    for (let i = 0; i < max && !pred(); i++) await this.ticks(1)
    return pred()
  }

  run(name, pause, move) {
    const { bot, c } = this
    const t = c.target
    this.busy = name
    this.stats[name]++
    c.lowerShield()
    c.releaseControls()
    bot.pathfinder.setGoal(null)
    bot.handBusy = true
    c.log('combat', `${name} at ${t.username ?? t.name}`)
    const task = { get aborted() { return c.target !== t || !t.isValid || bot.health <= 0 || c.webs.stuck() } }
    move(task).catch((err) => c.log('combat', `${name} failed: ${err.message}`)).finally(() => {
      this.nextAt[name] = c.cd.tick + pause
      this.busy = null
      bot.handBusy = false
      c.owned = true // or the keys of the move stay pressed
      c.releaseControls()
    })
    return true
  }
}
