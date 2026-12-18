# Combat

The bot fights in `src/reflex/combat.js`. That code runs on every `physicsTick`
(every 50 ms, one game tick), so it reacts in one tick. Claude only chooses who
to fight. The reflex chooses every step, block and swing.

- `src/cooldown.js` tracks the attack cooldown. Mineflayer does not track it.
- `src/skills/combat.js` registers the actions `duel`, `fight_group` and
  `set_combat`. The older `fight` and `defend` actions in `src/actions.js` still work.
- `test/combat.js` is the benchmark. Every number in it comes from the server
  over RCON: scoreboards (`damage_taken`, `damage_dealt`,
  `damage_blocked_by_shield`, `deathCount`, `killed:creeper`), entity counts and
  health. The bot's own logs are never used as evidence.

## Actions

| Action | Arguments | What it does |
|---|---|---|
| `duel` | `{target}` | Fights one player or entity to the end. Paths to it when it is more than 8 blocks away. |
| `fight_group` | `{radius?=16}` | Clears every hostile mob in the radius in priority order, then reports `area clear`. |
| `set_combat` | `{autoDefend?, useShield?, crits?, gapple?, combo?, fastStun?, defendRadius?, rangedRadius?, creeperRadius?, seed?}` | Tunes the reflex and returns the current settings. `combo` and `fastStun` are on by default. Turn them off to get the old behaviour. `seed` reseeds the strafe RNG so a test round can be replayed. |
| `fight` | `{target}` | Older action. It engages one target and keeps it. |
| `defend` | `{on}` | Older action. It turns auto-defend on or off. |

Auto-defend (on by default) engages a melee hostile within 6 blocks, a creeper
within 8 blocks, or a ranged mob within 14 blocks that has line of sight to us.

## Techniques

Each row gives the mechanic, how the reflex uses it, and where the number comes
from. "Measured" means it was measured on the local 1.21.11 server in this
work. "Vanilla" means the value comes from vanilla game behaviour, as described
in the task brief and on minecraft.wiki. Those wiki pages were not re-read in
this session.

### Timing

| Technique | Mechanic | Implementation | Source |
|---|---|---|---|
| Swing only at full charge | Cooldown T = 20 / attack speed ticks. Charge = (t + 0.5) / T. Damage multiplier = 0.2 + 0.8 * charge^2. | `Cooldown.ready()`. The reflex swings only at charge 1. | Vanilla (minecraft.wiki/w/Attack_speed) |
| Respect hurt immunity | A hit target ignores most damage for 10 ticks. | The reflex waits until 10 ticks after the target's last `entityHurt`. | Vanilla |
| Crits the server accepts | A crit needs fallDistance > 0, not on the ground, not sprinting and not in water. The server reads these from the movement packets already sent. `physicsTick` runs before this tick's packet goes out. | `trackSent()` records the last two sent positions. The reflex counts us as "falling" only after a sent packet moved down. The old code used the unsent velocity. | Measured. Server crit particles (`entityCriticalEffect`) confirmed only 2 of 12 claimed crits while the reflex still used the old velocity check (the same check as the original code). In the final run, 14 of the 15 crits the new code counted in the pack fight were real. |
| Jump before the charge is full | A jump lasts about 12 ticks. The fall starts around tick 6. | The reflex jumps when 1 to 5 ticks of cooldown remain. When it is charged and rising, it waits up to 6 ticks for the fall. | Measured by tuning |
| Sprint-hit and W-tap | A full-charge hit while sprinting adds +1 knockback, then the server ends the sprint. Mineflayer sends a sprint packet only when the control state changes. | After a sprint hit, sprint drops for one tick, then comes back on as a real off-on toggle. | Vanilla, plus the mineflayer source (`physics.js`, `setControlState`) |

### Spacing (melee mobs)

| Technique | Mechanic | Implementation | Source |
|---|---|---|---|
| Stay out of their reach | Mob attack (1.20.5+): the mob's box grows sideways by 0.828 and must touch our box. The test is per axis, so on a diagonal a zombie reaches up to about 2.0 blocks centre to centre. | Recharging: the reflex keeps the centre distance at least mob half-width + 1.13 + 1.2 (about 2.6 for a zombie). Charged: it steps in to our reach, 3.0 + target half-width - 0.35 (about 2.95). | Measured. Zombie hits landed at 1.41 to 2.14 blocks. Vanilla `Mob.getAttackBoundingBox`. |
| Back off while recharging | A zombie walks at about 2.3 m/s. A player walks backwards at 4.3 m/s. | The reflex backs away and strafes until it is nearly charged. | Vanilla movement speeds, inferred |
| Avoid the other mobs | Mobs that are not the target still hit. | `avoidOthers()` adds a push away from every other melee mob near its reach. It turns the move into a world-space vector and maps it back to the nearest of the 8 key combinations. | Measured. The pack fight went from 13 HP lost to 0. |
| Walls and ledges | Backing up blind walks off cliffs. | `blocked()` checks for a wall at feet or head height, or a drop of more than 3 blocks, 0.7 and 1.3 blocks ahead. A blocked move turns into a strafe. | Implementation choice |

### Shield

| Technique | Mechanic | Implementation | Source |
|---|---|---|---|
| Raise early | A raised shield blocks only after 5 ticks, and only from the front. | `raiseShield()` with `activateItem(true)`. `shieldReady()` means raised for at least 5 ticks. | Vanilla |
| Play by client rules | A vanilla client moves at 20% speed with the item raised, cannot sprint, and cannot swing. The server does not check this. Prismarine-physics does not slow us down. | While blocking, the reflex sends movement only 1 tick in 5 and no sprint. It lowers the shield on the same tick it swings. | Inferred. This keeps the bot legit. |
| Block arrows | A skeleton draws for 20 ticks, fires, then waits about 40 ticks. The arrow flies about 1.5 blocks per tick. | The reflex raises the shield after 8 ticks of draw. A mob first seen mid-draw counts as 8 ticks in. After release, the shield stays up for distance / 1.5 + 2 ticks. The reflex never swings while a draw is under way. | Measured with a probe: `living_entity_flags` bit 0 is on for 20 ticks, then off for about 40. A held shield blocked 7.0 HP of arrows, and the bot took 0 damage. |
| Shield counter (PvP) | An enemy sword recharges about 12 ticks after its swing. Its shield is down from just before its swing until about 8 ticks after. | Our shield goes up 4 ticks after the enemy swings and stays up, also when our own sword is ready. The bot keeps the last five gaps between the enemy's swings, waits up to 5 ticks past the middle one for the next swing, and hits back when that swing has landed on the shield. On first contact it gives the enemy 10 ticks to swing first. | Measured, see below |
| Never hit a working shield | A blocked hit does nothing and starts no immunity. | `targetBlocking()` reads the target's off-hand-use flag. It counts the shield as blocking after it has been up for 4 ticks or more and we are in front of it. | Measured. In every duel with the new code, the opponent blocked 0 HP. With the old code, it blocked 12 to 54 HP per round. |
| Axe the shield | An axe hit on a raised shield disables it for 5 s. 1.21.11 sends no "shield disabled" status 30. It puts the item on cooldown instead. | If an axe is in the hotbar: switch to it, hit, and switch back in the same tick (see Stun). The reflex detects the disable from the enemy shield dropping within 4 ticks of the axe hit. It detects its own disabled shield from the `set_cooldown` packet. | Measured. `axe_vs_shield` killed a bot holding its shield up permanently: 1 blocked hit, then sword hits. |
| Break shield stalemates | Two bots that each wait for the other's shield would wait forever. | After 20 to 40 ticks of waiting, the reflex lowers its own shield for 15 ticks as bait. | Measured. Mirror rounds now end in about 10 s instead of 60 s timeouts. |

### Stun (axe, then sword)

The questions below were answered with a tick-precise probe on the local
1.21.11 server: `stunprobe.mjs`, kept in the session scratchpad and not in
this repo. Attacker and target had no armor, and the target held its shield
up the whole time. Wiki pages were read on 2026-12-17.

| Question | Answer | Status |
|---|---|---|
| Does swapping items reset attack charge? | Yes. After the axe hit, a sword hit dealt 1.21 HP at the same tick, 1.58 at +2, 2.5 at +6, 3.97 at +9 and 5.26 at +11. It reached full damage (6.0) at +12 ticks. If the swap back to the sword came one tick later, full damage moved to +13. The axe attack itself resets the timer, so charge does not carry over. | Verified: probe, and minecraft.wiki/w/Attack_speed ("switching the main-hand item") |
| Does the blocked axe hit start the 10-tick hurt immunity? | It gives the target no protection. Sword hits 0 to 9 ticks after the blocked axe hit all did their full charge-scaled damage. Whether the server still starts an immunity timer with 0 damage could not be told apart. Mojang bug reports and feedback posts say a disabled shield gives an invulnerability tick that stops knockback. That part is not measured. | Damage part verified (probe). Knockback part is a guess from bug-tracker and feedback posts. |
| Is the mace smash bonus scaled by charge? | A mace swapped in 3 to 5 ticks before the hit (about 10 to 15% charge) still did 9.7 HP after a fall of about 2.3 blocks. Base damage at that charge is about 1.2, so roughly 8.5 HP of fall bonus was not scaled. The full-charge comparison trials did 0 damage, most likely a missed hit, so that half is unmeasured. The wiki says the smash triggers "regardless of" cooldown. | Partly verified. Mace is now handled in src/reflex/mace.js by another agent. |

Fastest legal follow-up, built from these findings: swing the axe as soon as
the target's shield works, whatever our own charge is. In one tick, in packet
order inside `setImmediate`: select the axe, attack, select the follow-up weapon.
Then swing again when the charge is full, 12 ticks later. The jump for a crit
is timed so we are falling at that tick. The follow-up weapon comes from
`chooseWeapon({ stunFollowUp: true })`.

### Combo locking (PvP)

| Rule (1.21.11) | Status |
|---|---|
| A sprinting attack at 84.8% charge or more adds sprint knockback and cancels the attacker's sprint. | Verified (minecraft.wiki/w/Knockback_(mechanic)). |
| Knockback during the 0.5 s hurt immunity is ignored. | Verified (same page). The sword's 12-tick cooldown is longer, so it never matters for sword chains. |
| A W-tap works because the server needs a new "start sprinting" packet after a sprint hit, and mineflayer sends one only when the control changes. | Verified from the mineflayer source (`setControlState`). That the server cancels sprint on the hit is the wiki rule above. The 0.6 slow-down of the attacker is a guess. |
| Sprint knockback goes in the attacker's facing direction. | Guess, from older decompiled code. |

How it works: after one of our hits lands and the target leaves the ground,
the reflex enters chase mode. In chase mode it runs straight at the target with
no strafe, so the knockback pushes it straight back. Sprint stays on, with the
existing one-tick W-tap after each sprint hit, and an S-tap (back key) if we get
closer than 1.6 blocks. It swings at 92% charge (tick 11), which is enough for
sprint knockback and does 88% damage, before the target can land. It does not
raise the shield in chase mode. When the target is on the ground, the reflex
goes back to timed jump crits.

### Weapon choice

`combat.chooseWeapon(ctx)` is the only function that picks the main-hand
weapon. `ctx` is `{ target, kind, falling, stunFollowUp }`. Another reflex can
replace it (`bot.reflex.combat.chooseWeapon = (ctx) => item`), for example to
return a mace when falling. `ensureWeapon()` and the stun follow-up both use it.

### Special mobs

| Mob | Mechanic | Implementation | Source |
|---|---|---|---|
| Creeper | The fuse starts when we are within 3 blocks, centre to centre. Once it starts, it keeps counting until we are more than 7 blocks away. 30 ticks to explode. Blast power 3, so no damage at 6 blocks or more. | The reflex hits only from the 3.05 to 3.3 block band, which is inside our reach and outside the fuse trigger, then backs off to 4.6 while it recharges. If any creeper within 7.5 blocks is fusing (metadata `swell_dir` = 1 or `is_ignited`), it sprint-jumps away. This check is the first thing in each tick, so it beats the target, the combo chase, the shield, archer facing and eating. The run direction is scored over 16 headings: open ground, most distance gained from the creeper, and no other mob within 3.5 blocks of the spot 3 blocks ahead. | Vanilla `SwellGoal`, explosion formula. Measured: 0 blast hits (see results). |
| Skeleton, stray, bogged | Bow cycle as above. | The reflex closes in with sprint and a short zig-zag strafe (4 to 10 ticks a side), sprint-jumping when more than 7 blocks away. It shields as above, then fights like a melee mob. | Measured |
| Spider | Wider (1.4), so it reaches further. | The same spacing formula with its own width. | Measured |
| Group | Creeper > whatever can hit us now > lowest health. | `threat()` tiers: 3 = creeper within 8, 2 = melee mob near its reach or ranged mob with line of sight, 1 = the rest by health. Picked targets are checked again every 5 ticks. The reflex switches only to a higher tier or to a target more than 1.5 blocks closer, so it does not flip between targets. A fusing creeper always wins. | Task brief. Measured: before hysteresis, the target changed every few ticks. |
| Archers that are not the target | A shield blocks only from the front, and the reflex faces its target. | `trackArchers()` follows every bow user's draw. If one is about to shoot and we cannot swing this tick, the reflex turns the shield to it and keeps the same world-space movement (`remap()`). It does not do this when a creeper is closer than 4.5 blocks. | Measured. Every pack hit after the first fixes was an arrow from the skeleton while we fought something else. |

Sweeping is not used on purpose. Without Sweeping Edge, a sweep does 1 damage
to each nearby mob. A crit on the priority target does far more.

### Healing and totems

| Technique | Implementation |
|---|---|
| Golden apple | At 10 HP or less, with the enemy more than 3.5 blocks away (or at 6 HP or less with it anywhere), the reflex sets `bot.handBusy`, eats, backs away while eating, then equips the sword again. |
| Totem | `survival.js` keeps the totem in the off hand. Combat never puts a shield there while a totem is in the inventory. The reflex logs our own totem pops (status 35) and the target's. |
| Hand ownership | While survival owns the hand (water clutch, eating), combat releases the movement keys and leaves the look direction and the hand alone. The one exception is a fusing creeper: on the ground, the bot runs from it even while eating, at the eating pace. In the air (a water clutch) it leaves the camera alone. |

## Measured results

The before and after numbers come from full runs of `node test/combat.js`
against the local server (127.0.0.1:25570, vanilla 1.21.11, difficulty normal).
In every mob fight the bot has an iron sword and a shield and no armor. Mobs
wear a stone button on the head so they do not burn in daylight. Skeletons get
a bow in their NBT, because summoned mobs skip spawn equipment.

"Before" is the original `combat.js` and `cooldown.js`, run from an isolated
copy against the fixed harness. That run came before the glass roof was added
over the arena. The roof stops spiders from climbing out, and pack results
changed after it went in. "After" is the last unedited full run
(after the creeper-priority fix, on the restarted server).

| Scenario | Before | After |
|---|---|---|
| Zombie x3 | 3/3 killed, 9 HP lost (3.0 per kill) | 3/3 killed, 0 HP lost. A separate 10-zombie run on the final code also lost 0 HP. |
| Skeleton x2 (with bows) | 2/2 killed, 8 HP lost | 2/2 killed, 0 HP lost |
| Creeper x2 | 0 killed, 2 explosions, 20.7 HP lost | 2/2 killed, 0 explosions, 0 HP lost. Separate 10-creeper and 5-creeper runs also had 0 explosions and lost 0 HP. |
| Spider x2 | 2/2 killed, 0 HP lost | 2/2 killed, 0 HP lost |
| Mixed pack (zombie, skeleton, creeper, spider) | 4 killed, 22.9 HP lost, creeper exploded | 4 killed, 8 HP lost, 0 blast hits. Over 19 pack runs on the restarted server: no creeper ever exploded; HP lost 0 to 15 (arrows and zombie hits). |
| Axe against a raised shield | 0 damage dealt, 186 HP blocked, failed | 3/3 killed in 4.75 s on average; shield down 0.99 s after the order |
| Golden apple at 8 HP, zombie near | Not eaten | Eaten, 8 to 20 HP, zombie killed |
| Duel against mineflayer-pvp, 10 rounds (older code, see "Shield timing") | 0/10 won. It blocked 12 to 54 HP of our damage per round. | 10/10 won, 10.1 HP left on average, 8.1 s per round. Longest hit chain 1.7 on average (best 3); the opponent's 1.8. |
| Mirror, CombatBot against CombatBot2, 4 rounds | 2-2, about 13 s, winner had about 2 HP left | 4-0, 7.5 s, every win at 20 HP. Earlier runs: 2-2, 1-3, 1-3, 0-4 and 1-3, so it swings either way. |

Crit check: the server sends crit particles (`entityCriticalEffect`) for a
real crit. While the new reflex still used the original code's velocity check,
only 2 of 12 crits the bot counted were real. The original code itself was
never measured this way. In an earlier full run, 14 of the 15 crits the new code counted in the pack fight were real. The first run of the old
code, before the harness fixes, gave skeletons no bow, so they fought in melee.
It reported 3 HP per zombie, 2 creeper explosions and a death, a death in the
pack, and 0/10 duels.

### Stun and combo, old against new

Same seeds (`set_combat seed`) for both variants. The mineflayer-pvp baseline
has its own randomness, which cannot be seeded.

| Test | Old | New |
|---|---|---|
| Axe against a raised shield, 3 trials: when the shield goes down | 2.27 s after the order | 1.01 s |
| Same: damage in the first 1 s after the shield goes down | 5.22 HP (one crit) | 5.22 HP (one crit). The 12-tick recharge allows only one full hit inside 1 s. |
| Same: time to kill | 6.13 s | 4.80 s |
| Duel against the mineflayer-pvp baseline, 10 rounds: longest hit chain | 1.6 on average, best 2. Opponent: 1.8. | 2.2 on average, best 4. Opponent: 1.7. Still 10/10 won, but 11.1 HP left instead of 11.4. |
| Mirror, CombatBot2 always with combo, 4 rounds | CombatBot (no combo) lost 0-4. Its chain: 1.5 on average. Opponent's chain: 9.25. | 2-2. Every round was won at 20 HP by whoever started a chain of 9 or 10 hits. |

The "old" stun numbers already include the approach fix (no shield crawl
against a target that never swings). Before that fix, the shield went down
after 4.4 s and the kill took 8.5 s.

### Shield timing, 2026-12-18

Two faults let hits through. Each wear point on the sword or shield fires
mineflayer's `heldItemChanged`, and `cooldown.js` took that for an item swap, so
our charge started over after every blocked hit. The shield also went down one
tick before our sword was ready. It needs 5 ticks to work again, and in almost
every hit we took it had been up for less than that.

| Test | Before | After |
|---|---|---|
| Duel against mineflayer-pvp (sword and shield) | 9 of 10 won in one run and 4 of 5 in another, 12 to 34 HP taken per round | 28 of 28 won over three runs, 0 to 6 HP taken per round |
| Same opponent with an axe, which disables the shield | Not tested | 15 of 26 won over three runs, 16 to 36 HP taken per round |
| This version against the version of 2026-12-17 (`OLD_DIR=... ONLY=duel_mirror`) | | 8 of 8 won |
| This version against itself, 4 rounds | | 1-3, so an even fight |

Two ideas against the axe did not help. Never waiting for its swing won 0 of 8.
Hitting early when its next swing was at least 7 ticks away won 16 of 30.

## Known weaknesses

- An axe user is the hardest opponent so far, close to an even fight. Most wins
  end with 1 to 6 HP left.

- Combo locking barely helps against mineflayer-pvp. That bot swings on a timer
  from 3.5 blocks out, whatever knockback it took, so it hits back during
  chases. Our reach is about 3.3 blocks, so spacing alone cannot keep it out.
- Combo mirrors are decided by the first hit, so they swing hard either way.
- The 3 HP "creeper blast" in an earlier pack run was never confirmed as a
  blast: the old harness counted all damage in the poll window where the
  creeper vanished. The pack now counts blast hits from the server's
  `damage_event` (source = the creeper) and still reports the scoreboard
  damage in that window as `windowDamage`.
- The pack fight varies: 0 to 15 HP lost over 19 runs, about 6 on average.
  The causes are arrows while we face or flee something else, and zombie hits
  at 1.8 to 1.9 blocks.
- Twice in 19 pack runs one mob was not killed within 60 s and the bot had no
  target (0 HP lost). Which mob is not known yet; the pack row now logs the
  leftover mob.
- Mirror results lean toward the bot that gets its order second: CombatBot won
  4 of 20 rounds. The cause is not known. One guess, not tested: the side that
  walks into the other's reach first takes the first hit.
- Sweeping is not used on purpose. See the note above.
- Sprint-hit knockback and W-tap are built in, but `sprintHits` was 0 in nearly
  every run, because the bot almost always crits instead. They are not measured.
- During a water clutch in the air, the bot does not run from a fusing creeper.
- The axe switch was tested only against a bot that keeps its shield up all the
  time. Our own shield being disabled is detected from the `set_cooldown`
  packet, but no opponent in the tests uses an axe, so that path is untested.
- With a totem in the inventory, `survival.js` keeps it in the off hand, so
  the shield is never used. A switch between shield and totem by health would
  need a change in `survival.js`.
- Auto-defend now starts fights with ranged mobs up to 14 blocks away and with
  creepers up to 8 blocks away (it used to be 4.5 blocks). That can interrupt
  other tasks. `set_combat` can shrink these radii or turn auto-defend off.
- Not covered: water fights, mace smash, wind charges, bows and crossbows used
  by the bot, opponent reach above 3, and lag above a few milliseconds. All tests
  ran on a local server. Real latency moves every timing window by the ping.
- Spiders are neutral in daylight. In the tests the bot attacks them, but it
  never had to defend against a spider that attacked first.
