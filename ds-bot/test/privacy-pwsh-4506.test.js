import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { expandShellExprVariantsWithMeta } from '../src/host/privacy.js'
import { fakeContext } from './fake-ctx.js'

const PRIVATE_BOT = 'd1a40000-1111-4222-8333-444444444444'
const API_BLOCK_MSG = /Bots cannot read or modify DS Bot API token, audit, or telemetry consent files\./
const HOST_BLOCK_MSG = /Bots cannot read or modify DS Bot host state, secret store, credential, or database files\./

async function startEnv({ privateBot = false } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-privacy-4506-')))
  const dsh = join(root, 'DSH')
  const home = join(dsh, 'bot')
  const team = join(home, 'workspace')
  const project = join(root, 'DSH_Workspace', 'proj', 'sub')
  const diary = join(root, 'diary')
  for (const dir of [team, project, ...(privateBot ? [diary] : []), join(home, 'api-uploads')]) {
    mkdirSync(dir, { recursive: true })
  }
  if (privateBot) writeFileSync(join(diary, 'notes.txt'), 'secret')
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    privateArchives: [],
    workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
      ...(privateBot
        ? { [PRIVATE_BOT]: { id: PRIVATE_BOT, name: 'Diary', role: 'Notes', sessionId: PRIVATE_BOT, createdAt: 3, workDir: diary, private: true } }
        : {}),
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))

  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dsh

  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, header: { cwd: sessionId === PRIVATE_BOT ? diary : project }, requestHeader: () => undefined, deriveMessages: () => [] },
        status: 'idle',
        followup() {},
        steer() {},
        inject() {},
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove() {} },
      })
    }
    return agents.get(sessionId)
  }
  const registry = new Map([['w1', { id: 'w1', path: team, title: 'DS Bot' }]])
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => registry.get(id),
      list: () => [...registry.values()],
      resolveByPath: async path => [...registry.values()].find(workspace => workspace.path === path),
      create: async (path) => {
        const workspace = { id: 'w-new', path, title: 'DS Bot' }
        registry.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: '00000001-1111-4222-8333-444444444444' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  const guard = ctx.listeners.get('tools/execute')[0]
  const run = async (toolName, args, sessionId = 'b') => {
    let ran = false
    const exec = { name: toolName, arguments: args, agent: agentOf(sessionId), callId: 'c1', signal: AbortSignal.timeout(60_000) }
    try {
      await guard(exec, async () => { ran = true })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }
  const stop = async () => {
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  return { root, dsh, home, project, diary, run, stop }
}

const SANDBOX_QUERY_FULL = [
  "$ErrorActionPreference='Stop'",
  "$pk=@(Get-AppxPackage -Name '*Sandbox*' -ErrorAction SilentlyContinue)",
  'Write-Output ("SANDBOX_PACKAGE_COUNT="+$pk.Count)',
  'foreach($x in $pk){',
  '  Write-Output ("Name="+$x.Name+" Publisher="+$x.Publisher+" Version="+$x.Version+" Arch="+$x.Architecture+" InstallLocation="+$x.InstallLocation+" Status="+$x.Status)',
  '  $inst=$x.InstallLocation',
  '  if($inst){',
  '    foreach($cand in @("$inst\\wsb.exe","$inst\\WindowsSandboxClient.exe","$inst\\WindowsSandbox.exe")){',
  '      if(Test-Path -LiteralPath $cand){ $ci=Get-Item -LiteralPath $cand; Write-Output ("  ENTRY "+$cand+" len="+$ci.Length+" ver="+$ci.VersionInfo.FileVersion+" company="+$ci.VersionInfo.CompanyName+" desc="+$ci.VersionInfo.FileDescription) }',
  '    }',
  '  }',
  '}',
].join('\n')

const SANDBOX_QUERY_LINE9 = SANDBOX_QUERY_FULL.split('\n')[8]

test('PowerShell conditional var referenced 4x in one expression does not false-positive guardApiFiles (#4506)', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)

  const allowed = async (tool, command, workdir = project) => {
    const args = workdir === undefined ? { command } : { command, workdir }
    const res = await run(tool, args)
    assert.deepEqual(res, { ran: true }, `expected allowed (${tool}): ${command}\nactual: ${JSON.stringify(res)}`)
  }

  // Exact verbatim Windows Sandbox package query from #4506, with and without explicit workdir.
  await allowed('pwsh', SANDBOX_QUERY_FULL, project)
  await allowed('pwsh', SANDBOX_QUERY_FULL, undefined)
  // Isolated line 9 (4x $ci inside conditional block).
  await allowed('pwsh', SANDBOX_QUERY_LINE9, project)
  // Equivalent plainPowerShellAsPosix if/else branch repeated 4x (${psv_a}).
  await allowed('pwsh', "if ($x) { $a = 'one' } else { $a = 'two' }; Write-Output (\"$a-$a-$a-$a\")", project)
  // Consistent binding across pure bare/braced and exact-case $env:/${env:} forms.
  await allowed('pwsh', "if (Test-Path 'foo') { $ci = Get-Item 'foo'; Write-Output (\"a=\"+$ci.Length+\" b=\"+${ci}.Name+\" c=\"+$ci.FullName+\" d=\"+${ci}.Extension) }", project)
  await allowed('pwsh', "if (Test-Path 'foo') { $env:CI = 'one' } else { $env:CI = 'two' }; $env:ci = 'other'; Write-Output (\"a=\"+$env:CI+\" b=\"+${env:CI}+\" c=\"+$env:ci+\" d=\"+${env:ci})", project)
})

test('PowerShell and bash var-binding preserves fail-closed protection on real threats and overflows (#4506)', async (t) => {
  const { run, home, project, stop } = await startEnv({ privateBot: false })
  t.after(stop)

  const blocked = async (tool, command, pattern) => {
    const res = await run(tool, { command, workdir: project })
    assert.equal(res.ran, false, `expected blocked (${tool}): ${command}`)
    if (pattern) assert.match(res.error, pattern, `unexpected error for ${command}: ${res.error}`)
  }

  // 1. Distinct conditional variables (2^4 = 16 > MAX_EXPAND_VARIANTS = 8) still overflow fail-closed.
  await blocked(
    'pwsh',
    'if($x){ $a=Get-Item foo; $b=Get-Item bar; $c=Get-Item baz; $d=Get-Item qux; Write-Output ("x="+$a.Len+" y="+$b.Len+" z="+$c.Len+" w="+$d.Len) }',
    API_BLOCK_MSG,
  )

  // 2. Single variable assigned 9 distinct values (exceeding MAX_EXPAND_VARIANTS = 8) stays fail-closed.
  const nineWay = "$x = '9'; if ($x -eq '1') { $v = 'a1' } elseif ($x -eq '2') { $v = 'a2' } elseif ($x -eq '3') { $v = 'a3' } elseif ($x -eq '4') { $v = 'a4' } elseif ($x -eq '5') { $v = 'a5' } elseif ($x -eq '6') { $v = 'a6' } elseif ($x -eq '7') { $v = 'a7' } elseif ($x -eq '8') { $v = 'a8' } else { $v = 'a9' }; Get-Item (\"p=\"+$v+\" q=\"+$v+\" r=\"+$v+\" s=\"+$v)"
  await blocked('pwsh', nineWay, API_BLOCK_MSG)
  await blocked(
    'bash',
    'v=a1; if c1; then v=a2; elif c2; then v=a3; elif c3; then v=a4; elif c4; then v=a5; elif c5; then v=a6; elif c6; then v=a7; elif c7; then v=a8; elif c8; then v=a9; fi; cat "$v/$v/$v/$v"',
    API_BLOCK_MSG,
  )

  // 3. Conditional variable assigned a protected path (even via split tokens / relative ..) stays blocked when repeated 4x.
  await blocked(
    'pwsh',
    "if($x){ $ci='../../../DSH/bot/api-'+'uploads'; Write-Output (\"a=\"+$ci+\" b=\"+$ci+\" c=\"+$ci+\" d=\"+$ci) }",
    API_BLOCK_MSG,
  )
  await blocked(
    'pwsh',
    `if($x){ $ci='${join(home, 'api-uploads').replace(/\\/g, '/')}'; Get-Content ("$ci/$ci/$ci/$ci") }`,
    API_BLOCK_MSG,
  )
  await blocked(
    'pwsh',
    "if($x){ $ci='../../../DSH/bot/state.json'; Get-Content $ci }",
  )
  await blocked(
    'pwsh',
    `if($x){ $d='../../../DSH/bot'; $f='state.json'; Get-Content "$d/$f" }`,
  )

  // 4. Loop-widened variable (SHELL_VAR_INDETERMINATE) referenced 4x stays fail-closed.
  await blocked(
    'bash',
    'p=safe; for x in a b; do p="$p/$x"; done; cat "$p/$p/$p/$p"',
    API_BLOCK_MSG,
  )

  // 5. Same-drive root globs stay blocked.
  await blocked('pwsh', "Get-Content '/**/*.VersionInfo.FileDescription'", API_BLOCK_MSG)
  await blocked('pwsh', "Get-Content '/**'", API_BLOCK_MSG)

  // 6. POSIX case-sensitive distinct variables ($a, $A, $b, $B) still overflow (2^4 = 16 > 8).
  await blocked(
    'bash',
    'if cond; then a=1; A=2; b=3; B=4; fi; echo x; cat "x=$a-$A-$b-$B"',
    API_BLOCK_MSG,
  )

  // 7. Output-length overflow (> 4096) with a repeated conditional variable stays fail-closed.
  const longLit = 'A'.repeat(2500)
  await blocked(
    'bash',
    `if cond; then big='${longLit}'; fi; cat "$big$big"`,
    API_BLOCK_MSG,
  )

  // 8. Braced non-pure parameter operator (${x:+safe}) does not poison later $x binding.
  await blocked(
    'bash',
    'if cond; then x="../../../DSH/bot"; fi; cat "${x:+safe}/$x/state.json"',
  )

  // 9. Protected directory assigned in else branch or repeated 4x stays blocked.
  await blocked(
    'pwsh',
    "if($x){ $ci='safe' } else { $ci='../../../DSH/bot/state.json' }; Get-Content (\"$ci\")",
  )
  await blocked(
    'pwsh',
    "if($x){ $ci='../../../DSH/bot/state.json' }; Get-Content (\"a=$ci&b=$ci&c=$ci&d=$ci\")",
  )
  await blocked(
    'pwsh',
    "if($x){ $ci='../../../DSH/bot/api-'+'uploads' }; Get-Content (\"$ci/$ci/$ci/$ci\")",
    API_BLOCK_MSG,
  )
  await blocked(
    'pwsh',
    "if($x){ $ci='safe' } else { $ci='../../../DSH/bot/api-'+'uploads' }; Get-Content (\"$ci-$ci-$ci-$ci\")",
    API_BLOCK_MSG,
  )
  await blocked(
    'pwsh',
    "if($x){ $env:CI='../../../DSH/bot/api-'+'uploads' }; Get-Content (\"a=\"+$env:CI+\" b=\"+${env:CI})",
    API_BLOCK_MSG,
  )
  await blocked(
    'pwsh',
    "if($x){ $ci='../../../DSH/bot/api-'+'uploads' }; Get-Content (\"a=\"+$ci+\" b=\"+%CI%\" c=\"+${ci})",
    API_BLOCK_MSG,
  )
})

test('Non-Windows PowerShell $env: / ${env:} case-sensitive vars do not cross-bind (#4506 R2 P0)', { skip: process.platform === 'win32' }, async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)

  const blocked = async (command) => {
    const res = await run('pwsh', { command, workdir: project })
    assert.equal(res.ran, false, `expected blocked: ${command}\nactual: ${JSON.stringify(res)}`)
  }

  // Devin P0 verbatim attack: conditional multi-value $env:CI followed by distinct $env:ci.
  await blocked("if($true){ $env:CI='z/' } else { $env:CI='q/' }; $env:ci='x/../'; Get-Content \"$env:CI$env:ci../../../../DSH/bot/state.json\"")
  // Braced ${env:...} variants of the same cross-case collision.
  await blocked("if($true){ $env:CI='z/' } else { $env:CI='q/' }; $env:ci='x/../'; Get-Content \"${env:CI}${env:ci}../../../../DSH/bot/state.json\"")
  await blocked("if($true){ ${env:CI}='z/' } else { ${env:CI}='q/' }; ${env:ci}='x/../'; Get-Content \"${env:CI}$env:ci../../../../DSH/bot/state.json\"")
  await blocked("if($true){ ${env:CI}='z/' } else { ${env:CI}='q/' }; ${env:ci}='x/../'; Get-Content \"$env:CI${env:ci}../../../../DSH/bot/state.json\"")
})

test('PowerShell $env: and cmd %VAR% keep separate per-expression binding namespaces (#4506 R2)', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)

  // Cross-syntax bindings must not merge %CI% into $env:CI's branch choice (or vice versa):
  // independent %CI% branches stay fail-closed (and overflow safely) instead of being dropped.
  const res = await run('pwsh', {
    command: "if($x){ $env:CI='safe-a' } else { $env:CI='safe-b' }; Get-Content \"$env:CI/%CI%/%CI%/%CI%/%CI%/../../../../DSH/bot/state.json\"",
    workdir: project,
  })
  assert.equal(res.ran, false)
})

test('Distinct single-use variables with <=8 unique texts never drop protected expansions or false-positive (#4506 R3)', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)

  // Margo 65f76a97a4b3 attack: protected expansion must not be lost behind state-cap truncation or */*.bak glob.
  const attack = 'a=safe; b=; c=; d=state.json; if c1; then a=../../../DSH/bot/; fi; if c2; then b=x; fi; if c3; then c=x; fi; if c4; then d=xstate.json; fi; cat "$a$b$c$d.bak"'
  const attackRes = await run('bash', { command: attack, workdir: project })
  assert.equal(attackRes.ran, false, `expected blocked: ${attack}\nactual: ${JSON.stringify(attackRes)}`)

  // Benign control with only 5 unique expanded texts must stay allowed without false overflow.
  const benign = 'a=; b=; c=; d=; if c1; then a=x; fi; if c2; then b=x; fi; if c3; then c=x; fi; if c4; then d=x; fi; cat "$a$b$c$d"'
  const benignRes = await run('bash', { command: benign, workdir: project })
  assert.deepEqual(benignRes, { ran: true }, `expected benign allowed: ${benign}\nactual: ${JSON.stringify(benignRes)}`)

  // Multi-repeat variables with .bak tail still fail closed on truncation (never narrow *.bak-only bypass).
  const multiRepeat = 'p=safe; q=ok; if c1; then p=../../../DSH/bot/; fi; if c2; then p=z/; fi; if c3; then q=x/; fi; if c4; then q=state.json; fi; cat "$p$q$p$q.bak"'
  const mrRes = await run('bash', { command: multiRepeat, workdir: project })
  assert.equal(mrRes.ran, false, `expected multi-repeat .bak blocked: ${multiRepeat}\nactual: ${JSON.stringify(mrRes)}`)
})

test('$env: / ${env:} and %VAR% never share case-folded binding keys across platforms (#4506 R3)', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)

  // Keep the leading `../../../D` separate from the trailing `SH/bot/...` so neither the
  // assignment RHS nor any literal token resolves to a protected path on its own, and
  // reference the first variable twice so bindKey (refCounts >= 2) is actually activated.
  const cases = [
    [
      "$p='../../../D'; if($x){ $env:CI='x/../' } else { $env:CI='y/../' }; $env:ci='SH/bot/state.json/'; Get-Content \"$env:CI$env:CI$p$env:ci\"",
      HOST_BLOCK_MSG,
    ],
    [
      "$p='../../../D'; if($x){ $env:CI='x/../' } else { $env:CI='y/../' }; $env:ci='SH/bot/state.json/'; Get-Content \"${env:CI}${env:CI}$p${env:ci}\"",
      HOST_BLOCK_MSG,
    ],
    [
      "if($x){ $env:CI='x/../' } else { $env:CI='y/../' }; $env:ci='SH/bot/state.json/'; Get-Content \"%CI%%CI%../../../D%ci%\"",
      HOST_BLOCK_MSG,
    ],
    [
      "if($x){ $env:ci='x/../' } else { $env:ci='y/../' }; $env:CI='SH/bot/api-uploads/'; Get-Content \"%ci%%ci%../../../D%CI%\"",
      API_BLOCK_MSG,
    ],
  ]
  for (const [command, msgPattern] of cases) {
    const res = await run('pwsh', { command, workdir: project })
    assert.equal(res.ran, false, `expected blocked on all platforms: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, msgPattern, `unexpected guard message for ${command}: ${res.error}`)
  }
})

test('Private Bot guard stays intact with repeated conditional variable binding (#4506)', async (t) => {
  const { run, project, diary, stop } = await startEnv({ privateBot: true })
  t.after(stop)
  const diaryRel = '../../../diary/notes.txt'
  assert.ok(join(project, diaryRel).endsWith(join('diary', 'notes.txt')))
  assert.ok(diary.length > 0)
  const blocked = async (tool, command) => {
    const res = await run(tool, { command, workdir: project })
    assert.equal(res.ran, false, `expected blocked (${tool}): ${command}`)
    assert.match(res.error, /private Bot/)
  }
  await blocked('pwsh', `if($x){ $ci='${diaryRel}'; Get-Content ("$ci") }`)
  await blocked('bash', `if cond; then x='${diaryRel}'; fi; cat "\${x:+safe}/$x"`)
})


test('expandShellExprVariantsWithMeta text-cap overflow uses full wildcard and counts only effective refs (#4506 R3b)', () => {
  // 9 unique texts where the 9th (../../../DSH/bot/state.json) is cut by MAX_EXPAND_VARIANTS=8,
  // leaving tail `.bak` — wildcard must be full '/**', never narrow '/**/*.bak'.
  const localVars = new Map([
    ['a', ['ok/', '../../../DSH/bot/']],
    ['b', ['', 'x', 'y', 'z']],
    ['c', ['state.json', 'extra']],
  ])
  const meta = expandShellExprVariantsWithMeta('$a$b$c.bak', { home: '/tmp' }, '/tmp', localVars)
  assert.equal(meta.indeterminate, true)
  assert.equal(meta.values.length, 8)
  assert.ok(!meta.values.includes('../../../DSH/bot/state.json'), '9th protected expansion is intentionally cut by text cap in this fixture')
  assert.equal(meta.indeterminateWildcard, '/**', `expected full wildcard, got ${meta.indeterminateWildcard}`)

  // Unresolved env vars ($env:NO_SUCH) must not count as effective bindings or drop adjacent values.
  const lv2 = new Map([['CI', ['a/', 'b/']]])
  const m2 = expandShellExprVariantsWithMeta('$env:NO_SUCH-$env:CI', { home: '/tmp' }, '/tmp', lv2)
  assert.equal(m2.indeterminate, false)
  assert.deepEqual([...m2.values].sort(), ['$env:NO_SUCH-a/', '$env:NO_SUCH-b/'].sort())
})

test('Non-Windows PowerShell unset $env: / ${env:} with different-case sibling expands empty instead of literal (#4506 R4 #1)', { skip: process.platform === 'win32' }, async (t) => {
  const { run, home, stop } = await startEnv()
  t.after(stop)
  const team = join(home, 'workspace')
  for (const command of [
    'if ($x) { $env:v = \'safe\' }; Get-Content "$env:V../state.json"',
    '$env:v = \'safe\'; Get-Content "$env:V../state.json"',
    'if ($x) { $env:v = \'safe\' }; Get-Content "${env:V}../state.json"',
    'if ($x) { $env:v = \'safe\' }; Get-Content "$env:V$env:V../state.json"',
  ]) {
    const res = await run('pwsh', { command, workdir: team })
    assert.equal(res.ran, false, `expected blocked on non-Windows: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, HOST_BLOCK_MSG, `unexpected error for ${command}: ${res.error}`)
  }
})

test('text-cap overflow with benign literal path tail keeps narrow wildcard (#4506 R4 #2)', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)

  const lv = new Map([
    ['a', ['1', '2', '3']],
    ['b', ['1', '2', '3']],
  ])
  for (const [expr, expectedWildcard] of [
    ['$a$b/foo', '/**/foo'],
    ['$a$b/report.txt', '/**/report.txt'],
    ['$a${b}report.txt', '/**/*report.txt'],
  ]) {
    const meta = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, '/tmp', lv)
    assert.equal(meta.indeterminate, true)
    assert.equal(meta.indeterminateWildcard, expectedWildcard, `expected narrow wildcard for ${expr}, got ${meta.indeterminateWildcard}`)
  }

  // On platforms where `cat /**/foo` itself is not blocked by root-walk symlink truncation
  // (e.g. Linux/Windows CI), confirm the full guard chain allows benign literal tails.
  const rootFooProbe = await run('bash', { command: 'cat /**/foo', workdir: project })
  if (rootFooProbe.ran) {
    for (const tail of ['/foo', '/report.txt', 'report.txt']) {
      const exprTail = tail.startsWith('/') ? `$a$b${tail}` : `$a\${b}${tail}`
      const cmd = `a=1; if c1; then a=2; fi; if c2; then a=3; fi; b=1; if c3; then b=2; fi; if c4; then b=3; fi; cat "${exprTail}"`
      const res = await run('bash', { command: cmd, workdir: project })
      assert.deepEqual(res, { ran: true }, `expected benign text-cap overflow allowed: ${cmd}\nactual: ${JSON.stringify(res)}`)
    }
  }

  // Dropped path-like expansion with `/foo` tail still widens to full '/**'.
  const lvRisk = new Map([
    ['a', ['ok/', '../../../DSH/bot/']],
    ['b', ['', 'x', 'y', 'z']],
    ['c', ['api-uploads', 'other']],
  ])
  const metaRisk = expandShellExprVariantsWithMeta('$a$b$c/foo', { home: '/tmp' }, '/tmp', lvRisk)
  assert.equal(metaRisk.indeterminate, true)
  assert.equal(metaRisk.indeterminateWildcard, '/**', `expected full wildcard for dropped path-like text, got ${metaRisk.indeterminateWildcard}`)
})
