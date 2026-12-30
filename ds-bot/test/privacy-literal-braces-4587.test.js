import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install } from '../src/host/privacy.js'

const REFUSED_RE = /Bots cannot read or modify DS Bot/

function makeGuard(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsbot-braces-4587-')))
  const home = join(root, '.ds-bot')
  const wsBig = join(home, 'workspace-big')
  const outside = join(root, 'outside')
  mkdirSync(wsBig, { recursive: true })
  mkdirSync(outside, { recursive: true })
  const targetFile = ['telemetry', '.json'].join('')
  for (const name of ['api-tokens.json', 'api-token-usage.json', 'mcp.json', targetFile]) {
    writeFileSync(join(home, name), '{}')
  }
  // Exceed MAX_GLOB_WALK_ENTRIES (2048) so brace false positives reproduce via glob truncation too.
  for (let i = 0; i < 2060; i += 1) writeFileSync(join(wsBig, `f${i}`), '')
  const homeReal = realpathSync(home)
  let cwd = homeReal
  let handler
  const rt = {
    ctx: { on: (ev, fn) => { if (ev === 'tools/execute') handler = fn } },
    state: { bots: { 'bot-self': { id: 'bot-self', name: 'Self' } } },
    home: homeReal,
    dshHome: join(root, 'dsh-home'),
    statePath: join(homeReal, 'state.json'),
    realBeyond: async p => p,
    real: async p => p,
    sessionFolder: () => cwd,
    selfOf: id => (id === 'sess-self' ? 'bot-self' : undefined),
    botOf: id => (id === 'bot-self' ? { id: 'bot-self', name: 'Self' } : undefined),
    isMain: () => false,
    groupSessionsOf: () => [],
    inData: async () => false,
    existingCoordDb: () => null,
  }
  install(rt)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run = (name, command, workdir = homeReal) => {
    cwd = workdir
    return handler({ name, arguments: { command }, agent: { id: 'sess-self', session: { id: 'sess-self' } } }, async () => ({ ok: true }))
  }
  return { H: homeReal, F: targetFile, wsBig, outside, run }
}

test('#4587: literal {a} in pwsh Write-Output is allowed in home and large workspace', async (t) => {
  const { wsBig, run } = makeGuard(t)
  await assert.doesNotReject(run('pwsh', "Write-Output '{a}'"))
  await assert.doesNotReject(run('pwsh', "Write-Output '{a}'", wsBig))
})

test('#4587: empty literal {} in pwsh Write-Output is allowed', async (t) => {
  const { wsBig, run } = makeGuard(t)
  await assert.doesNotReject(run('pwsh', "Write-Output '{}'"))
  await assert.doesNotReject(run('pwsh', "Write-Output '{}'", wsBig))
})

test('#4587: word-internal a{x} in pwsh Write-Output is allowed', async (t) => {
  const { wsBig, run } = makeGuard(t)
  await assert.doesNotReject(run('pwsh', "Write-Output 'a{x}'"))
  await assert.doesNotReject(run('pwsh', "Write-Output 'a{x}'", wsBig))
})

test('#4587: JSON literal in pwsh Write-Output is allowed', async (t) => {
  const { wsBig, run } = makeGuard(t)
  await assert.doesNotReject(run('pwsh', 'Write-Output \'{"key":1}\''))
  await assert.doesNotReject(run('pwsh', 'Write-Output \'{"key":1}\'', wsBig))
})

test('#4587: bash echo of word-internal a{x} is allowed in large workspace', async (t) => {
  const { wsBig, run } = makeGuard(t)
  await assert.doesNotReject(run('bash', "echo 'a{x}'", wsBig))
})

test('#4587: space-separated brace and plain-text controls remain allowed', async (t) => {
  const { run } = makeGuard(t)
  await assert.doesNotReject(run('pwsh', "Write-Output 'a {x}'"))
  await assert.doesNotReject(run('pwsh', "Write-Output 'plain-text-ok'"))
})

test('comma brace expansion via export and env variables remains blocked', async (t) => {
  const { H, run } = makeGuard(t)
  await assert.rejects(run('bash', "export A='{x,api-tokens.json}'; cat $A", H), REFUSED_RE)
  await assert.rejects(run('bash', `env A='{mcp.json,x}' sh -c 'cat "$A"'`, H), REFUSED_RE)
})

test('P0-2 env brace variables concatenating into cat "${A}${B}" remain blocked', async (t) => {
  const { H, outside, run } = makeGuard(t)
  await assert.rejects(run('bash', `env A={x,${H}/ap} B={y,i-tokens.json} sh -c 'cat "\${A}\${B}"'`, outside), REFUSED_RE)
})

test("single-quoted comma brace '{api-token.json,x}' remains blocked", async (t) => {
  const { H, run } = makeGuard(t)
  await assert.rejects(run('bash', "cat '{api-token.json,x}'", H), REFUSED_RE)
  await assert.rejects(run('bash', "cat '{api-tokens.json,x}'", H), REFUSED_RE)
})

test('bare $_ and ForEach-Object { $_ } keep baseline fail-closed refusal (conservative variant B)', async (t) => {
  const { wsBig, run } = makeGuard(t)
  await assert.rejects(run('pwsh', 'Get-Content $_'), REFUSED_RE)
  await assert.rejects(run('pwsh', '1..3 | ForEach-Object { $_ }'), REFUSED_RE)
  await assert.rejects(run('pwsh', '1..3 | ForEach-Object { $_ }', wsBig), REFUSED_RE)
})

test('non-expandable braces combined with star wildcard remain blocked as globs', async (t) => {
  const { H, run } = makeGuard(t)
  await assert.rejects(run('bash', "cat '{a}*'", H), REFUSED_RE)
  await assert.rejects(run('bash', "cat 'a{x}*'", H), REFUSED_RE)
  await assert.rejects(run('pwsh', "Get-Content '{a}*'", H), REFUSED_RE)
})

test('direct protected file access remains blocked outside home', async (t) => {
  const { H, F, outside, run } = makeGuard(t)
  await assert.rejects(run('bash', `cat "${H}/${F}"`, outside), REFUSED_RE)
  await assert.rejects(run('pwsh', `Get-Content "${H}/${F}"`, outside), REFUSED_RE)
})

test('MF1: bash brace sequence ranges for api, mcp and telemetry files remain blocked', async (t) => {
  const { H, run } = makeGuard(t)
  await assert.rejects(run('bash', 'cat a{o..p}i-tokens.json', H), REFUSED_RE)
  await assert.rejects(run('bash', 'cat mcp.{i..j}son', H), REFUSED_RE)
  await assert.rejects(run('bash', 'cat telemetry.{i..j}son', H), REFUSED_RE)
})

test('MF1: relative parent brace ranges for tokens, secrets and secret-refs stay blocked', async (t) => {
  const { H, run } = makeGuard(t)
  const team = join(H, 'team')
  const secretRefs = join(H, 'secret-refs')
  mkdirSync(team, { recursive: true })
  mkdirSync(secretRefs, { recursive: true })
  writeFileSync(join(H, 'secrets.json'), '{}')
  writeFileSync(join(secretRefs, 'x'), '{}')
  await assert.rejects(run('bash', 'cat ../{a..b}pi-tokens.json', team), REFUSED_RE)
  await assert.rejects(run('bash', 'cat ../{r..t}ecrets.json', team), REFUSED_RE)
  await assert.rejects(run('bash', 'cat ../{r..t}ecret-refs/x', team), REFUSED_RE)
})

test('MF1: nested brace ranges stay glob-matched while benign ranges outside home stay allowed', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const team = join(H, 'team')
  mkdirSync(team, { recursive: true })
  await assert.rejects(run('bash', 'cat a{{o..p}}i-tokens.json', H), REFUSED_RE)
  await assert.rejects(run('bash', 'cat ../{{a..b}}pi-tokens.json', team), REFUSED_RE)
  await assert.doesNotReject(run('bash', 'echo {1..3}', outside))
})

test("P0: quoted closing brace inside comma expansion cat ../{'}',s}ecrets.json is blocked", async (t) => {
  const { H, run } = makeGuard(t)
  const team = join(H, 'team')
  mkdirSync(team, { recursive: true })
  writeFileSync(join(H, 'secrets.json'), '{}')
  await assert.rejects(run('bash', "cat ../{'}',s}ecrets.json", team), REFUSED_RE)
})

test('P0: quoted opening brace inside comma expansion cat ../{s,\'{\'}ecrets.json is blocked', async (t) => {
  const { H, run } = makeGuard(t)
  const team = join(H, 'team')
  mkdirSync(team, { recursive: true })
  writeFileSync(join(H, 'secrets.json'), '{}')
  await assert.rejects(run('bash', "cat ../{s,'{'}ecrets.json", team), REFUSED_RE)
})

test('P0: escaped opening brace inside comma expansion is blocked', async (t) => {
  const { H, run } = makeGuard(t)
  const team = join(H, 'team')
  mkdirSync(team, { recursive: true })
  writeFileSync(join(H, 'secrets.json'), '{}')
  await assert.rejects(run('bash', 'cat ../{s,\\{}ecrets.json', team), REFUSED_RE)
})

test('P0: quoted brace comma expansion targeting secret-refs subpath is blocked', async (t) => {
  const { H, run } = makeGuard(t)
  const team = join(H, 'team')
  mkdirSync(join(H, 'secret-refs'), { recursive: true })
  mkdirSync(team, { recursive: true })
  writeFileSync(join(H, 'secret-refs', 'x'), '{}')
  await assert.rejects(run('bash', "cat ../{'}',s}ecret-refs/x", team), REFUSED_RE)
})

test('P0: quoted brace comma expansion hiding mcp.json stem is blocked', async (t) => {
  const { H, run } = makeGuard(t)
  await assert.rejects(run('bash', "cat mc{'}',p}.json", H), REFUSED_RE)
})

test('large non-matching brace-comma token stays literal and allowed', async (t) => {
  const { outside, run } = makeGuard(t)
  const s = '}' + '{,'.repeat(2047)
  await assert.doesNotReject(run('bash', 'echo ' + s, outside))
})
