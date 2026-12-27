// The step from soul sand up to a full block, an eighth of a block, where the roof is
// two blocks high. prismarine-physics lifts us by its whole step height first, and once we
// touch the edge it no longer sees the roof ahead: the head hits that, and we stand there
// for good. One bot starved on its way home so. Touching something, every other tick
// tries a low step instead.

export function lowStep(bot) {
  const { physics } = bot
  const simulate = physics.simulatePlayer
  const full = physics.stepHeight
  let low = false
  physics.simulatePlayer = (state, world) => {
    low = state.isCollidedHorizontally && !low
    physics.stepHeight = low ? 0.15 : full
    try { return simulate(state, world) } finally { physics.stepHeight = full }
  }
}
