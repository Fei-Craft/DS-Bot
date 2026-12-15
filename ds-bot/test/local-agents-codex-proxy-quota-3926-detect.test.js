// #3926: the shapes that make a Codex route proxy-backed. The detector is the one
// predicate every quota entry point asks, so its reading of $CODEX_HOME/config.toml,
// a profile's directory and OPENAI_BASE_URL is pinned here on its own.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isCodexCustomProvider } from '../src/host/local-agents/quota.js'

// ---------------------------------------------------------------------------
// What makes a Codex route proxy-backed: the config shapes the detector reads.
// ---------------------------------------------------------------------------

function configHome(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-3926-toml-'))
  mkdirSync(dir, { recursive: true })
  if (body !== undefined) writeFileSync(join(dir, 'config.toml'), body)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const CODEX_SPEC = { kind: 'codex' }

test('#3926 a Codex route is proxy-backed only for providers of its own', async t => {
  // OPENAI_BASE_URL alone is enough, and the official endpoint keeps the route official.
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { OPENAI_BASE_URL: 'http://127.0.0.1:8080/v1' } }), true)
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { OPENAI_BASE_URL: 'https://api.openai.com/v1' } }), false)
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { OPENAI_BASE_URL: 'https://chatgpt.com/backend-api' } }), false)

  // A custom model_provider, a selected profile, a comment-heavy file, and an official base_url.
  const proxy = configHome(t, 'model_provider = "local-proxy"\n')
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: proxy }, home: proxy }), true)

  const profiled = configHome(t, [
    '# the CLI reads this profile',
    'profile = "proxy" # chosen profile',
    '',
    '[profiles.proxy]',
    'model_provider = "local-proxy"  # an OpenAI-compatible gateway',
    '',
  ].join('\n'))
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: profiled }, home: profiled }), true)

  const official = configHome(t, [
    'model_provider = "openai"',
    '',
    '[model_providers.openai]',
    'base_url = "https://api.openai.com/v1" # official',
    '',
  ].join('\n'))
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: official }, home: official }), false)

  const gateway = configHome(t, '[model_providers.openai]\nbase_url = "https://gateway.corp.example/v1"\n')
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: gateway }, home: gateway }), true)

  // Only Codex routes are judged, and an unreadable config keeps the official behaviour.
  assert.equal(isCodexCustomProvider({ kind: 'acp' }, { env: {} }), false)
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: join(tmpdir(), 'definitely-missing-3926') }, home: tmpdir() }), false)
})

test('#3926 a named Codex profile reads its own directory, not the host config', async t => {
  const hostHome = configHome(t, 'model_provider = "host-proxy"\n')
  const proxyDir = configHome(t, 'model_provider = "local-proxy"\n')
  const officialDir = configHome(t)

  assert.equal(isCodexCustomProvider({ kind: 'codex', profile: true, profileDir: proxyDir }, { env: { CODEX_HOME: hostHome }, home: hostHome }), true)
  assert.equal(isCodexCustomProvider({ kind: 'codex', profile: true, profileDir: officialDir }, { env: { CODEX_HOME: hostHome }, home: hostHome }), false)
})

test('#3926 a dotted quoted profile name, its own base_url and a mixed-case provider table are read', async t => {
  // `[profiles."codex.proxy"]` names the profile `codex.proxy`, and a profile may set its
  // own openai_base_url, which Codex applies over the provider table.
  const dotted = configHome(t, [
    'profile = "codex.proxy"',
    '',
    '[profiles."codex.proxy"]',
    'openai_base_url = "http://127.0.0.1:8080/v1"',
    '',
  ].join('\n'))
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: dotted }, home: dotted }), true)

  // A provider table written in another case is the same table.
  const mixed = configHome(t, '[model_providers.OpenAI]\nbase_url = "https://gateway.corp.example/v1"\n')
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: mixed }, home: mixed }), true)
})

test('#3926 spec.env decides over the host environment and over the config', async t => {
  const proxyConfig = configHome(t, 'model_provider = "openai"\n[model_providers.openai]\nbase_url = "http://127.0.0.1:8080/v1"\n')
  // An explicit official endpoint in spec.env wins over the config's proxy base_url.
  assert.equal(isCodexCustomProvider(CODEX_SPEC, {
    env: { CODEX_HOME: proxyConfig },
    home: proxyConfig,
  }), true)
  assert.equal(isCodexCustomProvider({ kind: 'codex', env: { OPENAI_BASE_URL: 'https://api.openai.com/v1' } }, {
    env: { CODEX_HOME: proxyConfig, OPENAI_BASE_URL: 'http://127.0.0.1:8080/v1' },
    home: proxyConfig,
  }), false, 'spec.env overrides the host variable and the config base_url')

  // An empty spec.env value clears the host proxy: the config then decides.
  const officialConfig = configHome(t, 'model_provider = "openai"\n')
  assert.equal(isCodexCustomProvider({ kind: 'codex', env: { OPENAI_BASE_URL: '' } }, {
    env: { CODEX_HOME: officialConfig, OPENAI_BASE_URL: 'http://127.0.0.1:8080/v1' },
    home: officialConfig,
  }), false, 'an empty spec.env value is not a fallback to the host variable')

  // On POSIX a lower-case key is a different variable and must not mask the real one.
  assert.equal(isCodexCustomProvider(CODEX_SPEC, {
    env: { CODEX_HOME: officialConfig, openai_base_url: '', OPENAI_BASE_URL: 'http://127.0.0.1:8080/v1' },
    home: officialConfig,
    platform: 'linux',
  }), true)
})

test('#3926 a hot config edit is seen at once and a removed file stops counting', async t => {
  const dir = configHome(t, 'model_provider = "local-proxy"\n')
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: dir }, home: dir }), true)
  writeFileSync(join(dir, 'config.toml'), 'model_provider = "openai"\n')
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: dir }, home: dir }), false, 'the edit invalidates the cached parse')
  rmSync(join(dir, 'config.toml'))
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: dir }, home: dir }), false)
})
