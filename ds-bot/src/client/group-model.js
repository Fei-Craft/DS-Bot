// The model picker of a group chat's member panel: one pick moves every member and the
// group's own Session together, and the Thinking level of the picked model then applies
// to all of them. `ModelMenu` draws the picker; this only decides what a pick writes.
import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isLocalRoute } from '../shared/agent-routes.js'
import { SwitchIcon } from './icons.js'
import { ModelMenu } from './model-menu.js'
import { resultLine, summaryLine } from './bot-model-batch.js'
import { planGroupModelChange, runGroupModelChange } from './group-model-batch.js'
import { t } from './i18n.js'

const matchesWrite = (owner, patch) => owner.model === patch.model
  && (patch.effort === undefined || (owner.effort ?? null) === patch.effort)
// A snapshot at or after the acknowledged write can already contain a superseding edit.
const pendingWrite = (owner, write, revision) => write != null && (
  Number.isSafeInteger(write.revision) ? !(revision >= write.revision) : !matchesWrite(owner, write.patch)
)
// A local-agent route is never a group's own pick (setRoomModel refuses one), so a legacy
// ref stored on the room is treated as unset instead of locking ModelMenu onto CLI models.
const sanitizeRoom = current => (isLocalRoute(current?.model) ? { ...current, model: undefined, effort: undefined } : current)

// What a run left behind, in one line: the members' tally, every member that failed with
// its reason, and the group's own Session, which is not a Bot and can fail on its own.
export function groupChangeLine(results) {
  const members = results.filter(entry => !entry.group)
  const parts = members.length > 0 ? [summaryLine(members)] : []
  for (const entry of members.filter(entry => entry.status === 'failed')) parts.push(`${entry.name}: ${resultLine(entry)}`)
  const own = results.find(entry => entry.group)
  if (own !== undefined) parts.push(t('This group: {result}', { result: resultLine(own) }))
  return parts.join(' · ')
}

// Active batches live per room and actions object (stable across panel mounts), so a
// picker that unmounts mid-batch and later remounts reattaches to the same serial queue
// and busy flag instead of starting a racing batch from scratch.
const batchesByActions = new WeakMap()
function makeBatch() {
  return {
    last: Promise.resolve(), running: 0,
    target: { epoch: 0, model: null },
    written: { room: null, bots: new Map() },
    lastResults: null,
    viewers: new Set(), runs: new Set(),
  }
}
function roomBatch(actions, roomId) {
  if (!actions || typeof actions !== 'object') return makeBatch()
  let rooms = batchesByActions.get(actions)
  if (!rooms) { rooms = new Map(); batchesByActions.set(actions, rooms) }
  let batch = rooms.get(roomId)
  if (!batch) {
    batch = makeBatch()
    rooms.set(roomId, batch)
  }
  return batch
}
function pruneBatchIfIdle(actions, roomId, batch) {
  if (batch.running !== 0 || batch.viewers.size !== 0) return
  batch.lastResults = null
  const rooms = actions && typeof actions === 'object' ? batchesByActions.get(actions) : undefined
  if (rooms?.get(roomId) === batch) rooms.delete(roomId)
}

export function GroupModelPicker({ room, members, roster, actions, onBusyChange }) {
  const batch = roomBatch(actions, room.id)
  const [busy, setBusy] = useState(batch.running > 0)
  const [pendingModel, setPendingModel] = useState(batch.target.model)
  const [results, setResults] = useState(batch.lastResults)
  const busyCb = useRef(onBusyChange)
  busyCb.current = onBusyChange
  useEffect(() => {
    busyCb.current?.(busy)
  }, [busy])
  const viewer = useRef(null)
  if (viewer.current === null) viewer.current = { setBusy, setPendingModel, setResults }
  else {
    viewer.current.setBusy = setBusy
    viewer.current.setPendingModel = setPendingModel
    viewer.current.setResults = setResults
  }
  const syncViewers = () => {
    const nextBusy = batch.running > 0
    const nextModel = batch.target.model
    const nextResults = batch.lastResults
    for (const entry of batch.viewers) {
      entry.setBusy(nextBusy)
      entry.setPendingModel(nextModel)
      entry.setResults(nextResults)
    }
  }
  useLayoutEffect(() => { batch.viewers.add(viewer.current) })
  useEffect(() => {
    // Re-attach if an idle cleanup (such as a StrictMode effect replay) pruned this entry.
    if (actions && typeof actions === 'object') {
      let rooms = batchesByActions.get(actions)
      if (!rooms) { rooms = new Map(); batchesByActions.set(actions, rooms) }
      if (!rooms.has(room.id)) rooms.set(room.id, batch)
    }
    batch.viewers.add(viewer.current)
    // Reconcile right after registering in case the in-flight batch finished between
    // initial render and commit.
    setBusy(batch.running > 0)
    setPendingModel(batch.target.model)
    setResults(batch.lastResults)
    return () => {
      batch.viewers.delete(viewer.current)
      // With no picker left on screen for this room, remaining unstarted member
      // writes must not run from frozen pre-unmount props; the loop still settles.
      if (batch.viewers.size === 0) for (const runState of batch.runs) runState.cancelled = true
      pruneBatchIfIdle(actions, room.id, batch)
    }
  }, [actions, room.id, batch])
  useEffect(() => () => { busyCb.current?.(false) }, [])
  const last = { get current() { return batch.last }, set current(v) { batch.last = v } }
  const running = { get current() { return batch.running }, set current(v) { batch.running = v } }
  const target = { get current() { return batch.target }, set current(v) { batch.target = v } }
  // The queue runs after the render that started it, and `EffortBar` calls its next pick in
  // the microtask its save settled in, before React commits a new render. A queued run
  // therefore reads the newest props here, plus what this picker already wrote to the host:
  // a pick that returns to a stop an earlier run moved away from is a change again.
  const latest = useRef({ room, members, roster, actions })
  const written = { get current() { return batch.written } }
  // A finished RPC can precede the React commit that carries its roster update.
  useLayoutEffect(() => {
    latest.current = { room, members, roster, actions }
    if (!pendingWrite(room, written.current.room, roster?.revision)) written.current.room = null
    const seen = new Set()
    for (const bot of members) {
      seen.add(bot.id)
      const write = written.current.bots.get(bot.id)
      if (!pendingWrite(bot, write, roster?.revision)) written.current.bots.delete(bot.id)
    }
    for (const id of written.current.bots.keys()) if (!seen.has(id)) written.current.bots.delete(id)
  })
  const overlay = (owner, write, revision) => pendingWrite(owner, write, revision) ? { ...owner, ...write.patch } : owner
  const withWrites = (room, members, revision) => ({
    own: sanitizeRoom(overlay(room, written.current.room, revision)),
    bots: members.map(bot => overlay(bot, written.current.bots.get(bot.id), revision)),
  })
  const readOnly = Boolean(roster?.readOnly)
  const apply = (ref, effort, expectedEpoch) => {
    if (readOnly || !ref) return Promise.resolve(false)
    const runState = { cancelled: false }
    batch.runs.add(runState)
    // A group chat's own Session is not a Bot, so update-bot cannot change its model. The
    // host call goes through the actions' generic passthrough: this picker loads with the
    // panel, and a named action would add its bytes to every cold start.
    const setRoomModel = async (roomId, model, level) => {
      const reply = await latest.current.actions.sideCall('room-model', { roomId, ref: model, ...(level === undefined ? {} : { effort: level }) })
      const applied = reply !== null && typeof reply === 'object' ? { model: typeof reply.ref === 'string' ? reply.ref : model, effort: reply.effort ?? null } : { model, effort: level }
      written.current.room = { patch: applied, revision: reply?.revision }
      return reply
    }
    const updateBot = async (id, patch, expected) => {
      const reply = await latest.current.actions.updateBot(id, patch, { withRevision: true, ...(expected ?? {}) })
      written.current.bots.set(id, { patch: { ...written.current.bots.get(id)?.patch, ...patch }, revision: reply?.revision })
      return reply
    }
    const latestMember = (id) => {
      const { members: people, roster: team } = latest.current
      const member = people.find(item => item.id === id)
      return member === undefined ? undefined : overlay(member, written.current.bots.get(id), team?.revision)
    }
    const run = last.current.then(() => {
      if (runState.cancelled) return null
      if (effort !== undefined && expectedEpoch !== undefined && target.current.epoch !== expectedEpoch) return null
      const { room: current, members: people, roster: team } = latest.current
      const { own, bots } = withWrites(current, people, team.revision)
      return runGroupModelChange({
        members: bots, room: own, ref, effort, models: team.models, updateBot, setRoomModel,
        latestMember, isCancelled: () => runState.cancelled,
      })
    })
    last.current = run.then(() => {}, () => {})
    running.current += 1
    syncViewers()
    return run.then((entries) => {
      if (entries === null) return false
      // Publish settled results only while a picker is still mounted so a remounted picker
      // shows partial/skipped outcomes instead of silently clearing the spinner, while a
      // closed drawer never retains a stale summary for later visits.
      batch.lastResults = batch.viewers.size > 0 ? entries : null
      syncViewers()
      if (runState.cancelled) return false
      // The knob follows the group's own Session, so anything short of a write there sends
      // the save back as a failure and lets `EffortBar` fall back to what it really runs on.
      const own = entries.find(entry => entry.group)
      if (own?.status === 'failed' || own?.status === 'skipped') throw new Error(resultLine(own))
    }, (error) => {
      latest.current.actions.reportError?.(error, 'group-model')
      throw error
    }).finally(() => {
      batch.runs.delete(runState)
      running.current -= 1
      if (running.current === 0) target.current.model = null
      pruneBatchIfIdle(actions, room.id, batch)
      syncViewers()
    })
  }
  const hasFailure = (results ?? []).some(entry => entry.status === 'failed')
  const { own, bots } = withWrites(room, members, roster?.revision)
  const modelChangePending = pendingModel !== null && pendingModel !== own.model
  const reapplyEffort = own.model !== undefined && planGroupModelChange(
    bots, own.model, roster?.models, own.effort ?? null,
  ).some(entry => entry.action === 'change')
  const leading = h(Fragment, null,
    busy
      ? h('span', { className: 'bt-model-spin bt-gm-spin', 'aria-hidden': true })
      : h('span', { className: 'bt-gm-ico', 'aria-hidden': true }, h(SwitchIcon)),
    own.model ? h('span', { className: 'bt-gm-scope' }, t('All')) : null)
  return h('div', { className: 'bt-gm' },
    h(ModelMenu, {
      bot: { id: room.id, name: room.name, model: own.model, effort: own.effort },
      roster, actions,
      // Keep the group menu enabled while a batch is running so model picks inside an
      // already-open menu queue onto `last.current` instead of closing and dropping.
      // Hide the old model's effort slider while a model switch is still pending.
      compact: true, disabled: readOnly, withEfforts: !modelChangePending,
      label: t("Change every member's model"),
      leading,
      onPick: (ref) => {
        if (readOnly || !ref) return
        const { room: currentRoom, roster: currentRoster } = latest.current
        const activeModel = target.current.model ?? sanitizeRoom(overlay(currentRoom, written.current.room, currentRoster?.revision)).model
        if (activeModel === ref) {
          // Re-clicking the already-active model mid-batch must not invalidate queued effort
          // runs or queue a redundant unchanged batch that overwrites their status.
          if (running.current > 0) return
          target.current = { ...target.current, model: ref }
        } else {
          target.current = { epoch: target.current.epoch + 1, model: ref }
        }
        syncViewers()
        apply(ref, undefined, target.current.epoch)?.catch(() => {})
      },
      onPickEffort: (effort) => {
        const { room: currentRoom, roster: currentRoster } = latest.current
        const currentModel = target.current.model ?? sanitizeRoom(overlay(currentRoom, written.current.room, currentRoster?.revision)).model
        if (!own.model || currentModel !== own.model) return Promise.resolve(false)
        return apply(own.model, effort === undefined ? null : effort, target.current.epoch)
      },
      reapplyEffort,
    }),
    results === null ? null : h('div', { className: 'bt-gm-status', role: 'status', 'data-tone': hasFailure ? 'danger' : undefined }, groupChangeLine(results)))
}

export const GROUP_MODEL_CSS = `
.bt-gm{display:flex;flex-direction:column;gap:6px;min-width:0;margin-bottom:8px}
.bt-gm .bt-model-trigger-compact{width:100%;height:36px;min-height:36px;padding:0 10px 0 11px;gap:8px;border:.5px solid var(--bt-line-2);border-radius:10px;background:var(--bt-card);box-sizing:border-box;transition:background-color .12s ease,border-color .12s ease,color .12s ease}
.bt-gm .bt-model-trigger-compact:hover:not(:disabled){background:var(--bt-hover)}
.bt-gm .bt-model-trigger-compact[aria-expanded=true]{background:var(--bt-active)}
.bt-gm .bt-model-trigger-compact:focus-visible{outline:none;border-color:var(--bt-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--bt-accent) 22%,transparent)}
.bt-gm .bt-model-trigger-compact .bt-model-name{flex:1 1 auto;font-size:13px;line-height:18px;font-weight:500}
.bt-gm .bt-model-trigger-compact[data-empty] .bt-model-name{color:var(--bt-ink-2);font-weight:400}
.bt-gm .bt-model-trigger-compact .bt-model-compact-effort{font-size:11px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
.bt-gm .bt-model-trigger-compact .bt-model-caret{width:12px;height:12px;color:var(--bt-ink-3)}
.bt-gm-ico{flex:none;width:15px;height:15px;display:inline-flex;align-items:center;justify-content:center;color:var(--bt-ink-3);transition:color .12s ease}
.bt-gm-ico svg{width:14px;height:14px}
.bt-gm .bt-model-trigger-compact:hover:not(:disabled) .bt-gm-ico,.bt-gm .bt-model-trigger-compact[aria-expanded=true] .bt-gm-ico{color:var(--bt-ink-2)}
.bt-gm-spin{width:14px;height:14px}
.bt-gm-scope{flex:none;font-size:11px;line-height:16px;font-weight:500;padding:0 5px;border-radius:4px;background:var(--bt-tag-bg);color:var(--bt-tag-ink);white-space:nowrap}
.bt-gm-status{font-size:12px;line-height:16px;color:var(--bt-ink-3);padding:0 2px;text-wrap:pretty;overflow-wrap:anywhere}
.bt-gm-status[data-tone=danger]{color:var(--bt-danger);background:color-mix(in srgb,var(--bt-danger) 8%,transparent);border-radius:8px;padding:6px 10px}
.bt-member-with-model .bt-member-row{min-height:40px}
.bt-member-with-model .bt-member-open{padding:6px 0 2px}
.bt-member-model{display:flex;align-items:center;min-width:0;margin-top:-2px;padding:0 8px 4px 44px}
.bt-member-model .bt-model-trigger-compact{flex:0 1 auto;width:auto;max-width:100%;min-height:28px;padding:2px 6px;gap:5px;border-radius:6px;background:transparent;color:var(--bt-ink-2);transition:background-color .12s ease,color .12s ease}
.bt-member-model .bt-model-trigger-compact:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-member-model .bt-model-trigger-compact[aria-expanded=true]{background:var(--bt-active);color:var(--bt-ink)}
.bt-member-model .bt-model-trigger-compact .bt-model-name{flex:0 1 auto;min-width:0;font-size:12px;line-height:16px;font-weight:400;color:inherit}
.bt-member-model .bt-model-trigger-compact[data-empty] .bt-model-name{color:var(--bt-ink-3)}
.bt-member-model .bt-model-trigger-compact[data-missing] .bt-model-name{color:var(--bt-danger)}
.bt-member-model .bt-model-trigger-compact .bt-model-compact-effort{font-size:11px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
.bt-member-model .bt-model-trigger-compact .bt-model-caret{width:11px;height:11px;opacity:.65}
.bt-member-model .bt-model-trigger-compact:hover:not(:disabled) .bt-model-caret,.bt-member-model .bt-model-trigger-compact[aria-expanded=true] .bt-model-caret{opacity:1;color:var(--bt-ink-2)}
.bt-member-model .bt-model-cli-logo{width:14px;height:14px;border-radius:4px}
`
