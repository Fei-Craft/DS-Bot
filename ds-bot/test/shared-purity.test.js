import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseModule, unwrapExpr } from '../scripts/lib/acorn.mjs'
import { accentInk, accentIn, botTintStyle, bubbleFollows, bubbleTint, BUILT_IN_THEMES, darkAccent, derivePaletteTokens, DARK_INK, lightAccent, resolveInkColor, resolveThemes, rgba } from '../src/shared/theme-palette.js'
import { ACCENT_INKS, accentPreset, ACCENTS, INKS, isAccent } from '../src/shared/inks.js'
import { acceptValue } from '../src/shared/settings-intent.js'
import { SPRINGS, springOf } from '../src/shared/motion-springs.js'
import { BROWSER_ALLOWED, canCallEndpoint } from '../src/shared/browser-endpoints.js'
import { contrast } from '../src/shared/appearance.js'
import { moveAccent, moveBasics, themeCss, themesOf, themeVars } from '../src/client/themes.js'
import { remoteState } from '../src/host/phone.js'

const DOM_GLOBALS = new Set(['window', 'document', 'CSS'])
const GLOBAL_RECEIVERS = new Set(['globalThis', 'self', 'global', 'parent', 'top', 'opener', 'frames'])

function staticSpecifier(node, scopes = []) {
  const target = unwrapExpr(node)
  if (!target) return null
  if (target.type === 'Literal' && typeof target.value === 'string') return target.value
  if (target.type === 'TemplateLiteral') {
    let out = target.quasis[0]?.value.cooked ?? null
    if (out === null) return null
    for (let i = 0; i < target.expressions.length; i++) {
      const expr = staticSpecifier(target.expressions[i], scopes)
      const nextQuasi = target.quasis[i + 1]?.value.cooked ?? null
      if (expr === null || nextQuasi === null) return null
      out += expr + nextQuasi
    }
    return out
  }
  if (target.type === 'BinaryExpression' && target.operator === '+') {
    const left = staticSpecifier(target.left, scopes)
    const right = staticSpecifier(target.right, scopes)
    if (left !== null && right !== null) return left + right
  }
  if (target.type === 'Identifier') {
    const binding = findBinding(target.name, scopes)
    if (binding?.isConst && binding.stringValue !== null) return binding.stringValue
  }
  return null
}

function staticPropertyName(memberNode, scopes = []) {
  if (!memberNode || memberNode.type !== 'MemberExpression') return null
  if (!memberNode.computed && memberNode.property.type === 'Identifier') return memberNode.property.name
  if (memberNode.computed) return staticSpecifier(memberNode.property, scopes)
  return null
}

function calleeName(callee, scopes = []) {
  const target = unwrapExpr(callee)
  if (!target) return null
  if (target.type === 'Identifier') return target.name
  if (target.type === 'MemberExpression') return staticPropertyName(target, scopes)
  return null
}

function isGlobalReceiver(node, scopes) {
  const target = unwrapExpr(node)
  if (!target) return false
  if (target.type === 'Identifier') {
    const binding = findBinding(target.name, scopes)
    return binding ? binding.global : GLOBAL_RECEIVERS.has(target.name)
  }
  if (target.type === 'MemberExpression') {
    const prop = staticPropertyName(target, scopes)
    return prop !== null && GLOBAL_RECEIVERS.has(prop) && isGlobalReceiver(target.object, scopes)
  }
  return false
}

function isNonReferenceIdentifier(parent, parentKey) {
  if (!parent) return false
  if (parent.type === 'Property' && parentKey === 'key' && !parent.computed) return true
  if ((parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parentKey === 'key' && !parent.computed) return true
  if (parent.type === 'MemberExpression' && parentKey === 'property' && !parent.computed) return true
  if (parent.type === 'MetaProperty') return true
  if (parent.type === 'ImportSpecifier' && parentKey === 'imported') return true
  if ((parent.type === 'ExportSpecifier' || parent.type === 'ExportAllDeclaration') && parentKey === 'exported') return true
  if ((parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') && parentKey === 'label') return true
  return false
}

function addBinding(out, name, isConst = false) {
  if (!out.has(name)) out.set(name, { global: false, stringValue: null, isConst })
}

function collectPatternBindings(pattern, out, isConst = false) {
  if (!pattern) return
  switch (pattern.type) {
    case 'Identifier':
      addBinding(out, pattern.name, isConst)
      break
    case 'RestElement':
      collectPatternBindings(pattern.argument, out, isConst)
      break
    case 'AssignmentPattern':
      collectPatternBindings(pattern.left, out, isConst)
      break
    case 'ArrayPattern':
      for (const el of pattern.elements) collectPatternBindings(el, out, isConst)
      break
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') collectPatternBindings(prop.argument, out, isConst)
        else if (prop.type === 'Property') collectPatternBindings(prop.value, out, isConst)
      }
      break
    default:
      break
  }
}

function collectBlockBindings(stmts, out) {
  if (!Array.isArray(stmts)) return
  for (const stmt of stmts) {
    if (!stmt) continue
    if (stmt.type === 'VariableDeclaration') {
      const isConst = stmt.kind === 'const'
      for (const decl of stmt.declarations) collectPatternBindings(decl.id, out, isConst)
    } else if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id) {
      addBinding(out, stmt.id.name)
    } else if (stmt.type === 'ImportDeclaration') {
      for (const spec of stmt.specifiers) {
        if (spec.local) addBinding(out, spec.local.name)
      }
    } else if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) {
      collectBlockBindings([stmt.declaration], out)
    }
  }
}

function collectVarBindings(node, out) {
  if (!node || typeof node !== 'object') return
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const decl of node.declarations) collectPatternBindings(decl.id, out)
    return
  }
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
    return
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object' && typeof item.type === 'string') collectVarBindings(item, out)
      }
    } else if (value && typeof value === 'object' && typeof value.type === 'string') {
      collectVarBindings(value, out)
    }
  }
}

function findBinding(name, scopes) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (scopes[i].has(name)) return scopes[i].get(name)
  }
  return null
}

function isBound(name, scopes) {
  return findBinding(name, scopes) !== null
}

function propagateGlobalObjectPattern(pattern, scopes) {
  let changed = false
  for (const prop of pattern.properties) {
    if (prop.type !== 'Property') continue
    const key = !prop.computed && prop.key.type === 'Identifier' ? prop.key.name : staticSpecifier(prop.key, scopes)
    const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value
    if (key !== null && GLOBAL_RECEIVERS.has(key) && target?.type === 'Identifier') {
      const binding = findBinding(target.name, scopes)
      if (binding && !binding.global) {
        binding.global = true
        changed = true
      }
    }
  }
  return changed
}

function propagateBindingFromInit(lhs, rhs, scopes, allowConstString = false) {
  if (!lhs || !rhs) return false
  if (lhs.type === 'Identifier') {
    const binding = findBinding(lhs.name, scopes)
    if (!binding) return false
    let changed = false
    if (!binding.global && isGlobalReceiver(rhs, scopes)) {
      binding.global = true
      changed = true
    }
    if (allowConstString && binding.isConst && binding.stringValue === null) {
      const str = staticSpecifier(rhs, scopes)
      if (str !== null) {
        binding.stringValue = str
        changed = true
      }
    }
    return changed
  }
  if (lhs.type === 'ObjectPattern' && isGlobalReceiver(rhs, scopes)) {
    return propagateGlobalObjectPattern(lhs, scopes)
  }
  return false
}

function preResolveScopeBindings(stmts, scopes) {
  if (!Array.isArray(stmts) || stmts.length === 0) return
  let changed = true
  while (changed) {
    changed = false
    for (const stmt of stmts) {
      if (!stmt) continue
      const target = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
      if (!target) continue
      if (target.type === 'VariableDeclaration') {
        for (const decl of target.declarations) {
          if (propagateBindingFromInit(decl.id, decl.init, scopes, true)) changed = true
        }
      } else if (target.type === 'ExpressionStatement' && target.expression?.type === 'AssignmentExpression' && target.expression.operator === '=') {
        if (propagateBindingFromInit(target.expression.left, target.expression.right, scopes, false)) changed = true
      }
    }
  }
}

function assertPlatformPure(source, file) {
  const ast = parseModule(source, file)
  function visit(node, parent, parentKey, scopes) {
    if (!node || typeof node !== 'object') return

    let nextScopes = scopes
    if (node.type === 'Program') {
      const scope = new Map()
      collectBlockBindings(node.body, scope)
      collectVarBindings(node, scope)
      nextScopes = [...scopes, scope]
      preResolveScopeBindings(node.body, nextScopes)
    } else if (node.type === 'BlockStatement') {
      const scope = new Map()
      collectBlockBindings(node.body, scope)
      nextScopes = [...scopes, scope]
      preResolveScopeBindings(node.body, nextScopes)
    } else if (node.type === 'SwitchStatement') {
      const scope = new Map()
      const stmts = []
      for (const item of node.cases) {
        collectBlockBindings(item.consequent, scope)
        stmts.push(...item.consequent)
      }
      nextScopes = [...scopes, scope]
      preResolveScopeBindings(stmts, nextScopes)
    } else if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const decl = node.type === 'ForStatement' ? node.init : node.left
      if (decl?.type === 'VariableDeclaration') {
        const scope = new Map()
        collectBlockBindings([decl], scope)
        nextScopes = [...scopes, scope]
      }
    } else if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const scope = new Map()
      if (node.type === 'FunctionExpression' && node.id) addBinding(scope, node.id.name)
      for (const param of node.params) collectPatternBindings(param, scope)
      if (node.body) collectVarBindings(node.body, scope)
      nextScopes = [...scopes, scope]
    } else if (node.type === 'ClassExpression' && node.id) {
      const scope = new Map()
      addBinding(scope, node.id.name)
      nextScopes = [...scopes, scope]
    } else if (node.type === 'CatchClause' && node.param) {
      const scope = new Map()
      collectPatternBindings(node.param, scope)
      nextScopes = [...scopes, scope]
    }

    if (
      node.type === 'ImportDeclaration'
      || node.type === 'ExportNamedDeclaration'
      || node.type === 'ExportAllDeclaration'
      || node.type === 'ImportExpression'
    ) {
      const spec = staticSpecifier(node.source, nextScopes)
      if (spec !== null) {
        assert.ok(!spec.startsWith('node:'), `${file}: no node builtins (${spec})`)
        assert.ok(spec !== 'react' && !spec.startsWith('react/'), `${file}: no react (${spec})`)
      }
      if (node.type === 'ExportNamedDeclaration' && node.source !== null) return
    }
    if (node.type === 'CallExpression' && calleeName(node.callee, nextScopes) === 'require') {
      assert.fail(`${file}: pure ESM (found require())`)
    }
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier') {
      propagateBindingFromInit(node.id, node.init, nextScopes, true)
    }
    if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left?.type === 'Identifier') {
      propagateBindingFromInit(node.left, node.right, nextScopes, false)
      const binding = findBinding(node.left.name, nextScopes)
      if (binding) binding.stringValue = null
    }
    if (
      (node.type === 'VariableDeclarator' && isGlobalReceiver(node.init, nextScopes) && node.id?.type === 'ObjectPattern')
      || (node.type === 'AssignmentExpression' && node.operator === '=' && isGlobalReceiver(node.right, nextScopes) && node.left?.type === 'ObjectPattern')
    ) {
      const pattern = node.type === 'VariableDeclarator' ? node.id : node.left
      for (const prop of pattern.properties) {
        if (prop.type === 'Property') {
          const key = !prop.computed && prop.key.type === 'Identifier' ? prop.key.name : staticSpecifier(prop.key, nextScopes)
          if (key !== null && DOM_GLOBALS.has(key)) {
            assert.fail(`${file}: no DOM globals (found ${key})`)
          }
          if (prop.computed && key === null) {
            assert.fail(`${file}: no dynamic global lookup`)
          }
        }
      }
      propagateGlobalObjectPattern(pattern, nextScopes)
    }
    if (
      node.type === 'Identifier'
      && DOM_GLOBALS.has(node.name)
      && !isNonReferenceIdentifier(parent, parentKey)
      && !isBound(node.name, nextScopes)
    ) {
      assert.fail(`${file}: no DOM globals (found ${node.name})`)
    }
    if (node.type === 'MemberExpression' && isGlobalReceiver(node.object, nextScopes)) {
      const prop = staticPropertyName(node, nextScopes)
      if (prop !== null && DOM_GLOBALS.has(prop)) {
        assert.fail(`${file}: no DOM globals (found ${prop})`)
      }
      if (node.computed && prop === null) {
        assert.fail(`${file}: no dynamic global lookup`)
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === 'object' && typeof item.type === 'string') {
            visit(item, node, key, nextScopes)
          }
        }
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        visit(value, node, key, nextScopes)
      }
    }
  }
  visit(ast, null, null, [])
}

// The shared/ modules the phone imports must stay platform-pure: Metro and React
// Native have no Node builtins, and Node tests have no DOM. A leak either way breaks
// one side's bundle or test run.
const SHARED = ['theme-palette.js', 'motion-springs.js', 'browser-endpoints.js', 'remote-endpoints.js', 'learning-card-model.js', 'learning-answer.js', 'inks.js', 'appearance.js', 'presented-files.js', 'live-voice-header.js']
for (const name of SHARED) {
  test(`shared/${name} stays free of Node, React and DOM`, () => {
    const source = readFileSync(new URL(`../src/shared/${name}`, import.meta.url), 'utf8')
    assertPlatformPure(source, `shared/${name}`)
  })
}

test('assertPlatformPure ignores strings, comments, non-global keys and local bindings while catching code leaks', () => {
  assertPlatformPure(`
    // window, document, CSS, require('fs'), from 'node:fs', from 'react'
    /* window.location */
    export const copy = 'This action is available in the window on the computer'
    export const url = 'https://example.com/window/document/CSS'
    export const tpl = \`open in the computer window (CSS)\`
    export const re = /'window'|document|CSS/g
    export const meta = { window: 60, document: 'readme', CSS: true }
    export function readMeta(opts, key) { return opts.window + opts.document + opts.CSS + opts['document'] + opts['window'] + opts[key] }
    export function withLocal(window, document, parent, key) {
      const CSS = 1
      return window + document + CSS + parent.document + parent['window'] + parent[key]
    }
    const g = globalThis
    export function shadowedAlias(g) { return g.window + g['document'] }
    export const safeGlobal = g['Promise']
    export class Box {
      window = 1
      document() { return this.window }
    }
    export { meta as window }
  `, 'safe.js')

  assert.throws(
    () => assertPlatformPure('export const x = `width=${window.innerWidth}`', 'tpl-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure('export const x = `title=${`${document.title}`}`', 'tpl-nested-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure('export const x = `${CSS.escape("a")}`', 'tpl-css.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`const re = /'/; export const x = window.innerWidth`, 'regex-quote.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const url = 'https://example.com/' + document.title`, 'string-slashes.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const w = { window }`, 'shorthand-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const f = (window) => window; export const leak = window.innerWidth`, 'out-of-scope-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const w = globalThis.window`, 'global-dot-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const d = self?.document`, 'self-optional-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const d = parent.document`, 'parent-dot-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const w = top['window']`, 'top-computed-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const c = opener?.CSS`, 'opener-optional-css.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const d = frames['document']`, 'frames-computed-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`const { document } = parent; export { document }`, 'destructure-parent-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`const { window } = globalThis; export { window }`, 'destructure-global-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const w = globalThis['window']`, 'computed-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const d = globalThis['document']`, 'computed-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure('export const c = globalThis[`CSS`]', 'computed-css.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const w = globalThis?.['window']`, 'optional-computed-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`const g = globalThis; export const w = g.window`, 'alias-global-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`const g = globalThis; const h = g; export const d = h['document']`, 'chained-alias-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`let g; g = parent; export const w = g.window`, 'assigned-alias-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`const { self: g } = globalThis; export const d = g.document`, 'destructured-alias-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`const g = globalThis; const { window } = g; export { window }`, 'destructure-alias-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export function read() { return g.window }\nconst g = globalThis`, 'forward-alias-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export function read() { return h['document'] }\nconst h = g\nconst g = globalThis`, 'forward-chained-alias-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export function read() { return s.window }\nconst { self: s = null } = globalThis`, 'forward-destructured-alias-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export function read() { return g.window }\nlet g\ng = globalThis`, 'forward-assigned-alias-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export function outer() { const read = () => g.window; const g = globalThis; return read() }`, 'forward-block-alias-window.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export function read() { return globalThis[k] }\nconst k = prefix + 'ument'\nconst prefix = 'doc'`, 'forward-const-computed-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export function read(k) { return g[k] }\nconst g = globalThis`, 'forward-dynamic-alias-lookup.js'),
    /no dynamic global lookup/,
  )
  assert.throws(
    () => assertPlatformPure(`export const d = globalThis['doc' + 'ument']`, 'concat-computed-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure('export const d = globalThis[`doc${\'ument\'}`]', 'template-computed-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`const k = 'doc' + 'ument'; export const d = globalThis[k]`, 'const-computed-document.js'),
    /no DOM globals/,
  )
  assert.throws(
    () => assertPlatformPure(`export const f = (k) => globalThis[k]`, 'dynamic-global-lookup.js'),
    /no dynamic global lookup/,
  )
  assert.throws(
    () => assertPlatformPure(`const g = globalThis; export const f = (k) => g[k]`, 'dynamic-alias-lookup.js'),
    /no dynamic global lookup/,
  )
  assert.throws(
    () => assertPlatformPure(`export const f = (k) => { const { [k]: x } = globalThis; return x }`, 'dynamic-global-destructure.js'),
    /no dynamic global lookup/,
  )
  assert.throws(
    () => assertPlatformPure(`import fs from 'node:fs'; export { fs }`, 'node-import.js'),
    /no node builtins/,
  )
  assert.throws(
    () => assertPlatformPure(`export const load = () => import('node:path')`, 'node-dynamic-import.js'),
    /no node builtins/,
  )
  assert.throws(
    () => assertPlatformPure(`import React from 'react'; export { React }`, 'react-import.js'),
    /no react/,
  )
  assert.throws(
    () => assertPlatformPure(`import { jsx } from 'react/jsx-runtime'; export { jsx }`, 'react-subpath.js'),
    /no react/,
  )
  assert.throws(
    () => assertPlatformPure(`export const x = require('fs')`, 'cjs-require.js'),
    /pure ESM/,
  )
  assert.throws(
    () => assertPlatformPure(`export const x = globalThis.require('fs')`, 'member-require.js'),
    /pure ESM/,
  )
  assert.throws(
    () => assertPlatformPure(`export const x = globalThis['require']('fs')`, 'computed-require.js'),
    /pure ESM/,
  )
  assert.throws(
    () => assertPlatformPure(`export const x = globalThis?.require?.('fs')`, 'optional-member-require.js'),
    /pure ESM/,
  )
  assert.throws(
    () => assertPlatformPure(`export const x = globalThis['req' + 'uire']('fs')`, 'concat-require.js'),
    /pure ESM/,
  )
})

test('the built-in themes in shared/ are exactly the themes the desktop serves', () => {
  const desktop = themesOf({})
  for (const [id, theme] of Object.entries(BUILT_IN_THEMES)) {
    assert.ok(desktop[id] !== undefined, `desktop has ${id}`)
    assert.equal(desktop[id].label, theme.label)
    for (const mode of ['light', 'dark']) {
      assert.deepEqual(
        Object.fromEntries(Object.entries(desktop[id][mode]).filter(([key]) => key !== 'base')),
        theme[mode],
        `${id}.${mode} colors`,
      )
    }
  }
})

test('derivePaletteTokens and the desktop themeVars carry the same colors for every built-in theme', () => {
  for (const [id, theme] of Object.entries(BUILT_IN_THEMES)) {
    for (const [modeName, dark] of [['light', false], ['dark', true]]) {
      const tokens = derivePaletteTokens(theme[modeName], dark)
      const vars = themeVars(theme[modeName], dark)
      assert.equal(vars['--bt-ink'], tokens.ink, `${id}.${modeName} ink`)
      assert.equal(vars['--bt-ink-2'], tokens.ink2)
      assert.equal(vars['--bt-ink-3'], tokens.ink3)
      assert.equal(vars['--bt-bubble'], tokens.bubble)
      assert.equal(vars['--bt-line'], tokens.line)
      assert.equal(vars['--bt-line-2'], tokens.line2)
      assert.equal(vars['--bt-hover'], tokens.hover)
      assert.equal(vars['--bt-active'], tokens.active)
      assert.equal(vars['--bt-accent'], tokens.accent)
      assert.equal(vars['--bt-accent-ink'], tokens.accentInk)
      assert.equal(vars['--bt-user'], tokens.user)
      assert.equal(vars['--bt-user-ink'], tokens.userInk)
      assert.equal(vars['--bt-tag-bg'], tokens.tagBg)
      assert.equal(vars['--bt-tag-ink'], tokens.tagInk)
      assert.equal(vars['--bt-warn'], tokens.warn, `${id}.${modeName} warn`)
      // The desktop wraps its surfaces in skin fallbacks; the colors inside them are the tokens'.
      assert.ok(vars['--bt-sidebar'].includes(tokens.sidebar))
      assert.ok(vars['--bt-main'].includes(tokens.main))
      assert.ok(vars['--bt-card'].includes(tokens.card))
    }
  }
})

test('accentInk keeps white text on readable accents and goes dark only on bright ones', () => {
  // DeepSeek blue: white passes 4.2:1, so it stays white even though the luminance
  // heuristic alone would pick the dark ink.
  assert.equal(accentInk('#4d6bfe'), '#ffffff')
  assert.ok(contrast('#ffffff', '#4d6bfe') >= 4.2)
  // Mono dark accent is genuinely bright: dark ink.
  assert.equal(accentInk('#f4f4f4'), DARK_INK)
  assert.equal(accentInk('#ff8a2e'), DARK_INK)
  // Paper's orange reads better with dark ink than with white: dark ink wins.
  assert.equal(accentInk('#d97757'), DARK_INK)
  assert.equal(accentInk('#141414'), '#ffffff')
})

test('accentIn resolves preset identities and legacy preset values without touching custom colors', () => {
  const theme = BUILT_IN_THEMES.deepseek
  // A preset accent saved by its id takes its palette value in each mode.
  for (const ink of ['charcoal', 'graphite', 'deepseek']) {
    assert.equal(lightAccent(ink), ACCENTS[ink][0], ink)
    assert.equal(darkAccent(ink), ACCENTS[ink][1], ink)
    assert.equal(accentIn(theme, 'dark', ink), ACCENTS[ink][1], ink)
  }
  // Teams that saved a preset before preset identities hold the ink's uppercase light value.
  for (const ink of ['charcoal', 'graphite', 'deepseek']) {
    assert.equal(lightAccent(INKS[ink][0]), ACCENTS[ink][0], ink)
    assert.equal(darkAccent(INKS[ink][0]), ACCENTS[ink][1], ink)
  }
  assert.equal(darkAccent('#4D6BFE'), '#6A84FF')
  assert.equal(accentIn(theme, 'dark', '#4D6BFE'), '#6A84FF')
  assert.equal(accentIn(theme, 'light', '#4D6BFE'), '#4D6BFE')
  // A custom accent is literal in both modes, including all-digit preset values and
  // lower-case spellings of the old uppercase ink values.
  for (const custom of ['#123456', '#202225', '#586478', '#4d6bfe', '#ec2f6b']) {
    assert.equal(lightAccent(custom), custom, custom)
    assert.equal(darkAccent(custom), custom, custom)
    assert.equal(accentIn(theme, 'dark', custom), custom, custom)
  }
  // Unknown, empty or future-version preset names fall back to the theme's own accent.
  for (const invalid of ['', 'kimi', 'constructor']) assert.equal(accentIn(theme, 'dark', invalid), theme.dark.accent, invalid)
  // Settings Intent takes a preset by its id and keeps any color as a lower-case literal.
  const accentSpec = { kind: 'color', presets: ['deepseek', 'charcoal'] }
  assert.deepEqual(acceptValue(accentSpec, 'deepseek'), { value: 'deepseek' })
  // A hex a plan names is the color itself, also when it spells an old saved preset value.
  assert.deepEqual(acceptValue(accentSpec, '#FF6900'), { value: '#ff6900' })
  // Digits have no case: this one is still how the old charcoal preset was saved.
  assert.deepEqual(acceptValue(accentSpec, '#141416'), { value: 'charcoal' })
  assert.deepEqual(acceptValue(accentSpec, '#AABBCC'), { value: '#aabbcc' })
  // Only preset ids and #rrggbb colors pass the accent validation used by set-prefs.
  for (const valid of ['charcoal', 'graphite', '#202225', '#586478', '#4D6BFE']) assert.equal(isAccent(valid), true, valid)
  for (const invalid of ['', 'kimi', '#12345', 'constructor']) assert.equal(isAccent(invalid), false, invalid)
  assert.equal(accentIn(theme, 'dark', undefined), theme.dark.accent)
})

test('resolveInkColor maps renamed legacy ink ids through inkName instead of falling back to gray', () => {
  assert.equal(resolveInkColor('kimi', false), '#141416', 'legacy kimi resolves to charcoal light')
  assert.equal(resolveInkColor('kimi', true), '#F1F2F4', 'legacy kimi resolves to charcoal dark')
  assert.equal(resolveInkColor('zai', true), '#D6D6DA', 'legacy zai resolves to graphite dark')
  assert.equal(resolveInkColor('deepseek', false), '#4D6BFE')
  assert.equal(resolveInkColor('#123abc', true), '#123abc', 'hex colors pass through')
  assert.equal(resolveInkColor('nonsense', false), '#8A8F98', 'unknown names are gray light')
  assert.equal(resolveInkColor(undefined, false), '#8A8F98', 'unset colors use the fallback ink')
  assert.equal(resolveInkColor(undefined, false, 'rose'), '#EC2F6B', 'the fallback names another ink')
})

test('rgba and resolveThemes match the desktop behavior, including user themes', () => {
  assert.equal(rgba('#4d6bfe', 0.5), 'rgba(77,107,254,0.5)')
  const own = {
    label: 'Mine',
    light: { bg: '#ffffff', sidebar: '#f0f0f0', bubble: '#eeeeee', card: '#ffffff', text: '#111111', user: '#222222', userText: '#ffffff', accent: '#4d6bfe' },
    dark: { bg: '#111111', sidebar: '#181818', bubble: '#222222', card: '#1a1a1a', text: '#eeeeee', user: '#dddddd', userText: '#111111', accent: '#4d6bfe' },
  }
  const themes = resolveThemes({ themes: { 'my-test': own, 'not-a-user-theme': own, 'my-broken': { label: 'x' } } })
  assert.equal(themes['my-test'].label, 'Mine')
  assert.equal(themes['my-test'].own, true)
  assert.equal(themes['not-a-user-theme'], undefined, 'ids outside my-* stay out')
  assert.equal(themes['my-broken'], undefined, 'invalid themes are dropped')
  assert.deepEqual(Object.keys(themes).slice(0, 5), Object.keys(BUILT_IN_THEMES))
  // The desktop resolves the same user theme through its own path.
  assert.equal(themesOf({ themes: { 'my-test': own } })['my-test'].label, 'Mine')
})

test('motion-springs numbers are the desktop springs, and motion.js consumes them', () => {
  assert.deepEqual(SPRINGS.shape, { stiffness: 400, damping: 31.2 })
  assert.deepEqual(SPRINGS.tap, { stiffness: 900, damping: 48 })
  assert.deepEqual(SPRINGS.list, { stiffness: 676, damping: 52 })
  assert.deepEqual(SPRINGS.stretch, { stiffness: 320, damping: 20 })
  assert.deepEqual(SPRINGS.pop, { stiffness: 500, damping: 31.3 })
  assert.deepEqual(SPRINGS.lead, { stiffness: 784, damping: 48.2 })
  assert.deepEqual(SPRINGS.trail, { stiffness: 289, damping: 29.2 })
  assert.deepEqual(SPRINGS.glide, { stiffness: 1000, damping: 63 })
  assert.deepEqual(SPRINGS.slide, { stiffness: 784, damping: 56 })
  // springOf: ω² stiffness and 2ζω damping reproduce each spring from its physical parameters.
  assert.deepEqual(springOf(20, 0.78), { mass: 1, stiffness: 400, damping: 31.2 })
  assert.deepEqual(springOf(30, 0.8), { mass: 1, stiffness: 900, damping: 48 })
  assert.deepEqual(springOf(26, 1), { mass: 1, stiffness: 676, damping: 52 })
  assert.deepEqual(springOf(28, 1), { mass: 1, stiffness: 784, damping: 56 })
  // The desktop client must derive its easings from the shared numbers, not restate them.
  const springs = readFileSync(new URL('../src/client/springs.js', import.meta.url), 'utf8')
  for (const key of ['shape', 'tap', 'list', 'stretch', 'pop', 'lead', 'trail', 'glide', 'slide']) {
    assert.ok(
      springs.includes(`SPRINGS.${key}.stiffness, SPRINGS.${key}.damping`),
      `springs.js derives SPRING_${key.toUpperCase()} from shared/motion-springs.js`,
    )
  }
  assert.doesNotMatch(springs, /springEasing\(\d/, 'no hard-coded spring numbers left in springs.js')
})

test('canCallEndpoint enforces team endpoints natively and allowlisted endpoints on the web', () => {
  assert.equal(canCallEndpoint('computer-stop', 'ios'), true)
  assert.equal(canCallEndpoint('computer-stop', 'android'), true)
  assert.equal(canCallEndpoint('computer-stop', 'web'), false)
  assert.equal(canCallEndpoint('computer-app-answer', 'ios'), true)
  assert.equal(canCallEndpoint('computer-app-answer', 'android'), true)
  assert.equal(canCallEndpoint('computer-app-answer', 'web'), false)
  assert.equal(canCallEndpoint('computer-hold-answer', 'ios'), false)
  assert.equal(canCallEndpoint('computer-hold-answer', 'android'), false)
  assert.equal(canCallEndpoint('computer-hold-answer', 'web'), false)
  assert.equal(canCallEndpoint('folder-pick', 'ios'), false)
  assert.equal(canCallEndpoint('answer-question', 'web'), true)
  assert.equal(canCallEndpoint('view-reply', 'web'), true)
  assert.equal(canCallEndpoint('browser-give-back', 'web'), true)
  assert.equal(canCallEndpoint('mail-send-answer', 'web'), false)
  assert.equal(canCallEndpoint('secret-set', 'web'), false)
  assert.equal(canCallEndpoint('secret-cancel', 'web'), true)
  assert.equal(canCallEndpoint('learning-answer', 'web'), false)
  assert.equal(canCallEndpoint('answer-question', undefined), true)
  assert.equal(canCallEndpoint('anything', undefined), false)
  assert.equal(canCallEndpoint('anything', 'ios'), false)
  BROWSER_ALLOWED.add('computer-hold-answer')
  BROWSER_ALLOWED.add('anything')
  try {
    assert.equal(canCallEndpoint('computer-hold-answer', 'web'), false)
    assert.equal(canCallEndpoint('anything', 'web'), false)
  } finally {
    BROWSER_ALLOWED.delete('computer-hold-answer')
    BROWSER_ALLOWED.delete('anything')
  }
})

test('your bubble follows a picked accent only in a theme whose bubble is the tint of its accent', () => {
  for (const [modeName, dark] of [['light', false], ['dark', true]]) {
    const deepseek = BUILT_IN_THEMES.deepseek[modeName]
    assert.equal(derivePaletteTokens(deepseek, dark).user, deepseek.user)
    for (const id of ACCENT_INKS) {
      const { user, userInk } = derivePaletteTokens(deepseek, dark, ACCENTS[id][dark ? 1 : 0])
      assert.ok(contrast(userInk, user) >= 4.5, `${id} ${modeName}`)
      if (id !== 'deepseek') assert.notEqual(user, deepseek.user, id)
    }
    const mono = BUILT_IN_THEMES.mono[modeName]
    assert.equal(derivePaletteTokens(mono, dark, ACCENTS.rose[0]).user, mono.user)
  }
})

test('a phone gets a preset accent as a color, which reads back as the preset', () => {
  for (const id of ACCENT_INKS) {
    const state = { prefs: { theme: 'deepseek', accent: id } }
    const sent = remoteState(state).prefs.accent
    assert.match(sent, /^#[0-9A-F]{6}$/)
    assert.equal(accentPreset(sent), id)
    assert.equal(state.prefs.accent, id)
    assert.equal(remoteState(state, { browser: true }).prefs.accent, id)
  }
  assert.equal(remoteState({ prefs: { accent: '#123456' } }).prefs.accent, '#123456')
})

test('in a chat with a Bot your bubble takes its color, equally strong and readable for every color', () => {
  for (const name of [...Object.keys(INKS), 'kimi', undefined, '#ffff00', '#0000ff', '#ffffff', '#000000']) {
    const tint = botTintStyle(name)
    for (const slot of ['light', 'dark']) {
      assert.ok(contrast('#141414', tint[`--bt-bot-${slot}-pale`]) >= 10, `${name} ${slot} pale`)
      assert.ok(contrast('#f2f2f2', tint[`--bt-bot-${slot}-deep`]) >= 7, `${name} ${slot} deep`)
    }
  }
  assert.notEqual(botTintStyle('rose')['--bt-bot-light-pale'], botTintStyle('sky')['--bt-bot-light-pale'])
  assert.equal(botTintStyle('deepseek')['--bt-bot-light-pale'], BUILT_IN_THEMES.deepseek.light.user)
  const css = themeCss(BUILT_IN_THEMES.deepseek)
  assert.ok(css.includes('html body [data-bt-bot-tint]{--bt-user:var(--bt-bot-light-pale)}'))
  assert.ok(css.includes('html body[data-ds-dark-theme] [data-bt-bot-tint]{--bt-user:var(--bt-bot-dark-deep)}'))
  // The settings preview shows the team's own bubble, with the accent it picked.
  assert.ok(css.includes(`html body .bt-look{--bt-user:${BUILT_IN_THEMES.deepseek.light.user}}`))
  const rose = themeCss(BUILT_IN_THEMES.deepseek, 'rose')
  assert.ok(rose.includes(`html body .bt-look{--bt-user:${bubbleTint(lightAccent('rose'), false)}}`))
  assert.ok(rose.includes(`html body[data-ds-dark-theme] .bt-look{--bt-user:${bubbleTint(darkAccent('rose'), true)}}`))
  // A theme that names its own bubble color keeps it.
  assert.ok(!themeCss(BUILT_IN_THEMES.mono).includes('data-bt-bot-tint'))
  // One mode with its own bubble color keeps it while the other follows the Bot.
  const { deepseek } = BUILT_IN_THEMES
  const mixed = themeCss({ ...deepseek, dark: { ...deepseek.dark, user: '#445566' } })
  assert.ok(mixed.includes('html body[data-ds-dark-theme] [data-bt-bot-tint]{--bt-user:#445566}'))
  assert.equal(bubbleTint(deepseek.dark.accent, true), deepseek.dark.user)
  // A new accent keeps the bubble following, also after the background moved; a bubble of
  // its own color stays.
  for (const mode of [deepseek.light, deepseek.dark, moveBasics(deepseek.light, { bg: '#f7f4eb' })]) {
    const moved = moveAccent(mode, '#22aa55')
    assert.equal(moved.accent, '#22aa55')
    assert.ok(bubbleFollows(moved))
    assert.ok(bubbleFollows(moveBasics(moved, { bg: '#fafafa' })))
  }
  assert.equal(moveAccent(BUILT_IN_THEMES.mono.light, '#22aa55').user, BUILT_IN_THEMES.mono.light.user)
})
