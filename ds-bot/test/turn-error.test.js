import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// The repair card of a failed Bot turn, bundled once and rendered with a stateful
// stand-in React: useState slots persist across renders, so a click and the next render
// see the same state the real React would keep. Effects run after each render, when
// their dependencies changed, as the real React would run them.
const { outputFiles } = await build({
  stdin: {
    contents: [
      "import './src/client/locales/all.js'",
      "export { FailureCell, GroupFailureEvent, accountModel, failureFacts, failureText, fixesFor, retryShown } from './src/client/turn-error.js'",
      "export { extractProviderReason, shouldShowProviderReason } from './src/client/diagnostics.js'",
      "export { installLocale } from './src/client/i18n.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
// Hook slots per component, by its place among the components above it.
const slots = new Map()
let scope = ''
let cursor = 0
const hook = (make) => {
  if (!slots.has(scope)) slots.set(scope, [])
  const list = slots.get(scope)
  const i = cursor++
  if (list[i] === undefined) list[i] = make()
  return list[i]
}
const effects = []
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useState(initial) {
    const slot = hook(() => ({ v: typeof initial === 'function' ? initial() : initial }))
    return [slot.v, (v) => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
  },
  useRef: initial => hook(() => ({ current: initial })),
  useEffect(effect, deps) {
    const slot = hook(() => ({ deps: null }))
    if (deps === undefined || slot.deps === null || deps.some((dep, i) => !Object.is(dep, slot.deps[i]))) {
      slot.deps = deps ?? null
      effects.push(effect)
    }
  },
  useMemo: make => make(), useCallback: fn => fn, useLayoutEffect() {}, useSyncExternalStore: (subscribe, get) => get(), useId: () => 'id',
}
const copied = []
// Timers the card set, for a test to run.
const timers = []
const storageMap = new Map()
const sessionStorageMap = new Map()
let localStorageQuotaError = false
let sessionStorageQuotaError = false
let localStorageGetCount = 0
let sessionStorageGetCount = 0
const mockStorage = {
  getItem: (key) => {
    localStorageGetCount += 1
    return storageMap.has(key) ? storageMap.get(key) : null
  },
  setItem: (key, value) => {
    if (localStorageQuotaError) throw new Error('QuotaExceededError')
    storageMap.set(key, String(value))
  },
  removeItem: (key) => { storageMap.delete(key) },
}
const mockSessionStorage = {
  getItem: (key) => {
    sessionStorageGetCount += 1
    return sessionStorageMap.has(key) ? sessionStorageMap.get(key) : null
  },
  setItem: (key, value) => {
    if (sessionStorageQuotaError) throw new Error('QuotaExceededError')
    sessionStorageMap.set(key, String(value))
  },
  removeItem: (key) => { sessionStorageMap.delete(key) },
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  localStorage: mockStorage,
  sessionStorage: mockSessionStorage,
  navigator: { clipboard: { writeText: async (text) => { copied.push(text) } } },
  setTimeout: (run) => { timers.push(run); return timers.length },
  clearTimeout: () => {},
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { FailureCell, GroupFailureEvent, accountModel, failureFacts, failureText, fixesFor, retryShown, extractProviderReason, shouldShowProviderReason, installLocale } = module.exports

const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}
// Runs the function components in a tree, keeping each element with its output.
const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type !== 'function') return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
  const outer = [scope, cursor]
  scope = `${scope}/${node.type.name}:${node.props.key ?? ''}`
  cursor = 0
  try {
    return { ...node, props: { ...node.props, children: [expand(node.type(node.props))] } }
  } finally {
    [scope, cursor] = outer
  }
}
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

const models = [
  { ref: 'deepseek-official/deepseek-chat', provider: 'deepseek-official', providerName: 'DeepSeek', name: 'DeepSeek Chat' },
  { ref: 'router/flash', provider: 'router', providerName: 'Router', name: 'Flash' },
]

// `blocked` is what the host's state view carries on the Bot; `later` adds a turn after
// the failed one; `account` is the shell account snapshot's view, which a test may change
// between renders; `asked` marks the failed turn, or the turns listed, as ones another
// Bot asked for.
function cell({ code, message = '', turn = 3, blocked, model = models[0].ref, later = false, signIn = true, account, sessionId = 'chief-part', bot: botPatch = {}, catalog = models, defaultModel = null, asked = false, rooms = [] } = {}) {
  slots.clear()
  effects.length = 0
  const calls = []
  const bot = { id: 'chief', name: 'Chief', model, sessionId: 'chief-part', blocked, ...botPatch }
  const byId = Object.fromEntries([...(bot.parts ?? []), 'chief-part', 'chief'].map(id => [id, bot]))
  const roster = { ready: true, byId, bots: [bot], rooms, roomsById: {}, models: catalog, defaultModel, exchangeTurns: asked ? { [sessionId]: asked === true ? [turn] : asked } : {} }
  const ops = account ? { hooks: { account: { subscribe: () => () => {}, getSnapshot: () => ({ view: account }) } } } : {}
  const actions = {
    resume: async (id) => { calls.push(['resume', id]); if (actions.failResume) throw new Error(actions.failResume) },
    newPart: async (id, sid, options) => { calls.push(options ? ['newPart', id, sid, { ...options }] : ['newPart', id, sid]); if (actions.failNewPart) throw new Error(actions.failNewPart) },
    updateBot: async (id, patch) => { calls.push(['updateBot', id, { ...patch }]); if (actions.failUpdate) throw new Error(actions.failUpdate) },
    signIn: () => calls.push(['signIn']),
    canSignIn: () => signIn,
    signInEntry: () => (signIn ? { inject: () => ops } : null),
    showDetails: id => calls.push(['showDetails', id]),
    setProviderKey: (provider, value) => { calls.push(['key', provider, value]) },
    openModels: () => calls.push(['openModels']),
    openHarnessOnboarding: id => calls.push(['onboarding', id]),
  }
  const clock = later ? { [sessionId]: { [turn]: { first: 1 }, [turn + 1]: { first: 2 } } } : { [sessionId]: { [turn]: { first: 1 } } }
  const props = {
    node: { data: { kind: 'turn-error', seq: 9, time: 5, turn, step: 0, message, ...(code ? { code } : {}) } },
    sessionId, actions,
    useRoster: pick => pick(roster), useTurnClock: pick => pick(clock),
  }
  const render = () => {
    scope = ''
    cursor = 0
    const tree = expand(FailureCell(props))
    for (const effect of effects.splice(0)) effect()
    return tree
  }
  const buttons = tree => walk(tree, node => node.type === 'button' || node.type === 'a').map(node => ({ node, label: textOf(node), primary: String(node.props.className).includes('bt-send') }))
  const tech = tree => walk(tree, node => node.type === 'dd').map(textOf)
  return { render, buttons, tech, calls, actions, bot, roster }
}
const labels = list => list.filter(entry => !entry.node.props.className?.includes('bt-fail-copy')).map(entry => entry.label)

test('an AUTH block in another session gates Retry without replacing private failure facts', () => {
  const side = cell({ code: 'AUTH', blocked: { code: 'AUTH', sessionId: 'chief-part', requestId: 'private-request' } })
  const retryIsShown = () => labels(side.buttons(side.render())).includes('Retry')
  assert.ok(side.tech(side.render()).includes('private-request'))
  assert.equal(retryIsShown(), false)
  side.bot.blocked = { code: 'AUTH', roomId: 'desk', sessionId: 'desk-chief', requestId: 'group-request' }
  assert.ok(!side.tech(side.render()).includes('group-request'))
  assert.equal(retryIsShown(), false)
  side.bot.blocked = undefined
  assert.equal(retryIsShown(), true)
})

test('a hidden group failure still retries its original member session after credentials are repaired', () => {
  const room = { id: 'desk', memberSessions: { chief: 'desk-chief' }, parts: ['desk-chief', 'desk-chief-older'] }
  const side = cell({ code: 'AUTH', sessionId: 'desk-chief', rooms: [room], blocked: { code: 'AUTH', roomId: 'desk', sessionId: 'desk-chief' } })
  side.actions.resume = (id, target) => side.calls.push(['resume', id, { ...target }])
  assert.ok(labels(side.buttons(side.render())).includes('Enter the key again'))
  assert.ok(!labels(side.buttons(side.render())).includes('Retry'))
  side.bot.blocked = undefined
  const retry = side.buttons(side.render()).find(button => button.label === 'Retry')
  assert.ok(retry)
  retry.node.props.onClick()
  assert.deepEqual(side.calls, [['resume', 'chief', { sessionId: 'desk-chief', roomId: 'desk' }]])

  const retired = cell({ code: 'AUTH', sessionId: 'desk-chief-older', rooms: [room] })
  assert.ok(!labels(retired.buttons(retired.render())).includes('Retry'))
})

test('a missing key offers the key first, the sign-in and another model, but no retry while the host holds it', () => {
  const side = cell({ code: 'MISSING_CREDENTIAL', message: 'llm-deepseek: no API key for provider route', blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', at: 1 } })
  const tree = side.render()
  assert.match(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), /^Chief's model has no API key yet\.$/)
  const list = side.buttons(tree)
  assert.deepEqual(labels(list), ['Enter API key', 'Sign in with a DeepSeek account', 'Pick another model'])
  assert.equal(list[0].primary, true)
  assert.equal(list.filter(entry => entry.primary).length, 1)
  // The raw text is only under Technical details.
  assert.equal(walk(tree, node => node.props?.className === 'bt-fail-text').some(node => textOf(node).includes('no API key for provider')), false)
  assert.ok(side.tech(tree).includes('llm-deepseek: no API key for provider route'))
  list[1].node.props.onClick()
  list[2].node.props.onClick()
  assert.deepEqual(side.calls, [['signIn'], ['showDetails', 'chief-part']])
})

test('Enter API key opens the key card for the failing provider, with the DeepSeek link', () => {
  const side = cell({ code: 'MISSING_CREDENTIAL', blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', at: 1 } })
  side.buttons(side.render())[0].node.props.onClick()
  const [card] = walk(side.render(), node => node.props?.model !== undefined)
  assert.equal(card.props.model.provider, 'deepseek-official')
  assert.equal(card.props.model.providerName, 'DeepSeek')
  const [link] = walk(card, node => node.type === 'a')
  assert.equal(link.props.href, 'https://platform.deepseek.com/api_keys')
  assert.equal(link.props.target, '_blank')
  assert.match(textOf(card), /billed by usage; the account needs a balance first/)
  // The key goes to the failing provider.
  const [input] = walk(card, node => typeof node.props?.onChange === 'function' && node.props?.label !== undefined)
  input.props.onChange('sk-test-ok')
  const [save] = walk(side.render(), node => node.type === 'button' && textOf(node) === 'Save')
  save.props.onClick()
  assert.deepEqual(side.calls, [['key', 'deepseek-official', 'sk-test-ok']])
  // Saving closes the card again.
  card.props.onSaved()
  assert.equal(walk(side.render(), node => node.props?.model !== undefined).length, 0)
})

test('without the host key endpoint, Enter API key goes to the shell key editor of the official route', () => {
  const side = cell({ code: 'MISSING_CREDENTIAL', blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', at: 1 } })
  delete side.actions.setProviderKey
  side.buttons(side.render())[0].node.props.onClick()
  assert.deepEqual(side.calls, [['onboarding', 'deepseek-official']])
})

test('once the host no longer holds the failure, Retry leads and asks the Bot to go on once', async () => {
  const side = cell({ code: 'MISSING_CREDENTIAL' })
  const list = side.buttons(side.render())
  assert.equal(list[0].label, 'Retry')
  assert.equal(list[0].primary, true)
  list[0].node.props.onClick()
  await tick()
  const [again] = side.buttons(side.render())
  assert.equal(again.label, 'Retrying…')
  assert.equal(again.node.props.disabled, true)
  assert.deepEqual(side.calls, [['resume', 'chief']])
})

test('a failed retry says why and can be tried again', async () => {
  const side = cell({ code: 'SERVER' })
  side.actions.failResume = 'DS Bot is still loading this chat.'
  side.buttons(side.render())[0].node.props.onClick()
  await tick()
  const tree = side.render()
  assert.match(textOf(walk(tree, node => node.props?.className === 'bt-fail-error')[0]), /still loading/)
  assert.equal(side.buttons(tree)[0].node.props.disabled, false)
})

test('AUTH names the provider and status from the host, and never shows the raw message', () => {
  const side = cell({ code: 'AUTH', message: 'Authentication Fails (sk-... is invalid)', blocked: { code: 'AUTH', status: 401, requestId: 'req-1', provider: 'deepseek-official', at: 1 } })
  const tree = side.render()
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), 'DeepSeek did not accept the current API key (401).')
  assert.deepEqual(labels(side.buttons(tree)), ['Enter the key again', 'Use a DeepSeek account instead', 'Pick another model'])
  assert.deepEqual(side.tech(tree), ['AUTH', '401', 'req-1'])
  assert.equal(JSON.stringify(tree).includes('Authentication Fails'), false)
})

test('QUOTA takes its provider and status from the failure, and tops up only the official route', () => {
  const router = cell({ code: 'QUOTA', model: models[1].ref, blocked: { code: 'QUOTA', provider: 'router', at: 1 } })
  let tree = router.render()
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), 'Router is out of balance or quota.')
  assert.deepEqual(labels(router.buttons(tree)), ['Retry'])
  const official = cell({ code: 'QUOTA', blocked: { code: 'QUOTA', status: 402, provider: 'deepseek-official', at: 1 } })
  tree = official.render()
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), 'DeepSeek is out of balance or quota (402).')
  const list = official.buttons(tree)
  assert.deepEqual(labels(list), ['Top up ↗', 'Retry'])
  assert.equal(list[0].node.props.href, 'https://platform.deepseek.com/top_up')
  assert.equal(list[0].node.props.target, '_blank')
  assert.deepEqual(list.map(entry => entry.primary).slice(0, 2), [true, false])
})

test('the account balance tops up on the account plugin page, when it gives one', () => {
  const linked = cell({ code: 'ACCOUNT_QUOTA', account: { status: 'credential-stored', links: { topUpUrl: 'https://platform.example/top_up', usageUrl: 'https://platform.example/usage' }, attempt: null } })
  const list = linked.buttons(linked.render())
  assert.deepEqual(labels(list), ['Top up ↗', 'Retry'])
  assert.equal(list[0].node.props.href, 'https://platform.example/top_up')
  const bare = cell({ code: 'ACCOUNT_QUOTA' })
  assert.deepEqual(labels(bare.buttons(bare.render())), ['Retry'])
})

test('an account sign-in failure asks to sign in again, or offers another model without the account plugin', () => {
  for (const code of ['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID']) {
    const side = cell({ code, blocked: { code, provider: 'deepseek-account', at: 1 } })
    const tree = side.render()
    assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), 'The DeepSeek account sign-in has expired.')
    const list = side.buttons(tree)
    assert.deepEqual(labels(list), ['Sign in again'])
    list[0].node.props.onClick()
    assert.deepEqual(side.calls, [['signIn']])
    const alone = cell({ code, signIn: false, blocked: { code, at: 1 } })
    assert.deepEqual(labels(alone.buttons(alone.render())), ['Pick another model'])
  }
})

// The account route next to the failing key route, as the account plugin lists it.
const withAccount = [
  ...models,
  { ref: 'deepseek-account/deepseek-v4-flash', provider: 'deepseek-account', providerName: 'DeepSeek account', name: 'V4 Flash' },
  { ref: 'deepseek-account/deepseek-v4-pro', provider: 'deepseek-account', providerName: 'DeepSeek account', name: 'V4 Pro' },
]

test('a sign-in started from the card moves the Bot onto the account route once the account is signed in', () => {
  for (const [code, label] of [['MISSING_CREDENTIAL', 'Sign in with a DeepSeek account'], ['AUTH', 'Use a DeepSeek account instead']]) {
    const view = { status: 'signed-out', links: null }
    const side = cell({ code, blocked: { code, provider: 'deepseek-official', at: 1 }, account: view, catalog: withAccount })
    side.buttons(side.render()).find(entry => entry.label === label).node.props.onClick()
    assert.deepEqual(side.calls, [['signIn']], code)
    // Nothing moves while the sign-in is under way, or after one that did not finish.
    view.status = 'signing-in'
    side.render()
    assert.deepEqual(side.calls, [['signIn']], code)
    view.status = 'credential-stored'
    side.render()
    side.render()
    assert.deepEqual(side.calls, [['signIn'], ['updateBot', 'chief', { model: 'deepseek-account/deepseek-v4-flash' }]], code)
    // The host lifts the block with the new model; going on is all that is left.
    side.bot.model = 'deepseek-account/deepseek-v4-flash'
    side.bot.blocked = undefined
    const list = side.buttons(side.render())
    assert.deepEqual(labels(list), ['Retry'], code)
    assert.equal(list[0].primary, true, code)
  }
})

test('the Bot takes the DSH default model when it is an account model', () => {
  const view = { status: 'signed-out' }
  const side = cell({ code: 'MISSING_CREDENTIAL', blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', at: 1 }, account: view, catalog: withAccount, defaultModel: 'deepseek-account/deepseek-v4-pro' })
  side.buttons(side.render()).find(entry => entry.label === 'Sign in with a DeepSeek account').node.props.onClick()
  view.status = 'credential-stored'
  side.render()
  assert.deepEqual(side.calls.at(-1), ['updateBot', 'chief', { model: 'deepseek-account/deepseek-v4-pro' }])
  assert.equal(accountModel({ models: withAccount, defaultModel: 'router/flash' }), 'deepseek-account/deepseek-v4-flash')
  assert.equal(accountModel({ models, defaultModel: null }), undefined)
})

test('already signed in, the card moves the Bot onto the account at once', () => {
  const side = cell({ code: 'MISSING_CREDENTIAL', blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', at: 1 }, account: { status: 'credential-stored' }, catalog: withAccount })
  const list = side.buttons(side.render())
  assert.deepEqual(labels(list), ['Enter API key', 'Use the DeepSeek account', 'Pick another model'])
  list[1].node.props.onClick()
  assert.deepEqual(side.calls, [['updateBot', 'chief', { model: 'deepseek-account/deepseek-v4-flash' }]])
})

test('the account models listed a moment after the sign-in still move the Bot; none for a while, the user picks', () => {
  const view = { status: 'signed-out' }
  const side = cell({ code: 'AUTH', blocked: { code: 'AUTH', provider: 'deepseek-official', at: 1 }, account: view })
  side.actions.refreshModels = () => side.calls.push(['refreshModels'])
  side.buttons(side.render()).find(entry => entry.label === 'Use a DeepSeek account instead').node.props.onClick()
  view.status = 'credential-stored'
  side.render()
  assert.deepEqual(side.calls, [['signIn'], ['refreshModels']])
  side.roster.models = withAccount
  side.render()
  assert.deepEqual(side.calls.at(-1), ['updateBot', 'chief', { model: 'deepseek-account/deepseek-v4-flash' }])

  const slow = cell({ code: 'AUTH', blocked: { code: 'AUTH', provider: 'deepseek-official', at: 1 }, account: view })
  view.status = 'signed-out'
  slow.buttons(slow.render()).find(entry => entry.label === 'Use a DeepSeek account instead').node.props.onClick()
  view.status = 'credential-stored'
  timers.length = 0
  slow.render()
  assert.deepEqual(slow.calls, [['signIn']])
  for (const run of timers.splice(0)) run()
  assert.deepEqual(slow.calls, [['signIn'], ['showDetails', 'chief-part']])
})

test('a model the user picked during the sign-in stands, and a failed move says why', async () => {
  const view = { status: 'signed-out' }
  const side = cell({ code: 'MISSING_CREDENTIAL', blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', at: 1 }, account: view, catalog: withAccount })
  side.buttons(side.render()).find(entry => entry.label === 'Sign in with a DeepSeek account').node.props.onClick()
  side.bot.model = 'router/flash'
  view.status = 'credential-stored'
  side.render()
  assert.deepEqual(side.calls, [['signIn']])

  const failing = cell({ code: 'MISSING_CREDENTIAL', blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', at: 1 }, account: { status: 'credential-stored' }, catalog: withAccount })
  failing.actions.failUpdate = 'Model deepseek-account/deepseek-v4-flash is not available.'
  failing.buttons(failing.render()).find(entry => entry.label === 'Use the DeepSeek account').node.props.onClick()
  await tick()
  assert.match(textOf(walk(failing.render(), node => node.props?.className === 'bt-fail-error')[0]), /not available/)
})

test('a failed turn another Bot asked for offers its fixes but no Retry', () => {
  const server = cell({ code: 'SERVER', asked: true })
  const tree = server.render()
  assert.deepEqual(labels(server.buttons(tree)), [])
  assert.equal(tree.props['data-settled'], '')
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), 'The model service failed.')
  const key = cell({ code: 'MISSING_CREDENTIAL', asked: true })
  const list = key.buttons(key.render())
  assert.deepEqual(labels(list), ['Enter API key', 'Sign in with a DeepSeek account', 'Pick another model'])
  assert.equal(list[0].primary, true)
  // A turn of the user's own in the same chat keeps its Retry.
  const own = cell({ code: 'SERVER', asked: [2] })
  assert.deepEqual(labels(own.buttons(own.render())), ['Retry'])
})

test('connection, rate and server failures retry; other codes keep a short line, not the raw text', () => {
  const cases = [
    ['TRANSPORT', 'Could not reach the model service.'],
    ['TIMEOUT', 'Could not reach the model service.'],
    ['RATE_LIMIT', 'Too many requests. Wait a moment, then try again.'],
    ['SERVER', 'The model service failed.'],
    ['SOMETHING_NEW', 'This turn failed.'],
    [undefined, 'This turn failed.'],
  ]
  for (const [code, text] of cases) {
    const side = cell({ code, message: 'socket hang up at 10.0.0.1' })
    const tree = side.render()
    assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), text, code)
    assert.deepEqual(labels(side.buttons(tree)), ['Retry'], code)
    assert.ok(side.tech(tree).includes('socket hang up at 10.0.0.1'), code)
  }
})

test('only a recognized input block offers Start a clean part without retrying the rejected turn', async () => {
  const code = 'INPUT_CONTENT_BLOCKED'
  const message = 'data_inspection_failed'
  const side = cell({
    code: 'INVALID_REQUEST', message,
    bot: { failures: { 'chief-part': { turn: 3, code, message } } },
  })
  const tree = side.render()
  assert.match(textOf(tree), /The model service blocked this input\./)
  const list = side.buttons(tree)
  assert.deepEqual(labels(list), ['Start a clean part'])
  assert.equal(list[0].primary, true)
  list[0].node.props.onClick()
  await tick()
  assert.deepEqual(side.calls, [['newPart', 'chief', 'chief-part']])

  for (const other of ['INVALID_REQUEST', 'CONTENT_POLICY', 'CONTENT_REFUSED']) {
    const rejected = cell({ code: other, message })
    assert.deepEqual(labels(rejected.buttons(rejected.render())), ['Retry'])
  }
  const readOnlyPart = cell({ code, bot: { sessionId: 'current', parts: ['chief-part', 'current'] } })
  assert.deepEqual(labels(readOnlyPart.buttons(readOnlyPart.render())), [])
  const unsupported = cell({ code })
  delete unsupported.actions.newPart
  assert.deepEqual(labels(unsupported.buttons(unsupported.render())), [])
})

test('CONTEXT_WINDOW_EXCEEDED offers Start a new part as primary recovery action, handles busy/error state, and localizes in Chinese', async () => {
  const side = cell({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Prompt is too long' })
  const tree = side.render()
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), 'This conversation no longer fits in the context window. Start a new part to continue.')
  const list = side.buttons(tree)
  assert.deepEqual(labels(list), ['Start a new part', 'Pick another model', 'Retry'])
  assert.equal(list[0].primary, true)
  assert.equal(list.filter(entry => entry.primary).length, 1)

  // Clicking Start a new part calls actions.newPart(bot.id, sessionId) and disables the button.
  list[0].node.props.onClick()
  await tick()
  const afterClick = side.buttons(side.render())
  assert.equal(afterClick[0].label, 'Starting a new part…')
  assert.equal(afterClick[0].node.props.disabled, true)
  assert.deepEqual(side.calls, [['newPart', 'chief', 'chief-part']])

  // A failed newPart shows the error and re-enables the button.
  const failing = cell({ code: 'CONTEXT_WINDOW_EXCEEDED' })
  failing.actions.failNewPart = 'Wait for the current turn to finish before starting a new part'
  failing.buttons(failing.render())[0].node.props.onClick()
  await tick()
  const errTree = failing.render()
  assert.match(textOf(walk(errTree, node => node.props?.className === 'bt-fail-error')[0]), /Wait for the current turn/)
  assert.equal(failing.buttons(errTree)[0].node.props.disabled, false)

  // Localized Chinese copy.
  const dicts = new Map()
  const off = installLocale({
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active: 'zh' }),
  })
  try {
    const zhSide = cell({ code: 'CONTEXT_WINDOW_EXCEEDED' })
    const zhTree = zhSide.render()
    assert.equal(textOf(walk(zhTree, node => node.props?.className === 'bt-fail-text')[0]), '这段对话已超出上下文窗口。换到新的一段即可继续。')
    assert.equal(labels(zhSide.buttons(zhTree))[0], '换到新的一段')
  } finally {
    off()
  }
})

test('NO_ADAPTER explains the missing model service, offers Pick another model, and localizes in Chinese', () => {
  const side = cell({ code: 'NO_ADAPTER', message: 'no adapter registered for provider "gone"' })
  const tree = side.render()
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), 'The model service this Bot is set to no longer exists')
  const list = side.buttons(tree)
  assert.deepEqual(labels(list), ['Pick another model', 'Retry'])
  assert.equal(list[0].primary, true)

  const dicts = new Map()
  const off = installLocale({
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active: 'zh' }),
  })
  try {
    const zhSide = cell({ code: 'NO_ADAPTER' })
    const zhTree = zhSide.render()
    assert.equal(textOf(walk(zhTree, node => node.props?.className === 'bt-fail-text')[0]), '这个 Bot 使用的模型服务已不存在')
    assert.equal(labels(zhSide.buttons(zhTree))[0], '换个模型')
  } finally {
    off()
  }
})

test('every failure code a Bot chat can show offers at least one button', () => {
  for (const code of ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID', 'TRANSPORT', 'TIMEOUT', 'RATE_LIMIT', 'SERVER', 'NO_ADAPTER', 'INTERRUPTED', 'CONTEXT_WINDOW_EXCEEDED', 'LOCAL_AGENT_SESSION_LOST', 'INVALID_REQUEST', 'OTHER']) {
    for (const blocked of [undefined, { code, at: 1 }]) {
      const side = cell({ code, blocked })
      assert.ok(labels(side.buttons(side.render())).length > 0, `${code} ${blocked ? 'blocked' : 'free'}`)
    }
  }
})

test('a failure a later turn or part moved past keeps its line and details, without buttons', () => {
  const later = cell({ code: 'AUTH', later: true, blocked: { code: 'AUTH', status: 401, at: 1 } })
  let tree = later.render()
  assert.equal(walk(tree, node => node.props?.className === 'bt-fail-actions').length, 0)
  assert.equal(tree.props['data-settled'], '')
  const older = cell({ code: 'SERVER', sessionId: 'chief-old', bot: { parts: ['chief-old', 'chief-part'] } })
  tree = older.render()
  assert.equal(walk(tree, node => node.props?.className === 'bt-fail-actions').length, 0)
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), 'The model service failed.')
  const outside = cell({ code: 'MISSING_CREDENTIAL', sessionId: 'room-1' })
  tree = outside.render()
  assert.equal(walk(tree, node => node.props?.className === 'bt-fail-actions').length, 0)
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), "This Bot's model has no API key yet.")
})

test('the host facts of another failure are not this one', () => {
  const side = cell({ code: 'QUOTA', blocked: { code: 'AUTH', status: 401, requestId: 'req-2', provider: 'router', at: 1 } })
  const tree = side.render()
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), 'DeepSeek is out of balance or quota.')
  assert.deepEqual(side.tech(tree), ['QUOTA'])
})

test('Copy puts the technical details on the clipboard in English', async () => {
  copied.length = 0
  const side = cell({ code: 'SERVER', message: 'upstream 503', blocked: undefined })
  const [copy] = walk(side.render(), node => String(node.props?.className).includes('bt-fail-copy'))
  copy.props.onClick()
  await tick()
  assert.deepEqual(copied, ['Code: SERVER\nMessage: upstream 503'])
})

test('a failed model-switch compaction offers retry, another model and settings', () => {
  const side = cell({ code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'compaction-basic: deepseek-official/deepseek-flash reserves 256000 completion tokens of its 20480-token context window' })
  const tree = side.render()
  assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), "The conversation could not be compacted for this model. Try again or choose another model.")
  const buttons = side.buttons(tree)
  assert.deepEqual(labels(buttons), ['Pick another model', 'Open model settings', 'Retry'])
  assert.equal(buttons.some(entry => entry.label === 'Retry'), true)
  buttons[1].node.props.onClick()
  assert.deepEqual(side.calls, [['openModels']])
})

test('the copy and fix tables go by code alone', () => {
  assert.equal(failureText('QUOTA', { provider: 'X', status: 429 }), 'X is out of balance or quota (429).')
  assert.equal(failureText('INVALID_CREDENTIAL', {}), 'This API key is not in the right format.')
  assert.deepEqual(Array.from(fixesFor('MISSING_CREDENTIAL', { canSignIn: false })), ['key', 'model'])
  assert.deepEqual(Array.from(fixesFor('INVALID_CREDENTIAL', {})), ['rekey', 'model'])
  assert.deepEqual(Array.from(fixesFor('QUOTA', { official: false })), [])
  assert.deepEqual(Array.from(fixesFor('AUTH', { canSignIn: true, onAccount: true })), [])
  assert.deepEqual(Array.from(fixesFor('ACCOUNT_SIGNED_OUT', { canSignIn: true, onAccount: true })), ['sign-in-again'])
  assert.equal(retryShown('AUTH', { code: 'AUTH' }), false)
  assert.equal(retryShown('AUTH', undefined), true)
  assert.equal(retryShown('QUOTA', { code: 'QUOTA' }), true)
  assert.deepEqual(Array.from(fixesFor('MODEL_SWITCH_COMPACTION_FAILED', {})), ['model', 'model-settings'])
  assert.equal(retryShown('MODEL_SWITCH_COMPACTION_FAILED', undefined), true)
  assert.equal(failureText('MODEL_SWITCH_COMPACTION_FAILED', {}), "The conversation could not be compacted for this model. Try again or choose another model.")
})

test('a content audit keeps its own copy and facts, and offers no key action', () => {
  assert.equal(failureText('CONTENT_POLICY', { provider: 'Router' }), 'Router blocked this request with its content filter. The API key is not the problem; edit the input or start a new chat.')
  assert.equal(failureText('CONTENT_POLICY', { provider: 'Router', status: 403 }), 'Router blocked this request with its content filter (403). The API key is not the problem; edit the input or start a new chat.')
  assert.deepEqual(Array.from(fixesFor('CONTENT_POLICY', { canSignIn: true, official: true })), [])
  assert.equal(retryShown('CONTENT_POLICY', undefined), true)
  const facts = Array.from(failureFacts({ code: 'CONTENT_POLICY', message: '内容审计命中风险规则', status: 403, requestId: 'req-1' }, undefined), entry => Array.from(entry))
  assert.deepEqual(facts, [
    ['Code', 'Code', 'CONTENT_POLICY'],
    ['HTTP status', 'HTTP status', '403'],
    ['Request ID', 'Request ID', 'req-1'],
    ['Message', 'Provider message', '内容审计命中风险规则'],
  ])
})

test('a streaming content refusal (DSH 0.2.2-rc.4 CONTENT_REFUSED) explains the refusal and offers no key action', () => {
  assert.equal(failureText('CONTENT_REFUSED', { provider: 'DeepSeek' }), 'DeepSeek refused this request under its content safety policy. Edit the input or start a new chat.')
  assert.equal(failureText('CONTENT_REFUSED', { provider: 'DeepSeek', status: 400 }), 'DeepSeek refused this request under its content safety policy (400). Edit the input or start a new chat.')
  assert.deepEqual(Array.from(fixesFor('CONTENT_REFUSED', { canSignIn: true, official: true })), [])
  assert.equal(retryShown('CONTENT_REFUSED', undefined), true)
})

test('the host correction reaches the card for the failed turn', () => {
  const body = 'upstream 403: content_policy_violation: 内容审计命中风险规则'
  const side = cell({
    code: 'AUTH', turn: 3,
    bot: { id: 'b', model: 'alt/other', failures: { 'chief-part': { turn: 3, code: 'CONTENT_POLICY', message: body, status: 403, requestId: 'req-7', provider: 'gateway', at: 1 } } },
  })
  const tree = side.render()
  assert.match(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), /gateway blocked this request with its content filter \(403\)/)
  assert.equal(side.buttons(tree).some(entry => /Enter the key again|Use a DeepSeek account|Pick another model/.test(entry.label)), false)
  assert.ok(side.tech(tree).includes(body))
  assert.ok(side.tech(tree).includes('req-7'))
})

// The words a Chinese interface may still show in English (design note, 用词).
const ENGLISH_ALLOWED = /\b(DeepSeek|DS Bot|Bot|Agent|API|Key|Harness|DSH|HTTP|Router|Chief)\b/gi

test('in a Chinese interface every repair card state reads in Chinese, outside Technical details', () => {
  const dicts = new Map()
  const off = installLocale({
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active: 'zh' }),
  })
  // Text shown to the user, leaving out Technical details and verbatim provider reasons.
  const shown = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(shown).join(' ')
    if (node.type === 'details' || node.props?.['data-provider-reason'] !== undefined) return ''
    return shown(node.props?.children)
  }
  try {
    const codes = ['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID', 'TRANSPORT', 'TIMEOUT', 'RATE_LIMIT', 'SERVER', 'NO_ADAPTER', 'INTERRUPTED', 'INPUT_CONTENT_BLOCKED', 'CONTEXT_WINDOW_EXCEEDED', 'REQUEST_TOO_LARGE', 'TOOL_HISTORY_INVALID', 'INVALID_REPLAY_STATE', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'UNSUPPORTED_CONTENT', 'MODEL_SWITCH_COMPACTION_FAILED', 'CONTENT_POLICY', 'CONTENT_REFUSED', 'INVALID_REQUEST', 'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_BUSY', 'LOCAL_AGENT_EXIT', 'LOCAL_AGENT_ERROR', 'LOCAL_AGENT_MODEL', 'LOCAL_AGENT_MODE', 'LOCAL_AGENT_SESSION_LOST', 'OTHER']
    const account = { status: 'credential-stored', links: { topUpUrl: 'https://platform.example/top_up' }, attempt: null }
    for (const code of codes) {
      for (const blocked of [undefined, { code, status: 401, requestId: 'req-1', provider: 'deepseek-official', at: 1 }]) {
        for (const later of [false, true]) {
          const side = cell({ code, blocked, later, account, message: 'raw provider text' })
          let tree = side.render()
          const key = side.buttons(tree).find(entry => entry.label === '填入 API Key' || entry.label === '重新填 Key')
          if (key) { key.node.props.onClick(); tree = side.render() }
          const left = shown(tree).replace(ENGLISH_ALLOWED, '')
          assert.doesNotMatch(left, /[A-Za-z]{2,}/, `${code} ${blocked ? 'blocked' : 'free'} ${later ? 'settled' : 'current'}: ${shown(tree)}`)
          const [summary] = walk(tree, node => node.type === 'summary')
          if (summary) assert.equal(textOf(summary), '技术详情')
        }
      }
    }
  } finally {
    off()
  }
})

test('a provider that is not in the catalog yet keeps a readable name in the key card', () => {
  const side = cell({ code: 'MISSING_CREDENTIAL', blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', at: 1 }, catalog: [models[1]] })
  side.buttons(side.render())[0].node.props.onClick()
  const [card] = walk(side.render(), node => node.props?.model !== undefined)
  assert.equal(card.props.model.provider, 'deepseek-official')
  assert.equal(card.props.model.providerName, 'DeepSeek')
})

test('INVALID_REQUEST surfaces the extracted provider reason and HTTP status, while AUTH never surfaces provider text', () => {
  const invalid = cell({
    code: 'INVALID_REQUEST',
    message: '400 {"error":{"message":"Unknown parameter: reasoning_effort (request_id: req-9)"}}',
    bot: { failures: { 'chief-part': { turn: 3, code: 'INVALID_REQUEST', status: 400, requestId: 'req-9', message: '400 {"error":{"message":"Unknown parameter: reasoning_effort (request_id: req-9)"}}' } } },
  })
  const invalidTree = invalid.render()
  assert.equal(textOf(walk(invalidTree, node => node.props?.className === 'bt-fail-text')[0]), 'DeepSeek refused this request (400).')
  const [reasonNode] = walk(invalidTree, node => node.props?.['data-provider-reason'] !== undefined)
  assert.equal(textOf(reasonNode), 'Unknown parameter: reasoning_effort')

  const auth = cell({ code: 'AUTH', message: 'Bearer sk-secret-key rejected', blocked: { code: 'AUTH', status: 401, provider: 'deepseek-official', at: 1 } })
  const authTree = auth.render()
  assert.equal(walk(authTree, node => node.props?.['data-provider-reason'] !== undefined).length, 0)

  const http401 = cell({ code: 'HTTP_401', message: 'Bearer sk-secret-http401 rejected', bot: { failures: { 'chief-part': { turn: 3, code: 'HTTP_401', status: 401, message: 'Bearer sk-secret-http401 rejected' } } } })
  const http401Tree = http401.render()
  assert.equal(walk(http401Tree, node => node.props?.['data-provider-reason'] !== undefined).length, 0)
  assert.equal(http401.tech(http401Tree).some(line => line.includes('sk-secret-http401')), false)
})

test('REQUEST_TOO_LARGE, TOOL_HISTORY_INVALID, and UNKNOWN_MODEL show clear copy and recovery actions', () => {
  const large = cell({
    code: 'REQUEST_TOO_LARGE',
    bot: { failures: { 'chief-part': { turn: 3, code: 'REQUEST_TOO_LARGE', status: 413, message: '413 Payload Too Large' } } },
  })
  const largeTree = large.render()
  assert.equal(textOf(walk(largeTree, node => node.props?.className === 'bt-fail-text')[0]), 'DeepSeek rejected this request because it is too large (413). Start a new part or send less content.')
  assert.deepEqual(labels(large.buttons(largeTree)), ['Start a new part', 'Pick another model', 'Retry'])

  const brokenTools = cell({ code: 'TOOL_HISTORY_INVALID', message: '400 tool_use ids were found without tool_result blocks' })
  const brokenTree = brokenTools.render()
  assert.equal(textOf(walk(brokenTree, node => node.props?.className === 'bt-fail-text')[0]), 'This conversation has an incomplete tool call in its history. Start a new part to continue.')
  assert.deepEqual(labels(brokenTools.buttons(brokenTree)), ['Start a new part', 'Retry'])

  const unknownModel = cell({ code: 'UNKNOWN_MODEL', message: 'model_not_found' })
  assert.deepEqual(labels(unknownModel.buttons(unknownModel.render())), ['Pick another model', 'Retry'])
})

test('consecutive >= 2 recoverable failures show a clean-part hint and secondary Start a clean part button', async () => {
  for (const code of ['INVALID_REQUEST', 'CONTENT_POLICY', 'CONTENT_REFUSED', 'SERVER']) {
    const repeated = cell({
      code,
      turn: 4,
      bot: { failures: { 'chief-part': { turn: 4, code, consecutive: 2, message: 'upstream error' } } },
    })
    const tree = repeated.render()
    const hints = walk(tree, node => node.props?.className === 'bt-fail-hint')
    assert.equal(hints.length, 1, code)
    assert.equal(textOf(hints[0]), 'Failed 2 times in a row. Starting a clean part can clear stuck context or upstream blocks.')
    const list = repeated.buttons(tree)
    assert.deepEqual(labels(list), ['Retry', 'Start a clean part'], code)
    assert.equal(list[0].primary, true, `${code} keeps Retry primary`)
    assert.equal(list[1].primary, false, `${code} keeps Start a clean part secondary`)

    list[1].node.props.onClick()
    await tick()
    assert.deepEqual(repeated.calls, [['newPart', 'chief', 'chief-part', { clean: true }]], code)

    // Single failure (consecutive: 1) does not show the hint or button.
    const single = cell({
      code,
      turn: 4,
      bot: { failures: { 'chief-part': { turn: 4, code, consecutive: 1, message: 'upstream error' } } },
    })
    const singleTree = single.render()
    assert.equal(walk(singleTree, node => node.props?.className === 'bt-fail-hint').length, 0, code)
    assert.deepEqual(labels(single.buttons(singleTree)), ['Retry'], code)
  }

  // Non-recoverable codes (credentials, quota, missing model, config, paused, and 401/402/403 auth/billing statuses) never show the hint/button even when consecutive >= 2.
  for (const entry of [
    { code: 'MISSING_CREDENTIAL' },
    { code: 'INVALID_CREDENTIAL' },
    { code: 'AUTH' },
    { code: 'HTTP_401', status: 401 },
    { code: 'HTTP_403', status: 403 },
    { code: 'INVALID_REQUEST', status: 401 },
    { code: 'INVALID_REQUEST', status: 402 },
    { code: 'INVALID_REQUEST', status: 403 },
    { code: 'ACCOUNT_SIGN_IN_REQUIRED' },
    { code: 'ACCOUNT_SIGNED_OUT' },
    { code: 'ACCOUNT_TOKEN_INVALID' },
    { code: 'QUOTA' },
    { code: 'ACCOUNT_QUOTA' },
    { code: 'LOCAL_AGENT_QUOTA' },
    { code: 'LOCAL_AGENT_SIGNIN' },
    { code: 'LOCAL_AGENT_MISSING' },
    { code: 'NO_ADAPTER' },
    { code: 'UNKNOWN_MODEL' },
    { code: 'MODEL_UNSUPPORTED' },
    { code: 'INVALID_CONFIG' },
    { code: 'CLIENT_UPGRADE_REQUIRED' },
    { code: 'TURN_PAUSED_LOOP' },
    { code: 'TURN_PAUSED_SWITCH_LIMIT' },
  ]) {
    const nonRec = cell({
      code: entry.code,
      turn: 4,
      bot: { failures: { 'chief-part': { turn: 4, code: entry.code, status: entry.status, consecutive: 3 } } },
    })
    const tree = nonRec.render()
    assert.equal(walk(tree, node => node.props?.className === 'bt-fail-hint').length, 0, `${entry.code}:${entry.status ?? ''}`)
    assert.equal(labels(nonRec.buttons(tree)).includes('Start a clean part'), false, `${entry.code}:${entry.status ?? ''}`)
  }

  // CONTENT_POLICY with HTTP 403 still shows the consecutive clean-part hint and button.
  const policy403 = cell({
    code: 'CONTENT_POLICY',
    turn: 4,
    bot: { failures: { 'chief-part': { turn: 4, code: 'CONTENT_POLICY', status: 403, consecutive: 2 } } },
  })
  assert.equal(walk(policy403.render(), node => node.props?.className === 'bt-fail-hint').length, 1)

  // Codes that already offer new-part in fixes do not duplicate the button or show the hint.
  const overflow = cell({
    code: 'CONTEXT_WINDOW_EXCEEDED',
    turn: 4,
    bot: { failures: { 'chief-part': { turn: 4, code: 'CONTEXT_WINDOW_EXCEEDED', consecutive: 3 } } },
  })
  const overflowTree = overflow.render()
  assert.equal(walk(overflowTree, node => node.props?.className === 'bt-fail-hint').length, 0)
  assert.deepEqual(labels(overflow.buttons(overflowTree)), ['Start a new part', 'Pick another model', 'Retry'])

  // Chinese copy reads cleanly in Chinese.
  const dicts = new Map()
  const off = installLocale({
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active: 'zh' }),
  })
  try {
    const zhSide = cell({
      code: 'SERVER',
      turn: 4,
      bot: { failures: { 'chief-part': { turn: 4, code: 'SERVER', consecutive: 3 } } },
    })
    const zhTree = zhSide.render()
    assert.equal(
      textOf(walk(zhTree, node => node.props?.className === 'bt-fail-hint')[0]),
      '已连续失败 3 次。换到全新的一段可清除卡住的上下文或上游拦截。',
    )
    assert.deepEqual(labels(zhSide.buttons(zhTree)), ['重试', '换到全新的一段'])
  } finally {
    off()
  }
})

test('INVALID_TOOL_ARGUMENTS maps to the same user-facing reply error copy as MALFORMED_RESPONSE', () => {
  assert.equal(failureText('INVALID_TOOL_ARGUMENTS', 'OpenAI'), failureText('MALFORMED_RESPONSE', 'OpenAI'))
  assert.match(failureText('INVALID_TOOL_ARGUMENTS', 'OpenAI'), /unreadable reply/i)
})

test('Chinese LOCAL_AGENT_MODEL card uses 本地 Agent copy and localizes host reason while preserving raw Technical details', () => {
  const dicts = new Map()
  const off = installLocale({
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active: 'zh' }),
  })
  try {
    const raw = "Antigravity did not switch to the model gemini-4-neon: Unknown model ID: gemini-4-neon. Pick another model in the Bot's settings."
    const side = cell({ code: 'LOCAL_AGENT_MODEL', message: raw })
    const tree = side.render()
    const head = textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0])
    assert.equal(head, '本地 Agent 无法切换该模型，请换个模型试试。')
    assert.doesNotMatch(head, /本地代理/)
    const [reasonNode] = walk(tree, node => node.props?.['data-provider-reason'] !== undefined)
    assert.equal(textOf(reasonNode), 'Antigravity 无法切换模型 gemini-4-neon：Unknown model ID: gemini-4-neon。请在 Bot 设置中更换模型')
    assert.ok(side.tech(tree).includes(raw), 'Technical details keeps the verbatim English host message')

    // Colon-containing model IDs (e.g. Ollama qwen3:32b) still localize cleanly.
    const colonRaw = "OpenCode did not switch to the model qwen3:32b: model not found. Pick another model in the Bot's settings."
    const colonTree = cell({ code: 'LOCAL_AGENT_MODEL', message: colonRaw }).render()
    assert.equal(
      textOf(walk(colonTree, node => node.props?.['data-provider-reason'] !== undefined)[0]),
      'OpenCode 无法切换模型 qwen3:32b：model not found。请在 Bot 设置中更换模型',
    )

    // ACP/Claude exit & stall host messages localize cleanly under LOCAL_AGENT_EXIT.
    for (const [msg, expected] of [
      ['Antigravity exited (1): EOF', 'Antigravity 意外退出（1）：EOF'],
      ['Claude Code exited with code 1', 'Claude Code 意外退出（退出码 1）'],
      ['Antigravity stalled: no activity before the local-agent idle timeout.', 'Antigravity 长时间无响应，已空闲超时'],
    ]) {
      const exitTree = cell({ code: 'LOCAL_AGENT_EXIT', message: msg }).render()
      assert.equal(textOf(walk(exitTree, node => node.props?.['data-provider-reason'] !== undefined)[0]), expected)
    }

    // External provider error bodies must NOT be mis-translated by UI/form hostText rules.
    for (const [code, msg] of [
      ['INVALID_REQUEST', 'messages is required'],
      ['SERVER', 'Timeout'],
      ['HTTP_502', 'HTTP 502'],
    ]) {
      const extTree = cell({ code, message: msg }).render()
      assert.equal(textOf(walk(extTree, node => node.props?.['data-provider-reason'] !== undefined)[0]), msg)
    }

    // P2-1: Local-agent failures match only dedicated local-agent rules and never fall through
    // into generic form-validation or static dictionary translations.
    for (const [code, msg, expected] of [
      ['LOCAL_AGENT_EXIT', 'Antigravity exited (1): configuration is required', 'Antigravity 意外退出（1）：configuration is required'],
      ['LOCAL_AGENT_EXIT', 'Claude Code exited with code 1: token must be text', 'Claude Code 意外退出（退出码 1）：token must be text'],
      ['LOCAL_AGENT_EXIT', 'configuration is required', 'configuration is required'],
      ['LOCAL_AGENT_MODEL', 'model must be text', 'model must be text'],
      ['LOCAL_AGENT_EXIT', 'Timeout', 'Timeout'],
      ['LOCAL_AGENT_EXIT', 'HTTP 502', 'HTTP 502'],
    ]) {
      const tree2 = cell({ code, message: msg }).render()
      assert.equal(textOf(walk(tree2, node => node.props?.['data-provider-reason'] !== undefined)[0]), expected, `${code}: ${msg}`)
    }

    // P2-2 (Chinese): JSON error payloads inside ACP local-agent host messages unwrap only the
    // inner detail while preserving Agent name and model ID.
    const jsonModelRaw = 'Antigravity did not switch to the model gemini-4-neon: {"error":{"message":"Unknown model ID: gemini-4-neon"}}. Pick another model in the Bot\'s settings.'
    const jsonModelSide = cell({ code: 'LOCAL_AGENT_MODEL', message: jsonModelRaw })
    const jsonModelTree = jsonModelSide.render()
    assert.equal(
      textOf(walk(jsonModelTree, node => node.props?.['data-provider-reason'] !== undefined)[0]),
      'Antigravity 无法切换模型 gemini-4-neon：Unknown model ID: gemini-4-neon。请在 Bot 设置中更换模型',
    )
    assert.ok(jsonModelSide.tech(jsonModelTree).includes(jsonModelRaw))

    const jsonColonRaw = 'OpenCode did not switch to the model qwen3:32b: 400 {"error":{"message":"model not found"}}. Pick another model in the Bot\'s settings.'
    assert.equal(
      extractProviderReason(jsonColonRaw, 'LOCAL_AGENT_MODEL'),
      'OpenCode 无法切换模型 qwen3:32b：model not found。请在 Bot 设置中更换模型',
    )

    const jsonExitRaw = 'Antigravity exited (1): {"error":{"message":"configuration is required"}}'
    assert.equal(
      extractProviderReason(jsonExitRaw, 'LOCAL_AGENT_EXIT'),
      'Antigravity 意外退出（1）：configuration is required',
    )

    // P2-3: LOCAL_AGENT_SESSION_LOST is detail-bearing in both FailureCell and GroupFailureEvent,
    // keeps deduplication when identical to the headline, and preserves raw Technical details.
    assert.equal(shouldShowProviderReason('LOCAL_AGENT_SESSION_LOST'), true)
    const lostRaw = 'Antigravity no longer has this conversation'
    const lostSide = cell({ code: 'LOCAL_AGENT_SESSION_LOST', message: lostRaw })
    const lostTree = lostSide.render()
    assert.equal(textOf(walk(lostTree, node => node.props?.className === 'bt-fail-text')[0]), '本地 Agent 会话无法恢复')
    assert.equal(
      textOf(walk(lostTree, node => node.props?.['data-provider-reason'] !== undefined)[0]),
      'Antigravity 中已找不到这段对话',
    )
    assert.ok(lostSide.tech(lostTree).includes(lostRaw))

    const resumeLostRaw = 'the saved local agent session could not be resumed'
    const resumeLostTree = cell({ code: 'LOCAL_AGENT_SESSION_LOST', message: resumeLostRaw }).render()
    assert.equal(
      textOf(walk(resumeLostTree, node => node.props?.['data-provider-reason'] !== undefined)[0]),
      '无法恢复已保存的本地 Agent 会话',
    )

    // Dedup still suppresses bt-fail-reason when the extracted reason matches the headline verbatim.
    const dupLostSide = cell({ code: 'LOCAL_AGENT_SESSION_LOST', message: '本地 Agent 会话无法恢复' })
    const dupLostTree = dupLostSide.render()
    assert.equal(walk(dupLostTree, node => node.props?.['data-provider-reason'] !== undefined).length, 0)
    assert.ok(dupLostSide.tech(dupLostTree).includes('本地 Agent 会话无法恢复'))

    // GroupFailureEvent also surfaces the localized LOCAL_AGENT_SESSION_LOST detail when collapsed
    // and reveals the verbatim raw message in Technical details when expanded.
    slots.clear()
    effects.length = 0
    const renderGroupLost = () => {
      scope = ''
      cursor = 0
      return expand(GroupFailureEvent({
        reply: { kind: 'failed', code: 'LOCAL_AGENT_SESSION_LOST', text: lostRaw },
        bot: { id: 'chief', name: 'Chief' },
      }))
    }
    const groupLostTree = renderGroupLost()
    assert.equal(
      textOf(walk(groupLostTree, node => node.props?.['data-provider-reason'] !== undefined)[0]),
      'Antigravity 中已找不到这段对话',
    )
    const [toggleBtn] = walk(groupLostTree, node => node.type === 'button' && String(node.props?.className ?? '').includes('bt-fail-row-toggle'))
    assert.ok(toggleBtn)
    toggleBtn.props.onClick()
    const expandedGroupLostTree = renderGroupLost()
    assert.ok(walk(expandedGroupLostTree, node => node.type === 'dd').map(textOf).includes(lostRaw))
  } finally {
    off()
  }
})

test('English LOCAL_AGENT_MODEL JSON errors unwrap only the inner payload and preserve Agent name, model ID, and guidance', () => {
  const jsonRaw = 'Antigravity did not switch to the model gemini-4-neon: {"error":{"message":"Unknown model ID: gemini-4-neon"}}. Pick another model in the Bot\'s settings.'
  assert.equal(
    extractProviderReason(jsonRaw, 'LOCAL_AGENT_MODEL'),
    'Antigravity did not switch to the model gemini-4-neon: Unknown model ID: gemini-4-neon',
  )
  // Avoid doubled period when the JSON message already ends with a period.
  const dottedRaw = 'Antigravity did not switch to the model gemini-4-neon: {"error":{"message":"Model not supported."}}. Pick another model in the Bot\'s settings.'
  assert.equal(
    extractProviderReason(dottedRaw, 'LOCAL_AGENT_MODEL'),
    'Antigravity did not switch to the model gemini-4-neon: Model not supported.',
  )
  // Truncated JSON inside a LOCAL_AGENT_MODEL error still preserves the Agent name and model ID.
  const truncatedRaw = 'OpenCode did not switch to the model qwen3:32b: {"error":{"message":"model not found","detail":"cut'
  assert.equal(
    extractProviderReason(truncatedRaw, 'LOCAL_AGENT_MODEL'),
    'OpenCode did not switch to the model qwen3:32b: model not found',
  )
  // LOCAL_AGENT_SESSION_LOST dedup in English when raw message equals the failure headline.
  const dupEnSide = cell({ code: 'LOCAL_AGENT_SESSION_LOST', message: 'The local agent session could not be resumed' })
  const dupEnTree = dupEnSide.render()
  assert.equal(walk(dupEnTree, node => node.props?.['data-provider-reason'] !== undefined).length, 0)
  assert.ok(dupEnSide.tech(dupEnTree).includes('The local agent session could not be resumed'))
})

test('Chinese host templates cover stopped-reading-input, mid-run stops, and keep the localized guidance', () => {
  const dicts = new Map()
  const off = installLocale({
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active: 'zh' }),
  })
  try {
    // "stopped reading input" (claude.js) and the mid-run closeRoute reasons
    // (adapter.js) are host-built local-agent messages: they localize like the others
    // instead of surfacing raw English on a Chinese card.
    assert.equal(
      extractProviderReason('Claude Code stopped reading input: write EPIPE', 'LOCAL_AGENT_EXIT'),
      'Claude Code 停止读取输入：write EPIPE',
    )
    assert.equal(
      extractProviderReason('Antigravity stopped: the local agent configuration changed.', 'LOCAL_AGENT_EXIT'),
      'Antigravity 已停止：运行中修改了本地 Agent 配置',
    )
    assert.equal(
      extractProviderReason('Antigravity stopped: the account on this route changed.', 'LOCAL_AGENT_EXIT'),
      'Antigravity 已停止：运行中切换了该线路的账号',
    )
    assert.equal(
      extractProviderReason('Antigravity stopped: the local agent profile was removed.', 'LOCAL_AGENT_EXIT'),
      'Antigravity 已停止：运行中移除了本地 Agent 配置',
    )
    // The host guidance is not dropped silently: the Chinese copy of "Pick another
    // model in the Bot's settings" re-appears in the translated reason, once.
    const guided = extractProviderReason(
      "OpenCode did not switch to the model qwen3:32b: model not found. Pick another model in the Bot's settings.",
      'LOCAL_AGENT_MODEL',
    )
    assert.equal(guided, 'OpenCode 无法切换模型 qwen3:32b：model not found。请在 Bot 设置中更换模型')
    assert.equal((guided.match(/请在 Bot 设置中更换模型/g) ?? []).length, 1)
    // A detail that already ends with a period must not print a doubled one.
    const dotted = extractProviderReason(
      'Antigravity did not switch to the model gemini-4-neon: {"error":{"message":"Model not supported."}}. Pick another model in the Bot\'s settings.',
      'LOCAL_AGENT_MODEL',
    )
    assert.equal(dotted, 'Antigravity 无法切换模型 gemini-4-neon：Model not supported。请在 Bot 设置中更换模型')
    assert.doesNotMatch(dotted, /。。/)
    // Plain stderr inside the exit wrapper keeps its source marker in Chinese too.
    assert.equal(
      extractProviderReason('Claude Code exited with code 1: CUDA: out of memory', 'LOCAL_AGENT_EXIT'),
      'Claude Code 意外退出（退出码 1）：CUDA: out of memory',
    )
    // External service errors are not local-agent deaths: the SERVER reason never
    // goes through the local-agent wrapper rules or templates.
    assert.equal(extractProviderReason('Upstream worker is closed.', 'SERVER'), 'Upstream worker is closed.')
  } finally {
    off()
  }
})

const zhLocale = () => {
  const dicts = new Map()
  return installLocale({
    register: (ns, locale, dict) => { dicts.set(`${ns}:${locale}`, dict); return () => dicts.delete(`${ns}:${locale}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active: 'zh' }),
  })
}

test('a JSON message the host cut at 500 characters reads as text, never as a raw JSON body', () => {
  // turns.js rememberFailure keeps only the first 500 characters, so a long ACP
  // JSON-RPC error loses its closing quote and its host guidance tail.
  const long = 'the requested model is not available for this account and region '.repeat(12)
  const raw = `Antigravity did not switch to the model gemini-4-neon: {"error":{"code":-32603,"message":"Internal error: ${long}`.slice(0, 500)
  const english = extractProviderReason(raw, 'LOCAL_AGENT_MODEL')
  assert.ok(english.startsWith('Antigravity did not switch to the model gemini-4-neon: Internal error: the requested model'), english)
  assert.doesNotMatch(english, /[{}"]/)
  // An escape the cut split in half never leaks its backslash.
  const split = 'Antigravity did not switch to the model gemini-4-neon: {"error":{"message":"line one\\nline \\"two\\" \\u00'
  assert.equal(extractProviderReason(split, 'LOCAL_AGENT_MODEL'), 'Antigravity did not switch to the model gemini-4-neon: line one line "two"…')
  // Nothing readable inside: the clean host summary stays, without the JSON junk.
  const opaque = 'Antigravity did not switch to the model gemini-4-neon: {"error":{"code":-32603,"data":{"stack":"at foo (/x.js:1'
  assert.equal(extractProviderReason(opaque, 'LOCAL_AGENT_MODEL'), 'Antigravity did not switch to the model gemini-4-neon')
  const opaqueExit = 'Antigravity exited (1): {"jsonrpc":"2.0","error":{"code":-32603,"data":{"x":1'
  assert.equal(extractProviderReason(opaqueExit, 'LOCAL_AGENT_EXIT'), 'Antigravity exited (1)')
  const off = zhLocale()
  try {
    const chinese = extractProviderReason(raw, 'LOCAL_AGENT_MODEL')
    assert.ok(chinese.startsWith('Antigravity 无法切换模型 gemini-4-neon：Internal error: the requested model'), chinese)
    assert.doesNotMatch(chinese, /[{}"]/)
    assert.equal(extractProviderReason(opaque, 'LOCAL_AGENT_MODEL'), 'Antigravity 无法切换模型 gemini-4-neon。请在 Bot 设置中更换模型')
    assert.equal(extractProviderReason(opaqueExit, 'LOCAL_AGENT_EXIT'), 'Antigravity 意外退出（1）')
  } finally {
    off()
  }
})

test('Claude "stopped reading input" keeps its meaning when stderr carries JSON or HTML', () => {
  const json = 'Claude Code stopped reading input: write EPIPE: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
  const page = 'Claude Code stopped reading input: write EPIPE: <html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1></body></html>'
  const tags = 'Claude Code stopped reading input: write EPIPE: <p>upstream <b>closed</b> the stream</p>'
  assert.equal(extractProviderReason(json, 'LOCAL_AGENT_EXIT'), 'Claude Code stopped reading input: Overloaded')
  assert.equal(extractProviderReason(page, 'LOCAL_AGENT_EXIT'), 'Claude Code stopped reading input: 502 Bad Gateway')
  assert.equal(extractProviderReason(tags, 'LOCAL_AGENT_EXIT'), 'Claude Code stopped reading input: write EPIPE: upstream closed the stream')
  const off = zhLocale()
  try {
    assert.equal(extractProviderReason(json, 'LOCAL_AGENT_EXIT'), 'Claude Code 停止读取输入：Overloaded')
    assert.equal(extractProviderReason(page, 'LOCAL_AGENT_EXIT'), 'Claude Code 停止读取输入：502 Bad Gateway')
    assert.equal(extractProviderReason(tags, 'LOCAL_AGENT_EXIT'), 'Claude Code 停止读取输入：write EPIPE: upstream closed the stream')
  } finally {
    off()
  }
})

test('removing a running local agent profile reads in Chinese on the desktop card', () => {
  const raw = 'Antigravity stopped: the local agent profile was removed.'
  const reasonOf = tree => walk(tree, node => node.props?.['data-provider-reason'] !== undefined).map(textOf)
  assert.equal(shouldShowProviderReason('LOCAL_AGENT_MISSING', undefined, raw), true)
  // Other LOCAL_AGENT_MISSING messages stay as before: the headline says it all.
  assert.equal(shouldShowProviderReason('LOCAL_AGENT_MISSING', undefined, 'Unknown local agent acp-x'), false)
  assert.deepEqual(reasonOf(cell({ code: 'LOCAL_AGENT_MISSING', message: raw }).render()), [raw])
  const off = zhLocale()
  try {
    assert.equal(extractProviderReason(raw, 'LOCAL_AGENT_MISSING'), 'Antigravity 已停止：运行中移除了本地 Agent 配置')
    const side = cell({ code: 'LOCAL_AGENT_MISSING', message: raw })
    const tree = side.render()
    assert.equal(textOf(walk(tree, node => node.props?.className === 'bt-fail-text')[0]), '本地 Agent 不可用，请检查安装状态或换个模型。')
    assert.deepEqual(reasonOf(tree), ['Antigravity 已停止：运行中移除了本地 Agent 配置'])
    assert.ok(side.tech(tree).includes(raw), 'Technical details keeps the verbatim English host message')
    assert.deepEqual(reasonOf(cell({ code: 'LOCAL_AGENT_MISSING', message: 'Unknown local agent acp-x' }).render()), [])
    scope = ''
    cursor = 0
    const group = expand(GroupFailureEvent({ reply: { kind: 'failed', code: 'LOCAL_AGENT_MISSING', text: raw }, bot: { id: 'chief', name: 'Chief' } }))
    assert.deepEqual(reasonOf(group), ['Antigravity 已停止：运行中移除了本地 Agent 配置'])
  } finally {
    off()
  }
})

function groupCell({
  code = 'RATE_LIMIT',
  status,
  requestId,
  text = '',
  time = 100,
  repeatCount,
  blocked,
  model = models[0].ref,
  liveFailure = true,
  signIn = true,
  account,
  readOnly = null,
  members = ['coder', 'reviewer'],
  catalog = models,
  memberSessions = { coder: 'room-1-coder' },
  failures,
  replySessionId,
  roomSeq,
  delegated,
  callId,
  replyIndex,
} = {}) {
  slots.clear()
  effects.length = 0
  const calls = []
  const bot = { id: 'coder', name: 'Coder', model, sessionId: 'coder-part', blocked, ...(failures ? { failures } : {}) }
  const room = { id: 'room-1', name: 'Release Squad', members, memberSessions }
  const roster = {
    ready: true,
    readOnly,
    byId: { coder: bot, 'coder-part': bot },
    bots: [bot],
    rooms: [room],
    roomsById: { 'room-1': room },
    models: catalog,
    defaultModel: null,
    exchangeTurns: {},
  }
  const ops = account ? { hooks: { account: { subscribe: () => () => {}, getSnapshot: () => ({ view: account }) } } } : {}
  const actions = {
    resume: async (id, target) => {
      calls.push(['resume', id, target ? { ...target } : undefined])
      if (actions.pendingResume) return actions.pendingResume
      if (actions.failResume) throw new Error(actions.failResume)
    },
    dismissBlocked: async (id, at) => {
      calls.push(['dismissBlocked', id, at])
      if (actions.failDismiss) throw new Error(actions.failDismiss)
      bot.blocked = undefined
    },
    groupNewPart: async (roomId, options) => {
      calls.push(['groupNewPart', roomId, options ? { ...options, ...(Array.isArray(options.botIds) ? { botIds: [...options.botIds] } : {}) } : undefined])
      if (actions.failNewPart) throw new Error(actions.failNewPart)
      if ('groupNewPartResult' in actions) return actions.groupNewPartResult
      return { switched: [{ id: bot.id, name: bot.name }], alreadyClean: [], skipped: [] }
    },
    updateBot: async (id, patch) => { calls.push(['updateBot', id, { ...patch }]) },
    signIn: () => calls.push(['signIn']),
    canSignIn: () => signIn,
    signInEntry: () => (signIn ? { inject: () => ops } : null),
    showDetails: id => calls.push(['showDetails', id]),
    setProviderKey: (provider, value) => calls.push(['key', provider, value]),
    openModels: () => calls.push(['openModels']),
    openHarnessOnboarding: id => calls.push(['onboarding', id]),
  }
  const reply = {
    kind: 'failed',
    botId: bot.id,
    code,
    ...(status !== undefined ? { status } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(repeatCount !== undefined ? { repeatCount } : {}),
    ...(replySessionId !== undefined ? { sessionId: replySessionId } : {}),
    ...(roomSeq !== undefined ? { roomSeq } : {}),
    ...(delegated === true ? { delegated: true } : {}),
    text,
    ...(time !== undefined ? { time } : {}),
  }
  const props = { reply, bot, room, sessionId: room.id, roster, actions, liveFailure, ...(callId !== undefined ? { callId } : {}), ...(replyIndex !== undefined ? { replyIndex } : {}) }
  const render = () => {
    scope = ''
    cursor = 0
    const tree = expand(GroupFailureEvent(props))
    for (const effect of effects.splice(0)) effect()
    return tree
  }
  const actionButtons = tree => walk(tree, node => (node.type === 'button' || node.type === 'a')
    && !String(node.props.className ?? '').includes('bt-fail-copy')
    && !String(node.props.className ?? '').includes('bt-fail-tech-toggle')
    && !String(node.props.className ?? '').includes('bt-fail-row-toggle'))
    .map(node => ({ node, label: textOf(node), primary: String(node.props.className).includes('bt-send') }))
  return { render, actionButtons, calls, actions, bot, room, roster, props }
}

test('live GroupFailureEvent retries with roomId and memberSessionId, prevents duplicate clicks, and expands Details with Copy', async () => {
  copied.length = 0
  const side = groupCell({ code: 'RATE_LIMIT', status: 429, requestId: 'req_9a4f2c', text: 'Too many requests' })
  let finishResume
  side.actions.pendingResume = new Promise((resolve) => { finishResume = resolve })
  const tree = side.render()
  const btns = side.actionButtons(tree)
  assert.deepEqual(btns.map(b => b.label), ['Retry', 'Dismiss'])
  assert.equal(btns[0].primary, true)

  // Clicking Retry invokes actions.resume and disables the button with Retrying… while in flight.
  btns[0].node.props.onClick()
  const busyTree = side.render()
  const busyRetry = side.actionButtons(busyTree)[0]
  assert.equal(busyRetry.label, 'Retrying…')
  assert.equal(busyRetry.node.props.disabled, true)
  busyRetry.node.props.onClick()
  assert.deepEqual(side.calls, [['resume', 'coder', { sessionId: 'room-1-coder', roomId: 'room-1' }]])
  finishResume()
  await tick()

  // Collapsible Details expands facts and Copy writes English report text to clipboard.
  const [detailsBtn] = walk(busyTree, node => node.type === 'button' && String(node.props.className ?? '').includes('bt-fail-tech-toggle'))
  assert.ok(detailsBtn)
  assert.equal(detailsBtn.props['aria-expanded'], false)
  detailsBtn.props.onClick()
  const expanded = side.render()
  const facts = walk(expanded, node => node.type === 'dd').map(textOf)
  assert.deepEqual(facts, ['RATE_LIMIT', '429', 'req_9a4f2c', 'Too many requests'])
  const [copyBtn] = walk(expanded, node => node.type === 'button' && String(node.props.className ?? '').includes('bt-fail-copy'))
  assert.ok(copyBtn)
  copyBtn.props.onClick()
  await tick()
  assert.equal(copied.at(-1), 'Code: RATE_LIMIT\nHTTP status: 429\nRequest ID: req_9a4f2c\nMessage: Too many requests')
})

test('live GroupFailureEvent renders Continue for paused codes and surfaces resume errors', async () => {
  const side = groupCell({
    code: 'TURN_PAUSED_LOOP',
    blocked: { code: 'TURN_PAUSED_LOOP', roomId: 'room-1', sessionId: 'room-1-coder', at: 55 },
  })
  side.actions.failResume = 'Host unavailable'
  const tree = side.render()
  const btns = side.actionButtons(tree)
  assert.deepEqual(btns.map(b => b.label), ['Continue', 'Dismiss'])
  btns[0].node.props.onClick()
  await tick()
  const afterErr = side.render()
  assert.equal(textOf(walk(afterErr, node => node.props?.className === 'bt-fail-error')[0]), 'Host unavailable')
  assert.equal(side.actionButtons(afterErr)[0].label, 'Continue')
})

test('live GroupFailureEvent opens inline ModelKeyCard for MISSING_CREDENTIAL and opens Bot details for Pick another model', () => {
  const side = groupCell({
    code: 'MISSING_CREDENTIAL',
    blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 77 },
    signIn: false,
  })
  const tree = side.render()
  const btns = side.actionButtons(tree)
  assert.deepEqual(btns.map(b => b.label), ['Enter API key', 'Pick another model', 'Dismiss'])
  assert.equal(btns[0].primary, true)

  // Clicking Enter API key expands ModelKeyCard inline.
  btns[0].node.props.onClick()
  const withKeyCard = side.render()
  assert.ok(walk(withKeyCard, node => node.type?.name === 'ModelKeyCard').length === 1)

  // Clicking Pick another model opens the failing Bot's details panel (by bot.id, not room.id).
  const modelBtn = side.actionButtons(withKeyCard).find(b => b.label === 'Pick another model')
  modelBtn.node.props.onClick()
  assert.deepEqual(side.calls, [['showDetails', 'coder']])

  // Once credentials are saved and blocked clears, Retry becomes available as the primary action.
  side.bot.blocked = undefined
  const unblocked = side.render()
  assert.equal(side.actionButtons(unblocked)[0].label, 'Retry')
  assert.equal(side.actionButtons(unblocked)[0].primary, true)
})

test('live GroupFailureEvent routes Start a new/clean part to groupNewPart and Open model settings to openModels', async () => {
  const ctxSide = groupCell({ code: 'CONTEXT_WINDOW_EXCEEDED' })
  const ctxBtns = ctxSide.actionButtons(ctxSide.render())
  assert.deepEqual(ctxBtns.map(b => b.label), ['Start a new part', 'Pick another model', 'Retry', 'Dismiss'])
  ctxBtns[0].node.props.onClick()
  await tick()
  assert.deepEqual(ctxSide.calls, [['groupNewPart', 'room-1', { botIds: ['coder'] }]])

  const cfgSide = groupCell({ code: 'INVALID_CONFIG' })
  const cfgBtns = cfgSide.actionButtons(cfgSide.render())
  assert.deepEqual(cfgBtns.map(b => b.label), ['Pick another model', 'Open model settings', 'Retry', 'Dismiss'])
  cfgBtns[1].node.props.onClick()
  assert.deepEqual(cfgSide.calls, [['openModels']])
})

test('clicking Dismiss calls dismissBlocked and settles GroupFailureEvent into read-only mode with Details and Copy intact', async () => {
  const side = groupCell({
    code: 'AUTH',
    status: 401,
    requestId: 'req_auth_1',
    time: 12345,
    blocked: { code: 'AUTH', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 12345 },
    signIn: false,
  })
  const tree = side.render()
  const dismissBtn = side.actionButtons(tree).find(b => b.label === 'Dismiss')
  assert.ok(dismissBtn)
  dismissBtn.node.props.onClick()
  await tick()
  assert.deepEqual(side.calls, [['dismissBlocked', 'coder', 12345]])
  assert.equal(side.bot.blocked, undefined)

  // Card has settled to compact DeepViewRow with no action buttons, keeping Details + Copy.
  const settledTree = side.render()
  assert.equal(side.actionButtons(settledTree).length, 0)
  const [toggleBtn] = walk(settledTree, node => node.type === 'button' && String(node.props.className ?? '').includes('bt-fail-row-toggle'))
  assert.ok(toggleBtn)
  toggleBtn.props.onClick()
  const expanded = side.render()
  assert.ok(walk(expanded, node => node.type === 'dd').map(textOf).includes('req_auth_1'))
  assert.ok(walk(expanded, node => node.type === 'button' && String(node.props.className ?? '').includes('bt-fail-copy')).length === 1)

  // Historical / non-live failure renders settled read-only mode directly.
  const historical = groupCell({ code: 'RATE_LIMIT', status: 429, liveFailure: false })
  assert.equal(historical.actionButtons(historical.render()).length, 0)
})

test('GroupFailureEvent startCleanPart resets button and surfaces error when groupNewPart skips busy member or reports alreadyClean', async () => {
  // Busy member skipped: button re-enables and displays formatted busy outcome message.
  const busySide = groupCell({ code: 'CONTEXT_WINDOW_EXCEEDED', time: 201 })
  busySide.actions.groupNewPartResult = { switched: [], alreadyClean: [], skipped: [{ reason: 'busy' }] }
  busySide.actionButtons(busySide.render())[0].node.props.onClick()
  await tick()
  const busyTree = busySide.render()
  assert.equal(busySide.actionButtons(busyTree)[0].label, 'Start a new part')
  assert.equal(busySide.actionButtons(busyTree)[0].node.props.disabled, false)
  assert.equal(
    textOf(walk(busyTree, node => node.props?.className === 'bt-fail-error')[0]),
    'Wait for Coder to finish before starting a new part',
  )

  // Already clean: button re-enables and displays formatted already-clean outcome message.
  const cleanSide = groupCell({ code: 'CONTEXT_WINDOW_EXCEEDED', time: 202 })
  cleanSide.actions.groupNewPartResult = { switched: [], alreadyClean: [{ id: 'coder', name: 'Coder' }], skipped: [] }
  cleanSide.actionButtons(cleanSide.render())[0].node.props.onClick()
  await tick()
  const cleanTree = cleanSide.render()
  assert.equal(cleanSide.actionButtons(cleanTree)[0].label, 'Start a new part')
  assert.equal(cleanSide.actionButtons(cleanTree)[0].node.props.disabled, false)
  assert.equal(
    textOf(walk(cleanTree, node => node.props?.className === 'bt-fail-error')[0]),
    'Coder is already in a clean part',
  )

  // Switched successfully: button stays disabled in sent state with no error.
  const okSide = groupCell({ code: 'CONTEXT_WINDOW_EXCEEDED', time: 203 })
  okSide.actionButtons(okSide.render())[0].node.props.onClick()
  await tick()
  const okTree = okSide.render()
  assert.equal(okSide.actionButtons(okTree)[0].label, 'Starting a new part…')
  assert.equal(okSide.actionButtons(okTree)[0].node.props.disabled, true)
  assert.equal(walk(okTree, node => node.props?.className === 'bt-fail-error').length, 0)
})

test('GroupFailureEvent Dismiss does not clear unrelated DM bot.blocked and persists across remount without hiding newer failures', async () => {
  // Unrelated DM AUTH blocked must NOT be cleared when dismissing a group RATE_LIMIT card.
  const dmBlocked = { code: 'AUTH', provider: 'deepseek-official', sessionId: 'coder-part', at: 999 }
  const side = groupCell({ code: 'RATE_LIMIT', status: 429, time: 301, blocked: dmBlocked })
  const dismissBtn = side.actionButtons(side.render()).find(b => b.label === 'Dismiss')
  assert.ok(dismissBtn)
  dismissBtn.node.props.onClick()
  await tick()
  assert.deepEqual(side.calls, [])
  assert.deepEqual(side.bot.blocked, dmBlocked)
  assert.equal(side.actionButtons(side.render()).length, 0)

  // Remounting the same failure (fresh component state) stays settled and persists in storage.
  const stored = JSON.parse(storageMap.get('ds-bot.dismissed-group-failures.v1') ?? '[]')
  assert.ok(stored.some(key => key.startsWith('room-1:coder:') && key.includes(':RATE_LIMIT:301:')))
  const remounted = groupCell({ code: 'RATE_LIMIT', status: 429, time: 301, blocked: dmBlocked })
  assert.equal(remounted.actionButtons(remounted.render()).length, 0)

  // A newer failure for the same bot in the same room remains interactive.
  const newer = groupCell({ code: 'RATE_LIMIT', status: 429, time: 302, blocked: dmBlocked })
  assert.deepEqual(newer.actionButtons(newer.render()).map(b => b.label), ['Retry', 'Dismiss'])

  // Even when the failure code matches (AUTH), an unrelated DM blocked (different sessionId, no roomId) is not dismissed.
  const sameCodeDm = groupCell({ code: 'AUTH', status: 401, time: 303, blocked: dmBlocked, signIn: false })
  const sameCodeDismiss = sameCodeDm.actionButtons(sameCodeDm.render()).find(b => b.label === 'Dismiss')
  assert.ok(sameCodeDismiss)
  sameCodeDismiss.node.props.onClick()
  await tick()
  assert.deepEqual(sameCodeDm.calls, [])
  assert.deepEqual(sameCodeDm.bot.blocked, dmBlocked)
  assert.equal(sameCodeDm.actionButtons(sameCodeDm.render()).length, 0)
})

test('GroupFailureEvent enforces readOnly string gate, timeless non-persistence, quota fallback, and multi-tab eviction', async () => {
  storageMap.clear()
  sessionStorageMap.clear()
  localStorageQuotaError = false

  // 1. Host sends readOnly as a non-empty string when another dsh owns the team.
  const ro = groupCell({ code: 'RATE_LIMIT', status: 429, time: 401, readOnly: 'The Bot team is open in another dsh' })
  assert.equal(ro.actionButtons(ro.render()).length, 0, 'readOnly string must render settled read-only row')

  // 2. Timeless failure without roomSeq/requestId/callId settles locally without poisoning future timeless failures.
  const timeless1 = groupCell({ code: 'RATE_LIMIT', status: 429, time: null })
  const dismiss1 = timeless1.actionButtons(timeless1.render()).find(b => b.label === 'Dismiss')
  assert.ok(dismiss1)
  dismiss1.node.props.onClick()
  await tick()
  assert.equal(timeless1.actionButtons(timeless1.render()).length, 0)
  assert.equal(storageMap.has('ds-bot.dismissed-group-failures.v1'), false, 'timeless failure without row identity must not persist')
  const timeless2 = groupCell({ code: 'RATE_LIMIT', status: 429, time: null })
  assert.deepEqual(timeless2.actionButtons(timeless2.render()).map(b => b.label), ['Retry', 'Dismiss'])

  // 3. QuotaExceededError on localStorage falls back to sessionStorage and survives remount even after localStorage recovers.
  localStorageQuotaError = true
  try {
    const quotaSide = groupCell({ code: 'TIMEOUT', time: 402 })
    quotaSide.actionButtons(quotaSide.render()).find(b => b.label === 'Dismiss').node.props.onClick()
    await tick()
    assert.equal(quotaSide.actionButtons(quotaSide.render()).length, 0)
  } finally {
    localStorageQuotaError = false
  }
  const quotaRemount = groupCell({ code: 'TIMEOUT', time: 402 })
  assert.equal(quotaRemount.actionButtons(quotaRemount.render()).length, 0, 'sessionStorage fallback must survive remount')

  // 4. Multi-tab eviction: keys evicted by another window are not resurrected by an older window.
  storageMap.clear()
  sessionStorageMap.clear()
  for (let i = 1; i <= 200; i += 1) {
    const s = groupCell({ code: 'RATE_LIMIT', time: 1000 + i })
    s.actionButtons(s.render()).find(b => b.label === 'Dismiss').node.props.onClick()
    await tick()
  }
  const windowBKeys = Array.from({ length: 200 }, (_, idx) => `room-1:coder:::RATE_LIMIT:${5000 + idx}:::1`)
  storageMap.set('ds-bot.dismissed-group-failures.v1', JSON.stringify(windowBKeys))
  const nextA = groupCell({ code: 'RATE_LIMIT', time: 9001 })
  nextA.actionButtons(nextA.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  const finalStored = JSON.parse(storageMap.get('ds-bot.dismissed-group-failures.v1') ?? '[]')
  assert.equal(finalStored.length, 200)
  assert.ok(finalStored.includes(windowBKeys[199]), 'Window B recent dismissals must be preserved')
  assert.ok(finalStored.includes(windowBKeys[1]), 'Window B non-oldest dismissals must be preserved')
  assert.equal(finalStored.some(k => k.includes(':1001:')), false, 'Window A evicted keys must not be resurrected')

  // 5. Pending failed-write records flush in dismissal order once storage recovers, and are cleared so later eviction cannot resurrect them.
  storageMap.clear()
  sessionStorageMap.clear()
  localStorageQuotaError = true
  sessionStorageQuotaError = true
  try {
    const failedWrite1 = groupCell({ code: 'TIMEOUT', time: 9101 })
    failedWrite1.actionButtons(failedWrite1.render()).find(b => b.label === 'Dismiss').node.props.onClick()
    await tick()
    assert.equal(failedWrite1.actionButtons(failedWrite1.render()).length, 0)
    assert.equal(storageMap.has('ds-bot.dismissed-group-failures.v1'), false)
  } finally {
    localStorageQuotaError = false
    sessionStorageQuotaError = false
  }
  const recoveredWrite = groupCell({ code: 'TIMEOUT', time: 9102 })
  recoveredWrite.actionButtons(recoveredWrite.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  const flushed = JSON.parse(storageMap.get('ds-bot.dismissed-group-failures.v1') ?? '[]')
  assert.equal(flushed.length, 2)
  assert.ok(flushed[0].includes(':9101:'), 'pending failed-write key must flush before newer key')
  assert.ok(flushed[1].includes(':9102:'), 'newer key must appear after flushed pending key')
  const windowCKeys = Array.from({ length: 200 }, (_, idx) => `room-1:coder:::TIMEOUT:${9500 + idx}:::1`)
  storageMap.set('ds-bot.dismissed-group-failures.v1', JSON.stringify(windowCKeys))
  const afterEvict = groupCell({ code: 'TIMEOUT', time: 9999 })
  afterEvict.actionButtons(afterEvict.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  const postEvictStored = JSON.parse(storageMap.get('ds-bot.dismissed-group-failures.v1') ?? '[]')
  assert.equal(postEvictStored.length, 200)
  assert.equal(postEvictStored.some(k => k.includes(':9101:')), false, 'flushed key must not be resurrected after eviction')
})

test('GroupFailureEvent isolates historical rows, settles rotated sessions, updates provider on account switch, cancels joining, keys ModelKeyCard, and hides Retry on delegated failures', async () => {
  storageMap.clear()
  sessionStorageMap.clear()

  // 1. Historical row does not borrow status/requestId from a newer bot.blocked in the same room.
  const newerBlocked = { code: 'AUTH', status: 401, requestId: 'req-new', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder-2', at: 2000 }
  const historical = groupCell({ code: 'AUTH', time: 1000, liveFailure: false, blocked: newerBlocked, memberSessions: { coder: 'room-1-coder-2' } })
  const histTree = historical.render()
  assert.equal(historical.actionButtons(histTree).length, 0)
  const [histToggle] = walk(histTree, node => node.type === 'button' && String(node.props.className ?? '').includes('bt-fail-row-toggle'))
  histToggle.props.onClick()
  const histExpanded = historical.render()
  assert.equal(walk(histExpanded, node => node.type === 'dd').map(textOf).includes('req-new'), false, 'historical row must not borrow newer requestId')

  // 2. Stale member session (bot rotated to a clean part) settles old failure card to read-only.
  const rotated = groupCell({
    code: 'CONTEXT_WINDOW_EXCEEDED',
    time: 1001,
    replySessionId: 'room-1-coder-old',
    memberSessions: { coder: 'room-1-coder-fresh' },
  })
  assert.equal(rotated.actionButtons(rotated.render()).length, 0, 'rotated session must settle old failure card')

  // 3. Switching bot to account model (clearing bot.blocked) removes stale key-provider fixes even when bot.failures retains old provider.
  const acctSide = groupCell({
    code: 'AUTH',
    time: 1002,
    model: 'deepseek-account/deepseek-v4-flash',
    catalog: withAccount,
    blocked: undefined,
    failures: { 'room-1-coder': { provider: 'deepseek-official', code: 'AUTH' } },
    signIn: true,
    account: { status: 'credential-stored' },
  })
  assert.deepEqual(acctSide.actionButtons(acctSide.render()).map(b => b.label), ['Retry', 'Dismiss'])

  // 4. Joining state is cancelled on Dismiss so later unrelated sign-in never mutates bot model.
  const accountView = { status: 'signed-out', links: null }
  const joinSide = groupCell({
    code: 'MISSING_CREDENTIAL',
    time: 1003,
    blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 1003 },
    account: accountView,
    catalog: withAccount,
    signIn: true,
  })
  const signInBtn = joinSide.actionButtons(joinSide.render()).find(b => b.label === 'Sign in with a DeepSeek account')
  assert.ok(signInBtn)
  signInBtn.node.props.onClick()
  assert.deepEqual(joinSide.calls, [['signIn']])
  joinSide.actionButtons(joinSide.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  accountView.status = 'credential-stored'
  joinSide.render()
  assert.equal(joinSide.calls.some(call => call[0] === 'updateBot'), false, 'dismissed card must not trigger updateBot on later sign-in')

  // 5. ModelKeyCard gets a target-bound key (failureToken + memberSessionId + provider) and closes immediately on provider or session change.
  const keySide = groupCell({
    code: 'AUTH',
    time: 1004,
    blocked: { code: 'AUTH', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 1004 },
    signIn: false,
  })
  keySide.actionButtons(keySide.render()).find(b => b.label === 'Enter the key again').node.props.onClick()
  const openKeyTree = keySide.render()
  const keyCards = walk(openKeyTree, node => node.type?.name === 'ModelKeyCard')
  assert.equal(keyCards.length, 1)
  const initialKey = String(keyCards[0].props.key ?? '')
  assert.ok(initialKey.includes('1004'), 'ModelKeyCard key must include failureToken')
  assert.ok(initialKey.includes('room-1-coder'), 'ModelKeyCard key must include memberSessionId')
  assert.ok(initialKey.includes('deepseek-official'), 'ModelKeyCard key must include provider')
  // Switching provider closes ModelKeyCard synchronously on the first render (never mounts for the new provider).
  keySide.bot.blocked = undefined
  keySide.bot.model = 'router/flash'
  const firstSwitchTree = keySide.render()
  assert.equal(walk(firstSwitchTree, node => node.type?.name === 'ModelKeyCard').length, 0, 'ModelKeyCard must close immediately when target provider changes')
  // Reverting back to the original provider must stay closed.
  keySide.bot.model = 'deepseek-official/deepseek-chat'
  assert.equal(walk(keySide.render(), node => node.type?.name === 'ModelKeyCard').length, 0, 'ModelKeyCard must stay closed after provider reverts')
  // Re-open, then rotate memberSessionId while keeping the same provider: must close immediately on first render.
  keySide.actionButtons(keySide.render()).find(b => b.label === 'Enter the key again').node.props.onClick()
  const reopenedKeyCards = walk(keySide.render(), node => node.type?.name === 'ModelKeyCard')
  assert.equal(reopenedKeyCards.length, 1)
  keySide.room.memberSessions.coder = 'room-1-coder-2'
  const firstRotatedTree = keySide.render()
  assert.equal(walk(firstRotatedTree, node => node.type?.name === 'ModelKeyCard').length, 0, 'ModelKeyCard must close immediately when memberSessionId rotates')
  keySide.room.memberSessions.coder = 'room-1-coder'
  assert.equal(walk(keySide.render(), node => node.type?.name === 'ModelKeyCard').length, 0, 'ModelKeyCard must stay closed after session reverts')

  // 6. Delegated failure hides Retry while keeping fix actions and Dismiss.
  const delegatedServer = groupCell({ code: 'SERVER', status: 500, time: 1005, delegated: true })
  assert.deepEqual(delegatedServer.actionButtons(delegatedServer.render()).map(b => b.label), ['Dismiss'])
  const delegatedConfig = groupCell({ code: 'INVALID_CONFIG', time: 1006, delegated: true })
  assert.deepEqual(delegatedConfig.actionButtons(delegatedConfig.render()).map(b => b.label), ['Pick another model', 'Open model settings', 'Dismiss'])
})

test('GroupFailureEvent does not borrow newer same-room bot.blocked or dismiss it on stale live/settled cards', async () => {
  storageMap.clear()
  sessionStorageMap.clear()

  // 1. Same bot, same room, same session, same code: newer blocked (at > reply.time) arrived before transcript refresh.
  const newerSameSession = { code: 'AUTH', status: 401, requestId: 'req-newer-2', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 1001 }
  const staleLive = groupCell({ code: 'AUTH', time: 1000, replySessionId: 'room-1-coder', blocked: newerSameSession, signIn: false })
  const staleTree = staleLive.render()
  const [staleDetailsBtn] = walk(staleTree, node => node.type === 'button' && String(node.props.className ?? '').includes('bt-fail-tech-toggle'))
  staleDetailsBtn.props.onClick()
  const staleExpanded = staleLive.render()
  const staleFacts = walk(staleExpanded, node => node.type === 'dd').map(textOf)
  assert.equal(staleFacts.includes('req-newer-2'), false, 'older live card must not borrow newer requestId')
  assert.equal(staleFacts.includes('401'), false, 'older live card must not borrow newer HTTP status')
  staleLive.actionButtons(staleExpanded).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  assert.deepEqual(staleLive.calls, [], 'dismissing older live card must not call dismissBlocked with newer blocked.at')
  assert.deepEqual(staleLive.bot.blocked, newerSameSession, 'newer bot.blocked must remain intact')

  // 2. Non-interactive settled row (readOnly) with liveFailure=true still uses only its own fields.
  const matchingBlocked = { code: 'AUTH', status: 401, requestId: 'req-ro-1', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 2000 }
  const readOnlyRow = groupCell({ code: 'AUTH', time: 2000, replySessionId: 'room-1-coder', blocked: matchingBlocked, readOnly: 'Read-only window' })
  const roTree = readOnlyRow.render()
  assert.equal(readOnlyRow.actionButtons(roTree).length, 0)
  const [roToggle] = walk(roTree, node => node.type === 'button' && String(node.props.className ?? '').includes('bt-fail-row-toggle'))
  roToggle.props.onClick()
  const roExpanded = readOnlyRow.render()
  assert.equal(walk(roExpanded, node => node.type === 'dd').map(textOf).includes('req-ro-1'), false, 'settled read-only row must not borrow blocked requestId')

  // 3. roomId-only match without session, requestId, or timestamp confirmation does not borrow or dismiss bot.blocked.
  const roomOnlyBlocked = { code: 'AUTH', status: 401, requestId: 'req-room-only', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder-2', at: 3000 }
  const roomOnlyCard = groupCell({ code: 'AUTH', time: undefined, memberSessions: {}, blocked: roomOnlyBlocked, signIn: false })
  roomOnlyCard.actionButtons(roomOnlyCard.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  assert.deepEqual(roomOnlyCard.calls, [], 'roomId-only match without session/requestId/timestamp confirmation must not call dismissBlocked')
  assert.deepEqual(roomOnlyCard.bot.blocked, roomOnlyBlocked)

  // 3b. Known memberSessionId mismatching blocked.sessionId still rejects bot.blocked even when roomId and timestamp match.
  const mismatchedSessionCard = groupCell({ code: 'AUTH', time: 3000, memberSessions: { coder: 'room-1-coder-1' }, blocked: roomOnlyBlocked, signIn: false })
  mismatchedSessionCard.actionButtons(mismatchedSessionCard.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  assert.deepEqual(mismatchedSessionCard.calls, [], 'known sessionId mismatch must not call dismissBlocked')
  assert.deepEqual(mismatchedSessionCard.bot.blocked, roomOnlyBlocked)

  // 4. ISO string reply.time rejects newer blocked.at when requestId does not confirm identity.
  const isoTime = '2026-12-28T03:00:00.000Z'
  const isoNewerBlocked = { code: 'AUTH', status: 401, requestId: 'req-iso-new', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: Date.parse(isoTime) + 1 }
  const isoCard = groupCell({ code: 'AUTH', time: isoTime, replySessionId: 'room-1-coder', blocked: isoNewerBlocked, signIn: false })
  isoCard.actionButtons(isoCard.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  assert.deepEqual(isoCard.calls, [], 'ISO reply.time must reject newer blocked.at')
  assert.deepEqual(isoCard.bot.blocked, isoNewerBlocked)

  // 5. Exact matching requestId confirms identity even if blocked.at was stamped after reply.time.
  const reqMatchBlocked = { code: 'AUTH', status: 401, requestId: 'req-exact-1', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 5005 }
  const reqMatchCard = groupCell({ code: 'AUTH', time: 5000, requestId: 'req-exact-1', replySessionId: 'room-1-coder', blocked: reqMatchBlocked, signIn: false })
  reqMatchCard.actionButtons(reqMatchCard.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  assert.deepEqual(reqMatchCard.calls, [['dismissBlocked', 'coder', 5005]], 'exact requestId match must confirm blocked record even when blocked.at > reply.time')
})

test('GroupFailureEvent binds joining to the initiated sign-in attempt and cancels on abandonment, replacement, or switching to API key', async () => {
  storageMap.clear()
  sessionStorageMap.clear()

  const attachSignInTracker = (side) => {
    let seq = 0
    let active = null
    const listeners = new Set()
    const notify = () => { for (const fn of listeners) fn() }
    side.actions.signIn = () => {
      seq += 1
      active = seq
      side.calls.push(['signIn', active])
      notify()
      return active
    }
    side.actions.closeSignIn = () => {
      active = null
      notify()
    }
    side.actions.signInAttempt = () => active
    side.actions.watchSignIn = (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    return {
      openFromElsewhere: () => side.actions.signIn(),
      closeDialog: () => side.actions.closeSignIn(),
    }
  }

  // 1. User starts sign-in from the card, then abandons/closes the dialog without signing in.
  //    Later signing in from another entry point must NOT mutate the Bot's model.
  const abandonedAccount = { status: 'signed-out', links: null }
  const abandoned = groupCell({
    code: 'MISSING_CREDENTIAL',
    time: 4001,
    blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 4001 },
    account: abandonedAccount,
    catalog: withAccount,
    signIn: true,
  })
  const abandonedTracker = attachSignInTracker(abandoned)
  abandoned.actionButtons(abandoned.render()).find(b => b.label === 'Sign in with a DeepSeek account').node.props.onClick()
  abandoned.render()
  abandonedTracker.closeDialog()
  abandoned.render()
  abandonedTracker.openFromElsewhere()
  abandonedAccount.status = 'credential-stored'
  abandoned.render()
  await tick()
  assert.equal(abandoned.calls.some(call => call[0] === 'updateBot'), false, 'abandoned sign-in must not trigger updateBot on later sign-in')

  // 2. Another sign-in attempt starts before the first finishes: completing the newer attempt must NOT mutate the Bot's model.
  const replacedAccount = { status: 'signed-out', links: null }
  const replaced = groupCell({
    code: 'MISSING_CREDENTIAL',
    time: 4002,
    blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 4002 },
    account: replacedAccount,
    catalog: withAccount,
    signIn: true,
  })
  const replacedTracker = attachSignInTracker(replaced)
  replaced.actionButtons(replaced.render()).find(b => b.label === 'Sign in with a DeepSeek account').node.props.onClick()
  replaced.render()
  replacedTracker.openFromElsewhere()
  replacedAccount.status = 'credential-stored'
  replaced.render()
  await tick()
  assert.equal(replaced.calls.some(call => call[0] === 'updateBot'), false, 'superseded sign-in attempt must not trigger updateBot')

  // 3. Completing THIS sign-in attempt (even if the dialog closes as credential-stored arrives) moves the Bot to the account model.
  const completedAccount = { status: 'signed-out', links: null }
  const completed = groupCell({
    code: 'MISSING_CREDENTIAL',
    time: 4003,
    blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 4003 },
    account: completedAccount,
    catalog: withAccount,
    signIn: true,
  })
  const completedTracker = attachSignInTracker(completed)
  completed.actionButtons(completed.render()).find(b => b.label === 'Sign in with a DeepSeek account').node.props.onClick()
  completed.render()
  completedAccount.status = 'credential-stored'
  completedTracker.closeDialog()
  completed.render()
  await tick()
  assert.deepEqual(
    completed.calls.filter(call => call[0] === 'updateBot'),
    [['updateBot', 'coder', { model: 'deepseek-account/deepseek-v4-flash' }]],
    'completing the card sign-in attempt must switch the Bot to the account model',
  )

  // 4. Switching to external API key onboarding (when inline setProviderKey is unavailable) cancels joining.
  const apiKeyAccount = { status: 'signed-out', links: null }
  const apiKeySide = groupCell({
    code: 'MISSING_CREDENTIAL',
    time: 4004,
    blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 4004 },
    account: apiKeyAccount,
    catalog: withAccount,
    signIn: true,
  })
  apiKeySide.actions.setProviderKey = undefined
  apiKeySide.actionButtons(apiKeySide.render()).find(b => b.label === 'Sign in with a DeepSeek account').node.props.onClick()
  apiKeySide.render()
  apiKeySide.actionButtons(apiKeySide.render()).find(b => b.label === 'Enter API key').node.props.onClick()
  apiKeySide.render()
  apiKeyAccount.status = 'credential-stored'
  apiKeySide.render()
  await tick()
  assert.equal(apiKeySide.calls.some(call => call[0] === 'onboarding'), true)
  assert.equal(apiKeySide.calls.some(call => call[0] === 'updateBot'), false, 'switching to external API key flow must cancel joining')

  // 5. Card becoming read-only cancels joining so later sign-in does not mutate the Bot's model.
  const settledAccount = { status: 'signed-out', links: null }
  const settledSide = groupCell({
    code: 'MISSING_CREDENTIAL',
    time: 4005,
    blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 4005 },
    account: settledAccount,
    catalog: withAccount,
    signIn: true,
  })
  settledSide.actionButtons(settledSide.render()).find(b => b.label === 'Sign in with a DeepSeek account').node.props.onClick()
  settledSide.render()
  settledSide.props.liveFailure = false
  settledSide.render()
  settledSide.props.liveFailure = true
  settledAccount.status = 'credential-stored'
  settledSide.render()
  await tick()
  assert.equal(settledSide.calls.some(call => call[0] === 'updateBot'), false, 'turning read-only must cancel joining')
})

test('GroupFailureEvent matches PART_SWITCH_FAILED bot.blocked when member session is cleared and preserves state when roomSeq arrives', async () => {
  storageMap.clear()
  sessionStorageMap.clear()

  // 1. PART_SWITCH_FAILED clears room.sessions[bot.id] while bot.blocked still holds the switching sessionId.
  const switchBlocked = { code: 'PART_SWITCH_FAILED', roomId: 'room-1', sessionId: 'switching-session-1', at: 5000 }
  const switchSide = groupCell({
    code: 'PART_SWITCH_FAILED',
    time: 5000,
    memberSessions: {},
    blocked: switchBlocked,
    signIn: false,
  })
  const switchButtons = switchSide.actionButtons(switchSide.render())
  const retryBtn = switchButtons.find(b => b.label === 'Retry')
  assert.ok(retryBtn, 'PART_SWITCH_FAILED with cleared member session must still expose Retry')
  retryBtn.node.props.onClick()
  await tick()
  assert.deepEqual(
    switchSide.calls,
    [['resume', 'coder', { sessionId: 'switching-session-1', roomId: 'room-1' }]],
    'Retry must pass blocked.sessionId to actions.resume',
  )
  const dismissSide = groupCell({
    code: 'PART_SWITCH_FAILED',
    time: 5000,
    memberSessions: {},
    blocked: switchBlocked,
    signIn: false,
  })
  dismissSide.actionButtons(dismissSide.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  assert.deepEqual(
    dismissSide.calls,
    [['dismissBlocked', 'coder', 5000]],
    'Dismiss must clear PART_SWITCH_FAILED bot.blocked on host',
  )

  // 2. Populating roomSeq on the same live failure must not reset open ModelKeyCard or in-flight Retry state.
  const seqSide = groupCell({
    code: 'MISSING_CREDENTIAL',
    time: 6000,
    callId: 'call-seq',
    replyIndex: 1,
    replySessionId: 'room-1-coder',
    blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 6000 },
    signIn: false,
  })
  const initialSeqButtons = seqSide.actionButtons(seqSide.render())
  initialSeqButtons.find(b => b.label === 'Enter API key').node.props.onClick()
  const openedKeyTree = seqSide.render()
  const [openedKeyCard] = walk(openedKeyTree, node => node.type?.name === 'ModelKeyCard')
  assert.ok(openedKeyCard, 'ModelKeyCard should be open before roomSeq arrives')
  const keyBeforeSeq = openedKeyCard.key

  seqSide.props.reply = { ...seqSide.props.reply, roomSeq: 42 }
  const afterSeqTree = seqSide.render()
  const [afterSeqKeyCard] = walk(afterSeqTree, node => node.type?.name === 'ModelKeyCard')
  assert.ok(afterSeqKeyCard, 'ModelKeyCard must stay open when roomSeq is populated')
  assert.equal(afterSeqKeyCard.key, keyBeforeSeq, 'ModelKeyCard key must remain stable when roomSeq is populated')

  let resolveResume
  const pendingResume = new Promise(resolve => { resolveResume = resolve })
  const retrySeqSide = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: 6002,
    callId: 'call-seq-retry',
    replyIndex: 3,
    replySessionId: 'room-1-coder',
  })
  retrySeqSide.actions.resume = (id, opts) => {
    retrySeqSide.calls.push(['resume', id, opts])
    return pendingResume
  }
  retrySeqSide.actionButtons(retrySeqSide.render()).find(b => b.label === 'Retry').node.props.onClick()
  assert.ok(retrySeqSide.actionButtons(retrySeqSide.render()).some(b => b.label === 'Retrying…'), 'Retry should be busy before roomSeq arrives')
  retrySeqSide.props.reply = { ...retrySeqSide.props.reply, roomSeq: 43 }
  assert.ok(retrySeqSide.actionButtons(retrySeqSide.render()).some(b => b.label === 'Retrying…'), 'in-flight Retry state must not reset when roomSeq is populated')
  resolveResume(true)
  await tick()

  // 3. Dismissing a failure before roomSeq arrives must stay dismissed after roomSeq is populated (including across remount).
  const dismissSeqSide = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: 6001,
    callId: 'call-seq-dismiss',
    replyIndex: 2,
    replySessionId: 'room-1-coder',
  })
  dismissSeqSide.actionButtons(dismissSeqSide.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  dismissSeqSide.props.reply = { ...dismissSeqSide.props.reply, roomSeq: 77 }
  assert.equal(dismissSeqSide.actionButtons(dismissSeqSide.render()).length, 0, 'dismissed card must stay settled when roomSeq is populated')
  const remountedWithSeq = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: 6001,
    callId: 'call-seq-dismiss',
    replyIndex: 2,
    replySessionId: 'room-1-coder',
    roomSeq: 77,
  })
  assert.equal(remountedWithSeq.actionButtons(remountedWithSeq.render()).length, 0, 'remounted card with populated roomSeq must remain dismissed from storage')

  // 4. Dismissing a failure that already has roomSeq persists symmetrically so a non-roomSeq re-render/remount stays dismissed.
  const dismissWithSeq = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: 6003,
    callId: 'call-seq-sym',
    replyIndex: 4,
    replySessionId: 'room-1-coder',
    roomSeq: 88,
  })
  dismissWithSeq.actionButtons(dismissWithSeq.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  const remountedWithoutSeq = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: 6003,
    callId: 'call-seq-sym',
    replyIndex: 4,
    replySessionId: 'room-1-coder',
  })
  assert.equal(remountedWithoutSeq.actionButtons(remountedWithoutSeq.render()).length, 0, 'dismissing a row with roomSeq must also match when re-rendered without roomSeq')
})

test('GroupFailureEvent skips storage/store subscriptions on settled rows and ignores stale async RPC callbacks after token change', async () => {
  storageMap.clear()
  sessionStorageMap.clear()
  storageMap.set('ds-bot.dismissed-group-failures.v1', JSON.stringify(['room-1:coder:1:room-1-coder:RATE_LIMIT:7000::call-old#0:1']))

  // 1. Settled historical row (liveFailure: false) must not read storage or subscribe to account/sign-in stores.
  let signInEntryReads = 0
  let signInAttemptReads = 0
  let watchSignInCalls = 0
  const settledSide = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: 7001,
    callId: 'call-settled',
    replyIndex: 0,
    roomSeq: 91,
    liveFailure: false,
  })
  settledSide.actions.signInEntry = () => { signInEntryReads += 1; return null }
  settledSide.actions.signInAttempt = () => { signInAttemptReads += 1; return null }
  settledSide.actions.watchSignIn = () => { watchSignInCalls += 1; return () => {} }
  const localBefore = localStorageGetCount
  const sessionBefore = sessionStorageGetCount
  assert.equal(settledSide.actionButtons(settledSide.render()).length, 0)
  assert.equal(localStorageGetCount, localBefore, 'settled row must not read localStorage')
  assert.equal(sessionStorageGetCount, sessionBefore, 'settled row must not read sessionStorage')
  assert.equal(signInEntryReads, 0, 'settled row must not read signInEntry')
  assert.equal(signInAttemptReads, 0, 'settled row must not read signInAttempt')
  assert.equal(watchSignInCalls, 0, 'settled row must not subscribe to watchSignIn')

  // 2. Idle live row does not read signInAttempt until joining starts.
  let liveSignInAttemptReads = 0
  const idleLive = groupCell({ code: 'RATE_LIMIT', status: 429, time: 7002 })
  idleLive.actions.signInAttempt = () => { liveSignInAttemptReads += 1; return null }
  idleLive.actions.watchSignIn = () => () => {}
  idleLive.render()
  assert.equal(liveSignInAttemptReads, 0, 'idle live row must not read signInAttempt before starting sign-in')

  // 3. Stale async resume/startCleanPart/dismiss rejections must not overwrite a newer failure's state.
  let rejectResumeA
  const resumePromiseA = new Promise((_, reject) => { rejectResumeA = reject })
  const raceSide = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: 7010,
    callId: 'call-race',
    replyIndex: 0,
    replySessionId: 'room-1-coder',
  })
  raceSide.actions.resume = () => resumePromiseA
  raceSide.actionButtons(raceSide.render()).find(b => b.label === 'Retry').node.props.onClick()
  assert.ok(raceSide.actionButtons(raceSide.render()).some(b => b.label === 'Retrying…'))

  // Replace failure A with failure B in place before A's RPC settles.
  raceSide.props.reply = { ...raceSide.props.reply, code: 'TIMEOUT', time: 7011 }
  raceSide.render()
  assert.ok(raceSide.actionButtons(raceSide.render()).some(b => b.label === 'Retry'), 'new failure B must start idle')
  rejectResumeA(new Error('stale failure A error'))
  await tick()
  const treeB = raceSide.render()
  assert.equal(walk(treeB, node => node.props?.className === 'bt-fail-error').length, 0, 'stale resume rejection from failure A must not write error onto failure B')

  // Stale startCleanPart rejection must not overwrite failure C.
  let rejectPartB
  const partPromiseB = new Promise((_, reject) => { rejectPartB = reject })
  const partRace = groupCell({
    code: 'CONTEXT_WINDOW_EXCEEDED',
    time: 7020,
    callId: 'call-part-race',
    replyIndex: 0,
    replySessionId: 'room-1-coder',
  })
  partRace.actions.groupNewPart = () => partPromiseB
  partRace.actionButtons(partRace.render()).find(b => b.label === 'Start a new part').node.props.onClick()
  partRace.render()
  partRace.props.reply = { ...partRace.props.reply, time: 7021 }
  partRace.render()
  rejectPartB(new Error('stale new-part error'))
  await tick()
  assert.equal(walk(partRace.render(), node => node.props?.className === 'bt-fail-error').length, 0, 'stale groupNewPart rejection must not write error onto newer failure')

  // Stale dismiss rejection must not overwrite newer failure D.
  let rejectDismissC
  const dismissPromiseC = new Promise((_, reject) => { rejectDismissC = reject })
  const dismissRace = groupCell({
    code: 'AUTH',
    status: 401,
    time: 7030,
    callId: 'call-dismiss-race',
    replyIndex: 0,
    replySessionId: 'room-1-coder',
    blocked: { code: 'AUTH', status: 401, provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', at: 7030 },
  })
  dismissRace.actions.dismissBlocked = () => dismissPromiseC
  dismissRace.actionButtons(dismissRace.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  dismissRace.render()
  dismissRace.props.reply = { ...dismissRace.props.reply, code: 'RATE_LIMIT', status: 429, time: 7031 }
  dismissRace.render()
  rejectDismissC(new Error('stale dismiss error'))
  await tick()
  assert.equal(walk(dismissRace.render(), node => node.props?.className === 'bt-fail-error').length, 0, 'stale dismissBlocked rejection must not write error onto newer failure')
})

test('GroupFailureEvent keeps dismissal and interaction state stable across live-to-ledger replyIndex shifts and invokes onWake on Retry', async () => {
  storageMap.clear()
  sessionStorageMap.clear()

  // 1. Live failure with reliable time dismissed at replyIndex 0 stays dismissed when ledger shifts it to replyIndex 1 with roomSeq.
  const liveDismiss = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: 8100,
    callId: 'call-shift',
    replyIndex: 0,
    replySessionId: 'room-1-coder',
  })
  liveDismiss.actionButtons(liveDismiss.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  const ledgerShifted = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: 8100,
    roomSeq: 55,
    callId: 'call-shift',
    replyIndex: 1,
    replySessionId: 'room-1-coder',
  })
  assert.equal(
    ledgerShifted.actionButtons(ledgerShifted.render()).length,
    0,
    'dismissed live failure with stable time must remain dismissed when ledger shifts replyIndex and populates roomSeq',
  )

  // 2. Live failure with requestId (no time) keeps open ModelKeyCard and dismissal across replyIndex shift.
  const reqIdShift = groupCell({
    code: 'MISSING_CREDENTIAL',
    time: null,
    requestId: 'req-shift-1',
    callId: 'call-shift-req',
    replyIndex: 0,
    replySessionId: 'room-1-coder',
    blocked: { code: 'MISSING_CREDENTIAL', provider: 'deepseek-official', roomId: 'room-1', sessionId: 'room-1-coder', requestId: 'req-shift-1', at: 8101 },
    signIn: false,
  })
  reqIdShift.actionButtons(reqIdShift.render()).find(b => b.label === 'Enter API key').node.props.onClick()
  const [cardBeforeShift] = walk(reqIdShift.render(), node => node.type?.name === 'ModelKeyCard')
  assert.ok(cardBeforeShift, 'ModelKeyCard should open before index shift')
  reqIdShift.props.reply = { ...reqIdShift.props.reply, roomSeq: 56 }
  reqIdShift.props.replyIndex = 2
  const [cardAfterShift] = walk(reqIdShift.render(), node => node.type?.name === 'ModelKeyCard')
  assert.ok(cardAfterShift, 'ModelKeyCard must stay open when replyIndex shifts on a requestId-identified failure')
  assert.equal(cardAfterShift.key, cardBeforeShift.key)

  // 3. Timeless/requestId-less failures still use callId#replyIndex so distinct row indices stay distinct.
  const timelessIdx0 = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: null,
    callId: 'call-timeless-shift',
    replyIndex: 0,
    replySessionId: 'room-1-coder',
  })
  timelessIdx0.actionButtons(timelessIdx0.render()).find(b => b.label === 'Dismiss').node.props.onClick()
  await tick()
  const timelessIdx1 = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: null,
    callId: 'call-timeless-shift',
    replyIndex: 1,
    replySessionId: 'room-1-coder',
  })
  assert.ok(
    timelessIdx1.actionButtons(timelessIdx1.render()).some(b => b.label === 'Dismiss'),
    'timeless/requestId-less failure at a different replyIndex must remain interactive',
  )

  // 4. Retry calls onWake when resume succeeds, and does not call onWake when resume returns false or rejects.
  let wakeCount = 0
  const wakeSide = groupCell({
    code: 'RATE_LIMIT',
    status: 429,
    time: 8200,
    replySessionId: 'room-1-coder',
  })
  wakeSide.props.onWake = () => { wakeCount += 1 }
  wakeSide.actions.resume = async () => false
  wakeSide.actionButtons(wakeSide.render()).find(b => b.label === 'Retry').node.props.onClick()
  await tick()
  assert.equal(wakeCount, 0, 'resume returning false must not invoke onWake')

  wakeSide.actions.resume = async () => true
  wakeSide.actionButtons(wakeSide.render()).find(b => b.label === 'Retry').node.props.onClick()
  await tick()
  assert.equal(wakeCount, 1, 'successful resume must invoke onWake')
})



