// The model picker of a group chat's member panel: one pick moves every member and the
// group's own Session together, and the Thinking level of the picked model then applies
// to all of them. `ModelMenu` draws the picker; this only decides what a pick writes.
import { createElement as h, useState } from 'react'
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
  const readOnly = Boolean(roster?.readOnly)
  const apply = (ref, effort) => {
    if (busy || readOnly || !ref) return
    setBusy(true)
    // A group chat's own Session is not a Bot, so update-bot cannot change its model. The
    // host call goes through the actions' generic passthrough: this picker loads with the
    // panel, and a named action would add its bytes to every cold start.
    const setRoomModel = (roomId, model, level) => actions.sideCall('room-model', { roomId, ref: model, ...(level === undefined ? {} : { effort: level }) })
    void runGroupModelChange({ members, room, ref, effort, models: roster.models, updateBot: actions.updateBot, setRoomModel })
      .then(setResults, error => actions.reportError?.(error, 'group-model'))
      .finally(() => setBusy(false))
  }
  return h('div', { className: 'bt-gm' },
    h(ModelMenu, {
      bot: { id: room.id, name: room.name, model: room.model, effort: room.effort },
      roster, actions,
      compact: true, disabled: readOnly || busy,
      label: t("Change every member's model"),
      onPick: ref => apply(ref),
      onPickEffort: effort => apply(room.model, effort === undefined ? null : effort),
    }),
    results === null ? null : h('div', { className: 'bt-gm-status', role: 'status' }, groupChangeLine(results)))
}

export const GROUP_MODEL_CSS = `
.bt-gm{display:flex;flex-direction:column;gap:4px;min-width:0;margin-bottom:6px}
.bt-gm .bt-model-trigger-compact{width:100%}
.bt-gm .bt-model-trigger-compact .bt-model-name{flex:1 1 auto}
.bt-gm-status{font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-member-model{display:flex;min-width:0;padding:0 8px 6px 50px}
.bt-member-model .bt-model-trigger{flex:1 1 auto;width:100%;max-width:100%;min-height:28px}
`
