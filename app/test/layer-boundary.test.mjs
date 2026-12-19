// Layer-boundary guard for the desktop renderer (`app/ui/src/**`).
// Forbids static and string-literal dynamic relative imports from `app/ui/src/`
// into host (`ds-bot/src/host/`) or Electron main-process (`app/src/`) modules.
// Shared pure logic belongs in `ds-bot/src/shared/`.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { extractRelativeImports } from '../../ds-bot/scripts/host-cycles.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const PLUGIN_ROOT = join(REPO_ROOT, 'ds-bot')
const APP_UI_SRC = join(REPO_ROOT, 'app', 'ui', 'src')

const FORBIDDEN_PREFIXES = [
  'ds-bot/src/host/',
  'app/src/',
]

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
  for (const spec of extractRelativeImports(source, PLUGIN_ROOT, { includeDynamic: true })) {
    const cleanSpec = spec.split(/[?#]/, 1)[0]
    const targetAbs = resolve(dirname(fileAbs), cleanSpec)
    const targetRel = relative(REPO_ROOT, targetAbs).replaceAll('\\', '/')
    if (FORBIDDEN_PREFIXES.some(prefix => targetRel.startsWith(prefix))) {
      violations.push(`${fromRel} -> ${targetRel} (specifier: ${spec})`)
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

test('layer-boundary guard catches synthetic host and Electron main imports', () => {
  const fakeUiFile = join(APP_UI_SRC, 'synthetic-view.js')
  const source = `
    import { classify } from '../../../ds-bot/src/host/computer/catalog.js'
    import { resolveLocale } from '../../src/locale-match.mjs'
    export async function lazy() {
      return await import('../../src/updates.mjs')
    }
    export { classify, resolveLocale }
  `
  const violations = findLayerViolations(fakeUiFile, source)
  assert.equal(violations.length, 3)
  assert.ok(violations.some(v => v.includes('ds-bot/src/host/computer/catalog.js')))
  assert.ok(violations.some(v => v.includes('app/src/locale-match.mjs')))
  assert.ok(violations.some(v => v.includes('app/src/updates.mjs')))
})
