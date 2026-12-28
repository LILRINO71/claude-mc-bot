// A packet that cannot be read ends the stream it goes through: Node destroys it, and
// minecraft-protocol joins it up again in vain. Nothing more arrives, the bot stands in the world for
// half a minute until the connection times out, and after it comes back the same packet is
// there again. One was killed like that. Here only the one packet is left out.
export function skipBadPackets(client, log) {
  let n = 0
  const guard = () => {
    const d = client.deserializer
    const parse = d.parsePacketBuffer.bind(d)
    d.parsePacketBuffer = (buffer) => {
      try { return parse(buffer) } catch (err) {
        // Those too short are left out already, and named on the console.
        if (!err.partialReadError && ++n <= 20) log('error', `left out a packet we cannot read (${buffer.length} bytes, ${buffer.toString('hex', 0, 24)}): ${err.message}`)
        err.partialReadError = true
        throw err
      }
    }
  }
  guard()
  client.on('state', guard) // each state has a stream of its own
}
