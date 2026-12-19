import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')
const CLIENT = join(PLUGIN, 'src', 'client')
const APP_CSS = join(REPO, 'app', 'ui', 'src')

const squeeze = value => value.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').replace(/\s*,\s*/g, ',').trim()

// Comments are not styles. A trailing comment follows a space, which a URL's `://` lacks.
const stripComments = text => text.split(/\r?\n/)
  .map(line => (/^\s*(\/\/|\/\*|\*\/|\*\s|\*$)/.test(line) ? '' : line.replace(/\s\/\/\s.*$/, '')))
  .join('\n')

// Splits a comma-separated CSS selector list without splitting inside parentheses.
function splitSelectors(selectorList) {
  const out = []
  let depth = 0
  let start = 0
  for (let i = 0; i < selectorList.length; i += 1) {
    const ch = selectorList[i]
    if (ch === '(' || ch === '[') depth += 1
    else if ((ch === ')' || ch === ']') && depth > 0) depth -= 1
    else if (ch === ',' && depth === 0) {
      const part = selectorList.slice(start, i).trim()
      if (part) out.push(part)
      start = i + 1
    }
  }
  const tail = selectorList.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

// Extracts top-level and nested CSS declaration blocks (skipping @-rules' own headers).
function parseCssRules(text) {
  const rules = []
  const outlineResetRe = /(?:^|[;{\s])outline\s*:\s*(?:none|0(?:\s|!important|;|$))/i
  const focusRe = /:(?:focus-visible|focus-within|focus)\b/
  // Match leaf declaration blocks `{ ... }` without nested braces.
  const blockRe = /([^{};`]+?)\{([^{}]*)\}/g
  for (const match of text.matchAll(blockRe)) {
    const rawHeader = match[1].trim()
    const body = match[2]
    if (!rawHeader || rawHeader.startsWith('@') || !body.includes(':')) continue
    // Skip JS statements/expressions that happened to match before `{`.
    if (/(?:=>|\bfunction\b|\bif\b|\belse\b|\bfor\b|\bwhile\b|\breturn\b|\bconst\b|\blet\b|\bvar\b|\btry\b|\bcatch\b)/.test(rawHeader)) continue
    const line = text.slice(0, match.index).split('\n').length
    const selectors = splitSelectors(rawHeader)
    const hasOutlineReset = outlineResetRe.test(body)
    const hasFocusPseudo = selectors.some(sel => focusRe.test(sel))
    rules.push({ selectors, body, line, hasOutlineReset, hasFocusPseudo })
  }
  return rules
}

// True when the declaration block provides a visible focus indicator (not just removing outline).
function hasVisibleFocusStyle(body) {
  const decls = body.split(';').map(d => d.trim()).filter(Boolean)
  for (const decl of decls) {
    const colon = decl.indexOf(':')
    if (colon < 0) continue
    const prop = decl.slice(0, colon).trim().toLowerCase()
    const val = decl.slice(colon + 1).trim().toLowerCase()
    if (prop === 'outline' && !/^(?:none|0)(?:\s*!important)?$/.test(val)) return true
    if (prop === 'outline-color' && val !== 'transparent') return true
    if (prop === 'box-shadow' && !/^none(?:\s*!important)?$/.test(val)) return true
    if ((prop === 'border' || prop === 'border-color') && !/^(?:none|0|transparent)(?:\s*!important)?$/.test(val)) return true
    if ((prop === 'background' || prop === 'background-color') && !/^(?:none|transparent)(?:\s*!important)?$/.test(val)) return true
  }
  return false
}

// Strips :where(...) / :is(...) outer wrappers for simple matching.
function unwrapPseudo(sel) {
  const m = sel.match(/^:(?:where|is)\((.+)\)$/)
  return m ? m[1].trim() : sel
}

// True when a selector targets an interactive control (input, textarea, select, button, or input-like class).
function isInteractiveSelector(sel) {
  const clean = unwrapPseudo(sel).replace(/:(?:focus-visible|focus-within|focus|hover|active|disabled|not\([^)]*\)|has\([^)]*\))/g, '').trim()
  if (!clean) return false
  // Take the rightmost compound selector (the subject of the rule).
  const subject = clean.split(/[\s>+~]+/).pop() ?? ''
  if (!subject) return false
  if (/^(?:input|textarea|select|button)(?:[.#[:]|$)/i.test(subject)) return true
  if (/\[(?:contenteditable|role=["']?(?:textbox|searchbox|combobox|button)["']?)/i.test(subject)) return true
  if (/\.(?:bt|dsb)-(?:input|select|sel)(?=$|[.#[:\s])/.test(subject)) return true
  if (/-(?:input|textarea|edit|select|search(?:-in)?|trigger|jump|btn)\b/.test(subject)) return true
  return false
}

// Checks whether an interactive selector that resets outline has a matching visible focus replacement.
function findUnreplacedFocusOutlines(text) {
  const rules = parseCssRules(text)
  const focusRules = rules.filter(r => r.hasFocusPseudo && hasVisibleFocusStyle(r.body))
  const out = []

  const hasReplacementFor = (sel, ruleLine) => {
    const clean = unwrapPseudo(sel)
    const base = clean.replace(/:(?:focus-visible|focus-within|focus)\b/g, '').trim()
    // Build candidate wrapper selectors (ancestors or `-input`/`-in` stem).
    const ancestors = []
    const parts = base.split(/\s+/)
    if (parts.length > 1) {
      const parent = parts[0]
      if (parent.startsWith('.')) {
        ancestors.push(parent)
        const parentStem = parent.replace(/-(?:input|in|wrap|inner)$/, '')
        if (parentStem !== parent) ancestors.push(parentStem)
      }
    }
    const lastClass = (base.match(/\.[\w-]+/g) ?? []).pop() ?? ''
    if (lastClass) {
      const stem = lastClass.replace(/-(?:input|in)$/, '')
      if (stem !== lastClass) ancestors.push(stem)
    }
    const compPrefix = lastClass.match(/^(\.(?:bt|dsb)-[a-z0-9]+-)/)?.[1] ?? ''

    for (const fr of focusRules) {
      for (const fs of fr.selectors) {
        const fClean = unwrapPseudo(fs)
        // 1. Direct focus rule on the same selector (or inside :is(...) / :where(...)).
        const fBase = fClean.replace(/:(?:focus-visible|focus-within|focus)\b/g, '').trim()
        if (fBase === base || (lastClass && new RegExp(`(?:^|[,(\\s])${lastClass.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[,)\\s:[.])`).test(fBase))) {
          return true
        }
        // 2. Ancestor or stem wrapper with :focus-within or :has(...:focus-visible...).
        if (/:focus-within\b|:has\([^)]*:focus/.test(fClean)) {
          for (const anc of ancestors) {
            if (new RegExp(`(?:^|[,(\\s])${anc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[,)\\s:[.])`).test(fClean)) {
              return true
            }
          }
          // 3. Immediately adjacent same-component wrapper (e.g., .bt-mem-ask:focus-within above .bt-mem-input).
          if (compPrefix && Math.abs(fr.line - ruleLine) <= 5 && fClean.includes(compPrefix)) {
            return true
          }
        }
      }
    }
    return false
  }

  for (const rule of rules) {
    if (!rule.hasOutlineReset) continue
    for (const sel of rule.selectors) {
      if (!isInteractiveSelector(sel)) continue
      // If this rule itself is a :focus/:focus-visible rule with a visible replacement, it's fine.
      if (/:(?:focus-visible|focus)\b/.test(sel) && hasVisibleFocusStyle(rule.body)) continue
      if (!hasReplacementFor(sel, rule.line)) {
        out.push(squeeze(sel))
      }
    }
  }
  return out
}

function scanRepoFocusOutlines() {
  const violations = []
  const scanFile = (label, absolutePath) => {
    const text = stripComments(readFileSync(absolutePath, 'utf8'))
    for (const sel of findUnreplacedFocusOutlines(text)) {
      violations.push(`${label}: ${sel}`)
    }
  }
  for (const file of readdirSync(CLIENT, { recursive: true }).filter(name => name.endsWith('.js')).map(name => name.replaceAll('\\', '/'))) {
    scanFile(`ds-bot/src/client/${file}`, join(CLIENT, file))
  }
  for (const file of readdirSync(APP_CSS, { recursive: true }).filter(name => name.endsWith('.css')).map(name => name.replaceAll('\\', '/'))) {
    scanFile(`app/ui/src/${file}`, join(APP_CSS, file))
  }
  return violations
}

test('interactive selectors keep a visible focus indicator', () => {
  const violations = scanRepoFocusOutlines()
  assert.equal(
    violations.length,
    0,
    `${violations.join('\n')}\nKeep a visible :focus-visible or wrapper :has(:focus-visible)/:focus-within indicator when removing outline.`,
  )
})

test('focus outline guard catches unreplaced resets and allows visible replacements', () => {
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo input{outline:none}'), ['.bt-foo input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:0}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('input.bt-bar:focus{outline:none}'), ['input.bt-bar:focus'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo input{outline:none}.bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}'), [])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}'), [])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-dialog{outline:none}'), [])
})
