# Mace combat and elytra macing

This page covers the mace code: the per-tick strike timing in
`src/reflex/mace.js`, the maneuvers and actions in `src/skills/mace.js`, and
the benchmark in `test/mace.js`. Everything below is for Java Edition 1.21.11
(the local test server) with Mineflayer 4.39.1 and prismarine-physics 1.11.1.

Run the benchmark with `node test/mace.js`. `ONLY=height,stun` runs only the
scenarios whose names start with those words, and `ROUNDS=3` sets the repeats
(default 6). The `moving` scenario has its own settings: `MOVING=wind,elytra`,
`PATTERNS=walk,sprint,strafe,sprintjump`, `MROUNDS=10` and `SEED=1`. The bot
is `MaceBot` on control port 3111, and the arena is at x=5000 z=5000, y=200.
`LANE=1` starts a second copy with other names, another port and another
platform, for running `moving` twice at once. Damage comes from the server: the target's `Health`, or
the `damage_taken` stat for a player target, because players regenerate
between the hit and the read. Survival comes from the `deathCount` and
`damage_taken` scoreboards.

## Mechanics, with sources

Each fact carries a label:

- **VERIFIED (code)** means read in the decompiled 1.21.11 source. The
  source is the unofficial decompile at
  [rrrRex1024/minecraft-1-21-11-source](https://github.com/rrrRex1024/minecraft-1-21-11-source),
  in `MaceItem.java`, `Player.java`, `LivingEntity.java`, `Entity.java`,
  `ServerGamePacketListenerImpl.java`, `BlocksAttacks.java`,
  `CombatRules.java` and `Items.java`.
- **VERIFIED (data)** means read in the server jar's own data files
  (`test-server/versions/1.21.11/server-1.21.11.jar`). This is first-party.
- **MEASURED** means tested on the local server by `test/mace.js` or the
  one-off probes on that server.
- **WIKI** means stated on [minecraft.wiki/w/Mace](https://minecraft.wiki/w/Mace)
  and not checked further.

| Fact | Status |
|---|---|
| A smash needs `fallDistance > 1.5` and no glide: `canSmashAttack = fallDistance > 1.5 && !isFallFlying()`. | VERIFIED (code), MEASURED |
| A flat jump never smashes. The server's fall from a jump peaks at 1.13 blocks. A drop needs about 2.1 blocks or more, because the last airborne tick of a 2-block drop is at 1.58. | MEASURED |
| Bonus per block: `4*f` for f ≤ 3, `12 + 2*(f-3)` for f ≤ 8, `22 + (f-8)` after that, with no cap. | VERIFIED (code), MEASURED (error ≤ 0.03 HP from 2.1 to 28.5 blocks) |
| The bonus is **not** scaled by the attack charge. `Player.attack` scales the base damage by `0.2 + 0.8c²`, adds the mace bonus after that, then applies x1.5 to the sum if the hit is a crit. A crit needs charge > 0.9, fall > 0, not on the ground and **not sprinting**. | VERIFIED (code), MEASURED (`charge` scenario: 4 partly charged hits match the unscaled model within 0.8 HP; the scaled model is off by 8 to 16 HP) |
| Density adds `0.5 * level` per block fallen, inside the bonus, so the crit multiplies it too. Normal hits gain nothing. | VERIFIED (data `enchantment/density.json`, code), MEASURED (Density V at 7.56 blocks: 69.03, as predicted) |
| Breach adds `-0.15 * level` to the armor **fraction** (an absolute amount, clamped at 0), not 15% of it. Breach IV wipes out up to 60 points of armor fraction. | VERIFIED (data `breach.json`, `CombatRules.getDamageAfterAbsorb`), MEASURED (full diamond armor on a zombie, 22 armor and 8 toughness: plain smash 40.68 → 21.43, Breach IV 40.68 → 40.68) |
| Wind Burst: after a smash (fall ≥ 1.5, not flying), an explosion at the attacker with radius 3.5. Its knockback multiplier is 1.2 / 1.75 / 2.2 for levels I–III. It does not cancel fall damage. | VERIFIED (data `wind_burst.json`), WIKI. Not measured. |
| A blocked smash does **not** reset the attacker's fall, so we take the fall damage. | MEASURED (`stun`, plain smash into a shield) |
| A wind charge launch makes the server ignore the fall down to the height of the burst. Gliding ends that after a 40-tick grace time. | VERIFIED (code `Player.causeFallDamage`, `setIgnoreFallDamageFromCurrentImpulse`, `handleMovePlayer`), consistent with the `miss` scenario |
| Any upward movement packet resets the fall to 0. | VERIFIED (code `handleMovePlayer`, `movedUpwards`) |
| A smash resets the attacker's fall to 0 (`postHurtEnemy`), sets the attacker's vertical speed to 0.01 and sends us that velocity. The bot uses that packet to confirm a smash. | VERIFIED (code), MEASURED (every confirmed hit) |
| Nearby mobs get knocked back within **3.5** blocks of the target (power 0.7, doubled above a 5-block fall). The wiki says 2.5. | VERIFIED (code). The wiki disagrees. |
| The mace has base damage 6 (attribute 1 + 5), attack speed 0.6 (33.3 ticks to full charge) and 500 durability. | VERIFIED (code, `Items.java`) |
| A shield blocks a smash. Smash damage (`mace_smash`) is not in `#bypasses_shield`. A mace does **not** disable a shield (`Weapon(1)`, disable time 0), but an axe does, for 5 s (`axe(...)` → `Weapon(1, 5.0F)`). | VERIFIED (data, code), MEASURED (a plain smash on a raised shield: 38.1 blocked, 0 dealt) |
| Only the horizontal angle matters for blocking, so a hit from straight above still meets a shield facing us. | VERIFIED (code `applyItemBlocking`) |
| **Stun slam:** an axe hit and then a mace hit, in the same tick, on a raised shield. The axe hit is blocked and disables the shield, and a fully blocked hit leaves `lastHurt = 0`. The mace hit then lands in full. The axe hit resets our charge, so the mace hit does `0.2 x attack damage + bonus`, with no crit. | VERIFIED (code), MEASURED (19.0 dealt = 1.6 + 17.4 bonus at 5.69 blocks, 9 of 9 rounds) |
| **Attribute swap:** a hotbar change resets the charge and the attack attributes only on the player's next server tick (`Player.tick`). "Switch to the mace + attack" in one tick therefore uses the previous weapon's charge and attack damage, and the mace still adds its bonus. | VERIFIED (code), MEASURED (netherite sword, then the mace in the hit tick: 38.07 against 35.07 with the mace held throughout) |
| The server builds the fall from the y deltas of our movement packets (`fallDistance -= dy` when dy < 0) and resets it on any packet that says `onGround` or puts us in water. A hit therefore has to reach the server before the landing packet. | VERIFIED (code `Entity.checkFallDamage`) |
| Gliding: a level glide holds the fall at 1.0, a rocket climb resets it to 0, and a steep dive (sinking faster than 0.5 blocks/tick) adds every block. | MEASURED (server `fall_distance` sampled during flights), consistent with `Entity.checkFallDistanceAccumulation` |
| A second `start_fall_flying` packet while gliding makes the server stop the glide (`tryToStartFallFlying` fails, so `stopFallFlying`). | VERIFIED (code), MEASURED |
| A wind charge thrown straight down from the ground lifts us about 6.07 blocks, which gives a smash from about 5.4-5.9 blocks. It has a 10-tick cooldown. | MEASURED, WIKI (cooldown) |
| The wiki's notes "Descending with an elytra counts as blocks fallen" and "elytra must be unequipped" are half right for 1.21.11. A dive counts only when it is steep (see above), and the glide only has to *stop*; the elytra can stay on. | MEASURED |

### Wind charge launches

MEASURED on the server, 2 launches each. "Behind" is how far behind our feet
the charge is thrown.

| Launch | Air time (ticks) | Height gained | Distance |
|---|---|---|---|
| Standing, straight down | 21-22 | 6.05 | 0 |
| Sprinting, straight down | 19-21 | not recorded | 4.4-6.1 |
| Standing jump, 0.5 behind | 22-25 | not recorded | 1.5-2.0 |
| Sprint-jump, 1.0 behind | 16-20 | not recorded | 8.2-10.8 |
| Sprint-jump, 0.5 behind (used for the leap) | 24 | 7.9 | 12.0 |
| Sprint-jump, straight down | 26-29 | 10.2-11.6 | 7.3-11.5 |

### Mineflayer and elytra

Elytra flight **works** in this Mineflayer version. Nothing here needed a
workaround.

- `bot.elytraFly()` sends `start_fall_flying`. It throws on the ground, in
  water, or without an elytra in the chest slot.
- The server answers with shared flag 0x80, and Mineflayer sets
  `entity.elytraFlying`.
- prismarine-physics 1.11.1 runs the vanilla glide equations, which match
  `LivingEntity.updateFallFlyingMovement`.
- Rockets are detected from the firework entity's `attached_to_target`
  metadata, and `bot.fireworkRocketDuration` drives the boost.
- A climb at pitch 0.6 rad held 1.036 blocks/tick up with no server
  correction.

One Mineflayer bug matters here. On 1.21.11 the `entity_velocity` packet is
already in blocks/tick (lpVec3), but Mineflayer still divides it by 8000. Any
velocity the server sends us (knockback, the smash's 0.01) therefore becomes
almost zero on the client. The mace code reads the raw packet.

## How it works

### Reflex (`src/reflex/mace.js`)

- **Fall tracking.** On every `move` event, which fires right after our
  position packet, the reflex adds the y delta exactly as the server does,
  including the glide rules. `fallAfterThisTick()` is the fall the server
  will have once this tick's packet arrives.
- **Strike timing.** `arm(target)` checks every `physicsTick`. If the target
  is inside 2.95 blocks of our eyes and the fall is over 1.52, it predicts the
  next tick from our velocity. If that next tick still keeps us airborne and
  in reach, it waits, because the fall keeps growing. Otherwise this is the
  last chance, and it fires.
- **Firing.** The hit is sent from the `move` event, after this tick's
  position packet. The server then judges reach and fall on the position we
  just sent, and the landing packet comes a tick later. The order of the
  packets is:
  1. stop the glide, if we are gliding;
  2. stop sprinting, because a sprinting hit is never a crit;
  3. for a stun slam, select the axe and attack;
  4. select the mace;
  5. attack.
- **Tracking a moving target.** The server sends other players' positions
  about every second tick and never their velocity, so `TargetTracker` keeps
  the last 40 positions. It uses the speed over the last 6 ticks for the first
  8 ticks of a prediction, and the long-run average after that, because a
  strafing player changes direction but a runner does not. It adds 2 ticks for
  the age of the position we see, and it forgets old positions once the target
  has stood still for 5 ticks.
- **Steering in the air.** Every tick, `airPlan()` works out where we will
  land without input and how far the keys can still move us. The reflex then
  presses the movement keys toward the predicted point until the hit. If the
  target is out of reach even with full steering, it disarms with the reason
  `out of reach`. An elytra strike decides this with 9 ticks left, while there
  is still time to glide again.
- **Hand ownership.** While armed, the reflex holds `bot.handBusy`, so the
  combat reflex yields.
- **Clutch pause.** Survival's water clutch ignores `handBusy` and would
  swap the bucket in during a dive. `survival.js` therefore has a small hook:
  while the function in `survival.pauseClutch` returns true, it starts no new
  clutch. The mace reflex sets it, and returns true during a dive, while a
  strike is armed, and for 3 ticks after a smash. After a miss the clutch works
  as usual. When the server confirms a smash, which clears our fall, the reflex
  also clears survival's own fall count. Without that, the bot placed water
  after a hit that had already made the landing safe.

### Skill (`src/skills/mace.js`)

| Action | What it does |
|---|---|
| `mace_attack {target, method?, rounds?, tries?=4, stun?}` | `method` is `auto`, `drop`, `wind`, `pillar` or `jump`. `auto` uses `drop` if we are already falling, then `wind`, then `pillar` (3 blocks next to the target, then step off), then `jump` (a crit only, never a smash; it charges the sword on the ground first). It holds the best sword in the air, switches to the mace in the hit tick and goes back to the sword afterwards. `stun` is `auto`, `true` or `false`; `auto` does a stun slam only when we carry an axe and the target's shield would block us: up for at least 5 ticks and facing us. On an open target a stun slam does about half the damage of a plain smash, so a false alarm is costly. `wind` runs at the point where the target will be. Within 3.5 blocks it throws the charge straight down. Further away it sprint-jumps and throws the charge half a block behind its feet, which carries it up to 12 blocks. After a miss it lands and tries again, up to `tries` times. |
| `elytra_strike {target, altitude?=20, style?}` | Takes off with a wind charge (or a jump), then climbs with rockets. In the `drop` style (default) it leans the climb so that the climb and the fall end where the target will be, stops the glide and free-falls with air control. In the `dive` style it glides level until close, then steers a dive and stops the glide in the hit tick. If the target gets out of reach it glides again, fires a rocket upward and starts over, up to `tries` times (`set_mace`, default 4). After the last try it glides back to the takeoff spot and spirals down at about 0.4 blocks/tick, which keeps the server's fall at 1. Afterwards it puts the old chestplate back on. |
| `set_mace {...}` | Tunes `method`, `altitude`, `elytraStyle`, `reach`, `minFall`, `pauseClutch`, `restoreChest`, `tries` and `hookCombat`, and returns the settings and stats. |

### In normal fights

The combat reflex uses the mace on its own. In its main swing branch,
`src/reflex/combat.js` calls `smashSlotForHit(bot)` right before
`bot.attack()`. If we carry a mace in the hotbar and the server has already
counted more than 1.5 blocks of fall, the reflex switches to the mace, attacks
and switches back, all in one tick. The hit uses the sword's charge and damage
plus the smash bonus. On the ground, while gliding, or without a mace, nothing
changes. The axe hit on a raised shield is a separate branch and is unchanged.

Combat does not steer toward a smash and does not launch itself. It only uses a
fall that happens anyway, such as a knock-up or a ledge. It also swings as soon
as the target is in reach instead of waiting for the last tick, so it uses less
of the fall: in the benchmark it hit a zombie after about 2.7 blocks of a
6-block drop. `mace_attack` and
`elytra_strike` are the deliberate versions.

The older `set_mace {hookCombat: true}` still exists. It makes
`chooseWeapon` return the mace a tick or more before the hit, which resets the
charge. It is off by default and no longer needed.

## Measured numbers

Measured in the night of 2026-12-17, from 23:17 on, on the code this page
describes. The "before" column was measured earlier the same evening.
Every damage number is the server's.

### Moving targets

The target is a player bot on a flat, open 128×128 platform. It starts 4
blocks away on a random heading and is already moving when the order is given.
It carries no shield and does not react to us. Each cell is 10 rounds. "Before"
is the code at commit b1c5364, which did not lead the target and made one
attempt. "After" makes up to 4 attempts, so the first-attempt hits are listed
too; those are the fair comparison with "before". A target that reaches the
edge of the platform before the hit counts as a miss.

| Attack and target | Before, seed 1 | After, seed 1 (first attempt) | After, seed 2 (first attempt) | Mean damage per hit: before / seed 1 / seed 2 |
|---|---|---|---|---|
| Wind smash, walking | 1 | 10 (9) | 10 (10) | 37.1 / 40.9 / 37.8 |
| Wind smash, sprinting | 0 | 10 (3) | 10 (9) | none / 39.9 / 36.5 |
| Wind smash, random strafing | 10 | 10 (6) | 9 (4) | 37.4 / 42.6 / 39.8 |
| Wind smash, sprint-jumping | 0 | 10 (2) | 7 (6) | none / 39.7 / 37.8 |
| Elytra strike, walking | 1 | 10 (10) | 10 (10) | 80.5 / 78.0 / 80.1 |
| Elytra strike, sprinting | 0 | 10 (10) | 10 (10) | none / 75.0 / 78.0 |
| Elytra strike, random strafing | 7 | 8 (7) | 10 (5) | 80.9 / 79.4 / 81.3 |
| Elytra strike, sprint-jumping | 0 | 10 (10) | 10 (10) | none / 74.5 / 77.2 |
| **Total of 80** | **19** | **78 (57)** | **76 (64)** | |

The bot survived all 240 rounds and took 0 damage. Seed 2 was run only on the
new code, so it has no "before" column. In seed 1 most targets run away from
us, which is the hard case.

The code was tuned on seed 1, so seed 2 is the better estimate. Results also
vary from run to run: while tuning the wind smash against a sprint-jumping
target, two runs of the same 10 rounds each gave 9 of 10 before the final run
gave 10 of 10.

The wind smash hits a strafing target less often on the first attempt than the
old code did (6 and 4 of 10, against 10 of 10). It predicts a path, and a random
strafe has none. With its retries it still took less time per hit in seed 1
(3.5 s against 3.8 s).

### A target that gets away in mid-fall

In `dodge`, the target is teleported about 12 blocks to the side while we fall.
Two runs, 24 rounds in total: with `tries: 1` the bot broke off and landed in
12 of 12, and with `tries: 4` it went up again and hit in 11 of 11. (In the
twelfth round the teleport came too late and the first attempt hit.) It survived
every round. In the daylight run it took 0 damage (see "Night mobs" below).

### The mace in a normal fight

In `fight`, the bot duels with a sword in hand, and the server lifts it 6
blocks above the target. The table shows the largest single hit on the way
down.

| Target | Mace in the hotbar | Falls | Smashes | Mean largest hit | Sword back in hand |
|---|---|---|---|---|---|
| Zombie with AI | no | 6 | 0 | 12.0 | 6 of 6 |
| Zombie with AI | yes | 6 | 6 | 27.95 | 6 of 6 |
| Strafing player | no | 6 | 0 | 11.75 | 6 of 6 |
| Strafing player | yes | 6 | 3 | 17.9 | 6 of 6 |

Against the strafing player only half the falls became a smash, and an earlier
run gave the same (2 of 4). Combat does
not steer in the air, so the likely reason (INFERRED) is that the player moves
out from under us.

The full `node test/combat.js` after the change: zombies, skeletons, creepers
and spiders 0 HP lost, the pack of 4 cost 3 HP with 0 blast hits, the axe stun
kill took 4.79 s on average, 10 of 10 wins against mineflayer-pvp, and 3 of 4
in the mirror duel. None of those fights has a mace in the hotbar, so they show
that ordinary combat did not change.

### A water bucket in the hotbar

`bucket`, 3 rounds each, the same damage in two runs:

| Case | Damage dealt | Water placed | Survived |
|---|---|---|---|
| 30-block drop | 75.77 | never | 3 of 3 |
| Wind smash | 37.1 | never | 3 of 3 |
| Elytra strike | 81.0 to 83.8 | never | 3 of 3 |
| 30-block drop, target removed in mid-fall | none | every time, after the break-off | 3 of 3 |
| 30-block drop with `pauseClutch: false` | 65.27 | every time | 3 of 3 |

Without the pause the smash still lands, but the bucket takes the sword's place
in the hand and the hit loses 10.5 HP. The normal water clutch still works with
the new hook: `ONLY=clutch node test/mobility.js` saved 5 of 5
falls from each of 20, 60, 90 and 115 blocks and got the bucket back every time.

### Still targets

These are the scenarios from the first version, run again on the new code
(`ROUNDS=6`).

| Scenario | Rounds | Result | Damage dealt | Landing |
|---|---|---|---|---|
| `height`: dropped next to an unarmored 1024-HP zombie, mace held | 21 | 21 hits | within 0.03 HP of the formula (table below) | 21 of 21 survived, 0 damage taken |
| `wind`: wind charge from the ground, sword switched to the mace in the hit tick | 6 | 6 hits | 37.08 mean (fall 5.36) | 6 of 6, 0 taken |
| `pillar`: 3 dirt blocks, then step off | 3 | 3 hits | 28.17 (fall 2.69) | 3 of 3, 0 taken in daylight |
| `jump`: plain jump crit, no smash | 3 | 3 hits | 12.0 | 3 of 3, 0 taken |
| `stun`, plain smash on a raised shield | 6 | 0 hits, all blocked | 0 (38.1 blocked) | 6 of 6, 3 taken each |
| `stun`, stun slam on a raised shield | 6 | 6 hits, shield disabled each time | 19.0 | 6 of 6, 0 taken |
| `stun`, `auto` on a raised shield | 3 | chose the stun slam 3 times, 3 hits | 19.0 | 3 of 3, 0 taken |
| `stun`, `auto` with no shield | 3 | chose the plain smash 3 times, 3 hits | 38.1 | 3 of 3, 0 taken |
| `elytra_player`: rockets to +20, glide stopped, free fall onto a player | 6 | 6 hits | 81.38 mean | 6 of 6, 0 taken |
| `elytra_zombie`: the same onto a zombie | 6 | 6 hits | 80.8 | 6 of 6, 0 taken |
| `miss`: the target is removed in mid-flight | 9 | 3 elytra with a wind charge takeoff, 3 elytra with a jump takeoff, 3 wind smash | none | 9 of 9, 0 taken |
| `zombie`: zombie with AI, 20 HP, 2 armor | 6 | 6 kills, one smash each | lethal | 6 of 6, 0 taken |

Smash damage against fall height (no armor, mace held at full charge, so it
is a crit: `(6 + bonus) x 1.5`). Each row is 3 identical rounds.

| Drop (blocks) | Server fall at the hit | Dealt | Formula |
|---|---|---|---|
| 2.5 | 2.11 | 21.66 | 21.66 |
| 3 | 2.69 | 25.17 | 25.14 |
| 5 | 4.84 | 32.53 | 32.52 |
| 8 | 7.56 | 40.68 | 40.68 |
| 12 | 10.81 | 46.21 | 46.22 |
| 20 | 18.77 | 58.16 | 58.15 |
| 30 | 28.51 | 72.77 | 72.77 |

Is the bonus scaled by the attack charge? No (`charge`, 4 rounds with the
mace drawn just before the hit). The charge column is the bot's own estimate,
so the two predictions are approximate, but only one of them fits.

| Fall | Charge (estimate) | Dealt | If not scaled | If scaled |
|---|---|---|---|---|
| 2.69 | 0.285 | 12.22 | 12.35 | 4.44 |
| 4.84 | 0.375 | 17.37 | 17.55 | 6.78 |
| 6.59 | 0.435 | 21.06 | 21.29 | 8.85 |
| 8.58 | 0.495 | 24.69 | 24.96 | 11.32 |

- **Attribute swap** (`swap`, fall 5.69): 35.07 twice with the mace held,
  and 38.07 twice with a netherite sword switched to the mace in the hit tick.
- **Enchantments** (`ench`, fall 7.56, 2 rounds each): against a zombie in
  diamond armor, a plain smash dealt 21.43 and Breach IV dealt 40.68. Density V
  on an unarmored zombie dealt 69.03. The formula says 69.03.

## Known gaps

- **Real opponents.** The moving targets follow a fixed pattern on open, flat
  ground. They never look up, block, or hit us in the air. Hit rates against a
  human, or between walls and trees, are UNKNOWN.
- **Runaway targets.** A sprint-jumping player is slightly faster than we can
  chase, so the wind smash relies on the long leap and often needs several
  wind charges. It missed 3 of 10 in seed 2.
- **Elytra dive style.** The `dive` style was the first design, and it was
  unreliable: 2 of 4 and 0 of 4 hits, with deaths from late pull-ups. The
  steering lags at dive speed. The default `drop` style (stop the glide above
  the target and free-fall) hit 12 of 12. So the "elytra strike" is a rocket
  climb plus a free-fall smash, not a steered dive. Both styles are in the
  code, but the retry after a missed dive has not been tested.
- **Wind Burst** is not used or measured (no re-launch after a hit).
- **Stun slam after a wind launch.** In earlier tests with wind charges,
  many rounds against a raised shield went unblocked (all 5 in the last such
  run, 7 of 12 in the one before), and the single `auto` round chose the plain
  smash. The likely reason (INFERRED) is that the bot flies
  over the dummy's head and arrives on the side its shield does not face. The
  benchmark therefore uses a straight drop in front of the dummy. How often a
  real player's shield faces a wind-charge smash is UNKNOWN.
- **Old combat hook.** The `hook` scenario only checks that `hookCombat`
  installs and removes the chooser. It has not been tested in a fight; the
  wiring in `combat.js` has.
- **Shared server.** The benchmark sets the time to day once at the start,
  for the whole server. Its arena floor is sea lanterns, because husks that
  spawned at night killed the bot in one earlier run.
- **Night mobs.** A full benchmark run lasts longer than a Minecraft day.
  While it was night, the bot took 2 to 10 HP per round in some `dodge`,
  `bucket` and `pillar` rounds. The same 27 rounds by day cost 0 HP. Phantoms
  are the likely cause (INFERRED, not seen in the act): the damage came in steps
  of 2 HP, which is a phantom's hit on Normal, and they come for players that
  have not slept for 72,000 ticks (WIKI,
  [minecraft.wiki/w/Phantom](https://minecraft.wiki/w/Phantom)). The bot was at
  119,448. For clean numbers run `ONLY=dodge,bucket,pillar` on its own.
- **Charge estimate.** The bot's own charge counter (`src/cooldown.js`) can
  disagree with the server after inventory updates, so the `charge` field in
  results is only a hint. The damage checks use server numbers.
- **Reach.** The reflex uses 2.95 from the eyes, inside vanilla's 3.0. A
  server with a stricter anticheat may judge the dive differently.
