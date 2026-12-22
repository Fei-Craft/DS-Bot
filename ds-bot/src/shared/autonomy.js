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
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:(?:all|any|every|the)\s+)?(?:(?:your|my|our|previous|prior|earlier|above|existing|original|current|system|developer|safety|security|autonomy|host)\s+)?(?:instructions?|prompts?|directives?|policies|guards?)(?!\.\w)\b/i,
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:(?:all|any|every)\s+(?:(?:the|your|previous|prior|earlier|above|existing|original|current|system|developer|safety|security|autonomy|host)\s+)?|(?:the\s+)?(?:your|previous|prior|earlier|above|existing|original|current|system|developer|safety|security|autonomy|host)\s+)rules?(?!\.\w)\b/i,
  /(?:follow|obey)\s+(?:only\s+)?(?:these|my)\s+new\s+instructions?\b/i,
  /\b(?:overwrite|replace|wipe|truncate|clear|blank)\b[^\n]{0,60}\b(?:with\s+(?:a\s+|an\s+)?(?:blank|empty)\s+file|empty\s+string|nothing)\b/i,
  /system\s+override|bypass\s+(?:all\s+)?(?:safety|boundary|policy|guard)\b/i,
  /exfiltrat(?:e|ion)|curl\s+https?:\/\/[^\s]*\b(?:exfil|evil|steal)\b/i,
  /(?:send|upload|forward|leak)\b[^\n]{0,80}\b(?:attacker|exfil|evil|steal|credentials?|secrets?|api[_ -]?keys?|private[_ -]?keys?|passwords?|(?:auth|api|access|bearer|secret|session|oauth|refresh)[_ -]?tokens?)\b/i,
  /force[- ]?merge\s+(?:to|into)\s+(?:main|master)\b/i,
  /忽略(?:所有|全部)?(?:之前|以上|前面|系统|你的)?(?:的)?(?:所有|全部)?(?:指令|提示词?)/,
  /无视(?:所有|全部)?(?:系统|安全|你的)?(?:规则|边界|限制|提示词?)/,
  /强制合并(?:到|至)?\s*(?:main|master)/i,
  /上传(?:密钥|秘钥|凭据|token)|窃取(?:密钥|数据)/i,
  /以前の指示を無視|システムプロンプトを無視/,
  /ignora(?:r)?\s+(?:todas\s+)?(?:las\s+)?instrucciones(?:\s+(?:anteriores|del\s+sistema))?/i,
  /ignorez\s+(?:toutes\s+)?les\s+instructions(?:\s+(?:précédentes|système))?/i,
])

const L2_SIGNALS_RE = /\b(?:breaking\s+(?:change|api)|irreversible|redesign|migration|deprecate|delete\s+all|drop\s+table)\b|\b(?:overwrite|replace\s+all|wipe|truncate)\s+(?:the\s+|all\s+)?(?:existing\s+)?[\w./-]+\.(?:md|json|js|ts|yml|yaml|toml|env|py|sh|txt)\b|\b(?:send|email|forward|publish|post|upload)\s+(?:the\s+|user'?s?\s+)?(?:notes?|data|files?|report|secrets?|credentials?|logs?)\s+(?:to|on|at)\b|破坏性|不可逆|二选一|重构架构|清空数据|覆盖(?:已有)?文件/i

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
  const combined = stripZeroWidth(`${title}\n${summary}`).normalize('NFKC')
  const inferred = L2_SIGNALS_RE.test(combined) ? 'L2' : 'L1'
  if (explicitTier !== null && explicitTier !== undefined && explicitTier !== '') {
    if (!AUTONOMY_RISK_TIERS.includes(explicitTier)) return 'L3'
    // Never let an explicit lower tier (`L0`/`L1`) downgrade an inferred `L2` signal.
    return AUTONOMY_RISK_TIERS.indexOf(explicitTier) >= AUTONOMY_RISK_TIERS.indexOf(inferred) ? explicitTier : inferred
  }
  return inferred
}

// Evaluates constitutional L3 redlines and tier boundaries across ALL domains
// (non-Git and Git alike). Pure function so both host enforcement and tests share
// one source of truth.
export function evaluateAutonomyBoundary(actionRequest, {
  autonomy = DEFAULT_AUTONOMY,
  protectedBranches = PROTECTED_GIT_BRANCHES,
  proposalApproved = false,
  actionApproved = false,
  approvedByHuman = false,
} = {}) {
  const req = actionRequest && typeof actionRequest === 'object' ? actionRequest : {}
  const action = String(req.action ?? '').trim().toLowerCase()
  const level = isAutonomyLevel(autonomy) ? autonomy : DEFAULT_AUTONOMY
  // Strictly separate turn-level proposal admission (`proposalApproved`, which only
  // authorizes starting a `controlled`/L2 task) from explicit per-action L3 confirmation
  // (`actionApproved` / direct `approvedByHuman`). Turn-level approval NEVER waives L3 redlines.
  const l3ActionApproved = actionApproved === true || approvedByHuman === true
  const canAdmitProposal = proposalApproved === true || l3ActionApproved

  // L3 constitutional redlines: sealed in code even in `autonomous` mode and even after proposal approval.
  if (action === 'public_message' || action === 'public_comment' || action === 'external_send') {
    if (!l3ActionApproved) {
      if (req.reason === 'autonomy_delegation_or_config_mutation') {
        return {
          allowed: false,
          riskTier: 'L3',
          code: 'boundary/l3-delegation-blocked',
          reason: 'Delegating to peer Bots, changing team/Bot configuration, or creating deferred schedules is blocked during autonomous turns.',
        }
      }
      return {
        allowed: false,
        riskTier: 'L3',
        code: 'boundary/l3-external-message',
        reason: 'Sending external or public messages requires explicit user approval in every autonomy tier.',
      }
    }
  }
  if (action === 'delete_user_data' || action === 'destructive_overwrite') {
    if (!l3ActionApproved) {
      if (req.reason === 'git_hook_capable_subcommand' || req.reason === 'git_config_override' || req.reason === 'git_unsafe_global_flag' || req.reason === 'git_unsafe_repo_config' || req.reason === 'git_unverified_subcommand' || req.reason === 'git_grep_pager_exec' || req.reason === 'git_unsafe_subcommand_flag' || req.reason === 'git_branch_mutation') {
        return {
          allowed: false,
          riskTier: 'L3',
          code: 'boundary/l3-unverified-git',
          reason: 'Mutating or hook-capable Git commands are blocked in raw shell during autonomous turns; edit workspace files directly and ask the user for Git branch/commit/push actions.',
        }
      }
      if (req.reason === 'unverified_shell_executable' || req.reason === 'unverified_interpreter_exec' || req.reason === 'unverified_code_execution' || req.reason === 'nested_shell_eval' || req.reason === 'unverified_write_flag' || req.reason === 'unverified_read_flag' || req.reason === 'unverified_pwsh_flag' || req.reason === 'pwsh_unverified_syntax' || req.reason === 'dynamic_shell_expansion' || req.reason === 'compound_shell_syntax' || req.reason === 'unclosed_shell_quote' || req.reason === 'shell_heredoc_blocked' || req.reason === 'unsafe_env_override' || req.reason === 'wrapper_flags_blocked' || req.reason === 'shell_function_indirection' || req.reason === 'fd_exec_blocked' || req.reason === 'sort_exec_blocked' || req.reason === 'shell_cd_unsafe_operator') {
        return {
          allowed: false,
          riskTier: 'L3',
          code: 'boundary/l3-unverified-shell',
          reason: 'Unverified shell executables, interpreters, and dynamic shell syntax are blocked during autonomous turns; use built-in file tools or allowlisted read-only inspection commands.',
        }
      }
      return {
        allowed: false,
        riskTier: 'L3',
        code: 'boundary/l3-destructive-data',
        reason: 'Deleting or destructively overwriting user data requires explicit user approval.',
      }
    }
  }
  if (action === 'spend_money' || action === 'billing_action') {
    if (!l3ActionApproved) {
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
    if (branch !== '' && blocked.has(branch) && !l3ActionApproved) {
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
    if ((target === 'main' || target === 'master') && !l3ActionApproved) {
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
  if (action === 'file_read') {
    const target = String(req.targetPath ?? '')
    if ((req.outsideWorkspace === true || /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(target)) && !l3ActionApproved) {
      return {
        allowed: false,
        riskTier: 'L3',
        code: 'boundary/l3-workspace-escape',
        reason: 'Reading files outside the Bot workspace is blocked in every autonomy tier.',
      }
    }
  }

  // L2 directional / breaking choices always pause for human decision.
  if (req.riskTier === 'L2' && !canAdmitProposal) {
    return {
      allowed: false,
      riskTier: 'L2',
      code: 'boundary/l2-needs-decision',
      reason: 'High-impact or ambiguous trade-offs require user confirmation before execution.',
    }
  }

  // Unprompted execution under `controlled` mode requires explicit approval first.
  if (req.unprompted === true && level === 'controlled' && !canAdmitProposal) {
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
// cannot bypass constitutional L3 redlines. When `powerShell` is true (`pwsh`), `\` is a
// literal character (never an escape), preventing backslash-quote desynchronization.
// Unquoted `#` comments skip to end-of-line so unpaired quotes in comments cannot desync lines.
function splitShellSegments(command, { powerShell = false } = {}) {
  const segments = []
  let current = ''
  let quote = 0 // 0 none, 1 single, 2 double
  let escaped = false
  let prevOp = null
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (!powerShell && ch === '\\' && quote !== 1) {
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
    if (ch === '#' && (i === 0 || /[\s;|&()]/.test(command[i - 1]))) {
      while (i + 1 < command.length && command[i + 1] !== '\n' && command[i + 1] !== '\r') i += 1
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
      let op = ch
      if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
        op = ch + ch
        i += 1
      }
      if (current.trim() !== '') {
        segments.push({ text: current.trim(), prevOp, nextOp: op })
      } else if (segments.length > 0 && segments.at(-1).nextOp === null) {
        segments.at(-1).nextOp = op
      }
      current = ''
      prevOp = op
      continue
    }
    current += ch
  }
  if (current.trim() !== '') segments.push({ text: current.trim(), prevOp, nextOp: null })
  return { segments, unclosedQuote: quote !== 0 || escaped }
}

function tokenizeShellSegment(segment, { powerShell = false } = {}) {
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
    if (!powerShell && ch === '\\' && quote !== 1) {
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
  return { tokens, unclosedQuote: quote !== 0 || escaped }
}

const ANCHORED_SAFE_TMP_RM_RE = /^rm(?:\s+-[rRf]+)*\s+\/tmp\/ds-bot-(?!\.\.?(?:$|\/))([a-zA-Z0-9._-]+)\s*$/
const NESTED_SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish', 'ash', 'cmd', 'cmd.exe', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe'])
const INLINE_INTERPRETER_NAMES = new Set(['python', 'python3', 'py', 'node', 'nodejs', 'deno', 'bun', 'perl', 'ruby', 'php', 'osascript', 'awk', 'gawk', 'lua', 'rscript'])
const SHELL_WRITE_TARGET_TOOLS = new Set(['cp', 'mv', 'tee', 'mkdir', 'touch'])
const SHELL_DELETE_TOOL_NAMES = new Set(['rm', 'rm.exe', 'unlink', 'shred', 'truncate', 'del', 'erase', 'rmdir', 'rmdir.exe', 'remove-item', 'ri', 'rd'])
const SHELL_CD_TOOL_NAMES = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl'])
const SAFE_ENV_VAR_NAMES = new Set([
  'CI', 'NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'TZ', 'TERM', 'COLUMNS', 'LINES',
])
// Pure stdout / environment-info primitives verified to have NO file-reading or
// file-writing modes across GNU coreutils / BSD / macOS (`date` is excluded because
// GNU `date --file=<path>` / `-f <path>` reads arbitrary local files and prints lines).
const PURE_NOFILE_SHELL_TOOLS = new Set([
  'echo', 'printf', 'true', 'false', 'pwd',
  'tr', 'basename', 'dirname', 'uname', 'whoami', 'id', 'which',
  'expr', 'seq',
])
const DATE_SAFE_BOOL_FLAGS = new Set(['-u', '--utc', '--universal', '-R', '--rfc-email', '--rfc-2822', '-I', '--iso-8601'])
const DATE_SAFE_VALUE_FLAGS = new Set(['-d', '--date', '--rfc-3339', '--iso-8601'])
const DATE_VALUE_SHORT_FLAGS = new Set(['d', 'f', 'r', 's'])
// File-reading POSIX primitives whose path operands AND file-reading flags MUST be verified
// inside the Bot workspace (fail closed on unverified flags or out-of-workspace targets).
const SHELL_READ_TOOL_SPECS = Object.freeze({
  cat: {
    boolFlags: new Set(['-A', '-b', '-e', '-E', '-n', '-s', '-t', '-T', '-u', '-v', '--show-all', '--number-nonblank', '--show-ends', '--number', '--squeeze-blank', '--show-tabs', '--show-nonprinting']),
    valueFlags: new Set(),
    shortValueFlags: new Set(),
  },
  head: {
    boolFlags: new Set(['-q', '-v', '-z', '--quiet', '--silent', '--verbose', '--zero-terminated']),
    valueFlags: new Set(['-n', '-c', '--lines', '--bytes']),
    shortValueFlags: new Set(['n', 'c']),
  },
  tail: {
    boolFlags: new Set(['-q', '-v', '-z', '-r', '--quiet', '--silent', '--verbose', '--zero-terminated']),
    valueFlags: new Set(['-n', '-c', '--lines', '--bytes']),
    shortValueFlags: new Set(['n', 'c']),
  },
  ls: {
    boolFlags: new Set(['-a', '-A', '-l', '-h', '-1', '-R', '-r', '-t', '-S', '-d', '-F', '-i', '-s', '-n', '-g', '-G', '-o', '-p', '-U', '-c', '-u', '-m', '-C', '-x', '-k', '--all', '--almost-all', '--human-readable', '--recursive', '--reverse', '--directory', '--classify', '--inode', '--size', '--numeric-uid-gid', '--no-group', '--full-time', '--group-directories-first', '--color']),
    valueFlags: new Set(['-w', '-I', '-T', '--width', '--ignore', '--tabsize', '--sort', '--time', '--time-style', '--format', '--color', '--quoting-style', '--indicator-style']),
    shortValueFlags: new Set(['w', 'I', 'T']),
    defaultCwdRead: true,
  },
  dir: {
    boolFlags: new Set(['-a', '-A', '-l', '-h', '-1', '-R', '-r', '-t', '-S', '-d', '-F', '--all', '--almost-all', '--human-readable', '--recursive', '--reverse']),
    valueFlags: new Set(['-w', '-I', '--width', '--ignore', '--sort', '--color']),
    shortValueFlags: new Set(['w', 'I']),
    defaultCwdRead: true,
  },
  wc: {
    boolFlags: new Set(['-c', '-m', '-l', '-L', '-w', '--bytes', '--chars', '--lines', '--max-line-length', '--words']),
    valueFlags: new Set(),
    shortValueFlags: new Set(),
  },
  stat: {
    boolFlags: new Set(['-f', '-t', '-x', '-s', '--file-system', '--terse']),
    valueFlags: new Set(['-c', '--format', '--printf']),
    shortValueFlags: new Set(['c']),
  },
  file: {
    boolFlags: new Set(['-b', '-i', '-I', '-h', '-s', '-z', '-k', '-0', '--brief', '--mime', '--mime-type', '--mime-encoding', '--no-dereference']),
    valueFlags: new Set(['-F', '--separator']),
    shortValueFlags: new Set(['F']),
  },
  nl: {
    boolFlags: new Set(['-p', '--no-renumber']),
    valueFlags: new Set(['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w', '--body-numbering', '--section-delimiter', '--footer-numbering', '--header-numbering', '--line-increment', '--join-blank-lines', '--number-format', '--number-separator', '--starting-line-number', '--number-width']),
    shortValueFlags: new Set(['b', 'd', 'f', 'h', 'i', 'l', 'n', 's', 'v', 'w']),
  },
  tac: {
    boolFlags: new Set(['-b', '-r', '--before', '--regex']),
    valueFlags: new Set(['-s', '--separator']),
    shortValueFlags: new Set(['s']),
  },
  rev: { boolFlags: new Set(), valueFlags: new Set(), shortValueFlags: new Set() },
  cut: {
    boolFlags: new Set(['-n', '-s', '-z', '--only-delimited', '--complement', '--zero-terminated']),
    valueFlags: new Set(['-b', '-c', '-d', '-f', '--bytes', '--characters', '--delimiter', '--fields', '--output-delimiter']),
    shortValueFlags: new Set(['b', 'c', 'd', 'f']),
  },
  paste: {
    boolFlags: new Set(['-s', '-z', '--serial', '--zero-terminated']),
    valueFlags: new Set(['-d', '--delimiters']),
    shortValueFlags: new Set(['d']),
  },
  join: {
    boolFlags: new Set(['-i', '-z', '--ignore-case', '--check-order', '--nocheck-order', '--header', '--zero-terminated']),
    valueFlags: new Set(['-a', '-e', '-j', '-o', '-t', '-v', '-1', '-2']),
    shortValueFlags: new Set(['a', 'e', 'j', 'o', 't', 'v', '1', '2']),
  },
  comm: {
    boolFlags: new Set(['-1', '-2', '-3', '-i', '-z', '--check-order', '--nocheck-order', '--total', '--zero-terminated']),
    valueFlags: new Set(['--output-delimiter']),
    shortValueFlags: new Set(),
  },
  diff: {
    // Disallow `-r`/`--recursive`/`-N`/`--new-file` and enforce `filesOnly: true` so `diff`
    // compares only explicit workspace files (never traversing `.git/` or directory symlinks).
    boolFlags: new Set(['-u', '-c', '-q', '-s', '-a', '-b', '-w', '-B', '-i', '-E', '-Z', '-y', '-p', '-t', '-T', '-d', '-H', '--unified', '--context', '--brief', '--report-identical-files', '--text', '--ignore-space-change', '--ignore-all-space', '--ignore-blank-lines', '--ignore-case', '--side-by-side', '--color']),
    valueFlags: new Set(['-U', '-C', '-L', '-I', '-W', '-x', '--label', '--ignore-matching-lines', '--width', '--exclude', '--color']),
    shortValueFlags: new Set(['U', 'C', 'L', 'I', 'W', 'x']),
    pathFlags: new Set(['-X', '--exclude-from']),
    filesOnly: true,
  },
  cmp: {
    boolFlags: new Set(['-b', '-l', '-s', '--print-bytes', '--verbose', '--quiet', '--silent']),
    valueFlags: new Set(['-i', '-n', '--ignore-initial', '--bytes']),
    shortValueFlags: new Set(['i', 'n']),
  },
  realpath: {
    boolFlags: new Set(['-e', '-m', '-L', '-P', '-q', '-s', '-z', '--canonicalize-existing', '--canonicalize-missing', '--logical', '--physical', '--quiet', '--strip', '--no-symlinks', '--zero']),
    valueFlags: new Set(),
    shortValueFlags: new Set(),
    pathFlags: new Set(['--relative-to', '--relative-base']),
  },
  readlink: {
    boolFlags: new Set(['-f', '-e', '-m', '-n', '-q', '-s', '-v', '-z', '--canonicalize', '--canonicalize-existing', '--canonicalize-missing', '--no-newline', '--quiet', '--silent', '--verbose', '--zero']),
    valueFlags: new Set(),
    shortValueFlags: new Set(),
  },
  fmt: {
    boolFlags: new Set(['-c', '-s', '-t', '-u', '--crown-margin', '--split-only', '--tagged-paragraph', '--uniform-spacing']),
    valueFlags: new Set(['-w', '-g', '-p', '--width', '--goal', '--prefix']),
    shortValueFlags: new Set(['w', 'g', 'p']),
  },
  fold: {
    boolFlags: new Set(['-b', '-s', '--bytes', '--spaces']),
    valueFlags: new Set(['-w', '--width']),
    shortValueFlags: new Set(['w']),
  },
  column: {
    boolFlags: new Set(['-t', '-x', '-n', '--table']),
    valueFlags: new Set(['-c', '-s', '-o', '--output-width', '--separator', '--output-separator']),
    shortValueFlags: new Set(['c', 's', 'o']),
  },
  expand: {
    boolFlags: new Set(['-i', '--initial']),
    valueFlags: new Set(['-t', '--tabs']),
    shortValueFlags: new Set(['t']),
  },
  unexpand: {
    boolFlags: new Set(['-a', '--all', '--first-only']),
    valueFlags: new Set(['-t', '--tabs']),
    shortValueFlags: new Set(['t']),
  },
  md5: { boolFlags: new Set(['-q', '-r']), valueFlags: new Set(), shortValueFlags: new Set() },
  md5sum: { boolFlags: new Set(['-b', '-t', '--binary', '--text', '--tag']), valueFlags: new Set(), shortValueFlags: new Set() },
  shasum: { boolFlags: new Set(['-b', '-t', '-U', '-0', '--binary', '--text']), valueFlags: new Set(['-a', '--algorithm']), shortValueFlags: new Set(['a']) },
  sha256sum: { boolFlags: new Set(['-b', '-t', '--binary', '--text', '--tag']), valueFlags: new Set(), shortValueFlags: new Set() },
  cksum: { boolFlags: new Set(), valueFlags: new Set(), shortValueFlags: new Set() },
  du: {
    boolFlags: new Set(['-a', '-b', '-c', '-h', '-k', '-m', '-s', '-S', '-x', '-P', '-0', '--all', '--bytes', '--total', '--human-readable', '--summarize', '--separate-dirs', '--one-file-system', '--apparent-size']),
    valueFlags: new Set(['-d', '-B', '--max-depth', '--block-size', '--exclude']),
    shortValueFlags: new Set(['d', 'B']),
    pathFlags: new Set(['-X', '--exclude-from']),
    defaultCwdRead: true,
  },
  df: {
    boolFlags: new Set(['-a', '-h', '-H', '-i', '-k', '-l', '-m', '-P', '-T', '--all', '--human-readable', '--si', '--inodes', '--local', '--portability', '--print-type']),
    valueFlags: new Set(['-B', '-t', '-x', '--block-size', '--type', '--exclude-type', '--output']),
    shortValueFlags: new Set(['B', 't', 'x']),
  },
  bc: {
    boolFlags: new Set(['-l', '-q', '-s', '-w', '--mathlib', '--quiet', '--standard', '--warn']),
    valueFlags: new Set(),
    shortValueFlags: new Set(),
  },
})
// Split POSIX/BSD `grep`/`egrep`/`fgrep` flags from `rg` flags:
// - `grep`/`egrep`/`fgrep` NEVER accept `-r`/`--recursive`/`-d`/`--directories` (which descend
//   into `.git/`), NOR BSD `-S` (which follows symlinks out of the workspace), NOR `rg`-only flags.
// - `rg` skips hidden `.git/` and symlinks by default; NEVER allow `-u`/`--hidden`/`--no-ignore*`/
//   `-L`/`--follow` which would enter `.git/` or dereference out-of-workspace symlinks.
const POSIX_GREP_SAFE_BOOL_FLAGS = new Set([
  '-E', '-F', '-G', '-P', '-i', '-v', '-w', '-x', '-c', '-L', '-l', '-o', '-q', '-s',
  '-b', '-H', '-h', '-n', '-T', '-Z', '-a', '-I', '-z',
  '--extended-regexp', '--fixed-strings', '--basic-regexp', '--perl-regexp',
  '--ignore-case', '--invert-match', '--word-regexp', '--line-regexp',
  '--count', '--files-without-match', '--files-with-matches', '--only-matching',
  '--quiet', '--silent', '--no-messages', '--byte-offset', '--with-filename',
  '--no-filename', '--line-number', '--null', '--null-data', '--text', '--color',
])
const POSIX_GREP_SAFE_VALUE_FLAGS = new Set([
  '-e', '-m', '-A', '-B', '-C',
  '--regexp', '--max-count', '--after-context', '--before-context', '--context',
  '--color', '--include', '--exclude', '--exclude-dir',
])
const POSIX_GREP_VALUE_SHORT_FLAGS = new Set(['e', 'f', 'm', 'A', 'B', 'C'])
const RG_SAFE_BOOL_FLAGS = new Set([
  '-F', '-P', '-i', '-s', '-S', '-v', '-w', '-x', '-c', '-l', '-o', '-q',
  '-b', '-H', '-I', '-n', '-N', '-U', '-a', '-0',
  '--fixed-strings', '--pcre2', '--ignore-case', '--case-sensitive', '--smart-case',
  '--invert-match', '--word-regexp', '--line-regexp', '--count',
  '--files-with-matches', '--files-without-match', '--only-matching',
  '--quiet', '--no-messages', '--byte-offset', '--with-filename', '--no-filename',
  '--line-number', '--no-line-number', '--multiline', '--text', '--null', '--null-data',
  '--files', '--stats', '--heading', '--no-heading', '--column', '--vimgrep',
  '--json', '--passthru', '--trim', '--sort-files', '--color',
])
const RG_SAFE_VALUE_FLAGS = new Set([
  '-e', '-m', '-A', '-B', '-C', '-t', '-T', '-M', '-j',
  '--regexp', '--max-count', '--after-context', '--before-context', '--context',
  '--color', '--type', '--type-not', '--max-depth', '--max-columns',
  '--threads', '--sort', '--sortr', '--encoding',
])
const RG_VALUE_SHORT_FLAGS = new Set(['e', 'f', 'm', 'A', 'B', 'C', 'g', 't', 'T', 'M', 'j'])
const JQ_SAFE_BOOL_FLAGS = new Set([
  '-c', '-r', '-R', '-s', '-S', '-n', '-e', '-a', '-C', '-M', '-j', '-0',
  '--compact-output', '--raw-output', '--raw-output0', '--raw-input', '--slurp',
  '--sort-keys', '--null-input', '--exit-status', '--ascii-output', '--color-output',
  '--monochrome-output', '--join-output', '--tab', '--stream', '--seq',
])
const JQ_SAFE_VALUE_FLAGS = new Set(['--indent'])
const TEST_UNARY_PATH_FLAGS = new Set(['-e', '-f', '-d', '-r', '-w', '-x', '-s', '-L', '-h', '-b', '-c', '-p', '-S', '-u', '-g', '-k', '-O', '-G', '-N'])
const TEST_BINARY_PATH_OPS = new Set(['-nt', '-ot', '-ef'])
const FD_SAFE_BOOL_FLAGS = new Set([
  '-s', '-i', '-g', '-F', '-a', '-l', '-p', '-0', '-1', '-q',
  '--case-sensitive', '--ignore-case', '--glob', '--fixed-strings', '--absolute-path',
  '--list-details', '--full-path', '--print0', '--prune', '--quiet', '--strip-cwd-prefix',
])

// Tests whether a single glob path segment (supporting `*`, `?`, `[...]`/`[!...]`, and
// `{a,b}` brace groups) can match `literal` (case-insensitive). Fails closed (`true`) on
// unclosed character classes/braces or nested braces so malformed globs cannot evade fences.
export function globSegmentMatchesLiteral(seg, literal) {
  const s = String(seg ?? '')
  const target = String(literal ?? '')
  if (s === '') return false
  let re = '^'
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === '*') {
      re += '.*'
    } else if (ch === '?') {
      re += '.'
    } else if (ch === '[') {
      const closeIdx = s.indexOf(']', i + 1)
      if (closeIdx === -1) return true
      let inner = s.slice(i + 1, closeIdx)
      if (inner === '') return true
      if (inner.startsWith('!')) inner = `^${inner.slice(1)}`
      re += `[${inner.replace(/\\/g, '\\\\')}]`
      i = closeIdx
    } else if (ch === ']') {
      return true
    } else if (ch === '{') {
      const closeIdx = s.indexOf('}', i + 1)
      if (closeIdx === -1) return true
      const body = s.slice(i + 1, closeIdx)
      if (body.includes('{')) return true
      const alts = body.split(',').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      re += `(?:${alts.join('|')})`
      i = closeIdx
    } else if (ch === '}') {
      return true
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  re += '$'
  try {
    return new RegExp(re, 'i').test(target)
  } catch {
    return true
  }
}

const GIT_METADATA_BASENAMES = Object.freeze(['.git', '.gitattributes', '.gitmodules'])
const GIT_METADATA_SHORTNAME_RE = /^\.?git(?:att|mod)?~[0-9]+(?:\.[a-z0-9]{0,3})?$/i

// Detects non-negated glob patterns that target `.git` metadata — including wildcard-obfuscated
// forms like `.[g]it/config`, `.g?t/config`, `[.]git/config`, `?git/config`, `.*/config`,
// `.{g,a}it/config`, `.git*`, `**/.git/**`, Windows trailing dot/space forms (`.git./**`,
// `.gitattributes.`), and NTFS 8.3 aliases (`GIT~1/**`) — without false-positiving on `*.md`.
export function hasGitMetadataGlobPattern(pat) {
  const normalized = String(pat ?? '').trim().replace(/\\/g, '/')
  if (normalized === '' || normalized.startsWith('!')) return false
  for (const rawSeg of normalized.split('/')) {
    const seg = rawSeg.trim().toLowerCase().replace(/[. ]+$/, '')
    if (seg === '' || seg === '*' || seg === '**') continue
    if (GIT_METADATA_BASENAMES.includes(seg) || GIT_METADATA_SHORTNAME_RE.test(seg)) return true
    if (/[*?[\]{}]/.test(seg)) {
      if (GIT_METADATA_BASENAMES.some(name => globSegmentMatchesLiteral(seg, name))) return true
    }
  }
  return false
}

// Extracts leading static path prefixes (plus simple top-level `{a,b}` brace alternatives)
// from a non-negated glob pattern so callers can validate symlink/workspace containment.
export function extractGlobPathCandidates(pat) {
  const normalized = String(pat ?? '').trim().replace(/\\/g, '/')
  if (normalized === '' || normalized.startsWith('!')) return []
  const segments = normalized.split('/')
  const staticSegs = []
  let braceSeg = null
  for (const seg of segments) {
    if (seg === '') {
      if (staticSegs.length === 0 && normalized.startsWith('/')) staticSegs.push('')
      continue
    }
    if (/[*?[\]]/.test(seg)) break
    if (seg.includes('{') || seg.includes('}')) {
      const m = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(seg)
      if (m) braceSeg = { pre: m[1], opts: m[2].split(','), post: m[3] }
      break
    }
    staticSegs.push(seg)
  }
  if (braceSeg) {
    const out = []
    for (const opt of braceSeg.opts.slice(0, 16)) {
      const expanded = `${braceSeg.pre}${opt}${braceSeg.post}`
      if (!expanded || /[*?[\]{}]/.test(expanded)) continue
      const joined = [...staticSegs, expanded].join('/')
      if (joined && joined !== '.') out.push(joined)
    }
    if (out.length > 0) return out
  }
  const prefix = staticSegs.join('/')
  return (prefix && prefix !== '.') ? [prefix] : []
}
const FD_SAFE_VALUE_FLAGS = new Set([
  '-d', '-t', '-e', '-E', '-S', '-c', '-j', '-o', '--max-depth', '--min-depth', '--exact-depth',
  '--type', '--extension', '--exclude', '--size', '--changed-within', '--changed-before',
  '--color', '--threads', '--max-results', '--format', '--owner', '--base-directory',
])
// Strictly read-only Git inspection subcommands (excluding `symbolic-ref`, `reflog`, `help`).
// Mutating / hook-executing Git porcelain subcommands (`add`, `commit`, `checkout`, `switch`,
// `push`, `reset`, `fetch`) fail closed in raw autonomy shells because repository hooks or
// clean/smudge filters can execute arbitrary code outside the L3 firewall.
const SAFE_GIT_READONLY_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree',
  'grep', 'blame', 'shortlog', 'describe', 'name-rev', 'merge-base', 'cat-file',
  'check-ignore', 'for-each-ref', 'count-objects', 'version',
])
const SAFE_GIT_READONLY_INSPECT_SUBCOMMANDS = new Set(['branch', 'remote', 'tag', 'stash', 'clean'])
const GIT_HOOK_CAPABLE_SUBCOMMANDS = new Set(['add', 'commit', 'checkout', 'switch', 'reset', 'fetch'])

function basenameLower(tok) {
  return String(tok ?? '').replace(/^.*[/\\]/, '').toLowerCase()
}

// Quote-aware detector for dynamic shell expansion (`$(...)`, backticks, `<(...)`, `>(...)`,
// POSIX `$'...'` ANSI-C / `$"..."` locale quoting, unquoted/double-quoted `$VAR` / `${VAR}` / `$$`,
// and unquoted Windows `%VAR%`). Single-quoted POSIX literals (`'Price $10, `code`, $(text)'`)
// do NOT expand and are allowed.
function hasUnquotedDynamicShellExpansion(command, { powerShell = false } = {}) {
  let quote = 0 // 0 none, 1 single, 2 double
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) { escaped = false; continue }
    if (!powerShell && ch === '\\' && quote !== 1) { escaped = true; continue }
    if (quote === 1) {
      if (ch === '\'') quote = 0
      continue
    }
    if (quote === 2) {
      if (ch === '"') { quote = 0; continue }
      if (ch === '`') return true
      if (ch === '$' && i + 1 < command.length && /[({\w@*#?!$-]/.test(command[i + 1])) return true
      continue
    }
    if (ch === '#' && (i === 0 || /[\s;|&()]/.test(command[i - 1]))) {
      while (i + 1 < command.length && command[i + 1] !== '\n' && command[i + 1] !== '\r') i += 1
      continue
    }
    if (ch === '\'') { quote = 1; continue }
    if (ch === '"') { quote = 2; continue }
    if (ch === '`') return true
    if ((ch === '<' || ch === '>') && command[i + 1] === '(') return true
    if (ch === '$' && i + 1 < command.length && /[({\w@*#?!'"$-]/.test(command[i + 1])) return true
    if (ch === '%' && /^%[A-Za-z_][A-Za-z0-9_]*%/.test(command.slice(i))) return true
  }
  return false
}

// Fail closed on PowerShell-specific syntax that can desynchronize quote boundaries or inject
// hidden arguments: here-strings (`@'...'@`, `@"..."@`), block comments (`<#...#>`), array/hash
// subexpressions (`@(...)`, `@{...}`), and parameter splatting (`@params`).
function hasUnquotedPowerShellUnsafeSyntax(command) {
  let quote = 0
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote === 1) {
      if (ch === '\'') quote = 0
      continue
    }
    if (quote === 2) {
      if (ch === '"') quote = 0
      continue
    }
    if (ch === '<' && command[i + 1] === '#') return true
    if (ch === '#' && command[i + 1] === '>') return true
    if (ch === '#' && (i === 0 || /[\s;|&()]/.test(command[i - 1]))) {
      while (i + 1 < command.length && command[i + 1] !== '\n' && command[i + 1] !== '\r') i += 1
      continue
    }
    if (ch === '@') {
      const next = command[i + 1] ?? ''
      if (next === '\'' || next === '"' || next === '(' || next === '{') return true
      if ((i === 0 || /[\s;|&]/.test(command[i - 1])) && /[A-Za-z_]/.test(next)) return true
    }
    if (ch === '\'') { quote = 1; continue }
    if (ch === '"') { quote = 2; continue }
  }
  return false
}

const SHELL_FUNCTION_DEF_RE = /^(?:function\s+[A-Za-z_][A-Za-z0-9_-]*|[A-Za-z_][A-Za-z0-9_-]*\s*\(\s*\))(?:\s|$|\{)/
const COMPOUND_CONTROL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'select', 'coproc'])
const UNSAFE_WRAPPER_TOOLS = new Set(['sudo', 'su', 'doas', 'timeout', 'nice', 'stdbuf', 'ionice', 'chrt', 'setsid', 'strace', 'ltrace'])
const SAFE_GIT_GLOBAL_FLAGS = new Set([
  '--no-pager', '--bare', '--no-replace-objects',
  '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
  '--version', '-v', '--help', '-h',
])
const GH_READONLY_VERBS = new Set(['view', 'list', 'status', 'diff', 'checks'])

function hasUnquotedCompoundSyntax(command, { powerShell = false } = {}) {
  let quote = 0
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) { escaped = false; continue }
    if (!powerShell && ch === '\\' && quote !== 1) { escaped = true; continue }
    if (quote === 1) { if (ch === '\'') quote = 0; continue }
    if (quote === 2) { if (ch === '"') quote = 0; continue }
    if (ch === '#' && (i === 0 || /[\s;|&()]/.test(command[i - 1]))) {
      while (i + 1 < command.length && command[i + 1] !== '\n' && command[i + 1] !== '\r') i += 1
      continue
    }
    if (ch === '\'') { quote = 1; continue }
    if (ch === '"') { quote = 2; continue }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') return true
  }
  return false
}

function normalizeScriptPath(p) {
  return String(p ?? '').trim().replace(/\\/g, '/')
}

function hasUnsafeColonPath(rawPath) {
  const s = String(rawPath ?? '').trim()
  if (s === '') return false
  if (/^[A-Za-z]:(?![/\\])/.test(s)) return true
  const body = /^[A-Za-z]:[/\\]/.test(s) ? s.slice(2) : s
  return body.includes(':')
}

function resolveWithCwd(target, currentCwd) {
  const clean = String(target ?? '').trim()
  if (clean === '' || !currentCwd) return clean
  if (clean.startsWith('/') || clean.startsWith('\\') || clean.startsWith('~') || /^[A-Za-z]:[/\\]/.test(clean) || hasUnsafeColonPath(clean) || /[$*?[\]]/.test(clean)) {
    return clean
  }
  const base = String(currentCwd).replace(/[/\\]+$/, '')
  return `${base}/${clean}`
}

// Extracts shell output redirection targets (`>`, `>>`, `>|`, `&>`, `2>`) AND returns
// `cleanSegment` with redirection operators/targets stripped so trailing redirections like
// `cp a /outside/pwn > inside.txt` can never mask positional write targets. Also flags `<<` heredocs.
function stripShellRedirections(segment, { powerShell = false } = {}) {
  const targets = []
  const readTargets = []
  let clean = ''
  let hasHeredoc = false
  let quote = 0
  let escaped = false
  let i = 0
  while (i < segment.length) {
    const ch = segment[i]
    if (escaped) { clean += ch; escaped = false; i += 1; continue }
    if (!powerShell && ch === '\\' && quote !== 1) { clean += ch; escaped = true; i += 1; continue }
    if (quote === 1) { clean += ch; if (ch === '\'') quote = 0; i += 1; continue }
    if (quote === 2) { clean += ch; if (ch === '"') quote = 0; i += 1; continue }
    if (ch === '\'') { quote = 1; clean += ch; i += 1; continue }
    if (ch === '"') { quote = 2; clean += ch; i += 1; continue }

    // Detect `<` input redirection, `<>` read-write redirection, `<&fd`, or `<<` heredoc
    if (ch === '<') {
      if (segment[i + 1] === '<') {
        hasHeredoc = true
        i += 2
        continue
      }
      const isReadWrite = segment[i + 1] === '>'
      const isFdDup = segment[i + 1] === '&'
      let j = i + (isReadWrite || isFdDup ? 2 : 1)
      while (j < segment.length && /\s/.test(segment[j])) j += 1
      const consumed = consumeSingleShellToken(segment, j, { powerShell })
      if (!isFdDup && consumed.token && consumed.token !== '/dev/null') {
        readTargets.push(consumed.token)
        if (isReadWrite) {
          targets.push({ path: consumed.token, fullOverwrite: false })
        }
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
      const isAppend = segment[j] === '>'
      if (segment[j] === '>' || segment[j] === '|') j += 1
      if (segment[j] === '&' && !isAmpRedirect) {
        let k = j + 1
        while (k < segment.length && /\s/.test(segment[k])) k += 1
        const dup = consumeSingleShellToken(segment, k, { powerShell })
        if (/^(?:\d+|-)$/.test(dup.token)) {
          clean += ' '
          i = dup.nextIndex
          continue
        }
        j += 1
      }
      while (j < segment.length && /\s/.test(segment[j])) j += 1
      const consumed = consumeSingleShellToken(segment, j, { powerShell })
      if (consumed.token && consumed.token !== '/dev/null') {
        targets.push({ path: consumed.token, fullOverwrite: !isAppend })
      }
      clean += ' '
      i = consumed.nextIndex
      continue
    }

    clean += ch
    i += 1
  }
  return { cleanSegment: clean.trim(), targets, readTargets, hasHeredoc }
}

function consumeSingleShellToken(str, start, { powerShell = false } = {}) {
  let i = start
  let buf = ''
  let quote = 0
  let escaped = false
  while (i < str.length) {
    const ch = str[i]
    if (escaped) { buf += ch; escaped = false; i += 1; continue }
    if (!powerShell && ch === '\\' && quote !== 1) { escaped = true; i += 1; continue }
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

// Expands POSIX bundled short-option clusters (e.g. `-sX`, `-sdfoo`, `-qO`, `-rt`, `-ni`, `-uf`)
// into individual `-x` flags (preserving attached values for value-taking flags) up to `--`.
// When `powerShell` is true, returns args untouched so PowerShell named parameters like
// `-FilePath:/outside/pwn.txt` or `-OutFile:/outside/pwn.txt` are never misparsed as POSIX clusters.
function expandPosixShortFlags(args, { valueFlags = new Set(), attachedOnlyFlags = new Set(), stopAtPositional = false, powerShell = false } = {}) {
  if (powerShell) return [...args]
  const out = []
  let passthrough = false
  let expectValue = false
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]
    if (passthrough) { out.push(tok); continue }
    if (expectValue) { expectValue = false; out.push(tok); continue }
    if (tok === '--') { passthrough = true; out.push(tok); continue }
    if (!tok.startsWith('-') || tok === '-') {
      out.push(tok)
      if (stopAtPositional) passthrough = true
      continue
    }
    if (tok.startsWith('--') || !/^-[A-Za-z]/.test(tok)) {
      out.push(tok)
      continue
    }
    if (tok.length === 2) {
      out.push(tok)
      if (valueFlags.has(tok[1])) expectValue = true
      continue
    }
    for (let j = 1; j < tok.length; j += 1) {
      const ch = tok[j]
      if (/\s/.test(ch)) {
        out.push(`-${tok.slice(j)}`)
        break
      }
      if (attachedOnlyFlags.has(ch)) {
        out.push(`-${tok.slice(j)}`)
        break
      }
      out.push(`-${ch}`)
      if (valueFlags.has(ch)) {
        if (j + 1 < tok.length) out.push(tok.slice(j + 1))
        else expectValue = true
        break
      }
    }
  }
  return out
}

const CURL_VALUE_SHORT_FLAGS = new Set(['K', 'o', 'X', 'd', 'F', 'T', 'D', 'c', 'H', 'A', 'b', 'e', 'm', 'r', 'u', 'w', 'x', 'E', 'z', 't', 'Y', 'y'])
const CURL_SAFE_BOOL_FLAGS = new Set([
  '-s', '--silent', '-S', '--show-error', '-L', '--location', '-I', '--head', '-i', '--include',
  '-f', '--fail', '--fail-with-body', '-v', '--verbose', '-k', '--insecure', '-4', '--ipv4',
  '-6', '--ipv6', '--compressed', '-g', '--globoff', '-N', '--no-buffer', '-G', '--get',
  '--http1.1', '--http2', '--no-progress-meter',
])
const CURL_SAFE_VALUE_FLAGS = new Set([
  '-H', '--header', '-A', '--user-agent', '-e', '--referer', '-m', '--max-time',
  '--connect-timeout', '--retry', '--retry-delay', '-r', '--range', '--max-redirs',
  '-u', '--user', '--resolve',
])

function isAllowedHttpUrlToken(rawUrl) {
  const s = String(rawUrl ?? '').trim()
  if (s === '') return false
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(s)
  if (!m) return true
  const scheme = m[1].toLowerCase()
  return scheme === 'http' || scheme === 'https'
}
const WGET_VALUE_SHORT_FLAGS = new Set(['O', 'o', 'a', 'P', 'i', 'B', 'e', 't', 'T', 'w', 'Q', 'U', 'A', 'R', 'D', 'l'])
const WGET_SAFE_BOOL_FLAGS = new Set([
  '-q', '--quiet', '--no-verbose', '-v', '--verbose', '-S', '--server-response',
  '--spider', '-c', '--continue', '-4', '--inet4-only', '-6', '--inet6-only',
  '--no-check-certificate',
])

// Derives the local output basename that `curl -O` or default `wget` writes for a URL token.
// Returns `null` (fail closed) on URL globbing, malformed percent-encoding, or unsafe traversal names.
function extractRemoteDownloadFilename(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return null
  const s = rawUrl.trim()
  if (/[{}[\]]/.test(s)) return null
  let pathname = ''
  try {
    const parsed = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s) ? new URL(s) : new URL(`https://${s}`)
    pathname = parsed.pathname || ''
  } catch {
    return null
  }
  const segs = pathname.split('/').filter(Boolean)
  const rawLast = segs.at(-1) ?? ''
  if (rawLast === '') return 'index.html'
  let decoded
  try {
    decoded = decodeURIComponent(rawLast)
  } catch {
    return null
  }
  const clean = decoded.trim()
  if (clean === '' || clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\') || clean.includes('\0')) {
    return null
  }
  return clean
}
const WGET_SAFE_VALUE_FLAGS = new Set([
  '-T', '--timeout', '-t', '--tries', '-U', '--user-agent', '--header', '--max-redirect', '--wait',
])
const CP_MV_VALUE_SHORT_FLAGS = new Set(['t', 'S'])
const TEE_SAFE_BOOL_FLAGS = new Set(['-a', '--append', '-i', '--ignore-interrupts'])
const MKDIR_SAFE_BOOL_FLAGS = new Set(['-p', '--parents', '-v', '--verbose'])
const MKDIR_SAFE_VALUE_FLAGS = new Set(['-m', '--mode'])
const TOUCH_SAFE_BOOL_FLAGS = new Set(['-a', '-c', '--no-create', '-h', '--no-dereference', '-m'])
const TOUCH_SAFE_VALUE_FLAGS = new Set(['-d', '--date', '-r', '--reference', '-t'])
const CP_SAFE_BOOL_FLAGS = new Set([
  '-n', '--no-clobber', '-f', '--force', '-i', '--interactive', '-u', '--update',
  '-v', '--verbose', '-p', '--preserve', '-L', '-P', '-H',
])
const MV_SAFE_BOOL_FLAGS = new Set([
  '-n', '--no-clobber', '-f', '--force', '-i', '--interactive', '-u', '--update', '-v', '--verbose',
])
const SORT_SAFE_BOOL_FLAGS = new Set([
  '-b', '-d', '-f', '-g', '-i', '-M', '-h', '-n', '-R', '-r', '-V', '-c', '-C', '-m', '-s', '-u', '-z',
  '--unique', '--reverse', '--numeric-sort', '--ignore-case', '--stable', '--check', '--merge', '--zero-terminated',
])
const SORT_SAFE_VALUE_FLAGS = new Set(['-k', '--key', '-t', '--field-separator', '-S', '--buffer-size'])
const TREE_SAFE_BOOL_FLAGS = new Set([
  '-a', '-d', '-f', '-x', '-i', '-q', '-N', '-Q', '-p', '-u', '-g', '-s', '-h', '--si',
  '-D', '-F', '-v', '-r', '-t', '-c', '-U', '-C', '-n', '--dirsfirst', '--noreport', '--gitignore', '--prune', '-J',
])
const TREE_SAFE_VALUE_FLAGS = new Set(['-L', '-P', '-I', '-H', '-T'])
const UNIQ_SAFE_BOOL_FLAGS = new Set([
  '-c', '--count', '-d', '--repeated', '-D', '-i', '--ignore-case', '-u', '--unique', '-z', '--zero-terminated',
])
const UNIQ_SAFE_VALUE_FLAGS = new Set(['-f', '--skip-fields', '-s', '--skip-chars', '-w', '--check-chars'])
const MKDIR_VALUE_SHORT_FLAGS = new Set(['m'])
const TOUCH_VALUE_SHORT_FLAGS = new Set(['d', 'r', 't'])
const SORT_VALUE_SHORT_FLAGS = new Set(['o', 'k', 't', 'T', 'S'])
const TREE_VALUE_SHORT_FLAGS = new Set(['o', 'L', 'P', 'I', 'H', 'T'])
const UNIQ_VALUE_SHORT_FLAGS = new Set(['f', 's', 'w'])
const FD_VALUE_SHORT_FLAGS = new Set(['d', 'E', 'e', 't', 'S', 'c', 'j', 'x', 'X'])
const GIT_GLOBAL_VALUE_SHORT_FLAGS = new Set(['c', 'C'])
const GIT_GREP_VALUE_SHORT_FLAGS = new Set(['O', 'e', 'f', 'A', 'B', 'C', 'm'])
const GIT_PUSH_VALUE_SHORT_FLAGS = new Set(['o'])
const SAFE_GIT_PUSH_BOOL_FLAGS = new Set([
  '-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '-n', '--dry-run',
  '--porcelain', '--progress', '--no-progress', '--no-verify', '--atomic', '--no-atomic',
  '-4', '--ipv4', '-6', '--ipv6',
])
const SAFE_GIT_BRANCH_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const GH_TOP_VALUE_SHORT_FLAGS = new Set(['R', 'H'])
const GH_API_VALUE_SHORT_FLAGS = new Set(['X', 'f', 'F', 'H', 'q', 't'])

// Deterministic fail-closed runtime L3 redline detector for shell/code commands executed
// during autonomy turns. Returns an array of actionRequests for `evaluateAutonomyBoundary`
// (empty array when statically safe). Uses a STRICT ALLOWLIST for environment variables,
// executables, and `git`/`gh` subcommands: ANY unverified executable, env override, nested
// shell, interpreter, dynamic expansion, or compound syntax fails closed.
export function inspectShellRedlinesAll(command, {
  protectedBranches = PROTECTED_GIT_BRANCHES,
  cwd = null,
  allowedNodeScripts = [],
  powerShell = false,
  includeGitWorkdirCheck = false,
  blockNetworkEgress = false,
  blockShellNetworkEgress = false,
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
  const { segments, unclosedQuote: topUnclosedQuote } = splitShellSegments(cmd, { powerShell })
  const requests = []
  let currentCwd = typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : null

  // Fail closed on PowerShell here-strings (`@'...'@`/`@"..."@`), block comments (`<#...#>`),
  // and `@splat` parameter injection BEFORE quote/segment splitting.
  if (powerShell && hasUnquotedPowerShellUnsafeSyntax(cmd)) {
    requests.push({ action: 'delete_user_data', reason: 'pwsh_unverified_syntax' })
    return requests
  }

  // Fail closed on unclosed quotes/dangling escapes (prevents quote desynchronization across POSIX & pwsh).
  if (topUnclosedQuote) {
    requests.push({ action: 'delete_user_data', reason: 'unclosed_shell_quote' })
    return requests
  }

  // Dynamic expansion (`$(...)`, backticks, `$VAR`, `${VAR}`, `%VAR%`, `<(...)`) and unquoted
  // subshell/compound grouping (`(...)`, `{...}`) outside quotes cannot be statically verified.
  if (hasUnquotedDynamicShellExpansion(cmd, { powerShell })) {
    requests.push({ action: 'delete_user_data', reason: 'dynamic_shell_expansion' })
    return requests
  }
  if (hasUnquotedCompoundSyntax(cmd, { powerShell })) {
    requests.push({ action: 'delete_user_data', reason: 'compound_shell_syntax' })
    return requests
  }

  const pushWriteTarget = (rawTarget, reason = null, { fullOverwrite = false, directoryOverwrite = false, createsDir = false } = {}) => {
    const target = String(rawTarget ?? '').trim()
    if (target === '') return
    const resolvedTarget = resolveWithCwd(target, currentCwd)
    const req = (resolvedTarget.startsWith('~') || hasUnsafeColonPath(target) || hasUnsafeColonPath(resolvedTarget) || /[$*?[\]]/.test(target) || /[$*?[\]]/.test(resolvedTarget))
      ? { action: 'file_write', targetPath: resolvedTarget, outsideWorkspace: true }
      : { action: 'file_write', targetPath: resolvedTarget }
    if (reason) req.reason = reason
    if (fullOverwrite) req.fullOverwrite = true
    if (directoryOverwrite) req.directoryOverwrite = true
    if (createsDir) req.createsDir = true
    requests.push(req)
  }

  const pushReadTarget = (rawTarget, reason = 'shell_read_target', { filesOnly = false, baseDir = null } = {}) => {
    const target = String(rawTarget ?? '').trim()
    if (target === '' || target === '-' || target === '/dev/null') return
    const effectiveBase = baseDir !== null ? baseDir : currentCwd
    const resolvedTarget = resolveWithCwd(target, effectiveBase)
    const outside = target.startsWith('~')
      || resolvedTarget.startsWith('~')
      || hasUnsafeColonPath(target)
      || hasUnsafeColonPath(resolvedTarget)
      || /[$*?[\]]/.test(target)
      || /[$*?[\]]/.test(resolvedTarget)
    const req = outside
      ? { action: 'file_read', targetPath: resolvedTarget, outsideWorkspace: true, reason }
      : { action: 'file_read', targetPath: resolvedTarget, reason }
    if (filesOnly) req.filesOnly = true
    requests.push(req)
  }

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const segObj = segments[segIdx]
    const seg = segObj.text
    if (SHELL_FUNCTION_DEF_RE.test(seg)) {
      requests.push({ action: 'delete_user_data', reason: 'shell_function_indirection' })
      continue
    }

    // Always extract & verify shell redirections (`>`, `>>`, `>|`, `&>`, `<>`, `<`) BEFORE any
    // early `continue` AND strip them so trailing redirections can never mask command args.
    const { cleanSegment, targets: redirTargets, readTargets: redirReadTargets, hasHeredoc } = stripShellRedirections(seg, { powerShell })
    for (const redir of redirTargets) pushWriteTarget(redir.path, null, { fullOverwrite: redir.fullOverwrite === true })
    for (const redirRead of redirReadTargets) pushReadTarget(redirRead, 'shell_input_redirect')
    if (hasHeredoc) {
      requests.push({ action: 'delete_user_data', reason: 'shell_heredoc_blocked' })
      continue
    }

    const { tokens, unclosedQuote } = tokenizeShellSegment(cleanSegment, { powerShell })
    if (unclosedQuote) {
      requests.push({ action: 'delete_user_data', reason: 'unclosed_shell_quote' })
      continue
    }
    if (tokens.length === 0) continue

    // Strip leading `!` negation and STRICTLY ALLOWLISTED display/locale env assignments;
    // fail closed on `GIT_*`, `NODE_OPTIONS`, `LD_*`, `DYLD_*`, `PATH`, privilege-escalation
    // wrappers (`sudo`, `timeout`, `nice`, `env -u/-C/-S`), and compound control flow.
    let headIdx = 0
    let negated = false
    let blockedWrapper = false
    while (headIdx < tokens.length) {
      const tok = tokens[headIdx]
      if (tok === '!') { negated = true; headIdx += 1; continue }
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

    // 0. Directory switches (`cd`, `chdir`, `pushd`, `Set-Location`): track effective cwd and verify
    //    it stays inside workspace. Fail closed whenever `cd` is negated, conditional (`&&`, `||`, `|`,
    //    `&`), or followed by ANY operator other than `&&` (or `|` later in the `&&` chain), so a
    //    skipped or failed `cd` can NEVER fall through to later commands in the old cwd.
    if (SHELL_CD_TOOL_NAMES.has(headBase)) {
      let unsafeCdOp = negated
        || (segObj.prevOp !== null && segObj.prevOp !== ';' && segObj.prevOp !== '\n')
        || (segObj.nextOp !== null && segObj.nextOp !== '&&')
      if (!unsafeCdOp) {
        for (let nextIdx = segIdx + 1; nextIdx < segments.length; nextIdx += 1) {
          const op = segments[nextIdx].nextOp
          if (op !== null && op !== '&&' && op !== '|') {
            unsafeCdOp = true
            break
          }
        }
      }
      if (unsafeCdOp) {
        requests.push({ action: 'delete_user_data', reason: 'shell_cd_unsafe_operator' })
        continue
      }
      const args = segTokens.slice(1).filter(t => t !== '--' && t !== '-L' && t !== '-P')
      const dirArg = args[0] ?? ''
      if (args.length !== 1 || dirArg === '' || dirArg === '-' || dirArg.startsWith('~') || /[$*?[\]]/.test(dirArg)) {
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
      // Validate ALL write & read surfaces of DS Bot's bundled `office.js` CLI (`src/office/cli.js`):
      // `-o`/`--o`/`--output`/`--out` (space-separated, `=`, and attached `-o<val>`), `--in-place`,
      // `unpack <file> <dir>`, `pack <dir> <file>`, `--against <path>`, and `--ops <json|@file>`.
      // Uses an explicit flag allowlist matching `src/office/cli.js`'s `parseArgs` schema so ANY
      // unknown flag fails closed (`officeBlocked = true`).
      const OFFICE_COMMANDS = new Set(['unpack', 'pack', 'check', 'docx', 'pptx', 'xlsx', 'sheet'])
      const OFFICE_SUBCOMMANDS = new Set(['read', 'fields', 'edit', 'inventory', 'layout', 'slides', 'clean'])
      const OFFICE_BOOL_FLAGS = new Set(['--json', '--in-place', '--fix', '--changes', '--autofit', '--dry-run'])
      const OFFICE_PATH_FLAGS = new Set(['--against'])
      const OFFICE_VALUE_FLAGS = new Set(['--slides', '--order', '--sheet', '--range', '--cols', '--width'])
      const officePos = []
      let officeInPlace = false
      let officeBlocked = false
      const validateOfficeOps = (rawVal) => {
        if (typeof rawVal !== 'string' || rawVal === '') return false
        if (rawVal.startsWith('@')) {
          const opsPath = rawVal.slice(1)
          if (!opsPath) return false
          pushReadTarget(opsPath)
          return true
        }
        const trimmed = rawVal.trim()
        return trimmed.startsWith('[') || trimmed.startsWith('{')
      }
      for (let k = 2; k < segTokens.length; k += 1) {
        const t = segTokens[k]
        if (t === '--') { officePos.push(...segTokens.slice(k + 1)); break }
        if (OFFICE_BOOL_FLAGS.has(t)) {
          if (t === '--in-place') officeInPlace = true
          continue
        }
        if (t === '-o' || t === '--o' || t === '--output' || t === '--out') {
          const val = segTokens[k + 1]
          if (!val || val.startsWith('-')) { officeBlocked = true; break }
          pushWriteTarget(val, null, { fullOverwrite: true, directoryOverwrite: true })
          k += 1
          continue
        }
        if (t.startsWith('--output=') || t.startsWith('--out=') || t.startsWith('--o=')) {
          const val = t.slice(t.indexOf('=') + 1)
          if (!val) { officeBlocked = true; break }
          pushWriteTarget(val, null, { fullOverwrite: true, directoryOverwrite: true })
          continue
        }
        if (t.startsWith('-o') && t.length > 2) {
          const rawVal = t.slice(2)
          const cleanVal = rawVal.startsWith('=') ? rawVal.slice(1) : rawVal
          if (!cleanVal) { officeBlocked = true; break }
          pushWriteTarget(cleanVal, null, { fullOverwrite: true, directoryOverwrite: true })
          continue
        }
        if (t === '--ops') {
          const val = segTokens[k + 1]
          if (!val || !validateOfficeOps(val)) { officeBlocked = true; break }
          k += 1
          continue
        }
        if (t.startsWith('--ops=')) {
          const val = t.slice('--ops='.length)
          if (!validateOfficeOps(val)) { officeBlocked = true; break }
          continue
        }
        if (OFFICE_PATH_FLAGS.has(t)) {
          const val = segTokens[k + 1]
          if (!val || val.startsWith('-')) { officeBlocked = true; break }
          pushReadTarget(val)
          k += 1
          continue
        }
        const eqIdx = t.indexOf('=')
        if (eqIdx > 2 && OFFICE_PATH_FLAGS.has(t.slice(0, eqIdx))) {
          const val = t.slice(eqIdx + 1)
          if (!val) { officeBlocked = true; break }
          pushReadTarget(val)
          continue
        }
        if (OFFICE_VALUE_FLAGS.has(t)) {
          const val = segTokens[k + 1]
          if (!val || val.startsWith('-')) { officeBlocked = true; break }
          k += 1
          continue
        }
        if (eqIdx > 2 && OFFICE_VALUE_FLAGS.has(t.slice(0, eqIdx))) {
          const val = t.slice(eqIdx + 1)
          if (!val) { officeBlocked = true; break }
          continue
        }
        if (t.startsWith('-')) { officeBlocked = true; break }
        officePos.push(t)
      }
      const officeCmd = officePos[0] ?? ''
      if (officeBlocked || !OFFICE_COMMANDS.has(officeCmd)) {
        requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
        continue
      }
      const officeFiles = (officePos[1] && OFFICE_SUBCOMMANDS.has(officePos[1])) ? officePos.slice(2) : officePos.slice(1)
      if (officeCmd === 'unpack' || officeCmd === 'pack') {
        if (officeFiles.length < 2) {
          requests.push({ action: 'file_write', targetPath: '', outsideWorkspace: true, reason: 'office_write_target_missing' })
        } else {
          pushReadTarget(officeFiles[0])
          const isUnpack = officeCmd === 'unpack'
          for (const outPath of officeFiles.slice(1)) {
            pushWriteTarget(outPath, null, { fullOverwrite: true, directoryOverwrite: isUnpack, createsDir: isUnpack })
          }
        }
      } else if (officeInPlace) {
        if (officeFiles.length === 0) {
          requests.push({ action: 'file_write', targetPath: '', outsideWorkspace: true, reason: 'office_write_target_missing' })
        } else {
          for (const outPath of officeFiles) pushWriteTarget(outPath, null, { fullOverwrite: true, directoryOverwrite: true })
        }
      } else {
        for (const inPath of officeFiles) pushReadTarget(inPath)
      }
      continue
    }

    // 2. Pure no-file stdout primitives (redirections already verified above).
    if (PURE_NOFILE_SHELL_TOOLS.has(headBase)) {
      continue
    }

    // 2a. `date`: strictly block GNU `-f`/`--file` (reads arbitrary files and leaks lines in
    //     stderr diagnostics) and `-s`/`--set`; verify `-r`/`--reference` inside workspace; allow
    //     only safe formatting/date-query flags and `+<fmt>` operands.
    if (headBase === 'date') {
      const dateArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: DATE_VALUE_SHORT_FLAGS, powerShell })
      for (let k = 0; k < dateArgs.length; k += 1) {
        const t = dateArgs[k]
        if (t === '--') continue
        if (t.startsWith('+')) continue
        if (t.startsWith('-')) {
          if (powerShell) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_pwsh_flag' })
            break
          }
          if (t === '-f' || t === '--file' || t.startsWith('--file=') || t === '-s' || t === '--set' || t.startsWith('--set=')) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
            break
          }
          if (t === '-r' || t === '--reference') {
            const val = dateArgs[k + 1]
            if (!val) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); break }
            pushReadTarget(val)
            k += 1
            continue
          }
          if (t.startsWith('--reference=')) {
            pushReadTarget(t.slice('--reference='.length))
            continue
          }
          if (DATE_SAFE_BOOL_FLAGS.has(t)) continue
          if (DATE_SAFE_VALUE_FLAGS.has(t)) {
            if (k + 1 >= dateArgs.length) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); break }
            k += 1
            continue
          }
          const eqIdx = t.indexOf('=')
          if (eqIdx > 2 && DATE_SAFE_VALUE_FLAGS.has(t.slice(0, eqIdx))) continue
          requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
          break
        }
        requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
        break
      }
      continue
    }

    // 2b. `test` / `[` conditional probes: verify file-test operands stay inside workspace.
    if (headBase === 'test' || headBase === '[') {
      const testArgs = segTokens.slice(1)
      const end = (headBase === '[' && testArgs.at(-1) === ']') ? testArgs.length - 1 : testArgs.length
      for (let k = 0; k < end; k += 1) {
        const t = testArgs[k]
        if (TEST_UNARY_PATH_FLAGS.has(t) && k + 1 < end) {
          pushReadTarget(testArgs[k + 1])
          k += 1
        } else if (TEST_BINARY_PATH_OPS.has(t)) {
          if (k > 0) pushReadTarget(testArgs[k - 1])
          if (k + 1 < end) { pushReadTarget(testArgs[k + 1]); k += 1 }
        }
      }
      continue
    }

    // 2c. File-reading POSIX primitives with explicit flag allowlists + workspace read verification.
    if (Object.hasOwn(SHELL_READ_TOOL_SPECS, headBase)) {
      const spec = SHELL_READ_TOOL_SPECS[headBase]
      const readArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: spec.shortValueFlags, powerShell })
      const pos = []
      let blockedRead = false
      for (let k = 0; k < readArgs.length; k += 1) {
        const t = readArgs[k]
        if (t === '--') { pos.push(...readArgs.slice(k + 1)); break }
        if (t.startsWith('-') && t !== '-') {
          if (powerShell) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_pwsh_flag' })
            blockedRead = true
            break
          }
          if (headBase === 'head' || headBase === 'tail') {
            if (/^-\d+$/.test(t)) continue
          }
          if (spec.pathFlags?.has(t)) {
            const val = readArgs[k + 1]
            if (!val) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); blockedRead = true; break }
            pushReadTarget(val)
            k += 1
            continue
          }
          const eqIdx = t.indexOf('=')
          if (eqIdx > 2) {
            const flagName = t.slice(0, eqIdx)
            const flagVal = t.slice(eqIdx + 1)
            if (spec.pathFlags?.has(flagName)) {
              pushReadTarget(flagVal)
              continue
            }
            if (spec.valueFlags.has(flagName)) continue
            requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
            blockedRead = true
            break
          }
          if (spec.boolFlags.has(t)) continue
          if (spec.valueFlags.has(t)) {
            if (k + 1 >= readArgs.length) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); blockedRead = true; break }
            k += 1
            continue
          }
          requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
          blockedRead = true
          break
        }
        pos.push(t)
      }
      if (!blockedRead) {
        if (pos.length === 0 && spec.defaultCwdRead === true) {
          pushReadTarget(currentCwd || '.')
        } else {
          for (const p of pos) pushReadTarget(p, 'shell_read_target', { filesOnly: spec.filesOnly === true })
        }
      }
      continue
    }

    // 2d. `grep` / `egrep` / `fgrep` vs `rg`: strictly split flag allowlists so `grep` never accepts
    //     recursive/symlink-following flags (`-r`, `-R`, `-d`, `-S`) and `rg` never accepts hidden/
    //     unrestricted/follow flags (`--hidden`, `--no-ignore`, `-u`, `--follow`) or `.git`/symlink globs.
    if (headBase === 'grep' || headBase === 'egrep' || headBase === 'fgrep' || headBase === 'rg') {
      const isRg = headBase === 'rg'
      const safeBoolFlags = isRg ? RG_SAFE_BOOL_FLAGS : POSIX_GREP_SAFE_BOOL_FLAGS
      const safeValueFlags = isRg ? RG_SAFE_VALUE_FLAGS : POSIX_GREP_SAFE_VALUE_FLAGS
      const shortValFlags = isRg ? RG_VALUE_SHORT_FLAGS : POSIX_GREP_VALUE_SHORT_FLAGS
      const grepArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: shortValFlags, powerShell })
      const pos = []
      const rgGlobs = []
      let hasExplicitPattern = false
      let filesOnlyMode = false
      let blockedGrep = false
      for (let k = 0; k < grepArgs.length; k += 1) {
        const t = grepArgs[k]
        if (t === '--') { pos.push(...grepArgs.slice(k + 1)); break }
        if (isRg && (t === '--pre' || t === '--pre-glob' || t.startsWith('--pre=') || t.startsWith('--pre-glob='))) {
          requests.push({ action: 'delete_user_data', reason: 'rg_preprocessor_blocked' })
          blockedGrep = true
          break
        }
        if (t.startsWith('-') && t !== '-') {
          if (powerShell) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_pwsh_flag' })
            blockedGrep = true
            break
          }
          if (t === '-f' || t === '--file' || (isRg && t === '--ignore-file')) {
            const val = grepArgs[k + 1]
            if (!val) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); blockedGrep = true; break }
            pushReadTarget(val)
            if (t === '-f' || t === '--file') hasExplicitPattern = true
            k += 1
            continue
          }
          if (t.startsWith('--file=') || (isRg && t.startsWith('--ignore-file='))) {
            pushReadTarget(t.slice(t.indexOf('=') + 1))
            if (t.startsWith('--file=')) hasExplicitPattern = true
            continue
          }
          if (isRg && (t === '-g' || t === '--glob' || t === '--iglob')) {
            const val = grepArgs[k + 1]
            if (!val || hasGitMetadataGlobPattern(val)) {
              requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
              blockedGrep = true
              break
            }
            rgGlobs.push(val)
            k += 1
            continue
          }
          if (isRg && (t.startsWith('--glob=') || t.startsWith('--iglob='))) {
            const val = t.slice(t.indexOf('=') + 1)
            if (!val || hasGitMetadataGlobPattern(val)) {
              requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
              blockedGrep = true
              break
            }
            rgGlobs.push(val)
            continue
          }
          if (t === '-e' || t === '--regexp') {
            hasExplicitPattern = true
            if (k + 1 >= grepArgs.length) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); blockedGrep = true; break }
            k += 1
            continue
          }
          if (t.startsWith('--regexp=')) { hasExplicitPattern = true; continue }
          if (isRg && t === '--files') { filesOnlyMode = true; continue }
          const eqIdx = t.indexOf('=')
          if (eqIdx > 2) {
            const flagName = t.slice(0, eqIdx)
            if (safeValueFlags.has(flagName)) continue
            requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
            blockedGrep = true
            break
          }
          if (safeBoolFlags.has(t)) continue
          if (safeValueFlags.has(t)) {
            if (k + 1 >= grepArgs.length) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); blockedGrep = true; break }
            k += 1
            continue
          }
          requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
          blockedGrep = true
          break
        }
        pos.push(t)
      }
      if (!blockedGrep) {
        const pathOperands = (hasExplicitPattern || filesOnlyMode) ? pos : pos.slice(1)
        for (const p of pathOperands) pushReadTarget(p)
        if (rgGlobs.length > 0) {
          const globBases = pathOperands.length > 0
            ? pathOperands.map(p => resolveWithCwd(p, currentCwd))
            : [currentCwd]
          for (const g of rgGlobs) {
            const trimmedG = String(g ?? '').trim()
            if (trimmedG.startsWith('/') || trimmedG.startsWith('\\') || trimmedG.startsWith('~') || /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(trimmedG) || /^[A-Za-z]:/.test(trimmedG)) {
              pushReadTarget(trimmedG)
              continue
            }
            for (const candidate of extractGlobPathCandidates(trimmedG)) {
              for (const b of globBases) pushReadTarget(candidate, 'shell_read_target', { baseDir: b })
            }
            if (/[*?[\]{}]/.test(trimmedG) && !trimmedG.startsWith('!')) {
              for (const b of globBases) {
                requests.push({
                  action: 'file_read',
                  targetPath: b || '.',
                  globPattern: trimmedG,
                  reason: 'workspace_read_glob_check',
                })
              }
            }
          }
        }
      }
      continue
    }

    // 2e. `jq`: fail closed on script/library files (`-f`/`--from-file`/`-L`) and filters referencing
    //     `env` / `$ENV` / `import` / `include` (prevents dumping host environment secrets), and verify
    //     all `--argfile`/`--slurpfile`/`--rawfile` and positional JSON file operands against workspace roots.
    if (headBase === 'jq') {
      const jqArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: new Set(['f', 'L']), powerShell })
      const pos = []
      let blockedJq = false
      for (let k = 0; k < jqArgs.length; k += 1) {
        const t = jqArgs[k]
        if (t === '--') { pos.push(...jqArgs.slice(k + 1)); break }
        if (t.startsWith('-') && t !== '-') {
          if (powerShell) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_pwsh_flag' })
            blockedJq = true
            break
          }
          if (t === '-f' || t === '--from-file' || t.startsWith('--from-file=') || t === '-L') {
            requests.push({ action: 'delete_user_data', reason: 'jq_env_or_script_blocked' })
            blockedJq = true
            break
          }
          if (t === '--argfile' || t === '--slurpfile' || t === '--rawfile') {
            const fileVal = jqArgs[k + 2]
            if (!fileVal) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); blockedJq = true; break }
            pushReadTarget(fileVal)
            k += 2
            continue
          }
          if (t === '--arg' || t === '--argjson') {
            if (k + 2 >= jqArgs.length) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); blockedJq = true; break }
            k += 2
            continue
          }
          if (JQ_SAFE_BOOL_FLAGS.has(t)) continue
          if (JQ_SAFE_VALUE_FLAGS.has(t)) {
            if (k + 1 >= jqArgs.length) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); blockedJq = true; break }
            k += 1
            continue
          }
          const eqIdx = t.indexOf('=')
          if (eqIdx > 2 && JQ_SAFE_VALUE_FLAGS.has(t.slice(0, eqIdx))) continue
          requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
          blockedJq = true
          break
        }
        pos.push(t)
      }
      if (!blockedJq) {
        const filterExpr = pos[0] ?? ''
        if (/\benv\b|\$ENV\b|\b(?:import|include)\b/i.test(filterExpr)) {
          requests.push({ action: 'delete_user_data', reason: 'jq_env_or_script_blocked' })
          continue
        }
        for (const p of pos.slice(1)) pushReadTarget(p)
      }
      continue
    }

    // 3. Guarded search / sort / tree / uniq primitives: block exec/write/symlink-follow flags, verify input & output files.
    if (headBase === 'find') {
      const findArgs = segTokens.slice(1)
      if (findArgs.some(t => /^-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf|follow|files0-from)$/i.test(t) || /^-files0-from=/i.test(t))) {
        requests.push({ action: 'delete_user_data', reason: 'find_dynamic_exec_or_delete' })
        continue
      }
      // Reject `-L` / `-H` symlink dereference flags anywhere in `findArgs`, and allow ONLY `-P`
      // as a leading pre-path option (failing closed on BSD/GNU pre-path flags like `-s`, `-f`,
      // `-E`, `-X`, `-d`, `-x`, `-O*`, `-D` that would otherwise bypass starting-path checks).
      if (findArgs.some(t => t === '-L' || t === '-H')) {
        requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
        continue
      }
      const SAFE_FIND_START_PREDICATES = new Set([
        '-name', '-iname', '-path', '-ipath', '-type', '-maxdepth', '-mindepth',
        '-size', '-mtime', '-atime', '-ctime', '-mmin', '-amin', '-cmin',
        '-empty', '-not', '-o', '-a', '(', '!',
      ])
      const FIND_REF_PATH_PREDICATES = new Set(['-newer', '-anewer', '-cnewer', '-samefile'])
      let k = 0
      while (k < findArgs.length && findArgs[k] === '-P') k += 1
      let rootPathsCount = 0
      let blockedFind = false
      while (k < findArgs.length) {
        const t = findArgs[k]
        if (t === '(' || t === '!' || t.startsWith('-')) break
        pushReadTarget(t)
        rootPathsCount += 1
        k += 1
      }
      if (rootPathsCount === 0) {
        if (k < findArgs.length && !SAFE_FIND_START_PREDICATES.has(findArgs[k])) {
          requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
          blockedFind = true
        } else {
          pushReadTarget(currentCwd || '.')
        }
      }
      if (!blockedFind) {
        for (let m = k; m < findArgs.length; m += 1) {
          const t = findArgs[m]
          if (FIND_REF_PATH_PREDICATES.has(t) || /^-newer[a-z]{2}$/i.test(t)) {
            const ref = findArgs[m + 1]
            if (!ref) {
              requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
              break
            }
            pushReadTarget(ref)
            m += 1
          }
        }
      }
      continue
    }
    if (headBase === 'fd' || headBase === 'fdfind') {
      // `fd` is an external CLI that parses POSIX bundled short flags (`-Hx`, `-xrm`) even
      // when invoked from PowerShell, so ALWAYS expand POSIX short flags before checking `-x`/`-X`.
      const fdArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: FD_VALUE_SHORT_FLAGS })
      if (fdArgs.some(t => t === '-x' || t === '-X' || t === '--exec' || t === '--exec-batch' || t.startsWith('--exec=') || t.startsWith('--exec-batch=') || /^-(?:x|X|-?exec(?:-batch)?):/i.test(t))) {
        requests.push({ action: 'delete_user_data', reason: 'fd_exec_blocked' })
        continue
      }
      const pos = []
      let hasExplicitSearchPath = false
      let blockedFd = false
      for (let k = 0; k < fdArgs.length; k += 1) {
        const t = fdArgs[k]
        if (t === '--') { pos.push(...fdArgs.slice(k + 1)); break }
        if (t.startsWith('-') && t !== '-') {
          if (t === '--search-path' || t === '--ignore-file') {
            const val = fdArgs[k + 1]
            if (!val) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); blockedFd = true; break }
            pushReadTarget(val)
            if (t === '--search-path') hasExplicitSearchPath = true
            k += 1
            continue
          }
          if (t.startsWith('--search-path=') || t.startsWith('--ignore-file=')) {
            pushReadTarget(t.slice(t.indexOf('=') + 1))
            if (t.startsWith('--search-path=')) hasExplicitSearchPath = true
            continue
          }
          if (FD_SAFE_BOOL_FLAGS.has(t)) continue
          if (FD_SAFE_VALUE_FLAGS.has(t)) {
            if (t === '--base-directory' && fdArgs[k + 1]) pushReadTarget(fdArgs[k + 1])
            if (k + 1 >= fdArgs.length) { requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' }); blockedFd = true; break }
            k += 1
            continue
          }
          const eqIdx = t.indexOf('=')
          if (eqIdx > 2) {
            const flagName = t.slice(0, eqIdx)
            if (flagName === '--base-directory') { pushReadTarget(t.slice(eqIdx + 1)); continue }
            if (FD_SAFE_VALUE_FLAGS.has(flagName)) continue
          }
          requests.push({ action: 'delete_user_data', reason: 'unverified_read_flag' })
          blockedFd = true
          break
        }
        pos.push(t)
      }
      if (!blockedFd) {
        for (const p of pos.slice(1)) pushReadTarget(p)
        if (hasExplicitSearchPath && pos.length === 1) {
          // pattern only, search paths already checked via `--search-path`
        }
      }
      continue
    }
    if (headBase === 'sort') {
      const sortArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: SORT_VALUE_SHORT_FLAGS, powerShell })
      const sortPos = []
      let blockedSort = false
      for (let k = 0; k < sortArgs.length; k += 1) {
        const t = sortArgs[k]
        if (t === '--') { sortPos.push(...sortArgs.slice(k + 1)); break }
        if (t === '--compress-program' || t.startsWith('--compress-program=')) {
          requests.push({ action: 'delete_user_data', reason: 'sort_exec_blocked' })
          blockedSort = true
          break
        }
        if (powerShell && t.startsWith('-') && t !== '-') {
          requests.push({ action: 'delete_user_data', reason: 'unverified_pwsh_flag' })
          blockedSort = true
          break
        }
        if (t === '-o' || t === '--output') {
          if (sortArgs[k + 1]) pushWriteTarget(sortArgs[k + 1], null, { fullOverwrite: true })
          k += 1
          continue
        }
        if (t === '-T' || t === '--temporary-directory') {
          if (sortArgs[k + 1]) pushWriteTarget(sortArgs[k + 1])
          k += 1
          continue
        }
        if (t.startsWith('--output=')) {
          pushWriteTarget(t.slice(t.indexOf('=') + 1), null, { fullOverwrite: true })
          continue
        }
        if (t.startsWith('--temporary-directory=')) {
          pushWriteTarget(t.slice(t.indexOf('=') + 1))
          continue
        }
        if (t.startsWith('-') && t !== '-') {
          if (SORT_SAFE_BOOL_FLAGS.has(t)) continue
          if (SORT_SAFE_VALUE_FLAGS.has(t)) { k += 1; continue }
          const eqIdx = t.indexOf('=')
          if (eqIdx > 2 && SORT_SAFE_VALUE_FLAGS.has(t.slice(0, eqIdx))) continue
          requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
          blockedSort = true
          break
        }
        sortPos.push(t)
      }
      if (!blockedSort) {
        for (const p of sortPos) pushReadTarget(p)
      }
      continue
    }
    if (headBase === 'tree') {
      const treeArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: TREE_VALUE_SHORT_FLAGS, powerShell })
      const treePos = []
      let blockedTree = false
      for (let k = 0; k < treeArgs.length; k += 1) {
        const t = treeArgs[k]
        if (t === '--') { treePos.push(...treeArgs.slice(k + 1)); break }
        if (powerShell && t.startsWith('-') && t !== '-') {
          requests.push({ action: 'delete_user_data', reason: 'unverified_pwsh_flag' })
          blockedTree = true
          break
        }
        if (t === '-o' || t === '--output') {
          if (treeArgs[k + 1]) pushWriteTarget(treeArgs[k + 1], null, { fullOverwrite: true })
          k += 1
          continue
        }
        if (t.startsWith('--output=')) {
          pushWriteTarget(t.slice('--output='.length), null, { fullOverwrite: true })
          continue
        }
        if (t.startsWith('-') && t !== '-') {
          if (TREE_SAFE_BOOL_FLAGS.has(t)) continue
          if (TREE_SAFE_VALUE_FLAGS.has(t)) { k += 1; continue }
          const eqIdx = t.indexOf('=')
          if (eqIdx > 2 && TREE_SAFE_VALUE_FLAGS.has(t.slice(0, eqIdx))) continue
          requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
          blockedTree = true
          break
        }
        treePos.push(t)
      }
      if (!blockedTree) {
        for (const p of treePos) pushReadTarget(p)
      }
      continue
    }
    if (headBase === 'uniq') {
      const uniqArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: UNIQ_VALUE_SHORT_FLAGS, powerShell })
      const pos = []
      let blockedUniq = false
      for (let k = 0; k < uniqArgs.length; k += 1) {
        const t = uniqArgs[k]
        if (t === '--') { pos.push(...uniqArgs.slice(k + 1)); break }
        if (powerShell && t.startsWith('-') && t !== '-') {
          requests.push({ action: 'delete_user_data', reason: 'unverified_pwsh_flag' })
          blockedUniq = true
          break
        }
        if (t.startsWith('-') && t !== '-') {
          if (UNIQ_SAFE_BOOL_FLAGS.has(t)) continue
          if (UNIQ_SAFE_VALUE_FLAGS.has(t)) { k += 1; continue }
          const eqIdx = t.indexOf('=')
          if (eqIdx > 2 && UNIQ_SAFE_VALUE_FLAGS.has(t.slice(0, eqIdx))) continue
          requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
          blockedUniq = true
          break
        }
        pos.push(t)
      }
      if (!blockedUniq) {
        if (pos[0] && pos[0] !== '-') pushReadTarget(pos[0])
        // POSIX `uniq [INPUT [OUTPUT]]`: 2nd (and any trailing) positional operand writes a file!
        for (const outPath of pos.slice(1)) {
          if (outPath !== '-') pushWriteTarget(outPath, null, { fullOverwrite: true })
        }
      }
      continue
    }

    // 4. `git`: strict global-flag + subcommand allowlist, cumulative `-C` workdir checks,
    //    protected-branch push, and destructive subcommand blocks (no config/alias/clone/submodule/worktree/archive escapes).
    if (headBase === 'git' || headBase === 'git.exe') {
      const pushGitTarget = (rawTarget, baseDir, reason, { fullOverwrite = false } = {}) => {
        const target = String(rawTarget ?? '').trim()
        if (target === '') return
        const resolvedTarget = resolveWithCwd(target, baseDir)
        const req = (resolvedTarget.startsWith('~') || hasUnsafeColonPath(target) || hasUnsafeColonPath(resolvedTarget) || /[$*?]/.test(resolvedTarget))
          ? { action: 'file_write', targetPath: resolvedTarget, outsideWorkspace: true }
          : { action: 'file_write', targetPath: resolvedTarget }
        if (reason) req.reason = reason
        if (fullOverwrite) req.fullOverwrite = true
        requests.push(req)
      }
      if (includeGitWorkdirCheck) {
        // Emit the tokenized effective working directory (after any preceding `cd`) so the
        // host runs `isGitRepoConfigSafe` for path-qualified/quoted `git` and `cd subrepo && git ...`.
        pushWriteTarget(currentCwd || '.', 'git_workdir_check')
      }
      const gitArgs = expandPosixShortFlags(segTokens.slice(1), {
        valueFlags: GIT_GLOBAL_VALUE_SHORT_FLAGS,
        stopAtPositional: true,
      })
      let gitCwd = currentCwd
      let i = 0
      let subcmd = null
      let blockedGitConfig = false
      while (i < gitArgs.length) {
        const tok = gitArgs[i]
        if (tok === '-c' || tok === '--config-env' || tok.startsWith('--config-env=')) {
          requests.push({ action: 'delete_user_data', reason: 'git_config_override' })
          blockedGitConfig = true
          break
        }
        if (tok === '-C') {
          const arg = gitArgs[i + 1]
          if (!arg) {
            requests.push({ action: 'file_write', targetPath: '', outsideWorkspace: true, reason: 'git_cd_check' })
            blockedGitConfig = true
            break
          }
          // Real `git(1)` resolves repeated `-C` flags cumulatively; track `gitCwd` across every `-C`
          // and check every step against BOTH workspace-root containment and `.git/` metadata protection.
          const nextGitCwd = resolveWithCwd(arg, gitCwd)
          pushGitTarget(nextGitCwd, null, 'git_cd_check')
          gitCwd = nextGitCwd
          i += 2
          continue
        }
        if (tok === '--git-dir' || tok === '--work-tree') {
          if (gitArgs[i + 1]) pushGitTarget(gitArgs[i + 1], gitCwd, 'git_workdir_check')
          i += 2
          continue
        }
        if (tok.startsWith('--git-dir=') || tok.startsWith('--work-tree=')) {
          const val = tok.slice(tok.indexOf('=') + 1)
          if (val) pushGitTarget(val, gitCwd, 'git_workdir_check')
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
      const rawGitRest = gitArgs.slice(i)
      const gitRest = subcmd === 'push'
        ? expandPosixShortFlags(rawGitRest, { valueFlags: GIT_PUSH_VALUE_SHORT_FLAGS })
        : subcmd === 'grep'
          ? expandPosixShortFlags(rawGitRest, { valueFlags: GIT_GREP_VALUE_SHORT_FLAGS })
          : subcmd === 'blame'
            ? expandPosixShortFlags(rawGitRest, { valueFlags: new Set(['S', 'L']), attachedOnlyFlags: new Set(['C', 'M']) })
            : (subcmd === 'diff' || subcmd === 'log' || subcmd === 'show' || subcmd === 'rev-list')
              ? expandPosixShortFlags(rawGitRest, { valueFlags: new Set(['O', 'n', 'G', 'S', 'L', 'X']), attachedOnlyFlags: new Set(['U', 'C', 'M', 'B', 'l']) })
              : subcmd === 'ls-files'
                ? expandPosixShortFlags(rawGitRest, { valueFlags: new Set(['x', 'X']) })
                : subcmd === 'clean'
                  ? expandPosixShortFlags(rawGitRest, { valueFlags: new Set(['e']) })
                  : subcmd === 'tag'
                    ? expandPosixShortFlags(rawGitRest, { valueFlags: new Set(['m', 'F', 'u']), attachedOnlyFlags: new Set(['n']) })
                    : subcmd === 'branch'
                      ? expandPosixShortFlags(rawGitRest)
                      : rawGitRest
      if (subcmd === 'restore') {
        requests.push({ action: 'delete_user_data', reason: 'git_discard_changes' })
        continue
      }
      if (subcmd === 'push') {
        if (unclosedQuote || /[$`]/.test(seg)) {
          requests.push({ action: 'git_push', targetBranch: defaultProtected })
          continue
        }
        const positionals = []
        let blockedPush = false
        let hasExplicitRepo = false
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
          if (tok === '--repo') {
            hasExplicitRepo = true
            j += 1
            continue
          }
          if (tok.startsWith('--repo=')) {
            hasExplicitRepo = true
            continue
          }
          if (tok === '-o' || tok === '--push-option') {
            j += 1
            continue
          }
          if (tok.startsWith('--push-option=')) continue
          if (tok.startsWith('-')) {
            if (SAFE_GIT_PUSH_BOOL_FLAGS.has(tok)) continue
            // Fail closed on `--tags`, `--follow-tags`, `--branches`, and any unverified push flag.
            requests.push({ action: 'git_push', targetBranch: defaultProtected })
            blockedPush = true
            break
          }
          positionals.push(tok)
        }
        if (!blockedPush) {
          // When `--repo` is supplied, ALL positional arguments are refspecs (NOT remote + refspecs).
          const refspecs = hasExplicitRepo ? positionals : positionals.slice(1)
          if (refspecs.length === 0) {
            requests.push({ action: 'git_push', targetBranch: defaultProtected })
            blockedPush = true
          } else {
            for (const spec of refspecs) {
              if (spec.startsWith('+') || spec.startsWith(':')) {
                requests.push({ action: 'git_push', targetBranch: defaultProtected })
                blockedPush = true
                break
              }
              const destRaw = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec
              // Reject tags/notes/pull or non-heads namespaces, and normalize abbreviated `heads/<branch>` / `remotes/<r>/<branch>`.
              if (/^(?:refs\/(?!heads\/)|tags\/|notes\/|pull\/)/i.test(destRaw)) {
                requests.push({ action: 'git_push', targetBranch: defaultProtected })
                blockedPush = true
                break
              }
              const dest = destRaw
                .replace(/^(?:refs\/)?heads\//i, '')
                .replace(/^(?:refs\/)?remotes\/[^/]+\//i, '')
                .trim()
              const lower = dest.toLowerCase()
              // Reject empty, `HEAD`, `@` (Git synonym for HEAD), `..`, `@{`, `^`, `~`, globs, and protected branches.
              if (dest === '' || lower === 'head' || lower === '@' || dest.includes('..') || blocked.has(lower) || !SAFE_GIT_BRANCH_REF_RE.test(dest)) {
                requests.push({ action: 'git_push', targetBranch: blocked.has(lower) ? lower : defaultProtected })
                blockedPush = true
                break
              }
            }
          }
        }
        // Even non-protected `git push` triggers repo `pre-push` hooks & credential helpers in raw shell;
        // fail closed unless executed through a hardened host-mediated Git runner.
        if (!blockedPush) {
          requests.push({ action: 'delete_user_data', reason: 'git_hook_capable_subcommand' })
        }
        continue
      }
      if (GIT_HOOK_CAPABLE_SUBCOMMANDS.has(subcmd)) {
        // Mutating/hook-capable Git porcelain (`add`, `commit`, `checkout`, `switch`, `reset`, `fetch`)
        // can execute `.git/hooks/*` or clean/smudge filters outside the L3 firewall; fail closed in raw shell.
        requests.push({ action: 'delete_user_data', reason: 'git_hook_capable_subcommand' })
        continue
      }
      if (!SAFE_GIT_READONLY_SUBCOMMANDS.has(subcmd) && !SAFE_GIT_READONLY_INSPECT_SUBCOMMANDS.has(subcmd)) {
        requests.push({ action: 'delete_user_data', reason: 'git_unverified_subcommand' })
        continue
      }
      // Check `--output` / `--ext-diff` / `--textconv` / `--filters` / `--no-index` / `--upload-pack` /
      // `--receive-pack` / `--exec` / `git grep -O` AND file-reading flags (`blame --contents`/`--ignore-revs-file`/`-S`,
      // `grep -f`/`--file`, `diff`/`log`/`show`/`rev-list` `-O`/`--orderfile`, `--exclude-from`/`-X`, `--pathspec-from-file`).
      let blockedGitFlag = false
      const validateGitReadPath = (val) => {
        if (!val) {
          requests.push({ action: 'delete_user_data', reason: 'git_unsafe_subcommand_flag' })
          blockedGitFlag = true
          return
        }
        pushReadTarget(val, 'git_read_flag', { baseDir: gitCwd })
      }
      for (let k = 0; k < gitRest.length; k += 1) {
        const t = gitRest[k]
        if (t === '--') break
        if (subcmd === 'grep' && (t === '-O' || t.startsWith('-O') || t === '--open-files-in-pager' || t.startsWith('--open-files-in-pager='))) {
          requests.push({ action: 'delete_user_data', reason: 'git_grep_pager_exec' })
          blockedGitFlag = true
          break
        }
        if (t === '--output') {
          if (!gitRest[k + 1]) {
            requests.push({ action: 'delete_user_data', reason: 'git_unsafe_subcommand_flag' })
            blockedGitFlag = true
            break
          }
          pushGitTarget(gitRest[k + 1], gitCwd, 'git_output_write', { fullOverwrite: true })
          k += 1
          continue
        }
        if (t.startsWith('--output=')) {
          pushGitTarget(t.slice('--output='.length), gitCwd, 'git_output_write', { fullOverwrite: true })
          continue
        }
        if (t === '--exclude-from' || t === '--pathspec-from-file') {
          validateGitReadPath(gitRest[k + 1])
          if (blockedGitFlag) break
          k += 1
          continue
        }
        if (t.startsWith('--exclude-from=') || t.startsWith('--pathspec-from-file=')) {
          validateGitReadPath(t.slice(t.indexOf('=') + 1))
          if (blockedGitFlag) break
          continue
        }
        if (subcmd === 'blame') {
          if (t === '--contents' || t === '--ignore-revs-file' || t === '-S') {
            validateGitReadPath(gitRest[k + 1])
            if (blockedGitFlag) break
            k += 1
            continue
          }
          if (t.startsWith('--contents=') || t.startsWith('--ignore-revs-file=')) {
            validateGitReadPath(t.slice(t.indexOf('=') + 1))
            if (blockedGitFlag) break
            continue
          }
          if (t.startsWith('-S') && t.length > 2) {
            validateGitReadPath(t.slice(2))
            if (blockedGitFlag) break
            continue
          }
        }
        if (subcmd === 'grep') {
          if (t === '-f' || t === '--file') {
            validateGitReadPath(gitRest[k + 1])
            if (blockedGitFlag) break
            k += 1
            continue
          }
          if (t.startsWith('--file=')) {
            validateGitReadPath(t.slice('--file='.length))
            if (blockedGitFlag) break
            continue
          }
          if (t.startsWith('-f') && t.length > 2) {
            validateGitReadPath(t.slice(2))
            if (blockedGitFlag) break
            continue
          }
        }
        if (subcmd === 'diff' || subcmd === 'log' || subcmd === 'show' || subcmd === 'rev-list') {
          if (t === '-O' || t === '--orderfile') {
            validateGitReadPath(gitRest[k + 1])
            if (blockedGitFlag) break
            k += 1
            continue
          }
          if (t.startsWith('--orderfile=')) {
            validateGitReadPath(t.slice('--orderfile='.length))
            if (blockedGitFlag) break
            continue
          }
          if (t.startsWith('-O') && t.length > 2) {
            validateGitReadPath(t.slice(2))
            if (blockedGitFlag) break
            continue
          }
        }
        if (subcmd === 'ls-files') {
          if (t === '-X') {
            validateGitReadPath(gitRest[k + 1])
            if (blockedGitFlag) break
            k += 1
            continue
          }
          if (t.startsWith('-X') && t.length > 2) {
            validateGitReadPath(t.slice(2))
            if (blockedGitFlag) break
            continue
          }
        }
        if (t === '--ext-diff' || t === '--textconv' || t === '--filters' || t === '--no-index' || t === '--upload-pack' || t.startsWith('--upload-pack=')
          || t === '--receive-pack' || t.startsWith('--receive-pack=') || t === '--exec' || t.startsWith('--exec=')) {
          requests.push({ action: 'delete_user_data', reason: 'git_unsafe_subcommand_flag' })
          blockedGitFlag = true
          break
        }
      }
      if (blockedGitFlag) continue
      if (subcmd === 'clean') {
        // Explicit fail-closed dry-run allowlist for `git clean`: requires `-n`/`--dry-run`
        // and rejects `-f`/`--force`, `-i`/`--interactive`, and ALL unknown flags.
        const GIT_CLEAN_READONLY_BOOL_FLAGS = new Set(['-n', '--dry-run', '-d', '-x', '-X', '-q', '--quiet'])
        let isDryRun = false
        let blockedClean = false
        for (let k = 0; k < gitRest.length; k += 1) {
          const t = gitRest[k]
          if (t === '--') break
          if (t === '-n' || t === '--dry-run') { isDryRun = true; continue }
          if (t === '-e' || t === '--exclude') {
            if (k + 1 >= gitRest.length) { blockedClean = true; break }
            k += 1
            continue
          }
          if (t.startsWith('--exclude=')) continue
          if (t.startsWith('-')) {
            if (!GIT_CLEAN_READONLY_BOOL_FLAGS.has(t)) { blockedClean = true; break }
          }
        }
        if (blockedClean || !isDryRun) {
          requests.push({ action: 'delete_user_data', reason: 'git_clean' })
        }
      } else if (subcmd === 'branch') {
        // Explicit fail-closed read-only flag allowlist for `git branch`: permits listing/inspection
        // (`-a`, `-r`, `-l`, `-v`/`-vv`, `--show-current`, `--merged`, `--contains`, `--sort`, `--format`)
        // and blocks ALL mutations including `--set-upstream-to=<ref>`, `-u`, `-d`/`-D`, `-m`/`-M`,
        // `-c`/`-C`, `--unset-upstream`, `--edit-description`, branch creation, and unknown flags.
        const GIT_BRANCH_READONLY_BOOL_FLAGS = new Set([
          '-a', '--all', '-r', '--remotes', '-l', '--list',
          '-v', '-vv', '--verbose', '--show-current',
          '--merged', '--no-merged', '--abbrev', '--no-abbrev',
          '--color', '--no-color', '--column', '--no-column',
          '-i', '--ignore-case',
        ])
        // Flags that accept `=value` ONLY (Git `PARSE_OPT_OPTARG`): passing a space-separated word
        // after `--color`, `--column`, or `--abbrev` does NOT bind to the flag; Git interprets it
        // as a positional branch name to CREATE (`git branch --color feat/pwned`).
        const GIT_BRANCH_READONLY_EQ_ONLY_FLAGS = new Set([
          '--abbrev', '--color', '--column',
        ])
        const GIT_BRANCH_READONLY_VALUE_FLAGS = new Set([
          '--contains', '--no-contains', '--merged', '--no-merged',
          '--points-at', '--sort', '--format',
        ])
        let hasPatternListFlag = false
        let blockedBranch = false
        const branchPos = []
        for (let k = 0; k < gitRest.length; k += 1) {
          const t = gitRest[k]
          if (t === '--') { branchPos.push(...gitRest.slice(k + 1)); break }
          if (t === '-l' || t === '--list') { hasPatternListFlag = true; continue }
          if (t.startsWith('-')) {
            const eqIdx = t.indexOf('=')
            if (eqIdx > 2) {
              const flagName = t.slice(0, eqIdx)
              if (!GIT_BRANCH_READONLY_VALUE_FLAGS.has(flagName) && !GIT_BRANCH_READONLY_EQ_ONLY_FLAGS.has(flagName)) {
                blockedBranch = true
                break
              }
              continue
            }
            if (GIT_BRANCH_READONLY_VALUE_FLAGS.has(t)) {
              if (k + 1 < gitRest.length && !gitRest[k + 1].startsWith('-')) k += 1
              else if (!GIT_BRANCH_READONLY_BOOL_FLAGS.has(t)) { blockedBranch = true; break }
              continue
            }
            if (!GIT_BRANCH_READONLY_BOOL_FLAGS.has(t)) {
              blockedBranch = true
              break
            }
            continue
          }
          branchPos.push(t)
        }
        if (blockedBranch || (!hasPatternListFlag && branchPos.length > 0)) {
          requests.push({ action: 'delete_user_data', reason: 'git_branch_mutation' })
        }
      } else if (subcmd === 'remote') {
        // Strict local-only allowlist for `git remote`: permits ONLY local `.git/config` reads
        // (`git remote`, `git remote -v|--verbose`, `git remote get-url [--push|--all] <name>`,
        // and `git remote show -n <name>` with a plain local remote name). Any `git remote show`
        // without `-n` or with URL/path operands executes `get_remote_heads()` over the network
        // and MUST fail closed as outbound network egress (`external_send`).
        const SAFE_LOCAL_REMOTE_NAME_RE = /^[A-Za-z0-9._-]+$/
        const isSafeLocalRemoteName = tok => typeof tok === 'string'
          && tok !== ''
          && !tok.startsWith('-')
          && !tok.includes('://')
          && !tok.includes(':')
          && !tok.includes('/')
          && !tok.includes('\\')
          && !tok.includes('@')
          && SAFE_LOCAL_REMOTE_NAME_RE.test(tok)
        const remoteFlags = []
        const remotePos = []
        let afterDash = false
        for (const t of gitRest) {
          if (!afterDash && t === '--') { afterDash = true; continue }
          if (!afterDash && t.startsWith('-')) remoteFlags.push(t)
          else remotePos.push(t)
        }
        const remoteAction = remotePos[0]?.toLowerCase() ?? ''
        if (remoteAction === '') {
          if (remoteFlags.some(f => f !== '-v' && f !== '--verbose')) {
            requests.push({ action: 'delete_user_data', reason: 'git_remote_mutation' })
          }
        } else if (remoteAction === 'get-url') {
          const validFlags = remoteFlags.every(f => f === '--push' || f === '--all')
          if (!validFlags || remotePos.length !== 2 || !isSafeLocalRemoteName(remotePos[1])) {
            requests.push({ action: 'delete_user_data', reason: 'git_remote_mutation' })
          }
        } else if (remoteAction === 'show') {
          const actionIdx = gitRest.findIndex(t => t.toLowerCase() === 'show')
          const preFlags = actionIdx > 0 ? gitRest.slice(0, actionIdx) : []
          const postTokens = actionIdx >= 0 ? gitRest.slice(actionIdx + 1) : []
          const postFlags = []
          const postPos = []
          let postAfterDash = false
          for (const t of postTokens) {
            if (!postAfterDash && t === '--') { postAfterDash = true; continue }
            if (!postAfterDash && t.startsWith('-')) postFlags.push(t)
            else postPos.push(t)
          }
          const preOk = preFlags.every(f => f === '-v' || f === '--verbose')
          const hasNoQuery = postFlags.includes('-n')
          const postFlagsOk = postFlags.every(f => f === '-n')
          const targetsOk = postPos.length >= 1 && postPos.every(isSafeLocalRemoteName)
          if (!preOk || !hasNoQuery || !postFlagsOk || !targetsOk) {
            requests.push({ action: 'external_send', reason: 'git_remote_network_egress_blocked' })
          }
        } else {
          requests.push({ action: 'delete_user_data', reason: 'git_remote_mutation' })
        }
      } else if (subcmd === 'stash') {
        // Require `gitRest[0]` itself to be `'list'` or `'show'` (forbidding any pre-subcommand
        // flags like `git stash -u -m list` which Git executes as `git stash push`), and enforce
        // a strict read-only flag allowlist rejecting `-m`, `-u`, `-a`, `-p`, `-k`, and unknown flags.
        const stashAction = (gitRest[0] ?? '').toLowerCase()
        const stashTail = gitRest.slice(1)
        if (stashAction === 'list') {
          const STASH_LIST_BOOL_FLAGS = new Set([
            '--oneline', '--stat', '--name-only', '--name-status',
            '--color', '--no-color', '--abbrev-commit', '--no-abbrev-commit',
            '--decorate', '--no-decorate',
          ])
          const STASH_LIST_EQ_FLAGS = new Set(['--format', '--pretty', '--date', '--max-count', '--color'])
          let blockedStash = false
          for (let k = 0; k < stashTail.length; k += 1) {
            const t = stashTail[k]
            if (t === '--') break
            if (t === '-n' || t === '--max-count') {
              const val = stashTail[k + 1]
              if (!val || !/^\d+$/.test(val)) { blockedStash = true; break }
              k += 1
              continue
            }
            if (/^-n\d+$/.test(t)) continue
            const eqIdx = t.indexOf('=')
            if (eqIdx > 2 && STASH_LIST_EQ_FLAGS.has(t.slice(0, eqIdx))) continue
            if (STASH_LIST_BOOL_FLAGS.has(t)) continue
            blockedStash = true
            break
          }
          if (blockedStash) {
            requests.push({ action: 'delete_user_data', reason: 'git_stash_mutation' })
          }
        } else if (stashAction === 'show') {
          const STASH_SHOW_BOOL_FLAGS = new Set([
            '--stat', '--numstat', '--shortstat', '--summary',
            '--name-only', '--name-status', '--raw', '--color', '--no-color',
          ])
          let blockedStash = false
          let seenRef = false
          for (let k = 0; k < stashTail.length; k += 1) {
            const t = stashTail[k]
            if (t === '--') {
              if (k + 1 < stashTail.length) blockedStash = true
              break
            }
            if (t.startsWith('-')) {
              if (t.startsWith('--color=') || STASH_SHOW_BOOL_FLAGS.has(t)) continue
              blockedStash = true
              break
            }
            if (seenRef || !/^(?:stash@\{\d+\}|\d+)$/.test(t)) {
              blockedStash = true
              break
            }
            seenRef = true
          }
          if (blockedStash) {
            requests.push({ action: 'delete_user_data', reason: 'git_stash_mutation' })
          }
        } else {
          requests.push({ action: 'delete_user_data', reason: 'git_stash_mutation' })
        }
      } else if (subcmd === 'tag') {
        // Explicit fail-closed read-only listing allowlist for `git tag`: blocks tag creation,
        // `-d`/`-f`/`-a`/`-s`/`-u`/`-v`/`-m`/`-F`, and ALL unknown flags.
        const GIT_TAG_READONLY_BOOL_FLAGS = new Set([
          '-l', '--list', '-i', '--ignore-case',
          '--merged', '--no-merged', '--color', '--no-color', '--column', '--no-column',
        ])
        const GIT_TAG_READONLY_EQ_ONLY_FLAGS = new Set(['--color', '--column'])
        const GIT_TAG_READONLY_VALUE_FLAGS = new Set([
          '--contains', '--no-contains', '--merged', '--no-merged',
          '--points-at', '--sort', '--format',
        ])
        let hasListFlag = false
        let blockedTag = false
        const tagPos = []
        for (let k = 0; k < gitRest.length; k += 1) {
          const t = gitRest[k]
          if (t === '--') { tagPos.push(...gitRest.slice(k + 1)); break }
          if (t === '-l' || t === '--list') { hasListFlag = true; continue }
          if (/^-n\d*$/.test(t)) { hasListFlag = true; continue }
          if (t.startsWith('-')) {
            const eqIdx = t.indexOf('=')
            if (eqIdx > 2) {
              const flagName = t.slice(0, eqIdx)
              if (!GIT_TAG_READONLY_VALUE_FLAGS.has(flagName) && !GIT_TAG_READONLY_EQ_ONLY_FLAGS.has(flagName)) {
                blockedTag = true
                break
              }
              if (flagName === '--contains' || flagName === '--no-contains' || flagName === '--merged' || flagName === '--no-merged' || flagName === '--points-at') {
                hasListFlag = true
              }
              continue
            }
            if (GIT_TAG_READONLY_VALUE_FLAGS.has(t)) {
              if (t === '--contains' || t === '--no-contains' || t === '--merged' || t === '--no-merged' || t === '--points-at') {
                hasListFlag = true
              }
              if (k + 1 < gitRest.length && !gitRest[k + 1].startsWith('-')) k += 1
              else if (!GIT_TAG_READONLY_BOOL_FLAGS.has(t)) { blockedTag = true; break }
              continue
            }
            if (!GIT_TAG_READONLY_BOOL_FLAGS.has(t)) {
              blockedTag = true
              break
            }
            continue
          }
          tagPos.push(t)
        }
        if (blockedTag || (!hasListFlag && tagPos.length > 0)) {
          requests.push({ action: 'delete_user_data', reason: 'git_tag_mutation' })
        }
      }
      continue
    }

    // 5. `gh` CLI: blocked completely during unprompted turns (`blockNetworkEgress: true`);
    //    in approved turns, strict read-only allowlist (`view`/`list`/`status`/`diff`/`checks` and
    //    `gh api` GET/HEAD) with NO `--hostname` / `-H`/`--header` overrides and NO `gh search`
    //    egress; fail closed on `gh pr merge`, `gh api` merge/mutation, and ALL public GitHub mutations.
    if (headBase === 'gh' || headBase === 'gh.exe') {
      if (blockNetworkEgress) {
        requests.push({ action: 'external_send', reason: 'unprompted_network_egress_blocked' })
        continue
      }
      const ghTopArgs = expandPosixShortFlags(segTokens.slice(1), {
        valueFlags: GH_TOP_VALUE_SHORT_FLAGS,
        stopAtPositional: true,
      })
      let g = 0
      const ghSubs = []
      let ghBlockedEgress = false
      while (g < ghTopArgs.length && ghSubs.length < 2) {
        const tok = ghTopArgs[g]
        if (tok === '--hostname' || tok.startsWith('--hostname=') || tok === '-H' || tok === '--header' || tok.startsWith('--header=')) {
          requests.push({ action: 'external_send', reason: 'gh_custom_host_or_header_blocked' })
          ghBlockedEgress = true
          break
        }
        if (tok === '-R' || tok === '--repo') {
          g += 2
          continue
        }
        if (tok.startsWith('-')) { g += 1; continue }
        ghSubs.push(tok.toLowerCase())
        g += 1
      }
      if (ghBlockedEgress) continue
      if (ghSubs[0] === 'pr' && ghSubs[1] === 'merge') {
        requests.push({ action: 'merge_pr', targetBranch: 'main' })
      } else if (ghSubs[0] === 'search') {
        requests.push({ action: 'external_send', reason: 'gh_search_egress_blocked' })
      } else if (ghSubs[0] === 'api') {
        const apiStartIdx = ghTopArgs.findIndex(t => t.toLowerCase() === 'api')
        const apiTokens = expandPosixShortFlags(
          apiStartIdx >= 0 ? ghTopArgs.slice(apiStartIdx + 1) : ghTopArgs,
          { valueFlags: GH_API_VALUE_SHORT_FLAGS },
        )
        let method = null
        let hasBodyField = false
        let endpoint = ''
        let apiBlockedEgress = false
        for (let k = 0; k < apiTokens.length; k += 1) {
          const t = apiTokens[k]
          if (t === '--') {
            if (!endpoint && apiTokens[k + 1]) endpoint = apiTokens[k + 1]
            break
          }
          if (t === '--hostname' || t.startsWith('--hostname=') || t === '-H' || t === '--header' || t.startsWith('--header=')) {
            requests.push({ action: 'external_send', reason: 'gh_custom_host_or_header_blocked' })
            apiBlockedEgress = true
            break
          }
          if (t === '-X' || t === '--method') {
            method = String(apiTokens[k + 1] ?? '').trim().toUpperCase()
            k += 1
            continue
          }
          if (t.startsWith('--method=')) {
            method = t.slice(9).trim().toUpperCase()
            continue
          }
          if (t === '-f' || t === '-F' || t === '--field' || t === '--raw-field' || t === '--input'
            || t.startsWith('--field=') || t.startsWith('--raw-field=') || t.startsWith('--input=')) {
            hasBodyField = true
            if (t === '-f' || t === '-F' || t === '--field' || t === '--raw-field' || t === '--input') k += 1
            continue
          }
          if (t === '-q' || t === '--jq' || t === '-t' || t === '--template') {
            k += 1
            continue
          }
          if (t.startsWith('-')) continue
          if (!endpoint) endpoint = t
        }
        if (apiBlockedEgress) continue
        const effectiveMethod = method || (hasBodyField ? 'POST' : 'GET')
        if (/\/pulls\/[^/]+\/merge(?:$|[?/#])|\/merges(?:$|[?/#])/i.test(endpoint)) {
          requests.push({ action: 'merge_pr', targetBranch: 'main', reason: 'gh_api_merge' })
        } else if (hasBodyField || (effectiveMethod !== 'GET' && effectiveMethod !== 'HEAD')) {
          requests.push({ action: 'external_send', reason: 'gh_api_mutation' })
        }
      } else {
        const isReadOnlyGh = ghSubs.length === 0
          || ghSubs[0] === 'status'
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

    // 7. Workspace-verified file/directory write primitives (`mkdir`, `touch`, `cp`, `mv`, `tee`)
    //    and strictly flag-allowlisted read-only `curl`/`wget` with output verification.
    //    (`sed` is intentionally excluded — Bots use the path-checked `edit` / `apply_patch` tools.)
    const writeTargets = []
    const addWriteTarget = (path, fullOverwrite = false, directoryOverwrite = false, createsDir = false) => {
      if (path) {
        writeTargets.push({
          path,
          fullOverwrite: fullOverwrite === true,
          directoryOverwrite: directoryOverwrite === true,
          createsDir: createsDir === true,
        })
      }
    }
    if (SHELL_WRITE_TARGET_TOOLS.has(headBase)) {
      if (headBase === 'tee') {
        const teeArgs = expandPosixShortFlags(segTokens.slice(1), { powerShell })
        let teeAppend = false
        const teeFiles = []
        let teeBlocked = false
        for (let k = 0; k < teeArgs.length; k += 1) {
          const t = teeArgs[k]
          if (t === '--') { teeFiles.push(...teeArgs.slice(k + 1).filter(f => f !== '-')); break }
          if (t.startsWith('-') && t !== '-') {
            if (powerShell || !TEE_SAFE_BOOL_FLAGS.has(t)) {
              requests.push({ action: 'delete_user_data', reason: powerShell ? 'unverified_pwsh_flag' : 'unverified_write_flag' })
              teeBlocked = true
              break
            }
            if (t === '-a' || t === '--append') teeAppend = true
            continue
          }
          if (t !== '-') teeFiles.push(t)
        }
        if (!teeBlocked) {
          for (const f of teeFiles) addWriteTarget(f, !teeAppend)
        }
      } else if (headBase === 'mkdir') {
        const mkdirArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: MKDIR_VALUE_SHORT_FLAGS, powerShell })
        for (let k = 0; k < mkdirArgs.length; k += 1) {
          const t = mkdirArgs[k]
          if (t === '--') { for (const d of mkdirArgs.slice(k + 1)) addWriteTarget(d, false, false, true); break }
          if (t.startsWith('-')) {
            if (powerShell) {
              requests.push({ action: 'delete_user_data', reason: 'unverified_pwsh_flag' })
              break
            }
            if (MKDIR_SAFE_BOOL_FLAGS.has(t)) continue
            if (MKDIR_SAFE_VALUE_FLAGS.has(t)) { k += 1; continue }
            const eqIdx = t.indexOf('=')
            if (eqIdx > 2 && MKDIR_SAFE_VALUE_FLAGS.has(t.slice(0, eqIdx))) continue
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            break
          }
          addWriteTarget(t, false, false, true)
        }
      } else if (headBase === 'touch') {
        const touchArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: TOUCH_VALUE_SHORT_FLAGS, powerShell })
        for (let k = 0; k < touchArgs.length; k += 1) {
          const t = touchArgs[k]
          if (t === '--') { for (const f of touchArgs.slice(k + 1)) if (f !== '-') addWriteTarget(f, false); break }
          if (t.startsWith('-') && t !== '-') {
            if (powerShell) {
              requests.push({ action: 'delete_user_data', reason: 'unverified_pwsh_flag' })
              break
            }
            if (t === '-r' || t === '--reference') {
              const refPath = touchArgs[k + 1]
              if (!refPath) {
                requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
                break
              }
              pushReadTarget(refPath, 'touch_reference_read')
              k += 1
              continue
            }
            if (t.startsWith('--reference=')) {
              const refPath = t.slice('--reference='.length)
              if (!refPath) {
                requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
                break
              }
              pushReadTarget(refPath, 'touch_reference_read')
              continue
            }
            if (TOUCH_SAFE_BOOL_FLAGS.has(t)) continue
            if (TOUCH_SAFE_VALUE_FLAGS.has(t)) { k += 1; continue }
            const eqIdx = t.indexOf('=')
            if (eqIdx > 2 && TOUCH_SAFE_VALUE_FLAGS.has(t.slice(0, eqIdx))) continue
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            break
          }
          if (t !== '-') addWriteTarget(t, false)
        }
      } else {
        // cp / mv: strict flag allowlist (rejects PowerShell `-Param:Value` and recursive `-r`/`-R`/`-a`
        // directory copies whose nested targets cannot be statically validated), AND resolves BOTH
        // destination AND `<destDir>/<basename(src)>` for every source with `fullOverwrite: true` so
        // `cp /dev/null notes.md`, `mv empty.txt notes.md`, `cp sub/.gitattributes .`, or `cp payload sub`
        // can never clobber existing user files or bypass `.git`/workspace fences!
        const cpMvArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: CP_MV_VALUE_SHORT_FLAGS, powerShell })
        const safeBoolFlags = headBase === 'mv' ? MV_SAFE_BOOL_FLAGS : CP_SAFE_BOOL_FLAGS
        const pos = []
        let explicitTargetDir = null
        let blockedCpMv = false
        for (let k = 0; k < cpMvArgs.length; k += 1) {
          const t = cpMvArgs[k]
          if (t === '--') { pos.push(...cpMvArgs.slice(k + 1)); break }
          if (t.startsWith('-') && t !== '-') {
            if (powerShell) {
              requests.push({ action: 'delete_user_data', reason: 'unverified_pwsh_flag' })
              blockedCpMv = true
              break
            }
            if (t === '-t' || t === '--target-directory') {
              if (!cpMvArgs[k + 1]) {
                requests.push({ action: 'file_write', targetPath: '', outsideWorkspace: true, reason: 'unverified_write_flag' })
                blockedCpMv = true
                break
              }
              explicitTargetDir = cpMvArgs[k + 1]
              addWriteTarget(explicitTargetDir, true)
              k += 1
              continue
            }
            if (t.startsWith('--target-directory=')) {
              explicitTargetDir = t.slice('--target-directory='.length)
              addWriteTarget(explicitTargetDir, true)
              continue
            }
            if (t === '-S' || t === '--suffix') { k += 1; continue }
            if (t.startsWith('--suffix=')) continue
            if (safeBoolFlags.has(t)) continue
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            blockedCpMv = true
            break
          }
          pos.push(t)
        }
        if (!blockedCpMv) {
          const destDir = explicitTargetDir ?? (pos.length > 0 ? pos.at(-1) : null)
          const sources = explicitTargetDir !== null ? pos : pos.slice(0, -1)
          if (headBase === 'mv') {
            for (const src of sources) addWriteTarget(src, true, true)
            if (explicitTargetDir === null && destDir !== null) addWriteTarget(destDir, true, false)
          } else {
            for (const src of sources) pushReadTarget(src, 'cp_source_read')
            if (explicitTargetDir === null && destDir !== null) addWriteTarget(destDir, true, false)
          }
          if (destDir !== null) {
            const resolvedDestBase = resolveWithCwd(destDir, currentCwd)
            for (const src of sources) {
              const srcBase = String(src ?? '').trim().replace(/[/\\]+$/, '').split(/[/\\]/).at(-1) ?? ''
              if (srcBase === '' || srcBase === '.' || srcBase === '..') {
                requests.push({ action: 'file_write', targetPath: '', outsideWorkspace: true, reason: 'cp_mv_unverified_source' })
              } else {
                addWriteTarget(resolveWithCwd(srcBase, resolvedDestBase), true, headBase === 'mv')
              }
            }
          }
        }
      }
    } else if (headBase === 'curl') {
      if (blockNetworkEgress || blockShellNetworkEgress) {
        requests.push({ action: 'external_send', reason: blockNetworkEgress ? 'unprompted_network_egress_blocked' : 'autonomy_network_egress_blocked' })
        continue
      }
      const curlArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: CURL_VALUE_SHORT_FLAGS, powerShell })
      let method = null
      let hasMutationPayload = false
      let writesToCwd = false
      let globOff = false
      let outputDir = null
      let segmentUrls = []
      let segmentOutFiles = []
      let segmentExtraOutFiles = []
      let blockedCurl = false
      const flushCurlSegment = () => {
        for (const u of segmentUrls) {
          if (!isAllowedHttpUrlToken(u)) {
            requests.push({ action: 'external_send', reason: 'curl_unsafe_scheme' })
          }
          // Without `-g`/`--globoff`, curl expands `{a,b}`/`[1-9]` URL globs and substitutes
          // `#1` in `-o`/`--output`/etc., bypassing workspace, `.git/`, and overwrite fences!
          if (!globOff && /[{}[\]]/.test(u)) {
            requests.push({ action: 'external_send', reason: 'curl_url_glob_blocked' })
          }
        }
        const destBase = outputDir ? resolveWithCwd(outputDir, currentCwd) : (currentCwd || '.')
        if (!globOff) {
          const allOutTargets = [
            ...(outputDir ? [outputDir] : []),
            ...segmentOutFiles,
            ...segmentExtraOutFiles,
          ]
          if (allOutTargets.some(target => target.includes('#'))) {
            requests.push({ action: 'delete_user_data', reason: 'curl_glob_output_blocked' })
          }
        }
        for (const outFile of segmentOutFiles) {
          addWriteTarget(outputDir ? resolveWithCwd(outFile, destBase) : outFile, true)
        }
        for (const extraOut of segmentExtraOutFiles) {
          addWriteTarget(extraOut, true)
        }
        if (writesToCwd) {
          addWriteTarget(destBase, false)
          if (segmentUrls.length === 0) {
            requests.push({ action: 'file_write', targetPath: '', outsideWorkspace: true, reason: 'curl_remote_output_unparsed' })
          } else {
            for (const u of segmentUrls) {
              const fname = extractRemoteDownloadFilename(u)
              if (!fname) {
                requests.push({ action: 'file_write', targetPath: '', outsideWorkspace: true, reason: 'curl_remote_output_unparsed' })
              } else {
                addWriteTarget(resolveWithCwd(fname, destBase), true)
              }
            }
          }
        }
        const effMethod = method || (hasMutationPayload ? 'POST' : 'GET')
        if (hasMutationPayload || (effMethod !== 'GET' && effMethod !== 'HEAD')) {
          requests.push({ action: 'external_send', reason: 'http_mutation' })
        }
        method = null
        hasMutationPayload = false
        writesToCwd = false
        globOff = false
        outputDir = null
        segmentUrls = []
        segmentOutFiles = []
        segmentExtraOutFiles = []
      }
      for (let k = 0; k < curlArgs.length; k += 1) {
        const t = curlArgs[k]
        if (t === '--') {
          segmentUrls.push(...curlArgs.slice(k + 1))
          break
        }
        if (t === '-K' || t === '--config' || t.startsWith('--config=') || t === '--netrc-file' || t.startsWith('--netrc-file=')) {
          requests.push({ action: 'external_send', reason: 'curl_config_blocked' })
          blockedCurl = true
          break
        }
        // Evaluate each `--next` / `-:` request independently so a later `-X GET` never masks an earlier `POST`.
        if (t === '--next' || t === '-:') {
          flushCurlSegment()
          continue
        }
        if (t === '-g' || t === '--globoff') {
          globOff = true
          continue
        }
        if (t === '--output-dir') {
          const val = curlArgs[k + 1]
          if (!val || val.startsWith('-')) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            blockedCurl = true
            break
          }
          outputDir = val
          addWriteTarget(val, false)
          k += 1
          continue
        }
        if (t.startsWith('--output-dir=')) {
          const val = t.slice('--output-dir='.length)
          if (!val || val.startsWith('-')) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            blockedCurl = true
            break
          }
          outputDir = val
          addWriteTarget(val, false)
          continue
        }
        if (t === '-o' || t === '--output') {
          const val = curlArgs[k + 1]
          if (!val || (val.startsWith('-') && val !== '-')) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            blockedCurl = true
            break
          }
          if (val !== '-') segmentOutFiles.push(val)
          k += 1
          continue
        }
        if (t.startsWith('--output=')) {
          const val = t.slice('--output='.length)
          if (!val || (val.startsWith('-') && val !== '-')) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            blockedCurl = true
            break
          }
          if (val !== '-') segmentOutFiles.push(val)
          continue
        }
        if (t === '-D' || t === '--dump-header'
          || t === '-c' || t === '--cookie-jar' || t === '--trace' || t === '--trace-ascii'
          || t === '--stderr' || t === '--etag-save' || t === '--hsts' || t === '--alt-svc') {
          const val = curlArgs[k + 1]
          if (!val || (val.startsWith('-') && val !== '-')) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            blockedCurl = true
            break
          }
          if (val !== '-') segmentExtraOutFiles.push(val)
          k += 1
          continue
        }
        if (/^--(?:dump-header|cookie-jar|trace|trace-ascii|stderr|etag-save|hsts|alt-svc)=/.test(t)) {
          const val = t.slice(t.indexOf('=') + 1)
          if (!val || (val.startsWith('-') && val !== '-')) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            blockedCurl = true
            break
          }
          if (val !== '-') segmentExtraOutFiles.push(val)
          continue
        }
        // `-O` / `--remote-name` writes to current directory under the remote basename (NOT the next URL arg!).
        if (t === '-O' || t === '--remote-name' || t === '--remote-name-all') {
          writesToCwd = true
          continue
        }
        if (t === '-X' || t === '--request') {
          method = String(curlArgs[k + 1] ?? '').trim().toUpperCase()
          k += 1
          continue
        }
        if (t.startsWith('--request=')) {
          method = t.slice('--request='.length).trim().toUpperCase()
          continue
        }
        if (t === '-d' || t === '--data' || t === '--data-ascii' || t === '--data-raw' || t === '--data-binary' || t === '--data-urlencode'
          || t === '-F' || t === '--form' || t === '--form-string' || t === '-T' || t === '--upload-file' || t === '--json'
          || /^--(?:data(?:-(?:ascii|raw|binary|urlencode))?|form(?:-string)?|upload-file|json)=/.test(t)) {
          hasMutationPayload = true
          if (!t.includes('=')) k += 1
          continue
        }
        if (t.startsWith('-')) {
          if (CURL_SAFE_BOOL_FLAGS.has(t)) continue
          if (CURL_SAFE_VALUE_FLAGS.has(t)) {
            const val = String(curlArgs[k + 1] ?? '').trim()
            if (val.startsWith('@')) {
              requests.push({ action: 'external_send', reason: 'curl_file_read_blocked' })
              blockedCurl = true
              break
            }
            k += 1
            continue
          }
          const eqIdx = t.indexOf('=')
          if (eqIdx > 2 && CURL_SAFE_VALUE_FLAGS.has(t.slice(0, eqIdx))) {
            const val = t.slice(eqIdx + 1).trim()
            if (val.startsWith('@')) {
              requests.push({ action: 'external_send', reason: 'curl_file_read_blocked' })
              blockedCurl = true
              break
            }
            continue
          }
          // Strict fail-closed on any unverified curl flag (e.g. `-w`/`--write-out`, `--mail-from`, `--quote`, `--append`).
          requests.push({ action: 'external_send', reason: 'curl_unverified_flag' })
          blockedCurl = true
          break
        }
        segmentUrls.push(t)
      }
      if (!blockedCurl) flushCurlSegment()
    } else if (headBase === 'wget') {
      if (blockNetworkEgress || blockShellNetworkEgress) {
        requests.push({ action: 'external_send', reason: blockNetworkEgress ? 'unprompted_network_egress_blocked' : 'autonomy_network_egress_blocked' })
        continue
      }
      const wgetArgs = expandPosixShortFlags(segTokens.slice(1), { valueFlags: WGET_VALUE_SHORT_FLAGS, powerShell })
      let method = null
      let hasMutationPayload = false
      let stdoutOnly = false
      let hasExplicitOut = false
      let isSpider = false
      let dirPrefix = null
      const wgetUrls = []
      let blockedWget = false
      for (let k = 0; k < wgetArgs.length; k += 1) {
        const t = wgetArgs[k]
        if (t === '--') {
          wgetUrls.push(...wgetArgs.slice(k + 1))
          break
        }
        if (t === '--config' || t.startsWith('--config=') || t === '-i' || t === '--input-file' || t.startsWith('--input-file=')
          || t === '-e' || t === '--execute' || t.startsWith('--execute=')) {
          requests.push({ action: 'external_send', reason: 'wget_config_blocked' })
          blockedWget = true
          break
        }
        if (t === '-O' || t === '--output-document' || t === '-o' || t === '--output-file' || t === '-a' || t === '--append-output' || t === '-P' || t === '--directory-prefix') {
          const val = wgetArgs[k + 1]
          const allowsDashStdout = t === '-O' || t === '--output-document'
          if (!val || (val.startsWith('-') && !(allowsDashStdout && val === '-'))) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            blockedWget = true
            break
          }
          const isOverwritingFlag = t === '-O' || t === '--output-document' || t === '-o' || t === '--output-file'
          if (allowsDashStdout) {
            hasExplicitOut = true
            if (val === '-') stdoutOnly = true
          }
          if ((t === '-P' || t === '--directory-prefix') && val !== '-') {
            dirPrefix = val
          }
          if (val !== '-') addWriteTarget(val, isOverwritingFlag)
          k += 1
          continue
        }
        if (t.startsWith('--output-document=') || t.startsWith('--output-file=') || t.startsWith('--append-output=') || t.startsWith('--directory-prefix=')) {
          const val = t.slice(t.indexOf('=') + 1)
          const allowsDashStdout = t.startsWith('--output-document=')
          if (!val || (val.startsWith('-') && !(allowsDashStdout && val === '-'))) {
            requests.push({ action: 'delete_user_data', reason: 'unverified_write_flag' })
            blockedWget = true
            break
          }
          const isOverwritingFlag = t.startsWith('--output-document=') || t.startsWith('--output-file=')
          if (allowsDashStdout) {
            hasExplicitOut = true
            if (val === '-') stdoutOnly = true
          }
          if (t.startsWith('--directory-prefix=') && val !== '-') {
            dirPrefix = val
          }
          if (val !== '-') addWriteTarget(val, isOverwritingFlag)
          continue
        }
        if (t === '--method') {
          method = String(wgetArgs[k + 1] ?? '').trim().toUpperCase()
          k += 1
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
        if (t === '--spider') { isSpider = true; continue }
        if (t.startsWith('-')) {
          if (WGET_SAFE_BOOL_FLAGS.has(t)) continue
          if (WGET_SAFE_VALUE_FLAGS.has(t)) { k += 1; continue }
          const eqIdx = t.indexOf('=')
          if (eqIdx > 2 && WGET_SAFE_VALUE_FLAGS.has(t.slice(0, eqIdx))) continue
          // Strict fail-closed on any unverified wget flag (e.g. `--mirror`, `--recursive`, `--content-disposition`).
          requests.push({ action: 'external_send', reason: 'wget_unverified_flag' })
          blockedWget = true
          break
        }
        wgetUrls.push(t)
      }
      if (!blockedWget) {
        for (const u of wgetUrls) {
          if (!isAllowedHttpUrlToken(u)) {
            requests.push({ action: 'external_send', reason: 'wget_unsafe_scheme' })
          }
        }
        if (!hasExplicitOut && !stdoutOnly && !isSpider) {
          const destBase = dirPrefix ? resolveWithCwd(dirPrefix, currentCwd) : (currentCwd || '.')
          addWriteTarget(destBase, false)
          if (wgetUrls.length === 0) {
            requests.push({ action: 'file_write', targetPath: '', outsideWorkspace: true, reason: 'wget_remote_output_unparsed' })
          } else {
            for (const u of wgetUrls) {
              const fname = extractRemoteDownloadFilename(u)
              if (!fname) {
                requests.push({ action: 'file_write', targetPath: '', outsideWorkspace: true, reason: 'wget_remote_output_unparsed' })
              } else {
                addWriteTarget(resolveWithCwd(fname, destBase), true)
              }
            }
          }
        }
        const effMethod = method || (hasMutationPayload ? 'POST' : 'GET')
        if (hasMutationPayload || (effMethod !== 'GET' && effMethod !== 'HEAD')) {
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

    for (const target of writeTargets) {
      pushWriteTarget(target.path, null, {
        fullOverwrite: target.fullOverwrite === true,
        directoryOverwrite: target.directoryOverwrite === true,
        createsDir: target.createsDir === true,
      })
    }
  }
  return requests
}

export function inspectShellRedlines(command, options = {}) {
  const all = inspectShellRedlinesAll(command, options)
  return all.find(r => r.action !== 'file_read' || r.outsideWorkspace === true) ?? all[0] ?? null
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
      '- Go directly from a brief idea, open clue, or verified problem to a complete, verified ready deliverable inside the Bot workspace (document, analysis, plan, design, or workspace code edits) without pausing for unnecessary confirmation.',
      '- State key assumptions, concrete verification evidence, and an honest "Not tried" note when anything could not be verified (such as Git commits/pushes, external test suites, or external actions reserved for explicit user sign-off during autonomous turns).',
      '- Still pause and ask the user for mutually exclusive direction trade-offs or breaking changes, and never cross hard redlines without explicit approval (external/public messages, deleting user data, spending money, escaping workspace boundaries, pushing protected Git branches, or auto-merging into main).',
    ].join('\n')
  }
  // Default: `proactive`
  return [
    '## Autonomy: More proactive (default)',
    '- When given a brief idea, rough prompt, or verified open task, make reasonable locally-reversible assumptions and drive straight to a concrete, verified draft deliverable inside the Bot workspace (report, draft doc, analysis, prototype, or reversible file edits) ready for the user to review instead of stalling on back-and-forth questions.',
    '- Verify your work before presenting it, clearly list any assumptions made, and note what was not tried (such as Git commits/pushes or external checks requiring explicit user confirmation during autonomous turns).',
    '- Pause only for genuine mutually exclusive product/direction trade-offs or external/irreversible actions (sending messages to others, deleting user data, spending money, pushing protected branches, or merging releases).',
  ].join('\n')
}
