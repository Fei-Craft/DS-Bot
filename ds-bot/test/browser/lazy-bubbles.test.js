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
      import { ExchangeDialog } from './src/client/exchange.js'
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
      window.__mountBubbles = (props, options = {}) => {
        const host = document.createElement('div')
        host.id = options.id || 'bubbles-host'
        if (options.spacerHeight) {
          const spacer = document.createElement('div')
          spacer.style.height = options.spacerHeight + 'px'
          document.body.appendChild(spacer)
        }
        document.body.appendChild(host)
        const root = createRoot(host)
        flushSync(() => { root.render(h(Bubbles, props)) })
        return root
      }
      window.__mountExchange = (entries) => {
        const host = document.createElement('div')
        host.id = 'exchange-host'
        document.body.appendChild(host)
        const exchangeRoster = {
          bots: [],
          byId: { b1: { id: 'b1', name: 'Bot A', color: 'gray' }, b2: { id: 'b2', name: 'Bot B', color: 'gray' } },
          roomsById: {},
          prefs: {},
        }
        const exchangeActions = {
          exchange: () => Promise.resolve(entries),
          closeOverlay() {},
          exchangeText: () => Promise.resolve(''),
        }
        const root = createRoot(host)
        flushSync(() => { root.render(h(ExchangeDialog, { pair: ['b1', 'b2'], paneLeft: 0, roster: exchangeRoster, actions: exchangeActions })) })
        return root
      }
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
        lastMounted: !!row(lastTurn)?.querySelector('.bt-md') && !row(lastTurn)?.querySelector('[data-bt-lazy]'),
        lazyOffscreen: !!row(lazyTurn)?.querySelector('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]'),
        lazyOffscreenHasMarkdown: !!row(lazyTurn)?.querySelector('.bt-md'),
        lazyAriaHidden: row(lazyTurn)?.querySelector('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]')?.getAttribute('aria-hidden') ?? null,
        lazyFallback: row(lazyTurn)?.querySelector('.bt-bubble[data-bt-lazy] .bt-lazy-fallback, .bt-ububble[data-bt-lazy] .bt-lazy-fallback')?.textContent ?? '',
        lazyBackground: (() => {
          const bubble = row(lazyTurn)?.querySelector('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]')
          return bubble ? getComputedStyle(bubble).backgroundColor : null
        })(),
        liveMounted: !!document.querySelector('#live-row .bt-bubble .bt-md') && !document.querySelector('#live-row [data-bt-lazy]'),
        liveOffscreen: document.querySelector('#live-row').getBoundingClientRect().top > window.innerHeight,
        totalRows: document.querySelectorAll('[data-bt-message-session]').length,
      }
    }, { lastTurn: ROWS, lazyTurn: 50 })
    t.diagnostic(`initial: ${initial.mounts} MarkdownText mounts of ${initial.totalRows} rows, ${initial.lazy} lazy, ${initial.rendered} rendered, sync ${initial.timing.syncMs.toFixed(1)}ms, settled ${initial.timing.settledMs.toFixed(1)}ms`)
    assert.ok(initial.mounts > 0 && initial.mounts < 60, `only near + last rows mount, got ${initial.mounts}`)
    assert.ok(initial.lazy > 100, `most rows stay lazy, got ${initial.lazy}`)
    assert.equal(initial.lastMounted, true, 'the newest message row always mounts')
    assert.equal(initial.lazyOffscreen, true, 'an offscreen row keeps a lazy placeholder')
    assert.equal(initial.lazyOffscreenHasMarkdown, false, 'a lazy row mounts no MarkdownText')
    assert.equal(initial.lazyAriaHidden, null, 'a lazy placeholder is not hidden from assistive tech')
    assert.ok(initial.lazyFallback.includes('needle-turn-50'), `a lazy row exposes a readable plain-text fallback, got ${JSON.stringify(initial.lazyFallback)}`)
    assert.equal(initial.lazyBackground, 'rgba(0, 0, 0, 0)', 'a lazy placeholder paints no bubble background')
    assert.equal(initial.liveMounted, true, 'the live streaming bubble always mounts')
    assert.equal(initial.liveOffscreen, true, 'the live bubble is far outside the viewport')

    // Select-all / cross-row selection keeps the lazy placeholders mounted as visible
    // fallback text: no bulk mount and the selection is not lost when DOM is replaced.
    const selected = await tab.evaluate(async () => {
      const flow = document.getElementById('flow')
      const range = document.createRange()
      range.selectNodeContents(flow)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      await window.__idle()
      const row = document.querySelector('[data-bt-message-turn="50"]')
      const result = {
        lazyCount: document.querySelectorAll('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]').length,
        stillLazy: !!row?.querySelector('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]'),
        collapsed: selection.isCollapsed,
        hasNeedle: selection.toString().includes('needle-turn-50'),
      }
      selection.removeAllRanges()
      return result
    })
    assert.equal(selected.stillLazy, true, 'select-all keeps the lazy placeholder without forcing a bulk mount')
    assert.equal(selected.lazyCount, initial.lazy, 'cross-row selection does not mount lazy bubbles')
    assert.equal(selected.collapsed, false, 'the selection stays active after selectionchange')
    assert.ok(selected.hasNeedle, 'selection text includes the lazy fallback plain text')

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
      if (!target) return { skipped: true, lazyRowsAbove: 0 }
      const topEdge = scroller.getBoundingClientRect().top
      const delta = Math.max(0, topEdge - 800 - target.bottom + 30)
      scroller.scrollTop -= delta
      return {
        skipped: false,
        delta,
        targetTurn: target.node.getAttribute('data-bt-message-turn'),
        before: top,
        afterScroll: row.getBoundingClientRect().top,
      }
    })
    assert.equal(anchor.skipped, false, `scroll anchoring check must find a reachable lazy row above the viewport: ${JSON.stringify(anchor)}`)
    await tab.waitForFunction((turn) => !!document.querySelector(`[data-bt-message-turn="${turn}"] .bt-bubble[data-bt-rendered], [data-bt-message-turn="${turn}"] .bt-ububble[data-bt-rendered]`), anchor.targetTurn, { timeout: 5000 })
    await tab.evaluate(() => window.__idle())
    const after = await tab.evaluate(() => document.querySelector('[data-bt-message-turn="100"]').getBoundingClientRect().top)
    t.diagnostic(`scroll anchoring: row 100 top ${anchor.before.toFixed(1)} -> ${anchor.afterScroll.toFixed(1)} after scroll -> ${after.toFixed(1)} after lazy row ${anchor.targetTurn} mounted (delta ${(after - anchor.afterScroll).toFixed(1)}px)`)
    assert.ok(Math.abs(after - anchor.afterScroll) < 16, `visible content moved ${(after - anchor.afterScroll).toFixed(1)}px while an offscreen bubble mounted`)

    // Mounted rows keep their Markdown but restore content-visibility:auto once far offscreen.
    await tab.evaluate(() => {
      const md = document.querySelector('[data-bt-message-turn="100"] .bt-md')
      if (md) md.dataset.mountMarker = 'kept'
      document.querySelector('[data-bt-message-turn="160"]').scrollIntoView({ block: 'center' })
    })
    await tab.waitForFunction(() => !!document.querySelector('[data-bt-message-turn="160"] .bt-bubble[data-bt-rendered]'), null, { timeout: 5000 })
    await tab.evaluate(() => window.__idle())
    const separated = await tab.evaluate(() => {
      const far = document.querySelector('[data-bt-message-turn="100"]')
      const farBubble = far?.querySelector('.bt-bubble, .bt-ububble')
      const near = document.querySelector('[data-bt-message-turn="160"]')
      const nearBubble = near?.querySelector('.bt-bubble, .bt-ububble')
      return {
        farMounted: !!far?.querySelector('.bt-md'),
        farLazy: !!far?.querySelector('[data-bt-lazy]'),
        farRendered: !!far?.querySelector('[data-bt-rendered]'),
        farContentVisibility: farBubble ? getComputedStyle(farBubble).contentVisibility : null,
        nearRendered: !!near?.querySelector('[data-bt-rendered]'),
        nearContentVisibility: nearBubble ? getComputedStyle(nearBubble).contentVisibility : null,
      }
    })
    assert.equal(separated.farMounted, true, 'a previously mounted row keeps its Markdown after scrolling away')
    assert.equal(separated.farLazy, false, 'a previously mounted row is not demoted back to a lazy placeholder')
    assert.equal(separated.farRendered, false, 'a mounted offscreen row drops data-bt-rendered')
    assert.equal(separated.farContentVisibility, 'auto', 'a mounted offscreen row restores content-visibility:auto')
    assert.equal(separated.nearRendered, true, 'a row near the viewport keeps data-bt-rendered')
    assert.equal(separated.nearContentVisibility, 'visible', 'a row near the viewport keeps content-visibility:visible')
    await tab.evaluate(() => document.querySelector('[data-bt-message-turn="100"]').scrollIntoView({ block: 'center' }))
    await tab.waitForFunction(() => !!document.querySelector('[data-bt-message-turn="100"] .bt-bubble[data-bt-rendered], [data-bt-message-turn="100"] .bt-ububble[data-bt-rendered]'), null, { timeout: 5000 })
    assert.equal(await tab.evaluate(() => document.querySelector('[data-bt-message-turn="100"] .bt-md')?.dataset.mountMarker === 'kept'), true, 'scrolling back reuses the mounted bubble instead of remounting it')

    // P1 regression: the newest row mounts eagerly but is still observed, so scrolling it
    // far away drops data-bt-rendered and restores content-visibility:auto while keeping Markdown.
    await tab.evaluate(() => {
      const scroller = document.getElementById('scroller')
      scroller.scrollTop = scroller.scrollHeight
    })
    await tab.waitForFunction(() => !!document.querySelector('[data-bt-message-turn="180"] [data-bt-rendered]'), null, { timeout: 5000 })
    await tab.evaluate(() => window.__idle())
    const lastAtBottom = await tab.evaluate(() => {
      const bubble = document.querySelector('[data-bt-message-turn="180"] .bt-bubble, [data-bt-message-turn="180"] .bt-ububble')
      return {
        rendered: !!bubble?.hasAttribute('data-bt-rendered'),
        contentVisibility: bubble ? getComputedStyle(bubble).contentVisibility : null,
      }
    })
    assert.equal(lastAtBottom.rendered, true, 'scrolling to the newest row marks it rendered')
    assert.equal(lastAtBottom.contentVisibility, 'visible', 'the newest row near the viewport stays content-visibility:visible')
    await tab.evaluate(() => {
      // Move the newest row out of the CSS newest-12 window so data-bt-rendered alone governs it.
      const flow = document.getElementById('flow')
      for (let i = 0; i < 12; i += 1) flow.appendChild(document.createElement('div'))
      const scroller = document.getElementById('scroller')
      scroller.scrollTop = 0
    })
    await tab.waitForFunction(() => !document.querySelector('[data-bt-message-turn="180"] [data-bt-rendered]'), null, { timeout: 5000 })
    await tab.evaluate(() => window.__idle())
    const lastOffscreen = await tab.evaluate(() => {
      const row = document.querySelector('[data-bt-message-turn="180"]')
      const bubble = row?.querySelector('.bt-bubble, .bt-ububble')
      return {
        lazy: !!row?.querySelector('[data-bt-lazy]'),
        mounted: !!row?.querySelector('.bt-md'),
        rendered: !!bubble?.hasAttribute('data-bt-rendered'),
        contentVisibility: bubble ? getComputedStyle(bubble).contentVisibility : null,
      }
    })
    assert.equal(lastOffscreen.lazy, false, 'the newest row stays mounted after scrolling away')
    assert.equal(lastOffscreen.mounted, true, 'the newest row keeps its Markdown after scrolling away')
    assert.equal(lastOffscreen.rendered, false, 'an offscreen newest row drops data-bt-rendered')
    assert.equal(lastOffscreen.contentVisibility, 'auto', 'an offscreen newest row restores content-visibility:auto')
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
      lastMounted: !!document.querySelector(`[data-bt-message-turn="${lastTurn}"] .bt-md`) && !document.querySelector(`[data-bt-message-turn="${lastTurn}"] [data-bt-lazy]`),
      liveMounted: !!document.querySelector('#live-row .bt-bubble .bt-md') && !document.querySelector('#live-row [data-bt-lazy]'),
      turn50ContentVisibility: (() => {
        const bubble = document.querySelector('[data-bt-message-turn="50"] .bt-bubble, [data-bt-message-turn="50"] .bt-ububble')
        return bubble ? getComputedStyle(bubble).contentVisibility : null
      })(),
    }), ROWS)
    t.diagnostic(`desktop: ${desktop.mounts} MarkdownText mounts of ${desktop.totalRows} rows, ${desktop.lazy} lazy, ${desktop.rendered} rendered`)
    assert.equal(desktop.lazy, 0, 'desktop bypasses lazy placeholders entirely')
    assert.equal(desktop.rendered, 0, 'desktop rows never output data-bt-rendered')
    assert.ok(desktop.mounts >= ROWS, `desktop renders every message eagerly, got ${desktop.mounts}`)
    assert.equal(desktop.lastMounted, true, 'the newest message row mounts')
    assert.equal(desktop.liveMounted, true, 'the live streaming bubble mounts')
    assert.equal(desktop.turn50ContentVisibility, 'auto', 'desktop offscreen rows keep content-visibility:auto')
    assert.deepEqual(pageErrors, [], 'desktop page must not throw')
  } finally {
    await tab.close()
    await browser.close()
  }
})

test('lazy placeholders keep readable text in print and beforeprint mounts pending rows', async (t) => {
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
    // beforeprint must commit the mounted state synchronously: a print snapshot taken in
    // the same task sees no lazy placeholders left.
    const beforePrintLazy = await tab.evaluate(() => {
      window.dispatchEvent(new Event('beforeprint'))
      const remaining = document.querySelectorAll('[data-bt-lazy]').length
      window.dispatchEvent(new Event('afterprint'))
      return remaining
    })
    assert.equal(beforePrintLazy, 0, 'beforeprint synchronously mounts every lazy row')
    await tab.emulateMedia({ media: 'print' })
    await tab.waitForTimeout(120)
    const printCss = await tab.evaluate(() => {
      const bubble = document.createElement('div')
      bubble.className = 'bt-bubble'
      bubble.setAttribute('data-bt-lazy', '')
      bubble.style.setProperty('--bt-lazy-height', '120px')
      bubble.style.setProperty('--bt-lazy-width', '480px')
      const fallback = document.createElement('span')
      fallback.className = 'bt-sr bt-lazy-fallback'
      fallback.textContent = 'PRINT-FALLBACK-TEXT'
      bubble.appendChild(fallback)
      document.body.appendChild(bubble)
      const fb = getComputedStyle(fallback)
      const b = getComputedStyle(bubble)
      const result = {
        fallbackPosition: fb.position,
        fallbackClip: fb.clip,
        fallbackWhiteSpace: fb.whiteSpace,
        bubbleContentVisibility: b.contentVisibility,
        bubbleHeight: b.height,
      }
      bubble.remove()
      return result
    })
    assert.equal(printCss.fallbackPosition, 'static', 'print CSS makes the lazy fallback flow as visible text')
    assert.equal(printCss.fallbackWhiteSpace, 'normal')
    assert.notEqual(printCss.fallbackClip, 'rect(0px, 0px, 0px, 0px)')
    assert.equal(printCss.bubbleContentVisibility, 'visible')
    assert.notEqual(printCss.bubbleHeight, '120px', 'print CSS lets the lazy placeholder size to its text')
    const printState = await tab.evaluate(() => {
      const row = document.querySelector('[data-bt-message-turn="50"]')
      const fallback = row?.querySelector('.bt-lazy-fallback')
      const markdown = row?.querySelector('.bt-md')
      return {
        fallbackText: fallback?.textContent ?? '',
        fallbackPresent: !!fallback,
        markdownPresent: !!markdown,
        markdownText: markdown?.textContent ?? '',
      }
    })
    if (printState.fallbackPresent) assert.ok(printState.fallbackText.includes('needle-turn-50'))
    else assert.ok(printState.markdownPresent && printState.markdownText.includes('needle-turn-50'), 'printed lazy row shows its text')
    await tab.emulateMedia({ media: 'screen' })
    assert.equal(await tab.evaluate(() => document.querySelectorAll('[data-bt-lazy]').length), 0, 'lazy rows stay mounted after printing')
    assert.deepEqual(pageErrors, [], 'print/beforeprint must not throw')
  } finally {
    await tab.close()
    await browser.close()
  }
})

test('ExchangeDialog keeps the newest message visible after lazy bubbles mount', async (t) => {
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
    await tab.evaluate(() => {
      const entries = []
      for (let i = 0; i < 40; i += 1) {
        entries.push({
          id: 'e' + i,
          from: i % 2 === 0 ? 'b1' : 'b2',
          to: i % 2 === 0 ? 'b2' : 'b1',
          role: 'reply',
          time: 1700000000000 + i * 60000,
          text: 'exchange-entry-' + i + ' ' + 'long exchange body text '.repeat(12),
        })
      }
      window.__exchangeRoot = window.__mountExchange(entries)
    })
    await tab.waitForFunction(() => (document.querySelectorAll('.bt-dialog-log .bt-group-msg').length ?? 0) >= 40, null, { timeout: 5000 })
    await tab.evaluate(() => window.__idle())
    const bottom = await tab.evaluate(() => {
      const log = document.querySelector('.bt-dialog-log')
      const rows = [...(log?.querySelectorAll('.bt-group-msg') ?? [])]
      const last = rows[rows.length - 1]
      const logRect = log.getBoundingClientRect()
      const lastRect = last.getBoundingClientRect()
      return {
        rows: rows.length,
        scrollTop: log.scrollTop,
        scrollHeight: log.scrollHeight,
        clientHeight: log.clientHeight,
        lastVisible: lastRect.top >= logRect.top - 1 && lastRect.bottom <= logRect.bottom + 2,
        lastHasMarkdown: !!last.querySelector('.bt-md'),
        lastText: last.textContent,
      }
    })
    assert.equal(bottom.rows, 40)
    assert.equal(bottom.lastHasMarkdown, true, 'the newest exchange bubble mounts eagerly')
    assert.ok(bottom.lastText.includes('exchange-entry-39'), 'the newest exchange entry is the last row')
    assert.equal(bottom.lastVisible, true, 'the newest exchange message stays inside the log viewport')
    assert.ok(bottom.scrollTop + bottom.clientHeight >= bottom.scrollHeight - 2, 'the exchange log is scrolled to the bottom')
    const afterScrollUp = await tab.evaluate(async () => {
      const log = document.querySelector('.bt-dialog-log')
      log.scrollTop = 0
      log.dispatchEvent(new Event('scroll'))
      await new Promise(resolve => setTimeout(resolve, 50))
      const first = log.querySelector('.bt-group-msg')
      if (first) first.style.paddingBottom = '64px'
      await new Promise(resolve => setTimeout(resolve, 150))
      return { scrollTop: log.scrollTop }
    })
    assert.ok(afterScrollUp.scrollTop < 100, `a user scroll-up is not pulled back to the bottom, got ${afterScrollUp.scrollTop}`)
    assert.deepEqual(pageErrors, [], 'ExchangeDialog must not throw')
  } finally {
    await tab.close()
    await browser.close()
  }
})

test('lazy placeholders do not overflow a narrow viewport', async (t) => {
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
  const tab = await browser.newPage({ viewport: { width: 360, height: 720 } })
  const pageErrors = []
  tab.on('pageerror', error => pageErrors.push(error))
  try {
    await tab.setContent('<!doctype html><html><head></head><body><div id="root"></div></body></html>')
    await tab.addScriptTag({ content: bundle })
    await tab.waitForFunction(() => window.__ready === true, null, { timeout: 15000 })
    await tab.evaluate(() => window.__idle())
    const widths = await tab.evaluate(() => {
      const flow = document.getElementById('flow')
      if (flow) flow.style.width = '100%'
      const scroller = document.getElementById('scroller')
      const row = document.querySelector('[data-bt-message-turn="50"]')
      const bubble = row?.querySelector('.bt-bubble[data-bt-lazy], .bt-ububble[data-bt-lazy]')
      return {
        docScroll: document.documentElement.scrollWidth,
        docClient: document.documentElement.clientWidth,
        scrollerScroll: scroller.scrollWidth,
        scrollerClient: scroller.clientWidth,
        bubbleWidth: bubble ? bubble.getBoundingClientRect().width : 0,
        lazy: !!bubble,
      }
    })
    assert.equal(widths.lazy, true, 'the sampled narrow row starts lazy')
    assert.ok(widths.scrollerScroll <= widths.scrollerClient, `scroller overflows horizontally: ${widths.scrollerScroll} > ${widths.scrollerClient}`)
    assert.ok(widths.docScroll <= widths.docClient, `document overflows horizontally: ${widths.docScroll} > ${widths.docClient}`)
    assert.ok(widths.bubbleWidth <= widths.scrollerClient, `lazy placeholder is wider than the viewport: ${widths.bubbleWidth}`)
    assert.deepEqual(pageErrors, [], 'narrow viewport must not throw')
  } finally {
    await tab.close()
    await browser.close()
  }
})

test('lazy jump recentering waits for mount and centers the target instead of ending early', async (t) => {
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
    const result = await tab.evaluate(async () => {
      const scroller = document.getElementById('scroller')
      const row = document.createElement('div')
      row.setAttribute('data-bt-message-session', 's1')
      row.setAttribute('data-bt-message-turn', '9999')
      row.className = 'bt-msg'
      const line = document.createElement('div')
      line.className = 'bt-msg-line'
      const bubble = document.createElement('div')
      bubble.className = 'bt-bubble'
      bubble.setAttribute('data-bt-lazy', '')
      bubble.style.setProperty('--bt-lazy-height', '120px')
      bubble.style.setProperty('--bt-lazy-width', '480px')
      line.appendChild(bubble)
      row.appendChild(line)
      const spacer = document.createElement('div')
      spacer.style.height = '4000px'
      scroller.appendChild(row)
      scroller.appendChild(spacer)
      let scrollCalls = 0
      const original = row.scrollIntoView.bind(row)
      row.scrollIntoView = (...args) => { scrollCalls += 1; original(...args) }
      window.__lazy.highlightMessage(row)
      const firstCalls = scrollCalls
      await new Promise(resolve => setTimeout(resolve, 260))
      const callsBeforeMount = scrollCalls
      bubble.removeAttribute('data-bt-lazy')
      bubble.style.height = '1600px'
      await new Promise(resolve => setTimeout(resolve, 220))
      const rect = row.getBoundingClientRect()
      const view = scroller.getBoundingClientRect()
      const centerDelta = Math.abs((rect.top + rect.height / 2) - (view.top + view.height / 2))
      return { firstCalls, callsBeforeMount, callsAfterMount: scrollCalls, centerDelta, rowHeight: rect.height }
    })
    assert.equal(result.firstCalls, 1, 'highlighting starts with one scrollIntoView')
    assert.equal(result.callsBeforeMount, 1, 'recentering waits for the lazy bubble instead of ending at 120ms')
    assert.ok(result.callsAfterMount >= 2, 'the row recenters once the lazy bubble mounts')
    assert.ok(result.rowHeight >= 1500, `the target grew after mounting, got ${result.rowHeight}`)
    assert.ok(result.centerDelta < 80, `the mounted row stays centered, delta=${result.centerDelta}`)
    assert.deepEqual(pageErrors, [], 'lazy jump recentering must not throw')
  } finally {
    await tab.close()
    await browser.close()
  }
})

test('lazy jump recentering still centers a multi-bubble row when a sibling bubble stays lazy', async (t) => {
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
    const result = await tab.evaluate(async () => {
      const scroller = document.getElementById('scroller')
      const row = document.createElement('div')
      row.setAttribute('data-bt-message-session', 's1')
      row.setAttribute('data-bt-message-turn', '9998')
      row.className = 'bt-msg'
      const line = document.createElement('div')
      line.className = 'bt-msg-line'
      const mounted = document.createElement('div')
      mounted.className = 'bt-bubble'
      mounted.style.height = '1600px'
      mounted.style.width = '480px'
      const lazy = document.createElement('div')
      lazy.className = 'bt-bubble'
      lazy.setAttribute('data-bt-lazy', '')
      lazy.style.setProperty('--bt-lazy-height', '400px')
      lazy.style.setProperty('--bt-lazy-width', '480px')
      line.appendChild(mounted)
      line.appendChild(lazy)
      row.appendChild(line)
      const spacer = document.createElement('div')
      spacer.style.height = '4000px'
      scroller.appendChild(row)
      scroller.appendChild(spacer)
      let scrollCalls = 0
      const original = row.scrollIntoView.bind(row)
      row.scrollIntoView = (...args) => { scrollCalls += 1; original(...args) }
      window.__lazy.highlightMessage(row)
      const firstCalls = scrollCalls
      await new Promise(resolve => setTimeout(resolve, 400))
      const callsAt400 = scrollCalls
      const deadline = performance.now() + 3000
      while (scrollCalls < 2 && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      const rect = row.getBoundingClientRect()
      const view = scroller.getBoundingClientRect()
      const centerDelta = Math.abs((rect.top + rect.height / 2) - (view.top + view.height / 2))
      return { firstCalls, callsAt400, callsAfterDeadline: scrollCalls, centerDelta, rowHeight: rect.height }
    })
    assert.equal(result.firstCalls, 1, 'highlighting starts with one scrollIntoView')
    assert.equal(result.callsAt400, 1, 'recentering keeps waiting while the sibling bubble is still lazy')
    assert.ok(result.callsAfterDeadline >= 2, 'the deadline still centers the row when a sibling stays lazy')
    assert.ok(result.rowHeight >= 1500, `the mounted sibling keeps its height, got ${result.rowHeight}`)
    assert.ok(result.centerDelta < 80, `the row is centered at the deadline, delta=${result.centerDelta}`)
    assert.deepEqual(pageErrors, [], 'multi-bubble lazy recentering must not throw')
  } finally {
    await tab.close()
    await browser.close()
  }
})

test('a file-backed bubble expanded with Show all is searchable by its loaded tail text', async (t) => {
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
    const result = await tab.evaluate(async () => {
      const full = 'prefix-only-start ' + 'body '.repeat(600) + ' TAIL-UNIQUE-SNIPPET-4356'
      const prefix = full.slice(0, 140)
      const roster = { bots: [], byId: { s1: { id: 's1', name: 'Bot', color: 'gray' } }, roomsById: {}, prefs: {} }
      const actions = { openSession() {}, openFile() {}, toggleReaction() {}, reportError() {} }
      window.__mountBubbles({
        texts: [prefix], roster, selfId: 's1', actions, sessionId: 's1', turn: 2001, msgKey: 'whole-key', eager: true,
        whole: { length: full.length, displayLength: full.length, load: async () => ({ text: full, whole: true }) },
      }, { id: 'bubbles-host' })
      await window.__idle()
      const host = document.getElementById('bubbles-host')
      const target = window.__lazy.messageJumpTarget('s1', { turn: 2001, snippet: 'TAIL-UNIQUE-SNIPPET-4356', role: 'response' })
      const before = window.__lazy.findMessageRow(host, target, false)
      const more = host.querySelector('.bt-more')
      const hadMore = !!more
      if (more) more.click()
      await new Promise((resolve) => {
        const wait = () => {
          if (host.querySelector('.bt-md')?.textContent.includes('TAIL-UNIQUE-SNIPPET-4356')) resolve()
          else setTimeout(wait, 20)
        }
        wait()
      })
      await window.__idle()
      const after = window.__lazy.findMessageRow(host, target, false)
      return {
        hadMore,
        beforeTurn: before?.getAttribute('data-bt-message-turn') ?? null,
        afterTurn: after?.getAttribute('data-bt-message-turn') ?? null,
        expanded: host.querySelector('.bt-md')?.textContent.includes('TAIL-UNIQUE-SNIPPET-4356') ?? false,
      }
    })
    assert.equal(result.hadMore, true, 'the long file-backed message starts folded with Show all')
    assert.equal(result.beforeTurn, null, 'the loaded tail is not searchable before Show all')
    assert.equal(result.expanded, true, 'Show all renders the whole loaded message')
    assert.equal(result.afterTurn, '2001', 'findMessageRow matches the expanded tail text after Show all')
    assert.deepEqual(pageErrors, [], 'file-backed Show all search must not throw')
  } finally {
    await tab.close()
    await browser.close()
  }
})

test('a folded code-fence placeholder reserves the preview height and keeps its code in the fallback', async (t) => {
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
    const result = await tab.evaluate(async () => {
      const lines = Array.from({ length: 60 }, (_, i) => 'CODE_HEAD_LINE_' + i + ' = ' + i)
      const text = '```js\n' + lines.join('\n') + '\n```'
      const roster = { bots: [], byId: { s1: { id: 's1', name: 'Bot', color: 'gray' } }, roomsById: {}, prefs: {} }
      const actions = { openSession() {}, openFile() {}, toggleReaction() {}, reportError() {} }
      window.__mountBubbles({
        texts: [text], roster, selfId: 's1', actions, sessionId: 's1', turn: 3001, msgKey: 'code-key',
      }, { id: 'code-host', spacerHeight: 5000 })
      await window.__idle()
      const host = document.getElementById('code-host')
      const bubble = host.querySelector('.bt-bubble')
      return {
        lazy: !!bubble?.hasAttribute('data-bt-lazy'),
        height: bubble ? parseFloat(getComputedStyle(bubble).height) : 0,
        fallback: bubble?.querySelector('.bt-lazy-fallback')?.textContent ?? '',
      }
    })
    assert.equal(result.lazy, true, 'an offscreen folded code bubble stays lazy')
    assert.ok(result.height > 150, `the placeholder reserves the folded code preview height, got ${result.height}`)
    assert.ok(result.fallback.includes('CODE_HEAD_LINE_0'), `the lazy fallback includes the preview code, got ${JSON.stringify(result.fallback)}`)
    assert.deepEqual(pageErrors, [], 'folded code placeholder must not throw')
  } finally {
    await tab.close()
    await browser.close()
  }
})
