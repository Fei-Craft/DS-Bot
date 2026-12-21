# Token 效率优化：自动延迟 MCP 工具披露、窗口冻结与浏览器感知批处理

- 日期：2026-12-21
- 代码：`ds-bot/src/host/tool-search.js`、`ds-bot/src/host/capabilities.js`、`ds-bot/src/host/browser-plugins.js`、`ds-bot/src/host/browser/session.js`

## 背景与目标

长会话多步 Agent 循环中的 Token 账单由三项叠加决定：每轮重复发送的静态前缀（系统提示词 + 工具声明）、前缀中途变动造成的 KV 缓存击穿（uncached 重算惩罚），以及中间工具输出与高频单步往返带来的平方级历史增长。

在完全遵守「不改 DSH、只用公开插件 API」的前提下，本设计将三项通用且零破坏性的优化落地到 DS Bot 宿主层：

1. **自动延迟 MCP 扩展工具披露（`tool-search.js`）**
2. **Compaction-Window 目录冻结 + 尾部增量通知 + 目录预算（`capabilities.js`）**
3. **内置 Bot Browser 开放 `browser_exec` 批处理 + 紧凑 ARIA 快照（`browser-plugins.js`、`browser/session.js`）**

## 已定行为

### 1. 自动 MCP 工具延迟披露（`tool-search.js`）

- **触发条件**：仅针对非本地 CLI、且未启用 `codeMode` 的 Bot 会话。核心文件、Shell、团队、浏览器与包管理工具始终保持内联；仅对 `mcp__*` 扩展工具评估预算。当 `mcp__*` 工具数量超过 `64` 或估算 Schema Token 超过 `min(27_500, floor(window * 0.15))` 时，自动进入延迟披露模式（可通过 `config.toolSearch` 调整或关闭）。
- **零开销常态**：未超过阈值的会话不注入目录，且从 `assembled.tools` / `options.tools` 中过滤 `tool_search` 与 `mcp_invoke`，保持 0 额外工具噪声。
- **窗口级冻结（Window Freeze）**：在单个 Compaction Window（同一 `contextRuntime.epochOf(sessionId)`）内，按 MCP Server 分组的目录（`deferred-mcp-tools`，预算 ≤ 2,000 token，每个 server 要么全量列出工具名、要么折成单行工具数，绝不展示残缺列表）和工具数组保持字节级冻结。窗口中途 MCP 增删不改前缀，而是更新内存索引并通过 `agent/pre-step` 在消息尾部追加一次轻量变更通知；下一次压缩或换段（`epoch` 推进 / `compaction/summary`）时自动解冻重建。
- **客户端检索与安全调用**：
  - `tool_search`：支持英文词元（含 camelCase / snake_case 拆分）、精确名称置顶、CJK 单字+二元分词的 BM25 检索，以及按 `server` 分页列出；返回的 Schema 留在对话工具结果中，不修改工具声明数组。
  - `mcp_invoke`：仅允许调用当前会话可见的 `mcp__*` 工具，调用前执行无损往返参数类型修复（如数字字符串转数字并保护超过 53 位安全整数的 ID、布尔字符串转布尔、JSON 字符串与单键数组包装解包），执行完全走 DSH `ToolExecutionPipeline`（权限审批、隐私与密钥脱敏、MCP 调用审计零绕过）。

### 2. Feature Packs 目录按窗口冻结与预算封顶（`capabilities.js`）

- 会话在首轮提交 `system/message` 之前（无缓存前缀）仍按旧逻辑在轮界刷新；一旦 node-0 系统提示词已提交，在同一 Compaction Window（`epoch`）内保持 `feature-packs` 段落字节级冻结，不再在 `turn/start` 或 `turn/end` 原地删除重写。
- 窗口中途 `bot.packs` 或能力描述变化时，通过 `agent/pre-step` 在消息尾部一次性追加增量变更通知；下一次压缩或换段时刷新冻结基线。
- 目录总估算 Token 受 `featurePacksCatalogBudgetTokens`（默认 3,000）约束：超预算时优先折叠最长描述并保留全部包名，提示模型可通过 `list_capabilities` 查完整说明，绝不静默隐藏任何功能包。

### 3. Bot Browser 批处理与紧凑快照（`browser-plugins.js`、`browser/session.js`）

- 内置 `builtin:bot-browser` 在保留 12 个单步 ARIA ref 工具的同时，一并开放经 QuickJS WASM 沙箱与 Node `--permission` 隔离的 `browser_exec` 批量脚本工具，复用同一套 `session` 写审批、付款拦截与交接门禁，让搜索/翻页/批量提取在单轮内完成。
- 增强 `compactAriaSnapshot`：跨多子节点内联直接 `- /url:` 为 `-> <href>`（严守子树边界不跨层级误吸）、移除与父链接标签完全重复的无 ref 子文本、折叠空壳 `presentation`/`none`/`group` 容器，并对超长 `data:` URI 做紧凑截断防止内联 base64 撑爆快照。

## 暂不改动（待维护者拍板）

- `steward.js` 的默认 `checkRatio: 0.8` 与大窗口默认工作台软上限（例如 1M 模型默认 400k `checkTokens`）涉及 `2026-10-09-context-and-memory.md` 已定案契约，本变更不擅自改动默认值。
- `codeMode` 全局默认启用仍按 `VERSIONS.md` 待维护者评估拍板。
- Computer Use（`cua`）的批量动作与语义 Diff 属于上游 DSH `dsh-cua` 范畴，遵守不补丁 DSH 硬规则，不在 DS Bot 侧绕行实现。
