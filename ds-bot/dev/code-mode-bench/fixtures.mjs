// Real DS-Bot + DSH tool catalog fixtures for Code Mode benchmarking:
//   - realChief: Real default DS-Bot Chief toolset (no external MCP servers)
//   - realTeamWithMcp: Real DS-Bot Bot + 2 MCP servers (GitHub + Postgres)
//   - syntheticPowerMcp: Explicitly synthetic heavy stress profile (5 MCPs + Browser + Office + Mail)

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

const CORE_DSH_TOOLS = [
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
  makeTool('working_directory', 'Inspect or change the working directory for this session.', {
    path: { type: 'string', description: 'Optional new working directory.' },
  }),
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
  makeTool('job_list', 'List background shell jobs and their current statuses.', {}),
  makeTool('job_output', 'Read recent output and status of a background job.', {
    jobId: { type: 'string', description: 'Background job identifier.' },
    waitMs: { type: 'integer', description: 'Optional wait duration in ms.' },
  }, ['jobId']),
  makeTool('job_kill', 'Stop a running background job.', {
    jobId: { type: 'string', description: 'Background job identifier.' },
  }, ['jobId']),
  makeTool('todo_write', 'Update the structured task checklist for this session.', {
    todos: { type: 'array', items: { type: 'object' }, description: 'Checklist items.' },
  }, ['todos']),
  makeTool('schedule_create', 'Create a scheduled reminder or recurring job.', {
    prompt: { type: 'string', description: 'Instruction to execute when triggered.' },
    rrule: { type: 'string', description: 'Recurrence rule or schedule time.' },
  }, ['prompt']),
  makeTool('schedule_list', 'List active schedules for this session.', {}),
  makeTool('schedule_view', 'Inspect details of a schedule.', {
    id: { type: 'string', description: 'Schedule identifier.' },
  }, ['id']),
  makeTool('schedule_edit', 'Modify, pause, or delete a schedule.', {
    id: { type: 'string', description: 'Schedule identifier.' },
    action: { type: 'string', description: 'Action such as pause, resume, delete, update.' },
  }, ['id', 'action']),
  makeTool('skill', 'Load a local skill document into context.', {
    name: { type: 'string', description: 'Skill name.' },
  }, ['name']),
  makeTool('present', 'Present a finished deliverable file to the user.', {
    path: { type: 'string', description: 'Deliverable file path.' },
  }, ['path']),
]

const REAL_DSBOT_TEAM_CONTROL_TOOLS = [
  makeTool('ask_user', 'Ask the user a structured question or approval prompt.', {
    question: { type: 'string', description: 'Question text for the user.' },
    options: { type: 'array', items: { type: 'string' }, description: 'Choice options.' },
  }, ['question']),
  makeTool('show_view', 'Render an interactive Deep View card in the chat.', {
    title: { type: 'string', description: 'Card title.' },
    spec: { type: 'object', description: 'Deep View blueprint spec.' },
  }, ['title', 'spec']),
  makeTool('delegate_work', 'Delegate a work item to another Bot in the team.', {
    bot: { type: 'string', description: 'Target Bot name.' },
    task: { type: 'string', description: 'Work instructions.' },
  }, ['bot', 'task']),
  makeTool('ask_back', 'Ask a clarifying question back to the delegating Bot.', {
    workId: { type: 'string', description: 'Delegated work identifier.' },
    question: { type: 'string', description: 'Clarifying question.' },
  }, ['workId', 'question']),
  makeTool('answer_work', 'Reply to an ask_back question from a teammate Bot.', {
    workId: { type: 'string', description: 'Delegated work identifier.' },
    answer: { type: 'string', description: 'Answer text.' },
  }, ['workId', 'answer']),
  makeTool('cancel_work', 'Cancel a delegated work item.', {
    workId: { type: 'string', description: 'Delegated work identifier.' },
  }, ['workId']),
  makeTool('note_bot', 'Send a brief status note to a teammate Bot.', {
    bot: { type: 'string', description: 'Target Bot name.' },
    text: { type: 'string', description: 'Note content.' },
  }, ['bot', 'text']),
  makeTool('stop_bot', 'Stop a currently busy Bot.', {
    bot: { type: 'string', description: 'Target Bot name.' },
  }, ['bot']),
  makeTool('create_bot', 'Create a new teammate Bot.', {
    name: { type: 'string', description: 'Bot name.' },
    role: { type: 'string', description: 'Bot role.' },
  }, ['name']),
  makeTool('update_bot', 'Update a teammate Bot profile or settings.', {
    bot: { type: 'string', description: 'Bot name.' },
  }, ['bot']),
  makeTool('create_group', 'Create a team group chat.', {
    name: { type: 'string', description: 'Group name.' },
    members: { type: 'array', items: { type: 'string' }, description: 'Member Bot names.' },
  }, ['name', 'members']),
  makeTool('update_group', 'Update group members, notice, or mode.', {
    group: { type: 'string', description: 'Group name.' },
  }, ['group']),
  makeTool('delete_group', 'Delete a team group chat.', {
    group: { type: 'string', description: 'Group name.' },
  }, ['group']),
  makeTool('delete_section', 'Delete a sidebar section.', {
    name: { type: 'string', description: 'Section name.' },
  }, ['name']),
  makeTool('post_to_group', 'Post a message to a team group chat.', {
    group: { type: 'string', description: 'Exact group chat name.' },
    message: { type: 'string', description: 'Message body.' },
  }, ['group', 'message']),
  makeTool('group_relay', 'Relay updates to a group chat.', {
    group: { type: 'string', description: 'Group name.' },
    text: { type: 'string', description: 'Relay message.' },
  }, ['group', 'text']),
  makeTool('group_todo', 'Manage shared group to-do items.', {
    group: { type: 'string', description: 'Group name.' },
    action: { type: 'string', description: 'Todo action.' },
  }, ['group', 'action']),
  makeTool('group_goal', 'Manage a group goal and milestones.', {
    group: { type: 'string', description: 'Group name.' },
    action: { type: 'string', description: 'Goal action.' },
  }, ['group', 'action']),
  makeTool('group_task', 'Manage a structured task in a group chat.', {
    group: { type: 'string', description: 'Group name.' },
    action: { type: 'string', description: 'Task action.' },
  }, ['group', 'action']),
  makeTool('group_schedule_create', 'Create a scheduled message in a group chat.', {
    group: { type: 'string', description: 'Group name.' },
    prompt: { type: 'string', description: 'Scheduled prompt.' },
  }, ['group', 'prompt']),
  makeTool('schedule_script', 'Create a scheduled script execution.', {
    code: { type: 'string', description: 'Script code.' },
  }, ['code']),
  makeTool('request_secret', 'Ask the user for a secret or API key.', {
    name: { type: 'string', description: 'Secret key name.' },
  }, ['name']),
  makeTool('request_connector', 'Request user authorization for a connector.', {
    connector: { type: 'string', description: 'Connector name.' },
  }, ['connector']),
  makeTool('retry_connector', 'Retry a failed connector connection.', {
    connector: { type: 'string', description: 'Connector name.' },
  }, ['connector']),
  makeTool('use_pack', 'Enable a configured capability or MCP pack for this session.', {
    name: { type: 'string', description: 'Pack or server name.' },
  }, ['name']),
  makeTool('drop_pack', 'Disable a session-loaded pack.', {
    name: { type: 'string', description: 'Pack name.' },
  }, ['name']),
  makeTool('save_capability', 'Save a reusable capability pack.', {
    name: { type: 'string', description: 'Capability name.' },
  }, ['name']),
  makeTool('delete_capability', 'Delete a capability pack.', {
    name: { type: 'string', description: 'Capability name.' },
  }, ['name']),
  makeTool('attach_capability', 'Attach a capability pack to a Bot.', {
    bot: { type: 'string', description: 'Target Bot.' },
    name: { type: 'string', description: 'Capability name.' },
  }, ['bot', 'name']),
  makeTool('detach_capability', 'Detach a capability pack from a Bot.', {
    bot: { type: 'string', description: 'Target Bot.' },
    name: { type: 'string', description: 'Capability name.' },
  }, ['bot', 'name']),
  makeTool('open_canvas', 'Open a file or diagram in the side canvas.', {
    path: { type: 'string', description: 'Target file path.' },
  }, ['path']),
  makeTool('open_reader', 'Open a document in the side reader panel.', {
    path: { type: 'string', description: 'Document path.' },
  }, ['path']),
  makeTool('prepare_ds_bot_issue', 'Prepare a structured DS Bot bug report.', {
    title: { type: 'string', description: 'Issue title.' },
  }, ['title']),
]

const REAL_DSBOT_TEAM_DATA_TOOLS = [
  makeTool('list_bots', 'List all Bots and group chats in the team.', {}),
  makeTool('list_bot_models', 'List available models for Bots.', {}),
  makeTool('list_capabilities', 'List available capability packs.', {}),
  makeTool('list_connectors', 'List configured connectors and their status.', {}),
  makeTool('list_secrets', 'List configured secret keys (names only).', {}),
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
  makeTool('bot_forget', 'Remove an outdated fact from Bot memory.', {
    query: { type: 'string', description: 'Fact to forget.' },
  }, ['query']),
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
  'browser_open', 'browser_snapshot', 'browser_click', 'browser_upload', 'browser_type',
  'browser_select', 'browser_press', 'browser_tabs', 'browser_back', 'browser_screenshot',
  'browser_handoff', 'browser_resume',
].map(name => makeTool(name, `Bot browser action: ${name.replace('browser_', '')} on the active page.`, {
  target: { type: 'string', description: 'Selector, URL, or element ref.' },
  value: { type: 'string', description: 'Optional text or expression.' },
}))

const OFFICE_AND_MAIL_TOOLS = [
  'office_render', 'office_convert', 'office_recalculate', 'read_document',
  'mail_search', 'mail_read', 'mail_draft', 'mail_send', 'mail_update',
].map(name => makeTool(name, `Capability tool: ${name.replace(/_/g, ' ')}.`, {
  path: { type: 'string', description: 'Target file or mailbox.' },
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
  realChief: {
    name: 'Real DS-Bot Chief Default (no external MCP)',
    tools: [
      ...CORE_DSH_TOOLS,
      ...REAL_DSBOT_TEAM_CONTROL_TOOLS,
      ...REAL_DSBOT_TEAM_DATA_TOOLS,
    ],
  },
  realTeamWithMcp: {
    name: 'Real DS-Bot Coding Bot + GitHub & Postgres MCP',
    tools: [
      ...CORE_DSH_TOOLS,
      ...REAL_DSBOT_TEAM_CONTROL_TOOLS,
      ...REAL_DSBOT_TEAM_DATA_TOOLS,
      ...GITHUB_MCP,
      ...POSTGRES_MCP,
    ],
  },
  syntheticPowerMcp: {
    name: 'Synthetic Heavy Stress Profile (Real DS-Bot + 5 MCPs + Browser + Office + Mail)',
    tools: [
      ...CORE_DSH_TOOLS,
      ...REAL_DSBOT_TEAM_CONTROL_TOOLS,
      ...REAL_DSBOT_TEAM_DATA_TOOLS,
      ...GITHUB_MCP,
      ...POSTGRES_MCP,
      ...LINEAR_MCP,
      ...NOTION_MCP,
      ...SLACK_MCP,
      ...BROWSER_TOOLS,
      ...OFFICE_AND_MAIL_TOOLS,
    ],
  },
}

// 16 executable ergonomics & capability test cases using REAL DS-Bot / DSH tool names.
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
  { id: 'direct_call_control', label: 'Top-level control-plane call (delegate_work)', kind: 'direct', toolName: 'delegate_work' },
  { id: 'bg_poll_in_code', label: 'Background job polling inside run_code (job_output)', kind: 'script', code: 'const status = await tools.job_output({ jobId: "job-1" });\nreturn status;' },
  { id: 'store_load', label: 'Transactional cross-turn store/load with rollback', kind: 'capability', capability: 'storeLoad' },
  { id: 'structured_parallel_cap', label: 'Budget-adaptive structured compaction preserves valid JSON & tail', kind: 'capability', capability: 'structuredTruncate' },
  { id: 'lazy_longtail_discovery', label: 'On-demand long-tail tool discovery without prefix bloat', kind: 'capability', capability: 'lazyDiscovery' },
]
