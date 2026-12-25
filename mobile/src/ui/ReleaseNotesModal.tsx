import { useEffect, useMemo, useRef, useState } from 'react'
import { Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  cleanSemver,
  filterReleaseCards,
  getReleaseEntry,
  RELEASE_NOTES,
  safeHttpsUrl,
  selectReleaseNotes,
} from '../../../ds-bot/src/shared/release-notes.js'
import { saveUpdateChannel, useAppUpdate } from '../team/app-update-store.ts'
import { currentAppVersion } from '../team/app-version.ts'
import {
  closeMobileReleaseNotes,
  useMobileReleaseNotes,
  type MobileReleaseFeatureCard,
  type MobileReleaseFeatureChoiceAction,
  type MobileReleaseNotesEntry,
  type MobileReleaseSponsorNote,
} from '../team/release-notes.ts'
import { getLang, t } from './i18n.ts'
import { radius, shadow, type, useTheme } from './tokens.ts'

const RELEASES_URL = 'https://github.com/Fei-Craft/DS-Bot/releases'

function isUpdateChannelAction(action: unknown): action is MobileReleaseFeatureChoiceAction {
  return (
    action !== null
    && typeof action === 'object'
    && (action as { type?: unknown }).type === 'choice'
    && (action as { key?: unknown }).key === 'updateChannel'
    && Array.isArray((action as { options?: unknown }).options)
    && (action as { options: unknown[] }).options.length >= 2
  )
}

function activeLocale(): string {
  const pref = getLang()
  if (pref === 'zh' || pref === 'en') return pref
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || 'en'
  } catch {
    return 'en'
  }
}

export function ReleaseNotesModal({
  releases = RELEASE_NOTES as MobileReleaseNotesEntry[],
  host = 'all',
}: {
  releases?: MobileReleaseNotesEntry[]
  host?: 'auto' | 'manual' | 'all'
} = {}) {
  const { p } = useTheme()
  const modal = useMobileReleaseNotes()
  const appUpdate = useAppUpdate()
  const locale = activeLocale()
  const current = cleanSemver(modal.current ?? currentAppVersion())
  const ownsModal = host === 'all' || modal.mode === host

  const [linkError, setLinkError] = useState('')
  const [pendingChannel, setPendingChannel] = useState<'stable' | 'alpha' | null>(null)
  const [savingChannel, setSavingChannel] = useState(false)
  const [channelError, setChannelError] = useState('')
  const mountedRef = useRef(true)
  const inFlightChannelRef = useRef(0)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    setLinkError('')
    setChannelError('')
    if (inFlightChannelRef.current === 0) {
      setPendingChannel(null)
      setSavingChannel(false)
    }
  }, [modal.open, current])
  useEffect(() => {
    if (pendingChannel !== null && inFlightChannelRef.current === 0 && appUpdate.channel === pendingChannel) {
      setPendingChannel(null)
    }
  }, [pendingChannel, appUpdate.channel])

  const liveChannel: 'stable' | 'alpha' = appUpdate.channel === 'alpha' ? 'alpha' : 'stable'
  const displayChannel: 'stable' | 'alpha' = pendingChannel ?? liveChannel
  const switchChannel = async (rawValue: string) => {
    if (!appUpdate.supported || savingChannel || inFlightChannelRef.current > 0) return
    const next: 'stable' | 'alpha' = rawValue === 'alpha' ? 'alpha' : 'stable'
    if (next === displayChannel) return
    const prevPending = pendingChannel
    inFlightChannelRef.current += 1
    setChannelError('')
    setPendingChannel(next)
    setSavingChannel(true)
    try {
      const res = await saveUpdateChannel(next)
      if (res?.ok) {
        void appUpdate.check()
      }
      if (!mountedRef.current) return
      if (!res?.ok) {
        setPendingChannel(prevPending)
        setChannelError(t('Could not save. Try again.'))
      } else {
        setPendingChannel(null)
      }
    } catch {
      if (!mountedRef.current) return
      setPendingChannel(prevPending)
      setChannelError(t('Could not save. Try again.'))
    } finally {
      inFlightChannelRef.current = Math.max(0, inFlightChannelRef.current - 1)
      if (mountedRef.current && inFlightChannelRef.current === 0) setSavingChannel(false)
    }
  }

  // Clear a manual modal if its hosting screen unmounts while open (e.g. closing the Settings sheet).
  useEffect(() => () => {
    if (host === 'manual') closeMobileReleaseNotes('manual')
  }, [host])

  const openExternal = (url: string) => {
    setLinkError('')
    try {
      void Promise.resolve(Linking.openURL(url)).catch(() => {
        setLinkError(t('Could not open this link.'))
      })
    } catch {
      setLinkError(t('Could not open this link.'))
    }
  }

  const entry = useMemo(
    () => (current ? (getReleaseEntry(current, releases) as MobileReleaseNotesEntry | null) : null),
    [current, releases],
  )
  const block = useMemo(
    () => (entry
      ? (selectReleaseNotes(entry, locale) as {
          intro?: string
          cards?: MobileReleaseFeatureCard[]
          items: string[]
          outro?: string
          sponsor?: MobileReleaseSponsorNote
        } | null)
      : null),
    [entry, locale],
  )
  const cards = useMemo(
    () => (block?.cards
      ? (filterReleaseCards(block.cards, 'mobile') as Array<MobileReleaseFeatureCard & { action?: unknown }>)
          .filter(card => card.action === undefined || isUpdateChannelAction(card.action))
      : []),
    [block],
  )
  const [cardIndex, setCardIndex] = useState(0)
  useEffect(() => {
    setCardIndex(0)
  }, [modal.open, current, cards.length])

  if (!modal.open || !ownsModal) return null

  const titleText = current
    ? t("What's new in v{version}", { version: current })
    : t('Release notes')
  const subtitle = entry?.date || ''
  const sponsor = block?.sponsor ?? null
  const sponsorHref = sponsor ? safeHttpsUrl(sponsor.url) : undefined
  const sponsorLinkLabel = sponsor?.ctaLabel || (sponsor?.provider ? t('Get API key') : t('Learn more'))

  return (
    <Modal
      visible={modal.open}
      transparent
      animationType="fade"
      onRequestClose={() => closeMobileReleaseNotes()}
    >
      <View style={styles.backdrop}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={() => closeMobileReleaseNotes()}
        />
        <View style={[styles.card, { backgroundColor: p.main, borderColor: p.line2 }, shadow(4)]}>
          <View style={styles.header}>
            <View style={{ flex: 1 }}>
              <Text style={[type.headerTitle, { color: p.ink }]}>{titleText}</Text>
              {subtitle ? <Text style={[type.caption, { color: p.ink3, marginTop: 2 }]}>{subtitle}</Text> : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('Close')}
              onPress={() => closeMobileReleaseNotes()}
              style={({ pressed }) => [styles.closeBtn, pressed && { backgroundColor: p.hover }]}
            >
              <Text style={{ fontSize: 18, color: p.ink2 }}>×</Text>
            </Pressable>
          </View>

          <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
            {entry && block ? (
              <View style={styles.section}>
                {block.intro ? <Text style={[styles.intro, { color: p.ink2 }]}>{block.intro}</Text> : null}
                {cards.length > 0 ? (
                  <View style={styles.featureWrap}>
                    {(() => {
                      const activeCard = cards[Math.min(cardIndex, cards.length - 1)]
                      const channelAction = isUpdateChannelAction(activeCard.action) ? activeCard.action : null
                      const canSwitchChannel = Boolean(channelAction && appUpdate.supported)
                      const previewMode: 'stable' | 'alpha' = canSwitchChannel ? displayChannel : 'alpha'
                      const channelStatus = canSwitchChannel && channelAction
                        ? (channelAction.options.find(opt => opt.value === displayChannel)?.statusLabel ?? '')
                        : ''
                      const posterBg = previewMode === 'alpha' ? '#101528' : '#0f1b18'
                      const posterPrimaryGlow = previewMode === 'alpha' ? p.accent : p.green
                      const posterSecondaryGlow = previewMode === 'alpha' ? p.green : p.accent
                      const posterInk = '#ffffff'
                      const posterSub = 'rgba(255,255,255,0.76)'
                      const posterRim = 'rgba(255,255,255,0.18)'
                      const posterGlass = 'rgba(255,255,255,0.09)'
                      return (
                        <View style={[styles.featureCard, { backgroundColor: posterBg, borderColor: posterRim }]}>
                          <View pointerEvents="none" style={[styles.posterGlowPrimary, { backgroundColor: posterPrimaryGlow }]} />
                          <View pointerEvents="none" style={[styles.posterGlowSecondary, { backgroundColor: posterSecondaryGlow }]} />
                          <View style={[styles.featurePreview, { borderBottomColor: 'rgba(255,255,255,0.09)' }]}>
                            {activeCard.preview === 'alpha-channel' ? (
                              <View style={[styles.channelPreviewGrid, { borderColor: posterRim, backgroundColor: posterGlass }]}>
                                {(['stable', 'alpha'] as const).map(track => {
                                  const selected = previewMode === track
                                  const accentColor = track === 'alpha' ? p.accent : p.green
                                  return (
                                    <View
                                      key={track}
                                      style={[
                                        styles.channelPreviewTile,
                                        {
                                          borderColor: selected ? accentColor : posterRim,
                                          backgroundColor: selected ? 'rgba(0,0,0,0.42)' : 'rgba(0,0,0,0.24)',
                                          opacity: selected ? 1 : 0.68,
                                        },
                                      ]}
                                    >
                                      <View style={styles.channelPreviewHead}>
                                        <View style={[styles.channelPreviewDot, { backgroundColor: accentColor }]} />
                                        <Text style={[styles.channelPreviewName, { color: posterInk }]}>
                                          {track === 'alpha' ? t('Alpha') : t('Stable')}
                                        </Text>
                                      </View>
                                      <Text numberOfLines={1} style={[styles.channelPreviewSub, { color: posterSub }]}>
                                        {track === 'alpha' ? t('Early features') : t('Tested releases')}
                                      </Text>
                                    </View>
                                  )
                                })}
                              </View>
                            ) : (
                              <View style={[styles.featurePreviewSurface, { backgroundColor: posterGlass, borderColor: posterRim }]}>
                                <View style={[styles.featurePreviewDot, { backgroundColor: p.accent }]} />
                                <View style={styles.featurePreviewLines}>
                                  <View style={[styles.featurePreviewBar, { backgroundColor: 'rgba(255,255,255,0.34)', width: '68%' }]} />
                                  <View style={[styles.featurePreviewBar, { backgroundColor: 'rgba(255,255,255,0.18)', width: '44%' }]} />
                                </View>
                              </View>
                            )}
                          </View>
                          <View style={styles.featureBody}>
                            <View style={styles.featureTop}>
                              <Text style={[styles.featureTitle, { color: posterInk }]}>{activeCard.title}</Text>
                              {channelStatus ? (
                                <View style={[styles.featureStatus, { backgroundColor: 'rgba(255,255,255,0.12)', borderColor: posterRim }]}>
                                  <Text style={[styles.featureStatusText, { color: previewMode === 'alpha' ? posterInk : p.green }]}>{channelStatus}</Text>
                                </View>
                              ) : null}
                              {cards.length > 1 ? (
                                <View style={styles.featureNav}>
                                  <Pressable
                                    accessibilityRole="button"
                                    disabled={cardIndex <= 0}
                                    onPress={() => setCardIndex(i => Math.max(0, i - 1))}
                                    style={[styles.featureNavBtn, { borderColor: posterRim, backgroundColor: posterGlass, opacity: cardIndex <= 0 ? 0.35 : 1 }]}
                                  >
                                    <Text style={{ color: posterInk, fontSize: 13 }}>‹</Text>
                                  </Pressable>
                                  <Pressable
                                    accessibilityRole="button"
                                    disabled={cardIndex >= cards.length - 1}
                                    onPress={() => setCardIndex(i => Math.min(cards.length - 1, i + 1))}
                                    style={[styles.featureNavBtn, { borderColor: posterRim, backgroundColor: posterGlass, opacity: cardIndex >= cards.length - 1 ? 0.35 : 1 }]}
                                  >
                                    <Text style={{ color: posterInk, fontSize: 13 }}>›</Text>
                                  </Pressable>
                                </View>
                              ) : null}
                            </View>
                            {activeCard.summary ? (
                              <Text style={[styles.featureSummary, { color: posterSub }]}>
                                {activeCard.summary}
                              </Text>
                            ) : null}
                            {canSwitchChannel && channelAction ? (
                              <View style={[styles.featureSeg, { backgroundColor: 'rgba(0,0,0,0.36)', borderColor: posterRim }]}>
                                {channelAction.options.map(option => {
                                  const selected = displayChannel === option.value
                                  return (
                                    <Pressable
                                      key={option.value}
                                      accessibilityRole="button"
                                      accessibilityState={{ selected, disabled: savingChannel }}
                                      disabled={savingChannel}
                                      onPress={() => void switchChannel(option.value)}
                                      style={[styles.featureSegBtn, selected && { backgroundColor: posterInk }]}
                                    >
                                      <Text style={[styles.featureSegText, { color: selected ? '#141414' : posterSub, fontWeight: selected ? '600' : '500' }]}>
                                        {option.label}
                                      </Text>
                                    </Pressable>
                                  )
                                })}
                              </View>
                            ) : channelAction ? (
                              <Pressable
                                accessibilityRole="link"
                                onPress={() => openExternal(RELEASES_URL)}
                                style={({ pressed }) => [styles.posterCta, { backgroundColor: posterInk, opacity: pressed ? 0.85 : 1 }]}
                              >
                                <Text style={[styles.posterCtaText, { color: '#141414' }]}>{`${t('View releases')} ↗`}</Text>
                              </Pressable>
                            ) : null}
                            {channelError ? <Text style={[type.caption, { color: p.danger }]}>{channelError}</Text> : null}
                          </View>
                        </View>
                      )
                    })()}
                    {cards.length > 1 ? (
                      <View style={styles.featureDots}>
                        {cards.map((c, idx) => (
                          <Pressable
                            key={c.id}
                            onPress={() => setCardIndex(idx)}
                            style={[
                              styles.featureDot,
                              {
                                backgroundColor: idx === Math.min(cardIndex, cards.length - 1) ? p.accent : p.line2,
                                width: idx === Math.min(cardIndex, cards.length - 1) ? 18 : 6,
                              },
                            ]}
                          />
                        ))}
                      </View>
                    ) : null}
                  </View>
                ) : null}
                <View style={styles.list}>
                  {block.items.map((item, idx) => (
                    <View key={`${entry.version}-${idx}`} style={styles.item}>
                      <View style={[styles.dot, { backgroundColor: p.accent }]} />
                      <Text style={[styles.itemText, { color: p.ink }]}>{item}</Text>
                    </View>
                  ))}
                </View>
                {block.outro ? <Text style={[type.caption, { color: p.ink3 }]}>{block.outro}</Text> : null}
              </View>
            ) : (
              <Text style={[type.small, { color: p.ink2 }]}>{t('No release notes for this version yet.')}</Text>
            )}
            {linkError ? <Text style={[type.caption, { color: p.danger }]}>{linkError}</Text> : null}
          </ScrollView>

          {entry && sponsor ? (
            <View style={[styles.sponsor, { backgroundColor: p.sidebar, borderColor: p.line2, marginHorizontal: 18, marginBottom: 12 }]}>
              <View style={styles.sponsorHead}>
                <Text style={[styles.sponsorTitle, { color: p.ink }]}>{sponsor.title}</Text>
                <View style={[styles.sponsorTag, { backgroundColor: p.tagBg }]}>
                  <Text style={[styles.sponsorTagText, { color: p.tagInk }]}>{t('Sponsored')}</Text>
                </View>
              </View>
              <Text style={[styles.sponsorBody, { color: p.ink2 }]}>{sponsor.body}</Text>
              {sponsorHref ? (
                <Pressable
                  accessibilityRole="link"
                  hitSlop={8}
                  onPress={() => openExternal(sponsorHref)}
                  style={({ pressed }) => [styles.sponsorLink, pressed && { opacity: 0.7 }]}
                >
                  <Text style={[styles.sponsorLinkText, { color: p.accent }]}>{`${sponsorLinkLabel} ↗`}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          <View style={[styles.footer, { borderTopColor: p.line }]}>
            <Pressable accessibilityRole="link" onPress={() => openExternal(RELEASES_URL)} style={styles.linkBtn}>
              <Text style={[type.caption, { color: p.ink2 }]}>{t('Full changelog')}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => closeMobileReleaseNotes()}
              style={({ pressed }) => [styles.primaryBtn, { backgroundColor: p.accent, opacity: pressed ? 0.85 : 1 }]}
            >
              <Text style={{ color: p.accentInk, fontSize: 14, fontWeight: '600' }}>{t('Got it')}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 16,
  },
  card: {
    width: '100%',
    maxWidth: 440,
    maxHeight: '82%',
    borderRadius: radius.dialog,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 18,
    paddingTop: 18,
    paddingBottom: 12,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flexGrow: 0,
  },
  bodyContent: {
    paddingHorizontal: 18,
    paddingBottom: 18,
    gap: 14,
  },
  section: {
    gap: 8,
  },
  intro: {
    fontSize: 13,
    lineHeight: 20,
  },
  featureWrap: {
    gap: 8,
  },
  featureCard: {
    position: 'relative',
    borderRadius: radius.dialog,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  posterGlowPrimary: {
    position: 'absolute',
    top: -64,
    right: -36,
    width: 196,
    height: 196,
    borderRadius: 999,
    opacity: 0.24,
  },
  posterGlowSecondary: {
    position: 'absolute',
    top: -48,
    left: -52,
    width: 164,
    height: 164,
    borderRadius: 999,
    opacity: 0.14,
  },
  featurePreview: {
    minHeight: 88,
    paddingHorizontal: 18,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  featurePreviewSurface: {
    width: '100%',
    maxWidth: 240,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  featurePreviewDot: {
    width: 14,
    height: 14,
    borderRadius: 7,
  },
  featurePreviewLines: {
    flex: 1,
    gap: 6,
  },
  featurePreviewBar: {
    height: 5,
    borderRadius: 999,
  },
  channelPreviewGrid: {
    width: '100%',
    maxWidth: 280,
    flexDirection: 'row',
    gap: 8,
    padding: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  channelPreviewTile: {
    flex: 1,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 3,
  },
  channelPreviewHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  channelPreviewDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  channelPreviewName: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '600',
  },
  channelPreviewSub: {
    fontSize: 10,
    lineHeight: 13,
  },
  featureBody: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 6,
  },
  featureTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  featureTitle: {
    flex: 1,
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '700',
  },
  featureStatus: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  featureStatusText: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '600',
  },
  featureSummary: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  featureSeg: {
    flexDirection: 'row',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 2,
    gap: 2,
    marginTop: 6,
  },
  featureSegBtn: {
    flex: 1,
    borderRadius: radius.pill,
    minHeight: 32,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  featureSegText: {
    fontSize: 12,
    lineHeight: 16,
  },
  posterCta: {
    alignSelf: 'flex-start',
    borderRadius: radius.pill,
    paddingHorizontal: 14,
    paddingVertical: 7,
    marginTop: 6,
  },
  posterCtaText: {
    fontSize: 12.5,
    lineHeight: 16,
    fontWeight: '600',
  },
  featureNav: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  featureNavBtn: {
    width: 24,
    height: 24,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  featureDots: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  featureDot: {
    height: 6,
    borderRadius: radius.pill,
  },
  list: {
    gap: 10,
  },
  item: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginTop: 8,
  },
  itemText: {
    flex: 1,
    fontSize: 14,
    lineHeight: 22,
  },
  sponsor: {
    borderRadius: radius.card,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 6,
  },
  sponsorHead: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 7,
  },
  sponsorTitle: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
  },
  sponsorTag: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.tag,
  },
  sponsorTagText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '500',
  },
  sponsorBody: {
    fontSize: 12,
    lineHeight: 18,
  },
  sponsorLink: {
    alignSelf: 'flex-start',
    paddingVertical: 4,
    marginTop: 2,
  },
  sponsorLinkText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  linkBtn: {
    paddingVertical: 6,
    paddingHorizontal: 4,
  },
  primaryBtn: {
    height: 36,
    paddingHorizontal: 20,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
