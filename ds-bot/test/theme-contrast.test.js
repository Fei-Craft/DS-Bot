import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BOT_BASE_TOKENS } from '../src/client/styles.js'
import { contrast } from '../src/shared/appearance.js'
import { BUILT_IN_THEMES, derivePaletteTokens } from '../src/shared/theme-palette.js'

// WCAG 2.2 Level AA contrast guard for semantic status colors, danger button ink,
// primary text, and user bubbles across all five built-in themes (light & dark).

const TEXT_MIN = 4.5
const UI_MIN = 3.0

const parseDangerSoftAlpha = (selector) => {
  const line = BOT_BASE_TOKENS.split('\n').find(l => l.startsWith(`${selector}{`))
  assert.ok(line, `Missing ${selector} block in BOT_BASE_TOKENS`)
  const match = line.match(/--bt-danger-soft:color-mix\(in srgb,\s*var\(--bt-danger\)\s*(\d+(?:\.\d+)?)%,\s*transparent\)/)
  assert.ok(match, `Missing --bt-danger-soft color-mix percentage in ${selector}`)
  return Number(match[1]) / 100
}

const DANGER_SOFT_ALPHA = {
  light: parseDangerSoftAlpha('body'),
  dark: parseDangerSoftAlpha('body[data-ds-dark-theme]'),
}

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

        // SC 1.4.3: danger text on tinted danger surfaces (10% color-mix banners and mode's --bt-danger-soft).
        const softAlpha = DANGER_SOFT_ALPHA[modeName]
        const tints = [['10% mix', 0.1], [`${Math.round(softAlpha * 100)}% --bt-danger-soft`, softAlpha]]
        for (const [tintLabel, alpha] of tints) {
          const tinted = mixOver(tokens.danger, surface, alpha)
          const ratio = pairContrast(tokens.danger, tinted)
          assert.ok(ratio >= TEXT_MIN, `${label} danger on ${tintLabel} over ${name}: ${ratio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
        }
      }

      // Secondary surfaces (sidebar & bubble): primary text, danger, and warn meet 4.5:1;
      // green meets 4.5:1 on sidebar and >= 3.0:1 UI contrast on bubble; star icons meet >= 3.0:1.
      for (const [name, surface] of [['sidebar', tokens.sidebar], ['bubble', tokens.bubble]]) {
        for (const key of ['ink', 'danger', 'warn']) {
          const ratio = pairContrast(tokens[key], surface)
          assert.ok(ratio >= TEXT_MIN, `${label} ${key} on ${name}: ${ratio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
        }
        const greenMin = name === 'sidebar' ? TEXT_MIN : UI_MIN
        const greenRatio = pairContrast(tokens.green, surface)
        assert.ok(greenRatio >= greenMin, `${label} green on ${name}: ${greenRatio.toFixed(2)}:1 < ${greenMin}:1`)
        const starRatio = pairContrast(tokens.star, surface)
        assert.ok(starRatio >= UI_MIN, `${label} star on ${name}: ${starRatio.toFixed(2)}:1 < ${UI_MIN}:1`)
      }

      // SC 1.4.3: danger button foreground on danger fill >= 4.5:1 (prevents dark #fff on bright red < 3:1).
      const dangerInkRatio = pairContrast(tokens.dangerInk, tokens.danger)
      assert.ok(dangerInkRatio >= TEXT_MIN, `${label} dangerInk (${tokens.dangerInk}) on danger (${tokens.danger}): ${dangerInkRatio.toFixed(2)}:1 < ${TEXT_MIN}:1`)

      // SC 1.4.3: user-bubble foreground on fill >= 4.5:1.
      const userRatio = pairContrast(tokens.userInk, tokens.user)
      assert.ok(userRatio >= TEXT_MIN, `${label} userInk on user: ${userRatio.toFixed(2)}:1 < ${TEXT_MIN}:1`)
    }
  }
})
