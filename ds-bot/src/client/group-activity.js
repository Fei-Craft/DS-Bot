import { createElement as h, useEffect, useState } from 'react'
import { call } from './api.js'
import { Elapsed } from './cells.js'
import { t } from './i18n.js'
import { MemberApprovals, StopMemberWork, useMemberWork } from './member-status.js'
import { dayLabel, elapsedLabel } from './text.js'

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

function TimelineNode({ tone = 'muted', head, meta = null, children = null }) {
  return h('li', { className: 'bt-ga-item', 'data-tone': tone },
    h('span', { className: 'bt-ga-rail', 'aria-hidden': true },
      h('span', { className: 'bt-ga-node', 'data-tone': tone })),
    h('div', { className: 'bt-ga-row', 'data-tone': tone },
      h('div', { className: 'bt-ga-row-head' },
        h('div', { className: 'bt-ga-row-title' }, head),
        meta ? h('div', { className: 'bt-ga-row-meta' }, meta) : null),
      children))
}

export function GroupActivityPanel({ selection, room, bot, actions, useWork, useComputer, readOnly }) {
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
  const durationNode = Number.isFinite(finished) && Number.isFinite(started)
    ? h('span', { className: 'bt-ga-bar-meta' }, elapsedLabel(Math.max(0, finished - started)))
    : Number.isFinite(started)
      ? h(Elapsed, { at: started, dot: false, className: 'bt-ga-bar-meta' })
      : null
  const startedNode = Number.isFinite(started)
    ? h('time', { className: 'bt-ga-origin-time', dateTime: new Date(started).toISOString() }, dayLabel(started))
    : null
  const originItems = []
  if (snapshot?.trigger) {
    originItems.push({ key: 'trigger', label: t('Group message'), text: snapshot.trigger, time: startedNode })
  }
  if (snapshot?.goal) {
    originItems.push({ key: 'goal', label: t('Assignment'), text: snapshot.goal, time: snapshot.trigger ? null : startedNode })
  }

  const timelineNodes = []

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

  const showEmpty = snapshot && timelineNodes.length === 0

  return h('section', {
    className: 'bt-group-activity-panel',
    'aria-label': t('View {name}’s group activity', { name: bot.name }),
  },
  h('header', { className: 'bt-ga-bar' },
    h('span', { className: 'bt-ga-bar-status', role: 'status', 'data-tone': tone },
      h('span', { className: 'bt-ga-bar-dot', 'data-tone': tone, 'aria-hidden': true }),
      h('span', { className: 'bt-ga-bar-label' }, snapshot ? t(STATUS[snapshot.status] ?? snapshot.status) : t('Loading…'))),
    h('div', { className: 'bt-ga-bar-end' },
      Number.isInteger(snapshot?.step) ? h('span', { className: 'bt-ga-bar-meta' }, t('Step {step}', { step: snapshot.step })) : null,
      durationNode)),
  originItems.length ? h('div', { className: 'bt-ga-origins' },
    originItems.map(item => h('div', { key: item.key, className: 'bt-ga-origin' },
      h('div', { className: 'bt-ga-origin-top' },
        h('span', { className: 'bt-ga-origin-label' }, item.label),
        item.time),
      h('p', { className: 'bt-ga-origin-text' }, item.text)))) : null,
  error ? h('div', { className: 'bt-ga-banner', role: 'alert' }, error) : null,
  h('div', { className: 'bt-ga-scroll' },
    timelineNodes.length ? h('ol', { className: 'bt-ga-timeline' }, timelineNodes) : null,
    showEmpty ? h('div', { className: 'bt-ga-empty' },
      h('div', { className: 'bt-ga-empty-title' }, isLive ? t('Running') : t('No execution steps recorded yet.')),
      isLive ? h('div', { className: 'bt-ga-empty-note' }, t('No execution steps recorded yet.')) : null) : null),
  h('footer', { className: 'bt-ga-foot' },
    canAct && snapshot?.canStop ? h(StopMemberWork, { key: 'stop', room, bot, entry: { here: true, state: 'work' }, actions: scopedActions }) : null,
    h('button', {
      key: 'chat',
      type: 'button',
      className: 'bt-ga-btn bt-ga-chat',
      onClick: () => { close?.(); actions.openSession(bot.id) },
    }, t("Open {name}'s chat", { name: bot.name }))))
}

export const GROUP_ACTIVITY_CSS = `
.bt-activity-open{max-width:100%;border:0;background:none;border-radius:8px;padding:3px 6px;font:inherit;text-align:start;cursor:pointer}
.bt-activity-open:hover{background:var(--bt-hover)}
.bt-activity-open:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-group-activity-panel{flex:1;min-height:0;display:flex;flex-direction:column;background:var(--bt-main);color:var(--bt-ink);overflow:hidden}
.bt-ga-bar{flex:none;display:flex;align-items:center;gap:8px;min-height:40px;padding:4px 14px;border-bottom:.5px solid var(--bt-line);box-sizing:border-box}
.bt-ga-bar-status{display:inline-flex;align-items:center;gap:7px;min-width:0;font-size:12px;line-height:18px;font-weight:500;color:var(--bt-ink)}
.bt-ga-bar-status[data-tone=warn]{color:var(--bt-warn)}
.bt-ga-bar-status[data-tone=danger]{color:var(--bt-danger)}
.bt-ga-bar-status[data-tone=muted]{color:var(--bt-ink-2)}
.bt-ga-bar-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--bt-ink-3)}
.bt-ga-bar-dot[data-tone=live]{background:var(--bt-accent);box-shadow:0 0 0 3px var(--bt-accent-soft)}
.bt-ga-bar-dot[data-tone=warn]{background:var(--bt-star)}
.bt-ga-bar-dot[data-tone=danger]{background:var(--bt-danger)}
.bt-ga-bar-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-ga-bar-end{margin-left:auto;display:inline-flex;align-items:center;gap:8px;flex:none}
.bt-ga-bar-meta{font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-ga-origins{flex:none;display:flex;flex-direction:column;border-bottom:.5px solid var(--bt-line)}
.bt-ga-origin{display:flex;flex-direction:column;gap:2px;padding:10px 14px 11px;box-sizing:border-box}
.bt-ga-origin+.bt-ga-origin{border-top:.5px solid var(--bt-line)}
.bt-ga-origin-top{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.bt-ga-origin-label{font-size:11px;line-height:16px;color:var(--bt-ink-3)}
.bt-ga-origin-time{flex:none;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-ga-origin-text{margin:0;font-size:13px;line-height:19px;font-weight:500;color:var(--bt-ink);white-space:pre-wrap;overflow-wrap:anywhere;max-height:96px;overflow:auto}
.bt-ga-banner{flex:none;padding:6px 14px;border-bottom:.5px solid var(--bt-line);font-size:12px;line-height:17px;color:var(--bt-danger);overflow-wrap:anywhere}
.bt-ga-scroll{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:10px 10px 24px;box-sizing:border-box;overflow-wrap:anywhere}
.bt-ga-timeline{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.bt-ga-item{position:relative;display:grid;grid-template-columns:22px minmax(0,1fr);gap:2px}
.bt-ga-rail{position:relative;display:flex;justify-content:center;padding-top:12px}
.bt-ga-item:not(:last-child)>.bt-ga-rail::after{content:"";position:absolute;top:16px;bottom:-12px;left:50%;width:1.5px;transform:translateX(-.75px);background:color-mix(in srgb,var(--bt-ink) 18%,transparent)}
.bt-ga-node{position:relative;z-index:1;width:7px;height:7px;border-radius:50%;box-sizing:border-box;background:var(--bt-ink-2);box-shadow:0 0 0 2px var(--bt-main)}
.bt-ga-node[data-tone=live]{background:var(--bt-accent);box-shadow:0 0 0 2px var(--bt-main),0 0 0 4.5px var(--bt-accent-soft)}
.bt-ga-node[data-tone=done]{background:var(--bt-ink-2)}
.bt-ga-node[data-tone=warn]{background:var(--bt-main);border:1.75px solid var(--bt-star);box-shadow:0 0 0 2px var(--bt-main)}
.bt-ga-node[data-tone=danger]{background:var(--bt-danger);box-shadow:0 0 0 2px var(--bt-main)}
.bt-ga-row{min-width:0;display:flex;flex-direction:column;gap:3px;padding:7px 8px;border-radius:8px;transition:background-color .12s ease}
.bt-ga-row:hover{background:var(--bt-hover)}
.bt-ga-row-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.bt-ga-row-title{display:inline-flex;align-items:baseline;gap:7px;min-width:0;flex-wrap:wrap}
.bt-ga-row-meta{flex:none;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-ga-tool{font-family:var(--bt-mono);font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink)}
.bt-ga-kind{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink)}
.bt-ga-step{font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-ga-kicker{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink)}
.bt-ga-kicker[data-tone=warn]{color:var(--bt-warn)}
.bt-ga-kicker[data-tone=danger]{color:var(--bt-danger)}
.bt-ga-status{font-size:11px;line-height:16px;font-weight:500;color:var(--bt-ink-3)}
.bt-ga-status[data-tone=live]{color:var(--bt-accent)}
.bt-ga-status[data-tone=danger]{color:var(--bt-danger)}
.bt-ga-text{margin:0;color:var(--bt-ink-2);font-size:12px;line-height:17px;white-space:pre-wrap;max-height:160px;overflow:auto}
.bt-ga-muted{font-size:12px;line-height:18px;color:var(--bt-ink-3)}
.bt-ga-error{margin:0;padding:1px 0 1px 8px;border-left:2px solid var(--bt-danger);color:var(--bt-danger);font-size:12px;line-height:17px;white-space:pre-wrap}
.bt-ga-approvals{padding-top:4px}
.bt-ga-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:36px 20px;text-align:center}
.bt-ga-empty-title{font-size:13px;font-weight:500;color:var(--bt-ink)}
.bt-ga-empty-note{max-width:260px;font-size:12px;line-height:18px;color:var(--bt-ink-2)}
.bt-ga-foot{flex:none;display:flex;align-items:center;justify-content:flex-end;gap:8px;min-height:44px;padding:8px 12px;border-top:.5px solid var(--bt-line);box-sizing:border-box}
.bt-ga-foot .bt-member-stop{margin-right:auto;height:26px;padding:0 10px;border-radius:8px;font-size:12px}
.bt-ga-btn{height:26px;padding:0 10px;border:1px solid var(--bt-line-2);border-radius:8px;background:transparent;color:var(--bt-ink);font:inherit;font-size:12px;display:inline-flex;align-items:center;gap:4px;cursor:pointer;transition:background-color .12s ease,border-color .12s ease}
.bt-ga-btn:hover:not(:disabled){background:var(--bt-hover)}
.bt-ga-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-1px}
`
