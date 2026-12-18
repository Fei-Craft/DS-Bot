// Repository x-ray: read-only analysis endpoints for the `/api/bot` channel. A sidebar
// plugin cannot run git or reach the network, so the host reads the repositories a
// conversation is already allowed to work in and answers with the aggregated views.
// The analysis code under ./repo-analysis/ is adapted from repo-xray (MIT, see NOTICE).
import { createHash } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { within } from './folders.js'
import { threadCurrentOfPart, threadOfPart } from './threads.js'
import { buildModel, buildReport, fileDetail, personDetail, search } from './repo-analysis/analyze.js'
import { buildDescs, mapView, pickDescFiles } from './repo-analysis/codemap.js'
import { buildTechStack, pickManifests } from './repo-analysis/techstack.js'
import { abortedError, createGitRunner, hostError, probeGit } from './repo-analysis/git.js'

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

// Internals the tests probe without going through a window.
const internals = new WeakMap()
export const repoAnalysisInternalsOf = rt => internals.get(rt)

export function repoAnalysisRoutes(rt) {
  const runner = createGitRunner()
  // The runner owns the git processes it starts; the runtime takes them down with it.
  rt.ctx?.effect?.(() => () => runner.dispose(), 'ds-bot: repo analysis git')
  const models = new Map()
  const flights = new Map()
  let builds = 0
  let gitProbe
  internals.set(rt, {
    builds: () => builds,
    models: () => models.size,
    flights: () => flights.size,
    running: () => runner.running,
  })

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
    return { roots, ownerBot }
  }

  // ---- discovery -------------------------------------------------------------

  // A directory this conversation may read: inside an authorized root, outside DeepSeek
  // Harness and team data, and not another Bot's private folder. The last two are the checks
  // the Side App endpoints make, with the directory-traversal meaning of `search`.
  async function readable(real, scope) {
    if (!scope.roots.some(root => within(real, root))) return false
    if (await rt.inData?.(real)) return false
    if ((await rt.privateOwnerOf?.(real, { self: scope.ownerBot, search: true })) !== undefined) return false
    return true
  }

  // The directories git would really read: the `.git` entry itself, then the git dir and the
  // common dir git resolves from it. All three must stay inside the authorized roots, so a
  // symlinked entry, a `gitdir:` pointer or a `commondir` cannot lead outside them.
  async function repoDirsInside(real, scope, signal) {
    const entryReal = await realpath(join(real, '.git')).catch(() => undefined)
    if (entryReal === undefined || !(await readable(entryReal, scope))) return false
    let out
    try {
      out = await runner.git(['-C', real, 'rev-parse', '--git-dir', '--git-common-dir'], { signal, timeout: 20_000 })
    } catch (error) {
      if (error?.code === 'aborted') throw error
      return false
    }
    const dirs = out.split('\n').map(line => line.trim()).filter(Boolean)
    if (dirs.length < 2) return false
    for (const dir of dirs) {
      const dirReal = await realpath(isAbsolute(dir) ? dir : resolve(real, dir)).catch(() => undefined)
      if (dirReal === undefined || !(await readable(dirReal, scope))) return false
    }
    return true
  }

  // A root that is itself a repository, plus one level of subdirectories that hold one.
  // Every candidate is resolved and re-checked against the authorized roots, so a symlinked
  // directory cannot widen what a conversation may read.
  async function discover(scope, signal) {
    const found = []
    const seen = new Set()
    const add = async (dir) => {
      if (found.length >= MAX_REPOS) return
      const real = await realpath(dir).catch(() => undefined)
      if (real === undefined) return
      const key = foldKey(real)
      if (seen.has(key)) return
      if (!(await readable(real, scope))) return
      if (!(await repoDirsInside(real, scope, signal))) return
      seen.add(key)
      found.push(real)
    }
    for (const root of scope.roots) {
      if (signal?.aborted) throw abortedError()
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
        if (signal?.aborted) throw abortedError()
        if (found.length >= MAX_REPOS || scanned >= MAX_SUBDIRS) break
        if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIR.test(entry.name)) continue
        scanned++
        await add(join(root, entry.name))
      }
    }
    return found
  }

  async function rootOfTag(tag, scope, signal) {
    if (typeof tag !== 'string' || tag === '') throw invalid('A repository id is needed')
    const repos = await discover(scope, signal)
    const root = repos.find(dir => tagOf(dir) === tag)
    if (root === undefined) throw notFound('That repository is not available in this conversation')
    return root
  }

  // ---- the model cache -------------------------------------------------------

  // One build, shared by every caller that asks for the same thing while it runs. A caller
  // that is cancelled leaves at once; the build is stopped only when nobody is left waiting.
  function startFlight(work, release) {
    const flight = { controller: new AbortController(), waiters: new Set(), settled: false, promise: null, release }
    flight.promise = work(flight.controller.signal).finally(() => { flight.settled = true })
    flight.promise.catch(() => {})
    return flight
  }

  function joinFlight(flight, signal) {
    return new Promise((resolvePromise, reject) => {
      const token = {}
      flight.waiters.add(token)
      const leave = () => {
        if (!flight.waiters.delete(token)) return
        signal?.removeEventListener('abort', onAbort)
        if (flight.waiters.size === 0 && !flight.settled) {
          // Nobody is left: stop the build and unbind it now, so a request that arrives while
          // its git processes are still dying starts a fresh build instead of joining this one.
          flight.controller.abort()
          flight.release?.()
        }
      }
      const onAbort = () => { leave(); reject(abortedError()) }
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener('abort', onAbort, { once: true })
      flight.promise.then(
        value => { leave(); resolvePromise(value) },
        error => { leave(); reject(error) },
      )
    })
  }

  async function modelOf(root, signal) {
    const head = (await runner.git(['-C', root, 'rev-parse', 'HEAD'], { signal, timeout: 20_000 })).trim()
    if (head === '') throw refused('This repository has no commits yet')
    const now = Date.now()
    const cached = models.get(root)
    if (cached !== undefined && cached.head === head && now - cached.at < MODEL_TTL_MS) {
      models.delete(root)
      models.set(root, cached)
      return cached.model
    }
    // Cold cache: every view that asks for this root at this head shares one build.
    const key = `${foldKey(root)}\0${head}`
    let flight = flights.get(key)
    if (flight === undefined || flight.controller.signal.aborted) {
      flight = startFlight(async (flightSignal) => {
        try {
          builds += 1
          const model = await buildModel(root, { signal: flightSignal, run: runner.git, head })
          // Cached with the head the model was built from, and with the time it finished.
          models.delete(root)
          models.set(root, { head: model.head, at: Date.now(), model })
          while (models.size > MAX_MODELS) models.delete(models.keys().next().value)
          return model
        } finally {
          if (flights.get(key) === flight) flights.delete(key)
        }
      }, () => { if (flights.get(key) === flight) flights.delete(key) })
      flights.set(key, flight)
    }
    return joinFlight(flight, signal)
  }

  async function blobsOf(root, files, signal) {
    const oids = [...new Set(files.map(file => file.oid))].slice(0, BLOB_FILES_MAX)
    return runner.readBlobs(root, oids, { signal })
  }

  function descsOf(root, model, signal) {
    if (model.descs !== undefined) return Promise.resolve(model.descs)
    let flight = model.descsFlight
    if (flight === undefined || flight.controller.signal.aborted) {
      flight = startFlight(async (flightSignal) => {
        const files = pickDescFiles(model.tree, { limit: 200 })
        const descs = buildDescs(files, await blobsOf(root, files, flightSignal))
        model.descs = descs
        return descs
      }, () => { if (model.descsFlight === flight) model.descsFlight = undefined })
      model.descsFlight = flight
      // A failed read must not stick: the next view tries again.
      flight.promise.catch(() => { if (model.descsFlight === flight) model.descsFlight = undefined })
    }
    return joinFlight(flight, signal)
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

  async function repos(body, signal) {
    const scope = await authorizeSession(body.sessionId)
    if (signal?.aborted) throw abortedError()
    const now = Date.now()
    if (gitProbe === undefined || now - gitProbe.at > GIT_PROBE_TTL_MS) gitProbe = { at: now, ok: await probeGit({ signal }) }
    // The probe can take seconds, and a cached answer skips it: a request cancelled while it
    // ran, or before it started, is refused before any answer, whatever the probe said.
    if (signal?.aborted) throw abortedError()
    if (!gitProbe.ok) return { gitAvailable: false, repos: [] }
    const found = await discover(scope, signal)
    const list = []
    for (const root of found) {
      if (signal?.aborted) throw abortedError()
      try {
        let head = ''
        try {
          head = (await runner.git(['-C', root, 'rev-parse', 'HEAD'], { signal, timeout: 20_000 })).trim()
        } catch (error) {
          // A repository without commits is still a repository: list it, so the panel can say so.
          if (error?.code !== 'empty') throw error
        }
        let branch = ''
        try {
          branch = (await runner.git(['-C', root, 'symbolic-ref', '--short', '-q', 'HEAD'], { signal, timeout: 20_000 })).trim()
        } catch (error) {
          if (error?.code === 'aborted') throw error
        }
        const refs = await runner.git(['-C', root, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], { signal, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 })
        const branches = refs.split('\n').filter(ref => ref && !ref.endsWith('/HEAD')).length
        const commits = head === '' ? 0 : Number((await runner.git(['-C', root, 'rev-list', '--count', head], { signal, timeout: 30_000 })).trim())
        list.push({ tag: tagOf(root), name: basename(root), head, branch, branches, commits: Number.isFinite(commits) ? commits : 0 })
      } catch (error) {
        // A cancelled request stops here. Anything else is a repository git refuses to read
        // (another user's directory, for one), which is left out of the list.
        if (error?.code === 'aborted' || signal?.aborted) throw error
      }
    }
    if (signal?.aborted) throw abortedError()
    return { gitAvailable: true, repos: list }
  }

  async function withModel(body, signal, read) {
    const scope = await authorizeSession(body.sessionId)
    const root = await rootOfTag(body.tag, scope, signal)
    return read(root, await modelOf(root, signal))
  }

  // A git failure carries its own code inside the analysis; the channel answers with the
  // `bot/` code the contract promises.
  const route = read => ({
    readOnly: true,
    handler: async ({ body, signal }) => {
      await rt.load()
      try {
        return await read(body ?? {}, signal)
      } catch (error) {
        throw hostError(error)
      }
    },
  })

  return {
    'repo-analysis-repos': route((body, signal) => repos(body, signal)),
    'repo-analysis-report': route((body, signal) => withModel(body, signal, (root, model) => buildReport(model))),
    'repo-analysis-map': route(async (body, signal) => {
      // Checked before any git work: a bad request never costs a repository read.
      const focus = repoRelative(body.focus, { empty: true })
      const size = body.size === 'churn' ? 'churn' : 'files'
      const range = ['all', '3', '6', '12'].includes(String(body.range)) ? String(body.range) : 'all'
      const maxBlocks = Number.isInteger(body.maxBlocks) ? Math.max(4, Math.min(80, body.maxBlocks)) : undefined
      return withModel(body, signal, async (root, model) => {
        const view = mapView(model, { focus, size, range, maxBlocks, descs: await descsOf(root, model, signal) })
        if (view === null) throw notFound('That folder is not in this repository')
        return view
      })
    }),
    'repo-analysis-file': route((body, signal) => {
      const path = repoRelative(body.path)
      return withModel(body, signal, (root, model) => {
        const detail = fileDetail(model, path)
        if (detail === null) throw notFound('That file is not in this repository\'s history')
        return detail
      })
    }),
    'repo-analysis-person': route((body, signal) => {
      const name = typeof body.name === 'string' ? body.name : ''
      if (name === '') throw invalid('A contributor name is needed')
      return withModel(body, signal, (root, model) => {
        const detail = personDetail(model, name)
        if (detail === null) throw notFound('That contributor is not in this repository')
        return detail
      })
    }),
    'repo-analysis-search': route((body, signal) => {
      const q = typeof body.q === 'string' ? body.q.slice(0, 200) : ''
      const limit = Number.isInteger(body.limit) ? Math.max(1, Math.min(SEARCH_LIMIT_MAX, body.limit)) : 12
      return withModel(body, signal, (root, model) => search(model, q, { limit }))
    }),
    'repo-analysis-tech': route((body, signal) => withModel(body, signal, async (root, model) => {
      const manifests = pickManifests(model.tree)
      return buildTechStack(model.tree, await blobsOf(root, manifests, signal), manifests)
    })),
  }
}
