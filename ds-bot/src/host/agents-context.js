// Bounded, structure-preserving read-only AGENTS.md reader shared by memory
// review, memory tidy, and learning deduplication.
import { createHash } from 'node:crypto'
import { access, open } from 'node:fs/promises'
import { join } from 'node:path'

const HEADING_RE = /^#{1,3}\s+\S/
const DEFAULT_MAX_READ_BYTES = 256_000
const OUTLINE_SHARE = 0.35
const HEAD_SHARE = 0.62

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
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trimEnd()
    if (!HEADING_RE.test(line)) continue
    let firstBody = ''
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j].trim()
      if (next === '') continue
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

export async function readAgentsFileBounded(folder, { maxReadBytes = DEFAULT_MAX_READ_BYTES } = {}) {
  if (typeof folder !== 'string' || folder === '') return undefined
  const path = join(folder, 'AGENTS.md')
  let fh
  try {
    fh = await open(path, 'r')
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

export async function readAgentsContext(folder, { maxChars = 12_000, maxReadBytes = DEFAULT_MAX_READ_BYTES } = {}) {
  const raw = await readAgentsFileBounded(folder, { maxReadBytes })
  if (raw === undefined) return undefined
  const clipped = clipAgentsMarkdown(raw, maxChars)
  return clipped === '' ? undefined : clipped
}

export async function hashAgentsFile(folder, { maxReadBytes = DEFAULT_MAX_READ_BYTES } = {}) {
  const raw = await readAgentsFileBounded(folder, { maxReadBytes })
  if (raw === undefined || raw.trim() === '') return ''
  return createHash('sha256').update(raw).digest('hex').slice(0, 16)
}

async function hasAgentsFile(folder) {
  try {
    await access(join(folder, 'AGENTS.md'))
    return true
  } catch {
    return false
  }
}

export async function resolveBotAgentsFolder(rt, bot, { sessionId } = {}) {
  if (!bot) return undefined
  const candidates = []
  if (typeof sessionId === 'string' && sessionId !== '' && typeof rt?.readSessionFolder === 'function') {
    try {
      const live = await rt.readSessionFolder(sessionId)
      if (typeof live === 'string' && live !== '') candidates.push(live)
    } catch { /* best-effort */ }
  }
  if (typeof bot.workDir === 'string' && bot.workDir !== '') candidates.push(bot.workDir)

  const seen = new Set()
  for (const candidate of candidates) {
    let folder = candidate
    try {
      folder = typeof rt?.real === 'function' ? await rt.real(candidate) : candidate
    } catch {
      continue
    }
    if (seen.has(folder)) continue
    seen.add(folder)
    if (typeof rt?.workFolder === 'function') {
      try {
        await rt.workFolder(folder)
      } catch {
        continue
      }
    }
    if (await hasAgentsFile(folder)) return folder
  }
  return undefined
}

export async function resolveBotAgentsContext(rt, bot, { sessionId, maxChars = 10_000 } = {}) {
  const folder = await resolveBotAgentsFolder(rt, bot, { sessionId })
  if (folder === undefined) return undefined
  const raw = await readAgentsFileBounded(folder)
  if (raw === undefined || raw.trim() === '') return undefined
  const text = clipAgentsMarkdown(raw, maxChars)
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16)
  return { folder, text, hash }
}
