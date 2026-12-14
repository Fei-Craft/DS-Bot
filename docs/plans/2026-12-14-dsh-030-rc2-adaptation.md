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

## 二、分层清单 1：纯兼容项（Track A，零新增 UI）

与合作者基础升版 PR `#3955`（lockfile / `parseEntryYaml` / `CodeModeRegistry` / `dsh-tool-document` / `dsh-host-authentication-token` / `settings-shell` 分组 slot）互补且零冲突：

| 领域 | DSH 0.3.0-rc.2 变更 | 未适配后果 | Track A 纯兼容做法（双兼容 0.2.2 + 0.3.0） |
|---|---|---|---|
| **Computer Use（含 #3890）** | ① 移除 `experimental-` 前缀改名 `dsh-cua-macos` / `dsh-cua-windows`；② profile 内置 `cua.patch.yml` 自动挂载 `dsh-cua`；③ 省略 `blockSystemInput` 默认拦截显式系统输入；④ 同意问题 ID `cua-mouse-control` → `cua-system-input`；⑤ `useSystemPointer` 统一为全方法 `useSystemInput`；⑥ 非 PTC Agent 暴露 `cua_run_code`；⑦ 新增 `getActionSchema` / `toggleMouse` | ① 所有 Bot 报 `occupied` 无法操控电脑（#3890）；② 显式系统键鼠弹窗挂死或被静默拦截；③ `off` 级 Bot 未屏蔽 `cua_run_code`；④ `useSystemInput: true` 绕过 `foreground` 门控 | ① `providerName === 'dsh-cua'` 时共享复用（`shared: true, mountedByUs: false`），普通 DSH 会话保持 `leave`，Bot 保持完整分级/授权/租约治理，关闭 DS Bot 开关不卸载 DSH 提供方，未知第三方提供方仍 fail-closed 为 `occupied`；② 按 `dshVersion()` 优先探测新旧包名与 `mac-helper` 路径；③ 0.3.0 包显式传 `{ agentPreset: false, blockSystemInput: false }`；④ 双拦截 `cua-system-input` + `cua-mouse-control`；⑤ `catalog.js` 全方法识别 `useSystemInput`/`useSystemPointer` 为 `foreground`，并纳管 `cua_run_code`/`getActionSchema`/`toggleMouse` |
| **语音输入 / DeepSeek ASR** | ① `voice-input-bundle` 内置 `dsh-speech-to-text-deepseek` 注册 `deepseek-asr`（支持账号 + API Key）；② 未配置时 `preparation.phase` 返回 `'unavailable'`；③ `catalog.selection` 新增 `mode: 'auto' \| 'explicit'` | ① `deepseek-services.js` 重复注册 `deepseek-asr` 抛错导致设置页显示故障；② 语音界面在 `'unavailable'` 无限转圈；③ `transcribeWave` 透传多余 `mode` 字段 | ① `deepseek-services.js` 检测并采用上游云端 `deepseek-asr`（`source: 'upstream'`），同步读取其就绪态（含账号登录）；② `speech.js` 将 `'unavailable'` 作为终态终止轮询；③ `transcribeWave` 仅发送 `providerId` + `language` |
| **插件态 DOM 与 `pendingInteractions`** | ① list slot 项包裹 `[data-slot-item]`（`display: contents`）；② `pendingInteraction` 从 `uiSession.sessionStatus` 拆至 `uiSession.pendingInteractions` | ① `styles-dsh.js` 直接子代选择器与 `:empty` 失效；② 插件态 `PluginTail`、通知、托盘与未发送表单恢复看不到待答问题/审批 | ① `styles-dsh.js` 全部改为双兼容 flat + `[data-slot-item]` 选择器（无嵌套 `:has()`）；② `host-service.js` 在单一根适配器合并 `uiSession.pendingInteractions` 并暴露独立 observable，`plugin-tail.js` / `request-registry.js` / `client/index.js` 无条件读取双源 |
| **桌面端第三方 DSH 插件桥接与 Vite** | ① `dsh-client-ui-primitives` 与 `dsh-client-ui-slots` 浏览器导出迁至 `/client` 子路径；② `GlobalStandardProps` 必带 `useTheme`/`useMediaQuery`/`useMobile`/`useDocumentPortal`/`useDocumentViewport`；③ `uiResponsive` 服务与点号服务 `uiSession.sessionStatus` / `uiSession.pendingInteractions` | ① 0.3.0 下桌面端构建解析到空 Host 插件入口；② 第三方 0.3.0 DSH 插件读取标准 Hook 或注入 `uiResponsive` 崩溃 | ① `app/vite.config.js` 优先解析 `/client` 并回退包根；② `app/ui/src/slots.js` 补全 5 个标准 Hook 并在 `SlotOutlet` 统一经 `SlotComponent` 注入；③ `dsh-session-services.js` & `dsh-client-bridge.js` 暴露 `pendingInteractions`、点号服务与 `uiResponsive`（不碰 `createThemeBridge`，避让 `#3938`） |
| **Host 零 I/O 缓存 / 工具名 / 错误码** | ① `sessionProjectionCache.cachedSnapshot` 迁至 `sessionProjections.getProjectionsFromCache`；② `office_render` 改名 `document_render`；③ 反馈错误码 `session-not-found` → `session/not-found` | ① 冷会话模型缓存与用量扫描退化为全量打开日志；② Code Mode 未将 `document_render` 列入默认程序工具；③ 经典反馈报错文案未命中本地化 | ① `models.js` & `usage.js` 优先调用 `getProjectionsFromCache` 回退 `cachedSnapshot`；② `sdk-gen.js` 加入 `document_render`；③ `classic-feedback-state.js` 兼容 `session/not-found`（Host 侧 `message-feedback.js` 已由 `#3955` 处理，不冲突） |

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
