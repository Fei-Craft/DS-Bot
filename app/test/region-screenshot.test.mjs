import assert from 'node:assert/strict'
import { stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { createRegionScreenshot } from '../src/region-screenshot.mjs'

test('region screenshot uses the macOS selection tool and removes its private output', async () => {
  let folder
  const commandStarted = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const png = Buffer.from([137, 80, 78, 71])
  const capture = createRegionScreenshot(() => 'denied', async (command, args) => {
    const target = args.at(-1)
    folder = dirname(target)
    commandStarted.resolve({ command, args })
    await finish.promise
    await writeFile(target, png)
  })
  const result = capture()
  const { command, args } = await commandStarted.promise
  const concurrent = await capture()
  finish.resolve()
  assert.equal(command, '/usr/sbin/screencapture')
  assert.deepEqual(args.slice(0, -1), ['-i', '-s', '-x', '-t', 'png'])
  assert.deepEqual(concurrent, { status: 'cancelled' })
  assert.deepEqual(await result, { status: 'captured', png })
  await assert.rejects(stat(folder), { code: 'ENOENT' })
})

test('region screenshot distinguishes cancellation, native failure and permission denial', async () => {
  let access = 'denied'
  let error
  let folder
  const capture = createRegionScreenshot(() => access, async (_command, args) => {
    folder = dirname(args.at(-1))
    if (error) throw error
  })

  assert.deepEqual(await capture(), { status: 'cancelled' })
  await assert.rejects(stat(folder), { code: 'ENOENT' })
  error = { code: 1, stderr: 'screencapture: user canceled' }
  assert.deepEqual(await capture(), { status: 'cancelled' })
  error = { code: 1, stderr: 'screencapture: could not create image' }
  assert.deepEqual(await capture(), { status: 'permission' })
  access = 'granted'
  assert.deepEqual(await capture(), { status: 'failed' })
  await assert.rejects(stat(folder), { code: 'ENOENT' })
})

test('region screenshot honors stderr on exit zero without a PNG', async () => {
  let access = 'denied'
  let stderr = 'screencapture: could not create image from rect'
  const capture = createRegionScreenshot(() => access, async () => ({ stderr }))

  assert.deepEqual(await capture(), { status: 'permission' })
  access = 'granted'
  assert.deepEqual(await capture(), { status: 'failed' })
  stderr = 'screencapture: user cancelled'
  assert.deepEqual(await capture(), { status: 'cancelled' })
})

test('region screenshot checks screen access before treating silent exit one as cancellation', async () => {
  let access = 'denied'
  const capture = createRegionScreenshot(() => access, async () => { throw { code: 1, stderr: ' ' } })

  assert.deepEqual(await capture(), { status: 'permission' })
  access = 'restricted'
  assert.deepEqual(await capture(), { status: 'permission' })
  access = 'granted'
  assert.deepEqual(await capture(), { status: 'cancelled' })
})
