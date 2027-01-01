// Host backup scheduler: anchored wall-clock intervals, retry backoff, active-writer deferral,
// maxBackups retention pruning, secrets.json credential storage, and channel RPC routes.
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { replaceFile, writeFileFlushed } from './files.js'
import { expandHome, within } from './folders.js'
import { BACKUP_ARCHIVE_PREFIX, createBackupArchive, restoreBackupArchive } from './backup.js'
import { BACKUP_SECRET_NAMES, buildBackupTarget, normalizeS3Prefix, pruneRetention } from './backup-targets.js'
import { exportConversation } from './chat-export.js'

export const BACKUP_CONFIG_FILE = 'backup-config.json'
export const MAX_RESTORE_ARCHIVE_BASE64_BYTES = 25 * 1024 * 1024
const MAX_RESTORE_ARCHIVE_BASE64_CHARS = Math.ceil(MAX_RESTORE_ARCHIVE_BASE64_BYTES / 3) * 4
const MAX_HISTORY_ITEMS = 25
const DEFAULT_RETRY_DELAYS_MS = Object.freeze([60_000, 300_000, 900_000])
const DEFAULT_DEFER_DELAY_MS = 30_000
export const MIN_SCHEDULE_INTERVAL_MS = 60_000
const MAX_TIMER_MS = 2_147_483_647 // 32-bit signed int cap for setTimeout

export const SCHEDULE_INTERVALS = Object.freeze({
  '12h': 12 * 60 * 60 * 1000,
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
})

export function defaultBackupConfig(home) {
  return {
    version: 1,
    target: 'local',
    local: {
      dir: home ? join(home, 'backups') : '',
    },
    webdav: {
      url: '',
      username: '',
    },
    s3: {
      endpoint: '',
      bucket: '',
      region: 'us-east-1',
      prefix: 'ds-bot/',
    },
    includeSessions: true,
    includeSecrets: false,
    schedule: {
      enabled: false,
      interval: 'daily', // 'daily' | '12h' | 'weekly'
      anchorHour: 2,
      anchorMinute: 0,
      anchorDayOfWeek: 0, // Sunday
      retention: 10, // 0 = keep all
    },
    lastBackup: null,
    history: [],
  }
}

/**
 * Compute milliseconds until the next anchored wall-clock run for `schedule`.
 * Supports `'daily'` (at anchorHour:anchorMinute), `'12h'` (aligned to anchorHour and anchorHour+12),
 * `'weekly'` (anchorDayOfWeek at anchorHour:anchorMinute), or explicit `intervalMs` for testing.
 */
export function nextAnchoredDelayMs(schedule, nowMs = Date.now()) {
  if (Number.isFinite(schedule?.intervalMs) && schedule.intervalMs > 0) {
    return Math.max(MIN_SCHEDULE_INTERVAL_MS, Math.trunc(schedule.intervalMs))
  }
  const interval = schedule?.interval ?? 'daily'
  const hour = Number.isInteger(schedule?.anchorHour) ? Math.min(23, Math.max(0, schedule.anchorHour)) : 2
  const minute = Number.isInteger(schedule?.anchorMinute) ? Math.min(59, Math.max(0, schedule.anchorMinute)) : 0
  const now = new Date(nowMs)

  if (interval === '12h') {
    const candidates = [hour, (hour + 12) % 24]
    let best = Infinity
    for (const h of candidates) {
      const target = new Date(nowMs)
      target.setHours(h, minute, 0, 0)
      if (target.getTime() <= nowMs) target.setDate(target.getDate() + 1)
      best = Math.min(best, target.getTime() - nowMs)
    }
    return Math.max(1000, best)
  }

  if (interval === 'weekly') {
    const dayOfWeek = Number.isInteger(schedule?.anchorDayOfWeek)
      ? Math.min(6, Math.max(0, schedule.anchorDayOfWeek))
      : 0
    const target = new Date(nowMs)
    target.setHours(hour, minute, 0, 0)
    let diffDays = (dayOfWeek - now.getDay() + 7) % 7
    if (diffDays === 0 && target.getTime() <= nowMs) diffDays = 7
    target.setDate(target.getDate() + diffDays)
    return Math.max(1000, target.getTime() - nowMs)
  }

  // Default: daily at anchorHour:anchorMinute local wall clock.
  const target = new Date(nowMs)
  target.setHours(hour, minute, 0, 0)
  if (target.getTime() <= nowMs) target.setDate(target.getDate() + 1)
  return Math.max(1000, target.getTime() - nowMs)
}

export function normalizeConfig(raw, home) {
  const base = defaultBackupConfig(home)
  if (!raw || typeof raw !== 'object') return base
  const target = ['local', 'webdav', 's3'].includes(raw.target) ? raw.target : base.target
  const interval = ['daily', '12h', 'weekly'].includes(raw.schedule?.interval)
    ? raw.schedule.interval
    : base.schedule.interval
  const retentionRaw = Number(raw.schedule?.retention)
  const retention = Number.isInteger(retentionRaw) && retentionRaw >= 0 && retentionRaw <= 365
    ? retentionRaw
    : base.schedule.retention

  return {
    version: 1,
    target,
    local: {
      dir: typeof raw.local?.dir === 'string' && raw.local.dir.trim() !== '' ? raw.local.dir.trim() : base.local.dir,
    },
    webdav: {
      url: typeof raw.webdav?.url === 'string' ? raw.webdav.url.trim() : '',
      username: typeof raw.webdav?.username === 'string' ? raw.webdav.username.trim() : '',
    },
    s3: {
      endpoint: typeof raw.s3?.endpoint === 'string' ? raw.s3.endpoint.trim() : '',
      bucket: typeof raw.s3?.bucket === 'string' ? raw.s3.bucket.trim() : '',
      region: typeof raw.s3?.region === 'string' && raw.s3.region.trim() !== '' ? raw.s3.region.trim() : 'us-east-1',
      prefix: typeof raw.s3?.prefix === 'string' ? raw.s3.prefix.trim() : 'ds-bot/',
    },
    includeSessions: raw.includeSessions !== false,
    includeSecrets: raw.includeSecrets === true,
    schedule: {
      enabled: raw.schedule?.enabled === true,
      interval,
      anchorHour: Number.isInteger(raw.schedule?.anchorHour) ? Math.min(23, Math.max(0, raw.schedule.anchorHour)) : base.schedule.anchorHour,
      anchorMinute: Number.isInteger(raw.schedule?.anchorMinute) ? Math.min(59, Math.max(0, raw.schedule.anchorMinute)) : base.schedule.anchorMinute,
      anchorDayOfWeek: Number.isInteger(raw.schedule?.anchorDayOfWeek) ? Math.min(6, Math.max(0, raw.schedule.anchorDayOfWeek)) : base.schedule.anchorDayOfWeek,
      retention,
      ...(Number.isFinite(raw.schedule?.intervalMs) && raw.schedule.intervalMs > 0
        ? { intervalMs: Math.max(MIN_SCHEDULE_INTERVAL_MS, Math.trunc(raw.schedule.intervalMs)) }
        : {}),
    },
    lastBackup: raw.lastBackup && typeof raw.lastBackup === 'object' ? raw.lastBackup : null,
    history: Array.isArray(raw.history) ? raw.history.slice(0, MAX_HISTORY_ITEMS) : [],
  }
}

/**
 * Create a standalone or host-bound BackupScheduler instance.
 * Exported directly so unit tests can exercise anchored timers, retry backoff,
 * active-writer deferral, and retention pruning deterministically.
 */
export function createBackupScheduler({
  home,
  dshHome = dirname(home),
  readSecrets = () => ({}),
  writeSecret = async () => {},
  deleteSecret = async () => {},
  isSecretsLocked = () => false,
  readDecryptedSecrets = null,
  encryptVaultSecrets = null,
  isReadOnly = () => false,
  assertWriteLease = null,
  ownLockToken = () => null,
  teamWorkspace = null,
  ensureWorkspace = null,
  reloadHost = null,
  withSecretsLock = null,
  withStateLock = null,
  liveHost = false,
  fetchImpl = fetch,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  deferDelayMs = DEFAULT_DEFER_DELAY_MS,
  nowFn = () => Date.now(),
  warn = () => {},
} = {}) {
  const configPath = join(home, BACKUP_CONFIG_FILE)
  let config = loadConfigSync()
  let timer = null
  let running = null
  let activeBackupCount = 0
  let restoringCount = 0
  let opQueue = Promise.resolve()
  let pendingScheduledReschedule = false
  let consecutiveFailures = 0
  let deferredCount = 0
  let nextRunAt = null
  let pendingTimerKind = null // 'anchor' | 'retry' | 'defer'
  let pendingRetryDelayMs = null
  let pendingRetryKind = null
  let disposed = false
  let persistQueue = Promise.resolve()

  async function realBeyond(targetPath) {
    const resolved = resolve(targetPath)
    const rest = []
    for (let at = resolved; ; at = dirname(at)) {
      try {
        const found = await realpath(at)
        return rest.length > 0 ? join(found, ...rest) : found
      } catch {
        const parent = dirname(at)
        if (parent === at) return resolved
        rest.unshift(basename(at))
      }
    }
  }

  function foldForPlatform(p) {
    return process.platform === 'linux' ? p : p.toLowerCase()
  }

  function mergeConfigPatch(baseConfig, patch = {}) {
    if (!patch || typeof patch !== 'object') return baseConfig
    return {
      ...baseConfig,
      ...(patch.target !== undefined ? { target: patch.target } : {}),
      local: { ...baseConfig.local, ...(patch.local && typeof patch.local === 'object' ? patch.local : {}) },
      webdav: { ...baseConfig.webdav, ...(patch.webdav && typeof patch.webdav === 'object' ? patch.webdav : {}) },
      s3: { ...baseConfig.s3, ...(patch.s3 && typeof patch.s3 === 'object' ? patch.s3 : {}) },
      ...(patch.includeSessions !== undefined ? { includeSessions: patch.includeSessions === true } : {}),
      ...(patch.includeSecrets !== undefined ? { includeSecrets: patch.includeSecrets === true } : {}),
      schedule: { ...baseConfig.schedule, ...(patch.schedule && typeof patch.schedule === 'object' ? patch.schedule : {}) },
    }
  }

  function validateCredentialValue(value, label) {
    if (typeof value !== 'string' || value.length === 0) return
    if (value.includes('\0')) {
      throw new Error(`${label} cannot contain null bytes`)
    }
    if (value.length > 16384) {
      throw new Error(`${label} exceeds maximum length`)
    }
  }

  function loadConfigSync() {
    if (!existsSync(configPath)) return defaultBackupConfig(home)
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
      return normalizeConfig(parsed, home)
    } catch {
      return defaultBackupConfig(home)
    }
  }

  function assertConfigWriteLease() {
    if (isReadOnly()) {
      throw Object.assign(new Error('Cannot write backup-config.json in read-only mode'), { code: 'bot/read-only' })
    }
    assertWriteLease?.('backup-config')
  }

  function persistConfig(snapshot = config) {
    const run = persistQueue.catch(() => {}).then(async () => {
      assertConfigWriteLease()
      await mkdir(home, { recursive: true })
      // Never write remote passwords or S3 keys into backup-config.json.
      const safe = normalizeConfig(snapshot, home)
      const temp = `${configPath}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFileFlushed(temp, `${JSON.stringify(safe, null, 2)}\n`, 'utf8')
        await replaceFile(temp, configPath, assertConfigWriteLease)
      } catch (err) {
        await rm(temp, { force: true }).catch(() => {})
        throw err
      }
    })
    persistQueue = run.catch(() => {})
    return run
  }

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    nextRunAt = null
    pendingTimerKind = null
  }

  function scheduleTimer(delayMs, kind = 'anchor') {
    if (disposed || config.schedule.enabled !== true) {
      clearTimer()
      return
    }
    if (restoringCount > 0) {
      if (kind === 'retry' || kind === 'defer') {
        pendingRetryDelayMs = Math.min(MAX_TIMER_MS, Math.max(1, Math.trunc(delayMs)))
        pendingRetryKind = kind
      }
      clearTimer()
      return
    }
    clearTimer()
    const clamped = Math.min(MAX_TIMER_MS, Math.max(1, Math.trunc(delayMs)))
    nextRunAt = nowFn() + clamped
    pendingTimerKind = kind
    timer = setTimeout(() => {
      timer = null
      pendingTimerKind = null
      if (disposed) return
      void runBackup({ trigger: 'scheduled' }).catch(error => warn('ds-bot: scheduled backup failed: %s', error))
    }, clamped)
    // Keep scheduler timer unref'd when idle so it never blocks process shutdown.
    timer.unref?.()
  }

  function reconcileSchedule() {
    if (disposed || restoringCount > 0 || config.schedule.enabled !== true) {
      clearTimer()
      return
    }
    const delay = nextAnchoredDelayMs(config.schedule, nowFn())
    scheduleTimer(delay, 'anchor')
  }

  function resolvedSecrets() {
    const raw = readSecrets() || {}
    return {
      webdavPassword: typeof raw.webdavPassword === 'string' ? raw.webdavPassword : '',
      s3AccessKey: typeof raw.s3AccessKey === 'string' ? raw.s3AccessKey : '',
      s3SecretKey: typeof raw.s3SecretKey === 'string' ? raw.s3SecretKey : '',
    }
  }

  let saveQueue = Promise.resolve()

  function assertNotDisposed() {
    if (disposed) {
      throw Object.assign(new Error('Backup scheduler has been disposed'), { code: 'bot/disposed' })
    }
  }

  async function saveConfig(patch = {}) {
    assertNotDisposed()
    const run = saveQueue.catch(() => {}).then(() => {
      assertNotDisposed()
      return saveConfigUnlocked(patch)
    })
    saveQueue = run.catch(() => {})
    return run
  }

  async function saveConfigUnlocked(patch = {}) {
    if (isReadOnly()) {
      throw Object.assign(new Error('Cannot change backup settings in read-only mode'), { code: 'bot/read-only' })
    }
    assertWriteLease?.('backup-config')
    if (typeof patch.webdav?.url === 'string' && patch.webdav.url.trim() !== '') {
      let parsed
      try {
        parsed = new URL(patch.webdav.url.trim())
      } catch {
        throw new Error('Invalid WebDAV server URL')
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('WebDAV server URL must use http:// or https://')
      }
      if (parsed.username || parsed.password) {
        throw new Error('WebDAV server URL must not contain embedded credentials; store them in Secrets instead')
      }
    }
    if (typeof patch.s3?.endpoint === 'string' && patch.s3.endpoint.trim() !== '') {
      let parsed
      try {
        parsed = new URL(patch.s3.endpoint.trim())
      } catch {
        throw new Error('Invalid S3 endpoint URL')
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('S3 endpoint URL must use http:// or https://')
      }
      if (parsed.username || parsed.password) {
        throw new Error('S3 endpoint URL must not contain embedded credentials; store them in Secrets instead')
      }
    }
    if (patch.s3?.prefix !== undefined) {
      normalizeS3Prefix(patch.s3.prefix)
    }
    if (typeof patch.webdavPassword === 'string') validateCredentialValue(patch.webdavPassword, 'WebDAV backup password')
    if (typeof patch.s3AccessKey === 'string') validateCredentialValue(patch.s3AccessKey, 'S3 backup access key ID')
    if (typeof patch.s3SecretKey === 'string') validateCredentialValue(patch.s3SecretKey, 'S3 backup secret access key')

    const prevSecrets = resolvedSecrets()
    const secretsLocked = isSecretsLocked() === true
    const nextConfig = normalizeConfig(mergeConfigPatch(config, patch), home)
    const webdavOriginChanged = urlOriginOrEmpty(nextConfig.webdav.url) !== urlOriginOrEmpty(config.webdav.url)
    const s3OriginChanged = urlOriginOrEmpty(nextConfig.s3.endpoint) !== urlOriginOrEmpty(config.s3.endpoint)
    const hasNewWebdavPassword = typeof patch.webdavPassword === 'string' && patch.webdavPassword !== ''
    const hasNewS3AccessKey = typeof patch.s3AccessKey === 'string' && patch.s3AccessKey !== ''
    const hasNewS3SecretKey = typeof patch.s3SecretKey === 'string' && patch.s3SecretKey !== ''
    // While the secrets vault is locked, saved credentials for the previous origin
    // cannot be inspected or cleared, so fail closed on origin changes rather than
    // persisting a new origin that would inherit old credentials upon unlock.
    if (secretsLocked && webdavOriginChanged && !hasNewWebdavPassword) {
      throw Object.assign(
        new Error('Cannot change WebDAV server origin while the secrets vault is locked. Unlock Secrets first so saved credentials for the previous origin can be cleared.'),
        { code: 'bot/secrets-locked' },
      )
    }
    if (secretsLocked && s3OriginChanged && !(hasNewS3AccessKey && hasNewS3SecretKey)) {
      throw Object.assign(
        new Error('Cannot change S3 endpoint origin while the secrets vault is locked. Unlock Secrets first so saved credentials for the previous origin can be cleared.'),
        { code: 'bot/secrets-locked' },
      )
    }
    const effectivePatchVal = (val, originChanged, hasPrev) => (
      typeof val === 'string' && val !== ''
        ? val
        : (originChanged && hasPrev ? null : val)
    )
    const secretOps = [
      {
        key: 'webdavPassword',
        name: BACKUP_SECRET_NAMES.webdavPassword,
        purpose: 'WebDAV backup password',
        patchVal: effectivePatchVal(patch.webdavPassword, webdavOriginChanged, Boolean(prevSecrets.webdavPassword)),
      },
      {
        key: 's3AccessKey',
        name: BACKUP_SECRET_NAMES.s3AccessKey,
        purpose: 'S3 backup access key ID',
        patchVal: effectivePatchVal(patch.s3AccessKey, s3OriginChanged, Boolean(prevSecrets.s3AccessKey)),
      },
      {
        key: 's3SecretKey',
        name: BACKUP_SECRET_NAMES.s3SecretKey,
        purpose: 'S3 backup secret access key',
        patchVal: effectivePatchVal(patch.s3SecretKey, s3OriginChanged, Boolean(prevSecrets.s3SecretKey)),
      },
    ]
    const mutatedSecrets = []

    try {
      // Store remote credentials in secrets.json, never in backup-config.json.
      // Record each pending mutation before the async call so a partial failure
      // (e.g. secrets.json updated before rt.save() fails) is still rolled back.
      for (const op of secretOps) {
        if (typeof op.patchVal === 'string' && op.patchVal !== '') {
          mutatedSecrets.push(op)
          await writeSecret(op.name, op.patchVal, op.purpose)
        } else if (op.patchVal === null) {
          mutatedSecrets.push(op)
          await deleteSecret(op.name)
        }
      }
      assertConfigWriteLease()
      await persistConfig(nextConfig)
    } catch (err) {
      for (let i = mutatedSecrets.length - 1; i >= 0; i -= 1) {
        const op = mutatedSecrets[i]
        const prevVal = prevSecrets[op.key]
        try {
          if (prevVal) {
            await writeSecret(op.name, prevVal, op.purpose)
          } else {
            await deleteSecret(op.name)
          }
        } catch { /* best-effort credential rollback */ }
      }
      throw err
    }

    config = nextConfig
    consecutiveFailures = 0
    reconcileSchedule()
    return status()
  }

  function urlOriginOrEmpty(raw) {
    if (typeof raw !== 'string' || raw.trim() === '') return ''
    try {
      return new URL(raw.trim()).origin
    } catch {
      return ''
    }
  }

  async function testConnection(overridePatch = null) {
    const effective = overridePatch ? normalizeConfig(mergeConfigPatch(config, overridePatch), home) : config
    const secrets = resolvedSecrets()
    if (overridePatch) {
      if (urlOriginOrEmpty(effective.webdav.url) !== urlOriginOrEmpty(config.webdav.url)) {
        secrets.webdavPassword = ''
      }
      if (urlOriginOrEmpty(effective.s3.endpoint) !== urlOriginOrEmpty(config.s3.endpoint)) {
        secrets.s3AccessKey = ''
        secrets.s3SecretKey = ''
      }
    }
    if (typeof overridePatch?.webdavPassword === 'string' && overridePatch.webdavPassword !== '') {
      validateCredentialValue(overridePatch.webdavPassword, 'WebDAV backup password')
      secrets.webdavPassword = overridePatch.webdavPassword
    }
    if (typeof overridePatch?.s3AccessKey === 'string' && overridePatch.s3AccessKey !== '') {
      validateCredentialValue(overridePatch.s3AccessKey, 'S3 backup access key ID')
      secrets.s3AccessKey = overridePatch.s3AccessKey
    }
    if (typeof overridePatch?.s3SecretKey === 'string' && overridePatch.s3SecretKey !== '') {
      validateCredentialValue(overridePatch.s3SecretKey, 'S3 backup secret access key')
      secrets.s3SecretKey = overridePatch.s3SecretKey
    }
    const target = buildBackupTarget(effective, secrets, { fetchImpl })
    return await target.test()
  }

  async function runBackup({ trigger = 'manual', passphrase = '', overrideTarget = null } = {}) {
    const normalizedTrigger = trigger === 'scheduled' ? 'scheduled' : 'manual'
    const normalizedPassphrase = typeof passphrase === 'string' ? passphrase : ''
    const normalizedOverrideTarget = typeof overrideTarget === 'string' && overrideTarget !== '' ? overrideTarget : null
    if (disposed) {
      if (normalizedTrigger === 'scheduled') {
        return { ok: false, cancelled: true, reason: 'disposed' }
      }
      assertNotDisposed()
    }
    if (running !== null) {
      if (normalizedTrigger === 'scheduled' && running.trigger === 'scheduled') {
        pendingScheduledReschedule = true
        return running.promise
      }
      if (
        running.trigger === normalizedTrigger
        && running.passphrase === normalizedPassphrase
        && running.overrideTarget === normalizedOverrideTarget
      ) {
        return running.promise
      }
    }
    activeBackupCount += 1
    let jobEntry = null
    const job = opQueue.catch(() => {}).then(async () => {
      if (disposed) {
        if (normalizedTrigger === 'scheduled') {
          return { ok: false, cancelled: true, reason: 'disposed' }
        }
        assertNotDisposed()
      }
      const effectiveConfig = normalizedOverrideTarget
        ? normalizeConfig({ ...config, target: normalizedOverrideTarget }, home)
        : config
      const effectiveSecrets = resolvedSecrets()
      const nowDate = new Date(nowFn())

      let includeSecretsEffective = false
      let secretsWarning = ''
      if (effectiveConfig.includeSecrets) {
        if (normalizedPassphrase.trim() !== '') {
          includeSecretsEffective = true
        } else if (normalizedTrigger === 'manual') {
          throw new Error('Archive passphrase is required when "Include encrypted secrets" is enabled.')
        } else {
          secretsWarning = 'Scheduled backup skipped secrets.json because no archive passphrase is stored for unattended runs.'
          warn('ds-bot: %s', secretsWarning)
        }
      }

      const archive = await createBackupArchive({
        home,
        dshHome,
        includeSessions: effectiveConfig.includeSessions,
        includeSecrets: includeSecretsEffective,
        passphrase: normalizedPassphrase,
        readDecryptedSecrets,
        ownLockToken: ownLockToken(),
        readOnly: isReadOnly(),
        keepTempFile: true,
        now: nowDate,
      })

      if (archive.deferred) {
        deferredCount += 1
        if (normalizedTrigger === 'scheduled' && config.schedule.enabled) {
          scheduleTimer(deferDelayMs, 'defer')
        }
        return {
          ok: false,
          deferred: true,
          reason: archive.reason,
          detail: archive.detail,
        }
      }

      let target
      let uploaded = { location: '' }
      let pruned = []
      let pruneWarning = ''
      let unverifiedWarning = ''
      try {
        if (disposed) {
          if (normalizedTrigger === 'scheduled') {
            return { ok: false, cancelled: true, reason: 'disposed' }
          }
          assertNotDisposed()
        }
        if (archive.verified === true) {
          target = buildBackupTarget(effectiveConfig, effectiveSecrets, { fetchImpl })
          uploaded = typeof target.uploadFile === 'function' && archive.archivePath
            ? await target.uploadFile(archive.filename, archive.archivePath)
            : await target.upload(archive.filename, archive.buffer ?? await readFile(archive.archivePath))
        } else {
          unverifiedWarning = 'Unverified backup archive was not uploaded and existing backups were preserved.'
          warn('ds-bot: %s', unverifiedWarning)
        }
      } finally {
        if (archive.tempDir) {
          await rm(archive.tempDir, { recursive: true, force: true }).catch(() => {})
        } else if (archive.archivePath) {
          await rm(archive.archivePath, { force: true }).catch(() => {})
        }
      }

      if (archive.verified === true && target) {
        try {
          pruned = await pruneRetention({
            list: () => target.list(),
            remove: name => target.remove(name),
            maxBackups: effectiveConfig.schedule.retention,
          })
        } catch (pruneError) {
          pruneWarning = `Retention pruning failed after backup upload: ${pruneError?.message ?? String(pruneError)}`
          warn('ds-bot: %s', pruneWarning)
        }
      }

      const archiveWarnings = Array.isArray(archive.warnings) ? archive.warnings : []
      const combinedWarning = [secretsWarning, ...archiveWarnings, unverifiedWarning, pruneWarning].filter(Boolean).join(' ')
      const entry = {
        filename: archive.filename,
        target: effectiveConfig.target,
        createdAt: archive.manifest.createdAt,
        sizeBytes: archive.sizeBytes,
        verified: archive.verified,
        botCount: archive.manifest.botCount,
        roomCount: archive.manifest.roomCount,
        includesSessions: archive.manifest.includesSessions,
        includesSecrets: archive.manifest.includesSecrets,
        ...(combinedWarning ? { warning: combinedWarning } : {}),
        location: uploaded.location,
        trigger: normalizedTrigger,
      }

      consecutiveFailures = 0
      const recordRun = saveQueue.catch(() => {}).then(async () => {
        if (disposed) return
        const nextHistory = archive.verified === true
          ? [entry, ...config.history.filter(item => item.filename !== entry.filename)].slice(0, MAX_HISTORY_ITEMS)
          : config.history
        const nextConfig = normalizeConfig({
          ...config,
          lastBackup: { ...entry, status: archive.verified ? 'verified' : 'unverified' },
          history: nextHistory,
        }, home)
        if (!isReadOnly()) {
          try {
            assertConfigWriteLease()
            await persistConfig(nextConfig)
            config = nextConfig
          } catch (error) {
            warn('ds-bot: could not save backup history: %s', error)
          }
        }
      })
      saveQueue = recordRun.catch(() => {})
      await recordRun
      if (normalizedTrigger === 'scheduled' || pendingTimerKind === 'retry' || pendingTimerKind === 'defer' || pendingRetryKind !== null) {
        pendingRetryDelayMs = null
        pendingRetryKind = null
        if (config.schedule.enabled) {
          reconcileSchedule()
        } else {
          clearTimer()
        }
      }

      return {
        ok: archive.verified === true,
        deferred: false,
        entry,
        ...(combinedWarning ? { warning: combinedWarning } : {}),
        pruned,
      }
    }).catch((error) => {
      if (normalizedTrigger === 'scheduled') {
        consecutiveFailures += 1
        if (config.schedule.enabled) {
          const retryIdx = Math.min(consecutiveFailures - 1, retryDelaysMs.length - 1)
          const backoff = retryDelaysMs[retryIdx]
          if (consecutiveFailures <= retryDelaysMs.length && Number.isFinite(backoff)) {
            scheduleTimer(backoff, 'retry')
          } else {
            reconcileSchedule()
          }
        }
      }
      throw error
    }).finally(() => {
      activeBackupCount = Math.max(0, activeBackupCount - 1)
      if (running === jobEntry) running = null
      if (pendingScheduledReschedule && activeBackupCount === 0) {
        pendingScheduledReschedule = false
        if (!disposed && restoringCount === 0 && config.schedule.enabled && timer === null) {
          reconcileSchedule()
        }
      }
    })

    jobEntry = {
      promise: job,
      trigger: normalizedTrigger,
      passphrase: normalizedPassphrase,
      overrideTarget: normalizedOverrideTarget,
    }
    opQueue = job.catch(() => {})
    running = jobEntry
    return job
  }

  function assertCanRestore() {
    if (disposed) {
      throw Object.assign(new Error('Backup scheduler has been disposed'), { code: 'bot/disposed' })
    }
    if (isReadOnly()) {
      throw Object.assign(new Error('Cannot restore a backup in read-only mode'), { code: 'bot/read-only' })
    }
    assertWriteLease?.('backup-restore')
  }

  async function restore(opts = {}) {
    assertNotDisposed()
    if (restoringCount === 0 && timer !== null && (pendingTimerKind === 'retry' || pendingTimerKind === 'defer') && nextRunAt !== null) {
      pendingRetryDelayMs = Math.max(1, nextRunAt - nowFn())
      pendingRetryKind = pendingTimerKind
    }
    restoringCount += 1
    clearTimer()
    let succeeded = false
    const run = opQueue.catch(() => {}).then(async () => {
      assertNotDisposed()
      const res = await restoreUnlocked(opts)
      succeeded = true
      return res
    })
    opQueue = run.catch(() => {})
    try {
      return await run
    } finally {
      restoringCount -= 1
      if (restoringCount === 0 && !disposed) {
        if (!succeeded && pendingRetryDelayMs !== null && config.schedule.enabled) {
          const delay = pendingRetryDelayMs
          const kind = pendingRetryKind || 'retry'
          pendingRetryDelayMs = null
          pendingRetryKind = null
          scheduleTimer(delay, kind)
        } else {
          pendingRetryDelayMs = null
          pendingRetryKind = null
          reconcileSchedule()
        }
      }
    }
  }

  async function restoreUnlocked({
    archiveBase64 = '',
    archivePath = '',
    filename = '',
    target: targetOverride = null,
    mode = 'merge',
    passphrase = '',
  } = {}) {
    assertCanRestore()
    let archiveBuffer = null
    let validatedArchivePath = ''
    let tempDownloadDir = ''
    let tempDownloadPath = ''

    try {
      if (typeof archiveBase64 === 'string' && archiveBase64.trim() !== '') {
        const trimmed = archiveBase64.trim()
        if (trimmed.length > MAX_RESTORE_ARCHIVE_BASE64_CHARS * 2) {
          throw Object.assign(
            new Error('Archive exceeds 25 MB upload limit. Use "ds-bot restore <archive.zip>" for large archives.'),
            { code: 'bot/archive-too-large' },
          )
        }
        const compact = trimmed.replace(/\s+/g, '')
        if (compact.length > MAX_RESTORE_ARCHIVE_BASE64_CHARS) {
          throw Object.assign(
            new Error('Archive exceeds 25 MB upload limit. Use "ds-bot restore <archive.zip>" for large archives.'),
            { code: 'bot/archive-too-large' },
          )
        }
        archiveBuffer = Buffer.from(compact, 'base64')
        if (archiveBuffer.length > MAX_RESTORE_ARCHIVE_BASE64_BYTES) {
          throw Object.assign(
            new Error('Archive exceeds 25 MB upload limit. Use "ds-bot restore <archive.zip>" for large archives.'),
            { code: 'bot/archive-too-large' },
          )
        }
      } else if (typeof archivePath === 'string' && archivePath.trim() !== '') {
        const rawCandidate = resolve(expandHome(archivePath.trim()))
        let candidateReal
        try {
          candidateReal = await realpath(rawCandidate)
        } catch {
          throw Object.assign(
            new Error('archivePath must point to an existing ds-bot-*.zip archive inside the configured backup folder'),
            { code: 'bot/invalid-archive-path' },
          )
        }
        const allowedRoots = await Promise.all([
          realBeyond(resolve(expandHome(config.local?.dir || join(home, 'backups')))),
          realBeyond(resolve(join(home, 'backups'))),
        ])
        const foldedCandidate = foldForPlatform(candidateReal)
        const insideAllowed = allowedRoots.some(root => within(foldedCandidate, foldForPlatform(root)))
        const name = basename(candidateReal)
        if (!insideAllowed || !name.startsWith(BACKUP_ARCHIVE_PREFIX) || !name.endsWith('.zip')) {
          throw Object.assign(
            new Error('archivePath must point to a ds-bot-*.zip archive inside the configured backup folder'),
            { code: 'bot/invalid-archive-path' },
          )
        }
        validatedArchivePath = candidateReal
      } else if (typeof filename === 'string' && filename.trim() !== '') {
        const cleanFilename = filename.trim()
        const effectiveConfig = targetOverride ? normalizeConfig({ ...config, target: targetOverride }, home) : config
        if (effectiveConfig.target === 'local') {
          if (!cleanFilename.startsWith(BACKUP_ARCHIVE_PREFIX)
            || !cleanFilename.endsWith('.zip')
            || cleanFilename.includes('/')
            || cleanFilename.includes('\\')
            || cleanFilename.includes('\0')
            || cleanFilename.includes('..')
            || basename(cleanFilename) !== cleanFilename) {
            throw Object.assign(
              new Error(`Invalid backup archive filename: ${cleanFilename}`),
              { code: 'bot/invalid-archive-path' },
            )
          }
          const localRootReal = await realBeyond(resolve(expandHome(effectiveConfig.local?.dir || join(home, 'backups'))))
          let candidateReal
          try {
            candidateReal = await realpath(join(localRootReal, cleanFilename))
          } catch {
            throw Object.assign(
              new Error(`Backup archive not found in local backup folder: ${cleanFilename}`),
              { code: 'bot/invalid-archive-path' },
            )
          }
          if (!within(foldForPlatform(candidateReal), foldForPlatform(localRootReal))) {
            throw Object.assign(
              new Error('Backup archive path escapes local backup folder'),
              { code: 'bot/invalid-archive-path' },
            )
          }
          validatedArchivePath = candidateReal
        } else {
          const adapter = buildBackupTarget(effectiveConfig, resolvedSecrets(), { fetchImpl })
          if (typeof adapter.downloadToFile === 'function') {
            tempDownloadDir = await mkdtemp(join(tmpdir(), 'ds-bot-restore-dl-'))
            await chmod(tempDownloadDir, 0o700).catch(() => {})
            tempDownloadPath = join(tempDownloadDir, cleanFilename)
            await adapter.downloadToFile(cleanFilename, tempDownloadPath)
            validatedArchivePath = tempDownloadPath
          } else {
            archiveBuffer = await adapter.download(cleanFilename)
          }
        }
      } else {
        throw new Error('Provide an archive file, archivePath, or recent backup filename to restore')
      }

      // Re-verify write lease, read-only state, and disposal after any async waits/downloads.
      assertCanRestore()

      const res = await restoreBackupArchive({
        ...(validatedArchivePath ? { archivePath: validatedArchivePath } : { archiveBuffer }),
        home,
        dshHome,
        mode,
        passphrase,
        readDecryptedSecrets,
        encryptVaultSecrets,
        liveHost,
        ownLockToken: ownLockToken(),
        teamWorkspace: typeof teamWorkspace === 'function' ? teamWorkspace() : teamWorkspace,
        ensureWorkspace,
        reloadHost,
        withSecretsLock,
        withStateLock,
        beforeSwapHook: () => {
          assertCanRestore()
        },
      })
      // Reload backup-config.json via saveQueue so it cannot race with concurrent saveConfig calls.
      const reloadCfg = saveQueue.catch(() => {}).then(() => {
        if (disposed) return
        config = loadConfigSync()
        consecutiveFailures = 0
      })
      saveQueue = reloadCfg.catch(() => {})
      await reloadCfg
      return res
    } finally {
      if (tempDownloadDir) {
        await rm(tempDownloadDir, { recursive: true, force: true }).catch(() => {})
      } else if (tempDownloadPath) {
        await rm(tempDownloadPath, { force: true }).catch(() => {})
      }
    }
  }

  function status() {
    const secrets = resolvedSecrets()
    return {
      config: normalizeConfig(config, home),
      credentials: {
        hasWebdavPassword: secrets.webdavPassword !== '',
        hasS3AccessKey: secrets.s3AccessKey !== '',
        hasS3SecretKey: secrets.s3SecretKey !== '',
      },
      scheduler: {
        active: timer !== null,
        running: activeBackupCount > 0,
        nextRunAt,
        consecutiveFailures,
        deferredCount,
      },
    }
  }

  function dispose() {
    disposed = true
    clearTimer()
  }

  // Start schedule if enabled in persisted config.
  if (config.schedule.enabled) {
    reconcileSchedule()
  }

  return {
    status,
    saveConfig,
    testConnection,
    runBackup,
    restore,
    reconcileSchedule,
    dispose,
  }
}

export function install(rt) {
  const scheduler = createBackupScheduler({
    home: rt.home,
    dshHome: rt.dshHome,
    readSecrets: () => ({
      webdavPassword: rt.secretValue?.(BACKUP_SECRET_NAMES.webdavPassword) ?? '',
      s3AccessKey: rt.secretValue?.(BACKUP_SECRET_NAMES.s3AccessKey) ?? '',
      s3SecretKey: rt.secretValue?.(BACKUP_SECRET_NAMES.s3SecretKey) ?? '',
    }),
    writeSecret: async (name, value, purpose) => {
      if (typeof rt.secretEndpoint === 'function') {
        await rt.secretEndpoint('secret-set', { name, value, purpose, scope: [], preserveRaw: true })
      }
    },
    deleteSecret: async (name) => {
      if (typeof rt.secretEndpoint === 'function' && (rt.secretStoreStatus?.()?.locked === true || rt.secretValue?.(name) !== undefined)) {
        await rt.secretEndpoint('secret-delete', { name })
      }
    },
    isSecretsLocked: () => rt.secretStoreStatus?.()?.locked === true,
    readDecryptedSecrets: () => rt.exportDecryptedSecrets?.() ?? null,
    encryptVaultSecrets: payload => rt.encryptSecretsWithVault?.(payload) ?? null,
    isReadOnly: () => rt.readOnly?.() !== undefined
      || (typeof rt.teamWriteLease === 'function' && rt.teamWriteLease() === undefined),
    assertWriteLease: (context) => {
      if (typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function') {
        rt.assertTeamWriteLease(rt.teamWriteLease(), context)
      }
    },
    ownLockToken: () => (typeof rt.homeLockToken === 'function' ? rt.homeLockToken() : null),
    teamWorkspace: () => rt.teamFolder?.() ?? (typeof rt.defaultTeamFolder === 'function' ? resolve(rt.defaultTeamFolder()) : undefined),
    ensureWorkspace: () => rt.ensureWorkspace?.(),
    reloadHost: async ({ secretsRestored = false, passphrase = '' } = {}) => {
      if (typeof rt.reloadStateFromDisk === 'function') await rt.reloadStateFromDisk()
      if (secretsRestored && typeof rt.reloadSecretsFromDisk === 'function') {
        await rt.reloadSecretsFromDisk({ passphrase })
      }
    },
    withSecretsLock: fn => (typeof rt.withSecretsWriteLock === 'function' ? rt.withSecretsWriteLock(fn) : fn()),
    withStateLock: fn => (typeof rt.withStateWriteLock === 'function' ? rt.withStateWriteLock(fn) : fn()),
    liveHost: true,
    warn: (...args) => rt.warn?.(...args),
  })

  rt.ctx.effect(() => () => scheduler.dispose(), 'ds-bot: backup scheduler')

  async function backupEndpoint(name, body = {}) {
    await rt.load?.()
    await rt.loadSecrets?.()
    switch (name) {
      case 'backup-status': {
        const bots = Object.values(rt.state?.bots ?? {}).map(bot => ({ id: bot.id, name: bot.name, kind: 'bot' }))
        const rooms = Object.values(rt.state?.rooms ?? {}).map(room => ({ id: room.id, name: room.name, kind: 'group' }))
        return {
          ...scheduler.status(),
          exportTargets: { bots, rooms },
        }
      }
      case 'backup-config':
        return await scheduler.saveConfig(body)
      case 'backup-test':
        return await scheduler.testConnection(body && Object.keys(body).length > 0 ? body : null)
      case 'backup-now':
        return await scheduler.runBackup({
          trigger: 'manual',
          passphrase: typeof body?.passphrase === 'string' ? body.passphrase : '',
          overrideTarget: typeof body?.target === 'string' ? body.target : null,
        })
      case 'backup-restore':
        return await scheduler.restore({
          archiveBase64: body?.archiveBase64,
          archivePath: body?.archivePath,
          filename: body?.filename,
          target: body?.target,
          mode: body?.mode === undefined ? 'merge' : body.mode,
          passphrase: typeof body?.passphrase === 'string' ? body.passphrase : '',
        })
      case 'chat-export': {
        const result = await exportConversation(rt, {
          targetId: typeof body?.targetId === 'string' && body.targetId !== '' ? body.targetId : 'all',
          kind: typeof body?.kind === 'string' ? body.kind : 'auto',
          format: typeof body?.format === 'string' ? body.format : 'md',
        })
        return {
          format: result.format,
          filename: result.filename,
          mime: result.mime,
          byteLength: result.byteLength,
          messageCount: result.messageCount,
          conversationCount: result.conversationCount,
          ...(result.errors ? { errors: result.errors } : {}),
          dataBase64: Buffer.from(result.bytes).toString('base64'),
        }
      }
      default:
        throw new Error(`Unknown backup endpoint "${name}"`)
    }
  }

  rt.backupScheduler = scheduler
  rt.backupEndpoint = backupEndpoint
}

export function backupRoutes(rt) {
  const forward = (name, readOnly = false) => ({
    readOnly,
    handler: async ({ body }) => await rt.backupEndpoint(name, body),
  })
  return {
    'backup-status': forward('backup-status', true),
    'backup-config': forward('backup-config', false),
    'backup-test': forward('backup-test', false),
    'backup-now': forward('backup-now', false),
    'backup-restore': forward('backup-restore', false),
    'chat-export': forward('chat-export', true),
  }
}
