# claude-mc-bot

A Minecraft Java 1.21.11 bot that Claude plays for real: it reads the game's
own data and sends real inputs, with no screenshots.

- **Reflexes** run in plain JavaScript on every game tick (20 times a second):
  attacking, critical hits, blocking, eating, totems, water-bucket landings,
  getting out of lava and water.
- **Claude** decides what to do next. It runs through the Claude Code sign-in,
  so it uses the Claude plan. `src/brain.js` removes any Anthropic API key from
  the environment before it calls Claude.

Use it on your own worlds and servers. Most public servers ban bots.

## Run it

Needs Node 20 or newer, and Claude Code signed in. Install once:

```
npm install
```

1. Start the bot. It joins as an offline account, so the server needs
   `online-mode=false`:

   ```
   npm run bot -- --host 127.0.0.1 --port 25570
   ```

2. Let Claude play, in a second window:

   ```
   node src/brain.js --goal "get full iron gear, then build a small house"
   ```

   Options: `--model sonnet` (default) and `--max-per-hour 90` (the most times
   it may ask Claude in an hour). It thinks only when something happens: a task
   ends, someone chats, the bot dies, or it has nothing to do.

In game, chat to the bot and it answers. `goal: find diamonds` gives it a new
goal.

To control it from a Claude Code session instead of the brain, run this in the
project folder:

```
claude mcp add minecraft-bot -- node src/mcp.js
```

## What it can do

| Area | Actions | Details |
|---|---|---|
| Fighting | `fight`, `duel`, `fight_group`, `defend`, `set_combat` | [docs/COMBAT.md](docs/COMBAT.md) |
| Mace and elytra | `mace_attack`, `elytra_strike`, `set_mace` | [docs/MACE.md](docs/MACE.md) |
| Movement | `travel`, `goto`, `follow`, `bridge`, `pillar`, `escape`, `pearl` | [docs/MOBILITY.md](docs/MOBILITY.md) |
| Survival | `progress`, `get_tools`, `get_armor`, `mine_for`, `grind`, `smelt`, `craft`, `sleep`, `shelter`, `go_back` | `src/skills/survival.js` |

`mc_actions` lists every action with its arguments.

`mine_for` finds ores through stone within 32 blocks, because the server sends
the bot those blocks. Pass `range: 5` to make it tunnel without that.

## Measured results

Read from the test server, not from the bot's own counters.

| Test | Result |
|---|---|
| Zombies, skeletons, creepers, spiders, one type at a time (iron gear) | No health lost |
| Pack of 4 mixed mobs | All killed, 3 to 11 health lost out of 20 |
| Duels against the mineflayer-pvp bot | 10 wins of 10 |
| Mace and elytra strikes on moving players | 79 hits of 80, 62 on the first try |
| Water-bucket landings, falls of 5 to 115 blocks | 98 of 100 saved |
| 300 blocks over natural ground | About 100 seconds |
| Iron tools and armor from nothing, 4 new places | 2 of 4 finished (10.0 and 12.4 minutes, one with a death) |
| 32 iron ingots from stone tools | 16.7 minutes (1 run) |
| 10 diamonds from iron gear | 11.7 minutes (1 run), finding ore through stone |
| 3 diamonds without finding ore through stone | 4.6 minutes (1 run, started deep underground) |

## Known limits

- It attacks players only when told to (`fight`, `duel`).
- A mace smash does nothing to a raised shield unless the axe stuns it first.
  The bot picks the stun by itself.
- The mace has not been tested against anyone who dodges or fights back, or
  around walls and trees.
- Getting iron gear from nothing can fail at night: with no blocks to build a
  shelter, the bot gives up.
- Starting in or beside open water is slow.
- `escape` failed once in 10 runs for a reason we have not found.
- It can fall behind a player who walks over rough ground. It catches up when
  they stop.
- Not tested: the Nether, ancient debris, farming, building houses.

## Tests

Each needs a local server on port 25570 with RCON on 25575 (see `test/lib.js`).
They teleport the bot, change the time and build arenas, so never point them at
a world you care about.

```
node test/combat.js
node test/mace.js
node test/mobility.js
node test/skills.js
```
