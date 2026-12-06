// Outbound text for IM platforms. Bots write Markdown; each platform adapter turns it
// into what the platform renders (Telegram HTML) or plain text, and cuts it at the
// platform's per-message limit without breaking inside a code fence when it can help it.

import { inlineCodeRanges } from '../markdown-code.js'

const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const unescapeHtml = text => text.replace(/&(amp|lt|gt|quot);/g, (_all, entity) =>
  entity === 'amp' ? '&' : entity === 'lt' ? '<' : entity === 'gt' ? '>' : '"')
const unescapeText = text => text.replace(/&(amp|lt|gt);/g, (_all, entity) =>
  entity === 'amp' ? '&' : entity === 'lt' ? '<' : '>')
const OPEN_LINK_TAG = /<a href="([^"]*)">/y
const OPEN_SIMPLE_TAG = /<(b|i|s|code)>/y
const CLOSE_TAG = /<\/(b|i|s|code|a)>/y
const SIMPLE_TAG = /<\/?(?:b|i|s|code|a)>/y
const TEXT_ENTITY = /&(?:amp|lt|gt);/y
// A destination may hold balanced parentheses (".../wiki/Foo_(bar)", CommonMark's own
// rule for links without the <...> form). Stopping at the first ")" cut such a URL one
// character short and left the real ")" in the message as stray text.
const INLINE_LINK = /\[([^\]]*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g
const LINK_MARKER = '\x01'
const LINK_ESCAPE = LINK_MARKER.repeat(2)
const LINK_RESTORE = new RegExp(`${LINK_MARKER}(?:${LINK_MARKER}|(\\d+)${LINK_MARKER})`, 'g')

// Inline Markdown inside one line or block: `code`, **bold**, _italic_, ~~strike~~,
// [label](url). Code spans are pulled out first so markers inside them stay literal.
function withCodeSpans(line, renderCode, renderInline) {
  if (!line.includes('`')) return renderInline(line)
  const spans = []
  let kept = ''
  let at = 0
  for (const [start, end] of inlineCodeRanges(line)) {
    let bodyStart = start + 1
    while (line[bodyStart] === '`') bodyStart += 1
    const width = bodyStart - start
    let code = line.slice(bodyStart, end - width)
    // Multi-backtick spans can use one space on each side to pad literal backticks.
    // Keep the existing treatment of spaces in single-backtick spans.
    if (width > 1 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) code = code.slice(1, -1)
    kept += line.slice(at, start) + `\x00${spans.length}\x00`
    spans.push(renderCode(code))
    at = end
  }
  return renderInline(kept + line.slice(at)).replace(/\u0000(\d+)\u0000/g, (_all, index) => spans[Number(index)])
}

// Keep link destinations out of the emphasis matches without changing their labels.
function withLinkDestinations(line, render) {
  const destinations = []
  const keep = value => {
    destinations.push(value.replaceAll(LINK_ESCAPE, LINK_MARKER))
    return `${LINK_MARKER}${destinations.length - 1}${LINK_MARKER}`
  }
  // Double literal markers first so the restore pass can tell them from URL indices.
  return render(line.replaceAll(LINK_MARKER, LINK_ESCAPE), keep)
    .replace(LINK_RESTORE, (_token, index) => index === undefined ? LINK_MARKER : destinations[Number(index)])
}

function inlineHtml(line) {
  return withCodeSpans(line, code => `<code>${escapeHtml(code)}</code>`, kept =>
    withLinkDestinations(kept, (marked, keep) => escapeHtml(marked)
      .replace(INLINE_LINK, (_all, label, escapedUrl) => `<a href="${keep(escapedUrl.replace(/"/g, '&quot;'))}">${label}</a>`)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/__([^_]+)__/g, '<b>$1</b>')
      .replace(/\*([^*]+)\*/g, '<i>$1</i>')
      .replace(/\b_([^_]+)_\b/g, '<i>$1</i>')
      .replace(/~~([^~]+)~~/g, '<s>$1</s>')))
}

function boldInlineHtml(line) {
  const html = inlineHtml(line).replace(/<\/?b>/g, '')
  const tags = []
  let rendered = ''
  let segment = ''
  let hasText = false
  let at = 0
  for (const match of html.matchAll(/<code>[\s\S]*?<\/code>|<a href="[^"]*">|<\/?[ais]>/g)) {
    const text = html.slice(at, match.index)
    const tag = match[0]
    segment += text
    hasText ||= text !== ''
    if (tag.startsWith('<code>') && tags.some(open => open.startsWith('<a '))) {
      segment += tag.slice('<code>'.length, -'</code>'.length)
      hasText = true
    } else if (tag.startsWith('<code>')) {
      if (hasText) rendered += '<b>' + segment + tags.slice().reverse().map(open => '</' + open[1] + '>').join('') + '</b>'
      rendered += tag
      segment = tags.join('')
      hasText = false
    } else {
      if (tag[1] === '/') tags.pop()
      else tags.push(tag)
      segment += tag
    }
    at = match.index + tag.length
  }
  const tail = html.slice(at)
  return hasText || tail !== '' ? rendered + '<b>' + segment + tail + '</b>' : rendered
}

function stripInlineFormatting(line) {
  return withLinkDestinations(line, (marked, keep) => marked
    .replace(INLINE_LINK, (_all, label, url) => (label === url ? keep(url) : `${label} (${keep(url)})`))
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\b_([^_]+)_\b/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1'))
}

const inlinePlain = line => withCodeSpans(line, code => code, stripInlineFormatting)

// One Markdown document as blocks: fenced code stays a block of its own so chunking
// can keep it whole; the rest splits on blank lines.
function blocks(markdown) {
  const out = []
  const lines = String(markdown).split('\n')
  let at = 0
  let buffer = []
  const flush = () => {
    if (buffer.length > 0) out.push({ kind: 'text', lines: buffer })
    buffer = []
  }
  while (at < lines.length) {
    const line = lines[at]
    const fence = /^(`{3,})([^`]*)$/.exec(line)
    if (fence !== null) {
      flush()
      const [, marker, info] = fence
      let close = at + 1
      while (close < lines.length) {
        const ending = /^(`{3,})\s*$/.exec(lines[close])
        if (ending !== null && ending[1].length >= marker.length) break
        close += 1
      }
      // The rest of the info string is metadata, for example "js title=demo.js".
      out.push({ kind: 'code', lang: info.trim().split(/\s+/, 1)[0], lines: lines.slice(at + 1, close), open: true })
      at = close + 1
      continue
    }
    if (line.trim() === '') flush()
    else buffer.push(line)
    at += 1
  }
  flush()
  return out
}

const codeHtmlOpen = lang => lang ? `<pre><code class="language-${escapeHtml(lang)}">` : '<pre><code>'
const renderCodeHtml = block => `${codeHtmlOpen(block.lang)}${escapeHtml(block.lines.join('\n'))}</code></pre>`

const renderPlain = block => (block.kind === 'code' ? block.lines.join('\n') : block.lines.map(inlinePlain).join('\n'))

const ATX_HEADING = /^ {0,3}#{1,6}[ \t]+(.+?)\s*$/
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/
const TABLE_DELIMITER = /^:?-+:?$/
const FENCE_LIKE = /^\s*(?:(?:[-+*]|\d+[.)])\s+|>\s*)*(?:`{3,}[^`]*$|~{3,})/

function tableCells(line) {
  if (/^ {0,3}[\t>]|^ {4}/.test(line) || ATX_HEADING.test(line)) return undefined
  const cells = ['']
  for (const part of line.trim().match(/\\.|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|[^\\`|]+|`+|\\|\|/g) ?? []) {
    if (part === '|') cells.push('')
    else cells[cells.length - 1] += part.replace(/\\./g, escape => escape === '\\|' ? '|' : escape)
  }
  if (cells.length === 1) return undefined
  const leadingPipe = cells[0] === ''
  const trailingPipe = cells.at(-1) === ''
  if (leadingPipe) cells.shift()
  if (trailingPipe) cells.pop()
  return { cells: cells.map(cell => cell.trim()), leadingPipe, trailingPipe }
}

function tableRow(line, header) {
  if (LIST_ITEM.test(line)) return undefined
  const row = tableCells(line)
  if (row === undefined || header === undefined) return row
  return row.cells.length === header.cells.length
    && (!header.leadingPipe || row.leadingPipe)
    && (!header.trailingPipe || row.trailingPipe) ? row : undefined
}

const renderLine = line => ({ html: inlineHtml(line), text: inlinePlain(line) })

function telegramLines(lines, formatBefore, limit) {
  const rendered = []
  const tableLine = at => at < formatBefore ? lines[at] : ''
  const fits = ({ html, text }) => points(html) <= limit && points(text) <= limit
  const renderTableRow = (headers, row) => headers.map((header, index) => {
    const label = row === undefined ? header : header + ':'
    const value = row?.[index] ?? ''
    return {
      html: '• ' + boldInlineHtml(label) + (value ? ' ' + inlineHtml(value) : ''),
      text: '• ' + inlinePlain(label) + (value ? ' ' + inlinePlain(value) : ''),
    }
  })
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]
    if (at >= formatBefore) {
      rendered.push(renderLine(line))
      continue
    }
    const next = tableLine(at + 1)
    if (next.includes('-')) {
      const delimiters = tableCells(next)?.cells
      if (delimiters?.length > 0 && delimiters.every(cell => TABLE_DELIMITER.test(cell))) {
        const header = tableRow(line)
        if (header?.cells.length === delimiters.length) {
          const start = at
          const rows = []
          at += 1
          let row = tableRow(tableLine(at + 1), header)
          if (row === undefined) rows.push(renderTableRow(header.cells))
          while (row !== undefined) {
            at += 1
            rows.push(renderTableRow(header.cells, row.cells))
            row = tableRow(tableLine(at + 1), header)
          }
          const original = lines.slice(start, at + 1).map(renderLine)
          const converted = {
            html: rows.map(cells => cells.map(cell => cell.html).join('\n')).join('\n\n'),
            text: rows.map(cells => cells.map(cell => cell.text).join('\n')).join('\n\n'),
          }
          if (fits(converted) && original.every(fits)) rendered.push(converted)
          else for (const raw of original) rendered.push(raw)
          continue
        }
      }
    }
    const original = renderLine(line)
    const heading = ATX_HEADING.exec(line)
    if (heading !== null && !/^#+$/.test(heading[1]) && fits(original)) {
      const content = heading[1].replace(/[ \t]+#+$/, '')
      const converted = { html: boldInlineHtml(content), text: inlinePlain(content) }
      if (fits(converted)) {
        rendered.push(converted)
        continue
      }
    }
    rendered.push(original)
  }
  return rendered
}

export function toPlain(markdown) {
  return blocks(markdown).map(renderPlain).join('\n')
}

const points = text => Array.from(text).length

function htmlToPlain(html) {
  let out = ''
  const linkStack = []
  let at = 0
  while (at < html.length) {
    if (html[at] === '<') {
      OPEN_LINK_TAG.lastIndex = at
      const openLink = OPEN_LINK_TAG.exec(html)
      if (openLink !== null) {
        linkStack.push({ url: unescapeHtml(openLink[1]), start: out.length })
        at += openLink[0].length
        continue
      }
      SIMPLE_TAG.lastIndex = at
      const tag = SIMPLE_TAG.exec(html)
      if (tag !== null) {
        if (tag[0] === '</a>' && linkStack.length > 0) {
          const { url, start } = linkStack.pop()
          const label = out.slice(start)
          if (label !== url) out += ` (${url})`
        }
        at += tag[0].length
        continue
      }
    }
    const nextTag = html.indexOf('<', at + 1)
    const end = nextTag === -1 ? html.length : nextTag
    out += unescapeText(html.slice(at, end))
    at = end
  }
  return out
}

function tokenizeEscapedText(escaped) {
  const out = []
  let at = 0
  while (at < escaped.length) {
    if (escaped[at] === '&') {
      TEXT_ENTITY.lastIndex = at
      const entity = TEXT_ENTITY.exec(escaped)
      if (entity !== null) {
        out.push({ kind: 'char', html: entity[0], text: unescapeText(entity[0]), cost: entity[0].length })
        at += entity[0].length
        continue
      }
    }
    const step = escaped.codePointAt(at) > 0xffff ? 2 : 1
    const ch = escaped.slice(at, at + step)
    out.push({ kind: 'char', html: ch, text: ch, cost: 1 })
    at += step
  }
  return out
}

function tokenizeTelegramHtml(html) {
  const raw = []
  let at = 0
  while (at < html.length) {
    if (html[at] === '<') {
      OPEN_LINK_TAG.lastIndex = at
      const link = OPEN_LINK_TAG.exec(html)
      if (link !== null) {
        raw.push({ kind: 'open', name: 'a', raw: link[0], cost: points(link[0]), closeCost: 4 })
        at += link[0].length
        continue
      }
      OPEN_SIMPLE_TAG.lastIndex = at
      const open = OPEN_SIMPLE_TAG.exec(html)
      if (open !== null) {
        raw.push({ kind: 'open', name: open[1], raw: open[0], cost: open[0].length, closeCost: open[1].length + 3 })
        at += open[0].length
        continue
      }
      CLOSE_TAG.lastIndex = at
      const close = CLOSE_TAG.exec(html)
      if (close !== null) {
        raw.push({ kind: 'close', name: close[1], raw: close[0] })
        at += close[0].length
        continue
      }
    }
    if (html[at] === '&') {
      TEXT_ENTITY.lastIndex = at
      const entity = TEXT_ENTITY.exec(html)
      if (entity !== null) {
        raw.push({ kind: 'char', html: entity[0], text: unescapeText(entity[0]), cost: entity[0].length })
        at += entity[0].length
        continue
      }
    }
    const step = html.codePointAt(at) > 0xffff ? 2 : 1
    const ch = html.slice(at, at + step)
    raw.push({ kind: 'char', html: ch, text: ch, cost: 1 })
    at += step
  }
  // Normalize into strictly balanced LIFO tags so overlapped inline markers
  // (e.g. `<b>a <i>b</b> c</i>`) never leave unclosed tags when split.
  const tokens = []
  const stack = []
  for (const tok of raw) {
    if (tok.kind === 'char') {
      tokens.push(tok)
    } else if (tok.kind === 'open') {
      const node = { ...tok }
      stack.push(node)
      tokens.push(node)
    } else {
      let idx = stack.length - 1
      while (idx >= 0 && stack[idx].name !== tok.name) idx -= 1
      if (idx === -1) continue
      const reopen = []
      while (stack.length - 1 > idx) {
        const inner = stack.pop()
        tokens.push({ kind: 'close', name: inner.name, raw: `</${inner.name}>` })
        reopen.push(inner)
      }
      const matched = stack.pop()
      tokens.push({ kind: 'close', name: matched.name, raw: `</${matched.name}>` })
      for (let k = reopen.length - 1; k >= 0; k -= 1) {
        const clone = { ...reopen[k] }
        stack.push(clone)
        tokens.push(clone)
      }
    }
  }
  while (stack.length > 0) {
    const inner = stack.pop()
    tokens.push({ kind: 'close', name: inner.name, raw: `</${inner.name}>` })
  }
  return tokens
}

const stackOpenCost = stack => stack.reduce((sum, tag) => sum + tag.cost, 0)
const stackCloseCost = stack => stack.reduce((sum, tag) => sum + tag.closeCost, 0)

function prepareLinkTokens(tokens, maxPoints) {
  const out = []
  const outerStack = []
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]
    if (tok.kind === 'open' && tok.name === 'a') {
      let depth = 1
      let closeIdx = i + 1
      while (closeIdx < tokens.length && depth > 0) {
        if (tokens[closeIdx].kind === 'open') depth += 1
        else if (tokens[closeIdx].kind === 'close') depth -= 1
        if (depth > 0) closeIdx += 1
      }
      let linkHtmlCost = tok.cost
      let maxInnerCharNeeded = 0
      let hasChars = false
      let rawLinkHtml = tok.raw
      const innerStack = []
      for (let k = i + 1; k < closeIdx; k += 1) {
        const inner = tokens[k]
        if (inner.kind === 'open') {
          innerStack.push(inner)
          linkHtmlCost += inner.cost
          rawLinkHtml += inner.raw
        } else if (inner.kind === 'close') {
          innerStack.pop()
          linkHtmlCost += inner.raw.length
          rawLinkHtml += inner.raw
        } else {
          hasChars = true
          linkHtmlCost += inner.cost
          rawLinkHtml += inner.html
          const needed = stackOpenCost(innerStack) + stackCloseCost(innerStack) + inner.cost
          if (needed > maxInnerCharNeeded) maxInnerCharNeeded = needed
        }
      }
      if (closeIdx < tokens.length) {
        linkHtmlCost += tokens[closeIdx].raw.length
        rawLinkHtml += tokens[closeIdx].raw
      }
      const outerCost = stackOpenCost(outerStack) + stackCloseCost(outerStack)
      if (!hasChars) {
        const plain = htmlToPlain(rawLinkHtml)
        if (outerCost + linkHtmlCost <= maxPoints) {
          out.push({ kind: 'char', html: rawLinkHtml, text: plain, cost: linkHtmlCost })
        } else {
          out.push(...tokenizeEscapedText(escapeHtml(plain)))
        }
        i = closeIdx + 1
        continue
      }
      if (outerCost + tok.cost + maxInnerCharNeeded + tok.closeCost <= maxPoints) {
        tok.linkHtmlCost = linkHtmlCost
        out.push(tok)
        for (let k = i + 1; k <= closeIdx && k < tokens.length; k += 1) out.push(tokens[k])
      } else {
        // An oversized href cannot fit inside a single Telegram HTML chunk; degrade
        // this link to escaped plain text so no URL characters are lost or mangled.
        out.push(...tokenizeEscapedText(escapeHtml(htmlToPlain(rawLinkHtml))))
      }
      i = closeIdx + 1
      continue
    }
    if (tok.kind === 'open') outerStack.push(tok)
    else if (tok.kind === 'close') outerStack.pop()
    out.push(tok)
    i += 1
  }
  return out
}

// Split one oversized Telegram HTML line into balanced HTML chunks within `limit`
// code points, deriving each chunk's plain-text fallback directly from that chunk's
// finalized HTML so the two never drift out of sync or leave an empty fallback.
function splitHtmlLine(lineHtml, limit) {
  const maxPoints = Math.max(1, Math.trunc(limit))
  const tokens = prepareLinkTokens(tokenizeTelegramHtml(lineHtml), maxPoints)
  const chunks = []
  let desiredStack = []
  let emittedStack = []
  let out = ''
  let used = 0
  let hasContent = false
  let hasNonSpace = false
  let lastDepth0Break = null
  let lastAnyBreak = null

  const flush = () => {
    if (!hasContent) return
    let html = out
    for (let k = emittedStack.length - 1; k >= 0; k -= 1) html += `</${emittedStack[k].name}>`
    chunks.push({ html, text: htmlToPlain(html) })
    out = ''
    used = 0
    emittedStack = []
    hasContent = false
    hasNonSpace = false
    lastDepth0Break = null
    lastAnyBreak = null
  }

  const transition = (from, to) => {
    let common = 0
    while (common < from.length && common < to.length && from[common] === to[common]) common += 1
    let closeStr = ''
    let closeCost = 0
    for (let k = from.length - 1; k >= common; k -= 1) {
      closeStr += `</${from[k].name}>`
      closeCost += from[k].closeCost
    }
    let openStr = ''
    let openCost = 0
    for (let k = common; k < to.length; k += 1) {
      openStr += to[k].raw
      openCost += to[k].cost
    }
    return { closeStr, closeCost, openStr, openCost }
  }

  const tryBreakAndFlush = () => {
    const bp = lastDepth0Break ?? lastAnyBreak
    if (bp !== null) {
      out = out.slice(0, bp.outLen)
      emittedStack = bp.emittedStack
      desiredStack = bp.desiredStack
      flush()
      return bp.nextIndex
    }
    flush()
    return null
  }

  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]
    if (tok.kind === 'open') {
      if (tok.name === 'a' && hasContent) {
        const { closeCost, openCost } = transition(emittedStack, desiredStack)
        const fitsHere = used + closeCost + openCost + tok.linkHtmlCost + stackCloseCost(desiredStack) <= maxPoints
        if (!fitsHere) {
          const fitsFresh = stackOpenCost(desiredStack) + tok.linkHtmlCost + stackCloseCost(desiredStack) <= maxPoints
          if (fitsFresh || used > maxPoints / 2) {
            flush()
            continue
          }
        }
      }
      desiredStack.push(tok)
      i += 1
      continue
    }
    if (tok.kind === 'close') {
      desiredStack.pop()
      i += 1
      continue
    }

    const { closeStr, closeCost, openStr, openCost } = transition(emittedStack, desiredStack)
    const endCloseCost = stackCloseCost(desiredStack)
    if (used + closeCost + openCost + tok.cost + endCloseCost <= maxPoints) {
      out += closeStr + openStr + tok.html
      used += closeCost + openCost + tok.cost
      emittedStack = desiredStack.slice()
      hasContent = true
      if (tok.text.trim() !== '') hasNonSpace = true
      if (tok.text === ' ' && hasNonSpace && used + endCloseCost > maxPoints / 2) {
        const bp = {
          outLen: out.length,
          emittedStack: emittedStack.slice(),
          desiredStack: desiredStack.slice(),
          nextIndex: i + 1,
        }
        lastAnyBreak = bp
        if (desiredStack.length === 0) lastDepth0Break = bp
      }
      i += 1
      continue
    }

    if (hasContent) {
      const rollbackTo = tryBreakAndFlush()
      if (rollbackTo !== null) i = rollbackTo
      continue
    }

    // Even an empty chunk cannot fit `desiredStack` + `tok` + closing tags (only
    // possible with a tiny limit or deep nesting). Keep whichever tags fit, or emit
    // the token bare so the loop always makes forward progress.
    const fitted = []
    let wrapperCost = 0
    for (const tag of desiredStack) {
      if (wrapperCost + tag.cost + tag.closeCost + tok.cost <= maxPoints) {
        fitted.push(tag)
        wrapperCost += tag.cost + tag.closeCost
      }
    }
    let openFitted = ''
    let openFittedCost = 0
    for (const tag of fitted) {
      openFitted += tag.raw
      openFittedCost += tag.cost
    }
    out = openFitted + tok.html
    used = openFittedCost + tok.cost
    emittedStack = fitted
    hasContent = true
    if (tok.text.trim() !== '') hasNonSpace = true
    i += 1
  }

  flush()
  return chunks
}

// Split oversized blocks at line boundaries and code fences into several fenced blocks.
function forceCut(block, limit, lines) {
  if (block.kind !== 'code') {
    const chunks = []
    let html = ''
    let text = ''
    const flush = () => {
      if (html === '') return
      chunks.push({ html, text })
      html = ''
      text = ''
    }
    for (const { html: lineHtml, text: lineText } of lines) {
      const candidateHtml = html === '' ? lineHtml : `${html}\n${lineHtml}`
      const candidateText = text === '' ? lineText : `${text}\n${lineText}`
      if (points(candidateHtml) <= limit && points(candidateText) <= limit) {
        html = candidateHtml
        text = candidateText
        continue
      }
      flush()
      if (points(lineHtml) <= limit && points(lineText) <= limit) {
        html = lineHtml
        text = lineText
        continue
      }
      const pieces = splitHtmlLine(lineHtml, limit)
      for (let idx = 0; idx < pieces.length - 1; idx += 1) chunks.push(pieces[idx])
      if (pieces.length > 0) {
        html = pieces.at(-1).html
        text = pieces.at(-1).text
      }
    }
    flush()
    return chunks
  }
  const chunks = []
  const open = codeHtmlOpen(block.lang)
  const close = '</code></pre>'
  let body = block.lines.join('\n')
  const room = Math.max(1, limit - points(open) - points(close))
  while (body !== '') {
    const chars = Array.from(body)
    // Cut on what the platform receives, not on the raw code: "<" and "&" become
    // "&lt;" and "&amp;", so a fence of markup renders three to five times longer
    // than the text this cut used to be computed from, and the chunk went out over
    // the limit the caller asked for.
    let at = 0
    let used = 0
    while (at < chars.length) {
      const width = escapeHtml(chars[at]).length
      if (used + width > room) break
      used += width
      at += 1
    }
    // A limit too small to hold even one character still has to make progress.
    if (at === 0) at = 1
    // Prefer a line boundary in the second half, so a cut does not split a line
    // that would have fit on its own.
    let cut = at
    for (let index = at - 1; index >= 0; index -= 1) {
      if (chars[index] === '\n') {
        if (index > at / 2) cut = index
        break
      }
    }
    const part = chars.slice(0, cut).join('')
    chunks.push({ html: `${open}${escapeHtml(part)}${close}`, text: part })
    body = chars.slice(cut).join('').replace(/^\n/, '')
  }
  return chunks
}

// Blank lines at the very start and end of a message: clients show them as an empty
// first line above the text or as extra space under it, and nothing in the Markdown
// needs them. Only whitespace-only edge lines go; blank lines inside the text and the
// indentation of a content line stay exactly as written. Scan lines linearly so a long
// run of blank lines before content never backtracks.
const BLANK_EDGE_LINE = /^[ \t\u3000\r]*$/
function withoutBlankEdges(text) {
  const lines = text.split('\n')
  let start = 0
  let end = lines.length
  while (start < end && BLANK_EDGE_LINE.test(lines[start])) start += 1
  while (end > start && BLANK_EDGE_LINE.test(lines[end - 1])) end -= 1
  if (start === end) return ''
  if (start === 0 && end === lines.length) return text
  const body = lines.slice(start, end).join('\n')
  return end < lines.length && body.endsWith('\r') ? body.slice(0, -1) : body
}

// Chunks of one Markdown message, each under `limit` rendered characters. Block
// boundaries are kept where possible; a fence is only split when it alone is too big.
// Plain markdown chunks at a byte-pair limit: paragraphs and lines first, a
// hard cut at the limit for one over-long run. For platforms that take
// markdown as-is (Discord, QQ, WeCom, DingTalk, Slack has its own converter).
export function chunkMarkdown(markdown, limit, { unit = 'code-point' } = {}) {
  const chunks = []
  // Trim before cutting, so the first chunk cannot open and the last cannot close on
  // a blank line. A message that is only whitespace has nothing to send: it returns
  // no chunk, the same as an empty string.
  let rest = withoutBlankEdges(String(markdown ?? ''))
  if (rest.trim() === '') return chunks
  // What is left has to fit the budget the caller asked for: code points, or UTF-16
  // units as well when the platform counts those.
  const fits = (text) => points(text) <= limit && (unit !== 'utf16' || text.length <= limit)
  while (rest !== '') {
    // A message that ended on blanks and a stray space holds nothing left to send; the
    // transport would post an empty message for it.
    if (rest.trim() === '') break
    if (fits(rest)) { chunks.push(rest); break }
    // `limit` counts code points while `slice` and `lastIndexOf` count UTF-16 units, so
    // the cut index has to be converted: taken straight from the limit it lands one unit
    // early for every astral character before it, which splits an emoji in half. A
    // platform that counts units instead (Discord) gets a cut measured in them.
    let at = unit === 'utf16' ? unitsWithin(rest, limit) : codeUnitIndex(rest, limit)
    // The halfway mark of the same budget, in the same units: a separator early in the
    // budget is not worth preferring over a cut that uses it. A platform that counts units
    // already has its budget in them, so half of it is that number; converting half the
    // budget through `codeUnitIndex` instead measured half the *code points*, and astral
    // characters pushed the mark forward past a newline that sat exactly halfway in the
    // count the platform uses, so the cut went through a link the newline would have spared.
    const half = unit === 'utf16' ? Math.floor(limit / 2) : codeUnitIndex(rest, Math.floor(limit / 2))
    const newline = rest.lastIndexOf('\n', at)
    if (newline > half) at = newline
    else {
      const space = rest.lastIndexOf(' ', at)
      if (space > half) at = space
    }
    let head = rest.slice(0, at)
    // A cut inside a CRLF leaves the `\r` on this side of the boundary; a cut just after
    // a run of blank lines leaves them here too. Neither is content, and a transport that
    // posts each chunk would otherwise send a message made only of line breaks.
    if (rest[at] === '\n' && head.endsWith('\r')) head = head.slice(0, -1)
    // A run of blank lines is walked back line by line: `(?:...)+$` on a chunk of a few
    // thousand line breaks backtracks over every split of the run, and the work grew with
    // the square of its length. A head with nothing but blanks carries no message at all.
    head = trimBlankLines(head, 'end')
    if (head.trim() !== '') chunks.push(head)
    // Only the separator the cut landed on goes, plus any blank lines it left behind.
    // Dropping every leading space also took the four spaces of an indented code block —
    // and the indent of a nested list item — that happened to start the next chunk, so
    // those lines arrived as prose and as a top-level item.
    const next = rest.slice(at)
    // A cut can land just before a run of blank lines, and Windows-originated messages
    // use CRLF. Skip those whole lines (including their line break) without touching the
    // indentation of the first line that carries content.
    rest = trimBlankLines(next, 'start')
    // A cut can also land inside a run of spaces that separates two words of one line.
    // Only that separator goes: taking a single space left four or more of them at the
    // start of the next chunk, and CommonMark reads those as an indented code block.
    if (rest === next && next.startsWith(' ')) rest = next.replace(/^[ \t]+/, '')
  }
  return chunks
}

// Whole blank lines at one edge of `text`, dropped in a single pass. A blank line is one
// that holds only spaces, tabs, full-width spaces or a stray CR, so `\u3000`-only lines
// behave the same as `  `-only ones. Lines that carry content keep their own indentation.
function trimBlankLines(text, edge) {
  if (edge === 'start') {
    let at = 0
    while (at < text.length) {
      const newline = text.indexOf('\n', at)
      if (newline === -1 || !BLANK_EDGE_LINE.test(text.slice(at, newline))) break
      at = newline + 1
    }
    return at === 0 ? text : text.slice(at)
  }
  let end = text.length
  while (end > 0) {
    const newline = text.lastIndexOf('\n', end - 1)
    if (!BLANK_EDGE_LINE.test(text.slice(newline + 1, end))) break
    if (newline === -1) return ''
    end = text[newline - 1] === '\r' ? newline - 1 : newline
  }
  return end === text.length ? text : text.slice(0, end)
}

// The UTF-16 index of the `count`th code point of `text` (its length when it holds fewer).
function codeUnitIndex(text, count) {
  let at = 0
  for (let seen = 0; seen < count && at < text.length; seen += 1) {
    at += text.codePointAt(at) > 0xffff ? 2 : 1
  }
  return at
}

// The longest prefix of `text` that fits in `limit` UTF-16 units and ends on a whole
// code point, for a platform that counts units rather than characters.
function unitsWithin(text, limit) {
  let at = 0
  let used = 0
  while (at < text.length) {
    const width = text.codePointAt(at) > 0xffff ? 2 : 1
    if (used + width > limit) break
    used += width
    at += width
  }
  return at
}

export function chunkTelegram(markdown, limit = 4096) {
  const chunks = []
  let formatProse = true
  let html = ''
  let text = ''
  const flush = () => {
    if (html === '' && text === '') return
    chunks.push({ html, text })
    html = ''
    text = ''
  }
  for (const block of blocks(markdown)) {
    let lines = []
    if (block.kind === 'text') {
      const fence = formatProse ? block.lines.findIndex(line => FENCE_LIKE.test(line)) : 0
      formatProse = fence === -1
      lines = telegramLines(block.lines, formatProse ? block.lines.length : fence, limit)
    }
    const blockHtml = block.kind === 'code' ? renderCodeHtml(block) : lines.map(line => line.html).join('\n')
    const blockText = block.kind === 'code' ? renderPlain(block) : lines.map(line => line.text).join('\n')
    const candidateHtml = html === '' ? blockHtml : `${html}\n${blockHtml}`
    const candidateText = text === '' ? blockText : `${text}\n${blockText}`
    if (points(candidateHtml) <= limit && points(candidateText) <= limit) {
      html = candidateHtml
      text = candidateText
      continue
    }
    flush()
    if (points(blockHtml) <= limit && points(blockText) <= limit) {
      html = blockHtml
      text = blockText
      continue
    }
    chunks.push(...forceCut(block, limit, lines))
  }
  flush()
  return chunks
}
