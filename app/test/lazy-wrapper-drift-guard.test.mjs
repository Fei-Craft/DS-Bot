// Regression guard preventing helper duplication and behavioral drift across the
// six refactored desktop lazy wrappers under `app/ui/src/lazy-client/`.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import * as acorn from 'acorn'
import { build } from 'esbuild'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const repoDir = fileURLToPath(new URL('../..', import.meta.url))

function parseSource(code) {
  return acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' })
}

function resolveImportPath(fromRepoRelPath, specifier) {
  if (!specifier || !specifier.startsWith('.')) return specifier
  const fromDir = dirname(fromRepoRelPath).replaceAll('\\', '/')
  return posix.normalize(posix.join(fromDir, specifier))
}

function collectPatternNames(pattern, out) {
  if (!pattern) return
  if (pattern.type === 'Identifier') {
    out.add(pattern.name)
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'RestElement') collectPatternNames(prop.argument, out)
      else collectPatternNames(prop.value, out)
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const elem of pattern.elements) collectPatternNames(elem, out)
  } else if (pattern.type === 'RestElement') {
    collectPatternNames(pattern.argument, out)
  } else if (pattern.type === 'AssignmentPattern') {
    collectPatternNames(pattern.left, out)
  }
}

function collectDeclarationNames(decl, out) {
  if (!decl) return
  if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
    out.add(decl.id.name)
  } else if (decl.type === 'VariableDeclaration') {
    for (const item of decl.declarations) {
      collectPatternNames(item.id, out)
    }
  }
}

function analyzeSource(code, repoRelPath) {
  const ast = parseSource(code)
  const localDecls = new Set()
  const imports = new Map() // resolvedSource -> Set<importedName>
  const localImportBindings = new Map() // localName -> { source, imported }
  const reexports = new Map() // exportedName -> resolvedSource
  const exportAll = new Set() // resolvedSource from `export * from '...'`

  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      const target = resolveImportPath(repoRelPath, node.source.value)
      if (!imports.has(target)) imports.set(target, new Set())
      for (const spec of node.specifiers) {
        if (spec.type === 'ImportSpecifier') {
          imports.get(target).add(spec.imported.name)
          localImportBindings.set(spec.local.name, { source: target, imported: spec.imported.name })
        } else if (spec.type === 'ImportDefaultSpecifier') {
          imports.get(target).add('default')
          localImportBindings.set(spec.local.name, { source: target, imported: 'default' })
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          imports.get(target).add('*')
          localImportBindings.set(spec.local.name, { source: target, imported: '*' })
        }
      }
    } else if (
      node.type === 'FunctionDeclaration'
      || node.type === 'ClassDeclaration'
      || node.type === 'VariableDeclaration'
    ) {
      collectDeclarationNames(node, localDecls)
    } else if (node.type === 'ExportAllDeclaration') {
      exportAll.add(resolveImportPath(repoRelPath, node.source.value))
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.source) {
        const target = resolveImportPath(repoRelPath, node.source.value)
        for (const spec of node.specifiers) {
          reexports.set(spec.exported.name, target)
        }
      } else if (node.declaration) {
        collectDeclarationNames(node.declaration, localDecls)
      } else {
        for (const spec of node.specifiers) {
          const binding = localImportBindings.get(spec.local.name)
          if (binding && !localDecls.has(spec.local.name)) {
            reexports.set(spec.exported.name, binding.source)
          }
        }
      }
    }
  }

  return { ast, localDecls, imports, reexports, exportAll }
}

function analyzeModule(repoRelPath) {
  const absPath = resolve(repoDir, repoRelPath)
  return analyzeSource(readFileSync(absPath, 'utf8'), repoRelPath)
}

function reexportsFrom(info, symbol, targetModel) {
  if (info.reexports.get(symbol) === targetModel) return true
  if (info.exportAll.has(targetModel) && !info.localDecls.has(symbol)) return true
  return false
}

const EXTRACTED_WRAPPERS = [
  {
    wrapper: 'app/ui/src/lazy-client/bot-browsers-lazy.js',
    model: 'ds-bot/src/client/bot-browsers-model.js',
    backing: 'ds-bot/src/client/bot-browsers.js',
    reexported: ['SEARCH_URL', 'METADATA_HOST', 'blockedAddress', 'browserAddress'],
  },
  {
    wrapper: 'app/ui/src/lazy-client/turn-error-lazy.js',
    model: 'ds-bot/src/client/turn-error-model.js',
    backing: 'ds-bot/src/client/turn-error.js',
    reexported: [
      'SIGNED_OUT',
      'KEY_CODES',
      'CREDENTIAL_CODES',
      'INPUT_CONTENT_BLOCKED',
      'retryShown',
      'blockedForFailure',
      'retryShownForFailure',
      'failureFacts',
      'failureText',
    ],
  },
  {
    wrapper: 'app/ui/src/lazy-client/text-annotation-lazy.js',
    model: 'ds-bot/src/client/text-annotation-model.js',
    backing: 'ds-bot/src/client/text-annotation.js',
    reexported: ['quoteMarkdown', 'annotatedMessage', 'composeQuotedMessage', 'quotePreviewText'],
  },
  {
    wrapper: 'app/ui/src/lazy-client/todo-island-lazy.js',
    model: 'ds-bot/src/client/todo-island-model.js',
    backing: 'ds-bot/src/client/todo-island.js',
    reexported: ['normalizeTodoItems', 'hasActiveTodos'],
  },
  {
    wrapper: 'app/ui/src/lazy-client/image-lightbox-lazy.js',
    model: 'app/ui/src/image-lightbox-model.js',
    backing: 'app/ui/src/image-lightbox.js',
    reexported: ['MIME_TO_EXT', 'IMAGE_NAME_RE', 'defaultImageFilename'],
  },
]

test('five non-classic lazy wrappers and backing modules re-export shared helpers without local copies', () => {
  for (const spec of EXTRACTED_WRAPPERS) {
    const wrapperInfo = analyzeModule(spec.wrapper)
    const backingInfo = analyzeModule(spec.backing)

    for (const symbol of spec.reexported) {
      assert.ok(
        reexportsFrom(wrapperInfo, symbol, spec.model),
        `${spec.wrapper} must re-export ${symbol} from ${spec.model}`,
      )
      assert.equal(
        wrapperInfo.localDecls.has(symbol),
        false,
        `${spec.wrapper} must not redefine local helper ${symbol}`,
      )
      assert.ok(
        reexportsFrom(backingInfo, symbol, spec.model),
        `${spec.backing} must re-export ${symbol} from ${spec.model}`,
      )
      assert.equal(
        backingInfo.localDecls.has(symbol),
        false,
        `${spec.backing} must not redefine local helper ${symbol}`,
      )
    }
  }
})

test('classic-lazy.js and its backing modules share classic-model.js and classic-feedback-hook.js without local duplicates', () => {
  const lazyInfo = analyzeModule('app/ui/src/lazy-client/classic-lazy.js')
  const classicModel = 'app/ui/src/classic-model.js'
  const feedbackHook = 'app/ui/src/classic-feedback-hook.js'

  for (const symbol of ['isComputerToolName', 'resolveSubagentCatalog', 'useClassicTab']) {
    assert.ok(
      reexportsFrom(lazyInfo, symbol, classicModel),
      `classic-lazy.js must re-export ${symbol} from ${classicModel}`,
    )
    assert.equal(
      lazyInfo.localDecls.has(symbol),
      false,
      `classic-lazy.js must not redefine ${symbol}`,
    )
  }

  assert.ok(
    lazyInfo.imports.get(classicModel)?.has('shouldShowContextMeter'),
    'classic-lazy.js must import shouldShowContextMeter from classic-model.js',
  )
  assert.ok(
    lazyInfo.imports.get(feedbackHook)?.has('useSessionFeedbackState'),
    'classic-lazy.js must import useSessionFeedbackState from classic-feedback-hook.js',
  )
  const lazyReactImports = lazyInfo.imports.get('react') ?? new Set()
  for (const hookName of ['useState', 'useEffect', 'useCallback', 'useMemo', 'useRef', 'useId']) {
    assert.equal(
      lazyReactImports.has(hookName),
      false,
      `classic-lazy.js must not import ${hookName} directly after extracting shared hooks`,
    )
  }

  // Verify each Classic backing module delegates to classic-model.js / classic-feedback-hook.js.
  const computerViews = analyzeModule('app/ui/src/browser-computer-tool-views.js')
  assert.ok(reexportsFrom(computerViews, 'isComputerToolName', classicModel))
  assert.equal(computerViews.localDecls.has('isComputerToolName'), false)

  const subagentViews = analyzeModule('app/ui/src/subagent-job-tool-views.js')
  assert.ok(reexportsFrom(subagentViews, 'resolveSubagentCatalog', classicModel))
  assert.equal(subagentViews.localDecls.has('resolveSubagentCatalog'), false)

  const classicControls = analyzeModule('app/ui/src/classic-controls.js')
  assert.ok(classicControls.imports.get(classicModel)?.has('computeContextMeterState'))

  const classicSessionUi = analyzeModule('app/ui/src/classic-session-ui.js')
  assert.ok(reexportsFrom(classicSessionUi, 'useClassicTab', classicModel))
  assert.equal(classicSessionUi.localDecls.has('useClassicTab'), false)

  const feedbackState = analyzeModule('app/ui/src/classic-feedback-state.js')
  assert.ok(feedbackState.imports.get(feedbackHook)?.has('useSessionFeedbackState'))
  const feedbackStateReactImports = feedbackState.imports.get('react') ?? new Set()
  assert.equal(feedbackStateReactImports.size, 0, 'classic-feedback-state.js should delegate React state to classic-feedback-hook.js')
})

test('extracted model and hook modules stay zero-UI (no icons, stylesheets, or react-dom)', () => {
  const modelModules = [
    'ds-bot/src/client/bot-browsers-model.js',
    'ds-bot/src/client/turn-error-model.js',
    'ds-bot/src/client/turn-error-text.js',
    'ds-bot/src/client/text-annotation-model.js',
    'ds-bot/src/client/todo-island-model.js',
    'app/ui/src/image-lightbox-model.js',
    'app/ui/src/classic-model.js',
    'app/ui/src/classic-feedback-hook.js',
  ]
  const forbiddenImportRe = /(?:^react-dom$|\/icons\.js$|\/ui\/|\/styles\.js$|\.css$)/

  for (const modPath of modelModules) {
    const info = analyzeModule(modPath)
    for (const target of info.imports.keys()) {
      assert.doesNotMatch(
        target,
        forbiddenImportRe,
        `${modPath} must not import UI/icon/stylesheet module ${target}`,
      )
    }
  }
})

test('turn-error-text.js has zero top-level side effects (validating vite moduleSideEffects: false)', () => {
  const { ast } = analyzeModule('ds-bot/src/client/turn-error-text.js')
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') continue
    assert.equal(
      node.type,
      'ExportNamedDeclaration',
      `turn-error-text.js must only contain imports and exported function declarations, found ${node.type}`,
    )
    assert.equal(
      node.declaration?.type,
      'FunctionDeclaration',
      `turn-error-text.js exported declaration must be a pure FunctionDeclaration, found ${node.declaration?.type}`,
    )
  }
})

test('drift guard AST analyzer recognizes export *, import-then-export, missing exports, classes, and destructuring', () => {
  const rel = 'app/ui/src/lazy-client/sample-lazy.js'
  const model = 'ds-bot/src/client/sample-model.js'

  const star = analyzeSource("export * from '../../../../ds-bot/src/client/sample-model.js'\n", rel)
  assert.equal(reexportsFrom(star, 'helper', model), true)

  const importThenExport = analyzeSource(
    "import { helper as h } from '../../../../ds-bot/src/client/sample-model.js'\nexport { h as helper }\n",
    rel,
  )
  assert.equal(reexportsFrom(importThenExport, 'helper', model), true)

  const importOnly = analyzeSource(
    "import { helper } from '../../../../ds-bot/src/client/sample-model.js'\nexport const other = () => helper()\n",
    rel,
  )
  assert.equal(reexportsFrom(importOnly, 'helper', model), false)

  const localShadow = analyzeSource(
    "export class MyClass {}\nexport const { a, b: renamed, ...rest } = obj\nconst [first, second = 1] = arr\n",
    rel,
  )
  for (const name of ['MyClass', 'a', 'renamed', 'rest', 'first', 'second']) {
    assert.equal(localShadow.localDecls.has(name), true, `expected localDecls to include ${name}`)
  }
})

test('lazy wrappers export identical helper references and full turn-error failureText parity', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export * as botBrowsersModel from './ds-bot/src/client/bot-browsers-model.js'
        export * as botBrowsersLazy from './app/ui/src/lazy-client/bot-browsers-lazy.js'
        export * as turnErrorModel from './ds-bot/src/client/turn-error-model.js'
        export * as turnErrorLazy from './app/ui/src/lazy-client/turn-error-lazy.js'
        export * as textAnnotationModel from './ds-bot/src/client/text-annotation-model.js'
        export * as textAnnotationLazy from './app/ui/src/lazy-client/text-annotation-lazy.js'
        export * as todoIslandModel from './ds-bot/src/client/todo-island-model.js'
        export * as todoIslandLazy from './app/ui/src/lazy-client/todo-island-lazy.js'
        export * as imageLightboxModel from './app/ui/src/image-lightbox-model.js'
        export * as imageLightboxLazy from './app/ui/src/lazy-client/image-lightbox-lazy.js'
        export * as classicModel from './app/ui/src/classic-model.js'
        export * as classicLazy from './app/ui/src/lazy-client/classic-lazy.js'
      `,
      resolveDir: repoDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'stub-lazy-targets',
      setup(bundler) {
        const lazyChunkRe = /(?:^|\/)(?:bot-browsers|turn-error|text-annotation|todo-island|image-lightbox|classic-feedback-state|classic-sidebar|classic-controls|classic-questions|classic-session-ui|classic-feedback|classic-goal-island|subagent-viewer|browser-computer-tool-views|dsh-primitives)\.js$/
        bundler.onResolve({ filter: lazyChunkRe }, args => ({ path: args.path, namespace: 'lazy-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'lazy-stub' }, () => ({ contents: 'export const MarkdownText = () => null; export default {}', loader: 'js' }))
      },
    }],
  })

  const React = await import('react')
  const ReactDOM = await import('react-dom')
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    URL,
    console,
    setTimeout,
    clearTimeout,
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  const {
    botBrowsersModel,
    botBrowsersLazy,
    turnErrorModel,
    turnErrorLazy,
    textAnnotationModel,
    textAnnotationLazy,
    todoIslandModel,
    todoIslandLazy,
    imageLightboxModel,
    imageLightboxLazy,
    classicModel,
    classicLazy,
  } = mod.exports

  assert.equal(botBrowsersLazy.blockedAddress, botBrowsersModel.blockedAddress)
  assert.equal(botBrowsersLazy.browserAddress, botBrowsersModel.browserAddress)
  assert.equal(botBrowsersLazy.METADATA_HOST, botBrowsersModel.METADATA_HOST)
  assert.equal(botBrowsersLazy.SEARCH_URL, botBrowsersModel.SEARCH_URL)

  assert.equal(turnErrorLazy.failureText, turnErrorModel.failureText)
  assert.equal(turnErrorLazy.failureFacts, turnErrorModel.failureFacts)
  assert.equal(turnErrorLazy.retryShown, turnErrorModel.retryShown)
  assert.equal(turnErrorLazy.blockedForFailure, turnErrorModel.blockedForFailure)
  assert.equal(turnErrorLazy.retryShownForFailure, turnErrorModel.retryShownForFailure)

  // Verify full context & failure-code branches work through turn-error-lazy.js.
  assert.equal(
    turnErrorLazy.failureText('QUOTA', { provider: 'DeepSeek', status: 429 }),
    'DeepSeek is out of balance or quota (429).',
  )
  assert.equal(
    turnErrorLazy.failureText('TURN_PAUSED_LOOP', { name: 'Chief', provider: 'DeepSeek' }),
    'Chief paused because tool calls kept failing or repeating. Reply with guidance or click Continue.',
  )
  assert.equal(
    turnErrorLazy.failureText('INPUT_CONTENT_BLOCKED'),
    'The model service blocked this input.',
  )
  assert.equal(
    turnErrorLazy.failureText('UNKNOWN_FAILURE_CODE_XYZ'),
    'This turn failed.',
  )

  assert.equal(textAnnotationLazy.quoteMarkdown, textAnnotationModel.quoteMarkdown)
  assert.equal(textAnnotationLazy.annotatedMessage, textAnnotationModel.annotatedMessage)
  assert.equal(textAnnotationLazy.composeQuotedMessage, textAnnotationModel.composeQuotedMessage)
  assert.equal(textAnnotationLazy.quotePreviewText, textAnnotationModel.quotePreviewText)

  assert.equal(todoIslandLazy.normalizeTodoItems, todoIslandModel.normalizeTodoItems)
  assert.equal(todoIslandLazy.hasActiveTodos, todoIslandModel.hasActiveTodos)

  assert.equal(imageLightboxLazy.defaultImageFilename, imageLightboxModel.defaultImageFilename)
  assert.equal(imageLightboxLazy.IMAGE_NAME_RE, imageLightboxModel.IMAGE_NAME_RE)
  assert.equal(imageLightboxLazy.MIME_TO_EXT, imageLightboxModel.MIME_TO_EXT)

  assert.equal(classicLazy.isComputerToolName, classicModel.isComputerToolName)
  assert.equal(classicLazy.resolveSubagentCatalog, classicModel.resolveSubagentCatalog)
  assert.equal(classicLazy.useClassicTab, classicModel.useClassicTab)

  // Verify ContextMeter subtle threshold helper matches 70% boundary.
  assert.equal(classicModel.shouldShowContextMeter({ contextWindow: 1000, projectedTokens: 690 }, null, true), false)
  assert.equal(classicModel.shouldShowContextMeter({ contextWindow: 1000, projectedTokens: 700 }, null, true), true)
  assert.equal(classicModel.shouldShowContextMeter({ contextWindow: 1000, projectedTokens: 100 }, null, false), true)
  assert.equal(classicModel.shouldShowContextMeter({ contextWindow: 0, projectedTokens: 100 }, null, false), false)
})

test('useSessionFeedbackState handles loader and RPC rejections cleanly with unified catch behavior', async () => {
  const { useSessionFeedbackState } = await import('../ui/src/classic-feedback-hook.js')
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  let latest = null
  function Harness({ sessionId, enabled, loadRpc }) {
    latest = useSessionFeedbackState(sessionId, enabled, loadRpc)
    return null
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    // 1. Failing loader (e.g. chunk load failure) settles cleanly with available=false.
    const failingLoader = () => Promise.reject(new Error('chunk failed'))
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's1', enabled: true, loadRpc: failingLoader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(latest.available, false)
    assert.equal(latest.items.size, 0)

    // 2. Succeeding loader populates available and items.
    const okLoader = () => Promise.resolve({
      listSessionFeedbackRpc: async () => ({
        available: true,
        items: new Map([['m1', { messageId: 'm1', rating: 'up', version: 1 }]]),
      }),
      submitSessionFeedbackRpc: async () => ({ ok: true, item: { messageId: 'm1', rating: 'down', version: 2 } }),
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    })
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's2', enabled: true, loadRpc: okLoader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(latest.available, true)
    assert.equal(latest.items.get('m1')?.rating, 'up')

    // 3. Rejecting listSessionFeedbackRpc (direct RPC path) also settles cleanly with available=false.
    const rejectingRpcLoader = () => Promise.resolve({
      listSessionFeedbackRpc: () => Promise.reject(new Error('rpc crashed')),
      submitSessionFeedbackRpc: async () => ({ ok: false }),
      retractSessionFeedbackRpc: async () => ({ ok: false }),
    })
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's3', enabled: true, loadRpc: rejectingRpcLoader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(latest.available, false)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})
