import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  collectDeclaredExports,
  collectImportsFromAst,
  countIdentifierUses,
  findDeadExports,
} from '../scripts/check-dead-exports.mjs'
import { parseModule } from '../scripts/lib/acorn.mjs'

const THIS_FILE = fileURLToPath(import.meta.url)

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

test('collectImportsFromAst ignores comments and ordinary strings containing import/export text', () => {
  const ast = parseModule(`
    // import { fakeCommentImport } from '../src/shared/semver.js'
    /* export { fakeBlockExport } from '../src/shared/semver.js' */
    const doc = "import { fakeStringImport } from '../src/shared/semver.js'"
    import { parseSemver } from '../src/shared/semver.js'
    export const ok = Boolean(doc && parseSemver)
  `, 'fixture.js')

  const collected = new Map()
  collectImportsFromAst(ast, THIS_FILE, new Map(), (target, name) => {
    let set = collected.get(target)
    if (!set) {
      set = new Set()
      collected.set(target, set)
    }
    set.add(name)
  })

  const importedNames = [...collected.values()].flatMap(set => [...set])
  assert.deepEqual(importedNames, ['parseSemver'])
})

test('findDeadExports reports zero dead exports in the repository', () => {
  assert.deepEqual(findDeadExports(), [])
})
