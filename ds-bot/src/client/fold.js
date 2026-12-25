import { createElement as h, useMemo, useState } from 'react'
import { t } from './i18n.js'
import { sliceMentionRefs } from '../shared/mentions.js'
import { visibleCharCount } from '../shared/text-count.js'
import { DEEP_VIEW_FENCE_LANGUAGES, DEEP_VIEW_HTML_FENCE_LANGUAGES } from '../deep-view/fence-languages.js'

// A message past FOLD_AT shows folded: its first lines, then "Show all". A Bot's reply in
// its own chat is what the user reads, so it folds only past FOLD_HUGE, where rendering
// all of it would slow the chat down.
export const FOLD_AT = { chars: 1500, lines: 25 }
export const FOLD_HUGE = { chars: 20_000, lines: Infinity }
const ALWAYS = { chars: -1, lines: 0 }
const PREVIEW_LINES = 10
const PREVIEW_CHARS = 600
const FENCE = /^ {0,3}(`{3,}|~{3,})/
// CommonMark 4.5: a backtick fence's info string may not contain a backtick, so a line
// such as ```inline``` or ```deepui-html`extra is inline code, never an opener. A tilde
// fence splits its language at whitespace, so `~` stays part of the word.
const BACKTICK_FENCE_OPEN = /^ {0,3}(`{3,})[\t ]*([^\s`]*)(?:\s[^`]*)?$/
const TILDE_FENCE_OPEN = /^ {0,3}(~{3,})[\t ]*(\S*)/
// The fences both chat renderers actually register as cards (`dsh-ui` here, the Deep View
// lists shared with app/ui and the client), so a look-alike language never inherits the
// exemption: an unregistered variant above the threshold folds like any other code.
const CARD_FENCE_LANGUAGES = new Set(['dsh-ui', ...DEEP_VIEW_FENCE_LANGUAGES, ...DEEP_VIEW_HTML_FENCE_LANGUAGES])
// A fast path over the same set, so no registered language can be skipped before parsing.
const CARD_FENCE_HINT = new RegExp([...CARD_FENCE_LANGUAGES].join('|'), 'i')
// A closing fence is bare: a marker line carrying an info string (` ```js `) inside
// an open block is content, never a close.
const CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/
const closes = (line, open) => {
  const marker = CLOSE.exec(line)?.[1]
  return marker !== undefined && marker[0] === open[0] && marker.length >= open.length
}

const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/
const HTML_COMMENT_OPEN = /^ {0,3}<!--/
const HTML_RAW_OPEN = /^ {0,3}<(pre|script|style|textarea)(?:[\s>]|$)/i

// Column-aware cursor over a line (CommonMark 2.2: tabs expand to multiples of 4).
// `pad` holds leftover virtual spaces when a container boundary splits a tab.
function consumeColumns(line, state, maxCols) {
  let consumed = 0
  while (consumed < maxCols) {
    if (state.pad > 0) {
      state.pad -= 1
      state.col += 1
      consumed += 1
      continue
    }
    const ch = line[state.pos]
    if (ch === ' ') {
      state.pos += 1
      state.col += 1
      consumed += 1
    } else if (ch === '\t') {
      const width = 4 - (state.col % 4)
      state.pos += 1
      state.col += 1
      state.pad = width - 1
      consumed += 1
    } else {
      break
    }
  }
  return consumed
}

// Materializes virtual `pad` plus any leading spaces/tabs after a container prefix
// into literal spaces using CommonMark 2.2 4-column tab stops, so `^ {0,3}` fence
// and HTML-block checks treat `> \t` and `>  \t` accurately while keeping `\t` (>=4)
// and `>   \t` (6 cols) as indented code blocks.
function restOf(line, state) {
  let pos = state.pos
  let col = state.col + state.pad
  let lead = state.pad
  let expanded = false
  while (pos < line.length) {
    const ch = line[pos]
    if (ch === ' ') {
      lead += 1
      col += 1
      pos += 1
    } else if (ch === '\t') {
      const width = 4 - (col % 4)
      lead += width
      col += width
      pos += 1
      expanded = true
    } else {
      break
    }
  }
  if (!expanded) return state.pad > 0 ? ' '.repeat(state.pad) + line.slice(state.pos) : line.slice(state.pos)
  return ' '.repeat(lead) + line.slice(pos)
}

function isBlankFrom(line, pos) {
  for (let i = pos; i < line.length; i += 1) {
    const ch = line[i]
    if (ch !== ' ' && ch !== '\t') return false
  }
  return true
}

// Single reverse pass per line so thematic-break checks inside nested containers
// run in O(1) instead of rescanning shrinking suffixes (CommonMark 4.1).
function thematicBreakRange(line) {
  let end = line.length - 1
  while (end >= 0 && (line[end] === ' ' || line[end] === '\t')) end -= 1
  if (end < 2) return null
  const marker = line[end]
  if (marker !== '-' && marker !== '*' && marker !== '_') return null
  let count = 0
  let thirdFromEnd = -1
  let i = end
  while (i >= 0) {
    const ch = line[i]
    if (ch === marker) {
      count += 1
      if (count === 3) thirdFromEnd = i
    } else if (ch !== ' ' && ch !== '\t') {
      break
    }
    i -= 1
  }
  return count >= 3 ? { marker, minPos: i + 1, maxPos: thirdFromEnd } : null
}

// Peels matching CommonMark container prefixes (`>` blockquotes and list item indents).
// A blank line stays inside active list items without closing them.
function peelContainers(line, containers) {
  const state = { pos: 0, col: 0, pad: 0 }
  let kept = 0
  let blankInList = false
  for (let i = 0; i < containers.length; i += 1) {
    const frame = containers[i]
    if (frame.kind === 'blockquote') {
      const saved = { ...state }
      consumeColumns(line, state, 3)
      if (state.pad > 0 || line[state.pos] !== '>') {
        Object.assign(state, saved)
        break
      }
      state.pos += 1
      state.col += 1
      state.pad = 0
      // CommonMark 5.1: at most one optional space (or column of a tab) follows `>`.
      consumeColumns(line, state, 1)
      kept += 1
      blankInList = false
    } else {
      if (isBlankFrom(line, state.pos)) {
        kept += 1
        blankInList = true
        continue
      }
      const saved = { ...state }
      if (consumeColumns(line, state, frame.indent) < frame.indent) {
        Object.assign(state, saved)
        break
      }
      kept += 1
      blankInList = false
    }
  }
  return { state, kept, blankInList }
}

// Opens nested blockquote and list-item containers starting at `state` (called only
// outside an open code fence or HTML block).
function openContainers(line, state, containers) {
  const breakRange = thematicBreakRange(line)
  while (true) {
    const probe = { ...state }
    const lead = consumeColumns(line, probe, 3)
    if (probe.pad > 0) break
    const ch = line[probe.pos]
    if (ch === '>') {
      probe.pos += 1
      probe.col += 1
      probe.pad = 0
      consumeColumns(line, probe, 1)
      containers.push({ kind: 'blockquote' })
      Object.assign(state, probe)
      continue
    }
    if (breakRange !== null && ch === breakRange.marker && probe.pos >= breakRange.minPos && probe.pos <= breakRange.maxPos) break
    const marker = LIST_MARKER.exec(line.slice(probe.pos, probe.pos + 12))
    if (!marker) break
    const markerToken = marker[0].trimEnd()
    probe.pos += markerToken.length
    probe.col += markerToken.length
    const wsProbe = { ...probe }
    let wsCols = 0
    while (wsProbe.pad > 0 || wsProbe.pos < line.length) {
      if (consumeColumns(line, wsProbe, 1) === 0) break
      wsCols += 1
    }
    const isBlankAfterMarker = wsProbe.pad === 0 && wsProbe.pos === line.length
    // CommonMark 5.2: blank line or >=5 columns of padding starts with 1-column padding.
    const padding = isBlankAfterMarker || wsCols === 0 || wsCols >= 5 ? 1 : wsCols
    consumeColumns(line, probe, padding)
    containers.push({ kind: 'list', indent: lead + markerToken.length + padding })
    Object.assign(state, probe)
  }
}

// A complete (closed) card fence (`dsh-ui` or a registered Deep View / `deepui-html`
// fence, including one inside a CommonMark blockquote or list item) is interactive UI
// rather than prose or raw code; folding it at FOLD_AT (25 lines / 1500 chars) would
// strip its language tag and turn the rendered card into truncated source in group chats.
// Unclosed, streaming, over-limit, container-truncated, HTML-block, or nested blocks
// still fold normally.
function hasCompleteUiFence(text) {
  if (typeof text !== 'string' || !CARD_FENCE_HINT.test(text)) return false
  // CRLF messages fold the same as LF ones.
  const lines = text.split(/\r?\n/)
  const containers = []
  let open = null
  let isUi = false
  let openDepth = 0
  let htmlBlock = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const active = open !== null ? containers.slice(0, openDepth) : containers
    const { state, kept, blankInList } = peelContainers(line, active)
    if (htmlBlock !== null && kept < htmlBlock.depth) htmlBlock = null
    if (open !== null) {
      if (kept === openDepth) {
        if (!blankInList && closes(restOf(line, state), open)) {
          // A card fence nested in an outer code fence is content, not a card.
          if (isUi) return true
          open = null
          isUi = false
          openDepth = 0
        }
        continue
      }
      // Enclosing container ended before a closing fence; drop the unclosed fence
      // and re-scan the current line at the surviving container depth.
      open = null
      isUi = false
      openDepth = 0
    }
    containers.length = kept
    if (blankInList) continue
    if (htmlBlock !== null) {
      const rest = restOf(line, state)
      const closed = htmlBlock.kind === 'comment'
        ? rest.includes('-->')
        : htmlBlock.end.test(rest)
      if (closed) htmlBlock = null
      continue
    }
    openContainers(line, state, containers)
    const rest = restOf(line, state)
    if (HTML_COMMENT_OPEN.test(rest)) {
      if (!rest.includes('-->')) htmlBlock = { kind: 'comment', depth: containers.length }
      continue
    }
    const rawHtml = HTML_RAW_OPEN.exec(rest)
    if (rawHtml) {
      const end = new RegExp(`</${rawHtml[1]}>`, 'i')
      if (!end.test(rest)) htmlBlock = { kind: 'raw', end, depth: containers.length }
      continue
    }
    const opened = BACKTICK_FENCE_OPEN.exec(rest) ?? TILDE_FENCE_OPEN.exec(rest)
    if (opened) {
      open = opened[1]
      isUi = CARD_FENCE_LANGUAGES.has((opened[2] ?? '').toLowerCase())
      openDepth = containers.length
    }
  }
  return false
}

// Cuts `text` at `end` code units, backing up one when the last character is a
// high surrogate so an emoji is not split in half.
function cutAt(text, end) {
  const code = text.charCodeAt(end - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end)
}

// More than `max` lines, counted only as far as needed.
function moreLines(text, max) {
  let lines = 1
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
    if (++lines > max) return true
  }
  return false
}

// The start of a long text, cut at a line end (or inside a very long first line). In
// Markdown a code fence left open is closed, so the preview does not run on as code.
// Null when `text` is within `limit`.
// The fence a preview cut left open: the marker and its line index in `lines`.
function openedFence(lines) {
  let open = null
  let openLine = -1
  for (let i = 0; i < lines.length; i += 1) {
    const marker = FENCE.exec(lines[i])?.[1]
    if (marker === undefined) continue
    if (open === null) { open = marker; openLine = i }
    else if (closes(lines[i], open)) open = null
  }
  return open === null ? null : { marker: open, line: openLine }
}

// The block a preview's cut fence opens, read whole from the unfolded text: the
// lines between the fence and its close (or the end when it never closes), so a
// copy of the partly shown block does not stop at the fold. An indented opening
// fence indents its content the same way, and that indent is not the block's.
function blockCode(body, fenceLine, open) {
  const lines = body.split('\n')
  const indent = /^ */.exec(lines[fenceLine])[0].length
  const code = []
  for (let i = fenceLine + 1; i < lines.length; i += 1) {
    if (closes(lines[i], open)) break
    code.push(lines[i].replace(new RegExp(`^ {0,${indent}}`), ''))
  }
  return code.join('\n')
}

// The preview `head` plus `code`, the whole block its cut fence opens (null when
// the cut does not sit inside a fence).
export function foldView(text, limit = FOLD_AT, markdown = true) {
  if (text.length <= limit.chars && !moreLines(text, limit.lines)) return null
  // Blank lines first: the preview starts at the first visible character. An
  // all-blank message has nothing to preview, so it does not fold at all.
  const body = text.replace(/^(\s*\n)+/, '')
  if (body.trim() === '') return null
  let head = body.split('\n', PREVIEW_LINES).join('\n')
  if (head.length > PREVIEW_CHARS) {
    const cut = head.lastIndexOf('\n', PREVIEW_CHARS)
    head = cutAt(head, cut > 0 ? cut : PREVIEW_CHARS)
  }
  if (head.trim() === '') head = cutAt(body, PREVIEW_CHARS)
  const start = text.length - body.length
  if (!markdown) return { head, start }
  let opened = openedFence(head.split('\n'))
  if (opened !== null && head.split('\n').slice(opened.line + 1).join('').trim() === '') {
    // The cut kept only the fence marker (a card opening like ```dsh-ui on
    // its own line): an empty fence renders nothing, so pull the start of
    // the fenced text in as the preview instead.
    head = cutAt(body, PREVIEW_CHARS)
    opened = openedFence(head.split('\n'))
  }
  if (opened === null) return { head, start }
  // A fence the preview cut open loses its language tag: a downstream
  // renderer (dsh-ui cards) would otherwise claim the half message and the
  // expansion remounts its subtree looking like a no-op.
  const lines = head.split('\n')
  lines[opened.line] = opened.marker
  return {
    start,
    head: `${lines.join('\n')}\n${opened.marker}`,
    // The markdown before the block and the part of the block the preview
    // keeps: the half block is drawn outside the host's Markdown, whose own
    // copy control would hold only the part shown.
    prose: lines.slice(0, opened.line).join('\n'),
    codeHead: lines.slice(opened.line + 1).join('\n'),
    code: blockCode(body, opened.line, opened.marker),
  }
}

// The line a long message that went as a file starts with (the host's attachLong) is
// for the model; the chat shows "Show all" instead.
export { stripLongNote } from '../shared/assistant-text.js'
export { visibleCharCount } from '../shared/text-count.js'

// `shown`: the text to show now; `control`: what goes under it (null for a short text).
// `whole`, when `text` is only the start of the message: its `length`, optional
// `displayLength` (visible character count without Markdown markup), and `load()`,
// which reads it whole ({ text, whole }). `live`: still streaming, never folded.
// `markdown`: false for plain text.
export function useFold(text, { limit = FOLD_AT, whole, live = false, markdown = true, mentionRefs } = {}) {
  const [open, setOpen] = useState(false)
  const [read, setRead] = useState()
  const cut = whole !== undefined && whole.length > text.length
  const effectiveLimit = !cut && markdown && limit === FOLD_AT && text.length <= FOLD_HUGE.chars && hasCompleteUiFence(text)
    ? FOLD_HUGE
    : limit
  // A message kept only in part folds whatever the length of its start.
  const view = useMemo(() => (live ? null : foldView(text, cut ? ALWAYS : effectiveLimit, markdown)), [text, live, effectiveLimit, markdown, cut])
  // Legacy records without `displayLength` fall back to raw `whole.length`, while
  // locally unfolded prefixes always count visible characters.
  const visibleCount = useMemo(() => {
    if (view === null) return 0
    if (cut) return Number.isFinite(whole?.displayLength) ? whole.displayLength : whole.length
    return visibleCharCount(text, { markdown })
  }, [view, cut, whole?.displayLength, whole?.length, text, markdown])
  const loaded = typeof read?.text === 'string' ? read : undefined
  const loadedCount = useMemo(
    () => (loaded !== undefined && !loaded.whole && loaded.text.length > text.length
      ? visibleCharCount(loaded.text, { markdown })
      : null),
    [loaded, text.length, markdown],
  )
  if (view === null) return { shown: text, control: null, shownMentionRefs: mentionRefs }
  // Expansion and copying share the same full text, including attachment posts.
  const readWhole = async () => {
    if (typeof read?.text === 'string') return read
    setRead('loading')
    const value = await Promise.resolve().then(() => whole.load?.()).catch(() => undefined) ?? { whole: false }
    setRead(value)
    return value
  }
  const code = view.code === undefined ? undefined : !cut ? view.code : async () => {
    const loaded = await readWhole()
    const full = loaded.whole === true ? foldView(loaded.text, ALWAYS, markdown)?.code : undefined
    if (full === undefined) throw new Error('Could not read the whole code block')
    return full
  }
  const shown = code === undefined ? view.head : view.prose
  const count = visibleCount.toLocaleString()
  if (!open) {
    const show = async () => {
      setOpen(true)
      if (cut) await readWhole()
    }
    return {
      shown, folded: true, code, codeHead: view.codeHead,
      shownMentionRefs: sliceMentionRefs(mentionRefs, view.start, view.start + shown.length),
      control: h('span', { className: 'bt-fold' }, h('button', { type: 'button', className: 'bt-more', onClick: show }, t('Show all · {count} characters', { count }))),
    }
  }
  const note = !cut || read === undefined || read === 'loading' || loaded?.whole ? null
    : loadedCount !== null
      ? t('Showing the first {count} characters', { count: loadedCount.toLocaleString() })
      : t('Only the start of this message is kept here')
  return {
    shown: loaded?.text ?? text,
    shownMentionRefs: loaded === undefined ? mentionRefs : whole?.mentionRefs ?? mentionRefs,
    control: h('span', { className: 'bt-fold' },
      note ? h('span', { className: 'bt-fold-note' }, note) : null,
      h('button', { type: 'button', className: 'bt-more', onClick: () => setOpen(false) }, t('Show less'))),
  }
}
