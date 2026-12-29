import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  clearUpdateMirror,
  commitUpdateMirror,
  deriveAppUpdateView,
  selectUpdateChannel,
  type AppUpdateSnapshot,
} from './app-update-controller.ts'

const translate = (key: string, params?: Record<string, string | number>) =>
  params ? key.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? '')) : key

function makeSnapshot(overrides: Partial<AppUpdateSnapshot> = {}): AppUpdateSnapshot {
  return {
    currentVersion: '1.0.0',
    channel: 'stable',
    phase: 'idle',
    release: null,
    cached: null,
    bytesWritten: 0,
    totalBytes: 0,
    progress: -1,
    canInstall: true,
    hasUpdate: false,
    ...overrides,
  }
}

const sampleRelease = {
  version: '1.1.0',
  tag: 'v1.1.0',
  apkUrl: 'https://example.com/app.apk',
  downloadUrls: ['https://example.com/app.apk'],
  apkName: 'app.apk',
  sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  size: 20 * 1024 * 1024,
  notes: '',
  releasePageUrl: 'https://example.com/releases/v1.1.0',
  prerelease: false,
}

test('deriveAppUpdateView computes status labels, tones, SHA display, and primary actions across phases', () => {
  const idle = deriveAppUpdateView(makeSnapshot(), translate)
  assert.equal(idle.statusLabel, 'Not checked yet')
  assert.equal(idle.statusTone, 'muted')
  assert.equal(idle.primaryAction.kind, 'check')
  assert.equal(idle.primaryAction.disabled, false)

  const checking = deriveAppUpdateView(makeSnapshot({ phase: 'checking' }), translate)
  assert.equal(checking.statusLabel, 'Checking for updates…')
  assert.equal(checking.primaryAction.kind, 'checking')
  assert.equal(checking.primaryAction.disabled, true)

  const available = deriveAppUpdateView(makeSnapshot({
    phase: 'available',
    hasUpdate: true,
    release: sampleRelease,
  }), translate)
  assert.equal(available.statusLabel, '1.1.0 available')
  assert.equal(available.statusTone, 'accent')
  assert.equal(available.shortSha, '0123456789ab…')
  assert.equal(available.showSha, true)
  assert.equal(available.primaryAction.kind, 'download')
  assert.equal(available.primaryAction.label, 'Download 1.1.0 (20 MB)')

  const downloading = deriveAppUpdateView(makeSnapshot({
    phase: 'downloading',
    hasUpdate: true,
    release: sampleRelease,
    progress: 0.424,
    bytesWritten: 8 * 1024 * 1024,
    totalBytes: 20 * 1024 * 1024,
  }), translate)
  assert.equal(downloading.pct, 42)
  assert.equal(downloading.statusLabel, 'Downloading 42%')
  assert.equal(downloading.primaryAction.kind, 'cancel')
  assert.equal(downloading.primaryAction.secondary, true)

  const readyNeedsPerm = deriveAppUpdateView(makeSnapshot({
    phase: 'ready',
    hasUpdate: true,
    release: sampleRelease,
    cached: { sha256: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210' },
    canInstall: false,
  }), translate)
  assert.equal(readyNeedsPerm.statusLabel, 'Ready to install')
  assert.equal(readyNeedsPerm.shortSha, 'fedcba987654…')
  assert.equal(readyNeedsPerm.primaryAction.kind, 'install')
  assert.equal(readyNeedsPerm.primaryAction.label, 'Allow installing updates')

  const readyInstall = deriveAppUpdateView(makeSnapshot({
    phase: 'ready',
    hasUpdate: true,
    release: sampleRelease,
    canInstall: true,
  }), translate)
  assert.equal(readyInstall.primaryAction.label, 'Install 1.1.0')

  const installing = deriveAppUpdateView(makeSnapshot({ phase: 'installing' }), translate)
  assert.equal(installing.primaryAction.kind, 'installing')
  assert.equal(installing.primaryAction.disabled, true)

  const errored = deriveAppUpdateView(makeSnapshot({ phase: 'error' }), translate)
  assert.equal(errored.statusLabel, 'Update failed')
  assert.equal(errored.statusTone, 'danger')
  assert.equal(errored.primaryAction.kind, 'check')
})

test('selectUpdateChannel guards concurrent saves, handles errors, and rechecks on success', async () => {
  const events: string[] = []
  const savingRef = { current: false }
  const makeDeps = (saveUpdateChannel: (ch: 'stable' | 'alpha') => Promise<{ ok: boolean }>) => ({
    savingRef,
    setSavingChannel: (saving: boolean) => { events.push(`saving:${saving}`) },
    setChannelError: (err: string) => { events.push(`error:${err}`) },
    saveUpdateChannel,
    check: () => { events.push('check') },
  })

  // Same channel is a no-op.
  assert.equal(
    await selectUpdateChannel('stable', 'stable', makeDeps(async ch => { events.push(`save:${ch}`); return { ok: true } }), translate),
    false,
  )
  assert.deepEqual(events, [] as string[])

  // Concurrent save while already saving is a no-op.
  savingRef.current = true
  assert.equal(
    await selectUpdateChannel('stable', 'alpha', makeDeps(async ch => { events.push(`save:${ch}`); return { ok: true } }), translate),
    false,
  )
  assert.deepEqual(events, [] as string[])
  savingRef.current = false

  // Successful save triggers recheck and clears saving flag.
  assert.equal(
    await selectUpdateChannel('stable', 'alpha', makeDeps(async ch => { events.push(`save:${ch}`); return { ok: true } }), translate),
    true,
  )
  assert.equal(savingRef.current, false)
  assert.deepEqual(events, ['saving:true', 'error:', 'save:alpha', 'check', 'saving:false'])

  // { ok: false } reports error without rechecking.
  events.length = 0
  assert.equal(
    await selectUpdateChannel('stable', 'alpha', makeDeps(async () => ({ ok: false })), translate),
    false,
  )
  assert.equal(savingRef.current, false)
  assert.deepEqual(events, ['saving:true', 'error:', 'error:Could not save. Try again.', 'saving:false'])

  // Thrown error reports error and resets saving state.
  events.length = 0
  assert.equal(
    await selectUpdateChannel('stable', 'alpha', makeDeps(async () => { throw new Error('disk full') }), translate),
    false,
  )
  assert.equal(savingRef.current, false)
  assert.deepEqual(events, ['saving:true', 'error:', 'error:Could not save. Try again.', 'saving:false'])
})

test('commitUpdateMirror validates HTTPS mirrors, guards concurrent saves, and clearUpdateMirror resets state', async () => {
  let mirror = ''
  let mirrorDraft = 'http://insecure.example'
  let editingMirror = true
  let mirrorError: string | null = null
  let checks = 0
  const savingRef = { current: false }
  const savingStates: boolean[] = []

  const deps = {
    savingRef,
    setSavingMirror: (saving: boolean) => { savingStates.push(saving) },
    setMirrorError: (err: string | null) => { mirrorError = err },
    saveUpdateMirror: async (value: string) => {
      if (value === '') return { ok: true, value: '' }
      if (!value.startsWith('https://')) return { ok: false }
      return { ok: true, value: value.replace(/\/+$/, '') }
    },
    setMirror: (value: string) => { mirror = value },
    setMirrorDraft: (value: string) => { mirrorDraft = value },
    setEditingMirror: (open: boolean) => { editingMirror = open },
    check: () => { checks += 1 },
  }

  assert.equal(await commitUpdateMirror(mirrorDraft, deps, translate), false)
  assert.equal(mirrorError, 'Mirror address must start with https://')
  assert.equal(editingMirror, true)
  assert.equal(checks, 0)
  assert.equal(savingRef.current, false)

  // Concurrent calls while a save is already in flight are ignored.
  savingRef.current = true
  assert.equal(await commitUpdateMirror('https://mirror.example/ds-bot/', deps, translate), false)
  assert.equal(await clearUpdateMirror(deps, translate), false)
  assert.equal(checks, 0)
  savingRef.current = false

  assert.equal(await commitUpdateMirror('https://mirror.example/ds-bot/', deps, translate), true)
  assert.equal(mirrorError, null)
  assert.equal(mirror, 'https://mirror.example/ds-bot')
  assert.equal(mirrorDraft, 'https://mirror.example/ds-bot')
  assert.equal(editingMirror, false)
  assert.equal(checks, 1)
  assert.equal(savingRef.current, false)

  editingMirror = true
  assert.equal(await clearUpdateMirror(deps, translate), true)
  assert.equal(mirror, '')
  assert.equal(mirrorDraft, '')
  assert.equal(editingMirror, false)
  assert.equal(checks, 2)
  assert.equal(savingRef.current, false)

  // Storage write rejections surface an inline error and keep the editor open.
  const failingDeps = {
    ...deps,
    saveUpdateMirror: async () => { throw new Error('secure store unavailable') },
  }
  mirror = 'https://mirror.example/ds-bot'
  mirrorDraft = 'https://mirror.example/new'
  editingMirror = true
  mirrorError = null
  assert.equal(await commitUpdateMirror(mirrorDraft, failingDeps, translate), false)
  assert.equal(mirrorError, 'Could not save. Try again.')
  assert.equal(editingMirror, true)
  assert.equal(mirror, 'https://mirror.example/ds-bot')
  assert.equal(checks, 2)
  assert.equal(savingRef.current, false)

  mirrorError = null
  assert.equal(await clearUpdateMirror(failingDeps, translate), false)
  assert.equal(mirrorError, 'Could not save. Try again.')
  assert.equal(editingMirror, true)
  assert.equal(mirror, 'https://mirror.example/ds-bot')
  assert.equal(checks, 2)
  assert.equal(savingRef.current, false)
  assert.deepEqual(savingStates, [true, false, true, false, true, false, true, false, true, false])
})
