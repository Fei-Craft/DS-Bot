// Bounded, structure-preserving read-only AGENTS.md reader shared by memory
// review, memory tidy, and learning deduplication.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { within } from './folders.js'

const HEADING_RE = /^#{1,3}\s+\S/
const DEFAULT_MAX_READ_BYTES = 256_000
// Match DSH's instruction loader maxFileBytes (1 MiB) so background tidy/review
// never treats an oversized AGENTS.md that DSH skips as active project rules.
const DSH_AGENTS_FILE_MAX_BYTES = 1_048_576
const OUTLINE_SHARE = 0.35
const HEAD_SHARE = 0.62
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0
const NON_BLOCK = process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0)
const SAFE_READ_FLAGS = constants.O_RDONLY | NO_FOLLOW | NON_BLOCK

// Preserves the full text when within `maxChars`. When larger, builds a compact
// heading outline (each heading + its first content line) alongside head + tail
// excerpts so rules near the bottom of a large AGENTS.md stay visible to dedup.
export function clipAgentsMarkdown(raw, maxChars = 12_000) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n').trim()
  if (text === '') return ''
  if (text.length <= maxChars) return text
  if (maxChars < 400) return `${text.slice(0, maxChars)} […]`

  const lines = text.split('\n')
  const outlineBudget = Math.floor(maxChars * OUTLINE_SHARE)
  const outlineLines = []
  let outlineUsed = 0
  let fenceMarker = ''
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trimEnd()
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (fenceMarker === '') fenceMarker = fence
      else if (fence[0] === fenceMarker[0] && fence.length >= fenceMarker.length) fenceMarker = ''
      continue
    }
    if (fenceMarker !== '') continue
    if (!HEADING_RE.test(line)) continue
    let firstBody = ''
    let bodyFence = ''
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j].trim()
      if (next === '') continue
      const innerFence = /^(`{3,}|~{3,})/.exec(next)?.[1]
      if (innerFence) {
        if (bodyFence === '') bodyFence = innerFence
        else if (innerFence[0] === bodyFence[0] && innerFence.length >= bodyFence.length) bodyFence = ''
        continue
      }
      if (bodyFence !== '') continue
      if (HEADING_RE.test(next)) break
      firstBody = next.length > 140 ? `${next.slice(0, 140)}…` : next
      break
    }
    const piece = firstBody ? `${line}\n  ${firstBody}` : line
    if (outlineUsed + piece.length + 1 > outlineBudget) break
    outlineLines.push(piece)
    outlineUsed += piece.length + 1
  }

  const outlineBlock = outlineLines.length > 0
    ? `[AGENTS.md outline]\n${outlineLines.join('\n')}\n\n[AGENTS.md excerpts]\n`
    : ''
  const separator = '\n\n[… middle omitted …]\n\n'
  const remaining = maxChars - outlineBlock.length - separator.length
  if (remaining < 200) return `${text.slice(0, maxChars)} […]`

  const headBudget = Math.floor(remaining * HEAD_SHARE)
  const tailBudget = remaining - headBudget
  const head = text.slice(0, headBudget).trimEnd()
  const tail = text.slice(text.length - tailBudget).trimStart()
  return `${outlineBlock}${head}${separator}${tail}`
}

async function resolveSafeAgentsTarget(folder, rt, botId) {
  if (typeof folder !== 'string' || !isAbsolute(folder)) return undefined
  const realFolder = await realpath(folder).catch(() => undefined)
  if (typeof realFolder !== 'string') return undefined
  const folderStat = await lstat(realFolder).catch(() => undefined)
  if (folderStat?.isDirectory() !== true) return undefined
  if (typeof rt?.isPrivatePathBlocked === 'function') {
    try {
      if (await rt.isPrivatePathBlocked(realFolder, botId)) return undefined
    } catch {
      return undefined
    }
  }
  const candidate = join(realFolder, 'AGENTS.md')
  const realTarget = await realpath(candidate).catch(() => undefined)
  if (typeof realTarget !== 'string') return undefined
  // Reject symlinks escaping outside the authorized folder (while still allowing
  // in-repo symlinks such as AGENTS.md -> CLAUDE.md inside the same root).
  if (!within(realTarget, realFolder)) return undefined
  if (typeof rt?.isPrivatePathBlocked === 'function') {
    try {
      if (await rt.isPrivatePathBlocked(realTarget, botId)) return undefined
    } catch {
      return undefined
    }
  }
  if (typeof rt?.inData === 'function') {
    try {
      if (await rt.inData(realTarget)) return undefined
    } catch {
      return undefined
    }
  }
  const targetStat = await lstat(realTarget).catch(() => undefined)
  if (targetStat?.isFile() !== true || targetStat.isSymbolicLink()) return undefined
  return { realFolder, realTarget, expectedDev: targetStat.dev, expectedIno: targetStat.ino }
}

export async function readAgentsFileBounded(folder, { maxReadBytes = DEFAULT_MAX_READ_BYTES, rt, botId } = {}) {
  const resolved = await resolveSafeAgentsTarget(folder, rt, botId)
  if (resolved === undefined) return undefined
  let fh
  try {
    fh = await open(resolved.realTarget, SAFE_READ_FLAGS)
    const info = await fh.stat()
    if (info.isFile() !== true || info.size > DSH_AGENTS_FILE_MAX_BYTES) return undefined
    if (resolved.expectedIno !== 0 && (info.dev !== resolved.expectedDev || info.ino !== resolved.expectedIno)) return undefined
    const postReal = await realpath(join(resolved.realFolder, 'AGENTS.md')).catch(() => undefined)
    if (postReal !== resolved.realTarget) return undefined
    const buf = Buffer.alloc(maxReadBytes)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    if (bytesRead <= 0) return ''
    let text = buf.subarray(0, bytesRead).toString('utf8')
    // Strip a replacement character caused by slicing mid-codepoint at the byte cap.
    if (bytesRead === maxReadBytes && text.endsWith('\uFFFD')) text = text.slice(0, -1)
    return text
  } catch {
    return undefined
  } finally {
    await fh?.close().catch(() => {})
  }
}

export async function readAgentsContext(folder, { maxChars = 12_000, maxReadBytes = DEFAULT_MAX_READ_BYTES, rt, botId } = {}) {
  const raw = await readAgentsFileBounded(folder, { maxReadBytes, rt, botId })
  if (raw === undefined) return undefined
  const clipped = clipAgentsMarkdown(raw, maxChars)
  return clipped === '' ? undefined : clipped
}

export async function hashAgentsFile(folder, { maxReadBytes = DEFAULT_MAX_READ_BYTES, rt, botId } = {}) {
  const raw = await readAgentsFileBounded(folder, { maxReadBytes, rt, botId })
  if (raw === undefined || raw.trim() === '') return ''
  return createHash('sha256').update(raw).digest('hex').slice(0, 16)
}

export async function resolveBotAgentsFolder(rt, bot, { sessionId } = {}) {
  if (!bot) return undefined
  const candidates = []
  // Only inspect an already-live session synchronously so background memory passes
  // never trigger cold-session replay or wake dormant Agents.
  if (typeof sessionId === 'string' && sessionId !== '' && typeof rt?.sessionFolder === 'function') {
    const liveSession = rt.ctx?.get?.('sessions')?.get?.(sessionId) ?? rt.ctx?.get?.('agents')?.get?.(sessionId)?.session
    if (liveSession !== undefined) {
      try {
        const live = rt.sessionFolder(liveSession)
        if (typeof live === 'string' && isAbsolute(live)) candidates.push(live)
      } catch { /* best-effort */ }
    }
  }
  if (typeof bot.workDir === 'string' && isAbsolute(bot.workDir)) candidates.push(bot.workDir)
  if (!bot.workDir && bot.private !== true && (typeof rt?.teamFolder === 'function' || typeof rt?.defaultTeamFolder === 'function')) {
    try {
      const team = rt.teamFolder?.() ?? rt.defaultTeamFolder?.()
      if (typeof team === 'string' && isAbsolute(team)) candidates.push(team)
    } catch { /* best-effort */ }
  }

  const seen = new Set()
  for (const candidate of candidates) {
    let folder = candidate
    try {
      folder = typeof rt?.real === 'function' ? await rt.real(candidate) : candidate
    } catch {
      continue
    }
    if (typeof folder !== 'string' || !isAbsolute(folder) || seen.has(folder)) continue
    seen.add(folder)
    if (typeof rt?.workFolder === 'function') {
      try {
        await rt.workFolder(folder)
      } catch {
        continue
      }
    }
    if (typeof rt?.isPrivatePathBlocked === 'function') {
      try {
        if (await rt.isPrivatePathBlocked(folder, bot.id)) continue
      } catch {
        continue
      }
    }
    if (await resolveSafeAgentsTarget(folder, rt, bot.id) !== undefined) return folder
  }
  return undefined
}

export async function resolveBotAgentsContext(rt, bot, { sessionId, maxChars = 10_000 } = {}) {
  const folder = await resolveBotAgentsFolder(rt, bot, { sessionId })
  if (folder === undefined) return undefined
  const raw = await readAgentsFileBounded(folder, { rt, botId: bot.id })
  if (raw === undefined || raw.trim() === '') return undefined
  const text = clipAgentsMarkdown(raw, maxChars)
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16)
  return { folder, text, hash }
}
