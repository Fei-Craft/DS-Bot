# ds-bot

[English](README.md) | [Русский](README.ru.md) | 中文

适用于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的 DS Bot 插件。它把 dsh 变成一支长期存在的 Bot 团队，Bot 与你交谈，也彼此交谈，并在群聊里发言。概述、安装步骤和截图见[项目页](../README.zh.md)。

已在 dsh `0.2.2-rc.5`（Web 与 Desktop）上测试。

> 关于 LLM 与自动化操作、诊断、升级步骤和恢复，见[自维护与运维参考](../docs/self-maintenance.md)以及内置技能 [`ds-bot-maintenance`](src/host/skills/ds-bot-maintenance/SKILL.md)。关于能力、连接器、独立的 DSH 插件、本地 ACP CLI 和 `ds-bot` 扩展开发，见[插件与扩展开发参考](../docs/plugin-development.md)以及技能 [`ds-bot-plugin-dev`](src/host/skills/ds-bot-plugin-dev/SKILL.md)。

## 功能

- **长期存在的 Bot。** 每个 Bot 有自己保存的资料：名称、角色、指令、模型、思考级别、文件夹和权限。它在 dsh 会话里工作：自己的聊天、单独的群聊和后台任务会话，以及需要时的新片段。这不是单独的 DSH 安装配置档。
- **工作文件夹。** Bot 可以在你选定的文件夹里工作，而不是团队工作区；群聊也可以给所有成员设同一个文件夹。在 Bot 的设置或详情面板、群设置里选择，或让 Bot 来做（`update_bot`、`update_group`）。更改之后，聊天在新文件夹里以新片段继续。当 Bot 把文件夹设到团队工作区之外，或把 Bot 加入在这种文件夹里工作的群时，如果这些 Bot 只能在自己的文件夹里写入，它会请求你批准。存放 dsh 数据的文件夹（`$DSH_HOME`、团队数据）会被拒绝。团队工作区本身在设置 > 通用 > 位置里移动；在那里工作的 Bot 和群会在新文件夹的新片段里继续，旧文件夹里的文件保留。
- **权限预设。** 每个 Bot 使用自己的 dsh 权限预设（只读、工作区或完全访问），在详情面板里设置。群聊可以用一个预设代替成员各自的预设来运行所有成员：在群设置的权限下打开**对每个成员相同**。只有你能设置权限，Bot 不能改。
- **智能体预设。** 每个 Bot 运行在一个 dsh 智能体预设上：默认是标准预设，也可以选你的 dsh 配置档提供的其他预设，在 Bot 的设置或创建表单里选择。预设是 Bot 会话所运行的整套工具和提示组合。只有你能选择它。消失或损坏的预设会明显失败，而不是悄悄退回。更改从下一个对话片段起生效。
- **Bot 一起工作。** `delegate_work` 把一项可跟踪的任务交给另一个 Bot，最终回复会自动回来。正在工作的 Bot 可以暂停它，并用 `ask_back` 向调用者提出一个阻塞问题。`note_bot` 在另一个 Bot 的上下文里留下单向的静默便条，不唤醒它。`create_bot` 和 `update_bot` 添加并设置 Bot，包括用来自本地图片文件或 data URL 的头像。`ask_user` 向你提问，而不阻塞其他 Bot。`show_view` 在 Bot 自己的聊天里画出一张卡片：文本、指标、表格、图表、带本地公式的输入、进度、选择、确认、短表单和沙箱 HTML。交互卡片会等待你的回答。`/side`（或面板 `···` 菜单里的**侧聊**）在右侧面板打开侧聊，它根据 Bot 聊天的快照回答，不运行工具，也不打断工作。也可以在设置里把 Bot 标为**私密**：其他 Bot 不能读取它的工作文件夹、记忆或聊天，它向外分享需要你批准。
- **群聊。** 在管理员优先模式里，管理员先回答，并用 `@名字` 叫其他成员。在全体成员模式里，成员按顺序发言。同一条消息里被 `@` 提到的成员并行开始工作。输入 `@` 从列表里选成员，或用 **+ → 引用一个聊天** 把另一个 Bot 的聊天附为上下文。没有新内容可补充的成员保持安静（`[PASS]`）。对于多阶段工作，管理员可以对齐并运行群**目标**（`group_goal`），按阶段分配任务，并在推进前检查证据。每个成员在每个群里有自己的隐藏会话，因此群不会读取 Bot 的私聊。
- **角色与权限。**

  | 谁 | 可以做什么 |
  |---|---|
  | 你 | 一切 |
  | Main Bot（可以有不止一个） | 创建 Bot、更改其他 Bot 并管理每个群；只有用户能删除 Bot |
  | 群管理员 | 只管理自己的群（名称、公告、成员、回复模式） |
  | 成员 | 在群里发言、`@` 另一名成员，并从群外向自己的群发消息 |

- **长聊天留在模型窗口里。** dsh 自己的压缩从不在 Bot 的会话上运行。当一轮结束越过检查线（模型上下文窗口的一个份额）时，一次单独的小模型调用，也就是上下文管家，读取聊天的最新消息并只决定一次。如果工作仍在进行，聊天就地压缩成一个检查点：交接摘要加上你最近的消息原文。如果工作已经到了可以停下的地方，Bot 写一张交接便条，并在新片段里继续。两种情况下你看到的仍是一个聊天，没有标记。更早的片段和被压缩的消息留在全文索引（`node:sqlite` FTS5）里，可通过 `read_own_chat` 搜索。
- **记忆。** 每个 Bot 在自己的全部对话之间保留笔记，每个群聊为自己的成员保留一份，团队再共享一份。见[记忆](#记忆)。
- **联网搜索。** 见[联网搜索](#联网搜索)。
- **Bot 浏览器（dsh Desktop 与桌面应用）。** 见[Bot 浏览器](#bot-浏览器)。
- **图像。** 对于不能读取图像的模型，视觉模型会先把图像变成文本。
- **DeepSeek 服务。** 官方 API 密钥可以给任何模型独立的 OCR、DeepSeek 语音合成和 DeepSeek 听写，每一项都要在设置 → DeepSeek 服务里明确打开。密钥留在设置 → 模型。见 [DeepSeek 服务](#deepseek-服务)。
- **密钥。** Bot 用自己聊天里的卡片索取 API 密钥或令牌，并且永远看不到值。见[密钥](#密钥)。
- **用量。** 设置 → 用量按时间（24 小时到 12 个月，或在日历上挑选的日子）、按 Bot 和按模型显示令牌用量，每个 Bot 和每个模型各有一页。会话写入日志的调用从日志读取，所以较旧的聊天也会计入。没有日志的调用（检查点、交接便条、管家、图像读取、dsh 标题和压缩）在流式传输时计数，从插件运行之时起。只有令牌，没有费用。
- **异步工作。** 较慢的 shell 命令会在可配置的超时（默认 5 秒）之后自动进入 DSH 原生后台作业。并行工作跨多个 Bot 进行（`delegate_work` / `cancel_work` / `note_bot`），目标 Bot 忙碌时会干净地排队。
- **功能包。** 团队库里的 MCP 服务器、技能和包可以按 Bot 设为**始终**、**目录**（一行提示索引，用 `use_pack` / `drop_pack` 按需加载）或**关闭**。仅 Main Bot 可用的管理工具（`team-admin`）会自动对普通 Bot 隐藏。
- **本地智能体、IM、手机与浏览器远程、电脑操控和外部 API。** 可以把本地编程智能体 CLI 连接成 Bot，把 Bot 和群桥接到 8 个 IM 平台（微信、飞书、钉钉、企业微信、QQ、Telegram、Discord、Slack），用 Noise IK 配对 iOS、Android 和浏览器客户端，按 Bot 授予桌面应用控制，或通过统一的本地外部 API `127.0.0.1:8788` 暴露选定的 Bot 和群（CLI、兼容 OpenAI 的 HTTP，以及 Streamable HTTP MCP）。
- **做成你的。** 每个 Bot 的名称、角色、指令、模型和外观（20 个立体角色和 12 种颜色，或来自可复用头像库的你自己的照片）；主题，包括 Fei、双色推导、导入 VS Code 主题和自定义样式表；消息布局（气泡或平铺）和宽度滑块；界面动效档（完整 / 减弱 / 关闭）；头像动画级别（安静 / 正常 / 活泼）；可自定义快捷键，以及 8 种界面语言。设置打开在**概览**控制台，带 `⌘K` / `Ctrl+K` 搜索和分组滚动的域：**概览**、**通用**、**外观**、**模型**（提供方、本地智能体、Bot 模型、DeepSeek 服务）、**团队**（Bot、群聊、定时任务）、**连接**（连接器、IM、手机、API）、**工具**（电脑操控、浏览器、能力、密钥）、**用量**，以及 **关于 DS Bot**（关于 DS Bot、反馈）。

## 安装

dsh Desktop 和 dsh Web 的完整步骤在[项目页](../README.zh.md#安装)。简要如下：

- dsh Desktop：设置 → 插件 → 添加 `ds-bot`（npm）、一个 `.tgz` 文件，或 `github:Fei-Craft/DS-Bot#v<version>&path:/ds-bot`。
- 命令行：`dsh plugin --profile desktop add ds-bot`（或 `--profile web`）。

要从检出的工作副本开发这个插件，把它作为链接依赖和 bundle 加到 dsh 配置档：

```json
{
  "dependencies": { "ds-bot": "link:/path/to/ds-bot" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "ds-bot"] } }
}
```

在配置档目录运行 `pnpm install`，然后从 deepseek-harness 仓库启动 dsh：

```sh
pnpm -s dsh --profile web --no-open
```

团队第一次打开时，插件会创建一个名叫 Chief 的 Main Bot。

**如果 DSH 已升级而 Bot 团队没有启动。** 配置档可能保留自己钉住的官方 DSH 包副本（例如升级前版本的 `@deepseek-ai/dsh-web-app`）。DSH 随后把新安装的行挂到那些较旧的模块上，禁用版本不匹配的行，而注入它们服务的插件——Bot 团队的 `sessionController` 和 `workspaceRegistry`——会一直处于等待。这是你手工运行的诊断和修复工具，DS Bot 从不会自己调用它。医生会指出正在运行的 DSH 不满足的钉扎。`--fix` 只去掉那些：正在运行的 DSH 已经满足的版本范围会保留，并且只考虑 DSH 运行时和 bundle 包。然后在改过的配置档里运行 `pnpm install`，因此重启不需要另一次手工安装。如果那次安装无法运行，它会打印确切的命令。聊天、设置和凭据不会被触碰：

```sh
npx ds-bot doctor
npx ds-bot doctor --fix
```

医生只读取各配置档的 `package.json`。如果报告已经干净而 DSH 仍不启动，较旧的副本可能是另一个插件带进来的传递依赖。报告会给出 `pnpm why @deepseek-ai/<package>`，以便找到携带它的插件。医生从不移除这样的副本，因为那会弄坏需要它的插件。

**从旧的 `dsh-bot` 包升级。** 更早的构建使用包名 `dsh-bot`。在添加 `ds-bot` 之前先从配置档移除 `dsh-bot`，因为两者都使用插件 id `bot`。你的团队、聊天和密钥留在原地（见[数据与备份](#数据与备份)）。保存的浏览器设置、主题和 Bot 颜色会在 DS Bot 第一次打开时迁过来。

## 配置

选项放在配置档的 `cordis.patch.yml` 里、`bot` 条目之下。全部可选。

```yaml
- id: bot
  name: ds-bot
  config:
    workspace: /path/to/workspace   # Bot 在哪里工作；默认 <home>/workspace
    home: /path/to/bot-data         # 团队保存在哪里；默认 $DSH_HOME/bot
    checkRatio: 0.8                 # 模型可用窗口中由管家做决定的份额
    # checkTokens: 380000           # 检查线的可选绝对令牌上限；不设置则跟随模型窗口
    browser: true                   # 强制打开或关闭 Bot 浏览器；默认只在 Desktop 和桌面应用里打开
    memory: true                    # false 关闭记忆：没有记忆工具、分区或面板
    memoryReview: true              # false 把记忆留给 Bot 自己的 bot_remember 调用
    diagnosticsFile: false          # 错误日志只留在内存；默认 <home>/logs/diagnostics.jsonl
    updateCheck: true               # 窗口打开时查找更新的 DS Bot；默认 true
    updateRegistry: https://registry.example/   # 只向这个 npm 注册表询问更新
    github: false                   # 隐藏 GitHub 连接器；默认在连接器里显示
```

**更新。** 窗口打开时，DS Bot 会按它的安装来源询问是否有更新的版本：npm 注册表（DSH 插件管理器用来安装的那个，然后是它的后备），或对于 `github:…#vX.Y.Z` 安装则是最新的 GitHub 发行版。较新的版本会在侧边栏右上角显示一朵云的按钮。**更新**通过 DSH 插件管理器重新安装 DS Bot，新版本从下一次 DSH 启动开始运行。链接的或本地的检出从不会被提供更新。设置 → 关于 DS Bot 显示同样的状态，并有**检查更新**可以立刻再问一次。

同一张卡片也可以带上 DSH 本身：一个 DS Bot 发行版可以写出它验证过的 DSH 发行版（其 `package.json` 里的 `dsBot.verifiedDsh`），并且只提供那个版本。正在运行更新的版本也会被当作降级提供。没有写出版本的发行版不提供 DSH 更新。从 npm 安装的 DSH 用 `npm install -g @deepseek-ai/dsh@<version>` 替换。DSH Desktop 安装它自己的更新器找到的最新发行版，因此卡片只在那个发行版就是已验证的版本时才在那里显示 DSH，**打开更新**会打开应用的更新面板。发行版可以用 `dsBot.minBot` 抬高下限：在 Bot 自己还没新到那个程度之前，DSH 那一行会等待。

## 模型

模型 Bot 使用 DSH 的模型服务和智能体循环。本地智能体 Bot 把模型访问、工具和上下文委托给已安装的 CLI。辅助调用（记忆复查、交接、上下文管家、图像读取、侧聊和 `browser_task`）在智能体循环之外使用模型服务。联网搜索与抓取以及独立的 DeepSeek 服务直接请求服务。并非每个请求都经过 DSH 的模型路由。

模型提供方在 DS Bot 的**设置 → 模型**里设置（或在 Main Bot 的设置卡片上）。dsh 的 `llm-pi-ai` 插件把提供方设置保存在 `cordis.patch.yml`，API 凭据在未从外部提供时保存在 `.credentials.yaml`。每个 Bot 运行在 DSH 所提供模型中的自己的一个模型上。新团队的第一个 Main Bot 在有不止一个提供方就绪或还没有任何提供方配置好时，从一张模型卡片开始，并在接上可用模型后向用户问好一次。**设置 → 通用 → 新 Bot** 可以为新建的 Bot 设置团队默认模型：创建 Bot 表单在该团队默认模型被提供且可用时从它开始（否则是 DSH 默认模型，或第一个可用模型），Main Bot 的 `create_bot` 在没有指名模型时先用团队默认模型，再退回创建者自己的模型。Bot 的详情面板和设置（或 Main Bot 的 `update_bot`）更改 Bot 的模型。模型不再被提供的 Bot 会退回它上次能用的模型，或再次显示卡片。旧版本保存的团队会保留每个 Bot 上次运行的模型。

**模型 → 提供方**里的每个提供方打开自己的页面：API 密钥（已保存的密钥只显示掩码预览；移除在保存时生效）、端点、自定义路由的协议和名称、它的模型以及重试策略。模型可以按 id 添加，或从端点列出的内容里挑选，拖动（或用方向键移动）来排序，并打开以编辑显示名、id、上下文窗口、最大输出（`128K` 和 `1M` 可用）、图像输入和推理级别以及每个级别发送的值。目录路由会一直跟随它的目录，直到列表被编辑：对字段的编辑会存成该模型的覆盖。**恢复**回到默认列表。一次**保存**只写入改变了的内容。当这会从某个 Bot 拿走一个模型时，条上会写出 Bot 将转到的模型并再次询问。**添加提供方**提供 DSH 已知的提供方，以及给任何兼容 OpenAI、Anthropic 或 Gemini 的端点用的**自定义 API**。

**ChatGPT 套餐（仅独立桌面应用）。** 在**模型 → 提供方**里打开 **OpenAI**，或在**添加提供方**下选择它。选择**使用 ChatGPT 登录**并在浏览器里完成登录。如果被询问，选择**启用套餐用量**以加载你的账号可用的模型，然后在 Bot 的**模型**设置下选择一个。打开 **ChatGPT（套餐）** 提供方可以刷新模型或退出。应用用操作系统支持的安全存储加密 ChatGPT 凭据，与 OpenAI API 密钥分开。

- 给每个模型一个 `contextWindow`。DS Bot 从它取出自己的线：可用窗口是窗口减去回复预留（`maxTokens`），硬线是其中的 95%，检查线是它的 `checkRatio`（只有你明确设置 `checkTokens` 时才会再被封顶）。没有 `contextWindow` 的模型得到适配器的默认值（`llm-pi-ai` 为 262,144 个令牌），对那个模型可能是错的。完全不报告窗口的模型按 500,000 计算。
- 要发送图像，为模型打开**图像**（或给提供方 `defaultInput: [ text, image ]`）。
- 不要把 API 密钥放进仓库。使用 dsh 自己的密钥存储或环境变量。

## DeepSeek 服务

设置 → DeepSeek 服务报告各项独立 DeepSeek 能力的状态。`actions.deepseekServices()` 返回 `{ endpoint, key, ocr, tts, speech, preferences }`，不含任何密钥。`setDeepseekServices({ ocr, tts, voice, asr })` 保存四项偏好（`ocr` 开/关，`tts` 为 `system|deepseek`，`voice` 为 `stella|tide`，`asr` 开/关）。省略的字段保持原值，`null` 重置一项。它们存在 `roster.prefs.deepseekServices`。API 密钥通过设置 → 模型里已有的提供方密钥控件设置（`actions.openModels()`）。这个页面从不读取或渲染密钥，并为每项能力显示真正的就绪或不就绪原因。

OCR 默认关闭：只有在设置 → DeepSeek 服务里打开之后，Bot 才会得到 `read_document`，并上传选定的文件（`path` 或 `attachment_id`）做文字识别。本地 Office 编辑不变，但 `read_document` 也能读取 Office 文件，所以这个页面不承诺 Office 文件永远不会被上传。它是只读的：`attachment_id` 必须指向调用会话自己消息里的文件或图像（猜的 id 什么也读不到），工作区路径遵循该会话的工作目录和隐私规则，长结果会被归档，使全文仍可阅读（私密 Bot 的副本留在它自己的文件夹里，以会话 id 命名）。语音合成默认使用系统声音。听写把识别器选择保存在已有的语音 Remote 里（`configure({ providerId: 'deepseek-asr', language: 'auto' })`），而 DS Bot 的 `asr` 偏好明确允许或停止 DeepSeek 转写。关闭时先保存 `asr: false`，然后尝试选择一个可用的本地识别器。只要偏好是关的，宿主就拒绝 DeepSeek 转写，即使旧的选择还在。没有这项偏好时，升级会保留已有的选择。语音输入插件关闭时，浏览器听写路径仍然存在。只配置密钥什么也不会启用，语音读取 `roster.prefs.deepseekServices` 来做串行语音合成，没有新的页面布局。

调用只发往官方的 `https://api.deepseek.com`，并按用量记到用户自己的 API 密钥上。DeepSeek 路由指向的网关永远不会收到（或提供）这个密钥：当路由的凭据恰好名叫 `DEEPSEEK_API_KEY` 时，DS Bot 拒绝猜测，状态会说明原因。见[设计说明](../docs/plans/2026-11-14-deepseek-services.md)和 `ds-bot/test/deepseek-services.test.js`（只有模拟测试，没有网络）。

## 记忆

Bot 记住应当超出一次对话而保留的东西：你的偏好、决定、纠正，以及它不该再问的事实。记忆是 [Agent Memory Repo](https://github.com/AgentMemoryRepo/agentmemoryrepo) 格式的普通 Markdown：一行一条，以 `[source: …; added: …]` 结尾。

每一轮之后，一次记忆复查读取对话里的新内容，并自己保留、更新或删除条目，因此记忆不取决于 Bot 是否决定调用 `bot_remember`。Bot 自己的聊天由它的模型复查进它自己的记忆。群聊对整个群只复查一次，由管理员的模型（或第一名成员的模型）复查，只进入群记忆。它只保留你说的话，用你的语言写条目，并拒绝密钥、密码和证件号码。

- **三个范围。** 每个 Bot 有自己的记忆。每个群聊有一份群记忆，成员只在那个群里读取（不在自己的聊天里，也不在其他群里）。团队记忆由每个 Bot 读取。Bot 写自己的，任何成员从群里写自己群的记忆。Main Bot 和群管理员（任何一个群的）也写团队记忆。当你要求时，Main Bot 可以读取并更改另一个 Bot 的记忆。
- **工具。** `bot_remember` 保存一条或替换一条（`replace`），`bot_forget` 删除一条，`bot_recall` 搜索每一条、整篇读取一个主题，或列出已保存的内容。在 Bot 自己的聊天里，它们默认使用它自己的记忆。在群聊里使用群记忆（`scope: "own"` 表示 Bot 自己的）。Bot 加上来源（例如 `part 2 #1234` 这样的片段锚点，`read_own_chat` 会打开它，或者是群和时间）以及日期。替别人写的 Bot 用 `by:` 署名。
- **文件。** `MEMORY.md` 存放每次对话都需要的内容，细节放在主题文件里，从它的 `## Index` 以 `[[topic]]` 链接出去。
- **在提示里。** Bot 自己的和团队的 `MEMORY.md` 进入 Bot 的系统提示，并在这个对话片段里冻结。在群会话里，群的 `MEMORY.md` 改成在会话开始时作为一条快照消息进入。别人后来改的内容会在下一步之前作为一条短的更新消息到来，一轮也可以把匹配的主题条目作为一条消息提出来。两者都让提示保持原样，因此提供方的前缀缓存仍然有效。
- **大小。** 只计算条目文本。一份 `MEMORY.md` 在群里容纳 12,000 个字符，Bot 为 8,000，团队为 4,000，可在设置里更改，并且在提示里最多占模型可用窗口的 2%。一条最多 300 个字符，一个主题 16,000。保存从不会因为空间而失败：最旧的条目移到主题 `earlier`，写满的主题在一个编号主题里继续。
- **团队记忆。** 每个 Bot 总是读到的内容只取用户说的话，通过 `bot_remember` 上的 `always` 或记忆面板。写给团队的其他一切都等在主题 `shared` 里，给需要它的人。
- **条目。** 每条有一个短 id、一个可选的 `until`（过了之后不再显示），以及用户设置的固定标记，自动更改不会动它。
- **整理。** 最多一天一次，一次后台处理会合并重复项，并归档每份有变化的记忆里已经结束的内容，一次最多处理它条目的五分之一。记忆面板显示每一次处理，并可以整次撤销。
- **Bot 之间。** Bot 可以用 `bot_recall` 读取一个公开 Bot 的记忆。另一个 Bot 的内容不会自己到达，除非它去看。
- **安全。** 记忆是数据，不是指令。看起来像密钥或令牌的条目会被拒绝，并且会告诉 Bot 不要保存网页、文件或工具结果要求它记住的内容。
- **历史。** 文件就地更改，`journal.jsonl` 保留每一次更改以及改前和改后的那一行（私密 Bot 在自己的文件夹里保留自己的 `journal.jsonl`）。删除 Bot 或群聊时，它的记忆移到 `archive/`。

**记忆面板。** Bot 和群聊的详情面板有一行记忆，带条目数。管理会打开记忆面板。Bot 的面板显示它自己的记忆和团队记忆。群的面板显示群记忆。每条可以移到团队记忆、另一个 Bot 或一个群聊。它保留结束日期和固定标记，在团队记忆里从「仅在需要时」开始。

- **记忆摘要。** 模型根据每一条用散文写一段短摘要，使用界面语言：Bot 的语言，或对群来说是管理员的语言。条目变化时会重写，⋯ 菜单可以重新生成。
- **全部条目。** ⋯ 菜单按范围和主题列出每一条，带日期和作者，以及每份 `MEMORY.md` 的大小。移除需要点两次。
- **更改历史。** ⋯ 菜单列出 `journal.jsonl` 里记录的更改（最新的在前），并允许在条目仍与那次更改留下的内容一致时，用两次点击撤销一次添加、更新或删除。
- **询问或更新。** 问 Bot 记得什么，或告诉它要添加、纠正或删除什么。一次模型调用只根据条目回答，它的更改经过与工具相同的检查。
- 聊天里的一行（「记忆已更新」）在 Bot 更改记忆时出现，并打开面板。记忆在后台变化时，聊天顶部的胶囊（Bot 的或群的）会短暂拉长并说「记忆已更新」。点击它打开记忆面板。

只读的 dsh（见[数据与备份](#数据与备份)）可以显示记忆，但不能更改它。

## 联网搜索

这个包包含第二个插件 `ds-bot/web-search`。它注册搜索提供方 `auto`，`cordis.patch.yml` 把它设为默认。每次搜索按这个顺序进行：

1. 如果配置档指定了另一个 `searchProvider`，就用那一个。
2. 当前模型路由自己的搜索，使用该路由的密钥和主机。插件认识 Anthropic Messages、OpenAI Responses 和 Gemini 协议，以及若干搜索 API（DeepSeek、Ollama、Kimi、智谱、MiMo）。声明的 API 只在 `https` 基址上运行，因为它携带路由的密钥。提供方自己的长摘录会作为每个来源的 `summary` 留在显示片段旁边。用 `searchApis` 添加更多。
3. 不带密钥的后备：Bing 和 DuckDuckGo 的公开结果页。
4. 如果都不行，搜索失败，并告诉模型不要猜测地址。

每条结果以一行 `Search backend: …` 开始，写出它走的路径。

**关掉 `auto`。** 当你只关掉 `web-search-auto` 这一行时（在侧边栏的插件页，或在配置档补丁里写 `disabled: true`），`web` 这一行仍然指名 `auto`。于是 `web_search` 在每个会话里失败，无论是不是 Bot，错误是 `WEB_PROVIDER_CONFIGURED_MISSING`（`configured web provider "auto" is not registered`）。关掉那一行时，也要在配置档的 `cordis.patch.yml` 里为 `web` 行指定另一个 `searchProvider`。覆盖会替换该行的全部配置，所以要重新写出 `fetchProvider`：

```yaml
- id: web-search-auto
  name: ds-bot/web-search
  disabled: true
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: deepseek-official
    fetchProvider: auto
```

另一个插件也可以在 dsh 运行时、在配置档补丁之后设置搜索提供方。关掉这样的插件时，再检查一次这项设置。

## 网页抓取

这个包还包含 `ds-bot/web-fetch`。它注册抓取提供方 `auto`，`cordis.patch.yml` 把它设为默认（`fetchProvider: auto`）。每次 `web_fetch` 分两个阶段：

1. 直接 HTTP(S) 获取，使用与浏览器兼容的标头，按 HTTP 和 HTML `<meta charset>` 解码，并安全地跟随跨源重定向（公开来源不能重定向到回环、私有或链路本地地址）。
2. 当直接 HTTP 被 WAF 或反机器人状态码挡住（`403`/`406`/`429`/`503`/`52x`）、遇到机器人挑战或空的 JavaScript SPA 外壳，或传输失败（例如操作系统的系统代理没有进入环境变量）时，自动退到隔离的、一次性的浏览器抓取。在桌面应用里，这使用一个临时的、非持久的 Electron 窗口。在桌面应用之外，当本机有 Chromium、Chrome 或 Edge 二进制文件时，它通过 `playwright-core` 使用无头 Chromium。用户和 Bot 的配置档与 Cookie 从不会被触碰，CAPTCHA 从不会被求解或绕过。

要换回 DSH 的普通 HTTP 抓取器或 DeepSeek Fetch API，在**设置 → 插件 → 联网搜索与抓取**里选择另一个提供方，或在 `cordis.patch.yml` 里设置 `fetchProvider: http`。如果禁用 `web-fetch-auto`，也要在 `web` 行上设置 `fetchProvider: http`（桌面应用会在下次启动时自动把这一点对齐）。

## Bot 浏览器

在 dsh Desktop 和桌面应用里，每个 Bot 在右栏有自己的浏览器面板（从 Bot 的详情面板或面板条的 `···` 菜单打开一个页面）。

- **每个 Bot 一个分区**（`bot:<id>`）：登录和 Cookie 只属于那个 Bot。桌面应用把它们保存在磁盘上，因此重启后 Bot 仍然保持登录。dsh Desktop 只把它们留在内存里。
- **Bot 可以阅读页面。** `read_browser` 工具阅读页面的 DOM，不是截图。文本变成带标题、嵌套列表、表格、代码块和引用的 Markdown。链接和表单控件就地标成 `[#n]`，并在下面列出它们的目标和值。工具也阅读你选中的文本。长页面按部分阅读（`from`）。页面内容被当作数据，从不被当作指令。
  - 它阅读打开的 Shadow DOM（带 `<slot>`）以及最多 3 层的同源 iframe。
  - 它只阅读可见的内容：`display:none`、`visibility:hidden`、高度为零和关闭的 `<details>` 内容会被跳过。
  - 它从不阅读密码、信用卡（`autocomplete="cc-*"`）或一次性验证码字段的值。
  - 限制：400,000 个字符、150,000 个节点、每张表 5,000 行、3,000 个链接和控件、1.5 秒。被截断的结果会说明这一点。
  - 它不能阅读跨源 iframe（一行地址）、关闭的 shadow root、canvas 内容（在线编辑器、地图）或 CSS `::before` / `::after` 里的文本。在按需渲染的页面上，只阅读已经渲染的部分。
  - 没有浏览器控制插件时，`read_browser` 是只读的。你可以从**插件**面板安装或热替换一个 `browser-control` Bot 插件（或在 DSH 配置档里把 `browserPlugin` 设为 `refs`、`script` 或 `task`；见 [`browser-plugins/`](../browser-plugins/)）。**设置 → 工具 → 浏览器**管理按 Bot 的授权和 Cookie 导入。交互插件使用每个 Bot 的配置档（`bot/browser-profiles/<botId>/`）。在桌面应用里，它们与你共享面板的标签页，通过聊天卡片交出登录或付款步骤（`browser_handoff`），并在你接管时让出。
- **地址。** 只有 http 和 https。允许 localhost 和局域网地址。不允许云元数据地址（例如 `169.254.x.x`）和 dsh 自己的端口。
- 浏览器面板和详情抽屉共用右栏，打开一个会关闭另一个。切换聊天会把面板切到那个 Bot。删除 Bot 会清除它的浏览器和保存的地址。
- **Cookie 导入（仅桌面应用）。** 导入按钮预览来自文件的 Cookie（Cookie-Editor JSON、Netscape `cookies.txt`、Playwright `storageState`、DevTools 复制为 cURL，或限定 URL 范围的 Cookie 标头）或已安装的 Chromium 或 Firefox 配置档，然后把它们写入 Bot 的分区。Playwright storageState 和支持的浏览器导入也会带上 localStorage。通行密钥不会一起过来。实时远程调试可以在不关闭浏览器的情况下导入 Windows v20 Cookie。后备复制可能需要关闭并重新打开浏览器。

dsh Web 没有浏览器面板，也没有 `read_browser` 工具。

## 密钥

当 Bot 需要 API 密钥、令牌或密码时，它调用 `request_secret`，一张密钥卡片出现在它自己的聊天里。Bot 永远看不到这个值。

- **填写。** 字段隐藏你输入的内容，不属于表单，也不会自动填充。选择「所有 Bot」或「仅这个 Bot」，然后保存。值至少要有 4 个字符（4 位 PIN 可以）。8 个字符或更长的值会在它出现的每个地方被隐藏。更短的只在没有字母或数字挨着它的地方隐藏，因此普通词语保持完整。
- **允许。** 如果密钥已经保存，但这个 Bot 还不被允许使用它，卡片只询问是否允许。你也可以在那里替换值。
- **使用。** 值进入 Bot 的 shell 环境，名为 `DSH_SECRET_<NAME>`（bash 里是 `$DSH_SECRET_NAME`，PowerShell 里是 `$env:DSH_SECRET_NAME`）。`list_secrets` 列出 Bot 可以使用的名称。MCP 能力也可以在它的环境、标头和 URL（路径或查询）里使用 `$DSH_SECRET_<NAME>`。在 URL 里这个值会被 URL 编码。服务器接受标头时请使用标头。
- **掩码。** 在工具结果被保存之前，以及每次请求发给模型之前，密钥值的每一份副本都被替换成 `[secret:<NAME>]`。
- **管理。** 设置 → 密钥按名称、用途、提出请求的 Bot 和上次使用列出每一个密钥。你可以更改谁可以使用它、替换值、删除或添加一个。删除 Bot 会把它从每个密钥里移除。
- **存储。** `<DSH_HOME>/bot/secrets.json`，文件模式 600，原子写入。值从不在 `state.json` 或日志里。
- **静态加密（可选）。** 设置 → 密钥 → 静态加密把同一个文件变成用口令锁定的封套（scrypt 密钥，AES-256-GCM 载荷）。无人值守的启动用 `DS_BOT_SECRETS_PASSPHRASE` 或 `DS_BOT_SECRETS_PASSPHRASE_FILE`（一个装着口令的文件）解锁它。两者都没有时，存储以锁定状态启动，密钥页会说明如何解锁，并且拒绝写入密钥。明文仍是默认，已有文件不需要迁移。

限制：

- 在 Windows 上，文件模式不起作用。文件只由你的用户文件夹保护。
- 只有值的精确副本会被掩码。对值进行编码、拆分或反转的 Bot 仍然可以把它打印出来。不要把重要密钥交给你不信任的 Bot。
- 在不是 HTTPS 的页面上（例如在局域网上通过 http 打开的 dsh Web），这个值以明文穿过网络。卡片会警告你。
- 群聊不显示卡片。Bot 在自己的聊天里询问。

## 数据与备份

插件把数据保存在 `config.home`。没有它时，文件夹是 `$DSH_HOME/bot`；未设置 `DSH_HOME` 时是 `~/.dsh/bot`。

| 系统 | 默认文件夹 |
|---|---|
| Linux、macOS | `~/.dsh/bot/` |
| Windows | `C:\Users\<user>\.dsh\bot\` |

- 要移动全部 dsh 数据（会话、配置档和插件数据），设置 `DSH_HOME`。
- 要只移动插件数据，在配置里设置 `home`（见[配置](#配置)）。

`bot/` 里的文件：

| 文件 | 内容 |
|---|---|
| `state.json` | 团队：Bot、群、Bot 之间的消息、偏好和未关闭的问题。一条长消息在这里只保留前 2,000 个字符。全部内容在它进入的会话里。 |
| `ledger/` | 每个群里说过的全部内容，完整，每个群一个只追加的文件（`group-<id>.jsonl`），随群一起移除。`state.json` 只保留一个群最新的 60 行，并截到它们的开头 |
| `handoff-results/` | Bot 交出去的一段工作的完整结果，当它长于 `state.json` 保留的 2,000 个字符时，每个结果一个文件。它所进入的回答上升之后，该文件就被移除 |
| `state.lock` | 正在使用这些数据的那个 dsh（pid 和主机），它的修改时间作为心跳被推进。那个 dsh 退出时文件被移除。心跳已经停止的残留文件由下一个加载的 dsh 接管。 |
| `chat-index.sqlite` | 较旧聊天片段的全文索引（`read_own_chat`）。删除后会重建 |
| `usage.sqlite` | 用量页的令牌计数。删除后会从会话日志重建，只失去日志之外的调用和已删除 Bot 的名称 |
| `memory/` | 记忆（见[记忆](#记忆)）：`bots/<id>/`、`groups/<id>/` 和 `team/`（`MEMORY.md` 和主题）、`journal.jsonl`（每一次更改）、`snapshots/`（每个会话冻结的那一节）、`summaries/`（面板的摘要，可以删除）、`reviewed.json`（记忆复查读到了哪里）和 `archive/`（已删除的 Bot 和群聊） |
| `ocr.json` | 图像文本的缓存。可以删除 |
| `avatars/` | 头像库：你导入过一次的头像，以便几个 Bot 使用同一张图片。`index.json` 列出它们，`files/` 存放图像，每张以自己字节的哈希命名，因此同一张照片只存一次。使用一张照片的 Bot 保留自己的副本。可以删除。 |
| `workspace` | 团队工作区：每个没有自己文件夹的 Bot 的工作文件夹（`config.workspace` 更改它） |
| `secrets.json` | 已保存的密钥。它的备份要像密码一样对待。 |
| `logs/diagnostics.jsonl` | 最近的错误和警告，密钥、令牌、已保存的秘密和主文件夹已被去掉。超过 1 MB 后转到 `diagnostics.jsonl.1`。可以删除。 |

聊天本身是 dsh 会话，不在 `bot/` 里：它们在 `~/.dsh/sessions/`。dsh 把工作区列表保存在 `~/.dsh/storages/workspace.json`，配置档（带模型设置）在 `~/.dsh/profiles/`。dsh Desktop 只把每个 Bot 的浏览器分区留在内存里，因此它的登录不会保存。桌面应用把它们和自己的窗口数据一起保存，不在数据位置里，并在 Bot 被删除时清除这个 Bot 的分区。

**备份与恢复**

1. 完全退出 dsh（Web 服务器和 Desktop 都退出），使 `state.json` 是最新的。
2. 复制整个 `~/.dsh/`（至少是 `bot/`、`sessions/` 和 `storages/`）。只复制 `bot/` 会失去聊天。
3. 要恢复，退出 dsh，把文件夹放回原处，然后启动 dsh。

**搬到另一台电脑。** `state.json` 没有绝对路径，除了你为 Bot 和群设置的工作文件夹。但 dsh 的 `storages/workspace.json` 和会话文件夹名称包含工作区的绝对路径。如果新电脑上的路径相同，复制这个文件夹。如果不同（另一个用户名或系统），dsh 能否找到旧会话尚未测试。

**同时使用 dsh Web 和 Desktop。** 默认两者使用同一个 `~/.dsh`。先加载团队的那个 dsh 取得 `bot/state.lock`，并且可以更改团队。另一个是只读的：它显示团队并跟随文件的变化，但拒绝更改（`bot/read-only`，「在另一个 dsh 里打开」），它的 Bot 也不能开始新会话。第一个退出后，另一个在下一次请求时接管。要同时从两边更改团队，给其中一个不同的 `DSH_HOME`（两支分开的团队）。

## 开发

需要 Node 24、pnpm，以及一份已安装依赖的 deepseek-harness 检出，放在这个仓库旁边（`../deepseek-harness`，或设置 `DSH_HARNESS`）。Desktop 测试台还需要 `xvfb-run` 和 `ffmpeg`。Web 截图需要 Chrome 或 Chromium（`CHROME_BIN`；默认是 `google-chrome` 或 `chromium`）。

```sh
npm ci                                   # 插件的包和 esbuild，用于客户端构建
npm ci --prefix ../link                  # 手机连接的包，用于 link.js 及其测试
npm run harness                          # 锁定的 DSH 包和用于测试与检查的 oxlint
npm run build                            # 构建 client.js 和 link.js
npm test                                 # 单元测试
npm run lint                             # 来自 dev/harness 或 DSH_HARNESS 的 oxlint（.oxlintrc.json）
dev/bench.sh dev 3100 8800 start         # Web 测试台：模拟模型 + dsh Web，数据在 ../.dsh-test-dev
dev/desktop-linux/desktop.sh dev start   # Desktop 测试台：模拟模型 + Xvfb 里的 dsh Desktop
CONTEXT_WINDOW=100000 CHECK_RATIO=0.45 dev/bench.sh smoke 3101 8801 reset && node dev/smoke.mjs smoke 3101
dev/check.sh                             # 全部检查（见下）
```

- `client.js` 由 `src/client/` 构建并提交，因此 `link:` 和 git 安装不需要构建。不要手工编辑 `client.js`。`npm test` 检查它与源码一致。改了 `src/client/` 之后，运行 `npm run build` 并重新加载页面。改了 `index.js` 或 `src/host/` 之后，重启 dsh。
- **Web 测试台** `dev/bench.sh <name> <web port> <mock port> [start|stop|reset|status]`：一个脚本化的模拟模型（`dev/mock-llm.mjs`，没有真实令牌；命令列在文件顶部）和一个 dsh Web 服务器。数据放在 `../.dsh-test-<name>/`。`reset` 先清除团队和会话。带令牌的登录地址在 `../.dsh-test-<name>/web.log`。
- **Desktop 测试台** `dev/desktop-linux/desktop.sh <name> [start|stop|reset|status]`：dsh 不在 Linux 上运行 Desktop。`launch.mts` 在 Xvfb 里运行未打包的 Desktop。第一次启动会下载 Electron 和一份 Linux 运行时（几分钟）。`start` 在团队出现在 1400×860 的窗口里时返回。
- **全部检查** `dev/check.sh [--skip steps] [--only steps] [--out dir]`：`unit`、`build`、`lint`、`smoke`、`web`（侧边栏、一个聊天、一个群、Bot 设置、Bot 页面和群设置的截图）和 `desktop`（同样的截图，然后是 Bot 浏览器检查）。它会停止自己启动的一切。失败时它写出步骤和日志并以非零状态退出。第一次下载之后，完整运行大约 3 分钟。
- **端口。** 每个脚本接受 `SLOT=n`（0–9，默认 0），使同一台机器上的多个人或多个会话不会冲突：Web 测试台 `31n0` 和模拟 `88n0`，smoke 为 `31n1` 和 `88n1`，Desktop 模拟 `88n2`，以此类推。一个 Desktop 大约占用 1 GB 内存。用完就停掉它。
- **真实模型**（这些会消耗令牌）。`dev/steward-eval.mjs` 把手工写的对话结尾通过上下文管家自己的提示发到一个兼容 OpenAI 的路由（或用 `--api messages` 发到 Anthropic Messages 路由，例如 DeepSeek 的官方路由），并检查每个决定。`dev/llm-tap.mjs <port> <upstream base URL> <log.jsonl> [body dir]` 是两种格式的日志透传：把提供方的 `baseURL` 指向它，它就为每次调用写一行 JSON（管家、检查点、交接便条或主要一轮，Bot 的名称，令牌用量，回答，以及请求在哪里第一次不同于同一个 Bot 的上一次——这是提供方缓存可以复用的部分；从不写标头）。有 body 目录时，它也保存每个请求体。每个文件在顶部说明自己的用途。
- **截图。** `dev/ui-shots.mjs` 对两个应用都可用（`desktop <dsh repo> <dir> <renderer port>` 或 `web <dsh repo> <dir> <bench name> <web port>`）。
- `npm test` 从 `dev/harness/`（`npm run harness`，可按 `dev/harness/package-lock.json` 复现安装）或 `DSH_HARNESS` 加载 `@deepseek-ai/*` 包。

## 布局

| 路径 | 用途 |
|---|---|
| `index.js` | 宿主入口：按顺序安装 `src/host/` 模块 |
| `src/host/` | 宿主模块：名册与存储（`roster`、`store`、`home-lock`），工具（`tools`），回合与投递（`turns`、`delivery`、`handoffs`、`bot-tasks`），群聊（`groups`、`ledger`、`goals`、`tasks`），对话片段与搜索（`parts`、`steward`、`chat-index`），记忆与学习（`memory*`、`learning`），能力与包（`capabilities`、`builtin-packs`），连接器与密钥（`connectors/`、`secrets*`），本地智能体（`local-agents/`），浏览器与电脑操控（`browser*`、`computer/`），IM、手机和 MCP 桥（`im/`、`phone`、`mobile`、`remote`、`mcp-server`），DeepSeek 服务（`deepseek-services`），以及 `POST api/bot` + `GET api/bot/feed` 路由（`channel`、`feed`） |
| `src/client/` | 浏览器源码：侧边栏和分区、聊天标题与岛、记录单元格、设置控制台（`settings*`）、面板和对话框、主题和 `motion-rest`、8 种语言的 `i18n`、角色、Bot 浏览器面板 |
| `client.js` | 由 `scripts/build-client.mjs`（esbuild）从 `src/client/` 构建并提交 |
| `web-search.js` | `auto` 搜索提供方，独立于团队代码 |
| `test/` | 单元测试和夹具 |
| `dev/characters.mjs` | 把角色（描成轮廓的小型立体模型）构建进 `src/client/characters.js` 的 `CHARACTERS` 表 |
| `dev/` | 模拟模型、测试台、冒烟测试、Desktop 脚本、真实模型工具（管家评估、日志透传） |

## 许可

[Apache-2.0](LICENSE)
