// Unified single-Bot Turn tool summary model shared by DSH Web (`cells.js`) and
// Electron (`app/ui`): native tool calls and local-agent CLI `▸ ` activity lines
// collapse into ONE quiet row. Pure data + formatting only (no React/DOM), so both
// surfaces and unit tests run it directly.
import { bareToolName, metaToolName, metaToolTextName } from '../shared/meta-tools.js'
import { redactSecretsForLog } from '../shared/secret-mask.js'
import { t } from './i18n.js'
import { CARD_TOOLS, EVENT_TOOLS, isCua } from './transcript-compaction.js'

// Same phrase mapping and order as `TOOL_PHRASES` in cells.js, restricted to
// non-card/non-event tools so labels stay consistent across the chat surface.
const CATEGORY_PHRASES = [
  [/^web_?search|search_?web/i, 'Searching online'],
  [/fetch|browse|browser|web/i, 'Reading a page'],
  [/shell|bash|pwsh|powershell|exec|command|terminal/i, 'Running shell commands'],
  [/^(read|view|cat)\b|read_/i, 'Opening a file'],
  [/grep|glob|list_dir|^ls$|find|search/i, 'Looking through files'],
  [/write|edit|patch|apply|replace/i, 'Writing changes'],
  [/image|photo|draw/i, 'Working on an image'],
]

// Non-excluded built-in tools that `toolActivity` names individually.
const NAMED_PHRASES = new Map([
  ['capabilities', 'Preparing tools'],
  ['list_secrets', 'Checking the keys'],
  ['list_bots', 'Checking the team'],
  ['read_own_chat', 'Looking back through the chat'],
  ['bot_recall', 'Checking memory'],
  ['recall', 'Checking memory'],
])

const MAX_CLI_TEXT = 120
const FAILED_SUFFIX = /\s+[—-]\s+failed$/i
const STACK_TAIL = /\s+at\s+(?:async\s+)?\S+\s*\([^\n]*\)|\s+at\s+\S+:\d+:\d+/

// Inline credentials that prefixed-token detectors do not catch (e.g. a
// user-chosen password passed as `--password hunter2` or `--token=abc`).
const INLINE_SECRET_RES = [
  [/\b(Authorization)\s*:\s*(?:Bearer|Basic)\s+\S+/gi, '$1: [hidden]'],
  [/\b(api[-_]?key|apikey|access[-_]?token|auth[-_]?token|token|client[-_]?secret|password|passwd|password|secret|private[-_]?key)\b(\s*[=:]\s*|\s+)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[hidden]'],
]

export function isToolSummaryExcluded(name) {
  const raw = typeof name === 'string' ? name.trim() : ''
  if (raw === '') return true
  const bare = bareToolName(raw)
  if (EVENT_TOOLS.has(raw) || EVENT_TOOLS.has(bare)) return true
  if (CARD_TOOLS.has(raw) || CARD_TOOLS.has(bare)) return true
  if (isCua(raw) || isCua(bare)) return true
  if (/^cua/i.test(raw) || /^cua/i.test(bare)) return true
  if (/^computer_/i.test(raw) || /^computer_/i.test(bare)) return true
  if (metaToolName(raw) !== undefined || metaToolTextName(raw) !== undefined) return true
  return false
}

function nativeCategory(name) {
  const raw = String(name ?? '').trim()
  const bare = bareToolName(raw)
  const named = NAMED_PHRASES.get(raw) ?? NAMED_PHRASES.get(bare)
  if (named !== undefined) return { labelKey: named }
  const probe = bare !== '' ? bare : raw
  const phrase = CATEGORY_PHRASES.find(([pattern]) => pattern.test(probe) || (probe !== raw && pattern.test(raw)))?.[1]
  return { labelKey: phrase ?? 'Using a tool' }
}

function isExcludedHeadToken(text) {
  const head = /^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(text)?.[1]
  if (head === undefined) return false
  return isToolSummaryExcluded(head) || EVENT_TOOLS.has(head) || CARD_TOOLS.has(head)
}

function normalizeCliDesc(raw) {
  const withoutPrefix = String(raw ?? '').replace(/^\s*▸\s*/, '')
  const firstLine = withoutPrefix.split(/\r?\n/).find(line => line.trim() !== '') ?? ''
  return firstLine.replaceAll('`', '').replace(/\s+/g, ' ').trim()
}

function clipText(text, max = MAX_CLI_TEXT) {
  if (text.length <= max) return text
  const window = text.slice(0, max - 1)
  const cut = window.lastIndexOf(' ')
  return `${window.slice(0, cut >= max * 0.6 ? cut : window.length).trimEnd()}…`
}

function sanitizeRole(raw) {
  let text = String(raw ?? '').replaceAll('`', '').replace(/\s+/g, ' ').trim()
  if (text === '') return ''
  if (/-----[A-Z0-9 ]*PRIVATE KEY-----/i.test(text)) return ''
  text = redactSecretsForLog(text)
  for (const [pattern, replacement] of INLINE_SECRET_RES) {
    pattern.lastIndex = 0
    text = text.replace(pattern, replacement)
  }
  text = text.replace(STACK_TAIL, '').replace(/\s+/g, ' ').trim()
  if (text === '' || text === '[hidden]') return ''
  return clipText(text, 48)
}

function classifyCliActivity(raw) {
  if (typeof raw !== 'string') return null
  const desc = normalizeCliDesc(raw)
  if (desc === '' || metaToolTextName(desc) !== undefined || isExcludedHeadToken(desc)) return null
  const failed = FAILED_SUFFIX.test(desc)
  const base = desc.replace(FAILED_SUFFIX, '').trim()
  if (base === '') return null
  if (/-----[A-Z0-9 ]*PRIVATE KEY-----/i.test(base)) return null

  const head = base.split(/[\s:()[\]]+/)[0] ?? ''
  const waitMany = /^waiting on (\d+) subagents\b/i.exec(base)
  if (waitMany) {
    return { labelKey: 'Waiting on {count} subagents', labelParams: { count: Number(waitMany[1]) }, failed, rawDesc: base }
  }
  const waitOne = /^waiting on subagent(?:\s*[·:]\s*(.+))?$/i.exec(base)
  if (waitOne) {
    const role = sanitizeRole(waitOne[1])
    return role
      ? { labelKey: 'Waiting on subagent · {role}', labelParams: { role }, failed, rawDesc: base }
      : { labelKey: 'Waiting on subagent', failed, rawDesc: base }
  }
  if (/^(?:subagent|invoke_subagent|subagent_fork|spawn_(?:sub)?agent|swarm)\b/i.test(head)
    || /^(?:run\s+)?invoke_subagent\b/i.test(base)) {
    const roleMatch = /^subagent\s*\((.+?)\)(?:\s*:|$)/i.exec(base)
    const role = sanitizeRole(roleMatch?.[1]?.split('·')[0])
    return role
      ? { labelKey: 'Running subagent · {role}', labelParams: { role }, failed, rawDesc: base }
      : { labelKey: 'Running subagent', failed, rawDesc: base }
  }
  if (/^(?:web_?search|search_?web)$/i.test(head)) return { labelKey: 'Searching online', failed, rawDesc: base }
  if (/^(?:fetch|web_?fetch|browse|browser)$/i.test(head)) return { labelKey: 'Reading a page', failed, rawDesc: base }
  if (/^(?:run|shell|bash|pwsh|powershell|exec|command|terminal)$/i.test(head)) return { labelKey: 'Running shell commands', failed, rawDesc: base }
  if (/^(?:read|view|cat|open|notebookread)$/i.test(head)) return { labelKey: 'Opening a file', failed, rawDesc: base }
  if (/^(?:search|grep|glob|list|ls|find|list_dir)$/i.test(head)) return { labelKey: 'Looking through files', failed, rawDesc: base }
  if (/^(?:edit|write|patch|apply|replace|search_replace|delete|move|update)$/i.test(head)) return { labelKey: 'Writing changes', failed, rawDesc: base }
  if (/^image|photo|draw/i.test(head)) return { labelKey: 'Working on an image', failed, rawDesc: base }
  return { labelKey: 'Using a tool', failed, rawDesc: base }
}

/**
 * Classifies one local-agent CLI activity line (`▸ ...` prefix optional) into a
 * secret-free, localizable category, or returns `null` when the line is blank, a
 * meta-tool plumbing line, or belongs to a card/event/computer tool rendered elsewhere.
 * Returns `{ text, labelKey, labelParams?, failed }`.
 */
export function sanitizeToolSummaryActivity(raw) {
  const cleaned = classifyCliActivity(raw)
  if (cleaned === null) return null
  const text = cleaned.labelParams ? t(cleaned.labelKey, cleaned.labelParams) : t(cleaned.labelKey)
  return {
    text,
    labelKey: cleaned.labelKey,
    ...(cleaned.labelParams ? { labelParams: cleaned.labelParams } : {}),
    failed: cleaned.failed,
  }
}

function normalizeSummaryInput(input, maybeActivities, maybeRunning) {
  if (Array.isArray(input)) return { tools: input, activities: maybeActivities, running: maybeRunning }
  const opts = input !== null && typeof input === 'object' ? input : {}
  return { tools: opts.tools, activities: opts.activities, running: opts.running ?? opts.live }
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
  const opts = normalizeSummaryInput(input, maybeActivities, maybeRunning)
  const hasTurnFlag = typeof opts.running === 'boolean'
  const turnRunning = opts.running === true
  const tools = Array.isArray(opts.tools) ? opts.tools : []
  const activities = Array.isArray(opts.activities) ? opts.activities : []

  const items = []
  const seenCallIds = new Set()
  for (let index = 0; index < tools.length; index += 1) {
    const entry = tools[index]
    if (entry === null || typeof entry !== 'object') continue
    if (isToolSummaryExcluded(entry.name)) continue
    const callId = typeof entry.callId === 'string' && entry.callId !== '' ? entry.callId : undefined
    if (callId !== undefined) {
      if (seenCallIds.has(callId)) continue
      seenCallIds.add(callId)
    }
    const failed = entry.failed === true || entry.isError === true
    const running = !failed && (entry.settled === false || (entry.settled === undefined && turnRunning))
    const category = nativeCategory(entry.name)
    const label = category.labelParams ? t(category.labelKey, category.labelParams) : t(category.labelKey)
    items.push({
      id: callId !== undefined ? `tool:${callId}` : `tool:index:${index}`,
      label,
      labelKey: category.labelKey,
      ...(category.labelParams ? { labelParams: category.labelParams } : {}),
      running,
      failed,
      source: 'tool',
    })
  }

  // Track raw (prefix-stripped, pre-failure-suffix) CLI descriptions so an ACP
  // "X — failed" replay can mark the matching pending entry in place.
  const cliRawDescs = []
  for (const raw of activities) {
    const cleaned = classifyCliActivity(raw)
    if (cleaned === null) continue
    if (cleaned.failed) {
      let matched = -1
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (items[i].source === 'cli' && !items[i].failed && cliRawDescs[i] === cleaned.rawDesc) {
          matched = i
          break
        }
      }
      if (matched >= 0) {
        items[matched].failed = true
        items[matched].running = false
        continue
      }
    }
    const label = cleaned.labelParams ? t(cleaned.labelKey, cleaned.labelParams) : t(cleaned.labelKey)
    cliRawDescs[items.length] = cleaned.rawDesc
    items.push({
      id: `cli:${items.length}`,
      label,
      labelKey: cleaned.labelKey,
      ...(cleaned.labelParams ? { labelParams: cleaned.labelParams } : {}),
      running: false,
      failed: cleaned.failed,
      source: 'cli',
    })
  }

  const running = items.reduce((sum, item) => sum + (item.running ? 1 : 0), 0)
  const failed = items.reduce((sum, item) => sum + (item.failed ? 1 : 0), 0)
  const total = items.length
  let active = ''
  let activeKey = ''
  let activeParams
  for (const item of items) {
    if (item.running) {
      active = item.label
      activeKey = item.labelKey
      activeParams = item.labelParams
    }
  }
  if (active === '' && (turnRunning || running > 0) && total > 0) {
    const last = items.at(-1)
    active = last.label
    activeKey = last.labelKey
    activeParams = last.labelParams
  }

  return {
    items,
    total,
    running,
    failed,
    active,
    activeKey,
    ...(activeParams ? { activeParams } : {}),
    live: (hasTurnFlag && turnRunning) || running > 0,
  }
}

/**
 * Formats the collapsed row title via `t(...)`:
 *   live:   `Using 1 tool…` / `Using {count} tools…`
 *   done:   `1 tool used` / `{count} tools used`
 *   failed: `1 tool used · {failed} failed` / `{count} tools used · {failed} failed`
 * `options.running` overrides `summary.live` and `options.count` overrides `summary.total`.
 */
export function toolSummaryTitle(summary, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const total = Number.isFinite(opts.count) ? opts.count : (summary?.total ?? 0)
  if (total <= 0) return ''
  const failed = Math.max(0, Number.isFinite(opts.failed) ? opts.failed : (summary?.failed ?? 0))
  const live = Boolean(opts.running ?? summary?.live ?? ((summary?.running ?? 0) > 0))
  if (live) {
    return total === 1 ? t('Using 1 tool…') : t('Using {count} tools…', { count: total })
  }
  if (failed > 0) {
    return total === 1
      ? t('1 tool used · {failed} failed', { failed })
      : t('{count} tools used · {failed} failed', { count: total, failed })
  }
  return total === 1 ? t('1 tool used') : t('{count} tools used', { count: total })
}
