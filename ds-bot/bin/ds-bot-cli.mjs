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
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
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

function expandHomePath(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2))
  }
  return trimmed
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
      const name = arg.slice(2, eq)
      const rawValue = arg.slice(eq + 1)
      if (booleanFlags?.has(name)) {
        const lower = rawValue.trim().toLowerCase()
        if (lower === 'true') setFlag(name, true)
        else if (lower === 'false') setFlag(name, false)
        else throw new Error(`Invalid boolean value for --${name}: "${rawValue}". Expected true or false.`)
        continue
      }
      setFlag(name, rawValue)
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
    '                          Remote credentials: env vars (DS_BOT_BACKUP_WEBDAV_PASSWORD, DS_BOT_BACKUP_S3_ACCESS_KEY,',
    '                          DS_BOT_BACKUP_S3_SECRET_KEY) or saved entries in <home>/secrets.json',
    '                          (set DS_BOT_SECRETS_PASSPHRASE / DS_BOT_SECRETS_PASSPHRASE_FILE if encrypted)',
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
    '  --dsh-home <dir>        Override DSH home directory (sessions/attachments) for backup/restore/export',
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
    const wantsJsonHint = rest.some(a => a === '--json' || a.toLowerCase() === '--json=true')
    let flags
    let positional
    try {
      ({ flags, positional } = parseFlags(rest, { booleanFlags: BACKUP_CLI_BOOLEAN_FLAGS }))
    } catch (error) {
      if (wantsJsonHint) console.log(JSON.stringify({ ok: false, error: error?.message ?? String(error) }, null, 2))
      else console.error(`ds-bot ${command}: ${error?.message ?? error}`)
      return 2
    }
    const asJson = flags.json === true
    const legacyProductName = (await import('../src/host/legacy.mjs').catch(() => ({}))).LEGACY_PRODUCT_NAME || ''
    const resolveBotHome = () => {
      const explicitDsh = typeof flags['dsh-home'] === 'string' && flags['dsh-home'].trim() !== ''
        ? resolve(expandHomePath(flags['dsh-home'].trim()))
        : ''
      const envDsh = process.env.DSH_HOME?.trim() || ''
      const resolvedEnvDsh = envDsh ? resolve(expandHomePath(envDsh)) : ''
      const explicitHomeFlag = typeof flags.home === 'string' && flags.home.trim() !== ''
        ? flags.home.trim()
        : ''
      const envBotHome = process.env.DS_BOT_HOME?.trim() || ''
      if (explicitHomeFlag || envBotHome) {
        const resolved = resolve(expandHomePath(explicitHomeFlag || envBotHome))
        // Explicit --home isolates the operation from ambient DSH_HOME unless --dsh-home is also supplied.
        // Env DS_BOT_HOME continues to pair with env DSH_HOME (or explicit --dsh-home).
        const dshOverride = explicitHomeFlag ? explicitDsh : (explicitDsh || resolvedEnvDsh)
        if (existsSync(join(resolved, 'state.json'))) return { home: resolved, dshHome: dshOverride || dirname(resolved) }
        if (existsSync(join(resolved, 'bot', 'state.json'))) return { home: join(resolved, 'bot'), dshHome: dshOverride || resolved }
        return basename(resolved) === 'bot'
          ? { home: resolved, dshHome: dshOverride || dirname(resolved) }
          : { home: join(resolved, 'bot'), dshHome: dshOverride || resolved }
      }
      const effectiveDsh = explicitDsh || resolvedEnvDsh
      if (effectiveDsh) {
        if (existsSync(join(effectiveDsh, 'bot', 'state.json'))) {
          return { home: join(effectiveDsh, 'bot'), dshHome: effectiveDsh }
        }
        if (existsSync(join(effectiveDsh, 'state.json'))) {
          return {
            home: effectiveDsh,
            dshHome: explicitDsh || (basename(effectiveDsh) === 'bot' ? dirname(effectiveDsh) : effectiveDsh),
          }
        }
        return basename(effectiveDsh) === 'bot'
          ? { home: effectiveDsh, dshHome: explicitDsh || dirname(effectiveDsh) }
          : { home: join(effectiveDsh, 'bot'), dshHome: effectiveDsh }
      }
      const appData = desktopDataDir(legacyProductName)
      const candidates = [
        ...(appData ? [join(appData, 'bot')] : []),
        join(homedir(), '.ds-bot', 'bot'),
        join(homedir(), '.dsh', 'bot'),
      ]
      for (const dir of candidates) {
        if (existsSync(join(dir, 'state.json'))) {
          return { home: dir, dshHome: dirname(dir) }
        }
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

    const loadLocalSecretsVault = async (homeDir) => {
      const secretsFile = join(homeDir, 'secrets.json')
      let raw
      try {
        raw = readFileSync(secretsFile, 'utf8')
      } catch (err) {
        if (err?.code === 'ENOENT') return { exists: false, locked: false, secrets: [], groupTombstones: [] }
        throw new Error(`Cannot read ${secretsFile}: ${err?.message ?? err}`)
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        throw new Error(`Invalid JSON in ${secretsFile}: ${err?.message ?? err}`)
      }
      const { decryptSecrets, isEncryptedSecretsFile, passphraseFromEnv } = await import('../src/host/secrets-crypto.js')
      if (isEncryptedSecretsFile(parsed)) {
        const envPass = passphraseFromEnv(process.env)
        if (!envPass || typeof envPass.passphrase !== 'string') {
          return { exists: true, locked: true, secrets: [], groupTombstones: [], lockError: envPass?.error }
        }
        const payload = decryptSecrets(parsed, envPass.passphrase)
        return {
          exists: true,
          locked: false,
          secrets: Array.isArray(payload?.secrets) ? payload.secrets : [],
          groupTombstones: Array.isArray(payload?.groupTombstones) ? payload.groupTombstones : [],
        }
      }
      return {
        exists: true,
        locked: false,
        secrets: Array.isArray(parsed?.secrets) ? parsed.secrets : [],
        groupTombstones: Array.isArray(parsed?.groupTombstones) ? parsed.groupTombstones : [],
      }
    }

    try {
      if (command === 'backup') {
        const [
          { rm },
          { createBackupArchive },
          { buildBackupTarget, pruneRetention },
          { BACKUP_CONFIG_FILE, BACKUP_SECRET_NAMES, normalizeConfig },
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
        const explicitOut = typeof flags.out === 'string' && flags.out.trim() !== ''
          ? resolve(expandHomePath(flags.out))
          : ''
        const explicitTarget = typeof flags.target === 'string' && flags.target.trim() !== ''
          ? flags.target.trim().toLowerCase()
          : ''
        const targetKind = explicitTarget || 'local'
        if (explicitOut && explicitTarget && explicitTarget !== 'local') {
          const message = `Cannot combine --out with --target ${explicitTarget}. Omit --out to upload to ${explicitTarget}, or use --target local.`
          if (asJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
          else console.error(message)
          return 2
        }
        if (targetKind !== 'local' && targetKind !== 'webdav' && targetKind !== 's3') {
          const message = `Unsupported backup target "${targetKind}". Expected local, webdav, or s3.`
          if (asJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
          else console.error(message)
          return 2
        }
        let explicitRetention
        if (flags.retention !== undefined) {
          const rawRetention = typeof flags.retention === 'string' ? flags.retention.trim() : ''
          if (!/^\d+$/.test(rawRetention) || !Number.isSafeInteger(Number(rawRetention))) {
            const message = `Invalid --retention value "${flags.retention}". Expected a non-negative integer.`
            if (asJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
            else console.error(message)
            return 2
          }
          explicitRetention = Number(rawRetention)
        }

        const readSavedBackupConfig = () => {
          const cfgPath = join(home, BACKUP_CONFIG_FILE)
          let raw
          try {
            raw = readFileSync(cfgPath, 'utf8')
          } catch (err) {
            if (err?.code === 'ENOENT') return normalizeConfig({}, home)
            throw new Error(`Cannot read ${cfgPath}: ${err?.message ?? err}`)
          }
          let parsed
          try {
            parsed = JSON.parse(raw)
          } catch (err) {
            throw new Error(`Invalid JSON in ${cfgPath}: ${err?.message ?? err}`)
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`Invalid backup config in ${cfgPath}: expected a JSON object`)
          }
          return normalizeConfig(parsed, home)
        }

        let resolvedTarget = null
        let resolvedRetention = explicitRetention
        if (!explicitOut) {
          const cfg = readSavedBackupConfig()
          if (resolvedRetention === undefined) {
            resolvedRetention = cfg.schedule.retention
          }
          if (targetKind === 'local') {
            const dir = typeof flags.dir === 'string' && flags.dir.trim() !== ''
              ? flags.dir.trim()
              : (cfg.local.dir || join(home, 'backups'))
            resolvedTarget = buildBackupTarget({ target: 'local', local: { dir } })
          } else {
            let webdavPassword = process.env.DS_BOT_BACKUP_WEBDAV_PASSWORD ?? ''
            let s3AccessKey = process.env.DS_BOT_BACKUP_S3_ACCESS_KEY ?? ''
            let s3SecretKey = process.env.DS_BOT_BACKUP_S3_SECRET_KEY ?? ''
            const needsVaultLookup = (targetKind === 'webdav' && !webdavPassword)
              || (targetKind === 's3' && (!s3AccessKey || !s3SecretKey))
            if (needsVaultLookup) {
              const vault = await loadLocalSecretsVault(home)
              if (vault.locked) {
                const detail = vault.lockError ? ` (${vault.lockError})` : ''
                throw new Error(
                  `Remote backup credentials are not set in environment variables and ${join(home, 'secrets.json')} is encrypted${detail}. `
                  + 'Set DS_BOT_SECRETS_PASSPHRASE / DS_BOT_SECRETS_PASSPHRASE_FILE or pass DS_BOT_BACKUP_* environment variables.',
                )
              }
              const byName = new Map(vault.secrets.map(s => [s?.name, s?.value]))
              if (!webdavPassword && typeof byName.get(BACKUP_SECRET_NAMES.webdavPassword) === 'string') {
                webdavPassword = byName.get(BACKUP_SECRET_NAMES.webdavPassword)
              }
              if (!s3AccessKey && typeof byName.get(BACKUP_SECRET_NAMES.s3AccessKey) === 'string') {
                s3AccessKey = byName.get(BACKUP_SECRET_NAMES.s3AccessKey)
              }
              if (!s3SecretKey && typeof byName.get(BACKUP_SECRET_NAMES.s3SecretKey) === 'string') {
                s3SecretKey = byName.get(BACKUP_SECRET_NAMES.s3SecretKey)
              }
            }
            resolvedTarget = buildBackupTarget(
              { ...cfg, target: targetKind },
              { webdavPassword, s3AccessKey, s3SecretKey },
            )
          }
        }

        let vaultPassphrase = ''
        if (includeSecrets) {
          const { passphraseFromEnv } = await import('../src/host/secrets-crypto.js')
          const envPass = passphraseFromEnv(process.env)
          if (envPass && typeof envPass.passphrase === 'string' && envPass.passphrase.trim() !== '') {
            vaultPassphrase = envPass.passphrase
          }
        }

        const result = await createBackupArchive({
          home,
          dshHome,
          includeSessions,
          includeSecrets,
          passphrase,
          vaultPassphrase,
          outputPath: explicitOut,
          keepTempFile: !explicitOut,
        })
        if (result.deferred) {
          if (asJson) console.log(JSON.stringify(result, null, 2))
          else console.error(`Backup deferred (${result.reason}): ${result.detail}`)
          return 1
        }
        let outputLocation = ''
        let pruned = []
        try {
          if (explicitOut) {
            outputLocation = explicitOut
          } else if (result.verified !== true) {
            outputLocation = ''
          } else {
            const uploaded = typeof resolvedTarget.uploadFile === 'function'
              ? await resolvedTarget.uploadFile(result.filename, result.archivePath)
              : await resolvedTarget.upload(result.filename, readFileSync(result.archivePath))
            outputLocation = uploaded.location
            if (Number.isInteger(resolvedRetention) && resolvedRetention > 0) {
              pruned = await pruneRetention({ list: () => resolvedTarget.list(), remove: n => resolvedTarget.remove(n), maxBackups: resolvedRetention })
            }
          }
        } finally {
          if (!explicitOut) {
            if (result.tempDir) {
              await rm(result.tempDir, { recursive: true, force: true }).catch(() => {})
            } else if (result.archivePath) {
              await rm(result.archivePath, { force: true }).catch(() => {})
            }
          }
        }
        const warnings = Array.isArray(result.warnings) ? result.warnings : []
        const summary = {
          ok: result.verified,
          filename: result.filename,
          target: targetKind,
          location: outputLocation,
          sizeBytes: result.sizeBytes,
          verified: result.verified,
          ...(warnings.length > 0 ? { warnings } : {}),
          botCount: result.manifest.botCount,
          roomCount: result.manifest.roomCount,
          includesSessions: result.manifest.includesSessions,
          includesSecrets: result.manifest.includesSecrets,
          pruned,
        }
        if (asJson) {
          console.log(JSON.stringify(summary, null, 2))
        } else {
          for (const warning of warnings) {
            console.error(`Warning: ${warning}`)
          }
          if (result.verified) {
            console.log(`Backup written: ${outputLocation} (${result.sizeBytes} bytes, ${result.manifest.botCount} bots, ${result.manifest.roomCount} groups)`)
          } else if (explicitOut) {
            console.log(`Backup written [UNVERIFIED]: ${outputLocation} (${result.sizeBytes} bytes, ${result.manifest.botCount} bots, ${result.manifest.roomCount} groups)`)
            console.error('Warning: backup archive is unverified because one or more session logs failed validation.')
          } else {
            console.error('Warning: backup archive is unverified because one or more session logs failed validation; skipped upload and retention pruning to preserve existing backups.')
          }
        }
        return result.verified ? 0 : 1
      }

      if (command === 'restore') {
        const { restoreBackupArchive } = await import('../src/host/backup.js')
        const archivePath = positional[0] || (typeof flags.in === 'string' ? flags.in : '')
        if (!archivePath) {
          const message = 'specify an archive path (e.g. ds-bot restore backup.zip [--mode merge|replace])'
          if (asJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
          else console.error(`ds-bot restore: ${message}`)
          return 2
        }
        const { home, dshHome } = resolveBotHome()
        const rawMode = typeof flags.mode === 'string' ? flags.mode.trim().toLowerCase() : ''
        if (flags.merge === true && rawMode !== '' && rawMode !== 'merge') {
          const message = `conflicting options: --merge cannot be combined with --mode ${rawMode}`
          if (asJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
          else console.error(`ds-bot restore: ${message}`)
          return 2
        }
        const mode = flags.merge === true
          ? 'merge'
          : (rawMode || 'merge')
        const passphrase = typeof flags.passphrase === 'string' ? flags.passphrase : (process.env.DS_BOT_BACKUP_PASSPHRASE ?? '')
        let vaultPassphrase = ''
        {
          const { passphraseFromEnv } = await import('../src/host/secrets-crypto.js')
          const envPass = passphraseFromEnv(process.env)
          if (envPass && typeof envPass.passphrase === 'string' && envPass.passphrase.trim() !== '') {
            vaultPassphrase = envPass.passphrase
          }
        }
        const restored = await restoreBackupArchive({
          archivePath: resolve(expandHomePath(archivePath)),
          home,
          dshHome,
          mode,
          passphrase,
          vaultPassphrase,
        })
        if (asJson) console.log(JSON.stringify(restored, null, 2))
        else {
          const r = restored.report
          console.log(`Restored (${r.mode}): +${r.addedBots.length} bots (${r.skippedBots.length} skipped), +${r.addedRooms.length} groups (${r.skippedRooms.length} skipped).`)
          if (Array.isArray(r.warnings) && r.warnings.length > 0) {
            for (const w of r.warnings) console.error(`Warning: ${w}`)
          }
        }
        return 0
      }

      if (command === 'export') {
        const [
          { readdirSync },
          {
            extractContentAttachments,
            extractItemAttachments,
            formatConversationExport,
            formatTimestamp,
            normalizeExportFormat,
            normalizeGroupLedgerRows,
            readReply,
            replyText,
          },
          { createZipBuffer },
          { bookFile, parseBook },
          { parseSessionLogBuffer },
          { REPLY_KIND, SOURCE_KIND, shouldHideSilentText },
          { redactDeep, redactor },
          { stripToolCallTags },
          { encodeDshSegment },
        ] = await Promise.all([
          import('node:fs'),
          import('../src/host/chat-export-format.js'),
          import('../src/host/zip.js'),
          import('../src/host/ledger.js'),
          import('../src/host/session-log-repair.js'),
          import('../src/host/constants.js'),
          import('../src/host/secrets-redact.js'),
          import('../src/shared/assistant-text.js'),
          import('../src/host/backup.js'),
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

        let cachedGroupMask = null
        const getGroupVaultMask = async () => {
          if (cachedGroupMask !== null) return cachedGroupMask
          const vault = await loadLocalSecretsVault(home)
          if (vault.locked) {
            const detail = vault.lockError ? ` (${vault.lockError})` : ''
            throw new Error(
              `Cannot export group chat while ${join(home, 'secrets.json')} is encrypted and locked${detail}. `
              + 'Set DS_BOT_SECRETS_PASSPHRASE or DS_BOT_SECRETS_PASSPHRASE_FILE so group vault redaction can run.',
            )
          }
          const tombstones = Array.isArray(vault.groupTombstones) ? vault.groupTombstones : []
          const entries = [
            ...vault.secrets,
            ...tombstones,
          ]
            .filter(s => typeof s?.value === 'string' && s.value.length > 0)
            .map(s => ({ name: typeof s.name === 'string' ? s.name : '', value: s.value }))
          const metadata = [
            ...vault.secrets,
            ...tombstones,
            ...Object.values(state.secretRequests ?? {}).flat(),
          ]
            .filter(s => s && typeof s === 'object')
            .map(s => ({
              name: typeof s.name === 'string' ? s.name : '',
              purpose: typeof s.purpose === 'string' ? s.purpose : '',
            }))
            .filter(m => m.name.length > 0 || m.purpose.length > 0)
          const maskFn = (entries.length === 0 && metadata.length === 0)
            ? (v => v)
            : redactor(entries, { anonymous: true, metadata })
          cachedGroupMask = {
            redactText: value => (typeof value === 'string' ? maskFn(value) : value),
            redactAttachmentMeta: (file) => {
              if (!file || typeof file !== 'object') return file
              const {
                attachmentId: _attachmentId,
                sessionId: _sessionId,
                mediaType: _mediaType,
                mime: _mime,
                mimeType: _mimeType,
                kind: _kind,
                ...display
              } = file
              const masked = redactDeep(display, maskFn)
              return masked === display ? file : { ...file, ...masked }
            },
          }
          return cachedGroupMask
        }

        const isLegacyUserRowShape = rec => (
          rec !== null
          && typeof rec === 'object'
          && rec.event === undefined
          && rec.kind === undefined
          && rec.botId === undefined
          && rec.who === 'User'
          && rec.schedule !== true
          && rec.dispatch !== 'pending'
          && !Number.isFinite(rec.originTime)
          && !(typeof rec.rpcId === 'string' && rec.rpcId.trim() !== '')
          && !(typeof rec.messageId === 'string' && rec.messageId.trim() !== '')
        )

        const filterAndSortGroupRows = (rawRows) => {
          const legacySkippedAll = new Set()
          const legacyUserEvents = new Map()
          for (const rec of rawRows) {
            if (!rec || typeof rec !== 'object') continue
            if (
              rec.event === 'dispatched'
              && Number.isInteger(rec.targetSeq)
              && rec.all === true
              && rec.skipped === 'legacy-round-completed'
            ) {
              legacySkippedAll.add(rec.targetSeq)
            }
            if (
              isLegacyUserRowShape(rec)
              && Number.isInteger(rec.eventSeq)
              && typeof rec.eventSession === 'string'
              && rec.eventSession !== ''
            ) {
              let set = legacyUserEvents.get(rec.eventSession)
              if (!set) {
                set = new Set()
                legacyUserEvents.set(rec.eventSession, set)
              }
              set.add(rec.eventSeq)
            }
          }
          const isLegacyColdDuplicate = rec => (
            rec !== null
            && typeof rec === 'object'
            && rec.event === undefined
            && rec.kind === undefined
            && rec.botId === undefined
            && rec.session !== true
            && (
              (Number.isInteger(rec.seq) && legacySkippedAll.has(rec.seq))
              || (
                Number.isFinite(rec.originTime)
                && typeof rec.eventSession === 'string'
                && rec.eventSession !== ''
                && Number.isInteger(rec.eventSeq)
                && legacyUserEvents.get(rec.eventSession)?.has(rec.eventSeq) === true
              )
            )
          )
          const indexed = rawRows
            .filter(rec => !isLegacyColdDuplicate(rec))
            .map((rec, idx) => ({ rec, idx }))
          indexed.sort((a, b) => {
            const sa = Number.isInteger(a.rec?.seq) ? a.rec.seq : null
            const sb = Number.isInteger(b.rec?.seq) ? b.rec.seq : null
            if (sa !== null && sb !== null && sa !== sb) return sa - sb
            return a.idx - b.idx
          })
          return indexed.map(item => item.rec)
        }

        const readGroupLedger = (roomId) => {
          const file = join(home, 'ledger', bookFile(`group-${roomId}`))
          if (!existsSync(file)) return []
          return parseBook(readFileSync(file, 'utf8'))
        }

        const buildGroupTranscript = async (room) => {
          const mask = await getGroupVaultMask()
          const ledgerRows = readGroupLedger(room.id)
          const fromLegacyRoomLog = ledgerRows.length === 0
          const rawRows = !fromLegacyRoomLog ? ledgerRows : (Array.isArray(room.log) ? room.log : [])
          const filteredRows = filterAndSortGroupRows(rawRows)
          const messages = normalizeGroupLedgerRows(filteredRows, bots, {
            keepSessionMirrors: fromLegacyRoomLog,
            redactText: mask.redactText,
            redactAttachmentMeta: mask.redactAttachmentMeta,
          })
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

        const SESSION_LOG_SUFFIXES = [
          '.v4.jsonl.zstd',
          '.v4.jsonl.zst',
          '.v4.jsonl',
          '.jsonl.zstd',
          '.jsonl.zst',
          '.jsonl',
        ]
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

        const selectPreferredSessionLogs = (files, dirPath) => {
          const v4Files = files.filter(isV4SessionLog)
          const candidates = v4Files.length > 0 ? v4Files : files.filter(isLegacySessionLog)
          const stemOf = fname => fname.replace(/(?:\.v4)?\.jsonl(?:\.zstd|\.zst)?$/, '')
          const priorityOf = (fname) => {
            if (fname.endsWith('.zstd')) return 3
            if (fname.endsWith('.zst')) return 2
            return 1
          }
          const byStem = new Map()
          for (const fname of candidates) {
            const stem = stemOf(fname)
            const prev = byStem.get(stem)
            if (!prev) {
              byStem.set(stem, fname)
              continue
            }
            const pNew = priorityOf(fname)
            const pOld = priorityOf(prev)
            if (pNew > pOld) {
              byStem.set(stem, fname)
            } else if (pNew === pOld && dirPath) {
              try {
                if (statSync(join(dirPath, fname)).mtimeMs > statSync(join(dirPath, prev)).mtimeMs) {
                  byStem.set(stem, fname)
                }
              } catch { /* keep previous */ }
            }
          }
          return [...byStem.values()].sort()
        }

        const safeEncodeSessionSegment = (sessionId) => {
          try {
            return encodeDshSegment(sessionId)
          } catch {
            return sessionId
          }
        }
        const isExactFlatSessionFile = (fname, sessionId, encodedId = sessionId) => SESSION_LOG_SUFFIXES.some(
          suffix => fname === `${sessionId}${suffix}` || (encodedId !== sessionId && fname === `${encodedId}${suffix}`),
        )
        const isPrefixedFlatSessionFile = (fname, sessionId, encodedId = sessionId) => SESSION_LOG_SUFFIXES.some(
          suffix => fname.endsWith(`-${sessionId}${suffix}`)
            || fname.endsWith(`_${sessionId}${suffix}`)
            || (encodedId !== sessionId && (fname.endsWith(`-${encodedId}${suffix}`) || fname.endsWith(`_${encodedId}${suffix}`))),
        )
        const readFlatSessionHeaderId = (fullPath, fname) => {
          try {
            const rawBytes = readFileSync(fullPath)
            const isZstd = fname.endsWith('.zstd') || fname.endsWith('.zst')
            const parsed = parseSessionLogBuffer(rawBytes, isZstd ? { compressed: true } : undefined)
            return typeof parsed.header?.id === 'string' && parsed.header.id !== '' ? parsed.header.id : null
          } catch {
            return null
          }
        }
        const isFlatSessionFileFor = (fname, sessionId, encodedId, fullPath = null) => {
          if (isExactFlatSessionFile(fname, sessionId, encodedId)) return true
          if (isPrefixedFlatSessionFile(fname, sessionId, encodedId)) {
            return fullPath !== null && readFlatSessionHeaderId(fullPath, fname) === sessionId
          }
          return false
        }

        const findSessionLogSources = (rootDir, sessionId, depth = 0, out = [], encodedId = safeEncodeSessionSegment(sessionId)) => {
          if (depth > 3 || !existsSync(rootDir)) return out
          let entries
          try {
            entries = readdirSync(rootDir, { withFileTypes: true })
          } catch {
            return out
          }
          const flatMatches = []
          for (const dirent of entries) {
            const full = join(rootDir, dirent.name)
            if (dirent.isDirectory()) {
              if (dirent.name === sessionId || dirent.name === encodedId) {
                out.push({ kind: 'dir', dir: full })
              } else if (depth < 3) {
                findSessionLogSources(full, sessionId, depth + 1, out, encodedId)
              }
            } else if (dirent.isFile() && isFlatSessionFileFor(dirent.name, sessionId, encodedId, full)) {
              flatMatches.push(dirent.name)
            }
          }
          if (flatMatches.length > 0) {
            out.push({ kind: 'flat', dir: rootDir, files: flatMatches.sort() })
          }
          return out
        }

        const readSessionEvents = (sessionId, warnings) => {
          const sessionsRoot = join(dshHome, 'sessions')
          const sources = findSessionLogSources(sessionsRoot, sessionId)
          if (sources.length === 0) return null
          if (sources.length > 1) {
            const locations = sources.map(s => s.dir).join(', ')
            throw new Error(`Duplicate session logs found for session "${sessionId}" in multiple directories: ${locations}`)
          }
          const source = sources[0]
          const candidateNames = source.kind === 'dir' ? readdirSync(source.dir).sort() : source.files
          const files = selectPreferredSessionLogs(candidateNames, source.dir)
          if (files.length === 0) return null

          const rawEvents = []
          let sawValidLog = false
          for (const fname of files) {
            const full = join(source.dir, fname)
            const rawBytes = readFileSync(full)
            const isZstd = fname.endsWith('.zstd') || fname.endsWith('.zst')
            try {
              const parsed = parseSessionLogBuffer(rawBytes, isZstd ? { compressed: true } : undefined)
              if (parsed.header?.id !== sessionId) {
                warnings.push(`Session "${sessionId}" (${fname}) skipped: header id "${parsed.header?.id ?? ''}" does not match "${sessionId}"`)
                continue
              }
              if (Array.isArray(parsed.frameIssues) && parsed.frameIssues.length > 0) {
                const codes = [...new Set(parsed.frameIssues.map(i => i?.code || i?.message || 'parse-issue'))].join(', ')
                warnings.push(`Session "${sessionId}" (${fname}) had ${parsed.frameIssues.length} truncation/parse issue(s): ${codes}`)
              }
              let count = 0
              for (const ev of parsed.events) {
                if (ev?.type) {
                  rawEvents.push(ev)
                  count += 1
                }
              }
              if (count > 0 || (parsed.frameIssues?.length ?? 0) === 0) {
                sawValidLog = true
              }
            } catch (err) {
              if (isZstd) throw err
              // Line-by-line fallback is only for genuine headerless legacy plain-text JSONL files.
              const text = rawBytes.toString('utf8')
              const lines = text.split('\n').filter(line => line.trim() !== '')
              if (lines.length === 0) continue
              let firstRow
              try {
                firstRow = JSON.parse(lines[0])
              } catch {
                throw err
              }
              if (firstRow?.type === 'session') {
                throw err
              }
              let validInFile = 0
              let skippedLines = 0
              for (const line of lines) {
                try {
                  const row = JSON.parse(line)
                  if (row?.kind === 'event' && row.event?.type) {
                    rawEvents.push(row.event)
                    validInFile += 1
                  } else if (row?.type) {
                    rawEvents.push(row)
                    validInFile += 1
                  }
                } catch {
                  skippedLines += 1
                }
              }
              if (skippedLines > 0) {
                warnings.push(`Session "${sessionId}" (${fname}) skipped ${skippedLines} unreadable line(s)`)
              }
              if (validInFile > 0) {
                sawValidLog = true
              }
            }
          }
          if (!sawValidLog) return null

          // Sort by integer seq (preserving order for events without seq) and deduplicate by seq.
          const indexed = rawEvents.map((ev, idx) => ({ ev, idx }))
          indexed.sort((a, b) => {
            const sa = Number.isInteger(a.ev?.seq) ? a.ev.seq : null
            const sb = Number.isInteger(b.ev?.seq) ? b.ev.seq : null
            if (sa !== null && sb !== null && sa !== sb) return sa - sb
            return a.idx - b.idx
          })
          const deduped = []
          const seenSeq = new Set()
          for (const { ev } of indexed) {
            if (Number.isInteger(ev?.seq)) {
              if (seenSeq.has(ev.seq)) continue
              seenSeq.add(ev.seq)
            }
            deduped.push(ev)
          }
          return deduped
        }

        const NON_FOREGROUND_RE = /^fg:/
        const isHiddenBotInputSource = (src) => {
          if (src?.kind !== SOURCE_KIND) return false
          if (src.audience === 'user') return false
          if (src.handoff === true && src.resume !== true) return false
          if (src.role === 'request' || src.role === 'room') return true
          if (!['reply', 'report', 'task-report', 'ask_back', 'answer'].includes(src.role)) return false
          const coordWorkId = typeof src.coordWorkId === 'string' ? src.coordWorkId : ''
          const workId = typeof src.work === 'string' ? src.work : ''
          return (coordWorkId !== '' && !NON_FOREGROUND_RE.test(coordWorkId))
            || (workId !== '' && !NON_FOREGROUND_RE.test(workId))
        }

        const scanTurnBoundaries = (events) => {
          const humanBoundary = new Map()
          const hiddenBotInputTurns = new Set()
          let scanTurn
          let pendingHumanIdx
          let pendingHiddenBot = false
          for (const [eventIndex, event] of events.entries()) {
            if (event.type === 'turn/start' && typeof event.data?.turn === 'number' && Number.isInteger(event.data.turn)) {
              scanTurn = event.data.turn
              if (pendingHiddenBot) hiddenBotInputTurns.add(scanTurn)
              if (pendingHumanIdx !== undefined) {
                if (!humanBoundary.has(scanTurn)) humanBoundary.set(scanTurn, pendingHumanIdx)
                pendingHumanIdx = undefined
              }
              pendingHiddenBot = false
            } else if (event.type === 'turn/end') {
              scanTurn = undefined
              pendingHumanIdx = undefined
              pendingHiddenBot = false
            } else if (event.type === 'user/message') {
              const src = event.data?.source
              const eventTurn = typeof event.data?.turn === 'number' && Number.isInteger(event.data.turn) ? event.data.turn : scanTurn
              if (isHiddenBotInputSource(src)) {
                if (eventTurn !== undefined) hiddenBotInputTurns.add(eventTurn)
                else pendingHiddenBot = true
              }
              if (src?.kind === 'user' || src?.kind === REPLY_KIND) {
                if (eventTurn !== undefined) {
                  if (!humanBoundary.has(eventTurn)) humanBoundary.set(eventTurn, eventIndex)
                } else if (pendingHumanIdx === undefined) pendingHumanIdx = eventIndex
              }
            }
          }
          return { humanBoundary, hiddenBotInputTurns }
        }

        const isBotRelayTrigger = src => src?.kind === SOURCE_KIND
          && src.audience !== 'user'
          && src.silent !== true
          && src.handoff !== true
          && ['reply', 'report', 'task-report', 'ask_back', 'request', 'answer'].includes(src.role)

        const buildBotTranscript = (bot, { requireReadable = false, warnings = [] } = {}) => {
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
            const events = readSessionEvents(sid, warnings)
            if (events === null) continue
            readableSessions += 1
            const hiddenTurns = new Set(Array.isArray(state.exchangeTurns?.[sid]) ? state.exchangeTurns[sid] : [])
            const { humanBoundary, hiddenBotInputTurns } = scanTurnBoundaries(events)
            const isHidden = (eventTurn, eventIndex) => {
              const boundary = eventTurn === undefined ? undefined : humanBoundary.get(eventTurn)
              const mixed = boundary !== undefined && hiddenBotInputTurns.has(eventTurn)
              if (boundary !== undefined && Number.isInteger(eventIndex) && eventIndex >= boundary) return false
              if (mixed) return true
              return hiddenTurns.has(eventTurn)
            }

            let currentTurn = undefined
            let turnKind = undefined
            const pendingDeliverables = new Map()
            const lastAssistantByTurn = new Map()
            const flushTurnDeliverables = (turnKey) => {
              const entry = pendingDeliverables.get(turnKey)
              if (!entry || entry.attachments.length === 0) return
              pendingDeliverables.delete(turnKey)
              const owner = lastAssistantByTurn.get(turnKey)
              if (owner) {
                owner.attachments = [...(owner.attachments ?? []), ...entry.attachments]
              } else {
                messages.push({
                  role: 'assistant',
                  speaker: bot.name || bot.id,
                  timestamp: entry.timestamp,
                  text: '',
                  attachments: entry.attachments,
                })
              }
            }

            for (const [eventIndex, ev] of events.entries()) {
              if (ev?.type === 'turn/start') {
                if (currentTurn !== undefined) flushTurnDeliverables(currentTurn)
                if (typeof ev.data?.turn === 'number' && Number.isInteger(ev.data.turn)) {
                  currentTurn = ev.data.turn
                }
                turnKind = undefined
                continue
              }
              if (ev?.type === 'turn/end') {
                if (currentTurn !== undefined) flushTurnDeliverables(currentTurn)
                currentTurn = undefined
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
                if (source?.kind === REPLY_KIND) {
                  const rawText = extractContentText(ev.data?.content ?? ev.data?.message?.content)
                  const parsedReply = readReply(rawText)
                  if (!parsedReply || (parsedReply.questions === undefined && parsedReply.handoff === undefined && parsedReply.views === undefined)) {
                    continue
                  }
                  const formattedReply = replyText(rawText)
                  if (!formattedReply) continue
                  messages.push({
                    role: 'user',
                    speaker: 'User',
                    timestamp: formatTimestamp(ev.time),
                    text: formattedReply,
                  })
                } else if (source?.kind === 'user') {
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
                if (isHidden(deliveryTurn, eventIndex)) continue
                const files = (Array.isArray(ev.data?.files) ? ev.data.files : [])
                  .filter(f => typeof f?.path === 'string' && f.path.trim() !== '')
                const attachments = extractItemAttachments({ kind: 'deliverables', files })
                if (attachments.length === 0) continue
                const turnKey = deliveryTurn ?? `__untracked_${eventIndex}`
                const owner = deliveryTurn !== undefined ? lastAssistantByTurn.get(deliveryTurn) : undefined
                if (owner) {
                  owner.attachments = [...(owner.attachments ?? []), ...attachments]
                } else {
                  const existing = pendingDeliverables.get(turnKey)
                  if (existing) {
                    existing.attachments.push(...attachments)
                  } else {
                    pendingDeliverables.set(turnKey, { timestamp: formatTimestamp(ev.time), attachments: [...attachments] })
                  }
                }
              } else if (ev?.type === 'assistant/message') {
                const eventTurn = ev.data?.turn ?? currentTurn
                if (isHidden(eventTurn, eventIndex)) continue
                const content = ev.data?.message?.content
                const blocks = Array.isArray(content)
                  ? content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => stripToolCallTags(b.text).trim()).filter(Boolean)
                  : (typeof content === 'string' ? [stripToolCallTags(content).trim()].filter(Boolean) : [])
                const visibleBlocks = blocks.filter(text => !shouldHideSilentText(text, turnKind === 'bot'))
                if (visibleBlocks.length === 0) continue
                const turnKey = eventTurn
                const pending = turnKey !== undefined ? pendingDeliverables.get(turnKey) : undefined
                if (pending) pendingDeliverables.delete(turnKey)
                const msg = {
                  role: 'assistant',
                  speaker: bot.name || bot.id,
                  timestamp: formatTimestamp(ev.time),
                  text: visibleBlocks.join('\n\n'),
                  ...(pending && pending.attachments.length > 0 ? { attachments: pending.attachments } : {}),
                }
                messages.push(msg)
                if (turnKey !== undefined) lastAssistantByTurn.set(turnKey, msg)
              }
            }
            for (const turnKey of [...pendingDeliverables.keys()]) {
              flushTurnDeliverables(turnKey)
            }
          }
          if (requireReadable && readableSessions === 0) {
            throw new Error(`No readable DSH session logs found for Bot "${bot.name || bot.id}" under ${join(dshHome, 'sessions')}. Start DS Bot and export from Settings → Backup & export, or check --home / --dsh-home / DSH_HOME.`)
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
        const warnings = []
        const errors = []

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
            try {
              const formatted = formatConversationExport(buildBotTranscript(bot, { requireReadable: true, warnings }), format)
              zipEntries.push({ name: uniqueName('bots', formatted.filename), data: formatted.bytes })
              messageCount += formatted.messageCount
              conversationCount += 1
            } catch (err) {
              errors.push({ kind: 'bot', id: bot.id, name: bot.name || bot.id, error: err?.message ?? String(err) })
            }
          }
          for (const room of Object.values(rooms)) {
            try {
              const formatted = formatConversationExport(await buildGroupTranscript(room), format)
              zipEntries.push({ name: uniqueName('groups', formatted.filename), data: formatted.bytes })
              messageCount += formatted.messageCount
              conversationCount += 1
            } catch (err) {
              errors.push({ kind: 'group', id: room.id, name: room.name || room.id, error: err?.message ?? String(err) })
            }
          }
          if (conversationCount === 0 && errors.length > 0) {
            throw new Error(`Export failed for all ${errors.length} conversation(s): ${errors[0].error}`)
          }
          if (errors.length > 0) {
            zipEntries.push({
              name: '_export-errors.json',
              data: Buffer.from(`${JSON.stringify({ errors }, null, 2)}\n`, 'utf8'),
            })
          }
          outFilename = `ds-bot-conversations-${new Date().toISOString().slice(0, 10)}.zip`
          outBytes = createZipBuffer(zipEntries)
        } else if (typeof flags.group === 'string') {
          const room = findByIdOrName(rooms, flags.group)
          if (!room) throw new Error(`Group "${flags.group}" not found`)
          const formatted = formatConversationExport(await buildGroupTranscript(room), format)
          outFilename = formatted.filename
          outBytes = formatted.bytes
          messageCount = formatted.messageCount
          conversationCount = 1
        } else {
          const query = typeof flags.bot === 'string' ? flags.bot : positional[0]
          const bot = findByIdOrName(bots, query)
          const room = bot ? null : findByIdOrName(rooms, query)
          if (!bot && !room) throw new Error(`Conversation "${query}" not found`)
          const transcript = bot
            ? buildBotTranscript(bot, { requireReadable: true, warnings })
            : await buildGroupTranscript(room)
          const formatted = formatConversationExport(transcript, format)
          outFilename = formatted.filename
          outBytes = formatted.bytes
          messageCount = formatted.messageCount
          conversationCount = 1
        }

        const outPath = typeof flags.out === 'string' && flags.out.trim() !== ''
          ? resolve(expandHomePath(flags.out))
          : resolve(process.cwd(), outFilename)
        mkdirSync(dirname(outPath), { recursive: true })
        writeFileSync(outPath, outBytes, { mode: 0o600 })
        if (process.platform !== 'win32') {
          try { chmodSync(outPath, 0o600) } catch { /* best-effort on non-POSIX filesystems */ }
        }
        const summary = {
          ok: true,
          format,
          path: outPath,
          filename: basename(outPath),
          byteLength: outBytes.length,
          messageCount,
          conversationCount,
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(errors.length > 0 ? { errors } : {}),
        }
        if (asJson) {
          console.log(JSON.stringify(summary, null, 2))
        } else {
          console.log(`Exported ${conversationCount} conversation(s) (${messageCount} messages) to ${outPath}`)
          for (const w of warnings) console.error(`Warning: ${w}`)
          if (errors.length > 0) {
            console.error(`Note: ${errors.length} conversation(s) could not be exported; details written to _export-errors.json.`)
          }
        }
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
