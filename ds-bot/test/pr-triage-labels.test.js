import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  inferPrAreaLabels,
  inferPrTypeLabel,
  isExcludedTriagePr,
  parseAgentLine,
  parseReviewComment,
  planPrAreaLabelDiff,
  planPrTypeLabelDiff,
} from '../../scripts/pr-triage-labels.mjs'

describe('parseAgentLine', () => {
  it('recognizes standard, bold, full-width colon, and bulleted Agent lines', () => {
    assert.equal(parseAgentLine('Agent: Antigravity (Gemini 4 Neon)'), 'antigravity')
    assert.equal(parseAgentLine('- Agent: Antigravity\n- Model: Gemini 4 Neon'), 'antigravity')
    assert.equal(parseAgentLine('* **Agent:** Claude Code (Claude Opus 5.6)'), 'claude-code')
    assert.equal(parseAgentLine('Agent: Claude Code · Model: claude-sonnet-5-6'), 'claude-code')
    assert.equal(parseAgentLine('Agent：DS Bot (DeepSeek Flash)'), 'dsbot')
    assert.equal(parseAgentLine('Agent: Codex (GPT-6.1)'), 'codex')
    assert.equal(parseAgentLine('Agent: Devin (SWE-2.1)'), 'devin')
    assert.equal(parseAgentLine('Agent: CustomBot · Model: Claude Code'), 'other')
    // A prose summary bullet starting with "- Agent:" (even mentioning a known product) must never
    // shadow a later non-bulleted Agent line or mislabel a human PR as agent/other.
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
      parseAgentLine('- Agent: Antigravity\n\nAgent: human'),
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

  it('skips release, backmerge, and revert PRs instead of mislabeling them', () => {
    assert.equal(inferPrTypeLabel({ title: 'release: v0.5.0', headRef: 'chore/release-0.5.0' }), null)
    assert.equal(inferPrTypeLabel({ title: 'chore(release): v0.5.0', headRef: 'chore/release-0.5.0' }), null)
    assert.equal(inferPrTypeLabel({ title: 'chore: backmerge main into dev', headRef: 'chore/merge-main-2026' }), null)
    assert.equal(inferPrTypeLabel({ title: 'Revert "fix(events): keep watch running"', headRef: 'fix/revert-watch' }), null)
    assert.equal(inferPrTypeLabel({ title: 'Prepare v0.5.0 release', headRef: 'chore/release-v0.5.0' }), null)
  })
})

describe('planPrTypeLabelDiff', () => {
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

  it('adds missing type label on title edit and only replaces auto-matched labels for trusted authors', () => {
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
    // Trusted author changing title from fix: -> refactor: updates auto-matched bug -> refactor.
    assert.deepEqual(
      planPrTypeLabelDiff({
        currentLabels: ['bug'],
        title: 'refactor(settings): simplify copy',
        prevTitle: 'fix(settings): simplify copy',
        headRef: 'fix/settings-less-text',
        action: 'edited',
        isTrustedAuthor: true,
      }),
      { toAdd: ['refactor'], toRemove: ['bug'] },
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
  })

  it('infers area for test-only PRs and omits area labels when spanning 3+ areas', () => {
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/auxiliary-model-tidy-learning.test.js']),
      ['area/host'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/ci-workflows.test.js']),
      ['area/build'],
    )
    assert.deepEqual(
      inferPrAreaLabels(['ds-bot/test/ui-architecture-guard.test.js']),
      ['area/client'],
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

    // Explicit non-chore Conventional Commit title on a release-* branch still gets area/* labels.
    assert.equal(
      isExcludedTriagePr({ title: 'docs: document release flow', headRef: 'chore/release-docs' }),
      false,
    )
    assert.deepEqual(
      planPrAreaLabelDiff({
        currentLabels: [],
        changedFiles: [{ filename: 'docs/release.md' }],
        title: 'docs: document release flow',
        headRef: 'chore/release-docs',
        action: 'opened',
      }),
      { toAdd: ['area/docs'], toRemove: [] },
    )
  })
})
