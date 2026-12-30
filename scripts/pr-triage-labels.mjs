// Pure PR metadata/comment parser and label diff planner for .github/workflows/pr-triage-labels.yml.

export const AGENT_LABELS = Object.freeze([
  'agent/antigravity',
  'agent/claude-code',
  'agent/codex',
  'agent/devin',
  'agent/dsbot',
  'agent/other',
])

export const REVIEW_STATUS_LABELS = Object.freeze([
  'review/approved',
  'review/changes-requested',
  'review/needs-decision',
  'review/re-review',
])

export const REVIEWED_BY_LABELS = Object.freeze([
  'reviewed-by/antigravity',
  'reviewed-by/claude-code',
  'reviewed-by/codex',
  'reviewed-by/devin',
  'reviewed-by/dsbot',
  'reviewed-by/other',
])

export const PR_TYPE_LABELS = Object.freeze([
  'bug',
  'enhancement',
  'documentation',
  'perf',
  'refactor',
  'test',
  'ci',
  'chore',
])

export const PR_AREA_LABELS = Object.freeze([
  'area/host',
  'area/client',
  'area/group',
  'area/memory',
  'area/browser',
  'area/build',
  'area/docs',
])

const TYPE_PREFIX_MAP = Object.freeze(Object.assign(Object.create(null), {
  fix: 'bug',
  bug: 'bug',
  bugfix: 'bug',
  hotfix: 'bug',
  feat: 'enhancement',
  feature: 'enhancement',
  docs: 'documentation',
  doc: 'documentation',
  perf: 'perf',
  refactor: 'refactor',
  style: 'refactor',
  test: 'test',
  tests: 'test',
  ci: 'ci',
  build: 'ci',
  chore: 'chore',
}))

function lookupTypePrefix(rawPrefix) {
  const key = String(rawPrefix || '').toLowerCase()
  return Object.hasOwn(TYPE_PREFIX_MAP, key) ? TYPE_PREFIX_MAP[key] : null
}

const GENERATED_OR_LOCK_RE =
  /^(?:ds-bot\/(?:client\.js|link\.js|office\.js|assets\/deep-view-rich\.js|src\/shared\/release-notes-generated\.js)|(?:.*\/)?(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock))$/u
const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__|fixtures)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/u

const STATUS_BOUNDARY = '(?=$|[\\s*_`·–.,;:!/()（），。：；！、—-])'
const STATUS_RULES = Object.freeze([
  [new RegExp(`^(?:approved|approve|lgtm|可合)${STATUS_BOUNDARY}`, 'i'), 'review/approved'],
  [new RegExp(`^(?:changes[- ]requested|request[- ]changes|needs[- ]changes|需改)${STATUS_BOUNDARY}`, 'i'), 'review/changes-requested'],
  [new RegExp(`^(?:needs[- ]decision|需拍板|需你拍板|需用户拍板)${STATUS_BOUNDARY}`, 'i'), 'review/needs-decision'],
  [new RegExp(`^(?:re[- ]?review|待复审)${STATUS_BOUNDARY}`, 'i'), 'review/re-review'],
])
const STANDALONE_REREVIEW_RE = /^(?:re[- ]?review|待复审)[.!。！]?$/i

export function stripNonProse(text) {
  const normalized = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
  const out = []
  let fenceChar = null
  let fenceLen = 0
  for (const line of normalized.split('\n')) {
    if (!fenceChar) {
      const open = line.match(/^[ ]{0,3}(`{3,}|~{3,})/)
      if (open && !(open[1][0] === '`' && line.slice(open[0].length).includes('`'))) {
        fenceChar = open[1][0]
        fenceLen = open[1].length
        continue
      }
      out.push(line)
    } else {
      const closeRe = new RegExp(`^[ ]{0,3}\\${fenceChar}{${fenceLen},}[ \\t]*$`)
      if (closeRe.test(line)) {
        fenceChar = null
        fenceLen = 0
      }
    }
  }
  return out.join('\n')
}

export function unwrapInline(raw) {
  let s = String(raw || '').trim()
  for (let i = 0; i < 4; i += 1) {
    const leadingUnwrapped = s
      .replace(/^\*\*\*([^\n*]+?)\*\*\*(?=$|[\s(（@·|.,;:!?/—–\-，。：；！、])/u, '$1')
      .replace(/^\*\*([^\n*]+?)\*\*(?=$|[\s(（@·|.,;:!?/—–\-，。：；！、])/u, '$1')
      .replace(/^\*([^\n*]+?)\*(?=$|[\s(（@·|.,;:!?/—–\-，。：；！、])/u, '$1')
      .replace(/^___([^\n_]+?)___(?=$|[\s(（@·|.,;:!?/—–\-，。：；！、])/u, '$1')
      .replace(/^__([^\n_]+?)__(?=$|[\s(（@·|.,;:!?/—–\-，。：；！、])/u, '$1')
      .replace(/^_([^\n_]+?)_(?=$|[\s(（@·|.,;:!?/—–\-，。：；！、])/u, '$1')
      .replace(/^`([^\n`]+?)`(?=$|[\s(（@·|.,;:!?/—–\-，。：；！、])/u, '$1')
      .trim()
    if (leadingUnwrapped !== s) {
      s = leadingUnwrapped
      continue
    }
    const next = s
      .replace(/^(?:\*\*|__|[*_`])/, '')
      .replace(/(?:\*\*|__|[*_`])$/, '')
      .trim()
    if (next === s) break
    s = next
  }
  return s
}

const AGENT_BOUNDARY = '(?=$|[\\s(（@·|.,;:!/—–\\-，。：；！、])'
const AGENT_STRICT_BOUNDARY = '(?=$|[ \\t]*(?:[(（@·|—–/,，:：;；]|-[ \\t]+))'

function buildKnownAgentPatterns(boundary) {
  return Object.freeze([
    [new RegExp(`^(?:google\\s+)?(?:antigravity|agy)${boundary}`, 'i'), 'antigravity'],
    [new RegExp(`^(?:anthropic\\s+)?claude[\\s_-]*code${boundary}`, 'i'), 'claude-code'],
    [new RegExp(`^(?:openai\\s+)?codex${boundary}`, 'i'), 'codex'],
    [new RegExp(`^(?:cognition\\s+)?devin${boundary}`, 'i'), 'devin'],
    [new RegExp(`^ds[\\s_-]*bot${boundary}`, 'i'), 'dsbot'],
  ])
}

const KNOWN_AGENT_ANCHORED_RE = buildKnownAgentPatterns(AGENT_BOUNDARY)
const KNOWN_AGENT_STRICT_RE = buildKnownAgentPatterns(AGENT_STRICT_BOUNDARY)

export function matchKnownAgent(text, { strictDelimiter = false } = {}) {
  const s = String(text || '').trim()
  const patterns = strictDelimiter ? KNOWN_AGENT_STRICT_RE : KNOWN_AGENT_ANCHORED_RE
  for (const [pattern, slug] of patterns) {
    if (pattern.test(s)) return slug
  }
  return null
}

function classifyAgentValue(raw, { bulleted = false } = {}) {
  const cleaned = unwrapInline(raw)
  if (!cleaned) return { kind: 'empty' }
  const primary = unwrapInline(cleaned.split(/[（(@·|]/)[0])
  if (!primary) return { kind: 'empty' }
  if (/^<[^>]+>/.test(primary) || /^<[^>]+>/.test(cleaned)) return { kind: 'empty' }
  if (/^(?:none|n\/a|human|manual|无)$/i.test(primary) || /^(?:none|n\/a|human|manual|无)$/i.test(cleaned)) {
    return { kind: 'human' }
  }
  const known = matchKnownAgent(primary, { strictDelimiter: bulleted })
  if (known) return { kind: 'known', slug: known }
  if (bulleted) return { kind: 'empty' }
  return { kind: 'other', slug: 'other' }
}

export function mapAgentSlug(raw) {
  const classified = classifyAgentValue(raw, { bulleted: false })
  return classified.kind === 'known' || classified.kind === 'other' ? classified.slug : null
}

export function parseAgentLine(text) {
  const prose = stripNonProse(text)
  const re = /^[ ]{0,3}([-*][ \t]+)?(?:\*\*)?Agent(?:\*\*)?[ \t]*[:：](?:\*\*)?[ \t]*([^\n]+)$/gim
  let plainHuman = false
  let plainKnown = null
  let plainOther = null
  let bulletHuman = false
  let bulletKnown = null

  for (const m of prose.matchAll(re)) {
    const bulleted = Boolean(m[1])
    const classified = classifyAgentValue(m[2], { bulleted })
    if (classified.kind === 'empty') continue
    if (!bulleted) {
      if (classified.kind === 'human') {
        plainHuman = true
      } else if (classified.kind === 'known' && !plainKnown) {
        plainKnown = classified.slug
      } else if (classified.kind === 'other' && !plainOther) {
        plainOther = classified.slug
      }
    } else if (classified.kind === 'human') {
      bulletHuman = true
    } else if (classified.kind === 'known' && !bulletKnown) {
      bulletKnown = classified.slug
    }
  }

  if (plainHuman) return null
  if (plainKnown) return plainKnown
  if (plainOther) return plainOther
  if (bulletHuman) return null
  return bulletKnown
}

export function extractReviewedSha(raw) {
  const cleaned = unwrapInline(raw)
  let last = null
  for (const m of cleaned.matchAll(/@[ \t]*[`*_]*([0-9a-f]{7,40})[`*_]*(?=$|[\s.,;:)/）\]—–-])/gi)) {
    last = m[1].toLowerCase()
  }
  return last
}

export function parseReviewComment(text) {
  const prose = stripNonProse(text)
  const statusRe = /^[ ]{0,3}(?:[-*][ \t]+)?(?:\*\*)?(?:Independent[ \t]+)?Review(?:\*\*)?[ \t]*[:：](?:\*\*)?[ \t]*([^\n]+)$/gim
  let status = null
  let statusCandidate = null
  for (const m of prose.matchAll(statusRe)) {
    const candidate = unwrapInline(m[1])
    if (!candidate || candidate.includes('|') || /[?？]/.test(candidate)) continue
    for (const [pattern, label] of STATUS_RULES) {
      if (pattern.test(candidate)) {
        status = label
        statusCandidate = candidate
        break
      }
    }
    if (status) break
  }
  if (!status) return null

  const reviewerRe = /^[ ]{0,3}(?:[-*][ \t]+)?(?:\*\*)?Reviewer(?:\*\*)?[ \t]*[:：](?:\*\*)?[ \t]*([^\n]+)$/gim
  let hasReviewerLine = false
  let reviewerSlug = null
  let reviewedSha = null
  for (const m of prose.matchAll(reviewerRe)) {
    const cleaned = unwrapInline(m[1])
    if (!cleaned || /^<[^>]+>/.test(cleaned)) continue
    const primary = unwrapInline(cleaned.split(/[（(@·|]/)[0])
    if (!primary || /^<[^>]+>/.test(primary)) continue
    hasReviewerLine = true
    reviewerSlug = mapAgentSlug(cleaned)
    reviewedSha = extractReviewedSha(cleaned)
    break
  }

  if (status === 'review/re-review') {
    if (!hasReviewerLine && !STANDALONE_REREVIEW_RE.test(statusCandidate)) {
      return null
    }
  } else if (!hasReviewerLine) {
    return null
  }

  return {
    status,
    reviewedBy: reviewerSlug ? `reviewed-by/${reviewerSlug}` : null,
    reviewedSha,
  }
}

const CONVENTIONAL_TITLE_RE =
  /^(?:\[[^\]]+\]\s*)?([a-z][a-z0-9-]*)(?:\([^)]*\))?!?\s*(?::\s+|：\s*)\S/i

const SEMVER_TOKEN = 'v?\\d+\\.\\d+\\.\\d+(?:-[0-9a-z.-]+)?(?=$|[\\s:：(（.,;!?—–/-])'
const RELEASE_TITLE_RE = new RegExp(
  `^(?:release(?:\\([^)]*\\))?!?\\s*[:：]|release(?:\\s+|\\/)${SEMVER_TOKEN}|chore\\(release\\)!?\\s*[:：]\\s*(?:(?:(?:cut|bump|prepare|publish|tag|release)(?:\\s+(?:version(?:\\s+to)?|release))?|发版|发布)\\s+)?${SEMVER_TOKEN}|chore\\(merge-main\\)!?\\s*[:：])`,
  'i',
)
const REVERT_TITLE_RE = /^(?:revert(?:\([^)]*\))?!?\s*[:：]|revert\s+["'“‘])/i

function isExcludedTriageTitle(cleanTitle) {
  return RELEASE_TITLE_RE.test(cleanTitle) || REVERT_TITLE_RE.test(cleanTitle)
}

function isReleaseOrBackmergeRef(cleanRef) {
  return (
    /^main$/i.test(cleanRef) ||
    /^(?:(?:chore|hotfix)\/)?release(?:[/-]v?\d+\.\d+\.\d+(?:[./-]|$)|$)/i.test(cleanRef) ||
    /^(?:chore\/)?merge-main(?:[/-]|$)/i.test(cleanRef) ||
    /^revert(?:[/-]|$)/i.test(cleanRef)
  )
}

export function isExcludedTriagePr({ title = '', headRef = '' } = {}) {
  const cleanTitle = String(title || '').trim()
  const cleanRef = String(headRef || '').trim()
  if (isExcludedTriageTitle(cleanTitle)) {
    return true
  }
  if (!isReleaseOrBackmergeRef(cleanRef)) return false
  const titleMatch = CONVENTIONAL_TITLE_RE.exec(cleanTitle)
  if (titleMatch) {
    const rawPrefix = titleMatch[1].toLowerCase()
    const mapped = lookupTypePrefix(rawPrefix)
    if (mapped && rawPrefix !== 'chore') return false
  }
  return true
}

function inferPrTypeLabelFromTitle(title = '') {
  const cleanTitle = String(title || '').trim()
  if (isExcludedTriageTitle(cleanTitle)) return null
  const titleMatch = CONVENTIONAL_TITLE_RE.exec(cleanTitle)
  if (!titleMatch) return null
  return lookupTypePrefix(titleMatch[1])
}

export function inferPrTypeLabel({ title = '', headRef = '' } = {}) {
  if (isExcludedTriagePr({ title, headRef })) return null
  const fromTitle = inferPrTypeLabelFromTitle(title)
  if (fromTitle) return fromTitle
  const cleanRef = String(headRef || '').trim()
  const refMatch = /^([a-z][a-z0-9-]*)\//i.exec(cleanRef)
  if (refMatch) {
    return lookupTypePrefix(refMatch[1])
  }
  return null
}

const AUTO_LABEL_ACTORS = new Set(['github-actions[bot]'])

export function wasLabelAutoApplied(issueEvents = [], labelName = '') {
  const target = String(labelName || '').trim()
  if (!target || !Array.isArray(issueEvents)) return false
  for (let i = issueEvents.length - 1; i >= 0; i -= 1) {
    const ev = issueEvents[i]
    if (ev?.event !== 'labeled' || ev?.label?.name !== target) continue
    return AUTO_LABEL_ACTORS.has(String(ev?.actor?.login || ''))
  }
  return false
}

export function planPrTypeLabelDiff({
  currentLabels = [],
  title = '',
  prevTitle = null,
  headRef = '',
  action = 'opened',
  isTrustedAuthor = false,
  existingTypeAutoApplied = false,
} = {}) {
  const currentSet = new Set(currentLabels)
  const existingTypes = PR_TYPE_LABELS.filter((label) => currentSet.has(label))
  const nextLabel = inferPrTypeLabel({ title, headRef })

  if (action === 'opened') {
    if (existingTypes.length > 0 || !nextLabel) return { toAdd: [], toRemove: [] }
    return { toAdd: [nextLabel], toRemove: [] }
  }

  if (action === 'edited') {
    if (existingTypes.length === 0) {
      return nextLabel ? { toAdd: [nextLabel], toRemove: [] } : { toAdd: [], toRemove: [] }
    }
    if (
      !isTrustedAuthor ||
      !existingTypeAutoApplied ||
      existingTypes.length !== 1 ||
      prevTitle == null ||
      isExcludedTriagePr({ title, headRef }) ||
      isExcludedTriagePr({ title: prevTitle, headRef })
    ) {
      return { toAdd: [], toRemove: [] }
    }
    // Only replace an existing type label on title edit when provenance confirms automation applied
    // it AND both the previous and new titles carry explicit Conventional Commit prefixes (never
    // branch-prefix fallbacks), so manual maintainer labels are never overwritten.
    const prevTitleInferred = inferPrTypeLabelFromTitle(prevTitle)
    const nextTitleInferred = inferPrTypeLabelFromTitle(title)
    if (
      prevTitleInferred &&
      nextTitleInferred &&
      prevTitleInferred === existingTypes[0] &&
      nextTitleInferred !== existingTypes[0]
    ) {
      return { toAdd: [nextTitleInferred], toRemove: [existingTypes[0]] }
    }
  }

  return { toAdd: [], toRemove: [] }
}

function normalizePathString(raw) {
  return String(raw || '').replace(/\\/gu, '/').trim().replace(/^\.\//u, '')
}

function expandEntryPaths(entry) {
  if (typeof entry === 'string') {
    const p = normalizePathString(entry)
    return p ? [p] : []
  }
  const out = []
  const current = normalizePathString(entry?.filename)
  if (current) out.push(current)
  const previous = normalizePathString(entry?.previous_filename)
  if (previous) out.push(previous)
  return out
}

function classifySourcePath(p) {
  if (/^(?:docs\/|(?:[^/]+\/)?README(?:\.[a-zA-Z0-9_-]+)*\.md$|CONTRIBUTING(?:\.[a-zA-Z_-]+)?\.md$|(?:AGENTS|SECURITY_MODEL|CHANGELOG)\.md$|(?:NOTICE|LICENSE)$|\.agents\/skills\/.*\.md$)/u.test(p)) {
    return 'area/docs'
  }
  if (/^(?:ds-bot\/src\/host\/(?:browser\/|browser\.js$|browser-plugins\.js$)|ds-bot\/web-(?:search|fetch)\.js$|browser-plugins\/)/u.test(p)) {
    return 'area/browser'
  }
  if (/^ds-bot\/src\/host\/(?:groups|group-search|mentions|room-message|room-reports)\.js$/u.test(p)) {
    return 'area/group'
  }
  if (/^ds-bot\/src\/host\/(?:memory(?:-[^/]+)?|parts|chat-index|context-(?:messages|pack|runtime)|cold-cache-compactor|search-text)\.js$/u.test(p)) {
    return 'area/memory'
  }
  if (/^(?:\.github\/|scripts\/|ds-bot\/scripts\/|ds-bot\/dev\/|docker\/|docker-compose.*\.ya?ml$|\.dockerignore$|\.oxlintrc|\.editorconfig$|start\.|app\/(?:scripts\/|electron-builder))/u.test(p)) {
    return 'area/build'
  }
  if (/^(?:ds-bot\/src\/(?:client|deep-view|office)\/|mobile\/|link\/|app\/)/u.test(p)) {
    return 'area/client'
  }
  if (/^(?:ds-bot\/(?:index|plugin|code-mode)\.js$|ds-bot\/bin\/|ds-bot\/src\/(?:host|shared)\/|cloud-auth\/|telemetry\/)/u.test(p)) {
    return 'area/host'
  }
  return null
}

function classifyTestPath(p) {
  if (/^(?:mobile|link|app)\//u.test(p)) return 'area/client'
  if (/^(?:cloud-auth|telemetry)\//u.test(p)) return 'area/host'
  if (/^ds-bot\/test\/(?:browser\/|[^/]*(?:browser|web-search|web-fetch))/u.test(p)) return 'area/browser'
  if (/^ds-bot\/test\/[^/]*(?:group|mention|room-)/u.test(p)) return 'area/group'
  if (/^ds-bot\/test\/[^/]*(?:memory|parts|chat-index|context-|compactor)/u.test(p)) return 'area/memory'
  if (/^ds-bot\/test\/(?:ci-workflows|release-milestone|release-auto-fixes|pr-triage-labels|pure-base-sync|issue-housekeeping|start-script|run-node-tests|test-changed|test-files-layout|build-|package|scan|pr-hygiene|repo-invariants|alpha-version)/u.test(p)) {
    return 'area/build'
  }
  if (/^ds-bot\/test\/docs-hygiene/u.test(p)) return 'area/docs'
  if (/^ds-bot\/test\/(?:ui-|composer-slot|style-debt|client-|link-bundle|deep-view|office(?:\.test\.|-(?!skills))|read-page|i18n|avatar-motion|markdown|fold|theme)/u.test(p)) {
    return 'area/client'
  }
  if (/^ds-bot\/test\//u.test(p)) return 'area/host'
  return null
}

export function inferPrAreaLabels(changedFiles = []) {
  const paths = [...new Set((changedFiles || []).flatMap(expandEntryPaths))]
    .filter((p) => !GENERATED_OR_LOCK_RE.test(p))
  if (paths.length === 0) return []

  const nonTestPaths = paths.filter((p) => !TEST_FILE_RE.test(p))
  const testPaths = paths.filter((p) => TEST_FILE_RE.test(p))

  const areas = new Set()
  for (const p of nonTestPaths) {
    const area = classifySourcePath(p)
    if (area) areas.add(area)
  }
  // Fall back to test paths whenever non-test files yield no code area (including test + doc PRs).
  if (![...areas].some((a) => a !== 'area/docs')) {
    for (const p of testPaths) {
      const area = classifyTestPath(p)
      if (area) areas.add(area)
    }
  }

  // Companion doc updates alongside focused code changes shouldn't dilute the PR's code area.
  const codeAreas = [...areas].filter((a) => a !== 'area/docs')
  const selected = codeAreas.length > 0 ? codeAreas : [...areas]
  if (selected.length === 0 || selected.length > 2) return []
  return selected.sort()
}

export function planPrAreaLabelDiff({
  currentLabels = [],
  changedFiles = [],
  title = '',
  headRef = '',
  action = 'opened',
} = {}) {
  if (action !== 'opened') return { toAdd: [], toRemove: [] }
  if (isExcludedTriagePr({ title, headRef })) return { toAdd: [], toRemove: [] }
  const currentSet = new Set(currentLabels)
  if (PR_AREA_LABELS.some((label) => currentSet.has(label))) {
    return { toAdd: [], toRemove: [] }
  }
  return { toAdd: inferPrAreaLabels(changedFiles), toRemove: [] }
}
