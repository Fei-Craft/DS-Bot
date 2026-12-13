import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import config from '../vite.config.js'

// Use the desktop renderer, including its CSS, virtual window, session log and scroll cache.
// Only the host is simulated. Hold the next snapshot to distinguish a cached mount from
// a new load, without racing a timer against React's layout effects.
const entry = `
  import { createElement as h } from 'react'
  import { createRoot } from 'react-dom/client'
  import { Transcript, getCachedScrollPosition } from './chat-transcript.js'
  import './composer.css'
  import './app.css'
  import './composer-classic.css'
  import './message-parity.css'
  import 'virtual:ds-bot-eager.css'

  const root = createRoot(document.getElementById('root'))
  const scrollerRef = { current: null }
  const makeFeed = () => ({ on: () => () => {} })
  let feed = makeFeed()
  let jump = null
  let roster
  const hooks = {
    useRoster: pick => pick(roster),
    useUi: pick => pick({ messageJump: jump }),
    useSessionStatus: pick => pick(new Map()),
  }
  window.cached = getCachedScrollPosition
  window.fetch = async url => {
    const id = new URL(url, location.href).searchParams.get('id')
    return new Response(new ReadableStream({
      start(controller) {
        window.deliver = records => {
          const frame = { type: 'snapshot', header: { id }, records, cursor: records.length, hasMore: false }
          controller.enqueue(new TextEncoder().encode('event: frame\\ndata: ' + JSON.stringify(frame) + '\\n\\n'))
          window.deliver = null
        }
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })
  }

  window.openChat = (id, cold) => {
    if (cold) feed = makeFeed()
    window.deliver = null
    const bot = { id, sessionId: id, name: 'Bot', parts: [] }
    roster = { bots: [bot], byId: { [id]: bot }, rooms: [], roomsById: {}, prefs: {}, exchangeTurns: {} }
    const actions = { finishMessageJump() { jump = null; render() } }
    const render = () => root.render(h('main', { className: 'dsb-main' },
      h('div', { className: 'dsb-chat' }, h(Transcript, {
        key: id, sessionId: id, viewedSessionId: id, activeSessionId: id, bot,
        scrollerRef, actions, hooks, feed, pending: [], transcriptPending: [],
      }))))
    window.jumpTo = messageId => { jump = { sessionId: id, messageId, role: 'prompt' }; render() }
    render()
  }
`

// Serve Vite's in-memory output via Playwright, without a dev server or app/dist.
let browser
const files = new Map()
before(async () => {
  const input = join(config.root, 'src', 'scroll-fixture.js').replaceAll('\\', '/')
  const bundle = await build({
    ...config,
    configFile: false,
    logLevel: 'error',
    plugins: [{
      name: 'scroll-fixture',
      resolveId: id => id === input ? input : null,
      load: id => id === input ? entry : null,
    }, ...config.plugins],
    build: {
      write: false, minify: false, cssCodeSplit: false,
      rolldownOptions: { input, output: { entryFileNames: 'entry.js', assetFileNames: 'assets/[name][extname]' } },
    },
  })
  for (const file of bundle.output) files.set('/' + file.fileName, file.code ?? file.source)
  assert.ok(files.has('/assets/style.css'))
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  try {
    browser = await chromium.launch({ executablePath })
  } catch (error) {
    if (executablePath || !error.message.includes("Executable doesn't exist")) throw error
    browser = await chromium.launch({ channel: 'chrome' })
  }
})
after(() => browser?.close())

async function fixture(t) {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url())
    if (origin !== 'http://transcript.test') return route.abort()
    if (pathname === '/') return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><link rel="stylesheet" href="/assets/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
    })
    const body = files.get(pathname)
    if (!body) return route.abort()
    return route.fulfill({ body, contentType: pathname.endsWith('.css') ? 'text/css' : 'text/javascript' })
  })
  await page.goto('http://transcript.test/')
  return page
}

function historyOf(count, kind) {
  const records = []
  const push = (type, data) => {
    const seq = records.length + 1
    records.push({ type: 'event', event: { type, data, seq, time: 1700000000000 + seq * 1000 } })
  }
  for (let turn = 1; turn <= count; turn++) {
    const prompt = 'Sample prompt ' + turn + '.'
    push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })
    if (!kind) continue
    push('turn/start', { turn })
    const text = kind === 'code'
      ? '**Answer ' + turn + '**\n\n' + 'A long Markdown paragraph with inline `code` and **emphasis**. '.repeat(5)
        + '\n\n```text\n' + 'const sample = 123;\n'.repeat(18 + (turn - 1) % 8) + '```'
      : 'Reply number ' + turn
    push('assistant/message', { turn, step: 1, message: { content: [{ type: 'text', text }] } })
    push('turn/end', { turn, reason: { kind: 'done' } })
  }
  return records
}

const chat = historyOf(20, 'text') // 20 prompts, 20 replies and 20 turn tails
const code = historyOf(20, 'code')
const prompts = historyOf(80)

async function openChat(page, id, cold = false) {
  await page.evaluate(([key, fresh]) => window.openChat(key, fresh), [id, cold])
  await page.waitForFunction(() => typeof window.deliver === 'function')
}

async function deliver(page, records) {
  await page.evaluate(data => window.deliver(data), records)
  await page.waitForSelector('.dsb-flow[aria-busy="false"] .bt-umsg')
}

// Allow scroll events and ResizeObservers to settle across successive animation frames.
async function position(page, messageId) {
  return page.evaluate(async id => {
    const node = document.querySelector('.dsb-scroll')
    let prev = ''
    let stable = 0
    for (let i = 0; i < 120; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      const row = id ? node.querySelector('[data-bt-message-id="' + id + '"]') : null
      const state = {
        top: node.scrollTop, end: node.scrollHeight - node.clientHeight,
        following: node.dataset.btFollowingTail === 'true',
        y: row?.getBoundingClientRect().top ?? null,
      }
      const key = JSON.stringify(state)
      stable = key === prev ? stable + 1 : 0
      if (stable >= 6) return state
      prev = key
    }
    throw new Error('Transcript did not settle')
  }, messageId)
}

async function leaveChat(page, records, top, messageId) {
  await openChat(page, 'A')
  await deliver(page, records)
  await page.waitForSelector('[data-bt-virtual]')
  await position(page)
  if (top !== undefined) await page.locator('.dsb-scroll').evaluate((node, y) => { node.scrollTop = y }, top)
  let before = await position(page, messageId)
  // Font metrics vary across systems. Keep the same message identity on both sides.
  if (messageId && (before.y === null || before.y < 0 || before.y >= 600)) {
    messageId = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-bt-message-id]')]
      return rows.find(el => {
        const rect = el.getBoundingClientRect()
        return rect.bottom > 0 && rect.top < 600
      })?.dataset.btMessageId
    })
    assert.ok(messageId)
    before = await position(page, messageId)
  }
  await openChat(page, 'B')
  await deliver(page, historyOf(4))
  const cached = await page.evaluate(() => window.cached('A'))
  assert.equal(cached.atBottom, top === undefined)
  if (top !== undefined) assert.equal(cached.scrollTop, top)
  return { ...before, messageId }
}

for (const [label, records, top, id] of [
  ['60 projected rows', chat, 1100, 'event:33'],
  ['long code blocks', code, 5800, 'event:57'],
  ['80 prompts', prompts, 3000, 'event:45'],
]) {
  test('return to a cached chat restores the reader across ' + label, async t => {
    const page = await fixture(t)
    const saved = await leaveChat(page, records, top, id)
    assert.ok(saved.y !== null && !saved.following)
    await openChat(page, 'A')
    await page.waitForSelector('[data-bt-virtual]')
    const check = async () => {
      const restored = await position(page, saved.messageId)
      assert.ok(!restored.following && Math.abs(restored.top - top) <= 2
        && restored.y !== null && Math.abs(restored.y - saved.y) <= 2,
        `cached top ${top}, message y ${saved.y}, restored ${JSON.stringify(restored)}`)
    }
    await check()
    await deliver(page, records)
    await check()
  })
}

for (const [label, records] of [['60 projected rows', chat], ['80 prompts', prompts]]) {
  test('first virtual window preserves the tail and scroll range for ' + label, async t => {
    const page = await fixture(t)
    await openChat(page, 'A')
    await page.evaluate(() => {
      const node = document.querySelector('.dsb-scroll')
      let initial
      const heights = []
      const observer = new MutationObserver(() => {
        const rows = [...node.querySelectorAll('.bt-umsg')]
        if (!rows.length) return
        initial ??= rows
        if (heights.at(-1) !== node.scrollHeight) heights.push(node.scrollHeight)
      })
      window.firstWindow = () => {
        observer.disconnect()
        const replaced = initial.filter(row => !row.isConnected || !row.closest('.dsb-vrow'))
        return { mounted: initial.length, replaced: replaced.length, heights }
      }
      observer.observe(node, { childList: true, subtree: true })
    })
    await deliver(page, records)
    await page.waitForSelector('[data-bt-virtual]')
    await position(page)
    const result = await page.evaluate(() => window.firstWindow())
    assert.ok(result.mounted > 0)
    // Some height correction is expected. A jump larger than a viewport is not.
    assert.ok(result.replaced === 0 && Math.max(...result.heights) - Math.min(...result.heights) <= 600, JSON.stringify(result))
  })
}

test('a new chat and a cached chat left at the end both follow the tail', async t => {
  const page = await fixture(t)
  const first = await leaveChat(page, chat)
  assert.ok(first.following && first.end > 0 && first.end - first.top <= 1)
  await openChat(page, 'A')
  await deliver(page, chat)
  const back = await position(page)
  assert.ok(back.following && back.end > 0 && back.end - back.top <= 1)
})

test('a wheel gesture on the returning cached view wins over the incoming snapshot', async t => {
  const page = await fixture(t)
  await leaveChat(page, prompts, 3000)
  await openChat(page, 'A')
  const scroller = page.locator('.dsb-scroll')
  await page.waitForFunction(() => document.querySelector('.dsb-scroll').scrollTop > 120)
  const from = await scroller.evaluate(node => node.scrollTop)
  await page.mouse.move(350, 320)
  await page.mouse.wheel(0, -120)
  await page.waitForFunction(start => document.querySelector('.dsb-scroll').scrollTop < start, from)
  const reader = await position(page)
  assert.ok(!reader.following && reader.top < from)
  await deliver(page, historyOf(81))
  const afterLoad = await position(page)
  assert.ok(!afterLoad.following && Math.abs(afterLoad.top - reader.top) <= 2, JSON.stringify({ reader, afterLoad }))
})

// A fresh feed drops the log cache while retaining the session's scroll entry.
// This keeps restoration pending until the first snapshot arrives.
async function pending(t) {
  const page = await fixture(t)
  await leaveChat(page, prompts, 3000)
  await openChat(page, 'A', true)
  await page.waitForSelector('[data-bt-to-bottom]')
  assert.equal(await page.locator('.bt-umsg').count(), 0)
  return page
}

test('scrolling up while the log is loading cancels the pending restore even before overflow', async t => {
  const page = await pending(t)
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    window.wheelSeen = new Promise(resolve => node.addEventListener('wheel', () => resolve(true), { once: true }))
  })
  await page.mouse.move(350, 320)
  await page.mouse.wheel(0, -120)
  await page.evaluate(() => window.wheelSeen)
  const reader = await position(page)
  assert.equal(reader.end, 0)
  await deliver(page, prompts)
  const afterLoad = await position(page)
  assert.ok(!afterLoad.following && afterLoad.top === reader.top,
    `user scrolled up before the snapshot, but the restored offset moved from ${reader.top} to ${afterLoad.top}`)
})

test('back to bottom cancels a pending restore before the log arrives', async t => {
  const page = await pending(t)
  await page.locator('[data-bt-to-bottom]').click()
  await deliver(page, prompts)
  const end = await position(page)
  assert.ok(end.following && end.end > 3000 && end.end - end.top <= 1)
})

for (const count of [24, 40]) {
  test('a shorter log clamps an unreachable offset after mounting ' + count + ' rows', async t => {
    const page = await pending(t)
    await deliver(page, historyOf(count))
    await page.waitForFunction(n => document.querySelectorAll('.bt-umsg').length === n, count)
    const state = await position(page)
    assert.ok(state.end > 0 && state.end < 3000 && state.end - state.top <= 1, JSON.stringify(state))
    await page.mouse.move(350, 320)
    await page.mouse.wheel(0, -180)
    await page.waitForSelector('[data-bt-to-bottom]')
    const reader = await position(page)
    assert.ok(reader.top < state.top)
    await openChat(page, 'B')
    assert.equal(await page.evaluate(() => window.cached('A').scrollTop), reader.top)
  })
}

test('a message jump takes precedence over an outstanding restore', async t => {
  const page = await pending(t)
  await page.evaluate(() => window.jumpTo('event:22'))
  await deliver(page, prompts)
  const row = page.locator('[data-bt-message-id="event:22"].bt-message-jump')
  await row.waitFor()
  const state = await position(page)
  const center = await row.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return rect.top + rect.height / 2
  })
  assert.ok(!state.following && Math.abs(center - 300) <= 2, JSON.stringify({ center, state }))
  await openChat(page, 'B')
  assert.equal(await page.evaluate(() => window.cached('A').scrollTop), state.top)
})
