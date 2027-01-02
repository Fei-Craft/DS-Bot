import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  classifyHostScope,
  isLocalRelayHost,
  isLoopbackHost,
  isLoopbackOrUnspecifiedHost,
  isTailscaleCgnatHost,
  normalizeHost,
} from '../src/local-host.ts'

test('isLocalRelayHost matches Kotlin DsBotRelaySockets rules across loopback, RFC1918, link-local, CGNAT, and IPv6 ULA', () => {
  const allowed = [
    // Loopback
    'localhost',
    'LOCALHOST',
    'ws://localhost:8789/v1/link',
    '127.0.0.1',
    '127.0.0.2',
    '127.255.255.254',
    'ws://127.0.0.1:8789/v1/link',
    '::1',
    '[::1]',
    'ws://[::1]:8789/v1/link',
    'ws://[0:0:0:0:0:0:0:1]:8789/v1/link',
    // RFC1918
    '10.0.0.1',
    '10.0.2.2',
    '10.255.255.255',
    '172.16.0.1',
    '172.24.10.20',
    '172.31.255.254',
    '192.168.0.1',
    '192.168.1.42',
    'ws://192.168.1.42:8789/v1/link',
    // Link-local
    '169.254.0.1',
    '169.254.255.254',
    // CGNAT / Tailscale
    '100.64.0.1',
    '100.100.100.100',
    '100.127.255.254',
    'ws://100.64.1.2:8789/v1/link',
    // IPv6 ULA fc00::/7
    'fc00::1',
    'FC00::1',
    '[fc00::1]',
    'fd00::2',
    '[FD12:3456:789A::1]',
    'ws://[fd00::2]:8789/v1/link',
  ]
  for (const input of allowed) {
    assert.equal(isLocalRelayHost(input), true, `expected local relay host: ${input}`)
  }
})

test('isLocalRelayHost rejects public IPs, out-of-range octets, non-ULA IPv6, leading zeros, and malformed strings', () => {
  const rejected = [
    '',
    ' ',
    ' 127.0.0.1',
    '127.0.0.1 ',
    'relay.dsbot.app',
    'wss://relay.dsbot.app/v1/link',
    '192.168.1.2.example',
    'localhost.example',
    'localhost.',
    '1.1.1.1',
    '8.8.8.8',
    '0.0.0.0',
    '::',
    '172.15.255.255',
    '172.32.0.1',
    '192.167.1.1',
    '192.169.1.1',
    '169.253.1.1',
    '169.255.1.1',
    '100.63.255.255',
    '100.128.0.1',
    // Strict 0..255 IPv4 octet enforcement (fixes old \d{1,3} bug)
    '192.168.1.256',
    '192.168.1.999',
    '10.0.0.300',
    '127.0.0.-1',
    '127.0.0.+1',
    '10.0.0.01',
    '010.0.0.1',
    '127.0.0.1e0',
    '10.0.1',
    '10.0.0.1.2',
    // Non-ULA IPv6 (Kotlin intentionally excludes link-local fe80:: and global unicast)
    '2001:db8::1',
    '[2001:db8::1]',
    'fe80::1',
    '[fe80::2]',
    '[febf::2]',
    'fbff::1',
    '::ffff:127.0.0.1',
    '::127.0.0.1',
    // Malformed brackets / non-IPv6 starting with fd00:
    '[::1',
    '::1]',
    'fd00:evil.example',
    'user@10.0.2.2',
    '127.0.0.1/path',
    'ws://[::1',
  ]
  for (const input of rejected) {
    assert.equal(isLocalRelayHost(input), false, `expected rejected host: ${input}`)
  }
})

test('normalizeHost, isLoopbackHost, isLoopbackOrUnspecifiedHost, isTailscaleCgnatHost, and classifyHostScope behave consistently', () => {
  assert.equal(normalizeHost('ws://[FD00::1]:8789/v1/link'), 'fd00::1')
  assert.equal(normalizeHost('[::1'), '')
  assert.equal(normalizeHost('127.0.0.1]'), '')

  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('127.42.0.1'), true)
  assert.equal(isLoopbackHost('ws://localhost:8789/v1/link'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('ws://[::ffff:127.0.0.1]:8789/v1/link'), true)
  assert.equal(isLoopbackHost('ws://[::127.0.0.1]:8789/v1/link'), true)
  assert.equal(isLoopbackHost('0.0.0.0'), false)
  assert.equal(isLoopbackHost('192.168.1.10'), false)

  // Host-plugin defense blocks localhost subdomains, unspecified addresses, and IPv4-mapped loopback.
  assert.equal(isLoopbackOrUnspecifiedHost('foo.localhost'), true)
  assert.equal(isLoopbackOrUnspecifiedHost('localhost.'), true)
  assert.equal(isLoopbackOrUnspecifiedHost('0.0.0.0'), true)
  assert.equal(isLoopbackOrUnspecifiedHost('[::]'), true)
  assert.equal(isLoopbackOrUnspecifiedHost('ws://[::ffff:127.0.0.1]:8789/v1/link'), true)
  assert.equal(isLoopbackOrUnspecifiedHost('ws://[::127.0.0.1]:8789/v1/link'), true)
  assert.equal(isLoopbackOrUnspecifiedHost('::127.255.255.254'), true)
  assert.equal(isLoopbackOrUnspecifiedHost('ws://192.168.1.42:8789/v1/link'), false)

  assert.equal(isTailscaleCgnatHost('ws://100.64.10.20:8789/v1/link'), true)
  assert.equal(isTailscaleCgnatHost('ws://[::ffff:100.64.1.2]:8789/v1/link'), true)
  assert.equal(isTailscaleCgnatHost('100.128.0.1'), false)

  assert.equal(classifyHostScope('ws://127.0.0.1:8789/v1/link'), 'loopback')
  assert.equal(classifyHostScope('ws://[::1]:8789/v1/link'), 'loopback')
  assert.equal(classifyHostScope('ws://foo.localhost:8789/v1/link'), 'loopback')
  assert.equal(classifyHostScope('ws://localhost.:8789/v1/link'), 'loopback')
  assert.equal(classifyHostScope('ws://0.0.0.0:8789/v1/link'), 'loopback')
  assert.equal(classifyHostScope('ws://[::]:8789/v1/link'), 'loopback')
  assert.equal(classifyHostScope('ws://[::ffff:127.0.0.1]:8789/v1/link'), 'loopback')
  assert.equal(classifyHostScope('ws://[::127.0.0.1]:8789/v1/link'), 'loopback')
  assert.equal(classifyHostScope('ws://100.77.1.2:8789/v1/link'), 'vpn')
  assert.equal(classifyHostScope('ws://[::ffff:100.64.1.2]:8789/v1/link'), 'vpn')
  assert.equal(classifyHostScope('ws://192.168.1.42:8789/v1/link'), 'lan')
  assert.equal(classifyHostScope('ws://[::ffff:192.168.1.10]:8789/v1/link'), 'lan')
  assert.equal(classifyHostScope('ws://[::ffff:10.0.0.5]:8789/v1/link'), 'lan')
  assert.equal(classifyHostScope('ws://[fd00::1]:8789/v1/link'), 'lan')
  assert.equal(classifyHostScope('ws://[::ffff:8.8.8.8]:8789/v1/link'), 'wan')
  assert.equal(classifyHostScope('wss://relay.dsbot.app/v1/link'), 'wan')
  assert.equal(classifyHostScope(''), 'wan')
})

test('DsBotRelaySockets.kt rules stay aligned with link/src/local-host.ts', () => {
  const kotlin = readFileSync(new URL('../../mobile/plugins/android-native/DsBotRelaySockets.kt', import.meta.url), 'utf8')
  assert.match(kotlin, /Regex\("\^f\[cd\]\[0-9a-f\]\{2\}:"\)/)
  assert.match(kotlin, /a == 10 \|\| a == 127 \|\| \(a == 192 && b == 168\) \|\| \(a == 172 && b in 16\.\.31\)/)
  assert.match(kotlin, /\(a == 169 && b == 254\) \|\| \(a == 100 && b in 64\.\.127\)/)
})
