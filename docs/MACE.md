# Mace combat and elytra macing

This page covers the mace code: the per-tick strike timing in
`src/reflex/mace.js`, the maneuvers and actions in `src/skills/mace.js`, and
the benchmark in `test/mace.js`. Everything below is for Java Edition 1.21.11
(the local test server) with Mineflayer 4.39.1 and prismarine-physics 1.11.1.

Run the benchmark with `node test/mace.js`. `ONLY=height,stun` runs only the
scenarios whose names start with those words, and `ROUNDS=3` sets the repeats
(default 6). The bot is `MaceBot` on control port 3111, and the arena is at
x=5000 z=5000, y=200. Damage comes from the server: the target's `Health`, or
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
| A wind charge thrown straight down from the ground lifts us about 6.07 blocks, which gives a smash from about 5.4–5.9 blocks. It has a 10-tick cooldown. | MEASURED, WIKI (cooldown) |
| The wiki's notes "Descending with an elytra counts as blocks fallen" and "elytra must be unequipped" are half right for 1.21.11. A dive counts only when it is steep (see above), and the glide only has to *stop*; the elytra can stay on. | MEASURED |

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
- **Hand ownership.** While armed, the reflex holds `bot.handBusy`, so the
  combat reflex yields.
- **Clutch pause.** Survival's water clutch ignores `handBusy` and would
  swap the bucket in during a dive. `pauseClutchWhileDiving()` wraps
  `survival.clutch` on this bot only, and skips it while a dive is under way.
  After the hit or a miss, the clutch works as usual. This wraps the method at
  runtime and does not edit `survival.js`.

### Skill (`src/skills/mace.js`)

| Action | What it does |
|---|---|
| `mace_attack {target, method?, rounds?, stun?}` | `method` is `auto`, `drop`, `wind`, `pillar` or `jump`. `auto` uses `drop` if we are already falling, then `wind` (wind charge at our feet), then `pillar` (3 blocks next to the target, then step off), then `jump` (a crit only, never a smash; it charges the sword on the ground first). It holds the best sword in the air, switches to the mace in the hit tick and goes back to the sword afterwards. `stun` is `auto`, `true` or `false`; `auto` does a stun slam only when we carry an axe and the target's shield would block us: up for at least 5 ticks and facing us. On an open target a stun slam does about half the damage of a plain smash, so a false alarm is costly. |
| `elytra_strike {target, altitude?=20, style?}` | Takes off with a wind charge (or a jump), then climbs with rockets. In the `drop` style (default) it climbs near-vertically, stops the glide above the target and free-falls with air control onto it. In the `dive` style it glides level until close, then steers a dive and stops the glide in the hit tick. On a miss it glides again, pulls up and spirals down at about 0.4 blocks/tick, which keeps the server's fall at 1. It decides by the height left, not by the fall so far. Afterwards it puts the old chestplate back on. |
| `set_mace {...}` | Tunes `method`, `altitude`, `elytraStyle`, `reach`, `minFall`, `pauseClutch`, `restoreChest` and `hookCombat`, and returns the settings and stats. |

### Hooking into the combat reflex

The combat reflex is not wired up by default. There are two ways to do it.

1. **Simple (available now):** `set_mace {hookCombat: true}` replaces
   `bot.reflex.combat.chooseWeapon` with
   `maceWeaponChooser(bot, originalChooser)`. That returns the mace whenever
   the fall the server will see is past the threshold and a smash beats a
   full-charge sword crit. Otherwise it returns the original choice.
   `hookCombat: false` restores the original. The drawback is that combat
   equips the mace a tick or more before the hit. That resets the charge and
   loses the crit, though not the bonus.
2. **Better (needs a small edit in `combat.js` by its owner):** call
   `smashSlotForHit(bot)` right before `bot.attack(t)` in the swing code. If
   it returns a slot, call `bot.setQuickBarSlot(slot)` first and switch back a
   tick later. This is the attribute swap: the hit uses the sword's charge and
   damage plus the smash bonus. It is worth +3 HP over holding the mace,
   measured with a netherite sword.

## Measured numbers

All numbers come from one full run of `ROUNDS=6 node test/mace.js` on
2026-12-17, 22:17 to 22:31. Every damage number is the server's. The server
log has no MaceBot death during the run.

| Scenario | Rounds | Result | Damage dealt | Landing |
|---|---|---|---|---|
| `height`: dropped next to an unarmored 1024-HP zombie, mace held | 21 | 21 hits | within 0.03 HP of the formula (table below) | 21 of 21 survived, 0 damage taken |
| `wind`: wind charge from the ground, sword switched to the mace in the hit tick | 6 | 6 hits | 37.23 mean (fall 5.4) | 6 of 6, 0 taken |
| `pillar`: 3 dirt blocks, then step off | 3 | 3 hits | 28.17 (fall 2.69) | 3 of 3, 0 taken |
| `jump`: plain jump crit, no smash | 3 | 3 hits | 12.0 | 3 of 3, 0 taken |
| `stun`, plain smash on a raised shield | 6 | 0 hits, all blocked | 0 (38.1 blocked) | 6 of 6, 3 taken each |
| `stun`, stun slam on a raised shield | 6 | 6 hits, shield disabled each time | 19.0 | 6 of 6, 0 taken |
| `stun`, `auto` on a raised shield | 3 | chose the stun slam 3 times, 3 hits | 19.0 | 3 of 3, 0 taken |
| `stun`, `auto` with no shield | 3 | chose the plain smash 3 times, 3 hits | 38.1 | 3 of 3, 0 taken |
| `elytra_player`: rockets to +20, glide stopped, free fall onto a player | 6 | 6 hits | 82.02 mean (fall 31.6 to 34.0) | 6 of 6, 0 taken |
| `elytra_zombie`: the same onto a zombie | 6 | 6 hits | 80.45 | 6 of 6, 0 taken |
| `miss`: the target is removed in mid-flight | 9 | 3 elytra with a wind charge takeoff, 3 elytra with a jump takeoff, 3 wind smash | none | 9 of 9, 0 taken |
| `zombie`: zombie with AI, 20 HP, 2 armor | 6 | 6 kills, one smash each, 2.9 to 3.1 s | lethal | 6 of 6; one round took 6 HP |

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
| 2.69 | 0.285 | 12.29 | 12.35 | 4.44 |
| 4.84 | 0.375 | 17.46 | 17.55 | 6.78 |
| 6.59 | 0.045 | 21.17 | 20.39 | 5.08 |
| 8.58 | 0.495 | 24.69 | 24.96 | 11.32 |

- **Attribute swap** (`swap`, fall 5.69): 35.07 twice with the mace held,
  and 38.07 twice with a netherite sword switched to the mace in the hit tick.
- **Enchantments** (`ench`, fall 7.56, 2 rounds each): against a zombie in
  diamond armor, a plain smash dealt 21.43 and Breach IV dealt 40.68. Density V
  on an unarmored zombie dealt 69.03. The formula says 69.03.

The targets stood still except in `zombie`, so these hit rates do not predict
the hit rate against a moving player.

## Known gaps

- **Survival owner hook.** The clutch pause wraps `survival.clutch` at
  runtime. A real `bot.reflex.survival.pauseClutch` flag in `survival.js`
  would be cleaner.
- **Moving targets.** All the tests used still targets: a NoAI zombie, or
  the player dummy standing or holding a shield. The `zombie` scenario has AI
  on, but it walks into us. Wind-charge and elytra drops steer only with air
  control, so a sprinting player can leave the landing
  zone. Leading the target is not done.
- **Elytra dive style.** The `dive` style was the first design, and it was
  unreliable: 2 of 4 and 0 of 4 hits, with deaths from late pull-ups. The
  steering lags at dive speed. The default `drop` style (stop the glide above
  the target and free-fall) hit 12 of 12. So the "elytra strike" is a rocket
  climb plus a free-fall smash, not a steered dive. Both styles are in the
  code.
- **Wind Burst** is not used or measured (no re-launch after a hit).
- **Stun slam after a wind launch.** In earlier tests with wind charges,
  many rounds against a raised shield went unblocked (all 5 in the last such
  run, 7 of 12 in the one before), and the single `auto` round chose the plain
  smash. The likely reason (INFERRED) is that the bot flies
  over the dummy's head and arrives on the side its shield does not face. The
  benchmark therefore uses a straight drop in front of the dummy. How often a
  real player's shield faces a wind-charge smash is UNKNOWN.
- **Combat hook.** The `hook` scenario only checks that `hookCombat` installs
  and removes the chooser. Neither hook has been tested in a real fight.
- **Shared server.** The benchmark sets the time to day once at the start,
  for the whole server. Its arena floor is sea lanterns, because husks that
  spawned at night killed the bot in one earlier run.
- **Clutch pause with a water bucket** has not been tested.
- **Charge estimate.** The bot's own charge counter (`src/cooldown.js`) can
  disagree with the server after inventory updates, so the `charge` field in
  results is only a hint. The damage checks use server numbers.
- **Reach.** The reflex uses 2.95 from the eyes, inside vanilla's 3.0. A
  server with a stricter anticheat may judge the dive differently.
