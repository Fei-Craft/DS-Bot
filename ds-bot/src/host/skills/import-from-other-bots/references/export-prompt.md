# Export prompt for the source assistant

Give the user a prompt they can copy into the other Bot or assistant. Put **only** the prompt inside a fenced code block. Match the user's language: Chinese prompt if they write Chinese, English prompt if they write English. If mixed or unclear, give both, each in its own code block, and say which to use.

Do not wrap the prompt in quotes. Do not add commentary inside the code block. After the block, add the short source-tool tips below that match the named product, or the generic tips if the source is unknown.

## What the prompt must collect

The source should fill these headings as a single Markdown document. Skip a heading only when it has nothing durable to say. Prefer facts the user would still want in a new tool, not a chat transcript.

1. User profile and lasting facts — name or preferred address, role, time zone, long-term preferences, usual machines and folders.
2. Collaboration style and standing rules — tone, format, things to avoid, workflow conventions.
3. People, organizations, projects, and key decisions that still matter.
4. This Bot's own persona, duties, and system instructions, when the user is moving a specific role.
5. Reusable workflows, skills, and prompt templates (name, when to use, the steps or text).
6. Recurring tasks, reminders, and monitoring (what it does, how often, time zone, intent). Do not enable anything yet.
7. External tools, connectors, and MCP servers — **names and purpose only**.

## Safety line the prompt must include

The source must **not** export passwords, API keys, tokens, cookies, private keys, recovery codes, bank or payment details, or any other secret. If a workflow needs a credential, list only the **name** of the credential to reconfigure later (for example `GITHUB_TOKEN`), never a value.

## English prompt

```
Export a migration pack I can import into another assistant (DS Bot). Reply with one Markdown document using the headings below. Use my current language. Include only durable facts, standing rules, and reusable workflows — not a chat dump, not one-off debugging, not file paths that only made sense in a past task.

Skip a heading when you have nothing durable to say. Keep each fact short and concrete. If this reply would be truncated, stop at a heading boundary and tell me the next heading to continue from.

# Migration pack

## 1. User profile and lasting facts
Preferred name or address, role, time zone, long-term preferences, usual environment (OS, machines, working folders at a high level).

## 2. Collaboration style and standing rules
Tone, format, things to avoid, and workflow conventions I expect you to keep across tasks.

## 3. People, organizations, projects, and key decisions
Who matters, which projects or workstreams are active, and decisions that should not be rediscovered.

## 4. This assistant's persona and duties
Only if I am migrating this role: your name, role label, responsibilities, and current system / custom instructions (the durable parts).

## 5. Reusable workflows, skills, and prompt templates
For each: a short name, when to use it, and the steps or prompt text.

## 6. Recurring tasks, reminders, and monitoring
For each: what it should do, how often, time zone, and why. Describe intent only. Do not claim it is already scheduled elsewhere.

## 7. External tools, connectors, and MCP servers
Names and purpose only. If a tool needs a credential, list the credential *name* to reconfigure later (for example GITHUB_TOKEN).

## Safety — do not export
Do not include passwords, API keys, tokens, cookies, private keys, recovery codes, bank or payment details, or any other secret value. If a past message contained one, omit it and name only the credential that must be re-entered in the new tool.
```

## Chinese prompt

```
请导出一份我可以导入到另一个助手（DS Bot）的迁移包。只用一份 Markdown 文档回复，并使用下面的标题。用我现在的语言。只写仍然长期有用的事实、规则和可复用工作流，不要倒出整段聊天，不要一次性排障记录，也不要只对旧任务有意义的文件路径。

某一节没有长期可迁移的内容就跳过。每条事实写短、写具体。如果回复可能被截断，请停在某个标题边界，并告诉我下一节从哪个标题继续。

# 迁移包

## 1. 用户档案与长期事实
称呼、角色、时区、长期偏好、常用环境（系统、机器、工作目录的高层描述）。

## 2. 协作风格与长期行为规则
语气、格式、忌讳、以及跨任务都要遵守的工作流约定。

## 3. 重要人物、组织、项目/工作线与关键决策
还需要记住的人、仍在进行的项目或工作线、以及不应重新发现的决策。

## 4. 本助手的人设、职责与系统说明
仅当我要迁移这个角色时：名称、职责标签、负责的工作、以及当前系统/自定义指令里可长期保留的部分。

## 5. 常用工作流 / Skill / 提示词模板
每一项写：短名称、何时使用、步骤或提示词正文。

## 6. 定时任务 / 提醒 / 监控需求
每一项写：要做什么、频率、时区、意图。只描述需求，不要声称已在别处排好程。

## 7. 常用外部工具 / 连接器 / MCP
只列名称和用途。如果某项需要凭据，只写稍后需要重新配置的凭据*名称*（例如 GITHUB_TOKEN）。

## 安全红线 — 禁止导出
不要包含密码、API Key、Token、Cookie、私钥、恢复码、银行卡或支付信息，以及任何其他秘密值。如果旧对话里出现过，请省略该值，只点名需要在新工具里重新填写的凭据名称。
```

## Source-tool tips

Give only the tips that match the source the user named. If they did not name one, give the generic block.

- **Generic:** Ask the source for one Markdown document, not a full chat export. If the reply is cut off, tell it to continue from the last heading. A file they attach here should be that Markdown (or a `.txt` of it).
- **ChatGPT / Custom GPT:** Paste the prompt into that chat (or the Custom GPT you are moving). If ChatGPT offers a data-export zip, do not send the zip here; have it write the seven-section document instead.
- **Claude:** Paste into that Project or chat. Prefer project instructions and memory over a raw conversation export.
- **Cursor / Grok Bot:** Ask it to summarize User Rules, memories, and skills into the seven sections. Do not dump the repository or agent transcripts.
- **OpenClaw:** Ask for the same seven sections. Do not paste workspace dumps, `.env`, or credential stores.
- **Coze / Dify / Poe / self-hosted:** Ask the bot (or paste its instruction and knowledge text into the prompt as context) to rewrite durable parts into the seven sections. Never copy console API keys.

After they paste or attach the document, go to [review-plan.md](review-plan.md).
