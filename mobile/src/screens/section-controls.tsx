import { useRef, useState } from 'react'
import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import { canCallEndpoint } from '../../../ds-bot/src/shared/browser-endpoints.js'
import type { TeamState } from '../connection.ts'
import { DEMO, useTeam } from '../team/context.tsx'
import { agentName, isSectionColor, sectionCandidates, sectionRequest, SECTION_COLORS, SECTION_NAME_MAX, type SectionAction, type SectionColor, type TeamSection } from '../team/sections.ts'
import { BottomSheet, SheetRow } from '../ui/bottom-sheet.tsx'
import { Button, ButtonRow, ErrorNote, InputRow, Row } from '../ui/form.tsx'
import { t } from '../ui/i18n.ts'
import { roomTitle } from '../ui/phrases.ts'
import { inkColor, type as typeScale, useTheme } from '../ui/tokens.ts'

export const canEditSections = (team: TeamState | null) =>
  team !== null && !team.readOnly && (DEMO || canCallEndpoint('section-save', Platform.OS))

export const sectionName = (section: TeamSection) => section.name || t('New section')

const COLORS = { blue: 'Blue', orange: 'Orange', green: 'Green', violet: 'Violet', rose: 'Rose' } as const

export function SectionDot({ color }: { color?: string | null }) {
  const { dark } = useTheme()
  return isSectionColor(color) ? <View style={[styles.dot, { backgroundColor: inkColor(color, dark) }]} /> : null
}

export function useSectionWrite() {
  const { team, call, refresh } = useTeam()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const run = async (action: SectionAction) => {
    if (inFlight.current || !canEditSections(team)) return false
    const request = sectionRequest(team, action)
    if (!request) return false
    inFlight.current = true
    setBusy(true)
    setError(null)
    try {
      await call(request.endpoint, request.payload)
      refresh?.()
      return true
    } catch (failure) {
      setError(t(failure instanceof Error ? failure.message : String(failure)))
      return false
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }
  return { run, busy, error, clearError: () => setError(null) }
}

export function SectionEditor({ section, onSave, busy, disabled }: {
  section?: TeamSection; onSave: (name: string, color: SectionColor | null) => void; busy: boolean; disabled: boolean
}) {
  const { p } = useTheme()
  const [name, setName] = useState(section?.name ?? '')
  const [color, setColor] = useState<SectionColor | null>(isSectionColor(section?.color) ? section.color : null)
  return (
    <>
      <ScrollView style={styles.scroll} keyboardShouldPersistTaps="handled">
        <InputRow label={t('Name')} accessibilityLabel={t('Name')} maxLength={SECTION_NAME_MAX} value={name} onChangeText={setName} disabled={disabled} />
        <Text style={[typeScale.small, styles.note, { color: p.ink3 }]}>{t('Section color')}</Text>
        <View accessibilityRole="radiogroup">
          <SheetRow role="radio" label={t('None')} checked={color === null} disabled={disabled} onPress={() => setColor(null)} />
          {SECTION_COLORS.map(value => (
            <SheetRow key={value} role="radio" icon={<SectionDot color={value} />} label={t(COLORS[value])}
              checked={color === value} disabled={disabled} onPress={() => setColor(value)} />
          ))}
        </View>
      </ScrollView>
      <ButtonRow><Button variant="primary" label={t('Save')} busy={busy} disabled={disabled || name.trim() === ''} onPress={() => onSave(name, color)} /></ButtonRow>
    </>
  )
}

export function SectionMenu({ id, onClose }: { id: string | null; onClose: () => void }) {
  const { team } = useTeam()
  const { p } = useTheme()
  const { run, busy, error, clearError } = useSectionWrite()
  const [mode, setMode] = useState<'menu' | 'edit' | 'members' | 'delete'>('menu')
  const [changes, setChanges] = useState<ReadonlyMap<string, boolean>>(new Map())
  const sections = team?.sections ?? []
  const index = sections.findIndex(section => section.id === id)
  const section = sections[index]
  const disabled = busy || !canEditSections(team)
  const close = () => { onClose(); setMode('menu'); clearError(); setChanges(new Map()) }
  const save = async (action: SectionAction) => { if (await run(action)) close() }
  const hasChanges = id !== null && sectionRequest(team, { type: 'members', id, changes }) !== null
  const candidates = mode === 'members' ? sectionCandidates(team) : []
  return (
    <BottomSheet visible={section !== undefined && canEditSections(team)} locked={busy} onClose={close}
      title={mode === 'edit' ? t('Rename section') : mode === 'members' ? t('Manage members') : mode === 'delete' ? t('Ungroup section') : section && sectionName(section)}>
      {section && mode === 'menu' ? <>
        <SheetRow label={t('Rename section')} disabled={disabled} onPress={() => setMode('edit')} />
        <SheetRow label={t('Manage members')} disabled={disabled} onPress={() => setMode('members')} />
        <SheetRow label={t('Move section up')} disabled={disabled || index === 0} onPress={() => void save({ type: 'order', id: section.id, step: -1 })} />
        <SheetRow label={t('Move section down')} disabled={disabled || index === sections.length - 1} onPress={() => void save({ type: 'order', id: section.id, step: 1 })} />
        <SheetRow label={t('Ungroup section')} danger disabled={disabled} onPress={() => setMode('delete')} />
      </> : null}
      {section && mode === 'edit' ? <SectionEditor key={section.id} section={section} busy={busy} disabled={disabled}
        onSave={(name, color) => void save({ type: 'save', id: section.id, name, color })} /> : null}
      {section && mode === 'members' ? <>
        <ScrollView style={styles.scroll}>
          {candidates.length === 0 ? <Text style={[typeScale.small, styles.note, { color: p.ink2 }]}>{t('No conversations to move')}</Text> : null}
          {candidates.map(entry => {
            const { item } = entry
            const inSection = item.sectionId === section.id
            const checked = changes.get(item.id) ?? inSection
            const from = sections.find(other => other.id !== section.id && other.id === item.sectionId)
            const label = entry.kind === 'room' ? roomTitle(entry.item) : entry.kind === 'agent' ? agentName(entry.item) : entry.item.name
            return <SheetRow key={item.id} role="checkbox" label={label} hint={from && sectionName(from)} checked={checked} disabled={disabled}
              onPress={() => setChanges(prev => {
                const next = new Map(prev)
                const wanted = !(prev.get(item.id) ?? inSection)
                if (wanted === inSection) next.delete(item.id)
                else next.set(item.id, wanted)
                return next
              })} />
          })}
        </ScrollView>
        <ButtonRow><Button variant="primary" label={t('Save')} busy={busy} disabled={disabled || !hasChanges}
          onPress={() => void save({ type: 'members', id: section.id, changes })} /></ButtonRow>
      </> : null}
      {section && mode === 'delete' ? <>
        <Text style={[typeScale.rowPreview, styles.note, { color: p.ink2 }]}>{t('Conversations in {name} will return to the ungrouped list.', { name: sectionName(section) })}</Text>
        <ButtonRow>
          <Button label={t('Cancel')} disabled={busy} onPress={() => setMode('menu')} />
          <Button label={t('Ungroup section')} variant="danger" busy={busy} disabled={disabled} onPress={() => void save({ type: 'delete', id: section.id })} />
        </ButtonRow>
      </> : null}
      <ErrorNote text={error} />
    </BottomSheet>
  )
}

export function SectionPicker({ id, onClose, disabled = false }: { id: string | null; onClose: () => void; disabled?: boolean }) {
  const { team } = useTeam()
  const { run, busy, error, clearError } = useSectionWrite()
  const entry = sectionCandidates(team).find(({ item }) => item.id === id)
  const sections = team?.sections ?? []
  const current = sections.find(section => section.id === entry?.item.sectionId)
  const close = () => { clearError(); onClose() }
  const pick = async (sectionId: string | null) => {
    if (!entry || disabled) return
    if ((current?.id ?? null) === sectionId) close()
    else if (await run({ type: 'move', id: entry.item.id, sectionId })) close()
  }
  return (
    <BottomSheet title={t('Move to section')} visible={entry !== undefined && !disabled && canEditSections(team)} locked={busy} onClose={close}>
      <ScrollView style={styles.scroll} accessibilityRole="radiogroup">
        <SheetRow role="radio" label={t('Ungrouped')} checked={!current} disabled={busy} onPress={() => void pick(null)} />
        {sections.map(section => <SheetRow key={section.id} role="radio" label={sectionName(section)} icon={<SectionDot color={section.color} />}
          checked={section.id === current?.id} disabled={busy} onPress={() => void pick(section.id)} />)}
      </ScrollView>
      <ErrorNote text={error} />
    </BottomSheet>
  )
}

export function SectionSetting({ id, sectionId, disabled }: { id: string; sectionId?: string; disabled: boolean }) {
  const { team } = useTeam()
  const [open, setOpen] = useState(false)
  if (!sectionCandidates(team).some(({ item }) => item.id === id)) return null
  const current = team?.sections?.find(section => section.id === sectionId)
  const locked = disabled || !canEditSections(team) || !team?.sections?.length
  return (
    <>
      <Row label={t('Section')} value={current ? sectionName(current) : t('Ungrouped')} disabled={locked} onPress={() => setOpen(true)} />
      <SectionPicker id={open ? id : null} disabled={locked} onClose={() => setOpen(false)} />
    </>
  )
}

const styles = StyleSheet.create({
  dot: { width: 8, height: 8, borderRadius: 4 },
  scroll: { flexShrink: 1 },
  note: { paddingHorizontal: 20, paddingVertical: 8 },
})
