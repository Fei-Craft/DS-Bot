// Thin child host for the official @tencent-ai/agent-harness npm package:
// it assembles the harness in-process from the user's external install (never
// a vendored copy of the desktop bundle) and serves the wire protocol on
// stdio, the same channel shape as the official binary. argv:
//   workbuddy-child-host.mjs <packageRoot> <product-overlay.json> <configDir>
// Anything on stdout that is not a protocol frame is a protocol violation of
// the library, so diagnostics stay on stderr.
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'

const [packageRoot, productOverlayPath, configDir] = process.argv.slice(2)
if (![packageRoot, productOverlayPath, configDir].every(path => path && isAbsolute(path))) {
  process.stderr.write('usage: workbuddy-child-host.mjs <packageRoot> <product-overlay.json> <configDir>\n')
  process.exit(2)
}

const bootedAt = Date.now()
process.stderr.write(`[workbuddy-child-host] booting pid ${process.pid}\n`)

try {
  const require = createRequire(join(packageRoot, 'lib', 'server', 'public.js'))
  const { createHarness } = require(join(packageRoot, 'lib', 'server', 'public.js'))
  const { serveStdio } = require(join(packageRoot, 'lib', 'transport', 'stdio.js'))

  const { schemaVersion, kind, ...productConfig } = JSON.parse(readFileSync(productOverlayPath, 'utf8'))
  if (schemaVersion !== 1 || kind !== 'overlay') throw new Error('Invalid WorkBuddy product overlay')

  const harness = await createHarness({
    host: {
      ideName: 'DS Bot',
      ideType: 'Desktop',
      ideVersion: process.env.DSH_VERSION ?? '1.0.0',
      extName: 'dsbot-local-agent',
      extVersion: process.env.DSH_VERSION ?? '1.0.0',
      userAgent: 'dsbot',
    },
    productConfig,
    configDir,
    strictMcpConfig: true,
    // The harness runtime resolves ripgrep through a native binding that is not
    // shipped in the Windows npm package (ERR_DLOPEN_FAILED on the bundled
    // binary). The package carries the standalone ripgrep for exactly this
    // mapping; other assets keep their defaults.
    resolveRuntimeAssetPath(asset, defaultPath) {
      if (asset === 'ripgrep') {
        // The vendor tree is laid out per platform and architecture. An
        // architecture the package does not ship falls back to the harness's own
        // default rather than handing it a binary it cannot execute.
        const binary = process.platform === 'win32' ? 'rg.exe' : 'rg'
        const candidate = join(packageRoot, 'cli', 'vendor', 'ripgrep', `${process.arch}-${process.platform}`, binary)
        if (existsSync(candidate)) return candidate
      }
      return defaultPath
    },
  })

  const lifecycle = serveStdio(harness)
  process.stderr.write(`[workbuddy-child-host] serving stdio in ${Date.now() - bootedAt}ms\n`)

  let closing = false
  const closeAndExit = async (code = 0) => {
    if (closing) return
    closing = true
    try { await lifecycle?.close?.() } catch {}
    try { await harness.close() } catch {}
    process.exit(code)
  }
  process.stdin.once('end', () => { void closeAndExit(0) })
  process.once('SIGTERM', () => { void closeAndExit(0) })
  process.once('SIGINT', () => { void closeAndExit(0) })
  harness.closed?.then(() => process.exit(0), () => process.exit(1))
} catch (error) {
  process.stderr.write(`[workbuddy-child-host] fatal: ${error?.stack ?? error}\n`)
  process.exit(1)
}
