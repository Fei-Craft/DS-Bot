import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import {
  bundleClient,
  bundleDeepViewRich,
  bundleOffice,
  bundleReleaseNotes,
  bundleTargets,
  checkCommittedTargets,
  isMainEntry,
  runCheck,
} from '../scripts/build-client.mjs'

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const committed = () => readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const committedDeepViewRich = () => readFileSync(new URL('../assets/deep-view-rich.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const committedOffice = () => readFileSync(new URL('../office.js', import.meta.url), 'utf8')
const committedReleaseNotes = () => readFileSync(new URL('../src/shared/release-notes-generated.js', import.meta.url), 'utf8')

test('release-notes-generated.js is the build of release-notes.json and CHANGELOG.md', () => {
  assert.equal(bundleReleaseNotes(), committedReleaseNotes(), 'release-notes-generated.js is stale: run `npm run build` and commit it')
})

test('client.js is the build of src/client', async () => {
  assert.equal(await bundleClient(), committed(), 'client.js is stale: run `npm run build` and commit it')
})

test('office.js is the build of src/office', async () => {
  assert.equal(await bundleOffice(), committedOffice(), 'office.js is stale: run `npm run build` and commit it')
})

test('bundleTargets builds client, deep-view-rich, and office in parallel with byte-identical output and --check exits 0', async () => {
  const [next, rich, office] = await bundleTargets()
  assert.equal(next, committed(), 'parallel bundleClient output must match committed client.js')
  assert.equal(rich, committedDeepViewRich(), 'parallel bundleDeepViewRich output must match committed assets/deep-view-rich.js')
  assert.equal(office, committedOffice(), 'parallel bundleOffice output must match committed office.js')

  const check = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'build-client.mjs'), '--check'], {
    cwd: PLUGIN_ROOT,
    encoding: 'utf8',
  })
  assert.equal(check.status, 0, `build-client.mjs --check failed: ${check.stderr || check.stdout}`)
})

test('build-client --check accepts CRLF-serialized outputs and fails when actual JS content drifts', async () => {
  const toCrlf = (text) => text.replace(/\r?\n/g, '\r\n')
  const [next, rich, office] = await bundleTargets()
  const releaseNotes = bundleReleaseNotes()

  const dir = mkdtempSync(join(tmpdir(), 'dsb-build-client-crlf-'))
  try {
    const paths = {
      releaseNotes: join(dir, 'release-notes-generated.js'),
      client: join(dir, 'client.js'),
      deepViewRich: join(dir, 'deep-view-rich.js'),
      office: join(dir, 'office.js'),
    }
    const crlfNotes = toCrlf(releaseNotes)
    const crlfClient = toCrlf(next)
    const crlfRich = toCrlf(rich)
    const crlfOffice = toCrlf(office)
    assert.ok(crlfRich.includes('\r\n'), 'expected CRLF line endings in serialized fixture')
    writeFileSync(paths.releaseNotes, crlfNotes, 'utf8')
    writeFileSync(paths.client, crlfClient, 'utf8')
    writeFileSync(paths.deepViewRich, crlfRich, 'utf8')
    writeFileSync(paths.office, crlfOffice, 'utf8')

    const clean = await runCheck(paths)
    assert.equal(clean.ok, true, `expected CRLF-serialized bundles to pass --check, got stale: ${clean.stale.join(', ')}`)
    assert.deepEqual(clean.stale, [])

    // Mutate actual JS content while preserving CRLF line endings: --check must fail.
    writeFileSync(paths.deepViewRich, `${crlfRich}// drifted\r\n`, 'utf8')
    const drifted = await runCheck(paths)
    assert.equal(drifted.ok, false, 'drifted JS content must fail --check even with CRLF')
    assert.deepEqual(drifted.stale, ['assets/deep-view-rich.js'])

    // Missing output file must also be reported stale.
    const missing = checkCommittedTargets([
      { label: 'missing.js', outFile: join(dir, 'does-not-exist.js'), built: 'export {}\n' },
    ])
    assert.deepEqual(missing, ['missing.js'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bundleTargets rethrows a single error and throws AggregateError when multiple async or sync targets fail', async () => {
  const singleErr = new Error('only client failed')
  await assert.rejects(
    () => bundleTargets([
      () => Promise.reject(singleErr),
      () => Promise.resolve('rich'),
      () => Promise.resolve('office'),
    ]),
    (err) => err === singleErr,
  )

  const syncSingleErr = new Error('sync client failed')
  let siblingSettled = false
  await assert.rejects(
    () => bundleTargets([
      async () => {
        await Promise.resolve()
        siblingSettled = true
        return 'ok'
      },
      () => { throw syncSingleErr },
    ]),
    (err) => err === syncSingleErr,
  )
  assert.equal(siblingSettled, true, 'sibling async builder must settle when another builder throws synchronously')

  const errA = new Error('client failed')
  const errB = new Error('office failed')
  await assert.rejects(
    () => bundleTargets([
      () => Promise.reject(errA),
      () => Promise.resolve('rich'),
      () => Promise.reject(errB),
    ]),
    (err) => err instanceof AggregateError && err.errors.length === 2 && err.errors[0] === errA && err.errors[1] === errB,
  )

  const syncA = new Error('sync A failed')
  const syncB = new Error('sync B failed')
  let secondRan = false
  await assert.rejects(
    () => bundleTargets([
      () => { throw syncA },
      () => 'sync-ok',
      () => {
        secondRan = true
        throw syncB
      },
    ]),
    (err) => err instanceof AggregateError && err.errors.length === 2 && err.errors[0] === syncA && err.errors[1] === syncB,
  )
  assert.equal(secondRan, true, 'subsequent builders must still execute after an earlier synchronous throw')

  const asyncErr = new Error('async failed')
  const mixedSyncErr = new Error('mixed sync failed')
  let asyncOkSettled = false
  await assert.rejects(
    () => bundleTargets([
      () => Promise.reject(asyncErr),
      async () => {
        await Promise.resolve()
        asyncOkSettled = true
        return 'ok'
      },
      () => { throw mixedSyncErr },
    ]),
    (err) => err instanceof AggregateError && err.errors.length === 2 && err.errors[0] === asyncErr && err.errors[1] === mixedSyncErr,
  )
  assert.equal(asyncOkSettled, true, 'mixed async/sync failures must settle all sibling builders before rejecting')
})

test('isMainEntry resolves symlinks and win32 case differences so symlinked CLI calls run --check', () => {
  const scriptPath = join(PLUGIN_ROOT, 'scripts', 'build-client.mjs')
  const scriptUrl = pathToFileURL(scriptPath).href
  assert.equal(isMainEntry(scriptPath, scriptUrl), true)
  assert.equal(isMainEntry(join(PLUGIN_ROOT, 'scripts', 'build-link.mjs'), scriptUrl), false)
  assert.equal(isMainEntry('', scriptUrl), false)
  assert.equal(
    isMainEntry(scriptPath.toUpperCase(), pathToFileURL(scriptPath.toLowerCase()).href, 'win32'),
    true,
    'win32 entrypoint comparison must be case-insensitive',
  )

  const dir = mkdtempSync(join(tmpdir(), 'dsb-build-client-link-'))
  try {
    const linkPath = join(dir, 'build-client-link.mjs')
    let linked = false
    try {
      symlinkSync(scriptPath, linkPath)
      linked = true
    } catch (err) {
      if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err
    }
    if (linked) {
      assert.equal(isMainEntry(linkPath, scriptUrl), true, 'symlinked argv[1] must match canonical script path')
      const res = spawnSync(process.execPath, [linkPath, '--check'], {
        cwd: PLUGIN_ROOT,
        encoding: 'utf8',
      })
      assert.equal(res.status, 0, `symlinked build-client.mjs --check failed: ${res.stderr || res.stdout}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('assets/deep-view-rich.js is fresh and instantiates FlowView, MathView, and MapView with react/jsx-runtime', async () => {
  const source = committedDeepViewRich()
  assert.equal(await bundleDeepViewRich(), source, 'assets/deep-view-rich.js is stale: run `npm run build` and commit it')
  const sandbox = { globalThis: null, self: null, window: null, navigator: { userAgent: '' }, document: { createElement: () => ({ style: {} }) }, URL, Math, Object, Array, String, Number, Boolean, Symbol, Map, Set, WeakMap, WeakSet, Promise, RegExp, Date, JSON, Error, TypeError, RangeError, Float32Array, Float64Array, Int32Array, Uint8Array, Uint16Array, Uint32Array, ArrayBuffer, DataView, console, setTimeout, clearTimeout }
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  sandbox.window = sandbox
  runInNewContext(source, sandbox)
  assert.equal(typeof sandbox.__dsBotDeepViewRich__, 'function')

  const react = {
    Component: class {},
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    forwardRef: fn => fn,
    memo: fn => fn,
    createContext: initial => ({ value: initial, Provider: () => null }),
    useContext: ctx => ctx.value,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: make => make(),
    useCallback: fn => fn,
    useRef: current => ({ current }),
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
  }
  const jsx = (type, props, key) => react.createElement(type, key !== undefined ? { ...(props ?? {}), key } : props)
  const jsxRuntime = { Fragment: react.Fragment, jsx, jsxs: jsx, jsxDEV: jsx }
  const requested = []
  const mod = sandbox.__dsBotDeepViewRich__((id) => {
    requested.push(id)
    if (id === 'react') return react
    if (id === 'react-dom') return { createPortal: node => node, flushSync: fn => fn() }
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return jsxRuntime
    throw new Error(`unexpected external module ${id}`)
  })
  assert.equal(typeof mod.FlowView, 'function')
  assert.equal(typeof mod.MathView, 'function')
  assert.equal(typeof mod.MapView, 'function')
  assert.ok(requested.includes('react/jsx-runtime'))
})

// dsh runs client.js as a classic script that hands a factory to the module loader; the
// factory's `require` answers only the shell's platform modules.
test('client.js registers a factory that exports apply and inject', () => {
  const registrations = []
  runInNewContext(committed(), { window: { __ModuleLoader__: { load: registration => registrations.push(registration) } } })
  assert.equal(registrations.length, 1)
  const [{ id, factory, ...rest }] = registrations
  assert.equal(id, 'ds-bot')
  assert.deepEqual(Object.keys(rest), [])

  const requested = []
  const platform = {
    'react': { Component: class {}, createElement: () => null, Fragment: Symbol('Fragment'), useState: initial => [initial, () => {}], useEffect: () => {}, useMemo: make => make(), useCallback: fn => fn, useRef: current => ({ current }), useId: () => 'id', useSyncExternalStore: (sub, get) => get(), createContext: initial => ({ value: initial, Provider: () => null }), useContext: ctx => ctx.value },
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
  }
  const exports = factory((specifier) => {
    requested.push(specifier)
    if (!(specifier in platform)) throw new Error(`no platform module ${specifier}`)
    return platform[specifier]
  })
  assert.deepEqual([...new Set(requested)].sort(), Object.keys(platform).sort())
  assert.equal(Object.prototype.toString.call(exports), '[object Module]')
  assert.deepEqual(Object.keys(exports), ['apply', 'inject'])
  assert.equal(typeof exports.apply, 'function')
  // No `configForms`: the client never writes the user's DSH settings, such as the
  // work-details mode it once held at `verbose`.
  assert.deepEqual(Array.from(exports.inject), ['sessions', 'uiWorkspace', 'uiConversation', 'uiSession', 'slots', 'theme', 'layout'])
})
