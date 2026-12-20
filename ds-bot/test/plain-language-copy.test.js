import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export * from './brand.js'
      export * from './tool-labels.js'
      export * from './copy.js'
      export * from './new-part-copy.js'
      export * from '../shared/new-part-syntax.js'
      export * from './new-part-model.js'
      export { NEW_PART } from './command-actions.js'
      export { ToolApprovalCard } from './approval-card.js'
      export { SecretCard } from './secret-card.js'
      export { QueueDockPresenter } from './queue-dock.js'
    `,
    resolveDir: fileURLToPath(new URL('../src/client', import.meta.url)),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react'],
})

const createReactHarness = () => {
  const states = []
  let cursor = 0
  let idSeq = 0
  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...(props || {}),
          children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
        },
      }
    },
    forwardRef(fn) { return fn },
    memo(fn) { return fn },
    useId() { return `:r${++idSeq}:` },
    useState(init) {
      const idx = cursor++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      const setState = next => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setState]
    },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useRef(val) { return { current: val } },
  }
  const render = (Component, props) => {
    cursor = 0
    return expand(Component(props))
  }
  const reset = () => {
    states.length = 0
    cursor = 0
    idSeq = 0
  }
  const expand = node => {
    if (Array.isArray(node)) return node.map(expand)
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') return expand(node.type(node.props || {}))
    if (node.props?.children !== undefined) {
      return { ...node, props: { ...node.props, children: expand(node.props.children) } }
    }
    return node
  }
  return { react, render, reset }
}

const { react, render, reset } = createReactHarness()
const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  require: name => (name === 'react' ? react : {}),
  window: { location: { protocol: 'https:', hostname: 'localhost' } },
  location: { protocol: 'https:', hostname: 'localhost' },
  navigator: { platform: 'MacIntel' },
})

const {
  isStandaloneDesktop,
  isDshPluginDesktop,
  hostName,
  shortHostName,
  agentDisplayName,
  addAgentLabel,
  removeAgentLabel,
  plainAgentSessionSubtitle,
  emptyModelsHint,
  noModelsSetUpHint,
  defaultPresetName,
  defaultPresetDescription,
  presetFallbackDescription,
  botUpdateInstalledLabel,
  botUpdateRestartText,
  engineRowLabel,
  engineUpdateDialogLabel,
  engineUpdatingLabel,
  engineInstalledRestartText,
  engineAvailableLabel,
  engineVersionHeading,
  humanizeToolId,
  formatToolApprovalTitle,
  rawToolId,
  freshConversationLabel,
  freshConversationDescription,
  freshConversationRefusals,
  queueSendNowLabel,
  queueSendNowTitle,
  queueSendNowError,
  composerSendQueuedPlaceholder,
  NEW_PART,
  NEW_PART_ALIASES,
  parseNewPartLine,
  formatGroupNewPartOutcome,
  ToolApprovalCard,
  SecretCard,
  QueueDockPresenter,
} = mod.exports

const allNodes = (node, pred) => {
  if (Array.isArray(node)) return node.flatMap(n => allNodes(n, pred))
  if (!node || typeof node !== 'object') return []
  return [...(pred(node) ? [node] : []), ...allNodes(node.props?.children, pred)]
}

const textOf = node => {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

test('brand helper adapts host, agent, preset, and update copy between standalone desktop and DSH plugin modes', () => {
  const desktopWin = { dsBotApp: {} }
  const pluginWin = { dshDesktop: {} }
  const emptyWin = {}

  assert.equal(isStandaloneDesktop(desktopWin), true)
  assert.equal(isDshPluginDesktop(desktopWin), false)
  assert.equal(isStandaloneDesktop(pluginWin), false)
  assert.equal(isDshPluginDesktop(pluginWin), true)
  assert.equal(isStandaloneDesktop(emptyWin), false)

  // Standalone desktop copy never leaks DSH / DeepSeek Harness jargon.
  assert.equal(hostName(desktopWin), 'DS Bot')
  assert.equal(shortHostName(desktopWin), 'DS Bot')
  assert.equal(agentDisplayName(desktopWin), 'Classic Agent')
  assert.equal(addAgentLabel(desktopWin), 'Add Classic Agent')
  assert.equal(removeAgentLabel(desktopWin), 'Remove Classic Agent')
  assert.equal(plainAgentSessionSubtitle(desktopWin), 'Plain chat session')
  assert.equal(defaultPresetName(desktopWin), 'DS Bot default')
  assert.equal(noModelsSetUpHint(desktopWin), 'No models are set up in DS Bot yet.')
  assert.equal(engineRowLabel(desktopWin), 'Runtime engine')
  assert.equal(engineUpdateDialogLabel(desktopWin), 'Engine update')
  assert.equal(engineAvailableLabel('1.2.3', desktopWin), 'DS Bot engine 1.2.3 is available')
  assert.equal(engineVersionHeading('1.2.3', desktopWin), 'DS Bot engine 1.2.3')

  const desktopStrings = [
    hostName(desktopWin),
    shortHostName(desktopWin),
    agentDisplayName(desktopWin),
    addAgentLabel(desktopWin),
    removeAgentLabel(desktopWin),
    plainAgentSessionSubtitle(desktopWin),
    defaultPresetName(desktopWin),
    defaultPresetDescription(desktopWin),
    noModelsSetUpHint(desktopWin),
    emptyModelsHint(desktopWin),
    presetFallbackDescription('missing', desktopWin),
    presetFallbackDescription('', desktopWin),
    botUpdateInstalledLabel('1.2.3', desktopWin),
    botUpdateRestartText('1.2.3', desktopWin),
    engineRowLabel(desktopWin),
    engineUpdateDialogLabel(desktopWin),
    engineUpdatingLabel(desktopWin),
    engineInstalledRestartText('1.2.3', desktopWin),
    engineAvailableLabel('1.2.3', desktopWin),
    engineVersionHeading('1.2.3', desktopWin),
  ]
  for (const s of desktopStrings) {
    assert.doesNotMatch(s, /\bDSH\b|DeepSeek Harness|\bdsh\b|Harness/, `standalone desktop string leaked DSH branding: ${s}`)
  }

  // DSH plugin mode preserves DSH / DeepSeek Harness branding.
  assert.equal(hostName(pluginWin), 'DeepSeek Harness')
  assert.equal(shortHostName(pluginWin), 'DSH')
  assert.equal(agentDisplayName(pluginWin), 'DSH Agent')
  assert.equal(addAgentLabel(pluginWin), 'Add DSH Agent')
  assert.equal(removeAgentLabel(pluginWin), 'Remove DSH Agent')
  assert.equal(plainAgentSessionSubtitle(pluginWin), 'Plain dsh session')
  assert.equal(defaultPresetName(pluginWin), 'DSH default')
  assert.equal(noModelsSetUpHint(pluginWin), 'No models are set up in DeepSeek Harness yet.')
  assert.match(botUpdateInstalledLabel('1.2.3', pluginWin), /Restart DSH/)
  assert.match(botUpdateRestartText('1.2.3', pluginWin), /Restart DSH/)
  assert.equal(engineRowLabel(pluginWin), 'DeepSeek Harness')
  assert.equal(engineUpdateDialogLabel(pluginWin), 'DSH update')
})

test('tool-labels maps built-in tools, namespaced MCP tools, and unknown snake_case/camelCase IDs to plain language', () => {
  assert.equal(rawToolId({ tool: 'mcp__github__create_issue' }), 'mcp__github__create_issue')
  assert.equal(rawToolId('web_search_v2'), 'web_search_v2')

  // Built-in approval titles
  assert.equal(formatToolApprovalTitle('bash', 'Chief'), 'Allow Chief to run this command?')
  assert.equal(formatToolApprovalTitle('bash', ''), 'Allow running this command?')
  assert.equal(formatToolApprovalTitle('write', 'Chief'), 'Allow Chief to edit this file?')
  assert.equal(formatToolApprovalTitle('read_file', 'Chief'), 'Allow Chief to read files?')
  assert.equal(formatToolApprovalTitle('grep', 'Chief'), 'Allow Chief to search files?')
  assert.equal(formatToolApprovalTitle('web_search_v2', 'Chief'), 'Allow Chief to search the web?')
  assert.equal(formatToolApprovalTitle('web_fetch', 'Chief'), 'Allow Chief to fetch a web page?')
  assert.equal(formatToolApprovalTitle('browser_click', 'Chief'), 'Allow Chief to use the browser?')
  assert.equal(formatToolApprovalTitle('computer_use', 'Chief'), 'Allow Chief to control the computer?')
  assert.equal(formatToolApprovalTitle('send_email', 'Chief'), 'Allow Chief to send an email?')

  // Namespaced MCP tools and unknown snake_case/camelCase IDs
  assert.equal(humanizeToolId('mcp__github__create_issue'), 'GitHub: create issue')
  assert.equal(humanizeToolId('slack:postMessage'), 'Slack: post message')
  assert.equal(humanizeToolId('filesystem/read_file'), 'Filesystem: read file')
  assert.equal(humanizeToolId('fetch_invoice_pdf'), 'fetch invoice PDF')
  assert.equal(humanizeToolId('updateCalendarEvent'), 'update calendar event')

  const mcpTitle = formatToolApprovalTitle('mcp__github__create_issue', 'Chief')
  assert.equal(mcpTitle, 'Allow Chief to use GitHub: create issue?')
  assert.doesNotMatch(mcpTitle, /mcp__|create_issue/)

  // Namespaced external tools whose local names overlap built-in tool sets preserve service context
  assert.equal(formatToolApprovalTitle('mcp__github__create_file', 'Chief'), 'Allow Chief to use GitHub: create file?')
  assert.equal(formatToolApprovalTitle('gdrive:read_file', 'Chief'), 'Allow Chief to use Gdrive: read file?')
  assert.equal(formatToolApprovalTitle('filesystem/read_file', 'Chief'), 'Allow Chief to use Filesystem: read file?')

  // Builtin, default, and explicit browser namespaces still classify as built-in actions
  assert.equal(formatToolApprovalTitle('builtin:read_file', 'Chief'), 'Allow Chief to read files?')
  assert.equal(formatToolApprovalTitle('default:bash', 'Chief'), 'Allow Chief to run this command?')
  assert.equal(formatToolApprovalTitle('browser:navigate', 'Chief'), 'Allow Chief to use the browser?')
})

test('ToolApprovalCard hides raw tool ID behind collapsible Technical details disclosure by default', () => {
  reset()
  const props = {
    approval: {
      toolCallId: 'tc-1',
      tool: 'mcp__github__create_issue',
      command: 'gh issue create --title "Bug"',
      reasons: ['Needs write access to repository'],
    },
    botName: 'Chief',
    onRespond: () => {},
  }
  let tree = render(ToolApprovalCard, props)
  const initialText = textOf(tree)
  assert.match(initialText, /Allow Chief to use GitHub: create issue\?/)
  assert.doesNotMatch(initialText, /mcp__github__create_issue/, 'raw tool ID must not appear before expanding Technical details')

  const toggle = allNodes(tree, n => n.type === 'summary' && textOf(n).includes('Technical details'))[0]
  assert.ok(toggle, 'Technical details toggle summary must be rendered')
  assert.equal(toggle.props['aria-expanded'], false)

  toggle.props.onClick({ preventDefault() {} })
  tree = render(ToolApprovalCard, props)
  const expandedText = textOf(tree)
  assert.match(expandedText, /mcp__github__create_issue/, 'raw tool ID must appear when Technical details is expanded')
})

test('SecretCard uses plain-language copy by default and hides $DSH_SECRET_* and op:// behind Technical details', () => {
  reset()
  const regularProps = {
    sessionId: 'b1',
    bot: { id: 'b1', name: 'Billing Bot', sessionId: 'b1' },
    request: {
      id: 'sec-1',
      name: 'STRIPE_API_KEY',
      reason: 'Used to check billing status',
      kind: 'fill',
      delivery: 'vault',
    },
    roster: { byId: { b1: { id: 'b1', name: 'Billing Bot' } } },
    actions: { respondSecret: async () => {} },
    inline: true,
  }
  let tree = render(SecretCard, regularProps)
  const initialText = textOf(tree)
  assert.match(initialText, /Billing Bot never sees this value\. It is delivered securely when needed\./)
  assert.doesNotMatch(initialText, /\$DSH_SECRET_/, '$DSH_SECRET_* must not appear in primary security copy')

  const toggle = allNodes(tree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0]
  assert.ok(toggle, 'Technical details toggle must exist on SecretCard')
  assert.equal(toggle.props['aria-expanded'], false)
  toggle.props.onClick()
  tree = render(SecretCard, regularProps)
  assert.match(textOf(tree), /\$DSH_SECRET_STRIPE_API_KEY/, 'env var name should appear inside Technical details')

  // Switch to 1Password source mode and verify op:// example is hidden until Technical details is expanded
  reset()
  tree = render(SecretCard, regularProps)
  const opSwitchBtn = allNodes(tree, n => n.type === 'button' && textOf(n) === '1Password')[0]
  assert.ok(opSwitchBtn, '1Password source toggle must exist when opAvailable is true')
  opSwitchBtn.props.onClick()
  let opTree = render(SecretCard, regularProps)
  const opInitialText = textOf(opTree)
  assert.match(opInitialText, /Only the 1Password reference is saved and unlocked on demand/)
  assert.doesNotMatch(opInitialText, /op:\/\/vault\/item\/field/, 'op:// format example must stay inside Technical details')

  const opToggle = allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0]
  assert.ok(opToggle)
  opToggle.props.onClick()
  opTree = render(SecretCard, regularProps)
  assert.match(textOf(opTree), /op:\/\/vault\/item\/field/, 'op:// format example should appear inside Technical details')

  // Entering an invalid 1Password reference auto-expands Technical details so the op:// example is visible immediately
  reset()
  tree = render(SecretCard, regularProps)
  allNodes(tree, n => n.type === 'button' && textOf(n) === '1Password')[0].props.onClick()
  opTree = render(SecretCard, regularProps)
  const refInput = allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0]
  assert.ok(refInput, '1Password reference input must be rendered')
  refInput.props.onChange({ target: { value: 'invalid-ref' } })
  opTree = render(SecretCard, regularProps)
  const invalidText = textOf(opTree)
  assert.match(invalidText, /Enter a valid 1Password secret reference\./)
  assert.match(invalidText, /op:\/\/vault\/item\/field/, 'Technical details must auto-expand on invalid 1Password reference')
  const autoExpandedToggle = allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0]
  assert.equal(autoExpandedToggle.props['aria-expanded'], true)

  // User can still manually collapse Technical details without subsequent invalid edits forcing it back open
  autoExpandedToggle.props.onClick()
  opTree = render(SecretCard, regularProps)
  assert.equal(allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'], false)
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onChange({ target: { value: 'still-invalid' } })
  opTree = render(SecretCard, regularProps)
  assert.equal(allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'], false)
})

test('plain-language copy glossary avoids banned jargon while preserving /new-part protocol and steer RPC kind', async () => {
  const primaryCopy = [
    freshConversationLabel(),
    freshConversationDescription(false),
    freshConversationDescription(true),
    freshConversationRefusals.attachments(),
    freshConversationRefusals.olderConversation(),
    freshConversationRefusals.unavailable(),
    queueSendNowLabel(true, false),
    queueSendNowTitle(true, false),
    queueSendNowError(true),
    composerSendQueuedPlaceholder({ running: true, enterToSend: true }),
    composerSendQueuedPlaceholder({ running: true, enterToSend: false, shortcut: '⌘↵' }),
    formatGroupNewPartOutcome({ switched: [{ name: 'Chief' }], alreadyClean: [], skipped: [] }).text,
  ]
  for (const s of primaryCopy) {
    assert.doesNotMatch(s, /\bpart\b/i, `banned jargon "part" found in: ${s}`)
    assert.doesNotMatch(s, /\bsteer\b/i, `banned jargon "steer" found in: ${s}`)
    assert.doesNotMatch(s, /\$DSH_SECRET_/, `env var leaked in: ${s}`)
  }

  // Command protocol & Chinese aliases stay intact
  assert.equal(NEW_PART, 'new-part')
  assert.ok(NEW_PART_ALIASES.includes('换段'))
  assert.ok(NEW_PART_ALIASES.includes('新的一段'))
  assert.ok(parseNewPartLine('/new-part @Chief'))
  assert.ok(parseNewPartLine('/换段'))

  // QueueDockPresenter shows "Send now" while dispatching `{ kind: 'steer' }`
  reset()
  const dispatched = []
  const queueTree = render(QueueDockPresenter, {
    queue: [{ id: 'q1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Follow up' }] }],
    running: true,
    updateQueue: async (id, action) => { dispatched.push({ id, action }); return { ok: true } },
    actions: { reportError: () => {} },
    onWithdraw: () => {},
  })
  const buttons = allNodes(queueTree, n => n.type === 'button')
  const sendNowBtn = buttons.find(b => b.props['aria-label'] === 'Send now')
  assert.ok(sendNowBtn, 'QueueDockPresenter must label the interrupt button "Send now"')
  assert.equal(buttons.find(b => /steer/i.test(String(b.props['aria-label'] ?? ''))), undefined)
  sendNowBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(JSON.parse(JSON.stringify(dispatched)), [{ id: 'q1', action: { kind: 'steer' } }])
})
