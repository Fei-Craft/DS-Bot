#!/usr/bin/env node
// Thin CLI for DS Bot:
//   ds-bot doctor [...]             diagnose / fix stale DSH pins (delegates to ds-bot-doctor.mjs)
//   ds-bot mcp                      stdio <-> Streamable HTTP (/mcp) bridge for external coding agents
//   ds-bot send --bot|--group ...   send a message or background task and optionally wait/stream
//   ds-bot bots | groups            list authorized Bots or group chats
//   ds-bot run <runId> [--cancel]   inspect or cancel a Run
//   ds-bot event ...                submit an external untrusted event to POST /v1/events
//   ds-bot health                   check local API gateway connectivity
//   ds-bot backup [...]             create a manifest-driven backup archive (local, webdav, s3)
//   ds-bot restore <archive.zip>    restore a backup archive in replace or --merge mode
//   ds-bot export [...]             export a Bot or group conversation to md, json, or docx
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isLoopbackHost } from '../src/host/api/auth.js'
import { OFFLINE_REPAIR_DOCS_URL, buildOfflineRepairCommand } from '../src/shared/session-corruption.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const DOCTOR_BIN = join(HERE, 'ds-bot-doctor.mjs')
const MAX_ATTACH_BYTES = 32 * 1024 * 1024
const MAX_ATTACH_COUNT = 20
const MULTI_FLAGS = new Set(['attach'])

const BACKUP_CLI_BOOLEAN_FLAGS = new Set(['json', 'merge', 'all', 'with-secrets', 'no-sessions'])

function desktopDataDir(legacyProductName = '') {
  const home = homedir()
  const candidates = []
  const explicitShell = process.env.DS_BOT_SHELL_DATA?.trim()
  if (explicitShell) {
    candidates.push(join(resolve(explicitShell), 'locations.json'))
  }
  const appDataRoot = process.platform === 'darwin'
    ? join(home, 'Library', 'Application Support')
    : process.platform === 'win32'
      ? (process.env.APPDATA || join(home, 'AppData', 'Roaming'))
      : (process.env.XDG_CONFIG_HOME || join(home, '.config'))
  candidates.push(join(appDataRoot, 'DS Bot', 'locations.json'))
  if (legacyProductName) {
    candidates.push(join(appDataRoot, legacyProductName, 'locations.json'))
  }
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof parsed?.dataDir === 'string' && parsed.dataDir.trim() !== '') return parsed.dataDir.trim()
    } catch { /* absent */ }
  }
  return undefined
}

export function discoverEndpoint({ endpoint, home } = {}) {
  const checked = value => {
    let url
    try { url = new URL(value) } catch { throw new Error('Invalid API endpoint URL') }
    const authority = /^http:\/\/([^/\\?#]+)/i.exec(value)?.[1]
    if (url.protocol !== 'http:' || !authority || !isLoopbackHost(authority) || url.username || url.password) {
      throw new Error('API endpoint must use HTTP on a loopback host')
    }
    return value.replace(/\/+$/, '')
  }
  const explicit = endpoint || process.env.DS_BOT_API_ENDPOINT?.trim()
  if (explicit) {
    const baseUrl = checked(explicit)
    return { baseUrl, mcpUrl: `${baseUrl}/mcp` }
  }
  const roots = []
  const explicitHome = home || process.env.DS_BOT_HOME?.trim()
  if (explicitHome) {
    roots.push(explicitHome, join(explicitHome, 'bot'))
  }
  if (process.env.DSH_HOME?.trim()) {
    roots.push(join(process.env.DSH_HOME.trim(), 'bot'))
  }
  const appData = desktopDataDir()
  if (appData) roots.push(join(appData, 'bot'))
  roots.push(join(homedir(), '.ds-bot', 'bot'), join(homedir(), '.dsh', 'bot'))

  for (const dir of roots) {
    const file = join(dir, 'api-endpoint.json')
    if (!existsSync(file)) continue
    let parsed
    try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { continue }
    const baseUrl = checked(parsed?.baseUrl)
    const mcpUrl = parsed.mcpUrl ? checked(parsed.mcpUrl) : `${baseUrl}/mcp`
    return { baseUrl, mcpUrl, file }
  }
  return null
}

export function resolveToken({ tokenFile } = {}) {
  if (tokenFile) {
    try {
      const text = readFileSync(tokenFile, 'utf8').trim()
      if (text !== '') return text
    } catch (error) {
      throw new Error(`Cannot read token file ${tokenFile}: ${error?.message ?? error}`)
    }
  }
  const envToken = process.env.DS_BOT_API_TOKEN?.trim()
  if (envToken) return envToken
  return ''
}

function parseFlags(argv, { booleanFlags = null } = {}) {
  const flags = {}
  const positional = []
  const setFlag = (name, value) => {
    if (MULTI_FLAGS.has(name)) {
      if (!Array.isArray(flags[name])) flags[name] = []
      flags[name].push(value)
    } else {
      flags[name] = value
    }
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    if (eq > 2) {
      setFlag(arg.slice(2, eq), arg.slice(eq + 1))
      continue
    }
    const name = arg.slice(2)
    if (booleanFlags?.has(name)) {
      setFlag(name, true)
      continue
    }
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      setFlag(name, true)
    } else {
      setFlag(name, next)
      i += 1
    }
  }
  return { flags, positional }
}

function usage() {
  return [
    'Usage: ds-bot <command> [options]',
    '',
    'Commands:',
    '  mcp                     Bridge stdio MCP to the local DS Bot API (/mcp)',
    '  send                    Send a message (with optional --attach <path>) to a Bot or group',
    '  bots                    List authorized Bots',
    '  groups                  List authorized group chats',
    '  run <runId>             Inspect or --cancel a Run',
    '  event                   Submit an external event to /v1/events',
    '  health                  Check local API server health',
    '  backup [options]        Create a manifest-driven backup archive (--target, --out, --with-secrets)',
    '  restore <archive.zip>   Restore a backup archive (--merge or --mode replace|merge)',
    '  export [options]        Export conversation(s) (--bot, --group, --all, --format md|json|docx)',
    '  doctor [--fix]          Diagnose or repair stale DSH package pins',
    '  repair-session <log> <output>   Write a repaired copy of an offline v4 session log',
    '  repair-session --check <log>    Run fail-all diagnostics on a v4 session log',
    '  repair-session --in-place <log> Repair a v4 session log in place after verified backup',
    '',
    'Global options:',
    '  --endpoint <url>        Override base URL (default: auto-discover api-endpoint.json)',
    '  --home <dir>            Specify DS Bot data directory for endpoint discovery',
    '  --token-file <path>     Read Bearer token from file (default: DS_BOT_API_TOKEN env)',
    '  --json                  Output raw JSON',
  ].join('\n')
}

function offlineRepairGuidance(error, args, positional) {
  const catalog = '@deepseek-ai/dsh-session-format-catalog'
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.startsWith(`Cannot find package '${catalog}' imported from `)) return undefined

  const guidance = `Quit DS Bot and any DSH instances using the same data folder. With Node.js 24 or later, open a terminal in an empty directory outside DSH and any npm project, then follow the offline npm exec instructions: ${OFFLINE_REPAIR_DOCS_URL}`
  let cwd = ''
  if (!positional.every(isAbsolute)) {
    try {
      cwd = process.cwd().replace(/[\\/]+$/u, '')
    } catch {
      return guidance
    }
  }
  const sep = process.platform === 'win32' ? '\\' : '/'
  const paths = positional.map(path => isAbsolute(path) ? path : `${cwd}${sep}${path}`)
  const built = buildOfflineRepairCommand({ args, paths, platform: process.platform })
  if (built === null) return guidance
  const label = built.shell === 'powershell' ? 'In PowerShell, run:' : 'In a POSIX shell, run:'
  return `${guidance}\n${label}\n  ${built.command}`
}

async function apiRequest({ endpoint, token, method = 'GET', path, body, headers = {} }) {
  const url = `${endpoint.baseUrl}${path}`
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let parsed = null
  try { parsed = text ? JSON.parse(text) : null } catch {}
  if (!res.ok) {
    const msg = parsed?.error?.message || text || `HTTP ${res.status}`
    const err = new Error(msg)
    err.status = res.status
    err.code = parsed?.error?.code
    throw err
  }
  return parsed
}

async function uploadAttachment({ endpoint, token, filePath }) {
  const bytes = readFileSync(filePath)
  const name = basename(filePath) || 'upload.bin'
  const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'upload.bin'
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/octet-stream',
    'X-Filename': asciiName,
    ...(asciiName !== name ? { 'X-Filename-Utf8': encodeURIComponent(name) } : {}),
  }
  const res = await fetch(`${endpoint.baseUrl}/v1/uploads`, {
    method: 'POST',
    headers,
    body: bytes,
  })
  const text = await res.text()
  let parsed = null
  try { parsed = text ? JSON.parse(text) : null } catch {}
  if (!res.ok) {
    const msg = parsed?.error?.message || text || `HTTP ${res.status}`
    const err = new Error(msg)
    err.status = res.status
    err.code = parsed?.error?.code
    throw err
  }
  return parsed
}

function parseSseBlock(block, onEvent) {
  let event = 'message'
  const dataLines = []
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /u, ''))
  }
  const payload = dataLines.join('\n').trim()
  if (payload === '' || payload === '[DONE]') return
  try { onEvent(event, JSON.parse(payload)) } catch {}
}

async function readSse(body, onEvent) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let match
    while ((match = /\r?\n\r?\n/u.exec(buffer)) !== null) {
      parseSseBlock(buffer.slice(0, match.index), onEvent)
      buffer = buffer.slice(match.index + match[0].length)
    }
  }
  buffer += decoder.decode()
  if (buffer.trim() !== '') parseSseBlock(buffer, onEvent)
}

async function runMcpBridge({ endpoint, token }) {
  const url = endpoint.mcpUrl
  const inFlight = new Set()
  const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
  const sendError = (id, code, message) => {
    if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code, message } })
  }

  async function forward(raw) {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    const hasId = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: raw,
      })
    } catch (error) {
      sendError(hasId ? parsed.id : undefined, -32603, error instanceof Error ? error.message : String(error))
      return
    }
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => {})
      return
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).trim()
      sendError(hasId ? parsed.id : undefined, -32603, detail || `MCP HTTP ${response.status}`)
      return
    }
    const ct = response.headers.get('content-type') ?? ''
    if (ct.includes('text/event-stream') && response.body !== null) {
      await readSse(response.body, (_event, msg) => send(msg))
      return
    }
    const text = (await response.text()).trim()
    if (text === '') return
    try {
      const data = JSON.parse(text)
      if (Array.isArray(data)) for (const item of data) send(item)
      else send(data)
    } catch {
      if (hasId) sendError(parsed.id, -32603, 'Invalid MCP JSON response')
    }
  }

  return await new Promise((resolve) => {
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
    lines.on('line', (line) => {
      const trimmed = line.trim()
      if (trimmed === '') return
      const task = forward(trimmed).finally(() => inFlight.delete(task))
      inFlight.add(task)
    })
    lines.on('close', () => {
      void Promise.allSettled(inFlight).then(() => resolve(0))
    })
  })
}

export async function main(argv) {
  const [command, ...rest] = argv.slice(2)
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log(usage())
    return command ? 0 : 2
  }
  if (command === 'doctor') {
    const result = spawnSync(process.execPath, [DOCTOR_BIN, 'doctor', ...rest], { stdio: 'inherit' })
    return result.status ?? 1
  }
  if (command === 'repair-session') {
    let checkOnly = false
    let inPlace = false
    let asJson = false
    const positional = []
    const repairUsage = [
      'Usage:',
      '  ds-bot repair-session <session.v4.jsonl.zstd> <new-output-file> [--json]',
      '  ds-bot repair-session --check <session.v4.jsonl.zstd> [--json]',
      '  ds-bot repair-session --in-place <session.v4.jsonl.zstd> [--json]',
    ].join('\n')
    for (const arg of rest) {
      if (arg === '--check' || arg === '--diagnose') checkOnly = true
      else if (arg === '--in-place') inPlace = true
      else if (arg === '--json') asJson = true
      else if (arg.startsWith('--')) {
        console.error(`Unknown option: ${arg}\n${repairUsage}`)
        return 2
      } else {
        positional.push(arg)
      }
    }
    if (checkOnly && inPlace) {
      console.error('Cannot combine --check and --in-place.\n' + repairUsage)
      return 2
    }
    if ((checkOnly || inPlace) ? positional.length !== 1 : positional.length !== 2) {
      console.error(repairUsage)
      return 2
    }
    try {
      const { checkSessionLog, repairSessionDetailed, summarizeViolations } = await import('./repair-session.mjs')
      if (checkOnly) {
        const report = checkSessionLog(positional[0])
        if (asJson) {
          console.log(JSON.stringify(report, null, 2))
        } else if (report.valid) {
          console.log(`Session is valid (${report.eventCount} event(s)).`)
        } else {
          console.error(`Session log has ${report.violations.length} violation(s): ${summarizeViolations(report.violations)}`)
          for (const v of report.violations) {
            const loc = v.seq >= 0 ? `seq ${v.seq} (${v.type})` : v.type
            console.error(`  - [${v.code}] ${loc}: ${v.message}`)
          }
          if (report.repairable) {
            const parts = []
            if (report.movedBlocks > 0) parts.push(`move ${report.movedBlocks} out-of-turn block(s)`)
            if (report.droppedOrphanToolResults > 0) parts.push(`drop ${report.droppedOrphanToolResults} orphan tool/result row(s)`)
            if (report.seqGapFixed) parts.push('renumber seq gaps')
            console.error(`Repairable (${report.strategy}): ${parts.join(', ') || report.strategy}.`)
          } else {
            console.error(`Not automatically repairable: ${report.reason ?? 'unknown reason'}`)
          }
        }
        return report.valid ? 0 : 1
      }
      const details = repairSessionDetailed(positional[0], positional[1], { inPlace })
      if (asJson) {
        console.log(JSON.stringify(details, null, 2))
      } else if (!details.repaired) {
        console.log('Session already loads. No file written.')
      } else {
        const actions = []
        if (details.movedBlocks > 0) actions.push(`Repaired ${details.movedBlocks} out-of-turn block(s)`)
        if (details.droppedOrphanToolResults > 0) {
          actions.push(`${actions.length > 0 ? 'and dropped' : 'Dropped'} ${details.droppedOrphanToolResults} orphan tool/result row(s) (${details.droppedCount} event(s) removed, renumbered ${details.eventCountAfter} event(s))`)
        }
        if (actions.length === 0) {
          actions.push(`Repaired session (${details.strategy}, ${details.eventCountAfter} event(s))`)
        }
        const suffix = inPlace
          ? `Original backup saved at ${details.backupPath}.`
          : 'Original log unchanged.'
        console.log(`${actions.join(' ')}. ${suffix}`)
      }
      return 0
    } catch (error) {
      const guidance = offlineRepairGuidance(error,
        [...(checkOnly ? ['--check'] : inPlace ? ['--in-place'] : []), ...(asJson ? ['--json'] : [])],
        positional)
      if (asJson) {
        console.log(JSON.stringify({
          repaired: false, error: error.message, violations: error.violations ?? [],
          ...(guidance === undefined ? {} : { guidance }),
        }, null, 2))
      } else {
        console.error(`Session repair refused: ${error.message}`)
        if (guidance !== undefined) console.error(guidance)
        if (Array.isArray(error.violations) && error.violations.length > 0) {
          for (const v of error.violations) {
            const loc = v.seq >= 0 ? `seq ${v.seq} (${v.type})` : v.type
            console.error(`  - [${v.code}] ${loc}: ${v.message}`)
          }
        }
      }
      return 1
    }
  }

  if (command === 'backup' || command === 'restore' || command === 'export') {
    const { flags, positional } = parseFlags(rest, { booleanFlags: BACKUP_CLI_BOOLEAN_FLAGS })
    const asJson = flags.json === true
    const legacyProductName = (await import('../src/host/legacy.mjs').catch(() => ({}))).LEGACY_PRODUCT_NAME || ''
    const resolveBotHome = () => {
      const explicit = typeof flags.home === 'string' && flags.home.trim() !== ''
        ? flags.home.trim()
        : (process.env.DS_BOT_HOME?.trim() || process.env.DSH_HOME?.trim() || '')
      if (explicit) {
        const resolved = resolve(explicit)
        if (existsSync(join(resolved, 'state.json'))) return { home: resolved, dshHome: dirname(resolved) }
        if (existsSync(join(resolved, 'bot', 'state.json'))) return { home: join(resolved, 'bot'), dshHome: resolved }
        return basename(resolved) === 'bot'
          ? { home: resolved, dshHome: dirname(resolved) }
          : { home: join(resolved, 'bot'), dshHome: resolved }
      }
      const appData = desktopDataDir(legacyProductName)
      const candidates = [
        ...(appData ? [join(appData, 'bot')] : []),
        join(homedir(), '.ds-bot', 'bot'),
        join(homedir(), '.dsh', 'bot'),
      ]
      for (const dir of candidates) {
        if (existsSync(join(dir, 'state.json'))) return { home: dir, dshHome: dirname(dir) }
      }
      if (appData) {
        return { home: join(appData, 'bot'), dshHome: appData }
      }
      const fallback = join(homedir(), '.ds-bot', 'bot')
      if (!asJson) {
        console.error(`ds-bot ${command}: no existing state.json found in default locations; using ${fallback} (pass --home <dir> to override)`)
      }
      return { home: fallback, dshHome: dirname(fallback) }
    }

    try {
      if (command === 'backup') {
        const [
          { rm },
          { createBackupArchive },
          { buildBackupTarget, pruneRetention },
          { BACKUP_CONFIG_FILE },
        ] = await Promise.all([
          import('node:fs/promises'),
          import('../src/host/backup.js'),
          import('../src/host/backup-targets.js'),
          import('../src/host/backup-scheduler.js'),
        ])
        const { home, dshHome } = resolveBotHome()
        const includeSecrets = flags['with-secrets'] === true
        const includeSessions = flags['no-sessions'] !== true
        const passphrase = typeof flags.passphrase === 'string' ? flags.passphrase : (process.env.DS_BOT_BACKUP_PASSPHRASE ?? '')
        const explicitOut = typeof flags.out === 'string' && flags.out.trim() !== '' ? resolve(flags.out.trim()) : ''
        const result = await createBackupArchive({
          home,
          dshHome,
          includeSessions,
          includeSecrets,
          passphrase,
          outputPath: explicitOut,
          keepTempFile: !explicitOut,
        })
        if (result.deferred) {
          if (asJson) console.log(JSON.stringify(result, null, 2))
          else console.error(`Backup deferred (${result.reason}): ${result.detail}`)
          return 1
        }
        const targetKind = typeof flags.target === 'string' ? flags.target.trim().toLowerCase() : 'local'
        let outputLocation = ''
        let pruned = []
        try {
          const readSavedBackupConfig = () => {
            const cfgPath = join(home, BACKUP_CONFIG_FILE)
            if (!existsSync(cfgPath)) return {}
            try {
              const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'))
              return parsed && typeof parsed === 'object' ? parsed : {}
            } catch {
              return {}
            }
          }
          if (explicitOut) {
            outputLocation = explicitOut
          } else if (targetKind === 'local') {
            const cfg = readSavedBackupConfig()
            const configuredDir = typeof cfg?.local?.dir === 'string' && cfg.local.dir.trim() !== ''
              ? cfg.local.dir.trim()
              : ''
            const dir = typeof flags.dir === 'string' && flags.dir.trim() !== ''
              ? flags.dir.trim()
              : (configuredDir || join(home, 'backups'))
            const localTarget = buildBackupTarget({ target: 'local', local: { dir } })
            const uploaded = await localTarget.uploadFile(result.filename, result.archivePath)
            outputLocation = uploaded.location
            const retention = flags.retention !== undefined ? Number(flags.retention) : (cfg?.schedule?.retention ?? 0)
            if (Number.isInteger(retention) && retention > 0) {
              pruned = await pruneRetention({ list: () => localTarget.list(), remove: n => localTarget.remove(n), maxBackups: retention })
            }
          } else if (targetKind === 'webdav' || targetKind === 's3') {
            const cfg = readSavedBackupConfig()
            const remoteTarget = buildBackupTarget(
              { ...cfg, target: targetKind },
              {
                webdavPassword: process.env.DS_BOT_BACKUP_WEBDAV_PASSWORD ?? '',
                s3AccessKey: process.env.DS_BOT_BACKUP_S3_ACCESS_KEY ?? '',
                s3SecretKey: process.env.DS_BOT_BACKUP_S3_SECRET_KEY ?? '',
              },
            )
            const uploaded = typeof remoteTarget.uploadFile === 'function'
              ? await remoteTarget.uploadFile(result.filename, result.archivePath)
              : await remoteTarget.upload(result.filename, readFileSync(result.archivePath))
            outputLocation = uploaded.location
            const retention = flags.retention !== undefined ? Number(flags.retention) : (cfg?.schedule?.retention ?? 0)
            if (Number.isInteger(retention) && retention > 0) {
              pruned = await pruneRetention({ list: () => remoteTarget.list(), remove: n => remoteTarget.remove(n), maxBackups: retention })
            }
          } else {
            throw new Error(`Unsupported backup target "${targetKind}". Expected local, webdav, or s3.`)
          }
        } finally {
          if (!explicitOut && result.archivePath) {
            await rm(result.archivePath, { force: true }).catch(() => {})
          }
        }
        const summary = {
          ok: true,
          filename: result.filename,
          target: targetKind,
          location: outputLocation,
          sizeBytes: result.sizeBytes,
          verified: result.verified,
          botCount: result.manifest.botCount,
          roomCount: result.manifest.roomCount,
          includesSessions: result.manifest.includesSessions,
          includesSecrets: result.manifest.includesSecrets,
          pruned,
        }
        if (asJson) console.log(JSON.stringify(summary, null, 2))
        else console.log(`Backup written: ${outputLocation} (${result.sizeBytes} bytes, ${result.manifest.botCount} bots, ${result.manifest.roomCount} groups)`)
        return 0
      }

      if (command === 'restore') {
        const { restoreBackupArchive } = await import('../src/host/backup.js')
        const archivePath = positional[0] || (typeof flags.in === 'string' ? flags.in : '')
        if (!archivePath) {
          console.error('ds-bot restore: specify an archive path (e.g. ds-bot restore backup.zip [--mode merge|replace])')
          return 2
        }
        const { home, dshHome } = resolveBotHome()
        const mode = flags.merge === true
          ? 'merge'
          : (typeof flags.mode === 'string' ? flags.mode.trim().toLowerCase() : 'merge')
        const passphrase = typeof flags.passphrase === 'string' ? flags.passphrase : (process.env.DS_BOT_BACKUP_PASSPHRASE ?? '')
        const restored = await restoreBackupArchive({
          archivePath: resolve(archivePath),
          home,
          dshHome,
          mode,
          passphrase,
        })
        if (asJson) console.log(JSON.stringify(restored, null, 2))
        else {
          const r = restored.report
          console.log(`Restored (${r.mode}): +${r.addedBots.length} bots (${r.skippedBots.length} skipped), +${r.addedRooms.length} groups (${r.skippedRooms.length} skipped).`)
        }
        return 0
      }

      if (command === 'export') {
        const [
          { readdirSync },
          { formatConversationExport, formatTimestamp, normalizeExportFormat },
          { createZipBuffer },
          { bookFile, parseBook },
          { parseSessionLogBuffer },
          { REPLY_KIND, SOURCE_KIND, shouldHideSilentText },
          { stripToolCallTags },
        ] = await Promise.all([
          import('node:fs'),
          import('../src/host/chat-export-format.js'),
          import('../src/host/zip.js'),
          import('../src/host/ledger.js'),
          import('../src/host/session-log-repair.js'),
          import('../src/host/constants.js'),
          import('../src/shared/assistant-text.js'),
        ])
        const { home, dshHome } = resolveBotHome()
        const format = normalizeExportFormat(typeof flags.format === 'string' ? flags.format : 'md')
        const stateFile = join(home, 'state.json')
        if (!existsSync(stateFile)) {
          throw new Error(`No DS Bot state.json found at ${stateFile}`)
        }
        const state = JSON.parse(readFileSync(stateFile, 'utf8'))
        const bots = state.bots ?? {}
        const rooms = state.rooms ?? {}

        const readGroupLedger = (roomId) => {
          const file = join(home, 'ledger', bookFile(`group-${roomId}`))
          if (!existsSync(file)) return []
          return parseBook(readFileSync(file, 'utf8'))
        }

        const buildGroupTranscript = (room) => {
          const ledgerRows = readGroupLedger(room.id)
          const rawRows = ledgerRows.length > 0 ? ledgerRows : (Array.isArray(room.log) ? room.log : [])
          const supersededSeqs = new Set()
          for (const row of rawRows) {
            if (row?.event === 'supersede' && Number.isInteger(row.targetSeq)) {
              supersededSeqs.add(row.targetSeq)
            }
          }
          const messages = []
          for (const row of rawRows) {
            if (!row || typeof row.text !== 'string') continue
            // Skip lifecycle records (`round`, `anchor`, `dispatched`, `supersede`),
            // superseded rows, `session: true` mirror rows, and `eventSource: true` system rows.
            if (row.event !== undefined) continue
            if (Number.isInteger(row.seq) && supersededSeqs.has(row.seq)) continue
            if (row.session === true) continue
            if (row.eventSource === true) continue
            // Skip round system events (`kind` present and not `'user'`).
            if (row.kind !== undefined && row.kind !== 'user') continue
            const whoRaw = row.who ?? row.from ?? row.botId
            const isUser = row.kind === 'user' || whoRaw === undefined || whoRaw === null || whoRaw === '' || whoRaw === 'User' || whoRaw === 'user'
            const bot = (row.botId && bots[row.botId]) || (row.who && bots[row.who])
            messages.push({
              role: isUser ? 'user' : 'assistant',
              speaker: isUser ? 'User' : String(row.name || bot?.name || row.botId || row.who || 'Bot'),
              timestamp: formatTimestamp(row.time ?? row.at ?? row.ts),
              text: row.text,
            })
          }
          return {
            title: room.name || room.id,
            exportedAt: new Date().toISOString(),
            target: { id: room.id, kind: 'group', name: room.name || room.id },
            messages,
          }
        }

        const extractContentText = (content) => {
          if (typeof content === 'string') return content
          if (!Array.isArray(content)) return ''
          return content
            .filter(block => block?.type === 'text' && typeof block.text === 'string')
            .map(block => block.text)
            .join('\n')
            .trim()
        }

        const extractContentAttachments = (content) => {
          if (!Array.isArray(content)) return []
          const attachments = []
          for (const block of content) {
            if (block?.type === 'image') {
              const att = block.attachment ?? {}
              attachments.push({
                kind: 'image',
                ...(att.name ? { name: String(att.name) } : {}),
                ...(att.mediaType || att.mime ? { mime: String(att.mediaType ?? att.mime) } : {}),
                ...(att.attachmentId ? { attachmentId: String(att.attachmentId) } : {}),
              })
            } else if (block?.type === 'file') {
              const att = block.attachment ?? {}
              attachments.push({
                kind: 'file',
                ...(att.name ? { name: String(att.name) } : {}),
                ...(att.path ? { path: String(att.path) } : {}),
                ...(Number.isFinite(att.bytes) ? { bytes: att.bytes } : {}),
                ...(att.attachmentId ? { attachmentId: String(att.attachmentId) } : {}),
              })
            }
          }
          return attachments
        }

        const isV4SessionLog = fname => (
          fname.endsWith('.v4.jsonl.zstd')
          || fname.endsWith('.v4.jsonl.zst')
          || fname.endsWith('.v4.jsonl')
        )
        const isLegacySessionLog = fname => !isV4SessionLog(fname) && (
          fname.endsWith('.jsonl.zstd')
          || fname.endsWith('.jsonl.zst')
          || fname.endsWith('.jsonl')
        )

        const selectPreferredSessionLogs = (files) => {
          const v4Files = files.filter(isV4SessionLog)
          const candidates = v4Files.length > 0 ? v4Files : files.filter(isLegacySessionLog)
          // Avoid double-reading when both compressed (.zstd/.zst) and uncompressed (.jsonl) exist for the same stem.
          const stemOf = fname => fname.replace(/(?:\.v4)?\.jsonl(?:\.zstd|\.zst)?$/, '')
          const compressedStems = new Set(
            candidates.filter(f => f.endsWith('.zstd') || f.endsWith('.zst')).map(stemOf),
          )
          return candidates.filter(f => (
            f.endsWith('.zstd') || f.endsWith('.zst') || !compressedStems.has(stemOf(f))
          ))
        }

        const findSessionDirs = (rootDir, sessionId, depth = 0, out = []) => {
          if (depth > 3 || !existsSync(rootDir)) return out
          let entries
          try {
            entries = readdirSync(rootDir, { withFileTypes: true })
          } catch {
            return out
          }
          for (const dirent of entries) {
            if (!dirent.isDirectory()) continue
            const full = join(rootDir, dirent.name)
            if (dirent.name === sessionId) {
              out.push(full)
            } else if (depth < 3) {
              findSessionDirs(full, sessionId, depth + 1, out)
            }
          }
          return out
        }

        const readSessionEvents = (sessionId) => {
          const sessionsRoot = join(dshHome, 'sessions')
          const sessionDirs = findSessionDirs(sessionsRoot, sessionId)
          if (sessionDirs.length === 0) return null
          const events = []
          let foundLog = false
          for (const sessionDir of sessionDirs) {
            const files = selectPreferredSessionLogs(readdirSync(sessionDir).sort())
            for (const fname of files) {
              const full = join(sessionDir, fname)
              foundLog = true
              const rawBytes = readFileSync(full)
              const isZstd = fname.endsWith('.zstd') || fname.endsWith('.zst')
              try {
                const parsed = parseSessionLogBuffer(rawBytes, isZstd ? { compressed: true } : undefined)
                for (const ev of parsed.events) {
                  if (ev?.type) events.push(ev)
                }
              } catch (err) {
                if (isZstd) throw err
                // Fallback for legacy headerless plain-text JSONL session files.
                const text = rawBytes.toString('utf8')
                for (const line of text.split('\n')) {
                  if (!line.trim()) continue
                  try {
                    const row = JSON.parse(line)
                    if (row?.kind === 'event' && row.event) events.push(row.event)
                    else if (row?.type) events.push(row)
                  } catch { /* skip partial line */ }
                }
              }
            }
          }
          return foundLog ? events : null
        }

        const isBotRelayTrigger = src => src?.kind === SOURCE_KIND
          && src.audience !== 'user'
          && src.silent !== true
          && src.handoff !== true
          && ['reply', 'report', 'task-report', 'ask_back', 'request', 'answer'].includes(src.role)

        const buildBotTranscript = (bot, { requireReadable = false } = {}) => {
          const sessionIds = []
          const seenIds = new Set()
          for (const seg of Array.isArray(bot.segments) ? bot.segments : []) {
            if (typeof seg?.sessionId === 'string' && seg.sessionId !== '' && !seenIds.has(seg.sessionId)) {
              seenIds.add(seg.sessionId)
              sessionIds.push(seg.sessionId)
            }
          }
          for (const sid of [bot.sessionId, bot.id]) {
            if (typeof sid === 'string' && sid !== '' && !seenIds.has(sid)) {
              seenIds.add(sid)
              sessionIds.push(sid)
            }
          }

          const messages = []
          let readableSessions = 0
          for (const sid of sessionIds) {
            const events = readSessionEvents(sid)
            if (events === null) continue
            readableSessions += 1
            const hiddenTurns = new Set(Array.isArray(state.exchangeTurns?.[sid]) ? state.exchangeTurns[sid] : [])
            let currentTurn = undefined
            let turnKind = undefined
            for (const ev of events) {
              if (ev?.type === 'turn/start') {
                if (typeof ev.data?.turn === 'number' && Number.isInteger(ev.data.turn)) {
                  currentTurn = ev.data.turn
                }
                turnKind = undefined
                continue
              }
              if (ev?.type === 'user/message') {
                const source = ev.data?.source
                if (source?.kind === 'user' || source?.kind === REPLY_KIND || (source?.kind === SOURCE_KIND && source.role === 'continue')) {
                  turnKind = 'user'
                } else if (turnKind === undefined && isBotRelayTrigger(source)) {
                  turnKind = 'bot'
                }
                if (source?.kind === 'user' || source?.kind === REPLY_KIND) {
                  const content = ev.data?.content ?? ev.data?.message?.content
                  const text = extractContentText(content)
                  const attachments = extractContentAttachments(content)
                  if (!text && attachments.length === 0) continue
                  messages.push({
                    role: 'user',
                    speaker: 'User',
                    timestamp: formatTimestamp(ev.time),
                    text,
                    ...(attachments.length > 0 ? { attachments } : {}),
                  })
                }
              } else if (ev?.type === 'deliverables/presented') {
                const deliveryTurn = ev.data?.turn ?? currentTurn
                if (hiddenTurns.has(deliveryTurn)) continue
                const files = Array.isArray(ev.data?.files) ? ev.data.files : []
                const attachments = files
                  .filter(f => typeof f?.path === 'string' && f.path.trim() !== '')
                  .map(f => ({
                    kind: 'deliverable',
                    ...(f.name ? { name: String(f.name) } : {}),
                    path: String(f.path),
                    ...(Number.isFinite(f.bytes) ? { bytes: f.bytes } : {}),
                  }))
                if (attachments.length > 0) {
                  messages.push({
                    role: 'assistant',
                    speaker: bot.name || bot.id,
                    timestamp: formatTimestamp(ev.time),
                    text: '',
                    attachments,
                  })
                }
              } else if (ev?.type === 'assistant/message') {
                const eventTurn = ev.data?.turn ?? currentTurn
                if (hiddenTurns.has(eventTurn)) continue
                const content = ev.data?.message?.content
                const blocks = Array.isArray(content)
                  ? content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => stripToolCallTags(b.text).trim()).filter(Boolean)
                  : (typeof content === 'string' ? [stripToolCallTags(content).trim()].filter(Boolean) : [])
                const visibleBlocks = blocks.filter(text => !shouldHideSilentText(text, turnKind === 'bot'))
                if (visibleBlocks.length === 0) continue
                messages.push({
                  role: 'assistant',
                  speaker: bot.name || bot.id,
                  timestamp: formatTimestamp(ev.time),
                  text: visibleBlocks.join('\n\n'),
                })
              }
            }
          }
          if (requireReadable && readableSessions === 0) {
            throw new Error(`No readable DSH session logs found for Bot "${bot.name || bot.id}" under ${join(dshHome, 'sessions')}. Start DS Bot and export from Settings → Backup & export, or check --home / DSH_HOME.`)
          }
          return {
            title: bot.name || bot.id,
            exportedAt: new Date().toISOString(),
            target: { id: bot.id, kind: 'bot', name: bot.name || bot.id },
            messages,
          }
        }

        const findByIdOrName = (map, query) => {
          if (Object.hasOwn(map, query)) return map[query]
          const lower = query.toLowerCase()
          return Object.values(map).find(item => String(item?.name ?? '').toLowerCase() === lower)
        }

        const exportAll = flags.all === true || (!flags.bot && !flags.group && !positional[0])
        let outFilename
        let outBytes
        let messageCount = 0
        let conversationCount = 0

        if (exportAll) {
          const zipEntries = []
          const usedNames = new Set()
          const uniqueName = (prefix, filename) => {
            let candidate = `${prefix}/${filename}`
            let idx = 2
            while (usedNames.has(candidate)) {
              const dot = filename.lastIndexOf('.')
              candidate = dot > 0
                ? `${prefix}/${filename.slice(0, dot)}-${idx}${filename.slice(dot)}`
                : `${prefix}/${filename}-${idx}`
              idx += 1
            }
            usedNames.add(candidate)
            return candidate
          }
          for (const bot of Object.values(bots)) {
            const formatted = formatConversationExport(buildBotTranscript(bot), format)
            zipEntries.push({ name: uniqueName('bots', formatted.filename), data: formatted.bytes })
            messageCount += formatted.messageCount
            conversationCount += 1
          }
          for (const room of Object.values(rooms)) {
            const formatted = formatConversationExport(buildGroupTranscript(room), format)
            zipEntries.push({ name: uniqueName('groups', formatted.filename), data: formatted.bytes })
            messageCount += formatted.messageCount
            conversationCount += 1
          }
          outFilename = `ds-bot-conversations-${new Date().toISOString().slice(0, 10)}.zip`
          outBytes = createZipBuffer(zipEntries)
        } else if (typeof flags.group === 'string') {
          const room = findByIdOrName(rooms, flags.group)
          if (!room) throw new Error(`Group "${flags.group}" not found`)
          const formatted = formatConversationExport(buildGroupTranscript(room), format)
          outFilename = formatted.filename
          outBytes = formatted.bytes
          messageCount = formatted.messageCount
          conversationCount = 1
        } else {
          const query = typeof flags.bot === 'string' ? flags.bot : positional[0]
          const bot = findByIdOrName(bots, query)
          const room = bot ? null : findByIdOrName(rooms, query)
          if (!bot && !room) throw new Error(`Conversation "${query}" not found`)
          const transcript = bot ? buildBotTranscript(bot, { requireReadable: true }) : buildGroupTranscript(room)
          const formatted = formatConversationExport(transcript, format)
          outFilename = formatted.filename
          outBytes = formatted.bytes
          messageCount = formatted.messageCount
          conversationCount = 1
        }

        const outPath = typeof flags.out === 'string' && flags.out.trim() !== ''
          ? resolve(flags.out.trim())
          : resolve(process.cwd(), outFilename)
        mkdirSync(dirname(outPath), { recursive: true })
        writeFileSync(outPath, outBytes)
        const summary = {
          ok: true,
          format,
          path: outPath,
          filename: basename(outPath),
          byteLength: outBytes.length,
          messageCount,
          conversationCount,
        }
        if (asJson) console.log(JSON.stringify(summary, null, 2))
        else console.log(`Exported ${conversationCount} conversation(s) (${messageCount} messages) to ${outPath}`)
        return 0
      }
    } catch (error) {
      if (asJson) console.log(JSON.stringify({ ok: false, error: error?.message ?? String(error) }, null, 2))
      else console.error(`ds-bot ${command}: ${error?.message ?? error}`)
      return 1
    }
  }

  const { flags, positional } = parseFlags(rest)
  const endpoint = discoverEndpoint({
    endpoint: typeof flags.endpoint === 'string' ? flags.endpoint : undefined,
    home: typeof flags.home === 'string' ? flags.home : undefined,
  })
  if (endpoint === null) {
    console.error('ds-bot: local API endpoint not found. Enable Settings → API in DS Bot, or pass --endpoint <url>.')
    return 1
  }
  let token
  try {
    token = resolveToken({ tokenFile: typeof flags['token-file'] === 'string' ? flags['token-file'] : undefined })
  } catch (error) {
    console.error(`ds-bot: ${error.message}`)
    return 1
  }
  if (!token) {
    console.error('ds-bot: missing API token. Set DS_BOT_API_TOKEN or pass --token-file <path>.')
    return 1
  }

  const asJson = flags.json === true

  try {
    if (command === 'mcp') {
      return await runMcpBridge({ endpoint, token })
    }
    if (command === 'health') {
      const data = await apiRequest({ endpoint, token, path: '/v1/health' })
      console.log(asJson ? JSON.stringify(data, null, 2) : `ok · v${data.pluginVersion} · ${endpoint.baseUrl}`)
      return 0
    }
    if (command === 'bots') {
      const data = await apiRequest({ endpoint, token, path: '/v1/bots' })
      if (asJson) console.log(JSON.stringify(data, null, 2))
      else for (const b of data.bots ?? []) console.log(`${b.id}\t${b.name}\t${b.role || '-'}\t${b.busy ? 'busy' : 'idle'}`)
      return 0
    }
    if (command === 'groups') {
      const data = await apiRequest({ endpoint, token, path: '/v1/groups' })
      if (asJson) console.log(JSON.stringify(data, null, 2))
      else for (const g of data.groups ?? []) console.log(`${g.id}\t${g.name}\t${(g.members ?? []).length} members\t${g.busy ? 'busy' : 'idle'}`)
      return 0
    }
    if (command === 'run') {
      const runId = positional[0]
      if (!runId) {
        console.error('ds-bot run: missing <runId>')
        return 2
      }
      const data = flags.cancel === true
        ? await apiRequest({ endpoint, token, method: 'POST', path: `/v1/runs/${encodeURIComponent(runId)}/cancel` })
        : await apiRequest({ endpoint, token, path: `/v1/runs/${encodeURIComponent(runId)}` })
      if (asJson) console.log(JSON.stringify(data, null, 2))
      else {
        console.log(`${data.runId} · ${data.status}`)
        if (data.output?.text) console.log(data.output.text)
        if (data.pendingAction) console.log(`waiting_human (${data.pendingAction.kind}): ${data.pendingAction.summary}`)
      }
      return 0
    }
    if (command === 'send') {
      const bot = typeof flags.bot === 'string' ? flags.bot : undefined
      const group = typeof flags.group === 'string' ? flags.group : undefined
      const text = typeof flags.text === 'string' ? flags.text : ''
      const rawAttaches = Array.isArray(flags.attach) ? flags.attach : []
      if (rawAttaches.some(item => typeof item !== 'string' || item.trim() === '')) {
        console.error('ds-bot send: --attach requires a file path')
        return 2
      }
      const attachPaths = rawAttaches
      if (attachPaths.length > MAX_ATTACH_COUNT) {
        console.error(`ds-bot send: at most ${MAX_ATTACH_COUNT} attachments may be sent per message`)
        return 2
      }
      if ((!bot && !group) || (bot && group) || (text.trim() === '' && attachPaths.length === 0)) {
        console.error('ds-bot send: specify --bot <id|name> or --group <id|name>, and --text "..." or --attach <path>')
        return 2
      }
      let totalAttachBytes = 0
      for (const filePath of attachPaths) {
        let info
        try {
          info = statSync(filePath)
        } catch (error) {
          console.error(`ds-bot send: cannot read attachment "${filePath}": ${error?.message ?? error}`)
          return 1
        }
        if (!info.isFile()) {
          console.error(`ds-bot send: attachment "${filePath}" is not a regular file`)
          return 1
        }
        if (info.size === 0) {
          console.error(`ds-bot send: attachment "${filePath}" is empty`)
          return 1
        }
        totalAttachBytes += info.size
        if (totalAttachBytes > MAX_ATTACH_BYTES) {
          console.error('ds-bot send: attachments exceed the 32 MiB total limit')
          return 1
        }
      }
      const attachments = []
      for (const filePath of attachPaths) {
        const uploaded = await uploadAttachment({ endpoint, token, filePath })
        attachments.push({ uploadId: uploaded.uploadId })
      }
      const path = bot
        ? `/v1/bots/${encodeURIComponent(bot)}/messages`
        : `/v1/groups/${encodeURIComponent(group)}/messages`
      const headers = {}
      if (typeof flags['idempotency-key'] === 'string') headers['Idempotency-Key'] = flags['idempotency-key']
      const body = {
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(bot && flags.task === true ? { mode: 'task' } : {}),
        ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
        ...(group && typeof flags.mentions === 'string' ? { mentions: flags.mentions.split(',').map(s => s.trim()).filter(Boolean) } : {}),
        ...(flags.wait !== undefined ? { wait: Number(flags.wait) || 0 } : {}),
        ...(flags.stream === true ? { stream: true } : {}),
      }
      if (flags.stream === true) {
        const res = await fetch(`${endpoint.baseUrl}${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream', ...headers },
          body: JSON.stringify(body),
        })
        if (!res.ok) {
          console.error(`ds-bot send: HTTP ${res.status} ${await res.text()}`)
          return 1
        }
        await readSse(res.body, (event, payload) => {
          if (asJson) console.log(JSON.stringify({ event, ...payload }))
          else if (event === 'delta' && payload.text) process.stdout.write(payload.text)
          else if (event === 'group.message' && payload.message) console.log(`${payload.message.name}: ${payload.message.text}`)
          else if (event === 'human.required') console.error(`\n[waiting_human: ${payload.pendingAction?.summary ?? ''}]`)
          else if (event === 'run.completed') console.log('')
        })
        return 0
      }
      const data = await apiRequest({ endpoint, token, method: 'POST', path, body, headers })
      if (asJson) console.log(JSON.stringify(data, null, 2))
      else {
        console.log(`${data.runId} · ${data.status}`)
        if (data.output?.text) console.log(data.output.text)
        if (data.pendingAction) console.log(`waiting_human (${data.pendingAction.kind}): ${data.pendingAction.summary}`)
      }
      return 0
    }
    if (command === 'event') {
      const source = typeof flags.source === 'string' ? flags.source : 'cli'
      const type = typeof flags.type === 'string' ? flags.type : 'external.event'
      let payload
      if (typeof flags.payload === 'string') {
        try { payload = JSON.parse(flags.payload) } catch { payload = flags.payload }
      }
      const body = {
        source,
        type,
        ...(typeof flags['event-id'] === 'string' ? { eventId: flags['event-id'] } : {}),
        ...(typeof flags['thread-key'] === 'string' ? { threadKey: flags['thread-key'] } : {}),
        ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
        ...(typeof flags.summary === 'string' ? { summary: flags.summary } : {}),
        ...(payload !== undefined ? { payload } : {}),
        ...(typeof flags.bot === 'string' ? { target: { kind: 'bot', id: flags.bot } } : {}),
        ...(typeof flags.group === 'string' ? { target: { kind: 'group', id: flags.group } } : {}),
        dryRun: flags['dry-run'] === true,
      }
      const data = await apiRequest({ endpoint, token, method: 'POST', path: '/v1/events', body })
      console.log(asJson ? JSON.stringify(data, null, 2) : `${data.ledgerEventId} · ${data.status}`)
      return 0
    }
    console.error(`ds-bot: unknown command "${command}"\n\n${usage()}`)
    return 2
  } catch (error) {
    console.error(`ds-bot ${command}: ${error?.message ?? error}`)
    return 1
  }
}

function invokedDirectly() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
}

if (invokedDirectly()) {
  main(process.argv).then(code => process.exit(code))
}
