// The game shifts every pointed dripstone and bamboo a little sideways, by an
// amount that follows from its x and z. The block data has the shape of the one
// at x 0, z 0, so our physics had the others up to 1/4 (bamboo 1/2) block off:
// we walked into them, or fell past one we stood on, and the server put us back
// for ever.

const LIMIT = { pointed_dripstone: 0.125, bamboo: 0.25 }

export function shift(name, x, z) {
  const m = LIMIT[name]
  let s = BigInt(Math.imul(x, 3129871)) ^ (BigInt(z) * 116129781n)
  s = BigInt.asIntN(64, s * s * 42317861n + s * 11n) >> 16n
  // + m: the block data already has the shift for 0, 0, which is -m
  const part = (n) => Math.max(-m, Math.min(m, (Number(n & 15n) / 15 - 0.5) * 0.5)) + m
  return [part(s), part(s >> 8n)]
}

export function shiftShapes(bot) {
  const blockAt = bot.blockAt
  bot.blockAt = (pos, extra) => {
    const b = blockAt(pos, extra)
    if (b && LIMIT[b.name] && b.shapes.length) {
      const [dx, dz] = shift(b.name, b.position.x, b.position.z)
      b.shapes = b.shapes.map(([x0, y0, z0, x1, y1, z1]) => [x0 + dx, y0, z0 + dz, x1 + dx, y1, z1 + dz])
    }
    return b
  }
}
