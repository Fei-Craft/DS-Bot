// Core runtime stylesheet insertion (separated from style-compile.js so desktop cold start
// only loads plain <style> insertion while DSH fragment-selector compilation stays on demand).
import { scaleCss } from './css-scale.js'

const PLUGIN_ID = 'ds-bot'

// The user's own stylesheet (appearance.js) stays after every DS Bot sheet, so a rule of
// theirs wins over one of ours with the same specificity, as "loaded last" promises.
let lastSheet = null
export const tailSheets = new Set()

export function syncTailOrder() {
  for (const sheet of tailSheets) {
    if (sheet.isConnected && sheet.parentNode === document.head) document.head.appendChild(sheet)
  }
  if (lastSheet?.isConnected && lastSheet.parentNode === document.head) document.head.appendChild(lastSheet)
}

// Corners and text sizes follow the appearance (css-scale.js); the theme and the
// appearance sheets hold no such sizes, and the user's own stylesheet is kept as written.
export function installStyles(text, tag) {
  const style = document.createElement('style')
  style.dataset.dshBot = tag
  style.dataset.plugin = PLUGIN_ID
  style.textContent = scaleCss(text)
  document.head.appendChild(style)
  syncTailOrder()
  return style
}

export function installLastStyles(tag) {
  const style = document.createElement('style')
  style.dataset.dshBot = tag
  style.dataset.plugin = PLUGIN_ID
  document.head.appendChild(style)
  lastSheet = style
  return style
}
