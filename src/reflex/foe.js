// What we have seen a player use up in a fight, and what that is worth: when he
// is weak we go at him instead of getting clear.

const EATS = /golden_apple$|potion$|^cooked_|bread|steak/
const MEAL = 28 // ticks

export class Foe {
  constructor(combat, usingItem) {
    this.c = combat
    this.using = usingItem
    this.seen = new Map() // username -> what he has used
    const { _client, entities } = combat.bot
    _client.on('entity_status', (p) => {
      const f = p.entityStatus === 35 && this.of(entities[p.entityId])
      if (!f) return
      f.pops++
      f.popAt = combat.cd.tick
      this.tell(entities[p.entityId], f)
    })
    _client.on('spawn_entity', (p) => {
      const f = entities[p.entityId]?.name === 'ender_pearl' && this.of(entities[p.objectData])
      if (f) f.pearls++
    })
  }

  of(e) {
    if (e?.type !== 'player' || e === this.c.bot.entity) return null
    if (!this.seen.has(e.username)) this.seen.set(e.username, { pops: 0, apples: 0, pearls: 0, popAt: -1000, bareAt: null, eatAt: null, mace: false, ys: [] })
    return this.seen.get(e.username)
  }

  tell(e, f) { this.c.log('combat', `${e.username} so far: ${f.pops} totems, ${f.apples} apples, ${f.pearls} pearls`) }

  // Every tick, for the one we fight.
  tick(t) {
    const f = this.of(t)
    if (!f) return
    const now = this.c.cd.tick
    const [hand, off] = t.equipment ?? []
    if (hand?.name === 'mace') f.mace = true
    f.ys = [...f.ys.slice(-3), t.position.y]
    // Only a totem in a hand saves him. A second without one: the bag is empty, or he is slow.
    if ([hand, off].some((i) => i?.name === 'totem_of_undying')) f.bareAt = null
    else f.bareAt ??= now
    const eats = this.using(t) && EATS.test(hand?.name ?? '')
    if (eats) f.eatAt ??= now
    else if (f.eatAt !== null) {
      if (now - f.eatAt >= MEAL && /golden_apple$/.test(f.food ?? '')) { f.apples++; this.tell(t, f) }
      f.eatAt = null
    }
    if (eats) f.food = hand.name
  }

  bare(t) { const f = this.of(t); return !!f && f.bareAt !== null && this.c.cd.tick - f.bareAt > 20 }

  // Ticks until one who dives at us is here, or null. With a rocket he does 1.7 blocks a tick
  // and more; comesDown() counts a fall, which takes longer from up there.
  arrives(t) {
    const f = this.of(t)
    if (this.comesDown(t) === null || f.ys[3] > Math.max(...f.ys) - 0.5) return null
    return Math.floor(t.position.distanceTo(this.c.bot.entity.position) / 1.75)
  }

  // Ticks until he is down at our height with a mace, or null when nobody comes from above.
  // Who swaps to it for the tick of the hit never shows it: one time at a height nobody
  // jumps to, with nothing under him, counts as having seen it.
  comesDown(t) {
    const f = this.of(t)
    if (!f || f.ys.length < 4) return null
    const up = t.position.y - this.c.bot.entity.position.y
    if (up < (f.mace ? 2.5 : 5) || this.c.solid(t.position.offset(0, -0.6, 0))) return null
    f.mace = true
    let vy = (f.ys[3] - f.ys[0]) / 3
    let y = up
    let n = 0
    for (; y > 1.5 && n < 100; n++) { y += vy; vy = (vy - 0.08) * 0.98 }
    return n
  }

  // Weak right now: a hit or two from the next totem, he eats and cannot hit us, a
  // totem has just gone, none is left, or a piece of his armor is gone.
  weak(t) {
    const f = this.of(t)
    if (!f) return false
    const now = this.c.cd.tick
    return this.c.healthOf(t) <= 6 || f.eatAt !== null || now - f.popAt < 30 || this.bare(t) && this.c.healthOf(t) <= 10 || f.pops > 0 && (t.equipment ?? []).slice(2, 6).filter(Boolean).length < 4
  }
}
