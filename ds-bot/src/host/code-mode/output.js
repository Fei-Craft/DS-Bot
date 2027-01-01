import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join, resolve } from 'node:path'

import { compactStructuredValue, safeJsonEncode } from './structured-truncate.js'

export const DEFAULT_SHARED_TEXT_BUDGET = 65536
export const DEFAULT_TOOL_ECHO_BUDGET = 32768
export const ECHO_MIN_BYTES = 1024
export const MAX_OUTPUT_ITEMS = 1024
export const MAX_OUTPUT_BYTES = 5 * 1024 * 1024
export const MAX_SESSION_LOG_BYTES = 64 * 1024 * 1024
export const MAX_LOG_SEGMENT_BYTES = 80
const HASHED_SEGMENT_PREFIX_CHARS = 32

// Keep path segments within POSIX NAME_MAX (255 bytes) with headroom for ".log"
// and Windows MAX_PATH, hashing the raw value whenever it exceeds the byte bound
// or contains non-ASCII characters so distinct long or non-ASCII IDs never collide
// after character sanitization.
export function sanitizeLogSegment(value, fallback = 'default') {
  const raw = String(value ?? '')
  const clean = raw.replace(/[^a-zA-Z0-9._-]/g, '_')
  if (/^\.*$/.test(clean)) return fallback
  if (Buffer.byteLength(raw, 'utf8') === raw.length && clean.length <= MAX_LOG_SEGMENT_BYTES) {
    return clean
  }
  const prefix = clean.slice(0, HASHED_SEGMENT_PREFIX_CHARS).replace(/^\.+/, '')
  const digest = sha1Hex(raw)
  return prefix ? `${prefix}-${digest}` : `${fallback}-${digest}`
}

function sha1Hex(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex')
}

function formatByteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function clampUtf8Head(buf, maxBytes) {
  let i = Math.min(Math.max(0, Math.floor(maxBytes)), buf.length)
  if (i >= buf.length) return buf.length
  while (i > 0 && (buf[i] & 0xc0) === 0x80) i -= 1
  return i
}

function clampUtf8Tail(buf, minIndex) {
  let j = Math.max(0, Math.min(buf.length, Math.floor(minIndex)))
  while (j < buf.length && (buf[j] & 0xc0) === 0x80) j += 1
  return j
}

export function cutHeadTailUtf8(text, budgetBytes, pointer) {
  const str = String(text ?? '')
  const buf = Buffer.from(str, 'utf8')
  const totalBytes = buf.length
  const budget = Math.max(0, Math.floor(budgetBytes))
  if (totalBytes <= budget) return str
  if (budget === 0) return ''

  // A small budget goes to the text itself, not to the path of the log.
  const noticeFor = cut => {
    const full = `[... ${cut} bytes cut from the middle of ${totalBytes} bytes; full output: ${pointer}]`
    return Buffer.byteLength(full, 'utf8') * 2 <= budget ? full : `[... ${cut} of ${totalBytes} bytes cut]`
  }

  let cutBytes = totalBytes
  let headEnd = 0
  let tailStart = totalBytes
  let notice = ''

  for (let pass = 0; pass < 4; pass += 1) {
    notice = noticeFor(cutBytes)
    const noticeBytes = Buffer.byteLength(notice, 'utf8')
    const sepBytes = 4 // '\n\n' before and after notice
    if (budget <= noticeBytes + sepBytes) {
      if (budget >= noticeBytes) return notice
      const noticeBuf = Buffer.from(notice, 'utf8')
      return noticeBuf.subarray(0, clampUtf8Head(noticeBuf, budget)).toString('utf8')
    }
    const keepBytes = budget - noticeBytes - sepBytes
    const headBudget = Math.floor(keepBytes / 2)
    const tailBudget = keepBytes - headBudget
    headEnd = clampUtf8Head(buf, headBudget)
    tailStart = clampUtf8Tail(buf, totalBytes - tailBudget)
    if (headEnd > tailStart) tailStart = headEnd
    const nextCut = tailStart - headEnd
    if (nextCut === cutBytes) break
    cutBytes = nextCut
  }

  notice = noticeFor(cutBytes)
  const head = headEnd > 0 ? buf.subarray(0, headEnd).toString('utf8') : ''
  const tail = tailStart < totalBytes ? buf.subarray(tailStart).toString('utf8') : ''
  if (head && tail) return `${head}\n\n${notice}\n\n${tail}`
  if (head) return `${head}\n\n${notice}`
  if (tail) return `${notice}\n\n${tail}`
  return notice
}

export function formatExecuteValue(value) {
  if (!value || typeof value !== 'object') return String(value ?? '')
  const headerParts = [`exit ${value.exitCode ?? 'null'}`]
  if (value.signal) headerParts.push(`signal=${value.signal}`)
  if (value.timedOut) headerParts.push('timedOut=true')
  if (value.jobId) headerParts.push(`jobId=${value.jobId}`)
  if (value.cwd) headerParts.push(`cwd=${value.cwd}`)
  const header = headerParts.join(' ')
  const output = typeof value.output === 'string' ? value.output : ''
  const stderr = typeof value.stderr === 'string' ? value.stderr : ''
  if (output && stderr) return `${header}\n${output}\n[stderr]\n${stderr}`
  if (stderr) return `${header}\n[stderr]\n${stderr}`
  return `${header}\n${output}`
}

function collectStrings(value, out, seen) {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (!value || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, seen)
  } else {
    for (const entry of Object.values(value)) collectStrings(entry, out, seen)
  }
}

// One line whatever the error of a call or its label holds: projection.js finds it by that.
const closingLineOf = parts => `[${parts.join(' · ').replace(/\s*\n\s*/g, ' ')}]`

// Normalize filesystem lookup keys to lowercase on case-insensitive platforms
// (Windows NTFS / macOS APFS) so ledgers whose sessionId or callId differ only in
// ASCII case share the same directory accounting, fileBytes, and activePaths protection.
function fsKey(filePath) {
  const resolved = resolve(filePath)
  return (process.platform === 'win32' || process.platform === 'darwin')
    ? resolved.toLowerCase()
    : resolved
}

// Process-wide shared directory accounting keyed by normalized `sessionLogDir`.
// Concurrent `ScriptOutputLedger` instances in the same session share byte totals,
// per-file byte sizes, directory-creation state, and currently open `activePaths` so
// crossing `maxSessionLogBytes` evicts closed older logs immediately on write without
// ever unlinking another open ledger's active log or overshooting the cap when two
// ledgers write to the same log file. Entries are reference-counted by active ledgers
// and deleted as soon as `activeCount` reaches 0.
/** @type {Map<string, { bytes: number | null, ensured: boolean, activeCount: number, activePaths: Map<string, number>, fileBytes: Map<string, number> }>} */
const sessionDirStates = new Map()

export class ScriptOutputLedger {
  static get _trackedSessionDirCount() {
    return sessionDirStates.size
  }

  constructor({
    logDir,
    sessionId = 'session',
    callId = 'call',
    sharedTextBudget = DEFAULT_SHARED_TEXT_BUDGET,
    toolEchoBudget = DEFAULT_TOOL_ECHO_BUDGET,
    redact = text => text,
    maxSessionLogBytes = MAX_SESSION_LOG_BYTES,
    storeImage,
  } = {}) {
    this.sharedTextBudget = Math.max(0, Math.floor(sharedTextBudget))
    this.toolEchoBudget = Math.max(0, Math.floor(toolEchoBudget))
    this.redact = typeof redact === 'function' ? redact : text => text
    this.storeImage = storeImage
    this.imageQueue = Promise.resolve()
    this.storedImages = new Map()
    this.maxSessionLogBytes = Math.max(0, Math.floor(maxSessionLogBytes))

    const safeSession = sanitizeLogSegment(sessionId, 'session')
    const safeCall = sanitizeLogSegment(callId, 'call')
    this.sessionLogDir = logDir ? join(logDir, safeSession) : null
    this._sessionDirKey = this.sessionLogDir ? fsKey(this.sessionLogDir) : null
    this.logPath = this.sessionLogDir ? join(this.sessionLogDir, `${safeCall}.log`) : null
    this._logPathKey = this.logPath ? fsKey(this.logPath) : null
    this.hasLog = false
    this._activeLogBytes = 0
    this.activeLogCapped = false
    this.closed = false
    this._dirState = null
    this._activePathRegistered = false
    this._closedSessionDirBytes = null
    this._closedSessionDirEnsured = false

    this.echoIndex = new Map()
    this.resultSeq = 0
    this.textCalls = 0
    this.textAfterCap = 0
    this.compactedPointers = []
    this.storeWarnings = []
    this.storeUnsaved = ''
    this.droppedTimers = 0
    this.modelTextBytes = 0
    this.modelOutputCut = false
    this.unfilteredEchoBytes = 0
    this.totalOutputItems = 0
    this.totalOutputBytes = 0
    this.buffered = []
  }

  get activeLogBytes() {
    if (this._dirState && this._logPathKey) {
      return this._dirState.fileBytes.get(this._logPathKey) ?? 0
    }
    if (!this.closed && this._sessionDirKey && this._logPathKey) {
      const shared = sessionDirStates.get(this._sessionDirKey)
      if (shared) return shared.fileBytes.get(this._logPathKey) ?? 0
    }
    return this._activeLogBytes
  }

  set activeLogBytes(value) {
    const bytes = Number.isFinite(value) ? Math.max(0, value) : 0
    this._activeLogBytes = bytes
    if (this._dirState && this._logPathKey) {
      if (bytes === 0) this._dirState.fileBytes.delete(this._logPathKey)
      else this._dirState.fileBytes.set(this._logPathKey, bytes)
    }
  }

  get _sessionDirBytes() {
    if (this._dirState) return this._dirState.bytes
    if (this.closed) return this._closedSessionDirBytes
    return this._sessionDirKey ? (sessionDirStates.get(this._sessionDirKey)?.bytes ?? null) : null
  }

  get _sessionDirEnsured() {
    if (this._dirState) return this._dirState.ensured
    if (this.closed) return this._closedSessionDirEnsured
    return this._sessionDirKey ? (sessionDirStates.get(this._sessionDirKey)?.ensured ?? false) : false
  }

  #bindSessionDir() {
    if (!this._sessionDirKey) return null
    if (this._dirState) return this._dirState
    if (this.closed) return sessionDirStates.get(this._sessionDirKey) ?? null
    let state = sessionDirStates.get(this._sessionDirKey)
    if (!state) {
      state = {
        bytes: null,
        ensured: false,
        activeCount: 0,
        activePaths: new Map(),
        fileBytes: new Map(),
      }
      sessionDirStates.set(this._sessionDirKey, state)
    }
    state.activeCount += 1
    if (this._logPathKey) {
      state.activePaths.set(this._logPathKey, (state.activePaths.get(this._logPathKey) ?? 0) + 1)
      this._activePathRegistered = true
    }
    this._dirState = state
    return state
  }

  #releaseActivePath(state) {
    if (!this._activePathRegistered || !state || !this._logPathKey) return
    this._activePathRegistered = false
    const remaining = (state.activePaths.get(this._logPathKey) ?? 1) - 1
    if (remaining <= 0) state.activePaths.delete(this._logPathKey)
    else state.activePaths.set(this._logPathKey, remaining)
  }

  #unbindSessionDir() {
    const state = this._dirState
    if (!state) return
    this._activeLogBytes = this._logPathKey ? (state.fileBytes.get(this._logPathKey) ?? 0) : 0
    this._closedSessionDirBytes = state.bytes
    this._closedSessionDirEnsured = state.ensured
    this._dirState = null
    this.#releaseActivePath(state)
    state.activeCount -= 1
    if (state.activeCount <= 0 && this._sessionDirKey && sessionDirStates.get(this._sessionDirKey) === state) {
      sessionDirStates.delete(this._sessionDirKey)
    }
  }

  #appendChunk(text, state) {
    try {
      fs.appendFileSync(this.logPath, text, 'utf8')
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
      fs.mkdirSync(this.sessionLogDir, { recursive: true })
      if (state) {
        state.ensured = true
        state.bytes = 0
        state.fileBytes.clear()
      }
      this._activeLogBytes = 0
      fs.appendFileSync(this.logPath, text, 'utf8')
    }
  }

  _scanSessionDirBytes() {
    const state = this.#bindSessionDir()
    if (!this.sessionLogDir || !fs.existsSync(this.sessionLogDir)) {
      if (state) {
        state.ensured = false
        state.bytes = null
        state.fileBytes.clear()
      } else if (this.closed) {
        this._closedSessionDirEnsured = false
        this._closedSessionDirBytes = null
      }
      if (!this.closed) this._activeLogBytes = 0
      return 0
    }
    let names
    try {
      names = fs.readdirSync(this.sessionLogDir)
    } catch {
      if (state) {
        state.bytes = 0
        state.fileBytes.clear()
      } else if (this.closed) {
        this._closedSessionDirBytes = 0
      }
      return 0
    }
    let totalBytes = 0
    const scannedFileBytes = new Map()
    for (const name of names) {
      if (!name.endsWith('.log')) continue
      const fullPath = join(this.sessionLogDir, name)
      const fullPathKey = fsKey(fullPath)
      try {
        const info = fs.statSync(fullPath)
        if (!info.isFile()) continue
        totalBytes += info.size
        scannedFileBytes.set(fullPathKey, info.size)
      } catch {
        // Ignore vanished files.
      }
    }
    if (state) {
      state.ensured = true
      state.bytes = totalBytes
      state.fileBytes = scannedFileBytes
    } else if (this.closed) {
      this._closedSessionDirEnsured = true
      this._closedSessionDirBytes = totalBytes
    }
    if (!this.closed) {
      this._activeLogBytes = this._logPathKey ? (scannedFileBytes.get(this._logPathKey) ?? 0) : 0
    }
    return totalBytes
  }

  writeLogSection(header, body) {
    if (this.closed || !this.logPath || !this.sessionLogDir || this.activeLogCapped) return
    const state = this.#bindSessionDir()
    if (!state.ensured) {
      const created = fs.mkdirSync(this.sessionLogDir, { recursive: true })
      state.ensured = true
      if (created !== undefined && state.bytes === null) {
        state.bytes = 0
        state.fileBytes.clear()
      }
    }
    if (state.bytes === null) {
      this._scanSessionDirBytes()
    }
    const safeHeader = this.redact(header)
    const safeBody = this.redact(body)
    const chunk = `## ${safeHeader}\n${safeBody}\n\n`
    const chunkBytes = Buffer.byteLength(chunk, 'utf8')
    if (this.activeLogBytes + chunkBytes > this.maxSessionLogBytes) {
      this.evictSessionLogs(chunkBytes)
      if (this.activeLogBytes + chunkBytes > this.maxSessionLogBytes) {
        const notice = `## ${safeHeader}\n[... active script log capped at ${formatByteSize(this.maxSessionLogBytes)}; additional raw entries omitted ...]\n\n`
        const noticeBytes = Buffer.byteLength(notice, 'utf8')
        if (this.activeLogBytes + noticeBytes <= this.maxSessionLogBytes) {
          this.#appendChunk(notice, state)
          this.activeLogBytes += noticeBytes
          state.bytes = (state.bytes ?? 0) + noticeBytes
          this.hasLog = true
        }
        this.activeLogCapped = true
        return
      }
    }
    this.#appendChunk(chunk, state)
    this.activeLogBytes += chunkBytes
    state.bytes = (state.bytes ?? 0) + chunkBytes
    this.hasLog = true
    if (state.bytes > this.maxSessionLogBytes) {
      this.evictSessionLogs(0)
    }
  }

  evictSessionLogs(reserveBytes = 0) {
    if (!this.sessionLogDir) return
    const state = this.#bindSessionDir()
    if (!fs.existsSync(this.sessionLogDir)) {
      if (state) {
        state.ensured = false
        state.bytes = null
        state.fileBytes.clear()
      } else if (this.closed) {
        this._closedSessionDirEnsured = false
        this._closedSessionDirBytes = null
      }
      if (!this.closed) this._activeLogBytes = 0
      return
    }
    let names
    try {
      names = fs.readdirSync(this.sessionLogDir)
    } catch {
      return
    }
    const files = []
    let totalBytes = 0
    const scannedFileBytes = new Map()
    for (const name of names) {
      if (!name.endsWith('.log')) continue
      const fullPath = join(this.sessionLogDir, name)
      const fullPathKey = fsKey(fullPath)
      try {
        const info = fs.statSync(fullPath)
        if (!info.isFile()) continue
        totalBytes += info.size
        scannedFileBytes.set(fullPathKey, info.size)
        const isSelfActive = !this.closed && fullPathKey === this._logPathKey
        const isProtectedActive = isSelfActive || Boolean(state?.activePaths.has(fullPathKey))
        if (!isProtectedActive) {
          files.push({ fullPath, fullPathKey, size: info.size, mtimeMs: info.mtimeMs })
        }
      } catch {
        // Ignore vanished files.
      }
    }
    if (state) {
      state.ensured = true
      state.fileBytes = scannedFileBytes
    }
    if (!this.closed) {
      this._activeLogBytes = this._logPathKey ? (scannedFileBytes.get(this._logPathKey) ?? 0) : 0
    }
    const targetLimit = Math.max(0, this.maxSessionLogBytes - Math.max(0, reserveBytes))
    if (totalBytes <= targetLimit) {
      if (state) state.bytes = totalBytes
      else if (this.closed) this._closedSessionDirBytes = totalBytes
      return
    }
    files.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const file of files) {
      if (totalBytes <= targetLimit) break
      try {
        fs.unlinkSync(file.fullPath)
        totalBytes -= file.size
        if (state) state.fileBytes.delete(file.fullPathKey)
      } catch {
        // Ignore deletion race.
      }
    }
    if (state) state.bytes = totalBytes
    else if (this.closed) this._closedSessionDirBytes = totalBytes
  }

  indexString(rawStr, handle) {
    const redacted = this.redact(rawStr)
    const bytes = Buffer.byteLength(redacted, 'utf8')
    if (bytes < ECHO_MIN_BYTES || bytes > MAX_OUTPUT_BYTES) return false
    const sha1 = sha1Hex(redacted)
    const key = `${bytes}:${sha1}`
    if (!this.echoIndex.has(key)) {
      this.echoIndex.set(key, { bytes, sha1, handle, budgetBytes: this.toolEchoBudget })
    }
    return true
  }

  recordNestedResult({ handle, toolName, label = '', value, readMeta } = {}) {
    const resolvedHandle = handle || `r${++this.resultSeq}`

    if (toolName === 'read') {
      const text = typeof value === 'string' ? value : ''
      const filePath = readMeta?.path || label || 'file'
      const lineCount = readMeta?.lineCount ?? (text ? text.split('\n').length : 0)
      const bytes = readMeta?.bytes ?? Buffer.byteLength(text, 'utf8')
      const heading = `${resolvedHandle} read${label ? ` ${label}` : ''} (${formatByteSize(bytes)})`
      this.writeLogSection(heading, `Read ${filePath}: ${lineCount} lines (${formatByteSize(bytes)}); file holds the bytes`)
      return { handle: resolvedHandle, indexed: 0, logPath: this.hasLog ? this.logPath : null }
    }

    const rawBody = typeof value === 'string' ? value : safeJsonEncode(value, true)
    const redactedBody = this.redact(rawBody)
    const bodyBytes = Buffer.byteLength(redactedBody, 'utf8')
    const heading = `${resolvedHandle} ${toolName}${label ? ` ${label}` : ''} (${formatByteSize(bodyBytes)})`
    this.writeLogSection(heading, redactedBody)

    const strings = []
    collectStrings(value, strings, new Set())
    let indexed = 0
    for (const candidate of strings) {
      if (this.indexString(candidate, resolvedHandle)) indexed += 1
    }
    if (value && typeof value === 'object' && 'exitCode' in value && typeof value.output === 'string') {
      if (this.indexString(formatExecuteValue(value), resolvedHandle)) indexed += 1
    }

    return { handle: resolvedHandle, indexed, logPath: this.hasLog ? this.logPath : null }
  }

  applyEchoCheckToString(str) {
    const redacted = this.redact(str)
    const bytes = Buffer.byteLength(redacted, 'utf8')
    if (bytes < ECHO_MIN_BYTES || bytes > MAX_OUTPUT_BYTES) return redacted
    const key = `${bytes}:${sha1Hex(redacted)}`
    const match = this.echoIndex.get(key)
    if (!match) return redacted
    if (bytes > match.budgetBytes) {
      const pointer = `## ${match.handle} in ${this.logPath ?? 'log'}`
      return cutHeadTailUtf8(redacted, match.budgetBytes, pointer)
    }
    this.unfilteredEchoBytes += bytes
    return redacted
  }

  applyEchoCheckDeep(value, seen = new Set()) {
    if (typeof value === 'string') return this.applyEchoCheckToString(value)
    if (!value || typeof value !== 'object') return value
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    try {
      if (Array.isArray(value)) return value.map(item => this.applyEchoCheckDeep(item, seen))
      const cloned = Object.create(null)
      for (const [key, item] of Object.entries(value)) {
        Object.defineProperty(cloned, this.redact(key), {
          value: this.applyEchoCheckDeep(item, seen),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      return cloned
    } finally {
      seen.delete(value)
    }
  }

  formatTextValue(value, render, checkEcho) {
    if (render === 'execute') {
      const target = checkEcho ? this.applyEchoCheckDeep(value) : value
      return this.redact(formatExecuteValue(target))
    }
    if (typeof value === 'string') {
      return checkEcho ? this.applyEchoCheckToString(value) : this.redact(value)
    }
    const target = checkEcho ? this.applyEchoCheckDeep(value) : value
    return this.redact(safeJsonEncode(target, false))
  }

  admitText({ value, render } = {}) {
    this.textCalls += 1
    const textOrdinal = this.textCalls
    const fullOriginal = this.formatTextValue(value, render, false)

    if (this.modelOutputCut) {
      this.writeLogSection(`text ${textOrdinal}`, fullOriginal)
      this.textAfterCap += 1
      return { delivered: false, textOrdinal, logPath: this.hasLog ? this.logPath : null }
    }

    const isStructuredObject = render !== 'execute' && value !== null && typeof value === 'object'
    const echoCheckedValue = isStructuredObject ? this.applyEchoCheckDeep(value) : null
    let rendered = isStructuredObject
      ? this.redact(safeJsonEncode(echoCheckedValue, false))
      : this.formatTextValue(value, render, true)
    let renderedBytes = Buffer.byteLength(rendered, 'utf8')
    const remaining = Math.max(0, this.sharedTextBudget - this.modelTextBytes)

    if (renderedBytes > remaining) {
      this.writeLogSection(`text ${textOrdinal}`, fullOriginal)
      this.modelOutputCut = true
      const pointer = `## text ${textOrdinal} in ${this.logPath ?? 'log'}`
      if (isStructuredObject) {
        this.compactedPointers.push(pointer)
        const target = echoCheckedValue
        if (remaining >= 128) {
          const compacted = compactStructuredValue(target, remaining)
          const compactedText = this.redact(compacted.text)
          // Keep structured output strictly valid JSON; the log pointer is reported in closingLine.
          let validJson = false
          try {
            JSON.parse(compactedText)
            validJson = Buffer.byteLength(compactedText, 'utf8') <= remaining
          } catch {
            validJson = false
          }
          if (validJson) {
            rendered = compactedText
          } else {
            const minimal = JSON.stringify({
              __compacted: true,
              __omittedBytes: renderedBytes,
            })
            rendered = Buffer.byteLength(minimal, 'utf8') <= remaining ? minimal : '{}'
          }
        } else {
          const minimal = JSON.stringify({ __compacted: true })
          rendered = Buffer.byteLength(minimal, 'utf8') <= remaining ? minimal : '{}'
        }
      } else {
        rendered = remaining > 0
          ? cutHeadTailUtf8(rendered, remaining, pointer)
          : `[... ${renderedBytes} bytes cut from the middle of ${renderedBytes} bytes; full output: ${pointer}]`
      }
      renderedBytes = Buffer.byteLength(rendered, 'utf8')
    }

    if (this.totalOutputItems >= MAX_OUTPUT_ITEMS || this.totalOutputBytes + renderedBytes > MAX_OUTPUT_BYTES) {
      this.writeLogSection(`text ${textOrdinal}`, fullOriginal)
      this.modelOutputCut = true
      this.textAfterCap += 1
      return { delivered: false, textOrdinal, reason: 'output-cap', logPath: this.hasLog ? this.logPath : null }
    }

    this.modelTextBytes += renderedBytes
    this.totalOutputItems += 1
    this.totalOutputBytes += renderedBytes
    const entry = { type: 'text', text: rendered }
    this.buffered.push(entry)
    return { delivered: true, entry }
  }

  admitImage(imageBlock) {
    if (!imageBlock || typeof imageBlock !== 'object' || !(imageBlock.source || imageBlock.attachment)) {
      return { delivered: false, reason: 'invalid-image' }
    }
    const estimatedBytes = typeof imageBlock.source?.data === 'string'
      ? Buffer.byteLength(imageBlock.source.data, 'utf8')
      : 1024 // A stored image is only a reference here.
    if (this.totalOutputItems >= MAX_OUTPUT_ITEMS || this.totalOutputBytes + estimatedBytes > MAX_OUTPUT_BYTES) {
      return { delivered: false, reason: 'output-cap' }
    }
    const entry = {
      type: 'image',
      block: { type: 'image', ...(imageBlock.attachment ? { attachment: imageBlock.attachment } : { source: imageBlock.source }) },
    }
    if (this.storeImage !== undefined) this.#storeInTurn(entry)
    this.totalOutputItems += 1
    this.totalOutputBytes += estimatedBytes
    this.buffered.push(entry)
    return { delivered: true, entry }
  }

  admitNotify(message) {
    const text = this.redact(typeof message === 'string' ? message : safeJsonEncode(message, false))
    const bytes = Buffer.byteLength(text, 'utf8')
    if (this.totalOutputItems >= MAX_OUTPUT_ITEMS || this.totalOutputBytes + bytes > MAX_OUTPUT_BYTES) {
      return { delivered: false, reason: 'output-cap' }
    }
    const entry = { type: 'notify', text }
    this.totalOutputItems += 1
    this.totalOutputBytes += bytes
    this.buffered.push(entry)
    return { delivered: true, entry }
  }

  recordStoreWarning(warningText) {
    const clean = this.redact(String(warningText ?? '').replace(/\s+/g, ' ').trim())
    if (!clean) return
    this.storeWarnings.push(clean.length > 240 ? `${clean.slice(0, 239)}…` : clean)
  }

  recordStoreUnsaved(reason) {
    this.storeUnsaved = this.redact(String(reason).replace(/\s+/g, ' ').trim()).slice(0, 240)
  }

  recordOverflowError(errorText) {
    const redacted = this.redact(String(errorText ?? ''))
    if (Buffer.byteLength(redacted, 'utf8') <= this.toolEchoBudget) return redacted
    this.writeLogSection('error', redacted)
    return cutHeadTailUtf8(redacted, this.toolEchoBudget, `## error in ${this.logPath ?? 'log'}`)
  }

  /** Calls the script did not await and that failed once it had returned. */
  recordLateErrors(text) {
    this.lateErrors = this.recordOverflowError(text)
  }

  // Timers end with the script: one left over by Promise.race() must not hold up its result.
  recordDroppedTimers(count) {
    this.droppedTimers = count
  }

  formatClosingLine({
    status = 'completed',
    elapsedMs = 0,
    dispatchedCalls = 0,
    settledCalls = 0,
    lastSettled = null,
    inFlightCalls = 0,
  } = {}) {
    const seconds = `${(Math.max(0, elapsedMs) / 1000).toFixed(1)} s`
    const logPart = this.hasLog && this.logPath ? `log: ${this.logPath}` : 'no log'

    if (status === 'completed') {
      const parts = [
        'Script completed',
        seconds,
        `${dispatchedCalls} ${dispatchedCalls === 1 ? 'call' : 'calls'}`,
      ]
      if (this.unfilteredEchoBytes > 0) {
        parts.push(`${(this.unfilteredEchoBytes / 1024).toFixed(1)} KiB passed through unfiltered`)
      }
      if (this.compactedPointers.length > 0) {
        parts.push(`structured output compacted (${this.compactedPointers.join(', ')})`)
      }
      if (inFlightCalls > 0) {
        parts.push(`${inFlightCalls} unfinished ${inFlightCalls === 1 ? 'call' : 'calls'} cancelled`)
      }
      if (this.droppedTimers > 0) {
        parts.push(`${this.droppedTimers} pending ${this.droppedTimers === 1 ? 'timer' : 'timers'} cancelled`)
      }
      if (this.lateErrors) parts.push(`failed after the script returned: ${this.lateErrors}`)
      if (this.storeWarnings.length > 0) {
        parts.push(`store commit failed (rolled back): ${this.storeWarnings.join('; ')}`)
      }
      if (this.storeUnsaved) parts.push(`stored values are not on the disk and are lost when DS Bot restarts: ${this.storeUnsaved}`)
      if (this.textAfterCap > 0) {
        parts.push(`${this.textAfterCap} text() after budget in log`)
      }
      parts.push(logPart)
      return closingLineOf(parts)
    }

    const heading = status === 'cancelled' ? 'Script cancelled' : 'Script failed'
    const parts = [heading, seconds]
    if (lastSettled) {
      const detail = lastSettled.label ? `${lastSettled.toolName} ${lastSettled.label}` : lastSettled.toolName
      parts.push(`after call ${lastSettled.ordinal} (${detail})`)
    } else if (dispatchedCalls > 0) {
      parts.push(`${settledCalls}/${dispatchedCalls} calls`)
    } else {
      parts.push('0 calls')
    }
    if (inFlightCalls > 0) {
      parts.push(`${inFlightCalls} ${inFlightCalls === 1 ? 'call' : 'calls'} in flight`)
    }
    parts.push(logPart)
    return closingLineOf(parts)
  }

  formatProgressLine({
    elapsedMs = 0,
    dispatchedCalls = 0,
    settledCalls = 0,
    inFlightCalls = 0,
    toolCallId = '',
  } = {}) {
    const seconds = `${(Math.max(0, elapsedMs) / 1000).toFixed(1)} s`
    const parts = [
      toolCallId ? `Script running (${toolCallId})` : 'Script running',
      seconds,
      `${settledCalls}/${dispatchedCalls} calls`,
    ]
    if (inFlightCalls > 0) parts.push(`${inFlightCalls} in flight`)
    if (this.hasLog && this.logPath) parts.push(`log: ${this.logPath}`)
    return `[${parts.join(' · ')}]`
  }

  // One image after the other: a script can show many, and each is in memory while it is stored or
  // checked. One that is stored already is checked once, however often the script shows it.
  #storeInTurn(entry) {
    entry.saving = true
    this.imageQueue = this.imageQueue.then(async () => {
      if (this.imageSignal?.aborted) return
      const id = entry.block.attachment?.attachmentId
      const block = this.storedImages.get(id) ?? await this.storeImage(entry.block)
      if (id !== undefined) this.storedImages.set(id, block)
      entry.block = block
      entry.saving = false
    })
  }

  // Waits for the images. Once `signal` is aborted, those that are still in the queue are left.
  async imagesStored(signal) {
    this.imageSignal = signal
    await this.imageQueue
  }

  // While the script runs, an image that is still being stored waits for the next time, and what
  // came after it as well, so that the order stays.
  drainBufferedBlocks({ running = false } = {}) {
    const open = running ? this.buffered.findIndex(item => item.saving) : -1
    const items = open < 0 ? this.buffered : this.buffered.slice(0, open)
    this.buffered = open < 0 ? [] : this.buffered.slice(open)
    const blocks = []
    let pendingText = []

    const flushText = () => {
      if (pendingText.length === 0) return
      blocks.push({ type: 'text', text: pendingText.join('\n') })
      pendingText = []
    }

    for (const item of items) {
      if (item.type === 'image') {
        flushText()
        blocks.push(item.saving ? { type: 'text', text: '[Image not shown: the script ended before it was saved]' } : item.block)
      } else {
        pendingText.push(item.text)
      }
    }
    flushText()
    return blocks
  }

  // Deliberate I/O contract: inline-only runs (`hasLog === false`) skip scanning an
  // untracked session directory on `close()` so empty/small scripts incur zero disk I/O
  // (any legacy oversized logs left by a prior crash are evicted on the next log write).
  // When closing, remove this ledger's path from `state.activePaths` FIRST so its now-closed
  // log becomes immediately evictable when over cap while any remaining open sibling ledger's
  // active log stays protected.
  close() {
    if (this.closed) return
    this.closed = true
    this.echoIndex.clear()
    const state = this._dirState
      ?? (this._sessionDirKey ? (sessionDirStates.get(this._sessionDirKey) ?? null) : null)
    try {
      this.#releaseActivePath(this._dirState)
      const sharedBytes = state?.bytes ?? null
      if (this.hasLog || (sharedBytes !== null && sharedBytes > this.maxSessionLogBytes)) {
        this.evictSessionLogs(0)
      }
    } finally {
      this.#unbindSessionDir()
    }
  }
}
