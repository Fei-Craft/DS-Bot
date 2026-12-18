import { createElement as h, useEffect, useState } from 'react'
import { call } from './api.js'
import { Elapsed } from './cells.js'
import { t } from './i18n.js'
import { BotMark } from './mark.js'
import { MemberApprovals, StopMemberWork, useMemberWork } from './member-status.js'
import { dayLabel, elapsedLabel } from './text.js'
import { Dialog } from './ui/dialog.js'

const STATUS = {
  starting: 'Starting', running: 'Running', approval: 'Waiting for your approval',
  input: 'Waiting for your answer', waiting: 'Waiting', blocked: 'Blocked',
  done: 'Done', stopped: 'Stopped', failed: 'Failed', ended: 'Ended',
}
const TOOL_STATUS = { running: 'Running', done: 'Done', failed: 'Failed', ended: 'Ended' }
const LIVE = new Set(['starting', 'running', 'approval', 'input', 'waiting', 'blocked'])

const statusTone = (status) => {
  if (status === 'running' || status === 'starting') return 'live'
  if (status === 'approval' || status === 'input' || status === 'waiting' || status === 'blocked') return 'warn'
  if (status === 'failed') return 'danger'
  return 'muted'
}

const toolTone = (status) => {
  if (status === 'running') return 'live'
  if (status === 'done') return 'done'
  if (status === 'failed') return 'danger'
  return 'muted'
}

function ActivitySection({ title, text, tone }) {
  return text ? h('section', { className: 'bt-group-activity-sec' },
    h('h3', { className: 'bt-group-activity-label' }, title),
    h('p', { className: 'bt-group-activity-box', 'data-tone': tone }, text)) : null
}

export function GroupActivityDialog({ selection, room, bot, actions, useWork, useComputer, readOnly }) {
  const [snapshot, setSnapshot] = useState(null)
  const [error, setError] = useState(null)
  const { entries } = useMemberWork(room, useWork, useComputer)
  const { roomId, botId, since, switching } = selection
  const entry = entries.find(item => item.id === botId)
  useEffect(() => {
    const controller = new AbortController()
    let timer
    let handle
    const load = async () => {
      try {
        const next = await call('session-page', { groupActivity: { roomId, botId, since, switching, handle } }, controller.signal)
        if (controller.signal.aborted) return
        handle = next.handle
        setSnapshot(next)
        setError(null)
        if (!LIVE.has(next.status)) return
      } catch (failure) {
        if (controller.signal.aborted) return
        setError(failure.message)
        if (failure.code === 'bot/not-found' || failure.code === 'bot/refused') return
      }
      timer = setTimeout(load, document.hidden ? 8000 : 1500)
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [selection])
  const close = actions.closeGroupActivity
  const canAct = !error && !readOnly
  const pinned = { roomId, botId, handle: snapshot?.handle }
  const scopedActions = {
    ...actions,
    stopMemberWork: () => call('session-group-activity-stop', pinned),
    answerApproval: (id, choice) => call('session-group-activity-answer', { ...pinned, id, choice }),
  }
  const approvals = canAct && snapshot?.status === 'approval' && entry?.state === 'ask'
    ? entry.approvals.filter(item => snapshot.approvalIds.includes(item.id)).map(item => ({ ...item, alwaysAllow: undefined }))
    : []
  const rows = snapshot?.rows ?? []
  const started = snapshot?.startedAt
  const finished = snapshot?.finishedAt
  const tone = snapshot ? statusTone(snapshot.status) : 'muted'
  const isLive = snapshot ? LIVE.has(snapshot.status) : false
  const markState = snapshot?.status === 'approval' || snapshot?.status === 'input'
    ? 'alert'
    : snapshot?.status === 'failed'
      ? 'failed'
      : isLive
        ? 'working'
        : 'idle'
  const durationNode = Number.isFinite(finished) && Number.isFinite(started)
    ? h('span', { className: 'bt-group-activity-dur' }, elapsedLabel(Math.max(0, finished - started)))
    : Number.isFinite(started)
      ? h(Elapsed, { at: started, dot: false, className: 'bt-group-activity-dur' })
      : null
  return h(Dialog, {
    label: t('View {name}’s group activity', { name: bot.name }),
    title: h('span', { className: 'bt-group-activity-title' },
      h(BotMark, { bot, size: 24, state: markState, live: isLive }),
      h('span', { className: 'bt-group-activity-name' }, t('Activity for {name}', { name: bot.name }))),
    className: 'bt-group-activity-dialog',
    onClose: close,
    focusTrap: true,
    size: 'md',
    footer: [
      canAct && snapshot?.canStop ? h(StopMemberWork, { key: 'stop', room, bot, entry: { here: true, state: 'work' }, actions: scopedActions }) : null,
      h('button', { key: 'chat', type: 'button', className: 'bt-soft bt-group-activity-chat', onClick: () => { close(); actions.openSession(bot.id) } },
        t("Open {name}'s chat", { name: bot.name })),
    ],
  },
  h('div', { className: 'bt-group-activity-meta' },
    h('span', { className: 'bt-group-activity-badge', 'data-tone': tone, role: 'status' },
      h('span', { className: 'bt-group-activity-dot', 'data-tone': tone, 'aria-hidden': true }),
      snapshot ? t(STATUS[snapshot.status] ?? snapshot.status) : t('Loading…')),
    h('span', { className: 'bt-group-activity-room', title: room.name }, room.name),
    Number.isFinite(started) || durationNode
      ? h('span', { className: 'bt-group-activity-when' },
        Number.isFinite(started) ? h('time', { dateTime: new Date(started).toISOString() }, dayLabel(started)) : null,
        Number.isFinite(started) && durationNode ? h('span', { className: 'bt-group-activity-sep', 'aria-hidden': true }, '·') : null,
        durationNode)
      : null),
  h('div', { className: 'bt-group-activity-body' },
    error ? h('p', { className: 'bt-group-activity-box', 'data-tone': 'danger', role: 'alert' }, error) : null,
    h(ActivitySection, { title: t('Group message'), text: snapshot?.trigger }),
    h(ActivitySection, { title: t('Assignment'), text: snapshot?.goal }),
    h(ActivitySection, { title: t('Recent error'), text: snapshot?.recentError, tone: 'danger' }),
    approvals.length ? h(MemberApprovals, { entry: { state: 'ask', approvals }, bot, actions: scopedActions }) : null,
    snapshot ? h('section', { className: 'bt-group-activity-sec' },
      h('div', { className: 'bt-group-activity-sec-head' },
        h('h3', { className: 'bt-group-activity-label' }, Number.isInteger(snapshot.step) ? t('Execution · Step {step}', { step: snapshot.step }) : t('Execution')),
        snapshot.truncated ? h('span', { className: 'bt-group-activity-hint' }, t('Showing recent activity only.')) : null),
      rows.length ? h('ol', { className: 'bt-group-activity-log' }, rows.map((row) => {
        const rowTone = toolTone(row.status)
        return h('li', { key: row.seq },
          h('div', { className: 'bt-group-activity-row' },
            h('span', { className: 'bt-group-activity-dot', 'data-tone': rowTone, 'aria-hidden': true }),
            h('span', { className: row.kind === 'tool' ? 'bt-group-activity-tool' : 'bt-group-activity-kind' },
              row.kind === 'tool' ? (row.name || t('Tool call')) : t('Bot output')),
            h('span', { className: 'bt-group-activity-row-meta' },
              Number.isInteger(row.step) ? h('span', { className: 'bt-group-activity-step' }, t('Step {step}', { step: row.step })) : null,
              row.status ? h('span', { className: 'bt-group-activity-status', 'data-tone': rowTone }, t(TOOL_STATUS[row.status] ?? row.status)) : null)),
          row.text ? h('p', { className: 'bt-group-activity-text' }, row.text) : null)
      }))
        : h('p', { className: 'bt-group-activity-empty' }, t('No execution steps recorded yet.'))) : null))
}

export const GROUP_ACTIVITY_CSS = `
.bt-activity-open{max-width:100%;border:0;background:none;border-radius:8px;padding:3px 6px;font:inherit;text-align:start;cursor:pointer}
.bt-activity-open:hover{background:var(--bt-hover)}
.bt-activity-open:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-group-activity-dialog>.bt-ui-dialog-head{padding:16px 18px 10px}
.bt-group-activity-dialog>.bt-ui-dialog-foot{padding:12px 18px 14px;border-top:.5px solid var(--bt-line)}
.bt-group-activity-dialog .bt-member-stop{margin-right:auto;height:32px;padding:0 12px;font-size:13px}
.bt-group-activity-chat{height:32px;padding:0 14px;font-size:13px}
.bt-group-activity-title{display:flex;align-items:center;gap:9px;min-width:0}
.bt-group-activity-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-group-activity-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 18px 12px;border-bottom:.5px solid var(--bt-line);font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-group-activity-badge{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 9px;border-radius:999px;background:var(--bt-tag-bg);color:var(--bt-ink);font-size:12px;line-height:16px;font-weight:500;white-space:nowrap}
.bt-group-activity-badge[data-tone=live]{background:color-mix(in srgb,var(--bt-green) 14%,transparent);color:var(--bt-ink)}
.bt-group-activity-badge[data-tone=warn]{background:color-mix(in srgb,var(--bt-star) 14%,transparent);color:var(--bt-warn)}
.bt-group-activity-badge[data-tone=danger]{background:color-mix(in srgb,var(--bt-danger) 12%,transparent);color:var(--bt-danger)}
.bt-group-activity-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--bt-ink-3)}
.bt-group-activity-dot[data-tone=live]{background:var(--bt-green)}
.bt-group-activity-dot[data-tone=done]{background:var(--bt-green);opacity:.65}
.bt-group-activity-dot[data-tone=warn]{background:var(--bt-star)}
.bt-group-activity-dot[data-tone=danger]{background:var(--bt-danger)}
.bt-group-activity-room{min-width:0;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-ink-2)}
.bt-group-activity-when{display:inline-flex;align-items:center;gap:5px;margin-left:auto;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-group-activity-sep{opacity:.6}
.bt-group-activity-dur{font-variant-numeric:tabular-nums}
.bt-group-activity-body{display:grid;gap:14px;overflow:auto;min-height:0;padding:14px 18px 16px;font-size:13px;line-height:18px;overflow-wrap:anywhere}
.bt-group-activity-sec{display:grid;gap:6px}
.bt-group-activity-sec-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.bt-group-activity-label{margin:0;font-size:12px;line-height:16px;font-weight:500;color:var(--bt-ink-2)}
.bt-group-activity-hint{font-size:11px;line-height:16px;color:var(--bt-ink-3)}
.bt-group-activity-box{margin:0;padding:10px 12px;border-radius:10px;background:var(--bt-card);border:1px solid var(--bt-line);color:var(--bt-ink);font-size:13px;line-height:19px;white-space:pre-wrap;max-height:120px;overflow:auto}
.bt-group-activity-box[data-tone=danger]{background:color-mix(in srgb,var(--bt-danger) 8%,var(--bt-card));border-color:color-mix(in srgb,var(--bt-danger) 24%,transparent);color:var(--bt-danger)}
.bt-group-activity-log{display:flex;flex-direction:column;list-style:none;margin:0;padding:0;border-radius:10px;background:var(--bt-card);border:1px solid var(--bt-line);overflow:hidden}
.bt-group-activity-log li{padding:9px 12px}
.bt-group-activity-log li+li{border-top:.5px solid var(--bt-line)}
.bt-group-activity-row{display:flex;align-items:center;gap:8px;min-width:0}
.bt-group-activity-tool{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:18px;font-weight:500;color:var(--bt-ink)}
.bt-group-activity-kind{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;color:var(--bt-ink)}
.bt-group-activity-row-meta{display:inline-flex;align-items:center;gap:8px;margin-left:auto;flex:none;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-group-activity-step{color:var(--bt-ink-3)}
.bt-group-activity-status{color:var(--bt-ink-2);font-weight:500}
.bt-group-activity-status[data-tone=live]{color:var(--bt-green)}
.bt-group-activity-status[data-tone=danger]{color:var(--bt-danger)}
.bt-group-activity-status[data-tone=done]{color:var(--bt-ink-3)}
.bt-group-activity-text{margin:6px 0 0 14px;color:var(--bt-ink-2);font-size:12.5px;line-height:18px;white-space:pre-wrap;max-height:136px;overflow:auto}
.bt-group-activity-empty{margin:0;padding:12px;border-radius:10px;background:var(--bt-card);border:1px solid var(--bt-line);color:var(--bt-ink-3);font-size:12px;line-height:16px;text-align:center}
`
