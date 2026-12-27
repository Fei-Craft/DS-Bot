// Shared transcript-level failure-round registry for group chats.
// Kept outside transcript-grouping.js so Desktop App's lazy GroupReplies wrapper
// does not pull transcript-grouping into the eager ChatRows chunk.
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

let nextGroupFailureOrder = 0
const groupFailureRounds = new Map() // sessionId -> Map<token, Map<botId, rank>>
const groupFailureVersions = new Map() // sessionId -> number
const groupFailureListeners = new Map() // sessionId -> Set<() => void>
const groupFailureLayoutListeners = new Map() // sessionId -> Map<token, () => void>

export function compareFailureRank(a, b) {
  const aPart = a.partTier ?? 1
  const bPart = b.partTier ?? 1
  if (aPart !== bPart) return aPart - bPart
  // Compare archived part-history position before part-local metadata (`roomSeq`,
  // `turn`, etc.) because turn numbers and per-session sequences reset in each part.
  if (a.partOrder !== undefined && b.partOrder !== undefined && a.partOrder !== b.partOrder) {
    return a.partOrder - b.partOrder
  }
  if (a.roomSeq !== undefined && b.roomSeq !== undefined && a.roomSeq !== b.roomSeq) return a.roomSeq - b.roomSeq
  if (a.rangeTo !== undefined && b.rangeTo !== undefined && a.rangeTo !== b.rangeTo) return a.rangeTo - b.rangeTo
  if (a.rangeFrom !== undefined && b.rangeFrom !== undefined && a.rangeFrom !== b.rangeFrom) return a.rangeFrom - b.rangeFrom
  if (a.callSeq !== undefined && b.callSeq !== undefined && a.callSeq !== b.callSeq) return a.callSeq - b.callSeq
  if (a.turn !== undefined && b.turn !== undefined && a.turn !== b.turn) return a.turn - b.turn
  // Compare wall-clock timestamps before `open` so an older inline GroupReplies
  // (range === undefined -> open: true) cannot outrank a newer ChatRows failure row.
  if (a.time !== undefined && b.time !== undefined && a.time !== b.time) return a.time - b.time
  const aOpen = a.open === true ? 1 : 0
  const bOpen = b.open === true ? 1 : 0
  if (aOpen !== bOpen) return aOpen - bOpen
  if (a.at !== b.at) return a.at - b.at
  // On a metadata-free cross-instance tie (e.g. an older page prepended later
  // without seq/range/time), keep the earlier-committed instance as winner.
  return b.order - a.order
}

function winningFailureInstance(sessionId, botId) {
  const byInstance = groupFailureRounds.get(sessionId)
  if (!byInstance) return undefined
  let bestId
  let bestRank
  for (const [id, bots] of byInstance) {
    const rank = bots.get(botId)
    if (rank === undefined) continue
    if (bestRank === undefined || compareFailureRank(rank, bestRank) > 0) {
      bestId = id
      bestRank = rank
    }
  }
  return bestId
}

function snapshotWinners(sessionId, botIds) {
  const winners = new Map()
  for (const botId of botIds) winners.set(botId, winningFailureInstance(sessionId, botId))
  return winners
}

function notifyFailureListeners(sessionId, excludeToken) {
  groupFailureVersions.set(sessionId, (groupFailureVersions.get(sessionId) ?? 0) + 1)
  const layoutListeners = groupFailureLayoutListeners.get(sessionId)
  if (layoutListeners) {
    for (const [id, fn] of [...layoutListeners]) {
      if (id !== excludeToken) fn()
    }
  }
  const storeListeners = groupFailureListeners.get(sessionId)
  if (storeListeners) {
    for (const fn of [...storeListeners]) fn()
  }
}

function syncFailureEntry(sessionId, token, order, failureRanks) {
  if (!sessionId) return false
  let byInstance = groupFailureRounds.get(sessionId)
  const previous = byInstance?.get(token)
  const nextSize = failureRanks?.size ?? 0
  if (previous === undefined && nextSize === 0) return false
  const affected = new Set([...(previous?.keys() ?? []), ...(failureRanks?.keys() ?? [])])
  const before = snapshotWinners(sessionId, affected)
  if (nextSize > 0) {
    if (!byInstance) {
      byInstance = new Map()
      groupFailureRounds.set(sessionId, byInstance)
    }
    const stamped = new Map()
    for (const [botId, rank] of failureRanks) stamped.set(botId, { ...rank, order })
    byInstance.set(token, stamped)
  } else if (byInstance) {
    byInstance.delete(token)
    if (byInstance.size === 0) groupFailureRounds.delete(sessionId)
  }
  for (const botId of affected) {
    if (winningFailureInstance(sessionId, botId) !== before.get(botId)) return true
  }
  return false
}

export function useGroupFailureRanks(sessionId, failureRanks, { enabled = true } = {}) {
  const tokenRef = useRef(null)
  if (tokenRef.current === null) tokenRef.current = Symbol('group-failure')
  const token = tokenRef.current
  // Order is allocated only when the instance commits in useLayoutEffect so
  // aborted/suspended renders never mutate module state or leak ghost winners.
  const orderRef = useRef(null)
  const [, setFailureRev] = useState(0)
  const activeRanks = enabled ? failureRanks : null
  const latestRanksRef = useRef(activeRanks)
  latestRanksRef.current = activeRanks

  const subscribe = useCallback((listener) => {
    if (!enabled || !sessionId) return () => {}
    let listeners = groupFailureListeners.get(sessionId)
    if (!listeners) {
      listeners = new Set()
      groupFailureListeners.set(sessionId, listeners)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) groupFailureListeners.delete(sessionId)
    }
  }, [enabled, sessionId])

  const getSnapshot = useCallback(() => {
    if (!enabled || !sessionId) return 0
    return groupFailureVersions.get(sessionId) ?? 0
  }, [enabled, sessionId])

  const renderedVersion = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const renderedVersionRef = useRef(renderedVersion)
  renderedVersionRef.current = renderedVersion

  useLayoutEffect(() => {
    if (!sessionId) return undefined
    let listeners = groupFailureLayoutListeners.get(sessionId)
    if (!listeners) {
      listeners = new Map()
      groupFailureLayoutListeners.set(sessionId, listeners)
    }
    const bump = () => setFailureRev(v => v + 1)
    listeners.set(token, bump)
    return () => {
      listeners.delete(token)
      if (listeners.size === 0) groupFailureLayoutListeners.delete(sessionId)
    }
  }, [sessionId, token])

  useLayoutEffect(() => {
    if (!sessionId) return undefined
    if (orderRef.current === null) orderRef.current = ++nextGroupFailureOrder
    const order = orderRef.current
    return () => {
      orderRef.current = null
      if (syncFailureEntry(sessionId, token, order, null)) {
        notifyFailureListeners(sessionId, token)
      }
    }
  }, [sessionId, token])

  useLayoutEffect(() => {
    if (!sessionId || orderRef.current === null) return
    const versionBefore = groupFailureVersions.get(sessionId) ?? 0
    if (syncFailureEntry(sessionId, token, orderRef.current, activeRanks)) {
      notifyFailureListeners(sessionId, token)
    }
    if (enabled && versionBefore !== renderedVersionRef.current) {
      setFailureRev(v => v + 1)
    }
  }, [sessionId, token, enabled, activeRanks])

  return (botId) => {
    if (!enabled || !sessionId || !botId) return false
    const ownRank = activeRanks?.get(botId)
    if (ownRank === undefined) return false
    const byInstance = groupFailureRounds.get(sessionId)
    const selfCandidate = { ...ownRank, order: orderRef.current ?? Number.MAX_SAFE_INTEGER }
    if (byInstance) {
      for (const [id, bots] of byInstance) {
        if (id === token) continue
        const otherRank = bots.get(botId)
        if (otherRank === undefined) continue
        if (compareFailureRank(otherRank, selfCandidate) > 0) return false
      }
    }
    return true
  }
}
