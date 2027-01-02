// Read-only git runner for repository analysis. Adapted from repo-xray (MIT, see NOTICE).
// Every call is an argument array, never a shell; only read-only subcommands run, and
// nothing here reaches the network, writes to a repository, or prints repository content.
import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { isInjectedGitConfigEnvKey } from '../git-config-env.js';

export function resolveGitExecutable() {
  const windows = process.platform === 'win32';
  const path = Object.entries(process.env).find(([name]) => windows ? name.toUpperCase() === 'PATH' : name === 'PATH')?.[1];
  let cwd;
  try {
    cwd = realpathSync(process.cwd());
  } catch {
    return undefined;
  }
  const key = value => windows ? value.toLowerCase() : value;
  for (const entry of (path ?? '').split(delimiter)) {
    const directory = windows ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!isAbsolute(directory)) continue;
    try {
      if (key(realpathSync(directory)) === key(cwd)) continue;
      const executable = realpathSync(join(directory, windows ? 'git.exe' : 'git'));
      if (key(dirname(executable)) === key(cwd) || !statSync(executable).isFile()) continue;
      accessSync(executable, windows ? constants.F_OK : constants.X_OK);
      return executable;
    } catch {}
  }
  return undefined;
}

export class GitError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const abortedError = () => new GitError('aborted', 'The analysis was cancelled');

// The only subcommands the analysis may run. A call with anything else is refused before
// the process starts, so a mistake here can never fetch, clone, write or reconfigure.
const READ_ONLY = new Set(['rev-parse', 'symbolic-ref', 'for-each-ref', 'log', 'ls-tree', 'cat-file', 'rev-list']);
const OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix']);

function subcommandOf(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (OPTS_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return '';
}

// Configuration a repository's own .git/config, or the user's global config, could set that
// would start another program, read outside files (mailmap, diff.orderFile, attributes,
// excludes), or change what the analysis parses: signature verification (which runs
// gpg.program), coloured output, merge diffs, and mailmap resolution. They are turned off
// on every call, whatever the config says.
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const HARDENING = [
  '-c', 'log.showSignature=false',
  '-c', 'color.ui=false',
  '-c', 'log.diffMerges=off',
  '-c', 'mailmap.file=',
  '-c', 'mailmap.blob=',
  '-c', 'log.mailmap=false',
  '-c', `diff.orderFile=${NULL_DEVICE}`,
  '-c', 'core.attributesFile=',
  '-c', 'core.excludesFile=',
];

/** The argument vector every call runs, hardening included. */
export function gitArgv(args) {
  // --no-optional-locks keeps a read from writing a lock or an index file into the user's repository.
  return ['--no-optional-locks', ...HARDENING, ...args];
}

// Inherited variables that would point git at another repository or inject config (git's own
// list, `git rev-parse --local-env-vars`, plus the numbered GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n
// pairs), and GIT_TRACE*, which can print requests. Everything else (PATH, HOME, and the
// GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM that safe.directory needs) passes through.
const SCRUBBED = new Set(['GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR']);
// Values the runner always sets, whatever the environment says.
const FIXED = Object.freeze({ GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' });
// Windows environment names are case-insensitive and git reads them that way, so a mixed-case
// `Git_Dir` or `git_trace` is the same name as its upper-case spelling. Every comparison here
// is made on the upper-cased name, and a name the runner sets is dropped from the inherited
// environment first, so no two spellings of one name reach the child.
const upper = (key) => String(key).toUpperCase();
const scrubbed = (key) => SCRUBBED.has(upper(key)) || isInjectedGitConfigEnvKey(key) || upper(key).startsWith('GIT_TRACE');

/**
 * The environment a child git runs with: scrubbed of the names above, then the fixed values.
 * @param {Record<string, string | undefined>} [extra] what the caller adds
 * @param {Record<string, string | undefined>} [source] the environment to start from
 */
export function childEnv(extra, source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || scrubbed(key) || upper(key) in FIXED) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === undefined || scrubbed(key)) continue;
    // A caller may set one of the fixed names only under its canonical spelling.
    if (upper(key) in FIXED && key !== upper(key)) continue;
    env[key] = value;
  }
  return Object.assign(env, FIXED);
}

/**
 * SIGKILL a child together with the helpers it started. On POSIX a child from git() leads its
 * own process group; anything else (or Windows) gets a plain kill.
 * @param {import('node:child_process').ChildProcess} child
 */
export function killTree(child) {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {}
  }
  child.kill('SIGKILL');
}

const BLOB_MAX = 512 * 1024;
const BLOB_BUDGET = 16 * 1024 * 1024;

/**
 * The objects worth reading, from `cat-file --batch-check` lines. The list stops at the first
 * object that would carry the read past the byte budget, so a truncated answer can never
 * leave half an object behind.
 * @param {string[][]} checked lines split into [oid, type, size]
 * @param {number} [budget]
 */
export function selectBlobs(checked, budget = BLOB_BUDGET) {
  const picked = [];
  let planned = 0;
  for (const [oid, type, size] of checked) {
    if (type !== 'blob') continue;
    const bytes = Number(size);
    if (!Number.isFinite(bytes) || bytes >= BLOB_MAX) continue;
    // The batch answer carries a header line and a newline for every object.
    const cost = bytes + oid.length + 32;
    if (planned + cost > budget) break;
    planned += cost;
    picked.push(oid);
  }
  return picked;
}

/**
 * Parse `cat-file --batch` output into oid -> text. An object whose bytes are not all there
 * ends the parse: a half-read README never becomes a description.
 * @param {Buffer} buf
 */
export function parseBlobs(buf, missing) {
  const result = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    const [oid, type, sizeStr] = header.split(' ');
    if (type === 'missing') {
      if (missing instanceof Set && oid) missing.add(oid);
      continue;
    }
    if (!sizeStr) continue;
    const size = Number(sizeStr);
    if (!Number.isFinite(size) || pos + size > buf.length) break;
    if (type === 'blob' && size < BLOB_MAX) result.set(oid, buf.subarray(pos, pos + size).toString('utf8'));
    pos += size + 1;
  }
  return result;
}

const HOST_CODES = {
  overflow: 'bot/too-large',
  timeout: 'bot/timeout',
  aborted: 'bot/aborted',
  unsafe: 'bot/forbidden',
  not_repo: 'bot/invalid',
  empty: 'bot/invalid',
  git_missing: 'bot/unavailable',
};

/**
 * The code the channel answers with. A git failure carries its own code inside the analysis;
 * at the route boundary it becomes the `bot/` code the contract promises.
 * @param {unknown} error
 */
export function hostError(error) {
  if (!(error instanceof GitError)) return error;
  return Object.assign(new Error(error.message), { code: HOST_CODES[error.code] ?? 'bot/refused' });
}

/**
 * Whether this computer has a git the analysis can run. Never touches a repository.
 * A cancelled request takes the probe with it: an already cancelled one never starts it, and
 * a probe that is still running is killed and answers `aborted`.
 * @param {{ signal?: AbortSignal, spawn?: typeof spawn, findGit?: typeof resolveGitExecutable }} [options]
 * @returns {Promise<boolean>}
 */
export function probeGit({ signal, spawn: spawnImpl = spawn, findGit = resolveGitExecutable } = {}) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(abortedError());
      return;
    }
    const executable = findGit();
    if (executable === undefined) {
      resolvePromise(false);
      return;
    }
    const child = spawnImpl(executable, ['--version'], { env: childEnv(), stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    let settled = false;
    const finish = (settle) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = () => {
      child.kill('SIGKILL');
      finish(() => reject(abortedError()));
    };
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', () => finish(() => resolvePromise(false)));
    child.on('close', (code) => finish(() => resolvePromise(code === 0)));
  });
}

/**
 * One runner per runtime: it owns the git processes it starts and kills them, with their
 * process groups, when the runtime disposes it.
 * @param {{ spawn?: typeof spawn, findGit?: typeof resolveGitExecutable }} [options]
 */
export function createGitRunner({ spawn: spawnImpl = spawn, findGit = resolveGitExecutable } = {}) {
  /** @type {Set<import('node:child_process').ChildProcess>} */
  const children = new Set();

  /**
   * Run git with an argument array (never a shell).
   * @param {string[]} args
   * @param {{ env?: Record<string,string>, timeout?: number, signal?: AbortSignal, input?: string, onStderr?: (chunk: string) => void, onStdout?: (chunk: Buffer) => void, maxBuffer?: number, streamLimit?: number }} [opts]
   * @returns {Promise<string>} stdout (empty when onStdout streams it)
   */
  function git(args, opts = {}) {
    return new Promise((resolvePromise, reject) => {
      const sub = subcommandOf(args);
      if (!READ_ONLY.has(sub)) {
        reject(new GitError('forbidden', `git ${sub || '(no subcommand)'} is not a read-only analysis command`));
        return;
      }
      if (opts.signal?.aborted) {
        reject(abortedError());
        return;
      }
      const hasInput = opts.input != null;
      const executable = findGit();
      if (executable === undefined) {
        reject(new GitError('git_missing', 'git is not installed on this computer'));
        return;
      }
      const child = spawnImpl(executable, gitArgv(args), { env: childEnv(opts.env), stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
      // Ignore stdin stream errors (EPIPE/ECONNRESET) when git exits early, fails to spawn,
      // or is killed before draining opts.input; process error/close settles the promise.
      child.stdin?.on?.('error', () => {});
      children.add(child);
      const out = [];
      let outLen = 0;
      let streamLen = 0;
      let err = '';
      let killedFor = '';
      const max = opts.maxBuffer ?? 32 * 1024 * 1024;
      const streamMax = opts.streamLimit ?? max;
      const timer = setTimeout(() => {
        if (!killedFor) killedFor = 'timeout';
        killTree(child);
      }, opts.timeout ?? 60_000);
      const onAbort = () => {
        if (!killedFor) killedFor = 'aborted';
        killTree(child);
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (chunk) => {
        if (killedFor) return;
        if (opts.onStdout) {
          streamLen += chunk.length;
          if (streamLen > streamMax) {
            killedFor = 'overflow';
            killTree(child);
            return;
          }
          opts.onStdout(chunk);
          return;
        }
        outLen += chunk.length;
        if (outLen > max) {
          killedFor = 'overflow';
          killTree(child);
          return;
        }
        out.push(chunk);
      });
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (err.length < 64 * 1024) err += text;
        opts.onStderr?.(text);
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        children.delete(child);
        opts.signal?.removeEventListener('abort', onAbort);
        reject(new GitError(e.code === 'ENOENT' ? 'git_missing' : 'git', e.code === 'ENOENT' ? 'git is not installed on this computer' : 'git could not start'));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        children.delete(child);
        opts.signal?.removeEventListener('abort', onAbort);
        if (killedFor === 'aborted') return reject(abortedError());
        if (killedFor === 'timeout') return reject(new GitError('timeout', 'git took too long and was stopped'));
        if (killedFor === 'overflow') return reject(new GitError('overflow', 'git returned more output than the analysis reads'));
        if (code !== 0) return reject(new GitError(classify(err), friendly(err)));
        resolvePromise(Buffer.concat(out).toString('utf8'));
      });
      if (hasInput) child.stdin?.end(opts.input);
    });
  }

  /**
   * Read blobs with `cat-file --batch`, never lazily fetching.
   * @returns {Promise<Map<string, string>>} oid -> text (only blobs < 512KB)
   */
  async function readBlobs(dir, oids, { signal, gitDir, missing } = {}) {
    if (!oids.length) return new Map();
    const repoArgs = typeof gitDir === 'string' && gitDir !== '' ? ['--git-dir', gitDir] : ['-C', dir];
    // Sizes first, so a huge blob is never read into memory and the read can be planned.
    const sizes = await git([...repoArgs, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input: oids.join('\n') + '\n', signal, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
    const checked = sizes.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => line.split(' '));
    if (missing instanceof Set) {
      for (const [oid, type] of checked) {
        if (oid && type === 'missing') missing.add(oid);
      }
    }
    const small = selectBlobs(checked);
    if (!small.length) return new Map();
    const chunks = [];
    await git([...repoArgs, 'cat-file', '--batch'], {
      input: small.join('\n') + '\n',
      signal,
      timeout: 120_000,
      streamLimit: BLOB_BUDGET,
      onStdout: (chunk) => {
        chunks.push(chunk);
      },
    });
    return parseBlobs(Buffer.concat(chunks), missing);
  }

  /** Kill every git process this runner still has, with its process group. */
  function dispose() {
    for (const child of [...children]) killTree(child);
    children.clear();
  }

  return { git, readBlobs, dispose, get running() { return children.size; } };
}

function classify(stderr) {
  if (/not a git repository/i.test(stderr)) return 'not_repo';
  if (/does not have any commits|bad default revision|unknown revision/i.test(stderr)) return 'empty';
  if (/dubious ownership|detected dubious/i.test(stderr)) return 'unsafe';
  return 'git';
}

// Never echo a remote credential or a host filesystem path that git put in its own message.
export function friendlyGitError(stderr) {
  const code = classify(stderr);
  if (code === 'not_repo') return 'This folder is not a git repository';
  if (code === 'empty') return 'This repository has no commits yet';
  if (code === 'unsafe') return 'git refused this repository because it belongs to another user';
  const line = stderr.split('\n').map((s) => s.trim()).find((s) => /^(fatal|error):/.test(s));
  if (!line) return 'git failed';
  return line
    .slice(0, 4096)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, '$1')
    .replace(/(['"])(?:file:\/\/\/?|[A-Za-z]:[\\/]|\\\\|\/|~[\\/])[^'"]*\1/g, '$1<path>$1')
    .replace(/\bfile:\/\/[^\s'"]+/gi, '<path>')
    .replace(/(?<=\bin file )(?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/])(?:[^:\n]|:(?! ))+/gi, '<path>')
    .replace(/(?<=^|[\s(=])(?:[A-Za-z]:[\\/][^\s:'"]*|\\\\[^\s:'"]+|(?:\/|~[\\/])[^\s:'"]+)(?: (?=[^:'"\n]*[\\/])[^\s:'"]+)*/g, '<path>')
    .slice(0, 200);
}

const friendly = friendlyGitError;
