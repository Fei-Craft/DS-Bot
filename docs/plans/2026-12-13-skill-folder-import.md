# 能力技能导入完整文件夹

- 日期：2026-12-13
- 相关：#1685、#1838；延伸 [功能包](2026-11-21-feature-packs.md) 与 [隐私 Bot](2026-10-27-private-bots.md)
- 代码：`ds-bot/src/host/capability-skill-directories.js`、`capabilities.js`、`privacy.js`、`storage-manifest.js`、`ds-bot/src/client/capability-settings.js`

## 为什么

DS Bot 原先只能把单段 `SKILL.md` 正文文本保存进 `state.json`，依赖附带 `scripts/`、`references/` 或资产文件的技能无法直接作为共享能力安装给指定 Bot。导入完整技能目录并复用 DSH 原生 `resourceBase: { kind: 'directory', path }`，即可在团队能力库统一管理多文件技能，同时保持私有 Bot 隔离与清单按需加载契约不变。

## 已定的行为

### 1. 托管快照存储与限额校验证
- **设置端导入与校验**：在 **设置 → 工具 → 能力（Capabilities）** 选择 `Skill folder` 后，只读预览通道 `skill-directory-preview`（注册于 `capabilities` 域、`readOnly: true` 且仅限本机调用）先读取 `SKILL.md` frontmatter（`name`、`description`、`disable-model-invocation`、`user-invocable`、`metadata`、`whenToUse`）。
- **复制入库与不可变快照**：确认保存时在写锁队列外完成一次性拷贝到 `<DSH_HOME>/bot/capability-skills/<bundleId>/`，随后原子切换元数据并在提交失败时清理 `.import-*` 临时目录。用户选择的根目录符号链接先 `realpath` 解析一次，但目录内部的符号链接、特殊文件与硬链接（`nlink > 1`）一律拒绝。
- **容量与过滤**：跳过 `.git`、`node_modules`、`.DS_Store`、`__pycache__`、`.venv`、`dist`、`build`；限制最大深度 `8`、最多 `500` 个文件、单文件不超过 `5 MB`、总量不超过 `25 MB`。
- **界面操作与自学习隔离**：`canBotEditCapability` 对目录技能返回 `false`，避免 Bot 自我改进写入；设置界面提供 **Re-import from folder** 与 **Remove**，不开放自由文本覆写。

### 2. 热重载保护与持久化清单
- 目录 `capability-skills` 已纳入 `STORAGE_MANIFEST`（`writeDiscipline: 'dir-entries'`、`moveWithData: true`、`privacyTier: 'none'`）。
- 若会话处于活跃轮次（`agent.status === 'running'`），重新导入或卸载会保留旧 `<bundleId>` 绑定直到 `turn/end`，随后延迟淘汰并删除旧快照；可写宿主启动时自动清扫孤儿目录与超过 1 小时的 `.import-*` 残留目录。

### 3. 按会话授权读取资源（与功能包、隐私 Bot 协同）
- `privacy.js` 对 `read`、`glob`、`grep`（含未显式传入 `path` 的 `glob({ pattern })`）调用 `rt.canReadSkillResource({ botId, sessionId }, target)`：仅放行当前会话已 `always` 挂载或通过 `use_pack` 在本会话主动加载的目录技能（子代理沿 `parentSession` 继承根会话已加载包）；仅列在 `bot.packs` 清单中而未调用 `use_pack` 时保持隔离，并对包裹内不存在子路径保留正常的 `ENOENT` 语义。
- `SHELL_TOOLS`（`bash`、`terminal_*`、`run_code`）保持现有词法模拟器边界，不在本方案放开豁免。

## 不做什么

- 不直接引用外部活磁盘路径或导出/导入 Bot 模板中的技能目录。
- 不修改 DSH 全局技能发现机制（`~/.dsh/skills` 与项目 `.agents/skills`）或局部 CLI Bot 的工具集。
- 不替目录技能开放自由文本编辑，也不放开私有团队中的 Shell 沙箱路径限制。

## 已知限制

- 本地 Agent CLI 路由（Claude Code / Codex 等）仍按既定设计使用各自本地技能目录，不挂载 `ctx.skills`。
- 含私有 Bot 的团队中，读取与搜索包裹附带脚本或参考文档需使用文件与搜索工具；若需在 Shell 中直接运行仍受原有审批策略约束。

## 变更

- 2026-12-13：结合 #1838 评审意见与 #3140 架构守卫重整方案并定稿。
