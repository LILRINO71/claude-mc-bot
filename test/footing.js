// A jump over a gap that a fight interrupts: the bot has to keep the key down
// that carries it across. No server needed. Run with: node test/footing.js
import { Vec3 } from 'vec3'
import { CombatReflex } from '../src/reflex/combat.js'

// Ground starts at x 7 with its top at y 200. We come from the left in mid-air.
const at = (x, y, vx, vy) => {
  const c = Object.create(CombatReflex.prototype)
  c.bot = { entity: { position: new Vec3(x, y, 0.5), velocity: new Vec3(vx, vy, 0), onGround: false, yaw: -Math.PI / 2 } }
  c.solid = (p) => p.y < 200 && p.y > 150 && p.x >= 7
  c.wet = () => false
  c.lowerShield = () => {}
  c.bow = { stop() {} }
  return c
}
const cases = [
  ['just past the top of the jump', at(5.51, 201.25, 0.23, -0.08), true],
  ['a tick later', at(5.77, 201.18, 0.22, -0.15), true],
  ['short by a tenth of a block', at(6.01, 201.02, 0.22, -0.23), true],
  ['already far enough', at(6.6, 200.3, 0.18, -0.3), false],
]
let bad = 0
for (const [name, c, needed] of cases) {
  const keys = c.keepFooting({})
  const ok = !!keys.forward === needed
  if (!ok) bad++
  console.log(ok ? 'ok  ' : 'FAIL', name, JSON.stringify(keys))
}
process.exit(bad ? 1 : 0)
