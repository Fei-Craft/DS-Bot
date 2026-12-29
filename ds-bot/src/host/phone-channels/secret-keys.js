// Lossless unique Secret Vault key encoding and exact declared-field lookup/delete helpers
// for multi-channel phone transports. Never uses wildcard prefix scanning or prefix deletion.
import { createHash } from 'node:crypto'
import { CHANNEL_ID_RE } from '../../../link.js'

const KEY_PREFIX = 'LINK_CHANNEL_'
const HASH_PREFIX = 'LINK_CHANNEL__H_'
const MAX_SECRET_NAME_LEN = 64
const FIELD_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * Bijective prefix-free encoding of arbitrary ASCII/UTF-8 strings into `[A-Z0-9_]`
 * that never produces `__` (double underscore), so `<encId>__<encField>` is 100%
 * lossless and injective across `-`, `_`, `.`, and case differences.
 */
function encodeSegment(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    const code = raw.charCodeAt(i)
    if (code >= 0x30 && code <= 0x39) {
      out += ch
    } else if (code >= 0x61 && code <= 0x7a) {
      out += ch.toUpperCase()
    } else if (code >= 0x41 && code <= 0x5a) {
      out += `_C${ch}`
    } else if (ch === '_') {
      out += '_U'
    } else if (ch === '-') {
      out += '_D'
    } else if (ch === '.') {
      out += '_P'
    } else {
      const bytes = Buffer.from(ch, 'utf8')
      for (const byte of bytes) {
        out += `_X${byte.toString(16).toUpperCase().padStart(2, '0')}`
      }
    }
  }
  return out
}

/**
 * Derives the deterministic, collision-free Secret Vault key name for `(channelId, fieldKey)`.
 * Always conforms to `secrets.js` `SECRET_NAME` (`/^[A-Z][A-Z0-9_]{0,63}$/`):
 *   - Fits in <= 64 chars: `LINK_CHANNEL_<ENC_ID>__<ENC_FIELD>` (starts with `[A-Z0-9]` after prefix)
 *   - Exceeds 64 chars:    `LINK_CHANNEL__H_<48-HEX-SHA256>` (distinct `__H_` tag cannot collide)
 */
export function channelSecretKey(channelId, fieldKey) {
  if (typeof channelId !== 'string' || !CHANNEL_ID_RE.test(channelId)) {
    throw new Error(`Invalid channel id for secret key: ${String(channelId)}`)
  }
  if (typeof fieldKey !== 'string' || !FIELD_KEY_RE.test(fieldKey)) {
    throw new Error(`Invalid channel secret field key: ${String(fieldKey)}`)
  }
  const encoded = `${KEY_PREFIX}${encodeSegment(channelId)}__${encodeSegment(fieldKey)}`
  if (encoded.length <= MAX_SECRET_NAME_LEN) return encoded
  const digest = createHash('sha256').update(`${channelId}\0${fieldKey}`).digest('hex').slice(0, 48).toUpperCase()
  return `${HASH_PREFIX}${digest}`
}

/**
 * Returns the exact list of secret field keys declared by a `HostChannelProvider`.
 */
export function declaredSecretFieldKeys(provider) {
  if (!provider || !Array.isArray(provider.fields)) return []
  const keys = []
  const seen = new Set()
  for (const field of provider.fields) {
    if (!field || typeof field !== 'object') continue
    const isSecret = field.secret === true || (field.type === 'secret' && field.secret !== false)
    if (!isSecret) continue
    if (typeof field.key !== 'string' || !FIELD_KEY_RE.test(field.key)) continue
    if (seen.has(field.key)) continue
    seen.add(field.key)
    keys.push(field.key)
  }
  return keys
}

/**
 * Maps `(channelId, fieldKeys)` to the exact Vault key names for only those fields.
 */
export function channelSecretKeysFor(channelId, fieldKeys) {
  const out = []
  const seen = new Set()
  for (const fieldKey of fieldKeys ?? []) {
    if (typeof fieldKey !== 'string' || !FIELD_KEY_RE.test(fieldKey)) continue
    if (seen.has(fieldKey)) continue
    seen.add(fieldKey)
    out.push({ fieldKey, vaultKey: channelSecretKey(channelId, fieldKey) })
  }
  return out
}

/**
 * Reads one declared channel secret from the Secret Vault, loading the store first and
 * clearly distinguishing `'vault-locked'` from `'missing'`.
 * @returns {Promise<{ status: 'ok', value: string } | { status: 'missing' } | { status: 'vault-locked' }>}
 */
export async function readChannelSecret(secretStore, channelId, fieldKey) {
  const vaultKey = channelSecretKey(channelId, fieldKey)
  if (typeof secretStore?.loadSecrets === 'function') {
    await secretStore.loadSecrets()
  }
  if (secretStore?.secretStoreStatus?.()?.locked === true) {
    return { status: 'vault-locked' }
  }
  const value = secretStore?.secretValue?.(vaultKey)
  if (typeof value === 'string' && value.length > 0) {
    return { status: 'ok', value }
  }
  return { status: 'missing' }
}

/**
 * Writes one channel secret into the Secret Vault with `scope: []` (host-only; never
 * injected into any Bot shell).
 */
export async function writeChannelSecret(secretStore, channelId, fieldKey, value, { label } = {}) {
  const vaultKey = channelSecretKey(channelId, fieldKey)
  if (typeof secretStore?.secretEndpoint !== 'function') {
    throw new Error('Secret store is unavailable')
  }
  const purpose = label ? `Phone channel ${label} (${fieldKey})` : `Phone channel ${channelId} (${fieldKey})`
  await secretStore.secretEndpoint('secret-set', {
    name: vaultKey,
    value: String(value),
    scope: [],
    purpose,
  })
  return vaultKey
}

/**
 * Deletes ONLY the exact Vault keys corresponding to `fieldKeys` for `channelId`.
 * Never scans or wildcard-deletes any unrelated Vault keys.
 */
export async function deleteChannelSecrets(secretStore, channelId, fieldKeys) {
  const entries = channelSecretKeysFor(channelId, fieldKeys)
  if (entries.length === 0) return []
  if (typeof secretStore?.secretEndpoint !== 'function') return []
  if (typeof secretStore?.loadSecrets === 'function') {
    await secretStore.loadSecrets()
  }
  const deleted = []
  for (const { vaultKey } of entries) {
    try {
      await secretStore.secretEndpoint('secret-delete', { name: vaultKey })
      deleted.push(vaultKey)
    } catch (error) {
      if (String(error?.message ?? '') === 'No such key') continue
      throw error
    }
  }
  return deleted
}

/**
 * Computes an in-memory status summary and change digest for a channel's exact declared
 * secret fields without persisting or exposing secret values.
 */
export function inspectChannelSecretsSync(secretStore, channelId, fieldKeys) {
  const entries = channelSecretKeysFor(channelId, fieldKeys)
  if (entries.length === 0) {
    return { locked: false, statuses: {}, digest: '' }
  }
  if (secretStore?.secretStoreStatus?.()?.locked === true) {
    const statuses = Object.fromEntries(entries.map(({ fieldKey }) => [fieldKey, 'vault-locked']))
    return { locked: true, statuses, digest: 'vault-locked' }
  }
  const hash = createHash('sha256')
  const statuses = {}
  for (const { fieldKey, vaultKey } of entries) {
    const value = secretStore?.secretValue?.(vaultKey)
    if (typeof value === 'string' && value.length > 0) {
      statuses[fieldKey] = 'set'
      hash.update(`${fieldKey}=1\0${value}\0`)
    } else {
      statuses[fieldKey] = 'missing'
      hash.update(`${fieldKey}=0\0`)
    }
  }
  return { locked: false, statuses, digest: hash.digest('hex') }
}
