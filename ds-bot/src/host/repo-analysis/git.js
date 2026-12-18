// Read-only git runner for repository analysis. Adapted from repo-xray (MIT, see NOTICE).
// Every call is an argument array, never a shell; only read-only subcommands run, and
// nothing here reaches the network, writes to a repository, or prints repository content.
import { spawn } from 'node:child_process'
import { isInjectedGitConfigEnvKey } from '../git-config-env.js'

export class GitError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

// The only subcommands the analysis may run. A call with anything else is refused before
// the process starts, so a mistake here can never fetch, clone, write or reconfigure.
const READ_ONLY = new Set(['rev-parse', 'symbolic-ref', 'for-each-ref', 'log', 'ls-tree', 'cat-file', 'rev-list'])
const OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix'])

function subcommandOf(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (OPTS_WITH_VALUE.has(arg)) {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    return arg
  }
  return ''
}

// Inherited variables that would point git at another repository or inject config (git's own
// list, `git rev-parse --local-env-vars`, plus the numbered GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n
// pairs), and GIT_TRACE*, which can print requests. Everything else (PATH, HOME, and the
// GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM that mailmap and safe.directory need) passes through.
const LOCAL_ENV = new Set(['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR'])
function inheritedEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || LOCAL_ENV.has(key) || isInjectedGitConfigEnvKey(key) || key.startsWith('GIT_TRACE')) continue
    env[key] = value
  }
  return env
}

/** Child processes owned by this runtime (killed on dispose). */
export const children = new Set()

/**
 * SIGKILL a child together with the helpers it started. On POSIX a child from git() leads its
 * own process group; anything else (or Windows) gets a plain kill.
 */
export function killTree(child) {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch {}
  }
  child.kill('SIGKILL')
}

/**
 * Run git with an argument array (never a shell).
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string,string>, timeout?: number, signal?: AbortSignal, input?: string, onStderr?: (chunk: string) => void, onStdout?: (chunk: Buffer) => void, maxBuffer?: number }} [opts]
 * @returns {Promise<string>} stdout (empty when onStdout streams it)
 */
export function git(args, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const sub = subcommandOf(args)
    if (!READ_ONLY.has(sub)) {
      reject(new GitError('forbidden', `git ${sub || '(no subcommand)'} is not a read-only analysis command`))
      return
    }
    if (opts.signal?.aborted) {
      reject(new GitError('aborted', 'The analysis was cancelled'))
      return
    }
    const env = {
      ...inheritedEnv(),
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GCM_INTERACTIVE: 'never',
      GIT_NO_LAZY_FETCH: '1',
      LC_ALL: 'C',
      ...opts.env,
    }
    // --no-optional-locks keeps a read from writing a lock or an index file into the user's repository.
    const child = spawn('git', ['--no-optional-locks', ...args], { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' })
    children.add(child)
    const out = []
    let outLen = 0
    let err = ''
    let killedFor = ''
    const max = opts.maxBuffer ?? 32 * 1024 * 1024
    const timer = setTimeout(() => {
      killedFor = 'timeout'
      killTree(child)
    }, opts.timeout ?? 60_000)
    const onAbort = () => {
      killedFor = 'aborted'
      killTree(child)
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk) => {
      if (opts.onStdout) return opts.onStdout(chunk)
      outLen += chunk.length
      if (outLen > max) {
        killedFor = 'overflow'
        killTree(child)
        return
      }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      if (err.length < 64 * 1024) err += text
      opts.onStderr?.(text)
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      children.delete(child)
      reject(new GitError(e.code === 'ENOENT' ? 'git_missing' : 'git', e.code === 'ENOENT' ? 'git is not installed on this computer' : 'git could not start'))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      children.delete(child)
      opts.signal?.removeEventListener('abort', onAbort)
      if (killedFor === 'aborted') return reject(new GitError('aborted', 'The analysis was cancelled'))
      if (killedFor === 'timeout') return reject(new GitError('timeout', 'git took too long and was stopped'))
      if (killedFor === 'overflow') return reject(new GitError('overflow', 'git returned more output than the analysis reads'))
      if (code !== 0) return reject(new GitError(classify(err), friendly(err)))
      resolvePromise(Buffer.concat(out).toString('utf8'))
    })
    if (opts.input != null) child.stdin.end(opts.input)
    else child.stdin.end()
  })
}

function classify(stderr) {
  if (/not a git repository/i.test(stderr)) return 'not_repo'
  if (/does not have any commits|bad default revision|unknown revision/i.test(stderr)) return 'empty'
  if (/dubious ownership|detected dubious/i.test(stderr)) return 'unsafe'
  return 'git'
}

// Never echo a remote address or a credential that git put in its own message.
function friendly(stderr) {
  const code = classify(stderr)
  if (code === 'not_repo') return 'This folder is not a git repository'
  if (code === 'empty') return 'This repository has no commits yet'
  if (code === 'unsafe') return 'git refused this repository because it belongs to another user'
  const line = stderr.split('\n').map(s => s.trim()).find(s => /^(fatal|error):/.test(s))
  return line ? line.replace(/https?:\/\/[^\s@]*@/g, 'https://').slice(0, 200) : 'git failed'
}

/** Whether this computer has a git the analysis can run. Never touches a repository. */
export function probeGit() {
  return new Promise((resolvePromise) => {
    const child = spawn('git', ['--version'], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true })
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
    child.on('error', () => {
      clearTimeout(timer)
      resolvePromise(false)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise(code === 0)
    })
  })
}

/**
 * Read blobs with `cat-file --batch`, never lazily fetching.
 * @returns {Promise<Map<string, string>>} oid -> text (only blobs < 512KB)
 */
export async function readBlobs(dir, oids, { signal } = {}) {
  const result = new Map()
  if (!oids.length) return result
  const MAX = 512 * 1024
  // Sizes first, so a huge blob is never read into memory.
  const sizes = await git(['-C', dir, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input: oids.join('\n') + '\n', signal, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })
  const small = sizes
    .split('\n')
    .map(line => line.split(' '))
    .filter(([, type, size]) => type === 'blob' && Number(size) < MAX)
    .map(([oid]) => oid)
  if (!small.length) return result
  const chunks = []
  let total = 0
  await git(['-C', dir, 'cat-file', '--batch'], {
    input: small.join('\n') + '\n',
    signal,
    timeout: 120_000,
    onStdout: (chunk) => {
      total += chunk.length
      if (total > 16 * 1024 * 1024) return
      chunks.push(chunk)
    },
  })
  const buf = Buffer.concat(chunks)
  let pos = 0
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos)
    if (nl < 0) break
    const header = buf.subarray(pos, nl).toString('utf8')
    pos = nl + 1
    const [oid, type, sizeStr] = header.split(' ')
    if (type === 'missing' || !sizeStr) continue
    const size = Number(sizeStr)
    if (type === 'blob' && size < MAX) result.set(oid, buf.subarray(pos, pos + size).toString('utf8'))
    pos += size + 1
  }
  return result
}
