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
import { MaceReflex, maceWeaponChooser, attackDamageOf } from '../reflex/mace.js'
import { pillar } from '../lib/mobility/moves.js'

const { goals } = pathfinderPkg

export function install(bot, log) {
  const mace = new MaceReflex(bot, log)
  bot.reflex.mace = mace
  mace.pauseClutchWhileDiving()
  const A = bot.actions
  const cfg = { method: 'auto', altitude: 20, elytraStyle: 'drop', hookCombat: false, restoreChest: true }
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
    let s = hotbar((n) => n === name)
    if (s >= 0) return s
    const it = bot.inventory.items().find((i) => i.name === name)
    if (!it) return -1
    let free = -1
    for (let i = 0; i < 9; i++) if (!bot.inventory.slots[36 + i]) { free = i; break }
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
    bot.handBusy = true
    try {
      if (method === 'wind') {
        await approach(task, t, 1.8)
        if (!bot.entity.onGround) await until(() => bot.entity.onGround, 40)
        await windLaunch()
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
      const done = mace.arm(t, { mode, timeoutTicks: method === 'pillar' ? 120 : 80, minFall: method === 'jump' ? 0.05 : null })
      let result = null
      done.then((r) => { result = r })
      let n = 0
      while (!result && !task.aborted) {
        steer(t, method === 'pillar')
        if (process.env.MACE_DEBUG && n++ % 10 === 0) log('debug', `pos ${bot.entity.position} ground ${bot.entity.onGround} hd ${hd(bot.entity.position, t.position).toFixed(2)} t ${t.position} fwd ${bot.getControlState('forward')} sneak ${bot.getControlState('sneak')} fall ${mace.fall.toFixed(2)}`)
        await ticks(1)
      }
      if (!result) mace.disarm('aborted')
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

  A.register('mace_attack', 'Mace smash attack from a fall: wind charge up, pillar up, or strike while already falling; switches from the sword to the mace in the hit tick. Stun slam (axe then mace in one tick) on a raised shield. args: {target, method?: auto|wind|pillar|drop|jump, rounds?=1, stun?: auto|true|false}',
    ({ target: name, method = cfg.method, rounds = 1, stun = 'auto' }) => {
      const t = target(name)
      const st = stun === 'auto' ? undefined : stun === true || stun === 'true'
      return A.startTask(`mace_attack ${name}`, async (task) => {
        const out = []
        for (let i = 0; i < Number(rounds) && !task.aborted && t.isValid && Number(t.metadata?.[9] ?? 1) > 0; i++) {
          const m = pickMethod(method)
          const r = await smashOnce(task, t, m, st)
          stats.attacks++
          out.push({ method: m, ...r, fall: +(r.fall ?? 0).toFixed(2) })
          await until(() => bot.entity.onGround, 60)
        }
        stats.results = out.slice(-10)
        return JSON.stringify(out)
      })
    })

  // ---- elytra -------------------------------------------------------------
  const glideToggle = () => bot._client.write('entity_action', { entityId: bot.entity.id, actionId: 'start_fall_flying', jumpBoost: 0 })

  async function startGlide(task) {
    const s = await toHotbar('firework_rocket')
    if (s < 0) throw new Error('no firework rockets')
    // Off the ground first: wind charge if we have one, else a jump.
    if (bot.entity.onGround) {
      if (has('wind_charge')) await windLaunch()
      else { bot.setControlState('jump', true); await ticks(1); bot.setControlState('jump', false) }
    }
    await until(() => task.aborted || (bot.entity.velocity.y < 0 && !bot.entity.onGround), 30)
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
  async function recover(task) {
    const me = bot.entity
    const height = me.position.y - mace.groundY(me.position, 64)
    if (me.onGround || me.isInWater || height < 4) return 'no recovery needed'
    stats.recoveries++
    if (!me.elytraFlying) { try { await bot.elytraFly() } catch {} }
    if (!(await until(() => bot.entity.elytraFlying, 6))) return 'could not re-glide'
    await bot.look(me.yaw, 0.35, true) // pull up
    await until(() => task.aborted || bot.entity.velocity.y > -0.3, 30)
    // Spiral down so we stay over the fight, holding the sink near 0.4
    // blocks/tick: under 0.5 the server keeps our fall at 1, so landing is safe.
    let yaw = bot.entity.yaw
    for (let i = 0; i < 600 && !bot.entity.onGround && !bot.entity.isInWater && !task.aborted; i++) {
      if (!bot.entity.elytraFlying) { try { await bot.elytraFly() } catch {} }
      yaw += 0.2
      const vy = bot.entity.velocity.y
      await bot.look(yaw, vy < -0.45 ? 0.3 : vy > -0.35 ? -0.35 : 0, true)
      await ticks(1)
    }
    return 'glided down'
  }

  async function elytraStrike(task, t, altitude, style = 'drop') {
    if (await toHotbar('mace') < 0) throw new Error('no mace')
    const torso = bot.inventory.slots[6]
    const oldChest = torso && torso.name !== 'elytra' ? torso.name : null
    if (torso?.name !== 'elytra') {
      const el = bot.inventory.items().find((i) => i.name === 'elytra')
      if (!el) throw new Error('no elytra')
      await bot.equip(el, 'torso')
    }
    mace.diving = true
    bot.handBusy = true
    let result = null
    let recovery = null
    try {
      await approach(task, t, 3)
      await startGlide(task)
      // Climb with rockets: near-vertical for the drop style (little drift),
      // steep toward the target for the dive style.
      const goalY = t.position.y + altitude
      while (!task.aborted && bot.entity.position.y < goalY && bot.entity.elytraFlying) {
        const me = bot.entity.position
        const yaw = Math.atan2(-(t.position.x - me.x), -(t.position.z - me.z))
        await bot.look(yaw, style === 'drop' ? 1.4 : 1.15, true)
        if (bot.fireworkRocketDuration <= 0) { if (!(await rocket())) break }
        await ticks(1)
      }
      if (!bot.entity.elytraFlying) throw new Error('lost the glide while climbing')
      // Hold the sword from here: it charges on the way down, and the reflex
      // switches to the mace in the hit tick (attribute swap).
      const melee = bestMeleeSlot()
      if (melee >= 0) bot.setQuickBarSlot(melee)
      if (style === 'drop') {
        // Stop gliding at the top: the server's fall starts at ~0 here and
        // every block of the free fall counts. Air control steers us over it.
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
      if (process.env.MACE_DEBUG) log('debug', `top: y ${bot.entity.position.y.toFixed(2)} gliding ${bot.entity.elytraFlying} target valid ${t.isValid}`)
      const done = mace.arm(t, { mode: 'auto', timeoutTicks: 200 })
      done.then((r) => { result = r })
      while (!result && !task.aborted) {
        const me = bot.entity
        if (!me.elytraFlying) steer(t)
        // Going to miss and too close to the ground: glide again and pull up.
        // Leave ~3 ticks of drop to level out.
        const above = me.position.y - mace.groundY(me.position, 16)
        if (me.velocity.y < -0.6 && above < Math.max(4, 3 * -me.velocity.y) && hd(t.position, me.position) > 2.5) {
          mace.disarm('pull up')
          break
        }
        await ticks(1)
      }
      if (!result) result = { struck: false, reason: 'pull up' }
      if (process.env.MACE_DEBUG) log('debug', `after strike: y ${bot.entity.position.y.toFixed(2)} gliding ${bot.entity.elytraFlying} fall ${mace.fall.toFixed(2)} ${JSON.stringify(result)}`)
      mace.diving = false
      await ticks(2)
      recovery = await recover(task)
      await until(() => bot.entity.onGround || bot.entity.isInWater, 200)
    } finally {
      mace.diving = false
      release()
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
    ({ target: name, altitude = cfg.altitude, style = cfg.elytraStyle }) => {
      const t = target(name)
      return A.startTask(`elytra_strike ${name}`, async (task) => {
        const r = await elytraStrike(task, t, Number(altitude), style)
        stats.elytra++
        stats.results = [...stats.results, r].slice(-10)
        return JSON.stringify({ ...r, fall: +(r.fall ?? 0).toFixed(2) })
      })
    })

  A.register('set_mace', 'Tune the mace skill. args: {method?: auto|wind|pillar|drop|jump, altitude?, elytraStyle?: drop|dive, reach?, minFall?, pauseClutch?, hookCombat?, restoreChest?}. hookCombat=true lets the combat reflex pick the mace over the sword whenever a smash would beat the sword hit.',
    (a = {}) => {
      if (a.method) cfg.method = String(a.method)
      if (a.altitude !== undefined) cfg.altitude = Number(a.altitude)
      if (a.elytraStyle) cfg.elytraStyle = String(a.elytraStyle)
      if (a.restoreChest !== undefined) cfg.restoreChest = !!a.restoreChest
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

