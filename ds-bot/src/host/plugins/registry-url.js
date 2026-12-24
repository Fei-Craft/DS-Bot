// Default plugin registry URL and offline fallback snapshot for DS Bot's plugin panel.
// The URL can be overridden via DS_BOT_PLUGIN_REGISTRY for self-hosted registries or testing.

export const DEFAULT_PLUGIN_REGISTRY_URL = 'https://raw.githubusercontent.com/Fei-Craft/ds-bot-plugins/main/registry.json'

export function defaultRegistryUrl(env = process.env) {
  const override = String(env?.DS_BOT_PLUGIN_REGISTRY ?? '').trim()
  return override || DEFAULT_PLUGIN_REGISTRY_URL
}

// Offline snapshot of curated non-browser Bot plugins from Fei-Craft/ds-bot-plugins
// used when offline or before the official registry has been fetched. Built-in Bot
// Browser ships out of the box, so no external Playwright/CDP MCP browser presets
// are bundled by default.
export const BUNDLED_PLUGIN_CATALOG = Object.freeze([
  Object.freeze({
    id: 'dsh:ds-bot-plugin-pomodoro-timer',
    name: 'Pomodoro Sit Timer',
    description: 'Sidebar app that times one work segment at a time and chimes when it ends, with completed-segment and focus-time stats and a 1-180 minute length.',
    author: '1602WinXP (original); DS Bot sidebar adaptation',
    version: '0.1.0',
    category: 'productivity',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: true,
    verified: false,
    tags: ['pomodoro', 'timer', 'focus', 'sidebar'],
    toolPrefixes: [],
    install: {
      packageName: 'ds-bot-plugin-pomodoro-timer',
      spec: 'github:Fei-Craft/ds-bot-plugins#24c91c20ab7c5b2f0c35987f6d6a9011ca73ac0e&path:plugins/pomodoro-timer',
    },
    repository: 'https://github.com/Fei-Craft/ds-bot-plugins',
    locales: {
      zh: {
        name: '番茄钟 · 久坐提醒',
        description: '侧边栏应用：一次只计一个工作段，走完响铃提醒，并统计完成段数与累计专注时长，段长 1–180 分钟。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:ds-bot-plugin-timezone-guard',
    name: 'Timezone Guard',
    description: 'Sidebar app that answers whether now is a reasonable time to message someone in another city: one verdict from their local time, both clocks, a 24-hour day strip and a searchable city picker.',
    author: 'FineCat (original); DS Bot sidebar adaptation',
    version: '0.1.0',
    category: 'productivity',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: true,
    verified: false,
    tags: ['timezone', 'clock', 'sidebar', 'productivity'],
    toolPrefixes: [],
    install: {
      packageName: 'ds-bot-plugin-timezone-guard',
      spec: 'github:Fei-Craft/ds-bot-plugins#5af1d93f75baa0f6c5850d2fcce00c7731a5994f&path:plugins/timezone-guard',
    },
    repository: 'https://github.com/Fei-Craft/ds-bot-plugins',
    locales: {
      zh: {
        name: '时差保安',
        description: '侧边栏应用：按对方城市的当地时间给出「现在该不该开口」的结论，配双时钟、24 格昼夜条和可搜索的城市选择。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:dsbot-starboard',
    name: 'Starboard',
    description: 'A live DS Bot collaboration board for DeepSeek Harness: active tasks, private delegations, waiting relationships, and native Bot avatars.',
    author: 'HEKI111',
    version: '0.2.4',
    category: 'productivity',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['ds-bot', 'dsbot', 'dsh-plugin', 'collaboration', 'dashboard', 'starboard'],
    toolPrefixes: [],
    install: {
      packageName: 'dsbot-starboard',
      spec: 'dsbot-starboard@0.2.4',
    },
    homepage: 'https://github.com/HEKI111/dsbot-starboard',
    repository: 'https://github.com/HEKI111/dsbot-starboard',
    locales: {
      zh: {
        name: 'Starboard',
        description: 'DS Bot 实时协作星图：展示活跃任务、私聊委派、等待关系和原生 Bot 形象。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:ds-headbot',
    name: 'DS Headbot',
    description: 'Multi-team manager for DeepSeek Harness and DS Bot: run and manage multiple independent DSH + DS Bot instances with audited team communication and Feishu support.',
    author: 'idaydayup2023',
    version: '0.4.33',
    category: 'productivity',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['ds-bot', 'dsbot', 'dsh-plugin', 'multi-team', 'manager', 'feishu'],
    toolPrefixes: [],
    install: {
      packageName: 'ds-headbot',
      spec: 'github:idaydayup2023/ds-headbot#71dea84e40ecac69d0891d91700b39528ed9083d',
    },
    homepage: 'https://github.com/idaydayup2023/ds-headbot',
    repository: 'https://github.com/idaydayup2023/ds-headbot',
    locales: {
      zh: {
        name: 'DS Headbot',
        description: '基于同一 DSH 环境管理多个并行 DS Bot 团队实例的上层管理插件，支持跨团队审计通信与飞书接入。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:dsh-enhance',
    name: 'DSH Enhance',
    description: 'Markdown themes, select-text annotations with pins, file and link context menus, and dual-app UI enhancements for DeepSeek Harness and DS Bot.',
    author: 'laughmaker',
    version: '0.4.3',
    category: 'productivity',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['ds-bot', 'dsh-plugin', 'markdown', 'annotation', 'ui', 'sidebar'],
    toolPrefixes: [],
    install: {
      packageName: 'dsh-enhance',
      spec: 'dsh-enhance@0.4.3',
    },
    homepage: 'https://github.com/laughmaker/dsh-enhance',
    repository: 'https://github.com/laughmaker/dsh-enhance',
    locales: {
      zh: {
        name: 'DSH Enhance',
        description: '为 DeepSeek Harness 与 DS Bot 提供 Markdown 排版主题、划词批注、文件与链接菜单及双端界面增强。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:dsh-reflex',
    name: 'DSH Reflex',
    description: 'Layered reflex arc for DS Bot: low-cost L0 fact collection and L1 local decision scoring that wakes L2 Bots only when attention is needed.',
    author: 'onesmash',
    version: '0.12.0',
    category: 'tools',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['ds-bot', 'dsh-plugin', 'reflex', 'watchdog', 'event-driven', 'wake'],
    toolPrefixes: [],
    install: {
      packageName: 'dsh-reflex',
      spec: 'dsh-reflex@0.12.0',
    },
    homepage: 'https://github.com/onesmash/dsh-reflex',
    repository: 'https://github.com/onesmash/dsh-reflex',
    locales: {
      zh: {
        name: 'DSH Reflex',
        description: '为 DS Bot 增加三层反射弧：低开销 L0 事实采集与 L1 本地决策打分，仅在值得关注时唤醒 L2 Bot。',
      },
    },
  }),
  Object.freeze({
    id: 'dsh:dsbot-channel',
    name: 'DSBot Channel',
    description: 'Message gateway plugin for DS Bot that bridges events from external platforms into a Bot and routes replies back to the source conversation.',
    author: 'zerodegress',
    version: '0.7.1',
    category: 'tools',
    slot: null,
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    featured: false,
    verified: false,
    tags: ['ds-bot', 'dsbot', 'dsh-plugin', 'channel', 'gateway', 'messaging'],
    toolPrefixes: [],
    install: {
      packageName: 'dsbot-channel',
      spec: 'dsbot-channel@0.7.1',
    },
    homepage: 'https://github.com/zerodegress/dsbot-channel',
    repository: 'https://github.com/zerodegress/dsbot-channel',
    locales: {
      zh: {
        name: 'DSBot Channel',
        description: 'DS Bot 消息网关插件：将多外部平台消息事件接入 Bot，并将回复精准路由回原会话。',
      },
    },
  }),
])
