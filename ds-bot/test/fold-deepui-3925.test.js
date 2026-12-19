// #3925: a complete Deep View card in a group chat must render as the card, not fold
// into a truncated raw-code preview. `useFold` exempts a complete ```dsh-ui fence at
// FOLD_AT, but the Deep View fences the chat renderer accepts — `deepui-html` and the
// `deepui` / `deep-view` family — are not recognised, so a card over 1500 characters or
// 25 lines folds and loses its language tag.
//
// The fold module is the real one, loaded the way the chat loads it; only React's hooks
// and the platform globals are supplied here.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/fold.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react'],
})

let slots = []
let at = 0
const react = {
  Fragment: 'fragment',
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useId: () => 'dv-id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState: (initial) => {
    const index = at++
    if (!(index in slots)) slots[index] = initial
    return [slots[index], (value) => { slots[index] = value }]
  },
  useMemo: compute => compute(),
}
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports,
  require: (name) => {
    if (name !== 'react') throw new Error(`no platform module ${name}`)
    return react
  },
})
const { FOLD_AT, FOLD_HUGE, useFold } = module.exports
const render = (text, options) => { at = 0; return useFold(text, options) }
const fresh = () => { slots = [] }

// A complete card: the fence, its body, the closing fence.
const card = (language, body) => `Here is the summary:\n\n\`\`\`${language}\n${body}\n\`\`\``
const lines = (count, fill = index => `line ${index + 1}`) => Array.from({ length: count }, (_, index) => fill(index)).join('\n')
const bigBody = lines(30)
const wideBody = `<div>${'x'.repeat(1600)}</div>`

test('#3925 a complete deepui-html card over FOLD_AT stays unfolded', () => {
  for (const [label, body] of [['30 lines', bigBody], ['1600 characters', wideBody]]) {
    fresh()
    const text = card('deepui-html', body)
    const result = render(text, { limit: FOLD_AT, markdown: true })
    assert.equal(result.folded, undefined, `a complete ${label} deepui-html card must not fold`)
    assert.equal(result.control, null)
    assert.equal(result.shown, text, 'the card renders whole, language tag intact')
  }
})

test('#3925 a complete deepui or deep-view card over FOLD_AT stays unfolded', () => {
  for (const language of ['deepui', 'deepui-lang', 'deep-view', 'deepview']) {
    for (const [label, body] of [['30 lines', bigBody], ['1600 characters', wideBody]]) {
      fresh()
      const text = card(language, body)
      const result = render(text, { limit: FOLD_AT, markdown: true })
      assert.equal(result.folded, undefined, `a complete ${label} ${language} card must not fold`)
      assert.equal(result.control, null)
      assert.equal(result.shown, text)
    }
  }
})

test('#3925 unclosed, oversized and plain html blocks still fold', () => {
  // An unclosed card is still streaming: it folds like any other long text.
  fresh()
  const unclosed = `\`\`\`deepui-html\n${bigBody}`
  const unclosedResult = render(unclosed, { limit: FOLD_AT, markdown: true })
  assert.equal(unclosedResult.folded, true)
  assert.ok(unclosedResult.control)

  // Past FOLD_HUGE even a complete card is folded: rendering it whole is what slows a chat.
  fresh()
  const huge = card('deepui-html', `<div>${'x'.repeat(FOLD_HUGE.chars + 100)}</div>`)
  const hugeResult = render(huge, { limit: FOLD_AT, markdown: true })
  assert.equal(hugeResult.folded, true)
  assert.ok(hugeResult.control)

  // A plain html block is code, not a card.
  fresh()
  const html = card('html', bigBody)
  const htmlResult = render(html, { limit: FOLD_AT, markdown: true })
  assert.equal(htmlResult.folded, true)
  assert.ok(htmlResult.control)
})

// ---------------------------------------------------------------------------
// The rest of the fence shapes the card renderer accepts, and the fences it does not.
// ---------------------------------------------------------------------------

const body = (count = 30) => lines(count)

test('#3925 every accepted fence spelling stays unfolded', () => {
  for (const language of ['deep-ui', 'deep_ui', 'deep_view', 'DEEPUI-HTML', 'DeepUI', 'Deep-View']) {
    fresh()
    const text = card(language, body())
    const result = render(text, { limit: FOLD_AT, markdown: true })
    assert.equal(result.folded, undefined, `a complete ${language} card must not fold`)
    assert.equal(result.shown, text)
  }

  // A tilde fence is the same fence.
  fresh()
  const tilde = `~~~deepui-html\n${body()}\n~~~`
  assert.equal(render(tilde, { limit: FOLD_AT, markdown: true }).folded, undefined)

  // An info string with trailing attributes still names the language first.
  fresh()
  const attributed = `\`\`\`deepui-html title="demo"\n${body()}\n\`\`\``
  assert.equal(render(attributed, { limit: FOLD_AT, markdown: true }).folded, undefined)

  // Windows line endings are the same message.
  fresh()
  const crlf = `\`\`\`deepui-html\r\n${body(30).split('\n').join('\r\n')}\r\n\`\`\``
  assert.equal(render(crlf, { limit: FOLD_AT, markdown: true }).folded, undefined)
})

test('#3925 look-alike fences, nesting and other fold paths still fold', () => {
  // Not a card language: `deepui-other` and `dsh-ui-extra` are ordinary code fences.
  for (const language of ['deepui-other', 'dsh-ui-extra']) {
    fresh()
    const result = render(card(language, body()), { limit: FOLD_AT, markdown: true })
    assert.equal(result.folded, true, `${language} is code, not a card`)
    assert.ok(result.control)
  }

  // A card fence nested inside an outer code fence is content of that fence.
  fresh()
  const nested = `\`\`\`\`markdown\n${card('deepui-html', body())}\n\`\`\`\``
  const nestedResult = render(nested, { limit: FOLD_AT, markdown: true })
  assert.equal(nestedResult.folded, true, 'a nested card fence stays inside the outer code block')

  // Plain text (markdown: false) never renders a card.
  fresh()
  assert.equal(render(card('deepui-html', body()), { limit: FOLD_AT, markdown: false }).folded, true)

  // An attachment kept only in part folds whatever its start renders as.
  fresh()
  const text = card('deepui-html', body())
  const whole = { length: text.length + 5000, load: async () => ({ text, whole: true }) }
  assert.equal(render(text, { limit: FOLD_AT, markdown: true, whole }).folded, true)

  // The dsh-ui behaviour this change builds on is unchanged.
  fresh()
  assert.equal(render(card('dsh-ui', body()), { limit: FOLD_AT, markdown: true }).folded, undefined)
})

// ---------------------------------------------------------------------------
// CommonMark 4.5 fence openers and the exact set of registered card languages.
// ---------------------------------------------------------------------------

test('#3925 a backtick fence whose info string holds a backtick is inline code', () => {
  const big = lines(30)

  // ````inline``` at the start of a line is inline code; the card after it still renders.
  fresh()
  const afterInline = `\`\`\`inline\`\`\`\n${card('deepui-html', big)}`
  assert.equal(render(afterInline, { limit: FOLD_AT, markdown: true }).folded, undefined, 'the real card after inline code is exempt')

  // ````deepui-html``` is inline code too, so the plain block after it is not exempt.
  fresh()
  const afterCardTag = `\`\`\`deepui-html\`\`\`\n\`\`\`js\n${big}\n\`\`\``
  assert.equal(render(afterCardTag, { limit: FOLD_AT, markdown: true }).folded, true, 'an inline card tag does not open a card fence')

  // An info string with a backtick right after the language is not an opener either.
  fresh()
  const glued = `\`\`\`deepui-html\`extra\n${big}\n\`\`\``
  assert.equal(render(glued, { limit: FOLD_AT, markdown: true }).folded, true)
})

test('#3925 a tilde fence splits its language at whitespace only', () => {
  const big = lines(30)
  fresh()
  const glued = `~~~deepui-html~foo\n${big}\n~~~`
  assert.equal(render(glued, { limit: FOLD_AT, markdown: true }).folded, true, 'the language is `deepui-html~foo`, not a card')

  fresh()
  const attributed = `~~~deepui-html title\n${big}\n~~~`
  assert.equal(render(attributed, { limit: FOLD_AT, markdown: true }).folded, undefined, 'the first word is the language')
})

test('#3925 only the registered card languages skip the fold', () => {
  for (const language of ['deepview-lang', 'deep-view-lang', 'deep-ui-lang', 'deepui_lang', 'deep--ui']) {
    fresh()
    const result = render(card(language, lines(30)), { limit: FOLD_AT, markdown: true })
    assert.equal(result.folded, true, `${language} is not registered, so it folds`)
    assert.ok(result.control)
  }
})
