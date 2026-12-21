// A fake Claude Code that accepts --effort for low/medium/high but rejects one
// specific value ('max') the way commander does: an "argument 'x' is invalid"
// stderr line and exit 1 before `system/init`. Every run with an accepted level
// (or with no --effort) behaves like the current CLI. It appends each argv to a
// file so a test can prove the route kept working after one value was refused.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const [stateFile, argvFile] = process.argv.slice(2, 4)
let run = 0
try { run = Number(readFileSync(stateFile, 'utf8')) } catch {}
run += 1
writeFileSync(stateFile, String(run))
appendFileSync(`${argvFile}`, `${JSON.stringify(process.argv.slice(2))}\n`)

const at = process.argv.indexOf('--effort')
const level = at === -1 ? undefined : process.argv[at + 1]
if (level !== undefined && !['low', 'medium', 'high'].includes(level)) {
  process.stderr.write(`error: option '--effort <level>' argument '${level}' is invalid. Allowed choices are low, medium, high.\n`)
  process.exit(1)
}

const sessionId = `claude-${Math.random().toString(36).slice(2)}`
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

let inited = false
let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  rest += chunk
  let at2
  while ((at2 = rest.indexOf('\n')) !== -1) {
    const line = rest.slice(0, at2).trim()
    rest = rest.slice(at2 + 1)
    if (line === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.type !== 'user') continue
    if (!inited) {
      inited = true
      send({ type: 'system', subtype: 'init', session_id: sessionId })
    }
    const text = (message.message?.content ?? []).map(block => block.text ?? '').join('\n')
    send({ type: 'assistant', message: { content: [{ type: 'text', text: `ok: ${text.slice(0, 60)}` }] } })
    send({ type: 'result', subtype: 'success', session_id: sessionId, result: 'ok', usage: { input_tokens: 3, output_tokens: 1 } })
  }
})
