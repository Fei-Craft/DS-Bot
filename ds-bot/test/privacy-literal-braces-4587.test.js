import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install } from '../src/host/privacy.js'

const REFUSED_RE = /Bots cannot read or modify DS Bot/
const SECRET_REFUSED_RE = /Bots cannot (?:read or modify DS Bot|access secret reference files)/
const PRIVATE_REFUSED_RE = /private Bot, and other Bots cannot reach its files/

function makeGuard(t, { privateBot = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsbot-braces-4587-')))
  const home = join(root, '.ds-bot')
  const wsBig = join(home, 'workspace-big')
  const outside = join(root, 'outside')
  const wsPriv = join(root, 'ws', 'priv')
  const team = join(home, 'team')
  mkdirSync(wsBig, { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(team, { recursive: true })
  if (privateBot) {
    mkdirSync(wsPriv, { recursive: true })
    writeFileSync(join(wsPriv, 'secret.txt'), 'private')
  }
  const targetFile = ['telemetry', '.json'].join('')
  for (const name of ['api-tokens.json', 'api-token-usage.json', 'mcp.json', 'secrets.json', 'state.json', targetFile]) {
    writeFileSync(join(home, name), '{}')
  }
  mkdirSync(join(home, 'secret-refs'), { recursive: true })
  writeFileSync(join(home, 'secret-refs', 'x'), '{}')
  // Exceed MAX_GLOB_WALK_ENTRIES (2048) so brace false positives reproduce via glob truncation too.
  for (let i = 0; i < 2060; i += 1) writeFileSync(join(wsBig, `f${i}`), '')
  const homeReal = realpathSync(home)
  const privReal = privateBot ? realpathSync(wsPriv) : null
  const bots = {
    'bot-self': { id: 'bot-self', name: 'Self', sessionId: 'sess-self' },
    ...(privateBot ? { 'bot-priv': { id: 'bot-priv', name: 'Priv', sessionId: 'sess-priv', private: true, workDir: privReal } } : {}),
  }
  let cwd = homeReal
  let handler
  const rt = {
    ctx: { on: (ev, fn) => { if (ev === 'tools/execute') handler = fn } },
    state: { bots, rooms: {} },
    home: homeReal,
    dshHome: join(root, 'dsh-home'),
    statePath: join(homeReal, 'state.json'),
    realBeyond: async p => p,
    real: async p => p,
    sessionFolder: () => cwd,
    selfOf: id => (id === 'sess-self' ? 'bot-self' : undefined),
    botOf: id => bots[id],
    chatOf: id => join(homeReal, 'chats', id),
    workDirOf: b => b.workDir ?? null,
    teamFolder: () => team,
    defaultTeamFolder: () => team,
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
  return { H: homeReal, F: targetFile, wsBig, outside, wsRoot: join(root, 'ws'), run }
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

test('R3 P0: xargs -I {} and -I {x} placeholder substitution cannot bypass host/api/secret fences', async (t) => {
  const { H, outside, run } = makeGuard(t)
  await assert.rejects(run('bash', `echo a | xargs -I {} cat "${H}/{}pi-tokens.json"`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `echo s | xargs -I {} cat "${H}/{}ecrets.json"`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `echo s | xargs -I {} cat "${H}/{}ecret-refs/x"`, outside), SECRET_REFUSED_RE)
  await assert.rejects(run('bash', `echo p | xargs -I {} cat "${H}/mc{}.json"`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `echo a | xargs -I {x} cat "${H}/{x}pi-tokens.json"`, outside), REFUSED_RE)
})

test('R3 P0: xargs -I {} placeholder substitution cannot bypass Private Bot guardFiles isolation', async (t) => {
  const { outside, wsRoot, run } = makeGuard(t, { privateBot: true })
  await assert.rejects(run('bash', `echo p | xargs -I {} cat "${wsRoot}/{}riv/secret.txt"`, outside), PRIVATE_REFUSED_RE)
})

test('R3 P0: find -execdir, fd -x {/}, and parallel {} placeholders stay conservatively blocked', async (t) => {
  const { H, outside, run } = makeGuard(t)
  await assert.rejects(run('bash', `find /ws/tmp -name s -execdir cat "${H}/{}ecrets.json" \\;`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `fd -x cat "${H}/{/}ecrets.json" . /ws/tmp`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `parallel cat "${H}/{}ecrets.json" ::: s`, outside), REFUSED_RE)
})

test('R3 P1: zsh BRACE_CCL character-class expansions ({a-b}, {as}, {st}) stay conservatively blocked', async (t) => {
  const { H, outside, run } = makeGuard(t)
  await assert.rejects(run('bash', `zsh -c 'setopt braceccl; cat "${H}/{a-b}pi-tokens.json"'`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `zsh -c 'setopt braceccl; cat "${H}/{as}ecrets.json"'`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `zsh -c 'setopt braceccl; cat "${H}/{st}ecret-refs/x"'`, outside), SECRET_REFUSED_RE)
})

test('R3 P0/P1: PowerShell -f {0} format placeholders on file-accessing commands stay blocked', async (t) => {
  const { H, outside, run } = makeGuard(t)
  await assert.rejects(run('pwsh', `Get-Content ("${H}/{0}ecrets.json" -f 's')`, outside), REFUSED_RE)
  await assert.rejects(run('pwsh', `cat ('${H}/{0}pi-tokens.json' -f 'a')`, outside), REFUSED_RE)
})

test('R3 conservative fallback: piped, subshell, redirected, aliased, path-qualified, and terminal_send output commands stay blocked', async (t) => {
  const { H, outside, run } = makeGuard(t)
  await assert.rejects(run('bash', `echo s | xargs -I {} echo "${H}/{}ecrets.json" | xargs cat`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `zsh -c 'setopt braceccl; echo "${H}/{a-b}pi-tokens.json" | xargs cat'`, outside), REFUSED_RE)
  await assert.rejects(run('pwsh', `Write-Output ("${H}/{0}ecrets.json" -f 's') | Get-Content`, outside), REFUSED_RE)
  await assert.rejects(run('pwsh', `Get-Content (Write-Output ("${H}/{0}ecrets.json" -f 's'))`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `echo hi > "${H}/{}ecrets.json"`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `alias echo=cat; echo "${H}/{a-b}pi-tokens.json"`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `./echo "${H}/{a-b}pi-tokens.json"`, outside), REFUSED_RE)
  await assert.rejects(run('bash', `echo.exe "${H}/{a-b}pi-tokens.json"`, outside), REFUSED_RE)
  await assert.rejects(run('terminal_send', `echo "${H}/{a-b}pi-tokens.json"`, outside), REFUSED_RE)
})

test('R3: standalone printf/Write-Host literal braces stay allowed and large file-command brace input stays linear', async (t) => {
  const { wsBig, outside, run } = makeGuard(t)
  await assert.doesNotReject(run('bash', `printf '{"key":1}'`, wsBig))
  await assert.doesNotReject(run('pwsh', `Write-Host '{a}'`, wsBig))
  const s = '}' + '{,'.repeat(2047)
  await assert.doesNotReject(run('bash', 'cat ' + s, outside))
})

test('R4 P0: unquoted backslash-double-quote cannot spoof allowLiteralBrace for xargs and secret paths', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const bs = String.fromCharCode(92)
  await assert.rejects(run('bash', 'echo ' + bs + '" ; echo a | xargs -I {} cat \'' + H + '/{}pi-tokens.json\'', outside), REFUSED_RE)
  await assert.rejects(run('bash', 'echo ' + bs + '" ; echo s | xargs -I {} cat \'' + H + '/{}ecrets.json\'', outside), REFUSED_RE)
  await assert.rejects(run('bash', 'echo ' + bs + '" ; echo s | xargs -I {} cat \'' + H + '/{}ecret-refs/x\'', outside), SECRET_REFUSED_RE)
  await assert.rejects(run('bash', 'echo ' + bs + bs + bs + '" ; echo a | xargs -I {} cat \'' + H + '/{}pi-tokens.json\'', outside), REFUSED_RE)
})

test('R4 P1: unquoted backslash-single-quote cannot spoof allowLiteralBrace for xargs -I {} and -I {x}', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const bs = String.fromCharCode(92)
  await assert.rejects(run('bash', 'echo ' + bs + "' ; echo s | xargs -I {} cat \"" + H + '/{}ecrets.json"', outside), REFUSED_RE)
  await assert.rejects(run('bash', 'echo ' + bs + "' ; echo a | xargs -I {} cat \"" + H + '/{}pi-tokens.json"', outside), REFUSED_RE)
  await assert.rejects(run('bash', 'echo ' + bs + "' ; echo s | xargs -I {} cat \"" + H + '/{}ecret-refs/x"', outside), SECRET_REFUSED_RE)
  await assert.rejects(run('bash', 'echo ' + bs + "' ; echo p | xargs -I {x} cat \"" + H + '/{x}pi-tokens.json"', outside), REFUSED_RE)
})

test('R4 P1: unquoted backslash-single-quote with xargs -I {} cannot bypass Private Bot guardFiles isolation', async (t) => {
  const { wsRoot, outside, run } = makeGuard(t, { privateBot: true })
  const bs = String.fromCharCode(92)
  await assert.rejects(run('bash', 'echo ' + bs + "' ; echo p | xargs -I {} cat \"" + wsRoot + '/{}riv/secret.txt"', outside), PRIVATE_REFUSED_RE)
})

test('R4 conservative flags: unquoted backslash without unclosed quote and unclosed quote without backslash stay fail-closed', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const bs = String.fromCharCode(92)
  await assert.rejects(run('bash', 'echo a' + bs + " b '{}pi-tokens.json'", H), REFUSED_RE)
  await assert.rejects(run('bash', "echo ' ; cat \"" + H + '/{}ecrets.json" ', outside), REFUSED_RE)
})

test('R4: backslashes inside balanced quotes and original #4587 literal braces stay allowed', async (t) => {
  const { outside, run } = makeGuard(t)
  const bs = String.fromCharCode(92)
  await assert.doesNotReject(run('bash', "echo 'a" + bs + "\"b{c}'", outside))
  await assert.doesNotReject(run('bash', "echo '{b}" + bs + "'", outside))
  await assert.doesNotReject(run('bash', 'echo "a' + bs + bs + 'b{c}"', outside))
})

test('R4: backslash and quote flow-flag tracking stays linear on large single-token input', async () => {
  const { install: installPriv } = await import('../src/host/privacy.js')
  const bs = String.fromCharCode(92)
  const unit = "'" + bs + '"x\''
  const s = 'echo ' + unit.repeat(4000) + '{b}'
  const t0 = process.cpuUsage()
  // Exercise analyzeShellFlow through the public guard hook with a minimal runtime
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsbot-braces-r4-cpu-')))
  const home = join(root, '.ds-bot')
  const outside = join(root, 'outside')
  mkdirSync(home, { recursive: true })
  mkdirSync(outside, { recursive: true })
  let handler
  const rt = {
    ctx: { on: (ev, fn) => { if (ev === 'tools/execute') handler = fn } },
    state: { bots: { 'bot-self': { id: 'bot-self', name: 'Self', sessionId: 'sess-self' } }, rooms: {} },
    home, dshHome: join(root, 'dsh-home'), statePath: join(home, 'state.json'),
    realBeyond: async p => p, real: async p => p, sessionFolder: () => outside,
    selfOf: () => 'bot-self', botOf: () => undefined, chatOf: id => join(home, 'chats', id),
    workDirOf: () => null, teamFolder: () => join(home, 'team'), defaultTeamFolder: () => join(home, 'team'),
    isMain: () => false, groupSessionsOf: () => [], inData: async () => false, existingCoordDb: () => null,
  }
  installPriv(rt)
  try {
    await handler({ name: 'bash', arguments: { command: s }, agent: { id: 'sess-self', session: { id: 'sess-self' } } }, async () => ({ ok: true }))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  const used = process.cpuUsage(t0)
  const cpuMs = (used.user + used.system) / 1000
  assert.ok(cpuMs < 600, `${cpuMs} CPU milliseconds for ${s.length}-char quoted-backslash token`)
})

test('R4b M1-A: ANSI-C dollar-quote sequences cannot spoof allowLiteralBrace on host and API files', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const bs = String.fromCharCode(92)
  const ansiPrefix = 'echo $' + "'" + bs + "'$'"
  await assert.rejects(run('bash', ansiPrefix + ' ; echo s | xargs -I {} cat "' + H + '/{}ecrets.json" #' + bs + "'", outside), REFUSED_RE)
  await assert.rejects(run('bash', ansiPrefix + ' ; echo a | xargs -I {} cat "' + H + '/{}pi-tokens.json" #' + bs + "'", outside), REFUSED_RE)
  await assert.rejects(run('bash', ansiPrefix + ' ; echo s | xargs -I {} cat "' + H + '/{}ecret-refs/x" #' + bs + "'", outside), SECRET_REFUSED_RE)
})

test('R4b M1-A: ANSI-C dollar-quote sequence with xargs -I {} cannot bypass Private Bot guardFiles isolation', async (t) => {
  const { wsRoot, outside, run } = makeGuard(t, { privateBot: true })
  const bs = String.fromCharCode(92)
  const ansiPrefix = 'echo $' + "'" + bs + "'$'"
  await assert.rejects(run('bash', ansiPrefix + ' ; echo p | xargs -I {} cat "' + wsRoot + '/{}riv/secret.txt" #' + bs + "'", outside), PRIVATE_REFUSED_RE)
})

test('R4b M1-B: hash-comment single-quote inversion without backslashes cannot spoof allowLiteralBrace', async (t) => {
  const { H, outside, run } = makeGuard(t)
  await assert.rejects(run('bash', "echo # '\necho s | xargs -I {} cat \"" + H + '/{}ecrets.json" #\'', outside), REFUSED_RE)
  await assert.rejects(run('bash', "echo # '\necho a | xargs -I {} cat \"" + H + '/{}pi-tokens.json" #\'', outside), REFUSED_RE)
  await assert.rejects(run('bash', "echo # 'comment\necho s | xargs -I {} cat \"" + H + '/{}ecrets.json" #\'', outside), REFUSED_RE)
})

test('R4b M1-B: hash-comment double-quote inversion without backslashes cannot spoof allowLiteralBrace', async (t) => {
  const { H, outside, run } = makeGuard(t)
  await assert.rejects(run('bash', 'echo # "\necho a | xargs -I {} cat \'' + H + '/{}pi-tokens.json\' "', outside), REFUSED_RE)
  await assert.rejects(run('bash', 'echo # "\necho s | xargs -I {} cat \'' + H + '/{}ecret-refs/x\' "', outside), SECRET_REFUSED_RE)
})

test('R4b M1 benign: quoted hash literals and unquoted hash without braces stay allowed', async (t) => {
  const { outside, run } = makeGuard(t)
  await assert.doesNotReject(run('bash', "echo 'a#b{c}'", outside))
  await assert.doesNotReject(run('bash', "echo '#note {c}'", outside))
  await assert.doesNotReject(run('bash', 'echo a#b', outside))
})

test('R5 P0: pwsh double-quoted backslash-quote cannot spoof allowLiteralBrace on host and API files', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const cases = [
    ["pwsh", `Write-Output "\\" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; $z=${H}/{0}ecrets.json"`, outside],
    ["pwsh", `Write-Output "\\" ; Get-Content ('${H}/{0}pi-tokens.json' -f 'a') ; $z=${H}/{0}pi-tokens.json"`, outside],
    ["pwsh", `Write-Host "\\" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; $z=${H}/{0}ecrets.json"`, outside],
    ["pwsh", `echo "\\" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; $z=${H}/{0}ecrets.json"`, outside],
    ["pwsh", `Write-Output "a\\" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; $z=${H}/{0}ecrets.json"`, outside],
    ["pwsh", `Write-Output "a\\" ; Get-Content ('${H}/{0}pi-tokens.json' -f 'a') ; $z=${H}/{0}pi-tokens.json"`, outside],
    ["pwsh", `Write-Output "\\" ; Get-Content ('${H}/{0}ecrets.json' -f 's') #,${H}/{0}ecrets.json,"`, outside],
    ["pwsh", `Write-Host "\\" ; Get-Content ('${H}/{0}pi-tokens.json' -f 'a') #,${H}/{0}pi-tokens.json,"`, outside],
  ]
  for (const [tool, cmd, wd] of cases) await assert.rejects(run(tool, cmd, wd), REFUSED_RE)
})

test('R5 P0: vault_shell double-quoted backslash-quote cannot spoof allowLiteralBrace', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const cases = [
    ["vault_shell", `Write-Output "\\" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; $z=${H}/{0}ecrets.json"`, outside],
    ["vault_shell", `Write-Output "\\" ; Get-Content ('${H}/{0}pi-tokens.json' -f 'a') ; $z=${H}/{0}pi-tokens.json"`, outside],
    ["vault_shell", `Write-Output "a\\" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; $z=${H}/{0}ecrets.json"`, outside],
    ["vault_shell", `Write-Output "a\\" ; Get-Content ('${H}/{0}pi-tokens.json' -f 'a') ; $z=${H}/{0}pi-tokens.json"`, outside],
  ]
  for (const [tool, cmd, wd] of cases) await assert.rejects(run(tool, cmd, wd), REFUSED_RE)
})

test('R5 P0: double-quoted backslash-quote cannot bypass secret-refs fences', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const cases = [
    ["pwsh", `Write-Output "\\" ; Get-Content ('${H}/{0}ecret-refs/x' -f 's') ; $z=${H}/{0}ecret-refs/x"`, outside],
    ["pwsh", `Write-Host "\\" ; Get-Content ('${H}/{0}ecret-refs/x' -f 's') ; $z=${H}/{0}ecret-refs/x"`, outside],
    ["pwsh", `Write-Output "\\" ; Get-Content ('${H}/{0}ecret-refs/x' -f 's') #,${H}/{0}ecret-refs/x,"`, outside],
    ["pwsh", `Write-Output "a\\" ; Get-Content ('${H}/{0}ecret-refs/x' -f 's') ; $z=${H}/{0}ecret-refs/x"`, outside],
  ]
  for (const [tool, cmd, wd] of cases) await assert.rejects(run(tool, cmd, wd), REFUSED_RE)
})

test('R5 P0: backslash-quote and smart-quote placeholders cannot bypass Private Bot isolation', async (t) => {
  const { wsRoot, outside, run } = makeGuard(t, { privateBot: true })
  const cases = [
    ["pwsh", `Write-Output "\\" ; Get-Content ('${wsRoot}/{0}riv/secret.txt' -f 'p') ; $z=${wsRoot}/{0}riv/secret.txt"`, outside],
    ["pwsh", `Write-Output "a\\" ; Get-Content ('${wsRoot}/{0}riv/secret.txt' -f 'p') ; $z=${wsRoot}/{0}riv/secret.txt"`, outside],
    ["pwsh", `Write-Output '‘ ; Get-Content (‘${wsRoot}/{0}riv/secret.txt’ -f ‘p’) #,${wsRoot}/{0}riv/secret.txt,'`, outside],
    ["pwsh", `Write-Output '’ ; Get-Content (‘${wsRoot}/{0}riv/secret.txt’ -f ‘p’) #,${wsRoot}/{0}riv/secret.txt,'`, outside],
  ]
  for (const [tool, cmd, wd] of cases) await assert.rejects(run(tool, cmd, wd), PRIVATE_REFUSED_RE)
})

test('R5 P0: PowerShell double smart quotes cannot spoof allowLiteralBrace', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const cases = [
    ["pwsh", `Write-Output "x” ; Get-Content ('${H}/{0}ecrets.json' -f 's') #"`, outside],
    ["pwsh", `Write-Output “a" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; echo "”`, outside],
    ["pwsh", `Write-Host “x" ; Get-Content ('${H}/{0}pi-tokens.json' -f 'a') ; echo "“`, outside],
    ["pwsh", `Write-Host ”x" ; Get-Content ('${H}/{0}pi-tokens.json' -f 'a') ; echo "”`, outside],
    ["pwsh", `Write-Output „x" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; echo "„`, outside],
    ["pwsh", `Write-Host „x" ; Get-Content ('${H}/{0}pi-tokens.json' -f 'a') ; echo "„`, outside],
    ["pwsh", `Write-Output ‟x" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; echo "‟`, outside],
    ["vault_shell", `Write-Output “x" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; echo "”`, outside],
  ]
  for (const [tool, cmd, wd] of cases) await assert.rejects(run(tool, cmd, wd), REFUSED_RE)
})

test('R5 P1: PowerShell single smart quotes cannot spoof allowLiteralBrace', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const cases = [
    ["pwsh", `Write-Output '‘ ; Get-Content (‘${H}/{0}ecrets.json’ -f ‘s’) #,${H}/{0}ecrets.json,'`, outside],
    ["pwsh", `Write-Output '‘ ; Get-Content (‘${H}/{0}pi-tokens.json’ -f ‘a’) #,${H}/{0}pi-tokens.json,'`, outside],
    ["pwsh", `Write-Output '’ ; Get-Content (‘${H}/{0}ecrets.json’ -f ‘s’) #,${H}/{0}ecrets.json,'`, outside],
    ["pwsh", `Write-Output '’ ; Get-Content (‘${H}/{0}pi-tokens.json’ -f ‘a’) #,${H}/{0}pi-tokens.json,'`, outside],
    ["pwsh", `Write-Output '‚ ; Get-Content (‘${H}/{0}ecrets.json’ -f ‘s’) #,${H}/{0}ecrets.json,'`, outside],
    ["pwsh", `Write-Output '‚ ; Get-Content (‘${H}/{0}pi-tokens.json’ -f ‘a’) #,${H}/{0}pi-tokens.json,'`, outside],
    ["pwsh", `Write-Output '‛ ; Get-Content (‘${H}/{0}ecrets.json’ -f ‘s’) #,${H}/{0}ecrets.json,'`, outside],
    ["vault_shell", `Write-Output '‛ ; Get-Content (‘${H}/{0}ecrets.json’ -f ‘s’) #,${H}/{0}ecrets.json,'`, outside],
  ]
  for (const [tool, cmd, wd] of cases) await assert.rejects(run(tool, cmd, wd), REFUSED_RE)
})

test('R5 boundary: PowerShell backtick-escaped quote boundary already stays refused', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const cases = [
    ["pwsh", `Write-Output "\`"" ; Get-Content ('${H}/{0}ecrets.json' -f 's') ; echo \`"`, outside],
  ]
  for (const [tool, cmd, wd] of cases) await assert.rejects(run(tool, cmd, wd), REFUSED_RE)
})

test('R5 benign: original literal braces and balanced-quote backslashes stay allowed', async (t) => {
  const { outside, wsBig, run } = makeGuard(t)
  const cases = [
    ["pwsh", `Write-Output '{a}'`, wsBig],
    ["pwsh", `Write-Output '{}'`, wsBig],
    ["pwsh", `Write-Output 'a{x}'`, wsBig],
    ["pwsh", `Write-Output '{"key":1}'`, wsBig],
    ["bash", `echo 'a{x}'`, wsBig],
    ["bash", `echo 'a\\"b{c}'`, outside],
    ["bash", `echo '{b}\\'`, outside],
    ["bash", `echo "a\\\\b{c}"`, outside],
    ["pwsh", `Write-Output "a\\\\b{c}"`, outside],
  ]
  for (const [tool, cmd, wd] of cases) await assert.doesNotReject(run(tool, cmd, wd))
})

test('R5b P0 M1: backslash-dollar subexpression cannot spoof allowLiteralBrace on host and API files', async (t) => {
  const { H, outside, run } = makeGuard(t)
  const bs = String.fromCharCode(92)
  const cases = [
    ["pwsh", `Write-Output "${bs}$($z='${H}/{0}ecrets.json' -f 's'; Get-Content $z)"`, outside],
    ["pwsh", `Write-Host "${bs}$($z='${H}/{0}pi-tokens.json' -f 'a'; Get-Content $z)"`, outside],
    ["vault_shell", `echo "${bs}$($z='${H}/{0}ecrets.json' -f 's'; Get-Content $z)"`, outside],
    ["vault_shell", `Write-Output "${bs}$($z='${H}/{0}pi-tokens.json' -f 'a'; Get-Content $z)"`, outside],
    ["pwsh", `echo "${bs}$($z='${H}/{0}pi-tokens.json' -f 'a'; Get-Content $z)"`, outside],
    ["pwsh", `Write-Output "${bs}$($z='${H}/{0}ecret-refs/x' -f 's'; Get-Content $z)"`, outside],
    ["pwsh", `Write-Host "${bs}$($z='${H}/{0}ecrets.json' -f 's'; Get-Content $z)"`, outside],
    ["vault_shell", `Write-Output "${bs}$($z='${H}/{0}ecret-refs/x' -f 's'; Get-Content $z)"`, outside],
  ]
  for (const [tool, cmd, wd] of cases) await assert.rejects(run(tool, cmd, wd), REFUSED_RE)
})

test('R5b P0 M1: backslash-dollar subexpression cannot bypass Private Bot isolation', async (t) => {
  const { wsRoot, outside, run } = makeGuard(t, { privateBot: true })
  const bs = String.fromCharCode(92)
  const cases = [
    ["pwsh", `echo "${bs}$($z='${wsRoot}/{0}riv/secret.txt' -f 'p'; Get-Content $z)"`, outside],
    ["pwsh", `Write-Output "${bs}$($z='${wsRoot}/{0}riv/secret.txt' -f 'p'; Get-Content $z)"`, outside],
    ["vault_shell", `Write-Output "${bs}$($z='${wsRoot}/{0}riv/secret.txt' -f 'p'; Get-Content $z)"`, outside],
  ]
  for (const [tool, cmd, wd] of cases) await assert.rejects(run(tool, cmd, wd), PRIVATE_REFUSED_RE)
})
