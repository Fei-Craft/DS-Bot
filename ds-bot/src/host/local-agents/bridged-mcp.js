// MCP capabilities the user attached to this Bot. The CLI bridge keeps the
// CLI's own shell and files, and still forwards team tools. A prefix is one
// attached server, so a tool reaches only the Bot that has it.
const CAPABILITY_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

function knownLibrary(rt) {
  const library = typeof rt?.capabilityLibraryView === 'function' ? rt.capabilityLibraryView() : []
  if (!Array.isArray(library)) return new Map()
  const byName = new Map()
  for (const item of library) {
    const name = item?.name
    if (typeof name !== 'string' || name.length > 32 || !CAPABILITY_NAME.test(name)) continue
    byName.set(name, item)
  }
  return byName
}

export function userMcpPrefixes(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return []
  const bot = typeof rt?.botOf === 'function'
    ? rt.botOf(typeof rt.selfOf === 'function' ? rt.selfOf(sessionId) : sessionId)
    : undefined
  if (!bot) return []
  const byName = knownLibrary(rt)
  if (byName.size === 0) return []
  const attached = []
  if (Array.isArray(bot.capabilities)) {
    for (const name of bot.capabilities) if (byName.has(name)) attached.push(name)
  }
  if (typeof rt.loadedPacksOf === 'function') {
    const loaded = rt.loadedPacksOf(sessionId)
    if (loaded && typeof loaded[Symbol.iterator] === 'function') {
      for (const name of loaded) if (byName.has(name) && !attached.includes(name)) attached.push(name)
    }
  }
  let leaves
  try {
    leaves = typeof rt.expandCapabilities === 'function' ? rt.expandCapabilities(attached) : attached
  } catch {
    return []
  }
  const prefixes = []
  const seen = new Set()
  for (const name of leaves) {
    if (typeof name !== 'string' || seen.has(name) || name.length > 32 || !CAPABILITY_NAME.test(name)) continue
    if (byName.get(name)?.kind !== 'mcp') continue
    seen.add(name)
    prefixes.push(`mcp__${name}__`)
  }
  return prefixes
}

export function bridgeAllows(names, prefixes, tool) {
  const name = tool?.name
  if (typeof name !== 'string') return false
  if (names.has(name)) return true
  for (let i = 0; i < prefixes.length; i += 1) {
    if (name.startsWith(prefixes[i])) return true
  }
  return false
}
