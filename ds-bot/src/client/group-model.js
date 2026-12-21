// The model picker of a group chat's member panel: one pick moves every member and the
// group's own Session together, and the Thinking level of the picked model then applies
// to all of them. `ModelMenu` draws the picker; this only decides what a pick writes.
import { createElement as h, Fragment, useRef, useState } from 'react'
import { SwitchIcon } from './icons.js'
import { ModelMenu } from './model-menu.js'
import { resultLine, summaryLine } from './bot-model-batch.js'
import { planGroupModelChange, runGroupModelChange } from './group-model-batch.js'
import { t } from './i18n.js'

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

export function GroupModelPicker({ room, members, roster, actions }) {
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState(null)
  // One run at a time and none dropped: `EffortBar` hands back the save it started and queues
  // its next stop behind it, so a pick that lands mid-run follows the run before it.
  const last = useRef(Promise.resolve())
  const running = useRef(0)
  // The queue runs after the render that started it, and `EffortBar` calls its next pick in
  // the microtask its save settled in, before React commits a new render. A queued run
  // therefore reads the newest props here, plus what this picker already wrote to the host:
  // a pick that returns to a stop an earlier run moved away from is a change again.
  const latest = useRef({ room, members, roster, actions })
  latest.current = { room, members, roster, actions }
  const written = useRef({ room: null, bots: new Map() })
  const drained = useRef(false)
  // A render that follows the last run carries the host's answers, so the overlay can go.
  if (drained.current && running.current === 0) {
    drained.current = false
    written.current = { room: null, bots: new Map() }
  }
  const readOnly = Boolean(roster?.readOnly)
  const apply = (ref, effort) => {
    if (readOnly || !ref) return undefined
    // A group chat's own Session is not a Bot, so update-bot cannot change its model. The
    // host call goes through the actions' generic passthrough: this picker loads with the
    // panel, and a named action would add its bytes to every cold start.
    const setRoomModel = async (roomId, model, level) => {
      const reply = await latest.current.actions.sideCall('room-model', { roomId, ref: model, ...(level === undefined ? {} : { effort: level }) })
      const applied = reply !== null && typeof reply === 'object' ? { model: typeof reply.ref === 'string' ? reply.ref : model, effort: reply.effort ?? null } : { model, effort: level }
      written.current.room = applied
      return reply
    }
    const updateBot = async (id, patch) => {
      const reply = await latest.current.actions.updateBot(id, patch)
      written.current.bots.set(id, { ...(written.current.bots.get(id) ?? {}), ...patch })
      return reply
    }
    const run = last.current.then(() => {
      const { room: current, members: people, roster: team } = latest.current
      const own = written.current.room === null ? current : { ...current, ...written.current.room }
      const bots = people.map(bot => (written.current.bots.has(bot.id) ? { ...bot, ...written.current.bots.get(bot.id) } : bot))
      return runGroupModelChange({ members: bots, room: own, ref, effort, models: team.models, updateBot, setRoomModel })
    })
    last.current = run.then(() => {}, () => {})
    running.current += 1
    setBusy(true)
    return run.then((entries) => {
      setResults(entries)
      // The knob follows the group's own Session, so anything short of a write there sends
      // the save back as a failure and lets `EffortBar` fall back to what it really runs on.
      const own = entries.find(entry => entry.group)
      if (own?.status === 'failed' || own?.status === 'skipped') throw new Error(resultLine(own))
    }, (error) => {
      latest.current.actions.reportError?.(error, 'group-model')
      throw error
    }).finally(() => {
      running.current -= 1
      if (running.current === 0) {
        drained.current = true
        setBusy(false)
      }
    })
  }
  const hasFailure = (results ?? []).some(entry => entry.status === 'failed')
  const effort = room.effort ?? null
  const reapplyEffort = room.model !== undefined && planGroupModelChange(
    members.filter(bot => (bot.effort ?? null) !== effort), room.model, roster?.models, effort,
  ).some(entry => entry.action === 'change')
  const leading = h(Fragment, null,
    busy
      ? h('span', { className: 'bt-model-spin bt-gm-spin', 'aria-hidden': true })
      : h('span', { className: 'bt-gm-ico', 'aria-hidden': true }, h(SwitchIcon)),
    room.model ? h('span', { className: 'bt-gm-scope' }, t('All')) : null)
  return h('div', { className: 'bt-gm' },
    h(ModelMenu, {
      bot: { id: room.id, name: room.name, model: room.model, effort: room.effort },
      roster, actions,
      compact: true, disabled: readOnly || busy,
      label: t("Change every member's model"),
      leading,
      onPick: (ref) => { apply(ref)?.catch(() => {}) },
      onPickEffort: effort => apply(room.model, effort === undefined ? null : effort),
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
