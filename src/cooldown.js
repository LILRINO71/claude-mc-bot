// Attack cooldown tracker. Mineflayer does not track this, so we count ticks
// ourselves. Formula from minecraft.wiki/w/Attack_speed:
//   T = 20 / attackSpeed ticks; charge p = clamp((t + 0.5) / T, 0, 1)
//   damage multiplier = 0.2 + 0.8 * p^2
// Crits, sweeps and sprint-knockback need p > 0.9 (84.8% damage).

const SPEED = {
  sword: 1.6,
  axe: { wooden: 0.8, stone: 0.8, iron: 0.9, golden: 1.0, diamond: 1.0, netherite: 1.0, copper: 0.8 },
  trident: 1.1,
  mace: 0.6,
  shovel: 1.0,
  pickaxe: 1.2,
  hoe: { wooden: 1.0, stone: 2.0, iron: 3.0, golden: 1.0, diamond: 4.0, netherite: 4.0, copper: 2.0 },
}

export function attackSpeedOf(item) {
  if (!item) return 4.0
  const name = item.name
  const [material, kind] = name.includes('_') ? [name.slice(0, name.lastIndexOf('_')), name.slice(name.lastIndexOf('_') + 1)] : ['', name]
  const s = SPEED[kind]
  if (s === undefined) return 4.0
  if (typeof s === 'number') return s
  return s[material] ?? 1.0
}

export class Cooldown {
  constructor(bot) {
    this.bot = bot
    this.tick = 0
    this.lastReset = -100
    bot.on('physicsTick', () => { this.tick++ })
    // Only another item type resets the charge, as in vanilla (Player.tick,
    // isSameItem). This event also fires when a hit wears the sword or the shield.
    let held = bot.heldItem?.name
    bot.on('heldItemChanged', (item) => {
      if (item?.name === held) return
      held = item?.name
      this.lastReset = this.tick
    })
  }

  periodTicks() {
    return 20 / attackSpeedOf(this.bot.heldItem)
  }

  // Charge right now, 0..1.
  charge(ahead = 0) {
    const t = this.tick + ahead - this.lastReset
    return Math.max(0, Math.min(1, (t + 0.5) / this.periodTicks()))
  }

  // Ticks until charge is full.
  ticksToReady() {
    return Math.max(0, Math.ceil(this.periodTicks() - 0.5 - (this.tick - this.lastReset)))
  }

  ready() {
    return this.charge() >= 1
  }

  onAttack() {
    this.lastReset = this.tick
  }
}
