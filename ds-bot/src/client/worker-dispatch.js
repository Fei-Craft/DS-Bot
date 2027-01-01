import { createElement as h } from 'react'
import { t } from './i18n.js'
import { WorkerFace } from './work-source.js'
import { startedWorkers } from '../shared/started-workers.js'
import { contentText } from './text.js'

/**
 * Where a Bot hands work on, its chat says so: a Worker never turns up unannounced.
 * It draws a settled `call`, or the `started` Workers a kept line names.
 * `bot` is named only where several could have started it.
 */
export function WorkerDispatch({ call, started = call.isError ? [] : startedWorkers(contentText(call.content)), bot, roster, sessionId, actions }) {
  const rows = (roster?.byId?.[sessionId] ?? roster?.roomsById?.[sessionId])?.workers
  if (started.length === 0) return h('div', { className: 'bt-event' }, t("Couldn't start the Worker Session"))
  // One sentence per language, cut where the name and the Worker go: a verb may follow both.
  const [before, after] = bot ? t('{name} started Worker Session {worker}').split('{worker}') : []
  const [lead, rest] = before?.split('{name}') ?? []
  return h('div', { className: 'bt-event', 'data-worker-dispatch': '' },
    bot
      ? h('span', null, lead, h('span', { className: 'bt-event-name' }, bot.name), rest)
      : h('span', null, started.length > 1 ? t('Started {count} Worker Sessions', { count: started.length }) : t('Started Worker Session')),
    started.map(({ id, title }) => {
      const name = h('span', { className: 'bt-event-name' }, title)
      if (!id) return h('span', { key: title }, name)
      const look = rows?.find(worker => worker.id === id)?.look
      return h('button', { key: id, type: 'button', className: 'bt-event-whole', title, onClick: () => actions.openWorker?.(sessionId, { id, title }) },
        look && h(WorkerFace, { id, look, size: 18 }), name)
    }),
    after && h('span', null, after))
}
