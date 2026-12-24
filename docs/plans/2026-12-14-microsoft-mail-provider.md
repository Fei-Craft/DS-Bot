# Microsoft 邮件（Outlook）邮箱提供方

- 日期：2026-12-14
- 相关：Issue #3977 / PR #3984

## 为什么

在现有 Mailbox 连接器里原生支持 Outlook.com、Hotmail、Live 和 Microsoft 365 工作/学校邮箱。用户在浏览器里用 Microsoft 登录后，就能用与其他邮箱相同的 `mail_search`、`mail_read`、`mail_draft`、`mail_send`、`mail_update` 工具，沿用同样的确认卡与附件规则。微软现代个人邮箱要求 OAuth，因此以 Microsoft Graph 作为传输层，不新增 IMAP/SMTP 密码路径。

## 已定的行为

- **入口始终显示**：设置 → 连接器 → 邮箱里 **Outlook** 与 Gmail 一样无条件出现（选项卡始终存在，输入 Hotmail/Outlook/Live/MSN 地址也识别为 Outlook）。选中后只显示 **Sign in with Microsoft**，不显示密码框或添加按钮；**Other** 仍是 IMAP 逃生口，Gmail 行为不变。
- **公开客户端 PKCE**：应用注册为 Mobile and desktop applications，重定向 URI `http://localhost`；监听 `http://localhost:<临时端口>/callback`。只需要 `DS_BOT_MICROSOFT_OAUTH_CLIENT_ID`，不创建也不发送 `client_secret`（微软对公开客户端带密钥会报 `AADSTS700025`）；换码与刷新只发 `client_id`、PKCE verifier 与 refresh_token。作用域为 `offline_access openid email profile User.Read Mail.ReadWrite Mail.Send`，使用 `common` 租户。
- **未配置的引导设置**：**Outlook** 与 **Sign in with Microsoft** 仍始终渲染。未配置时表单直接显示 **Configurar acceso a Microsoft**（英文 `Set up Microsoft access`）引导面板：打开 `https://entra.microsoft.com`，列出 New registration、DS Bot Mail、Accounts in any organizational directory and personal Microsoft accounts（只使用个人邮箱时为 Personal Microsoft accounts only）、Mobile and desktop applications + `http://localhost`、复制 Application (client) ID 的简短步骤。未配置时点击 **Sign in with Microsoft** 只打开 Entra 引导页，不调用宿主 OAuth，也不显示原始环境变量错误；宿主直连接口仍返回明确的未配置错误。
- **保存 Client ID**：应用标识通过现有安全输入框（`MaskedInput`）输入，并由 `mail-microsoft-configure` 端点校验：去除首尾空白、只接受 GUID 形式（大小写均可，保存为小写，最长 64），空值、纯空白、格式错误或非字符串一律拒绝且不写任何密钥。通过现有 `host.secrets.writeSecret` 存入 Secrets 保险库（键名 `DS_BOT_MICROSOFT_OAUTH_CLIENT_ID`，主机专用范围），不改 `state.json`，响应、日志和界面都不回显该值；环境变量同名值优先于保险库。保存后宿主立即读取（`rt.secretValue`），`mailView().microsoft` 变为 true，无需重启即可进行普通 Microsoft 浏览器 OAuth。保存不会覆盖其他保险库凭据。只读宿主拒绝写入。
- **回调与状态**：回环监听器和 `mail-sign-in-code` 粘贴回调都要求 `state` 与待处理尝试完全一致；缺失或不匹配时拒绝且不消费待处理尝试。Google 的原始 code 粘贴路径保持原有行为。
- **发现与端点固定**：登录与刷新前校验 `authorization_endpoint` 和 `token_endpoint` 都位于微软授权源与令牌源；发现失败时回退到完整的内置元数据（含授权端点）；跨源元数据在发给浏览器或发送令牌前被拒绝；刷新仍固定令牌端点来源。
- **身份**：地址取自 Graph `/me`（`mail`，否则 `userPrincipalName`）；`/me` 失败时不回退到表单输入地址。账户为 `provider: 'outlook'`、`auth: 'microsoft'`，令牌沿用 `MAIL_<address>_TOKEN` / `MAIL_<address>_REFRESH`，刷新失败标记 **Sign in again**，重新登录合并到同一账户。
- **搜索**：默认或 `inbox` 走 `/mailFolders/inbox/messages`（不再落到含已删除/垃圾邮件的全邮箱列表）；文件夹名规范化后映射到 `mailFolders/<id>`，未知名称报错。KQL `$search` 整值用双引号包裹并转义内部引号/反斜杠；有 KQL 条件（发件人、收件人、主题、正文、未读、日期）时把它们全部并入 KQL，不与 `$filter` 混用；KQL 日期比较用 `received>=YYYY-MM-DD` 与 `received<=YYYY-MM-DD`（不是 `received:>=` / `received:<=`）。KQL 日期按邮箱时区的日历日解析，因此服务端预过滤把起始日向前放宽一天、结束日向后放宽两天，未读和日期再由客户端按精确 UTC 毫秒过滤并分页取够行数；无效的 `since`/`before` 在调用 Graph 前报错。无 KQL 条件时用 OData `$filter` 过滤未读/日期。
- **会话与重试**：按 `conversationId` 读会话时 `$filter` 写成 `receivedDateTime ge 1970-01-01T00:00:00Z and conversationId eq '...'`，配合 `$orderby=receivedDateTime asc`（排序属性必须先出现在 `$filter` 中），避免 `InefficientFilter`。Graph 返回 `401` 时刷新令牌并重试一次；仅 `GET` 请求对 `429` 按 `Retry-After`（有上限、受取消/关闭中止）有限重试，`POST`/`PATCH` 与发信绝不重试。
- **传输操作**：支持搜索、读信（HTML 转文本）、会话、附件（有界下载）、草稿（共享 MIME，标准 base64，`POST /me/messages`）、发信（`POST /me/sendMail`，发送前运行 `assertBeforeDispatch`）、已读/旗标（`PATCH`）、移动/回收站（`POST /move`）。超过约 3 MiB 的简单发信在请求前明确拒绝。

## 不做什么

日历、联系人、Teams、共享邮箱、受限租户应用、大附件上传会话，以及修改既有 IMAP/Gmail 路径。不存客户端密钥，不新增运行时依赖。

## 已知限制

- 真实 Microsoft 账号的端到端登录、刷新、搜索、读信、附件、发信尚未由实现者验证：需要用户在自己的 Microsoft Entra 注册应用，把 Application (client) ID 填入引导设置（或设置 `DS_BOT_MICROSOFT_OAUTH_CLIENT_ID`），然后在浏览器完成一次登录。
- 租户若限制应用注册或同意授权则无法使用，可改用 **Other** 的 IMAP 应用密码。
- 原始 MIME 超过约 3 MiB 的邮件不通过简单发信发送。
- 自动测试使用伪造的 Graph/元数据响应，覆盖请求形状、状态防伪、端点固定、过滤与重试。

## 变更

- 2026-12-14：初版设计随 PR #3984 合入；随后按评审修正：Outlook 始终显示、公开客户端去密钥、回调状态校验、发现端点固定、Graph 搜索与 429/会话处理、中文设计文档与索引归位。
- 2026-12-14：增加应用内 Microsoft 引导设置：未配置时显示 Entra 注册步骤与安全 Client ID 输入，经 `mail-microsoft-configure` 存入 Secrets 保险库，保存后无需重启即可发起普通 Microsoft OAuth；仅接受 GUID，不回显、不覆盖其他凭据，环境变量仍优先。
- 2026-12-14：按增量评审修正 Graph 查询协议细节：KQL 日期比较改为 `received>=` / `received<=` 并放宽服务端日历日预过滤、拒绝无效日期；会话读取把 `receivedDateTime` 条件放到 `conversationId` 之前以配合 `$orderby`。
