// Desktop computer-use bridge: floating indicator + tray rows, abortable cursor long-poll,
// OS idle-time sampling for foreground gate, and tray/indicator stop actions.
// Extracted from team-core/actions.js so desktop cold-start JS does not load the bridge
// until Computer Use is enabled or has an active lease/wait.
import { t } from './i18n.js'
import { lookOf } from './mark.js'
import { needsIdleSample } from './polling.js'

export function startComputerBridge({
  call,
  store,
  onStop,
  onAllowForeground,
  appComputer = globalThis.dsBotApp,
}) {
  if (!appComputer) return () => {}
  const { roster, computer } = store
  let stopped = false
  const cleanups = []

  if (typeof appComputer.computer === 'function') {
    const nameOf = id => roster.getSnapshot().byId[id]?.name ?? t('a Bot')
    const syncComputer = () => {
      if (stopped) return
      const live = computer.getSnapshot()
      const look = id => lookOf(roster.getSnapshot().byId[id])
      const rows = (live.leases ?? []).map(entry => ({
        botId: entry.botId,
        name: nameOf(entry.botId),
        app: entry.kind === 'foreground' ? t('In the foreground') : entry.appName,
        label: entry.kind === 'foreground' ? t('{name} · foreground', { name: nameOf(entry.botId) }) : `${nameOf(entry.botId)} · ${entry.appName}`,
        color: look(entry.botId).color,
        avatar: look(entry.botId).image,
      }))
      for (const [botId, entry] of Object.entries(live.bots ?? {})) {
        if (entry.waitingFor === 'user-idle') {
          rows.push({
            botId,
            waiting: true,
            name: nameOf(botId),
            app: t('waits for the computer'),
            label: t('{name} waits for the computer', { name: nameOf(botId) }),
            color: look(botId).color,
            avatar: look(botId).image,
          })
        }
      }
      appComputer.computer({
        rows,
        labels: { stop: t('Stop'), stopAll: t('Stop all'), letGo: t('Let it continue') },
      })
    }
    syncComputer()
    cleanups.push(computer.subscribe(syncComputer))
    cleanups.push(roster.subscribe(() => {
      const live = computer.getSnapshot()
      if ((live.leases?.length ?? 0) > 0 || Object.values(live.bots ?? {}).some(entry => entry?.waitingFor === 'user-idle')) {
        syncComputer()
      }
    }))
  }

  if (typeof appComputer.computerCursor === 'function') {
    let pollAbort = null
    let wakeEnabled = null
    let cancelPause = null
    const abortPoll = () => {
      if (pollAbort) { const ctrl = pollAbort; pollAbort = null; ctrl.abort() }
    }
    const waitEnabled = () => new Promise((resolve) => {
      if (stopped || roster.getSnapshot().computer?.enabled === true) { resolve(); return }
      wakeEnabled = resolve
    })
    const pause = ms => new Promise((resolve) => {
      if (stopped) { resolve(); return }
      const delay = setTimeout(() => {
        if (cancelPause === cancel) cancelPause = null
        resolve()
      }, ms)
      const cancel = () => {
        clearTimeout(delay)
        if (cancelPause === cancel) cancelPause = null
        resolve()
      }
      cancelPause = cancel
    })
    const notifyEnabled = () => {
      if (wakeEnabled) { const fn = wakeEnabled; wakeEnabled = null; fn() }
    }
    const offCursorRoster = roster.subscribe(() => {
      if (roster.getSnapshot().computer?.enabled === true) notifyEnabled()
      else abortPoll()
    })
    const runCursor = async () => {
      let after = 0
      while (!stopped) {
        if (roster.getSnapshot().computer?.enabled !== true) { await waitEnabled(); continue }
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null
        pollAbort = ctrl
        try {
          const reply = await call('computer-cursor-wait', { after }, ctrl?.signal)
          if (pollAbort === ctrl) pollAbort = null
          if (stopped || ctrl?.signal?.aborted) continue
          for (const event of reply?.events ?? []) {
            if (Number.isFinite(event.seq) && event.seq > after) after = event.seq
            if (Number.isFinite(event.t) && Number.isFinite(reply?.now) && reply.now - event.t > 3000) continue
            const botLook = lookOf(roster.getSnapshot().byId[event.botId])
            appComputer.computerCursor({ ...event, color: botLook.color, avatar: botLook.image })
          }
        } catch {
          if (pollAbort === ctrl) pollAbort = null
          if (stopped || ctrl?.signal?.aborted) continue
          if (roster.getSnapshot().computer?.enabled === true) await pause(2000)
        }
      }
    }
    void runCursor()
    cleanups.push(() => { abortPoll(); offCursorRoster(); notifyEnabled(); cancelPause?.() })
  }

  if (typeof appComputer.idleSeconds === 'function') {
    let idleTimer = 0
    let idleSeq = 0
    const shouldSampleIdle = () => {
      if (stopped) return false
      const current = roster.getSnapshot()
      return current.computer?.enabled === true
        && needsIdleSample(computer.getSnapshot(), current.computer)
    }
    const pushIdle = () => {
      if (!shouldSampleIdle()) return
      const seq = ++idleSeq
      void Promise.resolve(appComputer.idleSeconds()).then((idle) => {
        if (seq !== idleSeq || !shouldSampleIdle() || !Number.isFinite(idle)) return
        call('computer-user-active', { idleSeconds: idle }).catch(() => {})
      }).catch(() => {})
    }
    const syncIdle = () => {
      if (stopped) return
      const shouldSample = shouldSampleIdle()
      if (shouldSample && !idleTimer) {
        idleTimer = setInterval(pushIdle, 2000)
        pushIdle()
      } else if (!shouldSample && idleTimer) {
        idleSeq += 1
        clearInterval(idleTimer)
        idleTimer = 0
      }
    }
    syncIdle()
    const offIdleRoster = roster.subscribe(syncIdle)
    const offIdleComputer = computer.subscribe(syncIdle)
    cleanups.push(() => {
      offIdleRoster()
      offIdleComputer()
      idleSeq += 1
      if (idleTimer) {
        clearInterval(idleTimer)
        idleTimer = 0
      }
    })
  }

  if (typeof appComputer.onComputerAction === 'function') {
    const offAction = appComputer.onComputerAction(({ kind, botId }) => {
      if (kind === 'stop') void onStop?.(botId, false)
      else if (kind === 'stopall') void onStop?.(null, true)
      else if (kind === 'letgo') void onAllowForeground?.(botId)
    })
    if (typeof offAction === 'function') cleanups.push(offAction)
  }

  return () => {
    stopped = true
    for (const cleanup of cleanups) cleanup()
  }
}
