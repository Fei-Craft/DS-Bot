// Repository x-ray: read-only analysis endpoints for the `/api/bot` channel. A sidebar
// plugin cannot run git or reach the network, so the host reads the repositories a
// conversation is already allowed to work in and answers with the aggregated views.
// The analysis code under ./repo-analysis/ is adapted from repo-xray (MIT, see NOTICE).
import { createHash } from 'node:crypto'
import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { within } from './folders.js'
import { threadCurrentOfPart, threadOfPart } from './threads.js'
import { buildModel, buildReport, fileDetail, personDetail, search } from './repo-analysis/analyze.js'
import { buildDescs, mapView, pickDescFiles } from './repo-analysis/codemap.js'
import { buildTechStack, pickManifests } from './repo-analysis/techstack.js'
import { git, probeGit, readBlobs } from './repo-analysis/git.js'

// Building a model is the expensive step; the six read views share it.
const MODEL_TTL_MS = 10 * 60_000
const MAX_MODELS = 4
const GIT_PROBE_TTL_MS = 60_000
// Discovery bounds: one level of subdirectories under each authorized root.
const MAX_REPOS = 20
const MAX_SUBDIRS = 200
const SKIP_DIR = /^(node_modules|vendor|third_party|3rdparty|dist|build|out|target|coverage|__pycache__|Pods|bower_components)$/i
// Manifest and README blobs read for directory descriptions and the tech stack.
const BLOB_FILES_MAX = 400
const SEARCH_LIMIT_MAX = 50

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })

const foldKey = path => (process.platform === 'linux' ? path : path.toLowerCase())
// A stable opaque id for a repository root: the client sends it back, and never learns the path.
const tagOf = root => `ra-${createHash('sha256').update(foldKey(root)).digest('hex').slice(0, 16)}`

const isRepo = async (dir) => stat(join(dir, '.git')).then(() => true, () => false)

export function repoAnalysisRoutes(rt) {
  const models = new Map()
  let gitProbe

  // ---- the conversation's authorized roots (mirrors side-app.js) ------------

  async function canonicalDir(folder) {
    if (typeof folder !== 'string' || folder === '') return undefined
    return (await rt.realBeyond?.(folder).catch(() => undefined)) ?? (await rt.real?.(folder).catch(() => undefined)) ?? resolve(folder)
  }

  async function workRootOf(session) {
    // A Session's own immutable cwd is authoritative; the session folder wins when the
    // runtime can read it, which can throw where services are missing.
    let folder
    try {
      folder = rt.sessionFolder?.(session)
    } catch {
      folder = undefined
    }
    if (typeof folder !== 'string' || folder === '') folder = session?.header?.cwd
    return canonicalDir(folder)
  }

  async function allowedRootsOf(session, sessionId) {
    const roots = []
    const seen = new Set()
    const add = async (rawDir) => {
      const dir = await canonicalDir(rawDir)
      if (dir === undefined) return
      const key = foldKey(dir)
      if (seen.has(key)) return
      seen.add(key)
      roots.push(dir)
    }
    const primary = await workRootOf(session)
    if (primary !== undefined) {
      seen.add(foldKey(primary))
      roots.push(primary)
    }
    const extras = typeof sessionId === 'string' && sessionId !== '' ? (rt.extraDirsOfSession?.(sessionId) ?? []) : []
    for (const dir of extras) await add(dir)
    return roots
  }

  // Every endpoint re-proves the session is a team Bot conversation, exactly as the Side
  // App endpoints do: an unknown session is bot/not-found, a session with no folder bot/invalid.
  async function authorizeSession(rawSessionId) {
    const sessionId = String(rawSessionId ?? '')
    if (sessionId === '') throw invalid('A Session id is needed')
    const past = rt.pastOwners?.get(sessionId)
    const ownerBot = rt.chatOwners?.get(sessionId) ?? past?.botId
    if (
      rt.roomOf?.(sessionId) !== undefined || rt.groupOwners?.has(sessionId) || past?.roomId !== undefined
      || rt.taskOwners?.has(sessionId) || ownerBot === undefined
    ) throw notFound('Unknown session')
    let authorizingSession = sessionId
    if (past !== undefined) {
      const bot = rt.botOf?.(past.botId)
      if (threadOfPart(bot, sessionId)?.thread === 'task') throw notFound('Unknown session')
      authorizingSession = threadCurrentOfPart(bot, sessionId) ?? rt.chatOf?.(past.botId)
    }
    if (authorizingSession === undefined) throw notFound('Unknown session')
    const agent = await rt.resolveAgent?.(authorizingSession).catch(() => undefined)
    if (agent?.session === undefined) throw notFound('Unknown session')
    const roots = await allowedRootsOf(agent.session, authorizingSession)
    if (roots.length === 0) throw invalid('This conversation has no working folder here')
    return roots
  }

  // ---- discovery -------------------------------------------------------------

  // A root that is itself a repository, plus one level of subdirectories that hold one.
  // Every candidate is resolved and re-checked against the authorized roots, so a
  // symlinked directory cannot widen what a conversation may read.
  async function discover(roots) {
    const found = []
    const seen = new Set()
    const add = async (dir) => {
      if (found.length >= MAX_REPOS) return
      const real = await realpath(dir).catch(() => undefined)
      if (real === undefined) return
      const key = foldKey(real)
      if (seen.has(key)) return
      if (!roots.some(root => within(real, root))) return
      if (!(await isRepo(real))) return
      seen.add(key)
      found.push(real)
    }
    for (const root of roots) {
      if (found.length >= MAX_REPOS) break
      await add(root)
      let entries = []
      try {
        entries = await readdir(root, { withFileTypes: true })
      } catch {
        continue
      }
      let scanned = 0
      for (const entry of entries) {
        if (found.length >= MAX_REPOS || scanned >= MAX_SUBDIRS) break
        if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIR.test(entry.name)) continue
        scanned++
        await add(join(root, entry.name))
      }
    }
    return found
  }

  async function rootOfTag(tag, roots) {
    if (typeof tag !== 'string' || tag === '') throw invalid('A repository id is needed')
    const repos = await discover(roots)
    const root = repos.find(dir => tagOf(dir) === tag)
    if (root === undefined) throw notFound('That repository is not available in this conversation')
    return root
  }

  // ---- the model cache -------------------------------------------------------

  async function modelOf(root, signal) {
    const head = (await git(['-C', root, 'rev-parse', 'HEAD'], { signal, timeout: 20_000 })).trim()
    if (head === '') throw refused('This repository has no commits yet')
    const now = Date.now()
    const cached = models.get(root)
    if (cached !== undefined && cached.head === head && now - cached.at < MODEL_TTL_MS) {
      models.delete(root)
      models.set(root, cached)
      return cached.model
    }
    const model = await buildModel(root, { signal })
    models.delete(root)
    models.set(root, { head, at: now, model })
    while (models.size > MAX_MODELS) models.delete(models.keys().next().value)
    return model
  }

  async function blobsOf(root, files, signal) {
    const oids = [...new Set(files.map(file => file.oid))].slice(0, BLOB_FILES_MAX)
    return readBlobs(root, oids, { signal })
  }

  async function descsOf(root, model, signal) {
    if (model.descs === undefined) {
      const files = pickDescFiles(model.tree, { limit: 200 })
      model.descs = buildDescs(files, await blobsOf(root, files, signal))
    }
    return model.descs
  }

  // A plain repository-relative path, or nothing: no absolute path, no `..`, no NUL byte.
  function repoRelative(raw, { empty = false } = {}) {
    const value = typeof raw === 'string' ? raw : ''
    if (value === '') {
      if (empty) return ''
      throw invalid('A file path is needed')
    }
    const bad = () => invalid('That path is not inside the repository')
    if (value.includes('\0') || isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.startsWith('/') || value.startsWith('\\')) throw bad()
    const parts = value.split(/[\\/]/).filter(part => part !== '' && part !== '.')
    if (parts.length === 0 || parts.some(part => part === '..')) throw bad()
    return parts.join('/')
  }

  // ---- the endpoints ---------------------------------------------------------

  async function repos(body) {
    const roots = await authorizeSession(body.sessionId)
    const now = Date.now()
    if (gitProbe === undefined || now - gitProbe.at > GIT_PROBE_TTL_MS) gitProbe = { at: now, ok: await probeGit() }
    if (!gitProbe.ok) return { gitAvailable: false, repos: [] }
    const found = await discover(roots)
    const list = []
    for (const root of found) {
      try {
        let head = ''
        try {
          head = (await git(['-C', root, 'rev-parse', 'HEAD'], { timeout: 20_000 })).trim()
        } catch (error) {
          // A repository without commits is still a repository: list it, so the panel can say so.
          if (error?.code !== 'empty') throw error
        }
        let branch = ''
        try {
          branch = (await git(['-C', root, 'symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 20_000 })).trim()
        } catch {}
        const refs = await git(['-C', root, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 })
        const branches = refs.split('\n').filter(ref => ref && !ref.endsWith('/HEAD')).length
        const commits = head === '' ? 0 : Number((await git(['-C', root, 'rev-list', '--count', 'HEAD'], { timeout: 30_000 })).trim())
        list.push({ tag: tagOf(root), name: basename(root), head, branch, branches, commits: Number.isFinite(commits) ? commits : 0 })
      } catch {
        // A repository git refuses to read (another user's directory, for one) is left
        // out of the list rather than reported as an error.
      }
    }
    return { gitAvailable: true, repos: list }
  }

  async function withModel(body, signal, read) {
    const roots = await authorizeSession(body.sessionId)
    const root = await rootOfTag(body.tag, roots)
    return read(root, await modelOf(root, signal))
  }

  const routes = {
    'repo-analysis-repos': { readOnly: true, handler: async ({ body }) => { await rt.load(); return repos(body ?? {}) } },
    'repo-analysis-report': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        await rt.load()
        return withModel(body ?? {}, signal, (root, model) => buildReport(model))
      },
    },
    'repo-analysis-map': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        await rt.load()
        const payload = body ?? {}
        // Checked before any git work: a bad request never costs a repository read.
        const focus = repoRelative(payload.focus, { empty: true })
        const size = payload.size === 'churn' ? 'churn' : 'files'
        const range = ['all', '3', '6', '12'].includes(String(payload.range)) ? String(payload.range) : 'all'
        const maxBlocks = Number.isInteger(payload.maxBlocks) ? Math.max(4, Math.min(80, payload.maxBlocks)) : undefined
        return withModel(payload, signal, async (root, model) => {
          const view = mapView(model, { focus, size, range, maxBlocks, descs: await descsOf(root, model, signal) })
          if (view === null) throw notFound('That folder is not in this repository')
          return view
        })
      },
    },
    'repo-analysis-file': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        await rt.load()
        const payload = body ?? {}
        const path = repoRelative(payload.path)
        return withModel(payload, signal, (root, model) => {
          const detail = fileDetail(model, path)
          if (detail === null) throw notFound('That file is not in this repository\'s history')
          return detail
        })
      },
    },
    'repo-analysis-person': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        await rt.load()
        const payload = body ?? {}
        const name = typeof payload.name === 'string' ? payload.name : ''
        if (name === '') throw invalid('A contributor name is needed')
        return withModel(payload, signal, (root, model) => {
          const detail = personDetail(model, name)
          if (detail === null) throw notFound('That contributor is not in this repository')
          return detail
        })
      },
    },
    'repo-analysis-search': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        await rt.load()
        const payload = body ?? {}
        const q = typeof payload.q === 'string' ? payload.q.slice(0, 200) : ''
        const limit = Number.isInteger(payload.limit) ? Math.max(1, Math.min(SEARCH_LIMIT_MAX, payload.limit)) : 12
        return withModel(payload, signal, (root, model) => search(model, q, { limit }))
      },
    },
    'repo-analysis-tech': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        await rt.load()
        return withModel(body ?? {}, signal, async (root, model) => {
          const manifests = pickManifests(model.tree)
          return buildTechStack(model.tree, await blobsOf(root, manifests, signal), manifests)
        })
      },
    },
  }

  return routes
}
