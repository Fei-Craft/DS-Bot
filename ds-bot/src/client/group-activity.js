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

function TimelineNode({ tone = 'muted', ring = false, head, meta = null, children = null }) {
  return h('li', { className: 'bt-ga-item', 'data-tone': tone },
    h('span', { className: 'bt-ga-rail', 'aria-hidden': true },
      h('span', { className: 'bt-ga-node', 'data-tone': tone, 'data-ring': ring ? '' : undefined })),
    h('div', { className: 'bt-ga-content' },
      h('div', { className: 'bt-ga-item-head' },
        h('div', { className: 'bt-ga-item-title' }, head),
        meta ? h('div', { className: 'bt-ga-item-meta' }, meta) : null),
      children))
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
    ? h('span', { className: 'bt-ga-dur' }, elapsedLabel(Math.max(0, finished - started)))
    : Number.isFinite(started)
      ? h(Elapsed, { at: started, dot: false, className: 'bt-ga-dur' })
      : null
  const startedNode = Number.isFinite(started)
    ? h('time', { className: 'bt-ga-time', dateTime: new Date(started).toISOString() }, dayLabel(started))
    : null
  const timelineNodes = []

  if (snapshot?.trigger) {
    timelineNodes.push(h(TimelineNode, {
      key: 'trigger',
      tone: 'origin',
      ring: true,
      head: h('span', { className: 'bt-ga-kicker' }, t('Group message')),
      meta: startedNode,
    }, h('p', { className: 'bt-ga-quote' }, snapshot.trigger)))
  }

  if (snapshot?.goal) {
    timelineNodes.push(h(TimelineNode, {
      key: 'goal',
      tone: 'origin',
      ring: !snapshot.trigger,
      head: h('span', { className: 'bt-ga-kicker' }, t('Assignment')),
      meta: !snapshot.trigger ? startedNode : null,
    }, h('p', { className: 'bt-ga-quote' }, snapshot.goal)))
  }

  if (snapshot?.truncated) {
    timelineNodes.push(h(TimelineNode, {
      key: 'truncated',
      tone: 'muted',
      head: h('span', { className: 'bt-ga-muted' }, t('Showing recent activity only.')),
    }))
  }

  for (const row of rows) {
    const rowTone = toolTone(row.status)
    timelineNodes.push(h(TimelineNode, {
      key: `row-${row.seq}`,
      tone: rowTone,
      head: [
        h('span', { key: 'name', className: row.kind === 'tool' ? 'bt-ga-tool' : 'bt-ga-kind' },
          row.kind === 'tool' ? (row.name || t('Tool call')) : t('Bot output')),
        Number.isInteger(row.step) ? h('span', { key: 'step', className: 'bt-ga-step' }, t('Step {step}', { step: row.step })) : null,
      ],
      meta: row.status ? h('span', { className: 'bt-ga-status', 'data-tone': rowTone }, t(TOOL_STATUS[row.status] ?? row.status)) : null,
    }, row.text ? h('p', { className: 'bt-ga-text' }, row.text) : null))
  }

  if (snapshot && rows.length === 0) {
    timelineNodes.push(h(TimelineNode, {
      key: 'empty',
      tone: isLive ? 'live' : 'muted',
      head: h('span', { className: 'bt-ga-muted' }, t('No execution steps recorded yet.')),
      meta: !snapshot.trigger && !snapshot.goal ? startedNode : null,
    }))
  }

  if (approvals.length) {
    timelineNodes.push(h(TimelineNode, {
      key: 'approvals',
      tone: 'warn',
      head: h('span', { className: 'bt-ga-kicker', 'data-tone': 'warn' }, t('Waiting for your approval')),
    }, h('div', { className: 'bt-ga-approvals' },
      h(MemberApprovals, { entry: { state: 'ask', approvals }, bot, actions: scopedActions }))))
  }

  if (snapshot?.recentError) {
    timelineNodes.push(h(TimelineNode, {
      key: 'recent-error',
      tone: 'danger',
      head: h('span', { className: 'bt-ga-kicker', 'data-tone': 'danger' }, t('Recent error')),
    }, h('p', { className: 'bt-ga-error' }, snapshot.recentError)))
  }

  return h(Dialog, {
    label: t('View {name}’s group activity', { name: bot.name }),
    title: h('span', { className: 'bt-ga-head-title' },
      h(BotMark, { bot, size: 28, state: markState, live: isLive }),
      h('span', { className: 'bt-ga-head-text' },
        h('span', { className: 'bt-ga-name' }, t('Activity for {name}', { name: bot.name })),
        h('span', { className: 'bt-ga-sub' },
          h('span', { className: 'bt-ga-pill', 'data-tone': tone, role: 'status' },
            h('span', { className: 'bt-ga-pill-dot', 'data-tone': tone, 'aria-hidden': true }),
            snapshot ? t(STATUS[snapshot.status] ?? snapshot.status) : t('Loading…')),
          h('span', { className: 'bt-ga-room', title: room.name }, room.name),
          Number.isInteger(snapshot?.step) ? h('span', { className: 'bt-ga-meta-step' }, t('Step {step}', { step: snapshot.step })) : null,
          durationNode))),
    className: 'bt-group-activity-dialog',
    onClose: close,
    focusTrap: true,
    size: 'md',
    footer: [
      canAct && snapshot?.canStop ? h(StopMemberWork, { key: 'stop', room, bot, entry: { here: true, state: 'work' }, actions: scopedActions }) : null,
      h('button', { key: 'chat', type: 'button', className: 'bt-soft bt-ga-chat', onClick: () => { close(); actions.openSession(bot.id) } },
        t("Open {name}'s chat", { name: bot.name })),
    ],
  },
  h('div', { className: 'bt-ga-body' },
    error ? h('p', { className: 'bt-ga-error', role: 'alert' }, error) : null,
    timelineNodes.length ? h('ol', { className: 'bt-ga-timeline' }, timelineNodes) : null))
}

export const GROUP_ACTIVITY_CSS = `
.bt-activity-open{max-width:100%;border:0;background:none;border-radius:8px;padding:3px 6px;font:inherit;text-align:start;cursor:pointer}
.bt-activity-open:hover{background:var(--bt-hover)}
.bt-activity-open:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-group-activity-dialog>.bt-ui-dialog-head{align-items:flex-start;padding:16px 18px 14px;border-bottom:.5px solid var(--bt-line)}
.bt-group-activity-dialog>.bt-ui-dialog-head>.bt-ui-dialog-title{min-width:0;flex:1}
.bt-group-activity-dialog>.bt-ui-dialog-foot{padding:12px 18px 14px;border-top:.5px solid var(--bt-line)}
.bt-group-activity-dialog .bt-member-stop{margin-right:auto;height:32px;padding:0 12px;font-size:13px}
.bt-ga-chat{height:32px;padding:0 14px;font-size:13px}
.bt-ga-head-title{display:flex;align-items:center;gap:10px;min-width:0}
.bt-ga-head-title>.bt-mark{flex:none}
.bt-ga-head-text{display:flex;flex-direction:column;gap:4px;min-width:0}
.bt-ga-name{font-size:15px;line-height:20px;font-weight:600;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-ga-sub{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:12px;line-height:16px;font-weight:400;color:var(--bt-ink-2)}
.bt-ga-pill{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 8px;border-radius:999px;background:var(--bt-tag-bg);color:var(--bt-ink);font-size:11px;line-height:16px;font-weight:500;white-space:nowrap}
.bt-ga-pill[data-tone=live]{background:color-mix(in srgb,var(--bt-green) 14%,transparent);color:var(--bt-ink)}
.bt-ga-pill[data-tone=warn]{background:color-mix(in srgb,var(--bt-star) 14%,transparent);color:var(--bt-warn)}
.bt-ga-pill[data-tone=danger]{background:color-mix(in srgb,var(--bt-danger) 12%,transparent);color:var(--bt-danger)}
.bt-ga-pill-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--bt-ink-3)}
.bt-ga-pill-dot[data-tone=live]{background:var(--bt-green)}
.bt-ga-pill-dot[data-tone=warn]{background:var(--bt-star)}
.bt-ga-pill-dot[data-tone=danger]{background:var(--bt-danger)}
.bt-ga-room{min-width:0;max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-ink-2)}
.bt-ga-meta-step,.bt-ga-dur{color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-ga-meta-step::before,.bt-ga-dur::before{content:"·";margin-right:7px;opacity:.55}
.bt-ga-body{overflow:auto;min-height:0;padding:16px 18px 18px;font-size:13px;line-height:18px;overflow-wrap:anywhere}
.bt-ga-timeline{list-style:none;margin:0;padding:0;display:flex;flex-direction:column}
.bt-ga-item{position:relative;display:grid;grid-template-columns:18px minmax(0,1fr);gap:10px;padding-bottom:16px}
.bt-ga-item:last-child{padding-bottom:0}
.bt-ga-rail{position:relative;display:flex;justify-content:center;padding-top:5px}
.bt-ga-item:not(:last-child)>.bt-ga-rail::after{content:"";position:absolute;top:17px;bottom:-5px;left:50%;width:1px;transform:translateX(-.5px);background:var(--bt-line-2)}
.bt-ga-node{position:relative;z-index:1;width:8px;height:8px;border-radius:50%;box-sizing:border-box;background:var(--bt-ink-3)}
.bt-ga-node[data-ring]{background:var(--bt-main);border:2px solid var(--bt-ink-3)}
.bt-ga-node[data-tone=live]{background:var(--bt-green);box-shadow:0 0 0 3px color-mix(in srgb,var(--bt-green) 22%,transparent)}
.bt-ga-node[data-tone=done]{background:var(--bt-green);opacity:.72}
.bt-ga-node[data-tone=warn]{background:var(--bt-star);box-shadow:0 0 0 3px color-mix(in srgb,var(--bt-star) 22%,transparent)}
.bt-ga-node[data-tone=danger]{background:var(--bt-danger);box-shadow:0 0 0 3px color-mix(in srgb,var(--bt-danger) 20%,transparent)}
.bt-ga-content{min-width:0;display:flex;flex-direction:column;gap:5px}
.bt-ga-item-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;min-width:0}
.bt-ga-item-title{display:inline-flex;align-items:center;gap:7px;min-width:0;flex-wrap:wrap}
.bt-ga-item-meta{flex:none;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-ga-kicker{font-size:12px;line-height:18px;font-weight:500;color:var(--bt-ink-2)}
.bt-ga-kicker[data-tone=warn]{color:var(--bt-warn)}
.bt-ga-kicker[data-tone=danger]{color:var(--bt-danger)}
.bt-ga-tool{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:18px;font-weight:500;color:var(--bt-ink);padding:1px 6px;border-radius:6px;background:var(--bt-tag-bg)}
.bt-ga-kind{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink)}
.bt-ga-step{font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-ga-status{font-size:12px;line-height:16px;font-weight:500;color:var(--bt-ink-2)}
.bt-ga-status[data-tone=live]{color:var(--bt-green)}
.bt-ga-status[data-tone=danger]{color:var(--bt-danger)}
.bt-ga-status[data-tone=done]{color:var(--bt-ink-3)}
.bt-ga-quote{margin:0;padding:8px 11px;border-radius:10px;background:color-mix(in srgb,var(--bt-ink) 4%,transparent);color:var(--bt-ink);font-size:13px;line-height:19px;white-space:pre-wrap;max-height:112px;overflow:auto}
.bt-ga-text{margin:0;color:var(--bt-ink-2);font-size:13px;line-height:19px;white-space:pre-wrap;max-height:136px;overflow:auto}
.bt-ga-muted{font-size:12px;line-height:18px;color:var(--bt-ink-3)}
.bt-ga-error{margin:0;padding:8px 11px;border-radius:10px;background:color-mix(in srgb,var(--bt-danger) 8%,transparent);color:var(--bt-danger);font-size:12.5px;line-height:18px;white-space:pre-wrap}
.bt-ga-approvals{padding-top:2px}
`
