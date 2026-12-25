import { attention } from 'micromark-core-commonmark'
import { unicodePunctuation } from 'micromark-util-character'
import { classifyCharacter } from 'micromark-util-classify-character'
import { codes, constants } from 'micromark-util-symbol'

const CJK_CHARACTER_RE = /\p{Script_Extensions=Han}|\p{Script_Extensions=Hiragana}|\p{Script_Extensions=Katakana}|\p{Script_Extensions=Hangul}|\p{Script_Extensions=Bopomofo}/u
const OPEN_PUNCT_RE = /[\p{Ps}\p{Pi}"'`]/u
const CJK_OPEN_PUNCT_RE = /[「『（【《〈〔｛［“‘〝〖〘〚]/
const CJK_CLOSE_PUNCT_RE = /[」』）】》〉〕｝］”’〟〗〙〛！？。，、：；]/

function isCjkCharacter(code) {
  return code !== null && code >= 0 && CJK_CHARACTER_RE.test(String.fromCodePoint(code))
}

function isOpenPunct(code) {
  return code !== null && code >= 0 && OPEN_PUNCT_RE.test(String.fromCodePoint(code))
}

function isCjkOpenPunct(code) {
  return code !== null && code >= 0 && CJK_OPEN_PUNCT_RE.test(String.fromCodePoint(code))
}

function isCjkClosePunct(code) {
  return code !== null && code >= 0 && CJK_CLOSE_PUNCT_RE.test(String.fromCodePoint(code))
}

function tokenizeCjkFriendlyAttention(effects, ok, nok) {
  const configuredAttentionMarkers = this.parser.constructs.attentionMarkers.null
  if (configuredAttentionMarkers === undefined) {
    throw new Error('micromark CommonMark attention markers are unavailable')
  }
  const attentionMarkers = configuredAttentionMarkers
  const previous = this.previous
  const before = classifyCharacter(previous)
  let marker = codes.eof

  return start

  function start(code) {
    if (code !== codes.asterisk) return nok(code)
    marker = code
    effects.enter('attentionSequence')
    return inside(code)
  }

  function inside(code) {
    if (code === marker) {
      effects.consume(code)
      return inside
    }

    const token = effects.exit('attentionSequence')
    const after = classifyCharacter(code)
    const commonMarkOpen = !after
      || (after === constants.characterGroupPunctuation && Boolean(before))
      || attentionMarkers.includes(code)
    const commonMarkClose = !before
      || (before === constants.characterGroupPunctuation && Boolean(after))
      || attentionMarkers.includes(previous)
    const markerCount = token.end.offset - token.start.offset
    // Allow `**` / `***` to open only before explicit opening punctuation (`Ps`/`Pi`/`"`/`'`/`` ` ``)
    // in CJK prose or before CJK opening punctuation, avoiding false positives on `@`/`#`/`/`/`-`
    // and preventing closing/terminal punctuation (`*一**中文**，后面*`) from acting as an opener.
    // Keep both open and close anchored on at least one CJK char/punctuation so pure ASCII
    // CommonMark (`foo**(bar)**baz`, `**foo(bar)**baz`) stays untouched.
    const cjkStrongOpen = markerCount >= 2 && (
      (isCjkCharacter(previous) && isOpenPunct(code))
      || (previous !== null && !before && isCjkOpenPunct(code))
    )
    const cjkStrongClose = markerCount >= 2 && (
      (unicodePunctuation(previous) && isCjkCharacter(code))
      || (isCjkClosePunct(previous) && code !== null && !after)
    )

    token._open = commonMarkOpen || cjkStrongOpen
    token._close = commonMarkClose || cjkStrongClose
    return ok(code)
  }
}

const cjkFriendlyStrongExtension = {
  text: {
    [codes.asterisk]: {
      name: 'cjkFriendlyAttention',
      resolveAll: attention.resolveAll,
      tokenize: tokenizeCjkFriendlyAttention,
    },
  },
}

/**
 * Micromark syntax extension that allows `**` / `***` strong emphasis to both open and
 * close cleanly across CJK text and punctuation without source-text mutation.
 */
function cjkFriendlyStrong() {
  return cjkFriendlyStrongExtension
}

/**
 * Remark plugin that registers `cjkFriendlyStrong` via `micromarkExtensions`.
 */
export function remarkCjkFriendlyStrong() {
  const data = this.data()
  const micromarkExtensions = data.micromarkExtensions || (data.micromarkExtensions = [])
  micromarkExtensions.push(cjkFriendlyStrong())
}
