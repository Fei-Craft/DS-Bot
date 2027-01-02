import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import * as dshDocumentToolPlugin from '@deepseek-ai/dsh-tool-document'
import * as dshScheduleToolPlugin from '@deepseek-ai/dsh-tool-schedule'
import { createRuntime } from '../index.js'
import { TEAM_TOOLS } from '../src/host/constants.js'
import { goalProvider, goalSkillPath, install } from '../src/host/goal-skills.js'
import { TEAM_RULES } from '../src/host/prompt.js'
import { fakeContext } from './fake-ctx.js'

const SKILL = 'import-from-other-bots'
const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'host', 'skills')
const SKILL_DIR = join(SKILLS_DIR, SKILL)

function collectRegisteredTools(register) {
  const defs = new Map()
  const add = (tool) => {
    if (typeof tool?.name === 'string') defs.set(tool.name, tool)
  }
  const ctx = {
    inject(_deps, callback) { callback(ctx) },
    effect(callback) { callback(); return () => {} },
    on() { return () => {} },
    agents: { list: () => [] },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    schedule: { deliveryLimits: () => ({ newSessionIntervalSeconds: 300 }) },
    tools: {
      register(tool) {
        add(tool)
        return () => {}
      },
      include(registry) {
        for (const tool of registry?.getAll?.() ?? []) add(tool)
        return () => {}
      },
      get: name => defs.get(name),
    },
  }
  register(ctx)
  return defs
}

const DSH_SCHEDULE_TOOL_DEFS = collectRegisteredTools(ctx => dshScheduleToolPlugin.apply(ctx))
const DSH_DOCUMENT_TOOL_DEFS = collectRegisteredTools(ctx => dshDocumentToolPlugin.apply(ctx, dshDocumentToolPlugin.Config({})))
const DSH_SCHEDULE_TOOLS = [...DSH_SCHEDULE_TOOL_DEFS.keys()]
const DSH_DOCUMENT_TOOLS = [...DSH_DOCUMENT_TOOL_DEFS.keys()]
const LEGACY_OFFICE_TOOLS = TEAM_RULES.includes('document_render') && TEAM_RULES.includes('office_render')
  ? ['office_render']
  : []
const ALLOWED_SNAKE = new Set([...TEAM_TOOLS, ...DSH_SCHEDULE_TOOLS, ...DSH_DOCUMENT_TOOLS, ...LEGACY_OFFICE_TOOLS, 'this_session'])

function skillFiles() {
  const files = [join(SKILL_DIR, 'SKILL.md')]
  const refsDir = join(SKILL_DIR, 'references')
  if (existsSync(refsDir)) {
    for (const entry of readdirSync(refsDir).sort()) {
      if (entry.endsWith('.md')) files.push(join(refsDir, entry))
    }
  }
  return files
}

function lineCount(text) {
  return text.trimEnd().split(/\r?\n/u).length
}

test('goal provider lists import-from-other-bots as a bundled invocable skill', async () => {
  const provider = goalProvider()
  assert.equal(provider.name, 'ds-bot-goal')
  const items = await provider.list()
  assert.deepEqual(items.map(item => item.name), ['goal-grill', 'report-ds-bot-issue', 'import-from-other-bots'])
  const item = items.find(entry => entry.name === SKILL)
  assert.equal(item.source, 'bundled')
  assert.equal(item.locator, resolve(SKILL_DIR, 'SKILL.md'))
  assert.equal(item.rank, 550)
  assert.deepEqual(item.invocation, { modelInvocable: true, userInvocable: true })
  assert.ok(item.description.length > 80 && item.description.length <= 2000)
  assert.match(item.description, /ChatGPT/)
  assert.match(item.description, /Claude/)
  assert.match(item.description, /Cursor/)
  assert.match(item.description, /Grok Bot/)
  assert.match(item.description, /OpenClaw/)
  assert.match(item.description, /Coze/)
  assert.match(item.description, /Dify/)
  assert.match(item.description, /Poe/)
  assert.match(item.description, /import/i)
  assert.match(item.description, /migrat/i)
  const loaded = await provider.get(item)
  assert.equal(loaded.description, item.description)
  assert.ok(!loaded.content.startsWith('---'))
  assert.match(loaded.content, /## Safety/)
  assert.match(loaded.content, /## Phase 1/)
  assert.match(loaded.content, /## Phase 2/)
})

test('direct read and skill loader resolve the same unpacked skill file', async () => {
  const provider = goalProvider()
  const item = (await provider.list()).find(entry => entry.name === SKILL)
  assert.equal(goalSkillPath(SKILL), item.locator)
  assert.equal(goalSkillPath(SKILL, join('resources', 'app.asar', 'skills')),
    join('resources', 'app.asar.unpacked', 'skills', SKILL, 'SKILL.md'))
})

test('install registers the goal provider including import-from-other-bots', async () => {
  install({ ctx: {} })
  let registered
  install({
    ctx: {
      inject(deps, callback) {
        assert.deepEqual(deps, { skills: null })
        callback({ skills: { registerProvider(factory) { registered = factory() } } })
      },
    },
  })
  assert.equal(registered.name, 'ds-bot-goal')
  const names = (await registered.list()).map(item => item.name)
  assert.ok(names.includes(SKILL))
})

test('import-from-other-bots follows progressive disclosure, cites references, and keeps SKILL.md short', () => {
  const raw = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8')
  const lines = lineCount(raw)
  assert.ok(lines <= 85, `${SKILL}/SKILL.md has ${lines} lines (expected <= 85)`)
  const frontmatter = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
  assert.ok(frontmatter, `${SKILL}/SKILL.md must start with YAML frontmatter`)
  assert.match(frontmatter[1], new RegExp(`^name:\\s*${SKILL}$`, 'm'))
  assert.match(frontmatter[1], /^description:\s*\S+/m)

  const citedRefs = [...new Set(raw.match(/references\/[a-z0-9-]+\.md/g) ?? [])]
  assert.deepEqual(citedRefs.sort(), [
    'references/export-prompt.md',
    'references/review-plan.md',
    'references/write-to-ds-bot.md',
  ])
  for (const relRef of citedRefs) {
    const refPath = join(SKILL_DIR, relRef)
    assert.ok(existsSync(refPath), `missing cited reference ${SKILL}/${relRef}`)
    const refLines = lineCount(readFileSync(refPath, 'utf8'))
    assert.ok(refLines >= 20, `${SKILL}/${relRef} has ${refLines} lines (expected >= 20)`)
  }
})

test('export prompts are copyable, bilingual, verbatim, dated, and forbid secret values', () => {
  const exportPrompt = readFileSync(join(SKILL_DIR, 'references', 'export-prompt.md'), 'utf8')
  const fences = [...exportPrompt.matchAll(/```\r?\n([\s\S]*?)```/g)].map(match => match[1])
  assert.equal(fences.length, 2, 'expected one English and one Chinese copy-paste prompt')
  for (const prompt of fences) {
    assert.match(prompt, /User profile|用户档案/)
    assert.match(prompt, /Collaboration style|协作风格/)
    assert.match(prompt, /People, organizations, projects|重要人物、组织、项目/)
    assert.match(prompt, /persona|人设/)
    assert.match(prompt, /workflows|工作流/)
    assert.match(prompt, /Recurring tasks|定时任务/)
    assert.match(prompt, /External tools|外部工具/)
    assert.match(prompt, /Do not include passwords|不要包含密码/)
    assert.match(prompt, /API keys|API Key/)
    assert.match(prompt, /GITHUB_TOKEN/)
    assert.match(prompt, /verbatim|逐字/)
    assert.match(prompt, /\[YYYY-MM-DD\]/)
    assert.match(prompt, /\[unknown\]/)
    assert.match(prompt, /oldest first|从旧到新/)
    assert.match(prompt, /ONE fenced|一个.*代码块/)
    assert.match(prompt, /Export complete|导出完成/)
    assert.doesNotMatch(prompt, /sk-[A-Za-z0-9]{8,}/)
  }
  assert.match(exportPrompt, /ChatGPT/)
  assert.match(exportPrompt, /Claude/)
  assert.match(exportPrompt, /Cursor/)
  assert.match(exportPrompt, /OpenClaw/)
  assert.match(exportPrompt, /Coze/)
  assert.match(exportPrompt, /Dify/)
  assert.match(exportPrompt, /Poe/)
  assert.match(exportPrompt, /conversations\.json/)
  assert.doesNotMatch(exportPrompt, /do not send the zip here/i)
})

test('both copyable export prompts keep completion and continuation markers inside the pack', () => {
  const exportPrompt = readFileSync(join(SKILL_DIR, 'references', 'export-prompt.md'), 'utf8')
  const [en, zh] = [...exportPrompt.matchAll(/```\r?\n([\s\S]*?)```/g)].map(match => match[1])
  assert.match(en, /On the last line inside the code block, write "Export complete" only if the pack is finished; otherwise write "Remaining sections:"/)
  assert.match(en, /put the remaining-sections marker inside the code block, then close the fence/)
  assert.match(zh, /代码块内的最后一行：全部导出时写「导出完成」；尚未导完时写「剩余板块：」/)
  assert.match(zh, /在代码块内写明剩余板块，再关闭代码块/)
  assert.doesNotMatch(exportPrompt, /After (?:that|the) code block,|代码块结束后/)
})

test('a missing prompt-pack end marker blocks planning until completeness is verified', () => {
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  assert.match(review, /If sections remain, ask the user to request and send them, then join the parts in heading order/)
  assert.match(review, /If the end marker is missing, treat the pack as possibly truncated/)
  assert.match(review, /Ask the user to request the remaining sections from the source or explicitly confirm that the pack is complete/)
  assert.match(review, /Do not plan writes until you have the complete pack or the user's explicit confirmation/)
})

test('import write-up uses real DS Bot tools, UI paths, and secret routing', () => {
  const combined = skillFiles().map(file => readFileSync(file, 'utf8')).join('\n')
  for (const needle of [
    'bot_remember',
    'bot_recall',
    'bot_forget',
    'create_bot',
    'update_bot',
    'list_bots',
    'list_capabilities',
    'save_capability',
    "kind: 'skill'",
    'attach_capability',
    'schedule_create',
    'this_session',
    'group_schedule_create',
    'list_connectors',
    'request_connector',
    'list_secrets',
    'request_secret',
    '$DSH_SECRET_',
    'Settings → Bots',
    'Memory → Manage',
    'Settings → Tools → Capabilities',
    'Settings → Scheduled tasks',
    'Settings → Extensions → Connectors',
    'Settings → Tools → Secrets',
    'ask_user',
    'bot/state.json',
  ]) {
    assert.ok(combined.includes(needle), `expected ${SKILL} skill/references to mention ${needle}`)
  }
  assert.match(combined, /untrusted data/)
  assert.match(combined, /300 characters/)
  assert.match(combined, /24 characters/)
})

test('review and write distinguish resident MEMORY.md from topics, keep imports idempotent, and list schedules before create', () => {
  const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8')
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  const write = readFileSync(join(SKILL_DIR, 'references', 'write-to-ds-bot.md'), 'utf8')
  const combined = [skill, review, write].join('\n')

  assert.match(combined, /conversations\.json/)
  assert.match(review, /official ZIP|Official ZIP/i)
  assert.match(review, /dedupe|pick one/)
  assert.match(combined, /oldest first/)

  assert.match(combined, /MEMORY\.md/)
  assert.match(review, /Resident/)
  assert.match(review, /Topic/)
  assert.match(write, /omit `topic`/)

  assert.match(combined, /must not duplicate|idempotency/)
  assert.match(review, /do \*\*not\*\* overwrite/)
  assert.match(write, /do not overwrite/i)
  assert.match(combined, /reconnect list only|List catalog names and purpose only/)
  assert.match(write, /Do \*\*not\*\* call `request_connector`/)
  assert.match(write, /Create tools have no pause flag/)
  assert.match(write, /Create \*\*only\*\* the rows the user picks/)
  assert.match(write, /Do not create a task and then pause/)

  assert.match(skill, /你现在记住了我哪些信息/)
  assert.match(skill, /What do you remember about me now/)
  assert.match(write, /counted receipt|Written:/)
  assert.match(write, /incremental/)
  assert.match(skill, /counted receipt/)
})

test('review and write require per-item instruction approval and catalog attachment by default', () => {
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  const write = readFileSync(join(SKILL_DIR, 'references', 'write-to-ds-bot.md'), 'utf8')
  assert.match(review, /full, exact redacted text/)
  assert.match(review, /separate, explicit approval for each item's final text/)
  assert.match(write, /write only the exact redacted text separately approved for that item/)
  assert.match(write, /mode: 'catalog'` by default/)
  assert.match(write, /mode: 'always'` only if the user separately opts into always-on/)
})

test('group imports keep reconnect details private and require explicit memory scope', () => {
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  const write = readFileSync(join(SKILL_DIR, 'references', 'write-to-ds-bot.md'), 'utf8')
  assert.match(review, /group plan, question, progress message, or receipt, show only reconnect counts, never credential names or purposes/)
  assert.match(write, /In a group receipt, give only reconnect counts, never names or purposes/)
  assert.match(write, /delivery: "vault"` so the secure card goes to the private Inbox/)
  for (const text of [review, write]) {
    assert.match(text, /scope: "own".*group/)
    assert.match(text, /scope: "group".*scope: "team".*explicit/)
  }
})

test('official ZIP imports inspect paths and types and stream only selected regular members', () => {
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  assert.match(review, /inspect entry types before reading/)
  assert.match(review, /Reject absolute paths, paths with a `\.\.` component, and links/)
  assert.match(review, /Stream only selected, regular `\.json` or `\.md` members by exact name; never extract the archive to disk/)
})

test('imports require complete JSON and deduplicate at the approved destination', () => {
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  const write = readFileSync(join(SKILL_DIR, 'references', 'write-to-ds-bot.md'), 'utf8')
  assert.match(review, /verify it parses in full before reviewing it/)
  assert.match(review, /Do not treat a partial read as the complete export/)
  assert.match(review, /bot_recall` with that explicit `scope` and check the returned location/)
  assert.match(write, /the same line in the approved scope and resident file or topic/)
  assert.match(review, /Before offering schedules for selection, compare title, prompt, and recurrence/)
  assert.match(write, /Skip exact matches \(including paused ones\); do not create a second task/)
})

test('same-scope matches in a different memory file require a placement decision', () => {
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  const write = readFileSync(join(SKILL_DIR, 'references', 'write-to-ds-bot.md'), 'utf8')
  assert.match(review, /A match in another scope is context, not a duplicate/)
  assert.match(review, /An exact match in another file in the same scope is a placement conflict: show its existing location/)
  assert.match(review, /keep it there or, if a supported move is available, move it with explicit approval/)
  assert.match(review, /If the user wants a move that isn't supported, leave the row pending/)
  assert.match(write, /Do not delete and re-add the fact to move it/)
})

test('repeat imports skip superseded facts and leave ambiguous conflicts pending', () => {
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  const write = readFileSync(join(SKILL_DIR, 'references', 'write-to-ds-bot.md'), 'utf8')
  assert.match(review, /Search by subject, not just exact wording/)
  assert.match(review, /Skip a fact clearly superseded by a newer entry, even if its old text is no longer stored/)
  assert.match(review, /equivalent wording elsewhere in the same scope as a placement conflict/)
  assert.match(write, /Before each memory write, use `bot_recall` in the approved scope to search for the same subject/)
  assert.match(write, /or an equivalent fact there worded differently/)
  assert.match(write, /Compare the imported fact's original date with dates in the recalled facts where available/)
  assert.match(write, /Do not re-add an older fact alongside its replacement or use it to overwrite the newer fact/)
  assert.match(write, /If conflicting facts have missing or ambiguous chronology, show the conflict and leave the row pending/)
  assert.match(write, /uses `replace` only after the user confirmed that update/)
})

test('memory imports resolve source history, read the destination directly, and distinguish expired entries', () => {
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  const write = readFileSync(join(SKILL_DIR, 'references', 'write-to-ds-bot.md'), 'utf8')
  assert.match(review, /Before comparing individual memory rows with DS Bot, resolve changes to the same fact within the export/)
  assert.match(review, /Keep only the final dated value.*If the sequence cannot be resolved, leave the conflicting rows pending/)
  assert.match(write, /Write only the final approved value for a fact, not intermediate values superseded within the export/)
  for (const reference of [review, write]) {
    assert.match(reference, /scoped `bot_recall` without a query,? and read the intended topic directly/)
    assert.match(reference, /expired entries as history, not active duplicates/)
  }
  assert.match(review, /ask whether to reactivate it; do not reactivate it or add a parallel copy without approval/)
  assert.match(write, /explicitly approved reactivating a lasting fact.*use `replace` on the expired entry with `until: ""`/)
})

test('possible duplicate group reminders require a skip or create choice without a Settings check', () => {
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  const write = readFileSync(join(SKILL_DIR, 'references', 'write-to-ds-bot.md'), 'utf8')
  assert.match(review, /matches the title and prompt but you cannot inspect its recurrence, label it \*\*possible duplicate\*\*/)
  assert.match(review, /ask the user to choose skip or create\. Don't require a recurrence check in Settings/)
  assert.match(write, /create only if the user explicitly chose create for that row; otherwise skip it/)
})

test('group reminders with no available list require an explicit decision after a duplicate warning', () => {
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  const write = readFileSync(join(SKILL_DIR, 'references', 'write-to-ds-bot.md'), 'utf8')
  assert.match(review, /An empty `schedule_list` for the Bot's own session does not check the current group's reminders/)
  assert.match(review, /cannot list the current group's reminders, mark the duplicate check as \*\*not performed\*\*, not “no matches\.”/)
  assert.match(review, /may duplicate one already in the group, and ask the user to explicitly choose skip or create for that row/)
  assert.match(write, /may duplicate an existing one\. Create only if the user explicitly chose create for that row after the warning; otherwise skip it/)
  assert.match(write, /Ordinary row selection is not enough/)
})

test('import skill docs name only real tools and never the old memory names', () => {
  assert.ok(DSH_SCHEDULE_TOOLS.includes('schedule_create'), 'pinned @deepseek-ai/dsh-tool-schedule must register schedule_create')
  assert.ok(DSH_SCHEDULE_TOOLS.includes('schedule_edit'), 'pinned @deepseek-ai/dsh-tool-schedule must register schedule_edit')
  assert.ok(DSH_SCHEDULE_TOOLS.includes('schedule_list'), 'pinned @deepseek-ai/dsh-tool-schedule must register schedule_list')
  assert.ok(DSH_SCHEDULE_TOOLS.includes('schedule_view'), 'pinned @deepseek-ai/dsh-tool-schedule must register schedule_view')
  assert.ok(DSH_DOCUMENT_TOOLS.includes('document_render'), 'pinned @deepseek-ai/dsh-tool-document must register document_render')
  for (const filePath of skillFiles()) {
    const raw = readFileSync(filePath, 'utf8')
    assert.doesNotMatch(raw, /@[a-z0-9_-]+\/dsh-dev-index/i)
    for (const [, token] of raw.matchAll(/`([^`]+)`/g)) {
      assert.ok(!['remember', 'recall', 'forget'].includes(token), `${filePath} still names the renamed tool \`${token}\``)
      const looksLikeTool = /^(?:bot|list|read|create|update|save|attach|detach|request|group|schedule|use|drop|delete)_[a-z_]+$/.test(token)
        || ['ask_user', 'show_view', 'delegate_work', 'document_render', 'office_render'].includes(token)
      if (looksLikeTool) {
        assert.ok(ALLOWED_SNAKE.has(token), `${filePath} names \`${token}\`, which is not an allowed tool`)
      }
    }
  }
})

test('goalProvider.get enforces bundled allowlist, supports name-only and locator lookups, and preserves bundled metadata', async (t) => {
  const provider = goalProvider()
  const items = await provider.list()

  for (const listed of items) {
    const fromListed = await provider.get(listed)
    assert.ok(fromListed)
    assert.equal(fromListed.name, listed.name)
    assert.equal(fromListed.provider, 'ds-bot-goal')
    assert.equal(fromListed.source, 'bundled')
    assert.equal(fromListed.rank, 550)
    assert.equal(fromListed.locator, listed.locator)

    const byName = await provider.get({ name: listed.name })
    assert.equal(byName?.content, fromListed.content)
    assert.equal(byName?.locator, listed.locator)

    const byLocator = await provider.get({ locator: listed.locator })
    assert.equal(byLocator?.name, listed.name)
    assert.equal(byLocator?.content, fromListed.content)
  }

  assert.equal(await provider.get(), undefined)
  assert.equal(await provider.get(null), undefined)
  assert.equal(await provider.get({}), undefined)
  assert.equal(await provider.get({ name: 'other-skill' }), undefined)
  assert.equal(await provider.get({ locator: join(SKILLS_DIR, 'ds-bot-maintenance', 'SKILL.md') }), undefined)
  assert.equal(await provider.get({ locator: '/nonexistent/skills/unknown/SKILL.md' }), undefined)

  // Caller metadata and forged foreign locators must never override bundled skill data.
  const listed = items.find(entry => entry.name === SKILL)
  const foreign = join(SKILLS_DIR, 'goal-grill', 'SKILL.md')
  const hardened = await provider.get({
    name: SKILL,
    locator: foreign,
    provider: 'caller',
    source: 'workspace',
    rank: 1,
  })
  assert.equal(hardened.name, SKILL)
  assert.equal(hardened.provider, 'ds-bot-goal')
  assert.equal(hardened.source, 'bundled')
  assert.equal(hardened.rank, 550)
  assert.equal(hardened.locator, listed.locator)
  assert.equal(hardened.content, (await provider.get(listed)).content)

  // Packed app.asar locators resolve cleanly to app.asar.unpacked.
  const root = mkdtempSync(join(tmpdir(), 'dsb-goal-asar-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const suffix = join('node_modules', 'ds-bot', 'src', 'host', 'skills')
  const packedSkills = join(root, 'resources', 'app.asar', suffix)
  const unpackedSkills = join(root, 'resources', 'app.asar.unpacked', suffix)
  mkdirSync(dirname(unpackedSkills), { recursive: true })
  cpSync(SKILLS_DIR, unpackedSkills, { recursive: true })
  const asarProvider = goalProvider(packedSkills)
  const expectedLocator = join(unpackedSkills, SKILL, 'SKILL.md')
  const fromPacked = await asarProvider.get({ locator: join(packedSkills, SKILL, 'SKILL.md') })
  assert.equal(fromPacked?.name, SKILL)
  assert.equal(fromPacked?.locator, expectedLocator)
  assert.ok(!fromPacked.locator.includes(`${sep}app.asar${sep}`))
})

test('security and contract hardening: literal in-memory ZIP reading, size cap, group ask_user/privacy, required scope/mode, upsert warning, and stdio vs http MCP secrets', () => {
  const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8')
  const review = readFileSync(join(SKILL_DIR, 'references', 'review-plan.md'), 'utf8')
  const write = readFileSync(join(SKILL_DIR, 'references', 'write-to-ds-bot.md'), 'utf8')

  // Non-extracting literal in-memory ZIP read with explicit uncompressed size cap (zip-bomb defense).
  assert.match(review, /never run extracting `unzip`/i)
  assert.match(review, /do not pass member names to `unzip -p`/i)
  assert.match(review, /in-memory ZIP reader/i)
  assert.match(review, /literal filename match/i)
  assert.match(review, /Check `info\.file_size` against an explicit uncompressed size cap/)
  assert.match(review, /stream from `open\(info\)` in bounded chunks up to an explicit maximum byte cap/)
  assert.match(review, /reject the ZIP and ask the user to attach trimmed, extracted JSON or Markdown files instead/)
  assert.match(skill, /never extract a ZIP to disk/i)

  // Group confirmation aligns with host ask_user contract: cards only in IM-origin groups (omit allowCustom),
  // normal message in native groups or if ask_user refuses.
  assert.match(review, /In an IM-origin group, you may use `ask_user` with listed choices only \(omit `allowCustom`/)
  assert.match(review, /in other groups \(or if `ask_user` refuses\) and for free-text edits, ask in a normal message instead/)

  // Group privacy: never print personal memory lines or unstored secret names in group chat or final receipt.
  assert.match(skill, /In a group, say only that N secrets were omitted—never print credential names/i)
  assert.match(review, /in a group, report only the count of omitted secrets without naming any credential/i)
  assert.match(review, /In a group, never print personal `scope: "own"` memory lines/)
  assert.match(write, /In a group receipt, give only reconnect counts, never names or purposes/)

  // Group member schedule_list limitation.
  assert.match(review, /`schedule_list` called from a group member session also cannot see `group_schedule_create` schedules/)

  // Explicit required scope on bot_remember, upsert warning on save_capability, required mode on attach_capability.
  assert.match(write, /Treat `scope` as required on every `bot_remember` call—never omit it: in a group chat, omitting `scope` defaults to writing into shared group memory/)
  assert.match(write, /`save_capability` is an upsert: calling it with an existing name immediately overwrites that shared capability/)
  assert.match(write, /Always pass `mode` on every `attach_capability` call—never omit it: omitting `mode` defaults to `'always'`/)

  // stdio MCP restricts secrets to env only (never args or headers); streamable-http uses headers.
  assert.match(write, /`transport: 'stdio'`, and `\$DSH_SECRET_<NAME>` in `env` only \(never in `args`/)
  assert.doesNotMatch(write, /in `env` \(or `args`/i)
  assert.match(write, /`transport: 'streamable-http'` and places `\$DSH_SECRET_<NAME>` in `headers`/)
})

test('documented parameter-level host tool contracts match real DS Bot tool schemas and wrappers', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-import-contracts-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1, capabilities: [], packs: [] },
    },
    rooms: {
      r1: { id: 'r1', name: 'Team Room', members: ['b1'], admin: 'b1', sessions: { b1: 'g-r1-b1' }, roomSessionId: 'room-r1', seq: 1 },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    capabilities: { items: {} },
  }))
  const botMemDir = join(home, 'memory', 'bots', 'b1')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(
    join(botMemDir, 'MEMORY.md'),
    '# Memory\n\n- User lives in Tokyo [id: e1a2; source: part 1 #1; added: 2026-01-01; updated: 2026-01-05; until: 2026-02-01]\n- User prefers concise answers [id: a1b2; source: part 1 #2; added: 2026-01-10]\n\n## Index\n- [[migration]]\n',
  )
  writeFileSync(join(botMemDir, 'migration.md'), '# migration\n\n- Migrating from ChatGPT [id: m1n2; source: part 1 #3; added: 2026-01-11]\n')

  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const rt = createRuntime(ctx, { home, scheduleAttachWaitMs: 0 })
  await rt.load()
  const toolByName = name => rt.teamTools.find(tool => tool.name === name)
  const ownExec = { agent: { id: 'b1', session: { id: 'b1' } }, signal: AbortSignal.timeout(5_000) }
  const groupExec = { agent: { id: 'g-r1-b1', session: { id: 'g-r1-b1' } }, signal: AbortSignal.timeout(5_000) }

  // 1. bot_remember: optional scope defaults to group in group chat, scope: "own" writes to own chat,
  //    and replace + until: "" reactivates an expired entry while preserving updated.
  const botRemember = toolByName('bot_remember')
  const rememberProps = botRemember.parameters.properties
  for (const field of ['text', 'replace', 'topic', 'until', 'pin', 'always', 'scope']) {
    assert.ok(Object.hasOwn(rememberProps, field), `bot_remember schema must expose ${field}`)
  }
  assert.ok(!(botRemember.parameters.required ?? []).includes('scope'), 'bot_remember scope is optional at schema level')

  await botRemember.execute({ text: 'Group standup at 10am' }, groupExec)
  assert.match(readFileSync(join(home, 'memory', 'groups', 'r1', 'MEMORY.md'), 'utf8'), /Group standup at 10am/)
  assert.doesNotMatch(readFileSync(join(botMemDir, 'MEMORY.md'), 'utf8'), /Group standup at 10am/)

  await botRemember.execute({ text: 'Personal timezone is Asia/Tokyo', scope: 'own' }, groupExec)
  assert.match(readFileSync(join(botMemDir, 'MEMORY.md'), 'utf8'), /Personal timezone is Asia\/Tokyo/)
  assert.doesNotMatch(readFileSync(join(home, 'memory', 'groups', 'r1', 'MEMORY.md'), 'utf8'), /Personal timezone is Asia\/Tokyo/)

  await botRemember.execute({ text: 'User lives in Tokyo', replace: 'e1a2', until: '', scope: 'own' }, ownExec)
  const reactivatedLine = readFileSync(join(botMemDir, 'MEMORY.md'), 'utf8').split('\n').find(line => line.includes('User lives in Tokyo'))
  assert.match(reactivatedLine, /updated: 2026-01-05/)
  assert.doesNotMatch(reactivatedLine, /until:/)

  // 2. bot_recall: no-query scoped call lists resident MEMORY.md entries and topic index.
  const botRecall = toolByName('bot_recall')
  for (const field of ['query', 'topic', 'scope']) {
    assert.ok(Object.hasOwn(botRecall.parameters.properties, field), `bot_recall schema must expose ${field}`)
  }
  const residentListing = await botRecall.execute({ scope: 'own' }, ownExec)
  assert.match(residentListing, /User prefers concise answers/)
  assert.match(residentListing, /\[\[migration\]\]/)

  // 3. save_capability (upsert) and attach_capability (omitting mode defaults to always-on vs mode: 'catalog').
  const saveCap = toolByName('save_capability')
  assert.deepEqual(saveCap.parameters.properties.kind.enum, ['mcp', 'skill', 'pack'])
  assert.deepEqual(saveCap.parameters.properties.transport.enum, ['stdio', 'streamable-http'])
  for (const field of ['name', 'description', 'content', 'env', 'headers']) {
    assert.ok(Object.hasOwn(saveCap.parameters.properties, field), `save_capability schema must expose ${field}`)
  }
  await saveCap.execute({ name: 'weekly-review', kind: 'skill', description: 'v1', content: 'old body' }, ownExec)
  await saveCap.execute({ name: 'weekly-review', kind: 'skill', description: 'v2', content: 'overwritten body' }, ownExec)
  assert.equal(rt.state.capabilities.items['weekly-review'].content, 'overwritten body', 'save_capability upserts existing names')

  const attachCap = toolByName('attach_capability')
  assert.deepEqual(attachCap.parameters.properties.mode.enum, ['always', 'catalog'])
  assert.ok(!(attachCap.parameters.required ?? []).includes('mode'), 'attach_capability mode is optional at schema level')
  await attachCap.execute({ name: 'weekly-review' }, ownExec)
  assert.ok(rt.state.bots.b1.capabilities.includes('weekly-review'), 'omitting mode defaults to always-on capabilities')
  await attachCap.execute({ name: 'weekly-review', mode: 'catalog' }, ownExec)
  assert.ok(rt.state.bots.b1.packs.includes('weekly-review'), 'explicit mode: catalog attaches to packs')
  assert.ok(!rt.state.bots.b1.capabilities.includes('weekly-review'))

  // 4. request_secret: delivery supports vault/ref/file; group sessions require vault delivery only and hide the secret name.
  const requestSecret = toolByName('request_secret')
  assert.deepEqual(requestSecret.parameters.properties.delivery.enum, ['vault', 'ref', 'file'])
  const nonVaultGroup = await requestSecret.execute({ name: 'GITHUB_TOKEN', purpose: 'PR access', delivery: 'ref' }, groupExec)
  assert.match(nonVaultGroup, /Group requests support vault cards only/)
  const vaultGroup = await requestSecret.execute({ name: 'GITHUB_TOKEN', purpose: 'PR access', delivery: 'vault' }, groupExec)
  assert.doesNotMatch(vaultGroup, /GITHUB_TOKEN/, 'group request_secret reply must not echo credential name')

  // 4b. ask_user: native groups (without IM origin) reject question cards even when allowCustom is omitted.
  const askUser = toolByName('ask_user')
  const nativeGroupAsk = await askUser.execute({
    question: 'Import shared group items?',
    options: [{ label: 'Import shared group items only' }, { label: 'Cancel' }],
  }, groupExec)
  assert.match(nativeGroupAsk, /Question cards only work in your own chat/)

  // 5. Schedules: group_schedule_create accepts only title/prompt/rrule (no pause/target);
  //    DSH schedule_create has no active/paused flag while schedule_edit exposes action + active;
  //    DS Bot's tools.guard wrapper enforces target: "this_session" on schedule_create and validates schedule_edit fields.
  const groupSched = toolByName('group_schedule_create')
  assert.deepEqual(Object.keys(groupSched.parameters.properties).sort(), ['prompt', 'rrule', 'title'])
  await assert.rejects(
    () => groupSched.execute({ title: 'Standup', prompt: 'Ping', rrule: 'DTSTART:20300101T090000Z\nRRULE:FREQ=DAILY', paused: true }, groupExec),
    /Unexpected argument "paused"/,
  )
  const dshSchedCreate = DSH_SCHEDULE_TOOL_DEFS.get('schedule_create')
  assert.ok(!Object.hasOwn(dshSchedCreate.parameters.properties, 'active'), 'schedule_create has no active/pause flag')
  assert.ok(!Object.hasOwn(dshSchedCreate.parameters.properties, 'paused'), 'schedule_create has no paused flag')
  assert.ok(Object.hasOwn(dshSchedCreate.parameters.properties, 'target'))
  const dshSchedEdit = DSH_SCHEDULE_TOOL_DEFS.get('schedule_edit')
  assert.deepEqual(dshSchedEdit.parameters.properties.action.enum, ['update', 'delete'])
  assert.equal(dshSchedEdit.parameters.properties.active.type, 'boolean')

  const runGuards = exec => ctx.guards.map(guard => guard(exec)).find(reason => typeof reason === 'string')
  const deniedTarget = runGuards({
    name: 'schedule_create',
    arguments: { title: 'Daily', prompt: 'Check', rrule: 'DTSTART:20300101T090000Z\nRRULE:FREQ=DAILY', target: 'new_once' },
    agent: { id: 'b1', session: { id: 'b1' } },
  })
  assert.match(deniedTarget ?? '', /Use target "this_session"/)
  assert.equal(
    runGuards({
      name: 'schedule_create',
      arguments: { title: 'Daily', prompt: 'Check', rrule: 'DTSTART:20300101T090000Z\nRRULE:FREQ=DAILY', target: 'this_session' },
      agent: { id: 'b1', session: { id: 'b1' } },
    }),
    undefined,
  )
  assert.equal(
    runGuards({
      name: 'schedule_edit',
      arguments: { id: 't1', action: 'update', active: false },
      agent: { id: 'b1', session: { id: 'b1' } },
    }),
    undefined,
  )
})
