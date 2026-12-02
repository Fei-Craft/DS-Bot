// Local agent CLIs reach DS Bot's MCP server on loopback even when their model
// traffic uses a proxy. Merge that bypass into the child environment without
// dropping a bypass the user already configured.
export const LOOPBACK_NO_PROXY_ENTRIES = ['127.0.0.1', 'localhost', '::1', '[::1]']

function addNoProxyEntries(entries, seen, value) {
  for (const part of String(value ?? '').split(/[,\s]+/u)) {
    const entry = part.trim()
    if (entry === '') continue
    const key = entry.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(entry)
  }
}

export function mergedLoopbackNoProxy(values) {
  const entries = []
  const seen = new Set()
  for (const value of values) addNoProxyEntries(entries, seen, value)
  if (seen.has('*')) return '*'
  for (const entry of LOOPBACK_NO_PROXY_ENTRIES) addNoProxyEntries(entries, seen, entry)
  return entries.join(',')
}

export function withLoopbackNoProxy(env = {}, { platform = process.platform } = {}) {
  const next = {}
  const values = []
  for (const [key, value] of Object.entries(env ?? {})) {
    if (key.toUpperCase() === 'NO_PROXY') {
      if (value !== undefined && value !== null) values.push(String(value))
      continue
    }
    next[key] = value
  }
  const merged = mergedLoopbackNoProxy(values)
  // Windows environment variables are case-insensitive. Node sorts same-name
  // keys and passes only one spelling to the child, so emit exactly one there;
  // POSIX tools differ in which spelling they read, so both carry the same list.
  next.NO_PROXY = merged
  if (platform !== 'win32') next.no_proxy = merged
  return next
}
