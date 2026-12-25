# The rest of the game: loot, villagers and a base

`progress {goal: "everything"}` joins the parts below into one task: enchanted
diamond gear, a base, netherite, then loot, emeralds, a trading hall and the
chests at home. A part that fails twice is skipped, and one that is done is not
done again, also after a death. Each part has its own action too.

## Plans that go on

- **A death does not end a plan.** The bot goes back for its things first, if
  they are worth it, less than 20 minutes old and within 1000 blocks. It walks,
  swims or digs to the place and picks up every piece it can see. Then the plan
  starts over from what is in the bag.
- **A restart does not lose the base.** `src/lib/survival/remember.js` writes the
  home, field, trading hall, portals, graves, villages and chests to a file every
  5 seconds when something changed. The file belongs to one world seed. When the
  world is younger than the file, the bot ignores it.
- **A gift changes a plan.** Items that nobody mined, picked up, crafted or took
  from a chest came from `/give` or a hand. Armor goes on at once, and the plan
  is made again from the new bag.
- **The night is for mining.** With a stone pickaxe or better the bot works below
  ground until the morning. In good armor it stays on the surface.
- **Iron goes on before the bot goes up.** With enough iron and coal in the bag
  it smelts under ground and puts the armor on there.
- **A player who hits it once is in a fight**, also when he then stands still. The
  fight ends 45 seconds after the last hit of either side.

## Structures

The bot reads the block palette of every chunk the server sends. A bell or a dirt
path means a village, crying obsidian a ruined portal, blue terracotta a desert
pyramid, and so on (`SIGNS` in `src/lib/survival/places.js`). `loot_places`
empties the chests it knows of, nearest first, and walks on when there are none.

- It breaks a spawner before it opens the chests beside it.
- It takes the pressure plate off a pyramid's treasure room before it steps in.
- It stays away from ancient cities and trial chambers.
- It leaves its own chests alone, and every chest that stands in no structure it
  knows: those belong to somebody.

Chests in minecarts and chests under water are not emptied.

## Villagers

`emeralds {count}` finds a village, harvests its fields and hay, and sells what
the villagers there buy. It places a work station beside a villager without a
job, so that somebody buys sticks, coal or crops. When everything is sold out it
gathers more of what they buy.

`trading_hall {cells}` builds a row of cells. A villager without a job walks to
the nearest free work station and stays beside it. Each cell has its station in
front and is open at the back, so the only place beside the station is inside the
cell:

```
####      roof
.. x      the bot looks in over the station
.vSx      S station, v villager, x blocks that go when he is in
```

When a villager is in, the bot closes the back and opens the front. No villager
is pushed or carried.

## Base

`base` gathers what is missing and builds a house of 9 by 7 blocks with four
chests, a furnace, a workbench, a bed and torches round it. Beside it goes a field
with water in the middle. `store` puts everything into the chests that the bot
does not need on it, `farm` harvests and plants again, and `go_home` comes back
from anywhere, out of the Nether through its own portal too.
