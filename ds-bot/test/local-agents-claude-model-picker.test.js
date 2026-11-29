// Contract tests for the Claude Code model picker bridge: `listModels()` must
// surface `modelPicker.options` from the engine's settings.json (the user's own
// Claude Code model list) and fall back to the built-in four when that file is
// missing or unreadable. A broken file must never throw.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ClaudeEngine, readClaudeModelCapabilities, readClaudeModelPicker } from '../src/host/local-agents/claude.js'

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
