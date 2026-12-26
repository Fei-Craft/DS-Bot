// AppImage mounts the Host and DSH's command helpers under /tmp. Keep that
// one tree visible inside workspace-write's private /tmp through the local
// provider's public runnerCommand option.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeEntries, loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import { homePatchPath } from '@deepseek-ai/dsh/profile-boot'
import { dump } from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'

const runner = fileURLToPath(new URL('./appimage-bwrap.sh', import.meta.url))

// Resolve once on the Host. A tool's PATH may differ or include its workspace.
function findProgram(name, path) {
  for (const dir of path.split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const file = join(dir, name)
    try {
      accessSync(file, constants.X_OK)
      if (statSync(file).isFile()) return file
    } catch {
      // Continue with the next PATH entry.
    }
  }
}

export function appImageSandboxPatch(
  profile,
  executable = process.execPath,
  path = process.env.PATH ?? '',
  homePatch = homePatchPath(),
) {
  const file = profile?.dir && join(dirname(profile.dir), 'appimage-sandbox.patch.yml')
  if (!file) return []
  const skip = () => {
    rmSync(file, { force: true })
    return []
  }
  if (process.platform !== 'linux') return skip()
  const mount = /^(\/tmp\/(?:[^/]+\/)*(?:\.mount_|appimage_extracted_)[^/]+)\/resources\/primary-runtime\/dependencies\/node\/bin\/node$/u.exec(executable)?.[1]
  if (!mount) return skip()

  const homePatches = homePatch ? (loadOptionalPatches('dsh', homePatch) ?? []) : []
  const entries = composeEntries([...profile.layers.map(layer => layer.patches), profile.patches, homePatches])
  const local = entries.find(row => row.name === '@deepseek-ai/dsh-sandbox-local')
  const configuredRunner = local?.config?.runnerCommand
  if (
    !local
    || local.disabled
    || local.config?.__jsExpr !== undefined
    || (configuredRunner !== undefined && (!Array.isArray(configuredRunner) || configuredRunner.length > 0))
  ) return skip()

  // A custom runner bypasses DSH's Linux backend selection. Leave it in
  // charge (including Landlock fallback) unless this runner actually works.
  const bwrap = findProgram('bwrap', path)
  if (!bwrap) return skip()
  const runnerCommand = ['/bin/sh', runner, bwrap, mount]
  const base = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  const timeout = local.config?.probeTimeoutMs
  const probeTimeout = Number.isSafeInteger(timeout) && timeout > 0 ? timeout : 5000
  const warnAndSkip = () => {
    console.warn('AppImage sandbox probe failed. DSH may select bwrap without access to the bundled Node runtime in workspace-write mode.')
    return skip()
  }
  const run = (program, args) => spawnSync(program, args, { stdio: 'ignore', timeout: probeTimeout })
  const probe = () => run(runnerCommand[0], [
    ...runnerCommand.slice(1), ...base, '--tmpfs', '/tmp', '--', executable, '-v',
  ])
  if (probe().status !== 0) {
    // DSH probes only read-only mode. If that works, it can still select
    // unmodified bwrap and hide Node again in workspace-write mode.
    const native = run(bwrap, [...base, '--', 'true'])
    if (native.error?.code === 'ETIMEDOUT') return warnAndSkip()
    if (native.status !== 0) return skip()
    // Retry once after a transient startup failure before giving up the overlay.
    if (probe().status !== 0) return warnAndSkip()
  }

  const config = { ...local.config, runnerCommand, runnerFailureSignatures: ['bwrap: '] }
  writeFileSync(file, dump([{ id: local.id, name: local.name, config }], { schema: entryListSchema }))
  return [file]
}
