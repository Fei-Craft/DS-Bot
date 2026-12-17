# DSH 0.3.0-rc.2 适配与演进方案（纯兼容 vs 新功能结构化分层）

> 基准基线：`origin/dev`（当前锁 `0.2.2-rc.5`）→ 目标引擎 DeepSeek Harness `0.3.0-rc.2`（累计涵盖 `0.2.3-alpha.1` ~ `0.3.0-rc.2` 共 80 篇官方升级指南与 12 个候选版本变更）。
> 协作分工：基础依赖升版与核心 API 迁移由合作者 PR `#3955` 承接；本方案严格将剩余工作拆为两类独立 PR：
> 1. **纯兼容 PR（Track A：`fix/dsh-030-rc2-compat`）**：双版本兼容（`0.2.2-rc.5` + `0.3.0-rc.2`），零新增 UI 落点，修齐 `#3955` 未覆盖的真实断层与 `#3890`；
> 2. **结构化新功能 PR（Track B：`feat/dsh-030-rc2-features`，Draft + `needs-product-ok`）**：只把高价值 DSH 0.3.0 能力落入 DS Bot 既有唯一交互载体，零新增输入框 Dock、零第二种卡片壳。

---

## 一、前端结构化统一硬原则（不违背 `docs/design/ui-standard.md`）

DSH 0.3.0 引入了大量面向 DSH 独立 Web 壳的新 UI（会话状态面板、PR 审阅页、独立连接器/IM 插件、侧栏对话插件、时间线插件等）。DS Bot 作为 **Bot-first 多智能体团队产品**，适配新功能必须遵守四条结构红线：

1. **对话区一切框都走 `DeepView` / `DeepViewRow`**（`ds-bot/src/client/ui/deep-view.js`），待处理卡留在对话尾 `RequestTail` + `IntoTranscript`，不造第二种卡片壳。
2. **状态 / 进度 / 通知统一进灵动岛 `DynamicIsland`**（`ui/island.js`），短结果反馈走岛下 toast（`actions.notice`），**绝不照搬 DSH 的底部会话状态栏或输入框上方新 Dock**。
3. **输入框上方不加第三个挂载项**（封闭白名单 `composer-slot-allowlist.json` 零扩张、`ui-architecture-debt.json` 零增长）。
4. **DS Bot 已有原生产品能力的领域不重复叠壳**（侧栏对话、多平台 IM、连接器、已读未读、远程配对、待答问题暂存恢复均保持 DS Bot 原生主体验，仅复用底层引擎能力）。

---

## 二、分层清单 1：纯兼容项（Track A，PR `#3985`，零新增 UI 落点）

与合作者基础升版 PR `#3955`（lockfile / `parseEntryYaml` / `CodeModeRegistry` / `dsh-tool-document` / `dsh-host-authentication-token`）互补且零架构债务扩张（`composer-slot-allowlist.json` 与 `ui-architecture-debt.json` 零改动）：

| 领域 | DSH 0.3.0-rc.2 破坏性变更 | 未适配后果 | Track A 纯兼容做法（双兼容 0.2.2 + 0.3.0） |
|---|---|---|---|
| **Computer Use（含 #3890）** | ① 移除 `experimental-` 前缀改名 `dsh-cua-macos` / `dsh-cua-windows`；② profile 内置 `cua.patch.yml` 自动挂载 `dsh-cua`；③ 省略 `blockSystemInput` 默认拦截显式系统输入；④ 同意问题 ID `cua-mouse-control` → `cua-system-input`；⑤ `useSystemPointer` 统一为全方法 `useSystemInput`；⑥ 非 PTC Agent 暴露 `cua_run_code`；⑦ 新增 `getActionSchema` / `toggleMouse`（`up` 支持 `followsPress` 省略 `useSystemInput`）与 `cuaPrograms.releaseInputs`；⑧ `APP_ACCESS_DENIED` 报错文案变更与 `SYSTEM_INPUT_DENIED` 错误码；⑨ Windows `getApp` 返回 AUMID / `executablePath` / `attributes` | ① 所有 Bot 报 `occupied` 无法操控电脑（#3890）；② 显式系统键鼠弹窗挂死或被静默拦截；③ `off` 级 Bot 未屏蔽 `cua_run_code`；④ `useSystemInput: true` 绕过 `foreground` 门控；⑤ 接管/降级/停止时按键卡死按住；⑥ 用户拒绝授权被误计为连续工具失败触发失控暂停；⑦ 关闭 Bot 电脑控制误伤普通 DSH 会话 | ① `providerName === 'dsh-cua'` 时共享复用（`shared: true, mountedByUs: false`），普通 DSH 会话保持 `leave` 且全局清理跳过普通会话，提供方卸载后 fail-closed 刷新状态；② 优先探测新旧包名与 `mac-helper` 路径，0.3.0 包显式传 `{ agentPreset: false, blockSystemInput: false }`；③ 双拦截 `cua-system-input` + `cua-mouse-control`，匹配 0.2.2/0.3.0 两版 `APP_ACCESS_DENIED` 文案与 `SYSTEM_INPUT_DENIED`；④ `catalog.js` 全方法识别 `useSystemInput`/`useSystemPointer` 为 `foreground` 并纳管 `cua_run_code`/`getActionSchema`/`toggleMouse`；⑤ 接管、回合结束、停止（`stopBot` 等待释放）与 `foreground`/`full` → `background` 降级均释放按住键（优先 `cuaPrograms.releaseInputs`，自挂路径按 LIFO 回放 `up` 并保留失败项供重试）；⑥ Windows AUMID / `executablePath` 纳入敏感应用防护与 `systemInputConfiguration()` 读取 |
| **系统提示词工具装配（`system-prompt` + `tools`）** | ① `dsh-system-prompt@0.3.0-rc.2` 保持 `tools` 由 provider 持有并忽略 `system-prompt/assemble` 对 `tools` 的修改；② `dsh-tools@0.3.0-rc.2` 移除 `definitions(scope, toolSet)`，`systemPrompt.tools` 改读 `context.toolStep`（否则调用 `getAll(scope)`）；③ `ToolDefinition` 新增 `.origin` 包装链；④ PTC 根下 `tools.get`/`getAll` 仅暴露 `run_code`，底层绑定需走 `tools.registrations.{get,getAll}(agent)` | ① 嵌套 `tools/change` 与 agent-scoped MCP 能力碰撞时，已禁用的连接器工具重新泄漏进 `assembled.tools`；② `dsh-tools-compat` 引用比较失效；③ 定时脚本与原始 `cua` 工具回退查找在 PTC 根下返回空 | ① `tools.js` 的 `ds_bot_connector_scope` 扩展为双兼容 `0.2.2 toolSet` 与 `0.3.0 toolStep`（零过滤时保留原 `ToolStep` 身份不破坏 PTC `stepBindings` WeakMap，按单次装配 entry 令牌微任务还原且原型链只读属性安全）；② `dsh-tools-compat.js` 沿 `.origin` 解包比对（8 层防环）；③ `script-schedules.js` 仅在确认 PTC 根生效时经作用域 `tools.registrations` 展开工具 |
| **Office 单技能遮蔽** | `dsh-skill-office@0.3.0-rc.2` 将原 4 个分拆技能合并为单个 rank 600 `office` 技能并附带 `## Python environment` 引导 | DS Bot 原 rank 550 路由在 0.3.0 上以更高优先级遮蔽官方 `office` 技能，导致丢失内置 `pypdf` Python 环境引导 | `office-skills.js` 探测 `dsh-skill-office` 单技能布局（支持软链 CLI `argv[1]`、`realpathSync`、目录 `argv[1]` 与 `@deepseek-ai/dsh-llm` 兜底根），命中时将 DS Bot 路由降至 rank 650 让位 |
| **语音输入 / DeepSeek ASR** | ① `voice-input-bundle` 内置 `dsh-speech-to-text-deepseek` 注册 `deepseek-asr`（支持账号 + API Key）；② 未配置时 `preparation.phase` 返回 `'unavailable'`；③ `catalog.selection` 新增 `mode: 'auto' \| 'explicit'`，且 RPC 信封统一 `{ ok, value }` | ① `deepseek-services.js` 重复注册 `deepseek-asr` 抛错；② 语音界面在 `'unavailable'` 无限转圈；③ 关闭 DeepSeek ASR 后上游仍被静默调用或本地就绪识别器在 `auto` 模式下被误拒；④ `transcribeWave` 透传多余 `mode` 字段 | ① `deepseek-services.js` 采用上游 `deepseek-asr`（`source: 'upstream'`）并同步账号就绪态；② `speech.js` 终结 `'unavailable'` 轮询、严格省略 `mode`、区分 `auto`（回退可用本地识别器）与显式 `deepseek-asr`（fail-closed 拒绝）；③ `channel.js` 严格按布尔 `ok` 解包信封并在宿主侧双层拦截禁用的 `deepseek-asr` |
| **会话恢复、错误码与模型配置** | ① 新增 `sessionAutoResume` 自动恢复服务（`decide()` 忽略 `queued` 并重推 view）；② HTTP 413 改为 `CONTEXT_WINDOW_EXCEEDED`，`IMAGE_REQUEST_TOO_LARGE` 独立，损坏日志细分为 `SESSION_DATA_CORRUPT`；③ 反馈错误码扩充为 `session/not-found` / `session/agent-busy` / `session/writer-held` / `gateway/internal`；④ Gemini `pi-ai` 0.3.0 解锁 `xhigh` 思考档位，DeepSeek `imageMaxBytes` 迁至 `imageTargetBytes`；⑤ `sessionProjectionCache.cachedSnapshot` 迁至 `sessionProjections.getProjectionsFromCache`；⑥ `observeSession` 替换部分快照监听；⑦ Qwen Token Plan 切多 key 端点 | ① 团队会话被 `sessionAutoResume` 重复接管或在 `queued` 状态微任务自旋；② 413/大图错判为过载重试；③ IM 损坏门禁放行或反馈报错缺失本地化；④ 0.3.0 自定义/预设 Gemini 隐藏 `xhigh` 档位；⑤ 冷会话缓存退化全量扫盘 | ① `resume.js` 监听 `sessionAutoResume` 仅 dismiss `awaiting-decision`/`resumed`/`failed` 团队会话（跳过 `queued` 与普通会话）；② `overload.js` 归类 413 且排除 `IMAGE_REQUEST_TOO_LARGE`，`session-log-repair.js` 仅纳入 `SESSION_DATA_CORRUPT` 保持查询层 fail-closed；③ `message-feedback.js` + `classic-feedback-state.js` 统一处理 4 类错误码并补齐 7 语翻译；④ `providers.js` / `providers-page.js` 基于 `pi-ai` schema 动态暴露 Gemini `xhigh` 并迁移 `imageTargetBytes`；⑤ `models.js`/`usage.js` 优先 `getProjectionsFromCache` 回退 `cachedSnapshot`；⑥ `classic-session.js`/`parts.js` 支持 `foldSurface` + `observeSession` 回退；⑦ `web-search.js` 兼容 Qwen Token Plan 端点 |
| **桌面端插件桥接、Vite、Bundle 与 DOM** | ① `dsh-client-ui-primitives` 与 `dsh-client-ui-slots` 浏览器入口迁至 `/client` IIFE（`__ModuleLoader__.load`），动态拆出 `./client.<lang>.js`（含传递 `deps` 如 `client.ruby.js -> ./client.c.js`）与 KaTeX `.woff2` 字体；② `GlobalStandardProps` 必带 `useTheme`/`useMediaQuery`/`useMobile`/`useDocumentPortal`/`useDocumentViewport`/`useResource`；③ `uiResponsive` 与点号服务 `uiSession.sessionStatus` / `uiSession.pendingInteractions`；④ list slot 项包裹 `[data-slot-item]`，`pendingInteraction` 拆至 `uiSession.pendingInteractions`；⑤ 移除旧 bundle（`dsh-cua-bundle`/`dsh-client-ui-rewind` 等）；⑥ 移除 `ops.hooks.theme` | ① 桌面端构建解析到空入口或运行时 404 请求代码高亮 chunk 与 KaTeX 字体；② 并发加载插件覆写 `__ModuleLoader__` 或 `invalidate()` 后样式表归零；③ 0.2.2 升级用户 profile 误删仍在用的 bundle；④ 插件态 `PluginTail`/通知看不到待答卡，`styles-dsh.js` 直接子代选择器失效 | ① `app/vite.config.js` 优先解析 `/client` 并由 `app/engine/ui-plugins.js` 在 `/api/ui-plugins/files/<encodedPkg>/...` 受限提供内置种子 `lib/` 的 `.js`/`.woff2`（屏蔽 `.map` 与路径穿越）；② `dsh-client-bridge.js` 实现共享 `__ModuleLoader__` 调度器、传递 `require.async` `deps`、Node/SSR 兜底、`invalidate()` 后自动重挂 `meta().stylesheets`、`uiSession.*` 与 `uiResponsive`；③ `slots.js` 补全全部标准 Hook（`useMobile` 响应式）并经 `SlotComponent` 注入；④ `profile.mjs` 按已安装探测条件退役旧 bundle（与 `ds-bot-doctor.mjs` 对齐含 `rewind`）；⑤ `host-service.js` 合并双源 `pendingInteractions`；⑥ `styles-dsh.js` 改为双兼容 flat + `[data-slot-item]`（无嵌套 `:has()`），`model-menu.js` 兼容缺省 `ops.hooks.theme` |

### 2.1 合作者基础升版 PR `#3955` 待同步清单与推荐合并顺序

合作者 PR `#3955`（`chore/dsh-0.3.0-rc.2`）负责最终依赖与 lockfile 切换，合并前建议补齐以下 7 项实测断层：

1. **`ctx.tools.setHosts` 签名变更**：`0.3.0-rc.2` 中 `setHosts(registry)` 接收单一 `ToolRegistry` 而非列表；
2. **`code-mode.js` 兼容层**：对齐 `.origin` 包装定义与 `tools/post-execute` 契约；
3. **`ds-bot/bin/ds-bot-cli.mjs`**：适配 `cordis@4.2.0` 启动与清理行为；
4. **`app/electron-builder.yml` 打包配置**：纳入 `@deepseek-ai/dsh-cua-windows` 新包名资源解包规则；
5. **CI `ubuntu-latest · Node 22`**：`0.3.0-rc.2` 引擎 `engines.node` 要求已升至 Node 24，需调整/停用 Node 22 job；
6. **`agent-preset-registry` 依赖覆写**：核对锁文件与插件加载覆盖项；
7. **Electron 内置 Node 版本**：当前桌面端 Electron 内置 Node `24.22.2` 低于部分 `0.3.0-rc.2` 包声明的 `>=24.22.3`，升版打包前需同步确认 Electron 版本或 `engines` 校验。

**推荐合并顺序**：先合 Track A 纯兼容 PR `#3985`（双版本 100% 绿灯，零破坏 0.2.2） → 合作者将 PR `#3955` rebase 至最新 `dev` 并去掉与 `#3985` 重叠的硬切补丁 → Track B 新功能 PR `#3992` 经产品验收后再合入 `dev`。

---

## 三、分层清单 2：引擎底层自动获益项（无需前端改动）

以下 DSH 0.3.0-rc.2 能力随 `#3955` 升级底层依赖即可自动生效，保持零额外 UI 负担：

- **Node PTC 持久化变量 & `inspect(...)`**（移除 Python PTC，统一 Node PTC 跨调用保活与超限截断）
- **DeepSeek Auth 统一授权（`ctx.deepseekAuth`）**：账号与 API Key 路由统一，多图并发上传/限流重试、`pi-ai` 图片尺寸与 token 自动缩放
- **文档与 Office 工具（`dsh-tool-document` + 内置 `pypdf`）**：支持 `document_render` / `document_convert` / `document_recalculate`
- **`web_fetch` 可读错误诊断**、**Anthropic thinking 签名保活**、**无效工具参数自动重试**、**`/compact` 切模型摘要回退**
- **Worktree 隔离写边界（`enter_worktree` / `exit_worktree`）** 与 **MCP 工具按需加载模式**
- **`dsh-session-store` 可选 SQLite 会话后端**（默认仍保持 JSONL）

---

## 四、分层清单 3：新功能结构化落点规划

### 4.1 本次首批落地（Track B：`feat/dsh-030-rc2-features`）

全部落入 DS Bot 既有唯一载体，无新增界面区域或平行组件：

| DSH 0.3.0-rc.2 新能力 | DS Bot 对应落点（唯一载体） | 结构统一说明 |
|---|---|---|
| **空白输入框 `↑`/`↓` 召回本会话已发送消息** | `app/ui/src/composer-history.js` + `ComposerArea`（现有输入框键盘流） | 零新 DOM；仅空白输入框按 `↑` 进入召回，`↑`/`↓` 浏览，编辑即退回普通输入态，绝不覆盖正在编辑的输入内容；支持 Bot 私聊、群聊与经典会话 |
| **会话详情与菜单一键复制会话 ID** | `DetailsDrawer` 既有 `.bt-kv` 信息区（Bot/群 `ConversationIdRow`）+ 经典 `AgentMenu` + Bot/群 `ContextMenu` 剪贴板回退与 `actions.notice` 灵动岛 toast | 零新增挂载点或 Dock；不改 `PanelMenu`（保持纯 `New tab`）；复用 `.bt-kv`/`.bt-soft-sm`、`Copy conversation ID` 8 语翻译与 `writeClipboard` 局域网 HTTP 兼容回退 |
| **压缩记录摘要结构化展示与一键复制** | `CompactionRow`（`app/ui/src/session-rare-rows.js`，现有 `DeepView` 载体） | 升级现有 `DeepView` 展开体：从纯文本 `div` 升级为带标题、一键复制按钮与 `MarkdownText` 排版的标准 `DeepView`，零新卡片壳 |
| **DSH 0.3.0 新工具行统一展示（`cua_run_code` / `cordis_inspect` / `getActionSchema` / `toggleMouse`）** | `app/ui/src/builtin-tool-views.js` + `browser-computer-tool-views.js`（现有 `ToolCardShell` / `DeepViewRow`） | 折叠显示脚本首行摘要与耗时，展开看代码与输出，完全复用 `DeepViewRow` |
| **斜杠命令 `/` 模糊子序列匹配（如 `/cpt` → `/compact`）** | `app/ui/src/composer-menus.js`（现有 `/` 菜单） | 纯匹配与排序算法增强（前缀 > 子串 > 子序列），零新 UI |

### 4.2 后续分批评估与载体映射（不塞入本 PR）

| DSH 0.3.0-rc.2 新能力 | 推荐产品策略 | 若后续要做，唯一合法载体 |
|---|---|---|
| **回复朗读按钮（`text-to-speech-deepseek`）** | 已有 `#2683` 且社区贡献者 `@CaoYuhaoCarl` 已认领；暂不在本 PR 撞车 | 复用消息悬停操作栏 + `Settings → DeepSeek Services` 已有 TTS 音色配置 |
| **工作区「归档所有会话」** | 仅经典 Agent 模式相关（Bot 模式无单 Bot 会话归档概念） | 复用经典侧栏工作区右键 `ContextMenu`（加二次确认），不进 Bot 侧栏 |
| **`@` 引用已安装插件** | 中等优先级，需先确定 Bot 侧是否暴露插件目录 | 复用现有 `@` 提及菜单 `composer-menus.js` 分组 |
| **待办进度自动提醒（`todo-reminder`）** | 引擎配置项，默认关闭 | 复用 `Settings → Engine / Tools` 现有 `SwitchRow`（不加多余说明文案） |
| **DeepSeek 账号历史对话导入** | 需单独评估与 DS Bot 数据导入向导整合 | 复用 `Settings → Data / Import` 现有 `Dialog` |
| **会话续跑确认（`session-resume`）** | DS Bot 已有宿主级 `async-crash-recovery` 自动恢复机制；如接入手动确认，只放对话尾 `DeepView` | `RequestTail` 内标准 `DeepView` 确认卡 |

### 4.3 明确不照搬（防止前端架构分裂）

| DSH 0.3.0-rc.2 界面/插件 | 决策 | 原因 |
|---|---|---|
| **DSH 会话状态面板（输入框上方/独立 Dock）** | **严禁照搬** | 违反「输入框上方不加新东西」红线；DS Bot 已由灵动岛 `DynamicIsland`（`ComputerIslandPod` / `MemberWorkIslandPod` / `TodoIslandPod` / `ClassicGoalIslandPod`）与右侧 `DetailsDrawer` 统一承载 |
| **DSH 独立侧栏对话 / IM / 连接器 / 远程配对 UI** | **不重复叠壳** | DS Bot 已原生具备 `SideChat`、多平台 Bot IM、Bot 级连接器门控与 `Phone/Link` 配对；仅在底层协议兼容 |
| **DSH 独立代码审阅 PR 页 / 时间线实验插件** | **不在 Bot 模式默认开启** | 保持 Bot 团队三栏心智简洁；用户在桌面端手动安装第三方 DSH 插件时，已由 Track A 的 `slots.js` + `dsh-client-bridge.js` 保障正常挂载运行 |
