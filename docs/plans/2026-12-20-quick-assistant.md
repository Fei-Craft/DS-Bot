# 悬浮快捷助手窗口与全局唤起热键

- 日期：2026-12-20
- 相关：[键盘快捷键系统](2026-11-25-shortcuts.md)、[桌面应用自己的界面](2026-11-21-own-frontend.md)

## 为什么

用户在 IDE、浏览器或文档中工作时，若只需向 Bot 问一个短问题，切回主窗口会打断当前工作流。提供一个可配置、可随时清空的系统级全局热键与轻量悬浮快捷助手窗口，可以让用户在不离开当前前台应用的情况下完成快速提问、复制回复或一键跳回主窗口继续深入对话。

> 注：本设计在 [2026-11-25-shortcuts.md](2026-11-25-shortcuts.md) 原定「不拦截操作系统级全局热键」的基础上引入单一显式、可关闭的桌面级全局唤起热键，需经维护者评审拍板。

## 已定的行为

### 1. 全局热键与设置
- **默认热键**：`Alt+Shift+Space`（macOS 为 `Option+Shift+Space`），可在「设置 → 通用 → 快捷键 → Global shortcuts」重新录制、清空（解绑）或恢复默认。
- **冲突回滚与提示**：通过 Electron `globalShortcut` 注册；若新绑定被其他应用占用或系统拒绝，立即回滚到上一个有效绑定并在行内展示错误提示（区分 `os-conflict`、`invalid` 与通用 IPC 失败）。
- **Linux Wayland 降级**：在 Wayland 会话下展示受限提示，并始终保留系统托盘菜单「Quick Assistant」作为备用入口。由于 Electron `globalShortcut.register()` 仅返回布尔值且无错误码，在 Wayland 上尚未成功注册任何热键前，注册失败会返回 `restricted` 并在行内同时提示「可能已被其他应用占用，或受 Wayland 会话限制」；一旦会话内有热键注册成功，后续失败则精确报告 `os-conflict`。
- **作用域清理**：退出时仅注销本模块注册的快捷键，不调用 `globalShortcut.unregisterAll()` 误伤其他模块。

### 2. 悬浮窗口与最小权限边界
- **窗口形态**：无边框、置顶、不占任务栏（`skipTaskbar: true`），加载 `${origin}/?view=quick-assistant` 并通过动态 `import('./quick-assistant.js')` 懒加载，不增加主窗口首屏包体积。
- **多屏定位与焦点**：每次唤起时按鼠标所在屏幕 `workArea` 居中并做边界钳制；未置顶（Pin）时失焦自动隐藏，关闭窗口仅隐藏不退出应用；macOS 下仅当主窗口与其他辅助窗口均不可见时才调用 `app.hide()` 归还焦点。
- **最小权限 Preload**：通过 `--ds-bot-quick-assistant=1` 在 `preload.cjs` 中分支，仅向悬浮窗暴露 `quickAssistant`、只读 `globalShortcuts` 与 `systemLanguage` / `onSystemLanguage`（剪贴板复用渲染层 `writeClipboard`），不暴露主窗口特权接口（`moveData`、`browser`、`proxy`、`updates`、`setTrayBots`、`setBadge`、`openInApp` 等）。
- **导航约束**：在 `webContents` 上显式配置 `setWindowOpenHandler`、`will-navigate`、`will-redirect` 与 `will-frame-navigate`，严格限制在 Host 同源内，外部 `http(s)` 链接交由系统浏览器打开。

### 3. 会话共享、主题同步与隐私保护
- **真实 DSH 契约**：复用 `openFeed`（监听 `revision` / `live` / 非续传 `hello`）、`openSessionFollow`、`applyFrame`、`writingBlocks`、`contentParts` 与 `stripToolCallTags`，严格过滤 `user/message` 的 `source.kind === 'user'` 并从 `assistant/message` 的 `data.message.content` 读取回复文本。
- **主题实时同步**：跟随 `roster.prefs.appearance` 与系统 `prefers-color-scheme` 实时调用 `paintMode()` 并同步更新 Electron 窗口 `backgroundColor`。
- **隐私 Bot 保护**：绝不将 `bot.private === true` 的隐私 Bot 写入 `localStorage` 记忆；未置顶重新唤起时回到上次非隐私 Bot / 主 Bot；手动切换到隐私 Bot 时展示锁形 `Private` 徽标并开启窗口防截屏保护（`setContentProtection(true)`）。

## 不做什么
- 不把完整侧栏、群聊、工具卡片审批或文件工作区搬进悬浮窗；复杂交互通过「Open in DS Bot」一键切回主窗口。
- 不在插件版（DSH 网页端）暴露系统级全局热键设置。
