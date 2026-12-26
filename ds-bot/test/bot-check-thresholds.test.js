import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeContext } from './fake-ctx.js'
import { calibratedRetainTokens } from '../src/host/cache-prefix.js'
import { install as installContextRuntime } from '../src/host/context-runtime.js'
import { DEFAULT_CHECK_RATIO, linesFor, midTurnSoftFor } from '../src/host/steward.js'

function makeRuntime({ global = {}, bots = {}, owners = {}, contextWindow = 1_000_000, defaultMaxTokens = 4_000 } = {}) {
  const ctx = fakeContext()
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow }, defaultMaxTokens }),
  }
  const rt = {
    ctx,
    config: global,
    state: { bots },
    botOf: id => bots[id],
    selfOf: sid => owners[sid],
  }
  const contextRuntime = installContextRuntime(rt)
  return { rt, contextRuntime }
}

const bot = (id, fields = {}) => ({ id, name: id, ...fields })
const session = (id) => ({ id, requestHeader: () => ({ config: { provider: 'test', model: 'm' } }) })

test('midTurnSoftFor lowers the soft line only when the token cap binds', () => {
  const lines = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 256_000, botOverride: true })
  assert.equal(lines.usable, 996_000)
  assert.equal(lines.hard, 946_200)
  assert.equal(lines.check, 256_000)
  assert.equal(midTurnSoftFor({ lines, checkRatio: 0.8, checkTokens: 256_000, botOverride: true }), 384_000)

  // A cap above the ratio-derived check line does not bind: the hard line stays the
  // mid-turn trigger, so a higher per-Bot cap can restore the uncapped behavior.
  const uncapped = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 900_000, botOverride: true })
  assert.equal(uncapped.check, 796_800)
  assert.equal(midTurnSoftFor({ lines: uncapped, checkRatio: 0.8, checkTokens: 900_000, botOverride: true }), 946_200)
  assert.equal(midTurnSoftFor({ lines: uncapped, checkRatio: 0.8, botOverride: true }), 946_200)
  // Global/inherited callers (no Bot override) keep the same binding rule here.
  const globalLines = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 256_000 })
  assert.equal(globalLines.check, 256_000)
  assert.equal(midTurnSoftFor({ lines: globalLines, checkRatio: 0.8, checkTokens: 256_000 }), 384_000)
})

test('midTurnSoftFor follows the smallest valid Bot cap and unfloored legacy global caps', () => {
  // Smallest valid Bot checkTokens binds strictly below the ratio line: check=32768, soft=49152.
  const smallest = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 32_768, botOverride: true })
  assert.equal(smallest.usable, 996_000)
  assert.equal(smallest.hard, 946_200)
  assert.equal(smallest.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: smallest, checkRatio: 0.8, checkTokens: 32_768, botOverride: true }), 49_152)

  // A Bot ratio below the smallest valid cap: without a Bot override the check line is
  // floor(usable * ratio) and the cap is not binding; with a Bot override the check is
  // floored at 32,768, which equals the cap, so the 1.5x soft line applies.
  const globalSmallRatio = linesFor({ window: 104_000, reserve: 4_000, checkRatio: 0.01, checkTokens: 32_768 })
  assert.equal(globalSmallRatio.usable, 100_000)
  assert.equal(globalSmallRatio.hard, 95_000)
  assert.equal(globalSmallRatio.check, 1_000)
  assert.equal(midTurnSoftFor({ lines: globalSmallRatio, checkRatio: 0.01, checkTokens: 32_768 }), 95_000)
  const botSmallRatio = linesFor({ window: 104_000, reserve: 4_000, checkRatio: 0.01, checkTokens: 32_768, botOverride: true })
  assert.equal(botSmallRatio.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: botSmallRatio, checkRatio: 0.01, checkTokens: 32_768, botOverride: true }), 49_152)

  // Legal legacy global caps below the Bot minimum bind at their own value (no floor):
  // check 1023 -> soft 1534, aligned with cap 1024 -> 1536.
  const legacyCap = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 1_023 })
  assert.equal(legacyCap.check, 1_023)
  assert.equal(midTurnSoftFor({ lines: legacyCap, checkRatio: 0.8, checkTokens: 1_023 }), 1_534)
  const aligned = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 1_024 })
  assert.equal(aligned.check, 1_024)
  assert.equal(midTurnSoftFor({ lines: aligned, checkRatio: 0.8, checkTokens: 1_024 }), 1_536)
})

test('global legacy small thresholds stay valid and unfloored while Bot tiny overrides fall back', async () => {
  const { contextRuntime: ratioRuntime } = makeRuntime({
    bots: { b1: bot('b1') }, owners: { s1: 'b1' }, global: { checkRatio: 0.005 },
  })
  assert.deepEqual(ratioRuntime.checkSettingsFor(session('s1')), { checkRatio: 0.005, checkTokens: undefined, botOverride: false })
  // usable 996,000 * 0.005 = 4,980 (no absolute floor without a Bot override).
  assert.equal((await ratioRuntime.linesForSession(session('s1'))).check, 4_980)

  const { contextRuntime: cappedRuntime } = makeRuntime({
    bots: { b1: bot('b1') }, owners: { s1: 'b1' }, global: { checkTokens: 500 },
  })
  assert.deepEqual(cappedRuntime.checkSettingsFor(session('s1')), { checkRatio: DEFAULT_CHECK_RATIO, checkTokens: 500, botOverride: false })
  const cappedLines = await cappedRuntime.linesForSession(session('s1'))
  assert.equal(cappedLines.check, 500)
  assert.equal(midTurnSoftFor({ lines: cappedLines, checkRatio: DEFAULT_CHECK_RATIO, checkTokens: 500 }), 750)
})

test('a Bot-level override floors the effective check line even on small windows/ratios; global/inherited stays unfloored', async () => {
  const { contextRuntime } = makeRuntime({
    contextWindow: 128_000,
    defaultMaxTokens: 4_000,
    bots: {
      tinyRatio: bot('tinyRatio', { checkRatio: 0.01 }),
      capOnly: bot('capOnly', { checkTokens: 32_768 }),
      plain: bot('plain'),
    },
    owners: { s1: 'tinyRatio', s2: 'capOnly', s3: 'plain' },
    global: { checkRatio: 0.8 },
  })

  // Margo example: Bot checkRatio 0.01 on a 128k window (usable 124,000, hard 117,800).
  const s1 = contextRuntime.checkSettingsFor(session('s1'))
  assert.deepEqual(s1, { checkRatio: 0.01, checkTokens: undefined, botOverride: true })
  const lines1 = await contextRuntime.linesForSession(session('s1'))
  assert.equal(lines1.usable, 124_000)
  assert.equal(lines1.hard, 117_800)
  assert.equal(lines1.check, 32_768, 'Bot override floor = min(hard, 32,768)')
  assert.equal(midTurnSoftFor({ lines: lines1, ...s1 }), 117_800, 'no cap → hard is the mid-turn trigger')
  // calibratedRetainTokens consumes the floored check line, so the retained tail
  // stays within the floored check budget instead of shrinking to ~434 tokens.
  assert.equal(calibratedRetainTokens({ usable: lines1.usable, check: lines1.check }), Math.floor(32_768 * 0.35))

  // Bot only sets checkTokens=32,768 with the default ratio 0.8: check=32,768, soft=49,152.
  const s2 = contextRuntime.checkSettingsFor(session('s2'))
  assert.deepEqual(s2, { checkRatio: 0.8, checkTokens: 32_768, botOverride: true })
  const lines2 = await contextRuntime.linesForSession(session('s2'))
  assert.equal(lines2.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: lines2, ...s2 }), 49_152)

  // No Bot override (plain inherits global ratio 0.8): no floor; 0.8 * 124,000 = 99,200.
  const s3 = contextRuntime.checkSettingsFor(session('s3'))
  assert.deepEqual(s3, { checkRatio: 0.8, checkTokens: undefined, botOverride: false })
  assert.equal((await contextRuntime.linesForSession(session('s3'))).check, 99_200)

  // No Bot override + legacy global tiny ratio 0.01 on 128k: stays unfloored at 1,240.
  const { contextRuntime: globalSmall } = makeRuntime({
    contextWindow: 128_000, defaultMaxTokens: 4_000,
    bots: { plain: bot('plain') }, owners: { s1: 'plain' }, global: { checkRatio: 0.01 },
  })
  assert.deepEqual(globalSmall.checkSettingsFor(session('s1')), { checkRatio: 0.01, checkTokens: undefined, botOverride: false })
  const globalLines = await globalSmall.linesForSession(session('s1'))
  assert.equal(globalLines.check, 1_240)
  assert.equal(midTurnSoftFor({ lines: globalLines, checkRatio: 0.01, botOverride: false }), 117_800)

  // Bot ratio override 0.01 + inherited below-floor legacy global cap 500: the floor
  // lifts the effective check line and the legacy cap binds at the floored line.
  const { contextRuntime: inheritedCap } = makeRuntime({
    contextWindow: 128_000, defaultMaxTokens: 4_000,
    bots: { tiny: bot('tiny', { checkRatio: 0.01 }) }, owners: { s1: 'tiny' }, global: { checkTokens: 500 },
  })
  const settingsCap = inheritedCap.checkSettingsFor(session('s1'))
  assert.deepEqual(settingsCap, { checkRatio: 0.01, checkTokens: 500, botOverride: true })
  const capLines = await inheritedCap.linesForSession(session('s1'))
  assert.equal(capLines.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: capLines, ...settingsCap }), 49_152)
})

test('Bot-level checkTokens caps the check line and binding soft line per Bot without loosening the minimum', async () => {
  const { contextRuntime } = makeRuntime({
    bots: { b1: bot('b1', { checkTokens: 32_768 }), b2: bot('b2', { checkTokens: 900_000 }) },
    owners: { s1: 'b1', s2: 'b2' },
    global: { checkRatio: 0.8 },
  })
  const s1 = contextRuntime.checkSettingsFor(session('s1'))
  assert.deepEqual(s1, { checkRatio: 0.8, checkTokens: 32_768, botOverride: true })
  const lines1 = await contextRuntime.linesForSession(session('s1'))
  assert.equal(lines1.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: lines1, ...s1 }), 49_152)

  const s2 = contextRuntime.checkSettingsFor(session('s2'))
  assert.deepEqual(s2, { checkRatio: 0.8, checkTokens: 900_000, botOverride: true })
  const lines2 = await contextRuntime.linesForSession(session('s2'))
  assert.equal(lines2.check, 796_800)
  assert.equal(midTurnSoftFor({ lines: lines2, ...s2 }), 946_200)
})

test('checkSettingsFor resolves Bot overrides field by field above global config and defaults', async () => {
  const bots = {
    b1: bot('b1', { checkTokens: 256_000 }),
    b2: bot('b2'),
    b3: bot('b3', { checkRatio: 0.25 }),
    b4: bot('b4', { checkTokens: 600_000 }),
    b5: bot('b5'),
    b6: bot('b6', { checkTokens: -1, checkRatio: 2 }),
    b7: bot('b7', { checkTokens: 1, checkRatio: 0.000001 }),
  }
  const owners = { s1: 'b1', s2: 'b2', s3: 'b3', s4: 'b4', s5: 'b5', s6: 'b6', s7: 'b7' }
  const { contextRuntime } = makeRuntime({
    bots,
    owners,
    global: { checkRatio: 0.5, checkTokens: 400_000 },
  })

  // Bot checkTokens overrides the global ratio-derived check line (lower or higher).
  const b1 = contextRuntime.checkSettingsFor(session('s1'))
  assert.deepEqual(b1, { checkRatio: 0.5, checkTokens: 256_000, botOverride: true })
  const lines1 = await contextRuntime.linesForSession(session('s1'))
  assert.equal(lines1.usable, 996_000)
  assert.equal(lines1.hard, 946_200)
  assert.equal(lines1.check, 256_000)
  assert.equal(midTurnSoftFor({ lines: lines1, ...b1 }), 384_000)

  // No Bot override inherits the global ratio and token cap (and has no floor).
  const b2 = contextRuntime.checkSettingsFor(session('s2'))
  assert.deepEqual(b2, { checkRatio: 0.5, checkTokens: 400_000, botOverride: false })
  assert.equal((await contextRuntime.linesForSession(session('s2'))).check, 400_000)

  // Bot checkRatio overrides the global ratio; the global token cap still applies if binding.
  const b3 = contextRuntime.checkSettingsFor(session('s3'))
  assert.deepEqual(b3, { checkRatio: 0.25, checkTokens: 400_000, botOverride: true })
  assert.equal((await contextRuntime.linesForSession(session('s3'))).check, 249_000)

  // A Bot token cap above the global cap wins (can effectively disable a low global cap
  // by choosing a value at/above the ratio-derived line).
  const b4 = contextRuntime.checkSettingsFor(session('s4'))
  assert.deepEqual(b4, { checkRatio: 0.5, checkTokens: 600_000, botOverride: true })
  assert.equal((await contextRuntime.linesForSession(session('s4'))).check, 498_000)

  // No override keeps the global cap.
  assert.equal((await contextRuntime.linesForSession(session('s5'))).check, 400_000)
  assert.equal(contextRuntime.checkSettingsFor(session('s5')).botOverride, false)

  // Malformed legacy values are ignored rather than applied.
  assert.deepEqual(contextRuntime.checkSettingsFor(session('s6')), { checkRatio: 0.5, checkTokens: 400_000, botOverride: false })
  // Degenerate tiny values are also ignored and inherit the global settings.
  assert.deepEqual(contextRuntime.checkSettingsFor(session('s7')), { checkRatio: 0.5, checkTokens: 400_000, botOverride: false })
  assert.equal((await contextRuntime.linesForSession(session('s7'))).check, 400_000)

  // A session with no Bot owner (e.g. the group orchestrator session) uses the global config.
  const group = { id: 'room-session', requestHeader: () => ({ config: { provider: 'test', model: 'm' } }) }
  assert.deepEqual(contextRuntime.checkSettingsFor(group), { checkRatio: 0.5, checkTokens: 400_000, botOverride: false })
  assert.equal((await contextRuntime.linesForSession(group)).check, 400_000)
})

test('linesForSession defaults to ratio 0.8 and no token cap when neither Bot nor global sets them', async () => {
  const { contextRuntime } = makeRuntime({ bots: { b1: bot('b1') }, owners: { s1: 'b1' } })
  const settings = contextRuntime.checkSettingsFor(session('s1'))
  assert.deepEqual(settings, { checkRatio: DEFAULT_CHECK_RATIO, checkTokens: undefined, botOverride: false })
  const lines = await contextRuntime.linesForSession(session('s1'))
  assert.equal(lines.check, Math.floor(996_000 * 0.8))
  assert.equal(lines.check, 796_800)

  // Explicit caller fallbacks still work when the Bot has no override (used by tests/embedders);
  // they are not a Bot-level override and therefore do not floor the check line.
  const explicit = contextRuntime.checkSettingsFor(session('s1'), { checkRatio: 0.2, checkTokens: 50_000 })
  assert.deepEqual(explicit, { checkRatio: 0.2, checkTokens: 50_000, botOverride: false })
})
