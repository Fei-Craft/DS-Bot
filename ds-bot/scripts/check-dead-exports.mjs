// Checks ds-bot/src for dead named exports (zero external importers and zero
// internal references) and unused barrel re-exports.
//
// Public entrypoints listed in ds-bot/package.json ("exports" / "main") and
// build entrypoints (client, deep-view rich bundle, office CLI) are exempt,
// along with explicit allowlist entries below.
//
// Usage: node scripts/check-dead-exports.mjs
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'
import { parseModule } from './lib/acorn.mjs'

// Local fast AST walker avoiding per-node Object.entries() / options allocations
// without modifying the shared UI guard enforcement file ./lib/acorn.mjs.
function walkNode(node, visitor, enterFunction) {
  if (!node || typeof node !== 'object') return
  const stop = visitor(node)
  if (stop === false) return
  for (const key in node) {
    if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
    if (!enterFunction && key === 'body' && (
      node.type === 'FunctionDeclaration'
      || node.type === 'FunctionExpression'
      || node.type === 'ArrowFunctionExpression'
    )) {
      continue
    }
    const value = node[key]
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i]
        if (item && typeof item === 'object' && typeof item.type === 'string') {
          walkNode(item, visitor, enterFunction)
        }
      }
    } else if (value && typeof value === 'object' && typeof value.type === 'string') {
      walkNode(value, visitor, enterFunction)
    }
  }
}

function walkAst(node, visitor, { enterFunction = true } = {}) {
  walkNode(node, visitor, enterFunction)
}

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
  // Canonical DSH primitives contract barrel: desktop app mirrors its exact
  // export surface in app/ui/src/primitives.js (enforced by primitives-parity.test.mjs)
  // and exposes it to third-party DSH plugins via dsh-client-bridge.js.
  'ds-bot/src/client/dsh-primitives.js',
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

function resolveCandidate(base, candidateCache = null) {
  if (candidateCache?.has(base)) return candidateCache.get(base)
  let found = null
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
    if (existsSync(cand) && statSync(cand).isFile()) {
      found = cand
      break
    }
  }
  if (candidateCache) candidateCache.set(base, found)
  return found
}

function resolveSpecifier(fromFile, spec, exportMap, candidateCache = null) {
  if (exportMap.has(spec)) return exportMap.get(spec)
  if (!spec.startsWith('.')) return null
  // Try normal relative resolution first, then plugin/client/app/repo roots for
  // esbuild stdin strings in tests (`resolveDir: PLUGIN` / `src/client` / `APP` / `REPO`).
  const roots = [dirname(fromFile), PLUGIN, join(PLUGIN, 'src', 'client'), join(REPO, 'app'), REPO]
  for (const baseDir of roots) {
    const found = resolveCandidate(resolve(baseDir, spec), candidateCache)
    if (found) return found
  }
  return null
}

const ESBUILD_TSCONFIG = { compilerOptions: { verbatimModuleSyntax: true } }

// Source extensions parsed into ASTs and audited for dead exports under ds-bot/src.
export const SRC_EXTS = ['.js', '.mjs', '.jsx', '.ts', '.tsx']

// Callees that receive JS/TS source strings as parser/assertion/UI fixtures
// rather than bundler entry snippets.
const NON_BUNDLE_CALLEES = new Set([
  'parseModule',
  'console',
  'assert',
  'RegExp',
  'Error',
  'React',
  'jsx',
  'jsxs',
  'jsxDEV',
  'String',
  'Boolean',
  'Object',
  'Array',
  'JSON',
])

export function stripCommentsForRegex(text) {
  let out = ''
  let i = 0
  const len = text.length
  while (i < len) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < len) {
        const c = text[i]
        out += c
        if (c === '\\' && i + 1 < len) {
          out += text[i + 1]
          i += 2
          continue
        }
        i++
        if (c === quote) break
      }
      continue
    }
    if (ch === '/' && next === '*') {
      out += ' '
      i += 2
      while (i < len && !(text[i] === '*' && text[i + 1] === '/')) i++
      i = Math.min(len, i + 2)
      continue
    }
    if (ch === '/' && next === '/') {
      out += ' '
      i += 2
      while (i < len && text[i] !== '\n') i++
      continue
    }
    out += ch
    i++
  }
  return out
}

export function parseSourceToAst(text, file) {
  const isTs = file.endsWith('.ts')
  const isTsx = file.endsWith('.tsx')
  const isJsx = file.endsWith('.jsx')
  const isJs = file.endsWith('.js') || file.endsWith('.mjs')
  if (!isJs && !isTs && !isTsx && !isJsx) return null

  if (isJs) {
    try {
      return parseModule(text, file)
    } catch {
      // Fall through to esbuild JSX transform for JSX-in-.js files.
    }
  }

  const loader = isTsx ? 'tsx' : (isTs ? 'ts' : 'jsx')
  try {
    const transformed = transformSync(text, {
      loader,
      tsconfigRaw: ESBUILD_TSCONFIG,
    })
    return parseModule(transformed.code, file)
  } catch {
    return null
  }
}

function getCalleeRootName(callee) {
  if (!callee) return null
  if (callee.type === 'Identifier') return callee.name
  if (callee.type === 'MemberExpression') return getCalleeRootName(callee.object)
  return null
}

function extractSingleParamTemplate(node, paramIndexByName) {
  if (!node || node.type !== 'TemplateLiteral') return null
  if (node.expressions.length !== 1 || node.quasis.length !== 2) return null
  const expr = node.expressions[0]
  if (expr?.type !== 'Identifier') return null
  const paramIndex = paramIndexByName.get(expr.name)
  if (paramIndex === undefined) return null
  const prefix = node.quasis[0].value.cooked ?? node.quasis[0].value.raw
  const suffix = node.quasis[1].value.cooked ?? node.quasis[1].value.raw
  return { paramIndex, prefix, suffix }
}

function collectParamTemplateHelpers(ast) {
  const helpers = new Map()
  const exported = new Map()

  const inspectFn = (name, fnNode, isExported) => {
    if (!name || !fnNode?.body) return
    const paramIndexByName = new Map()
    for (let idx = 0; idx < (fnNode.params ?? []).length; idx++) {
      const p = fnNode.params[idx]
      if (p?.type === 'Identifier') paramIndexByName.set(p.name, idx)
      else if (p?.type === 'AssignmentPattern' && p.left?.type === 'Identifier') {
        paramIndexByName.set(p.left.name, idx)
      }
    }
    if (paramIndexByName.size === 0) return

    const rules = []
    walkAst(fnNode.body, (node) => {
      if (node.type !== 'Property' || node.computed) return
      const key = node.key?.type === 'Identifier'
        ? node.key.name
        : (node.key?.type === 'Literal' ? node.key.value : null)
      if (key === 'entryPoints' && node.value?.type === 'ArrayExpression') {
        walkAst(node.value, (child) => {
          const tpl = extractSingleParamTemplate(child, paramIndexByName)
          if (tpl) rules.push({ ...tpl, kind: 'path' })
        })
      } else if (key === 'stdin' && node.value?.type === 'ObjectExpression') {
        const contentsProp = node.value.properties.find(p =>
          p.type === 'Property'
          && !p.computed
          && ((p.key?.type === 'Identifier' && p.key.name === 'contents')
            || (p.key?.type === 'Literal' && p.key.value === 'contents')))
        const tpl = extractSingleParamTemplate(contentsProp?.value, paramIndexByName)
        if (tpl) rules.push({ ...tpl, kind: 'snippet' })
      }
    })

    if (rules.length > 0) {
      helpers.set(name, rules)
      if (isExported) exported.set(name, rules)
    }
  }

  for (const node of ast.body) {
    const isExported = node.type === 'ExportNamedDeclaration'
    const decl = isExported ? node.declaration : node
    if (!decl) continue
    if (decl.type === 'FunctionDeclaration' && decl.id?.type === 'Identifier') {
      inspectFn(decl.id.name, decl, isExported)
    } else if (decl.type === 'VariableDeclaration') {
      for (const item of decl.declarations) {
        if (
          item.id?.type === 'Identifier'
          && (item.init?.type === 'ArrowFunctionExpression' || item.init?.type === 'FunctionExpression')
        ) {
          inspectFn(item.id.name, item.init, isExported)
        }
      }
    }
  }

  for (const node of ast.body) {
    if (node.type !== 'ExportNamedDeclaration' || node.source) continue
    for (const spec of node.specifiers ?? []) {
      const local = spec.local?.name
      const exp = spec.exported?.name ?? spec.exported?.value
      if (local && exp && helpers.has(local)) {
        exported.set(exp, helpers.get(local))
      }
    }
  }

  return { helpers, exported }
}

function isStaticTextCandidate(node) {
  if (!node) return false
  if (node.type === 'Literal') return typeof node.value === 'string'
  return node.type === 'TemplateLiteral'
    || node.type === 'Identifier'
    || (node.type === 'BinaryExpression' && node.operator === '+')
    || node.type === 'ArrayExpression'
    || (
      node.type === 'CallExpression'
      && node.callee?.type === 'MemberExpression'
      && !node.callee.computed
      && node.callee.property?.type === 'Identifier'
      && node.callee.property.name === 'join'
    )
}

function extractStaticText(node, env = null, visited = null) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'Identifier') {
    const bound = env?.[node.name]
    if (!bound || visited?.has(node.name)) return null
    const nextVisited = visited ? new Set(visited) : new Set()
    nextVisited.add(node.name)
    return extractStaticText(bound, env, nextVisited)
  }
  if (node.type === 'TemplateLiteral') {
    let out = ''
    for (let i = 0; i < node.quasis.length; i++) {
      out += node.quasis[i].value.cooked ?? node.quasis[i].value.raw
      if (i < node.expressions.length) {
        const exprVal = extractStaticText(node.expressions[i], env, visited)
        out += exprVal !== null ? exprVal : '\n'
      }
    }
    return out
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = extractStaticText(node.left, env, visited)
    if (left === null) return null
    const right = extractStaticText(node.right, env, visited)
    return right !== null ? left + right : null
  }
  if (
    node.type === 'CallExpression'
    && node.callee?.type === 'MemberExpression'
    && !node.callee.computed
    && node.callee.property?.type === 'Identifier'
    && node.callee.property.name === 'join'
  ) {
    let arrayNode = node.callee.object
    let nextVisited = visited
    if (arrayNode?.type === 'Identifier' && env?.[arrayNode.name] && !visited?.has(arrayNode.name)) {
      nextVisited = visited ? new Set(visited) : new Set()
      nextVisited.add(arrayNode.name)
      arrayNode = env[arrayNode.name]
    }
    if (arrayNode?.type === 'ArrayExpression') {
      const sep = node.arguments?.length > 0
        ? (extractStaticText(node.arguments[0], env, nextVisited) ?? '\n')
        : '\n'
      const parts = []
      for (const el of arrayNode.elements) {
        const part = extractStaticText(el, env, nextVisited)
        if (part !== null) parts.push(part)
      }
      return parts.join(sep)
    }
  }
  return null
}

// Regex fallback used only for non-AST files (.html, .cjs, or files that fail
// both Acorn and esbuild parsing). Known limitation: regex literals containing
// slashes or import-like text inside string literals in fallback files are not
// semantically parsed.
function collectImportsFromText(text, file, exportMap, add) {
  const cleaned = stripCommentsForRegex(text)
  const importRe = /\bimport\s+(?:type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]/g
  const exportFromRe = /\bexport\s+(?:type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]/g
  const dynImportRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g
  const entryPointRe = /\bentryPoints\s*:\s*\[([^\]]+)\]/g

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
}

function shadowMap(parent, boundNames) {
  let next = parent
  for (const name of boundNames) {
    if (next.has(name)) {
      if (next === parent) next = new Map(parent)
      next.delete(name)
    }
  }
  return next
}

function collectNamespaceAccesses(ast, nsTargets, add) {
  if (nsTargets.size === 0) return

  const nsArrays = new Map()
  const nsArrayInits = new Set()
  for (const stmt of ast.body) {
    // Exported namespace arrays (`export const MODULES = [modA]`) escape the
    // module and must not be added to `nsArrayInits`, so the walker marks their
    // elements as escaped (`'*'`).
    if (stmt.type !== 'VariableDeclaration' || stmt.kind !== 'const') continue
    for (const item of stmt.declarations) {
      if (
        item.id?.type === 'Identifier'
        && item.init?.type === 'ArrayExpression'
        && item.init.elements.length > 0
        && item.init.elements.every(el => el?.type === 'Identifier' && nsTargets.has(el.name))
      ) {
        const targets = [...new Set(item.init.elements.map(el => nsTargets.get(el.name)))]
        nsArrays.set(item.id.name, targets)
        nsArrayInits.add(item.init)
      }
    }
  }

  const markEscape = (targets) => {
    for (const target of targets) add(target, '*')
  }

  const visit = (node, nsEnv, arrEnv) => {
    if (!node || typeof node !== 'object') return
    if (
      node.type === 'ImportDeclaration'
      || node.type === 'ExportAllDeclaration'
      || node.type === 'MetaProperty'
      || node.type === 'BreakStatement'
      || node.type === 'ContinueStatement'
    ) {
      return
    }
    if (node.type === 'LabeledStatement') {
      if (node.body) visit(node.body, nsEnv, arrEnv)
      return
    }
    if (node.type === 'ExportNamedDeclaration') {
      if (!node.source) {
        if (node.declaration) visit(node.declaration, nsEnv, arrEnv)
        for (const spec of node.specifiers ?? []) {
          const local = spec.local?.name
          if (local && nsEnv.has(local)) markEscape(nsEnv.get(local))
          if (local && arrEnv.has(local)) markEscape(arrEnv.get(local))
        }
      }
      return
    }
    if (
      node.type === 'FunctionDeclaration'
      || node.type === 'FunctionExpression'
      || node.type === 'ArrowFunctionExpression'
    ) {
      const bound = []
      if (node.type === 'FunctionExpression' && node.id?.type === 'Identifier') {
        bound.push(node.id.name)
      }
      for (const param of node.params ?? []) collectPatternNames(param, bound)
      if (node.body) collectHoistedVarNames(node.body, bound)
      const fnNsEnv = shadowMap(nsEnv, bound)
      const fnArrEnv = shadowMap(arrEnv, bound)
      for (const param of node.params ?? []) {
        walkPatternExpressions(param, expr => visit(expr, fnNsEnv, fnArrEnv))
      }
      if (node.body) visit(node.body, fnNsEnv, fnArrEnv)
      return
    }
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      if (node.superClass) visit(node.superClass, nsEnv, arrEnv)
      const bound = node.type === 'ClassExpression' && node.id?.type === 'Identifier' ? [node.id.name] : []
      const classNsEnv = shadowMap(nsEnv, bound)
      const classArrEnv = shadowMap(arrEnv, bound)
      if (node.body) visit(node.body, classNsEnv, classArrEnv)
      return
    }
    if (node.type === 'CatchClause') {
      const bound = []
      if (node.param) collectPatternNames(node.param, bound)
      const catchNsEnv = shadowMap(nsEnv, bound)
      const catchArrEnv = shadowMap(arrEnv, bound)
      if (node.param) walkPatternExpressions(node.param, expr => visit(expr, catchNsEnv, catchArrEnv))
      if (node.body) visit(node.body, catchNsEnv, catchArrEnv)
      return
    }
    if (node.type === 'BlockStatement') {
      const bound = []
      for (const stmt of node.body) {
        if (stmt.type === 'VariableDeclaration') {
          for (const item of stmt.declarations) collectPatternNames(item.id, bound)
        } else if (
          (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration')
          && stmt.id?.type === 'Identifier'
        ) {
          bound.push(stmt.id.name)
        }
      }
      const blockNsEnv = shadowMap(nsEnv, bound)
      const blockArrEnv = shadowMap(arrEnv, bound)
      for (const stmt of node.body) visit(stmt, blockNsEnv, blockArrEnv)
      return
    }
    if (node.type === 'ForOfStatement') {
      if (
        node.right?.type === 'Identifier'
        && arrEnv.has(node.right.name)
        && node.left?.type === 'VariableDeclaration'
        && node.left.declarations.length === 1
        && node.left.declarations[0].id?.type === 'Identifier'
      ) {
        const loopVar = node.left.declarations[0].id.name
        const targets = arrEnv.get(node.right.name)
        const loopNsEnv = new Map(nsEnv)
        loopNsEnv.set(loopVar, targets)
        const loopArrEnv = shadowMap(arrEnv, [loopVar])
        if (node.body) visit(node.body, loopNsEnv, loopArrEnv)
        return
      }
      if (node.left?.type === 'VariableDeclaration') {
        const bound = []
        for (const item of node.left.declarations) collectPatternNames(item.id, bound)
        const forNsEnv = shadowMap(nsEnv, bound)
        const forArrEnv = shadowMap(arrEnv, bound)
        visit(node.left, forNsEnv, forArrEnv)
        if (node.right) visit(node.right, forNsEnv, forArrEnv)
        if (node.body) visit(node.body, forNsEnv, forArrEnv)
        return
      }
    }
    if (
      (node.type === 'ForStatement' && node.init?.type === 'VariableDeclaration')
      || (node.type === 'ForInStatement' && node.left?.type === 'VariableDeclaration')
    ) {
      const decl = node.type === 'ForStatement' ? node.init : node.left
      const bound = []
      for (const item of decl.declarations) collectPatternNames(item.id, bound)
      const forNsEnv = shadowMap(nsEnv, bound)
      const forArrEnv = shadowMap(arrEnv, bound)
      visit(decl, forNsEnv, forArrEnv)
      if (node.type === 'ForStatement') {
        if (node.test) visit(node.test, forNsEnv, forArrEnv)
        if (node.update) visit(node.update, forNsEnv, forArrEnv)
      } else if (node.right) {
        visit(node.right, forNsEnv, forArrEnv)
      }
      if (node.body) visit(node.body, forNsEnv, forArrEnv)
      return
    }
    if (node.type === 'VariableDeclarator') {
      if (node.init && nsArrayInits.has(node.init)) return
      if (
        node.init?.type === 'Identifier'
        && nsEnv.has(node.init.name)
        && node.id?.type === 'ObjectPattern'
      ) {
        const targets = nsEnv.get(node.init.name)
        let escaped = false
        for (const prop of node.id.properties) {
          if (prop.type === 'RestElement') {
            escaped = true
            break
          }
          if (prop.type === 'Property') {
            if (!prop.computed && prop.key?.type === 'Identifier') {
              for (const target of targets) add(target, prop.key.name)
            } else if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') {
              for (const target of targets) add(target, prop.key.value)
            } else {
              escaped = true
              break
            }
          }
        }
        if (escaped) markEscape(targets)
        walkPatternExpressions(node.id, expr => visit(expr, nsEnv, arrEnv))
        return
      }
      walkPatternExpressions(node.id, expr => visit(expr, nsEnv, arrEnv))
      if (node.init) visit(node.init, nsEnv, arrEnv)
      return
    }
    if (node.type === 'MemberExpression') {
      if (node.object?.type === 'Identifier' && nsEnv.has(node.object.name)) {
        const targets = nsEnv.get(node.object.name)
        if (!node.computed && node.property?.type === 'Identifier') {
          for (const target of targets) add(target, node.property.name)
          return
        }
        if (node.computed && node.property?.type === 'Literal' && typeof node.property.value === 'string') {
          for (const target of targets) add(target, node.property.value)
          return
        }
        markEscape(targets)
        if (node.computed && node.property) visit(node.property, nsEnv, arrEnv)
        return
      }
      visit(node.object, nsEnv, arrEnv)
      if (node.computed && node.property) visit(node.property, nsEnv, arrEnv)
      return
    }
    if (node.type === 'Property' || node.type === 'MethodDefinition' || node.type === 'PropertyDefinition') {
      if (node.computed && node.key) visit(node.key, nsEnv, arrEnv)
      if (node.value) visit(node.value, nsEnv, arrEnv)
      return
    }
    if (node.type === 'Identifier') {
      if (nsEnv.has(node.name)) markEscape(nsEnv.get(node.name))
      if (arrEnv.has(node.name)) markEscape(arrEnv.get(node.name))
      return
    }

    for (const key in node) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
      const value = node[key]
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const item = value[i]
          if (item && typeof item === 'object' && typeof item.type === 'string') {
            visit(item, nsEnv, arrEnv)
          }
        }
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        visit(value, nsEnv, arrEnv)
      }
    }
  }

  const initialNsEnv = new Map([...nsTargets.entries()].map(([name, target]) => [name, [target]]))
  visit(ast, initialNsEnv, nsArrays)
}

export function collectImportsFromAst(
  ast,
  file,
  exportMap,
  add,
  externalParamHelpers = null,
  onExportAll = null,
  options = null,
) {
  const candidateCache = options?.candidateCache ?? null
  const nsTargets = new Map()
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration' && typeof node.source?.value === 'string') {
      const target = resolveSpecifier(file, node.source.value, exportMap, candidateCache)
      if (!target) continue
      for (const spec of node.specifiers ?? []) {
        if (spec.type === 'ImportNamespaceSpecifier') {
          if (spec.local?.name) nsTargets.set(spec.local.name, target)
          else add(target, '*')
        } else if (spec.type === 'ImportDefaultSpecifier') {
          add(target, 'default')
        } else if (spec.type === 'ImportSpecifier') {
          const imported = spec.imported?.name ?? spec.imported?.value
          if (imported) add(target, imported)
        }
      }
    } else if (node.type === 'ExportNamedDeclaration' && typeof node.source?.value === 'string') {
      const target = resolveSpecifier(file, node.source.value, exportMap, candidateCache)
      if (!target) continue
      for (const spec of node.specifiers ?? []) {
        const local = spec.local?.name ?? spec.local?.value
        if (local) add(target, local)
      }
    } else if (node.type === 'ExportAllDeclaration' && typeof node.source?.value === 'string') {
      const target = resolveSpecifier(file, node.source.value, exportMap, candidateCache)
      if (target) {
        if (!node.exported && onExportAll) onExportAll(file, target)
        else add(target, '*')
      }
    }
  }

  collectNamespaceAccesses(ast, nsTargets, add)

  const localParamHelpers = options && 'localParamHelpers' in options
    ? options.localParamHelpers
    : collectParamTemplateHelpers(ast).helpers
  const paramHelpers = localParamHelpers?.size
    ? new Map(localParamHelpers)
    : new Map()
  if (externalParamHelpers) {
    for (const [name, rules] of externalParamHelpers) {
      if (!paramHelpers.has(name)) paramHelpers.set(name, rules)
    }
  }

  const parseSnippet = (snippet, allowRegexFallback = false) => {
    if (!snippet) return
    const snippetAst = parseSourceToAst(snippet, `${file}#stdin.js`)
    if (snippetAst) {
      collectImportsFromAst(snippetAst, file, exportMap, add, null, null, { candidateCache, localParamHelpers: null })
    } else if (allowRegexFallback) {
      collectImportsFromText(snippet, file, exportMap, add)
    }
  }

  const collectScopeBindings = (stmts, parentEnv) => {
    let env = parentEnv
    for (const stmt of stmts ?? []) {
      const decl = stmt?.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
      if (decl?.type !== 'VariableDeclaration') continue
      for (const item of decl.declarations) {
        if (item.id?.type === 'Identifier' && item.init) {
          if (isStaticTextCandidate(item.init)) {
            if (env === parentEnv) env = Object.create(parentEnv)
            env[item.id.name] = item.init
          } else if (parentEnv[item.id.name] !== undefined) {
            if (env === parentEnv) env = Object.create(parentEnv)
            env[item.id.name] = undefined
          }
        }
      }
    }
    return env
  }

  const visit = (node, env) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'Program' || node.type === 'BlockStatement') {
      const nextEnv = collectScopeBindings(node.body, env)
      for (let i = 0; i < node.body.length; i++) visit(node.body[i], nextEnv)
      return
    }
    if (
      node.type === 'FunctionDeclaration'
      || node.type === 'FunctionExpression'
      || node.type === 'ArrowFunctionExpression'
    ) {
      let fnEnv = env
      const paramNames = []
      for (const param of node.params ?? []) collectPatternNames(param, paramNames)
      for (const name of paramNames) {
        if (fnEnv[name] !== undefined) {
          if (fnEnv === env) fnEnv = Object.create(env)
          fnEnv[name] = undefined
        }
      }
      for (const param of node.params ?? []) visit(param, fnEnv)
      if (node.body) visit(node.body, fnEnv)
      return
    }
    if (node.type === 'ImportExpression') {
      const spec = extractStaticText(node.source, env)
      if (spec) {
        const target = resolveSpecifier(file, spec, exportMap, candidateCache)
        if (target) add(target, '*')
      }
      return
    }
    if (node.type === 'CallExpression') {
      if (node.callee?.type === 'Identifier' && paramHelpers.has(node.callee.name)) {
        for (const rule of paramHelpers.get(node.callee.name)) {
          const argVal = extractStaticText(node.arguments[rule.paramIndex], env)
          if (typeof argVal !== 'string') continue
          const expanded = `${rule.prefix}${argVal}${rule.suffix}`
          if (rule.kind === 'path') {
            const spec = expanded.startsWith('.') ? expanded : `./${expanded}`
            const target = resolveSpecifier(file, spec, exportMap, candidateCache)
            if (target) add(target, '*')
          } else {
            parseSnippet(expanded, true)
          }
        }
      }
      // Support both same-file and cross-file esbuild stdin wrappers (e.g.
      // `loadClientBundle("export { foo } from './src/client/bar.js'")`) by
      // parsing call-argument strings that contain valid ESM import/export
      // statements, without requiring a literal `stdin:` in the same file.
      const rootCallee = getCalleeRootName(node.callee)
      if (!NON_BUNDLE_CALLEES.has(rootCallee)) {
        for (const arg of node.arguments) {
          if (!isStaticTextCandidate(arg)) continue
          const snippet = extractStaticText(arg, env)
          if (snippet && /\b(?:import|export)\b[\s\S]*\bfrom\s+['"]/.test(snippet)) {
            parseSnippet(snippet, false)
          }
        }
      }
    } else if (node.type === 'Property' && !node.computed) {
      const key = node.key?.type === 'Identifier'
        ? node.key.name
        : (node.key?.type === 'Literal' ? node.key.value : null)
      if (key === 'entryPoints' && node.value?.type === 'ArrayExpression') {
        walkAst(node.value, (child) => {
          const val = extractStaticText(child, env)
          if (typeof val === 'string') {
            const spec = val.startsWith('.') ? val : `./${val}`
            const target = resolveSpecifier(file, spec, exportMap, candidateCache)
            if (target) add(target, '*')
            return false
          }
        })
      } else if (key === 'stdin' && node.value?.type === 'ObjectExpression') {
        const contentsProp = node.value.properties.find(p =>
          p.type === 'Property'
          && !p.computed
          && ((p.key?.type === 'Identifier' && p.key.name === 'contents')
            || (p.key?.type === 'Literal' && p.key.value === 'contents')))
        parseSnippet(extractStaticText(contentsProp?.value, env), true)
      }
    }

    for (const key in node) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
      const value = node[key]
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const item = value[i]
          if (item && typeof item === 'object' && typeof item.type === 'string') {
            visit(item, env)
          }
        }
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        visit(value, env)
      }
    }
  }
  visit(ast, Object.create(null))
}

export function propagateExportAll(exportAllEdges, importedFrom, publicEntries = new Set()) {
  const srcRoot = join(PLUGIN, 'src') + sep
  let changed = true
  while (changed) {
    changed = false
    for (const [fromFile, targets] of exportAllEdges) {
      const relPath = relative(REPO, fromFile).replaceAll('\\', '/')
      const isOpaqueSource = !fromFile.startsWith(srcRoot)
        || publicEntries.has(fromFile)
        || ALLOWLIST_FILES.has(relPath)
        || ALLOWLIST_PREFIXES.some(prefix => relPath.startsWith(prefix))
      const fromImps = importedFrom.get(fromFile)
      const namesToPropagate = (isOpaqueSource || fromImps?.has('*'))
        ? ['*']
        : (fromImps ? [...fromImps] : [])
      if (namesToPropagate.length === 0) continue
      for (const target of targets) {
        let targetSet = importedFrom.get(target)
        if (!targetSet) {
          targetSet = new Set()
          importedFrom.set(target, targetSet)
        }
        for (const name of namesToPropagate) {
          if (!targetSet.has(name)) {
            targetSet.add(name)
            changed = true
          }
        }
      }
    }
  }
}

function collectImports(allFiles, exportMap, publicEntries = new Set()) {
  const importedFrom = new Map()
  const add = (target, name) => {
    let set = importedFrom.get(target)
    if (!set) {
      set = new Set()
      importedFrom.set(target, set)
    }
    set.add(name)
  }
  const exportAllEdges = new Map()
  const addExportAll = (fromFile, toFile) => {
    let set = exportAllEdges.get(fromFile)
    if (!set) {
      set = new Set()
      exportAllEdges.set(fromFile, set)
    }
    set.add(toFile)
  }

  const parsedFiles = []
  const astByFile = new Map()
  const exportedParamHelpersByFile = new Map()
  const candidateCache = new Map()

  for (const file of allFiles) {
    const text = readFileSync(file, 'utf8')
    const ast = parseSourceToAst(text, file)
    if (ast) {
      let localParamHelpers = null
      if (text.includes('entryPoints') || text.includes('stdin')) {
        const collected = collectParamTemplateHelpers(ast)
        if (collected.helpers.size > 0) localParamHelpers = collected.helpers
        if (collected.exported.size > 0) exportedParamHelpersByFile.set(file, collected.exported)
      }
      parsedFiles.push({ file, ast, localParamHelpers })
      astByFile.set(file, ast)
    } else {
      collectImportsFromText(text, file, exportMap, add)
    }
  }

  for (const { file, ast, localParamHelpers } of parsedFiles) {
    const externalParamHelpers = new Map()
    for (const node of ast.body) {
      if (node.type !== 'ImportDeclaration' || typeof node.source?.value !== 'string') continue
      const target = resolveSpecifier(file, node.source.value, exportMap, candidateCache)
      const exported = target ? exportedParamHelpersByFile.get(target) : null
      if (!exported) continue
      for (const spec of node.specifiers ?? []) {
        if (spec.type === 'ImportSpecifier') {
          const importedName = spec.imported?.name ?? spec.imported?.value
          const localName = spec.local?.name
          if (importedName && localName && exported.has(importedName)) {
            externalParamHelpers.set(localName, exported.get(importedName))
          }
        }
      }
    }
    collectImportsFromAst(ast, file, exportMap, add, externalParamHelpers, addExportAll, {
      candidateCache,
      localParamHelpers,
    })
  }

  // Propagate `export * from` edges from internal src barrels to their targets.
  propagateExportAll(exportAllEdges, importedFrom, publicEntries)

  return { importedFrom, astByFile }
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

function collectHoistedVarNames(fnBody, out) {
  walkAst(fnBody, (node) => {
    if (node.type === 'VariableDeclaration' && node.kind === 'var') {
      for (const item of node.declarations) collectPatternNames(item.id, out)
    }
  }, { enterFunction: false })
}

export function countIdentifierUses(ast, names) {
  const counts = new Map([...names].map(name => [name, 0]))

  const addShadowed = (parent, boundNames) => {
    let next = parent
    for (const name of boundNames) {
      if (counts.has(name) && !next.has(name)) {
        if (next === parent) next = new Set(parent)
        next.add(name)
      }
    }
    return next
  }

  const visit = (root, shadowed) => {
    walkAst(root, (node) => {
      if (node.type === 'ImportDeclaration') return false
      if (node.type === 'ExportAllDeclaration') return false
      if (node.type === 'MetaProperty') return false
      if (node.type === 'BreakStatement' || node.type === 'ContinueStatement') return false
      if (node.type === 'LabeledStatement') {
        if (node.body) visit(node.body, shadowed)
        return false
      }
      if (node.type === 'ExportNamedDeclaration') {
        if (node.declaration) visit(node.declaration, shadowed)
        return false
      }
      if (
        node.type === 'FunctionDeclaration'
        || node.type === 'FunctionExpression'
        || node.type === 'ArrowFunctionExpression'
      ) {
        const bound = []
        if (node.type === 'FunctionExpression' && node.id?.type === 'Identifier') {
          bound.push(node.id.name)
        }
        for (const param of node.params ?? []) collectPatternNames(param, bound)
        if (node.body) collectHoistedVarNames(node.body, bound)
        const fnShadowed = addShadowed(shadowed, bound)
        for (const param of node.params ?? []) {
          walkPatternExpressions(param, expr => visit(expr, fnShadowed))
        }
        if (node.body) visit(node.body, fnShadowed)
        return false
      }
      if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
        if (node.superClass) visit(node.superClass, shadowed)
        const classShadowed = node.type === 'ClassExpression' && node.id?.type === 'Identifier'
          ? addShadowed(shadowed, [node.id.name])
          : shadowed
        if (node.body) visit(node.body, classShadowed)
        return false
      }
      if (node.type === 'CatchClause') {
        const bound = []
        if (node.param) collectPatternNames(node.param, bound)
        const catchShadowed = addShadowed(shadowed, bound)
        if (node.param) walkPatternExpressions(node.param, expr => visit(expr, catchShadowed))
        if (node.body) visit(node.body, catchShadowed)
        return false
      }
      if (node.type === 'BlockStatement') {
        const bound = []
        for (const stmt of node.body) {
          if (stmt.type === 'VariableDeclaration') {
            for (const item of stmt.declarations) collectPatternNames(item.id, bound)
          } else if (
            (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration')
            && stmt.id?.type === 'Identifier'
          ) {
            bound.push(stmt.id.name)
          }
        }
        const blockShadowed = addShadowed(shadowed, bound)
        for (const stmt of node.body) visit(stmt, blockShadowed)
        return false
      }
      if (
        (node.type === 'ForStatement' && node.init?.type === 'VariableDeclaration')
        || ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left?.type === 'VariableDeclaration')
      ) {
        const decl = node.type === 'ForStatement' ? node.init : node.left
        const bound = []
        for (const item of decl.declarations) collectPatternNames(item.id, bound)
        const forShadowed = addShadowed(shadowed, bound)
        visit(decl, forShadowed)
        if (node.type === 'ForStatement') {
          if (node.test) visit(node.test, forShadowed)
          if (node.update) visit(node.update, forShadowed)
        } else if (node.right) {
          visit(node.right, forShadowed)
        }
        if (node.body) visit(node.body, forShadowed)
        return false
      }
      if (node.type === 'VariableDeclarator') {
        walkPatternExpressions(node.id, expr => visit(expr, shadowed))
        if (node.init) visit(node.init, shadowed)
        return false
      }
      if (node.type === 'MemberExpression' && !node.computed) {
        visit(node.object, shadowed)
        return false
      }
      if ((node.type === 'Property' || node.type === 'MethodDefinition' || node.type === 'PropertyDefinition') && !node.computed) {
        if (node.value) visit(node.value, shadowed)
        return false
      }
      if (node.type === 'Identifier' && counts.has(node.name) && !shadowed.has(node.name)) {
        counts.set(node.name, counts.get(node.name) + 1)
      }
    })
  }
  visit(ast, new Set())
  return counts
}

export function findDeadExports() {
  const { entries: publicEntries, exportMap } = loadPublicEntrypoints()
  const scanFiles = walk(REPO, ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.html'])
    .filter(file => !GENERATED_FILES.has(file))
  const { importedFrom, astByFile } = collectImports(scanFiles, exportMap, publicEntries)

  const srcFiles = walk(join(PLUGIN, 'src'), SRC_EXTS)
    .filter(file => !file.endsWith('.d.ts'))
  const issues = []

  for (const file of srcFiles) {
    if (publicEntries.has(file)) continue
    const relPath = relative(REPO, file).replaceAll('\\', '/')
    if (ALLOWLIST_FILES.has(relPath) || ALLOWLIST_PREFIXES.some(prefix => relPath.startsWith(prefix))) continue

    const imps = importedFrom.get(file)
    if (imps?.has('*')) continue

    const ast = astByFile.get(file) ?? parseSourceToAst(readFileSync(file, 'utf8'), relPath)
    if (!ast) continue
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

export function isDirectExecution(argv1 = process.argv[1], metaUrl = import.meta.url) {
  if (!argv1) return false
  const entry = resolve(argv1)
  const self = fileURLToPath(metaUrl)
  if (entry === self) return true
  try {
    return realpathSync(entry) === realpathSync(self)
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  const issues = findDeadExports()
  if (issues.length > 0) {
    console.error(`check-dead-exports: found ${issues.length} dead export(s):`)
    for (const issue of issues) {
      console.error(`  ${issue.file}: ${issue.symbol} (${issue.reason})`)
    }
    process.exit(1)
  }
}
