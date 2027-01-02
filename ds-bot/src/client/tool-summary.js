// Unified single-Bot Turn tool summary model shared by DSH Web (`cells.js`) and
// Electron (`app/ui`): native tool calls and local-agent CLI `▸ ` activity lines
// collapse into ONE quiet row. Pure data + formatting only (no React/DOM), so both
// surfaces and unit tests run it directly.
import { bareToolName, metaToolName, metaToolTextName } from '../shared/meta-tools.js'
import { detectSecrets } from '../shared/secret-mask.js'
import { t } from './i18n.js'
import { CARD_TOOLS, EVENT_TOOLS } from './transcript-compaction.js'

// The shared tool phrase table (cells.js `toolActivity` and this summary read one list).
export const TOOL_PHRASES = [
  [/^cua(_driver_native__|_run_code|$)|^computer_/, 'Using the computer'],
  [/web_?search|search_?web/i, 'Searching online'],
  [/fetch|browse|browser|web/i, 'Reading a page'],
  [/shell|bash|pwsh|powershell|exec|command|terminal/i, 'Running shell commands'],
  [/^(read|view|cat)\b|read_/i, 'Opening a file'],
  [/grep|glob|list_dir|^ls$|find|search/i, 'Looking through files'],
  [/write|edit|patch|apply|replace/i, 'Writing changes'],
  [/image|photo|draw/i, 'Working on an image'],
]

// Non-excluded built-in tools that `toolActivity` names individually.
const NAMED_PHRASES = Object.assign(Object.create(null), {
  capabilities: 'Preparing tools',
  list_secrets: 'Checking the keys',
  list_bots: 'Checking the team',
  read_own_chat: 'Looking back through the chat',
  bot_recall: 'Checking memory',
  recall: 'Checking memory',
})

const FAILED_SUFFIX = /\s+[—-]\s+failed$/i
const READ_ONLY_BLOCKED = /^blocked in read-only mode:\s*/i
const SECRET_RES = [
  [/\b(Authorization)\s*:\s*(?:Bearer|Basic)\s+\S+/gi, '$1: [hidden]'],
  [/\b(api[-_]?key|apikey|access[-_]?token|auth[-_]?token|token|client[-_]?secret|password|passwd|secret|private[-_]?key)\b(\s*[=:]\s*|\s+)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[hidden]'],
]

export function isToolSummaryExcluded(name) {
  const raw = typeof name === 'string' ? name.trim() : ''
  if (raw === '') return true
  const bare = bareToolName(raw)
  const rawLower = raw.toLowerCase()
  const bareLower = bare.toLowerCase()
  if (EVENT_TOOLS.has(rawLower) || EVENT_TOOLS.has(bareLower)) return true
  if (CARD_TOOLS.has(rawLower) || CARD_TOOLS.has(bareLower)) return true
  if (/^(?:cua|computer_)/i.test(raw) || /^(?:cua|computer_)/i.test(bare)) return true
  if (metaToolName(raw) !== undefined || metaToolTextName(raw) !== undefined) return true
  return false
}

function nativeCategory(name) {
  const raw = String(name ?? '').trim()
  const bare = bareToolName(raw)
  const named = (Object.hasOwn(NAMED_PHRASES, raw) ? NAMED_PHRASES[raw] : undefined)
    ?? (Object.hasOwn(NAMED_PHRASES, bare) ? NAMED_PHRASES[bare] : undefined)
  if (named !== undefined) return named
  const probe = bare !== '' ? bare : raw
  return TOOL_PHRASES.find(([pattern]) => pattern.test(probe) || (probe !== raw && pattern.test(raw)))?.[1] ?? 'Using a tool'
}

// Match bare tool identifiers (`ask_user`, `Show_View`), explicit MCP/team namespaces
// (`mcp__...`, `dsbot/...`), or call-syntax `<server>/<tool>(...)` without dropping
// arbitrary file paths (`src/client/show_view`) or verb-prefixed titles (`Read:src/remember`).
function isExcludedHeadToken(text) {
  if (cliActivityCategory(text) !== null) return false
  const head = /^([A-Za-z_][A-Za-z0-9_.:/-]*)/.exec(text)?.[1]
  if (head === undefined) return false
  if (head.includes('/')) {
    const parts = head.split('/')
    if (parts.length !== 2 || /[:.]/.test(parts[0])) return false
    const isNamespacedCall = text[head.length] === '('
      || /^(?:ds-?bot|mcp)/i.test(parts[0])
      || /^(?:bot_|cua|computer_)/i.test(parts[1])
    if (!isNamespacedCall) return false
  }
  return isToolSummaryExcluded(head)
}

function normalizeCliDesc(raw) {
  const withoutPrefix = String(raw ?? '').replace(/^\s*▸\s*/, '')
  const firstLine = withoutPrefix.split(/\r?\n/).find(line => line.trim() !== '') ?? ''
  return firstLine.replaceAll('`', '').replace(/\s+/g, ' ').trim()
}

function clip(text, max) {
  if (text.length <= max) return text
  const w = text.slice(0, max - 1), cut = w.lastIndexOf(' ')
  return `${w.slice(0, cut >= max * 0.6 ? cut : w.length).trimEnd()}…`
}

function sanitizeRole(raw) {
  let text = String(raw ?? '').replaceAll('`', '').replace(/\s+/g, ' ').trim()
  if (!text || /-----[A-Z0-9 ]*PRIVATE KEY-----/i.test(text) || /\bbearer\s+\S+/i.test(text) || detectSecrets(text).length) return ''
  for (const [p, r] of SECRET_RES) { p.lastIndex = 0; text = text.replace(p, r) }
  text = text.replace(/\s+at\s+(?:async\s+)?\S+\s*\([^\n]*\)|\s+at\s+\S+:\d+:\d+/, '').replace(/\s+/g, ' ').trim()
  // Roles are short human labels; URLs, JSON, key=value pairs, or other punctuation
  // fall back to the generic roleless label rather than being echoed.
  if (!text || text.includes('[hidden]') || !/^[\p{L}\p{N} _-]+$/u.test(text)) return ''
  return clip(text, 48)
}

// Shared CLI activity category table: cells.js `localActivityNote` maps live notes
// through it too, so both surfaces read one vocabulary (state/waiting only for live
// activity; summary items ignore them).
export function cliActivityCategory(line) {
  const text = String(line ?? '').replace(/^\s*▸\s*/, '').replaceAll('`', '').replace(/\s+/g, ' ').trim()
  if (text === '' || metaToolTextName(text) !== undefined) return null
  const head = text.split(/[\s:()[\]]+/)[0] ?? ''
  const waitMany = /^waiting on (\d+) subagents\b/i.exec(text)
  if (waitMany) return { labelKey: 'Waiting on {count} subagents', labelParams: { count: Number(waitMany[1]) }, state: 'waiting', waiting: true }
  const waitOne = /^waiting on subagent(?:\s*[·:]\s*(.+))?$/i.exec(text)
  if (waitOne) {
    const role = sanitizeRole(waitOne[1])
    return role
      ? { labelKey: 'Waiting on subagent · {role}', labelParams: { role }, state: 'waiting', waiting: true }
      : { labelKey: 'Waiting on subagent', state: 'waiting', waiting: true }
  }
  if (/^(?:subagent|invoke_subagent|subagent_fork|spawn_(?:sub)?agent|swarm)\b/i.test(head)
    || /^(?:run\s+)?invoke_subagent\b/i.test(text)) {
    const roleMatch = /^subagent\s*\((.+?)\)(?:\s*:|$)/i.exec(text)
    const role = sanitizeRole(roleMatch?.[1]?.split('·')[0])
    return role
      ? { labelKey: 'Running subagent · {role}', labelParams: { role }, state: 'working' }
      : { labelKey: 'Running subagent', state: 'working' }
  }
  if (/^(?:web_?search|search_?web)$/i.test(head)) return { labelKey: 'Searching online', state: 'searching' }
  if (/^(?:fetch|web_?fetch|browse|browser)$/i.test(head)) return { labelKey: 'Reading a page', state: 'searching' }
  if (/^(?:run|shell|bash|pwsh|powershell|exec|command|terminal)$/i.test(head)) return { labelKey: 'Running shell commands', state: 'working' }
  if (/^(?:read|view|cat|open|notebookread)$/i.test(head)) return { labelKey: 'Opening a file', state: 'searching' }
  if (/^(?:search|grep|glob|list|ls|find|list_dir)$/i.test(head)) return { labelKey: 'Looking through files', state: 'searching' }
  if (/^(?:edit|write|patch|apply|replace|search_replace|delete|move|update)$/i.test(head)) return { labelKey: 'Writing changes', state: 'working' }
  return null
}

function classifyCliActivity(raw) {
  if (typeof raw !== 'string') return null
  // Detect trailing ` — failed` on the full trimmed text before collapsing multiline
  // inputs to their first line so multiline failure replays keep their failed flag.
  const full = raw.replace(/^\s*▸\s*/, '').trim()
  const hasFailedSuffix = FAILED_SUFFIX.test(full)
  const desc = normalizeCliDesc(hasFailedSuffix ? full.replace(FAILED_SUFFIX, '').trim() : full)
  if (desc === '') return null
  const blocked = READ_ONLY_BLOCKED.test(desc)
  const base = (blocked ? desc.replace(READ_ONLY_BLOCKED, '') : desc).trim()
  if (base === '' || metaToolTextName(base) !== undefined || isExcludedHeadToken(base) || /-----[A-Z0-9 ]*PRIVATE KEY-----/i.test(base)) return null
  const cat = cliActivityCategory(base)
  return { ...(cat ?? { labelKey: 'Using a tool' }), failed: hasFailedSuffix || blocked, rawDesc: base }
}

/**
 * Classifies one local-agent CLI activity line (`▸ ...` prefix optional) into a
 * secret-free, localizable category, or returns `null` when the line is blank, a
 * meta-tool plumbing line, or belongs to a card/event/computer tool rendered elsewhere.
 * Returns `{ text, labelKey, labelParams?, failed }`.
 */
export function sanitizeToolSummaryActivity(raw) {
  const cleaned = classifyCliActivity(raw)
  if (cleaned === null || cleaned.state === 'waiting') return null
  const text = cleaned.labelParams ? t(cleaned.labelKey, cleaned.labelParams) : t(cleaned.labelKey)
  return {
    text,
    labelKey: cleaned.labelKey,
    ...(cleaned.labelParams ? { labelParams: cleaned.labelParams } : {}),
    failed: cleaned.failed,
  }
}

function normalizeInput(input, maybeActivities, maybeRunning) {
  if (Array.isArray(input)) return { tools: input, activities: maybeActivities, running: maybeRunning }
  const o = input && typeof input === 'object' ? input : {}
  return { tools: o.tools, activities: o.activities, running: o.running ?? o.live }
}

/**
 * Merges native tool calls and third-party CLI activity lines for one Turn.
 *
 * `tools`: `[{ callId, name, settled, failed, order }]` (already flattened for PTC
 * sub-calls; `isError` also accepted for `failed`). Deduplicated by non-empty
 * `callId`, preserving first-seen input order. Excluded: EVENT_TOOLS, CARD_TOOLS,
 * cua* / computer_* patterns, and meta tools.
 * `activities`: CLI `▸ ...` strings (meta/blank/card lines skipped). Raw command
 * text/URLs/JSON/args are never surfaced; each line maps to a safe localizable
 * category. ACP failure replay (`▸ X` then `▸ X — failed`) marks the prior matching
 * CLI entry failed in place instead of appending a duplicate.
 * `running`: whether the Turn itself is still running (drives `live` and preview).
 *
 * Returns `{ items, total, running, failed, active, activeKey, activeParams?, live }`
 * where each item is `{ id, label, labelKey, labelParams?, running, failed, source }`.
 */
export function buildToolSummary(input = {}, maybeActivities, maybeRunning) {
  const opts = normalizeInput(input, maybeActivities, maybeRunning)
  const hasTurn = typeof opts.running === 'boolean'
  const turnRunning = opts.running === true
  const tools = Array.isArray(opts.tools) ? opts.tools : []
  const activities = Array.isArray(opts.activities) ? opts.activities : []
  const items = []
  const seen = new Set()
  for (let i = 0; i < tools.length; i += 1) {
    const e = tools[i]
    if (!e || typeof e !== 'object' || isToolSummaryExcluded(e.name)) continue
    const callId = typeof e.callId === 'string' && e.callId ? e.callId : undefined
    if (callId !== undefined) { if (seen.has(callId)) continue; seen.add(callId) }
    const failed = e.failed === true || e.isError === true
    const running = !failed && (e.settled === false || (e.settled === undefined && turnRunning))
    const labelKey = nativeCategory(e.name)
    items.push({ id: callId !== undefined ? `tool:${callId}` : `tool:index:${i}`, label: t(labelKey), labelKey, running, failed, source: 'tool' })
  }
  const rawDescs = []
  for (const raw of activities) {
    const c = classifyCliActivity(raw)
    // Transient subagent wait lines are live status only, never tool invocations.
    if (!c || c.state === 'waiting') continue
    if (c.failed) {
      let hit = -1
      for (let i = items.length - 1; i >= 0; i -= 1) if (items[i].source === 'cli' && !items[i].failed && rawDescs[i] === c.rawDesc) { hit = i; break }
      if (hit < 0) {
        // ACP can report a bare verb before its input arrives, then describe the
        // failure with the fuller merged text (`Read` -> `Read src/a.js — failed`).
        // Match only in that bare-start -> fuller-failure direction so a later
        // bare failure (`Read — failed`) cannot misattribute onto an earlier
        // distinct succeeded call (`Read src/a.js`).
        for (let i = items.length - 1; i >= 0; i -= 1) {
          if (items[i].source !== 'cli' || items[i].failed || items[i].labelKey !== c.labelKey) continue
          const prev = rawDescs[i]
          if (!prev.includes(' ') && c.rawDesc.startsWith(`${prev} `)) { hit = i; break }
        }
      }
      if (hit >= 0) { items[hit].failed = true; items[hit].running = false; continue }
    }
    rawDescs[items.length] = c.rawDesc
    items.push({ id: `cli:${items.length}`, label: c.labelParams ? t(c.labelKey, c.labelParams) : t(c.labelKey), labelKey: c.labelKey, ...(c.labelParams ? { labelParams: c.labelParams } : {}), running: false, failed: c.failed, source: 'cli' })
  }
  const running = items.reduce((n, it) => n + (it.running ? 1 : 0), 0)
  const failed = items.reduce((n, it) => n + (it.failed ? 1 : 0), 0)
  const total = items.length
  let active = '', activeKey = '', activeParams
  for (const it of items) if (it.running) { active = it.label; activeKey = it.labelKey; activeParams = it.labelParams }
  if (!active && (turnRunning || running > 0) && total > 0) { const last = items.at(-1); active = last.label; activeKey = last.labelKey; activeParams = last.labelParams }
  return { items, total, running, failed, active, activeKey, ...(activeParams ? { activeParams } : {}), live: (hasTurn && turnRunning) || running > 0 }
}

/**
 * Formats the collapsed row title via `t(...)`:
 *   live:   `Using 1 tool…` / `Using {count} tools…`
 *   done:   `1 tool used` / `{count} tools used`
 *   failed: `1 tool used · {failed} failed` / `{count} tools used · {failed} failed`
 * `options.running` overrides `summary.live` and `options.count` overrides `summary.total`.
 */
export function toolSummaryTitle(summary, options = {}) {
  const o = options && typeof options === 'object' ? options : {}
  const total = Number.isFinite(o.count) ? o.count : (summary?.total ?? 0)
  if (total <= 0) return ''
  const failed = Math.max(0, Number.isFinite(o.failed) ? o.failed : (summary?.failed ?? 0))
  const live = Boolean(o.running ?? summary?.live ?? ((summary?.running ?? 0) > 0))
  if (live) return total === 1 ? t('Using 1 tool…') : t('Using {count} tools…', { count: total })
  if (failed > 0) return total === 1 ? t('1 tool used · {failed} failed', { failed }) : t('{count} tools used · {failed} failed', { count: total, failed })
  return total === 1 ? t('1 tool used') : t('{count} tools used', { count: total })
}
