// Mace skill: get into the air, then let the mace reflex land the smash.
// See docs/MACE.md for the mechanics, sources and measured numbers.
//   mace_attack   {target, method?, rounds?, stun?}  smash attack(s) from a fall
//   elytra_strike {target, altitude?}                rocket up, dive, smash, recover
//   set_mace      {...}                              tune; hook the combat reflex
//
// Ways up, best first (method "auto" picks the first one we can do):
//   drop    already falling more than 1.5 blocks: just strike
//   wind    wind charge at our feet: ~6 blocks up, then fall onto the target
//   pillar  3 blocks of pillar next to the target, then step off onto it
//   jump    a plain jump only falls ~1.1 blocks: never a smash, just a jump crit
//           with whatever we hold (the mace adds no bonus under 1.5 blocks)
// We hold the best sword while airborne and switch to the mace in the hit
// tick: the server still uses the sword's charge and attack damage for that
// hit and adds the mace's smash bonus (measured, docs/MACE.md).

import pathfinderPkg from 'mineflayer-pathfinder'
import { MaceReflex, bestMace, maceWeaponChooser, attackDamageOf, fallTicks } from '../reflex/mace.js'
import { pillar } from '../lib/mobility/moves.js'

const { goals } = pathfinderPkg

export function install(bot, log) {
  const mace = new MaceReflex(bot, log)
  bot.reflex.mace = mace
  mace.pauseClutchWhileDiving()
  const A = bot.actions
  const cfg = { method: 'auto', altitude: 20, elytraStyle: 'drop', hookCombat: false, restoreChest: true, tries: 4 }
  const stats = { attacks: 0, elytra: 0, takeoffs: 0, recoveries: 0, results: [] }
  let combatDefault = null

  const ticks = (n = 1) => new Promise((r) => {
    let i = 0
    const f = () => { if (++i >= n) { bot.removeListener('physicsTick', f); r() } }
    bot.on('physicsTick', f)
  })
  async function until(pred, maxTicks = 100) {
    for (let i = 0; i < maxTicks; i++) { if (pred()) return true; await ticks(1) }
    return pred()
  }
  const hd = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
  const hotbar = (pred) => mace.hotbar(pred)
  const has = (name) => bot.inventory.items().some((i) => i.name === name)

  // Put an item in the hotbar (an empty slot, else slot 8). Returns the slot.
  async function toHotbar(name) {
    const s = hotbar((n) => n === name)
    const it = name === 'mace' ? bestMace(bot.inventory.items()) : bot.inventory.items().find((i) => i.name === name)
    if (s >= 0 && (name !== 'mace' || it.slot >= 36)) return s
    if (!it) return -1
    let free = s // a worse mace makes room for the better one
    for (let i = 0; i < 9 && free < 0; i++) if (!bot.inventory.slots[36 + i]) free = i
    if (free < 0) free = 8
    await bot.moveSlotItem(it.slot, 36 + free)
    return hotbar((n) => n === name)
  }

  // Best melee item in the hotbar by attack damage (the attribute-swap weapon).
  function bestMeleeSlot() {
    let best = -1
    let dmg = 0
    for (let i = 0; i < 9; i++) {
      const it = bot.inventory.slots[36 + i]
      if (!it || !(it.name.endsWith('_sword') || it.name.endsWith('_axe') || it.name === 'mace')) continue
      // Axes charge slowly (0.8-1.0/s): only worth it if we have nothing else.
      const d = attackDamageOf(it.name) * (it.name.endsWith('_axe') ? 0.6 : 1)
      if (d > dmg) { dmg = d; best = i }
    }
    return best
  }

  // Like actions.findTarget, but skips dying mobs (health 0, still listed for 20 ticks).
  function target(name) {
    const me = bot.entity.position
    const p = bot.players[name]?.entity
    if (p) return p
    const alive = (e) => Number(e.metadata?.[9] ?? 1) > 0
    const e = Object.values(bot.entities)
      .filter((x) => x !== bot.entity && x.isValid !== false && alive(x) && (name === 'nearest_hostile' ? x.type === 'hostile' : (x.name === name || x.username === name)))
      .sort((x, y) => x.position.distanceTo(me) - y.position.distanceTo(me))[0]
    if (!e) throw new Error(`no ${name} in sight`)
    return e
  }

  // Face the target and drift toward it. offEdge: keep walking while on the
  // ground (to step off a pillar top), whatever the distance.
  function steer(t, offEdge = false) {
    const me = bot.entity.position
    const d = hd(me, t.position)
    bot.look(Math.atan2(-(t.position.x - me.x), -(t.position.z - me.z)), bot.entity.pitch, true)
    bot.setControlState('forward', d > 0.9 || (offEdge && bot.entity.onGround))
    bot.setControlState('sprint', d > 2)
  }

  function release() {
    for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) bot.setControlState(c, false)
    bot.pathfinder.setGoal(null)
  }

  async function approach(task, t, range) {
    if (hd(bot.entity.position, t.position) <= range) return
    bot.pathfinder.setGoal(new goals.GoalFollow(t, Math.max(1, range - 0.8)), true)
    await until(() => task.aborted || !t.isValid || hd(bot.entity.position, t.position) <= range, 200)
    bot.pathfinder.setGoal(null)
  }

  function pickMethod(method) {
    if (method !== 'auto') return method
    if (!bot.entity.onGround && mace.fallAfterThisTick() > 1.6) return 'drop'
    if (hotbar((n) => n === 'wind_charge') >= 0 || has('wind_charge')) return 'wind'
    if (bot.inventory.items().some((i) => /(_planks|cobblestone|dirt|netherrack|cobbled_deepslate|stone)$/.test(i.name))) return 'pillar'
    return 'jump'
  }

  // Can we run straight that way? Two blocks ahead: room for us, and a floor
  // not more than 3 down. If not, the pathfinder takes over.
  function clearAhead(yaw) {
    const me = bot.entity.position
    for (const k of [1, 2]) {
      const p = me.offset(-Math.sin(yaw) * k, 0.1, -Math.cos(yaw) * k)
      if (bot.blockAt(p)?.boundingBox !== 'empty' || bot.blockAt(p.offset(0, 1, 0))?.boundingBox !== 'empty') return false
      if (mace.groundY(p, 3) === -Infinity) return false
    }
    return true
  }

  // What launch would bring us down on the target, if we threw now? Measured on
  // the server (docs/MACE.md): straight down while standing lifts us 6 blocks
  // for ~21 ticks and leaves us in place (the keys still give ~4 blocks).
  // Sprint-jumping and throwing it half a block behind us gives ~8 blocks of
  // height, ~24 ticks and 12 blocks of distance (7 from a standing start).
  const AIR_TICKS = 24
  function launchPlan(t) {
    const me = bot.entity
    const sh = mace.tracker.shift(t, AIR_TICKS)
    const x = t.position.x - me.position.x + sh.x
    const z = t.position.z - me.position.z + sh.z
    const need = Math.hypot(x, z)
    const yaw = Math.atan2(-x, -z)
    if (need <= 3.5) return { yaw, need, back: 0, go: true }
    const along = need > 0 ? (me.velocity.x * x + me.velocity.z * z) / need : 0
    const range = 7 + 5 * Math.max(0, Math.min(1, along / 0.153)) // 0.153: sprint speed after ground friction
    // A target that runs away as fast as we can run: waiting never closes the
    // gap, a leap does (~0.5 blocks/tick against its ~0.3). Go at full speed.
    const v = mace.tracker.velocity(t)
    const away = need > 0 ? (v.x * x + v.z * z) / need : 0
    return { yaw, need, back: 0.5, go: need <= range || (away > 0.26 && along > 0.14) }
  }

  // Run at the point where the target will be until a launch can reach it.
  async function chase(task, t, maxTicks = 200) {
    let path = false
    for (let i = 0; i < maxTicks && !task.aborted && t.isValid; i++) {
      const l = launchPlan(t)
      if (l.go && bot.entity.onGround) { bot.pathfinder.setGoal(null); return l }
      if (clearAhead(l.yaw)) {
        if (path) { bot.pathfinder.setGoal(null); path = false }
        bot.look(l.yaw, 0, true)
        bot.setControlState('forward', true)
        bot.setControlState('sprint', true)
        bot.setControlState('jump', l.need > 14) // sprint-jumping is faster, but we can only launch from the ground
      } else if (!path) {
        path = true
        bot.setControlState('jump', false)
        bot.pathfinder.setGoal(new goals.GoalFollow(t, 1), true)
      }
      await ticks(1)
    }
    bot.pathfinder.setGoal(null)
    release()
    return null
  }

  // Sprint-jump and throw the wind charge just behind our feet: up and forward.
  async function windLeap(l) {
    const s = await toHotbar('wind_charge')
    if (s < 0) throw new Error('no wind charge')
    if (bot.quickBarSlot !== s) bot.setQuickBarSlot(s)
    if (!l.back) { for (const c of ['forward', 'sprint', 'jump']) bot.setControlState(c, false); return windLaunch() }
    let boom = false
    const onBoom = () => { boom = true }
    bot._client.once('explosion', onBoom)
    await bot.look(l.yaw + Math.PI, -Math.atan2(bot.entity.eyeHeight ?? 1.62, l.back), true)
    bot.activateItem() // carries the rotation itself
    await bot.look(l.yaw, 0, true)
    bot.setControlState('forward', true)
    bot.setControlState('sprint', true)
    bot.setControlState('jump', true)
    await ticks(1)
    bot.setControlState('jump', false)
    const up = await until(() => boom, 8)
    bot._client.removeListener('explosion', onBoom)
    if (!up) throw new Error('wind charge did not launch us')
  }

  // Throw a wind charge straight down at our feet (needs ground below).
  async function windLaunch() {
    const s = await toHotbar('wind_charge')
    if (s < 0) throw new Error('no wind charge')
    bot.setQuickBarSlot(s)
    await bot.look(bot.entity.yaw, -Math.PI / 2, true)
    await ticks(1)
    bot.activateItem()
    // Launched within ~2 ticks (explosion knockback, ~6 blocks up).
    const up = await until(() => bot.entity.velocity.y > 0.3, 10)
    if (!up) throw new Error('wind charge did not launch us')
  }

  // One smash at target t. Returns the reflex result.
  async function smashOnce(task, t, method, stun) {
    if (await toHotbar('mace') < 0) throw new Error('no mace')
    const axe = bot.inventory.items().find((i) => i.name.endsWith('_axe'))
    if (stun !== false && axe) await toHotbar(axe.name)
    const mode = stun === true ? 'stun' : stun === false ? 'smash' : 'auto'
    mace.diving = true
    mace.watch = t
    bot.handBusy = true
    let launchY = null
    try {
      if (method === 'wind') {
        if (!bot.entity.onGround) await until(() => task.aborted || bot.entity.onGround, 40)
        const l = await chase(task, t)
        if (!l) return { struck: false, reason: task.aborted ? 'aborted' : t.isValid ? 'could not catch up' : 'target gone' }
        launchY = bot.entity.position.y
        if (process.env.MACE_DEBUG) log('debug', `launch: need ${l.need.toFixed(1)} back ${l.back} d ${hd(bot.entity.position, t.position).toFixed(1)} vel ${Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z).toFixed(3)}`)
        await windLeap(l)
      } else if (method === 'pillar') {
        await approach(task, t, 1.2)
        await pillar(bot, task, { height: 3 }, { blocksPlaced: 0 }, log)
        bot.handBusy = true
      } else if (method === 'jump') {
        await approach(task, t, 2.2)
        // A crit needs over 90% charge: draw the weapon first, then let it charge
        // on the ground (a sword takes 12.5 ticks, an axe up to 25, the mace 33.3).
        const m = bestMeleeSlot()
        if (m >= 0) bot.setQuickBarSlot(m)
        const name = bot.heldItem?.name ?? ''
        await ticks(name.endsWith('_sword') ? 14 : name.endsWith('_axe') ? 26 : 35)
        bot.setControlState('jump', true)
        await ticks(1)
        bot.setControlState('jump', false)
      }
      // Already falling: a switch now would restart the charge, keep what we hold.
      const melee = bestMeleeSlot()
      const heldMelee = /(_sword|_axe|^mace)$/.test(bot.heldItem?.name ?? '')
      if (melee >= 0 && method !== 'jump' && !(method === 'drop' && heldMelee)) bot.setQuickBarSlot(melee)
      // A jump peaks at ~1.1 blocks of fall: no smash, so take the crit.
      const done = mace.arm(t, { mode, timeoutTicks: method === 'pillar' ? 120 : 80, minFall: method === 'jump' ? 0.05 : null, steer: method === 'wind' || method === 'drop' })
      let result = null
      done.then((r) => { result = r })
      let n = 0
      while (!result && !task.aborted) {
        if (method === 'pillar' || method === 'jump') steer(t, method === 'pillar')
        if (process.env.MACE_DEBUG && n++ % 10 === 0) log('debug', `pos ${bot.entity.position} ground ${bot.entity.onGround} hd ${hd(bot.entity.position, t.position).toFixed(2)} t ${t.position} fwd ${bot.getControlState('forward')} sneak ${bot.getControlState('sneak')} fall ${mace.fall.toFixed(2)}`)
        await ticks(1)
      }
      if (!result) mace.disarm('aborted')
      if (process.env.MACE_DEBUG) log('debug', `smash result ${result?.reason} missBy ${result?.missBy} d ${hd(bot.entity.position, t.position).toFixed(1)} y ${bot.entity.position.y.toFixed(1)}`)
      // After a wind launch the server ignores the fall down to the launch
      // height, so a miss needs no water clutch unless we drop below that.
      if (launchY !== null && !result?.struck) await until(() => task.aborted || bot.entity.onGround || bot.entity.position.y < launchY - 2, 60)
      return result ?? { struck: false, reason: 'aborted' }
    } finally {
      mace.diving = false
      release()
      // The hit left us on the mace: go back to the sword so it can charge.
      const melee = bestMeleeSlot()
      if (melee >= 0) bot.setQuickBarSlot(melee)
      bot.handBusy = false
    }
  }

  // For the fight loop (src/reflex/tricks.js), which has no task to start.
  mace.smashOnce = smashOnce
  mace.elytraStrike = elytraStrike

  A.register('mace_attack', 'Mace smash attack from a fall: wind charge up, pillar up, or strike while already falling; switches from the sword to the mace in the hit tick. Stun slam (axe then mace in one tick) on a raised shield. Leads a moving target; a miss is retried (tries per round). args: {target, method?: auto|wind|pillar|drop|jump, rounds?=1, tries?=4, stun?: auto|true|false}',
    ({ target: name, method = cfg.method, rounds = 1, tries = cfg.tries, stun = 'auto' }) => {
      const t = target(name)
      const st = stun === 'auto' ? undefined : stun === true || stun === 'true'
      return A.startTask(`mace_attack ${name}`, async (task) => {
        const out = []
        for (let i = 0; i < Number(rounds) && !task.aborted && t.isValid && Number(t.metadata?.[9] ?? 1) > 0; i++) {
          let m, r
          let n = 0
          do {
            m = pickMethod(method === 'drop' && n ? 'auto' : method)
            r = await smashOnce(task, t, m, st)
            n++
            stats.attacks++
            await until(() => bot.entity.onGround, 60)
          } while (!r.struck && n < Number(tries) && !task.aborted && t.isValid && r.reason !== 'could not catch up')
          out.push({ method: m, ...r, tries: n, fall: +(r.fall ?? 0).toFixed(2) })
        }
        stats.results = out.slice(-10)
        return JSON.stringify(out)
      })
    })

  // ---- elytra -------------------------------------------------------------
  const glideToggle = () => bot._client.write('entity_action', { entityId: bot.entity.id, actionId: 'start_fall_flying', jumpBoost: 0 })

  async function startGlide(task, quick = false) {
    const s = await toHotbar('firework_rocket')
    if (s < 0) throw new Error('no firework rockets')
    // Off the ground first: wind charge if we have one, else a jump.
    if (bot.entity.onGround) {
      if (has('wind_charge')) await windLaunch()
      else { bot.setControlState('jump', true); await ticks(1); bot.setControlState('jump', false) }
    }
    await until(() => task.aborted || ((quick || bot.entity.velocity.y < 0) && !bot.entity.onGround), 30)
    for (let i = 0; i < 3 && !bot.entity.elytraFlying; i++) {
      try { await bot.elytraFly() } catch {}
      await until(() => bot.entity.elytraFlying, 6)
    }
    if (!bot.entity.elytraFlying) throw new Error('could not start gliding')
    stats.takeoffs++
  }

  async function rocket() {
    const s = await toHotbar('firework_rocket')
    if (s < 0) return false
    bot.setQuickBarSlot(s)
    await ticks(1)
    bot.activateItem()
    return true
  }

  // After a miss or a blocked hit: glide again and come down level, so the
  // server caps our fall at 1 (it does that while we sink < 0.5 blocks/tick).
  // Judge by the height left, not by the fall so far: right after the target
  // vanishes at the top, the fall is still ~0 but the drop is not. (A wind
  // charge takeoff can make the server ignore the fall down to its burst
  // height, but only for ~40 ticks of gliding, so do not count on it.)
  async function recover(task, home) {
    const me = bot.entity
    const height = me.position.y - mace.groundY(me.position, 64)
    if (me.onGround || me.isInWater || height < 4) return 'no recovery needed'
    stats.recoveries++
    if (!me.elytraFlying) { try { await bot.elytraFly() } catch {} }
    if (!(await until(() => bot.entity.elytraFlying, 6))) return 'could not re-glide'
    await bot.look(me.yaw, 0.35, true) // pull up
    await until(() => task.aborted || bot.entity.velocity.y > -0.3, 30)
    // Head for the takeoff spot, then spiral down over it, holding the sink near 0.4
    // blocks/tick: under 0.5 the server keeps our fall at 1, so landing is safe.
    let yaw = bot.entity.yaw
    for (let i = 0; i < 600 && !bot.entity.onGround && !bot.entity.isInWater && !task.aborted; i++) {
      if (!bot.entity.elytraFlying) { try { await bot.elytraFly() } catch {} }
      const p = bot.entity.position
      if (home && hd(p, home) > 6) yaw = Math.atan2(-(home.x - p.x), -(home.z - p.z))
      else yaw += 0.2
      const vy = bot.entity.velocity.y
      await bot.look(yaw, vy < -0.45 ? 0.3 : vy > -0.35 ? -0.35 : 0, true)
      await ticks(1)
    }
    return 'glided down'
  }

  // Break off a free fall: glide again and fire a rocket upward. A rocket turns
  // the fall around in ~3 ticks; pulling up without one costs ~10 blocks.
  async function breakOff(home) {
    const s = hotbar((n) => n === 'firework_rocket')
    if (s >= 0) bot.setQuickBarSlot(s)
    for (const c of ['forward', 'back', 'left', 'right', 'sprint']) bot.setControlState(c, false)
    const p = bot.entity.position
    bot.look(Math.atan2(-(home.x - p.x), -(home.z - p.z)), 1.2, true)
    // A dive is still gliding here, and a second start packet would stop it.
    if (!bot.entity.elytraFlying) glideToggle()
    if (!(await until(() => bot.entity.elytraFlying, 5))) { glideToggle(); await until(() => bot.entity.elytraFlying, 4) }
    if (!bot.entity.elytraFlying || s < 0) return false
    bot.activateItem()
    return until(() => bot.entity.velocity.y > 0.3, 12)
  }

  // In a fight: rocket straight at him, low, until the short climb over him is in reach.
  // Going up from afar made it 60 blocks high, and he had walked off before it came down.
  async function rocketTo(task, t, near) {
    for (let i = 0; i < 160 && !task.aborted && t.isValid && bot.entity.elytraFlying && hd(bot.entity.position, t.position) > near; i++) {
      const p = bot.entity.position
      const above = p.y - mace.groundY(p, 16)
      const rise = Math.atan2(t.position.y + 8 - p.y, hd(p, t.position))
      await bot.look(Math.atan2(-(t.position.x - p.x), -(t.position.z - p.z)), above < 6 ? Math.max(0.5, rise) : Math.max(-0.4, Math.min(1, rise)), true)
      if (bot.fireworkRocketDuration <= 0) { if (!(await rocket())) return }
      await ticks(1)
    }
  }

  // In a fight, after a miss: nose down at him, level only for the last blocks. The
  // server forgets the fall as soon as we sink slower than 0.5 blocks/tick.
  async function swoop(task, t) {
    const me = bot.entity
    if (me.onGround || me.isInWater || me.position.y - mace.groundY(me.position, 64) < 4) return 'no recovery needed'
    stats.recoveries++
    if (!me.elytraFlying) { try { await bot.elytraFly() } catch {} }
    if (!(await until(() => bot.entity.elytraFlying, 6))) return 'could not re-glide'
    for (let i = 0; i < 200 && !me.onGround && !me.isInWater && !task.aborted && t.isValid; i++) {
      if (!me.elytraFlying) { try { await bot.elytraFly() } catch {} }
      const p = me.position
      const above = p.y - mace.groundY(p, 64)
      const vy = me.velocity.y
      const down = Math.atan2(t.position.y - p.y, Math.max(1, hd(p, t.position)))
      const flare = above < 5 + 10 * Math.max(0, -vy - 0.45)
      await bot.look(Math.atan2(-(t.position.x - p.x), -(t.position.z - p.z)), flare ? (vy < -0.45 ? 0.5 : vy > -0.35 ? -0.35 : 0) : Math.max(-0.9, Math.min(-0.2, down)), true)
      await ticks(1)
    }
    return 'came down at him'
  }

  // The way down in a fight: turn over, a rocket, and at him head first. The glide stops
  // in the tick of the hit (the players put the chestplate on for that). A free fall
  // from the same height does the same damage but takes twice as long.
  async function plunge(task, t) {
    const me = bot.entity
    const sword = () => { const s = bestMeleeSlot(); if (s >= 0) bot.setQuickBarSlot(s) }
    mace.aimDive(t)
    if (bot.fireworkRocketDuration < 14) await rocket()
    sword()
    let result = null
    mace.arm(t, { mode: 'auto', timeoutTicks: 80, dive: true }).then((r) => { result = r })
    while (!result && !task.aborted) {
      const vy = me.velocity.y
      const above = me.position.y - mace.groundY(me.position, 24)
      const far = me.position.distanceTo(t.position)
      // Three ticks to the ground, and he is not where we come down: up again.
      if (me.elytraFlying && vy < -0.5 && above < 2 - 3 * vy && far > 5 - 2 * vy) { mace.disarm('pull up'); break }
      if (me.elytraFlying && bot.fireworkRocketDuration <= 0 && far > 10) { await rocket(); sword() }
      await ticks(1)
    }
    if (!result) { mace.disarm('aborted'); await ticks(1) }
    return result ?? { struck: false, reason: 'aborted' }
  }

  // A Wind Burst has thrown us up: glide at the top of it and down on him again.
  async function again(task, t) {
    if (!(await until(() => task.aborted || bot.entity.velocity.y > 0.3, 8)) || task.aborted) return null
    await until(() => task.aborted || bot.entity.velocity.y < 0.25, 30)
    for (let i = 0; i < 3 && !bot.entity.elytraFlying && !task.aborted; i++) {
      try { await bot.elytraFly() } catch {}
      await until(() => bot.entity.elytraFlying, 4)
    }
    return bot.entity.elytraFlying ? plunge(task, t) : null
  }

  // Climb with rockets to `altitude` above the target, leaning so that the climb
  // plus the drift of the free fall end where the target will be by then.
  async function climb(task, t, altitude, style) {
    const goalY = t.position.y + altitude
    const CLIMB = 1.5 // blocks/tick along the look direction under a rocket
    while (!task.aborted && t.isValid && bot.entity.position.y < goalY && bot.entity.elytraFlying) {
      const me = bot.entity
      const up = Math.max(0.7, me.velocity.y)
      const climbTicks = (goalY - me.position.y) / up
      const dropTicks = fallTicks(goalY, up, t.position.y)
      const sh = mace.tracker.shift(t, climbTicks + dropTicks)
      const x = t.position.x - me.position.x + sh.x
      const z = t.position.z - me.position.z + sh.z
      // In the fall our speed fades by 9% a tick: it is worth ~11 ticks of travel.
      const lean = Math.min(0.8, Math.hypot(x, z) / (climbTicks + 11) / CLIMB)
      const pitch = style === 'drop' ? Math.acos(lean) : 1.15
      await bot.look(Math.atan2(-x, -z), Math.min(1.5, pitch), true)
      if (bot.fireworkRocketDuration <= 0) { if (!(await rocket())) break }
      await ticks(1)
    }
    if (!bot.entity.elytraFlying) throw new Error('lost the glide while climbing')
  }

  // land: false leaves us in the air after a hit, for the next one off the Wind Burst.
  // hunt: in a fight, all of it low and toward him.
  async function elytraStrike(task, t, altitude, style = 'drop', { land = true, hunt = false, chain = 5 } = {}) {
    if (await toHotbar('mace') < 0) throw new Error('no mace')
    const torso = bot.inventory.slots[6]
    const oldChest = torso && torso.name !== 'elytra' ? torso.name : null
    if (torso?.name !== 'elytra') {
      const el = bot.inventory.items().find((i) => i.name === 'elytra')
      if (!el) throw new Error('no elytra')
      await bot.equip(el, 'torso')
    }
    mace.diving = true
    mace.watch = t
    bot.handBusy = true
    let result = null
    let recovery = null
    let home = bot.entity.position.clone()
    try {
      if (!hunt) await approach(task, t, 36 + (altitude - 20) / 0.75) // as far as the climb carries
      home = bot.entity.position.clone()
      for (let n = 1; ; n++) {
        result = null
        if (!bot.entity.elytraFlying) {
          await until(() => task.aborted || bot.entity.onGround, 20) // still in a hop
          await startGlide(task, hunt)
        }
        if (hunt) await rocketTo(task, t, 24)
        await climb(task, t, altitude, style)
        if (hunt) {
          result = await plunge(task, t)
          for (let k = 1; k < chain && result.struck && t.isValid && bot.health > 6; k++) {
            log('mace', `dive ${n}, hit ${k}: fall ${(result.fall ?? 0).toFixed(1)}`)
            let next = await again(task, t)
            // Not thrown up: with a rocket.
            if (!next && !task.aborted && !bot.entity.onGround && await breakOff(t.position)) { await climb(task, t, altitude, style); next = await plunge(task, t) }
            if (!next) break
            result = { ...next, struck: true, hits: k + (next.struck ? 1 : 0) }
            if (!next.struck) break
          }
          result.tries = n
          log('mace', `dive ${n}: ${result.reason}, ${result.hits ?? (result.struck ? 1 : 0)} hits, ${(bot.entity.position.y - t.position.y).toFixed(1)} above him, ${hd(bot.entity.position, t.position).toFixed(1)} away`)
          if (result.struck || task.aborted || bot.entity.onGround || !t.isValid || n >= 3 || !(await breakOff(t.position))) break
          continue
        }
        // Hold the sword from here: it charges on the way down, and the reflex
        // switches to the mace in the hit tick (attribute swap).
        const melee = bestMeleeSlot()
        if (melee >= 0) bot.setQuickBarSlot(melee)
        if (style === 'drop') {
          // Stop gliding at the top: the server's fall starts at ~0 here and
          // every block of the free fall counts. The reflex steers us in the air.
          glideToggle()
          await until(() => !bot.entity.elytraFlying, 6)
        } else {
          // Dive: glide level toward the target while the sword charges, then
          // dive once it is close enough for a steep (>= ~55 degree) dive. The
          // reflex aims at it every tick and stops the glide in the hit tick.
          const cd = bot.reflex.cooldown
          for (let i = 0; i < 80 && !task.aborted && bot.entity.elytraFlying; i++) {
            const me = bot.entity.position
            const h = me.y - t.position.y
            const d = hd(me, t.position)
            if ((cd?.ready?.() ?? true) && d <= Math.max(3, h * 0.7)) break
            await bot.look(Math.atan2(-(t.position.x - me.x), -(t.position.z - me.z)), d > h * 0.7 ? -0.05 : 0.15, true)
            await ticks(1)
          }
        }
        // Re-gliding and a rocket need ~6 ticks to stop a fall, so decide with
        // 9 ticks left: a sure-enough hit, or break off and climb again.
        const done = mace.arm(t, { mode: 'auto', timeoutTicks: 200, steer: style === 'drop', commit: { ticks: 9, miss: 2 } })
        done.then((r) => { result = r })
        while (!result && !task.aborted) {
          const me = bot.entity
          if (style !== 'drop') {
            if (!me.elytraFlying) steer(t)
            // Going to miss and too close to the ground: glide again and pull up.
            const above = me.position.y - mace.groundY(me.position, 16)
            if (me.velocity.y < -0.6 && above < Math.max(4, 3 * -me.velocity.y) && hd(t.position, me.position) > 2.5) { mace.disarm('pull up'); break }
          }
          await ticks(1)
        }
        if (!result) { mace.disarm('aborted'); result ??= { struck: false, reason: task.aborted ? 'aborted' : 'pull up' } }
        result.tries = n
        if (result.struck || task.aborted || bot.entity.onGround || !t.isValid) break
        if (n >= cfg.tries || !(await breakOff(home))) break
      }
      if (process.env.MACE_DEBUG) log('debug', `after strike: y ${bot.entity.position.y.toFixed(2)} gliding ${bot.entity.elytraFlying} fall ${mace.fall.toFixed(2)} ${JSON.stringify(result)}`)
      mace.diving = false
      if (land || !result?.struck) {
        await ticks(2)
        recovery = hunt ? await swoop(task, t) : await recover(task, home)
        await until(() => bot.entity.onGround || bot.entity.isInWater, 200)
      }
    } finally {
      mace.diving = false
      release()
      const melee = bestMeleeSlot()
      if (melee >= 0) bot.setQuickBarSlot(melee)
      bot.handBusy = false
      if (bot.entity.elytraFlying) glideToggle()
      if (cfg.restoreChest && oldChest) {
        const c = bot.inventory.items().find((i) => i.name === oldChest)
        if (c) await bot.equip(c, 'torso').catch(() => {})
      }
    }
    return { ...result, recovery }
  }

  A.register('elytra_strike', 'Elytra mace dive: take off (wind charge or jump), rocket up, dive at the target, stop gliding and smash in the hit tick, then recover with a level glide. Needs elytra, firework rockets and a mace. args: {target, altitude?=20, style?: drop|dive}. drop (default): stop gliding straight above it and free-fall; dive: steer a glide dive into it.',
    ({ target: name, altitude = cfg.altitude, style = cfg.elytraStyle, hunt = false }) => {
      const t = target(name)
      return A.startTask(`elytra_strike ${name}`, async (task) => {
        const r = await elytraStrike(task, t, Number(altitude), style, hunt ? { land: false, hunt: true } : {})
        stats.elytra++
        stats.results = [...stats.results, r].slice(-10)
        return JSON.stringify({ ...r, fall: +(r.fall ?? 0).toFixed(2) })
      })
    })

  A.register('set_mace', 'Tune the mace skill. args: {method?: auto|wind|pillar|drop|jump, altitude?, elytraStyle?: drop|dive, reach?, minFall?, pauseClutch?, hookCombat?, restoreChest?, tries?}. hookCombat=true lets the combat reflex pick the mace over the sword whenever a smash would beat the sword hit.',
    (a = {}) => {
      if (a.method) cfg.method = String(a.method)
      if (a.altitude !== undefined) cfg.altitude = Number(a.altitude)
      if (a.elytraStyle) cfg.elytraStyle = String(a.elytraStyle)
      if (a.restoreChest !== undefined) cfg.restoreChest = !!a.restoreChest
      if (a.tries !== undefined) cfg.tries = Number(a.tries)
      if (a.reach !== undefined) mace.cfg.reach = Number(a.reach)
      if (a.minFall !== undefined) mace.cfg.minFall = Number(a.minFall)
      if (a.pauseClutch !== undefined) mace.cfg.pauseClutch = !!a.pauseClutch
      if (a.hookCombat !== undefined) {
        const combat = bot.reflex.combat
        const on = !!a.hookCombat
        if (on && !cfg.hookCombat && typeof combat.chooseWeapon === 'function') {
          combatDefault = combat.chooseWeapon
          combat.chooseWeapon = maceWeaponChooser(bot, combatDefault.bind(combat))
        } else if (!on && cfg.hookCombat && combatDefault) {
          combat.chooseWeapon = combatDefault
          combatDefault = null
        }
        cfg.hookCombat = on
      }
      const out = { ...cfg, ...mace.cfg, stats: { ...stats, reflex: mace.stats } }
      log('mace', `settings ${JSON.stringify({ ...cfg, ...mace.cfg })}`)
      return out
    })
}

