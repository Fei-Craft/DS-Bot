// Realistic DS-Bot tool catalog fixtures at three scales (minimal, coding-team, power-user)
// for head-to-head Code Mode architecture benchmarking.

function makeTool(name, description, properties = {}, required = [], extra = {}) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
    ...extra,
  }
}

const CORE_TOOLS = [
  makeTool('read', 'Read a UTF-8 text file from the workspace.', {
    path: { type: 'string', description: 'Workspace-relative or absolute file path.' },
    offset: { type: 'integer', description: '1-based starting line number.' },
    limit: { type: 'integer', description: 'Maximum number of lines to read.' },
  }, ['path']),
  makeTool('read_image', 'Read an image file and attach it for visual inspection.', {
    path: { type: 'string', description: 'Path to image file.' },
  }, ['path']),
  makeTool('write', 'Write or overwrite a UTF-8 text file.', {
    path: { type: 'string', description: 'File path to write.' },
    content: { type: 'string', description: 'Full file contents.' },
  }, ['path', 'content']),
  makeTool('edit', 'Replace literal text in an existing file.', {
    file_path: { type: 'string', description: 'Path to the file.' },
    old_string: { type: 'string', description: 'Exact text to replace.' },
    new_string: { type: 'string', description: 'Replacement text.' },
    replace_all: { type: 'boolean', description: 'Replace every match when true.' },
  }, ['file_path', 'old_string', 'new_string']),
  makeTool('apply_patch', 'Apply a multi-file patch in Codex patch format.', {
    input: { type: 'string', description: 'Full patch text.' },
  }, ['input']),
  makeTool('glob', 'Find files matching a glob pattern.', {
    pattern: { type: 'string', description: 'Glob pattern such as **/*.js.' },
    path: { type: 'string', description: 'Base directory.' },
  }, ['pattern']),
  makeTool('grep', 'Search file contents using ripgrep regex.', {
    pattern: { type: 'string', description: 'Regex pattern to search.' },
    path: { type: 'string', description: 'Directory or file path.' },
    glob: { type: 'string', description: 'Optional file filter glob.' },
  }, ['pattern']),
  makeTool('bash', 'Execute a shell command in the workspace.', {
    description: { type: 'string', description: 'Short active-voice command summary.' },
    command: { type: 'string', description: 'Shell command to execute.' },
    workdir: { type: 'string', description: 'Working directory override.' },
    timeoutMs: { type: 'number', description: 'Timeout in milliseconds.' },
  }, ['description', 'command']),
  makeTool('web_fetch', 'Fetch a URL and return Markdown text.', {
    url: { type: 'string', description: 'Target HTTP(S) URL.' },
  }, ['url']),
  makeTool('web_search', 'Search the public web for up-to-date information.', {
    query: { type: 'string', description: 'Search query string.' },
  }, ['query']),
]

const TEAM_CONTROL_TOOLS = [
  makeTool('ask_user', 'Ask the user a structured question or approval prompt.', {
    question: { type: 'string', description: 'Question text for the user.' },
    options: { type: 'array', items: { type: 'string' }, description: 'Choice options.' },
  }, ['question']),
  makeTool('show_view', 'Render an interactive Deep View card in the chat.', {
    title: { type: 'string', description: 'Card title.' },
    spec: { type: 'object', description: 'Deep View blueprint spec.' },
  }, ['title', 'spec']),
  makeTool('message_bot', 'Send a direct message to another Bot in the team.', {
    bot: { type: 'string', description: 'Target Bot name.' },
    message: { type: 'string', description: 'Message content.' },
  }, ['bot', 'message']),
  makeTool('post_to_group', 'Post a message to a team group chat.', {
    group: { type: 'string', description: 'Exact group chat name.' },
    message: { type: 'string', description: 'Message body.' },
  }, ['group', 'message']),
  makeTool('use_pack', 'Enable a configured capability or MCP pack for this session.', {
    name: { type: 'string', description: 'Pack or server name.' },
  }, ['name']),
  makeTool('task_start', 'Start a delegated background task for a Bot.', {
    prompt: { type: 'string', description: 'Task instructions.' },
    title: { type: 'string', description: 'Short task title.' },
  }, ['prompt']),
  makeTool('task_send', 'Send a follow-up message to a running task.', {
    id: { type: 'string', description: 'Task identifier.' },
    message: { type: 'string', description: 'Follow-up text.' },
  }, ['id', 'message']),
]

const TEAM_DATA_AND_POLL_TOOLS = [
  makeTool('list_bots', 'List all Bots and group chats in the team.', {}),
  makeTool('read_own_chat', 'Search or read earlier turns of this Bot chat.', {
    query: { type: 'string', description: 'Search keywords.' },
    limit: { type: 'integer', description: 'Maximum messages to return.' },
  }),
  makeTool('read_group_chat', 'Read recent or matching messages from a group chat.', {
    group: { type: 'string', description: 'Group name.' },
    query: { type: 'string', description: 'Optional filter text.' },
  }, ['group']),
  makeTool('bot_recall', 'Search the Bot long-term memory store.', {
    query: { type: 'string', description: 'Memory lookup query.' },
  }, ['query']),
  makeTool('bot_remember', 'Persist a durable fact in Bot memory.', {
    fact: { type: 'string', description: 'Fact to remember.' },
  }, ['fact']),
  makeTool('task_list', 'List background tasks and their current statuses.', {}),
  makeTool('task_read', 'Read the latest output and status of a background task.', {
    id: { type: 'string', description: 'Task identifier.' },
    waitMs: { type: 'integer', description: 'Optional wait timeout in ms.' },
  }, ['id']),
  makeTool('task_stop', 'Cancel a running background task.', {
    id: { type: 'string', description: 'Task identifier.' },
  }, ['id']),
]

function makeMcpServer(server, actions) {
  return actions.map(([action, desc, reqKeys = ['id']]) => {
    const props = {}
    for (const k of reqKeys) {
      props[k] = { type: 'string', description: `${k} parameter for ${server}.${action}.` }
    }
    props.limit = { type: 'integer', description: `Maximum results to return from ${server}.${action}.` }
    props.filter = { type: 'string', description: `Optional filter expression for ${server}.${action}.` }
    return makeTool(
      `mcp__${server}__${action}`,
      `[${server}] ${desc}`,
      props,
      reqKeys,
      { source: 'mcp' },
    )
  })
}

const GITHUB_MCP = makeMcpServer('github', [
  ['list_issues', 'List repository issues with labels and state filters.', ['repo']],
  ['get_issue', 'Fetch full issue body and metadata.', ['repo', 'number']],
  ['create_issue', 'Create a new GitHub issue.', ['repo', 'title', 'body']],
  ['update_issue', 'Update issue labels, assignees, or state.', ['repo', 'number']],
  ['add_comment', 'Post a comment on an issue or PR.', ['repo', 'number', 'body']],
  ['list_prs', 'List pull requests in a repository.', ['repo']],
  ['get_pr', 'Fetch PR details, status checks, and diff summary.', ['repo', 'number']],
  ['get_pr_files', 'List changed files in a pull request.', ['repo', 'number']],
  ['create_pr', 'Open a new pull request.', ['repo', 'head', 'base', 'title']],
  ['merge_pr', 'Merge an approved pull request.', ['repo', 'number']],
  ['search_code', 'Search code across repositories.', ['query']],
  ['search_issues', 'Search issues and PRs using GitHub query syntax.', ['query']],
  ['get_file', 'Fetch a file from a remote GitHub repository.', ['repo', 'path']],
  ['list_releases', 'List releases and tags for a repository.', ['repo']],
  ['get_workflow_runs', 'List recent GitHub Actions workflow runs.', ['repo']],
])

const POSTGRES_MCP = makeMcpServer('postgres', [
  ['list_tables', 'List tables in the configured Postgres schema.', []],
  ['describe_table', 'Inspect columns, indexes, and constraints of a table.', ['table']],
  ['query', 'Execute a read-only SQL query and return rows.', ['sql']],
  ['explain', 'Run EXPLAIN ANALYZE on a SQL query.', ['sql']],
  ['list_indexes', 'List indexes and bloat statistics.', ['table']],
  ['sample_rows', 'Return a sample of recent rows from a table.', ['table']],
])

const LINEAR_MCP = makeMcpServer('linear', [
  ['list_issues', 'List Linear issues by team or state.', ['team']],
  ['get_issue', 'Get details for one Linear issue.', ['issueId']],
  ['create_issue', 'Create a Linear issue.', ['team', 'title']],
  ['update_issue', 'Update state, priority, or assignee of a Linear issue.', ['issueId']],
  ['list_projects', 'List Linear projects and milestones.', []],
  ['list_cycles', 'List sprint cycles for a team.', ['team']],
  ['search_issues', 'Full-text search across Linear issues.', ['query']],
  ['add_comment', 'Comment on a Linear issue.', ['issueId', 'body']],
  ['list_teams', 'List available Linear teams.', []],
  ['get_viewer', 'Get current authenticated Linear user.', []],
])

const NOTION_MCP = makeMcpServer('notion', [
  ['search', 'Search Notion pages and databases.', ['query']],
  ['get_page', 'Read a Notion page and its properties.', ['pageId']],
  ['get_blocks', 'Fetch child content blocks of a Notion page.', ['blockId']],
  ['append_blocks', 'Append rich content blocks to a Notion page.', ['blockId']],
  ['create_page', 'Create a new page inside a Notion parent.', ['parentId', 'title']],
  ['query_database', 'Query a Notion database with filters and sorts.', ['databaseId']],
  ['update_page', 'Update properties of an existing Notion page.', ['pageId']],
  ['list_comments', 'List comments attached to a Notion page.', ['pageId']],
  ['add_comment', 'Add a comment to a Notion page.', ['pageId', 'body']],
  ['get_database', 'Fetch schema definition of a Notion database.', ['databaseId']],
])

const SLACK_MCP = makeMcpServer('slack', [
  ['list_channels', 'List Slack channels visible to the workspace.', []],
  ['get_history', 'Read recent messages in a Slack channel.', ['channel']],
  ['get_thread', 'Read replies in a Slack thread.', ['channel', 'ts']],
  ['search_messages', 'Search Slack messages across channels.', ['query']],
  ['post_message', 'Send a message to a Slack channel.', ['channel', 'text']],
  ['reply_thread', 'Reply inside a Slack thread.', ['channel', 'ts', 'text']],
  ['add_reaction', 'Add an emoji reaction to a Slack message.', ['channel', 'ts', 'emoji']],
  ['list_users', 'List workspace users and handles.', []],
  ['get_user', 'Get profile details for one Slack user.', ['userId']],
  ['get_channel_info', 'Get topic, purpose, and member count of a channel.', ['channel']],
])

const BROWSER_TOOLS = [
  'browser_open', 'browser_click', 'browser_type', 'browser_scroll', 'browser_snapshot',
  'browser_screenshot', 'browser_eval', 'browser_tabs', 'browser_wait', 'browser_close',
].map(name => makeTool(name, `Bot browser action: ${name.replace('browser_', '')} on the active page.`, {
  target: { type: 'string', description: 'Selector, URL, or element ref.' },
  value: { type: 'string', description: 'Optional text or expression.' },
}))

const OFFICE_AND_COMPUTER_TOOLS = [
  'office_render', 'office_read_sheet', 'office_write_sheet', 'document_render',
  'document_convert', 'document_recalculate', 'document_extract', 'document_diff',
  'computer_screenshot', 'computer_click', 'computer_type', 'computer_key',
  'mail_list', 'mail_search', 'mail_read', 'mail_send',
].map(name => makeTool(name, `Capability tool: ${name.replace(/_/g, ' ')}.`, {
  path: { type: 'string', description: 'Target file, mailbox, or coordinate.' },
  query: { type: 'string', description: 'Optional parameters or content.' },
}))

export const LATE_MCP_TOOLS = makeMcpServer('sentry', [
  ['list_issues', 'List unresolved Sentry error groups.', ['project']],
  ['get_issue', 'Fetch full stacktrace and tags for a Sentry issue.', ['issueId']],
  ['get_events', 'List recent error events for an issue.', ['issueId']],
  ['resolve_issue', 'Mark a Sentry issue resolved.', ['issueId']],
  ['list_projects', 'List Sentry projects.', []],
  ['search_events', 'Query Sentry events by tag or release.', ['query']],
  ['get_release', 'Inspect release health and crash-free rate.', ['version']],
  ['list_alerts', 'List active Sentry alert rules.', []],
])

export const PROFILES = {
  minimal: {
    name: 'Minimal Bot (18 tools)',
    tools: [...CORE_TOOLS, ...TEAM_CONTROL_TOOLS, TEAM_DATA_AND_POLL_TOOLS[0]],
  },
  coding: {
    name: 'Coding Team Bot (46 tools: core + team + GitHub + Postgres MCP)',
    tools: [...CORE_TOOLS, ...TEAM_CONTROL_TOOLS, ...TEAM_DATA_AND_POLL_TOOLS, ...GITHUB_MCP, ...POSTGRES_MCP],
  },
  power: {
    name: 'Power Bot (102 tools: core + team + 5 MCPs + Browser + Office + Mail)',
    tools: [
      ...CORE_TOOLS,
      ...TEAM_CONTROL_TOOLS,
      ...TEAM_DATA_AND_POLL_TOOLS,
      ...GITHUB_MCP,
      ...POSTGRES_MCP,
      ...LINEAR_MCP,
      ...NOTION_MCP,
      ...SLACK_MCP,
      ...BROWSER_TOOLS,
      ...OFFICE_AND_COMPUTER_TOOLS,
    ],
  },
}

// 16 realistic LLM-authored script & interaction stress cases to test ergonomics & resilience
export const ERGONOMICS_CASES = [
  { id: 'plain_js', label: 'Plain JS async tool call', kind: 'script', code: 'const f = await tools.read({ path: "a.js" });\nreturn f.length;' },
  { id: 'ts_var_annotation', label: 'TypeScript variable type annotations', kind: 'script', code: 'const files: string[] = await tools.glob({ pattern: "**/*.js" });\nconst count: number = files.length;\nreturn count;' },
  { id: 'ts_fn_and_interface', label: 'TypeScript interface + typed helper fn', kind: 'script', code: 'interface Item { path: string; lines: number }\nasync function inspect(p: string): Promise<Item> {\n  const text = await tools.read({ path: p });\n  return { path: p, lines: text.split("\\n").length };\n}\nreturn await inspect("index.js");' },
  { id: 'ts_as_satisfies', label: 'TypeScript as / satisfies / non-null !', kind: 'script', code: 'const res = (await tools.grep({ pattern: "TODO" })) as Array<{ path: string }>;\nconst first = res[0]!;\nreturn first.path;' },
  { id: 'ts_generics', label: 'TypeScript generic call Promise.all<string>', kind: 'script', code: 'const map = new Map<string, number>();\nconst list = await Promise.all<string>([tools.read({ path: "a" })]);\nmap.set("a", list[0].length);\nreturn map.get("a");' },
  { id: 'markdown_fence', label: 'Markdown ```ts fenced code block', kind: 'script', code: '```ts\nconst data: string = await tools.read({ path: "README.md" });\nreturn data.slice(0, 40);\n```' },
  { id: 'flat_mcp_call', label: 'Flat MCP bracket call tools["mcp__github__list_issues"]', kind: 'script', code: 'const issues = await tools["mcp__github__list_issues"]({ repo: "Fei-Craft/DS-Bot" });\nreturn issues;' },
  { id: 'nested_mcp_call', label: 'Nested MCP call tools.mcp.github.list_issues', kind: 'script', code: 'const issues = await tools.mcp.github.list_issues({ repo: "Fei-Craft/DS-Bot" });\nreturn issues;' },
  { id: 'heredoc_input', label: 'Heredoc multiline // @input: patch', kind: 'script', code: '// @input: body <<\'EOF\'\nconst s = `hello ${world}`;\nEOF\nreturn inputs.body;' },
  { id: 'pi_options_directive', label: 'Pi-style // @options: directive', kind: 'script', code: '// @options: {"timeout_ms": 30000}\nreturn await tools.glob({ pattern: "*.md" });' },
  { id: 'direct_call_sunk', label: 'Habitual top-level direct call to read', kind: 'direct', toolName: 'read' },
  { id: 'direct_call_control', label: 'Top-level control-plane call (ask_user / message_bot)', kind: 'direct', toolName: 'message_bot' },
  { id: 'bg_poll_in_code', label: 'Background task polling inside run_code (task_read)', kind: 'script', code: 'const status = await tools.task_read({ id: "t-1" });\nreturn status;' },
  { id: 'store_load', label: 'Cross-turn store/load without context dump', kind: 'capability', capability: 'storeLoad' },
  { id: 'structured_parallel_cap', label: 'Structured compaction preserves last item of Promise.all', kind: 'capability', capability: 'structuredTruncate' },
  { id: 'lazy_longtail_discovery', label: 'On-demand long-tail tool discovery without startup bloat', kind: 'capability', capability: 'lazyDiscovery' },
]
