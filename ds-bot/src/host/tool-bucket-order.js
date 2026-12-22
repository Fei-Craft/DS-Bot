// Stability-bucketed tool ordering for cross-Bot KV prefix cache sharing.
// Default lexicographical tool sorting inserts per-Bot MCP or plugin tools
// (e.g. `mcp__alpha__*`) ahead of shared tools, shifting every subsequent tool
// definition and preventing sibling Bots on the same model from sharing a
// cached tool prefix. Grouping by stability places universal tools first and
// per-Bot tail tools last while remaining 100% deterministic.

// Universal core tools shared by every Bot on the same model/engine.
// (`ask_user` and `show_view` are registered via `rt.teamTools` and land in bucket 1.)
const UNIVERSAL_BASE_TOOLS = new Set([
  'apply_patch',
  'bash',
  'edit',
  'glob',
  'grep',
  'pwsh',
  'read',
  'read_image',
  'skill',
  'terminal_read',
  'terminal_send',
  'web_fetch',
  'web_search',
  'write',
])

const SHARED_META_TOOLS = new Set([
  'run_code',
  'wait_for_script',
  'tool_search',
  'mcp_search',
  'mcp_call',
  'mcp_invoke',
])

const ROLE_OR_GROUP_TOOLS = new Set([
  'create_bot',
  'stop_bot',
  'create_group',
  'delete_group',
  'delete_section',
  'update_group',
  'read_group_chat',
  'post_to_group',
  'group_todo',
  'group_goal',
  'group_task',
  'group_schedule_create',
  'vault_shell',
])

const PER_BOT_TAIL_PREFIXES = [
  'mcp__',
  'browser_',
  'computer_',
  'mail_',
  'x_',
]

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function stabilityBucketOf(name, { teamToolNames, mainToolNames } = {}) {
  if (typeof name !== 'string' || name === '') return 3
  if (PER_BOT_TAIL_PREFIXES.some(prefix => name.startsWith(prefix))) return 3
  if (ROLE_OR_GROUP_TOOLS.has(name) || mainToolNames?.has(name)) return 2
  if (SHARED_META_TOOLS.has(name) || teamToolNames?.has(name)) return 1
  if (UNIVERSAL_BASE_TOOLS.has(name)) return 0
  // Unknown optional / capability-pack tools (e.g. `cua`, `document_render`, custom
  // plugin tools) belong in the tail bucket so they never shift shared prefixes.
  return 3
}

export function orderToolsByStability(tools, options = {}) {
  if (!Array.isArray(tools) || tools.length <= 1) return tools
  const keyed = tools.map((tool, index) => {
    const name = typeof tool?.name === 'string' ? tool.name : ''
    return { tool, name, bucket: stabilityBucketOf(name, options), index }
  })
  keyed.sort((a, b) => (a.bucket - b.bucket) || cmpCodeUnit(a.name, b.name) || (a.index - b.index))
  let changed = false
  for (let i = 0; i < keyed.length; i += 1) {
    if (keyed[i].tool !== tools[i]) {
      changed = true
      break
    }
  }
  return changed ? keyed.map(entry => entry.tool) : tools
}
