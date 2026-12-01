// A CodeBuddy Code ACP driver.
//
// CodeBuddy's ACP server is a private extension of the protocol, and three of its
// habits end in a turn that never answers when it is driven like a generic agent:
//
//   1. It calls back into the host with `_codebuddy.ai/command` requests
//      (workspace_info and friends) and keeps those calls pending until they are
//      answered with a value. A -32601 refusal is an answer, but not the one its
//      turn handler waits for, so the turn can sit there with nothing on the wire.
//   2. `codebuddy --acp` serves the host-specific "lite" bundle whenever the
//      launching process exported CODEBUDDY_FORCE_LITE_WB_BUNDLE. That build
//      implements no ACP at all: it exits 0 on `initialize`, which the generic
//      engine can only report as the unhelpful "CodeBuddy Code exited (0)".
//   3. A prompt can be accepted and then never answered (a dead model request, a
//      token the CLI considers expired, a process left in a bad state). AcpEngine
//      sends `session/prompt` with no timeout, so the turn hangs until the
//      ten-minute idle close, and the user only sees a spinner.
//
// This driver answers the private commands, starts a bundle that speaks ACP, and
// gives every prompt a watchdog: on silence it cancels, restarts the CLI, resumes
// the same ACP session and sends the prompt once more, so a stalled turn recovers
// instead of freezing the Bot.
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AcpEngine } from './acp.js'
import { terminateChild } from './discover.js'

// A turn that hears nothing for this long is treated as stalled. CodeBuddy streams
// a phase notice within the first seconds of a live turn, so silence this long means
// the request is dead, not that the model is thinking.
const DEFAULT_STALL_MS = 90_000
const STALL_WATCH_TICK_MS = 5_000
const RESTART_KILL_AFTER_MS = 2_000
const LOG_MAX_BYTES = 2 * 1024 * 1024
const LOG_PATH = join(homedir(), '.ds-bot', 'logs', 'codebuddy-acp.log')
const TRACE_MAX_BYTES = 8 * 1024 * 1024
const TRACE_PATH = join(homedir(), '.ds-bot', 'logs', 'codebuddy-acp-trace.log')

let logReady = false
let traceReady = false

// Every frame on the wire, in both directions. When a turn goes silent the tail of
// this file names the request the CLI stopped answering, which no amount of external
// probing can tell apart from a slow model.
export function codebuddyTrace(dir, payload) {
  if (process.env.DSBOT_ACP_TRACE === '0') return
  try {
    if (!traceReady) {
      mkdirSync(join(homedir(), '.ds-bot', 'logs'), { recursive: true })
      traceReady = true
    }
    try {
      if (statSync(TRACE_PATH).size > TRACE_MAX_BYTES) renameSync(TRACE_PATH, `${TRACE_PATH}.1`)
    } catch { /* first write */ }
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
    appendFileSync(TRACE_PATH, `${new Date().toISOString()} ${dir} ${text.slice(0, 4000)}\n`)
  } catch { /* tracing never fails a turn */ }
}

// A rolling line log: the next failure report carries what the CLI said instead of
// the user having to reproduce it with a debugger attached.
export function codebuddyLog(text) {
  try {
    if (!logReady) {
      mkdirSync(join(homedir(), '.ds-bot', 'logs'), { recursive: true })
      logReady = true
    }
    try {
      if (statSync(LOG_PATH).size > LOG_MAX_BYTES) renameSync(LOG_PATH, `${LOG_PATH}.1`)
    } catch { /* first write */ }
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${text}\n`)
  } catch { /* logging never fails a turn */ }
}

const isGitWorkspace = (cwd) => {
  try { return typeof cwd === 'string' && cwd !== '' && existsSync(join(cwd, '.git')) } catch { return false }
}

const AUTH_FAILURE = /authentication required|not signed in|not logged in|login required|unauthorized/i

// The CLI answers an unauthenticated turn with a raw JSON-RPC error object that reads
// like a stack trace in the chat. Say what to do instead.
function describeFailure(error) {
  const text = String(error?.message ?? error?.data?.details ?? error ?? '')
  if (AUTH_FAILURE.test(text) || error?.data?.category === 'auth') {
    return Object.assign(
      new Error('CodeBuddy is not signed in on this machine. Run `codebuddy` in a terminal, sign in once with /login, then send the message again.'),
      { code: 'LOCAL_AGENT_AUTH' },
    )
  }
  return error
}

export class CodebuddyEngine extends AcpEngine {
  constructor(route, engine, options = {}) {
    super(route, engine, options)
    const configured = engine?.stallMs
    this.stallMs = Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_STALL_MS
    // What each Session was opened with: a restart resumes the same cwd and MCP set.
    this.openArgs = new Map()
  }

  // The lite bundle is a host-only build that answers no ACP request. It must not
  // reach the child, whatever the launching process exported.
  spawnEnv(probe = false) {
    const env = super.spawnEnv(probe)
    let stripped = false
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'CODEBUDDY_FORCE_LITE_WB_BUNDLE') {
        delete env[key]
        stripped = true
      }
    }
    // Which host variables rode along, by name only: a leaked gateway or config
    // pointer is the usual reason the CLI behaves unlike it does in a terminal.
    const passed = Object.keys(env).filter(key => /^CODEBUDDY_|^(https?|all)_proxy$/iu.test(key))
    codebuddyLog(`spawn route=${this.route} probe=${probe === true} bin=${this.bin ?? '?'} lite-stripped=${stripped} inherited=${passed.join(',') || 'none'}`)
    return env
  }

  // Frames are traced once the peer exists; the wrapper survives restarts because a
  // restart builds a new peer.
  async startPeer(options) {
    const peer = await super.startPeer(options)
    if (peer.traced === true) return peer
    peer.traced = true
    const write = peer.write.bind(peer)
    peer.write = (line) => {
      codebuddyTrace('-->', line)
      return write(line)
    }
    const handleLine = peer.handleLine.bind(peer)
    peer.handleLine = (line) => {
      codebuddyTrace('<--', line)
      return handleLine(line)
    }
    // A CLI that dies mid-turn and one that simply stops talking look identical from
    // the UI; the exit line tells them apart.
    this.child?.on('exit', (code, signal) => {
      codebuddyLog(`exit route=${this.route} code=${code === null ? 'null' : code} signal=${signal ?? 'none'}`)
    })
    return peer
  }

  async open(dshSessionId, openArgs) {
    this.openArgs.set(dshSessionId, { ...openArgs })
    return super.open(dshSessionId, openArgs)
  }

  forget(dshSessionId) {
    this.openArgs.delete(dshSessionId)
    return super.forget(dshSessionId)
  }

  // Every notice is proof of life for the turn in flight.
  onNotice(method, params) {
    this.touch(params?.sessionId)
    return super.onNotice(method, params)
  }

  onRequest(method, params) {
    this.touch(params?.sessionId)
    // CodeBuddy's private command channel. Its own host answers these with values;
    // refusing one can leave the CLI's turn waiting on a call it considers open.
    if (typeof method === 'string' && method.startsWith('_codebuddy.ai/')) {
      const session = [...this.sessions.values()].find(entry => entry.acpSessionId === params?.sessionId)
      if (method === '_codebuddy.ai/command') {
        const action = String(params?.action ?? '')
        codebuddyLog(`command ${action} session=${params?.sessionId}`)
        if (action === 'workspace_info') return Promise.resolve({ isGitWorkspace: isGitWorkspace(session?.cwd) })
        return Promise.resolve({})
      }
      return Promise.resolve({})
    }
    return super.onRequest(method, params)
  }

  touch(acpSessionId) {
    if (acpSessionId === undefined) return
    for (const session of this.sessions.values()) {
      if (session.acpSessionId !== acpSessionId) continue
      const turn = session.promptTurn
      if (turn !== undefined) turn.lastActivity = Date.now()
      return
    }
  }

  // A stalled turn is retried once on a fresh process, with the ACP session resumed
  // so the conversation the user sees is still the conversation the CLI holds.
  async prompt(session, blocks, options = {}) {
    const worker = this.workerOf(session)
    if (worker !== undefined && worker !== this) return worker.prompt(session, blocks, options)
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await this.promptOnce(session, blocks, options)
      if (outcome !== 'stalled') return
      if (options.signal?.aborted === true) { this.reportStall(session, 'the turn was stopped'); return }
      if (attempt >= 2) { this.reportStall(session, `no answer after ${Math.round(this.stallMs / 1000)} s on two attempts`); return }
      codebuddyLog(`retry turn session=${session.acpSessionId} attempt=${attempt + 1}`)
      try {
        await this.restart(session)
      } catch (error) {
        codebuddyLog(`restart failed: ${error?.message ?? error}`)
        this.reportStall(session, `the CLI could not be resumed (${error?.message ?? error})`)
        return
      }
    }
  }

  // One attempt: the inherited send, plus a watchdog and a filter that keeps the
  // recovery's own noise off the chat.
  async promptOnce(session, blocks, options = {}) {
    const originalPush = session.push
    let stalling = false
    // The inherited prompt creates its own turn object, so the watchdog reads it
    // from the session each tick instead of holding a reference to it.
    const turnOf = () => session.promptTurn
    const watchdog = setInterval(() => {
      const turn = turnOf()
      if (turn === undefined || turn.settled === true || turn.cancelled === true || turn.stalled === true) return
      if (Date.now() - (turn.lastActivity ?? 0) < this.stallMs) return
      turn.stalled = true
      stalling = true
      codebuddyLog(`stall session=${session.acpSessionId} idle=${Date.now() - (turn.lastActivity ?? 0)}ms`)
      try { this.peer?.notify('session/cancel', { sessionId: session.acpSessionId }) } catch { /* the pipe may be gone */ }
      // The request is sent with timeout 0 (an agent turn has no bound); aborting it
      // frees this turn to be retried on a new process.
      try { turn.controller.abort(Object.assign(new Error('CodeBuddy stopped responding'), { code: 'LOCAL_AGENT_STALL' })) } catch { /* already aborted */ }
      this.dropProcess()
    }, STALL_WATCH_TICK_MS)
    watchdog.unref?.()
    session.push = (event) => {
      if (event?.type === 'error') {
        // The kill makes the peer reject the turn, and the Session would report a
        // failure the retry is about to make moot. The retry speaks instead.
        if (stalling || turnOf()?.stalled === true) {
          codebuddyLog(`swallowed error session=${session.acpSessionId}: ${event.error?.message ?? event.error}`)
          return
        }
        originalPush({ ...event, error: describeFailure(event.error) })
        return
      }
      originalPush(event)
    }
    try {
      await super.prompt(session, blocks, options)
    } finally {
      clearInterval(watchdog)
      session.push = originalPush
    }
    const turn = turnOf()
    if (turn !== undefined) turn.settled = true
    return stalling ? 'stalled' : 'settled'
  }

  // Kill the wedged process without letting its exit mark the Sessions dead: the
  // replacement serves them again below.
  dropProcess() {
    const child = this.child
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    if (child === undefined) return
    try { terminateChild(child, { forceKillAfterMs: RESTART_KILL_AFTER_MS }) } catch { /* already gone */ }
  }

  // Resume the same ACP session on a fresh process, keeping what the CLI listed.
  async restart(session) {
    const args = this.openArgs.get(session.dshSessionId)
    this.dropProcess()
    const peer = await this.ensure()
    session.dead = false
    if (session.acpSessionId !== undefined) {
      const { reply } = await this.loadSession(peer, {
        cwd: session.cwd ?? args?.cwd,
        mcp: args?.mcp,
        resumeId: session.acpSessionId,
      })
      session.acpSessionId = reply?.sessionId ?? session.acpSessionId
      const listed = this.remember(reply)
      session.configOptions = listed.configOptions
      session.modes = listed.modes
      session.models = listed.models
      session.resumed = true
      codebuddyLog(`resumed session=${session.acpSessionId}`)
    }
    return peer
  }

  reportStall(session, why) {
    codebuddyLog(`failed session=${session.acpSessionId}: ${why}`)
    session.push({
      type: 'error',
      error: Object.assign(
        new Error(`CodeBuddy did not answer this turn (${why}). The CLI was restarted; send the message again and it will continue in this Session.`),
        { code: 'LOCAL_AGENT_STALL' },
      ),
    })
  }
}
