// Regression guard preventing helper duplication and behavioral drift across the
// six refactored desktop lazy wrappers under `app/ui/src/lazy-client/`.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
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

function addReexport(reexports, exportedName, entry) {
  if (!reexports.has(exportedName)) reexports.set(exportedName, [])
  reexports.get(exportedName).push(entry)
}

function analyzeSource(code, repoRelPath) {
  const ast = parseSource(code)
  const localDecls = new Set()
  const imports = new Map() // resolvedSource -> Set<importedName>
  const localImportBindings = new Map() // localName -> { source, imported }
  const reexports = new Map() // exportedName -> Array<{ source, imported }>
  const exportAll = new Set() // resolvedSource from `export * from '...'`
  const explicitExports = new Set() // exportedName explicitly exported by this module
  const directExports = new Set() // exportedName backed by a local declaration

  // Pass 1: collect all import bindings and local declarations regardless of statement order.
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
    } else if (node.type === 'ExportNamedDeclaration' && node.declaration) {
      const names = new Set()
      collectDeclarationNames(node.declaration, names)
      for (const name of names) {
        localDecls.add(name)
        explicitExports.add(name)
        directExports.add(name)
      }
    }
  }

  // Pass 2: resolve export declarations now that all imports and local bindings are known.
  for (const node of ast.body) {
    if (node.type === 'ExportAllDeclaration') {
      const target = resolveImportPath(repoRelPath, node.source.value)
      if (node.exported) {
        explicitExports.add(node.exported.name)
        addReexport(reexports, node.exported.name, { source: target, imported: '*' })
      } else {
        exportAll.add(target)
      }
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.source) {
        const target = resolveImportPath(repoRelPath, node.source.value)
        for (const spec of node.specifiers) {
          explicitExports.add(spec.exported.name)
          addReexport(reexports, spec.exported.name, { source: target, imported: spec.local.name })
        }
      } else if (!node.declaration) {
        for (const spec of node.specifiers) {
          explicitExports.add(spec.exported.name)
          const binding = localImportBindings.get(spec.local.name)
          if (binding && !localDecls.has(spec.local.name)) {
            addReexport(reexports, spec.exported.name, { source: binding.source, imported: binding.imported })
          } else {
            directExports.add(spec.exported.name)
          }
        }
      }
    }
  }

  return { ast, localDecls, imports, reexports, exportAll, explicitExports, directExports }
}

function analyzeModule(repoRelPath) {
  const absPath = resolve(repoDir, repoRelPath)
  return analyzeSource(readFileSync(absPath, 'utf8'), repoRelPath)
}

function resolveModuleExports(repoRelPath, stack, cache, analyze) {
  if (cache.has(repoRelPath)) return { exported: cache.get(repoRelPath), truncated: false }
  if (stack.has(repoRelPath)) return { exported: new Set(), truncated: true }
  stack.add(repoRelPath)
  const info = analyze(repoRelPath)
  const exported = new Set(info.directExports)
  let truncated = false
  for (const [exportedName, entries] of info.reexports) {
    if (entries.length !== 1) continue
    const { source, imported } = entries[0]
    if (imported === '*') {
      exported.add(exportedName)
      continue
    }
    const child = resolveModuleExports(source, stack, cache, analyze)
    if (child.truncated) truncated = true
    if (child.exported.has(imported)) exported.add(exportedName)
  }
  const starSources = new Map()
  for (const target of info.exportAll) {
    const child = resolveModuleExports(target, stack, cache, analyze)
    if (child.truncated) truncated = true
    for (const name of child.exported) {
      if (name === 'default' || info.explicitExports.has(name)) continue
      starSources.set(name, (starSources.get(name) ?? 0) + 1)
    }
  }
  for (const [name, count] of starSources) {
    if (count === 1) exported.add(name)
  }
  stack.delete(repoRelPath)
  if (!truncated) cache.set(repoRelPath, exported)
  return { exported, truncated }
}

function getModuleExports(repoRelPath, stack = new Set(), cache = new Map(), analyze = analyzeModule) {
  return resolveModuleExports(repoRelPath, stack, cache, analyze).exported
}

function reexportsFrom(info, symbol, targetModel, modelExports, analyze = analyzeModule) {
  if (modelExports && !modelExports.has(symbol)) return false
  const entries = info.reexports.get(symbol)
  if (entries) {
    return entries.length === 1
      && entries[0].source === targetModel
      && entries[0].imported === symbol
  }
  if (info.explicitExports.has(symbol)) return false
  if (info.exportAll.has(targetModel) && !info.localDecls.has(symbol)) {
    const cache = new Map()
    for (const other of info.exportAll) {
      if (other === targetModel) continue
      if (getModuleExports(other, new Set(), cache, analyze).has(symbol)) return false
    }
    return true
  }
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
    const modelExports = getModuleExports(spec.model)
    const wrapperInfo = analyzeModule(spec.wrapper)
    const backingInfo = analyzeModule(spec.backing)

    for (const symbol of spec.reexported) {
      assert.ok(
        modelExports.has(symbol),
        `${spec.model} must export ${symbol}`,
      )
      assert.ok(
        reexportsFrom(wrapperInfo, symbol, spec.model, modelExports),
        `${spec.wrapper} must re-export ${symbol} from ${spec.model}`,
      )
      assert.equal(
        wrapperInfo.localDecls.has(symbol),
        false,
        `${spec.wrapper} must not redefine local helper ${symbol}`,
      )
      assert.ok(
        reexportsFrom(backingInfo, symbol, spec.model, modelExports),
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
  const classicModelExports = getModuleExports(classicModel)
  const feedbackHook = 'app/ui/src/classic-feedback-hook.js'

  for (const symbol of ['isComputerToolName', 'resolveSubagentCatalog', 'useClassicTab']) {
    assert.ok(
      classicModelExports.has(symbol),
      `${classicModel} must export ${symbol}`,
    )
    assert.ok(
      reexportsFrom(lazyInfo, symbol, classicModel, classicModelExports),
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
  assert.ok(reexportsFrom(computerViews, 'isComputerToolName', classicModel, classicModelExports))
  assert.equal(computerViews.localDecls.has('isComputerToolName'), false)

  const subagentViews = analyzeModule('app/ui/src/subagent-job-tool-views.js')
  assert.ok(reexportsFrom(subagentViews, 'resolveSubagentCatalog', classicModel, classicModelExports))
  assert.equal(subagentViews.localDecls.has('resolveSubagentCatalog'), false)

  const classicControls = analyzeModule('app/ui/src/classic-controls.js')
  assert.ok(classicControls.imports.get(classicModel)?.has('computeContextMeterState'))

  const classicSessionUi = analyzeModule('app/ui/src/classic-session-ui.js')
  assert.ok(reexportsFrom(classicSessionUi, 'useClassicTab', classicModel, classicModelExports))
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
  const forbiddenImportRe = /(?:^react-dom$|\/icons\.js$|ds-bot\/src\/client\/ui\/|\/styles\.js$|\.css$)/
  assert.doesNotMatch('app/ui/src/classic-model.js', forbiddenImportRe)
  assert.match('ds-bot/src/client/ui/dialog.js', forbiddenImportRe)
  assert.match('ds-bot/src/client/icons.js', forbiddenImportRe)
  assert.match('ds-bot/src/client/styles.js', forbiddenImportRe)
  assert.match('app/ui/src/app.css', forbiddenImportRe)
  assert.match('react-dom', forbiddenImportRe)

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

test('turn-error-text.js has zero top-level side effects and only imports eager-safe helpers (validating vite moduleSideEffects: false)', () => {
  const relPath = 'ds-bot/src/client/turn-error-text.js'
  const allowedImports = new Set([
    'ds-bot/src/client/diagnostics.js',
    'ds-bot/src/client/i18n.js',
  ])
  // Ensure every allowed dependency is also directly statically imported by the eager entry
  // `app/ui/src/main.js`. That way even if top-level side effects are later added to
  // `diagnostics.js` or `i18n.js`, Rollup/Rolldown still retains them via `main.js` rather
  // than pruning them under `turn-error-text.js`'s `moduleSideEffects: false` annotation.
  const eagerEntry = analyzeModule('app/ui/src/main.js')
  for (const dep of allowedImports) {
    assert.ok(
      eagerEntry.imports.has(dep),
      `app/ui/src/main.js must statically import ${dep}; otherwise re-verify turn-error-text.js moduleSideEffects: false safety`,
    )
  }
  const { ast } = analyzeModule(relPath)
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      const target = resolveImportPath(relPath, node.source.value)
      assert.ok(
        node.specifiers.length > 0,
        `turn-error-text.js must not contain bare side-effect import ${target}`,
      )
      assert.ok(
        allowedImports.has(target),
        `turn-error-text.js imported unexpected dependency ${target}; re-verify moduleSideEffects: false safety`,
      )
      continue
    }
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

test('drift guard AST analyzer recognizes export *, import-then-export, mismatched aliases, shadowing, missing model exports, classes, and destructuring', () => {
  const rel = 'app/ui/src/lazy-client/sample-lazy.js'
  const model = 'ds-bot/src/client/sample-model.js'
  const modelExports = new Set(['helper', 'other'])

  const star = analyzeSource("export * from '../../../../ds-bot/src/client/sample-model.js'\n", rel)
  assert.equal(reexportsFrom(star, 'helper', model, modelExports), true)
  assert.equal(reexportsFrom(star, 'missingSymbol', model, modelExports), false)

  const importThenExport = analyzeSource(
    "import { helper as h } from '../../../../ds-bot/src/client/sample-model.js'\nexport { h as helper }\n",
    rel,
  )
  assert.equal(reexportsFrom(importThenExport, 'helper', model, modelExports), true)

  // Export before import must still be recognized as a re-export (declaration-order independent).
  const exportBeforeImport = analyzeSource(
    "export { h as helper }\nimport { helper as h } from '../../../../ds-bot/src/client/sample-model.js'\n",
    rel,
  )
  assert.equal(reexportsFrom(exportBeforeImport, 'helper', model, modelExports), true)
  assert.equal(exportBeforeImport.directExports.has('helper'), false)

  // Cyclic `export *` must not poison the shared cache with truncated export sets.
  const virtualModules = new Map([
    ['virtual/a.js', "export const a = 1\nexport * from './b.js'\n"],
    ['virtual/b.js', "export const b = 2\nexport * from './a.js'\n"],
  ])
  const analyzeVirtual = p => analyzeSource(virtualModules.get(p), p)
  const sharedCache = new Map()
  const aExports = getModuleExports('virtual/a.js', new Set(), sharedCache, analyzeVirtual)
  assert.deepEqual([...aExports].sort(), ['a', 'b'])
  assert.equal(sharedCache.has('virtual/b.js'), false)
  const bExports = getModuleExports('virtual/b.js', new Set(), sharedCache, analyzeVirtual)
  assert.deepEqual([...bExports].sort(), ['a', 'b'])

  // Mismatched alias (exporting a different symbol under the expected name) must be rejected.
  const wrongDirectAlias = analyzeSource(
    "export { other as helper } from '../../../../ds-bot/src/client/sample-model.js'\n",
    rel,
  )
  assert.equal(reexportsFrom(wrongDirectAlias, 'helper', model, modelExports), false)

  const wrongIndirectAlias = analyzeSource(
    "import { other as h } from '../../../../ds-bot/src/client/sample-model.js'\nexport { h as helper }\n",
    rel,
  )
  assert.equal(reexportsFrom(wrongIndirectAlias, 'helper', model, modelExports), false)

  // Explicit re-export from another module or local alias must shadow `export * from model`.
  const starShadowedByOther = analyzeSource(
    "export * from '../../../../ds-bot/src/client/sample-model.js'\nexport { helper } from '../../../../ds-bot/src/client/other-model.js'\n",
    rel,
  )
  assert.equal(reexportsFrom(starShadowedByOther, 'helper', model, modelExports), false)

  const starShadowedByLocalAlias = analyzeSource(
    "export * from '../../../../ds-bot/src/client/sample-model.js'\nconst localFn = () => {}\nexport { localFn as helper }\n",
    rel,
  )
  assert.equal(reexportsFrom(starShadowedByLocalAlias, 'helper', model, modelExports), false)

  // Multiple `export *` exporting the same symbol must be rejected as ambiguous, while
  // disjoint `export *` targets remain valid.
  const starConflictModules = new Map([
    [model, 'export const helper = 1\nexport const other = 2\n'],
    ['ds-bot/src/client/conflict-model.js', 'export const helper = 99\n'],
    ['ds-bot/src/client/disjoint-model.js', 'export const unrelated = 3\n'],
  ])
  const analyzeStarVirtual = p => analyzeSource(starConflictModules.get(p), p)
  const starConflict = analyzeSource(
    "export * from '../../../../ds-bot/src/client/sample-model.js'\nexport * from '../../../../ds-bot/src/client/conflict-model.js'\n",
    rel,
  )
  assert.equal(reexportsFrom(starConflict, 'helper', model, modelExports, analyzeStarVirtual), false)
  assert.equal(reexportsFrom(starConflict, 'other', model, modelExports, analyzeStarVirtual), true)

  const starDisjoint = analyzeSource(
    "export * from '../../../../ds-bot/src/client/sample-model.js'\nexport * from '../../../../ds-bot/src/client/disjoint-model.js'\n",
    rel,
  )
  assert.equal(reexportsFrom(starDisjoint, 'helper', model, modelExports, analyzeStarVirtual), true)

  const importOnly = analyzeSource(
    "import { helper } from '../../../../ds-bot/src/client/sample-model.js'\nexport const other = () => helper()\n",
    rel,
  )
  assert.equal(reexportsFrom(importOnly, 'helper', model, modelExports), false)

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

  function assertSameDefinedExport(lazyMod, modelMod, name, label) {
    assert.notEqual(modelMod[name], undefined, `${label}.${name} must be defined on model`)
    assert.equal(lazyMod[name], modelMod[name], `${label}.${name} must match model export`)
  }

  for (const name of ['blockedAddress', 'browserAddress', 'METADATA_HOST', 'SEARCH_URL']) {
    assertSameDefinedExport(botBrowsersLazy, botBrowsersModel, name, 'botBrowsers')
  }

  for (const name of [
    'SIGNED_OUT',
    'KEY_CODES',
    'CREDENTIAL_CODES',
    'INPUT_CONTENT_BLOCKED',
    'failureText',
    'failureFacts',
    'retryShown',
    'blockedForFailure',
    'retryShownForFailure',
  ]) {
    assertSameDefinedExport(turnErrorLazy, turnErrorModel, name, 'turnError')
  }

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

  for (const name of ['quoteMarkdown', 'annotatedMessage', 'composeQuotedMessage', 'quotePreviewText']) {
    assertSameDefinedExport(textAnnotationLazy, textAnnotationModel, name, 'textAnnotation')
  }

  for (const name of ['normalizeTodoItems', 'hasActiveTodos']) {
    assertSameDefinedExport(todoIslandLazy, todoIslandModel, name, 'todoIsland')
  }

  for (const name of ['defaultImageFilename', 'IMAGE_NAME_RE', 'MIME_TO_EXT']) {
    assertSameDefinedExport(imageLightboxLazy, imageLightboxModel, name, 'imageLightbox')
  }

  for (const name of ['isComputerToolName', 'resolveSubagentCatalog', 'useClassicTab']) {
    assertSameDefinedExport(classicLazy, classicModel, name, 'classic')
  }

  // Verify ContextMeter subtle threshold helper matches 70% boundary and guards NaN breakdowns.
  assert.equal(classicModel.shouldShowContextMeter({ contextWindow: 1000, projectedTokens: 690 }, null, true), false)
  assert.equal(classicModel.shouldShowContextMeter({ contextWindow: 1000, projectedTokens: 700 }, null, true), true)
  assert.equal(classicModel.shouldShowContextMeter({ contextWindow: 1000, projectedTokens: 100 }, null, false), true)
  assert.equal(classicModel.shouldShowContextMeter({ contextWindow: 0, projectedTokens: 100 }, null, false), false)
  assert.deepEqual(
    { ...classicModel.computeContextMeterState({ contextWindow: 1000 }, { systemTokens: Number.NaN, toolsTokens: 100, messageTokens: 50 }) },
    { contextWindow: 1000, usedTokens: 0, ratio: 0, pct: 0 },
  )
  assert.equal(
    classicModel.shouldShowContextMeter({ contextWindow: 1000 }, { systemTokens: Number.NaN, toolsTokens: 100, messageTokens: 50 }, true),
    false,
  )
  assert.deepEqual(
    { ...classicModel.computeContextMeterState({ contextWindow: 1000 }, { systemTokens: Number.POSITIVE_INFINITY, toolsTokens: 0, messageTokens: 0 }) },
    { contextWindow: 1000, usedTokens: 0, ratio: 0, pct: 0 },
  )
})

test('useSessionFeedbackState handles loader and RPC rejections cleanly with unified catch behavior', async () => {
  const { useSessionFeedbackState } = await import('../ui/src/classic-feedback-hook.js')
  const { createSessionFeedbackController } = await import('../ui/src/classic-feedback-state.js')
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const wrapRpc = (loadRpc) => () => Promise.resolve(loadRpc()).then(rpc => ({
    createSessionFeedbackController: (sessionId, onUpdate) => createSessionFeedbackController(sessionId, onUpdate, rpc),
  }))

  let latest = null
  function Harness({ sessionId, enabled, loadController }) {
    latest = useSessionFeedbackState(sessionId, enabled, loadController)
    return null
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    // 1. Failing loader (e.g. chunk load failure) settles cleanly with available=false,
    // and submit/retract resolve to localized { ok: false, message } instead of rejecting.
    let failingLoaderCalls = 0
    const failingLoader = () => {
      failingLoaderCalls += 1
      return Promise.reject(new Error('chunk failed'))
    }
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's1', enabled: true, loadController: failingLoader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(failingLoaderCalls, 1)
    assert.equal(latest.available, false)
    assert.equal(latest.items.size, 0)

    let failedSubmit
    let failedRetract
    await React.act(async () => {
      failedSubmit = await latest.submit('m-chunk-fail', { rating: 'up' })
      failedRetract = await latest.retract('m-chunk-fail')
    })
    assert.equal(failingLoaderCalls, 3)
    assert.equal(failedSubmit.ok, false)
    assert.equal(failedSubmit.message, 'Could not submit feedback')
    assert.equal(failedRetract.ok, false)
    assert.equal(failedRetract.message, 'Could not remove feedback')
    assert.equal(latest.pendingIds.size, 0)

    // 1b. Transient chunk load failure recovers on explicit submit without changing sessionId or enabled.
    let transientCalls = 0
    const transientLoader = () => {
      transientCalls += 1
      if (transientCalls === 1) return Promise.reject(new Error('transient chunk error'))
      return Promise.resolve({
        createSessionFeedbackController: (sid, onUpdate) => createSessionFeedbackController(sid, onUpdate, {
          listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
          submitSessionFeedbackRpc: async (_s, mid, payload) => ({
            ok: true,
            item: { messageId: mid, rating: payload.rating, version: 1 },
          }),
          retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
        }),
      })
    }
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's1-retry', enabled: true, loadController: transientLoader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(transientCalls, 1)
    assert.equal(latest.available, false)
    let recoveredSubmit
    await React.act(async () => {
      recoveredSubmit = await latest.submit('m-recover', { rating: 'up' })
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(transientCalls, 2)
    assert.equal(recoveredSubmit.ok, true)
    assert.equal(latest.items.get('m-recover')?.version, 1)

    // 2. Succeeding loader populates available and items.
    const okLoader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: async () => ({
        available: true,
        items: new Map([['m1', { messageId: 'm1', rating: 'up', version: 1 }]]),
      }),
      submitSessionFeedbackRpc: async () => ({ ok: true, item: { messageId: 'm1', rating: 'down', version: 2 } }),
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    }))
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's2', enabled: true, loadController: okLoader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(latest.available, true)
    assert.equal(latest.items.get('m1')?.rating, 'up')

    // 2b. Switching sessionId while enabled stays true must immediately reset available=false
    // before the new session's listSessionFeedbackRpc resolves.
    let resolvePendingList
    const deferredListLoader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: () => new Promise((resolveList) => { resolvePendingList = resolveList }),
      submitSessionFeedbackRpc: async () => ({ ok: true }),
      retractSessionFeedbackRpc: async () => ({ ok: true }),
    }))
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's2-next', enabled: true, loadController: deferredListLoader }))
    })
    assert.equal(latest.available, false)
    assert.equal(latest.items.size, 0)
    await React.act(async () => {
      await new Promise(r => setTimeout(r, 20))
      resolvePendingList({
        available: true,
        items: new Map([['m2', { messageId: 'm2', rating: 'down', version: 1 }]]),
      })
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(latest.available, true)
    assert.equal(latest.items.get('m2')?.rating, 'down')

    // 3. Rejecting list/submit/retract RPCs (direct RPC path) also settle cleanly with
    // available=false, resolved { ok: false } outcomes, and cleaned pendingIds.
    let rejectingLoaderCalls = 0
    let rejectingListCalls = 0
    const rejectingRpcLoader = wrapRpc(() => {
      rejectingLoaderCalls += 1
      return Promise.resolve({
        listSessionFeedbackRpc: () => {
          rejectingListCalls += 1
          return Promise.reject(new Error('rpc crashed'))
        },
        submitSessionFeedbackRpc: () => Promise.reject(Object.assign(new Error('submit crashed'), { code: 'rpc/fail' })),
        retractSessionFeedbackRpc: () => Promise.reject(new Error('retract crashed')),
      })
    })
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's3', enabled: true, loadController: rejectingRpcLoader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(rejectingLoaderCalls, 1)
    assert.equal(rejectingListCalls, 1)
    assert.equal(latest.available, false)

    let rejectedSubmit
    let rejectedRetract
    await React.act(async () => {
      rejectedSubmit = await latest.submit('m-rpc-fail', { rating: 'up' })
      rejectedRetract = await latest.retract('m-rpc-fail')
    })
    assert.equal(rejectedSubmit.ok, false)
    assert.equal(rejectedSubmit.code, 'rpc/fail')
    assert.equal(rejectedSubmit.message, 'submit crashed')
    assert.equal(rejectedRetract.ok, false)
    assert.equal('code' in rejectedRetract, false)
    assert.equal(rejectedRetract.message, 'retract crashed')
    assert.equal(latest.pendingIds.size, 0)

    // 4. Consecutive queued submit/retract/conflict mutations on the same messageId must
    // observe the synchronously updated CAS version even before React re-renders.
    const seenSubmitVersions = []
    const seenRetractVersions = []
    let nextVersion = 1
    let conflictOnce = true
    const casLoader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
      submitSessionFeedbackRpc: async (_sid, messageId, payload, current) => {
        seenSubmitVersions.push(current?.version ?? null)
        if (payload.triggerConflict && conflictOnce) {
          conflictOnce = false
          return {
            ok: false,
            conflict: true,
            code: 'version-conflict',
            current: { messageId, rating: 'up', version: 9 },
          }
        }
        const version = nextVersion++
        return { ok: true, item: { messageId, rating: payload.rating, version } }
      },
      retractSessionFeedbackRpc: async (_sid, _messageId, current) => {
        seenRetractVersions.push(current?.version ?? null)
        return { ok: true, absent: true }
      },
    }))
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's4', enabled: true, loadController: casLoader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })

    // Queue two submits back-to-back without waiting for a React render in between.
    const p1 = latest.submit('m-cas', { rating: 'up' })
    const p2 = latest.submit('m-cas', { rating: 'down' })
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.deepEqual(seenSubmitVersions, [null, 1])

    // Queue two retracts back-to-back without waiting for a React render in between.
    const d1 = latest.retract('m-cas')
    const d2 = latest.retract('m-cas')
    const [dr1, dr2] = await Promise.all([d1, d2])
    assert.equal(dr1.ok, true)
    assert.equal(dr2.ok, true)
    assert.deepEqual(seenRetractVersions, [2, null])

    // Queue a conflicting submit followed immediately by a retry; retry must see reconciled version 9.
    const c1 = latest.submit('m-conflict', { rating: 'down', triggerConflict: true })
    const c2 = latest.submit('m-conflict', { rating: 'down' })
    const [cr1, cr2] = await Promise.all([c1, c2])
    assert.equal(cr1.code, 'version-conflict')
    assert.equal(cr2.ok, true)
    assert.deepEqual(seenSubmitVersions.slice(-2), [null, 9])

    // 5. Commit-to-passive-effect race: switching sessionId must never hit the previous
    // session's controller when submit/retract is invoked during useLayoutEffect before
    // the new session's passive useEffect runs.
    const oldSessionSubmitCalls = []
    const s5OldLoader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
      submitSessionFeedbackRpc: async (sid, mid) => {
        oldSessionSubmitCalls.push([sid, mid])
        return { ok: true, item: { messageId: mid, rating: 'up', version: 1 } }
      },
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    }))
    let layoutSubmitPromise = null
    function LayoutRaceHarness({ sessionId, enabled, loadController, invokeInLayout }) {
      const api = useSessionFeedbackState(sessionId, enabled, loadController)
      latest = api
      React.useLayoutEffect(() => {
        if (invokeInLayout && !layoutSubmitPromise) {
          layoutSubmitPromise = api.submit('m-layout-race', { rating: 'up' })
        }
      }, [invokeInLayout, api])
      return null
    }
    await React.act(async () => {
      root.render(React.createElement(LayoutRaceHarness, {
        sessionId: 's5-old',
        enabled: true,
        loadController: s5OldLoader,
        invokeInLayout: false,
      }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(latest.available, true)

    await React.act(async () => {
      root.render(React.createElement(LayoutRaceHarness, {
        sessionId: 's5-new',
        enabled: true,
        loadController: s5OldLoader,
        invokeInLayout: true,
      }))
    })
    const layoutRes = await layoutSubmitPromise
    assert.deepEqual(layoutRes, { ok: false, stale: true })
    assert.deepEqual(oldSessionSubmitCalls, [])

    // 6. Effect-generation race: when sessionId stays the same but enabled flips from true
    // to false while submit/retract is awaiting loadController, the in-flight call must
    // resolve to { ok: false, stale: true } rather than { ok: false, message: fallback }.
    let resolveDeferredMod
    const deferredModLoader = () => new Promise((resolveMod) => { resolveDeferredMod = resolveMod })
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's6', enabled: true, loadController: deferredModLoader }))
    })
    const inFlightSubmit = latest.submit('m-gen-race', { rating: 'up' })
    const inFlightRetract = latest.retract('m-gen-race')
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's6', enabled: false, loadController: deferredModLoader }))
    })
    resolveDeferredMod({ createSessionFeedbackController })
    const [genSubmitRes, genRetractRes] = await Promise.all([inFlightSubmit, inFlightRetract])
    assert.deepEqual(genSubmitRes, { ok: false, stale: true })
    assert.deepEqual(genRetractRes, { ok: false, stale: true })

    // 7. Initial list resolution race: if submit/retract settles before the initial
    // listSessionFeedbackRpc resolves, the later list snapshot must not clobber mutated items.
    let resolveSlowList
    const slowListSeenVersions = []
    const slowListLoader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: () => new Promise((resolveList) => { resolveSlowList = resolveList }),
      submitSessionFeedbackRpc: async (_sid, mid, payload, current) => {
        slowListSeenVersions.push(current?.version ?? null)
        return { ok: true, item: { messageId: mid, rating: payload.rating, version: (current?.version ?? 0) + 1 } }
      },
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    }))
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's7', enabled: true, loadController: slowListLoader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    let earlySubmit
    await React.act(async () => {
      earlySubmit = await latest.submit('m-early', { rating: 'up' })
    })
    assert.equal(earlySubmit.ok, true)
    assert.equal(latest.items.get('m-early')?.version, 1)
    await React.act(async () => {
      resolveSlowList({
        available: true,
        items: new Map([
          ['m-early', { messageId: 'm-early', rating: 'down', version: 0 }],
          ['m-other', { messageId: 'm-other', rating: 'down', version: 3 }],
        ]),
      })
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(latest.available, true)
    assert.equal(latest.items.get('m-early')?.rating, 'up')
    assert.equal(latest.items.get('m-early')?.version, 1)
    assert.equal(latest.items.get('m-other')?.rating, 'down')
    assert.equal(latest.items.get('m-other')?.version, 3)

    // 8. Same-session enabled=false stale closure race: a stale submit closure from an earlier
    // enabled=true render invoked during useLayoutEffect after enabled flips false on the same
    // sessionId must return { ok: false, stale: true } and never dispatch RPC.
    const disabledFlipCalls = []
    const s8Loader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
      submitSessionFeedbackRpc: async (sid, mid) => {
        disabledFlipCalls.push([sid, mid])
        return { ok: true, item: { messageId: mid, rating: 'up', version: 1 } }
      },
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    }))
    let staleSubmitFromRender1 = null
    let disabledLayoutPromise = null
    function EnabledFlipRaceHarness({ sessionId, enabled, loadController }) {
      const api = useSessionFeedbackState(sessionId, enabled, loadController)
      latest = api
      if (enabled && !staleSubmitFromRender1) staleSubmitFromRender1 = api.submit
      React.useLayoutEffect(() => {
        if (!enabled && staleSubmitFromRender1 && !disabledLayoutPromise) {
          disabledLayoutPromise = staleSubmitFromRender1('m-disabled-race', { rating: 'up' })
        }
      }, [enabled])
      return null
    }
    await React.act(async () => {
      root.render(React.createElement(EnabledFlipRaceHarness, {
        sessionId: 's8',
        enabled: true,
        loadController: s8Loader,
      }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(latest.available, true)
    await React.act(async () => {
      root.render(React.createElement(EnabledFlipRaceHarness, {
        sessionId: 's8',
        enabled: false,
        loadController: s8Loader,
      }))
    })
    const disabledLayoutRes = await disabledLayoutPromise
    assert.deepEqual(disabledLayoutRes, { ok: false, stale: true })
    assert.deepEqual(disabledFlipCalls, [])

    // 9. Early no-op retract before initial list resolves must not mark mutatedIds or mask
    // server-existing feedback, while an actual versioned retract still suppresses stale list entries.
    let resolveS9List
    const s9Loader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: () => new Promise((resolveList) => { resolveS9List = resolveList }),
      submitSessionFeedbackRpc: async (_sid, mid, payload, current) => ({
        ok: true,
        item: { messageId: mid, rating: payload.rating, version: (current?.version ?? 0) + 1 },
      }),
      retractSessionFeedbackRpc: async (_sid, _mid, current) => {
        if (!current?.version) return { ok: true, absent: true }
        return { ok: true, absent: true }
      },
    }))
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's9', enabled: true, loadController: s9Loader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    let noopRetractRes
    let realRetractRes
    await React.act(async () => {
      noopRetractRes = await latest.retract('m-server-kept')
      await latest.submit('m-deleted', { rating: 'up' })
      realRetractRes = await latest.retract('m-deleted')
    })
    assert.deepEqual(noopRetractRes, { ok: true, absent: true })
    assert.deepEqual(realRetractRes, { ok: true, absent: true })
    await React.act(async () => {
      resolveS9List({
        available: true,
        items: new Map([
          ['m-server-kept', { messageId: 'm-server-kept', rating: 'up', version: 2 }],
          ['m-deleted', { messageId: 'm-deleted', rating: 'up', version: 1 }],
        ]),
      })
      await new Promise(r => setTimeout(r, 20))
    })
    assert.equal(latest.items.get('m-server-kept')?.version, 2)
    assert.equal(latest.items.get('m-server-kept')?.rating, 'up')
    assert.equal(latest.items.has('m-deleted'), false)

    // 10. Uncommitted concurrent transition render must not overwrite liveRef before commit.
    let committedApi = null
    let triggerTransition = null
    let resolveSuspend = null
    const suspendPromise = new Promise((r) => { resolveSuspend = r })
    const s10Loader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
      submitSessionFeedbackRpc: async (_sid, mid, payload) => ({
        ok: true,
        item: { messageId: mid, rating: payload.rating, version: 1 },
      }),
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    }))
    function ConcurrentTransitionHarness() {
      const [cfg, setCfg] = React.useState({ sessionId: 's10-a', enabled: true, suspend: false })
      triggerTransition = next => React.startTransition(() => setCfg(next))
      const api = useSessionFeedbackState(cfg.sessionId, cfg.enabled, s10Loader)
      if (!cfg.suspend) committedApi = api
      if (cfg.suspend) throw suspendPromise
      return null
    }
    await React.act(async () => {
      root.render(React.createElement(React.Suspense, { fallback: null }, React.createElement(ConcurrentTransitionHarness)))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(committedApi.available, true)

    await React.act(async () => {
      triggerTransition({ sessionId: 's10-b', enabled: false, suspend: true })
    })
    let concurrentSubmitRes
    await React.act(async () => {
      concurrentSubmitRes = await committedApi.submit('m-concurrent', { rating: 'up' })
    })
    assert.equal(concurrentSubmitRes.ok, true)
    assert.equal(concurrentSubmitRes.item?.version, 1)
    resolveSuspend()

    // 11. Synchronous render-time reset: switching sessionId or flipping enabled=false must
    // return EMPTY_STATE on the commit render itself (before passive useEffect flushes).
    const renderSnapshots = []
    const s11Loader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: async sid => ({
        available: sid === 's11-a',
        items: sid === 's11-a'
          ? new Map([['m-s11', { messageId: 'm-s11', rating: 'up', version: 1 }]])
          : new Map(),
      }),
      submitSessionFeedbackRpc: async () => ({ ok: true, item: { messageId: 'm', rating: 'up', version: 1 } }),
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    }))
    function SyncResetHarness({ sessionId, enabled }) {
      const api = useSessionFeedbackState(sessionId, enabled, s11Loader)
      renderSnapshots.push({ sessionId, enabled, available: api.available, size: api.items.size })
      return null
    }
    await React.act(async () => {
      root.render(React.createElement(SyncResetHarness, { sessionId: 's11-a', enabled: true }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(renderSnapshots.at(-1).available, true)
    assert.equal(renderSnapshots.at(-1).size, 1)

    const beforeSwitchCount = renderSnapshots.length
    await React.act(async () => {
      root.render(React.createElement(SyncResetHarness, { sessionId: 's11-b', enabled: true }))
    })
    const firstSwitchRender = renderSnapshots[beforeSwitchCount]
    assert.equal(firstSwitchRender.sessionId, 's11-b')
    assert.equal(firstSwitchRender.available, false)
    assert.equal(firstSwitchRender.size, 0)

    // 12. Synchronous dispose before initial microtask must not invoke listSessionFeedbackRpc.
    let disposedListCalls = 0
    let disposedUpdates = 0
    const ctrlDisposed = createSessionFeedbackController('s12', () => {
      disposedUpdates += 1
    }, {
      listSessionFeedbackRpc: async () => {
        disposedListCalls += 1
        return { available: true, items: new Map() }
      },
      submitSessionFeedbackRpc: async () => ({ ok: true, item: { messageId: 'm', rating: 'up', version: 1 } }),
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    })
    ctrlDisposed.dispose()
    await new Promise(r => setTimeout(r, 20))
    assert.equal(disposedListCalls, 0)
    assert.equal(disposedUpdates, 0)

    // 13. Unmount cleanup in useLayoutEffect invalidates liveRef synchronously before passive
    // useEffect cleanup runs, blocking retained submit/retract calls from sibling/parent layout effects.
    let unmountRpcCalls = 0
    let retainedApi = null
    let unmountSubmitPromise = null
    let unmountRetractPromise = null
    const s13Loader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
      submitSessionFeedbackRpc: async (_sid, mid, payload) => {
        unmountRpcCalls += 1
        return { ok: true, item: { messageId: mid, rating: payload.rating, version: 1 } }
      },
      retractSessionFeedbackRpc: async () => {
        unmountRpcCalls += 1
        return { ok: true, absent: true }
      },
    }))
    function UnmountChild() {
      retainedApi = useSessionFeedbackState('s13', true, s13Loader)
      return null
    }
    function UnmountParent({ show }) {
      React.useLayoutEffect(() => {
        if (!show && retainedApi) {
          unmountSubmitPromise = retainedApi.submit('m-unmount', { rating: 'up' })
          unmountRetractPromise = retainedApi.retract('m-unmount')
        }
      }, [show])
      return show ? React.createElement(UnmountChild) : null
    }
    await React.act(async () => { root.render(React.createElement(UnmountParent, { show: true })) })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(retainedApi.available, true)
    await React.act(async () => { root.render(React.createElement(UnmountParent, { show: false })) })
    assert.deepEqual(await unmountSubmitPromise, { ok: false, stale: true })
    assert.deepEqual(await unmountRetractPromise, { ok: false, stale: true })
    assert.equal(unmountRpcCalls, 0)

    // 14. Custom RPC rejection with a known error code maps through feedbackErrorMessage,
    // a codeless rejection with a readable message preserves hostText(failure.message),
    // and empty/blank messages fall back to fallbackMessage.
    const mappedErrLoader = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
      submitSessionFeedbackRpc: (_sid, mid) => {
        if (mid === 'm-busy') return Promise.reject(Object.assign(new Error('raw busy error'), { code: 'session/agent-busy' }))
        if (mid === 'm-codeless') return Promise.reject(new Error('custom rpc detail'))
        if (mid === 'm-blank') return Promise.reject(new Error('   '))
        return Promise.reject(Object.assign(new Error(''), { code: 'rpc/empty' }))
      },
      retractSessionFeedbackRpc: () => Promise.reject(new Error('')),
    }))
    await React.act(async () => {
      root.render(React.createElement(Harness, { sessionId: 's14', enabled: true, loadController: mappedErrLoader }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    let busySubmit
    let emptyCodeSubmit
    let codelessSubmit
    let blankSubmit
    let emptyRetract
    await React.act(async () => {
      busySubmit = await latest.submit('m-busy', { rating: 'up' })
      emptyCodeSubmit = await latest.submit('m-empty', { rating: 'up' })
      codelessSubmit = await latest.submit('m-codeless', { rating: 'up' })
      blankSubmit = await latest.submit('m-blank', { rating: 'up' })
      emptyRetract = await latest.retract('m-empty')
    })
    assert.equal(busySubmit.ok, false)
    assert.equal(busySubmit.code, 'session/agent-busy')
    assert.equal(busySubmit.message, 'Session is busy. Try again shortly.')
    assert.equal(emptyCodeSubmit.ok, false)
    assert.equal(emptyCodeSubmit.code, 'rpc/empty')
    assert.equal(emptyCodeSubmit.message, 'Could not submit feedback')
    assert.equal(codelessSubmit.ok, false)
    assert.equal('code' in codelessSubmit, false)
    assert.equal(codelessSubmit.message, 'custom rpc detail')
    assert.equal(blankSubmit.ok, false)
    assert.equal('code' in blankSubmit, false)
    assert.equal(blankSubmit.message, 'Could not submit feedback')
    assert.equal(emptyRetract.ok, false)
    assert.equal('code' in emptyRetract, false)
    assert.equal(emptyRetract.message, 'Could not remove feedback')

    // 15. Changing only loadController (same sessionId and enabled=true) invalidates retained
    // old closures synchronously in useLayoutEffect before passive useEffect cleanup runs.
    const s15OldCalls = []
    const s15LoaderA = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
      submitSessionFeedbackRpc: async (sid, mid) => {
        s15OldCalls.push([sid, mid])
        return { ok: true, item: { messageId: mid, rating: 'up', version: 1 } }
      },
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    }))
    const s15LoaderB = wrapRpc(() => Promise.resolve({
      listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
      submitSessionFeedbackRpc: async (_sid, mid) => ({
        ok: true,
        item: { messageId: mid, rating: 'down', version: 1 },
      }),
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    }))
    let retainedOldLoaderSubmit = null
    let loaderSwapLayoutPromise = null
    function LoaderSwapHarness({ loadController }) {
      const api = useSessionFeedbackState('s15', true, loadController)
      latest = api
      if (loadController === s15LoaderA && !retainedOldLoaderSubmit) retainedOldLoaderSubmit = api.submit
      React.useLayoutEffect(() => {
        if (loadController === s15LoaderB && retainedOldLoaderSubmit && !loaderSwapLayoutPromise) {
          loaderSwapLayoutPromise = retainedOldLoaderSubmit('m-loader-swap', { rating: 'up' })
        }
      }, [loadController])
      return null
    }
    await React.act(async () => {
      root.render(React.createElement(LoaderSwapHarness, { loadController: s15LoaderA }))
    })
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })
    assert.equal(latest.available, true)
    await React.act(async () => {
      root.render(React.createElement(LoaderSwapHarness, { loadController: s15LoaderB }))
    })
    assert.deepEqual(await loaderSwapLayoutPromise, { ok: false, stale: true })
    assert.deepEqual(s15OldCalls, [])
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('classic-lazy loadClassicFeedbackState validates inside real createChunkLoader, busts cache even after resource-timing eviction, and recovers across retries', async () => {
  const { createSessionFeedbackController } = await import('../ui/src/classic-feedback-state.js')
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const classicLazySrc = readFileSync(resolve(repoDir, 'app/ui/src/lazy-client/classic-lazy.js'), 'utf8')
  assert.match(classicLazySrc, /classic-feedback-state missing createSessionFeedbackController/)

  const tmpDir = mkdtempSync(join(tmpdir(), 'classic-lazy-chunk-'))
  const chunkFile = join(tmpDir, 'classic-feedback-state-abc123.js')
  const chunkUrl = pathToFileURL(chunkFile).href
  const bundleFile = join(tmpDir, 'classic-lazy-bundle.mjs')
  const loadedUrls = []
  let resourceEntriesAvailable = true
  let resourceLookups = 0

  writeFileSync(join(tmpDir, 'package.json'), '{"type":"module"}\n')
  writeFileSync(chunkFile, `
    const state = globalThis.__feedbackChunkRealTest
    state.loadedUrls.push(import.meta.url)
    const call = state.loadedUrls.length
    if (call === 3) {
      throw new Error('transient chunk 2 failure')
    }
    export const createSessionFeedbackController = call === 4 ? state.factory : undefined
  `)

  const origGetEntriesByType = globalThis.performance.getEntriesByType
  const origTestState = globalThis.__feedbackChunkRealTest
  globalThis.__feedbackChunkRealTest = {
    loadedUrls,
    factory: (sid, onUpdate) => createSessionFeedbackController(sid, onUpdate, {
      listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
      submitSessionFeedbackRpc: async (_sid, mid, payload) => ({
        ok: true,
        item: { messageId: mid, rating: payload.rating, version: 1 },
      }),
      retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
    }),
  }

  // Provide the chunk URL in resource timing ONLY for the first lookup (inside createChunkLoader's
  // attempt-0 catch), then evict all resource timing entries so attempt 1+ must rely on lastFailedUrl.
  globalThis.performance.getEntriesByType = (type) => {
    if (type !== 'resource') return origGetEntriesByType.call(globalThis.performance, type)
    resourceLookups += 1
    if (!resourceEntriesAvailable) return []
    resourceEntriesAvailable = false
    return [{ name: chunkUrl }]
  }

  try {
    const reactUrl = import.meta.resolve('react')
    await build({
      stdin: {
        contents: `export { useSessionFeedback } from './app/ui/src/lazy-client/classic-lazy.js'`,
        resolveDir: repoDir,
        loader: 'js',
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      outfile: bundleFile,
      logLevel: 'silent',
      nodePaths: [`${appDir}/node_modules`],
      plugins: [{
        name: 'real-chunk-loader-integration',
        setup(bundler) {
          bundler.onResolve({ filter: /^react$/ }, () => ({ path: reactUrl, external: true }))
          bundler.onResolve({ filter: /(?:^|\/)classic-feedback-state\.js$/ }, () => ({ path: chunkUrl, external: true }))
          const otherLazyRe = /(?:^|\/)(?:classic-sidebar|classic-controls|classic-questions|classic-session-ui|classic-feedback|classic-goal-island|subagent-viewer|browser-computer-tool-views)\.js$/
          bundler.onResolve({ filter: otherLazyRe }, args => ({ path: args.path, namespace: 'stub-lazy' }))
          bundler.onLoad({ filter: /.*/, namespace: 'stub-lazy' }, () => ({ contents: 'export default {}', loader: 'js' }))
        },
      }],
    })

    const { useSessionFeedback } = await import(pathToFileURL(bundleFile).href)

    let latest = null
    function Harness() {
      latest = useSessionFeedback('s-malformed-real', true)
      return null
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await React.act(async () => { root.render(React.createElement(Harness)) })
      await React.act(async () => { await new Promise(r => setTimeout(r, 30)) })
      assert.deepEqual(loadedUrls, [
        chunkUrl,
        `${chunkUrl}?retry=1`,
      ])
      assert.ok(resourceLookups >= 1, 'createChunkLoader catch must consult performance resource timing on malformed attempt 0')
      assert.equal(latest.available, false)

      let submitRes
      await React.act(async () => {
        submitRes = await latest.submit('m-recover-real', { rating: 'up' })
        await new Promise(r => setTimeout(r, 30))
      })
      assert.deepEqual(loadedUrls, [
        chunkUrl,
        `${chunkUrl}?retry=1`,
        `${chunkUrl}?retry=2`,
        `${chunkUrl}?retry=3`,
      ])
      assert.equal(submitRes.ok, true)
      assert.equal(latest.available, true)
      assert.equal(latest.items.get('m-recover-real')?.version, 1)
    } finally {
      await React.act(async () => { root.unmount() })
      container.remove()
    }
  } finally {
    globalThis.performance.getEntriesByType = origGetEntriesByType
    if (origTestState === undefined) delete globalThis.__feedbackChunkRealTest
    else globalThis.__feedbackChunkRealTest = origTestState
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('useSessionFeedbackState exposes read-only EMPTY_STATE collections and reclaims settled controller queues', async () => {
  const { useSessionFeedbackState } = await import('../ui/src/classic-feedback-hook.js')
  const { createSessionFeedbackController } = await import('../ui/src/classic-feedback-state.js')
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  let latest = null
  function EmptyHarness() {
    latest = useSessionFeedbackState('', false, () => Promise.resolve({ createSessionFeedbackController }))
    return null
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => { root.render(React.createElement(EmptyHarness)) })
    assert.equal(latest.available, false)
    assert.ok(latest.items instanceof Map)
    assert.ok(latest.pendingIds instanceof Set)
    assert.equal(latest.items.size, 0)
    assert.equal(latest.pendingIds.size, 0)
    assert.throws(() => latest.items.set('m1', { rating: 'up' }), TypeError)
    assert.throws(() => latest.items.delete('m1'), TypeError)
    assert.throws(() => latest.items.clear(), TypeError)
    assert.throws(() => latest.pendingIds.add('m1'), TypeError)
    assert.throws(() => latest.pendingIds.delete('m1'), TypeError)
    assert.throws(() => latest.pendingIds.clear(), TypeError)
    assert.equal(latest.items.size, 0)
    assert.equal(latest.pendingIds.size, 0)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }

  // Verify createSessionFeedbackController deletes settled keys from its internal queues Map
  // when a task finishes as the tail, without breaking serialization for back-to-back mutations.
  const stateSrc = readFileSync(resolve(repoDir, 'app/ui/src/classic-feedback-state.js'), 'utf8')
  assert.match(stateSrc, /if\s*\(\s*queues\.get\(messageId\)\s*===\s*run\s*\)\s*queues\.delete\(messageId\)/)

  const order = []
  let releaseFirst
  const firstGate = new Promise((r) => { releaseFirst = r })
  const ctrl = createSessionFeedbackController('s-queue-cleanup', () => {}, {
    listSessionFeedbackRpc: async () => ({ available: true, items: new Map() }),
    submitSessionFeedbackRpc: async (_sid, mid, payload, current) => {
      order.push(`start:${mid}:${payload.rating}:${current?.version ?? 0}`)
      if (mid === 'm1' && payload.rating === 'up') await firstGate
      const version = (current?.version ?? 0) + 1
      order.push(`end:${mid}:${payload.rating}:${version}`)
      return { ok: true, item: { messageId: mid, rating: payload.rating, version } }
    },
    retractSessionFeedbackRpc: async () => ({ ok: true, absent: true }),
  })
  const p1 = ctrl.submit('m1', { rating: 'up' })
  const p2 = ctrl.submit('m1', { rating: 'down' })
  const pOther = ctrl.submit('m2', { rating: 'up' })
  assert.equal((await pOther).ok, true)
  releaseFirst()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(r2.item.version, 2)
  assert.ok(order.indexOf('end:m1:up:1') < order.indexOf('start:m1:down:1'))
  // Subsequent submit on the same messageId after queue eviction still works cleanly.
  const r3 = await ctrl.submit('m1', { rating: 'up' })
  assert.equal(r3.ok, true)
  assert.equal(r3.item.version, 3)
  ctrl.dispose()
  assert.deepEqual(await ctrl.submit('m1', { rating: 'down' }), { ok: false, stale: true })
})

