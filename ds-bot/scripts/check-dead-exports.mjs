// Checks ds-bot/src for dead named exports (zero external importers and zero
// internal references) and unused barrel re-exports.
//
// Public entrypoints listed in ds-bot/package.json ("exports" / "main") and
// build entrypoints (client, deep-view rich bundle, office CLI) are exempt,
// along with explicit allowlist entries below.
//
// Usage: node scripts/check-dead-exports.mjs
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseModule, walkAst } from './lib/acorn.mjs'

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO = resolve(PLUGIN, '..')

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.expo', '.next'])
const GENERATED_FILES = new Set([
  resolve(PLUGIN, 'client.js'),
  resolve(PLUGIN, 'link.js'),
  resolve(PLUGIN, 'office.js'),
  resolve(PLUGIN, 'assets', 'deep-view-rich.js'),
])

// Build entrypoints bundled directly by scripts/build-client.mjs.
const BUILD_ENTRYPOINTS = new Set([
  resolve(PLUGIN, 'src', 'client', 'index.js'),
  resolve(PLUGIN, 'src', 'deep-view', 'react', 'rich-bundle.js'),
  resolve(PLUGIN, 'src', 'office', 'cli.js'),
])

// Explicit allowlist for intentional internal barrels or documented seams.
const ALLOWLIST_FILES = new Set([
  // Canonical UI primitives barrel (AGENTS.md): re-exports shared primitives
  // for ds-bot/src/client and app/ui/src.
  'ds-bot/src/client/ui/index.js',
])

const ALLOWLIST_SYMBOLS = new Set([
  // Documented test seam clearing module-private draft Maps/Sets between tests.
  'ds-bot/src/client/draft-keep.js:forgetKeptFiles',
])

function walk(dir, exts, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      walk(full, exts, out)
    } else if (exts.some(ext => ent.name.endsWith(ext))) {
      out.push(full)
    }
  }
  return out
}

function loadPublicEntrypoints() {
  const pkg = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8'))
  const entries = new Set(BUILD_ENTRYPOINTS)
  const exportMap = new Map()
  if (typeof pkg.main === 'string') entries.add(resolve(PLUGIN, pkg.main))
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    const val = typeof target === 'string' ? target : (target?.import ?? target?.default)
    if (typeof val !== 'string') continue
    const resolved = resolve(PLUGIN, val)
    entries.add(resolved)
    const pkgSpec = subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`
    exportMap.set(pkgSpec, resolved)
  }
  return { entries, exportMap }
}

function resolveCandidate(base) {
  for (const cand of [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.jsx`,
    join(base, 'index.js'),
    join(base, 'index.ts'),
  ]) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand
  }
  return null
}

function resolveSpecifier(fromFile, spec, exportMap) {
  if (exportMap.has(spec)) return exportMap.get(spec)
  if (!spec.startsWith('.')) return null
  // Try normal relative resolution first, then plugin/app/repo roots for esbuild
  // stdin strings in tests (`resolveDir: PLUGIN` / `APP` / `REPO`).
  const roots = [dirname(fromFile), PLUGIN, join(REPO, 'app'), REPO]
  for (const baseDir of roots) {
    const found = resolveCandidate(resolve(baseDir, spec))
    if (found) return found
  }
  return null
}

function collectImports(allFiles, exportMap) {
  const importedFrom = new Map()
  const add = (target, name) => {
    let set = importedFrom.get(target)
    if (!set) {
      set = new Set()
      importedFrom.set(target, set)
    }
    set.add(name)
  }

  const importRe = /\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
  const exportFromRe = /\bexport\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
  const dynImportRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g
  const entryPointRe = /\bentryPoints\s*:\s*\[([^\]]+)\]/g
  const loadClientRe = /\bloadClientModule\(\s*['"]([^'"]+)['"]/g

  for (const file of allFiles) {
    const text = readFileSync(file, 'utf8')

    for (const re of [importRe, exportFromRe]) {
      re.lastIndex = 0
      let match
      while ((match = re.exec(text)) !== null) {
        const clause = match[1].trim()
        const target = resolveSpecifier(file, match[2], exportMap)
        if (!target) continue
        if (clause.startsWith('*')) {
          add(target, '*')
          continue
        }
        const brace = clause.match(/\{([\s\S]*?)\}/)
        if (brace) {
          for (const part of brace[1].split(',')) {
            const cleaned = part.trim().replace(/^type\s+/, '')
            if (!cleaned) continue
            const orig = cleaned.split(/\s+as\s+/)[0].trim()
            if (orig) add(target, orig)
          }
        }
        const beforeBrace = brace ? clause.slice(0, brace.index).replace(/,$/, '').trim() : clause
        if (beforeBrace && !beforeBrace.startsWith('*')) add(target, 'default')
      }
    }

    dynImportRe.lastIndex = 0
    let dm
    while ((dm = dynImportRe.exec(text)) !== null) {
      const target = resolveSpecifier(file, dm[1], exportMap)
      if (target) add(target, '*')
    }

    entryPointRe.lastIndex = 0
    let em
    while ((em = entryPointRe.exec(text)) !== null) {
      for (const sm of em[1].matchAll(/['"]([^'"]+)['"]/g)) {
        const spec = sm[1].startsWith('.') ? sm[1] : `./${sm[1]}`
        const target = resolveSpecifier(file, spec, exportMap)
        if (target) add(target, '*')
      }
    }

    loadClientRe.lastIndex = 0
    let lm
    while ((lm = loadClientRe.exec(text)) !== null) {
      const target = resolveCandidate(resolve(PLUGIN, 'src', 'client', lm[1]))
      if (target) add(target, '*')
    }
  }

  return importedFrom
}

function collectDeclaredExports(ast) {
  const list = []
  for (const node of ast.body) {
    if (node.type !== 'ExportNamedDeclaration') continue
    if (node.declaration) {
      const decl = node.declaration
      if (decl.id?.type === 'Identifier') {
        list.push({ exported: decl.id.name, local: decl.id.name, reexport: false })
      } else if (decl.declarations) {
        for (const item of decl.declarations) {
          if (item.id?.type === 'Identifier') {
            list.push({ exported: item.id.name, local: item.id.name, reexport: false })
          }
        }
      }
    }
    for (const spec of node.specifiers ?? []) {
      const exported = spec.exported?.name ?? spec.exported?.value
      const local = spec.local?.name ?? spec.local?.value
      if (exported) {
        list.push({ exported, local: local ?? exported, reexport: Boolean(node.source) })
      }
    }
  }
  return list
}

function countIdentifierUses(ast, names) {
  const counts = new Map([...names].map(name => [name, 0]))
  walkAst(ast, (node) => {
    if (node.type === 'MemberExpression' && !node.computed) {
      // Only visit `object`, not the non-computed property name.
      walkAst(node.object, child => {
        if (child.type === 'Identifier' && counts.has(child.name)) {
          counts.set(child.name, counts.get(child.name) + 1)
        }
      })
      return false
    }
    if (node.type === 'Property' && !node.computed && !node.shorthand) {
      // Skip non-computed object literal key; visit only its value.
      walkAst(node.value, child => {
        if (child.type === 'Identifier' && counts.has(child.name)) {
          counts.set(child.name, counts.get(child.name) + 1)
        }
      })
      return false
    }
    if (node.type === 'Identifier' && counts.has(node.name)) {
      counts.set(node.name, counts.get(node.name) + 1)
    }
  })
  return counts
}

export function findDeadExports() {
  const { entries: publicEntries, exportMap } = loadPublicEntrypoints()
  const scanFiles = walk(REPO, ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.html'])
    .filter(file => !GENERATED_FILES.has(file))
  const importedFrom = collectImports(scanFiles, exportMap)

  const srcFiles = walk(join(PLUGIN, 'src'), ['.js', '.mjs'])
  const issues = []

  for (const file of srcFiles) {
    if (publicEntries.has(file)) continue
    const relPath = relative(REPO, file).replaceAll('\\', '/')
    if (ALLOWLIST_FILES.has(relPath)) continue

    const imps = importedFrom.get(file)
    if (imps?.has('*')) continue

    const source = readFileSync(file, 'utf8')
    const ast = parseModule(source, relPath)
    const exports = collectDeclaredExports(ast)
    if (exports.length === 0) continue

    const unimported = exports.filter(item =>
      !imps?.has(item.exported) && !ALLOWLIST_SYMBOLS.has(`${relPath}:${item.exported}`))
    if (unimported.length === 0) continue

    const localNames = new Set(unimported.filter(item => !item.reexport).map(item => item.local))
    const counts = localNames.size > 0 ? countIdentifierUses(ast, localNames) : new Map()

    for (const item of unimported) {
      if (item.reexport) {
        issues.push({ file: relPath, symbol: item.exported, reason: 'unused re-export' })
      } else if ((counts.get(item.local) ?? 0) <= 1) {
        issues.push({ file: relPath, symbol: item.exported, reason: 'dead export (no external or internal callers)' })
      }
    }
  }

  return issues
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const issues = findDeadExports()
  if (issues.length > 0) {
    console.error(`check-dead-exports: found ${issues.length} dead export(s):`)
    for (const issue of issues) {
      console.error(`  ${issue.file}: ${issue.symbol} (${issue.reason})`)
    }
    process.exit(1)
  }
}
