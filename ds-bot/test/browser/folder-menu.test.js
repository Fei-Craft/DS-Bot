import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import BrowseDirectoryPicker from '@deepseek-ai/dsh-host-directory-picker-browse'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { ZH } from '../../src/client/locales/zh.js'

const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `
      import { createElement as h, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { FolderMenu } from './src/client/folder-menu.js'
      function Example() {
        const [value, setValue] = useState(window.startPath)
        const actions = { folders: () => ({ picker: window.picker, folders: [] }), folderList: window.list, folderPick: window.pick }
        return h(FolderMenu, { value, team: window.picker === 'native', actions, run: promise => promise, onPick: setValue })
      }
      createRoot(document.getElementById('root')).render(h(Example))
    `,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})

async function open(t, initial, list, pick) {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  const browser = await chromium.launch({ headless: true, executablePath }).catch(error => {
    if (executablePath) throw error
    return chromium.launch({ headless: true, channel: 'chrome' })
  })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.stack ?? error.message))
  t.after(() => assert.deepEqual(pageErrors, [], 'uncaught browser errors'))
  // Like the DSH web client, the fixture needs an origin for browser storage.
  const url = 'http://dsbot.test/'
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto(url)
  await page.evaluate(({ platform, ...props }) => {
    if (props.picker === 'native') window.dsBotApp = {}
    if (platform) Object.defineProperty(navigator, 'platform', { value: platform })
    Object.assign(window, props)
  }, initial)
  if (list) await page.exposeFunction('list', list)
  if (pick) await page.exposeFunction('pick', pick)
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  assert.deepEqual(pageErrors, [], 'the folder menu must load successfully')
  return page
}

test('folder menu can reveal and navigate hidden directories returned by the DSH browse picker', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ds-bot-picker-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const name of ['visible', '.agents', '.dsh/.nested']) await mkdir(join(root, name), { recursive: true })
  await writeFile(join(root, '.secret'), '')
  const host = new Context()
  t.after(() => host.fiber.dispose())
  await host.plugin(BrowseDirectoryPicker)
  const picker = host.get('directoryPicker').capability()
  const page = await open(t, { startPath: root, picker: 'browse' }, async (path, options) => {
    const listing = await picker.list(path)
    return options?.includeHidden ? listing : { ...listing, entries: listing.entries.filter(entry => !entry.hidden) }
  })
  await page.getByRole('button', { name: `Working folder: ${basename(root)}`, exact: true }).click()
  await page.getByRole('menuitem', { name: 'Browse folders…' }).click()
  await page.getByRole('menuitem', { name: 'visible', exact: true }).waitFor()
  const hidden = page.getByRole('button', { name: /^(Show|Hide) hidden$/ })
  const folder = name => page.getByRole('menuitem', { name, exact: true })
  assert.equal(await folder('.dsh').count(), 0)
  assert.equal(await hidden.count(), 1, 'the browse menu needs a way to reveal hidden directories')
  assert.equal(await hidden.getAttribute('aria-pressed'), 'false')
  await hidden.click()
  await folder('.agents').waitFor()
  assert.equal(await folder('.secret').count(), 0)
  await folder('.dsh').click()
  await folder('.nested').waitFor()
  assert.equal(await hidden.getAttribute('aria-pressed'), 'true')
  await hidden.press('Space')
  assert.equal(await folder('.nested').count(), 0)
  await page.getByText('No folders inside.', { exact: true }).waitFor()
  await hidden.press('Space')
  await folder('.nested').waitFor()
  await folder('Up one level').click()
  await folder('.agents').click()
  await page.getByText('No folders inside.', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Use this folder' }).click()
  await page.getByRole('button', { name: 'Working folder: .agents', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Browse folders…' }).click()
  await page.getByText('No folders inside.', { exact: true }).waitFor()
  assert.equal(await page.locator('[aria-current=location]').getAttribute('title'), join(root, '.agents'))
})

test('the native folder menu accepts a hidden path after the system chooser is cancelled', async t => {
  let picks = 0
  const page = await open(t, { startPath: '/work', picker: 'native', platform: 'MacIntel' }, undefined, () => { picks++; return null })
  const trigger = page.getByRole('button', { name: 'Team workspace: /work', exact: true })
  await trigger.click()
  await page.getByRole('menuitem', { name: 'Choose a folder…' }).click()
  await trigger.click()
  assert.equal(picks, 1)
  const hint = 'In the Mac folder picker, press ⌘⇧. to show hidden folders.'
  await page.getByText(hint, { exact: true }).waitFor()
  assert.equal(ZH[hint], '在 Mac 文件夹选择窗口中，按 ⌘⇧. 可显示隐藏文件夹。')
  await page.getByRole('menuitem', { name: 'Enter a path…' }).click()
  const path = page.getByRole('textbox', { name: 'Folder path' })
  await path.fill('/work/.agents')
  await path.press('Enter')
  await page.getByRole('button', { name: 'Team workspace: /work/.agents', exact: true }).waitFor()
})
