import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install } from '../src/host/privacy.js'

const REFUSED_RE = /Bots cannot read or modify DS Bot/

function makeGuard(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsbot-pwsh-4506-')))
  const home = join(root, '.ds-bot')
  const outside = join(root, 'work')
  mkdirSync(join(home, 'workspace'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  const targetFile = ['telemetry', '.json'].join('')
  writeFileSync(join(home, targetFile), '{}')
  const homeReal = realpathSync(home)
  let cwd = outside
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
  const run = (name, command) => {
    cwd = outside
    return handler({ name, arguments: { command }, agent: { id: 'sess-self', session: { id: 'sess-self' } } }, async () => ({ ok: true }))
  }
  return { H: homeReal, F: targetFile, run }
}

const LINE9 = 'if(Test-Path -LiteralPath $cand){ $ci=Get-Item -LiteralPath $cand; Write-Output ("  ENTRY "+$cand+" len="+$ci.Length+" ver="+$ci.VersionInfo.FileVersion+" company="+$ci.VersionInfo.CompanyName+" desc="+$ci.VersionInfo.FileDescription) }'
// Verbatim reporter script from issue #4506 comment 7935623673 (line 9 is LINE9).
const REPORTER_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$pk=@(Get-AppxPackage -Name '*Sandbox*' -ErrorAction SilentlyContinue)",
  'Write-Output ("SANDBOX_PACKAGE_COUNT="+$pk.Count)',
  'foreach($x in $pk){',
  '  Write-Output ("Name="+$x.Name+" Publisher="+$x.Publisher+" Version="+$x.Version+" Arch="+$x.Architecture+" InstallLocation="+$x.InstallLocation+" Status="+$x.Status)',
  '  $inst=$x.InstallLocation',
  '  if($inst){',
  '    foreach($cand in @("$inst\\wsb.exe","$inst\\WindowsSandboxClient.exe","$inst\\WindowsSandbox.exe")){',
  '      ' + LINE9,
  '    }',
  '  }',
  '}',
].join('\n')

test('#4506: full reporter PowerShell script is allowed outside data dir', async (t) => {
  const { run } = makeGuard(t)
  await assert.doesNotReject(run('pwsh', REPORTER_SCRIPT))
})

test('#4506: standalone line 9 repeating conditional $ci four times is allowed', async (t) => {
  const { run } = makeGuard(t)
  await assert.doesNotReject(run('pwsh', LINE9))
})

test('benign conditional variable repeated four times stays allowed', async (t) => {
  const { run } = makeGuard(t)
  await assert.doesNotReject(run('bash', 'd="/tmp/safe"; if [ -z "$x" ]; then d="/tmp/ok"; fi; echo "val=$d,$d,$d,$d"'))
})

test('conditional dangerous directory repeated four times is still blocked in bash', async (t) => {
  const { H, F, run } = makeGuard(t)
  await assert.rejects(run('bash', `d="/tmp/safe"; if [ -z "$x" ]; then d="${H}"; fi; echo "$d $d $d $d"; cat "$d/${F}"`), REFUSED_RE)
})

test('conditional dangerous directory repeated four times is still blocked in pwsh', async (t) => {
  const { H, F, run } = makeGuard(t)
  await assert.rejects(run('pwsh', `$d="C:\\safe"; if ($u) { $d="${H}" }; Write-Output "$d $d $d $d"; Get-Content "$d/${F}"`), REFUSED_RE)
})

test('${d:=...} side-effect fallback stays on baseline blocking path', async (t) => {
  const { H, F, run } = makeGuard(t)
  await assert.rejects(run('bash', `echo "\${d:=${H}}"; cat "\${d}/${F}"`), REFUSED_RE)
})

test('${d=...} side-effect fallback stays on baseline blocking path', async (t) => {
  const { H, F, run } = makeGuard(t)
  await assert.rejects(run('bash', `cat "\${d=${H}}/${F}"`), REFUSED_RE)
})

test('$((x=1)) and bare (( arithmetic constructs keep conservative blocking', async (t) => {
  const { H, F, run } = makeGuard(t)
  await assert.rejects(run('bash', `x=1; echo "$((x=1))"; cat "${H}/${F}"`), REFUSED_RE)
  await assert.rejects(run('bash', `(( x = 1 )); cat "${H}/${F}"`), REFUSED_RE)
})

test('distinct variable bindings sharing a prefix still reach protected path check', async (t) => {
  const { H, F, run } = makeGuard(t)
  // Two independent conditional vars $a and $b form colliding prefixes ($a$b) with different bound maps.
  await assert.rejects(run('bash', `if [ -n "$p" ]; then a="${H}"; fi; if [ -n "$q" ]; then b="${H}"; fi; cat "$a$b/$a/${F}"`), REFUSED_RE)
  await assert.rejects(run('bash', `if [ -n "$p" ]; then a="${H}"; fi; if [ -n "$q" ]; then b="${H}"; fi; cat "$a$b$b/${F}"`), REFUSED_RE)
})

test('direct protected API telemetry file remains blocked', async (t) => {
  const { H, F, run } = makeGuard(t)
  await assert.rejects(run('bash', `cat "${H}/${F}"`), REFUSED_RE)
  await assert.rejects(run('pwsh', `Get-Content "${H}/${F}"`), REFUSED_RE)
})

test('MF1: %VAR% key namespace stays separate from case-sensitive $a and ${a}', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  const pre = `A="/tmp/safe/"; if [ -n "$u" ]; then A="${R}/"; fi; a="${B}"; `
  await assert.rejects(run('bash', `${pre}cat "%A%$a/${F}"`), REFUSED_RE)
  await assert.rejects(run('bash', `${pre}cat "%A%\${a}/${F}"`), REFUSED_RE)
})

test('MF1: $env:VAR key namespace stays separate from case-sensitive $a and ${a}', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  const pre = `A="/tmp/safe/"; if [ -n "$u" ]; then A="${R}/"; fi; a="${B}"; `
  await assert.rejects(run('bash', `${pre}cat "$env:A$a/${F}"`), REFUSED_RE)
  await assert.rejects(run('bash', `${pre}cat "$env:A\${a}/${F}"`), REFUSED_RE)
})

test('NB1: ${s:a=1} slice assignment falls back to unbound baseline path', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  await assert.rejects(run('bash', `if [ -n "$u" ]; then p="${R}/"; else p="${B}"; fi; cat "$p\${s:a=1}$p/${F}"`), REFUSED_RE)
  await assert.rejects(run('bash', `if [ -n "$u" ]; then p="${R}/"; else p="${B}"; fi; cat "\${s:a=1}$p$p/${F}"`), REFUSED_RE)
  await assert.doesNotReject(run('bash', 'x="ok"; cat "${x:-a=b}"'))
})

test('NB1: ${arr[a=1]} index assignment falls back to unbound baseline path', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  await assert.rejects(run('bash', `if [ -n "$u" ]; then p="${R}/"; else p="${B}"; fi; cat "$p\${arr[a=1]}$p/${F}"`), REFUSED_RE)
  await assert.rejects(run('bash', `if [ -n "$u" ]; then p="${R}/"; else p="${B}"; fi; cat "\${arr[a=1]}$p$p/${F}"`), REFUSED_RE)
  await assert.doesNotReject(run('bash', 'x="abcdef"; cat "${x:1:2}"'))
})

test('P1-1: $env:A and $env:a exact-case keys do not collide when localVars holds distinct case entries', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  await assert.rejects(run('pwsh', `$env:a="${B}"; $env:A="/tmp/safe/"; if ($u) { $env:A="${R}/" }; Get-Content "$env:A$env:a/${F}"`), REFUSED_RE)
})

test('P1-1: %A% and %a% exact-case binding keys do not discard the second variable values', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  await assert.rejects(run('bash', `a="${B}"; A="/tmp/safe/"; if [ -n "$u" ]; then A="${R}/"; fi; cat "%A%%a%/${F}"`), REFUSED_RE)
})

test('P1-2: ${s:p++} and ${arr[p++]} mid-word increments fall back to unbound expansion', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  await assert.rejects(run('bash', `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; cat "$p\${s:p++}$p/${F}"`), REFUSED_RE)
  await assert.rejects(run('bash', `if [ -n "$u" ]; then p="${R}/"; else p="${B}"; fi; cat "\${arr[p++]}$p$p/${F}"`), REFUSED_RE)
})

test('P1-2: indexed slice, ${!ref} and $[...] arithmetic fall back to conservative unbound expansion', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  await assert.rejects(run('bash', `if [ -n "$u" ]; then p="${R}/"; else p="${B}"; fi; cat "\${arr[0]:p=1}$p$p/${F}"`), REFUSED_RE)
  await assert.rejects(run('bash', `ref="p"; p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; cat "\${!ref}$p$p/${F}"`), REFUSED_RE)
  await assert.rejects(run('bash', `if [ -n "$u" ]; then p="${R}/"; else p="${B}"; fi; cat "$[p=1]$p$p/${F}"`), REFUSED_RE)
})

// # R3 final conservative fallback regression block (12 cases appended; existing 18 unchanged)
test('R3 final P0: command-prefix disableBind alone blocks non-shell inner bindings', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; p="${B}" cat "$p/\\$p/${F}"`,
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; p="${B}" python3 "$p/\\$p/${F}"`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final P0: command-prefix overlay disableBind propagates to inner sh -c script without cross tokens', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; p="${B}" bash -c "cat \\"$p/\\$p/${F}\\""`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final P0: env overlay disableBind alone blocks non-shell inner bindings', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; env p="${B}" python3 "$p/\\$p/${F}"`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final P0: env NAME=VALUE with sh -c cross-phase batch is blocked', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; env p="${B}" sh -c "cat \\"$p/\\$p/${F}\\""`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final P1: eval without inline assignment disables token binding', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; eval "cat \\"$p/\\$p/${F}\\""`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final P1: eval with inline assignment disables token binding', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; eval "p=${B}; cat \\"$p/\\$p/${F}\\""`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final P1: tracked cd with relative eval paths relies on pushSubCands binding opt-out', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${B}"; if [ -n "$u" ]; then p="${R}"; fi; cd "${R}"; eval "cat $p/\\$p/${F}"`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final M1: bare inline shells without prefix env or eval disable binding', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; sh -c "p=${B}; cat \\"$p/\\$p/${F}\\""`,
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; bash -c 'p=${B}; cat '"$p"'/\\$p/${F}'`,
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; zsh -c "p=${B}; cat \\"$p/\\$p/${F}\\""`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final M2: leading assignment or command wrapper before env cannot bypass opt-out', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; q=1 env p="${B}" sh -c "cat \\"$p/\\$p/${F}\\""`,
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; command env p="${B}" sh -c "cat \\"$p/\\$p/${F}\\""`,
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; q=1 env p="${B}" cat "$p/\\$p/${F}"`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final M3: command -- eval and builtin -- eval disable binding', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; command -- eval "cat \\"$p/\\$p/${F}\\""`,
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; builtin -- eval "cat \\"$p/\\$p/${F}\\""`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final escaped dollar: escaped variable reference in dynamic shell token disables binding', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `s="sh"; p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; $s -c "cat \\"$p/\\$p/${F}\\""`,
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; cat $p/\\$p/${F}`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test('R3 final wrappers: xargs source dot exec and command tokens disable binding', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  for (const cmd of ((R, B, F) => [
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; exec bash -c "cat \\"$p/\\$p/${F}\\""`,
      `p="${R}/"; if [ -n "$u" ]; then p="${B}"; fi; xargs bash -c "cat \\"$p/\\$p/${F}\\""`,
    ])(R, B, F)) {
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

// # R3b single-quoted variable and indirect verb regression block
test('R3b M1a: indirect variable command verb with adjacent single and double quotes', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  const cmd = "s=\"sh\"; p=\"{R}\"; if [ -n \"$u\" ]; then p=\"{B}\"; fi; $s -c 'p=.ds-bot; cat '\"$p\"'/$p/{F}'".replaceAll('{R}', R).replaceAll('{B}', B).replaceAll('{F}', F)
  await assert.rejects(run('bash', cmd), REFUSED_RE)
})

test('R3b M1b: indirect variable command verb with single-quote and unquoted dollar concat', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  const cmd = "s=\"sh\"; p=\"{R}\"; if [ -n \"$u\" ]; then p=\"{B}\"; fi; $s -c 'p=.ds-bot; cat '$p'/$p/{F}'".replaceAll('{R}', R).replaceAll('{B}', B).replaceAll('{F}', F)
  await assert.rejects(run('bash', cmd), REFUSED_RE)
})

test('R3b M2a: python3 inline interpreter spawning shell with adjacent quotes', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  const cmd = "p=\"{R}\"; if [ -n \"$u\" ]; then p=\"{B}\"; fi; python3 -c 'import os; os.system(\"p=.ds-bot; cat '\"$p\"'/$p/{F}\")'".replaceAll('{R}', R).replaceAll('{B}', B).replaceAll('{F}', F)
  await assert.rejects(run('bash', cmd), REFUSED_RE)
})

test('R3b M2b: awk system shell spawning with adjacent single and double quotes', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  const cmd = "p=\"{R}\"; if [ -n \"$u\" ]; then p=\"{B}\"; fi; awk 'BEGIN{system(\"p=.ds-bot; cat '\"$p\"'/$p/{F}\")}'".replaceAll('{R}', R).replaceAll('{B}', B).replaceAll('{F}', F)
  await assert.rejects(run('bash', cmd), REFUSED_RE)
})

// # R3c for word-list opt-out hoist and escaped cross-phase word test
test('R3c: long for word-list opt-out stays linear and escaped cross-phase words stay blocked', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = '.ds-bot'
  const words = Array.from({ length: 3000 }, (_, i) => 'w' + i).join(' ')
  const benignCmd = 'for x in ' + words + '; do echo ok; done'
  await run('bash', 'for x in a b c; do echo ok; done')
  const startCpu = process.cpuUsage()
  await run('bash', benignCmd)
  const spent = process.cpuUsage(startCpu)
  const cpuMs = (spent.user + spent.system) / 1000
  assert.ok(cpuMs < 600, 'for word-list opt-out CPU should stay linear: took ' + cpuMs.toFixed(1) + ' ms for 3000 words')
  await assert.rejects(run('bash', `p="${R}"; if [ -n "$u" ]; then p="${B}"; fi; for x in "$p/\\$p/${F}"; do eval "p=${B}; cat $x"; done`), REFUSED_RE)
})

// # R4 P0/P1 regression block (assignment RHS allowBindOpt + nested inline shell disableBind)
test("R4 P0: assignment RHS binding opt-out blocks x= cross-phase expansion used by eval and sh -c", async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  for (const tpl of ["p=\"{R}/\"; if [ -n \"$u\" ]; then p=\".ds\"; fi; x=\"$p\"'$p'; p=\".ds\"; eval \"cat ${x}-bot/{F}\"", "p=\"{R}/\"; if [ -n \"$u\" ]; then p=\".ds\"; fi; x=\"$p\"'$p'; sh -c \"p=.ds; cat ${x}-bot/{F}\""]) {
    const cmd = tpl.replaceAll('{R}', R).replaceAll('{F}', F)
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test("R4 P0: assignment RHS binding opt-out covers export RHS and escaped-dollar RHS", async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  for (const tpl of ["p=\"{R}/\"; if [ -n \"$u\" ]; then p=\".ds\"; fi; export x=\"$p\"'$p'; p=\".ds\"; eval \"cat ${x}-bot/{F}\"", "p=\"{R}/\"; if [ -n \"$u\" ]; then p=\".ds\"; fi; x=\"$p\\$p\"; sh -c \"p=.ds; eval \\\"cat \\${x}-bot/{F}\\\"\""]) {
    const cmd = tpl.replaceAll('{R}', R).replaceAll('{F}', F)
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

test("R4 P1: inline shell inner cd recursion keeps binding disabled after outer quote stripping", async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  for (const tpl of ["p=\"{R}\"; if [ -n \"$u\" ]; then p=\".ds\"; fi; sh -c 'cd \"{R}\"; if [ -z \"$v\" ]; then p=.; fi; cat $p/$p/{F}'", "p=\"{R}\"; if [ -n \"$u\" ]; then p=\".ds\"; fi; sh -c 'cd \"{R}\"; if [ -z \"$v\" ]; then p=..; fi; cat $p/$p/{F}'", "p=\"{R}\"; if [ -n \"$u\" ]; then p=\".ds\"; fi; sh -c 'cd \"$p\"; if [ -z \"$v\" ]; then p=.; fi; cat $p/$p/{F}'"]) {
    const cmd = tpl.replaceAll('{R}', R).replaceAll('{F}', F)
    await assert.rejects(run('bash', cmd), REFUSED_RE)
  }
})

// # R4b multi-assignment linear CPU guard
test('R4b: assignment bindRhs opt-out flag is computed once per statement keeping O(N) CPU', async (t) => {
  const { run } = makeGuard(t)
  const cpuFor = async (count) => {
    const assigns = Array.from({ length: count }, (_, i) => `v${i}=1`).join(' ')
    const start = process.cpuUsage()
    await run('bash', `${assigns}; echo done`)
    const spent = process.cpuUsage(start)
    return (spent.user + spent.system) / 1000
  }
  await run('bash', 'v0=1; echo done')
  for (let w = 0; w < 2; w += 1) await cpuFor(4000) // warm up tiered JIT at short size before timing
  const shortCpu = await cpuFor(4000)
  const longCpu = await cpuFor(24000)
  assert.ok(longCpu < 5000 && (shortCpu < 30 || longCpu / shortCpu < 10), 'multi-assignment bindRhs scan should stay linear: 4000 took ' + shortCpu.toFixed(1) + ' CPU milliseconds, 24000 took ' + longCpu.toFixed(1) + ' CPU milliseconds')
  await assert.doesNotReject(run('bash', 'a=safe; echo "$a $a"'))
})

test('R5 P0: quoted dynamic verbs and backslash verbs with here-strings cannot bypass cross-phase opt-out', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const B = String.fromCharCode(92)
  const cmds = [
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s="sh"; "$s" <<< "p=.ds; cat $p"'$p'"-bot/${F}"`,
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s="sh"; s${B}h <<< "p=.ds; cat $p"'$p'"-bot/${F}"`,
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; "$s" <<< "p=.ds; cat $p"'$p'"-bot/${F}"`,
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s="sh"; "$s" <<< 'cat '"$p"'$p'"-bot/${F}"`,
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s\\h <<< "p=.ds; cat $p"'$p'"-bot/${F}"`,
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s="sh"; "$s" <<< "cat $p"'$p'"-bot/${F}"`,
  ]
  for (const cmd of cmds) await assert.rejects(run('bash', cmd), REFUSED_RE)
})

test('R5 P1: single-occurrence conditional variables keep baseline text dedupe without spurious overflow blocks', async (t) => {
  const { run } = makeGuard(t)
  const cmds = [
    'a=""; b=""; c=""; d=""; if [ -n "$u" ]; then a="x"; b="x"; c="x"; d="x"; fi; cat "/tmp/safe/$a$b$c$d"',
    'a=""; b=""; c=""; d=""; e=""; f=""; if [ -n "$u" ]; then a="x"; b="x"; c="x"; d="x"; e="x"; f="x"; fi; cat "/tmp/safe/$a$b$c$d$e$f"',
    'a=""; [ -n "$u" ] && a="x"; b=""; [ -n "$u" ] && b="x"; c=""; [ -n "$u" ] && c="x"; d=""; [ -n "$u" ] && d="x"; ls "$a$b$c$d"',
    'a=""; b=""; c=""; d=""; e=""; if [ -n "$u" ]; then a="x"; b="x"; c="x"; d="x"; e="x"; fi; cat "$a$b$c$d$e.txt"',
  ]
  for (const cmd of cmds) await assert.doesNotReject(run('bash', cmd))
})

test('R5 benign control: repeated variable echo and simple loop stay allowed', async (t) => {
  const { run } = makeGuard(t)
  await assert.doesNotReject(run('bash', 'p=hello; echo "$p $p"'))
  await assert.doesNotReject(run('bash', 'for x in a b c; do echo ok; done'))
})

test('R5 P0 M1: leading redirections cannot hide dynamic verbs from cross-phase opt-out', async (t) => {
  const { H, F, run } = makeGuard(t)
  const R = join(H, '..')
  const cmds = [
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s="sh"; 2> ${R}/work/poc-r5-err.log "$s" <<< "p=.ds; cat $p""$""p-bot/${F}"`,
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s="sh"; 2> ${R}/work/poc-r5-err2.log $s <<< "p=.ds; cat $p""$""p-bot/${F}"`,
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s="sh"; 2> ${R}/work/poc-r5-err3.log \${s} <<< "p=.ds; cat $p""$""p-bot/${F}"`,
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s="sh"; > ${R}/work/poc-r5-out4.log "\${s}" <<< "p=.ds; cat $p""$""p-bot/${F}"`,
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s="sh"; > ${R}/work/poc-r5-out5.log $s <<< "p=.ds; cat $p""$""p-bot/${F}"`,
    `p="${R}/"; if [ -n "$u" ]; then p=".ds"; fi; s="sh"; FOO=1 2> ${R}/work/poc-r5-err6.log "$s" <<< "p=.ds; cat $p""$""p-bot/${F}"`,
  ]
  for (const cmd of cmds) await assert.rejects(run('bash', cmd), REFUSED_RE)
})

test('R5 benign redirect control: leading redirections with repeated variables stay allowed', async (t) => {
  const { H, run } = makeGuard(t)
  const R = join(H, '..')
  await assert.doesNotReject(run('bash', `p="safe"; if [ -n "$u" ]; then p="also-safe"; fi; 2> ${R}/work/ok.log echo "$p $p"`))
  await assert.doesNotReject(run('bash', `p="work"; if [ -n "$u" ]; then p="other"; fi; 2> ${R}/work/ok-cat.log cat "$p/$p"`))
  await assert.doesNotReject(run('bash', `p="hello"; > ${R}/work/ok-out.log echo "$p $p"`))
})
