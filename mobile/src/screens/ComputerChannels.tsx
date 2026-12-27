import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import type { ClientPlatformHooks, ClientPlatformOs, StoredChannelEntry } from '../../../link/src/index.ts'
import { clientChannelRegistry } from '../channels/registry.ts'
import { openAndroidRelaySocket } from '../channels/ws-link.ts'
import { ComputersCtx } from '../nav/computers.ts'
import { confirmDanger } from '../nav/sheet.tsx'
import {
  listComputers,
  loadIdentity,
  removeLocalChannel,
  setChannelLocalEnabled,
  setLocalChannelOrder,
  upsertLocalChannel,
  type SavedComputer,
} from '../store.ts'
import { useTeam } from '../team/context.tsx'
import { getNetworkSnapshot } from '../team/network-state'
import { t } from '../ui/i18n.ts'
import { ArrowDownIcon, ArrowUpIcon } from '../ui/icons.tsx'
import { radius, type as typeScale, useTheme } from '../ui/tokens.ts'
import {
  addLocalChannel,
  deleteLocalChannel,
  formatChannelBrief,
  formatChannelSubtitle,
  isChannelEffectivelyEnabled,
  reorderChannel,
  resolveDisplayChannels,
  runSequentialChannelProbe,
  toggleChannelEnabled,
  validateAndBuildLocalChannel,
  type ChannelMutationContext,
  type ChannelProbeView,
  type ChannelStoreOps,
} from './computer-channels-model.ts'
import { SettingsBack, SettingsRow, SettingsScreen, SettingsSection } from './settings-primitives.tsx'

const STORE_OPS: ChannelStoreOps = {
  setLocalChannelOrder,
  setChannelLocalEnabled,
  upsertLocalChannel,
  removeLocalChannel,
}

function currentPlatformOs(): ClientPlatformOs {
  if (Platform.OS === 'android') return 'android'
  if (Platform.OS === 'ios') return 'ios'
  return 'web'
}

export function ComputerChannels({ route, navigation }: any) {
  const { p } = useTheme()
  const { online, error, authError, activeChannel, computer: activeComputer, onChannelsMutated, reconnectNow } = useTeam()
  const actions = useContext(ComputersCtx)
  const hostDeviceId = String(route?.params?.hostDeviceId ?? activeComputer?.hostDeviceId ?? '')
  const isActiveHost = hostDeviceId !== '' && hostDeviceId === activeComputer?.hostDeviceId

  const [savedComputer, setSavedComputer] = useState<SavedComputer | null>(() =>
    isActiveHost && activeComputer ? activeComputer : null,
  )
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [probes, setProbes] = useState<Record<string, ChannelProbeView>>({})
  const [adding, setAdding] = useState(false)
  const [labelDraft, setLabelDraft] = useState('')
  const [urlDraft, setUrlDraft] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const [mutationError, setMutationError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const probeAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      probeAbortRef.current?.abort()
      probeAbortRef.current = null
    }
  }, [])

  const loadTarget = useCallback(async () => {
    if (hostDeviceId === '') {
      if (mountedRef.current) {
        setSavedComputer(null)
        setLoaded(true)
      }
      return
    }
    try {
      const { computers } = await listComputers()
      const found = computers.find(item => item.hostDeviceId === hostDeviceId)
      if (!mountedRef.current) return
      if (found !== undefined) {
        setSavedComputer(found)
      } else if (activeComputer?.hostDeviceId === hostDeviceId) {
        setSavedComputer(activeComputer)
      } else {
        setSavedComputer(null)
      }
      setLoaded(true)
    } catch {
      if (!mountedRef.current) return
      if (activeComputer?.hostDeviceId === hostDeviceId) {
        setSavedComputer(activeComputer)
      }
      setLoaded(true)
    }
  }, [hostDeviceId, activeComputer])

  useEffect(() => {
    void loadTarget()
  }, [loadTarget, activeChannel, online])

  useEffect(() => {
    if (typeof navigation?.addListener !== 'function') return
    return navigation.addListener('focus', () => {
      void loadTarget()
    })
  }, [navigation, loadTarget])

  const displayChannels = useMemo(
    () => (savedComputer ? resolveDisplayChannels(savedComputer) : []),
    [savedComputer],
  )

  const activeStoredChannel = useMemo(
    () => (isActiveHost && activeChannel ? displayChannels.find(ch => ch.id === activeChannel.id) : undefined),
    [isActiveHost, activeChannel, displayChannels],
  )

  const activeRttMs = activeStoredChannel?.lastAttempt?.ok === true && typeof activeStoredChannel.lastAttempt.rttMs === 'number'
    ? Math.max(0, Math.round(activeStoredChannel.lastAttempt.rttMs))
    : undefined

  const mutationContext = useCallback((): ChannelMutationContext => ({
    hostDeviceId,
    activeHostDeviceId: activeComputer?.hostDeviceId ?? null,
    activeChannelId: activeChannel?.id ?? null,
    store: STORE_OPS,
    onChannelsMutated,
    reconnectNow,
    reloadComputers: actions.reload,
  }), [hostDeviceId, activeComputer?.hostDeviceId, activeChannel?.id, onChannelsMutated, reconnectNow, actions.reload])

  const runMutation = useCallback(async (task: () => Promise<SavedComputer | undefined>) => {
    if (busy) return
    setBusy(true)
    setMutationError(null)
    try {
      const updated = await task()
      if (mountedRef.current && updated !== undefined) {
        setSavedComputer(updated)
      }
    } catch (failure) {
      if (mountedRef.current) {
        setMutationError(t(failure instanceof Error ? failure.message : String(failure)))
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [busy])

  const handleMove = useCallback((index: number, delta: -1 | 1) => {
    void runMutation(() => reorderChannel(displayChannels, index, delta, mutationContext()))
  }, [displayChannels, mutationContext, runMutation])

  const clearProbeEntry = useCallback((channelId: string) => {
    setProbes(prev => {
      if (!(channelId in prev)) return prev
      const next = { ...prev }
      delete next[channelId]
      return next
    })
  }, [])

  const handleToggle = useCallback((ch: StoredChannelEntry, nextEnabled: boolean) => {
    clearProbeEntry(ch.id)
    void runMutation(() => toggleChannelEnabled(ch.id, nextEnabled, mutationContext()))
  }, [clearProbeEntry, mutationContext, runMutation])

  const handleRemove = useCallback((ch: StoredChannelEntry) => {
    confirmDanger(t('Remove {name}?', { name: t(ch.label) }), t('Remove'), () => {
      clearProbeEntry(ch.id)
      void runMutation(() => deleteLocalChannel(ch.id, mutationContext()))
    })
  }, [clearProbeEntry, mutationContext, runMutation])

  const handleAddLocal = useCallback(async () => {
    if (busy || !savedComputer) return
    const wsDriver = clientChannelRegistry.get('ws-link')
    const validated = validateAndBuildLocalChannel(
      { url: urlDraft, label: labelDraft },
      {
        platformOs: currentPlatformOs(),
        existingIds: displayChannels.map(ch => ch.id),
        ...(wsDriver !== undefined ? { driver: wsDriver } : {}),
      },
    )
    if (!validated.ok) {
      setFormError(validated.message)
      return
    }
    setFormError(null)
    setBusy(true)
    setMutationError(null)
    try {
      const updated = await addLocalChannel(validated.channel, mutationContext())
      if (!mountedRef.current) return
      if (updated !== undefined) setSavedComputer(updated)
      setLabelDraft('')
      setUrlDraft('')
      setAdding(false)
    } catch (failure) {
      if (mountedRef.current) {
        setFormError(t(failure instanceof Error ? failure.message : String(failure)))
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [busy, savedComputer, urlDraft, labelDraft, displayChannels, mutationContext])

  const handleTestOrder = useCallback(async () => {
    if (testing) {
      probeAbortRef.current?.abort()
      probeAbortRef.current = null
      setTesting(false)
      return
    }
    if (!savedComputer || displayChannels.length === 0) return

    const controller = new AbortController()
    probeAbortRef.current = controller
    setTesting(true)
    setProbes({})
    setMutationError(null)

    try {
      const [identity, network] = await Promise.all([loadIdentity(), getNetworkSnapshot()])
      if (!mountedRef.current || controller.signal.aborted) return

      const os = currentPlatformOs()
      const pageLocation = os === 'web' && typeof globalThis.location === 'object' && globalThis.location !== null
        ? globalThis.location
        : undefined
      const platform: ClientPlatformHooks = {
        os,
        ...(pageLocation !== undefined ? { pageProtocol: pageLocation.protocol, pageHostname: pageLocation.hostname } : {}),
        ...(os === 'android' ? { createSocket: openAndroidRelaySocket } : {}),
      }

      await runSequentialChannelProbe({
        channels: displayChannels,
        hostDeviceId: savedComputer.hostDeviceId,
        hostKey: savedComputer.hostKey,
        identity,
        registry: clientChannelRegistry,
        network,
        platform,
        signal: controller.signal,
        onProgress: view => {
          if (!mountedRef.current) return
          setProbes(prev => ({ ...prev, [view.channelId]: view }))
        },
      })
    } catch (failure) {
      if (mountedRef.current && !controller.signal.aborted) {
        setMutationError(t(failure instanceof Error ? failure.message : String(failure)))
      }
    } finally {
      if (probeAbortRef.current === controller) probeAbortRef.current = null
      if (mountedRef.current) setTesting(false)
    }
  }, [testing, savedComputer, displayChannels])

  const title = savedComputer ? (savedComputer.name || savedComputer.server) : t('Channels')
  const statusLabel = !isActiveHost
    ? t('Not connected')
    : online
      ? t('Connected')
      : authError
        ? t('Sign in required')
        : t('Connecting…')
  const statusColor = !isActiveHost
    ? p.ink3
    : online
      ? p.green
      : authError
        ? p.danger
        : p.ink2

  const probeToneColor = (tone: ChannelProbeView['tone']) => {
    if (tone === 'ok') return p.green
    if (tone === 'warn') return p.star
    if (tone === 'danger') return p.danger
    return p.ink3
  }

  return (
    <SettingsScreen>
      <SettingsBack title={title} onBack={() => navigation.goBack()} />
      <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
        {!savedComputer ? (
          <SettingsSection label={t('Overview')}>
            <SettingsRow label={loaded ? t('Computer not found.') : t('Loading…')} />
          </SettingsSection>
        ) : (
          <>
            <SettingsSection label={t('Overview')}>
              <SettingsRow label={t('Status')} value={statusLabel} valueColor={statusColor} />
              {isActiveHost && online && activeChannel ? (
                <SettingsRow label={t('Active channel')} value={formatChannelBrief(activeChannel)} />
              ) : null}
              {isActiveHost && online && activeRttMs !== undefined ? (
                <SettingsRow label={t('Latency')} value={`${activeRttMs} ms`} />
              ) : null}
              {!isActiveHost ? (
                <SettingsRow label={t('Switch to this computer')} onPress={() => actions.switchTo(savedComputer.hostDeviceId)} />
              ) : null}
              {isActiveHost && !online && error ? (
                <View style={styles.noteRow}>
                  <Text style={[typeScale.small, { color: p.danger }]} accessibilityRole="alert">{error}</Text>
                </View>
              ) : null}
            </SettingsSection>

            <SettingsSection label={t('Fallback order')}>
              {displayChannels.length === 0 ? (
                <SettingsRow label={t('No channels configured')} />
              ) : (
                displayChannels.map((ch, index) => {
                  const enabled = isChannelEffectivelyEnabled(ch)
                  const inUse = isActiveHost && online && activeChannel?.id === ch.id
                  const probe = probes[ch.id]
                  const label = t(ch.label)
                  return (
                    <View key={ch.id} style={styles.channelRow}>
                      <View style={styles.channelTop}>
                        <View style={styles.channelCopy}>
                          <View style={styles.titleLine}>
                            <Text
                              style={[
                                typeScale.settingsRow,
                                { color: enabled ? p.ink : p.ink3, fontWeight: inUse ? '600' : '400', flexShrink: 1 },
                              ]}
                              numberOfLines={1}
                            >
                              {index + 1}. {label}
                            </Text>
                            {inUse ? (
                              <Text style={[typeScale.caption, { color: p.green, fontWeight: '600' }]}>{t('In use')}</Text>
                            ) : null}
                          </View>
                          <Text style={[typeScale.small, { color: p.ink3, marginTop: 2 }]} numberOfLines={2}>
                            {formatChannelSubtitle(ch)}
                          </Text>
                          {probe !== undefined ? (
                            <Text style={[typeScale.small, { color: probeToneColor(probe.tone), marginTop: 3 }]} numberOfLines={2}>
                              {probe.text}
                            </Text>
                          ) : null}
                        </View>
                        <Switch
                          accessibilityLabel={t('Enable {name}', { name: label })}
                          value={enabled}
                          disabled={busy}
                          onValueChange={next => handleToggle(ch, next)}
                          trackColor={{ false: p.line2, true: p.accent }}
                          thumbColor={p.knob}
                        />
                      </View>
                      <View style={styles.channelControls}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('Move {name} up', { name: label })}
                          disabled={busy || index === 0}
                          onPress={() => handleMove(index, -1)}
                          style={({ pressed }) => [
                            styles.controlBtn,
                            { backgroundColor: pressed ? p.line : p.hover, opacity: busy || index === 0 ? 0.35 : 1 },
                          ]}
                        >
                          <ArrowUpIcon size={15} color={p.ink2} />
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('Move {name} down', { name: label })}
                          disabled={busy || index === displayChannels.length - 1}
                          onPress={() => handleMove(index, 1)}
                          style={({ pressed }) => [
                            styles.controlBtn,
                            { backgroundColor: pressed ? p.line : p.hover, opacity: busy || index === displayChannels.length - 1 ? 0.35 : 1 },
                          ]}
                        >
                          <ArrowDownIcon size={15} color={p.ink2} />
                        </Pressable>
                        {ch.source === 'local' ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('Remove {name}', { name: label })}
                            disabled={busy}
                            onPress={() => handleRemove(ch)}
                            style={({ pressed }) => [
                              styles.removeBtn,
                              { backgroundColor: pressed ? p.line : p.hover, opacity: busy ? 0.4 : 1 },
                            ]}
                          >
                            <Text style={[typeScale.small, { color: p.danger, fontWeight: '500' }]}>{t('Remove')}</Text>
                          </Pressable>
                        ) : null}
                      </View>
                    </View>
                  )
                })
              )}
            </SettingsSection>

            {mutationError !== null ? (
              <Text style={[typeScale.small, styles.errorText, { color: p.danger }]} accessibilityRole="alert">
                {mutationError}
              </Text>
            ) : null}

            <SettingsSection label={t('Actions')}>
              <SettingsRow
                label={testing ? t('Cancel test') : t('Test order')}
                value={testing ? t('Testing…') : undefined}
                end={testing ? <ActivityIndicator size="small" color={p.ink3} /> : undefined}
                onPress={displayChannels.length > 0 ? () => void handleTestOrder() : undefined}
              />
              <SettingsRow
                label={adding ? t('Cancel adding channel') : t('Add local / companion channel')}
                onPress={() => {
                  setAdding(prev => !prev)
                  setFormError(null)
                }}
              />
              {isActiveHost && reconnectNow !== undefined ? (
                <SettingsRow label={t('Reconnect now')} onPress={reconnectNow} />
              ) : null}
            </SettingsSection>

            {adding ? (
              <>
                <SettingsSection label={t('Add local / companion channel')}>
                  <View style={styles.inputRow}>
                    <TextInput
                      accessibilityLabel={t('Label')}
                      style={[typeScale.settingsRow, styles.input, { color: p.ink }]}
                      value={labelDraft}
                      onChangeText={setLabelDraft}
                      placeholder={t('Label (optional, e.g. ADB USB)')}
                      placeholderTextColor={p.ink3}
                      editable={!busy}
                    />
                  </View>
                  <View style={styles.inputRow}>
                    <TextInput
                      accessibilityLabel={t('URL')}
                      style={[typeScale.settingsRow, styles.input, { color: p.ink }]}
                      value={urlDraft}
                      onChangeText={text => {
                        setUrlDraft(text)
                        if (formError !== null) setFormError(null)
                      }}
                      placeholder="ws://127.0.0.1:8789/v1/link"
                      placeholderTextColor={p.ink3}
                      autoCapitalize="none"
                      autoCorrect={false}
                      keyboardType="url"
                      editable={!busy}
                    />
                  </View>
                </SettingsSection>
                {formError !== null ? (
                  <Text style={[typeScale.small, styles.errorText, { color: p.danger }]} accessibilityRole="alert">
                    {formError}
                  </Text>
                ) : null}
                <View style={styles.formActions}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy || urlDraft.trim() === ''}
                    accessibilityState={{ disabled: busy || urlDraft.trim() === '' }}
                    onPress={() => void handleAddLocal()}
                    style={({ pressed }) => [
                      styles.cta,
                      { backgroundColor: p.accent, opacity: busy || urlDraft.trim() === '' ? 0.45 : pressed ? 0.85 : 1 },
                    ]}
                  >
                    <Text style={[typeScale.settingsRow, { color: p.accentInk, fontWeight: '600' }]}>{t('Add channel')}</Text>
                  </Pressable>
                </View>
              </>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  )
}

const styles = StyleSheet.create({
  scrollContent: { paddingBottom: 40 },
  noteRow: { paddingHorizontal: 16, paddingVertical: 10 },
  channelRow: { paddingHorizontal: 16, paddingVertical: 12, gap: 8 },
  channelTop: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  channelCopy: { flex: 1, minWidth: 0 },
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  channelControls: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  controlBtn: { minWidth: 44, minHeight: 44, borderRadius: radius.input, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  removeBtn: { minHeight: 44, borderRadius: radius.input, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center', marginLeft: 'auto' },
  inputRow: { paddingHorizontal: 16, paddingVertical: 6, minHeight: 50, justifyContent: 'center' },
  input: { minHeight: 44, paddingVertical: 6 },
  formActions: { paddingHorizontal: 18, marginTop: 14 },
  cta: { minHeight: 48, borderRadius: radius.pill, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  errorText: { paddingHorizontal: 18, marginTop: 10 },
})
