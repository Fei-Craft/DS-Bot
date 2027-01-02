// Inline the same controls used by Settings, without a second modal or a second preference store.
import { createElement as h, useState } from 'react'
import { MAIN_LOOK } from '../shared/characters.js'
import { ConnectorMark } from './connectors.js'
import { t } from './i18n.js'
import { BotMark } from './mark.js'
import { ThemeCard, useDarkMode } from './theme-card.js'
import { themesOf } from './themes.js'
import { SelectMenu } from './select-menu.js'

function Appearance({ prefs, actions, disabled }) {
  const dark = useDarkMode()
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const pick = async theme => {
    if (disabled || saving || !actions?.setPrefs) return
    setSaving(true)
    setFailed(false)
    try { await actions.setPrefs({ theme }) }
    catch { setFailed(true) }
    finally { setSaving(false) }
  }
  return h('div', { className: 'bt-rn-surface' },
    h('div', { className: 'bt-look-themes', role: 'group', 'aria-label': t('Theme') },
      Object.entries(themesOf(prefs ?? {})).map(([id, theme]) => h(ThemeCard, {
        key: id, id, theme, dark, current: prefs?.theme ?? 'deepseek', pick,
        disabled: disabled || saving || !actions?.setPrefs,
      }))),
    failed ? h('span', { className: 'bt-rn-card-error', role: 'alert' }, t('Could not save. Try again.')) : null)
}

export function ReleasePreview({ preview, connectors, prefs, actions, disabled, channel, setChannel }) {
  if (preview === 'settings-layout') return h(Appearance, { prefs, actions, disabled })
  if (preview === 'extensions-hub' && connectors?.length) {
    return h('div', { className: 'bt-rn-catalog', 'aria-label': t('Connectors') },
      connectors.slice(0, 5).map(({ id, name }) => h('span', { key: id, title: name },
        h(ConnectorMark, { connector: { id, name } }))))
  }
  if (preview === 'alpha-channel' && setChannel) {
    return h('div', { className: 'bt-rn-surface' },
      h('div', { className: 'bt-rn-row' }, t('Update channel'),
        h(SelectMenu, {
          'aria-label': t('Update channel'), disabled, value: channel, onChange: setChannel,
          options: [{ value: 'stable', label: t('Stable') }, { value: 'alpha', label: t('Alpha') }],
        })))
  }
  return h(BotMark, { look: MAIN_LOOK, size: 42 })
}
