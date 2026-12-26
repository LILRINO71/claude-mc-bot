// Putting an item into the hand, made safe. The library clicks slot numbers of
// whatever window is open: with a crafting table or a chest still open, or an
// item left on the cursor, the wrong slots get swapped and the hand ends up
// empty. In a fight that means no meal, no golden apple and no block to hide
// behind. So: close the window first, look at the hand afterwards, and when it
// holds something else, read the bag back from the server and try once more.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function safeHands(bot, log) {
  const equip = bot.equip
  const right = (type) => bot.heldItem?.type === type
  // One at a time: a sword on its way to the hand while a meal is put there ends
  // the meal, and the next try the same way. One that hangs holds up the others
  // for a second only.
  let last = Promise.resolve()
  bot.equip = (item, destination) => {
    const turn = Promise.race([last, sleep(1000)]).then(() => move(item, destination))
    last = turn.catch(() => {})
    return turn
  }
  async function move(item, destination) {
    if (bot.currentWindow) { try { bot.closeWindow(bot.currentWindow) } catch {} }
    const type = typeof item === 'number' ? item : item?.type
    if (destination && destination !== 'hand') return equip(item, destination)
    await equip(item, 'hand')
    if (type == null || right(type)) return
    try { bot.closeWindow(bot.inventory) } catch {}
    await Promise.race([bot._syncWindow(bot.inventory), sleep(600)])
    const again = bot.inventory.items().find((i) => i.type === type)
    if (!again) throw new Error(`${item.name ?? type} is not in the bag any more`)
    await equip(again, 'hand')
    log('survival', `the hand held the wrong thing: ${right(type) ? 'put right' : 'still wrong'} (${again.name})`)
    if (!right(type)) throw new Error(`cannot get ${again.name} into the hand`)
  }
}

// Eating, made to survive a hit. The library gives a meal up when the item in the
// hand changes, but compares it with an old one it forgot to renew: any slot the
// server sends again, such as armor that a hit has worn, ended the meal. So nobody
// ever finished a golden apple in a fight. A meal ends here when the server says
// so, or when another item really comes into the hand.
export function steadyMeals(bot) {
  // Who took the hand last, for the log: a meal that fails has a culprit.
  let asked = 'nobody'
  for (const k of ['equip', 'setQuickBarSlot', 'unequip', 'tossStack']) {
    const own = bot[k]
    if (own) bot[k] = (...args) => { asked = `${k} ${args[0]?.name ?? args[0]} ${(new Error().stack.split('\n').slice(2).find((l) => /[\\/]src[\\/]/.test(l) && !/hands\.js/.test(l)) ?? '').replace(/^.*[\\/]src[\\/]|\)$/g, '')}`; return own(...args) }
  }
  bot.consume = () => new Promise((resolve, reject) => {
    const item = bot.heldItem
    if (!item) return reject(new Error('nothing to eat in the hand'))
    if (bot.food === 20 && bot.game.gameMode !== 'creative' && !/golden_apple|potion|milk/.test(item.name)) return reject(new Error('Food is full'))
    const end = (err) => {
      clearTimeout(timer)
      bot._client.off('entity_status', status)
      bot.off('heldItemChanged', held)
      bot.off('physicsTick', tick)
      bot.off('death', gone)
      bot.usingHeldItem = false
      if (err) reject(err); else resolve()
    }
    const status = (p) => { if (p.entityId === bot.entity?.id && p.entityStatus === 9) end() }
    const held = (now) => { if (now?.type !== item.type) end(new Error(`something else in the hand: ${now?.name ?? 'nothing'}, asked for by ${asked}`)) }
    const tick = () => { bot.usingHeldItem = true } // the library drops this one with any mob's status
    const gone = () => end(new Error('died'))
    const timer = setTimeout(() => end(new Error('the meal did not end')), 2500)
    bot._client.on('entity_status', status)
    bot.on('heldItemChanged', held)
    bot.on('physicsTick', tick)
    bot.on('death', gone)
    bot.activateItem()
  })
}

// The library puts a stack down in a loop that ends when the cursor is empty. When
// a click changes nothing, that loop never ends and never waits: the whole bot
// stands still and its memory fills up. Nobody clicks 300 times in a second.
export function calmClicks(bot) {
  const write = bot._client.write
  let from = 0
  let n = 0
  bot._client.write = function (name, params) {
    if (name === 'window_click') {
      if (Date.now() - from > 1000) { from = Date.now(); n = 0 }
      if (++n > 300) throw new Error('clicking without end')
    }
    return write.call(this, name, params)
  }
}

// Placing a block, with the head turned at once. The library turns it by a few
// degrees a tick and places only then: half a second late, and a jump with a
// block under the feet is over by that time.
export function quickPlace(bot) {
  const place = bot._placeBlockWithOptions
  bot._placeBlockWithOptions = (ref, face, options) => place(ref, face, { forceLook: true, ...options })
  bot.placeBlock = (ref, face) => bot._placeBlockWithOptions(ref, face, { swingArm: 'right' })
}

// The same for using a block: a chest, a table, a bed.
export function quickUse(bot) {
  const use = bot.activateBlock
  bot.activateBlock = async (block, direction, cursor) => {
    const d = direction ?? { x: 0, y: 1, z: 0 }
    const c = cursor ?? { x: 0.5 + d.x * 0.5, y: 0.5 + d.y * 0.5, z: 0.5 + d.z * 0.5 }
    await bot.lookAt(block.position.offset(c.x, c.y, c.z), true)
    return use(block, direction, cursor)
  }
}

// Knockback. Since 1.21.9 the server sends speeds in blocks a tick; the library
// still divides them by 8000. Every hit just stopped us where we stood, and none
// ever threw us back: no player can do that.
export function realKnockback(bot) {
  bot._client.on('entity_velocity', ({ entityId, velocity: v }) => {
    if (entityId === bot.entity?.id) bot.entity.velocity.set(v.x, v.y, v.z)
  })
}

// The path follower puts a tool or a block into the hand whenever its next step
// needs one, in the middle of a meal too, and then every try to eat ends that way.
// What it asks for during its own tick waits until we have eaten.
export function pathWaits(bot, follow) {
  if (!follow) return
  const equip = bot.equip
  let asks = false
  bot.off('physicsTick', follow)
  bot.prependListener('physicsTick', () => { asks = true; try { follow() } finally { asks = false } })
  bot.equip = (item, destination) => (asks && bot.meal ? bot.meal.then(() => equip(item, destination)) : equip(item, destination))
}
