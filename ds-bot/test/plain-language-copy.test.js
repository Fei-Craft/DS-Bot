import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createChunkLoader, findChunkUrl } from '../src/client/chunk-retry.js'
import { followBasics } from '../src/shared/theme-edit.js'
import { BUILT_IN_THEMES } from '../src/shared/theme-palette.js'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export * from './brand.js'
      export * from './brand-copy.js'
      export * from './tool-labels.js'
      export * from './copy.js'
      export * from './queue-copy.js'
      export * from './new-part-copy.js'
      export * from '../shared/new-part-syntax.js'
      export * from './new-part-model.js'
      export { NEW_PART } from './command-actions.js'
      export { ToolApprovalCard } from './approval-card.js'
      export { SecretCard, SecretsPage } from './secret-card.js'
      export { failureText } from './turn-error.js'
      export { QueueDockPresenter } from './queue-dock.js'
      export { TECH_DETAILS_CSS } from './tech-details.js'
      export { ownerFace } from './usage-page.js'
    `,
    resolveDir: fileURLToPath(new URL('../src/client', import.meta.url)),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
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
    useRef(val) {
      const idx = cursor++
      if (!(idx in states)) states[idx] = { current: val }
      return states[idx]
    },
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
const vmWindow = { location: { protocol: 'https:', hostname: 'localhost' } }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  require: name => (name === 'react' ? react : {}),
  window: vmWindow,
  location: vmWindow.location,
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
  interruptedTurnMessage,
  localAgentsUnavailableHint,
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
  queueSendNowBatchError,
  composerSendQueuedPlaceholder,
  NEW_PART,
  NEW_PART_ALIASES,
  parseNewPartLine,
  formatGroupNewPartOutcome,
  ToolApprovalCard,
  SecretCard,
  SecretsPage,
  QueueDockPresenter,
  TECH_DETAILS_CSS,
  ownerFace,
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
  assert.equal(engineUpdatingLabel(desktopWin), 'Updating DS Bot engine…')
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
    interruptedTurnMessage(desktopWin),
    localAgentsUnavailableHint(desktopWin),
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
  assert.equal(interruptedTurnMessage(desktopWin), 'DS Bot stopped before this turn finished.')
  assert.equal(interruptedTurnMessage(pluginWin), 'DeepSeek Harness stopped before this turn finished.')
  assert.equal(localAgentsUnavailableHint(desktopWin), 'DS Bot cannot register local agent routes.')
  assert.equal(localAgentsUnavailableHint(pluginWin), 'This DSH cannot register local agent routes.')
  assert.equal(engineUpdateDialogLabel(pluginWin), 'DSH update')
  assert.equal(engineUpdatingLabel(pluginWin), 'Updating DSH…')
})

test('brand helper respects explicit __DS_BOT_STANDALONE__ false vs true build flags', () => {
  const evalWithFlag = flag => {
    const flaggedMod = { exports: {} }
    runInNewContext(outputFiles[0].text, {
      module: flaggedMod,
      exports: flaggedMod.exports,
      require: name => (name === 'react' ? react : {}),
      window: { location: { protocol: 'https:', hostname: 'localhost' } },
      location: { protocol: 'https:', hostname: 'localhost' },
      navigator: { platform: 'MacIntel' },
      __DS_BOT_STANDALONE__: flag,
    })
    return flaggedMod.exports
  }

  const nonStandalone = evalWithFlag(false)
  assert.equal(nonStandalone.isStandaloneDesktop(), false)
  assert.equal(nonStandalone.agentDisplayName(), 'DSH Agent')
  assert.equal(nonStandalone.hostName(), 'DeepSeek Harness')
  assert.equal(nonStandalone.isDshPluginDesktop({ dshDesktop: {} }), true)

  const standalone = evalWithFlag(true)
  assert.equal(standalone.isStandaloneDesktop(), true)
  assert.equal(standalone.agentDisplayName(), 'Classic Agent')
  assert.equal(standalone.hostName(), 'DS Bot')
  assert.equal(standalone.isDshPluginDesktop(), false)
  // All brand helpers stay consistent in a STANDALONE_BUILD=true bundle even when an explicit DSH scope is passed.
  const pluginScope = { dshDesktop: {} }
  assert.equal(standalone.isStandaloneDesktop({ dsBotApp: false }), true)
  assert.equal(standalone.isStandaloneDesktop(pluginScope), true)
  assert.equal(standalone.agentDisplayName({ dsBotApp: false }), 'Classic Agent')
  assert.equal(standalone.isDshPluginDesktop(pluginScope), false)
  assert.equal(standalone.hostName(pluginScope), 'DS Bot')
  assert.equal(standalone.emptyModelsHint(pluginScope), "Add a provider and a model in Settings first, or pick one in the Bot's chat later.")
  assert.equal(standalone.noModelsSetUpHint(pluginScope), 'No models are set up in DS Bot yet.')
  assert.equal(standalone.defaultPresetName(pluginScope), 'DS Bot default')
  assert.equal(standalone.defaultPresetDescription(pluginScope), 'The default for new tasks in DS Bot.')
  assert.equal(standalone.presetFallbackDescription('missing', pluginScope), 'Standard is unavailable (missing); DS Bot will choose the preset.')
  assert.equal(standalone.engineRowLabel(pluginScope), 'Runtime engine')
  assert.equal(standalone.interruptedTurnMessage(pluginScope), 'DS Bot stopped before this turn finished.')
  assert.equal(standalone.localAgentsUnavailableHint(pluginScope), 'DS Bot cannot register local agent routes.')
  assert.equal(nonStandalone.localAgentsUnavailableHint(pluginScope), 'This DSH cannot register local agent routes.')
  assert.equal(standalone.failureText('INTERRUPTED', { name: 'Chief', provider: 'DeepSeek' }), 'DS Bot stopped before this turn finished.')
  assert.equal(nonStandalone.failureText('INTERRUPTED', { name: 'Chief', provider: 'DeepSeek' }), 'DeepSeek Harness stopped before this turn finished.')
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
  assert.equal(formatToolApprovalTitle('draft_email', 'Chief'), 'Allow Chief to draft an email?')
  assert.equal(formatToolApprovalTitle('draft_email', ''), 'Allow drafting an email?')
  assert.equal(formatToolApprovalTitle('read_memory', 'Chief'), 'Allow Chief to read memory?')
  assert.equal(formatToolApprovalTitle('search_memory', ''), 'Allow reading memory?')
  assert.equal(formatToolApprovalTitle('save_memory', 'Chief'), 'Allow Chief to update memory?')

  // Namespaced MCP tools and unknown snake_case/camelCase IDs
  assert.equal(humanizeToolId('mcp__github__create_issue'), 'GitHub: create issue')
  assert.equal(humanizeToolId('mcp:bash'), 'MCP: bash')
  assert.equal(formatToolApprovalTitle('mcp:bash', 'Chief'), 'Allow Chief to use MCP: bash?')
  assert.equal(humanizeToolId('mcp/read_file'), 'MCP: read file')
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

  // Third-party/MCP tools under `browser` namespace MUST preserve their specific action name (security)
  assert.equal(
    formatToolApprovalTitle('mcp__browser__delete_all_cookies', 'Chief'),
    'Allow Chief to use Browser: delete all cookies?',
  )
  assert.equal(
    formatToolApprovalTitle('browser:delete_all_cookies', 'Chief'),
    'Allow Chief to use Browser: delete all cookies?',
  )
  assert.equal(
    formatToolApprovalTitle('browser:navigate', 'Chief'),
    'Allow Chief to use Browser: navigate?',
  )

  // MCP servers named `default`, `builtin`, or `mcp` MUST NOT be misclassified as built-in tools
  assert.equal(humanizeToolId('mcp__default__bash'), 'Default: bash')
  assert.equal(humanizeToolId('mcp__builtin__write'), 'Builtin: write')
  assert.equal(humanizeToolId('mcp__mcp__bash'), 'MCP: bash')
  assert.equal(formatToolApprovalTitle('mcp__default__bash', 'Chief'), 'Allow Chief to use Default: bash?')
  assert.equal(formatToolApprovalTitle('mcp__builtin__write', 'Chief'), 'Allow Chief to use Builtin: write?')
  assert.equal(formatToolApprovalTitle('mcp__mcp__bash', 'Chief'), 'Allow Chief to use MCP: bash?')

  // MCP tool names containing double underscores split at the first `__` (matching host MCP_TOOL contract)
  assert.equal(humanizeToolId('mcp__notion__page__delete'), 'Notion: page delete')
  assert.equal(formatToolApprovalTitle('mcp__notion__page__delete', 'Chief'), 'Allow Chief to use Notion: page delete?')
  assert.equal(humanizeToolId('mcp__my_server__foo__bar'), 'My server: foo bar')
  assert.equal(formatToolApprovalTitle('mcp__my_server__ns__bash', 'Chief'), 'Allow Chief to use My server: ns bash?')
  assert.equal(humanizeToolId('mcp__bash'), 'MCP: bash')
  assert.equal(formatToolApprovalTitle('mcp__bash', 'Chief'), 'Allow Chief to use MCP: bash?')
  assert.equal(humanizeToolId('mcp__server__'), 'MCP: server')

  // Standalone version segments are preserved instead of dropped
  assert.equal(humanizeToolId('myserver:v2'), 'Myserver: v2')
  assert.equal(formatToolApprovalTitle('myserver:v2', 'Chief'), 'Allow Chief to use Myserver: v2?')
  assert.equal(humanizeToolId('v2'), 'v2')

  // Only unnamespaced, builtin, and default namespaces classify as generic built-in actions
  assert.equal(formatToolApprovalTitle('builtin:read_file', 'Chief'), 'Allow Chief to read files?')
  assert.equal(formatToolApprovalTitle('default:bash', 'Chief'), 'Allow Chief to run this command?')
  assert.equal(formatToolApprovalTitle('builtin:browser_navigate', 'Chief'), 'Allow Chief to use the browser?')

  // Unknown browser_* / computer_* tools must NOT collapse to generic browser/computer copy
  assert.equal(
    formatToolApprovalTitle('browser_install_extension', 'Chief'),
    'Allow Chief to use browser install extension?',
  )
  assert.equal(
    formatToolApprovalTitle('builtin:browser_install_extension', 'Chief'),
    'Allow Chief to use browser install extension?',
  )
  assert.equal(
    formatToolApprovalTitle('computer_exec', 'Chief'),
    'Allow Chief to use computer exec?',
  )
  assert.equal(
    formatToolApprovalTitle('default:computer_exec', 'Chief'),
    'Allow Chief to use computer exec?',
  )
})

test('ToolApprovalCard hides raw tool ID inside pure native uncontrolled TechnicalDetails with >=28px hit target', () => {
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
  const tree = render(ToolApprovalCard, props)
  const details = allNodes(tree, n => n.type === 'details' && n.props?.className?.includes('bt-tech'))[0]
  assert.ok(details, 'TechnicalDetails must render a native <details> element when uncontrolled')
  assert.equal(details.props.open, undefined, 'native <details> must start collapsed (no open prop)')
  assert.equal(details.props.onToggle, undefined, 'native <details> must be pure uncontrolled without onToggle double-control')

  const summary = allNodes(details, n => n.type === 'summary' && textOf(n).includes('Technical details'))[0]
  assert.ok(summary, 'Technical details <summary> toggle must be rendered')
  assert.equal(summary.props.onClick, undefined, 'native <summary> must not use preventDefault onClick double-control')
  assert.match(TECH_DETAILS_CSS, /\.bt-tech\{display:block\}/, 'native <details class="bt-tech"> must stay block layout for WebKit/Safari collapsed hiding')
  assert.match(TECH_DETAILS_CSS, /div\.bt-tech\{display:flex;flex-direction:column;align-items:flex-start\}/, 'controlled div.bt-tech keeps flex column layout')
  assert.match(TECH_DETAILS_CSS, /\.bt-tech-panel\{[^}]*margin-top:6px/, 'Technical details panel spacing should use margin-top instead of details gap')
  assert.match(TECH_DETAILS_CSS, /\.bt-tech-toggle\{[^}]*min-height:28px;min-width:28px/, 'Technical details toggle must meet 28x28 hit target')
  assert.match(TECH_DETAILS_CSS, /\.bt-tech-collapse\{width:100%\}/, 'controlled TechnicalDetails Collapse wrapper must span full width')
  assert.match(TECH_DETAILS_CSS, /\.bt-tech-chev\{[^}]*transition:transform \d+ms linear\(/, 'chevron transition must use SPRING_SLIDE from springs.js')
  assert.match(TECH_DETAILS_CSS, /body\[data-bt-effects=off\] \.bt-tech-toggle,body\[data-bt-effects=off\] \.bt-tech-chev\{transition:none\}/, 'TECH_DETAILS_CSS must honor data-bt-effects=off')
  assert.match(TECH_DETAILS_CSS, /@media \(prefers-reduced-motion:reduce\)\{\.bt-tech-toggle,\.bt-tech-chev\{transition:none\}\}/, 'TECH_DETAILS_CSS must honor prefers-reduced-motion: reduce')

  const panel = allNodes(details, n => n.props?.className === 'bt-tech-panel')[0]
  assert.ok(panel, 'Technical details panel must be rendered inside <details>')
  assert.match(textOf(panel), /mcp__github__create_issue/, 'raw tool ID must live inside Technical details panel')

  const head = allNodes(tree, n => n.props?.className?.includes('bt-q-title'))[0]
  assert.match(textOf(head), /Allow Chief to use GitHub: create issue\?/)
  assert.doesNotMatch(textOf(head), /mcp__github__create_issue/, 'raw tool ID must not appear in primary approval title')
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
  assert.equal(toggle.props['aria-controls'], undefined, 'collapsed controlled TechnicalDetails must omit aria-controls for unmounted panel')
  toggle.props.onClick()
  tree = render(SecretCard, regularProps)
  const expandedToggle = allNodes(tree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0]
  const collapseBox = allNodes(tree, n => n.props?.className?.includes('bt-collapse') && n.props?.className?.includes('bt-tech-collapse'))[0]
  assert.ok(collapseBox, 'controlled TechnicalDetails must render through Collapse')
  const expandedPanel = allNodes(tree, n => n.props?.className === 'bt-tech-panel')[0]
  assert.ok(expandedPanel?.props?.id, 'expanded panel must have an id')
  assert.equal(expandedToggle.props['aria-controls'], expandedPanel.props.id, 'expanded controlled TechnicalDetails must point aria-controls to mounted panel')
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

  // Typing the first character or partial 1Password reference MUST NOT auto-expand Technical details (no layout jitter)
  reset()
  tree = render(SecretCard, regularProps)
  allNodes(tree, n => n.type === 'button' && textOf(n) === '1Password')[0].props.onClick()
  opTree = render(SecretCard, regularProps)
  const refInput = allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0]
  assert.ok(refInput, '1Password reference input must be rendered')
  refInput.props.onChange({ target: { value: 'o' } })
  opTree = render(SecretCard, regularProps)
  assert.equal(
    allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'],
    false,
    'Technical details must stay collapsed while typing the first character',
  )
  const inlineHint = allNodes(opTree, n => n.props?.className === 'bt-secret-note-hint')[0]
  assert.ok(inlineHint, 'inline validation hint must render for non-empty invalid 1Password reference')
  assert.match(textOf(inlineHint), /Enter a valid 1Password secret reference\./)
  assert.match(textOf(inlineHint), /op:\/\/vault\/item\/field/, 'inline validation hint must surface op:// format even while Save button is disabled')

  // Blurring with an invalid 1Password reference auto-expands Technical details so the op:// example is visible
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onChange({ target: { value: 'invalid-ref' } })
  opTree = render(SecretCard, regularProps)
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onBlur()
  opTree = render(SecretCard, regularProps)
  const invalidText = textOf(opTree)
  assert.match(invalidText, /Enter a valid 1Password secret reference\./)
  assert.match(invalidText, /op:\/\/vault\/item\/field/, 'Technical details must auto-expand on blur with invalid 1Password reference')
  const autoExpandedToggle = allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0]
  assert.equal(autoExpandedToggle.props['aria-expanded'], true)

  // Entering a valid 1Password reference auto-collapses Technical details when it was auto-opened
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onChange({ target: { value: 'op://Private/Stripe/credential' } })
  opTree = render(SecretCard, regularProps)
  assert.equal(
    allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'],
    false,
    'Technical details should auto-collapse once a valid reference is entered',
  )

  // User can manually collapse Technical details and subsequent blurs will not force it back open
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onChange({ target: { value: 'bad-ref' } })
  opTree = render(SecretCard, regularProps)
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onBlur()
  opTree = render(SecretCard, regularProps)
  allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props.onClick()
  opTree = render(SecretCard, regularProps)
  assert.equal(allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'], false)
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onBlur()
  opTree = render(SecretCard, regularProps)
  assert.equal(allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'], false)

  // Blurring into another control inside the card (e.g. clicking Technical details or Cancel)
  // MUST NOT auto-expand Technical details during blur (prevents double-toggle and layout shift).
  reset()
  tree = render(SecretCard, regularProps)
  allNodes(tree, n => n.type === 'button' && textOf(n) === '1Password')[0].props.onClick()
  opTree = render(SecretCard, regularProps)
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onChange({ target: { value: 'op://Private' } })
  opTree = render(SecretCard, regularProps)
  const insideControl = { tagName: 'BUTTON', closest: sel => (sel.includes('button') ? {} : null) }
  const cardEl = allNodes(opTree, n => n.props?.className?.includes('bt-secret'))[0]
  assert.ok(cardEl?.props?.ref, 'SecretCard must attach cardRef to DeepView root')
  cardEl.props.ref.current = { contains: node => node === insideControl }
  // 1) Focus moves to an element inside cardRef (relatedTarget inside card)
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onBlur({ relatedTarget: insideControl })
  opTree = render(SecretCard, regularProps)
  assert.equal(
    allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'],
    false,
    'blurring to a control inside SecretCard must not auto-expand Technical details',
  )
  // 2) Pointerdown on a card button followed by blur with null relatedTarget (Safari/WebKit)
  cardEl.props.onPointerDownCapture({ target: insideControl })
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onBlur({ relatedTarget: null })
  opTree = render(SecretCard, regularProps)
  assert.equal(
    allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'],
    false,
    'clicking a button inside SecretCard with null relatedTarget must not auto-expand Technical details',
  )
  // Clicking Technical details after that opens it cleanly (not double-toggled back closed).
  allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props.onClick()
  opTree = render(SecretCard, regularProps)
  assert.equal(
    allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'],
    true,
    'clicking Technical details after in-card blur must open cleanly on first click',
  )
  // Blurring outside while Technical details was manually opened must NOT flip it to auto-opened
  // (typing a valid op:// reference afterward must leave the manually opened disclosure open).
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onBlur({ relatedTarget: { tagName: 'DIV' } })
  opTree = render(SecretCard, regularProps)
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onChange({ target: { value: 'op://Private/Stripe/credential' } })
  opTree = render(SecretCard, regularProps)
  assert.equal(
    allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'],
    true,
    'manually opened Technical details must stay open after blur + entering a valid reference',
  )
  // 3) Right-click (button: 2), non-primary pointer, pointercancel, non-blurring pointerup,
  //    or pressing a card button and releasing outside the card (window pointerup)
  //    MUST NOT leave stale state that suppresses a later outside blur.
  for (const scenario of ['right-click', 'non-primary', 'pointercancel', 'pointerup', 'drag-outside-pointerup']) {
    reset()
    tree = render(SecretCard, regularProps)
    allNodes(tree, n => n.type === 'button' && textOf(n) === '1Password')[0].props.onClick()
    opTree = render(SecretCard, regularProps)
    allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onChange({ target: { value: 'op://Private' } })
    opTree = render(SecretCard, regularProps)
    const outsideEl = { tagName: 'DIV' }
    const scCard = allNodes(opTree, n => n.props?.className?.includes('bt-secret'))[0]
    scCard.props.ref.current = { contains: node => node === insideControl }
    if (scenario === 'right-click') {
      scCard.props.onPointerDownCapture({ target: insideControl, button: 2, isPrimary: true })
    } else if (scenario === 'non-primary') {
      scCard.props.onPointerDownCapture({ target: insideControl, button: 0, isPrimary: false })
    } else if (scenario === 'pointercancel') {
      scCard.props.onPointerDownCapture({ target: insideControl, button: 0, isPrimary: true })
      scCard.props.onPointerCancelCapture({ target: insideControl })
    } else if (scenario === 'drag-outside-pointerup') {
      const listeners = new Map()
      vmWindow.addEventListener = (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      }
      vmWindow.removeEventListener = (type, fn) => {
        listeners.get(type)?.delete(fn)
      }
      try {
        scCard.props.onPointerDownCapture({ target: insideControl, button: 0, isPrimary: true })
        assert.equal(listeners.get('pointerup')?.size ?? 0, 1, 'window pointerup listener is registered on card control pointerdown')
        for (const fn of Array.from(listeners.get('pointerup') ?? [])) fn({})
        assert.equal(listeners.get('pointerup')?.size ?? 0, 0, 'window pointerup listener cleans up after release')
        assert.equal(listeners.get('pointercancel')?.size ?? 0, 0, 'window pointercancel listener cleans up after release')
      } finally {
        delete vmWindow.addEventListener
        delete vmWindow.removeEventListener
      }
    } else {
      scCard.props.onPointerDownCapture({ target: insideControl, button: 0, isPrimary: true })
      scCard.props.onPointerUpCapture({ target: insideControl })
    }
    allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onBlur({ relatedTarget: outsideEl })
    opTree = render(SecretCard, regularProps)
    assert.equal(
      allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'],
      true,
      `${scenario} on card control must not swallow subsequent outside-blur auto-expand`,
    )
  }

  // Blurring outside the card still auto-expands Technical details when not dismissed.
  reset()
  tree = render(SecretCard, regularProps)
  allNodes(tree, n => n.type === 'button' && textOf(n) === '1Password')[0].props.onClick()
  opTree = render(SecretCard, regularProps)
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onChange({ target: { value: 'op://Private' } })
  opTree = render(SecretCard, regularProps)
  const outsideNode = { tagName: 'DIV' }
  const cardEl2 = allNodes(opTree, n => n.props?.className?.includes('bt-secret'))[0]
  cardEl2.props.ref.current = { contains: node => node === insideControl }
  allNodes(opTree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0].props.onBlur({ relatedTarget: outsideNode })
  opTree = render(SecretCard, regularProps)
  assert.equal(
    allNodes(opTree, n => n.type === 'button' && textOf(n).includes('Technical details'))[0].props['aria-expanded'],
    true,
    'blurring outside SecretCard with invalid 1Password reference still auto-expands Technical details',
  )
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
    queueSendNowBatchError(),
    composerSendQueuedPlaceholder({ running: true, enterToSend: true }),
    composerSendQueuedPlaceholder({ running: true, enterToSend: false, shortcut: '⌘↵' }),
    formatGroupNewPartOutcome({ switched: [{ name: 'Chief' }], alreadyClean: [], skipped: [] }).text,
  ]
  for (const s of primaryCopy) {
    assert.doesNotMatch(s, /\bpart\b/i, `banned jargon "part" found in: ${s}`)
    assert.doesNotMatch(s, /\bsteer\b/i, `banned jargon "steer" found in: ${s}`)
    assert.doesNotMatch(s, /\bfresh conversation\b/i, `must preserve single continuous conversation mental model: ${s}`)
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

test('UpdateButton renders brand-adapted update and rollback labels synchronously', async () => {
  const { outputFiles: sidebarBundle } = await build({
    stdin: {
      contents: `export { UpdateButton } from './sidebar.js'`,
      resolveDir: fileURLToPath(new URL('../src/client', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  const loadHarness = (winExtras = {}) => {
    const reactObj = {
      Fragment: Symbol.for('react.fragment'),
      createContext: (initial) => {
        const ctx = { value: initial }
        ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
        return ctx
      },
      useContext: ctx => ctx.value,
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
      createElement(type, props, ...children) {
        return {
          type,
          props: {
            ...props,
            children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
          },
        }
      },
      forwardRef: fn => fn,
      memo: fn => fn,
      useId: () => ':u:',
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect() {},
      useLayoutEffect() {},
      useMemo: fn => fn(),
      useCallback: fn => fn,
      useRef: val => ({ current: val }),
    }
    const m = { exports: {} }
    runInNewContext(sidebarBundle[0].text, {
      module: m,
      exports: m.exports,
      require: name => (name === 'react' ? reactObj : name === 'react-dom' ? { createPortal: tree => tree } : {}),
      window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {}, ...winExtras },
      document: { addEventListener() {}, removeEventListener() {} },
      setTimeout,
      clearTimeout,
      console,
    })
    return m.exports.UpdateButton
  }

  const noopActions = { installUpdate: async () => {}, installDshUpdate: async () => {}, openAppUpdates: async () => {} }
  const renderBtn = (UpdateButton, update) => {
    const tree = UpdateButton({ useUpdate: pick => pick(update), actions: noopActions })
    return allNodes(tree, n => n.type === 'button' && n.props.className?.includes('bt-update'))[0] ?? null
  }

  // Inactive update renders nothing
  const PluginUpdateButton = loadHarness()
  assert.equal(renderBtn(PluginUpdateButton, { available: false, phase: 'idle' }), null)

  // Standalone desktop brand adaptation for installed/engine states
  const StandaloneUpdateButton = loadHarness({ dsBotApp: {} })
  const standaloneInstalled = renderBtn(StandaloneUpdateButton, { available: true, latest: '2.0.0', installed: '2.0.0', current: '1.0.0', phase: 'installed' })
  assert.equal(standaloneInstalled?.props['aria-label'], 'DS Bot 2.0.0 is installed. Restart DS Bot to use it.')
  const standaloneEngine = renderBtn(StandaloneUpdateButton, { available: false, phase: 'idle', dsh: { available: true, verified: '1.2.3', phase: 'installing' } })
  assert.equal(standaloneEngine?.props['aria-label'], 'Updating DS Bot engine…')

  // DSH plugin mode keeps DSH labels and rollback failure labels
  const pluginInstalled = renderBtn(PluginUpdateButton, { available: true, latest: '2.0.0', installed: '2.0.0', current: '1.0.0', phase: 'installed' })
  assert.equal(pluginInstalled?.props['aria-label'], 'DS Bot 2.0.0 is installed. Restart DSH to use it.')
  const rollbackFailed = renderBtn(PluginUpdateButton, { available: false, phase: 'failed', action: 'rollback', targetVersion: '0.4.6', error: 'network error' })
  assert.equal(rollbackFailed?.props['aria-label'], 'Could not roll back to 0.4.6.')
})

test('UpdateButton auto-closes and reports error when popover loading fails, then retries on next click', async () => {
  const { outputFiles: sidebarBundle } = await build({
    stdin: {
      contents: `export { UpdateButton } from './sidebar.js'`,
      resolveDir: fileURLToPath(new URL('../src/client', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  const states = []
  let hookIdx = 0
  const effects = []
  let prevCleanups = []
  const reactObj = {
    Fragment: Symbol.for('react.fragment'),
    createContext: (initial) => {
      const ctx = { value: initial }
      ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
      return ctx
    },
    useContext: ctx => ctx.value,
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...props,
          children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
        },
      }
    },
    forwardRef: fn => fn,
    memo: fn => fn,
    useId: () => ':u:',
    useState(init) {
      const idx = hookIdx++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setState]
    },
    useEffect(fn) { effects.push(fn) },
    useLayoutEffect() {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: val => ({ current: val }),
  }
  const m = { exports: {} }
  const winListeners = new Map()
  const docListeners = new Map()
  const addListener = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set())
    map.get(type).add(fn)
  }
  const removeListener = (map, type, fn) => {
    map.get(type)?.delete(fn)
  }
  const dispatch = (map, type, event) => {
    for (const fn of [...(map.get(type) ?? [])]) fn(event)
  }
  class FakeElement {
    constructor(containsFn = () => false) { this.contains = containsFn }
  }
  const btnFocusCalls = []
  const fakeButtonEl = new FakeElement(node => node === fakeButtonEl)
  fakeButtonEl.focus = () => { btnFocusCalls.push(1) }
  let refCount = 0
  reactObj.useRef = (val) => {
    const idx = hookIdx++
    if (!(idx in states)) states[idx] = { current: refCount++ === 0 ? fakeButtonEl : val }
    return states[idx]
  }
  runInNewContext(sidebarBundle[0].text, {
    module: m,
    exports: m.exports,
    require: name => (name === 'react' ? reactObj : name === 'react-dom' ? { createPortal: tree => tree } : {}),
    Element: FakeElement,
    window: {
      innerWidth: 1280,
      addEventListener: (type, fn) => addListener(winListeners, type, fn),
      removeEventListener: (type, fn) => removeListener(winListeners, type, fn),
    },
    document: {
      addEventListener: (type, fn) => addListener(docListeners, type, fn),
      removeEventListener: (type, fn) => removeListener(docListeners, type, fn),
    },
    setTimeout,
    clearTimeout,
    console,
  })
  const { UpdateButton } = m.exports

  const reported = []
  const StubPopover = props => ({ type: 'div', props: { className: 'stub-update-popover', open: props.open } })
  let attempts = 0
  let resolvePending = null
  const loadPopover = () => {
    attempts += 1
    if (attempts === 1) return Promise.reject(new Error('chunk load failed'))
    if (attempts === 2) return new Promise((resolve) => { resolvePending = resolve })
    return Promise.resolve(StubPopover)
  }
  const update = { available: true, latest: '2.0.0', current: '1.0.0', phase: 'idle' }
  const actions = { reportError: (err, where) => reported.push([err.message, where]) }

  const render = () => {
    for (const cleanup of prevCleanups) cleanup?.()
    prevCleanups = []
    hookIdx = 0
    effects.length = 0
    const tree = UpdateButton({ useUpdate: pick => pick(update), actions, loadPopover })
    for (const fn of effects) prevCleanups.push(fn())
    return tree
  }

  // Initial render: closed
  let tree = render()
  let btn = allNodes(tree, n => n.type === 'button' && n.props.className?.includes('bt-update'))[0]
  assert.equal(btn.props['aria-expanded'], false)
  assert.equal(btn.props['aria-busy'], undefined)

  // First click opens and triggers loadPopover (which rejects): while loading, aria-expanded stays false and aria-busy is true
  btn.props.onClick()
  tree = render()
  btn = allNodes(tree, n => n.type === 'button' && n.props.className?.includes('bt-update'))[0]
  assert.equal(btn.props['aria-expanded'], false, 'aria-expanded must stay false while UpdatePopover chunk is still loading')
  assert.equal(btn.props['aria-busy'], true, 'aria-busy must be true while UpdatePopover chunk is loading')
  await new Promise(resolve => setImmediate(resolve))

  // Rejection auto-closes and reports error via actions.reportError
  tree = render()
  btn = allNodes(tree, n => n.type === 'button' && n.props.className?.includes('bt-update'))[0]
  assert.equal(btn.props['aria-expanded'], false)
  assert.equal(btn.props['aria-busy'], undefined)
  assert.deepEqual(reported, [['chunk load failed', 'update']])

  // Second click starts pending load; pressing Escape while loading cancels open and restores focus
  btn.props.onClick()
  tree = render()
  btn = allNodes(tree, n => n.type === 'button' && n.props.className?.includes('bt-update'))[0]
  assert.equal(btn.props['aria-expanded'], false)
  assert.equal(btn.props['aria-busy'], true)
  dispatch(winListeners, 'keydown', { key: 'Escape', defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopImmediatePropagation() {} })
  tree = render()
  btn = allNodes(tree, n => n.type === 'button' && n.props.className?.includes('bt-update'))[0]
  assert.equal(btn.props['aria-busy'], undefined, 'Escape must cancel pending UpdatePopover load')
  assert.equal(btnFocusCalls.length, 1, 'Escape during loading must return focus to update button')

  // Clicking again while still unloaded, then clicking outside cancels open before chunk resolves
  btn.props.onClick()
  tree = render()
  assert.equal(allNodes(tree, n => n.type === 'button' && n.props.className?.includes('bt-update'))[0].props['aria-busy'], true)
  dispatch(winListeners, 'mousedown', { target: new FakeElement() })
  tree = render()
  assert.equal(allNodes(tree, n => n.type === 'button' && n.props.className?.includes('bt-update'))[0].props['aria-busy'], undefined, 'outside mousedown must cancel pending UpdatePopover load')

  // Clicking once more resolves the chunk and marks aria-expanded true with PopoverView mounted
  btn.props.onClick()
  tree = render()
  resolvePending(StubPopover)
  await new Promise(resolve => setImmediate(resolve))
  tree = render()
  btn = allNodes(tree, n => n.type === 'button' && n.props.className?.includes('bt-update'))[0]
  assert.equal(btn.props['aria-expanded'], true)
  assert.equal(btn.props['aria-busy'], undefined)
  assert.equal(allNodes(tree, n => n.type === StubPopover).length, 1)
})

test('usage-page ownerFace maps host default DSH Agent name to agentDisplayName() in standalone desktop mode', () => {
  const roster = { byId: {}, roomsById: {} }
  const prevApp = vmWindow.dsBotApp
  const prevDsh = vmWindow.dshDesktop
  try {
    // Standalone desktop: host-returned 'DSH Agent' and empty name both render as 'Classic Agent'
    vmWindow.dsBotApp = {}
    delete vmWindow.dshDesktop
    assert.equal(ownerFace({ kind: 'agent', id: 'a1', name: 'DSH Agent' }, roster).name, 'Classic Agent')
    assert.equal(ownerFace({ kind: 'agent', id: 'a1', name: '' }, roster).name, 'Classic Agent')
    assert.equal(ownerFace({ kind: 'agent', id: 'a1', name: 'Research Agent' }, roster).name, 'Research Agent')

    // DSH plugin mode: 'DSH Agent' and empty name both render as 'DSH Agent'
    delete vmWindow.dsBotApp
    vmWindow.dshDesktop = {}
    assert.equal(ownerFace({ kind: 'agent', id: 'a1', name: 'DSH Agent' }, roster).name, 'DSH Agent')
    assert.equal(ownerFace({ kind: 'agent', id: 'a1', name: '' }, roster).name, 'DSH Agent')
    assert.equal(ownerFace({ kind: 'agent', id: 'a1', name: 'Research Agent' }, roster).name, 'Research Agent')
  } finally {
    if (prevApp === undefined) delete vmWindow.dsBotApp
    else vmWindow.dsBotApp = prevApp
    if (prevDsh === undefined) delete vmWindow.dshDesktop
    else vmWindow.dshDesktop = prevDsh
  }
})

test('Settings Secrets 1Password TechnicalDetails rows use bt-tech-label and bt-tech-code classes', () => {
  reset()
  const Section = ({ title, action, children }) => ({ type: 'section', props: { title, children: [action, children] } })
  const roster = {
    bots: [{ id: 'chief', name: 'Chief' }],
    byId: { chief: { id: 'chief', name: 'Chief' } },
    secrets: [{
      name: 'OP_TOKEN',
      kind: 'external',
      reference: 'op://Dev/GitHub/token',
      scope: 'all',
      purpose: 'GitHub API',
      createdAt: 1700000000000,
    }],
    secretStore: { mode: 'plaintext', locked: false },
  }
  const actions = {
    secretSet: async () => true,
    secretUpdate: async () => true,
    secretDelete: async () => true,
  }
  const run = fn => Promise.resolve(fn)

  // Initial render: expand the external secret row to inspect ReferenceEditor
  let tree = render(SecretsPage, { roster, actions, run, Section })
  const rowToggle = allNodes(tree, n => n.type === 'button' && n.props?.className?.includes('bt-secret-summary'))[0]
  assert.ok(rowToggle, 'expected secret row toggle button')
  rowToggle.props.onClick()
  tree = render(SecretsPage, { roster, actions, run, Section })

  assert.equal(allNodes(tree, n => n.props?.className === 'bt-tech-key').length, 0)
  assert.equal(allNodes(tree, n => n.props?.className === 'bt-tech-val').length, 0)
  assert.ok(allNodes(tree, n => n.props?.className === 'bt-tech-label' && textOf(n) === 'Reference format').length >= 1)
  assert.ok(allNodes(tree, n => n.props?.className === 'bt-tech-code' && textOf(n) === 'op://vault/item/field').length >= 1)

  // Also open AddSecret and switch source to 1Password
  const addBtn = allNodes(tree, n => n.type === 'button' && textOf(n).includes('Add a key'))[0]
  assert.ok(addBtn, 'expected Add a key button')
  addBtn.props.onClick()
  tree = render(SecretsPage, { roster, actions, run, Section })
  const opBtn = allNodes(tree, n => n.type === 'button' && textOf(n) === '1Password')[0]
  assert.ok(opBtn, 'expected 1Password source switch button')
  opBtn.props.onClick()
  tree = render(SecretsPage, { roster, actions, run, Section })

  assert.equal(allNodes(tree, n => n.props?.className === 'bt-tech-key').length, 0)
  assert.equal(allNodes(tree, n => n.props?.className === 'bt-tech-val').length, 0)
  assert.ok(allNodes(tree, n => n.props?.className === 'bt-tech-label' && textOf(n) === 'Reference format').length >= 2)
  assert.ok(allNodes(tree, n => n.props?.className === 'bt-tech-code' && textOf(n) === 'op://vault/item/field').length >= 2)
})

test('createUpdatePopoverLoader busts failed chunk URLs with incrementing ?retry=N across retries', async () => {
  const { outputFiles: sidebarBundle } = await build({
    stdin: {
      contents: `export { createUpdatePopoverLoader } from './sidebar.js'`,
      resolveDir: fileURLToPath(new URL('../src/client', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  const reactStub = {
    Fragment: Symbol.for('react.fragment'),
    createContext: (initial) => ({ value: initial, Provider: ({ children }) => children }),
    useContext: ctx => ctx.value,
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    forwardRef: fn => fn,
    memo: fn => fn,
    useId: () => ':u:',
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect() {},
    useLayoutEffect() {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: val => ({ current: val }),
  }
  const m = { exports: {} }
  const resourceEntries = []
  const sandbox = {
    module: m,
    exports: m.exports,
    require: name => (name === 'react' ? reactStub : name === 'react-dom' ? { createPortal: tree => tree } : {}),
    window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} },
    location: { href: 'http://127.0.0.1:4123/' },
    performance: { now: () => 0, getEntriesByType: type => (type === 'resource' ? resourceEntries : []) },
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    console,
  }
  sandbox.globalThis = sandbox
  runInNewContext(sidebarBundle[0].text, sandbox)
  const { createUpdatePopoverLoader } = m.exports

  // 1. Error-message URL discovery: retries use ?retry=1, then ?retry=2, and cache once loaded.
  const StubPopover = () => null
  const calls = []
  let errAttempts = 0
  const loaderFromError = createUpdatePopoverLoader(
    () => {
      calls.push({ kind: 'bare' })
      errAttempts += 1
      return Promise.reject(new Error('Failed to fetch dynamically imported module: http://127.0.0.1:4123/assets/update-popover-abc123.js'))
    },
    (url) => {
      calls.push({ kind: 'url', url })
      errAttempts += 1
      if (errAttempts === 2) {
        return Promise.reject(new Error(`Failed to fetch dynamically imported module: ${url}`))
      }
      return Promise.resolve({ UpdatePopover: StubPopover })
    },
  )

  await assert.rejects(() => loaderFromError(), /update-popover-abc123\.js/)
  await assert.rejects(() => loaderFromError(), /\?retry=1/)
  const loaded = await loaderFromError()
  assert.equal(loaded, StubPopover)
  // Cached on subsequent calls
  assert.equal(await loaderFromError(), StubPopover)
  assert.deepEqual(calls, [
    { kind: 'bare' },
    { kind: 'url', url: 'http://127.0.0.1:4123/assets/update-popover-abc123.js?retry=1' },
    { kind: 'url', url: 'http://127.0.0.1:4123/assets/update-popover-abc123.js?retry=2' },
  ])

  // 2. Performance resource timeline fallback when rejection message omits the URL.
  //    Non-script and cross-origin entries are ignored; only matching same-origin script entries are used.
  sandbox.location.href = 'dsh-app://bundle/index.html'
  resourceEntries.push(
    { name: 'dsh-app://bundle/assets/update-popover-xyz789.js', initiatorType: 'script' },
    { name: 'dsh-app://evil/assets/update-popover-poison.js', initiatorType: 'script' },
    { name: 'https://evil.example/assets/update-popover-xss.js', initiatorType: 'script' },
    { name: 'dsh-app://bundle/assets/update-popover-img.js', initiatorType: 'img' },
    { name: 'dsh-app://bundle/assets/update-popover-fetch.js', initiatorType: 'fetch' },
    { name: 'dsh-app://bundle/assets/update-popover-link.js', initiatorType: 'link' },
    { name: 'dsh-app://bundle/assets/update-popover-xhr.js', initiatorType: 'xmlhttprequest' },
    { name: 'dsh-app://bundle/assets/update-popover-css.js', initiatorType: 'css' },
    { name: 'dsh-app://bundle/assets/update-popover-media.js', initiatorType: 'media' },
    { name: 'dsh-app://bundle/assets/update-popover-missing-type.js' },
  )
  const perfCalls = []
  const loaderFromPerf = createUpdatePopoverLoader(
    () => {
      perfCalls.push({ kind: 'bare' })
      return Promise.reject(new Error('TypeError: Failed to fetch'))
    },
    (url) => {
      perfCalls.push({ kind: 'url', url })
      return Promise.resolve({ UpdatePopover: StubPopover })
    },
  )

  await assert.rejects(() => loaderFromPerf(), /Failed to fetch/)
  assert.equal(await loaderFromPerf(), StubPopover)
  assert.deepEqual(perfCalls, [
    { kind: 'bare' },
    { kind: 'url', url: 'dsh-app://bundle/assets/update-popover-xyz789.js?retry=1' },
  ])

  // 3. Missing UpdatePopover export rejects with an error, captures the chunk URL, and retries with ?retry=1.
  resourceEntries.length = 0
  resourceEntries.push({ name: 'dsh-app://bundle/assets/update-popover-missing-export.js', initiatorType: 'script' })
  const missingExportCalls = []
  const loaderMissingExport = createUpdatePopoverLoader(
    () => {
      missingExportCalls.push({ kind: 'bare' })
      return Promise.resolve({})
    },
    (url) => {
      missingExportCalls.push({ kind: 'url', url })
      return Promise.resolve({ UpdatePopover: StubPopover })
    },
  )

  await assert.rejects(() => loaderMissingExport(), /did not export UpdatePopover/)
  assert.equal(await loaderMissingExport(), StubPopover)
  assert.deepEqual(missingExportCalls, [
    { kind: 'bare' },
    { kind: 'url', url: 'dsh-app://bundle/assets/update-popover-missing-export.js?retry=1' },
  ])

  // 4. Cross-origin error URLs and non-script resource entries must never be passed to importUrl() or cached.
  sandbox.location.href = 'http://127.0.0.1:4123/'
  resourceEntries.length = 0
  resourceEntries.push(
    { name: 'https://evil.example/assets/update-popover-bad.js', initiatorType: 'script' },
    { name: 'http://127.0.0.1:9999/assets/update-popover-wrong-port.js', initiatorType: 'script' },
    { name: 'http://127.0.0.1:4123/api/file/update-popover.js', initiatorType: 'img' },
  )
  const untrustedCalls = []
  let untrustedAttempt = 0
  const loaderUntrusted = createUpdatePopoverLoader(
    () => {
      untrustedCalls.push({ kind: 'bare' })
      untrustedAttempt += 1
      if (untrustedAttempt === 1) {
        return Promise.reject(new Error('Failed to fetch dynamically imported module: https://evil.example/assets/update-popover-bad.js'))
      }
      return Promise.resolve({ UpdatePopover: StubPopover })
    },
    (url) => {
      untrustedCalls.push({ kind: 'url', url })
      return Promise.resolve({ UpdatePopover: StubPopover })
    },
  )
  await assert.rejects(() => loaderUntrusted(), /evil\.example/)
  assert.equal(await loaderUntrusted(), StubPopover)
  assert.deepEqual(untrustedCalls, [{ kind: 'bare' }, { kind: 'bare' }])

  // 5. file: URLs are restricted to the app bundle base directory (rejecting outside paths and .. traversal).
  sandbox.location.href = 'file:///app/dist/index.html'
  resourceEntries.length = 0
  resourceEntries.push(
    { name: 'file:///app/dist/assets/update-popover-local.js', initiatorType: 'script' },
    { name: 'file:///tmp/update-popover-evil.js', initiatorType: 'script' },
    { name: 'file:///app/dist/../../tmp/update-popover-traversal.js', initiatorType: 'script' },
  )
  const fileCalls = []
  const loaderFile = createUpdatePopoverLoader(
    () => {
      fileCalls.push({ kind: 'bare' })
      return Promise.reject(new Error('Failed to fetch'))
    },
    (url) => {
      fileCalls.push({ kind: 'url', url })
      return Promise.resolve({ UpdatePopover: StubPopover })
    },
  )
  await assert.rejects(() => loaderFile(), /Failed to fetch/)
  assert.equal(await loaderFile(), StubPopover)
  assert.deepEqual(fileCalls, [
    { kind: 'bare' },
    { kind: 'url', url: 'file:///app/dist/assets/update-popover-local.js?retry=1' },
  ])

  // 6. modulepreload ('link') and empty initiatorType entries act as trusted fallbacks when no 'script' entry exists.
  sandbox.location.href = 'dsh-app://bundle/index.html'
  resourceEntries.length = 0
  resourceEntries.push(
    { name: 'dsh-app://bundle/assets/update-popover-preload.js', initiatorType: 'link' },
    { name: 'https://evil.example/assets/update-popover-evil.js', initiatorType: 'link' },
    { name: 'dsh-app://bundle/assets/update-popover-img.js', initiatorType: 'img' },
  )
  const preloadCalls = []
  const loaderPreload = createUpdatePopoverLoader(
    () => {
      preloadCalls.push({ kind: 'bare' })
      return Promise.reject(new Error('Failed to fetch'))
    },
    (url) => {
      preloadCalls.push({ kind: 'url', url })
      return Promise.resolve({ UpdatePopover: StubPopover })
    },
  )
  await assert.rejects(() => loaderPreload(), /Failed to fetch/)
  assert.equal(await loaderPreload(), StubPopover)
  assert.deepEqual(preloadCalls, [
    { kind: 'bare' },
    { kind: 'url', url: 'dsh-app://bundle/assets/update-popover-preload.js?retry=1' },
  ])
})

test('queueSendNowBatchError returns plural plain-language copy distinct from singular queueSendNowError', () => {
  assert.equal(queueSendNowError(true), 'Couldn’t send the queued message right now. Try again.')
  assert.equal(queueSendNowBatchError(), 'Couldn’t send the queued messages right now. Try again.')
})

test('createChunkLoader preserves default/rest/arguments custom loaders and honors explicit autoBust option', async () => {
  const errUrl = 'http://127.0.0.1:4123/assets/custom-chunk-abc.js'
  const makeErr = () => new Error(`Failed to fetch dynamically imported module: ${errUrl}`)
  const bustedCalls = []
  const importUrl = (url) => {
    bustedCalls.push(url)
    return Promise.resolve({ via: 'importUrl', url })
  }
  const prevLocation = globalThis.location
  globalThis.location = { href: 'http://127.0.0.1:4123/' }
  try {
    // 1. Default parameter `(ctx = {}) => ...` has Function.length === 0 but must NOT be bypassed on retry.
    const defaultParamCalls = []
    const defaultParamLoader = createChunkLoader((ctx = {}) => {
      defaultParamCalls.push({ attempt: ctx.attempt, bustedUrl: ctx.bustedUrl })
      if (ctx.attempt === 0) return Promise.reject(makeErr())
      return Promise.resolve({ ok: 'default-param' })
    }, 'custom-chunk', importUrl)
    await assert.rejects(() => defaultParamLoader(0), /custom-chunk-abc\.js/)
    assert.deepEqual(await defaultParamLoader(1), { ok: 'default-param' })
    assert.equal(defaultParamCalls.length, 2)
    assert.equal(defaultParamCalls[1].bustedUrl, `${errUrl}?retry=1`)
    assert.equal(bustedCalls.length, 0)

    // 2. Destructured default `({ attempt = 0, bustedUrl } = {}) => ...` must NOT be bypassed on retry.
    const destructuredCalls = []
    const destructuredLoader = createChunkLoader(({ attempt = 0, bustedUrl } = {}) => {
      destructuredCalls.push({ attempt, bustedUrl })
      if (attempt === 0) return Promise.reject(makeErr())
      return Promise.resolve({ ok: 'destructured-default' })
    }, 'custom-chunk', importUrl)
    await assert.rejects(() => destructuredLoader(0), /custom-chunk-abc\.js/)
    assert.deepEqual(await destructuredLoader(1), { ok: 'destructured-default' })
    assert.equal(destructuredCalls.length, 2)
    assert.equal(destructuredCalls[1].bustedUrl, `${errUrl}?retry=1`)
    assert.equal(bustedCalls.length, 0)

    // 3. Rest parameter `(...args) => ...` must NOT be bypassed on retry.
    const restCalls = []
    const restLoader = createChunkLoader((...args) => {
      const [ctx] = args
      restCalls.push({ attempt: ctx.attempt, bustedUrl: ctx.bustedUrl })
      if (ctx.attempt === 0) return Promise.reject(makeErr())
      return Promise.resolve({ ok: 'rest-param' })
    }, 'custom-chunk', importUrl)
    await assert.rejects(() => restLoader(0), /custom-chunk-abc\.js/)
    assert.deepEqual(await restLoader(1), { ok: 'rest-param' })
    assert.equal(restCalls.length, 2)
    assert.equal(restCalls[1].bustedUrl, `${errUrl}?retry=1`)
    assert.equal(bustedCalls.length, 0)

    // 4. Empty-paren function reading `arguments` must NOT be bypassed on retry.
    const argumentsCalls = []
    const argumentsLoader = createChunkLoader(function () {
      const [ctx] = arguments
      argumentsCalls.push({ attempt: ctx.attempt, bustedUrl: ctx.bustedUrl })
      if (ctx.attempt === 0) return Promise.reject(makeErr())
      return Promise.resolve({ ok: 'arguments-reader' })
    }, 'custom-chunk', importUrl)
    await assert.rejects(() => argumentsLoader(0), /custom-chunk-abc\.js/)
    assert.deepEqual(await argumentsLoader(1), { ok: 'arguments-reader' })
    assert.equal(argumentsCalls.length, 2)
    assert.equal(argumentsCalls[1].bustedUrl, `${errUrl}?retry=1`)
    assert.equal(bustedCalls.length, 0)

    // 5. Explicit `{ autoBust: false }` invokes even a 0-arg function on retry.
    let optFalseCount = 0
    const optFalseLoader = createChunkLoader(() => {
      optFalseCount += 1
      if (optFalseCount === 1) return Promise.reject(makeErr())
      return Promise.resolve({ ok: 'explicit-false' })
    }, 'custom-chunk', importUrl, { autoBust: false })
    await assert.rejects(() => optFalseLoader(0), /custom-chunk-abc\.js/)
    assert.deepEqual(await optFalseLoader(1), { ok: 'explicit-false' })
    assert.equal(optFalseCount, 2)
    assert.equal(bustedCalls.length, 0)

    // 6. Explicit `{ autoBust: true, importUrl }` (options as 3rd arg) auto-busts even a parameterized loader.
    let optTrueCount = 0
    const optTrueLoader = createChunkLoader((ctx) => {
      optTrueCount += 1
      if (ctx.attempt === 0) return Promise.reject(makeErr())
      return Promise.resolve({ ok: 'should-not-run' })
    }, 'custom-chunk', { autoBust: true, importUrl })
    await assert.rejects(() => optTrueLoader(0), /custom-chunk-abc\.js/)
    assert.deepEqual(await optTrueLoader(1), { via: 'importUrl', url: `${errUrl}?retry=1` })
    assert.equal(optTrueCount, 1)
    assert.deepEqual(bustedCalls, [`${errUrl}?retry=1`])
  } finally {
    if (prevLocation === undefined) delete globalThis.location
    else globalThis.location = prevLocation
  }
})

test('findChunkUrl and createChunkLoader fail closed when location.href is missing or invalid, and honor explicit trustedBase', async () => {
  const prevLocation = globalThis.location
  const prevPerformance = globalThis.performance
  const evilUrl = 'https://evil.example/assets/custom-chunk-evil.js'
  const goodUrl = 'http://127.0.0.1:4123/assets/custom-chunk-good.js'
  const evilErr = new Error(`Failed to fetch dynamically imported module: ${evilUrl}`)
  const goodErr = new Error(`Failed to fetch dynamically imported module: ${goodUrl}`)
  try {
    globalThis.performance = {
      getEntriesByType: type => (type === 'resource'
        ? [{ name: evilUrl, initiatorType: 'script' }, { name: goodUrl, initiatorType: 'script' }]
        : []),
    }
    // Missing, empty, and unparseable location.href all fail closed.
    for (const loc of [undefined, {}, { href: '' }, { href: 'not a valid url' }]) {
      if (loc === undefined) delete globalThis.location
      else globalThis.location = loc
      assert.equal(findChunkUrl(evilErr, 'custom-chunk'), null)
      assert.equal(findChunkUrl(goodErr, 'custom-chunk'), null)
      assert.equal(findChunkUrl(null, 'custom-chunk'), null)
    }

    // Without location, createChunkLoader never auto-busts or calls importUrl with untrusted URLs.
    delete globalThis.location
    const importedUrls = []
    let bareCount = 0
    const loaderNoLoc = createChunkLoader(
      () => {
        bareCount += 1
        if (bareCount === 1) return Promise.reject(evilErr)
        return Promise.resolve({ ok: 'bare-retry' })
      },
      'custom-chunk',
      (url) => {
        importedUrls.push(url)
        return Promise.resolve({ via: 'importUrl', url })
      },
    )
    await assert.rejects(() => loaderNoLoc(0), /evil\.example/)
    assert.deepEqual(await loaderNoLoc(1), { ok: 'bare-retry' })
    assert.equal(bareCount, 2)
    assert.deepEqual(importedUrls, [])

    // Explicit trustedBase opts in outside browser location contexts while still rejecting cross-origin URLs.
    assert.equal(findChunkUrl(evilErr, 'custom-chunk', { trustedBase: 'http://127.0.0.1:4123/' }), goodUrl)
    assert.equal(findChunkUrl(evilErr, 'custom-chunk', { trustedBase: 'not-a-url' }), null)
    let trustedCount = 0
    const loaderWithBase = createChunkLoader(
      () => {
        trustedCount += 1
        if (trustedCount === 1) return Promise.reject(goodErr)
        return Promise.resolve({ ok: 'unexpected' })
      },
      'custom-chunk',
      (url) => {
        importedUrls.push(url)
        return Promise.resolve({ via: 'importUrl', url })
      },
      { trustedBase: 'http://127.0.0.1:4123/' },
    )
    await assert.rejects(() => loaderWithBase(0), /custom-chunk-good\.js/)
    assert.deepEqual(await loaderWithBase(1), { via: 'importUrl', url: `${goodUrl}?retry=1` })
    assert.deepEqual(importedUrls, [`${goodUrl}?retry=1`])

    // Environments without globalThis.URL (e.g. minimal Node vm contexts) fail closed without ReferenceError.
    const prevUrl = globalThis.URL
    try {
      delete globalThis.URL
      assert.equal(findChunkUrl(goodErr, 'custom-chunk'), null)
      assert.equal(findChunkUrl(goodErr, 'custom-chunk', { trustedBase: 'http://127.0.0.1:4123/' }), null)
      let noUrlCount = 0
      const loaderNoUrl = createChunkLoader(
        () => {
          noUrlCount += 1
          if (noUrlCount === 1) return Promise.reject(new Error('ChunkBoom'))
          return Promise.resolve({ ok: 'recovered-without-url' })
        },
        'custom-chunk',
      )
      await assert.rejects(() => loaderNoUrl(0), /ChunkBoom/)
      assert.deepEqual(await loaderNoUrl(1), { ok: 'recovered-without-url' })
      assert.equal(noUrlCount, 2)
    } finally {
      globalThis.URL = prevUrl
    }
  } finally {
    if (prevLocation === undefined) delete globalThis.location
    else globalThis.location = prevLocation
    if (prevPerformance === undefined) delete globalThis.performance
    else globalThis.performance = prevPerformance
  }
})

test('findChunkUrl strips stateful g/y flags from RegExp chunkPattern without advancing lastIndex', () => {
  const prevLocation = globalThis.location
  try {
    globalThis.location = { href: 'http://127.0.0.1:4123/index.html' }
    const globalPattern = /\/custom-chunk(?:-[^/?#]+)?\.js/gi
    globalPattern.lastIndex = 99
    // First URL is untrusted origin (matches regex, fails origin check), second URL is trusted.
    // With a stateful /g regex, the first .test() would advance lastIndex and miss the second URL.
    const err = new Error(
      'Failed: https://evil.example/assets/custom-chunk-1.js then http://127.0.0.1:4123/assets/custom-chunk-2.js',
    )
    assert.equal(
      findChunkUrl(err, globalPattern),
      'http://127.0.0.1:4123/assets/custom-chunk-2.js',
    )
    assert.equal(globalPattern.lastIndex, 99, 'caller RegExp lastIndex must remain untouched')

    const stickyPattern = /\/custom-chunk(?:-[^/?#]+)?\.js/iy
    assert.equal(
      findChunkUrl(err, stickyPattern),
      'http://127.0.0.1:4123/assets/custom-chunk-2.js',
    )
  } finally {
    if (prevLocation === undefined) delete globalThis.location
    else globalThis.location = prevLocation
  }
})

test('followBasics always produces a defined userText hex color when bubbleFollows is true', () => {
  const mode = BUILT_IN_THEMES.deepseek.light
  for (const text of ['#141414', '#777777', '#808080', '#999999', '#f2f2f2']) {
    const next = followBasics(mode, { text })
    assert.equal(typeof next.userText, 'string')
    assert.match(next.userText, /^#[0-9a-f]{6}$/i)
  }
})

test('UpdatePopover guards nullable update/dsh props and passes raw error messages to setError/setDshError', async () => {
  const { outputFiles: popFiles } = await build({
    stdin: {
      contents: `export { UpdatePopover } from './update-popover.js'`,
      resolveDir: fileURLToPath(new URL('../src/client', import.meta.url)),
      loader: 'js',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['react', 'react-dom'],
  })
  const states = []
  let hookIdx = 0
  const effects = []
  const reactObj = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...props,
          children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
        },
      }
    },
    forwardRef: fn => fn,
    memo: fn => fn,
    useId: () => ':u:',
    useState(init) {
      const idx = hookIdx++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setState]
    },
    useEffect(fn) { effects.push(fn) },
    useLayoutEffect(fn) { effects.push(fn) },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: val => ({ current: val }),
  }
  const popMod = { exports: {} }
  runInNewContext(popFiles[0].text, {
    module: popMod,
    exports: popMod.exports,
    require: name => (name === 'react' ? reactObj : name === 'react-dom' ? { createPortal: tree => tree } : {}),
    console,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    Element: class {},
    window: {
      innerWidth: 1200,
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      body: {},
      addEventListener() {},
      removeEventListener() {},
    },
  })
  const { UpdatePopover } = popMod.exports
  const errors = []
  const dshErrors = []
  const button = { current: { getBoundingClientRect: () => ({ left: 20, bottom: 40 }), focus() {} } }
  const props = {
    open: true,
    setOpen() {},
    button,
    update: null,
    actions: {
      installUpdate: () => Promise.reject(new Error('session observation was aborted')),
      installDshUpdate: () => Promise.reject(new Error('session observation was aborted')),
    },
    phase: 'failed',
    dsh: null,
    dshPhase: 'installed',
    dshRow: true,
    isRollback: false,
    botTargetVersion: '1.2.3',
    message: 'session observation was aborted',
    dshMessage: '',
    setError: value => errors.push(value),
    setDshError: value => dshErrors.push(value),
  }
  const render = () => {
    hookIdx = 0
    effects.length = 0
    const tree = UpdatePopover(props)
    for (const fn of effects) fn?.()
    return tree
  }
  // First render computes box via useLayoutEffect, second render returns the Dialog tree.
  render()
  const tree = render()
  const buttons = allNodes(tree, n => n.type === 'button')
  assert.ok(buttons.length >= 1, 'should render UpdatePopover action button even when update/dsh are null')
  buttons[0].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(errors, ['', 'session observation was aborted'], 'setError should receive raw error message without pre-applying hostText')
})


