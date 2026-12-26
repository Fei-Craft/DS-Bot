// A Bot runs inside the desktop app, so a plain `npm test` inherits the app's own runtime
// environment: its port, its profile and the packaged runtime it ships. The suite has to answer
// the same everywhere, and CI has none of these, so they are removed before any test file loads.
// A test that needs one sets it itself; DS_BOT_PORT alone used to break the first-run check, and
// DS_BOT_RUNTIME_DIR alone broke the Office overlay tests.
const APP_RUNTIME_ENVIRONMENT = [
  'DS_BOT_APP',
  'DS_BOT_COMPUTER_HELPER_HOME',
  'DS_BOT_OFFICE_NODE',
  'DS_BOT_PORT',
  'DS_BOT_RUNTIME_DIR',
  'DS_BOT_USER_DSH_HOME',
  'DS_BOT_WORKSPACE',
  'DSH_HARNESS',
  'DSH_HOME',
  'DSH_PROFILE',
  'DSH_PROFILE_DIR',
  'DSH_SESSION_ID',
  'DSH_SHELL',
  'DSH_WEB_URL',
]

for (const name of APP_RUNTIME_ENVIRONMENT) delete process.env[name]

// With --test-force-exit, Node's test runner calls process.exit() right after the reporter unpipes
// from process.stdout, before buffered serialized frames finish draining. Wait for stdout and
// stderr write queues to flush in child test contexts while preserving exit code validation.
const flushStream = (stream, done) => {
  if (!stream || stream.destroyed || stream.writableEnded || stream.writableFinished || !stream.writable) {
    done()
    return
  }
  let settled = false
  const finish = () => {
    if (settled) return
    settled = true
    stream.off('close', finish)
    done()
  }
  // Keep a persistent error listener while exiting so an async EPIPE on one stream cannot crash
  // before the other stream finishes flushing.
  stream.on('error', finish)
  stream.once('close', finish)
  try {
    while (stream.writableCorked > 0) stream.uncork()
    stream.write('', finish)
  } catch {
    finish()
  }
}

const rawFlushTimeout = Number(process.env.DSB_EXIT_FLUSH_TIMEOUT_MS)
const FLUSH_TIMEOUT_MS = Number.isSafeInteger(rawFlushTimeout) && rawFlushTimeout > 0
  ? rawFlushTimeout
  : 2_000

const testContext = process.env.NODE_TEST_CONTEXT
if (testContext === 'child-v8' || testContext === 'child') {
  const originalExit = process.exit
  let exiting = false
  let didExit = false
  process.exit = function exit(code) {
    if (exiting) return
    if (arguments.length !== 0) process.exitCode = code
    exiting = true
    const streams = [process.stdout, process.stderr]
    let pending = streams.length
    let timer = null
    const doExit = () => {
      if (didExit) return
      didExit = true
      if (timer) clearTimeout(timer)
      process.exit = originalExit
      originalExit.call(process)
    }
    const onFlushed = () => {
      if (--pending !== 0) return
      doExit()
    }
    timer = setTimeout(doExit, FLUSH_TIMEOUT_MS)
    for (const stream of streams) flushStream(stream, onFlushed)
  }
}
