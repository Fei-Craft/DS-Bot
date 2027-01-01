import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')

const UI_SCAN_ROOTS = [
  { prefix: 'ds-bot/src/client', dir: join(PLUGIN, 'src', 'client'), exts: ['.js'] },
  { prefix: 'app/ui/src', dir: join(REPO, 'app', 'ui', 'src'), exts: ['.js', '.css'] },
]

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'yield', 'await', 'else', 'do', 'new', 'instanceof',
])
const REGEX_PREV_PUNCT = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>'])

// Strip comments in a JS/CSS-aware pass so `/*` inside JS `//` comments, string literals,
// or regex literals (e.g. `// api.deepseek.com/v1/tools/*`) never swallows subsequent code.
// Inside JS template literals, CSS block comments `/* ... */` are still stripped.
function stripComments(source, isCss) {
  let out = ''
  let i = 0
  const n = source.length
  const blank = text => text.replace(/[^\n]/g, ' ')

  if (isCss) {
    while (i < n) {
      if (source[i] === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2)
        const stop = end === -1 ? n : end + 2
        out += blank(source.slice(i, stop))
        i = stop
        continue
      }
      if (source[i] === '"' || source[i] === "'") {
        const q = source[i]
        let j = i + 1
        while (j < n && source[j] !== q) {
          if (source[j] === '\\') j += 2
          else j += 1
        }
        const stop = j < n ? j + 1 : n
        out += source.slice(i, stop)
        i = stop
        continue
      }
      out += source[i]
      i += 1
    }
    return out
  }

  const stack = [] // 'tmpl' when inside `${...}` nested in a template literal
  let canStartRegex = true
  const scanTemplateBody = () => {
    while (i < n) {
      if (source[i] === '\\') {
        out += source.slice(i, i + 2)
        i += 2
        continue
      }
      if (source[i] === '`') {
        out += '`'
        i += 1
        canStartRegex = false
        return
      }
      if (source[i] === '$' && source[i + 1] === '{') {
        out += '${'
        i += 2
        stack.push('tmpl')
        canStartRegex = true
        return
      }
      if (source[i] === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2)
        const stop = end === -1 ? n : end + 2
        out += blank(source.slice(i, stop))
        i = stop
        continue
      }
      out += source[i]
      i += 1
    }
  }

  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]

    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i + 2)
      const stop = end === -1 ? n : end
      out += blank(source.slice(i, stop))
      i = stop
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? n : end + 2
      out += blank(source.slice(i, stop))
      i = stop
      continue
    }
    if (ch === '/' && canStartRegex) {
      let j = i + 1
      let inClass = false
      while (j < n && source[j] !== '\n') {
        if (source[j] === '\\') { j += 2; continue }
        if (source[j] === '[') { inClass = true; j += 1; continue }
        if (source[j] === ']') { inClass = false; j += 1; continue }
        if (source[j] === '/' && !inClass) break
        j += 1
      }
      if (j < n && source[j] === '/') {
        j += 1
        while (j < n && /[a-z]/i.test(source[j])) j += 1
        out += source.slice(i, j)
        i = j
        canStartRegex = false
        continue
      }
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1
      while (j < n && source[j] !== ch) {
        if (source[j] === '\\') j += 2
        else j += 1
      }
      const stop = j < n ? j + 1 : n
      out += source.slice(i, stop)
      i = stop
      canStartRegex = false
      continue
    }
    if (ch === '`') {
      out += ch
      i += 1
      scanTemplateBody()
      continue
    }
    if (ch === '{' && stack.length > 0) {
      stack.push('brace')
      out += ch
      i += 1
      canStartRegex = true
      continue
    }
    if (ch === '}' && stack.length > 0) {
      const top = stack.pop()
      out += ch
      i += 1
      if (top === 'tmpl') scanTemplateBody()
      else canStartRegex = true
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < n && /[\w$]/.test(source[j])) j += 1
      const word = source.slice(i, j)
      out += word
      i = j
      canStartRegex = REGEX_PREV_KEYWORDS.has(word)
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < n && /[\w.]/.test(source[j])) j += 1
      out += source.slice(i, j)
      i = j
      canStartRegex = false
      continue
    }
    if (!/\s/.test(ch)) {
      canStartRegex = REGEX_PREV_PUNCT.has(ch) || ch === '}'
    }
    out += ch
    i += 1
  }
  return out
}

function stripTemplateInterpolations(source) {
  let out = ''
  let i = 0
  while (i < source.length) {
    if (source[i] === '$' && source[i + 1] === '{') {
      let depth = 1
      i += 2
      while (i < source.length && depth > 0) {
        if (source[i] === '{') depth += 1
        else if (source[i] === '}') depth -= 1
        i += 1
      }
      out += ' '
      continue
    }
    out += source[i]
    i += 1
  }
  return out
}

// Single-rule static scanner: inspects declarations within each individual CSS rule block.
// Declarations split across separate selectors or media queries are intentionally out of scope.
function extractCssRules(source, isCss = false) {
  // Strip comments in a JS/CSS-aware pass, then strip JS template interpolations
  // (including nested braces like `${fn({ a: 1 })}`).
  const cleaned = stripTemplateInterpolations(stripComments(source, isCss))
  const rules = []
  let i = 0
  while (i < cleaned.length) {
    const open = cleaned.indexOf('{', i)
    if (open === -1) break
    const close = cleaned.indexOf('}', open + 1)
    if (close === -1) break
    // If another `{` appears before `}`, skip to the inner block (e.g. `@media (...) { .a { ... } }`).
    const nested = cleaned.indexOf('{', open + 1)
    if (nested !== -1 && nested < close) {
      i = nested
      continue
    }
    const body = cleaned.slice(open + 1, close).trim()
    // Walk back to the start of the selector (after `;`, `{`, `}`, or newline).
    let start = open - 1
    while (start >= 0 && !'{};\r\n'.includes(cleaned[start])) start -= 1
    const selector = cleaned.slice(start + 1, open).trim()
    if (selector && !selector.startsWith('@') && body) {
      rules.push({ selector, body })
    }
    i = close + 1
  }
  return rules
}

export function findFlexEllipsisRules(file, source) {
  const hits = []
  const isCss = file.endsWith('.css')
  for (const { selector, body } of extractCssRules(source, isCss)) {
    if (/(?:^|;)\s*display\s*:\s*(?:inline-)?flex\b/i.test(body)
      && /(?:^|;)\s*text-overflow\s*:\s*ellipsis\b/i.test(body)) {
      hits.push(`${file}: ${selector} combines display:flex/inline-flex with text-overflow:ellipsis (truncate an inner text span instead)`)
    }
  }
  return hits
}

export function findShrinkableCircularDots(file, source) {
  const hits = []
  const isCss = file.endsWith('.css')
  for (const { selector, body } of extractCssRules(source, isCss)) {
    if (!/\.[\w-]*-dot\b/.test(selector)) continue
    if (!/(?:^|;)\s*border-radius\s*:\s*(?:50%|999px)/i.test(body)) continue
    if (!/(?:^|;)\s*width\s*:/i.test(body) || !/(?:^|;)\s*height\s*:/i.test(body)) continue
    if (/(?:^|;)\s*position\s*:\s*(?:absolute|fixed)\b/i.test(body)) continue
    if (/(?:^|;)\s*(?:flex\s*:\s*none|flex-shrink\s*:\s*0)\b/i.test(body)) continue
    hits.push(`${file}: ${selector} circular dot must declare flex:none or flex-shrink:0`)
  }
  return hits
}

test('flex containers never apply text-overflow: ellipsis directly and circular *-dot rules stay non-shrinkable', () => {
  const flexEllipsis = []
  const shrinkableDots = []
  for (const root of UI_SCAN_ROOTS) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!root.exts.some(ext => rel.endsWith(ext)) || rel.startsWith('locales/')) continue
      const file = `${root.prefix}/${rel}`
      const text = readFileSync(join(root.dir, rel), 'utf8')
      flexEllipsis.push(...findFlexEllipsisRules(file, text))
      shrinkableDots.push(...findShrinkableCircularDots(file, text))
    }
  }
  assert.deepEqual(flexEllipsis, [])
  assert.deepEqual(shrinkableDots, [])

  // Negative & positive self-checks.
  assert.equal(findFlexEllipsisRules('x.css', '.a{display:flex;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}').length, 1)
  assert.equal(findFlexEllipsisRules('x.css', '.b{display:inline-flex;align-items:center;text-overflow:ellipsis}').length, 1)
  assert.equal(findFlexEllipsisRules('x.css', '.c{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}').length, 0)
  assert.equal(findFlexEllipsisRules('x.css', '.d{display:inline-flex;align-items:center;min-width:0}').length, 0)
  assert.equal(findFlexEllipsisRules('x.js', '.e{transition:${fn({ a: 1 })};display:flex;text-overflow:ellipsis}').length, 1)
  assert.equal(findFlexEllipsisRules('x.js', '.ok{transition:${fn({ a: 1 })}}.bad{display:flex;text-overflow:ellipsis}').length, 1)
  // `/*` inside JS `//` comments, strings, or regex literals must not swallow subsequent CSS rules.
  assert.equal(findFlexEllipsisRules('x.js', '// https://example.com/v1/tools/*\nconst CSS = `.bad{display:flex;text-overflow:ellipsis}`\n/* end */').length, 1)
  assert.equal(findFlexEllipsisRules('x.js', 'const glob = "api/*";\nconst CSS = `.bad{display:flex;text-overflow:ellipsis}`\n/* end */').length, 1)
  assert.equal(findFlexEllipsisRules('x.js', 'const re = /[/*]/;\nconst CSS = `.bad{display:flex;text-overflow:ellipsis}`\n/* end */').length, 1)
  assert.equal(findFlexEllipsisRules('x.js', 'const CSS = `/* .ignored{display:flex;text-overflow:ellipsis} */ .ok{display:flex}`').length, 0)

  assert.equal(findShrinkableCircularDots('x.css', '.bt-foo-dot{width:6px;height:6px;border-radius:50%;background:var(--bt-green)}').length, 1)
  assert.equal(findShrinkableCircularDots('x.css', '.bt-bar-dot{width:6px;height:6px;border-radius:999px;background:var(--bt-ink-3)}').length, 1)
  assert.equal(findShrinkableCircularDots('x.css', '.bt-ok-dot{flex:none;width:6px;height:6px;border-radius:50%}').length, 0)
  assert.equal(findShrinkableCircularDots('x.css', '.bt-ok2-dot{flex-shrink:0;width:6px;height:6px;border-radius:50%}').length, 0)
  assert.equal(findShrinkableCircularDots('x.css', '.bt-abs-dot{position:absolute;width:8px;height:8px;border-radius:50%}').length, 0)
})
