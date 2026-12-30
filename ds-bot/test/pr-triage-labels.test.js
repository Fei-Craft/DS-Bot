import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import vm from 'node:vm'
import {
  AGENT_LABELS,
  REVIEWED_BY_LABELS,
  REVIEW_STATUS_LABELS,
  extractReviewedSha,
  inferPrAreaLabels,
  inferPrTypeLabel,
  isExcludedTriagePr,
  mapAgentSlug,
  matchKnownAgent,
  parseAgentLine,
  parseReviewComment,
  planPrAreaLabelDiff,
  planPrTypeLabelDiff,
  stripNonProse,
  unwrapInline,
  wasLabelAutoApplied,
} from '../../scripts/pr-triage-labels.mjs'

function loadWorkflowInlineParser() {
  const wfText = readFileSync(new URL('../../.github/workflows/pr-triage-labels.yml', import.meta.url), 'utf8')
  const startMarker = 'const AGENT_LABELS = ['
  const endMarker = 'async function getCurrentLabels('
  const startIdx = wfText.indexOf(startMarker)
  const endIdx = wfText.indexOf(endMarker)
  assert.ok(startIdx >= 0, 'pr-triage-labels.yml must contain inline AGENT_LABELS')
  assert.ok(endIdx > startIdx, 'pr-triage-labels.yml must contain inline getCurrentLabels after parser')
  const snippet = wfText.slice(startIdx, endIdx)
  const wrapped = `(() => {\n${snippet}\nreturn { AGENT_LABELS, REVIEW_STATUS_LABELS, REVIEWED_BY_LABELS, stripNonProse, unwrapInline, matchKnownAgent, mapAgentSlug, parseAgentLine, extractReviewedSha, parseReviewComment };\n})()`
  return vm.runInNewContext(wrapped, {})
}

describe('parseAgentLine', () => {
  it('recognizes standard, bold, full-width colon, and bulleted Agent lines', () => {
    assert.equal(parseAgentLine('Agent: Antigravity (Gemini 4 Neon)'), 'antigravity')
    assert.equal(parseAgentLine('Agent: Google Antigravity (Gemini 4 Neon)'), 'antigravity')
    assert.equal(parseAgentLine('Agent: OpenAI Codex (GPT-6.1)'), 'codex')
    assert.equal(parseAgentLine('Agent: Anthropic Claude Code (Opus)'), 'claude-code')
    assert.equal(parseAgentLine('Agent: **Claude Code** — Opus'), 'claude-code')
    assert.equal(parseAgentLine('- Agent: **Claude Code** — Opus'), 'claude-code')
    assert.equal(parseAgentLine('Agent: **Antigravity** (Gemini 4 Neon)'), 'antigravity')
    assert.equal(parseAgentLine('Agent: `Codex` (GPT-6.1)'), 'codex')
    assert.equal(parseAgentLine('Agent: Codex，模型：GPT-6.1'), 'codex')
    assert.equal(parseAgentLine('- Agent: Codex，模型：GPT-6.1'), 'codex')
    assert.equal(parseAgentLine('- Agent: Antigravity\n- Model: Gemini 4 Neon'), 'antigravity')
    assert.equal(parseAgentLine('* **Agent:** Claude Code (Claude Opus 5.6)'), 'claude-code')
    assert.equal(parseAgentLine('Agent: Claude Code · Model: claude-sonnet-5-6'), 'claude-code')
    assert.equal(parseAgentLine('Agent：DS Bot (DeepSeek Flash)'), 'dsbot')
    assert.equal(parseAgentLine('Agent: Codex (GPT-6.1)'), 'codex')
    assert.equal(parseAgentLine('Agent: Devin (SWE-2.1)'), 'devin')
    assert.equal(parseAgentLine('Agent: CustomBot · Model: Claude Code'), 'other')
    // A prose summary bullet starting with "- Agent:" (even starting with a known product name) must
    // never shadow a later non-bulleted Agent line or falsely label a human PR.
    assert.equal(
      parseAgentLine('## What changed\n- **Agent**: fix reconnect race\n\n## Agent\nAgent: Antigravity (Gemini 4 Neon)'),
      'antigravity',
    )
    assert.equal(
      parseAgentLine('## What changed\n- **Agent**: fix Claude Code CLI spawn timeout\n\n## Agent\nAgent: Codex (GPT-6.1)'),
      'codex',
    )
    assert.equal(
      parseAgentLine('## What changed\n- **Agent**: fix DS Bot idle timer\n\n## Agent\nAgent: human'),
      null,
    )
    assert.equal(
      parseAgentLine('## What changed\n- **Agent**: fix reconnect race'),
      null,
    )
    assert.equal(
      parseAgentLine('## What changed\n- **Agent**: keep DS Bot timer alive'),
      null,
    )
    assert.equal(
      parseAgentLine('## What changed\n- **Agent**: DS Bot timer stays alive\n\n## Agent\nAgent: <Agent> (<Model>)'),
      null,
    )
    assert.equal(
      parseAgentLine('## What changed\n- **Agent**: **DS Bot** timer stays alive'),
      null,
    )
    assert.equal(
      parseAgentLine('## What changed\n- **Agent**: Claude Code CLI timeout fixed'),
      null,
    )
    assert.equal(
      parseAgentLine('- Agent: Antigravity\n\nAgent: human'),
      null,
    )
    assert.equal(
      parseAgentLine('Agent: human\n\nAgent: Antigravity (Gemini 4 Neon)'),
      null,
    )
  })

  it('ignores template placeholders, human markers, HTML comments, and fenced code', () => {
    assert.equal(parseAgentLine('<!-- Agent: Antigravity -->\nAgent: <Agent> (<Model>)'), null)
    assert.equal(parseAgentLine('Agent: human'), null)
    assert.equal(parseAgentLine('Agent: N/A'), null)
    assert.equal(parseAgentLine('```md\nAgent: Antigravity\n```'), null)
  })
})

describe('parseReviewComment', () => {
  it('parses structured review verdicts and reviewed commit SHA', () => {
    assert.deepEqual(
      parseReviewComment('Review: approved\nReviewer: Auto-Review (Antigravity) @ 397c69d2'),
      { status: 'review/approved', reviewedBy: 'reviewed-by/other', reviewedSha: '397c69d2' },
    )
    assert.deepEqual(
      parseReviewComment('- **Independent Review:** changes-requested\n- **Reviewer:** Antigravity (Neon) @ deadbeef'),
      { status: 'review/changes-requested', reviewedBy: 'reviewed-by/antigravity', reviewedSha: 'deadbeef' },
    )
    assert.deepEqual(
      parseReviewComment('Review: approved\nReviewer: **Claude Code** — Opus @ deadbeef'),
      { status: 'review/approved', reviewedBy: 'reviewed-by/claude-code', reviewedSha: 'deadbeef' },
    )
    assert.deepEqual(
      parseReviewComment('Review: approved\nReviewer: OpenAI Codex，GPT-6.1 @ 1234567'),
      { status: 'review/approved', reviewedBy: 'reviewed-by/codex', reviewedSha: '1234567' },
    )
    assert.deepEqual(
      parseReviewComment('Review：待复审'),
      { status: 'review/re-review', reviewedBy: null, reviewedSha: null },
    )
    assert.equal(
      parseReviewComment('Review: approved\nReviewer: | Antigravity @ 1234567'),
      null,
    )
  })
})

describe('inferPrTypeLabel', () => {
  it('maps Conventional Commit PR titles to canonical repo type labels', () => {
    assert.equal(inferPrTypeLabel({ title: 'fix(events): keep watch running', headRef: 'chore/misc' }), 'bug')
    assert.equal(inferPrTypeLabel({ title: 'fix!: drop stale lock', headRef: '' }), 'bug')
    assert.equal(inferPrTypeLabel({ title: 'feat(mobile): add offline queue', headRef: '' }), 'enhancement')
    assert.equal(inferPrTypeLabel({ title: 'docs(readme): clarify setup', headRef: '' }), 'documentation')
    assert.equal(inferPrTypeLabel({ title: 'perf(host): bound noteCache LRU', headRef: '' }), 'perf')
    assert.equal(inferPrTypeLabel({ title: 'refactor(settings): trim redundant hints', headRef: 'fix/settings-less-text' }), 'refactor')
    assert.equal(inferPrTypeLabel({ title: 'style(ui): normalize spacing tokens', headRef: '' }), 'refactor')
    assert.equal(inferPrTypeLabel({ title: 'test(learning): canonicalize Windows temp paths', headRef: 'fix/aux-learning' }), 'test')
    assert.equal(inferPrTypeLabel({ title: 'ci(app): install Chromium for browser tests', headRef: '' }), 'ci')
    assert.equal(inferPrTypeLabel({ title: 'build(docker): pin node base image', headRef: '' }), 'ci')
    assert.equal(inferPrTypeLabel({ title: 'chore(deps): bump esbuild', headRef: '' }), 'chore')
    assert.equal(inferPrTypeLabel({ title: 'fix：修复崩溃', headRef: 'patch-1' }), 'bug')
    assert.equal(inferPrTypeLabel({ title: 'docs(readme)：补充说明', headRef: 'patch-1' }), 'documentation')
    assert.equal(inferPrTypeLabel({ title: 'docs: document release flow', headRef: 'chore/release-docs' }), 'documentation')
  })

  it('falls back to branch prefix when the PR title is plain prose', () => {
    assert.equal(inferPrTypeLabel({ title: 'Give Deep View cards their quiet look back', headRef: 'fix/deep-view-look' }), 'bug')
    assert.equal(inferPrTypeLabel({ title: 'Bots carry work to a result', headRef: 'feat/bot-initiative' }), 'enhancement')
    assert.equal(inferPrTypeLabel({ title: 'Keep docs in sync', headRef: 'docs/pr-labels' }), 'documentation')
    assert.equal(inferPrTypeLabel({ title: 'Stabilize slow disk test', headRef: 'test/release-scheduler' }), 'test')
    assert.equal(inferPrTypeLabel({ title: 'Trim CI event storms', headRef: 'ci/triage-filter' }), 'ci')
    assert.equal(inferPrTypeLabel({ title: 'Speed up event ledger', headRef: 'perf/events-ledger' }), 'perf')
  })

  it('rejects Object.prototype property names in titles and branch prefixes', () => {
    for (const protoKey of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
      assert.equal(inferPrTypeLabel({ title: `${protoKey}: initialize defaults`, headRef: 'my-branch' }), null)
      assert.equal(inferPrTypeLabel({ title: `${protoKey}(host): validate config`, headRef: 'my-branch' }), null)
      assert.equal(inferPrTypeLabel({ title: 'Guard shutdown', headRef: `${protoKey}/probe` }), null)
    }
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: [],
        title: 'constructor: initialize defaults',
        headRef: 'constructor/probe',
        action: 'opened',
      }),
      { toAdd: [], toRemove: [] },
    )
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['bug'],
        title: 'constructor: initialize defaults',
        prevTitle: 'fix: initialize defaults',
        headRef: 'fix/init',
        action: 'edited',
        isTrustedAuthor: true,
        existingTypeAutoApplied: true,
      }),
      { toAdd: [], toRemove: [] },
    )
  })

  it('skips release, backmerge, and revert PRs without misclassifying ordinary prose or release-tooling PRs', () => {
    assert.equal(inferPrTypeLabel({ title: 'release: v0.5.0', headRef: 'chore/release-0.5.0' }), null)
    assert.equal(inferPrTypeLabel({ title: 'release：v0.5.0', headRef: 'patch-1' }), null)
    assert.equal(inferPrTypeLabel({ title: 'Release v0.5.0', headRef: 'patch-1' }), null)
    assert.equal(inferPrTypeLabel({ title: 'release/v0.5.0', headRef: 'patch-1' }), null)
    assert.equal(inferPrTypeLabel({ title: 'chore(release): v0.5.0', headRef: 'chore/release-0.5.0' }), null)
    assert.equal(inferPrTypeLabel({ title: 'chore(release): cut v0.5.0', headRef: 'patch-1' }), null)
    assert.equal(inferPrTypeLabel({ title: 'chore(release): bump version to 0.5.0', headRef: 'patch-1' }), null)
    assert.equal(inferPrTypeLabel({ title: 'chore(release): prepare v0.5.0', headRef: 'patch-1' }), null)
    assert.equal(inferPrTypeLabel({ title: 'chore(release)：发版 v0.5.0', headRef: 'patch-1' }), null)
    assert.equal(inferPrTypeLabel({ title: 'chore: backmerge main into dev', headRef: 'chore/merge-main-2026' }), null)
    assert.equal(inferPrTypeLabel({ title: 'chore: backmerge main into dev', headRef: 'main' }), null)
    assert.equal(inferPrTypeLabel({ title: 'Revert "fix(events): keep watch running"', headRef: 'fix/revert-watch' }), null)
    assert.equal(inferPrTypeLabel({ title: 'revert: undo broken migration', headRef: 'fix/undo' }), null)
    assert.equal(inferPrTypeLabel({ title: 'revert：回滚变更', headRef: 'fix/undo' }), null)
    assert.equal(inferPrTypeLabel({ title: 'Prepare v0.5.0 release', headRef: 'chore/release-v0.5.0' }), null)
    assert.equal(inferPrTypeLabel({ title: 'Prepare v0.5.0 hotfix', headRef: 'hotfix/release-0.5.0' }), null)

    // Ordinary prose titles starting with "Release " / "Revert " and release-tooling PRs are NOT excluded.
    assert.equal(inferPrTypeLabel({ title: 'Release notes drawer flickers', headRef: 'fix/release-notes-drawer' }), 'bug')
    assert.equal(
      inferPrTypeLabel({ title: 'Release callers blocked by stale required waits on dead child works', headRef: 'fix/2707-stale-required-waits' }),
      'bug',
    )
    assert.equal(inferPrTypeLabel({ title: 'Revert button hover breaks', headRef: 'fix/revert-button' }), 'bug')
    assert.equal(inferPrTypeLabel({ title: 'chore(release): fix release script', headRef: 'chore/release-script' }), 'chore')
    assert.equal(inferPrTypeLabel({ title: 'chore(ci): automate issue housekeeping', headRef: 'chore/release-issue-auto-close' }), 'chore')
  })
})

describe('planPrTypeLabelDiff and wasLabelAutoApplied', () => {
  it('verifies label provenance from the latest labeled event', () => {
    assert.equal(wasLabelAutoApplied([], 'bug'), false)
    assert.equal(
      wasLabelAutoApplied([
        { event: 'labeled', label: { name: 'bug' }, actor: { login: 'github-actions[bot]' } },
      ], 'bug'),
      true,
    )
    assert.equal(
      wasLabelAutoApplied([
        { event: 'labeled', label: { name: 'bug' }, actor: { login: 'github-actions[bot]' } },
        { event: 'unlabeled', label: { name: 'bug' }, actor: { login: 'Fei2411' } },
        { event: 'labeled', label: { name: 'bug' }, actor: { login: 'Fei2411' } },
      ], 'bug'),
      false,
    )
    assert.equal(
      wasLabelAutoApplied([
        { event: 'labeled', label: { name: 'enhancement' }, actor: { login: 'github-actions[bot]' } },
        { event: 'labeled', label: { name: 'bug' }, actor: { login: 'Fei2411' } },
      ], 'bug'),
      false,
    )
  })

  it('adds inferred type label on opened PRs without overwriting manual type labels', () => {
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['agent/claude-code', 'area/host'],
        title: 'fix(events): keep watch running',
        headRef: 'fix/initiative-followup',
        action: 'opened',
      }),
      { toAdd: ['bug'], toRemove: [] },
    )
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['enhancement', 'agent/claude-code'],
        title: 'fix(events): keep watch running',
        headRef: 'fix/initiative-followup',
        action: 'opened',
      }),
      { toAdd: [], toRemove: [] },
    )
  })

  it('adds missing type label on title edit and only replaces bot-applied labels matching an explicit Conventional old title', () => {
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['agent/claude-code'],
        title: 'fix(host): guard shutdown',
        prevTitle: 'Guard shutdown',
        headRef: 'my-branch',
        action: 'edited',
        isTrustedAuthor: false,
      }),
      { toAdd: ['bug'], toRemove: [] },
    )
    // Trusted author changing explicit Conventional fix: -> refactor: updates bot-applied bug -> refactor.
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['bug'],
        title: 'refactor(settings): simplify copy',
        prevTitle: 'fix(settings): simplify copy',
        headRef: 'fix/settings-less-text',
        action: 'edited',
        isTrustedAuthor: true,
        existingTypeAutoApplied: true,
      }),
      { toAdd: ['refactor'], toRemove: ['bug'] },
    )
    // When provenance is unknown or manual (default existingTypeAutoApplied=false), never replace existing label.
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['bug'],
        title: 'refactor(settings): simplify copy',
        prevTitle: 'fix(settings): simplify copy',
        headRef: 'fix/settings-less-text',
        action: 'edited',
        isTrustedAuthor: true,
      }),
      { toAdd: [], toRemove: [] },
    )
    // Plain-prose old title on a fix/* branch never treats branch-prefix fallback as replaceable,
    // even when existingTypeAutoApplied=true.
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['bug'],
        title: 'refactor(settings): simplify copy',
        prevTitle: 'Less text in settings',
        headRef: 'fix/settings-less-text',
        action: 'edited',
        isTrustedAuthor: true,
        existingTypeAutoApplied: true,
      }),
      { toAdd: [], toRemove: [] },
    )
    // Removing Conventional prefix from a title on a fix/* branch never falls back to branch prefix to overwrite.
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['refactor'],
        title: 'Less text in settings',
        prevTitle: 'refactor(settings): simplify copy',
        headRef: 'fix/settings-less-text',
        action: 'edited',
        isTrustedAuthor: true,
        existingTypeAutoApplied: true,
      }),
      { toAdd: [], toRemove: [] },
    )
    // Manual override (enhancement on a fix: title) is preserved when title is edited.
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['enhancement'],
        title: 'refactor(settings): simplify copy',
        prevTitle: 'fix(settings): simplify copy',
        headRef: 'fix/settings-less-text',
        action: 'edited',
        isTrustedAuthor: true,
        existingTypeAutoApplied: true,
      }),
      { toAdd: [], toRemove: [] },
    )
    // Non-collaborator cannot swap an existing type label via title edit.
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['bug'],
        title: 'refactor(settings): simplify copy',
        prevTitle: 'fix(settings): simplify copy',
        headRef: 'fix/settings-less-text',
        action: 'edited',
        isTrustedAuthor: false,
        existingTypeAutoApplied: true,
      }),
      { toAdd: [], toRemove: [] },
    )
  })
})

describe('inferPrAreaLabels and planPrAreaLabelDiff', () => {
  it('classifies focused code, specialized host domains, build, and pure-doc PRs', () => {
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/src/host/events/router.js', 'ds-bot/test/initiative.test.js']),
      ['area/host'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/src/host/browser/page.js', 'ds-bot/web-search.js']),
      ['area/browser'],
    )
    assert.deepEqual(inferPrAreaLabels(['ds-bot/web-fetch.js']), ['area/browser'])
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/web-fetch.js', 'ds-bot/test/web-fetch.test.js']),
      ['area/browser'],
    )
    assert.deepEqual(inferPrAreaLabels(['ds-bot/plugin.js']), ['area/host'])
    assert.deepEqual(inferPrAreaLabels(['ds-bot/code-mode.js']), ['area/host'])
    assert.deepEqual(inferPrAreaLabels(['ds-bot/bin/ds-bot-cli.mjs']), ['area/host'])
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/src/host/groups.js', 'ds-bot/src/host/mentions.js']),
      ['area/group'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/src/host/memory-tidy.js', 'ds-bot/src/host/parts.js']),
      ['area/memory'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/src/client/settings.js', 'ds-bot/client.js', 'app/ui/src/main.js']),
      ['area/client'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['.github/workflows/pr-triage-labels.yml', 'scripts/pr-triage-labels.mjs', 'CONTRIBUTING.md', 'AGENTS.md']),
      ['area/build'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['README.md', 'README.zh.md', 'docs/vision.md']),
      ['area/docs'],
    )
    for (const pkgReadme of [
      'ds-bot/README.md',
      'ds-bot/README.zh.md',
      'app/README.md',
      'mobile/README.md',
      'link/README.md',
      'browser-plugins/README.md',
      'cloud-auth/README.md',
      'telemetry/README.md',
      'docker/README.md',
      'docker/README.dev.md',
    ]) {
      assert.deepEqual(inferPrAreaLabels([pkgReadme]), ['area/docs'], `expected area/docs for ${pkgReadme}`)
    }
    // Companion package README alongside implementation keeps only the code area.
    assert.deepEqual(
      inferPrAreaLabels(['mobile/README.md', 'mobile/src/App.tsx']),
      ['area/client'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/README.md', 'ds-bot/web-fetch.js']),
      ['area/browser'],
    )
  })

  it('infers area for test-only PRs and omits area labels when spanning 3+ areas', () => {
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/auxiliary-model-tidy-learning.test.js']),
      ['area/host'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/web-fetch.test.js']),
      ['area/browser'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/ci-workflows.test.js']),
      ['area/build'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/release-auto-fixes.test.js']),
      ['area/build'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/pure-base-sync.test.js']),
      ['area/build'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/issue-housekeeping.test.js']),
      ['area/build'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/ui-architecture-guard.test.js']),
      ['area/client'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/office.test.js']),
      ['area/client'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/link-bundle.test.js']),
      ['area/client'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/read-page.test.js']),
      ['area/client'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/office-skills.test.js']),
      ['area/host'],
    )
    // Test-focused PR with companion doc edit keeps the test area instead of area/docs.
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/ui-architecture-guard.test.js', 'docs/design/ui-standard.md']),
      ['area/client'],
    )
    // Cross-area rename accounts for both previous_filename and filename.
    assert.deepEqual(
      inferPrAreaLabels([{ filename: 'ds-bot/src/client/foo.js', previous_filename: 'ds-bot/src/host/foo.js' }]),
      ['area/client', 'area/host'],
    )
    assert.deepEqual(
      inferPrAreaLabels([
        'ds-bot/src/host/roster.js',
        'ds-bot/src/client/chat.js',
        'ds-bot/src/host/browser/bridge.js',
      ]),
      [],
    )
  })

  it('only adds area labels on opened PRs when no area/* label is already set', () => {
    assert.deepEqual(
      planPrAreaLabelDiff({
        currentLabels: ['agent/claude-code'],
        changedFiles: [{ filename: 'ds-bot/src/host/events/router.js' }],
        action: 'opened',
      }),
      { toAdd: ['area/host'], toRemove: [] },
    )
    assert.deepEqual(
      planPrAreaLabelDiff({
        currentLabels: ['area/group'],
        changedFiles: [{ filename: 'ds-bot/src/host/events/router.js' }],
        action: 'opened',
      }),
      { toAdd: [], toRemove: [] },
    )
    assert.deepEqual(
      planPrAreaLabelDiff({
        currentLabels: [],
        changedFiles: [{ filename: 'ds-bot/src/host/events/router.js' }],
        action: 'edited',
      }),
      { toAdd: [], toRemove: [] },
    )
  })

  it('skips area labels for release-cut, main->dev backmerge, and revert PRs', () => {
    const releaseFiles = [
      { filename: 'CHANGELOG.md' },
      { filename: 'ds-bot/package.json' },
      { filename: 'ds-bot/src/shared/release-notes-generated.js' },
    ]
    const hostFiles = [{ filename: 'ds-bot/src/host/events/router.js' }]

    for (const [label, prMeta, files] of [
      ['release: v0.5.0 on chore/release-*', { title: 'release: v0.5.0', headRef: 'chore/release-0.5.0' }, releaseFiles],
      ['chore(release): v0.5.0 on chore/release-*', { title: 'chore(release): v0.5.0', headRef: 'chore/release-0.5.0' }, releaseFiles],
      ['plain prose release title on chore/release-*', { title: 'Prepare v0.5.0 release', headRef: 'chore/release-v0.5.0' }, releaseFiles],
      ['cut-release backmerge PR on chore/merge-main-*', { title: 'chore: merge v0.5.0 from main into dev', headRef: 'chore/merge-main-0.5.0' }, releaseFiles],
      ['chore(merge-main): backmerge title', { title: 'chore(merge-main): sync v0.5.0 into dev', headRef: 'sync-main' }, hostFiles],
      ['GitHub revert PR title', { title: 'Revert "fix(events): keep watch running"', headRef: 'fix/revert-watch' }, hostFiles],
      ['revert/* branch without conventional prefix', { title: 'Undo broken change', headRef: 'revert/4780-events' }, hostFiles],
    ]) {
      assert.equal(isExcludedTriagePr(prMeta), true, `expected excluded: ${label}`)
      assert.deepEqual(
        planPrAreaLabelDiff({
          currentLabels: [],
          changedFiles: files,
          title: prMeta.title,
          headRef: prMeta.headRef,
          action: 'opened',
        }),
        { toAdd: [], toRemove: [] },
        `must not add area/* for: ${label}`,
      )
    }

    // Explicit non-chore Conventional Commit title, ordinary Release/Revert prose, and
    // release-tooling PRs still receive area/* labels.
    for (const [label, prMeta, files, expectedAreas] of [
      ['docs title on chore/release-docs', { title: 'docs: document release flow', headRef: 'chore/release-docs' }, [{ filename: 'docs/release.md' }], ['area/docs']],
      ['prose Release title on fix/* branch', { title: 'Release callers blocked by stale required waits on dead child works', headRef: 'fix/2707-stale-required-waits' }, hostFiles, ['area/host']],
      ['prose Revert title on fix/* branch', { title: 'Revert button hover breaks', headRef: 'fix/revert-button' }, [{ filename: 'ds-bot/src/client/settings.js' }], ['area/client']],
      ['chore(release): tooling fix on normal branch', { title: 'chore(release): fix release script', headRef: 'chore/release-script' }, [{ filename: 'scripts/check-release-milestone.mjs' }], ['area/build']],
    ]) {
      assert.equal(isExcludedTriagePr(prMeta), false, `must not exclude: ${label}`)
      assert.deepEqual(
        planPrAreaLabelDiff({
          currentLabels: [],
          changedFiles: files,
          title: prMeta.title,
          headRef: prMeta.headRef,
          action: 'opened',
        }),
        { toAdd: expectedAreas, toRemove: [] },
        `expected area labels for: ${label}`,
      )
    }
  })
})

describe('workflow inline parser parity with scripts/pr-triage-labels.mjs', () => {
  it('keeps .github/workflows/pr-triage-labels.yml inline parser behavior identical to scripts/pr-triage-labels.mjs', () => {
    const inline = loadWorkflowInlineParser()
    const toHostRealm = (v) => {
      if (v === null || typeof v !== 'object') return v
      if (Array.isArray(v)) return Array.from(v, toHostRealm)
      return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, toHostRealm(val)]))
    }

    assert.deepEqual(toHostRealm(inline.AGENT_LABELS), [...AGENT_LABELS])
    assert.deepEqual(toHostRealm(inline.REVIEW_STATUS_LABELS), [...REVIEW_STATUS_LABELS])
    assert.deepEqual(toHostRealm(inline.REVIEWED_BY_LABELS), [...REVIEWED_BY_LABELS])

    const proseInputs = [
      '<!-- Agent: Antigravity -->\nAgent: Codex\n```md\nAgent: Devin\n```',
      '~~~\nReview: approved\n~~~\nReview: re-review',
      'Agent: `Antigravity`\r\nReviewer: **Codex** @ 1234567',
    ]
    for (const input of proseInputs) {
      assert.equal(inline.stripNonProse(input), stripNonProse(input), `stripNonProse drift for: ${input}`)
    }

    const unwrapInputs = [
      '**Claude Code** — Opus',
      '**Antigravity** (Gemini 4 Neon)',
      '`Codex` (GPT-6.1)',
      '**_DS_Bot_**，Flash',
      'Antigravity**',
      '  __Devin__  ',
    ]
    for (const input of unwrapInputs) {
      assert.equal(inline.unwrapInline(input), unwrapInline(input), `unwrapInline drift for: ${input}`)
    }

    const knownAgentInputs = [
      'Antigravity (Gemini 4 Neon)',
      'Google Antigravity (Gemini 4 Neon)',
      'Claude Code — Opus',
      'Anthropic Claude Code / Opus',
      'OpenAI Codex，模型：GPT-6.1',
      'Cognition Devin (SWE-2.1)',
      'DS Bot timer stays alive',
      'Claude Code CLI timeout fixed',
      'Auto-Review (Antigravity)',
      'CustomBot',
    ]
    for (const input of knownAgentInputs) {
      assert.equal(
        inline.matchKnownAgent(input, { strictDelimiter: false }),
        matchKnownAgent(input, { strictDelimiter: false }),
        `matchKnownAgent(loose) drift for: ${input}`,
      )
      assert.equal(
        inline.matchKnownAgent(input, { strictDelimiter: true }),
        matchKnownAgent(input, { strictDelimiter: true }),
        `matchKnownAgent(strict) drift for: ${input}`,
      )
      assert.equal(inline.mapAgentSlug(input), mapAgentSlug(input), `mapAgentSlug drift for: ${input}`)
    }

    const agentBodies = [
      'Agent: Antigravity (Gemini 4 Neon)',
      'Agent: **Claude Code** — Opus',
      '- Agent: **Claude Code** — Opus',
      'Agent: Codex，模型：GPT-6.1',
      '- Agent: Codex，模型：GPT-6.1',
      'Agent: Google Antigravity (Gemini 4 Neon)',
      'Agent：DS Bot (DeepSeek Flash)',
      'Agent: CustomBot · Model: Claude Code',
      'Agent: human',
      'Agent: human\n\nAgent: Antigravity (Gemini 4 Neon)',
      '- Agent: Antigravity\n\nAgent: human',
      '## What changed\n- **Agent**: DS Bot timer stays alive\n\n## Agent\nAgent: <Agent> (<Model>)',
      '## What changed\n- **Agent**: **DS Bot** timer stays alive',
      '## What changed\n- **Agent**: fix Claude Code CLI timeout\n\n## Agent\nAgent: Codex (GPT-6.1)',
      '<!-- Agent: Antigravity -->\nAgent: <Agent> (<Model>)',
      '```md\nAgent: Antigravity\n```',
    ]
    for (const body of agentBodies) {
      assert.equal(inline.parseAgentLine(body), parseAgentLine(body), `parseAgentLine drift for: ${body}`)
    }

    const shaInputs = [
      'Antigravity (Neon) @ `397c69d2`',
      'Auto-Review @ abc1234 -> @ deadbeef1234',
      'No sha here',
    ]
    for (const input of shaInputs) {
      assert.equal(inline.extractReviewedSha(input), extractReviewedSha(input), `extractReviewedSha drift for: ${input}`)
    }

    const reviewBodies = [
      'Review: approved\nReviewer: Auto-Review (Antigravity) @ 397c69d2',
      '- **Independent Review:** changes-requested\n- **Reviewer:** **Antigravity** (Neon) @ deadbeef',
      'Review: approved\nReviewer: **Claude Code** — Opus @ deadbeef',
      'Review: approved\nReviewer: OpenAI Codex，GPT-6.1 @ 1234567',
      'Review：待复审',
      'Review: approved\nReviewer: | Antigravity @ 1234567',
      'Review: approved\nReviewer: <Agent> @ 1234567',
      'Review: needs-decision\nReviewer: human @ 1234567',
      'Review: approved? \nReviewer: Codex @ 1234567',
    ]
    for (const body of reviewBodies) {
      assert.deepEqual(toHostRealm(inline.parseReviewComment(body)), parseReviewComment(body), `parseReviewComment drift for: ${body}`)
    }
  })
})
