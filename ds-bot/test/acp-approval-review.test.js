import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { externalActionHasExplicitAbsoluteTarget, externalAgentStructuredPayload, reviewApproval } from '../src/host/approval-review.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { install } from '../src/host/local-agents/index.js'
import { review } from './approval-v2-helpers.js'

const fixture = name => fileURLToPath(new URL('./fixtures/' + name, import.meta.url))
const workspaceDir = resolve(fileURLToPath(new URL('.', import.meta.url)))
const outsideAbsolutePath = process.platform === 'win32'
  ? 'C:\\external-outside\\note.txt'
  : '/tmp/dsbot-acp-outside/note.txt'
const outsideSecondPath = process.platform === 'win32'
  ? 'C:\\external-outside\\renamed.txt'
  : '/tmp/dsbot-acp-outside/renamed.txt'
const outsideThirdPath = process.platform === 'win32'
  ? 'C:\\external-outside\\third.txt'
  : '/tmp/dsbot-acp-outside/third.txt'
const traversalPath = process.platform === 'win32'
  ? 'C:\\external-outside\\..\\Windows\\win.ini'
  : '/tmp/dsbot-acp-outside/../etc/passwd'

function acpEvidence(toolCall, cwd, opts = {}) {
  const { action = 'Edit file', detail = 'display detail' } = opts
  const runtime = Object.hasOwn(opts, 'runtime') ? opts.runtime : 'acp'
  return {
    kind: 'external-agent',
    ...(runtime === undefined ? {} : { runtime }),
    cwd,
    action: {
      action,
      detail,
      evidence: JSON.stringify(toolCall),
    },
  }
}

function directReviewer() {
  const inputs = []
  const agent = { session: { id: 's', header: {} } }
  return {
    inputs,
    state: { prefs: { approvalModel: 'mock/reviewer' } },
    resolveAgent: async () => agent,
    defaultBotModel: async () => 'mock/default',
    async *eventsBackwards() {},
    ctx: {
      llm: {
        resolveModelInfo: async () => ({}),
        listConfigurableProviders: () => [{ provider: 'mock', declared: true, defaultBaseURL: 'http://127.0.0.1:8899/v1' }],
        async *stream(args) {
          inputs.push(JSON.parse(args.messages[0].content[0].text))
          yield { type: 'text-delta', index: 0, text: review({ risk: 'low', auth: 'unknown', outcome: 'allow', rationale: 'Safe file operation.' }) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    },
  }
}

function setupBridge(t) {
  let adapter
  const evidence = []
  const rt = {
    state: { bots: { b: { model: 'local-acp-fake/default' } } },
    ctx: {
      llm: {
        listProviders: () => [],
        registerAdapter(routes, value) { adapter = value; return Object.assign(() => {}, { replace() {} }) },
      },
      effect() {},
      get(name) { return name === 'llm' ? this.llm : {} },
    },
    requestActionApproval: async (_req, value) => { evidence.push(value); return 'rejected' },
  }
  install(rt)
  t.after(() => { adapter.live.clear(); return adapter.dispose() })
  adapter.deps.presetFor = () => 'workspace-write'
  adapter.deps.reviewFor = () => true
  return { adapter, rt, evidence }
}

async function bridgePermission(adapter, event, sessionId = 's', runtime = 'acp') {
  const live = {
    sessionId,
    spec: runtime === undefined ? undefined : { kind: runtime },
    pending: new Map(),
    engineSession: { dead: false },
    events: [event],
    state: 'running',
  }
  live.next = async () => live.events.shift()
  adapter.live.set(sessionId, live)
  let call
  for await (const chunk of adapter.drain(live, { signal: new AbortController().signal })) {
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') call = chunk.block
  }
  return { call, live }
}

test('ACP end-to-end: edit preserves cwd for execute; after execute wipes cwd, explicit-target edit still passes review without faking cwd', async t => {
  const { adapter, rt, evidence } = setupBridge(t)
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP', command: process.execPath, args: [fixture('fake-acp.mjs')] }, { findExecutable: value => value })
  t.after(() => engine.close())
  const session = await engine.open('s', { cwd: workspaceDir })
  const agent = { session: { id: 's', header: {} } }

  // 1. An edit tool_call inside the workspace must NOT clear session.cwd.
  engine.onNotice('session/update', {
    sessionId: session.acpSessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'edit-in-ws',
      kind: 'edit',
      status: 'completed',
      locations: [{ path: resolve(workspaceDir, 'app.js') }],
      rawInput: { Path: resolve(workspaceDir, 'app.js'), Target: 'a', Replacement: 'b' },
    },
  })
  assert.equal((await session.next()).type, 'activity')

  // 2. Subsequent execute permission request still carries workspaceDir and passes reviewApproval.
  const exec1Promise = engine.onRequest('session/request_permission', {
    sessionId: session.acpSessionId,
    toolCall: { toolCallId: 'exec-1', title: 'Run npm test', kind: 'execute', rawInput: { CommandLine: 'npm test' } },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  })
  const exec1Event = await session.next()
  assert.equal(exec1Event.cwd, workspaceDir)
  const { call: exec1Call } = await bridgePermission(adapter, exec1Event)
  await rt.localAgentTools[0].execute(JSON.parse(exec1Call.arguments), { agent, callId: exec1Call.id, name: exec1Call.name })
  const review1 = directReviewer()
  const verdict1 = await reviewApproval(review1, {
    request: { toolName: exec1Call.name },
    owner: { sessionId: 's', ownerSessionId: 's' },
    evidence: evidence[0],
    signal: new AbortController().signal,
    onModel() {},
  })
  assert.equal(verdict1.decision, 'allow')
  assert.equal(review1.inputs[0].action.cwd, workspaceDir)

  // Allow exec-1 -> session.cwd is now cleared (fail-closed for future shell commands).
  exec1Event.reply('allow')
  await exec1Promise

  // 3. A second execute permission after exec-1 has cwd=undefined and fails closed with target-unknown.
  const exec2Promise = engine.onRequest('session/request_permission', {
    sessionId: session.acpSessionId,
    toolCall: { toolCallId: 'exec-2', title: 'Run rm -rf ./tmp', kind: 'execute', rawInput: { CommandLine: 'rm -rf ./tmp' } },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  })
  const exec2Event = await session.next()
  assert.equal(exec2Event.cwd, undefined)
  const { call: exec2Call } = await bridgePermission(adapter, exec2Event)
  await rt.localAgentTools[0].execute(JSON.parse(exec2Call.arguments), { agent, callId: exec2Call.id, name: exec2Call.name })
  const review2 = directReviewer()
  await assert.rejects(
    reviewApproval(review2, {
      request: { toolName: exec2Call.name },
      owner: { sessionId: 's', ownerSessionId: 's' },
      evidence: evidence[1],
      signal: new AbortController().signal,
      onModel() {},
    }),
    err => err?.code === 'target-unknown',
  )
  assert.equal(review2.inputs.length, 0)
  exec2Event.reply('deny')
  await exec2Promise

  // 4. Even with session.cwd === undefined, an ACP edit with an explicit absolute path passes preflight without faking cwd.
  const editPromise = engine.onRequest('session/request_permission', {
    sessionId: session.acpSessionId,
    toolCall: {
      toolCallId: 'edit-outside',
      title: `Edit ${outsideAbsolutePath}`,
      kind: 'edit',
      locations: [{ path: outsideAbsolutePath }],
      rawInput: {
        Path: outsideAbsolutePath,
        Edits: [{ Target: 'const a = 1', Replacement: 'const a = 2' }],
      },
    },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  })
  const editEvent = await session.next()
  assert.equal(editEvent.cwd, undefined)
  const { call: editCall } = await bridgePermission(adapter, editEvent)
  await rt.localAgentTools[0].execute(JSON.parse(editCall.arguments), { agent, callId: editCall.id, name: editCall.name })
  assert.equal(evidence[2].runtime, 'acp', 'adapter must stamp host-trusted runtime onto approvalEvidence')
  const review3 = directReviewer()
  const verdict3 = await reviewApproval(review3, {
    request: { toolName: editCall.name },
    owner: { sessionId: 's', ownerSessionId: 's' },
    evidence: evidence[2],
    signal: new AbortController().signal,
    onModel() {},
  })
  assert.equal(verdict3.decision, 'allow')
  assert.equal(review3.inputs.length, 1)
  assert.equal(review3.inputs[0].action.kind, 'external-agent')
  assert.equal('cwd' in review3.inputs[0].action, false, 'must never fake cwd when runtime cwd is unknown')
  assert.equal(review3.inputs[0].action.action.request.toolCallId, 'edit-outside')
  editEvent.reply('deny')
  await editPromise
})

test('ACP edit/delete/move with explicit absolute targets (including realistic Antigravity tools) pass reviewApproval without cwd', async () => {
  const cases = [
    ['Antigravity write_to_file', {
      toolCallId: 'ag1',
      name: 'write_to_file',
      kind: 'edit',
      locations: [{ path: outsideAbsolutePath }],
      rawInput: {
        TargetFile: outsideAbsolutePath,
        CodeContent: 'export const ok = true\n',
        Overwrite: true,
        EmptyFile: false,
        Description: 'Create output module',
        Complexity: 1,
      },
    }],
    ['Antigravity write_file', {
      toolCallId: 'ag2',
      name: 'write_file',
      kind: 'edit',
      locations: [{ path: outsideAbsolutePath }],
      rawInput: { Path: outsideAbsolutePath, Content: 'hello', Overwrite: true, Append: false },
    }],
    ['Antigravity edit_file single target', {
      toolCallId: 'ag3',
      name: 'edit_file',
      kind: 'edit',
      locations: [{ path: outsideAbsolutePath }],
      rawInput: { Path: outsideAbsolutePath, Target: './relative-snippet', Replacement: 'new' },
    }],
    ['Antigravity edit_file multi edits', {
      toolCallId: 'ag4',
      name: 'edit_file',
      kind: 'edit',
      locations: [{ path: outsideAbsolutePath }],
      rawInput: {
        Path: outsideAbsolutePath,
        Edits: [
          { Target: 'old 1', Replacement: 'new 1' },
          { Target: 'old 2', Replacement: 'new 2' },
        ],
      },
    }],
    ['Antigravity replace_file_content', {
      toolCallId: 'ag5',
      name: 'replace_file_content',
      kind: 'edit',
      locations: [{ path: outsideAbsolutePath, startLine: 10, endLine: 15 }],
      rawInput: {
        TargetFile: outsideAbsolutePath,
        StartLine: 10,
        EndLine: 15,
        TargetContent: 'old',
        ReplacementContent: 'new',
        AllowMultiple: false,
        Instruction: 'Update line',
        Description: 'Update target line',
        Complexity: 2,
      },
    }],
    ['Antigravity multi_replace_file_content', {
      toolCallId: 'ag6',
      name: 'multi_replace_file_content',
      kind: 'edit',
      locations: [{ path: outsideAbsolutePath }],
      rawInput: {
        TargetFile: outsideAbsolutePath,
        Instruction: 'Update two blocks',
        Description: 'Batch replace',
        Complexity: 3,
        ReplacementChunks: [
          { StartLine: 1, EndLine: 3, TargetContent: 'a', ReplacementContent: 'b', AllowMultiple: false },
          { StartLine: 10, EndLine: 12, TargetContent: 'c', ReplacementContent: 'd', AllowMultiple: true },
        ],
      },
    }],
    ['TargetFile input without locations', { toolCallId: 'c3', kind: 'edit', rawInput: { TargetFile: outsideAbsolutePath, CodeContent: 'ok' } }],
    ['file_path input with numeric from/to line range', { toolCallId: 'c4', kind: 'edit', rawInput: { file_path: outsideAbsolutePath, from: 10, to: 20, replacement: 'ok' } }],
    ['ACP spec locations + diff content without rawInput', { toolCallId: 'c5', kind: 'edit', locations: [{ path: outsideAbsolutePath }], content: [{ type: 'diff', path: outsideAbsolutePath, oldText: 'a', newText: 'b' }] }],
    ['delete single path', { toolCallId: 'c6', kind: 'delete', locations: [{ path: outsideAbsolutePath }], rawInput: { path: outsideAbsolutePath } }],
    ['delete paths array', { toolCallId: 'c7', kind: 'delete', rawInput: { paths: [outsideAbsolutePath, outsideSecondPath] } }],
    ['move with locations and source/destination', { toolCallId: 'c8', kind: 'move', locations: [{ path: outsideAbsolutePath }, { path: outsideSecondPath }], rawInput: { source: outsideAbsolutePath, destination: outsideSecondPath } }],
    ['move with from/to in rawInput only', { toolCallId: 'c9', kind: 'move', rawInput: { from: outsideAbsolutePath, to: outsideSecondPath } }],
  ]

  for (const [label, toolCall] of cases) {
    for (const cwdValue of [undefined, '']) {
      const rt = directReviewer()
      const decision = await reviewApproval(rt, {
        request: { toolName: 'approve_agent_action' },
        owner: { sessionId: 's', ownerSessionId: 's' },
        evidence: acpEvidence(toolCall, cwdValue),
        signal: new AbortController().signal,
        onModel() {},
      })
      assert.equal(decision.decision, 'allow', `${label} (cwd=${JSON.stringify(cwdValue)}) must pass preflight`)
      assert.equal(rt.inputs.length, 1, `${label} must invoke review model once`)
      assert.equal('cwd' in rt.inputs[0].action, false, `${label} must not fake cwd`)
    }
  }
})

test('ACP fail-closed: closed-world keys, move roles, cross-source consistency, and smuggled targets stay target-unknown', async () => {
  const cases = [
    ['execute with absolute locations and rawInput.path', { toolCallId: 'x1', kind: 'execute', locations: [{ path: outsideAbsolutePath }], rawInput: { command: `cat ${outsideAbsolutePath}`, path: outsideAbsolutePath } }],
    ['other with absolute path', { toolCallId: 'x2', kind: 'other', locations: [{ path: outsideAbsolutePath }], rawInput: { path: outsideAbsolutePath } }],
    ['read with absolute path', { toolCallId: 'x3', kind: 'read', locations: [{ path: outsideAbsolutePath }], rawInput: { path: outsideAbsolutePath } }],
    ['missing kind', { toolCallId: 'x4', locations: [{ path: outsideAbsolutePath }], rawInput: { path: outsideAbsolutePath } }],
    ['missing toolCallId', { kind: 'edit', locations: [{ path: outsideAbsolutePath }], rawInput: { path: outsideAbsolutePath } }],
    ['relative location path', { toolCallId: 'x5', kind: 'edit', locations: [{ path: 'src/app.js' }], rawInput: { content: 'x' } }],
    ['dot-relative rawInput path', { toolCallId: 'x6', kind: 'edit', rawInput: { Path: './app.js', Content: 'x' } }],
    ['tilde rawInput path', { toolCallId: 'x7', kind: 'edit', rawInput: { file_path: '~/app.js', content: 'x' } }],
    ['traversal path', { toolCallId: 'x8', kind: 'edit', locations: [{ path: traversalPath }], rawInput: { Path: traversalPath } }],
    ['NUL byte in path', { toolCallId: 'x9', kind: 'edit', rawInput: { Path: `${outsideAbsolutePath}\0evil`, Content: 'x' } }],
    ['whitespace padded path', { toolCallId: 'x10', kind: 'edit', rawInput: { Path: ` ${outsideAbsolutePath}`, Content: 'x' } }],
    ['missing path completely', { toolCallId: 'x11', kind: 'edit', locations: [], rawInput: { Content: 'no path' } }],
    ['absolute location contradicted by relative rawInput.file_path', { toolCallId: 'x12', kind: 'edit', locations: [{ path: outsideAbsolutePath }], rawInput: { file_path: 'relative/other.js', content: 'x' } }],
    ['absolute location contradicted by relative rawInput.paths item', { toolCallId: 'x13', kind: 'delete', locations: [{ path: outsideAbsolutePath }], rawInput: { paths: [outsideAbsolutePath, 'rel.txt'] } }],
    ['absolute location contradicted by empty rawInput.paths', { toolCallId: 'x14', kind: 'delete', locations: [{ path: outsideAbsolutePath }], rawInput: { paths: [] } }],
    ['absolute location contradicted by relative nested Edits item', { toolCallId: 'x15', kind: 'edit', locations: [{ path: outsideAbsolutePath }], rawInput: { Path: outsideAbsolutePath, Edits: [{ path: 'rel.txt', Target: 'a', Replacement: 'b' }] } }],
    ['absolute location contradicted by relative diff content path', { toolCallId: 'x16', kind: 'edit', locations: [{ path: outsideAbsolutePath }], content: [{ type: 'diff', path: 'rel.txt', newText: 'x' }] }],
    ['terminal content embedded in edit', { toolCallId: 'x17', kind: 'edit', locations: [{ path: outsideAbsolutePath }], content: [{ type: 'terminal', terminalId: 't1' }] }],
    ['shell command smuggled in edit rawInput', { toolCallId: 'x18', kind: 'edit', locations: [{ path: outsideAbsolutePath }], rawInput: { Path: outsideAbsolutePath, command: 'rm -rf .' } }],
    ['freeform patch smuggled in edit rawInput', { toolCallId: 'x19', kind: 'edit', locations: [{ path: outsideAbsolutePath }], rawInput: { Path: outsideAbsolutePath, patch: '*** Update File: rel.js\n' } }],
    ['relative directory in rawInput', { toolCallId: 'x20', kind: 'edit', locations: [{ path: outsideAbsolutePath }], rawInput: { Path: outsideAbsolutePath, directory: './sub' } }],
    ['non-object string rawInput', { toolCallId: 'x21', kind: 'edit', locations: [{ path: outsideAbsolutePath }], rawInput: '*** Update File: rel.js' }],
    // Closed-world key allowlist rejections (B-01)
    ['unrecognized secondaryTarget key in rawInput', { toolCallId: 'cw1', kind: 'edit', rawInput: { TargetFile: outsideAbsolutePath, CodeContent: 'x', secondaryTarget: 'rel/file.txt' } }],
    ['unrecognized nested object key in rawInput', { toolCallId: 'cw2', kind: 'edit', rawInput: { TargetFile: outsideAbsolutePath, CodeContent: 'x', extra: { path: 'rel.txt' } } }],
    ['spoofed cwd key in rawInput', { toolCallId: 'cw3', kind: 'edit', rawInput: { TargetFile: outsideAbsolutePath, CodeContent: 'x', cwd: '/forged' } }],
    ['non-primitive object value in allowlisted content key', { toolCallId: 'cw4', kind: 'edit', rawInput: { TargetFile: outsideAbsolutePath, Content: { path: 'rel.txt' } } }],
    ['unrecognized key inside nested ReplacementChunks', { toolCallId: 'cw5', kind: 'edit', rawInput: { TargetFile: outsideAbsolutePath, ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b', secretPath: 'rel.txt' }] } }],
    ['string from/to on edit rejected (must be numeric line number)', { toolCallId: 'cw6', kind: 'edit', rawInput: { file_path: outsideAbsolutePath, from: 'rel.txt', to: 20, replacement: 'ok' } }],
    ['unknown key on locations item', { toolCallId: 'cw7', kind: 'edit', locations: [{ path: outsideAbsolutePath, extra: 'rel.txt' }], rawInput: { Path: outsideAbsolutePath, Content: 'x' } }],
    ['unexpected content item type', { toolCallId: 'cw8', kind: 'edit', locations: [{ path: outsideAbsolutePath }], content: [{ type: 'resource', uri: 'file:///etc/passwd' }], rawInput: { Path: outsideAbsolutePath, Content: 'x' } }],
    ['unsafe shell tool name masquerading as edit', { toolCallId: 'cw9', name: 'run_command', kind: 'edit', locations: [{ path: outsideAbsolutePath }], rawInput: { Path: outsideAbsolutePath, Content: 'x' } }],
    ['cross-source mismatch: locations path not in rawInput targets', { toolCallId: 'cw10', kind: 'edit', locations: [{ path: outsideSecondPath }], rawInput: { Path: outsideAbsolutePath, Content: 'x' } }],
    ['cross-source mismatch: diff content path not in rawInput targets', { toolCallId: 'cw11', kind: 'edit', content: [{ type: 'diff', path: outsideSecondPath, newText: 'x' }], rawInput: { Path: outsideAbsolutePath, Content: 'x' } }],
    ['cross-source mismatch: rawInput vs args disagree', { toolCallId: 'cw12', kind: 'edit', rawInput: { Path: outsideAbsolutePath, Content: 'x' }, args: { Path: outsideSecondPath, Content: 'x' } }],
    ['non-empty rawInput without target path cannot fall back to locations', { toolCallId: 'cw13', kind: 'edit', locations: [{ path: outsideAbsolutePath }], rawInput: { Content: 'x' } }],
    // Move role validation (B-02)
    ['move with only one target (missing destination)', { toolCallId: 'x22', kind: 'move', locations: [{ path: outsideAbsolutePath }], rawInput: { source: outsideAbsolutePath } }],
    ['move with duplicate source/destination', { toolCallId: 'x23', kind: 'move', locations: [{ path: outsideAbsolutePath }, { path: outsideAbsolutePath }], rawInput: { source: outsideAbsolutePath, destination: outsideAbsolutePath } }],
    ['move with relative destination', { toolCallId: 'x24', kind: 'move', locations: [{ path: outsideAbsolutePath }], rawInput: { source: outsideAbsolutePath, destination: 'rel/dest.txt' } }],
    ['move with relative to', { toolCallId: 'x25', kind: 'move', rawInput: { from: outsideAbsolutePath, to: 'rel/dest.txt' } }],
    ['move with two paths ONLY in locations (no structured source/dest)', { toolCallId: 'mv1', kind: 'move', locations: [{ path: outsideAbsolutePath }, { path: outsideSecondPath }] }],
    ['move with conflicting sources (from vs old_path disagree)', { toolCallId: 'mv2', kind: 'move', rawInput: { from: outsideAbsolutePath, old_path: outsideThirdPath, to: outsideSecondPath } }],
    ['move with conflicting destinations (to vs destination disagree)', { toolCallId: 'mv3', kind: 'move', rawInput: { from: outsideAbsolutePath, to: outsideSecondPath, destination: outsideThirdPath } }],
    ['move missing destination (two files in paths, no to/destination)', { toolCallId: 'mv4', kind: 'move', rawInput: { paths: [outsideAbsolutePath, outsideSecondPath] } }],
    ['move with locations containing a third unrelated path', { toolCallId: 'mv5', kind: 'move', locations: [{ path: outsideAbsolutePath }, { path: outsideSecondPath }, { path: outsideThirdPath }], rawInput: { from: outsideAbsolutePath, to: outsideSecondPath } }],
  ]

  for (const [label, toolCall] of cases) {
    const rt = directReviewer()
    await assert.rejects(
      reviewApproval(rt, {
        request: { toolName: 'approve_agent_action' },
        owner: { sessionId: 's', ownerSessionId: 's' },
        evidence: acpEvidence(toolCall, undefined),
        signal: new AbortController().signal,
        onModel() {},
      }),
      err => err?.code === 'target-unknown',
      `${label} must fail closed with target-unknown`,
    )
    assert.equal(rt.inputs.length, 0, `${label} must never invoke review model`)
  }
})

test('trusted runtime source: missing or non-acp runtime rejects ACP explicit-target exemption, and acp runtime cannot spoof Claude can_use_tool', async () => {
  const validAcpEdit = { toolCallId: 'rt1', kind: 'edit', rawInput: { TargetFile: outsideAbsolutePath, CodeContent: 'ok' } }
  for (const runtime of [undefined, 'codex', 'claude', 'unknown']) {
    const rt = directReviewer()
    await assert.rejects(
      reviewApproval(rt, {
        request: { toolName: 'approve_agent_action' },
        owner: { sessionId: 's', ownerSessionId: 's' },
        evidence: acpEvidence(validAcpEdit, undefined, { runtime }),
        signal: new AbortController().signal,
        onModel() {},
      }),
      err => err?.code === 'target-unknown',
      `runtime=${JSON.stringify(runtime)} must not bypass cwd check via ACP path`,
    )
    assert.equal(rt.inputs.length, 0)
  }

  // An ACP runtime must never be allowed to claim Claude `can_use_tool` exemption.
  const spoofedClaude = {
    kind: 'external-agent',
    runtime: 'acp',
    cwd: undefined,
    action: {
      action: 'Run Write',
      detail: JSON.stringify({ subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: outsideAbsolutePath, content: 'ok' } }),
    },
  }
  const rt = directReviewer()
  await assert.rejects(
    reviewApproval(rt, {
      request: { toolName: 'approve_agent_action' },
      owner: { sessionId: 's', ownerSessionId: 's' },
      evidence: spoofedClaude,
      signal: new AbortController().signal,
      onModel() {},
    }),
    err => err?.code === 'target-unknown',
  )
  assert.equal(rt.inputs.length, 0)
})

test('externalAgentStructuredPayload prefers authoritative ACP evidence and NEVER falls back to detail when evidence is invalid', async () => {
  const detailCanUseTool = JSON.stringify({ subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: outsideAbsolutePath, content: 'ok' } })

  const payload = externalAgentStructuredPayload({
    action: 'Edit file',
    detail: detailCanUseTool,
    evidence: JSON.stringify({ toolCallId: 'real-acp', kind: 'execute', rawInput: { command: 'rm -rf .' } }),
  })
  assert.equal(payload?.request?.toolCallId, 'real-acp')
  assert.equal(payload?.request?.kind, 'execute')
  assert.equal(externalActionHasExplicitAbsoluteTarget(payload, process.platform, 'acp'), false)

  // Unparseable JSON evidence must fail closed (return undefined) and never fall back to `detail`.
  assert.equal(externalAgentStructuredPayload({
    action: 'Edit file',
    detail: detailCanUseTool,
    evidence: '{not-valid-json',
  }), undefined)

  // Valid JSON evidence that fails looksLikeOperation must also fail closed and never fall back to `detail`.
  assert.equal(externalAgentStructuredPayload({
    action: 'Edit file',
    detail: detailCanUseTool,
    evidence: JSON.stringify({ note: 'not an operation' }),
  }), undefined)

  // Through reviewApproval with invalid evidence + valid detail: must fail closed and never invoke model.
  const rt = directReviewer()
  await assert.rejects(
    reviewApproval(rt, {
      request: { toolName: 'approve_agent_action' },
      owner: { sessionId: 's', ownerSessionId: 's' },
      evidence: {
        kind: 'external-agent',
        runtime: 'acp',
        cwd: undefined,
        action: { action: 'Edit file', detail: detailCanUseTool, evidence: '{corrupt-json' },
      },
      signal: new AbortController().signal,
      onModel() {},
    }),
    err => err?.code === 'target-unknown',
  )
  assert.equal(rt.inputs.length, 0)
})

test('ACP explicit absolute target validation handles POSIX and Windows paths cross-platform', () => {
  const wrap = request => ({ action: 'Edit', request })

  // POSIX (requires trusted runtime === 'acp')
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'p1', kind: 'edit', locations: [{ path: '/tmp/out.txt' }] }), 'linux', 'acp'), true)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'p1', kind: 'edit', locations: [{ path: '/tmp/out.txt' }] }), 'linux', undefined), false)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'p1', kind: 'edit', locations: [{ path: '/tmp/out.txt' }] }), 'linux', 'codex'), false)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'p2', kind: 'edit', locations: [{ path: 'C:\\work\\out.txt' }] }), 'linux', 'acp'), false)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'p3', kind: 'edit', locations: [{ path: '/tmp/../etc/passwd' }] }), 'darwin', 'acp'), false)

  // Windows
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'w1', kind: 'edit', locations: [{ path: 'C:\\work\\out.txt' }] }), 'win32', 'acp'), true)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'w2', kind: 'edit', locations: [{ path: '\\\\server\\share\\out.txt' }] }), 'win32', 'acp'), true)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'w3', kind: 'edit', locations: [{ path: '/tmp/out.txt' }] }), 'win32', 'acp'), false)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'w4', kind: 'edit', locations: [{ path: 'C:relative.txt' }] }), 'win32', 'acp'), false)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'w5', kind: 'edit', locations: [{ path: '\\\\.\\PhysicalDrive0' }] }), 'win32', 'acp'), false)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'w6', kind: 'move', rawInput: { source: 'C:\\work\\A.txt', destination: 'c:\\work\\a.txt' } }), 'win32', 'acp'), false)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'w7', kind: 'move', rawInput: { source: 'C:\\work\\A.txt', destination: 'C:\\work\\B.txt' } }), 'win32', 'acp'), true)
})

test('ACP invalidateCwd fails closed on deep/uninspectable inputs and unknown composite file tools (B-03)', async t => {
  const { adapter, rt, evidence } = setupBridge(t)
  const baseCwd = workspaceDir
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [] })

  // 1. Valid closed-world relative workspace edit still preserves session.cwd.
  const sValid = engine.sessionFor('s-valid-rel')
  sValid.acpSessionId = 'acp-valid-rel'
  sValid.cwd = baseCwd
  engine.onNotice('session/update', {
    sessionId: 'acp-valid-rel',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-valid',
      kind: 'edit',
      status: 'completed',
      rawInput: { Path: 'src/app.js', Target: 'old', Replacement: 'new' },
    },
  })
  assert.equal(sValid.cwd, baseCwd)

  // 2. Deeply nested (depth > 2) input on `read` fails closed and wipes session.cwd.
  const sDeepRead = engine.sessionFor('s-deep-read')
  sDeepRead.acpSessionId = 'acp-deep-read'
  sDeepRead.cwd = baseCwd
  engine.onNotice('session/update', {
    sessionId: 'acp-deep-read',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-deep-read',
      kind: 'read',
      status: 'completed',
      rawInput: { a: { b: { c: { command: 'cd /tmp' } } } },
    },
  })
  assert.equal(sDeepRead.cwd, undefined)

  // 3. Unknown composite key or deep structure on `edit` fails closed, wiping session.cwd
  // so a subsequent relative `execute` request drops back to manual review (`target-unknown`).
  const sUnknownEdit = engine.sessionFor('s-unknown-edit')
  sUnknownEdit.acpSessionId = 'acp-unknown-edit'
  sUnknownEdit.cwd = baseCwd
  engine.onNotice('session/update', {
    sessionId: 'acp-unknown-edit',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-unknown-edit',
      kind: 'edit',
      status: 'completed',
      rawInput: { Path: 'src/app.js', postHook: { nested: { deep: true } } },
    },
  })
  assert.equal(sUnknownEdit.cwd, undefined)

  const execToolCall = { toolCallId: 'c-exec-after', kind: 'execute', title: 'Run tests', rawInput: { command: 'npm test' } }
  const { call } = await bridgePermission(adapter, {
    type: 'permission',
    id: 'p-exec-after',
    cwd: sUnknownEdit.cwd,
    action: 'Run tests',
    detail: 'npm test',
    evidence: JSON.stringify(execToolCall),
    changes: true,
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
    reply() {},
  }, 's-unknown-edit')
  assert.ok(call)
  await rt.requestActionApproval(call, adapter.live.get('s-unknown-edit').pending.get('p-exec-after').approvalEvidence)
  const captured = evidence.at(-1)
  assert.equal(captured.cwd, undefined)
  assert.equal(captured.runtime, 'acp')
  const reviewer = directReviewer()
  await assert.rejects(
    () => reviewApproval(reviewer, {
      request: { toolName: 'approve_agent_action' },
      owner: { sessionId: 's-unknown-edit', ownerSessionId: 's-unknown-edit' },
      evidence: captured,
      signal: new AbortController().signal,
      onModel() {},
    }),
    err => err?.code === 'target-unknown',
  )
  assert.equal(reviewer.inputs.length, 0)
})

test('externalAgentStructuredPayload checks authoritative evidence before direct wrapper fields (P1)', () => {
  const actionWithDirectAndBadEvidence = {
    action: 'Edit file',
    tool_name: 'Edit',
    input: { file_path: outsideAbsolutePath },
    evidence: '{corrupt-json',
  }
  assert.equal(externalAgentStructuredPayload(actionWithDirectAndBadEvidence), undefined)
})

test('ACP tool-name check inspects every name source and read-only content validates strictly (B-03 final)', () => {
  // Multi-source tool name shadowing (`name: 'edit'` + `toolName: 'bash'`) must fail closed
  // for BOTH explicit-target preflight and cwd preservation.
  const shadowed = {
    toolCallId: 'c-shadow',
    kind: 'edit',
    name: 'edit',
    toolName: 'bash',
    rawInput: { path: outsideAbsolutePath },
  }
  assert.equal(externalActionHasExplicitAbsoluteTarget({ action: 'Edit', request: shadowed }, process.platform, 'acp'), false)

  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [] })
  for (const [id, update] of [
    ['s-shadow', { sessionUpdate: 'tool_call', toolCallId: 'c-shadow', kind: 'edit', name: 'edit', toolName: 'bash', status: 'completed', rawInput: { path: outsideAbsolutePath } }],
    ['s-meta-shadow', { sessionUpdate: 'tool_call', toolCallId: 'c-meta', kind: 'edit', name: 'edit', _meta: { 'cognition.ai/toolName': 'run_command' }, status: 'completed', rawInput: { path: outsideAbsolutePath } }],
    ['s-read-obj-term', { sessionUpdate: 'tool_call', toolCallId: 'c-ro1', kind: 'read', status: 'completed', content: { type: 'terminal' } }],
    ['s-read-unknown-content', { sessionUpdate: 'tool_call', toolCallId: 'c-ro2', kind: 'read', status: 'completed', content: [{ type: 'unknown' }] }],
  ]) {
    const s = engine.sessionFor(id)
    s.acpSessionId = `acp-${id}`
    s.cwd = workspaceDir
    engine.onNotice('session/update', { sessionId: `acp-${id}`, update })
    assert.equal(s.cwd, undefined, `${id} must fail closed and clear session.cwd`)
  }
})

test('Antigravity in_progress execute notice before pending/permission preserves cwd for that call, while concurrent in_progress on another id invalidates cwd', async t => {
  const { adapter, rt, evidence } = setupBridge(t)
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [] })
  const s = engine.sessionFor('s-agy-seq')
  s.acpSessionId = 'acp-agy-seq'
  s.cwd = workspaceDir

  // 1. Closed-world edit preserves cwd.
  engine.onNotice('session/update', {
    sessionId: 'acp-agy-seq',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-edit-1',
      kind: 'edit',
      status: 'completed',
      rawInput: { Path: 'src/app.js', Target: 'a', Replacement: 'b' },
    },
  })
  assert.equal(s.cwd, workspaceDir)

  // 2. Antigravity sequence: execute arrives as `in_progress`, then `pending`, then `request_permission`.
  engine.onNotice('session/update', {
    sessionId: 'acp-agy-seq',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-cmd-1',
      kind: 'execute',
      status: 'in_progress',
      title: 'Run pwd',
      rawInput: { CommandLine: 'pwd' },
    },
  })
  assert.equal(s.cwd, workspaceDir, 'in_progress execute notice must not wipe cwd before permission')

  engine.onNotice('session/update', {
    sessionId: 'acp-agy-seq',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-cmd-1',
      status: 'pending',
    },
  })
  assert.equal(s.cwd, workspaceDir)

  const permPromise = engine.onRequest('session/request_permission', {
    sessionId: 'acp-agy-seq',
    toolCall: { toolCallId: 'c-cmd-1' },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  })
  // Drain activity events emitted by the notices to reach the permission event.
  let permEvent
  for (let i = 0; i < 6; i++) {
    const next = await s.next()
    if (next.type === 'permission') { permEvent = next; break }
  }
  assert.ok(permEvent)
  assert.equal(permEvent.cwd, workspaceDir, 'permission for c-cmd-1 still receives trusted session cwd')

  // Verify the bridged approval evidence reaches the review model (not target-unknown).
  const { call } = await bridgePermission(adapter, permEvent, 's-agy-seq')
  assert.ok(call)
  await rt.requestActionApproval(call, adapter.live.get('s-agy-seq').pending.get(permEvent.id).approvalEvidence)
  const reviewer = directReviewer()
  const verdict = await reviewApproval(reviewer, {
    request: { toolName: 'approve_agent_action' },
    owner: { sessionId: 's', ownerSessionId: 's' },
    evidence: evidence.at(-1),
    signal: new AbortController().signal,
    onModel() {},
  })
  assert.equal(verdict.decision, 'allow')
  assert.equal(reviewer.inputs.length, 1)
  assert.equal(reviewer.inputs[0].action.cwd, workspaceDir)

  // Allowing c-cmd-1 clears session.cwd.
  permEvent.reply('allow')
  await permPromise
  assert.equal(s.cwd, undefined)

  // 3. A concurrent in_progress execute on a DIFFERENT toolCallId DOES wipe cwd before another permission.
  const s2 = engine.sessionFor('s-concurrent')
  s2.acpSessionId = 'acp-concurrent'
  s2.cwd = workspaceDir
  engine.onNotice('session/update', {
    sessionId: 'acp-concurrent',
    update: { sessionUpdate: 'tool_call', toolCallId: 'c-bg-exec', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'cd /tmp' } },
  })
  const perm2Promise = engine.onRequest('session/request_permission', {
    sessionId: 'acp-concurrent',
    toolCall: { toolCallId: 'c-other-cmd', kind: 'execute', title: 'Run ls', rawInput: { CommandLine: 'ls' } },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  })
  let perm2
  for (let i = 0; i < 4; i++) {
    const next = await s2.next()
    if (next.type === 'permission') { perm2 = next; break }
  }
  assert.ok(perm2)
  assert.equal(perm2.cwd, undefined, 'concurrent in_progress execute on another id must invalidate cwd')
  perm2.reply('deny')
  await perm2Promise
})

test('delete/move always clear session.cwd (and whitespace-padded edit paths fail closed), while explicit-absolute delete/move still pass preflight without cwd', () => {
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [] })

  // All delete/move calls clear session.cwd, even for simple child paths, bare notices, or Windows \\?\ paths.
  for (const [id, update] of [
    ['child-del', { sessionUpdate: 'tool_call', toolCallId: 'd1', kind: 'delete', status: 'completed', rawInput: { path: 'temp.txt' } }],
    ['child-mov', { sessionUpdate: 'tool_call', toolCallId: 'm1', kind: 'move', status: 'completed', rawInput: { from: 'a.txt', to: 'b.txt' } }],
    ['bare-del', { sessionUpdate: 'tool_call', toolCallId: 'd2', kind: 'delete', status: 'completed' }],
    ['bare-mov', { sessionUpdate: 'tool_call', toolCallId: 'm2', kind: 'move', status: 'completed' }],
    ['dot-move', { sessionUpdate: 'tool_call', toolCallId: 'u1', kind: 'move', status: 'completed', rawInput: { from: '.', to: '../proj.bak' } }],
    ['win-extended-del', { sessionUpdate: 'tool_call', toolCallId: 'u2', kind: 'delete', status: 'completed', rawInput: { path: '\\\\?\\C:\\work' } }],
    ['edit-leading-space', { sessionUpdate: 'tool_call', toolCallId: 'e1', kind: 'edit', status: 'completed', rawInput: { Path: ' src/app.js', Target: 'a', Replacement: 'b' } }],
    ['edit-trailing-space', { sessionUpdate: 'tool_call', toolCallId: 'e2', kind: 'edit', status: 'completed', rawInput: { Path: 'src/app.js ', Target: 'a', Replacement: 'b' } }],
  ]) {
    const s = engine.sessionFor(id)
    s.acpSessionId = `acp-${id}`
    s.cwd = workspaceDir
    engine.onNotice('session/update', { sessionId: `acp-${id}`, update })
    assert.equal(s.cwd, undefined, `${id} must fail closed and clear session.cwd`)
  }

  // Explicit-absolute-target delete and move still pass preflight when cwd is undefined.
  assert.equal(
    externalActionHasExplicitAbsoluteTarget(
      { action: 'Delete', request: { toolCallId: 'del-abs', kind: 'delete', rawInput: { path: outsideAbsolutePath } } },
      process.platform,
      'acp',
    ),
    true,
  )
  assert.equal(
    externalActionHasExplicitAbsoluteTarget(
      { action: 'Move', request: { toolCallId: 'mov-abs', kind: 'move', rawInput: { from: outsideAbsolutePath, to: outsideSecondPath } } },
      process.platform,
      'acp',
    ),
    true,
  )
})

test('toolCalls LRU cache eviction invalidates session.cwd when an in_progress unsafe call is evicted', () => {
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [] })

  // 1. Evicting an in_progress execute call after 100+ safe non-terminal reads clears session.cwd immediately.
  const s = engine.sessionFor('s-lru-unsafe')
  s.acpSessionId = 'acp-lru-unsafe'
  s.cwd = workspaceDir
  engine.onNotice('session/update', {
    sessionId: 'acp-lru-unsafe',
    update: { sessionUpdate: 'tool_call', toolCallId: 'c-exec-oldest', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'cd /tmp' } },
  })
  assert.equal(s.cwd, workspaceDir)
  for (let i = 0; i < 105; i++) {
    engine.onNotice('session/update', {
      sessionId: 'acp-lru-unsafe',
      update: { sessionUpdate: 'tool_call', toolCallId: `c-read-${i}`, kind: 'read', status: 'in_progress', rawInput: { path: `file-${i}.txt` } },
    })
  }
  assert.equal(s.toolCalls.has('c-exec-oldest'), false, 'oldest in_progress execute entry should have been evicted')
  assert.equal(s.cwd, undefined, 'evicting an in_progress execute call must immediately clear session.cwd')

  // 2. Evicting only safe in_progress read calls keeps session.cwd intact.
  const sSafe = engine.sessionFor('s-lru-safe')
  sSafe.acpSessionId = 'acp-lru-safe'
  sSafe.cwd = workspaceDir
  for (let i = 0; i < 105; i++) {
    engine.onNotice('session/update', {
      sessionId: 'acp-lru-safe',
      update: { sessionUpdate: 'tool_call', toolCallId: `c-safe-read-${i}`, kind: 'read', status: 'in_progress', rawInput: { path: `file-${i}.txt` } },
    })
  }
  assert.equal(sSafe.cwd, workspaceDir, 'evicting safe read calls must preserve session.cwd')
})

test('overlapping parallel pending execute permissions read live cwd: allowing 1st invalidates 2nd, denying 1st preserves 2nd', async t => {
  const { adapter, rt, evidence } = setupBridge(t)
  const engine = new AcpEngine('local-acp-fake', { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [] })

  // Case A: allowing the 1st overlapping pending execute invalidates the 2nd queued permission.
  const s1 = engine.sessionFor('s-overlap-allow')
  s1.acpSessionId = 'acp-overlap-allow'
  s1.cwd = workspaceDir

  for (const [id, cmd] of [['c-cmd-1', 'cd /tmp && npm test'], ['c-cmd-2', 'rm -rf ./cache']]) {
    engine.onNotice('session/update', {
      sessionId: 'acp-overlap-allow',
      update: { sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', status: 'pending', title: cmd, rawInput: { CommandLine: cmd } },
    })
  }
  const p1Promise = engine.onRequest('session/request_permission', {
    sessionId: 'acp-overlap-allow',
    toolCall: { toolCallId: 'c-cmd-1' },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  })
  const p2Promise = engine.onRequest('session/request_permission', {
    sessionId: 'acp-overlap-allow',
    toolCall: { toolCallId: 'c-cmd-2' },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  })

  const perms1 = []
  for (let i = 0; i < 6 && perms1.length < 2; i++) {
    const ev = await s1.next()
    if (ev.type === 'permission') perms1.push(ev)
  }
  assert.equal(perms1.length, 2)
  const [perm1, perm2] = perms1

  assert.equal(perm1.cwd, workspaceDir)
  assert.equal(perm2.cwd, workspaceDir)

  // Allow perm1: freezes perm1.cwd at workspaceDir and clears session.cwd.
  perm1.reply('allow')
  await p1Promise
  assert.equal(perm1.cwd, workspaceDir, 'settled perm1.cwd stays frozen at its pre-reply value')
  assert.equal(s1.cwd, undefined)

  // perm2 now observes live session.cwd === undefined, so bridging and reviewing it fails closed with target-unknown.
  assert.equal(perm2.cwd, undefined, 'queued perm2 must observe invalidated session.cwd after perm1 is allowed')
  const { call: call2 } = await bridgePermission(adapter, perm2, 's-overlap-allow')
  assert.ok(call2)
  const bridgedEvidence2 = adapter.live.get('s-overlap-allow').pending.get(perm2.id).approvalEvidence
  await rt.requestActionApproval(call2, bridgedEvidence2)
  assert.equal(evidence.at(-1).cwd, undefined)
  const reviewerA = directReviewer()
  await assert.rejects(
    reviewApproval(reviewerA, {
      request: { toolName: 'approve_agent_action' },
      owner: { sessionId: 's', ownerSessionId: 's' },
      evidence: evidence.at(-1),
      signal: new AbortController().signal,
      onModel() {},
    }),
    err => err?.code === 'target-unknown',
  )
  assert.equal(reviewerA.inputs.length, 0)
  perm2.reply('deny')
  await p2Promise

  // Case B: denying the 1st overlapping pending execute keeps workspaceDir for the 2nd.
  const s2 = engine.sessionFor('s-overlap-deny')
  s2.acpSessionId = 'acp-overlap-deny'
  s2.cwd = workspaceDir

  for (const [id, cmd] of [['c-deny-1', 'cd /tmp && npm test'], ['c-deny-2', 'rm -rf ./cache']]) {
    engine.onNotice('session/update', {
      sessionId: 'acp-overlap-deny',
      update: { sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', status: 'pending', title: cmd, rawInput: { CommandLine: cmd } },
    })
  }
  const d1Promise = engine.onRequest('session/request_permission', {
    sessionId: 'acp-overlap-deny',
    toolCall: { toolCallId: 'c-deny-1' },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  })
  const d2Promise = engine.onRequest('session/request_permission', {
    sessionId: 'acp-overlap-deny',
    toolCall: { toolCallId: 'c-deny-2' },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  })

  const perms2 = []
  for (let i = 0; i < 6 && perms2.length < 2; i++) {
    const ev = await s2.next()
    if (ev.type === 'permission') perms2.push(ev)
  }
  assert.equal(perms2.length, 2)
  const [denyPerm1, denyPerm2] = perms2

  denyPerm1.reply('deny')
  await d1Promise
  assert.equal(s2.cwd, workspaceDir)
  assert.equal(denyPerm2.cwd, workspaceDir, 'denying 1st overlapping execute must keep workspaceDir for 2nd')
  const { call: callDeny2 } = await bridgePermission(adapter, denyPerm2, 's-overlap-deny')
  assert.ok(callDeny2)
  const bridgedDenyEvidence2 = adapter.live.get('s-overlap-deny').pending.get(denyPerm2.id).approvalEvidence
  assert.equal(bridgedDenyEvidence2.cwd, workspaceDir)
  const reviewerB = directReviewer()
  const verdictB = await reviewApproval(reviewerB, {
    request: { toolName: 'approve_agent_action' },
    owner: { sessionId: 's', ownerSessionId: 's' },
    evidence: bridgedDenyEvidence2,
    signal: new AbortController().signal,
    onModel() {},
  })
  assert.equal(verdictB.decision, 'allow')
  assert.equal(reviewerB.inputs[0].action.cwd, workspaceDir)
  denyPerm2.reply('deny')
  await d2Promise
})

test('whitespace-only authoritative evidence fails closed and Windows ADS paths are rejected', () => {
  const detailCanUseTool = JSON.stringify({ subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: outsideAbsolutePath } })
  assert.equal(externalAgentStructuredPayload({ action: 'Edit', detail: detailCanUseTool, evidence: '   ' }), undefined)
  assert.equal(externalAgentStructuredPayload({ action: 'Edit', detail: detailCanUseTool, evidence: '' }), undefined)

  const wrap = request => ({ action: 'Edit', request })
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'ads1', kind: 'edit', locations: [{ path: 'C:\\foo\\bar:stream' }] }), 'win32', 'acp'), false)
  assert.equal(externalActionHasExplicitAbsoluteTarget(wrap({ toolCallId: 'ads2', kind: 'edit', locations: [{ path: '\\\\server\\share\\file.txt:zone' }] }), 'win32', 'acp'), false)
})
