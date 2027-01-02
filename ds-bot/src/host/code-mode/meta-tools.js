// The tools Code Mode itself puts at top level. The benchmark measures these same definitions.
export const RUN_CODE_DESCRIPTION = 'Execute JavaScript/TypeScript with top-level `await` in an isolated QuickJS sandbox to batch tool calls, parse/filter data, and run multi-step workflows in one turn. See the Code Mode section in the system prompt for `tools.*` bindings, `api()`, `store()`, `inputs`, and output rules.'

export const WAIT_FOR_SCRIPT_DESCRIPTION = 'Observe, check status of, or stop a running `run_code` script by `toolCallId` (supports unambiguous ID prefix). `action`: `"wait"` (default), `"status"`, or `"kill"`.'

export const TOOL_SEARCH_DESCRIPTION = 'Search unlisted tools (MCP, browser, office, schedules, management) and return TypeScript signatures for `run_code`. Prefer in-script `await api(...)` when batching lookup with work.'

export const runCodeSchema = () => ({
  name: 'run_code',
  description: RUN_CODE_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: 'JavaScript program with top-level await. Optional leading `// @script: {"startInBackground": true}` and leading/interleaved `// @input: name <<\'TAG\'` blocks are supported.',
      },
      inputs: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Optional named raw strings exposed as read-only `inputs.<name>` inside `code` to avoid JS string escaping for multiline patches, file bodies, or commands.',
      },
      description: {
        type: 'string',
        description: 'Optional short one-line summary of what this script does.',
      },
    },
    required: ['code'],
    additionalProperties: false,
  },
})

export const waitForScriptSchema = () => ({
  name: 'wait_for_script',
  description: WAIT_FOR_SCRIPT_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      toolCallId: {
        type: 'string',
        description: 'The toolCallId of the running run_code call (exact ID or unambiguous prefix).',
      },
      action: {
        type: 'string',
        enum: ['wait', 'status', 'kill'],
        description: '"wait" (default) waits up to the foreground window, "status" returns immediately, "kill" stops the script and its active calls.',
      },
    },
    required: ['toolCallId'],
    additionalProperties: false,
  },
})

export const toolSearchSchema = () => ({
  name: 'tool_search',
  description: TOOL_SEARCH_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Keyword, tool name, or namespace (e.g. "mcp.github", "browser", "issue", "sql").',
      },
      namespace: {
        type: 'string',
        description: 'Optional namespace filter such as "mcp.github", "browser", or "office".',
      },
      unlock: {
        type: 'boolean',
        description: 'When true (default), include full TypeScript signatures for matched tools so you can call them immediately inside run_code.',
      },
      limit: {
        type: 'integer',
        description: 'Maximum number of matching tools to return (default 10, max 25).',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
})
