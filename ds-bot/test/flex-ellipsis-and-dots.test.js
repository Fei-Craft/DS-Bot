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

function extractCssRules(source) {
  // Strip CSS comments and JS template interpolations (including nested braces like `${fn({ a: 1 })}`).
  const cleaned = stripTemplateInterpolations(source.replace(/\/\*[\s\S]*?\*\//g, ''))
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
  for (const { selector, body } of extractCssRules(source)) {
    if (/(?:^|;)\s*display\s*:\s*(?:inline-)?flex\b/i.test(body)
      && /(?:^|;)\s*text-overflow\s*:\s*ellipsis\b/i.test(body)) {
      hits.push(`${file}: ${selector} combines display:flex/inline-flex with text-overflow:ellipsis (truncate an inner text span instead)`)
    }
  }
  return hits
}

export function findShrinkableCircularDots(file, source) {
  const hits = []
  for (const { selector, body } of extractCssRules(source)) {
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

  assert.equal(findShrinkableCircularDots('x.css', '.bt-foo-dot{width:6px;height:6px;border-radius:50%;background:var(--bt-green)}').length, 1)
  assert.equal(findShrinkableCircularDots('x.css', '.bt-bar-dot{width:6px;height:6px;border-radius:999px;background:var(--bt-ink-3)}').length, 1)
  assert.equal(findShrinkableCircularDots('x.css', '.bt-ok-dot{flex:none;width:6px;height:6px;border-radius:50%}').length, 0)
  assert.equal(findShrinkableCircularDots('x.css', '.bt-ok2-dot{flex-shrink:0;width:6px;height:6px;border-radius:50%}').length, 0)
  assert.equal(findShrinkableCircularDots('x.css', '.bt-abs-dot{position:absolute;width:8px;height:8px;border-radius:50%}').length, 0)
})
