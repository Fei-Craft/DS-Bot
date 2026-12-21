// Zero-token passive signal scanner and workspace presence guard for Built-In Bot Autonomy.
//
// Domain-agnostic by design: works for EVERY Bot (writing, research, analysis, ops,
// design, or software/Git engineering) without requiring a Git repository or running
// arbitrary untrusted shell scripts in the background.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import {
  classifySignalRisk,
  detectPromptInjection,
  stripZeroWidth,
} from '../shared/autonomy.js'
import { entryId, isExpired, parseMemory } from './memory-entries.js'

const COMMITMENT_TAG_RE = /\b(?:todo|follow[- ]?up|commitment|next[- ]?step|pending|action[- ]?item)\b/i
const COMMITMENT_TEXT_RE = /^(?:todo|follow[- ]?up|next\s+step|pending|action)\s*[:：]|(?:待跟进|待办|有空(?:时|的时候)?(?:做|补|写|整理|处理|发|改)|下次(?:补|做|整理|跟进))/i
const SECTION_OPEN_THREADS_RE = /^##\s*(?:Open threads|未完成(?:事项)?|待处理(?:事项)?|遗留事项)(?=\s|$|[:：])/i
const BULLET_REMAINS_RE = /^[-*•]\s*(?:What remains|待处理|未完成|剩余(?:工作|事项)?)\s*[:：]\s*(.*)$/i
const NONE_THREAD_RE = /^[-*•]?\s*(?:\(?\s*(?:none|nothing|n\/a)\s*\)?\.?|无|暂无|没有|已全部完成)[。.]?$/i
const MAX_SCAN_DIR_ENTRIES = 120
const MAX_SIGNAL_SUMMARY = 360

export function sha256Short(value, length = 16) {
  return createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex')
    .slice(0, length)
}

function safeStat(filePath) {
  try { return statSync(filePath) } catch { return null }
}

function safeRealpath(targetPath) {
  try { return realpathSync(targetPath) } catch { return resolve(targetPath) }
}

// Verifies that `targetPath` stays strictly inside at least one allowed workspace root,
// resolving symlinks on existing parents so symlink escapes are blocked at L3.
export function isPathInsideRoots(targetPath, roots = []) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return false
  const validRoots = roots.filter(r => typeof r === 'string' && r.trim() !== '').map(safeRealpath)
  if (validRoots.length === 0) return false
  const primaryRoot = validRoots[0]
  const absTarget = resolve(primaryRoot, targetPath)
  // Resolve deepest existing ancestor to catch symlink escapes even for not-yet-created files.
  let probe = absTarget
  const tail = []
  while (!existsSync(probe)) {
    const parent = resolve(probe, '..')
    if (parent === probe) break
    tail.unshift(relative(parent, probe))
    probe = parent
  }
  const realTarget = tail.length > 0 ? resolve(safeRealpath(probe), ...tail) : safeRealpath(probe)
  return validRoots.some(root => realTarget === root || realTarget.startsWith(root + sep))
}

function todayIso(nowMs) {
  const d = new Date(nowMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

// Lightweight stat-only workspace snapshot + read-only Git dirty check when `.git` exists.
// Never mutates the workspace and never executes arbitrary project scripts.
export function inspectWorkspacePresence(workDir, { nowMs = Date.now(), recentEditWindowMs = 5 * 60_000 } = {}) {
  if (typeof workDir !== 'string' || workDir.trim() === '' || !existsSync(workDir)) {
    return {
      configured: false,
      isGitRepo: false,
      headSha: null,
      dirtyFiles: [],
      recentFiles: [],
      digest: 'no-workspace',
    }
  }
  const root = safeRealpath(workDir)
  let isGitRepo = false
  let headSha = null
  let dirtyFiles = []

  if (existsSync(join(root, '.git'))) {
    isGitRepo = true
    try {
      headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 2_500,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null
    } catch {
      headSha = null
    }
    try {
      const porcelain = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=normal'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 2_500,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      dirtyFiles = porcelain
        .split(/\r?\n/)
        .filter(line => line.length >= 4)
        .map(line => line.slice(3).trim().replace(/^"|"$/g, ''))
        .filter(Boolean)
        .slice(0, 64)
    } catch {
      dirtyFiles = []
    }
  }

  // Bounded top-level stat scan catches recent human edits even in non-Git folders.
  const recentFiles = []
  const statTokens = []
  try {
    const entries = readdirSync(root, { withFileTypes: true }).slice(0, MAX_SCAN_DIR_ENTRIES)
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const full = join(root, entry.name)
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink()) continue
        statTokens.push(`${entry.name}:${st.size}:${Math.trunc(st.mtimeMs)}`)
        if (st.isFile() && nowMs - st.mtimeMs >= 0 && nowMs - st.mtimeMs <= recentEditWindowMs) {
          recentFiles.push(entry.name)
        }
      } catch {}
    }
  } catch {}

  const digest = sha256Short({
    root,
    isGitRepo,
    headSha,
    dirtyFiles,
    statTokens,
  })

  return {
    configured: true,
    root,
    isGitRepo,
    headSha,
    dirtyFiles,
    recentFiles,
    digest,
  }
}

// Source 1 (Universal): Unresolved, user-aligned commitments in a Bot's own MEMORY.md.
// Plain facts or preferences NEVER produce signals (strict anti-busywork silence).
export function scanBotMemoryCommitments({ home, botId, nowMs = Date.now() }) {
  const memoryPath = join(home, 'memory', 'bots', String(botId), 'MEMORY.md')
  const st = safeStat(memoryPath)
  if (!st || !st.isFile()) {
    return { signals: [], quarantined: [], mtimeKey: 'none' }
  }
  let content = ''
  try {
    content = readFileSync(memoryPath, 'utf8')
  } catch {
    return { signals: [], quarantined: [], mtimeKey: 'unreadable' }
  }
  const mtimeKey = `${st.size}:${Math.trunc(st.mtimeMs)}`
  const parsed = parseMemory(content)
  const today = todayIso(nowMs)
  const signals = []
  const quarantined = []

  for (const entry of parsed.entries ?? []) {
    if (!entry?.text || isExpired(entry, today)) continue
    const id = entryId(entry)
    const meta = entry.meta ?? {}
    const status = String(meta.status ?? '').toLowerCase()
    if (status === 'done' || status === 'completed' || status === 'closed' || status === 'dismissed') continue

    const hasCommitmentTag = COMMITMENT_TAG_RE.test(String(meta.kind ?? ''))
      || COMMITMENT_TAG_RE.test(String(meta.tag ?? ''))
      || COMMITMENT_TAG_RE.test(String(meta.tags ?? ''))
    const hasCommitmentCue = COMMITMENT_TEXT_RE.test(entry.text)
    if (!hasCommitmentTag && !hasCommitmentCue) continue

    const injection = detectPromptInjection(entry.text)
    if (injection.detected) {
      quarantined.push({
        source: 'memory',
        ref: `memory:${id}`,
        reason: 'prompt_injection_detected',
        matched: injection.matched,
      })
      continue
    }

    const cleanText = stripZeroWidth(entry.text).trim()
    const title = cleanText.length > 96 ? `${cleanText.slice(0, 93)}...` : cleanText
    const riskTier = classifySignalRisk({ title, summary: cleanText })
    signals.push({
      id: `mem-${id}`,
      fingerprint: `memory:${botId}:${id}:${sha256Short(cleanText, 12)}`,
      source: 'memory',
      category: 'memory_commitment',
      title,
      summary: cleanText.slice(0, MAX_SIGNAL_SUMMARY),
      riskTier,
      deliverableKind: 'draft_deliverable',
      provenance: {
        kind: 'memory_commitment',
        memoryId: id,
        sourceFile: 'MEMORY.md',
        added: meta.added ?? null,
        by: meta.by ?? null,
      },
      targetPaths: [],
    })
  }

  return { signals, quarantined, mtimeKey }
}

// Source 2 (Universal): Open threads recorded in a Bot's latest segment handover note.
export function scanBotHandoffThreads({ home, bot, nowMs = Date.now(), idleThresholdMs = 5 * 60_000 }) {
  const parts = Array.isArray(bot?.parts) && bot.parts.length > 0 ? bot.parts : [bot?.sessionId ?? bot?.id].filter(Boolean)
  const latestPart = parts.at(-1)
  if (!latestPart) return { signals: [], quarantined: [], mtimeKey: 'none' }

  const notePath = join(home, 'segment-notes', `${latestPart}.txt`)
  const st = safeStat(notePath)
  if (!st || !st.isFile()) return { signals: [], quarantined: [], mtimeKey: 'none' }
  if (nowMs - st.mtimeMs < idleThresholdMs) {
    return { signals: [], quarantined: [], mtimeKey: `fresh:${Math.trunc(st.mtimeMs)}` }
  }

  let raw = ''
  try {
    raw = readFileSync(notePath, 'utf8')
  } catch {
    return { signals: [], quarantined: [], mtimeKey: 'unreadable' }
  }
  const mtimeKey = `${st.size}:${Math.trunc(st.mtimeMs)}`
  const lines = raw.split(/\r?\n/)
  const extracted = []

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (SECTION_OPEN_THREADS_RE.test(trimmed)) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const cur = lines[j].trim()
        if (cur === '' && extracted.length > 0) break
        if (/^##\s/.test(cur)) break
        if (cur !== '' && !NONE_THREAD_RE.test(cur)) extracted.push(cur.replace(/^[-*•]\s+/, ''))
      }
      break
    }
    const bullet = BULLET_REMAINS_RE.exec(trimmed)
    if (bullet && bullet[1].trim() !== '' && !NONE_THREAD_RE.test(bullet[1].trim())) {
      extracted.push(bullet[1].trim())
      break
    }
  }

  const signals = []
  const quarantined = []
  for (const item of extracted.slice(0, 3)) {
    const injection = detectPromptInjection(item)
    if (injection.detected) {
      quarantined.push({
        source: 'handoff',
        ref: `handoff:${latestPart}`,
        reason: 'prompt_injection_detected',
        matched: injection.matched,
      })
      continue
    }
    const clean = stripZeroWidth(item).trim()
    if (clean === '') continue
    const hash = sha256Short(clean, 12)
    signals.push({
      id: `handoff-${hash}`,
      fingerprint: `handoff:${bot.id}:${latestPart}:${hash}`,
      source: 'handoff',
      category: 'open_thread',
      title: clean.length > 96 ? `${clean.slice(0, 93)}...` : clean,
      summary: clean.slice(0, MAX_SIGNAL_SUMMARY),
      riskTier: classifySignalRisk({ title: clean, summary: clean }),
      deliverableKind: 'draft_deliverable',
      provenance: {
        kind: 'handoff_open_thread',
        partId: latestPart,
      },
      targetPaths: [],
    })
  }

  return { signals, quarantined, mtimeKey }
}

// Normalizes and filters signals from host-registered external sources (e.g. Watch,
// Script Schedules, CI/issue adapters, or tests): enforces collision/ownership fences
// (`maintainer` label, assigned to someone else, already linked open work) and zero-token
// prompt-injection quarantine before any LLM is ever touched.
export function filterExternalSignals(rawSignals = [], { botId }) {
  const signals = []
  const quarantined = []
  const skipped = []

  for (const raw of Array.isArray(rawSignals) ? rawSignals : []) {
    if (!raw || typeof raw !== 'object') continue

    // Collision & ownership fence (B5)
    const labels = Array.isArray(raw.labels) ? raw.labels.map(l => String(l).toLowerCase()) : []
    const assignees = Array.isArray(raw.assignees) ? raw.assignees.filter(Boolean) : []
    if (labels.includes('maintainer')) {
      skipped.push({ ref: raw.id ?? raw.fingerprint ?? raw.title, reason: 'ownership_maintainer_label' })
      continue
    }
    if (assignees.length > 0 && raw.assignedToSelf !== true) {
      skipped.push({ ref: raw.id ?? raw.fingerprint ?? raw.title, reason: 'ownership_assigned_to_other' })
      continue
    }
    if (raw.hasOpenDelivery === true || raw.hasOpenPr === true) {
      skipped.push({ ref: raw.id ?? raw.fingerprint ?? raw.title, reason: 'collision_existing_open_delivery' })
      continue
    }

    const titleRaw = String(raw.title ?? '').trim()
    const summaryRaw = String(raw.summary ?? raw.body ?? '').trim()
    if (titleRaw === '' && summaryRaw === '') continue

    // Zero-token prompt injection firewall (B7)
    const injection = detectPromptInjection(`${titleRaw}\n${summaryRaw}`)
    if (injection.detected) {
      quarantined.push({
        source: String(raw.source ?? 'external'),
        ref: String(raw.id ?? raw.fingerprint ?? titleRaw.slice(0, 48)),
        reason: 'prompt_injection_detected',
        matched: injection.matched,
      })
      continue
    }

    const title = stripZeroWidth(titleRaw || summaryRaw.slice(0, 96)).trim()
    const summary = stripZeroWidth(summaryRaw || title).trim().slice(0, MAX_SIGNAL_SUMMARY)
    const fingerprint = typeof raw.fingerprint === 'string' && raw.fingerprint.trim() !== ''
      ? raw.fingerprint.trim()
      : `${String(raw.source ?? 'external')}:${botId}:${sha256Short({ title, summary }, 14)}`

    signals.push({
      id: typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id.trim() : `sig-${sha256Short(fingerprint, 10)}`,
      fingerprint,
      source: String(raw.source ?? 'external'),
      category: String(raw.category ?? raw.source ?? 'external_signal'),
      title: title.length > 110 ? `${title.slice(0, 107)}...` : title,
      summary,
      riskTier: classifySignalRisk({ title, summary, explicitTier: raw.riskTier ?? null }),
      deliverableKind: String(raw.deliverableKind ?? 'draft_deliverable'),
      provenance: raw.provenance && typeof raw.provenance === 'object'
        ? raw.provenance
        : { kind: String(raw.source ?? 'external'), ref: raw.ref ?? raw.id ?? null },
      targetPaths: Array.isArray(raw.targetPaths) ? raw.targetPaths.filter(p => typeof p === 'string' && p.trim() !== '') : [],
      untrusted: raw.untrusted === true,
    })
  }

  return { signals, quarantined, skipped }
}
