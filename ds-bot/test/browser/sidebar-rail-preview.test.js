import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `
      import { createElement as h, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { TeamSidebar, SIDEBAR_CSS } from './src/client/sidebar.js'
      import { SHELL_CSS, botOwnCss } from './src/client/styles.js'
      import { LAYER_CSS } from './src/client/ui/layers.js'
      import { allThemes, themeCss } from './src/client/themes.js'

      const chief = { id: 'chief', name: 'Chief', role: 'Team lead' }
      const alpha = { id: 'alpha', name: 'Alpha Bot', role: 'Research', engine: 'local-codex-cli' }
      const beta = { id: 'beta', name: 'Beta Bot', role: 'Planning' }
      const room = { id: 'project', name: 'Project Sync', members: ['alpha', 'beta'], preview: 'Beta Bot: The checklist is ready for tomorrow.' }
      const agent = { id: 'agent', sessions: [] }
      const sessions = { ids: [], byId: {} }
      const ui = { unread: {} }
      const running = new Map([['alpha', { running: true }]])
      const activity = { alpha: { said: 'Reviewing the notes' } }
      const inbox = { items: [{ kind: 'approval', group: 'decide', roomId: 'project' }] }
      const roster = {
        mainBotId: 'chief', bots: [chief, alpha, beta], byId: { chief, alpha, beta }, rooms: [room], roomsById: { project: room },
        agents: [agent], agentsById: { agent }, exchangeTurns: {}, botTails: { beta: { preview: 'The handoff is ready.' } }, ready: true,
      }

      window.opened = []
      const actions = { openSession: id => window.opened.push(id) }
      function Fixture() {
        const [pref, setPref] = useState('rail')
        const [approved, setApproved] = useState(false)
        const [roomData, setRoomData] = useState(room)
        const [work, setWork] = useState({ rooms: {} })
        window.expandRailFixture = () => setPref('open')
        window.approveRailFixture = () => setApproved(true)
        window.renameRailFixture = () => setRoomData({ ...room, name: 'Project Sync (renamed)' })
        window.startGroupWorkFixture = () => setWork({ rooms: { project: [{ botId: 'alpha', said: 'Checking the group' }] } })
        const snapshot = { ...roster, rooms: [roomData], roomsById: { project: roomData }, inbox: approved ? { items: [] } : inbox }
        return h(TeamSidebar, {
          actions, hideTitleToggle: true, useRoster: pick => pick(snapshot), useUi: pick => pick(ui),
          useSessions: pick => pick(sessions), useRegistry: pick => pick({}), useSidebarPref: pick => pick(pref),
          useSessionStatus: pick => pick(running), useActivity: pick => pick(activity), useWork: pick => pick(work),
          useSessionRetainInfo: (_id, pick) => pick(undefined), useUpdate: () => ({}),
        })
      }
      const sheet = document.createElement('style')
      sheet.textContent = botOwnCss(LAYER_CSS + SHELL_CSS) + SIDEBAR_CSS + themeCss(allThemes().deepseek)
      document.head.append(sheet)
      createRoot(document.getElementById('root')).render(h(Fixture))
    `,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
  external: ['@deepseek-ai/dsh-client-ui-primitives'],
  banner: { js: 'const require = () => ({ FishLogo: () => null });' },
})

async function tabTo(page, row) {
  const focused = () => row.evaluate(node => node === document.activeElement && node.matches(':focus-visible'))
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press('Tab')
    if (await focused()) return
  }
  assert.fail('the row was not reached by Tab')
}

test('collapsed Bot and group rows share a live pointer and keyboard preview', async (t) => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  t.after(() => browser.close())
  const openRail = async options => {
    const page = await browser.newPage({ viewport: { width: 820, height: 580 }, reducedMotion: 'reduce', ...options })
    t.after(() => page.close())
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(3000)
    await page.setContent('<div id="root"></div><button style="position:fixed;right:20px;bottom:20px">Outside</button>')
    await page.addScriptTag({ content: outputFiles[0].text })
    await page.locator('.bt-leftcol[data-left="rail"]').waitFor().catch(error => {
      assert.deepEqual(errors, [])
      throw error
    })
    return page
  }

  await t.test('pointer hover reuses active Bot and group status without opening the chat', async () => {
    const page = await openRail()
    const alpha = page.getByRole('button', { name: /Alpha Bot/ })
    const room = page.getByRole('button', { name: /Project Sync/ })
    const card = page.getByRole('tooltip')

    const alphaTitle = 'Alpha Bot\nReviewing the notes…'
    assert.equal(await alpha.getAttribute('title'), alphaTitle)
    assert.equal(await room.getAttribute('title'), 'Project Sync')
    await alpha.hover()
    await card.getByText('Reviewing the notes…').waitFor()
    await card.getByText('Research').waitFor()
    assert.equal(await alpha.getAttribute('title'), '')
    await page.getByRole('button', { name: 'Outside' }).focus()
    assert.equal(await card.isVisible(), true)
    assert.equal(await card.evaluate(node => getComputedStyle(node).pointerEvents), 'none')
    // Keep the same stacking as the shared hover tip: over popovers, under modal dialogs.
    const layers = await card.evaluate((node) => {
      const root = getComputedStyle(document.documentElement)
      return {
        preview: Number(getComputedStyle(node).zIndex),
        popover: Number(root.getPropertyValue('--bt-z-popover')),
        palette: Number(root.getPropertyValue('--bt-z-palette')),
        modal: Number(root.getPropertyValue('--bt-z-modal')),
      }
    })
    assert.equal(layers.preview, layers.palette)
    assert.ok(layers.popover < layers.preview && layers.preview < layers.modal)
    assert.equal(await card.evaluate(node => node.parentElement === document.body), true)
    // Crossing a gap inside the rail must not start an exit animation.
    const gapTitle = await alpha.evaluate(row => {
      const gap = row.closest('.bt-leftcol')
      row.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: gap }))
      const title = row.title
      row.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: gap }))
      return title
    })
    assert.equal(gapTitle, '')
    const sameCard = await card.elementHandle()

    await room.hover()
    await card.getByText('Waiting for your approval').waitFor()
    await card.getByText('2 members').waitFor()
    assert.equal(await room.getAttribute('title'), '')
    assert.equal(await card.count(), 1)
    assert.equal(await card.evaluate((node, previous) => node === previous, sameCard), true)
    assert.equal(await alpha.getAttribute('title'), alphaTitle)
    assert.equal(await card.getByText('Beta Bot: The checklist is ready for tomorrow.').count(), 0)

    await page.evaluate(() => window.approveRailFixture())
    await card.getByText('Beta Bot: The checklist is ready for tomorrow.').waitFor()
    await page.evaluate(() => window.startGroupWorkFixture())
    await card.getByText('Alpha Bot · Checking the group…').waitFor()
    await page.evaluate(() => window.renameRailFixture())
    await card.getByText('Project Sync (renamed)', { exact: true }).waitFor()
    assert.equal(await room.getAttribute('title'), '')
    assert.deepEqual(await page.evaluate(() => window.opened), [])
    await page.mouse.move(400, 250)
    await card.waitFor({ state: 'hidden' })
    assert.equal(await room.getAttribute('title'), 'Project Sync (renamed)')
  })

  await t.test('Tab between adjacent rows switches the preview without starting its exit animation', async () => {
    const page = await openRail({ reducedMotion: 'no-preference' })
    const chief = page.getByRole('button', { name: /Chief/ })
    await tabTo(page, chief)
    const card = page.getByRole('tooltip')
    await card.getByText('Team lead').waitFor()
    const original = await card.elementHandle()
    await original.evaluate(node => {
      window.exits = 0
      new MutationObserver(records => { window.exits += records.length })
        .observe(node, { attributeFilter: ['data-leaving'] })
    })

    await page.keyboard.press('Tab')
    await page.waitForFunction(() => document.activeElement?.matches('[data-rail-preview][aria-describedby]'))
    assert.equal(await chief.getAttribute('aria-describedby'), null)
    assert.equal(await original.evaluate(node => node.isConnected && node.id === document.activeElement.getAttribute('aria-describedby')), true)
    assert.equal(await page.evaluate(() => window.exits), 0)
    await page.keyboard.press('Shift+Tab')
    await card.getByText('Team lead').waitFor()
    assert.equal(await page.evaluate(() => window.exits), 0)
    await page.getByRole('button', { name: 'Outside' }).focus()
    await card.waitFor({ state: 'hidden' })
    assert.equal(await chief.getAttribute('aria-describedby'), null)
  })

  await t.test('Tab describes the focused row, Escape dismisses and Enter still opens it', async () => {
    const page = await openRail()
    const chief = page.getByRole('button', { name: /Chief/ })
    await tabTo(page, chief)
    const card = page.getByRole('tooltip')
    await card.getByText('Team lead').waitFor()
    assert.equal(await chief.getAttribute('aria-describedby'), await card.getAttribute('id'))
    const before = await card.boundingBox()
    await chief.evaluate(row => {
      const spacer = document.createElement('div')
      spacer.style.cssText = 'height:48px;flex:none'
      row.before(spacer)
    })
    await page.waitForFunction(y => document.querySelector('[role="tooltip"]')?.getBoundingClientRect().top > y + 20, before.y)
    await page.keyboard.press('Escape')
    await card.waitFor({ state: 'hidden' })
    assert.equal(await chief.getAttribute('aria-describedby'), null)
    assert.equal(await chief.evaluate(node => node === document.activeElement), true)
    await tabTo(page, page.getByRole('button', { name: /Beta Bot/ }))
    await card.getByText('The handoff is ready.').waitFor()
    await page.keyboard.press('Enter')
    await card.waitFor({ state: 'hidden' })
    assert.deepEqual(await page.evaluate(() => window.opened), ['beta'])
  })

  await t.test('the preview fits a narrow viewport and closes on scroll or expanding the sidebar', async () => {
    const page = await openRail({ viewport: { width: 245, height: 640 } })
    const room = page.getByRole('button', { name: /Project Sync/ })
    const card = page.getByRole('tooltip')
    await room.hover()
    await card.waitFor()
    const rail = await page.locator('.bt-leftcol').boundingBox()
    const box = await card.boundingBox()
    assert.ok(box.x >= rail.x + rail.width && box.x + box.width <= 245)
    assert.ok(box.y >= 0 && box.y + box.height <= 640)
    // A streaming reply can scroll independently of the fixed rail.
    await page.locator('#root').dispatchEvent('scroll')
    assert.equal(await card.isVisible(), true)
    await page.locator('.bt-list').dispatchEvent('scroll')
    await card.waitFor({ state: 'hidden' })

    await page.setViewportSize({ width: 820, height: 580 })
    await page.mouse.move(400, 200)
    await room.hover()
    await card.waitFor()
    await page.evaluate(() => window.expandRailFixture())
    await page.locator('.bt-leftcol[data-left="open"]').waitFor()
    await card.waitFor({ state: 'hidden' })
    assert.match(await room.innerText(), /Waiting for your approval/)
    await room.hover()
    assert.equal(await card.count(), 0)
  })
})
