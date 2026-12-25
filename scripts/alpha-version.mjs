#!/usr/bin/env node
// Semantic Alpha release version planner, source marker parser, and temporary build stamper.
// Zero external dependencies (Node 24 ESM).
//
// Usage:
//   node scripts/alpha-version.mjs next --main-tag v0.4.6 [--tags-file tags.txt]
//   node scripts/alpha-version.mjs stamp 0.4.7-alpha.1 [--root <repoRoot>]

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateReleaseNotesModule, validateReleaseNotes } from '../ds-bot/scripts/build-release-notes.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const DEFAULT_ROOT = resolve(__dirname, '..')

const STABLE_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)$/u
const ALPHA_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)-alpha\.(\d+)$/u
const ALPHA_SOURCE_RE = /<!--\s*alpha-source:\s*([0-9a-f]{7,40})\s*-->/iu
const MAX_ANDROID_PRE = 98

/** Parse a stable tag (`vX.Y.Z` or `X.Y.Z`) into numeric parts, or return null. */
export function parseStableVersion(raw) {
  const match = STABLE_TAG_RE.exec(String(raw ?? '').trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  }
}

/** Parse an alpha tag (`vX.Y.Z-alpha.N` or `X.Y.Z-alpha.N`) into numeric parts, or return null. */
export function parseAlphaVersion(raw) {
  const match = ALPHA_TAG_RE.exec(String(raw ?? '').trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    number: Number(match[4]),
    core: `${match[1]}.${match[2]}.${match[3]}`,
    version: `${match[1]}.${match[2]}.${match[3]}-alpha.${match[4]}`,
    tag: `v${match[1]}.${match[2]}.${match[3]}-alpha.${match[4]}`,
  }
}

function compareStable(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

function compareAlpha(a, b) {
  const stableDiff = compareStable(a, b)
  if (stableDiff !== 0) return stableDiff
  return a.number - b.number
}

/** Return the highest semver `vX.Y.Z-alpha.N` tag from `tags`, or null. */
export function findLatestAlphaTag(tags = []) {
  let best = null
  for (const raw of tags) {
    const parsed = parseAlphaVersion(raw)
    if (parsed === null) continue
    if (best === null || compareAlpha(parsed, best) > 0) best = parsed
  }
  return best ? best.tag : null
}

/**
 * Compute the next semantic alpha version for `dev` ahead of `latestMainTag`.
 * Target core starts at `patch + 1` of the latest stable release on `main`, and the alpha
 * counter increments monotonically across existing tags for that target core. If an unusually
 * long patch cycle ever reaches Android's versionCode prerelease ceiling (98), it rolls
 * forward to the next patch core (`-alpha.1`) so the Alpha train never halts and remains
 * strictly monotonic.
 */
export function computeNextAlphaVersion(latestMainTag, existingTags = []) {
  const stable = parseStableVersion(latestMainTag)
  if (stable === null) {
    throw new Error(`Invalid main stable tag "${String(latestMainTag)}"; expected vX.Y.Z`)
  }
  const maxByPatch = new Map()
  let targetPatch = stable.patch + 1
  for (const raw of existingTags) {
    const parsed = parseAlphaVersion(raw)
    if (parsed === null || parsed.major !== stable.major || parsed.minor !== stable.minor) continue
    if (parsed.patch < stable.patch + 1) continue
    const prev = maxByPatch.get(parsed.patch) ?? 0
    if (parsed.number > prev) maxByPatch.set(parsed.patch, parsed.number)
    if (parsed.patch > targetPatch) targetPatch = parsed.patch
  }
  let maxNumber = maxByPatch.get(targetPatch) ?? 0
  while (maxNumber >= MAX_ANDROID_PRE) {
    targetPatch += 1
    maxNumber = maxByPatch.get(targetPatch) ?? 0
  }
  const targetStable = `${stable.major}.${stable.minor}.${targetPatch}`
  const number = maxNumber + 1
  const version = `${targetStable}-alpha.${number}`
  return {
    version,
    tag: `v${version}`,
    targetStable,
    number,
    rolledOver: targetPatch > stable.patch + 1,
    baseStableTag: `v${stable.major}.${stable.minor}.${stable.patch}`,
    latestAlphaTag: findLatestAlphaTag(existingTags),
  }
}

/** Extract the source `dev` commit SHA from an Alpha release body marker. */
export function parseAlphaSourceSha(body) {
  if (typeof body !== 'string') return null
  const match = ALPHA_SOURCE_RE.exec(body)
  return match ? match[1].toLowerCase() : null
}

/** Format the canonical HTML comment marker embedded in Alpha release notes. */
export function formatAlphaSourceMarker(sha) {
  const clean = String(sha ?? '').trim().toLowerCase()
  if (!/^[0-9a-f]{7,40}$/u.test(clean)) {
    throw new Error(`Invalid commit SHA "${String(sha)}" for alpha-source marker`)
  }
  return `<!-- alpha-source: ${clean} -->`
}

function normalizeReleaseLocaleBlock(raw) {
  if (Array.isArray(raw)) {
    const items = raw.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
    return items.length > 0 ? { intro: '', items } : null
  }
  if (raw !== null && typeof raw === 'object' && Array.isArray(raw.items)) {
    const items = raw.items.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
    if (items.length === 0) return null
    const intro = typeof raw.intro === 'string' && raw.intro.trim() !== '' ? raw.intro.trim() : ''
    return { intro, items }
  }
  return null
}

const CJK_RE = /[\u3400-\u9fff]/u
const COMMIT_PREFIX_RE = /^(?:[-*•]\s+)?(?:`?[0-9a-f]{7,40}`?\s+)?(.+)$/iu
const CONVENTIONAL_RE = /^(feat|fix|perf|refactor|docs|style|test|build|ci|chore|revert)(?:\(([^)]+)\))?!?:\s*(.+)$/iu

const ALPHA_SCOPE_LABELS = {
  app: { zh: '桌面端', en: 'desktop app' },
  desktop: { zh: '桌面端', en: 'desktop app' },
  ui: { zh: '界面', en: 'UI' },
  client: { zh: '界面', en: 'UI' },
  frontend: { zh: '界面', en: 'UI' },
  classic: { zh: '经典模式', en: 'Classic mode' },
  'classic-agent': { zh: '经典模式', en: 'Classic mode' },
  host: { zh: '宿主核心', en: 'host core' },
  plugins: { zh: '插件', en: 'plugins' },
  plugin: { zh: '插件', en: 'plugins' },
  'code-mode': { zh: '代码模式', en: 'Code Mode' },
  codemode: { zh: '代码模式', en: 'Code Mode' },
  im: { zh: '聊天渠道', en: 'IM channels' },
  feishu: { zh: '飞书', en: 'Feishu' },
  wechat: { zh: '微信', en: 'WeChat' },
  telegram: { zh: 'Telegram', en: 'Telegram' },
  discord: { zh: 'Discord', en: 'Discord' },
  slack: { zh: 'Slack', en: 'Slack' },
  mobile: { zh: '手机端', en: 'mobile' },
  android: { zh: '安卓端', en: 'Android' },
  ios: { zh: 'iOS 端', en: 'iOS' },
  phone: { zh: '手机远控', en: 'mobile remote' },
  browser: { zh: '内置浏览器', en: 'built-in browser' },
  'bot-browser': { zh: '内置浏览器', en: 'built-in browser' },
  cua: { zh: '电脑操控', en: 'Computer Use' },
  memory: { zh: '记忆', en: 'memory' },
  events: { zh: '事件与监听', en: 'events & watches' },
  watch: { zh: '事件与监听', en: 'events & watches' },
  remote: { zh: '远控连接', en: 'remote link' },
  link: { zh: '远控连接', en: 'remote link' },
  relay: { zh: '远控连接', en: 'remote link' },
  settings: { zh: '设置', en: 'settings' },
  updates: { zh: '自动更新', en: 'auto-updates' },
  updater: { zh: '自动更新', en: 'auto-updates' },
  'release-notes': { zh: '更新日志', en: 'release notes' },
  security: { zh: '安全', en: 'security' },
  auth: { zh: '登录鉴权', en: 'authentication' },
  i18n: { zh: '多语言', en: 'localization' },
  locale: { zh: '多语言', en: 'localization' },
  mcp: { zh: 'MCP 与连接器', en: 'MCP & connectors' },
  connectors: { zh: '连接器', en: 'connectors' },
  connector: { zh: '连接器', en: 'connectors' },
  'x-connector': { zh: 'X 连接器', en: 'X connector' },
  voice: { zh: '语音', en: 'voice' },
  tts: { zh: '语音', en: 'voice' },
  asr: { zh: '语音', en: 'voice' },
  skills: { zh: '技能', en: 'skills' },
  skill: { zh: '技能', en: 'skills' },
  context: { zh: '上下文管理', en: 'context' },
  'cold-cache': { zh: '缓存优化', en: 'prompt caching' },
  router: { zh: 'Bot 路由', en: 'Bot router' },
  sessions: { zh: '会话', en: 'sessions' },
  session: { zh: '会话', en: 'sessions' },
  'session-chat': { zh: '聊天界面', en: 'chat UI' },
  handoffs: { zh: '多 Bot 协作', en: 'Bot collaboration' },
  ledger: { zh: '消息存储', en: 'message storage' },
  quota: { zh: '额度配额', en: 'quota' },
  'local-agents': { zh: '本地 Agent', en: 'local agents' },
  docker: { zh: 'Docker', en: 'Docker' },
  'live-preview': { zh: '实时预览', en: 'live preview' },
  ci: { zh: '测试与构建', en: 'CI & build', internal: true },
  test: { zh: '测试与构建', en: 'tests & build', internal: true },
  tests: { zh: '测试与构建', en: 'tests & build', internal: true },
  durability: { zh: '稳定性测试', en: 'durability tests', internal: true },
  bench: { zh: '性能基准', en: 'benchmarks', internal: true },
  dev: { zh: '开发工具', en: 'dev tooling', internal: true },
}

function cleanCommitTitle(raw) {
  let text = String(raw ?? '').trim()
  while (/\s*(?:\((?:[^()]*?(?:#\d+|@\w+|reverts?\b|\bR\d+\b)[^()]*)\)|（(?:[^（）]*?(?:#\d+|@\w+|reverts?\b|\bR\d+\b)[^（）]*)）)\s*$/iu.test(text)) {
    text = text.replace(/\s*(?:\((?:[^()]*?(?:#\d+|@\w+|reverts?\b|\bR\d+\b)[^()]*)\)|（(?:[^（）]*?(?:#\d+|@\w+|reverts?\b|\bR\d+\b)[^（）]*)）)\s*$/iu, '')
  }
  return text.replace(/\s+/gu, ' ').trim()
}

/**
 * Deterministically classify recent `dev` commits into bilingual summary metadata so
 * Alpha releases always present clear Chinese + English highlights even before the
 * next stable entry is authored in `release-notes.json`.
 */
export function summarizeAlphaCommits(recentCommits = []) {
  const counts = { feat: 0, fix: 0, perf: 0, improve: 0, docs: 0, maint: 0 }
  const userScopes = new Map()
  const internalScopes = new Map()
  const zhSubjects = []
  const enHighlights = []
  let total = 0

  for (const rawLine of Array.isArray(recentCommits) ? recentCommits : []) {
    const trimmed = String(rawLine ?? '').trim()
    if (trimmed === '') continue
    const stripped = COMMIT_PREFIX_RE.exec(trimmed)?.[1]?.trim() ?? ''
    if (stripped === '') continue
    total += 1

    const conv = CONVENTIONAL_RE.exec(stripped)
    let subject = stripped
    let type = ''
    if (conv !== null) {
      type = conv[1].toLowerCase()
      const scopeRaw = conv[2] ?? ''
      subject = conv[3].trim()
      if (type === 'feat') counts.feat += 1
      else if (type === 'fix' || type === 'revert') counts.fix += 1
      else if (type === 'perf') counts.perf += 1
      else if (type === 'refactor' || type === 'style') counts.improve += 1
      else if (type === 'docs') counts.docs += 1
      else counts.maint += 1

      if (scopeRaw) {
        for (const part of scopeRaw.split(/[,/]/u)) {
          const key = part.trim().toLowerCase()
          if (!key) continue
          const mapped = ALPHA_SCOPE_LABELS[key]
          if (mapped) {
            const bucket = mapped.internal ? internalScopes : userScopes
            const prev = bucket.get(mapped.zh)
            if (prev) prev.count += 1
            else bucket.set(mapped.zh, { zh: mapped.zh, en: mapped.en, count: 1 })
          }
        }
      }
    }

    if (CJK_RE.test(subject)) {
      const cleaned = cleanCommitTitle(subject)
      if (cleaned && !zhSubjects.includes(cleaned) && zhSubjects.length < 4) {
        zhSubjects.push(cleaned)
      }
    } else if (type === '' || type === 'feat' || type === 'fix' || type === 'perf') {
      const cleaned = cleanCommitTitle(subject)
        .replace(/`([^`]+)`/gu, '$1')
        .replace(/[;；]+/gu, ',')
        .replace(/\s+/gu, ' ')
        .trim()
      if (cleaned && !enHighlights.includes(cleaned) && enHighlights.length < 8) {
        const sentence = cleaned.charAt(0).toUpperCase() + cleaned.slice(1)
        enHighlights.push(sentence)
      }
    }
  }

  const primaryScopes = userScopes.size > 0 ? userScopes : internalScopes
  const areas = [...primaryScopes.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 5)
    .map(({ zh, en }) => ({ zh, en }))

  return { total, counts, areas, zhSubjects, enHighlights }
}

function findAlphaNotesEntry(version, releaseNotes, mainTag = '') {
  if (!Array.isArray(releaseNotes)) return null
  const parsed = parseAlphaVersion(version)
  const clean = parsed ? parsed.version : String(version ?? '').trim().replace(/^v/u, '')
  if (!clean) return null
  const exact = releaseNotes.find(entry => String(entry?.version ?? '').trim().replace(/^v/u, '') === clean)
  if (exact) return exact
  if (parsed) {
    const coreMatch = releaseNotes.find(entry => String(entry?.version ?? '').trim().replace(/^v/u, '') === parsed.core)
    if (coreMatch) return coreMatch
  }
  const mainStable = parseStableVersion(mainTag)
  if (mainStable !== null) {
    let bestEntry = null
    let bestVer = null
    for (const entry of releaseNotes) {
      const entryStable = parseStableVersion(entry?.version)
      if (entryStable === null || compareStable(entryStable, mainStable) <= 0) continue
      if (bestVer === null || compareStable(entryStable, bestVer) > 0) {
        bestVer = entryStable
        bestEntry = entry
      }
    }
    if (bestEntry) return bestEntry
  }
  return null
}

function formatZhBreakdown(counts) {
  const parts = []
  if (counts.feat > 0) parts.push(`${counts.feat} 项新功能`)
  if (counts.fix > 0) parts.push(`${counts.fix} 项问题修复`)
  if (counts.perf > 0) parts.push(`${counts.perf} 项性能优化`)
  if (counts.improve > 0) parts.push(`${counts.improve} 项体验与结构优化`)
  if (counts.docs > 0) parts.push(`${counts.docs} 项文档更新`)
  if (counts.maint > 0) parts.push(`${counts.maint} 项测试与工程维护`)
  return parts.join('、')
}

function escapeDetailsCommitLine(line) {
  const codeSpans = []
  const protectedLine = String(line ?? '').replace(/`([^`\n]+)`/gu, (_, code) => {
    const idx = codeSpans.length
    codeSpans.push(code)
    return `\uE000${idx}\uE001`
  })
  return protectedLine
    .replace(/</gu, '&lt;')
    .replace(/\uE000(\d+)\uE001/gu, (_, idx) => `\`${codeSpans[Number(idx)] ?? ''}\``)
}

function formatEnBreakdown(counts) {
  const plural = (n, singular, pluralWord) => `${n} ${n === 1 ? singular : pluralWord}`
  const parts = []
  if (counts.feat > 0) parts.push(plural(counts.feat, 'feature', 'features'))
  if (counts.fix > 0) parts.push(plural(counts.fix, 'fix', 'fixes'))
  if (counts.perf > 0) parts.push(plural(counts.perf, 'performance improvement', 'performance improvements'))
  if (counts.improve > 0) parts.push(plural(counts.improve, 'improvement', 'improvements'))
  if (counts.docs > 0) parts.push(plural(counts.docs, 'doc update', 'doc updates'))
  if (counts.maint > 0) parts.push(plural(counts.maint, 'test & maintenance update', 'tests & maintenance updates'))
  return parts.join(', ')
}

/**
 * Format the Alpha GitHub Pre-release body (below the downloads table).
 * Always produces bilingual (Chinese + English) sections and tucks build metadata
 * and raw commit logs inside a collapsible `<details>` block so desktop pre-update
 * prompts show localized, human-readable summaries instead of raw build metadata.
 */
export function formatAlphaReleaseNotes({
  version,
  devSha,
  shortSha,
  mainTag,
  prevAlphaTag = '',
  changesBaseTag = '',
  buildAndroid = false,
  recentCommits = [],
  totalCommitCount = null,
  releaseNotes = [],
}) {
  const marker = formatAlphaSourceMarker(devSha)
  const cleanVersion = String(version ?? '').trim().replace(/^v/u, '')
  const entry = findAlphaNotesEntry(cleanVersion, releaseNotes, mainTag)
  const zh = entry ? normalizeReleaseLocaleBlock(entry.notes?.zh) : null
  const en = entry ? normalizeReleaseLocaleBlock(entry.notes?.en) : null
  const hasHighlights = Boolean(zh || en)
  const baseLabel = changesBaseTag || prevAlphaTag || mainTag
  const metaLines = [
    `- **Version**: \`v${cleanVersion}\``,
    `- **Source commit**: \`${devSha}\``,
    `- **Base stable**: \`${mainTag}\`${prevAlphaTag ? ` · **Previous Alpha**: \`${prevAlphaTag}\`` : ''}`,
    `- **Android APK**: ${buildAndroid ? 'Rebuilt for this Alpha' : 'Unchanged (reusing previous signed APK)'}`,
  ]
  const commitLines = recentCommits.length > 0
    ? recentCommits.map(escapeDetailsCommitLine)
    : ['- Forced rebuild with no new commits.']
  const lines = [
    marker,
    '',
    `> **Alpha 预览版**（基于 \`dev\` @ \`${shortSha}\` 构建）：在「设置 → 关于 → 更新通道」中切换为 **Alpha** 即可自动接收更新，不影响稳定版用户。`,
    '>',
    `> **Alpha pre-release** built from \`dev\` @ \`${shortSha}\`. Enable **Alpha** in Settings → About → Update channel to receive automatic Alpha updates; stable users are unaffected.`,
    '',
  ]

  const commitSummary = summarizeAlphaCommits(recentCommits)
  const shownCount = Number.isInteger(totalCommitCount) && totalCommitCount >= commitSummary.total
    ? totalCommitCount
    : commitSummary.total

  if (hasHighlights) {
    const entryVer = String(entry.version ?? '').trim().replace(/^v/u, '')
    if (zh) {
      lines.push(`### 更新亮点 (v${entryVer})`, '')
      if (zh.intro) lines.push(zh.intro, '')
      for (const item of zh.items) lines.push(`- ${item}`)
    }
    if (en) {
      if (zh) lines.push('')
      lines.push(`### Highlights (v${entryVer})`, '')
      if (en.intro) lines.push(en.intro, '')
      for (const item of en.items) lines.push(`- ${item}`)
    }
  } else {
    const zhBreakdown = formatZhBreakdown(commitSummary.counts)
    const enBreakdown = formatEnBreakdown(commitSummary.counts)
    const classifiedCount = Object.values(commitSummary.counts).reduce((sum, n) => sum + n, 0)
    const partial = shownCount > commitSummary.total || classifiedCount < commitSummary.total
    const zhDetail = zhBreakdown
      ? (shownCount > commitSummary.total && commitSummary.total > 0
        ? `（最近 ${commitSummary.total} 项含 ${zhBreakdown}）`
        : (partial ? `（含 ${zhBreakdown}）` : `（${zhBreakdown}）`))
      : ''
    const enDetail = enBreakdown
      ? (shownCount > commitSummary.total && commitSummary.total > 0
        ? ` (latest ${commitSummary.total} include ${enBreakdown})`
        : (partial ? ` (including ${enBreakdown})` : ` (${enBreakdown})`))
      : ''
    lines.push('### 更新说明（Alpha 预览版）', '')
    if (shownCount === 0) {
      lines.push(`- 基于 \`${shortSha}\` 触发重构建，相对 \`${baseLabel}\` 无新增代码提交`)
    } else {
      lines.push(`- 相对 \`${baseLabel}\` 包含 ${shownCount} 项开发更新${zhDetail}`)
      if (commitSummary.areas.length > 0) {
        lines.push(`- 主要涉及：${commitSummary.areas.map(area => area.zh).join('、')}`)
      }
      for (const zhItem of commitSummary.zhSubjects.slice(0, 2)) {
        lines.push(`- ${zhItem}`)
      }
    }
    if (buildAndroid) {
      lines.push('- 同步包含重新构建的 Android 安装包')
    }

    lines.push('', '### Alpha Preview Notes', '')
    if (shownCount === 0) {
      lines.push(`- Manual rebuild from \`${shortSha}\` with no new commits since \`${baseLabel}\``)
    } else {
      lines.push(`- ${shownCount} ${shownCount === 1 ? 'development commit' : 'development commits'} since \`${baseLabel}\`${enDetail}`)
      if (commitSummary.areas.length > 0) {
        lines.push(`- Areas updated: ${commitSummary.areas.map(area => area.en).join(', ')}`)
      }
    }
    if (buildAndroid) {
      lines.push('- Includes a rebuilt Android APK')
    }
  }

  lines.push(
    '',
    '<details>',
    `<summary>构建信息与提交记录 / Build details &amp; commits since ${baseLabel} (${shownCount})</summary>`,
    '',
    ...metaLines,
    '',
    ...commitLines,
    '',
    '</details>',
  )

  return `${lines.join('\n')}\n`
}

function isValidInAppItem(version, date, locale, text) {
  if (typeof text !== 'string' || text.trim() === '') return false
  try {
    validateReleaseNotes([{ version, date, notes: { [locale]: { items: [text.trim()] } } }])
    return true
  } catch {
    return false
  }
}

function sanitizeInAppText(raw) {
  return String(raw ?? '')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/[;；]+/gu, '，')
    .replace(/\s+/gu, ' ')
    .trim()
}

function buildCompactZhSummaryItem(version, date, shownCount, counts, baseLabel) {
  if (shownCount === 0) return '本次为手动重新构建，无新增代码变更'
  const topParts = []
  if (counts.feat > 0) topParts.push(`${counts.feat} 项新功能`)
  if (counts.fix > 0) topParts.push(`${counts.fix} 项问题修复`)
  if (counts.perf > 0) topParts.push(`${counts.perf} 项性能优化`)
  const candidates = []
  if (topParts.length > 0) {
    candidates.push(`包含 ${shownCount} 项开发更新，含 ${topParts.slice(0, 2).join('与 ')}`)
    candidates.push(`包含 ${shownCount} 项开发更新，含 ${topParts[0]}`)
  }
  if (baseLabel) candidates.push(`相对 ${baseLabel} 包含 ${shownCount} 项开发更新`)
  candidates.push(`包含 ${shownCount} 项开发更新`)
  return candidates.find(line => isValidInAppItem(version, date, 'zh', line)) ?? `包含 ${shownCount} 项开发更新`
}

function buildCompactZhAreasItem(version, date, areas) {
  for (let len = areas.length; len >= 1; len -= 1) {
    const line = `主要涉及${areas.slice(0, len).map(a => a.zh).join('、')}`
    if (isValidInAppItem(version, date, 'zh', line)) return line
  }
  return ''
}

function buildCompactEnSummaryItem(version, date, shownCount, counts, baseLabel, sampledTotal) {
  if (shownCount === 0) return 'Manual rebuild with no new code changes'
  const enBreakdown = formatEnBreakdown(counts)
  const classifiedCount = Object.values(counts).reduce((sum, n) => sum + n, 0)
  const partial = shownCount > sampledTotal || classifiedCount < sampledTotal
  const detail = enBreakdown
    ? (shownCount > sampledTotal && sampledTotal > 0
      ? ` (latest ${sampledTotal} include ${enBreakdown})`
      : (partial ? ` (including ${enBreakdown})` : ` (${enBreakdown})`))
    : ''
  const unit = shownCount === 1 ? 'development update' : 'development updates'
  const candidates = []
  if (baseLabel && detail) candidates.push(`${shownCount} ${unit} since ${baseLabel}${detail}`)
  if (baseLabel) candidates.push(`${shownCount} ${unit} since ${baseLabel}`)
  if (detail) candidates.push(`${shownCount} ${unit}${detail}`)
  candidates.push(`${shownCount} ${unit}`)
  return candidates.find(line => isValidInAppItem(version, date, 'en', line)) ?? `${shownCount} ${unit}`
}

function buildCompactEnAreasItem(version, date, areas) {
  for (let len = areas.length; len >= 1; len -= 1) {
    const line = `Updated areas: ${areas.slice(0, len).map(a => a.en).join(', ')}`
    if (isValidInAppItem(version, date, 'en', line)) return line
  }
  return ''
}

/**
 * Build a validated in-app release-notes entry (`ds-bot/src/shared/release-notes.json` shape)
 * for an Alpha build so Desktop, DSH Plugin, and Mobile "What's new" dialogs always show
 * localized Chinese + English notes instead of "No release notes for this version yet."
 * Returns `null` when `releaseNotes` already contains an exact or same-core entry that
 * `getReleaseEntry(version)` natively resolves.
 */
export function buildAlphaInAppReleaseNotesEntry({
  version,
  date = new Date().toISOString().slice(0, 10),
  mainTag = '',
  prevAlphaTag = '',
  changesBaseTag = '',
  buildAndroid = false,
  recentCommits = [],
  totalCommitCount = null,
  releaseNotes = [],
}) {
  const parsed = parseAlphaVersion(version)
  if (parsed === null) {
    throw new Error(`Invalid alpha version "${String(version)}"; expected X.Y.Z-alpha.N`)
  }
  const cleanVersion = parsed.version
  const isoDate = /^\d{4}-\d{2}-\d{2}$/u.test(String(date ?? '').trim())
    ? String(date).trim()
    : new Date().toISOString().slice(0, 10)

  if (Array.isArray(releaseNotes)) {
    const nativeMatch = releaseNotes.find((item) => {
      const ver = String(item?.version ?? '').trim().replace(/^v/u, '')
      return ver === cleanVersion || ver === parsed.core
    })
    if (nativeMatch) return null
  }

  // Reuse curated upcoming stable highlights (e.g. v0.5.0 when Alpha tag is v0.4.16-alpha.N)
  // while stripping any sponsor card so Alpha never inherits sponsor promos.
  const upcoming = findAlphaNotesEntry(cleanVersion, releaseNotes, mainTag)
  if (upcoming) {
    const zh = normalizeReleaseLocaleBlock(upcoming.notes?.zh)
    const en = normalizeReleaseLocaleBlock(upcoming.notes?.en)
    if (zh || en) {
      const notes = {}
      if (zh) notes.zh = { ...(zh.intro ? { intro: zh.intro } : {}), items: zh.items }
      if (en) notes.en = { ...(en.intro ? { intro: en.intro } : {}), items: en.items }
      const entry = { version: cleanVersion, date: isoDate, notes }
      validateReleaseNotes([entry])
      return entry
    }
  }

  const baseLabel = changesBaseTag || prevAlphaTag || mainTag
  const commitSummary = summarizeAlphaCommits(recentCommits)
  const shownCount = Number.isInteger(totalCommitCount) && totalCommitCount >= commitSummary.total
    ? totalCommitCount
    : commitSummary.total

  const zhIntroCandidate = baseLabel ? `基于 ${baseLabel} 的预览更新` : '基于 dev 分支的预览更新'
  const zhIntro = zhIntroCandidate.length <= 32 ? zhIntroCandidate : 'Alpha 预览版最新更新'
  const zhItems = [buildCompactZhSummaryItem(cleanVersion, isoDate, shownCount, commitSummary.counts, baseLabel)]
  const zhAreasLine = buildCompactZhAreasItem(cleanVersion, isoDate, commitSummary.areas)
  if (zhAreasLine) zhItems.push(zhAreasLine)
  let addedZhCommits = 0
  for (const rawSubject of commitSummary.zhSubjects) {
    if (addedZhCommits >= 3) break
    const cleaned = sanitizeInAppText(rawSubject)
    if (cleaned && !zhItems.includes(cleaned) && isValidInAppItem(cleanVersion, isoDate, 'zh', cleaned)) {
      zhItems.push(cleaned)
      addedZhCommits += 1
    }
  }
  if (buildAndroid) zhItems.push('同步包含重新构建的 Android 安装包')

  const enIntroCandidate = baseLabel
    ? `Alpha preview build with updates since ${baseLabel}.`
    : 'Alpha preview build from the latest dev branch.'
  const enIntro = enIntroCandidate.length <= 110 ? enIntroCandidate : 'Alpha preview build from dev.'
  const enItems = [
    buildCompactEnSummaryItem(cleanVersion, isoDate, shownCount, commitSummary.counts, baseLabel, commitSummary.total),
  ]
  const enAreasLine = buildCompactEnAreasItem(cleanVersion, isoDate, commitSummary.areas)
  if (enAreasLine) enItems.push(enAreasLine)
  let addedEnCommits = 0
  for (const rawHighlight of commitSummary.enHighlights) {
    if (addedEnCommits >= 4) break
    if (rawHighlight && !enItems.includes(rawHighlight) && isValidInAppItem(cleanVersion, isoDate, 'en', rawHighlight)) {
      enItems.push(rawHighlight)
      addedEnCommits += 1
    }
  }
  if (buildAndroid) enItems.push('Includes a rebuilt Android APK')

  const entry = {
    version: cleanVersion,
    date: isoDate,
    notes: {
      zh: {
        intro: zhIntro,
        items: zhItems,
        outro: '完整提交记录可点击下方完整更新日志查看。',
      },
      en: {
        intro: enIntro,
        items: enItems,
        outro: 'Open Full changelog below to view every commit.',
      },
    },
  }
  validateReleaseNotes([entry])
  return entry
}

function updateJson(filePath, mutator) {
  const data = JSON.parse(readFileSync(filePath, 'utf8'))
  mutator(data)
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

/**
 * Stamp an alpha version onto the temporary CI checkout without touching CHANGELOG.md
 * or README badges. `mobile/app.config.js` reads `ds-bot/package.json` automatically.
 */
export function stampAlphaVersion(rawVersion, rootDir = DEFAULT_ROOT, { notesEntry = null } = {}) {
  const parsed = parseAlphaVersion(rawVersion)
  if (parsed === null) {
    throw new Error(`Invalid alpha version "${String(rawVersion)}"; expected X.Y.Z-alpha.N`)
  }
  if (parsed.number > MAX_ANDROID_PRE) {
    throw new Error(`Alpha number ${parsed.number} exceeds Android versionCode limit (${MAX_ANDROID_PRE})`)
  }
  const version = parsed.version
  const dsBotPkg = join(rootDir, 'ds-bot', 'package.json')
  const dsBotLock = join(rootDir, 'ds-bot', 'package-lock.json')
  const appPkg = join(rootDir, 'app', 'package.json')
  const appLock = join(rootDir, 'app', 'package-lock.json')

  updateJson(dsBotPkg, (pkg) => { pkg.version = version })
  if (existsSync(dsBotLock)) {
    updateJson(dsBotLock, (lock) => {
      lock.version = version
      if (lock.packages && lock.packages['']) lock.packages[''].version = version
    })
  }
  updateJson(appPkg, (pkg) => { pkg.version = version })
  if (existsSync(appLock)) {
    updateJson(appLock, (lock) => {
      lock.version = version
      if (lock.packages && lock.packages['']) lock.packages[''].version = version
      if (lock.packages && lock.packages['node_modules/ds-bot']) lock.packages['node_modules/ds-bot'].version = version
      if (lock.packages && lock.packages['../ds-bot']) lock.packages['../ds-bot'].version = version
    })
  }

  if (notesEntry !== null && typeof notesEntry === 'object') {
    const entryVersion = String(notesEntry.version ?? '').trim().replace(/^v/u, '')
    if (entryVersion !== version) {
      throw new Error(`Alpha release notes entry version "${String(notesEntry.version)}" does not match "${version}"`)
    }
    const releaseNotesJson = join(rootDir, 'ds-bot', 'src', 'shared', 'release-notes.json')
    const releaseNotesGenerated = join(rootDir, 'ds-bot', 'src', 'shared', 'release-notes-generated.js')
    const changelogPath = join(rootDir, 'CHANGELOG.md')
    if (existsSync(releaseNotesJson)) {
      const existing = JSON.parse(readFileSync(releaseNotesJson, 'utf8'))
      if (!Array.isArray(existing)) {
        throw new Error('ds-bot/src/shared/release-notes.json must be a JSON array')
      }
      const alreadyPresent = existing.some(item => String(item?.version ?? '').trim().replace(/^v/u, '') === version)
      if (!alreadyPresent) {
        validateReleaseNotes([notesEntry])
        writeFileSync(releaseNotesJson, `${JSON.stringify([notesEntry, ...existing], null, 2)}\n`, 'utf8')
      }
      const generated = generateReleaseNotesModule({ sourcePath: releaseNotesJson, changelogPath })
      writeFileSync(releaseNotesGenerated, generated, 'utf8')
    }
  }

  return { version, tag: parsed.tag }
}

function runCli(argv) {
  const cmd = argv[0]
  if (cmd === 'next') {
    let mainTag = ''
    let tagsFile = ''
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === '--main-tag') mainTag = argv[++i] ?? ''
      else if (argv[i] === '--tags-file') tagsFile = argv[++i] ?? ''
      else throw new Error(`Unknown option: ${argv[i]}`)
    }
    const rawTags = tagsFile
      ? readFileSync(tagsFile, 'utf8')
      : (process.stdin.isTTY ? '' : readFileSync(0, 'utf8'))
    const tags = rawTags.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)
    const plan = computeNextAlphaVersion(mainTag, tags)
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
    return
  }
  if (cmd === 'stamp') {
    const version = argv[1] ?? ''
    let rootDir = DEFAULT_ROOT
    let notesEntryFile = ''
    for (let i = 2; i < argv.length; i += 1) {
      if (argv[i] === '--root') rootDir = resolve(argv[++i] ?? DEFAULT_ROOT)
      else if (argv[i] === '--notes-entry') notesEntryFile = resolve(argv[++i] ?? '')
      else throw new Error(`Unknown option: ${argv[i]}`)
    }
    let notesEntry = null
    if (notesEntryFile && existsSync(notesEntryFile)) {
      const parsedEntry = JSON.parse(readFileSync(notesEntryFile, 'utf8'))
      if (parsedEntry !== null && typeof parsedEntry === 'object') notesEntry = parsedEntry
    }
    const result = stampAlphaVersion(version, rootDir, { notesEntry })
    process.stdout.write(`Stamped alpha version ${result.version}\n`)
    return
  }
  throw new Error('Usage: node scripts/alpha-version.mjs <next --main-tag vX.Y.Z [--tags-file file] | stamp X.Y.Z-alpha.N [--root dir] [--notes-entry file]>')
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  try {
    runCli(process.argv.slice(2))
  } catch (error) {
    console.error(`alpha-version: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
