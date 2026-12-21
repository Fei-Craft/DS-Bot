import * as acorn from 'acorn'

const ACORN_OPTS = {
  ecmaVersion: 'latest',
  sourceType: 'script',
  allowAwaitOutsideFunction: true,
  allowReturnOutsideFunction: true,
}

const FENCE_OPEN_RE = /^[ \t]*```(?:js|ts|javascript|typescript)?[ \t]*$/i
const FENCE_CLOSE_RE = /^[ \t]*```[ \t]*$/
const INPUT_DIRECTIVE_PARSE_RE = /^[ \t]*\/\/\s*@input:\s*([^\s]+)\s+<<'([^'\n]+)'[ \t]*$/

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'yield', 'await', 'of', 'else', 'do', 'as', 'satisfies', 'extends',
])

const STMT_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch'])

const BLOCK_PRECEDING_KEYWORDS = new Set([
  'else', 'do', 'try', 'finally', 'catch', 'class', 'function', 'interface',
])

const EXPR_END_KEYWORDS = new Set([
  'true', 'false', 'null', 'undefined', 'this', 'super',
])

const NON_VALUE_BEFORE_POSTFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'of', 'typeof', 'void',
  'delete', 'await', 'yield', 'new', 'else', 'do', 'export', 'default',
  'var', 'let', 'const', 'function', 'class', 'if', 'while', 'for', 'with',
  'switch', 'extends', 'implements',
])

const TYPE_CONTINUATION_PREV = new Set([
  '|', '&', '=', '?', ':', ',', 'extends', 'infer', 'keyof', 'typeof',
  'readonly', 'unique', '=>', '<',
])

const TYPE_CONTINUATION_CUR = new Set([
  '|', '&', '?', ':', 'extends', '=>', 'is', 'in', '[', '<',
])

const CALL_GENERIC_DISALLOWED_TOP = new Set([
  '=', '&&', '||', '??', '==', '!=', '===', '!==', '+', '*', '/', '%',
  ';', '!', 'return', 'await', 'yield', 'throw', 'if', 'else', 'for',
  'while', 'const', 'let', 'var', 'function', 'class', 'new',
])

const MULTI_CHAR_PUNCT = [
  '!==', '===', '>>>=', '>>>', '>>=', '<<=', '**=', '&&=', '||=', '??=',
  '?.', '??', '&&', '||', '!=', '==', '<=', '>=', '=>', '<<', '>>',
  '**', '++', '--', '...', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
]

const DECL_START_KEYWORDS = new Set(['const', 'let', 'var'])

const VALUE_END_TYPES = new Set(['ident', 'num', 'str', 'tmpl_full', 'tmpl_tail', 'regex'])

function canParse(source) {
  try {
    acorn.parse(source, ACORN_OPTS)
    return true
  } catch {
    return false
  }
}

function isIdentStart(ch) {
  const c = ch.charCodeAt(0)
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127
}

function isIdentPart(ch) {
  const c = ch.charCodeAt(0)
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36 ||
    c > 127
  )
}

function isDigit(ch) {
  const c = ch.charCodeAt(0)
  return c >= 48 && c <= 57
}

function isWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v'
}

/**
 * Check whether an inner range of lines (between candidate opening and closing
 * markdown fences) contains a bare closing fence line outside strings,
 * template literals, comments, and `// @input:` heredoc blocks.
 */
function hasUnquotedClosingFence(lines, startIdx, endIdx) {
  let activeHeredocTag = null
  let inBlockComment = false
  let inQuote = null
  let inTemplate = false

  for (let li = startIdx; li <= endIdx; li++) {
    const line = lines[li]
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line

    if (activeHeredocTag !== null) {
      if (clean === activeHeredocTag) activeHeredocTag = null
      continue
    }

    if (!inBlockComment && !inQuote && !inTemplate) {
      const heredocMatch = INPUT_DIRECTIVE_PARSE_RE.exec(clean)
      if (heredocMatch) {
        activeHeredocTag = heredocMatch[2]
        continue
      }
      if (FENCE_CLOSE_RE.test(clean)) {
        return true
      }
    }

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i]
      const next = clean[i + 1]

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false
          i++
        }
        continue
      }

      if (inQuote) {
        if (ch === '\\') {
          i++
        } else if (ch === inQuote) {
          inQuote = null
        }
        continue
      }

      if (inTemplate) {
        if (ch === '\\') {
          i++
        } else if (ch === '`') {
          inTemplate = false
        }
        continue
      }

      if (ch === '/' && next === '/') break
      if (ch === '/' && next === '*') {
        inBlockComment = true
        i++
        continue
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch
        continue
      }
      if (ch === '`') {
        inTemplate = true
      }
    }
  }

  return false
}

/**
 * Unwrap a single outer markdown fenced code block (```js / ```ts / ```javascript /
 * ```typescript / ```) by replacing only the opening and closing fence lines with
 * blank lines so every inner line number stays identical.
 */
export function unwrapCodeFences(rawCode) {
  if (typeof rawCode !== 'string') {
    return { code: rawCode, unwrapped: false }
  }

  const lines = rawCode.split('\n')
  let openIdx = 0
  while (openIdx < lines.length) {
    const trimmed = lines[openIdx].replace(/\r$/, '')
    if (trimmed.trim() !== '') break
    openIdx++
  }

  let closeIdx = lines.length - 1
  while (closeIdx > openIdx) {
    const trimmed = lines[closeIdx].replace(/\r$/, '')
    if (trimmed.trim() !== '') break
    closeIdx--
  }

  if (openIdx >= closeIdx) {
    return { code: rawCode, unwrapped: false }
  }

  const openLine = lines[openIdx].replace(/\r$/, '')
  const closeLine = lines[closeIdx].replace(/\r$/, '')
  if (!FENCE_OPEN_RE.test(openLine) || !FENCE_CLOSE_RE.test(closeLine)) {
    return { code: rawCode, unwrapped: false }
  }

  if (hasUnquotedClosingFence(lines, openIdx + 1, closeIdx - 1)) {
    return { code: rawCode, unwrapped: false }
  }

  const out = lines.slice()
  out[openIdx] = lines[openIdx].endsWith('\r') ? '\r' : ''
  out[closeIdx] = lines[closeIdx].endsWith('\r') ? '\r' : ''
  return { code: out.join('\n'), unwrapped: true }
}

function canStartRegex(prev, lastClosedParenWasStmt, lastClosedBraceWasBlock) {
  if (!prev) return true
  if (prev.type === 'tmpl_head' || prev.type === 'tmpl_mid') return true
  if (prev.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value)
  if (prev.type === 'punct') {
    const v = prev.value
    if (v === ')') return lastClosedParenWasStmt
    if (v === '}') return lastClosedBraceWasBlock
    if (v === ']' || v === '++' || v === '--') return false
    return true
  }
  return false
}

function matchMultiCharPunct(src, i) {
  for (let k = 0; k < MULTI_CHAR_PUNCT.length; k++) {
    const op = MULTI_CHAR_PUNCT[k]
    if (src.startsWith(op, i)) return op
  }
  return null
}

function scanStringLiteral(src, start) {
  const quote = src[start]
  let i = start + 1
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) return i + 1
    if (ch === '\n' || ch === '\r') return i
    i++
  }
  return src.length
}

function scanTemplateChunk(src, start) {
  let i = start
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') return { end: i + 1, hasExpr: false }
    if (ch === '$' && src[i + 1] === '{') return { end: i + 2, hasExpr: true }
    i++
  }
  return { end: src.length, hasExpr: false }
}

function scanRegexLiteral(src, start) {
  let i = start + 1
  let inClass = false
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '[') {
      inClass = true
      i++
      continue
    }
    if (ch === ']') {
      inClass = false
      i++
      continue
    }
    if (ch === '/' && !inClass) {
      i++
      while (i < src.length && isIdentPart(src[i])) i++
      return i
    }
    if (ch === '\n' || ch === '\r') return null
    i++
  }
  return null
}

function scanNumberLiteral(src, start) {
  let i = start
  if (src[i] === '0' && i + 1 < src.length) {
    const next = src[i + 1]
    if (next === 'x' || next === 'X' || next === 'b' || next === 'B' || next === 'o' || next === 'O') {
      i += 2
      while (i < src.length && (isIdentPart(src[i]) || src[i] === '_')) i++
      return i
    }
  }
  while (i < src.length && (isDigit(src[i]) || src[i] === '_')) i++
  if (src[i] === '.' && (isDigit(src[i + 1] || '') || src[i + 1] === 'e' || src[i + 1] === 'E')) {
    i++
    while (i < src.length && (isDigit(src[i]) || src[i] === '_')) i++
  }
  if (src[i] === 'e' || src[i] === 'E') {
    i++
    if (src[i] === '+' || src[i] === '-') i++
    while (i < src.length && (isDigit(src[i]) || src[i] === '_')) i++
  }
  if (src[i] === 'n') i++
  return i
}

/**
 * Tokenize JS/TS source while tracking template literal nesting, regex literals,
 * comments, and newline boundaries for ASI decisions.
 */
function tokenize(src) {
  const tokens = []
  const braceStack = []
  const parenStack = []
  let lastClosedParenWasStmt = false
  let lastClosedBraceWasBlock = false
  let i = 0
  let sawNewline = false

  const push = (type, value, start, end) => {
    const tok = { type, value, start, end, nlBefore: sawNewline }
    tokens.push(tok)
    sawNewline = false
    return tok
  }

  while (i < src.length) {
    const ch = src[i]

    if (isWhitespace(ch)) {
      if (ch === '\n' || ch === '\r') sawNewline = true
      i++
      continue
    }

    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++
      continue
    }

    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n' || src[i] === '\r') sawNewline = true
        i++
      }
      if (i < src.length) i += 2
      continue
    }

    const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null

    if (ch === '"' || ch === "'") {
      const end = scanStringLiteral(src, i)
      push('str', src.slice(i, end), i, end)
      i = end
      continue
    }

    if (ch === '`') {
      const chunk = scanTemplateChunk(src, i + 1)
      if (chunk.hasExpr) {
        push('tmpl_head', src.slice(i, chunk.end), i, chunk.end)
        braceStack.push('tmpl')
      } else {
        push('tmpl_full', src.slice(i, chunk.end), i, chunk.end)
      }
      i = chunk.end
      continue
    }

    if (ch === '}' && braceStack.length > 0 && braceStack[braceStack.length - 1] === 'tmpl') {
      braceStack.pop()
      const chunk = scanTemplateChunk(src, i + 1)
      if (chunk.hasExpr) {
        push('tmpl_mid', src.slice(i, chunk.end), i, chunk.end)
        braceStack.push('tmpl')
      } else {
        push('tmpl_tail', src.slice(i, chunk.end), i, chunk.end)
      }
      i = chunk.end
      continue
    }

    if (ch === '/' && canStartRegex(prev, lastClosedParenWasStmt, lastClosedBraceWasBlock)) {
      const end = scanRegexLiteral(src, i)
      if (end !== null) {
        push('regex', src.slice(i, end), i, end)
        i = end
        continue
      }
    }

    if (isDigit(ch) || (ch === '.' && isDigit(src[i + 1] || ''))) {
      const end = scanNumberLiteral(src, i)
      push('num', src.slice(i, end), i, end)
      i = end
      continue
    }

    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < src.length && isIdentPart(src[end])) end++
      push('ident', src.slice(i, end), i, end)
      i = end
      continue
    }

    const multi = matchMultiCharPunct(src, i)
    if (multi) {
      push('punct', multi, i, i + multi.length)
      i += multi.length
      continue
    }

    if (ch === '(') {
      const isStmt = Boolean(prev && prev.type === 'ident' && STMT_PAREN_KEYWORDS.has(prev.value))
      parenStack.push(isStmt ? 'stmt' : 'expr')
      push('punct', '(', i, i + 1)
      i++
      continue
    }

    if (ch === ')') {
      lastClosedParenWasStmt = parenStack.length > 0 ? parenStack.pop() === 'stmt' : false
      push('punct', ')', i, i + 1)
      i++
      continue
    }

    if (ch === '{') {
      const isBlock =
        !prev ||
        (prev.type === 'punct' && (
          prev.value === ';' ||
          prev.value === '=>' ||
          (prev.value === '}' && lastClosedBraceWasBlock) ||
          (prev.value === ')' && lastClosedParenWasStmt)
        )) ||
        (prev.type === 'ident' && BLOCK_PRECEDING_KEYWORDS.has(prev.value))
      braceStack.push(isBlock ? 'block' : 'obj')
      push('punct', '{', i, i + 1)
      i++
      continue
    }

    if (ch === '}') {
      lastClosedBraceWasBlock = braceStack.length > 0 ? braceStack.pop() === 'block' : true
      push('punct', '}', i, i + 1)
      i++
      continue
    }

    push('punct', ch, i, i + 1)
    i++
  }

  return tokens
}

function createMask(length) {
  return new Uint8Array(length)
}

function markRange(mask, start, end) {
  const from = Math.max(0, start)
  const to = Math.min(mask.length, end)
  for (let i = from; i < to; i++) mask[i] = 1
}

function applyMask(src, mask) {
  let out = ''
  let runStart = 0
  let inErased = false

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    const eraseHere = mask[i] === 1 && ch !== '\n' && ch !== '\r'
    if (eraseHere && !inErased) {
      if (i > runStart) out += src.slice(runStart, i)
      inErased = true
      runStart = i
    } else if (!eraseHere && inErased) {
      out += ' '.repeat(i - runStart)
      inErased = false
      runStart = i
    }
  }

  if (runStart < src.length) {
    out += inErased ? ' '.repeat(src.length - runStart) : src.slice(runStart)
  }
  return out
}

function isClosingTemplateToken(tok) {
  return tok.type === 'tmpl_mid' || tok.type === 'tmpl_tail'
}

function findMatchingDelim(tokens, openIdx, openVal, closeVal) {
  let depth = 0
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok.type === 'punct' && tok.value === openVal) depth++
    else if (openVal === '{' && (tok.type === 'tmpl_head' || tok.type === 'tmpl_mid')) depth++
    else if (tok.type === 'punct' && tok.value === closeVal) {
      depth--
      if (depth === 0) return i
    } else if (closeVal === '}' && isClosingTemplateToken(tok)) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Match a balanced `<...>` generic parameter or argument list starting at `openIdx`.
 * Handles `>>` / `>>>` tokens formed by nested generics without spaces.
 */
function matchGenericAngles(tokens, openIdx, { allowDefault = false, disallowedTop = null } = {}) {
  const open = tokens[openIdx]
  if (!open || open.type !== 'punct' || open.value !== '<') return null

  let angleDepth = 1
  let parenDepth = 0
  let braceDepth = 0
  let bracketDepth = 0

  for (let i = openIdx + 1; i < tokens.length; i++) {
    const tok = tokens[i]
    const v = tok.value

    if (tok.type === 'tmpl_head') {
      braceDepth++
    } else if (isClosingTemplateToken(tok)) {
      if (braceDepth === 0) return null
      braceDepth--
      if (tok.type === 'tmpl_mid') braceDepth++
    } else if (tok.type === 'punct') {
      if (v === '(') parenDepth++
      else if (v === ')') {
        if (parenDepth === 0) return null
        parenDepth--
      } else if (v === '{') braceDepth++
      else if (v === '}') {
        if (braceDepth === 0) return null
        braceDepth--
      } else if (v === '[') bracketDepth++
      else if (v === ']') {
        if (bracketDepth === 0) return null
        bracketDepth--
      }
    }

    if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      if (tok.type === 'punct' && v === '<') {
        angleDepth++
        continue
      }
      if (tok.type === 'punct' && (v === '>' || v === '>>' || v === '>>>')) {
        const count = v.length
        if (angleDepth <= count) {
          const consumed = angleDepth
          return {
            endIdx: i,
            endPos: tok.start + consumed,
            nextIdx: consumed === count ? i + 1 : i,
          }
        }
        angleDepth -= count
        continue
      }
      if (tok.type === 'punct' && v === '>=' && angleDepth === 1) {
        return {
          endIdx: i,
          endPos: tok.start + 1,
          nextIdx: i,
        }
      }
      if (disallowedTop && angleDepth === 1) {
        if (disallowedTop.has(v) && !(allowDefault && v === '=')) return null
      }
    }
  }

  return null
}

function isStatementStart(tokens, i) {
  if (i === 0) return true
  const prev = tokens[i - 1]
  if (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}')) {
    return true
  }
  if (tokens[i].nlBefore) {
    if (prev.type === 'punct' && (
      prev.value === '.' || prev.value === '?.' || prev.value === ',' ||
      prev.value === ':' || prev.value === '=' || prev.value === '(' ||
      prev.value === '[' || prev.value === '?' || prev.value === '&&' ||
      prev.value === '||' || prev.value === '??' || prev.value === '=>' ||
      prev.value === '+' || prev.value === '-' || prev.value === '*' ||
      prev.value === '/' || prev.value === '%' || prev.value === '|' ||
      prev.value === '&'
    )) {
      return false
    }
    if (prev.type === 'ident' && (
      prev.value === 'return' || prev.value === 'throw' || prev.value === 'export' ||
      prev.value === 'const' || prev.value === 'let' || prev.value === 'var'
    )) {
      return false
    }
    return true
  }
  return false
}

function isValueEndToken(tok) {
  if (!tok) return false
  if (VALUE_END_TYPES.has(tok.type)) return true
  if (tok.type === 'punct') {
    return tok.value === ')' || tok.value === ']' || tok.value === '}' || tok.value === '++' || tok.value === '--'
  }
  return false
}

function isTypeContinuationToken(tok) {
  if (!tok) return false
  if (TYPE_CONTINUATION_CUR.has(tok.value)) return true
  return false
}

function canStartType(tok) {
  if (!tok) return false
  if (tok.type === 'ident') return true
  if (tok.type === 'str' || tok.type === 'num') return true
  if (tok.type === 'punct') {
    return tok.value === '{' || tok.value === '[' || tok.value === '(' || tok.value === '-'
  }
  return false
}

function canBeAsOrSatisfiesSubject(prev) {
  if (!prev) return false
  if (prev.type === 'ident') {
    if (EXPR_END_KEYWORDS.has(prev.value)) return true
    return !NON_VALUE_BEFORE_POSTFIX_KEYWORDS.has(prev.value)
  }
  return isValueEndToken(prev)
}

/**
 * Scan a TypeScript type expression starting at `startIdx` and return
 * `{ endIdx, endPos, nextIdx }` covering the last character of the type.
 */
function scanTypeExpr(tokens, startIdx, options = {}) {
  const {
    stopAtAssign = false,
    stopAtComma = false,
    stopAtSemicolon = false,
    stopAtCloseParen = false,
    stopAtOpenBrace = false,
    stopAtArrow = false,
    stopAtInOf = false,
    stopAtTernary = false,
    allowAsiStop = false,
    consumeSemicolon = false,
  } = options

  let angleDepth = 0
  let parenDepth = 0
  let braceDepth = 0
  let bracketDepth = 0
  let i = startIdx
  let lastEndPos = -1
  let lastIdx = startIdx - 1

  while (i < tokens.length) {
    const tok = tokens[i]
    const v = tok.value
    const atTop = angleDepth === 0 && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0

    if (atTop && lastIdx >= startIdx) {
      if (stopAtSemicolon && tok.type === 'punct' && v === ';') {
        if (consumeSemicolon) {
          return { endIdx: i, endPos: tok.end, nextIdx: i + 1 }
        }
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (stopAtAssign && tok.type === 'punct' && v === '=') {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (stopAtComma && tok.type === 'punct' && v === ',') {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (stopAtCloseParen && tok.type === 'punct' && v === ')') {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (stopAtOpenBrace && tok.type === 'punct' && v === '{') {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (stopAtArrow && tok.type === 'punct' && v === '=>') {
        // An arrow inside a top-level function type like `(a: number) => string`
        // should be consumed when `prev` is `)` unless caller explicitly stops.
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (stopAtInOf && tok.type === 'ident' && (v === 'in' || v === 'of')) {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (stopAtTernary && tok.type === 'punct' && (v === '?' || v === ':')) {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (tok.type === 'punct' && (v === '}' || v === ']' || v === ')')) {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (isClosingTemplateToken(tok)) {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (tok.type === 'punct' && (
        v === '&&' || v === '||' || v === '??' || v === '+' || v === '*' ||
        v === '/' || v === '%' || v === '==' || v === '!=' || v === '===' ||
        v === '!==' || v === '<=' || v === '>=' || v === '++' || v === '--' ||
        v === '+=' || v === '-=' || v === '*=' || v === '/=' || v === '.' ||
        v === '?.'
      )) {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (tok.type === 'ident' && (v === 'as' || v === 'satisfies' || v === 'instanceof')) {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
      if (allowAsiStop && tok.nlBefore) {
        const prev = tokens[lastIdx]
        if (!TYPE_CONTINUATION_PREV.has(prev.value) && !isTypeContinuationToken(tok)) {
          return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
        }
      }
    }

    if (tok.type === 'tmpl_head') {
      braceDepth++
    } else if (isClosingTemplateToken(tok)) {
      if (braceDepth === 0) return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      braceDepth--
      if (tok.type === 'tmpl_mid') braceDepth++
    } else if (tok.type === 'punct') {
      if (v === '(') parenDepth++
      else if (v === ')') {
        if (parenDepth === 0) return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
        parenDepth--
      } else if (v === '{') braceDepth++
      else if (v === '}') {
        if (braceDepth === 0) return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
        braceDepth--
      } else if (v === '[') bracketDepth++
      else if (v === ']') {
        if (bracketDepth === 0) return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
        bracketDepth--
      } else if (v === '<') {
        angleDepth++
      } else if (v === '>' || v === '>>' || v === '>>>') {
        if (angleDepth > 0) {
          const count = v.length
          if (angleDepth < count) {
            lastIdx = i
            lastEndPos = tok.start + angleDepth
            return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
          }
          angleDepth -= count
        } else {
          return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
        }
      } else if (v === '>=' && angleDepth === 1 && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        // Handle no-space `Array<string>= []` by ending right after `>`.
        lastIdx = i
        lastEndPos = tok.start + 1
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      } else if (v === '=>' && atTop && !stopAtArrow) {
        // Inside a type like `const f: (a: number) => string = ...`, keep scanning
        // past `=>` when it forms a function type, otherwise stop for callers that
        // asked via stopAtArrow.
      } else if (v === ';' && atTop) {
        return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
      }
    }

    lastIdx = i
    lastEndPos = tok.end
    i++
  }

  if (lastIdx < startIdx) return null
  return { endIdx: lastIdx, endPos: lastEndPos, nextIdx: i }
}

/**
 * Check whether an arrow return-type scan stops directly at `=>` and, if so,
 * ensure we don't eat a ternary branch like `flag ? (a) : (b) => b`.
 */
function scanArrowReturnType(tokens, colonIdx) {
  let i = colonIdx + 1
  if (i >= tokens.length || !canStartType(tokens[i])) return null
  const res = scanTypeExpr(tokens, i, {
    stopAtArrow: true,
    stopAtSemicolon: true,
    stopAtComma: true,
    stopAtCloseParen: true,
    allowAsiStop: true,
  })
  if (!res) return null
  const after = tokens[res.nextIdx]
  if (after && after.type === 'punct' && after.value === '=>') {
    return res
  }
  return null
}

function scanFunctionReturnType(tokens, colonIdx) {
  let i = colonIdx + 1
  if (i >= tokens.length || !canStartType(tokens[i])) return null
  // Handle type predicates like `a is Foo` or `asserts x is Bar`.
  const res = scanTypeExpr(tokens, i, {
    stopAtOpenBrace: true,
    stopAtSemicolon: true,
    stopAtComma: true,
    stopAtCloseParen: true,
    allowAsiStop: true,
  })
  if (!res) return null
  const after = tokens[res.nextIdx]
  if (after && after.type === 'punct' && after.value === '{') {
    return res
  }
  return null
}

/**
 * Erase parameter type annotations and optional `?` markers inside `tokens[openIdx..closeIdx]`.
 * Returns `true` if any TypeScript syntax marker was found in the parameter list.
 */
function eraseParamList(tokens, openIdx, closeIdx, mask) {
  let foundTs = false
  let i = openIdx + 1

  while (i < closeIdx) {
    const tok = tokens[i]
    if (tok.type === 'punct' && tok.value === ',') {
      i++
      continue
    }
    if (tok.type === 'punct' && tok.value === '...') {
      i++
      if (i >= closeIdx) break
    }

    // Consume parameter binding pattern (`ident`, `{...}`, or `[...]`).
    const pTok = tokens[i]
    let patEndIdx = -1
    if (pTok.type === 'ident') {
      patEndIdx = i
    } else if (pTok.type === 'punct' && pTok.value === '{') {
      patEndIdx = findMatchingDelim(tokens, i, '{', '}')
    } else if (pTok.type === 'punct' && pTok.value === '[') {
      patEndIdx = findMatchingDelim(tokens, i, '[', ']')
    } else {
      break
    }
    if (patEndIdx === -1 || patEndIdx >= closeIdx) break

    let cur = patEndIdx + 1
    let optTok = null
    if (cur < closeIdx && tokens[cur].type === 'punct' && tokens[cur].value === '?') {
      const next = tokens[cur + 1]
      if (
        cur + 1 === closeIdx ||
        (next && next.type === 'punct' && (next.value === ':' || next.value === '=' || next.value === ','))
      ) {
        optTok = tokens[cur]
        markRange(mask, optTok.start, optTok.end)
        foundTs = true
        cur++
      }
    }

    if (cur < closeIdx && tokens[cur].type === 'punct' && tokens[cur].value === ':') {
      const colonTok = tokens[cur]
      const typeRes = scanTypeExpr(tokens, cur + 1, {
        stopAtAssign: true,
        stopAtComma: true,
        stopAtCloseParen: true,
      })
      if (typeRes && typeRes.endIdx >= cur + 1 && typeRes.endIdx < closeIdx) {
        markRange(mask, colonTok.start, typeRes.endPos)
        foundTs = true
        cur = typeRes.nextIdx
      }
    }

    // Skip optional default initializer (while recursively stripping TS inside it).
    if (cur < closeIdx && tokens[cur].type === 'punct' && tokens[cur].value === '=') {
      const initStart = cur + 1
      let depth = 0
      let j = initStart
      while (j < closeIdx) {
        const t = tokens[j]
        if (t.type === 'tmpl_head') {
          depth++
        } else if (isClosingTemplateToken(t)) {
          if (depth === 0) break
          depth--
          if (t.type === 'tmpl_mid') depth++
        } else if (t.type === 'punct') {
          if (t.value === '(' || t.value === '{' || t.value === '[') depth++
          else if (t.value === ')' || t.value === '}' || t.value === ']') {
            if (depth === 0) break
            depth--
          } else if (t.value === ',' && depth === 0) {
            break
          }
        }
        j++
      }
      if (j > initStart) processRange(tokens, initStart, j, mask)
      cur = j
    }

    if (cur < closeIdx && tokens[cur].type === 'punct' && tokens[cur].value === ',') {
      i = cur + 1
    } else {
      i = cur
    }
  }

  return foundTs
}

function tryEraseInterfaceDecl(tokens, i, mask) {
  if (!isStatementStart(tokens, i)) return null
  const nameTok = tokens[i + 1]
  if (!nameTok || nameTok.type !== 'ident') return null

  let cur = i + 2
  if (tokens[cur] && tokens[cur].type === 'punct' && tokens[cur].value === '<') {
    const gen = matchGenericAngles(tokens, cur, { allowDefault: true })
    if (!gen) return null
    cur = gen.nextIdx
  }

  if (tokens[cur] && tokens[cur].type === 'ident' && tokens[cur].value === 'extends') {
    cur++
    while (cur < tokens.length && !(tokens[cur].type === 'punct' && tokens[cur].value === '{')) {
      if (tokens[cur].type === 'punct' && tokens[cur].value === ';') return null
      cur++
    }
  }

  if (!tokens[cur] || tokens[cur].type !== 'punct' || tokens[cur].value !== '{') return null
  const closeIdx = findMatchingDelim(tokens, cur, '{', '}')
  if (closeIdx === -1) return null

  let endPos = tokens[closeIdx].end
  let nextIdx = closeIdx + 1
  if (tokens[nextIdx] && tokens[nextIdx].type === 'punct' && tokens[nextIdx].value === ';') {
    endPos = tokens[nextIdx].end
    nextIdx++
  }

  markRange(mask, tokens[i].start, endPos)
  return nextIdx
}

function tryEraseTypeAliasDecl(tokens, i, mask) {
  if (!isStatementStart(tokens, i)) return null
  const nameTok = tokens[i + 1]
  if (!nameTok || nameTok.type !== 'ident') return null

  let cur = i + 2
  if (tokens[cur] && tokens[cur].type === 'punct' && tokens[cur].value === '<') {
    const gen = matchGenericAngles(tokens, cur, { allowDefault: true })
    if (!gen) return null
    cur = gen.nextIdx
  }

  if (!tokens[cur] || tokens[cur].type !== 'punct' || tokens[cur].value !== '=') return null
  const typeRes = scanTypeExpr(tokens, cur + 1, {
    stopAtSemicolon: true,
    allowAsiStop: true,
    consumeSemicolon: true,
  })
  if (!typeRes) return null

  markRange(mask, tokens[i].start, typeRes.endPos)
  return typeRes.nextIdx
}

function handleVarDecl(tokens, i, endLimit, mask) {
  let cur = i + 1
  while (cur < endLimit) {
    const pTok = tokens[cur]
    if (!pTok) break
    let patEndIdx = -1
    if (pTok.type === 'ident') {
      patEndIdx = cur
    } else if (pTok.type === 'punct' && pTok.value === '{') {
      patEndIdx = findMatchingDelim(tokens, cur, '{', '}')
    } else if (pTok.type === 'punct' && pTok.value === '[') {
      patEndIdx = findMatchingDelim(tokens, cur, '[', ']')
    } else {
      break
    }
    if (patEndIdx === -1 || patEndIdx >= endLimit) break

    let after = patEndIdx + 1
    let bangTok = null
    if (
      after < endLimit &&
      tokens[after].type === 'punct' &&
      tokens[after].value === '!' &&
      !tokens[after].nlBefore
    ) {
      const next = tokens[after + 1]
      if (next && next.type === 'punct' && (next.value === ':' || next.value === '=')) {
        bangTok = tokens[after]
        after++
      }
    }

    if (after < endLimit && tokens[after].type === 'punct' && tokens[after].value === ':') {
      const eraseStart = bangTok ? bangTok.start : tokens[after].start
      const typeRes = scanTypeExpr(tokens, after + 1, {
        stopAtAssign: true,
        stopAtComma: true,
        stopAtSemicolon: true,
        stopAtCloseParen: true,
        stopAtInOf: true,
        allowAsiStop: true,
      })
      if (typeRes && typeRes.endIdx >= after + 1) {
        markRange(mask, eraseStart, typeRes.endPos)
        after = typeRes.nextIdx
      }
    } else if (bangTok) {
      markRange(mask, bangTok.start, bangTok.end)
    }

    if (after < endLimit && tokens[after].type === 'punct' && tokens[after].value === '=') {
      const initStart = after + 1
      let parenD = 0
      let braceD = 0
      let bracketD = 0
      let j = initStart
      while (j < endLimit) {
        const t = tokens[j]
        const atTop = parenD === 0 && braceD === 0 && bracketD === 0
        if (atTop && j > initStart) {
          if (t.type === 'punct' && (t.value === ',' || t.value === ';')) break
          if (t.type === 'punct' && (t.value === ')' || t.value === '}' || t.value === ']')) break
          if (isClosingTemplateToken(t)) break
          if (t.nlBefore) {
            const prev = tokens[j - 1]
            const prevContinues = prev && prev.type === 'punct' && (
              prev.value === '=' || prev.value === '+' || prev.value === '-' ||
              prev.value === '*' || prev.value === '/' || prev.value === '%' ||
              prev.value === '&&' || prev.value === '||' || prev.value === '??' ||
              prev.value === '?' || prev.value === ':' || prev.value === ',' ||
              prev.value === '(' || prev.value === '[' || prev.value === '{' ||
              prev.value === '=>' || prev.value === '.' || prev.value === '?.'
            )
            const curContinues = t.type === 'punct' && (
              t.value === '.' || t.value === '?.' || t.value === '?' ||
              t.value === ':' || t.value === '&&' || t.value === '||' ||
              t.value === '??' || t.value === '+' || t.value === '-' ||
              t.value === '*' || t.value === '/' || t.value === ')' ||
              t.value === ']' || t.value === '}'
            )
            if (!prevContinues && !curContinues && !(t.type === 'ident' && (t.value === 'as' || t.value === 'satisfies'))) {
              break
            }
          }
        }
        if (t.type === 'tmpl_head') {
          braceD++
        } else if (isClosingTemplateToken(t)) {
          if (braceD === 0) break
          braceD--
          if (t.type === 'tmpl_mid') braceD++
        } else if (t.type === 'punct') {
          if (t.value === '(') parenD++
          else if (t.value === ')') {
            if (parenD === 0) break
            parenD--
          } else if (t.value === '{') braceD++
          else if (t.value === '}') {
            if (braceD === 0) break
            braceD--
          } else if (t.value === '[') bracketD++
          else if (t.value === ']') {
            if (bracketD === 0) break
            bracketD--
          }
        }
        j++
      }
      if (j > initStart) processRange(tokens, initStart, j, mask)
      after = j
    }

    if (after < endLimit && tokens[after].type === 'punct' && tokens[after].value === ',') {
      cur = after + 1
      continue
    }
    return after
  }
  return cur
}

function isCallGenericCallee(prev, prevPrev) {
  if (!prev) return false
  if (prev.type === 'ident') {
    if (prev.value === 'function' || prev.value === 'class' || prev.value === 'return' || prev.value === 'await') {
      return false
    }
    return true
  }
  if (prev.type === 'punct' && (prev.value === ')' || prev.value === ']')) return true
  if (prevPrev && prevPrev.type === 'ident' && prevPrev.value === 'new') return true
  return false
}

function isPrefixGenericArrowPosition(prev) {
  if (!prev) return true
  if (prev.type === 'ident') {
    return (
      prev.value === 'async' || prev.value === 'return' || prev.value === 'throw' ||
      prev.value === 'case' || prev.value === 'default' || prev.value === 'yield'
    )
  }
  if (prev.type === 'punct') {
    return (
      prev.value === '=' || prev.value === '(' || prev.value === ',' ||
      prev.value === ':' || prev.value === ';' || prev.value === '{' ||
      prev.value === '}' || prev.value === '[' || prev.value === '=>' ||
      prev.value === '?' || prev.value === '&&' || prev.value === '||' ||
      prev.value === '??'
    )
  }
  return false
}

function processRange(tokens, startIdx, endLimit, mask) {
  let ternaryDepth = 0
  let i = startIdx

  while (i < endLimit) {
    const tok = tokens[i]
    const prev = i > 0 ? tokens[i - 1] : null
    const prevPrev = i > 1 ? tokens[i - 2] : null
    const next = i + 1 < tokens.length ? tokens[i + 1] : null

    // 1. interface / type declarations
    if (tok.type === 'ident' && tok.value === 'interface') {
      const jumped = tryEraseInterfaceDecl(tokens, i, mask)
      if (jumped !== null) {
        i = jumped
        continue
      }
    }
    if (tok.type === 'ident' && tok.value === 'type') {
      const jumped = tryEraseTypeAliasDecl(tokens, i, mask)
      if (jumped !== null) {
        i = jumped
        continue
      }
    }

    // 2. var / let / const declarations
    if (
      tok.type === 'ident' &&
      DECL_START_KEYWORDS.has(tok.value) &&
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
    ) {
      const afterDecl = handleVarDecl(tokens, i, endLimit, mask)
      if (afterDecl > i + 1) {
        i = afterDecl
        continue
      }
    }

    // 3. function declaration / expression
    if (
      tok.type === 'ident' &&
      tok.value === 'function' &&
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
    ) {
      let cur = i + 1
      if (cur < endLimit && tokens[cur].type === 'punct' && tokens[cur].value === '*') cur++
      if (cur < endLimit && tokens[cur].type === 'ident') cur++
      if (cur < endLimit && tokens[cur].type === 'punct' && tokens[cur].value === '<') {
        const gen = matchGenericAngles(tokens, cur, { allowDefault: true })
        if (gen) {
          markRange(mask, tokens[cur].start, gen.endPos)
          cur = gen.nextIdx
        }
      }
      if (cur < endLimit && tokens[cur].type === 'punct' && tokens[cur].value === '(') {
        const closeIdx = findMatchingDelim(tokens, cur, '(', ')')
        if (closeIdx !== -1 && closeIdx < endLimit) {
          eraseParamList(tokens, cur, closeIdx, mask)
          let after = closeIdx + 1
          if (after < endLimit && tokens[after].type === 'punct' && tokens[after].value === ':') {
            const retRes = scanFunctionReturnType(tokens, after)
            if (retRes) {
              markRange(mask, tokens[after].start, retRes.endPos)
              after = retRes.nextIdx
            }
          }
          i = after
          continue
        }
      }
    }

    // 4. catch (err: unknown) { ... }
    if (
      tok.type === 'ident' &&
      tok.value === 'catch' &&
      next &&
      next.type === 'punct' &&
      next.value === '(' &&
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
    ) {
      const closeIdx = findMatchingDelim(tokens, i + 1, '(', ')')
      if (closeIdx !== -1 && closeIdx < endLimit) {
        eraseParamList(tokens, i + 1, closeIdx, mask)
        i = closeIdx + 1
        continue
      }
    }

    // 5. Generic arrow function: `<T>(x: T): T => ...`
    if (tok.type === 'punct' && tok.value === '<' && isPrefixGenericArrowPosition(prev)) {
      const gen = matchGenericAngles(tokens, i, {
        allowDefault: true,
        disallowedTop: CALL_GENERIC_DISALLOWED_TOP,
      })
      if (gen && gen.nextIdx < endLimit) {
        const afterGen = tokens[gen.nextIdx]
        if (afterGen.type === 'punct' && afterGen.value === '(') {
          const closeIdx = findMatchingDelim(tokens, gen.nextIdx, '(', ')')
          if (closeIdx !== -1 && closeIdx < endLimit) {
            const afterClose = tokens[closeIdx + 1]
            let isArrow = afterClose && afterClose.type === 'punct' && afterClose.value === '=>'
            let retRes = null
            if (!isArrow && afterClose && afterClose.type === 'punct' && afterClose.value === ':') {
              retRes = scanArrowReturnType(tokens, closeIdx + 1)
              if (retRes) isArrow = true
            }
            if (isArrow) {
              markRange(mask, tok.start, gen.endPos)
              eraseParamList(tokens, gen.nextIdx, closeIdx, mask)
              if (retRes) {
                markRange(mask, afterClose.start, retRes.endPos)
                i = retRes.nextIdx
              } else {
                i = closeIdx + 1
              }
              continue
            }
          }
        }
      }
    }

    // 6. Generic type arguments on calls / constructors: `Promise.all<string>([...])`, `new Map<string, number>()`
    if (
      tok.type === 'punct' &&
      tok.value === '<' &&
      isCallGenericCallee(prev, prevPrev) &&
      (prev.end === tok.start || (prevPrev && prevPrev.type === 'ident' && prevPrev.value === 'new'))
    ) {
      const gen = matchGenericAngles(tokens, i, {
        allowDefault: false,
        disallowedTop: CALL_GENERIC_DISALLOWED_TOP,
      })
      if (gen) {
        const afterGen = tokens[gen.nextIdx]
        const followedByCall = afterGen && (
          (afterGen.type === 'punct' && (afterGen.value === '(' || afterGen.value === '?.')) ||
          afterGen.type === 'tmpl_full' ||
          afterGen.type === 'tmpl_head'
        )
        if (followedByCall) {
          markRange(mask, tok.start, gen.endPos)
          i = gen.nextIdx
          continue
        }
      }
    }

    // 7. Parenthesized arrow function or method signature:
    //    `(x: { id: number }): string => ...` or `method(a: string): number { ... }`
    if (tok.type === 'punct' && tok.value === '(') {
      const closeIdx = findMatchingDelim(tokens, i, '(', ')')
      if (closeIdx !== -1 && closeIdx < endLimit) {
        const afterClose = tokens[closeIdx + 1]
        const isArrowDirect = afterClose && afterClose.type === 'punct' && afterClose.value === '=>'
        if (isArrowDirect) {
          eraseParamList(tokens, i, closeIdx, mask)
          i = closeIdx + 1
          continue
        }

        if (afterClose && afterClose.type === 'punct' && afterClose.value === ':') {
          const arrowRet = scanArrowReturnType(tokens, closeIdx + 1)
          if (arrowRet) {
            const hasTsParams = hasLikelyTsParamMarker(tokens, i, closeIdx)
            if (ternaryDepth === 0 || hasTsParams) {
              eraseParamList(tokens, i, closeIdx, mask)
              markRange(mask, afterClose.start, arrowRet.endPos)
              i = arrowRet.nextIdx
              continue
            }
          }

          // Method signature inside object literal / class: `foo(a: string): number { ... }`
          const isMethodHead =
            prev &&
            prev.type === 'ident' &&
            !STMT_PAREN_KEYWORDS.has(prev.value) &&
            prev.value !== 'catch'
          if (isMethodHead) {
            const fnRet = scanFunctionReturnType(tokens, closeIdx + 1)
            if (fnRet) {
              eraseParamList(tokens, i, closeIdx, mask)
              markRange(mask, afterClose.start, fnRet.endPos)
              i = fnRet.nextIdx
              continue
            }
          }
        } else if (
          afterClose &&
          afterClose.type === 'punct' &&
          afterClose.value === '{' &&
          prev &&
          prev.type === 'ident' &&
          !STMT_PAREN_KEYWORDS.has(prev.value) &&
          prev.value !== 'catch'
        ) {
          eraseParamList(tokens, i, closeIdx, mask)
          i = closeIdx + 1
          continue
        }
      }
    }

    // 8. `as Type`, `as const`, `satisfies Type`
    if (
      tok.type === 'ident' &&
      (tok.value === 'as' || tok.value === 'satisfies') &&
      !tok.nlBefore &&
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) &&
      canBeAsOrSatisfiesSubject(prev) &&
      canStartType(next)
    ) {
      const typeRes = scanTypeExpr(tokens, i + 1, {
        stopAtSemicolon: true,
        stopAtComma: true,
        stopAtCloseParen: true,
        stopAtAssign: true,
        stopAtTernary: true,
        allowAsiStop: true,
      })
      if (typeRes && typeRes.endIdx >= i + 1) {
        markRange(mask, tok.start, typeRes.endPos)
        i = typeRes.nextIdx
        continue
      }
    }

    // 9. Postfix non-null assertion `expr!.prop`, `expr![k]`, `expr!()`, `expr!`
    if (
      tok.type === 'punct' &&
      tok.value === '!' &&
      !tok.nlBefore &&
      canBeAsOrSatisfiesSubject(prev)
    ) {
      const isPostfix =
        !next ||
        next.nlBefore ||
        isClosingTemplateToken(next) ||
        (next.type === 'punct' && (
          next.value === '.' || next.value === '?.' || next.value === '[' ||
          next.value === '(' || next.value === ',' || next.value === ';' ||
          next.value === ')' || next.value === ']' || next.value === '}' ||
          next.value === ':' || next.value === '?' || next.value === '=' ||
          next.value === '==' || next.value === '===' || next.value === '!=' ||
          next.value === '!==' || next.value === '<' || next.value === '<=' ||
          next.value === '>' || next.value === '>=' || next.value === '+' ||
          next.value === '-' || next.value === '*' || next.value === '/' ||
          next.value === '%' || next.value === '&&' || next.value === '||' ||
          next.value === '??' || next.value === '++' || next.value === '--' ||
          next.value === '+=' || next.value === '-=' || next.value === '*=' ||
          next.value === '/='
        )) ||
        (next.type === 'ident' && (next.value === 'as' || next.value === 'satisfies' || next.value === 'in' || next.value === 'instanceof'))
      if (isPostfix) {
        markRange(mask, tok.start, tok.end)
        i++
        continue
      }
    }

    // Track ternary depth to disambiguate `(a) : (b) => b` from arrow return types.
    if (tok.type === 'punct' && tok.value === '?') {
      ternaryDepth++
    } else if (tok.type === 'punct' && tok.value === ':' && ternaryDepth > 0) {
      ternaryDepth--
    }

    i++
  }
}

function hasLikelyTsParamMarker(tokens, openIdx, closeIdx) {
  let depth = 0
  for (let i = openIdx + 1; i < closeIdx; i++) {
    const tok = tokens[i]
    if (tok.type === 'tmpl_head') {
      depth++
    } else if (isClosingTemplateToken(tok)) {
      if (depth === 0) return false
      depth--
      if (tok.type === 'tmpl_mid') depth++
    } else if (tok.type === 'punct') {
      if (tok.value === '(' || tok.value === '{' || tok.value === '[') depth++
      else if (tok.value === ')' || tok.value === '}' || tok.value === ']') depth--
      else if (depth === 0 && (tok.value === ':' || tok.value === '?')) return true
    }
  }
  return false
}

/**
 * Perform a fast, zero-dependency, 1:1 line-number-preserving TypeScript
 * type-erasure pass over `code`.
 *
 * Fail-safe:
 * - If `acorn.parse` already accepts `code`, returns `{ code, stripped: false }`.
 * - If the stripped output does not parse with `acorn.parse`, returns the
 *   original `{ code, stripped: false }`.
 */
export function stripTypeScriptSyntax(code) {
  if (typeof code !== 'string') {
    return { code, stripped: false }
  }
  if (canParse(code)) {
    return { code, stripped: false }
  }

  const tokens = tokenize(code)
  if (tokens.length === 0) {
    return { code, stripped: false }
  }

  const mask = createMask(code.length)
  processRange(tokens, 0, tokens.length, mask)

  const candidate = applyMask(code, mask)
  if (candidate === code || !canParse(candidate)) {
    return { code, stripped: false }
  }

  return { code: candidate, stripped: true }
}
