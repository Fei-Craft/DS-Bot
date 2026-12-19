// Finds the colors, corner radii and springs in src/client that skip the shared ones,
// plus the app's own stylesheets (`app/ui/src/**/*.css`), frozen `!important` counts,
// CSS cubic-bezier curves and numeric z-index layer specks outside the LAYER ladder.
// test/style-debt.json lists the ones written before the check; the test fails when a
// file gets one more, and when one is gone but still listed.
//
//   node scripts/style-debt.mjs           prints what it finds now
//   node scripts/style-debt.mjs --write   lowers test/style-debt.json to what is left
//
// --write only lowers counts. A new entry is added by hand, so it shows in review.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')
const CLIENT = join(PLUGIN, 'src', 'client')
const APP_CSS = join(REPO, 'app', 'ui', 'src')
export const DEBT = join(PLUGIN, 'test', 'style-debt.json')

// The theme colors, the Bot colors, the characters (their models and the generated
// flat art) and the service logos.
const PALETTES = new Set(['themes.js', 'inks.js', 'characters.js', 'avatar/models.js', 'connector-marks.js', 'plugin-marks.js', 'browser-marks.js', 'provider-logo-data.js'])
export const RADII = ['0', '4px', '6px', '8px', '10px', '12px', '16px', '18px', '20px', '22px', '999px', '50%', 'inherit']

const COLOR = /#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^)]*\)/gi
// Named colors count in the value of a CSS declaration that takes a color. A quoted
// value is JavaScript data, such as a Bot's color name, not CSS.
const NAMES = ('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood '
  + 'cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen '
  + 'darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray '
  + 'darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia '
  + 'gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender '
  + 'lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink '
  + 'lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon '
  + 'mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise '
  + 'mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid '
  + 'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red '
  + 'rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow '
  + 'springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen').split(' ')
const NAMED = new RegExp(`(?<![\\w-])(?:${NAMES.join('|')})(?![\\w-])`, 'gi')
const TAKES_COLOR = /(?<![\w-])(--[\w-]+|color|background(?:-color)?|border(?:-[a-z]+)*|outline(?:-color)?|fill|stroke|(?:box|text)-shadow|(?:caret|accent|text-decoration|column-rule)(?:-color)?)\s*:\s*([^;{}'"`]*)/g
const RADIUS = new RegExp([
  /border(?:-[a-z]+)*-radius\s*:\s*((?:\$\{[^}]*\}|[^;{}`'"])+)/.source,
  /['"]?\bborder\w*Radius['"]?\s*[:=]\s*['"]?((?:\$\{[^}]*\}|[^,;}'"])+)/.source,
  /setProperty\(\s*['"]border(?:-[a-z]+)*-radius['"]\s*,\s*['"]((?:\$\{[^}]*\}|[^'"])+)/.source,
].join('|'), 'g')
const SPRING = /\bspringEasing\([^)]*\)|\blinear\([^)]*\)/g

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

// Every literal color in `text` and where it starts.
function* colorLiterals(text) {
  for (const { 0: value, index } of text.matchAll(COLOR)) yield { value: plain(value), index }
  for (const declaration of text.matchAll(TAKES_COLOR)) {
    const start = declaration.index + declaration[0].length - declaration[2].length
    for (const { 0: value, index } of declaration[2].matchAll(NAMED)) yield { value: value.toLowerCase(), index: start + index }
  }
}

// The gradient(…) that holds `index`, or ''.
function gradientAround(line, index) {
  const start = line.lastIndexOf('gradient(', index)
  if (start < 0) return ''
  let depth = 0
  for (let at = start; at < line.length; at += 1) {
    if (line[at] === '(') depth += 1
    else if (line[at] === ')' && --depth === 0) return at > index ? line.slice(start, at + 1) : ''
  }
  return ''
}

// `before` ends inside a --bt-* declaration of the base sheet's body rules, where the
// theme variables get their default values.
function definesToken(before) {
  const open = before.lastIndexOf('{')
  if (open < 0 || !/--bt-[\w-]+\s*:[^;{}]*$/.test(before)) return false
  const selector = before.slice(Math.max(before.lastIndexOf('}', open), before.lastIndexOf('`', open)) + 1, open).trim()
  return /^body(?:\[[\w-]+\])?$/.test(selector)
}

// A literal color that is not a hard-coded one: a theme variable's default value, or
// black used for its alpha (shadows, scrims, and masks, whose ramps run to transparent).
function exempt(file, value, text, index) {
  const start = text.lastIndexOf('\n', index - 1) + 1
  const end = text.indexOf('\n', index)
  const line = text.slice(start, end < 0 ? undefined : end)
  const before = line.slice(0, index - start)
  if ((file === 'styles.js' && definesToken(before)) || value.startsWith('rgba(0,0,0,')) return true
  if (!/^#000(?:000)?$/.test(value)) return false
  return /<mask\b(?!.*<\/mask>)/.test(before) || gradientAround(line, index - start).includes('transparent')
}

const squeeze = value => value.replace(/\s*([(),/])\s*/g, '$1').replace(/\s+/g, ' ').trim()
const plain = value => squeeze(value.toLowerCase())

// A step is one corner of a border-radius value; a bare number in a React style is px.
const steps = value => value.replace(/!important/g, '').replace(/\([^)]*\)/g, group => group.replace(/\s+/g, '')).trim().split(/\s*\/\s*|\s+/)
  .map(step => (/^\d*\.?\d+$/.test(step) && step !== '0' ? `${step}px` : step))

// Each check takes a file name and its code, and returns the values that skip the shared ones.
export const checks = {
  colors: (file, text) => (PALETTES.has(file) ? [] : [...colorLiterals(text)]
    .filter(({ value, index }) => !exempt(file, value, text, index))
    .map(({ value }) => value)),
  radii: (file, text) => [...text.matchAll(RADIUS)]
    .flatMap(match => steps(match[1] ?? match[2] ?? match[3]))
    .filter(step => !RADII.includes(step) && !step.startsWith('var(')),
  springs: (file, text) => (file === 'motion.js' ? [] : [...text.matchAll(SPRING)].map(({ 0: call }) => squeeze(call))),
  // Raw cubic-bezier in stylesheets; JS curves are already frozen by the
  // UI architecture guard, so this kind only scans .css files.
  curves: (file, text) => (file.endsWith('.css') ? [...text.matchAll(/\bcubic-bezier\([^)]*\)/g)].map(({ 0: call }) => squeeze(call)) : []),
  // Frozen !important counts: a file may only ever lose them.
  importants: (_file, text) => [...text.matchAll(/!important/g)].map(() => '!important'),
  // Numeric z-index at or above the PANE rung that is not a --bt-z-* token.
  // Token definitions live in ui/layers.js, which is exempt.
  layerSpecks: (file, text) => {
    if (file.endsWith('ui/layers.js')) return []
    const out = []
    for (const m of text.matchAll(/z-index\s*:\s*(-?\d+(?:\.\d+)?)/gi)) {
      if (Number(m[1]) >= 45) out.push(`z-index:${m[1]}`)
    }
    for (const m of text.matchAll(/\bzIndex\s*[:=]\s*['"]?(-?\d+(?:\.\d+)?)['"]?/g)) {
      if (Number(m[1]) >= 45) out.push(`zIndex:${m[1]}`)
    }
    for (const m of text.matchAll(/setProperty\(\s*['"]z-index['"]\s*,\s*['"]?(-?\d+(?:\.\d+)?)['"]?/g)) {
      if (Number(m[1]) >= 45) out.push(`zIndex:${m[1]}`)
    }
    return out
  },
  // Interactive selectors must not remove focus outlines without a visible replacement.
  focusOutlines: (_file, text) => findUnreplacedFocusOutlines(text),
}

// Comments are not styles. A trailing comment follows a space, which a URL's `://` lacks.
const code = text => text.split(/\r?\n/)
  .map(line => (/^\s*(\/\/|\/\*|\*\/|\*\s|\*$)/.test(line) ? '' : line.replace(/\s\/\/\s.*$/, '')))
  .join('\n')

export function findStyles(dir = CLIENT) {
  const found = Object.fromEntries(Object.keys(checks).map(kind => [kind, {}]))
  const scan = (file, absolutePath) => {
    const text = code(readFileSync(absolutePath, 'utf8'))
    for (const [kind, check] of Object.entries(checks)) {
      for (const value of check(file, text)) {
        const counts = (found[kind][file] ??= {})
        counts[value] = (counts[value] ?? 0) + 1
      }
    }
  }
  for (const file of readdirSync(dir, { recursive: true }).filter(name => name.endsWith('.js')).map(name => name.replaceAll('\\', '/'))) {
    scan(file, join(dir, file))
  }
  // The desktop app's own stylesheets (app.css & friends) join the same
  // freeze: colors/radii/springs/curves/importants at their current counts.
  for (const file of readdirSync(APP_CSS, { recursive: true }).filter(name => name.endsWith('.css')).map(name => name.replaceAll('\\', '/'))) {
    scan(`app/ui/src/${file}`, join(APP_CSS, file))
  }
  return found
}

export const readDebt = () => JSON.parse(readFileSync(DEBT, 'utf8'))

// Each listed entry keeps the smaller of its listed and its found count.
export function lowered(debt, found) {
  return Object.fromEntries(Object.entries(debt).map(([kind, files]) => [kind, Object.fromEntries(Object.entries(files)
    .map(([file, values]) => [file, Object.fromEntries(Object.entries(values)
      .map(([value, count]) => [value, Math.min(count, found[kind]?.[file]?.[value] ?? 0)])
      .filter(([, count]) => count > 0))])
    .filter(([, values]) => Object.keys(values).length > 0))]))
}

const sorted = item => (typeof item === 'object'
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => [key, sorted(value)]))
  : item)
const format = debt => `${JSON.stringify(sorted(debt), null, 2)}\n`

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = findStyles()
  if (process.argv.includes('--write')) writeFileSync(DEBT, format(lowered(readDebt(), found)))
  else process.stdout.write(format(found))
}
