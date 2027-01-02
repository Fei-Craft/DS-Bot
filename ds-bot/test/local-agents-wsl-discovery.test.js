import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { codexConfigTextSkipsOpenAiAuth } from '../src/host/local-agents/discover.js'
import { ENGINES, engineOf } from '../src/host/local-agents/engines.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import {
  WSL_BATCH_DISCOVERY_SCRIPT,
  WSL_FILE_SIGNIN_SCRIPT,
  WslInventory,
  allBuiltinEngineCommands,
  decodeWslOutput,
  isExcludedWslDistro,
  listRunningWsl2Distributions,
  parseRunningWsl2Distributions,
  parseWslRunningQuiet,
  parseWslScanOutput,
  wslHostEnv,
} from '../src/host/local-agents/wsl.js'
import { encodeWslRoute, isValidWslDistroName, parseWslRoute } from '../src/shared/wsl-route.js'
import { fakeContext } from './fake-ctx.js'
import {
  ALL_BUILT_IN_ENGINE_IDS,
  MALFORMED_DISTRO_NAMES,
  SAMPLE_RUNNING_QUIET_EN,
  SAMPLE_RUNNING_QUIET_ZH,
  SAMPLE_VERBOSE_EN,
  SAMPLE_VERBOSE_ZH,
  UBUNTU_CLAUDE_ROUTE,
  UBUNTU_CODEX_ROUTE,
  UBUNTU_OPENCODE_ROUTE,
  encodeUtf16Le,
  encodeUtf8,
} from './fixtures/wsl-agents/samples.js'

test('decodeWslOutput and parseRunningWsl2Distributions handle UTF-16LE/UTF-8, BOM/no-BOM, EN/ZH headers, and strict filtering', () => {
  for (const [vBuf, rBuf] of [
    [encodeUtf16Le(SAMPLE_VERBOSE_EN, { bom: true }), encodeUtf16Le(SAMPLE_RUNNING_QUIET_EN, { bom: true })],
    [encodeUtf16Le(SAMPLE_VERBOSE_EN, { bom: false }), encodeUtf16Le(SAMPLE_RUNNING_QUIET_EN, { bom: false })],
    [encodeUtf8(SAMPLE_VERBOSE_EN, { bom: true }), encodeUtf8(SAMPLE_RUNNING_QUIET_EN, { bom: true })],
    [encodeUtf8(SAMPLE_VERBOSE_EN, { bom: false }), encodeUtf8(SAMPLE_RUNNING_QUIET_EN, { bom: false })],
  ]) {
    const runningNames = parseWslRunningQuiet(rBuf)
    assert.ok(runningNames.includes('Ubuntu'))
    assert.ok(runningNames.includes('My Ubuntu 24.04'))
    assert.equal(runningNames.includes('Ubuntu-Recovery'), false)

    const distros = parseRunningWsl2Distributions(vBuf, rBuf).map(d => d.name)
    assert.deepEqual(distros, ['Ubuntu', 'Debian', 'My Ubuntu 24.04'])
    assert.equal(distros.includes('docker-desktop'), false)
    assert.equal(distros.includes('rancher-desktop'), false)
    assert.equal(distros.includes('podman-machine-default'), false)
    assert.equal(distros.includes('Ubuntu-Recovery'), false)
    assert.equal(distros.includes('Legacy-WSL1'), false)
  }

  for (const [vBuf, rBuf] of [
    [encodeUtf16Le(SAMPLE_VERBOSE_ZH, { bom: true }), encodeUtf16Le(SAMPLE_RUNNING_QUIET_ZH, { bom: true })],
    [encodeUtf8(SAMPLE_VERBOSE_ZH, { bom: false }), encodeUtf8(SAMPLE_RUNNING_QUIET_ZH, { bom: false })],
  ]) {
    const distros = parseRunningWsl2Distributions(vBuf, rBuf).map(d => d.name)
    assert.deepEqual(distros, ['Ubuntu', '开发机 Ubuntu'])
    for (const d of distros) {
      const route = encodeWslRoute(d, 'opencode')
      assert.equal(parseWslRoute(route)?.distribution, d)
    }
  }

  assert.equal(decodeWslOutput(Buffer.alloc(0)), '')
  assert.equal(isExcludedWslDistro('docker-desktop'), true)
  assert.equal(isExcludedWslDistro('DOCKER-DESKTOP-DATA'), true)
  assert.equal(isExcludedWslDistro('rancher-desktop'), true)
  assert.equal(isExcludedWslDistro('podman-machine-default'), true)
  assert.equal(isExcludedWslDistro('Ubuntu'), false)
  assert.equal(isExcludedWslDistro('Ubuntu-Recovery'), false)
})

test('listRunningWsl2Distributions returns unavailable with zero wsl calls on non-win32 platforms', async () => {
  let called = 0
  const execWsl = async () => {
    called += 1
    return { ok: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
  }
  for (const platform of ['linux', 'darwin']) {
    const res = await listRunningWsl2Distributions({ platform, execWsl })
    assert.deepEqual(res, { ok: true, available: false, distributions: [] })
  }
  assert.equal(called, 0)
})

test('allBuiltinEngineCommands covers all 24 built-in engines and deduplicated aliases', () => {
  const engineEntries = Object.entries(ENGINES)
  assert.equal(engineEntries.length, ALL_BUILT_IN_ENGINE_IDS.length)
  assert.equal(engineEntries.length, 24)

  const commands = allBuiltinEngineCommands(ENGINES)
  const unique = new Set(commands)
  assert.equal(commands.length, unique.size)

  for (const alias of [
    'kilo', 'kilocode',
    'codebuddy', 'codebuddy-code',
    'qodercli', 'qoder', 'qoderclicn', 'qodercn', 'qoder-cn',
    'opencode', 'claude', 'codex', 'agy',
  ]) {
    assert.ok(unique.has(alias), `alias ${alias} included`)
  }
  // Batch discovery script checks /mnt/<drive>, 9p/drvfs mounts, PE headers, and nvm/fnm/volta/bun/cargo/pnpm dirs.
  assert.match(WSL_BATCH_DISCOVERY_SCRIPT, /9p\|drvfs/)
  assert.match(WSL_BATCH_DISCOVERY_SCRIPT, /\.nvm\/versions\/node/)
  assert.match(WSL_BATCH_DISCOVERY_SCRIPT, /MZ\*/)
})

test('WslInventory caches 30s on success, 5s on failure, deduplicates in-flight, runs N scans for N distros, and prevents stale generational overwrite', async () => {
  let clock = 10_000
  let listCalls = 0
  const scanned = []

  const inv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    now: () => clock,
    listDistros: async () => {
      listCalls += 1
      return {
        ok: true,
        available: true,
        distributions: [{ name: 'Ubuntu' }, { name: 'Debian' }],
      }
    },
    scanDistro: async (distro) => {
      scanned.push(distro)
      const route = encodeWslRoute(distro, 'opencode')
      return {
        ok: true,
        distribution: distro,
        home: '/home/user',
        uid: '1000',
        safePath: '/home/user/.nvm/versions/node/v24.16.0/bin:/usr/bin:/bin',
        entries: [{ route, distribution: distro, engineId: 'opencode', path: '/home/user/.nvm/versions/node/v24.16.0/bin/opencode' }],
      }
    },
  })

  // Concurrent calls share a single in-flight scan: 2 distros -> exactly 2 distro scans.
  const [snapA, snapB] = await Promise.all([inv.scan(), inv.scan()])
  assert.equal(listCalls, 1)
  assert.deepEqual(scanned.sort(), ['Debian', 'Ubuntu'])
  assert.equal(snapA.byRoute.size, 2)
  assert.equal(snapB.byRoute.size, 2)

  // Within 30s TTL, returns cached snapshot without re-scanning.
  clock += 15_000
  await inv.scan()
  assert.equal(listCalls, 1)
  assert.equal(scanned.length, 2)

  // A launch must also refresh an expired route, even if still listed as running.
  clock += 20_000
  await inv.ensureLaunch({ wsl: { distribution: 'Ubuntu', provider: UBUNTU_OPENCODE_ROUTE } })
  assert.equal(listCalls, 3)
  assert.equal(scanned.length, 4)

  // Generational force refresh: an older in-flight scan must not overwrite a newer forced refresh.
  const slowGate = Promise.withResolvers()
  let round = 0
  const genInv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    now: () => clock,
    listDistros: async () => {
      round += 1
      const mine = round
      if (mine === 1) await slowGate.promise
      return {
        ok: true,
        available: true,
        distributions: [{ name: mine === 1 ? 'Ubuntu' : 'Debian' }],
      }
    },
    scanDistro: async (distro) => ({
      ok: true,
      distribution: distro,
      home: '/home/user',
      uid: '1000',
      safePath: '/usr/bin:/bin',
      entries: [{ route: encodeWslRoute(distro, 'opencode'), distribution: distro, engineId: 'opencode', path: '/usr/bin/opencode' }],
    }),
  })

  const first = genInv.scan({ force: true })
  const forced = genInv.scan({ force: true })
  await forced
  slowGate.resolve()
  await first
  assert.deepEqual(genInv.snapshot().runningDistributions, ['Debian'])
  assert.equal(genInv.isRouteInstalled(encodeWslRoute('Debian', 'opencode')), true)
  assert.equal(genInv.isRouteInstalled(encodeWslRoute('Ubuntu', 'opencode')), false)

  // ensureLaunch fails cleanly when target distro is stopped and does not touch -d.
  const stoppedRoute = encodeWslRoute('Ubuntu-Recovery', 'opencode')
  await assert.rejects(
    () => genInv.ensureLaunch({
      name: 'OpenCode · WSL · Ubuntu-Recovery',
      command: 'opencode',
      wsl: { distribution: 'Ubuntu-Recovery', engineRoute: 'local-opencode', provider: stoppedRoute },
    }),
    /not running/i,
  )

  genInv.dispose()
  inv.dispose()
})

test('wslHostEnv strips WSLENV, host secrets, DS_BOT/DSH vars, and NODE_OPTIONS', () => {
  const cleaned = wslHostEnv({
    SystemRoot: 'C:\\Windows',
    WSLENV: 'EVIL/u',
    OPENAI_API_KEY: 'sk-secret',
    DS_BOT_WORKSPACE: 'H:\\secret',
    DSH_TOKEN: 'tok',
    NODE_OPTIONS: '--require /evil.js',
    GIT_CONFIG_PARAMETERS: "'core.sshCommand=evil'",
  })
  assert.equal(cleaned.SystemRoot, 'C:\\Windows')
  assert.equal(cleaned.WSLENV, undefined)
  assert.equal(cleaned.OPENAI_API_KEY, undefined)
  assert.equal(cleaned.DS_BOT_WORKSPACE, undefined)
  assert.equal(cleaned.DSH_TOKEN, undefined)
  assert.equal(cleaned.NODE_OPTIONS, undefined)
  assert.equal(cleaned.GIT_CONFIG_PARAMETERS, undefined)
})

test('malformed distribution names are rejected before any WSL invocation', () => {
  for (const bad of MALFORMED_DISTRO_NAMES) {
    assert.equal(isValidWslDistroName(bad), false)
    assert.equal(encodeWslRoute(bad, 'claude-code'), null)
  }
})

test('parseWslScanOutput allows native Linux symlink targets ending in .exe (e.g. npm opencode-ai ELF) while rejecting /mnt/, entry .exe, and Windows script extensions', () => {
  const records = [
    'H/home/user',
    'U1000',
    'P/home/user/.nvm/versions/node/v24.16.0/bin:/usr/bin:/bin',
    // Allowed: native Linux entry symlink pointing to native Linux ELF named *.exe (not under /mnt/)
    'Fopencode\t/home/user/.nvm/versions/node/v24.16.0/bin/opencode\t/home/user/.nvm/versions/node/v24.16.0/lib/node_modules/opencode-ai/bin/opencode.exe\tfp-elf',
    // Rejected: entry path itself has .exe suffix
    'Fclaude\t/home/user/.local/bin/claude.exe\t/home/user/.local/bin/claude.exe\tfp-entry-exe',
    // Rejected: realPath resolves into Windows /mnt/ drive
    'Fcodex\t/home/user/.local/bin/codex\t/mnt/c/tools/codex.exe\tfp-mnt-exe',
    // Rejected: realPath has non-.exe Windows script suffix (.cmd/.bat/.ps1)
    'Fgemini\t/home/user/.local/bin/gemini\t/home/user/.local/lib/gemini.cmd\tfp-real-cmd',
  ]
  const parsed = parseWslScanOutput(
    Buffer.from(`${records.join('\0')}\0`, 'utf8'),
    new Set(['opencode', 'claude', 'codex', 'gemini']),
  )
  assert.equal(parsed.home, '/home/user')
  assert.equal(parsed.uid, '1000')
  assert.equal(parsed.foundByCommand.has('opencode'), true, 'native Linux ELF target named *.exe must be accepted')
  assert.equal(
    parsed.foundByCommand.get('opencode').realPath,
    '/home/user/.nvm/versions/node/v24.16.0/lib/node_modules/opencode-ai/bin/opencode.exe',
  )
  assert.equal(parsed.foundByCommand.has('claude'), false, 'entry path ending in .exe must stay rejected')
  assert.equal(parsed.foundByCommand.has('codex'), false, '/mnt/ target must stay rejected')
  assert.equal(parsed.foundByCommand.has('gemini'), false, '.cmd target must stay rejected')

  // Guard against POSIX dash regressions in the embedded discovery script:
  // is_pe_or_win_shebang still checks MZ PE headers, and is_win_path does not clobber outer old_ifs.
  assert.match(WSL_BATCH_DISCOVERY_SCRIPT, /MZ\*/)
  assert.equal(/\$[1-9][0-9]\b/.test(WSL_BATCH_DISCOVERY_SCRIPT), false, 'no unbraced $10+ positional parameters')
  const isWinFn = WSL_BATCH_DISCOVERY_SCRIPT.match(/is_win_path\(\)\s*\{[\s\S]*?\n\}/u)?.[0] ?? ''
  assert.ok(isWinFn.length > 0, 'is_win_path helper present')
  assert.equal(/\bold_ifs=/.test(isWinFn), false, 'is_win_path must not clobber outer old_ifs in POSIX dash')
})

test('WslInventory probeVersion and CLI sign-in probes route through runProbe instead of raw execWsl', async () => {
  const probeCalls = []
  let rawExecCalls = 0
  const inv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    listDistros: async () => ({ ok: true, available: true, distributions: [{ name: 'Ubuntu' }] }),
    execWsl: async () => {
      rawExecCalls += 1
      throw new Error('CLI version/sign-in probes must use runProbe, not raw execWsl')
    },
    runProbe: async (opts) => {
      probeCalls.push(opts)
      if (opts.args.includes('--version')) {
        return { ok: true, stdout: Buffer.from('2.1.10 (Claude Code)\n'), stderr: Buffer.alloc(0) }
      }
      return { ok: true, stdout: Buffer.from('{"loggedIn":true}\n'), stderr: Buffer.alloc(0) }
    },
  })

  const claudeSpec = engineOf(UBUNTU_CLAUDE_ROUTE)
  const entry = {
    route: UBUNTU_CLAUDE_ROUTE,
    distribution: 'Ubuntu',
    engineId: 'claude-code',
    path: '/home/user/.local/bin/claude',
    safePath: '/home/user/.local/bin:/usr/bin:/bin',
    home: '/home/user',
    uid: '1000',
  }
  const ver = await inv.probeVersion(entry, claudeSpec)
  assert.equal(ver.ok, true)
  assert.equal(ver.version, '2.1.10 (Claude Code)')

  const signed = await inv.probeSignIn(entry, claudeSpec)
  assert.equal(signed, true)
  assert.equal(probeCalls.length, 2)
  assert.equal(rawExecCalls, 0)
  inv.dispose()
})

test('parseWslScanOutput and WslInventory support custom automount.root (/c) and reject Windows false positives there', async () => {
  const records = [
    'H/home/user',
    'U1000',
    'M/c',
    'Dc\t/c',
    'P/c/tools/bin:/home/user/.local/bin:/usr/bin',
    // False positive under custom automount.root = /
    'Fclaude\t/c/tools/bin/claude\t/c/tools/bin/claude\tfp-win',
    // Genuine native Linux binary
    'Fopencode\t/home/user/.local/bin/opencode\t/home/user/.local/bin/opencode\tfp-linux',
  ]
  const parsed = parseWslScanOutput(
    Buffer.from(`${records.join('\0')}\0`, 'utf8'),
    new Set(['claude', 'opencode']),
  )
  assert.deepEqual(parsed.winMounts, ['/c'])
  assert.equal(parsed.driveMounts.get('c'), '/c')
  assert.equal(parsed.safePath.includes('/c/'), false, 'custom Windows mount stripped from safePath')
  assert.equal(parsed.foundByCommand.has('claude'), false, 'custom Windows mount binary rejected')
  assert.equal(parsed.foundByCommand.has('opencode'), true, 'native Linux binary retained')

  const inv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    listDistros: async () => ({ ok: true, available: true, distributions: [{ name: 'Ubuntu' }] }),
    scanDistro: async () => ({
      ok: true,
      distribution: 'Ubuntu',
      home: '/home/user',
      uid: '1000',
      safePath: '/home/user/.local/bin:/usr/bin',
      winMounts: ['/c'],
      driveMounts: new Map([['c', '/c']]),
      entries: [],
    }),
  })
  await inv.scan({ force: true })
  assert.equal(inv.driveMountOf('ubuntu', 'C'), '/c')
  assert.equal(inv.driveMountOf('Ubuntu', 'd'), undefined)
  inv.dispose()
})

test('WslInventory.scan retains previous cached entries on transient distro scan failure while still removing stopped distros', async () => {
  let clock = 100_000
  let round = 0
  const inv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    now: () => clock,
    listDistros: async () => ({
      ok: true,
      available: true,
      // Round 1: Ubuntu + Debian running. Round 2: Debian stopped, Ubuntu still running.
      distributions: round === 1 ? [{ name: 'Ubuntu' }, { name: 'Debian' }] : [{ name: 'Ubuntu' }],
    }),
    scanDistro: async (distro) => {
      if (round === 2 && distro === 'Ubuntu') {
        return { ok: false, distribution: distro, entries: [] }
      }
      const route = encodeWslRoute(distro, 'opencode')
      return {
        ok: true,
        distribution: distro,
        home: '/home/user',
        uid: '1000',
        safePath: '/usr/bin:/bin',
        entries: [{ route, distribution: distro, engineId: 'opencode', path: '/usr/bin/opencode' }],
      }
    },
  })

  round = 1
  const first = await inv.scan({ force: true })
  assert.equal(first.ok, true)
  assert.equal(first.byRoute.has(UBUNTU_OPENCODE_ROUTE), true)
  assert.equal(first.byRoute.has(encodeWslRoute('Debian', 'opencode')), true)

  // Round 2: Ubuntu suffers transient scan failure while still listed as running; Debian stopped.
  round = 2
  clock += 40_000
  const second = await inv.scan()
  assert.equal(second.ok, false, 'transient failure marks snapshot ok=false for 5s retry TTL')
  assert.equal(second.byRoute.has(UBUNTU_OPENCODE_ROUTE), true, 'running distro keeps last known good cache')
  assert.equal(second.byRoute.has(encodeWslRoute('Debian', 'opencode')), false, 'stopped distro is removed')
  inv.dispose()
})

test('installLocalAgents handles WSL uid/home vs binary path drift, awaits initialWslScan for fork/version, and keeps non-WSL cwdFor tolerant', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-wsl-idx-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const initGate = Promise.withResolvers()
  let scanPhase = 0
  const entriesByPhase = [
    {
      route: UBUNTU_CLAUDE_ROUTE,
      name: 'Claude Code · WSL · Ubuntu',
      distribution: 'Ubuntu',
      engineId: 'claude-code',
      path: '/home/user/.local/bin/claude',
      realPath: '/home/user/.local/bin/claude',
      fingerprint: 'fp-1',
      home: '/home/user',
      uid: '1000',
      safePath: '/home/user/.local/bin:/usr/bin:/bin',
      signIn: "wsl -d Ubuntu -- '/home/user/.local/bin/claude'",
    },
    // Phase 1: binary path changed under SAME uid/home -> recycle driver, keep sessions.
    {
      route: UBUNTU_CLAUDE_ROUTE,
      name: 'Claude Code · WSL · Ubuntu',
      distribution: 'Ubuntu',
      engineId: 'claude-code',
      path: '/home/user/.npm-global/bin/claude',
      realPath: '/home/user/.npm-global/bin/claude',
      fingerprint: 'fp-2',
      home: '/home/user',
      uid: '1000',
      safePath: '/home/user/.npm-global/bin:/usr/bin:/bin',
      signIn: "wsl -d Ubuntu -- '/home/user/.npm-global/bin/claude'",
    },
    // Phase 2: Linux uid/home changed -> close driver, clear persisted sessions, save.
    {
      route: UBUNTU_CLAUDE_ROUTE,
      name: 'Claude Code · WSL · Ubuntu',
      distribution: 'Ubuntu',
      engineId: 'claude-code',
      path: '/home/runner/.local/bin/claude',
      realPath: '/home/runner/.local/bin/claude',
      fingerprint: 'fp-3',
      home: '/home/runner',
      uid: '1001',
      safePath: '/home/runner/.local/bin:/usr/bin:/bin',
      signIn: "wsl -d Ubuntu -- '/home/runner/.local/bin/claude'",
    },
  ]

  const inv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execWsl: async () => {
      throw new Error('unexpected real wsl.exe call in unit test')
    },
    listDistros: async () => {
      if (scanPhase === 0) await initGate.promise
      if (scanPhase === -1) return { ok: true, available: true, distributions: [] }
      return { ok: true, available: true, distributions: [{ name: 'Ubuntu' }] }
    },
    scanDistro: async () => {
      const entry = entriesByPhase[scanPhase]
      return {
        ok: true,
        distribution: 'Ubuntu',
        home: entry.home,
        uid: entry.uid,
        safePath: entry.safePath,
        entries: [entry],
      }
    },
    runProbe: async (opts) => {
      if (opts?.args?.includes('--version')) {
        return { ok: true, stdout: Buffer.from('2.1.10 (Claude Code)\n'), stderr: Buffer.alloc(0) }
      }
      if (opts?.args?.[0] === 'auth' && opts?.args?.[1] === 'status') {
        return { ok: true, stdout: Buffer.from('{"loggedIn":true}\n'), stderr: Buffer.alloc(0) }
      }
      return { ok: true, stdout: Buffer.from('ok\n'), stderr: Buffer.alloc(0) }
    },
  })

  let saveCount = 0
  const adaptersRegistered = []
  const ctx = fakeContext({
    services: {
      llm: {
        listProviders: () => [],
        registerAdapter: (routes, adapter) => {
          adaptersRegistered.push({ routes, adapter })
          return { replace() {}, dispose() {} }
        },
        listModels: () => [],
      },
    },
  })
  ctx.effect = (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} }
  const rt = {
    ctx,
    home,
    config: {},
    state: {
      bots: {
        b1: { id: 'b1', name: 'WSLClaude', model: `${UBUNTU_CLAUDE_ROUTE}/default` },
        b2: { id: 'b2', name: 'NativeBot', model: 'local-claude-code/default' },
      },
      rooms: {},
      localAgents: {
        custom: [],
        profiles: [],
        sessions: {
          s1: { route: UBUNTU_CLAUDE_ROUTE, cliSessionId: 'cli-1' },
        },
        windows: {},
      },
    },
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: id => (id === 's-native' ? 'b2' : 'b1'),
    teamFolder: () => home,
    workDirOf: () => undefined,
    save: async () => { saveCount += 1 },
    // Intentionally omit rt.isFolder to verify non-WSL cwdFor stays tolerant.
  }

  installLocalAgents(rt, {
    platform: 'win32',
    wslInventory: inv,
    findExecutable: () => undefined,
  })
  t.after(() => inv.dispose())

  // ensureLocalAgentForkCapability and ensureVersionForBase await initialWslScan before returning.
  const adapter = adaptersRegistered[0]?.adapter
  assert.ok(adapter, 'LocalAgentAdapter registered')
  const coldDriver = adapter.engine(UBUNTU_CLAUDE_ROUTE)
  const forkPromise = rt.ensureLocalAgentForkCapability(UBUNTU_CLAUDE_ROUTE)
  const versionPromise = adapter.deps.ensureVersionForBase(UBUNTU_CLAUDE_ROUTE)
  initGate.resolve()
  const [canFork, probedVersion] = await Promise.all([forkPromise, versionPromise])
  assert.equal(adapter.engine(UBUNTU_CLAUDE_ROUTE), coldDriver, 'first discovery preserves a cold driver')
  const previousSelfOf = rt.selfOf
  rt.selfOf = () => undefined
  rt.sessionFolder = () => home
  const cwd = '\\\\wsl.localhost\\Ubuntu\\home\\project'
  assert.equal(await adapter.deps.cwdFor('s1', { id: 's1', header: { cwd } }), cwd)
  assert.equal(await adapter.deps.cwdFor('first', { header: { cwd } }, UBUNTU_CLAUDE_ROUTE), cwd)
  await assert.rejects(adapter.deps.cwdFor('s1', { header: { cwd } }, encodeWslRoute('Debian', 'opencode')), /belongs to WSL distribution/)
  assert.equal(await adapter.deps.cwdFor('s1', { header: { cwd: home } }, 'local-claude-code'), home)
  assert.equal(parseRunningWsl2Distributions('Ubuntu      Wird ausgeführt 2', 'Ubuntu')[0]?.name, 'Ubuntu')
  rt.selfOf = previousSelfOf
  assert.equal(canFork, true, 'WSL fork capability waits for initialWslScan and resolves true')
  assert.equal(probedVersion, '2.1.10 (Claude Code)', 'ensureVersionForBase waits for initialWslScan')
  const closedReasons = []
  const origCloseRoute = adapter.closeRoute.bind(adapter)
  adapter.closeRoute = async (route, reason, opts) => {
    closedReasons.push({ route, reason })
    return origCloseRoute(route, reason, opts)
  }

  // Phase 1: binary path changed (same uid/home) -> closes route on explicit refresh, preserves persisted session.
  scanPhase = 1
  await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.ok(closedReasons.some(r => r.route === UBUNTU_CLAUDE_ROUTE && /executable changed/i.test(r.reason)))
  assert.equal(rt.state.localAgents.sessions.s1?.cliSessionId, 'cli-1', 'same-user binary upgrade keeps session')

  // Binary change detected during wslRuntime.ensureLaunch adopts the new identity without self-closing the route.
  const driverBeforeUpgrade = adapter.engine(UBUNTU_CLAUDE_ROUTE)
  const closesBeforeEnsure = closedReasons.length
  scanPhase = 0
  const launch = await driverBeforeUpgrade.wslRuntime.ensureLaunch(adapter.specOf(UBUNTU_CLAUDE_ROUTE), { forceRefresh: true })
  assert.equal(launch.path, '/home/user/.local/bin/claude')
  assert.equal(closedReasons.length, closesBeforeEnsure, 'ensureLaunch binary upgrade must not self-kill via closeRoute')
  assert.equal(adapter.engine(UBUNTU_CLAUDE_ROUTE), driverBeforeUpgrade, 'in-flight driver stays alive after binary adoption')
  scanPhase = 1
  await rt.localAgentsEndpoint('local-agent-refresh', {})

  // Phase 2: uid/home changed -> closes route, clears persisted session, and saves state.
  const savesBefore = saveCount
  scanPhase = 2
  await rt.localAgentsEndpoint('local-agent-refresh', {})
  // Allow gated async cleanup chain to flush.
  for (let i = 0; i < 6; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.ok(closedReasons.some(r => r.route === UBUNTU_CLAUDE_ROUTE && /user identity changed/i.test(r.reason)))
  assert.equal(rt.state.localAgents.sessions.s1, undefined, 'user identity change clears persisted session')
  assert.ok(saveCount > savesBefore, 'user identity change persists cleared session via rt.save()')

  rt.state.localAgents.sessions.s1 = { route: UBUNTU_CLAUDE_ROUTE, cliSessionId: 'cli-2' }
  scanPhase = -1
  await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(rt.state.localAgents.sessions.s1.cliSessionId, 'cli-2')
  scanPhase = 1
  await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(rt.state.localAgents.sessions.s1, undefined, 'restart under another user clears old sessions')

  // Non-WSL cwdFor stays tolerant when rt.isFolder is absent and falls back to team folder without throwing.
  const resolvedNonWslCwd = await adapter.deps.cwdFor('s-native', { id: 's-native', header: { cwd: home } })
  assert.equal(resolvedNonWslCwd, home)
})

test('stopLocalAgents runs adapter.dispose() before wslInventory.dispose() so live WSL teardown can still check running distros', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-wsl-stop-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const inv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execWsl: async () => { throw new Error('unexpected real wsl.exe call') },
    listDistros: async () => ({ ok: true, available: true, distributions: [{ name: 'Ubuntu' }] }),
    scanDistro: async () => ({ ok: true, distribution: 'Ubuntu', home: '/home/user', uid: '1000', safePath: '/usr/bin:/bin', entries: [] }),
  })

  let stopFn
  let registeredAdapter
  const ctx = fakeContext({
    services: {
      llm: {
        listProviders: () => [],
        registerAdapter: (_routes, adapter) => {
          registeredAdapter = adapter
          return { replace() {}, dispose() {} }
        },
        listModels: () => [],
      },
    },
  })
  ctx.effect = (fn) => {
    const cleanup = fn()
    if (typeof cleanup === 'function') stopFn = cleanup
    return cleanup
  }
  const rt = {
    ctx,
    home,
    config: {},
    state: {
      bots: { b1: { id: 'b1', name: 'WSL', model: `${UBUNTU_OPENCODE_ROUTE}/default` } },
      rooms: {},
      localAgents: { custom: [], profiles: [], sessions: {}, windows: {} },
    },
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: () => 'b1',
    teamFolder: () => home,
    workDirOf: () => undefined,
    save: async () => {},
  }
  installLocalAgents(rt, { platform: 'win32', wslInventory: inv, findExecutable: () => undefined })
  assert.ok(stopFn && registeredAdapter, 'captures stopLocalAgents cleanup and registered adapter')

  let disposedDuringAdapterDispose = null
  let runningDuringAdapterDispose = null
  const origDispose = registeredAdapter.dispose.bind(registeredAdapter)
  registeredAdapter.dispose = async () => {
    disposedDuringAdapterDispose = inv.disposed
    runningDuringAdapterDispose = await rt.isWslDistroRunning('Ubuntu')
    return origDispose()
  }

  await stopFn()
  assert.equal(disposedDuringAdapterDispose, false, 'wslInventory stays alive during adapter.dispose()')
  assert.equal(runningDuringAdapterDispose, true, 'running-distro check works during adapter teardown')
  assert.equal(inv.disposed, true, 'wslInventory is disposed after adapter.dispose() finishes')
})

test('WslInventory._runCliProbe does not forward the probe abort signal into isDistroRunning', async () => {
  const listSignals = []
  let capturedIsDistroRunning
  const inv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    listDistros: async ({ signal } = {}) => {
      listSignals.push(signal)
      if (signal?.aborted) return { ok: false, aborted: true, available: true, distributions: [] }
      return { ok: true, available: true, distributions: [{ name: 'Ubuntu' }] }
    },
    runProbe: async (opts) => {
      capturedIsDistroRunning = opts.isDistroRunning
      return { ok: false, aborted: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
    },
  })

  const ac = new AbortController()
  const entry = {
    route: UBUNTU_CLAUDE_ROUTE,
    distribution: 'Ubuntu',
    engineId: 'claude-code',
    path: '/home/user/.local/bin/claude',
    safePath: '/usr/bin:/bin',
  }
  await inv.probeVersion(entry, engineOf(UBUNTU_CLAUDE_ROUTE), { signal: ac.signal })
  assert.equal(typeof capturedIsDistroRunning, 'function')

  // After the probe signal is aborted, teardown's isDistroRunning must still succeed with a non-aborted signal.
  ac.abort(new Error('probe cancelled'))
  const stillRunning = await capturedIsDistroRunning('Ubuntu')
  assert.equal(stillRunning, true)
  assert.equal(listSignals.at(-1)?.aborted, false)
  inv.dispose()
})

test('decodeWslOutput decodes BOM-less short non-ASCII UTF-16LE buffers without corrupting UTF-8', () => {
  assert.equal(decodeWslOutput(Buffer.from('开发\r\n', 'utf16le')), '开发\n')
  assert.equal(decodeWslOutput(Buffer.from('开发机\r\n', 'utf16le')), '开发机\n')
  assert.equal(decodeWslOutput(Buffer.from('开怀刀\r\n', 'utf16le')), '开怀刀\n')
  assert.equal(decodeWslOutput(Buffer.from('Ubuntu\r\n', 'utf8')), 'Ubuntu\n')
  assert.equal(decodeWslOutput(Buffer.from('开发机\r\n', 'utf8')), '开发机\n')
})

test('WSL sign-in probes align OpenCode 2.x no-sqlite3 fallback, Grok expiry/empty-key checks, and Codex custom-provider unknown status', async () => {
  // OpenCode 2.x: when opencode.db / opencode-*.db exists and sqlite3 is missing, output null without falling back to auth.json.
  const opencodeBlock = WSL_FILE_SIGNIN_SCRIPT.match(/opencode\)[\s\S]*?;;/u)?.[0] ?? ''
  assert.ok(opencodeBlock.includes('found_db=1'), 'detects OpenCode 2.x SQLite database')
  assert.ok(opencodeBlock.includes('replace(/^\\uFEFF/'), 'Node strips a Windows BOM')
  assert.ok(opencodeBlock.includes('encoding="utf-8-sig"'), 'Python accepts a Windows BOM')
  assert.match(opencodeBlock, /if \[ "\$found_db" -eq 1 \]; then[\s\S]*?! command -v sqlite3[\s\S]*?printf 'null'[\s\S]*?exit 0/u)

  // Grok: validates auth_mode === "oidc", non-empty key, refresh triple or non-expired expires_at, never blindly greps auth_mode.
  const grokBlock = WSL_FILE_SIGNIN_SCRIPT.match(/grok\)[\s\S]*?;;/u)?.[0] ?? ''
  assert.ok(grokBlock.includes('s.auth_mode !== "oidc" || !ne(s.key)'), 'rejects empty Grok key')
  assert.ok(grokBlock.includes('s.expires_at'), 'checks Grok token expiration')
  assert.equal(/grep\b/.test(grokBlock), false, 'does not rely on naive grep for Grok auth')

  // Codex custom provider: pure helper + WslInventory.probeSignIn returns null instead of false.
  assert.equal(codexConfigTextSkipsOpenAiAuth('model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://example.invalid/v1"\n'), true)
  assert.equal(codexConfigTextSkipsOpenAiAuth('model = "gpt-5.4"\n'), false)

  const inv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    listDistros: async () => ({ ok: true, available: true, distributions: [{ name: 'Ubuntu' }] }),
    runProbe: async () => ({
      ok: false,
      error: Object.assign(new Error('exit 1'), { code: 1 }),
      stdout: Buffer.from('Not logged in\n'),
      stderr: Buffer.alloc(0),
    }),
    execWsl: async (_exe, args) => {
      assert.equal(args.at(-1), 'codex_config')
      return {
        ok: true,
        stdout: Buffer.from('model_provider = "local_gw"\n[model_providers.local_gw]\nbase_url = "https://example.invalid/v1"\n'),
        stderr: Buffer.alloc(0),
      }
    },
  })
  const codexEntry = {
    route: UBUNTU_CODEX_ROUTE,
    distribution: 'Ubuntu',
    engineId: 'codex-cli',
    path: '/home/user/.local/bin/codex',
    safePath: '/usr/bin:/bin',
  }
  const signedIn = await inv.probeSignIn(codexEntry, engineOf(UBUNTU_CODEX_ROUTE))
  assert.equal(signedIn, null, 'Codex custom provider config maps signed-out status to null (unknown)')
  inv.dispose()
})

test('installLocalAgents skips automatic real WSL discovery under NODE_TEST_CONTEXT unless wslInventory or enableWsl is passed', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-wsl-auto-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = fakeContext({
    services: {
      llm: {
        listProviders: () => [],
        registerAdapter: () => ({ replace() {}, dispose() {} }),
        listModels: () => [],
      },
    },
  })
  let stopFn
  ctx.effect = (fn) => {
    const cleanup = fn()
    if (typeof cleanup === 'function') stopFn = cleanup
    return cleanup
  }
  const rt = {
    ctx,
    home,
    config: {},
    state: { bots: {}, rooms: {}, localAgents: { custom: [], profiles: [], sessions: {}, windows: {} } },
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    teamFolder: () => home,
    workDirOf: () => undefined,
    save: async () => {},
  }
  installLocalAgents(rt, { platform: 'win32' })
  t.after(async () => { await stopFn?.() })
  assert.ok(process.env.NODE_TEST_CONTEXT, 'running under node --test')
  assert.equal(rt.wslInventory.snapshot().available, false)
  assert.equal(rt.wslInventory.snapshot().byRoute.size, 0)
})

test('WslInventory platformFile guard, case-insensitive transient distro metadata retention, shebang CRLF/space strip, and applyWslScan save warn', async (t) => {
  // 1. platformFile with empty entry.home returns null with zero execWsl calls.
  let platformFileExecCalls = 0
  const pfInv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    listDistros: async () => ({ ok: true, available: true, distributions: [{ name: 'Ubuntu' }] }),
    runProbe: async () => ({ ok: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
    execWsl: async () => {
      platformFileExecCalls += 1
      return { ok: true, stdout: Buffer.from('true'), stderr: Buffer.alloc(0) }
    },
  })
  const devinRoute = encodeWslRoute('Ubuntu', 'devin-cli')
  const pfResult = await pfInv.probeSignIn(
    { route: devinRoute, distribution: 'Ubuntu', engineId: 'devin-cli', path: '/home/user/.local/bin/devin', safePath: '/usr/bin:/bin', home: '' },
    engineOf(devinRoute),
  )
  assert.equal(pfResult, null)
  assert.equal(platformFileExecCalls, 0, 'empty entry.home must not call execWsl for platformFile probe')
  pfInv.dispose()

  // 2. Transient distro scan failure preserves distros metadata (including driveMounts) case-insensitively.
  let clock = 200_000
  let round = 1
  const caseInv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    now: () => clock,
    listDistros: async () => ({
      ok: true,
      available: true,
      distributions: [{ name: round === 1 ? 'Ubuntu' : 'ubuntu' }],
    }),
    scanDistro: async (distro) => {
      if (round === 2) return { ok: false, distribution: distro, entries: [] }
      return {
        ok: true,
        distribution: distro,
        home: '/home/user',
        uid: '1000',
        safePath: '/usr/bin:/bin',
        winMounts: ['/c'],
        driveMounts: new Map([['c', '/c']]),
        entries: [{ route: UBUNTU_OPENCODE_ROUTE, distribution: distro, engineId: 'opencode', path: '/usr/bin/opencode' }],
      }
    },
  })
  await caseInv.scan({ force: true })
  assert.equal(caseInv.driveMountOf('Ubuntu', 'c'), '/c')
  round = 2
  clock += 40_000
  const afterTransient = await caseInv.scan()
  assert.equal(afterTransient.ok, false)
  assert.equal(caseInv.driveMountOf('Ubuntu', 'c'), '/c', 'retains custom driveMount across case-variant transient failure')
  caseInv.dispose()

  // 3. WSL_BATCH_DISCOVERY_SCRIPT strips CRLF and leading spaces/tabs in is_pe_or_win_shebang.
  const shebangFn = WSL_BATCH_DISCOVERY_SCRIPT.match(/is_pe_or_win_shebang\(\)\s*\{[\s\S]*?\n\}/u)?.[0] ?? ''
  assert.ok(shebangFn.includes("tr -d '\\r'"), 'strips CRLF from shebang line')
  assert.match(shebangFn, /while :; do[\s\S]*?case "\$pe_interp" in[\s\S]*?pe_interp=\$\{pe_interp#\?\}/u, 'loops to strip leading spaces/tabs from shebang interpreter')

  // 4. applyWslScan awaits cleanup and logs warning via rt.warn when rt.save() fails on user identity change.
  const home = mkdtempSync(join(tmpdir(), 'dsb-wsl-warn-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let phase = 0
  const warnings = []
  let saveAttempts = 0
  const warnInv = new WslInventory({
    platform: 'win32',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execWsl: async () => { throw new Error('unexpected real wsl.exe call') },
    listDistros: async () => ({ ok: true, available: true, distributions: [{ name: 'Ubuntu' }] }),
    scanDistro: async () => ({
      ok: true,
      distribution: 'Ubuntu',
      home: phase === 0 ? '/home/user' : '/home/runner',
      uid: phase === 0 ? '1000' : '1001',
      safePath: '/usr/bin:/bin',
      entries: [{
        route: UBUNTU_CLAUDE_ROUTE,
        name: 'Claude Code · WSL · Ubuntu',
        distribution: 'Ubuntu',
        engineId: 'claude-code',
        path: phase === 0 ? '/home/user/.local/bin/claude' : '/home/runner/.local/bin/claude',
        realPath: phase === 0 ? '/home/user/.local/bin/claude' : '/home/runner/.local/bin/claude',
        fingerprint: phase === 0 ? 'fp-a' : 'fp-b',
        home: phase === 0 ? '/home/user' : '/home/runner',
        uid: phase === 0 ? '1000' : '1001',
        safePath: '/usr/bin:/bin',
      }],
    }),
    runProbe: async () => ({ ok: true, stdout: Buffer.from('2.1.10 (Claude Code)\n'), stderr: Buffer.alloc(0) }),
  })
  let stopFn
  const ctx = fakeContext({
    services: {
      llm: {
        listProviders: () => [],
        registerAdapter: () => ({ replace() {}, dispose() {} }),
        listModels: () => [],
      },
    },
  })
  ctx.effect = (fn) => {
    const cleanup = fn()
    if (typeof cleanup === 'function') stopFn = cleanup
    return cleanup
  }
  const rt = {
    ctx,
    home,
    config: {},
    state: {
      bots: { b1: { id: 'b1', name: 'WSL', model: `${UBUNTU_CLAUDE_ROUTE}/default` } },
      rooms: {},
      localAgents: {
        custom: [],
        profiles: [],
        sessions: { s1: { route: UBUNTU_CLAUDE_ROUTE, cliSessionId: 'cli-old' } },
        windows: {},
      },
    },
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => 'b1',
    teamFolder: () => home,
    workDirOf: () => undefined,
    warn: (...args) => { warnings.push(args.map(String).join(' ')) },
    save: async () => {
      saveAttempts += 1
      throw new Error('disk full')
    },
  }
  installLocalAgents(rt, { platform: 'win32', wslInventory: warnInv, findExecutable: () => undefined })
  t.after(async () => { await stopFn?.() })
  await rt.localAgentsEndpoint('local-agent-refresh', {})

  phase = 1
  await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.ok(saveAttempts >= 1, 'triggers rt.save() on user identity change')
  assert.equal(rt.state.localAgents.sessions.s1, undefined, 'clears old session before refresh resolves')
  assert.ok(warnings.some(msg => /disk full/i.test(msg)), 'logs warning via rt.warn when rt.save() rejects')
})

test('WSL sign-in script validates codebuddy/kimi JSON and top-level TOML keys and honors XDG/CLI env overrides', () => {
  const codebuddyBlock = WSL_FILE_SIGNIN_SCRIPT.match(/codebuddy\)[\s\S]*?;;/u)?.[0] ?? ''
  assert.equal(/\bgrep\b/.test(codebuddyBlock), false, 'codebuddy branch must parse JSON instead of raw grep')
  assert.ok(codebuddyBlock.includes('XDG_DATA_HOME'), 'codebuddy honors XDG_DATA_HOME')

  const kimiBlock = WSL_FILE_SIGNIN_SCRIPT.match(/kimi\)[\s\S]*?;;/u)?.[0] ?? ''
  assert.equal(/\bgrep\b/.test(kimiBlock), false, 'kimi branch must parse JSON instead of raw grep')
  assert.ok(kimiBlock.includes('KIMI_CODE_HOME') && kimiBlock.includes('KIMI_SHARE_DIR'), 'kimi honors KIMI_CODE_HOME/KIMI_SHARE_DIR')

  const tomlBlock = WSL_FILE_SIGNIN_SCRIPT.match(/toml_keys\)[\s\S]*?;;/u)?.[0] ?? ''
  assert.equal(/\bgrep\b/.test(tomlBlock), false, 'toml_keys branch must parse top-level TOML instead of raw grep')
  assert.ok(tomlBlock.includes('startsWith("[")') || tomlBlock.includes('startswith("[")'), 'toml_keys stops at first [table] header')

  const grokBlock = WSL_FILE_SIGNIN_SCRIPT.match(/grok\)[\s\S]*?;;/u)?.[0] ?? ''
  assert.ok(grokBlock.includes('GROK_AUTH_PATH') && grokBlock.includes('GROK_HOME'), 'grok honors GROK_AUTH_PATH/GROK_HOME')
})
