import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `
      import { createElement as h } from 'react'
      import { createRoot } from 'react-dom/client'
      import { BotSchedules, SchedulesPage } from './src/client/schedules.js'
      import { SHELL_CSS, botOwnCss } from './src/client/styles.js'

      const bot = { id: 'chief', name: 'Chief' }
      const root = document.getElementById('root')
      const roster = {
        bots: [bot], byId: { chief: bot }, rooms: [], roomsById: {},
        readOnly: root.hasAttribute('data-read-only'),
      }
      const schedule = {
        id: 'weekly', botId: 'chief', sessionId: 'part-7', status: 'active',
        title: 'Ops handoff', prompt: 'List what needs review.', kind: 'weekly',
        time: '09:25:30.000', timeZone: 'Asia/Shanghai', weekdays: [2, 4],
        scheduledAt: '2080-01-02T01:25:30.000Z', updatedAt: '2079-12-31T07:00:00.000Z',
      }
      const legacy = {
        ...schedule, id: 'custom', title: '  Status reminder  ', kind: 'cron',
        expression: '25 9 * * 2', status: 'paused', updatedAt: undefined,
      }
      const once = { ...schedule, id: 'once', title: 'One-off reminder', kind: 'after', scheduledAt: '2080-01-02T01:25:30.437Z' }
      const absolute = { ...once, id: 'absolute', title: 'Absolute reminder', kind: 'at' }
      let view = {
        available: true, canPause: true, canEdit: !root.hasAttribute('data-no-edit'),
        tasks: [schedule, once, absolute, legacy, { ...legacy, id: 'masked', title: 'Masked reminder', canEdit: false }],
      }
      if (root.hasAttribute('data-intervals')) {
        view.tasks = [schedule, ...[90, 691200].map(everySeconds => ({
          ...schedule, kind: 'every', id: String(everySeconds), title: 'Interval ' + everySeconds, everySeconds,
        }))]
      }
      if (root.hasAttribute('data-script-only')) {
        view = {
          ...view, available: false, scriptAvailable: true,
          tasks: [{ ...schedule, id: 'script', title: 'Script check', mode: 'script', kind: 'every', everySeconds: 300, script: 'return null;' }],
        }
      }
      window.scheduleEdits = []
      window.scheduleCreate = []
      window.scheduleReads = 0
      window.setTaskEditBlocked = (id, blocked) => {
        view = id === null ? { ...view, canEdit: !blocked } : {
          ...view, tasks: view.tasks.map(task => task.id === id ? {
            ...task, canEdit: !blocked, prompt: blocked ? '[hidden until vault unlocks]' : 'Fresh host prompt.',
          } : task),
        }
        document.dispatchEvent(new Event('visibilitychange'))
      }
      window.endTask = () => {
        view = { ...view, tasks: view.tasks.map(task => task.id === 'once' ? { ...task, status: 'ended' } : task) }
        document.dispatchEvent(new Event('visibilitychange'))
      }
      const actions = {
        schedules: async () => {
          window.scheduleReads += 1
          if (root.hasAttribute('data-old-poll') && window.scheduleReads === 2) {
            const snapshot = view
            await new Promise(resolve => { window.releasePoll = resolve })
            return snapshot
          }
          if (root.hasAttribute('data-old-poll') && window.scheduleReads === 3) {
            await new Promise(resolve => { window.releaseConflictRead = resolve })
          }
          if (root.hasAttribute('data-delete-on-conflict-refresh') && window.scheduleReads === 2) {
            view = { ...view, tasks: view.tasks.filter(task => task.id !== 'once') }
          }
          if (root.hasAttribute('data-refresh-fails') && window.scheduleReads === 2) {
            await new Promise((resolve, reject) => {
              window.rejectRefresh = () => reject(new Error('Schedule refresh could not reach the host.'))
            })
          }
          if (root.hasAttribute('data-late-refresh-fails') && window.scheduleReads === 3) throw new Error('Schedule refresh could not reach the host.')
          return view
        },
        scheduleEdit: async (body) => {
          window.scheduleEdits.push(body)
          if (body.id === 'weekly' && window.scheduleEdits.length === 1) throw new Error('The schedule service is temporarily unavailable.')
          if (body.id === 'once' && window.scheduleEdits.length === 1
            && (root.hasAttribute('data-old-poll') || root.hasAttribute('data-refresh-fails') || root.hasAttribute('data-delete-on-conflict-refresh'))) {
            view = { ...view, tasks: view.tasks.map(task => task.id === 'once'
              ? { ...task, title: 'Updated one-off reminder', updatedAt: '2079-12-31T07:01:00.000Z' } : task) }
          }
          if (body.id === 'once' && root.hasAttribute('data-late-refresh-fails')) {
            await new Promise(resolve => { window.releaseSave = resolve })
          }
          const current = view.tasks.find(task => task.id === body.id)
          if ((current.updatedAt ?? null) !== body.expectedUpdatedAt) {
            throw Object.assign(new Error('The task just changed. Try again.'), { code: 'bot/conflict' })
          }
          view = { ...view, tasks: view.tasks.map(task => task.id === body.id ? {
            ...task, updatedAt: '2080-01-01T02:03:04.000Z', ...(body.title === undefined ? {} : { title: body.title }),
            ...(body.prompt === undefined ? {} : { prompt: body.prompt }),
            ...(body.when === undefined ? {} : { time: body.when.time, scheduledAt: body.when.at ?? '2080-01-04T01:45:15.000Z' }),
          } : task) }
          const savedView = view
          if (body.id === 'once' && root.hasAttribute('data-delay-save')) {
            await new Promise(resolve => { window.releaseSave = resolve })
          }
          return savedView
        },
        scheduleCreate: async (body) => { window.scheduleCreate.push(body); return view },
      }
      const style = document.createElement('style')
      style.textContent = botOwnCss(SHELL_CSS) + '*{animation:none!important;transition:none!important}'
      document.head.append(style)
      createRoot(root).render(h(root.hasAttribute('data-bot-settings') ? BotSchedules : SchedulesPage, { roster, actions, bot }))
    `,
  },
  bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
})

test('scheduled tasks can be edited without changing their target or deleting a task', async (t) => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  t.after(() => browser.close())
  const open = async (attrs = '') => {
    const page = await browser.newPage({ timezoneId: 'America/Los_Angeles', viewport: { width: 700, height: 650 } })
    page.setDefaultTimeout(2500)
    await page.setContent(`<div class="bt-settings-page" id="root" ${attrs}></div>`)
    await page.addScriptTag({ content: outputFiles[0].text })
    await page.getByText(attrs.includes('data-script-only') ? 'Script check' : 'Ops handoff', { exact: true }).waitFor()
    return page
  }
  const row = (page, text) => page.locator('.bt-task').filter({ has: page.getByText(text, { exact: true }) })

  await t.test('keep exact intervals on rename and only submit supported replacements', async () => {
    const page = await open('data-intervals')
    try {
      const edit = title => row(page, title).getByRole('button', { name: 'Edit task' }).click()
      const save = page.getByRole('button', { name: 'Save changes' })
      await edit('Interval 90')
      await page.getByText('Every 90 seconds', { exact: true }).first().waitFor()
      await page.getByLabel('Name', { exact: true }).fill('Short interval')
      await save.click()
      await edit('Short interval')
      await page.getByRole('button', { name: 'Every day', exact: true }).click()
      await save.click()
      await edit('Interval 691200')
      const count = page.getByLabel('How many')
      await count.fill('9')
      assert.equal(await save.isDisabled(), true)
      await count.fill('7')
      await save.click()
      await page.waitForFunction(() => window.scheduleEdits.length === 3)
      const edits = await page.evaluate(() => window.scheduleEdits)
      assert.equal(Object.hasOwn(edits[0], 'when'), false)
      assert.equal(edits[1].when.kind, 'daily')
      assert.deepEqual(edits[2].when, { kind: 'every', minutes: 10080 })
    } finally {
      await page.close()
    }
  })

  await t.test('prefill weekly fields, retain the draft on failure, and render the refreshed next run', async () => {
    const page = await open()
    try {
      const task = row(page, 'Ops handoff')
      const before = await task.locator('.bt-task-next').innerText()
      const edit = task.getByRole('button', { name: 'Edit task' })
      await edit.focus()
      await page.keyboard.press('Enter')
      const name = page.getByLabel('Name', { exact: true })
      await name.waitFor()
      assert.equal(await name.inputValue(), 'Ops handoff')
      assert.equal(await name.evaluate(element => element === document.activeElement), true)
      assert.equal(await page.getByLabel('What to do').inputValue(), 'List what needs review.')
      assert.equal(await page.getByRole('button', { name: 'Send to' }).count(), 0)
      assert.equal(await page.getByLabel('Time', { exact: true }).inputValue(), '09:25:30')
      assert.equal(await page.getByRole('group', { name: 'Days' }).locator('[aria-pressed=true]').count(), 2)

      await name.fill('Weekly Ops handoff')
      await page.getByLabel('Time', { exact: true }).fill('09:45:15')
      await page.getByRole('button', { name: 'Save changes' }).click()
      await page.getByRole('alert').getByText('The schedule service is temporarily unavailable.').waitFor()
      assert.equal(await name.inputValue(), 'Weekly Ops handoff')
      assert.equal(await page.getByLabel('Time', { exact: true }).inputValue(), '09:45:15')
      await page.getByRole('button', { name: 'Save changes' }).click()
      const updated = row(page, 'Weekly Ops handoff')
      await updated.waitFor()
      assert.notEqual(await updated.locator('.bt-task-next').innerText(), before)
      assert.equal(await name.count(), 0)
      assert.equal(await updated.getByRole('button', { name: 'Edit task' }).evaluate(element => element === document.activeElement), true)
      const payload = {
        sessionId: 'part-7', id: 'weekly', expectedUpdatedAt: '2079-12-31T07:00:00.000Z',
        title: 'Weekly Ops handoff', when: { kind: 'weekly', time: '09:45:15', timeZone: 'Asia/Shanghai', weekdays: [2, 4] },
      }
      assert.deepEqual(await page.evaluate(() => window.scheduleEdits), [payload, payload])
    } finally { await page.close() }
  })

  await t.test('edit the prompt of a paused custom schedule from Bot settings', async () => {
    const page = await open('data-bot-settings')
    try {
      const task = row(page, 'Status reminder')
      await task.getByRole('button', { name: 'Edit task' }).click()
      const form = page.getByRole('form', { name: 'Edit task' })
      assert.equal(await form.getByRole('button', { name: 'Once', exact: true }).count(), 0)
      assert.equal(await form.getByLabel('Name', { exact: true }).inputValue(), '  Status reminder  ')
      await form.getByLabel('What to do').fill('Summarize open questions.')
      await form.getByRole('button', { name: 'Save changes' }).click()
      await form.waitFor({ state: 'detached' })
      assert.equal(await task.getByRole('button', { name: 'Resume task' }).count(), 1)
      assert.deepEqual(await page.evaluate(() => window.scheduleEdits), [{
        sessionId: 'part-7', id: 'custom', expectedUpdatedAt: null, prompt: 'Summarize open questions.',
      }])
      assert.equal(await row(page, 'Masked reminder').getByRole('button', { name: 'Edit task' }).count(), 0)
    } finally { await page.close() }
  })

  await t.test('a one-time edit can show whole seconds without rewriting the original milliseconds', async () => {
    const page = await open()
    try {
      const form = page.getByRole('form', { name: 'Edit task' })
      const cases = [['once', 'One-off reminder'], ['absolute', 'Absolute reminder']]
      for (const [, title] of cases) {
        await row(page, title).getByRole('button', { name: 'Edit task' }).click()
        assert.equal(await form.getByLabel('Date and time').inputValue(), '2080-01-01T17:25:30')
        await form.getByLabel('Name', { exact: true }).fill(`${title} renamed`)
        await form.getByRole('button', { name: 'Save changes' }).click()
        await form.waitFor({ state: 'detached' })
      }
      assert.deepEqual(await page.evaluate(() => window.scheduleEdits), cases.map(([id, title]) => ({
        sessionId: 'part-7', id, expectedUpdatedAt: '2079-12-31T07:00:00.000Z', title: `${title} renamed`,
      })))
    } finally { await page.close() }
  })

  await t.test('retain a one-time edit on conflict and load the new version when reopened', async () => {
    const page = await open('data-refresh-fails')
    try {
      await page.setViewportSize({ width: 390, height: 600 })
      const task = row(page, 'One-off reminder')
      const edit = task.getByRole('button', { name: 'Edit task' })
      const form = page.getByRole('form', { name: 'Edit task' })
      await edit.click()
      const time = form.getByLabel('Date and time')
      assert.equal(await time.inputValue(), '2080-01-01T17:25:30')
      const save = form.getByRole('button', { name: 'Save changes' })
      assert.equal(await save.isEnabled(), false)
      await time.fill('2027-03-14T02:30')
      assert.equal(await time.inputValue(), '2027-03-14T02:30')
      assert.equal(await save.isEnabled(), false)
      await form.getByRole('alert').getByText('This time does not exist in your time zone.').waitFor()
      assert.deepEqual(await page.evaluate(() => window.scheduleEdits), [])
      await time.fill('2080-01-02T20:00:25')
      await save.click()
      await form.getByRole('alert').getByText('The task changed. Close the editor and open it again.').waitFor()
      assert.equal(await time.inputValue(), '2080-01-02T20:00:25')
      assert.equal(await form.getByLabel('Name', { exact: true }).inputValue(), 'One-off reminder')
      const cancel = form.getByRole('button', { name: 'Cancel' })
      assert.equal(await cancel.isEnabled(), true, 'closing the draft does not have to wait for the refresh')
      assert.equal(await save.isEnabled(), false)
      await form.evaluate(element => element.requestSubmit())
      assert.equal(await page.evaluate(() => window.scheduleEdits.length), 1)
      await page.waitForFunction(() => typeof window.rejectRefresh === 'function')
      await page.evaluate(() => window.rejectRefresh())
      await form.getByRole('alert').getByText('Schedule refresh could not reach the host.').waitFor()
      await form.getByRole('button', { name: 'Retry' }).click()
      const updated = row(page, 'Updated one-off reminder')
      await updated.waitFor()
      assert.equal(await time.inputValue(), '2080-01-02T20:00:25')
      assert.equal(await save.isEnabled(), false, 'the old draft cannot submit against the new version')
      await cancel.click()
      const reopen = updated.getByRole('button', { name: 'Edit task' })
      assert.equal(await reopen.evaluate(element => element === document.activeElement), true)
      await reopen.click()
      assert.equal(await form.getByLabel('Name', { exact: true }).inputValue(), 'Updated one-off reminder')
      assert.equal(await page.evaluate(() => window.scheduleReads), 4)
      assert.equal(await time.inputValue(), '2080-01-01T17:25:30')
      await time.fill('2080-01-02T20:00:25')
      await form.getByRole('button', { name: 'Save changes' }).click()
      await form.waitFor({ state: 'detached' })
      assert.deepEqual(await page.evaluate(() => window.scheduleEdits), ['07:00', '07:01'].map(revision => ({
        sessionId: 'part-7', id: 'once', expectedUpdatedAt: `2079-12-31T${revision}:00.000Z`,
        when: { kind: 'at', at: '2080-01-03T04:00:25.000Z' },
      })))
    } finally { await page.close() }
  })

  await t.test('remove a task deleted elsewhere before the conflict refresh returns', async () => {
    const page = await open('data-delete-on-conflict-refresh')
    try {
      const task = row(page, 'One-off reminder')
      await task.getByRole('button', { name: 'Edit task' }).click()
      const form = page.getByRole('form', { name: 'Edit task' })
      await form.getByLabel('Name', { exact: true }).fill('Local draft')
      await form.getByRole('button', { name: 'Save changes' }).click()
      await task.waitFor({ state: 'detached' })
      assert.equal(await form.count(), 0)
      assert.equal(await row(page, 'Absolute reminder').count(), 1)
      assert.deepEqual(await page.evaluate(() => [window.scheduleReads, window.scheduleEdits.length]), [2, 1])
    } finally { await page.close() }
  })

  await t.test('keyboard cancel keeps focus on the task while a conflict refresh is pending', async () => {
    const page = await open('data-refresh-fails')
    try {
      const task = row(page, 'One-off reminder')
      const edit = task.getByRole('button', { name: 'Edit task' })
      const form = page.getByRole('form', { name: 'Edit task' })
      await edit.focus()
      await page.keyboard.press('Enter')
      await form.getByLabel('Name', { exact: true }).fill('Local draft')
      await form.getByRole('button', { name: 'Save changes' }).click()
      await form.getByRole('alert').waitFor()
      await page.waitForFunction(() => typeof window.rejectRefresh === 'function')
      await form.getByRole('button', { name: 'Cancel' }).focus()
      await page.keyboard.press('Enter')
      await form.waitFor({ state: 'detached' })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      assert.equal(await edit.isEnabled(), false)
      assert.equal(await task.locator('.bt-task-copy').evaluate(node => node === document.activeElement), true)
      await page.evaluate(() => window.rejectRefresh())
    } finally { await page.close() }
  })

  const startDelayedSave = async (page) => {
    await row(page, 'One-off reminder').getByRole('button', { name: 'Edit task' }).click()
    const form = page.getByRole('form', { name: 'Edit task' })
    await form.getByLabel('Name', { exact: true }).fill('One-off renamed')
    await form.getByRole('button', { name: 'Save changes' }).click()
    await page.waitForFunction(() => typeof window.releaseSave === 'function')
    return form
  }

  await t.test('a slow save does not undo the visible result of a later save', async () => {
    const page = await open('data-delay-save')
    try {
      const forms = await startDelayedSave(page)
      await row(page, 'Absolute reminder').getByRole('button', { name: 'Edit task' }).click()
      await forms.last().getByLabel('Name', { exact: true }).fill('Absolute renamed')
      await forms.last().getByRole('button', { name: 'Save changes' }).click()
      await row(page, 'Absolute renamed').waitFor()
      await page.evaluate(() => window.releaseSave())
      await forms.waitFor({ state: 'detached' })
      assert.equal(await row(page, 'Absolute renamed').count(), 1)
      await row(page, 'One-off renamed').waitFor()
      await page.waitForFunction(() => window.scheduleReads === 2)
    } finally { await page.close() }
  })

  await t.test('a delayed save keeps the newer task visibility when the follow-up refresh fails', async () => {
    const page = await open('data-late-refresh-fails')
    try {
      const form = await startDelayedSave(page)
      const protectedTask = row(page, 'Absolute reminder')
      await page.evaluate(() => window.setTaskEditBlocked('absolute', true))
      const mask = protectedTask.getByText('[hidden until vault unlocks]', { exact: true })
      await mask.waitFor()
      await page.evaluate(() => window.releaseSave())
      await form.waitFor({ state: 'detached' })
      assert.equal(await mask.count(), 1)
      assert.equal(await protectedTask.getByRole('button', { name: 'Edit task' }).count(), 0)
      await page.waitForFunction(() => window.scheduleReads === 3)
      await page.getByText('Schedule refresh could not reach the host.').waitFor()
      await page.getByRole('button', { name: 'Retry' }).click()
      await row(page, 'One-off renamed').waitFor()
      assert.equal(await form.getByLabel('Name', { exact: true }).inputValue(), 'One-off renamed')
      assert.equal(await mask.count(), 1)
    } finally { await page.close() }
  })

  await t.test('withdraw the open editor when a one-time task finishes', async () => {
    const page = await open()
    try {
      const task = row(page, 'One-off reminder')
      await task.getByRole('button', { name: 'Edit task' }).click()
      const form = page.getByRole('form', { name: 'Edit task' })
      await form.waitFor()
      await page.evaluate(() => window.endTask())
      await task.getByRole('button', { name: 'Edit task' }).waitFor({ state: 'detached' })
      await form.waitFor({ state: 'detached' })
    } finally { await page.close() }
  })

  await t.test('an earlier poll cannot displace a conflict refresh', async () => {
    const page = await open('data-old-poll')
    try {
      await row(page, 'One-off reminder').getByRole('button', { name: 'Edit task' }).click()
      const form = page.getByRole('form', { name: 'Edit task' })
      await form.getByLabel('Name', { exact: true }).fill('My draft')
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await page.waitForFunction(() => typeof window.releasePoll === 'function')
      await form.getByRole('button', { name: 'Save changes' }).click()
      await page.waitForFunction(() => typeof window.releaseConflictRead === 'function')
      await page.evaluate(() => window.releasePoll())
      await page.evaluate(() => window.releaseConflictRead())
      await row(page, 'Updated one-off reminder').waitFor()
      assert.equal(await form.getByLabel('Name', { exact: true }).inputValue(), 'My draft')
    } finally { await page.close() }
  })

  await t.test('withdraw the existing editor when the host hides a task and reopen only with its fresh values', async () => {
    const page = await open()
    try {
      const task = row(page, 'Ops handoff')
      const edit = task.getByRole('button', { name: 'Edit task' })
      const form = page.getByRole('form', { name: 'Edit task' })
      await edit.click()
      await form.getByLabel('What to do').fill('Draft with private details.')
      await page.evaluate(() => window.setTaskEditBlocked('weekly', true))
      await task.getByText('[hidden until vault unlocks]', { exact: true }).waitFor()
      await form.waitFor({ state: 'detached' })
      assert.equal(await edit.count(), 0)
      await page.evaluate(() => window.setTaskEditBlocked('weekly', false))
      await edit.click()
      assert.equal(await form.getByLabel('What to do').inputValue(), 'Fresh host prompt.')
      assert.equal(await form.getByRole('button', { name: 'Save changes' }).isEnabled(), false)
      await page.evaluate(() => window.setTaskEditBlocked(null, true))
      await form.waitFor({ state: 'detached' })
      assert.equal(await edit.count(), 0)
    } finally { await page.close() }
  })

  await t.test('the script-only creation form keeps its default interval and script rows are not prompt-editable', async () => {
    const page = await open('data-script-only')
    try {
      assert.equal(await row(page, 'Script check').getByRole('button', { name: 'Edit task' }).count(), 0)
      await page.getByRole('button', { name: 'New task' }).click()
      assert.equal(await page.getByRole('button', { name: 'Repeat', exact: true }).getAttribute('aria-pressed'), 'true')
      assert.equal(await page.getByLabel('How many').inputValue(), '5')
      assert.match(await page.getByRole('button', { name: 'Unit' }).innerText(), /minutes/)
      assert.equal(await page.evaluate(() => window.scheduleEdits.length + window.scheduleCreate.length), 0)
    } finally { await page.close() }
  })

  await t.test('read-only or older hosts cannot edit and the create flow still sends a target', async () => {
    const old = await open('data-no-edit')
    const readOnly = await open('data-read-only')
    try {
      assert.equal(await old.getByRole('button', { name: 'Edit task' }).count(), 0)
      assert.equal(await readOnly.getByRole('button', { name: 'Edit task', disabled: false }).count(), 0)
      await old.getByRole('button', { name: 'New task' }).click()
      assert.equal(await old.getByRole('button', { name: 'Send to' }).count(), 1)
      await old.getByLabel('Name', { exact: true }).fill('New reminder')
      await old.getByLabel('What to do').fill('Check reminders.')
      await old.getByRole('button', { name: 'Create task' }).click()
      await old.getByRole('button', { name: 'New task' }).waitFor()
      assert.equal(await old.evaluate(() => window.scheduleCreate[0].target), 'chief')
    } finally {
      await old.close()
      await readOnly.close()
    }
  })
})
