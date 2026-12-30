import * as Haptics from 'expo-haptics'
import { useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import type { QueuedMessage } from '../../connection.ts'
import { t } from '../../ui/i18n.ts'
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  FileIcon,
  ImageIcon,
  PencilIcon,
  QueueIcon,
  TrashIcon,
  WithdrawIcon,
} from '../../ui/icons.tsx'
import { type as typeScale, type Palette } from '../../ui/tokens.ts'
import {
  canSteerOrSendQueueRow,
  canWithdrawRow,
  editableQueueText,
  formatQueuePreview,
  isQueueListVisible,
  isSilentQueueError,
  queueAttachments,
  queueRowText,
  resolveQueueErrorMessage,
  type QueueActionKind,
} from './queued-messages-model.ts'

export type QueueUpdateAction =
  | { kind: 'remove' }
  | { kind: 'edit'; text: string }
  | { kind: 'steer' }
  | { kind: 'send' }

export interface QueueUpdateOutcome {
  accepted?: boolean
  code?: string
  message?: string
}

// Compact queued-messages body rendered inside the canonical DeepViewCard tail
// carrier. Matches desktop QueueDockPresenter: 1 row renders directly, 2+ rows
// collapse behind an expandable count header, previews mask secrets, and every
// control meets the 44x44 logical pixel touch-target minimum.
export function QueuedMessagesBody({
  queue,
  running,
  canSteer = running,
  canSendIdle,
  mutable = true,
  onUpdate,
  onWithdraw,
  onError,
  p,
}: {
  queue: readonly QueuedMessage[]
  running: boolean
  canSteer?: boolean
  canSendIdle: boolean
  mutable?: boolean
  onUpdate: (itemId: string, action: QueueUpdateAction) => Promise<QueueUpdateOutcome | void>
  onWithdraw?: (text: string) => void
  onError?: (message: string) => void
  p: Palette
}) {
  const rowCount = queue.length
  const [collapsed, setCollapsed] = useState(true)
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const busyRef = useRef(false)

  useEffect(() => {
    if (rowCount === 0 && !collapsed) setCollapsed(true)
    if (editing !== null && (!mutable || !queue.some(row => row.id === editing.id && row.moving !== true))) {
      setEditing(null)
    }
  }, [collapsed, editing, mutable, queue, rowCount])

  if (rowCount === 0) return null

  const interactionActive = mutable && (editing !== null || busyId !== null)
  const expanded = !collapsed || interactionActive
  const listVisible = isQueueListVisible(rowCount, collapsed, interactionActive)

  const applyAction = async (itemId: string, action: QueueUpdateAction, failureMessage: string) => {
    if (busyRef.current) return { settled: false, accepted: false }
    busyRef.current = true
    setBusyId(itemId)
    try {
      const result = await onUpdate(itemId, action)
      if (result && result.accepted === false) {
        const silent = isSilentQueueError(result.code, action.kind as QueueActionKind)
        if (!silent) onError?.(resolveQueueErrorMessage(result, failureMessage))
        return { settled: silent, accepted: false }
      }
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
      return { settled: true, accepted: result?.accepted !== false }
    } catch (failure) {
      const code = (failure as { code?: string })?.code
      const silent = isSilentQueueError(code, action.kind as QueueActionKind)
      if (!silent) onError?.(resolveQueueErrorMessage(failure, failureMessage))
      return { settled: silent, accepted: false }
    } finally {
      busyRef.current = false
      setBusyId(current => (current === itemId ? null : current))
    }
  }

  const withdrawRow = async (row: QueuedMessage) => {
    const text = queueRowText(row.content)
    const outcome = await applyAction(
      row.id,
      { kind: 'remove' },
      t('Couldn’t delete the queued message — it may have started already.'),
    )
    if (outcome.accepted && text !== '') onWithdraw?.(text)
  }

  const saveEdit = async () => {
    if (editing === null || editing.text.trim() === '') return
    const outcome = await applyAction(
      editing.id,
      { kind: 'edit', text: editing.text },
      t('Couldn’t edit the queued message — it may have started already.'),
    )
    if (outcome.settled) setEditing(null)
  }

  return (
    <View style={styles.root}>
      {rowCount > 1 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          disabled={interactionActive}
          onPress={() => setCollapsed(prev => !prev)}
          style={styles.header}
        >
          <QueueIcon size={15} color={p.ink3} />
          <Text numberOfLines={1} style={[typeScale.small, styles.headerCount, { color: p.ink }]}>
            {t('{n} queued messages', { n: rowCount })}
          </Text>
          {expanded ? <ChevronDownIcon size={15} color={p.ink3} /> : <ChevronUpIcon size={15} color={p.ink3} />}
        </Pressable>
      ) : null}
      {listVisible ? (
        <ScrollView style={styles.list} keyboardShouldPersistTaps="handled" nestedScrollEnabled>
          {queue.map((row, index) => {
            const attachments = queueAttachments(row.content)
            const editableText = editableQueueText(row.content)
            const plain = queueRowText(row.content)
            const preview = formatQueuePreview(plain)
            const withdrawable = canWithdrawRow(row)
            const isEditing = editing?.id === row.id
            const disabled = busyId !== null || row.moving === true
            const canSteerOrSend = canSteerOrSendQueueRow(running, canSteer, canSendIdle)

            return (
              <View
                key={row.id}
                style={[
                  styles.row,
                  (index > 0 || rowCount > 1) && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.line },
                ]}
              >
                {rowCount === 1 ? (
                  <View style={styles.leadIcon}>
                    <QueueIcon size={15} color={p.ink3} />
                  </View>
                ) : null}
                {isEditing ? (
                  <TextInput
                    value={editing.text}
                    onChangeText={next => setEditing({ id: row.id, text: next })}
                    accessibilityLabel={t('Edit queued message')}
                    multiline
                    autoFocus
                    style={[typeScale.small, styles.editInput, { color: p.ink, borderColor: p.line2, backgroundColor: p.main }]}
                  />
                ) : (
                  <View style={styles.contentWrap}>
                    {attachments.length > 0 ? (
                      <View style={styles.attachments}>
                        {(() => {
                          const first = attachments[0]
                          const extraCount = attachments.length - 1
                          return (
                            <>
                              <View
                                key={`${first.attachment.attachmentId ?? first.attachment.name ?? 0}:0`}
                                style={[styles.chip, { backgroundColor: p.main, borderColor: p.line }]}
                              >
                                {first.type === 'image'
                                  ? <ImageIcon size={13} color={p.ink3} />
                                  : <FileIcon size={13} color={p.ink3} />}
                                <Text numberOfLines={1} style={[typeScale.caption, styles.chipLabel, { color: p.ink2 }]}>
                                  {first.type === 'image' ? t('Queued image') : (first.attachment.name ?? t('Files'))}
                                </Text>
                              </View>
                              {extraCount > 0 ? (
                                <View style={[styles.chip, styles.chipExtra, { backgroundColor: p.main, borderColor: p.line }]}>
                                  <Text numberOfLines={1} style={[typeScale.caption, { color: p.ink2 }]}>
                                    +{extraCount}
                                  </Text>
                                </View>
                              ) : null}
                            </>
                          )
                        })()}
                      </View>
                    ) : null}
                    {preview !== '' ? (
                      <Text numberOfLines={1} style={[typeScale.small, { color: p.ink2, flexShrink: 1 }]}>
                        {preview}
                      </Text>
                    ) : null}
                  </View>
                )}
                {mutable ? (
                  <View style={styles.actions}>
                    {isEditing ? (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('Save queued message')}
                          disabled={disabled || editing.text.trim() === ''}
                          onPress={() => void saveEdit()}
                          style={[styles.actionBtn, (disabled || editing.text.trim() === '') && styles.actionDisabled]}
                        >
                          <CheckIcon size={16} color={p.accent} />
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('Cancel editing')}
                          disabled={disabled}
                          onPress={() => setEditing(null)}
                          style={[styles.actionBtn, disabled && styles.actionDisabled]}
                        >
                          <CloseIcon size={16} color={p.ink2} />
                        </Pressable>
                      </>
                    ) : (
                      <>
                        {typeof onWithdraw === 'function' ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('Withdraw to input')}
                            disabled={disabled || !withdrawable}
                            onPress={() => void withdrawRow(row)}
                            style={[styles.actionBtn, (disabled || !withdrawable) && styles.actionDisabled]}
                          >
                            <WithdrawIcon size={15} color={p.ink2} />
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('Edit queued message')}
                          disabled={disabled || editableText === null}
                          onPress={() => { if (editableText !== null) setEditing({ id: row.id, text: editableText }) }}
                          style={[styles.actionBtn, (disabled || editableText === null) && styles.actionDisabled]}
                        >
                          <PencilIcon size={15} color={p.ink2} />
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('Delete queued message')}
                          disabled={disabled}
                          onPress={() => void applyAction(
                            row.id,
                            { kind: 'remove' },
                            t('Couldn’t delete the queued message — it may have started already.'),
                          )}
                          style={[styles.actionBtn, disabled && styles.actionDisabled]}
                        >
                          <TrashIcon size={15} color={p.ink2} />
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={running || !canSendIdle ? t('Steer queued message') : t('Send queued message')}
                          disabled={disabled || !canSteerOrSend}
                          onPress={() => void applyAction(
                            row.id,
                            { kind: running ? 'steer' : 'send' },
                            running
                              ? t('Couldn’t steer the queued message. Try again.')
                              : t('Couldn’t send the queued message. Try again.'),
                          )}
                          style={[styles.actionBtn, (disabled || !canSteerOrSend) && styles.actionDisabled]}
                        >
                          <ArrowUpIcon size={15} color={p.accent} />
                        </Pressable>
                      </>
                    )}
                  </View>
                ) : null}
              </View>
            )
          })}
        </ScrollView>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    marginVertical: -6,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
  },
  headerCount: {
    flex: 1,
    fontWeight: '500',
  },
  list: {
    maxHeight: 200,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    marginRight: -10,
  },
  leadIcon: {
    marginRight: 8,
  },
  contentWrap: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 6,
  },
  attachments: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 1,
    minWidth: 0,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 1,
    minWidth: 0,
    height: 24,
    paddingHorizontal: 6,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipLabel: {
    flexShrink: 1,
    maxWidth: 92,
  },
  chipExtra: {
    flexShrink: 0,
  },
  editInput: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    maxHeight: 110,
    marginVertical: 2,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
  },
  actionBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionDisabled: {
    opacity: 0.35,
  },
})
