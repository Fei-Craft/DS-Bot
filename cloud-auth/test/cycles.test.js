// Self-contained zero-dependency static ESM cycle guard for `cloud-auth/src/`.
// Intentionally regex-based (and kept standalone alongside `telemetry/test/cycles.test.js`)
// because `cloud-auth` is a zero-dependency package without `acorn` or `typescript`.
// Known limitations: `stripComments` / `extractRelativeImports` do not build a full JS AST,
// so comment-like sequences inside regex literals or template strings, or non-literal dynamic
// imports, are outside its precision boundary. If `cloud-auth` grows to need full AST scanning,
// consolidate it into a shared `acorn`-backed CI guard.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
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
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/gu, '$1')
}

function extractRelativeImports(source) {
  const cleaned = stripComments(source)
  const specs = new Set()
  const patterns = [
    /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]/gu,
    /\bimport\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/gu,
  ]
  for (const re of patterns) {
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

test('cloud-auth/src has zero static or literal dynamic ESM import cycles', () => {
  const files = listJsFiles(SRC_ROOT).sort((a, b) => a.localeCompare(b))
  assert.ok(files.length >= 5, `expected >= 5 cloud-auth source files, got ${files.length}`)
  const graph = new Map()
  for (const abs of files) {
    const rel = relative(PKG_ROOT, abs).replaceAll('\\', '/')
    const targets = []
    for (const spec of extractRelativeImports(readFileSync(abs, 'utf8'))) {
      const targetAbs = resolveRelative(abs, spec)
      if (!targetAbs) continue
      const targetRel = relative(PKG_ROOT, targetAbs).replaceAll('\\', '/')
      if (!targetRel.startsWith('../')) targets.push(targetRel)
    }
    graph.set(rel, [...new Set(targets)].sort())
  }
  const cycles = findCycles(graph)
  assert.deepEqual(
    cycles,
    [],
    `Circular imports in cloud-auth/src:\n${cycles.map(c => `  - ${c.join(' <-> ')}`).join('\n')}`,
  )
})

test('cloud-auth cycle guard detects synthetic cycles', () => {
  assert.deepEqual(
    findCycles(new Map([['src/a.js', ['src/b.js']], ['src/b.js', ['src/a.js']]])),
    [['src/a.js', 'src/b.js']],
  )
})
