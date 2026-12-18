# Building

The bot can build ready-made designs and any plan Claude writes down, in
survival mode. It places blocks the way a player does: it looks at a visible
face of a neighbour block within 4.4 blocks and clicks it, at most five times a
second. It never uses creative mode or server commands.

Code: `src/skills/build.js` (the actions) and `src/lib/build/` (the engine).
Tests: `node test/build.js`.

## Actions

| Action | Args | What it does |
|---|---|---|
| `build` | `design`: `house`, `tower` or `wall`; `at?` `{x, z}`, `facing?`, `width?`, `depth?`, `height?`, `material?`, `window?`, `roof?` | Builds a ready-made design near the spot |
| `build_plan` | `layers` + `key`, or `blocks`; `at?`, `facing?`, `sunk?` | Builds your own design |
| `build_materials` | the same as the two above | Says what is needed and what is missing. Changes nothing |
| `walk` | `x`, `y`, `z` | Walks up to about 30 blocks, through doors and up ladders, without breaking anything |

`build` and `build_plan` also take `partial: true` (build with what is carried)
and `origin: {x, y, z}` (the exact corner from an earlier result). Without
`partial` they stop at once when blocks are missing, and the error lists them.

The task ends with:

```json
{"placed": 144, "wrong": 0, "missing": 0, "seconds": 103, "origin": {"x": -2397, "y": 63, "z": 1493}}
```

Calling the same build again goes on with the same building. Blocks that are
already right are left alone, wrong ones are replaced. So a build that was
stopped, or damaged by a creeper, is finished by repeating the order. The bot
remembers where it built only until it is restarted; after that, pass `origin`.

### Designs

- `house`: plank floor, log corners, windows, a door in the middle of the front,
  a roof of stairs (or of planks with `roof: "stepped"`) and torches inside. A
  bed, chest, furnace and crafting table are added when the bot carries them.
- `tower`: stone, with a door, a ladder to the top, a platform and battlements.
- `wall`: a straight wall with a higher post at each end.

There is no bridge design. The `bridge` action in `src/skills/mobility.js`
already does that job.

### Writing a plan

Layers go from the bottom up. In a layer, rows run north to south and
characters run west to east. `.` is empty space and is cleared. A blank is left
as it is. The key turns the other characters into blocks.

```json
{
  "layers": [
    ["#####", "#####", "#####", "#####"],
    ["P...P", ".....", ".....", "P...P"],
    ["PE..P", ".....", ".....", "P...P"],
    ["nnnnn", "=====", "=====", "sssss"]
  ],
  "key": {
    "#": "any_stone",
    "P": "log[axis=y]",
    "E": "wall_torch[facing=east]",
    "n": "stairs[facing=south,half=bottom]",
    "s": "stairs[facing=north,half=bottom]",
    "=": "planks"
  },
  "at": {"x": 100, "z": 200}
}
```

- Stairs face their high side. A wall torch or a ladder faces away from the
  block that holds it.
- A door or a bed is one entry: its lower half or its foot. The other half is
  added.
- A family name takes any member the bot carries: `planks`, `log`, `stairs`,
  `slab`, `fence`, `fence_gate`, `door`, `trapdoor`, `any_stone`,
  `stone_stairs`, `glass`, `glass_pane`, `wool`, `carpet`, `bed`.
- States that can be set: `facing`, `half`, `axis`, `type`, `part`, `face` and
  `hanging`. The game decides the rest, such as how fences connect.
- Mistakes are all reported in one error, for example
  `key "#": unknown block "oak_stair"; did you mean oak_stairs...`.

## How it works

1. **Site** (`site.js`). It tries every position within 6 blocks of `at` (14
   blocks around the bot without `at`) and takes the one with the least digging
   and filling. Water, buildings and steep ground are refused. Places where the
   ground in front of the door can be walked are preferred. When there is no
   level spot, or the door would open onto a drop, it looks up to 40 blocks away.
   Giving `radius` turns that wider search off.
2. **Compare** (`engine.js`). The engine compares the plan with the world, does
   one small thing about the difference, and compares again. It keeps no
   progress counter. That is why a fight, a fall or a stop does no harm.
3. **Order.** Dig what is in the way, including ground and trees one block
   around the building. Fill holes under the floor. Then build layer by layer.
   Torches and furniture come after the walls, doors come last.
4. **Standing place.** It finds all cells it can walk to and come back from,
   and picks the one where the most blocks can be placed. A block that would
   close its only way out has to wait.
5. **Click** (`place.js`). For each block it looks for a face that is in view
   and gives the wanted direction. The server reads the direction from where
   the player looks, so the bot looks first and clicks one tick later.
6. **High places.** It jumps and puts a cheap block under its feet. A block
   with no neighbour yet gets a temporary one beside it. All scaffold blocks
   are remembered and dug away again. If it runs out, it digs some dirt a few
   blocks away from the site.
7. **Steep ground.** On a ledge or in a hole it climbs to the site first. When
   the walls cut it off from the far side, it climbs round. Climbing uses only
   blocks that the plan does not need, and never breaks the building.
8. **Reflexes.** Before every block it waits while the combat or safety reflex
   is busy, and it stops when the task is aborted. It does not click towards
   the eyes of an enderman.

Walking on the site uses its own small path search (`walk.js`), because
mineflayer-pathfinder treats a closed door as a wall and would dig around it.

## Measured results

Measured on 2026-12-18 on a local 1.21.11 server, on natural ground, daytime.
Every cell was checked on the server over RCON, as were leftover scaffold
blocks, the walk in through the door and out again, and deaths. The seconds are
the `seconds` field of the result: site preparation and building. Each scenario
ran on three different spots.

| Scenario | Blocks | Run 0 | Run 1 | Run 2 |
|---|---|---|---|---|
| orient: stairs, logs, slabs, torches, ladders, chests, furnaces, gates, trapdoors, bed, door in all directions | 66 cells | 65 s | 121 s | 156 s (3) |
| house 7x5 on flat ground | 207 cells | 100 s | 89 s | 102 s |
| house 7x7 on a slope | 312 cells | 132 s | 159 s (1) | 167 s |
| tower 5x5, 8 high | 279 cells | 190 s | 111 s | 165 s |
| wall 14 long, 4 high | 58 cells | 59 s | 39 s | 55 s |
| own plan: pavilion with beams, stairs, torches, lantern | 175 cells | 95 s | 79 s | 96 s |
| house, stopped after 45 s, walked away, ordered again | 207 cells | 56 s to finish | 60 s | 70 s |
| house while two zombies attack | 207 cells | 128 s | 166 s | 98 s |
| missing materials and a bad plan give a clear error | none | pass | pass | pass |
| from tools only: mine, chop, smelt, craft, build a 5x5 house | 149 cells | 198 s in total (2) | 271 s | 224 s |

1. The first try of this run failed: the bot died in lava during a fight, a few
   seconds after the start. The lava most likely came from the test itself: it
   had copied a lava lake into the air above that spot, and liquids in the copy
   could flow. The copy is now made without setting them off, and the second
   try passed.
2. The first try failed before building. Crafting planks from mixed wood
   failed several times but used up logs, and the test did not fetch more. It
   does now.

3. Earlier tries on three snowy or uneven spots were refused with "no level, dry
   spot". The limit counted the ground around loose parts too harshly. It was
   relaxed, and the last of those spots then passed.

The code was still being fixed between these runs. After the last fix all
scenarios of run 1 were done again and passed: 121, 88, 141, 159, 38, 80, 60 and
191 s, and 261 s from tools only. The wall was then damaged with one wrong block
and one hole, and the same order repaired both.

These runs set the player's `scale` to 0.9999999, a workaround for a mineflayer
bug (issue 3911) where the bot can stick to walls. The bot now corrects its own
body width instead, and the tests no longer change the scale.

## Known limits

- Scaffolding needs spare dirt, cobblestone or netherrack. The number is in
  `build_materials` under `scaffold`.
- Not possible to ask for: the hinge side of a door, double slabs (place full
  blocks instead), water or lava, and anything that needs a command.
- `goto` and `travel` do not open doors. They may dig through a wall. Use
  `walk` to go in and out of a building.
- A plan has at most 12,000 cells. Tested up to 312.
- Plans with many loose parts are slow, because the bot walks to each one. With
  no level, dry ground within 40 blocks the build is refused.
- On a cliff, the blocks of the climb up to the site can stay behind. The result
  lists them under `scaffoldLeft`.
- Grass, flowers and trees one block around the building are lost.
- `partial`, `sunk` and a custom `material` were each tried once, on small
  builds.
- Not tested: the Nether, the End, building over water, more than two zombies.
