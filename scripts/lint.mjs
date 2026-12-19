// Repo-wide lint reusing the oxlint binary installed in ds-bot/dev/harness (or DSH_HARNESS /
// a sibling deepseek-harness checkout) so the workspace adds zero new runtime dependencies.
// Runs ds-bot's stricter package lint plus the shared root .oxlintrc.json across every other
// workspace package.
// Usage: node scripts/lint.mjs [-- <oxlint options>]
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const plugin = join(repoRoot, 'ds-bot')
const candidates = [process.env.DSH_HARNESS, join(plugin, 'dev', 'harness'), join(repoRoot, '..', 'deepseek-harness')]
try {
  const common = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim()
  candidates.push(join(dirname(common), 'deepseek-harness'))
} catch {}

const bin = candidates.filter(Boolean).map(dir => join(dir, 'node_modules', 'oxlint', 'bin', 'oxlint')).find(existsSync)
if (!bin) {
  console.error('lint: no oxlint found; run `npm run harness` in ds-bot/, or set DSH_HARNESS to a deepseek-harness checkout')
  process.exit(2)
}

const extraArgs = process.argv.slice(2).filter(arg => arg !== '--')

const dsBotResult = spawnSync(process.execPath, [join(plugin, 'scripts', 'lint.mjs'), ...extraArgs], {
  cwd: plugin,
  stdio: 'inherit',
})
if (dsBotResult.error) {
  console.error(`lint (ds-bot): ${dsBotResult.error.message}`)
  process.exit(1)
}
if ((dsBotResult.status ?? 1) !== 0) {
  process.exit(dsBotResult.status ?? 1)
}

const repoTargets = ['app', 'mobile', 'link', 'cloud-auth', 'telemetry', 'browser-plugins', 'scripts']
const repoResult = spawnSync(process.execPath, [bin, '-c', '.oxlintrc.json', ...extraArgs, ...repoTargets], {
  cwd: repoRoot,
  stdio: 'inherit',
})
if (repoResult.error) console.error(`lint (repo): ${repoResult.error.message}`)
process.exit(repoResult.status ?? 1)
