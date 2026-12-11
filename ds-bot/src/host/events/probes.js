// Native Pull Event Probes: zero-token polling run only by the host holding `state.lock`.
// Supports:
//   - `github`: ETag 304 Not Modified zero-quota polling for PR CI status changes,
//     PR review updates, new Issues, and optional repo events.
//   - `http`: SSRF-hardened generic HTTP/HTTPS endpoint health & change probe with
//     ETag / Last-Modified 304 support and SHA-256 content diffing.
//
// Built-in guardrails:
//   - First-run baseline (never floods historical PRs/reviews/issues/content).
//   - Self-actor / ignored-actor filtering.
//   - Rate-limit backoff (429 / X-RateLimit-Remaining: 0) & auth/error auto-pause.
//   - Commit-after-intake runtime cursors stored separately under `<home>/events/runtime/`.
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileFlushedSync } from '../files.js'
import {
  assertSafeProbeUrl,
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_MAX_BODY_BYTES,
  fetchSafeProbe,
  MAX_ALLOWED_BODY_BYTES,
  readBoundedText,
} from './ssrf.js'

const PROBE_KINDS = new Set(['github', 'http'])
const GITHUB_WATCH_MODES = new Set(['pr_ci', 'pr_review', 'issues', 'events'])
const HTTP_MODES = new Set(['health', 'change', 'both'])
const HTTP_METHODS = new Set(['GET', 'HEAD'])
const MIN_INTERVAL_SEC = 15
const MAX_INTERVAL_SEC = 86_400
const DEFAULT_INTERVALS = { github: 60, http: 120 }
const MAX_CONSECUTIVE_ERRORS = 5
const DEFAULT_MAX_PRS = 10
const MAX_PRS_CAP = 30
const SEEN_CAP = 300
const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'cancelled'])
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/
const FORBIDDEN_HEADER_NAMES = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'cookie'])

const newProbeId = () => `prb_${randomBytes(4).toString('hex')}`
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const sha256 = text => createHash('sha256').update(String(text ?? '')).digest('hex')

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(rt, path, data) {
  const lease = rt.teamWriteLease?.()
  if (typeof rt.assertTeamWriteLease === 'function') {
    rt.assertTeamWriteLease(lease, `events:${path}`)
  } else {
    const ro = rt.readOnly?.()
    if (ro !== undefined) throw Object.assign(new Error(ro), { code: 'bot/read-only' })
  }
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  writeFileFlushedSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* best-effort */ }
    throw error
  }
}

function defaultRuntimeState() {
  return {
    baselined: false,
    etags: {},
    etag: null,
    lastModified: null,
    lastHash: null,
    lastHealth: null,
    lastStatus: null,
    downSince: null,
    changeSeq: 0,
    trackedPrs: {},
    prCi: {},
    seenReviewIds: [],
    seenIssueIds: [],
    seenEventIds: [],
    selfActor: null,
    backoffUntilMs: 0,
    errorCount: 0,
    lastError: null,
    lastCheckedAt: null,
    lastChangedAt: null,
    pausedReason: null,
  }
}

function normalizeCheckRunsRollup(runs) {
  const list = Array.isArray(runs) ? runs : []
  if (list.length === 0) {
    return { total: 0, passed: 0, pending: 0, failed: [], state: 'none' }
  }
  let passed = 0
  let pending = 0
  const failed = []
  for (const run of list) {
    const name = String(run?.name ?? 'check')
    const status = String(run?.status ?? '').toLowerCase()
    const conclusion = run?.conclusion === null || run?.conclusion === undefined ? '' : String(run.conclusion).toLowerCase()
    if (status !== 'completed' || conclusion === '') {
      pending += 1
    } else if (FAILING_CONCLUSIONS.has(conclusion)) {
      failed.push({
        name,
        conclusion,
        ...(typeof run?.html_url === 'string' && run.html_url !== '' ? { url: run.html_url } : {}),
      })
    } else {
      passed += 1
    }
  }
  const state = failed.length > 0 ? 'failure' : pending > 0 ? 'pending' : 'success'
  failed.sort((a, b) => a.name.localeCompare(b.name))
  return { total: list.length, passed, pending, failed, state }
}

function normalizeCommitStatusRollup(data) {
  const statuses = Array.isArray(data?.statuses) ? data.statuses : []
  const rawState = String(data?.state ?? '').toLowerCase()
  if (statuses.length === 0 && (rawState === '' || rawState === 'pending')) {
    return { total: 0, passed: 0, pending: 0, failed: [], state: 'none' }
  }
  let passed = 0
  let pending = 0
  const failed = []
  for (const st of statuses) {
    const name = String(st?.context ?? 'status')
    const s = String(st?.state ?? '').toLowerCase()
    if (s === 'failure' || s === 'error') {
      failed.push({
        name,
        conclusion: s,
        ...(typeof st?.target_url === 'string' && st.target_url !== '' ? { url: st.target_url } : {}),
      })
    } else if (s === 'pending') {
      pending += 1
    } else {
      passed += 1
    }
  }
  const state = failed.length > 0 || rawState === 'failure' || rawState === 'error'
    ? 'failure'
    : (pending > 0 || rawState === 'pending' ? 'pending' : 'success')
  failed.sort((a, b) => a.name.localeCompare(b.name))
  return { total: statuses.length, passed, pending, failed, state }
}

function computeRateLimitBackoffMs(res, nowMs) {
  const retryAfter = Number(res.headers?.get?.('retry-after'))
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.max(30_000, Math.min(3_600_000, Math.round(retryAfter * 1000)))
  }
  const resetEpochSec = Number(res.headers?.get?.('x-ratelimit-reset'))
  if (Number.isFinite(resetEpochSec) && resetEpochSec > 0) {
    const delta = resetEpochSec * 1000 - nowMs + 2_000
    if (delta > 0) return Math.max(30_000, Math.min(3_600_000, delta))
  }
  return 60_000
}

function isStatusExpected(status, expectedStatus) {
  if (Array.isArray(expectedStatus) && expectedStatus.length > 0) {
    return expectedStatus.includes(status)
  }
  return status >= 200 && status < 300
}

export function createEventProbes(rt, { onEvent, onAlert, onResume } = {}) {
  const dir = join(rt.home, 'events')
  const probesPath = join(dir, 'probes.json')
  const runtimeDir = join(dir, 'runtime')

  let probes = readJson(probesPath, [])
  if (!Array.isArray(probes)) probes = []

  const timers = new Map()
  const inFlight = new Map()
  let disposed = false

  const writes = () => rt.readOnly?.() === undefined
  const eventsCfg = () => rt.config?.events ?? {}
  const fetchImpl = () => eventsCfg().fetch
  const requestImpl = () => eventsCfg().request
  const lookupImpl = () => eventsCfg().lookup
  const allowLoopbackHttp = () => eventsCfg().allowLoopbackHttp === true
  const fetchTimeoutMs = () => {
    const raw = Number(eventsCfg().fetchTimeoutMs)
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_FETCH_TIMEOUT_MS
  }
  const scrub = text => String(rt.redactSecrets?.(String(text ?? '')) ?? text ?? '')

  const saveProbes = () => {
    if (writes()) writeJsonAtomic(rt, probesPath, probes)
  }
  const runtimePath = id => join(runtimeDir, `${id}.json`)
  const readRuntime = id => ({ ...defaultRuntimeState(), ...readJson(runtimePath(id), {}) })
  const saveRuntime = (id, data) => {
    if (writes()) writeJsonAtomic(rt, runtimePath(id), data)
  }

  const reloadIfReadOnly = () => {
    if (!writes()) {
      const loaded = readJson(probesPath, [])
      if (Array.isArray(loaded)) probes = loaded
    }
  }

  const isProbePrivate = probe => probe?.target?.kind === 'bot' && rt.botOf(probe.target.botId)?.private === true

  function validateTarget(target) {
    if (target === undefined || target === null) return null
    if (typeof target !== 'object') throw invalid('Probe target must be a Bot or group chat')
    if (target.kind === 'bot') {
      const botId = String(target.botId ?? '').trim()
      if (!rt.botOf(botId)) throw invalid(`Unknown Bot ${botId}`)
      return { kind: 'bot', botId }
    }
    if (target.kind === 'room' || target.kind === 'group') {
      const roomId = String(target.roomId ?? target.groupId ?? '').trim()
      if (!rt.roomOf(roomId)) throw invalid(`Unknown group chat ${roomId}`)
      return { kind: 'room', roomId }
    }
    throw invalid(`Unsupported probe target: ${target.kind}`)
  }

  function sanitizeHeaders(rawHeaders) {
    if (rawHeaders === undefined || rawHeaders === null) return {}
    if (typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
      throw invalid('Probe headers must be a key-value object')
    }
    const out = {}
    for (const [k, v] of Object.entries(rawHeaders)) {
      const key = String(k).trim()
      const lower = key.toLowerCase()
      if (!HEADER_NAME_RE.test(key) || FORBIDDEN_HEADER_NAMES.has(lower) || lower === 'authorization') {
        throw invalid(`Unsupported or restricted HTTP header "${key}" (use authSecret for credentials)`)
      }
      const val = String(v ?? '').trim()
      if (/[\r\n]/.test(val)) throw invalid(`Invalid value for HTTP header "${key}"`)
      out[key] = val.slice(0, 512)
    }
    return out
  }

  async function validateConfig(kind, rawConfig) {
    const cfg = rawConfig && typeof rawConfig === 'object' ? { ...rawConfig } : {}
    if (kind === 'github') {
      const repo = String(cfg.repo ?? '').trim()
      const [owner, name] = repo.split('/')
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || owner === '.' || owner === '..' || name === '.' || name === '..') {
        throw invalid('GitHub probe requires repo in "owner/name" format')
      }
      const rawWatch = Array.isArray(cfg.watch) && cfg.watch.length > 0 ? cfg.watch.map(String) : ['pr_ci', 'pr_review', 'issues']
      const watch = [...new Set(rawWatch.filter(item => GITHUB_WATCH_MODES.has(item)))]
      if (watch.length === 0) {
        throw invalid('GitHub probe requires at least one watch signal (pr_ci, pr_review, issues, events)')
      }
      let prNumbers = []
      if (Array.isArray(cfg.prNumbers)) {
        prNumbers = [...new Set(cfg.prNumbers.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, MAX_PRS_CAP)
      }
      const rawMaxPrs = Number(cfg.maxPrs ?? DEFAULT_MAX_PRS)
      const maxPrs = Math.max(1, Math.min(MAX_PRS_CAP, Number.isFinite(rawMaxPrs) ? Math.round(rawMaxPrs) : DEFAULT_MAX_PRS))
      const rawBase = typeof cfg.apiBase === 'string' && cfg.apiBase.trim() !== ''
        ? cfg.apiBase.trim().replace(/\/+$/, '')
        : 'https://api.github.com'
      try {
        await assertSafeProbeUrl(rawBase, {
          lookup: lookupImpl(),
          allowLoopbackHttp: allowLoopbackHttp(),
        })
      } catch (error) {
        if (error?.code === 'bot/invalid') throw error
      }
      const tokenSecret = cfg.tokenSecret === null || cfg.tokenSecret === ''
        ? ''
        : String(cfg.tokenSecret ?? 'GITHUB_TOKEN').trim().slice(0, 80)
      const ignoreActors = Array.isArray(cfg.ignoreActors)
        ? [...new Set(cfg.ignoreActors.map(a => String(a ?? '').trim().toLowerCase()).filter(Boolean))].slice(0, 50)
        : []
      return {
        repo,
        apiBase: rawBase,
        watch,
        prNumbers,
        maxPrs,
        tokenSecret,
        ignoreActors,
        ignoreSelf: cfg.ignoreSelf !== false,
        includeCommitStatus: cfg.includeCommitStatus !== false,
      }
    }
    if (kind === 'http') {
      const url = String(cfg.url ?? '').trim()
      if (url === '') throw invalid('HTTP probe requires a url')
      try {
        await assertSafeProbeUrl(url, {
          lookup: lookupImpl(),
          allowLoopbackHttp: allowLoopbackHttp(),
        })
      } catch (error) {
        if (error?.code === 'bot/invalid') throw error
      }
      const method = String(cfg.method ?? 'GET').trim().toUpperCase()
      if (!HTTP_METHODS.has(method)) throw invalid(`Unsupported HTTP probe method: ${method}`)
      const mode = String(cfg.mode ?? 'both').trim().toLowerCase()
      if (!HTTP_MODES.has(mode)) throw invalid(`Unsupported HTTP probe mode: ${mode}`)
      let expectedStatus = null
      if (cfg.expectedStatus !== undefined && cfg.expectedStatus !== null) {
        const list = Array.isArray(cfg.expectedStatus) ? cfg.expectedStatus : [cfg.expectedStatus]
        const nums = [...new Set(list.map(Number).filter(n => Number.isInteger(n) && n >= 100 && n <= 599))]
        if (nums.length === 0) throw invalid('expectedStatus must be HTTP status code(s) between 100 and 599')
        expectedStatus = nums
      }
      const headers = sanitizeHeaders(cfg.headers)
      const authSecret = typeof cfg.authSecret === 'string' && cfg.authSecret.trim() !== ''
        ? cfg.authSecret.trim().slice(0, 80)
        : ''
      const rawMaxBytes = Number(cfg.maxBodyBytes ?? eventsCfg().maxHttpBodyBytes ?? DEFAULT_MAX_BODY_BYTES)
      const maxBodyBytes = Math.max(1024, Math.min(MAX_ALLOWED_BODY_BYTES, Number.isFinite(rawMaxBytes) ? Math.round(rawMaxBytes) : DEFAULT_MAX_BODY_BYTES))
      return {
        url,
        method,
        mode,
        expectedStatus,
        headers,
        authSecret,
        maxBodyBytes,
      }
    }
    throw invalid(`Unsupported probe kind: ${kind}`)
  }

  function listProbes({ callerBotId, isUser = true } = {}) {
    reloadIfReadOnly()
    return probes
      .filter((p) => {
        if (isUser) return true
        if (isProbePrivate(p) && p.target?.botId !== callerBotId) return false
        return true
      })
      .map(p => ({ ...p, runtime: readRuntime(p.id) }))
  }

  function getProbe(id) {
    reloadIfReadOnly()
    const probe = probes.find(p => p.id === id)
    return probe ? { ...probe, runtime: readRuntime(probe.id) } : undefined
  }

  async function saveProbe(input, { isUser = true, callerBotId } = {}) {
    if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
    const kind = String(input?.kind ?? '').trim()
    if (!PROBE_KINDS.has(kind)) throw invalid(`Unsupported probe kind: ${kind}`)
    const existingIdx = input?.id ? probes.findIndex(p => p.id === input.id) : -1
    const existing = existingIdx >= 0 ? probes[existingIdx] : null
    const target = validateTarget(input.target !== undefined ? input.target : existing?.target)
    if (!isUser && target?.kind === 'bot' && rt.botOf(target.botId)?.private === true) {
      throw invalid('Only the user can manage probes targeting a private Bot')
    }
    const name = String(input.name ?? existing?.name ?? '').trim().slice(0, 100)
    if (name === '') throw invalid('Give the probe a name')
    const config = await validateConfig(kind, input.config !== undefined ? input.config : existing?.config)
    const rawInterval = Number(input.intervalSec ?? existing?.intervalSec ?? DEFAULT_INTERVALS[kind])
    const intervalSec = Math.max(MIN_INTERVAL_SEC, Math.min(MAX_INTERVAL_SEC, Number.isFinite(rawInterval) ? Math.round(rawInterval) : DEFAULT_INTERVALS[kind]))
    const now = Date.now()
    const record = {
      id: existing?.id ?? newProbeId(),
      name,
      kind,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
      intervalSec,
      target,
      config,
      createdBy: existing?.createdBy ?? (isUser ? 'user' : callerBotId ?? 'system'),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    if (existingIdx >= 0) probes[existingIdx] = record
    else probes.push(record)
    saveProbes()
    const sourceChanged = existing !== null && (
      existing.kind !== record.kind
      || (record.kind === 'github' && (existing.config?.repo !== record.config?.repo || existing.config?.apiBase !== record.config?.apiBase))
      || (record.kind === 'http' && existing.config?.url !== record.config?.url)
    )
    if (sourceChanged) {
      saveRuntime(record.id, defaultRuntimeState())
    } else if (existing && !existing.enabled && record.enabled) {
      const rtState = readRuntime(record.id)
      rtState.errorCount = 0
      rtState.lastError = null
      rtState.pausedReason = null
      rtState.backoffUntilMs = 0
      saveRuntime(record.id, rtState)
      onResume?.(record.id)
    }
    reschedule(record)
    return { ...record, runtime: readRuntime(record.id) }
  }

  function toggleProbe(id, enabled) {
    if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
    const probe = probes.find(p => p.id === id)
    if (!probe) throw invalid('Unknown probe')
    probe.enabled = Boolean(enabled)
    probe.updatedAt = Date.now()
    saveProbes()
    if (probe.enabled) {
      const rtState = readRuntime(id)
      rtState.errorCount = 0
      rtState.lastError = null
      rtState.pausedReason = null
      rtState.backoffUntilMs = 0
      saveRuntime(id, rtState)
      onResume?.(probe.id)
    }
    reschedule(probe)
    return { ...probe, runtime: readRuntime(id) }
  }

  function deleteProbe(id) {
    if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
    const idx = probes.findIndex(p => p.id === id)
    if (idx === -1) throw invalid('Unknown probe')
    unschedule(id)
    probes.splice(idx, 1)
    saveProbes()
    try { unlinkSync(runtimePath(id)) } catch { /* ignore */ }
    return true
  }

  // --- GitHub Pull Probe (ETag 304 zero-quota polling) ----------------------

  async function githubGetJson(url, { headers, etag, nowMs }) {
    const reqHeaders = { ...headers }
    if (typeof etag === 'string' && etag !== '') reqHeaders['If-None-Match'] = etag
    const { response: res } = await fetchSafeProbe(url, {
      method: 'GET',
      headers: reqHeaders,
      fetchImpl: fetchImpl(),
      requestImpl: requestImpl(),
      lookup: lookupImpl(),
      allowLoopbackHttp: allowLoopbackHttp(),
      timeoutMs: fetchTimeoutMs(),
    })
    if (res.status === 304) {
      await res.body?.cancel?.().catch(() => {})
      return { notModified: true, status: 304, etag: res.headers?.get?.('etag') || etag || null, data: null }
    }
    if (res.status === 429 || (res.status === 403 && res.headers?.get?.('x-ratelimit-remaining') === '0')) {
      await res.body?.cancel?.().catch(() => {})
      const backoffMs = computeRateLimitBackoffMs(res, nowMs)
      throw Object.assign(new Error(`GitHub API rate limit reached (${res.status})`), { rateLimited: true, backoffMs })
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel?.().catch(() => {})
      throw Object.assign(new Error(`GitHub authentication failed (${res.status})`), { authFailed: true })
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {})
      throw new Error(`GitHub API returned ${res.status}`)
    }
    const text = await readBoundedText(res, MAX_ALLOWED_BODY_BYTES)
    const data = JSON.parse(text)
    return {
      notModified: false,
      status: res.status,
      etag: res.headers?.get?.('etag') || etag || null,
      data,
    }
  }

  async function probeGithub(probe, rtState, nowMs) {
    const cfg = probe.config
    if (Number.isFinite(rtState.backoffUntilMs) && rtState.backoffUntilMs > nowMs) {
      return { events: [], changed: false, rateLimited: true }
    }
    await rt.loadSecrets?.()
    if (cfg.tokenSecret && rt.secretStoreStatus?.().locked === true) {
      return { events: [], changed: false, skippedLocked: true }
    }
    let token = ''
    if (cfg.tokenSecret) {
      token = String(rt.secretValue?.(cfg.tokenSecret) ?? '')
      if (token === '' && cfg.tokenSecret === 'GITHUB_TOKEN') {
        token = String(eventsCfg().githubToken ?? '')
      }
      // If user explicitly configured a non-default secret name and it is missing, fail clearly.
      if (token === '' && cfg.tokenSecret !== 'GITHUB_TOKEN') {
        throw Object.assign(new Error(`Secret "${cfg.tokenSecret}" is not configured`), { authFailed: true })
      }
    }
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ds-bot',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token !== '' ? { Authorization: `Bearer ${token}` } : {}),
    }

    const etags = { ...(rtState.etags && typeof rtState.etags === 'object' ? rtState.etags : {}) }
    const trackedPrs = { ...(rtState.trackedPrs && typeof rtState.trackedPrs === 'object' ? rtState.trackedPrs : {}) }
    const prCi = { ...(rtState.prCi && typeof rtState.prCi === 'object' ? rtState.prCi : {}) }
    const seenReviews = new Set(Array.isArray(rtState.seenReviewIds) ? rtState.seenReviewIds : [])
    const seenIssues = new Set(Array.isArray(rtState.seenIssueIds) ? rtState.seenIssueIds : [])
    const seenEvents = new Set(Array.isArray(rtState.seenEventIds) ? rtState.seenEventIds : [])
    const ignoreActors = new Set(cfg.ignoreActors ?? [])

    if (cfg.ignoreSelf !== false) {
      if (!rtState.selfActor && typeof eventsCfg().githubSelfLogin === 'string' && eventsCfg().githubSelfLogin !== '') {
        rtState.selfActor = eventsCfg().githubSelfLogin.toLowerCase()
      } else if (!rtState.selfActor && token !== '') {
        try {
          const me = await githubGetJson(`${cfg.apiBase}/user`, { headers, nowMs })
          if (typeof me.data?.login === 'string' && me.data.login !== '') {
            rtState.selfActor = me.data.login.toLowerCase()
          }
        } catch { /* best-effort self login lookup */ }
      }
      if (rtState.selfActor) ignoreActors.add(rtState.selfActor)
    }

    const watch = new Set(cfg.watch ?? ['pr_ci', 'pr_review', 'issues'])
    const emitted = []
    const activeEtagKeys = new Set()
    const isBaselined = rtState.baselined === true

    // 1. PR discovery (for `pr_ci` and/or `pr_review`)
    let activePrs = []
    if (watch.has('pr_ci') || watch.has('pr_review')) {
      if (Array.isArray(cfg.prNumbers) && cfg.prNumbers.length > 0) {
        for (const num of cfg.prNumbers) {
          const key = `pr:${num}`
          activeEtagKeys.add(key)
          const res = await githubGetJson(`${cfg.apiBase}/repos/${cfg.repo}/pulls/${num}`, {
            headers,
            etag: etags[key],
            nowMs,
          })
          if (res.etag) etags[key] = res.etag
          if (!res.notModified && res.data && typeof res.data === 'object') {
            trackedPrs[String(num)] = {
              number: Number(res.data.number ?? num),
              title: String(res.data.title ?? ''),
              state: String(res.data.state ?? 'open'),
              draft: res.data.draft === true,
              headSha: String(res.data.head?.sha ?? ''),
              url: String(res.data.html_url ?? `https://github.com/${cfg.repo}/pull/${num}`),
              author: String(res.data.user?.login ?? ''),
            }
          }
          const pr = trackedPrs[String(num)]
          if (pr && pr.state === 'open') activePrs.push(pr)
        }
      } else {
        activeEtagKeys.add('pulls')
        const res = await githubGetJson(`${cfg.apiBase}/repos/${cfg.repo}/pulls?state=open&sort=updated&direction=desc&per_page=${cfg.maxPrs}`, {
          headers,
          etag: etags.pulls,
          nowMs,
        })
        if (res.etag) etags.pulls = res.etag
        if (!res.notModified && Array.isArray(res.data)) {
          const nextTracked = {}
          for (const item of res.data.slice(0, cfg.maxPrs)) {
            const num = Number(item?.number)
            if (!Number.isSafeInteger(num) || num <= 0) continue
            nextTracked[String(num)] = {
              number: num,
              title: String(item.title ?? ''),
              state: String(item.state ?? 'open'),
              draft: item.draft === true,
              headSha: String(item.head?.sha ?? ''),
              url: String(item.html_url ?? `https://github.com/${cfg.repo}/pull/${num}`),
              author: String(item.user?.login ?? ''),
            }
          }
          for (const key of Object.keys(trackedPrs)) delete trackedPrs[key]
          Object.assign(trackedPrs, nextTracked)
        }
        activePrs = Object.values(trackedPrs).filter(pr => pr && pr.state === 'open').slice(0, cfg.maxPrs)
      }
    }

    // 2. PR CI check-runs / commit status transitions
    if (watch.has('pr_ci')) {
      for (const pr of activePrs) {
        if (!pr.headSha) continue
        const checksKey = `checks:${pr.headSha}`
        activeEtagKeys.add(checksKey)
        const checkRes = await githubGetJson(`${cfg.apiBase}/repos/${cfg.repo}/commits/${pr.headSha}/check-runs?per_page=100`, {
          headers,
          etag: etags[checksKey],
          nowMs,
        })
        if (checkRes.etag) etags[checksKey] = checkRes.etag

        let rollup = null
        if (!checkRes.notModified) {
          rollup = normalizeCheckRunsRollup(checkRes.data?.check_runs)
          if (rollup.total === 0 && cfg.includeCommitStatus !== false) {
            const statusKey = `status:${pr.headSha}`
            activeEtagKeys.add(statusKey)
            const statusRes = await githubGetJson(`${cfg.apiBase}/repos/${cfg.repo}/commits/${pr.headSha}/status`, {
              headers,
              etag: etags[statusKey],
              nowMs,
            })
            if (statusRes.etag) etags[statusKey] = statusRes.etag
            if (!statusRes.notModified) {
              rollup = normalizeCommitStatusRollup(statusRes.data)
            }
          }
        } else if (prCi[String(pr.number)]?.source === 'status' && cfg.includeCommitStatus !== false) {
          // If this SHA uses commit statuses rather than check-runs, check status ETag too.
          const statusKey = `status:${pr.headSha}`
          activeEtagKeys.add(statusKey)
          const statusRes = await githubGetJson(`${cfg.apiBase}/repos/${cfg.repo}/commits/${pr.headSha}/status`, {
            headers,
            etag: etags[statusKey],
            nowMs,
          })
          if (statusRes.etag) etags[statusKey] = statusRes.etag
          if (!statusRes.notModified) {
            rollup = normalizeCommitStatusRollup(statusRes.data)
          }
        }

        if (rollup === null || rollup.state === 'none') continue
        const failedNames = rollup.failed.map(f => f.name)
        const sig = `${pr.headSha}|${rollup.state}|${failedNames.join(',')}`
        const prev = prCi[String(pr.number)]
        const nextEntry = {
          sha: pr.headSha,
          state: rollup.state,
          failed: failedNames,
          sig,
          source: checkRes.data?.check_runs?.length > 0 ? 'check_runs' : 'status',
        }
        prCi[String(pr.number)] = nextEntry
        if (!isBaselined) continue
        if (prev?.sig === sig) continue

        rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
        const prevLabel = prev?.state ?? 'unknown'
        const failedDetails = rollup.failed.map(f => `- ${f.name}: ${f.conclusion}${f.url ? ` (${f.url})` : ''}`).join('\n')
        const bodyLines = [
          `PR: #${pr.number} ${pr.title}`,
          `Commit: ${pr.headSha.slice(0, 12)}`,
          `CI transition: ${prevLabel} -> ${rollup.state} (passed ${rollup.passed}/${rollup.total}, pending ${rollup.pending}, failed ${rollup.failed.length})`,
          ...(failedDetails !== '' ? ['', 'Failed checks:', failedDetails] : []),
        ]
        emitted.push({
          source: { kind: 'github', id: probe.id, name: probe.name, actor: pr.author || 'github-ci', actorTrusted: false },
          trust: 'external',
          threadKey: `github:${cfg.repo}#${pr.number}`,
          entityKey: `github:${cfg.repo}#${pr.number}:ci`,
          eventType: 'github.pr.ci_changed',
          dedupeKey: `github:${probe.id}:ci:${pr.number}:${sha256(sig).slice(0, 12)}:seq${rtState.changeSeq}`,
          summary: `PR #${pr.number} CI ${rollup.state} (${prevLabel} -> ${rollup.state}): ${pr.title}`,
          body: bodyLines.join('\n'),
          meta: {
            repo: cfg.repo,
            prNumber: pr.number,
            headSha: pr.headSha,
            previousState: prevLabel,
            state: rollup.state,
            failedChecks: failedNames,
            url: pr.url,
          },
        })
      }
    }

    // 3. PR review changes
    if (watch.has('pr_review')) {
      for (const pr of activePrs) {
        const revKey = `reviews:${pr.number}`
        activeEtagKeys.add(revKey)
        const revRes = await githubGetJson(`${cfg.apiBase}/repos/${cfg.repo}/pulls/${pr.number}/reviews?per_page=50`, {
          headers,
          etag: etags[revKey],
          nowMs,
        })
        if (revRes.etag) etags[revKey] = revRes.etag
        if (revRes.notModified || !Array.isArray(revRes.data)) continue
        for (const rev of revRes.data) {
          const revId = String(rev?.id ?? '')
          const state = String(rev?.state ?? '').toUpperCase()
          if (!revId || state === 'PENDING') continue
          const revKeyId = `${pr.number}:${revId}:${state}`
          if (seenReviews.has(revKeyId)) continue
          seenReviews.add(revKeyId)
          if (!isBaselined) continue
          const actor = String(rev?.user?.login ?? '')
          if (actor && ignoreActors.has(actor.toLowerCase())) continue
          emitted.push({
            source: { kind: 'github', id: probe.id, name: probe.name, actor, actorTrusted: false },
            trust: 'external',
            threadKey: `github:${cfg.repo}#${pr.number}`,
            entityKey: `github:${cfg.repo}#${pr.number}:review`,
            eventType: 'github.pr.review',
            dedupeKey: `github:${probe.id}:review:${revKeyId}`,
            summary: `${actor || 'reviewer'} submitted ${state} review on PR #${pr.number}: ${pr.title}`,
            body: String(rev?.body ?? ''),
            meta: {
              repo: cfg.repo,
              prNumber: pr.number,
              reviewId: revId,
              reviewState: state,
              url: String(rev?.html_url ?? pr.url),
            },
          })
        }
      }
    }

    // 4. New Issues
    if (watch.has('issues')) {
      activeEtagKeys.add('issues')
      const issRes = await githubGetJson(`${cfg.apiBase}/repos/${cfg.repo}/issues?state=open&sort=created&direction=desc&per_page=30`, {
        headers,
        etag: etags.issues,
        nowMs,
      })
      if (issRes.etag) etags.issues = issRes.etag
      if (!issRes.notModified && Array.isArray(issRes.data)) {
        for (const issue of [...issRes.data].reverse()) {
          if (!issue || issue.pull_request !== undefined) continue
          const issueId = String(issue.id ?? issue.number ?? '')
          if (!issueId || seenIssues.has(issueId)) continue
          seenIssues.add(issueId)
          if (!isBaselined) continue
          const actor = String(issue.user?.login ?? '')
          if (actor && ignoreActors.has(actor.toLowerCase())) continue
          const labels = Array.isArray(issue.labels)
            ? issue.labels.map(l => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
            : []
          emitted.push({
            source: { kind: 'github', id: probe.id, name: probe.name, actor, actorTrusted: false },
            trust: 'external',
            threadKey: `github:${cfg.repo}#${issue.number}`,
            entityKey: `github:${cfg.repo}#${issue.number}`,
            eventType: 'github.issue.opened',
            dedupeKey: `github:${probe.id}:issue:${issueId}`,
            summary: `${actor || 'someone'} opened Issue #${issue.number}: ${issue.title ?? ''}`,
            body: String(issue.body ?? ''),
            meta: {
              repo: cfg.repo,
              issueNumber: issue.number,
              labels,
              url: String(issue.html_url ?? `https://github.com/${cfg.repo}/issues/${issue.number}`),
            },
          })
        }
      }
    }

    // 5. Optional raw repo events stream
    if (watch.has('events')) {
      activeEtagKeys.add('events')
      const evRes = await githubGetJson(`${cfg.apiBase}/repos/${cfg.repo}/events?per_page=30`, {
        headers,
        etag: etags.events,
        nowMs,
      })
      if (evRes.etag) etags.events = evRes.etag
      if (!evRes.notModified && Array.isArray(evRes.data)) {
        for (const item of [...evRes.data].reverse()) {
          const id = String(item?.id ?? '')
          if (!id || seenEvents.has(id)) continue
          seenEvents.add(id)
          if (!isBaselined) continue
          const actor = String(item.actor?.login ?? '')
          if (actor && ignoreActors.has(actor.toLowerCase())) continue
          const num = item.payload?.pull_request?.number ?? item.payload?.issue?.number
          const title = item.payload?.pull_request?.title ?? item.payload?.issue?.title ?? item.type
          const body = item.payload?.comment?.body ?? item.payload?.review?.body ?? item.payload?.pull_request?.body ?? item.payload?.issue?.body ?? ''
          const url = item.payload?.comment?.html_url ?? item.payload?.review?.html_url ?? item.payload?.pull_request?.html_url ?? item.payload?.issue?.html_url ?? `https://github.com/${cfg.repo}`
          const threadKey = num !== undefined ? `github:${cfg.repo}#${num}` : `github:${cfg.repo}`
          emitted.push({
            source: { kind: 'github', id: probe.id, name: probe.name, actor, actorTrusted: false },
            trust: 'external',
            threadKey,
            entityKey: threadKey,
            eventType: `github.${item.type}`,
            dedupeKey: `github:${probe.id}:ev:${id}`,
            summary: `${actor || 'someone'} · ${item.type}${num !== undefined ? ` #${num}` : ''}: ${title}`,
            body: String(body ?? ''),
            meta: { repo: cfg.repo, ...(num !== undefined ? { number: num } : {}), url },
          })
        }
      }
    }

    // Prune stale ETags & closed PR CI states so runtime files stay bounded.
    const nextEtags = {}
    for (const key of activeEtagKeys) {
      if (typeof etags[key] === 'string' && etags[key] !== '') nextEtags[key] = etags[key]
    }
    const activeNumSet = new Set(activePrs.map(pr => String(pr.number)))
    const nextPrCi = {}
    for (const [k, v] of Object.entries(prCi)) {
      if (activeNumSet.has(k)) nextPrCi[k] = v
    }

    rtState.etags = nextEtags
    rtState.trackedPrs = trackedPrs
    rtState.prCi = nextPrCi
    rtState.seenReviewIds = [...seenReviews].slice(-SEEN_CAP)
    rtState.seenIssueIds = [...seenIssues].slice(-SEEN_CAP)
    rtState.seenEventIds = [...seenEvents].slice(-SEEN_CAP)
    rtState.baselined = true
    return { events: emitted, changed: emitted.length > 0 }
  }

  // --- Generic HTTP Health & Content Change Probe ---------------------------

  async function probeHttp(probe, rtState, nowMs) {
    const cfg = probe.config
    const headers = { 'User-Agent': 'ds-bot', ...cfg.headers }
    if (cfg.authSecret) {
      await rt.loadSecrets?.()
      if (rt.secretStoreStatus?.().locked === true) {
        return { events: [], changed: false, skippedLocked: true }
      }
      const secretVal = String(rt.secretValue?.(cfg.authSecret) ?? '')
      if (secretVal === '') {
        throw Object.assign(new Error(`Secret "${cfg.authSecret}" is not configured`), { authFailed: true })
      }
      headers.Authorization = `Bearer ${secretVal}`
    }
    if (rtState.etag) headers['If-None-Match'] = rtState.etag
    if (rtState.lastModified) headers['If-Modified-Since'] = rtState.lastModified

    const tracksHealth = cfg.mode === 'health' || cfg.mode === 'both'
    const tracksChange = cfg.method !== 'HEAD' && (cfg.mode === 'change' || cfg.mode === 'both')

    let res
    try {
      const fetched = await fetchSafeProbe(cfg.url, {
        method: cfg.method,
        headers,
        fetchImpl: fetchImpl(),
        requestImpl: requestImpl(),
        lookup: lookupImpl(),
        allowLoopbackHttp: allowLoopbackHttp(),
        timeoutMs: fetchTimeoutMs(),
      })
      res = fetched.response
    } catch (error) {
      if (error?.code === 'bot/invalid') throw error
      if (tracksHealth) {
        const reason = scrub(error?.message ?? String(error)).slice(0, 300)
        const emitted = []
        if (rtState.lastHealth !== 'down') {
          rtState.lastHealth = 'down'
          rtState.lastStatus = 'network_error'
          rtState.downSince = nowMs
          rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
          emitted.push({
            source: { kind: 'http', id: probe.id, name: probe.name, actor: cfg.url, actorTrusted: false },
            trust: 'external',
            threadKey: `http:${probe.id}`,
            entityKey: `http:${probe.id}:health`,
            eventType: 'http.health_down',
            dedupeKey: `http:${probe.id}:down:seq${rtState.changeSeq}`,
            summary: `Endpoint down: ${probe.name} (${reason})`,
            body: `URL: ${cfg.url}\nError: ${reason}`,
            meta: { url: cfg.url, status: 'network_error', error: reason },
          })
        }
        rtState.baselined = true
        return { events: emitted, changed: emitted.length > 0, healthDegraded: true }
      }
      throw error
    }

    const emitted = []
    if (res.status === 304) {
      await res.body?.cancel?.().catch(() => {})
      if (tracksHealth && rtState.lastHealth === 'down') {
        const downDurationSec = rtState.downSince ? Math.max(0, Math.round((nowMs - rtState.downSince) / 1000)) : undefined
        rtState.lastHealth = 'up'
        rtState.lastStatus = 304
        rtState.downSince = null
        rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
        emitted.push({
          source: { kind: 'http', id: probe.id, name: probe.name, actor: cfg.url, actorTrusted: false },
          trust: 'external',
          threadKey: `http:${probe.id}`,
          entityKey: `http:${probe.id}:health`,
          eventType: 'http.health_up',
          dedupeKey: `http:${probe.id}:up:seq${rtState.changeSeq}`,
          summary: `Endpoint recovered: ${probe.name} (304 Not Modified)`,
          body: `URL: ${cfg.url}\nStatus: 304 Not Modified${downDurationSec !== undefined ? `\nDowntime: ${downDurationSec}s` : ''}`,
          meta: { url: cfg.url, status: 304, ...(downDurationSec !== undefined ? { downDurationSec } : {}) },
        })
      } else if (tracksHealth && rtState.lastHealth === null) {
        rtState.lastHealth = 'up'
        rtState.lastStatus = 304
      }
      rtState.baselined = true
      return { events: emitted, changed: emitted.length > 0 }
    }

    const healthy = isStatusExpected(res.status, cfg.expectedStatus)
    if (!healthy) {
      await res.body?.cancel?.().catch(() => {})
      if (tracksHealth) {
        const prevHealth = rtState.lastHealth
        rtState.lastHealth = 'down'
        rtState.lastStatus = res.status
        if (prevHealth !== 'down') {
          rtState.downSince = nowMs
          rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
          emitted.push({
            source: { kind: 'http', id: probe.id, name: probe.name, actor: cfg.url, actorTrusted: false },
            trust: 'external',
            threadKey: `http:${probe.id}`,
            entityKey: `http:${probe.id}:health`,
            eventType: 'http.health_down',
            dedupeKey: `http:${probe.id}:down:seq${rtState.changeSeq}`,
            summary: `Endpoint down: ${probe.name} (HTTP ${res.status})`,
            body: `URL: ${cfg.url}\nHTTP status: ${res.status}`,
            meta: { url: cfg.url, status: res.status },
          })
        }
        rtState.baselined = true
        return { events: emitted, changed: emitted.length > 0, healthDegraded: true }
      }
      if (res.status === 401 || res.status === 403) {
        throw Object.assign(new Error(`HTTP source refused access (${res.status})`), { authFailed: true })
      }
      throw new Error(`HTTP source returned ${res.status}`)
    }

    const etag = res.headers?.get?.('etag')
    const lastMod = res.headers?.get?.('last-modified')
    if (etag) rtState.etag = etag
    if (lastMod) rtState.lastModified = lastMod

    if (tracksHealth) {
      if (rtState.lastHealth === 'down') {
        const downDurationSec = rtState.downSince ? Math.max(0, Math.round((nowMs - rtState.downSince) / 1000)) : undefined
        rtState.downSince = null
        rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
        emitted.push({
          source: { kind: 'http', id: probe.id, name: probe.name, actor: cfg.url, actorTrusted: false },
          trust: 'external',
          threadKey: `http:${probe.id}`,
          entityKey: `http:${probe.id}:health`,
          eventType: 'http.health_up',
          dedupeKey: `http:${probe.id}:up:seq${rtState.changeSeq}`,
          summary: `Endpoint recovered: ${probe.name} (HTTP ${res.status})`,
          body: `URL: ${cfg.url}\nHTTP status: ${res.status}${downDurationSec !== undefined ? `\nDowntime: ${downDurationSec}s` : ''}`,
          meta: { url: cfg.url, status: res.status, ...(downDurationSec !== undefined ? { downDurationSec } : {}) },
        })
      }
      rtState.lastHealth = 'up'
      rtState.lastStatus = res.status
    }

    if (tracksChange) {
      const text = await readBoundedText(res, cfg.maxBodyBytes)
      const hash = sha256(text)
      if (rtState.lastHash !== hash) {
        const prevHash = rtState.lastHash
        rtState.lastHash = hash
        if (rtState.baselined && prevHash !== null) {
          rtState.changeSeq = (rtState.changeSeq ?? 0) + 1
          emitted.push({
            source: { kind: 'http', id: probe.id, name: probe.name, actor: cfg.url, actorTrusted: false },
            trust: 'external',
            threadKey: `http:${probe.id}`,
            entityKey: `http:${probe.id}`,
            eventType: 'http.changed',
            dedupeKey: `http:${probe.id}:seq${rtState.changeSeq}:${hash.slice(0, 12)}`,
            summary: `Updated: ${probe.name}`,
            body: text.slice(0, 8_000),
            meta: { url: cfg.url, status: res.status, hash: hash.slice(0, 16) },
          })
        }
      }
    } else {
      await res.body?.cancel?.().catch(() => {})
    }

    rtState.baselined = true
    return { events: emitted, changed: emitted.length > 0 }
  }

  // --- Execution & Scheduling ----------------------------------------------

  async function runProbe(probeId, { nowMs = Date.now(), force = false } = {}) {
    if (disposed || !writes()) return { skipped: true, reason: 'read_only' }
    const probe = probes.find(p => p.id === probeId)
    if (!probe) throw invalid('Unknown probe')
    if (!probe.enabled && !force) return { skipped: true, reason: 'disabled' }
    if (inFlight.has(probeId)) return inFlight.get(probeId)

    const exec = (async () => {
      const current = readRuntime(probe.id)
      const candidate = structuredClone(current)
      candidate.lastCheckedAt = nowMs
      try {
        const result = probe.kind === 'github'
          ? await probeGithub(probe, candidate, nowMs)
          : await probeHttp(probe, candidate, nowMs)

        if (result.skippedLocked) {
          return { probeId: probe.id, skipped: true, reason: 'vault_locked', eventsEmitted: 0 }
        }
        if (result.rateLimited) {
          saveRuntime(probe.id, candidate)
          return { probeId: probe.id, skipped: true, reason: 'rate_limited', eventsEmitted: 0 }
        }

        const privateBotId = probe.target?.kind === 'bot' && rt.botOf(probe.target.botId)?.private === true
          ? probe.target.botId
          : undefined
        const outcomes = []
        for (const ev of result.events ?? []) {
          const accepted = await onEvent?.(ev, { probe, privateBotId, nowMs })
          outcomes.push(accepted)
        }
        candidate.errorCount = 0
        candidate.lastError = null
        candidate.backoffUntilMs = 0
        if ((result.events?.length ?? 0) > 0) candidate.lastChangedAt = nowMs
        // Commit-after-intake: persist cursors/ETags only after every emitted event was accepted.
        saveRuntime(probe.id, candidate)
        return {
          probeId: probe.id,
          changed: result.changed === true,
          eventsEmitted: result.events?.length ?? 0,
          outcomes,
        }
      } catch (error) {
        const msg = scrub(error?.message ?? String(error)).slice(0, 300)
        if (error?.rateLimited === true) {
          current.lastCheckedAt = nowMs
          current.lastError = msg
          current.backoffUntilMs = nowMs + (error.backoffMs ?? 60_000)
          saveRuntime(probe.id, current)
          return { probeId: probe.id, rateLimited: true, error: msg, eventsEmitted: 0 }
        }
        current.lastCheckedAt = nowMs
        current.errorCount = (current.errorCount ?? 0) + 1
        current.lastError = msg
        const shouldPause = error?.authFailed === true || current.errorCount >= MAX_CONSECUTIVE_ERRORS
        if (shouldPause) {
          current.pausedReason = msg
          probe.enabled = false
          probe.updatedAt = nowMs
          saveProbes()
          unschedule(probe.id)
          saveRuntime(probe.id, current)
          await onAlert?.({
            probeId: probe.id,
            probeName: probe.name,
            kind: probe.kind,
            target: probe.target,
            reason: msg,
          })
        } else {
          saveRuntime(probe.id, current)
        }
        return { probeId: probe.id, error: msg, paused: shouldPause, eventsEmitted: 0 }
      }
    })()

    inFlight.set(probeId, exec)
    try {
      return await exec
    } finally {
      if (inFlight.get(probeId) === exec) inFlight.delete(probeId)
    }
  }

  function unschedule(id) {
    const timer = timers.get(id)
    if (timer !== undefined) {
      clearInterval(timer)
      timers.delete(id)
    }
  }

  function reschedule(probe) {
    unschedule(probe.id)
    if (disposed || !writes() || !probe.enabled || eventsCfg().disableTimers === true) return
    const ms = Math.max(MIN_INTERVAL_SEC, probe.intervalSec ?? DEFAULT_INTERVALS[probe.kind] ?? 60) * 1000
    const timer = setInterval(() => {
      void runProbe(probe.id).catch(err => rt.warn?.('ds-bot: event probe %s failed: %s', probe.id, scrub(err)))
    }, ms)
    timer.unref?.()
    timers.set(probe.id, timer)
  }

  function reconcile() {
    if (disposed) return
    if (!writes()) {
      for (const id of Array.from(timers.keys())) unschedule(id)
      reloadIfReadOnly()
      return
    }
    const active = new Set()
    for (const probe of probes) {
      if (!probe.enabled) {
        unschedule(probe.id)
        continue
      }
      active.add(probe.id)
      if (!timers.has(probe.id)) reschedule(probe)
    }
    for (const id of Array.from(timers.keys())) {
      if (!active.has(id)) unschedule(id)
    }
  }

  async function dispose() {
    disposed = true
    for (const id of Array.from(timers.keys())) unschedule(id)
    await Promise.allSettled(inFlight.values())
  }

  return {
    listProbes,
    getProbe,
    saveProbe,
    toggleProbe,
    deleteProbe,
    pollNow: (id, opts) => runProbe(id, { ...opts, force: true }),
    runProbe,
    reconcile,
    dispose,
  }
}
