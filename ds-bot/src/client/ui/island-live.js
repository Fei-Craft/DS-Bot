// Persistent pre-mounted live-region primitives and transient capsule notice for DynamicIsland.
// Kept in a lightweight module so desktop cold-start can pre-mount IslandLiveProvider /
// IslandLiveNodes and IslandNotice eagerly while lazily loading DynamicIsland / IslandPod.
import { createContext, createElement as h, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

export const IslandLiveContext = /* @__PURE__ */ createContext(null)
const POLITE_THROTTLE_MS = 1000

function pickLiveEntry(entries, politeness, onlyUnannounced = false) {
  let best = null
  for (const e of entries.values()) {
    if (e.politeness === politeness && e.text && (!onlyUnannounced || !e.announced) && (!best || e.priority > best.priority || (e.priority === best.priority && e.seq > best.seq))) {
      best = e
    }
  }
  return best
}

// Transient horizontal stretch notice inside the main capsule (e.g. "Memory updated").
// Measures its real scrollWidth so the capsule's spring runs between true widths.
export function IslandNotice({ shown, icon = null, label, live = 'polite', livePriority = 2, liveChannel = null, ariaHidden = false, className = '' }) {
  const inner = useRef(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    if (shown) setWidth(inner.current?.scrollWidth ?? 0)
  }, [label, shown])
  const liveRole = live === 'assertive' ? 'alert' : live === 'polite' ? 'status' : undefined
  const ctxChannel = useContext(IslandLiveContext)
  const channel = liveChannel ?? ctxChannel
  const noticeTokenRef = useRef(null)
  if (!noticeTokenRef.current) noticeTokenRef.current = Symbol('island-notice')
  const liveText = shown ? String(label ?? '') : ''
  useEffect(() => {
    if (!channel) return undefined
    const token = noticeTokenRef.current
    if (!liveRole || !liveText) {
      channel.clear(token)
      return undefined
    }
    channel.report(token, live, liveText, livePriority)
    return undefined
  }, [channel, liveRole, live, liveText, livePriority])
  useEffect(() => () => {
    channel?.clear(noticeTokenRef.current)
  }, [channel])
  const pill = h('span', {
    className: className ? `bt-pill-mem ${className}` : 'bt-pill-mem',
    'aria-hidden': ariaHidden || liveRole || !shown ? true : undefined,
    style: { '--bt-mem-w': `${width}px` },
  },
  h('span', { className: 'bt-pill-mem-in', ref: inner },
    icon ? h('span', { className: 'bt-pill-mem-ico', 'aria-hidden': true }, icon) : null,
    label))
  // When a pre-mounted IslandLiveNodes channel is available, route announcements there
  // instead of mounting a role="status" node inside an interactive <button>.
  if (channel || !liveRole) return pill
  return h(Fragment, null,
    pill,
    h('span', { className: 'bt-sr', role: liveRole, 'aria-live': live, 'aria-atomic': 'true' }, liveText))
}

export function useIslandLiveRegion() {
  const entriesRef = useRef(new Map())
  const seqRef = useRef(0)
  const metaRef = useRef({ lastAt: 0, timer: null, displayedPoliteToken: null })
  const [liveState, setLiveState] = useState({ polite: '', assertive: '' })
  const clearTimer = () => {
    if (metaRef.current.timer) {
      clearTimeout(metaRef.current.timer)
      metaRef.current.timer = null
    }
  }
  useEffect(() => clearTimer, [])
  const channel = useMemo(() => {
    const setText = (politeness, text) => setLiveState(cur => (cur[politeness] === text ? cur : { ...cur, [politeness]: text }))
    const setPoliteAnnouncement = (text) => setLiveState((cur) => {
      if (!text) return cur.polite === '' ? cur : { ...cur, polite: '' }
      const next = cur.polite === text ? `${text}\u200B` : text
      return { ...cur, polite: next }
    })
    const commit = (politeness) => {
      if (politeness === 'polite') {
        const best = pickLiveEntry(entriesRef.current, 'polite', true)
        if (!best) {
          if (!pickLiveEntry(entriesRef.current, 'polite')) {
            metaRef.current.displayedPoliteToken = null
            setText('polite', '')
          }
          return ''
        }
        best.announced = true
        metaRef.current.displayedPoliteToken = best.token
        setPoliteAnnouncement(best.text)
        return best.text
      }
      const best = pickLiveEntry(entriesRef.current, politeness)
      const next = best?.text ?? ''
      setText(politeness, next)
      return next
    }
    const schedulePolite = () => {
      const meta = metaRef.current
      if (!pickLiveEntry(entriesRef.current, 'polite')) {
        clearTimer()
        meta.lastAt = 0
        meta.displayedPoliteToken = null
        setText('polite', '')
        return
      }
      if (!pickLiveEntry(entriesRef.current, 'polite', true)) {
        clearTimer()
        return
      }
      const now = Date.now()
      const elapsed = now - meta.lastAt
      if (meta.lastAt === 0 || elapsed >= POLITE_THROTTLE_MS) {
        clearTimer()
        if (commit('polite')) {
          meta.lastAt = now
          if (pickLiveEntry(entriesRef.current, 'polite', true)) schedulePolite()
        }
        return
      }
      if (!meta.timer) {
        meta.timer = setTimeout(() => {
          meta.timer = null
          if (commit('polite')) {
            meta.lastAt = Date.now()
            if (pickLiveEntry(entriesRef.current, 'polite', true)) schedulePolite()
          } else if (!pickLiveEntry(entriesRef.current, 'polite')) {
            meta.lastAt = 0
          }
        }, POLITE_THROTTLE_MS - elapsed)
      }
    }
    const settleClearedPolite = (token) => {
      const meta = metaRef.current
      clearTimer()
      const unannounced = pickLiveEntry(entriesRef.current, 'polite', true)
      const wasDisplayed = meta.displayedPoliteToken === token
      if (unannounced) {
        if (wasDisplayed) {
          unannounced.announced = true
          meta.displayedPoliteToken = unannounced.token
          meta.lastAt = Date.now()
          setPoliteAnnouncement(unannounced.text)
          if (pickLiveEntry(entriesRef.current, 'polite', true)) schedulePolite()
        } else {
          schedulePolite()
        }
        return
      }
      if (!pickLiveEntry(entriesRef.current, 'polite')) {
        meta.lastAt = 0
        meta.displayedPoliteToken = null
        setText('polite', '')
        return
      }
      if (wasDisplayed) {
        meta.displayedPoliteToken = null
        setText('polite', '')
      }
    }
    return {
      report(token, politeness, text, priority = 0) {
        if (politeness !== 'polite' && politeness !== 'assertive') { this.clear(token); return }
        const prev = entriesRef.current.get(token)
        if (prev && prev.politeness === politeness && prev.text === text && prev.priority === priority) return
        entriesRef.current.set(token, { token, politeness, text, priority, seq: ++seqRef.current, announced: false })
        if (prev && prev.politeness !== politeness) {
          if (prev.politeness === 'polite') settleClearedPolite(token)
          else commit('assertive')
        }
        if (politeness === 'assertive') commit('assertive')
        else schedulePolite()
      },
      clear(token) {
        const prev = entriesRef.current.get(token)
        if (!prev) return
        entriesRef.current.delete(token)
        if (prev.politeness === 'assertive') { commit('assertive'); return }
        settleClearedPolite(token)
      },
    }
  }, [])
  return { channel, polite: liveState.polite, assertive: liveState.assertive }
}

export function IslandLiveNodes({ polite, assertive }) {
  return h(Fragment, null,
    h('span', { className: 'bt-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true', 'data-bt-island-live': 'polite' }, polite),
    h('span', { className: 'bt-sr', role: 'alert', 'aria-live': 'assertive', 'aria-atomic': 'true', 'data-bt-island-live': 'assertive' }, assertive))
}

export function IslandLiveScope({ channel, children }) {
  return h(IslandLiveContext.Provider, { value: channel }, children)
}

// Persistent pre-mounted live region host for DynamicIsland pods so screen readers
// reliably announce the initial message when a conditional pod mounts for the first time.
export function IslandLiveProvider({ children }) {
  const ownLive = useIslandLiveRegion()
  return h(IslandLiveContext.Provider, { value: ownLive.channel },
    children,
    h(IslandLiveNodes, { polite: ownLive.polite, assertive: ownLive.assertive }))
}
