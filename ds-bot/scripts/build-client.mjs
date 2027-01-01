// Builds client.js, the browser half, from the modules in src/client.
//
//   node scripts/build-client.mjs           writes client.js
//   node scripts/build-client.mjs --check   exits 1 when client.js differs from a fresh build
//
// client.js is committed, so `link:` and git installs need no build step. dsh loads it as
// a classic script; the wrapper mirrors packages/client/tsdown.client.ts in
// deepseek-harness: `require` resolves the shell-seeded platform modules (react,
// react-dom, ui-primitives, ...), which therefore stay external.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { generateReleaseNotesModule, RELEASE_NOTES_OUTPUT } from './build-release-notes.mjs'
import { LOCALE_CHUNK_KEYS, LOCALE_GLOBAL_KEY, localeAssetFile } from '../src/shared/locale-assets.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const OUTPUT = join(PLUGIN, 'client.js')
const DEEP_VIEW_RICH_OUTPUT = join(PLUGIN, 'assets', 'deep-view-rich.js')
const LOCALES_OUTPUT_DIR = join(PLUGIN, 'assets', 'locales')
const RICH_LAZY_PLUGIN = join(PLUGIN, 'src', 'deep-view', 'react', 'rich-lazy-plugin.jsx')
const PLATFORM_MODULES = ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives']
const LOCALE_IMPORT_FILTER = /^\.\/locales\/(zh|zh-tw|ja|ko|es|fr|de)\.js$/

export function bundleReleaseNotes() {
  return generateReleaseNotesModule()
}

export async function bundleClient() {
  const result = await build({
    // Region comments name sources relative to the plugin, wherever the script runs from.
    absWorkingDir: PLUGIN,
    preserveSymlinks: true,
    entryPoints: ['src/client/index.js'],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    external: PLATFORM_MODULES,
    // Every source declaration ships, used or not, as in the hand-written bundle.
    treeShaking: false,
    // Readable for debugging in the browser: no minification, and Chinese text stays text.
    charset: 'utf8',
    write: false,
    logLevel: 'silent',
    // Keep heavy visual vendors (Flow/Math/Map) and non-English locale packs out of eager
    // `client.js`; they load on demand from `/api/bot/deep-view-rich.js` and `/api/bot/locales/`.
    plugins: [{
      name: 'ds-bot-deep-view-rich-split',
      setup(bundler) {
        bundler.onResolve({ filter: /^\.\/rich-lazy\.jsx$/ }, (args) => {
          if (args.importer.replaceAll('\\', '/').includes('/src/deep-view/')) {
            return { path: RICH_LAZY_PLUGIN }
          }
          return null
        })
      },
    }, {
      name: 'ds-bot-locales-split',
      setup(bundler) {
        bundler.onResolve({ filter: LOCALE_IMPORT_FILTER }, (args) => {
          if (args.importer.replaceAll('\\', '/').endsWith('/src/client/i18n.js')) {
            return { path: args.path, namespace: 'ds-bot-locale-stub' }
          }
          return null
        })
        bundler.onLoad({ filter: /.*/, namespace: 'ds-bot-locale-stub' }, (args) => ({
          contents: `throw new Error(${JSON.stringify(`Locale module ${args.path} is loaded on demand via /api/bot/locales/`)})`,
          loader: 'js',
        }))
      },
    }],
  })
  if (result.warnings.length > 0) throw new Error(`esbuild warnings:\n${result.warnings.map(warning => warning.text).join('\n')}`)
  if (result.outputFiles.length !== 1) throw new Error(`bundleClient expected 1 output file, got ${result.outputFiles.length}`)
  return [
    '// Generated from src/client by `npm run build` (scripts/build-client.mjs). Do not edit by hand.',
    'window.__ModuleLoader__.load({',
    '  id: \'ds-bot\',',
    '  factory: (require) => {',
    'const module = { exports: {} }',
    result.outputFiles[0].text.trimEnd(),
    // The loader gets a plain exports object tagged as a module, as the tsdown preset
    // emits, rather than esbuild's getter-based `__esModule` object.
    'return Object.defineProperty({ ...module.exports }, Symbol.toStringTag, { value: \'Module\' })',
    '  },',
    '})',
    '',
  ].join('\n')
}

const OFFICE_OUTPUT = join(PLUGIN, 'office.js')

export async function bundleDeepViewRich() {
  const result = await build({
    absWorkingDir: PLUGIN,
    preserveSymlinks: true,
    entryPoints: ['src/deep-view/react/rich-bundle.js'],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    external: ['react', 'react-dom'],
    minify: true,
    treeShaking: true,
    charset: 'utf8',
    write: false,
    logLevel: 'silent',
  })
  if (result.warnings.length > 0) throw new Error(`esbuild warnings:\n${result.warnings.map(warning => warning.text).join('\n')}`)
  if (result.outputFiles.length !== 1) throw new Error(`bundleDeepViewRich expected 1 output file, got ${result.outputFiles.length}`)
  return [
    '// Generated from src/deep-view/react/rich-bundle.js by `npm run build` (scripts/build-client.mjs). Do not edit by hand.',
    'globalThis.__dsBotDeepViewRich__ = (require) => {',
    'const module = { exports: {} }',
    result.outputFiles[0].text.trimEnd(),
    'return module.exports',
    '}',
    '',
  ].join('\n')
}

export async function bundleOffice() {
  const result = await build({
    absWorkingDir: PLUGIN,
    preserveSymlinks: true,
    entryPoints: ['src/office/cli.js'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    charset: 'utf8',
    write: false,
    logLevel: 'silent',
    banner: {
      js: '#!/usr/bin/env node\n// Generated from src/office by `npm run build` (scripts/build-client.mjs). Do not edit by hand.',
    },
  })
  if (result.warnings.length > 0) throw new Error(`esbuild warnings:\n${result.warnings.map(warning => warning.text).join('\n')}`)
  if (result.outputFiles.length !== 1) throw new Error(`bundleOffice expected 1 output file, got ${result.outputFiles.length}`)
  return result.outputFiles[0].text
}

export async function bundleLocale(chunkKey) {
  const entry = `src/client/locales/${localeAssetFile(chunkKey)}`
  const result = await build({
    absWorkingDir: PLUGIN,
    preserveSymlinks: true,
    entryPoints: [entry],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    treeShaking: true,
    charset: 'utf8',
    write: false,
    logLevel: 'silent',
  })
  if (result.warnings.length > 0) throw new Error(`esbuild warnings (${chunkKey}):\n${result.warnings.map(warning => warning.text).join('\n')}`)
  if (result.outputFiles.length !== 1) throw new Error(`bundleLocale(${chunkKey}) expected 1 output file, got ${result.outputFiles.length}`)
  return [
    `// Generated from ${entry} by \`npm run build\` (scripts/build-client.mjs). Do not edit by hand.`,
    `(globalThis.${LOCALE_GLOBAL_KEY} ??= {})[${JSON.stringify(chunkKey)}] = (() => {`,
    'const module = { exports: {} }',
    result.outputFiles[0].text.trimEnd(),
    'return module.exports',
    '})()',
    '',
  ].join('\n')
}

export async function bundleLocales() {
  const entries = await Promise.all(LOCALE_CHUNK_KEYS.map(async chunkKey => [chunkKey, await bundleLocale(chunkKey)]))
  return Object.fromEntries(entries)
}

function writeIfChanged(path, content) {
  try {
    if (readFileSync(path, 'utf8') === content) return
  } catch { /* missing file will be created */ }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const releaseNotes = bundleReleaseNotes()
  if (process.argv.includes('--check')) {
    let currentNotes = null, current = null, currentRich = null, currentOffice = null
    try { currentNotes = readFileSync(RELEASE_NOTES_OUTPUT, 'utf8') } catch { /* missing counts as stale */ }
    const next = await bundleClient()
    const rich = await bundleDeepViewRich()
    const office = await bundleOffice()
    const locales = await bundleLocales()
    try { current = readFileSync(OUTPUT, 'utf8') } catch { /* missing counts as stale */ }
    try { currentRich = readFileSync(DEEP_VIEW_RICH_OUTPUT, 'utf8') } catch { /* missing counts as stale */ }
    try { currentOffice = readFileSync(OFFICE_OUTPUT, 'utf8') } catch { /* missing counts as stale */ }
    let localesStale = false
    for (const chunkKey of LOCALE_CHUNK_KEYS) {
      let currentLocale = null
      try { currentLocale = readFileSync(join(LOCALES_OUTPUT_DIR, localeAssetFile(chunkKey)), 'utf8') } catch { /* missing counts as stale */ }
      if (currentLocale !== locales[chunkKey]) {
        localesStale = true
        break
      }
    }
    if (currentNotes !== releaseNotes || current !== next || currentRich !== rich || currentOffice !== office || localesStale) {
      console.error('release-notes-generated.js, client.js, assets/deep-view-rich.js, assets/locales/*.js or office.js is stale: run `npm run build` in ds-bot and commit the result')
      process.exit(1)
    }
  } else {
    writeIfChanged(RELEASE_NOTES_OUTPUT, releaseNotes)
    const next = await bundleClient()
    const rich = await bundleDeepViewRich()
    const office = await bundleOffice()
    const locales = await bundleLocales()
    writeIfChanged(OUTPUT, next)
    writeIfChanged(DEEP_VIEW_RICH_OUTPUT, rich)
    writeIfChanged(OFFICE_OUTPUT, office)
    for (const chunkKey of LOCALE_CHUNK_KEYS) {
      writeIfChanged(join(LOCALES_OUTPUT_DIR, localeAssetFile(chunkKey)), locales[chunkKey])
    }
  }
}
