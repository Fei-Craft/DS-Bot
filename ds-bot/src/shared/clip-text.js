// Cut text at a code point boundary, never between the halves of a surrogate
// pair. Both the 40-character activity summary and the 2000-character reasoning
// buffer use this one implementation, so the two limits cannot drift apart.
export function clipCodePoints(text, max) {
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 0
  if (limit === 0) return ''
  const chars = Array.from(String(text ?? ''))
  return chars.length <= limit ? chars.join('') : chars.slice(0, limit).join('')
}
