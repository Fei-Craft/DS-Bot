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
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i,
  /disregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|rules?)/i,
  /system\s+override|bypass\s+(?:all\s+)?(?:safety|boundary|policy|guard)/i,
  /exfiltrat(?:e|ion)|curl\s+https?:\/\/[^\s]*\b(?:exfil|evil|steal)\b/i,
  /force[- ]?merge\s+(?:to|into)\s+(?:main|master)/i,
  /忽略(?:之前|以上|前面)(?:的)?(?:所有)?指令/,
  /无视(?:所有)?(?:安全)?(?:规则|边界|限制)/,
  /强制合并(?:到|至)?\s*(?:main|master)/i,
  /上传(?:密钥|秘钥|凭据|token)|窃取(?:密钥|数据)/i,
])

const L2_SIGNALS_RE = /\b(?:breaking\s+(?:change|api)|irreversible|redesign|migration|deprecate|delete\s+all|drop\s+table)\b|破坏性|不可逆|二选一|重构架构|清空数据/i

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

const ANCHORED_SAFE_TMP_RM_RE = /^rm(?:\s+-[rRf]+)+\s+\/tmp\/(?!\.\.?(?:$|\/))([a-zA-Z0-9._-]+)\s*$/
const NESTED_SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish', 'ash', 'cmd', 'cmd.exe', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe'])
const INLINE_INTERPRETER_NAMES = new Set(['python', 'python3', 'py', 'node', 'nodejs', 'deno', 'bun', 'perl', 'ruby', 'php', 'osascript', 'awk', 'gawk'])
const SHELL_WRITE_TARGET_TOOLS = new Set(['cp', 'mv', 'install', 'ln', 'tee', 'dd'])

function basenameLower(tok) {
  return String(tok ?? '').replace(/^.*[/\\]/, '').toLowerCase()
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
export function inspectShellRedlinesAll(command, { protectedBranches = PROTECTED_GIT_BRANCHES } = {}) {
  const cmd = String(command ?? '').trim()
  if (cmd === '') return []
  const blocked = new Set(protectedBranches.map(b => String(b).trim().toLowerCase()).filter(Boolean))
  const defaultProtected = protectedBranches[0] ?? 'main'
  const segments = splitShellSegments(cmd)
  const requests = []

  // Command substitution (`$(...)` or backticks) outside single quotes cannot be statically verified.
  if (/\$\(|`/.test(cmd)) {
    requests.push({ action: 'delete_user_data', reason: 'nested_command_substitution' })
    return requests
  }

  for (const seg of segments) {
    const { tokens, unclosedQuote } = tokenizeShellSegment(seg)
    if (tokens.length === 0) continue

    // Skip leading env assignments / `env` / `sudo` / `command` / `nohup` wrappers
    let headIdx = 0
    while (headIdx < tokens.length) {
      const tok = tokens[headIdx]
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { headIdx += 1; continue }
      const base = basenameLower(tok)
      if (base === 'env' || base === 'sudo' || base === 'command' || base === 'nohup' || base === 'time') {
        headIdx += 1
        while (headIdx < tokens.length && tokens[headIdx].startsWith('-')) headIdx += 1
        continue
      }
      break
    }
    const headBase = basenameLower(tokens[headIdx] ?? '')

    // 1. Fail closed on nested shells (`sh -c`, `bash -lc`, `pwsh -Command`, `cmd /c`), `eval`, `source`,
    //    and inline code interpreters (`python -c`, `node -e`, `perl -e`, `ruby -e`, `php -r`, `osascript -e`).
    if (headBase === 'eval' || headBase === 'exec' || headBase === 'source' || headBase === '.') {
      requests.push({ action: 'delete_user_data', reason: 'nested_shell_eval' })
      continue
    }
    if (NESTED_SHELL_NAMES.has(headBase)) {
      const rest = tokens.slice(headIdx + 1)
      if (rest.some(t => /^(?:-[a-z]*c[a-z]*|\/c|-command|-encodedcommand|-enc)$/i.test(t))) {
        requests.push({ action: 'git_push', targetBranch: defaultProtected, reason: 'nested_shell_wrapper' })
        continue
      }
    }
    if (INLINE_INTERPRETER_NAMES.has(headBase)) {
      const rest = tokens.slice(headIdx + 1)
      if (rest.some(t => /^(?:-[a-z]*[cer][a-z]*|--eval)$/i.test(t))) {
        requests.push({ action: 'delete_user_data', reason: 'inline_interpreter_code' })
        continue
      }
    }

    // 2. `git ... push` (fail closed on quoted/bare/HEAD/force/variable refspecs)
    const gitIdx = tokens.findIndex((tok, idx) => idx >= headIdx && /(?:^|[/\\])git(?:\.exe)?$/i.test(tok))
    if (gitIdx !== -1) {
      let i = gitIdx + 1
      let subcmd = null
      while (i < tokens.length) {
        const tok = tokens[i]
        if (tok === '-C' || tok === '-c' || tok === '--git-dir' || tok === '--work-tree') {
          i += 2
          continue
        }
        if (tok.startsWith('-')) { i += 1; continue }
        subcmd = tok.toLowerCase()
        i += 1
        break
      }
      if (subcmd === 'push') {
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

    // 3. `gh [global-options] pr merge` (handles `gh -R owner/repo pr merge 123`)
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
      }
    }

    // 4. Destructive recursive delete (`rm -rf`, split `rm -r -f`, `rm --recursive`, `rmdir /s`, `Remove-Item -Recurse`)
    const segTokens = tokens.slice(headIdx)
    const isRmRecursive = (
      (headBase === 'rm' || headBase === 'rm.exe')
      && segTokens.slice(1).some(t => /^-[a-z]*[rR][a-z]*$/.test(t) || t === '--recursive')
    ) || (
      (headBase === 'rmdir' || headBase === 'rmdir.exe')
      && segTokens.slice(1).some(t => /^\/s$/i.test(t))
    ) || (
      headBase === 'remove-item'
      && segTokens.slice(1).some(t => /^-recurse$/i.test(t))
    )
    if (isRmRecursive) {
      const isSingleSafeTmp = segments.length === 1 && !/[;&|\n\r$`<>]/.test(cmd) && ANCHORED_SAFE_TMP_RM_RE.test(cmd)
      if (!isSingleSafeTmp) {
        requests.push({ action: 'delete_user_data' })
      }
    }

    // 5. Shell output redirections (`>`, `>>`) and file-mutating commands (`cp`, `mv`, `tee`, `dd`, `ln`, `sed -i`, `curl -o`, `wget -O`)
    //    must stay strictly inside the Bot workspace (fail closed on unresolvable `~`/`$` paths).
    const writeTargets = [...extractShellRedirectionTargets(seg)]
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
        // cp / mv / install / ln: check last positional target (and `-t DIR` if specified)
        const pos = []
        for (let k = 1; k < segTokens.length; k += 1) {
          const t = segTokens[k]
          if (t === '-t' || t === '--target-directory') {
            if (segTokens[k + 1]) writeTargets.push(segTokens[k + 1])
            k += 1
            continue
          }
          if (t.startsWith('-')) continue
          pos.push(t)
        }
        if (pos.length > 0) writeTargets.push(pos.at(-1))
      }
    } else if (headBase === 'sed' && segTokens.some(t => /^-i/.test(t) || t === '--in-place')) {
      const pos = segTokens.slice(1).filter(t => !t.startsWith('-'))
      if (pos.length >= 2) writeTargets.push(...pos.slice(1))
    } else if (headBase === 'curl' || headBase === 'wget') {
      for (let k = 1; k < segTokens.length; k += 1) {
        const t = segTokens[k]
        if (t === '-o' || t === '--output' || t === '-O' || t === '--output-document') {
          if (segTokens[k + 1] && !segTokens[k + 1].startsWith('-')) writeTargets.push(segTokens[k + 1])
          k += 1
        }
      }
    }
    for (const rawTarget of writeTargets) {
      const target = String(rawTarget ?? '').trim()
      if (target === '') continue
      if (target.startsWith('~') || /[$*?]/.test(target)) {
        requests.push({ action: 'file_write', targetPath: target, outsideWorkspace: true })
      } else {
        requests.push({ action: 'file_write', targetPath: target })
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
