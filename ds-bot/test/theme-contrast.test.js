import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { contrast } from '../src/shared/appearance.js'
import { BUILT_IN_THEMES, derivePaletteTokens } from '../src/shared/theme-palette.js'

// WCAG 2.2 Level AA contrast guard across all five built-in themes (light & dark)
// and the desktop start window stylesheet. Keeps derived text, tag, border, accent,
// and semantic status tokens above SC 1.4.3 (4.5:1 text) and SC 1.4.11 (3:1 non-text).

const TEXT_MIN = 4.5
const UI_MIN = 3.0

const parseColor = (color) => {
  const value = color.trim()
  if (/^#[0-9a-f]{6}$/i.test(value)) return { hex: value.toLowerCase(), alpha: 1 }
  const match = value.match(/^rgba?\(([^)]+)\)$/i)
  if (!match) throw new Error(`Unsupported color format: ${color}`)
  const parts = match[1].split(',').map(Number)
  const hex = `#${parts.slice(0, 3).map(n => Math.round(n).toString(16).padStart(2, '0')).join('')}`
  return { hex, alpha: parts[3] ?? 1 }
}

const compositeOver = (top, under) => {
  const { hex, alpha } = parseColor(top)
  if (alpha >= 1) return hex
  const bg = parseColor(under).hex
  const ch = (c, i) => parseInt(c.slice(i, i + 2), 16)
  return `#${[1, 3, 5].map(i => Math.round(ch(hex, i) * alpha + ch(bg, i) * (1 - alpha)).toString(16).padStart(2, '0')).join('')}`
}

const pairContrast = (fg, bg) => contrast(compositeOver(fg, bg), parseColor(bg).hex)

const parseDeclarations = (body) => Object.fromEntries(
  body.split(';').filter(Boolean).map(entry => {
    const colon = entry.indexOf(':')
    return [entry.slice(0, colon).trim(), entry.slice(colon + 1).trim()]
  }),
)

test('every built-in theme mode passes WCAG 2.2 AA contrast for text, tags, accents, borders, and status tokens', () => {
  for (const [id, theme] of Object.entries(BUILT_IN_THEMES)) {
    for (const [modeName, dark] of [['light', false], ['dark', true]]) {
      const tokens = derivePaletteTokens(theme[modeName], dark)
      const label = `${id}.${modeName}`

      // SC 1.4.3: normal text >= 4.5:1 on main and card surfaces.
      for (const [name, surface] of [['main', tokens.main], ['card', tokens.card]]) {
        for (const inkKey of ['ink', 'ink2', 'ink3']) {
          const ratio = pairContrast(tokens[inkKey], surface)
          assert.ok(ratio >= TEXT_MIN, `${label} ${inkKey} on ${name}: ${ratio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
        }
        const tagSurface = compositeOver(tokens.tagBg, surface)
        const tagRatio = pairContrast(tokens.tagInk, tagSurface)
        assert.ok(tagRatio >= TEXT_MIN, `${label} tagInk on tagBg/${name}: ${tagRatio.toFixed(2)}:1 < ${TEXT_MIN}:1`)

        // Semantic status text tokens >= 4.5:1 on main and card.
        for (const statusKey of ['danger', 'warn', 'green', 'star']) {
          const ratio = pairContrast(tokens[statusKey], surface)
          assert.ok(ratio >= TEXT_MIN, `${label} ${statusKey} on ${name}: ${ratio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
        }

        // SC 1.4.11: non-text UI borders and status indicators >= 3:1 on main and card.
        for (const uiKey of ['line', 'line2', 'green', 'star']) {
          const ratio = pairContrast(tokens[uiKey], surface)
          assert.ok(ratio >= UI_MIN, `${label} ${uiKey} on ${name}: ${ratio.toFixed(2)}:1 < ${UI_MIN}:1`)
        }
      }

      // SC 1.4.3: button and user-bubble foreground on fill >= 4.5:1.
      const accentRatio = pairContrast(tokens.accentInk, tokens.accent)
      assert.ok(accentRatio >= TEXT_MIN, `${label} accentInk on accent (${tokens.accent}): ${accentRatio.toFixed(2)}:1 < ${TEXT_MIN}:1`)

      const userRatio = pairContrast(tokens.userInk, tokens.user)
      assert.ok(userRatio >= TEXT_MIN, `${label} userInk on user: ${userRatio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
    }
  }
})

test('desktop start.css emits light and dark tokens that pass WCAG 2.2 AA contrast', () => {
  const css = readFileSync(new URL('../../app/src/start/start.css', import.meta.url), 'utf8')
  const lightMatch = css.match(/^:root\{([^}]*)\}$/mu)
  const darkMatch = css.match(/^@media \(prefers-color-scheme:dark\)\{:root\{([^}]*)\}\}$/mu)
  assert.ok(lightMatch, 'start.css light :root token block found')
  assert.ok(darkMatch, 'start.css dark @media token block found')

  const light = parseDeclarations(lightMatch[1])
  const dark = { ...light, ...parseDeclarations(darkMatch[1]) }

  // Dark mode must explicitly override --bt-danger and --bt-green so danger text reads on #1f1f1f.
  const darkOwn = parseDeclarations(darkMatch[1])
  assert.ok(darkOwn['--bt-danger'], 'start.css dark block defines --bt-danger')
  assert.ok(darkOwn['--bt-green'], 'start.css dark block defines --bt-green')

  for (const [modeName, vars] of [['light', light], ['dark', dark]]) {
    for (const [surfaceName, surface] of [['main', vars['--bt-main']], ['card', vars['--bt-card']]]) {
      for (const textVar of ['--bt-ink', '--bt-ink-2', '--bt-danger', '--bt-green']) {
        const ratio = pairContrast(vars[textVar], surface)
        assert.ok(ratio >= TEXT_MIN, `start.css ${modeName} ${textVar} on ${surfaceName}: ${ratio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
      }
      for (const uiVar of ['--bt-line', '--bt-line-2']) {
        const ratio = pairContrast(vars[uiVar], surface)
        assert.ok(ratio >= UI_MIN, `start.css ${modeName} ${uiVar} on ${surfaceName}: ${ratio.toFixed(2)}:1 < ${UI_MIN}:1`)
      }
    }
    const accentRatio = pairContrast(vars['--bt-accent-ink'], vars['--bt-accent'])
    assert.ok(accentRatio >= TEXT_MIN, `start.css ${modeName} --bt-accent-ink on --bt-accent: ${accentRatio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
  }
})
