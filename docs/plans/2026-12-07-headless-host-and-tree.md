# 无界面宿主与 Bot 机器树

- 日期：2026-12-07
- 状态：提案，待维护者确认；不代表现行行为。
- 相关：[桌面应用](2026-10-16-desktop-app.md)、[桌面应用自己的界面](2026-11-21-own-frontend.md)、[远程传输](2026-12-05-remote-transports.md)、[浏览器远程客户端](2026-11-17-web-remote.md)、[对外统一 API](2026-11-21-external-api.md)
- 参考：klarkxy/astra-gemini（Apache-2.0）的树状组网（`src/tree.mjs`）、牵线与中继（`src/remote.mjs`、`src/rendezvous.mjs`）、公钥派生地址（`src/identity.mjs`）。只借设计思路，不复制代码。

## 为什么

- 现在 DS Bot 只能以桌面应用或 DSH 插件的形式运行。`ds-bot` CLI 只是一个连本机回环 API 的客户端；Docker 跑的是 `dsh --profile web` 插件版，用的是 DSH 网页前端，也没有 Bot 浏览器。桌面应用的引擎进程入口（`app/src/host.mjs`）当前只按桌面子进程生命周期设计：引擎本身可在 plain Node 运行，但入口缺少无 IPC 时的信号关闭、pidfile、状态/停止命令和日志管理语义。
- 用户需要在 VPS、NAS、公司电脑等多台机器上各跑一个 Bot 团队，并在同一个终端里管理所有机器的 Bot。
- 现有的远程链路（配对、Noise IK 端到端加密、四种传输方式）只服务手机和浏览器，不能连另一个 DS Bot。对外 API 默认仅监听回环地址（非回环绑定需在设置页二次确认）、只用 Bearer Token，且刻意不开放删 Bot、改隐私开关、读写 Secrets 明文和远程管理 Token 等完整团队管理能力，不适合做跨机器管理。

核心取舍：
- 一份引擎启动代码，供桌面应用、`serve` 和 Docker 三种形态共用。
- 机器之间组成一棵树，只有一个根；连接方向和权限分开，树里任何一台机器都可以给自己的子树当中继。
- 复用现有远程链路的加密实现；树入网和手机、浏览器配对相互独立。

## 拟议行为

### 1. 术语

| 术语 | 含义 |
|---|---|
| 机器（Host） | 一个持有 `state.lock` 的 DS Bot 宿主，形态可以是桌面应用、`serve` 或 Docker。一个 `DSH_HOME` 只对应一台机器。 |
| 根（Root） | 全树唯一的管理员，用唯一的根密钥表示身份。根本身也是一台机器，通常是用户的桌面应用。 |
| 节点 | 树里除根以外的机器。节点只维护自己的 Bot，并给自己的子树当中继。 |
| 本机所有者 | 能直接操作某台机器本地界面或 CLI 的人。 |
| 上级 / 下级 | 树里的父子关系，只用于路由，**不代表权限**。 |

### 2. `ds-bot serve`

- 把 `app/src/host.mjs` 的 `bootHost` 和 `app/src/profile.mjs` 的启动部分拆成一个和 Electron 无关的模块，由 Electron 外壳、`serve` 和 Docker 共用。引擎仍然只通过 `@deepseek-ai/dsh/profile-boot` 启动，不修改 DSH。
- 共享引擎启动，保留两种宿主生命周期。桌面应用仍只绑定 `127.0.0.1`，通过 IPC 发送现有的 `ready`（含已认证的回环 URL 和注入项），并通过 IPC 关闭；不读取无界面宿主的监听参数。
- 仅无界面宿主接受 `--bind`、`--port` 和 `--ui`（`ds-bot serve` 只启动本机宿主，不接受机器选择参数 `--host <path>`）。默认绑定 `127.0.0.1`；`--ui none` 不提供网页界面，仍在回环地址保留引擎服务和连接，`--port` 指定引擎端口；`--bind` 只适用于 `--ui web`，与桌面 profile 硬编码的 `127.0.0.1` 和空 `trustedHosts` 分离，由无界面启动参数按需注入绑定地址、`trustedHosts`（`DSH_TRUSTED_HOST`）并交付一次性 `?token=` 登录 URL（不经桌面打码日志或 IPC）。无 IPC 时用 SIGINT/SIGTERM 正常关闭，用退出码报告结果，写 pidfile，日志输出到 stdout，也可以写到 `<bot-home>/logs/host.log`。
- 一次性 `?token=` 登录 URL 的交付与日志边界：
  - 持久化日志文件 `<bot-home>/logs/host.log` **始终对 `token=` 打码**（与桌面端 `app/src/host-process.mjs` 一致），绝不把未消耗令牌写入宿主自带的磁盘日志文件。
  - 前台 CLI 与 Docker 容器运行 `--ui web` 时，启动后将一次性 `?token=` 登录 URL 打印到进程 stdout 一次（保持 `docker compose up -d` 后通过 `docker compose logs ds-bot` 获取链接以及 `docker/test.mjs` 的既有行为；当 `--bind 0.0.0.0` 或 `DSH_HOST=0.0.0.0` 通配监听时，stdout 输出的登录链接主机名仍格式化为 `127.0.0.1`，例如 `http://127.0.0.1:3080/?token=...`，以兼容 `docker/test.mjs` 的字面量匹配和用户直接复制登录的体验；需在文档中明示可见性边界：能读取容器 stdout 日志者在该一次性令牌首次登录失效前可见）。
  - systemd / launchd 等会把 stdout 落盘到持久化系统日志的守护部署，示例配置启用 `--no-log-token` 禁止向 stdout 打印令牌，本机所有者改用 `ds-bot serve login-url [--home <dir>]` 从受 `0600` 权限保护的 `<bot-home>/run/` 本地运行时通道/临时文件读取当前未消耗的一次性登录 URL（首次登录或宿主退出时立即失效并清理）。
- 命令：
  - `ds-bot serve [--home <dir>] [--bind <addr>] [--port <n>] [--ui none|web] [--no-log-token] [--link-listen <addr>]`
  - `ds-bot serve status|stop|login-url`
  - `ds-bot init`：首次配置，模型 Key 从交互输入或环境变量读取；可选从 `~/.dsh` 只读导入团队，导入规则和桌面应用相同。
- 仓库附 systemd 和 launchd 的配置示例（默认带 `--no-log-token`，配合 `ds-bot serve login-url` 获取登录链接）。加密 Secrets 的解锁沿用 `DS_BOT_SECRETS_PASSPHRASE(_FILE)`。

### 3. 能力声明

宿主启动时上报自己能做什么，界面、工具列表和权限策略都按这份声明来，不再分散判断 `DS_BOT_APP`；第 1 阶段同步审计并收口既有的平行桌面形态判定分支（包括 `ds-bot/src/host/browser.js` 中的 `ctx.get?.('profileContext')?.name === 'desktop'` 与 `ds-bot/src/host/workspace-panel.js` 中的 `rt.config?.ownWindow === true`），统一改为读取宿主能力声明。

| 能力 | 桌面应用 | serve / Docker |
|---|---|---|
| Bot 浏览器 | Electron 视图 | 无窗口 Chromium（经 `browser-plugins` 的 `connectCdp`），可选安装 |
| 电脑操控、ChatGPT 登录、系统通知、文件夹选择器 | 有 | 关闭 |
| `app/ui` 网页界面 | 窗口 | `--ui web` 时和引擎同一个端口 |
| 树链路监听 | 独立配置 | 通过 `--link-listen` 显式启用，使用独立端口 |

### 4. Docker

- 镜像入口改为 `ds-bot serve --ui web`，复用 `ds-bot` 界面，并通过无界面宿主的监听参数（`--bind` / `DSH_HOST`）、`trustedHosts` 注入（`DSH_TRUSTED_HOST`）和启动时 stdout 打印的一次性 `?token=` 登录 URL（在默认 `DSH_HOST=0.0.0.0` 监听下仍以 `http://127.0.0.1:<port>/?token=...` 输出，兼容 `docker/test.mjs`）维持 `docker compose up -d` + `docker compose logs ds-bot` 的现有访问登录方式（不沿用桌面 profile 钉死的 `127.0.0.1` 与 IPC 令牌通道；`<bot-home>/logs/host.log` 仍始终对 `token=` 打码）。
- 现有的 `/data/profiles/web` 在首次启动时迁移一次，迁移前留下备份。`PUID/PGID`、`--bind`/`DSH_HOST`、`/workspace`、`DSH_TRUSTED_HOST` 的约定保持不变。
- 插件版（装在 DSH Desktop 或 DSH Web 里）继续支持，但不再是 Docker 的默认形态。

### 5. 拓扑与传输

- **连接方向和权限分开。** 逻辑树由根签发的成员证书决定；每条边的物理连接，哪一端能被连上就由哪一端监听，另一端拨号。
- **每条边有两种接入方式：**

| 方式 | 谁监听 | 适用场景 |
|---|---|---|
| 上行接入 | 上级 | 上级有公网、Tailscale 或 SSH `-R` 地址，下级在 NAT 后面 |
| 下行接入 | 下级 | 下级是 VPS 或 Docker，有可达地址，上级在 NAT 后面 |

  上行和下行使用同一树协议。实现须为宿主提供树链路的监听端和拨号端；现有 DirectHostLink 只监听，现有 HostLink 则是宿主向手机 Relay 建立的控制连接，两者不能直接充当宿主对宿主的拨号端。
- **独立监听：** `--link-listen` 只开启树监听，端口独立于引擎、网页界面和手机 DirectHostLink。树链路可经 Tailscale 或 SSH 隧道到达，也能和任何已选的手机传输模式并行，无需切换现有的四选一设置。第三方 Relay 兜底须先确认 Relay 支持树连接双方的角色；不假定现有 Relay 无需修改即可使用。
- **中继：** 树里任何一台机器都给自己的子树当中继。消息按不透明的路由 ID 路径寻址；中间节点只读外层路由头，内层是根和目标机器之间的端到端加密数据。
- **直连升级：** 根可以请目标机器给出候选地址（局域网 IP、Tailscale IP、UPnP 外部地址）和一张一次性票据，尝试直连。超时就回退到树中继，并在冷却期内不再尝试。
- 心跳 25 秒一次，连续 3 次收不到就断开。被对方用 1008 拒绝时不自动重连。协议版本不一致时直接拒绝。

### 6. 身份与入网

- 每台机器都有设备身份密钥，复用现有链路的 X25519 / Noise IK（`Noise_IK_25519_ChaChaPoly_SHA256`）密码套件；机器 ID 由该 32 字节 X25519 公钥派生。X25519 只用于 ECDH 与 Noise IK 静态密钥认证，**不做数字签名**；私钥持有性由 Noise IK 握手本身证明。因现有 `link/src/noise.ts` 的 `NoiseIkSession` 按一对一配对在构造时固定单一 `expectedRemoteStatic`，且 `activeCipher`、`activeHash` 目前为模块私有未导出、也未暴露对端静态公钥 `rs` 与握手哈希 `h`，第 5 阶段实现树传输时须先在 `link/src/noise.ts` 导出共享加解密原语或通用多对端 Noise IK 握手工厂（继续复用 `node:crypto` 原生加速，不另写平行适配层）：拨号方（initiator）在握手前固定监听方 X25519 公钥，监听方（responder）在 Message 1 解密获得拨号方静态公钥 `rs`，并在握手完成后导出已认证的 `rs` 与握手哈希 `h` 供上层认证校验。
- 根额外持有一把**唯一的**根签名密钥（Ed25519），只保存在根机器上并静态加密，不能导出，也不能在多台设备上共用；Ed25519 只用于邀请、成员证书、撤销清单与管理指令签名，不承担树链路的 ECDH。根本身没有上级签发的成员证书，因此根用根签名密钥给自己签发一张固定的**根身份证明**（含根机器 ID、根 X25519 公钥 `rootX25519Pub`、Ed25519 公钥与绑定自签），作为根在 `node/hello` 中的对等身份证明；多跳节点同时经由根签名的邀请、成员证书与 `node/join_ack` 获取并固定经根 Ed25519 认证的 `rootX25519Pub`，无需与根直连即可建立到根的端到端加密通道。
- 入网与首张证书签发流程：
  1. 根签发一张一次性邀请（带唯一 `inviteId` 与过期时间），由**两段各自独立的根 Ed25519 签名结构**组成，避免外层验签与隐藏明文 `inviteId` 冲突：
     - **外层准入票据（`admissionTicket`，根 Ed25519 独立签名）**：仅包含根 Ed25519 验证公钥、**授权上级的机器 ID、授权上级 X25519 公钥和授权上级路由 ID 的绑定**、过期时间 `expiresAt` 以及对 `inviteId` 的加盐单向承诺哈希 `inviteCommitment = H(inviteId || salt)`（**不含明文 `inviteId`**），供授权上级独立验签与限流。
     - **内层邀请载荷（`invitePayload`，根 Ed25519 独立签名）**：包含明文 `inviteId`、承诺盐值 `salt`、上级路径、根 Ed25519 验证公钥、**根 X25519 公钥（`rootX25519Pub`）**、授权上级绑定、过期时间及可选的上级可达地址。整份邀请可以显示成二维码、链接或文本码。
  2. 新机器的本机所有者在本地确认（`ds-bot tree join <code>` 或设置页），确认后机器验签两段根签名并核对 `H(inviteId || salt) === admissionTicket.inviteCommitment`，固定根 Ed25519 公钥、`rootX25519Pub` 与授权上级绑定，进入待领证的"已被采纳"状态。
  3. **引导领证（Bootstrap）：**
     - **上行引导（默认）：** 新机器以授权上级的 X25519 公钥作为外层 `rs` 发起外层 Noise IK 连接到授权上级的树监听端口，握手后发送 `node/join` 帧。为防止被攻破的授权上级截获明文 `inviteId` 或替换新节点的 `(machineId, x25519Pub)` 实施 MITM，**`node/join` 的核心载荷（`invitePayload` 含明文 `inviteId` 与 `salt`、`machineId`、`x25519Pub`、预期 `parentId` 与时间戳）必须用邀请中固定的 `rootX25519Pub` 向根做端到端加密**（内层 Noise IK / 密封信封，静态 `prologue` 绑定 `DS-BOT-TREE-JOIN\0v=1` + 根 Ed25519 公钥 + `parentId`）；外层只向授权上级出示独立签名的 `admissionTicket`（不含明文 `inviteId`），授权上级可直接用根 Ed25519 公钥验签 `admissionTicket`、核对自身绑定与过期时间，并按 `inviteCommitment` 与外层握手 `rs`/`h` 做 DoS 过滤与限流。授权上级将密文与 `admissionTicket` 原样经树链路转发至根；根解密并核验两段根签名一致、`H(inviteId || salt) === admissionTicket.inviteCommitment`、`inviteId` 未使用且未过期、且内层 `x25519Pub` 与内层发件方静态公钥一致。**若邀请曾通过中间节点转交，或在任何需要抵御“已获知邀请码的被攻破上级”的场景中，根在签发首张成员证书前还须在根端展示新节点的短身份指纹 / SAS（由 `machineId`、`x25519Pub`、`inviteId` 派生），由根所有者带外核对确认**（与纯下行 CSR 确认一致），防止观察过邀请码的中间节点抢注替换公钥。确认通过后，根签发首张**成员证书**并端到端加密封装在 `node/join_ack` 中经上级返回（同时向授权上级下发该下级的公开公钥记录以备日后下行拨号）。新机器验签并落盘证书后，即可用正式 `node/hello` 接入。
     - **纯下行引导（新机器可被上级拨通但无法直连上级）：** 新机器在本地确认邀请后导出带自身机器 ID、X25519 公钥和 `inviteId` 的入网请求（CSR）交由根带外确认；根核对新节点短指纹后签发首张成员证书并下发给新机器与授权上级，随后由授权上级按成员证书中的下级 X25519 公钥发起下行接入。
  4. **成员证书与持续验收：** 成员证书包含机器 ID、机器 X25519 公钥、自身路由 ID、**根 X25519 公钥（`rootX25519Pub`）**、**授权上级机器 ID、授权上级 X25519 公钥与授权上级路由 ID**、单调递增的证书序号 `certSeq` 和较短的有效期 `notAfter`（例如 24 小时至 7 天，在线自动续期，以缩短被撤销中间节点在离线子树中的可冒充窗口），由根签名。上级仅在证书由根签发、与自身机器 ID/公钥相符、未过期、且**未出现在本机持久化撤销清单中**时接受下级连接。多跳节点凭证书中认证的 `rootX25519Pub` 在 `route/frame` 内层与根建立端到端 Noise IK 会话（静态 `prologue` 为 `DS-BOT-TREE-E2E\0v=1` + 根 Ed25519 公钥），用于加密 `node/register` 子树摘要、`node/cert_renew` 与全部管理 RPC，中间节点全程不可见明文。
  5. **证书续期与子树重挂：** 成员证书到期前，在线节点通过树链路向根发起续期请求（`node/cert_renew` / 端到端加密 RPC），根确认节点未被撤销后签发新 `certSeq` 与新有效期的证书；若节点离线超过有效期，须重新通过根签发的新一次性邀请与 `node/join` 领证。若中间节点被撤销或下线导致子树离线，根可向子树顶节点签发绑定新上级 `(newParentId, newParentX25519Pub, newParentRouteId)` 且 `certSeq` 更高的新成员证书（离线时通过新一次性重挂邀请在本地确认领证）；其下属子节点的证书仍指向该顶节点，顶节点重新连上新上级后整棵子树自动恢复在线。
  6. 中间节点可以转交邀请，但新机器固定的始终是根公钥；邀请中携带的上级公钥绑定只能由根重签更新，中间节点转发时不能篡改。
- 一台机器同一时间只能被一个根采纳。被另一个根采纳前，必须先在本机解除绑定。
- 根本身不能被别的根采纳。节点不能签发邀请，也不能成为本地根。

### 7. 权限

- **根拥有完全管理权限**，能管理和操作任何机器上的任何 Bot：查看、对话、新建、修改、删除 Bot 和群，修改设置，处理审批、回答提问，邀请下级，移除子树。
- **节点只维护自己的 Bot。** 除了转发密文，节点看不到、也操作不了任何其他机器上的 Bot。
- **中间节点什么也不知道。** 它们只看到下级的不透明路由 ID 和在线状态，看不到下级的机器名、Bot、群、消息或子树结构。子树摘要加密给根，经中间节点原样转发。
- 每条管理指令都带根签名、序号和时间戳；目标机器验签后才执行，中继伪造或重放的指令会被拒绝。验签之后，目标机器仍按树协议中 `root` 角色的独立白名单执行，不经过手机或浏览器的设备白名单。
- Secrets：根可以写入和替换 Secrets，但和 DS Bot 的其他入口一样，Secrets 明文不会通过任何远程链路回传。
- 本机所有者始终能在本机解除和根的绑定，因为机器在他手里。

| 操作 | 根 | 本机所有者（对自己的机器） | 中间节点（对子树） |
|---|---|---|---|
| 查看、对话、新建、修改、删除 Bot 和群 | ✅ 任意机器 | ✅ | ❌ |
| 处理审批、回答提问 | ✅ 任意机器 | ✅ | ❌ |
| 写入 Secrets | ✅ | ✅ | ❌ |
| 远程读回 Secrets 明文 | ❌ | 只能在本机 | ❌ |
| 邀请下级、移除子树 | ✅ | ❌ | 只能转交 |
| 解除和根的绑定 | ✅ | ✅ | ❌ |
| 看到子树的元数据 | ✅ | — | ❌（只有路由 ID 和在线状态） |

### 8. 撤销与根丢失

- 每个节点在本地持久化一份带根签名的**撤销清单**（记录被撤销的 `machineId` 及/或最低有效 `certSeq`，附带单调递增的根签名 `revocationVersion`）。
- 根移除某台机器后，递增 `revocationVersion` 并下发带根签名的 `node/revoke`；各级节点收到后立即落盘持久化，上级断开被撤销下级的连接并在后续握手中（即使重启后）拒绝其凭未过期旧证书重新接入。
- 若某台上级或下级在 `node/revoke` 下发时处于离线状态：该上级重新连上其父节点/根时，会在 `node/hello` / `node/register` 同步阶段按 `revocationVersion` 补拉缺失的根签名撤销增量并落盘，随后立即断开并拒绝离线期间已被撤销的下级连接。被撤销节点的整棵子树随之离线，直到根按第 6 节流程为子树顶节点签发绑定新上级的新成员证书或重挂邀请。
- **撤销传播的信任边界与短证书缓解：** 树内 `node/revoke` 沿父子链路下发，若被攻破且已被撤销的中间节点 `M` 拒绝向其子树转发 `node/revoke` 并在诚实子节点重连时上报旧的 `revocationVersion`，诚实子节点在离线/分区子树内无法经树链路得知 `M` 已被撤销（根自身及其上级会立即停止向 `M` 路由和发送端到端管理指令，因此 `M` 无法影响根或其他分支）。为收缩该边界，成员证书统一采用较短有效期（如 24 小时至 7 天，在线自动经 `node/cert_renew` 续期），把被撤销父节点在离线子树内的最大可冒充窗口严格限制在剩余证书有效期内；如需立即隔离，根所有者也可直接为子树顶节点下发重挂新上级的新证书或在本机解除绑定。
- 根密钥丢失后，每台机器都要在本机解除绑定，再接受新根的邀请。不提供远程找回。

### 9. 树协议帧

下表是独立树协议的帧，不发送到手机或浏览器使用的 `/v1/link`。树监听使用独立端口，用 Noise IK 静态密钥认证加双向成员证书（根出示自签身份证明）鉴权，不扩展现有控制帧解析器或 `DeviceRegistry`；`root` 是树角色，不是新的手机配对设备类型。复用 Noise IK 套件和内层 RPC，不代表复用外层帧或配对流程。

树链路的认证分为 **Noise IK 传输握手** 与 **握手后 `node/hello`（或首次入网 `node/join`）** 两层，严格避免把握手后才能得知的信息塞入 `prologue`：

1. **Noise IK 握手与最小静态 `prologue`（按拨号方 / 监听方区分）：**
   - `prologue` **仅包含握手前全树一致的静态常量**：协议域与版本号（例如 `DS-BOT-TREE\0v=1`）+ 固定的根 Ed25519 公钥。**绝不把对端机器 ID、未知拨号方 X25519 公钥、证书哈希或连接方向（`uplink`/`downlink`）放进 `prologue`**。这样中间节点仅需单个 `--link-listen` 端口，就能同时受理多个下级的上行接入、上级的下行接入以及新节点的 `node/join` 入网请求，且证书续期不会导致 Message 1 解密失败。
   - **拨号方（initiator）**在发送 Message 1 前必须按连接目标固定监听方的 X25519 公钥作为 `rs`：上行接入（下级拨上级）取自身邀请或成员证书中的 `parentX25519Pub`；下行接入（上级或根拨下级）取根下发的该下级成员证书/对等记录中的 `x25519Pub`。
   - **监听方（responder）**不在握手前假定单一对端公钥，而是通过 Noise IK Message 1 解密并验证拨号方对静态公钥 `rs` 的持有性，握手完成后将认证得到的 `rs` 与本次 Noise 会话的握手哈希 `h` 交给上层 `node/hello` / `node/join` 校验（无需也不允许 X25519 签名挑战）。
2. **握手后双向 `node/hello` 与按边角色对称校验（通道绑定 + 撤销校验）：**
   - Noise 握手完成后，双方在加密通道内各自发送一次 `node/hello`：内容包括协议版本、`machineId`、本边声明的树角色（`parent` 或 `child`）、本地 `revocationVersion`、本次 Noise 会话的握手哈希 `h`（显式 channel binding），以及身份凭证（非根节点出示根签发成员证书；根出示第 6 节的根自签身份证明）。
   - 双方按**声明的边角色**对称校验（无论谁拨号、谁监听；若双方声明同一角色直接拒绝）：
     - **通道绑定与私钥持有性（双方必检）：** `node/hello.handshakeHash` 必须等于本端 Noise 会话握手哈希 `h`；对方身份凭证中的 X25519 公钥必须等于本端 Noise 会话认证得到的对端静态公钥 `rs`。因攻击者没有 `rs` 私钥且无法在其他会话伪造相同 `h` 与 AEAD 会话密钥，将 `node/hello` 或证书转发到其他连接必然校验失败。
     - **扮演 `child` 的一端核验声称 `parent` 的对端：** 若对端是根，用本地固定的根 Ed25519 公钥验签其根自签身份证明，并确认自身成员证书中的 `parentId` / `parentX25519Pub` 指向该根；若对端是中间节点，验签其根签发成员证书（未过期、未在本地持久化撤销清单中），并核对对端证书中的 `machineId` / `x25519Pub` 等于**自身成员证书**中绑定的 `parentId` / `parentX25519Pub`（因此在下行接入由下级监听、中间节点或根拨号时同样成立，不会误用对端证书的父节点字段）。
     - **扮演 `parent` 的一端（含根）核验声称 `child` 的对端：** 验签对端根签发成员证书，确认未过期、**未在本地持久化撤销清单中**，且对端证书中的 `parentId` / `parentX25519Pub` 等于自身的 `machineId` / `x25519Pub`。

| 帧 | 方向 | 内容 |
|---|---|---|
| `node/join` / `node/join_ack` | 新节点 ↔ 授权上级（经树转发至根） | 首次入网引导：新节点外层出示独立根签名的 `admissionTicket`（仅含上级绑定、过期时间与 `inviteCommitment`，不含明文 `inviteId`，供上级独立验签与限流），内层用 `rootX25519Pub` 将独立根签名的 `invitePayload`（含明文 `inviteId`、`salt`）及 `machineId`、`x25519Pub`、`parentId` 端到端加密发往根；根核验两段签名、`inviteCommitment` 绑定与一次性 `inviteId`（经中继转交或防抢注场景先经根端 SAS 指纹带外确认）后签发含 `rootX25519Pub` 的首张成员证书并加密返回 |
| `node/hello` | 双向（各自发送一次） | 协议版本、`machineId`、声明的边角色（`parent` / `child`）、本地 `revocationVersion`、Noise 握手哈希 `h`（channel binding）、成员证书或根自签身份证明；双方互验根签名、未过期、未撤销、凭证公钥 `=== Noise rs`、握手哈希 `=== h` 与边角色父子绑定 |
| `node/register` | 下级 → 上级 | 子树的路由 ID、在线状态、加密给根的子树摘要，以及与上游对齐撤销版本所需的 `revocationVersion` |
| `node/cert_renew` | 节点 ↔ 根（经树转发） | 证书到期前续期或重挂新上级时，根签发更高 `certSeq` 新成员证书的请求与回执 |
| `node/heartbeat` / `node/heartbeat_ack` | 双向 | 心跳 |
| `route/frame` | 沿路径转发 | 外层是 `{ path, seq }`，内层是端到端加密的 RPC，复用现有 `RpcClient` |
| `tunnel/offer` / `tunnel/answer` | 根 ↔ 目标 | 直连候选地址和一次性票据 |
| `node/revoke` | 根 → 子树 | 带根签名和单调 `revocationVersion` 的撤销记录（各节点持久化落盘，离线重连后按版本补齐增量） |

### 10. 统一终端

- 只有根上的终端会把整棵树展示成"机器 → Bot / 群"；节点上的终端只显示本机。
- 客户端加 `HostRegistry`，每台机器对应一种传输（本地走回环地址，远程走树链路）。选中远程机器后，统一终端必须区分 **JS 发起的同源通道** 与 **浏览器原生加载资源**，分别完成按目标机器的路由：
  - **JS 同源通道（走 `HostRegistry` 传输接口）：** 覆盖 Bot 视图的 `POST api/bot`、SSE 流通道（`api/bot/feed`、`api/bot/session`）以及 `upload.js` 直接用 XHR 发出的 `POST api/bot/upload`，统一抽成按当前选中机器路由的传输接口（`mobile/` 已经在用同一批接口走远程链路）。
  - **浏览器原生加载资源（走根宿主本地隔离代理）：** 现有 `ds-bot/src/host/side-app.js` 的 `frameUrl` 用宿主自身 `webServer.getOrigin()` 拼绝对地址（包装层 HTML 的内层 `<iframe src>` 与 `frame-src` CSP 也绑定到请求 origin），而 `ds-bot/src/client/canvas-app.js` 的 `frameSrc()` 仅当 `parsed.hostname` 属于回环地址（`LOOPBACK_HOSTS`）时才把异 origin 的 `/api/bot-canvas/` 改写成相对当前页面 origin 的路径（非回环 origin 如 `--ui web --bind 0.0.0.0` 或反向代理下会原样保留远端 origin）；同时 `workspace-panel.js` / `file-preview.js` 的 `<img>`/`<video>`/`<audio>` `src` 与下载链接使用相对路径 `api/bot/workspace-media?token=...`。这些浏览器原生加载不能靠 JS 传输接口拦截，若直接传给 `frameSrc()` 或按相对路径解析，在远端回环地址时会误打到根宿主本机，在远端非回环 origin 时则会绕过根代理并受 `frame-src 'self'` 拦截。因此：
    - **统一客户端路径重写（先于 `frameSrc()`）：** 当选中远程机器时，**无论远程 `frameUrl` 是回环 origin 还是非回环 origin**，都须在 `HostRegistry` / 远程代理适配层（**先于 `canvas-app.js` 的 `frameSrc()`** 以及媒体/下载元素渲染）将 `/api/bot-canvas/` 与 `api/bot/workspace-media` 路径统一改写为根宿主同源隔离代理路径 `/api/tree-proxy/<hostPath>/...`。
    - **根宿主代理路由的安全边界：** 根宿主经树链路转发目标机器的 `/api/bot-canvas/` 与 `api/bot/workspace-media` 响应时，须同时满足三项强制安全边界：
      1. **目标与路径白名单校验：** 严格校验 `<hostPath>` 必须命中 `HostRegistry` 中已注册的活跃节点，拒绝路径穿越与非白名单子路径（仅放行 `/api/bot-canvas/` 与 `api/bot/workspace-media`）。
      2. **根宿主鉴权与同源检查：** 强制执行根宿主 Web UI 的会话鉴权与同源检查（尤其在 `--ui web` 绑定非回环地址时，禁止未认证请求访问代理）。
      3. **响应头严格白名单 + 根端无条件强制隔离策略（防被攻破节点触发根 origin 同源 XSS）：** 根代理不采用黑名单清洗响应头，也不信任远程节点返回的任何安全头或包装页 HTML——默认丢弃全部未列入白名单的远程响应头（仅透传 `Content-Length`、`ETag`、`Last-Modified`、`Cache-Control`、`Accept-Ranges`、`Content-Range` 与校验后的 `Content-Type`，自动剔除 `Set-Cookie`、`Location`、`Refresh`、`Access-Control-*` 与远程自带的 `Content-Security-Policy` 等），并无条件附加 `X-Content-Type-Options: nosniff`：
         - **画布路由（`/api/bot-canvas/`）：** 对外层路径 `/api/bot-canvas/<ticket>/<assetPath>` 对应的 HTML 入口，**由根代理本地直接生成包装页 HTML 与 `wrapperCsp`**（不透传也不正则改写远程包装页 HTML；含 `sandbox allow-scripts; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; frame-src <rootOrigin>/api/tree-proxy/<hostPath>/api/bot-canvas/doc/<ticket>/; object-src 'none'; base-uri 'none'; form-action 'none'` 与 `Referrer-Policy: no-referrer`），其内层 `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` 固定指向 `/api/tree-proxy/<hostPath>/api/bot-canvas/doc/<ticket>/<assetPath>`；对 `/api/bot-canvas/doc/<ticket>/...` 及外层路径上的非包装资产响应，根代理**无条件覆写完整的沙箱 CSP**（与 `ds-bot/src/host/side-app.js` 一致：`sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`），确保无论走外层路径、内层 `doc/` 路径还是用户在新标签页直接打开文档 URL，被攻破的远程节点返回的内容始终处于不透明沙箱 origin 中，无法携带根宿主会话 Cookie 访问 `/api/bot`。
         - **工作区媒体与下载路由（`api/bot/workspace-media`）：** 根代理**无条件覆写 `Content-Security-Policy: sandbox; default-src 'none'`**（严格沙箱、不含 `allow-scripts` 与 `allow-same-origin`）；仅允许安全非活跃媒体类型（如 `image/png`、`image/jpeg`、`image/webp`、`image/gif`、`audio/*`、`video/*`、`application/pdf`、`text/plain`）内联展示，对 `text/html`、`image/svg+xml`、`application/xhtml+xml`、`application/xml`、`text/xml` 及任何未列入安全内联白名单的活跃/未知类型**无条件强制 `Content-Disposition: attachment`**（或拒绝内联），彻底阻断被攻破远程节点借媒体/下载链接在根宿主 origin 上执行同源脚本。
- Bot 和群的 ID 写成 `<hostPath>:<id>`。侧栏顶层按机器分组，显示在线状态，以及当前走直连还是中继。
- CLI：`ds-bot tree invite|join|list|remove|leave`，操作命令加 `--host <path>` 指定目标机器（`ds-bot serve` 只服务本机宿主，不接受 `--host <path>`）。

## 不做什么

- 不修改 DSH，也不依赖 DSH 安装目录里的文件。
- 不做多根、根密钥导出或在多台设备上共用根。
- 不让节点管理其他机器上的 Bot，也不让节点看到子树内容。
- 暂不做跨机器 Bot 之间直接发消息（以后单独设计）。
- 不把团队数据、聊天记录或明文存到云端或中继上。
- 不改变对外 API 的监听范围、权限或用途：它仍然只服务既有自动化与集成场景，不承担树管理。跨机器管理只走独立树链路。

## 已知限制

- 无窗口形态没有电脑操控、ChatGPT 登录和系统通知；Bot 浏览器需要额外装 Chromium。
- 根密钥丢失后，整棵树要逐台在本机解除绑定再重新入网。
- 中间节点离线，它的整棵子树也会离线；直连升级可以绕开中间节点，但升级仍然需要先经树中继牵线。
- 当前远程端仍只控制所连接宿主的本机团队。跨机器管理和 Docker 入口变更须先由带 `maintainer` 标签的 Issue 确认；如获批准，随对应实现更新愿景、安全模型及受影响的既有设计，不能把本提案当作已定行为。

## 分阶段实现

1. 引擎拆分：抽出与 Electron 无关的启动模块，`serve()` 支持没有 IPC 的情况，加能力声明并同步审计收口 `DS_BOT_APP`、`profileContext?.name === 'desktop'`（`browser.js`）与 `config.ownWindow`（`workspace-panel.js`）；桌面应用行为不变。
2. `ds-bot serve` 与 `ds-bot init`：日志、pidfile、systemd 和 launchd 示例、冒烟测试。
3. Docker 合并：改入口，迁移 profile，可选安装无窗口 Chromium，更新 `docker/test.mjs`。
4. 身份与入网（待维护者确认）：根密钥、含 `rootX25519Pub` 的双段签名邀请（`admissionTicket` + `invitePayload`）与短有效期成员证书、端到端加密 `node/join` 及 SAS 核验，树的 `root` 角色和白名单。
5. 树传输：先在 `link/src/noise.ts` 导出共享加解密原语或通用多对端 Noise IK 握手工厂（暴露 `rs` 与 `h`），再实现独立监听和宿主拨号、上行和下行接入、与现有手机链路并行、路由 ID 寻址、心跳、撤销。
6. 统一终端：`HostRegistry`、侧栏按机器分组、操作命令加 `--host <path>`。
7. 直连升级和第三方 Relay 兜底。

## 变更

- 2026-12-07：提出设计。
