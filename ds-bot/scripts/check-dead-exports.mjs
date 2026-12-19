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

const ALLOWLIST_PREFIXES = [
  // Synced upstream Deep View engine (@klarkxy/dsh-deep-view).
  'ds-bot/src/deep-view/',
]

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
  // Try normal relative resolution first, then plugin/client/app/repo roots for
  // esbuild stdin strings in tests (`resolveDir: PLUGIN` / `src/client` / `APP` / `REPO`).
  const roots = [dirname(fromFile), PLUGIN, join(PLUGIN, 'src', 'client'), join(REPO, 'app'), REPO]
  for (const baseDir of roots) {
    const found = resolveCandidate(resolve(baseDir, spec))
    if (found) return found
  }
  return null
}

function stripCommentsForRegex(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1 ')
}

function extractStaticText(node) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral') {
    return node.quasis.map(q => q.value.cooked ?? q.value.raw).join('\n')
  }
  if (
    node.type === 'CallExpression'
    && node.callee?.type === 'MemberExpression'
    && !node.callee.computed
    && node.callee.property?.type === 'Identifier'
    && node.callee.property.name === 'join'
    && node.callee.object?.type === 'ArrayExpression'
  ) {
    const parts = []
    for (const el of node.callee.object.elements) {
      const part = extractStaticText(el)
      if (part !== null) parts.push(part)
    }
    return parts.join('\n')
  }
  return null
}

function collectImportsFromText(text, file, exportMap, add) {
  const cleaned = stripCommentsForRegex(text)
  const importRe = /\bimport\s+(?:type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]/g
  const exportFromRe = /\bexport\s+(?:type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]/g
  const dynImportRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g
  const entryPointRe = /\bentryPoints\s*:\s*\[([^\]]+)\]/g
  const loadClientRe = /\bloadClientModule\(\s*['"]([^'"]+)['"]/g

  for (const re of [importRe, exportFromRe]) {
    re.lastIndex = 0
    let match
    while ((match = re.exec(cleaned)) !== null) {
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
          const item = part.trim().replace(/^type\s+/, '')
          if (!item) continue
          const orig = item.split(/\s+as\s+/)[0].trim()
          if (orig) add(target, orig)
        }
      }
      const beforeBrace = brace ? clause.slice(0, brace.index).replace(/,$/, '').trim() : clause
      if (beforeBrace && !beforeBrace.startsWith('*')) add(target, 'default')
    }
  }

  dynImportRe.lastIndex = 0
  let dm
  while ((dm = dynImportRe.exec(cleaned)) !== null) {
    const target = resolveSpecifier(file, dm[1], exportMap)
    if (target) add(target, '*')
  }

  entryPointRe.lastIndex = 0
  let em
  while ((em = entryPointRe.exec(cleaned)) !== null) {
    for (const sm of em[1].matchAll(/['"]([^'"]+)['"]/g)) {
      const spec = sm[1].startsWith('.') ? sm[1] : `./${sm[1]}`
      const target = resolveSpecifier(file, spec, exportMap)
      if (target) add(target, '*')
    }
  }

  loadClientRe.lastIndex = 0
  let lm
  while ((lm = loadClientRe.exec(cleaned)) !== null) {
    const target = resolveCandidate(resolve(PLUGIN, 'src', 'client', lm[1]))
    if (target) add(target, '*')
  }
}

export function collectImportsFromAst(ast, file, exportMap, add) {
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration' && typeof node.source?.value === 'string') {
      const target = resolveSpecifier(file, node.source.value, exportMap)
      if (!target) continue
      for (const spec of node.specifiers ?? []) {
        if (spec.type === 'ImportNamespaceSpecifier') {
          add(target, '*')
        } else if (spec.type === 'ImportDefaultSpecifier') {
          add(target, 'default')
        } else if (spec.type === 'ImportSpecifier') {
          const imported = spec.imported?.name ?? spec.imported?.value
          if (imported) add(target, imported)
        }
      }
    } else if (node.type === 'ExportNamedDeclaration' && typeof node.source?.value === 'string') {
      const target = resolveSpecifier(file, node.source.value, exportMap)
      if (!target) continue
      for (const spec of node.specifiers ?? []) {
        const local = spec.local?.name ?? spec.local?.value
        if (local) add(target, local)
      }
    } else if (node.type === 'ExportAllDeclaration' && typeof node.source?.value === 'string') {
      const target = resolveSpecifier(file, node.source.value, exportMap)
      if (target) add(target, '*')
    }
  }

  let hasEsbuildStdin = false
  const parseSnippet = (snippet) => {
    if (!snippet) return
    try {
      const snippetAst = parseModule(snippet, `${file}#stdin`)
      collectImportsFromAst(snippetAst, file, exportMap, add)
    } catch {
      collectImportsFromText(snippet, file, exportMap, add)
    }
  }

  walkAst(ast, (node) => {
    if (node.type === 'ImportExpression' && node.source?.type === 'Literal' && typeof node.source.value === 'string') {
      const target = resolveSpecifier(file, node.source.value, exportMap)
      if (target) add(target, '*')
      return
    }
    if (
      node.type === 'CallExpression'
      && node.callee?.type === 'Identifier'
      && node.callee.name === 'loadClientModule'
      && node.arguments[0]?.type === 'Literal'
      && typeof node.arguments[0].value === 'string'
    ) {
      const target = resolveCandidate(resolve(PLUGIN, 'src', 'client', node.arguments[0].value))
      if (target) add(target, '*')
      return
    }
    if (node.type === 'Property' && !node.computed) {
      const key = node.key?.type === 'Identifier'
        ? node.key.name
        : (node.key?.type === 'Literal' ? node.key.value : null)
      if (key === 'entryPoints' && node.value?.type === 'ArrayExpression') {
        walkAst(node.value, (child) => {
          if (child.type === 'Literal' && typeof child.value === 'string') {
            const spec = child.value.startsWith('.') ? child.value : `./${child.value}`
            const target = resolveSpecifier(file, spec, exportMap)
            if (target) add(target, '*')
          }
        })
      } else if (key === 'stdin' && node.value?.type === 'ObjectExpression') {
        hasEsbuildStdin = true
        const contentsProp = node.value.properties.find(p =>
          p.type === 'Property'
          && !p.computed
          && ((p.key?.type === 'Identifier' && p.key.name === 'contents')
            || (p.key?.type === 'Literal' && p.key.value === 'contents')))
        parseSnippet(extractStaticText(contentsProp?.value))
      }
    }
  })

  // Test helpers often wrap esbuild `stdin: { contents: source }` inside a
  // helper like `load("export * from './src/client/foo.js'")`. Only inspect
  // call-argument module snippets in files that actually invoke esbuild stdin.
  if (hasEsbuildStdin) {
    walkAst(ast, (node) => {
      if (node.type !== 'CallExpression') return
      for (const arg of node.arguments) {
        const snippet = extractStaticText(arg)
        if (snippet && /\b(?:import|export)\b[\s\S]*\bfrom\s+['"]/.test(snippet)) {
          parseSnippet(snippet)
        }
      }
    })
  }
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

  for (const file of allFiles) {
    const text = readFileSync(file, 'utf8')
    if (file.endsWith('.js') || file.endsWith('.mjs')) {
      try {
        const ast = parseModule(text, file)
        collectImportsFromAst(ast, file, exportMap, add)
        continue
      } catch {
        // Fall back to regex extraction for JSX-in-.js or non-module scripts.
      }
    }
    collectImportsFromText(text, file, exportMap, add)
  }

  return importedFrom
}

function collectPatternNames(pattern, out) {
  if (!pattern) return
  if (pattern.type === 'Identifier') {
    out.push(pattern.name)
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'RestElement') {
        collectPatternNames(prop.argument, out)
      } else if (prop.type === 'Property') {
        collectPatternNames(prop.value, out)
      }
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const elem of pattern.elements) {
      if (elem) collectPatternNames(elem, out)
    }
  } else if (pattern.type === 'AssignmentPattern') {
    collectPatternNames(pattern.left, out)
  } else if (pattern.type === 'RestElement') {
    collectPatternNames(pattern.argument, out)
  }
}

export function collectDeclaredExports(ast) {
  const importedLocals = new Set()
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration') continue
    for (const spec of node.specifiers ?? []) {
      if (spec.local?.name) importedLocals.add(spec.local.name)
    }
  }

  const list = []
  for (const node of ast.body) {
    if (node.type !== 'ExportNamedDeclaration') continue
    if (node.declaration) {
      const decl = node.declaration
      if (decl.id?.type === 'Identifier') {
        list.push({ exported: decl.id.name, local: decl.id.name, reexport: false })
      } else if (decl.declarations) {
        for (const item of decl.declarations) {
          const names = []
          collectPatternNames(item.id, names)
          for (const name of names) {
            list.push({ exported: name, local: name, reexport: false })
          }
        }
      }
    }
    for (const spec of node.specifiers ?? []) {
      const exported = spec.exported?.name ?? spec.exported?.value
      const local = spec.local?.name ?? spec.local?.value
      if (exported) {
        const localName = local ?? exported
        const isReexport = Boolean(node.source) || importedLocals.has(localName)
        list.push({ exported, local: localName, reexport: isReexport })
      }
    }
  }
  return list
}

function walkPatternExpressions(pattern, visit) {
  if (!pattern) return
  if (pattern.type === 'AssignmentPattern') {
    walkPatternExpressions(pattern.left, visit)
    visit(pattern.right)
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'RestElement') {
        walkPatternExpressions(prop.argument, visit)
      } else if (prop.type === 'Property') {
        if (prop.computed) visit(prop.key)
        walkPatternExpressions(prop.value, visit)
      }
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const elem of pattern.elements) {
      if (elem) walkPatternExpressions(elem, visit)
    }
  } else if (pattern.type === 'RestElement') {
    walkPatternExpressions(pattern.argument, visit)
  }
}

export function countIdentifierUses(ast, names) {
  const counts = new Map([...names].map(name => [name, 0]))
  const visit = (root) => {
    walkAst(root, (node) => {
      if (node.type === 'ImportDeclaration') return false
      if (node.type === 'ExportAllDeclaration') return false
      if (node.type === 'ExportNamedDeclaration') {
        if (node.declaration) visit(node.declaration)
        return false
      }
      if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
        if (node.superClass) visit(node.superClass)
        for (const param of node.params ?? []) walkPatternExpressions(param, visit)
        if (node.body) visit(node.body)
        return false
      }
      if (node.type === 'VariableDeclarator') {
        walkPatternExpressions(node.id, visit)
        if (node.init) visit(node.init)
        return false
      }
      if (node.type === 'MemberExpression' && !node.computed) {
        visit(node.object)
        return false
      }
      if ((node.type === 'Property' || node.type === 'MethodDefinition' || node.type === 'PropertyDefinition') && !node.computed && !node.shorthand) {
        if (node.value) visit(node.value)
        return false
      }
      if (node.type === 'Identifier' && counts.has(node.name)) {
        counts.set(node.name, counts.get(node.name) + 1)
      }
    })
  }
  visit(ast)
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
    if (ALLOWLIST_FILES.has(relPath) || ALLOWLIST_PREFIXES.some(prefix => relPath.startsWith(prefix))) continue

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
      } else if ((counts.get(item.local) ?? 0) === 0) {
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
