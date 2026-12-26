// What the bot knows of a world outlives a restart: its home, field and trading
// hall, the portals, its graves, the villages and chests it has seen, and the
// chests it has emptied. One file per world and bot.

import fs from 'node:fs'
import path from 'node:path'
import { Vec3 } from 'vec3'

const KEEP = ['home', 'field', 'hall', 'portals', 'way', 'graves', 'placed', 'library']
const EMPTIED = /^(chest|hidden|pool) /

export const freeze = (value) => JSON.stringify(value, (_, v) => {
  // by its shape: every library brings its own copy of Vec3
  if (typeof v?.floored === 'function') return { $vec: { ...v } } // with what we hung on it, such as the size of a field
  if (v instanceof Set) return { $set: [...v] }
  if (v instanceof Map) return { $map: [...v] }
  return v
})
export const thaw = (text) => JSON.parse(text, (_, v) => {
  if (v?.$vec) return Object.assign(new Vec3(0, 0, 0), v.$vec)
  if (v && Object.keys(v).join() === 'x,y,z') return new Vec3(v.x, v.y, v.z) // as older notes have it
  if (v?.$set) return new Set(v.$set)
  if (v?.$map) return new Map(v.$map)
  return v
})

export function remember(S, dir) {
  const { bot, log } = S
  if (!dir || !bot.worldId) return
  const file = path.join(dir, `${bot.username}-${bot.worldId}.json`)
  let on = false
  let saved = ''

  const load = () => {
    let old
    try { old = thaw(fs.readFileSync(file, 'utf8')) } catch (err) {
      if (err.code !== 'ENOENT') log('error', `memory: ${err.message}`)
      return
    }
    // The same seed, but younger than our notes: somebody made this world anew.
    if (!(old.age <= bot.time.age)) return log('status', 'memory: this world was made anew, starting with nothing')
    for (const k of KEEP) if (old[k] !== undefined) S[k] = old[k]
    for (const b of old.emptied) S.bad.add(b)
    for (const [k, v] of old.kinds) if (!bot.places.kinds.has(k)) bot.places.kinds.set(k, v)
    for (const [k, v] of old.chests) if (!bot.places.chests.has(k)) bot.places.chests.set(k, v)
    log('status', `memory: ${S.home ? `home at ${S.home.floored()}` : 'no home yet'}, ${old.kinds.size} places, ${old.chests.size} chests, ${S.graves.length} graves`)
  }

  const save = () => {
    if (!on) return
    const now = { emptied: [...S.bad].filter((b) => EMPTIED.test(b)), kinds: bot.places.kinds, chests: bot.places.chests }
    for (const k of KEEP) now[k] = S[k]
    const text = freeze(now)
    if (text === saved) return
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(`${file}.new`, freeze({ age: bot.time.age, ...now }))
      fs.renameSync(`${file}.new`, file) // a crash in the middle leaves the old one
      saved = text
    } catch (err) { log('error', `memory: ${err.message}`) }
  }

  // The age of the world comes a moment after we do.
  const timer = setInterval(() => {
    if (bot.time.age === null) return
    if (!on) { load(); on = true }
    save()
  }, 5000)
  const first = () => { if (!on && bot.time.age !== null) { load(); on = true } }
  bot.on('time', first)
  first()
  bot.once('end', () => { clearInterval(timer); save(); on = false })
}
