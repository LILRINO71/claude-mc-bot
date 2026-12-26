// Mobility skill: Baritone-inspired travel and moves. See docs/MOBILITY.md.
//   travel  {x, z, y?, range?}  long trips in 64-block segments, stuck recovery
//   goto    {x, y?, z, range?}  the same, stopping closer to the spot
//   follow  {player, range?}    stay near a player, search when out of sight
//   track                       who is online and where we last saw them
//   bridge  {direction, length} sneak-bridge (direction: north/south/east/west)
//   pillar  {height}            jump-place straight up
//   escape  {mode?}             pillar up 3, or dig in 3 and seal (night + mobs)
//   pearl   {x, y, z}           throw an ender pearl to land on a spot
//   mobility_stats              counters for the above and the safety reflexes

import { travel } from '../lib/mobility/travel.js'
import { PlayerTracker, pursue, playerRef } from '../lib/mobility/track.js'
import { bridge, pillar, escape, pearl } from '../lib/mobility/moves.js'

export function install(bot, log) {
  const stats = { segments: 0, replans: 0, stuckEvents: 0, pathfinderStuck: 0, sprintJumps: 0, blocksPlaced: 0, pearls: 0, flees: 0 }
  bot.mobility = { stats, bridging: false }
  bot.tracker = new PlayerTracker(bot)
  const A = bot.actions
  A.register('travel', 'Travel to a far spot in 64-block segments with stuck recovery, sprint-jumping, lava/water-edge avoidance. args: {x, z, y?, range?}',
    (a) => A.startTask(`travel ${a.x} ${a.y ?? '~'} ${a.z}`, (task) => travel(bot, task, a, stats, log)))
  A.register('goto', 'Walk to a position. args: {x, y?, z, range?}',
    (a) => A.startTask(`goto ${a.x} ${a.y ?? '~'} ${a.z}`, (task) => travel(bot, task, { ...a, range: a.range ?? 1 }, stats, log)))
  A.register('follow', 'Follow a player until told to stop. Out of sight, it goes to where it last saw them and searches from there. args: {player, range?}', (a) => {
    if (!bot.players[a.player]) throw new Error(`${a.player} is not online`)
    if (!bot.tracker.seen.has(a.player)) throw new Error(`have not seen ${a.player} yet`)
    return A.startTask(`follow ${a.player}`, (task) => pursue(bot, task, playerRef(bot, a.player), { range: Number(a.range ?? 2) }, stats, log))
  })
  A.register('track', 'Where every online player is, or was last seen and which way they were going.', () => bot.tracker.report())
  A.register('bridge', 'Sneak-bridge over a gap placing cheap blocks. args: {direction: north|south|east|west, length}',
    (a) => A.startTask(`bridge ${a.direction} ${a.length}`, (task) => bridge(bot, task, a, stats, log)))
  A.register('pillar', 'Jump-place straight up. args: {height}',
    (a) => A.startTask(`pillar ${a.height}`, (task) => pillar(bot, task, a, stats, log)))
  A.register('escape', 'Get away from danger: pillar up 3, or (night, 3+ mobs) dig 3 down and seal. args: {mode?: pillar|dig}',
    (a) => A.startTask('escape', (task) => escape(bot, task, a, stats, log)))
  A.register('pearl', 'Throw an ender pearl to land on a spot (solves the throw angle). args: {x, y?, z}',
    (a) => pearl(bot, a, stats, log))
  A.register('mobility_stats', 'Counters for travel, moves and the safety reflexes, plus the current hazard.',
    () => ({ ...stats, hazard: bot.hazard ?? null, survival: bot.reflex?.survival?.stats }))
}
