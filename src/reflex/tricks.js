// The showy moves in a fight with a player, picked by distance and by what is in
// the bag. Each one owns the hand and the keys until it is over (`busy`).
//
//   smash   wind charge up, mace down; a Wind Burst mace throws us up again for
//           the next one (src/skills/mace.js does the flying)
//   dive    elytra and rockets up, mace down, under open sky only
//   lunge   a spear with Lunge throws us at him: spear, stab and back to the sword
//           in one tick, so the sword is out again when we arrive

import { enchantLevel } from '../lib/enchants.js'

const STAB = 7 // player_action: the jab of a spear. The library knows no name for it.
const CHAIN = 3 // smashes in a row off one Wind Burst mace

export class Tricks {
  constructor(combat) {
    this.c = combat
    this.bot = combat.bot
    this.busy = null
    this.nextAt = { smash: 0, dive: 0, lunge: 0 }
    this.stats = { smash: 0, smashHits: 0, dive: 0, diveHits: 0, lunge: 0 }
  }

  has(name) { return this.bot.inventory.items().find((i) => i.name === name) }

  // Air above our head, `up` blocks of it.
  sky(up) {
    const p = this.bot.entity.position
    for (let y = 2; y <= up; y++) if (this.c.solid(p.offset(0, y, 0))) return false
    return true
  }

  // Returns true when a move has begun.
  tick(t, hd) {
    const { bot, c } = this
    const mace = bot.reflex?.mace
    const me = bot.entity
    if (!c.cfg.tricks || t.type !== 'player' || bot.handBusy || bot.hazard || !me.onGround || me.isInWater || t.isInWater || bot.health <= 10) return false
    const now = c.cd.tick
    const ready = (name) => now >= this.nextAt[name]
    const maced = mace?.smashOnce && this.has('mace')
    if (maced && ready('dive') && hd > 6 && hd < 40 && bot.health > 14 && this.has('firework_rocket') && (this.has('elytra') || bot.inventory.slots[6]?.name === 'elytra') && this.sky(40)) {
      return this.run('dive', 900, async (task) => {
        const r = await mace.elytraStrike(task, t, 20)
        if (r?.struck) this.stats.diveHits++
      })
    }
    if (maced && ready('smash') && hd < 10 && this.has('wind_charge') && this.sky(10)) return this.run('smash', 140, (task) => this.smash(task, t, mace))
    if (ready('lunge') && hd > 4.5 && hd < 12 && c.cd.ready() && bot.food > 6 && c.canSee(t) && this.lungeSlot() >= 0) return this.run('lunge', 60, () => this.lunge(t, hd))
    return false
  }

  async smash(task, t, mace) {
    let r = await mace.smashOnce(task, t, 'wind')
    for (let i = 1; r?.struck; i++) {
      this.stats.smashHits++
      const burst = enchantLevel(this.bot, mace.maceItem(), 'wind_burst')
      if (i >= CHAIN || !burst || task.aborted || !(await this.until(() => this.bot.entity.velocity.y > 0.3, 8))) return
      r = await mace.smashOnce(task, t, 'drop')
    }
  }

  lungeSlot() {
    for (let i = 0; i < 9; i++) {
      const it = this.bot.inventory.slots[36 + i]
      if (it?.name.endsWith('_spear') && enchantLevel(this.bot, it, 'lunge') > 0) return i
    }
    return -1
  }

  // The impulse goes where we look, and carries three times as far off the ground.
  async lunge(t, hd) {
    const { bot, c } = this
    const at = () => bot.lookAt(t.position.offset(0, (t.height ?? 1.8) * 0.7, 0), true)
    bot.setControlState('forward', true)
    bot.setControlState('sprint', true)
    if (hd > 6.5) bot.setControlState('jump', true)
    at()
    await this.ticks(1)
    bot.setControlState('jump', false)
    at()
    await this.ticks(1) // the server has our view now
    const back = bot.quickBarSlot
    bot.setQuickBarSlot(this.lungeSlot())
    bot._client.write('block_dig', { status: STAB, location: { x: 0, y: 0, z: 0 }, face: 0, sequence: 0 })
    bot.swingArm('right')
    bot.setQuickBarSlot(back)
    c.cd.onAttack()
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
    const task = { get aborted() { return c.target !== t || !t.isValid || bot.health <= 0 } }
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
