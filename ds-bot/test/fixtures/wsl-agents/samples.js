// Shared test fixtures and test vectors for WSL2 Local Agents suites.
import { AGENT_BADGES } from '../../../src/shared/agent-routes.js'
import { encodeWslRoute } from '../../../src/shared/wsl-route.js'

export function encodeUtf16Le(text, { bom = true } = {}) {
  const body = Buffer.from(text, 'utf16le')
  return bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body
}

export function encodeUtf8(text, { bom = false } = {}) {
  const body = Buffer.from(text, 'utf8')
  return bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body
}

export const SAMPLE_VERBOSE_EN = [
  '  NAME                   STATE           VERSION',
  '* Ubuntu                 Running         2',
  '  docker-desktop         Running         2',
  '  docker-desktop-data    Stopped         2',
  '  rancher-desktop        Running         2',
  '  podman-machine-default Running         2',
  '  Ubuntu-Recovery        Stopped         2',
  '  Legacy-WSL1            Running         1',
  '  Debian                 Running         2',
  '  My Ubuntu 24.04        Running         2',
  '',
].join('\r\n')

export const SAMPLE_RUNNING_QUIET_EN = [
  'Ubuntu',
  'docker-desktop',
  'rancher-desktop',
  'podman-machine-default',
  'Legacy-WSL1',
  'Debian',
  'My Ubuntu 24.04',
  '',
].join('\r\n')

export const SAMPLE_VERBOSE_ZH = [
  '  名称                   状态            版本',
  '* Ubuntu                 正在运行        2',
  '  开发机 Ubuntu          正在运行        2',
  '  Ubuntu-Recovery        已停止          2',
  '  docker-desktop         正在运行        2',
  '',
].join('\r\n')

export const SAMPLE_RUNNING_QUIET_ZH = [
  'Ubuntu',
  '开发机 Ubuntu',
  'docker-desktop',
  '',
].join('\r\n')

export const MALFORMED_DISTRO_NAMES = [
  '',
  '   ',
  ' Ubuntu',
  'Ubuntu ',
  '-d',
  '--exec',
  '.',
  '..',
  'Ubuntu/evil',
  'Ubuntu\\evil',
  'Ubuntu\x00null',
  'Ubuntu\nnewline',
  'Ubuntu\rcr',
  'Ubuntu\ttab',
  'a'.repeat(129),
]

export const ALL_BUILT_IN_ENGINE_IDS = Object.keys(AGENT_BADGES)

export const UBUNTU_HEX = '5562756e7475'
export const UBUNTU_OPENCODE_ROUTE = encodeWslRoute('Ubuntu', 'opencode')
export const UBUNTU_CLAUDE_ROUTE = encodeWslRoute('Ubuntu', 'claude-code')
export const UBUNTU_CODEX_ROUTE = encodeWslRoute('Ubuntu', 'codex-cli')
export const DEBIAN_OPENCODE_ROUTE = encodeWslRoute('Debian', 'opencode')
