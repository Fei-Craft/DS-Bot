// The model picker of a group chat's member panel: one pick moves every member and the
// group's own Session together, and the Thinking level of the picked model then applies
// to all of them. `ModelMenu` draws the picker; this only decides what a pick writes.
import { createElement as h, useRef, useState } from 'react'
import { ModelMenu } from './model-menu.js'
import { resultLine, summaryLine } from './bot-model-batch.js'
import { runGroupModelChange } from './group-model-batch.js'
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
  const readOnly = Boolean(roster?.readOnly)
  const apply = (ref, effort) => {
    if (readOnly || !ref) return undefined
    // A group chat's own Session is not a Bot, so update-bot cannot change its model. The
    // host call goes through the actions' generic passthrough: this picker loads with the
    // panel, and a named action would add its bytes to every cold start.
    const setRoomModel = (roomId, model, level) => actions.sideCall('room-model', { roomId, ref: model, ...(level === undefined ? {} : { effort: level }) })
    const run = last.current.then(() => runGroupModelChange({ members, room, ref, effort, models: roster.models, updateBot: actions.updateBot, setRoomModel }))
    last.current = run.then(() => {}, () => {})
    running.current += 1
    setBusy(true)
    return run.then((entries) => {
      setResults(entries)
      // The knob follows the group's own Session, so only its refusal sends the save back
      // as a failure and lets `EffortBar` fall back to what the group really runs on.
      const own = entries.find(entry => entry.group)
      if (own?.status === 'failed') throw new Error(own.message ?? 'The group chat was not changed')
    }, (error) => {
      actions.reportError?.(error, 'group-model')
      throw error
    }).finally(() => {
      running.current -= 1
      if (running.current === 0) setBusy(false)
    })
  }
  return h('div', { className: 'bt-gm' },
    // Once the group runs on a model the trigger shows only that model's name, so the
    // meaning of a pick stays on screen above it.
    room.model ? h('div', { className: 'bt-gm-hint' }, t("Change every member's model")) : null,
    h(ModelMenu, {
      bot: { id: room.id, name: room.name, model: room.model, effort: room.effort },
      roster, actions,
      compact: true, disabled: readOnly || busy,
      label: t("Change every member's model"),
      onPick: (ref) => { apply(ref)?.catch(() => {}) },
      onPickEffort: effort => apply(room.model, effort === undefined ? null : effort),
    }),
    results === null ? null : h('div', { className: 'bt-gm-status', role: 'status' }, groupChangeLine(results)))
}

export const GROUP_MODEL_CSS = `
.bt-gm{display:flex;flex-direction:column;gap:4px;min-width:0;margin-bottom:6px}
.bt-gm-hint{font-size:11px;line-height:14px;color:var(--bt-ink-3)}
.bt-gm .bt-model-trigger-compact{width:100%}
.bt-gm .bt-model-trigger-compact .bt-model-name{flex:1 1 auto}
.bt-gm-status{font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-member-model{display:flex;min-width:0;padding:0 8px 6px 50px}
.bt-member-model .bt-model-trigger{flex:1 1 auto;width:100%;max-width:100%;min-height:28px}
`
