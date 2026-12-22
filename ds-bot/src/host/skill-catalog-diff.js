// Incremental diff projection for DSH `skill-catalog` replacement messages.
// When a session already has a visible skill catalog on its surface and a later
// update changes only a subset of skills (e.g. pack load/unload), rewrites the
// newly appended update text into a compact lossless delta while preserving the
// complete `source.entries` metadata required by `dsh-tool-skill` digest checks.

function escapeText(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function readEntries(source) {
  const entries = source?.entries
  if (!Array.isArray(entries)) return undefined
  const out = []
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') return undefined
    if (typeof entry.name !== 'string' || entry.name === '' || typeof entry.description !== 'string') return undefined
    out.push({ name: entry.name, description: entry.description })
  }
  return out
}

export function latestVisibleCatalogEntries(session) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || typeof session?.eventAt !== 'function') return undefined
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'skill-catalog') continue
    if (event.data.source.archived === true) continue
    const entries = readEntries(event.data.source)
    if (entries !== undefined) return entries
  }
  return undefined
}

export function buildSkillCatalogDiffText(prevEntries, nextEntries, { incomplete = false, originalText = '' } = {}) {
  if (incomplete === true) return null
  if (!Array.isArray(prevEntries) || prevEntries.length === 0) return null
  if (!Array.isArray(nextEntries) || nextEntries.length === 0) return null

  const prevByName = new Map(prevEntries.map(entry => [entry.name, entry.description]))
  const nextByName = new Map(nextEntries.map(entry => [entry.name, entry.description]))

  const added = []
  const updated = []
  const removed = []

  for (const entry of nextEntries) {
    if (!prevByName.has(entry.name)) {
      added.push(entry)
    } else if (prevByName.get(entry.name) !== entry.description) {
      updated.push(entry)
    }
  }
  for (const entry of prevEntries) {
    if (!nextByName.has(entry.name)) removed.push(entry.name)
  }

  if (added.length === 0 && updated.length === 0 && removed.length === 0) return null

  const lines = [
    '<system-reminder>',
    'The available skill catalog changed relative to the earlier skill list in this session. All other previously listed skills remain available unchanged.',
  ]
  if (added.length > 0) {
    lines.push('', 'Added skills:', ...added.map(entry => `- \`${entry.name}\`: ${escapeText(entry.description)}`))
  }
  if (updated.length > 0) {
    lines.push('', 'Updated skills:', ...updated.map(entry => `- \`${entry.name}\`: ${escapeText(entry.description)}`))
  }
  if (removed.length > 0) {
    lines.push('', `Removed skills (no longer available): ${removed.map(name => `\`${name}\``).join(', ')}`)
  }
  lines.push('', 'Call the `skill` tool with the exact skill name before acting on a matching task.', '</system-reminder>')

  const diffText = lines.join('\n')
  if (originalText !== '' && diffText.length >= originalText.length * 0.85) return null
  return diffText
}

export function compactSkillCatalogMessage(message, prevEntries) {
  if (message?.role !== 'user' || message.source?.kind !== 'skill-catalog' || message.source?.update !== true) {
    return null
  }
  if (message.source.incomplete === true || message.source.compactDiff === true) return null
  const nextEntries = readEntries(message.source)
  if (nextEntries === undefined) return null
  if (!Array.isArray(message.content) || message.content.length !== 1 || message.content[0]?.type !== 'text') return null
  const originalText = message.content[0].text
  const diffText = buildSkillCatalogDiffText(prevEntries, nextEntries, {
    incomplete: message.source.incomplete === true,
    originalText,
  })
  if (diffText === null) return null
  return {
    ...message,
    content: [{ ...message.content[0], text: diffText }],
    source: { ...message.source, compactDiff: true },
  }
}

export function installSkillCatalogDiff(rt) {
  const { ctx } = rt
  if (typeof ctx?.on !== 'function') return () => {}
  // Prepend so our post-`next()` pass sees the catalog update appended by DSH's
  // `dsh-tool-skill` listener before the step commits it to the session.
  return ctx.on('agent/pre-step', async function compactSkillCatalogUpdates({ agent, signal }, next) {
    const decision = await next()
    if (decision?.kind === 'reject' || signal?.aborted || !Array.isArray(decision?.messages)) return decision
    const sid = agent?.session?.id ?? agent?.id
    if (sid === undefined || !rt.isBotSession?.(sid) || rt.contextRuntime?.isLocal?.(agent?.session ?? sid) === true) {
      return decision
    }
    const hasUpdate = decision.messages.some(
      msg => msg?.role === 'user' && msg.source?.kind === 'skill-catalog' && msg.source?.update === true,
    )
    if (!hasUpdate) return decision
    const prevEntries = latestVisibleCatalogEntries(agent?.session)
    if (prevEntries === undefined) return decision

    let changed = false
    const messages = decision.messages.map((msg) => {
      const compacted = compactSkillCatalogMessage(msg, prevEntries)
      if (compacted === null) return msg
      changed = true
      return compacted
    })
    return changed ? { ...decision, messages } : decision
  }, { prepend: true })
}
