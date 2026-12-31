// Layer-boundary guard for the desktop renderer (`app/ui/src/**`).
// Forbids static and string-literal dynamic imports (relative or package-style)
// from `app/ui/src/` into host (`ds-bot/src/host/`, host-only `ds-bot/*` subpaths)
// or Electron main-process (`app/src/`) modules.
// Shared pure logic belongs in `ds-bot/src/shared/`.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { parseModule, walkAst } from '../../ds-bot/scripts/lib/acorn.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const APP_UI_SRC = join(REPO_ROOT, 'app', 'ui', 'src')

function extractImportSpecifiers(source, file) {
  const ast = parseModule(source, file)
  const specifiers = new Set()
  const add = (spec) => {
    if (typeof spec === 'string' && spec.length > 0) {
      specifiers.add(spec)
    }
  }
  for (const node of ast.body) {
    if (
      (node.type === 'ImportDeclaration'
        || node.type === 'ExportAllDeclaration'
        || (node.type === 'ExportNamedDeclaration' && node.source !== null))
      && node.source?.type === 'Literal'
    ) {
      add(node.source.value)
    }
  }
  walkAst(ast, (node) => {
    if (node.type === 'ImportExpression' && node.source?.type === 'Literal') {
      add(node.source.value)
    }
  })
  return [...specifiers]
}

const FORBIDDEN_RELATIVE_PREFIXES = [
  'ds-bot/src/host/',
  'app/node_modules/ds-bot/src/host/',
  'app/src/',
]

const FORBIDDEN_BARE_PREFIXES = [
  'ds-bot/src/host/',
]

const RENDERER_SAFE_EXPORT_TARGETS = new Set([
  './client.js',
  './package.json',
])

const RENDERER_SAFE_EXPORT_PREFIXES = [
  './src/client/',
  './src/shared/',
  './src/deep-view/',
  './src/office/',
]

function collectExportTargets(entry, out = []) {
  if (typeof entry === 'string') {
    out.push(entry)
  } else if (entry && typeof entry === 'object') {
    for (const value of Object.values(entry)) collectExportTargets(value, out)
  }
  return out
}

function isRendererSafeExportTarget(target) {
  return RENDERER_SAFE_EXPORT_TARGETS.has(target)
    || RENDERER_SAFE_EXPORT_PREFIXES.some(prefix => target.startsWith(prefix))
}

// Derive forbidden bare `ds-bot` specifiers and relative host-entrypoint target paths
// from `ds-bot/package.json` `exports` so newly added host-only entrypoints (e.g.
// `ds-bot/process-identity`, `ds-bot`, `ds-bot/web-search`, `ds-bot/plugin.js`) are
// blocked automatically for both bare and relative imports without a manual list.
function loadForbiddenDsBotExports() {
  const pkgPath = join(REPO_ROOT, 'ds-bot', 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const bare = new Set()
  const relativeExact = new Set([
    'ds-bot/index.js',
    'ds-bot/index',
    'app/node_modules/ds-bot/index.js',
    'app/node_modules/ds-bot/index',
  ])
  for (const [subpath, targetEntry] of Object.entries(pkg.exports ?? {})) {
    const targets = collectExportTargets(targetEntry)
    const unsafeTargets = targets.filter(t => !isRendererSafeExportTarget(t))
    if (unsafeTargets.length > 0) {
      const bareSpec = subpath === '.' ? 'ds-bot' : `ds-bot/${subpath.replace(/^\.\//, '')}`
      bare.add(bareSpec)
      for (const target of unsafeTargets) {
        const relTarget = target.replace(/^\.\//, '')
        const withoutExt = relTarget.replace(/\.(m?js)$/, '')
        for (const base of ['ds-bot', 'app/node_modules/ds-bot']) {
          relativeExact.add(`${base}/${relTarget}`)
          if (withoutExt !== relTarget) relativeExact.add(`${base}/${withoutExt}`)
        }
      }
    }
  }
  return { bare, relativeExact }
}

const {
  bare: FORBIDDEN_BARE_EXACT,
  relativeExact: FORBIDDEN_RELATIVE_EXACT,
} = loadForbiddenDsBotExports()

function listJsFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listJsFiles(full))
    else if (entry.isFile() && /\.(m?js)$/.test(entry.name)) out.push(full)
  }
  return out
}

function findLayerViolations(fileAbs, source) {
  const fromRel = relative(REPO_ROOT, fileAbs).replaceAll('\\', '/')
  const violations = []
  for (const spec of extractImportSpecifiers(source, fromRel)) {
    const cleanSpec = spec.split(/[?#]/, 1)[0]
    if (cleanSpec.startsWith('./') || cleanSpec.startsWith('../')) {
      const targetAbs = resolve(dirname(fileAbs), cleanSpec)
      const targetRel = relative(REPO_ROOT, targetAbs).replaceAll('\\', '/')
      if (
        FORBIDDEN_RELATIVE_EXACT.has(targetRel)
        || FORBIDDEN_RELATIVE_PREFIXES.some(prefix => targetRel.startsWith(prefix))
      ) {
        violations.push(`${fromRel} -> ${targetRel} (specifier: ${spec})`)
      }
      continue
    }
    if (
      FORBIDDEN_BARE_EXACT.has(cleanSpec)
      || FORBIDDEN_BARE_PREFIXES.some(prefix => cleanSpec.startsWith(prefix))
    ) {
      violations.push(`${fromRel} -> ${cleanSpec} (specifier: ${spec})`)
    }
  }
  return violations
}

test('app/ui/src never imports from ds-bot/src/host/ or app/src/', () => {
  const files = listJsFiles(APP_UI_SRC)
  assert.ok(files.length > 0, 'expected JS/MJS files under app/ui/src')
  const violations = []
  for (const file of files) {
    violations.push(...findLayerViolations(file, readFileSync(file, 'utf8')))
  }
  assert.deepEqual(
    violations,
    [],
    `Forbidden cross-layer imports from app/ui/src/ into ds-bot/src/host/ or app/src/ (move shared logic into ds-bot/src/shared/):\n${violations.map(v => `  - ${v}`).join('\n')}`,
  )
})

test('layer-boundary guard catches synthetic relative, node_modules, and bare host/main imports', () => {
  const fakeUiFile = join(APP_UI_SRC, 'synthetic-view.js')
  const source = `
    import { classify } from '../../../ds-bot/src/host/computer/catalog.js'
    import { hostViaNodeModules } from '../../node_modules/ds-bot/src/host/computer/catalog.js'
    import { rootPlugin } from '../../../ds-bot/plugin.js'
    import { rootWebSearch } from '../../../ds-bot/web-search.js'
    import { rootPluginViaNodeModules } from '../../node_modules/ds-bot/plugin.js'
    import { hostBarePath } from 'ds-bot/src/host/constants.js'
    import { installH2IdleGuard } from 'ds-bot/h2-idle-guard'
    import { readProcessIdentity } from 'ds-bot/process-identity'
    import { apply as applyHostPlugin } from 'ds-bot'
    import { searchProvider } from 'ds-bot/web-search'
    import { fetchProvider } from 'ds-bot/web-fetch'
    import { codeMode } from 'ds-bot/code-mode'
    import { coreHelper } from 'ds-bot/deep-view/core'
    import { resolveLocale as sharedLocale } from 'ds-bot/locale-match'
    import { resolveLocale } from '../../src/locale-match.mjs'
    export async function lazy() {
      return await import('../../src/updates.mjs')
    }
    export {
      classify,
      hostViaNodeModules,
      rootPlugin,
      rootWebSearch,
      rootPluginViaNodeModules,
      hostBarePath,
      installH2IdleGuard,
      readProcessIdentity,
      applyHostPlugin,
      searchProvider,
      fetchProvider,
      codeMode,
      coreHelper,
      sharedLocale,
      resolveLocale,
    }
  `
  const violations = findLayerViolations(fakeUiFile, source)
  assert.equal(violations.length, 14)
  assert.ok(violations.some(v => v.includes('ds-bot/src/host/computer/catalog.js')))
  assert.ok(violations.some(v => v.includes('app/node_modules/ds-bot/src/host/computer/catalog.js')))
  assert.ok(violations.some(v => v.includes('-> ds-bot/plugin.js (specifier: ../../../ds-bot/plugin.js)')))
  assert.ok(violations.some(v => v.includes('-> ds-bot/web-search.js (specifier: ../../../ds-bot/web-search.js)')))
  assert.ok(violations.some(v => v.includes('-> app/node_modules/ds-bot/plugin.js (specifier: ../../node_modules/ds-bot/plugin.js)')))
  assert.ok(violations.some(v => v.includes('ds-bot/src/host/constants.js')))
  assert.ok(violations.some(v => v.includes('ds-bot/h2-idle-guard')))
  assert.ok(violations.some(v => v.includes('ds-bot/process-identity')))
  assert.ok(violations.some(v => v.includes('-> ds-bot (specifier: ds-bot)')))
  assert.ok(violations.some(v => v.includes('ds-bot/web-search')))
  assert.ok(violations.some(v => v.includes('ds-bot/web-fetch')))
  assert.ok(violations.some(v => v.includes('ds-bot/code-mode')))
  assert.ok(violations.some(v => v.includes('app/src/locale-match.mjs')))
  assert.ok(violations.some(v => v.includes('app/src/updates.mjs')))
  assert.ok(!violations.some(v => v.includes('ds-bot/deep-view/core')))
  assert.ok(!violations.some(v => v.includes('ds-bot/locale-match')))
})
