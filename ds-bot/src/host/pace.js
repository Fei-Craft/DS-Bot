// The saved half of a Bot's own initiative (initiative.js): what `bot.pace` may hold.

// The messages that wake a Bot when nobody wrote: a turn of its own, and a return it set.
export const OWN_TIME = 'own-time'
export const COME_BACK = 'come-back'

// A saved record this module cannot read is dropped, not guessed at (store.js).
export function cleanPace(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const time = at => Number.isFinite(at) && at > 0
  const returnOf = entry => (entry !== null && typeof entry === 'object' && time(entry.at) && typeof entry.for === 'string' && entry.for !== ''
    ? { at: entry.at, for: entry.for, setAt: time(entry.setAt) ? entry.setAt : entry.at, ...(typeof entry.by === 'string' ? { by: entry.by } : {}), ...(entry.own === true ? { own: true } : {}), ...(entry.imOrigin ? { imOrigin: entry.imOrigin } : {}) }
    : undefined)
  const next = returnOf(value.next)
  const ids = list => (Array.isArray(list) ? list.filter(id => typeof id === 'string' && id !== '') : [])
  const begun = ids(value.begun)
  const held = Object.entries(value.held ?? {}).filter(([, preset]) => typeof preset === 'string' && preset !== '')
  const turnOf = (entry) => {
    if (entry === null || typeof entry !== 'object' || ![OWN_TIME, COME_BACK].includes(entry.kind)) return undefined
    if (typeof entry.exchangeId !== 'string' || !time(entry.at)) return undefined
    const back = returnOf(entry.back)
    return entry.back === undefined || back !== undefined ? { ...entry, ...(back ? { back } : {}) } : undefined
  }
  const turn = turnOf(value.turn)
  return {
    ...(time(value.userAt) ? { userAt: value.userAt } : {}),
    ...(value.owed === true ? { owed: true } : {}),
    ...(value.alone === true ? { alone: true } : {}),
    ...(begun.length > 0 ? { begun } : {}),
    ...(held.length > 0 ? { held: Object.fromEntries(held) } : {}),
    ...(value.imOrigin ? { imOrigin: value.imOrigin } : {}),
    ...(next ? { next } : {}),
    ...(turn ? { turn } : {}),
  }
}
