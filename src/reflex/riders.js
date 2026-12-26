// The server sends no positions for whoever sits on something: only the mount
// moves. Without this a rider stays where it got on, out of reach of every reflex.

export function moveRiders(bot) {
  bot.on('physicsTick', () => {
    for (const e of Object.values(bot.entities)) {
      const v = e.vehicle
      if (!v?.isValid || !v.position || e === bot.entity) continue
      e.position.set(v.position.x, v.position.y + (v.height ?? 1) * 0.75, v.position.z)
    }
  })
}
