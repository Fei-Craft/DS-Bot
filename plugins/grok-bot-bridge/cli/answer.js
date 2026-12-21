#!/usr/bin/env node
// Local answer CLI — the only inbound channel of the bridge.
//
//   node answer.js [--failure] [--state-dir <dir>] < frame.txt
//
// Neither the job id nor the reply token ever travels in argv — the process
// list and shell history stay clean. Everything arrives on stdin as UTF-8 in
// one simple frame:
//
//   line 1:  the jobId          (job_<32 lowercase hex>)
//   line 2:  the one-time token (exactly as delivered in the webhook payload)
//   line 3+: the answer body, verbatim — no stripping, no transformation
//
// The total frame is capped at 1 MiB + header slack. One-shot: a finished job
// can never be overwritten — duplicates, late answers and wrong tokens are
// archived without effect. Pass the Bot's state directory with --state-dir
// or GROKBOT_BRIDGE_STATE_DIR; the delegation output shows the active path.
//
// Exit codes: 0 accepted, 2 usage/frame error, 3 token/job mismatch,
// 4 too large, 5 archived as late/orphan, 6 internal error.
import { sha256hex, isValidJobId, createLedger, MAX_ANSWER_BYTES } from '../lib/ledger.js'
import { loadConfig, redact } from '../lib/config.js'

// Header slack beyond the body cap: the two header lines plus their newlines
// can never exceed a few hundred bytes.
const FRAME_CAP = MAX_ANSWER_BYTES + 4096

function usage() {
  process.stderr.write(`usage: node answer.js [--failure] [--state-dir <dir>] < frame

stdin frame (UTF-8):
  line 1: jobId (job_<32 hex>)
  line 2: one-time reply token
  rest  : answer body, verbatim (at most 1 MiB)

Exit codes: 0 accepted, 2 usage/frame error, 3 token/job mismatch,
4 too large, 5 archived as late/orphan, 6 internal error.
`)
}

function parseArgs(argv) {
  const out = { positional: [], failure: false, stateDir: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--failure') out.failure = true
    else if (arg === '--state-dir') {
      i += 1
      if (i >= argv.length) throw new Error('--state-dir needs a value')
      out.stateDir = argv[i]
    } else if (arg.startsWith('--state-dir=')) {
      out.stateDir = arg.slice('--state-dir='.length)
    } else if (arg === '--help' || arg === '-h') {
      out.help = true
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}`)
    } else {
      out.positional.push(arg)
    }
  }
  if (out.stateDir !== null && out.stateDir.trim() === '') {
    throw new Error('--state-dir must not be blank')
  }
  return out
}

// Parse the stdin frame. LF is the line separator; a CR at the end of the two
// header lines is tolerated for CRLF pipelines, the body itself stays verbatim
// bytes-decoded text.
function parseFrame(text) {
  const firstNl = text.indexOf('\n')
  if (firstNl === -1) return null
  const secondNl = text.indexOf('\n', firstNl + 1)
  if (secondNl === -1) return null
  const jobId = text.slice(0, firstNl).replace(/^\uFEFF/, '').replace(/\r$/, '')
  const token = text.slice(firstNl + 1, secondNl).replace(/\r$/, '')
  const body = text.slice(secondNl + 1)
  return { jobId, token, body }
}

async function readStdinCapped(cap) {
  const chunks = []
  let total = 0
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > cap) return { tooLarge: true }
    chunks.push(buf)
  }
  return { tooLarge: false, buffer: Buffer.concat(chunks) }
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    usage()
    process.exit(2)
  }
  if (args.help) {
    usage()
    process.exit(0)
  }
  if (args.positional.length > 0) {
    process.stderr.write('this CLI takes no positional arguments — jobId and token go in the stdin frame (see --help)\n')
    usage()
    process.exit(2)
  }

  const envConfig = loadConfig()
  if (args.stateDir === null && !envConfig.stateDirConfigured) {
    process.stderr.write("Set --state-dir or GROKBOT_BRIDGE_STATE_DIR to the Bot's private state directory\n")
    process.exit(2)
  }

  const { tooLarge, buffer } = await readStdinCapped(FRAME_CAP)
  if (tooLarge) {
    process.stderr.write(`frame exceeds the ${MAX_ANSWER_BYTES} byte answer cap\n`)
    process.exit(4)
  }
  const frame = parseFrame(buffer.toString('utf8'))
  if (frame === null) {
    process.stderr.write('malformed frame: expected jobId on line 1, token on line 2, answer body after that\n')
    process.exit(2)
  }
  if (!isValidJobId(frame.jobId)) {
    process.stderr.write('line 1 is not a valid job id\n')
    process.exit(2)
  }
  if (frame.token === '') {
    process.stderr.write('line 2 (reply token) must not be empty\n')
    process.exit(2)
  }
  if (Buffer.byteLength(frame.body, 'utf8') > MAX_ANSWER_BYTES) {
    process.stderr.write(`answer body exceeds the ${MAX_ANSWER_BYTES} byte cap\n`)
    process.exit(4)
  }

  const stateDir = args.stateDir ?? envConfig.stateDir
  const ledger = createLedger({ stateDir, redact: (text) => redact(text, envConfig) })
  await ledger.ensureDirs()

  try {
    const tokenHash = sha256hex(frame.token)
    const outcome = await ledger.submitAnswer({
      jobId: frame.jobId,
      providedTokenHash: tokenHash,
      body: frame.body,
      mode: args.failure ? 'failure' : 'success',
    })
    switch (outcome.disposition) {
      case 'accepted':
        process.stdout.write(`${JSON.stringify({ ok: true, jobId: frame.jobId, status: outcome.job?.status })}\n`)
        process.exit(0)
        break
      case 'invalid':
        process.stderr.write('token does not match this job — attempt archived, nothing changed\n')
        process.exit(3)
        break
      case 'missing':
        process.stderr.write('unknown job id — body archived as orphan, nothing changed\n')
        process.exit(5)
        break
      case 'late':
        process.stderr.write('job is already terminal — answer archived, not delivered\n')
        process.exit(5)
        break
      case 'too_large':
        process.stderr.write(`answer body exceeds the ${MAX_ANSWER_BYTES} byte cap\n`)
        process.exit(4)
        break
      case 'corrupt':
        process.stderr.write('ledger record is corrupt — nothing changed\n')
        process.exit(6)
        break
      default:
        process.stderr.write(`answer not accepted (${outcome.disposition})\n`)
        process.exit(5)
    }
  } catch (error) {
    process.stderr.write(`internal error: ${redact(String(error?.message ?? error), envConfig).slice(0, 200)}\n`)
    process.exit(6)
  }
}

main().catch((error) => {
  process.stderr.write(`internal error: ${redact(String(error?.message ?? error), loadConfig()).slice(0, 200)}\n`)
  process.exit(6)
})
