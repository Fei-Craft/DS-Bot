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
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadAcorn, parseModule } from './lib/acorn.mjs'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')
const CLIENT = join(PLUGIN, 'src', 'client')
const APP_CSS = join(REPO, 'app', 'ui', 'src')
const START_CSS = join(REPO, 'app', 'src', 'start')
const DEEP_VIEW = join(PLUGIN, 'src', 'deep-view')
const OFFICE = join(PLUGIN, 'src', 'office')
export const DEBT = join(PLUGIN, 'test', 'style-debt.json')

// The theme colors, the Bot colors, the characters (their models and the generated
// flat art) and the service logos.
const PALETTES = new Set(['themes.js', 'themes-editor.js', 'inks.js', 'characters.js', 'avatar/models.js', 'connector-marks.js', 'plugin-marks.js', 'browser-marks.js', 'provider-logo-data.js'])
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
  springs: (file, text) => (file === 'springs.js' ? [] : [...text.matchAll(SPRING)].map(({ 0: call }) => squeeze(call))),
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

// --- Focus-outline regression guard (balanced-brace, scope-aware CSS parser) ---
const INVISIBLE_KEYWORDS = new Set(['none', 'transparent', 'initial', 'inherit', 'unset', 'revert', 'revert-layer'])
const ZERO_LENGTH_RE = /^[+-]?0(?:\.0+)?(?:[a-z%]+)?$/i
const LENGTH_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[a-z%]+)?$/i
const OUTLINE_RESET_VAL_RE = /^(?:none|0(?:\.0+)?(?:[a-z%]+)?)$/i
const FOCUS_PSEUDO_RE = /:(?:focus-visible|focus-within|focus)\b/
const RESTRICTED_AT_SCOPE_RE = /^@(?:supports\s+not\b|container\b|media\b[^;{]*(?:forced-colors|prefers-color-scheme|prefers-reduced-motion|(?:max|min)-(?:width|height)|(?:[<>]=?[^;{]*\b(?:width|height)\b|\b(?:width|height)\b[^;{]*[<>]=?)|hover\s*:\s*none|pointer\s*:\s*coarse|\bprint\b))/i
const THEME_SCOPE_SELECTOR_RE = /\[data-ds-dark-theme\b|\[data-theme\b/i

function stripCssComments(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\'' || ch === '"') {
      const q = ch
      out += ch
      i += 1
      while (i < text.length) {
        out += text[i]
        if (text[i] === '\\' && i + 1 < text.length) {
          out += text[i + 1]
          i += 2
          continue
        }
        if (text[i] === q) { i += 1; break }
        i += 1
      }
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'new', 'of', 'yield', 'await', 'else', 'do',
])
const STRING_PREFIX_KEYWORDS = new Set([
  ...REGEX_PREFIX_KEYWORDS, 'from', 'import', 'export',
])

function skipTemplateInterpolation(source, start) {
  let i = start
  let depth = 1
  let canStartRegex = true
  while (i < source.length && depth > 0) {
    const ch = source[i]
    if (/\s/.test(ch)) { i += 1; continue }
    if (ch === '=' && source[i + 1] === '>') { i += 2; canStartRegex = true; continue }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === '/' && canStartRegex) {
      i += 1
      let inClass = false
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue }
        if (source[i] === '[') { inClass = true; i += 1; continue }
        if (source[i] === ']' && inClass) { inClass = false; i += 1; continue }
        if (source[i] === '/' && !inClass) { i += 1; break }
        if (source[i] === '\n') break
        i += 1
      }
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1
      canStartRegex = false
      continue
    }
    if (ch === '\'' || ch === '"') {
      const q = ch
      i += 1
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue }
        if (source[i] === q) { i += 1; break }
        if (source[i] === '\n' || source[i] === '\r') break
        i += 1
      }
      canStartRegex = false
      continue
    }
    if (ch === '`') {
      i += 1
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) { i += 2; continue }
        if (source[i] === '$' && source[i + 1] === '{') {
          i = skipTemplateInterpolation(source, i + 2)
          continue
        }
        if (source[i] === '`') { i += 1; break }
        i += 1
      }
      canStartRegex = false
      continue
    }
    if (ch === '{') { depth += 1; canStartRegex = true; i += 1; continue }
    if (ch === '}') { depth -= 1; canStartRegex = false; i += 1; continue }
    if (/[a-zA-Z_$]/.test(ch)) {
      const wordStart = i
      i += 1
      while (i < source.length && /[\w$]/.test(source[i])) i += 1
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(source.slice(wordStart, i))
      continue
    }
    if (/[0-9]/.test(ch)) {
      i += 1
      while (i < source.length && /[\w.]/.test(source[i])) i += 1
      canStartRegex = false
      continue
    }
    canStartRegex = '([{,;:=!&|?~+-*%^'.includes(ch)
    i += 1
  }
  return i
}

function collectPatternNames(pattern, out) {
  if (!pattern || typeof pattern !== 'object') return
  if (pattern.type === 'Identifier') { out.add(pattern.name); return }
  if (pattern.type === 'AssignmentPattern') { collectPatternNames(pattern.left, out); return }
  if (pattern.type === 'RestElement') { collectPatternNames(pattern.argument, out); return }
  if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements) collectPatternNames(el, out)
    return
  }
  if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      collectPatternNames(prop.type === 'RestElement' ? prop.argument : prop.value, out)
    }
  }
}

function collectBlockBindings(stmts, out) {
  for (const stmt of stmts ?? []) {
    if (!stmt || typeof stmt !== 'object') continue
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) collectPatternNames(decl.id, out)
    } else if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id?.type === 'Identifier') {
      out.add(stmt.id.name)
    }
  }
}

function extractCssFromJsFallback(source) {
  const chunks = []
  let i = 0
  let canStartRegex = true
  let lastWord = ''
  while (i < source.length) {
    const ch = source[i]
    if (/\s/.test(ch)) { i += 1; continue }
    if (ch === '<' && source[i + 1] === '/') {
      i += 2
      canStartRegex = false
      lastWord = ''
      continue
    }
    if (ch === '=' && source[i + 1] === '>') {
      i += 2
      canStartRegex = true
      lastWord = ''
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === '/' && canStartRegex) {
      i += 1
      let inClass = false
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue }
        if (source[i] === '[') { inClass = true; i += 1; continue }
        if (source[i] === ']' && inClass) { inClass = false; i += 1; continue }
        if (source[i] === '/' && !inClass) { i += 1; break }
        if (source[i] === '\n') break
        i += 1
      }
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1
      canStartRegex = false
      lastWord = ''
      continue
    }
    if (ch === '\'' || ch === '"') {
      // Unescaped apostrophes in JSX text (e.g. `<p>Don't</p>`) immediately follow
      // a non-keyword word character; skip them so they never swallow later CSS templates.
      if (ch === '\'' && i > 0 && /[\w$]/.test(source[i - 1]) && !STRING_PREFIX_KEYWORDS.has(lastWord)) {
        i += 1
        canStartRegex = false
        lastWord = ''
        continue
      }
      const q = ch
      let j = i + 1
      let closed = false
      while (j < source.length) {
        if (source[j] === '\\') { j += 2; continue }
        if (source[j] === '\n' || source[j] === '\r') break
        if (source[j] === q) { j += 1; closed = true; break }
        j += 1
      }
      // Only consume as a JS string literal if a matching quote closes on the same line.
      i = closed ? j : i + 1
      canStartRegex = false
      lastWord = ''
      continue
    }
    if (ch === '`') {
      i += 1
      let buf = ''
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) {
          buf += source[i] + source[i + 1]
          i += 2
          continue
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          i = skipTemplateInterpolation(source, i + 2)
          continue
        }
        if (source[i] === '`') { i += 1; break }
        buf += source[i]
        i += 1
      }
      if (buf.includes('{') && buf.includes(':')) chunks.push(buf)
      canStartRegex = false
      lastWord = ''
      continue
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i
      i += 1
      while (i < source.length && /[\w$]/.test(source[i])) i += 1
      lastWord = source.slice(start, i)
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(lastWord)
      continue
    }
    if (/[0-9]/.test(ch)) {
      i += 1
      while (i < source.length && /[\w.]/.test(source[i])) i += 1
      canStartRegex = false
      lastWord = ''
      continue
    }
    canStartRegex = '([{,;:=!&|?~+-*%^'.includes(ch)
    lastWord = ''
    i += 1
  }
  return chunks
}

// Extracts template-literal CSS chunks from JS/JSX modules using acorn AST (falling
// back to a regex-literal-aware scanner for JSX) so JS syntax never confuses CSS parsing.
function extractCssFromJs(source) {
  // Fail loud if acorn itself cannot be resolved; only JSX/syntax parse failures fall back.
  loadAcorn()
  let ast
  try {
    ast = parseModule(source)
  } catch {
    return extractCssFromJsFallback(source)
  }
  // Only substitute module-top-level `const` strings, and respect lexical shadowing in inner scopes.
  const constStrings = new Map()
  for (const stmt of ast.body ?? []) {
    const declNode = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (declNode?.type !== 'VariableDeclaration' || declNode.kind !== 'const') continue
    for (const decl of declNode.declarations) {
      if (decl.id?.type !== 'Identifier' || !decl.init) continue
      let val = null
      if (decl.init.type === 'Literal' && typeof decl.init.value === 'string') {
        val = decl.init.value
      } else if (decl.init.type === 'TemplateLiteral' && decl.init.expressions.length === 0) {
        val = decl.init.quasis[0]?.value.cooked ?? decl.init.quasis[0]?.value.raw ?? ''
      }
      if (val !== null) constStrings.set(decl.id.name, val)
    }
  }
  const chunks = []
  const visit = (node, shadowed) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'TemplateLiteral') {
      let buf = ''
      for (let i = 0; i < node.quasis.length; i += 1) {
        buf += node.quasis[i].value.cooked ?? node.quasis[i].value.raw
        if (i < node.expressions.length) {
          const expr = node.expressions[i]
          if (expr.type === 'Identifier' && constStrings.has(expr.name) && !shadowed.has(expr.name)) {
            buf += constStrings.get(expr.name)
          } else if (expr.type === 'Literal' && typeof expr.value === 'string') {
            buf += expr.value
          }
          visit(expr, shadowed)
        }
      }
      if (buf.includes('{') && buf.includes(':')) chunks.push(buf)
      return
    }
    let childShadowed = shadowed
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      childShadowed = new Set(shadowed)
      if (node.type === 'FunctionExpression' && node.id?.type === 'Identifier') childShadowed.add(node.id.name)
      for (const param of node.params ?? []) collectPatternNames(param, childShadowed)
    } else if (node.type === 'BlockStatement') {
      childShadowed = new Set(shadowed)
      collectBlockBindings(node.body, childShadowed)
    } else if (node.type === 'SwitchStatement') {
      childShadowed = new Set(shadowed)
      for (const c of node.cases ?? []) collectBlockBindings(c.consequent, childShadowed)
    } else if (node.type === 'ForStatement' && node.init?.type === 'VariableDeclaration') {
      childShadowed = new Set(shadowed)
      for (const decl of node.init.declarations) collectPatternNames(decl.id, childShadowed)
    } else if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left?.type === 'VariableDeclaration') {
      childShadowed = new Set(shadowed)
      for (const decl of node.left.declarations) collectPatternNames(decl.id, childShadowed)
    } else if (node.type === 'CatchClause' && node.param) {
      childShadowed = new Set(shadowed)
      collectPatternNames(node.param, childShadowed)
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'type') continue
      if (Array.isArray(value)) {
        for (const item of value) visit(item, childShadowed)
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        visit(value, childShadowed)
      }
    }
  }
  visit(ast, new Set())
  return chunks
}

function splitTopLevel(str, delimiter) {
  const out = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '\'' || ch === '"') { quote = ch; continue }
    if (ch === '(' || ch === '[') depth += 1
    else if ((ch === ')' || ch === ']') && depth > 0) depth -= 1
    else if (ch === delimiter && depth === 0) {
      const part = str.slice(start, i).trim()
      if (part) out.push(part)
      start = i + 1
    }
  }
  const tail = str.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

function topLevelTokens(val) {
  const tokens = []
  let depth = 0
  let quote = ''
  let cur = ''
  for (let i = 0; i < val.length; i += 1) {
    const ch = val[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && i + 1 < val.length) { cur += val[i + 1]; i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '\'' || ch === '"') { quote = ch; cur += ch; continue }
    if (ch === '(') { depth += 1; cur += ch }
    else if (ch === ')') { if (depth > 0) depth -= 1; cur += ch }
    else if (/\s/.test(ch) && depth === 0) {
      if (cur) { tokens.push(cur); cur = '' }
    } else {
      cur += ch
    }
  }
  if (cur) tokens.push(cur)
  return tokens
}

function parseDeclarations(declText) {
  const decls = []
  for (const raw of splitTopLevel(declText, ';')) {
    const colon = raw.indexOf(':')
    if (colon < 0) continue
    const prop = raw.slice(0, colon).trim().toLowerCase()
    const val = raw.slice(colon + 1).trim().replace(/\s*!important\s*$/i, '').trim()
    if (prop && val) decls.push({ prop, val })
  }
  return decls
}

function resolveNestedSelectors(parents, children) {
  if (!parents.length) return children
  const out = []
  for (const p of parents) {
    for (const c of children) {
      out.push(c.includes('&') ? c.replaceAll('&', p) : `${p} ${c}`)
    }
  }
  return out
}

// Walks a CSS block using balanced braces, preserving @-rule scopes and CSS nesting.
function parseCssBlock(css, atScopes, parentSelectors, out) {
  let i = 0
  let stmtStart = 0
  let ownDecls = ''
  while (i < css.length) {
    const ch = css[i]
    if (ch === '\'' || ch === '"') {
      const q = ch
      i += 1
      while (i < css.length) {
        if (css[i] === '\\') { i += 2; continue }
        if (css[i] === q) { i += 1; break }
        i += 1
      }
      continue
    }
    if (ch === ';') {
      const stmt = css.slice(stmtStart, i).trim()
      if (stmt && !stmt.startsWith('@')) ownDecls += `${stmt};`
      i += 1
      stmtStart = i
      continue
    }
    if (ch === '{') {
      const header = css.slice(stmtStart, i).trim()
      let depth = 1
      const bodyStart = i + 1
      i += 1
      while (i < css.length && depth > 0) {
        const c = css[i]
        if (c === '\'' || c === '"') {
          const q = c
          i += 1
          while (i < css.length) {
            if (css[i] === '\\') { i += 2; continue }
            if (css[i] === q) { i += 1; break }
            i += 1
          }
          continue
        }
        if (c === '{') depth += 1
        else if (c === '}') depth -= 1
        i += 1
      }
      const body = css.slice(bodyStart, i - 1)
      stmtStart = i
      if (!header) continue
      if (header.startsWith('@')) {
        if (/^@(?:keyframes|-webkit-keyframes|font-face|property|counter-style)\b/i.test(header)) continue
        parseCssBlock(body, [...atScopes, squeeze(header)], parentSelectors, out)
      } else {
        const selectors = resolveNestedSelectors(parentSelectors, splitTopLevel(header, ','))
        if (body.includes('{')) {
          const insertAt = out.length
          const declPart = parseCssBlock(body, atScopes, selectors, out)
          if (declPart) {
            const decls = parseDeclarations(declPart)
            if (decls.length) out.splice(insertAt, 0, { selectors, decls, atScopes: [...atScopes] })
          }
        } else {
          const decls = parseDeclarations(body)
          if (decls.length) out.push({ selectors, decls, atScopes: [...atScopes] })
        }
      }
      continue
    }
    i += 1
  }
  const tail = css.slice(stmtStart).trim()
  if (tail && !tail.startsWith('@')) ownDecls += `${tail};`
  return ownDecls
}

function parseCssRules(text, isJs = false) {
  const chunks = isJs ? extractCssFromJs(text) : [text]
  const rules = []
  for (const chunk of chunks) parseCssBlock(stripCssComments(chunk), [], [], rules)
  return rules
}

// True when a color value renders as fully invisible (transparent, zero-alpha, or CSS keyword).
function isInvisibleColor(raw) {
  const val = raw.trim().toLowerCase()
  if (!val || INVISIBLE_KEYWORDS.has(val)) return true
  if (/^#(?:[0-9a-f]{3}0|[0-9a-f]{6}00)$/.test(val)) return true
  const fn = val.match(/^([a-z-]+)\((.*)\)$/)
  if (!fn) return false
  const [, name, inner] = fn
  if (/^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)$/.test(name)) {
    const slash = inner.indexOf('/')
    if (slash >= 0) {
      const alpha = inner.slice(slash + 1).trim()
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)%?$/.test(alpha) && Number.parseFloat(alpha) === 0) return true
    } else if (name === 'rgba' || name === 'hsla') {
      const parts = splitTopLevel(inner, ',')
      if (parts.length === 4 && /^[+-]?(?:\d+\.?\d*|\.\d+)%?$/.test(parts[3]) && Number.parseFloat(parts[3]) === 0) {
        return true
      }
    }
  }
  if (name === 'color-mix') {
    const args = splitTopLevel(inner, ',').slice(1)
    if (args.length > 0 && args.every((arg) => {
      const toks = topLevelTokens(arg)
      return toks.some(t => isInvisibleColor(t) || ZERO_LENGTH_RE.test(t))
    })) return true
  }
  return false
}

// True when at least one box-shadow layer has non-zero geometry and a non-invisible color.
function isVisibleBoxShadow(raw) {
  for (const layer of splitTopLevel(raw, ',')) {
    const lower = layer.trim().toLowerCase()
    if (!lower || INVISIBLE_KEYWORDS.has(lower)) continue
    const tokens = topLevelTokens(lower).filter(t => t !== 'inset')
    let hasNonZeroLength = false
    let hasInvisibleColor = false
    for (const tok of tokens) {
      if (LENGTH_TOKEN_RE.test(tok) || tok.startsWith('calc(')) {
        if (!ZERO_LENGTH_RE.test(tok)) hasNonZeroLength = true
      } else if (isInvisibleColor(tok)) {
        hasInvisibleColor = true
      }
    }
    if (hasNonZeroLength && !hasInvisibleColor) return true
  }
  return false
}

const BORDER_STYLE_VISIBLE_RE = /^(?:solid|dashed|dotted|double|groove|ridge|inset|outset|var\(.+\))$/
const OUTLINE_STYLE_VISIBLE_RE = /^(?:auto|solid|dashed|dotted|double|groove|ridge|inset|outset|var\(.+\))$/

function applyBorderDecls(decls, initial = null) {
  let zeroWidth = initial?.zeroWidth ?? false
  let noneStyle = initial?.noneStyle ?? false
  let shorthandVisible = false
  let colorVisible = false
  let colorInvisible = false
  for (const { prop, val } of decls) {
    const cleanVal = val.trim().toLowerCase()
    if (!cleanVal) continue
    const tokens = topLevelTokens(cleanVal)
    if (prop === 'border') {
      const hasNoneStyle = tokens.some(t => t === 'none' || t === 'hidden')
        || !tokens.some(t => BORDER_STYLE_VISIBLE_RE.test(t))
      const hasZeroWidth = tokens.some(t => ZERO_LENGTH_RE.test(t))
      zeroWidth = hasZeroWidth
      noneStyle = hasNoneStyle
      colorVisible = false
      colorInvisible = INVISIBLE_KEYWORDS.has(cleanVal) || tokens.some(t => isInvisibleColor(t))
      shorthandVisible = !zeroWidth && !noneStyle && !colorInvisible
    } else if (prop === 'border-width') {
      if (tokens.length > 0 && tokens.every(t => ZERO_LENGTH_RE.test(t))) {
        zeroWidth = true
        shorthandVisible = false
      } else if (tokens.some(t => !ZERO_LENGTH_RE.test(t) && !INVISIBLE_KEYWORDS.has(t))) {
        zeroWidth = false
      }
    } else if (prop === 'border-style') {
      if (tokens.length > 0 && tokens.every(t => t === 'none' || t === 'hidden')) {
        noneStyle = true
        shorthandVisible = false
      } else if (tokens.some(t => BORDER_STYLE_VISIBLE_RE.test(t))) {
        noneStyle = false
      }
    } else if (prop === 'border-color') {
      const invisible = INVISIBLE_KEYWORDS.has(cleanVal) || tokens.every(t => isInvisibleColor(t))
      colorVisible = !invisible
      colorInvisible = invisible
      if (invisible) shorthandVisible = false
    }
  }
  return { zeroWidth, noneStyle, shorthandVisible, colorVisible, colorInvisible }
}

function analyzeOutline(decls, base = null) {
  let style = base?.style ?? 'unset'
  let width = base?.width ?? 'unset'
  let color = base?.color ?? 'unset'
  for (const { prop, val } of decls) {
    const cleanVal = val.trim().toLowerCase()
    if (!cleanVal) continue
    if (prop === 'outline') {
      const toks = topLevelTokens(cleanVal)
      if (toks.length === 0 || toks.every(t => OUTLINE_RESET_VAL_RE.test(t))) {
        style = 'none'
        width = toks.some(t => ZERO_LENGTH_RE.test(t)) ? 'zero' : 'unset'
        color = 'unset'
      } else if (INVISIBLE_KEYWORDS.has(cleanVal)) {
        style = cleanVal === 'hidden' ? 'none' : 'unset'
        width = 'unset'
        color = 'invisible'
      } else {
        if (toks.some(t => t === 'none' || t === 'hidden')) style = 'none'
        else if (toks.some(t => OUTLINE_STYLE_VISIBLE_RE.test(t))) style = 'visible'
        else style = 'none'
        width = toks.some(t => ZERO_LENGTH_RE.test(t)) ? 'zero' : 'visible'
        color = toks.some(t => isInvisibleColor(t)) ? 'invisible' : 'visible'
      }
    } else if (prop === 'outline-style') {
      if (cleanVal === 'none' || cleanVal === 'hidden') style = 'none'
      else if (INVISIBLE_KEYWORDS.has(cleanVal)) style = 'unset'
      else style = 'visible'
    } else if (prop === 'outline-width') {
      if (ZERO_LENGTH_RE.test(cleanVal)) width = 'zero'
      else if (INVISIBLE_KEYWORDS.has(cleanVal)) width = 'unset'
      else width = 'visible'
    } else if (prop === 'outline-color') {
      color = isInvisibleColor(cleanVal) ? 'invisible' : 'visible'
    }
  }
  return {
    style,
    width,
    color,
    reset: style === 'none' || width === 'zero',
    visible: style === 'visible' && width !== 'zero' && color !== 'invisible',
  }
}

function describeFocusStyle(decls, baseBorder = null, baseOutline = null) {
  const outline = analyzeOutline(decls, baseOutline)
  const border = applyBorderDecls(decls, baseBorder)
  let boxShadowVisible = false
  let bgVisible = false
  for (const { prop, val } of decls) {
    const cleanVal = val.trim().toLowerCase()
    if (!cleanVal) continue
    const tokens = topLevelTokens(cleanVal)
    if (prop === 'box-shadow') {
      boxShadowVisible = !INVISIBLE_KEYWORDS.has(cleanVal) && isVisibleBoxShadow(cleanVal)
    } else if (prop === 'background-color') {
      bgVisible = !isInvisibleColor(cleanVal)
    } else if (prop === 'background') {
      bgVisible = !INVISIBLE_KEYWORDS.has(cleanVal) && tokens.some(t => !isInvisibleColor(t))
    }
  }
  const baseBorderHidden = Boolean(baseBorder?.zeroWidth || baseBorder?.noneStyle)
  const borderRestored = baseBorderHidden && !border.zeroWidth && !border.noneStyle && !border.colorInvisible
  const borderVisible = (!border.zeroWidth && !border.noneStyle)
    && (border.shorthandVisible || border.colorVisible || borderRestored)
  const nonOutlineVisible = boxShadowVisible || borderVisible || bgVisible
  return {
    outlineVisible: outline.visible,
    nonOutlineVisible,
    visible: outline.visible || nonOutlineVisible,
  }
}

function hasVisibleFocusStyle(decls, baseBorder = null, baseOutline = null) {
  return describeFocusStyle(decls, baseBorder, baseOutline).visible
}

function unwrapPseudo(sel) {
  const s = sel.trim()
  const m = s.match(/^:(?:where|is)\(/i)
  if (!m) return s
  const open = m[0].length - 1
  let depth = 1
  let i = open + 1
  while (i < s.length && depth > 0) {
    if (s[i] === '(') depth += 1
    else if (s[i] === ')') depth -= 1
    i += 1
  }
  return depth === 0 && i === s.length ? s.slice(open + 1, -1).trim() : s
}

const OPT_IN_MODALITY_PREFIX_RE = /^:where\(\s*html:not\(\[data-bt-modality\]\)\s*,\s*html\[data-bt-kbd\]\s*\)\s+/i

function stripModalityPrefix(sel, allowModality = true) {
  const s = sel.trim().replace(OPT_IN_MODALITY_PREFIX_RE, '')
  if (!allowModality) return s.trim()
  return s
    .replace(/^:where\(\s*html\[data-bt-kbd\]\s*\)\s+/i, '')
    .replace(/^html\[data-bt-kbd\]\s+/i, '')
    .trim()
}

function splitCombinators(sel) {
  const out = []
  let parenDepth = 0
  let bracketDepth = 0
  let quote = ''
  let cur = ''
  for (let i = 0; i < sel.length; i += 1) {
    const ch = sel[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && i + 1 < sel.length) { cur += sel[i + 1]; i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '\'' || ch === '"') { quote = ch; cur += ch; continue }
    if (ch === '(') { parenDepth += 1; cur += ch; continue }
    if (ch === ')') { if (parenDepth > 0) parenDepth -= 1; cur += ch; continue }
    if (ch === '[') { bracketDepth += 1; cur += ch; continue }
    if (ch === ']') { if (bracketDepth > 0) bracketDepth -= 1; cur += ch; continue }
    if (parenDepth === 0 && bracketDepth === 0 && /[\s>+~]/.test(ch)) {
      let run = ch
      while (i + 1 < sel.length && /[\s>+~]/.test(sel[i + 1])) {
        i += 1
        run += sel[i]
      }
      const part = cur.trim()
      if (part) {
        const combinator = run.includes('+') ? '+' : run.includes('~') ? '~' : run.includes('>') ? '>' : ' '
        out.push({ compound: part, combinator })
      }
      cur = ''
      continue
    }
    cur += ch
  }
  const tail = cur.trim()
  if (tail) out.push({ compound: tail, combinator: '' })
  else if (out.length) out[out.length - 1].combinator = ''
  return out
}

function subjectCompound(sel) {
  return splitCombinators(sel).at(-1)?.compound ?? ''
}

function compoundTag(compound) {
  const m = stripNegationAndHas(compound).trim().match(/^[a-z][a-z0-9-]*/i)
  return m ? m[0].toLowerCase() : ''
}

function compoundAttrs(compound) {
  const cleaned = stripNegationAndHas(compound)
  const attrs = []
  let i = 0
  while (i < cleaned.length) {
    if (cleaned[i] === '[') {
      let j = i + 1
      let quote = ''
      while (j < cleaned.length) {
        const ch = cleaned[j]
        if (quote) {
          if (ch === '\\') { j += 2; continue }
          if (ch === quote) quote = ''
        } else if (ch === '\'' || ch === '"') {
          quote = ch
        } else if (ch === ']') {
          j += 1
          break
        }
        j += 1
      }
      const norm = cleaned.slice(i, j).trim()
        .replace(/\s*([~|^$*]?=)\s*/g, '$1')
        .replace(/=\s*["']([^"'\\\s]+)["'](\s+[is])?\]$/i, '=$1$2]')
        .replace(/\s+/g, ' ')
        .toLowerCase()
      if (norm) attrs.push(norm)
      i = j
      continue
    }
    i += 1
  }
  return attrs
}

function compoundCovers(focusCompound, resetCompound) {
  const fTag = compoundTag(focusCompound)
  const rTag = compoundTag(resetCompound)
  if (fTag && fTag !== rTag) return false
  const fClasses = compoundClasses(focusCompound)
  const rClasses = compoundClasses(resetCompound)
  const fAttrs = compoundAttrs(focusCompound)
  const rAttrs = compoundAttrs(resetCompound)
  if (!fAttrs.every(a => rAttrs.includes(a))) return false
  if (fClasses.length === 0) {
    if (fTag !== '') return fTag === rTag
    return fAttrs.length > 0
  }
  return fClasses.every(c => rClasses.includes(c))
}

function expandSelectorBranches(sel, limit = 4) {
  if (limit <= 0) return [sel]
  const m = sel.match(/:(?:is|where)\(/i)
  if (!m) return [sel]
  const start = m.index
  const open = start + m[0].length - 1
  let depth = 1
  let j = open + 1
  while (j < sel.length && depth > 0) {
    if (sel[j] === '(') depth += 1
    else if (sel[j] === ')') depth -= 1
    j += 1
  }
  if (depth !== 0) return [sel]
  const prefix = sel.slice(0, start)
  const suffix = sel.slice(j)
  const inner = sel.slice(open + 1, j - 1)
  const out = []
  for (const branch of splitTopLevel(inner, ',')) {
    out.push(...expandSelectorBranches(`${prefix}${branch}${suffix}`.trim(), limit - 1))
  }
  return out
}

function prefixCovers(fPre, rPre) {
  let ri = 0
  for (const fSeg of fPre) {
    let matched = false
    while (ri < rPre.length) {
      const rSeg = rPre[ri]
      ri += 1
      const combOk = fSeg.combinator === ' '
        ? (rSeg.combinator === ' ' || rSeg.combinator === '>')
        : fSeg.combinator === rSeg.combinator
      if (combOk && compoundCovers(fSeg.compound, rSeg.compound)) {
        matched = true
        break
      }
    }
    if (!matched) return false
  }
  return true
}

function selectorCovers(focusBase, resetBase) {
  if (focusBase === resetBase) return true
  const rBranches = expandSelectorBranches(resetBase)
  if (rBranches.length > 1 || rBranches[0] !== resetBase) {
    return rBranches.every(b => selectorCovers(focusBase, b))
  }
  const fBranches = expandSelectorBranches(focusBase)
  if (fBranches.length > 1 || fBranches[0] !== focusBase) {
    return fBranches.some(b => selectorCovers(b, resetBase))
  }
  const fSegs = splitCombinators(focusBase)
  const rSegs = splitCombinators(resetBase)
  if (!fSegs.length || !rSegs.length) return false
  if (!compoundCovers(fSegs.at(-1).compound, rSegs.at(-1).compound)) return false
  if (fSegs.length === 1) return true
  return prefixCovers(fSegs.slice(0, -1), rSegs.slice(0, -1))
}

function compareSpecificity(a, b) {
  return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2])
}

function maxSpecificity(list) {
  let best = [0, 0, 0]
  for (const spec of list) {
    if (compareSpecificity(spec, best) > 0) best = spec
  }
  return best
}

function selectorSpecificity(sel) {
  let a = 0
  let b = 0
  let c = 0
  let i = 0
  while (i < sel.length) {
    const ch = sel[i]
    if (/[\s>+~*]/.test(ch)) { i += 1; continue }
    if (ch === '[') {
      b += 1
      i += 1
      let quote = ''
      while (i < sel.length) {
        if (quote) {
          if (sel[i] === '\\') { i += 2; continue }
          if (sel[i] === quote) quote = ''
          i += 1
          continue
        }
        if (sel[i] === '\'' || sel[i] === '"') { quote = sel[i]; i += 1; continue }
        if (sel[i] === ']') { i += 1; break }
        i += 1
      }
      continue
    }
    if (ch === '#') {
      a += 1
      i += 1
      while (i < sel.length && /[\w-]/.test(sel[i])) i += 1
      continue
    }
    if (ch === '.') {
      b += 1
      i += 1
      while (i < sel.length && /[\w-]/.test(sel[i])) i += 1
      continue
    }
    if (ch === ':') {
      const isPseudoEl = sel[i + 1] === ':'
      i += isPseudoEl ? 2 : 1
      const nameStart = i
      while (i < sel.length && /[\w-]/.test(sel[i])) i += 1
      const name = sel.slice(nameStart, i).toLowerCase()
      if (sel[i] === '(') {
        let depth = 1
        const innerStart = i + 1
        i += 1
        while (i < sel.length && depth > 0) {
          if (sel[i] === '(') depth += 1
          else if (sel[i] === ')') depth -= 1
          i += 1
        }
        const inner = sel.slice(innerStart, i - 1).trim()
        if (isPseudoEl) {
          c += 1
        } else if (name === 'where') {
          // :where() contributes zero specificity.
        } else if (name === 'is' || name === 'not' || name === 'has') {
          const best = maxSpecificity(splitTopLevel(inner, ',').map(s => selectorSpecificity(s)))
          a += best[0]; b += best[1]; c += best[2]
        } else {
          b += 1
        }
      } else if (isPseudoEl) {
        c += 1
      } else if (name) {
        b += 1
      }
      continue
    }
    if (/[a-zA-Z_-]/.test(ch)) {
      c += 1
      while (i < sel.length && /[\w-]/.test(sel[i])) i += 1
      continue
    }
    i += 1
  }
  return [a, b, c]
}

function stripNegationAndHas(compound) {
  let out = ''
  let i = 0
  while (i < compound.length) {
    if (compound[i] === ':' && /^:(?:has|not)\(/i.test(compound.slice(i))) {
      const open = compound.indexOf('(', i)
      let depth = 1
      i = open + 1
      while (i < compound.length && depth > 0) {
        if (compound[i] === '(') depth += 1
        else if (compound[i] === ')') depth -= 1
        i += 1
      }
      continue
    }
    out += compound[i]
    i += 1
  }
  return out.replace(/:(?:focus-visible|focus-within|focus|hover|active|disabled)\b/g, '')
}

function compoundClasses(compound) {
  const cleaned = stripNegationAndHas(compound)
  const classes = []
  let rest = ''
  let i = 0
  while (i < cleaned.length) {
    if (cleaned[i] === ':' && /^:(?:is|where)\(/i.test(cleaned.slice(i))) {
      const open = cleaned.indexOf('(', i)
      let depth = 1
      let j = open + 1
      while (j < cleaned.length && depth > 0) {
        if (cleaned[j] === '(') depth += 1
        else if (cleaned[j] === ')') depth -= 1
        j += 1
      }
      const inner = cleaned.slice(open + 1, j - 1)
      const branchClassSets = splitTopLevel(inner, ',').map(branch => compoundClasses(subjectCompound(branch)))
      if (branchClassSets.length > 0) {
        const [first, ...others] = branchClassSets
        for (const cls of first) {
          if (others.every(set => set.includes(cls))) classes.push(cls)
        }
      }
      i = j
      continue
    }
    rest += cleaned[i]
    i += 1
  }
  classes.push(...(rest.match(/\.[\w-]+/g) ?? []))
  return classes
}

function extractHasFocusInnerSelectors(compound) {
  const out = []
  let i = 0
  while (i < compound.length) {
    if (compound[i] === ':' && /^:has\(/i.test(compound.slice(i))) {
      const open = compound.indexOf('(', i)
      let depth = 1
      let j = open + 1
      while (j < compound.length && depth > 0) {
        if (compound[j] === '(') depth += 1
        else if (compound[j] === ')') depth -= 1
        j += 1
      }
      if (depth === 0) {
        const inner = compound.slice(open + 1, j - 1)
        for (const branch of splitTopLevel(inner, ',')) {
          if (FOCUS_PSEUDO_RE.test(branch)) {
            const normalized = branch
              .replace(/^[\s>+~]+/, '')
              .replace(/:(?:focus-visible|focus-within|focus)\b/g, '')
              .trim()
            if (normalized) out.push(normalized)
          }
        }
      }
      i = j
      continue
    }
    i += 1
  }
  return out
}

function isInteractiveSelector(sel, allowModality = true) {
  const clean = stripModalityPrefix(unwrapPseudo(sel), allowModality).trim()
  if (!clean) return false
  const rawSubject = subjectCompound(clean)
  if (extractHasFocusInnerSelectors(rawSubject).some(inner => isInteractiveSelector(inner, allowModality))) return true
  const subject = stripNegationAndHas(rawSubject).trim()
  if (!subject) return false
  if (/^(?:input|textarea|select|button)(?:[.#[:]|$)/i.test(subject)) return true
  if (/\[(?:contenteditable|role=["']?(?:textbox|searchbox|combobox|button|listbox)["']?)/i.test(subject)) return true
  if (/\.(?:bt|dsb|dv)-(?:input|select|sel(?:-menu)?)(?=$|[.#[:\s])/.test(subject)) return true
  if (/-(?:input|textarea|edit|select|search(?:-in)?|trigger|jump|btn|field)\b/.test(subject)) return true
  return false
}

const THEME_SCOPE_TOKEN_RE = /\[data-(?:ds-dark-theme|theme)(?:=[^\]]+)?\]/gi

function restrictedAtScopeSet(atScopes) {
  return new Set(atScopes.filter(s => RESTRICTED_AT_SCOPE_RE.test(s)).map(s => s.toLowerCase()))
}

function themeScopeTokens(sel) {
  return [...sel.matchAll(THEME_SCOPE_TOKEN_RE)].map(m => m[0].replace(/\s+/g, '').toLowerCase())
}

// True when replacement scope (frAtScopes, fs) is at least as broad as reset scope (ruleAtScopes, sel).
function scopeCovers(frAtScopes, fs, ruleAtScopes, sel) {
  const ruleAt = restrictedAtScopeSet(ruleAtScopes)
  for (const s of restrictedAtScopeSet(frAtScopes)) {
    if (!ruleAt.has(s)) return false
  }
  const ruleThemes = new Set(themeScopeTokens(sel))
  for (const t of themeScopeTokens(fs)) {
    if (!ruleThemes.has(t)) return false
  }
  return true
}

export function findUnreplacedFocusOutlines(text, { isJs = false, allowModality = true } = {}) {
  const rules = parseCssRules(text, isJs).map((rule, order) => ({ ...rule, order }))
  const focusRules = rules.filter(r => r.selectors.some(sel => FOCUS_PSEUDO_RE.test(sel)))
  const out = []

  const baseStateFor = (baseSel) => {
    let border = { zeroWidth: false, noneStyle: false }
    let outline = { style: 'unset', width: 'unset', color: 'unset' }
    for (const r of rules) {
      if (r.atScopes.some(s => RESTRICTED_AT_SCOPE_RE.test(s))) continue
      for (const s of r.selectors) {
        const clean = stripModalityPrefix(unwrapPseudo(s), allowModality)
        if (FOCUS_PSEUDO_RE.test(clean) || THEME_SCOPE_SELECTOR_RE.test(clean)) continue
        if (!selectorCovers(clean, baseSel)) continue
        const nextBorder = applyBorderDecls(r.decls, border)
        border = { zeroWidth: nextBorder.zeroWidth, noneStyle: nextBorder.noneStyle }
        const nextOutline = analyzeOutline(r.decls, outline)
        outline = { style: nextOutline.style, width: nextOutline.width, color: nextOutline.color }
      }
    }
    return { border, outline }
  }

  const isContainerReplacementOverridden = (fr, fs, fBranch, childBase, ancState) => {
    const fSpec = selectorSpecificity(fs)
    const fBase = fBranch.replace(/:(?:focus-visible|focus-within|focus)\b/g, '').trim()
    for (const orRule of rules) {
      for (const os of orRule.selectors) {
        if (!scopeCovers(orRule.atScopes, os, fr.atScopes, fs)) continue
        const specCmp = compareSpecificity(selectorSpecificity(os), fSpec)
        if (specCmp < 0 || (specCmp === 0 && orRule.order <= fr.order)) continue
        const oClean = stripModalityPrefix(unwrapPseudo(os), allowModality)
        for (const oBranch of expandSelectorBranches(oClean)) {
          const oSubject = splitCombinators(oBranch).at(-1)?.compound ?? ''
          const oFocusWithin = /:focus-within\b/.test(oSubject)
          const oHasFocusInners = extractHasFocusInnerSelectors(oSubject)
          if (FOCUS_PSEUDO_RE.test(oSubject) && !oFocusWithin && oHasFocusInners.length === 0) continue
          if (oHasFocusInners.length > 0 && !oHasFocusInners.some(inner => selectorCovers(inner, childBase))) continue
          const oBase = oBranch.replace(/:(?:focus-visible|focus-within|focus)\b/g, '').trim()
          if (!selectorCovers(oBase, fBase)) continue
          const combined = describeFocusStyle([...fr.decls, ...orRule.decls], ancState.border, ancState.outline)
          if (!combined.visible) return true
        }
      }
    }
    return false
  }

  const hasReplacementFor = (rule, origSel, branchSel) => {
    const clean = stripModalityPrefix(unwrapPseudo(branchSel), allowModality)
    const base = clean.replace(/:(?:focus-visible|focus-within|focus)\b/g, '').trim()
    const resetSpec = selectorSpecificity(origSel)
    const baseState = baseStateFor(base)
    const segments = splitCombinators(base)
    const subject = segments.at(-1)?.compound ?? ''
    const branchHasFocusInners = extractHasFocusInnerSelectors(subjectCompound(clean))
    const subjectClasses = compoundClasses(subject)
    const lastSubjectClass = subjectClasses.at(-1) ?? ''
    const ancestors = []
    for (let idx = 0; idx < segments.length - 1; idx += 1) {
      const { compound, combinator } = segments[idx]
      if (combinator !== ' ' && combinator !== '>') continue
      const prefixSegs = segments.slice(0, idx)
      for (const cls of compoundClasses(compound)) {
        ancestors.push({ cls, prefixSegs })
        const parentStem = cls.replace(/-(?:input|in|wrap|inner)$/, '')
        if (parentStem !== cls) ancestors.push({ cls: parentStem, prefixSegs })
      }
    }
    if (lastSubjectClass) {
      const stem = lastSubjectClass.replace(/-(?:input|in|field)$/, '')
      if (stem !== lastSubjectClass) {
        const prefixSegs = segments.slice(0, -1)
        const stemPrefixSegs = prefixSegs.length > 0 ? prefixSegs : [{ compound: stem, combinator: ' ' }]
        ancestors.push(
          { cls: stem, prefixSegs },
          { cls: `${stem}-ask`, prefixSegs: stemPrefixSegs },
          { cls: `${stem}-field`, prefixSegs: stemPrefixSegs },
        )
      }
    }

    for (const fr of focusRules) {
      for (const fs of fr.selectors) {
        if (!FOCUS_PSEUDO_RE.test(fs)) continue
        if (!allowModality && /\[data-bt-kbd\b/i.test(fs) && !OPT_IN_MODALITY_PREFIX_RE.test(fs.trim())) continue
        // A narrower or disjoint restricted scope cannot satisfy this reset rule.
        if (!scopeCovers(fr.atScopes, fs, rule.atScopes, branchSel)) continue
        const fClean = stripModalityPrefix(unwrapPseudo(fs), allowModality)
        const fBase = fClean.replace(/:(?:focus-visible|focus-within|focus)\b/g, '').trim()
        const fDirectHasInners = extractHasFocusInnerSelectors(subjectCompound(fClean))
        const hasInnerMatch = branchHasFocusInners.length === 0
          || (fDirectHasInners.length > 0 && branchHasFocusInners.every(bInner => fDirectHasInners.some(fInner => selectorCovers(fInner, bInner))))
        const directMatch = /:(?:focus-visible|focus)(?!-within)\b/.test(fs) && hasInnerMatch && selectorCovers(fBase, base)
        if (directMatch) {
          const style = describeFocusStyle(fr.decls, baseState.border, baseState.outline)
          if (style.visible) {
            const specCmp = compareSpecificity(selectorSpecificity(fs), resetSpec)
            if (specCmp > 0 || (specCmp === 0 && fr.order > rule.order)) return true
          }
        }
        for (const fBranch of expandSelectorBranches(fClean)) {
          const fSegs = splitCombinators(fBranch)
          const fSubject = fSegs.at(-1)?.compound ?? ''
          const isFocusWithin = /:focus-within\b/.test(fSubject)
          const hasFocusInners = isFocusWithin ? [] : extractHasFocusInnerSelectors(fSubject)
          if (!isFocusWithin && hasFocusInners.length === 0) continue
          if (!isFocusWithin && !hasFocusInners.some(inner => selectorCovers(inner, base))) continue
          const fPre = fSegs.slice(0, -1)
          const fAncSubjectClasses = compoundClasses(fSubject)
          for (const { cls: anc, prefixSegs } of ancestors) {
            if (!fAncSubjectClasses.includes(anc)) continue
            if (fPre.length > 0 && !prefixCovers(fPre, prefixSegs)) continue
            const ancState = baseStateFor(anc)
            if (
              hasVisibleFocusStyle(fr.decls, ancState.border, ancState.outline)
              && !isContainerReplacementOverridden(fr, fs, fBranch, base, ancState)
            ) return true
          }
        }
      }
    }
    return false
  }

  for (const rule of rules) {
    const outlineInfo = analyzeOutline(rule.decls)
    const isInvisibleFocusOutline = outlineInfo.color === 'invisible'
    if (!outlineInfo.reset && !isInvisibleFocusOutline) continue
    for (const sel of rule.selectors) {
      const branches = expandSelectorBranches(stripModalityPrefix(sel, allowModality))
      let unreplaced = false
      for (const rawBranch of branches) {
        const branch = stripModalityPrefix(unwrapPseudo(rawBranch), allowModality)
        if (!isInteractiveSelector(branch, allowModality)) continue
        const isFocusSel = /:(?:focus-visible|focus)(?!-within)\b/.test(branch)
        if (!outlineInfo.reset && !isFocusSel) continue
        const base = branch.replace(/:(?:focus-visible|focus-within|focus)\b/g, '').trim()
        const baseState = baseStateFor(base)
        if (isFocusSel && hasVisibleFocusStyle(rule.decls, baseState.border, baseState.outline)) continue
        if (!hasReplacementFor(rule, sel, branch)) {
          unreplaced = true
          break
        }
      }
      if (unreplaced) out.push(squeeze(sel))
    }
  }
  return out
}

export function findFocusOutlineViolations() {
  const violations = []
  const scanDir = (root, prefix, exts, isJs, allowModality) => {
    if (!existsSync(root)) return
    for (const raw of readdirSync(root, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!exts.some(ext => rel.endsWith(ext))) continue
      if (rel.endsWith('.generated.js') || /(?:^|\/)vendor-/.test(rel)) continue
      const text = readFileSync(join(root, rel), 'utf8')
      for (const sel of findUnreplacedFocusOutlines(text, { isJs, allowModality })) {
        violations.push(`${prefix}/${rel}: ${sel}`)
      }
    }
  }
  scanDir(CLIENT, 'ds-bot/src/client', ['.js'], true, true)
  scanDir(APP_CSS, 'app/ui/src', ['.css'], false, true)
  scanDir(START_CSS, 'app/src/start', ['.css'], false, false)
  scanDir(DEEP_VIEW, 'ds-bot/src/deep-view', ['.js', '.jsx'], true, false)
  scanDir(OFFICE, 'ds-bot/src/office', ['.js'], true, false)
  return violations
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
