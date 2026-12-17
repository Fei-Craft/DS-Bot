# Bitwarden / Vaultwarden 外部密钥源（PR1）

- 日期：2026-12-17
- 相关：[加密的密钥](2026-11-12-encrypted-secrets.md)、[浏览器、搜索、密钥和连接器](2026-10-08-browser-and-secrets.md)

## 为什么

外部密钥提供方目前只有 1Password 的 `op://`。用 Bitwarden 或自建 Vaultwarden 的用户无法把密码库作为长期密钥的一部分：每次都要把值复制进 `secrets.json`，值会落在磁盘上，也无法利用已有密码库的条目。

PR1 先交付**外部密钥提供方**：新增 `bw://` 引用和 Bitwarden 驱动。浏览器安全自动填表属于 PR2，另行设计和交付。

## 引用语法

| 引用 | 含义 |
|---|---|
| `bw://<item>/password` | 登录密码 |
| `bw://<item>/username` | 用户名 |
| `bw://<item>/notes` | 备注 |
| `bw://<item>/uri` | 首个登录 URI |
| `bw://<item>/totp` | 当前一次性验证码 |
| `bw://<item>/field/<name>` | 指定自定义字段 |

- `<item>` 支持 UUID 或精确条目名，优先推荐 UUID；同名、多重匹配、字段缺失都明确失败。
- 总长度上限 512。分段按 `encodeURIComponent` 的规范编码解码一次；拒绝空段、路径穿越、斜杠、控制字符、shell 元字符、选项前缀和二次编码歧义。
- `totp` 只返回当前验证码，不返回种子，也不走进程级长缓存。

## 配置与会话

`prefs.secretProviders.bitwarden`：

```json
{ "backend": "auto", "serverUrl": "https://vault.example.com" }
```

- `backend`：`auto`（默认）/ `bw` / `rbw`。`auto` 优先官方 `bw`，不可用时再选 `rbw`；一旦选定后端，锁定、认证失败或服务器不一致时不会静默切换。
- `serverUrl` 可选。必须是规范化 HTTPS URL，禁止嵌入凭据、查询参数和片段；只与 CLI 报告的服务器比对，不静默改写全局配置。
- 状态：`unavailable / unauthenticated / locked / ready / server-mismatch / error`。状态只返回最小化元数据：`{ providerId, state, backend, configuredBackend, serverUrl, canUnlock, code? }`。
- 官方 `bw` 支持已有 `BW_SESSION` 或受信任窗口的**纯内存解锁**。主密码只在解锁请求里传递，不写配置、不写日志、不进模型上下文；提交后输入立即清空。`rbw` 复用已有 daemon 的授权状态。

## Host 与前端接口

- 新增三个 **computer-only** 端点：`secret-provider-status`、`secret-provider-unlock`、`secret-provider-lock`。状态查询只给本机窗口；解锁只接受受信任窗口的 `{ providerId: 'bitwarden', masterPassword }`；锁定无需参数。远程配对、普通 Bot 工具都不会到达这些端点。
- `set-prefs` 保存 `secretProviders.bitwarden`；缓存刷新复用 `secret-refresh-external`（可带 `providerId: 'bitwarden'`）。锁定、换服务器、换后端会让旧缓存与在途解析失效。
- 外部引用仍只用于 `vault` 投递。`ref`、`file` 的既有行为和 `$DSH_SECRET_*` / `$DSH_SECRET_FILE_*` 不变。

## 前端（PR1 Stage B2）

- 共享纯前端 `bw://` 校验在 `ds-bot/src/client/bitwarden-ref.js`，与 `ds-bot/src/host/secret-providers/bitwarden.js` 同口径，供 `request_secret` 卡片与设置页在提交前判断。
- `request_secret` 卡片来源为第三个来源 `Bitwarden`（与 `Direct value` / `1Password` 并列）。新增、替换、编辑和摘要标签都按 `providerId` 渲染，外部引用不再硬编码成 1Password。
- `Settings → Secrets` 增加 Bitwarden 配置区：`auto / bw / rbw` 后端选择（标准 `Segmented`）、自建服务器 URL（HTTPS 校验，占位 `https://vault.example.com`）、实时状态标签、检查状态、解锁/锁定与缓存刷新按钮。只在 `canUnlock === true` 且本地受信任窗口显示主密码输入；提交后立刻清空，不缓存、不回显。
- 8 语言文案（`en / zh / zh-TW / ja / ko / es / fr / de`）齐全，`ds-bot/client.js` 由 `npm run build` 重编。
- 前端单测：`ds-bot/test/secret-bitwarden-frontend.test.js`，覆盖 Bitwarden 来源选择、`bw://` 校验、设置页配置保存/解锁/锁定状态渲染、`canUnlock=false` 隐藏主密码输入与 1Password 零回归。

## 不做什么

- 不做浏览器自动填表（PR2）。
- 不把外部引用转成持久化明文；不改 `ref` / `file` 的原子消费与临时文件语义。
- 不新增 composer 停靠区或自造弹窗：沿用现有 `DeepView`、`Segmented` 与 `SettingSection`。

## 验证

`ds-bot/` 下 `npm run build`、`node scripts/build-client.mjs --check`、`npm run lint`、新增前端单测、既有 `secret*` / `ui-architecture-guard` / `composer-slot-guard` / `style-debt` / `i18n` 测试与 `git diff --check`。
