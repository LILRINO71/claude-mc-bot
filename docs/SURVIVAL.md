# Survival: from an empty bag to netherite armor

`progress {goal: "netherite_armor"}` takes a new player on a new world to a
full set of worn netherite armor in one task. Claude is not asked anything on
the way: the whole chain is plain JavaScript in
`src/lib/survival/netherite.js`.

## Results

Nine runs at the same time, on hard, with real nights. Each bot started with an
empty bag in its own part of a world, and nobody helped. **3 of 9 reached a full
set of worn netherite armor, all three without dying.** The server confirmed the
worn armor.

| Runs | How it ended |
|---|---|
| 3 | Netherite armor worn, after 33:08, 38:08 and 42:02 minutes |
| 3 | Died |
| 3 | Gave up alive: a ledge over lava, a full bag, 4 netherite scrap short |

These runs used commit `aed641d`. The nine runs have not been repeated on newer
code.


## The stages

Each stage looks at what is in the bag first, so a stage that fails, or a bot
that starts with part of the kit, goes on from where it is.

| Stage | What it leaves the bot with |
|---|---|
| Wood | About 18 logs, a wooden pickaxe and sword |
| Food | Ten pieces of meat, hunted by day before going under ground |
| Stone tools | Two pickaxes, sword, axe, shovel, and stone for furnaces, all from the tunnel down |
| Iron | Two pickaxes, sword, full armor, shield, bucket, flint and steel, smithing table, and the meat cooked |
| Diamonds and gold | Diamond pickaxe after the first 3 diamonds, then the armor, two spare pickaxes, 21 diamonds for the template copies, 16 gold ingots and a gold helmet |
| Obsidian | 10 blocks, made from a lava pool with the water bucket. The bot pours the water, scoops it up again and digs a dry trench at the level of the pool, so no drop is washed into the lava. It skips blocks that touch lava |
| Portal | Built and lit in closed rock |
| Ancient debris | 16, dug out by tunnel |
| Template | Taken from a bastion chest |
| Netherite | 16 scrap, 4 ingots, 3 template copies, 4 upgrades |

The template is the only part that depends on luck: the game puts one in every
treasure-room chest of a bastion and in about one in ten of the other bastion
chests.

## Tunnels

`src/lib/survival/tunnel.js` plans a tunnel one block wide and two high, and
digs it without stopping: the next block is dug while the bot still walks up to
it. The plan is an A* search over the loaded chunks, with every cost in game
ticks, so it weighs walking through a cave against digging past it.

Two rules hold for every plan:

- It never opens a block that touches lava or water.
- It never digs straight down unless the landing is known to be solid ground.

Now and then the server refuses a dig that the bot counted as done. The bot then
sinks into a block that is still there, and the server puts it back.
`src/reflex/resync.js` notices this and asks the server for the real blocks.
`node test/resync.js` causes the fault on purpose: without the fix the bot never
gets free, with it in half a second.

Pointed dripstone and bamboo look like the same fault but are not. The game
shifts each of them sideways by an amount that follows from its x and z, and the
block data the bot uses only has the shape for x 0, z 0. `src/reflex/shapes.js`
applies the shift. `node test/spikes.js` walks into 16 of them from four sides,
64 walks: without the shift (`OFF=1`) the server puts the bot back 170 times,
with it never.

In the Nether it also stays in closed rock. Open rooms cost extra in the plan,
and when digging does open a hole into a room, the bot closes it with a block.
Mobs then neither see it nor get in. Before a block goes that has a room behind
it, the bot looks for a brute or a hoglin within five blocks of the hole. While
one stands there it waits up to eight seconds, then plans a way round it, and
gives that way up when the new plan leads to the same block.

Magma burns whoever walks on it, but not a player who sneaks. The bot crosses
magma only while sneaking.

## Staying alive

- Iron armor comes before the deep levels, and every better piece is worn as
  soon as it is made.
- At 10 health or less the bot walls itself in and eats. With nothing to eat it
  goes hunting first, by day only.
- In the overworld a tunnel through rock counts as slightly cheaper than a walk
  through a cave, so the bot meets fewer mobs.
- The bag keeps only what the trip needs. A full bag drops the next crafted item
  on the floor, so the bot throws the rest away first. After a craft that failed
  it picks up what fell out of the grid.
- Under ground it keeps ten blocks away from sculk sensors and shriekers, which
  would call the warden.
- When a dig is refused, it asks the server for the real block and digs again.

## Lava

- Loose blocks count as a floor only when something solid holds them up. Gravel
  over a lava lake falls in as soon as the block beside it changes.
- In lava only the survival reflex steers. No other routine can release the
  keys it holds.
- With a shore in reach, the bot swims there. In a closed pocket it places a
  block under itself and a step beside it, digs the space above the step, and
  climbs out.
- It remembers the lakes it passes on the surface, and goes back to one for
  water or to put out a fire.

- Pillagers and skeletons follow a fleeing player and shoot again on sight. The
  second time within two minutes the bot runs only until they cannot see it,
  digs three blocks down, puts a lid on top and waits until they are gone.

## Walls, and the hole in them

A piglin brute hits for about half a health bar through diamond armor, and gold
does not calm it. Three zombies on hard kill a player without armor in five
hits. The bot does not meet either in the open. `src/reflex/wall.js` closes it
in, about 50 ms for each block, feet before head. When a heavy mob already
stands in the gap, it digs two or three blocks down and puts a lid on top. Where
the floor is too thin for that, and for every lighter mob, it knocks the mob out
of the gap: it holds the stone before the hit, because the gap is open for only
about eight ticks. A piglin that is not angry does not step aside either, and
brutes come in past it, so it is knocked out of the gap as well.

| When | Who sends it behind a wall |
|---|---|
| Any survival task | Three mobs in sight within 8 blocks with less than 10 armor points, four with less than 16 |
| Any survival task, at 11 health or less | Any mob within 7 blocks, when there is food to heal with |
| The Nether part of the chain, `loot_bastion`, or `walls {on: true}` | A brute, hoglin, zoglin, ravager or wither skeleton within 12 blocks, two other mobs within 7 |

Behind the wall the bot opens one block at foot height, crouches, and hits the
legs of whoever stands outside. A mob's reach ends 0.83 blocks from its body, and
the wall is one block thick, so nothing comes back. Tested on groups of zombies
and on piglin brutes; husks, drowned, wither skeletons and vindicators get the
same treatment. The hole stays shut while a creeper or something small enough to fit through is near.

Archers are different, because they do not come closer and a sword does not reach
them. Two hits by arrows within three seconds during any task close the wall. The
bot then ignores those archers for 30 seconds and works on through the rock.

## Hands

`src/reflex/hands.js` guards every switch of the held item. An open crafting
window shifts the slot numbers, and the hand then ends up empty in the middle of
a fight. The bot closes the window first, checks the hand afterwards, and reads
the bag back from the server when it holds the wrong thing.

Two things in the library cost lives, so the file replaces them:

- A meal ended at every hit the bot took. Now only the server's word that the
  food is eaten, another item in the hand, death, or 2.5 seconds end it.
- The head turned by 8.6 degrees a tick before a block was placed or a chest was
  opened. Now it turns at once. A jump with a block under the feet does not work
  otherwise.

## Bastions

- The bot wears one piece of gold, so piglins leave it alone.
- It opens a chest from its own tunnel, from below when there is room. Piglins
  get angry at a player they see opening a chest. Chests it can reach only
  through a room come last, and it closes the open sides before it opens one.
- To a chest more than 24 blocks away it first digs to within eight blocks of
  the chest's column, at any height, and plans the last part from there.
- A chest with a brute at the only way in is left for the end, and tried once
  more.
- It smelts the debris to scrap before it goes near a bastion, so it does not
  stand at a furnace there.
- It never digs chests, gold blocks or gilded blackstone, which piglins guard.
- With no bastion in sight, it tunnels at about Y 14 from the middle of one
  structure region to the middle of the next. The game places one bastion or
  fortress in each region of 27 by 27 chunks.

## What the bot can see

The server sends every block in range, and the bot reads them. It knows where
an ore, a lava lake or a bastion chest is before anything is dug. A player does
not. A time from this chain is therefore not a fair comparison with a human
speedrun.

`mine_for` with `range: 5` mines without that knowledge. The netherite chain
has no such mode.

## Single steps

| Action | What it does |
|---|---|
| `tunnel` | Digs to a level (`y`) or a place (`x`, `z`) |
| `gather_ores` | Mines several ores in one trip, always the quickest to reach |
| `fill_bucket` | Finds water and fills a bucket |
| `get_obsidian` | Turns a lava pool into obsidian and mines it |
| `nether_portal` | Builds a portal, lights it and goes through |
| `loot_bastion` | Opens the chests of the bastions in range |
| `smith` | Upgrades one diamond item to netherite |

## Tests

`test/nether.js` runs every step on its own, and the chain as a whole. The
server confirms each result over RCON: worn items, bag, position and deaths.

```
ONLY=whole MC_PORT=25581 node test/nether.js
```

`test/fleet.js` runs many bots at once, each alone in its own part of a hard
world, each with one job from a list. It starts more bots until memory or the
server's tick time runs out, because a late server makes every bot react late.

```
PORTS=25590,25591,25592 node test/fleet.js tests.json 100
```

`whole` gives the bot nothing and sets nothing. It ends with the armor worn, a
death, or a two-hour limit. The other scenarios (`tunnel`, `diamonds`,
`water`, `obsidian`, `portal`, `debris`, `bastion`, `smith`, `finish`,
`part_iron`, `part_deep`, `part_nether`) teleport the bot and hand it items.
