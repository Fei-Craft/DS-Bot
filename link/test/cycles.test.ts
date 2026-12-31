// Static TypeScript AST cycle guard for `link/src/` and `link/server/`.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const LINK_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SCAN_DIRS = [join(LINK_ROOT, 'src'), join(LINK_ROOT, 'server')]
const EXTENSIONS = ['.ts', '.mts', '.js', '.mjs']

interface ImportEdge {
  specifier: string
  typeOnly: boolean
}

function toPosix(p: string): string {
  return p.replaceAll('\\', '/')
}

function listFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) listFiles(full, out)
    else if (EXTENSIONS.some(ext => entry.name.endsWith(ext)) && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

function isTypeOnlyImport(decl: ts.ImportDeclaration): boolean {
  const clause = decl.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name || !clause.namedBindings || ts.isNamespaceImport(clause.namedBindings)) return false
  return clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(el => el.isTypeOnly)
}

function isTypeOnlyExport(decl: ts.ExportDeclaration): boolean {
  if (decl.isTypeOnly) return true
  if (decl.exportClause && ts.isNamedExports(decl.exportClause)) {
    return decl.exportClause.elements.length > 0 && decl.exportClause.elements.every(el => el.isTypeOnly)
  }
  return false
}

function extractRelativeImports(sourceText: string, fileName: string): ImportEdge[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const edges: ImportEdge[] = []
  const add = (specifier: string, typeOnly: boolean) => {
    if (specifier.startsWith('./') || specifier.startsWith('../')) edges.push({ specifier, typeOnly })
  }
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node.moduleSpecifier.text, isTypeOnlyImport(node))
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node.moduleSpecifier.text, isTypeOnlyExport(node))
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length >= 1
      && ts.isStringLiteral(node.arguments[0])
    ) {
      add(node.arguments[0].text, false)
    } else if (
      ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteral(node.argument.literal)
    ) {
      add(node.argument.literal.text, true)
    }
    node.forEachChild(visit)
  }
  visit(sf)
  return edges
}

function resolveRelative(fromAbs: string, specifier: string): string | null {
  const base = resolve(dirname(fromAbs), specifier.split(/[?#]/, 1)[0])
  if (existsSync(base) && statSync(base).isFile()) return base
  if (base.endsWith('.js')) {
    const tsCandidate = `${base.slice(0, -3)}.ts`
    if (existsSync(tsCandidate) && statSync(tsCandidate).isFile()) return tsCandidate
  } else if (base.endsWith('.mjs')) {
    const mtsCandidate = `${base.slice(0, -4)}.mts`
    if (existsSync(mtsCandidate) && statSync(mtsCandidate).isFile()) return mtsCandidate
  }
  for (const ext of EXTENSIONS) {
    if (existsSync(`${base}${ext}`) && statSync(`${base}${ext}`).isFile()) return `${base}${ext}`
  }
  for (const ext of EXTENSIONS) {
    const idx = join(base, `index${ext}`)
    if (existsSync(idx) && statSync(idx).isFile()) return idx
  }
  return null
}

function findCycles(graph: Map<string, string[]>): string[][] {
  const nodes = [...graph.keys()].sort((a, b) => a.localeCompare(b))
  let nextIndex = 0
  const index = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const cycles: string[][] = []

  function strongConnect(v: string) {
    index.set(v, nextIndex)
    lowlink.set(v, nextIndex)
    nextIndex += 1
    stack.push(v)
    onStack.add(v)
    for (const w of graph.get(v) ?? []) {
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
      const isSelfLoop = scc.length === 1 && (graph.get(scc[0]) ?? []).includes(scc[0])
      if (scc.length > 1 || isSelfLoop) cycles.push(scc)
    }
  }

  for (const n of nodes) if (!index.has(n)) strongConnect(n)
  return cycles
}

function scanLinkCycles(linkRoot: string, scanDirs: string[]) {
  const files = scanDirs.flatMap(dir => listFiles(dir)).sort((a, b) => a.localeCompare(b))
  const runtimeGraph = new Map<string, string[]>()
  const fullGraph = new Map<string, string[]>()

  for (const abs of files) {
    const rel = toPosix(relative(linkRoot, abs))
    const runtimeTargets: string[] = []
    const fullTargets: string[] = []
    for (const edge of extractRelativeImports(readFileSync(abs, 'utf8'), abs)) {
      const targetAbs = resolveRelative(abs, edge.specifier)
      if (!targetAbs) continue
      const targetRel = toPosix(relative(linkRoot, targetAbs))
      if (targetRel.startsWith('../') || targetRel.includes('node_modules/')) continue
      fullTargets.push(targetRel)
      if (!edge.typeOnly) runtimeTargets.push(targetRel)
    }
    runtimeGraph.set(rel, [...new Set(runtimeTargets)].sort())
    fullGraph.set(rel, [...new Set(fullTargets)].sort())
  }

  return {
    files,
    runtimeCycles: findCycles(runtimeGraph),
    fullCycles: findCycles(fullGraph),
  }
}

test('link (src/ + server/) has zero runtime or type-level import cycles', () => {
  const { files, runtimeCycles, fullCycles } = scanLinkCycles(LINK_ROOT, SCAN_DIRS)
  assert.ok(files.length >= 15, `expected >= 15 link source files, got ${files.length}`)
  assert.deepEqual(
    runtimeCycles,
    [],
    `Circular runtime imports in link:\n${runtimeCycles.map(c => `  - ${c.join(' <-> ')}`).join('\n')}`,
  )
  assert.deepEqual(
    fullCycles,
    [],
    `Circular runtime/type imports in link:\n${fullCycles.map(c => `  - ${c.join(' <-> ')}`).join('\n')}`,
  )
})

test('link cycle guard extracts AST imports and detects synthetic runtime and type-only cycles', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'ds-bot-link-cycles-'))
  try {
    const tmpSrc = join(tmpRoot, 'src')
    mkdirSync(tmpSrc, { recursive: true })
    writeFileSync(join(tmpSrc, 'a.ts'), '// import "./ignored.ts"\r\nimport { b } from "./b.ts"\r\nexport type A = typeof b\r\n')
    writeFileSync(join(tmpSrc, 'b.ts'), 'export { c } from "./c"\r\nexport const loadA = () => import("./a.ts")\r\n')
    writeFileSync(join(tmpSrc, 'c.ts'), 'import type { A } from "./a.ts"\r\nexport const c: A | null = null\r\n')
    writeFileSync(join(tmpSrc, 'ignored.ts'), 'export const ignored = true\r\n')

    const { runtimeCycles, fullCycles } = scanLinkCycles(tmpRoot, [tmpSrc])
    assert.deepEqual(runtimeCycles, [['src/a.ts', 'src/b.ts']])
    assert.deepEqual(fullCycles, [['src/a.ts', 'src/b.ts', 'src/c.ts']])
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('link cycle guard resolves TypeScript ESM .js/.mjs specifiers to .ts/.mts sources', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'ds-bot-link-esm-cycles-'))
  try {
    const tmpSrc = join(tmpRoot, 'src')
    mkdirSync(tmpSrc, { recursive: true })
    writeFileSync(join(tmpSrc, 'alpha.ts'), 'import { beta } from "./beta.js"\nexport const alpha = () => beta\n')
    writeFileSync(join(tmpSrc, 'beta.ts'), 'import { alpha } from "./alpha.js"\nexport const beta = () => alpha\n')
    writeFileSync(join(tmpSrc, 'gamma.mts'), 'import { delta } from "./delta.mjs"\nexport const gamma = () => delta\n')
    writeFileSync(join(tmpSrc, 'delta.mts'), 'export type G = import("./gamma.mjs").typeofGamma\nexport const delta = 1\n')

    const { runtimeCycles, fullCycles } = scanLinkCycles(tmpRoot, [tmpSrc])
    assert.deepEqual(runtimeCycles, [['src/alpha.ts', 'src/beta.ts']])
    assert.deepEqual(fullCycles, [
      ['src/alpha.ts', 'src/beta.ts'],
      ['src/delta.mts', 'src/gamma.mts'],
    ])
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})
