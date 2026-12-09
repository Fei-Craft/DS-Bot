import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import React, { act, createElement as h } from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { loadClientBundle } from './stateful-react.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

test('mute changes refresh New replies through the real React subscription, without clearing unread', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  const values = {
    window: win, document: win.document, localStorage: win.localStorage,
    Element: win.Element, HTMLElement: win.HTMLElement, Node: win.Node,
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const root = createRoot(win.document.getElementById('root'))
  try {
    win.localStorage.setItem('ds-bot:notify', JSON.stringify({ enabled: true, muted: { chief: true } }))
    const code = await loadClientBundle("export { InboxPane } from './src/client/inbox.js'; export { changeNotify } from './src/client/notification-watcher.js'")
    const module = { exports: {} }
    new Function('module', 'exports', 'require', code)(module, module.exports, id => id === 'react-dom' ? ReactDOM : React)
    const { InboxPane, changeNotify } = module.exports
    const bot = { id: 'chief', sessionId: 'chief-part', name: 'Chief' }
    const room = { id: 'ops', sessionId: 'ops-part', name: 'Ops', members: ['chief'] }
    const roster = {
      bots: [bot], rooms: [room], byId: { chief: bot }, roomsById: { ops: room },
      inbox: { count: 2, items: [
        { id: 'blocked:chief', kind: 'blocked', group: 'fix', ref: 'chief', botId: 'chief', sessionId: 'chief-part', text: 'Needs repair', at: 1 },
        { id: 'room-paused:ops', kind: 'room-paused', group: 'fix', ref: 'ops', roomId: 'ops', sessionId: 'ops-part', text: 'Paused group', at: 2 },
      ] },
    }
    const statuses = new Map([['chief-part', { completionUnread: true }], ['ops-part', { completionUnread: true }]])
    await act(async () => root.render(h(InboxPane, {
      paneLeft: 280, roster, actions: { closeInbox() {}, openSession() {} },
      useWork: pick => pick({ approvals: [], paused: [] }),
      useComputer: pick => pick({ asks: {}, holds: {} }), useBrowserHolds: pick => pick({}),
      useSessionStatus: pick => pick(statuses), useBotCompletions: pick => pick({ 'chief-part': true }),
    })))
    const tab = () => [...win.document.querySelectorAll('button')].find(node => node.textContent.startsWith('New replies'))
    const replyIds = () => [...win.document.querySelectorAll('.bt-ib-reply-row')].map(node => node.dataset.itemId).sort()
    await act(async () => tab().click())
    assert.deepEqual(replyIds(), ['reply:ops'], 'persisted mute applies on first render')
    await act(async () => changeNotify({ mute: { id: 'ops', on: true } }))
    assert.deepEqual(replyIds(), [])
    assert.match(win.document.body.textContent, /No new replies/)
    assert.equal(tab().textContent, 'New replies')
    await act(async () => changeNotify({ mute: { id: 'chief', on: false } }))
    assert.deepEqual(replyIds(), ['reply:chief'], 'unmuting restores the row without root.render or a session event')
    assert.equal(tab().textContent, 'New replies1')
    win.localStorage.setItem('ds-bot:notify', JSON.stringify({ enabled: true, muted: {} }))
    await act(async () => win.dispatchEvent(new win.StorageEvent('storage', { key: 'ds-bot:notify' })))
    assert.deepEqual(replyIds(), ['reply:chief', 'reply:ops'], 'another window changing prefs refreshes the list')
    assert.equal(tab().textContent, 'New replies2')
    assert.ok([...statuses.values()].every(status => status.completionUnread), 'shared sidebar status remains unread')
    const waitTab = () => [...win.document.querySelectorAll('button')].find(node => node.textContent.startsWith('Waiting for you'))
    await act(async () => waitTab().click())
    const chiefFilter = () => [...win.document.querySelectorAll('.bt-ib-pill')].find(node => node.textContent === 'Chief')
    await act(async () => chiefFilter().click())
    await act(async () => changeNotify({ mute: { id: 'chief', on: true } }))
    assert.equal(chiefFilter().getAttribute('aria-pressed'), 'true', 'mute changes preserve the waiting-source filter')
    assert.equal(waitTab().textContent, 'Waiting for you2', 'muting does not reduce the waiting count')
    assert.ok(win.document.querySelector('[data-item-id="blocked:chief"]'), 'the muted Bot still has its waiting card')
    await act(async () => tab().click())
    assert.deepEqual(replyIds(), ['reply:ops'], 'waiting-source filter does not override mute filtering in New replies')
    await act(async () => waitTab().click())
    assert.equal(chiefFilter().getAttribute('aria-pressed'), 'true', 'switching tabs keeps the upstream waiting filter')
  } finally {
    await act(async () => root.unmount())
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
    win.close()
  }
})
