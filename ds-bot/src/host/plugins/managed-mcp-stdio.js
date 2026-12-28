import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:net'

const loopback = '127.0.0.1'
const electronMode = 'ELECTRON_RUN_AS_NODE'
const relayNonce = 'DS_BOT_MCP_RELAY_NONCE'

export function matchesRelayNonce(received, expected) {
  return received.length === expected.length && timingSafeEqual(received, expected)
}

const relay = `
  const socket = require('node:net').connect(+process.argv[1], '127.0.0.1', () => {
    socket.write(process.env.${relayNonce})
    process.stdin.pipe(socket)
    socket.pipe(process.stdout)
  })
  socket.on('error', () => socket.destroy())
  socket.on('close', () => {
    process.stdin.unpipe(socket)
    process.stdin.pause()
  })
`

const killedGroups = new WeakSet()

export function terminateChildProcess(proc, {
  platform = process.platform,
  kill = process.kill,
  spawnImpl = spawn,
  fallbackTimeoutMs = 2000,
} = {}) {
  if (proc?.pid === undefined) return Promise.resolve()
  if (platform !== 'win32') {
    // On POSIX the child runs detached in its own process group (PGID === pid).
    // Signal the group once even if the direct child already exited so surviving
    // descendants cannot linger with bound credentials, while killedGroups avoids
    // signaling a recycled PID later.
    if (!killedGroups.has(proc)) {
      killedGroups.add(proc)
      try {
        kill(-proc.pid, 'SIGKILL')
        return Promise.resolve()
      } catch { /* fall through to direct kill if still alive */ }
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill('SIGKILL') } catch { /* already exited */ }
    }
    return Promise.resolve()
  }
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve()
  // On Windows, let `taskkill /T /F` enumerate and terminate the full process tree
  // before falling back to `proc.kill('SIGKILL')`, which would otherwise kill the
  // parent synchronously and leave credential-bearing grandchildren orphaned.
  return new Promise(resolve => {
    let settled = false
    const finish = (fallback) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (fallback && proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGKILL') } catch { /* already exited */ }
      }
      resolve()
    }
    const timer = setTimeout(() => finish(true), fallbackTimeoutMs)
    try {
      const killer = spawnImpl('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true,
      })
      killer.once('error', () => finish(true))
      killer.once('exit', code => finish(code !== 0))
    } catch {
      finish(true)
    }
  })
}

export function createManagedMcpStdio({ command, args, cwd, env, declared }, bindingField, { handshakeTimeoutMs = 5000 } = {}) {
  const nonce = randomBytes(32).toString('hex')
  const expected = Buffer.from(nonce)
  const sockets = new Set()
  let child, active, onDisconnect, exited, killing = Promise.resolve(), starting = false, stopping = false
  function killChild(proc) {
    const done = terminateChildProcess(proc)
    killing = Promise.all([killing, done]).then(() => {})
    return done
  }

  async function start(socket) {
    try {
      // SDK version negotiation may close the probe and open a fresh stdio transport.
      await killChild(child)
      await exited
      if (stopping || socket.destroyed) return socket.destroy()
      const childEnv = Object.fromEntries(Object.entries(env).filter(([key, value]) =>
        key.toUpperCase() !== electronMode && (value !== '' || declared.includes(key))))
      const childProc = child = spawn(command, args, {
        cwd, env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
        detached: process.platform !== 'win32',
      })
      active = socket
      function disconnected() {
        if (!stopping && active === socket) {
          active = undefined
          onDisconnect?.()
        }
      }
      exited = new Promise(resolve => {
        childProc.once('exit', () => {
          // Ensure any detached POSIX grandchildren in the child's process group
          // cannot outlive the MCP server after exit or crash.
          if (process.platform !== 'win32') void killChild(childProc)
          resolve()
          disconnected()
        })
        childProc.on('error', () => {
          if (childProc.pid === undefined) resolve()
          socket.destroy()
        })
      })
      childProc.stdin.on('error', () => socket.destroy())
      childProc.stdout.on('error', () => socket.destroy())
      socket.once('close', () => {
        disconnected()
        void killChild(childProc)
        childProc.stdin.destroy()
        childProc.stdout.destroy()
      })
      socket.pipe(childProc.stdin)
      childProc.stdout.pipe(socket)
    } catch {
      socket.destroy()
    } finally {
      starting = false
    }
  }

  // The SDK owns the relay process, but the host owns the process with the bound credential.
  const server = createServer(socket => {
    if (stopping) return socket.destroy()
    sockets.add(socket)
    // Enforce an absolute handshake deadline (not just an idle timeout) so a local
    // peer trickling bytes below the idle interval cannot hold an unauthenticated socket.
    const handshakeDeadline = setTimeout(() => socket.destroy(), handshakeTimeoutMs)
    handshakeDeadline.unref?.()
    const clearHandshakeDeadline = () => clearTimeout(handshakeDeadline)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      clearHandshakeDeadline()
      sockets.delete(socket)
    })
    socket.setTimeout(handshakeTimeoutMs, () => socket.destroy())
    const rejectIncomplete = () => socket.destroy()
    socket.once('end', rejectIncomplete)
    function authenticate() {
      const received = socket.read(expected.length)
      if (!received) return socket.once('readable', authenticate)
      clearHandshakeDeadline()
      if (stopping || starting || !matchesRelayNonce(received, expected)) return socket.destroy()
      starting = true
      socket.removeListener('end', rejectIncomplete)
      socket.setTimeout(0)
      for (const other of sockets) {
        if (other !== socket) other.destroy()
      }
      void start(socket)
    }
    socket.once('readable', authenticate)
  })
  const ready = new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen({ port: 0, host: loopback }, resolve)
  })

  return {
    // The SDK may replace a probe socket during negotiation. Only monitor the final connection.
    watch(listener) {
      if (!active || active.destroyed || stopping) throw new Error('MCP relay disconnected')
      onDisconnect = listener
    },
    async launcher() {
      await ready
      const launcherEnv = Object.fromEntries(Object.entries(env).map(([key, value]) => [
        key, key.toUpperCase() === electronMode ? '1'
          : key.toUpperCase() === relayNonce ? nonce
          : key === bindingField || declared.includes(key) || key === 'PLUGIN_ROOT' || key === 'PLUGIN_DATA' ? '' : value,
      ]))
      launcherEnv[electronMode] = '1'
      launcherEnv[relayNonce] = nonce
      return { transport: 'stdio', command: process.execPath,
        args: ['-e', relay, '--', String(server.address().port)], cwd, env: launcherEnv }
    },
    async close() {
      stopping = true
      onDisconnect = undefined
      await killChild(child)
      for (const socket of sockets) socket.destroy()
      if (await ready.then(() => true, () => false)) await new Promise(resolve => server.close(resolve))
      await exited
      await killing
    },
  }
}
