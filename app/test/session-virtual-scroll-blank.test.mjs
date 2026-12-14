import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build as viteBuild } from 'vite'
import baseConfig, { toVitePath } from '../vite.config.js'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const uiSrcDir = toVitePath(join(appDir, 'ui/src'))
const req = createRequire(join(appDir, 'package.json'))

const LONG_REPLY = [
  '卷二段级对齐 v1 跑出来了，但先说结论：这版是草稿，严格口径 75%，距 80% 验收线还差一步。',
  '',
  '做法是先跑句向量对齐，再把句对聚合回中文段落，得到「1 个中文段 → 0–k 个英文段」的单元。',
  '',
  '**覆盖**',
  '- 4,493 个单元；中文段 **4,493 / 4,561 (98.5%)**；英文段 **7,560 / 7,589 (99.6%)**。',
  '- 未对齐中文 **68 段**、英文 **29 段**，清单已单独出。',
  '',
  '**抽检 20 组**',
  '- 对 15 组、边界 2 组、错 3 组 → 严格 **75%**，边界算可用 **85%**。',
  '- 3 个错例都在场景切换处，说明跨场景段落聚合成整段容易偏移。',
  '',
  '**68 段未对齐**',
  '- 回22：22 段 (Ch15)',
  '- 回14：19 段 (Ch11) —— 含长段对话',
  '- 回26：19 段 (Ch17) —— 整场删并候选项',
  '- 其余 8 段分散在回12/16/18/20/23/27',
  '',
  '**已知问题**',
  '- 章界按 2 回/章切，边界段可能挤到邻章。',
  '- 35 个单元跨度偏大，已标 `suspect=true`。',
  '- 英文侧 29 段未覆盖，多为章首/节标题。',
  '',
  '**下一步**',
  '建议先抽 44 组金标覆盖随机、场景切换与长单元，再拆长单元并用回末锚点精修章界。',
  '',
  '文件：',
  '- 报告：`_corpus/report-v1.md`',
  '- 对齐：`_corpus/paragraph-align.json`',
  '- 未对齐：`_corpus/unaligned-zh.csv`',
].join('\n')

const PREV_REPLY = [
  '1. 典故删略：整段未译，检索关键词命中为 0。',
  '2. 回目联语：改用章首提要整体替换。',
  '3. 少量顺口溜与口水话在段内压缩。',
  '',
  '**边界：** 这份是章级长度比与抽样细读，要做逐段清单得先跑一轮可靠的段级对齐。',
].join('\n')

function buildTurnRecords({
  olderTurns = 20,
  toolCount = 120,
  toolName = 'bash',
  includeFinal = true,
  trailingToolCount = 0,
  withLeadingHandoff = false,
  withLeadingContextBeforeHandoff = false,
  includeVisibleBotTool = false,
  pauseBeforeFirstEmptyTool = false,
}) {
  const records = []
  let seq = 0
  let turn = 1
  let time = Date.now() - 7200_000
  const push = (type, data, dt = 5000) => records.push({ event: { seq: seq++, time: (time += dt), type, data } })
  if (withLeadingContextBeforeHandoff) {
    push('developer/message', { turn: 0, message: { source: { kind: 'developer' }, content: [{ type: 'text', text: 'system prompt' }] } })
  }
  if (withLeadingHandoff) {
    push('user/message', { turn: turn++, source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: '' }] })
  }
  for (let i = 0; i < olderTurns; i += 1) {
    const t = turn++
    push('turn/start', { turn: t })
    push('user/message', { turn: t, source: { kind: 'user' }, content: [{ type: 'text', text: `历史消息 ${i + 1}` }] })
    push('assistant/message', {
      turn: t,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: i === olderTurns - 1 ? PREV_REPLY : `历史回复 ${i + 1}\n\n${'这是一段较长的历史回复文本。'.repeat(12)}` }],
      },
    })
    push('turn/end', { turn: t, reason: { kind: 'completed' } })
  }
  const longTurn = turn++
  push('turn/start', { turn: longTurn })
  push('user/message', { turn: longTurn, source: { kind: 'user' }, content: [{ type: 'text', text: '那先做卷二的中英段级对齐。' }] })
  for (let j = 0; j < toolCount; j += 1) {
    const callId = `c-${j}`
    const stepDt = pauseBeforeFirstEmptyTool && j === 0 ? 35 * 60_000 : 5000
    push('assistant/message', {
      turn: longTurn,
      step: j + 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: toolName, arguments: { command: `echo ${j}` } }] },
    }, stepDt)
    push('tool/call', { turn: longTurn, step: j + 1, callId, name: toolName, arguments: { command: `echo ${j}` } })
    if (includeFinal || j < toolCount - 1) {
      push('tool/result', { turn: longTurn, step: j + 1, callId, message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] } })
    }
  }
  if (includeVisibleBotTool) {
    const callId = 'vis-msg-bot'
    push('assistant/message', {
      turn: longTurn,
      step: toolCount + 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'message_bot', arguments: { to: 'helper-bot', text: 'sync' } }] },
    })
    push('tool/call', { turn: longTurn, step: toolCount + 1, callId, name: 'message_bot', arguments: { to: 'helper-bot', text: 'sync' } })
    push('tool/result', { turn: longTurn, step: toolCount + 1, callId, message: { source: { callId }, content: [{ type: 'text', text: 'sent' }] } })
  }
  if (includeFinal) {
    const replyStep = toolCount + (includeVisibleBotTool ? 2 : 1)
    push('assistant/message', { turn: longTurn, step: replyStep, message: { role: 'assistant', content: [{ type: 'text', text: LONG_REPLY }] } })
    for (let k = 0; k < trailingToolCount; k += 1) {
      const callId = `tail-${k}`
      push('assistant/message', {
        turn: longTurn,
        step: replyStep + 1 + k,
        message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: { command: `echo tail ${k}` } }] },
      })
      push('tool/call', { turn: longTurn, step: replyStep + 1 + k, callId, name: 'bash', arguments: { command: `echo tail ${k}` } })
      push('tool/result', { turn: longTurn, step: replyStep + 1 + k, callId, message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] } })
    }
    push('turn/end', { turn: longTurn, reason: { kind: 'completed' } })
  }
  return records
}

function buildEarlierItems(count = 40) {
  return Array.from({ length: count }, (_, i) => ({
    kind: i % 2 === 0 ? 'user' : 'bot',
    seq: i + 1,
    time: Date.now() - 10800_000 + i * 60000,
    text: i % 2 === 0 ? `早前消息 ${i}` : `早前回复 ${i}\n\n${'这是一段早前会话中的较长文本。'.repeat(18)}`,
  }))
}

async function launchBrowserOrSkip(t) {
  const requireBrowser = process.env.DSB_REQUIRE_BROWSER === '1'
  let playwright
  try {
    playwright = req('playwright-core')
  } catch (err) {
    if (requireBrowser) throw err
    t.skip(`playwright-core unavailable: ${err.message}`)
    return null
  }
  try {
    return await playwright.chromium.launch({ headless: true })
  } catch (err) {
    if (requireBrowser) throw err
    t.skip(`Chromium binary unavailable: ${err.message}`)
    return null
  }
}

test('virtualized Bot DM transcript avoids blank gaps from empty tool vrows, EarlierParts offsets, trailing hidden rows, and leading part-start unmounts', async (t) => {
  const browser = await launchBrowserOrSkip(t)
  if (!browser) return

  let scratch = null
  try {
    scratch = mkdtempSync(join(tmpdir(), 'dsb-vscroll-test-'))
    const outDir = join(scratch, 'dist')
    const entryFile = join(scratch, 'entry.js')
    const htmlFile = join(scratch, 'index.html')
    symlinkSync(join(appDir, 'node_modules'), join(scratch, 'node_modules'), 'junction')

    writeFileSync(entryFile, `
      import { createElement as h } from 'react'
      import { createRoot } from 'react-dom/client'
      import { Transcript } from ${JSON.stringify(`${uiSrcDir}/chat-transcript.js`)}
      import ${JSON.stringify(`${uiSrcDir}/composer.css`)}
      import ${JSON.stringify(`${uiSrcDir}/app.css`)}
      import ${JSON.stringify(`${uiSrcDir}/composer-classic.css`)}
      import ${JSON.stringify(`${uiSrcDir}/message-parity.css`)}
      import 'virtual:ds-bot-eager.css'

      const root = createRoot(document.getElementById('root'))
      const scrollerRef = { current: null }
      const feed = { on: () => () => {} }
      let currentRoster = null
      let currentEarlier = []
      window.__earlierCalls = 0

      const hooks = {
        useRoster: pick => pick(currentRoster),
        useUi: pick => pick({ messageJump: null, reactions: {}, visits: {} }),
        useSessionStatus: pick => pick(new Map()),
      }

      window.fetch = async (url) => {
        const parsed = new URL(url, location.href)
        if (parsed.pathname.endsWith('/api/bot')) {
          return new Response(JSON.stringify({ ok: true, value: { items: [] } }), { headers: { 'Content-Type': 'application/json' } })
        }
        const id = parsed.searchParams.get('id')
        return new Response(new ReadableStream({
          start(controller) {
            if (window.__pendingRecords) {
              const records = window.__pendingRecords
              window.__pendingRecords = null
              const cursor = records.length ? records[records.length - 1].event.seq : -1
              const frame = { type: 'snapshot', header: { id }, records, cursor, hasMore: false }
              controller.enqueue(new TextEncoder().encode('event: frame\\ndata: ' + JSON.stringify(frame) + '\\n\\n'))
            }
          },
        }), { headers: { 'Content-Type': 'text/event-stream' } })
      }

      window.mountChat = ({ sessionId, records, botParts = [], earlierPages = [] }) => {
        currentEarlier = earlierPages
        window.__earlierCalls = 0
        const bot = { id: sessionId, sessionId, name: '语料总管', parts: botParts, avatar: { shape: 'whale', color: '#4d6bfe' } }
        const helper = { id: 'helper-bot', sessionId: 'helper-bot', name: '质检工程师', parts: [], avatar: { shape: 'whale', color: '#f59e0b' } }
        currentRoster = {
          bots: [bot, helper],
          byId: { [sessionId]: bot, 'helper-bot': helper },
          rooms: [],
          roomsById: {},
          prefs: { showThinking: false },
          exchangeTurns: {},
          closedCards: {},
          questions: {},
        }
        window.__pendingRecords = records
        const actions = {
          earlier: (botParts.length > 0 || earlierPages.length > 0) ? async (_sid, cursor) => {
            window.__earlierCalls += 1
            const idx = cursor?.part ?? 0
            return currentEarlier[idx] ?? { items: [], cursor: null, startedAt: Date.now() - 3600000 }
          } : undefined,
          openFile: () => {},
          revealFolder: () => {},
          openSession: () => {},
          openExchange: () => {},
          noteLive: () => {},
          noteTurnFacts: () => {},
          noteTurnTime: () => {},
          noteReplyArrival: () => {},
          noteEarlierMounted: () => {},
        }
        root.render(
          h('div', { className: 'dsb-frame', style: { gridTemplateColumns: '1fr' } },
            h('main', { className: 'dsb-main' },
              h('div', { className: 'dsb-head' },
                h('div', { className: 'bt-head' }, h('button', { className: 'bt-pill' }, '语料总管'))),
              h('div', { className: 'dsb-chat' },
                h(Transcript, {
                  sessionId,
                  activeSessionId: sessionId,
                  viewedSessionId: sessionId,
                  isRoom: false,
                  isAgent: false,
                  isClassic: false,
                  bot,
                  roster: currentRoster,
                  actions,
                  scrollerRef,
                  hooks,
                  feed,
                  pending: [],
                  transcriptPending: [],
                  name: '语料总管',
                }),
                h('div', { className: 'dsb-composer-root', style: { height: '64px' } }, 'composer'))))
        )
      }

      window.inspect = () => {
        const scroller = scrollerRef.current
        if (!scroller) return null
        const flow = scroller.querySelector('[data-bt-flow]')
        const sRect = scroller.getBoundingClientRect()
        const vrows = Array.from(flow?.querySelectorAll(':scope > .dsb-vrow') ?? [])
        const zeroFlexVrows = vrows.filter((el) => {
          const cs = getComputedStyle(el)
          return cs.display !== 'none' && Math.round(el.getBoundingClientRect().height) === 0
        }).length
        const bubbles = Array.from(flow?.querySelectorAll('.bt-bubble, .bt-ubody, .bt-ububble') ?? []).map((b) => {
          const r = b.getBoundingClientRect()
          return {
            top: Math.round(r.top - sRect.top),
            bot: Math.round(r.bottom - sRect.top),
            h: Math.round(r.height),
            cv: getComputedStyle(b).contentVisibility,
            txt: (b.textContent || '').trim().slice(0, 24),
          }
        })
        const visibleEvents = Array.from(flow?.querySelectorAll('.bt-event') ?? []).filter(
          el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0,
        ).length
        const visibleTimeSeps = Array.from(flow?.querySelectorAll('.bt-time-sep') ?? []).filter(
          el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0,
        ).length
        const earlier = flow?.querySelector(':scope > .bt-earlier')
        return {
          scrollTop: Math.round(scroller.scrollTop),
          scrollHeight: Math.round(scroller.scrollHeight),
          clientHeight: Math.round(scroller.clientHeight),
          virtual: scroller.hasAttribute('data-bt-virtual'),
          following: scroller.getAttribute('data-bt-following-tail'),
          reading: Boolean(document.querySelector('.bt-reading')),
          zeroFlexVrows,
          visibleEvents,
          visibleTimeSeps,
          earlierHeight: earlier ? Math.round(earlier.getBoundingClientRect().height) : 0,
          earlierBubbleCount: earlier ? earlier.querySelectorAll('.bt-bubble').length : 0,
          earlierCalls: window.__earlierCalls,
          bubbles,
        }
      }

      window.setScrollTop = (top) => {
        if (scrollerRef.current) scrollerRef.current.scrollTop = top
      }
    `)

    writeFileSync(htmlFile, `<!doctype html><html><head><meta charset="utf-8"><style>:root{--bt-main:#f5f7fa;--bt-pane:#f5f7fa;--bt-ink:#111;--bt-ink-2:#555;--bt-ink-3:#888;--bt-bubble:#eef2f8;--bt-user:#1e3a8a;--bt-user-ink:#fff;--bt-line:#e2e8f0;--bt-line-2:#cbd5e1;--bt-card:#fff;--bt-accent:#4d6bfe;--bt-glass-bg:rgba(255,255,255,.88);--bt-glass-rim:rgba(0,0,0,.08);--bt-glass-shadow:0 4px 16px rgba(0,0,0,.08);}</style></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>`)

    await viteBuild({
      ...baseConfig,
      root: scratch,
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true, rolldownOptions: { input: htmlFile } },
    })

    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } })
    const errors = []
    page.on('pageerror', err => errors.push(err))
    await page.route('http://vscroll.local/**', async (route) => {
      const p = new URL(route.request().url()).pathname
      const fp = join(outDir, p === '/' ? 'index.html' : p.slice(1))
      try {
        const buf = readFileSync(fp)
        const ct = fp.endsWith('.js') ? 'application/javascript' : fp.endsWith('.css') ? 'text/css' : 'text/html'
        await route.fulfill({ status: 200, contentType: ct, body: buf })
      } catch {
        await route.fulfill({ status: 404, body: 'not found' })
      }
    })

    const waitFrames = async (count = 3) => {
      await page.evaluate(n => new Promise((resolve) => {
        let left = n
        const step = () => {
          left -= 1
          if (left <= 0) resolve()
          else requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }), count)
    }

    const waitStableLayout = async () => {
      // Wait until consecutive rAF frames report identical scrollHeight and scrollTop.
      let prev = null
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await waitFrames(2)
        const cur = await page.evaluate(() => {
          const s = window.inspect()
          return s ? { st: s.scrollTop, sh: s.scrollHeight, eh: s.earlierHeight, v: s.virtual } : null
        })
        if (cur && prev && cur.st === prev.st && cur.sh === prev.sh && cur.eh === prev.eh && cur.v === prev.v) break
        prev = cur
      }
    }

    const mount = async (payload, readyPredicate) => {
      await page.goto('http://vscroll.local/')
      await page.evaluate(p => window.mountChat(p), payload)
      await page.waitForFunction(() => {
        const s = window.inspect()
        return Boolean(s && s.virtual && s.bubbles.length > 0)
      }, { timeout: 10_000 })
      if (readyPredicate) {
        await page.waitForFunction(readyPredicate, { timeout: 10_000 })
      }
      await waitStableLayout()
      if (errors.length > 0) throw errors[0]
      return page.evaluate(() => window.inspect())
    }

    const earlierPages = [{ items: buildEarlierItems(40), cursor: null, startedAt: Date.now() - 3600_000 }]

    await t.test('empty tool vrows collapse without flex gaps while keeping visible Bot tool events and time separators intact', async () => {
      const emptyRunning = await mount({
        sessionId: 'bot-empty-run',
        records: buildTurnRecords({ olderTurns: 20, toolCount: 120, toolName: 'read_group_chat', includeFinal: false }),
      })
      assert.equal(emptyRunning.zeroFlexVrows, 0, 'running empty tool vrows must collapse to display:none without 6px flex gaps')
      const userRun = emptyRunning.bubbles.find(b => b.txt.includes('那先做卷二的中英段级对齐'))
      assert.ok(userRun && userRun.bot > emptyRunning.clientHeight - 120, `user bubble should sit near the running tail without a blank void (bot=${userRun?.bot}, vh=${emptyRunning.clientHeight})`)

      const emptyDone = await mount({
        sessionId: 'bot-empty-done',
        records: buildTurnRecords({
          olderTurns: 20,
          toolCount: 120,
          toolName: 'read_group_chat',
          includeFinal: true,
          includeVisibleBotTool: true,
          pauseBeforeFirstEmptyTool: true,
        }),
      })
      assert.equal(emptyDone.zeroFlexVrows, 0, 'settled empty tool vrows must collapse to display:none')
      assert.ok(emptyDone.visibleEvents >= 1, 'non-empty Bot tool event (message_bot) must remain visible inside .dsb-vrow > .dsb-tool-wrap')
      assert.ok(emptyDone.visibleTimeSeps >= 1, 'time separator sibling next to an empty .dsb-tool-wrap must remain visible')
      const userDone = emptyDone.bubbles.find(b => b.txt.includes('那先做卷二的中英段级对齐'))
      const finalDone = emptyDone.bubbles.find(b => b.txt.includes('卷二段级对齐 v1'))
      assert.ok(userDone && finalDone)
      assert.ok(finalDone.top - userDone.bot < 200, `gap between user message and final reply must not accumulate empty tool gaps (got ${finalDone.top - userDone.bot}px)`)
    })

    await t.test('tall EarlierParts above a virtualized current part keeps rows mounted and scrollHeight steady on upward wheel', async () => {
      await mount({
        sessionId: 'bot-earlier',
        records: buildTurnRecords({ olderTurns: 20, toolCount: 120, toolName: 'bash', includeFinal: true }),
        botParts: ['old-part-1'],
        earlierPages,
      })
      // Scroll to top once so EarlierParts mounts & loads, then return to bottom to exercise loaded EarlierParts + virtualization.
      await page.evaluate(() => window.setScrollTop(0))
      await page.waitForFunction(() => (window.inspect()?.earlierBubbleCount ?? 0) > 0, { timeout: 10_000 })
      await page.evaluate(() => window.setScrollTop(1e9))
      await waitStableLayout()

      const withEarlier = await page.evaluate(() => window.inspect())
      assert.ok(withEarlier.earlierHeight > 2000, `EarlierParts should be mounted and tall (got ${withEarlier.earlierHeight}px)`)
      const initialHeight = withEarlier.scrollHeight
      await page.mouse.move(500, 400)
      for (let step = 1; step <= 8; step += 1) {
        const beforeTop = (await page.evaluate(() => window.inspect())).scrollTop
        await page.mouse.wheel(0, -45)
        await page.waitForFunction(prev => (window.inspect()?.scrollTop ?? prev) < prev, beforeTop, { timeout: 5000 })
        await waitFrames(3)
        const snap = await page.evaluate(() => window.inspect())
        assert.equal(snap.scrollHeight, initialHeight, `scrollHeight must stay steady on wheel up #${step} (no content-visibility collapse)`)
        assert.ok(snap.bubbles.find(b => b.txt.includes('典故删略')), `preceding reply must remain mounted on wheel up #${step}`)
        assert.ok(snap.bubbles.find(b => b.txt.includes('卷二段级对齐 v1')), `final reply must remain mounted on wheel up #${step}`)
      }
    })

    await t.test('tall EarlierParts plus trailing hidden rows keeps tall final reply and ReplyGuide mounted across follow break and rejoin', async () => {
      const withTrailing = await mount({
        sessionId: 'bot-trailing',
        records: buildTurnRecords({ olderTurns: 4, toolCount: 120, toolName: 'read_group_chat', includeFinal: true, trailingToolCount: 25 }),
        botParts: ['old-part-1'],
        earlierPages,
      }, () => {
        const s = window.inspect()
        return Boolean(s && s.earlierBubbleCount > 0 && s.reading)
      })
      assert.equal(withTrailing.zeroFlexVrows, 0)
      assert.equal(withTrailing.reading, true, 'ReplyGuide should be active for tall final reply')
      const initEnd = withTrailing.scrollHeight - withTrailing.clientHeight
      await page.mouse.move(500, 400)
      let sawReadingWhileUnfollowed = false
      for (let step = 1; step <= 5; step += 1) {
        const beforeTop = (await page.evaluate(() => window.inspect())).scrollTop
        await page.mouse.wheel(0, -45)
        await page.waitForFunction(prev => (window.inspect()?.scrollTop ?? prev) < prev, beforeTop, { timeout: 5000 })
        await waitFrames(3)
        const snap = await page.evaluate(() => window.inspect())
        assert.equal(snap.following, 'false', `follow should be broken on wheel up #${step}`)
        assert.equal(snap.scrollHeight - snap.clientHeight, initEnd, `scroll range must stay steady on wheel up #${step}`)
        const fin = snap.bubbles.find(b => b.txt.includes('卷二段级对齐 v1'))
        assert.ok(fin, `final reply must never unmount into blank void on wheel up #${step}`)
        assert.ok(fin.top < snap.clientHeight && fin.bot > 0, `final reply must stay intersecting viewport on wheel up #${step}`)
        if (fin.top < 40) {
          assert.equal(snap.reading, true, `ReplyGuide must stay active while reply top (${fin.top}px) is still above header on wheel up #${step}`)
          sawReadingWhileUnfollowed = true
        }
      }
      assert.equal(sawReadingWhileUnfollowed, true, 'expected ReplyGuide to stay active during at least one unfollowed upward wheel step')
      for (let step = 1; step <= 6; step += 1) {
        await page.mouse.wheel(0, 60)
        await waitFrames(2)
      }
      await page.waitForFunction(() => window.inspect()?.following === 'true', { timeout: 5000 })
      const backBottom = await page.evaluate(() => window.inspect())
      assert.ok(backBottom.bubbles.find(b => b.txt.includes('卷二段级对齐 v1')), 'final reply stays mounted upon returning to bottom')
    })

    await t.test('leading part-start preceded by hidden context is hoisted persistently across start > 0 scrolling', async () => {
      await mount({
        sessionId: 'bot-handoff',
        records: buildTurnRecords({
          olderTurns: 25,
          toolCount: 80,
          toolName: 'bash',
          includeFinal: true,
          withLeadingHandoff: true,
          withLeadingContextBeforeHandoff: true,
        }),
        earlierPages,
      })
      await page.evaluate(() => window.setScrollTop(0))
      await page.waitForFunction(() => (window.inspect()?.earlierBubbleCount ?? 0) > 0, { timeout: 10_000 })
      await waitStableLayout()
      const atTop = await page.evaluate(() => window.inspect())
      const loadedCalls = atTop.earlierCalls
      const loadedHeight = atTop.earlierHeight

      await page.evaluate(() => window.setScrollTop(1e9))
      await waitStableLayout()
      const backDown = await page.evaluate(() => window.inspect())
      assert.equal(backDown.earlierBubbleCount, atTop.earlierBubbleCount, 'EarlierParts pages must stay mounted when scrolling back down')
      assert.equal(backDown.earlierHeight, loadedHeight, 'EarlierParts height must not reset when scrolling back down')
      assert.equal(backDown.earlierCalls, loadedCalls, 'EarlierParts must not refetch after scrolling back down')
    })

    assert.equal(errors.length, 0, `unexpected page errors: ${errors.map(e => e.message).join('; ')}`)
    await page.close()
  } finally {
    await browser.close()
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
})
