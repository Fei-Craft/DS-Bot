# 原生受控 CDP 浏览器引擎（Playwright-Free）

> 对应 PR：`feat/native-cdp-browser-engine`（吸收并修复 `#4606` 原生弹窗 `window.open` 与 `#4608` 透明输入互斥护盾）

## 背景与目标

DS Bot 的内置浏览器长期以 `playwright-core` 作为通用协议适配层。然而在桌面内置侧边栏与反检测站点场景下，引入 Playwright 带来了四类结构性瓶颈：

1. **强指纹暴露**：Playwright 连接页面时自动下发主世界 `Runtime.enable`，易被 Cloudflare / DataDome / 各类风控脚本探测。
2. **协议层僵死与误崩**：`FrameManager` 状态机对异常时序的 `Page.frameAttached`/`frameDetached` 触发 `Assertion error` 导致整 worker 崩溃；主进程 `BotViews` 旧版串行 `drain()` 队列在打开 JS Dialog 时会死锁后续所有 CDP 指令。
3. **跨 Round 与复杂页面能力不足**：`ref` 编号缺乏单调递增墓碑与跨 frame 归属证明，页面变化后容易误点；跨源 OOPIF、Closed Shadow DOM 与 `<slot>` 映射缺失；全页快照在长页面下消耗大量 Token。
4. **运行体积与桌面体验**：`playwright-core` 在生产依赖中占据额外体积，且无法在桌面端一键切换「内置侧边栏」与「本机真实 Chrome / Edge」。

本方案以第一性原理自研原生受控 CDP 引擎（`ds-bot/src/host/browser/cdp/*`），从生产依赖移除 `playwright-core`（仅留 `devDependencies` 用于历史回归测试），同时完整保留 DS Bot 既有的隔离与安全防线。

## 已定的行为

### 1. 原生受控 CDP 网关与零主世界 `Runtime.enable`

- **`cdp/transport.js`**：基于 `ws` 的并发多路复用 CDP 传输层，默认 15s 指令超时、2s 会话建连超时、10,000 条环形事件缓冲。
- **`cdp/gateway.js`**：
  - **禁止主世界 `Runtime.enable`**（除非显式调试开关），所有页面内辅助脚本按需通过 `Page.createIsolatedWorld` 在独立隔离世界执行。
  - **默认拒绝 Cookie 读取**：拦截 `Network.getCookies` / `Network.getAllCookies` / `Storage.getCookies`（返回 `DSB_BROWSER_COOKIE_READ_BLOCKED`）；仅宿主内部持久化路径允许通过受控内部方法在 standalone 会话关闭时原子落盘 `cookies.json`。
  - **默认隔离扩展目标**：屏蔽 `chrome-extension://` 目标附着与创建（`DSB_BROWSER_EXTENSION_TARGET_BLOCKED`）。
  - **OOPIF 与 Worker 防死锁及 WebSocket 防护边界**：启用 `Target.setAutoAttach({ flatten: true, waitForDebuggerOnStart: true })`。常规 `guardProxy` 模式下，所有非回环 HTTP(S)/WS(S) 流量（含经 `<-loopback>` 禁用隐式放行的 `169.254.0.0/16` 与 `fe80::/10` 链路本地地址）均在本地 IP-pinned TCP 代理层以 HTTP `403` 硬拦截（浏览器侧按 RFC 6455 返回 `close:1006`，页面原生 `WebSocket` 与 DOM 保持未包装以完整兼容 Zone.js / Sentry / Datadog RUM 等严格模式库），非 iframe 的 Worker/ServiceWorker 目标立即恢复并拆离以避免子线程挂起；无本地 TCP 代理的 `pacOnly` 模式下则对暂停的 Page/OOPIF/Worker 先完成 Fetch 与 `GuardedWebSocket` 守卫注入（预检拒绝返回 `close:1008`）再发送 `Runtime.runIfWaitingForDebugger`，若守卫安装失败则绝不恢复执行而直接 fail-closed 终止/关闭并拆离。其中在无本地 TCP 代理的企业 PAC（`pacOnly`）环境下，`GuardedWebSocket` 预检与 `Network.webSocketCreated` 事后终止属于纵深防御，受限于浏览器独立二次 DNS 解析，无法在 TCP 层彻底消除极短 TTL 的 DNS rebinding TOCTOU（强隔离请使用默认的本地 IP-pinned `guardProxy`）；同时为保留回环文档的 `kLoopback` IPAddressSpace 而不改写其响应头 CSP，当 `pacOnly` 下访问带严格 `connect-src 'none'` CSP 的非字面量 `http://localhost` 页面时，其 `ws://localhost` 预检会按 fail-closed 原则被 CSP 拦截（字面量 `127.0.0.1`/`[::1]` 无需 DNS 预检）。
  - **跨 Round JS Dialog 状态与快速失败**：缓存未处理的 `alert`/`confirm`/`prompt`/`beforeunload`，对话框开启期间仅放行 `Page.handleJavaScriptDialog` 及下载控制命令，其余交互立即返回 `DSB_BROWSER_DIALOG_OPEN` 而非无限阻塞，并提供 `browser_dialog` 工具显式处理。
  - **四态所有权硬拦截**：`idle` / `agent` / `user` / `agentDelegatedToUser`，当处于用户接管或 handoff 等待态时在网关层硬拒绝所有 Agent 写入/导航命令（`DSB_BROWSER_USER_IN_CONTROL`）。

### 2. 视口优先语义快照、严格 Ref 生命周期与复杂 DOM 解析

- **默认视口快照（`cdp/snapshot.js`）**：`browser_snapshot` 默认以 `only_within_viewport`（视口 + 上下 48px 缓冲）采集并行 `Accessibility.getFullAXTree` + `DOMSnapshot.captureSnapshot` + `Page.getLayoutMetrics`，输出滚动进度头与 5 规则语义树压缩；当传入 `query` 或 `from > 0` 时自动切至 `full_page`，并显式支持 `scope: 'full_page' | 'subtree'` + `root`。
- **单调 Ref 与墓碑（`cdp/ref-registry.js`）**：`e1, e2, ...` 在目标生命周期内严格单调递增、永不复用旧号；每次全量快照或文档导航将旧 ref 写入墓碑表（`DSB_BROWSER_STALE_REF`），消除页面变化后的误操作；两步删除确认绑定在宿主侧 `(targetId, url, nodeIdentity, label)` 一次性 nonce，页面不可伪造。
- **跨 Frame 与 Shadow DOM 解析（`cdp/resolver.js` + `cdp/actions.js`）**：支持 `@N` / `eN` / `loc=css:` / `loc=role:` / `loc=href:` / `xpath=` / CSS 选择器；穿透 Shadow DOM 与 `<slot>` 检查真实 `disabled`、可见性与遮挡，并自动累加同源 iframe 与跨源 OOPIF 坐标偏移；支持 SPA 滚动容器兜底与 `blindFill`（密码/敏感字段免回显填入）。
- **跨 Round 页面账本（`cdp/ledger.js`）**：基于递增序号文件的乐观锁持久化账本（含 Windows `EPERM`/`EBUSY` 退避），为标签页分配稳定逻辑编号 `p1`/`p2`，`finish({ keep: false })` 仅关闭当前任务新建的标签页，绝不误关用户已有标签页。

### 3. TypeScript 擦除与持久化命名 QuickJS 脚本会话

- `browser_exec` 复用 `src/host/code-mode/ts-strip.js` 自动剥离代码围栏与 TypeScript 类型语法。
- 新增 `session` 参数（默认一次性沙箱；传名称时复用最多 4 个 LRU 持久化 QuickJS VM，5 分钟空闲回收；LRU 驱逐或崩溃/超时/OOM 后自动重建并向模型附带明确重建提示）。

### 4. Electron 主进程与交互协同（含 `#4606` & `#4608` 加固）

- **去自动化特征与保活**：Electron 启动添加 `--disable-blink-features=AutomationControlled`，Bot 分区剥离 UA 与 `Sec-CH-UA` 中的 `Electron`/`DS Bot` 标识；Bot 视图保持 `disableDialogs: true`（防止未附着或未启用 `Page.enable` 时页面弹窗冻结桌面窗口，同时保留独立模式完整 CDP 对话框状态机与 `browser_dialog` 控制）并在活跃 CDP 会话或任务执行期间禁用 `backgroundThrottling`。
- **FIFO 队列 + 跨标签页隔离 + 子会话无阻塞流水线 + 带外快通**：`app/src/bot-views.mjs` 对同一标签页及浏览器级新建/附着指令保持严格 FIFO 顺序（确保断连/接管/遗忘时干净丢弃未执行的排队附着）；不同标签页的根会话指令通过按 `sessionId` 隔离的队列并发推进并配置有界 `sendCommand` 超时与关闭/拆离即时中止（避免单个卡死标签页阻塞其他健康标签页或 `Target.closeTarget`）；对已附着子会话（OOPIF/Worker）的指令按到达顺序同步流水线直通 `contents.debugger.sendCommand`；同时对 `Page.handleJavaScriptDialog`、`Runtime.runIfWaitingForDebugger`、`Target.closeTarget`、`Target.detachFromTarget`、`Target.getTargets`/`getTargetInfo`/`activateTarget` 与下载控制指令走带外快通通道，彻底消除 JS Dialog、暂停子目标与僵死标签页引起的死锁。
- **18 键结构化权限移交**：`bot-browser.mjs` 保持权限默认拒绝（fail-closed），主进程通过 `ds-bot:browser-permission-handoff` 记录非阻塞诊断日志而不因被动页面请求卡死无人值守任务，显式 `browser_handoff` 完整支持 18 类结构化 `PERMISSION_REASON_KEYS`。
- **原生弹窗 `window.open` 关联（`#4606`）**：保留真实 `window.opener` 与 `postMessage` 链路，同时修复 `disposed` 竞态、`blankHasContent` 判定、子 CDP 会话叶子优先拆解与驱逐归属隔离。
- **透明输入互斥护盾（`#4608`）**：Bot 操控期间在活跃 `WebContentsView` 上覆盖透明输入拦截护盾、面板显示只读状态条与「接管 / 停止」按钮，同时修复多窗口锁重置、工具预检失败误持租约、快捷键漏拦与护盾崩溃熔断。

### 5. 桌面双驱动切换与零 Playwright Web Fetch

- **桌面双驱动**：`state.prefs.browserDriver` 支持 `'desktop-pane'`（默认内置侧边栏）与 `'system-browser'`（本机 Chrome / Edge 独立窗口，沿用同一原生 CDP 引擎与每 Bot 独立持久化 Profile，零 `--enable-automation`）。在设置 → 插件 → Browser Control 卡片及 Bot Browser 详情页提供一键分段开关。
- **Web Fetch Tier 2B**：`ds-bot/web-fetch.js` 默认直接走 `createNativeCdpBrowserFetch`，运行时零 `playwright-core` 依赖。

## 不做什么 / 已知限制

- 不修改 DSH 核心代码；不放宽 SSRF IP 绑定代理、支付硬拦截、写操作审批或两步删除确认等既有安全防线。
- 不支持读取用户已登录系统的默认 Chrome Profile 目录（避免破坏用户浏览器锁与 Cookie 边界），`system-browser` 模式始终使用每 Bot 独立 Profile 目录。
- `playwright-core` 仍保留在 `ds-bot/package.json` 的 `devDependencies` 中，仅用于历史回归测试与显式传入 `playwrightUrl` 的隔离测试。

## 变更

- 2026-12-30：初版设计与实现随 PR 落地。
