import { useEffect, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { BottomSheet } from '../ui/bottom-sheet.tsx'
import { Button } from '../ui/form.tsx'
import { t } from '../ui/i18n.ts'
import { type as typeScale, useTheme } from '../ui/tokens.ts'
import { hostConfirm, type ConfirmRequest } from './confirm-store.ts'

// Mounted once under the theme; confirm-danger.android.ts asks through it.
export function ConfirmHost() {
  const { p } = useTheme()
  const [request, setRequest] = useState<ConfirmRequest | null>(null)
  useEffect(() => hostConfirm(setRequest), [])
  const close = () => setRequest(null)
  return (
    <BottomSheet visible={request !== null} title={request?.title} onClose={close}>
      {request?.message ? <Text style={[typeScale.rowPreview, styles.message, { color: p.ink2 }]}>{request.message}</Text> : null}
      <View style={styles.actions}>
        <Button wide variant="danger" label={request?.action ?? ''} onPress={() => { const run = request?.onConfirm; close(); run?.() }} />
        <Button wide label={t('Cancel')} onPress={close} />
      </View>
    </BottomSheet>
  )
}

const styles = StyleSheet.create({
  message: { paddingHorizontal: 20, paddingTop: 4 },
  actions: { paddingHorizontal: 20, paddingTop: 20, gap: 10 },
})
