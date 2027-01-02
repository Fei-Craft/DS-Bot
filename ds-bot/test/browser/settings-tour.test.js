import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const resolveDir = fileURLToPath(new URL('../..', import.meta.url))
const css = await build({
  stdin: { contents: "export { SHELL_CSS, botOwnCss } from './src/client/styles.js'; export { UI_CSS } from './src/client/ui/index.js'", resolveDir },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(css.outputFiles[0].text, { module, exports: module.exports, require: () => ({ createContext: () => ({}) }) })
const { SHELL_CSS, UI_CSS, botOwnCss } = module.exports
const fixture = await build({
  stdin: {
    resolveDir,
    contents: `
      import { createElement as h, useLayoutEffect, useRef, useState } from 'react'
      import { createPortal } from 'react-dom'
      import { createRoot } from 'react-dom/client'
      import { SettingsTour } from './src/client/settings-tour.js'
      import { ModelMenu } from './src/client/model-menu.js'
      import { FolderMenu } from './src/client/folder-menu.js'
      import { registerPopupOwner } from './src/client/popup-ownership.js'
      function PopupFixture() {
        const dialogRef = useRef(null)
        const [tour, setTour] = useState(null)
        const [guidePage, setGuidePage] = useState('general')
        const [prefs, setPrefs] = useState({ enterToSend: true })
        const [writes, setWrites] = useState([])
        const [workspace, setWorkspace] = useState('/alpha')
        const actions = {
          setPrefs: async patch => { setPrefs(value => ({ ...value, ...patch })); setWrites(value => [...value, patch]) },
          folders: async () => ({ team: workspace, folders: [{ path: '/alpha', title: 'Alpha workspace' }, { path: '/beta', title: 'Beta workspace' }] }),
          setTeamWorkspace: async path => { setWorkspace(path); setWrites(value => [...value, { workspace: path }]); return { team: path } },
        }
        const roster = { defaultModel: 'official/alpha', models: [
          { ref: 'official/alpha', provider: 'official', providerName: 'Mock', name: 'Alpha' },
          { ref: 'official/beta', provider: 'official', providerName: 'Mock', name: 'Beta' },
        ] }
        const run = task => Promise.resolve(task)
        return h('div', { className: 'bt-ui-dialog-mask', 'data-bt-dialog-mask': '', 'data-variant': 'console', 'data-layer': 'CONSOLE' },
          h('div', { className: 'bt-ui-dialog bt-settings', 'data-variant': 'console', ref: dialogRef },
            h('main', { className: 'bt-settings-main' },
              h('button', { onClick: () => { setGuidePage('model-defaults'); setTour({ mode: 'model-defaults', nonce: 1 }) } }, 'Open Model Defaults guide'),
              h('button', { onClick: () => { setGuidePage('general'); setTour({ mode: 'general', nonce: 2 }) } }, 'Open General guide'),
              h('div', { className: 'bt-set-row', 'data-tour': 'default-model' },
                h(ModelMenu, { bot: { id: 'new-bots', name: 'New Bots', model: prefs.defaultBotModel }, roster, actions, run, wide: true, withEfforts: false, fallbackModel: roster.defaultModel,
                  onPick: ref => run(actions.setPrefs({ defaultBotModel: ref })) })),
              h('div', { className: 'bt-set-row', 'data-tour': 'locations' },
                h(FolderMenu, { value: workspace, team: true, wide: true, actions, run, onPick: path => run(actions.setTeamWorkspace(path)) })),
              h('button', { id: 'enter-sends', role: 'switch', 'aria-checked': prefs.enterToSend, onClick: () => run(actions.setPrefs({ enterToSend: !prefs.enterToSend })) }, 'Enter sends message'),
              h('output', { id: 'prefs' }, JSON.stringify(prefs)),
              h('output', { id: 'writes' }, JSON.stringify(writes)),
              h('output', { id: 'workspace' }, workspace)),
            h(SettingsTour, { tour, currentPage: guidePage, dialogRef, onNavigate: () => {}, onDismiss: () => setTour(null) })))
      }
      function Fixture() {
        const dialogRef = useRef(null)
        const portalOwner = useRef(null)
        const portalRoot = useRef(null)
        useLayoutEffect(() => registerPopupOwner(portalOwner, portalRoot), [])
        const [tour, setTour] = useState(null)
        const [query, setQuery] = useState('')
        const [clicks, setClicks] = useState(0)
        const [page, setPage] = useState('general')
        const [enterSends, setEnterSends] = useState(true)
        const [saves, setSaves] = useState(0)
        const [menuOpen, setMenuOpen] = useState(false)
        const [pickedModel, setPickedModel] = useState('')
        const trimmed = query.trim().toLowerCase()
        const pickIm = () => { setQuery(''); setTour(null); setPage('im') }
        return h('div', { className: 'bt-ui-dialog-mask', 'data-bt-dialog-mask': '', 'data-variant': 'console', 'data-layer': 'CONSOLE' },
          h('div', { className: 'bt-ui-dialog bt-settings', 'data-variant': 'console', ref: dialogRef },
            // A stand-in for any spotlight with its own controls; the real rail hides at
            // phone width, so it is not that rail.
            h('div', { className: 'bt-fixture-rail' },
              h('div', { className: 'bt-set-search-wrap', 'data-tour': 'search', 'data-open': trimmed !== '' || undefined },
                h('div', { className: 'bt-set-search' },
                  h('input', {
                    id: 'search',
                    className: 'bt-set-search-input',
                    value: query,
                    'aria-label': 'Search settings',
                    onChange: event => setQuery(event.target.value),
                    onKeyDown: event => { if (event.key === 'Enter' && trimmed === 'im') { event.preventDefault(); pickIm() } },
                  })),
                trimmed !== '' ? h('div', { className: 'bt-set-search-list', role: 'listbox', 'aria-label': 'Search settings' },
                  h('button', { type: 'button', role: 'option', className: 'bt-set-search-hit', onClick: pickIm }, 'IM')) : null),
              trimmed === '' ? h('nav', { className: 'bt-settings-nav' }) : null),
            h('main', { className: 'bt-settings-main' },
              h('output', { id: 'current-page' }, page),
              h('button', { onClick: () => setTour({ mode: 'full', nonce: 1 }) }, 'Open guide'),
              h('button', { id: 'enter-sends', role: 'switch', 'aria-checked': enterSends, onClick: () => { setEnterSends(value => !value); setSaves(value => value + 1) } }, 'Enter sends message'),
              h('output', { id: 'preference' }, String(enterSends)),
              h('output', { id: 'saves' }, saves),
              h('div', { 'data-tour': 'bm-bar' },
                h('button', { id: 'model-target', ref: portalOwner, onClick: () => setMenuOpen(open => !open) }, 'Highlighted model control'),
                h('output', { id: 'picked-model' }, pickedModel)),
              h('div', { id: 'already-inert', inert: true }, h('button', null, 'Unavailable')),
              h('button', { id: 'dimmed', style: { marginTop: 350 }, onClick: () => setClicks(n => n + 1) }, 'Dimmed control'),
              h('output', { id: 'clicks' }, clicks)),
            h(SettingsTour, { tour, currentPage: page, dialogRef, hasProviders: false, onNavigate: setPage, onDismiss: () => setTour(null) })),
          menuOpen ? createPortal(
            h('div', { id: 'portal-menu', ref: portalRoot, className: 'bt-menu bt-model-menu', role: 'menu', style: { top: 120, left: 240 } },
              h('input', { id: 'portal-search', type: 'search', 'aria-label': 'Search models', autoFocus: true }),
              h('button', { id: 'portal-pick', type: 'button', role: 'menuitemradio', onClick: () => { setPickedModel('DeepSeek Pro'); setMenuOpen(false) } }, 'DeepSeek Pro')),
            document.body) : null)
      }
      function ScrollAndPhoneFixture() {
        const dialogRef = useRef(null)
        const [page, setPage] = useState('overview')
        const [tour, setTour] = useState(null)
        const [advancedOpen, setAdvancedOpen] = useState(false)
        const [openedPage, setOpenedPage] = useState('')
        const [toggled, setToggled] = useState(false)
        return h('div', { className: 'bt-ui-dialog-mask', 'data-bt-dialog-mask': '', 'data-variant': 'console', 'data-layer': 'CONSOLE' },
          h('div', { className: 'bt-ui-dialog bt-settings', 'data-variant': 'console', ref: dialogRef, style: { width: '100%', height: '100%' } },
            h('main', { className: 'bt-settings-main', style: { display: 'flex', flexDirection: 'column', height: '100%' } },
              h('div', { className: 'bt-settings-scroll', style: { flex: 1, overflowY: 'auto', position: 'relative' } },
                h('div', { 'data-tour': 'search' },
                  h('button', { id: 'start-overview', type: 'button', onClick: () => setTour({ mode: 'overview', nonce: 1 }) }, 'Start overview guide'),
                  h('button', { id: 'start-general', type: 'button', onClick: () => setTour({ mode: 'general', nonce: 2 }) }, 'Start general guide'),
                  h('button', { id: 'start-usage', type: 'button', onClick: () => setTour({ mode: 'usage', nonce: 3 }) }, 'Start usage guide'),
                  h('button', { id: 'start-shortcuts', type: 'button', onClick: () => setTour({ mode: 'shortcuts', nonce: 4 }) }, 'Start shortcuts guide')),
                h('div', { 'data-tour': 'ov-team', style: { height: 60 } },
                  h('button', { id: 'spot-tab', type: 'button', role: 'tab', 'aria-selected': true }, 'Team tab')),
                h('div', { id: 'late-usage', 'data-tour': 'usage-tabs', style: { display: 'none', height: 48 } },
                  h('button', { id: 'late-usage-btn', type: 'button', onClick: () => setOpenedPage('usage-clicked') }, '7 days')),
                h('div', { 'data-tour': 'sc-search', style: { height: 40 } }, 'Shortcuts search'),
                // Responsive breakpoint matching real OverviewPage: desktop shows ov-tiles, <=768px shows ov-list.
                h('section', { className: 'bt-ov-tiles', 'data-tour': 'ov-tiles' },
                  h('button', { id: 'ov-tile-btn', type: 'button', style: { height: 48 }, onClick: () => { setOpenedPage('tile'); setTour(null) } }, 'Desktop tiles')),
                h('nav', { className: 'bt-ov-list', 'data-tour': 'ov-list' },
                  ['Account', 'General', 'Appearance', 'Models', 'Team', 'Extensions', 'Connect', 'Tools', 'Usage', 'About DS Bot'].map(label => h('button', {
                    key: label,
                    id: label === 'Models' ? 'ov-models-row' : label === 'About DS Bot' ? 'ov-about-row' : undefined,
                    type: 'button',
                    style: { height: 48, flex: 'none' },
                    onClick: () => { setOpenedPage(label.toLowerCase()); setTour(null) },
                  }, label))),
                h('div', { style: { height: 280 } }, 'Spacer'),
                h('section', { 'data-tour': 'advanced' },
                  h('button', { id: 'adv-toggle', type: 'button', 'aria-expanded': advancedOpen, onClick: () => setAdvancedOpen(v => !v) }, 'Advanced'),
                  h('div', { className: 'bt-collapse', 'data-open': advancedOpen ? '' : undefined },
                    h('div', { className: 'bt-collapse-in' },
                      advancedOpen ? h('div', { style: { paddingTop: 220 } },
                        h('button', { id: 'adv-memory', type: 'button', role: 'switch', 'aria-checked': toggled, onClick: () => setToggled(v => !v) }, 'Bring up related memory')) : null))),
                h('output', { id: 'opened-page' }, openedPage),
                h('output', { id: 'adv-toggled' }, String(toggled)))),
            h(SettingsTour, { tour, currentPage: page, dialogRef, onNavigate: setPage, onDismiss: () => setTour(null) })))
      }
      const mode = document.getElementById('root').dataset.fixture
      createRoot(document.getElementById('root')).render(h(mode === 'popups' ? PopupFixture : mode === 'scroll-phone' ? ScrollAndPhoneFixture : Fixture))
    `,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) })
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

test('Settings guide allows saving through owned model and workspace popups', async (t) => {
  const browser = await launchBrowser()
  try {
    for (const width of [1280, 390]) {
      for (const method of ['mouse', 'keyboard']) {
        await t.test(`${width} ${method}`, async () => {
          const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 860 } })
          try {
            await page.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} *{animation:none!important;transition:none!important}</style><div id="root" data-fixture="popups"></div>`)
            await page.addScriptTag({ content: fixture.outputFiles[0].text })
            await page.getByRole('button', { name: 'Open Model Defaults guide', exact: true }).click()
            await page.locator('.bt-tour-layer[data-tour-step="default-model"] .bt-tour-spot').waitFor()
            const open = async target => {
              const trigger = page.locator(`[data-tour="${target}"] .bt-model-trigger`)
              if (method === 'mouse') await trigger.click()
              else { await trigger.focus(); await page.keyboard.press('Enter') }
              assert.equal(await page.locator('#enter-sends').evaluate(element => Boolean(element.closest('[inert]'))), true)
            }
            const choose = async (name, target) => {
              const option = page.getByRole('menuitemradio', { name, exact: true, includeHidden: true })
              await option.waitFor()
              assert.equal(await option.evaluate(element => Boolean(element.closest('[inert]'))), false, 'owned popup must not be inert')
              if (method === 'mouse') await option.click({ timeout: 2500 })
              else {
                let reached = false
                for (let i = 0; i < 24; i += 1) {
                  await page.keyboard.press('Tab')
                  const focus = await page.evaluate(target => {
                    const element = document.activeElement
                    return { text: element.textContent, allowed: Boolean(element.closest(`[data-tour="${target}"]`) || element.closest('.bt-tour-card') || element.closest('[role="menu"]')), dimmed: element.id === 'enter-sends' }
                  }, target)
                  if (focus.dimmed) await page.keyboard.press('Space')
                  assert.equal(focus.allowed, true, 'Tab must not reach dimmed controls while a popup is open')
                  if (await option.evaluate(element => document.activeElement === element)) { reached = true; break }
                }
                assert.equal(reached, true, 'owned popup option must be reachable by Tab')
                await page.keyboard.press('Enter')
              }
            }
            await open('default-model')
            if (method === 'keyboard') assert.equal(await page.getByRole('searchbox', { name: 'Search models', exact: true }).evaluate(element => document.activeElement === element), true, 'portal autofocus must be preserved')
            await choose('Beta', 'default-model')
            assert.equal(JSON.parse(await page.locator('#prefs').textContent()).defaultBotModel, 'official/beta')
            assert.deepEqual(JSON.parse(await page.locator('#writes').textContent()), [{ defaultBotModel: 'official/beta' }])
            await page.getByRole('button', { name: 'Done', exact: true }).click()
            await page.getByRole('button', { name: 'Open General guide', exact: true }).click()
            await page.locator('.bt-tour-layer[data-tour-step="locations"] .bt-tour-spot').waitFor()
            await open('locations')
            await choose(/^Beta workspace/, 'locations')
            assert.equal(await page.locator('#workspace').textContent(), '/beta')
            assert.deepEqual(JSON.parse(await page.locator('#writes').textContent()), [{ defaultBotModel: 'official/beta' }, { workspace: '/beta' }])
            assert.equal(JSON.parse(await page.locator('#prefs').textContent()).enterToSend, true)
          } finally { await page.close() }
        })
      }
    }
  } finally { await browser.close() }
})

test('Settings guide lets the spotlight receive clicks while blocking dimmed controls', async (t) => {
  const browser = await launchBrowser()
  try {
    for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
      await t.test(`${viewport.width}x${viewport.height}`, async () => {
        const page = await browser.newPage({ viewport })
        try {
          await page.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} *{animation:none!important;transition:none!important}</style><div id="root"></div>`)
          await page.addScriptTag({ content: fixture.outputFiles[0].text })
          await page.getByRole('button', { name: 'Open guide', exact: true }).click()
          await page.locator('.bt-tour-layer[data-tour-step="search"] .bt-tour-spot').waitFor()
          const search = page.getByRole('textbox', { name: 'Search settings', exact: true })
          await search.click({ timeout: 2500 })
          assert.equal(await search.evaluate(element => document.activeElement === element), true)
          await search.fill('model')
          assert.equal(await search.inputValue(), 'model')
          const blocked = await page.locator('#dimmed').boundingBox()
          await page.mouse.click(blocked.x + blocked.width / 2, blocked.y + blocked.height / 2)
          assert.equal(await page.locator('#clicks').textContent(), '0')
          await page.getByRole('button', { name: 'Next', exact: true }).click()
          await page.locator('.bt-tour-layer[data-tour-step="bm-bar"] .bt-tour-spot').waitFor()
          await page.getByRole('button', { name: 'Next', exact: true }).click()
          await page.locator('.bt-tour-backdrop-dim').waitFor()
          const box = await search.boundingBox()
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
          assert.equal(await search.evaluate(element => document.activeElement === element), false)
        } finally { await page.close() }
      })
    }
  } finally { await browser.close() }
})

test('Settings guide contains keyboard focus and prevents dimmed preference saves', async (t) => {
  const browser = await launchBrowser()
  try {
    for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
      await t.test(`${viewport.width}x${viewport.height}`, async () => {
        const page = await browser.newPage({ viewport })
        try {
          await page.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} *{animation:none!important;transition:none!important}</style><div id="root"></div>`)
          await page.addScriptTag({ content: fixture.outputFiles[0].text })
          await page.getByRole('button', { name: 'Open guide', exact: true }).click()
          await page.locator('.bt-tour-layer[data-tour-step="search"] .bt-tour-spot').waitFor()
          const cycle = async (target, key = 'Tab') => {
            const visited = new Set()
            const leaks = []
            for (let i = 0; i < 18; i += 1) {
              await page.keyboard.press(key)
              const focus = await page.evaluate(target => {
                const element = document.activeElement
                return { name: element.id || element.textContent, allowed: Boolean(element.closest(`[data-tour="${target}"]`) || element.closest('.bt-tour-card')), dimmed: element.id === 'enter-sends' }
              }, target)
              visited.add(focus.name)
              if (!focus.allowed) leaks.push(focus.name)
              if (focus.dimmed) await page.keyboard.press('Space')
            }
            assert.equal(await page.locator('#saves').textContent(), '0', 'Space must not save a dimmed preference')
            assert.equal(await page.locator('#preference').textContent(), 'true')
            assert.deepEqual(leaks, [], 'Tab must stay in the current spotlight and guide')
            assert.ok(visited.has(target === 'search' ? 'search' : 'model-target'), 'highlighted control must be keyboard reachable')
            assert.ok(visited.has('Skip') && visited.has('Next'), 'guide buttons must be keyboard reachable')
          }
          await cycle('search')
          await cycle('search', 'Shift+Tab')
          await page.locator('#search').focus()
          await page.locator('#enter-sends').evaluate(element => element.focus())
          await page.keyboard.press('Space')
          assert.equal(await page.locator('#saves').textContent(), '0')
          await page.getByRole('button', { name: 'Next', exact: true }).click()
          await page.locator('.bt-tour-layer[data-tour-step="bm-bar"] .bt-tour-spot').waitFor()
          await cycle('bm-bar')
          await page.getByRole('button', { name: 'Back', exact: true }).click()
          await page.locator('.bt-tour-layer[data-tour-step="search"] .bt-tour-spot').waitFor()
          await cycle('search')
          await page.getByRole('button', { name: 'Skip', exact: true }).click()
          await page.locator('.bt-tour-layer').waitFor({ state: 'detached' })
          await page.getByRole('switch', { name: 'Enter sends message', exact: true }).focus()
          await page.keyboard.press('Space')
          assert.equal(await page.locator('#preference').textContent(), 'false')
          assert.equal(await page.locator('#saves').textContent(), '1')
          assert.equal(await page.locator('#already-inert').evaluate(element => element.inert), true)
          assert.equal(await page.locator('#search').evaluate(element => element.closest('[inert]')), null)
        } finally { await page.close() }
      })
    }
  } finally { await browser.close() }
})

test('Settings guide allows clicking search hits, avoids snap-back, and replays from step 0', async (t) => {
  const browser = await launchBrowser()
  try {
    for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
      await t.test(`${viewport.width}x${viewport.height}`, async () => {
        const page = await browser.newPage({ viewport })
        try {
          await page.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} *{animation:none!important;transition:none!important}</style><div id="root"></div>`)
          await page.addScriptTag({ content: fixture.outputFiles[0].text })
          await page.getByRole('button', { name: 'Open guide', exact: true }).click()
          await page.locator('.bt-tour-layer[data-tour-step="search"] .bt-tour-spot').waitFor()

          // Advance, dismiss, and replay → must restart at step 0 (search), not bm-bar.
          await page.getByRole('button', { name: 'Next', exact: true }).click()
          await page.locator('.bt-tour-layer[data-tour-step="bm-bar"] .bt-tour-spot').waitFor()
          await page.getByRole('button', { name: 'Skip', exact: true }).click()
          await page.locator('.bt-tour-layer').waitFor({ state: 'detached' })
          await page.getByRole('button', { name: 'Open guide', exact: true }).click()
          await page.locator('.bt-tour-layer[data-tour-step="search"] .bt-tour-spot').waitFor()

          // Type in search and click the rendered hit inside [data-tour="search"].
          const search = page.getByRole('textbox', { name: 'Search settings', exact: true })
          await search.fill('im')
          const hit = page.getByRole('option', { name: 'IM', exact: true })
          await hit.waitFor()
          await hit.click({ timeout: 2500 })
          await page.locator('.bt-tour-layer').waitFor({ state: 'detached' })
          assert.equal(await page.locator('#current-page').textContent(), 'im')
        } finally { await page.close() }
      })
    }
  } finally { await browser.close() }
})

test('Settings guide keeps owned portaled .bt-menu controls interactive while dimmed controls stay inert', async (t) => {
  const browser = await launchBrowser()
  try {
    for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
      await t.test(`${viewport.width}x${viewport.height}`, async () => {
        const page = await browser.newPage({ viewport })
        try {
          await page.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} *{animation:none!important;transition:none!important}</style><div id="root"></div>`)
          await page.addScriptTag({ content: fixture.outputFiles[0].text })
          await page.getByRole('button', { name: 'Open guide', exact: true }).click()
          await page.locator('.bt-tour-layer[data-tour-step="search"] .bt-tour-spot').waitFor()
          await page.getByRole('button', { name: 'Next', exact: true }).click()
          await page.locator('.bt-tour-layer[data-tour-step="bm-bar"] .bt-tour-spot').waitFor()

          // Click the highlighted trigger to portal a .bt-menu into document.body.
          await page.locator('#model-target').click({ timeout: 2500 })
          await page.locator('#portal-menu').waitFor()
          assert.equal(await page.locator('#portal-menu').evaluate(element => element.closest('[inert]')), null, 'portaled .bt-menu must not be inert')
          assert.notEqual(await page.locator('#enter-sends').evaluate(element => element.closest('[inert]')), null, 'dimmed switch must stay inert')
          assert.notEqual(await page.locator('#dimmed').evaluate(element => element.closest('[inert]')), null, 'dimmed control must stay inert')

          // Auto-focused search inside the portaled menu keeps focus and accepts input.
          assert.equal(await page.locator('#portal-search').evaluate(element => document.activeElement === element), true)
          await page.locator('#portal-search').fill('pro')
          assert.equal(await page.locator('#portal-search').inputValue(), 'pro')

          // ArrowRight while focused on a menuitem inside the portaled [role="menu"] must NOT advance the tour step.
          await page.locator('#portal-pick').focus()
          await page.keyboard.press('ArrowRight')
          assert.equal(await page.locator('.bt-tour-layer').getAttribute('data-tour-step'), 'bm-bar', 'ArrowRight inside portaled [role="menu"] must not advance tour')

          // Tab cycles through spotlight, portaled menu, and guide card without leaking to dimmed controls.
          const visited = new Set()
          const leaks = []
          for (let i = 0; i < 12; i += 1) {
            await page.keyboard.press('Tab')
            const focus = await page.evaluate(() => {
              const element = document.activeElement
              return {
                name: element.id || element.textContent,
                allowed: Boolean(element.closest('[data-tour="bm-bar"]') || element.closest('#portal-menu') || element.closest('.bt-tour-card')),
              }
            })
            visited.add(focus.name)
            if (!focus.allowed) leaks.push(focus.name)
          }
          assert.deepEqual(leaks, [], 'Tab must stay inside spotlight, portaled menu, and guide card')
          assert.ok(visited.has('portal-search') && visited.has('portal-pick'), 'portaled menu controls must be keyboard reachable')
          assert.ok(visited.has('model-target'), 'spotlight control must stay keyboard reachable')

          // Clicking a portaled menu option succeeds while the guide is still open.
          await page.locator('#portal-pick').click({ timeout: 2500 })
          await page.locator('#portal-menu').waitFor({ state: 'detached' })
          assert.equal(await page.locator('#picked-model').textContent(), 'DeepSeek Pro')
          assert.notEqual(await page.locator('#enter-sends').evaluate(element => element.closest('[inert]')), null, 'dimmed switch stays inert after closing portaled menu')
        } finally { await page.close() }
      })
    }
  } finally { await browser.close() }
})

test('Settings guide renders structured details and clickable step-dot navigation', async () => {
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    try {
      await page.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} *{animation:none!important;transition:none!important}</style><div id="root"></div>`)
      await page.addScriptTag({ content: fixture.outputFiles[0].text })
      await page.getByRole('button', { name: 'Open guide', exact: true }).click()
      await page.locator('.bt-tour-layer[data-tour-step="search"] .bt-tour-spot').waitFor()

      assert.equal(await page.locator('.bt-tour-head .bt-tour-title').count(), 1, 'clean single-row header title renders')
      assert.equal(await page.locator('.bt-tour-kicker').count(), 0, 'redundant kicker pill is omitted')
      assert.equal(await page.locator('.bt-tour-caret').count(), 0, 'floating popover renders without rotated-square caret')
      assert.ok(await page.locator('.bt-tour-points li').count() >= 2, 'detailed bullet points render')
      assert.ok(await page.locator('.bt-tour-example').count() >= 2, 'search prompt examples render on step 1')
      assert.ok(await page.locator('.bt-tour-dot').count() >= 8, 'clickable step dots render for full walkthrough')

      // Click step dot 1 directly to jump to step 2 (bm-bar).
      await page.locator('.bt-tour-dot').nth(1).click()
      await page.locator('.bt-tour-layer[data-tour-step="bm-bar"] .bt-tour-spot').waitFor()
      assert.equal(await page.locator('#current-page').textContent(), 'bot-models')
      assert.equal(await page.locator('.bt-tour-dot').nth(1).getAttribute('aria-current'), 'step')

      // Roving-tabindex keyboard navigation on step dots moves BOTH step and DOM focus together.
      await page.locator('.bt-tour-dot').nth(1).focus()
      await page.keyboard.press('ArrowLeft')
      await page.locator('.bt-tour-layer[data-tour-step="search"] .bt-tour-spot').waitFor()
      assert.equal(await page.locator('.bt-tour-dot').nth(0).evaluate(el => document.activeElement === el), true, 'ArrowLeft on step dots moves focus to previous dot')
      await page.keyboard.press('ArrowRight')
      await page.locator('.bt-tour-layer[data-tour-step="bm-bar"] .bt-tour-spot').waitFor()
      assert.equal(await page.locator('.bt-tour-dot').nth(1).evaluate(el => document.activeElement === el), true, 'ArrowRight on step dots moves focus to next dot')
      await page.keyboard.press('Enter')
      assert.equal(await page.locator('.bt-tour-layer').getAttribute('data-tour-step'), 'bm-bar', 'Enter on focused dot 1 stays on step 2 instead of snapping back')
      await page.keyboard.press('Home')
      await page.locator('.bt-tour-layer[data-tour-step="search"] .bt-tour-spot').waitFor()
      assert.equal(await page.locator('.bt-tour-dot').nth(0).evaluate(el => document.activeElement === el), true, 'Home moves focus and step to first dot')
    } finally { await page.close() }
  } finally { await browser.close() }
})

test('Settings guide handles phone ov-list fallback, breakpoint inert resync, and scroll-reveal on Tab', async (t) => {
  const browser = await launchBrowser()
  const respCss = '.bt-ov-list{display:none}@media (max-width:768px){.bt-ov-tiles{display:none}.bt-ov-list{display:flex;flex-direction:column;gap:8px}}'
  try {
    await t.test('phone 390x600 ov-list fallback reserves bottom scroll clearance for last row', async () => {
      const phone = await browser.newPage({ viewport: { width: 390, height: 600 } })
      try {
        await phone.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} ${respCss} *{animation:none!important;transition:none!important}</style><div id="root" data-fixture="scroll-phone"></div>`)
        await phone.addScriptTag({ content: fixture.outputFiles[0].text })
        await phone.locator('#start-overview').click()
        await phone.locator('.bt-tour-layer[data-tour-step="search"] .bt-tour-spot').waitFor()
        await phone.locator('.bt-tour-dot').nth(2).click()
        await phone.locator('.bt-tour-layer[data-tour-step="ov-list"] .bt-tour-spot').waitFor()
        let reachedAbout = false
        for (let i = 0; i < 20; i += 1) {
          await phone.keyboard.press('Tab')
          if (await phone.locator('#ov-about-row').evaluate(el => document.activeElement === el)) {
            reachedAbout = true
            break
          }
        }
        assert.equal(reachedAbout, true, 'Tab must reach last Settings row (About DS Bot)')
        const phoneVis = await phone.evaluate(() => {
          const row = document.getElementById('ov-about-row').getBoundingClientRect()
          const card = document.querySelector('.bt-tour-card').getBoundingClientRect()
          return { rowTop: row.top, rowBottom: row.bottom, cardTop: card.top }
        })
        assert.ok(phoneVis.rowBottom <= phoneVis.cardTop + 1, `Last row (${JSON.stringify(phoneVis)}) must clear bottom-docked guide card`)
        // Scrolling manually all the way to the bottom must NOT collapse paddingBottom or bounce scrollTop back up.
        const scrollCheck = await phone.evaluate(async () => {
          const box = document.querySelector('.bt-settings-scroll')
          const beforePad = parseFloat(getComputedStyle(box).paddingBottom)
          box.scrollTop = box.scrollHeight
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
          const afterPad = parseFloat(getComputedStyle(box).paddingBottom)
          const row = document.getElementById('ov-about-row').getBoundingClientRect()
          const card = document.querySelector('.bt-tour-card').getBoundingClientRect()
          return { beforePad, afterPad, scrollTop: box.scrollTop, rowBottom: row.bottom, cardTop: card.top }
        })
        assert.equal(scrollCheck.afterPad, scrollCheck.beforePad, 'scrolling past bottom of spotlight must keep bottomReserve paddingBottom latched without bouncing')
        assert.ok(scrollCheck.rowBottom <= scrollCheck.cardTop + 1, 'last row remains cleanly above docked card after full scroll')
        // Scrolling even further so the spotlighted section exits the top of the viewport (activeSpot === null)
        // must STILL keep bottomReserve latched instead of collapsing paddingBottom mid-scroll.
        const offscreenCheck = await phone.evaluate(async () => {
          const box = document.querySelector('.bt-settings-scroll')
          const spacer = document.createElement('div')
          spacer.style.height = '1200px'
          box.appendChild(spacer)
          const beforePad = parseFloat(getComputedStyle(box).paddingBottom)
          box.scrollTop = box.scrollHeight
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
          const afterPad = parseFloat(getComputedStyle(box).paddingBottom)
          spacer.remove()
          return { beforePad, afterPad }
        })
        assert.equal(offscreenCheck.afterPad, offscreenCheck.beforePad, 'scrolling spotlight completely offscreen must keep bottomReserve latched')
        await phone.locator('#ov-about-row').click({ timeout: 2500 })
        assert.equal(await phone.locator('#opened-page').textContent(), 'about ds bot')
      } finally { await phone.close() }
    })

    await t.test('resizing across 768px resyncs inert lock from ov-tiles to ov-list', async () => {
      const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
      try {
        await page.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} ${respCss} *{animation:none!important;transition:none!important}</style><div id="root" data-fixture="scroll-phone"></div>`)
        await page.addScriptTag({ content: fixture.outputFiles[0].text })
        await page.locator('#start-overview').click()
        await page.locator('.bt-tour-dot').nth(2).click()
        await page.locator('.bt-tour-layer[data-tour-step="ov-tiles"] .bt-tour-spot').waitFor()
        assert.equal(await page.locator('#ov-models-row').evaluate(el => Boolean(el.closest('[inert]'))), true, 'hidden ov-list starts inert on desktop')
        // Resize across 768px breakpoint into narrow desktop (700px) -> spotlight switches to ov-list and releases inert!
        await page.setViewportSize({ width: 700, height: 700 })
        await page.locator('.bt-tour-layer[data-tour-step="ov-list"] .bt-tour-spot').waitFor()
        assert.equal(await page.locator('#ov-models-row').evaluate(el => Boolean(el.closest('[inert]'))), false, 'newly spotlighted ov-list must release inert after resize')
        await page.locator('#ov-models-row').click({ timeout: 2500 })
        assert.equal(await page.locator('#opened-page').textContent(), 'models')
      } finally { await page.close() }
    })

    await t.test('short desktop viewport reveals expanded Advanced switch on Tab and reserves dock clearance', async () => {
      const shortDesk = await browser.newPage({ viewport: { width: 800, height: 420 } })
      try {
        await shortDesk.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} ${respCss} *{animation:none!important;transition:none!important}</style><div id="root" data-fixture="scroll-phone"></div>`)
        await shortDesk.addScriptTag({ content: fixture.outputFiles[0].text })
        await shortDesk.locator('#start-general').click()
        await shortDesk.locator('.bt-tour-dot').last().click()
        await shortDesk.locator('.bt-tour-layer[data-tour-step="advanced"] .bt-tour-spot').waitFor()
        await shortDesk.locator('#adv-toggle').focus()
        await shortDesk.keyboard.press('Enter')
        await shortDesk.locator('#adv-memory').waitFor()
        await shortDesk.keyboard.press('Tab')
        const state = await shortDesk.evaluate(() => {
          const el = document.getElementById('adv-memory')
          const scroll = document.querySelector('.bt-settings-scroll')
          const er = el.getBoundingClientRect()
          const sr = scroll.getBoundingClientRect()
          return {
            focused: document.activeElement === el,
            visible: er.top >= sr.top - 1 && er.bottom <= sr.bottom + 1,
          }
        })
        assert.equal(state.focused, true, 'Tab moves focus to expanded Advanced switch')
        assert.equal(state.visible, true, 'Tab reveals offscreen expanded Advanced switch inside .bt-settings-scroll')
      } finally { await shortDesk.close() }
    })

    await t.test('repeated mobile resizes do not compound bottomReserve paddingBottom', async () => {
      const phone = await browser.newPage({ viewport: { width: 390, height: 600 } })
      try {
        await phone.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} ${respCss} .bt-settings-scroll{padding-bottom:16px} *{animation:none!important;transition:none!important}</style><div id="root" data-fixture="scroll-phone"></div>`)
        await phone.addScriptTag({ content: fixture.outputFiles[0].text })
        await phone.locator('#start-overview').click()
        await phone.locator('.bt-tour-dot').nth(2).click()
        await phone.locator('.bt-tour-layer[data-tour-step="ov-list"] .bt-tour-spot').waitFor()
        const pad1 = await phone.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.bt-settings-scroll')).paddingBottom))
        await phone.setViewportSize({ width: 390, height: 540 })
        await phone.waitForTimeout(80)
        await phone.setViewportSize({ width: 390, height: 600 })
        await phone.waitForTimeout(80)
        const pad2 = await phone.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.bt-settings-scroll')).paddingBottom))
        assert.equal(pad2, pad1, `repeated resizes must preserve exact baseline + reserve padding (${pad1} vs ${pad2})`)
        await phone.locator('.bt-tour-close').click()
        const restored = await phone.evaluate(() => document.querySelector('.bt-settings-scroll').style.paddingBottom)
        assert.equal(restored, '', 'closing tour restores original inline paddingBottom')
      } finally { await phone.close() }
    })

    await t.test('same-target visibility reveal releases inert, role=tab ignores ArrowRight, and filtered shortcuts fall back to sc-search', async () => {
      const page = await browser.newPage({ viewport: { width: 960, height: 700 } })
      try {
        await page.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} ${respCss} *{animation:none!important;transition:none!important}</style><div id="root" data-fixture="scroll-phone"></div>`)
        await page.addScriptTag({ content: fixture.outputFiles[0].text })
        // 1. Target starts hidden (display:none) -> tour opens with null targetEl -> pure CSS style flip
        // (no childList mutation and no manual resize dispatch) automatically releases inert and spotlights!
        await page.locator('#start-usage').click()
        await page.locator('.bt-tour-layer[data-tour-step="usage-tabs"]').waitFor()
        assert.equal(await page.locator('#late-usage-btn').evaluate(el => Boolean(el.closest('[inert]'))), true, 'hidden target starts inert')
        await page.evaluate(() => {
          document.getElementById('late-usage').style.display = 'block'
        })
        await page.locator('.bt-tour-layer[data-tour-step="usage-tabs"] .bt-tour-spot').waitFor()
        assert.equal(await page.locator('#late-usage-btn').evaluate(el => Boolean(el.closest('[inert]'))), false, 'revealed target with unchanged data-tour string releases inert')
        await page.locator('#late-usage-btn').click({ timeout: 2500 })
        assert.equal(await page.locator('#opened-page').textContent(), 'usage-clicked')
        await page.locator('.bt-tour-close').click()

        // 2. Pressing ArrowRight while focused on a role="tab" inside spotlight does not advance the tour.
        await page.locator('#start-overview').click()
        await page.locator('.bt-tour-dot').nth(1).click()
        await page.locator('.bt-tour-layer[data-tour-step="ov-team"] .bt-tour-spot').waitFor()
        await page.locator('#spot-tab').focus()
        await page.keyboard.press('ArrowRight')
        assert.equal(await page.locator('.bt-tour-layer').getAttribute('data-tour-step'), 'ov-team', 'ArrowRight on spotlighted role=tab must not hijack and advance tour')
        await page.locator('.bt-tour-close').click()

        // 3. Shortcuts guide step 2 falls back to sc-search when sc-list is filtered out,
        // and the active progress dot announces the resolved fallback title.
        await page.locator('#start-shortcuts').click()
        await page.locator('.bt-tour-layer[data-tour-step="sc-search"] .bt-tour-spot').waitFor()
        await page.getByRole('button', { name: 'Next', exact: true }).click()
        await page.locator('.bt-tour-layer[data-tour-step="sc-search"] .bt-tour-spot').waitFor()
        assert.equal(await page.locator('.bt-tour-title').textContent(), 'Clear filter to view shortcuts')
        assert.equal(await page.locator('.bt-tour-dot').nth(1).getAttribute('title'), 'Clear filter to view shortcuts')
        assert.match(await page.locator('.bt-tour-dot').nth(1).getAttribute('aria-label'), /Clear filter to view shortcuts/)
      } finally { await page.close() }
    })

    await t.test('expanding CSS-transitioned Collapse inside Advanced grows spotlight cutout so expanded controls stay mouse-clickable', async () => {
      const page = await browser.newPage({ viewport: { width: 1000, height: 760 } })
      try {
        const collapseCss = '.bt-collapse{display:grid;grid-template-rows:0fr;transition:grid-template-rows 140ms ease}.bt-collapse[data-open]{grid-template-rows:1fr}.bt-collapse-in{overflow:hidden;min-height:0}'
        await page.setContent(`<style>${botOwnCss(UI_CSS + SHELL_CSS)} ${respCss} ${collapseCss}</style><div id="root" data-fixture="scroll-phone"></div>`)
        await page.addScriptTag({ content: fixture.outputFiles[0].text })
        await page.locator('#start-general').click()
        await page.locator('.bt-tour-dot').last().click()
        await page.locator('.bt-tour-layer[data-tour-step="advanced"] .bt-tour-spot').waitFor()
        // Wait past initial 580ms settleTimer so only live ResizeObserver/transitionend can update the cutout.
        await page.waitForTimeout(650)
        const collapsedH = await page.locator('.bt-tour-spot').evaluate(el => el.getBoundingClientRect().height)
        await page.locator('#adv-toggle').click()
        await page.locator('#adv-memory').waitFor()
        await page.waitForTimeout(240)
        const expandedH = await page.locator('.bt-tour-spot').evaluate(el => el.getBoundingClientRect().height)
        assert.ok(expandedH > collapsedH + 150, `spotlight cutout must expand with CSS Collapse transition (${collapsedH} -> ${expandedH})`)
        // Real mouse click on expanded control must pass through the grown spotlight cutout (not blocked by backdrop).
        await page.locator('#adv-memory').click({ timeout: 2500 })
        assert.equal(await page.locator('#adv-toggled').textContent(), 'true')
      } finally { await page.close() }
    })
  } finally { await browser.close() }
})
