// Build ds-bot's generated bundles and sync them into app/node_modules/ds-bot when
// app/.npmrc (`install-links=true`) installed `file:../ds-bot` as a directory copy.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DS_BOT_GENERATED_BUNDLES = [
  'client.js',
  'assets/deep-view-rich.js',
  'office.js',
  'src/shared/release-notes-generated.js',
  'link.js',
]

/**
 * Copy built ds-bot bundles into `app/node_modules/ds-bot` when it is an installed
 * copy rather than a symlink pointing at `../ds-bot`.
 * @param {{ dsBotDir: string, installedDir: string, bundles?: readonly string[] }} options
 * @returns {string[]} relative paths copied
 */
export function syncDsBotBundles({
  dsBotDir,
  installedDir,
  bundles = DS_BOT_GENERATED_BUNDLES,
}) {
  if (!existsSync(installedDir)) return []
  if (realpathSync(installedDir) === realpathSync(dsBotDir)) return []
  const copied = []
  for (const relPath of bundles) {
    const src = join(dsBotDir, relPath)
    if (!existsSync(src)) {
      throw new Error(`Missing built ds-bot bundle: ${src}`)
    }
    const dest = join(installedDir, relPath)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(src, dest)
    copied.push(relPath)
  }
  return copied
}

/**
 * Build all generated bundles in `../ds-bot` and sync them into `app/node_modules/ds-bot`.
 * @param {{ appDir?: string }} [options]
 * @returns {string[]} relative paths copied into `app/node_modules/ds-bot`
 */
export function buildAndSyncDsBot({ appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..') } = {}) {
  const dsBotDir = resolve(appDir, '..', 'ds-bot')
  for (const script of ['scripts/build-client.mjs', 'scripts/build-link.mjs']) {
    const result = spawnSync(process.execPath, [join(dsBotDir, script)], {
      cwd: dsBotDir,
      stdio: 'inherit',
    })
    if (result.error) throw result.error
    if (result.status !== 0) {
      throw new Error(`${script} failed with exit code ${String(result.status)}`)
    }
  }
  return syncDsBotBundles({
    dsBotDir,
    installedDir: join(appDir, 'node_modules', 'ds-bot'),
  })
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  buildAndSyncDsBot()
}
