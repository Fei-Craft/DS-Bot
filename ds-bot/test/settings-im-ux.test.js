import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = join(__dirname, '..')

async function loadBundle(contents) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: PLUGIN_DIR },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return outputFiles[0].text
}

function makeStatefulReact() {
  const states = new Map()
  const effects = new Map()
  const prevDeps = new Map()
  const activeCleanups = new Map()
  let activePath = ''
  let hookIdx = 0

  const nextSlot = () => `${activePath}#${hookIdx++}`
  const depsChanged = (prev, next) => {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true
    return false
  }

  const React = {
    Fragment: Symbol('Fragment'),
    Component: class {
      constructor(props) { this.props = props; this.state = {} }
      setState(patch) { Object.assign(this.state, typeof patch === 'function' ? patch(this.state) : patch) }
    },
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true),
      }
    },
    useState(init) {
      const key = nextSlot()
      if (!states.has(key)) states.set(key, typeof init === 'function' ? init() : init)
      const set = (next) => {
        const prev = states.get(key)
        states.set(key, typeof next === 'function' ? next(prev) : next)
      }
      return [states.get(key), set]
    },
    useRef(init) {
      const key = nextSlot()
      if (!states.has(key)) states.set(key, { current: init })
      return states.get(key)
    },
    useMemo(fn, deps) {
      const key = nextSlot()
      const prev = states.get(key)
      if (!prev || depsChanged(prev.deps, deps)) {
        states.set(key, { deps, value: fn() })
      }
      return states.get(key).value
    },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useId() { return 'im-id' },
    createContext(v) { return { Provider: ({ children }) => children, _v: v } },
    useContext(c) { return c?._v },
    useSyncExternalStore(_sub, snap) { return snap() },
    useEffect(fn, deps) { effects.set(nextSlot(), { fn, deps }) },
    useLayoutEffect(fn, deps) { effects.set(nextSlot(), { fn, deps }) },
  }

  const expand = (node, path = 'root') => {
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${idx}]`))
    if (!node || typeof node !== 'object') return node
    if (node.type === React.Fragment) return expand(node.children, `${path}.F`)
    if (typeof node.type === 'function') {
      const name = node.type.name || 'Fn'
      const compPath = `${path}/${name}:${node.props?.key ?? ''}`
      if (node.type.prototype?.render) {
        const inst = new node.type({ ...node.props, children: node.children })
        return expand(inst.render(), compPath)
      }
      activePath = compPath
      hookIdx = 0
      const out = node.type({ ...node.props, children: node.children })
      return expand(out, compPath)
    }
    if (node.type === 'button' && node.props?.['aria-haspopup'] === 'menu' && node.props?.ref && typeof node.props.ref === 'object' && node.props.ref.current === null) {
      node.props.ref.current = {
        getBoundingClientRect: () => ({ left: 40, top: 40, right: 200, bottom: 72, width: 160, height: 32 }),
        focus() {},
        contains: () => false,
        closest: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        children: [],
        scrollTop: 0,
      }
    }
    return { ...node, children: expand(node.children ?? [], `${path}.${node.type}`) }
  }

  const runEffects = () => {
    for (const [key, cleanup] of [...activeCleanups.entries()]) {
      if (!effects.has(key)) {
        cleanup()
        activeCleanups.delete(key)
        prevDeps.delete(key)
      }
    }
    for (const [key, { fn, deps }] of effects.entries()) {
      if (!depsChanged(prevDeps.get(key), deps)) continue
      activeCleanups.get(key)?.()
      prevDeps.set(key, deps)
      const cleanup = fn()
      if (typeof cleanup === 'function') activeCleanups.set(key, cleanup)
      else activeCleanups.delete(key)
    }
    effects.clear()
  }

  return {
    React,
    render(el) {
      effects.clear()
      const tree = expand(el)
      runEffects()
      return tree
    },
    unmount() {
      for (const cleanup of activeCleanups.values()) cleanup()
      activeCleanups.clear()
      prevDeps.clear()
      states.clear()
      effects.clear()
    },
  }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const c of node.children ?? []) findAll(c, pred, out)
  return out
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

const iconStub = () => null
const primitivesStub = {
  IconAgentPresetOutlineMedium: iconStub,
  IconArchiveOutlineMedium: iconStub,
  IconPersonalizationOutlineMedium: iconStub,
  IconSettingsOutlineMedium: iconStub,
  IconUserOutlineMedium: iconStub,
  MarkdownText: () => null,
  FishLogo: () => null,
  writeClipboard: async () => true,
  UserMessageContent: () => null,
}

async function withGlobals(fn) {
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const winListeners = new Map()
  const docListeners = new Map()
  const add = (map, type, listener) => {
    if (!map.has(type)) map.set(type, new Set())
    map.get(type).add(listener)
  }
  const remove = (map, type, listener) => map.get(type)?.delete(listener)
  globalThis.window = {
    addEventListener: (t, l) => add(winListeners, t, l),
    removeEventListener: (t, l) => remove(winListeners, t, l),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    innerWidth: 1280,
    innerHeight: 800,
  }
  globalThis.document = {
    body: { dataset: {}, hasAttribute: () => false },
    documentElement: { addEventListener() {}, removeEventListener() {} },
    querySelectorAll: () => [],
    addEventListener: (t, l) => add(docListeners, t, l),
    removeEventListener: (t, l) => remove(docListeners, t, l),
  }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  try {
    return await fn({ winListeners, docListeners })
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
  }
}

function makeLocale(active = 'zh') {
  const dicts = new Map()
  let current = active
  return {
    setActive(next) { current = next },
    register(ns, lang, map) {
      if (!dicts.has(ns)) dicts.set(ns, new Map())
      dicts.get(ns).set(String(lang).toLowerCase(), map)
      return () => dicts.get(ns)?.delete(String(lang).toLowerCase())
    },
    getLocale() { return { active: current, locales: [{ id: 'en', label: 'English' }, { id: 'zh', label: '简体中文' }] } },
    bind(ns) {
      return (key, params) => {
        const text = dicts.get(ns)?.get(String(current).toLowerCase())?.[key] ?? key
        return params ? text.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m)) : text
      }
    },
  }
}

test('IM helpers: connTitle never translates arbitrary account names, chatDisplay distinguishes unnamed groups, and state separation works', async () => {
  const code = await loadBundle(`
    import './src/client/locales/all.js'
    export { installLocale } from './src/client/i18n.js'
    export { connTitle, chatDisplay, sortChats, stateOf, stateText, failedSendsOf } from './src/client/im-page.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { installLocale, connTitle, chatDisplay, sortChats, stateOf, stateText, failedSendsOf } = mod.exports

  const locale = makeLocale('zh')
  const off = installLocale(locale)
  try {
    // External account name matching an i18n key must NEVER be passed through t().
    assert.equal(connTitle({ platform: 'telegram', account: { name: 'Settings' } }), 'Settings')
    // Exact platform name or empty falls back to translated platform label.
    assert.equal(connTitle({ platform: 'weixin', account: { name: 'WeChat' } }), '微信')
    assert.equal(connTitle({ platform: 'feishu', account: null }), '飞书 / Lark')

    // Unnamed groups must NEVER be labeled Direct message (私聊).
    const unnamedGroup = chatDisplay({ paired: [] }, 'oc_abc123456', { kind: 'group', title: '' })
    assert.equal(unnamedGroup.name, '群聊')
    assert.equal(unnamedGroup.id, 'oc_abc123456')

    const keyAsTitle = chatDisplay({ paired: [] }, 'qq_grp_999', { kind: 'group', title: 'qq_grp_999' })
    assert.equal(keyAsTitle.name, '群聊')
    assert.equal(keyAsTitle.id, 'qq_grp_999')

    // Sorting puts unbound groups first, then bound groups, then direct chats.
    const sorted = sortChats({
      dm1: { kind: 'direct', title: 'Alice', at: 30 },
      gBound: { kind: 'group', title: 'Bound', target: { roomId: 'r1' }, at: 40 },
      gUnbound: { kind: 'group', title: '', target: null, at: 10 },
    })
    assert.deepEqual(sorted.map(([k]) => k), ['gUnbound', 'gBound', 'dm1'])

    // Connection status vs outbound failedSends & offReason.
    const conn = { id: 'im_1', enabled: true }
    const lockedStatus = { state: 'off', connection: { state: 'off' }, offReason: 'secrets-locked' }
    assert.equal(stateOf(conn, lockedStatus), 'off')
    assert.equal(stateText(conn, lockedStatus), '密钥已锁定')
    // secrets-locked takes precedence even when a stale transport error remained in connection.state.
    const staleErrLocked = { state: 'error', error: 'old socket error', connection: { state: 'error', error: 'old socket error' }, offReason: 'secrets-locked' }
    assert.equal(stateOf(conn, staleErrLocked), 'off')
    assert.equal(stateText(conn, staleErrLocked), '密钥已锁定')

    // Missing/deleted secret on unlocked store surfaces as error + Needs update (not misleading Secrets locked).
    const missingStatus = { state: 'off', connection: { state: 'off' }, offReason: 'missing-secrets' }
    assert.equal(stateOf(conn, missingStatus), 'error')
    assert.equal(stateText(conn, missingStatus), '需要更新')
    // Parked needsCredentials connection with off status without offReason does not fall through to Connecting.
    assert.equal(stateOf({ id: 'im_1', enabled: true, needsCredentials: true }, { state: 'off', connection: { state: 'off' } }), 'error')
    assert.equal(stateText({ id: 'im_1', enabled: true, needsCredentials: true }, { state: 'off', connection: { state: 'off' } }), '需要更新')

    const roStatus = { state: 'off', connection: { state: 'off' }, offReason: 'read-only' }
    assert.equal(stateOf(conn, roStatus), 'off')
    assert.equal(stateText(conn, roStatus), '正在另一个窗口中运行')
    const staleErrRo = { state: 'error', error: 'old socket error', connection: { state: 'error', error: 'old socket error' }, offReason: 'read-only' }
    assert.equal(stateOf(conn, staleErrRo), 'off')
    assert.equal(stateText(conn, staleErrRo), '正在另一个窗口中运行')

    const retryStatus = { state: 'retrying', connection: { state: 'retrying', error: 'timeout' } }
    assert.equal(stateOf(conn, retryStatus), 'retrying')
    assert.equal(stateText(conn, retryStatus), '正在重试：timeout')

    const deliveryFailStatus = {
      state: 'error',
      error: 'forbidden',
      connection: { state: 'ready', at: 1 },
      failedSends: [{ chatKey: 'c1', count: 2, error: 'forbidden', permanent: true, at: 2 }],
    }
    assert.equal(stateOf(conn, deliveryFailStatus), 'ready')
    assert.equal(failedSendsOf(deliveryFailStatus).length, 1)
    assert.equal(stateText(conn, deliveryFailStatus), '已连接')
    assert.equal(stateText(conn, { state: 'error', connection: { state: 'connecting' }, failedSends: deliveryFailStatus.failedSends }, { includeFailed: true }), '发送失败')
    assert.equal(stateText(conn, deliveryFailStatus, { includeFailed: true }), '发送失败')
  } finally {
    off()
  }
})

test('ImPage UX: PlatformTile single button, Credentials edit, WeChat QR re-auth/cancel/0-bot guard, failed deliveries, stale targets, confirm Dialog', async () => {
  const code = await loadBundle(`export { ImPage } from './src/client/im-page.js'`)
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { ImPage } = mod.exports

    const calls = []
    const qrWaiters = new Map()
    const resolveQrWait = (loginId, answer) => {
      const waiter = qrWaiters.get(loginId)
      if (!waiter) throw new Error(`no pending imLoginWait for ${loginId}`)
      qrWaiters.delete(loginId)
      waiter(answer)
    }
    const actions = {
      imUpdate: (id, patch) => { calls.push(['imUpdate', id, patch]); return Promise.resolve(true) },
      imRemove: (id) => { calls.push(['imRemove', id]); return Promise.resolve(true) },
      imRetry: (id, chatKey) => { calls.push(chatKey === undefined ? ['imRetry', id] : ['imRetry', id, chatKey]); return Promise.resolve(true) },
      imClearFailed: (id, chatKey) => { calls.push(['imClearFailed', id, chatKey]); return Promise.resolve(true) },
      imLoginStart: (payload) => {
        const loginId = `lid-${calls.filter(c => c[0] === 'imLoginStart').length + 1}`
        calls.push(['imLoginStart', payload, loginId])
        return Promise.resolve({ loginId, qr: `weixin://qr/${loginId}`, expiresAt: Date.now() + 60_000 })
      },
      imLoginWait: (payload) => {
        calls.push(['imLoginWait', payload])
        return new Promise(resolve => { qrWaiters.set(payload.loginId, resolve) })
      },
      imLoginCancel: (payload) => { calls.push(['imLoginCancel', payload]); return Promise.resolve(true) },
      openSettings: (...args) => calls.push(['openSettings', ...args]),
    }

    const roster = {
      bots: [{ id: 'b1', name: 'Chief' }, { id: 'b2', name: 'Writer' }],
      byId: { b1: { id: 'b1', name: 'Chief' }, b2: { id: 'b2', name: 'Writer' } },
      rooms: [{ id: 'r1', name: 'Ops', members: ['b1', 'b2'] }],
      im: {
        platforms: ['feishu', 'weixin'],
        connections: [
          {
            id: 'im_fs',
            platform: 'feishu',
            botId: 'deleted_bot',
            enabled: true,
            needsCredentials: true,
            settings: { domain: 'feishu', appId: 'cli_123' },
            account: { id: 'cli_123', name: 'MyFeishuBot' },
            paired: [],
            requests: [],
            chats: {
              oc_unnamed: { kind: 'group', title: '', target: { roomId: 'deleted_room' }, at: 1 },
            },
          },
          {
            id: 'im_wx',
            platform: 'weixin',
            botId: 'b1',
            enabled: true,
            settings: { baseUrl: 'https://ilinkai.weixin.qq.com/' },
            account: { id: 'wx_1', name: 'WeChat' },
            paired: [{ id: 'u1', name: 'Alice' }],
            requests: [],
            chats: {},
          },
        ],
      },
      imStatus: {
        im_fs: {
          state: 'error',
          error: 'forbidden',
          connection: { state: 'ready', at: 1 },
          failedSends: [{ chatKey: 'oc_unnamed', count: 2, error: 'forbidden', permanent: true, at: 2 }],
        },
        im_wx: {
          state: 'error',
          error: 'WeChat session expired; scan the QR code again',
          connection: { state: 'error', error: 'WeChat session expired; scan the QR code again', at: 1 },
        },
      },
    }

    const render = (r = roster) => harness.render(harness.React.createElement(ImPage, { roster: r, actions }))
    try {
    let tree = render()

    // 1. PlatformTile renders a single button per tile, shows "Add" when count > 0, and reflects actual ready/error state.
    const tiles = findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-im-tile'))
    assert.equal(tiles.length, 2)
    assert.equal(findAll(tiles[0], n => n.type === 'button').length, 1, 'no nested duplicate button inside PlatformTile')
    assert.equal(tiles[0].props['data-state'], 'ready', 'feishu tile reflects ready connection')
    assert.match(textOf(tiles[0]), /Add/)
    assert.equal(tiles[1].props['data-state'], 'error', 'weixin tile reflects errored connection, not false ready')

    // 2. BotRow shows "Delivery failed" (not "Could not connect") and "Bot removed" warning tag for deleted Bot.
    const botRows = findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-im-bot'))
    assert.equal(botRows.length, 2)
    assert.match(textOf(botRows[0]), /Delivery failed/)
    assert.doesNotMatch(textOf(botRows[0]), /Could not connect/)
    assert.equal(botRows[0].props['data-missing'], true)
    assert.match(textOf(botRows[0]), /Bot removed/)

    // 3. Open Feishu DetailView: auto-opens Credentials because needsCredentials=true, shows failed deliveries + Dismiss/Retry, and confirm Dialog for Remove IM bot.
    botRows[0].props.onClick()
    tree = render()
    assert.match(textOf(tree), /Re-enter all credentials to reconnect\./)
    assert.match(textOf(tree), /Failed deliveries/)
    assert.match(textOf(tree), /Group chat/)
    assert.match(textOf(tree), /Target removed/)

    const retryBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Retry')[0]
    assert.ok(retryBtn && !retryBtn.props.disabled, 'Retry button enabled for failed delivery on enabled connection')
    retryBtn.props.onClick()
    assert.deepEqual(calls.at(-1), ['imRetry', 'im_fs', 'oc_unnamed'], 'per-chat Retry scopes imRetry to item.chatKey')
    await new Promise(r => setTimeout(r, 0))
    const disabledRoster = {
      ...roster,
      im: { ...roster.im, connections: roster.im.connections.map(c => (c.id === 'im_fs' ? { ...c, enabled: false } : c)) },
    }
    const disabledTree = render(disabledRoster)
    const disabledRetryBtn = findAll(disabledTree, n => n.type === 'button' && textOf(n) === 'Retry')[0]
    assert.equal(disabledRetryBtn.props.disabled, true, 'per-chat Retry is disabled when connection is turned off')
    tree = render()

    const dismissBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Dismiss')[0]
    assert.ok(dismissBtn, 'Dismiss button rendered for failed delivery')
    dismissBtn.props.onClick()
    assert.deepEqual(calls.at(-1), ['imClearFailed', 'im_fs', 'oc_unnamed'])
    await new Promise(r => setTimeout(r, 0))
    tree = render()

    // Remove IM bot opens canonical alertdialog Dialog instead of bare double-click, and surfaces imRemove errors inside the dialog.
    const removeTrigger = findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-im-remove'))[0]
    removeTrigger.props.onClick()
    tree = render()
    const alertDialog = findAll(tree, n => n.props?.role === 'alertdialog')[0]
    assert.ok(alertDialog, 'canonical alertdialog Dialog opened for Remove IM bot')
    assert.equal(calls.some(c => c[0] === 'imRemove'), false, 'imRemove not called until dialog confirmed')
    const prevRemove = actions.imRemove
    actions.imRemove = async () => { throw new Error('remove failed on disk') }
    const confirmRemoveBtn = findAll(alertDialog, n => n.type === 'button' && textOf(n) === 'Remove')[0]
    confirmRemoveBtn.props.onClick()
    await new Promise(r => setTimeout(r, 0))
    tree = render()
    const errDialog = findAll(tree, n => n.props?.role === 'alertdialog')[0]
    assert.ok(errDialog && textOf(errDialog).includes('remove failed on disk'), 'imRemove error is visible inside the confirmation Dialog')
    const cancelRemoveBtn = findAll(errDialog, n => n.type === 'button' && textOf(n) === 'Cancel')[0]
    cancelRemoveBtn.props.onClick()
    actions.imRemove = prevRemove
    tree = render()

    // Back to root, then open WeChat DetailView: errored WeChat shows "Scan QR again" instead of "Try again",
    // and when fenced with needsCredentials=true shows QR-specific banner copy (not credential-form copy).
    const backBtn = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Back')[0]
    backBtn.props.onClick()
    const wxNeedsCredsRoster = {
      ...roster,
      im: {
        ...roster.im,
        connections: roster.im.connections.map(c => (c.id === 'im_wx' ? { ...c, needsCredentials: true } : c)),
      },
    }
    tree = render(wxNeedsCredsRoster)
    const wxRow = findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-im-bot'))[1]
    wxRow.props.onClick()
    tree = render(wxNeedsCredsRoster)
    assert.match(textOf(tree), /Scan the QR code again to reconnect\./)
    assert.doesNotMatch(textOf(tree), /Re-enter all credentials to reconnect\./)
    assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === 'Try again').length, 0, 'needsCredentials WeChat does not offer futile Try again')
    // When WeChat is errored without needsCredentials (e.g. parked durability retry / transient network failure),
    // DetailView offers BOTH Try again (imRetry) and Scan QR again.
    tree = render(roster)
    assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === 'Try again').length, 1, 'non-needsCredentials errored WeChat offers Try again for im-retry recovery')
    const rescanBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Scan QR again')[0]
    assert.ok(rescanBtn, 'errored WeChat offers Scan QR again')
    rescanBtn.props.onClick()
    tree = render()
    await new Promise(r => setTimeout(r, 0))
    tree = render()
    const reauthStart = calls.filter(c => c[0] === 'imLoginStart').at(-1)
    assert.deepEqual(reauthStart[1], { platform: 'weixin', connId: 'im_wx' })
    const reauthWait = calls.filter(c => c[0] === 'imLoginWait').at(-1)
    assert.deepEqual(reauthWait[1], { platform: 'weixin', connId: 'im_wx', loginId: reauthStart[2] })

    // Cancelling QR re-auth triggers imLoginCancel on unmount.
    const cancelQr = findAll(tree, n => n.type === 'button' && textOf(n) === 'Cancel')[0]
    cancelQr.props.onClick()
    tree = render()
    assert.equal(calls.some(c => c[0] === 'imLoginCancel' && c[1].platform === 'weixin' && c[1].loginId === reauthStart[2]), true)

    // Re-open QR re-auth and complete with { status: 'done' }: closes QR panel cleanly without calling imUpdate.
    const rescanBtn2 = findAll(tree, n => n.type === 'button' && textOf(n) === 'Scan QR again')[0]
    rescanBtn2.props.onClick()
    tree = render()
    await new Promise(r => setTimeout(r, 0))
    tree = render()
    const reauthStart2 = calls.filter(c => c[0] === 'imLoginStart').at(-1)
    const updatesBeforeDone = calls.filter(c => c[0] === 'imUpdate').length
    resolveQrWait(reauthStart2[2], { status: 'done', id: 'im_wx' })
    await new Promise(r => setTimeout(r, 0))
    tree = render()
    assert.equal(findAll(tree, n => n.props?.className === 'bt-im-qr-box').length, 0, 'QR box closes after done')
    assert.equal(calls.filter(c => c[0] === 'imUpdate').length, updatesBeforeDone, 'QR done does not invoke post-done imUpdate')

    // 4. AddView WeChat QR: switching Talks-to Bot cancels the old loginId and restarts QR bound immutably to the new Bot,
    //    and completing { status: 'done', id } returns to root without any racy post-done imUpdate.
    const backFromWx = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Back')[0]
    backFromWx.props.onClick()
    tree = render()
    const wxAddTile = findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-im-tile'))[1]
    wxAddTile.props.onClick()
    tree = render()
    await new Promise(r => setTimeout(r, 0))
    tree = render()
    const addStart1 = calls.filter(c => c[0] === 'imLoginStart').at(-1)
    assert.deepEqual(addStart1[1], { platform: 'weixin', botId: 'b1' }, 'initial QR login bound to b1')
    // Switch Talks-to Bot from b1 to b2 while QR login is pending.
    const pickerTrigger = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Talks to')[0]
    assert.ok(pickerTrigger, 'Talks to picker rendered in WeChat AddView')
    pickerTrigger.props.onClick()
    tree = render()
    tree = render()
    const writerItem = findAll(tree, n => n.type === 'button' && textOf(n).includes('Writer'))[0]
    assert.ok(writerItem, 'Writer bot option present in picker')
    writerItem.props.onClick()
    tree = render()
    await new Promise(r => setTimeout(r, 0))
    tree = render()
    assert.equal(
      calls.some(c => c[0] === 'imLoginCancel' && c[1].platform === 'weixin' && c[1].loginId === addStart1[2]),
      true,
      'switching Talks-to Bot cancels the previous QR loginId',
    )
    const addStart2 = calls.filter(c => c[0] === 'imLoginStart').at(-1)
    assert.deepEqual(addStart2[1], { platform: 'weixin', botId: 'b2' }, 'fresh QR login bound immutably to b2')
    const addWait2 = calls.filter(c => c[0] === 'imLoginWait').at(-1)
    assert.deepEqual(addWait2[1], { platform: 'weixin', botId: 'b2', loginId: addStart2[2] })
    const updatesBeforeAddDone = calls.filter(c => c[0] === 'imUpdate').length
    resolveQrWait(addStart2[2], { status: 'done', id: 'im_wx_new' })
    await new Promise(r => setTimeout(r, 0))
    tree = render()
    assert.equal(calls.filter(c => c[0] === 'imUpdate').length, updatesBeforeAddDone, 'completing QR AddView does not call racy post-done imUpdate')
    assert.equal(findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-im-tile')).length, 2, 'QR done navigates back to IM root')

    // 5. WeChat AddView with 0 Bots shows Create a Bot first without calling imLoginStart.
    harness.unmount()
    calls.length = 0
    const emptyRoster = { ...roster, bots: [], byId: {}, im: { platforms: ['weixin'], connections: [] }, imStatus: {} }
    tree = render(emptyRoster)
    const wxTile = findAll(tree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-im-tile'))[0]
    wxTile.props.onClick()
    tree = render(emptyRoster)
    assert.match(textOf(tree), /Create a Bot first/)
    assert.equal(calls.filter(c => c[0] === 'imLoginStart').length, 0)
    } finally {
      harness.unmount()
    }
  })
})

test('Settings overview, rail status, and palette surface IM requests, errors, ready count, bilingual aliases and bot names', async () => {
  const code = await loadBundle(`
    import './src/client/locales/all.js'
    export { installLocale } from './src/client/i18n.js'
    export { SettingsPages } from './src/client/settings.js'
    export { OverviewPage } from './src/client/settings-overview.js'
    export { searchHits, entityEntries } from './src/client/settings-palette.js'
  `)
  await withGlobals(async () => {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { installLocale, SettingsPages, OverviewPage, searchHits, entityEntries } = mod.exports

    const roster = {
      bots: [{ id: 'b1', name: 'Chief', model: 'deepseek/deepseek-chat' }],
      byId: { b1: { id: 'b1', name: 'Chief', model: 'deepseek/deepseek-chat' } },
      mainBotIds: ['b1'],
      rooms: [],
      roomsById: {},
      models: [{ ref: 'deepseek/deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek', providerName: 'DeepSeek' }],
      prefs: { theme: 'deepseek' },
      connectors: { connectors: [], mail: { accounts: [] } },
      phone: { on: true, status: 'online', phones: [{ id: 'p1', connected: true }] },
      im: {
        platforms: ['weixin', 'feishu', 'wecom', 'dingtalk', 'telegram', 'qq', 'discord', 'slack'],
        connections: [
          { id: 'c1', platform: 'telegram', botId: 'b1', enabled: true, account: { name: '@my_bot' }, paired: [], requests: [{ id: 'u1', name: 'Bob' }], chats: {} },
          { id: 'c2', platform: 'feishu', botId: 'b1', enabled: true, account: { name: 'FeishuOps' }, paired: [], requests: [], chats: {} },
          { id: 'c3', platform: 'discord', botId: 'b1', enabled: false, account: { name: 'OffBot' }, paired: [], requests: [], chats: {} },
        ],
      },
      imStatus: {
        c1: { state: 'ready', connection: { state: 'ready', at: 1 } },
        c2: { state: 'error', error: 'invalid token', connection: { state: 'error', error: 'invalid token', at: 1 } },
        c3: { state: 'off', connection: { state: 'off', at: 1 } },
      },
    }

    // 1. Settings palette: bilingual aliases + @my_bot search + pageAvailable('im') guard.
    const locale = makeLocale('zh')
    const off = installLocale(locale)
    try {
      const aliasQueries = [
        ['微信', 'im:weixin'],
        ['wx', 'im:weixin'],
        ['飞书', 'im:feishu'],
        ['lark', 'im:feishu'],
        ['企微', 'im:wecom'],
        ['钉钉', 'im:dingtalk'],
        ['电报', 'im:telegram'],
        ['tg', 'im:telegram'],
        ['企鹅', 'im:qq'],
        ['discord', 'im:discord'],
        ['slack', 'im:slack'],
      ]
      for (const [query, expectedId] of aliasQueries) {
        const hits = searchHits(query, { roster })
        assert.ok(hits.some(hit => hit.id === expectedId), `query "${query}" should find ${expectedId}, got: ${hits.map(h => h.id).join(', ')}`)
      }
      const botHits = searchHits('@my_bot', { roster })
      assert.ok(botHits.some(hit => hit.id === 'im:conn:c1' && hit.title === '@my_bot'), 'searching @my_bot finds existing IM connection')
      const blocked = entityEntries({ roster, pageAvailable: p => p !== 'im' })
      assert.equal(blocked.some(entry => entry.page === 'im'), false, 'IM entities hidden when pageAvailable("im") is false')
    } finally {
      off()
    }

    // 2. OverviewPage: Connect tile counts ONLY ready IM bots (+ online phone = 2, not 4!), chips carry status tones, Attention surfaces pending requests & errored IM bot.
    try {
      const navigated = []
      const icons = new Proxy({}, { get: () => iconStub })
      const overviewTree = harness.render(harness.React.createElement(OverviewPage, {
        roster,
        actions: { openSettings: (...args) => navigated.push(args) },
        run: p => p,
        icons,
        hasProviders: false,
        needsModel: false,
        narrow: true,
        homeGroups: [],
        homeStatus: () => null,
        onHomeOpen: () => {},
        onNavigate: (...args) => navigated.push(args),
      }))
      const connectTile = findAll(overviewTree, n => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('bt-ov-tile') && textOf(n).includes('Connect'))[0]
      assert.ok(connectTile)
      const connectValue = findAll(connectTile, n => n.props?.className === 'bt-ov-value')[0]
      assert.equal(connectValue.children[0], 2, 'Connect tile counts 1 ready IM bot + 1 online phone = 2')
      const chips = findAll(connectTile, n => n.props?.className === 'bt-ov-chip')
      assert.ok(chips.some(c => textOf(c) === 'Telegram' && c.props['data-tone'] === 'warn'), 'Telegram chip warns when pairing request is pending')
      assert.ok(chips.some(c => textOf(c) === 'Feishu / Lark' && c.props['data-tone'] === 'warn'), 'Feishu chip warns when errored')

      const alerts = findAll(overviewTree, n => n.props?.className === 'bt-ov-alert')
      assert.ok(alerts.some(a => textOf(a).includes('1 IM pairing request') && textOf(a).includes('Review')))
      assert.ok(alerts.some(a => textOf(a).includes('FeishuOps') && textOf(a).includes('Open')))

      // Overview Attention also surfaces ready IM connections that have failed outbound deliveries.
      const failedRoster = {
        ...roster,
        imStatus: {
          ...roster.imStatus,
          c1: {
            state: 'error',
            error: 'rate limited',
            connection: { state: 'ready', at: 1 },
            failedSends: [{ chatKey: 'u1', count: 1, error: 'rate limited', permanent: false, at: 2 }],
          },
        },
      }
      const failedOverview = harness.render(harness.React.createElement(OverviewPage, {
        roster: failedRoster,
        actions: { openSettings: (...args) => navigated.push(args) },
        run: p => p,
        icons,
        hasProviders: false,
        needsModel: false,
        narrow: true,
        homeGroups: [],
        homeStatus: () => null,
        onHomeOpen: () => {},
        onNavigate: (...args) => navigated.push(args),
      }))
      const failedAlerts = findAll(failedOverview, n => n.props?.className === 'bt-ov-alert')
      assert.ok(failedAlerts.some(a => textOf(a).includes('@my_bot') && textOf(a).includes('Delivery failed')),
        'Overview Attention lists ready IM bot with failed deliveries')

      // 3. SettingsPages rail groupStatus('connect'): pending request count takes priority over green phoneConnected.
      const frameRef = { current: { querySelector: () => null, addEventListener() {}, removeEventListener() {} } }
      const settingsTree = harness.render(harness.React.createElement(SettingsPages, {
        page: 'overview',
        id: null,
        roster,
        actions: { openSettings() {}, closeSettings() {} },
        dsh: { ownWindow: true, sections: [], renderSlot: () => null },
        useUpdate: sel => sel({}),
        frameRef,
      }))
      const connectNavBtn = findAll(settingsTree, n => n.type === 'button' && n.props?.className === 'bt-settings-item' && textOf(n).includes('Connect'))[0]
      assert.ok(connectNavBtn)
      const badge = findAll(connectNavBtn, n => n.props?.className === 'bt-settings-count' && n.props['data-tone'] === 'warn')[0]
      assert.ok(badge && textOf(badge) === '1', 'Connect rail badge surfaces pending IM pairing count ahead of phoneConnected')
    } finally {
      harness.unmount()
    }
  })
})
