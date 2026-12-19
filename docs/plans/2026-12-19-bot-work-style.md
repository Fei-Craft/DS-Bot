# Bot 工作风格（Work Style）

- 日期：2026-12-19

## 为什么

不同用户对 Bot「什么时候动手」的偏好相反：
- 有人希望在随口探讨、方案未拍板时，Bot 先只读查证并给方案推荐，确认后再改文件或派活；
- 有人希望大方向清楚时，Bot 直接在本地可逆范围内做出可验收成果（代码、草稿、预览）供验收拍板，减少来回确认。

如果把单一的「更主动」指令写死在全局系统提示词里，既会误伤偏好稳妥讨论的用户，又受不同模型性格差异影响。因此把主动风格拆成显式的两档产品配置，由团队默认与单 Bot 覆盖共同决定，并保持外部不可逆写操作始终受权限与审批门禁保护。

## 已定的行为

### 两档风格与继承

| 值 | 英文界面 | 中文界面 | 行为契约 |
|---|---|---|---|
| `confirm`（默认） | `Align first` | `先对齐再动手` | 鼓励只读查证（L0）；方案未定时只给结论与推荐，不动文件不派活；确认方向或明确派活后推进到可验收交付；外部/不可逆写操作（L2）先确认 |
| `action` | `Act first` | `先干出来再验收` | 大方向清楚且在本地可逆范围内（L1）直接动手产出可验收成果供用户审阅；仅真互斥取舍与外部/不可逆写操作（L2）停下询问 |

- **团队默认**：存在 `state.prefs.defaultWorkStyle`（缺省为 `'confirm'`，仅设为 `'action'` 时持久化；设回 `'confirm'` 或 `null` 清除）。
- **单 Bot 覆盖**：存在 `bot.workStyle`（缺省未设置表示动态继承团队默认；设为 `'confirm'` 或 `'action'` 覆盖；设为 `null` / `''` / `'default'` 恢复继承）。
- **生效值**：`effectiveWorkStyle(bot, state.prefs)` = `bot.workStyle ?? state.prefs?.defaultWorkStyle ?? 'confirm'`。复制 Bot 时保留其显式 `workStyle`（或保持继承）。

### 提示词与缓存

- 风格契约在 `ds-bot/src/host/prompt.js` 的 `bot-identity`（`order: 10300`）中按当前生效值动态注入，位于共享静态前缀（`bot-team-rules` 与 DSH 静态工具段）之后，不破坏跨 Bot 的 Prompt Prefix Cache。
- `bot-identity` 同时参与 DSH 模型 Bot 与本地 Agent CLI 的提示词装配，两类引擎行为一致。
- 修改单 Bot 风格导致生效值变化时，若非自身在私聊内自改，向其私聊静默投递一条 `role: 'update'` 档案更新提示，使长对话下一轮立即生效。

### 入口与界面

- **设置 → 通用 → 新建 Bot**：新增「工作风格」分段控件（`Align first` / `Act first`），支持设置搜索（`⌘K`），写入 `set-prefs` 的 `defaultWorkStyle` 并缓存到 `team-core` 本地偏好。
- **单 Bot 设置、详情抽屉、创建 Bot**：复用规范控件 `SelectMenu`（`Default ({style})` / `Align first` / `Act first`），不加冗余说明文案，在模型 Bot 与本地 CLI Bot 下均可用。
- **工具与对外 API**：`create_bot` / `update_bot` 支持 `work_style` 参数；`list_bots` 在生效风格为 `action` 时标注 `work style: act first`；外部 API `/v1/bots` 允许 `team:manage` 读写 `workStyle`，并在返回摘要中附带 `workStyle` 与 `effectiveWorkStyle`。

## 不做什么

- 不在单 Bot 私聊引入独立的自动催促循环或目标状态机（持续状态驱动由事件 Watch 引擎承担）。
- 不放宽任何权限预设、沙箱边界或外部写入审批门禁。
