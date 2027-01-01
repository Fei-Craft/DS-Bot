// Settings → Backup & export page.
// Configures local, WebDAV, and S3-compatible scheduled backups, manual backup & restore,
// recent backup history, and full-conversation export (Markdown, JSON, Word .docx).
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { call } from './api.js'
import { triggerBase64Download } from './download.js'
import { t } from './i18n.js'
import { Choice, Segmented, SelectMenu, SettingRow, SettingSection, StatusAlert, Switch } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'

export const BACKUP_PAGE_CSS = `
.bt-bk-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}
.bt-bk-head-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.bt-bk-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.bt-bk-input {
  width: min(320px, 100%);
}
.bt-bk-field-col {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  width: min(320px, 100%);
}
.bt-bk-field-col .bt-input {
  width: 100%;
}
.bt-bk-test-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.bt-bk-status-line {
  font-variant-numeric: tabular-nums;
  margin-top: 8px;
}
.bt-bk-history-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
}
.bt-bk-history-row + .bt-bk-history-row {
  border-top: 1px solid var(--bt-line);
}
.bt-bk-history-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.bt-bk-history-name {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bt-bk-history-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.bt-bk-modal-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 4px 0 12px;
}
.bt-bk-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 8px;
}
.bt-bk-file-input {
  width: 100%;
}
.bt-bk-primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  height: 32px;
  border-radius: 999px;
  border: 0;
  background: var(--bt-accent);
  color: var(--bt-accent-ink);
  font-size: 13px;
  font-weight: 500;
  padding: 0 14px;
  cursor: pointer;
  flex: none;
  white-space: nowrap;
}
.bt-bk-primary:disabled {
  opacity: 0.4;
  cursor: default;
}
`

const TARGET_OPTIONS = [
  ['local', 'Local folder'],
  ['webdav', 'WebDAV'],
  ['s3', 'S3'],
]

const INTERVAL_OPTIONS = [
  { value: 'daily', label: 'Daily at 02:00' },
  { value: '12h', label: 'Every 12 hours' },
  { value: 'weekly', label: 'Weekly on Sunday' },
]

const RETENTION_OPTIONS = [
  { value: '10', label: 'Keep last 10 backups' },
  { value: '30', label: 'Keep last 30 backups' },
  { value: '0', label: 'Keep all backups' },
]

const FORMAT_OPTIONS = [
  ['md', 'Markdown (.md)'],
  ['json', 'JSON (.json)'],
  ['docx', 'Word (.docx)'],
]

const RESTORE_MODE_OPTIONS = [
  ['merge', 'Merge (keep existing Bots)'],
  ['replace', 'Replace (overwrite team data)'],
]

function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function formatDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  try {
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  } catch {
    return iso.slice(0, 16).replace('T', ' ')
  }
}

function targetLabel(kind) {
  if (kind === 'webdav') return t('WebDAV')
  if (kind === 's3') return t('S3')
  return t('Local folder')
}

export { triggerBase64Download }

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(t('Could not read the archive file.')))
    reader.onload = () => {
      const result = String(reader.result ?? '')
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(file)
  })
}

export function BackupPage({ roster, run, Section = SettingSection, Row = SettingRow, readOnly = false }) {
  const [status, setStatus] = useState(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [testResult, setTestResult] = useState('')

  // Destination draft fields
  const [target, setTarget] = useState('local')
  const [localDir, setLocalDir] = useState('')
  const [webdavUrl, setWebdavUrl] = useState('')
  const [webdavUser, setWebdavUser] = useState('')
  const [webdavPassword, setWebdavPassword] = useState('')
  const [s3Endpoint, setS3Endpoint] = useState('')
  const [s3Bucket, setS3Bucket] = useState('')
  const [s3Region, setS3Region] = useState('us-east-1')
  const [s3Prefix, setS3Prefix] = useState('ds-bot/')
  const [s3AccessKey, setS3AccessKey] = useState('')
  const [s3SecretKey, setS3SecretKey] = useState('')
  const [includeSecrets, setIncludeSecrets] = useState(false)
  const [passphrase, setPassphrase] = useState('')

  // Schedule fields
  const [autoEnabled, setAutoEnabled] = useState(false)
  const [interval, setIntervalValue] = useState('daily')
  const [retention, setRetention] = useState('10')

  // Conversation export fields
  const [exportTarget, setExportTarget] = useState('all')
  const [exportFormat, setExportFormat] = useState('docx')

  // Restore modal state
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [restoreHistoryItem, setRestoreHistoryItem] = useState(null)
  const [restoreMode, setRestoreMode] = useState('merge')
  const [restorePassphrase, setRestorePassphrase] = useState('')
  const [restoreHasEncryptedSecrets, setRestoreHasEncryptedSecrets] = useState(false)
  const [restoreFile, setRestoreFile] = useState(null)
  const [restoreError, setRestoreError] = useState('')
  const fileInputRef = useRef(null)
  const draftVersionRef = useRef({})
  const saveQueueRef = useRef(Promise.resolve())
  const draftRef = useRef(null)
  draftRef.current = {
    target,
    localDir,
    webdavUrl,
    webdavUser,
    webdavPassword,
    s3Endpoint,
    s3Bucket,
    s3Region,
    s3Prefix,
    s3AccessKey,
    s3SecretKey,
    includeSecrets,
    passphrase,
    autoEnabled,
    interval,
    retention,
  }

  const MAX_BROWSER_RESTORE_BYTES = 25 * 1024 * 1024

  const markDraft = (field, setter) => (value) => {
    draftVersionRef.current[field] = (draftVersionRef.current[field] ?? 0) + 1
    if (draftRef.current) {
      draftRef.current = { ...draftRef.current, [field]: value }
    }
    setter(value)
  }

  const applyStatus = (next, sentVersions = null, { preserveDraft = false } = {}) => {
    if (!next) return
    setStatus(next)
    if (preserveDraft) return
    const cfg = next.config ?? {}
    const shouldApply = field => !sentVersions || (draftVersionRef.current[field] ?? 0) === (sentVersions[field] ?? 0)
    if (shouldApply('target')) setTarget(cfg.target ?? 'local')
    if (shouldApply('localDir')) setLocalDir(cfg.local?.dir ?? '')
    if (shouldApply('webdavUrl')) setWebdavUrl(cfg.webdav?.url ?? '')
    if (shouldApply('webdavUser')) setWebdavUser(cfg.webdav?.username ?? '')
    if (shouldApply('s3Endpoint')) setS3Endpoint(cfg.s3?.endpoint ?? '')
    if (shouldApply('s3Bucket')) setS3Bucket(cfg.s3?.bucket ?? '')
    if (shouldApply('s3Region')) setS3Region(cfg.s3?.region ?? 'us-east-1')
    if (shouldApply('s3Prefix')) setS3Prefix(cfg.s3?.prefix ?? 'ds-bot/')
    if (shouldApply('includeSecrets')) setIncludeSecrets(cfg.includeSecrets === true)
    if (shouldApply('autoEnabled')) setAutoEnabled(cfg.schedule?.enabled === true)
    if (shouldApply('interval')) setIntervalValue(cfg.schedule?.interval ?? 'daily')
    if (shouldApply('retention')) setRetention(String(cfg.schedule?.retention ?? 10))
  }

  const refresh = ({ preserveDraft = false } = {}) => {
    const sentVersions = { ...draftVersionRef.current }
    return call('backup-status').then((next) => {
      applyStatus(next, sentVersions, { preserveDraft })
      return next
    })
  }

  useEffect(() => {
    void (run ? run(refresh()) : refresh().catch(err => setError(err?.message ?? String(err))))
  }, [])

  const buildConfigPatchFrom = (d, overrides = {}) => ({
    target: d.target,
    local: { dir: d.localDir },
    webdav: { url: d.webdavUrl, username: d.webdavUser },
    s3: { endpoint: d.s3Endpoint, bucket: d.s3Bucket, region: d.s3Region, prefix: d.s3Prefix },
    includeSecrets: d.includeSecrets,
    schedule: {
      enabled: d.autoEnabled,
      interval: d.interval,
      retention: Number(d.retention),
    },
    ...(d.webdavPassword ? { webdavPassword: d.webdavPassword } : {}),
    ...(d.s3AccessKey ? { s3AccessKey: d.s3AccessKey } : {}),
    ...(d.s3SecretKey ? { s3SecretKey: d.s3SecretKey } : {}),
    ...overrides,
  })

  const clearSavedCredentials = (patch, sentVersions) => {
    if (patch.webdavPassword && (draftVersionRef.current.webdavPassword ?? 0) === (sentVersions.webdavPassword ?? 0)) {
      if (draftRef.current) draftRef.current = { ...draftRef.current, webdavPassword: '' }
      setWebdavPassword('')
    }
    if (patch.s3AccessKey && (draftVersionRef.current.s3AccessKey ?? 0) === (sentVersions.s3AccessKey ?? 0)) {
      if (draftRef.current) draftRef.current = { ...draftRef.current, s3AccessKey: '' }
      setS3AccessKey('')
    }
    if (patch.s3SecretKey && (draftVersionRef.current.s3SecretKey ?? 0) === (sentVersions.s3SecretKey ?? 0)) {
      if (draftRef.current) draftRef.current = { ...draftRef.current, s3SecretKey: '' }
      setS3SecretKey('')
    }
  }

  const buildActiveTargetPatchFrom = (d) => {
    if (d.target === 'webdav') {
      return {
        target: 'webdav',
        webdav: { url: d.webdavUrl, username: d.webdavUser },
        ...(d.webdavPassword ? { webdavPassword: d.webdavPassword } : {}),
      }
    }
    if (d.target === 's3') {
      return {
        target: 's3',
        s3: { endpoint: d.s3Endpoint, bucket: d.s3Bucket, region: d.s3Region, prefix: d.s3Prefix },
        ...(d.s3AccessKey ? { s3AccessKey: d.s3AccessKey } : {}),
        ...(d.s3SecretKey ? { s3SecretKey: d.s3SecretKey } : {}),
      }
    }
    return {
      target: 'local',
      local: { dir: d.localDir },
    }
  }

  const saveConfigPatch = (patchBuilder, { onError } = {}) => {
    setError('')
    setNotice('')
    const job = saveQueueRef.current.catch(() => {}).then(async () => {
      const sentVersions = { ...draftVersionRef.current }
      const patch = typeof patchBuilder === 'function' ? patchBuilder(draftRef.current) : patchBuilder
      if (!patch || Object.keys(patch).length === 0) return null
      try {
        const next = await call('backup-config', patch)
        applyStatus(next, sentVersions)
        clearSavedCredentials(patch, sentVersions)
        setNotice(t('Backup settings saved.'))
        return next
      } catch (err) {
        onError?.(err)
        setError(err?.message ?? String(err))
        return null
      }
    })
    saveQueueRef.current = job
    return job
  }

  const saveIfDirty = (draftValue, savedValue, patchBuilder) => {
    if (String(draftValue ?? '').trim() === String(savedValue ?? '').trim()) return
    void saveConfigPatch(patchBuilder)
  }

  const hasUnsavedRemoteChanges = target === 'webdav'
    ? (
      webdavUrl.trim() !== String(status?.config?.webdav?.url ?? '').trim()
      || webdavUser.trim() !== String(status?.config?.webdav?.username ?? '').trim()
      || webdavPassword !== ''
    )
    : target === 's3'
      ? (
        s3Endpoint.trim() !== String(status?.config?.s3?.endpoint ?? '').trim()
        || s3Bucket.trim() !== String(status?.config?.s3?.bucket ?? '').trim()
        || s3Region.trim() !== String(status?.config?.s3?.region ?? '').trim()
        || s3Prefix.trim() !== String(status?.config?.s3?.prefix ?? '').trim()
        || s3AccessKey !== ''
        || s3SecretKey !== ''
      )
      : false

  const onSaveRemoteConfig = async () => {
    setBusy('save')
    try {
      await saveConfigPatch(d => buildActiveTargetPatchFrom(d))
    } finally {
      setBusy('')
    }
  }

  const activeTargetFields = (kind) => {
    if (kind === 'webdav') return ['target', 'webdavUrl', 'webdavUser', 'webdavPassword']
    if (kind === 's3') return ['target', 's3Endpoint', 's3Bucket', 's3Region', 's3Prefix', 's3AccessKey', 's3SecretKey']
    return ['target', 'localDir']
  }

  const hasTargetDraftChanged = (kind, snapshotVersions) => activeTargetFields(kind).some(
    field => (draftVersionRef.current[field] ?? 0) !== (snapshotVersions[field] ?? 0),
  )

  const onTestConnection = async () => {
    setError('')
    setNotice('')
    setTestResult('')
    setBusy('test')
    try {
      await saveQueueRef.current.catch(() => {})
      const testedVersions = { ...draftVersionRef.current }
      const testedDraft = { ...draftRef.current }
      await call('backup-test', buildConfigPatchFrom(testedDraft))
      const saveRun = saveQueueRef.current.catch(() => {}).then(async () => {
        if (hasTargetDraftChanged(testedDraft.target, testedVersions)) return { saved: false }
        const patch = buildActiveTargetPatchFrom(testedDraft)
        const next = await call('backup-config', patch)
        applyStatus(next, testedVersions)
        clearSavedCredentials(patch, testedVersions)
        return { saved: true, next }
      })
      saveQueueRef.current = saveRun.catch(() => {})
      const res = await saveRun
      if (res?.saved && !hasTargetDraftChanged(testedDraft.target, testedVersions)) {
        setTestResult(t('Connection verified'))
      }
    } catch (err) {
      setError(err?.message ?? String(err))
    } finally {
      setBusy('')
    }
  }

  const onBackupNow = async () => {
    setError('')
    setNotice('')
    setBusy('backup')
    try {
      await saveQueueRef.current.catch(() => {})
      const saveRun = saveQueueRef.current.catch(() => {}).then(async () => {
        const sentVersions = { ...draftVersionRef.current }
        const latest = draftRef.current
        const patch = buildConfigPatchFrom(latest)
        const next = await call('backup-config', patch)
        applyStatus(next, sentVersions)
        clearSavedCredentials(patch, sentVersions)
        return latest
      })
      saveQueueRef.current = saveRun.catch(() => {})
      const latest = await saveRun
      const result = await call('backup-now', {
        target: latest.target,
        ...(latest.includeSecrets && latest.passphrase ? { passphrase: latest.passphrase } : {}),
      })
      if (result?.deferred) {
        setNotice(t('Backup deferred: {reason}', { reason: result.detail || result.reason }))
      } else if (result?.entry?.verified === false) {
        const detail = result.warning ? ` ${result.warning}` : ''
        setError(`${t('Backup unverified: {name}', { name: result?.entry?.filename ?? '' })}${detail}`)
      } else if (result?.warning) {
        setNotice(`${t('Backup completed: {name}', { name: result?.entry?.filename ?? '' })} (${result.warning})`)
      } else {
        setNotice(t('Backup completed: {name}', { name: result?.entry?.filename ?? '' }))
      }
      await refresh({ preserveDraft: true })
    } catch (err) {
      setError(err?.message ?? String(err))
    } finally {
      setBusy('')
    }
  }

  const openRestoreModal = (historyItem = null) => {
    setRestoreHistoryItem(historyItem)
    setRestoreFile(null)
    setRestoreMode('merge')
    setRestorePassphrase('')
    setRestoreHasEncryptedSecrets(historyItem?.includesSecrets === true)
    setRestoreError('')
    setError('')
    setRestoreOpen(true)
  }

  const onConfirmRestore = async () => {
    setRestoreError('')
    setError('')
    setNotice('')
    setBusy('restore')
    try {
      let payload = {
        mode: restoreMode,
        ...(restorePassphrase ? { passphrase: restorePassphrase } : {}),
      }
      if (restoreHistoryItem) {
        payload = { ...payload, filename: restoreHistoryItem.filename, target: restoreHistoryItem.target }
      } else if (restoreFile) {
        if (restoreFile.size > MAX_BROWSER_RESTORE_BYTES) {
          throw new Error(t('Archive exceeds 25 MB browser upload limit. Use the CLI command "ds-bot restore <archive.zip>" for large archives.'))
        }
        const archiveBase64 = await readFileAsBase64(restoreFile)
        payload = { ...payload, archiveBase64 }
      } else {
        throw new Error(t('Choose a backup archive file first.'))
      }
      const res = await call('backup-restore', payload)
      setRestoreOpen(false)
      const r = res?.report ?? {}
      setNotice(t('Restore complete: +{added} Bots, {skipped} skipped.', {
        added: r.addedBots?.length ?? 0,
        skipped: r.skippedBots?.length ?? 0,
      }))
      await refresh()
    } catch (err) {
      setRestoreError(err?.message ?? String(err))
    } finally {
      setBusy('')
    }
  }

  const onExportConversation = async () => {
    setError('')
    setNotice('')
    setBusy('export')
    try {
      const selected = exportOptions.find(opt => opt.value === exportTarget)
      const kind = selected?.kind ?? 'all'
      const res = await call('chat-export', {
        targetId: exportTarget,
        kind,
        format: exportFormat,
      })
      const errors = Array.isArray(res?.errors) ? res.errors : []
      const exportedCount = Number.isInteger(res?.conversationCount) ? res.conversationCount : 0
      if (kind === 'all' && exportedCount === 0) {
        if (errors.length > 0) {
          const firstErr = errors[0]?.error ? ` (${errors[0].name}: ${errors[0].error})` : ''
          setError(t('Export failed for all {failed} conversations.{detail}', { failed: errors.length, detail: firstErr }))
        } else {
          setError(t('No conversations to export.'))
        }
        return
      }
      triggerBase64Download(res)
      if (errors.length > 0) {
        setError(t('Exported {exported} conversations, but {failed} failed. See _export-errors.json in the archive.', {
          exported: exportedCount,
          failed: errors.length,
        }))
      } else {
        setNotice(t('Exported {name}', { name: res.filename }))
      }
    } catch (err) {
      setError(err?.message ?? String(err))
    } finally {
      setBusy('')
    }
  }

  const exportOptions = useMemo(() => {
    const bots = status?.exportTargets?.bots ?? Object.values(roster?.byId ?? {}).map(b => ({ id: b.id, name: b.name, kind: 'bot' }))
    const rooms = status?.exportTargets?.rooms ?? Object.values(roster?.roomsById ?? {}).map(r => ({ id: r.id, name: r.name, kind: 'group' }))
    const opts = []
    for (const room of rooms) opts.push({ value: room.id, label: room.name || room.id, kind: 'group' })
    for (const bot of bots) opts.push({ value: bot.id, label: bot.name || bot.id, kind: 'bot' })
    opts.push({ value: 'all', label: t('All workspaces'), kind: 'all' })
    return opts
  }, [status, roster])

  const lastBackup = status?.config?.lastBackup
  const history = status?.config?.history ?? []
  const creds = status?.credentials ?? {}

  return [
    h('div', { key: 'head', className: 'bt-bk-head' },
      h('div', { className: 'bt-bk-head-copy' },
        h('span', { className: 'bt-set-hint' }, t('Schedule automatic team backups and export full conversations.'))),
      h('div', { className: 'bt-bk-head-actions' },
        h('button', {
          type: 'button',
          className: 'bt-soft',
          disabled: readOnly || busy !== '',
          onClick: () => openRestoreModal(null),
        }, t('Restore archive')),
        h('button', {
          type: 'button',
          className: 'bt-bk-primary',
          disabled: readOnly || busy !== '',
          onClick: onBackupNow,
        }, busy === 'backup' ? t('Backing up…') : t('Back up now')))),

    h(StatusAlert, { key: 'alert', error, notice }),

    // Section 1: Backup destination
    h(Section, {
      key: 'dest',
      settingId: 'backup-destination',
      title: t('Backup destination'),
      action: h(Choice, {
        label: t('Backup destination'),
        value: target,
        options: TARGET_OPTIONS,
        disabled: readOnly,
        pick: (nextTarget) => {
          markDraft('target', setTarget)(nextTarget)
          setTestResult('')
          void saveConfigPatch(d => ({ target: d.target }))
        },
      }),
    },
      target === 'local' ? h(Row, { label: t('Folder path') },
        h('input', {
          className: 'bt-input bt-bk-input',
          type: 'text',
          value: localDir,
          disabled: readOnly,
          placeholder: '~/.ds-bot/bot/backups',
          'aria-label': t('Folder path'),
          onChange: e => markDraft('localDir', setLocalDir)(e.target.value),
          onBlur: () => saveIfDirty(localDir, status?.config?.local?.dir, d => ({ local: { dir: d.localDir } })),
        })) : null,

      target === 'webdav' ? [
        h(Row, { key: 'url', label: t('Server URL') },
          h('input', {
            className: 'bt-input bt-bk-input',
            type: 'url',
            value: webdavUrl,
            disabled: readOnly,
            placeholder: 'https://dav.example.com/ds-bot',
            'aria-label': t('Server URL'),
            onChange: e => markDraft('webdavUrl', setWebdavUrl)(e.target.value),
          })),
        h(Row, { key: 'user', label: t('Username') },
          h('input', {
            className: 'bt-input bt-bk-input',
            type: 'text',
            value: webdavUser,
            disabled: readOnly,
            placeholder: 'ds-bot-backup',
            'aria-label': t('Username'),
            onChange: e => markDraft('webdavUser', setWebdavUser)(e.target.value),
          })),
        h(Row, { key: 'pass', label: t('Password'), hint: t('Stored in Secrets') },
          h('div', { className: 'bt-bk-field-col' },
            h('input', {
              className: 'bt-input',
              type: 'password',
              value: webdavPassword,
              disabled: readOnly,
              placeholder: creds.hasWebdavPassword ? '••••••••••••' : t('Enter password'),
              'aria-label': t('Password'),
              onChange: e => markDraft('webdavPassword', setWebdavPassword)(e.target.value),
            }))),
      ] : null,

      target === 's3' ? [
        h(Row, { key: 'endpoint', label: t('Endpoint URL') },
          h('input', {
            className: 'bt-input bt-bk-input',
            type: 'url',
            value: s3Endpoint,
            disabled: readOnly,
            placeholder: 'https://s3.amazonaws.com',
            'aria-label': t('Endpoint URL'),
            onChange: e => markDraft('s3Endpoint', setS3Endpoint)(e.target.value),
          })),
        h(Row, { key: 'bucket', label: t('Bucket') },
          h('input', {
            className: 'bt-input bt-bk-input',
            type: 'text',
            value: s3Bucket,
            disabled: readOnly,
            placeholder: 'my-ds-bot-backups',
            'aria-label': t('Bucket'),
            onChange: e => markDraft('s3Bucket', setS3Bucket)(e.target.value),
          })),
        h(Row, { key: 'region', label: t('Region') },
          h('input', {
            className: 'bt-input bt-bk-input',
            type: 'text',
            value: s3Region,
            disabled: readOnly,
            placeholder: 'us-east-1',
            'aria-label': t('Region'),
            onChange: e => markDraft('s3Region', setS3Region)(e.target.value),
          })),
        h(Row, { key: 'access', label: t('Access key ID'), hint: t('Stored in Secrets') },
          h('input', {
            className: 'bt-input bt-bk-input',
            type: 'password',
            value: s3AccessKey,
            disabled: readOnly,
            placeholder: creds.hasS3AccessKey ? '••••••••••••' : t('Enter access key ID'),
            'aria-label': t('Access key ID'),
            onChange: e => markDraft('s3AccessKey', setS3AccessKey)(e.target.value),
          })),
        h(Row, { key: 'secret', label: t('Secret access key'), hint: t('Stored in Secrets') },
          h('input', {
            className: 'bt-input bt-bk-input',
            type: 'password',
            value: s3SecretKey,
            disabled: readOnly,
            placeholder: creds.hasS3SecretKey ? '••••••••••••' : t('Enter secret access key'),
            'aria-label': t('Secret access key'),
            onChange: e => markDraft('s3SecretKey', setS3SecretKey)(e.target.value),
          })),
      ] : null,

      h(Row, { label: t('Connection') },
        h('div', { className: 'bt-bk-test-row' },
          target !== 'local' ? h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: readOnly || busy !== '' || !hasUnsavedRemoteChanges,
            onClick: onSaveRemoteConfig,
          }, t('Save')) : null,
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: readOnly || busy !== '',
            onClick: onTestConnection,
          }, busy === 'test' ? t('Testing…') : t('Test connection')),
          testResult ? h('span', { className: 'bt-set-hint', role: 'status' }, testResult) : null)),

      h(Row, {
        label: t('Include encrypted secrets'),
        hint: target === 'local'
          ? t('Excludes secrets.json by default unless an archive passphrase is set.')
          : t('Encrypts secrets.json only; conversations and Bot memory are stored unencrypted in the archive.'),
      },
        h(Switch, {
          label: t('Include encrypted secrets'),
          on: includeSecrets,
          disabled: readOnly,
          onChange: (next) => {
            markDraft('includeSecrets', setIncludeSecrets)(next)
            void saveConfigPatch(d => ({ includeSecrets: d.includeSecrets }))
          },
        })),

      includeSecrets ? h(Row, { label: t('Archive passphrase') },
        h('input', {
          className: 'bt-input bt-bk-input',
          type: 'password',
          value: passphrase,
          disabled: readOnly,
          placeholder: t('At least 8 characters'),
          'aria-label': t('Archive passphrase'),
          onChange: e => setPassphrase(e.target.value),
        })) : null),

    // Section 2: Automatic schedule
    h(Section, { key: 'schedule', settingId: 'backup-schedule', title: t('Automatic schedule') },
      h(Row, {
        label: t('Auto backup'),
        hint: autoEnabled && includeSecrets
          ? t('Scheduled backups skip secrets.json because the archive passphrase is not saved for unattended runs.')
          : undefined,
      },
        h(Switch, {
          label: t('Auto backup'),
          on: autoEnabled,
          disabled: readOnly,
          onChange: (next) => {
            const prevEnabled = status?.config?.schedule?.enabled === true
            markDraft('autoEnabled', setAutoEnabled)(next)
            void saveConfigPatch(
              d => (next
                ? buildConfigPatchFrom(d, {
                  schedule: {
                    enabled: true,
                    interval: d.interval,
                    retention: Number(d.retention),
                  },
                })
                : { schedule: { enabled: false } }),
              {
                onError: () => {
                  markDraft('autoEnabled', setAutoEnabled)(prevEnabled)
                },
              },
            )
          },
        })),
      h(Row, { label: t('Interval') },
        h(SelectMenu, {
          label: t('Interval'),
          value: interval,
          disabled: readOnly,
          options: INTERVAL_OPTIONS.map(opt => ({ value: opt.value, label: t(opt.label) })),
          onChange: (next) => {
            markDraft('interval', setIntervalValue)(next)
            void saveConfigPatch(d => ({ schedule: { interval: d.interval } }))
          },
        })),
      h(Row, { label: t('Retention') },
        h(SelectMenu, {
          label: t('Retention'),
          value: retention,
          disabled: readOnly,
          options: RETENTION_OPTIONS.map(opt => ({ value: opt.value, label: t(opt.label) })),
          onChange: (next) => {
            markDraft('retention', setRetention)(next)
            void saveConfigPatch(d => ({ schedule: { retention: Number(d.retention) } }))
          },
        })),
      lastBackup ? h('div', { className: 'bt-set-row bt-bk-status-line' },
        h('span', { className: 'bt-set-hint' },
          lastBackup.verified === false || lastBackup.status === 'unverified'
            ? t('Last backup: {time} · {size} · Unverified', {
              time: formatDate(lastBackup.createdAt),
              size: formatBytes(lastBackup.sizeBytes),
            })
            : t('Last backup: {time} · {size} · Verified', {
              time: formatDate(lastBackup.createdAt),
              size: formatBytes(lastBackup.sizeBytes),
            }))) : null,
      lastBackup?.warning ? h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-hint' }, lastBackup.warning)) : null),

    // Section 3: Recent backups
    h(Section, { key: 'recent', settingId: 'backup-restore', title: t('Recent backups') },
      history.length === 0
        ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No backups yet.')))
        : history.map(item => h('div', { key: item.filename, className: 'bt-bk-history-row' },
          h('div', { className: 'bt-bk-history-main' },
            h('span', { className: 'bt-bk-history-name' }, item.filename),
            h('span', { className: 'bt-tag' }, targetLabel(item.target))),
          h('div', { className: 'bt-bk-history-meta' },
            h('span', { className: 'bt-set-hint' }, formatDate(item.createdAt)),
            h('span', { className: 'bt-set-hint' }, formatBytes(item.sizeBytes)),
            h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              disabled: readOnly || busy !== '',
              onClick: () => openRestoreModal(item),
            }, t('Restore')))))),

    // Section 4: Conversation export
    h(Section, { key: 'export', settingId: 'backup-export', title: t('Conversation export') },
      h(Row, { label: t('Bot or group') },
        h(SelectMenu, {
          label: t('Bot or group'),
          value: exportTarget,
          options: exportOptions.map(opt => ({ value: opt.value, label: opt.label })),
          onChange: setExportTarget,
        })),
      h(Row, { label: t('Format') },
        h(Segmented, { label: t('Format'), value: exportFormat },
          FORMAT_OPTIONS.map(([id, text]) => h('button', {
            key: id,
            type: 'button',
            'aria-pressed': exportFormat === id,
            onClick: () => setExportFormat(id),
          }, t(text))))),
      h(Row, { label: t('Export') },
        h('button', {
          type: 'button',
          className: 'bt-soft',
          disabled: busy !== '',
          onClick: onExportConversation,
        }, busy === 'export' ? t('Exporting…') : t('Export conversation')))),

    // Restore modal (canonical Dialog)
    restoreOpen ? h(Dialog, {
      key: 'restore-dialog',
      variant: 'modal',
      size: 'md',
      portal: true,
      busy: busy === 'restore',
      closeOnBackdrop: busy !== 'restore',
      title: t('Restore archive'),
      label: t('Restore archive'),
      onClose: () => { if (busy !== 'restore') setRestoreOpen(false) },
    },
      h('div', { className: 'bt-bk-modal-body' },
        h(StatusAlert, { error: restoreError }),
        restoreHistoryItem
          ? h('div', { className: 'bt-set-hint' }, t('Archive: {name}', { name: restoreHistoryItem.filename }))
          : h('input', {
            ref: fileInputRef,
            type: 'file',
            accept: '.zip,application/zip',
            className: 'bt-bk-file-input',
            disabled: busy === 'restore',
            'aria-label': t('Select backup archive'),
            onChange: (e) => {
              setRestoreError('')
              setRestoreFile(e.target.files?.[0] ?? null)
            },
          }),
        h(Choice, {
          label: t('Restore mode'),
          value: restoreMode,
          options: RESTORE_MODE_OPTIONS,
          disabled: busy === 'restore',
          pick: (nextMode) => {
            setRestoreError('')
            setRestoreMode(nextMode)
          },
        }),
        h('div', { className: 'bt-set-hint' },
          restoreMode === 'merge'
            ? t('Keeps existing Bots and re-binds workspaceId automatically for this computer.')
            : t('Full replace requires offline restore. Quit DS Bot and run "ds-bot restore <archive.zip> --mode replace".')),
        !restoreHistoryItem ? h(Row, { label: t('Archive includes encrypted secrets') },
          h(Switch, {
            label: t('Archive includes encrypted secrets'),
            on: restoreHasEncryptedSecrets,
            disabled: busy === 'restore',
            onChange: setRestoreHasEncryptedSecrets,
          })) : null,
        (restoreHistoryItem ? restoreHistoryItem.includesSecrets === true : restoreHasEncryptedSecrets) ? h('input', {
          className: 'bt-input',
          type: 'password',
          value: restorePassphrase,
          disabled: busy === 'restore',
          placeholder: t('Archive passphrase (only if secrets were encrypted)'),
          'aria-label': t('Archive passphrase'),
          onChange: e => setRestorePassphrase(e.target.value),
        }) : null,
        h('div', { className: 'bt-bk-modal-actions' },
          h('button', {
            type: 'button',
            className: 'bt-soft',
            disabled: busy === 'restore',
            onClick: () => { if (busy !== 'restore') setRestoreOpen(false) },
          }, t('Cancel')),
          h('button', {
            type: 'button',
            className: 'bt-bk-primary',
            disabled: busy === 'restore' || restoreMode === 'replace' || (!restoreHistoryItem && !restoreFile),
            onClick: onConfirmRestore,
          }, busy === 'restore' ? t('Restoring…') : t('Restore'))))) : null,
  ]
}
