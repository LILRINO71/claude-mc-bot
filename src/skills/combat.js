// Combat actions for Claude. The per-tick work lives in src/reflex/combat.js;
// these only point it at a target and tune it.
//   fight, duel hunt down one player or mob and fight it to the end
//   fight_group clear every hostile in a radius, best target first
//   set_combat  tune the reflex (auto-defend, shield, crits, gapples, radii)

import pathfinderPkg from 'mineflayer-pathfinder'
import { makeRng } from '../reflex/combat.js'
import { canFight, fightBack, hunt, playerRef } from '../lib/mobility/track.js'
import { makeMovements } from '../lib/mobility/movements.js'

const { goals } = pathfinderPkg

export function install(bot, log) {
  const combat = bot.reflex.combat
  const actions = bot.actions

  // Walk with the pathfinder to a target that is far away, up on a ledge or
  // behind something; the reflex takes over where it can run straight at it.
  async function approach(task, isDone) {
    let goalOf = null
    let blockedAt = null
    while (!task.aborted && !isDone()) {
      const t = combat.target
      // Never let go in the middle of a jump.
      if (goalOf && goalOf.isValid && !bot.entity.onGround && !bot.entity.isInWater) { await new Promise((r) => setTimeout(r, 25)); continue }
      if (!t || canFight(bot, t, true)) blockedAt = null
      else blockedAt ??= Date.now()
      combat.walk = !!blockedAt && Date.now() - blockedAt > 300
      if ((combat.walk ? t : null) !== goalOf) {
        goalOf = combat.walk ? t : null
        if (goalOf) bot.pathfinder.setMovements(makeMovements(bot))
        bot.pathfinder.setGoal(goalOf && new goals.GoalFollow(goalOf, 2), !!goalOf)
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    if (task.aborted) return // the task that stopped us has the pathfinder now
    combat.walk = false
    bot.pathfinder.setGoal(null)
  }

  // Players are known by name, so we can search for one that got away. A mob
  // that leaves our view is gone for good.
  const order = ({ target }) => {
    let ref = playerRef(bot, target)
    if (!bot.players[target]) {
      const e = actions.findTarget(target)
      if (!e) throw new Error(`no ${target} in sight`)
      ref = { key: `${e.name} ${e.id}`, get: () => (e.isValid ? e : null), gone: () => true }
    } else if (!bot.tracker.seen.has(target)) throw new Error(`have not seen ${target} yet`)
    return actions.startTask(`fight ${target}`, (task) => hunt(bot, task, ref, bot.mobility.stats, log))
  }
  const ORDER = 'Chases over any ground, and searches for a player that gets out of sight. args: {target} = player name, mob type, or "nearest_hostile"'
  actions.register('fight', `Hunt down one player or mob and fight it to the end. ${ORDER}`, order)
  actions.register('duel', `The same as fight. ${ORDER}`, order)

  // Attacked with nothing else to do: go after him. During a survival task
  // waitCombat() does that. An order to stop fighting must not come back as this.
  let gaveUp = -1
  bot.once('end', () => clearInterval(timer))
  const timer = setInterval(() => {
    if (actions.task || combat.explicit || combat.group || combat.running || !combat.autoDefend || !bot.entity) return
    const t = combat.enemy()
    // One that got away has to hit us again, or we would start over at once.
    if (!t || combat.hitsBy.get(t.id).hit <= gaveUp) return
    const grudge = combat.hitsBy.get(t.id)
    actions.startTask(`fight back ${t.username}`, async (task) => {
      combat.hitsBy.set(t.id, grudge) // startTask cleared it
      const r = await fightBack(bot, task, t.username, log)
      if (r === 'got away') gaveUp = combat.cd.tick
      return r
    })
  }, 250)

  actions.register('fight_group', 'Clear all hostile mobs within a radius, creepers first, then whatever can hit us, then the weakest. args: {radius?=16}', ({ radius = 16 } = {}) => {
    // startTask stops the old task (and combat) first, so arm the group inside it.
    return actions.startTask(`fight_group r${radius}`, async (task) => {
      combat.fightGroup(Number(radius))
      await approach(task, () => !combat.group)
      return 'area clear'
    })
  })

  actions.register('set_combat', 'Tune combat. args: {autoDefend?, useShield?, crits?, gapple?, combo?, fastStun?, bow?, tricks?, defendRadius?, rangedRadius?, creeperRadius?, seed?}', (a = {}) => {
    if (a.autoDefend !== undefined) combat.autoDefend = !!a.autoDefend
    for (const k of ['useShield', 'crits', 'gapple', 'combo', 'fastStun', 'bow', 'tricks']) if (a[k] !== undefined) combat.cfg[k] = !!a[k]
    if (a.seed !== undefined) combat.rng = makeRng(Number(a.seed))
    for (const k of ['defendRadius', 'rangedRadius', 'creeperRadius']) if (a[k] !== undefined) combat.cfg[k] = Number(a[k])
    log('combat', `settings ${JSON.stringify({ autoDefend: combat.autoDefend, ...combat.cfg })}`)
    return { autoDefend: combat.autoDefend, ...combat.cfg }
  })
}
