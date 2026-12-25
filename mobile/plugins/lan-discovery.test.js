const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const test = require('node:test')

const modulePath = join(__dirname, 'android-native', 'DsBotLanDiscoveryModule.kt')
const source = readFileSync(modulePath, 'utf8')

test('DsBotLanDiscoveryModule excludes cellular, VPN, and tethering interface names while allowing Wi-Fi/Ethernet', () => {
  const match = source.match(/private val EXCLUDED_IFACE = Regex\("((?:[^"\\]|\\.)+)",\s*RegexOption\.IGNORE_CASE\)/)
  assert.ok(match, 'EXCLUDED_IFACE regex literal found')
  // Kotlin string literal escapes (\\d -> \d) unescape cleanly for JS RegExp construction.
  const pattern = match[1].replace(/\\\\/g, '\\')
  const excluded = new RegExp(pattern, 'i')

  for (const name of [
    'lo', 'lo0', 'tun0', 'tap0', 'wg0', 'tailscale0',
    'rmnet_data0', 'v4-rmnet0', 'ccmni0', 'v4-ccmni1', 'wwan0', 'seth_lte0',
    'pdp0', 'epdg0', 'ipsec0', 'ppp0', 'swlan0', 'ap0', 'rndis0', 'rndis0-1',
    'docker0', 'veth1', 'br-abcdef', 'dummy0',
  ]) {
    assert.equal(excluded.test(name), true, `expected ${name} to be excluded`)
  }
  for (const name of ['wlan0', 'wlan1', 'eth0', 'en0']) {
    assert.equal(excluded.test(name), false, `expected ${name} to remain eligible`)
  }
})

test('DsBotLanDiscoveryModule gates NetworkInterface fallback on cm absence/failure and bounds API 34+ registrations', () => {
  // ConnectivityManager reporting zero Wi-Fi/Ethernet subnets (cellular/VPN-only) must not
  // trigger raw NetworkInterface enumeration.
  assert.match(source, /fun shouldUseInterfaceFallback\(hasConnectivityManager: Boolean, connectivityManagerFailed: Boolean\): Boolean \{\s*return !hasConnectivityManager \|\| connectivityManagerFailed/)
  assert.match(source, /if \(shouldUseInterfaceFallback\(cm != null, connectivityManagerFailed\)\)/)
  assert.doesNotMatch(source, /if \(seen\.isEmpty\(\)\) \{\s*val interfaces/)
  assert.match(source, /isExcludedInterface\(name\)/)

  // API 34+ registration cap and synchronized check/register/track with finish() draining under lock.
  assert.match(source, /MAX_RESOLVE_CALLBACKS = 16/)
  assert.match(source, /if \(finished\.get\(\) \|\| api34Callbacks\.size >= MAX_RESOLVE_CALLBACKS\) return\s*runCatching \{\s*nsd\.registerServiceInfoCallback\(service, resolveExecutor, callback\)\s*api34Callbacks\.add\(callback\)/)
  const lockIdx = source.indexOf('if (finished.get() || api34Callbacks.size >= MAX_RESOLVE_CALLBACKS)')
  const syncBeforeIdx = source.lastIndexOf('synchronized(lock) {', lockIdx)
  const syncCloseIdx = source.indexOf('\n          }', lockIdx)
  assert.ok(syncBeforeIdx !== -1 && syncCloseIdx > lockIdx, 'registration and tracking stay inside one synchronized(lock) block')
})
