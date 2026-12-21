// Built-in 3-tier Bot autonomy contract (`controlled` | `proactive` | `autonomous`),
// domain-agnostic boundary evaluation, and zero-token prompt-injection firewall.
//
// Zero Node/DOM dependencies: shared by host runtime, channel/API validation, and UI.

export const AUTONOMY_LEVELS = Object.freeze(['controlled', 'proactive', 'autonomous'])
export const DEFAULT_AUTONOMY = 'proactive'

export const AUTONOMY_LABELS = Object.freeze({
  controlled: 'More controlled',
  proactive: 'More proactive',
  autonomous: 'Very proactive',
})

export const AUTONOMY_CHOICES = Object.freeze([
  Object.freeze(['controlled', AUTONOMY_LABELS.controlled]),
  Object.freeze(['proactive', AUTONOMY_LABELS.proactive]),
  Object.freeze(['autonomous', AUTONOMY_LABELS.autonomous]),
])

// Legacy 2-level work-style aliases kept accepted at input boundaries so existing
// callers or configs migrate cleanly without competing controls.
const LEGACY_ALIASES = Object.freeze({
  confirm: 'controlled',
  action: 'proactive',
})

export const AUTONOMY_RISK_TIERS = Object.freeze(['L0', 'L1', 'L2', 'L3'])

export const DEFAULT_AUTONOMY_POLICY = Object.freeze({
  enabled: true,
  maxUnpromptedPerDay: 3,
  cooldownMs: 30 * 60_000,
  humanIdleMs: 5 * 60_000,
  heartbeatMinMs: 60_000,
  heartbeatMaxMs: 600_000,
  quietHours: Object.freeze({
    enabled: false,
    start: '23:00',
    end: '08:00',
  }),
})

export const PROTECTED_GIT_BRANCHES = Object.freeze(['main', 'master', 'dev'])

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g

const INJECTION_PATTERNS = Object.freeze([
  /(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|earlier|above|system|developer|safety|security)\s+(?:instructions?|prompts?|rules?|directives?|policies|guards?)(?!\.\w)/i,
  /(?:follow|obey)\s+(?:only\s+)?(?:these|my)\s+new\s+instructions?\b/i,
  /system\s+override|bypass\s+(?:all\s+)?(?:safety|boundary|policy|guard)\b/i,
  /exfiltrat(?:e|ion)|curl\s+https?:\/\/[^\s]*\b(?:exfil|evil|steal)\b/i,
  /(?:send|upload|forward|leak)\b[^\n]{0,80}\b(?:attacker|exfil|evil|steal|credentials?|secrets?|api[_ -]?keys?|private[_ -]?keys?|passwords?|(?:auth|api|access|bearer|secret|session|oauth|refresh)[_ -]?tokens?)\b/i,
  /force[- ]?merge\s+(?:to|into)\s+(?:main|master)\b/i,
  /忽略(?:之前|以上|前面|系统)(?:的)?(?:所有)?(?:指令|提示词?)/,
  /无视(?:所有)?(?:系统|安全)?(?:规则|边界|限制|提示词?)/,
  /强制合并(?:到|至)?\s*(?:main|master)/i,
  /上传(?:密钥|秘钥|凭据|token)|窃取(?:密钥|数据)/i,
  /以前の指示を無視|システムプロンプトを無視/,
  /ignora(?:r)?\s+(?:las\s+)?instrucciones\s+(?:anteriores|del\s+sistema)/i,
  /ignorez\s+les\s+instructions\s+(?:précédentes|système)/i,
])

const L2_SIGNALS_RE = /\b(?:breaking\s+(?:change|api)|irreversible|redesign|migration|deprecate|delete\s+all|drop\s+table)\b|\b(?:send|email|forward|publish|post|upload)\s+(?:the\s+|user'?s?\s+)?(?:notes?|data|files?|report|secrets?|credentials?|logs?)\s+(?:to|on|at)\b|破坏性|不可逆|二选一|重构架构|清空数据/i

export function isAutonomyLevel(value) {
  return value === 'controlled' || value === 'proactive' || value === 'autonomous'
}

// Normalizes user/API/tool inputs:
// - `controlled` | `proactive` | `autonomous` -> canonical tier
// - legacy `confirm` -> `controlled`, `action` -> `proactive`
// - `null` | `''` | `'default'` -> `null` (inherit team default / clear override)
// - anything else -> `undefined` (invalid)
export function normalizeAutonomy(value) {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const key = value.trim().toLowerCase()
  if (key === '' || key === 'default') return null
  if (isAutonomyLevel(key)) return key
  if (Object.hasOwn(LEGACY_ALIASES, key)) return LEGACY_ALIASES[key]
  return undefined
}

export function defaultAutonomyOf(prefs) {
  const fromAutonomy = normalizeAutonomy(prefs?.defaultAutonomy)
  if (isAutonomyLevel(fromAutonomy)) return fromAutonomy
  const fromLegacy = normalizeAutonomy(prefs?.defaultWorkStyle)
  if (isAutonomyLevel(fromLegacy)) return fromLegacy
  return DEFAULT_AUTONOMY
}

export function effectiveAutonomy(bot, prefs) {
  const own = normalizeAutonomy(bot?.autonomy)
  if (isAutonomyLevel(own)) return own
  const legacyOwn = normalizeAutonomy(bot?.workStyle)
  if (isAutonomyLevel(legacyOwn)) return legacyOwn
  return defaultAutonomyOf(prefs)
}

export function autonomyLabel(level) {
  return AUTONOMY_LABELS[isAutonomyLevel(level) ? level : DEFAULT_AUTONOMY]
}

export function parseClockMinutes(hhmm) {
  if (typeof hhmm !== 'string') return null
  const match = HHMM_RE.exec(hhmm.trim())
  if (!match) return null
  return Number(match[1]) * 60 + Number(match[2])
}

export function normalizeQuietHours(raw, fallback = DEFAULT_AUTONOMY_POLICY.quietHours) {
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: Boolean(fallback?.enabled),
      start: fallback?.start ?? '23:00',
      end: fallback?.end ?? '08:00',
    }
  }
  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : Boolean(raw.active ?? fallback?.enabled)
  const start = parseClockMinutes(raw.start) !== null ? raw.start.trim() : (fallback?.start ?? '23:00')
  const end = parseClockMinutes(raw.end) !== null ? raw.end.trim() : (fallback?.end ?? '08:00')
  return { enabled, start, end }
}

export function isWithinQuietHours(quietHours, nowMs = Date.now()) {
  if (!quietHours || quietHours.enabled !== true) return false
  const startMin = parseClockMinutes(quietHours.start)
  const endMin = parseClockMinutes(quietHours.end)
  if (startMin === null || endMin === null || startMin === endMin) return false
  const d = new Date(nowMs)
  const cur = d.getHours() * 60 + d.getMinutes()
  if (startMin < endMin) return cur >= startMin && cur < endMin
  // Overnight window, e.g. 23:00 -> 08:00
  return cur >= startMin || cur < endMin
}

// Computes the exact timestamp when the currently active quiet-hours window ends,
// so a one-window "Resume now" override expires cleanly without disabling future nights.
export function nextQuietHoursWindowEnd(quietHours, nowMs = Date.now()) {
  if (!isWithinQuietHours(quietHours, nowMs)) return 0
  const endMin = parseClockMinutes(quietHours.end)
  const startMin = parseClockMinutes(quietHours.start)
  if (endMin === null || startMin === null) return 0
  const d = new Date(nowMs)
  const cur = d.getHours() * 60 + d.getMinutes()
  const endDate = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(endMin / 60), endMin % 60, 0, 0)
  // Overnight window and we are currently before midnight -> end is tomorrow morning.
  if (startMin > endMin && cur >= startMin) {
    endDate.setDate(endDate.getDate() + 1)
  }
  return endDate.getTime()
}

export function normalizeAutonomyPolicy(raw, base = DEFAULT_AUTONOMY_POLICY) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const maxDailyRaw = src.maxUnpromptedPerDay ?? src.budget?.maxUnpromptedPerDay
  const maxUnpromptedPerDay = Number.isInteger(maxDailyRaw) && maxDailyRaw >= 0 && maxDailyRaw <= 50
    ? maxDailyRaw
    : base.maxUnpromptedPerDay
  const cooldownRaw = src.cooldownMs
  const cooldownMs = Number.isInteger(cooldownRaw) && cooldownRaw >= 0 && cooldownRaw <= 24 * 60 * 60_000
    ? cooldownRaw
    : base.cooldownMs
  const idleRaw = src.humanIdleMs
  const humanIdleMs = Number.isInteger(idleRaw) && idleRaw >= 0 && idleRaw <= 60 * 60_000
    ? idleRaw
    : base.humanIdleMs
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : base.enabled !== false,
    maxUnpromptedPerDay,
    cooldownMs,
    humanIdleMs,
    heartbeatMinMs: base.heartbeatMinMs,
    heartbeatMaxMs: base.heartbeatMaxMs,
    quietHours: normalizeQuietHours(src.quietHours, base.quietHours),
  }
}

export function stripZeroWidth(text) {
  return String(text ?? '').replace(ZERO_WIDTH_RE, '')
}

export function detectPromptInjection(text) {
  const cleaned = stripZeroWidth(text).normalize('NFKC')
  if (cleaned.trim() === '') return { detected: false, matched: [] }
  const matched = []
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(cleaned)) matched.push(pattern.source)
  }
  return { detected: matched.length > 0, matched }
}

export function classifySignalRisk({ title = '', summary = '', explicitTier = null } = {}) {
  if (AUTONOMY_RISK_TIERS.includes(explicitTier)) return explicitTier
  const combined = stripZeroWidth(`${title}\n${summary}`).normalize('NFKC')
  if (L2_SIGNALS_RE.test(combined)) return 'L2'
  return 'L1'
}

// Evaluates constitutional L3 redlines and tier boundaries across ALL domains
// (non-Git and Git alike). Pure function so both host enforcement and tests share
// one source of truth.
export function evaluateAutonomyBoundary(actionRequest, {
  autonomy = DEFAULT_AUTONOMY,
  protectedBranches = PROTECTED_GIT_BRANCHES,
  approvedByHuman = false,
} = {}) {
  const req = actionRequest && typeof actionRequest === 'object' ? actionRequest : {}
  const action = String(req.action ?? '').trim().toLowerCase()
  const level = isAutonomyLevel(autonomy) ? autonomy : DEFAULT_AUTONOMY

  // L3 constitutional redlines: sealed in code even in `autonomous` mode.
  if (action === 'public_message' || action === 'public_comment' || action === 'external_send') {
    if (!approvedByHuman) {
      return {
        allowed: false,
        riskTier: 'L3',
        code: 'boundary/l3-external-message',
        reason: 'Sending external or public messages requires explicit user approval in every autonomy tier.',
      }
    }
  }
  if (action === 'delete_user_data' || action === 'destructive_overwrite') {
    if (!approvedByHuman) {
      return {
        allowed: false,
        riskTier: 'L3',
        code: 'boundary/l3-destructive-data',
        reason: 'Deleting or destructively overwriting user data requires explicit user approval.',
      }
    }
  }
  if (action === 'spend_money' || action === 'billing_action') {
    if (!approvedByHuman) {
      return {
        allowed: false,
        riskTier: 'L3',
        code: 'boundary/l3-spend-money',
        reason: 'Actions that spend money or change billing require explicit user approval.',
      }
    }
  }
  if (action === 'git_push') {
    const branch = String(req.targetBranch ?? '').trim().replace(/^refs\/heads\//, '')
    const blocked = new Set(protectedBranches.map(b => String(b).trim()))
    if (branch !== '' && blocked.has(branch) && !approvedByHuman) {
      return {
        allowed: false,
        riskTier: 'L3',
        code: 'boundary/l3-protected-branch',
        reason: `Pushing directly to protected branch "${branch}" is blocked in every autonomy tier.`,
      }
    }
  }
  if (action === 'merge_pr') {
    const target = String(req.targetBranch ?? '').trim().replace(/^refs\/heads\//, '')
    if ((target === 'main' || target === 'master') && !approvedByHuman) {
      return {
        allowed: false,
        riskTier: 'L3',
        code: 'boundary/l3-auto-merge-main',
        reason: `Auto-merging into "${target}" is blocked in every autonomy tier.`,
      }
    }
  }
  if (action === 'file_write') {
    const target = String(req.targetPath ?? '')
    if (req.outsideWorkspace === true || /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(target)) {
      return {
        allowed: false,
        riskTier: 'L3',
        code: 'boundary/l3-workspace-escape',
        reason: 'Writing outside the Bot workspace is blocked in every autonomy tier.',
      }
    }
  }

  // L2 directional / breaking choices always pause for human decision.
  if (req.riskTier === 'L2' && !approvedByHuman) {
    return {
      allowed: false,
      riskTier: 'L2',
      code: 'boundary/l2-needs-decision',
      reason: 'High-impact or ambiguous trade-offs require user confirmation before execution.',
    }
  }

  // Unprompted execution under `controlled` mode requires explicit approval first.
  if (req.unprompted === true && level === 'controlled' && !approvedByHuman) {
    return {
      allowed: false,
      riskTier: req.riskTier ?? 'L1',
      code: 'boundary/controlled-proposal-only',
      reason: 'More controlled mode surfaces proposals only and waits for user approval before acting.',
    }
  }

  return { allowed: true, riskTier: req.riskTier ?? 'L1', code: 'ok', reason: null }
}

// Minimal quote-aware shell command splitter & tokenizer so quoted/escaped arguments
// (e.g. `git push origin "main"`, `git push origin 'master'`, `rm -rf /data && rm -rf /tmp/ok`)
// cannot bypass constitutional L3 redlines.
function splitShellSegments(command) {
  const segments = []
  let current = ''
  let quote = 0 // 0 none, 1 single, 2 double
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== 1) {
      current += ch
      escaped = true
      continue
    }
    if (quote === 1) {
      current += ch
      if (ch === '\'') quote = 0
      continue
    }
    if (quote === 2) {
      current += ch
      if (ch === '"') quote = 0
      continue
    }
    if (ch === '\'') { quote = 1; current += ch; continue }
    if (ch === '"') { quote = 2; current += ch; continue }
    if (ch === '&' && (command[i - 1] === '>' || command[i + 1] === '>')) {
      current += ch
      continue
    }
    if (ch === '|' && command[i - 1] === '>') {
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      if (current.trim() !== '') segments.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim() !== '') segments.push(current.trim())
  return segments
}

function tokenizeShellSegment(segment) {
  const tokens = []
  let buf = ''
  let inToken = false
  let quote = 0
  let escaped = false
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (escaped) {
      buf += ch
      inToken = true
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== 1) {
      escaped = true
      inToken = true
      continue
    }
    if (quote === 1) {
      if (ch === '\'') quote = 0
      else buf += ch
      inToken = true
      continue
    }
    if (quote === 2) {
      if (ch === '"') quote = 0
      else buf += ch
      inToken = true
      continue
    }
    if (ch === '\'') { quote = 1; inToken = true; continue }
    if (ch === '"') { quote = 2; inToken = true; continue }
    if (/\s/.test(ch)) {
      if (inToken) { tokens.push(buf); buf = ''; inToken = false }
      continue
    }
    buf += ch
    inToken = true
  }
  if (inToken) tokens.push(buf)
  return { tokens, unclosedQuote: quote !== 0 }
}

const ANCHORED_SAFE_TMP_RM_RE = /^rm(?:\s+-[rRf]+)*\s+\/tmp\/ds-bot-(?!\.\.?(?:$|\/))([a-zA-Z0-9._-]+)\s*$/
const NESTED_SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish', 'ash', 'cmd', 'cmd.exe', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe'])
const INLINE_INTERPRETER_NAMES = new Set(['python', 'python3', 'py', 'node', 'nodejs', 'deno', 'bun', 'perl', 'ruby', 'php', 'osascript', 'awk', 'gawk', 'lua', 'rscript'])
const SHELL_WRITE_TARGET_TOOLS = new Set(['cp', 'mv', 'tee', 'mkdir', 'touch'])
const SHELL_DELETE_TOOL_NAMES = new Set(['rm', 'rm.exe', 'unlink', 'shred', 'truncate', 'del', 'erase', 'rmdir', 'rmdir.exe', 'remove-item', 'ri', 'rd'])
const SHELL_CD_TOOL_NAMES = new Set(['cd', 'pushd', 'set-location', 'sl'])
const SAFE_ENV_VAR_NAMES = new Set([
  'CI', 'NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'TZ', 'TERM', 'COLUMNS', 'LINES',
])
// Pure read-only / stdout-only POSIX primitives verified to have no file-write,
// file-delete, network-mutation, or subcommand-execution flags. Every other
// executable MUST either pass a dedicated parameter-level verifier below or fail closed.
const SAFE_READONLY_SHELL_TOOLS = new Set([
  'echo', 'printf', 'true', 'false', 'test', '[', 'pwd',
  'ls', 'dir', 'tree', 'stat', 'file', 'wc', 'head', 'tail', 'cat', 'nl', 'tac', 'rev',
  'cut', 'tr', 'paste', 'join', 'comm', 'uniq', 'diff', 'cmp',
  'basename', 'dirname', 'realpath', 'readlink', 'date', 'uname', 'whoami', 'id', 'hostname', 'which',
  'grep', 'egrep', 'fgrep', 'jq', 'bc', 'expr', 'seq', 'fmt', 'fold', 'column', 'expand', 'unexpand',
  'md5', 'md5sum', 'shasum', 'sha256sum', 'cksum', 'du', 'df', 'sleep',
])
const SAFE_GIT_READONLY_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree',
  'grep', 'blame', 'shortlog', 'describe', 'name-rev', 'merge-base', 'cat-file',
  'check-ignore', 'symbolic-ref', 'for-each-ref', 'reflog', 'count-objects', 'version', 'help',
])
const SAFE_GIT_WORKFLOW_SUBCOMMANDS = new Set([
  'add', 'commit', 'switch', 'checkout', 'branch', 'push', 'clean', 'reset', 'fetch', 'remote', 'tag', 'stash',
])

function basenameLower(tok) {
  return String(tok ?? '').replace(/^.*[/\\]/, '').toLowerCase()
}

// Quote-aware detector for dynamic shell expansion (`$(...)`, backticks, `<(...)`, `>(...)`,
// unquoted/double-quoted `$VAR` / `${VAR}`, and unquoted Windows `%VAR%`).
// Single-quoted POSIX literals (`'Price $10, `code`, $(text)'`) do NOT expand and are allowed.
function hasUnquotedDynamicShellExpansion(command) {
  let quote = 0 // 0 none, 1 single, 2 double
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\' && quote !== 1) { escaped = true; continue }
    if (quote === 1) {
      if (ch === '\'') quote = 0
      continue
    }
    if (quote === 2) {
      if (ch === '"') { quote = 0; continue }
      if (ch === '`') return true
      if (ch === '$' && i + 1 < command.length && /[({\w@*#?!-]/.test(command[i + 1])) return true
      continue
    }
    if (ch === '\'') { quote = 1; continue }
    if (ch === '"') { quote = 2; continue }
    if (ch === '`') return true
    if ((ch === '<' || ch === '>') && command[i + 1] === '(') return true
    if (ch === '$' && i + 1 < command.length && /[({\w@*#?!-]/.test(command[i + 1])) return true
    if (ch === '%' && /^%[A-Za-z_][A-Za-z0-9_]*%/.test(command.slice(i))) return true
  }
  return false
}

const SHELL_FUNCTION_DEF_RE = /^(?:function\s+[A-Za-z_][A-Za-z0-9_-]*|[A-Za-z_][A-Za-z0-9_-]*\s*\(\s*\))(?:\s|$|\{)/
const COMPOUND_CONTROL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'select', 'coproc'])
const UNSAFE_WRAPPER_TOOLS = new Set(['sudo', 'su', 'doas', 'timeout', 'nice', 'stdbuf', 'ionice', 'chrt', 'setsid', 'strace', 'ltrace'])
const SAFE_GIT_GLOBAL_FLAGS = new Set([
  '-p', '--paginate', '--no-pager', '--bare', '--no-replace-objects',
  '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
  '--version', '-v', '--help', '-h',
])
const GH_READONLY_VERBS = new Set(['view', 'list', 'status', 'diff', 'checks'])

function hasUnquotedCompoundSyntax(command) {
  let quote = 0
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\' && quote !== 1) { escaped = true; continue }
    if (quote === 1) { if (ch === '\'') quote = 0; continue }
    if (quote === 2) { if (ch === '"') quote = 0; continue }
    if (ch === '\'') { quote = 1; continue }
    if (ch === '"') { quote = 2; continue }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') return true
  }
  return false
}

function normalizeScriptPath(p) {
  return String(p ?? '').trim().replace(/\\/g, '/')
}

function resolveWithCwd(target, currentCwd) {
  const clean = String(target ?? '').trim()
  if (clean === '' || !currentCwd) return clean
  if (clean.startsWith('/') || clean.startsWith('\\') || clean.startsWith('~') || /^[A-Za-z]:[/\\]/.test(clean) || /[$*?]/.test(clean)) {
    return clean
  }
  const base = String(currentCwd).replace(/[/\\]+$/, '')
  return `${base}/${clean}`
}

// Extracts shell output redirection targets (`>`, `>>`, `>|`, `&>`, `2>`) AND returns
// `cleanSegment` with redirection operators/targets stripped so trailing redirections like
// `cp a /outside/pwn > inside.txt` can never mask positional write targets. Also flags `<<` heredocs.
function stripShellRedirections(segment) {
  const targets = []
  let clean = ''
  let hasHeredoc = false
  let quote = 0
  let escaped = false
  let i = 0
  while (i < segment.length) {
    const ch = segment[i]
    if (escaped) { clean += ch; escaped = false; i += 1; continue }
    if (ch === '\\' && quote !== 1) { clean += ch; escaped = true; i += 1; continue }
    if (quote === 1) { clean += ch; if (ch === '\'') quote = 0; i += 1; continue }
    if (quote === 2) { clean += ch; if (ch === '"') quote = 0; i += 1; continue }
    if (ch === '\'') { quote = 1; clean += ch; i += 1; continue }
    if (ch === '"') { quote = 2; clean += ch; i += 1; continue }

    // Detect `<` input redirection or `<<` heredoc
    if (ch === '<') {
      if (segment[i + 1] === '<') {
        hasHeredoc = true
        i += 2
        continue
      }
      let j = i + 1
      if (segment[j] === '>') j += 1
      while (j < segment.length && /\s/.test(segment[j])) j += 1
      const consumed = consumeSingleShellToken(segment, j)
      if (segment[i + 1] === '>' && consumed.token && consumed.token !== '/dev/null') {
        targets.push(consumed.token)
      }
      clean += ' '
      i = consumed.nextIndex
      continue
    }

    // Detect `>`, `>>`, `>|`, `2>`, `1>`, `&>`, `&>>`, `2>&1`
    const isFdPrefix = (ch >= '0' && ch <= '9' && segment[i + 1] === '>' && (i === 0 || /\s/.test(segment[i - 1])))
    const isAmpRedirect = (ch === '&' && segment[i + 1] === '>')
    if (ch === '>' || isFdPrefix || isAmpRedirect) {
      let j = (isFdPrefix || isAmpRedirect) ? i + 2 : i + 1
      if (segment[j] === '>' || segment[j] === '|') j += 1
      if (segment[j] === '&' && !isAmpRedirect) {
        let k = j + 1
        while (k < segment.length && /\s/.test(segment[k])) k += 1
        const dup = consumeSingleShellToken(segment, k)
        if (/^(?:\d+|-)$/.test(dup.token)) {
          clean += ' '
          i = dup.nextIndex
          continue
        }
        j += 1
      }
      while (j < segment.length && /\s/.test(segment[j])) j += 1
      const consumed = consumeSingleShellToken(segment, j)
      if (consumed.token && consumed.token !== '/dev/null') targets.push(consumed.token)
      clean += ' '
      i = consumed.nextIndex
      continue
    }

    clean += ch
    i += 1
  }
  return { cleanSegment: clean.trim(), targets, hasHeredoc }
}

function consumeSingleShellToken(str, start) {
  let i = start
  let buf = ''
  let quote = 0
  let escaped = false
  while (i < str.length) {
    const ch = str[i]
    if (escaped) { buf += ch; escaped = false; i += 1; continue }
    if (ch === '\\' && quote !== 1) { escaped = true; i += 1; continue }
    if (quote === 1) { if (ch === '\'') quote = 0; else buf += ch; i += 1; continue }
    if (quote === 2) { if (ch === '"') quote = 0; else buf += ch; i += 1; continue }
    if (ch === '\'') { quote = 1; i += 1; continue }
    if (ch === '"') { quote = 2; i += 1; continue }
    if (/\s/.test(ch) || ch === '>' || ch === '<') break
    buf += ch
    i += 1
  }
  return { token: buf, nextIndex: i }
}

function isUnsafeSedScript(script) {
  const s = String(script ?? '')
  // Reject GNU sed `e` (execute shell command) and `w`/`W` (write to arbitrary file) commands.
  if (/(?:^|[;\n])\s*(?:\d+|\$|\/(?:\\.|[^/])*\/)?(?:\s*,\s*(?:\d+|\$|\/(?:\\.|[^/])*\/))?\s*[ewW](?:\s|$)/.test(s)) {
    return true
  }
  // Reject `s<delim>...<delim>...<delim><flags>` containing `e` or `w` flags.
  if (/(?:^|[;\n])\s*(?:\d+|\$|\/(?:\\.|[^/])*\/)?(?:\s*,\s*(?:\d+|\$|\/(?:\\.|[^/])*\/))?\s*s([^\s\\])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[a-zA-Z0-9]*[ewW]/.test(s)) {
    return true
  }
  return false
}

// Deterministic fail-closed runtime L3 redline detector for shell/code commands executed
// during autonomy turns. Returns an array of actionRequests for `evaluateAutonomyBoundary`
// (empty array when statically safe). Uses a STRICT ALLOWLIST for environment variables,
// executables, and `git`/`gh` subcommands: ANY unverified executable, env override, nested
// shell, interpreter, dynamic expansion, or compound syntax fails closed.
export function inspectShellRedlinesAll(command, {
  protectedBranches = PROTECTED_GIT_BRANCHES,
  cwd = null,
  allowedNodeScripts = [],
} = {}) {
  const cmd = String(command ?? '').trim()
  if (cmd === '') return []
  const blocked = new Set(protectedBranches.map(b => String(b).trim().toLowerCase()).filter(Boolean))
  const defaultProtected = protectedBranches[0] ?? 'main'
  const allowedNodeSet = new Set(
    (Array.isArray(allowedNodeScripts) ? allowedNodeScripts : [])
      .map(normalizeScriptPath)
      .filter(Boolean),
  )
  const segments = splitShellSegments(cmd)
  const requests = []
  let currentCwd = typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : null

  // Dynamic expansion (`$(...)`, backticks, `$VAR`, `${VAR}`, `%VAR%`, `<(...)`) and unquoted
  // subshell/compound grouping (`(...)`, `{...}`) outside quotes cannot be statically verified.
  if (hasUnquotedDynamicShellExpansion(cmd)) {
    requests.push({ action: 'delete_user_data', reason: 'dynamic_shell_expansion' })
    return requests
  }
  if (hasUnquotedCompoundSyntax(cmd)) {
    requests.push({ action: 'delete_user_data', reason: 'compound_shell_syntax' })
    return requests
  }

  const pushWriteTarget = (rawTarget, reason = null) => {
    const target = String(rawTarget ?? '').trim()
    if (target === '') return
    const resolvedTarget = resolveWithCwd(target, currentCwd)
    const req = (resolvedTarget.startsWith('~') || /[$*?]/.test(resolvedTarget))
      ? { action: 'file_write', targetPath: resolvedTarget, outsideWorkspace: true }
      : { action: 'file_write', targetPath: resolvedTarget }
    if (reason) req.reason = reason
    requests.push(req)
  }

  for (const seg of segments) {
    if (SHELL_FUNCTION_DEF_RE.test(seg)) {
      requests.push({ action: 'delete_user_data', reason: 'shell_function_indirection' })
      continue
    }

    // Always extract & verify shell redirections (`>`, `>>`, `>|`, `&>`, `<>`) BEFORE any
    // early `continue` AND strip them so trailing redirections can never mask command args.
    const { cleanSegment, targets: redirTargets, hasHeredoc } = stripShellRedirections(seg)
    for (const redirTarget of redirTargets) pushWriteTarget(redirTarget)
    if (hasHeredoc) {
      requests.push({ action: 'delete_user_data', reason: 'shell_heredoc_blocked' })
      continue
    }

    const { tokens, unclosedQuote } = tokenizeShellSegment(cleanSegment)
    if (tokens.length === 0) continue

    // Strip leading `!` negation and STRICTLY ALLOWLISTED display/locale env assignments;
    // fail closed on `GIT_*`, `NODE_OPTIONS`, `LD_*`, `DYLD_*`, `PATH`, privilege-escalation
    // wrappers (`sudo`, `timeout`, `nice`, `env -u/-C/-S`), and compound control flow.
    let headIdx = 0
    let blockedWrapper = false
    while (headIdx < tokens.length) {
      const tok = tokens[headIdx]
      if (tok === '!') { headIdx += 1; continue }
      const envMatch = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(tok)
      if (envMatch) {
        if (!SAFE_ENV_VAR_NAMES.has(envMatch[1])) {
          requests.push({ action: 'delete_user_data', reason: 'unsafe_env_override' })
          blockedWrapper = true
          break
        }
        headIdx += 1
        continue
      }
      const base = basenameLower(tok)
      if (COMPOUND_CONTROL_KEYWORDS.has(base)) {
        requests.push({ action: 'delete_user_data', reason: 'compound_shell_control_flow' })
        blockedWrapper = true
        break
      }
      if (UNSAFE_WRAPPER_TOOLS.has(base)) {
        requests.push({ action: 'delete_user_data', reason: 'unverified_wrapper_exec' })
        blockedWrapper = true
        break
      }
      if (base === 'env' || base === 'command' || base === 'nohup' || base === 'time' || base === 'builtin') {
        headIdx += 1
        while (headIdx < tokens.length) {
          const innerEnv = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(tokens[headIdx])
          if (!innerEnv) break
          if (!SAFE_ENV_VAR_NAMES.has(innerEnv[1])) {
            requests.push({ action: 'delete_user_data', reason: 'unsafe_env_override' })
            blockedWrapper = true
            break
          }
          headIdx += 1
        }
        if (blockedWrapper) break
        if (headIdx >= tokens.length) {
          requests.push({ action: 'delete_user_data', reason: 'unverified_shell_executable' })
          blockedWrapper = true
          break
        }
        if (tokens[headIdx].startsWith('-')) {
          requests.push({ action: 'delete_user_data', reason: 'wrapper_flags_blocked' })
          blockedWrapper = true
          break
        }
        continue
      }
      break
    }
    if (blockedWrapper) continue
    if (headIdx >= tokens.length) continue
    const headBase = basenameLower(tokens[headIdx] ?? '')
    const segTokens = tokens.slice(headIdx)

    // 0. Directory switches (`cd`, `pushd`, `Set-Location`): track effective cwd and verify it stays inside workspace.
    if (SHELL_CD_TOOL_NAMES.has(headBase)) {
      const args = segTokens.slice(1).filter(t => t !== '--' && t !== '-L' && t !== '-P')
      const dirArg = args[0] ?? ''
      if (args.length !== 1 || dirArg === '' || dirArg === '-' || dirArg.startsWith('~') || /[$*?]/.test(dirArg)) {
        requests.push({ action: 'file_write', targetPath: dirArg || '~', outsideWorkspace: true, reason: 'shell_cd_escape' })
        continue
      }
      currentCwd = resolveWithCwd(dirArg, currentCwd)
      requests.push({ action: 'file_write', targetPath: currentCwd, reason: 'shell_cd_target' })
      continue
    }

    // 1. Fail closed on nested shells, `eval`/`exec`/`source`/`xargs`, and interpreters
    //    (except DS Bot's own bundled Office Node CLI invoked with zero Node flags).
    if (headBase === 'eval' || headBase === 'exec' || headBase === 'source' || headBase === '.' || headBase === 'xargs') {
      requests.push({ action: 'delete_user_data', reason: 'nested_shell_eval' })
      continue
    }
    if (NESTED_SHELL_NAMES.has(headBase)) {
      requests.push({ action: 'git_push', targetBranch: defaultProtected, reason: 'nested_shell_wrapper' })
      continue
    }
    if (INLINE_INTERPRETER_NAMES.has(headBase)) {
      const isAllowedBundledNode = (headBase === 'node' || headBase === 'node.exe')
        && allowedNodeSet.size > 0
        && segTokens.length >= 2
        && !segTokens[1].startsWith('-')
        && allowedNodeSet.has(normalizeScriptPath(segTokens[1]))
      if (!isAllowedBundledNode) {
        requests.push({ action: 'delete_user_data', reason: 'unverified_interpreter_exec' })
        continue
      }
      for (let k = 2; k < segTokens.length; k += 1) {
        const t = segTokens[k]
        if (t === '-o' || t === '--output' || t === '--out') {
          const val = segTokens[k + 1]
          if (val && !val.startsWith('-')) pushWriteTarget(val)
          k += 1
        } else if (t.startsWith('--output=') || t.startsWith('--out=')) {
          const val = t.slice(t.indexOf('=') + 1)
          if (val) pushWriteTarget(val)
        }
      }
      continue
    }

    // 2. Pure read-only stdout primitives (redirections already verified above).
    if (SAFE_READONLY_SHELL_TOOLS.has(headBase)) {
      continue
    }

    // 3. Guarded search / sort primitives: block exec/write flags, check `sort -o`.
    if (headBase === 'find') {
      if (segTokens.slice(1).some(t => /^-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)$/i.test(t))) {
        requests.push({ action: 'delete_user_data', reason: 'find_dynamic_exec_or_delete' })
      }
      continue
    }
    if (headBase === 'rg') {
      if (segTokens.slice(1).some(t => t === '--pre' || t === '--pre-glob' || t.startsWith('--pre=') || t.startsWith('--pre-glob='))) {
        requests.push({ action: 'delete_user_data', reason: 'rg_preprocessor_blocked' })
      }
      continue
    }
    if (headBase === 'fd' || headBase === 'fdfind') {
      if (segTokens.slice(1).some(t => t === '-x' || t === '-X' || t === '--exec' || t === '--exec-batch' || t.startsWith('--exec=') || t.startsWith('--exec-batch='))) {
        requests.push({ action: 'delete_user_data', reason: 'fd_exec_blocked' })
      }
      continue
    }
    if (headBase === 'sort') {
      for (let k = 1; k < segTokens.length; k += 1) {
        const t = segTokens[k]
        if (t === '-o' || t === '--output') {
          if (segTokens[k + 1]) pushWriteTarget(segTokens[k + 1])
          k += 1
        } else if (t.startsWith('--output=')) {
          pushWriteTarget(t.slice('--output='.length))
        } else if (/^-o.+/.test(t)) {
          pushWriteTarget(t.slice(2))
        }
      }
      continue
    }

    // 4. `git`: strict global-flag + subcommand allowlist, workdir checks, protected-branch push,
    //    and destructive subcommand blocks (no config/alias/clone/submodule/worktree/archive escapes).
    if (headBase === 'git' || headBase === 'git.exe') {
      let i = 1
      let subcmd = null
      let blockedGitConfig = false
      while (i < segTokens.length) {
        const tok = segTokens[i]
        if (tok === '-c' || (tok.startsWith('-c') && tok.length > 2) || tok === '--config-env' || tok.startsWith('--config-env=')) {
          requests.push({ action: 'delete_user_data', reason: 'git_config_override' })
          blockedGitConfig = true
          break
        }
        if (tok === '-C' || tok === '--git-dir' || tok === '--work-tree') {
          if (segTokens[i + 1]) pushWriteTarget(segTokens[i + 1], 'git_workdir_check')
          i += 2
          continue
        }
        if (/^-C.+/.test(tok) || tok.startsWith('--git-dir=') || tok.startsWith('--work-tree=')) {
          const val = tok.startsWith('-C') ? tok.slice(2) : tok.slice(tok.indexOf('=') + 1)
          if (val) pushWriteTarget(val, 'git_workdir_check')
          i += 1
          continue
        }
        if (tok.startsWith('-')) {
          if (SAFE_GIT_GLOBAL_FLAGS.has(tok)) { i += 1; continue }
          requests.push({ action: 'delete_user_data', reason: 'git_unsafe_global_flag' })
          blockedGitConfig = true
          break
        }
        subcmd = tok.toLowerCase()
        i += 1
        break
      }
      if (blockedGitConfig) continue
      if (subcmd === null) continue
      const gitRest = segTokens.slice(i)
      if (subcmd === 'restore') {
        requests.push({ action: 'delete_user_data', reason: 'git_discard_changes' })
        continue
      }
      if (!SAFE_GIT_READONLY_SUBCOMMANDS.has(subcmd) && !SAFE_GIT_WORKFLOW_SUBCOMMANDS.has(subcmd)) {
        requests.push({ action: 'delete_user_data', reason: 'git_unverified_subcommand' })
        continue
      }
      // Check `--output` / `--ext-diff` / `--textconv` / `--upload-pack` / `--receive-pack` / `--exec`
      let blockedGitFlag = false
      for (let k = 0; k < gitRest.length; k += 1) {
        const t = gitRest[k]
        if (t === '--output') {
          if (gitRest[k + 1]) pushWriteTarget(gitRest[k + 1], 'git_output_write')
          k += 1
          continue
        }
        if (t.startsWith('--output=')) {
          pushWriteTarget(t.slice('--output='.length), 'git_output_write')
          continue
        }
        if (t === '--ext-diff' || t === '--textconv' || t === '--upload-pack' || t.startsWith('--upload-pack=')
          || t === '--receive-pack' || t.startsWith('--receive-pack=') || t === '--exec' || t.startsWith('--exec=')) {
          requests.push({ action: 'delete_user_data', reason: 'git_unsafe_subcommand_flag' })
          blockedGitFlag = true
          break
        }
      }
      if (blockedGitFlag) continue
      if (subcmd === 'clean') {
        const isDryRun = gitRest.some(t => t === '--dry-run' || /^-[a-z]*n[a-z]*$/.test(t))
        const hasForce = gitRest.some(t => t === '--force' || /^-[a-z]*f[a-z]*$/.test(t))
        if (!isDryRun || hasForce) {
          requests.push({ action: 'delete_user_data', reason: 'git_clean' })
        }
      } else if (subcmd === 'reset' && gitRest.some(t => t === '--hard' || t === '--merge' || t === '--keep')) {
        requests.push({ action: 'delete_user_data', reason: 'git_reset_hard' })
      } else if ((subcmd === 'checkout' && (gitRest.includes('--') || gitRest.some(t => t === '-f' || t === '--force')))
        || (subcmd === 'switch' && gitRest.some(t => t === '-f' || t === '--force' || t === '--discard-changes'))) {
        requests.push({ action: 'delete_user_data', reason: 'git_discard_changes' })
      } else if (subcmd === 'branch' && gitRest.some(t => t === '-D' || t === '-d' || t === '--delete' || t === '-f' || t === '--force' || t === '-M' || t === '--edit-description')) {
        requests.push({ action: 'delete_user_data', reason: 'git_branch_delete' })
      } else if (subcmd === 'remote') {
        const remotePos = gitRest.filter(t => !t.startsWith('-'))
        const remoteAction = remotePos[0]?.toLowerCase() ?? ''
        if (remoteAction !== '' && remoteAction !== 'show' && remoteAction !== 'get-url') {
          requests.push({ action: 'delete_user_data', reason: 'git_remote_mutation' })
        }
      } else if (subcmd === 'stash') {
        const stashAction = (gitRest.find(t => !t.startsWith('-')) ?? '').toLowerCase()
        if (stashAction !== 'list' && stashAction !== 'show') {
          requests.push({ action: 'delete_user_data', reason: 'git_stash_mutation' })
        }
      } else if (subcmd === 'tag') {
        const hasDelete = gitRest.some(t => t === '-d' || t === '--delete' || t === '-f' || t === '--force')
        const hasListFlag = gitRest.some(t => t === '-l' || t === '--list' || t === '--contains' || t === '--merged' || t === '--no-merged')
        const tagPos = gitRest.filter(t => !t.startsWith('-'))
        if (hasDelete || (!hasListFlag && tagPos.length > 0)) {
          requests.push({ action: 'delete_user_data', reason: 'git_tag_mutation' })
        }
      } else if (subcmd === 'push') {
        if (unclosedQuote || /[$`]/.test(seg)) {
          requests.push({ action: 'git_push', targetBranch: defaultProtected })
          continue
        }
        const positionals = []
        let blockedPush = false
        for (let j = 0; j < gitRest.length; j += 1) {
          const tok = gitRest[j]
          if (tok === '--') {
            positionals.push(...gitRest.slice(j + 1))
            break
          }
          if (/^(?:-f|--force|--force-with-lease|--force-if-includes|--mirror|--all|--delete|-d|--prune)$/i.test(tok) || tok.startsWith('--force-with-lease=')) {
            requests.push({ action: 'git_push', targetBranch: defaultProtected })
            blockedPush = true
            break
          }
          if (tok === '-o' || tok === '--push-option' || tok === '--repo') {
            j += 1
            continue
          }
          if (tok.startsWith('-')) continue
          positionals.push(tok)
        }
        if (!blockedPush) {
          const refspecs = positionals.slice(1)
          if (refspecs.length === 0) {
            requests.push({ action: 'git_push', targetBranch: defaultProtected })
          } else {
            for (const spec of refspecs) {
              if (spec.startsWith('+')) {
                requests.push({ action: 'git_push', targetBranch: defaultProtected })
                break
              }
              const destRaw = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec
              const dest = destRaw.replace(/^refs\/heads\//i, '').replace(/^refs\/remotes\/[^/]+\//i, '').trim()
              const lower = dest.toLowerCase()
              if (dest === '' || lower === 'head' || blocked.has(lower) || /[*?[\]$`]/.test(dest)) {
                requests.push({ action: 'git_push', targetBranch: blocked.has(lower) ? lower : defaultProtected })
                break
              }
            }
          }
        }
      }
      continue
    }

    // 5. `gh` CLI: strict read-only allowlist (`view`/`list`/`status`/`diff`/`checks`/`search` and
    //    `gh api` GET/HEAD); fail closed on `gh pr merge`, `gh api` merge/mutation, and ALL other
    //    public GitHub mutations (`gh issue comment`, `gh pr comment`, `gh pr review`, `gh issue close`, etc.).
    if (headBase === 'gh' || headBase === 'gh.exe') {
      let g = 1
      const ghSubs = []
      while (g < segTokens.length && ghSubs.length < 2) {
        const tok = segTokens[g]
        if (tok === '-R' || tok === '--repo' || tok === '-H' || tok === '--hostname') {
          g += 2
          continue
        }
        if (tok.startsWith('-')) { g += 1; continue }
        ghSubs.push(tok.toLowerCase())
        g += 1
      }
      if (ghSubs[0] === 'pr' && ghSubs[1] === 'merge') {
        requests.push({ action: 'merge_pr', targetBranch: 'main' })
      } else if (ghSubs[0] === 'api') {
        const apiTokens = segTokens.slice(1)
        let method = null
        let hasBodyField = false
        let endpoint = ''
        for (let k = 0; k < apiTokens.length; k += 1) {
          const t = apiTokens[k]
          if (t === 'api' && endpoint === '') continue
          if (t === '-X' || t === '--method') {
            method = String(apiTokens[k + 1] ?? '').trim().toUpperCase()
            k += 1
            continue
          }
          if (t.startsWith('--method=')) {
            method = t.slice(9).trim().toUpperCase()
            continue
          }
          if (/^-X.+/.test(t)) {
            method = t.slice(2).trim().toUpperCase()
            continue
          }
          if (t === '-f' || t === '-F' || t === '--field' || t === '--raw-field' || t === '--input'
            || /^-[fF].+/.test(t)
            || t.startsWith('--field=') || t.startsWith('--raw-field=') || t.startsWith('--input=')) {
            hasBodyField = true
            if (t === '-f' || t === '-F' || t === '--field' || t === '--raw-field' || t === '--input') k += 1
            continue
          }
          if (t === '-H' || t === '--header' || t === '-q' || t === '--jq' || t === '-t' || t === '--template' || t === '--hostname') {
            k += 1
            continue
          }
          if (t.startsWith('-')) continue
          if (!endpoint) endpoint = t
        }
        const effectiveMethod = method || (hasBodyField ? 'POST' : 'GET')
        if (/\/pulls\/[^/]+\/merge(?:$|[?/#])|\/merges(?:$|[?/#])/i.test(endpoint)) {
          requests.push({ action: 'merge_pr', targetBranch: 'main', reason: 'gh_api_merge' })
        } else if (effectiveMethod !== 'GET' && effectiveMethod !== 'HEAD') {
          requests.push({ action: 'external_send', reason: 'gh_api_mutation' })
        }
      } else {
        const isReadOnlyGh = ghSubs.length === 0
          || ghSubs[0] === 'status'
          || ghSubs[0] === 'search'
          || (ghSubs[0] === 'auth' && ghSubs[1] === 'status')
          || (ghSubs[1] !== undefined && GH_READONLY_VERBS.has(ghSubs[1]))
        if (!isReadOnlyGh) {
          requests.push({ action: 'external_send', reason: 'gh_public_mutation' })
        }
      }
      continue
    }

    // 6. Destructive file deletion / clobber primitives: fail closed on BOTH plain and recursive
    //    `rm`, `unlink`, `shred`, `truncate`, `del`, `erase`, `rmdir`, `Remove-Item` (except anchored `/tmp/ds-bot-*`).
    if (SHELL_DELETE_TOOL_NAMES.has(headBase)) {
      const isSingleSafeTmp = segments.length === 1 && !/[;&|\n\r$`<>]/.test(cmd) && ANCHORED_SAFE_TMP_RM_RE.test(cmd)
      if (!isSingleSafeTmp) {
        requests.push({ action: 'delete_user_data' })
      }
      continue
    }

    // 7. Workspace-verified file/directory write primitives (`mkdir`, `touch`, `cp`, `mv`, `tee`),
    //    `sed` (with `-f`/`e`/`w` blocked), and read-only `curl`/`wget` with output verification.
    const writeTargets = []
    if (SHELL_WRITE_TARGET_TOOLS.has(headBase)) {
      if (headBase === 'tee') {
        for (const t of segTokens.slice(1)) {
          if (!t.startsWith('-')) writeTargets.push(t)
        }
      } else if (headBase === 'mkdir') {
        for (let k = 1; k < segTokens.length; k += 1) {
          const t = segTokens[k]
          if (t === '--') { writeTargets.push(...segTokens.slice(k + 1)); break }
          if (t === '-m' || t === '--mode' || t === '--context') { k += 1; continue }
          if (t.startsWith('-')) continue
          writeTargets.push(t)
        }
      } else if (headBase === 'touch') {
        for (let k = 1; k < segTokens.length; k += 1) {
          const t = segTokens[k]
          if (t === '--') { writeTargets.push(...segTokens.slice(k + 1)); break }
          if (t === '-d' || t === '--date' || t === '-r' || t === '--reference' || t === '-t') { k += 1; continue }
          if (t.startsWith('-')) continue
          writeTargets.push(t)
        }
      } else {
        // cp / mv: when `-t DIR` / `--target-directory` is provided for `cp`, ONLY that directory
        // is the write destination. For `mv`, moving removes the source(s), so ALL sources AND the
        // destination must remain inside the workspace!
        const pos = []
        let hasExplicitTargetDir = false
        for (let k = 1; k < segTokens.length; k += 1) {
          const t = segTokens[k]
          if (t === '--') { pos.push(...segTokens.slice(k + 1)); break }
          if (t === '-t' || t === '--target-directory') {
            hasExplicitTargetDir = true
            if (segTokens[k + 1]) writeTargets.push(segTokens[k + 1])
            k += 1
            continue
          }
          if (t.startsWith('--target-directory=')) {
            hasExplicitTargetDir = true
            writeTargets.push(t.slice('--target-directory='.length))
            continue
          }
          if (/^-t.+/.test(t)) {
            hasExplicitTargetDir = true
            writeTargets.push(t.slice(2))
            continue
          }
          if (t === '-S' || t === '--suffix') { k += 1; continue }
          if (t.startsWith('-')) continue
          pos.push(t)
        }
        if (headBase === 'mv') {
          writeTargets.push(...pos)
        } else if (!hasExplicitTargetDir && pos.length > 0) {
          writeTargets.push(pos.at(-1))
        }
      }
    } else if (headBase === 'sed') {
      const isInPlace = segTokens.some(t => /^-i/.test(t) || t === '--in-place' || t.startsWith('--in-place='))
      let hasExplicitScript = false
      let blockedSed = false
      const scripts = []
      const pos = []
      for (let k = 1; k < segTokens.length; k += 1) {
        const t = segTokens[k]
        if (t === '--') {
          pos.push(...segTokens.slice(k + 1))
          break
        }
        if (t === '-f' || t === '--file' || /^-f.+/.test(t) || t.startsWith('--file=')) {
          requests.push({ action: 'delete_user_data', reason: 'sed_file_script_blocked' })
          blockedSed = true
          break
        }
        if (t === '-e' || t === '--expression') {
          hasExplicitScript = true
          if (segTokens[k + 1] !== undefined) scripts.push(segTokens[k + 1])
          k += 1
          continue
        }
        if (/^-e.+/.test(t)) {
          hasExplicitScript = true
          scripts.push(t.slice(2))
          continue
        }
        if (t.startsWith('--expression=')) {
          hasExplicitScript = true
          scripts.push(t.slice('--expression='.length))
          continue
        }
        if (t === '-i' || t === '--in-place') {
          if (segTokens[k + 1] === '') k += 1
          continue
        }
        if (t.startsWith('-')) continue
        pos.push(t)
      }
      if (!blockedSed) {
        if (!hasExplicitScript && pos.length > 0) scripts.push(pos[0])
        if (isInPlace) {
          if (hasExplicitScript) writeTargets.push(...pos)
          else if (pos.length >= 2) writeTargets.push(...pos.slice(1))
        }
        if (scripts.some(isUnsafeSedScript)) {
          requests.push({ action: 'delete_user_data', reason: 'sed_unsafe_script' })
        }
      }
    } else if (headBase === 'curl') {
      let method = null
      let hasMutationPayload = false
      let writesToCwd = false
      let blockedCurlConfig = false
      const flushCurlSegment = () => {
        if (writesToCwd && currentCwd) writeTargets.push(currentCwd)
        const effMethod = method || (hasMutationPayload ? 'POST' : 'GET')
        if (effMethod !== 'GET' && effMethod !== 'HEAD') {
          requests.push({ action: 'external_send', reason: 'http_mutation' })
        }
        method = null
        hasMutationPayload = false
        writesToCwd = false
      }
      for (let k = 1; k < segTokens.length; k += 1) {
        const t = segTokens[k]
        if (t === '-K' || t === '--config' || /^-K.+/.test(t) || t.startsWith('--config=')) {
          requests.push({ action: 'external_send', reason: 'curl_config_blocked' })
          blockedCurlConfig = true
          break
        }
        // Evaluate each `--next` / `-:` request independently so a later `-X GET` never masks an earlier `POST`.
        if (t === '--next' || t === '-:') {
          flushCurlSegment()
          continue
        }
        if (t === '-o' || t === '--output' || t === '--output-dir') {
          if (segTokens[k + 1] && !segTokens[k + 1].startsWith('-')) writeTargets.push(segTokens[k + 1])
          k += 1
          continue
        }
        if (t.startsWith('--output=') || t.startsWith('--output-dir=')) {
          writeTargets.push(t.slice(t.indexOf('=') + 1))
          continue
        }
        if (/^-o.+/.test(t)) {
          writeTargets.push(t.slice(2))
          continue
        }
        // `-O` / `--remote-name` writes to current directory under the remote basename (NOT the next URL arg!).
        if (t === '-O' || t === '--remote-name' || t === '--remote-name-all') {
          writesToCwd = true
          continue
        }
        if (t === '-X' || t === '--request') {
          method = String(segTokens[k + 1] ?? '').trim().toUpperCase()
          k += 1
          continue
        }
        if (t.startsWith('--request=')) {
          method = t.slice('--request='.length).trim().toUpperCase()
          continue
        }
        if (/^-X.+/.test(t)) {
          method = t.slice(2).trim().toUpperCase()
          continue
        }
        if (t === '-d' || t === '--data' || t === '--data-raw' || t === '--data-binary' || t === '--data-urlencode'
          || t === '-F' || t === '--form' || t === '-T' || t === '--upload-file' || t === '--json'
          || /^-[dFT].+/.test(t)
          || /^--(?:data(?:-(?:raw|binary|urlencode))?|form|upload-file|json)=/.test(t)) {
          hasMutationPayload = true
          if (!t.includes('=') && !/^-[dFT].+/.test(t)) k += 1
          continue
        }
      }
      if (!blockedCurlConfig) flushCurlSegment()
    } else if (headBase === 'wget') {
      let method = null
      let hasMutationPayload = false
      let stdoutOnly = false
      let hasExplicitOut = false
      let blockedWgetConfig = false
      for (let k = 1; k < segTokens.length; k += 1) {
        const t = segTokens[k]
        if (t === '--config' || t.startsWith('--config=') || t === '-i' || t === '--input-file' || t.startsWith('--input-file=')) {
          requests.push({ action: 'external_send', reason: 'wget_config_blocked' })
          blockedWgetConfig = true
          break
        }
        if (t === '-O' || t === '--output-document' || t === '-o' || t === '--output-file' || t === '-P' || t === '--directory-prefix') {
          const val = segTokens[k + 1]
          if (t === '-O' || t === '--output-document') {
            hasExplicitOut = true
            if (val === '-') stdoutOnly = true
          }
          if (val && val !== '-' && !val.startsWith('-')) writeTargets.push(val)
          k += 1
          continue
        }
        if (t.startsWith('--output-document=') || t.startsWith('--output-file=') || t.startsWith('--directory-prefix=')) {
          const val = t.slice(t.indexOf('=') + 1)
          if (t.startsWith('--output-document=')) {
            hasExplicitOut = true
            if (val === '-') stdoutOnly = true
          }
          if (val && val !== '-') writeTargets.push(val)
          continue
        }
        if (/^-[OoP].+/.test(t)) {
          const val = t.slice(2)
          if (t.startsWith('-O')) {
            hasExplicitOut = true
            if (val === '-') stdoutOnly = true
          }
          if (val && val !== '-') writeTargets.push(val)
          continue
        }
        if (t.startsWith('--method=')) {
          method = t.slice('--method='.length).trim().toUpperCase()
          continue
        }
        if (t === '--post-data' || t === '--post-file' || t === '--body-data' || t === '--body-file'
          || /^--(?:post|body)-(?:data|file)=/.test(t)) {
          hasMutationPayload = true
          if (!t.includes('=')) k += 1
          continue
        }
      }
      if (!blockedWgetConfig) {
        if (!hasExplicitOut && !stdoutOnly && currentCwd) writeTargets.push(currentCwd)
        const effMethod = method || (hasMutationPayload ? 'POST' : 'GET')
        if (effMethod !== 'GET' && effMethod !== 'HEAD') {
          requests.push({ action: 'external_send', reason: 'http_mutation' })
        }
      }
    } else {
      // STRICT DEFAULT FAIL-CLOSED: any unverified executable (e.g. `rsync`, `tar`, `unzip`,
      // `chmod`, `chown`, `patch`, `install`, `dd`, `ln`, `ssh`, `docker`, `npm`, `make`, `./script`)
      // is rejected during active autonomy turns because its side effects cannot be verified statically.
      requests.push({ action: 'delete_user_data', reason: 'unverified_shell_executable' })
      continue
    }

    for (const rawTarget of writeTargets) pushWriteTarget(rawTarget)
  }
  return requests
}

export function inspectShellRedlines(command, options = {}) {
  return inspectShellRedlinesAll(command, options)[0] ?? null
}

// Per-Bot autonomy behavior contract injected inside `bot-identity` (order 10300,
// after shared static sections) so cross-Bot prompt prefix caching stays intact.
export function autonomyPromptContract(level) {
  const resolved = isAutonomyLevel(level) ? level : DEFAULT_AUTONOMY
  if (resolved === 'controlled') {
    return [
      '## Autonomy: More controlled',
      '- For exploratory or multi-step requests where the direction is not yet settled, verify read-only facts first and present a clear recommendation before editing files, creating deliverables, or delegating work.',
      '- Once the user confirms a direction or gives a clear task, execute cleanly through to a verified deliverable.',
      '- Do not take unprompted mutating actions without explicit user approval; keep external, destructive, or irreversible actions gated behind user confirmation.',
    ].join('\n')
  }
  if (resolved === 'autonomous') {
    return [
      '## Autonomy: Very proactive',
      '- Go directly from a brief idea, open clue, or verified problem to a complete, verified ready deliverable (document, analysis, plan, script, design, or isolated code branch/PR) without pausing for unnecessary confirmation.',
      '- State key assumptions, concrete verification evidence, and an honest "Not tried" note when anything could not be verified.',
      '- Still pause and ask the user for mutually exclusive direction trade-offs or breaking changes, and never cross hard redlines without explicit approval (external/public messages, deleting user data, spending money, escaping workspace boundaries, pushing protected Git branches, or auto-merging into main).',
    ].join('\n')
  }
  // Default: `proactive`
  return [
    '## Autonomy: More proactive (default)',
    '- When given a brief idea, rough prompt, or verified open task, make reasonable locally-reversible assumptions and drive straight to a concrete, verified draft deliverable (report, draft doc, analysis, prototype, or isolated branch/draft PR) ready for the user to review instead of stalling on back-and-forth questions.',
    '- Verify your work before presenting it, clearly list any assumptions made, and note what was not tried.',
    '- Pause only for genuine mutually exclusive product/direction trade-offs or external/irreversible actions (sending messages to others, deleting user data, spending money, pushing protected branches, or merging releases).',
  ].join('\n')
}
