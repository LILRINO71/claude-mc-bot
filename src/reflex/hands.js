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
  bot.equip = async (item, destination) => {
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
