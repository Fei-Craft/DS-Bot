// Deterministic cascade checks for window-material sidebars. No browser is needed, so CI
// always evaluates the real material.css selectors instead of skipping a browser test.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { BUILT_IN_THEMES } from '../../ds-bot/src/shared/theme-palette.js'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

function parseRules(css, source) {
  const rules = []
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const re = /([^{}]+)\{([^{}]*)\}/g
  let match
  let order = 0
  while ((match = re.exec(text))) {
    const selectors = match[1].split(',').map(selector => selector.trim()).filter(Boolean)
    const declarations = match[2].split(';').map(part => part.trim()).filter(Boolean).map((part) => {
      const colon = part.indexOf(':')
      const property = part.slice(0, colon).trim().toLowerCase()
      let value = part.slice(colon + 1).trim()
      const important = /!important\s*$/i.test(value)
      if (important) value = value.replace(/!important\s*$/i, '').trim()
      return { property, value, important }
    })
    for (const selector of selectors) rules.push({ selector, declarations, order: order++, source })
  }
  return rules
}

function extractRule(css, selector) {
  const start = css.indexOf(`${selector}{`)
  assert.notEqual(start, -1, `missing base rule ${selector}`)
  const end = css.indexOf('}', start)
  assert.notEqual(end, -1, `unterminated base rule ${selector}`)
  return `${selector}{${css.slice(start + selector.length + 1, end)}}`
}

function element(tag, attrs = {}, children = []) {
  const node = { tag, attrs, children, parent: null }
  for (const child of children) child.parent = node
  return node
}

function fixture({ bodyAttrs = {}, surface = 'bot', left = null, side = false, panel = false } = {}) {
  const main = element('main', { class: 'dsb-main' })
  const frameChildren = [main]
  if (panel) frameChildren.push(element('aside', { class: 'bt-panel' }))
  if (side) frameChildren.push(element('aside', { class: 'dsb-side' }))
  const frame = element('div', { class: 'dsb-frame', 'data-surface': surface }, frameChildren)
  const root = element('div', { id: 'root' }, [frame])
  const bodyChildren = [root]
  // Bot mode portals its left column straight onto document.body, outside #root.
  const leftCol = left ? element('div', { class: 'bt-leftcol', 'data-left': left }) : null
  if (leftCol) bodyChildren.push(leftCol)
  const body = element('body', bodyAttrs, bodyChildren)
  return { body, frame, main, leftCol, side: frameChildren.find(child => child.attrs.class === 'dsb-side') ?? null, panel: frameChildren.find(child => child.attrs.class === 'bt-panel') ?? null }
}

function matchCompound(node, input) {
  let rest = input.trim()
  if (rest === '*') return true
  const nots = []
  rest = rest.replace(/:not\(([^)]+)\)/g, (_whole, inner) => { nots.push(inner); return '' })
  if (nots.some(inner => matchCompound(node, inner))) return false
  const tag = /^[a-z][\w-]*/i.exec(rest)
  if (tag) {
    if (node.tag !== tag[0].toLowerCase()) return false
    rest = rest.slice(tag[0].length)
  }
  rest = rest.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_whole, name, doubleQuoted, singleQuoted, bare) => {
    if (!Object.hasOwn(node.attrs, name)) return '\0'
    const expected = doubleQuoted ?? singleQuoted ?? bare
    if (expected !== undefined && node.attrs[name] !== expected) return '\0'
    return ''
  })
  if (rest.includes('\0')) return false
  rest = rest.replace(/\.([\w-]+)/g, (_whole, name) => {
    const classes = String(node.attrs.class ?? '').split(/\s+/).filter(Boolean)
    return classes.includes(name) ? '' : '\0'
  })
  return !rest.includes('\0') && rest.trim() === ''
}

function matches(node, selector) {
  const parts = selector.trim().split(/\s+/)
  if (!matchCompound(node, parts.at(-1))) return false
  let part = parts.length - 2
  let ancestor = node.parent
  while (part >= 0 && ancestor) {
    if (matchCompound(ancestor, parts[part])) part -= 1
    ancestor = ancestor.parent
  }
  return part < 0
}

function specificity(selector) {
  let ids = 0
  let classes = 0
  let tags = 0
  const text = selector.replace(/:not\(([^)]+)\)/g, (_whole, inner) => {
    const nested = specificity(inner)
    ids += nested[0]; classes += nested[1]; tags += nested[2]
    return ''
  })
  ids += (text.match(/#[\w-]+/g) ?? []).length
  classes += (text.match(/\.[\w-]+|\[[^\]]+\]/g) ?? []).length
  for (const part of text.split(/\s+/)) {
    if (/^[a-z][\w-]*/i.test(part)) tags += 1
  }
  return [ids, classes, tags]
}

function compareSpecificity(a, b) {
  for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return a[index] - b[index]
  return 0
}

function resolveVars(input, vars) {
  let text = input
  for (let pass = 0; pass < 12; pass += 1) {
    const next = text.replace(/var\((--[\w-]+)(?:,\s*([^()]+))?\)/g, (_whole, name, fallback) => {
      if (Object.hasOwn(vars, name) && vars[name] !== undefined) return String(vars[name])
      return fallback === undefined ? '' : fallback.trim()
    })
    if (next === text) break
    text = next
  }
  return text.trim()
}

function channelsOf(value) {
  const hex = /^#([0-9a-f]{6})$/i.exec(value)
  if (hex) {
    const number = Number.parseInt(hex[1], 16)
    return { r: (number >> 16) & 0xff, g: (number >> 8) & 0xff, b: number & 0xff, a: 1 }
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)$/i.exec(value)
  if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: rgb[4] === undefined ? 1 : Number(rgb[4]) }
  if (value === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  const mix = /^color-mix\(in srgb,\s*(#[0-9a-f]{6})\s+([\d.]+)%,\s*transparent\)$/i.exec(value)
  if (mix) return { ...channelsOf(mix[1]), a: Number(mix[2]) / 100 }
  throw new Error(`unexpected computed color ${JSON.stringify(value)}`)
}

function background(node, rules, vars) {
  const candidates = []
  for (const rule of rules) {
    if (!matches(node, rule.selector)) continue
    for (const declaration of rule.declarations) {
      if (declaration.property !== 'background') continue
      candidates.push({
        raw: declaration.value,
        value: resolveVars(declaration.value, vars),
        important: declaration.important,
        specificity: specificity(rule.selector),
        order: rule.order,
        selector: rule.selector,
        source: rule.source,
      })
    }
  }
  candidates.sort((a, b) => Number(a.important) - Number(b.important)
    || compareSpecificity(a.specificity, b.specificity)
    || a.order - b.order)
  const winner = candidates.at(-1)
  return winner ? { ...winner, color: channelsOf(winner.value) } : undefined
}

test('material mode paints only sidebar layers with opaque theme colors across real surfaces', () => {
  const materialCss = readFileSync(join(appDir, 'src/material.css'), 'utf8')
  const appCss = readFileSync(join(appDir, 'ui/src/app.css'), 'utf8')
  const teamCss = readFileSync(join(repoRoot, 'ds-bot/src/client/styles.js'), 'utf8')
  const baseRules = parseRules([
    extractRule(teamCss, '.bt-leftcol'),
    extractRule(teamCss, '.bt-leftcol[data-left=drawer]'),
    extractRule(appCss, '.dsb-side'),
  ].join('\n'), 'base')
  const materialRules = parseRules(materialCss, 'material')
  const rules = [...baseRules, ...materialRules]
  let checked = 0

  for (const [themeName, theme] of Object.entries(BUILT_IN_THEMES)) {
    for (const mode of ['light', 'dark']) {
      const palette = theme[mode]
      const vars = { '--bt-sidebar': palette.sidebar, '--bt-main': palette.bg }
      const expected = channelsOf(palette.sidebar)
      const opaqueSidebar = (node, label, env = vars) => {
        const paint = background(node, rules, env)
        assert.ok(paint, `${themeName}/${mode} ${label}: sidebar has a background`)
        assert.equal(paint.color.a, 1, `${themeName}/${mode} ${label}: sidebar background must be opaque, got ${paint.value}`)
        assert.deepEqual([paint.color.r, paint.color.g, paint.color.b], [expected.r, expected.g, expected.b])
        checked += 1
        return paint
      }
      const materialOn = { 'data-bt-material': 'on' }
      for (const left of ['open', 'rail']) {
        const view = fixture({ bodyAttrs: materialOn, surface: 'bot', left })
        const paint = opaqueSidebar(view.leftCol, `Bot ${left}`)
        assert.equal(paint.source, 'material', 'material-on Bot sidebar is painted by the sidebar rule itself')
        assert.ok(view.leftCol.parent === view.body && view.leftCol.parent.children.some(child => child.attrs.id === 'root'),
          'portal left column lives directly under body, not inside the frame to paint')
      }
      const agent = fixture({ bodyAttrs: materialOn, surface: 'agent', side: true })
      opaqueSidebar(agent.side, 'Agent expanded')

      const drawer = fixture({ bodyAttrs: materialOn, surface: 'bot', left: 'drawer' })
      const drawerPaint = opaqueSidebar(drawer.leftCol, 'Bot drawer')
      assert.equal(drawerPaint.source, 'base', 'drawer keeps its existing opaque sidebar fill')

      const off = fixture({ bodyAttrs: { 'data-bt-material': 'off' }, surface: 'bot', left: 'open' })
      assert.equal(opaqueSidebar(off.leftCol, 'material off Bot').source, 'base')
      const offAgent = fixture({ bodyAttrs: { 'data-bt-material': 'off' }, surface: 'agent', side: true })
      assert.equal(opaqueSidebar(offAgent.side, 'material off Agent').source, 'base')

      const custom = fixture({ bodyAttrs: { 'data-bt-material': 'on', 'data-bt-bg': '' }, surface: 'bot', left: 'open' })
      assert.equal(opaqueSidebar(custom.leftCol, 'custom background Bot').source, 'base')
      const customAgent = fixture({ bodyAttrs: { 'data-bt-material': 'on', 'data-bt-bg': '' }, surface: 'agent', side: true })
      assert.equal(opaqueSidebar(customAgent.side, 'custom background Agent').source, 'base')
    }
  }
  assert.ok(checked >= 60, `checked all built-in themes and states, got ${checked}`)

  const light = BUILT_IN_THEMES.deepseek.light
  const vars = { '--bt-sidebar': light.sidebar, '--bt-main': light.bg }
  const view = fixture({ bodyAttrs: { 'data-bt-material': 'on' }, surface: 'bot', left: 'open', panel: true })
  const bodyPaint = background(view.body, rules, vars)
  assert.equal(bodyPaint.value, 'transparent', 'body stays on its original transparent material background')
  assert.equal(bodyPaint.color.a, 0)
  const framePaint = background(view.frame, rules, vars)
  assert.equal(framePaint.selector, 'body:not([data-bt-material="off"]):not([data-bt-bg]) .dsb-frame')
  assert.ok(framePaint.raw.startsWith('color-mix(') && framePaint.color.a < 1,
    'the whole frame keeps its original material coat rather than being painted opaque')
  const mainPaint = background(view.main, rules, vars)
  assert.equal(mainPaint.selector, 'body:not([data-bt-material="off"]):not([data-bt-bg]) .dsb-main')
  assert.equal(mainPaint.color.a, 1)
  assert.equal(mainPaint.raw, 'var(--bt-main)')
  assert.equal(mainPaint.value, light.bg)
  const panelPaint = background(view.panel, rules, vars)
  assert.equal(panelPaint.selector, 'body:not([data-bt-material="off"]):not([data-bt-bg]) .bt-panel')
  assert.equal(panelPaint.raw, 'var(--bt-main)')
  assert.equal(panelPaint.value, light.bg)
  assert.equal(panelPaint.color.a, 1)
})
