// The jab of a spear with Lunge: it throws us where we look, level with the ground,
// 0.458 blocks a tick per level. Not in water, not while gliding.

import { enchantLevel } from '../lib/enchants.js'

const STAB = 7 // player_action: the jab. The library knows no name for it.
export const LUNGE = 0.458

export function lungeSlot(bot) {
  for (let i = 0; i < 9; i++) {
    const it = bot.inventory.slots[36 + i]
    if (it?.name.endsWith('_spear') && enchantLevel(bot, it, 'lunge') > 0) return i
  }
  return -1
}

// Speed the lunge gives, in blocks a tick; 0 without one.
export function lungeSpeed(bot) {
  const s = lungeSlot(bot)
  return s < 0 || bot.food <= 6 ? 0 : LUNGE * enchantLevel(bot, bot.inventory.slots[36 + s], 'lunge')
}

// Spear, jab and back to what we held, in one tick. The server must have our view.
export function stab(bot) {
  const back = bot.quickBarSlot
  bot.setQuickBarSlot(lungeSlot(bot))
  bot._client.write('block_dig', { status: STAB, location: { x: 0, y: 0, z: 0 }, face: 0, sequence: 0 })
  bot.swingArm('right')
  bot.setQuickBarSlot(back)
  bot.reflex?.cooldown?.onAttack()
}
