import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gateScope } from '../src/host/browser/gate.js'
import { toolDefs as refsTools } from '../src/host/browser/refs.js'
import { createSession, inspectUploadTarget, inspectWriteTarget } from '../src/host/browser/session.js'

function createUploadMock({
  yaml = '- button "Select from computer" [ref=e1]',
  url = 'https://example.test/upload',
  onEvaluate,
  onSetInputFiles,
  onClick,
} = {}) {
  let currentYaml = yaml
  let currentUrl = url
  let closed = false
  const page = new EventEmitter()
  Object.assign(page, {
    setYaml(next) { currentYaml = next },
    setUrl(next) { currentUrl = next },
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    isClosed: () => closed,
    url: () => currentUrl,
    title: async () => 'Upload test',
    ariaSnapshot: async () => currentYaml,
    waitForLoadState: async () => {},
    locator: (selector) => ({
      count: async () => 1,
      evaluate: async (fn, arg) => (onEvaluate ? onEvaluate(fn, arg, selector) : null),
      setInputFiles: async (files, opts) => (onSetInputFiles ? onSetInputFiles(files, opts, selector) : undefined),
      click: async (opts) => (onClick ? onClick(opts, selector) : undefined),
    }),
    close: async () => {
      if (closed) return
      closed = true
      page.emit('close')
    },
  })
  const context = new EventEmitter()
  context.pages = () => (closed ? [] : [page])
  context.cookies = async () => []
  context.close = async () => { await page.close() }
  return { page, context }
}

function makeTempFiles(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-upload-unit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fileA = join(dir, 'photo-a.jpg')
  const fileB = join(dir, 'photo-b.jpg')
  writeFileSync(fileA, 'a-bytes')
  writeFileSync(fileB, 'b-bytes')
  return { dir, fileA, fileB }
}

test('browser_upload tool description documents file inputs and file-chooser buttons', () => {
  const uploadTool = refsTools.find(tool => tool.name === 'browser_upload')
  assert.ok(uploadTool)
  assert.match(uploadTool.description, /file input/i)
  assert.match(uploadTool.description, /file chooser/i)
})

test('upload() uses direct setInputFiles for direct file inputs without clicking', async (t) => {
  const { dir, fileA } = makeTempFiles(t)
  let clicks = 0
  let setCalls = 0
  let receivedFiles = null
  const { page, context } = createUploadMock({
    onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'direct' : null),
    onSetInputFiles: files => {
      setCalls += 1
      receivedFiles = files
    },
    onClick: () => { clicks += 1 },
  })
  const session = createSession({
    context,
    page,
    botId: 'b1',
    actionTimeout: 500,
    downloadDir: async () => dir,
    uploadRoots: async () => [dir],
  })
  t.after(() => session.close())

  const actions = []
  await gateScope.run(action => { actions.push(action) }, () => session.upload('e1', [fileA]))
  assert.equal(actions.length, 1)
  assert.equal(actions[0].kind, 'upload')
  assert.equal(setCalls, 1)
  assert.equal(clicks, 0)
  assert.equal(receivedFiles?.length, 1)
  assert.equal(page.listenerCount('filechooser'), 0)
})

test('upload() falls back to filechooser on Node is not an HTMLInputElement and cleans up listeners', async (t) => {
  const { dir, fileA, fileB } = makeTempFiles(t)
  let clicks = 0
  let chosenFiles = null
  const { page, context } = createUploadMock({
    onEvaluate: () => null,
    onSetInputFiles: () => {
      throw new Error('locator.setInputFiles: Error: Node is not an HTMLInputElement')
    },
    onClick: async () => {
      clicks += 1
      queueMicrotask(() => {
        page.emit('filechooser', {
          isMultiple: () => true,
          setFiles: async files => { chosenFiles = files },
        })
      })
    },
  })
  const session = createSession({
    context,
    page,
    botId: 'b1',
    actionTimeout: 500,
    downloadDir: async () => dir,
    uploadRoots: async () => [dir],
  })
  t.after(() => session.close())

  const actions = []
  await gateScope.run(action => { actions.push(action) }, () => session.upload('e1', [fileA, fileB]))
  assert.equal(actions.length, 1)
  assert.equal(clicks, 1)
  assert.equal(chosenFiles?.length, 2)
  assert.equal(page.listenerCount('filechooser'), 0)
  assert.equal(page.listenerCount('close'), 1) // only trackPage's listener remains
  assert.equal(page.listenerCount('crash'), 1) // only trackPage's listener remains
})

test('upload() never falls back to click on non-HTMLInputElement-unrelated setInputFiles errors', async (t) => {
  const { dir, fileA } = makeTempFiles(t)
  for (const errorMessage of [
    'locator.setInputFiles: Timeout 500ms exceeded.\nCall log:\n  - waiting for locator("aria-ref=e1")',
    'locator.setInputFiles: Error: Element is not attached to the DOM',
    'locator.setInputFiles: Error: strict mode violation: locator resolved to 2 elements',
    'locator.setInputFiles: Error: Non-multiple file input can only accept single file',
  ]) {
    let clicks = 0
    const { page, context } = createUploadMock({
      onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'direct' : null),
      onSetInputFiles: () => { throw new Error(errorMessage) },
      onClick: () => { clicks += 1 },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 500,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(() => {}, () => session.upload('e1', [fileA])),
      error => error instanceof Error && error.message.length > 0,
    )
    assert.equal(clicks, 0, `must not click on error: ${errorMessage}`)
    assert.equal(page.listenerCount('filechooser'), 0)
    await session.close()
  }
})

test('upload() enforces single-file filechooser check and refuses dangerous triggers & TOCTOU mutations before clicking', async (t) => {
  const { dir, fileA, fileB } = makeTempFiles(t)

  // 1. Single-file chooser rejects multiple files cleanly.
  let setFilesCalled = 0
  {
    const { page, context } = createUploadMock({
      onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'filechooser' : null),
      onClick: () => {
        page.emit('filechooser', {
          isMultiple: () => false,
          setFiles: async () => { setFilesCalled += 1 },
        })
      },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 500,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(() => {}, () => session.upload('e1', [fileA, fileB])),
      /only accepts a single file/i,
    )
    assert.equal(setFilesCalled, 0)
    assert.equal(page.listenerCount('filechooser'), 0)
    await session.close()
  }

  // 2. Payment / delete / post triggers are rejected before authorizeWrite and never clicked.
  for (const [kind, label, pattern] of [
    ['payment', 'Pay now', /looks like a payment/i],
    ['delete', 'Delete item', /looks like a delete action/i],
    ['post', 'Publish post', /looks like a post action/i],
  ]) {
    let clicks = 0
    const gated = []
    const { page, context } = createUploadMock({
      onEvaluate: fn => {
        if (fn.name === 'inspectUploadTarget') return 'filechooser'
        if (fn.name === 'inspectWriteTarget') return { kind, label, host: 'example.test', origin: 'https://example.test' }
        return null
      },
      onClick: () => { clicks += 1 },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 500,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(action => { gated.push(action) }, () => session.upload('e1', [fileA])),
      pattern,
    )
    assert.equal(gated.length, 0)
    assert.equal(clicks, 0)
    await session.close()
  }

  // 3. TOCTOU: safe button mutates into a payment button while approval is pending -> rejected before click.
  {
    let clicks = 0
    let mutated = false
    const { page, context } = createUploadMock({
      onEvaluate: fn => {
        if (fn.name === 'inspectUploadTarget') return 'filechooser'
        if (fn.name === 'inspectWriteTarget') {
          return mutated ? { kind: 'payment', label: 'Pay now', host: 'example.test', origin: 'https://example.test' } : null
        }
        return null
      },
      onClick: () => { clicks += 1 },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 500,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(async () => { mutated = true }, () => session.upload('e1', [fileA])),
      /looks like a payment/i,
    )
    assert.equal(clicks, 0)
    await session.close()
  }

  // 3b. TOCTOU on initially direct target (e.g. `<label for="f1">` mutated to `label.htmlFor = 'pay'`) -> rejected before click/setInputFiles.
  {
    let clicks = 0
    let setCalls = 0
    let mutated = false
    const { page, context } = createUploadMock({
      onEvaluate: fn => {
        if (fn.name === 'inspectUploadTarget') return mutated ? 'filechooser' : 'direct'
        if (fn.name === 'inspectWriteTarget') {
          return mutated ? { kind: 'payment', label: 'Pay now', host: 'example.test', origin: 'https://example.test' } : null
        }
        return null
      },
      onSetInputFiles: () => { setCalls += 1 },
      onClick: () => { clicks += 1 },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 500,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(async () => { mutated = true }, () => session.upload('e1', [fileA])),
      /looks like a payment/i,
    )
    assert.equal(clicks, 0)
    assert.equal(setCalls, 0)
    await session.close()
  }

  // 3c. Post-approval cross-origin drift is rejected before touching the page.
  {
    let clicks = 0
    let setCalls = 0
    const { page, context } = createUploadMock({
      url: 'https://example.test/upload',
      onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'filechooser' : null),
      onSetInputFiles: () => { setCalls += 1 },
      onClick: () => { clicks += 1 },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 500,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(async () => { page.setUrl('https://other.test/checkout') }, () => session.upload('e1', [fileA])),
      /action changed while approval was pending/i,
    )
    assert.equal(clicks, 0)
    assert.equal(setCalls, 0)
    await session.close()
  }

  // 3d. Navigating link triggers and unsupported non-upload form controls (checkbox/radio/text/select/textarea/reset)
  //     are refused before authorizeWrite and never clicked.
  {
    let clicks = 0
    const gated = []
    const { page, context } = createUploadMock({
      onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'unsupported' : null),
      onClick: () => { clicks += 1 },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1-unsupported',
      actionTimeout: 500,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(action => { gated.push(action) }, () => session.upload('e1', [fileA])),
      /not a file input or upload trigger button/i,
    )
    assert.equal(gated.length, 0)
    assert.equal(clicks, 0)
    await session.close()
  }

  {
    let clicks = 0
    const gated = []
    const { page, context } = createUploadMock({
      onEvaluate: fn => {
        if (fn.name === 'inspectUploadTarget') return 'filechooser'
        if (fn.name === 'inspectWriteTarget') return { kind: 'link', label: 'Checkout', host: 'example.test', origin: 'https://example.test' }
        return null
      },
      onClick: () => { clicks += 1 },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 500,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(action => { gated.push(action) }, () => session.upload('e1', [fileA])),
      /navigation link/i,
    )
    assert.equal(gated.length, 0)
    assert.equal(clicks, 0)
    await session.close()
  }

  // 4. Fallback safety check fails closed if evaluate throws, and rejects unsupported form controls.
  {
    let clicks = 0
    let setFailed = false
    const { page, context } = createUploadMock({
      onEvaluate: fn => {
        if (fn.name === 'inspectUploadTarget') return setFailed ? 'filechooser' : 'direct'
        if (fn.name === 'inspectWriteTarget') throw new Error('renderer detached')
        return null
      },
      onSetInputFiles: () => {
        setFailed = true
        throw new Error('locator.setInputFiles: Error: Node is not an HTMLInputElement')
      },
      onClick: () => { clicks += 1 },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 500,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(() => {}, () => session.upload('e1', [fileA])),
      /renderer detached/,
    )
    assert.equal(clicks, 0)
    await session.close()
  }

  {
    let clicks = 0
    let setFailed = false
    const { page, context } = createUploadMock({
      onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? (setFailed ? 'unsupported' : 'direct') : null),
      onSetInputFiles: () => {
        setFailed = true
        throw new Error('locator.setInputFiles: Error: Node is not an HTMLInputElement')
      },
      onClick: () => { clicks += 1 },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1-fb-unsupported',
      actionTimeout: 500,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(() => {}, () => session.upload('e1', [fileA])),
      /not a file input or upload trigger button/i,
    )
    assert.equal(clicks, 0)
    await session.close()
  }
})

test('upload() handles click errors, missing filechooser timeouts, and mid-wait page/session close without unhandledRejection', async (t) => {
  const { dir, fileA } = makeTempFiles(t)
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  // 1. locator.click() fails immediately -> rejects fast, cleans up listeners, no unhandledRejection.
  {
    const { page, context } = createUploadMock({
      onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'filechooser' : null),
      onClick: async () => {
        throw new Error('locator.click: Error: Element is not enabled\nCall log:\n  - waiting for locator("aria-ref=e1")')
      },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 1000,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    const started = Date.now()
    await assert.rejects(
      gateScope.run(() => {}, () => session.upload('e1', [fileA])),
      /Element is not enabled/,
    )
    assert.ok(Date.now() - started < 400, 'click failure must not wait for filechooser timeout')
    assert.equal(page.listenerCount('filechooser'), 0)
    await session.close()
  }

  // 2. Click succeeds but never opens filechooser -> clear error mentioning browser_snapshot
  //    without leaking local file path, and locks top-level origin until snapshotText().
  {
    const { page, context } = createUploadMock({
      onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'filechooser' : null),
      onClick: async () => {},
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 120,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(() => {}, () => session.upload('e1', [fileA])),
      error => {
        assert.match(error.message, /did not open a file chooser/i)
        assert.match(error.message, /browser_snapshot/i)
        assert.ok(!error.message.includes(dir), 'error must not leak local directory path')
        assert.ok(!error.message.includes('photo-a.jpg'), 'error must not leak local file name')
        return true
      },
    )
    assert.equal(page.listenerCount('filechooser'), 0)
    // Top-level upload after a dispatched click failure must stay locked until browser_snapshot.
    await assert.rejects(
      gateScope.run(() => {}, () => session.upload('e1', [fileA])),
      /unknown result|browser_snapshot/i,
    )
    await session.snapshotText()
    await session.close()
  }

  // 3. Page closes while waiting for filechooser -> fails promptly without hanging.
  {
    const { page, context } = createUploadMock({
      onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'filechooser' : null),
      onClick: async () => {
        setTimeout(() => { void page.close() }, 20)
      },
    })
    const session = createSession({
      context,
      page,
      botId: 'b1',
      actionTimeout: 2000,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    const started = Date.now()
    await assert.rejects(
      gateScope.run(() => {}, () => session.upload('e1', [fileA])),
      /page closed while waiting for the file chooser/i,
    )
    assert.ok(Date.now() - started < 500, 'page close must cancel filechooser wait promptly')
    assert.equal(page.listenerCount('filechooser'), 0)
    await session.close()
  }

  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(unhandled, [])
})

test('runScript upload() preserves activeScriptState write tracking for filechooser uploads and avoids false locks on pre-click refusals', async (t) => {
  const { dir, fileA } = makeTempFiles(t)
  let mode = 'trigger'
  let chosen = null
  const { page, context } = createUploadMock({
    onEvaluate: fn => {
      if (fn.name === 'inspectUploadTarget') return 'filechooser'
      if (fn.name === 'inspectWriteTarget') {
        return mode === 'payment' ? { kind: 'payment', label: 'Pay now', host: 'example.test', origin: 'https://example.test' } : null
      }
      return null
    },
    onClick: async () => {
      if (mode === 'trigger') {
        queueMicrotask(() => {
          page.emit('filechooser', {
            isMultiple: () => false,
            setFiles: async files => { chosen = files },
          })
        })
      }
    },
  })
  const session = createSession({
    context,
    page,
    botId: 'b1',
    actionTimeout: 150,
    downloadDir: async () => dir,
    uploadRoots: async () => [dir],
  })
  t.after(() => session.close())

  // 1. Pre-click payment refusal inside runScript must NOT lock origin as unknown write.
  mode = 'payment'
  await assert.rejects(
    gateScope.run(() => {}, () => session.runScript(`await upload("e1", [${JSON.stringify(fileA)}])`)),
    /looks like a payment/i,
  )

  // 2. Subsequent legitimate filechooser upload succeeds without hitting an unknown-write lock.
  mode = 'trigger'
  const out = await gateScope.run(() => {}, () => session.runScript(`
    await upload("e1", [${JSON.stringify(fileA)}])
    return "uploaded"
  `))
  assert.equal(out, 'uploaded')
  assert.equal(chosen?.length, 1)

  // 3. Fallback pre-click refusal in runScript (setInputFiles -> Node is not an HTMLInputElement ->
  //    write-target refusal before click) must drop its tentative writeRecord and NOT lock the origin.
  {
    let fallbackClicks = 0
    let fallbackReject = true
    let fallbackSetFailed = false
    let fallbackChosen = null
    const { page: fbPage, context: fbContext } = createUploadMock({
      onEvaluate: fn => {
        if (fn.name === 'inspectUploadTarget') return fallbackSetFailed ? 'filechooser' : 'direct'
        if (fn.name === 'inspectWriteTarget') {
          return fallbackReject ? { kind: 'delete', label: 'Delete item', host: 'example.test', origin: 'https://example.test' } : null
        }
        return null
      },
      onSetInputFiles: () => {
        fallbackSetFailed = true
        throw new Error('locator.setInputFiles: Error: Node is not an HTMLInputElement')
      },
      onClick: async () => {
        fallbackClicks += 1
        queueMicrotask(() => {
          fbPage.emit('filechooser', {
            isMultiple: () => false,
            setFiles: async files => { fallbackChosen = files },
          })
        })
      },
    })
    const fbSession = createSession({
      context: fbContext,
      page: fbPage,
      botId: 'b2',
      actionTimeout: 150,
      downloadDir: async () => dir,
      uploadRoots: async () => [dir],
    })
    await assert.rejects(
      gateScope.run(() => {}, () => fbSession.runScript(`await upload("e1", [${JSON.stringify(fileA)}])`)),
      /looks like a delete action/i,
    )
    assert.equal(fallbackClicks, 0)
    // No snapshot() needed because the fallback refused before touching the page.
    fallbackReject = false
    await gateScope.run(() => {}, () => fbSession.upload('e1', [fileA]))
    assert.equal(fallbackClicks, 1)
    assert.equal(fallbackChosen?.length, 1)
    await fbSession.close()
  }

  // 4. Script throwing after a click-triggered upload marks origin unknown until snapshot().
  mode = 'noop'
  await assert.rejects(
    gateScope.run(() => {}, () => session.runScript(`await upload("e1", [${JSON.stringify(fileA)}])`)),
    /did not open a file chooser/i,
  )
  mode = 'trigger'
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload('e1', [fileA])),
    /unknown result|browser_snapshot/i,
  )
  await session.snapshotText()
  await gateScope.run(() => {}, () => session.upload('e1', [fileA]))
})

test('upload() cancels unexpected downloads without download approval and rethrows the filechooser error', async (t) => {
  const { dir, fileA } = makeTempFiles(t)
  let canceled = 0
  let deleted = 0
  let saved = 0
  const fakeDownload = {
    suggestedFilename: () => 'export.csv',
    url: () => 'https://example.test/export.csv',
    saveAs: async () => { saved += 1 },
    cancel: async () => { canceled += 1 },
    delete: async () => { deleted += 1 },
  }
  const { page, context } = createUploadMock({
    onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'filechooser' : null),
    onClick: async () => {
      page.emit('download', fakeDownload)
    },
  })
  const session = createSession({
    context,
    page,
    botId: 'b1',
    actionTimeout: 100,
    downloadDir: async () => dir,
    uploadRoots: async () => [dir],
  })
  t.after(() => session.close())

  // Even when a download fires during a failed upload click (including when click() itself throws
  // "Download is starting"), the download must be canceled immediately without invoking
  // authorizeWrite('download') or saving anything, and upload() must reject.
  const seenKinds = []
  let clickOpts = null
  const { page: dlStartPage, context: dlStartCtx } = createUploadMock({
    onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'filechooser' : null),
    onClick: async opts => {
      clickOpts = opts
      dlStartPage.emit('download', fakeDownload)
      throw new Error('locator.click: Download is starting')
    },
  })
  const dlStartSession = createSession({
    context: dlStartCtx,
    page: dlStartPage,
    botId: 'b1-dl-start',
    actionTimeout: 100,
    downloadDir: async () => dir,
    uploadRoots: async () => [dir],
  })
  t.after(() => dlStartSession.close())
  await assert.rejects(
    gateScope.run(action => {
      seenKinds.push(action.kind)
    }, () => dlStartSession.upload('e1', [fileA])),
    error => {
      assert.match(error.message, /Download is starting/i)
      assert.match(error.message, /browser_snapshot/i)
      assert.match(error.message, /canceled/i)
      return true
    },
  )
  assert.equal(clickOpts?.noWaitAfter, true)
  assert.deepEqual(seenKinds, ['upload'])
  assert.equal(saved, 0)
  assert.equal(canceled, 1)
  assert.equal(deleted, 1)
  // Because the click dispatched a download before throwing, unknownByOrigin must be locked.
  await assert.rejects(
    gateScope.run(() => {}, () => dlStartSession.upload('e1', [fileA])),
    /unknown result|browser_snapshot/i,
  )

  // Even if click() rejects with "Download is starting" BEFORE the async download event arrives,
  // unknownByOrigin must still be locked and the retry hint must tell the caller to snapshot first.
  const { page: asyncDlPage, context: asyncDlCtx } = createUploadMock({
    onEvaluate: fn => (fn.name === 'inspectUploadTarget' ? 'filechooser' : null),
    onClick: async () => {
      queueMicrotask(() => asyncDlPage.emit('download', fakeDownload))
      throw new Error('locator.click: Download is starting')
    },
  })
  const asyncDlSession = createSession({
    context: asyncDlCtx,
    page: asyncDlPage,
    botId: 'b1-async-dl-start',
    actionTimeout: 100,
    downloadDir: async () => dir,
    uploadRoots: async () => [dir],
  })
  t.after(() => asyncDlSession.close())
  await assert.rejects(
    gateScope.run(() => {}, () => asyncDlSession.upload('e1', [fileA])),
    error => {
      assert.match(error.message, /Download is starting/i)
      assert.match(error.message, /browser_snapshot/i)
      return true
    },
  )
  await assert.rejects(
    gateScope.run(() => {}, () => asyncDlSession.upload('e1', [fileA])),
    /unknown result|browser_snapshot/i,
  )
  const canceledBeforeFinal = canceled
  const deletedBeforeFinal = deleted

  seenKinds.length = 0
  await assert.rejects(
    gateScope.run(action => {
      seenKinds.push(action.kind)
    }, () => session.upload('e1', [fileA])),
    error => {
      assert.match(error.message, /did not open a file chooser/i)
      assert.match(error.message, /browser_snapshot/i)
      assert.match(error.message, /canceled/i)
      return true
    },
  )
  assert.deepEqual(seenKinds, ['upload'])
  assert.equal(saved, 0)
  assert.equal(canceled, canceledBeforeFinal + 1)
  assert.equal(deleted, deletedBeforeFinal + 1)
  // Top-level upload that already dispatched a click locks origin until browser_snapshot.
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload('e1', [fileA])),
    /unknown result|browser_snapshot/i,
  )
})

test('inspectUploadTarget and inspectWriteTarget handle descendant img[alt], ShadowRoot hosts/anchors/aria-labelledby, merged text sources, empty href, and nested interactive ancestors', () => {
  function domNode({
    tag = 'div',
    attrs = {},
    innerText = '',
    textContent = innerText,
    value = '',
    hidden = false,
    isContentEditable = false,
    form = null,
    control = null,
    labels = [],
    children = [],
    rootMap = null,
    shadowHost = null,
    shadowRoot = null,
    assignedSlot = null,
    assignedNodes = null,
    docMap = null,
  } = {}) {
    const matchToken = (node, selector) => {
      const t = node.tagName.toLowerCase()
      const role = (node.getAttribute('role') ?? '').toLowerCase()
      if (selector === 'button') return t === 'button'
      if (selector === 'input') return t === 'input'
      if (selector === 'textarea') return t === 'textarea'
      if (selector === 'select') return t === 'select'
      if (selector === 'label') return t === 'label'
      if (selector === 'form') return t === 'form'
      if (selector === 'a') return t === 'a'
      if (selector === 'a[href]') return t === 'a' && node.getAttribute('href') !== null
      if (selector === 'img[alt]') return t === 'img' && node.getAttribute('alt') !== null
      if (selector === 'svg title') return t === 'title' && node.parentElement?.tagName?.toLowerCase() === 'svg'
      if (selector === '[aria-label]') return node.getAttribute('aria-label') !== null
      if (selector === '[aria-labelledby]') return node.getAttribute('aria-labelledby') !== null
      if (selector === '[title]') return node.getAttribute('title') !== null
      const roleMatch = /^\[role="([^"]+)"\]$/.exec(selector)
      if (roleMatch) return role === roleMatch[1]
      return false
    }
    const matches = (node, selectorList) => selectorList
      .split(',')
      .map(part => part.trim())
      .some(part => matchToken(node, part))

    const ownShadowRoot = (rootMap || shadowHost)
      ? {
          nodeType: 11,
          host: shadowHost,
          getElementById: id => rootMap?.get(id) ?? null,
        }
      : null

    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      type: attrs.type ?? '',
      innerText,
      textContent,
      value,
      hidden,
      isContentEditable,
      form,
      assignedSlot,
      assignedNodes: assignedNodes ? () => assignedNodes : undefined,
      parentElement: null,
      parentNode: ownShadowRoot,
      control,
      labels,
      children,
      childNodes: children,
      shadowRoot,
      ownerDocument: {
        baseURI: 'https://example.test/',
        getElementById: id => docMap?.get(id) ?? null,
        defaultView: { getComputedStyle: el => ({ display: el.hidden ? 'none' : 'block', visibility: 'visible' }) },
      },
      getRootNode: () => ownShadowRoot ?? node.ownerDocument,
      getAttribute: name => (Object.hasOwn(attrs, name) ? attrs[name] : null),
      hasAttribute: name => Object.hasOwn(attrs, name),
      matches(selectorList) { return matches(this, selectorList) },
      closest(selectorList) {
        for (let cur = this; cur; cur = cur.parentElement) {
          if (matches(cur, selectorList)) return cur
        }
        return null
      },
      querySelectorAll(selectorList) {
        const out = []
        const walk = cur => {
          for (const child of cur.children ?? []) {
            if (matches(child, selectorList)) out.push(child)
            walk(child)
          }
        }
        walk(this)
        return out
      },
    }
    for (const child of children) {
      child.parentElement = node
      child.parentNode = node
    }
    return node
  }

  // 1. inspectUploadTarget classifies direct file inputs, native labels, unsupported form controls, and trigger controls.
  const fileInput = domNode({ tag: 'input', attrs: { type: 'file' } })
  const nativeLabel = domNode({ tag: 'label', control: fileInput, innerText: 'Choose' })
  const roleLabel = domNode({ tag: 'label', attrs: { role: 'button' }, control: fileInput, innerText: 'Choose' })
  const inputBtn = domNode({ tag: 'input', attrs: { type: 'button', value: 'Choose' }, value: 'Choose' })
  const submitInput = domNode({ tag: 'input', attrs: { type: 'submit' } })
  const imageInput = domNode({ tag: 'input', attrs: { type: 'image' } })
  const checkboxInput = domNode({ tag: 'input', attrs: { type: 'checkbox' } })
  const textInput = domNode({ tag: 'input', attrs: { type: 'text' } })
  const resetInput = domNode({ tag: 'input', attrs: { type: 'reset' } })
  const textareaEl = domNode({ tag: 'textarea' })
  const selectEl = domNode({ tag: 'select' })
  const resetBtn = domNode({ tag: 'button', attrs: { type: 'reset' }, innerText: 'Clear' })
  const buttonRoleSwitch = domNode({ tag: 'button', attrs: { type: 'button', role: 'switch' }, innerText: 'Auto-renew' })
  const buttonRoleCheckbox = domNode({ tag: 'button', attrs: { type: 'button', role: 'checkbox' }, innerText: 'Accept' })
  const buttonRoleLink = domNode({ tag: 'button', attrs: { type: 'button', role: 'link' }, innerText: 'Open' })
  const inputRoleSwitch = domNode({ tag: 'input', attrs: { type: 'button', role: 'switch' }, value: 'Toggle' })
  const switchSpan = domNode({ tag: 'span', innerText: 'Toggle' })
  const roleSwitch = domNode({ tag: 'div', attrs: { role: 'switch' }, children: [switchSpan] })
  const roleTextbox = domNode({ tag: 'div', attrs: { role: 'textbox' }, innerText: 'Edit' })
  const roleLink = domNode({ tag: 'span', attrs: { role: 'link' }, innerText: 'Next' })
  const editableDiv = domNode({ tag: 'div', isContentEditable: true, innerText: 'Editable' })
  const checkboxLabel = domNode({ tag: 'label', control: checkboxInput, innerText: 'Select file' })
  const checkboxRoleButtonSpan = domNode({ tag: 'span', innerText: 'Upload terms' })
  const checkboxRoleButtonLabel = domNode({
    tag: 'label',
    attrs: { role: 'button' },
    control: checkboxInput,
    children: [checkboxRoleButtonSpan],
  })
  const resetRoleButtonLabel = domNode({ tag: 'label', attrs: { role: 'button' }, control: resetBtn, innerText: 'Upload' })
  const fileSwitchLabel = domNode({ tag: 'label', attrs: { role: 'switch' }, control: fileInput, innerText: 'Toggle file' })
  const checkboxSpanRoleButton = domNode({ tag: 'span', attrs: { role: 'button' }, innerText: 'Inner role btn' })
  domNode({ tag: 'label', control: checkboxInput, children: [checkboxSpanRoleButton] })
  assert.equal(inspectUploadTarget(fileInput), 'direct')
  assert.equal(inspectUploadTarget(nativeLabel), 'direct')
  assert.equal(inspectUploadTarget(roleLabel), 'filechooser')
  assert.equal(inspectUploadTarget(inputBtn), 'filechooser')
  assert.equal(inspectUploadTarget(submitInput), 'filechooser')
  assert.equal(inspectUploadTarget(imageInput), 'filechooser')
  assert.equal(inspectUploadTarget(checkboxInput), 'unsupported')
  assert.equal(inspectUploadTarget(textInput), 'unsupported')
  assert.equal(inspectUploadTarget(resetInput), 'unsupported')
  assert.equal(inspectUploadTarget(resetBtn), 'unsupported')
  assert.equal(inspectUploadTarget(buttonRoleSwitch), 'unsupported')
  assert.equal(inspectUploadTarget(buttonRoleCheckbox), 'unsupported')
  assert.equal(inspectUploadTarget(buttonRoleLink), 'unsupported')
  assert.equal(inspectUploadTarget(inputRoleSwitch), 'unsupported')
  assert.equal(inspectUploadTarget(roleSwitch), 'unsupported')
  assert.equal(inspectUploadTarget(switchSpan), 'unsupported')
  assert.equal(inspectUploadTarget(roleTextbox), 'unsupported')
  assert.equal(inspectUploadTarget(roleLink), 'unsupported')
  assert.equal(inspectUploadTarget(editableDiv), 'unsupported')
  assert.equal(inspectUploadTarget(textareaEl), 'unsupported')
  assert.equal(inspectUploadTarget(selectEl), 'unsupported')
  assert.equal(inspectUploadTarget(checkboxLabel), 'unsupported')
  assert.equal(inspectUploadTarget(checkboxRoleButtonLabel), 'unsupported')
  assert.equal(inspectUploadTarget(checkboxRoleButtonSpan), 'unsupported')
  assert.equal(inspectUploadTarget(resetRoleButtonLabel), 'unsupported')
  assert.equal(inspectUploadTarget(fileSwitchLabel), 'unsupported')
  assert.equal(inspectUploadTarget(checkboxSpanRoleButton), 'unsupported')

  const opts = { url: 'https://example.test/app', mode: 'click', uploadTrigger: true }

  // 2. <button><img alt="Pay now"></button> & SVG <title> are flagged; hidden img[alt] is ignored.
  const imgPayBtn = domNode({
    tag: 'button',
    children: [domNode({ tag: 'img', attrs: { alt: 'Pay now' } })],
  })
  assert.equal(inspectWriteTarget(imgPayBtn, opts)?.kind, 'payment')

  const svgTitlePayBtn = domNode({
    tag: 'button',
    children: [domNode({ tag: 'svg', children: [domNode({ tag: 'title', textContent: 'Pay now' })] })],
  })
  assert.equal(inspectWriteTarget(svgTitlePayBtn, opts)?.kind, 'payment')

  const hiddenImgSafeBtn = domNode({
    tag: 'button',
    innerText: 'Select from computer',
    children: [domNode({ tag: 'img', attrs: { alt: 'Pay now' }, hidden: true })],
  })
  assert.equal(inspectWriteTarget(hiddenImgSafeBtn, opts), null)

  // 3. Harmless/blank aria-label cannot mask visible innerText/value, and long prefixes cannot truncate keywords.
  const maskedTextBtn = domNode({ tag: 'button', attrs: { 'aria-label': 'Upload photo' }, innerText: 'Pay now' })
  assert.equal(inspectWriteTarget(maskedTextBtn, opts)?.kind, 'payment')

  const maskedInputBtn = domNode({ tag: 'input', attrs: { type: 'button', 'aria-label': 'Upload' }, value: 'Pay now' })
  assert.equal(inspectWriteTarget(maskedInputBtn, opts)?.kind, 'payment')

  const blankAriaBtn = domNode({
    tag: 'button',
    attrs: { 'aria-label': ' ' },
    innerText: 'Pay now',
    children: [domNode({ tag: 'img', attrs: { alt: 'icon' } })],
  })
  assert.equal(inspectWriteTarget(blankAriaBtn, opts)?.kind, 'payment')

  const longPrefixBtn = domNode({ tag: 'button', innerText: `${'Select from computer '.repeat(8)}Pay now` })
  const longHit = inspectWriteTarget(longPrefixBtn, opts)
  assert.equal(longHit?.kind, 'payment')
  assert.ok(longHit.label.length <= 80)

  // 4. ShadowRoot aria-labelledby, shadow host aria-label, and outer <a href> across shadow boundary.
  const shadowMap = new Map([['shadow-pay', { textContent: 'Pay now' }]])
  const shadowBtn = domNode({
    tag: 'button',
    attrs: { 'aria-labelledby': 'shadow-pay' },
    rootMap: shadowMap,
  })
  assert.equal(inspectWriteTarget(shadowBtn, opts)?.kind, 'payment')

  const payHost = domNode({ tag: 'pay-btn', attrs: { 'aria-label': 'Pay now' } })
  const btnInPayHost = domNode({ tag: 'button', innerText: 'Upload', shadowHost: payHost })
  assert.equal(inspectWriteTarget(btnInPayHost, opts)?.kind, 'payment')

  const customHost = domNode({ tag: 'custom-btn' })
  domNode({ tag: 'a', attrs: { href: '/checkout' }, children: [customHost] })
  const btnInLinkedHost = domNode({ tag: 'button', innerText: 'Upload', shadowHost: customHost })
  assert.equal(inspectWriteTarget(btnInLinkedHost, opts)?.kind, 'link')

  // 4b. Non-interactive shadow host container with sibling Delete/Publish light-DOM text must NOT
  //     false-positive on a legitimate shadow upload button inside it.
  const uploadDialogHost = domNode({
    tag: 'upload-dialog',
    innerText: 'Publish Delete',
    children: [domNode({ tag: 'button', innerText: 'Publish' }), domNode({ tag: 'button', innerText: 'Delete' })],
  })
  const safeShadowBtn = domNode({ tag: 'button', innerText: 'Select from computer', shadowHost: uploadDialogHost })
  assert.equal(inspectWriteTarget(safeShadowBtn, opts), null)

  // 4c. Slotted light-DOM trigger traverses assignedSlot into shadow button / shadow link.
  const paySlot = domNode({ tag: 'slot' })
  domNode({ tag: 'button', attrs: { 'aria-label': 'Pay now' }, children: [paySlot] })
  const slottedPaySpan = domNode({ tag: 'span', attrs: { role: 'button' }, innerText: 'Upload', assignedSlot: paySlot })
  assert.equal(inspectWriteTarget(slottedPaySpan, opts)?.kind, 'payment')

  const navSlot = domNode({ tag: 'slot' })
  domNode({ tag: 'a', attrs: { href: '/checkout' }, children: [navSlot] })
  const slottedNavSpan = domNode({ tag: 'span', attrs: { role: 'button' }, innerText: 'Upload', assignedSlot: navSlot })
  assert.equal(inspectWriteTarget(slottedNavSpan, opts)?.kind, 'link')

  // 5. <label> whose control is inside <a href="/checkout"> and <a href=""> empty href are both refused as links.
  const linkedBtn = domNode({ tag: 'button', innerText: 'Continue' })
  domNode({ tag: 'a', attrs: { href: '/checkout' }, children: [linkedBtn] })
  const labelForLinkedBtn = domNode({ tag: 'label', innerText: 'Select file', control: linkedBtn })
  assert.equal(inspectWriteTarget(labelForLinkedBtn, opts)?.kind, 'link')

  const emptyHrefLink = domNode({ tag: 'a', attrs: { href: '' }, innerText: 'Upload' })
  assert.equal(inspectWriteTarget(emptyHrefLink, opts)?.kind, 'link')

  // 6. Nested interactive ancestor <div role="button" aria-label="Pay now"><button>Upload</button></div> is flagged as payment.
  const innerUploadBtn = domNode({ tag: 'button', innerText: 'Upload' })
  domNode({ tag: 'div', attrs: { role: 'button', 'aria-label': 'Pay now' }, children: [innerUploadBtn] })
  assert.equal(inspectWriteTarget(innerUploadBtn, opts)?.kind, 'payment')

  // 7. Shadow/slotted trigger inside `<label for="pay-btn">` traverses composed tree to find `<label>` and `label.control`.
  const payControl = domNode({ tag: 'button', innerText: 'Pay now' })
  const shadowHostInLabel = domNode({ tag: 'my-trigger' })
  domNode({ tag: 'label', innerText: 'Select file', control: payControl, children: [shadowHostInLabel] })
  const btnInLabelShadow = domNode({ tag: 'button', innerText: 'Upload', shadowHost: shadowHostInLabel })
  assert.equal(inspectWriteTarget(btnInLabelShadow, opts)?.kind, 'payment')

  // 8. Descendant labels cross `<slot>` and open child `shadowRoot`, and interactive host inspects its open `shadowRoot`.
  const slottedImg = domNode({ tag: 'img', attrs: { alt: 'Pay $100' } })
  const slotWithImg = domNode({ tag: 'slot', assignedNodes: [slottedImg] })
  const slButtonInner = domNode({ tag: 'button', children: [slotWithImg] })
  assert.equal(inspectWriteTarget(slButtonInner, opts)?.kind, 'payment')

  const shadowIconRoot = { nodeType: 11, childNodes: [domNode({ tag: 'img', attrs: { alt: 'Pay $100' } })] }
  const payIconHost = domNode({ tag: 'pay-icon', shadowRoot: shadowIconRoot })
  const btnWithShadowIcon = domNode({ tag: 'button', children: [payIconHost] })
  assert.equal(inspectWriteTarget(btnWithShadowIcon, opts)?.kind, 'payment')

  const shadowTextSpan = domNode({ tag: 'span', children: [{ nodeType: 3, nodeValue: 'Pay $10' }] })
  const roleBtnWithShadowText = domNode({
    tag: 'custom-btn',
    attrs: { role: 'button' },
    shadowRoot: { nodeType: 11, childNodes: [shadowTextSpan] },
  })
  assert.equal(inspectWriteTarget(roleBtnWithShadowText, opts)?.kind, 'payment')

  // 9. Native form submit controls (bare or harmless-labeled `<input type="submit|image">`,
  //    `<button type="submit">` / default submit `<button>` inside a `<form>`) are refused as post,
  //    while `<input type="submit" value="Pay">` keeps payment precedence and `<button type="button">`
  //    inside a `<form>` or a standalone `<button>` outside `<form>` stays allowed.
  assert.equal(inspectWriteTarget(submitInput, opts)?.kind, 'post')
  assert.equal(inspectWriteTarget(imageInput, opts)?.kind, 'post')
  const uploadSubmitInput = domNode({ tag: 'input', attrs: { type: 'submit', value: 'Upload' }, value: 'Upload' })
  const uploadImageInput = domNode({ tag: 'input', attrs: { type: 'image', alt: 'Upload' } })
  const paySubmitInput = domNode({ tag: 'input', attrs: { type: 'submit', value: 'Pay' }, value: 'Pay' })
  const formSubmitBtn = domNode({ tag: 'button', attrs: { type: 'submit' }, innerText: 'Upload' })
  const formDefaultBtn = domNode({ tag: 'button', innerText: 'Upload' })
  const formSafeTypeBtn = domNode({ tag: 'button', attrs: { type: 'button' }, innerText: 'Upload' })
  domNode({ tag: 'form', attrs: { method: 'post', action: '/upload' }, children: [formSubmitBtn, formDefaultBtn, formSafeTypeBtn] })
  const standaloneBtn = domNode({ tag: 'button', innerText: 'Select from computer' })
  assert.equal(inspectWriteTarget(uploadSubmitInput, opts)?.kind, 'post')
  assert.equal(inspectWriteTarget(uploadImageInput, opts)?.kind, 'post')
  assert.equal(inspectWriteTarget(paySubmitInput, opts)?.kind, 'payment')
  assert.equal(inspectWriteTarget(formSubmitBtn, opts)?.kind, 'post')
  assert.equal(inspectWriteTarget(formDefaultBtn, opts)?.kind, 'post')
  assert.equal(inspectWriteTarget(formSafeTypeBtn, opts), null)
  assert.equal(inspectWriteTarget(standaloneBtn, opts), null)

  // 10. External `<label for="go">Pay $10</label>` associated via `candidate.labels` is caught.
  const extPayLabel = domNode({ tag: 'label', innerText: 'Pay $10' })
  const unlabeledPayBtn = domNode({ tag: 'button', labels: [extPayLabel] })
  assert.equal(inspectWriteTarget(unlabeledPayBtn, opts)?.kind, 'payment')
})
