// Registry for external secret providers: the built-in 1Password `op://` driver and
// plugin-provided drivers registered through `host.registerSecretProvider(driver)`.
// Registration validates the declarative contract and returns an instance-scoped
// revoke function, so a stale revoke never removes a newer driver with the same kind.
import { createOnePasswordDriver } from './onepassword.js'
import { secretProviderMetadataOf, validateSecretProviderDriver } from './contract.js'

export function createProviderRegistry(drivers = [], options = {}) {
  /** @type {Map<string, { driver: any, metadata: any }>} */
  const byKind = new Map()
  const builtinKinds = new Set(Array.isArray(options.builtin) ? options.builtin : [])

  function register(driver, { builtin } = {}) {
    validateSecretProviderDriver(driver)
    const kind = driver.kind
    if (byKind.has(kind)) {
      throw new Error(`Secret provider kind "${kind}" is already registered.`)
    }
    const metadata = secretProviderMetadataOf(driver, { builtin: builtin ?? builtinKinds.has(kind) })
    if (metadata.referencePrefix !== '') {
      for (const entry of byKind.values()) {
        const existing = entry.metadata.referencePrefix
        if (existing === '') continue
        if (metadata.referencePrefix === existing
          || metadata.referencePrefix.startsWith(existing)
          || existing.startsWith(metadata.referencePrefix)) {
          throw new Error(`Secret provider referencePrefix "${metadata.referencePrefix}" overlaps "${existing}" registered by "${entry.driver.kind}".`)
        }
      }
    }
    const entry = { driver, metadata }
    byKind.set(kind, entry)
    return () => {
      if (byKind.get(kind) !== entry) return false
      byKind.delete(kind)
      return true
    }
  }

  for (const driver of drivers) register(driver)

  return {
    register,
    get: kind => byKind.get(kind)?.driver,
    metadataOf: kind => {
      const metadata = byKind.get(kind)?.metadata
      return metadata ? structuredClone(metadata) : undefined
    },
    has: kind => byKind.has(kind),
    kinds: () => [...byKind.keys()],
    drivers: () => [...byKind.values()].map(entry => entry.driver),
    list: () => [...byKind.values()].map(entry => structuredClone(entry.metadata)),
    findForReference(value) {
      if (typeof value !== 'string') return undefined
      // A declared prefix is authoritative: a driver only claims references inside it,
      // and a malformed reference under a registered prefix must never fall through to
      // prefix-less providers.
      for (const entry of byKind.values()) {
        const prefix = entry.metadata.referencePrefix
        if (prefix === '' || !value.startsWith(prefix)) continue
        try {
          if (entry.driver.isReference(value)) return entry.driver
        } catch { /* ignore a throwing predicate; fail closed for this driver */ }
        return undefined
      }
      for (const entry of byKind.values()) {
        if (entry.metadata.referencePrefix !== '') continue
        try {
          if (entry.driver.isReference(value)) return entry.driver
        } catch { /* ignore a throwing predicate; fail closed for this driver */ }
      }
      return undefined
    },
  }
}

export function createDefaultProviderRegistry(options = {}) {
  return createProviderRegistry([createOnePasswordDriver(options.onepassword)], { builtin: ['onepassword'] })
}
