import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build as esbuild } from 'esbuild'
import { defineConfig } from 'vite'
import { scaleCss } from '../ds-bot/src/client/css-scale.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const clientDir = resolve(here, '../ds-bot/src/client')
const primitives = fileURLToPath(new URL('./ui/src/primitives.js', import.meta.url))
const dshClientStoreCompat = fileURLToPath(new URL('./ui/src/dsh-client-store-compat.js', import.meta.url))
const dshPrimitivesShims = fileURLToPath(new URL('./ui/src/dsh-primitives-shims.js', import.meta.url))
const lazySettingsEntry = fileURLToPath(new URL('./ui/src/settings-entry-lazy.js', import.meta.url))
const lazySettingsPages = fileURLToPath(new URL('./ui/src/settings-pages-lazy.js', import.meta.url))
const lazyClientDir = fileURLToPath(new URL('./ui/src/lazy-client/', import.meta.url))
const APP_UI_SRC_CSS = /\/app\/ui\/src\/[^/]+\.css(?:\?.*)?$/

// Scale static app/ui/src/*.css border-radius and px typography with --bt-r and --bt-fs
// so Appearance → Corner radius and Font size affect desktop-owned chrome too.
const scaleAppCss = {
  name: 'ds-bot-scale-css',
  enforce: 'pre',
  transform(code, id) {
    const norm = id.replaceAll('\\', '/')
    if (!APP_UI_SRC_CSS.test(norm)) return null
    return { code: scaleCss(code), map: null }
  },
}

// The window's Markdown pipeline only parses (mdast → hast → React); nothing ever
// serializes mdast back to Markdown source. `remark-gfm`/`remark-math` register their
// toMarkdown extensions through single-file plugin entry points, which defeats tree
// shaking and drags the whole mdast-util-to-markdown serialization chain (plus the gfm
// serializer helpers) into the eager vendor chunk as dead weight. Rewriting the two
// plugin modules to skip the toMarkdown registration lets rolldown shake that entire
// subtree; parsing behavior is unchanged because the registrations are only ever read
// by unified's stringify path, which no plugin in this build uses. The guard fails the
// build loudly if an upstream upgrade reshapes these files so the strip is re-reviewed
// instead of silently breaking or silently no-oping.
const REMARK_PARSE_ONLY_STRIPS = new Map([
  [/node_modules\/remark-gfm\/lib\/index\.js$/, 'toMarkdownExtensions.push(gfmToMarkdown(settings))'],
  [/node_modules\/remark-math\/lib\/index\.js$/, 'toMarkdownExtensions.push(mathToMarkdown(settings))'],
])
const markdownParseOnly = {
  name: 'ds-bot-markdown-parse-only',
  enforce: 'pre',
  transform(code, id) {
    const norm = id.replaceAll('\\', '/')
    for (const [pattern, line] of REMARK_PARSE_ONLY_STRIPS) {
      if (!pattern.test(norm)) continue
      if (!code.includes(line)) {
        throw new Error(
          `markdownParseOnly: expected ${JSON.stringify(line)} in ${norm}; ` +
          'the upstream plugin layout changed, re-review this tree-shaking strip.',
        )
      }
      // Dropping the registration leaves the plugin's `gfmToMarkdown`/`mathToMarkdown`
      // import unreferenced, so rolldown shakes the serialization export — and with it
      // the whole mdast-util-to-markdown dependency subtree.
      return { code: code.replace(line, ''), map: null }
    }
    return null
  },
}
const appResolved = new Map([
  ['@deepseek-ai/dsh-client-store', dshClientStoreCompat],
  ['@deepseek-ai/dsh-llm/assistant-stream', fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))],
  ['@deepseek-ai/dsh-util-values', fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))],
  ['qrcode-generator', fileURLToPath(import.meta.resolve('qrcode-generator'))],
  ['deep-view/react', fileURLToPath(import.meta.resolve('deep-view/react'))],
  ['deep-view/core', fileURLToPath(import.meta.resolve('deep-view/core'))],
])
const DSH_PRIMITIVES_SHIMMED_IMPORTS = new Set([
  'clsx',
  'anser',
  'simple-icons',
  'shiki/core',
  'shiki/engine/javascript',
  '@shikijs/langs/typescript',
  '@shikijs/langs/shellscript',
  '@shikijs/langs/json',
])

// Scoped desktop lazy aliases: redirect heavy optional modules ONLY when imported from
// cold-start eager files, while keeping direct imports inside lazy chunks and the DSH
// plugin bundle (`ds-bot/client.js`) completely unchanged.
// Note: `composer.js` and `composer-menus.js` now import pure `goal-model.js` instead of
// `goal.js`, so they no longer need eager aliases; if either adds a lazy-aliased import
// later, `first-load-bundle.test.mjs` and `frontend-perf-optimizations.test.mjs` catch any
// chunk leak or eager-bundle budget regression.
const EAGER_IMPORTERS = new Set([
  'ds-bot/src/client/mark.js',
  'ds-bot/src/client/cells.js',
  'ds-bot/src/client/composer.js',
  'ds-bot/src/client/header.js',
  'ds-bot/src/client/sidebar.js',
  'ds-bot/src/client/sidebar-rail-preview.js',
  'ds-bot/src/client/turn-error.js',
  'ds-bot/src/client/error-boundary.js',
  'ds-bot/src/client/transcript-tail.js',
  'app/ui/src/api.js',
  'app/ui/src/app.js',
  'app/ui/src/chat.js',
  'app/ui/src/chat-tail.js',
  'app/ui/src/composer-area.js',
  'app/ui/src/deepseek-account.js',
  'app/ui/src/session-chat.js',
  'app/ui/src/chat-transcript.js',
  'app/ui/src/tool-card.js',
  'app/ui/src/delivered-image.js',
  'app/ui/src/markdown-image.js',
  'app/ui/src/primitives.js',
  'app/ui/src/team.js',
])
const SCOPED_LAZY_ALIASES = new Map([
  ['avatar/live.js', resolve(lazyClientDir, 'avatar-live-lazy.js')],
  ['agent-badge.js', resolve(lazyClientDir, 'agent-badge-lazy.js')],
  ['btw.js', resolve(lazyClientDir, 'btw-lazy.js')],
  ['changes-card.js', resolve(lazyClientDir, 'changes-card-lazy.js')],
  ['handoff-card.js', resolve(lazyClientDir, 'handoff-card-lazy.js')],
  ['overlays.js', resolve(here, 'ui/src/overlays-lazy.js')],
  ['deep-view-blueprint.js', resolve(lazyClientDir, 'deep-view-lazy.js')],
  ['widget-cell.js', resolve(lazyClientDir, 'widget-cell-lazy.js')],
  ['connectors.js', resolve(lazyClientDir, 'connectors-lazy.js')],
  ['feedback.js', resolve(lazyClientDir, 'feedback-lazy.js')],
  ['file-save.js', resolve(lazyClientDir, 'file-save-lazy.js')],
  ['secret-card.js', resolve(lazyClientDir, 'secret-card-lazy.js')],
  ['computer.js', resolve(lazyClientDir, 'computer-lazy.js')],
  ['questions.js', resolve(lazyClientDir, 'questions-lazy.js')],
  ['learning-card.js', resolve(lazyClientDir, 'learning-card-lazy.js')],
  ['goal.js', resolve(lazyClientDir, 'goal-lazy.js')],
  ['member-status.js', resolve(lazyClientDir, 'member-status-lazy.js')],
  ['model-menu.js', resolve(lazyClientDir, 'model-menu-lazy.js')],
  ['paste-card.js', resolve(lazyClientDir, 'paste-card-lazy.js')],
  ['reading.js', resolve(lazyClientDir, 'reading-lazy.js')],
  ['side-app-card.js', resolve(lazyClientDir, 'side-app-card-lazy.js')],
  ['reload-recovery.js', resolve(lazyClientDir, 'reload-recovery-lazy.js')],
  ['approval-card.js', resolve(lazyClientDir, 'approval-tail-lazy.js')],
  ['speech.js', resolve(lazyClientDir, 'speech-lazy.js')],
  ['text-annotation.js', resolve(lazyClientDir, 'text-annotation-lazy.js')],
  ['todo-island.js', resolve(lazyClientDir, 'todo-island-lazy.js')],
  ['turn-error.js', resolve(lazyClientDir, 'turn-error-lazy.js')],
])
const UI_LAZY_ALIASES = new Map([
  ['approval-tail.js', resolve(lazyClientDir, 'approval-tail-lazy.js')],
  ['classic-controls.js', resolve(lazyClientDir, 'classic-lazy.js')],
  ['classic-feedback.js', resolve(lazyClientDir, 'classic-lazy.js')],
  ['classic-goal-island.js', resolve(lazyClientDir, 'classic-lazy.js')],
  ['classic-questions.js', resolve(lazyClientDir, 'classic-lazy.js')],
  ['classic-session-ui.js', resolve(lazyClientDir, 'classic-lazy.js')],
  ['classic-sidebar.js', resolve(lazyClientDir, 'classic-lazy.js')],
  ['browser-computer-tool-views.js', resolve(lazyClientDir, 'classic-lazy.js')],
  ['subagent-job-tool-views.js', resolve(lazyClientDir, 'classic-lazy.js')],
  ['subagent-viewer.js', resolve(lazyClientDir, 'classic-lazy.js')],
  ['delivered-image.js', resolve(lazyClientDir, 'delivered-image-lazy.js')],
  ['code-highlight.js', resolve(lazyClientDir, 'code-highlight-lazy.js')],
  ['composer-menus.js', resolve(lazyClientDir, 'composer-menus-lazy.js')],
  ['composer-rails.js', resolve(lazyClientDir, 'composer-rails-lazy.js')],
  ['failed-send-bar.js', resolve(lazyClientDir, 'failed-send-bar-lazy.js')],
  ['image-lightbox.js', resolve(lazyClientDir, 'image-lightbox-lazy.js')],
  ['queue-dock.js', resolve(lazyClientDir, 'queue-dock-lazy.js')],
  ['session-rare-rows.js', resolve(lazyClientDir, 'session-rare-rows-lazy.js')],
  ['tool-card.js', resolve(lazyClientDir, 'tool-card-lazy.js')],
  ['deepseek-account-modal.js', resolve(lazyClientDir, 'deepseek-account-modal-lazy.js')],
  ['upload.js', resolve(lazyClientDir, 'upload-lazy.js')],
])

const isEagerImporter = (importer) => {
  if (!importer) return false
  const norm = importer.replaceAll('\\', '/')
  for (const suffix of EAGER_IMPORTERS) {
    if (norm.endsWith(`/${suffix}`)) return true
  }
  return false
}

// All ds-bot static stylesheets extracted & pre-scaled at build time into Vite's static
// CSS asset in exact original cascade order. Breaks static JS imports from main.js into
// 30+ feature modules, eliminates runtime `scaleCss()` regex CPU and synchronous `<style>`
// tag creation on cold start, and guarantees zero missing/late CSS across every modal,
// dialog, switch, panel, widget, and settings page.
const EAGER_CSS_SPECS = [
  ['ui/index.js', ['UI_CSS']],
  ['styles.js', ['SHELL_CSS']],
  ['settings-shell.js', ['SETTINGS_SHELL_CSS']],
  ['sidebar.js', ['SIDEBAR_CSS', 'RETURN_CSS']],
  ['inbox.js', ['INBOX_CSS']],
  ['styles.js', ['CONVERSATION_CSS']],
  ['paste-card.js', ['PASTE_CSS']],
  ['opening.js', ['OPENING_CSS']],
  ['user-message.js', ['USER_MESSAGE_CSS']],
  ['widget-cell.js', ['WIDGET_CSS']],
  ['changes-card.js', ['CHANGES_CSS']],
  ['handoff-card.js', ['HANDOFF_CSS']],
  ['turn-error.js', ['TURN_ERROR_CSS']],
  ['queue-dock.js', ['QUEUE_CSS']],
  ['text-annotation.js', ['ANNOTATION_CSS']],
  ['secret-card.js', ['SECRET_CSS']],
  ['connectors.js', ['CONNECTOR_CSS']],
  ['model-menu.js', ['MODEL_CSS']],
  ['folder-menu.js', ['FOLDER_CSS']],
  ['permission-picker.js', ['PERMISSION_CSS']],
  ['bot-settings.js', ['BOT_SETTINGS_CSS']],
  ['agent-cards.js', ['AGENT_CARDS_CSS']],
  ['agent-preset-menu.js', ['AGENT_PRESET_CSS']],
  ['avatar-library.js', ['AVATAR_LIBRARY_CSS']],
  ['group-settings.js', ['GROUP_SETTINGS_CSS']],
  ['browser-pane.js', ['BROWSER_CSS']],
  ['computer.js', ['COMPUTER_CSS']],
  ['side-chat.js', ['SIDE_CSS']],
  ['side-app-styles.js', ['SIDE_APP_CSS']],
  ['goal.js', ['GOAL_CSS']],
  ['task-board.js', ['TASK_CSS']],
  ['group-delegations.js', ['DELEGATIONS_CSS']],
  ['learning-card.js', ['LEARNING_CSS']],
  ['schedules.js', ['SCHEDULE_CSS']],
  ['feedback.js', ['FEEDBACK_CSS']],
  ['privacy-page.js', ['PRIVACY_CSS']],
  ['member-status.js', ['MEMBER_CSS']],
  ['group-activity.js', ['GROUP_ACTIVITY_CSS']],
  ['approval-card.js', ['APPROVAL_CARD_CSS']],
]

const VIRTUAL_EAGER_CSS_ID = 'virtual:ds-bot-eager.css'
const RESOLVED_EAGER_CSS_ID = '\0virtual:ds-bot-eager.css'

async function extractEagerCss() {
  const { DEEP_VIEW_CSS = '' } = await import('deep-view/react')
  const entry = EAGER_CSS_SPECS
    .map(([file, names], i) => `import { ${names.join(', ')} } from ${JSON.stringify(resolve(clientDir, file))}; export const _${i} = [${names.join(', ')}];`)
    .join('\n')
  const result = await esbuild({
    stdin: { contents: entry, resolveDir: clientDir, loader: 'js' },
    bundle: true,
    metafile: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    treeShaking: true,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'deep-view/*', '@deepseek-ai/*', 'qrcode-generator'],
  })
  const inputs = Object.keys(result.metafile?.inputs ?? {}).filter(p => !p.startsWith('<'))
  const stub = new Proxy(() => null, {
    get: (_target, key) => (key === '__esModule' ? true : key === 'DEEP_VIEW_CSS' ? DEEP_VIEW_CSS : stub),
  })
  const mod = { exports: {} }
  runInNewContext(result.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: () => stub,
    console,
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    RegExp,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Symbol,
    Promise,
    JSON,
    Date,
    Intl,
    navigator: { userAgent: '', platform: '' },
    window: undefined,
    document: undefined,
  })
  const parts = []
  for (let i = 0; i < EAGER_CSS_SPECS.length; i += 1) {
    for (const css of mod.exports[`_${i}`]) {
      if (typeof css === 'string' && css.trim() !== '') parts.push(scaleCss(css))
    }
  }
  return { css: parts.join('\n'), inputs }
}

const dsBotEagerCss = {
  name: 'ds-bot-eager-css',
  resolveId(id) {
    if (id === VIRTUAL_EAGER_CSS_ID) return RESOLVED_EAGER_CSS_ID
    return null
  },
  async load(id) {
    if (id !== RESOLVED_EAGER_CSS_ID) return null
    const { css, inputs } = await extractEagerCss()
    for (const input of inputs) this.addWatchFile(resolve(process.cwd(), input))
    return css
  },
}

// The plugin's Bot views take DSH's interface primitives from one module; the window does
// not load DSH's interface, so its own module stands in for that one. Settings entry/pages
// and cold-start optional modules also alias to React.lazy wrappers in the desktop build
// while staying static in the plugin bundle. Bare packages imported by ../ds-bot/src/client/
// resolve from app/node_modules so CI packaging works without a separate ds-bot install.
const dshClientPrimitivesReal = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-client-ui-primitives'))
const ownPrimitives = {
  name: 'ds-bot-primitives',
  enforce: 'pre',
  resolveId(source, importer) {
    const norm = source.replaceAll('\\', '/')
    const imp = importer?.replaceAll('\\', '/') ?? ''
    const fromClient = imp.includes('/ds-bot/src/client/')
    const fromUi = imp.includes('/app/ui/src/') && !imp.includes('/app/ui/src/lazy-client/')
    if ((norm === './dsh-primitives.js' && fromClient)
      || norm.endsWith('/ds-bot/src/client/dsh-primitives.js')) return primitives
    if ((norm === './settings-entry.js' && fromClient)
      || norm.endsWith('/ds-bot/src/client/settings-entry.js')) return lazySettingsEntry
    if ((norm === './settings-pages.js' && fromClient)
      || norm.endsWith('/ds-bot/src/client/settings-pages.js')) return lazySettingsPages
    if (norm === './dsh-client-primitives-entry.js' || norm.endsWith('/ui/src/dsh-client-primitives-entry.js')) {
      return dshClientPrimitivesReal
    }
    const fromDshPrimitives = imp.includes('/@deepseek-ai/dsh-client-ui-primitives/')
    if (fromDshPrimitives && (DSH_PRIMITIVES_SHIMMED_IMPORTS.has(source) || source.startsWith('@shikijs/langs/'))) {
      if (source === 'anser') return `${dshPrimitivesShims}?anser`
      return dshPrimitivesShims
    }
    if (isEagerImporter(importer)) {
      for (const [suffix, target] of SCOPED_LAZY_ALIASES) {
        if ((norm === `./${suffix}` && fromClient) || norm.endsWith(`/ds-bot/src/client/${suffix}`)) {
          return target
        }
      }
      if (fromUi) {
        for (const [suffix, target] of UI_LAZY_ALIASES) {
          if (norm === `./${suffix}`) return target
        }
      }
    }
    return appResolved.get(source) ?? null
  },
  load(id) {
    if (id === `${dshPrimitivesShims}?anser`) {
      return `import { Anser } from ${JSON.stringify(dshPrimitivesShims)}\nexport default Anser\n`
    }
    return null
  },
}

// The window loads the build from the app's own scheme, so asset paths stay relative.
export default defineConfig({
  root: fileURLToPath(new URL('./ui', import.meta.url)),
  base: './',
  plugins: [ownPrimitives, dsBotEagerCss, scaleAppCss, markdownParseOnly],
  // The Bot views come from the plugin's interface code in ../ds-bot, which has no React
  // of its own.
  resolve: { dedupe: ['react', 'react-dom'] },
  // Code-split heavy vendor, locale, and on-demand page chunks cleanly for fast startup,
  // while consolidating tiny eager runtime helpers so cold start avoids HTTP request fan-out.
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2048,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: 'vendor-markdown', test: /node_modules[\\/](react-markdown|remark-|rehype-|micromark|mdast-|hast-|unist-|unified|vfile|property-information|comma-separated-tokens|space-separated-tokens)/, priority: 25 },
            { name: 'vendor-xterm', test: /node_modules[\\/]@xterm[\\/]/, priority: 24 },
            { name: 'vendor-deep-view', test: /node_modules[\\/]deep-view[\\/]/, priority: 23 },
            {
              name: 'ds-bot-core',
              test: /ds-bot[\\/]src[\\/](?:client[\\/](?:api|rpc-error|sources|storage|enter-key|draft-keep|open-window|diagnostics|i18n|text|icons|inks|motion|effects|overlay-hooks|popup-ownership|shortcuts-model|sidebar-order|style-install|css-scale|frame-layout|chat-room|cell-empty|memo|lru|reaction-key|message-jump|fold|turn-reasoning|session-mentions|characters|mark-states|mark|reload-action|image-cache|card-hold|request-registry|transcript-tail|approval-match|ui[\\/](?:deep-view|dialog|layers|hover|scroll-fade|index)|avatar[\\/]stage)|shared[\\/](?:mentions|assistant-text|conversation-order|appearance|secret-mask|group-replies|meta-tools|inks|lru|characters|mark-states))\.js$/,
              priority: 15,
            },
            {
              name: 'ui-primitives',
              test: /app[\\/]ui[\\/]src[\\/](?:primitives|json-block|retryable-lazy|error-boundary)\.js$/,
              priority: 14,
            },
          ],
        },
      },
    },
  },
})
