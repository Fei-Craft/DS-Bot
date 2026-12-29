import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { extractImportSpecifiers } from '../scripts/test-changed.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = join(__dirname, '..')
const REPO_ROOT = join(PLUGIN_ROOT, '..')
const WORKFLOWS_DIR = join(REPO_ROOT, '.github', 'workflows')
function loadYaml() {
  const harnessDir = process.env.DSH_HARNESS || join(PLUGIN_ROOT, 'dev', 'harness')
  const anchors = [...new Set([
    join(harnessDir, 'package.json'),
    join(harnessDir, 'packages', 'bundle', 'base', 'package.json'),
    join(PLUGIN_ROOT, 'dev', 'harness', 'package.json'),
  ])]
  for (const anchor of anchors) {
    if (!existsSync(anchor)) continue
    try {
      return createRequire(anchor)('yaml')
    } catch {
      // pnpm DSH_HARNESS checkouts keep yaml scoped to direct consumers rather than hoisting it at the root.
      for (const pkg of ['@deepseek-ai/dsh-settings/package.json', '@deepseek-ai/dsh-config-editor/package.json']) {
        try {
          const pkgPath = createRequire(anchor).resolve(pkg)
          return createRequire(pkgPath)('yaml')
        } catch {}
      }
    }
  }
  throw new Error(`Could not resolve 'yaml' from DSH_HARNESS (${harnessDir}) or dev/harness`)
}

const { parse: parseYaml } = loadYaml()

function resolveBashExecutable() {
  if (process.platform !== 'win32') return 'bash'
  const candidates = [
    process.env.GIT_BASH,
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return 'bash'
}

const BASH_EXE = resolveBashExecutable()

function loadWorkflow(filename) {
  return parseYaml(readFileSync(join(WORKFLOWS_DIR, filename), 'utf8'))
}

function walkFiles(dir, predicate) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate))
    } else if (predicate(full)) {
      out.push(full)
    }
  }
  return out
}

/**
 * Recursively discover all `ds-bot/...` repository-relative paths imported statically
 * from `mobile/src/` (separating runtime sources from `*.test.ts` test files).
 */
function discoverMobileDsBotImports() {
  const mobileSrcDir = join(REPO_ROOT, 'mobile', 'src')
  const runtimeDsBot = new Set()
  const testOnlyDsBot = new Set()
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/gu

  function resolveRelative(fromFile, spec) {
    if (!spec.startsWith('.')) return null
    const base = resolve(dirname(fromFile), spec)
    for (const candidate of [base, `${base}.js`, `${base}.ts`, `${base}.tsx`, join(base, 'index.js'), join(base, 'index.ts')]) {
      if (existsSync(candidate)) return candidate
    }
    return null
  }

  function traceFrom(startFiles, targetSet) {
    const visited = new Set()
    const queue = [...startFiles]
    while (queue.length > 0) {
      const current = queue.shift()
      if (visited.has(current)) continue
      visited.add(current)
      const text = readFileSync(current, 'utf8')
      for (const match of text.matchAll(importRe)) {
        const spec = match[1] || match[2]
        const resolved = resolveRelative(current, spec)
        if (!resolved) continue
        const rel = relative(REPO_ROOT, resolved).split('\\').join('/')
        if (rel.startsWith('ds-bot/')) {
          targetSet.add(rel)
          queue.push(resolved)
        } else if (rel.startsWith('mobile/src/')) {
          queue.push(resolved)
        }
      }
    }
  }

  const allMobileFiles = walkFiles(mobileSrcDir, (f) => /\.(?:ts|tsx|js|mjs)$/u.test(f))
  const runtimeStarts = allMobileFiles.filter((f) => !/\.test\.(?:ts|tsx|js|mjs)$/u.test(f))
  const testStarts = allMobileFiles.filter((f) => /\.test\.(?:ts|tsx|js|mjs)$/u.test(f))
  traceFrom(runtimeStarts, runtimeDsBot)
  traceFrom(testStarts, testOnlyDsBot)
  return { runtimeDsBot: [...runtimeDsBot].sort(), testOnlyDsBot: [...testOnlyDsBot].sort() }
}

function runClassifier(workflowFile, filesChanged, envOverrides = {}, { baseFiles = {}, headContents = {} } = {}) {
  const wf = loadWorkflow(workflowFile)
  const filterStep = wf.jobs.changes.steps.find((s) => s.id === 'filter')
  assert.ok(filterStep?.run, `${workflowFile}: missing filter step`)

  const dir = mkdtempSync(join(tmpdir(), 'dsb-ci-filter-'))
  const outputFile = join(dir, 'github_output.txt')
  writeFileSync(outputFile, '')

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }

  const git = (args) => {
    const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: gitEnv,
    })
    if (res.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
    }
    return res.stdout.trim()
  }

  try {
    git(['init', '-b', 'dev'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    writeFileSync(join(dir, 'README.md'), 'init\n')
    for (const [rel, content] of Object.entries(baseFiles)) {
      const full = join(dir, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content)
    }
    git(['add', '.'])
    git(['commit', '-m', 'base'])
    const baseSha = git(['rev-parse', 'HEAD'])
    git(['update-ref', 'refs/remotes/origin/dev', baseSha])
    git(['update-ref', 'refs/remotes/origin/main', baseSha])

    for (const rel of filesChanged) {
      const full = join(dir, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, headContents[rel] ?? `changed ${rel}\n`)
    }
    git(['add', '.'])
    git(['commit', '--allow-empty', '-m', 'pr change'])
    const headSha = git(['rev-parse', 'HEAD'])

    const res = spawnSync(BASH_EXE, ['-c', filterStep.run], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...gitEnv,
        GITHUB_OUTPUT: outputFile,
        EVENT: 'pull_request',
        REF: 'refs/pull/1/merge',
        BASE_REF: 'dev',
        HEAD_REF: 'fix/sample',
        IS_SAME_REPO: 'true',
        BEFORE: baseSha,
        SHA: headSha,
        PR_NUMBER: '',
        PR_FULL_PACKAGE: 'false',
        PR_HOTFIX: 'false',
        PR_DRAFT: '',
        FORCE_FULL: '',
        GH_TOKEN: '',
        GH_REPO: '',
        ...envOverrides,
      },
    })
    assert.equal(res.status, 0, `${workflowFile} classifier failed: ${res.stderr}`)

    const out = { _headSha: headSha }
    for (const rawLine of readFileSync(outputFile, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim()
      const idx = line.indexOf('=')
      if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1)
    }
    return out
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runResultCheck({ results = {}, outputs = {} } = {}) {
  const wf = loadWorkflow('test.yml')
  const step = wf.jobs.result.steps.find((s) => s.name === 'Verify required checks')
  assert.ok(step?.run, 'test.yml: missing result verification step')

  const env = { ...process.env }
  for (const [key, raw] of Object.entries(step.env || {})) {
    const expr = String(raw).trim()
    const match = /^\$\{\{\s*needs\.([\w-]+)\.(result|outputs\.[\w-]+)\s*\}\}$/u.exec(expr)
    assert.ok(match, `unexpected result env expression for ${key}: ${expr}`)
    if (match[2] === 'result') {
      env[key] = results[match[1]] ?? (match[1] === 'changes' || match[1] === 'scan' ? 'success' : 'skipped')
    } else {
      env[key] = String(outputs[match[2].slice('outputs.'.length)] ?? 'false')
    }
  }
  const res = spawnSync(BASH_EXE, ['-c', step.run], { encoding: 'utf8', env })
  return { status: res.status, text: `${res.stdout || ''}\n${res.stderr || ''}` }
}

describe('CI workflow separation and path classification', () => {
  it('only updates the nightly Docker tag after verifying the existing revision or its absence', (t) => {
    if (spawnSync(BASH_EXE, ['-c', 'command -v jq'], { stdio: 'ignore' }).status !== 0) {
      t.skip('jq is required to run the Docker publish step locally')
      return
    }
    const { run } = loadWorkflow('publish-docker.yml').jobs['publish-docker'].steps.find((s) => s.name === 'Publish the tested image')
    const mocks = String.raw`
      docker() {
        if [[ "$1" == login ]]; then cat >/dev/null; fi
        if [[ "$1" == push ]]; then printf 'push %s\n' "$2"; fi
        if [[ "$1" == inspect ]]; then
          local target
          for target in "$@"; do :; done
          if [[ "$target" != "ghcr.io/fei-craft/ds-bot:sha-$GHCR_SHA" ]]; then
            printf 'unexpected inspect target: %s\n' "$target" >&2
            return 1
          fi
          printf '%s\n' "$REPO_DIGESTS"
        fi
      }
      gh() {
        if [[ "$2" == *"...dev" ]]; then echo ahead; else echo "$COMPARE"; fi
      }
      curl() {
        local url
        for url in "$@"; do :; done
        case "$url" in
          */token*) [[ "$SCENARIO" != token-failure ]] || return 22; echo '{"token":"test-token"}' ;;
          */manifests/dev)
            while [[ "$1" != -o ]]; do shift; done
            printf '%s' "$MANIFEST" > "$2"
            [[ "$SCENARIO" != transport-failure ]] || return 56
            printf '%s' "$HTTP_STATUS"
            ;;
          */blobs/*) [[ "$SCENARIO" != blob-failure ]] || return 22; printf '%s' "$CONFIG" ;;
          *) return 99 ;;
        esac
      }
    `
    const sha = 'a'.repeat(40)
    const digest = `sha256:${'d'.repeat(64)}`
    const manifest = JSON.stringify({ config: { digest: `sha256:${'b'.repeat(64)}` } })
    const config = JSON.stringify({ config: { Labels: { 'org.opencontainers.image.revision': 'c'.repeat(40) } } })
    const tmpDir = mkdtempSync(join(tmpdir(), 'ds-bot-docker-publish-'))
    t.after(() => rmSync(tmpDir, { recursive: true, force: true }))
    for (const [scenario, overrides, succeeds, publishesDev] of [
      ['first publish', { HTTP_STATUS: '404', MANIFEST: '{"errors":[{"code":"MANIFEST_UNKNOWN"}]}' }, true, true],
      ['forward publish', {}, true, true],
      ['older rerun', { COMPARE: 'behind' }, true, false],
      ['missing digest', { REPO_DIGESTS: '' }, false, false],
      ['other repo digest only', { REPO_DIGESTS: `ghcr.io/other/ds-bot@${digest}` }, false, false],
      ['malformed digest', { REPO_DIGESTS: 'ghcr.io/fei-craft/ds-bot@sha256:not-a-valid-digest' }, false, false],
      ['multiline repo digests', { REPO_DIGESTS: `docker.io/library/ds-bot@sha256:${'e'.repeat(64)}\nghcr.io/other/ds-bot@sha256:${'f'.repeat(64)}\nghcr.io/fei-craft/ds-bot@${digest}\nghcr.io/fei-craft/ds-bot@sha256:${'0'.repeat(64)}` }, true, true],
      ['token-failure', {}, false, false],
      ['transport-failure', {}, false, false],
      ['blob-failure', {}, false, false],
      ['registry error', { HTTP_STATUS: '503' }, false, false],
      ['ambiguous 404', { HTTP_STATUS: '404', MANIFEST: '{"errors":[{"code":"NAME_UNKNOWN"}]}' }, false, false],
      ['unexpected manifest', { MANIFEST: '{"manifests":[]}' }, false, false],
      ['missing revision', { CONFIG: '{}' }, false, false],
    ]) {
      const githubOutput = join(tmpDir, `output-${scenario.replace(/[^a-z0-9]+/gi, '-')}.txt`)
      writeFileSync(githubOutput, '')
      const result = spawnSync(BASH_EXE, ['-c', `${mocks}\n${run}`], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_OUTPUT: githubOutput,
          GH_TOKEN: 'test-token',
          GHCR_ACTOR: 'test',
          GHCR_REPOSITORY: 'Fei-Craft/DS-Bot',
          GHCR_BRANCH: 'dev',
          GHCR_SHA: sha,
          REPO_DIGESTS: `ghcr.io/fei-craft/ds-bot@${digest}`,
          SCENARIO: scenario,
          HTTP_STATUS: '200',
          MANIFEST: manifest,
          CONFIG: config,
          COMPARE: 'ahead',
          ...overrides,
        },
      })
      assert.equal(result.status === 0, succeeds, `${scenario}: ${result.stdout}${result.stderr}`)
      assert.equal(result.stdout.includes('push ghcr.io/fei-craft/ds-bot:dev'), publishesDev, scenario)
      if (succeeds) {
        const out = readFileSync(githubOutput, 'utf8')
        assert.match(out, /^image=ghcr\.io\/fei-craft\/ds-bot$/m, `${scenario}: must output image name`)
        assert.match(out, new RegExp(`^digest=${digest}$`, 'm'), `${scenario}: must output pushed image digest`)
      }
    }
  })

  it('parses all workflow files and enforces cache isolation, sharding, macOS Intel gate, isolated PR merge guard, and release workflows', () => {
    const testWf = loadWorkflow('test.yml')
    const pkgWf = loadWorkflow('package.yml')
    const fullLabelWf = loadWorkflow('full-package.yml')
    const triageWf = loadWorkflow('pr-triage-labels.yml')
    const mergeGuardWf = loadWorkflow('pr-merge-guard.yml')
    const alphaWf = loadWorkflow('alpha-release.yml')
    const cutReleaseWf = loadWorkflow('cut-release.yml')

    assert.equal(testWf.name, 'Test')
    assert.equal(pkgWf.name, 'Package & Native')
    assert.equal(fullLabelWf.name, 'Full Package (on label)')
    assert.equal(mergeGuardWf.name, 'PR Merge Guard')
    assert.equal(alphaWf.name, 'Alpha Release')
    assert.equal(cutReleaseWf.name, 'Cut Release')
    assert.deepEqual(triageWf.permissions, { contents: 'read' })
    assert.deepEqual(triageWf.jobs['sync-labels'].permissions, {
      contents: 'read',
      issues: 'write',
      'pull-requests': 'write',
    })
    assert.ok(pkgWf.on.workflow_call?.inputs?.force_full)
    assert.deepEqual(pkgWf.on.push.branches, ['main'])
    assert.deepEqual(fullLabelWf.on.pull_request.types, ['labeled'])
    assert.equal(fullLabelWf.jobs.package.uses, './.github/workflows/package.yml')
    assert.equal(fullLabelWf.jobs.package.with.force_full, true)
    const publishWf = loadWorkflow('publish-docker.yml')
    assert.match(String(publishWf.concurrency?.group || ''), /test-nightly-dev/, 'publish-docker.yml must isolate the schedule nightly lane from push:main')
    assert.equal(publishWf.concurrency?.['cancel-in-progress'], false, 'main push and nightly publish must run to completion')
    assert.match(String(testWf.concurrency?.group || ''), /test-called-/, 'test.yml must not join the caller publish lane for schedule or push:main')
    assert.match(String(testWf.concurrency?.group || ''), /test-dispatch-/, 'test.yml must isolate workflow_dispatch concurrency lane from push:dev/main')
    assert.match(String(testWf.concurrency?.['cancel-in-progress'] || ''), /refs\/heads\/dev/, 'test.yml must cancel superseded dev pushes')
    assert.match(String(pkgWf.concurrency?.group || ''), /inputs\.force_full/, 'package.yml must isolate forced full-package concurrency lane')
    assert.match(String(pkgWf.concurrency?.group || ''), /package-nightly-dev/, 'package.yml must isolate schedule nightly concurrency lane from push:main')
    assert.match(String(pkgWf.concurrency?.group || ''), /package-dispatch-/, 'package.yml must isolate workflow_dispatch concurrency lane from push:main')
    assert.match(String(triageWf.jobs['sync-labels'].if || ''), /changes\.base/, 'pr-triage-labels.yml must run on PR base retargeting')
    assert.match(String(triageWf.concurrency?.group || ''), /pr-triage-retarget-/, 'pr-triage-labels.yml must isolate base-retarget concurrency lane')
    const triageScript = triageWf.jobs['sync-labels'].steps.find((s) => s.with?.script)?.with?.script || ''
    assert.match(triageScript, /base_ref_changed/, 'pr-triage-labels.yml must durably reject approvals predating base_ref_changed')
    assert.equal(triageWf.jobs['pr-merge-guard'], undefined, 'pr-merge-guard must live in its own workflow file')

    // Isolated pr-merge-guard.yml: no issue_comment/pull_request_review triggers, handles all milestone lifecycle events (including deleted), distinct job vs status context names.
    assert.equal(mergeGuardWf.on.issue_comment, undefined)
    assert.equal(mergeGuardWf.on.pull_request_review, undefined)
    for (const evType of ['opened', 'reopened', 'synchronize', 'edited', 'labeled', 'unlabeled', 'milestoned', 'demilestoned']) {
      assert.ok(mergeGuardWf.on.pull_request_target.types.includes(evType), `pr-merge-guard.yml must trigger on ${evType}`)
    }
    for (const msType of ['created', 'closed', 'opened', 'edited', 'deleted']) {
      assert.ok(mergeGuardWf.on.milestone.types.includes(msType), `pr-merge-guard.yml must trigger on milestone:${msType}`)
    }
    const guardJob = mergeGuardWf.jobs['evaluate-merge-guard']
    assert.ok(guardJob, 'pr-merge-guard.yml must define evaluate-merge-guard job')
    assert.notEqual(guardJob.name, 'PR merge guard', 'job name must differ from commit status context')
    assert.equal(guardJob.permissions?.statuses, 'write')
    const guardScript = guardJob.steps.find((s) => s.with?.script)?.with?.script || ''
    assert.match(guardScript, /evaluatePrMergeGuard/u)
    assert.match(guardScript, /createCommitStatus/u)
    assert.match(guardScript, /context: 'PR merge guard'/u)
    assert.match(guardScript, /context\.eventName === 'milestone'/u)

    const winNextStep = pkgWf.jobs['app-package'].steps.find((s) => s.name === 'Build the next version')
    assert.equal(winNextStep?.env?.ELECTRON_BUILDER_COMPRESSION_LEVEL, '1')

    // test.yml shards Linux unit tests (3 shards), shards Windows unit tests (6 shards), warms the Windows harness cache on push,
    // deduplicates harness cache saves, separates browser & Windows jobs, keeps release-milestone gate, and does not couple label-dependent pr-guard into Test result.
    assert.deepEqual(testWf.jobs.test.strategy?.matrix?.shard, [1, 2, 3])
    assert.equal(testWf.jobs.test['runs-on'], 'ubuntu-latest')
    const shardRunStep = testWf.jobs.test.steps.find((s) => String(s.run || '').includes('--test-shard='))
    assert.match(String(shardRunStep?.run || ''), /--test-shard=\$\{\{\s*matrix\.shard\s*\}\}\/3/)
    const testSaveHarness = testWf.jobs.test.steps.find((s) => s.name === 'Save DSH test harness')
    assert.match(String(testSaveHarness?.if || ''), /matrix\.shard == 1/)
    assert.ok(testWf.jobs['test-browser'])
    const browserSaveHarness = testWf.jobs['test-browser'].steps.find((s) => s.name === 'Save DSH test harness')
    assert.match(String(browserSaveHarness?.if || ''), /needs\.changes\.outputs\.ds_bot != 'true'/)
    assert.ok(testWf.jobs['test-windows'])
    assert.equal(testWf.jobs['test-windows']['runs-on'], 'windows-latest')
    assert.deepEqual(testWf.jobs['test-windows'].strategy?.matrix?.shard, [1, 2, 3, 4, 5, 6])
    const winShardRun = testWf.jobs['test-windows'].steps.find((s) => String(s.run || '').includes('test:windows:shard'))
    assert.match(String(winShardRun?.run || ''), /npm run test:windows:shard -- --shard "\$\{MATRIX_SHARD\}\/6"/u)
    assert.match(String(winShardRun?.run || ''), /--retries 1/u)
    assert.match(String(winShardRun?.run || ''), /--timeout 240000/u)
    const winSaveHarness = testWf.jobs['test-windows'].steps.find((s) => s.name === 'Save DSH test harness')
    assert.match(String(winSaveHarness?.if || ''), /matrix\.shard == 1/u)
    const warmWinJob = testWf.jobs['warm-windows-harness']
    assert.ok(warmWinJob, 'test.yml must define warm-windows-harness job')
    assert.equal(warmWinJob['runs-on'], 'windows-latest')
    assert.equal(warmWinJob.if, "needs.changes.outputs.win_harness_warm == 'true'")
    const winRestoreHarness = testWf.jobs['test-windows'].steps.find((s) => s.name === 'Restore DSH test harness')
    const warmRestoreHarness = warmWinJob.steps.find((s) => s.name === 'Restore DSH test harness')
    assert.equal(warmRestoreHarness?.with?.key, winRestoreHarness?.with?.key, 'warm-windows-harness must use the exact same cache key as test-windows')
    const warmSaveHarness = warmWinJob.steps.find((s) => s.name === 'Save DSH test harness')
    assert.ok(warmSaveHarness, 'warm-windows-harness must save the Windows DSH test harness cache')
    assert.ok(testWf.jobs['release-milestone'])
    const milestoneRun = testWf.jobs['release-milestone'].steps.map((s) => s.run || '').join('\n')
    assert.match(milestoneRun, /scripts\/check-release-milestone\.mjs/u)
    assert.match(milestoneRun, /--head-ref HEAD/u)
    assert.equal(testWf.jobs['pr-guard'], undefined, 'label/milestone merge guard must stay isolated in pr-merge-guard.yml')
    assert.ok(testWf.jobs['app-windows'])
    assert.equal(testWf.jobs['app-package'], undefined)
    assert.equal(testWf.jobs['app-package-macos'], undefined)
    assert.equal(testWf.jobs['app-package-linux'], undefined)
    assert.equal(testWf.jobs['mobile-ios'], undefined)
    assert.equal(testWf.jobs['mobile-android'], undefined)
    const androidNativeJob = testWf.jobs['mobile-android-native']
    assert.ok(androidNativeJob, 'test.yml must define mobile-android-native job')
    assert.equal(androidNativeJob['runs-on'], 'ubuntu-latest')
    assert.equal(androidNativeJob.if, "needs.changes.outputs.draft_light != 'true' && needs.changes.outputs.mobile_android_native == 'true'")
    const androidNativeRun = (androidNativeJob.steps || []).map((s) => s.run || '').join('\n')
    assert.match(androidNativeRun, /npx expo prebuild --platform android --no-install/u)
    assert.match(androidNativeRun, /\.\/gradlew :app:compileDebugKotlin :app:testDebugUnitTest --no-daemon --build-cache --console=plain/u)

    // package.yml dynamically gates macos-26-intel behind app_package_macos_x64.
    const macMatrixInclude = String(pkgWf.jobs['app-package-macos'].strategy.matrix.include || '')
    assert.match(macMatrixInclude, /needs\.changes\.outputs\.app_package_macos_x64 == 'true'/u)
    assert.match(macMatrixInclude, /macos-26-intel/u)
    assert.match(macMatrixInclude, /macos-latest/u)

    // app/package.json keeps predist for standalone `npm run dist`; CI packaging jobs that already
    // ran `npm run build` pass `--ignore-scripts` so vite never builds twice while staying
    // backwards-compatible with older workflow_dispatch refs. Guard postdist so future hooks
    // cannot be silently bypassed by `--ignore-scripts`.
    const appPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'app', 'package.json'), 'utf8'))
    assert.equal(appPkg.scripts.predist, 'npm run build')
    assert.equal(appPkg.scripts.dist, 'node scripts/dist.mjs')
    assert.equal(appPkg.scripts.postdist, undefined)
    assert.equal(appPkg.scripts['dist:nobuild'], undefined)

    // app-package (Windows) builds UI once, runs desktop unit tests unconditionally, and packages
    // via `npm --ignore-scripts run dist` to skip predist.
    const winSteps = pkgWf.jobs['app-package'].steps
    const winBuildIdx = winSteps.findIndex((s) => s.name === 'Build desktop UI bundle (Windows)')
    const winTestStep = winSteps.find((s) => s.name === 'Run desktop app unit tests (Windows)')
    const winDistIdx = winSteps.findIndex((s) => String(s.run || '').trim() === 'npm --ignore-scripts run dist')
    assert.ok(winBuildIdx >= 0 && winDistIdx > winBuildIdx, 'app-package must run npm run build before npm --ignore-scripts run dist')
    assert.equal(winSteps[winBuildIdx].if, undefined, 'app-package must always build ui/dist before npm --ignore-scripts run dist')
    assert.equal(String(winSteps[winBuildIdx].run || '').trim(), 'npm run build')
    assert.equal(winSteps.some((s) => String(s.run || '').trim() === 'npm run dist'), false, 'app-package must not re-run vite build via npm run dist')
    assert.equal(winSteps.some((s) => String(s.run || '').includes('dist:nobuild')), false, 'app-package must not depend on newer dist:nobuild script for older dispatch refs')
    assert.ok(winTestStep, 'app-package must keep Run desktop app unit tests (Windows)')
    assert.equal(winTestStep.if, undefined, 'app-package must run Windows desktop unit tests unconditionally')

    // app-package-macos builds UI once for both arm64 and x64, packages via `npm --ignore-scripts run dist`,
    // keeps full install + codesign + arch + check-packed verification on x64, and gates the second
    // update build/test pass to arm64 so slow 10x-billed macos-26-intel stays well under 45m.
    const macSteps = pkgWf.jobs['app-package-macos'].steps
    const macBuildIdx = macSteps.findIndex((s) => s.name === 'Build desktop UI bundle (macOS)')
    const macTestStep = macSteps.find((s) => s.name === 'Run desktop app unit tests (macOS)')
    const macDistIdx = macSteps.findIndex((s) => String(s.run || '').trim() === 'npm --ignore-scripts run dist')
    const macInstallStep = macSteps.find((s) => s.name === 'Install from the zip and check')
    const macNextStep = macSteps.find((s) => s.name === 'Build the next version')
    const macUpdateStep = macSteps.find((s) => s.name === 'The installed app takes the update')
    assert.ok(macBuildIdx >= 0 && macDistIdx > macBuildIdx, 'app-package-macos must run npm run build before npm --ignore-scripts run dist')
    assert.equal(macSteps[macBuildIdx].if, undefined, 'app-package-macos must build ui/dist once on both arm64 and x64 before npm --ignore-scripts run dist')
    assert.equal(String(macSteps[macBuildIdx].run || '').trim(), 'npm run build')
    assert.equal(macSteps.some((s) => String(s.run || '').trim() === 'npm run dist'), false, 'app-package-macos must not re-run vite build via npm run dist')
    assert.equal(macSteps.some((s) => String(s.run || '').includes('dist:nobuild')), false, 'app-package-macos must not depend on newer dist:nobuild script for older dispatch refs')
    assert.equal(macTestStep?.if, "matrix.arch == 'arm64'", 'app-package-macos unit tests stay gated to arm64')
    assert.equal(macInstallStep?.if, undefined, 'app-package-macos must still verify ditto, codesign, arch, and check-packed on both arm64 and x64')
    assert.equal(macNextStep?.if, "matrix.arch == 'arm64' && needs.changes.outputs.app_update == 'true'", 'app-package-macos must gate the 2nd update build to arm64')
    assert.equal(macUpdateStep?.if, "matrix.arch == 'arm64' && needs.changes.outputs.app_update == 'true'", 'app-package-macos must gate the self-update check to arm64')

    // app-package-linux has no separate npm run build step and keeps `npm run dist` (single predist build).
    const linuxSteps = pkgWf.jobs['app-package-linux'].steps
    assert.equal(linuxSteps.some((s) => String(s.run || '').trim() === 'npm run build'), false)
    assert.equal(linuxSteps.some((s) => String(s.run || '').trim() === 'npm run dist'), true)

    // scan must depend on changes so schedule/dispatch runs pin every job to one immutable SHA.
    assert.equal(testWf.jobs.scan.needs, 'changes')
    for (const [name, wf] of [['test.yml', testWf], ['package.yml', pkgWf]]) {
      const changesCheckout = wf.jobs.changes.steps.find((s) => String(s.uses || '').startsWith('actions/checkout@'))
      assert.match(
        String(changesCheckout?.with?.ref || ''),
        /github\.event_name == 'schedule' && 'dev'/,
        `${name} changes job must check out dev on schedule runs`
      )
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        if (jobId === 'changes') continue
        const checkout = (job.steps || []).find((s) => String(s.uses || '').startsWith('actions/checkout@'))
        if (!checkout) continue
        assert.equal(
          String(checkout.with?.ref || ''),
          '${{ needs.changes.outputs.checkout_ref }}',
          `${name} job ${jobId} must check out the pinned SHA from changes.outputs.checkout_ref`
        )
      }
    }

    // Cache writes must never cross the dev -> main release cache boundary on schedule or
    // explicit-ref workflow_dispatch runs, and setup-node must never write automatic PR caches.
    for (const [name, wf] of [['test.yml', testWf], ['package.yml', pkgWf]]) {
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        const restoreById = new Map(
          (job.steps || [])
            .filter((s) => String(s.uses || '').startsWith('actions/cache/restore@') && s.id)
            .map((s) => [s.id, s]),
        )
        for (const step of job.steps || []) {
          const uses = String(step.uses || '')
          if (uses.startsWith('actions/cache/save@')) {
            const cond = String(step.if || '')
            assert.match(cond, /github\.event_name == 'push'/, `${name} ${jobId} cache/save must restrict saves to push/same-ref dispatch (or dev-isolated schedule)`)
            assert.match(cond, /github\.event\.inputs\.ref == ''/, `${name} ${jobId} cache/save must forbid explicit-ref dispatch saves`)
            assert.doesNotMatch(cond, /github\.event_name != 'pull_request'/, `${name} ${jobId} cache/save must explicitly allowlist events instead of != pull_request`)
            if (/github\.event_name == 'schedule'/u.test(cond)) {
              const keyRef = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.cache-primary-key\s*\}\}$/u.exec(String(step.with?.key || '').trim())
              assert.ok(keyRef, `${name} ${jobId} schedule-enabled cache/save must reference its paired restore step cache-primary-key`)
              const restoreStep = restoreById.get(keyRef[1])
              assert.ok(restoreStep, `${name} ${jobId} missing paired restore step "${keyRef[1]}"`)
              assert.match(
                String(restoreStep.with?.key || ''),
                /&& 'dev-' \|\| ''/u,
                `${name} ${jobId} schedule-enabled cache must isolate non-main writes under the dev- prefix`,
              )
            }
          } else if (uses.startsWith('actions/setup-node@')) {
            assert.equal(step.with?.cache, undefined, `${name} ${jobId} setup-node must not use built-in cache (pollutes PR refs/pull/* quota)`)
          } else if (uses.startsWith('gradle/actions/setup-gradle@')) {
            const ro = String(step.with?.['cache-read-only'] ?? '')
            assert.match(ro, /github\.ref != 'refs\/heads\/main'/, `${name} ${jobId} setup-gradle must be read-only off main`)
            assert.match(ro, /github\.event_name == 'schedule'/, `${name} ${jobId} setup-gradle must be read-only on schedule`)
            assert.match(ro, /github\.event\.inputs\.ref != ''/, `${name} ${jobId} setup-gradle must be read-only on explicit-ref dispatch`)
          } else if (uses.startsWith('docker/build-push-action@') && step.with?.['cache-to'] !== undefined) {
            const cacheTo = String(step.with['cache-to'])
            assert.doesNotMatch(cacheTo, /schedule/, `${name} ${jobId} docker cache-to must not write to main cache scope on schedule`)
            assert.match(cacheTo, /github\.event_name == 'push'/, `${name} ${jobId} docker cache-to must only save on push`)
            assert.match(cacheTo, /github\.ref == 'refs\/heads\/main'/, `${name} ${jobId} docker cache-to must only save on refs/heads/main`)
          }
        }
      }
    }

    // docker stamps revision metadata. Publish lives in publish-docker.yml so a pull_request
    // caller of test.yml never needs packages: write. It stays gated on docker + result
    // success, keeps the exact tip check on main, and advances :dev without rollback.
    const prodBuild = testWf.jobs.docker.steps.find((s) => s.name === 'Build production image')
    assert.match(String(prodBuild?.with?.labels || ''), /org\.opencontainers\.image\.revision=\$\{\{\s*steps\.build-meta\.outputs\.sha\s*\}\}/)
    assert.equal(testWf.jobs['publish-docker'], undefined, 'test.yml must not grant packages: write')
    assert.equal(testWf.on.schedule, undefined, 'the nightly trigger lives on publish-docker.yml')
    assert.deepEqual(testWf.on.push.branches, ['dev'])
    const pub = publishWf.jobs['publish-docker']
    assert.deepEqual([...pub.needs].sort(), ['test'])
    assert.equal(publishWf.jobs.test.uses, './.github/workflows/test.yml')
    assert.equal(publishWf.jobs.test.secrets?.SCAN_EXTRA_PATTERNS, '${{ secrets.SCAN_EXTRA_PATTERNS }}')
    assert.notEqual(publishWf.jobs.test.secrets, 'inherit')
    assert.match(String(pub.if || ''), /needs\.test\.result == 'success'/)
    assert.match(String(pub.if || ''), /needs\.test\.outputs\.image_uploaded == 'true'/)
    assert.doesNotMatch(String(pub.if || ''), /docker_result|result_result/)
    assert.match(String(pub.if || ''), /github\.repository == 'Fei-Craft\/DS-Bot'/)
    assert.match(String(pub.if || ''), /refs\/heads\/main/)
    assert.match(String(pub.if || ''), /github\.event_name == 'schedule'/)
    assert.equal(pub.permissions?.packages, 'write')
    assert.equal(publishWf.on.pull_request, undefined, 'fork pull requests must not be able to start the publish workflow')
    assert.deepEqual(publishWf.on.push.branches, ['main'])
    assert.deepEqual(publishWf.on.schedule, [{ cron: '0 19 * * *' }])
    const pubStep = pub.steps.find((s) => s.name === 'Publish the tested image')
    assert.equal(pubStep?.env?.GHCR_BRANCH, '${{ needs.test.outputs.image_branch }}')
    assert.equal(pubStep?.env?.GHCR_SHA, '${{ needs.test.outputs.image_sha }}')
    assert.match(String(pubStep?.run || ''), /compare\/\$GHCR_SHA\.\.\.dev/)
    assert.match(String(pubStep?.run || ''), /compare\/\$current_sha\.\.\.\$GHCR_SHA/)
    assert.equal(testWf.permissions?.contents, 'read')
    assert.equal(publishWf.permissions?.contents, 'read')
    assert.equal(testWf.jobs.docker.permissions?.attestations, undefined)
    assert.equal(testWf.jobs.docker.permissions?.['id-token'], undefined)
    assert.equal(pub.permissions?.['id-token'], 'write')
    assert.equal(pub.permissions?.attestations, 'write')
    assert.equal(pubStep?.id, 'publish')
    assert.match(String(pubStep?.run || ''), /docker inspect[\s\S]*RepoDigests[\s\S]*GITHUB_OUTPUT/u)
    const dockerAttestStep = pub.steps.find((s) => String(s.uses || '').startsWith('actions/attest-build-provenance@v'))
    assert.ok(dockerAttestStep, 'publish-docker.yml publish-docker must attest pushed GHCR images with actions/attest-build-provenance')
    assert.match(String(dockerAttestStep.if || ''), /github\.event_name == 'push'/u, 'publish-docker.yml must not attest scheduled :dev images under main OIDC subject')
    assert.match(String(dockerAttestStep.if || ''), /needs\.test\.outputs\.image_sha == github\.sha/u, 'publish-docker.yml must verify image_sha matches github.sha before attesting')
    assert.match(String(dockerAttestStep.if || ''), /steps\.publish\.outputs\.digest != ''/u, 'publish-docker.yml must require a resolved digest before attesting')
    assert.equal(dockerAttestStep.with?.['subject-name'], '${{ steps.publish.outputs.image }}')
    assert.equal(dockerAttestStep.with?.['subject-digest'], '${{ steps.publish.outputs.digest }}')
    assert.equal(dockerAttestStep.with?.['push-to-registry'], true)

    // Every job in test.yml is checked by Test result.
    const testJobs = Object.keys(testWf.jobs).filter((k) => k !== 'result')
    assert.deepEqual([...testWf.jobs.result.needs].sort(), [...testJobs].sort())

    // Every job in package.yml is checked by Package result.
    const pkgJobs = Object.keys(pkgWf.jobs).filter((k) => k !== 'result')
    assert.deepEqual([...pkgWf.jobs.result.needs].sort(), [...pkgJobs].sort())

    // Alpha release workflow contract: minimal top-level permissions, twice-daily CST schedule (10:00 & 18:30 -> 02:00 & 10:30 UTC),
    // pre-release only, never Latest, no inline ${{ }} in run:, alpha update metadata, and detached tag without pushing to dev/main.
    assert.equal(alphaWf.permissions.contents, 'read')
    assert.equal(alphaWf.jobs.publish.permissions?.contents, 'write')
    assert.equal(alphaWf.jobs.publish.permissions?.['id-token'], 'write')
    assert.equal(alphaWf.jobs.publish.permissions?.attestations, 'write')
    assert.equal(alphaWf.jobs['publish-npm'].permissions?.['id-token'], 'write')
    assert.equal(alphaWf.jobs['publish-macos-x64'].permissions?.contents, 'write')
    assert.equal(alphaWf.jobs['publish-macos-x64'].permissions?.['id-token'], 'write')
    assert.equal(alphaWf.jobs['publish-macos-x64'].permissions?.attestations, 'write')
    for (const buildJob of ['pack-plugin', 'app-windows', 'app-macos-arm64', 'app-macos-x64', 'app-linux', 'app-android']) {
      assert.equal(alphaWf.jobs[buildJob].permissions?.attestations, undefined, `alpha-release.yml ${buildJob} must not grant attestations: write`)
      assert.equal(alphaWf.jobs[buildJob].permissions?.['id-token'], undefined, `alpha-release.yml ${buildJob} must not grant id-token: write`)
    }
    const alphaPubSteps = alphaWf.jobs.publish.steps
    const alphaPubUploadIdx = alphaPubSteps.findIndex((s) => String(s.run || '').includes('release-upload.mjs'))
    const alphaPubAttestIdx = alphaPubSteps.findIndex((s) => String(s.uses || '').startsWith('actions/attest-build-provenance@v'))
    assert.ok(alphaPubAttestIdx >= 0, 'alpha-release.yml publish must attest uploaded binaries')
    assert.ok(alphaPubUploadIdx >= 0 && alphaPubUploadIdx < alphaPubAttestIdx, 'alpha-release.yml publish must attest after uploading assets')
    const alphaPubAttest = alphaPubSteps[alphaPubAttestIdx]
    assert.match(String(alphaPubAttest.if || ''), /github\.event_name != 'schedule'/u, 'alpha-release.yml publish must not attest scheduled dev_sha builds under main OIDC subject')
    assert.match(String(alphaPubAttest.if || ''), /needs\.plan\.outputs\.dev_sha == github\.sha/u, 'alpha-release.yml publish must require dev_sha == github.sha before attesting')
    assert.match(String(alphaPubAttest.with?.['subject-path'] || ''), /ds-bot-\*\.tgz/u)
    assert.match(String(alphaPubAttest.with?.['subject-path'] || ''), /DS-Bot-\*\.exe/u)
    assert.match(String(alphaPubAttest.with?.['subject-path'] || ''), /DS-Bot-\*\.apk/u)
    const alphaX64Steps = alphaWf.jobs['publish-macos-x64'].steps
    const alphaX64UploadIdx = alphaX64Steps.findIndex((s) => String(s.run || '').includes('release-upload.mjs'))
    const alphaX64AttestIdx = alphaX64Steps.findIndex((s) => String(s.uses || '').startsWith('actions/attest-build-provenance@v'))
    const alphaX64EditIdx = alphaX64Steps.findIndex((s) => String(s.run || '').includes('gh release edit "$ALPHA_TAG" --notes-file'))
    assert.ok(alphaX64AttestIdx >= 0, 'alpha-release.yml publish-macos-x64 must attest macOS x64 archive')
    assert.ok(alphaX64UploadIdx >= 0 && alphaX64UploadIdx < alphaX64AttestIdx && alphaX64AttestIdx < alphaX64EditIdx, 'alpha-release.yml publish-macos-x64 must attest after upload and before gh release edit')
    assert.match(String(alphaX64Steps[alphaX64AttestIdx].if || ''), /github\.event_name != 'schedule'/u, 'alpha-release.yml publish-macos-x64 must not attest scheduled dev_sha builds under main OIDC subject')
    assert.match(String(alphaX64Steps[alphaX64AttestIdx].if || ''), /needs\.plan\.outputs\.dev_sha == github\.sha/u, 'alpha-release.yml publish-macos-x64 must require dev_sha == github.sha before attesting')
    assert.match(String(alphaX64Steps[alphaX64AttestIdx].with?.['subject-path'] || ''), /DS-Bot-\*-mac-x64\.zip/u)
    assert.deepEqual(alphaWf.on.schedule, [{ cron: '0 2 * * *' }, { cron: '30 10 * * *' }])
    for (const [jobName, job] of Object.entries(alphaWf.jobs)) {
      for (const step of job.steps || []) {
        if (typeof step.run === 'string') {
          assert.doesNotMatch(step.run, /\$\{\{/u, `alpha-release.yml ${jobName} step "${step.name}" must pass expressions via env:, not inline in run:`)
        }
      }
    }
    const alphaAllRuns = Object.values(alphaWf.jobs).flatMap((j) => (j.steps || []).map((s) => s.run || '')).join('\n')
    assert.match(alphaAllRuns, /npm publish "\$tgz" --provenance --access public --tag alpha/u)
    assert.match(alphaAllRuns, /--prerelease/u)
    assert.match(alphaAllRuns, /--latest=false/u)
    assert.match(alphaAllRuns, /alpha\.yml/u)
    assert.match(alphaAllRuns, /alpha-linux\.yml/u)
    assert.match(alphaAllRuns, /scripts\/alpha-version\.mjs/u)
    assert.match(alphaAllRuns, /!rel\.prerelease/u, 'alpha APK reuse must only consider prior Alpha prereleases')

    // Cut release workflow contract: no shell interpolation of ${{ ... }} in run:, fail-fast without RELEASE_BOT_TOKEN on auto_publish,
    // supports fix/hot-*, optional source_ref for Alpha promotion, fetches tags --force, avoids self-lock via --ignore-pr, idempotently writes <!-- auto-fixes --> Fixes #N, polls checks before --watch.
    const cutInputs = cutReleaseWf.on.workflow_dispatch.inputs
    assert.equal(cutInputs.version.required, true)
    assert.deepEqual(cutInputs.mode.options, ['stable', 'daily', 'hotfix'])
    assert.equal(cutInputs.auto_publish.default, false)
    assert.equal(cutInputs.source_ref.required, false)
    for (const [jobName, job] of Object.entries(cutReleaseWf.jobs)) {
      for (const step of job.steps || []) {
        if (typeof step.run === 'string') {
          assert.doesNotMatch(step.run, /\$\{\{/u, `cut-release.yml ${jobName} step "${step.name}" must pass expressions via env:, not inline in run:`)
        }
      }
    }
    const cutAllRuns = Object.values(cutReleaseWf.jobs).flatMap((j) => (j.steps || []).map((s) => s.run || '')).join('\n')
    assert.match(cutAllRuns, /HAS_RELEASE_BOT_TOKEN/u)
    assert.match(cutAllRuns, /fix\/hot-\*/u)
    assert.match(cutAllRuns, /git fetch origin main dev --tags --force/u)
    assert.match(cutAllRuns, /--ignore-pr "\$existing_pr"/u)
    assert.match(cutAllRuns, /git ls-remote --exit-code --heads origin "\$TARGET_BRANCH"/u)
    assert.match(cutAllRuns, /git merge --no-edit "\$BASE_SHA"/u)
    assert.match(cutAllRuns, /Hotfix-Source:/u)
    assert.match(cutAllRuns, /Hotfix-Source-Sha:/u)
    assert.doesNotMatch(cutAllRuns, /git push[^\n]*--force/u, 'cut-release.yml must reuse existing release branch and never force-push')
    assert.match(cutAllRuns, /<!-- auto-fixes -->/u)
    assert.match(cutAllRuns, /<!-- daily-train -->/u)
    assert.match(cutAllRuns, /Daily-Release-Train: true/u)
    assert.match(cutAllRuns, /--daily-train/u)
    assert.match(cutAllRuns, /Hotfix-Release: true/u)
    assert.match(cutAllRuns, /scripts\/check-release-milestone\.mjs/u)
    assert.match(cutAllRuns, /--latest=false/u)
    assert.match(cutAllRuns, /chore\/merge-main-/u)

    // test.yml and release.yml anchor Daily-Release-Train trailer checks strictly to release: v<version>
    // commit subjects touching release metadata and keep fork PRs strictly outside daily-train opt-in.
    assert.match(milestoneRun, /--daily-train/u)
    assert.match(milestoneRun, /--format='%s%x1f%B'.*':\(top\)ds-bot\/package\.json' ':\(top\)CHANGELOG\.md' ':\(top\)ds-bot\/src\/shared\/release-notes-generated\.js'/u)
    const releaseWf = loadWorkflow('release.yml')
    const releaseValidateRuns = (releaseWf.jobs.validate.steps || []).map((s) => s.run || '').join('\n')
    assert.match(releaseValidateRuns, /<!-- daily-train -->/u)
    assert.match(releaseValidateRuns, /--format='%s%x1f%B'.*':\(top\)ds-bot\/package\.json' ':\(top\)CHANGELOG\.md' ':\(top\)ds-bot\/src\/shared\/release-notes-generated\.js'/u)
    assert.match(releaseValidateRuns, /release_range=\(HEAD\^\.\.HEAD\)/u)
    assert.match(releaseValidateRuns, /--daily-train/u)
    assert.match(cutAllRuns, /--format='%s%x1f%B' origin\/dev\.\."origin\/\$TARGET_BRANCH" -- ':\(top\)ds-bot\/package\.json' ':\(top\)CHANGELOG\.md' ':\(top\)ds-bot\/src\/shared\/release-notes-generated\.js'/u)
    assert.match(cutAllRuns, /was previously cut in daily mode/u)
    assert.match(cutAllRuns, /was previously cut in stable mode/u)

    // Execute the actual test.yml release-milestone step AND release.yml Check release Milestone step
    // (from working-directory: ds-bot) against a real temp git repo to verify:
    // (1) fork PR cannot opt into --daily-train, (2) an ordinary dev commit smuggling
    // Daily-Release-Train: true cannot downgrade a stable release, and (3) a genuine same-repo
    // `release: v*` commit touching ds-bot/package.json passes --daily-train in both test.yml and
    // release.yml (even when RELEASE_BODY omits <!-- daily-train --> and cwd is ds-bot/).
    const milestoneStep = testWf.jobs['release-milestone'].steps.find((s) => String(s.run || '').includes('check-release-milestone.mjs'))
    const releaseMilestoneStep = releaseWf.jobs.validate.steps.find((s) => String(s.run || '').includes('check-release-milestone.mjs'))
    assert.ok(milestoneStep?.run)
    assert.ok(releaseMilestoneStep?.run)
    const gateDir = mkdtempSync(join(tmpdir(), 'dsb-milestone-step-'))
    try {
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
      const g = (args) => {
        const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: gateDir, encoding: 'utf8', env: gitEnv })
        assert.equal(r.status, 0, r.stderr)
        return r.stdout.trim()
      }
      g(['init', '-b', 'main'])
      g(['config', 'user.email', 'test@example.com'])
      g(['config', 'user.name', 'Test'])
      mkdirSync(join(gateDir, 'ds-bot'), { recursive: true })
      mkdirSync(join(gateDir, 'scripts'), { recursive: true })
      writeFileSync(join(gateDir, 'ds-bot', 'package.json'), '{"version":"0.4.2"}\n')
      writeFileSync(join(gateDir, 'scripts', 'check-release-milestone.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
      g(['add', '.'])
      g(['commit', '-m', 'base'])
      const mainSha = g(['rev-parse', 'HEAD'])
      g(['update-ref', 'refs/remotes/origin/main', mainSha])

      // Ordinary dev commit smuggling trailer must NOT trigger --daily-train
      writeFileSync(join(gateDir, 'README.md'), 'hello\n')
      g(['add', '.'])
      g(['commit', '-m', 'fix: harmless change', '-m', 'Daily-Release-Train: true'])

      const runGate = (extraEnv) => {
        const res = spawnSync(BASH_EXE, ['-c', milestoneStep.run], {
          cwd: gateDir,
          encoding: 'utf8',
          env: {
            ...gitEnv,
            GITHUB_REPOSITORY: 'Fei-Craft/DS-Bot',
            PR_NUMBER: '999',
            PR_BODY: '',
            IS_FORK: 'false',
            ...extraEnv,
          },
        })
        assert.equal(res.status, 0, res.stderr)
        return JSON.parse(res.stdout.trim())
      }

      const runReleaseValidate = (extraEnv) => {
        const res = spawnSync(BASH_EXE, ['-c', releaseMilestoneStep.run], {
          cwd: join(gateDir, 'ds-bot'),
          encoding: 'utf8',
          env: {
            ...gitEnv,
            GITHUB_REPOSITORY: 'Fei-Craft/DS-Bot',
            EVENT: 'release',
            DRY_RUN: 'false',
            RELEASE_BODY: 'Manual release notes without marker',
            ...extraEnv,
          },
        })
        assert.equal(res.status, 0, res.stderr)
        return JSON.parse(res.stdout.trim())
      }

      const smuggledArgs = runGate({})
      assert.ok(!smuggledArgs.includes('--daily-train'), 'ordinary dev commit body must never trigger --daily-train')
      const smuggledReleaseArgs = runReleaseValidate({})
      assert.ok(!smuggledReleaseArgs.includes('--daily-train'), 'release.yml must ignore smuggled dev commit trailer')

      // Fork PR with marker in body must NOT trigger --daily-train
      const forkArgs = runGate({ IS_FORK: 'true', PR_BODY: '<!-- daily-train -->' })
      assert.ok(!forkArgs.includes('--daily-train'), 'fork PR must never opt into --daily-train')
      assert.ok(forkArgs.includes('--allow-missing-token'))

      // Genuine same-repo release commit touching ds-bot/package.json DOES trigger --daily-train in both workflows
      writeFileSync(join(gateDir, 'ds-bot', 'package.json'), '{"version":"0.4.3"}\n')
      g(['add', 'ds-bot/package.json'])
      g(['commit', '-m', 'release: v0.4.3', '-m', 'Daily-Release-Train: true'])
      const genuineArgs = runGate({})
      assert.ok(genuineArgs.includes('--daily-train'), 'release: v* commit with Daily-Release-Train trailer must pass --daily-train')
      const genuineReleaseArgs = runReleaseValidate({})
      assert.ok(genuineReleaseArgs.includes('--daily-train'), 'release.yml running from ds-bot/ must detect Daily-Release-Train trailer without PR body marker')

      // Non-merge stable release (squash / fast-forward) after an earlier daily release must NOT
      // inherit the historical Daily-Release-Train trailer from an ancestor commit.
      writeFileSync(join(gateDir, 'ds-bot', 'package.json'), '{"version":"0.4.4"}\n')
      g(['add', 'ds-bot/package.json'])
      g(['commit', '-m', 'release: v0.4.4'])
      const stableAfterDailyArgs = runGate({})
      assert.ok(!stableAfterDailyArgs.includes('--daily-train'), 'test.yml must anchor trailer check to current v0.4.4, not older v0.4.3')
      const stableAfterDailyReleaseArgs = runReleaseValidate({})
      assert.ok(!stableAfterDailyReleaseArgs.includes('--daily-train'), 'release.yml must not walk back into ancestors to inherit old Daily-Release-Train trailer')

      // Pre-bumped dev version: ds-bot/package.json already at 0.4.5 on dev, daily release commit
      // only touches CHANGELOG.md; both workflows still detect Daily-Release-Train: true cleanly.
      writeFileSync(join(gateDir, 'ds-bot', 'package.json'), '{"version":"0.4.5"}\n')
      g(['add', 'ds-bot/package.json'])
      g(['commit', '-m', 'chore: pre-bump 0.4.5 on dev'])
      writeFileSync(join(gateDir, 'CHANGELOG.md'), '## [0.4.5]\n- daily\n')
      g(['add', 'CHANGELOG.md'])
      g(['commit', '-m', 'release: v0.4.5', '-m', 'Daily-Release-Train: true'])
      const preBumpedGateArgs = runGate({})
      assert.ok(preBumpedGateArgs.includes('--daily-train'), 'test.yml must detect daily-train commit touching CHANGELOG.md when package.json was pre-bumped')
      const preBumpedReleaseArgs = runReleaseValidate({})
      assert.ok(preBumpedReleaseArgs.includes('--daily-train'), 'release.yml must detect daily-train commit touching CHANGELOG.md when package.json was pre-bumped')

      // Body smuggling attack: an ordinary dev commit touching ds-bot/package.json whose BODY
      // (not subject) quotes `release: v0.4.6` AND `Daily-Release-Train: true` / `Hotfix-Release: true`
      // must NEVER downgrade a stable v0.4.6 release in test.yml or release.yml (including merge PRs).
      const preSmuggleMain = g(['rev-parse', 'HEAD'])
      g(['update-ref', 'refs/remotes/origin/main', preSmuggleMain])
      g(['checkout', '-b', 'release/v0.4.6'])
      writeFileSync(join(gateDir, 'ds-bot', 'package.json'), '{"version":"0.4.6"}\n')
      g(['add', 'ds-bot/package.json'])
      g(['commit', '-m', 'chore: bump dependency before 0.4.6', '-m', 'Follow-up to:\nrelease: v0.4.6\nDaily-Release-Train: true\nHotfix-Release: true'])
      writeFileSync(join(gateDir, 'CHANGELOG.md'), '## [0.4.6]\n- stable\n')
      g(['add', 'CHANGELOG.md'])
      g(['commit', '-m', 'release: v0.4.6'])
      const bodySmuggleGateArgs = runGate({})
      assert.ok(!bodySmuggleGateArgs.includes('--daily-train'), 'test.yml must match release: v* only on commit subject, never body lines')
      g(['checkout', 'main'])
      g(['merge', '--no-ff', 'release/v0.4.6', '-m', 'Merge pull request #123 from Fei-Craft/release/v0.4.6'])
      const bodySmuggleReleaseArgs = runReleaseValidate({})
      assert.ok(!bodySmuggleReleaseArgs.includes('--daily-train'), 'release.yml must ignore Daily-Release-Train smuggled via non-release commit body')
      assert.ok(!bodySmuggleReleaseArgs.includes('--hotfix'), 'release.yml must ignore Hotfix-Release smuggled via non-release commit body')
    } finally {
      rmSync(gateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('covers every ds-bot file statically imported by mobile/src across test.yml, release.yml, and alpha-release.yml while excluding generated release-notes metadata from Android APK rebuilds', () => {
    const { runtimeDsBot, testOnlyDsBot } = discoverMobileDsBotImports()
    assert.ok(runtimeDsBot.includes('ds-bot/src/shared/inbox-text.js'), 'expected mobile/src to import inbox-text.js')
    assert.ok(runtimeDsBot.some((f) => f.startsWith('ds-bot/src/client/locales/')), 'expected transitive locale imports from i18n.js')

    const releaseText = readFileSync(join(WORKFLOWS_DIR, 'release.yml'), 'utf8')
    const alphaText = readFileSync(join(WORKFLOWS_DIR, 'alpha-release.yml'), 'utf8')
    const testText = readFileSync(join(WORKFLOWS_DIR, 'test.yml'), 'utf8')

    const extractPattern = (text, label) => {
      const m = /grep -qE '([^']*mobile\/[^']*)'/u.exec(text) || /has '([^']*mobile\/[^']*)'/u.exec(text)
      assert.ok(m, `${label}: failed to extract mobile path regex`)
      return new RegExp(m[1], 'u')
    }

    const releaseExcludeRe = /^ds-bot\/src\/shared\/release-notes(-generated\.js|\.json)$/u
    const releaseMobileRe = extractPattern(releaseText, 'release.yml')
    const alphaMobileRe = extractPattern(alphaText, 'alpha-release.yml')
    const testMobileRe = extractPattern(testText, 'test.yml')

    assert.match(releaseText, /grep -Ev '\^ds-bot\/src\/shared\/release-notes\(-generated\\\.js\|\\\.json\)\$'/u)
    assert.match(alphaText, /grep -Ev '\^ds-bot\/src\/shared\/release-notes\(-generated\\\.js\|\\\.json\)\$'/u)

    for (const file of runtimeDsBot) {
      assert.ok(testMobileRe.test(file), `test.yml mobile filter missed imported file: ${file}`)
      if (releaseExcludeRe.test(file)) continue
      assert.ok(releaseMobileRe.test(file), `release.yml android-scope filter missed imported file: ${file}`)
      assert.ok(alphaMobileRe.test(file), `alpha-release.yml android filter missed imported file: ${file}`)
    }
    for (const file of testOnlyDsBot) {
      assert.ok(testMobileRe.test(file), `test.yml mobile filter missed test-imported file: ${file}`)
    }

    // Pure release metadata edits must NOT trigger Android APK rebuilds in release.yml or alpha-release.yml.
    const metadataOnly = [
      'ds-bot/package.json',
      'app/package.json',
      'CHANGELOG.md',
      'ds-bot/src/shared/release-notes.json',
      'ds-bot/src/shared/release-notes-generated.js',
    ].filter((f) => !releaseExcludeRe.test(f))
    for (const file of metadataOnly) {
      assert.equal(releaseMobileRe.test(file), false, `release.yml must not rebuild Android APK for ${file}`)
      assert.equal(alphaMobileRe.test(file), false, `alpha-release.yml must not rebuild Android APK for ${file}`)
    }
  })

  it('executes the cut-release.yml branch-creation step verbatim in temp repos: cross-mode reuse rejected both directions, same-mode rerun allowed', () => {
    const cutReleaseWf = loadWorkflow('cut-release.yml')
    const step = cutReleaseWf.jobs['prepare-release'].steps.find((s) => String(s.name || '').startsWith('Create release branch'))
    assert.ok(step?.run, 'cut-release.yml must define the release branch creation step')

    // TARGET_TAG feeds ${TARGET_TAG//./\.} which anchors the release-commit regex; without it
    // the regex degenerates to ^release: ([[:space:]]|$), never matches, and both mode-conflict
    // guards silently turn into dead code (bash does not error on unset var substitution here).
    assert.equal(
      step.env?.TARGET_TAG,
      '${{ steps.meta.outputs.tag }}',
      'cut-release.yml branch-creation step must pass TARGET_TAG via env or the mode-consistency guards never fire',
    )

    const resolveStepEnv = (envSpec, substitutions) => {
      const resolved = {}
      for (const [key, rawValue] of Object.entries(envSpec || {})) {
        const value = String(rawValue)
        if (value.includes('${{')) {
          resolved[key] = value.replace(/\$\{\{\s*([^}]+?)\s*\}\}/gu, (full, expr) => {
            const key2 = expr.trim()
            if (!(key2 in substitutions)) throw new Error(`unresolved workflow expression: ${full}`)
            return substitutions[key2]
          })
        } else {
          resolved[key] = value
        }
      }
      return resolved
    }

    const dir = mkdtempSync(join(tmpdir(), 'dsb-cut-branch-'))
    try {
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
      const gitIn = (cwd, args) => {
        const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: gitEnv })
        assert.equal(r.status, 0, r.stderr)
        return r.stdout.trim()
      }

      // Build a bare remote with main, dev, and a release branch already carrying a
      // `release: v0.4.3` commit (either in daily or stable mode) that touches release paths.
      const makeRemote = (flavor) => {
        const remote = join(dir, `remote-${flavor}.git`)
        gitIn(dir, ['init', '--bare', '-b', 'main', remote])
        const seed = join(dir, `seed-${flavor}`)
        mkdirSync(seed)
        gitIn(seed, ['init', '-b', 'main'])
        gitIn(seed, ['config', 'user.email', 'test@example.com'])
        gitIn(seed, ['config', 'user.name', 'Test'])
        gitIn(seed, ['remote', 'add', 'origin', pathToFileURL(remote).href])
        mkdirSync(join(seed, 'ds-bot', 'src', 'shared'), { recursive: true })
        mkdirSync(join(seed, 'app'), { recursive: true })
        writeFileSync(join(seed, 'ds-bot', 'package.json'), '{"name":"ds-bot","version":"0.4.2"}\n')
        writeFileSync(join(seed, 'ds-bot', 'package-lock.json'), '{"name":"ds-bot","version":"0.4.2","packages":{"":{"version":"0.4.2"}}}\n')
        writeFileSync(join(seed, 'ds-bot', 'src', 'shared', 'release-notes-generated.js'), 'export const notes = []\n')
        writeFileSync(join(seed, 'app', 'package.json'), '{"name":"dsbot","version":"0.4.2"}\n')
        writeFileSync(join(seed, 'app', 'package-lock.json'), '{"name":"dsbot","version":"0.4.2","packages":{"":{"version":"0.4.2"}}}\n')
        writeFileSync(join(seed, 'README.md'), '# x\n')
        writeFileSync(join(seed, 'README.zh.md'), '# x\n')
        writeFileSync(join(seed, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n')
        gitIn(seed, ['add', '.'])
        gitIn(seed, ['commit', '-m', 'base'])
        gitIn(seed, ['branch', 'dev'])
        gitIn(seed, ['checkout', '-b', 'chore/release-0.4.3'])
        writeFileSync(join(seed, 'ds-bot', 'package.json'), '{"name":"ds-bot","version":"0.4.3"}\n')
        gitIn(seed, ['add', '.'])
        if (flavor === 'daily') {
          gitIn(seed, ['commit', '-m', 'release: v0.4.3', '-m', 'Daily-Release-Train: true'])
        } else {
          gitIn(seed, ['commit', '-m', 'release: v0.4.3'])
        }
        gitIn(seed, ['push', '-q', 'origin', 'main', 'dev', 'chore/release-0.4.3'])
      }

      const substitutions = {
        'steps.meta.outputs.version': '0.4.3',
        'steps.meta.outputs.tag': 'v0.4.3',
        'steps.meta.outputs.branch': 'chore/release-0.4.3',
        'steps.meta.outputs.base_ref': 'origin/dev',
      }

      const runStep = (flavor, mode) => {
        const work = join(dir, `work-${flavor}-${mode}`)
        gitIn(dir, ['clone', '-q', pathToFileURL(join(dir, `remote-${flavor}.git`)).href, work])
        const envSpec = resolveStepEnv(step.env, { ...substitutions, 'steps.meta.outputs.base_sha': gitIn(work, ['rev-parse', 'origin/dev']) })
        const r = spawnSync(BASH_EXE, ['-c', step.run], {
          cwd: work,
          encoding: 'utf8',
          timeout: 120000,
          env: {
            ...gitEnv,
            ...envSpec,
            MODE: mode,
            GITHUB_ACTOR: 'tester',
            GITHUB_REF_NAME: 'dev',
          },
        })
        return { status: r.status, out: `${r.stdout || ''}\n${r.stderr || ''}` }
      }

      for (const flavor of ['daily', 'stable']) makeRemote(flavor)

      // Cross-mode reuse must be rejected in BOTH directions.
      const stableOverDaily = runStep('daily', 'stable')
      assert.notEqual(stableOverDaily.status, 0, `stable rerun over daily branch must fail, got:\n${stableOverDaily.out}`)
      assert.match(stableOverDaily.out, /was previously cut in daily mode/u)

      const dailyOverStable = runStep('stable', 'daily')
      assert.notEqual(dailyOverStable.status, 0, `daily rerun over stable branch must fail, got:\n${dailyOverStable.out}`)
      assert.match(dailyOverStable.out, /was previously cut in stable mode/u)

      // Same-mode reruns must be allowed and complete the version bump without errors.
      for (const [flavor, mode] of [['daily', 'daily'], ['stable', 'stable']]) {
        const same = runStep(flavor, mode)
        assert.equal(same.status, 0, `${mode} rerun over ${flavor} branch must succeed, got:\n${same.out}`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('runs the cut-release Milestone gate on the final release branch HEAD (honoring pushed reverts) and guards PR body writes by head SHA (P1-3)', async () => {
    const cutReleaseWf = loadWorkflow('cut-release.yml')
    const prepareSteps = cutReleaseWf.jobs['prepare-release'].steps
    const publishSteps = cutReleaseWf.jobs['publish-release'].steps
    const branchIdx = prepareSteps.findIndex((s) => String(s.name || '').startsWith('Create release branch'))
    const milestoneIdx = prepareSteps.findIndex((s) => s.id === 'milestone')
    const prStep = publishSteps.find((s) => s.id === 'pr')
    assert.ok(branchIdx >= 0 && branchIdx < milestoneIdx, 'Milestone gate must run after the release branch HEAD is final in prepare-release')
    assert.ok(prStep?.run, 'publish-release must define the PR step')
    assert.equal(cutReleaseWf.jobs['prepare-release'].outputs?.checked_sha, '${{ steps.milestone.outputs.checked_sha }}')
    const milestoneStep = prepareSteps[milestoneIdx]
    assert.doesNotMatch(milestoneStep.run, /--head-ref "\$BASE_REF"/u)
    assert.match(milestoneStep.run, /checked_sha="\$\(git rev-parse HEAD\)"/u)
    assert.match(milestoneStep.run, /--head-ref "\$checked_sha"/u)
    assert.match(milestoneStep.run, /--mode collect --base-ref origin\/main --head-ref "\$checked_sha"/u)
    assert.match(milestoneStep.run, /echo "checked_sha=\$checked_sha" >> "\$GITHUB_OUTPUT"/u)
    assert.equal(prStep.env?.CHECKED_SHA, '${{ needs.prepare-release.outputs.checked_sha }}')
    assert.match(prStep.run, /git merge-base --is-ancestor "\$CHECKED_SHA" "\$head_sha"/u)
    assert.match(prStep.run, /git rev-list --count "\$CHECKED_SHA\.\.\$head_sha"/u)
    assert.match(prStep.run, /gh pr view "\$1" --json headRefOid --jq \.headRefOid/u)
    assert.match(prStep.run, /wait_for_pr_head "\$pr_num"\n\s*gh pr view "\$pr_num" --json body --jq \.body > "\$RUNNER_TEMP\/latest-pr-body\.md"[\s\S]*?\n\s*gh pr edit "\$pr_num" --body-file/u)
    assert.match(prStep.run, /remote_sha="\$\(git ls-remote origin "refs\/heads\/\$TARGET_BRANCH" \| cut -f1\)"[\s\S]*pr_url="\$\(gh "\$\{create_args\[@\]\}"\)"/u)

    // Execute the branch-creation and Milestone gate steps verbatim against a remote whose
    // existing release branch already carries a revert of a dev fix.
    const dir = mkdtempSync(join(tmpdir(), 'dsb-cut-gate-head-'))
    try {
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
      const gitIn = (cwd, args) => {
        const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: gitEnv })
        assert.equal(r.status, 0, r.stderr)
        return r.stdout.trim()
      }
      const remote = join(dir, 'remote.git')
      gitIn(dir, ['init', '--bare', '-b', 'main', remote])
      const seed = join(dir, 'seed')
      mkdirSync(join(seed, 'ds-bot', 'src', 'shared'), { recursive: true })
      mkdirSync(join(seed, 'app'), { recursive: true })
      gitIn(seed, ['init', '-b', 'main'])
      gitIn(seed, ['config', 'user.email', 'test@example.com'])
      gitIn(seed, ['config', 'user.name', 'Test'])
      gitIn(seed, ['remote', 'add', 'origin', pathToFileURL(remote).href])
      writeFileSync(join(seed, 'ds-bot', 'package.json'), '{"name":"ds-bot","version":"0.4.2"}\n')
      writeFileSync(join(seed, 'ds-bot', 'package-lock.json'), '{"name":"ds-bot","version":"0.4.2","packages":{"":{"version":"0.4.2"}}}\n')
      writeFileSync(join(seed, 'ds-bot', 'src', 'shared', 'release-notes-generated.js'), 'export const notes = []\n')
      writeFileSync(join(seed, 'app', 'package.json'), '{"name":"dsbot","version":"0.4.2"}\n')
      writeFileSync(join(seed, 'app', 'package-lock.json'), '{"name":"dsbot","version":"0.4.2","packages":{"":{"version":"0.4.2"}}}\n')
      writeFileSync(join(seed, 'README.md'), '# x\n')
      writeFileSync(join(seed, 'README.zh.md'), '# x\n')
      writeFileSync(join(seed, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n')
      gitIn(seed, ['add', '.'])
      gitIn(seed, ['commit', '-m', 'base'])
      gitIn(seed, ['checkout', '-b', 'dev'])
      writeFileSync(join(seed, 'fix.txt'), 'fix\n')
      gitIn(seed, ['add', '.'])
      gitIn(seed, ['commit', '-m', 'fix: milestone bug\n\nFixes #481'])
      gitIn(seed, ['checkout', '-b', 'chore/release-0.4.3'])
      writeFileSync(join(seed, 'ds-bot', 'package.json'), '{"name":"ds-bot","version":"0.4.3"}\n')
      gitIn(seed, ['add', '.'])
      gitIn(seed, ['commit', '-m', 'release: v0.4.3'])
      gitIn(seed, ['revert', '--no-edit', 'dev'])
      gitIn(seed, ['push', '-q', 'origin', 'main', 'dev', 'chore/release-0.4.3'])

      const work = join(dir, 'work')
      gitIn(dir, ['clone', '-q', pathToFileURL(remote).href, work])
      const runnerTemp = join(dir, 'runner-temp')
      const toolsDir = join(runnerTemp, 'release-tools')
      mkdirSync(toolsDir, { recursive: true })
      const argsOut = join(runnerTemp, 'gate-args.json')
      writeFileSync(
        join(toolsDir, 'check-release-milestone.mjs'),
        "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.env.GATE_ARGS_OUT, JSON.stringify(process.argv.slice(2)))\nconsole.log(JSON.stringify({ ok: true, skipped: false, message: 'stub gate', verifiedClosingIssues: [], resolvedPendingMain: [] }))\n",
      )
      const githubOutput = join(runnerTemp, 'github-output')
      writeFileSync(githubOutput, '')
      const substitutions = {
        'steps.meta.outputs.version': '0.4.3',
        'steps.meta.outputs.tag': 'v0.4.3',
        'steps.meta.outputs.branch': 'chore/release-0.4.3',
        'steps.meta.outputs.base_ref': 'origin/dev',
        'steps.meta.outputs.base_sha': gitIn(work, ['rev-parse', 'origin/dev']),
        'steps.meta.outputs.release_tools_dir': toolsDir,
      }
      const stepEnv = (step) => Object.fromEntries(Object.entries(step.env || {}).map(([key, raw]) => [
        key,
        String(raw).replace(/\$\{\{\s*([^}]+?)\s*\}\}/gu, (full, expr) => {
          if (!(expr.trim() in substitutions)) throw new Error(`unresolved workflow expression: ${full}`)
          return substitutions[expr.trim()]
        }),
      ]))
      const runStep = (step) => spawnSync(BASH_EXE, ['-c', `gh() { :; }\n${step.run}`], {
        cwd: work,
        encoding: 'utf8',
        timeout: 120000,
        env: {
          ...gitEnv,
          ...stepEnv(step),
          MODE: 'stable',
          GITHUB_ACTOR: 'tester',
          GITHUB_REF_NAME: 'dev',
          GITHUB_REPOSITORY: 'Fei-Craft/DS-Bot',
          GITHUB_OUTPUT: githubOutput,
          RUNNER_TEMP: runnerTemp,
          GATE_ARGS_OUT: argsOut,
        },
      })
      const branchRun = runStep(prepareSteps[branchIdx])
      assert.equal(branchRun.status, 0, `${branchRun.stdout}\n${branchRun.stderr}`)
      const gateRun = runStep(milestoneStep)
      assert.equal(gateRun.status, 0, `${gateRun.stdout}\n${gateRun.stderr}`)

      const releaseHead = gitIn(work, ['rev-parse', 'HEAD'])
      assert.equal(releaseHead, gitIn(work, ['rev-parse', 'origin/chore/release-0.4.3']))
      const gateArgs = JSON.parse(readFileSync(argsOut, 'utf8'))
      assert.equal(gateArgs[gateArgs.indexOf('--head-ref') + 1], releaseHead, 'gate must verify the reused release branch HEAD, not BASE_REF')
      assert.match(readFileSync(githubOutput, 'utf8'), new RegExp(`^checked_sha=${releaseHead}$`, 'mu'))

      // The verified HEAD honors the revert pushed onto the release branch; BASE_REF would not.
      const { collectClosingIssuesForRelease } = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'release-auto-fixes.mjs')).href)
      const noApi = async () => { throw new Error('no API call expected') }
      const atHead = await collectClosingIssuesForRelease({ baseRef: 'origin/main', headRef: releaseHead, cwd: work, token: 'fake-token', fetchImpl: noApi })
      const atBase = await collectClosingIssuesForRelease({ baseRef: 'origin/main', headRef: 'origin/dev', cwd: work, token: 'fake-token', fetchImpl: noApi })
      assert.deepEqual(atHead.issues, [])
      assert.deepEqual(atBase.issues, [481])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('extracts full CHANGELOG.md release notes across blank lines in cut-release.yml', () => {
    const changelog = readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8')
    const lines = changelog.split(/\r?\n/u)
    const version = '0.4.1'
    const startRe = new RegExp(`^## \\[${version.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\](?:\\s|$)`, 'u')
    const startIdx = lines.findIndex((line) => startRe.test(line))
    assert.notEqual(startIdx, -1)
    const collected = []
    for (let i = startIdx + 1; i < lines.length; i += 1) {
      if (lines[i].startsWith('## [')) break
      collected.push(lines[i])
    }
    const body = collected.join('\n').trim()
    assert.match(body, /^### Changed/u)
    assert.match(body, /### Fixed/u)
    assert.doesNotMatch(body, /^## \[0\.4\.0\]/mu)
  })

  it('keeps everyday ds-bot host PRs to dev on the fast Linux-only gate (no Windows, Playwright, Docker, or packaging)', () => {
    const fast = runClassifier('test.yml', ['ds-bot/src/host/turns.js'])
    const heavy = runClassifier('package.yml', ['ds-bot/src/host/turns.js'])

    assert.equal(fast.checkout_ref, '')
    assert.equal(heavy.checkout_ref, '')
    assert.equal(fast.ds_bot, 'true')
    assert.equal(fast.ds_bot_browser, 'false')
    assert.equal(fast.ds_bot_win, 'false')
    assert.equal(fast.node26, 'false')
    assert.equal(fast.app_unit, 'true')
    assert.equal(fast.app_unit_win, 'false')
    assert.equal(fast.mobile_android_native, 'false')
    assert.equal(fast.docker, 'false')
    assert.equal(heavy.app_package_full, 'false')
    assert.equal(heavy.app_package_macos_x64, 'false')
    assert.equal(heavy.app_package_linux, 'false')
    assert.equal(heavy.mobile_ios, 'false')
    assert.equal(heavy.mobile_android, 'false')
  })

  it('runs parallel Playwright browser tests on client, browser-host, harness-resolve, and html-preview PRs to dev', () => {
    for (const file of [
      'ds-bot/src/client/themes.js',
      'ds-bot/src/host/browser/gate.js',
      'ds-bot/test/harness-resolve.mjs',
      'app/ui/src/html-preview.js',
    ]) {
      const fast = runClassifier('test.yml', [file])
      assert.equal(fast.ds_bot_browser, 'true', `${file} must trigger ds_bot_browser`)
      assert.equal(fast.ds_bot_win, 'false', `${file} must not trigger Windows tests on PR to dev`)
    }
  })

  it('keeps everyday app, mobile, and updater PRs to dev off heavy packaging and Windows runners', () => {
    for (const file of [
      'mobile/src/components/LiveMark.tsx',
      'mobile/app.json',
      'app/ui/src/App.jsx',
      'app/src/updates.mjs',
      'app/electron-builder.yml',
      'ds-bot/package.json',
    ]) {
      const fast = runClassifier('test.yml', [file])
      const heavy = runClassifier('package.yml', [file])
      assert.equal(fast.ds_bot_win, 'false', `${file} must defer ds_bot_win to Nightly`)
      assert.equal(fast.app_unit_win, 'false', `${file} must defer app_unit_win to Nightly`)
      assert.equal(fast.docker, 'false', `${file} must defer docker to Nightly`)
      assert.equal(heavy.app_package_full, 'false', `${file} must defer 4-OS packaging to Nightly`)
      assert.equal(heavy.app_package_macos_x64, 'false', `${file} must not queue macos-26-intel`)
      assert.equal(heavy.app_package_linux, 'false', `${file} must defer Linux packaging to Nightly`)
      assert.equal(heavy.app_update, 'false', `${file} must defer updater double-build to Nightly`)
      assert.equal(heavy.mobile_ios, 'false', `${file} must defer iOS native build to Nightly`)
      assert.equal(heavy.mobile_android, 'false', `${file} must defer Android native build to Nightly`)
    }
  })

  it('still verifies docker changes directly on PRs to dev', () => {
    const fast = runClassifier('test.yml', ['docker/Dockerfile'])
    assert.equal(fast.docker, 'true')
    assert.equal(fast.ds_bot_win, 'false')
  })

  it('wires cloud-auth changes to cloud_auth, ds_bot, and mobile without triggering Windows runners', () => {
    const fast = runClassifier('test.yml', ['cloud-auth/src/index.js'])
    assert.equal(fast.cloud_auth, 'true')
    assert.equal(fast.ds_bot, 'true')
    assert.equal(fast.mobile, 'true')
    assert.equal(fast.ds_bot_win, 'false')
    assert.equal(fast.docker, 'false')
    assert.equal(fast.telemetry, 'false')

    const sharedStage = runClassifier('test.yml', ['ds-bot/src/shared/oauth-stage.js'])
    assert.equal(sharedStage.cloud_auth, 'true')
    assert.equal(sharedStage.ds_bot, 'true')
    assert.equal(sharedStage.ds_bot_win, 'false')
  })

  it('wires telemetry and host allowlist changes to telemetry without triggering unrelated runners', () => {
    const workerOnly = runClassifier('test.yml', ['telemetry/src/validate.js'])
    assert.equal(workerOnly.telemetry, 'true')
    assert.equal(workerOnly.ds_bot, 'false')
    assert.equal(workerOnly.ds_bot_win, 'false')
    assert.equal(workerOnly.mobile, 'false')
    assert.equal(workerOnly.cloud_auth, 'false')
    assert.equal(workerOnly.docker, 'false')

    for (const file of ['ds-bot/src/host/telemetry.js', 'ds-bot/src/host/provider-presets.js']) {
      const hostAllowlist = runClassifier('test.yml', [file])
      assert.equal(hostAllowlist.telemetry, 'true', `${file} must trigger telemetry`)
      assert.equal(hostAllowlist.ds_bot, 'true', `${file} must trigger ds_bot`)
      assert.equal(hostAllowlist.ds_bot_win, 'false', `${file} must not trigger Windows tests on PR to dev`)
    }

    for (const file of [
      'README.md',
      'ds-bot/src/host/telemetry-other.js',
      'ds-bot/src/host/telemetry.js.bak',
      'ds-bot/src/host/provider-presets-extra.js',
      'telemetry-other/src/validate.js',
    ]) {
      const unrelated = runClassifier('test.yml', [file])
      assert.equal(unrelated.telemetry, 'false', `${file} must not trigger telemetry`)
    }
  })

  it('runs workflow contract tests in test.yml when workflows or tested root scripts change', () => {
    const testDir = join(PLUGIN_ROOT, 'test')
    const testedRootScripts = new Set()
    for (const entry of readdirSync(testDir)) {
      if (!entry.endsWith('.test.js') || entry === 'ci-workflows.test.js') continue
      const src = readFileSync(join(testDir, entry), 'utf8')
      for (const match of src.matchAll(/\.\.\/\.\.\/scripts\/([a-z0-9-]+)\.mjs|join\([^)]*?(?:REPO_ROOT|REPO|repoRoot|ROOT)[^)]*?,\s*['"]scripts['"]\s*,\s*['"]([a-z0-9-]+)\.mjs['"]|join\([^)]*?(?:REPO_ROOT|REPO|repoRoot|ROOT)[^)]*?,\s*['"]scripts\/([a-z0-9-]+)\.mjs['"]/gu)) {
        const scriptName = match[1] || match[2] || match[3]
        const scriptRel = `scripts/${scriptName}.mjs`
        if (existsSync(join(REPO_ROOT, scriptRel))) testedRootScripts.add(scriptRel)
      }
    }
    assert.ok(testedRootScripts.has('scripts/scan.mjs'), 'expected ds-bot/test to cover scripts/scan.mjs')

    for (const file of new Set([
      '.github/workflows/package.yml',
      '.github/workflows/full-package.yml',
      '.github/workflows/pr-triage-labels.yml',
      '.github/workflows/pr-merge-guard.yml',
      '.github/workflows/release.yml',
      '.github/workflows/alpha-release.yml',
      '.github/workflows/cut-release.yml',
      '.github/workflows/run-draft.yml',
      '.github/workflows/publish-docker.yml',
      '.github/workflows/release-auto-fixes.yml',
      '.github/workflows/issue-housekeeping.yml',
      '.agents/skills/issue-triage/scripts/snapshot.mjs',
      'app/package.json',
      'scripts/scan.mjs',
      'scripts/run-node-tests.mjs',
      ...[...testedRootScripts].sort(),
    ])) {
      const fast = runClassifier('test.yml', [file])
      assert.equal(fast.ds_bot, 'true', `${file} must run ds_bot tests in test.yml`)
    }

    const runnerOnly = runClassifier('test.yml', ['scripts/run-node-tests.mjs'])
    assert.equal(runnerOnly.ds_bot, 'true', 'scripts/run-node-tests.mjs must trigger ds_bot in test.yml')
    assert.equal(runnerOnly.app_unit, 'true', 'scripts/run-node-tests.mjs must trigger app_unit in test.yml')
  })

  it('runs style-debt and all app-reading ds-bot tests in the app job cross-package guard step', () => {
    const workflow = loadWorkflow('test.yml')
    const guardStep = workflow.jobs.app.steps.find(
      (step) => step.name === 'Run desktop hook lint and cross-package guards',
    )
    assert.ok(guardStep?.run, 'test.yml app job must define the cross-package guard step')
    assert.ok(
      guardStep.run.includes('--test-timeout=120000'),
      'app cross-package guard step should align --test-timeout=120000 with the main ds-bot test job',
    )

    const listedTests = new Set([...guardStep.run.matchAll(/\b(test\/[a-z0-9-]+\.test\.js)\b/gu)].map((m) => m[1]))
    assert.ok(listedTests.has('test/style-debt.test.js'), 'app cross-package guard must run test/style-debt.test.js')
    for (const rel of listedTests) {
      assert.ok(existsSync(join(PLUGIN_ROOT, rel)), `listed app cross-package guard test does not exist: ${rel}`)
    }

    // Both ui-architecture-guard.test.js and composer-slot-guard.test.js run directly in the
    // app cross-package guard step so lowered-debt drift (`more < 0`) and composer-slot rules
    // cannot be bypassed on app/-only PRs even if app/test/composer-slot-guard.test.mjs changes.
    assert.ok(
      listedTests.has('test/ui-architecture-guard.test.js'),
      'app cross-package guard must run test/ui-architecture-guard.test.js for lowered-debt drift parity',
    )
    assert.ok(
      listedTests.has('test/composer-slot-guard.test.js'),
      'app cross-package guard must run test/composer-slot-guard.test.js directly',
    )
    // ci-workflows.test.js reads app/package.json, so app/package.json edits must trigger ds_bot=true.
    assert.equal(
      runClassifier('test.yml', ['app/package.json']).ds_bot,
      'true',
      'app/package.json must trigger ds_bot=true so ci-workflows.test.js runs pre-merge',
    )

    const coveredElsewhere = new Set([
      'ci-workflows.test.js',
    ])
    // Tests (or their imported scripts) that only pass app/ path strings as synthetic fixtures or use
    // app/package.json solely as a fallback createRequire anchor (into-transcript.test.js, host-cycles.mjs).
    const fixtureOnlyAppMentions = new Set([
      'host-cycles.test.js',
      'into-transcript.test.js',
      'release-milestone.test.js',
      'start-script.test.js',
      'test-changed.test.js',
    ])
    const resolveLocalModule = (fromFile, spec) => {
      if (!spec.startsWith('.')) return null
      const base = resolve(dirname(fromFile), spec)
      for (const candidate of [
        base,
        `${base}.js`,
        `${base}.mjs`,
        `${base}.cjs`,
        join(base, 'index.js'),
        join(base, 'index.mjs'),
      ]) {
        try {
          if (statSync(candidate).isFile()) return candidate
        } catch {}
      }
      return null
    }
    const inspectionCache = new Map()
    const inspectModuleForAppReads = (filePath) => {
      const cached = inspectionCache.get(filePath)
      if (cached) return cached
      const src = readFileSync(filePath, 'utf8')
      const hasExistingAppLiteral = [
        ...src.matchAll(/['"]((?:\.\.\/)*app\/(?:(?:src|ui|engine|test|scripts)\/[^'"\s$]+|package\.json|electron-builder\.yml))['"]/gu),
      ].some((match) => existsSync(join(REPO_ROOT, match[1].replace(/^(?:\.\.\/)+/u, ''))))
      let readsApp =
        hasExistingAppLiteral ||
        /['"]\.\.\/(?:\.\.\/)?app\/(?!node_modules\/)/u.test(src) ||
        /join\([^)]*?,\s*['"]app['"]\s*,\s*['"](?:src|ui|engine|test|scripts)['"]/u.test(src) ||
        /join\([^)]*?(?:REPO_ROOT|REPO|repoRoot|ROOT)[^)]*?,\s*['"]app['"]\s*,\s*['"](?:package\.json|electron-builder\.yml)['"]/u.test(src) ||
        /join\([^)]*?,\s*['"]app\/(?:(?:src|ui|engine|test|scripts)\/|package\.json|electron-builder\.yml)/u.test(src)
      const localHelperDeps = []
      for (const spec of extractImportSpecifiers(src)) {
        const resolved = resolveLocalModule(filePath, spec)
        if (!resolved) continue
        const rel = relative(REPO_ROOT, resolved).split('\\').join('/')
        if (rel.startsWith('app/') && !rel.startsWith('app/node_modules/')) {
          readsApp = true
        } else if (rel.startsWith('ds-bot/test/') || rel.startsWith('ds-bot/scripts/')) {
          localHelperDeps.push(resolved)
        }
      }
      const info = { readsApp, localHelperDeps }
      inspectionCache.set(filePath, info)
      return info
    }
    const testReadsAppSource = (startFile) => {
      const visited = new Set()
      const queue = [startFile]
      while (queue.length > 0) {
        const current = queue.shift()
        if (visited.has(current)) continue
        visited.add(current)
        const info = inspectModuleForAppReads(current)
        if (info.readsApp) return true
        for (const dep of info.localHelperDeps) {
          if (!visited.has(dep)) queue.push(dep)
        }
      }
      return false
    }

    const testDir = join(PLUGIN_ROOT, 'test')
    const expectedAppTests = new Set()
    for (const entry of readdirSync(testDir).sort()) {
      if (!entry.endsWith('.test.js') || coveredElsewhere.has(entry) || fixtureOnlyAppMentions.has(entry)) continue
      if (testReadsAppSource(join(testDir, entry))) expectedAppTests.add(`test/${entry}`)
    }
    assert.ok(
      expectedAppTests.has('test/style-debt.test.js'),
      'contract detector must discover indirect app/ reads via ds-bot/scripts/style-debt.mjs',
    )
    assert.ok(
      expectedAppTests.has('test/composer-slot-guard.test.js'),
      'contract detector must discover indirect app/ reads via ds-bot/scripts/composer-slot-guard.mjs',
    )
    assert.ok(
      expectedAppTests.has('test/overlay-attachment-overflow.test.js'),
      'contract detector must recognize join(ROOT, \'app/...\') references',
    )
    assert.ok(
      expectedAppTests.has('test/settings-search.test.js'),
      'contract detector must recognize split join(REPO_ROOT, rel) app/ literals',
    )

    const missing = [...expectedAppTests].filter((rel) => !listedTests.has(rel)).sort()
    assert.deepEqual(
      missing,
      [],
      `app job cross-package guard in .github/workflows/test.yml is missing app-reading ds-bot tests: ${missing.join(', ')}`,
    )
  })

  it('runs full matrix and pins checkout_ref on release PRs to main (without macos-26-intel), workflow edits, ci/full-package label, and daily dev Nightly', () => {
    for (const [files, overrides, expectPinnedSha, expectReleasePr] of [
      [['README.md'], { BASE_REF: 'main', HEAD_REF: 'chore/release-0.4.2' }, false, true],
      [['README.md'], { EVENT: 'schedule', REF: 'refs/heads/main', BASE_REF: '' }, true, false],
      [['README.md'], { EVENT: 'workflow_dispatch', REF: 'refs/heads/dev', BASE_REF: '' }, true, false],
      [['.github/workflows/test.yml'], {}, false, false],
    ]) {
      const fast = runClassifier('test.yml', files, overrides)
      assert.equal(fast.checkout_ref, expectPinnedSha ? fast._headSha : '')
      assert.equal(fast.full, 'true')
      assert.equal(fast.release_pr, expectReleasePr ? 'true' : 'false')
      assert.equal(fast.ds_bot, 'true')
      assert.equal(fast.ds_bot_browser, 'true')
      assert.equal(fast.ds_bot_win, 'true')
      assert.equal(fast.node26, 'true')
      assert.equal(fast.app_unit, 'true')
      assert.equal(fast.app_unit_win, 'true')
      assert.equal(fast.mobile, 'true')
      assert.equal(fast.mobile_android_native, 'true')
      assert.equal(fast.link, 'true')
      assert.equal(fast.cloud_auth, 'true')
      assert.equal(fast.telemetry, 'true')
      assert.equal(fast.docker, 'true')
    }

    for (const [files, overrides, expectPinnedSha, expectMacX64] of [
      [['README.md'], { BASE_REF: 'main', HEAD_REF: 'chore/release-0.4.2' }, false, false],
      [['README.md'], { PR_FULL_PACKAGE: 'true' }, false, true],
      [['README.md'], { EVENT: 'schedule', REF: 'refs/heads/main', BASE_REF: '' }, true, true],
      [['README.md'], { EVENT: 'workflow_dispatch', REF: 'refs/heads/dev', BASE_REF: '' }, true, true],
      [['.github/workflows/package.yml'], {}, false, false],
      [['.github/workflows/full-package.yml'], {}, false, false],
      [['.github/workflows/release.yml'], {}, false, false],
    ]) {
      const heavy = runClassifier('package.yml', files, overrides)
      assert.equal(heavy.checkout_ref, expectPinnedSha ? heavy._headSha : '')
      assert.equal(heavy.full, 'true')
      assert.equal(heavy.app_package_full, 'true')
      assert.equal(heavy.app_package_macos_x64, expectMacX64 ? 'true' : 'false')
      assert.equal(heavy.app_package_linux, 'true')
      assert.equal(heavy.app_update, 'true')
      assert.equal(heavy.mobile_ios, 'true')
      assert.equal(heavy.mobile_android, 'true')
    }
  })

  it('uses hotfix fast-lane on BASE_REF=main for same-repo hotfix/*, fix/hot-*, or release/hotfix PRs (ignoring version-only lockfile bumps) while blocking fork branch-name spoofing', () => {
    const basePkg = JSON.stringify({ name: 'ds-bot', version: '0.4.1', dependencies: { ws: '8.18.3' } }, null, 2)
    const bumpedPkg = JSON.stringify({ name: 'ds-bot', version: '0.4.2', dependencies: { ws: '8.18.3' } }, null, 2)
    const baseAppPkg = JSON.stringify({ name: 'dsbot', version: '0.4.1' }, null, 2)
    const bumpedAppPkg = JSON.stringify({ name: 'dsbot', version: '0.4.2' }, null, 2)
    const baseAppLock = JSON.stringify({
      name: 'dsbot',
      version: '0.4.1',
      packages: { '': { version: '0.4.1' }, 'node_modules/ds-bot': { version: '0.4.1', resolved: 'file:../ds-bot' } },
    }, null, 2)
    const bumpedAppLock = JSON.stringify({
      name: 'dsbot',
      version: '0.4.2',
      packages: { '': { version: '0.4.2' }, 'node_modules/ds-bot': { version: '0.4.2', resolved: 'file:../ds-bot' } },
    }, null, 2)

    for (const overrides of [
      { BASE_REF: 'main', HEAD_REF: 'hotfix/0.4.2-mail-toggle', IS_SAME_REPO: 'true' },
      { BASE_REF: 'main', HEAD_REF: 'fix/hot-mail-toggle', IS_SAME_REPO: 'true' },
      { BASE_REF: 'main', HEAD_REF: 'fix/urgent-patch', IS_SAME_REPO: 'false', PR_HOTFIX: 'true' },
    ]) {
      const pkgHotfix = runClassifier(
        'package.yml',
        ['ds-bot/src/host/tools.js', 'app/ui/src/session-chat.js', 'ds-bot/package.json', 'app/package.json', 'app/package-lock.json'],
        overrides,
        {
          baseFiles: { 'ds-bot/package.json': basePkg, 'app/package.json': baseAppPkg, 'app/package-lock.json': baseAppLock },
          headContents: { 'ds-bot/package.json': bumpedPkg, 'app/package.json': bumpedAppPkg, 'app/package-lock.json': bumpedAppLock },
        },
      )
      assert.equal(pkgHotfix.hotfix, 'true')
      assert.equal(pkgHotfix.full, 'false')
      assert.equal(pkgHotfix.mobile_ios, 'false')
      assert.equal(pkgHotfix.mobile_android, 'false')
      assert.equal(pkgHotfix.app_package_full, 'false')
      assert.equal(pkgHotfix.app_package_macos_x64, 'false')
      assert.equal(pkgHotfix.app_package_linux, 'true')

      const testHotfix = runClassifier('test.yml', ['ds-bot/src/host/tools.js'], overrides)
      assert.equal(testHotfix.hotfix, 'true')
      assert.equal(testHotfix.release_pr, 'false')
      assert.equal(testHotfix.full, 'false')
      assert.equal(testHotfix.ds_bot, 'true')
      assert.equal(testHotfix.ds_bot_win, 'true', 'hotfix PR to main changing ds-bot must run 4-shard Windows unit tests')
      assert.equal(testHotfix.app_unit, 'true')
      assert.equal(testHotfix.app_unit_win, 'true', 'hotfix PR to main changing app/ds-bot must run Windows desktop unit tests')

      const winHotfix = runClassifier('test.yml', ['start.ps1'], overrides)
      assert.equal(winHotfix.hotfix, 'true')
      assert.equal(winHotfix.ds_bot, 'true')
      assert.equal(winHotfix.ds_bot_win, 'true', 'Windows-specific hotfix (start.ps1) must run Windows unit tests')
      assert.equal(winHotfix.app_unit_win, 'false')

      // The source launcher wrappers and its Node script run the ds-bot suite (start-script.test.js).
      for (const file of ['scripts/start.mjs', 'start.cmd', 'start.sh', 'start.command']) {
        const launcherHotfix = runClassifier('test.yml', [file], overrides)
        assert.equal(launcherHotfix.hotfix, 'true')
        assert.equal(launcherHotfix.ds_bot, 'true', `${file} must run ds_bot tests in test.yml`)
        assert.equal(launcherHotfix.ds_bot_win, 'true', `${file} must run Windows unit tests on a hotfix to main`)
        assert.equal(launcherHotfix.app_unit_win, 'false', `${file} must not run Windows desktop unit tests`)
      }
    }

    // A fork PR named hotfix/* without maintainer release/hotfix label must NOT bypass full checks.
    const forkSpoofPkg = runClassifier('package.yml', ['ds-bot/src/host/tools.js'], {
      BASE_REF: 'main',
      HEAD_REF: 'hotfix/spoofed',
      IS_SAME_REPO: 'false',
      PR_HOTFIX: 'false',
    })
    assert.equal(forkSpoofPkg.hotfix, 'false')
    assert.equal(forkSpoofPkg.full, 'true')

    const forkSpoofTest = runClassifier('test.yml', ['ds-bot/src/host/tools.js'], {
      BASE_REF: 'main',
      HEAD_REF: 'hotfix/spoofed',
      IS_SAME_REPO: 'false',
      PR_HOTFIX: 'false',
    })
    assert.equal(forkSpoofTest.hotfix, 'false')
    assert.equal(forkSpoofTest.release_pr, 'true')
    assert.equal(forkSpoofTest.full, 'true')

    // A hotfix that genuinely changes mobile native config or adds a dependency still triggers native/full packaging.
    const depChangePkg = JSON.stringify({ name: 'ds-bot', version: '0.4.2', dependencies: { ws: '8.18.4' } }, null, 2)
    const depHotfix = runClassifier(
      'package.yml',
      ['ds-bot/package.json', 'mobile/app.json'],
      { BASE_REF: 'main', HEAD_REF: 'hotfix/0.4.2-native', IS_SAME_REPO: 'true' },
      {
        baseFiles: { 'ds-bot/package.json': basePkg },
        headContents: { 'ds-bot/package.json': depChangePkg },
      },
    )
    assert.equal(depHotfix.hotfix, 'true')
    assert.equal(depHotfix.app_package_full, 'true')
    assert.equal(depHotfix.mobile_ios, 'true')
    assert.equal(depHotfix.mobile_android, 'true')

    // Hotfix PRs touching Electron main-process/host runtime or sandbox/code-mode/browser host
    // modules must trigger full 4-OS desktop packaging, while everyday dev PRs keep it deferred.
    for (const file of [
      'app/src/main.mjs',
      'app/src/host.mjs',
      'app/src/host-process.mjs',
      'app/src/bot-views.mjs',
      'app/src/proxy-bridge.mjs',
      'ds-bot/src/host/sandbox-permission.js',
      'ds-bot/src/host/code-mode/index.js',
      'ds-bot/src/host/browser/gate.js',
    ]) {
      const hotfixRes = runClassifier('package.yml', [file], {
        BASE_REF: 'main',
        HEAD_REF: 'hotfix/0.5.0-runtime',
        IS_SAME_REPO: 'true',
      })
      assert.equal(hotfixRes.hotfix, 'true', `${file} hotfix classification`)
      assert.equal(hotfixRes.app_package_full, 'true', `${file} must trigger app_package_full on hotfix to main`)
      assert.equal(hotfixRes.app_package_macos_x64, 'false', `${file} hotfix must still skip macos-26-intel`)

      const devRes = runClassifier('package.yml', [file])
      assert.equal(devRes.app_package_full, 'false', `${file} must stay deferred on everyday dev PRs`)
    }
  })

  it('keeps push to dev Linux-only and fast, falls back to full when BEFORE is missing or test.yml changes, and keeps push to main off Windows/macOS runners', () => {
    const devTestPush = runClassifier('test.yml', ['ds-bot/index.js', 'docker/Dockerfile'], {
      EVENT: 'push',
      REF: 'refs/heads/dev',
      BASE_REF: '',
    })
    assert.equal(devTestPush.checkout_ref, '')
    assert.equal(devTestPush.ds_bot, 'true')
    assert.equal(devTestPush.app_unit, 'true')
    assert.equal(devTestPush.ds_bot_win, 'false')
    assert.equal(devTestPush.win_harness_warm, 'false')
    assert.equal(devTestPush.app_unit_win, 'false')
    assert.equal(devTestPush.node26, 'false')
    assert.equal(devTestPush.docker, 'false')

    for (const file of ['ds-bot/dev/harness/package.json', 'ds-bot/dev/harness/package-lock.json']) {
      const mainHarnessPush = runClassifier('test.yml', [file], {
        EVENT: 'push',
        REF: 'refs/heads/main',
        BASE_REF: '',
      })
      assert.equal(mainHarnessPush.ds_bot_win, 'false', `refs/heads/main push changing ${file} must keep test-windows off`)
      assert.equal(mainHarnessPush.win_harness_warm, 'true', `refs/heads/main push changing ${file} must warm main-scope Windows harness cache`)

      // push:dev stays restore-only; schedule owns single-scope dev-* Windows harness warming in refs/heads/main.
      const devHarnessPush = runClassifier('test.yml', [file], {
        EVENT: 'push',
        REF: 'refs/heads/dev',
        BASE_REF: '',
      })
      assert.equal(devHarnessPush.ds_bot_win, 'false', `refs/heads/dev push changing ${file} must keep test-windows off`)
      assert.equal(devHarnessPush.win_harness_warm, 'false', `refs/heads/dev push changing ${file} must not warm duplicate refs/heads/dev harness cache`)
    }

    const harnessPr = runClassifier('test.yml', ['ds-bot/dev/harness/package-lock.json'])
    assert.equal(harnessPr.win_harness_warm, 'false', 'pull_request must never run warm-windows-harness')

    const devPushZeroBefore = runClassifier('test.yml', ['ds-bot/index.js'], {
      EVENT: 'push',
      REF: 'refs/heads/dev',
      BASE_REF: '',
      BEFORE: '0000000000000000000000000000000000000000',
    })
    assert.equal(devPushZeroBefore.full, 'true')
    assert.equal(devPushZeroBefore.win_harness_warm, 'false')

    const devPushWorkflowEdit = runClassifier('test.yml', ['.github/workflows/test.yml'], {
      EVENT: 'push',
      REF: 'refs/heads/dev',
      BASE_REF: '',
    })
    assert.equal(devPushWorkflowEdit.full, 'true')

    const mainTestPush = runClassifier('test.yml', ['ds-bot/index.js'], {
      EVENT: 'push',
      REF: 'refs/heads/main',
      BASE_REF: '',
    })
    assert.equal(mainTestPush.ds_bot, 'true')
    assert.equal(mainTestPush.ds_bot_browser, 'true')
    assert.equal(mainTestPush.ds_bot_win, 'false')
    assert.equal(mainTestPush.win_harness_warm, 'false')
    assert.equal(mainTestPush.app_unit_win, 'false')
    assert.equal(mainTestPush.telemetry, 'true')
    assert.equal(mainTestPush.mobile_android_native, 'true')
    assert.equal(mainTestPush.docker, 'true')

    const mainPkgPush = runClassifier('package.yml', ['ds-bot/index.js'], {
      EVENT: 'push',
      REF: 'refs/heads/main',
      BASE_REF: '',
    })
    assert.equal(mainPkgPush.app_package_full, 'false')
    assert.equal(mainPkgPush.app_package_macos_x64, 'false')
    assert.equal(mainPkgPush.app_package_linux, 'true')
    assert.equal(mainPkgPush.mobile_ios, 'false')
    assert.equal(mainPkgPush.mobile_android, 'false')
  })

  it('runs mobile-android-native on Android native PRs and skips it on pure JS mobile or non-Android PRs', () => {
    for (const file of [
      'mobile/plugins/android-native/DsBotRelaySockets.kt',
      'mobile/plugins/android-native-test/DsBotRelaySocketsTest.kt',
      'mobile/plugins/android-native.js',
      'mobile/plugins/android-release-signing.js',
      'mobile/assets/icon.png',
      'mobile/app.json',
      'mobile/app.config.js',
      'mobile/package.json',
      'mobile/package-lock.json',
      'link/package-lock.json',
      'ds-bot/package.json',
    ]) {
      const fast = runClassifier('test.yml', [file])
      assert.equal(fast.mobile_android_native, 'true', `${file} must trigger mobile_android_native`)
    }

    for (const file of [
      'mobile/src/components/LiveMark.tsx',
      'mobile/plugins/ios-live-activity.js',
      'mobile/plugins/ios-native/DsBotLiveActivityModule.swift',
      'link/relay.js',
      'ds-bot/src/host/turns.js',
      'app/ui/src/App.jsx',
      'README.md',
    ]) {
      const fast = runClassifier('test.yml', [file])
      assert.equal(fast.mobile_android_native, 'false', `${file} must not trigger mobile_android_native`)
    }
  })

  it('enforces release-auto-fixes.yml and issue-housekeeping.yml security and wiring contracts', () => {
    const autoFixesWf = loadWorkflow('release-auto-fixes.yml')
    const housekeepingWf = loadWorkflow('issue-housekeeping.yml')
    const cutReleaseWf = loadWorkflow('cut-release.yml')

    for (const [name, wf] of [
      ['release-auto-fixes.yml', autoFixesWf],
      ['issue-housekeeping.yml', housekeepingWf],
    ]) {
      assert.deepEqual(wf.permissions, { contents: 'read' }, `${name} must declare minimal top-level contents:read`)
      for (const [jobName, job] of Object.entries(wf.jobs)) {
        for (const step of job.steps || []) {
          if (typeof step.run === 'string') {
            assert.doesNotMatch(step.run, /\$\{\{/u, `${name} ${jobName} step "${step.name}" must pass expressions via env:, not inline in run:`)
          }
        }
      }
    }

    assert.match(String(autoFixesWf.jobs['reconcile-pr'].if || ''), /head\.repo\.full_name == github\.repository/u)
    assert.equal(autoFixesWf.jobs['reconcile-pr'].permissions?.['pull-requests'], 'write')
    assert.match(String(autoFixesWf.jobs['close-on-main'].if || ''), /refs\/heads\/main/u)
    assert.match(String(autoFixesWf.jobs['close-on-main'].if || ''), /Fei-Craft\/DS-Bot/u)
    assert.match(String(autoFixesWf.jobs['close-on-main'].if || ''), /github\.event\.forced != true/u)
    assert.equal(autoFixesWf.jobs['close-on-main'].permissions?.issues, 'write')
    assert.ok(!autoFixesWf.on.pull_request.types.includes('edited'), 'reconcile-pr must not trigger on edited to avoid edit loops')
    const reconcileRun = (autoFixesWf.jobs['reconcile-pr'].steps || []).map((s) => s.run || '').join('\n')
    assert.match(reconcileRun, /--milestone-body-file "\$RUNNER_TEMP\/pr-body-snapshot\.md"/u, 'reconcile-pr must re-verify milestone-fixes issues at the current head')
    assert.match(reconcileRun, /--milestone-issues "\$milestone_verified"/u, 'reconcile-pr must prune stale milestone-fixes entries')
    assert.match(reconcileRun, /--milestone-baseline-file "\$RUNNER_TEMP\/pr-body-snapshot\.md"/u, 'reconcile-pr must detect milestone-fixes entries added after the snapshot')
    assert.match(reconcileRun, /--collect-file "\$RUNNER_TEMP\/collect\.json"/u, 'reconcile-pr must verify concurrent milestone-fixes additions with the collected evidence')
    assert.equal(autoFixesWf.jobs['reconcile-pr'].permissions?.issues, 'read')
    const closeMainRun = (autoFixesWf.jobs['close-on-main'].steps || []).map((s) => s.run || '').join('\n')
    assert.match(closeMainRun, /git merge-base --is-ancestor "\$BEFORE_SHA" "\$AFTER_SHA"/u)
    // P1-2: keep the original before SHA as base and re-verify against the latest main tip before writes.
    assert.match(closeMainRun, /--base-ref "\$BEFORE_SHA"/u)
    assert.match(closeMainRun, /--tip-remote origin --tip-branch main/u)

    // P1-1: reconcile-pr scans immutable base/head SHAs and only writes while the PR head is unchanged.
    const reconcileCheckout = (autoFixesWf.jobs['reconcile-pr'].steps || []).find((s) => String(s.uses || '').startsWith('actions/checkout'))
    assert.equal(reconcileCheckout?.with?.ref, '${{ github.event.pull_request.head.sha }}')
    assert.match(reconcileRun, /--mode collect \\\n\s*--base-ref "\$BASE_SHA" \\\n\s*--head-ref "\$HEAD_SHA"/u)
    assert.match(reconcileRun, /--expected-head-sha "\$HEAD_SHA"/u)
    assert.match(reconcileRun, /--current-head-sha "\$latest_head"/u)
    assert.doesNotMatch(reconcileRun, /--head-ref HEAD\b/u)

    // P1-1: cut-release auto-merge is bound to the verified release HEAD SHA.
    const cutPrStep = cutReleaseWf.jobs['publish-release'].steps.find((s) => s.id === 'pr')
    assert.match(String(cutPrStep?.run || ''), /echo "head_sha=\$head_sha" >> "\$GITHUB_OUTPUT"/u)
    const autoMergeStep = cutReleaseWf.jobs['publish-release'].steps.find((s) => String(s.run || '').includes('gh pr merge'))
    assert.equal(autoMergeStep?.env?.HEAD_SHA, '${{ steps.pr.outputs.head_sha }}')
    assert.match(autoMergeStep.run, /gh pr merge "\$PR_NUMBER" --merge --match-head-commit "\$HEAD_SHA"/u)
    assert.doesNotMatch(autoMergeStep.run, /gh pr merge "\$PR_NUMBER" --merge\s*\n/u)

    assert.match(String(housekeepingWf.jobs.housekeeping.if || ''), /Fei-Craft\/DS-Bot/u)
    assert.equal(housekeepingWf.on.workflow_dispatch.inputs.dry_run.default, true)
    assert.equal(housekeepingWf.jobs.housekeeping.permissions?.issues, 'write')
    const hkRun = (housekeepingWf.jobs.housekeeping.steps || []).map((s) => s.run || '').join('\n')
    assert.match(hkRun, /Invalid max_actions/u)

    const cutAllRuns = Object.values(cutReleaseWf.jobs).flatMap((j) => (j.steps || []).map((s) => s.run || '')).join('\n')
    assert.match(cutAllRuns, /scripts\/release-auto-fixes\.mjs/u)
    assert.match(cutAllRuns, /<!-- milestone-fixes -->/u)
    assert.match(cutAllRuns, /verifiedClosingIssues/u, 'cut-release.yml must share verified closing evidence across milestone-fixes and auto-fixes')
    assert.doesNotMatch(cutAllRuns, /--allow-api-failure/u, 'cut-release.yml must not bypass GraphQL verification with --allow-api-failure')

    // P1-4: scripts must be staged into $RUNNER_TEMP/release-tools BEFORE checkout of an older
    // source_ref / release branch, and subsequent steps must invoke $RELEASE_TOOLS_DIR/...
    const metaStep = cutReleaseWf.jobs['prepare-release'].steps.find((s) => s.id === 'meta')
    const milestoneStep = cutReleaseWf.jobs['prepare-release'].steps.find((s) => s.id === 'milestone')
    const toolsStep = cutReleaseWf.jobs['publish-release'].steps.find((s) => s.id === 'tools')
    const prStep = cutReleaseWf.jobs['publish-release'].steps.find((s) => s.id === 'pr')
    assert.match(String(metaStep?.run || ''), /cp scripts\/check-release-milestone\.mjs scripts\/release-auto-fixes\.mjs scripts\/scan\.mjs "\$release_tools_dir\/"/u)
    assert.match(String(toolsStep?.run || ''), /cp scripts\/check-release-milestone\.mjs scripts\/release-auto-fixes\.mjs scripts\/scan\.mjs "\$release_tools_dir\/"/u)
    assert.match(String(milestoneStep?.run || ''), /node "\$RELEASE_TOOLS_DIR\/check-release-milestone\.mjs"/u)
    assert.doesNotMatch(String(milestoneStep?.run || ''), /node scripts\/(?:check-release-milestone|release-auto-fixes|scan)\.mjs/u)
    assert.match(String(prStep?.run || ''), /node "\$RELEASE_TOOLS_DIR\/release-auto-fixes\.mjs"/u)
    assert.match(String(prStep?.run || ''), /node "\$RELEASE_TOOLS_DIR\/scan\.mjs"/u)
    assert.doesNotMatch(String(prStep?.run || ''), /node scripts\/(?:release-auto-fixes|scan)\.mjs/u)

    // P1-2: cut-release rewrites the existing release PR's milestone block through the same
    // Markdown block locator as reconcile-pr (no private regex that also matches fenced examples)
    // and refuses to overwrite a body that changed since it was read.
    const prRun = String(prStep?.run || '')
    assert.match(prRun, /node "\$RELEASE_TOOLS_DIR\/release-auto-fixes\.mjs" \\\n\s*--mode apply-release-markers \\\n\s*--body-file "\$RUNNER_TEMP\/existing-pr-body\.md"/u)
    assert.match(prRun, /--release-mode "\$MODE"/u)
    assert.match(prRun, /--milestone-issues "\$MILESTONE_ISSUES"/u)
    assert.doesNotMatch(prRun, /milestone-fixes -->\[ \\t\]\*/u, 'cut-release must not carry its own milestone-fixes regex')
    assert.doesNotMatch(prRun, /mRe\b/u)
    assert.match(prRun, /wait_for_pr_head "\$pr_num"\n\s*gh pr view "\$pr_num" --json body --jq \.body > "\$RUNNER_TEMP\/latest-pr-body\.md"\n\s*if ! cmp -s "\$RUNNER_TEMP\/existing-pr-body\.md" "\$RUNNER_TEMP\/latest-pr-body\.md"; then[\s\S]*?fi\n\s*gh pr edit "\$pr_num" --body-file/u)
    // R6-3: every cut-release reconcile-body call must fail closed on aborted reconcile (both via
    // --fail-on-abort exit code and an explicit `.aborted` check before gh pr edit / pr create).
    const cutReconcileBlocks = [...prRun.matchAll(/reconcile_summary="\$\(node "\$RELEASE_TOOLS_DIR\/release-auto-fixes\.mjs" \\\n\s*--mode reconcile-body[\s\S]*?--fail-on-abort --json\)"\n\s*if \[ "\$\(printf '%s' "\$reconcile_summary" \| jq -r '\.aborted \/\/ false'\)" != "false" \]; then[\s\S]*?exit 1\n\s*fi/gu)]
    assert.equal(cutReconcileBlocks.length, 2, 'cut-release.yml must fail closed on aborted reconcile in both existing-PR and new-PR paths')
    // reconcile-pr compares the PR head AND the body it rewrote immediately before writing.
    assert.match(reconcileRun, /cmp -s "\$RUNNER_TEMP\/pr-body-in\.md" "\$RUNNER_TEMP\/pr-body-final\.md"/u)

    // Real temp-repo verification of P1-4: stage scripts into $RUNNER_TEMP/release-tools, then
    // checkout an older source_ref commit that lacks scripts/release-auto-fixes.mjs and verify
    // reconciling the PR body from $RELEASE_TOOLS_DIR succeeds without MODULE_NOT_FOUND.
    const stageDir = mkdtempSync(join(tmpdir(), 'dsb-cut-stage-'))
    const runnerTemp = join(stageDir, 'runner-temp')
    const repoDir = join(stageDir, 'repo')
    try {
      mkdirSync(runnerTemp, { recursive: true })
      mkdirSync(join(repoDir, 'scripts'), { recursive: true })
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
      const g = (args) => {
        const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: repoDir, encoding: 'utf8', env: gitEnv })
        assert.equal(r.status, 0, r.stderr)
        return r.stdout.trim()
      }
      g(['init', '-b', 'dev'])
      g(['config', 'user.email', 'test@example.com'])
      g(['config', 'user.name', 'Test'])
      writeFileSync(join(repoDir, 'README.md'), 'old source_ref without release-auto-fixes\n')
      g(['add', '.'])
      g(['commit', '-m', 'chore: old commit without release-auto-fixes'])
      const oldSourceRef = g(['rev-parse', 'HEAD'])

      writeFileSync(
        join(repoDir, 'scripts', 'check-release-milestone.mjs'),
        readFileSync(join(REPO_ROOT, 'scripts', 'check-release-milestone.mjs'), 'utf8'),
      )
      writeFileSync(
        join(repoDir, 'scripts', 'release-auto-fixes.mjs'),
        readFileSync(join(REPO_ROOT, 'scripts', 'release-auto-fixes.mjs'), 'utf8'),
      )
      g(['add', '.'])
      g(['commit', '-m', 'feat: add release-auto-fixes'])

      // Stage scripts before checking out older source_ref, then switch to older commit
      const stageCmd = [
        'set -euo pipefail',
        'release_tools_dir="$RUNNER_TEMP/release-tools"',
        'mkdir -p "$release_tools_dir"',
        'cp scripts/check-release-milestone.mjs scripts/release-auto-fixes.mjs "$release_tools_dir/"',
        `git checkout -B chore/release-old "${oldSourceRef}"`,
        'test ! -e scripts/release-auto-fixes.mjs',
        'printf "## Release v0.4.14\\n" > "$RUNNER_TEMP/in.md"',
        'node "$release_tools_dir/release-auto-fixes.mjs" --mode reconcile-body --body-file "$RUNNER_TEMP/in.md" --out-file "$RUNNER_TEMP/out.md" --issues "101 202" --repo Fei-Craft/DS-Bot',
      ].join('\n')
      const res = spawnSync(BASH_EXE, ['-c', stageCmd], {
        cwd: repoDir,
        encoding: 'utf8',
        env: { ...gitEnv, RUNNER_TEMP: runnerTemp },
      })
      assert.equal(res.status, 0, `staged script must run after old source_ref checkout: ${res.stderr}`)
      const outBody = readFileSync(join(runnerTemp, 'out.md'), 'utf8')
      assert.match(outBody, /<!-- auto-fixes -->\nFixes #101\nFixes #202\n<!-- \/auto-fixes -->/u)
    } finally {
      rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('executes reconcile-pr verbatim: rewrites only while the release PR head still equals the scanned SHA (P1-1)', () => {
    const autoFixesWf = loadWorkflow('release-auto-fixes.yml')
    const step = autoFixesWf.jobs['reconcile-pr'].steps.find((s) => String(s.run || '').includes('--mode reconcile-body'))
    assert.ok(step?.run, 'reconcile-pr must define the reconcile step')

    const dir = mkdtempSync(join(tmpdir(), 'dsb-reconcile-head-'))
    try {
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
      const gitIn = (cwd, args) => {
        const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: gitEnv })
        assert.equal(r.status, 0, r.stderr)
        return r.stdout.trim()
      }
      const remote = join(dir, 'remote.git')
      gitIn(dir, ['init', '--bare', '-b', 'main', remote])
      const work = join(dir, 'work')
      mkdirSync(work)
      gitIn(work, ['init', '-b', 'main'])
      gitIn(work, ['config', 'user.email', 'test@example.com'])
      gitIn(work, ['config', 'user.name', 'Test'])
      gitIn(work, ['remote', 'add', 'origin', pathToFileURL(remote).href])
      writeFileSync(join(work, 'README.md'), 'base\n')
      gitIn(work, ['add', '.'])
      gitIn(work, ['commit', '-m', 'chore: base'])
      gitIn(work, ['push', '-q', 'origin', 'main'])
      gitIn(work, ['checkout', '-b', 'chore/release-0.4.14'])
      writeFileSync(join(work, 'fix.txt'), 'fix\n')
      gitIn(work, ['add', '.'])
      gitIn(work, ['commit', '-m', 'fix: bug\n\nFixes #481'])
      const headSha = gitIn(work, ['rev-parse', 'HEAD'])
      mkdirSync(join(work, 'scripts'))
      for (const f of ['check-release-milestone.mjs', 'release-auto-fixes.mjs']) {
        writeFileSync(join(work, 'scripts', f), readFileSync(join(REPO_ROOT, 'scripts', f), 'utf8'))
      }

      const newerSha = 'f'.repeat(40)
      const ghStub = [
        'gh() {',
        '  case "$*" in',
        '    *"pr edit"*) echo edit >> "$GH_LOG"; cp "$RUNNER_TEMP/pr-body-out.md" "$GH_EDITED"; return 0 ;;',
        '  esac',
        '  case "$*" in',
        '    *"--json body,headRefOid"*) node -e \'process.stdout.write(JSON.stringify({ body: require("node:fs").readFileSync(process.argv[1], "utf8"), headRefOid: process.argv[2] }))\' "$(next_body)" "$(next_head)" ;;',
        '    *"--json headRefOid"*) next_head ;;',
        '    *"--json body"*) cat "$GH_BODY" ;;',
        '    *) echo "unexpected gh $*" >&2; return 1 ;;',
        '  esac',
        '}',
        'next_head() {',
        '  n=$(( $(cat "$GH_COUNT") + 1 )); echo "$n" > "$GH_COUNT"',
        '  line="$(sed -n "${n}p" "$GH_HEADS")"; [ -n "$line" ] || line="$(tail -n 1 "$GH_HEADS")"',
        '  printf "%s\\n" "$line"',
        '}',
        'next_body() {',
        '  b=$(( $(cat "$GH_BODY_COUNT") + 1 )); echo "$b" > "$GH_BODY_COUNT"',
        '  if [ "$b" -gt 1 ] && [ -f "$GH_BODY_LATER" ]; then printf "%s\\n" "$GH_BODY_LATER"; else printf "%s\\n" "$GH_BODY"; fi',
        '}',
      ].join('\n')

      const scenario = (name, heads, { laterBody = null } = {}) => {
        const runnerTemp = join(dir, `rt-${name}`)
        mkdirSync(runnerTemp)
        const files = {
          GH_BODY: join(runnerTemp, 'gh-body.md'),
          GH_HEADS: join(runnerTemp, 'gh-heads'),
          GH_COUNT: join(runnerTemp, 'gh-count'),
          GH_LOG: join(runnerTemp, 'gh-log'),
          GH_EDITED: join(runnerTemp, 'gh-edited.md'),
          GH_BODY_COUNT: join(runnerTemp, 'gh-body-count'),
          GH_BODY_LATER: join(runnerTemp, 'gh-body-later.md'),
        }
        writeFileSync(files.GH_BODY, '## Release v0.4.14\n')
        if (laterBody !== null) writeFileSync(files.GH_BODY_LATER, laterBody)
        writeFileSync(files.GH_BODY_COUNT, '0')
        writeFileSync(files.GH_HEADS, `${heads.join('\n')}\n`)
        writeFileSync(files.GH_COUNT, '0')
        writeFileSync(files.GH_LOG, '')
        const res = spawnSync(BASH_EXE, ['-c', `${ghStub}\n${step.run}`], {
          cwd: work,
          encoding: 'utf8',
          timeout: 120000,
          env: {
            ...gitEnv,
            ...files,
            GH_TOKEN: '',
            GITHUB_TOKEN: '',
            PR_NUMBER: '4500',
            GH_REPO: 'Fei-Craft/DS-Bot',
            RUNNER_TEMP: runnerTemp,
          },
        })
        assert.equal(res.status, 0, `${name}: ${res.stdout}\n${res.stderr}`)
        return {
          ...res,
          edits: readFileSync(files.GH_LOG, 'utf8').split('\n').filter(Boolean).length,
          edited: existsSync(files.GH_EDITED) ? readFileSync(files.GH_EDITED, 'utf8') : null,
        }
      }

      const steady = scenario('steady', [headSha])
      assert.equal(steady.edits, 1)
      assert.match(steady.edited, /<!-- auto-fixes -->\nFixes #481\n<!-- \/auto-fixes -->/u)

      const movedBeforeScan = scenario('moved-before-scan', [newerSha])
      assert.equal(movedBeforeScan.edits, 0)
      assert.match(movedBeforeScan.stdout + movedBeforeScan.stderr, /::warning::/u)

      const movedDuringScan = scenario('moved-during-scan', [headSha, newerSha])
      assert.equal(movedDuringScan.edits, 0)
      assert.match(movedDuringScan.stderr, /::warning::Skipping PR body rewrite: release PR head moved/u)

      const movedBeforeEdit = scenario('moved-before-edit', [headSha, headSha, newerSha])
      assert.equal(movedBeforeEdit.edits, 0)
      assert.match(movedBeforeEdit.stdout + movedBeforeEdit.stderr, /::warning::/u)

      // The head stays put but a maintainer edits the body after the reconcile read: the write is
      // abandoned instead of overwriting that edit with output computed from the older body.
      const bodyChanged = scenario('body-changed-before-edit', [headSha], { laterBody: '## Release v0.4.14\n\nMaintainer note\n' })
      assert.equal(bodyChanged.edits, 0)
      assert.match(bodyChanged.stdout + bodyChanged.stderr, /::warning::Release PR #4500 body changed/u)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('enforces top-level read-only permissions across all workflows and isolates write jobs in release.yml, cut-release.yml, and pr-triage-labels.yml', () => {
    const workflowFiles = readdirSync(WORKFLOWS_DIR).filter((f) => /\.ya?ml$/u.test(f)).sort()
    assert.ok(workflowFiles.length >= 10, `expected at least 10 workflow files, found ${workflowFiles.length}`)

    const buildOrTestRe = /\bnpm\s+(?:ci|test|run\s+(?:lint|build))\b/u
    for (const file of workflowFiles) {
      const wf = loadWorkflow(file)
      assert.deepEqual(
        wf.permissions,
        { contents: 'read' },
        `${file} must declare minimal top-level permissions: { contents: read }`,
      )

      for (const [jobName, job] of Object.entries(wf.jobs || {})) {
        const jobPerms = job.permissions
        const hasWritePerm =
          jobPerms === 'write-all' ||
          (jobPerms && typeof jobPerms === 'object' && Object.values(jobPerms).includes('write'))
        const jobEnvStr = JSON.stringify(job.env || {})
        const checkoutSteps = (job.steps || []).filter((s) => String(s.uses || '').startsWith('actions/checkout@'))
        const usesReleaseBotToken =
          /secrets\.RELEASE_BOT_TOKEN\s*\|\|/u.test(jobEnvStr) ||
          checkoutSteps.some((s) => /secrets\.RELEASE_BOT_TOKEN/u.test(String(s.with?.token || '')))
        const jobRuns = (job.steps || []).map((s) => String(s.run || '')).join('\n')

        if (hasWritePerm || usesReleaseBotToken) {
          assert.doesNotMatch(
            jobRuns,
            buildOrTestRe,
            `${file} job "${jobName}" has write permissions or RELEASE_BOT_TOKEN and must not run npm ci/test/lint/build`,
          )
        }
      }
    }

    // release.yml: pack-plugin (read-only) -> publish (contents:read + id-token:write, no environment) -> downloads (isolated plugin artifact)
    const releaseWf = loadWorkflow('release.yml')
    const packPlugin = releaseWf.jobs['pack-plugin']
    const publishJob = releaseWf.jobs.publish
    const downloadsJob = releaseWf.jobs.downloads
    assert.ok(packPlugin, 'release.yml must define read-only pack-plugin job')
    assert.equal(packPlugin.needs, 'validate')
    assert.equal(packPlugin.permissions, undefined, 'release.yml pack-plugin must inherit top-level contents: read')
    const packRuns = (packPlugin.steps || []).map((s) => String(s.run || '')).join('\n')
    assert.match(packRuns, /\bnpm ci\b/u)
    assert.match(packRuns, /\bnpm test\b/u)
    assert.match(packRuns, /\bnpm run lint\b/u)
    assert.match(packRuns, /\bnpm pack\b/u)
    const packUpload = (packPlugin.steps || []).find((s) => String(s.uses || '').startsWith('actions/upload-artifact@'))
    assert.equal(packUpload?.with?.name, 'ds-bot-plugin')
    assert.equal(packUpload?.with?.path, 'ds-bot/ds-bot-*.tgz')

    assert.ok(Array.isArray(publishJob.needs) && publishJob.needs.includes('pack-plugin'), 'release.yml publish must depend on pack-plugin')
    assert.deepEqual(publishJob.permissions, { contents: 'read', 'id-token': 'write' })
    assert.equal(publishJob.environment, undefined, 'release.yml publish must omit deployment environment for npm Trusted Publishing OIDC')
    const publishDownload = (publishJob.steps || []).find((s) => String(s.uses || '').startsWith('actions/download-artifact@'))
    assert.equal(publishDownload?.with?.name, 'ds-bot-plugin')
    const publishRuns = (publishJob.steps || []).map((s) => String(s.run || '')).join('\n')
    assert.match(publishRuns, /npm install -g npm@11\.6\.2/u)
    assert.match(publishRuns, /npm publish "\$tgz" --provenance --access public --tag "\$tag"/u)
    assert.doesNotMatch(publishRuns, /\bnpm\s+(?:ci|test|run\s+lint|pack)\b/u)

    const downloadsPluginDl = (downloadsJob.steps || []).find(
      (s) => String(s.uses || '').startsWith('actions/download-artifact@') && s.with?.name === 'ds-bot-plugin',
    )
    assert.ok(downloadsPluginDl, 'release.yml downloads must download ds-bot-plugin artifact')
    assert.doesNotMatch(
      String(downloadsPluginDl.with?.path || ''),
      /\/packages\b/u,
      'release.yml downloads must isolate ds-bot-plugin outside $RUNNER_TEMP/packages',
    )
    const downloadsRuns = (downloadsJob.steps || []).map((s) => String(s.run || '')).join('\n')
    assert.match(downloadsRuns, /gh release upload "\$TAG" "\$tgz" --clobber/u)

    // cut-release.yml: prepare-release (read-only, no RELEASE_BOT_TOKEN secret) -> publish-release (write-scoped, allowlisted artifact only)
    const cutReleaseWf = loadWorkflow('cut-release.yml')
    assert.equal(cutReleaseWf.jobs['cut-release'], undefined, 'cut-release.yml must split monolithic cut-release job')
    const prepareJob = cutReleaseWf.jobs['prepare-release']
    const publishReleaseJob = cutReleaseWf.jobs['publish-release']
    assert.ok(prepareJob, 'cut-release.yml must define prepare-release job')
    assert.ok(publishReleaseJob, 'cut-release.yml must define publish-release job')
    assert.deepEqual(prepareJob.permissions, {
      contents: 'read',
      issues: 'read',
      'pull-requests': 'read',
    })
    assert.equal(prepareJob.env?.GH_TOKEN, '${{ github.token }}')
    assert.equal(prepareJob.env?.HAS_RELEASE_BOT_TOKEN, "${{ secrets.RELEASE_BOT_TOKEN != '' }}")
    const prepareCheckout = (prepareJob.steps || []).find((s) => String(s.uses || '').startsWith('actions/checkout@'))
    assert.equal(prepareCheckout?.with?.token, undefined, 'prepare-release checkout must not receive RELEASE_BOT_TOKEN')
    const prepareUpload = (prepareJob.steps || []).find((s) => String(s.uses || '').startsWith('actions/upload-artifact@'))
    assert.equal(prepareUpload?.with?.name, 'cut-release-files')
    const expectedAllowlist = [
      'ds-bot/package.json',
      'ds-bot/package-lock.json',
      'app/package.json',
      'app/package-lock.json',
      'README.md',
      'README.zh.md',
      'CHANGELOG.md',
      'ds-bot/client.js',
      'ds-bot/src/shared/release-notes-generated.js',
    ]
    const uploadedPaths = String(prepareUpload?.with?.path || '').trim().split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)
    assert.deepEqual(uploadedPaths, expectedAllowlist, 'prepare-release must upload only the nine allowlisted release files')

    assert.equal(publishReleaseJob.needs, 'prepare-release')
    assert.deepEqual(publishReleaseJob.permissions, {
      contents: 'write',
      'pull-requests': 'write',
      issues: 'read',
    })
    assert.equal(publishReleaseJob.env?.GH_TOKEN, '${{ secrets.RELEASE_BOT_TOKEN || github.token }}')
    const publishCheckout = (publishReleaseJob.steps || []).find((s) => String(s.uses || '').startsWith('actions/checkout@'))
    assert.equal(publishCheckout?.with?.token, '${{ secrets.RELEASE_BOT_TOKEN || github.token }}')
    const publishReleaseDownload = (publishReleaseJob.steps || []).find((s) => String(s.uses || '').startsWith('actions/download-artifact@'))
    assert.equal(publishReleaseDownload?.with?.name, 'cut-release-files')
    const publishReleaseRuns = (publishReleaseJob.steps || []).map((s) => String(s.run || '')).join('\n')
    assert.match(publishReleaseRuns, /node "\$RELEASE_TOOLS_DIR\/scan\.mjs"/u)
    assert.doesNotMatch(publishReleaseRuns, buildOrTestRe)
    for (const rel of expectedAllowlist) {
      assert.ok(publishReleaseRuns.includes(rel), `publish-release must explicitly allowlist ${rel}`)
    }

    const prepareMergeRun = (prepareJob.steps || []).map((s) => String(s.run || '')).join('\n')
    assert.match(prepareMergeRun, /git merge --no-edit "\$BASE_SHA" -m "Merge \$BASE_REF into \$TARGET_BRANCH"/u)
    assert.doesNotMatch(prepareMergeRun, /git merge --no-edit "\$BASE_REF"/u)
    assert.match(publishReleaseRuns, /git merge --no-edit "\$BASE_SHA" -m "Merge \$BASE_REF into \$TARGET_BRANCH"/u)
    assert.doesNotMatch(publishReleaseRuns, /git merge --no-edit "\$BASE_REF"/u)
  })

  it('reconstructs identical release merge SHA in publish-release even when origin/dev advances', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-cut-release-merge-'))
    try {
      const originDir = join(dir, 'origin.git')
      const repoDir = join(dir, 'repo')
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test Actor',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test Actor',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      }
      const git = (cwd, args, extraEnv) => {
        const res = spawnSync('git', args, { cwd, env: { ...gitEnv, ...extraEnv }, encoding: 'utf8' })
        assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
        return res.stdout.trim()
      }

      git(dir, ['init', '--bare', originDir])
      git(dir, ['clone', originDir, repoDir])
      git(repoDir, ['checkout', '-b', 'dev'])
      writeFileSync(join(repoDir, 'a.txt'), 'base\n')
      git(repoDir, ['add', 'a.txt'])
      git(repoDir, ['commit', '-m', 'base'])
      git(repoDir, ['push', '-u', 'origin', 'dev'])

      // Existing release branch diverges from dev.
      git(repoDir, ['checkout', '-b', 'chore/release-1.0.0'])
      writeFileSync(join(repoDir, 'r.txt'), 'release\n')
      git(repoDir, ['add', 'r.txt'])
      git(repoDir, ['commit', '-m', 'release branch commit'])
      git(repoDir, ['push', '-u', 'origin', 'chore/release-1.0.0'])

      // Dev advances with baseSha (the commit observed when prepare-release starts).
      git(repoDir, ['checkout', 'dev'])
      writeFileSync(join(repoDir, 'd1.txt'), 'dev1\n')
      git(repoDir, ['add', 'd1.txt'])
      git(repoDir, ['commit', '-m', 'dev1'])
      git(repoDir, ['push', 'origin', 'dev'])
      const baseSha = git(repoDir, ['rev-parse', 'origin/dev'])

      // Simulate prepare-release merge of immutable $BASE_SHA with a non-UTC (+0200) timestamp.
      const nonUtcDate = '2026-10-21T12:00:00+02:00'
      git(repoDir, ['checkout', '-B', 'chore/release-1.0.0', 'origin/chore/release-1.0.0'])
      git(
        repoDir,
        ['merge', '--no-edit', baseSha, '-m', 'Merge origin/dev into chore/release-1.0.0'],
        { GIT_AUTHOR_DATE: nonUtcDate, GIT_COMMITTER_DATE: nonUtcDate },
      )
      const checkedSha = git(repoDir, ['rev-parse', 'HEAD'])
      const checkedDate = git(repoDir, ['show', '-s', '--format=%cd', '--date=raw', checkedSha])
      assert.match(checkedDate, /^\d+\s+\+0200$/u, `expected raw epoch and +0200 offset, got: ${checkedDate}`)

      // Advance origin/dev while prepare-release is running.
      git(repoDir, ['checkout', 'dev'])
      writeFileSync(join(repoDir, 'd2.txt'), 'dev2\n')
      git(repoDir, ['add', 'd2.txt'])
      git(repoDir, ['commit', '-m', 'dev2'])
      git(repoDir, ['push', 'origin', 'dev'])
      git(repoDir, ['fetch', 'origin', 'dev'])

      // Simulate publish-release reconstruction using $BASE_SHA + $CHECKED_DATE.
      git(repoDir, ['checkout', '-B', 'chore/release-1.0.0', 'origin/chore/release-1.0.0'])
      git(
        repoDir,
        ['merge', '--no-edit', baseSha, '-m', 'Merge origin/dev into chore/release-1.0.0'],
        { GIT_AUTHOR_DATE: checkedDate, GIT_COMMITTER_DATE: checkedDate },
      )
      const reconstructedSha = git(repoDir, ['rev-parse', 'HEAD'])
      assert.equal(reconstructedSha, checkedSha)

      const cutWf = loadWorkflow('cut-release.yml')
      const prepareAllRuns = cutWf.jobs['prepare-release'].steps.map((s) => String(s.run || '')).join('\n')
      assert.match(prepareAllRuns, /git show -s --format='%cd' --date=raw "\$checked_sha"/u)
      assert.doesNotMatch(prepareAllRuns, /%ct %z/u)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('draft pull request light mode and manual draft full runs', () => {
  it('exposes the force_full workflow_call input, gates all 13 heavy jobs on draft_light, and keeps the required Test result contract', () => {
    const wf = loadWorkflow('test.yml')

    assert.deepEqual(wf.on.pull_request.types, ['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft'])
    assert.ok(!wf.on.pull_request.types.includes('labeled'), 'the Test workflow must not subscribe to labeled events')
    assert.equal(wf.on.workflow_call?.inputs?.force_full?.type, 'boolean')
    assert.equal(wf.on.workflow_call.inputs.force_full.default, false)
    assert.equal(wf.on.workflow_call.inputs.force_full.required, false)

    assert.match(String(wf.jobs.changes.outputs.draft_light), /steps\.filter\.outputs\.draft_light/)
    assert.match(String(wf.concurrency.group), /inputs\.force_full/, 'force_full must get its own concurrency lane')
    assert.match(String(wf.concurrency.group), /test-draft-full-/, 'force_full must not share the normal test-{ref} lane')
    assert.doesNotMatch(String(wf.concurrency.group), /github\.event_name == 'workflow_call'/, 'workflow_call keeps the caller event_name; judge inputs.force_full directly')
    assert.match(String(wf.concurrency['cancel-in-progress']), /inputs\.force_full/)
    assert.doesNotMatch(String(wf.concurrency['cancel-in-progress']), /github\.event_name == 'workflow_call'/)
    assert.doesNotMatch(String(wf.jobs.result.name), /github\.event_name == 'workflow_call'/)

    const heavyJobs = Object.keys(wf.jobs)
      .filter((jobId) => !['changes', 'scan', 'result', 'publish-docker', 'warm-windows-harness'].includes(jobId))
      .sort()
    assert.equal(heavyJobs.length, 13)
    for (const jobId of heavyJobs) {
      assert.match(
        String(wf.jobs[jobId].if || ''),
        /needs\.changes\.outputs\.draft_light != 'true'/,
        `test.yml job ${jobId} must be gated off in draft light mode`,
      )
    }

    const resultName = String(wf.jobs.result.name)
    assert.match(resultName, /inputs\.force_full/)
    assert.match(resultName, /Draft full test result/)
    assert.match(resultName, /Test result/)
    assert.match(String(wf.jobs.result.steps[0].env.DRAFT_LIGHT), /needs\.changes\.outputs\.draft_light/)
    const resultRun = String(wf.jobs.result.steps[0].run)
    assert.match(resultRun, /DRAFT_LIGHT.*draft light/isu)
    assert.ok(resultRun.indexOf('check "changes" "true" "$CHANGES_RESULT"') < resultRun.indexOf('if [ "$DRAFT_LIGHT" = "true" ]'))
    assert.ok(resultRun.indexOf('check "scan" "true" "$SCAN_RESULT"') < resultRun.indexOf('if [ "$DRAFT_LIGHT" = "true" ]'))

    const installChromium = wf.jobs['test-browser'].steps.find((s) => s.name === 'Install Chromium for the browser tests')
    assert.equal(installChromium.if, "steps.playwright-cache.outputs.cache-matched-key == ''")
    assert.match(String(installChromium.run), /npx playwright-core install --only-shell chromium/u)
    const browserTests = wf.jobs['test-browser'].steps.find((s) => s.name === 'Browser tests')
    assert.equal(browserTests.if, undefined, 'browser tests must still run unconditionally')
  })

  it('skips only the Chromium install on a Playwright cache hit and never skips the browser tests', () => {
    const wf = loadWorkflow('test.yml')
    const steps = wf.jobs['test-browser'].steps
    const installChromium = steps.find((s) => s.name === 'Install Chromium for the browser tests')
    assert.equal(installChromium.if, "steps.playwright-cache.outputs.cache-matched-key == ''")
    assert.match(String(installChromium.run), /npx playwright-core install --only-shell chromium/u)
    assert.equal(steps.find((s) => s.name === 'Browser tests').if, undefined)
    assert.match(String(steps.find((s) => s.name === 'Save Playwright Chromium').if), /playwright-cache\.outputs\.cache-matched-key == ''/)
  })

  it('installs Chromium before every desktop unit test run, so its browser tests cannot be skipped', () => {
    const runs = []
    for (const file of readdirSync(WORKFLOWS_DIR).filter((f) => /\.ya?ml$/u.test(f))) {
      for (const [jobId, job] of Object.entries(loadWorkflow(file).jobs)) {
        const jobDir = job.defaults?.run?.['working-directory']
        const steps = (job.steps ?? []).filter((s) => (s['working-directory'] ?? jobDir) === 'app')
        const testAt = steps.findIndex((s) => /^npm (?:run )?test\b/mu.test(String(s.run)))
        if (testAt < 0) continue
        runs.push(`${file}:${jobId}`)
        const install = steps.slice(0, testAt).find((s) => /npx playwright-core install --only-shell chromium/u.test(String(s.run)))
        assert.ok(install, `${file} job ${jobId} must install Chromium before npm test`)
        assert.equal(install.if, steps[testAt].if, `${file} job ${jobId} must install Chromium whenever it runs npm test`)
      }
    }
    assert.deepEqual(runs.sort(), ['package.yml:app-package', 'package.yml:app-package-macos', 'test.yml:app', 'test.yml:app-windows'])
  })

  it('classifies draft, ready, workflow-change, and forced-full pull request events', () => {
    const draft = runClassifier('test.yml', ['ds-bot/src/host/turns.js'], { PR_DRAFT: 'true' })
    assert.equal(draft.draft_light, 'true')
    assert.equal(draft.ds_bot, 'true')

    const draftDocs = runClassifier('test.yml', ['README.md'], { PR_DRAFT: 'true' })
    assert.equal(draftDocs.draft_light, 'true')
    assert.equal(draftDocs.ds_bot, 'false')

    const draftWorkflow = runClassifier('test.yml', ['.github/workflows/test.yml'], { PR_DRAFT: 'true' })
    assert.equal(draftWorkflow.draft_light, 'true')
    assert.equal(draftWorkflow.full, 'true')

    const ready = runClassifier('test.yml', ['ds-bot/src/host/turns.js'], { PR_DRAFT: 'false' })
    assert.equal(ready.draft_light, 'false')
    assert.equal(ready.ds_bot, 'true')
    assert.equal(ready.ds_bot_browser, 'false')
    assert.equal(ready.app_unit, 'true')

    const forced = runClassifier('test.yml', ['README.md'], { PR_DRAFT: 'true', FORCE_FULL: 'true' })
    assert.equal(forced.draft_light, 'false', 'force_full must override the draft light mode')
    assert.equal(forced.full, 'true')
    for (const key of ['ds_bot', 'ds_bot_browser', 'ds_bot_win', 'node26', 'app_unit', 'app_unit_win', 'mobile', 'mobile_android_native', 'link', 'cloud_auth', 'telemetry', 'docker']) {
      assert.equal(forced[key], 'true', `force_full must run the full matrix: ${key}`)
    }

    const noDraft = runClassifier('test.yml', ['ds-bot/src/host/turns.js'])
    assert.equal(noDraft.draft_light, 'false')
  })

  it('isolates run-draft.yml to the ci/run-draft label on draft pull requests', () => {
    const wf = loadWorkflow('run-draft.yml')
    assert.equal(wf.name, 'Draft full test (on label)')
    assert.deepEqual(wf.on.pull_request.types, ['labeled', 'synchronize', 'reopened'])
    assert.equal(wf.jobs.test.uses, './.github/workflows/test.yml')
    assert.equal(wf.jobs.test.with.force_full, true)
    assert.equal(wf.jobs.test.secrets?.SCAN_EXTRA_PATTERNS, '${{ secrets.SCAN_EXTRA_PATTERNS }}')
    assert.notEqual(wf.jobs.test.secrets, 'inherit')
    assert.match(String(wf.jobs.test.if), /contains\(github\.event\.pull_request\.labels\.\*\.name, 'ci\/run-draft'\)/)
    assert.match(String(wf.jobs.test.if), /github\.event\.action != 'labeled' \|\| github\.event\.label\.name == 'ci\/run-draft'/)
    assert.match(String(wf.jobs.test.if), /github\.event\.pull_request\.draft == true/)
    assert.match(String(wf.concurrency.group), /contains\(github\.event\.pull_request\.labels\.\*\.name, 'ci\/run-draft'\)/)
    assert.match(String(wf.concurrency.group), /github\.event\.action != 'labeled' \|\| github\.event\.label\.name == 'ci\/run-draft'/)
    assert.match(String(wf.concurrency.group), /github\.event\.pull_request\.draft == true/)
    assert.match(String(wf.concurrency.group), /run-draft-noop-\{0\}/, 'unrelated labels must land in a noop lane')
    assert.equal(wf.concurrency['cancel-in-progress'], true)
    assert.equal(wf.permissions?.contents, 'read')
    assert.equal(wf.permissions?.packages, undefined)
    assert.deepEqual(wf.jobs.test.permissions, { contents: 'read', issues: 'read', 'pull-requests': 'read' })
  })

  it('keeps called workflow permissions inside the caller ceiling and off packages: write', () => {
    const level = { read: 1, write: 2 }
    const testWf = loadWorkflow('test.yml')
    const callers = [
      ['run-draft.yml', 'test'],
      ['publish-docker.yml', 'test'],
    ]
    for (const [filename, jobId] of callers) {
      const callerWf = loadWorkflow(filename)
      const callerJob = callerWf.jobs[jobId]
      const callerPerms = callerJob.permissions || callerWf.permissions || {}
      assert.notEqual(callerPerms.packages, 'write', `${filename} job ${jobId} must not grant packages: write to test.yml`)
      assert.equal(callerJob.uses, './.github/workflows/test.yml')
      for (const [calleeId, callee] of Object.entries(testWf.jobs)) {
        const calleePerms = callee.permissions || testWf.permissions || {}
        assert.notEqual(calleePerms.packages, 'write', `test.yml job ${calleeId} must not request packages: write`)
        for (const [scope, asked] of Object.entries(calleePerms)) {
          const granted = callerPerms[scope]
          assert.equal(typeof granted, 'string', `${filename} does not grant ${scope} requested by test.yml job ${calleeId}`)
          assert.ok(level[granted] >= level[asked], `${filename} grants ${scope}: ${granted}, but test.yml job ${calleeId} asks for ${asked}`)
        }
      }
    }

    const publishWf = loadWorkflow('publish-docker.yml')
    assert.equal(publishWf.on.pull_request, undefined)
    assert.equal(publishWf.jobs['publish-docker'].permissions.packages, 'write')
    assert.deepEqual(publishWf.jobs.test.permissions, { contents: 'read', issues: 'read', 'pull-requests': 'read' })

    assert.equal(testWf.on.workflow_call.secrets?.SCAN_EXTRA_PATTERNS?.required, false)
    assert.equal(testWf.on.workflow_call.outputs.docker_result, undefined)
    assert.equal(testWf.on.workflow_call.outputs.result_result, undefined)
    assert.equal(testWf.on.workflow_call.outputs.image_uploaded?.value, '${{ jobs.docker.outputs.image_uploaded }}')
    for (const output of Object.values(testWf.on.workflow_call.outputs)) {
      assert.doesNotMatch(String(output.value || ''), /jobs\.[A-Za-z0-9_-]+\.result/u, 'workflow_call outputs must not read jobs.<id>.result')
    }
    assert.equal(testWf.jobs.docker.outputs.image_uploaded, '${{ steps.mark-image.outputs.image_uploaded }}')
    const upload = testWf.jobs.docker.steps.find((step) => step.id === 'upload-image')
    const marked = testWf.jobs.docker.steps.find((step) => step.id === 'mark-image')
    assert.ok(upload?.uses?.startsWith('actions/upload-artifact@'))
    assert.ok(testWf.jobs.docker.steps.indexOf(marked) > testWf.jobs.docker.steps.indexOf(upload))
    assert.match(String(marked?.run || ''), /image_uploaded=true/)
    assert.match(String(marked?.if || ''), /steps\.upload-image\.outcome == 'success'/)
    const scan = testWf.jobs.scan.steps.find((step) => String(step.run || '').includes('scripts/scan.mjs'))
    assert.equal(scan?.env?.SCAN_EXTRA_PATTERNS, '${{ secrets.SCAN_EXTRA_PATTERNS }}')
  })

  it('executes the result script: draft light never passes, required skips or failures fail, and a ready result passes', () => {
    const ready = runResultCheck({ outputs: { ds_bot: 'true' }, results: { test: 'success' } })
    assert.equal(ready.status, 0, ready.text)

    const draftLight = runResultCheck({ outputs: { draft_light: 'true', ds_bot: 'true' }, results: { test: 'success' } })
    assert.notEqual(draftLight.status, 0)
    assert.match(draftLight.text, /draft light/i)

    const draftDocs = runResultCheck({ outputs: { draft_light: 'true' } })
    assert.notEqual(draftDocs.status, 0, 'a pure-docs draft still never turns Test result green')
    assert.match(draftDocs.text, /draft light/i)

    const draftScanFailure = runResultCheck({ outputs: { draft_light: 'true' }, results: { scan: 'failure' } })
    assert.notEqual(draftScanFailure.status, 0)
    assert.match(draftScanFailure.text, /scan was required for these changes but ended with 'failure'/)
    assert.ok(draftScanFailure.text.indexOf('scan was required') < draftScanFailure.text.indexOf('draft light'), 'the real scan result must be reported before the draft light notice')

    const draftChangesFailure = runResultCheck({ outputs: { draft_light: 'true' }, results: { changes: 'failure' } })
    assert.notEqual(draftChangesFailure.status, 0)
    assert.match(draftChangesFailure.text, /changes was required for these changes but ended with 'failure'/)
    assert.ok(draftChangesFailure.text.indexOf('changes was required') < draftChangesFailure.text.indexOf('draft light'))

    const skipped = runResultCheck({ outputs: { ds_bot: 'true' }, results: { test: 'skipped' } })
    assert.notEqual(skipped.status, 0)
    assert.match(skipped.text, /test was required for these changes but ended with 'skipped'/)

    const failed = runResultCheck({ outputs: { ds_bot: 'true' }, results: { test: 'failure' } })
    assert.notEqual(failed.status, 0)
    assert.match(failed.text, /test was required for these changes but ended with 'failure'/)

    for (const [job, output] of [['telemetry', 'telemetry'], ['warm-windows-harness', 'win_harness_warm']]) {
      const result = runResultCheck({ outputs: { [output]: 'true' }, results: { [job]: 'failure' } })
      assert.notEqual(result.status, 0)
      assert.ok(result.text.includes(`${job} was required for these changes but ended with 'failure'`))
    }

    const missing = runResultCheck({ outputs: { ds_bot: '' } })
    assert.notEqual(missing.status, 0)
    assert.match(missing.text, /unexpected requirement flag ''/)
  })
})

describe('CI cache quota hygiene, dev -> main key isolation, and reachable cache saves', () => {
  /**
   * Minimal faithful evaluator for GitHub Actions expressions used in cache keys and step `if:`
   * gates (supports `||`, `&&`, `!`, `==`, `!=`, parentheses, string/number literals,
   * `format(...)`, `hashFiles(...)`, and dotted context lookups without `eval`).
   */
  function evalGhaExpr(source, ctx) {
    const tokens = []
    let i = 0
    while (i < source.length) {
      const ch = source[i]
      if (/\s/u.test(ch)) { i += 1; continue }
      if (ch === "'" ) {
        let s = ''
        i += 1
        while (i < source.length) {
          if (source[i] === "'" && source[i + 1] === "'") { s += "'"; i += 2; continue }
          if (source[i] === "'") { i += 1; break }
          s += source[i]
          i += 1
        }
        tokens.push({ type: 'str', value: s })
        continue
      }
      const two = source.slice(i, i + 2)
      if (['&&', '||', '==', '!='].includes(two)) { tokens.push({ type: 'op', value: two }); i += 2; continue }
      if (['!', '(', ')', ','].includes(ch)) { tokens.push({ type: ch, value: ch }); i += 1; continue }
      const numMatch = /^\d+/u.exec(source.slice(i))
      if (numMatch) { tokens.push({ type: 'num', value: Number(numMatch[0]) }); i += numMatch[0].length; continue }
      const idMatch = /^[A-Za-z_][\w.-]*/u.exec(source.slice(i))
      if (idMatch) { tokens.push({ type: 'id', value: idMatch[0] }); i += idMatch[0].length; continue }
      throw new Error(`Unexpected token in GHA expression near: ${source.slice(i, i + 30)}`)
    }

    let pos = 0
    const peek = () => tokens[pos]
    const next = () => tokens[pos++]
    const truthy = (v) => Boolean(v)

    function resolvePath(path) {
      if (path === 'true') return true
      if (path === 'false') return false
      if (path === 'null') return null
      let cur = ctx
      for (const seg of path.split('.')) {
        if (cur == null || typeof cur !== 'object') return ''
        cur = cur[seg]
      }
      return cur === undefined ? '' : cur
    }

    function parseOr() {
      let left = parseAnd()
      while (peek()?.type === 'op' && peek().value === '||') {
        next()
        const right = parseAnd()
        left = truthy(left) ? left : right
      }
      return left
    }

    function parseAnd() {
      let left = parseEq()
      while (peek()?.type === 'op' && peek().value === '&&') {
        next()
        const right = parseEq()
        left = truthy(left) ? right : left
      }
      return left
    }

    function parseEq() {
      let left = parseUnary()
      while (peek()?.type === 'op' && (peek().value === '==' || peek().value === '!=')) {
        const op = next().value
        const right = parseUnary()
        const eq = left === right || String(left ?? '') === String(right ?? '')
        left = op === '==' ? eq : !eq
      }
      return left
    }

    function parseUnary() {
      if (peek()?.type === '!') {
        next()
        return !truthy(parseUnary())
      }
      return parsePrimary()
    }

    function parsePrimary() {
      const tok = next()
      if (!tok) throw new Error(`Unexpected end of GHA expression: ${source}`)
      if (tok.type === 'str' || tok.type === 'num') return tok.value
      if (tok.type === '(') {
        const val = parseOr()
        assert.equal(next()?.type, ')', `Expected ')' in GHA expression: ${source}`)
        return val
      }
      if (tok.type === 'id') {
        if (peek()?.type === '(') {
          next()
          const args = []
          if (peek()?.type !== ')') {
            args.push(parseOr())
            while (peek()?.type === ',') {
              next()
              args.push(parseOr())
            }
          }
          assert.equal(next()?.type, ')', `Expected ')' closing call ${tok.value}(...) in: ${source}`)
          if (tok.value === 'format') {
            return String(args[0] ?? '').replace(/\{(\d+)\}/gu, (_, idx) => String(args[Number(idx) + 1] ?? ''))
          }
          if (tok.value === 'hashFiles') {
            return `hash_${args.join('+').replace(/[^A-Za-z0-9]+/gu, '_')}`
          }
          throw new Error(`Unsupported GHA function ${tok.value} in: ${source}`)
        }
        return resolvePath(tok.value)
      }
      throw new Error(`Unexpected token ${JSON.stringify(tok)} in: ${source}`)
    }

    const result = parseOr()
    assert.equal(pos, tokens.length, `Trailing tokens in GHA expression: ${source}`)
    return result
  }

  function evalGhaTemplate(template, ctx) {
    return String(template ?? '').replace(/\$\{\{([\s\S]*?)\}\}/gu, (_, expr) => String(evalGhaExpr(expr.trim(), ctx) ?? ''))
  }

  function makeCtx(overrides = {}) {
    return {
      github: {
        event_name: 'pull_request',
        ref: 'refs/pull/42/merge',
        event: { inputs: { ref: '' } },
        ...overrides.github,
      },
      matrix: { shard: 1, 'node-version': 24, ...overrides.matrix },
      needs: { changes: { outputs: { ds_bot: 'false' } }, ...overrides.needs },
      runner: { os: 'Linux', arch: 'X64', temp: '/tmp/runner', ...overrides.runner },
      steps: {
        'downloads-key': {
          outputs: {
            prefix: 'electron-downloads-Linux-X64-electron-44.7.0-builder-26.17.0-',
            key: 'electron-downloads-Linux-X64-electron-44.7.0-builder-26.17.0-hash_builder',
          },
        },
        ...overrides.steps,
      },
    }
  }

  function evalCachePair(restoreStep, saveStep, scenario, { matchedKey = '', cacheHit = 'false' } = {}) {
    const baseCtx = makeCtx(scenario)
    const primaryKey = evalGhaTemplate(restoreStep.with.key, baseCtx)
    const restoreKeysRaw = evalGhaTemplate(restoreStep.with['restore-keys'] ?? '', baseCtx)
    const restoreKeys = restoreKeysRaw.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)
    const saveCtx = makeCtx({
      ...scenario,
      steps: {
        ...baseCtx.steps,
        [restoreStep.id]: {
          outputs: {
            'cache-primary-key': primaryKey,
            'cache-matched-key': matchedKey,
            'cache-hit': cacheHit,
          },
        },
      },
    })
    const willSave = saveStep ? Boolean(evalGhaExpr(String(saveStep.if || 'true'), saveCtx)) : false
    const saveKey = saveStep ? evalGhaTemplate(saveStep.with.key, saveCtx) : ''
    return { primaryKey, restoreKeys, willSave, saveKey }
  }

  it('forbids built-in setup-node cache across all workflows and wires npm_config_cache to every npm ci step', () => {
    const workflowFiles = readdirSync(WORKFLOWS_DIR).filter((f) => /\.ya?ml$/u.test(f)).sort()
    for (const file of workflowFiles) {
      const wf = loadWorkflow(file)
      for (const [jobId, job] of Object.entries(wf.jobs || {})) {
        for (const step of job.steps || []) {
          if (String(step.uses || '').startsWith('actions/setup-node@')) {
            assert.equal(step.with?.cache, undefined, `${file} ${jobId} must not set setup-node cache (causes PR/tag cache eviction storms)`)
            assert.equal(step.with?.['cache-dependency-path'], undefined, `${file} ${jobId} must not leave stale cache-dependency-path on setup-node`)
          }
        }
      }
    }

    for (const file of ['test.yml', 'package.yml', 'alpha-release.yml', 'release.yml']) {
      const wf = loadWorkflow(file)
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        const steps = job.steps || []
        const restoredNpmPaths = new Set()
        let stampIdx = -1
        let restoreNpmIdx = -1
        for (let idx = 0; idx < steps.length; idx += 1) {
          const step = steps[idx]
          const uses = String(step.uses || '')
          if (uses.startsWith('actions/cache/restore@') && String(step.with?.key || '').includes('npm-cache-')) {
            const p = String(step.with?.path || '').trim()
            // GitHub Actions hashes `path` into its internal cache version: every npm-cache
            // restore/save across all workflows MUST use the exact same path so cross-job restores hit.
            assert.equal(
              p,
              '${{ runner.temp }}/npm-cache',
              `${file} ${jobId} "${step.name}" must use canonical path "\${{ runner.temp }}/npm-cache" to match upstream cache writers (got "${p}")`,
            )
            restoredNpmPaths.add(p)
            if (restoreNpmIdx === -1) restoreNpmIdx = idx
          }
          if (uses.startsWith('actions/cache/save@') && String(step.with?.path || '').includes('npm-cache')) {
            assert.equal(
              String(step.with?.path || '').trim(),
              '${{ runner.temp }}/npm-cache',
              `${file} ${jobId} "${step.name}" save must use canonical path "\${{ runner.temp }}/npm-cache"`,
            )
          }
          if (String(step.name || '').includes('Stamp Alpha version')) {
            stampIdx = idx
          }
          if (typeof step.run === 'string' && /\bnpm ci\b/u.test(step.run)) {
            const cacheEnv = String(step.env?.npm_config_cache || '').trim()
            assert.ok(
              restoredNpmPaths.has(cacheEnv),
              `${file} ${jobId} step "${step.name || step.run}" must set env.npm_config_cache to a restored npm cache path (got "${cacheEnv}")`,
            )
          }
        }
        if (file === 'test.yml' && jobId === 'app') {
          const saveAppIdx = steps.findIndex((s) => s.name === 'Save npm cache')
          const resetIdx = steps.findIndex((s) => s.name === 'Reset npm cache dir for ds-bot cross-package guards')
          const restoreDsBotIdx = steps.findIndex((s) => s.name === 'Restore ds-bot npm cache for cross-package guards')
          const installDsBotIdx = steps.findIndex((s) => s.name === 'Install ds-bot deps for cross-package guards')
          assert.ok(
            saveAppIdx >= 0 && resetIdx > saveAppIdx && restoreDsBotIdx > resetIdx && installDsBotIdx > restoreDsBotIdx,
            'test.yml app must save app npm cache, then reset $RUNNER_TEMP/npm-cache, then restore & install ds-bot deps',
          )
          assert.match(String(steps[resetIdx].run || ''), /rm -rf "\$\{RUNNER_TEMP\}\/npm-cache"/u)
          assert.equal(steps[restoreDsBotIdx].with?.path, '${{ runner.temp }}/npm-cache')
          assert.equal(steps[installDsBotIdx].env?.npm_config_cache, '${{ runner.temp }}/npm-cache')
        }
        if (file === 'alpha-release.yml' && stampIdx >= 0 && restoreNpmIdx >= 0) {
          assert.ok(
            restoreNpmIdx < stampIdx,
            `alpha-release.yml ${jobId} must restore npm cache before Stamp Alpha version mutates package-lock.json`,
          )
        }
      }
    }
  })

  it('enforces the exact cache isolation truth table across pull_request, push, schedule, dispatch, alpha-release, and release', () => {
    const testWf = loadWorkflow('test.yml')
    const pkgWf = loadWorkflow('package.yml')
    const alphaWf = loadWorkflow('alpha-release.yml')
    const releaseWf = loadWorkflow('release.yml')

    const scenarios = {
      pr: { github: { event_name: 'pull_request', ref: 'refs/pull/4727/merge', event: { inputs: { ref: '' } } } },
      pushMain: { github: { event_name: 'push', ref: 'refs/heads/main', event: { inputs: { ref: '' } } } },
      pushDev: { github: { event_name: 'push', ref: 'refs/heads/dev', event: { inputs: { ref: '' } } } },
      schedule: { github: { event_name: 'schedule', ref: 'refs/heads/main', event: { inputs: { ref: '' } } } },
      dispatchMain: { github: { event_name: 'workflow_dispatch', ref: 'refs/heads/main', event: { inputs: { ref: '' } } } },
      dispatchDev: { github: { event_name: 'workflow_dispatch', ref: 'refs/heads/dev', event: { inputs: { ref: '' } } } },
      dispatchExplicitRef: { github: { event_name: 'workflow_dispatch', ref: 'refs/heads/main', event: { inputs: { ref: 'dev' } } } },
      dispatchFeatureBranch: { github: { event_name: 'workflow_dispatch', ref: 'refs/heads/feat/sample', event: { inputs: { ref: '' } } } },
      releaseTag: { github: { event_name: 'release', ref: 'refs/tags/v0.5.0', event: { inputs: { ref: '' } } } },
    }

    // 1. test.yml and package.yml: zero PR / push:dev / dispatch:dev / explicit-ref / feature-branch saves
    //    (single writer scope = refs/heads/main only -> zero refs/heads/dev vs refs/heads/main duplication!);
    //    schedule strictly writes dev-* in default-branch refs/heads/main scope;
    //    push:main and dispatch:main(ref=='') strictly read/write unprefixed keys and never read dev-*;
    //    exact main fallback hit skips saving duplicate dev-* copies.
    for (const [name, wf] of [['test.yml', testWf], ['package.yml', pkgWf]]) {
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        const restoreSteps = (job.steps || []).filter((s) => String(s.uses || '').startsWith('actions/cache/restore@'))
        for (const restore of restoreSteps) {
          const rLabel = `${name} ${jobId} restore "${restore.name || restore.id}"`
          for (const mainEv of ['pushMain', 'dispatchMain']) {
            const res = evalCachePair(restore, null, scenarios[mainEv])
            assert.ok(!res.primaryKey.startsWith('dev-'), `${rLabel} must use unprefixed key on ${mainEv}, got ${res.primaryKey}`)
            for (const rk of res.restoreKeys) {
              assert.ok(!rk.startsWith('dev-'), `${rLabel} must NEVER restore dev-* key on ${mainEv}, got ${rk}`)
            }
          }
          for (const devEv of ['pr', 'pushDev', 'schedule', 'dispatchDev', 'dispatchExplicitRef', 'dispatchFeatureBranch']) {
            const res = evalCachePair(restore, null, scenarios[devEv])
            assert.ok(res.primaryKey.startsWith('dev-'), `${rLabel} must use dev- primary key on ${devEv}, got ${res.primaryKey}`)
            const mainExact = res.primaryKey.slice('dev-'.length)
            assert.ok(
              res.restoreKeys.includes(mainExact),
              `${rLabel} on ${devEv} must include exact unprefixed main fallback "${mainExact}" in restore-keys (got ${JSON.stringify(res.restoreKeys)})`,
            )
          }
        }
        const restoreById = new Map(
          restoreSteps
            .filter((s) => s.id)
            .map((s) => [s.id, s]),
        )
        for (const step of job.steps || []) {
          if (!String(step.uses || '').startsWith('actions/cache/save@')) continue
          const m = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.cache-primary-key\s*\}\}$/u.exec(String(step.with?.key || '').trim())
          assert.ok(m, `${name} ${jobId} ${step.name} must use steps.<id>.outputs.cache-primary-key`)
          const restore = restoreById.get(m[1])
          assert.ok(restore, `${name} ${jobId} missing restore step "${m[1]}"`)

          const label = `${name} ${jobId} "${step.name}"`
          assert.doesNotMatch(
            String(step.if || ''),
            /refs\/heads\/dev/u,
            `${label} must not write in refs/heads/dev scope (schedule owns single-scope dev-* writes in refs/heads/main)`,
          )

          // Blocked on PR, push:dev, dispatch:dev, explicit-ref dispatch, and arbitrary feature-branch dispatch.
          for (const blocked of ['pr', 'pushDev', 'dispatchDev', 'dispatchExplicitRef', 'dispatchFeatureBranch']) {
            const res = evalCachePair(restore, step, scenarios[blocked])
            assert.equal(res.willSave, false, `${label} must NEVER save on ${blocked}`)
          }

          // Trusted main runs strictly read/write unprefixed keys and NEVER touch dev-*.
          for (const mainEv of ['pushMain', 'dispatchMain']) {
            const res = evalCachePair(restore, step, scenarios[mainEv])
            assert.equal(res.willSave, true, `${label} must save on ${mainEv} miss`)
            assert.ok(!res.primaryKey.startsWith('dev-'), `${label} must use unprefixed key on ${mainEv}, got ${res.primaryKey}`)
            assert.ok(!res.saveKey.startsWith('dev-'), `${label} must save unprefixed key on ${mainEv}, got ${res.saveKey}`)
            for (const rk of res.restoreKeys) {
              assert.ok(!rk.startsWith('dev-'), `${label} must NEVER restore dev-* key on ${mainEv}, got ${rk}`)
            }
          }

          // Schedule (runs dev code under refs/heads/main): single canonical writer of dev-* caches
          // (readable by schedule, alpha-release, push:dev, and all PRs). Skips duplicate when exact main key hit.
          const schedMiss = evalCachePair(restore, step, scenarios.schedule)
          if (jobId !== 'warm-windows-harness') {
            assert.equal(schedMiss.willSave, true, `${label} must save dev-* on schedule miss in single default-branch scope`)
          }
          if (schedMiss.willSave) {
            assert.ok(schedMiss.saveKey.startsWith('dev-'), `${label} schedule save MUST be dev- prefixed, got ${schedMiss.saveKey}`)
            const mainExact = evalCachePair(restore, step, scenarios.pushMain).primaryKey
            const schedMainHit = evalCachePair(restore, step, scenarios.schedule, { matchedKey: mainExact, cacheHit: 'false' })
            assert.equal(schedMainHit.willSave, false, `${label} schedule must skip saving duplicate dev-* when exact main key matched`)
          }
        }
      }
    }

    // 2. Reachability: jobs in package.yml that never run on push:main MUST save (under dev-*) on schedule.
    for (const jobId of ['mobile-ios', 'mobile-android', 'app-package', 'app-package-macos', 'app-package-linux']) {
      const job = pkgWf.jobs[jobId]
      const restoreById = new Map(job.steps.filter((s) => String(s.uses || '').startsWith('actions/cache/restore@') && s.id).map((s) => [s.id, s]))
      const saves = job.steps.filter((s) => String(s.uses || '').startsWith('actions/cache/save@'))
      assert.ok(saves.length >= 2, `package.yml ${jobId} must save npm and build caches`)
      for (const save of saves) {
        const id = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.cache-primary-key\s*\}\}$/u.exec(String(save.with.key).trim())[1]
        const res = evalCachePair(restoreById.get(id), save, scenarios.schedule)
        assert.equal(res.willSave, true, `package.yml ${jobId} "${save.name}" must be reachable on schedule`)
        assert.ok(res.saveKey.startsWith('dev-'), `package.yml ${jobId} "${save.name}" schedule save must be dev- isolated`)
      }
    }

    // 3. Reachability & matrix deduplication in test.yml:
    //    test-windows never runs on push:main -> shard 1 MUST save dev-* on schedule; shards 2..6 MUST NOT save.
    //    mobile runs a Node [22, 24] matrix -> Node 24 MUST save dev-* on schedule; Node 22 MUST NOT race it.
    for (const jobId of ['test', 'test-windows']) {
      const job = testWf.jobs[jobId]
      const restoreById = new Map(job.steps.filter((s) => String(s.uses || '').startsWith('actions/cache/restore@') && s.id).map((s) => [s.id, s]))
      const saves = job.steps.filter((s) => String(s.uses || '').startsWith('actions/cache/save@'))
      assert.equal(saves.length, 2, `test.yml ${jobId} must save npm and harness caches`)
      for (const save of saves) {
        const id = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.cache-primary-key\s*\}\}$/u.exec(String(save.with.key).trim())[1]
        const shard1 = evalCachePair(restoreById.get(id), save, { ...scenarios.schedule, matrix: { shard: 1 } })
        assert.equal(shard1.willSave, true, `test.yml ${jobId} shard 1 "${save.name}" must save on schedule miss`)
        assert.ok(shard1.saveKey.startsWith('dev-'))
        const shard2 = evalCachePair(restoreById.get(id), save, { ...scenarios.schedule, matrix: { shard: 2 } })
        assert.equal(shard2.willSave, false, `test.yml ${jobId} shard 2 "${save.name}" must not race shard 1`)
      }
    }
    {
      const job = testWf.jobs.mobile
      const restoreById = new Map(job.steps.filter((s) => String(s.uses || '').startsWith('actions/cache/restore@') && s.id).map((s) => [s.id, s]))
      const saves = job.steps.filter((s) => String(s.uses || '').startsWith('actions/cache/save@'))
      assert.equal(saves.length, 1, 'test.yml mobile must save npm cache')
      const save = saves[0]
      const id = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.cache-primary-key\s*\}\}$/u.exec(String(save.with.key).trim())[1]
      const node24 = evalCachePair(restoreById.get(id), save, { ...scenarios.schedule, matrix: { 'node-version': 24 } })
      assert.equal(node24.willSave, true, 'test.yml mobile Node 24 must save dev-* npm cache on schedule miss')
      assert.ok(node24.saveKey.startsWith('dev-'))
      const node22 = evalCachePair(restoreById.get(id), save, { ...scenarios.schedule, matrix: { 'node-version': 22 } })
      assert.equal(node22.willSave, false, 'test.yml mobile Node 22 must not race Node 24 saving the same npm cache key')
    }

    // Every Install DSH test harness step in test.yml and alpha-release.yml must check cache-matched-key == ''
    // so an exact downward hit from main's dsh-harness-* skips reinstalling.
    for (const [name, wf] of [['test.yml', testWf], ['alpha-release.yml', alphaWf]]) {
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        for (const step of job.steps || []) {
          if (String(step.name || '').startsWith('Install DSH test harness')) {
            assert.match(
              String(step.if || ''),
              /steps\.harness-cache\.outputs\.cache-matched-key == ''/u,
              `${name} ${jobId} "${step.name}" must skip install when exact main harness key matched via restore-keys`,
            )
          }
        }
      }
    }

    // 4. alpha-release.yml (always builds dev under refs/heads/main): every restore/save strictly uses dev-*
    //    and skips saving duplicate copies when exact main cache matched.
    for (const jobId of ['pack-plugin', 'app-windows', 'app-macos-arm64', 'app-macos-x64', 'app-linux', 'app-android']) {
      const job = alphaWf.jobs[jobId]
      const restoreById = new Map(job.steps.filter((s) => String(s.uses || '').startsWith('actions/cache/restore@') && s.id).map((s) => [s.id, s]))
      const saves = job.steps.filter((s) => String(s.uses || '').startsWith('actions/cache/save@'))
      assert.ok(saves.length >= 2, `alpha-release.yml ${jobId} must save dev-isolated caches on miss`)
      for (const restore of restoreById.values()) {
        const key = evalGhaTemplate(restore.with.key, makeCtx(scenarios.schedule))
        assert.ok(key.startsWith('dev-'), `alpha-release.yml ${jobId} restore "${restore.name}" must use dev- primary key, got ${key}`)
      }
      for (const save of saves) {
        const id = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.cache-primary-key\s*\}\}$/u.exec(String(save.with.key).trim())[1]
        const restore = restoreById.get(id)
        const schedMiss = evalCachePair(restore, save, scenarios.schedule)
        assert.equal(schedMiss.willSave, true, `alpha-release.yml ${jobId} "${save.name}" must save on schedule miss`)
        assert.ok(schedMiss.saveKey.startsWith('dev-'), `alpha-release.yml ${jobId} "${save.name}" must save under dev- prefix`)
        const mainExact = schedMiss.saveKey.slice('dev-'.length)
        const schedMainHit = evalCachePair(restore, save, scenarios.schedule, { matchedKey: mainExact, cacheHit: 'false' })
        assert.equal(schedMainHit.willSave, false, `alpha-release.yml ${jobId} "${save.name}" must skip duplicate save when exact main key matched`)
        for (const blocked of ['dispatchDev', 'dispatchFeatureBranch']) {
          const blockedRes = evalCachePair(restore, save, scenarios[blocked])
          assert.equal(blockedRes.willSave, false, `alpha-release.yml ${jobId} "${save.name}" must not save on ${blocked}`)
        }
        assert.doesNotMatch(String(save.if || ''), /refs\/heads\/dev/u, `alpha-release.yml ${jobId} "${save.name}" must only write in refs/heads/main scope`)
      }
    }

    // 5. release.yml (publishes from main/tags): NEVER reads dev-*, NEVER saves on release tag events
    //    (prevents unreadable refs/tags/* orphans) or refs/heads/dev, and allows warming refs/heads/main on workflow_dispatch.
    for (const jobId of ['pack-plugin', 'app-windows', 'app-macos-arm64', 'app-macos-x64', 'app-linux', 'app-android']) {
      const job = releaseWf.jobs[jobId]
      const restoreById = new Map(job.steps.filter((s) => String(s.uses || '').startsWith('actions/cache/restore@') && s.id).map((s) => [s.id, s]))
      for (const restore of restoreById.values()) {
        const res = evalCachePair(restore, null, scenarios.releaseTag)
        assert.ok(!res.primaryKey.startsWith('dev-'), `release.yml ${jobId} "${restore.name}" must NEVER read dev-* primary key`)
        for (const rk of res.restoreKeys) {
          assert.ok(!rk.startsWith('dev-'), `release.yml ${jobId} "${restore.name}" must NEVER read dev-* restore-key`)
        }
      }
      const saves = job.steps.filter((s) => String(s.uses || '').startsWith('actions/cache/save@'))
      assert.ok(saves.length >= 2, `release.yml ${jobId} must define cache/save steps for main dispatch warming`)
      for (const save of saves) {
        const id = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.cache-primary-key\s*\}\}$/u.exec(String(save.with.key).trim())[1]
        const restore = restoreById.get(id)
        assert.doesNotMatch(String(save.if || ''), /refs\/heads\/dev/u, `release.yml ${jobId} "${save.name}" must only write in refs/heads/main scope`)
        for (const blocked of ['releaseTag', 'dispatchDev', 'dispatchFeatureBranch']) {
          assert.equal(
            evalCachePair(restore, save, scenarios[blocked]).willSave,
            false,
            `release.yml ${jobId} "${save.name}" must NEVER save on ${blocked}`,
          )
        }
        const dispatchMain = evalCachePair(restore, save, scenarios.dispatchMain)
        assert.equal(dispatchMain.willSave, true, `release.yml ${jobId} "${save.name}" must warm refs/heads/main on main workflow_dispatch`)
        assert.ok(!dispatchMain.saveKey.startsWith('dev-'))
      }
    }

    // 6. gradle/actions/setup-gradle across ALL 4 workflows must explicitly set cache-read-only
    //    and NEVER be writable on pull_request, refs/heads/dev, schedule, or feature branches;
    //    alpha-release.yml must be unconditionally read-only (true) so dev builds never poison
    //    signed release.yml Gradle caches in refs/heads/main; release.yml must gate on refs/heads/main.
    const evalBoolInput = (raw, scenario) => {
      if (typeof raw === 'boolean') return raw
      const str = String(raw ?? '').trim()
      if (str === 'true') return true
      if (str === 'false') return false
      const m = /^\$\{\{([\s\S]*?)\}\}$/u.exec(str)
      assert.ok(m, `expected boolean or \${{ ... }} expression for cache-read-only, got ${JSON.stringify(raw)}`)
      return Boolean(evalGhaExpr(m[1].trim(), makeCtx(scenario)))
    }

    const gradleSteps = []
    for (const [name, wf] of [['test.yml', testWf], ['package.yml', pkgWf], ['alpha-release.yml', alphaWf], ['release.yml', releaseWf]]) {
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        for (const step of job.steps || []) {
          if (!String(step.uses || '').startsWith('gradle/actions/setup-gradle@')) continue
          gradleSteps.push({ name, jobId, step })
          const rawRo = step.with?.['cache-read-only']
          assert.notEqual(rawRo, undefined, `${name} ${jobId} setup-gradle must explicitly set cache-read-only`)

          const readOnlyEvents = name === 'release.yml'
            ? ['pr', 'pushDev', 'dispatchDev', 'dispatchFeatureBranch', 'releaseTag']
            : ['pr', 'pushDev', 'schedule', 'dispatchDev', 'dispatchExplicitRef', 'dispatchFeatureBranch', 'releaseTag']
          if (name === 'release.yml') {
            assert.equal(wf.on.schedule, undefined, 'release.yml must not run on schedule')
            assert.equal(wf.on.pull_request, undefined, 'release.yml must not run on pull_request')
          }
          for (const readOnlyEvent of readOnlyEvents) {
            assert.equal(
              evalBoolInput(rawRo, scenarios[readOnlyEvent]),
              true,
              `${name} ${jobId} setup-gradle must be cache-read-only: true on ${readOnlyEvent}`,
            )
          }

          if (name === 'alpha-release.yml') {
            assert.equal(rawRo, true, `alpha-release.yml ${jobId} setup-gradle must be unconditionally cache-read-only: true`)
            for (const ev of Object.keys(scenarios)) {
              assert.equal(evalBoolInput(rawRo, scenarios[ev]), true, `alpha-release.yml ${jobId} setup-gradle must stay read-only on ${ev}`)
            }
          } else if (name === 'release.yml') {
            assert.match(String(rawRo), /github\.ref != 'refs\/heads\/main'/u, `release.yml ${jobId} setup-gradle must gate writes on refs/heads/main`)
            assert.equal(evalBoolInput(rawRo, scenarios.dispatchMain), false, `release.yml ${jobId} setup-gradle may warm refs/heads/main on main dispatch`)
          } else if (name === 'package.yml' || name === 'test.yml') {
            assert.equal(evalBoolInput(rawRo, scenarios.pushMain), false, `${name} ${jobId} setup-gradle may warm refs/heads/main on push:main`)
            assert.equal(evalBoolInput(rawRo, scenarios.dispatchMain), false, `${name} ${jobId} setup-gradle may warm refs/heads/main on main dispatch`)
          }
        }
      }
    }
    assert.ok(gradleSteps.length >= 4, `expected setup-gradle steps in test.yml, package.yml, alpha-release.yml, and release.yml, got ${gradleSteps.length}`)

    // 7. Docker BuildKit cache-to in test.yml must be strictly gated on push to refs/heads/main
    //    so push:dev (including full-matrix workflow edits) and schedule never write multi-GB
    //    mode=max caches into refs/heads/dev or main scopes.
    const dockerCacheToSteps = []
    for (const [jobId, job] of Object.entries(testWf.jobs)) {
      for (const step of job.steps || []) {
        if (!String(step.uses || '').startsWith('docker/build-push-action@')) continue
        if (step.with?.['cache-to'] === undefined) continue
        dockerCacheToSteps.push({ jobId, step })
        const rawCacheTo = String(step.with['cache-to'])
        assert.match(rawCacheTo, /github\.event_name == 'push'/u, `test.yml ${jobId} "${step.name}" cache-to must check push event`)
        assert.match(rawCacheTo, /github\.ref == 'refs\/heads\/main'/u, `test.yml ${jobId} "${step.name}" cache-to must restrict writes to refs/heads/main`)

        for (const blocked of ['pr', 'pushDev', 'schedule', 'dispatchMain', 'dispatchDev', 'dispatchExplicitRef', 'dispatchFeatureBranch', 'releaseTag']) {
          assert.equal(
            evalGhaTemplate(rawCacheTo, makeCtx(scenarios[blocked])),
            '',
            `test.yml ${jobId} "${step.name}" docker cache-to must evaluate to empty string on ${blocked}`,
          )
        }
        const mainCacheTo = evalGhaTemplate(rawCacheTo, makeCtx(scenarios.pushMain))
        assert.match(mainCacheTo, /^type=gha,mode=max,scope=docker-/u, `test.yml ${jobId} "${step.name}" docker cache-to must write on push:main`)
      }
    }
    assert.equal(dockerCacheToSteps.length, 2, 'expected both production and dev Docker BuildKit steps in test.yml to be verified')
  })
})

function evalGithubExpression(rawExpr, ctx) {
  const trimmed = String(rawExpr || '').trim()
  const unwrapped = trimmed.startsWith('${{') && trimmed.endsWith('}}')
    ? trimmed.slice(3, -2).trim()
    : trimmed

  const tokens = []
  let i = 0
  while (i < unwrapped.length) {
    const ch = unwrapped[i]
    if (/\s/u.test(ch)) {
      i += 1
      continue
    }
    const two = unwrapped.slice(i, i + 2)
    if (two === '&&' || two === '||' || two === '==' || two === '!=') {
      tokens.push({ type: 'op', value: two })
      i += 2
      continue
    }
    if (ch === '(' || ch === ')' || ch === ',' || ch === '!') {
      tokens.push({ type: ch, value: ch })
      i += 1
      continue
    }
    if (ch === "'") {
      let str = ''
      i += 1
      while (i < unwrapped.length) {
        if (unwrapped[i] === "'" && unwrapped[i + 1] === "'") {
          str += "'"
          i += 2
        } else if (unwrapped[i] === "'") {
          i += 1
          break
        } else {
          str += unwrapped[i]
          i += 1
        }
      }
      tokens.push({ type: 'string', value: str })
      continue
    }
    const idMatch = /^[A-Za-z0-9_.*-]+/u.exec(unwrapped.slice(i))
    if (idMatch) {
      tokens.push({ type: 'ident', value: idMatch[0] })
      i += idMatch[0].length
      continue
    }
    throw new Error(`Unexpected character in GitHub expression at ${i}: ${unwrapped.slice(i, i + 20)}`)
  }

  let pos = 0
  const peek = () => tokens[pos]
  const consume = (expectedType) => {
    const tok = tokens[pos]
    if (!tok || (expectedType && tok.type !== expectedType)) {
      throw new Error(`Expected ${expectedType} at token ${pos}, got ${tok ? `${tok.type}:${tok.value}` : 'EOF'}`)
    }
    pos += 1
    return tok
  }

  const isTruthy = (v) => !(v === false || v === 0 || Number.isNaN(v) || v === '' || v === null || v === undefined)
  const toNum = (v) => {
    if (v === null || v === undefined) return 0
    if (typeof v === 'boolean') return v ? 1 : 0
    if (typeof v === 'number') return v
    if (typeof v === 'string') return v.trim() === '' ? 0 : Number(v)
    return Number.NaN
  }
  const ghaEq = (rawA, rawB) => {
    const a = rawA === undefined ? null : rawA
    const b = rawB === undefined ? null : rawB
    if (typeof a === typeof b) {
      if (typeof a === 'string') return a.toLowerCase() === b.toLowerCase()
      return a === b
    }
    return toNum(a) === toNum(b)
  }
  const resolvePath = (path) => {
    let cur = ctx
    for (const seg of path.split('.')) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return null
      cur = cur[seg]
    }
    return cur === undefined ? null : cur
  }

  const parseOr = () => {
    let left = parseAnd()
    while (peek()?.type === 'op' && peek().value === '||') {
      consume('op')
      const right = parseAnd()
      left = isTruthy(left) ? left : right
    }
    return left
  }

  const parseAnd = () => {
    let left = parseEq()
    while (peek()?.type === 'op' && peek().value === '&&') {
      consume('op')
      const right = parseEq()
      left = isTruthy(left) ? right : left
    }
    return left
  }

  const parseEq = () => {
    let left = parseUnary()
    while (peek()?.type === 'op' && (peek().value === '==' || peek().value === '!=')) {
      const op = consume('op').value
      const right = parseUnary()
      left = op === '==' ? ghaEq(left, right) : !ghaEq(left, right)
    }
    return left
  }

  const parseUnary = () => {
    if (peek()?.type === '!') {
      consume('!')
      return !isTruthy(parseUnary())
    }
    return parsePrimary()
  }

  const parsePrimary = () => {
    const tok = peek()
    if (!tok) throw new Error('Unexpected end of GitHub expression')
    if (tok.type === '(') {
      consume('(')
      const val = parseOr()
      consume(')')
      return val
    }
    if (tok.type === 'string') {
      consume('string')
      return tok.value
    }
    if (tok.type === 'ident') {
      consume('ident')
      if (peek()?.type === '(') {
        consume('(')
        const args = []
        if (peek()?.type !== ')') {
          args.push(parseOr())
          while (peek()?.type === ',') {
            consume(',')
            args.push(parseOr())
          }
        }
        consume(')')
        const fn = tok.value.toLowerCase()
        if (fn === 'contains') {
          const [search, item] = args
          if (Array.isArray(search)) return search.some((el) => ghaEq(el, item))
          return String(search ?? '').toLowerCase().includes(String(item ?? '').toLowerCase())
        }
        if (fn === 'format') {
          const [fmt, ...rest] = args
          return String(fmt ?? '').replace(/\{(\d+)\}/gu, (_, idx) => String(rest[Number(idx)] ?? ''))
        }
        throw new Error(`Unsupported GitHub expression function: ${tok.value}`)
      }
      if (tok.value === 'null') return null
      if (tok.value === 'true') return true
      if (tok.value === 'false') return false
      if (/^-?\d+(?:\.\d+)?$/u.test(tok.value)) return Number(tok.value)
      return resolvePath(tok.value)
    }
    throw new Error(`Unexpected token in GitHub expression: ${tok.type}:${tok.value}`)
  }

  const result = parseOr()
  assert.equal(pos, tokens.length, `trailing unparsed tokens in GitHub expression: ${unwrapped}`)
  return result
}

function normalizeGithubExpr(rawExpr) {
  return String(rawExpr || '')
    .trim()
    .replace(/^\$\{\{\s*/u, '')
    .replace(/\s*\}\}$/u, '')
    .replace(/\s+/gu, ' ')
    .replace(/\(\s+/gu, '(')
    .replace(/\s+\)/gu, ')')
    .trim()
}

describe('PR triage labels and PR merge guard event-storm filtering', () => {
  it('filters pr-triage-labels.yml empty inline reviews, bot/untrusted comments, and non-verdict prose while preserving every valid verdict and lifecycle event', () => {
    const wf = loadWorkflow('pr-triage-labels.yml')
    const jobIf = wf.jobs['sync-labels'].if
    const groupExpr = wf.concurrency.group
    assert.ok(jobIf, 'pr-triage-labels.yml must define sync-labels.if')
    assert.ok(groupExpr, 'pr-triage-labels.yml must define concurrency.group')

    // Structural consistency: concurrency.group's active condition clause must stay identical to
    // jobs.sync-labels.if after whitespace normalization so the two expressions never silently drift.
    const normalizedTriageGroup = normalizeGithubExpr(groupExpr)
    const triageGroupMatch = /^(.+?) && format\('pr-triage-retarget-\{0\}', github\.event\.pull_request\.number\) \|\| \((.+)\) && format\('pr-triage-labels-\{0\}', github\.event\.pull_request\.number \|\| github\.event\.issue\.number\) \|\| format\('pr-triage-noop-\{0\}', github\.run_id\)$/u.exec(normalizedTriageGroup)
    assert.ok(triageGroupMatch, `pr-triage-labels.yml concurrency.group structure changed unexpectedly: ${normalizedTriageGroup}`)
    assert.equal(
      triageGroupMatch[1],
      "(github.event_name == 'pull_request_target' && github.event.pull_request.state == 'open' && github.event.action == 'edited' && github.event.changes.base != null)",
      'pr-triage-labels.yml concurrency.group retarget clause must stay a strict subset of jobs.sync-labels.if',
    )
    assert.equal(
      triageGroupMatch[2],
      normalizeGithubExpr(jobIf),
      'pr-triage-labels.yml concurrency.group active clause must match jobs.sync-labels.if after whitespace normalization',
    )

    const evalCase = (github) => ({
      runs: Boolean(evalGithubExpression(jobIf, { github })),
      group: evalGithubExpression(groupExpr, { github }),
    })

    // Empty inline-review wrappers, bot reviews, untrusted reviews, non-verdict prose, and closed PRs must skip AND land in the isolated noop concurrency lane.
    for (const [label, github] of [
      ['empty review body', {
        run_id: '101',
        event_name: 'pull_request_review',
        event: { pull_request: { number: 42, state: 'open' }, review: { body: '', user: { type: 'User' }, author_association: 'OWNER' } },
      }],
      ['null review body (inline comment wrapper)', {
        run_id: '102',
        event_name: 'pull_request_review',
        event: { pull_request: { number: 42, state: 'open' }, review: { body: null, user: { type: 'User' }, author_association: 'OWNER' } },
      }],
      ['non-verdict review prose', {
        run_id: '103',
        event_name: 'pull_request_review',
        event: { pull_request: { number: 42, state: 'open' }, review: { body: 'Left a few inline nits below.', user: { type: 'User' }, author_association: 'OWNER' } },
      }],
      ['bot pull_request_review even with Review: line', {
        run_id: '104',
        event_name: 'pull_request_review',
        event: { pull_request: { number: 42, state: 'open' }, review: { body: 'Review: approved\nReviewer: Devin @ abc1234', user: { type: 'Bot' }, author_association: 'NONE' } },
      }],
      ['untrusted contributor pull_request_review', {
        run_id: '105',
        event_name: 'pull_request_review',
        event: { pull_request: { number: 42, state: 'open' }, review: { body: 'Review: approved\nReviewer: Codex @ abc1234', user: { type: 'User' }, author_association: 'CONTRIBUTOR' } },
      }],
      ['closed PR pull_request_review', {
        run_id: '106',
        event_name: 'pull_request_review',
        event: { pull_request: { number: 42, state: 'closed' }, review: { body: 'Review: approved\nReviewer: Antigravity @ abc1234', user: { type: 'User' }, author_association: 'OWNER' } },
      }],
      ['non-PR issue_comment', {
        run_id: '107',
        event_name: 'issue_comment',
        event: { issue: { number: 42, state: 'open', pull_request: null }, comment: { body: 'Review: approved', user: { type: 'User' }, author_association: 'OWNER' } },
      }],
      ['bot issue_comment on PR', {
        run_id: '108',
        event_name: 'issue_comment',
        event: { issue: { number: 42, state: 'open', pull_request: {} }, comment: { body: 'Review: approved', user: { type: 'Bot' }, author_association: 'NONE' } },
      }],
      ['untrusted issue_comment on PR', {
        run_id: '109',
        event_name: 'issue_comment',
        event: { issue: { number: 42, state: 'open', pull_request: {} }, comment: { body: 'Review: approved', user: { type: 'User' }, author_association: 'FIRST_TIME_CONTRIBUTOR' } },
      }],
      ['empty issue_comment on PR', {
        run_id: '110',
        event_name: 'issue_comment',
        event: { issue: { number: 42, state: 'open', pull_request: {} }, comment: { body: '', user: { type: 'User' }, author_association: 'OWNER' } },
      }],
      ['casual discussion issue_comment on PR', {
        run_id: '111',
        event_name: 'issue_comment',
        event: { issue: { number: 42, state: 'open', pull_request: {} }, comment: { body: 'Pushed a fix, thanks!', user: { type: 'User' }, author_association: 'OWNER' } },
      }],
      ['title-only pull_request_target edited', {
        run_id: '112',
        event_name: 'pull_request_target',
        event: { action: 'edited', pull_request: { number: 42, state: 'open' }, changes: { title: { from: 'old' } } },
      }],
      ['closed PR base retarget', {
        run_id: '113',
        event_name: 'pull_request_target',
        event: { action: 'edited', pull_request: { number: 42, state: 'closed' }, changes: { base: { ref: { from: 'main' } } } },
      }],
      ['closed PR opened', {
        run_id: '114',
        event_name: 'pull_request_target',
        event: { action: 'opened', pull_request: { number: 42, state: 'closed' } },
      }],
      ['closed PR body edit', {
        run_id: '115',
        event_name: 'pull_request_target',
        event: { action: 'edited', pull_request: { number: 42, state: 'closed' }, changes: { body: { from: 'old' } } },
      }],
    ]) {
      const res = evalCase(github)
      assert.equal(res.runs, false, `pr-triage-labels must skip: ${label}`)
      assert.equal(res.group, `pr-triage-noop-${github.run_id}`, `pr-triage-labels must isolate skipped event in noop lane: ${label}`)
    }

    // Valid verdicts across all supported Review:/Review： formats and trusted associations must run in pr-triage-labels-<num>.
    for (const [label, github, expectedGroup] of [
      ['OWNER pull_request_review with Review: approved', {
        run_id: '201',
        event_name: 'pull_request_review',
        event: { pull_request: { number: 42, state: 'open' }, review: { body: 'Review: approved\nReviewer: Antigravity (Neon) @ abc1234', user: { type: 'User' }, author_association: 'OWNER' } },
      }, 'pr-triage-labels-42'],
      ['COLLABORATOR pull_request_review with bold Review**: changes-requested', {
        run_id: '202',
        event_name: 'pull_request_review',
        event: { pull_request: { number: 42, state: 'open' }, review: { body: '**Review**: changes-requested\n**Reviewer**: Antigravity (Helium) @ abc1234', user: { type: 'User' }, author_association: 'COLLABORATOR' } },
      }, 'pr-triage-labels-42'],
      ['MEMBER issue_comment with full-width colon Review：待复审', {
        run_id: '203',
        event_name: 'issue_comment',
        event: { issue: { number: 42, state: 'open', pull_request: {} }, comment: { body: 'Review：待复审', user: { type: 'User' }, author_association: 'MEMBER' } },
      }, 'pr-triage-labels-42'],
      ['OWNER issue_comment with Independent Review:', {
        run_id: '204',
        event_name: 'issue_comment',
        event: { issue: { number: 42, state: 'open', pull_request: {} }, comment: { body: '- **Independent Review:** needs-decision\n- **Reviewer:** Codex @ abc1234', user: { type: 'User' }, author_association: 'OWNER' } },
      }, 'pr-triage-labels-42'],
      ['open PR opened', {
        run_id: '205',
        event_name: 'pull_request_target',
        event: { action: 'opened', pull_request: { number: 42, state: 'open' } },
      }, 'pr-triage-labels-42'],
      ['open PR synchronize', {
        run_id: '206',
        event_name: 'pull_request_target',
        event: { action: 'synchronize', pull_request: { number: 42, state: 'open' } },
      }, 'pr-triage-labels-42'],
      ['open PR body edit', {
        run_id: '207',
        event_name: 'pull_request_target',
        event: { action: 'edited', pull_request: { number: 42, state: 'open' }, changes: { body: { from: 'old' } } },
      }, 'pr-triage-labels-42'],
      ['open PR base retarget uses dedicated retarget lane', {
        run_id: '208',
        event_name: 'pull_request_target',
        event: { action: 'edited', pull_request: { number: 42, state: 'open' }, changes: { base: { ref: { from: 'main' } } } },
      }, 'pr-triage-retarget-42'],
      ['open PR edited with both body and base changes routes to retarget lane', {
        run_id: '209',
        event_name: 'pull_request_target',
        event: { action: 'edited', pull_request: { number: 42, state: 'open' }, changes: { body: { from: 'old' }, base: { ref: { from: 'main' } } } },
      }, 'pr-triage-retarget-42'],
    ]) {
      const res = evalCase(github)
      assert.equal(res.runs, true, `pr-triage-labels must run: ${label}`)
      assert.equal(res.group, expectedGroup, `pr-triage-labels concurrency lane mismatch: ${label}`)
    }
  })

  it('filters pr-merge-guard.yml non-base edits, unrelated labels, and closed PRs while keeping guard labels, milestones, synchronize, and base retargets', async () => {
    const wf = loadWorkflow('pr-merge-guard.yml')
    const guardJob = wf.jobs['evaluate-merge-guard']
    const jobIf = guardJob.if
    const groupExpr = wf.concurrency.group
    assert.ok(jobIf, 'pr-merge-guard.yml must define evaluate-merge-guard.if')
    assert.ok(groupExpr, 'pr-merge-guard.yml must define concurrency.group')

    // Structural consistency: concurrency.group's active condition clauses must stay identical to
    // jobs.evaluate-merge-guard.if after whitespace normalization so the two expressions never drift.
    const normalizedGuardGroup = normalizeGithubExpr(groupExpr)
    const guardGroupMatch = /^(.+?) && 'pr-merge-guard-milestone' \|\| (.+?) && format\('pr-merge-guard-pr-\{0\}', github\.event\.pull_request\.number\) \|\| format\('pr-merge-guard-noop-\{0\}', github\.run_id\)$/u.exec(normalizedGuardGroup)
    assert.ok(guardGroupMatch, `pr-merge-guard.yml concurrency.group structure changed unexpectedly: ${normalizedGuardGroup}`)
    assert.equal(
      `${guardGroupMatch[1]} || ${guardGroupMatch[2]}`,
      normalizeGithubExpr(jobIf),
      'pr-merge-guard.yml concurrency.group active clauses must match jobs.evaluate-merge-guard.if after whitespace normalization',
    )

    const { PRODUCT_OK_LABEL, UI_SLOT_APPROVED_LABEL } = await import(
      pathToFileURL(join(REPO_ROOT, 'scripts', 'check-release-milestone.mjs')).href
    )

    const evalCase = (github) => ({
      runs: Boolean(evalGithubExpression(jobIf, { github })),
      group: evalGithubExpression(groupExpr, { github }),
    })

    // Irrelevant edits, non-guard labels, and closed PR events must skip AND land in the isolated noop lane (leaving the HEAD commit status intact).
    for (const [label, github] of [
      ['title-only edit', {
        run_id: '301',
        event_name: 'pull_request_target',
        event: { action: 'edited', pull_request: { number: 99, state: 'open' }, changes: { title: { from: 'old' } } },
      }],
      ['body-only edit', {
        run_id: '302',
        event_name: 'pull_request_target',
        event: { action: 'edited', pull_request: { number: 99, state: 'open' }, changes: { body: { from: 'old' } } },
      }],
      ['unrelated label agent/antigravity', {
        run_id: '303',
        event_name: 'pull_request_target',
        event: { action: 'labeled', pull_request: { number: 99, state: 'open' }, label: { name: 'agent/antigravity' } },
      }],
      ['unrelated label review/approved', {
        run_id: '304',
        event_name: 'pull_request_target',
        event: { action: 'labeled', pull_request: { number: 99, state: 'open' }, label: { name: 'review/approved' } },
      }],
      ['unrelated unlabel reviewed-by/antigravity', {
        run_id: '305',
        event_name: 'pull_request_target',
        event: { action: 'unlabeled', pull_request: { number: 99, state: 'open' }, label: { name: 'reviewed-by/antigravity' } },
      }],
      ['unrelated label ci/full-package', {
        run_id: '306',
        event_name: 'pull_request_target',
        event: { action: 'labeled', pull_request: { number: 99, state: 'open' }, label: { name: 'ci/full-package' } },
      }],
      ['closed PR labeled with needs-product-ok', {
        run_id: '307',
        event_name: 'pull_request_target',
        event: { action: 'labeled', pull_request: { number: 99, state: 'closed' }, label: { name: PRODUCT_OK_LABEL } },
      }],
      ['closed PR milestoned', {
        run_id: '308',
        event_name: 'pull_request_target',
        event: { action: 'milestoned', pull_request: { number: 99, state: 'closed' } },
      }],
    ]) {
      const res = evalCase(github)
      assert.equal(res.runs, false, `pr-merge-guard must skip: ${label}`)
      assert.equal(res.group, `pr-merge-guard-noop-${github.run_id}`, `pr-merge-guard must isolate skipped event in noop lane: ${label}`)
    }

    // Every input that evaluatePrMergeGuard reads must still trigger the job in the active PR or milestone lane.
    for (const [label, github, expectedGroup] of [
      ['opened', {
        run_id: '401',
        event_name: 'pull_request_target',
        event: { action: 'opened', pull_request: { number: 99, state: 'open' } },
      }, 'pr-merge-guard-pr-99'],
      ['reopened', {
        run_id: '402',
        event_name: 'pull_request_target',
        event: { action: 'reopened', pull_request: { number: 99, state: 'open' } },
      }, 'pr-merge-guard-pr-99'],
      ['synchronize', {
        run_id: '403',
        event_name: 'pull_request_target',
        event: { action: 'synchronize', pull_request: { number: 99, state: 'open' } },
      }, 'pr-merge-guard-pr-99'],
      ['milestoned', {
        run_id: '404',
        event_name: 'pull_request_target',
        event: { action: 'milestoned', pull_request: { number: 99, state: 'open' } },
      }, 'pr-merge-guard-pr-99'],
      ['demilestoned', {
        run_id: '405',
        event_name: 'pull_request_target',
        event: { action: 'demilestoned', pull_request: { number: 99, state: 'open' } },
      }, 'pr-merge-guard-pr-99'],
      ['base retarget edit', {
        run_id: '406',
        event_name: 'pull_request_target',
        event: { action: 'edited', pull_request: { number: 99, state: 'open' }, changes: { base: { ref: { from: 'main' } } } },
      }, 'pr-merge-guard-pr-99'],
      [`labeled ${PRODUCT_OK_LABEL}`, {
        run_id: '407',
        event_name: 'pull_request_target',
        event: { action: 'labeled', pull_request: { number: 99, state: 'open' }, label: { name: PRODUCT_OK_LABEL } },
      }, 'pr-merge-guard-pr-99'],
      [`unlabeled ${PRODUCT_OK_LABEL} (case-insensitive)`, {
        run_id: '408',
        event_name: 'pull_request_target',
        event: { action: 'unlabeled', pull_request: { number: 99, state: 'open' }, label: { name: PRODUCT_OK_LABEL.toUpperCase() } },
      }, 'pr-merge-guard-pr-99'],
      [`labeled ${UI_SLOT_APPROVED_LABEL}`, {
        run_id: '409',
        event_name: 'pull_request_target',
        event: { action: 'labeled', pull_request: { number: 99, state: 'open' }, label: { name: UI_SLOT_APPROVED_LABEL } },
      }, 'pr-merge-guard-pr-99'],
      [`unlabeled ${UI_SLOT_APPROVED_LABEL}`, {
        run_id: '410',
        event_name: 'pull_request_target',
        event: { action: 'unlabeled', pull_request: { number: 99, state: 'open' }, label: { name: UI_SLOT_APPROVED_LABEL } },
      }, 'pr-merge-guard-pr-99'],
      ['milestone event', {
        run_id: '411',
        event_name: 'milestone',
        event: { action: 'closed', milestone: { title: 'v0.5.0' } },
      }, 'pr-merge-guard-milestone'],
      ['labeled Needs-Product-Ok (mixed-case)', {
        run_id: '412',
        event_name: 'pull_request_target',
        event: { action: 'labeled', pull_request: { number: 99, state: 'open' }, label: { name: 'Needs-Product-Ok' } },
      }, 'pr-merge-guard-pr-99'],
      ['edited with empty changes.base object alongside changes.title', {
        run_id: '413',
        event_name: 'pull_request_target',
        event: { action: 'edited', pull_request: { number: 99, state: 'open' }, changes: { title: { from: 'old' }, base: {} } },
      }, 'pr-merge-guard-pr-99'],
    ]) {
      const res = evalCase(github)
      assert.equal(res.runs, true, `pr-merge-guard must run: ${label}`)
      assert.equal(res.group, expectedGroup, `pr-merge-guard concurrency lane mismatch: ${label}`)
    }
  })
})
