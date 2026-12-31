// Self-contained zero-dependency static ESM cycle guard for `cloud-auth/src/`.
// Intentionally regex-based (and kept standalone alongside `telemetry/test/cycles.test.js`)
// because `cloud-auth` is a zero-dependency package without `acorn` or `typescript`.
// Known limitations: `stripComments` / `extractRelativeImports` do not build a full JS AST,
// so comment-like sequences inside regex literals or template strings, or non-literal dynamic
// imports, are outside its precision boundary. If `cloud-auth` grows to need full AST scanning,
// consolidate it into a shared `acorn`-backed CI guard.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SRC_ROOT = join(PKG_ROOT, 'src')
const JS_EXTENSIONS = ['.js', '.mjs']

function listJsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) listJsFiles(full, out)
    else if (entry.isFile() && JS_EXTENSIONS.some(ext => entry.name.endsWith(ext))) out.push(full)
  }
  return out
}

function stripComments(source) {
  return source.replace(
    /'(?:\\[\s\S]|[^'\\\r\n])*'|"(?:\\[\s\S]|[^"\\\r\n])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu,
    (match) => {
      if (match.startsWith("'") || match.startsWith('"')) return match
      return match.startsWith('/*') ? ' ' : ''
    },
  )
}

const STRING_LITERAL = `(?:'(?:\\\\[\\s\\S]|[^'\\\\\\r\\n])*'|"(?:\\\\[\\s\\S]|[^"\\\\\\r\\n])*")`
const NAMED_SPECIFIERS = `\\{(?:[^}'";]|${STRING_LITERAL})*\\}`
const STAR_SPECIFIER = `\\*(?:\\s*\\bas\\b\\s*(?:[\\w$]+|${STRING_LITERAL}))?`
const IMPORT_EXPORT_CLAUSE = `(?:${NAMED_SPECIFIERS}|${STAR_SPECIFIER}|[\\w$]+(?:\\s*,\\s*(?:${NAMED_SPECIFIERS}|${STAR_SPECIFIER}))?)`
const RELATIVE_SPECIFIER = `['"](\\.\\.?\\/[^'"]+)['"]`
const IMPORT_PATTERNS = [
  new RegExp(`\\bimport\\s*${RELATIVE_SPECIFIER}`, 'gu'),
  new RegExp(`\\b(?:import|export)\\b\\s*${IMPORT_EXPORT_CLAUSE}\\s*\\bfrom\\b\\s*${RELATIVE_SPECIFIER}`, 'gu'),
  /\bimport\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*(?:,|\))/gu,
]

function extractRelativeImports(source) {
  const cleaned = stripComments(source)
  const specs = new Set()
  for (const re of IMPORT_PATTERNS) {
    for (const match of cleaned.matchAll(re)) specs.add(match[1])
  }
  return [...specs].sort((a, b) => a.localeCompare(b))
}

function resolveRelative(fromAbs, specifier) {
  const base = resolve(dirname(fromAbs), specifier.split(/[?#]/, 1)[0])
  if (existsSync(base) && statSync(base).isFile()) return base
  for (const ext of JS_EXTENSIONS) {
    if (existsSync(`${base}${ext}`) && statSync(`${base}${ext}`).isFile()) return `${base}${ext}`
  }
  for (const ext of JS_EXTENSIONS) {
    const idx = join(base, `index${ext}`)
    if (existsSync(idx) && statSync(idx).isFile()) return idx
  }
  return null
}

function findCycles(graph) {
  const nodes = [...graph.keys()].sort((a, b) => a.localeCompare(b))
  let nextIndex = 0
  const index = new Map()
  const lowlink = new Map()
  const stack = []
  const onStack = new Set()
  const cycles = []

  function strongConnect(v) {
    index.set(v, nextIndex)
    lowlink.set(v, nextIndex)
    nextIndex += 1
    stack.push(v)
    onStack.add(v)
    for (const w of graph.get(v) ?? []) {
      if (!index.has(w)) {
        strongConnect(w)
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), index.get(w)))
      }
    }
    if (lowlink.get(v) === index.get(v)) {
      const scc = []
      let w
      do {
        w = stack.pop()
        onStack.delete(w)
        scc.push(w)
      } while (w !== v)
      scc.sort((a, b) => a.localeCompare(b))
      const isSelfLoop = scc.length === 1 && (graph.get(scc[0]) ?? []).includes(scc[0])
      if (scc.length > 1 || isSelfLoop) cycles.push(scc)
    }
  }

  for (const node of nodes) if (!index.has(node)) strongConnect(node)
  return cycles
}

function scanCycles(pkgRoot, srcRoot) {
  const files = listJsFiles(srcRoot).sort((a, b) => a.localeCompare(b))
  const graph = new Map()
  for (const abs of files) {
    const rel = relative(pkgRoot, abs).replaceAll('\\', '/')
    const targets = []
    for (const spec of extractRelativeImports(readFileSync(abs, 'utf8'))) {
      const targetAbs = resolveRelative(abs, spec)
      if (!targetAbs) continue
      const targetRel = relative(pkgRoot, targetAbs).replaceAll('\\', '/')
      if (!targetRel.startsWith('../')) targets.push(targetRel)
    }
    graph.set(rel, [...new Set(targets)].sort())
  }
  return { files, cycles: findCycles(graph) }
}

test('cloud-auth/src has zero static or literal dynamic ESM import cycles', () => {
  const { files, cycles } = scanCycles(PKG_ROOT, SRC_ROOT)
  assert.ok(files.length >= 5, `expected >= 5 cloud-auth source files, got ${files.length}`)
  assert.deepEqual(
    cycles,
    [],
    `Circular imports in cloud-auth/src:\n${cycles.map(c => `  - ${c.join(' <-> ')}`).join('\n')}`,
  )
})

test('cloud-auth cycle guard extracts imports and detects synthetic cycles', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'ds-bot-cloud-auth-cycles-'))
  try {
    const tmpSrc = join(tmpRoot, 'src')
    mkdirSync(tmpSrc, { recursive: true })
    writeFileSync(join(tmpSrc, 'a.js'), '// import "./ignored.js"\r\nconst p = \'//cdn.example\'; import{b}from"./b.js"\r\nconst importFoo = () => "./ignored.js"\r\n')
    writeFileSync(join(tmpSrc, 'b.js'), 'export/*c*/{c as "c-val"}/*c*/from"./c"\r\nexport const p = "./ignored.js"\r\n')
    writeFileSync(join(tmpSrc, 'c.js'), '/* import "./ignored.js" */\r\nexport const load = () => import("./a.js", { with: { type: "json" } })\r\n')
    writeFileSync(join(tmpSrc, 'ignored.js'), 'import "./a.js"\r\nexport const ignored = true\r\n')

    const { cycles } = scanCycles(tmpRoot, tmpSrc)
    assert.deepEqual(cycles, [['src/a.js', 'src/b.js', 'src/c.js']])
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})
