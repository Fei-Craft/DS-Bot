// Lint the entire repository strictly with the pinned oxlint installed by
// `npm run harness` in ds-bot/dev/harness (or a deepseek-harness checkout via
// DSH_HARNESS or sibling checkout), so no duplicate linter install is needed.
// Usage: node scripts/lint.mjs [<oxlint options or paths>]
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const candidates = [
  process.env.DSH_HARNESS,
  join(root, 'ds-bot', 'dev', 'harness'),
  join(root, 'deepseek-harness'),
]
try {
  const common = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim()
  candidates.push(join(dirname(common), 'deepseek-harness'))
} catch {}

// Node runs oxlint's own script: on Windows it cannot spawn the .cmd shim in node_modules/.bin
// without a shell.
const bin = candidates.filter(Boolean).map(dir => join(dir, 'node_modules', 'oxlint', 'bin', 'oxlint')).find(existsSync)
if (!bin) {
  console.error('lint: no oxlint found; run `npm run harness` in ds-bot/, or set DSH_HARNESS to a deepseek-harness checkout')
  process.exit(2)
}

const extraArgs = process.argv.slice(2)
const hasTarget = extraArgs.some(arg => !arg.startsWith('-'))
const targets = hasTarget ? [] : ['.']
const result = spawnSync(
  process.execPath,
  [bin, '-c', '.oxlintrc.json', '--deny-warnings', ...extraArgs, ...targets],
  { cwd: root, stdio: 'inherit' },
)
if (result.error) console.error(`lint: ${result.error.message}`)
process.exit(result.status ?? 1)
