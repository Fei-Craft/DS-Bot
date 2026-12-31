// Mobile module graph & layer-boundary guard, enforced on the real TypeScript AST:
//
// 1. Zero runtime import cycles across `mobile/src/**/*.{ts,tsx,mts,js,jsx,mjs}`.
// 2. Zero full (runtime + type-level) import cycles across `mobile/src/**/*.{ts,tsx,mts,js,jsx,mjs}`.
// 3. Zero upward imports (runtime or type-only) from `mobile/src/team/` into `mobile/src/screens/`.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const MOBILE_SRC = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs']
const TEST_FILE_PATTERN = /\.test\.(?:[cm]?[jt]sx?)$/
const RESOLVE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.ios.ts',
  '.ios.tsx',
  '.android.ts',
  '.android.tsx',
  '.native.ts',
  '.native.tsx',
  '.web.ts',
  '.web.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.ios.js',
  '.ios.jsx',
  '.android.js',
  '.android.jsx',
  '.native.js',
  '.native.jsx',
  '.web.js',
  '.web.jsx',
]

interface ImportEdge {
  specifier: string
  typeOnly: boolean
  line: number
}

interface Cycle {
  members: string[]
  path: string[]
}

function toPosix(p: string): string {
  return p.replaceAll('\\', '/')
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkSourceFiles(full, out)
      continue
    }
    if (
      SOURCE_EXTENSIONS.some(ext => entry.name.endsWith(ext))
      && !TEST_FILE_PATTERN.test(entry.name)
      && !entry.name.endsWith('.d.ts')
      && !entry.name.endsWith('.d.mts')
    ) {
      out.push(full)
    }
  }
  return out
}

function isTypeOnlyImport(decl: ts.ImportDeclaration): boolean {
  const clause = decl.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name) return false
  if (!clause.namedBindings) return false
  if (ts.isNamespaceImport(clause.namedBindings)) return false
  return clause.namedBindings.elements.length > 0
    && clause.namedBindings.elements.every(el => el.isTypeOnly)
}

function isTypeOnlyExport(decl: ts.ExportDeclaration): boolean {
  if (decl.isTypeOnly) return true
  if (decl.exportClause && ts.isNamedExports(decl.exportClause)) {
    return decl.exportClause.elements.length > 0
      && decl.exportClause.elements.every(el => el.isTypeOnly)
  }
  return false
}

function scriptKindForFile(fileName: string): ts.ScriptKind {
  if (fileName.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (fileName.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (fileName.endsWith('.js') || fileName.endsWith('.mjs')) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

export function extractRelativeTsImports(sourceText: string, fileName = 'synthetic.ts'): ImportEdge[] {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(fileName),
  )
  const edges: ImportEdge[] = []
  const add = (node: ts.Node, specifier: string, typeOnly: boolean) => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    edges.push({ specifier, typeOnly, line: line + 1 })
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node, node.moduleSpecifier.text, isTypeOnlyImport(node))
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node, node.moduleSpecifier.text, isTypeOnlyExport(node))
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length >= 1
      && ts.isStringLiteral(node.arguments[0])
    ) {
      add(node, node.arguments[0].text, false)
    } else if (
      ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteral(node.argument.literal)
    ) {
      add(node, node.argument.literal.text, true)
    }
    node.forEachChild(visit)
  }
  visit(sf)
  return edges
}

function resolveRelativeTsModule(fromAbs: string, specifier: string): string[] {
  const stripped = specifier.split(/[?#]/, 1)[0]
  const base = resolve(dirname(fromAbs), stripped)
  if (existsSync(base) && statSync(base).isFile()) return [base]

  const matched: string[] = []
  const addIfFile = (candidate: string) => {
    if (existsSync(candidate) && statSync(candidate).isFile() && !matched.includes(candidate)) {
      matched.push(candidate)
    }
  }

  if (base.endsWith('.js')) {
    const stem = base.slice(0, -3)
    for (const ext of ['.ts', '.tsx', '.ios.ts', '.ios.tsx', '.android.ts', '.android.tsx', '.native.ts', '.native.tsx', '.web.ts', '.web.tsx']) {
      addIfFile(`${stem}${ext}`)
    }
    if (matched.length > 0) return matched
  } else if (base.endsWith('.jsx')) {
    const stem = base.slice(0, -4)
    for (const ext of ['.tsx', '.ios.tsx', '.android.tsx', '.native.tsx', '.web.tsx']) {
      addIfFile(`${stem}${ext}`)
    }
    if (matched.length > 0) return matched
  } else if (base.endsWith('.mjs')) {
    addIfFile(`${base.slice(0, -4)}.mts`)
    if (matched.length > 0) return matched
  }

  for (const ext of RESOLVE_EXTENSIONS) {
    addIfFile(`${base}${ext}`)
  }
  if (matched.length > 0) return matched

  for (const ext of RESOLVE_EXTENSIONS) {
    addIfFile(join(base, `index${ext}`))
  }
  return matched
}

function findShortestCyclePath(start: string, memberSet: Set<string>, adj: Map<string, string[]>): string[] {
  const queue: string[] = []
  const parent = new Map<string, string>()
  for (const next of adj.get(start) ?? []) {
    if (!memberSet.has(next)) continue
    if (next === start) return [start, start]
    if (!parent.has(next)) {
      parent.set(next, start)
      queue.push(next)
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    for (const next of adj.get(cur) ?? []) {
      if (!memberSet.has(next)) continue
      if (next === start) {
        const path = [start]
        let step = cur
        while (step !== start) {
          path.push(step)
          step = parent.get(step)!
        }
        path.push(start)
        path.reverse()
        return path
      }
      if (!parent.has(next)) {
        parent.set(next, cur)
        queue.push(next)
      }
    }
  }
  return [...memberSet].sort((a, b) => a.localeCompare(b))
}

export function findCycles(graph: Map<string, Iterable<string>> | Record<string, Iterable<string>>): Cycle[] {
  const entries = graph instanceof Map ? [...graph.entries()] : Object.entries(graph)
  const nodeSet = new Set<string>()
  const materialized = new Map<string, string[]>()
  for (const [node, targets] of entries) {
    nodeSet.add(node)
    const unique = [...new Set(targets)].sort((a, b) => a.localeCompare(b))
    materialized.set(node, unique)
    for (const t of unique) nodeSet.add(t)
  }
  const nodes = [...nodeSet].sort((a, b) => a.localeCompare(b))
  const adj = new Map<string, string[]>()
  for (const node of nodes) adj.set(node, materialized.get(node) ?? [])

  let nextIndex = 0
  const index = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const cycles: Cycle[] = []

  function strongConnect(v: string) {
    index.set(v, nextIndex)
    lowlink.set(v, nextIndex)
    nextIndex += 1
    stack.push(v)
    onStack.add(v)

    for (const w of adj.get(v) ?? []) {
      if (!index.has(w)) {
        strongConnect(w)
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, index.get(w)!))
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const scc: string[] = []
      let w: string
      do {
        w = stack.pop()!
        onStack.delete(w)
        scc.push(w)
      } while (w !== v)
      scc.sort((a, b) => a.localeCompare(b))
      const isSelfLoop = scc.length === 1 && (adj.get(scc[0]) ?? []).includes(scc[0])
      if (scc.length > 1 || isSelfLoop) {
        cycles.push({
          members: scc,
          path: findShortestCyclePath(scc[0], new Set(scc), adj),
        })
      }
    }
  }

  for (const node of nodes) {
    if (!index.has(node)) strongConnect(node)
  }
  cycles.sort((a, b) => a.members[0].localeCompare(b.members[0]))
  return cycles
}

function formatCycle(cycle: Cycle): string {
  const pathText = cycle.path.join(' -> ')
  if (cycle.members.length <= cycle.path.length - 1) return pathText
  return `${pathText} (SCC of ${cycle.members.length} modules: ${cycle.members.join(', ')})`
}

function scanMobileGraph(rootDir = MOBILE_SRC) {
  const files = walkSourceFiles(rootDir).sort((a, b) => a.localeCompare(b))
  const runtimeGraph = new Map<string, string[]>()
  const fullGraph = new Map<string, string[]>()
  const teamToScreens: string[] = []

  for (const abs of files) {
    const rel = toPosix(relative(rootDir, abs))
    const edges = extractRelativeTsImports(readFileSync(abs, 'utf8'), abs)
    const runtimeTargets: string[] = []
    const fullTargets: string[] = []

    for (const edge of edges) {
      const resolvedList = resolveRelativeTsModule(abs, edge.specifier)
      for (const targetAbs of resolvedList) {
        const targetRel = toPosix(relative(rootDir, targetAbs))
        if (targetRel.startsWith('../') || targetRel.startsWith('node_modules/') || targetRel.includes('/node_modules/')) {
          continue
        }
        fullTargets.push(targetRel)
        if (!edge.typeOnly) runtimeTargets.push(targetRel)
        if (rel.startsWith('team/') && targetRel.startsWith('screens/')) {
          teamToScreens.push(`${rel}:${edge.line} -> ${targetRel} (${edge.typeOnly ? 'type' : 'runtime'} import '${edge.specifier}')`)
        }
      }
    }

    runtimeGraph.set(rel, [...new Set(runtimeTargets)].sort((a, b) => a.localeCompare(b)))
    fullGraph.set(rel, [...new Set(fullTargets)].sort((a, b) => a.localeCompare(b)))
  }

  return {
    files: files.map(f => toPosix(relative(rootDir, f))),
    runtimeCycles: findCycles(runtimeGraph),
    fullCycles: findCycles(fullGraph),
    teamToScreens,
  }
}

test('mobile/src runtime import graph has zero circular dependencies', () => {
  const report = scanMobileGraph()
  assert.ok(report.files.length >= 50, `expected >= 50 mobile source files, got ${report.files.length}`)
  assert.equal(
    report.runtimeCycles.length,
    0,
    `Circular runtime imports in mobile/src:\n${report.runtimeCycles.map(c => `  - ${formatCycle(c)}`).join('\n')}`,
  )
})

test('mobile/src full (runtime + type-level) import graph has zero circular dependencies', () => {
  const report = scanMobileGraph()
  assert.equal(
    report.fullCycles.length,
    0,
    `Circular runtime/type imports in mobile/src:\n${report.fullCycles.map(c => `  - ${formatCycle(c)}`).join('\n')}`,
  )
})

test('mobile/src/team never imports upward from mobile/src/screens', () => {
  const report = scanMobileGraph()
  assert.deepEqual(
    report.teamToScreens,
    [],
    `Upward imports from mobile/src/team/ into mobile/src/screens/ (move shared types or logic into mobile/src/team/):\n${report.teamToScreens.map(v => `  - ${v}`).join('\n')}`,
  )
})

test('mobile graph guard catches synthetic runtime cycles, type-only cycles, and team->screens imports', () => {
  const edges = extractRelativeTsImports(`
    import { a } from './a.ts'
    import type { ChatTarget } from '../screens/TeamList.tsx'
    import { type Foo, type Bar } from './types.ts'
    export type { Baz } from './baz.ts'
    export { qux } from './qux.ts'
    export async function load() { return await import('./dyn.ts') }
    export type InlineScreenRef = import('../screens/TeamList.tsx').ChatTarget
  `, 'team/synthetic.ts')

  assert.deepEqual(
    edges.map(e => [e.specifier, e.typeOnly]),
    [
      ['./a.ts', false],
      ['../screens/TeamList.tsx', true],
      ['./types.ts', true],
      ['./baz.ts', true],
      ['./qux.ts', false],
      ['./dyn.ts', false],
      ['../screens/TeamList.tsx', true],
    ],
  )

  const cyclic = findCycles({
    'team/a.ts': ['screens/b.tsx'],
    'screens/b.tsx': ['team/a.ts'],
  })
  assert.equal(cyclic.length, 1)
  assert.deepEqual(cyclic[0].path, ['screens/b.tsx', 'team/a.ts', 'screens/b.tsx'])

  const tmpRoot = mkdtempSync(join(tmpdir(), 'ds-bot-mobile-graph-guard-'))
  try {
    mkdirSync(join(tmpRoot, 'team'), { recursive: true })
    mkdirSync(join(tmpRoot, 'screens'), { recursive: true })
    writeFileSync(
      join(tmpRoot, 'team', 'bridge.ts'),
      'import { nativeHelper } from "./platform"\nexport type Upward = import("../screens/Home").HomeProps\nexport { nativeHelper }\n',
    )
    writeFileSync(
      join(tmpRoot, 'team', 'platform.ios.ts'),
      'import { nativeHelper } from "./bridge"\nexport const nativeHelper = () => nativeHelper\n',
    )
    writeFileSync(
      join(tmpRoot, 'team', 'platform.android.tsx'),
      'export const nativeHelper = () => null\n',
    )
    writeFileSync(
      join(tmpRoot, 'screens', 'Home.tsx'),
      'import type { Upward } from "../team/bridge"\nexport interface HomeProps { ref?: Upward }\n',
    )

    const report = scanMobileGraph(tmpRoot)
    assert.deepEqual(report.runtimeCycles.map(c => c.members), [['team/bridge.ts', 'team/platform.ios.ts']])
    assert.deepEqual(report.fullCycles.map(c => c.members), [['screens/Home.tsx', 'team/bridge.ts', 'team/platform.ios.ts']])
    assert.equal(report.teamToScreens.length, 1)
    assert.ok(report.teamToScreens[0].includes('team/bridge.ts:2 -> screens/Home.tsx'))
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('mobile graph guard resolves .js/.mjs specifiers to TS sources and scans .js/.jsx/.mjs files', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'ds-bot-mobile-graph-js-'))
  try {
    mkdirSync(join(tmpRoot, 'team'), { recursive: true })
    mkdirSync(join(tmpRoot, 'screens'), { recursive: true })
    writeFileSync(
      join(tmpRoot, 'team', 'alpha.ts'),
      'import { beta } from "./beta.js"\nexport const alpha = () => beta\n',
    )
    writeFileSync(
      join(tmpRoot, 'team', 'beta.ts'),
      'import { alpha } from "./alpha.js"\nexport const beta = () => alpha\n',
    )
    writeFileSync(
      join(tmpRoot, 'team', 'gamma.mts'),
      'import { delta } from "./delta.mjs"\nexport const gamma = () => delta\n',
    )
    writeFileSync(
      join(tmpRoot, 'team', 'delta.mts'),
      'export type G = import("./gamma.mjs").G\nexport const delta = 1\n',
    )
    writeFileSync(
      join(tmpRoot, 'team', 'legacy.js'),
      'import { ScreenView } from "../screens/view.jsx"\nexport const legacy = () => ScreenView\n',
    )
    writeFileSync(
      join(tmpRoot, 'screens', 'view.jsx'),
      'import { helper } from "./helper.mjs"\nexport const ScreenView = () => <div>{helper()}</div>\n',
    )
    writeFileSync(
      join(tmpRoot, 'screens', 'helper.mjs'),
      'import { ScreenView } from "./view.jsx"\nexport const helper = () => ScreenView\n',
    )
    writeFileSync(
      join(tmpRoot, 'team', 'ignored.test.js'),
      'import { ScreenView } from "../screens/view.jsx"\nexport const ignored = ScreenView\n',
    )

    const report = scanMobileGraph(tmpRoot)
    assert.ok(!report.files.includes('team/ignored.test.js'))
    assert.deepEqual(report.runtimeCycles.map(c => c.members), [
      ['screens/helper.mjs', 'screens/view.jsx'],
      ['team/alpha.ts', 'team/beta.ts'],
    ])
    assert.deepEqual(report.fullCycles.map(c => c.members), [
      ['screens/helper.mjs', 'screens/view.jsx'],
      ['team/alpha.ts', 'team/beta.ts'],
      ['team/delta.mts', 'team/gamma.mts'],
    ])
    assert.equal(report.teamToScreens.length, 1)
    assert.ok(report.teamToScreens[0].includes('team/legacy.js:1 -> screens/view.jsx'))
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})
