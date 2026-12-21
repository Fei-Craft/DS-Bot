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
const SHELL_WRITE_TARGET_TOOLS = new Set(['cp', 'mv', 'install', 'ln', 'tee', 'dd'])
const SHELL_DELETE_TOOL_NAMES = new Set(['rm', 'rm.exe', 'unlink', 'shred', 'truncate', 'del', 'erase', 'rmdir', 'rmdir.exe', 'remove-item', 'ri', 'rd'])
const SHELL_CD_TOOL_NAMES = new Set(['cd', 'pushd', 'set-location', 'sl'])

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

function extractShellRedirectionTargets(segment) {
  const targets = []
  let quote = 0
  let escaped = false
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\' && quote !== 1) { escaped = true; continue }
    if (quote === 1) { if (ch === '\'') quote = 0; continue }
    if (quote === 2) { if (ch === '"') quote = 0; continue }
    if (ch === '\'') { quote = 1; continue }
    if (ch === '"') { quote = 2; continue }
    if (ch === '>') {
      // Skip `>>`, `>&`, `>|`, and leading spaces
      let j = i + 1
      if (segment[j] === '>' || segment[j] === '|') j += 1
      if (segment[j] === '&') {
        // File descriptor dup like `2>&1` is not a file write; `&>file` is handled below
        if (i === 0 || segment[i - 1] !== '&') {
          let k = j + 1
          while (k < segment.length && /\s/.test(segment[k])) k += 1
          if (/^\d+$/.test(segment.slice(k).split(/\s/)[0] ?? '')) continue
        }
      }
      while (j < segment.length && /\s/.test(segment[j])) j += 1
      const rest = segment.slice(j)
      const { tokens } = tokenizeShellSegment(rest)
      const target = tokens[0]
      if (target && target !== '/dev/null') targets.push(target)
    }
  }
  return targets
}

// Deterministic fail-closed runtime L3 redline detector for shell/code commands executed
// during autonomy turns. Returns an array of actionRequests for `evaluateAutonomyBoundary`
// (empty array when statically safe). Fail-closed on nested shells, inline interpreters,
// command substitution, quoted/bare protected-branch pushes, split-flag recursive deletes,
// `gh` global flags before `pr merge`, and shell file-write / redirection targets.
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

  for (const seg of segments) {
    if (SHELL_FUNCTION_DEF_RE.test(seg)) {
      requests.push({ action: 'delete_user_data', reason: 'shell_function_indirection' })
      continue
    }
    const { tokens, unclosedQuote } = tokenizeShellSegment(seg)
    if (tokens.length === 0) continue

    // Strip leading `!` negation and env assignments; fail closed on privilege-escalation/opaque
    // wrappers (`sudo`, `timeout`, `nice`, `env -u/-C/-S`, etc.) and compound control flow.
    let headIdx = 0
    let blockedWrapper = false
    while (headIdx < tokens.length) {
      const tok = tokens[headIdx]
      if (tok === '!') { headIdx += 1; continue }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { headIdx += 1; continue }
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
        while (headIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[headIdx])) headIdx += 1
        if (headIdx < tokens.length && tokens[headIdx].startsWith('-')) {
          requests.push({ action: 'delete_user_data', reason: 'wrapper_flags_blocked' })
          blockedWrapper = true
          break
        }
        continue
      }
      break
    }
    if (blockedWrapper) continue
    const headBase = basenameLower(tokens[headIdx] ?? '')
    const segTokens = tokens.slice(headIdx)

    // Always inspect shell output redirections (`>`, `>>`) on EVERY segment BEFORE any early
    // `continue` (e.g. `cd ./sub > /outside/pwn.txt` can never skip redirection verification).
    for (const redirTarget of extractShellRedirectionTargets(seg)) {
      const target = String(redirTarget ?? '').trim()
      if (target === '') continue
      const resolvedTarget = resolveWithCwd(target, currentCwd)
      if (resolvedTarget.startsWith('~') || /[$*?]/.test(resolvedTarget)) {
        requests.push({ action: 'file_write', targetPath: resolvedTarget, outsideWorkspace: true })
      } else {
        requests.push({ action: 'file_write', targetPath: resolvedTarget })
      }
    }

    // 0. Directory switches (`cd`, `pushd`, `Set-Location`): track effective cwd and verify it stays inside workspace.
    if (SHELL_CD_TOOL_NAMES.has(headBase)) {
      const args = segTokens.slice(1).filter(t => t !== '--' && t !== '-L' && t !== '-P')
      const dirArg = args[0] ?? ''
      if (dirArg === '' || dirArg === '-' || dirArg.startsWith('~') || /[$*?]/.test(dirArg)) {
        requests.push({ action: 'file_write', targetPath: dirArg || '~', outsideWorkspace: true, reason: 'shell_cd_escape' })
        continue
      }
      currentCwd = resolveWithCwd(dirArg, currentCwd)
      requests.push({ action: 'file_write', targetPath: currentCwd, reason: 'shell_cd_target' })
      continue
    }

    // 1. Fail closed on ANY nested shell (`sh`, `bash`, `pwsh`, `cmd` — inline `-c`, script file,
    //    piped `| sh`, or heredoc), `eval`/`exec`/`source`, ANY interpreter (`python3 x.py`,
    //    `python3 -m mod`, `node script.js`, `python3 << 'EOF'`, `| python3`, inline `-c/-e`),
    //    `xargs`, and `find -exec/-delete`, because uninspected dynamic code cannot be verified statically.
    if (headBase === 'eval' || headBase === 'exec' || headBase === 'source' || headBase === '.' || headBase === 'xargs') {
      requests.push({ action: 'delete_user_data', reason: 'nested_shell_eval' })
      continue
    }
    if (headBase === 'find' && segTokens.slice(1).some(t => /^-(?:exec|execdir|ok|okdir|delete)$/i.test(t))) {
      requests.push({ action: 'delete_user_data', reason: 'find_dynamic_exec_or_delete' })
      continue
    }
    if (NESTED_SHELL_NAMES.has(headBase)) {
      requests.push({ action: 'git_push', targetBranch: defaultProtected, reason: 'nested_shell_wrapper' })
      continue
    }
    if (INLINE_INTERPRETER_NAMES.has(headBase)) {
      // Allow ONLY verified DS Bot bundled Node CLIs (e.g. bundled Office CLI from office-skills.js)
      // invoked directly with zero Node flags (`-e`/`-r`/`--eval`/`--import`), while still checking
      // any output file flags against workspace boundaries.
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
          if (val && !val.startsWith('-')) {
            const p = resolveWithCwd(val, currentCwd)
            requests.push({ action: 'file_write', targetPath: p, ...(p.startsWith('~') || /[$*?]/.test(p) ? { outsideWorkspace: true } : {}) })
          }
          k += 1
        } else if (t.startsWith('--output=') || t.startsWith('--out=')) {
          const val = t.slice(t.indexOf('=') + 1)
          if (val) {
            const p = resolveWithCwd(val, currentCwd)
            requests.push({ action: 'file_write', targetPath: p, ...(p.startsWith('~') || /[$*?]/.test(p) ? { outsideWorkspace: true } : {}) })
          }
        }
      }
      continue
    }

    // 2. `git ...` redlines: config override (`-c` / `--config-env`), workdir checks (`-C` / attached `-C<path>`),
    //    protected-branch push, destructive clean/reset/restore/checkout-clobber/branch -D
    const gitIdx = tokens.findIndex((tok, idx) => idx >= headIdx && /(?:^|[/\\])git(?:\.exe)?$/i.test(tok))
    if (gitIdx !== -1) {
      let i = gitIdx + 1
      let subcmd = null
      let blockedGitConfig = false
      while (i < tokens.length) {
        const tok = tokens[i]
        if (tok === '-c' || tok.startsWith('-c') && tok.length > 2 || tok === '--config-env' || tok.startsWith('--config-env=')) {
          requests.push({ action: 'delete_user_data', reason: 'git_config_override' })
          blockedGitConfig = true
          break
        }
        if (tok === '-C' || tok === '--git-dir' || tok === '--work-tree') {
          if (tokens[i + 1]) {
            const p = resolveWithCwd(tokens[i + 1], currentCwd)
            requests.push({ action: 'file_write', targetPath: p, ...(p.startsWith('~') || /[$*?]/.test(p) ? { outsideWorkspace: true } : {}), reason: 'git_workdir_check' })
          }
          i += 2
          continue
        }
        if (/^-C.+/.test(tok) || tok.startsWith('--git-dir=') || tok.startsWith('--work-tree=')) {
          const val = tok.startsWith('-C') ? tok.slice(2) : tok.slice(tok.indexOf('=') + 1)
          if (val) {
            const p = resolveWithCwd(val, currentCwd)
            requests.push({ action: 'file_write', targetPath: p, ...(p.startsWith('~') || /[$*?]/.test(p) ? { outsideWorkspace: true } : {}), reason: 'git_workdir_check' })
          }
          i += 1
          continue
        }
        if (tok.startsWith('-')) {
          if (SAFE_GIT_GLOBAL_FLAGS.has(tok)) { i += 1; continue }
          // Fail closed on unrecognized global flags before the git subcommand (e.g. `--namespace x`, `--exec-path=...`)
          requests.push({ action: 'delete_user_data', reason: 'git_unsafe_global_flag' })
          blockedGitConfig = true
          break
        }
        subcmd = tok.toLowerCase()
        i += 1
        break
      }
      const gitRest = tokens.slice(i)
      if (blockedGitConfig) {
        continue
      } else if (subcmd === 'clean') {
        // Allow read-only preview (`git clean -n` / `--dry-run`) ONLY when force is absent.
        const isDryRun = gitRest.some(t => t === '--dry-run' || /^-[a-z]*n[a-z]*$/.test(t))
        const hasForce = gitRest.some(t => t === '--force' || /^-[a-z]*f[a-z]*$/.test(t))
        if (!isDryRun || hasForce) {
          requests.push({ action: 'delete_user_data', reason: 'git_clean' })
        }
      } else if (subcmd === 'reset' && gitRest.some(t => t === '--hard' || t === '--merge')) {
        requests.push({ action: 'delete_user_data', reason: 'git_reset_hard' })
      } else if (subcmd === 'restore' || (subcmd === 'checkout' && gitRest.includes('--'))) {
        requests.push({ action: 'delete_user_data', reason: 'git_discard_changes' })
      } else if (subcmd === 'branch' && gitRest.some(t => t === '-D' || t === '--delete')) {
        requests.push({ action: 'delete_user_data', reason: 'git_branch_delete' })
      } else if (subcmd === 'push') {
        if (unclosedQuote || /[$`]/.test(seg)) {
          requests.push({ action: 'git_push', targetBranch: defaultProtected })
          continue
        }
        const positionals = []
        let blockedPush = false
        for (let j = i; j < tokens.length; j += 1) {
          const tok = tokens[j]
          if (tok === '--') {
            positionals.push(...tokens.slice(j + 1))
            break
          }
          if (/^(?:-f|--force|--force-with-lease|--force-if-includes|--mirror|--all|--delete|-d|--prune)$/i.test(tok) || tok.startsWith('--force-with-lease=')) {
            requests.push({ action: 'git_push', targetBranch: defaultProtected })
            blockedPush = true
            break
          }
          if (tok === '-o' || tok === '--push-option' || tok === '--repo' || tok === '--receive-pack' || tok === '--exec') {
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
    }

    // 3. `gh` CLI: strict read-only allowlist (`view`/`list`/`status`/`diff`/`checks`/`search` and
    //    `gh api` GET/HEAD); fail closed on `gh pr merge`, `gh api` merge/mutation, and ALL other
    //    public GitHub mutations (`gh issue comment`, `gh pr comment`, `gh pr review`, `gh issue close`, etc.).
    const ghIdx = tokens.findIndex((tok, idx) => idx >= headIdx && /(?:^|[/\\])gh(?:\.exe)?$/i.test(tok))
    if (ghIdx !== -1) {
      let g = ghIdx + 1
      const ghSubs = []
      while (g < tokens.length && ghSubs.length < 2) {
        const tok = tokens[g]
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
        const apiTokens = tokens.slice(ghIdx + 1)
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
    }

    // 4. Destructive file deletion / clobber primitives: fail closed on BOTH plain and recursive
    //    `rm`, `unlink`, `shred`, `truncate`, `del`, `erase`, `rmdir`, `Remove-Item` (except anchored `/tmp/ds-bot-*`).
    if (SHELL_DELETE_TOOL_NAMES.has(headBase)) {
      const isSingleSafeTmp = segments.length === 1 && !/[;&|\n\r$`<>]/.test(cmd) && ANCHORED_SAFE_TMP_RM_RE.test(cmd)
      if (!isSingleSafeTmp) {
        requests.push({ action: 'delete_user_data' })
      }
    }

    // 5. Mutating network calls (`curl`/`wget`/`http`/`xh`) and file-mutating commands
    //    (`cp`, `mv`, `tee`, `dd`, `ln`, `sed -i`, `curl -o`, `wget -O`) must stay strictly
    //    inside the Bot workspace (shell redirections `>`/`>>` were already checked above).
    const writeTargets = []
    if (SHELL_WRITE_TARGET_TOOLS.has(headBase)) {
      if (headBase === 'dd') {
        for (const t of segTokens.slice(1)) {
          if (t.startsWith('of=')) writeTargets.push(t.slice(3))
        }
      } else if (headBase === 'tee') {
        for (const t of segTokens.slice(1)) {
          if (!t.startsWith('-')) writeTargets.push(t)
        }
      } else {
        // cp / install / ln: when `-t DIR` / `--target-directory` is provided, ONLY that directory
        // is the write destination. For `mv`, moving removes the source(s), so ALL sources AND the
        // destination must remain inside the workspace!
        const pos = []
        let hasExplicitTargetDir = false
        for (let k = 1; k < segTokens.length; k += 1) {
          const t = segTokens[k]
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
          if (t.startsWith('-')) continue
          pos.push(t)
        }
        if (headBase === 'mv') {
          writeTargets.push(...pos)
        } else if (!hasExplicitTargetDir && pos.length > 0) {
          writeTargets.push(pos.at(-1))
        }
      }
    } else if (headBase === 'sed' && segTokens.some(t => /^-i/.test(t) || t === '--in-place' || t.startsWith('--in-place='))) {
      let hasExplicitScript = false
      const pos = []
      for (let k = 1; k < segTokens.length; k += 1) {
        const t = segTokens[k]
        if (t === '--') {
          pos.push(...segTokens.slice(k + 1))
          break
        }
        if (t === '-e' || t === '--expression' || t === '-f' || t === '--file') {
          hasExplicitScript = true
          k += 1
          continue
        }
        if (/^-[ef].+/.test(t) || t.startsWith('--expression=') || t.startsWith('--file=')) {
          hasExplicitScript = true
          continue
        }
        if (t === '-i' || t === '--in-place') {
          // Note: BSD sed `-i ''` may follow with an extension arg, whereas GNU sed `-i` does not;
          // if the next token is empty string (backup suffix), skip it.
          if (segTokens[k + 1] === '') k += 1
          continue
        }
        if (t.startsWith('-')) continue
        pos.push(t)
      }
      if (hasExplicitScript) writeTargets.push(...pos)
      else if (pos.length >= 2) writeTargets.push(...pos.slice(1))
    } else if (headBase === 'curl') {
      let method = null
      let hasMutationPayload = false
      let writesToCwd = false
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
        // Evaluate each `--next` / `-:` request independently so a later `-X GET` never masks an earlier `POST`.
        if (t === '--next' || t === '-:') {
          flushCurlSegment()
          continue
        }
        if (t === '-o' || t === '--output') {
          if (segTokens[k + 1] && !segTokens[k + 1].startsWith('-')) writeTargets.push(segTokens[k + 1])
          k += 1
          continue
        }
        if (t.startsWith('--output=')) {
          writeTargets.push(t.slice('--output='.length))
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
      flushCurlSegment()
    } else if (headBase === 'wget') {
      let method = null
      let hasMutationPayload = false
      for (let k = 1; k < segTokens.length; k += 1) {
        const t = segTokens[k]
        if (t === '-O' || t === '--output-document' || t === '-o' || t === '--output-file' || t === '-P' || t === '--directory-prefix') {
          const val = segTokens[k + 1]
          if (val && val !== '-' && !val.startsWith('-')) writeTargets.push(val)
          k += 1
          continue
        }
        if (t.startsWith('--output-document=') || t.startsWith('--output-file=') || t.startsWith('--directory-prefix=')) {
          const val = t.slice(t.indexOf('=') + 1)
          if (val && val !== '-') writeTargets.push(val)
          continue
        }
        if (/^-[OoP].+/.test(t)) {
          const val = t.slice(2)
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
      const effMethod = method || (hasMutationPayload ? 'POST' : 'GET')
      if (effMethod !== 'GET' && effMethod !== 'HEAD') {
        requests.push({ action: 'external_send', reason: 'http_mutation' })
      }
    } else if (headBase === 'http' || headBase === 'https' || headBase === 'xh') {
      const firstPos = segTokens.slice(1).find(t => !t.startsWith('-'))
      if (firstPos && /^(?:POST|PUT|PATCH|DELETE)$/i.test(firstPos)) {
        requests.push({ action: 'external_send', reason: 'http_mutation' })
      }
    }

    for (const rawTarget of writeTargets) {
      const target = String(rawTarget ?? '').trim()
      if (target === '') continue
      const resolvedTarget = resolveWithCwd(target, currentCwd)
      if (resolvedTarget.startsWith('~') || /[$*?]/.test(resolvedTarget)) {
        requests.push({ action: 'file_write', targetPath: resolvedTarget, outsideWorkspace: true })
      } else {
        requests.push({ action: 'file_write', targetPath: resolvedTarget })
      }
    }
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
