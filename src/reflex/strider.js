// Depth Strider for the bot's own movement. prismarine-physics looks for it in the
// NBT of the boots, where it has not been since 1.20.5, and its formula speeds up
// to 0.7 a tick where the game takes the walking speed. Without it every current
// holds the bot in place.

import { enchantLevel } from '../lib/enchants.js'

const WATER_DRAG = 0.8
const LAND_DRAG = 0.546

export function depthStrider(bot) {
  const { physics } = bot
  const simulate = physics.simulatePlayer
  const plain = physics.liquidAcceleration
  physics.simulatePlayer = (state, world) => {
    const level = state.isInWater ? Math.min(3, enchantLevel(bot, bot.inventory.slots[8], 'depth_strider')) : 0
    if (!level) return simulate(state, world)
    const share = level / 3 * (state.onGround ? 1 : 0.5)
    const walk = 0.1 * (state.control.sprint ? 1.3 : 1) * (1 + 0.2 * state.speed)
    state.depthStrider = 0
    physics.liquidAcceleration = plain + (walk - plain) * share
    try { simulate(state, world) } finally { physics.liquidAcceleration = plain }
    if (state.isInWater) {
      const drag = (WATER_DRAG + (LAND_DRAG - WATER_DRAG) * share) / WATER_DRAG
      state.vel.x *= drag
      state.vel.z *= drag
    }
    return state
  }
}
