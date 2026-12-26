import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  SRC_EXTS,
  collectDeclaredExports,
  collectImportsFromAst,
  countIdentifierUses,
  isDirectExecution,
  parseSourceToAst,
  propagateExportAll,
  stripCommentsForRegex,
} from '../scripts/check-dead-exports.mjs'
import { parseModule } from '../scripts/lib/acorn.mjs'

const THIS_FILE = fileURLToPath(import.meta.url)
const PLUGIN_DIR = resolve(dirname(THIS_FILE), '..')
const SCRIPT_PATH = resolve(PLUGIN_DIR, 'scripts', 'check-dead-exports.mjs')

function collectNames(ast, file = THIS_FILE) {
  const collected = new Map()
  collectImportsFromAst(ast, file, new Map(), (target, name) => {
    let set = collected.get(target)
    if (!set) {
      set = new Set()
      collected.set(target, set)
    }
    set.add(name)
  })
  return collected
}

test('collectDeclaredExports covers direct, declare-then-export, re-export, and destructured exports', () => {
  const ast = parseModule(`
    import { importedFn } from './dep.js'
    export function directFn() {}
    function laterFn() {}
    export { laterFn }
    export { importedFn as aliasedImport }
    export { remoteSym } from './remote.js'
    export const { objA, objB: renamedB, objC = 1, ...objRest } = sourceObj
    export const [arrFirst, , [arrNested], ...arrRest] = sourceArr
  `, 'fixture.js')

  const exports = collectDeclaredExports(ast)
  assert.deepEqual(exports, [
    { exported: 'directFn', local: 'directFn', reexport: false },
    { exported: 'laterFn', local: 'laterFn', reexport: false },
    { exported: 'aliasedImport', local: 'importedFn', reexport: true },
    { exported: 'remoteSym', local: 'remoteSym', reexport: true },
    { exported: 'objA', local: 'objA', reexport: false },
    { exported: 'renamedB', local: 'renamedB', reexport: false },
    { exported: 'objC', local: 'objC', reexport: false },
    { exported: 'objRest', local: 'objRest', reexport: false },
    { exported: 'arrFirst', local: 'arrFirst', reexport: false },
    { exported: 'arrNested', local: 'arrNested', reexport: false },
    { exported: 'arrRest', local: 'arrRest', reexport: false },
  ])
})

test('countIdentifierUses excludes declaration, import, and export-specifier binding sites', () => {
  const ast = parseModule(`
    import { fromImport } from './dep.js'
    function unusedDeclared() {}
    export { unusedDeclared, fromImport as reexported }
    export function usedInternal() { return 1 }
    export const { unusedDestructured, usedDestructured } = make()
    const caller = () => usedInternal() + usedDestructured
    export { caller }
  `, 'fixture.js')

  const counts = countIdentifierUses(ast, new Set([
    'unusedDeclared',
    'fromImport',
    'usedInternal',
    'unusedDestructured',
    'usedDestructured',
    'caller',
  ]))

  assert.equal(counts.get('unusedDeclared'), 0)
  assert.equal(counts.get('fromImport'), 0)
  assert.equal(counts.get('unusedDestructured'), 0)
  assert.equal(counts.get('caller'), 0)
  assert.equal(counts.get('usedInternal'), 1)
  assert.equal(counts.get('usedDestructured'), 1)
})

test('countIdentifierUses excludes FunctionExpression, ArrowFunctionExpression, CatchClause, and shadowed bindings', () => {
  const ast = parseModule(`
    export function status() {}
    export function err() {}
    export function localVar() {}
    export function loopVar() {}
    export function namedFn() {}
    export function hoistedVar() {}
    export function labelName() {}
    export function usedOutside() {}

    const arrow = (status, other = status) => status + other
    const fnExpr = function namedFn(status) { return namedFn(status) }
    try {
      arrow(1)
    } catch (err) {
      fnExpr(err)
    }
    function blockScope() {
      const localVar = 42
      for (const loopVar of [1, 2]) {
        if (loopVar > 0) {
          var hoistedVar = localVar
        }
      }
      labelName: for (let i = 0; i < 1; i++) {
        break labelName
      }
      return hoistedVar
    }
    function outerUse() {
      {
        const usedOutside = 1
        void usedOutside
      }
      return usedOutside()
    }
    export { blockScope, outerUse }
  `, 'fixture.js')

  const counts = countIdentifierUses(ast, new Set([
    'status',
    'err',
    'localVar',
    'loopVar',
    'namedFn',
    'hoistedVar',
    'labelName',
    'usedOutside',
  ]))

  assert.equal(counts.get('status'), 0)
  assert.equal(counts.get('err'), 0)
  assert.equal(counts.get('localVar'), 0)
  assert.equal(counts.get('loopVar'), 0)
  assert.equal(counts.get('namedFn'), 0)
  assert.equal(counts.get('hoistedVar'), 0)
  assert.equal(counts.get('labelName'), 0)
  assert.equal(counts.get('usedOutside'), 1)
})

test('collectImportsFromAst ignores comments and ordinary strings containing import/export text', () => {
  const ast = parseModule(`
    // import { fakeCommentImport } from '../src/shared/semver.js'
    /* export { fakeBlockExport } from '../src/shared/semver.js' */
    const doc = "import { fakeStringImport } from '../src/shared/semver.js'"
    import { parseSemver } from '../src/shared/semver.js'
    export const ok = Boolean(doc && parseSemver)
  `, 'fixture.js')

  const collected = collectNames(ast)
  const importedNames = [...collected.values()].flatMap(set => [...set])
  assert.deepEqual(importedNames, ['parseSemver'])
})

test('collectImportsFromAst recognizes cross-file esbuild helper snippets without same-file stdin', () => {
  const ast = parseModule(`
    import { loadBundle } from './external-helper.js'
    const code = await loadBundle("export { parseSemver } from '../src/shared/semver.js'")
    const joined = await loadBundle([
      "import { compareSemver } from '../src/shared/semver.js'",
      'export { compareSemver }',
    ].join('\\n'))
    export const ok = Boolean(code && joined)
  `, 'fixture.js')

  const collected = collectNames(ast)
  const semverPath = resolve(PLUGIN_DIR, 'src', 'shared', 'semver.js')
  assert.deepEqual([...(collected.get(semverPath) ?? [])].sort(), ['compareSemver', 'parseSemver'])
})

test('collectImportsFromAst ignores non-bundler calls and non-ESM prose arguments', () => {
  const ast = parseModule(`
    import { helper } from './external-helper.js'
    console.log("export { parseSemver } from '../src/shared/semver.js'")
    assert.equal(src, "import { parseSemver } from '../src/shared/semver.js'")
    parseModule("import { parseSemver } from '../src/shared/semver.js'", 'fixture.js')
    helper("please import this item from '../src/shared/semver.js' later")
  `, 'fixture.js')

  const collected = collectNames(ast)
  const semverPath = resolve(PLUGIN_DIR, 'src', 'shared', 'semver.js')
  assert.equal(collected.get(semverPath), undefined)
})

test('collectImportsFromAst resolves generic parameterized entryPoints and stdin template helpers', () => {
  const ast = parseModule(`
    async function customEntryLoader(entry) {
      return build({
        entryPoints: [fileURLToPath(new URL(\`../src/shared/\${entry}\`, import.meta.url))],
      })
    }
    async function customStdinLoader(name) {
      return build({
        stdin: { contents: \`export * from '../src/shared/\${name}'\` },
      })
    }
    await customEntryLoader('semver.js')
    await customStdinLoader('failure-reason.js')
  `, 'fixture.js')

  const collected = collectNames(ast)
  assert.deepEqual([...(collected.get(resolve(PLUGIN_DIR, 'src', 'shared', 'semver.js')) ?? [])], ['*'])
  assert.deepEqual([...(collected.get(resolve(PLUGIN_DIR, 'src', 'shared', 'failure-reason.js')) ?? [])], ['*'])
})

test('collectImportsFromAst resolves stdin.contents variables, interpolated templates, array joins, and entryPoints variables', () => {
  const ast = parseModule(`
    const SHARED_DIR = '../src/shared'
    const entryCode = \`
      export { parseSemver } from '\${SHARED_DIR}/semver.js'
    \`
    const lines = [
      "export { compareSemver } from '" + SHARED_DIR + "/semver.js'",
    ]
    const joinedCode = lines.join('\\n')
    const entryPath = \`\${SHARED_DIR}/failure-reason.js\`

    await build({
      stdin: { contents: entryCode, loader: 'js' },
      entryPoints: [entryPath],
    })

    async function scopedTest() {
      const localEntry = "export { formatFailureReason } from '../src/shared/failure-reason.js'"
      await loadBundle(joinedCode)
      await build({ stdin: { contents: localEntry } })
    }
    export { scopedTest }
  `, 'fixture.js')

  const collected = collectNames(ast)
  const semverPath = resolve(PLUGIN_DIR, 'src', 'shared', 'semver.js')
  const failurePath = resolve(PLUGIN_DIR, 'src', 'shared', 'failure-reason.js')
  assert.deepEqual([...(collected.get(semverPath) ?? [])].sort(), ['compareSemver', 'parseSemver'])
  assert.deepEqual([...(collected.get(failurePath) ?? [])].sort(), ['*', 'formatFailureReason'])
})

test('SRC_EXTS covers all AST-supported source extensions and extracts exports from TS/TSX/JSX', () => {
  assert.deepEqual(SRC_EXTS, ['.js', '.mjs', '.jsx', '.ts', '.tsx'])
  const tsAst = parseSourceToAst(`
    export const usedConst: number = 1
    export function deadTsFn(x: number): number { return x + usedConst }
  `, 'fixture.ts')
  assert.ok(tsAst)
  assert.deepEqual(collectDeclaredExports(tsAst), [
    { exported: 'usedConst', local: 'usedConst', reexport: false },
    { exported: 'deadTsFn', local: 'deadTsFn', reexport: false },
  ])
  const counts = countIdentifierUses(tsAst, new Set(['usedConst', 'deadTsFn']))
  assert.equal(counts.get('usedConst'), 1)
  assert.equal(counts.get('deadTsFn'), 0)
})

test('parseSourceToAst parses TSX files via esbuild and ignores comments and strings', () => {
  const tsx = `
    // import { fakeComment } from '../src/shared/semver.js'
    const sample = "/* not a comment */ import { fakeStr } from '../src/shared/semver.js'"
    import { parseSemver } from '../src/shared/semver.js'
    export const View = (props: { label: string }) => <span>{props.label}{String(parseSemver)}{sample}</span>
  `
  const ast = parseSourceToAst(tsx, 'fixture.tsx')
  assert.ok(ast)
  const collected = collectNames(ast)
  const semverPath = resolve(PLUGIN_DIR, 'src', 'shared', 'semver.js')
  assert.deepEqual([...(collected.get(semverPath) ?? [])], ['parseSemver'])
})

test('stripCommentsForRegex preserves /* and // inside string literals', () => {
  const input = [
    'const glob = "src/**/*.js" /* real block comment */',
    'const url = "https://example.com/a/b" // real line comment',
    "const open = '/* not a comment'",
    'import { parseSemver } from "../src/shared/semver.js"',
  ].join('\n')
  const stripped = stripCommentsForRegex(input)
  assert.match(stripped, /"src\/\*\*\/\*\.js"/)
  assert.match(stripped, /"https:\/\/example\.com\/a\/b"/)
  assert.match(stripped, /'\/\* not a comment'/)
  assert.doesNotMatch(stripped, /real block comment/)
  assert.doesNotMatch(stripped, /real line comment/)
  assert.match(stripped, /import \{ parseSemver \}/)
})

test('isDirectExecution handles relative paths, absolute paths, and missing argv[1]', () => {
  const scriptUrl = pathToFileURL(SCRIPT_PATH).href
  const relPath = relative(process.cwd(), SCRIPT_PATH)
  assert.equal(isDirectExecution(SCRIPT_PATH, scriptUrl), true)
  assert.equal(isDirectExecution(relPath, scriptUrl), true)
  assert.equal(isDirectExecution(undefined, scriptUrl), false)
  assert.equal(isDirectExecution(THIS_FILE, scriptUrl), false)
})

test('collectImportsFromAst tracks namespace member accesses, destructuring, and const namespace arrays without wildcard skipping', () => {
  const ast = parseModule(`
    import * as semver from '../src/shared/semver.js'
    import * as failure from '../src/shared/failure-reason.js'
    import * as mentions from '../src/shared/mentions.js'

    const { parseSemver: parse } = semver
    const cmp = semver['compareSemver']
    const MODULES = [failure, mentions]
    for (const mod of MODULES) mod.install(rt)

    function shadowed(semver) {
      return Object.keys(semver)
    }
    export const ok = Boolean(parse && cmp && shadowed)
  `, 'fixture.js')

  const collected = collectNames(ast)
  assert.deepEqual([...(collected.get(resolve(PLUGIN_DIR, 'src', 'shared', 'semver.js')) ?? [])].sort(), ['compareSemver', 'parseSemver'])
  assert.deepEqual([...(collected.get(resolve(PLUGIN_DIR, 'src', 'shared', 'failure-reason.js')) ?? [])], ['install'])
  assert.deepEqual([...(collected.get(resolve(PLUGIN_DIR, 'src', 'shared', 'mentions.js')) ?? [])], ['install'])
})

test('collectImportsFromAst conservatively falls back to wildcard when a namespace or namespace array escapes', () => {
  const ast = parseModule(`
    import * as semver from '../src/shared/semver.js'
    import * as failure from '../src/shared/failure-reason.js'
    import * as mentions from '../src/shared/mentions.js'
    import * as characters from '../src/shared/characters.js'

    const keys = Object.keys(semver)
    const { formatFailureReason, ...rest } = failure
    const ARR = [mentions]
    export const EXPORTED_ARR = [characters]
    console.log(keys, formatFailureReason, rest, ARR)
  `, 'fixture.js')

  const collected = collectNames(ast)
  assert.equal(collected.get(resolve(PLUGIN_DIR, 'src', 'shared', 'semver.js'))?.has('*'), true)
  assert.equal(collected.get(resolve(PLUGIN_DIR, 'src', 'shared', 'failure-reason.js'))?.has('*'), true)
  assert.equal(collected.get(resolve(PLUGIN_DIR, 'src', 'shared', 'mentions.js'))?.has('*'), true)
  assert.equal(collected.get(resolve(PLUGIN_DIR, 'src', 'shared', 'characters.js'))?.has('*'), true)
})

test('propagateExportAll forwards only specifically imported names through internal src barrels', () => {
  const barrel = resolve(PLUGIN_DIR, 'src', 'client', 'icons.js')
  const leaf = resolve(PLUGIN_DIR, 'src', 'client', 'icons-more.js')
  const ast = parseModule(`export * from './icons-more.js'`, barrel)

  const importedFrom = new Map([[barrel, new Set(['ResetIcon', 'GearIcon'])]])
  const exportAllEdges = new Map()
  collectImportsFromAst(
    ast,
    barrel,
    new Map(),
    (target, name) => {
      let set = importedFrom.get(target)
      if (!set) {
        set = new Set()
        importedFrom.set(target, set)
      }
      set.add(name)
    },
    null,
    (fromFile, toFile) => {
      let set = exportAllEdges.get(fromFile)
      if (!set) {
        set = new Set()
        exportAllEdges.set(fromFile, set)
      }
      set.add(toFile)
    },
  )

  assert.equal(importedFrom.get(leaf), undefined)
  propagateExportAll(exportAllEdges, importedFrom)
  assert.deepEqual([...(importedFrom.get(leaf) ?? [])].sort(), ['GearIcon', 'ResetIcon'])
})

test('findDeadExports reports zero dead exports in ds-bot/src (CLI via relative path)', () => {
  // Running the CLI via a relative path exercises both isDirectExecution()
  // and findDeadExports() without scanning the entire repository twice.
  execFileSync(process.execPath, ['scripts/check-dead-exports.mjs'], {
    cwd: PLUGIN_DIR,
    stdio: 'pipe',
  })
})
