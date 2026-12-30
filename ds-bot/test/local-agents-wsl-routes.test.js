import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  WSL_ROUTE_PREFIX,
  encodeWslRoute,
  formatWslEngineName,
  isValidWslDistroName,
  isWslRoute,
  parseWslRoute,
} from '../src/shared/wsl-route.js'
import {
  AGENT_BADGES,
  agentAvatar,
  badgeOf,
  botEngineOf,
  engineOfRef,
  fallbackRouteName,
  isEngineSwitch,
  isLocalRoute,
  logoOf,
  modelsFor,
  routeOf,
  splitProfileRoute,
  wslDistributionOf,
} from '../src/shared/agent-routes.js'
import { avatarAfter, createPayload, engineSwitchPatch, startModel } from '../src/client/bot-draft.js'
import { ZH } from '../src/client/locales/zh.js'
import { DE } from '../src/client/locales/de.js'
import { ES } from '../src/client/locales/es.js'
import { FR } from '../src/client/locales/fr.js'
import { JA } from '../src/client/locales/ja.js'
import { KO } from '../src/client/locales/ko.js'
import {
  ALL_BUILT_IN_ENGINE_IDS,
  DEBIAN_OPENCODE_ROUTE,
  MALFORMED_DISTRO_NAMES,
  UBUNTU_CLAUDE_ROUTE,
  UBUNTU_HEX,
  UBUNTU_OPENCODE_ROUTE,
} from './fixtures/wsl-agents/samples.js'

test('encodeWslRoute and parseWslRoute round-trip Ubuntu, spaces, case, and Unicode distros for all 24 built-in engines', () => {
  assert.equal(WSL_ROUTE_PREFIX, 'local-wsl-')
  assert.equal(UBUNTU_OPENCODE_ROUTE, `local-wsl-${UBUNTU_HEX}-opencode`)

  const distros = ['Ubuntu', 'Ubuntu-24.04', 'My Ubuntu 24.04', 'Debian', '开发机 Ubuntu', 'Arch_Linux.1']
  for (const distro of distros) {
    assert.equal(isValidWslDistroName(distro), true, `valid distro ${JSON.stringify(distro)}`)
    for (const engineId of ALL_BUILT_IN_ENGINE_IDS) {
      const provider = encodeWslRoute(distro, engineId)
      assert.ok(provider && provider.startsWith(WSL_ROUTE_PREFIX))
      const parsed = parseWslRoute(provider)
      assert.deepEqual(parsed, {
        distribution: distro,
        engineId,
        engineRoute: `local-${engineId}`,
        provider,
      })
      assert.equal(isWslRoute(provider), true)
      assert.equal(isLocalRoute(`${provider}/default`), true)
      assert.equal(wslDistributionOf(`${provider}/default`), distro)

      // Multi-segment model refs split only on the first '/'.
      const multiSeg = `${provider}/anthropic/claude-sonnet-4-5`
      assert.deepEqual(parseWslRoute(multiSeg), parsed)
      assert.equal(routeOf(multiSeg), provider)
      assert.equal(engineOfRef(multiSeg), provider)
      assert.equal(isLocalRoute(multiSeg), true)
      assert.equal(wslDistributionOf(multiSeg), distro)
    }
  }
})

test('parseWslRoute and encodeWslRoute reject malformed distros, bad hex, profiles, custom ids, paths, and options', () => {
  for (const badDistro of MALFORMED_DISTRO_NAMES) {
    assert.equal(isValidWslDistroName(badDistro), false, `reject distro ${JSON.stringify(badDistro)}`)
    assert.equal(encodeWslRoute(badDistro, 'opencode'), null)
  }

  for (const badEngine of ['', 'Opencode', '-claude', 'acp-custom', 'wsl-nested', 'claude@work', 'claude/sub', 'claude\\sub', 'a'.repeat(65)]) {
    assert.equal(encodeWslRoute('Ubuntu', badEngine), null, `reject engine ${badEngine}`)
  }

  const badRoutes = [
    '',
    null,
    undefined,
    'local-opencode',
    'local-claude-code@work',
    'local-acp-custom',
    `local-wsl-${UBUNTU_HEX}-opencode@work`,
    `local-wsl-${UBUNTU_HEX.toUpperCase()}-opencode`, // uppercase hex
    `local-wsl-${UBUNTU_HEX}a-opencode`, // odd-length hex
    'local-wsl--opencode', // empty hex
    `local-wsl-${UBUNTU_HEX}-`, // empty engine
    `local-wsl-${UBUNTU_HEX}`, // missing engine dash
    'local-wsl-zzzz-opencode', // non-hex
    'local-wsl-fffe-opencode', // invalid UTF-8 bytes
    'local-wsl-2d64-opencode', // '-d' option prefix
    'local-wsl-2e2e-opencode', // '..'
    'local-wsl-2e-opencode', // '.'
    'local-wsl-612f62-opencode', // 'a/b'
    'local-wsl-615c62-opencode', // 'a\b'
    'local-wsl-610062-opencode', // NUL byte
    'local-wsl-2061-opencode', // leading space
    'local-wsl-6120-opencode', // trailing space
    `local-wsl-${'61'.repeat(513)}-opencode`, // exceeds byte bound
    `local-wsl-${UBUNTU_HEX}-acp-custom`, // custom agent id
    `local-wsl-${UBUNTU_HEX}-wsl-foo`, // nested wsl id
    `local-wsl-${UBUNTU_HEX}-../opencode`, // path traversal in engine
    `local-wsl-${UBUNTU_HEX}-opencode\\bad`,
  ]
  for (const route of badRoutes) {
    assert.equal(parseWslRoute(route), null, `parseWslRoute rejects ${String(route)}`)
    assert.equal(isWslRoute(route), false)
  }

  // Unknown built-in engine id is rejected by agent-routes badge/isLocalRoute even if syntactically valid.
  const unknownEngine = encodeWslRoute('Ubuntu', 'not-a-real-engine')
  assert.ok(unknownEngine)
  assert.equal(badgeOf(unknownEngine), undefined)
  assert.equal(isLocalRoute(`${unknownEngine}/default`), false)
  assert.equal(wslDistributionOf(`${unknownEngine}/default`), undefined)
})

test('agent-routes resolves logos/badges to base engine while isolating models, engine switching, and profiles per full provider', () => {
  // Badge, logo, and avatar inherit from base CLI; full ref with slash does not match bare badgeOf.
  assert.deepEqual(badgeOf(UBUNTU_OPENCODE_ROUTE), AGENT_BADGES.opencode)
  assert.deepEqual(badgeOf(UBUNTU_CLAUDE_ROUTE), AGENT_BADGES['claude-code'])
  assert.equal(logoOf(UBUNTU_OPENCODE_ROUTE), logoOf('local-opencode'))
  assert.deepEqual(agentAvatar(UBUNTU_OPENCODE_ROUTE), agentAvatar('local-opencode'))
  assert.equal(badgeOf(`${UBUNTU_OPENCODE_ROUTE}/default`), undefined)

  // WSL routes are never treated as profile routes.
  assert.equal(splitProfileRoute(UBUNTU_OPENCODE_ROUTE), null)
  assert.equal(splitProfileRoute(`${UBUNTU_OPENCODE_ROUTE}@work`), null)

  // Models are strictly isolated by full provider across Windows native, Ubuntu WSL, and Debian WSL.
  const catalog = [
    { ref: 'ds/chat', provider: 'ds', name: 'Chat' },
    { ref: 'local-opencode/default', provider: 'local-opencode', name: 'CLI default' },
    { ref: `${UBUNTU_OPENCODE_ROUTE}/default`, provider: UBUNTU_OPENCODE_ROUTE, name: 'CLI default' },
    { ref: `${UBUNTU_OPENCODE_ROUTE}/anthropic/claude-sonnet`, provider: UBUNTU_OPENCODE_ROUTE, name: 'Sonnet' },
    { ref: `${DEBIAN_OPENCODE_ROUTE}/default`, provider: DEBIAN_OPENCODE_ROUTE, name: 'CLI default' },
  ]
  assert.deepEqual(modelsFor(catalog, undefined).map(m => m.ref), ['ds/chat'])
  assert.deepEqual(modelsFor(catalog, 'local-opencode/default').map(m => m.ref), ['local-opencode/default'])
  assert.deepEqual(modelsFor(catalog, `${UBUNTU_OPENCODE_ROUTE}/default`).map(m => m.ref), [
    `${UBUNTU_OPENCODE_ROUTE}/default`,
    `${UBUNTU_OPENCODE_ROUTE}/anthropic/claude-sonnet`,
  ])
  assert.deepEqual(modelsFor(catalog, `${DEBIAN_OPENCODE_ROUTE}/default`).map(m => m.ref), [
    `${DEBIAN_OPENCODE_ROUTE}/default`,
  ])

  // Switching between Windows native, Ubuntu WSL, Debian WSL, or Model API is an engine switch;
  // switching models within the same WSL provider is not.
  const ubuntuBot = { id: 'b1', model: `${UBUNTU_OPENCODE_ROUTE}/default` }
  assert.equal(botEngineOf(ubuntuBot), UBUNTU_OPENCODE_ROUTE)
  assert.equal(isEngineSwitch(ubuntuBot, `${UBUNTU_OPENCODE_ROUTE}/anthropic/claude-sonnet`), false)
  assert.equal(isEngineSwitch(ubuntuBot, 'local-opencode/default'), true)
  assert.equal(isEngineSwitch(ubuntuBot, `${DEBIAN_OPENCODE_ROUTE}/default`), true)
  assert.equal(isEngineSwitch(ubuntuBot, 'ds/chat'), true)

  assert.equal(formatWslEngineName('OpenCode', 'Ubuntu'), 'OpenCode · WSL · Ubuntu')
  assert.equal(formatWslEngineName('OpenCode', ''), 'OpenCode')
  assert.equal(fallbackRouteName(UBUNTU_OPENCODE_ROUTE), 'opencode · WSL · Ubuntu')
  assert.equal(fallbackRouteName('local-opencode'), 'local-opencode')
})

test('bot-draft helpers handle WSL routes without leaking into default API model selection', () => {
  const roster = {
    defaultModel: 'ds/chat',
    prefs: {},
    models: [
      { ref: `${UBUNTU_OPENCODE_ROUTE}/default`, provider: UBUNTU_OPENCODE_ROUTE, name: 'CLI default' },
      { ref: 'ds/chat', provider: 'ds', name: 'DeepSeek Chat' },
    ],
  }
  assert.equal(startModel(roster), 'ds/chat')

  const payload = createPayload({
    name: 'LinuxCoder',
    look: { shape: 'orb', color: 'blue' },
    model: `${UBUNTU_OPENCODE_ROUTE}/default`,
    workDir: '/home/user/Proj',
    extraDirs: ['/home/user/proj', '\\\\wsl.localhost\\Ubuntu\\home\\user\\docs'],
  })
  assert.equal(payload.model, `${UBUNTU_OPENCODE_ROUTE}/default`)
  assert.equal(payload.avatar.image, agentAvatar('local-opencode').image)
  assert.equal(payload.workDir, '/home/user/Proj')
  assert.deepEqual(payload.extraDirs, ['/home/user/proj', '\\\\wsl.localhost\\Ubuntu\\home\\user\\docs'])

  const bot = {
    id: 'b1',
    model: `${UBUNTU_OPENCODE_ROUTE}/default`,
    avatar: { shape: 'orb', image: agentAvatar(UBUNTU_OPENCODE_ROUTE).image },
  }
  const toClaude = engineSwitchPatch(bot, `${UBUNTU_CLAUDE_ROUTE}/default`)
  assert.equal(toClaude.changeEngine, true)
  assert.equal(toClaude.avatar.image, agentAvatar('local-claude-code').image)

  const toApi = avatarAfter(bot, 'ds/chat')
  assert.deepEqual(toApi, { avatar: { shape: 'orb' } })
})

test('all 6 locales provide translations and preserve placeholders for WSL UI keys', () => {
  const keys = [
    { key: 'Install an agent CLI inside your running Linux environment, then refresh.', placeholders: [] },
    { key: 'e.g. {win} or {wsl}', placeholders: ['{win}', '{wsl}'] },
    { key: 'One folder per line (e.g. {win} or {wsl})', placeholders: ['{win}', '{wsl}'] },
    { key: 'Supports Windows folders, {wsl}, or /home/… and ~/… paths.', placeholders: ['{wsl}'] },
  ]
  for (const [lang, dict] of Object.entries({ zh: ZH, de: DE, es: ES, fr: FR, ja: JA, ko: KO })) {
    for (const { key, placeholders } of keys) {
      assert.equal(Object.hasOwn(dict, key), true, `${lang} defines "${key}"`)
      assert.ok(typeof dict[key] === 'string' && dict[key].trim().length > 0, `${lang} non-empty for "${key}"`)
      for (const token of placeholders) {
        assert.ok(dict[key].includes(token), `${lang} preserves ${token} in "${key}"`)
      }
    }
  }
})
