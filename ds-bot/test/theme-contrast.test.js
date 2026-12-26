import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { contrast } from '../src/shared/appearance.js'
import { BUILT_IN_THEMES, derivePaletteTokens } from '../src/shared/theme-palette.js'

// WCAG 2.2 Level AA contrast guard for semantic status colors, danger button ink,
// primary text, user bubbles, and the desktop start window stylesheet across all
// five built-in themes (light & dark).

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

const mixOver = (fg, bg, alpha) => {
  const fgHex = parseColor(fg).hex
  const bgHex = parseColor(bg).hex
  const ch = (c, i) => parseInt(c.slice(i, i + 2), 16)
  return `#${[1, 3, 5].map(i => Math.round(ch(fgHex, i) * alpha + ch(bgHex, i) * (1 - alpha)).toString(16).padStart(2, '0')).join('')}`
}

const pairContrast = (fg, bg) => contrast(compositeOver(fg, bg), parseColor(bg).hex)

const parseDeclarations = (body) => Object.fromEntries(
  body.split(';').filter(Boolean).map(entry => {
    const colon = entry.indexOf(':')
    return [entry.slice(0, colon).trim(), entry.slice(colon + 1).trim()]
  }),
)

test('every built-in theme mode passes WCAG 2.2 AA contrast for semantic status tokens, dangerInk, primary ink, and user bubbles', () => {
  for (const [id, theme] of Object.entries(BUILT_IN_THEMES)) {
    for (const [modeName, dark] of [['light', false], ['dark', true]]) {
      const tokens = derivePaletteTokens(theme[modeName], dark)
      const label = `${id}.${modeName}`

      for (const [name, surface] of [['main', tokens.main], ['card', tokens.card]]) {
        // SC 1.4.3: primary text >= 4.5:1 on main and card surfaces.
        const inkRatio = pairContrast(tokens.ink, surface)
        assert.ok(inkRatio >= TEXT_MIN, `${label} ink on ${name}: ${inkRatio.toFixed(2)}:1 < ${TEXT_MIN}:1`)

        // SC 1.4.3 & 1.4.11: semantic status text and icon tokens >= 4.5:1 on main and card.
        for (const statusKey of ['danger', 'warn', 'green', 'star']) {
          const ratio = pairContrast(tokens[statusKey], surface)
          assert.ok(ratio >= TEXT_MIN, `${label} ${statusKey} on ${name}: ${ratio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
          assert.ok(ratio >= UI_MIN, `${label} ${statusKey} on ${name}: ${ratio.toFixed(2)}:1 < ${UI_MIN}:1`)
        }

        // SC 1.4.3: danger text on tinted danger surfaces (10% color-mix banners and light 14% --bt-danger-soft).
        const tints = dark ? [['10% mix', 0.1]] : [['10% mix', 0.1], ['14% --bt-danger-soft', 0.14]]
        for (const [tintLabel, alpha] of tints) {
          const tinted = mixOver(tokens.danger, surface, alpha)
          const ratio = pairContrast(tokens.danger, tinted)
          assert.ok(ratio >= TEXT_MIN, `${label} danger on ${tintLabel} over ${name}: ${ratio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
        }
      }

      // SC 1.4.3: danger button foreground on danger fill >= 4.5:1 (prevents dark #fff on #ff6b72 = 2.76:1).
      const dangerInkRatio = pairContrast(tokens.dangerInk, tokens.danger)
      assert.ok(dangerInkRatio >= TEXT_MIN, `${label} dangerInk (${tokens.dangerInk}) on danger (${tokens.danger}): ${dangerInkRatio.toFixed(2)}:1 < ${TEXT_MIN}:1`)

      // SC 1.4.3: user-bubble foreground on fill >= 4.5:1.
      const userRatio = pairContrast(tokens.userInk, tokens.user)
      assert.ok(userRatio >= TEXT_MIN, `${label} userInk on user: ${userRatio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
    }
  }
})

test('desktop start.css emits light and dark status and danger-ink tokens that pass WCAG 2.2 AA contrast', () => {
  const css = readFileSync(new URL('../../app/src/start/start.css', import.meta.url), 'utf8')
  const lightMatch = css.match(/^:root\{([^}]*)\}$/mu)
  const darkMatch = css.match(/^@media \(prefers-color-scheme:dark\)\{:root\{([^}]*)\}\}$/mu)
  assert.ok(lightMatch, 'start.css light :root token block found')
  assert.ok(darkMatch, 'start.css dark @media token block found')

  const light = parseDeclarations(lightMatch[1])
  const dark = { ...light, ...parseDeclarations(darkMatch[1]) }

  // Dark mode must explicitly override --bt-danger, --bt-danger-ink, and --bt-green so dark status reads cleanly.
  const darkOwn = parseDeclarations(darkMatch[1])
  assert.ok(darkOwn['--bt-danger'], 'start.css dark block defines --bt-danger')
  assert.ok(darkOwn['--bt-danger-ink'], 'start.css dark block defines --bt-danger-ink')
  assert.ok(darkOwn['--bt-green'], 'start.css dark block defines --bt-green')

  for (const [modeName, vars] of [['light', light], ['dark', dark]]) {
    for (const [surfaceName, surface] of [['main', vars['--bt-main']], ['card', vars['--bt-card']]]) {
      for (const textVar of ['--bt-ink', '--bt-danger', '--bt-green']) {
        const ratio = pairContrast(vars[textVar], surface)
        assert.ok(ratio >= TEXT_MIN, `start.css ${modeName} ${textVar} on ${surfaceName}: ${ratio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
      }
    }
    const dangerInkRatio = pairContrast(vars['--bt-danger-ink'], vars['--bt-danger'])
    assert.ok(dangerInkRatio >= TEXT_MIN, `start.css ${modeName} --bt-danger-ink on --bt-danger: ${dangerInkRatio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
  }
})
