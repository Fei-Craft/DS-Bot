import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { isAppStateActive, startChainedPoll } from './polling.ts'

function createFakeTimers() {
  let nextId = 1
  const pending = new Map<number, { fn: () => void; ms: number }>()
  return {
    pending,
    setTimeoutFn: ((fn: () => void, ms?: number) => {
      const id = nextId++
      pending.set(id, { fn, ms: ms ?? 0 })
      return id as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout,
    clearTimeoutFn: ((id: ReturnType<typeof setTimeout>) => {
      pending.delete(id as unknown as number)
    }) as typeof clearTimeout,
    fireNext() {
      const first = pending.entries().next()
      assert.equal(first.done, false, 'expected a scheduled timeout')
      const [id, entry] = first.value
      pending.delete(id)
      entry.fn()
      return entry.ms
    },
  }
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

test('isAppStateActive treats only active (and unset web/initial state) as active', () => {
  assert.equal(isAppStateActive('active'), true)
  assert.equal(isAppStateActive(undefined), true)
  assert.equal(isAppStateActive(null), true)
  assert.equal(isAppStateActive('background'), false)
  assert.equal(isAppStateActive('inactive'), false)
  assert.equal(isAppStateActive('unknown'), false)
})

test('startChainedPoll waits for each async run to settle before scheduling the next interval (no overlap)', async () => {
  const timers = createFakeTimers()
  let active = 0
  let maxConcurrent = 0
  const resolvers: (() => void)[] = []

  const poller = startChainedPoll({
    intervalMs: 2000,
    immediate: true,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    task: async () => {
      active += 1
      maxConcurrent = Math.max(maxConcurrent, active)
      await new Promise<void>(resolve => { resolvers.push(resolve) })
      active -= 1
    },
  })

  // First run starts immediately; no timer is scheduled while it is still in flight.
  assert.equal(resolvers.length, 1)
  assert.equal(timers.pending.size, 0)

  // Resolving the first run schedules the next run 2000 ms later.
  resolvers.shift()!()
  await flushMicrotasks()
  assert.equal(timers.pending.size, 1)

  // Firing that timer starts the second run with no overlap.
  assert.equal(timers.fireNext(), 2000)
  assert.equal(resolvers.length, 1)
  assert.equal(timers.pending.size, 0)
  assert.equal(maxConcurrent, 1)

  poller.stop()
  resolvers.shift()!()
  await flushMicrotasks()
  assert.equal(timers.pending.size, 0, 'stop() must prevent scheduling a timer after an in-flight run finishes')
})

test('startChainedPoll coalesces trigger() calls while in flight into at most one immediate follow-up', async () => {
  const timers = createFakeTimers()
  const resolvers: (() => void)[] = []
  let runs = 0

  const poller = startChainedPoll({
    intervalMs: 1500,
    immediate: false,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    task: async () => {
      runs += 1
      await new Promise<void>(resolve => { resolvers.push(resolve) })
    },
  })

  // immediate: false waits for the first interval unless triggered.
  assert.equal(runs, 0)
  assert.equal(timers.pending.size, 1)

  // Triggering cancels the pending timer and starts immediately.
  poller.trigger()
  assert.equal(runs, 1)
  assert.equal(timers.pending.size, 0)

  // Multiple triggers while in flight coalesce into ONE follow-up run.
  poller.trigger()
  poller.trigger()
  poller.trigger()
  assert.equal(runs, 1)

  resolvers.shift()!()
  await flushMicrotasks()
  assert.equal(runs, 2)
  assert.equal(timers.pending.size, 0)

  resolvers.shift()!()
  await flushMicrotasks()
  assert.equal(runs, 2)
  assert.equal(timers.pending.size, 1)

  // Stopping while in flight cancels any queued follow-up too.
  poller.trigger()
  assert.equal(runs, 3)
  poller.trigger()
  poller.stop()
  resolvers.shift()!()
  await flushMicrotasks()
  assert.equal(runs, 3)
  assert.equal(timers.pending.size, 0)
})

test('startChainedPoll keeps polling across transient task rejections', async () => {
  const timers = createFakeTimers()
  let runs = 0
  const poller = startChainedPoll({
    intervalMs: 15_000,
    immediate: true,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    task: async () => {
      runs += 1
      if (runs === 1) throw new Error('network blip')
    },
  })

  await flushMicrotasks()
  assert.equal(runs, 1)
  assert.equal(timers.pending.size, 1)
  assert.equal(timers.fireNext(), 15_000)
  await flushMicrotasks()
  assert.equal(runs, 2)
  poller.stop()
  assert.equal(timers.pending.size, 0)
})

test('Chat, Side, BotBrowser, and NeedsYou wire foreground-active gating and zero-alloc keepSame', () => {
  const chatSrc = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
  const sideSrc = readFileSync(new URL('../side.tsx', import.meta.url), 'utf8')
  const manageSrc = readFileSync(new URL('../manage.tsx', import.meta.url), 'utf8')
  const needsSrc = readFileSync(new URL('../NeedsYou.tsx', import.meta.url), 'utf8')

  // Chat.tsx: zero-alloc keepSame from rows.ts, toggles cleared on chatKey, foreground-gated chained poll.
  assert.match(chatSrc, /import \{[^}]*\bkeepSame\b[^}]*\} from '\.\/chat\/rows\.ts'/)
  assert.doesNotMatch(chatSrc, /JSON\.stringify\(old\)\s*===\s*JSON\.stringify\(item\)/)
  assert.match(chatSrc, /toggles\.current\.clear\(\)/)
  assert.match(chatSrc, /const foregroundActive = isFocused && appActive/)
  assert.match(chatSrc, /if \(!foregroundActive\) return[\s\S]*?startChainedPoll\(/)

  // side.tsx: foreground-active gated chained poll without setInterval.
  assert.match(sideSrc, /useForegroundActive\(\)/)
  assert.match(sideSrc, /startChainedPoll\(/)
  assert.doesNotMatch(sideSrc, /setInterval\(/)

  // manage.tsx (BotBrowser): foreground-active gated chained poll without setInterval.
  const botBrowser = manageSrc.slice(manageSrc.indexOf('export function BotBrowser('))
  assert.match(botBrowser, /useForegroundActive\(\)/)
  assert.match(botBrowser, /startChainedPoll\(/)
  assert.doesNotMatch(botBrowser, /setInterval\(/)

  // NeedsYou.tsx (useClock): foreground-active gated clock interval.
  const useClock = needsSrc.slice(needsSrc.indexOf('function useClock('), needsSrc.indexOf('function hasOwnAction('))
  assert.match(useClock, /useForegroundActive\(\)/)
  assert.match(useClock, /if \(!active \|\| !hasAny\) return undefined/)
})
