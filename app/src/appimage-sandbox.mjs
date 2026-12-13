// AppImage mounts the Host and DSH's command helpers under /tmp. Keep that
// one tree visible inside workspace-write's private /tmp through the local
// provider's public runnerCommand option.
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeEntries } from '@deepseek-ai/dsh-app-boot'
import { dump } from 'js-yaml'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'

const runner = fileURLToPath(new URL('./appimage-bwrap.sh', import.meta.url))

export function appImageSandboxPatch(profile, executable = process.execPath) {
  if (process.platform !== 'linux') return []
  const mount = /^(\/tmp\/\.mount_[^/]+)\/resources\/primary-runtime\/dependencies\/node\/bin\/node$/u.exec(executable)?.[1]
  if (!mount) return []

  const entries = composeEntries([...profile.layers.map(layer => layer.patches), profile.patches])
  const local = entries.find(row => row.name === '@deepseek-ai/dsh-sandbox-local')
  if (!local || local.disabled || local.config?.runnerCommand?.length) return []

  // A custom runner bypasses DSH's Linux backend selection. Leave it in
  // charge (including Landlock fallback) unless this runner actually works.
  const runnerCommand = ['/bin/bash', '-p', runner, mount]
  const probe = spawnSync(runnerCommand[0], [
    ...runnerCommand.slice(1), '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid',
    '--proc', '/proc', '--die-with-parent', '--tmpfs', '/tmp', '--', '/usr/bin/test', '-x', executable,
  ], { stdio: 'ignore', timeout: local.config?.probeTimeoutMs ?? 5000 })
  if (probe.status !== 0) return []

  const config = { ...local.config, runnerCommand, runnerFailureSignatures: ['bwrap: '] }
  const file = join(dirname(profile.dir), 'appimage-sandbox.patch.yml')
  writeFileSync(file, dump([{ id: local.id, name: local.name, config }], { schema: entryListSchema }))
  return [file]
}
