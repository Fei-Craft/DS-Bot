# Android 端按序多通道 Fallback 与可插拔通道插件体系

- 日期：2026-12-27
- 状态：架构方案定案，按 PR 1–6 分阶段落地（详见第 8 节）
- 相关：[远程传输模式](2026-12-05-remote-transports.md)、[手机 App](2026-10-24-mobile-app.md)、[移动端客户端 API](2026-10-24-mobile-api.md)、[浏览器远程客户端](2026-11-17-web-remote.md)、[云账号登录与官方 Relay 鉴权](2026-11-30-cloud-auth.md)、[Bot 插件体系与面板](2026-11-22-bot-plugins.md)、[远程媒体传输性能](2026-12-04-remote-media-performance.md)
- 代码：`link/src/`、`ds-bot/src/host/phone.js`、`ds-bot/src/host/phone-channels/`、`ds-bot/src/host/plugins/`、`ds-bot/src/client/phone-page.js`、`mobile/src/channels/`、`mobile/plugins/android-native/`

## 为什么

[远程传输模式](2026-12-05-remote-transports.md)已支持官方 Relay、自建 Relay、Tailscale 与 SSH 隧道，且 `link/` 协议栈已经将端到端加密（`SecureTransport` + `NoiseIkSession`）与业务 RPC（`RpcClient`、`DSBF`/`DSBB` 二进制加速、离线推送）从底层传输解耦。但端到端链路仍存在四处单通道耦合：

1. **桌面端单模互斥**：`phone.json` 仅保存标量 `mode`，运行时只持有一条活跃传输。开启局域网或 Tailscale 后官方中继随之停止，手机离开局域网或关闭 VPN 后无法自动回退。
2. **桌面端隧道控制未跨通道共享**：`HostLink` 与 `DirectHostLink` 各自维护独立的 `HostTunnelController` 并重复实现 Noise_IK 握手与 `CONNECTION_REPLACED`；`HostTunnelController.sendSecure()` 直接绑定了 WebSocket `/v1/link` 帧与中继背压逻辑。
3. **移动端单静态地址与故障处理局限**：`PairingOffer` 与 `SavedComputer` 只保存单个 `server`；`openLink()` 直接实例化 `RelayTransport` 且缺少 `ConnectivityManager` 网络感知；`ANDROID_RELAY_TLS_REQUIRED` 会触发会话级全局 `configBlocked`；`handleKeepalive` 遇 `NOT_PAIRED` 仍每 5 秒空转重连；`background-task.ts` 的 `isValidWsServerUrl(computer.server)` 门控阻断非 WS 或多通道配置；`DsBotSyncJobService.kt` 定期同步硬上限为 25 秒，缺少总预算控制会导致首条失败通道耗尽全周期。
4. **通道不可扩展**：`phone-page.js` 写死 4 选 1 切换控件，`ds-bot/src/host/plugins/` 尚无面向主机级多活连接通道的公共 SPI 与治理闭环。

本设计的核心取舍：

- **严格按序逐个尝试（Ordered Sequential Fallback）而非并发竞速**：同一 `deviceId` 并发建链会在桌面端互相触发 `CONNECTION_REPLACED`、放大中继负载并消耗移动端电量；通过轻量网络预过滤与分级超时预算消除慢速阻塞。
- **双端三层可插拔 SPI**：5 个内置通道与第三方插件运行在同一套契约之上；桌面端新增任意产出标准 `/v1/link` WebSocket 端点的通道插件或零代码预设，Android 端无需重新编译 APK 即可自动纳入 Fallback 顺序，同时保留 `SecureHandshakeTransport` 接缝支持原生传输与回环桥。

## 已定的行为

### 1. 模块边界与通用架构

```mermaid
flowchart TB
  subgraph Desktop["Desktop Host (ds-bot + ds-bot/link.js)"]
    PluginGov["ds-bot/src/host/plugins\ntiers / consent / kill-list / env"]
    CordisSvc["Cordis Service: dsBotChannels"]
    HostReg["HostChannelRegistry (phone-channels)"]
    Providers["Tier 1 Built-ins + Tier 2 Plugins"]
    PhoneCtrl["phone.js Multi-Channel Reconciler\nphone.json v2"]
    Hub["HostLinkHub (link/src/host-hub.ts)\nDeviceRegistry + Noise_IK + HostTunnelController"]
    PluginGov --> CordisSvc --> HostReg
    Providers --> HostReg --> PhoneCtrl --> Hub
  end

  subgraph Wire["Wire & Sync (link/src/index.ts, Node-free)"]
    PairUri["Pairing URI (v=1+alt / v=2)"]
    SyncRpc["Encrypted RPC & Phone Feed: link-channels"]
    NoiseWire["Noise_IK + DSBF + DSBB"]
  end

  subgraph Mobile["Android / Mobile Client (mobile/)"]
    Entries["Pair / useTeamLink / handleKeepalive / handlePeriodicSync"]
    Dialer["FallbackDialer (link/src/fallback-dialer.ts)"]
    NetMod["DsBotNetworkModule.kt (ConnectivityManager)"]
    ClientReg["ClientChannelRegistry (ws-link / Tier 3A / Tier 3B)"]
    SecRpc["SecureTransport + RpcClient + Store"]
    Entries --> Dialer --> ClientReg --> SecRpc
    NetMod --> Dialer
  end

  PhoneCtrl -.-> PairUri -.-> Entries
  Hub <==> NoiseWire <==> ClientReg
  Hub <--> SyncRpc <--> SecRpc
```

- **打包与零 Node 约束**：便携协议、`ChannelEndpointDescriptor`、`ClientChannelRegistry`、`FallbackDialer`、`isLocalRelayHost`、`HostLinkHub` 与 `HostCarrierSession` 均保持零 `node:*` 依赖并由 `link/src/index.ts` 导出（同时经 `link/src/node.ts` 复导出），以兼容 React Native Hermes、Web 与既有 `HostLink` 静态导入；仅 Node 专属传输监听与适配器（如 `DirectHostLink`）依赖 `node:*` 并仅经 `link/src/node.ts` 导出，通过 `ds-bot/` 下 `npm run build` 重新生成 `ds-bot/link.js`（严禁手改生成产物）。
- **DSH 公共 API 边界**：桌面通道插件注册通过 Cordis `ctx.provide('dsBotChannels')` 与 `ctx.inject(['dsBotChannels'])` 完成（不使用 Cordis v4 无效的 `inject = { optional: [...] }`），不修改或依赖 DSH 内部文件。
- **既有协议零回归**：`v=1` 配对码、旧版客户端、旧版 `phone.json`、`DSBF`/`DSBB` 二进制加速、Cloud Auth 与 UnifiedPush 均保持兼容。

### 2. 客户端按序 Fallback 引擎（`link/src/fallback-dialer.ts` + `mobile/src/`）

#### 2.1 统一入口与逐通道拨号

`FallbackDialer`（`dialWithFallback(orderedChannels, registry, ctx)`）由 `mobile/src/connection.ts` 的 `openLink()` 统一调用，覆盖全部 4 处连接入口（`Pair.tsx`、`useTeamLink`、`handleKeepalive`、`handlePeriodicSync`），Kotlin 原生层不重复实现拨号或回退逻辑：

1. **拨号顺序**：`pair`、`foreground`、`resume`、`keepalive` 严格从 index 0 按序尝试；`periodic-sync` 若存在 6 小时内成功、当前启用、通过网络预过滤且未冷却的 `lastGoodChannel`，仅在本次内存队列中将其临时提升至 index 0（单通道预算封顶 4 秒），其余通道保持原序接续，不改写持久化排序。
2. **单通道预算与 `AbortSignal` 全穿透**：
   - 若剩余总预算 `< 600 ms`（`MIN_CHANNEL_BUDGET_MS`），终止后续尝试（`TOTAL_DEADLINE_EXCEEDED`）。
   - 每条通道预算为 `Math.min(ch.timeoutMs ?? budget.perScopeMs[ch.scope], remainingMs)`，握手超时取 `Math.max(500, Math.floor(perChannelMs * 0.6))`。
   - 为单通道创建独立 `attemptController`（联动父 `signal` 与单通道硬超时），**显式透传给 `driver.createTransport()` 与 `client.connect()`**，确保 `ws-link` 内的 `resolveRelayTokenIssuer()` / `/v1/auth-info` 预检同样受单通道预算约束。
   - `RemoteTransport.connect(signal?)`、`RelayTransport.connect(signal?)`（含 `getAccountToken()`、WebSocket 建立、`handshakeTimer` 与 `probeRelayCapacity(..., { signal })`）、`SecureTransport.connect(signal?)` 与 `RpcClient.connect(signal?)` 全链路支持 `AbortSignal`。
3. **无泄漏严格串行清理**：每次尝试同时追踪 `inner`（`SecureHandshakeTransport`）与 `client`（`RpcClient`），任意阶段失败或中止都必须 `await (client ?? inner).close()` 完成后再进入下一通道，防止半初始化对象泄漏及同 `deviceId` 并发握手互踢。
4. **单通道令牌过期限次刷新**：遇到 `ACCOUNT_AUTH_EXPIRED` 且单通道未超时，立即调用 `invalidateRelayAuthInfo()` 并在同一通道剩余预算内以 `ClientTransportContext.forceRefreshAuth: true` 重试 1 次（在移动端 `ws-link` 驱动中直接映射至现有 `resolveRelayTokenIssuer(url, { bypassCache: true, signal })` 与 `getCloudAccessToken({ forceRefresh: true })`）；仍失败才记录 `authFailure` 并继续尝试后续非云通道。

#### 2.2 五类场景时间预算

| 调用点 | `DialProfile` | 总预算 `totalMs` | `loopback` | `lan` | `vpn` | `wan` | `probeCapacity` | 关键规则 |
|---|---|---|---|---|---|---|---|---|
| `Pair.tsx` | `'pair'` | 25,000 ms | 2,000 ms | 2,500 ms | 4,000 ms | 8,000 ms | 启用 | 实时提示当前尝试进度；仅非 Web 手机配对追加 3 秒 `link-channels` 同步。 |
| `useTeamLink`（冷启/常规重连） | `'foreground'` | 22,000 ms | 1,500 ms | 2,500 ms | 4,000 ms | 8,000 ms | 启用 | 全部失败后进入退避重连。 |
| `useTeamLink`（切回前台首拨） | `'resume'` | 6,000 ms | 1,000 ms | 1,500 ms | 2,000 ms | 3,500 ms | 禁用 | `totalMs` 为总预算硬上限、各列为单通道上限（典型两通道 `lan` 1.5s → `wan` 3.5s 落在 6s 内，多通道顺延按 `remainingMs` 裁剪）；全失败后以 0 ms 延迟转 `'foreground'` 全预算复拨一次。 |
| `handleKeepalive` | `'keepalive'` | 24,000 ms | 2,000 ms | 2,500 ms | 4,000 ms | 8,000 ms | 启用 | `background-task.ts` 以 `hasDialableChannel(computer, registry)` 替代 `isValidWsServerUrl(computer.server)`；轮间退避 `2s→4s→8s→15s→30s`（+20% 抖动），网络恢复清零唤醒。 |
| `handlePeriodicSync` | `'periodic-sync'` | 14,000 ms | 1,500 ms | 2,000 ms | 3,000 ms | 5,000 ms | 禁用 | `DsBotSyncJobService.kt` 硬上限 25 秒；拨号封顶 14 秒且跳过 `link-channels` RPC，为 `hello` + `notices` + 通知投递保留 ≥ 11 秒。 |

#### 2.3 错误分类与聚合策略

| 决策类别 | 覆盖错误码 / 来源 | Fallback 行为与会话后果 |
|---|---|---|
| **`TerminalAll`** | 仅限**不可由单条未认证中继伪造**的终态故障：① 本地不可恢复身份不变量损坏（如本地设备密钥或配对 `host.identityKey` 缺失/损坏、`SecureTransport` `connectionInfo()` 本地设备 ID 不匹配）；② Noise_IK 认证完成后的宿主吊销；③ 聚合升级：队列中**全部启用通道均完成尝试且全部命中** `PEER_IDENTITY_MISMATCH` / `DEVICE_REVOKED` / `NOT_PAIRED` / `PAIRING_REJECTED`（`allTerminal === true`，天然覆盖单通道配置） | **立即中止全部后续通道**（或按 `allTerminal` 聚合升级），绝不降级；`handleKeepalive` 立即退出循环并更新通知文案，`useTeamLink` 停止自动重连并清空 `team`。 |
| **`Aborted`** | `LINK_ABORTED`、`AbortError`（父 `signal`） | 静默退出，不记为通道故障。 |
| **`SkipChannel`** | ① **单通道中继控制面/协议错误**：`UNSUPPORTED_PROTOCOL`、`UNSUPPORTED_VERSION`、`AUTH_INVALID`（发生在 `hello.ack` 或中继侧 `error`/`connect.rejected`，不影响后续健康通道）；<br>② **未认证线缆上的单通道安全/配对拒绝**：`PEER_IDENTITY_MISMATCH`（`NoiseIkSession.readHandshake()` 对 initiator step-2 AEAD 解密失败的显式包装）、未认证 `connect.rejected`/`error`/关闭码（`NOT_PAIRED`、`DEVICE_REVOKED`、`PAIRING_REJECTED`）及 `HANDSHAKE_FAILED`——**立即销毁该通道 Noise 会话并关闭传输，记录单通道 `securityFailure`/`revokedFailure` 后继续尝试后续通道**（每条通道均独立固定同一 `host.identityKey` 与 `host.deviceId`，绝不降级；若后续通道连接成功，在失败通道的 `lastAttempt` 中保留非阻塞安全/配对警告）；<br>③ **确定性配置错误**：`ANDROID_RELAY_TLS_REQUIRED`、`INVALID_CHANNEL_CONFIG`、`DRIVER_UNAVAILABLE`、`WEB_REMOTE_UNSUPPORTED`；<br>④ **临时/网络错误**：`SERVER_UNREACHABLE`、`HOST_OFFLINE`、`CONNECT_TIMEOUT`、`HANDSHAKE_TIMEOUT`、`SKIP_NETWORK_SCOPE`、`NETWORK_OFFLINE` | 清理当前传输并继续下一通道；仅当**队列中全部启用通道均命中确定性配置错误码**（上述第 ③ 组，严格排除临时/网络、协议与安全错误）即 `allConfigBlocked === true` 时，才设置会话级 `configBlocked = true`。 |
| **`AuthRequiredChannel`** | `ACCOUNT_AUTH_REQUIRED`、`ACCOUNT_AUTH_EXPIRED`、`ACCOUNT_AUTH_INVALID` | 清除缓存的 Relay auth-info（`EXPIRED` 同通道强刷重试 1 次），记录 `authFailure` 并继续尝试后续非云通道；仅在全通道失败时向 UI 暴露登录引导与精确 `url`。 |
| **`RateLimitedChannel`** | `RATE_LIMITED`、`SERVER_FULL`、`HOST_BUSY`、`SLOW_CONSUMER` | 清理后立即切下一通道，并为当前通道写入 15 秒冷却（仅当存在后续候选通道时跳过，最后一条仍兜底尝试）；全部失败且均限流时外层退避取 `RATE_LIMIT_RETRY_MS (15s)`。 |

全部通道失败抛出 `AggregateDialError`（含逐条 `ChannelAttemptRecord[]`、`allTerminal`、`securityFailure?`、`revokedFailure?`、`authFailure?`、`allConfigBlocked`、`allRateLimited`），外层主错误码按以下优先级决议以兼容既有 UI：① `allTerminal === true` 时按 `PEER_IDENTITY_MISMATCH` → `DEVICE_REVOKED` → `NOT_PAIRED` → `PAIRING_REJECTED` 升级为 `TerminalAll`；② 否则按 `authFailure.code` → `allConfigBlocked`（`ANDROID_RELAY_TLS_REQUIRED` 等）→ `allRateLimited`（`RATE_LIMITED`）→ `securityFailure.code` / `revokedFailure.code`（`allTerminal: false`：在 UI 与通道诊断中如实提示并暂停该拒绝通道以防 5 秒空转，但因仍存在未尝试的局域网/VPN 等启用通道，不永久清空 `team` 或杀死 Keepalive，待 `onNetworkChange`/登录/通道编辑后可恢复）→ `ALL_CHANNELS_FAILED`（保留单通道 `UNSUPPORTED_PROTOCOL` / `UNSUPPORTED_VERSION` / `AUTH_INVALID` 等明细于 `attempts`）。

#### 2.4 网络感知预过滤（`DsBotNetworkModule.kt`）

- 在 `mobile/plugins/android-native/` 新增 `DsBotNetworkModule.kt`，通过 `mobile/plugins/android-native.js` 与 `DsBotAndroidPackage.kt` 注册，仅需 `ACCESS_NETWORK_STATE`（不申请定位权限，不读取 Wi-Fi SSID）。
- 通过 `ConnectivityManager.registerDefaultNetworkCallback` 向 JS 广播 `DsBotNetworkChanged`（附单调递增 `generation`），并在 `invalidate()` 中必须调用 `unregisterNetworkCallback` 防止 Headless JS 多次重载触及 Android 每 UID 100 个回调上限。
- iOS 与 Web 端提供 fail-open shim（返回 `{ known: false, online: true }`），不误跳过任何通道。

| `scope` | 典型通道 | `known: false` | 离线 (`!online`) | 纯蜂窝 (`!wifi && !eth && !vpn`) | Wi-Fi / 以太网 | VPN 活跃 (`hasVpn`) | Web 平台 |
|---|---|---|---|---|---|---|---|
| `'loopback'` | ADB reverse、Termux、Tier-3B Companion | 允许 | 允许（绝不跳过） | 允许（绝不跳过） | 允许 | 允许 | 仅 `http:` 且同为 loopback 允许，否则跳过 |
| `'lan'` | `direct-lan`（RFC1918 / IPv6 ULA） | 允许 | 跳过 (`NETWORK_OFFLINE`) | 跳过 (`SKIP_NETWORK_SCOPE`) | 允许 | 仅 `hasWifi \|\| hasEthernet` 时允许 | 跳过（`webRemote !== true` / 混合内容） |
| `'vpn'` | Tailscale Direct IP（`100.64.0.0/10`）、WireGuard | 允许 | 跳过 (`NETWORK_OFFLINE`) | `requiresVpnInterface: true` 时跳过，否则 1.5 秒短预算试探 | `!hasVpn` 时 1.5 秒短预算试探 | 全额允许 | 仅 `webRemote === true` 且非混合内容允许 |
| `'wan'` | Official / Custom Relay、Tailscale Serve、云隧道插件 | 允许 | 跳过 (`NETWORK_OFFLINE`) | 允许 | 允许 | 允许 | 仅 `webRemote === true` 且非混合内容允许 |
| `'local-radio'` | Tier-3A BLE / Wi-Fi Direct / USB AOA | 驱动存在即允许 | 允许 | 允许 | 允许 | 允许 | 跳过 (`DRIVER_UNAVAILABLE`) |

#### 2.5 通道存储、合并、重配对与机会主义升级

- **存储与兼容（`mobile/src/store.ts`）**：`SavedComputer` 新增可选 `channels?: StoredChannelEntry[]`（`source: 'host' | 'local'`、`localEnabled?`、`lastAttempt?`）、`localChannelOrder?: string[]`、`channelSyncVersion?: number` 与 `lastGoodChannel?: { id, at }`；`server` 持续镜像排序后首个启用的 `ws-link` URL。缺失 `channels` 的旧数据由 `synthesizeLegacyChannel(server)` 依据 `isLocalRelayHost()` 动态推断 `scope`。
- **重配对与同步合并**：
  - `addComputer(offer, syncedChannels?)` 同 `hostDeviceId` 且 `hostKey` 一致时，保留全部 `source === 'local'` 通道与 `localChannelOrder` 并合入新主机列表；若 `hostKey` 轮换，仍保留 `local` 通道，但重置 `channelSyncVersion` 与 `lastGoodChannel` 并替换全部 `host` 通道。
  - `mergeHostChannels()` 保留 `local` 通道与既有 `host` 条目的 `localEnabled` / `lastAttempt`，移除主机已删除的 `host` 条目并同步清理 `localChannelOrder` 中的失效 ID。
  - `resolveOrderedChannels()` 先过滤禁用项；若存在 `localChannelOrder`，按其索引排前，未在其中的新增主机通道按 `priority ASC, id ASC` 接续；否则按 `priority ASC`（平局 `local` 优先，再按 `id ASC`）稳定排序。
- **网络恢复与安全升级**：
  - `useTeamLink` 与 `handleKeepalive` 监听 `onNetworkChange`：断线退避态恢复联网立即清零定时器从 index 0 重拨；断网且当前在 `wan`/`lan`/`vpn` 通道时主动 `client.probe(3_000)` 加速感知半开断开。
  - 当低优先级通道在线而更高优先级通道变为可用时，执行防抖与保护机制：网络稳定 3 秒、前台 60 秒 / 后台 180 秒迟滞、失败目标 5 分钟冷却，且检查 `hasActiveTransferHolds()`（有分片上传/下载时推迟到 `onTransferHoldsIdle()` 后复检）。
  - **防中继假阳性规则**：非侵入 `probeReachable()` 仅执行 `hello → hello.ack`（绝不发 `connect.request`）并返回 `ProbeReachableResult`（含 `kind: 'direct-host' | 'relay-server' | 'custom'`、`serverVersion`、`rttMs`、`authRequired`）。仅在满足以下之一时才允许优雅切线（`upgrading = true` → `close()` → 0 ms 从 index 0 重拨）：
    1. **端到端直连白名单路径**：通道类型已明确声明并由宿主权威标记为非中继直连（内置 `direct-lan`、`tailscale` 直连、`ssh` 直连，经宿主描述符标明 `capabilities.directHost === true`；或手机本地显式非中继直连驱动 `loopback` / Tier-3A `local-radio`；对 `source === 'host'` 通道若加密 `link-channels` 快照已明确报告 `hostOnline === false` 则仍拒绝），且 `probe.reachable === true && !probe.authRequired && probe.kind === 'direct-host'`。`hello.ack` 中未认证的 `serverVersion`（`ds-bot-direct/` 前缀）仅作为与直连通道声明互相印证的启发式提示，**不能**单独使中继/隧道或未声明为直连的通道绕过 `hostOnline === true` 门禁，也**绝不**将未识别的 `probe.kind === 'custom'` 按“排除 `relay-server`”默认视作直连；或
    2. **中继 / 隧道 / `custom` 统一门禁路径**：凡非上述直连白名单通道，或 `probe.kind` 为 `'relay-server'` / `'custom'`（无论其 `scope` 为 `lan`、`vpn` 还是 `wan`），**一律**要求当前已加密的 `link-channels` 实时快照明确报告该通道在桌面端 `hostOnline === true`，同时 `probe.reachable === true && !probe.authRequired`。
- **生命周期解耦与恢复钩子**：`useTeamLink` 的 `useEffect` 移除对 `computer.server` 的依赖（经 `computerRef` 读取通道配置），防止 `link-channels` 自动同步打断活跃会话；同时暴露 `reconnectNow()` / `onChannelsMutated()`，在用户修改/重排/修复通道后立即重置 `configBlocked = false` 与冷却表并按需触发重连。

### 3. 桌面端多通道并发运行与 `HostLinkHub`

#### 3.1 `HostLinkHub` 与 `HostCarrierSession`（`link/src/host-hub.ts`、`host-tunnels.ts`）

- 将 `HostLink` 与 `DirectHostLink` 中重复的 Noise_IK 响应方握手、隧道状态机与 `CONNECTION_REPLACED` 收口至零 `node:*` 依赖的 `HostLinkHub`（由 `link/src/index.ts` 导出并经 `link/src/node.ts` 复导出），并通过传输无关的 `HostCarrierSession`（`channelId`、`connectionId`、`clientDeviceId`、`clientIdentityKey`、`sendHandshake`、`sendCiphertext`、`close`）解耦 WebSocket 帧与自定义传输。
- **最小权限接入面**：通道适配器与插件仅获得 `HostLinkHubAcceptor`（`hostDeviceId`、`hostPublicKey`、`acceptCarrierSession(carrier)`），不接触私钥或 `DeviceRegistry`。
- **核心协调与入站不变量**：
  - `acceptCarrierSession()` 强制校验 `channelId` 与 `connectionId` 非空、长度 ≤ 128 且不含 `\0`/控制字符，并校验 `deviceIdFor(clientIdentityKey) === clientDeviceId`（不匹配拒绝为 `INVALID_IDENTITY`）。
  - 全部隧道以复合键 `` `${channelId}\0${connectionId}` `` 索引，杜绝不可信中继或插件跨通道碰撞，同时保留原始 `connectionId` 传入 `createNoisePrologue()` 以 100% 兼容 `SecureTransport`。
  - 同一设备在新通道通过 Noise_IK 与 `authorize()` 后，原子驱逐该设备在所有通道上的旧隧道并发送 `CONNECTION_REPLACED`。
  - 跨通道共享全局配额（`maxTunnels: 16`、`maxPendingTunnels: 32`、`maxPendingTunnelsPerDevice: 4`）、`connectedDevices()`（UnifiedPush 离线抑制）、`connectedDeviceChannels()`、`emit(event, data, forDevice?)`、原子吊销 `disconnect(deviceId)`（保持 `revokingWrite` 屏障）、`dropChannelTunnels(channelId)` 与 `stopAll()`。
- `HostLink` 与 `DirectHostLink` 新增可选参数 `hub?: HostLinkHubAcceptor` 和 `channelId?: string`，缺省时内部自建私有 `HostLinkHub`，保持既有行为与测试零破坏。

#### 3.2 `phone.js` 多通道 Reconciler、`direct-lan` 与 `phone.json` v2

- **并发隔离运行时**：`phone.js` 持有单一 `HostLinkHub` 与 `channelRuntimes: Map<string, ChannelRuntime>`（每通道独立持有 `configKey`、`generation`、`instance`、`abortController`、`stopTail`、`status`、`error`、`errorCode`、`diagnostic`、`endpoints`、`retryTimer`）。单通道故障只进入自身退避重试，不影响其他在线通道；全局关闭时并行等待所有 `stopTail`（5 秒硬上限）再 `hub.stopAll()`。
- **Secret Vault 生命周期联动**：启动含 `secret: true` 字段的通道前先 `await rt.loadSecrets?.()`；若 `rt.secretStoreStatus?.().locked === true`，将通道状态置为 `'vault-locked'` 而非误报未配置；订阅 `rt.onSecretsChanged?.(() => reconcile())` 在解锁或更新密钥后自动拉起。
- **避免默认端口冲突**：仅在需要固定端口供外部直连或手敲命令的通道默认使用 `8789`（`direct-lan`、手动 SSH 转发、Tailscale Direct IP）；经本机回环反代/隧道的通道（Tailscale Serve、托管 SSH 反向隧道、插件 `createLocalDirectListener()`）默认 `localPort: 0`（OS 分配空闲端口）。升级迁移时保留历史配置中**显式填写**的 `localPort`；若旧配置未填写 `localPort`，回环反代/托管隧道模式迁移为 `0`（避免多通道并发冲突），手动/直连模式保持 `8789`（关闭 `useServe`/`managed` 且未传新端口时同样回填 `8789`）。
- **新增内置 `direct-lan` 通道**：支持 `bindMode: 'auto' | 'manual'`（默认 `'auto'`）与 `port`（默认 `8789`）。`'auto'` 扫描 `os.networkInterfaces()` 选出活跃的非回环、非链路本地、非 Tailscale 的具体私网地址绑定（严禁 `0.0.0.0` / `::`），按确定性规则排除/降权常见虚拟与容器/隧道网卡（如 `docker*`、`veth*`、`br-*`、`virbr*`、`cni*`、`flannel*`、`calico*`、`kube-*`、`podman*`、`vboxnet*`、`vmnet*`、`vEthernet (WSL*)`、`vEthernet (Default Switch)`、`utun*`、`tun*`、`tap*`、`wg*`、`zt*`、`ham*`、`tailscale*`），避免多网卡桌面环境误绑手机不可达的 Docker/WSL/Hyper-V 虚拟网桥（如 `172.17.0.0/16`）；在物理网卡中按确定性优先级选址（RFC1918 IPv4 `192.168.0.0/16` → `10.0.0.0/8` → `172.16.0.0/12` → 非 Tailscale IPv6 ULA `fc00::/7`，同级按网卡名与地址字典序稳定决胜），多候选网卡或无物理局域网地址时在桌面诊断与配置页列出候选地址并引导用户通过 `bindMode: 'manual'` 显式固定绑定 IP；运行时通过 30 秒接口比对与 listener error 检测应对 Wi-Fi 切换/DHCP 续约（当前已绑地址仍存活时保持不变以防双网卡抖动），重绑后自动广播最新 `link-channels`。
- **`phone.json` v2 与无损迁移**（PR 2 落地时同步就地更新 [远程传输模式](2026-12-05-remote-transports.md) 第 2 节中的标量 `mode` 互斥说明）：
  - Schema 升至 `version: 2`，新增 `channelSyncVersion` 与有序 `channels[]`（`id`、`type`、`pluginId?`、`label`、`enabled`、`priority`、`config`）。
  - 既有 `phone.json` 无 `version` 字段，`read()` 对任意 `version !== 2`（含缺失 `version`）的配置自动触发迁移，按既有 `effectiveMode()` 推断规则将当前模式映射为启用通道，其余已填写的历史通道配置保留为 `enabled: false` 不丢数据。
  - `phone-set` 保持向后兼容，新增本机专用路由 `phone-channel-add`、`phone-channel-update`、`phone-channel-remove`（按符合 `secrets.js` `SECRET_NAME` `/^[A-Z][A-Z0-9_]{0,63}$/` 的无损单射编码派生 Vault 键名：对 `channelId` 与 `fieldKey` 逐字符转义——小写转大写、数字保留、大写转 `_C<X>`、`_`→`_U`、`-`→`_D`、`.`→`_P`、其余 UTF-8 字节 `_X<HH>`，确保单段不含 `__`——拼接为 `LINK_CHANNEL_<ENC_ID>__<ENC_FIELD>`，超过 64 字符上限时回退至隔离命名空间 `LINK_CHANNEL__H_<SHA256(channelId + '\0' + fieldKey) 前 48 位大写十六进制>`；保证 `my-ch`/`my.ch`/`my_ch` 单射互不碰撞，删除时反查该通道声明的 `secret: true` 字段逐键精确清理，严禁按模糊前缀通配符批量删除）、`phone-channel-reorder`、`phone-channel-test`（归属 `phone-*`，远端不可调用）。
  - `remoteState()` 将剥离清单扩展为 `['pairing', 'customServer', 'ssh', 'probe', 'tailscale', 'listening', 'diagnostic', 'channels', 'availableProviders']`；自定义 Relay 与插件诊断统一经过 `redactCustomRelayHost` 与 `rt.redactSecrets?.()` 清洗；`rt.phoneOnCloudAuthChanged` 仅通知 `usesCloudAuth === true` 的通道重连。

### 4. 可插拔通道 SPI（双端三层）与插件治理

#### 4.1 双端三层扩展模型

| 层级 | 桌面端实现 | Android 端实现 | 是否重编 APK | 典型通道 |
|---|---|---|---|---|
| **Tier 1：内置通道统一 SPI** | `direct-lan`、`tailscale`、`ssh`、`custom-relay`、`official-relay` 全部实现 `HostChannelProvider` | 内置 `ws-link` 驱动（`RelayTransport` + `DsBotRelaySockets.kt`）+ `FallbackDialer` | 随主线发布 | 局域网直连、Tailscale、SSH、自建/官方 Relay |
| **Tier 2：桌面运行时插件** | `defineLinkChannelPlugin`（原生插件，调用 `ctx.createLocalDirectListener()` 绑 `127.0.0.1:0`）或零代码 `kind: 'channel-preset'`（`execution: 'data'`），产出 `driver: 'ws-link'` 目标 | **零改动**，内置 `ws-link` 自动覆盖前台、Keepalive 与定期同步 | **否** | Cloudflare Tunnel、FRP、Ngrok、Bore、Headscale、WireGuard、企业 Relay 预设 |
| **Tier 3A：编译期双端原生插件** | 自定义 `HostChannelProvider`，经 `hub.acceptCarrierSession()` 喂入帧 | Expo Config Plugin + Kotlin `NativeModule` + `ClientChannelDriver`（返回 `SecureHandshakeTransport`）与 `*.web.ts` shim | **是** | mDNS (`NsdManager`)、BLE GATT、Wi-Fi Direct、USB AOA、QUIC/WebRTC |
| **Tier 3B：Companion App 回环桥** | 标准 `DirectHostLink` 或任意通道插件 | 独立第三方 APK（ADB reverse、Termux SSH `-L`、Orbot 等）在本机暴露 `ws://127.0.0.1:<port>/v1/link`，手机端添加 `loopback` 通道 | **否** | USB ADB 直连、Termux 隧道、自定义桥接 App |

#### 4.2 协议与 SDK 契约

- **便携客户端 SPI（`link/src/channels.ts`，导出自 `link/src/index.ts`）**：定义 `ChannelNetworkScope`、`ChannelDialSpec`、`ChannelEndpointDescriptor`、`ProbeReachableResult`、`ClientTransportContext`、`ClientChannelDriver`、`ClientChannelRegistry`，并向后兼容扩展 `TransportStats`（`mode` 允许 `'Plugin'` 等可扩展值，附可选 `channelId`/`channelType`/`driver`/`rttMs`）。
- **桌面 Host SDK（`ds-bot/plugin-sdk` 与 `ds-bot/link-channel`）**：
  - `HostChannelProvider`（声明 `type`、`name`、`defaultScope`、`fields`、`supportsWebRemote?`、`usesCloudAuth?`、`multiInstance?`、`validateConfig`、`probe?`、`create`）、`HostChannelInstance`（`start`、`stop`、`status`、`endpoints`、`onChange`、`reconnectNow?`、`test?`）与 `HostChannelContext`（`hub: HostLinkHubAcceptor`、`createLocalDirectListener`、`getSecret` 返回 `ok | missing | vault-locked`、`sanitizeChildEnv`、`pluginDataDir`、`onDispose`、`log`）。
  - **宿主权威赋权**：`HostChannelInstance.endpoints()` 仅返回原始目标 `HostChannelEndpointTarget[]`；最终下发给客户端的 `id`、`type`、`priority`、`enabled`、`capabilities.webRemote` 与 `capabilities.directHost` 一律由 `HostChannelRegistry` / `phone.js` 按 `phone.json` 与 `provider` 权威元信息填充，插件无法篡改优先级、冒充 Web Remote 或伪造端到端直连标识。
  - `defineLinkChannelPlugin(spec)` 强制 `slot: null`、`supportsPerBot: false`、`category: 'connect'`、`execution: 'trusted-worker'`；`defineChannelPreset(spec)` 为纯 Schema 辅助函数（无运行期 `mount()`），面向 `kind: 'channel-preset'`（`execution: 'data'`、`capabilities: []`）。
  - `ctx.sanitizeChildEnv(declaredEnv)` 仅调用 `sanitizePluginEnv(process.env, declaredEnv)`（严格白名单），不混入 `envNullificationOverlay` 以免向直接 `spawn` 的子进程注入空串敏感环境变量。

#### 4.3 融入 `ds-bot/src/host/plugins/` 治理体系

- **启动顺序接线**：`plugins.install(rt)` 提供 `rt.plugins.registerCategoryContext(category, factory)` 与 Cordis 服务 `ctx.provide('dsBotChannels')`（惰性委托给 `rt.phoneChannels`）；随后 `phone.install(rt)` 初始化最小控制面 `rt.phoneChannels` 并注册 `'connect'` 上下文工厂；所有模块安装完毕后 `rt.onPluginsStoreSync()` 统一激活已安装通道插件与预设（修改 `rt` 时同步更新 `rt` 契约类型）。
- **词表与 `kind: 'channel-preset'` 零代码预设闭环**：同步将 `'connect'` 加入 `sdk.js` 的 `PLUGIN_CATEGORIES`、`catalog.js` 分类白名单与 `plugins-page.js` 分类筛选项；`catalog.js` 将合法 `kind` 扩展为 `['dsh', 'mcp', 'channel-preset']`，并为 `channel-preset` 设置独立的空隐含能力列表（`implied: []`）以通过 `tiers.js` 的 `execution: 'data'` 校验；`index.js` 安装时直接校验并写入 `savePluginSnapshot()`（不走 `pluginManager.install()`），在 `securitySpecForTarget()` / `consent.js` 中将规范化预设配置与 `$DSH_SECRET_*` 引用纳入同意指纹（任意漂移触发 `consent-required`），通过 Kill-List 与 Consent 校验后由宿主内置解释器转为 `ws-link` Provider 注册。
- **插件停用/终止/卸载一致性**：插件被禁用、命中 Kill-List、Consent 漂移或卸载时，`phone.js` 立即停止其通道运行时、驱逐隧道并从 `link-channels` 移除；但保留 `phone.json` 中的用户配置条目并在桌面端标为 `'unavailable'`，便于重新启用后无损恢复，仅在用户显式执行 `phone-channel-remove` 时删除配置与 Vault 密钥。

### 5. 配对协议与动态通道同步（`v=1+alt` / `v=2` + `link-channels`）

- **`v=1` 兼容扩展（主方案）**：在现有 `dsbot://pair?v=1&server=...` 上按优先级追加最多 2 个紧凑 `alt` 备用 `ws-link` URL，总长度严格控制在 **≤ 420 ASCII 字符**（按基础 URI 不删减、逐个追加 `alt`、超出 420 字符即确定性丢弃多余 `alt` 的规则生成；桌面端在多地址载荷下使用低密度纠错级别以保持扫码识别率）。`server` 选取可达性最高的在线 `ws-link` 保障旧版 App 零失败配对；`browserUri` 仅由 `supportsWebRemote === true` 的在线通道生成，绝不附带 `alt`。
- **配对后同步与 `v=2` 预留**：新版手机在非 Web / 非浏览器配对成功建立加密隧道后，在关闭前追加 1 次 3 秒超时的 `link-channels` RPC 拉取完整有序列表（失败不阻塞配对）。仅当桌面端无任何 `ws-link` 通道（纯非 WS 通道）时启用 `v=2&ch=<base64url>`，`parsePairingUri()` 同时兼容 `v=1` 与 `v=2`。
- **Phone vs Browser 严格隔离**：`mobile.js` 的 `CAPABILITIES` 新增 `'link-channels'`；宿主在 `phoneRoutes(rt)` 注册只读 `'link-channels'` 真实路由（满足 `phone.test.js` 端点分类守卫），将其加入 `TEAM_ENDPOINTS` 且**绝不加入** `BROWSER_ALLOWED`；`phone.js` 的 `browserFeedPayload()` 显式对 `event === 'link-channels'` 返回 `undefined`，`hub.emit('link-channels', undefined, forDevice)` 仅向 `deviceKindOf(deviceId) === 'phone'` 推送。
- **双端描述符清洗门禁**：桌面端签发与手机端 `mergeHostChannels()` 各自独立校验：每主机上限 12 条通道、单条 JSON ≤ 2 KiB、ID 满足 `/^[a-z0-9][a-z0-9._-]{0,63}$/`、`ws-link` 禁止凭据/控制字符与非 `ws:`/`wss:` scheme，且**禁止第三方桌面插件产出任何回环或未指定地址**：覆盖 `localhost`（含 `*.localhost` 与尾随点变体）、整个 `127.0.0.0/8`、`::1`、未指定地址 `0.0.0.0` / `::` 以及 IPv4 映射/兼容 IPv6 形式（如 `::ffff:127.0.0.0/104` / `::ffff:127.0.0.1`、`::ffff:0.0.0.0`、`::ffff:7f00:1`、`::ffff:0:0`），双端统一复用 `link/src/local-host.ts` 中与 `isLocalRelayHost()` 同等的规范化解析逻辑（`isLoopbackOrUnspecifiedHost()`：去方括号、大小写折叠、严格 `0..255` 八位组与 IPv6 规范化）以防编码绕过并阻止远程主机探测手机本地端口。

### 6. 安全边界（诚实声明）

- **抗 MITM 降级与抗中继 DoS**：每条候选通道均独立执行 `SecureTransport` + `NoiseIkSession` 静态公钥固定（`host.identityKey` + `host.deviceId`），永不降级或接受未认证数据；仅本地不可恢复身份不变量损坏或 Noise_IK 认证完成后的宿主吊销会立即触发 `TerminalAll`。拨号阶段来自未认证线缆的单通道故障——包括中继控制面错误（`UNSUPPORTED_PROTOCOL`、`UNSUPPORTED_VERSION`、`AUTH_INVALID`、`HANDSHAKE_FAILED`）、未认证 `connect.rejected`/`error`/关闭码（`NOT_PAIRED`、`DEVICE_REVOKED`、`PAIRING_REJECTED`）以及中继篡改 `secure.handshake` step-2 或 `connectionId` 引发的 Noise_IK initiator step-2 AEAD 解密失败（包装为 `PEER_IDENTITY_MISMATCH`）——一律立即销毁该通道会话并记录单通道安全/配对警告后**继续回退至后续通道**，确保单个异常、配置错误或受损中继无法阻断手机回退至可信直连通道；仅当全部启用通道均完成尝试且全部命中 `PEER_IDENTITY_MISMATCH` / `DEVICE_REVOKED` / `NOT_PAIRED` / `PAIRING_REJECTED`（`allTerminal === true`）时，才聚合升级为 `TerminalAll`（停止自动重连、清空 `team` 并退出 Keepalive）。
- **按单通道校验 Cloud Auth**：每条 `ws-link` 独立执行 `canSendCloudTokenToRelay(url)` + `resolveRelayTokenIssuer(url)` + `isRelayTrustedForIssuer(...)`，不在权威 Issuer 可信中继清单内的通道永不发送 `accountToken`。
- **桌面插件信任边界**：`trusted-worker` 插件在 Node 宿主同进程运行，具备完整进程权限——针对恶意插件的真正防线是 `tiers.js` + `consent.js` SHA-256 指纹 + `kill-list.js` + 人工审批；`HostLinkHubAcceptor` 属于最小权限与协议正确性边界，不构成进程内对抗沙箱；真正的零第三方代码隔离层级是 `kind: 'channel-preset'`（`execution: 'data'`）。
- **Android 明文策略与双端判定一致**：保持 `DsBotRelaySockets.kt` TLS 策略不放松；`isLocalRelayHost()` 与 `isLoopbackOrUnspecifiedHost()` 抽至 `link/src/local-host.ts`（去方括号、大小写不敏感、严格 `0..255` IPv4 八位组与 IPv6 规范化，覆盖 loopback `127/8`、`0.0.0.0`/`::`、IPv4 映射 IPv6、RFC1918、`169.254/16`、`100.64.0.0/10`、IPv6 ULA）并配双端一致性测试。
- **CSWSH 与私网拓扑保护**：`DirectHostLink` 与 `createLocalDirectListener()` 恒拒 `Origin` 头（HTTP 403）；`remoteState()` 剥离本地配置、诊断与监听详情。

### 7. 界面与交互

- **桌面端两页分工（复用 `ds-bot/src/client/ui/index.js` 标准载体）**：
  - `Settings → Plugins`（`plugins-page.js`）：新增 `connect` 分类；通道插件使用累加式 `Switch`，展示执行层级（`data` / `trusted-worker`）、Consent 指纹与 Kill-List 状态，启用后提供 `Configure` 跳转。
  - `Settings → Connect → Phone`（`phone-page.js`）：用有序通道列表（`↑/↓` 排序、状态指示、启停 `Switch`、`Collapse` 声明式渲染 `provider.fields`、单通道 `Test` 与底部 `+ Add channel` `PopoverMenu`）替代原 4 选 1 `Segmented`；维持单一主二维码（附主地址与备用通道数提示）与已连接设备活跃通道标示。
- **移动端配置入口（零触碰 `Chat.tsx` / `composer.tsx` 密封区，零新增 `*Dock`/`*Strip`/`*Banner`）**：
  - `Settings → Computers` 行副标展示活跃通道简标，点击进入基于 `settings-primitives.tsx` 的 `ComputerChannels.tsx`（所有交互控件 `minHeight >= 44`），支持调整顺序、单通道开关、查看上次失败码与耗时、添加本地/Companion 回环通道，以及非侵入 `Test order`（明确区分 `Computer reachable`、`Relay reachable`、`Sign-in required` 与 `Skipped`）。
  - `Account.tsx` 按优先级选择首个 `canSendCloudTokenToRelay` 通过的通道（优先 `authFailure.url`），无匹配时回退至 `DEFAULT_CLOUD_AUTH_ISSUER`。

### 8. 分阶段实施路线

| 阶段 | PR 范围 | 核心交付与验证门禁 |
|---|---|---|
| **PR 1** | `link/` 协议演进、`HostLinkHub`、`FallbackDialer`、`local-host.ts` 与重建 `ds-bot/link.js` | `AbortSignal` 穿透、Noise initiator MITM 包装、复合键隔离与跨通道 `CONNECTION_REPLACED`、`v=1+alt`/`v=2`、`FallbackDialer` 全分类单测（含单通道未认证错误回退与 `allTerminal` 聚合升级）；通过 `link` + `ds-bot` + `mobile` 校验。 |
| **PR 2** | 桌面端多通道并发引擎、`phone-channels/`（5 内置通道含 `direct-lan`）、`phone.json` v2、`link-channels` 同步 | 并发 reconcile、端口 `0` 防冲突、`direct-lan` 自动私网绑定与轮换、v1→v2 迁移、`vault-locked`、`remoteState()` 脱敏、`rt-contract` 与 `smoke.mjs`。 |
| **PR 3** | 桌面端通道插件 SPI 与 `ds-bot/src/host/plugins/` 治理集成 | `defineLinkChannelPlugin`、`defineChannelPreset`、`ctx.provide('dsBotChannels')`、`channel-preset` (`data`) 闭环、宿主权威赋权、`sanitizePluginEnv` 与停用/卸载一致性测试。 |
| **PR 4** | Android `DsBotNetworkModule.kt` 与 `FallbackDialer` 全 4 处入口接入 | 4 处入口接入、回调注销防泄漏、修复 `configBlocked` 与 `handleKeepalive` 死循环、`hasDialableChannel`、`Pair.tsx` 同步、`isLocalRelayHost` 双端一致与 Web 编译检查。 |
| **PR 5** | 桌面端与移动端极简配置 UX | `Plugins`（`connect` 分类）+ `Connect → Phone` 有序列表与声明式表单；移动端 `ComputerChannels.tsx` 与 `Test order`；Light/Dark 截图与 UI/架构守卫零违约。 |
| **PR 6** | 机会主义高优先级升级与通道插件开发文档 | 防抖/迟滞/`transfer-hold` 保护与直连白名单/`hostOnline` 安全升级逻辑；补齐 Tier 2 / Tier 3A / Tier 3B 插件文档与示例。 |

## 不做什么

- 不做 Happy-Eyeballs 并发竞速拨号。
- 严禁 Android 运行时下载 JS `eval()` 或动态加载第三方 DEX / `.so`。
- 不修改或 patch DSH 本体，不改动面向 `dsh-go` 的 `ds-bot/src/host/remote.js`，不改变离线 UnifiedPush 加密格式（`link/src/push.ts`）。
- 不在首期给 Web Remote (`/web/`) 引入多通道切换。
- 不允许 Tailscale 启用 `funnel`，不允许直连监听 `0.0.0.0` 或 `::`。

## 已知限制

- 桌面端 `trusted-worker` 通道插件与宿主同进程运行，不构成对抗恶意代码的进程隔离，安全边界与 [Bot 插件体系与面板](2026-11-22-bot-plugins.md) 第 7 节一致；零第三方代码隔离仅适用于 `kind: 'channel-preset'`（`execution: 'data'`）。
- 手机端非标准原生协议（Tier 3A，如 mDNS / BLE GATT / Wi-Fi Direct / USB AOA / QUIC）仍需通过 Expo Config Plugin 随 APK 重新编译；免重编场景通过 Tier 2（桌面产出 `ws-link`）或 Tier 3B（独立 Companion App 暴露本机 `127.0.0.1` 回环桥）承接。
- iOS 与 Web 端无原生网络类型事件，网络预过滤按 `known: false` 采取 fail-open 策略，依靠单通道时间预算按序回退。
- `v=1` 配对二维码为保证低端机扫码识别率，最多附带 2 个 `alt` 备用 `ws-link` URL，其余通道依赖配对后加密 `link-channels` RPC 补齐。
- 移动端 `localChannelOrder` 仅在本地生效，不回写桌面 `phone.json`。

## 变更

- 2026-12-27：定案 Android 端按序多通道 Fallback 引擎、桌面 `HostLinkHub` 多通道并发、双端三层可插拔通道插件 SPI 与 6-PR 分阶段落地路线。
- 2026-12-28：收紧拨号错误分类（中继控制面与未认证单通道安全/配对拒绝不中断回退、按 `allTerminal` 聚合升级，闭环抗中继 DoS）、`probeReachable()` 端到端直连白名单与 `custom` 门禁、`direct-lan` 虚拟网卡排除与确定性选址、Secret Vault 单射键名编码及回环/未指定/IPv4 映射 IPv6 清洗范围。
