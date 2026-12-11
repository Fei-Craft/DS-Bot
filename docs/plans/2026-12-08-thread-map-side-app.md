# Thread Map（对话脉络）Side App 插件

2026-12-08

## 1. 问题与目标

长对话推进一段时间后，用户很容易忘记最初要解决的问题，也很难看清中间哪些话题偏离主线分叉出去、哪些已经收拢回主线、还有哪些遗留事项未处理。

**Thread Map（对话脉络）** 作为内建 **Side App**（注册于统一 `side-apps.js` 注册表，承载在唯一的右侧栏容器 `BotPanel` 内），在不新增聊天区卡片、不侵入输入框槽位的前提下，为 Bot 私聊与群聊提供：

1. **初始目标钉选（Started with）**：固定展示开启本段对话最初想解决的问题，点击直跳开头消息；若当前最新一轮正处于未收拢的旁支话题上，额外提示当前分支（`Detoured on …`）并可一键跳转。
2. **分叉 / 收拢时间轴流程图（Flow）**：左侧连续矢量 SVG 轨道（最多 3 条泳道：主线 `lane 0`、旁支 `lane 1/2`），按实测行首锚点坐标绘制平滑三次贝塞尔分叉与合流弧线，节点圆点直接绘在同一 SVG 内保证高分屏与 200% 缩放零错位；悬停节点或分支标签高亮整条血缘路径，多步旁支支持折叠与展开。
3. **点击跳转与阅读位置同步**：点击任意节点复用现有 `messageJump`（`actions.openSession`）平滑定位并高亮对应消息片段（支持群聊多 `sessionIds`）；宽屏保持侧栏常驻便于连续跳转，窄屏覆盖模式跳转后自动收起；旧段未加载节点展开内联摘录与提示。面板可见时被动监听 `[data-bt-scroll]` 高亮当前阅读所在节点。
4. **遗留事项 To-do（To-dos）**：提取对话中的未勾选复选框、待办/遗留提示与 AI 识别的未决事项，支持勾选、手动添加、删除（写 tombstone 避免刷新复活）、清除已完成、跳回来源轮次、一键 `Add to chat`（复用 `draftInsert`）以及群聊一键同步到共享 `room.todos`。

## 2. 架构与数据流

- **纯共享模型（`ds-bot/src/shared/chat-map.js`）**：
  - `buildHeuristicMap`：零 Token 即时本地脉络构建（中英文分词/二元字组相似度 + 分叉/回归/拍板关键词 + 复选框/待办提取 + 长对话线性折叠）。
  - `parseAiChatMap`：解析并强校验 AI 输出 JSON；每个节点 `turn` 必须对齐真实提取轮次并继承宿主权威 `sessionId` / `messageId` / `snippet`，修复前向/成环父指针，防模型幻觉。
  - `mergeTodos`：刷新或重新分析时保留用户手动项、勾选态、删除 tombstone 与群待办关联。
  - `computeFlowGraph` / `lineageOf` / `applyBranchCollapse`：纯函数 SVG 几何布局与血缘高亮。
- **宿主模块（`ds-bot/src/host/chat-map.js`）**：
  - 通过 `registerChannelRoutes('chat-map', chatMapRoutes(rt))` 注册 `chat-map-read`（只读）、`chat-map-analyze`、`chat-map-cancel`、`chat-map-todo`、`chat-map-reset`（归类 `TEAM_ENDPOINTS` 与 `BROWSER_ALLOWED`）。
  - 持久化至 `<DSH_HOME>/bot/chat-map/<scopeId>.json`（原子 temp + `replaceFile`，串行写队列，尊重只读租约），登记于 `storage-manifest.js`（`hideFromBots: true`、`privacyTier: 'private-shared'`），Bot/群删除时自动清理。
  - AI 分析复用 `assembleLlmStream`（支持回退默认模型）与 `localAgentAsk`（本地 Agent 路由），只读零工具，转录文本做 `<transcript>` 不可信数据围栏并经 `redactGroupVault` 脱敏；截断预算时始终保留开头轮次以防丢失初始目标。
  - `ds-bot/dev/mock-llm.mjs` 识别 `ds-bot/chat-map` 标记，便于 `--mock` 预览与离线测试跑通真实前后端链路。
- **前端 Side App（`ds-bot/src/client/chat-map-app.js`）**：
  - 在 `side-apps.js` 注册内建非文件项 `chat-map`（`width: { min: 340, initial: 420, max: 640 }, menu: true`），在 `browser-pane.js` 懒绑定视图（不拖慢首屏冷启动），并在 `PanelStrip` 保留已打开标签直至手动关闭。
  - 入口：顶部 `HeaderPill` 旁轻量图标按钮、右侧栏 `+` 菜单、`⌘K` 命令面板。
  - 样式全量使用 `--bt-*` 主题变量、标准圆角档位与 `motion.js` 弹簧常量，零硬编码色值、零新增门禁债；提供全部 8 种界面语言翻译。
