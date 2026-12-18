// Combat actions for Claude. The per-tick work lives in src/reflex/combat.js;
// these only point it at a target and tune it.
//   duel        fight one player (or any entity) to the end
//   fight_group clear every hostile in a radius, best target first
//   set_combat  tune the reflex (auto-defend, shield, crits, gapples, radii)

import pathfinderPkg from 'mineflayer-pathfinder'
import { makeRng } from '../reflex/combat.js'

const { goals } = pathfinderPkg

export function install(bot, log) {
  const combat = bot.reflex.combat
  const actions = bot.actions

  // Walk toward a far target with the pathfinder; the reflex takes over close in.
  function approach(task, isDone) {
    return (async () => {
      while (!task.aborted && !isDone()) {
        const t = combat.target
        if (t && t.position.distanceTo(bot.entity.position) > 8) bot.pathfinder.setGoal(new goals.GoalFollow(t, 3), true)
        else bot.pathfinder.setGoal(null)
        await new Promise((r) => setTimeout(r, 250))
      }
      bot.pathfinder.setGoal(null)
    })()
  }

  actions.register('duel', 'Fight one player or entity to the end with shield, crits and W-taps. args: {target} = player name', ({ target }) => {
    const e = bot.players[target]?.entity ?? Object.values(bot.entities).find((x) => x !== bot.entity && (x.username === target || x.name === target))
    if (!e) throw new Error(`can't see ${target}`)
    return actions.startTask(`duel ${target}`, async (task) => {
      combat.engage(e, { explicit: true })
      await approach(task, () => combat.target !== e || !e.isValid)
      return e.isValid ? 'target lost' : 'target dead'
    })
  })

  actions.register('fight_group', 'Clear all hostile mobs within a radius, creepers first, then whatever can hit us, then the weakest. args: {radius?=16}', ({ radius = 16 } = {}) => {
    // startTask stops the old task (and combat) first, so arm the group inside it.
    return actions.startTask(`fight_group r${radius}`, async (task) => {
      combat.fightGroup(Number(radius))
      await approach(task, () => !combat.group)
      return 'area clear'
    })
  })

  actions.register('set_combat', 'Tune combat. args: {autoDefend?, useShield?, crits?, gapple?, combo?, fastStun?, defendRadius?, rangedRadius?, creeperRadius?, seed?}', (a = {}) => {
    if (a.autoDefend !== undefined) combat.autoDefend = !!a.autoDefend
    for (const k of ['useShield', 'crits', 'gapple', 'combo', 'fastStun']) if (a[k] !== undefined) combat.cfg[k] = !!a[k]
    if (a.seed !== undefined) combat.rng = makeRng(Number(a.seed))
    for (const k of ['defendRadius', 'rangedRadius', 'creeperRadius']) if (a[k] !== undefined) combat.cfg[k] = Number(a[k])
    log('combat', `settings ${JSON.stringify({ autoDefend: combat.autoDefend, ...combat.cfg })}`)
    return { autoDefend: combat.autoDefend, ...combat.cfg }
  })
}
