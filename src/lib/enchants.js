// The enchantments on an item, ours or one that somebody wears: [{ name, level }].
export function enchantsOf(bot, item) {
  let data
  // A book keeps them somewhere else, where the library does not look.
  try { data = item?.componentMap?.get('stored_enchantments')?.data ?? item?.enchants } catch { return [] }
  const list = Array.isArray(data) ? data : data?.enchantments ?? data?.levels ?? []
  if (!Array.isArray(list)) return Object.entries(list).map(([n, level]) => ({ name: n.replace('minecraft:', ''), level }))
  return list.map((e) => ({ name: e.name ?? bot.registry.enchantments?.[e.id]?.name ?? String(e.id), level: e.level ?? e.lvl }))
}

export const enchantLevel = (bot, item, name) => enchantsOf(bot, item).find((e) => e.name === name)?.level ?? 0
