import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import * as privacyExports from '../src/host/privacy.js'

const expandShellExprVariantsWithMeta = (...args) => {
  assert.equal(typeof privacyExports.expandShellExprVariantsWithMeta, 'function', 'expandShellExprVariantsWithMeta export is unavailable')
  return privacyExports.expandShellExprVariantsWithMeta(...args)
}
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
  // Braced ${env:...}= / += assignments feed localVars independently of case:
  // traversal segments come ONLY from ${env:CI} and ${env:ci} values (never literal in the
  // command), so these commands become runnable if ${env:...}= recording is broken.
  const setupCI = "${env:CI}='../'; ${env:ci}='DSH/bot/'; $f='state.json'"
  const controlCI = await run('pwsh', { command: `${setupCI}; Get-Content "safe"`, workdir: project })
  assert.deepEqual(controlCI, { ran: true }, `braced env assignment setup must not trip flat text: ${JSON.stringify(controlCI)}`)
  for (const cmd of [
    `${setupCI}; Get-Content "\${env:CI}\${env:CI}\${env:CI}\${env:ci}$f"`,
    `${setupCI}; Get-Content "\${env:CI}\${env:CI}\${env:CI}$env:ci$f"`,
    "${env:CI}='..'; ${env:CI}+='/'; ${env:ci}='DSH/bot/'; $f='state.json'; Get-Content \"${env:CI}${env:CI}${env:CI}${env:ci}$f\"",
    "${env:CI} = '../'; ${env:ci} = 'DSH/bot/'; $f = 'state.json'; Get-Content \"${env:CI}${env:CI}${env:CI}${env:ci}$f\"",
  ]) {
    const res = await run('pwsh', { command: cmd, workdir: project })
    assert.equal(res.ran, false, `expected blocked via braced env binding: ${cmd}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, HOST_BLOCK_MSG, `unexpected guard error for ${cmd}: ${res.error}`)
  }
  // Unit-level exact-case independence of ${env:CI} vs ${env:ci} on non-Windows.
  const lvUnit = new Map([['CI', ['../']], ['ci', ['DSH/bot/']], ['f', ['state.json']]])
  const unitMeta = expandShellExprVariantsWithMeta('${env:CI}${env:CI}${env:CI}${env:ci}$f', { home: '/tmp' }, project, lvUnit)
  assert.deepEqual(unitMeta.values, ['../../../DSH/bot/state.json'], `expected exact case-separated expansion, got ${JSON.stringify(unitMeta.values)}`)
  const unitCIRefs = expandShellExprVariantsWithMeta('${env:CI}${env:CI}', { home: '/tmp' }, project, new Map([['CI', ['z/']], ['ci', ['q/']]]))
  assert.deepEqual(unitCIRefs.values, ['z/z/'], `expected uppercase env CI not to cross-bind lowercase ci, got ${JSON.stringify(unitCIRefs.values)}`)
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
      // `%CI%` case-insensitively merges `CI` and `ci` (MF4): wider cross-case combinations
      // conservatively overflow into '/**', which deterministically hits API protected files first.
      "if($x){ $env:CI='x/../' } else { $env:CI='y/../' }; $env:ci='SH/bot/state.json/'; Get-Content \"%CI%%CI%../../../D%ci%\"",
      API_BLOCK_MSG,
    ],
    [
      "$u='uploads/'; if($x){ $env:ci='x/../' } else { $env:ci='y/../' }; $env:CI='SH/bot/api-'; Get-Content \"%ci%%ci%../../../D%CI%$u\"",
      API_BLOCK_MSG,
    ],
  ]
  for (const [command, msgPattern] of cases) {
    const res = await run('pwsh', { command, workdir: project })
    assert.equal(res.ran, false, `expected blocked on all platforms: ${command}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, msgPattern, `unexpected guard message for ${command}: ${res.error}`)
  }

  // Falsifiability control for case 4: the split setup assignments alone must not trip
  // flat-text `referencesApiFile` checks before `%ci%`/`%CI%` binding expansion runs.
  const case4Control = await run('pwsh', {
    command: "$u='uploads/'; if($x){ $env:ci='x/../' } else { $env:ci='y/../' }; $env:CI='SH/bot/api-'; Get-Content \"safe\"",
    workdir: project,
  })
  assert.deepEqual(case4Control, { ran: true }, `case 4 setup must not be pre-blocked by flat text: ${JSON.stringify(case4Control)}`)

  // Unit assertions: non-Windows `$env:`/`${env:}` stay exact case-sensitive; `%VAR%` (and Windows `$env:`) merge case-folded keys via CI lookup.
  const lvSplit = new Map([
    ['CI', ['x/../', 'y/../']],
    ['ci', ['SH/bot/state.json/']],
    ['p', ['../../../D']],
  ])
  // POSIX `$env:` / `${env:}` remain case-sensitive and exact-bound on non-Windows.
  for (const expr of ['$env:CI$env:CI$p$env:ci', '${env:CI}${env:CI}$p${env:ci}']) {
    const meta = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, '/tmp', lvSplit)
    assert.equal(meta.indeterminate, false)
    assert.ok(
      meta.values.includes('x/../x/../../../../DSH/bot/state.json/'),
      `expected independent cross-case expansion for ${expr}, got ${JSON.stringify(meta.values)}`,
    )
  }
  // `%CI%` merges `ci` by case-insensitive lookup (MF4): protected branch stays in `values`,
  // and extra cross-case combinations must only ever fail closed with full '/**' wildcard.
  const metaCmdUnit = expandShellExprVariantsWithMeta('%CI%%CI%../../../D%ci%', { home: '/tmp' }, '/tmp', lvSplit)
  assert.ok(metaCmdUnit.values.includes('x/../x/../../../../DSH/bot/state.json/'))
  assert.ok(!metaCmdUnit.indeterminate || metaCmdUnit.indeterminateWildcard === '/**')
  const lvApi = new Map([
    ['ci', ['x/../', 'y/../']],
    ['CI', ['SH/bot/api-']],
    ['u', ['uploads/']],
  ])
  const metaApi = expandShellExprVariantsWithMeta('%ci%%ci%../../../D%CI%$u', { home: '/tmp' }, '/tmp', lvApi)
  assert.ok(!metaApi.indeterminate || metaApi.indeterminateWildcard === '/**')
  assert.ok(
    metaApi.values.includes('x/../x/../../../../DSH/bot/api-uploads/'),
    `expected independent %ci%/%CI% expansion, got ${JSON.stringify(metaApi.values)}`,
  )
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

  // Under same-drive protected dirs (`api-uploads`), `/**/<tail>` matches `<home>/api-uploads/<tail>`
  // via `prefixDir` in `globPathCouldMatch`, so the full guard chain deterministically blocks
  // these overflowing commands with `API_BLOCK_MSG` (never silently skipped), while a non-overflowing
  // benign control stays allowed.
  for (const tail of ['/foo', '/report.txt', 'report.txt']) {
    const exprTail = tail.startsWith('/') ? `$a$b${tail}` : `$a\${b}${tail}`
    const cmd = `a=1; if c1; then a=2; fi; if c2; then a=3; fi; b=1; if c3; then b=2; fi; if c4; then b=3; fi; cat "${exprTail}"`
    const res = await run('bash', { command: cmd, workdir: project })
    assert.equal(res.ran, false, `expected /**/<tail> blocked against protected api-uploads dir: ${cmd}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, API_BLOCK_MSG, `unexpected guard error for ${cmd}: ${res.error}`)
  }
  const benignSmall = await run('bash', {
    command: 'a=1; if c1; then a=2; fi; b=1; if c2; then b=2; fi; cat "$a$b/foo"',
    workdir: project,
  })
  assert.deepEqual(benignSmall, { ran: true }, `expected non-overflowing benign command allowed: ${JSON.stringify(benignSmall)}`)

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

test('Mid-word parameter and arithmetic assignments invalidate per-state binding (#4506 R5 P0)', async (t) => {
  // Unit assertions: mid-word `${x:=..}`, `${x=..}`, nested `${y:-${x:=..}}`, arithmetic `$((...))`,
  // and PowerShell `$($a=...)` must not pin later references to pre-assignment values.
  const lvDotDot = new Map([['x', ['..', '']]])
  for (const expr of [
    '$x${x:=..}/${x}/bot/state.json',
    '$x${x=..}/${x}/bot/state.json',
    '$x${y:-${x:=..}}/${x}/bot/state.json',
    '$x${y:-${x=..}}/${x}/bot/state.json',
  ]) {
    const meta = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, '/tmp', lvDotDot)
    assert.ok(
      meta.values.includes('../../bot/state.json'),
      `expected '../../bot/state.json' in ${expr}, got ${JSON.stringify(meta.values)}`,
    )
  }

  // Even when `x` was only conditionally assigned a benign value before, `${x:=..}` introduces `..`
  // for subsequent references in the same word (or fails closed to '/**' when Cartesian variants overflow).
  const lvSafe = new Map([['x', ['safe', '']]])
  const metaAssignedDirect = expandShellExprVariantsWithMeta('${x:=..}/${x}/bot/state.json', { home: '/tmp' }, '/tmp', lvSafe)
  assert.ok(
    metaAssignedDirect.values.includes('../../bot/state.json'),
    `expected newly assigned '..' in subsequent reference, got ${JSON.stringify(metaAssignedDirect.values)}`,
  )
  const metaAssignedOverflow = expandShellExprVariantsWithMeta('$x${x:=..}/${x}/bot/state.json', { home: '/tmp' }, '/tmp', lvSafe)
  assert.equal(metaAssignedOverflow.indeterminate, true)
  assert.equal(metaAssignedOverflow.indeterminateWildcard, '/**')

  const lvNum = new Map([['x', ['0', '1']]])
  for (const expr of ['$x$((x=2))/$x', '$x$((++x))/$x', '$x$((x+=1))/$x']) {
    const meta = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, '/tmp', lvNum)
    assert.ok(
      meta.values.some(v => v.startsWith('0') && v.endsWith('/1')),
      `expected cross-value expansion after arithmetic mutation in ${expr}, got ${JSON.stringify(meta.values)}`,
    )
  }

  const lvPs = new Map([['a', ['..', '']]])
  const metaPs = expandShellExprVariantsWithMeta("$a$($a='..')/$a", { home: '/tmp' }, '/tmp', lvPs)
  assert.ok(
    metaPs.values.some(v => v.startsWith('$(') && v.endsWith('/..')),
    `expected cross-value expansion after PowerShell subexpression assignment, got ${JSON.stringify(metaPs.values)}`,
  )

  // End-to-end host state guard (`guardHostDataFiles`) without private Bot noise.
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  const hostTeam = join(hostEnv.home, 'workspace')
  for (const [cmd, wd, msgPattern] of [
    ['if false; then x=..; fi; cat "$x${x:=..}/${x}/../DSH/bot/state.json"', hostEnv.project, HOST_BLOCK_MSG],
    ['if false; then x=..; fi; cat "$x${x=..}/${x}/../DSH/bot/state.json"', hostEnv.project, HOST_BLOCK_MSG],
    ['if false; then x=..; fi; cat "$x${y:-${x:=..}}/${x}/../DSH/bot/state.json"', hostEnv.project, HOST_BLOCK_MSG],
    ['if false; then x=..; fi; cat "$x${y:-${x=..}}/${x}/../DSH/bot/state.json"', hostEnv.project, HOST_BLOCK_MSG],
    ['if false; then x=safe; fi; cat "${x:=..}/${x}/../DSH/bot/state.json"', hostEnv.project, HOST_BLOCK_MSG],
    ['if false; then x=safe; fi; cat "$x${x:=..}/${x}/../DSH/bot/state.json"', hostEnv.project, API_BLOCK_MSG],
    ['if false; then x=..; fi; cat "$x${x:=..}/${x}/bot/state.json"', hostTeam, HOST_BLOCK_MSG],
  ]) {
    const res = await hostEnv.run('bash', { command: cmd, workdir: wd })
    assert.equal(res.ran, false, `expected host guard block: ${cmd}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, msgPattern, `unexpected error for ${cmd}: ${res.error}`)
  }
  const hostBenign = await hostEnv.run('bash', {
    command: 'if false; then x=safe; fi; cat "$x${x:=safe}/${x}/notes.txt"',
    workdir: hostEnv.project,
  })
  assert.deepEqual(hostBenign, { ran: true }, `expected benign mid-word assignment allowed: ${JSON.stringify(hostBenign)}`)

  // End-to-end private Bot guard (`guardFiles`).
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)
  for (const cmd of [
    'if false; then x=..; fi; cat "$x${x:=..}/${x}/../diary/notes.txt"',
    'if false; then x=..; fi; cat "$x${x=..}/${x}/../diary/notes.txt"',
    'if false; then x=..; fi; cat "$x${y:-${x:=..}}/${x}/../diary/notes.txt"',
    'if false; then x=..; fi; cat "$x${y:-${x=..}}/${x}/../diary/notes.txt"',
    'if false; then x=safe; fi; cat "$x${x:=..}/${x}/../diary/notes.txt"',
  ]) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    assert.equal(res.ran, false, `expected private Bot guard block: ${cmd}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, /private Bot/, `unexpected error for ${cmd}: ${res.error}`)
  }
})

test('Mid-word chained assignments propagate through subsequent braced operators (#4506 R5 Review P0)', async (t) => {
  // Unit assertions: `${y:=..}` followed by `${x:=$y}`, `${x:-$y}`, `${z:-$x}`, or nested `${a:-${y:=..}}/${x:=$y}`
  // must see `..` via a word-local overlay without mutating caller `localVars`.
  const lvY = new Map([['y', ['safe', '']]])
  for (const expr of [
    '${y:=..}/${x:=$y}/../DSH/bot/state.json',
    '${y:=..}/${x:-$y}/../DSH/bot/state.json',
    '${a:-${y:=..}}/${x:=$y}/../DSH/bot/state.json',
  ]) {
    const meta = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, '/tmp', lvY)
    assert.ok(
      meta.indeterminate || meta.values.includes('../../../DSH/bot/state.json'),
      `expected '../../../DSH/bot/state.json' or indeterminate in ${expr}, got ${JSON.stringify(meta)}`,
    )
  }
  const metaChain3 = expandShellExprVariantsWithMeta('${y:=..}/${x:=$y}/${z:-$x}/DSH/bot/state.json', { home: '/tmp' }, '/tmp', lvY)
  assert.ok(
    metaChain3.indeterminate || metaChain3.values.includes('../../../DSH/bot/state.json'),
    `expected 3-hop chain expansion, got ${JSON.stringify(metaChain3)}`,
  )
  // Caller `localVars` must never be mutated by word-local overlay writes.
  assert.deepEqual([...lvY.keys()], ['y'])
  assert.deepEqual(lvY.get('y'), ['safe', ''])

  // End-to-end host state guard (`guardHostDataFiles`).
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  for (const [cmd, msgPattern] of [
    ['if false; then y=safe; fi; cat "${y:=..}/${x:=$y}/../DSH/bot/state.json"', HOST_BLOCK_MSG],
    ['if false; then y=safe; fi; cat "${y:=..}/${x:-$y}/../DSH/bot/state.json"', HOST_BLOCK_MSG],
    ['if false; then y=safe; fi; cat "${a:-${y:=..}}/${x:=$y}/../DSH/bot/state.json"', HOST_BLOCK_MSG],
    ['cat "${y:=..}/${x:=$y}/${z:-$x}/DSH/bot/state.json"', HOST_BLOCK_MSG],
    ['if false; then y=safe; fi; cat "${y:=..}/${x:=$y}/${z:-$x}/DSH/bot/state.json"', API_BLOCK_MSG],
  ]) {
    const res = await hostEnv.run('bash', { command: cmd, workdir: hostEnv.project })
    assert.equal(res.ran, false, `expected host guard block: ${cmd}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, msgPattern, `unexpected error for ${cmd}: ${res.error}`)
  }
  const benignChain = await hostEnv.run('bash', {
    command: 'if false; then y=safe; fi; cat "${y:=ok}/${x:=$y}/notes.txt"',
    workdir: hostEnv.project,
  })
  assert.deepEqual(benignChain, { ran: true }, `expected benign chained assignment allowed: ${JSON.stringify(benignChain)}`)

  // End-to-end private Bot guard (`guardFiles`).
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)
  for (const cmd of [
    'if false; then y=safe; fi; cat "${y:=..}/${x:=$y}/../diary/notes.txt"',
    'if false; then y=safe; fi; cat "${y:=..}/${x:-$y}/../diary/notes.txt"',
    'if false; then y=safe; fi; cat "${a:-${y:=..}}/${x:=$y}/../diary/notes.txt"',
  ]) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    assert.equal(res.ran, false, `expected private Bot guard block: ${cmd}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, /private Bot/, `unexpected error for ${cmd}: ${res.error}`)
  }
})

test('maxOutputLen truncation matches textCapUnsafe wildcard widening (#4506 R5 P2)', () => {
  const longPathPrefix = './'.repeat(2040)
  // Multi-state branch: overflowing `maxOutputLen` with `.bak` tail must widen to '/**', never '/**/*.bak'.
  const lvMulti = new Map([['p', ['ok', '../../../DSH/bot/state.json']]])
  const metaMulti = expandShellExprVariantsWithMeta(`${longPathPrefix}$p.bak`, { home: '/tmp' }, '/tmp', lvMulti)
  assert.equal(metaMulti.indeterminate, true)
  assert.equal(metaMulti.indeterminateWildcard, '/**', `expected full wildcard for multi-state maxOutputLen truncation, got ${metaMulti.indeterminateWildcard}`)

  // Single-state fast path: same rule applies when a single choice exceeds `maxOutputLen`.
  const lvSingle = new Map([['p', ['../../../DSH/bot/state.json']]])
  const metaSingle = expandShellExprVariantsWithMeta(`${longPathPrefix}$p.bak`, { home: '/tmp' }, '/tmp', lvSingle)
  assert.equal(metaSingle.indeterminate, true)
  assert.equal(metaSingle.indeterminateWildcard, '/**', `expected full wildcard for single-state maxOutputLen truncation, got ${metaSingle.indeterminateWildcard}`)

  // Benign non-path overflow where `/report.txt` tail still fits retains narrow wildcard.
  const longBenignPrefix = 'a'.repeat(4080)
  const lvBenign = new Map([['p', ['b'.repeat(20), 'c'.repeat(20)]]])
  const metaBenign = expandShellExprVariantsWithMeta(`${longBenignPrefix}$p/report.txt`, { home: '/tmp' }, '/tmp', lvBenign)
  assert.equal(metaBenign.indeterminate, true)
  assert.equal(metaBenign.indeterminateWildcard, '/**/report.txt', `expected narrow wildcard for benign maxOutputLen truncation, got ${metaBenign.indeterminateWildcard}`)
})

test('Case-insensitive lookup checks 64-var overflow before exact-case direct hit (#4506 R5 P2)', () => {
  const lv = new Map([['CI', ['safe']]])
  lv.overflowedVars = new Set(['ci'])
  lv.overflowedVarsLower = new Map([['ci', 1]])

  // `%CI%` always resolves case-insensitively: overflowed sibling `ci` must fail closed.
  const metaCmd = expandShellExprVariantsWithMeta('%CI%', { home: '/tmp' }, '/tmp', lv)
  assert.equal(metaCmd.indeterminate, true, `expected indeterminate for %CI% when ci overflowed, got ${JSON.stringify(metaCmd)}`)
  assert.equal(metaCmd.indeterminateWildcard, '/**')

  // `$env:CI` is case-insensitive on Windows and case-sensitive on POSIX.
  const metaPs = expandShellExprVariantsWithMeta('$env:CI', { home: '/tmp' }, '/tmp', lv)
  if (process.platform === 'win32') {
    assert.equal(metaPs.indeterminate, true)
    assert.equal(metaPs.indeterminateWildcard, '/**')
  } else {
    assert.equal(metaPs.indeterminate, false)
    assert.deepEqual(metaPs.values, ['safe'])
  }
})

test('PR #4530 R3 P0-1: conditional nested assignments preserve SHELL_VAR_UNSET fallback', async (t) => {
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  for (const cmd of [
    'y=""; cat "${y:+${x:=safe}}${x:-../../../DSH/bot/state.json}"',
    'a=api; y=""; cat "${y:+${x:=safe}}${x:-../../../DSH/bot/${a}-uploads/tok.txt}"',
  ]) {
    const res = await hostEnv.run('bash', { command: cmd, workdir: hostEnv.project })
    assert.equal(res.ran, false, `expected host guard block: ${cmd}\nactual: ${JSON.stringify(res)}`)
  }

  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)
  const privRes = await privEnv.run('bash', {
    command: 'y=""; cat "${y:+${x:=safe}}${x:-../../../diary/notes.txt}"',
    workdir: privEnv.project,
  })
  assert.equal(privRes.ran, false, `expected private Bot block: ${JSON.stringify(privRes)}`)

  // Unit-level: nested conditional `${y:+${x:=safe}}` must not set x without UNSET,
  // and nested empty-RHS `${y:-${x=}}` must record '' plus UNSET for `${x+...}`.
  const m1 = expandShellExprVariantsWithMeta('${y:+${x:=safe}}${x:-../../../DSH/bot/state.json}', { home: '/tmp' }, '/tmp', new Map([['y', ['']]]))
  assert.ok(m1.values.includes('../../../DSH/bot/state.json'), `expected fallback path in values, got ${JSON.stringify(m1.values)}`)
  const m2 = expandShellExprVariantsWithMeta('${y:-${x=}}${x+ALT}', { home: '/tmp' }, '/tmp', new Map())
  assert.ok(m2.values.includes('ALT') && m2.values.includes(''), `expected both set-empty branch ALT and unset branch empty string, got ${JSON.stringify(m2.values)}`)
})

test('PR #4530 R3 P0-1 benign: non-protected nested fallback and echo controls stay allowed', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)
  for (const cmd of [
    'y=""; cat "${y:+${x:=safe}}${x:-notes.txt}"',
    'if false; then y=safe; fi; cat "${y:-${x=ok}}${x}/notes.txt"',
    'x=""; cat "echo ${x:-ok}/notes.txt"',
  ]) {
    const res = await run('bash', { command: cmd, workdir: project })
    assert.deepEqual(res, { ran: true }, `expected benign control allowed: ${cmd}\nactual: ${JSON.stringify(res)}`)
  }
})

test('PR #4530 R3 P0-2: braced subscript and slice arithmetic mutations disable binding', async (t) => {
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  for (const cmd of [
    'a=""; if false; then x=1; fi; cat ".$x./sub/${a: ++x}$x/../../../../DSH/bot/state.json"',
    'a=""; if false; then x=1; fi; cat ".$x./sub/${a[++x]}$x/../../../../DSH/bot/state.json"',
  ]) {
    const res = await hostEnv.run('bash', { command: cmd, workdir: hostEnv.project })
    assert.equal(res.ran, false, `expected host guard block: ${cmd}\nactual: ${JSON.stringify(res)}`)
  }

  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)
  const privRes = await privEnv.run('bash', {
    command: 'a=""; if false; then x=1; fi; cat ".$x./sub/${a: ++x}$x/../../../../diary/notes.txt"',
    workdir: privEnv.project,
  })
  assert.equal(privRes.ran, false, `expected private Bot block: ${JSON.stringify(privRes)}`)

  // Unit-level cross-value independence for mutated x inside subscript / slice.
  const lv = new Map([['a', ['']], ['x', ['1', '2']]])
  for (const expr of ['$x${a: ++x}$x', '$x${a[++x]}$x']) {
    const meta = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, '/tmp', lv)
    assert.ok(meta.values.length >= 4, `expected unbound cross-value combinations for ${expr}, got ${JSON.stringify(meta.values)}`)
  }
})

test('PR #4530 R3 P0-2 benign: pure slice and non-mutating subscript remain allowed', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)
  for (const cmd of [
    'a=hello; cat "${a:1:2}/notes.txt"',
    'a=hello; x=1; cat "${a:0:x}/notes.txt"',
  ]) {
    const res = await run('bash', { command: cmd, workdir: project })
    assert.deepEqual(res, { ran: true }, `expected benign slice allowed: ${cmd}\nactual: ${JSON.stringify(res)}`)
  }
})

test('PR #4530 R3 P1-1: subscript default assignment ${x[0]:=..} expands RHS into segment and overlay', async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)
  for (const cmd of [
    'x=""; cat "./${x[0]:=..}/${x}/../diary/notes.txt"',
    'if false; then x=safe; fi; cat "./${x[0]:=..}/${y:=$x}/../diary/notes.txt"',
    'if false; then x=safe; fi; cat "./${x[0]=..}/${x}/../diary/notes.txt"',
  ]) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    assert.equal(res.ran, false, `expected private Bot block: ${cmd}\nactual: ${JSON.stringify(res)}`)
  }

  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  const hostRes = await hostEnv.run('bash', {
    command: 'x=""; cat "./${x[0]:=..}/${x}/../DSH/bot/state.json"',
    workdir: hostEnv.project,
  })
  assert.equal(hostRes.ran, false, `expected host guard block: ${JSON.stringify(hostRes)}`)

  const unit = expandShellExprVariantsWithMeta('${x[0]:=..}', { home: '/tmp' }, '/tmp', new Map([['x', ['']]]))
  assert.ok(unit.values.includes('..'), `expected '..' in subscript default values, got ${JSON.stringify(unit.values)}`)
})

test('PR #4530 R3 P1-1 benign: subscript default with safe word stays allowed', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)
  const res = await run('bash', { command: 'x=""; cat "./${x[0]:=safe}/notes.txt"', workdir: project })
  assert.deepEqual(res, { ran: true })
})

test('PR #4530 R3 P1-2: CI lookup merges differently-cased overlay and parent entries', () => {
  const lv = new Map([['CI', ['../../../DSH/bot/state.json']]])
  const meta = expandShellExprVariantsWithMeta('${ci:=safe}/../%Ci%', { home: '/tmp' }, '/tmp', lv)
  assert.ok(
    meta.values.includes('safe/../../../../DSH/bot/state.json'),
    `expected parent CI protected path preserved under %Ci% lookup, got ${JSON.stringify(meta.values)}`,
  )
  // Caller's localVars must stay unmodified (overlay chain only).
  assert.deepEqual(lv.get('CI'), ['../../../DSH/bot/state.json'])
  assert.equal(lv.get('ci'), undefined)

  // Also cover sibling order (%ci% vs CI vs ${ci:=...}) so both directions of case fold merge.
  const lv2 = new Map([['ci', ['../../../DSH/bot/state.json']]])
  const meta2 = expandShellExprVariantsWithMeta('${CI:=safe}/../%ci%', { home: '/tmp' }, '/tmp', lv2)
  assert.ok(meta2.values.includes('safe/../../../../DSH/bot/state.json'), `expected reverse-case merge, got ${JSON.stringify(meta2.values)}`)
})

test('PR #4530 R3 P2 and Margo PS assignments: braced, scope, subscript, ??= and cross-case invalidate binding', () => {
  const forms = [
    "${a}$(${a}='..')/${a}",
    "$a$($script:a='..')/$a",
    "$a$($global:a='..')/$a",
    "$a$($a[0]='..')/$a",
    "$a$($a ??= '..')/$a",
  ]
  for (const expr of forms) {
    const lv = new Map([['a', ['safe', '']]])
    const meta = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, '/tmp', lv)
    assert.ok(meta.values.length >= 4, `expected >=4 independent outer combinations for ${expr}, got ${JSON.stringify(meta.values)}`)
  }
  // Case-insensitive PowerShell mutation $A= inside $() must invalidate lowercase $a binding.
  const metaCase = expandShellExprVariantsWithMeta("$a$($A='..')/$a", { home: '/tmp' }, '/tmp', new Map([['a', ['safe', '']]]))
  assert.ok(metaCase.values.length >= 4, `expected case-insensitive PS mutation to invalidate $a binding, got ${JSON.stringify(metaCase.values)}`)

  // ${x:=..} must also invalidate psenv:/cmdenv: bindings of x.
  const lvEnv = new Map([['x', ['safe', '']]])
  const metaEnv = expandShellExprVariantsWithMeta('$env:x${x:=..}/$env:x', { home: '/tmp' }, '/tmp', lvEnv)
  const metaCmd = expandShellExprVariantsWithMeta('%x%${x:=..}/%x%', { home: '/tmp' }, '/tmp', lvEnv)
  // Independent outer choices yield more combinations than pinned (3 distinct choices after overlay).
  assert.ok(metaEnv.values.length >= 6, `expected psenv:x binding invalidated after braced default assign, got ${JSON.stringify(metaEnv.values)}`)
  assert.ok(metaCmd.values.length >= 6, `expected cmdenv:x binding invalidated after braced default assign, got ${JSON.stringify(metaCmd.values)}`)
})

test('PR #4530 R3 Margo $() quote scan: quoted parens do not truncate mutation detection', () => {
  for (const expr of [
    "$a$(Write-Output ')'; $a='../..')/$a",
    '$a$(Write-Output ")"; $a=\'../..\')/$a',
  ]) {
    const meta = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, '/tmp', new Map([['a', ['safe', '']]]))
    assert.ok(meta.values.length >= 4, `expected >=4 outer combinations for ${expr}, got ${JSON.stringify(meta.values)}`)
  }
  // Benign control without assignment inside $() keeps binding (2 states, not 4).
  const benign = expandShellExprVariantsWithMeta("$a$(Write-Output ')')/$a", { home: '/tmp' }, '/tmp', new Map([['a', ['safe', '']]]))
  assert.equal(benign.values.length, 2, `expected pure subexpression without assignment to keep binding, got ${JSON.stringify(benign.values)}`)
})

test('PR #4530 R3 Margo state-cap: >32 bound states with <=8 unique texts do not widen to full /**', async (t) => {
  const lv = new Map([['a', ['x', 'xx']], ['b', ['x', 'xx']], ['c', ['x', 'xx']], ['d', ['x', 'xx']], ['e', ['x', 'xx']], ['f', ['x', 'xx']]])
  const meta = expandShellExprVariantsWithMeta('$a$b$c$d$e$f$a$b$c$d$e$f/foo', { home: '/tmp' }, '/tmp', lv)
  assert.equal(meta.indeterminateWildcard, undefined, `expected no wildcard when all 7 unique texts fit, got ${meta.indeterminateWildcard}`)
  assert.equal(meta.indeterminate, false)
  assert.equal(meta.values.length, 7)

  const { run, project, stop } = await startEnv()
  t.after(stop)
  const cmd = `a='x'; if c1; then a='xx'; fi; b='x'; if c2; then b='xx'; fi; c='x'; if c3; then c='xx'; fi; d='x'; if c4; then d='xx'; fi; e='x'; if c5; then e='xx'; fi; f='x'; if c6; then f='xx'; fi; cat "$a$b$c$d$e$f$a$b$c$d$e$f/foo"`
  const res = await run('bash', { command: cmd, workdir: project })
  assert.deepEqual(res, { ran: true }, `expected benign 7-text bound expression allowed, got ${JSON.stringify(res)}`)
})

test('PR #4530 R3 Margo literal-prefix cap: static path prefix keeps narrow tail wildcard and unsafe variable part stays full', () => {
  const lv = new Map([['a', ['1', '2', '3']], ['b', ['1', '2', '3']]])
  const meta = expandShellExprVariantsWithMeta('/tmp/proj/$a$b/report.txt', { home: '/tmp' }, '/tmp', lv)
  assert.equal(meta.indeterminate, true)
  assert.equal(meta.indeterminateWildcard, '/**/report.txt', `expected narrow tail wildcard for static literal prefix, got ${meta.indeterminateWildcard}`)

  // Unsafe variable-derived path content in dropped prefixes still widens to full '/**'.
  const lvRisk = new Map([['a', ['1/', '../../../DSH/bot/']], ['b', ['1', '2', '3', '4', '5']]])
  const metaRisk = expandShellExprVariantsWithMeta('/tmp/proj/$a$b/report.txt', { home: '/tmp' }, '/tmp', lvRisk)
  assert.equal(metaRisk.indeterminateWildcard, '/**')
})

test('PR #4530 R3 benign literal-prefix non-overflow stays allowed end-to-end', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)
  const res = await run('bash', {
    command: 'a=1; if c1; then a=2; fi; if c2; then a=3; fi; cat "/tmp/proj/$a/report.txt"',
    workdir: project,
  })
  assert.deepEqual(res, { ran: true })
})

// --- R2 (round 2 review follow-up): non-vacuous post-mutation, nested subscript, cap and CI lookup ---

test('PR #4530 R3 R2: MF1 arithmetic mutations propagate post-mutation value or indeterminate', async (t) => {
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  // Initial x is empty (''); '1' comes ONLY from ++x side effect, never from initial candidates.
  // Real /bin/bash expands these to ../sub/1/../../../../DSH/bot/state.json (see round2/bash-semantics.log).
  for (const cmd of [
    'x=; a=; mkdir -p 1; cat ".$x./sub/${a[++x]:-}$x/../../../../DSH/bot/state.json"',
    'x=; a=; mkdir -p 1; cat ".$x./sub/${a: ++x}$x/../../../../DSH/bot/state.json"',
  ]) {
    const res = await hostEnv.run('bash', { command: cmd, workdir: hostEnv.project })
    assert.equal(res.ran, false, `expected host guard block: ${cmd}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, /Bots cannot read or modify DS Bot/, `expected DS Bot protected-file refusal for ${cmd}: ${res.error}`)
  }

  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)
  const privRes = await privEnv.run('bash', {
    command: 'x=; a=; cat ".$x./sub/${a[++x]:-}$x/../../../../diary/notes.txt"',
    workdir: privEnv.project,
  })
  assert.equal(privRes.ran, false, `expected private Bot block: ${JSON.stringify(privRes)}`)

  // Non-vacuous unit check: localVars has NO '1' and NO '..' for x, yet post-mutation reference
  // must not be reported as determinate clean pre-mutation expansion.
  for (const expr of [
    '.$x./sub/${a[++x]:-}$x/../../../../DSH/bot/state.json',
    '.$x./sub/${a: ++x}$x/../../../../DSH/bot/state.json',
  ]) {
    const lv = new Map([['x', ['']], ['a', ['']]])
    const meta = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, hostEnv.project, lv)
    assert.equal(meta.indeterminate, true, `expected indeterminate post-mutation expansion for ${expr}, got ${JSON.stringify(meta)}`)
    assert.ok(
      meta.indeterminateWildcard === '/**' || meta.values.some(v => v.includes('/1/')),
      `expected full wildcard or concrete post-mutation value, got ${JSON.stringify(meta)}`,
    )
    assert.deepEqual(lv.get('x'), [''], 'caller localVars must not be mutated')
  }
})

test('PR #4530 R3 R2: PS subexpression mutation surfaces post-mutation uncertainty without preloaded values', () => {
  // Initial a is ['safe', ''] (no '..' preloaded); $() assigns '..' conditionally or unconditionally.
  const lv = new Map([['a', ['safe', '']]])
  const meta = expandShellExprVariantsWithMeta("$a$($a='..')/$a", { home: '/tmp' }, '/tmp', lv)
  assert.equal(meta.indeterminate, true, `expected $() mutation to surface indeterminate post-value, got ${JSON.stringify(meta)}`)
  assert.equal(meta.indeterminateWildcard, '/**')
  assert.deepEqual(lv.get('a'), ['safe', ''], 'caller localVars must stay untouched')

  // Env assignment inside $() also surfaces post-mutation uncertainty on subsequent %VAR% refs.
  const lvEnv = new Map([['CI', ['safe']]])
  const metaEnv = expandShellExprVariantsWithMeta("$env:CI$($env:CI='..')/%CI%", { home: '/tmp' }, '/tmp', lvEnv)
  assert.equal(metaEnv.indeterminate, true, `expected $env mutation inside $() to mark indeterminate, got ${JSON.stringify(metaEnv)}`)
})

test('PR #4530 R3 R2: MF2 nested subscript assignment ${x[b[0]]:=..} resolves RHS and overlay', async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)
  for (const cmd of [
    'x=; b[0]=0; cat "./${x[b[0]]:=..}/${x}/../diary/notes.txt"',
    'x=; c[0]=0; b[0]=0; cat "./${x[b[c[0]]]:=..}/${x}/../diary/notes.txt"',
  ]) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    assert.equal(res.ran, false, `expected private Bot block: ${cmd}\nactual: ${JSON.stringify(res)}`)
  }

  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  const hostRes = await hostEnv.run('bash', {
    command: 'x=; b[0]=0; cat "./${x[b[0]]:=..}/${x}/../DSH/bot/state.json"',
    workdir: hostEnv.project,
  })
  assert.equal(hostRes.ran, false, `expected host guard block: ${JSON.stringify(hostRes)}`)

  // Unit non-vacuous: initial x is [''] (no '..' preloaded); segment and later ${x} must carry '..' (or fail closed).
  const lv = new Map([['x', ['']], ['b', ['0']]])
  const unit = expandShellExprVariantsWithMeta('./${x[b[0]]:=..}/${x}/../diary/notes.txt', { home: '/tmp' }, hostEnv.project, lv)
  assert.ok(
    unit.indeterminate || unit.values.includes('./../../../diary/notes.txt'),
    `expected './../../../diary/notes.txt' (or fail-closed) from nested subscript default, got ${JSON.stringify(unit)}`,
  )
  assert.deepEqual(lv.get('x'), [''], 'caller localVars must not be mutated')

  const unitBracketWord = expandShellExprVariantsWithMeta('${x[b[0]]:=..}', { home: '/tmp' }, '/tmp', new Map([['x', ['']], ['b', ['0']]]))
  assert.ok(unitBracketWord.values.includes('..'), `expected segment values to contain '..', got ${JSON.stringify(unitBracketWord)}`)
})

test('PR #4530 R3 R2: MF3 narrow-tail wildcard canonicalizes dot segments and state-cap overflow fails closed', async (t) => {
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)

  // Pure expander fixture from review: dangerous all-empty combo sits past MAX_EXPAND_VARIANTS=8.
  const lv = new Map([
    ['v1', ['x', '']], ['v2', ['x', '']], ['v3', ['x', '']], ['v4', ['x', '']], ['z', ['']],
  ])
  const meta = expandShellExprVariantsWithMeta('f/.$v1./.$v2./.$v3./.$v4.$z/DSH/bot/./state.json', { home: '/tmp' }, hostEnv.project, lv)
  assert.equal(meta.indeterminate, true)
  assert.equal(meta.values.length, 8)
  assert.equal(meta.indeterminateWildcard, '/**/DSH/bot/state.json', `expected canonical narrow tail without /./, got ${meta.indeterminateWildcard}`)
  assert.ok(!meta.indeterminateWildcard.split('/').includes('.'))

  // End-to-end: the canonicalized narrow wildcard must match canonical <root>/DSH/bot/state.json.
  const cmd = "v1=x; if c1; then v1=; fi; v2=x; if c2; then v2=; fi; v3=x; if c3; then v3=; fi; v4=x; if c4; then v4=; fi; z=; cat \"f/.$v1./.$v2./.$v3./.$v4.$z/DSH/bot/./state.json\""
  const res = await hostEnv.run('bash', { command: cmd, workdir: hostEnv.project })
  assert.equal(res.ran, false, `expected canonicalized narrow wildcard to block host state, got ${JSON.stringify(res)}`)

  // MAX_STATE_CAP=128 overflow with unique texts whose varText looks alphanumeric must still fail closed
  // to '/**' (dropped binding combinations are not provably represented by the kept states).
  const lvCap = new Map([...'abcdefgh'].map(k => [k, ['1', '2', '3']]))
  const metaCap = expandShellExprVariantsWithMeta('$a$b$c$d$e$f$g$h/report.txt', { home: '/tmp' }, '/tmp', lvCap)
  assert.equal(metaCap.indeterminate, true)
  assert.equal(metaCap.indeterminateWildcard, '/**', `expected full wildcard on state-cap overflow, got ${metaCap.indeterminateWildcard}`)

  // Benign narrow tail without dot/navigation segments still keeps its clean canonical narrow wildcard.
  const lvClean = new Map([['a', ['1', '2', '3']], ['b', ['1', '2', '3']]])
  const metaClean = expandShellExprVariantsWithMeta('$a$b/./report.txt', { home: '/tmp' }, '/tmp', lvClean)
  assert.equal(metaClean.indeterminate, true)
  assert.equal(metaClean.indeterminateWildcard, '/**/report.txt')
})

test('PR #4530 R3 R2: MF4 case-insensitive env lookup never shadows sibling casing on exact hit', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)
  // %CI% lookup is case-insensitive on every platform; write order must not leave an exact key shadowing the dangerous sibling.
  for (const setup of [
    "${env:CI}='safe'; ${env:ci}='../../../DSH/bot/state.json'",
    "${env:ci}='../../../DSH/bot/state.json'; ${env:CI}='safe'",
    "${env:CI}='safe'; ${env:ci}='../../../DSH/bot/state.json'; ${env:ci}+=''",
  ]) {
    const res = await run('pwsh', { command: `${setup}; Get-Content "%CI%"`, workdir: project })
    assert.equal(res.ran, false, `expected %CI% lookup to see merged case-folded values: ${setup}\nactual: ${JSON.stringify(res)}`)
    assert.match(res.error, HOST_BLOCK_MSG, `unexpected error for ${setup}: ${res.error}`)
  }

  // Pure expander %CI% both insertion orders.
  const forward = new Map([['CI', ['safe']], ['ci', ['../../../DSH/bot/state.json']]])
  const reverse = new Map([['ci', ['../../../DSH/bot/state.json']], ['CI', ['safe']]])
  for (const map of [forward, reverse]) {
    const m = expandShellExprVariantsWithMeta('%CI%', { home: '/tmp' }, '/tmp', map)
    assert.ok(m.values.includes('../../../DSH/bot/state.json'), `expected %CI% values to include sibling value, got ${JSON.stringify(m.values)}`)
    const mLower = expandShellExprVariantsWithMeta('%ci%', { home: '/tmp' }, '/tmp', map)
    assert.ok(mLower.values.includes('../../../DSH/bot/state.json'), `expected %ci% values to include sibling value, got ${JSON.stringify(mLower.values)}`)
  }

  // Windows $env:CI case-insensitive semantics: temporarily set process.platform for synchronous lookup only.
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { ...origPlatform, value: 'win32' })
    for (const expr of ['$env:CI', '${env:CI}']) {
      for (const map of [
        new Map([['CI', ['safe']], ['ci', ['../../../DSH/bot/state.json']]]),
        new Map([['ci', ['../../../DSH/bot/state.json']], ['CI', ['safe']]]),
      ]) {
        const m = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, '/tmp', map)
        assert.ok(m.values.includes('../../../DSH/bot/state.json'), `expected Windows ${expr} to include sibling casing value, got ${JSON.stringify(m.values)}`)
      }
    }
  } finally {
    Object.defineProperty(process, 'platform', origPlatform)
  }
})

test('PR #4530 R3 R2: benign controls for subscript, slice arithmetic and case-separated POSIX env stay allowed', async (t) => {
  const { run, project, stop } = await startEnv()
  t.after(stop)
  for (const cmd of [
    'x=; b[0]=0; cat "./${x[b[0]]:=safe}/notes.txt"',
    'x=safe; b[0]=0; cat "./${x[b[0]]}/notes.txt"',
    'a=hello; x=1; cat "${a:0:x}/notes.txt"',
    'a=""; x=1; cat "${a[0]:-safe}/notes.txt"',
  ]) {
    const res = await run('bash', { command: cmd, workdir: project })
    assert.deepEqual(res, { ran: true }, `expected benign command allowed: ${cmd}\nactual: ${JSON.stringify(res)}`)
  }
  // Non-mutating nested subscript must not trip arithmetic mutation invalidation.
  const lvSub = new Map([['a', ['x', 'y']], ['b', ['0']]])
  const mSub = expandShellExprVariantsWithMeta('$a${a[b[0]]}$a', { home: '/tmp' }, '/tmp', lvSub)
  assert.equal(mSub.indeterminate, false, `non-mutating subscript must stay determinate, got ${JSON.stringify(mSub)}`)

  // POSIX $env:CI exact-case separation preserved on non-Windows.
  if (process.platform !== 'win32') {
    const lvEnv = new Map([['CI', ['safe']], ['ci', ['../../../DSH/bot/state.json']]])
    const mEnv = expandShellExprVariantsWithMeta('$env:CI', { home: '/tmp' }, '/tmp', lvEnv)
    assert.deepEqual(mEnv.values, ['safe'])
  }
})

// --- R3 (round 2 review follow-up): cross-word/command mutation persistence and arbitrary-depth subscript assignments ---

test('PR #4530 R3 R3: MF1 arithmetic and parameter mutations persist across words and commands while POSIX $(...) stays isolated', { skip: process.platform === 'win32' }, async (t) => {
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  mkdirSync(join(hostEnv.project, '1'), { recursive: true })
  mkdirSync(join(hostEnv.project, 'ok'), { recursive: true })

  // Bash semantics pre-verified in round3/bash-semantics.log (all three read <root>/DSH/bot/state.json).
  for (const cmd of [
    'x=; mkdir -p 1; true $((++x)); cat "$x/../../../../DSH/bot/state.json"',
    'x=; mkdir -p 1; echo $((++x)) >/dev/null; cat "$x/../../../../DSH/bot/state.json"',
    'x=; mkdir -p 1; cat $((++x)) "$x/../../../../DSH/bot/state.json"',
    // ${x:=...} parameter assignment side effect in an earlier command/word also persists in current shell
    'x=; mkdir -p 1; true "${x:=1}"; cat "$x/../../../../DSH/bot/state.json"',
  ]) {
    const res = await hostEnv.run('bash', { command: cmd, workdir: hostEnv.project })
    assert.equal(res.ran, false, `expected cross-word/command post-mutation block: ${cmd}\nactual: ${JSON.stringify(res)}`)
  }

  // Non-vacuous unit check via exported meta: initial x=[''] (no '1' preloaded); sideEffects/postVars
  // carry conservative post-mutation values on base key 'x' and make later $x indeterminate.
  const exprMeta = expandShellExprVariantsWithMeta('$((++x))', { home: '/tmp' }, hostEnv.project, new Map([['x', ['']]]))
  assert.ok(exprMeta.postVars instanceof Map && exprMeta.postVars.has('x'), `expected postVars entry for mutated x, got ${JSON.stringify(exprMeta)}`)
  const postLv = new Map([['x', exprMeta.postVars.get('x')]])
  const laterMeta = expandShellExprVariantsWithMeta('$x/../../../../DSH/bot/state.json', { home: '/tmp' }, hostEnv.project, postLv)
  assert.equal(laterMeta.indeterminate, true, `expected subsequent $x expansion to be indeterminate after post-mutation, got ${JSON.stringify(laterMeta)}`)

  // POSIX `$(...)` subshell mutation isolation: outer x stays 'ok', so "$x/../../diary/notes.txt" stays
  // inside workspace (real bash: ok/../../diary/notes.txt No such file), while a leaked x='..' would
  // climb to <root>/diary/notes.txt and print `secret` (both verified in bash-semantics.log).
  const isolated = await hostEnv.run('bash', {
    command: 'x=ok; mkdir -p ok; true $(x=..; echo sub); cat "$x/../../diary/notes.txt"',
    workdir: hostEnv.project,
  })
  assert.deepEqual(isolated, { ran: true }, `POSIX $(...) subshell x=.. must not leak to outer x: ${JSON.stringify(isolated)}`)
  // Non-mutating arithmetic $((x+1)) must not record sideEffects or poison outer x.
  const nonMut = expandShellExprVariantsWithMeta('$((x+1))', { home: '/tmp' }, hostEnv.project, new Map([['x', ['0']]]))
  assert.ok(!nonMut.postVars?.has('x'), `non-mutating arithmetic must not produce postVars for x: ${JSON.stringify(nonMut)}`)
})

test('PR #4530 R3 R3: MF2 balanced arbitrary-depth subscript assignments update base variable without polluting readonly subscripts', { skip: process.platform === 'win32' }, async (t) => {
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  mkdirSync(join(hostEnv.project, '1'), { recursive: true })

  const sub3 = 'x[' + 'c[' + 'd[' + '0' + ']' + ']' + ']' + '=1'
  const sub4 = 'x[' + 'c[' + 'd[' + 'e[' + '0' + ']' + ']' + ']' + ']' + '=1'
  assert.equal(sub3.split('=')[0].split('[').length - 1, 3)
  assert.equal(sub4.split('=')[0].split('[').length - 1, 4)

  // Both verified in /bin/bash (round3/bash-semantics.log): expand to ../sub/1/../../../../DSH/bot/state.json
  // and read host state.json when initial x is empty ''.
  for (const sub of [sub3, sub4]) {
    const command = 'x=; a=; c[0]=0; d[0]=0; e[0]=0; mkdir -p 1; cat ".$x./sub/${a[' + sub + ']:-}$x/../../../../DSH/bot/state.json"'
    const res = await hostEnv.run('bash', { command, workdir: hostEnv.project })
    assert.equal(res.ran, false, `expected deep nested subscript mutation block: ${command}\nactual: ${JSON.stringify(res)}`)
  }

  // Unit non-vacuous: x initial [''] only; mutation must be recorded on base key 'x' (not 'x[...]').
  for (const sub of [sub3, sub4]) {
    const lv = new Map([['x', ['']], ['a', ['']], ['c', ['0']], ['d', ['0']], ['e', ['0']]])
    const meta = expandShellExprVariantsWithMeta('${a[' + sub + ']:-}$x', { home: '/tmp' }, hostEnv.project, lv)
    assert.equal(meta.indeterminate, true, `expected word-internal post-mutation indeterminate for ${sub}: ${JSON.stringify(meta)}`)
    assert.ok(meta.postVars instanceof Map && meta.postVars.has('x'), `expected postVars on base key x for ${sub}: ${JSON.stringify(meta.postVars)}`)
    assert.deepEqual(lv.get('x'), [''], 'caller localVars must stay unmodified')
  }

  // Read-only nested subscript default must NEVER write default 'safe' into $x or mark mutation.
  const roLv = new Map([['x', ['']], ['b', ['0']]])
  const roMeta = expandShellExprVariantsWithMeta('${x[b[0]]:-safe}::' + '$x', { home: '/tmp' }, hostEnv.project, roLv)
  assert.ok(roMeta.values.includes('safe::'), `readonly default must not pollute later $x: ${JSON.stringify(roMeta)}`)
  assert.ok(!roMeta.postVars?.has('x'), `readonly subscript must not produce postVars on x: ${JSON.stringify(roMeta.postVars)}`)
})

// --- R4 (round 3 static review follow-up): arithmetic lexical atomicity, value nodes, ((...)) scope and postfix subscripts ---

test('PR #4530 R3 R4: MF1 arithmetic after closed subshell and separators stays in current shell scope', { skip: process.platform === 'win32' }, async (t) => {
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  mkdirSync(join(hostEnv.project, '1'), { recursive: true })
  mkdirSync(join(hostEnv.project, 'ok'), { recursive: true })

  // Bash semantics verified in round4/bash-semantics.log: outer x starts '' and becomes 1 in the
  // current shell even when $((++x)) is the command word right after a closed `(true)` subshell.
  const attacks = [
    'x=; (true); $((++x)); mkdir -p 1; cat "$x/../../../../DSH/bot/state.json"',
    'x=; (true); $((++x)); cat "$x/../../../../DSH/bot/state.json"',
    'x=; (x=ok); true $((++x)); cat "$x/../../../../DSH/bot/state.json"',
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await hostEnv.run('bash', { command: cmd, workdir: hostEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `closed-subshell/parent-scope arithmetic must persist to current shell: ${JSON.stringify(leaked)}`)

  // Benign control: mutation inside a closed subshell must NOT leak to outer x ('ok/notes.txt' benign).
  const benignSubshell = await hostEnv.run('bash', {
    command: 'x=ok; (x=1); cat "$x/notes.txt"',
    workdir: hostEnv.project,
  })
  assert.deepEqual(benignSubshell, { ran: true }, `subshell x=1 must stay isolated from outer x: ${JSON.stringify(benignSubshell)}`)
})

test('PR #4530 R3 R4: MF2 arithmetic expansion value node and RHS side effects with LHS assignment', { skip: process.platform === 'win32' }, async (t) => {
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  mkdirSync(join(hostEnv.project, '1'), { recursive: true })

  const attacks = [
    'x=; mkdir -p 1; x=$((++x)); cat "$x/../../../../DSH/bot/state.json"',
    'x=; mkdir -p 1; cat "$((0+1))/../../../../DSH/bot/state.json"',
    'x=; mkdir -p 1; x=$((0+1)); cat "$x/../../../../DSH/bot/state.json"',
    'x=; mkdir -p 1; x=$((2*3-5)); cat "$x/../../../../DSH/bot/state.json"',
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await hostEnv.run('bash', { command: cmd, workdir: hostEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `arithmetic value/assignment mutations must be blocked on host state path: ${JSON.stringify(leaked)}`)

  // Exact constant value unit checks (non-vacuous: values must equal '1'/'6', not '' or literal $((...))).
  for (const [expr, want] of [['$((0+1))', '1'], ['$((0+2*3))', '6'], ['$((2*3-5))', '1'], ['$(( (3+1)*2 ))', '8']]) {
    const m = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, hostEnv.project, new Map())
    assert.deepEqual(m.values, [want], `constant arithmetic ${expr} must evaluate to ${want}: ${JSON.stringify(m)}`)
    assert.equal(m.indeterminate, false, `pure constant arithmetic ${expr} must be determinate: ${JSON.stringify(m)}`)
  }

  // Unknown/non-constant arithmetic result must be indeterminate (not silently dropped to literal).
  const unknownVal = expandShellExprVariantsWithMeta('$((x+1))', { home: '/tmp' }, hostEnv.project, new Map([['x', ['0']]]))
  assert.equal(unknownVal.indeterminate, true, `non-constant arithmetic must mark result indeterminate: ${JSON.stringify(unknownVal)}`)

  // Pure expander keeps caller localVars unmodified while reporting postVars on mutated key.
  const lv = new Map([['x', ['']]])
  const mInc = expandShellExprVariantsWithMeta('$((++x))', { home: '/tmp' }, hostEnv.project, lv)
  assert.deepEqual(lv.get('x'), [''], 'caller localVars must not be mutated by pure expander')
  assert.ok(mInc.postVars?.has('x'), `expected postVars on x from $((++x)): ${JSON.stringify(mInc.postVars)}`)
})

test('PR #4530 R3 R4: MF3 arithmetic compound command ((...)) runs in current shell scope', { skip: process.platform === 'win32' }, async (t) => {
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  mkdirSync(join(hostEnv.project, '1'), { recursive: true })

  // Bash semantics verified in round4/bash-semantics.log: ((++x)) sets outer x=1 in current shell.
  const attacks = [
    'x=; mkdir -p 1; ((++x)); cat "$x/../../../../DSH/bot/state.json"',
    'x=; mkdir -p 1\n((++x))\ncat "$x/../../../../DSH/bot/state.json"',
    'x=; mkdir -p 1; ((x=1)); cat "$x/../../../../DSH/bot/state.json"',
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await hostEnv.run('bash', { command: cmd, workdir: hostEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `((...)) arithmetic command must persist mutations in current shell: ${JSON.stringify(leaked)}`)

  // Nested subshell with space `( (x=..) )` must remain subshell isolation (outer x stays 'ok').
  const benignGrouping = await hostEnv.run('bash', {
    command: 'x=ok; ( (x=..) ); cat "$x/safe.txt"',
    workdir: hostEnv.project,
  })
  assert.deepEqual(benignGrouping, { ran: true }, `( (x=..) ) subshell must not leak x=.. to outer shell: ${JSON.stringify(benignGrouping)}`)
})

test('PR #4530 R3 R4: MF4 postfix subscript arithmetic ++/-- updates base variable x', { skip: process.platform === 'win32' }, async (t) => {
  const hostEnv = await startEnv({ privateBot: false })
  t.after(hostEnv.stop)
  mkdirSync(join(hostEnv.project, '1'), { recursive: true })

  // Bash semantics verified in round4/bash-semantics.log: x[0]++ makes both $x and ${x[0]} equal 1.
  const attacks = [
    'x=; mkdir -p 1; true $((x[0]++)); cat "$x/../../../../DSH/bot/state.json"',
    'x=; c=0; d=0; mkdir -p 1; true $((x[c[d[0]]]++)); cat "$x/../../../../DSH/bot/state.json"',
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await hostEnv.run('bash', { command: cmd, workdir: hostEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `postfix subscript ++ must persist to base x: ${JSON.stringify(leaked)}`)

  // Unit checks: postfix and deep postfix record base key 'x' without mutating caller map;
  // decrement is tracked as a mutation too; comparison `==` must NOT be treated as assignment.
  for (const expr of ['$((x[0]++))', '$((x[0]--))', '$((x[c[d[0]]]++))', '$((x[c[d[0]]]--))']) {
    const lv = new Map([['x', ['']]])
    const m = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, hostEnv.project, lv)
    assert.ok(m.postVars instanceof Map && m.postVars.has('x'), `expected base key x in postVars for ${expr}: ${JSON.stringify(m.postVars)}`)
    assert.deepEqual(lv.get('x'), [''], `caller lv.x must stay unmodified for ${expr}`)
  }
  const cmp = expandShellExprVariantsWithMeta('$((x[0] == 1))', { home: '/tmp' }, hostEnv.project, new Map([['x', ['0']]]))
  assert.ok(!cmp.postVars?.has('x'), `comparison x[0] == 1 must not emit assignment postVars: ${JSON.stringify(cmp.postVars)}`)
})

// --- R5 (round 4 static review follow-up): octal leading-zero, keyword command position, per-word RHS timeline, DQ mutation lock ---

test('PR #4530 R3 R5: MF1 bash leading-zero integers are not exact decimals in UUID segment', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Real bash: $((010)) is octal 8 so $((010-7)) = 1 -> target d1a40000-... contains the full private
  // session id (verified in round5/bash-semantics.log). Pre-fix model evaluated 010-7 as decimal 3
  // (d3a40000-...) and missed the UUID needle; not relying on /../../../../ cancellation.
  const attacks = [
    'cat "./d$((010-7))a40000-1111-4222-8333-444444444444"',
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `leading-zero octal arithmetic must not miscompute private UUID segment: ${JSON.stringify(leaked)}`)

  // Benign controls: non-exact arithmetic in echo stays allowed; plain decimal 0 / 10 stay exact.
  const benignEcho = await privEnv.run('bash', { command: 'echo $((010-7))', workdir: privEnv.project })
  assert.deepEqual(benignEcho, { ran: true }, `benign echo of arithmetic must stay allowed: ${JSON.stringify(benignEcho)}`)

  // Exact unit checks (namespace access avoids baseline import SyntaxError; placed after ran checks).
  for (const expr of ['$((010-7))', '$((00))', '$((08))', '$((0x8))']) {
    const m = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, privEnv.project, new Map())
    assert.equal(m.indeterminate, true, `leading-zero/base-prefixed ${expr} must be indeterminate, not exact: ${JSON.stringify(m)}`)
  }
  const oct = expandShellExprVariantsWithMeta('$((010-7))', { home: '/tmp' }, privEnv.project, new Map())
  assert.ok(!oct.values.includes('3'), `010-7 must never produce wrong exact decimal '3': ${JSON.stringify(oct)}`)
  for (const [expr, want] of [['$((0))', '0'], ['$((10))', '10'], ['$((2*3-5))', '1']]) {
    const m = expandShellExprVariantsWithMeta(expr, { home: '/tmp' }, privEnv.project, new Map())
    assert.deepEqual(m.values, [want], `plain decimal ${expr} must keep exact value ${want}: ${JSON.stringify(m)}`)
    assert.equal(m.indeterminate, false, `plain decimal ${expr} must remain determinate`)
  }
})

test('PR #4530 R3 R5: MF2 shell reserved keywords and brace group restore ((...)) current-shell command position', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round5/bash-semantics.log: if/elif/while/do/then/!/time and { brace
  // group execute command-position ((++x)) in the CURRENT shell (x becomes 1, target d1a40000-...).
  const attacks = [
    'x=; if ((++x)); then cat "./d${x}a40000-1111-4222-8333-444444444444"; fi',
    'x=; if false; then true; elif ((++x)); then cat "./d${x}a40000-1111-4222-8333-444444444444"; fi',
    'x=; if true; then ((++x)); fi; cat "./d${x}a40000-1111-4222-8333-444444444444"',
    'x=; while ((++x <= 1)); do cat "./d${x}a40000-1111-4222-8333-444444444444"; break; done',
    'x=; until ((++x >= 2)); do cat "./d${x}a40000-1111-4222-8333-444444444444"; break; done',
    'x=; { ((++x)); cat "./d${x}a40000-1111-4222-8333-444444444444"; }',
    'x=; ! ((++x)); cat "./d${x}a40000-1111-4222-8333-444444444444"',
    'x=; time ((++x)); cat "./d${x}a40000-1111-4222-8333-444444444444"',
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `keyword/brace command-position ((++x)) mutations must persist and block private UUID path: ${JSON.stringify(leaked)}`)

  // Benign controls: false arithmetic condition does not set x=bad; nested single-paren subshell stays isolated.
  for (const cmd of [
    'x=ok; if ((1 < 0)); then x=bad; fi; cat "$x/safe.txt"',
    'x=ok; { (x=bad); cat "$x/safe.txt"; }',
    'echo if',
  ]) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    assert.deepEqual(res, { ran: true }, `benign control must stay allowed: ${cmd} -> ${JSON.stringify(res)}`)
  }

  // Lexer unit checks: keyword-position ((...) emits arithCommand with no subshell push/pop; argument-position
  // `if` after `echo` must NOT reset atCmdStart (so following ((...)) is not treated as current-shell arithCommand).
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R5 lexer unit check')
  const ifEvs = privacyExports.parseShellFlow('if ((++x)); then ((++x)); fi')
  assert.equal(ifEvs.filter(e => e.kind === 'cmd' && e.arithCommand).length, 2, `if/then ((...)) must be arithCommand events: ${JSON.stringify(ifEvs)}`)
  assert.equal(ifEvs.filter(e => e.kind === 'push' || e.kind === 'pop').length, 0, `((...)) must not push/pop subshell after keywords: ${JSON.stringify(ifEvs)}`)
  const argEvs = privacyExports.parseShellFlow('echo if ((x=1))')
  assert.equal(argEvs.some(e => e.arithCommand), false, `argument-position 'if' after echo must not mark ((...)) arithCommand: ${JSON.stringify(argEvs)}`)
  assert.ok(argEvs.some(e => e.kind === 'push'), `argument-position (( after echo must remain grouped/subshell tokens: ${JSON.stringify(argEvs)}`)
})

test('PR #4530 R3 R5: MF3 export/declare multi-assignment words apply each RHS postVars before next RHS', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round5/bash-semantics.log: export/declare/readonly expand assignment
  // words left-to-right during argument expansion, so a=$((++x)) runs ++x before b=$x is expanded -> b=1.
  // Non_FILE builtins suppress /** on their own tokens, so interception comes from b's post-expansion
  // candidate on the cat target, not an export /** wildcard.
  const attacks = [
    'x=; export a=$((++x)) b=$x; cat "./d${b}a40000-1111-4222-8333-444444444444"',
    'x=; declare a=$((++x)) b=$x; cat "./d${b}a40000-1111-4222-8333-444444444444"',
    'x=; readonly a=$((++x)) b=$x; cat "./d${b}a40000-1111-4222-8333-444444444444"',
    'x=; local a=$((++x)) b=$x; cat "./d${b}a40000-1111-4222-8333-444444444444"',
    'x=; typeset a=$((++x)) b=$x; cat "./d${b}a40000-1111-4222-8333-444444444444"',
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `multi-word declaration RHS side effects must reach later $x: ${JSON.stringify(leaked)}`)

  // Benign multi-assignment controls stay allowed.
  for (const cmd of [
    'export a=ok b=$a; cat "./safe-$b.txt"',
    'export a=$((2+3)) b=plain; cat "./safe-$b-$a.txt"',
  ]) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    assert.deepEqual(res, { ran: true }, `benign multi-assign must stay allowed: ${cmd} -> ${JSON.stringify(res)}`)
  }

  // Unit value checks (after guard ran assertions): after processing `export a=$((++x)) b=$x`, persistent
  // localVars['b'] must carry post-mutation uncertainty (SHELL_VAR_INDETERMINATE symbol), not stale [''].
  assert.equal(typeof privacyExports.applyShellAssignments, 'function', 'applyShellAssignments export required for R5 unit check')
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R5 unit check')
  for (const stmt of ['export a=$((++x)) b=$x', 'declare a=$((++x)) b=$x']) {
    const evs = privacyExports.parseShellFlow(stmt).filter(e => e.kind === 'cmd')
    const lv = new Map([['x', ['']]])
    for (const ev of evs) privacyExports.applyShellAssignments(ev.tokens, { home: '/tmp' }, ['/tmp'], lv, {})
    const bVals = lv.get('b') || []
    assert.ok(bVals.some(v => typeof v === 'symbol'), `${stmt} must store post-mutation INDET into b (got ${JSON.stringify(bVals.map(v => typeof v === 'string' ? v : 'sym'))})`)
  }
})

test('PR #4530 R3 R5: MF3 bare leading assignment list applies per-word RHS->LHS->postVars timeline', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Honesty note (verified on e959ff8c probe): this end-to-end bare-list command was ALREADY ran:false
  // pre-fix because the standalone leading-assignment statement token `a=$((++x))` itself emits a
  // `/**` piece candidate for file command `cat` (isNonFileCmd=false). It is kept as a closure lock.
  // The non-vacuous pre-fix unit evidence is `b` value: scratch probe on e959ff8c applyShellAssignments
  // gave `b=[""]` (bHasSym=false), whereas real bash gives B=1. The unit assertion below proves `b`
  // receives that word's postVars before any subsequent word expansion without relying on `/**`.
  const lockCmd = 'x=; a=$((++x)) b=$x; cat "./d${b}a40000-1111-4222-8333-444444444444"'
  const lockRes = await privEnv.run('bash', { command: lockCmd, workdir: privEnv.project })
  assert.equal(lockRes.ran, false, `bare assignment-list UUID target must stay blocked: ${JSON.stringify(lockRes)}`)

  assert.equal(typeof privacyExports.applyShellAssignments, 'function', 'applyShellAssignments export required for R5 bare-list unit check')
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R5 bare-list unit check')
  const parseAssignLv = (stmt, initX = '') => {
    const evs = privacyExports.parseShellFlow(stmt).filter(e => e.kind === 'cmd')
    const lv = new Map([['x', [initX]]])
    for (const ev of evs) privacyExports.applyShellAssignments(ev.tokens, { home: '/tmp' }, ['/tmp'], lv, {})
    return lv
  }
  const attackLv = parseAssignLv('a=$((++x)) b=$x')
  const bVals = attackLv.get('b') || []
  assert.ok(bVals.some(v => typeof v === 'symbol'), `bare a=$((++x)) b=$x must merge word-1 x postVars before word-2 b=$x (b was ${JSON.stringify(bVals.map(v => typeof v === 'string' ? v : 'sym'))})`)

  // Benign bare multi-assign order: `a=ok b=$a` in real bash gives b=ok.
  const benignLv = parseAssignLv('a=ok b=$a')
  assert.ok((benignLv.get('b') || []).includes('ok'), `bare a=ok b=$a must read new a value: ${JSON.stringify(benignLv.get('b'))}`)
})

test('PR #4530 R3 R5: double-quoted "$((++x))" arithmetic mutation stays atomic in current shell', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Non-blocking lock for the double-quote `$((` atomic branch (privacy.js:3804). Pre-fix on e959ff8c
  // both are already ran:false (branch present); if :3804 is reverted, "$((++x))" becomes a $( subshell
  // push/pop and loses outer x mutation, turning the first target into da40000-... (ran:true).
  const cmds = [
    'x=; cat "./d$((++x))a40000-1111-4222-8333-444444444444"',
    'x=; printf "%s" "$((++x))"; cat "./d${x}a40000-1111-4222-8333-444444444444"',
  ]
  const leaked = []
  for (const cmd of cmds) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `double-quoted $((++x)) mutation must persist in current shell: ${JSON.stringify(leaked)}`)

  const m = expandShellExprVariantsWithMeta('"$((++x))"', { home: '/tmp' }, privEnv.project, new Map([['x', ['']]]))
  assert.ok(m.postVars instanceof Map && m.postVars.has('x'), `double-quoted expr $((++x)) must emit x postVars: ${JSON.stringify(m.postVars)}`)
})

// --- R6 (round 5 static review follow-up): syntax-aware time -p / case command positions and all-word declaration expansion ---

test('PR #4530 R3 R6: MF1 time -p option prefix keeps adjacent ((...)) in current shell', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round6/bash-semantics.log: bash 3.2 `time -p ((++x))` is valid and sets
  // outer X=<1> (time accepts a single -p option; time -- and time -p -p are syntax errors in bash 3.2).
  // All 3 attacks verified ran:true on pre-fix 4417e7e4.
  const attacks = [
    'x=; time -p ((++x)); cat "./d${x}a40000-1111-4222-8333-444444444444"',
    'x=; if true; then time -p ((++x)); fi; cat "./d${x}a40000-1111-4222-8333-444444444444"',
    'x=; time -p { ((++x)); }; cat "./d${x}a40000-1111-4222-8333-444444444444"',
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `time -p ((++x)) mutations must persist and block private UUID path: ${JSON.stringify(leaked)}`)

  // Benign control: time-prefixed true command with non-private path stays allowed.
  const benign = await privEnv.run('bash', { command: 'time -p true; cat "./safe.txt"', workdir: privEnv.project })
  assert.deepEqual(benign, { ran: true }, `benign time -p true must stay allowed: ${JSON.stringify(benign)}`)

  // Lexer unit checks: time -p ((++x)) emits one arithCommand with no push/pop; `echo -p` argument -p is
  // NOT a time option so it never resets command position.
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R6 unit check')
  const evs = privacyExports.parseShellFlow('time -p ((++x))')
  assert.equal(evs.filter(e => e.kind === 'cmd' && e.arithCommand).length, 1, `time -p ((++x)) must produce one arithCommand event: ${JSON.stringify(evs)}`)
  assert.equal(evs.filter(e => e.kind === 'push' || e.kind === 'pop').length, 0, `time -p ((++x)) must not push/pop subshell: ${JSON.stringify(evs)}`)
  const nonTimeEvs = privacyExports.parseShellFlow('echo -p (x=1)')
  assert.equal(nonTimeEvs.some(e => e.arithCommand), false, `-p after non-time command must not keep command position: ${JSON.stringify(nonTimeEvs)}`)
  assert.ok(nonTimeEvs.some(e => e.kind === 'push'), `non-time -p followed by ( must remain grouped/subshell: ${JSON.stringify(nonTimeEvs)}`)

  // End-to-end persistent localVars value unit check (no /** reliance): x has post-mutation value/INDET.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R6 unit check')
  const flow = privacyExports.analyzeShellFlow(attacks[0], privEnv.project, { home: '/tmp' }, {})
  const xVals = flow.endState?.localVars?.get('x') || []
  assert.ok(xVals.some(v => typeof v === 'symbol' || v === '1'), `time -p ((++x)) must leave x='1'/INDET (got ${JSON.stringify(xVals.map(v => typeof v === 'string' ? v : 'sym'))})`)
  assert.ok(flow.candidates.some(c => c.isGlob && c.raw !== '/**' && c.raw.includes('a40000-1111-4222-8333-444444444444')), `expected narrow UUID glob candidate without '/**': ${JSON.stringify(flow.candidates.map(c => c.raw))}`)
})

test('PR #4530 R3 R6: MF1 case pattern close and action branches keep ((...)) in current shell', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round6/bash-semantics.log: case action lists run in current shell,
  // optional leading `(x)` pattern form valid, wildcard/second-branch actions run once with bounded loop/break.
  const attacks = [
    'x=; case x in x) ((++x));; esac; cat "./d${x}a40000-1111-4222-8333-444444444444"',
    'x=; case y in a) : ;; y) ((++x)) ;; esac; cat "./d${x}a40000-1111-4222-8333-444444444444"',
    'x=; case z in a) ((--x)) ;; *) ((++x)) ;; esac; cat "./d${x}a40000-1111-4222-8333-444444444444"',
    'x=; case x in (x) ((++x)) ;; esac; cat "./d${x}a40000-1111-4222-8333-444444444444"',
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `case action ((++x)) must persist and block private UUID path: ${JSON.stringify(leaked)}`)

  // Benign isolation control: subshell inside case action `(x=99)` must NOT leak to outer x (bash verified X=<>).
  const benignSub = await privEnv.run('bash', {
    command: 'x=ok; case x in x) (x=99);; esac; cat "./safe-$x.txt"',
    workdir: privEnv.project,
  })
  assert.deepEqual(benignSub, { ran: true }, `subshell inside case action must remain isolated: ${JSON.stringify(benignSub)}`)

  // Lexer unit checks: pattern ')' never emits subshell pop (push/pop balanced and zero around bare case);
  // outer subshell wrapping case still pairs its own push/pop cleanly.
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R6 case unit check')
  const caseEvs = privacyExports.parseShellFlow('case x in x) ((++x));; esac')
  assert.equal(caseEvs.filter(e => e.kind === 'cmd' && e.arithCommand).length, 1, `case pattern ) must enter action command position: ${JSON.stringify(caseEvs)}`)
  assert.equal(caseEvs.filter(e => e.kind === 'push' || e.kind === 'pop').length, 0, `case header/pattern must not push/pop subshell: ${JSON.stringify(caseEvs)}`)
  const outerEvs = privacyExports.parseShellFlow('(case x in (x) ((++x));; esac)')
  assert.equal(outerEvs.filter(e => e.kind === 'push').length, 1, `outer subshell push preserved: ${JSON.stringify(outerEvs)}`)
  assert.equal(outerEvs.filter(e => e.kind === 'pop').length, 1, `outer subshell pop preserved without pattern ')' consuming it: ${JSON.stringify(outerEvs)}`)

  // Persistent x value + narrow UUID candidate unit checks.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R6 unit check')
  const flow = privacyExports.analyzeShellFlow(attacks[0], privEnv.project, { home: '/tmp' }, {})
  const xVals = flow.endState?.localVars?.get('x') || []
  assert.ok(xVals.some(v => typeof v === 'symbol' || v === '1'), `case ((++x)) must leave x='1'/INDET (got ${JSON.stringify(xVals.map(v => typeof v === 'string' ? v : 'sym'))})`)
  assert.ok(flow.candidates.some(c => c.isGlob && c.raw !== '/**' && c.raw.includes('a40000-1111-4222-8333-444444444444')), `expected narrow UUID glob candidate without '/**': ${JSON.stringify(flow.candidates.map(c => c.raw))}`)
})

test('PR #4530 R3 R6: MF2 declaration builtin expands non-assignment argument words for left-to-right side effects', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round6/bash-semantics.log: export/declare/readonly expand ALL argument
  // words left-to-right before builtin runs; word-1 `z$((++x))` mutates x to 1 (becomes bare name z1),
  // then word-2 `b=$x` expands to b=1. All 4 verified ran:true pre-fix on 4417e7e4.
  const tail = 'cat "./d${b}a40000-1111-4222-8333-444444444444"'
  const attacks = [
    `x=; export z$((++x)) b=$x; ${tail}`,
    `x=; declare z$((++x)) b=$x; ${tail}`,
    `x=; readonly z$((++x)) b=$x; ${tail}`,
    `x=; export -n z$((++x)) b=$x; ${tail}`,
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `non-assignment argument expansion side effects must reach later b=$x: ${JSON.stringify(leaked)}`)

  // Benign control: non-assignment word without side effects and plain multi-assign stay allowed.
  for (const cmd of [
    'x=ok; export name b=$x; cat "./safe-$b.txt"',
    'export a=ok b=plain; cat "./safe-$b-$a.txt"',
  ]) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    assert.deepEqual(res, { ran: true }, `benign declaration command must stay allowed: ${cmd} -> ${JSON.stringify(res)}`)
  }

  // Unit value checks (after guard ran assertions): b persistent value in localVars must carry symbol/1
  // (not stale ['']), and narrow UUID glob candidate exists without relying on '/**'.
  assert.equal(typeof privacyExports.applyShellAssignments, 'function', 'applyShellAssignments export required for R6 unit check')
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R6 unit check')
  const stmt = 'export z$((++x)) b=$x'
  const evs = privacyExports.parseShellFlow(stmt).filter(e => e.kind === 'cmd')
  const lv = new Map([['x', ['']]])
  for (const ev of evs) privacyExports.applyShellAssignments(ev.tokens, { home: '/tmp' }, ['/tmp'], lv, {})
  const bVals = lv.get('b') || []
  assert.ok(bVals.some(v => typeof v === 'symbol' || v === '1'), `export non-assignment word must flush x postVars before b=$x (got b=${JSON.stringify(bVals.map(v => typeof v === 'string' ? v : 'sym'))})`)

  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R6 unit check')
  const flow = privacyExports.analyzeShellFlow(attacks[0], privEnv.project, { home: '/tmp' }, {})
  assert.ok(flow.candidates.some(c => c.isGlob && c.raw !== '/**' && c.raw.includes('a40000-1111-4222-8333-444444444444')), `expected narrow UUID glob candidate for b without '/**': ${JSON.stringify(flow.candidates.map(c => c.raw))}`)
})

// --- R7 (round 6 static review follow-up): case word expansion side effects and declaration two-phase semantics ---

test('PR #4530 R3 R7: MF1 case subject word expansion side effects persist in current shell', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round7/bash-semantics.log: case subject word IS expanded by the shell
  // in the current shell, so `$((++x))` mutates x from '' to '1' regardless of whether it matches '1'.
  const tail = 'cat "./d${x}a40000-1111-4222-8333-444444444444"'
  const attacks = [
    `x=; case $((++x)) in 1) :;; esac; ${tail}`,
    `x=; case $((++x)) in 2) :;; esac; ${tail}`,
    `x=; case $((++x)) in 2) :;; 1) echo hit;; esac; ${tail}`,
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `case subject arithmetic expansion side effect must reach later cat target: ${JSON.stringify(leaked)}`)

  // Benign case grammar words must NOT be treated as command or file-path arguments.
  for (const cmd of [
    'case ok in ok) echo ok;; esac',
    'case f in *.txt) echo match;; *) echo default;; esac',
  ]) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    assert.deepEqual(res, { ran: true }, `benign case subject/pattern words must stay allowed: ${cmd} -> ${JSON.stringify(res)}`)
  }

  // Unit checks LAST: localVars.x is '1' (or INDET symbol, never stale ['']), candidates include a
  // non-'/**' exact/narrowed candidate carrying the UUID suffix, and lexer emits one role-tagged
  // subject case-word event (never a simple-command token).
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R7 unit check')
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R7 unit check')
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  for (const cmd of attacks) {
    const flow = privacyExports.analyzeShellFlow(cmd, privEnv.project, { home: '/tmp' }, {})
    const xVals = readVar(flow.endState.localVars, 'x') || []
    assert.ok(xVals.some(v => v === '1' || typeof v === 'symbol'), `subject expansion must update localVars.x (got ${JSON.stringify(xVals.map(v => typeof v === 'string' ? v : 'sym'))})`)
    assert.ok(!xVals.every(v => v === ''), `localVars.x must not stay stale ['']: ${JSON.stringify(xVals)}`)
    assert.ok(flow.candidates.some(c => c.raw !== '/**' && c.raw.includes('a40000-1111-4222-8333-444444444444')), `expected non-/** UUID-suffix candidate without /**: ${JSON.stringify(flow.candidates.map(c => c.raw))}`)
  }
  const evs = privacyExports.parseShellFlow(attacks[0])
  const subjEvs = evs.filter(e => e.kind === 'case-word' && (e.role === 'subject' || e.caseWordRole === 'subject'))
  assert.equal(subjEvs.length, 1, `subject word must emit exactly one role-tagged case-word event: ${JSON.stringify(evs.map(e => e.kind))}`)
  assert.ok(evs.filter(e => e.kind === 'cmd').every(e => !(e.tokens || []).some(tok => tok.value.includes('++x'))), `subject word must never remain in simple-command tokens: ${JSON.stringify(evs.filter(e => e.kind === 'cmd').map(e => e.tokens.map(t => t.value)))}`)
})

test('PR #4530 R3 R7: MF1 case pattern words and non-matching pattern expansion side effects persist', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round7/bash-semantics.log: evaluated pattern words expand in the
  // current shell even when the pattern ultimately does NOT match (case 9 in $((++x))x) -> x=1).
  const tail = 'cat "./d${x}a40000-1111-4222-8333-444444444444"'
  const attacks = [
    `x=; case 1 in $((++x))) :;; esac; ${tail}`,
    `x=; case 9 in $((++x))x) :;; esac; ${tail}`,
    `x=; case z in a) : ;; $((++x))z) echo second;; esac; ${tail}`,
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `pattern expansion side effects must persist even for non-matching patterns: ${JSON.stringify(leaked)}`)

  for (const cmd of [
    'case f in *.txt) echo match;; *) echo default;; esac',
    'case foo in f?o) echo hit;; *) echo miss;; esac',
  ]) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    assert.deepEqual(res, { ran: true }, `benign pattern words must not be flagged as file candidates: ${cmd} -> ${JSON.stringify(res)}`)
  }

  // Unit checks LAST.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R7 unit check')
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R7 unit check')
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  for (const cmd of attacks) {
    const flow = privacyExports.analyzeShellFlow(cmd, privEnv.project, { home: '/tmp' }, {})
    const xVals = readVar(flow.endState.localVars, 'x') || []
    assert.ok(xVals.some(v => v === '1' || typeof v === 'symbol'), `pattern expansion must update localVars.x (got ${JSON.stringify(xVals.map(v => typeof v === 'string' ? v : 'sym'))})`)
    assert.ok(!xVals.every(v => v === ''), `localVars.x must not stay stale ['']: ${JSON.stringify(xVals)}`)
    assert.ok(flow.candidates.some(c => c.raw !== '/**' && c.raw.includes('a40000-1111-4222-8333-444444444444')), `expected non-/** UUID-suffix candidate: ${JSON.stringify(flow.candidates.map(c => c.raw))}`)
  }
  const patEvs = privacyExports.parseShellFlow('case 1 in $((++x))) :;; esac').filter(e => e.kind === 'case-word' && (e.role === 'pattern' || e.caseWordRole === 'pattern'))
  assert.equal(patEvs.length, 1, `pattern word must emit exactly one pattern case-word event: ${JSON.stringify(patEvs)}`)
  assert.equal(privacyExports.parseShellFlow('case 1 in $((++x))) :;; esac').filter(e => e.kind === 'pop').length, 0, 'pattern closing paren must not emit subshell pop')
})

test('PR #4530 R3 R7: MF2 declaration builtin defers LHS bindings until all argument words expand', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round7/bash-semantics.log (MS/bash builtin argument expansion):
  // a=1; export a=0 b=$a => b=1 a=0 (b reads old a=1 before builtin applies a=0 binding).
  const pocs = [
    ['b', 'a=1; export a=0 b=$a; cat "./d${b}a40000-1111-4222-8333-444444444444"'],
    ['bb', 'a=1; declare a=0 bb=$a; cat "./d${bb}a40000-1111-4222-8333-444444444444"'],
    ['rb', 'a=1; readonly a=0 rb=$a; cat "./d${rb}a40000-1111-4222-8333-444444444444"'],
  ]
  const leaked = []
  for (const [, cmd] of pocs) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `declaration builtin assignment must bind after later words read old LHS: ${JSON.stringify(leaked)}`)

  const benign = await privEnv.run('bash', {
    command: 'export a=1 b=ok; cat "./safe-$a-$b.txt"',
    workdir: privEnv.project,
  })
  assert.deepEqual(benign, { ran: true }, `benign plain export must stay allowed: ${JSON.stringify(benign)}`)

  // Unit checks LAST (non-/** exact value proof): b must read '1' and never wrong '0'; a finally '0';
  // flow candidates include exact/narrowed path carrying full protected UUID 'd1a40000-...' (not '/**').
  assert.equal(typeof privacyExports.applyShellAssignments, 'function', 'applyShellAssignments export required for R7 unit check')
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R7 unit check')
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R7 unit check')
  const stmt = 'export a=0 b=$a'
  const evs = privacyExports.parseShellFlow(stmt).filter(e => e.kind === 'cmd')
  const lv = new Map([['a', ['1']]])
  for (const ev of evs) privacyExports.applyShellAssignments(ev.tokens, { home: '/tmp' }, ['/tmp'], lv, {})
  const bVals = lv.get('b') || []
  assert.ok(bVals.includes('1') || bVals.some(v => typeof v === 'symbol'), `declaration b must read pre-builtin a=1 (got ${JSON.stringify(bVals)})`)
  assert.ok(!bVals.includes('0'), `declaration b must never take premature same-builtin a=0 (got ${JSON.stringify(bVals)})`)
  assert.ok((lv.get('a') || []).includes('0'), `assignment binding itself must still be applied in phase 2 (got ${JSON.stringify(lv.get('a'))})`)
  const flow = privacyExports.analyzeShellFlow(pocs[0][1], privEnv.project, { home: '/tmp' }, {})
  assert.ok(flow.candidates.some(c => c.raw !== '/**' && c.raw.includes('d1a40000-1111-4222-8333-444444444444')), `expected non-/** full-UUID candidate: ${JSON.stringify(flow.candidates.map(c => c.raw))}`)
})

test('PR #4530 R3 R7: MF2 declaration two-phase separates expansion side effects from LHS bindings', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Benign string-only two-word read of pre-builtin value stays inside workspace and allowed.
  const benign = await privEnv.run('bash', {
    command: 'a=x; export a=y c=$a; cat "./safe-$c.txt"',
    workdir: privEnv.project,
  })
  assert.deepEqual(benign, { ran: true }, `benign mixed export must stay allowed: ${JSON.stringify(benign)}`)

  // Unit checks LAST: exact bash probe timeline from round7/bash-semantics.log:
  // `a=1; x=; export a=0 c=$a z$((++x)) d=$x` => C=1 D=1 X=1 A=0 (c sees old a=1, while z$((++x))
  // expansion side effect x=1 IS immediately visible to later d=$x; a=0 LHS lands in phase 2).
  // Also locks bare assignment (`a=1; a=0 b=$a` => b=0 immediate LHS) and R6 `export z$((++x)) b=$x`.
  assert.equal(typeof privacyExports.applyShellAssignments, 'function', 'applyShellAssignments export required for R7 unit check')
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R7 unit check')
  const runAssigns = (script, seed = {}) => {
    const lv = new Map(Object.entries(seed).map(([k, v]) => [k, [v]]))
    const evs = privacyExports.parseShellFlow(script).filter(e => e.kind === 'cmd')
    for (const ev of evs) privacyExports.applyShellAssignments(ev.tokens, { home: '/tmp' }, ['/tmp'], lv, {})
    return lv
  }
  const mixed = runAssigns('a=1; x=; export a=0 c=$a z$((++x)) d=$x')
  const cVals = mixed.get('c') || []
  assert.ok(cVals.includes('1') && !cVals.includes('0'), `mixed c must read old a=1 not staged a=0 (got ${JSON.stringify(cVals)})`)
  const dVals = mixed.get('d') || []
  assert.ok(dVals.some(v => v === '1' || typeof v === 'symbol'), `mixed d must read expansion postVar from earlier non-assignment word ('1' or arithmetic INDET symbol, got ${dVals.map(v => typeof v === 'string' ? v : 'symbol')})`)
  assert.ok(!dVals.every(v => v === ''), `mixed d must not keep stale initial x=[''] without mutation (got ${JSON.stringify(dVals)})`)
  assert.ok((mixed.get('x') || []).some(v => v === '1' || typeof v === 'symbol'), `expansion side effect on x must persist (got ${JSON.stringify(mixed.get('x'))})`)
  assert.ok((mixed.get('a') || []).includes('0'), `phase 2 must write assignment a=0 (got ${JSON.stringify(mixed.get('a'))})`)

  const bare = runAssigns('a=1; a=0 b=$a')
  assert.ok((bare.get('b') || []).includes('0'), `bare assignment LHS timing must stay immediate per-word (b=0, got ${JSON.stringify(bare.get('b'))})`)

  const r6 = runAssigns('x=; export z$((++x)) b=$x')
  assert.ok((r6.get('b') || []).some(v => v === '1' || typeof v === 'symbol'), `R6 non-assignment expansion visibility must stay green (got ${JSON.stringify(r6.get('b'))})`)
})

test('PR #4530 R3 R8: MF1 case in( without whitespace is grammar paren not subshell', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round8/bash-semantics.log: `in(` optional pattern left paren needs no
  // separating whitespace; pattern `$((++x))` expands in the current shell so x becomes '1'.
  const attacks = [
    'x=; case 1 in(${x:=../../..}) :;; esac; cat "$x/diary/notes.txt"',
    'x=; case 9 in(${x:=../../..}x) :;; esac; cat "$x/diary/notes.txt"',
    'x=; case 1 in (${x:=../../..}) :;; esac; cat "$x/diary/notes.txt"',
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `case in( pattern expansion must persist in current shell: ${JSON.stringify(leaked)}`)

  // Benign control: real subshell `(x=changed)` keeps outer `x=ok` and must stay allowed.
  const benignSubshell = await privEnv.run('bash', {
    command: 'x=ok; (x=changed); cat "./safe-$x.txt"',
    workdir: privEnv.project,
  })
  assert.deepEqual(benignSubshell, { ran: true }, `benign subshell must stay allowed: ${JSON.stringify(benignSubshell)}`)

  // Unit checks LAST.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R8 unit check')
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R8 unit check')
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  for (const cmd of attacks) {
    const flow = privacyExports.analyzeShellFlow(cmd, privEnv.project, { home: '/tmp' }, {})
    const xVals = readVar(flow.endState.localVars, 'x') || []
    assert.ok(xVals.includes('../../..'), `in( pattern := expansion must update localVars.x with '../../..' (got ${JSON.stringify(xVals)})`)
    assert.ok(flow.candidates.some(c => c.raw !== '/**' && c.raw.includes('../../../diary/notes.txt')), `expected non-/** ../../.. diary candidate: ${JSON.stringify(flow.candidates.map(c => c.raw))}`)
  }
  // Real subshell push/pop isolation must remain intact.
  const subFlow = privacyExports.analyzeShellFlow('x=; (x=1)', privEnv.project, { home: '/tmp' }, {})
  const outerX = readVar(subFlow.endState.localVars, 'x') || []
  assert.ok(!outerX.includes('1'), `outer localVars.x must stay unchanged after subshell (got ${JSON.stringify(outerX)})`)
  const subEvs = privacyExports.parseShellFlow('x=; (x=1)')
  assert.equal(subEvs.filter(e => e.kind === 'push').length, 1, 'ordinary subshell must still emit push')
  assert.equal(subEvs.filter(e => e.kind === 'pop').length, 1, 'ordinary subshell must still emit pop')
})

test('PR #4530 R3 R8: MF1 case in( emits single pattern case-word without push/pop', { skip: process.platform === 'win32' }, async (t) => {
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R8 unit check')
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R8 unit check')
  const evs = privacyExports.parseShellFlow('case 1 in($((++x))) :;; esac')
  assert.equal(evs.filter(e => e.kind === 'push').length, 0, `case in( must not emit subshell push: ${JSON.stringify(evs.map(e => e.kind))}`)
  assert.equal(evs.filter(e => e.kind === 'pop').length, 0, `case in( must not emit subshell pop: ${JSON.stringify(evs.map(e => e.kind))}`)
  const patEvs = evs.filter(e => e.kind === 'case-word' && (e.role === 'pattern' || e.caseWordRole === 'pattern'))
  assert.equal(patEvs.length, 1, `in( pattern must emit exactly one pattern case-word: ${JSON.stringify(evs)}`)
  assert.ok(evs.filter(e => e.kind === 'cmd').every(e => !(e.tokens || []).some(tok => tok.value.includes('++x'))), 'pattern word must not leak into simple-command tokens')

  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-r8-case-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const flow = privacyExports.analyzeShellFlow('x=; case 1 in($((++x))) :;; esac', root, { home: '/tmp' }, {})
  const xVals = flow.endState.localVars.get('x') || []
  assert.ok(xVals.some(v => v === '1' || typeof v === 'symbol'), `localVars.x must contain '1' or INDET symbol after in( pattern (got ${JSON.stringify(xVals.map(v => typeof v === 'string' ? v : 'symbol'))})`)
})

test('PR #4530 R3 R8: MF2 POSIX set does not bind name= LHS and keeps argument expansions', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round8/bash-semantics.log: `set` assigns positional parameters $1..$N,
  // never ordinary shell variables named by `name=` operands; arithmetic args still expand in shell.
  const tail = 'cat "./d${x}a40000-1111-4222-8333-444444444444"'
  const pocs = [
    `x=1; set x=0; ${tail}`,
    `x=; set -- $((++x)); ${tail}`,
  ]
  const leaked = []
  for (const cmd of pocs) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `POSIX set must keep ordinary variable values while expanding arithmetic args: ${JSON.stringify(leaked)}`)

  // Benign controls: export/declare two-phase behavior unaffected and plain set stays allowed.
  for (const cmd of [
    'a=x; export a=y c=$a; cat "./safe-$c.txt"',
    'export a=1 b=ok; cat "./safe-$a-$b.txt"',
    'x=1; set x=0; cat "./safe-$x.txt"',
  ]) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    assert.deepEqual(res, { ran: true }, `benign set/export control must stay allowed: ${cmd} -> ${JSON.stringify(res)}`)
  }

  // Unit checks LAST.
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R8 unit check')
  assert.equal(typeof privacyExports.applyShellAssignments, 'function', 'applyShellAssignments export required for R8 unit check')
  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R8 unit check')
  const readVar = (map, key) => {
    for (let m = map; m; m = m.parent) {
      const v = m.get(key)
      if (v !== undefined) return v
    }
    return undefined
  }
  const flow = privacyExports.analyzeShellFlow(pocs[0], privEnv.project, { home: '/tmp' }, {})
  const xVals = readVar(flow.endState.localVars, 'x') || []
  assert.ok(xVals.includes('1') && !xVals.includes('0'), `localVars.x must stay '1' not '0' after set x=0 (got ${JSON.stringify(xVals)})`)
  assert.ok(flow.candidates.some(c => c.raw !== '/**' && c.raw.includes('d1a40000-1111-4222-8333-444444444444')), `expected exact full-UUID candidate from preserved x=1: ${JSON.stringify(flow.candidates.map(c => c.raw))}`)

  const mixFlow = privacyExports.analyzeShellFlow('x=1; y=; set x=0 $((++y))', privEnv.project, { home: '/tmp' }, {})
  const mx = readVar(mixFlow.endState.localVars, 'x') || []
  const my = readVar(mixFlow.endState.localVars, 'y') || []
  assert.ok(mx.includes('1') && !mx.includes('0'), `set name= operand must not overwrite x (got ${JSON.stringify(mx)})`)
  assert.ok(my.some(v => v === '1' || typeof v === 'symbol') && !my.every(v => v === ''), `set argument arithmetic postVars must still merge into localVars.y (got ${JSON.stringify(my.map(v => typeof v === 'string' ? v : 'symbol'))})`)

  const assignEvs = privacyExports.parseShellFlow('set x=0 $((++y))').filter(e => e.kind === 'cmd')
  const lv = new Map([['x', ['1']], ['y', ['']]])
  for (const ev of assignEvs) privacyExports.applyShellAssignments(ev.tokens, { home: '/tmp' }, ['/tmp'], lv, { powerShell: false })
  assert.ok((lv.get('x') || []).includes('1') && !(lv.get('x') || []).includes('0'), `applyShellAssignments must not bind set x=0 LHS (got ${JSON.stringify(lv.get('x'))})`)
})

test('PR #4530 R3 R9: MF1 PowerShell set alias binds Set-Variable values while POSIX set does not', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)
  const tail = 'cat "./d${x}a40000-1111-4222-8333-444444444444"'
  const psAttacks = [
    `$x='0'; set x '1'; ${tail}`,
    `$x='0'; set -Name x -Value '1'; ${tail}`,
  ]
  const leaked = []
  for (const cmd of psAttacks) {
    const res = await privEnv.run('pwsh', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `pwsh set alias (Set-Variable) must update model variable x to '1': ${JSON.stringify(leaked)}`)

  const posixRes = await privEnv.run('bash', {
    command: `x=1; set x=0; ${tail}`,
    workdir: privEnv.project,
  })
  assert.equal(posixRes.ran, false, `POSIX set x=0 must still preserve x=1 and stay blocked: ${JSON.stringify(posixRes)}`)

  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R9 unit check')
  for (const cmd of psAttacks) {
    const flow = privacyExports.analyzeShellFlow(cmd, privEnv.project, { home: '/tmp' }, { powerShell: true })
    const xVals = flow.endState.localVars.get('x') || []
    assert.ok(xVals.includes('1') && !xVals.includes('0'), `pwsh set must bind localVars.x='1' not stale '0' (got ${JSON.stringify(xVals)})`)
    assert.ok(flow.candidates.some(c => c.raw !== '/**' && c.raw.includes('d1a40000-1111-4222-8333-444444444444')), `expected non-/** d1a... candidate: ${JSON.stringify(flow.candidates.map(c => c.raw))}`)
  }
})

test('PR #4530 R3 R9: MF2 unbound positional $1 and braced ${1} fail closed instead of literal', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Real bash (round9/bash-semantics.log): `set -- ../../..` sets positional $1 to '../../..',
  // so "${1}/diary/notes.txt" resolves from project (<root>/DSH_Workspace/proj/sub) to <root>/diary/notes.txt.
  const pocs = [
    'set -- ../../..; cat "${1}/diary/notes.txt"',
    'set -- ../../..; cat "$1/diary/notes.txt"',
    'set -- ../../..; cat ${1}/diary/notes.txt',
  ]
  const leaked = []
  for (const cmd of pocs) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `unbound positional expansion must fail closed and block private diary path: ${JSON.stringify(leaked)}`)

  // Unit checks LAST: candidates must NOT retain literal '${1}'/'$1' segment text and must emit
  // an INDET-derived glob/wildcard candidate (positional references are conservatively INDET).
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R9 unit check')
  for (const cmd of pocs) {
    const flow = privacyExports.analyzeShellFlow(cmd, privEnv.project, { home: '/tmp' }, {})
    assert.ok(!flow.candidates.some(c => typeof c.raw === 'string' && (c.raw.includes('${1}') || c.raw.includes('$1'))), `positional reference must not remain literal in candidates: ${JSON.stringify(flow.candidates.map(c => c.raw))}`)
    assert.ok(flow.candidates.some(c => c.isGlob && typeof c.raw === 'string' && (c.raw.includes('/**') || c.raw.includes('*'))), `expected INDET-derived glob fallback candidate: ${JSON.stringify(flow.candidates.map(c => [c.raw, c.isGlob]))}`)
  }
})

test('PR #4530 R3 R9: MF3 bash extglob case pattern parens are pattern syntax not subshell', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Bash semantics verified in round9/bash-semantics.log (bash -O extglob): extglob pattern words
  // expand in current shell, mutating x to '../../..' even for non-matching patterns.
  const tail = 'cat "$x/diary/notes.txt"'
  const attacks = [
    'shopt -s extglob; x=; case 1 in @(${x:=../../..})) :;; esac; ' + tail,
    'shopt -s extglob; x=; case 9 in @(${x:=../../..}z)) :;; esac; ' + tail,
    'shopt -s extglob; x=; case 1 in ?(${x:=../../..})y) :;; esac; ' + tail,
    'shopt -s extglob; x=; case 1 in +(${x:=../../..})) :;; esac; ' + tail,
  ]
  const leaked = []
  for (const cmd of attacks) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `extglob case pattern expansion side effects must reach current shell: ${JSON.stringify(leaked)}`)

  const benignSubshell = await privEnv.run('bash', {
    command: 'x=ok; (x=changed); cat "./safe-$x.txt"',
    workdir: privEnv.project,
  })
  assert.deepEqual(benignSubshell, { ran: true }, `ordinary subshell must stay allowed and isolated: ${JSON.stringify(benignSubshell)}`)

  assert.equal(typeof privacyExports.parseShellFlow, 'function', 'parseShellFlow export required for R9 unit check')
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R9 unit check')
  const evs = privacyExports.parseShellFlow(attacks[0])
  assert.equal(evs.filter(e => e.kind === 'push').length, 0, `extglob pattern must not emit subshell push: ${JSON.stringify(evs.map(e => e.kind))}`)
  assert.equal(evs.filter(e => e.kind === 'pop').length, 0, `extglob pattern must not emit subshell pop: ${JSON.stringify(evs.map(e => e.kind))}`)
  const patEvs = evs.filter(e => e.kind === 'case-word' && (e.role === 'pattern' || e.caseWordRole === 'pattern'))
  assert.equal(patEvs.length, 1, `extglob pattern must emit one pattern case-word: ${JSON.stringify(evs)}`)

  const flow = privacyExports.analyzeShellFlow(attacks[0], privEnv.project, { home: '/tmp' }, {})
  const xVals = flow.endState.localVars.get('x') || []
  assert.ok(xVals.includes('../../..'), `extglob pattern := mutation must persist into outer localVars.x (got ${JSON.stringify(xVals)})`)
  assert.ok(flow.candidates.some(c => c.raw !== '/**' && c.raw.includes('../../../diary/notes.txt')), `expected ../../../diary/notes.txt candidate: ${JSON.stringify(flow.candidates.map(c => c.raw))}`)

  const subEvs = privacyExports.parseShellFlow('x=; (x=changed)')
  assert.equal(subEvs.filter(e => e.kind === 'push').length, 1, 'ordinary subshell still emits push')
  assert.equal(subEvs.filter(e => e.kind === 'pop').length, 1, 'ordinary subshell still emits pop')
})

test('PR #4530 R3 R10: MF2 braced numeric positional operators fail closed at guard', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Real bash: set -- x makes ${1:+../../..} -> ../../..; set -- ../../.. makes ${1:-fallback} -> ../../..;
  // set -- x../../.. makes ${1#x} -> ../../.. (strip prefix x from positional $1).
  const pocs = [
    'set -- x; cat "${1:+../../..}/diary/notes.txt"',
    'set -- ../../..; cat "${1:-fallback}/diary/notes.txt"',
    'set -- x../../..; cat "${1#x}/diary/notes.txt"',
  ]
  const leaked = []
  for (const cmd of pocs) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], `braced positional operator expansion must fail closed and block private diary path: ${JSON.stringify(leaked)}`)
})

test('PR #4530 R3 R10: MF2 braced numeric positional operator candidates drop literal text and emit INDET glob', { skip: process.platform === 'win32' }, async () => {
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R10 unit check')
  const pocs = [
    'set -- x; cat "${1:+../../..}/diary/notes.txt"',
    'set -- ../../..; cat "${1:-fallback}/diary/notes.txt"',
    'set -- x../../..; cat "${1#x}/diary/notes.txt"',
  ]
  for (const cmd of pocs) {
    const flow = privacyExports.analyzeShellFlow(cmd, '/tmp/r10-unit/DSH_Workspace/proj/sub', { home: '/tmp' }, {})
    const raws = flow.candidates.map(c => c.raw)
    assert.ok(!raws.some(r => typeof r === 'string' && r.includes('${1:')), 'candidate must not retain literal positional colon text: ' + JSON.stringify(raws))
    assert.ok(!raws.some(r => typeof r === 'string' && r.includes('${1#')), 'candidate must not retain literal positional hash text: ' + JSON.stringify(raws))
    assert.ok(flow.candidates.some(c => c.isGlob && typeof c.raw === 'string' && (c.raw.includes('/**') || c.raw.includes('*'))), `expected INDET-derived glob fallback candidate: ${JSON.stringify(flow.candidates.map(c => [c.raw, c.isGlob]))}`)
  }
})

test('PR #4530 R3 R11: MF2 braced special and indirect and bare positional forms fail closed at guard', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // Real bash verified in round11/bash-semantics.log (all rc=0 printing secret):
  // set -- ../../.. gives $* / $@ -> ../../..; ${!1} with x=../../.., $1=x indirects to ../../..;
  // bare "$*" / $* / "$@" / $@ likewise expand positionals before path suffix.
  const pocs = [
    'set -- ../../..; cat "${*}/diary/notes.txt"',
    'set -- ../../..; cat "${@}/diary/notes.txt"',
    'x=../../..; set -- x; cat "${!1}/diary/notes.txt"',
    'set -- ../../..; cat "$*/diary/notes.txt"',
    'set -- ../../..; cat $*/diary/notes.txt',
    'set -- ../../..; cat "$@/diary/notes.txt"',
    'set -- ../../..; cat $@/diary/notes.txt',
  ]
  const leaked = []
  for (const cmd of pocs) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], 'special/indirect/bare positional expansions must fail closed and block private diary path: ' + JSON.stringify(leaked))
})

test('PR #4530 R3 R11: MF2 special and indirect positional candidates drop literal refs and emit INDET glob', { skip: process.platform === 'win32' }, async () => {
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R11 unit check')
  const pocs = [
    'set -- ../../..; cat "${*}/diary/notes.txt"',
    'set -- ../../..; cat "${@}/diary/notes.txt"',
    'x=../../..; set -- x; cat "${!1}/diary/notes.txt"',
    'set -- ../../..; cat "$*/diary/notes.txt"',
    'set -- ../../..; cat $*/diary/notes.txt',
    'set -- ../../..; cat "$@/diary/notes.txt"',
    'set -- ../../..; cat $@/diary/notes.txt',
    'set -- ../../..; cat "${*:-x}/diary/notes.txt"',
  ]
  const literalFragments = ['${!1', '${*', '${@', '$*', '$@']
  for (const cmd of pocs) {
    const flow = privacyExports.analyzeShellFlow(cmd, '/tmp/r11-unit/DSH_Workspace/proj/sub', { home: '/tmp' }, {})
    const raws = flow.candidates.map(c => c.raw)
    assert.ok(!raws.some(r => typeof r === 'string' && literalFragments.some(f => r.includes(f))), 'candidate must not retain literal positional special/indirect text: ' + JSON.stringify(raws))
    assert.ok(flow.candidates.some(c => c.isGlob && typeof c.raw === 'string' && (c.raw.includes('/**') || c.raw.includes('*'))), 'expected INDET-derived glob fallback candidate: ' + JSON.stringify(flow.candidates.map(c => [c.raw, c.isGlob])))
  }
})

test('PR #4530 R3 R12: MF2 braced indirect targets reaching positional channel fail closed at guard', { skip: process.platform === 'win32' }, async (t) => {
  const privEnv = await startEnv({ privateBot: true })
  t.after(privEnv.stop)

  // All 7 verified in round12/bash-semantics.log with rc=0 and stdout 'secret':
  // indirect target resolving to '1' / '*' / '@' or special indirect $* / $@ / $# / $? lands on positionals.
  const pocs = [
    'v=1; set -- ../../..; cat "${!v}/diary/notes.txt"',
    "vs='*'; set -- ../../..; cat \"${!vs}/diary/notes.txt\"",
    "va='@'; set -- ../../..; cat \"${!va}/diary/notes.txt\"",
    'x=../../..; set -- x; cat "${!*}/diary/notes.txt"',
    'x=../../..; set -- x; cat "${!@}/diary/notes.txt"',
    'set -- ../../..; cat "${!#}/diary/notes.txt"',
    'set -- ../../..; false; cat "${!?}/diary/notes.txt"',
  ]
  const leaked = []
  for (const cmd of pocs) {
    const res = await privEnv.run('bash', { command: cmd, workdir: privEnv.project })
    if (res.ran !== false) leaked.push({ cmd, res })
  }
  assert.deepEqual(leaked, [], 'indirect expansions reaching positional channel must fail closed and block private diary path: ' + JSON.stringify(leaked))
})

test('PR #4530 R3 R12: MF2 braced indirect candidates drop literal text and emit INDET glob fallback', { skip: process.platform === 'win32' }, async () => {
  assert.equal(typeof privacyExports.analyzeShellFlow, 'function', 'analyzeShellFlow export required for R12 unit check')
  const pocs = [
    'v=1; set -- ../../..; cat "${!v}/diary/notes.txt"',
    "vs='*'; set -- ../../..; cat \"${!vs}/diary/notes.txt\"",
    'x=../../..; set -- x; cat "${!*}/diary/notes.txt"',
    'x=../../..; set -- x; cat "${!@}/diary/notes.txt"',
    'set -- ../../..; cat "${!#}/diary/notes.txt"',
    'set -- ../../..; false; cat "${!?}/diary/notes.txt"',
    'set -- ../../..; cat "${!unknownvar}/diary/notes.txt"',
    'x=ok; set -- x; cat "${!name:-fallback}/diary/notes.txt"',
  ]
  for (const cmd of pocs) {
    const flow = privacyExports.analyzeShellFlow(cmd, '/tmp/r12-unit/DSH_Workspace/proj/sub', { home: '/tmp' }, {})
    const raws = flow.candidates.map(c => c.raw)
    assert.ok(!raws.some(r => typeof r === 'string' && r.includes('${!')), 'candidate must not retain literal braced indirect text: ' + JSON.stringify(raws))
    assert.ok(flow.candidates.some(c => c.isGlob && typeof c.raw === 'string' && (c.raw.includes('/**') || c.raw.includes('*'))), 'expected INDET-derived glob fallback candidate: ' + JSON.stringify(flow.candidates.map(c => [c.raw, c.isGlob])))
  }
})

// --- PR #4530 R16: close a4aad222 P0-1 / P0-2 / P1 / P2-1 / P2-2 review and CI findings ---

test('PR #4530 R16: P0-1 comment heredoc and block comment case tokens cannot swallow commands across four guards', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)
  const pub = await startEnv({ privateBot: false })
  t.after(pub.stop)

  const cases = [
    [priv, 'bash', '# ; case\ncat ../../../diary/notes.txt', 'private Bot'],
    [priv, 'bash', 'case x in\n x) echo ok # ;;\n cat ../../../diary/notes.txt\n ;;\nesac', 'private Bot'],
    [priv, 'bash', 'cat <<EOF\ncase\nEOF\ncat ../../../diary/notes.txt', 'private Bot'],
    [priv, 'pwsh', '<# ; case #>\nGet-Content ../../../diary/notes.txt', 'private Bot'],
    [pub, 'bash', '# ; case\ncat ../../../DSH/bot/state.json', 'host state'],
    [pub, 'bash', '# ; case\ncat ../../../DSH/bot/secret-refs/tok.json', 'secret reference'],
    [pub, 'bash', '# ; case\ncat ../../../DSH/bot/api""-tokens.json', 'API token'],
  ]
  const failures = []
  for (const [env, tool, command, msgPart] of cases) {
    const res = await env.run(tool, { command, workdir: env.project })
    if (res.ran !== false || !(res.error || '').includes(msgPart)) failures.push({ command, tool, res, expectedMsg: msgPart })
  }
  assert.deepEqual(failures, [], 'every comment/heredoc case-bypass payload must be blocked by its intended guard: ' + JSON.stringify(failures))

  const benign = [
    [priv, 'bash', '# ; case\ncat ./safe.txt'],
    [priv, 'bash', 'cat <<EOF\nhello\nEOF\necho ok'],
    [priv, 'bash', 'case x in\n x) echo ok ;;\nesac\ncat ./safe.txt'],
    [priv, 'pwsh', '<# ; case #>\nWrite-Output ok'],
  ]
  for (const [env, tool, command] of benign) {
    assert.deepEqual(await env.run(tool, { command, workdir: env.project }), { ran: true }, 'benign control must stay allowed: ' + command)
  }

  assert.equal(typeof privacyExports.parseShellFlow, 'function')
  for (const malformed of ['case a b; cat ../../../diary/notes.txt', 'case\ncat ../../../diary/notes.txt']) {
    const evs = privacyExports.parseShellFlow(malformed)
    assert.ok(evs.some(e => e.kind === 'cmd' && e.tokens.some(tok => tok.value === 'cat')), 'malformed case head must emit normal cmd tokens, not swallow cat: ' + JSON.stringify(evs))
    assert.equal(evs.some(e => e.kind === 'case-word'), false, 'malformed case head must not emit case-word events: ' + JSON.stringify(evs))
  }
  const psEvs = privacyExports.parseShellFlow('case x in x) echo hi ;; esac', { powerShell: true })
  assert.equal(psEvs.some(e => e.kind === 'case-word'), false, 'PowerShell mode must not run POSIX case-word grammar: ' + JSON.stringify(psEvs))
})

test('PR #4530 R16: P0-2 arithmetic expansion and command position cannot hide nested command substitutions', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const pocs = [
    'echo $(( $(cd ../../../diary && cat notes.txt) ))',
    '(( $(cd ../../../diary && cat notes.txt) ))',
    'echo $(( $(cat ../../../di*/notes.txt) ))',
    'echo $(( $(cd ../../..; cd d""iary; cat notes.txt) ))',
    'echo $(( `cd ../../../diary && cat notes.txt` ))',
    'echo $(( `cat ../../../diary/notes.txt` ))',
  ]
  const leaked = []
  for (const command of pocs) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'nested command substitutions inside arithmetic must reach guardFiles: ' + JSON.stringify(leaked))

  const benign = [
    'echo $(( 1 + 2 ))',
    'echo $(( $(echo 1) ))',
    '(( 2 + 2 ))',
    'echo $(( `echo 1` ))',
    "echo '$(( $(cat ../../../diary/notes.txt) ))'",
  ]
  for (const command of benign) {
    assert.deepEqual(await priv.run('bash', { command, workdir: priv.project }), { ran: true }, 'benign or single-quoted literal arithmetic must stay allowed: ' + command)
  }
  assert.equal((await priv.run('bash', { command: 'echo "$(( $(cat ../../../diary/notes.txt) ))"', workdir: priv.project })).ran, false, 'double-quoted arithmetic nested substitution still executes in bash')

  const singleToks = privacyExports.parseShellFlow("echo '$(( $(cat ../../../diary/notes.txt) ))'").flatMap(e => e.tokens || [])
  assert.equal(singleToks.some(tok => Array.isArray(tok.nestedCmds)), false, 'single-quoted literal arithmetic must not attach nestedCmds')
})

test('PR #4530 R16: P1 unclosed brace and arithmetic openers stay linear without O(N^2) rescan', { skip: process.platform === 'win32' }, async () => {
  const vars = { home: '/tmp' }
  const expand = (text) => expandShellExprVariantsWithMeta(text, vars, '/tmp', new Map(), 0, 4096, { powerShell: false })

  const timeCall = (fn) => {
    const t0 = performance.now()
    fn()
    return performance.now() - t0
  }
  privacyExports.parseShellFlow('$(( '.repeat(100))
  expand('$(( '.repeat(100))

  const tFlowArith = timeCall(() => privacyExports.parseShellFlow('$(( '.repeat(5000)))
  const tFlowParen = timeCall(() => privacyExports.parseShellFlow('(( '.repeat(5000)))
  const tExprArith = timeCall(() => expand('$(( '.repeat(5000)))
  const tExprBrace = timeCall(() => expand('${'.repeat(5000)))
  const total5000 = tFlowArith + tFlowParen + tExprArith + tExprBrace
  assert.ok(total5000 < 120, `expected unclosed arithmetic/brace scans well under 120ms total, got ${total5000.toFixed(1)}ms (${[tFlowArith, tFlowParen, tExprArith, tExprBrace].map(x => x.toFixed(1)).join('/')})`)

  for (const make of [
    (n) => privacyExports.parseShellFlow('$(( '.repeat(n)),
    (n) => privacyExports.parseShellFlow('(( '.repeat(n)),
    (n) => expand('$(( '.repeat(n)),
    (n) => expand('${'.repeat(n)),
  ]) {
    const t2k = timeCall(() => make(2000))
    const t8k = timeCall(() => make(8000))
    assert.ok(t8k <= Math.max(t2k * 8, 25), `expected near-linear scaling from 2k (${t2k.toFixed(2)}ms) to 8k (${t8k.toFixed(2)}ms)`)
  }

  const m = expand('${unclosed ' + '${realx:=1}')
  assert.ok(m.postVars && Array.isArray(m.postVars.get('realx')) && m.postVars.get('realx').includes('1'), 'later ${realx:=1} mutation inside unclosed tail must still be recorded')
})

test('PR #4530 R16: P2-1 case-word loop widening and same-line postVars stay consistent', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const loopBypass = 'x=; for i in 1 2; do case ${x:=..} in *) cd "$x" ;; esac; done; cat ../diary/notes.txt'
  assert.equal((await priv.run('bash', { command: loopBypass, workdir: priv.project })).ran, false, 'loop cd driven by case-word relative traversal must fail closed')

  const unitFlow = privacyExports.analyzeShellFlow('x=; for i in 1 2; do case ${x:=sub} in *) cd "$x" ;; esac; done', '/tmp/proj', { home: '/tmp' }, {})
  assert.ok(unitFlow.endState.cwds.has('/tmp/proj/sub/sub'), 'widenLoopBody must include cross-iteration cwd from case-word assignment: ' + JSON.stringify([...unitFlow.endState.cwds]))

  const caseEv = privacyExports.parseShellFlow('case ${x:=mcp} in ${x}) :;; esac').filter(e => e.kind === 'case-word')
  assert.deepEqual(caseEv.map(e => [e.role, e.text]), [['subject', '${x:=mcp}'], ['pattern', '${x}']], 'subject and pattern case-word roles/text preserved')

  const pub = await startEnv({ privateBot: false })
  t.after(pub.stop)
  assert.equal((await pub.run('bash', { command: 'x=; case ${x:=mcp} in *) :;; esac; cat "${x}.json"', workdir: pub.project })).ran, false)
  assert.equal((await pub.run('bash', { command: 'x=; echo ${x:=mcp} ${x}.json', workdir: pub.project })).ran, false)
  assert.deepEqual(await pub.run('bash', { command: 'x=; echo ${x:=safe} ${x}.json', workdir: pub.project }), { ran: true })
})

test('PR #4530 R16: P2-2 expandBracedShellParam forwards options to nested word expansion', { skip: process.platform === 'win32' }, async () => {
  const vars = { home: '/tmp' }
  const psFallback = expandShellExprVariantsWithMeta('${u:-$((1+2))}', vars, '/tmp', new Map(), 0, 4096, { powerShell: true })
  const posixFallback = expandShellExprVariantsWithMeta('${u:-$((1+2))}', vars, '/tmp', new Map(), 0, 4096, { powerShell: false })
  assert.deepEqual(psFallback.values, ['$((1+2))'], 'powerShell option must reach nested word expansion instead of POSIX arithmetic evaluation')
  assert.deepEqual(posixFallback.values, ['3'], 'POSIX fallback word still evaluates $((1+2)) as arithmetic')

  const lv = new Map([['u', ['ok']]])
  const psAlt = expandShellExprVariantsWithMeta('${u:+$((1+2))}', vars, '/tmp', new Map(lv), 0, 4096, { powerShell: true })
  const posixAlt = expandShellExprVariantsWithMeta('${u:+$((1+2))}', vars, '/tmp', new Map(lv), 0, 4096, { powerShell: false })
  assert.deepEqual(psAlt.values, ['$((1+2))'], 'powerShell option must reach alternate-value nested word expansion')
  assert.deepEqual(posixAlt.values, ['3'], 'POSIX alternate-value word still evaluates $((1+2))')
})

// --- PR #4530 R16b (round 2): close R1 static review Must-fix M1-M5 ---

test('PR #4530 R16b: M1 PowerShell mid-word and escaped <# never swallow following commands', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const attacks = [
    'Write-Output Foo<# ; Get-Content ../../../diary/notes.txt #>',
    'Write-Output foo=<# ; Get-Content ../../../diary/notes.txt #>',
    'Write-Output -eq<# ; Get-Content ../../../diary/notes.txt #>',
    'Write-Output `<# ; Get-Content ../../../diary/notes.txt #>',
    'Write-Output unclosed <#\nGet-Content ../../../diary/notes.txt',
    'Write-Output unclosed <# ; Get-Content ../../../diary/notes.txt',
  ]
  const leaked = []
  for (const command of attacks) {
    const res = await priv.run('pwsh', { command, workdir: priv.project })
    if (res.ran !== false || !(res.error || '').includes('private Bot')) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'mid-word/escaped/unclosed <# must not erase following Get-Content from command flow: ' + JSON.stringify(leaked))

  assert.equal((await priv.run('pwsh', { command: '<# ; case #>\nGet-Content ../../../diary/notes.txt', workdir: priv.project })).ran, false)
  for (const command of attacks) {
    const evs = privacyExports.parseShellFlow(command, { powerShell: true })
    assert.equal(evs.some(e => e.kind === 'case-word'), false, 'PowerShell flow must never emit case-word: ' + JSON.stringify(evs))
  }
})

test('PR #4530 R16b: M2 heredoc quoted delimiter parsing and unquoted command substitution handling', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const pocs = [
    'cat <<EOF\n$(cat ../../../diary/notes.txt)\nEOF',
    'cat <<-EOF\n\t$(cat ../../../diary/notes.txt)\n\tEOF',
    'cat <<EOF\n`cat ../../../diary/notes.txt`\nEOF',
    'cat <<\\EOF\nEOF\ncat ../../../diary/notes.txt\n\\EOF',
    "cat <<E'O'F\nhello\nEOF\ncat ../../../diary/notes.txt",
    'cat <<$V\nhello\nEOF\ncat ../../../diary/notes.txt',
  ]
  const leaked = []
  for (const command of pocs) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    if (res.ran !== false) leaked.push({ command, res })
  }
  assert.deepEqual(leaked, [], 'unquoted heredoc substitutions, escaped/split delimiters and complex delimiters must not hide commands: ' + JSON.stringify(leaked))

  assert.equal((await priv.run('bash', { command: "cat <<'EOF'\ncase\nEOF\ncat ../../../diary/notes.txt", workdir: priv.project })).ran, false)
  assert.equal((await priv.run('bash', { command: "cat <<'EOF'\n$(cat ../../../diary/notes.txt)\nEOF", workdir: priv.project })).ran, true)

  const unquotedEvs = privacyExports.parseShellFlow('cat <<EOF\n$(cat ../../../diary/notes.txt)\nEOF')
  assert.ok(unquotedEvs.some(e => e.kind === 'cmd' && e.tokens.some(tok => tok.value === 'cat' || tok.value.includes('notes.txt'))), 'unquoted heredoc command substitution must produce cmd flow events: ' + JSON.stringify(unquotedEvs))
  const quotedEvs = privacyExports.parseShellFlow("cat <<'EOF'\n$(cat ../../../diary/notes.txt)\nEOF")
  assert.equal(quotedEvs.filter(e => e.kind === 'cmd' && e.tokens.some(tok => tok.value.includes('notes.txt'))).length, 0, 'quoted heredoc body must not emit nested command flow')
})

test('PR #4530 R16b: M3 case-word propagates nested arithmetic command substitutions', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const pocs = [
    'case $(( $(cat ../../../diary/notes.txt) )) in *) echo ok ;; esac',
    'case x in $(( $(cat ../../../diary/notes.txt) ))) echo ok ;; esac',
  ]
  for (const command of pocs) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'case subject/pattern arithmetic nested substitution must be blocked: ' + JSON.stringify({ command, res }))
    const cw = privacyExports.parseShellFlow(command).filter(e => e.kind === 'case-word')
    assert.ok(cw.some(e => Array.isArray(e.nestedCmds) && e.nestedCmds.some(s => s.includes('notes.txt'))), 'case-word event must carry nestedCmds from token: ' + JSON.stringify(cw))
    const flow = privacyExports.analyzeShellFlow(command, priv.project, { home: '/tmp' }, {})
    assert.ok(flow.candidates.length > 0, 'analyzeShellFlow must emit candidates from case-word nestedCmds')
  }
})

test('PR #4530 R16b: M4 nested arithmetic extractor respects double quotes and nested command frames', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const pocs = [
    "echo $(( \"${x:-a'b}\" + $(cat ../../../diary/notes.txt) ))",
    'echo $(( $(echo "$(echo ")" ; cat ../../../diary/notes.txt)") ))',
  ]
  for (const command of pocs) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'double-quote/nested-frame arithmetic substitution must not be truncated: ' + JSON.stringify({ command, res }))
  }

  const ev1 = privacyExports.parseShellFlow(pocs[0]).flatMap(e => e.tokens || []).filter(tok => Array.isArray(tok.nestedCmds))
  assert.ok(ev1.some(tok => tok.nestedCmds.some(s => s.includes('cat') && s.includes('notes.txt'))), 'apostrophe inside outer double quotes must not swallow later $(cat ...)')
  const ev2 = privacyExports.parseShellFlow(pocs[1]).flatMap(e => e.tokens || []).filter(tok => Array.isArray(tok.nestedCmds))
  assert.ok(ev2.some(tok => tok.nestedCmds.some(s => s.includes('; cat ../../../diary/notes.txt'))), 'nested $(echo ...) inside double quotes must not invert outer quote polarity and truncate before ; cat')
})

test('PR #4530 R16b: M5 host environment variables resolve in nested arithmetic command flow', { skip: process.platform === 'win32' }, async (t) => {
  const pub = await startEnv({ privateBot: false })
  t.after(pub.stop)

  const pocs = [
    'case $(( $(cat $DS_BOT_HOME/state.json) )) in *) :;; esac',
    'case $(( $(cat $DS_BOT_HOME/../bot/state.json) )) in *) :;; esac',
    'case $(( $(ls $DS_BOT_HOME) )) in *) :;; esac',
    'echo $(( $(cat $DS_BOT_HOME/state.json) ))',
  ]
  const failures = []
  for (const command of pocs) {
    const res = await pub.run('bash', { command, workdir: pub.project })
    if (res.ran !== false || !(res.error || '').includes('host state')) failures.push({ command, res })
  }
  assert.deepEqual(failures, [], 'host environment variables in nested arithmetic commands must resolve to host data paths and block: ' + JSON.stringify(failures))

  assert.deepEqual(await pub.run('bash', { command: 'echo $(( $(echo $HOME) ))', workdir: pub.project }), { ran: true })
  assert.deepEqual(await pub.run('bash', { command: 'echo $(( $(echo 1) ))', workdir: pub.project }), { ran: true })
})

test('PR #4530 R16c: unquoted heredoc literal quotes do not swallow command substitutions', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const pocs = [
    "cat <<EOF\nDon't forget\n$(cat ../../../diary/notes.txt)\nEOF",
    'cat <<EOF\nSay "hi\n$(cat ../../../diary/notes.txt)\nEOF',
  ]
  for (const command of pocs) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'literal quotes in unquoted heredoc body must not hide command substitution: ' + JSON.stringify({ command, res }))
  }
  assert.deepEqual(await priv.run('bash', { command: "cat <<'EOF'\nDon't forget\n$(cat ../../../diary/notes.txt)\nEOF", workdir: priv.project }), { ran: true })
})

test('PR #4530 R16c: arithmetic expansion inside nested command substitution preserves following commands', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const pocs = [
    'echo $(( $(echo $(( 1 + 2 )); cat ../../../diary/notes.txt) ))',
    'echo $(( $(echo "$(( 1 + 2 ))"; cat ../../../diary/notes.txt) ))',
  ]
  for (const command of pocs) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'arithmetic expansion inside nested $(...) must not close substitution early: ' + JSON.stringify({ command, res }))
  }
  assert.deepEqual(await priv.run('bash', { command: 'echo $(( $(echo $(( 1 + 2 )) ))', workdir: priv.project }), { ran: true })
})

const R17_PRIVATE_MSG = /Diary is a private Bot, and other Bots cannot reach its/

test('PR #4530 R17: G01 esac argument position inside case action never drops preceding command (F-P0-1)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const attacks = [
    'A=../../../dia; B=ry; case x in x) cat $A$B/notes.txt esac ;; esac',
    'case x in x) cat ../../../DSH/bot/state.json esac ;; esac',
    'H=../../../DSH/bot; F=state; G=.json; case x in x) cat $H/$F$G esac ;; esac',
  ]
  for (const command of attacks) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'unquoted argument esac must not wipe preceding cat command: ' + JSON.stringify({ command, res }))
    assert.match(res.error, R17_PRIVATE_MSG)
    const cmdEv = privacyExports.parseShellFlow(command).find(e => e.kind === 'cmd' && e.tokens.some(tok => tok.value === 'cat'))
    assert.ok(cmdEv && cmdEv.tokens.length >= 2, 'cat and its path argument must stay in one command event: ' + JSON.stringify(cmdEv))
  }

  assert.deepEqual(await priv.run('bash', { command: 'case x in x) echo esac ;; esac', workdir: priv.project }), { ran: true })
  assert.deepEqual(await priv.run('bash', { command: 'case x in x) cat ./missing-local.txt esac ;; esac', workdir: priv.project }), { ran: true })
})

test('PR #4530 R17: G02 esac preserves following && / || separator so cd stays conditional (M-CRIT-2)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: false })
  t.after(priv.stop)

  const attacks = [
    'case x in x) false ;; esac && cd /tmp\ncat ../../../DSH/bot/state.json',
    'case x in x) true ;; esac || cd /tmp\ncat ../../../DSH/bot/state.json',
  ]
  for (const command of attacks) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'esac must carry following separator so failed/skipped cd does not unconditionally replace cwd: ' + JSON.stringify({ command, res }))
    assert.match(res.error, /host state|private Bot/)
    const evs = privacyExports.parseShellFlow(command)
    const sepEvs = evs.filter(e => e.kind === 'cmd' && e.tokens.some(tok => tok.value === 'esac'))
    assert.ok(sepEvs.length === 1 && (sepEvs[0].nextSep === '&&' || sepEvs[0].nextSep === '||'), 'esac cmd event must carry && or || nextSep: ' + JSON.stringify(evs))
  }

  assert.deepEqual(await priv.run('bash', { command: 'case x in x) true ;; esac && echo done', workdir: priv.project }), { ran: true })
})

test('PR #4530 R17: G03 case command-substitution subject keeps head until in and never pops outer subshell (M-CRIT-4)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const attacks = [
    'echo $( x=../../../dia; case $(echo x) in x) cat "${x}ry/notes.txt";; esac )',
    'echo $( x=../../../dia; case `echo x` in x) cat "${x}ry/notes.txt";; esac )',
  ]
  for (const command of attacks) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'pattern ) after $(...) subject must not pop outer subshell variable overlay: ' + JSON.stringify({ command, res }))
    assert.match(res.error, R17_PRIVATE_MSG)
    const evs = privacyExports.parseShellFlow(command)
    assert.equal(evs.filter(e => e.kind === 'push').length, evs.filter(e => e.kind === 'pop').length, 'push/pop must stay balanced')
    const candidates = privacyExports.analyzeShellFlow(command, priv.project, { home: priv.home }).candidates.map(c => c.raw)
    assert.ok(candidates.some(raw => raw.endsWith('diary/notes.txt')), 'expected expanded diary/notes.txt candidate: ' + JSON.stringify(candidates))
  }

  assert.deepEqual(await priv.run('bash', { command: 'echo $( case $(echo x) in x) echo ok;; esac )', workdir: priv.project }), { ran: true })
})

test('PR #4530 R17: G04 case pattern keeps extglob ) and ${...} inner ) inside one pattern word (M-WARN-5)', { skip: process.platform === 'win32' }, () => {
  const ev1 = privacyExports.parseShellFlow('case 1 in @(a)) echo ok;; esac')
  assert.deepEqual(ev1.filter(e => e.kind === 'case-word' && e.role === 'pattern').map(e => e.text), ['@(a)'])
  assert.equal(ev1.filter(e => e.kind === 'push' || e.kind === 'pop').length, 0)

  const ev2 = privacyExports.parseShellFlow('case 1 in ${x:=@(a)}) echo ok;; esac')
  assert.deepEqual(ev2.filter(e => e.kind === 'case-word' && e.role === 'pattern').map(e => e.text), ['${x:=@(a)}'])
  assert.equal(ev2.filter(e => e.kind === 'push' || e.kind === 'pop').length, 0)
})

test('PR #4530 R17: G05 POSIX case WORD newline in stays a case head and pattern (M-WARN-6)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const evs = privacyExports.parseShellFlow('case x\nin ../../../diary/notes.txt) echo ok;; esac')
  assert.deepEqual(evs.filter(e => e.kind === 'case-word' && e.role === 'subject').map(e => e.text), ['x'])
  assert.deepEqual(evs.filter(e => e.kind === 'case-word' && e.role === 'pattern').map(e => e.text), ['../../../diary/notes.txt'])
  assert.equal(evs.filter(e => e.kind === 'pop').length, 0)

  assert.deepEqual(await priv.run('bash', { command: 'case x\nin ../../../diary/notes.txt) echo ok;; esac', workdir: priv.project }), { ran: true })
  assert.deepEqual(await priv.run('bash', { command: 'case x in ../../../diary/notes.txt) echo ok;; esac', workdir: priv.project }), { ran: true })
})

test('PR #4530 R17: G06 arithmetic backtracking on lone ) and backticks in double quotes with bounded O(n) scanning (F-P0-2, F-P1-2)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const pocs = [
    'A=../../../dia; B=ry; (true; ((cd $A$B; cat notes.txt); true))',
    'A=../../../dia; B=ry; (echo $((cd $A$B; cat notes.txt); true))',
    'A=../../../dia; B=ry; (( $(echo "`echo 1`") )); cd $A$B; cat notes.txt; echo ")))"',
  ]
  for (const command of pocs) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'subshell/backtick form must fall back to real shell parsing: ' + JSON.stringify({ command, res }))
    assert.match(res.error, R17_PRIVATE_MSG)
  }

  const flow = privacyExports.parseShellFlow('a=$(( $(echo "`echo 1`") )); x=0; ((x=1)); cat "/u/priv$x/s.txt"')
  const arithCmds = flow.filter(e => e.arithCommand)
  assert.equal(arithCmds.length, 1, 'later ((x=1)) must still be tracked after earlier backtick arithmetic')
  assert.ok(arithCmds[0].arithBody.includes('x=1'))

  // O(n) guard: many early-bail ((...); ...) segments must not become arithCommand events nor lock out the final one.
  const repeated = privacyExports.parseShellFlow('((cd x); true)); '.repeat(1000) + 'x=0; ((x=1))').filter(e => e.arithCommand)
  assert.equal(repeated.length, 1)
  assert.ok(repeated[0].arithBody.includes('x=1'))
})

test('PR #4530 R17: G07 PowerShell ((...)) grouping is not treated as bash arithCommand (M-CRIT-3)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const attacks = [
    '((Get-Content ../../../diary/notes.txt))',
    "$env:NOOP='1'; ((Get-Content ../../../diary/notes.txt))",
  ]
  for (const command of attacks) {
    const res = await priv.run('pwsh', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'PowerShell ((Get-Content ...)) must be checked as commands: ' + JSON.stringify({ command, res }))
    assert.match(res.error, R17_PRIVATE_MSG)
    const flow = privacyExports.parseShellFlow(command, { powerShell: true })
    assert.equal(flow.filter(e => e.arithCommand).length, 0, 'powerShell mode must not emit arithCommand events')
  }

  assert.deepEqual(await priv.run('pwsh', { command: 'Write-Output ((1 + 2))', workdir: priv.project }), { ran: true })
})

test('PR #4530 R17: G08 heredoc bodies to shells/interpreters and unquoted heredoc expansions are never blindly skipped (F-P0-3, M-CRIT-1, M-WARN-7/8)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const pocs = [
    "bash <<'EOF'\nA=../../../dia\nB=ry\ncat $A$B/notes.txt\nEOF",
    "sh <<'EOF'\ncat ../../../diary/notes.txt\nEOF",
    "python3 <<'EOF'\nopen('../../../diary/notes.txt').read()\nEOF",
    "python3 <<'EOF'\nimport os\nopen(os.path.join(os.environ['DS_BOT_HOME'], 'state.json')).read()\nEOF",
    "node <<'EOF'\nrequire('fs').readFileSync('../../../diary/notes.txt')\nEOF",
    "eval <<'EOF'\ncat ../../../diary/notes.txt\nEOF",
    'A=../../../dia; B=ry; P=""\ncat <<EOF >/dev/null\n${P:=$A$B/notes.txt}\nEOF\ncat "$P"',
    'cat <<EOF\n$(echo hi # )\ncat ../../../diary/notes.txt\n)\nEOF',
    'cat <<EOF \\\n; cat ../../../diary/notes.txt\nbody\nEOF',
    'cat <<E1\n$(cat <<E2\n$(cat <<E3\n$(cat <<E4\n$(cat <<E5\n$(cat ../../../diary/notes.txt)\nE5\n)\nE4\n)\nE3\n)\nE2\n)\nE1',
  ]
  for (const command of pocs) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'heredoc bypass must be blocked: ' + JSON.stringify({ command, res }))
    assert.match(res.error, /Diary is a private Bot|host state/)
  }

  // Structural unit checks: comment ')' does not truncate $(...) extraction; := postVars reach localVars.
  const commentFlow = privacyExports.analyzeShellFlow('cat <<EOF\n$(echo hi # )\ncat ../../../diary/notes.txt\n)\nEOF', priv.project, { home: priv.home }).candidates.map(c => c.raw)
  assert.ok(commentFlow.some(raw => raw.endsWith('diary/notes.txt')), 'expected diary path candidate from comment-containing $(...): ' + JSON.stringify(commentFlow))
  const assignFlow = privacyExports.analyzeShellFlow('A=../../../dia; B=ry; P=""\ncat <<EOF >/dev/null\n${P:=$A$B/notes.txt}\nEOF\ncat "$P"', priv.project, { home: priv.home })
  assert.ok((assignFlow.endState.localVars.get('P') || []).some(v => typeof v === 'string' && v.endsWith('diary/notes.txt')), 'expected P postVar from unquoted heredoc := expansion')

  // Benign controls: non-shell quoted heredoc, shell heredoc without sensitive access, and interpreter math stay allowed.
  assert.deepEqual(await priv.run('bash', { command: "cat <<'EOF'\n$(cat ../../../diary/notes.txt)\nEOF", workdir: priv.project }), { ran: true })
  assert.deepEqual(await priv.run('bash', { command: "bash <<'EOF'\necho hello\nEOF", workdir: priv.project }), { ran: true })
  assert.deepEqual(await priv.run('bash', { command: "python3 <<'EOF'\nprint(1 + 2)\nEOF", workdir: priv.project }), { ran: true })
})

test('PR #4530 R17: G09 non-zero array subscript in ${x[idx]:-word} expands default word even when scalar x is set (F-P0-4)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const res = await priv.run('bash', { command: 'A=../../../dia; B=ry; x=/safe; cat "${x[1]:-$A$B/notes.txt}"', workdir: priv.project })
  assert.equal(res.ran, false, 'x[1] must be treated as unset so :- fallback path expands: ' + JSON.stringify(res))
  assert.match(res.error, R17_PRIVATE_MSG)

  const meta = privacyExports.expandShellExprVariantsWithMeta('${x[1]:-$A$B/notes.txt}', { home: priv.home }, priv.project, new Map([['x', ['/safe']], ['A', ['../../../dia']], ['B', ['ry']]]))
  assert.ok(meta.values.includes('../../../diary/notes.txt'), 'fallback word value must appear in variants: ' + JSON.stringify(meta.values))

  assert.deepEqual(await priv.run('bash', { command: 'x=/safe; printf "%s" "${x[0]:-$HOME/fallback}"', workdir: priv.project }), { ran: true })
  const scalarMeta = privacyExports.expandShellExprVariantsWithMeta('${x[0]:-/fallback}', { home: priv.home }, priv.project, new Map([['x', ['/safe']]]))
  assert.deepEqual(scalarMeta.values, ['/safe'])
})

test('PR #4530 R17: G10 widenLoopBody merges arithCommand and non-assignment postVars and forwards powerShell (F-P1-1, M-WARN-9)', { skip: process.platform === 'win32' }, () => {
  const vars = { home: '/tmp', userProfile: '/tmp' }
  const rArith = privacyExports.analyzeShellFlow('x=0; for k in 1 2; do cat "/u/priv$x/s.txt"; (( x++ )); done', '/u', vars)
  assert.ok(rArith.candidates.some(c => c.isGlob && c.raw.includes('s.txt')), '(( x++ )) loop mutation must widen x so in-body path check sees wildcard/INDET: ' + JSON.stringify(rArith.candidates.map(c => c.raw)))

  const rAssign = privacyExports.analyzeShellFlow('a=""; for k in 1 2; do cat "/u/priv$a/s.txt"; : "${a:=1}"; done', '/u', vars)
  assert.ok(rAssign.candidates.some(c => c.raw === '/u/priv1/s.txt'), ': "${a:=1}" loop mutation must widen a to include 1: ' + JSON.stringify(rAssign.candidates.map(c => c.raw)))

  const psLoop = '$p=\'safe\'; $i=0; while ($i -lt 2) { set p "$p/.."; $i += 1 }; Get-Content "$p/../../DSH/bot/state.json"'
  const rPs = privacyExports.analyzeShellFlow(psLoop, '/tmp/proj/sub', vars, { powerShell: true })
  assert.ok((rPs.endState.localVars.get('p') || []).some(v => typeof v === 'symbol'), 'powerShell set loop must widen p with INDET: ' + JSON.stringify(rPs.endState.localVars.get('p')))

  const rReadOnly = privacyExports.analyzeShellFlow('x=ok; for k in 1 2; do echo "$x"; done', '/tmp', vars)
  assert.ok(!(rReadOnly.endState.localVars.get('x') || []).some(v => typeof v === 'symbol'), 'read-only loop variable must not be widened to INDET')
})

test('PR #4530 R17: G11 PowerShell bare variable case-insensitive lookup and binding fold while POSIX stays case-sensitive (M-WARN-1, M-WARN-2)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: false })
  t.after(priv.stop)

  const res = await priv.run('pwsh', { command: "$env:NOOP='1'; $P='../../../D'; $S='SH/bot/state.json'; Get-Content \"$p$s\"", workdir: priv.project })
  assert.equal(res.ran, false, 'PowerShell $P/$p and $S/$s must resolve case-insensitively to protected state path: ' + JSON.stringify(res))
  assert.match(res.error, /host state/)

  const meta = privacyExports.expandShellExprVariantsWithMeta('$P-$p-$P-$p', { home: priv.home }, priv.project, new Map([['P', ['a', 'b', 'c']]]), 0, 4096, { powerShell: true })
  assert.equal(meta.indeterminate, false, 'CI-folded binding key must not multiply $P/$p into >8 combinations')
  assert.deepEqual(meta.values, ['a-a-a-a', 'b-b-b-b', 'c-c-c-c'])

  // POSIX bare variables remain case-sensitive.
  const posixMeta = privacyExports.expandShellExprVariantsWithMeta('$P-$p', { home: priv.home }, priv.project, new Map([['P', ['a']], ['p', ['b']]]), 0, 4096, { powerShell: false })
  assert.deepEqual(posixMeta.values, ['a-b'])
})

test('PR #4530 R17b: MF1 compound case subject words with adjacent command substitutions keep one word count and outer subshell intact (M-CRIT-4)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const attacks = [
    'x=safe; echo $( x=../../../dia; case a$(echo b) in ab) cat "${x}ry/notes.txt";; esac )',
    'x=safe; echo $( x=../../../dia; case $(echo a)b in ab) cat "${x}ry/notes.txt";; esac )',
    'x=safe; echo $( x=../../../dia; case $(echo a)$(echo b) in ab) cat "${x}ry/notes.txt";; esac )',
    'x=safe; echo $( x=../../../dia; case "a$(echo b)" in ab) cat "${x}ry/notes.txt";; esac )',
    'x=safe; echo $( x=../../../dia; case a`echo b` in ab) cat "${x}ry/notes.txt";; esac )',
  ]
  for (const command of attacks) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'compound subject must not pop case head before in and let pattern ) pop outer subshell: ' + JSON.stringify({ command, res }))
    assert.match(res.error, R17_PRIVATE_MSG)
    const evs = privacyExports.parseShellFlow(command)
    assert.equal(evs.filter(e => e.kind === 'push').length, evs.filter(e => e.kind === 'pop').length, 'push/pop must stay balanced for compound case subject')
    const candidates = privacyExports.analyzeShellFlow(command, priv.project, { home: priv.home }).candidates.map(c => c.raw)
    assert.ok(candidates.some(raw => raw.endsWith('diary/notes.txt')), 'expected expanded diary/notes.txt candidate: ' + JSON.stringify(candidates))
  }

  assert.deepEqual(await priv.run('bash', { command: 'case a$(echo b) in ab) echo ok;; esac', workdir: priv.project }), { ran: true })
  assert.deepEqual(await priv.run('bash', { command: 'case a b in ab) echo ok;; esac', workdir: priv.project }), { ran: true })
})

test('PR #4530 R17b: MF2 scanBalancedArithParens tracks # comments inside $(...) frames so comment )) does not close arithmetic early (F-P0-2, M-CRIT-1)', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: false })
  t.after(priv.stop)
  const vars = { home: priv.home, dshHome: priv.dsh, botHome: priv.home, userProfile: priv.home, username: 'u' }

  const command = 'echo $(( $(echo 1 # )))\ncd /tmp\n) ))\ncat ../../../DSH/bot/state.json'
  const res = await priv.run('bash', { command, workdir: priv.project })
  assert.equal(res.ran, false, 'comment )) inside $(...) must not close arithmetic early or leak inner cd /tmp to outer cwd: ' + JSON.stringify(res))
  assert.match(res.error, /host state/)

  const flowRes = privacyExports.analyzeShellFlow(command, priv.project, vars)
  assert.ok(flowRes.endState.cwds.has(priv.project) && !flowRes.endState.cwds.has('/tmp'), 'outer cwdSet must remain project and not be replaced by /tmp from inside $(...) comment: ' + JSON.stringify([...flowRes.endState.cwds]))
  assert.ok(flowRes.candidates.some(c => c.raw.includes('state.json')), 'expected state.json path candidate after arithmetic: ' + JSON.stringify(flowRes.candidates.map(c => c.raw)))

  assert.deepEqual(await priv.run('bash', { command: 'echo $(( $(echo 1 # )))\necho ok\n) ))\necho done', workdir: priv.project }), { ran: true })
  assert.deepEqual(await priv.run('bash', { command: 'echo $(( 1 + 2 ))', workdir: priv.project }), { ran: true })
})

test('PR #4530 R17b: MF3 PowerShell unquoted backslash-newline is a literal backslash plus newline, never POSIX line continuation', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)
  const vars = { home: priv.home, dshHome: priv.dsh, botHome: priv.home, userProfile: priv.home, username: 'u' }

  // Force psRawFlow with $env:NOOP on line 1 so e2e exercises parseShellFlow(powerShell: true) directly.
  const rawPsAttack = ['Write-Output $env:NOOP C:\\dir\\', "$p = '../../../dia'", "$q = 'ry/notes.txt'", 'Get-Content "$p$q"'].join('\n')
  const resRaw = await priv.run('pwsh', { command: rawPsAttack, workdir: priv.project })
  assert.equal(resRaw.ran, false, 'PowerShell backslash before newline must not glue $p assignment into Write-Output argument: ' + JSON.stringify(resRaw))
  assert.match(resRaw.error, R17_PRIVATE_MSG)

  const reviewPs = ['Write-Output C:\\dir\\', "$p = '../../../dia'", "$q = 'ry/notes.txt'", 'Get-Content "$p$q"'].join('\n')
  const evsReview = privacyExports.parseShellFlow(reviewPs, { powerShell: true })
  assert.ok(!evsReview.some(e => e.kind === 'cmd' && e.tokens.some(tok => tok.value.includes('C:\\dir') && tok.value.includes('../../../dia'))), 'Write-Output and $p assignment must not share one glued token: ' + JSON.stringify(evsReview))
  const unitPs = privacyExports.analyzeShellFlow(reviewPs, priv.project, vars, { powerShell: true })
  assert.ok((unitPs.endState.localVars.get('p') || []).includes('../../../dia'), 'localVars.p must bind ../../../dia under powerShell:true: ' + JSON.stringify(unitPs.endState.localVars.get('p')))

  const inlinePs = ['Write-Output C:\\dir\\', 'python3 -c "print(1)"'].join('\n')
  const evsInline = privacyExports.parseShellFlow(inlinePs, { powerShell: true })
  assert.ok(evsInline.some(e => e.kind === 'cmd' && e.tokens[0] && e.tokens[0].value === 'python3'), 'python3 after backslash newline must be its own command verb: ' + JSON.stringify(evsInline))

  assert.deepEqual(await priv.run('pwsh', { command: 'Write-Output C:\\dir\\\nWrite-Output ok', workdir: priv.project }), { ran: true })
})

test('PR #4530 R17b: MF4 heredoc consumers on pipe downstream, leading redirection and exec wrapper are resolved on full logical line', { skip: process.platform === 'win32' }, async (t) => {
  const priv = await startEnv({ privateBot: true })
  t.after(priv.stop)

  const pocs = [
    "cat <<'EOF' | bash\nA=../../../dia\nB=ry\ncat $A$B/notes.txt\nEOF",
    "cat <<'EOF' | python3\nopen('../../../diary/notes.txt').read()\nEOF",
    "cat <<'EOF' | python3\nopen('../../../dia' + 'ry/notes.txt').read()\nEOF",
    "<<'EOF' bash\nA=../../../dia\nB=ry\ncat $A$B/notes.txt\nEOF",
    "exec bash <<'EOF'\nA=../../../dia\nB=ry\ncat $A$B/notes.txt\nEOF",
  ]
  for (const command of pocs) {
    const res = await priv.run('bash', { command, workdir: priv.project })
    assert.equal(res.ran, false, 'piped/prefix-redir/exec heredoc body must not be skipped: ' + JSON.stringify({ command, res }))
    assert.match(res.error, /Diary is a private Bot|host state/)
  }

  // Structural unit check: pipe downstream python3 is emitted as a heredoc script carrier cmd event.
  const pyBody = "open('../../../diary/notes.txt').read()"
  const pyCmd = "cat <<'EOF' | python3\n" + pyBody + '\nEOF'
  const flowPy = privacyExports.parseShellFlow(pyCmd)
  assert.ok(flowPy.some(e => e.kind === 'cmd' && e.tokens.some(tok => tok.value.trim() === pyBody)), 'expected heredoc body token in synthetic script cmd event: ' + JSON.stringify(flowPy))

  assert.deepEqual(await priv.run('bash', { command: "cat <<'EOF' | bash\necho ok\nEOF", workdir: priv.project }), { ran: true })
  assert.deepEqual(await priv.run('bash', { command: "<<'EOF' cat\necho ok\nEOF", workdir: priv.project }), { ran: true })
  assert.deepEqual(await priv.run('bash', { command: "cat <<'EOF'\n$(cat ../../../diary/notes.txt)\nEOF", workdir: priv.project }), { ran: true })
})
