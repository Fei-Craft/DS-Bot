// Contract tests for the Claude Code model picker bridge: `listModels()` must
// surface `modelPicker.options` from the engine's settings.json (the user's own
// Claude Code model list) and fall back to the built-in four when that file is
// missing or unreadable. A broken file must never throw.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClaudeEngine, normalizeCliEffort, readClaudeModelCapabilities, readClaudeModelPicker, safeCliModel } from '../src/host/local-agents/claude.js'

function engineFor(configDir) {
  const spec = {
    name: 'Claude Code',
    kind: 'claude',
    command: 'claude',
    args: [],
    profileEnv: 'CLAUDE_CONFIG_DIR',
    defaultConfigDir: ['.claude'],
    env: { CLAUDE_CONFIG_DIR: configDir },
  }
  return new ClaudeEngine('local-claude-code', spec, { findExecutable: () => null })
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'claude-model-picker-'))
}

test('listModels reads modelPicker.options from settings.json (label as name, model as id)', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      modelPicker: {
        options: [
          { description: 'routing group · via magpie', label: '难题给强模型，简单的给便宜模型', model: 'group/smart-split[1m]' },
          { label: '便宜优先', model: 'group/cheap-first[1m]' },
          { model: 'opus' }, // no label -> name falls back to the model id
          { label: 'duplicate', model: 'group/cheap-first[1m]' }, // duplicate id -> dropped
          { label: 'no model field' }, // missing model -> dropped
          'not-an-object', // noisy row -> dropped
        ],
      },
    }), 'utf8')

    assert.deepEqual(readClaudeModelPicker(engineFor(dir).engine), [
      { id: 'group/smart-split[1m]', name: '难题给强模型，简单的给便宜模型' },
      { id: 'group/cheap-first[1m]', name: '便宜优先' },
      { id: 'opus', name: 'opus' },
    ])

    const models = await engineFor(dir).listModels()
    assert.deepEqual(models[0], { id: 'default', name: 'CLI default' })
    assert.deepEqual(models.slice(1), [
      { id: 'group/smart-split[1m]', name: '难题给强模型，简单的给便宜模型' },
      { id: 'group/cheap-first[1m]', name: '便宜优先' },
      { id: 'opus', name: 'opus' },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a missing settings.json falls back to the built-in four models', async () => {
  const dir = tempDir()
  try {
    assert.deepEqual(readClaudeModelPicker(engineFor(dir).engine), [])
    assert.deepEqual(await engineFor(dir).listModels(), [
      { id: 'default', name: 'CLI default' },
      { id: 'opus', name: 'opus' },
      { id: 'sonnet', name: 'sonnet' },
      { id: 'haiku', name: 'haiku' },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt settings.json does not throw and falls back to the built-in four models', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'settings.json'), '{ "modelPicker": { "options": [ ', 'utf8')
    assert.deepEqual(readClaudeModelPicker(engineFor(dir).engine), [])
    const models = await engineFor(dir).listModels()
    assert.deepEqual(models.map(model => model.id), ['default', 'opus', 'sonnet', 'haiku'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readClaudeModelCapabilities maps each model to the effort stops its flags allow', () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      env: {
        CLAUDE_CODE_MODEL_CAPABILITIES: [
          'group/smart-split=effort',
          'group/cheap-first=effort,xhigh_effort,max_effort',
          'auto/deepseek-v4.1-flash=effort,xhigh_effort',
          'auto/no-flags=something_else',
          'broken-row-without-equals',
        ].join(';'),
      },
    }), 'utf8')
    const capabilities = readClaudeModelCapabilities(engineFor(dir).engine)
    assert.deepEqual(capabilities.get('group/smart-split'), ['low', 'medium', 'high'])
    assert.deepEqual(capabilities.get('group/cheap-first'), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.deepEqual(capabilities.get('auto/deepseek-v4.1-flash'), ['low', 'medium', 'high', 'xhigh'])
    assert.equal(capabilities.has('auto/no-flags'), false)
    assert.equal(capabilities.has('broken-row-without-equals'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a picker id that only differs from the capability key in case still gets its levels', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      env: {
        // Magpie lowercases provider prefixes in the capability list, while the
        // picker keeps the display spelling: both must resolve.
        CLAUDE_CODE_MODEL_CAPABILITIES: 'zcode/glm-5.3-flash=effort,xhigh_effort,max_effort',
      },
      modelPicker: {
        options: [
          { label: 'ZCode Flash', model: 'zcode/GLM-5.3-Flash[1m]' },
        ],
      },
    }), 'utf8')

    const models = await engineFor(dir).listModels()
    assert.deepEqual(models[1], {
      id: 'zcode/GLM-5.3-Flash[1m]',
      name: 'ZCode Flash',
      reasoning: { efforts: [
        { id: 'low', name: 'low' },
        { id: 'medium', name: 'medium' },
        { id: 'high', name: 'high' },
        { id: 'xhigh', name: 'xhigh' },
        { id: 'max', name: 'max' },
      ] },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a model that supports effort carries its thinking levels next to its name', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      env: {
        // The picker spells the 1M context variant with a `[1m]` suffix while the
        // capability list uses the bare id: the bridge must still match them.
        CLAUDE_CODE_MODEL_CAPABILITIES: 'group/cheap-first=effort,xhigh_effort,max_effort;auto/plain=effort',
      },
      modelPicker: {
        options: [
          { label: '便宜优先', model: 'group/cheap-first[1m]' },
          { label: '无档位模型', model: 'auto/other' },
          { label: '普通', model: 'auto/plain' },
        ],
      },
    }), 'utf8')

    const models = await engineFor(dir).listModels()
    assert.deepEqual(models[0], { id: 'default', name: 'CLI default' })
    assert.deepEqual(models[1], {
      id: 'group/cheap-first[1m]',
      name: '便宜优先',
      reasoning: { efforts: [
        { id: 'low', name: 'low' },
        { id: 'medium', name: 'medium' },
        { id: 'high', name: 'high' },
        { id: 'xhigh', name: 'xhigh' },
        { id: 'max', name: 'max' },
      ] },
    })
    // A model with no capability entry gets no thinking-level bar at all.
    assert.deepEqual(models[2], { id: 'auto/other', name: '无档位模型' })
    assert.deepEqual(models[3], {
      id: 'auto/plain',
      name: '普通',
      reasoning: { efforts: [
        { id: 'low', name: 'low' },
        { id: 'medium', name: 'medium' },
        { id: 'high', name: 'high' },
      ] },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('picker rows with unsafe or default model ids are dropped', () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      modelPicker: {
        options: [
          { label: 'skip permissions', model: '--dangerously-skip-permissions' }, // argv option injection
          { label: 'spaces', model: 'group/cheap first' }, // whitespace splits argv
          { label: 'newline', model: 'group/x\n--model=opus' }, // control characters
          { label: 'cli default', model: 'default' }, // listModels prepends its own row
          { label: 'kept', model: 'group/smart-split[1m]' },
        ],
      },
    }), 'utf8')
    const rows = readClaudeModelPicker(engineFor(dir).engine)
    assert.deepEqual(rows, [{ id: 'group/smart-split[1m]', name: 'kept' }])
    assert.equal(safeCliModel(' opus '), 'opus', 'plain ids survive, trimmed')
    assert.equal(safeCliModel('-flag'), undefined)
    assert.equal(safeCliModel('a\tb'), undefined)
    assert.equal(safeCliModel(''), undefined)
    assert.equal(safeCliModel(42), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a picker that only re-labels the CLI default falls back to the built-ins', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      modelPicker: { options: [{ label: '默认', model: 'default' }] },
    }), 'utf8')
    assert.deepEqual(readClaudeModelPicker(engineFor(dir).engine), [])
    assert.deepEqual((await engineFor(dir).listModels()).map(model => model.id), ['default', 'opus', 'sonnet', 'haiku'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('capabilities resolve from engine.env, then settings.env, then process.env', () => {
  const dir = tempDir()
  try {
    const engine = engineFor(dir)
    // engine.env wins even when settings.json carries a different list; the
    // config dir key stays so settings.json itself still resolves.
    engine.engine.env = { ...engine.engine.env, claude_code_model_capabilities: 'group/from-engine-env=effort' }
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: 'group/from-settings=effort' },
    }), 'utf8')
    const withEngine = readClaudeModelCapabilities(engine.engine)
    assert.deepEqual(withEngine.get('group/from-engine-env'), ['low', 'medium', 'high'])
    assert.equal(withEngine.has('group/from-settings'), false)
    // Without engine.env, settings.env takes over.
    engine.engine.env = engine.engine.env ? { CLAUDE_CONFIG_DIR: dir } : undefined
    assert.deepEqual(readClaudeModelCapabilities(engine.engine).get('group/from-settings'), ['low', 'medium', 'high'])
    // And without either, the process environment is the last source.
    const saved = process.env.CLAUDE_CODE_MODEL_CAPABILITIES
    process.env.CLAUDE_CODE_MODEL_CAPABILITIES = 'group/from-process-env=effort'
    try {
      rmSync(join(dir, 'settings.json'), { force: true })
      assert.deepEqual(readClaudeModelCapabilities(engine.engine).get('group/from-process-env'), ['low', 'medium', 'high'])
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_MODEL_CAPABILITIES
      else process.env.CLAUDE_CODE_MODEL_CAPABILITIES = saved
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeCliEffort normalizes spellings and rejects unknown stops', () => {
  assert.equal(normalizeCliEffort(' High '), 'high')
  assert.equal(normalizeCliEffort('XHIGH'), 'xhigh')
  assert.equal(normalizeCliEffort('max'), 'max')
  assert.equal(normalizeCliEffort('ultra'), undefined)
  assert.equal(normalizeCliEffort(''), undefined)
  assert.equal(normalizeCliEffort(42), undefined)
  assert.equal(normalizeCliEffort(undefined), undefined)
})

test('a bare model keeps its own levels when a [1m] variant is also in the table', async () => {
  // Order must not matter: storing bare aliases would let "group/x[1m]" overwrite
  // the explicit "group/x" entry when the variant appears later in the string.
  for (const order of [
    'group/x=effort;group/x[1m]=effort,xhigh_effort,max_effort',
    'group/x[1m]=effort,xhigh_effort,max_effort;group/x=effort',
  ]) {
    const dir = tempDir()
    try {
      writeFileSync(join(dir, 'settings.json'), JSON.stringify({
        env: { CLAUDE_CODE_MODEL_CAPABILITIES: order },
        modelPicker: { options: [{ model: 'group/x' }, { model: 'group/x[1m]' }] },
      }), 'utf8')
      const capabilities = readClaudeModelCapabilities(engineFor(dir).engine)
      assert.deepEqual(capabilities.get('group/x'), ['low', 'medium', 'high'], `bare entry survives order: ${order}`)
      assert.deepEqual(capabilities.get('group/x[1m]'), ['low', 'medium', 'high', 'xhigh', 'max'], `variant keeps its own levels: ${order}`)
      const models = await engineFor(dir).listModels()
      assert.deepEqual(models[1].reasoning.efforts.map(level => level.id), ['low', 'medium', 'high'])
      assert.deepEqual(models[2].reasoning.efforts.map(level => level.id), ['low', 'medium', 'high', 'xhigh', 'max'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('a rejected level is remembered per model, not per route', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: 'group/a=effort,xhigh_effort,max_effort;group/b=effort,xhigh_effort,max_effort' },
      modelPicker: { options: [{ model: 'group/a' }, { model: 'group/b' }] },
    }), 'utf8')
    const engine = engineFor(dir)
    engine.rejectedEfforts.set('group/a', new Set(['max']))
    const models = await engine.listModels()
    assert.deepEqual(models[1].reasoning.efforts.map(level => level.id), ['low', 'medium', 'high', 'xhigh'], 'group/a drops only the refused level')
    assert.deepEqual(models[2].reasoning.efforts.map(level => level.id), ['low', 'medium', 'high', 'xhigh', 'max'], 'group/b keeps max: rejection is per model')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listModels hides thinking levels once --effort was refused, and drops a rejected level', async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: 'group/x=effort,xhigh_effort,max_effort' },
      modelPicker: { options: [{ model: 'group/x' }] },
    }), 'utf8')
    const engine = engineFor(dir)
    assert.deepEqual((await engine.listModels())[1].reasoning.efforts.map(level => level.id), ['low', 'medium', 'high', 'xhigh', 'max'])
    // A route that refused --effort entirely advertises no levels at all.
    engine.noEffort = true
    assert.equal((await engine.listModels())[1].reasoning, undefined)
    // A single rejected level is dropped, the rest stay.
    engine.noEffort = false
    engine.rejectedEfforts.set('group/x', new Set(['max']))
    assert.deepEqual((await engine.listModels())[1].reasoning.efforts.map(level => level.id), ['low', 'medium', 'high', 'xhigh'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
