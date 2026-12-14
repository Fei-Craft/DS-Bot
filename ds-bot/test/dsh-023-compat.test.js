import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  admittedToolEntries,
  isModernToolRegistry,
  lookupExecutableTool,
  resolveExecutionDefinition,
} from '../src/host/dsh-tools-compat.js'
import { install as installSteer } from '../src/host/steer.js'
import { install as installSecrets } from '../src/host/secrets.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { CodeModeExecutor, CodeModeToolRegistry, apply as applyCodeMode } from '../src/host/code-mode.js'
import { knownFailure } from '../src/client/diagnostics.js'
import { createAutoSearchProvider } from '../web-search.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RETRY_FALLBACK } from '../src/host/provider-schema.js'
import { assembleLlmStream, install as installModels } from '../src/host/models.js'
import { install as installExtraFolders } from '../src/host/extra-folders.js'
import { install as installPrompt } from '../src/host/prompt.js'
import { officeProvider } from '../src/host/office-skills.js'
import { fakeContext } from './fake-ctx.js'

// Minimal DSH 0.2.3-shaped tools service for mount contract tests: no
// `setExecutor`/`definitions`/`schemas`/`executable` — only the root-registry
// surface DSH 0.2.3-alpha.4 actually exposes. `setRoot` mirrors the host's own
// behavior: the registry first receives `include()` of the scope-visible
// registrations, probes `getAll()` once, and answers `get`/`getAll` from it.
function fakeToolsService023(registrations = []) {
  const service = {
    root: undefined,
    included: [],
    unmounted: false,
    register: () => () => {},
    guard: () => () => {},
    registered: (name, scope) => {
      const all = service.registrations.getAll(scope)
      return all.filter(definition => definition.name === name).at(-1)
    },
    get(name, scope) {
      if (service.unmounted) throw new Error('TOOL_REGISTRY_UNAVAILABLE')
      return service.root?.get(name, scope)
    },
    getAll(scope) {
      if (service.unmounted) throw new Error('TOOL_REGISTRY_UNAVAILABLE')
      return service.root?.getAll(scope) ?? []
    },
    setRoot(registry) {
      service.root = registry
      service.registrations = {
        get: (name) => registrations.filter(definition => definition.name === name).at(-1),
        getAll: () => registrations.slice(),
      }
      service.included = registry.include(service.registrations)
      registry.getAll(undefined)
      return () => {
        service.unmounted = true
      }
    },
    checkGuards: () => undefined,
  }
  return service
}

test('resolveExecutionDefinition uses exec.definition on 0.2.3 without falling back to live registry', async () => {
  const agent = { id: 'a1' }
  const v022 = {
    schemas: () => [{ name: 'bash' }],
    executable: (name) => (name === 'bash' ? { name: 'bash', from: 'executable' } : undefined),
    get: (name) => ({ name, from: 'get' }),
  }
  assert.equal(isModernToolRegistry(v022), false)
  assert.deepEqual(resolveExecutionDefinition(v022, { name: 'bash', agent }), { name: 'bash', from: 'executable' })

  const directDef = { name: 'bash', from: 'exec.definition' }
  const v023 = {
    getAll: () => [directDef],
    get: (name) => (name === 'bash' ? directDef : undefined),
  }
  assert.equal(isModernToolRegistry(v023), true)
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent, definition: directDef }), directDef)
  // Missing or undefined exec.definition on 0.2.3 must stay undefined so DSH rejects unknown/replaced tools.
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent }), undefined)
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent, definition: undefined }), undefined)
  // Stale exec.definition after replacement or unload must also return undefined.
  const staleDef = { name: 'bash', from: 'stale-before-reload' }
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent, definition: staleDef }), undefined)
  const throwing023 = { getAll: () => [], get: () => { throw new Error('TOOL_REGISTRY_UNAVAILABLE') } }
  assert.equal(resolveExecutionDefinition(throwing023, { name: 'bash', agent, definition: directDef }), undefined)
  // Direct 0.2.3 executions carry both callId and rootCallId (rootCallId = input.rootCallId ?? callId)
  // with no `parent`; they must validate against the selected root via tools.get(), never tools.registered().
  const shadowedRoot023 = {
    getAll: () => [{ name: 'bash', from: 'root-shadow' }],
    get: () => ({ name: 'bash', from: 'root-shadow' }),
    registered: (name) => (name === 'bash' ? directDef : undefined),
  }
  assert.equal(resolveExecutionDefinition(shadowedRoot023, {
    name: 'bash',
    agent,
    callId: 'c-1',
    rootCallId: 'c-1',
    definition: directDef,
  }), undefined)
  // Nested PTC calls (exec.parent !== undefined) validate identity via tools.registered()
  // because tools.get() only exposes run_code under a PTC root.
  const ptc023 = {
    getAll: () => [{ name: 'run_code' }],
    get: (name) => (name === 'run_code' ? { name: 'run_code' } : undefined),
    registered: (name) => (name === 'bash' ? directDef : undefined),
  }
  const parentExec = { name: 'run_code', callId: 'rc-1', rootCallId: 'rc-1' }
  assert.equal(resolveExecutionDefinition(ptc023, {
    name: 'bash',
    agent,
    callId: 'c-2',
    rootCallId: 'rc-1',
    parent: parentExec,
    definition: directDef,
  }), directDef)
  assert.equal(resolveExecutionDefinition(ptc023, {
    name: 'bash',
    agent,
    callId: 'c-3',
    rootCallId: 'rc-1',
    parent: parentExec,
    definition: staleDef,
  }), undefined)

  // End-to-end check on steerShellExecute: neither an absent exec.definition nor a stale
  // exec.definition replaced in the live 0.2.3 registry may execute before DSH's dispatch check.
  let replacementRan = false
  let staleRan = false
  let forwarded = 0
  const ctx = fakeContext({
    services: {
      jobs: { list: () => [], on: () => () => {} },
    },
  })
  const liveReplacement = {
    name: 'bash',
    output: { render: () => [{ type: 'text', text: '[still running after 1ms; moved to background job j1]' }] },
    execute: async () => { replacementRan = true; return 'ran' },
  }
  const staleCaptured = {
    name: 'bash',
    output: { render: () => [{ type: 'text', text: '[still running after 1ms; moved to background job j2]' }] },
    execute: async () => { staleRan = true; return 'ran-stale' },
  }
  ctx.tools = {
    getAll: () => [liveReplacement],
    get: () => liveReplacement,
  }
  const rt = {
    ctx,
    installed: true,
    state: { bots: { bot1: { id: 'bot1' } } },
    selfOf: () => 'bot1',
    botOf: () => ({ id: 'bot1' }),
    isBotSession: () => true,
    chatOwners: new Map([['bot1', 'bot1']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    warn: () => {},
  }
  installSteer(rt)
  let steerHandler
  const liveAgent = {
    id: 'bot1',
    session: { id: 'bot1' },
    ctx: {
      on: (event, fn) => {
        if (event === 'tools/execute') steerHandler = fn
        return () => {}
      },
    },
  }
  rt.shadowShells(liveAgent)
  assert.equal(typeof steerHandler, 'function')
  await steerHandler(
    { name: 'bash', arguments: { command: 'echo hi' }, agent: liveAgent, callId: 'c1', signal: new AbortController().signal },
    async () => { forwarded += 1; return 'dsh-rejected' },
  )
  await steerHandler(
    { name: 'bash', arguments: { command: 'echo hi' }, agent: liveAgent, callId: 'c2', definition: staleCaptured, signal: new AbortController().signal },
    async () => { forwarded += 1; return 'dsh-rejected-stale' },
  )
  assert.equal(replacementRan, false)
  assert.equal(staleRan, false)
  assert.equal(forwarded, 2)
  ctx.dispose()
})

test('web-search-auto uses authorizeAccount headers, calls reject() once on 401 without blacklisting re-sign-in, and recovers after revocation', async () => {
  const route = {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    api: 'anthropic-messages',
    baseURL: 'https://api.deepseek.com/anthropic',
    account: true,
    headers: {},
  }
  const seenHeaders = []
  let rejected = 0
  let tokenState = 'expired'
  const provider401 = createAutoSearchProvider({
    route: () => route,
    resolveKey: async () => undefined,
    authorizeAccount: async () => {
      if (tokenState === 'expired') {
        return {
          headers: { authorization: 'Bearer mock-expired' },
          reject: async () => { rejected += 1; tokenState = 'signed-out' },
        }
      }
      if (tokenState === 'fresh') {
        return { headers: { authorization: 'Bearer mock-fresh' }, revoked: null }
      }
      return undefined
    },
    fetch: async (_url, init) => {
      seenHeaders.push(init.headers)
      if (init.headers.authorization === 'Bearer mock-fresh') {
        return new Response(JSON.stringify({
          results: [{ title: 'Re-signed', url: 'https://example.com/resigned', snippet: 'ok' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 401 })
    },
    webFetch: async () => ({
      url: 'https://www.bing.com/search',
      statusCode: 200,
      body: { kind: 'html', content: '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/a">A</a></h2><p>alpha</p></li></ol>' },
      truncated: false,
    }),
  })
  const fallbackRes = await provider401.search({ query: 'hello', maxResults: 3 })
  assert.equal(rejected, 1)
  assert.equal(seenHeaders.length, 1)
  assert.equal(seenHeaders[0]?.authorization, 'Bearer mock-expired')
  assert.ok(fallbackRes.sources.length >= 1)

  // After signing back in, the same native endpoint must work immediately without a 30-minute cooldown.
  tokenState = 'fresh'
  const afterResign = await provider401.search({ query: 'hello', maxResults: 3 })
  assert.equal(seenHeaders.length, 2)
  assert.equal(afterResign.sources[0]?.url, 'https://example.com/resigned')

  // Revocation during sign-out must NOT cache a 30-minute denied cooldown on the endpoint:
  // after signing back in, the next search must immediately succeed natively on the same endpoint.
  const revoke = new AbortController()
  let signedInAgain = false
  const providerRevoked = createAutoSearchProvider({
    route: () => route,
    resolveKey: async () => undefined,
    authorizeAccount: async () => (signedInAgain
      ? { headers: { authorization: 'Bearer ds-account-fresh' } }
      : { headers: { authorization: 'Bearer ds-account-revoked' }, revoked: revoke.signal }),
    fetch: async (_url, init) => {
      if (!signedInAgain) {
        revoke.abort(new Error('signed out'))
        assert.equal(init.signal.aborted, true)
        throw init.signal.reason
      }
      assert.equal(init.headers.authorization, 'Bearer ds-account-fresh')
      return new Response(JSON.stringify({
        results: [{ title: 'Fresh', url: 'https://example.com/fresh', snippet: 'after sign-in' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    webFetch: async () => ({
      url: 'https://www.bing.com/search',
      statusCode: 200,
      body: { kind: 'html', content: '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/b">B</a></h2><p>beta</p></li></ol>' },
      truncated: false,
    }),
  }, { fallback: false })
  await assert.rejects(
    providerRevoked.search({ query: 'hello', maxResults: 3 }),
    /sign-in was revoked/,
  )
  signedInAgain = true
  const recovered = await providerRevoked.search({ query: 'hello', maxResults: 3 })
  assert.equal(recovered.sources[0]?.url, 'https://example.com/fresh')
})

test('INVALID_TOOL_ARGUMENTS is included in retry fallback, triggers single-tool retry hint, and retries in assembleLlmStream', async () => {
  assert.ok(RETRY_FALLBACK.codes.includes('INVALID_TOOL_ARGUMENTS'))

  const contexts = new Map()
  let attempts = 0
  const fakeLlm = {
    providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }),
    async *stream() {
      attempts += 1
      if (attempts === 1) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_TOOL_ARGUMENTS', message: 'bad json' } } }
        return
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = fakeContext({
    services: {
      systemPrompt: { context: (entry) => { contexts.set(entry.name, entry); return () => {} } },
      llm: fakeLlm,
    },
  })
  let reqErrorHandler
  const prevOn = ctx.on
  ctx.on = (event, fn, opts) => {
    if (event === 'agent/request-error') reqErrorHandler = fn
    return prevOn.call(ctx, event, fn, opts)
  }
  const rt = {
    ctx,
    state: { bots: {} },
    isBotSession: id => id === 'bot-1',
    warn: () => {},
  }
  installModels(rt)
  const signal = new AbortController().signal
  const decided = await reqErrorHandler({
    agent: { id: 'bot-1' },
    turn: 1,
    step: 1,
    signal,
    failure: { code: 'INVALID_TOOL_ARGUMENTS', message: 'Invalid JSON arguments' },
    retryPolicy: { mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
  }, async () => undefined)
  assert.deepEqual(decided, { kind: 'retry' })
  const hint = contexts.get('ds-bot:single-tool-retry')?.text({ agent: { id: 'bot-1' }, signal })
  assert.match(hint ?? '', /call at most one tool/)

  const assembled = await assembleLlmStream(ctx, { provider: 'mock', model: 'm', messages: [] }, { backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } })
  assert.equal(attempts, 2)
  assert.equal(assembled.finish.kind, 'stop')
  ctx.dispose()
})

test('extra-folders omits working_directory prose when 0.2.3 tool registry does not serve it', () => {
  const ctx = fakeContext()
  ctx.tools.getAll = () => [{ name: 'read' }, { name: 'edit' }, { name: 'apply_patch' }]
  delete ctx.tools.schemas
  const rt = {
    ctx,
    selfOf: () => 'bot-1',
    botOf: () => ({ id: 'bot-1', extraDirs: ['/tmp/extra-a'] }),
    roomOf: () => undefined,
    groupOwners: new Map(),
    taskOwners: new Map(),
    teamFolder: () => undefined,
    load: async () => {},
  }
  installExtraFolders(rt)
  const section = ctx.sections.get('bot-extra-folders')
  const textWithout = section.text({ agent: { id: 'bot-1' } })
  assert.doesNotMatch(textWithout, /working_directory/)

  ctx.tools.getAll = () => []
  const textEmpty = section.text({ agent: { id: 'bot-1' } })
  assert.doesNotMatch(textEmpty, /working_directory/)

  ctx.tools.getAll = () => [{ name: 'read' }, { name: 'working_directory' }]
  const textWith = section.text({ agent: { id: 'bot-1' } })
  assert.match(textWith, /working_directory can take this conversation/)
  ctx.dispose()
})

test('prompt and office skills name both document_* and office_* tools', async () => {
  const ctx = fakeContext()
  installPrompt({
    ctx,
    selfOf: id => id,
    botOf: id => (id === 'worker' ? { name: 'Dev' } : undefined),
    roomOf: () => undefined,
    isMain: () => false,
  })
  const rules = ctx.sections.get('bot-team-rules').text({ agent: { id: 'worker' } })
  assert.match(rules, /document_render/)
  assert.match(rules, /office_render/)
  ctx.dispose()

  const provider = officeProvider()
  const [officeSkill] = (await provider.list()).filter(s => s.name === 'office')
  const loaded = await provider.get(officeSkill)
  assert.match(loaded.content, /`document_render`/)
  assert.match(loaded.content, /`document_convert`/)
  assert.match(loaded.content, /`document_recalculate`/)
  assert.match(loaded.content, /`office_render`/)
})

test('lookupExecutableTool honors toolStep on DSH 0.2.3, vault_shell works on 0.2.3, and code-mode admits via getAll without 0.2.2 toolSet API', async (t) => {
  const agent = { id: 'g-b1', session: { id: 'g-b1' } }
  const nativeName = process.platform === 'win32' ? 'pwsh' : 'bash'
  const shellDef = { name: nativeName, from: 'live-shell' }
  const replacedShellDef = { name: nativeName, from: 'replaced-after-step' }
  const readDef = { name: 'read', from: 'live-read' }
  const shadowedDef = { name: 'grep', from: 'shadowed-grep' }
  const nonProgramDef = { name: 'custom_non_program', from: 'custom' }
  const makeToolStep = (defs) => {
    const map = new Map(defs.map(d => [d.name, d]))
    return { declares: def => map.get(def.name) === def }
  }

  // 1. Unit checks for lookupExecutableTool across 0.2.2, 0.2.3 direct (with & without toolStep),
  // 0.2.3 nested PTC (with & without private registered()), and throwing registries.
  const v022 = {
    definitions: () => [shellDef, readDef, shadowedDef],
    executable: (name) => (name === nativeName ? shellDef : name === 'read' ? readDef : undefined),
  }
  assert.equal(lookupExecutableTool(v022, nativeName, { agent }), shellDef)
  assert.equal(lookupExecutableTool(v022, 'grep', { agent }), undefined)

  const v023Direct = {
    getAll: () => [shellDef, readDef, shadowedDef, nonProgramDef],
    get: (name) => (name === nativeName ? shellDef : name === 'read' ? readDef : name === 'custom_non_program' ? nonProgramDef : undefined),
    registered: (name) => (name === 'grep' ? shadowedDef : undefined),
  }
  // Direct call outside a model step (toolStep omitted) resolves live selected root.
  assert.equal(lookupExecutableTool(v023Direct, nativeName, { agent, callId: 'c1', rootCallId: 'c1' }), shellDef)
  assert.equal(lookupExecutableTool(v023Direct, 'grep', { agent, callId: 'c2', rootCallId: 'c2' }), undefined)
  // Direct call inside a model step honors exec.toolStep.declares(live): admitted passes; added/replaced after capture fails closed.
  const stepWithShell = makeToolStep([shellDef, readDef])
  const stepWithoutShell = makeToolStep([readDef])
  const stepWithOldShell = makeToolStep([replacedShellDef])
  assert.equal(lookupExecutableTool(v023Direct, nativeName, { agent, callId: 'c1s', rootCallId: 'c1s', toolStep: stepWithShell }), shellDef)
  assert.equal(lookupExecutableTool(v023Direct, nativeName, { agent, callId: 'c2s', rootCallId: 'c2s', toolStep: stepWithoutShell }), undefined)
  assert.equal(lookupExecutableTool(v023Direct, nativeName, { agent, callId: 'c3s', rootCallId: 'c3s', toolStep: stepWithOldShell }), undefined)
  // Nested PTC call checks private registered() when present and fails closed when absent.
  assert.equal(lookupExecutableTool(v023Direct, 'grep', { agent, callId: 'c3', rootCallId: 'rc1', parent: Symbol('ptc') }), shadowedDef)
  const v023NoRegistered = { getAll: () => [{ name: 'run_code' }], get: () => undefined }
  assert.equal(lookupExecutableTool(v023NoRegistered, nativeName, { agent, callId: 'c4', rootCallId: 'rc1', parent: Symbol('ptc') }), undefined)
  assert.equal(lookupExecutableTool({ get: () => { throw new Error('UNAVAILABLE') } }, nativeName, { agent }), undefined)

  // 2. CodeModeExecutor.prototype.programToolSet when input.toolSet is omitted:
  // - DSH 0.2.2 (`definitions` + `executable`) filters admitted program tools normally.
  const fakeCodeMode022 = { ctx: { tools: v022 }, filterTools: undefined }
  const set022 = CodeModeExecutor.prototype.programToolSet.call(fakeCodeMode022, { agent }, { hybrid: true })
  assert.deepEqual([...set022.view(agent).keys()], [nativeName, 'read'])
  assert.equal(set022.view({ id: 'other' }).size, 0)
  // - DSH 0.2.3 (no `definitions`/`executable`): `getAll(scope)` supplies the admitted
  //   set (it already applies shadowing/restrictions). A PTC root serving only
  //   `run_code` yields an empty program set (run_code is dropped below), never a
  //   TypeError on the removed APIs (#3633).
  const ptcRoot023 = {
    getAll: () => [{ name: 'run_code' }],
    get: (name) => (name === 'run_code' ? { name: 'run_code' } : undefined),
  }
  const fakeCodeMode023 = { ctx: { tools: ptcRoot023 }, filterTools: undefined }
  const set023 = CodeModeExecutor.prototype.programToolSet.call(fakeCodeMode023, { agent }, { hybrid: true })
  assert.equal(set023.view(agent).size, 0)
  // - DSH 0.2.3 with a non-PTC selected root: `getAll()` entries become program
  //   bindings (hybrid mode keeps program tools, drops the rest), no TypeError.
  const rootTool023 = {
    getAll: () => [shellDef, readDef, shadowedDef, nonProgramDef, { name: 'run_code' }, { name: 'wait_for_script' }],
    get: (name) => ({ shellDef, readDef, shadowedDef, nonProgramDef }[name] ?? undefined),
    registered: (name) => (name === 'grep' ? shadowedDef : undefined),
  }
  const fakeCodeModeRoot023 = { ctx: { tools: rootTool023 }, filterTools: undefined }
  const setRoot023 = CodeModeExecutor.prototype.programToolSet.call(fakeCodeModeRoot023, { agent }, { hybrid: true })
  assert.deepEqual([...setRoot023.view(agent).keys()].sort(), [nativeName, 'read', 'grep'].sort())
  // - No enumeration API at all: fail closed with an empty Map.
  const setNone = CodeModeExecutor.prototype.programToolSet.call(
    { ctx: { tools: {} }, filterTools: undefined },
    { agent },
    { hybrid: true },
  )
  assert.equal(setNone.view(agent).size, 0)
  // - Explicit input.toolSet still works regardless of registry shape.
  const explicitSet = CodeModeExecutor.prototype.programToolSet.call(
    fakeCodeMode023,
    { agent, toolSet: { view: () => new Map([[nativeName, shellDef], ['custom_non_program', nonProgramDef]]) } },
    { hybrid: true },
  )
  assert.deepEqual([...explicitSet.view(agent).keys()], [nativeName])

  // 3. End-to-end vault_shell execution on a 0.2.3 registry (no tools.executable), verifying toolStep enforcement.
  const home = mkdtempSync(join(tmpdir(), 'dsb-023-vault-shell-'))
  let shellAvailable = true
  let executedSpec
  const ctx = fakeContext({
    services: {
      shell: {
        resolve: spec => spec,
        execute: async (spec) => {
          executedSpec = spec
          return { result: async () => ({ stdout: { text: 'ok-023' }, stderr: { text: '' }, timedOut: false, exitCode: 0 }) }
        },
      },
      workingDirectory: { ensure: async () => home },
      shellEnv: { collect: () => ({}) },
    },
  })
  ctx.tools = {
    getAll: () => (shellAvailable ? [shellDef] : []),
    get: (name) => (shellAvailable && name === nativeName ? shellDef : undefined),
  }
  const rt = {
    ctx,
    home,
    state: { bots: { b1: { id: 'b1', name: 'Worker' } }, rooms: { r1: { id: 'r1', members: ['b1'] } } },
    teamTools: [],
    groupOwners: new Map([['g-b1', { roomId: 'r1', botId: 'b1' }]]),
    chatOwners: new Map(),
    taskOwners: new Map(),
    selfOf: id => (id === 'g-b1' ? 'b1' : id),
    botOf: id => (id === 'b1' ? { id: 'b1', name: 'Worker' } : undefined),
    roomOf: id => (id === 'r1' ? { id: 'r1', members: ['b1'] } : undefined),
    isMain: () => false,
    isBotSession: () => true,
    isLocalAgentSession: () => false,
    readOnly: () => undefined,
    warn: () => {},
    onLoad: () => {},
    save: async () => {},
  }
  installSecrets(rt)
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const vaultShell = rt.teamTools.find(tool => tool.name === 'vault_shell')
  assert.ok(vaultShell, 'vault_shell tool must be registered')
  const signal = new AbortController().signal
  const okOut = await vaultShell.execute(
    { command: 'echo hi', description: 'Check 0.2.3 vault shell' },
    { agent, callId: 'c-ok', rootCallId: 'c-ok', toolStep: stepWithShell, signal },
  )
  assert.match(okOut, /ok-023/)
  assert.equal(executedSpec.command, 'echo hi')

  // Live shell added after step capture (not in exec.toolStep) must be rejected in the same step.
  await assert.rejects(
    () => vaultShell.execute(
      { command: 'echo late', description: 'Check step snapshot rejection' },
      { agent, callId: 'c-late', rootCallId: 'c-late', toolStep: stepWithoutShell, signal },
    ),
    /The shell is unavailable in this session\./,
  )

  shellAvailable = false
  await assert.rejects(
    () => vaultShell.execute(
      { command: 'echo hi', description: 'Check masked 0.2.3 vault shell' },
      { agent, callId: 'c-no', rootCallId: 'c-no', toolStep: stepWithShell, signal },
    ),
    /The shell is unavailable in this session\./,
  )
})

test('admittedToolEntries enumerates bindings across DSH 0.2.2/0.2.3 and fails closed (#3633)', () => {
  const agent = { id: 'g-ent' }
  const shellDef = { name: 'bash' }
  const readDef = { name: 'read' }
  const shadowedDef = { name: 'grep' }

  // 0.2.2: `definitions` filtered by `executable(name, scope) === tool` identity.
  const v022 = {
    definitions: () => [shellDef, readDef, shadowedDef],
    executable: (name) => (name === 'bash' ? shellDef : name === 'read' ? readDef : undefined),
  }
  assert.deepEqual(admittedToolEntries(v022, agent).map(tool => tool.name), ['bash', 'read'])

  // 0.2.3: no `definitions`/`executable`; `getAll(scope)` is already restriction-applied.
  const v023 = {
    getAll: () => [shellDef, readDef],
    get: (name) => (name === 'bash' ? shellDef : undefined),
  }
  assert.deepEqual(admittedToolEntries(v023, agent).map(tool => tool.name), ['bash', 'read'])

  // Fail-closed shapes: no API, throwing host, non-array payload.
  assert.equal(admittedToolEntries({}, agent), undefined)
  assert.equal(admittedToolEntries(undefined, agent), undefined)
  assert.equal(admittedToolEntries({ getAll: () => { throw new Error('PTC_NO_ROOT') } }, agent), undefined)
  assert.equal(admittedToolEntries({ getAll: () => ({}) }, agent), undefined)
  assert.equal(admittedToolEntries({ definitions: () => { throw new Error('BOOM') }, executable: () => shellDef }, agent), undefined)
})

test('INVALID_TOOL_ARGUMENTS aligns with MALFORMED_RESPONSE in diagnostics and dsh-adapter transient retry', async (t) => {
  assert.equal(knownFailure('INVALID_TOOL_ARGUMENTS'), knownFailure('MALFORMED_RESPONSE'))
  assert.ok(knownFailure('INVALID_TOOL_ARGUMENTS'))

  const home = mkdtempSync(join(tmpdir(), 'dsb-023-transient-'))
  const followups = []
  const agent = {
    id: 'sess-child',
    status: 'idle',
    session: { id: 'sess-child', snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: {},
    followup: (msg, opts) => followups.push({ msg, opts }),
    cancel: () => {},
  }
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    sessionController: { capabilities: {} },
    sessions: { async flush() {} },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') return { get: id => (id === agent.id ? agent : undefined), list: () => [agent] }
      return undefined
    },
  }
  const rt = {
    ctx,
    home,
    readOnly: () => undefined,
    warn: () => {},
    coordinationTransientRetryBackoffMs: 5,
    resolveAgent: async id => (id === agent.id ? agent : undefined),
    botOf: id => (id === 'botB' ? { id: 'botB', name: 'Builder' } : undefined),
  }
  installCoordDb(rt)
  installAdapter(rt)
  t.after(() => {
    while (cleanups.length > 0) cleanups.pop()()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const { work } = rt.coordDb.createWork({
    botId: 'botB',
    kind: 'task',
    sessionId: 'sess-child',
    priority: 'interactive',
  })
  rt.coordDb.receiveMessage({
    workId: work.workId,
    kind: 'request',
    bodyPreview: 'Do work',
    payload: { text: 'Do work' },
    wake: true,
  })
  await rt.kickScheduler({ workId: work.workId })
  assert.equal(followups.length, 1)
  rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
  rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: followups[0].msg.source })
  rt.notifyTurnLifecycle({
    type: 'turn/failed',
    sessionId: 'sess-child',
    turn: 1,
    reasonKind: 'error',
    failure: { code: 'INVALID_TOOL_ARGUMENTS', message: 'Invalid JSON arguments' },
    text: '',
    hadUserMessage: true,
    toolCount: 0,
  })
  const paused = rt.coordDb.getWork(work.workId)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pauseReason, 'transient_failure_retry')
  const deadline = Date.now() + 1500
  while (Date.now() < deadline && followups.length < 2) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(followups.length, 2, 'INVALID_TOOL_ARGUMENTS should trigger a transient retry wakeup in dsh-adapter')
})

test('#3633 P1a code-mode apply() mounts through setRoot on DSH 0.2.3 and serves the 0.2.2 executor surface', async t => {
  const bashDef = { name: 'bash', description: 'shell', parameters: {} }
  const readDef = { name: 'read', description: 'read files', parameters: {} }
  const mcpDef = { name: 'mcp__github__latest_ci', description: 'ci status', parameters: {} }
  const registrations = [bashDef, readDef, mcpDef]
  const toolsService = fakeToolsService023(registrations)
  const sections = []
  const ctx = fakeContext()
  ctx.tools = toolsService
  ctx.systemPrompt = {
    getSectionOrder: () => 5000,
    section(section) {
      sections.push(section)
      return () => {}
    },
  }
  t.after(async () => { await ctx.dispose() })

  // The mount must not throw on a host without setExecutor — before the fix it
  // died right here with `ctx.tools.setExecutor is not a function` (#3633 P1).
  const executor = applyCodeMode(ctx, { mode: 'hybrid' }, {})
  t.after(() => executor.disposeSync?.())
  assert.ok(executor.rootRegistry instanceof CodeModeToolRegistry, 'apply must expose the root facade for bindings')
  assert.equal(toolsService.root, executor.rootRegistry, 'setRoot received the code-mode facade')

  // The facade received the scope-visible registrations as an inclusion, exactly
  // like DSH 0.2.3 hands them to PtcToolRegistry.
  assert.equal(typeof toolsService.included, 'function', 'include() returned a disposer')

  const agent = { id: 'scope-a', session: { id: 'scope-a' } }
  // Entries: the program pair plus direct registrations; folded mcp tools are
  // bindings-only in hybrid mode, exactly as the 0.2.2 executor's describe().
  const entryNames = toolsService.getAll(agent).map(definition => definition.name)
  assert.deepEqual(entryNames, ['run_code', 'wait_for_script', 'bash', 'read'])
  // Identity stability: repeated lookups return the same objects so ToolStep pinning holds.
  assert.equal(toolsService.get('bash', agent), bashDef)
  assert.equal(toolsService.get('bash', agent), toolsService.get('bash', agent))
  assert.equal(toolsService.get('run_code', agent), executor.runCodeTool)
  assert.equal(toolsService.get('mcp__github__latest_ci', agent), undefined, 'folded mcp tool is not directly callable in hybrid')

  // Bindings enumerate the registrations themselves (never the direct-call surface).
  const bindings = executor.rootRegistry.bindings(agent)
  assert.deepEqual(bindings.map(definition => definition.name), ['bash', 'read', 'mcp__github__latest_ci'])
  assert.equal(bindings.includes(mcpDef), true)

  // Upstream parity: a model step pins its bindings on first query, so its SDK
  // declarations and program calls cannot drift apart mid-step.
  const step = { agent }
  const firstPin = executor.rootRegistry.bindings(agent, step)
  registrations.push({ name: 'late_tool', description: 'added mid-step', parameters: {} })
  const secondPin = executor.rootRegistry.bindings(agent, step)
  assert.equal(secondPin, firstPin, 'the same step reuses its pinned bindings')
  assert.equal(firstPin.some(definition => definition.name === 'late_tool'), false)
  assert.equal(executor.rootRegistry.bindings(agent).some(definition => definition.name === 'late_tool'), true, 'step-less queries stay live')

  // programToolSet without input.toolSet must enumerate through the facade bindings
  // on 0.2.3 — a getAll()-based approximation would have dropped mcp bindings.
  const set = executor.programToolSet({ agent }, { mode: 'hybrid' })
  assert.deepEqual([...set.view(agent).keys()].sort(), ['bash', 'mcp__github__latest_ci', 'read'].sort())

  // The SDK guidance section mounted and documents program bindings for the scope.
  const sdk = sections.find(section => section.name === 'tools:code-mode')
  assert.ok(sdk, 'tools:code-mode section must mount on 0.2.3')
  const text = sdk.text({ scope: agent })
  assert.match(text, /bash/)
  assert.match(text, /mcp/)
})

test('#3633 P1a script mode resolves only TOP_LEVEL entries while bindings carry the raw definitions on DSH 0.2.3', async t => {
  const readDef = {
    name: 'read',
    description: 'read files',
    parameters: {},
    execute: async () => 'file-contents',
  }
  const bashDef = {
    name: 'bash',
    description: 'shell',
    parameters: {},
    execute: async () => 'shell-out',
  }
  const showViewDef = {
    name: 'show_view',
    description: 'draw a view',
    parameters: {},
    execute: async () => 'view-shown',
  }
  const toolsService = fakeToolsService023([readDef, bashDef, showViewDef])
  const ctx = fakeContext()
  ctx.tools = toolsService
  ctx.systemPrompt = { getSectionOrder: () => 5000, section: () => () => {} }
  t.after(async () => { await ctx.dispose() })

  const executor = applyCodeMode(ctx, { mode: 'script', strictScriptDirectCalls: true }, {})
  t.after(() => executor.disposeSync?.())
  const agent = { id: 'scope-s', session: { id: 'scope-s' } }

  // Entries carry only the program pair plus TOP_LEVEL tools (show_view); the
  // resolution of every other name is empty so a model-direct call fails as
  // UNKNOWN_TOOL — matching both the 0.2.2 declared surface and upstream's
  // PtcToolRegistry, where bindings are never entries.
  const entryNames = toolsService.getAll(agent).map(definition => definition.name)
  assert.deepEqual(entryNames, ['run_code', 'wait_for_script', 'show_view'])
  assert.equal(toolsService.get('read', agent), undefined, 'non-top-level tools do not resolve directly in script mode')
  assert.equal(toolsService.get('bash', agent), undefined, 'shell is a program binding in script mode, not an entry')
  assert.equal(toolsService.get('show_view', agent), showViewDef, 'TOP_LEVEL tools resolve identity-stable')
  assert.equal(toolsService.get('run_code', agent), executor.runCodeTool)

  // Program bindings expose the raw definitions themselves, so scripts pin and
  // execute the exact objects the tools service handed out.
  const bindings = executor.rootRegistry.bindings(agent)
  assert.equal(bindings.includes(readDef), true)
  assert.equal(bindings.includes(bashDef), true)
  const programView = executor.programToolSet({ agent }, { mode: 'script' })
  assert.equal(programView.view(agent).get('read'), readDef, 'script bindings resolve the original definition')
  assert.equal(programView.view(agent).get('bash'), bashDef)
})

test('#3633 P1b admittedToolEntries honors an explicit toolSet as the authoritative admission boundary', () => {
  const agent = { id: 'g-adm' }
  const bashDef = { name: 'bash' }
  const readDef = { name: 'read' }
  const plugDef = { name: 'plugx_alpha' }

  // DSH 0.2.2 shape: the service offers every registration, but the step admission
  // excludes `read` — the enumeration must not re-admit it through definitions().
  const v022 = {
    definitions: () => [bashDef, readDef, plugDef],
    executable: () => bashDef,
  }
  const narrowedSet = { view: () => new Map([['bash', bashDef], ['plugx_alpha', plugDef]]) }
  assert.deepEqual(
    admittedToolEntries(v022, agent, narrowedSet).map(tool => tool.name),
    ['bash', 'plugx_alpha'],
    'the step view is the enumeration source even when wider definitions exist',
  )
  // Without an explicit toolSet the legacy host enumeration still applies.
  assert.deepEqual(admittedToolEntries(v022, agent).map(tool => tool.name), ['bash'])

  // DSH 0.2.3 shape: same boundary discipline — the step view wins over getAll().
  const v023 = {
    getAll: () => [bashDef, readDef, plugDef],
    get: name => (name === 'bash' ? bashDef : undefined),
  }
  assert.deepEqual(
    admittedToolEntries(v023, agent, narrowedSet).map(tool => tool.name),
    ['bash', 'plugx_alpha'],
  )
  assert.deepEqual(
    admittedToolEntries(v023, agent).map(tool => tool.name),
    ['bash', 'read', 'plugx_alpha'],
    'without a step the root entries enumerate normally',
  )

  // Fail-closed shapes: a missing or throwing view never falls back to the wider set.
  assert.equal(admittedToolEntries(v022, agent, {}), undefined)
  assert.equal(admittedToolEntries(v022, agent, { view: () => undefined }), undefined)
  assert.equal(admittedToolEntries(v022, agent, { view: () => { throw new Error('UNAVAILABLE') } }), undefined)
})

test('#3633 P1b/P2 ds_bot_connector_scope preserves the step admission boundary on 0.2.2 and filters 0.2.3 toolStep declarations', async t => {
  const { createRuntime } = await import('../index.js')
  const { writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'dsb-023-connector-scope-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 } },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    revision: 1,
  }))
  const bashDef = { name: 'bash', description: 'shell', parameters: {} }
  const readDef = { name: 'read', description: 'read files', parameters: {} }
  const plugDef = { name: 'plugx_alpha', description: 'plugin tool', parameters: {} }
  const variableProviders = new Map()
  const ctx = fakeContext({ services: {} })
  // Capture prompt-variable providers; fakeContext's systemPrompt only knows sections.
  ctx.systemPrompt.variable = (name, provider) => {
    variableProviders.set(name, provider)
    return () => {}
  }
  ctx.sessionTitle = { rename: async () => {} }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await rt.load()
  const provider = variableProviders.get('ds_bot_connector_scope')
  assert.ok(provider, 'the connector-scope prompt variable must be registered')
  rt.connectorOffFor = botId => (botId === 'chief' ? ['plugx_'] : [])
  const scope = { session: { id: 'chief' } }

  // 0.2.2 shape: the step admission excludes `read`; before the fix the hook
  // dropped the explicit toolSet and re-admitted it through definitions().
  ctx.tools.definitions = () => [bashDef, readDef, plugDef]
  ctx.tools.executable = () => undefined
  ctx.tools.getAll = undefined
  delete ctx.tools.getAll
  const narrowedView = new Map([['bash', bashDef], ['read', readDef], ['plugx_alpha', plugDef]])
  narrowedView.delete('read')
  const originalToolSet = { dispose() {}, view: () => narrowedView }
  const context022 = { scope, agent: scope, toolSet: originalToolSet }
  provider(context022)
  assert.notEqual(context022.toolSet, originalToolSet, 'a filtered toolSet replaces the original')
  const filteredNames = [...context022.toolSet.view(scope).keys()]
  assert.deepEqual(filteredNames, ['bash'], 'step-excluded read stays excluded, connector tool filtered')
  // A second provider pass over the same assembly context restores then refilters cleanly.
  provider(context022)
  assert.deepEqual([...context022.toolSet.view(scope).keys()], ['bash'])

  // 0.2.3 shape: no definitions/executable; the assembly carries a toolStep whose
  // declarations must lose connector tools while everything else stays byte-identical.
  delete ctx.tools.definitions
  delete ctx.tools.executable
  ctx.tools.getAll = () => [bashDef, readDef, plugDef]
  const originalStep = {
    agent: scope,
    declarations: Object.freeze([bashDef, plugDef]),
    declares(definition) {
      return (definition === bashDef || definition === plugDef)
    },
  }
  const context023 = { scope, agent: scope, toolStep: originalStep }
  provider(context023)
  assert.notEqual(context023.toolStep, originalStep, 'a filtered toolStep replaces the original')
  assert.deepEqual(context023.toolStep.declarations.map(definition => definition.name), ['bash'])
  assert.equal(context023.toolStep.agent, scope, 'the filtered step keeps the host agent identity check working')
  assert.equal(context023.toolStep.declares(bashDef), true)
  assert.equal(context023.toolStep.declares(plugDef), false, 'the connector tool no longer declares')
  assert.equal(context023.toolStep.declares(readDef), false)
  // Re-entrant provider passes restore the original step before refiltering.
  provider(context023)
  assert.deepEqual(context023.toolStep.declarations.map(definition => definition.name), ['bash'])

  // A Bot with no disabled connectors never rewrites the admission objects.
  rt.connectorOffFor = () => []
  const plainSet = { dispose() {}, view: () => new Map([['bash', bashDef]]) }
  const plainContext = { scope, agent: scope, toolSet: plainSet }
  provider(plainContext)
  assert.equal(plainContext.toolSet, plainSet)
})
