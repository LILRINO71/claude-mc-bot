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

   For a server that checks accounts, add `--auth microsoft`. The first time
   it prints a Microsoft link and a code: sign in there with the account that
   should play. The sign-in is kept in `.claude-mc-bot-login` in your home
   folder; delete that folder to sign out. When you log in on the same account
   yourself, the bot leaves and stays away.

2. Let Claude play, in a second window:

   ```
   node src/brain.js --goal "get full iron gear, then build a small house"
   ```

   Options: `--model sonnet` (default) and `--max-per-hour 90` (the most times
   it may ask Claude in an hour). It thinks only when something happens: a task
   ends, someone chats, the bot dies, or it has nothing to do.

   The bot keeps what it knows of a world (home, trading hall, portals, graves,
   villages, chests) in the folder `memory`, one file per world. `--memory off`
   turns that off, `--memory <folder>` puts it somewhere else. A kicked or
   disconnected bot comes back and goes on with the order it had.

   It writes a log to the folder `logs`, in a fight with one line a second. It
   also looks for its own mistakes: hit without hitting back, standing still,
   stuck in a task, going round in a loop, dead. Each goes to
   `<name>-problems.jsonl` with the ten seconds before it, and the action
   `problems` lists them. `--logs off` turns it off.

### Play yourself, and hand over to the bot

On Windows, double-click `play.bat` and type the address of the server. (Else:
`npm run bot -- --auth microsoft --host <server> --play 25599`.) Then start
Minecraft 1.21.11 with the same account, choose Multiplayer, Direct Connection,
and join `127.0.0.1:25599`. You are on the server and play as always. Orders are
chat lines that start with `#`; they stay on your computer:

| Type | The bot |
|---|---|
| `#iron`, `#diamond`, `#netherite`, `#get me full diamond` | gets the full gear, from nothing if need be |
| `#max diamond`, `#everything` | the same, enchanted |
| `#fight Steve`, `#fight`, `#mobs` | hunts that player, the nearest one, or the monsters near by |
| `#mine 20 coal`, `#wood 32`, `#food`, `#craft shield` | gathers or makes it |
| `#goto 100 -250`, `#follow Steve`, `#home`, `#guard` | goes there, stays with somebody, keeps you alive |
| `#stop`, `#status`, `#go`, `#help` | gives you the keys back, tells, goes on with the last order |

It plays your own character while you watch; you can look around. When it is done
you play on from there. Close the game during an order and it goes on without
you; join again to take over. Only for servers whose owner is fine with bots:
most public ones ban accounts for it.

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
| Empty bag to netherite armor | `progress` with `goal: "netherite_armor"` | [docs/SURVIVAL.md](docs/SURVIVAL.md) |
| Gathering | `mine_for`, `gather_ores`, `grind`, `tunnel`, `smelt`, `craft`, `get_tools`, `get_armor`, `fill_bucket` | [docs/SURVIVAL.md](docs/SURVIVAL.md) |
| Nether | `get_obsidian`, `nether_portal`, `loot_bastion`, `smith` | [docs/SURVIVAL.md](docs/SURVIVAL.md) |
| Fighting | `fight`, `duel`, `fight_group`, `defend`, `set_combat` | [docs/COMBAT.md](docs/COMBAT.md) |
| Mace and elytra | `mace_attack`, `elytra_strike`, `set_mace` | [docs/MACE.md](docs/MACE.md) |
| Movement and finding players | `travel`, `goto`, `follow`, `track`, `bridge`, `pillar`, `escape`, `pearl` | [docs/MOBILITY.md](docs/MOBILITY.md) |
| Loot, villagers and a base | `progress` with `goal: "everything"` | [docs/WORLD.md](docs/WORLD.md) |
| Building | `build`, `build_plan`, `build_materials`, `walk` | [docs/BUILDING.md](docs/BUILDING.md) |
| Getting through the night | `sleep`, `shelter`, `go_back` | `src/skills/survival.js` |

`mc_actions` lists every action with its arguments.

The bot knows where ores, lava and chests are before it sees them, because the
server sends every block in range. A human player does not have that. `mine_for`
with `range: 5` mines without it.

## Measured results

Read from the test server, not from the bot's own counters.

| Test | Result |
|---|---|
| Empty bag on a new hard world to worn netherite armor | 3 of 9 runs, in 33 to 42 minutes, with no death in those three. 3 of the others died, 3 got stuck |
| Zombies, skeletons, creepers, spiders, one at a time (sword, shield, no armor) | All killed in 9 fights, no health lost |
| Pack of 4 mixed mobs | All killed in 4 of 4 runs, 0 to 10 health lost out of 20 |
| Sword duels against the mineflayer-pvp bot | 10 wins of 10, 20 of 20 health left each time |
| The same bot with an axe | 22 wins of 30. The version before this one won 4 of 20 in the same test |
| Bow at three still targets, 14 to 28 blocks | 9 hits of 9 |
| Mace and elytra strikes on moving players | 79 hits of 80, 61 on the first try |
| Water-bucket landings, falls of 20 to 115 blocks | 20 of 20, no damage |
| 300 blocks over natural ground | 93 and 108 seconds in two runs |
| House of 207 blocks on flat ground | 89 to 107 seconds, no wrong block |

## Known limits

- Most full runs still fail: see the first row above. Creepers are the biggest
  danger to a bot with no armor and little health.
- The base, the emerald trading and the trading hall work as single steps. No run
  has done all of them after the diamond gear yet.
- `--auth microsoft` is tested up to the sign-in page, not on a server that
  checks accounts.
- It leaves 8 to 10 blocks behind in a lava pool of 25 when it mines obsidian.
- It attacks players when told to (`fight`, `duel`) and when they hit it first.
- An opponent with an axe is the hardest one, because the axe disables the
  shield for 5 seconds.
- A mace smash does nothing to a raised shield unless the axe stuns it first.
  The bot picks the stun by itself.
- The bow is measured only on targets that stand still.
- How long netherite armor takes depends on the world: on the walk to the first
  trees, and on the distance to a bastion in the Nether.
- Starting in or beside open water is slow.
- It can lose a player who runs over steep hills or near the sea.
- Not tested: the End, and fights with real network delay.
- The control port listens on this computer only, but every program on it can
  steer the bot. `say` never runs a server command.

## Tests

`test/saves.js` copies the world while a bot plays, at every new stage and
whenever the bot repeats the same failure. A copy can be played again on its own
server, with other code.

`node test/hands.js`, `node test/safety.js` and `node test/orders.js` need no server. Each of the others
needs a local server on port 25570 with RCON on 25575 (see `test/lib.js`).
They teleport the bot, change the time and build arenas, so never point them at
a world you care about. Run one test program per server at a time: they share the
server console. `MC_PORT` and `CONTROL` pick another server and control port.

```
node test/combat.js
node test/mace.js
node test/mobility.js
node test/tracking.js
node test/build.js
node test/skills.js
node test/nether.js
node test/relay.js
node test/resync.js
node test/spikes.js
node test/footing.js
node test/meal.js
```
