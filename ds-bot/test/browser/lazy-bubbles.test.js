import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

// Real Chromium evidence for the viewport-gated lazy bubble rendering: the production
// cells.js and message-jump.js are bundled with real React and mounted in a scroll
// container with a stub MarkdownText that counts mounts. No hand-written fixtures.

const PLUGIN = fileURLToPath(new URL('../..', import.meta.url))
const ROWS = 180
const VIEWPORT = { width: 1280, height: 800 }
const SCROLLER_HEIGHT = 600

let bundlePromise
const getBundle = () => (bundlePromise ??= build({
  stdin: {
    contents: `
      import React, { createElement as h } from 'react'
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import { Bubbles, ChatRows } from './src/client/cells.js'
      import { findMessageRow, highlightMessage, jumpToMountedMessage, messageJumpTarget } from './src/client/message-jump.js'
      import { SHELL_CSS, CONVERSATION_CSS, botOwnCss } from './src/client/styles.js'
      import { USER_MESSAGE_CSS } from './src/client/user-message.js'

      const css = [
        ':root{--bt-main:#fff;--bt-ink:#111;--bt-ink-2:#444;--bt-ink-3:#777;--bt-line:#e5e5e5;--bt-line-2:#d4d4d4;--bt-accent:#2563eb;--bt-sidebar:#f5f5f5;--bt-card:#fff;--bt-hover:#eee;--bt-bubble:#eee;--bt-user:#070707;--bt-user-ink:#fcfcfc;--bt-font:system-ui,sans-serif}',
        'body{margin:0}',
        botOwnCss(SHELL_CSS + CONVERSATION_CSS + USER_MESSAGE_CSS),
        '#scroller{height:${SCROLLER_HEIGHT}px;overflow-y:auto;overflow-anchor:auto}',
        '#flow{width:760px;margin:0 auto}',
        '*{animation:none!important;transition:none!important}',
      ].join('\\n')
      const style = document.createElement('style')
      style.textContent = css
      document.head.appendChild(style)

      const sentence = 'The quick brown fox jumps over the lazy dog while rendering markdown bubbles. '
      const markdownText = (i) => '## Needle Heading ' + (i + 1) + '\\n\\n- **needle-md-' + (i + 1)
        + '** with [rendered link ' + (i + 1) + '](https://example.invalid/path?q=1) and _emphasis text_\\n\\n> quoted line ' + (i + 1)
      const longText = (i) => i === 79
        ? markdownText(i)
        : 'needle-turn-' + (i + 1) + ' ' + sentence.repeat(6) + 'end-' + (i + 1)
      const rows = []
      for (let i = 0; i < ${ROWS}; i += 1) {
        const turn = i + 1
        const time = 1700000000000 + i * 60000
        if (i % 2 === 0) rows.push({ kind: 'user', id: 'u' + i, turn, seq: i + 1, time, text: longText(i) })
        else rows.push({ kind: 'bot', id: 'b' + i, turn, seq: i + 1, time, text: longText(i) })
      }
      const roster = { bots: [], byId: { s1: { id: 's1', name: 'Bot', color: 'gray' } }, roomsById: {}, prefs: {} }
      const actions = { openSession() {}, openFile() {}, toggleReaction() {}, reportError() {} }
      const liveText = 'LIVE-STREAMING-TOKEN ' + longText(999)
      const page = h('div', { id: 'scroller' },
        h('div', { id: 'flow', 'data-bt-flow': '' },
          h(ChatRows, { items: rows.slice(0, 90), sessionId: 's1', roster, actions }),
          h('div', { id: 'live-row' }, h(Bubbles, {
            texts: [liveText], roster, selfId: 's1', actions, streaming: true, sessionId: 's1', turn: 1000, msgKey: 'live-key',
          })),
          h(ChatRows, { items: rows.slice(90), sessionId: 's1', roster, actions }),
        ),
      )

      window.__MD_MOUNTS__ = 0
      window.__lazy = { findMessageRow, highlightMessage, jumpToMountedMessage, messageJumpTarget }
      window.__idle = () => new Promise((resolve) => {
        let last = -1
        let stable = 0
        const tick = () => {
          const now = window.__MD_MOUNTS__ || 0
          if (now === last) stable += 1
          else { last = now; stable = 0 }
          if (stable >= 4) resolve(now)
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })

      const start = performance.now()
      flushSync(() => { createRoot(document.getElementById('root')).render(page) })
      const syncMs = performance.now() - start
      requestAnimationFrame(() => requestAnimationFrame(() => {
        window.__timing = { syncMs, settledMs: performance.now() - start, mounts: window.__MD_MOUNTS__ }
        window.__ready = true
      }))
    `,
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  plugins: [{
    name: 'stub-dsh-primitives',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: 'dsh-primitives-stub', namespace: 'stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          import { createElement } from 'react'
          export const MarkdownText = ({ text }) => {
            window.__MD_MOUNTS__ = (window.__MD_MOUNTS__ || 0) + 1
            return createElement('div', { className: 'bt-md' }, text)
          }
          export const writeClipboard = async () => true
          const Empty = () => null
          export const FishLogo = Empty
          export const IconAgentPresetOutlineMedium = Empty
          export const IconArchiveOutlineMedium = Empty
          export const IconPersonalizationOutlineMedium = Empty
          export const IconSettingsOutlineMedium = Empty
          export const IconUserOutlineMedium = Empty
          export const IconDownloadOutlineRegular = Empty
          export const IconLoadingOutlineRegular = Empty
          export const RiskConfirmation = Empty
          export const Button = Empty
          export const ConnectionIndicator = Empty
          export const Modal = Empty
          export const Tooltip = Empty
          export const FileTypeIcon = Empty
          export const JsonBlock = Empty
          export const fileExtension = name => String(name ?? '').split('.').pop() || ''
          export const fileSizeText = () => ''
          export const projectUserText = text => text
        `,
        resolveDir: PLUGIN,
      }))
    },
  }],
}).then(({ outputFiles }) => outputFiles[0].text))

async function launchBrowser() {
  const options = {
    headless: true,
    ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
  }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

test('only bubbles near the viewport and the newest row render Markdown; scrolling and jumping mount the rest', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the lazy bubble browser regression')
      return
    }
    throw error
  }
  const bundle = await getBundle()
  const tab = await browser.newPage({ viewport: VIEWPORT })
  const pageErrors = []
  tab.on('pageerror', error => pageErrors.push(error))
  try {
    await tab.setContent('<!doctype html><html><head></head><body><div id="root"></div></body></html>')
    await tab.addScriptTag({ content: bundle })
    await tab.waitForFunction(() => window.__ready === true, null, { timeout: 15000 })
    await tab.evaluate(() => window.__idle())
    assert.deepEqual(pageErrors, [], 'lazy bubble page must mount without page errors')

    const initial = await tab.evaluate(({ lastTurn, lazyTurn }) => {
      const row = turn => document.querySelector(`[data-bt-message-turn="${turn}"]`)
      return {
        mounts: window.__MD_MOUNTS__,
        timing: window.__timing,
        lazy: document.querySelectorAll('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]').length,
        rendered: document.querySelectorAll('.bt-bubble[data-bt-rendered], .bt-ububble[data-bt-rendered]').length,
        lastRendered: !!row(lastTurn)?.querySelector('.bt-bubble[data-bt-rendered], .bt-ububble[data-bt-rendered]'),
        lazyOffscreen: !!row(lazyTurn)?.querySelector('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]'),
        lazyOffscreenHasMarkdown: !!row(lazyTurn)?.querySelector('.bt-md'),
        lazyAriaHidden: row(lazyTurn)?.querySelector('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]')?.getAttribute('aria-hidden') === 'true',
        lazyBackground: (() => {
          const bubble = row(lazyTurn)?.querySelector('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]')
          return bubble ? getComputedStyle(bubble).backgroundColor : null
        })(),
        liveRendered: !!document.querySelector('#live-row .bt-bubble[data-bt-rendered] .bt-md'),
        liveOffscreen: document.querySelector('#live-row').getBoundingClientRect().top > window.innerHeight,
        totalRows: document.querySelectorAll('[data-bt-message-session]').length,
      }
    }, { lastTurn: ROWS, lazyTurn: 50 })
    t.diagnostic(`initial: ${initial.mounts} MarkdownText mounts of ${initial.totalRows} rows, ${initial.lazy} lazy, ${initial.rendered} rendered, sync ${initial.timing.syncMs.toFixed(1)}ms, settled ${initial.timing.settledMs.toFixed(1)}ms`)
    assert.ok(initial.mounts > 0 && initial.mounts < 60, `only near + last rows mount, got ${initial.mounts}`)
    assert.ok(initial.lazy > 100, `most rows stay lazy, got ${initial.lazy}`)
    assert.equal(initial.lastRendered, true, 'the newest message row always renders')
    assert.equal(initial.lazyOffscreen, true, 'an offscreen row keeps a lazy placeholder')
    assert.equal(initial.lazyOffscreenHasMarkdown, false, 'a lazy row mounts no MarkdownText')
    assert.equal(initial.lazyAriaHidden, true, 'a lazy placeholder is hidden from assistive tech')
    assert.equal(initial.lazyBackground, 'rgba(0, 0, 0, 0)', 'a lazy placeholder paints no bubble background')
    assert.equal(initial.liveRendered, true, 'the live streaming bubble always renders')
    assert.equal(initial.liveOffscreen, true, 'the live bubble is far outside the viewport')

    // Scrolling an old message into view mounts it.
    const beforeScroll = await tab.evaluate(() => window.__MD_MOUNTS__)
    await tab.evaluate((turn) => {
      window.__scrollStarted = performance.now()
      document.querySelector(`[data-bt-message-turn="${turn}"]`).scrollIntoView({ block: 'center' })
    }, 40)
    await tab.waitForFunction((turn) => !!document.querySelector(`[data-bt-message-turn="${turn}"] .bt-bubble[data-bt-rendered]`), 40, { timeout: 5000 })
    await tab.evaluate(() => window.__idle())
    const afterScroll = await tab.evaluate(() => ({
      mounts: window.__MD_MOUNTS__,
      elapsed: performance.now() - window.__scrollStarted,
      hasMarkdown: !!document.querySelector('[data-bt-message-turn="40"] .bt-md'),
      rendered: !!document.querySelector('[data-bt-message-turn="40"] .bt-bubble[data-bt-rendered]'),
    }))
    t.diagnostic(`scroll mount: ${beforeScroll} -> ${afterScroll.mounts} MarkdownText mounts, ${afterScroll.elapsed.toFixed(1)}ms`)
    assert.equal(afterScroll.rendered, true)
    assert.equal(afterScroll.hasMarkdown, true)
    assert.ok(afterScroll.mounts > beforeScroll, 'scrolling into view mounts a new MarkdownText')

    // Snippet search finds a lazy bot message, and jumping to it mounts it.
    const jumpBot = await tab.evaluate(() => {
      const root = document.querySelector('[data-bt-flow]')
      const row = document.querySelector('[data-bt-message-turn="60"]')
      const lazyBefore = !!row?.querySelector('.bt-bubble[data-bt-lazy]')
      const target = window.__lazy.messageJumpTarget('s1', { turn: 60, snippet: 'needle-turn-60', role: 'response' })
      const found = window.__lazy.findMessageRow(root, target)
      const before = window.__MD_MOUNTS__
      if (found) window.__lazy.jumpToMountedMessage(root, target, () => 's1', () => true)
      return { lazyBefore, foundTurn: found?.getAttribute('data-bt-message-turn') ?? null, before }
    })
    assert.equal(jumpBot.lazyBefore, true, 'the bot jump target starts lazy')
    assert.equal(jumpBot.foundTurn, '60', 'findMessageRow matches a lazy message by its full text snippet')
    await tab.waitForFunction(() => !!document.querySelector('[data-bt-message-turn="60"] .bt-bubble[data-bt-rendered]'), null, { timeout: 5000 })
    await tab.evaluate(() => window.__idle())
    const afterJumpBot = await tab.evaluate(() => ({
      mounts: window.__MD_MOUNTS__,
      hasMarkdown: !!document.querySelector('[data-bt-message-turn="60"] .bt-bubble[data-bt-rendered] .bt-md'),
      inViewport: (() => {
        const box = document.querySelector('[data-bt-message-turn="60"]').getBoundingClientRect()
        return box.bottom > 0 && box.top < window.innerHeight
      })(),
    }))
    assert.equal(afterJumpBot.hasMarkdown, true, 'jumping mounts the lazy bot bubble')
    assert.equal(afterJumpBot.inViewport, true, 'the jumped row is visible')
    assert.ok(afterJumpBot.mounts > jumpBot.before, 'jumping mounts a new MarkdownText')

    // A markdown-heavy lazy message matches both its raw markdown snippet and the plain
    // snippet a rendered outline would show; jumping with the plain snippet mounts it.
    const jumpMarkdown = await tab.evaluate(() => {
      const root = document.querySelector('[data-bt-flow]')
      const row = document.querySelector('[data-bt-message-turn="80"]')
      const lazyBefore = !!row?.querySelector('.bt-bubble[data-bt-lazy]')
      const raw = window.__lazy.findMessageRow(root, window.__lazy.messageJumpTarget('s1', { turn: 80, snippet: '**needle-md-80**', role: 'response' }))
      const plain = window.__lazy.findMessageRow(root, window.__lazy.messageJumpTarget('s1', { turn: 80, snippet: 'needle-md-80 with rendered link 80 and emphasis text', role: 'response' }))
      const before = window.__MD_MOUNTS__
      if (plain) window.__lazy.jumpToMountedMessage(root, window.__lazy.messageJumpTarget('s1', { turn: 80, snippet: 'needle-md-80 with rendered link 80 and emphasis text', role: 'response' }), () => 's1', () => true)
      return {
        lazyBefore,
        rawTurn: raw?.getAttribute('data-bt-message-turn') ?? null,
        plainTurn: plain?.getAttribute('data-bt-message-turn') ?? null,
        before,
      }
    })
    assert.equal(jumpMarkdown.lazyBefore, true, 'the markdown-heavy jump target starts lazy')
    assert.equal(jumpMarkdown.rawTurn, '80', 'findMessageRow matches a lazy message by its raw markdown snippet')
    assert.equal(jumpMarkdown.plainTurn, '80', 'findMessageRow matches a lazy message by its rendered plain snippet')
    await tab.waitForFunction(() => !!document.querySelector('[data-bt-message-turn="80"] .bt-bubble[data-bt-rendered]'), null, { timeout: 5000 })
    await tab.evaluate(() => window.__idle())
    const afterJumpMarkdown = await tab.evaluate(() => ({
      mounts: window.__MD_MOUNTS__,
      hasMarkdown: !!document.querySelector('[data-bt-message-turn="80"] .bt-bubble[data-bt-rendered] .bt-md'),
    }))
    assert.equal(afterJumpMarkdown.hasMarkdown, true, 'jumping mounts the markdown-heavy lazy bubble')
    assert.ok(afterJumpMarkdown.mounts > jumpMarkdown.before, 'jumping mounts a new MarkdownText for the markdown-heavy row')

    // The same snippet search works for a lazy user bubble (EarlierUser).
    const jumpUser = await tab.evaluate(() => {
      const root = document.querySelector('[data-bt-flow]')
      const row = document.querySelector('[data-bt-message-turn="141"]')
      const lazyBefore = !!row?.querySelector('.bt-ububble[data-bt-lazy]')
      const target = window.__lazy.messageJumpTarget('s1', { turn: 141, snippet: 'needle-turn-141', role: 'prompt' })
      const found = window.__lazy.findMessageRow(root, target)
      const before = window.__MD_MOUNTS__
      if (found) window.__lazy.jumpToMountedMessage(root, target, () => 's1', () => true)
      return { lazyBefore, foundTurn: found?.getAttribute('data-bt-message-turn') ?? null, before }
    })
    assert.equal(jumpUser.lazyBefore, true, 'the user jump target starts lazy')
    assert.equal(jumpUser.foundTurn, '141', 'findMessageRow matches a lazy user message by its full text snippet')
    await tab.waitForFunction(() => !!document.querySelector('[data-bt-message-turn="141"] .bt-ububble[data-bt-rendered]'), null, { timeout: 5000 })
    await tab.evaluate(() => window.__idle())
    const afterJumpUser = await tab.evaluate(() => ({
      mounts: window.__MD_MOUNTS__,
      hasMarkdown: !!document.querySelector('[data-bt-message-turn="141"] .bt-ububble[data-bt-rendered] .bt-md'),
    }))
    assert.equal(afterJumpUser.hasMarkdown, true, 'jumping mounts the lazy user bubble')
    assert.ok(afterJumpUser.mounts > jumpUser.before, 'jumping mounts a new user MarkdownText')

    // Reading position stays put while an offscreen bubble above the viewport mounts
    // (native overflow-anchor compensates for the placeholder height change).
    await tab.evaluate(() => {
      const scroller = document.getElementById('scroller')
      const row = document.querySelector('[data-bt-message-turn="100"]')
      scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    })
    await tab.waitForFunction(() => !!document.querySelector('[data-bt-message-turn="100"] .bt-bubble[data-bt-rendered]'), null, { timeout: 5000 })
    await tab.evaluate(() => window.__idle())
    const anchor = await tab.evaluate(() => {
      const scroller = document.getElementById('scroller')
      const row = document.querySelector('[data-bt-message-turn="100"]')
      const top = row.getBoundingClientRect().top
      const target = [...document.querySelectorAll('[data-bt-message-session]')]
        .filter(node => node.querySelector('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]'))
        .map(node => ({ node, bottom: node.getBoundingClientRect().bottom }))
        .filter(entry => entry.bottom < scroller.getBoundingClientRect().top)
        .sort((a, b) => b.bottom - a.bottom)[0]
      if (!target) return { skipped: true }
      const topEdge = scroller.getBoundingClientRect().top
      const delta = Math.max(0, topEdge - 800 - target.bottom + 30)
      if (delta > 500) return { skipped: true, delta }
      scroller.scrollTop -= delta
      return {
        skipped: false,
        delta,
        targetTurn: target.node.getAttribute('data-bt-message-turn'),
        before: top,
        afterScroll: row.getBoundingClientRect().top,
      }
    })
    if (anchor.skipped) {
      t.diagnostic(`scroll anchoring check skipped (no lazy row within reach above the viewport: ${anchor.delta ?? 'none'})`)
    } else {
      await tab.waitForFunction((turn) => !!document.querySelector(`[data-bt-message-turn="${turn}"] .bt-bubble[data-bt-rendered], [data-bt-message-turn="${turn}"] .bt-ububble[data-bt-rendered]`), anchor.targetTurn, { timeout: 5000 })
      await tab.evaluate(() => window.__idle())
      const after = await tab.evaluate(() => document.querySelector('[data-bt-message-turn="100"]').getBoundingClientRect().top)
      t.diagnostic(`scroll anchoring: row 100 top ${anchor.before.toFixed(1)} -> ${anchor.afterScroll.toFixed(1)} after scroll -> ${after.toFixed(1)} after lazy row ${anchor.targetTurn} mounted (delta ${(after - anchor.afterScroll).toFixed(1)}px)`)
      assert.ok(Math.abs(after - anchor.afterScroll) < 16, `visible content moved ${(after - anchor.afterScroll).toFixed(1)}px while an offscreen bubble mounted`)
    }
    assert.deepEqual(pageErrors, [], 'lazy bubble page must not throw during scrolling or jumping')
  } finally {
    await tab.close()
    await browser.close()
  }
})

test('DS Bot Desktop keeps every bubble eager', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the lazy bubble browser regression')
      return
    }
    throw error
  }
  const bundle = await getBundle()
  const tab = await browser.newPage({ viewport: VIEWPORT })
  const pageErrors = []
  tab.on('pageerror', error => pageErrors.push(error))
  try {
    await tab.setContent('<!doctype html><html><head></head><body><div id="root"></div></body></html>')
    await tab.evaluate(() => { document.documentElement.dataset.dsbDesktop = 'true' })
    await tab.addScriptTag({ content: bundle })
    await tab.waitForFunction(() => window.__ready === true, null, { timeout: 15000 })
    await tab.evaluate(() => window.__idle())
    const desktop = await tab.evaluate((lastTurn) => ({
      mounts: window.__MD_MOUNTS__,
      lazy: document.querySelectorAll('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]').length,
      rendered: document.querySelectorAll('.bt-bubble[data-bt-rendered], .bt-ububble[data-bt-rendered]').length,
      totalRows: document.querySelectorAll('[data-bt-message-session]').length,
      lastRendered: !!document.querySelector(`[data-bt-message-turn="${lastTurn}"] .bt-bubble[data-bt-rendered]`),
      liveRendered: !!document.querySelector('#live-row .bt-bubble[data-bt-rendered] .bt-md'),
    }), ROWS)
    t.diagnostic(`desktop: ${desktop.mounts} MarkdownText mounts of ${desktop.totalRows} rows, ${desktop.lazy} lazy, ${desktop.rendered} rendered`)
    assert.equal(desktop.lazy, 0, 'desktop bypasses lazy placeholders entirely')
    assert.ok(desktop.mounts >= ROWS, `desktop renders every message eagerly, got ${desktop.mounts}`)
    assert.equal(desktop.lastRendered, true, 'the newest message row renders')
    assert.equal(desktop.liveRendered, true, 'the live streaming bubble renders')
    assert.deepEqual(pageErrors, [], 'desktop page must not throw')
  } finally {
    await tab.close()
    await browser.close()
  }
})
