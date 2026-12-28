// Orders in plain words: "#iron", "#get me full diamond", "#fight Steve", "#mine 20 coal".

export const HELP = [
  '#iron, #diamond, #netherite: gets the full gear, from nothing if need be',
  '#max diamond: full diamond, all enchanted.  #everything: enchanted netherite',
  '#fight <name>: hunts that player or mob.  #fight: the nearest player.  #mobs: clears the monsters near by',
  '#mine 20 coal, #wood 32, #food, #craft shield, #get 16 iron_ingot',
  '#goto x z (or x y z), #follow <name>, #home, #base, #store, #sleep',
  '#guard: only keeps you alive.  #status, #stop, #go (goes on with the last order)',
]

const gear = {
  iron: ['iron_gear', 'Getting full iron'],
  diamond: ['diamond_gear', 'Getting full diamond'],
  max: ['diamond_max', 'Getting full enchanted diamond'],
  netherite: ['netherite_armor', 'Getting netherite armour'],
  everything: ['everything', 'Getting enchanted netherite and everything else'],
}
const progress = (k) => ({ action: 'progress', args: { goal: gear[k][0] }, says: gear[k][1] })
const ORES = 'coal|iron|copper|gold|redstone|lapis|diamond|emerald|ancient_debris'

export function parseOrder(line, bot) {
  const raw = line.replace(/^\s*#\s*/, '').trim()
  const text = raw.toLowerCase().replace(/[.!?]+$/, '').replace(/\b(please|pls|plz|the|me|my|a|an|some|can you|could you|go and)\b/g, ' ').replace(/\s+/g, ' ').trim()
  const words = text.split(' ')
  const [first] = words
  let m

  if (!text || /^(help|commands|\?)$/.test(first)) return { help: true }
  if (/^(stop|cancel|off|quit|end|halt|give back|back)$/.test(text) || first === 'stop') return { stop: true }
  if (/^(status|what|where)$/.test(first)) return { status: true }
  if (/^(go|again|continue|resume|go on)$/.test(text)) return { again: true }
  if (/^(guard|on|defend|protect|afk)$/.test(first)) return { hold: true }

  if (/^(mobs|monsters|clear)$/.test(first) || /^(fight|kill) (all |every )?(mobs|monsters)/.test(text)) return { action: 'fight_group', args: { radius: 24 }, says: 'Clearing the monsters' }
  if (/^(fight|kill|attack|duel|hunt|1v1)$/.test(first)) return fight(raw.split(/\s+/).slice(1).join(' '), bot)
  if (first === 'follow') return { action: 'follow', args: { player: player(words[1], bot) } }

  if (/^(goto|walk|travel|go to|come to)\b/.test(text) || first === 'go') {
    const n = text.match(/-?\d+/g)?.map(Number) ?? []
    if (n.length === 2) return { action: 'travel', args: { x: n[0], z: n[1] } }
    if (n.length === 3) return { action: 'goto', args: { x: n[0], y: n[1], z: n[2] } }
    if (/home|base/.test(text)) return { action: 'go_home', args: {} }
    throw new Error('Where to? For example: #goto 100 -250')
  }
  const plain = { home: 'go_home', base: 'base', store: 'store', sleep: 'sleep', farm: 'farm', emeralds: 'emeralds', loot: 'loot_places', hall: 'trading_hall', enchant: 'enchant', shelter: 'shelter' }
  if (words.length === 1 && plain[first]) return { action: plain[first], args: {} }

  if (/everything|(max|enchant|god)\w*.*netherite|netherite.*(max|enchant)/.test(text)) return progress('everything')

  const count = Number(/\b\d+\b/.exec(text)?.[0] ?? 0)
  const verb = /^(mine|dig|collect|get|gather|grind|find|craft|make|bring|farm|wood|food)$/.test(first) ? first : null
  const thing = (verb && !/^(wood|food)$/.test(verb) ? words.slice(1) : words).filter((w) => !/^\d+$|^(of|full|set|gear|armou?r|stack)$/.test(w)).join('_')
  if (/^(wood|logs?|trees?)$/.test(thing)) return { action: 'gather_wood', args: { count: count || 16 } }
  if (thing === 'food') return { action: 'grind', args: { item: 'food', count: count || 16 } }
  // With a number, or with a word like mine, it is the ore; without, the gear.
  if ((m = new RegExp(`^(${ORES})(_ores?|s)?$`).exec(thing)) && (count || /^(mine|dig)$/.test(verb ?? '') || !gear[m[1]])) return { action: 'mine', args: { block: m[1], count: count || 8 } }

  if (/diamond/.test(text) && /max|enchant/.test(text)) return progress('max')
  if (!count) for (const k of ['netherite', 'diamond', 'iron']) if (thing === k || new RegExp(`\\b(full|all) ${k}|\\b${k} (gear|armou?r|set|tools|everything)`).test(text)) return progress(k)

  const { itemsByName, blocksByName } = bot.registry
  const name = [thing, thing.replace(/s$/, ''), thing.replace(/es$/, '')].find((n) => itemsByName[n] || blocksByName[n])
  if (name && /^(mine|dig|collect)$/.test(verb ?? '')) return { action: 'mine', args: { block: name, count: count || 1 } }
  if (name && /^(craft|make)$/.test(verb ?? '')) return { action: 'craft', args: { item: name, count: count || 1 } }
  if (name) return { action: 'grind', args: { item: name, count: count || 1 } }
  throw new Error(`I do not understand "${raw}". #help shows what works.`)
}

function player(name, bot) {
  if (!name) throw new Error('Who? For example: #follow Steve')
  const low = name.toLowerCase()
  const all = Object.keys(bot.players).filter((n) => n !== bot.username)
  const hit = all.find((n) => n.toLowerCase() === low) ?? all.find((n) => n.toLowerCase().startsWith(low))
  if (!hit) throw new Error(`${name} is not online.`)
  return hit
}

function fight(name, bot) {
  let target
  if (!name) {
    const me = bot.entity.position
    target = Object.values(bot.players).filter((p) => p.entity && p.username !== bot.username && !bot.team?.has(p.username))
      .sort((a, b) => a.entity.position.distanceTo(me) - b.entity.position.distanceTo(me))[0]?.username
    if (!target) throw new Error('No player in sight. #fight <name> hunts one, #mobs clears the monsters.')
  } else {
    const mob = name.toLowerCase().replace(/^(the|a|an) /, '').replace(/ /g, '_')
    target = bot.registry.entitiesByName[mob] && !bot.players[name] ? mob : player(name, bot)
  }
  return { action: 'fight', args: { target }, says: `Fighting ${target}` }
}
