// Built-in Douyin connector powered by headless Doubao CLI (`doubao -p`).
// Auto-installs the official `@bytedance/doubao-cli` runtime bundle when missing,
// signs in via built-in QR code (`doubao login --qr=png`), and exposes 3 read-only
// Douyin tools (`douyin_search`, `douyin_get_creator`, `douyin_get_video`).
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from '../../tools.js'
import { refreshSearchDirs } from '../../local-agents/discover.js'
import { installDoubaoCli, startDoubaoLogin } from './installer.js'
import {
  DEFAULT_QUERY_TIMEOUT_MS,
  buildGetCreatorQuery,
  buildGetVideoQuery,
  buildSearchQuery,
  probeDoubaoCli,
  runDoubaoHeadless,
  runDoubaoLogout,
  validateCommandPath,
} from './runner.js'

const MAX_CONCURRENT_QUERIES = 3

export const DOUYIN_TOOL_NAMES = [
  'douyin_search',
  'douyin_get_creator',
  'douyin_get_video',
]

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOrEmpty(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function formatSearch(data, meta) {
  const safe = isObject(data) ? data : {}
  const lines = []
  const summary = stringOrEmpty(safe.summary)
  if (summary) lines.push(summary)
  const videos = Array.isArray(safe.videos) ? safe.videos.filter(isObject) : []
  if (videos.length > 0) {
    lines.push('')
    for (const item of videos) {
      const title = stringOrEmpty(item.title) || stringOrEmpty(item.description) || 'Untitled video'
      const author = stringOrEmpty(item.author)
      const douyinId = stringOrEmpty(item.douyin_id)
      const who = author && douyinId && author !== douyinId
        ? `${author} (${douyinId})`
        : (author || douyinId)
      const head = [title, who, stringOrEmpty(item.date)].filter(Boolean).join(' · ')
      const desc = stringOrEmpty(item.description)
      const body = desc && desc !== title ? `\n  ${desc.replace(/\s+/g, ' ')}` : ''
      const tail = [stringOrEmpty(item.metrics), stringOrEmpty(item.url)].filter(Boolean).join(' | ')
      lines.push(`- ${head}${body}${tail ? `\n  ${tail}` : ''}`)
    }
  } else if (!summary) {
    lines.push(`No matching public Douyin content found for "${meta?.query || meta?.author || ''}".`)
  }
  const citations = Array.isArray(safe.citations) ? safe.citations.map(stringOrEmpty).filter(Boolean) : []
  if (citations.length > 0 && videos.length === 0) {
    lines.push('', 'Sources:', ...citations.map(url => `- ${url}`))
  }
  return lines.join('\n').trim()
}

function formatCreator(data, meta) {
  const safe = isObject(data) ? data : {}
  const name = stringOrEmpty(safe.name)
  const douyinId = stringOrEmpty(safe.douyin_id)
  const title = name && douyinId && name !== douyinId
    ? `${name} (${douyinId})`
    : (name || douyinId || meta?.creator || 'Douyin Creator')
  const lines = [title]
  const url = stringOrEmpty(safe.url)
  if (url) lines.push(`URL: ${url}`)
  const bio = stringOrEmpty(safe.bio)
  if (bio) lines.push(`Bio: ${bio}`)
  const stats = [
    stringOrEmpty(safe.followers) ? `Followers: ${stringOrEmpty(safe.followers)}` : '',
    stringOrEmpty(safe.likes) ? `Likes: ${stringOrEmpty(safe.likes)}` : '',
  ].filter(Boolean)
  if (stats.length > 0) lines.push(stats.join(' · '))
  const summary = stringOrEmpty(safe.summary)
  if (summary) lines.push('', summary)
  const videos = Array.isArray(safe.recent_videos) ? safe.recent_videos.filter(isObject) : []
  if (videos.length > 0) {
    lines.push('', 'Recent videos:')
    for (const item of videos) {
      const vTitle = stringOrEmpty(item.title) || stringOrEmpty(item.description) || 'Untitled video'
      const desc = stringOrEmpty(item.description)
      const body = desc && desc !== vTitle ? ` — ${desc.replace(/\s+/g, ' ')}` : ''
      const metaParts = [stringOrEmpty(item.date), stringOrEmpty(item.metrics), stringOrEmpty(item.url)].filter(Boolean).join(' | ')
      lines.push(`- ${vTitle}${body}${metaParts ? `\n  ${metaParts}` : ''}`)
    }
  }
  const citations = Array.isArray(safe.citations) ? safe.citations.map(stringOrEmpty).filter(Boolean) : []
  if (citations.length > 0 && videos.length === 0) {
    lines.push('', 'Sources:', ...citations.map(u => `- ${u}`))
  }
  return lines.join('\n').trim()
}

function formatVideo(data, meta) {
  const safe = isObject(data) ? data : {}
  const lines = []
  const title = stringOrEmpty(safe.title)
  if (title) lines.push(title)
  const author = stringOrEmpty(safe.author)
  const douyinId = stringOrEmpty(safe.douyin_id)
  const who = author && douyinId && author !== douyinId ? `${author} (${douyinId})` : (author || douyinId)
  if (who) lines.push(`Creator: ${who}`)
  const url = stringOrEmpty(safe.url) || meta?.url || ''
  if (url) lines.push(`URL: ${url}`)
  const stats = [stringOrEmpty(safe.date), stringOrEmpty(safe.metrics)].filter(Boolean)
  if (stats.length > 0) lines.push(stats.join(' · '))
  const desc = stringOrEmpty(safe.description)
  if (desc && desc !== title) lines.push('', desc)
  const summary = stringOrEmpty(safe.summary)
  if (summary && summary !== desc) lines.push('', summary)
  const comments = Array.isArray(safe.comments) ? safe.comments.filter(isObject) : []
  if (comments.length > 0) {
    lines.push('', 'Comments:')
    comments.forEach((comment, index) => {
      const whoComment = stringOrEmpty(comment.author) || `#${index + 1}`
      const text = String(comment.text ?? '').replace(/\s+/g, ' ').trim()
      const tail = [stringOrEmpty(comment.likes), stringOrEmpty(comment.date)].filter(Boolean).join(' · ')
      lines.push(`${index + 1}. ${whoComment}: ${text}${tail ? ` (${tail})` : ''}`)
    })
  }
  const citations = Array.isArray(safe.citations) ? safe.citations.map(stringOrEmpty).filter(Boolean) : []
  if (citations.length > 0 && !url) {
    lines.push('', 'Sources:', ...citations.map(u => `- ${u}`))
  }
  return lines.join('\n').trim()
}

export function install(rt, host) {
  const { state } = rt
  const config = rt.config?.douyinConnector ?? {}
  const managedDir = typeof config.installDir === 'string' && config.installDir.trim() !== ''
    ? config.installDir.trim()
    : (typeof rt.home === 'string' && rt.home !== ''
        ? join(rt.home, 'connectors', 'douyin', 'cli')
        : undefined)
  const probeFn = config.probe ?? probeDoubaoCli
  const runFn = config.run ?? runDoubaoHeadless
  const installFn = config.install ?? installDoubaoCli
  const loginFn = config.login ?? startDoubaoLogin
  const logoutFn = config.logout ?? runDoubaoLogout
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : DEFAULT_QUERY_TIMEOUT_MS
  const maxConcurrent = Number.isInteger(config.maxConcurrent) && config.maxConcurrent > 0
    ? config.maxConcurrent
    : MAX_CONCURRENT_QUERIES

  let disposed = false
  let lifecycleEpoch = 0
  let probeEpoch = 0
  let setupEpoch = 0
  let disposeController = new AbortController()
  let lastProbe = null
  let probeInFlight = null
  let activeSetup = null
  let setupError = null
  let activeQueries = 0
  const waiters = []
  const activeRuns = new Set()
  const mountedTools = new Set()

  const saved = () => state.connectors?.douyin
  const isEnabled = () => saved()?.enabled === true
  const commandOf = () => {
    const raw = saved()?.command
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
  }

  const abortSetup = () => {
    setupEpoch += 1
    const current = activeSetup
    activeSetup = null
    if (current) {
      try { current.cancelLogin?.() } catch {}
      try { current.controller?.abort(new Error('Douyin connector setup was canceled.')) } catch {}
    }
  }

  const track = (promise) => {
    const p = Promise.resolve(promise)
    activeRuns.add(p)
    const done = () => activeRuns.delete(p)
    p.then(done, done)
    return p
  }

  async function acquireSlot(signal) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Douyin query was canceled.'), { code: 'douyin/aborted' })
    }
    if (activeQueries < maxConcurrent) {
      activeQueries += 1
      return
    }
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        const idx = waiters.indexOf(entry)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(Object.assign(new Error('Douyin query was canceled.'), { code: 'douyin/aborted' }))
      }
      const entry = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort)
          activeQueries += 1
          resolve()
        },
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      waiters.push(entry)
    })
  }

  function releaseSlot() {
    activeQueries = Math.max(0, activeQueries - 1)
    const next = waiters.shift()
    if (next) next.resolve()
  }

  async function refreshProbe({ force = false } = {}) {
    if (disposed) return lastProbe
    if (!force && probeInFlight) return probeInFlight
    const myLifecycle = lifecycleEpoch
    const myProbe = ++probeEpoch
    const myCommand = commandOf()
    const signal = disposeController.signal
    const task = (async () => {
      let next
      try {
        next = await track(probeFn({ command: myCommand, managedDir, signal }))
      } catch (error) {
        if (error?.code === 'douyin/aborted' || signal.aborted || disposed) return lastProbe
        throw error
      }
      if (!disposed && !signal.aborted && myLifecycle === lifecycleEpoch && myProbe === probeEpoch) {
        lastProbe = { ...next, command: myCommand, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
      }
      return lastProbe
    })().finally(() => {
      if (probeInFlight === task) probeInFlight = null
    })
    probeInFlight = task
    return task
  }

  function currentState() {
    if (activeSetup !== null) return { state: 'connecting' }
    if (!isEnabled()) {
      if (setupError !== null) return { state: 'error', error: setupError }
      return { state: 'off' }
    }
    if (lastProbe === null) return { state: 'connecting' }
    if (!lastProbe.installed) {
      return {
        state: 'error',
        error: lastProbe.error || 'Doubao CLI is not installed.',
      }
    }
    if (!lastProbe.signedIn) {
      return {
        state: 'needs-sign-in',
        error: lastProbe.error || 'Doubao CLI is not signed in.',
      }
    }
    return { state: 'ready' }
  }

  const isReady = () => currentState().state === 'ready'

  const captureWriteLease = (context) => {
    const lease = rt.teamWriteLease?.()
    assertWriteLease(lease, context)
    return lease
  }

  const assertWriteLease = (lease, context) => {
    if (typeof rt.assertTeamWriteLease === 'function') {
      rt.assertTeamWriteLease(lease, context)
      return
    }
    const ro = rt.readOnly?.()
    if (ro !== undefined) throw new Error(ro)
  }

  async function commitDouyinState(computeNext, { lease, context = 'douyin' } = {}) {
    const activeLease = lease ?? captureWriteLease(context)
    assertWriteLease(activeLease, context)
    let committed = false
    const apply = () => {
      const nextValue = computeNext(state.connectors?.douyin)
      if (nextValue === undefined) {
        if (state.connectors && Object.hasOwn(state.connectors, 'douyin')) {
          const copy = { ...state.connectors }
          delete copy.douyin
          state.connectors = copy
        }
      } else {
        state.connectors = { ...state.connectors, douyin: nextValue }
      }
    }
    const stage = () => {
      const hadConnectors = state.connectors !== undefined
      const hadDouyin = Boolean(state.connectors && Object.hasOwn(state.connectors, 'douyin'))
      const prevDouyin = hadDouyin ? state.connectors.douyin : undefined
      apply()
      return () => {
        if (!hadConnectors) {
          state.connectors = undefined
        } else if (!hadDouyin) {
          const copy = { ...state.connectors }
          delete copy.douyin
          state.connectors = copy
        } else {
          state.connectors = { ...state.connectors, douyin: prevDouyin }
        }
      }
    }
    await rt.save({
      required: true,
      ...(activeLease !== undefined ? { lease: activeLease } : {}),
      stage,
      commit: () => {
        apply()
        committed = true
      },
    })
    if (!committed) apply()
  }

  async function savePatch(patch, { lease, context = 'douyin' } = {}) {
    await commitDouyinState((current) => {
      const next = { ...current, ...patch }
      for (const [k, v] of Object.entries(next)) {
        if (v === undefined) delete next[k]
      }
      return next
    }, { lease, context })
  }

  function validateSettings(body = {}) {
    const patch = {}
    if (Object.hasOwn(body, 'command')) patch.command = validateCommandPath(body.command)
    if (Array.isArray(body.offFor)) {
      patch.offFor = [...new Set(body.offFor.filter(id => rt.botOf(id) !== undefined))]
    }
    return patch
  }

  async function runQuery({ prompt, format, meta, exec }) {
    if (disposed || !isEnabled()) {
      throw new Error('Douyin connector is not connected. Enable it in Settings → Connectors → Douyin.')
    }
    const agentId = exec?.agent?.id
    const bot = rt.botOf(rt.selfOf(agentId))
    if (bot === undefined) {
      throw new Error('Only Bots on the team can use Douyin tools.')
    }
    if (host.offFor('douyin').includes(bot.id)) {
      throw new Error('Douyin is turned off for this Bot. The user can turn it on in Bot settings.')
    }
    if (lastProbe === null || lastProbe.command !== commandOf()) {
      await refreshProbe({ force: false })
    }
    const probe = lastProbe
    if (!probe?.installed || !probe.executable) {
      throw new Error(probe?.error || 'Doubao CLI is not installed. Reconnect Douyin in Settings → Connectors.')
    }
    if (!probe.signedIn) {
      throw new Error(probe.error || 'Doubao CLI is not signed in. Scan the QR code in Settings → Connectors → Douyin.')
    }

    const myLifecycle = lifecycleEpoch
    const signal = exec?.signal
      ? AbortSignal.any([exec.signal, disposeController.signal])
      : disposeController.signal

    await acquireSlot(signal)
    try {
      if (disposed || signal.aborted || myLifecycle !== lifecycleEpoch) {
        throw Object.assign(new Error('Douyin query was canceled.'), { code: 'douyin/aborted' })
      }
      if (!isEnabled()) {
        throw new Error('Douyin connector is not connected. Enable it in Settings → Connectors → Douyin.')
      }
      if (host.offFor('douyin').includes(bot.id)) {
        throw new Error('Douyin is turned off for this Bot. The user can turn it on in Bot settings.')
      }
      if (!lastProbe?.installed || !lastProbe.executable || !lastProbe.signedIn || lastProbe.command !== commandOf()) {
        throw new Error(lastProbe?.error || 'Doubao CLI is not ready. Try again in Settings → Connectors → Douyin.')
      }
      const result = await track(runFn({
        executable: lastProbe.executable,
        prompt,
        timeoutMs,
        signal,
      }))
      return format(result.data, meta)
    } catch (error) {
      if (error?.code === 'douyin/needs-sign-in' && !disposed && myLifecycle === lifecycleEpoch && isEnabled()) {
        lastProbe = {
          ...(lastProbe ?? {}),
          installed: true,
          signedIn: false,
          error: error.message,
          checkedAt: Date.now(),
        }
        syncTools()
        rt.notifyLive?.()
      }
      throw error
    } finally {
      releaseSlot()
    }
  }

  const toolEntries = [
    {
      name: 'douyin_search',
      tool: defineTool({
        name: 'douyin_search',
        description: 'Search public Douyin (抖音) videos, topics, and trending content via Doubao CLI. Returns grounded summaries, video items, and Douyin URLs.',
        parameters: {
          query: { type: 'string', description: 'Search keywords, topic, or hashtag on Douyin.' },
          author: { type: 'string', description: 'Optional Douyin creator nickname or Douyin ID (抖音号) to filter by.' },
          sort: { type: 'string', enum: ['relevance', 'latest', 'popular'], description: 'Sort preference: relevance (default), latest, or popular.' },
          time_range: { type: 'string', enum: ['day', 'week', 'month', 'year', 'all'], description: 'Optional recency filter: day, week, month, year, or all.' },
          limit: { type: 'number', description: 'Maximum number of videos to return (1-30, default 10).' },
        },
        output,
        async execute(args, exec) {
          const built = buildSearchQuery({
            query: args?.query,
            author: args?.author,
            sort: args?.sort,
            timeRange: args?.time_range,
            limit: args?.limit,
          })
          return runQuery({
            prompt: built.prompt,
            format: formatSearch,
            meta: built.meta,
            exec,
          })
        },
      }),
    },
    {
      name: 'douyin_get_creator',
      tool: defineTool({
        name: 'douyin_get_creator',
        description: 'Look up a public Douyin (抖音) creator profile, follower stats, and optional recent public videos via Doubao CLI.',
        parameters: {
          creator: { type: 'string', required: true, description: 'Douyin creator nickname, Douyin ID (抖音号), or douyin.com profile URL.' },
          include_recent_videos: { type: 'boolean', description: 'Include recent public videos (default true).' },
          limit: { type: 'number', description: 'Number of recent videos to include (1-20, default 5).' },
        },
        output,
        async execute(args, exec) {
          const built = buildGetCreatorQuery({
            creator: args?.creator,
            includeRecentVideos: args?.include_recent_videos !== false,
            limit: args?.limit ?? 5,
          })
          return runQuery({
            prompt: built.prompt,
            format: formatCreator,
            meta: built.meta,
            exec,
          })
        },
      }),
    },
    {
      name: 'douyin_get_video',
      tool: defineTool({
        name: 'douyin_get_video',
        description: 'Fetch details, summary, and public comments for a specific Douyin (抖音) video by URL or numeric video ID via Doubao CLI.',
        parameters: {
          video: { type: 'string', required: true, description: 'Douyin video URL (douyin.com/video/..., v.douyin.com/...) or numeric video ID.' },
          include_comments: { type: 'boolean', description: 'Include notable public comments (default true).' },
          max_comments: { type: 'number', description: 'Maximum comments to return (1-30, default 10).' },
        },
        output,
        async execute(args, exec) {
          const built = buildGetVideoQuery({
            video: args?.video,
            includeComments: args?.include_comments !== false,
            maxComments: args?.max_comments ?? 10,
          })
          return runQuery({
            prompt: built.prompt,
            format: formatVideo,
            meta: built.meta,
            exec,
          })
        },
      }),
    },
  ]

  function syncTools() {
    const want = !disposed && isReady()
    let changed = false
    for (const entry of toolEntries) {
      const mounted = mountedTools.has(entry.name)
      if (want && !mounted) {
        rt.addTeamTool?.(entry.tool)
        mountedTools.add(entry.name)
        changed = true
      } else if (!want && mounted) {
        rt.removeTeamTool?.(entry.name)
        mountedTools.delete(entry.name)
        changed = true
      }
    }
    if (changed) rt.reapplyToolMasks?.()
  }

  function activeToolNames() {
    return [...mountedTools]
  }

  function rowFor(entry) {
    const { state: st, error } = currentState()
    const setup = activeSetup
      ? {
          phase: activeSetup.phase,
          cliName: 'Doubao CLI',
          ...(activeSetup.version ? { version: activeSetup.version } : {}),
          ...(typeof activeSetup.progress === 'number' ? { progress: activeSetup.progress } : {}),
          ...(typeof activeSetup.downloadedBytes === 'number' ? { downloadedBytes: activeSetup.downloadedBytes } : {}),
          ...(typeof activeSetup.totalBytes === 'number' ? { totalBytes: activeSetup.totalBytes } : {}),
        }
      : null
    const account = lastProbe?.account ?? saved()?.account ?? (st === 'ready' ? 'Doubao CLI' : null)
    return {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      about: entry.about,
      auth: entry.auth,
      bridged: true,
      mode: 'cli',
      state: st,
      ...(error !== undefined ? { error } : {}),
      account,
      offFor: saved()?.offFor ?? [],
      tools: mountedTools.size,
      cli: {
        name: 'Doubao CLI',
        command: commandOf() ?? '',
        installed: lastProbe?.installed ?? null,
        version: lastProbe?.version ?? null,
        signedIn: lastProbe?.signedIn ?? null,
        managed: lastProbe?.managed ?? false,
        ...(setup ? { setup } : {}),
      },
      ...(activeSetup?.pending ? { pending: activeSetup.pending } : {}),
    }
  }

  async function finishConnected({ probe, settings, nextCommand, myLifecycle, clearSetupId = null, lease }) {
    if (disposed || myLifecycle !== lifecycleEpoch) return
    if (clearSetupId !== null && activeSetup?.id !== clearSetupId) return
    const prevProbe = lastProbe
    lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
    setupError = null
    try {
      await savePatch({
        ...settings,
        command: nextCommand,
        account: probe.account || 'Doubao CLI',
        enabled: true,
        connectedAt: Date.now(),
      }, { lease, context: 'douyin-connect' })
    } catch (error) {
      lastProbe = prevProbe
      if (clearSetupId !== null && activeSetup?.id === clearSetupId) {
        activeSetup = null
      }
      syncTools()
      rt.notifyLive?.()
      throw error
    }
    if (disposed || myLifecycle !== lifecycleEpoch) return
    if (clearSetupId !== null && activeSetup?.id === clearSetupId) {
      activeSetup = null
    }
    syncTools()
    rt.notifyLive?.()
    if (!disposed && isReady() && rt.readOnly?.() === undefined) {
      await host.settleRequests?.('douyin')
    }
  }

  async function beginQrLogin({ executable, version, settings, nextCommand, setupId, controller, myLifecycle, lease }) {
    const combined = AbortSignal.any([disposeController.signal, controller.signal])
    activeSetup = {
      id: setupId,
      kind: 'signing-in',
      phase: 'signing-in',
      version: version ?? null,
      progress: null,
      downloadedBytes: 0,
      totalBytes: null,
      controller,
      cancelLogin: null,
      pending: null,
    }
    rt.notifyLive?.()

    let login
    try {
      login = await track(loginFn({
        executable,
        signal: combined,
        onQrUpdate: (qrDataUrl) => {
          if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
          activeSetup = {
            ...activeSetup,
            pending: { kind: 'qr', qrDataUrl },
          }
          rt.notifyLive?.()
        },
      }))
    } catch (error) {
      if (activeSetup?.id === setupId) activeSetup = null
      rt.notifyLive?.()
      throw error
    }

    if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) {
      try { login.cancel?.() } catch {}
      return
    }

    if (login.alreadySignedIn === true) {
      const fresh = await track(probeFn({ command: nextCommand, managedDir, signal: combined }))
      if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
      if (fresh.installed && fresh.signedIn) {
        await finishConnected({ probe: fresh, settings, nextCommand, myLifecycle, clearSetupId: setupId, lease })
      } else {
        activeSetup = null
        lastProbe = { ...fresh, command: nextCommand, checkedAt: Date.now() }
        setupError = fresh.error || 'Doubao CLI sign-in did not complete. Try again.'
        syncTools()
        rt.notifyLive?.()
      }
      return
    }

    activeSetup = {
      id: setupId,
      kind: 'signing-in',
      phase: 'signing-in',
      version: version ?? null,
      progress: null,
      downloadedBytes: 0,
      totalBytes: null,
      controller,
      cancelLogin: login.cancel,
      pending: {
        kind: 'qr',
        qrDataUrl: login.qrDataUrl,
      },
    }
    rt.notifyLive?.()

    void track((async () => {
      const outcome = await login.done
      if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
      if (outcome?.canceled) {
        activeSetup = null
        rt.notifyLive?.()
        return
      }
      if (!outcome?.ok) {
        activeSetup = null
        const detail = String(outcome?.stderr ?? '').trim().split('\n').filter(Boolean).pop()
        setupError = detail || 'Doubao CLI sign-in failed. Try again.'
        rt.notifyLive?.()
        return
      }
      let postProbe
      try {
        postProbe = await probeFn({ command: nextCommand, managedDir, signal: disposeController.signal })
      } catch (error) {
        if (activeSetup?.id === setupId) activeSetup = null
        if (!disposed && myLifecycle === lifecycleEpoch) {
          setupError = error?.message || 'Doubao CLI sign-in verification failed.'
          rt.notifyLive?.()
        }
        return
      }
      if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
      if (postProbe.installed && postProbe.signedIn) {
        await finishConnected({ probe: postProbe, settings, nextCommand, myLifecycle, clearSetupId: setupId, lease })
      } else {
        activeSetup = null
        lastProbe = { ...postProbe, command: nextCommand, checkedAt: Date.now() }
        setupError = postProbe.error || 'Doubao CLI sign-in did not complete. Try again.'
        syncTools()
        rt.notifyLive?.()
      }
    })().catch((error) => {
      if (activeSetup?.id === setupId) activeSetup = null
      if (!disposed && myLifecycle === lifecycleEpoch) {
        setupError = error?.message || 'Doubao CLI sign-in failed.'
        rt.notifyLive?.()
      }
    }))
  }

  async function connect(body = {}) {
    const lease = captureWriteLease('douyin-connect')
    const settings = validateSettings(body)
    const wantsManagedInstall = body.install === true
    if (wantsManagedInstall) settings.command = undefined
    if (activeSetup !== null) return
    setupError = null
    probeEpoch += 1
    probeInFlight = null
    const prevCommand = commandOf()
    const wasEnabled = isEnabled()
    const nextCommand = Object.hasOwn(settings, 'command') ? settings.command : prevCommand
    const myLifecycle = lifecycleEpoch

    // Reserve activeSetup synchronously BEFORE probing so concurrent connect()
    // calls deduplicate cleanly and cancel() during probe aborts this attempt.
    const setupId = ++setupEpoch
    const controller = new AbortController()
    const combined = AbortSignal.any([disposeController.signal, controller.signal])
    activeSetup = {
      id: setupId,
      kind: 'probing',
      phase: 'probing',
      version: null,
      progress: null,
      downloadedBytes: 0,
      totalBytes: null,
      controller,
      cancelLogin: null,
      pending: null,
    }
    rt.notifyLive?.()

    let probe
    try {
      probe = await track(probeFn({ command: nextCommand, managedDir, signal: combined }))
    } catch (error) {
      if (activeSetup?.id === setupId) activeSetup = null
      rt.notifyLive?.()
      if (combined.aborted || error?.code === 'douyin/aborted') return
      throw error
    }
    if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) {
      if (activeSetup?.id === setupId) activeSetup = null
      rt.notifyLive?.()
      return
    }
    const shouldWriteProbeOnFailure = !wasEnabled || nextCommand === prevCommand

    if (probe.installed && probe.signedIn) {
      await finishConnected({ probe, settings, nextCommand, myLifecycle, clearSetupId: setupId, lease })
      return
    }

    if (probe.installed && !probe.signedIn) {
      if (shouldWriteProbeOnFailure) {
        lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
        syncTools()
      }
      await beginQrLogin({
        executable: probe.executable,
        version: probe.version,
        settings,
        nextCommand,
        setupId,
        controller,
        myLifecycle,
        lease,
      })
      return
    }

    if (nextCommand !== undefined && !wantsManagedInstall) {
      if (activeSetup?.id === setupId) activeSetup = null
      if (shouldWriteProbeOnFailure) {
        lastProbe = { ...probe, command: nextCommand, checkedAt: Date.now() }
        syncTools()
        rt.notifyLive?.()
      }
      throw new Error(probe.error || `Doubao CLI (${nextCommand}) was not found.`)
    }

    if (wantsManagedInstall && prevCommand !== undefined) {
      try {
        await savePatch({ command: undefined }, { lease, context: 'douyin-connect' })
      } catch (error) {
        if (activeSetup?.id === setupId) activeSetup = null
        rt.notifyLive?.()
        throw error
      }
    }
    if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) {
      if (activeSetup?.id === setupId) activeSetup = null
      rt.notifyLive?.()
      return
    }

    activeSetup = {
      id: setupId,
      kind: 'installing',
      phase: 'downloading',
      version: null,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: null,
      controller,
      cancelLogin: null,
      pending: null,
    }
    rt.notifyLive?.()

    void track((async () => {
      try {
        const installed = await installFn({
          installDir: managedDir,
          assertWritable: () => assertWriteLease(lease, 'douyin-cli-install'),
          signal: combined,
          onProgress: (info) => {
            if (disposed || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
            activeSetup = {
              ...activeSetup,
              phase: info?.phase ?? activeSetup.phase,
              version: info?.version ?? activeSetup.version,
              progress: typeof info?.percent === 'number' ? info.percent : activeSetup.progress,
              downloadedBytes: info?.downloadedBytes ?? activeSetup.downloadedBytes,
              totalBytes: info?.totalBytes ?? activeSetup.totalBytes,
            }
            rt.notifyLive?.()
          },
        })
        if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
        if (probeFn === probeDoubaoCli) {
          await refreshSearchDirs({ force: true }).catch(() => {})
        }
        let postProbe = await probeFn({ command: undefined, managedDir, signal: combined })
        if (!postProbe?.installed && installed?.executable) {
          postProbe = await probeFn({ command: installed.executable, managedDir, signal: combined })
        }
        if (disposed || combined.aborted || myLifecycle !== lifecycleEpoch || activeSetup?.id !== setupId) return
        lastProbe = { ...postProbe, command: undefined, checkedAt: Date.now() }
        if (!postProbe.installed) {
          activeSetup = null
          setupError = postProbe.error || 'Doubao CLI installed, but could not be verified.'
          syncTools()
          rt.notifyLive?.()
          return
        }
        if (postProbe.signedIn) {
          await finishConnected({ probe: postProbe, settings, nextCommand: undefined, myLifecycle, clearSetupId: setupId, lease })
          return
        }
        await beginQrLogin({
          executable: postProbe.executable,
          version: postProbe.version ?? installed?.version,
          settings,
          nextCommand: undefined,
          setupId,
          controller,
          myLifecycle,
          lease,
        })
      } catch (error) {
        if (activeSetup?.id === setupId) activeSetup = null
        if (!disposed && !combined.aborted && error?.code !== 'douyin/aborted' && myLifecycle === lifecycleEpoch) {
          setupError = error?.message || 'Could not install Doubao CLI.'
          rt.notifyLive?.()
        }
      }
    })())
  }

  async function cancel() {
    abortSetup()
    setupError = null
    rt.notifyLive?.()
  }

  async function disconnect(body = {}) {
    const lease = captureWriteLease('douyin-disconnect')
    const priorExecutable = lastProbe?.executable ?? null
    const priorCommand = commandOf()

    // Always enqueue the disable transaction on the store's save queue — even
    // if `state.connectors.douyin` is currently undefined — so a concurrent
    // queued first-connect write can never commit `enabled: true` after us.
    await commitDouyinState((current) => {
      if (current === undefined) return undefined
      const kept = {}
      if (typeof current.command === 'string' && current.command.trim() !== '') kept.command = current.command.trim()
      if (Array.isArray(current.offFor) && current.offFor.length > 0) kept.offFor = [...current.offFor]
      return Object.keys(kept).length > 0 ? { ...kept, enabled: false } : undefined
    }, { lease, context: 'douyin-disconnect' })

    lifecycleEpoch += 1
    probeEpoch += 1
    abortSetup()
    setupError = null
    disposeController.abort(new Error('Douyin connector disconnected'))
    disposeController = new AbortController()
    lastProbe = null
    probeInFlight = null
    syncTools()
    rt.notifyLive?.()

    if (body?.logout === true) {
      assertWriteLease(lease, 'douyin-logout')
      let targetExe = priorExecutable
      if (!targetExe) {
        const discovered = await track(probeFn({ command: priorCommand, managedDir, signal: disposeController.signal })).catch(() => null)
        targetExe = discovered?.executable ?? null
      }
      if (targetExe) {
        // Re-verify write lease immediately before invoking CLI logout in case
        // lease ownership changed while probing for the executable.
        assertWriteLease(lease, 'douyin-logout')
        const res = await track(logoutFn({ executable: targetExe, signal: disposeController.signal }))
        if (res && res.ok === false) {
          const detail = String(res.stderr ?? res.error ?? '').trim() || `exit code ${res.code ?? 'unknown'}`
          throw new Error(`Doubao CLI sign-out failed: ${detail.slice(0, 240)}`)
        }
      }
    }
  }

  async function retry() {
    if (disposed) return
    setupError = null
    await refreshProbe({ force: true })
    if (!disposed && isReady() && rt.readOnly?.() === undefined) {
      await host.settleRequests?.('douyin')
    }
  }

  async function set(body = {}) {
    const lease = captureWriteLease('douyin-set')
    const patch = validateSettings(body)
    let commandChanged = false
    await commitDouyinState((current) => {
      const prevCmd = typeof current?.command === 'string' && current.command.trim() !== '' ? current.command.trim() : undefined
      const next = { ...current, ...patch }
      for (const [k, v] of Object.entries(next)) {
        if (v === undefined) delete next[k]
      }
      const nextCmd = typeof next.command === 'string' && next.command.trim() !== '' ? next.command.trim() : undefined
      commandChanged = Object.hasOwn(patch, 'command') && nextCmd !== prevCmd
      return next
    }, { lease, context: 'douyin-set' })
    if (commandChanged) {
      lifecycleEpoch += 1
      probeEpoch += 1
      abortSetup()
      setupError = null
      lastProbe = null
      probeInFlight = null
      syncTools()
    }
    if (commandChanged && isEnabled() && !disposed) {
      await refreshProbe({ force: true })
      if (!disposed && isReady() && rt.readOnly?.() === undefined) {
        await host.settleRequests?.('douyin')
      }
    }
    rt.reapplyToolMasks?.()
  }

  async function sync(force = false) {
    if (disposed) return
    if (!isEnabled()) {
      syncTools()
      return
    }
    if (!force && lastProbe !== null && lastProbe.command === commandOf()) {
      syncTools()
      return
    }
    await refreshProbe({ force })
    if (!disposed && isReady() && rt.readOnly?.() === undefined) {
      await host.settleRequests?.('douyin')
    }
  }

  async function dispose() {
    disposed = true
    lifecycleEpoch += 1
    probeEpoch += 1
    abortSetup()
    disposeController.abort(new Error('Douyin connector is closed'))
    for (const name of [...mountedTools]) {
      mountedTools.delete(name)
      rt.removeTeamTool?.(name)
    }
    if (activeRuns.size > 0) {
      await Promise.allSettled(activeRuns)
    }
  }

  return {
    rowFor,
    currentState,
    isEnabled,
    isReady,
    activeToolNames,
    connect,
    cancel,
    disconnect,
    retry,
    set,
    sync,
    refreshProbe,
    dispose,
    _internals: { tools: toolEntries.map(e => e.tool), getLastProbe: () => lastProbe },
  }
}
