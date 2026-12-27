// Shared transcript-level failure-round registry for group chats.
// Kept outside transcript-grouping.js so Desktop App's lazy GroupReplies wrapper
// does not pull transcript-grouping into the eager ChatRows chunk.
import { useLayoutEffect, useRef, useState } from 'react'

let nextGroupFailureInstance = 0
const groupFailureRounds = new Map() // sessionId -> Map<instanceId, Map<botId, rank>>
const groupFailureListeners = new Map() // sessionId -> Map<instanceId, () => void>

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
  const aOpen = a.open === true ? 1 : 0
  const bOpen = b.open === true ? 1 : 0
  if (aOpen !== bOpen) return aOpen - bOpen
  if (a.time !== undefined && b.time !== undefined && a.time !== b.time) return a.time - b.time
  if (a.at !== b.at) return a.at - b.at
  // On a metadata-free cross-instance tie (e.g. an older page prepended later
  // without seq/range/time), keep the earlier-mounted instance as winner.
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

function notifyFailureListeners(sessionId, excludeInstanceId) {
  const listeners = groupFailureListeners.get(sessionId)
  if (!listeners) return
  for (const [id, fn] of [...listeners]) {
    if (id !== excludeInstanceId) fn()
  }
}

function syncFailureEntry(sessionId, instanceId, failureRanks) {
  if (!sessionId) return false
  let byInstance = groupFailureRounds.get(sessionId)
  const previous = byInstance?.get(instanceId)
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
    for (const [botId, rank] of failureRanks) stamped.set(botId, { ...rank, order: instanceId })
    byInstance.set(instanceId, stamped)
  } else if (byInstance) {
    byInstance.delete(instanceId)
    if (byInstance.size === 0) groupFailureRounds.delete(sessionId)
  }
  for (const botId of affected) {
    if (winningFailureInstance(sessionId, botId) !== before.get(botId)) return true
  }
  return false
}

export function useGroupFailureRanks(sessionId, failureRanks, { enabled = true } = {}) {
  const [instanceId] = useState(() => ++nextGroupFailureInstance)
  const [, setFailureRev] = useState(0)
  const prevSessionRef = useRef(undefined)
  const dirtySessionsRef = useRef(new Set())
  const activeRanks = enabled ? failureRanks : null
  const latestRanksRef = useRef(activeRanks)
  latestRanksRef.current = activeRanks

  if (prevSessionRef.current !== undefined && prevSessionRef.current !== sessionId) {
    if (syncFailureEntry(prevSessionRef.current, instanceId, null)) {
      dirtySessionsRef.current.add(prevSessionRef.current)
    }
  }
  prevSessionRef.current = sessionId
  // Register synchronously during render so sibling instances and initial renders
  // observe the authoritative winner before effects commit.
  if (syncFailureEntry(sessionId, instanceId, activeRanks)) {
    dirtySessionsRef.current.add(sessionId)
  }

  useLayoutEffect(() => {
    if (!sessionId) return undefined
    let listeners = groupFailureListeners.get(sessionId)
    if (!listeners) {
      listeners = new Map()
      groupFailureListeners.set(sessionId, listeners)
    }
    const bump = () => setFailureRev(v => v + 1)
    listeners.set(instanceId, bump)
    return () => {
      listeners.delete(instanceId)
      if (listeners.size === 0) groupFailureListeners.delete(sessionId)
    }
  }, [sessionId, instanceId])

  useLayoutEffect(() => {
    if (dirtySessionsRef.current.size === 0) return
    const dirty = [...dirtySessionsRef.current]
    dirtySessionsRef.current.clear()
    for (const key of dirty) notifyFailureListeners(key, instanceId)
  })

  useLayoutEffect(() => {
    if (syncFailureEntry(sessionId, instanceId, latestRanksRef.current)) {
      notifyFailureListeners(sessionId, instanceId)
    }
    return () => {
      if (syncFailureEntry(sessionId, instanceId, null)) {
        notifyFailureListeners(sessionId, instanceId)
      }
    }
  }, [sessionId, instanceId])

  return (botId) => {
    if (!enabled || !sessionId || !botId) return false
    return winningFailureInstance(sessionId, botId) === instanceId
  }
}
