// Interactive step-by-step spotlight walkthrough for Settings.
// Highlights actual controls inside `.bt-settings` (`[data-tour="..."]`) with concentric
// framing, a clean floating card, clickable progress dots, and concise actionable cues.
// Runs once automatically on first open, replays from About DS Bot, and every
// Settings page has its own dedicated section guide.
import { createElement as h, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { settingDestination } from './settings-directory.js'
import { CloseIcon } from './icons.js'
import { collectFocusableControls, hasRelevantModalMutation } from './focus-trap.js'
import { ESCAPE_PRIORITY, acquireInert, releaseInert, settingsOwnsKeyboard } from './overlay-hooks.js'
import { Dialog } from './ui/dialog.js'
import { useScrollFade } from './ui/scroll-fade.js'
import { isImeComposing } from './enter-key.js'
import { t } from './i18n.js'
import { ensureManagedStyle } from './managed-style.js'
import { SPRING_SHAPE, SPRING_SLIDE, SPRING_TAP, spring } from './motion.js'
import { ownedPopups } from './popup-ownership.js'
import { STORAGE } from './storage.js'

export const TOUR_SEEN_KEY = STORAGE.settingsTour

export function canAutoStartTour() {
  if (typeof window === 'undefined') return false
  try {
    if (typeof window.localStorage?.getItem !== 'function') return false
    return window.localStorage.getItem(TOUR_SEEN_KEY) !== '1'
  } catch {
    return false
  }
}

export function markTourSeen() {
  if (typeof window === 'undefined') return
  try {
    window.localStorage?.setItem?.(TOUR_SEEN_KEY, '1')
  } catch {
    // Storage unavailable in restricted browser contexts.
  }
}

const SECTION_TOURS = {
  overview: [
    {
      target: 'search',
      title: 'Say what to change',
      cue: 'Describe a change in plain words, or type any setting, Bot, or model to jump straight there.',
      points: [
        'Review proposed edits before applying, with one-click undo.',
        'Adjust pages, Bots, plugins, or connectors right from search results.',
      ],
      examples: ['Dark mode', 'Larger text', 'Add a provider'],
    },
    {
      target: 'ov-team',
      title: 'Team snapshot',
      cue: 'Inspect your Bots at a glance and spot any missing API keys.',
      points: [
        'Open any Bot card to edit its model, instructions, workspace, and permissions.',
        'Use "+ New Bot" to add a specialist or open the full Team page.',
      ],
    },
    {
      target: 'ov-tiles',
      title: 'Status cards',
      cue: 'Live counts and health across models, extensions, connections, tools, schedules, appearance, and usage.',
      points: [
        'Click any card to jump straight there — amber badges flag items needing attention.',
        'The 7-day usage card opens detailed token charts by Bot and model.',
      ],
      fallback: {
        target: 'ov-list',
        title: 'Settings pages',
        cue: 'Jump to any Settings section with live counts and status badges.',
        points: [
          'Tap a row to open Models, Team, Extensions, Connect, Tools, Appearance, or Usage.',
          'Amber dots mark missing API keys or pending restarts.',
        ],
      },
    },
  ],
  account: [
    {
      target: 'account-cloud',
      title: 'DS Bot account',
      cue: 'Sign in for Official relay phone pairing and synced cloud services.',
      points: [
        'Sign in through your browser, or paste the callback link manually if needed.',
        'Manage linked providers or sign out from this card.',
      ],
      fallback: {
        target: 'account-dsh',
        title: 'Engine account',
        cue: 'Manage your connected DeepSeek Harness account here.',
        points: [
          'Check sign-in status, switch accounts, or open Models to use API keys directly.',
        ],
      },
    },
  ],
  general: [
    {
      target: 'locations',
      title: 'Locations',
      cue: 'Set the default team workspace folder and check where local data lives.',
      points: [
        'Change the shared default folder used by new Bots and group chats.',
        'Inspect or relocate your local DS Bot data directory below.',
      ],
    },
    {
      target: 'general-basics',
      title: 'Language & behavior',
      cue: 'Set interface language, Enter key behavior, and how Settings opens.',
      points: [
        'Control whether Enter sends messages and whether mid-run messages queue or steer.',
        'Choose between opening full Settings pages or the compact command bar first.',
      ],
    },
    {
      target: 'advanced',
      title: 'Advanced',
      cue: 'Tune memory budgets, approval models, learning, and command timeouts.',
      points: [
        'Adjust team, Bot, and group memory limits to balance recall against prompt size.',
        'Set when long-running commands move to the background and optional approval models.',
      ],
    },
  ],
  voice: [
    {
      target: 'voice-mic',
      title: 'Microphone',
      cue: 'Select your input device, check permission, and verify live levels.',
      points: [
        'Pick a specific microphone or follow the system default.',
        'Use "Test" to check the live level meter before dictating.',
      ],
    },
    {
      target: 'voice-asr',
      title: 'Speech recognition',
      cue: 'Choose which engine transcribes spoken dictation into text.',
      points: [
        'Use Auto, Local for private on-device dictation, or DeepSeek / OpenAI cloud APIs.',
        'Download and set up local speech models directly from this row.',
      ],
    },
    {
      target: 'voice-tts',
      title: 'Read aloud',
      cue: 'Choose the speech engine, voice, and playback speed for Bot replies.',
      points: [
        'Switch between System voices, DeepSeek, or OpenAI and adjust speed.',
        'Use "Voice preview" to audition changes right away.',
      ],
    },
    {
      target: 'voice-live',
      title: 'Live voice',
      cue: 'Configure real-time two-way voice conversations with your Bots.',
      points: [
        'Pick Standard cascade or low-latency OpenAI Live / Gemini Live.',
        'Switch between Hands-free voice detection and Push to talk.',
      ],
    },
  ],
  shortcuts: [
    {
      target: 'sc-search',
      title: 'Find & reset shortcuts',
      cue: 'Search bindings by action or key, or reset all customizations at once.',
      points: [
        'Filter by action name or key combination to locate any shortcut fast.',
        'Use "Reset all" to restore every binding to its default.',
      ],
    },
    {
      target: 'sc-list',
      title: 'Record custom keys',
      cue: 'Click any key badge to bind a new shortcut or side mouse button.',
      points: [
        'Conflicts are flagged automatically so you can replace or cancel.',
        'Customized shortcuts show a dot and an individual Reset button.',
      ],
      fallback: {
        target: 'sc-search',
        title: 'Clear filter to view shortcuts',
        cue: 'No editable shortcuts match this filter. Clear the search box to rebind shortcuts.',
      },
    },
  ],
  'model-defaults': [
    {
      target: 'default-model',
      title: 'Default model',
      cue: 'Choose the default model, agent preset, and worker routing for new Bots.',
      points: [
        'Pick any configured cloud model, or reset to follow the engine default.',
        'Use Worker routing below to set which model or local agent handles delegated work.',
      ],
    },
  ],
  appearance: [
    {
      target: 'theme-grid',
      title: 'Theme',
      cue: 'Switch built-in or custom themes with live chat preview above.',
      points: [
        'Pick a preset card or toggle Light, Dark, and System mode.',
        'Use "New theme" or "Import…" to create a palette or bring in a VS Code theme.',
      ],
    },
    {
      target: 'accent',
      title: 'Accent & colors',
      cue: 'Pick a highlight swatch or open the last swatch for a custom color.',
      points: [
        'Updates buttons, active indicators, and focus rings across the app.',
        'Expand Colors below to fine-tune background, sidebar, bubble, and text shades.',
      ],
    },
    {
      target: 'layout',
      title: 'Messages & typography',
      cue: 'Adjust message layout, reading width, thinking blocks, and fonts.',
      points: [
        'Switch between Bubble and Flat layouts and drag the width slider to fit your screen.',
        'Toggle Bot reasoning visibility and tune font family, size, line height, and density.',
      ],
    },
    {
      target: 'motion',
      title: 'Motion',
      cue: 'Tune interface transitions and Bot avatar animations independently.',
      points: [
        'Set interface effects to Full, Reduced, or Off for calmer visuals or lower GPU use.',
        'Choose Lively, Subtle, or Quiet for Bot avatar motion.',
      ],
    },
  ],
  models: [
    {
      target: 'provider-list',
      title: 'Providers',
      cue: 'Manage every cloud model provider connected to DS Bot.',
      points: [
        'Open a provider to set its API key, base URL, and enabled models.',
        'Avatars show which Bots use each provider; amber text flags missing keys.',
      ],
    },
    {
      target: 'provider-add',
      title: 'Add a provider',
      cue: 'Connect another vendor or your own compatible API gateway.',
      points: [
        'Choose a preset or add a custom OpenAI, Anthropic, or Gemini-compatible endpoint.',
        'Saved models appear immediately across every Bot model picker.',
      ],
    },
  ],
  'bot-models': [
    {
      target: 'bm-list',
      title: 'Select Bots',
      cue: 'Check the Bots whose model you want to switch together.',
      points: [
        'Pick individual Bots or use "Select all" for the whole team.',
        'Each row displays its current model for easy comparison.',
      ],
    },
    {
      target: 'bm-bar',
      title: 'Choose a model',
      cue: 'Apply one cloud model or local agent to every checked Bot.',
      points: [
        'Open the picker to select any configured model or local agent.',
        'Takes effect on each Bot’s next turn without interrupting active chats.',
      ],
    },
  ],
  'local-agents': [
    {
      target: 'la-detected',
      title: 'Local agents',
      cue: 'Run Bots via local CLI agents like Claude Code, Codex, Antigravity, or Gemini CLI.',
      points: [
        'Re-scan installed CLIs at the bottom, or sign in through each agent’s official flow.',
        'Add multiple accounts per agent and hover rows to view live usage quotas.',
      ],
    },
    {
      target: 'la-add',
      title: 'Add agent',
      cue: 'Register any custom ACP-compatible CLI command as a local agent.',
      points: [
        'Configure its name, command, arguments, and optional environment variables.',
        'Registered agents can power any Bot or handle delegated worker tasks.',
      ],
    },
  ],
  'deepseek-services': [
    {
      target: 'svc-key',
      title: 'DeepSeek API',
      cue: 'Check that your DeepSeek API key is ready for built-in OCR and voice.',
      points: [
        'Green confirms authentication is ready; otherwise open Providers to enter a key.',
        'All service toggles below share this single credential.',
      ],
    },
    {
      target: 'svc-ocr',
      title: 'Image and document reading',
      cue: 'Let Bots extract text and layout from images, screenshots, and documents via DeepSeek OCR.',
      points: [
        'Helps when a Bot model lacks native vision or needs crisp document extraction.',
        'Turn off anytime to rely solely on each Bot’s multimodal model.',
      ],
    },
    {
      target: 'svc-tts',
      title: 'Voice & dictation services',
      cue: 'Enable DeepSeek read-aloud synthesis and speech-to-text dictation.',
      points: [
        'Pick a voice for reading replies aloud or enable dictation below.',
        'Adjust microphones, playback speed, and Live voice under General → Voice.',
      ],
    },
  ],
  bots: [
    {
      target: 'main-bot',
      title: 'Main Bots',
      cue: 'Toggle which Bots hold Main Bot permissions.',
      points: [
        'Main Bots can create or edit other Bots and coordinate group chats.',
        'At least one is required; with multiple, pick which appears first in the sidebar.',
      ],
    },
    {
      target: 'new-bot',
      title: 'New Bot',
      cue: 'Create a long-lived teammate with its own role, model, and workspace.',
      points: [
        'Set its name, instructions, avatar, and cloud model or local agent.',
        'Each Bot maintains separate memory, permissions, and chat history.',
      ],
    },
    {
      target: 'bot-list',
      title: 'Bots',
      cue: 'Open any Bot to edit its profile, work mode, and safety settings.',
      points: [
        'Configure instructions, model, thinking level, work mode, workspace, and tools.',
        'Mark a Bot as Private to isolate its folder, memory, and chats from the team.',
      ],
    },
  ],
  groups: [
    {
      target: 'new-group',
      title: 'Create group chat',
      cue: 'Bring multiple Bots into one room to collaborate with shared context.',
      points: [
        'Choose member Bots, assign an admin, and pick a shared workspace folder.',
        'Use @mentions to direct specific Bots while everyone sees the thread.',
      ],
    },
    {
      target: 'group-list',
      title: 'Group chats',
      cue: 'Edit members, admin role, workspace, or sidebar visibility for any room.',
      points: [
        'Add or remove Bots anytime without losing conversation history.',
        'Hide quiet rooms from the sidebar or transfer admin permissions.',
      ],
    },
  ],
  schedules: [
    {
      target: 'new-task',
      title: 'Scheduled tasks',
      cue: 'Run recurring or one-time Bot prompts automatically on schedule.',
      points: [
        'Pick a Bot, cadence, and prompt to automate checks, digests, or workflows.',
        'Pause, run manually, or inspect recent runs from the list below.',
      ],
      fallback: {
        target: 'open-plugins',
        title: 'Turn on scheduled tasks',
        cue: 'Enable the scheduler plugin to run Bot prompts automatically.',
        points: [
          'Turn on scheduled tasks here or manage it under Engine plugins.',
          'Once enabled, create recurring reminders, digests, and automated checks.',
        ],
      },
    },
  ],
  plugins: [
    {
      target: 'plugins-bar',
      title: 'Filter & manage plugins',
      cue: 'Filter by category, review installed plugins, or add custom packages.',
      points: [
        'Click Installed to inspect active plugins, updates, and removals.',
        'Use "+ Custom" to install from npm, a repository URL, or a custom registry.',
      ],
    },
    {
      target: 'plugins-browser',
      title: 'Browser control',
      cue: 'Toggle the browser plugin that lets Bots open pages, click, and inspect web apps.',
      points: [
        'Toggle Bot Browser directly or click the card to manage per-Bot access.',
        'Switch active browser slots here when multiple browser plugins are installed.',
      ],
      fallback: {
        target: 'plugins-bar',
        title: 'Plugin controls',
        cue: 'Filter categories, inspect installed plugins, or install custom sources.',
      },
    },
    {
      target: 'plugins-catalog',
      title: 'Discover plugins',
      cue: 'Install recommended browser, memory, and tool plugins from the catalog.',
      points: [
        'Open any card to inspect its security tier and per-Bot access controls.',
        'Third-party or updated plugins require explicit approval before running.',
      ],
      fallback: {
        target: 'plugins-custom',
        title: 'Add custom plugins',
        cue: 'Install community packages or register a custom plugin feed.',
        points: [
          'Paste a package name, repository URL, or registry JSON feed.',
          'Manage updates and removals anytime from Installed plugins.',
        ],
      },
    },
  ],
  connectors: [
    {
      target: 'conn-grid',
      title: 'Connectors',
      cue: 'Connect Mail, GitHub, Slack, Notion, and other everyday apps to your Bots.',
      points: [
        'Click + to sign in with OAuth or enter credentials — status updates on return.',
        'Filter by category above, or open a connected app to set per-Bot access.',
      ],
      fallback: {
        target: 'conn-custom',
        title: 'Add a custom connector',
        cue: 'All recommended apps are connected — add your own MCP server here.',
      },
    },
    {
      target: 'conn-custom',
      title: 'Custom MCP server',
      cue: 'Connect any remote or local MCP server outside the built-in catalog.',
      points: [
        'Enter the server address — OAuth requirements are detected automatically.',
        'Each server connects independently without affecting existing connectors.',
      ],
    },
  ],
  im: [
    {
      target: 'im-platforms',
      title: 'Add an IM bot',
      cue: 'Bind Bots or groups to your everyday messaging platforms.',
      points: [
        'Pick Telegram, Discord, Slack, Feishu, DingTalk, WeCom, QQ, or others for guided setup.',
        'Assign a target Bot or group chat per channel and manage bindings below.',
      ],
    },
  ],
  phone: [
    {
      target: 'phone-server',
      title: 'Connection mode',
      cue: 'Choose how your phone reaches this computer — end-to-end encrypted.',
      points: [
        'Official relay works with your DS Bot account; Custom relay supports self-hosting.',
        'Pick Tailscale or SSH tunnel for direct private routing without a relay.',
      ],
    },
    {
      target: 'phone-pair',
      title: 'Pair a phone',
      cue: 'Show a one-time QR code to pair the DS Bot mobile app.',
      points: [
        'Click "Turn on & pair" or "Show QR code" and scan from the mobile app.',
        'Review or revoke paired devices below anytime.',
      ],
    },
  ],
  api: [
    {
      target: 'api-switch',
      title: 'Local API server',
      cue: 'Let local scripts, editors, and other agents call your Bots.',
      points: [
        'Enable the local server and optional OpenAI-compatible routing.',
        'Listens locally only and requires scoped tokens on every request.',
      ],
    },
    {
      target: 'api-add',
      title: 'Access tokens',
      cue: 'Issue least-privilege tokens bound to specific Bots and scopes.',
      points: [
        'Select allowed Bots and scopes, then copy the secret once created.',
        'Audit recent calls in the activity log below and revoke tokens anytime.',
      ],
    },
  ],
  computer: [
    {
      target: 'comp-switch',
      title: 'Computer use',
      cue: 'Let selected Bots see your screen and operate desktop apps when asked.',
      points: [
        'Grant OS Screen Recording and Accessibility permissions when prompted.',
        'Stop active computer control immediately at any time.',
      ],
    },
    {
      target: 'comp-bots',
      title: 'Per-Bot permissions',
      cue: 'Decide individually which Bots can observe or control your desktop.',
      points: [
        'Set each Bot’s permission level so only trusted Bots drive mouse and keyboard.',
        'Unapproved Bots stay blocked even while the global switch is on.',
      ],
    },
  ],
  browser: [
    {
      target: 'browser-allow',
      title: 'Browser permissions & cookies',
      cue: 'Pre-approve trusted site actions and share signed-in sessions safely.',
      points: [
        'Use "+ Allow action" to pre-approve posting, uploads, downloads, or deletes per Bot and site.',
        'Import browser cookies above when a Bot needs access to signed-in websites.',
      ],
    },
  ],
  'web-search': [
    {
      target: 'web-search-pane',
      title: 'Web search & fetch',
      cue: 'Configure how Bots search the web and read live pages.',
      points: [
        'Choose a search provider or keep Auto to route across available providers.',
        'Add provider keys or tune fetch behavior when Bots need up-to-date facts.',
      ],
      fallback: {
        target: 'search',
      },
    },
  ],
  capabilities: [
    {
      target: 'cap-add',
      title: 'Shared capabilities',
      cue: 'Define reusable MCP servers, skills, or packs shared across Bots.',
      points: [
        'Configure a skill or MCP bundle once instead of repeating setup per Bot.',
        'Toggle shared capabilities inside each Bot’s own settings.',
      ],
    },
  ],
  secrets: [
    {
      target: 'secret-encrypt',
      title: 'Encryption at rest',
      cue: 'Encrypt saved secrets on disk with a passphrase so keys never sit in plain text.',
      points: [
        'Lock the local vault with a passphrase or connect external vault providers below.',
        'Secrets inject only into authorized actions and stay redacted in diagnostics.',
      ],
    },
    {
      target: 'secret-add',
      title: 'Secrets',
      cue: 'Save API keys and credentials once and scope access to specific Bots.',
      points: [
        'Grant a secret to all Bots or restrict it to selected teammates.',
        'Bots can also request missing keys via a confirmation card in chat.',
      ],
    },
  ],
  usage: [
    {
      target: 'usage-tabs',
      title: 'Usage analytics',
      cue: 'Track token consumption by team, Bot, model, and purpose.',
      points: [
        'Switch between Today, 7 days, 30 days, or a custom date range.',
        'Click any Bot or model row below to inspect its dedicated timeline.',
      ],
    },
  ],
  about: [
    {
      target: 'about-updates',
      title: 'Version & updates',
      cue: 'Check for updates, pick Stable or Alpha channels, or roll back.',
      points: [
        'Toggle automatic updates or switch to Alpha to test upcoming builds early.',
        'Use "Roll back version" to return safely to a previous compatible release.',
      ],
    },
    {
      target: 'about-guide',
      title: 'Settings guide',
      cue: 'Replay the full Settings walkthrough anytime from here.',
      points: [
        'Click "Start" to walk through every core area from the beginning.',
        'Use the Guide button on any page for focused help on that section.',
      ],
    },
  ],
  privacy: [
    {
      target: 'privacy-dsbot',
      title: 'DS Bot telemetry',
      cue: 'Control optional anonymous usage counts and error reports.',
      points: [
        'Toggle either switch off anytime — no private content is ever included.',
        'Open "Recently sent data" to inspect exact JSON payloads or rotate your ID.',
      ],
    },
    {
      target: 'privacy-dsh',
      title: 'DeepSeek Harness logs',
      cue: 'Manage upstream session-log and feedback-session preferences.',
      points: [
        'Private Bots and saved secrets are always excluded regardless of these switches.',
        'Use "Reset" to restore the engine default if previously overridden.',
      ],
    },
  ],
  feedback: [
    {
      target: 'feedback-report',
      title: 'Report a problem',
      cue: 'Open a pre-filled GitHub issue with sanitized diagnostics.',
      points: [
        'Describe the issue, preview or copy the diagnostic bundle, and report on GitHub.',
        'API keys, tokens, and home folder paths are redacted automatically.',
      ],
    },
    {
      target: 'feedback-errors',
      title: 'Recent errors',
      cue: 'Inspect recent model, host, and window errors or export the log.',
      points: [
        'Download ds-bot-diagnostics.log to troubleshoot or attach to a bug report.',
        'Clear the log once an issue is resolved.',
      ],
    },
  ],
}

export const hasSectionTour = page => Object.hasOwn(SECTION_TOURS, page)

export function stepsForTour(mode, { hasProviders = true, hasVoice = false } = {}) {
  if (mode === 'full') {
    return [
      {
        page: 'overview',
        target: 'search',
        title: 'Say what to change',
        cue: 'Describe a change in plain words, or type any setting, Bot, or model to jump straight there.',
        points: [
          'Review proposed edits before applying, with one-click undo.',
          'Adjust pages, Bots, plugins, or connectors right from search results.',
        ],
        examples: ['Dark mode', 'Larger text', 'Add a provider'],
      },
      hasProviders
        ? {
          page: 'models',
          target: 'provider-list',
          title: 'Models & providers',
          cue: 'Connect DeepSeek, OpenAI, Anthropic, Gemini, or custom APIs to power your Bots.',
          points: [
            'Open any provider to set its API key, endpoint, and enabled models.',
            'Also here: Local agents (Claude Code, Codex, Antigravity), batch Bot models, and DeepSeek OCR / voice.',
          ],
        }
        : {
          page: 'bot-models',
          target: 'bm-bar',
          title: 'Bot models',
          cue: 'Switch the model across multiple Bots at once.',
          points: [
            'Check specific Bots or select all below.',
            'Pick a cloud model or local agent — takes effect on the next turn.',
          ],
        },
      {
        page: 'bots',
        target: 'bot-list',
        title: 'Your Bot team',
        cue: 'Each Bot keeps its own role, model, workspace, memory, and permissions.',
        points: [
          'Main Bots can create or edit other Bots and run group chats; Private Bots stay isolated.',
          'Also here: multi-Bot Group chats and automated Scheduled tasks.',
        ],
      },
      {
        page: 'plugins',
        target: 'plugins-browser',
        title: 'Plugins & Connectors',
        cue: 'Add browser control, memory plugins, or external apps and MCP servers.',
        points: [
          'Toggle Bot Browser here, browse the catalog, or install custom packages with per-Bot access controls.',
          'Under Connectors, sign in to Mail, GitHub, Slack, Notion, or your own MCP server.',
        ],
        fallback: {
          target: 'plugins-bar',
          title: 'Plugins & Connectors',
          cue: 'Filter installed plugins, add custom packages, or connect external apps and MCP servers.',
          points: [
            'Review active plugins, security tiers, and per-Bot access from this toolbar.',
            'Under Connectors, connect Mail, GitHub, Slack, Notion, or a custom MCP server.',
          ],
        },
      },
      {
        page: 'im',
        target: 'im-platforms',
        title: 'IM, phone & local API',
        cue: 'Reach your Bots from messaging apps, the mobile app, or local scripts.',
        points: [
          'Bind Bots or groups to Telegram, Discord, Slack, Feishu, DingTalk, WeCom, or QQ.',
          'Under Phone, pair via QR (relay, Tailscale, or SSH); under API, issue scoped local tokens.',
        ],
      },
      {
        page: 'computer',
        target: 'comp-switch',
        title: 'Tools & safety',
        cue: 'Grant desktop control, browser actions, shared capabilities, and encrypted secrets per Bot.',
        points: [
          'Set per-Bot permissions for Computer use and pre-approve specific Browser actions per site.',
          'Share MCP/skill packs in Capabilities, and encrypt keys at rest with a passphrase in Secrets.',
        ],
      },
      {
        page: 'general',
        target: 'default-model',
        title: hasVoice ? 'Defaults, workspace & voice' : 'Defaults & workspace',
        cue: hasVoice
          ? 'Set defaults for new Bots, team workspace, input behavior, voice, and shortcuts.'
          : 'Set defaults for new Bots, team workspace, input behavior, and advanced limits.',
        points: hasVoice
          ? [
            'Choose the default model, worker routing, Enter behavior, and shared workspace folder.',
            'Also here: Voice (mic, dictation, read-aloud, live voice), Shortcuts, and Advanced memory limits.',
          ]
          : [
            'Choose the default model, worker routing, Enter behavior, and shared workspace folder.',
            'Expand Advanced below for memory budgets, approval models, and command timeouts.',
          ],
      },
      {
        page: 'appearance',
        target: 'theme-grid',
        title: 'Appearance & usage',
        cue: 'Customize themes, accent colors, fonts, layout, and motion — with live chat preview.',
        points: [
          'Switch themes, tweak Bubble vs Flat layout, or inspect token charts in Usage.',
          'Replay this tour anytime from About DS Bot, or use Guide on any page.',
        ],
      },
    ].map(step => ({ ...step, page: settingDestination(step.target)?.page ?? step.page }))
  }
  return (SECTION_TOURS[mode] ?? []).map(step => ({ ...step, page: settingDestination(step.target)?.page ?? mode }))
}

const PAD = 6
const PAD_COMPACT = 4
const EDGE = 12
const GAP = 12

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function sameSpot(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  return a.left === b.left
    && a.top === b.top
    && a.width === b.width
    && a.height === b.height
    && a.dialogW === b.dialogW
    && a.dialogH === b.dialogH
    && a.shape === b.shape
}

function findTourTarget(dialogEl, targetKey) {
  if (!dialogEl || !targetKey || typeof dialogEl.querySelector !== 'function') return null
  // The same target can sit in two places (the rail and, at phone width, Overview);
  // the one on screen wins.
  const all = typeof dialogEl.querySelectorAll === 'function' ? [...dialogEl.querySelectorAll(`[data-tour="${targetKey}"]`)] : [dialogEl.querySelector(`[data-tour="${targetKey}"]`)].filter(Boolean)
  return all.find((el) => {
    if (typeof el.getBoundingClientRect !== 'function') return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }) ?? null
}

const MERGED_FALLBACKS = new WeakMap()

function mergedFallbackStep(step) {
  let merged = MERGED_FALLBACKS.get(step)
  if (!merged) {
    merged = {
      ...step,
      points: undefined,
      examples: undefined,
      ...step.fallback,
    }
    MERGED_FALLBACKS.set(step, merged)
  }
  return merged
}

function resolveStep(dialogEl, step) {
  if (!step) return { step: null, targetEl: null }
  const primary = findTourTarget(dialogEl, step.target)
  if (primary || !step.fallback) return { step, targetEl: primary }
  const fallback = findTourTarget(dialogEl, step.fallback.target)
  return fallback ? { step: mergedFallbackStep(step), targetEl: fallback } : { step, targetEl: null }
}

function isTopAskBar(el, rect, dialogRect) {
  if (el.classList?.contains?.('bt-intent-ask')) return true
  if (el.matches?.('.bt-intent-ask')) return true
  // Fallback geometry check for full-width top bar touching the top edge of the console.
  return el.getAttribute?.('data-tour') === 'search'
    && Math.abs(rect.top - dialogRect.top) <= 2
    && rect.width >= dialogRect.width - 16
    && rect.height <= 76
}

export function measureSpotlightElement(dialogEl, el) {
  if (!el || !dialogEl || typeof dialogEl.getBoundingClientRect !== 'function' || typeof el.getBoundingClientRect !== 'function') return null
  const dialogRect = dialogEl.getBoundingClientRect()
  const rect = el.getBoundingClientRect()
  if (dialogRect.width <= 0 || dialogRect.height <= 0 || rect.width <= 0 || rect.height <= 0) return null

  // The top command bar spans flush across the rounded Settings shell. Illuminating the
  // full bar flush to the window lets `.bt-liquid-clip` / `.bt-settings` clip the top
  // corners to the exact shell radius with zero gutter or inner corner mismatch.
  if (isTopAskBar(el, rect, dialogRect)) {
    const top = Math.max(0, Math.round(rect.top - dialogRect.top))
    const bottom = Math.min(Math.round(dialogRect.height), Math.round(rect.bottom - dialogRect.top))
    const height = bottom - top
    if (dialogRect.width <= 8 || height <= 8) return null
    return {
      left: 0,
      top,
      width: Math.round(dialogRect.width),
      height,
      dialogW: Math.round(dialogRect.width),
      dialogH: Math.round(dialogRect.height),
      shape: 'bar',
    }
  }

  let rLeft = rect.left
  let rRight = rect.right
  // Inside `.bt-intent`, `.bt-set-card` uses -16px inline margin so row hover surfaces
  // reach past the section heading. Union horizontally with a direct card child so row
  // logos and chevrons never press against the spotlight border.
  let innerCard = null
  if (el.children && typeof el.children[Symbol.iterator] === 'function') {
    for (const child of el.children) {
      if (child.classList?.contains?.('bt-set-card')) { innerCard = child; break }
    }
  } else if (typeof el.querySelector === 'function') {
    innerCard = el.querySelector('.bt-set-card')
  }
  if (innerCard && typeof innerCard.getBoundingClientRect === 'function') {
    const cardRect = innerCard.getBoundingClientRect()
    if (cardRect.width > 0 && cardRect.height > 0) {
      rLeft = Math.min(rLeft, cardRect.left)
      rRight = Math.max(rRight, cardRect.right)
    }
  }

  const compact = el.tagName === 'BUTTON' || el.tagName === 'A' || (rect.width <= 240 && rect.height <= 44)
  const pad = compact ? PAD_COMPACT : PAD
  let left = rLeft - dialogRect.left - pad
  let top = rect.top - dialogRect.top - pad
  let right = rRight - dialogRect.left + pad
  let bottom = rect.bottom - dialogRect.top + pad

  // Clip against the scroll viewport when the target lives inside `.bt-settings-scroll`
  // so a tall section never highlights over the header or sub-tabs.
  const scrollBox = typeof el.closest === 'function' ? el.closest('.bt-settings-scroll') : null
  if (scrollBox && typeof scrollBox.getBoundingClientRect === 'function') {
    const clip = scrollBox.getBoundingClientRect()
    const clipTop = clip.top - dialogRect.top
    const clipBottom = clip.bottom - dialogRect.top
    const clipLeft = clip.left - dialogRect.left
    const clipRight = clip.right - dialogRect.left
    top = Math.max(top, clipTop + 2)
    bottom = Math.min(bottom, clipBottom - 2)
    left = Math.max(left, clipLeft + 4)
    right = Math.min(right, clipRight - 4)
  } else {
    left = Math.max(left, 4)
    top = Math.max(top, 4)
    right = Math.min(right, dialogRect.width - 4)
    bottom = Math.min(bottom, dialogRect.height - 4)
  }

  const width = right - left
  const height = bottom - top
  if (width <= 8 || height <= 8) return null
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    height: Math.round(height),
    dialogW: Math.round(dialogRect.width),
    dialogH: Math.round(dialogRect.height),
    shape: compact ? 'compact' : 'card',
  }
}

export function measureSpotlight(dialogEl, targetKey) {
  return measureSpotlightElement(dialogEl, findTourTarget(dialogEl, targetKey))
}

export function computeCardLayout(spot, cardW, cardH) {
  if (!spot) return null
  const { left, top, width, height, dialogW, dialogH } = spot
  const right = left + width
  const bottom = top + height

  // Narrow / mobile viewport: dock cleanly on whichever vertical side clears the spotlight;
  // when a tall spotlight spans most of the viewport, cap height and dock at the bottom so
  // the top rows of the spotlighted section remain visible and tappable.
  if (dialogW <= 640) {
    const spaceBelow = dialogH - EDGE - (bottom + GAP)
    const spaceAbove = top - GAP - EDGE
    if (spaceBelow >= cardH) {
      return { style: { left: 12, right: 12, bottom: 12, width: 'auto' }, side: 'dock' }
    }
    if (spaceAbove >= cardH) {
      return { style: { left: 12, right: 12, top: 12, width: 'auto' }, side: 'dock' }
    }
    const MIN_MOBILE_CONSTRAINED_H = 240
    if (spaceBelow >= spaceAbove && spaceBelow >= MIN_MOBILE_CONSTRAINED_H) {
      return { style: { left: 12, right: 12, bottom: 12, width: 'auto', maxHeight: Math.round(spaceBelow) }, side: 'dock' }
    }
    if (spaceAbove >= MIN_MOBILE_CONSTRAINED_H) {
      return { style: { left: 12, right: 12, top: 12, width: 'auto', maxHeight: Math.round(spaceAbove) }, side: 'dock' }
    }
    const compactMaxH = Math.min(Math.max(120, dialogH - 2 * EDGE), Math.max(220, Math.min(320, Math.round(dialogH * 0.38))))
    return { style: { left: 12, right: 12, bottom: 12, width: 'auto', maxHeight: compactMaxH }, side: 'dock' }
  }

  const maxLeft = Math.max(EDGE, dialogW - cardW - EDGE)
  const maxTop = Math.max(EDGE, dialogH - cardH - EDGE)
  const spotCenterX = left + width / 2
  const spotCenterY = top + height / 2

  const alignedLeft = () => {
    // Full-width top bars (e.g. search bar) center cleanly over the content pane so
    // neither the left rail nor the Overview page heading is sliced in half.
    if (width > dialogW * 0.6 || width >= cardW) {
      return Math.round(clamp(spotCenterX - cardW / 2, EDGE, maxLeft))
    }
    // Right-aligned compact controls (e.g. + New Bot, + Custom) right-align cleanly.
    if (right > dialogW - 180) {
      return Math.round(clamp(right - cardW, EDGE, maxLeft))
    }
    return Math.round(clamp(left, EDGE, maxLeft))
  }

  // Narrow left-rail target: place to the right of the spotlight.
  if (left < 220 && width < 260 && right + GAP + cardW <= dialogW - EDGE) {
    const cardLeft = Math.round(right + GAP)
    const cardTop = Math.round(clamp(top, EDGE, maxTop))
    return { style: { left: cardLeft, top: cardTop }, side: 'left' }
  }
  // Below spotlight.
  if (bottom + GAP + cardH <= dialogH - EDGE) {
    const cardLeft = alignedLeft()
    const cardTop = Math.round(bottom + GAP)
    return { style: { left: cardLeft, top: cardTop }, side: 'top' }
  }
  // Above spotlight.
  if (top - GAP - cardH >= EDGE) {
    const cardLeft = alignedLeft()
    const cardTop = Math.round(top - GAP - cardH)
    return { style: { left: cardLeft, top: cardTop }, side: 'bottom' }
  }
  // Left of spotlight.
  if (left - GAP - cardW >= EDGE) {
    const cardLeft = Math.round(left - GAP - cardW)
    const cardTop = Math.round(clamp(spotCenterY - cardH / 2, EDGE, maxTop))
    return { style: { left: cardLeft, top: cardTop }, side: 'right' }
  }
  // Right of spotlight.
  if (right + GAP + cardW <= dialogW - EDGE) {
    const cardLeft = Math.round(right + GAP)
    const cardTop = Math.round(clamp(spotCenterY - cardH / 2, EDGE, maxTop))
    return { style: { left: cardLeft, top: cardTop }, side: 'left' }
  }
  // If neither side fits the full unclipped height, place cleanly on whichever vertical
  // side offers more room (with bounded maxHeight) so the card never covers the spotlight.
  const spaceBelow = dialogH - EDGE - (bottom + GAP)
  const spaceAbove = top - GAP - EDGE
  const MIN_CONSTRAINED_H = 180
  if (spaceBelow >= spaceAbove && spaceBelow >= MIN_CONSTRAINED_H) {
    const cardLeft = alignedLeft()
    const cardTop = Math.round(bottom + GAP)
    return {
      style: { left: cardLeft, top: cardTop, maxHeight: Math.round(spaceBelow) },
      side: 'top',
    }
  }
  if (spaceAbove >= MIN_CONSTRAINED_H) {
    const cardLeft = alignedLeft()
    const avail = Math.round(spaceAbove)
    const effectiveH = Math.min(cardH, avail)
    const cardTop = Math.round(top - GAP - effectiveH)
    return {
      style: { left: cardLeft, top: cardTop, maxHeight: avail },
      side: 'bottom',
    }
  }
  // Fallback inside dialog bottom-right, bounded so short desktop viewports stay scrollable.
  const fallbackMaxH = Math.max(120, dialogH - 2 * EDGE)
  const fallbackTop = Math.round(Math.max(EDGE, dialogH - Math.min(cardH, fallbackMaxH) - EDGE))
  return { style: { left: Math.round(maxLeft), top: fallbackTop, maxHeight: fallbackMaxH }, side: 'dock' }
}

export function placeCard(spot, cardW, cardH) {
  return computeCardLayout(spot, cardW, cardH)?.style ?? null
}

function naturalCardSize(box) {
  if (!box || box.offsetWidth <= 0 || box.offsetHeight <= 0) return null
  const bodyEl = typeof box.querySelector === 'function' ? box.querySelector('.bt-tour-body') : null
  const overflow = bodyEl ? Math.max(0, (bodyEl.scrollHeight ?? 0) - (bodyEl.clientHeight ?? 0)) : 0
  return { width: box.offsetWidth, height: box.offsetHeight + overflow }
}

export function SettingsTour({ tour, currentPage, mountedPages = null, dialogRef, hasProviders, hasVoice = false, onNavigate, onScrollTarget = null, onDismiss }) {
  const steps = useMemo(
    () => (tour ? stepsForTour(tour.mode, { hasProviders, hasVoice }) : []),
    [tour?.mode, hasProviders, hasVoice],
  )
  const tourKey = tour ? `${tour.mode}:${tour.nonce}` : ''
  const [stepState, setStepState] = useState({ key: tourKey, index: 0 })
  if (tourKey === '' && stepState.key !== '') setStepState({ key: '', index: 0 })
  const index = stepState.key === tourKey ? stepState.index : 0
  const [spot, setSpot] = useState(null)
  const [resolvedStep, setResolvedStep] = useState(null)
  const [cardSize, setCardSize] = useState({ width: 368, height: 196 })
  const layerRef = useRef(null)
  const cardRef = useRef(null)
  const bodyRef = useRef(null)
  const dotRefs = useRef([])
  const scrolledRef = useRef('')
  const currentPageRef = useRef(currentPage)
  currentPageRef.current = currentPage
  const onNavigateRef = useRef(onNavigate)
  onNavigateRef.current = onNavigate
  const onScrollTargetRef = useRef(onScrollTarget)
  onScrollTargetRef.current = onScrollTarget

  const active = Boolean(tour && steps.length > 0)
  const step = active ? steps[Math.min(index, steps.length - 1)] : null
  const isLast = active && index >= steps.length - 1
  if (dotRefs.current.length > steps.length) dotRefs.current.length = steps.length
  const stepKey = `${tourKey}:${index}`
  const pageMounted = !step?.page
    || step.page === currentPage
    || (Array.isArray(mountedPages) && mountedPages.includes(step.page))
  const activeSpot = active && step && pageMounted && spot?.key === stepKey ? spot.value : null

  useScrollFade(bodyRef, { axis: 'y', active, syncKey: `${tourKey}:${index}:${cardSize.height}` })

  useLayoutEffect(() => {
    if (active) ensureManagedStyle(SETTINGS_TOUR_CSS, 'settings-tour', { afterLazy: true })
  }, [active])

  const dismiss = useCallback(() => {
    if (tour?.mode === 'full') markTourSeen()
    onDismiss()
  }, [tour?.mode, onDismiss])

  const goTo = useCallback((nextIndex) => {
    if (!active) return
    setStepState({ key: tourKey, index: clamp(nextIndex, 0, steps.length - 1) })
  }, [active, tourKey, steps.length])

  const next = useCallback(() => {
    if (!active) return
    if (isLast) dismiss()
    else setStepState(prev => ({ key: tourKey, index: Math.min((prev.key === tourKey ? prev.index : 0) + 1, steps.length - 1) }))
  }, [active, isLast, dismiss, tourKey, steps.length])

  const prev = useCallback(() => {
    if (!active) return
    setStepState(prev => ({ key: tourKey, index: Math.max(0, (prev.key === tourKey ? prev.index : 0) - 1) }))
  }, [active, tourKey])

  // Keep card dimensions synchronized immediately before paint when step copy changes so
  // above-target placement never overlaps the spotlight for a frame.
  useLayoutEffect(() => {
    if (!active) return undefined
    const box = cardRef.current
    if (!box) return undefined
    const measureCard = () => {
      const nextSize = naturalCardSize(box)
      if (nextSize) {
        setCardSize(prev => (prev.width === nextSize.width && prev.height === nextSize.height ? prev : nextSize))
      }
    }
    measureCard()
    if (typeof ResizeObserver !== 'function') return undefined
    const ro = new ResizeObserver(measureCard)
    ro.observe(box)
    return () => ro.disconnect()
  }, [active, tourKey, index, resolvedStep?.step?.target])

  // Tour sits above SettingsDialog (0) and below dialogs/sheets opened on top of Settings;
  // the coach Dialog below registers its Escape at TOUR priority.
  useLayoutEffect(() => {
    if (!active) return undefined
    const dialog = dialogRef?.current ?? layerRef.current?.closest?.('.bt-settings')
    const doc = dialog?.ownerDocument
    const card = cardRef.current
    const layer = layerRef.current
    if (!doc?.body || !card || !layer) return undefined
    const held = new Set()
    let interactive = [card]
    let disposed = false
    const restore = () => {
      for (const element of held) releaseInert(element)
      held.clear()
    }
    const externalModalOpen = () => !settingsOwnsKeyboard(dialog, doc)
    const allowed = element => interactive.some(root => root.contains(element))
    const sync = () => {
      if (disposed) return
      // Yield inertness and focus-trapping while a higher-layer modal (such as
      // ShortcutsDialog, PresetConfigModal, or a DSH modal) is mounted above Settings.
      if (externalModalOpen()) {
        restore()
        interactive = [card]
        return
      }
      const target = pageMounted ? resolveStep(dialog, step).targetEl : null
      interactive = [target, card].filter(Boolean)
      interactive.push(...ownedPopups(interactive))
      const roots = [layer, ...interactive]
      const nextHeld = new Set()
      const isolate = element => {
        if (roots.includes(element)) return
        if (roots.some(root => element.contains(root))) {
          for (const child of element.children) isolate(child)
        } else {
          nextHeld.add(element)
        }
      }
      isolate(doc.body)
      for (const element of nextHeld) {
        if (!held.has(element)) {
          acquireInert(element)
          held.add(element)
        }
      }
      for (const element of held) {
        if (!nextHeld.has(element)) {
          releaseInert(element)
          held.delete(element)
        }
      }
      if (!allowed(doc.activeElement)) card.focus({ preventScroll: true })
    }
    let syncQueued = false
    const scheduleSync = () => {
      if (disposed || syncQueued) return
      syncQueued = true
      queueMicrotask(() => {
        syncQueued = false
        if (!disposed) sync()
      })
    }
    const onFocus = () => {
      // React autofocus runs before the enclosing portal's ref has been attached.
      scheduleSync()
    }
    const onTab = event => {
      if (event.key !== 'Tab') return
      if (externalModalOpen()) return
      sync()
      const controls = collectFocusableControls(interactive, doc)
      event.preventDefault()
      event.stopPropagation()
      const current = controls.indexOf(doc.activeElement)
      const nextIndex = current < 0 ? (event.shiftKey ? controls.length - 1 : 0) : (current + (event.shiftKey ? -1 : 1) + controls.length) % controls.length
      const nextEl = controls[nextIndex] ?? card
      if (nextEl !== card && !card.contains(nextEl)) {
        if (dialog.contains(nextEl)) onScrollTargetRef.current?.()
        nextEl.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      }
      nextEl.focus({ preventScroll: true })
    }
    sync()
    const onMutate = (records) => {
      if (disposed || !hasRelevantModalMutation(records, doc)) return
      scheduleSync()
    }
    let observer = null
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(onMutate)
      observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-leaving', 'aria-modal', 'role'] })
    }
    doc.addEventListener('focusin', onFocus, true)
    doc.addEventListener('keydown', onTab, true)
    return () => {
      disposed = true
      observer?.disconnect()
      doc.removeEventListener('focusin', onFocus, true)
      doc.removeEventListener('keydown', onTab, true)
      restore()
    }
  }, [active, tourKey, step, pageMounted, currentPage, resolvedStep?.step?.target, resolvedStep?.targetEl, dialogRef])

  useEffect(() => {
    if (!active || typeof window === 'undefined') return undefined
    const onKeyDown = (event) => {
      if (event.defaultPrevented || isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return
      const dialog = dialogRef?.current ?? layerRef.current?.closest?.('.bt-settings')
      if (!settingsOwnsKeyboard(dialog, dialog?.ownerDocument)) return
      const targetEl = event.target
      const tag = targetEl?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || targetEl?.isContentEditable) return
      if (targetEl?.closest?.('[role="tab"],[role="tablist"],[role="menu"],[role="menubar"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="listbox"],[role="option"],[role="slider"],[role="spinbutton"],[role="radiogroup"],[role="radio"],[role="combobox"],[role="textbox"],[role="searchbox"],[role="grid"],[role="tree"],[role="toolbar"],.bt-seg,.bt-menu,.bt-anchors,[data-recording]')) return
      if (event.key === 'ArrowRight') { event.preventDefault(); next() }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); prev() }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, next, prev, dialogRef])

  // Cross-page tour steps switch pages only when entering a step.
  useEffect(() => {
    if (!active || !step?.page || step.page === currentPageRef.current) return
    onNavigateRef.current(step.page)
  }, [active, tourKey, index, step?.page])

  // Measure target element & keep spotlight glued on scroll, resize, CSS transitions,
  // animations, visibility flips, and async page mounts.
  useLayoutEffect(() => {
    if (!active || !step) { scrolledRef.current = ''; setSpot(null); setResolvedStep(null); return undefined }
    if (!pageMounted) { setSpot(null); setResolvedStep(null); return undefined }
    const dialogEl = dialogRef?.current ?? layerRef.current?.closest?.('.bt-settings')
    if (!dialogEl) { setSpot(null); return undefined }

    let raf = 0
    let observedTarget = null
    let resizeObserver = null
    const sync = () => {
      const nextSize = naturalCardSize(cardRef.current)
      if (nextSize) {
        setCardSize(prev => (prev.width === nextSize.width && prev.height === nextSize.height ? prev : nextSize))
      }
      // Scroll off-screen targets into view BEFORE clipping against `.bt-settings-scroll`.
      const resolved = resolveStep(dialogEl, step)
      const shown = resolved.step ?? step
      setResolvedStep(prev => (prev?.key === stepKey && prev.step === shown && prev.targetEl === resolved.targetEl
        ? prev
        : { key: stepKey, step: shown, targetEl: resolved.targetEl }))
      if (resizeObserver && observedTarget !== resolved.targetEl) {
        if (observedTarget) resizeObserver.unobserve(observedTarget)
        observedTarget = resolved.targetEl
        if (observedTarget) resizeObserver.observe(observedTarget)
      }
      const targetKey = `${stepKey}:${shown.target}`
      if (resolved.targetEl && scrolledRef.current !== targetKey) {
        scrolledRef.current = targetKey
        onScrollTargetRef.current?.()
        resolved.targetEl.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      }
      const measured = measureSpotlightElement(dialogEl, resolved.targetEl)
      setSpot(prev => (prev?.key === stepKey && sameSpot(prev.value, measured) ? prev : { key: stepKey, value: measured }))
    }
    const schedule = () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      if (typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(sync)
      else sync()
    }
    const onMutate = (records) => {
      const layer = layerRef.current
      if (layer && Array.isArray(records) && records.every(record => layer.contains?.(record.target))) return
      schedule()
    }

    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(schedule)
      resizeObserver.observe(dialogEl)
    }
    sync()
    // Re-measure after dialog/page entrance transforms finish (SPRING_SHAPE + stagger).
    const settleTimer = setTimeout(sync, 580)
    window.addEventListener?.('resize', schedule)
    dialogEl.addEventListener?.('scroll', schedule, true)
    dialogEl.addEventListener?.('animationend', schedule, true)
    dialogEl.addEventListener?.('transitionend', schedule, true)
    let observer = null
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(onMutate)
      observer.observe(dialogEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] })
    }
    return () => {
      clearTimeout(settleTimer)
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      window.removeEventListener?.('resize', schedule)
      dialogEl.removeEventListener?.('scroll', schedule, true)
      dialogEl.removeEventListener?.('animationend', schedule, true)
      dialogEl.removeEventListener?.('transitionend', schedule, true)
      observer?.disconnect()
      resizeObserver?.disconnect()
    }
  }, [active, step, pageMounted, currentPage, dialogRef, tourKey, index, stepKey])

  const layout = computeCardLayout(activeSpot, cardSize.width, cardSize.height)
  const effectiveCardH = layout?.style?.maxHeight ? Math.min(cardSize.height, layout.style.maxHeight) : cardSize.height
  const dockCardTop = activeSpot && layout?.side === 'dock'
    ? (layout.style.top ?? (activeSpot.dialogH - EDGE - effectiveCardH))
    : null
  const dockAtBottom = dockCardTop !== null
    && (layout.style.bottom !== undefined || dockCardTop + effectiveCardH >= activeSpot.dialogH - EDGE - 2)
  const rawBottomReserve = active && activeSpot && dockAtBottom
    && activeSpot.top + activeSpot.height + GAP > dockCardTop
    ? Math.round(activeSpot.dialogH - dockCardTop + GAP)
    : 0
  // Latch the bottom scroll reserve per (step, target, dialog size) so scrolling the lower
  // rows above the docked coach card — or scrolling the spotlight transiently off-screen —
  // never drops paddingBottom back to 0 mid-scroll and bounces scrollTop.
  const lastDialogSizeRef = useRef('')
  if (!active || !pageMounted) {
    lastDialogSizeRef.current = ''
  } else if (activeSpot) {
    lastDialogSizeRef.current = `${activeSpot.dialogW}x${activeSpot.dialogH}`
  }
  const reserveKey = active && pageMounted && lastDialogSizeRef.current
    ? `${tourKey}:${index}:${resolvedStep?.step?.target ?? step?.target ?? ''}:${lastDialogSizeRef.current}:${cardSize.width}x${cardSize.height}`
    : ''
  const reserveLatchRef = useRef({ key: '', value: 0 })
  if (reserveLatchRef.current.key !== reserveKey) {
    reserveLatchRef.current = { key: reserveKey, value: rawBottomReserve }
  } else if (rawBottomReserve > reserveLatchRef.current.value) {
    reserveLatchRef.current = { key: reserveKey, value: rawBottomReserve }
  }
  const bottomReserve = reserveLatchRef.current.value

  // When a bottom-docked coach card (mobile or short desktop fallback) overlaps a tall
  // spotlight inside `.bt-settings-scroll`, reserve bottom scroll padding so lower rows can
  // scroll cleanly above the card and Tab focus-reveal respects the unobstructed height.
  // Cache the original baseline padding per scroll container so repeated resizes or step
  // transitions never compound paddingBottom or thrash layout.
  const reserveStyleRef = useRef(null)
  useLayoutEffect(() => {
    const restoreReserve = () => {
      const saved = reserveStyleRef.current
      if (!saved) return
      saved.el.style.paddingBottom = saved.prevPad
      saved.el.style.scrollPaddingBottom = saved.prevScrollPad
      reserveStyleRef.current = null
    }
    if (!active || !pageMounted || bottomReserve <= 0) {
      restoreReserve()
      return undefined
    }
    const dialogEl = dialogRef?.current ?? layerRef.current?.closest?.('.bt-settings')
    const targetEl = dialogEl ? resolveStep(dialogEl, step).targetEl : null
    const scrollBox = typeof targetEl?.closest === 'function' ? targetEl.closest('.bt-settings-scroll') : null
    if (!scrollBox?.style) {
      restoreReserve()
      return undefined
    }
    if (reserveStyleRef.current && reserveStyleRef.current.el !== scrollBox) {
      restoreReserve()
    }
    if (!reserveStyleRef.current) {
      const prevPad = scrollBox.style.paddingBottom
      const prevScrollPad = scrollBox.style.scrollPaddingBottom
      const basePad = parseFloat(scrollBox.ownerDocument?.defaultView?.getComputedStyle?.(scrollBox)?.paddingBottom ?? '0') || 0
      reserveStyleRef.current = { el: scrollBox, prevPad, prevScrollPad, basePad }
    }
    const { basePad } = reserveStyleRef.current
    const scrollPad = scrollBox.clientHeight > 48 ? Math.min(bottomReserve, scrollBox.clientHeight - 48) : bottomReserve
    scrollBox.style.paddingBottom = `${Math.round(basePad + bottomReserve)}px`
    scrollBox.style.scrollPaddingBottom = `${Math.round(scrollPad)}px`
    return undefined
  }, [active, pageMounted, bottomReserve, step, resolvedStep?.step?.target, resolvedStep?.targetEl, dialogRef])

  useLayoutEffect(() => () => {
    const saved = reserveStyleRef.current
    if (!saved) return
    saved.el.style.paddingBottom = saved.prevPad
    saved.el.style.scrollPaddingBottom = saved.prevScrollPad
    reserveStyleRef.current = null
  }, [])

  if (!active || !step) return null

  const shownStep = resolvedStep?.key === stepKey ? resolvedStep.step : step
  const narrowViewport = typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth <= 640
  const fallbackStyle = narrowViewport ? { left: 12, right: 12, bottom: 12, width: 'auto' } : { right: 20, bottom: 20 }
  const cardStyle = layout?.style ?? fallbackStyle
  const backdropStyle = activeSpot ? {
    clipPath: `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${activeSpot.left}px ${activeSpot.top}px, ${activeSpot.left}px ${activeSpot.top + activeSpot.height}px, ${activeSpot.left + activeSpot.width}px ${activeSpot.top + activeSpot.height}px, ${activeSpot.left + activeSpot.width}px ${activeSpot.top}px, ${activeSpot.left}px ${activeSpot.top}px, 0 0)`,
  } : undefined

  const points = Array.isArray(shownStep.points) ? shownStep.points : []
  const examples = Array.isArray(shownStep.examples) ? shownStep.examples : []

  return h(Dialog, {
    variant: 'coach',
    local: true,
    ariaModal: false,
    dismiss: 'none',
    escapePriority: ESCAPE_PRIORITY.TOUR,
    dialogRef: layerRef,
    label: t(shownStep.title),
    onClose: dismiss,
    className: 'bt-tour-layer',
    dataAttrs: { 'data-tour-mode': tour.mode, 'data-tour-step': shownStep.target },
  },
  h('div', {
    className: activeSpot ? 'bt-tour-backdrop' : 'bt-tour-backdrop bt-tour-backdrop-dim',
    style: backdropStyle,
    onMouseDown: event => event.stopPropagation(),
  }),
  activeSpot ? h('div', {
    className: 'bt-tour-spot',
    'data-shape': activeSpot.shape || undefined,
    'aria-hidden': true,
    style: { left: activeSpot.left, top: activeSpot.top, width: activeSpot.width, height: activeSpot.height },
  }) : null,
  h('div', {
    ref: cardRef,
    tabIndex: -1,
    className: 'bt-tour-card',
    style: cardStyle,
    onMouseDown: event => event.stopPropagation(),
  },
  h('div', { className: 'bt-tour-head' },
    h('div', { className: 'bt-tour-title' }, t(shownStep.title)),
    h('div', { className: 'bt-tour-head-end' },
      steps.length > 1 ? h('span', { className: 'bt-tour-count' }, `${index + 1} / ${steps.length}`) : null,
      h('button', { type: 'button', className: 'bt-tour-close', 'aria-label': t('Close'), title: t('Close'), onClick: dismiss }, h(CloseIcon)))),
  h('div', { key: stepKey, ref: bodyRef, className: 'bt-tour-body' },
    h('p', { className: 'bt-tour-cue' }, t(shownStep.cue)),
    points.length > 0 ? h('ul', { className: 'bt-tour-points' },
      points.map((point, i) => h('li', { key: i }, h('span', { className: 'bt-tour-bullet', 'aria-hidden': true }), h('span', null, t(point))))) : null,
    examples.length > 0 ? h('div', { className: 'bt-tour-examples', 'aria-label': t('Try typing') },
      examples.map((sample, i) => h('span', { key: i, className: 'bt-tour-example' }, `“${t(sample)}”`))) : null),
  steps.length > 1 ? h('div', {
    className: 'bt-tour-steps',
    role: 'group',
    'aria-label': t('Guide steps'),
    onKeyDown: (event) => {
      if (event.defaultPrevented || isImeComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return
      let nextIdx = -1
      if (event.key === 'ArrowRight') nextIdx = Math.min(steps.length - 1, index + 1)
      else if (event.key === 'ArrowLeft') nextIdx = Math.max(0, index - 1)
      else if (event.key === 'Home') nextIdx = 0
      else if (event.key === 'End') nextIdx = steps.length - 1
      if (nextIdx < 0) return
      event.preventDefault()
      event.stopPropagation()
      if (nextIdx !== index) goTo(nextIdx)
      dotRefs.current[nextIdx]?.focus?.({ preventScroll: true })
    },
  },
    steps.map((item, i) => {
      const dotTitle = i === index ? shownStep.title : item.title
      return h('button', {
        key: `${item.page ?? tour.mode}:${item.target}:${i}`,
        ref: (el) => { dotRefs.current[i] = el },
        type: 'button',
        tabIndex: i === index ? 0 : -1,
        className: 'bt-tour-dot',
        'data-state': i === index ? 'active' : i < index ? 'done' : 'todo',
        'aria-current': i === index ? 'step' : undefined,
        'aria-label': t('Step {current} of {total}: {title}', { current: i + 1, total: steps.length, title: t(dotTitle) }),
        title: t(dotTitle),
        onClick: () => goTo(i),
      }, h('span', { className: 'bt-tour-dot-pill', 'aria-hidden': true }))
    })) : null,
  h('div', { className: 'bt-tour-foot' },
    h('button', { type: 'button', className: 'bt-tour-skip', onClick: dismiss }, t('Skip')),
    h('div', { className: 'bt-tour-nav' },
      index > 0 ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: prev }, t('Back')) : null,
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: next }, isLast ? t('Done') : t('Next'))))))
}

export const SETTINGS_TOUR_CSS = `
.bt-tour-card{position:absolute;width:368px;max-width:calc(100% - 24px);max-height:calc(100% - 24px);padding:14px 16px 12px;border-radius:16px;border:0;background:var(--bt-tour-card-bg);box-shadow:var(--bt-tour-card-shadow);color:var(--bt-ink);pointer-events:auto;box-sizing:border-box;display:flex;flex-direction:column;gap:8px;outline:none;transition:${spring(SPRING_SLIDE, 'left')},${spring(SPRING_SLIDE, 'top')};animation:bt-q-in ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing},bt-veil-in .18s ease-out}
.bt-tour-head{flex:none;display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:24px}
.bt-tour-title{min-width:0;font-size:14px;line-height:20px;font-weight:600;color:var(--bt-ink);letter-spacing:-.01em}
.bt-tour-head-end{flex:none;display:flex;align-items:center;gap:4px}
.bt-tour-count{flex:none;font-size:12px;line-height:16px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--bt-ink-3);padding-right:2px}
.bt-tour-close{width:24px;height:24px;margin-right:-4px;border:0;border-radius:50%;corner-shape:round;background:none;color:var(--bt-ink-3);display:inline-flex;align-items:center;justify-content:center;padding:0;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-tour-close:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-tour-close:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-tour-close svg{width:14px;height:14px}
.bt-tour-body{display:flex;flex-direction:column;gap:8px;min-height:0;overflow-y:auto;scrollbar-width:thin;animation:bt-tour-step-in .16s ease-out}
.bt-tour-body[data-fade=top]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 14px);mask-image:linear-gradient(to bottom,transparent,#000 14px)}
.bt-tour-body[data-fade=bottom]{-webkit-mask-image:linear-gradient(to top,transparent,#000 14px);mask-image:linear-gradient(to top,transparent,#000 14px)}
.bt-tour-body[data-fade=both]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 14px,#000 calc(100% - 14px),transparent);mask-image:linear-gradient(to bottom,transparent,#000 14px,#000 calc(100% - 14px),transparent)}
@keyframes bt-tour-step-in{from{opacity:0;translate:0 4px}to{opacity:1;translate:0 0}}
.bt-tour-cue{margin:0;font-size:13px;line-height:19px;color:var(--bt-ink-2);text-wrap:pretty}
.bt-tour-points{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:5px}
.bt-tour-points li{display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:18px;color:var(--bt-ink);text-wrap:pretty}
.bt-tour-bullet{flex:none;width:4px;height:4px;margin-top:7px;border-radius:50%;background:var(--bt-ink-3)}
.bt-tour-examples{display:flex;flex-wrap:wrap;gap:6px;padding-top:1px}
.bt-tour-example{display:inline-flex;align-items:center;padding:2px 8px;border-radius:6px;background:var(--bt-hover);color:var(--bt-ink-2);font-size:11px;line-height:16px}
.bt-tour-steps{flex:none;display:flex;align-items:center;gap:2px;margin:-2px 0 -4px -3px}
.bt-tour-dot{height:22px;min-width:12px;padding:0 3px;border:0;border-radius:8px;background:none;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
.bt-tour-dot:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-tour-dot-pill{display:block;height:4px;width:5px;border-radius:999px;background:var(--bt-line-2);transition:${spring(SPRING_SLIDE, 'width')},background-color .16s ease}
.bt-tour-dot:hover .bt-tour-dot-pill{background:var(--bt-ink-3)}
.bt-tour-dot[data-state=done] .bt-tour-dot-pill{background:color-mix(in srgb,var(--bt-accent) 42%,transparent)}
.bt-tour-dot[data-state=active] .bt-tour-dot-pill{width:18px;background:var(--bt-accent)}
.bt-tour-foot{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:2px}
.bt-tour-skip{height:28px;border:0;background:none;padding:0 8px;margin-left:-8px;border-radius:8px;color:var(--bt-ink-3);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-tour-skip:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-tour-skip:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-tour-nav{display:flex;align-items:center;gap:6px}
.bt-tour-nav .bt-soft-sm{height:28px;padding:0 13px;font-size:12px;font-weight:500;transition:background-color .12s ease,color .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-tour-nav .bt-send{height:28px;padding:0 14px;font-size:12px;font-weight:500}
@media (max-width:640px){.bt-tour-card{width:auto;max-width:calc(100% - 24px);padding:14px 16px 12px}}
@media (prefers-reduced-motion:reduce){.bt-tour-card,.bt-tour-body,.bt-tour-dot-pill{animation:none;transition:none}}
body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-tour-card,body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-tour-body,body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-tour-dot-pill{animation:none;transition:none}
`
