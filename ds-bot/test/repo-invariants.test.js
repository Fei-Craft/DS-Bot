// Executable AST-backed guards for AGENTS.md Hard Rules 1 (DSH boundary), 5 (test data isolation),
// Git/PR authorship & changelog hygiene, and issue-triage CLI invariants.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import * as acorn from 'acorn'
import {
  evaluatePrHygiene,
  validateBranchName,
  validateChangelogGuard,
  validateCommitAuthorship,
} from '../../scripts/check-pr-hygiene.mjs'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')

const FORBIDDEN_DSH_SPEC_RE = /^(?:@deepseek-ai\/[^/]+\/(?:src|dist|lib|internal)\/|.*node_modules\/@deepseek-ai\/|\.\.?\/.*deepseek-harness\/)/
const LIVE_FS_CALLS = new Set([
  'readFileSync', 'writeFileSync', 'rmSync', 'unlinkSync', 'mkdirSync',
  'openSync', 'appendFileSync', 'cpSync', 'copyFileSync', 'renameSync',
  'readFile', 'writeFile', 'rm', 'unlink', 'mkdir', 'open', 'appendFile', 'cp', 'copyFile', 'rename',
])
const LIVE_EXPLICIT_HOME_RE = /^~\/\.(?:dsh|ds-bot)(?:\/|$)|Agent[/\\]dsbot/
const LIVE_REL_DIR_RE = /(?:^|[/\\])\.(?:dsh|ds-bot)(?:[/\\]|$)/
const HOME_ENV_KEYS = new Set(['HOME', 'USERPROFILE'])

function parseModule(source) {
  return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const [k, v] of Object.entries(node)) {
    if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
    if (Array.isArray(v)) {
      for (const item of v) if (item && typeof item.type === 'string') walkAst(item, visit)
    } else if (v && typeof v.type === 'string') {
      walkAst(v, visit)
    }
  }
}

function staticString(node) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw ?? ''
  }
  return null
}

function calleeName(node) {
  if (!node) return ''
  if (node.type === 'Identifier') return node.name
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return node.property.name
  }
  return ''
}

export function findForbiddenDshImports(file, source) {
  const ast = parseModule(source)
  const hits = []
  walkAst(ast, (node) => {
    let spec = null
    if (
      (node.type === 'ImportDeclaration'
        || node.type === 'ExportNamedDeclaration'
        || node.type === 'ExportAllDeclaration')
      && node.source
    ) {
      spec = staticString(node.source)
    } else if (node.type === 'ImportExpression') {
      spec = staticString(node.source)
    } else if (node.type === 'CallExpression' && calleeName(node.callee) === 'require' && node.arguments.length >= 1) {
      spec = staticString(node.arguments[0])
    }
    if (spec && FORBIDDEN_DSH_SPEC_RE.test(spec)) {
      hits.push(`${file}: forbidden internal DSH import "${spec}"`)
    }
  })
  return hits
}

function isHomeEnvMember(node) {
  if (!node || node.type !== 'MemberExpression') return false
  const obj = node.object
  if (!obj || obj.type !== 'MemberExpression') return false
  if (obj.object?.type !== 'Identifier' || obj.object.name !== 'process') return false
  if (obj.computed || obj.property?.type !== 'Identifier' || obj.property.name !== 'env') return false
  const key = !node.computed && node.property?.type === 'Identifier'
    ? node.property.name
    : staticString(node.property)
  return Boolean(key && HOME_ENV_KEYS.has(key))
}

function exprHasTemplateRelUserDir(node) {
  if (!node || node.type !== 'TemplateLiteral') return false
  return node.quasis.some((q) => {
    const raw = q.value.cooked ?? q.value.raw ?? ''
    return /(?:^|[/\\])\.(?:dsh|ds-bot)(?:[/\\]|$)/.test(raw)
  })
}

function exprHasTemplateExplicitHome(node) {
  if (!node || node.type !== 'TemplateLiteral') return false
  return node.quasis.some((q) => {
    const raw = q.value.cooked ?? q.value.raw ?? ''
    return /^~\/\.(?:dsh|ds-bot)(?:[/\\]|$)|Agent[/\\]dsbot/.test(raw)
  })
}

const SCOPE_NODE_TYPES = new Set([
  'Program',
  'BlockStatement',
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
])

function lookupScope(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].has(name)) return scopes[i].get(name)
  }
  return null
}

function exprTaint(node, scopes) {
  let sawHome = false
  let sawRelUserDir = false
  let sawExplicitHome = false
  let sawLivePathVar = false
  walkAst(node, (n) => {
    const str = staticString(n)
    if (str) {
      if (LIVE_EXPLICIT_HOME_RE.test(str)) sawExplicitHome = true
      if (LIVE_REL_DIR_RE.test(str)) sawRelUserDir = true
    }
    if (exprHasTemplateExplicitHome(n)) sawExplicitHome = true
    if (exprHasTemplateRelUserDir(n)) sawRelUserDir = true
    if (n.type === 'CallExpression' && calleeName(n.callee) === 'homedir') sawHome = true
    if (isHomeEnvMember(n)) sawHome = true
    if (n.type === 'Identifier') {
      const state = lookupScope(scopes, n.name)
      if (state?.isHome) sawHome = true
      if (state?.isLivePath) sawLivePathVar = true
    }
  })
  return {
    isHome: sawHome && !sawRelUserDir && !sawExplicitHome && !sawLivePathVar,
    isLivePath: sawLivePathVar || sawExplicitHome || (sawHome && sawRelUserDir),
  }
}

export function findLiveUserDataAccess(file, source) {
  const ast = parseModule(source)
  const hits = []
  const scopes = []

  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    const pushed = SCOPE_NODE_TYPES.has(node.type)
    if (pushed) scopes.push(new Map())
    const currentScope = scopes[scopes.length - 1]

    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
      currentScope.set(node.id.name, node.init ? exprTaint(node.init, scopes) : { isHome: false, isLivePath: false })
    } else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
      const next = exprTaint(node.right, scopes)
      let targetScope = currentScope
      for (let i = scopes.length - 1; i >= 0; i -= 1) {
        if (scopes[i].has(node.left.name)) { targetScope = scopes[i]; break }
      }
      targetScope.set(node.left.name, next)
    } else if (node.type === 'CallExpression') {
      const fn = calleeName(node.callee)
      if (LIVE_FS_CALLS.has(fn) && node.arguments.length > 0) {
        const matched = node.arguments.some(arg => exprTaint(arg, scopes).isLivePath)
        if (matched) {
          hits.push(`${file}: ${fn}() directly targets live user DSH/DS Bot data`)
        }
      }
    }

    for (const [k, v] of Object.entries(node)) {
      if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
      if (Array.isArray(v)) {
        for (const item of v) if (item && typeof item.type === 'string') visit(item)
      } else if (v && typeof v.type === 'string') {
        visit(v)
      }
    }

    if (pushed) scopes.pop()
  }

  visit(ast)
  return hits
}

test('Hard Rule 1: runtime code imports only documented @deepseek-ai/* entry points (no deep internal or deepseek-harness paths)', () => {
  const roots = [
    { prefix: 'ds-bot/src', dir: join(PLUGIN, 'src') },
    { prefix: 'app/src', dir: join(REPO, 'app', 'src') },
    { prefix: 'app/ui/src', dir: join(REPO, 'app', 'ui', 'src') },
    { prefix: 'app/engine', dir: join(REPO, 'app', 'engine') },
  ]
  const violations = []
  for (const root of roots) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!/\.[cm]?js$/.test(rel) || rel.includes('node_modules/')) continue
      const text = readFileSync(join(root.dir, rel), 'utf8')
      violations.push(...findForbiddenDshImports(`${root.prefix}/${rel}`, text))
    }
  }
  for (const top of ['plugin.js', 'index.js', 'web-search.js', 'web-fetch.js', 'code-mode.js']) {
    violations.push(...findForbiddenDshImports(`ds-bot/${top}`, readFileSync(join(PLUGIN, top), 'utf8')))
  }
  assert.deepEqual(violations, [])

  // Negative & positive self-checks.
  assert.equal(findForbiddenDshImports('a.js', "import x from '@deepseek-ai/dsh/src/internal.js'").length, 1)
  assert.equal(findForbiddenDshImports('b.js', "import y from '../../deepseek-harness/packages/dsh/index.js'").length, 1)
  assert.equal(findForbiddenDshImports('c.js', "import z from '@deepseek-ai/dsh/profile-boot'").length, 0)
  assert.equal(findForbiddenDshImports('d.js', "const s = '@deepseek-ai/dsh/src/internal.js'").length, 0)
})

test('Hard Rule 5: tests and test helpers never perform direct filesystem operations on ~/.dsh, ~/.ds-bot, or ~/Agent/dsbot', () => {
  const testRoots = [
    { prefix: 'ds-bot/test', dir: join(PLUGIN, 'test') },
    { prefix: 'app/test', dir: join(REPO, 'app', 'test') },
  ]
  const violations = []
  for (const root of testRoots) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!/\.[cm]?js$/.test(rel) || rel === 'repo-invariants.test.js') continue
      const text = readFileSync(join(root.dir, rel), 'utf8')
      violations.push(...findLiveUserDataAccess(`${root.prefix}/${rel}`, text))
    }
  }
  assert.deepEqual(violations, [])

  // Negative & positive self-checks (first-arg, second-arg destination, copyFileSync, hoisted homedir/HOME, + concat, hoisted path; tmpdir & quoted fixture ignored).
  assert.equal(findLiveUserDataAccess('bad1.test.js', "writeFileSync(join(homedir(), '.dsh', 'state.json'), '{}')").length, 1)
  assert.equal(findLiveUserDataAccess('bad2.test.js', "cpSync(backupDir, join(homedir(), '.ds-bot', 'state.json'))").length, 1)
  assert.equal(findLiveUserDataAccess('bad3.test.js', "const home = homedir(); copyFileSync(src, join(home, '.dsh', 'cfg.json'))").length, 1)
  assert.equal(findLiveUserDataAccess('bad4.test.js', "const target = `${process.env.HOME}/.ds-bot/state.json`; rmSync(target)").length, 1)
  assert.equal(findLiveUserDataAccess('bad5.test.js', "writeFileSync('~/.dsh/state.json', '{}')").length, 1)
  assert.equal(findLiveUserDataAccess('bad6.test.js', "const target = process.env.HOME + '/.ds-bot/state.json'; rmSync(target)").length, 1)
  assert.equal(findLiveUserDataAccess('bad7.test.js', "readFileSync(homedir() + '/.dsh/config.json')").length, 1)
  assert.equal(findLiveUserDataAccess('ok1.test.js', "mkdirSync(join(tmpDir, '.dsh', 'sessions'), { recursive: true })").length, 0)
  assert.equal(findLiveUserDataAccess('ok2.test.js', 'const fixture = "readFileSync(join(homedir(), \'.dsh\'))"').length, 0)
})

test('PR hygiene validator enforces branch naming, human-only authorship, and non-release CHANGELOG protection', () => {
  assert.deepEqual(validateBranchName('fix/123-scroll'), [])
  assert.equal(validateBranchName('dev/oops').length, 1)

  assert.deepEqual(validateCommitAuthorship([
    {
      sha: 'abc1234',
      authorName: 'Claude Shannon',
      authorEmail: '12345+cshannon@users.noreply.github.com',
      committerName: 'Devin Smith',
      committerEmail: '67890+dsmith@users.noreply.github.com',
      body: 'Fix scroll\n\nFixes #42\nReported-by: @alice\nCo-authored-by: alice <67890+alice@users.noreply.github.com>\n',
    },
    {
      sha: 'bcd2345',
      authorName: 'dependabot[bot]',
      authorEmail: '49699333+dependabot[bot]@users.noreply.github.com',
      committerName: 'GitHub',
      committerEmail: 'noreply@github.com',
      body: 'Bump dependency\n',
    },
  ]), [])

  const aiErrors = validateCommitAuthorship([
    {
      sha: 'def5678',
      authorName: 'Claude',
      authorEmail: 'noreply@anthropic.com',
      committerName: 'devin-ai-integration[bot]',
      committerEmail: 'jane@example.com',
      body: 'Fix bug\n\nCo-authored-by: GitHub Copilot <copilot@github.com>\nCo-authored-by: Claude Opus <opus@example.com>\n',
    },
  ])
  assert.ok(aiErrors.length >= 5, `expected author + email + committer + co-author rejections, got: ${aiErrors}`)

  assert.equal(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', branch: 'feat/foo', isReleasePr: false }).length, 1)
  assert.equal(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', branch: 'release/not-a-release', isReleasePr: false }).length, 1)
  assert.equal(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', branch: 'chore/release-notes-cleanup', isReleasePr: false }).length, 1)
  assert.deepEqual(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'main', isReleasePr: true }), [])
  assert.deepEqual(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', branch: 'chore/merge-main-0.4.14' }), [])
  assert.deepEqual(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', branch: 'chore/release-0.4.15' }), [])
  assert.equal(evaluatePrHygiene({ branch: 'feat/1-ok', baseBranch: 'dev', changedFiles: ['ds-bot/index.js'], commits: [] }).ok, true)
})

test('issue-triage snapshot helpers enforce case-sensitive single priority and completeness audits', async () => {
  const snapPath = join(REPO, '.agents', 'skills', 'issue-triage', 'scripts', 'snapshot.mjs')
  if (!existsSync(snapPath)) return
  const { computePriorityLabelEdit, auditOpenIssues } = await import(pathToFileURL(snapPath).href)

  assert.deepEqual(computePriorityLabelEdit(['bug', 'P3'], 'P1'), { add: ['P1'], remove: ['P3'] })
  assert.deepEqual(computePriorityLabelEdit(['bug', 'P2', 'P3'], 'P2'), { add: [], remove: ['P3'] })
  assert.throws(() => computePriorityLabelEdit(['bug'], 'p1'), /Invalid priority label/)

  const now = Date.parse('2026-12-19T00:00:00Z')
  const findings = auditOpenIssues([
    { number: 1, title: 'Clean', labels: [{ name: 'bug' }, { name: 'P2' }], createdAt: '2026-12-18T00:00:00Z', author: { login: 'a' }, comments: [] },
    { number: 2, title: 'Missing both', labels: [], createdAt: '2026-12-18T00:00:00Z', author: { login: 'a' }, comments: [] },
    { number: 3, title: 'Double P', labels: [{ name: 'bug' }, { name: 'P1' }, { name: 'P2' }], createdAt: '2026-12-18T00:00:00Z', author: { login: 'a' }, comments: [] },
    { number: 4, title: 'Stale', labels: [{ name: 'bug' }, { name: 'P2' }, { name: 'needs-info' }], createdAt: '2026-11-01T00:00:00Z', author: { login: 'a' }, comments: [] },
  ], now)
  assert.deepEqual(findings.map(f => [f.number, f.problems]), [
    [2, ['no type', 'no priority']],
    [3, ['priorities P1+P2']],
    [4, ['needs-info, reporter silent 48d']],
  ])
})

test('MAIN_ONLY_TOOLS stays bound directly to BUILTIN_PACKS["team-admin"].tools (single source of truth)', () => {
  const toolsSource = readFileSync(join(PLUGIN, 'src', 'host', 'tools.js'), 'utf8')
  assert.match(
    toolsSource,
    /const\s+MAIN_ONLY_TOOLS\s*=\s*BUILTIN_PACKS\[['"]team-admin['"]\]\.tools\b/,
    'MAIN_ONLY_TOOLS must not diverge from BUILTIN_PACKS["team-admin"].tools; register new Main-Bot tools inside the team-admin pack',
  )
})

function isImportMetaUrl(node) {
  if (
    !node
    || node.type !== 'MemberExpression'
    || node.object?.type !== 'MetaProperty'
    || node.object.meta?.name !== 'import'
    || node.object.property?.name !== 'meta'
  ) return false
  if (!node.computed) return node.property?.type === 'Identifier' && node.property.name === 'url'
  return staticString(node.property) === 'url'
}

function memberPropName(node) {
  if (!node || node.type !== 'MemberExpression') return null
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name
  return staticString(node.property)
}

function isUrlModuleSpecifier(node) {
  const spec = staticString(node)
  return spec === 'node:url' || spec === 'url'
}

function isUrlRequireCall(node) {
  return Boolean(
    node
    && node.type === 'CallExpression'
    && calleeName(node.callee) === 'require'
    && node.arguments.length >= 1
    && isUrlModuleSpecifier(node.arguments[0]),
  )
}

function isUrlDynamicImport(node) {
  if (!node) return false
  const inner = node.type === 'AwaitExpression' ? node.argument : node
  return Boolean(inner && inner.type === 'ImportExpression' && isUrlModuleSpecifier(inner.source))
}

function collectPatternIdentifiers(pattern, out) {
  if (!pattern) return
  if (pattern.type === 'Identifier') {
    out.push(pattern.name)
  } else if (pattern.type === 'AssignmentPattern') {
    collectPatternIdentifiers(pattern.left, out)
  } else if (pattern.type === 'RestElement') {
    collectPatternIdentifiers(pattern.argument, out)
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements) {
      if (el) collectPatternIdentifiers(el, out)
    }
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'RestElement') collectPatternIdentifiers(prop.argument, out)
      else if (prop.type === 'Property') collectPatternIdentifiers(prop.value, out)
    }
  }
}

const LEGACY_META_SCOPE_TYPES = new Set([
  ...SCOPE_NODE_TYPES,
  'CatchClause',
  'SwitchStatement',
  'StaticBlock',
])

const VAR_SCOPE_NODE_TYPES = new Set([
  'Program',
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'StaticBlock',
])

function collectVarHoistedNames(node, out) {
  if (!node || typeof node !== 'object') return
  if (
    node.type === 'FunctionDeclaration'
    || node.type === 'FunctionExpression'
    || node.type === 'ArrowFunctionExpression'
    || node.type === 'StaticBlock'
  ) return
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const decl of node.declarations) {
      collectPatternIdentifiers(decl.id, out)
    }
    return
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
    if (Array.isArray(v)) {
      for (const item of v) if (item && typeof item.type === 'string') collectVarHoistedNames(item, out)
    } else if (v && typeof v.type === 'string') {
      collectVarHoistedNames(v, out)
    }
  }
}

function collectDirectLexicalNames(stmts, scope) {
  if (!Array.isArray(stmts)) return
  for (const raw of stmts) {
    if (!raw) continue
    const stmt = (
      (raw.type === 'ExportNamedDeclaration' || raw.type === 'ExportDefaultDeclaration')
      && raw.declaration
    ) ? raw.declaration : raw
    if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id?.name) {
      scope.set(stmt.id.name, 'other')
    } else if (stmt.type === 'VariableDeclaration' && stmt.kind !== 'var') {
      const names = []
      for (const decl of stmt.declarations) collectPatternIdentifiers(decl.id, names)
      for (const name of names) scope.set(name, 'other')
    }
  }
}

export function findLegacyImportMetaUrl(file, source) {
  const ast = parseModule(source)
  const hits = []
  // Implicit global scope preserves detection of bare fileURLToPath(import.meta.url)
  // snippets while allowing module/local declarations or imports to shadow it.
  const scopes = [new Map([['fileURLToPath', 'fileURLToPath']])]
  const varScopeIndices = [0]
  let currentVarKind = null

  const isUrlNamespaceExpr = (expr) => (
    isUrlRequireCall(expr)
    || isUrlDynamicImport(expr)
    || (expr?.type === 'Identifier' && lookupScope(scopes, expr.name) === 'urlNamespace')
  )

  const isFileUrlToPathExpr = (expr) => {
    if (!expr) return false
    if (expr.type === 'Identifier') return lookupScope(scopes, expr.name) === 'fileURLToPath'
    if (expr.type === 'MemberExpression') {
      return memberPropName(expr) === 'fileURLToPath' && isUrlNamespaceExpr(expr.object)
    }
    return false
  }

  const isImportMetaUrlExpr = (expr) => (
    isImportMetaUrl(expr)
    || (expr?.type === 'Identifier' && lookupScope(scopes, expr.name) === 'importMetaUrl')
  )

  const classifyExpr = (expr) => {
    if (!expr) return 'other'
    if (isUrlNamespaceExpr(expr)) return 'urlNamespace'
    if (isFileUrlToPathExpr(expr)) return 'fileURLToPath'
    if (isImportMetaUrlExpr(expr)) return 'importMetaUrl'
    return 'other'
  }

  const setBinding = (name, kind, { isAssignment = false, isVar = false } = {}) => {
    const currentScope = scopes[scopes.length - 1]
    if (!isAssignment) {
      const targetScope = isVar ? scopes[varScopeIndices[varScopeIndices.length - 1]] : currentScope
      targetScope.set(name, kind)
      return
    }
    for (let i = scopes.length - 1; i >= 1; i -= 1) {
      if (scopes[i].has(name)) {
        scopes[i].set(name, kind)
        return
      }
    }
    currentScope.set(name, kind)
  }

  const bindPattern = (pattern, init, opts = {}) => {
    if (!pattern) return
    if (pattern.type === 'Identifier') {
      setBinding(pattern.name, classifyExpr(init), opts)
      return
    }
    const names = []
    collectPatternIdentifiers(pattern, names)
    for (const name of names) setBinding(name, 'other', opts)
    if (pattern.type === 'ObjectPattern' && init && isUrlNamespaceExpr(init)) {
      for (const prop of pattern.properties) {
        if (prop.type !== 'Property') continue
        const keyName = !prop.computed && prop.key?.type === 'Identifier' ? prop.key.name : staticString(prop.key)
        if (keyName !== 'fileURLToPath') continue
        const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value
        if (target?.type === 'Identifier') {
          setBinding(target.name, 'fileURLToPath', opts)
        }
      }
    }
  }

  const visitChildren = (node) => {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
      if (Array.isArray(v)) {
        for (const item of v) if (item && typeof item.type === 'string') visit(item)
      } else if (v && typeof v.type === 'string') {
        visit(v)
      }
    }
  }

  const visit = (node) => {
    if (!node || typeof node !== 'object') return

    if (node.type === 'FunctionDeclaration' && node.id?.name) {
      setBinding(node.id.name, 'other')
    } else if (node.type === 'ClassDeclaration' && node.id?.name) {
      setBinding(node.id.name, 'other')
    }

    const pushed = LEGACY_META_SCOPE_TYPES.has(node.type)
    const pushedVarScope = pushed && VAR_SCOPE_NODE_TYPES.has(node.type)
    if (pushed) scopes.push(new Map())
    if (pushedVarScope) varScopeIndices.push(scopes.length - 1)

    if (node.type === 'Program') {
      const currentScope = scopes[scopes.length - 1]
      const varNames = []
      for (const stmt of node.body) collectVarHoistedNames(stmt, varNames)
      for (const name of varNames) currentScope.set(name, 'other')
      collectDirectLexicalNames(node.body, currentScope)
      for (const stmt of node.body) {
        if (stmt.type !== 'ImportDeclaration') continue
        const isUrl = isUrlModuleSpecifier(stmt.source)
        for (const spec of stmt.specifiers) {
          if (!spec.local?.name) continue
          const importedName = spec.imported?.type === 'Identifier' ? spec.imported.name : staticString(spec.imported)
          if (isUrl && spec.type === 'ImportSpecifier' && importedName === 'fileURLToPath') {
            setBinding(spec.local.name, 'fileURLToPath')
          } else if (isUrl && (spec.type === 'ImportNamespaceSpecifier' || spec.type === 'ImportDefaultSpecifier')) {
            setBinding(spec.local.name, 'urlNamespace')
          } else {
            setBinding(spec.local.name, 'other')
          }
        }
      }
    } else if (node.type === 'BlockStatement') {
      collectDirectLexicalNames(node.body, scopes[scopes.length - 1])
    } else if (node.type === 'StaticBlock') {
      const currentScope = scopes[scopes.length - 1]
      const varNames = []
      for (const stmt of node.body) collectVarHoistedNames(stmt, varNames)
      for (const name of varNames) currentScope.set(name, 'other')
      collectDirectLexicalNames(node.body, currentScope)
    } else if (node.type === 'SwitchStatement') {
      const caseStmts = node.cases.flatMap((c) => c.consequent)
      collectDirectLexicalNames(caseStmts, scopes[scopes.length - 1])
    } else if (
      (node.type === 'ForStatement' && node.init?.type === 'VariableDeclaration' && node.init.kind !== 'var')
      || ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left?.type === 'VariableDeclaration' && node.left.kind !== 'var')
    ) {
      const declNode = node.type === 'ForStatement' ? node.init : node.left
      const names = []
      for (const decl of declNode.declarations) collectPatternIdentifiers(decl.id, names)
      for (const name of names) scopes[scopes.length - 1].set(name, 'other')
    } else if (
      node.type === 'FunctionDeclaration'
      || node.type === 'FunctionExpression'
      || node.type === 'ArrowFunctionExpression'
    ) {
      const currentScope = scopes[scopes.length - 1]
      if (node.type === 'FunctionExpression' && node.id?.name) {
        setBinding(node.id.name, 'other')
      }
      for (const param of node.params) {
        const names = []
        collectPatternIdentifiers(param, names)
        for (const name of names) setBinding(name, 'other')
      }
      const varNames = []
      collectVarHoistedNames(node.body, varNames)
      for (const name of varNames) currentScope.set(name, 'other')
    } else if (node.type === 'CatchClause' && node.param) {
      const names = []
      collectPatternIdentifiers(node.param, names)
      for (const name of names) setBinding(name, 'other')
    } else if (node.type === 'VariableDeclaration') {
      const prevKind = currentVarKind
      currentVarKind = node.kind
      visitChildren(node)
      currentVarKind = prevKind
      if (pushedVarScope) varScopeIndices.pop()
      if (pushed) scopes.pop()
      return
    } else if (node.type === 'VariableDeclarator') {
      const isVar = currentVarKind === 'var'
      if (node.init) visit(node.init)
      visit(node.id)
      bindPattern(node.id, node.init, { isVar })
      if (pushedVarScope) varScopeIndices.pop()
      if (pushed) scopes.pop()
      return
    } else if (node.type === 'AssignmentExpression') {
      visit(node.right)
      visit(node.left)
      bindPattern(node.left, node.operator === '=' ? node.right : null, { isAssignment: true })
      if (pushedVarScope) varScopeIndices.pop()
      if (pushed) scopes.pop()
      return
    } else if (node.type === 'UpdateExpression' && node.argument?.type === 'Identifier') {
      setBinding(node.argument.name, 'other', { isAssignment: true })
    } else if (node.type === 'CallExpression' && node.arguments.length >= 1) {
      if (isImportMetaUrlExpr(node.arguments[0]) && isFileUrlToPathExpr(node.callee)) {
        hits.push(`${file}: use import.meta.dirname or import.meta.filename instead of fileURLToPath(import.meta.url)`)
      }
    }

    visitChildren(node)
    if (pushedVarScope) varScopeIndices.pop()
    if (pushed) scopes.pop()
  }

  visit(ast)
  return hits
}

const ESM_GUARD_SKIP_DIRS = new Set(['node_modules', 'dist', 'out', 'build', 'release', '.git', 'coverage'])

function walkEsmFiles(dir, prefix, out) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (ESM_GUARD_SKIP_DIRS.has(ent.name)) continue
      walkEsmFiles(join(dir, ent.name), `${prefix}/${ent.name}`, out)
    } else if (ent.isFile() && /\.m?js$/.test(ent.name)) {
      out.push({ rel: `${prefix}/${ent.name}`, abs: join(dir, ent.name) })
    }
  }
}

const IMPORT_META_PREFILTER_RE = /\bimport\s*\.\s*meta\b/

test('Node ESM files use import.meta.dirname / import.meta.filename instead of fileURLToPath(import.meta.url)', () => {
  const roots = [
    { prefix: 'ds-bot', dir: PLUGIN },
    { prefix: 'app', dir: join(REPO, 'app') },
    { prefix: 'scripts', dir: join(REPO, 'scripts') },
    { prefix: 'mobile/scripts', dir: join(REPO, 'mobile', 'scripts') },
    { prefix: 'browser-plugins/bench', dir: join(REPO, 'browser-plugins', 'bench') },
  ]
  const files = []
  for (const root of roots) {
    if (!existsSync(root.dir)) continue
    walkEsmFiles(root.dir, root.prefix, files)
  }
  const violations = []
  for (const f of files) {
    const text = readFileSync(f.abs, 'utf8')
    if (!IMPORT_META_PREFILTER_RE.test(text)) continue
    violations.push(...findLegacyImportMetaUrl(f.rel, text))
  }
  assert.deepEqual(violations, [])

  // Prefilter must not skip whitespace/newline variants of import.meta.
  assert.equal(IMPORT_META_PREFILTER_RE.test('const f = fileURLToPath(import . meta.url)'), true)
  assert.equal(IMPORT_META_PREFILTER_RE.test('const f = fileURLToPath(import\n.\nmeta.url)'), true)

  // Negative & positive self-checks.
  assert.equal(findLegacyImportMetaUrl('bad1.mjs', 'const f = fileURLToPath(import.meta.url)').length, 1)
  assert.equal(findLegacyImportMetaUrl('bad2.mjs', 'const d = dirname(fileURLToPath(import.meta.url))').length, 1)
  assert.equal(findLegacyImportMetaUrl('bad3.mjs', 'const d = path.dirname(fileURLToPath(import.meta.url))').length, 1)
  assert.equal(findLegacyImportMetaUrl('bad4.mjs', "import { fileURLToPath as toPath } from 'node:url'\nconst f = toPath(import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad5.mjs', "import * as url from 'node:url'\nconst f = url.fileURLToPath(import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad6.mjs', "const f = fileURLToPath(import.meta['url'])").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad7.mjs', "import { fileURLToPath } from 'node:url'\nconst toPath = fileURLToPath\nconst u = import.meta.url\nconst f = toPath(u)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad8.mjs', "const { fileURLToPath: toPath } = require('node:url')\nconst f = toPath(import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad9.mjs', "const f = require('url').fileURLToPath(import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad10.mjs', "import * as url from 'node:url'\nconst f = url['fileURLToPath'](import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad11.mjs', "const { fileURLToPath: toPath } = await import('node:url')\nconst f = toPath(import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad12.mjs', "const { fileURLToPath: toPath = fallback } = require('node:url')\nconst f = toPath(import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad13.mjs', "const f = (await import('node:url')).fileURLToPath(import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad14.mjs', "let u = 'other'\nu = import.meta.url\nconst f = fileURLToPath(u)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad15.mjs', "import { 'fileURLToPath' as toPath } from 'node:url'\nconst f = toPath(import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad16.mjs', "import { fileURLToPath } from 'node:url'\nfunction f(c) { if (c) { var toPath = fileURLToPath } return toPath(import.meta.url) }").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad17.mjs', "import { fileURLToPath } from 'node:url'\nconst f = fileURLToPath(import.meta.url, {})").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad18.mjs', "import { fileURLToPath } from 'node:url'\nconst f = fileURLToPath(import.meta.url, { windows: true })").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad19.mjs', "import { fileURLToPath } from 'node:url'\nconst f = fileURLToPath(import . meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad20.mjs', "import { fileURLToPath } from 'node:url'\nconst f = fileURLToPath(import\n.\nmeta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad21.mjs', "import { fileURLToPath } from 'node:url'\nclass C { static { const fileURLToPath = () => '' } }\nconst f = fileURLToPath(import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('bad22.mjs', "import { fileURLToPath } from 'node:url'\nclass C { static { var fileURLToPath = () => '' } }\nconst f = fileURLToPath(import.meta.url)").length, 1)
  assert.equal(findLegacyImportMetaUrl('ok1.mjs', "const p = fileURLToPath(new URL('../foo.js', import.meta.url))").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok2.mjs', "const p = fileURLToPath(import.meta.resolve('pkg'))").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok3.mjs', 'const p = fileURLToPath(dynamicUrl)').length, 0)
  assert.equal(findLegacyImportMetaUrl('ok4.mjs', "const s = 'fileURLToPath(import.meta.url)'").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok5.mjs', 'const p = customHelper.fileURLToPath(import.meta.url)').length, 0)
  assert.equal(findLegacyImportMetaUrl('ok6.mjs', "import { fileURLToPath } from 'node:url'\nconst u = import.meta.url\nexport const convert = (u) => fileURLToPath(u)").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok7.mjs', "import * as url from 'node:url'\nexport const run = (url) => url.fileURLToPath(import.meta.url)").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok8.mjs', "import { fileURLToPath } from 'node:url'\nconst u = import.meta.url\n{ const u = dynamicUrl; fileURLToPath(u) }").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok9.mjs', "import { fileURLToPath } from 'node:url'\nlet u = import.meta.url\nu = dynamicUrl\nconst f = fileURLToPath(u)").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok10.mjs', "import { fileURLToPath } from './custom-url.js'\nconst f = fileURLToPath(import.meta.url)").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok11.mjs', "import { fileURLToPath } from 'node:url'\n{ const fileURLToPath = () => fileURLToPath(import.meta.url) }").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok12.mjs', "import { fileURLToPath } from 'node:url'\nfunction f() { const x = fileURLToPath(import.meta.url); var fileURLToPath = (u) => u; return x }").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok13.mjs', "import { fileURLToPath } from 'node:url'\nfunction f() { const x = fileURLToPath(import.meta.url); function fileURLToPath(u) { return u } return x }").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok14.mjs', "import { fileURLToPath } from 'node:url'\n{ const run = () => fileURLToPath(import.meta.url); const fileURLToPath = (u) => u; run() }").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok15.mjs', "import { fileURLToPath } from 'node:url'\nclass C { static { const fileURLToPath = () => ''; fileURLToPath(import.meta.url) } }").length, 0)
  assert.equal(findLegacyImportMetaUrl('ok16.mjs', "import { fileURLToPath } from 'node:url'\nclass C { static { const x = fileURLToPath(import.meta.url); var fileURLToPath = (u) => u; void x } }").length, 0)
})
