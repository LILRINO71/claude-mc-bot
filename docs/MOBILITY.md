# Mobility and safety

This page covers how the bot gets around and stays alive while doing it: the
`travel`, `bridge`, `pillar`, `escape` and `pearl` actions
(`src/skills/mobility.js`, helpers in `src/lib/mobility/`) and the safety
reflexes in `src/reflex/survival.js`. The design borrows ideas from Baritone,
the best-known Minecraft pathfinding mod. Its code is LGPL-3.0, so nothing here
is copied; the ideas are re-implemented on top of mineflayer-pathfinder 2.4.5.

Run the tests with `node test/mobility.js` (`ONLY=clutch`, `ONLY=travel` and so
on run one group). They read results from the server over RCON, never from the
bot's own logs.

## Part 1: what Baritone does

Sources, all on the `1.21.11` branch of
[cabaletta/baritone](https://github.com/cabaletta/baritone/tree/1.21.11):

| Topic | File |
|---|---|
| Cost units | [`ActionCosts.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/api/java/baritone/api/pathing/movement/ActionCosts.java) |
| Settings and defaults | [`Settings.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/api/java/baritone/api/Settings.java) |
| Safety rules | [`MovementHelper.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/main/java/baritone/pathing/movement/MovementHelper.java) |
| Movement types | [`movements/`](https://github.com/cabaletta/baritone/tree/1.21.11/src/main/java/baritone/pathing/movement/movements): `MovementTraverse`, `MovementAscend`, `MovementDescend`, `MovementFall`, `MovementDiagonal`, `MovementParkour`, `MovementPillar` |
| Search | [`AStarPathFinder.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/main/java/baritone/pathing/calc/AStarPathFinder.java), [`AbstractNodeCostSearch.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/main/java/baritone/pathing/calc/AbstractNodeCostSearch.java) |
| Heuristic | [`GoalXZ.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/api/java/baritone/api/pathing/goals/GoalXZ.java) |
| Segments, plan-ahead | [`PathingBehavior.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/main/java/baritone/behavior/PathingBehavior.java) |
| Execution, stuck checks, sprinting | [`PathExecutor.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/main/java/baritone/pathing/path/PathExecutor.java) |
| Mob avoidance | [`Avoidance.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/main/java/baritone/utils/pathing/Avoidance.java) |
| Ore memory | [`MineProcess.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/main/java/baritone/process/MineProcess.java) |
| World cache | [`CachedWorld.java`](https://github.com/cabaletta/baritone/blob/1.21.11/src/main/java/baritone/cache/CachedWorld.java) |

### Cost model

Baritone counts cost in game ticks. Walking one block costs 20 / 4.317 = 4.63
ticks, sprinting 3.56, wading through water 9.09, sneaking 15.4, and falling N
blocks costs the real number of ticks the fall takes (computed from the 0.98
drag and 0.08 gravity per tick). On top of the time it adds penalties for
things that cost resources or risk: `blockPlacementPenalty` = 20 ticks per
placed block, `blockBreakAdditionalPenalty` = 2 ticks plus the real mining
time, `jumpPenalty` = 2 (hunger), `walkOnWaterOnePenalty` = 3.

Each movement type has its own cost function:

- **Traverse**: one block flat, breaking or bridging the floor if needed
  (bridging is a sneak-backplace, so it costs sneak speed plus the place
  penalty plus any mining).
- **Ascend**: one block up with a jump. Costs the jump time plus the jump
  penalty, and refuses to break a falling block over its head.
- **Descend / Fall**: drop off an edge. A plain drop is allowed up to
  `maxFallHeightNoWater` = 3 blocks. With a water bucket in the hotbar,
  `allowWaterBucketFall` allows up to `maxFallHeightBucket` = 20 (below the 23
  that would kill an unarmoured player) and adds a placement cost for the
  bucket. Falls into water have no height limit.
- **Diagonal**: sqrt(2) times the walk cost; at least one of the two corner
  columns must need no mining.
- **Parkour**: jump to a block 2-4 blocks away (4 only with sprint; 2 from
  soul sand or magma). Off by default; the setting's comment warns it nearly
  always overshoots the landing.
- **Pillar**: jump-place straight up, impossible from ladders or bottom slabs,
  with a small extra cost when standing on air.

### Search and long distances

- A* with the `GoalXZ` heuristic: a mix of Manhattan and diagonal distance
  times `costHeuristic` = 3.563, which is the sprint cost per block, so the
  heuristic is in the same units as the costs.
- **Best-so-far paths**: the search keeps the best node for seven weight
  coefficients (1.5 ... 10). If it runs out of time (`primaryTimeoutMS` 500 ms,
  `failureTimeoutMS` 2 s) it returns the best partial path that goes at least
  5 blocks, so the bot always moves.
- **Segments**: paths end at the edge of loaded chunks
  (`pathingMaxChunkBorderFetch`), and the last 10% of long paths is cut off
  (`pathCutoffFactor` 0.9) because its end is the least reliable part. When
  the ticks left in the current path drop under `planningTickLookahead` = 150,
  Baritone plans the next segment in the background and splices it on, so the
  player never stops between segments.
- **Re-planning**: a movement whose cost rises by more than `maxCostIncrease`
  = 10 ticks since planning (a block changed) cancels the path. A movement that
  takes longer than its estimate plus `movementTimeoutTicks` counts as stuck
  and is re-planned. Being more than 2 blocks off the path for 200 ticks, or 3
  blocks at once, also re-plans.
- **Chunk cache**: `CachedWorld` keeps a compact copy of every chunk seen,
  saved per 512x512 region, so later paths can be planned through areas that
  are no longer loaded.

### Safety rules

- `avoidWalkingInto`: never step into any fluid, magma, cactus, berry bushes,
  fire, end portals, cobwebs or bubble columns.
- `avoidBreaking`: never break a block whose top or side touches a liquid
  (breaking it would let lava or water flow into the path), ice (turns into
  water), infested blocks, or a block next to unsupported sand or gravel.
- Falls: the 3-block / 20-block-with-bucket limits above. `MovementFall` places
  the water when the floor is in reach and picks it back up after landing.
- `Avoidance`: optional (off by default) cost multiplier around mobs
  (`mobAvoidanceCoefficient` 1.5 within `mobAvoidanceRadius` 8) and spawners
  (2.0 within 16).
- `backfill`: optional, fills holes behind the player.

### Ore memory

`MineProcess` keeps `knownOreLocations` from scanning loaded and cached chunks,
re-scans every `mineGoalUpdateInterval` = 5 ticks, also counts dropped items as
targets, and blacklists the closest location if no path reaches it.

### Comparison with mineflayer-pathfinder 2.4.5

| | Baritone | mineflayer-pathfinder (default) |
|---|---|---|
| Cost unit | ticks | "blocks walked" (walk 1, diagonal 1.41, jump up 2) |
| Break cost | mining ticks + 2 | (1 + 3 x dig seconds) x `digCost` (1) |
| Place cost | +20 ticks (about 4 blocks of walking) | `placeCost` = 1 |
| Water | 9.1 ticks/block (2x walking) + no walking into it | `liquidCost` = 1 extra |
| Lava | never enter; never break next to it | in `blocksToAvoid`; `dontCreateFlow` |
| Drops | 3, or 20 with a bucket | `maxDropDown` = 4, water any height |
| Parkour | off by default | on |
| Partial paths | best-so-far over 7 coefficients | yes (`partial` status, keeps computing) |
| Long trips | segments at chunk edges, plan-ahead splicing | one goal; plans as far as loaded chunks allow |
| Stuck | per-movement timeout, off-path checks | re-plans after 3.5 s without reaching a node |
| Mob avoidance | optional cost field | `entitiesToAvoid` set |
| World memory | region cache on disk | none |

## Part 2: what the bot does now

### Ideas used

| Baritone idea | Where | How |
|---|---|---|
| Placing is expensive, breaking costs extra | `lib/mobility/movements.js` | `placeCost` 4 (Baritone's 20-tick penalty in walking units), `digCost` 1.5 |
| Water is slow | `movements.js` | `liquidCost` 2 |
| `avoidWalkingInto` lava edges | `movements.js` | standing beside or above lava costs +15 per standing spot (a straight step pays it twice, so about 30 blocks of walking; a diagonal, jump or drop once); magma, cactus, berry bush, powder snow, wither rose and dripstone added to `blocksToAvoid` |
| Mob avoidance field | `movements.js` | +1.5 per standing spot within 8 blocks of a hostile mob (about +3 for a straight step; Baritone multiplies cost by 1.5 there) |
| `maxFallHeightNoWater` 3 / bucket 20 | `movements.js` | `maxDropDown` 3, or 20 with a water bucket |
| Throwaway blocks | `movements.js` | dirt, cobblestone, cobbled deepslate, netherrack, stone and stone variants for pillars and bridges |
| `avoidBreaking` next to fluids | already in pathfinder (`dontCreateFlow`), also in stuck recovery | the "break the block in the way" step skips blocks touching water or lava |
| Segments + plan-ahead | `lib/mobility/travel.js` | 64-block waypoints; the next one is planned when the bot is 14 blocks from the current one, so it never stops |
| Fresh plan per segment | `travel.js` | new Movements per segment (mobs move, the bucket may be used up) |
| Stuck checks | `travel.js` | no 1.5-block displacement in 3 s: re-plan, then jump forward, then break the block in the way, then a side waypoint; plus a 25 s no-progress check |
| Sprint-jumping | `travel.js` | jump while sprinting when the next 4 path nodes are flat, straight ahead, need no digging or placing, and have headroom |
| `MovementFall` water bucket | `reflex/survival.js` | the existing clutch, made reliable (see below) |
| `MovementPillar` | `lib/mobility/moves.js` | jump, place under the feet once the server has seen us above the block |
| Sneak-backplace bridging | `moves.js` | forward sneak-bridge: creep to the edge, place against the side of the block we stand on, step on |

Not used: the on-disk chunk cache and ore memory (no mining work in this
scope), path splicing inside the search (pathfinder owns its A*), and
diagonal descend.

### Safety reflexes (`src/reflex/survival.js`)

They run every physics tick. While one is active, `bot.hazard` names it
(`fall`, `lava`, `fire`, `drowning`, `suffocation`) and `travel` pauses.

- **Water clutch**: places water when the floor is within 4.5 blocks of the
  eyes, picks it back up after landing.
- **Lava**: stops the path, and with a water bucket pours water on the floor
  under it at once (the lava it stands in becomes water, the sources next to it
  obsidian). Then it swims for the nearest standable block that is clear of
  lava, and keeps going after leaving the lava until no lava is under or beside
  its hitbox. The water is left in place while lava is still next to it.
- **Fire**: with a water bucket, pours water at its own feet and picks it up
  again; otherwise walks into water within 5 blocks.
- **Drowning**: when the head is under water and nothing is swimming for it
  (or air is at half), it swims up; if the way up is blocked and air is low it
  heads for the nearest open water column.
- **Suffocation**: after 5 ticks with the eyes inside an opaque block, digs it.
- **Void and deadly drops**: while walking on the ground it checks the column
  0.7 blocks ahead. If there is nothing to land on within 23 blocks (or, with a
  water bucket, nothing at all down to the bottom of the world) and the gap is
  not a short parkour jump, it holds sneak so it cannot walk off.

- **Hurt log**: every hit outside a fight (all hits with `LOG_HURT=1`) logs one
  `survival: hurt` line with the hazard, fire, nearest mob and air, so a death
  can be traced afterwards.

### What changed in the clutch, and why

Baseline (old code, this test, 5 trials each): 20 blocks 4/5, 60 blocks 3/5,
90 blocks 5/5, 115 blocks 5/5. Every miss took the full fall damage.
Instrumenting a miss at 20 blocks (block updates and landing tick logged by the
bot) showed the use was sent when the floor was 1.34 blocks below the feet,
the bot landed the next tick, and the water and the landing reached the server
in the same tick. The tick before, the floor was 4.47 blocks from the eyes: in
reach (4.5), but the old gate was `eyeDist <= 4.4`, so the bot waited.

Two changes:

1. **Reach gate 4.4 -> 4.49.** This is the change that measurably fixed it:
   with the move-hook change alone, the same start height still missed (5/6 at
   20 blocks); with the gate too, 16/16 at 20 and 40 blocks.
2. **Send order.** The use was sent with `setImmediate`, meant to run after this
   tick's position packet. When Node's timer runs late, mineflayer runs two
   physics ticks back to back, so the next position could go out first. The use
   now goes out from mineflayer's `move` event, which fires synchronously right
   after the position packet. This closes a real gap, but no miss was shown to
   come from it.

Limit: the bucket must be used on a tick when the floor is within 4.49 - 1.62
= 2.87 blocks of the feet. At 115 blocks the bot falls about 2.89 blocks per
tick, so a tick in that window is no longer guaranteed (about a 1% gap); near
terminal speed (3.92 blocks/tick, falls of 250+ blocks) roughly a quarter of
falls would have no usable tick. Untested idea: sneaking during the fall
lowers the eyes to 1.27 and widens the window to 3.22 blocks.

### Pearl aim

The solver simulates the pearl (speed 1.5 blocks/tick from eye height - 0.1,
then per tick gravity 0.03, drag x0.99, move). Measured on this server, the
thrower lands where the pearl was at the *start* of the tick in which it hit,
not at the hit point. That is up to one tick of travel (about 1-1.4 blocks)
short, and which tick the hit falls in flips with tiny errors from the random
spread. So the solver aims the hit point half a step past the target:
whichever tick it lands in, the thrower ends up within half a step of the
target. Arcs above 45 degrees are not used.

## Tracking players

Code: `src/lib/mobility/track.js`. Actions: `track` (where everyone is or was
last seen), `follow` (keep up with a player) and `fight` (chase and fight).

The server sends a player's position only within its view distance, so the bot
cannot see anyone further away. It remembers the last place, speed and
footprints of every player it has seen. To close in, it takes the first of
these that works:

1. **Run straight** when the ground in between can be walked: steps of one
   block up, drops of up to three, swimming at the surface. This needs no path
   search, so there are no pauses.
2. **Run along the target's footprints**, cutting corners. Where it walked, we
   can walk.
3. **Find a path** to where the target is heading. The path is renewed only
   when the target has really moved.
4. **Use `travel`** when the target is far away, or when the bot has not got
   closer for a few seconds.
5. **Search** when the target is out of sight: first the last spot, then on in
   the direction it was going, then rings of 70 and 140 blocks around that.

Run the tests with `node test/tracking.js` (`SPOT=x,z` picks the place).

## Results

Final full run of `node test/mobility.js` (2026-12-17, after the last code
change), all server-measured over RCON:

| Test | Result |
|---|---|
| travel 300 blocks, real terrain | arrived in 102.9 s (2.9 blocks/s), 0 stuck events, 1 re-plan, 7 segments, 15 sprint-jumps, 0 damage |
| bridge 20 over a 160-block drop | 20 placed, did not fall (lowest y 230.0), 39.8 s |
| pillar 10 | climbed 10.0, 8.8 s |
| lava 3x3 pool, no bucket | survived 3/3, 16 damage each, out of the pool in 2.4-2.6 s |
| lava 3x3 pool, water bucket | survived 3/3, 4 damage each (water left in place, lava still beside it) |
| drowning, 9-deep open column, 45 s | survived, 0 damage, air never below 249/300 |
| clutch 20 / 60 / 90 / 115 blocks | 5/5, 5/5, 5/5, 5/5 saves, bucket recovered 20/20 (random start offsets) |
| pearl, 8-38 blocks | mean miss 0.99, max 1.61 blocks |
| escape (pillar, day) | up 3 |
| escape (dig in) | down 3, sealed |

Across all runs in this session:

- **Clutch**: 20/20 saves in each of the last three full runs, plus 16/16 at 20
  and 40 blocks after the gate fix (baseline before: 17/20).
- **Pearl**: mean miss 0.43, 0.60, 0.73 and 0.99 in four runs (aiming the hit
  point itself gave 0.86-0.98 and a systematic 1-block short).
- **Travel** on the land route: 4 of 4 arrived since the fight-leaving logic
  went in (100-120 s; one run had 3 stuck events, one left a fight with a
  skeleton). Before it, 3 of 5 runs died; the hurt log shows two of them shot
  by pillagers from an outpost on the route while the bot stood and fought (the
  first death came before the hurt log existed).
- **Lava, no bucket, 3x3 pool**: 13 of 15 trials survived. Two deaths were
  the first trial after the bot joined (one confirmed by the hurt log): it had
  already lost 15 health falling through the arena floor while the arena was
  rebuilt (fixed by parking the bot in the air first). One earlier death, before the later lava fixes, is
  unexplained. A 5x5 pool (2.5 blocks to the rim) killed the bot in all 3 runs.

## Known weaknesses

- **Lava without a bucket is close to lethal.** Swimming in lava is about 0.8
  blocks/s and lava does about 8 damage/s, so from the middle of a 3x3 pool the
  bot loses 16 of 20 health, and from the middle of a 5x5 pool it died in all 3 runs. Vanilla
  physics, not bot speed, sets this. The lava test was softened from 5x5 to
  3x3 and has a 1-block water hole 4 blocks from the rim to put the fire out.
- **Water poured into lava is not taken back** while lava is still next to it,
  so the lava test ends with no bucket.
- **Travel route.** The briefed area (x 4000-4500, z -2000) is open ocean on
  this seed, so the test uses x = 3700, z -1050 to -1350.
- **Travel speed** is 2.5-3 blocks/s on that hilly forest route, about half a
  sprint. Pathfinder walks jump-ups and turns slowly; sprint-jumps only fire on
  straight flat stretches.
- **Leaving fights** turns `autoDefend` off for 20 s, so a zombie behind the bot
  gets free hits during that time.
- **Not covered by a test**: the void guard (one log line at the end of the
  bridge test), suffocation dig-out, `escape` choosing dig-in by itself at
  night, 20-block drops with a bucket during travel, pearls to a higher or
  lower spot, and falls above 115 blocks.
- **Bridge** is slow (about 2 s per block) because it creeps to the edge
  sneaking before every placement.
- **Pillar** sometimes needs a second jump when the server has not yet seen the
  bot above the block.
