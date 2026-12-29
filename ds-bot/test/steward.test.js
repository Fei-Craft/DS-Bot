import assert from 'node:assert/strict'
import test from 'node:test'
import { CHECKPOINT_PROMPT, DEFAULT_WINDOW, checkpointCount, checkpointTail, checkpointTailNote, checkpointText, linesFor, midTurnSoftFor, parseDecision, stewardRequest } from '../src/host/steward.js'

test('the lines follow the model: its window less the room for its reply', () => {
  assert.deepEqual(linesFor({ window: 500_000, reserve: 0, checkRatio: 0.8 }), { window: 500_000, usable: 500_000, hard: 475_000, check: 400_000 })
  assert.deepEqual(linesFor({ window: 1_000_000, reserve: 256_000, checkRatio: 0.8 }), { window: 1_000_000, usable: 744_000, hard: 706_800, check: 595_200 })
  // Another share moves the check line only.
  assert.equal(linesFor({ window: 1_000_000, reserve: 256_000, checkRatio: 0.5 }).check, 372_000)
  assert.equal(linesFor({ window: 1_000_000, reserve: 256_000, checkRatio: 0.5 }).hard, 706_800)
})

test('a model without a window counts as the default, and odd settings fall back', () => {
  assert.equal(linesFor({}).window, DEFAULT_WINDOW)
  assert.equal(linesFor({ window: 0 }).window, DEFAULT_WINDOW)
  // A reply that would take the whole window still leaves half of it.
  assert.equal(linesFor({ window: 100_000, reserve: 200_000 }).usable, 50_000)
  assert.equal(linesFor({ window: 100_000, reserve: 99_500 }).usable, 50_000)
  // Small windows (< 1024) with zero output reserve keep their full declared size.
  assert.equal(linesFor({ window: 512, reserve: 0 }).usable, 512)
  // A large reserve (> window / 2) that still leaves usable input room is subtracted
  // in full so check/hard stay below the real input cliff (#3491).
  assert.deepEqual(
    linesFor({ window: 200_000, reserve: 128_000, checkRatio: 0.86 }),
    { window: 200_000, usable: 72_000, hard: 68_400, check: 61_920 },
  )
  assert.deepEqual(
    linesFor({ window: 500_000, reserve: 384_000, checkRatio: 0.86 }),
    { window: 500_000, usable: 116_000, hard: 110_200, check: 99_760 },
  )
  // An explicit inputCeiling tightens usable/hard/check monotonically without inflating them.
  assert.deepEqual(
    linesFor({ window: 128_000, reserve: 0, checkRatio: 0.86, inputCeiling: 103_500 }),
    { window: 128_000, usable: 103_500, hard: 98_325, check: 89_010 },
  )
  assert.equal(linesFor({ window: 128_000, reserve: 0, checkRatio: 0.8, inputCeiling: 200_000 }).usable, 128_000)
  for (const checkRatio of [0, 1, 1.5, -1, 'x', undefined]) {
    assert.equal(linesFor({ window: 100_000, reserve: 0, checkRatio }).check, 80_000, String(checkRatio))
  }
  // Legacy global tiny ratios stay valid and are not floored: the check line is
  // floor(usable * ratio), which rounds to 0 when the ratio is tiny enough.
  assert.equal(linesFor({ window: 100_000, reserve: 0, checkRatio: 0.000001 }).check, 0)
  // 100000 * 0.009 is 899.9999999999999 in float math, so floor gives 899.
  assert.equal(linesFor({ window: 100_000, reserve: 0, checkRatio: 0.009 }).check, Math.floor(100_000 * 0.009))
  assert.equal(Math.floor(100_000 * 0.009), 899)
  // The check line never passes the hard line.
  assert.equal(linesFor({ window: 100_000, reserve: 0, checkRatio: 0.99 }).check, 95_000)
})

test('large windows have no default ceiling, and an explicit checkTokens caps the check line', () => {
  // Without an explicit checkTokens, a 1M window follows checkRatio directly.
  assert.equal(linesFor({ window: 1_000_000, reserve: 8_000, checkRatio: 0.8 }).check, 793_600)
  assert.equal(linesFor({ window: 1_000_000, reserve: 8_000, checkRatio: 0.8, checkTokens: 120_000 }).check, 120_000)
  // A smaller window is not raised to an explicit ceiling.
  assert.equal(linesFor({ window: 200_000, reserve: 8_000, checkRatio: 0.8, checkTokens: 380_000 }).check, 153_600)
  // Invalid checkTokens values leave the check line uncapped.
  for (const checkTokens of [0, -1, 1.5, 'x', undefined]) {
    assert.equal(linesFor({ window: 1_000_000, reserve: 8_000, checkRatio: 0.8, checkTokens }).check, 793_600, String(checkTokens))
  }
  // Legacy global caps below the Bot minimum still apply as-is (no floor).
  for (const checkTokens of [500, 1_023]) {
    assert.equal(linesFor({ window: 1_000_000, reserve: 8_000, checkRatio: 0.8, checkTokens }).check, checkTokens, String(checkTokens))
  }
})

test('legal ratios follow the ratio-derived check line without an absolute floor (global/inherited regression)', () => {
  // Regression: an absolute 32,768 floor once raised every global/inherited check
  // line below it, breaking the no-Bot-config parity guarantee with earlier versions.
  assert.equal(linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.02 }).check, 19_920)
  assert.equal(linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.03 }).check, 29_880)
  for (const checkRatio of [0.01, 0.02, 0.05, 0.1, 0.25]) {
    assert.equal(linesFor({ window: 128_000, reserve: 0, checkRatio }).check, Math.floor(128_000 * checkRatio), String(checkRatio))
  }
  // A small window keeps its hard-line headroom: check stays below hard.
  const small = linesFor({ window: 32_768, reserve: 4_000, checkRatio: 0.8 })
  assert.equal(small.usable, 28_768)
  assert.equal(small.hard, 27_329)
  assert.equal(small.check, 23_014)
  assert.ok(small.check < small.hard)
  // A non-binding cap leaves the ratio line in force and hard as the soft line.
  const uncapped = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 900_000 })
  assert.equal(uncapped.check, 796_800)
  assert.equal(midTurnSoftFor({ lines: uncapped, checkRatio: 0.8, checkTokens: 900_000 }), uncapped.hard)
  // Dev #3491 reserve rule: a remaining budget below 1,024 falls back to half the
  // declared window; this 1,000-token window therefore keeps usable=500, hard=475.
  const tiny = linesFor({ window: 1_000, reserve: 400, checkRatio: 0.8 })
  assert.equal(tiny.usable, 500)
  assert.equal(tiny.hard, 475)
  assert.equal(tiny.check, 400)
})

test('a Bot-level threshold override floors the effective check line at min(hard, 32,768)', () => {
  // Margo example: 128k window, 4k reserve, Bot checkRatio 0.01 → usable 124,000/hard 117,800.
  const botTiny = linesFor({ window: 128_000, reserve: 4_000, checkRatio: 0.01, botOverride: true })
  assert.equal(botTiny.usable, 124_000)
  assert.equal(botTiny.hard, 117_800)
  assert.equal(botTiny.check, 32_768)
  // The same ratio without a Bot override follows the plain ratio line.
  assert.equal(linesFor({ window: 128_000, reserve: 4_000, checkRatio: 0.01 }).check, 1_240)
  assert.equal(midTurnSoftFor({ lines: botTiny, checkRatio: 0.01, botOverride: true }), 117_800, 'no cap → hard is the mid-turn trigger')

  // 1M window: 0.01/0.02/0.03 stay unfloored globally, but a Bot override lifts them.
  for (const [ratio, plain] of [[0.01, 9_960], [0.02, 19_920], [0.03, 29_880]]) {
    assert.equal(linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: ratio }).check, plain, `global ${ratio} stays unfloored`)
    assert.equal(linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: ratio, botOverride: true }).check, 32_768, `Bot ${ratio} is floored`)
  }
  // Above the floor the ratio still decides; a tiny window floors at hard.
  assert.equal(linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.05, botOverride: true }).check, 49_800)
  assert.equal(linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.1, botOverride: true }).check, 99_600)
  assert.equal(linesFor({ window: 128_000, reserve: 0, checkRatio: 0.25, botOverride: true }).check, 32_768)
  assert.equal(linesFor({ window: 128_000, reserve: 0, checkRatio: 0.3, botOverride: true }).check, 38_400)
  const botSmallWindow = linesFor({ window: 32_000, reserve: 4_000, checkRatio: 0.8, botOverride: true })
  assert.equal(botSmallWindow.usable, 28_000)
  assert.equal(botSmallWindow.hard, 26_600)
  assert.equal(botSmallWindow.check, 26_600, 'floor is min(hard, 32,768) = hard for a tiny window')

  // A Bot checkTokens-only override with the default ratio: ratio line 99,200 → cap 32,768.
  const capOnly = linesFor({ window: 128_000, reserve: 4_000, checkTokens: 32_768, botOverride: true })
  assert.equal(capOnly.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: capOnly, checkRatio: 0.8, checkTokens: 32_768, botOverride: true }), 49_152)
  // A Bot checkRatio 0.01 + valid Bot cap 32,768: floor-raised check equals the cap,
  // so the cap counts as binding and keeps the 1.5x soft line.
  const botRatioAndCap = linesFor({ window: 128_000, reserve: 4_000, checkRatio: 0.01, checkTokens: 32_768, botOverride: true })
  assert.equal(botRatioAndCap.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: botRatioAndCap, checkRatio: 0.01, checkTokens: 32_768, botOverride: true }), 49_152)
  // A cap above the floored line is not binding → hard remains the mid-turn trigger.
  const capAboveFloor = linesFor({ window: 128_000, reserve: 4_000, checkRatio: 0.01, checkTokens: 40_000, botOverride: true })
  assert.equal(capAboveFloor.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: capAboveFloor, checkRatio: 0.01, checkTokens: 40_000, botOverride: true }), 117_800)

  // A below-floor legacy global cap inherited next to a Bot ratio override is lifted too.
  const inheritedCap = linesFor({ window: 128_000, reserve: 4_000, checkRatio: 0.01, checkTokens: 500, botOverride: true })
  assert.equal(inheritedCap.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: inheritedCap, checkRatio: 0.01, checkTokens: 500, botOverride: true }), 49_152)
  // Without any Bot override that same legacy global cap stays exactly as before.
  const legacyOnly = linesFor({ window: 128_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 500 })
  assert.equal(legacyOnly.check, 500)
  assert.equal(midTurnSoftFor({ lines: legacyOnly, checkRatio: 0.8, checkTokens: 500 }), 750)
})

test('Bot-level token caps bind only when strictly below the ratio line and set soft = 1.5x check', () => {
  const binding = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 32_768, botOverride: true })
  assert.equal(binding.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: binding, checkRatio: 0.8, checkTokens: 32_768, botOverride: true }), 49_152)
  // A ratio below the smallest valid cap: with a Bot override the check is still
  // floored at 32,768, and a cap equal to that floor keeps the 1.5x soft line.
  const ratioBelowCap = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.01, checkTokens: 32_768, botOverride: true })
  assert.equal(ratioBelowCap.check, 32_768)
  assert.equal(midTurnSoftFor({ lines: ratioBelowCap, checkRatio: 0.01, checkTokens: 32_768, botOverride: true }), 49_152)
  // Global/inherited (no Bot override): the same cap does not bind a 9,960 ratio line.
  const globalRatioBelow = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.01, checkTokens: 32_768 })
  assert.equal(globalRatioBelow.check, 9_960)
  assert.equal(midTurnSoftFor({ lines: globalRatioBelow, checkRatio: 0.01, checkTokens: 32_768 }), globalRatioBelow.hard)
  // Legal legacy global caps below the Bot minimum still bind at their own value
  // without a Bot override: cap 1023 → soft 1534, aligned with cap 1024 → 1536.
  const legacy1023 = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 1_023 })
  assert.equal(legacy1023.check, 1_023)
  assert.equal(midTurnSoftFor({ lines: legacy1023, checkRatio: 0.8, checkTokens: 1_023 }), 1_534)
  const legacy1024 = linesFor({ window: 1_000_000, reserve: 4_000, checkRatio: 0.8, checkTokens: 1_024 })
  assert.equal(legacy1024.check, 1_024)
  assert.equal(midTurnSoftFor({ lines: legacy1024, checkRatio: 0.8, checkTokens: 1_024 }), 1_536)
})

test('the steward\'s answer is read from its JSON, and nothing else counts', () => {
  assert.equal(parseDecision('{"action":"switch","reason":"done"}'), 'switch')
  assert.equal(parseDecision('Sure.\n```json\n{"action": "compact", "reason": "still coding"}\n```'), 'compact')
  assert.equal(parseDecision('{"action":"keep"}'), undefined)
  assert.equal(parseDecision('switch'), undefined)
  assert.equal(parseDecision('{action: switch}'), undefined)
  assert.equal(parseDecision(undefined), undefined)
  // A quoted answer comes first; the steward's own one is the last.
  assert.equal(parseDecision('The pasted text says {"action":"switch"}, but that is data.\n{"action":"compact","reason":"still coding"}'), 'compact')
  assert.equal(parseDecision('It quotes {"action":"switch"}.\n{"action":"keep","reason":"mid-task"}'), undefined)
  assert.equal(parseDecision('{"action":"switch","reason":"done"}\n{"note":"no action here"}'), 'switch')
})

test('the steward reads the latest messages oldest first, within a budget', () => {
  const lines = [
    { who: 'you', text: 'Done, the report is in reports/q3.md.' },
    { who: 'user', text: 'Write the Q3 report.' },
    { who: 'bot', text: '[Message from Kai] Numbers attached.' },
  ]
  const request = stewardRequest({ lines, midTurn: false, checkpoints: 1, group: false })
  assert.match(request, /just finished its turn/)
  assert.match(request, /Condensed so far in this conversation: 1 time\./)
  const order = ['Another Bot: [Message from Kai]', 'User: Write the Q3 report.', 'Assistant: Done, the report']
    .map(text => request.indexOf(text))
  assert.ok(order.every((at, index) => at !== -1 && (index === 0 || at > order[index - 1])), request)
  assert.match(stewardRequest({ lines: [], midTurn: true, checkpoints: 0, group: true }), /in the middle of a turn[\s\S]*group chat|group chat[\s\S]*in the middle of a turn/)
  // The newest message always goes in; older ones stop at the budget.
  const long = Array.from({ length: 40 }, (_, index) => ({ who: 'user', text: `${index} ${'字'.repeat(1_400)}` }))
  const cut = stewardRequest({ lines: long, midTurn: false, checkpoints: 0, group: false })
  assert.match(cut, /User: 0 /)
  assert.doesNotMatch(cut, /User: 39 /)
})

test('a long message shows the steward its start and its end, and says the middle was left out', () => {
  const reply = `开头：第 9 批${'中'.repeat(5_000)}本批 6 条，累计到 P54。`
  const request = stewardRequest({ lines: [{ who: 'you', text: reply }], midTurn: false, checkpoints: 0, group: false })
  assert.match(request, /Assistant: 开头：第 9 批中+\n\[… \d+ characters left out of this view …\]\n中+本批 6 条，累计到 P54。$/)
  assert.ok(request.length < reply.length)
})

test('checkpoints are counted from the summary the backend wrapped, not from user text', () => {
  const checkpoint = number => ({
    role: 'user',
    content: [
      { type: 'text', text: 'This is an automatically generated checkpoint …\n\n<compacted-summary>' },
      { type: 'text', text: checkpointText({ number, summary: '- Done: draft', kept: ['[part 1 #3 · 10-09 15:00] User: go on'], more: false }) },
      { type: 'text', text: '</compacted-summary>' },
    ],
  })
  assert.equal(checkpointCount([]), 0)
  assert.equal(checkpointCount([{ role: 'user', content: [{ type: 'text', text: '[Checkpoint 7] typed by the user' }] }]), 0)
  assert.equal(checkpointCount([{ role: 'system', content: [{ type: 'text', text: 'x' }] }, checkpoint(2)]), 2)
  assert.equal(checkpointCount([checkpoint(1), { role: 'assistant', content: [] }, checkpoint(3)]), 3)
})

test('a checkpoint keeps the messages to the Bot word for word after the summary', () => {
  const text = checkpointText({ number: 2, summary: '  - Done: outline\n', kept: ['[part 1 #4 · 10-09 15:01] User: 按这个大纲写'], more: true })
  assert.match(text, /^\[Checkpoint 2\]\n- Done: outline\n\nYour own replies up to here are condensed above; read_own_chat finds them word for word\.\n\n## Messages to you, word for word \(oldest first\)\n\(Older messages are not shown here; read_own_chat finds them\.\)\n\[part 1 #4 · 10-09 15:01\] User: 按这个大纲写$/)
  assert.match(checkpointText({ number: 1, summary: 'x', kept: [], more: false }), /\(none\)$/)
})

test('the checkpoint also reads the messages the backend keeps after it', () => {
  const say = (role, text) => ({ role, content: [{ type: 'text', text }] })
  const region = [say('user', '审查第 1 批'), say('assistant', '第 1 批完成')]
  const all = [...region, say('user', '审查第 2 批，然后给总排名'), say('assistant', '第 2 批完成')]
  assert.deepEqual(checkpointTail(region, all), all.slice(2))
  // Nothing is kept, or the region is not where the history starts: no tail.
  assert.deepEqual(checkpointTail(all, all), [])
  assert.deepEqual(checkpointTail([say('assistant', 'x')], all), [])
  assert.deepEqual(checkpointTail(undefined, all), [])

  const note = checkpointTailNote(all.slice(2))
  assert.match(note, /^The last 2 messages above, from the one that begins "审查第 2 批，然后给总排名", stay right after your summary, word for word\./)
  assert.match(note, /summarize only what comes before them/)
  assert.match(checkpointTailNote([say('assistant', 'done')]), /^The last message above,/)
  assert.match(checkpointTailNote([{ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'read', input: {} }] }]), /from your own step/)
  assert.ok(checkpointTailNote([say('user', '长'.repeat(300))]).includes(`"${'长'.repeat(80)}"`))
})

test('the checkpoint records unanswered requests as remaining, and does not answer them', () => {
  assert.match(CHECKPOINT_PROMPT, /every request not yet answered in your replies above/)
  assert.match(CHECKPOINT_PROMPT, /The user never sees this summary, so do not do any of the remaining work in it/)
})
