import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import React, { act, createElement as h } from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

const bundled = (await build({
  stdin: {
    contents: "export { BackupPage } from './src/client/backup-page.js'",
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})).outputFiles[0].text

function loadBackupPage(fetchImpl) {
  const Icon = props => h('svg', { 'data-icon': true, ...props })
  const primitives = {
    Button: ({ children, ...props }) => h('button', { type: 'button', ...props }, children),
    Modal: ({ open, children }) => (open === false ? null : h('div', { role: 'dialog' }, children)),
    Tooltip: ({ children }) => children ?? null,
    IconChevronDownOutlineRegular: Icon,
    IconCheckOutlineRegular: Icon,
    IconCloseOutlineRegular: Icon,
  }
  const module = { exports: {} }
  runInNewContext(bundled, {
    module,
    exports: module.exports,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    CSS: globalThis.CSS,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    performance,
    Promise,
    URL: globalThis.URL,
    console,
    require: (id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return ReactDOM
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      throw new Error(`unexpected module: ${id}`)
    },
  })
  return module.exports.BackupPage
}

async function withDom(t, run) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.requestAnimationFrame = () => 0
  win.cancelAnimationFrame = () => {}

  const keys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle', 'requestAnimationFrame',
    'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const values = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, v] of Object.entries(values)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v })
  }
  t.after(() => {
    for (const [k, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, k, desc)
      else delete globalThis[k]
    }
    dom.window.close()
  })
  return await run(win)
}

function getReactProps(el) {
  const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))
  return key ? el[key] : null
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeStatusResponse(overrides = {}) {
  return {
    config: {
      target: 'webdav',
      local: { dir: '/tmp/backups' },
      webdav: { url: 'https://dav.example.com/ds-bot', username: 'alice' },
      s3: { endpoint: '', bucket: '', region: 'us-east-1', prefix: 'ds-bot/' },
      includeSecrets: false,
      schedule: { enabled: false, interval: 'daily', retention: 10 },
      lastBackup: null,
      history: [],
      ...overrides.config,
    },
    credentials: {
      hasWebdavPassword: false,
      hasS3AccessKey: false,
      hasS3SecretKey: false,
      ...overrides.credentials,
    },
    exportTargets: { bots: [], rooms: [] },
  }
}

test('BackupPage: non-credential controls submit only changed fields and queued password save samples latest draft in lockstep with sentVersions', async (t) => {
  await withDom(t, async (win) => {
    let currentStatus = makeStatusResponse()
    const configCalls = []
    const pendingConfigs = []

    const fetchMock = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.endpoint === 'backup-status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, value: structuredClone(currentStatus) }) }
      }
      if (body.endpoint === 'backup-config') {
        const d = deferred()
        configCalls.push({ payload: structuredClone(body.payload), deferred: d })
        pendingConfigs.push(d)
        const nextStatus = await d.promise
        currentStatus = nextStatus
        return { ok: true, status: 200, json: async () => ({ ok: true, value: structuredClone(nextStatus) }) }
      }
      throw new Error(`unexpected endpoint: ${body.endpoint}`)
    }

    const BackupPage = loadBackupPage(fetchMock)
    const rootEl = win.document.getElementById('root')
    const root = createRoot(rootEl)

    try {
      await act(async () => {
        root.render(h(BackupPage, { roster: { byId: {}, roomsById: {} } }))
      })

      const passInput = () => rootEl.querySelector('input[aria-label="Password"]')
      const autoSwitch = () => rootEl.querySelector('button[role="switch"][aria-label="Auto backup"]')
      assert.ok(passInput(), 'WebDAV password input should render')
      assert.ok(autoSwitch(), 'Auto backup switch should render')

      // 1. User types password "pw-old" without blurring yet, then toggles Auto backup (Task 1).
      await act(async () => {
        getReactProps(passInput()).onChange({ target: { value: 'pw-old' } })
      })
      assert.equal(passInput().value, 'pw-old')

      await act(async () => {
        getReactProps(autoSwitch()).onClick()
      })

      assert.equal(configCalls.length, 1, 'Task 1 should be dispatched')
      assert.deepEqual(
        configCalls[0].payload,
        { schedule: { enabled: true } },
        'Non-credential switch should only send its changed field and must not include webdavPassword',
      )

      // 2. While Task 1 is still in flight, user blurs Password (queuing Task 2),
      //    then immediately edits Password to "pw-new" before Task 1 completes.
      await act(async () => {
        getReactProps(passInput()).onBlur()
      })
      await act(async () => {
        getReactProps(passInput()).onChange({ target: { value: 'pw-new' } })
      })
      assert.equal(passInput().value, 'pw-new')
      assert.equal(configCalls.length, 1, 'Task 2 must wait in queue until Task 1 finishes')

      // 3. Complete Task 1 -> Task 2 starts and must sample "pw-new" (NOT stale "pw-old").
      await act(async () => {
        configCalls[0].deferred.resolve(makeStatusResponse({
          config: { schedule: { enabled: true, interval: 'daily', retention: 10 } },
        }))
      })
      assert.equal(configCalls.length, 2, 'Task 2 should start after Task 1 settles')
      assert.deepEqual(
        configCalls[1].payload,
        { webdavPassword: 'pw-new' },
        'Queued password save must sample latest password at execution time in lockstep with sentVersions',
      )
      assert.equal(passInput().value, 'pw-new', 'Password must remain until Task 2 resolves')

      // 4. While Task 2 ("pw-new") is in flight, user edits Password again to "pw-newer".
      await act(async () => {
        getReactProps(passInput()).onChange({ target: { value: 'pw-newer' } })
      })
      assert.equal(passInput().value, 'pw-newer')

      // 5. Task 2 completes -> because version advanced during Task 2, "pw-newer" must NOT be cleared.
      await act(async () => {
        configCalls[1].deferred.resolve(makeStatusResponse({
          config: { schedule: { enabled: true, interval: 'daily', retention: 10 } },
          credentials: { hasWebdavPassword: true },
        }))
      })
      assert.equal(passInput().value, 'pw-newer', 'Unsaved newer password edit must not be cleared when Task 2 resolves')

      // 6. User blurs again -> Task 3 saves "pw-newer" and clears input once resolved without further edits.
      await act(async () => {
        getReactProps(passInput()).onBlur()
      })
      assert.equal(configCalls.length, 3)
      assert.deepEqual(configCalls[2].payload, { webdavPassword: 'pw-newer' })

      await act(async () => {
        configCalls[2].deferred.resolve(makeStatusResponse({
          config: { schedule: { enabled: true, interval: 'daily', retention: 10 } },
          credentials: { hasWebdavPassword: true },
        }))
      })
      assert.equal(passInput().value, '', 'Password input should clear once its exact saved version resolves')
    } finally {
      await act(async () => { root.unmount() })
    }
  })
})

test('BackupPage: editing WebDAV/S3 origin does not auto-persist on blur before Test connection, and readOnly disables Test connection', async (t) => {
  await withDom(t, async (win) => {
    const currentStatus = makeStatusResponse({
      credentials: { hasWebdavPassword: true, hasS3AccessKey: true, hasS3SecretKey: true },
      config: {
        target: 'webdav',
        webdav: { url: 'https://dav.provider-a.example/ds-bot', username: 'alice' },
        s3: { endpoint: 'https://s3.provider-a.example', bucket: 'bkt', region: 'us-east-1', prefix: 'ds-bot/' },
      },
    })
    const calls = []
    const fetchMock = async (_url, init) => {
      const body = JSON.parse(init.body)
      calls.push(body)
      if (body.endpoint === 'backup-status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, value: structuredClone(currentStatus) }) }
      }
      if (body.endpoint === 'backup-test') {
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { ok: true } }) }
      }
      if (body.endpoint === 'backup-config') {
        return { ok: true, status: 200, json: async () => ({ ok: true, value: structuredClone(currentStatus) }) }
      }
      throw new Error(`unexpected endpoint: ${body.endpoint}`)
    }

    const BackupPage = loadBackupPage(fetchMock)
    const rootEl = win.document.getElementById('root')
    const root = createRoot(rootEl)

    try {
      // 1. Read-only mode must disable Test connection button.
      await act(async () => {
        root.render(h(BackupPage, { roster: { byId: {}, roomsById: {} }, readOnly: true }))
      })
      const testBtn = () => Array.from(rootEl.querySelectorAll('button')).find(b => b.textContent === 'Test connection')
      assert.ok(testBtn(), 'Test connection button should render')
      assert.equal(testBtn().disabled, true, 'Test connection button must be disabled in read-only mode')

      // 2. Writable mode: editing WebDAV URL to a new origin + blurring must NOT call backup-config before backup-test.
      await act(async () => {
        root.render(h(BackupPage, { roster: { byId: {}, roomsById: {} }, readOnly: false }))
      })
      assert.equal(testBtn().disabled, false)
      const urlInput = () => rootEl.querySelector('input[aria-label="Server URL"]')
      assert.ok(urlInput())

      await act(async () => {
        getReactProps(urlInput()).onChange({ target: { value: 'https://dav.provider-b.example/ds-bot' } })
      })
      await act(async () => {
        getReactProps(urlInput()).onBlur()
      })
      assert.equal(
        calls.some(c => c.endpoint === 'backup-config'),
        false,
        'Blurring WebDAV URL after origin change must not auto-persist before Test connection',
      )

      await act(async () => {
        getReactProps(testBtn()).onClick()
      })
      const testCalls = calls.filter(c => c.endpoint === 'backup-test')
      assert.equal(testCalls.length, 1)
      assert.equal(testCalls[0].payload.webdav.url, 'https://dav.provider-b.example/ds-bot')
      assert.equal(testCalls[0].payload.webdavPassword, undefined)
      assert.equal(calls.some(c => c.endpoint === 'backup-config'), false)

      // 3. Same-origin path edit DOES still auto-save on blur.
      await act(async () => {
        getReactProps(urlInput()).onChange({ target: { value: 'https://dav.provider-a.example/ds-bot-v2' } })
      })
      await act(async () => {
        getReactProps(urlInput()).onBlur()
      })
      const configCalls = calls.filter(c => c.endpoint === 'backup-config')
      assert.equal(configCalls.length, 1)
      assert.deepEqual(configCalls[0].payload, { webdav: { url: 'https://dav.provider-a.example/ds-bot-v2' } })
    } finally {
      await act(async () => { root.unmount() })
    }
  })
})

test('BackupPage: onBackupNow displays error and warning instead of Backup completed when verified is false', async (t) => {
  await withDom(t, async (win) => {
    const currentStatus = makeStatusResponse({ config: { target: 'local' } })
    const fetchMock = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.endpoint === 'backup-status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, value: structuredClone(currentStatus) }) }
      }
      if (body.endpoint === 'backup-config') {
        return { ok: true, status: 200, json: async () => ({ ok: true, value: structuredClone(currentStatus) }) }
      }
      if (body.endpoint === 'backup-now') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            value: {
              ok: false,
              deferred: false,
              entry: {
                filename: 'ds-bot-2026-12-29-120000-000-deadbe.zip',
                verified: false,
              },
              warning: 'Session log sess-bad failed validation. Unverified backup archive was not uploaded.',
              pruned: [],
            },
          }),
        }
      }
      throw new Error(`unexpected endpoint: ${body.endpoint}`)
    }

    const BackupPage = loadBackupPage(fetchMock)
    const rootEl = win.document.getElementById('root')
    const root = createRoot(rootEl)

    try {
      await act(async () => {
        root.render(h(BackupPage, { roster: { byId: {}, roomsById: {} }, readOnly: false }))
      })
      const backupBtn = Array.from(rootEl.querySelectorAll('button')).find(b => b.textContent === 'Back up now')
      assert.ok(backupBtn, 'Back up now button should render')

      await act(async () => {
        getReactProps(backupBtn).onClick()
      })

      const text = rootEl.textContent
      assert.match(text, /Backup unverified: ds-bot-2026-12-29-120000-000-deadbe\.zip/)
      assert.match(text, /Session log sess-bad failed validation/)
      assert.doesNotMatch(text, /Backup completed:/)
    } finally {
      await act(async () => { root.unmount() })
    }
  })
})
