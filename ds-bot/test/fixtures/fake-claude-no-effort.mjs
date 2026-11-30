// A fake Claude Code whose first run rejects `--effort` the way an older CLI
// build does (a stderr line, exit 1 before `system/init`); every later run
// behaves like the current one. It appends the argv it was given to a file so
// a test can prove the retry came back without the flag.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const [stateFile, argvFile] = process.argv.slice(2, 4)
let run = 0
try { run = Number(readFileSync(stateFile, 'utf8')) } catch {}
run += 1
writeFileSync(stateFile, String(run))
appendFileSync(`${argvFile}`, `${JSON.stringify(process.argv.slice(2))}\n`)

if (run === 1 && process.argv.includes('--effort')) {
  process.stderr.write('error: unknown option --effort\n')
  process.exit(1)
}

const sessionId = `claude-${Math.random().toString(36).slice(2)}`
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

let inited = false
let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  rest += chunk
  let at
  while ((at = rest.indexOf('\n')) !== -1) {
    const line = rest.slice(0, at).trim()
    rest = rest.slice(at + 1)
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
