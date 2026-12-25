import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  isClaudeCustomProvider,
  isCodexCustomProvider,
  isCustomProviderRoute,
} from '../src/host/local-agents/quota.js'

let mtimeTick = 0
function writeFresh(file, content) {
  writeFileSync(file, content)
  // Advance mtime explicitly so back-to-back edits of identical byte length invalidate caches even on coarse filesystems.
  mtimeTick += 2
  const stamp = new Date(Date.now() + mtimeTick * 1000)
  utimesSync(file, stamp, stamp)
}

function makeSandbox(t, prefix = 'dsb-4081-detect-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const codexHome = join(home, '.codex')
  const claudeHome = join(home, '.claude')
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(claudeHome, { recursive: true })
  return { root, home, codexHome, claudeHome }
}

const codexSpec = (extra = {}) => ({ kind: 'codex', ...extra })
const claudeSpec = (extra = {}) => ({ kind: 'claude', ...extra })

test('Codex custom provider with base_url and requires_openai_auth=false bypasses official meter (#4081)', (t) => {
  const { home, codexHome } = makeSandbox(t)
  writeFresh(join(codexHome, 'config.toml'), `model_provider = "custom"

[model_providers.custom]
name = "ThirdParty"
base_url = "https://api.tokenplus.cn/v1"
requires_openai_auth = false
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
  assert.equal(isCustomProviderRoute(codexSpec(), { home, env: {} }), true)
})

test('Codex custom provider pointing at a local OpenAI-compatible proxy bypasses official meter (#3926)', (t) => {
  const { home, codexHome } = makeSandbox(t)
  writeFresh(join(codexHome, 'config.toml'), `model_provider = "magpie"

[model_providers.magpie]
name = "Magpie"
base_url = "http://127.0.0.1:3425/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
})

test('Codex [model_providers.openai] with requires_openai_auth=false bypasses official meter even without custom base_url', (t) => {
  const { home, codexHome } = makeSandbox(t)
  writeFresh(join(codexHome, 'config.toml'), `[model_providers.openai]
requires_openai_auth = false
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
})

test('Codex custom provider table semantics match discover.js (#4080) and official endpoint rules', (t) => {
  const { home, codexHome } = makeSandbox(t)
  const file = join(codexHome, 'config.toml')

  // Custom provider table omitting requires_openai_auth does not use ChatGPT OAuth even on api.openai.com.
  writeFresh(file, `model_provider = "my-openai"

[model_providers.my-openai]
base_url = "https://api.openai.com/v1"
env_key = "MY_OPENAI_KEY"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Renamed provider requiring OpenAI auth on official endpoint keeps ChatGPT quota protection.
  writeFresh(file, `model_provider = "my-openai"

[model_providers.my-openai]
base_url = "https://api.openai.com/v1"
requires_openai_auth = true
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)

  // Renamed provider requiring OpenAI auth on a third-party gateway still bypasses ChatGPT meter.
  writeFresh(file, `model_provider = "my-openai"

[model_providers.my-openai]
base_url = "https://api.tokenplus.cn/v1"
requires_openai_auth = true
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Renamed provider requiring OpenAI auth without base_url honors OPENAI_BASE_URL override.
  writeFresh(file, `model_provider = "my-openai"

[model_providers.my-openai]
requires_openai_auth = true
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: { OPENAI_BASE_URL: 'http://127.0.0.1:8080/v1' } }), true)

  // Built-in non-OpenAI providers bypass ChatGPT meter; undefined table fails closed.
  for (const builtin of ['oss', 'ollama', 'lmstudio']) {
    writeFresh(file, `model_provider = "${builtin}"\n`)
    assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true, builtin)
  }
  writeFresh(file, 'model_provider = "nonexistent"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
})

test('Codex TOML supports quoted dotted profiles, inline tables, mixed-case OpenAI table, BOM, and resists multiline spoofing', (t) => {
  const { home, codexHome } = makeSandbox(t)
  const file = join(codexHome, 'config.toml')

  writeFresh(file, `\uFEFFprofile = "codex.proxy"

[profiles."codex.proxy"]
openai_base_url = "http://127.0.0.1:9000/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  writeFresh(file, `profile = "local"
profiles.local = { model_provider = "local-proxy" }
[model_providers.local-proxy]
base_url = "http://127.0.0.1:8080/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  writeFresh(file, `model_providers.OpenAI = { base_url = "http://127.0.0.1:8081/v1" }\n`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Selected profile returning to official openai overrides top-level custom provider.
  writeFresh(file, `model_provider = "custom"
profile = "official"
[profiles.official]
model_provider = "openai"
[model_providers.custom]
base_url = "http://127.0.0.1:8080/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)

  // Multiline string cannot spoof a custom provider on an official config.
  writeFresh(file, `notes = """
model_provider = "custom"
[model_providers.custom]
base_url = "http://127.0.0.1:8080/v1"
"""
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)

  // Inline table with valid TOML RFC 3339 date/datetime must not fail closed as malformed.
  writeFresh(file, `model_provider = "custom"
meta = { updated = 2026-01-01T00:00:00Z, day = 2026-01-02, time = 12:34:56 }
[model_providers.custom]
base_url = "http://127.0.0.1:8080/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Malformed TOML fails closed to official protection.
  writeFresh(file, 'model_provider = "custom"\nmodel_providers.custom = { base_url = \n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
})

test('Codex OPENAI_BASE_URL precedence, platform case rules, host checks, and hot-edit cache invalidation', (t) => {
  const { home, codexHome } = makeSandbox(t)
  const file = join(codexHome, 'config.toml')

  // Missing config.toml still evaluates OPENAI_BASE_URL.
  const emptyHome = join(home, 'empty-home')
  mkdirSync(emptyHome, { recursive: true })
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: {} }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'http://127.0.0.1:7777/v1' } }), true)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'https://api.openai.com/v1' } }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'https://api.openai.com./v1' } }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'https://evil-openai.com/v1' } }), true)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'not-a-valid-url' } }), true)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'ftp://api.openai.com/v1' } }), true)

  // Explicit empty spec.env key clears host OPENAI_BASE_URL.
  assert.equal(
    isCodexCustomProvider(codexSpec({ env: { OPENAI_BASE_URL: '' } }), { home: emptyHome, env: { OPENAI_BASE_URL: 'http://127.0.0.1:7777/v1' } }),
    false,
  )

  // Explicit official spec.env URL overrides proxy openai_base_url in config.toml.
  writeFresh(file, 'openai_base_url = "http://127.0.0.1:8080/v1"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
  assert.equal(isCodexCustomProvider(codexSpec({ env: { OPENAI_BASE_URL: 'https://api.openai.com/v1' } }), { home, env: {} }), false)

  // POSIX is case-sensitive so empty lowercase openai_base_url does not mask OPENAI_BASE_URL.
  assert.equal(
    isCodexCustomProvider(codexSpec(), { home: emptyHome, platform: 'linux', env: { openai_base_url: '', OPENAI_BASE_URL: 'http://127.0.0.1:7777/v1' } }),
    true,
  )
  // win32 is case-insensitive.
  assert.equal(
    isCodexCustomProvider(codexSpec(), { home: emptyHome, platform: 'win32', env: { openai_base_url: 'http://127.0.0.1:7777/v1' } }),
    true,
  )

  // Relative CODEX_HOME fails closed.
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: { CODEX_HOME: 'relative-codex' } }), false)

  // Hot-edit toggles cache cleanly between custom and official.
  writeFresh(file, 'model_provider = "openai"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
  writeFresh(file, 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "http://127.0.0.1:4000/v1"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
  writeFresh(file, 'model_provider = "openai"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
})

test('Codex oversized or non-file config.toml fails closed and isolated profile never reads global home', (t) => {
  const { root, home, codexHome } = makeSandbox(t)
  writeFresh(join(codexHome, 'config.toml'), 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "http://127.0.0.1:5000/v1"\n')

  // Isolated profile without profileDir or CODEX_HOME never reads global ~/.codex.
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true }), { home, env: {} }), false)

  // Oversized config.toml fails closed.
  const bigDir = join(root, 'big-codex')
  mkdirSync(bigDir, { recursive: true })
  writeFresh(join(bigDir, 'config.toml'), `model_provider = "custom"\n[model_providers.custom]\nbase_url = "http://127.0.0.1:5000/v1"\n# ${'a'.repeat(256 * 1024)}\n`)
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir: bigDir }), { home, env: {} }), false)

  // Directory named config.toml fails closed.
  const dirConfig = join(root, 'dir-codex')
  mkdirSync(join(dirConfig, 'config.toml'), { recursive: true })
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir: dirConfig }), { home, env: {} }), false)
})

test('Claude custom provider detection inspects spec.env and settings.json while ignoring stripped host ANTHROPIC_* env', (t) => {
  const { root, home, claudeHome } = makeSandbox(t)
  const settingsFile = join(claudeHome, 'settings.json')

  // Host process.env ANTHROPIC_* are stripped by cleanEnv() before spawning Claude Code.
  assert.equal(
    isClaudeCustomProvider(claudeSpec(), {
      home,
      env: {
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_AUTH_TOKEN: 'sk-ignored-from-host',
        ANTHROPIC_API_KEY: 'sk-ignored-from-host',
      },
    }),
    false,
  )

  // Explicit spec.env overrides reach the CLI directly.
  assert.equal(isClaudeCustomProvider(claudeSpec({ env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' } }), { home, env: {} }), true)
  assert.equal(isClaudeCustomProvider(claudeSpec({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }), { home, env: {} }), false)
  assert.equal(isClaudeCustomProvider(claudeSpec({ env: { ANTHROPIC_AUTH_TOKEN: 'tok' } }), { home, env: {} }), true)
  assert.equal(isClaudeCustomProvider(claudeSpec({ env: { ANTHROPIC_API_KEY: 'key' } }), { home, env: {} }), true)

  // $CLAUDE_CONFIG_DIR/settings.json reaches Claude Code even when host env is stripped.
  writeFresh(settingsFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), true)
  assert.equal(isCustomProviderRoute(claudeSpec(), { home, env: {} }), true)

  writeFresh(settingsFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), false)

  writeFresh(settingsFile, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'third-party-token' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), true)

  writeFresh(settingsFile, JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-api-key' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), true)

  writeFresh(settingsFile, JSON.stringify({ apiKeyHelper: 'node /opt/get-key.js' }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), true)

  // Malformed or non-object JSON fails closed.
  writeFresh(settingsFile, '{bad json')
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), false)
  writeFresh(settingsFile, '["not-an-object"]')
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), false)

  // Isolated profile reads only its own CLAUDE_CONFIG_DIR and never falls back to global ~/.claude.
  writeFresh(settingsFile, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'global-token' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec({ profile: true }), { home, env: {} }), false)
  const profileDir = join(root, 'claude-profile')
  mkdirSync(profileDir, { recursive: true })
  writeFresh(join(profileDir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://proxy.example/anthropic' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec({ profile: true, profileDir }), { home, env: {} }), true)

  // Relative CLAUDE_CONFIG_DIR fails closed.
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: { CLAUDE_CONFIG_DIR: 'rel-claude' } }), false)

  // Non-Codex/non-Claude ACP routes are not flagged.
  assert.equal(isCustomProviderRoute({ kind: 'acp', id: 'antigravity' }, { home, env: {} }), false)
  assert.equal(isCustomProviderRoute({ kind: 'acp', id: 'grok-cli' }, { home, env: {} }), false)
})

test('Codex $CODEX_HOME/.env OPENAI_BASE_URL overrides config and inherited env with platform case rules and profile isolation', (t) => {
  const { root, home, codexHome } = makeSandbox(t, 'dsb-4081-dotenv-')
  const configFile = join(codexHome, 'config.toml')
  const envFile = join(codexHome, '.env')

  // Missing config.toml + custom .env.
  writeFresh(envFile, 'OPENAI_BASE_URL=http://127.0.0.1:4000/v1 # local proxy\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Official config.toml + custom .env with export and quotes.
  writeFresh(configFile, 'model_provider = "openai"\n')
  writeFresh(envFile, 'export OPENAI_BASE_URL="https://api.tokenplus.cn/v1"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Empty .env value clears host proxy OPENAI_BASE_URL.
  writeFresh(envFile, 'OPENAI_BASE_URL=\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: { OPENAI_BASE_URL: 'http://127.0.0.1:4000/v1' } }), false)

  // Official .env value overrides host proxy OPENAI_BASE_URL.
  writeFresh(envFile, 'OPENAI_BASE_URL=\'https://api.openai.com/v1\'\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: { OPENAI_BASE_URL: 'http://127.0.0.1:4000/v1' } }), false)

  // Custom provider requiring OpenAI auth without base_url honors .env override.
  writeFresh(configFile, 'model_provider = "my-openai"\n[model_providers.my-openai]\nrequires_openai_auth = true\n')
  writeFresh(envFile, 'OPENAI_BASE_URL=http://127.0.0.1:4100/v1\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Case rules: POSIX ignores lowercase openai_base_url; win32 matches case-insensitively.
  writeFresh(configFile, 'model_provider = "openai"\n')
  writeFresh(envFile, 'openai_base_url=http://127.0.0.1:4200/v1\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, platform: 'linux', env: {} }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, platform: 'win32', env: {} }), true)

  // Isolated profile reads only its own CODEX_HOME/.env and never leaks global ~/.codex/.env.
  writeFresh(envFile, 'OPENAI_BASE_URL=http://127.0.0.1:4300/v1\n')
  const profileDir = join(root, 'codex-profile')
  mkdirSync(profileDir, { recursive: true })
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir }), { home, env: {} }), false)
  writeFresh(join(profileDir, '.env'), 'OPENAI_BASE_URL=http://127.0.0.1:4400/v1\n')
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir }), { home, env: {} }), true)
})

test('Claude project-level .claude/settings.json and settings.local.json override user settings within the git repo boundary', (t) => {
  const { root, home, claudeHome } = makeSandbox(t, 'dsb-4081-claude-proj-')
  const userSettings = join(claudeHome, 'settings.json')
  writeFresh(userSettings, JSON.stringify({ env: {} }))

  const outerDir = join(root, 'outer')
  const repoDir = join(outerDir, 'repo')
  const subDir = join(repoDir, 'packages', 'app')
  mkdirSync(join(outerDir, '.claude'), { recursive: true })
  mkdirSync(join(repoDir, '.git'), { recursive: true })
  mkdirSync(join(repoDir, '.claude'), { recursive: true })
  mkdirSync(join(subDir, '.claude'), { recursive: true })

  // Ancestor outside .git must not leak into the repo.
  writeFresh(join(outerDir, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://outer-proxy.example/v1' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), false)

  // Repo-root .claude/settings.json applies to subdirectories.
  writeFresh(join(repoDir, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://repo-proxy.example/v1' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), true)

  // Subdir .claude/settings.local.json can override back to official endpoint.
  writeFresh(join(subDir, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), false)

  // Project-level ANTHROPIC_AUTH_TOKEN and apiKeyHelper also mark custom.
  writeFresh(join(subDir, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'proj-token' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), true)
  writeFresh(join(subDir, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: '' }, apiKeyHelper: 'node helper.js' }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), true)

  // User custom setting can be cleared back to official by project settings.local.json.
  writeFresh(userSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://user-proxy.example/v1' } }))
  writeFresh(join(repoDir, '.claude', 'settings.json'), JSON.stringify({ env: {} }))
  writeFresh(join(subDir, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: '' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), false)
})
