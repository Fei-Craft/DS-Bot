import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { maskOf } from '../../../ds-bot/src/shared/characters.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { inkText, paintCss } from '../../../ds-bot/src/shared/inks.js'
import { lookOf } from '../../../ds-bot/src/client/mark.js'
import { installStyles } from '../../../ds-bot/src/client/style-install.js'
import { MENTION_ORIGIN } from '../../../ds-bot/src/client/text.js'
import { allThemes, effectsOf, flatWidthOf, layoutOf, themeCss, themesOf, widthOf } from '../../../ds-bot/src/client/themes.js'
import { appearanceCss, backgroundShown, effectiveBackground, onSafeAppearance, pictureUrl, safeAppearance, setPinnedPicture, watchSafeAppearance } from '../../../ds-bot/src/client/appearance.js'
import { call } from '../../../ds-bot/src/client/api.js'
import { readAppearance } from '../../../ds-bot/src/shared/appearance.js'
import { paintMode } from './mode.js'

// The team's theme, accent and appearance. The window owns fonts, sizes, window material
// and light or dark here; in DSH those are DSH's settings (docs/plans/2026-11-21-appearance.md).
// Reuses one persistent `<style>` element and diffs every body attribute/custom property
// so roster ticks and chat switches with unchanged theme settings cause 0 style recalcs.
export function useTheme(prefs, chat, actions, registryVersion) {
  const [loaded, setLoaded] = useState(0)
  const [safe, setSafe] = useState(safeAppearance)
  const pictureOwnerRef = useRef(null)
  if (pictureOwnerRef.current === null) pictureOwnerRef.current = {}
  const pinnedBackground = effectiveBackground(prefs?.appearance, chat?.background, safe)
  const pinnedPicture = pinnedBackground?.kind === 'image' ? pinnedBackground.image : undefined
  const styleRef = useRef(null)
  const lastCssRef = useRef(null)
  const lastUserCssRef = useRef(null)
  const lastBodyRef = useRef(null)
  useEffect(() => onSafeAppearance((on) => {
    setSafe(on)
    if (on) actions.notice?.(t('Safe appearance: the background and your stylesheet are off in this window. Turn them back on in Settings → Appearance.'))
  }), [])
  useEffect(() => watchSafeAppearance(), [])

  useEffect(() => {
    if (typeof document === 'undefined' || !document.head) return undefined
    const osAgent = globalThis.navigator?.platform || globalThis.navigator?.userAgent || ''
    if (/\bwin/iu.test(osAgent)) document.body.dataset.btOs = 'windows'
    else if (/\bmac/iu.test(osAgent)) document.body.dataset.btOs = 'macos'
    const style = document.createElement('style')
    if (style.dataset) style.dataset.dsBot = 'theme'
    else style.setAttribute?.('data-ds-bot', 'theme')
    document.head.append(style)
    styleRef.current = style
    lastCssRef.current = null
    lastBodyRef.current = null
    return () => {
      delete document.body.dataset.btMaterial
      delete document.body.dataset.btBg
      delete document.body.dataset.btMotion
      delete document.body.dataset.btEffects
      delete document.body.dataset.btLayout
      document.body.style.removeProperty('--bt-msg-w')
      document.body.style.removeProperty('--bt-flat-w')
      style.remove()
      if (styleRef.current === style) styleRef.current = null
      lastCssRef.current = null
      lastUserCssRef.current = null
      lastBodyRef.current = null
    }
  }, [])
  useEffect(() => {
    const style = styleRef.current
    if (!style) return
    const appearance = readAppearance(prefs?.appearance)
    const theme = themesOf(prefs)[prefs?.theme] ?? allThemes().deepseek
    const resolvePicture = id => pictureUrl(id, call, () => setLoaded(count => count + 1))
    const css = themeCss(theme, prefs?.accent) + '\n' + appearanceCss({
      appearance: prefs?.appearance, theme, background: chat?.background, fonts: true, safe,
      pictureUrl: resolvePicture,
    })
    const cssChanged = css !== lastCssRef.current
    if (cssChanged) {
      style.textContent = css
      lastCssRef.current = css
    }
    const nextUserCss = safe ? '' : (appearance.css ?? '')
    if (lastUserCssRef.current !== null && nextUserCss !== lastUserCssRef.current && !cssChanged && typeof document.dispatchEvent === 'function' && typeof Event === 'function') {
      document.dispatchEvent(new Event('ds-bot:user-stylesheet'))
    }
    lastUserCssRef.current = nextUserCss
    const through = backgroundShown({ appearance: prefs?.appearance, background: chat?.background, pictureUrl: resolvePicture, safe })
    const nextMaterial = (appearance.material === false || through) ? 'off' : 'on'
    const nextMotion = prefs?.motion === 'quiet' || prefs?.motion === 'lively' ? prefs.motion : 'normal'
    const nextEffects = effectsOf(prefs)
    const nextLayout = layoutOf(prefs)
    const nextMsgW = String(widthOf(prefs) / 100)
    const nextFlatW = String(flatWidthOf(prefs) / 100)
    const prev = lastBodyRef.current
    if (!prev || prev.through !== through) {
      if (through) document.body.dataset.btBg = ''
      else delete document.body.dataset.btBg
    }
    if (!prev || prev.material !== nextMaterial) document.body.dataset.btMaterial = nextMaterial
    if (!prev || prev.motion !== nextMotion) document.body.dataset.btMotion = nextMotion
    if (!prev || prev.effects !== nextEffects) document.body.dataset.btEffects = nextEffects
    if (!prev || prev.layout !== nextLayout) document.body.dataset.btLayout = nextLayout
    if (!prev || prev.msgW !== nextMsgW) document.body.style.setProperty('--bt-msg-w', nextMsgW)
    if (!prev || prev.flatW !== nextFlatW) document.body.style.setProperty('--bt-flat-w', nextFlatW)
    lastBodyRef.current = { through, material: nextMaterial, motion: nextMotion, effects: nextEffects, layout: nextLayout, msgW: nextMsgW, flatW: nextFlatW }
  }, [prefs, chat?.background, safe, loaded, registryVersion])
  useLayoutEffect(() => {
    const owner = pictureOwnerRef.current
    setPinnedPicture(owner, pinnedPicture)
    return () => setPinnedPicture(owner, undefined)
  }, [pinnedPicture])
  const mode = readAppearance(prefs?.appearance).mode
  useEffect(() => paintMode(mode), [mode])
}

// Bot mentions in rendered replies (`.bt-bubble a[href="https://bot.mention.invalid/<id>"]`)
// wear each Bot's accent color and silhouette/avatar mark, matching plugin mode without DSH selectors.
// Reuses one `<style>` element, deduplicates shape mask data URIs into `:root` custom properties
// (shrinking CSSOM size ~15x on large teams), and skips DOM writes when no Bot look changed.
export function useMentions(bots, registryVersion) {
  const styleRef = useRef(null)
  const lastSigRef = useRef(null)
  const lastCssRef = useRef('')

  useEffect(() => {
    if (typeof document === 'undefined' || !document.head) return undefined
    const style = installStyles('', 'mentions')
    styleRef.current = style
    lastSigRef.current = null
    lastCssRef.current = ''
    return () => {
      style.remove()
      if (styleRef.current === style) styleRef.current = null
      lastSigRef.current = null
      lastCssRef.current = ''
    }
  }, [])

  useEffect(() => {
    const style = styleRef.current
    if (!style) return
    const list = Array.isArray(bots) ? bots : []
    const sig = `${registryVersion}|${list.map(b => `${b?.id ?? ''}:${b?.color ?? ''}:${b?.avatar?.shape ?? ''}:${b?.avatar?.color ?? ''}:${b?.avatar?.image ?? ''}`).join(';')}`
    if (sig === lastSigRef.current) return
    lastSigRef.current = sig
    const shapeVars = new Map()
    const rules = []
    for (const bot of list) {
      if (!bot?.id) continue
      const anchor = `.bt-bubble a[href="${MENTION_ORIGIN}${bot.id}"]`
      const look = lookOf(bot)
      let mark
      if (look.image) {
        mark = `${anchor}::before{background:center/cover url("${look.image}");-webkit-mask:none;mask:none;border-radius:50%}`
      } else {
        const mask = maskOf(look.shape)
        let varName = shapeVars.get(mask)
        if (!varName) {
          varName = `--bt-mm-${shapeVars.size}`
          shapeVars.set(mask, varName)
        }
        mark = `${anchor}::before{background:${paintCss(look.color)};-webkit-mask-image:var(${varName});mask-image:var(${varName})}`
      }
      rules.push(`${anchor}{color:${inkText(look.color)}}${mark}`)
    }
    const defs = []
    for (const [mask, varName] of shapeVars) {
      defs.push(`${varName}:${mask}`)
    }
    const css = (defs.length > 0 ? `:root{${defs.join(';')}}\n` : '') + rules.join('\n')
    if (css !== lastCssRef.current) {
      style.textContent = css
      lastCssRef.current = css
    }
  }, [bots, registryVersion])
}
