import { Fragment, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { writePrefs } from '../store.ts'
import {
  getLang,
  getLangLoadError,
  isLangLoaded,
  MOBILE_LANGUAGE_OPTIONS,
  onLangChange,
  resolveTargetLocale,
  selectLang,
  t,
  type LangPref,
} from '../ui/i18n.ts'
import { CheckIcon } from '../ui/icons.tsx'
import { radius, shadow, type as typeScale, useTheme } from '../ui/tokens.ts'
import { SettingsBack, SettingsScreen } from './settings-primitives.tsx'

function readLoadError(): { id: LangPref; message: string } | null {
  const err = getLangLoadError()
  return err ? { id: err.pref, message: err.message || t('Something went wrong') } : null
}

export function LanguageSettings({ navigation }: { navigation: any }) {
  const { p } = useTheme()
  const [selected, setSelected] = useState<LangPref>(() => getLang())
  const [loadingId, setLoadingId] = useState<LangPref | null>(null)
  const [failed, setFailed] = useState<{ id: LangPref; message: string } | null>(() => readLoadError())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    const off = onLangChange(() => {
      if (!mountedRef.current) return
      setSelected(getLang())
      setLoadingId(null)
      setFailed(readLoadError())
    })
    return () => {
      mountedRef.current = false
      off()
    }
  }, [])

  const pick = (next: LangPref) => {
    setFailed(null)
    const target = resolveTargetLocale(next)
    const needsLoad = !isLangLoaded(target)
    if (!needsLoad) {
      setLoadingId(null)
      setSelected(next)
      void selectLang(next)
      void writePrefs({ lang: next })
      return
    }
    setLoadingId(next)
    void selectLang(next).then((applied) => {
      if (!applied) return
      void writePrefs({ lang: next })
      if (!mountedRef.current) return
      setLoadingId(null)
      setSelected(next)
    }, (err: unknown) => {
      if (!mountedRef.current) return
      setLoadingId(null)
      setSelected(getLang())
      const detail = err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : ''
      setFailed({ id: next, message: detail || t('Something went wrong') })
    })
  }

  return (
    <SettingsScreen>
      <SettingsBack title={t('Language')} onBack={() => navigation.goBack()} />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View
          style={[styles.card, { backgroundColor: p.card, borderColor: p.line }]}
          accessibilityRole="radiogroup"
          accessibilityLabel={t('Language')}
        >
          {MOBILE_LANGUAGE_OPTIONS.map((option, index) => {
            const id = option.id as LangPref
            const isSystem = id === 'system'
            const checked = selected === id
            const busy = loadingId === id
            const label = isSystem ? t('Follow system') : option.label
            return (
              <Fragment key={id}>
                {index > 0 ? <View style={[styles.divider, { backgroundColor: p.line }]} /> : null}
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked, busy }}
                  onPress={() => pick(id)}
                  style={({ pressed }) => [
                    styles.row,
                    isSystem ? styles.systemRow : styles.localeRow,
                    pressed && { backgroundColor: p.hover },
                  ]}
                >
                  <View style={styles.labelWrap}>
                    <Text
                      style={[
                        typeScale.settingsRow,
                        { color: p.ink, fontWeight: checked ? '600' : '400' },
                      ]}
                      numberOfLines={1}
                    >
                      {label}
                    </Text>
                    {isSystem ? (
                      <Text
                        style={[typeScale.caption, { color: p.ink3, marginTop: 2 }]}
                        numberOfLines={1}
                      >
                        {t('Matches device language')}
                      </Text>
                    ) : null}
                  </View>
                  <View style={styles.trailing}>
                    {busy ? (
                      <ActivityIndicator size="small" color={p.accent} />
                    ) : checked ? (
                      <CheckIcon size={18} color={p.accent} />
                    ) : null}
                  </View>
                </Pressable>
              </Fragment>
            )
          })}
        </View>
        {failed !== null ? (
          <View style={styles.errorRow} accessibilityLiveRegion="polite">
            <Text style={[typeScale.caption, { color: p.danger, flex: 1 }]}>
              {failed.message}
            </Text>
            <Pressable
              onPress={() => pick(failed.id)}
              accessibilityRole="button"
              hitSlop={8}
              style={styles.retryBtn}
            >
              <Text style={[typeScale.caption, { color: p.accent, fontWeight: '600' }]}>
                {t('Try again')}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  )
}

const styles = StyleSheet.create({
  scrollContent: { paddingTop: 8, paddingBottom: 40 },
  card: {
    marginHorizontal: 14,
    borderRadius: radius.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    ...shadow(1),
  },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: 16 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 12,
  },
  systemRow: { minHeight: 58 },
  localeRow: { minHeight: 52 },
  labelWrap: { flex: 1, minWidth: 0 },
  trailing: { width: 22, alignItems: 'flex-end', justifyContent: 'center', flexShrink: 0 },
  errorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginTop: 12,
    paddingHorizontal: 18,
  },
  retryBtn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
})
