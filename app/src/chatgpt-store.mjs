import * as filesystem from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

// Learned unsupported efforts: bounded non-secret capability data (model slug -> effort
// levels). Older records have no such field and stay valid.
const validUnsupportedEfforts = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  if (entries.length > 256) return false
  return entries.every(([slug, levels]) => typeof slug === 'string' && slug.length > 0 && slug.length <= 128
    && Array.isArray(levels) && levels.length <= 16
    && levels.every(level => typeof level === 'string' && level.length > 0 && level.length <= 32))
}

export class ChatGPTStoreError extends Error {
  constructor() { super('ChatGPT credentials could not be stored or read securely.'); this.name = 'ChatGPTStoreError' }
}

export function createChatGPTStore({ userData, safeStorage, fs = filesystem, platform = process.platform, mockKeychain = false }) {
  const file = join(userData, 'chatgpt-signin.enc')
  const supported = () => {
    try {
      return !(platform === 'darwin' && mockKeychain)
        && safeStorage.isEncryptionAvailable()
        && !(platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
    } catch { return false }
  }
  return {
    supported,
    async read() {
      let data
      if (platform === 'darwin') {
        if (mockKeychain) throw new ChatGPTStoreError()
        try {
          data = await fs.readFile(file)
        } catch (error) {
          if (error.code === 'ENOENT') return undefined
          throw new ChatGPTStoreError()
        }
        if (!supported()) throw new ChatGPTStoreError()
      } else {
        if (!supported()) throw new ChatGPTStoreError()
        try {
          data = await fs.readFile(file)
        } catch (error) {
          if (error.code === 'ENOENT') return undefined
          throw new ChatGPTStoreError()
        }
      }
      try {
        const record = JSON.parse(safeStorage.decryptString(data))
        if (record.version !== 1 || typeof record.hostId !== 'string'
          || !/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(record.hostId)
          || (record.clientId !== undefined && (typeof record.clientId !== 'string' || !record.clientId || record.clientId === 'dynamic_agent_client'))
          || (record.tokens && (!record.clientId || typeof record.subject !== 'string' || typeof record.issuer !== 'string'
            || typeof record.tokens.accessToken !== 'string' || !record.tokens.accessToken
            || typeof record.tokens.refreshToken !== 'string' || !record.tokens.refreshToken
            || !Number.isFinite(record.tokens.expiresAt) || !Array.isArray(record.tokens.scopes)
            || !record.tokens.scopes.every(scope => typeof scope === 'string')))) throw new ChatGPTStoreError()
        // Learned unsupported efforts are non-secret capability data: discard only that
        // field when malformed instead of locking out otherwise valid credentials.
        if (record.unsupportedEfforts !== undefined && !validUnsupportedEfforts(record.unsupportedEfforts)) {
          delete record.unsupportedEfforts
        }
        return record
      } catch {
        throw new ChatGPTStoreError()
      }
    },
    async write(record) {
      if (!supported()) throw new ChatGPTStoreError()
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        const encrypted = safeStorage.encryptString(JSON.stringify(record))
        await fs.mkdir(userData, { recursive: true, mode: 0o700 })
        const handle = await fs.open(temporary, 'wx', 0o600)
        try { await handle.writeFile(encrypted); await handle.sync() } finally { await handle.close() }
        // A Windows reader can briefly block replacement of the encrypted file.
        for (let attempt = 0; ; attempt++) {
          try { await fs.rename(temporary, file); break } catch (error) {
            if (platform !== 'win32' || attempt >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
            await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1)))
          }
        }
      } catch { throw new ChatGPTStoreError() } finally {
        await fs.unlink(temporary).catch(() => {})
      }
    },
  }
}
