// Until the DSH list catches up, the create result is the only record of
// the Session we just opened. Once listed, use DSH's blank flag.
export function agentSessionToReuse(list, latest, pending) {
  if (pending !== undefined && list.byId[pending] === undefined) return pending
  return latest !== undefined && list.byId[latest]?.blank === true ? latest : undefined
}

/**
 * Run one call per key at a time: a second caller while the first is in flight gets the
 * same promise instead of asking the host again (two clicks in one go made two
 * Sessions). The entry clears when the call settles, so the next click starts over.
 * @param {Map<string, Promise<unknown>>} map in-flight calls, by key
 * @param {string} key
 * @param {() => Promise<unknown>} run
 * @returns {Promise<unknown>}
 */
export function singleFlight(map, key, run) {
  const running = map.get(key)
  if (running !== undefined) return running
  const call = Promise.resolve().then(run)
  const tracked = call.finally(() => { if (map.get(key) === tracked) map.delete(key) })
  map.set(key, tracked)
  return tracked
}

/**
 * Track an in-flight agent-open call per Agent while allowing a newer click with
 * a different preferred session id to notify the host of its updated preference.
 * Each replacement request still shares the same host lookup and supersedes the
 * entry's tracked promise so later waiters observe the latest outcome.
 * @param {Map<string, { promise: Promise<unknown>, preferredId: string | undefined }>} map
 * @param {string} key
 * @param {string | undefined} preferredId
 * @param {(preferredId: string | undefined) => Promise<unknown>} run
 * @returns {Promise<unknown>}
 */
export function preferredFlight(map, key, preferredId, run) {
  const existing = map.get(key)
  if (existing !== undefined && (preferredId === undefined || preferredId === existing.preferredId)) {
    return existing.promise
  }
  const entry = existing ?? { promise: null, preferredId }
  entry.preferredId = preferredId
  const call = Promise.resolve().then(() => run(preferredId))
  const tracked = call.finally(() => {
    if (map.get(key) === entry && entry.promise === tracked) map.delete(key)
  })
  entry.promise = tracked
  map.set(key, entry)
  return tracked
}
