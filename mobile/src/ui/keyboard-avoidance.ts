// Pure keyboard-avoidance policy for screens that may render inside a Sheet.
// Kept React-Native-free so unit tests run directly under Node.
//
// Invariant (matches mobile/src/nav/sheet.tsx and mobile/src/ui/form.tsx):
// - On iOS, Sheet renders a plain View, so screens with inputs own their own
//   KeyboardAvoidingView (behavior="padding").
// - On Android, SheetBody already wraps its children in a single
//   <KeyboardAvoidingView behavior="padding">. Screens inside a Sheet must not
//   enable a second KeyboardAvoidingView; standalone screens (!inSheet) enable
//   a single behavior="padding".
export function sheetAwareKeyboardBehavior(os: string, inSheet: boolean): 'padding' | undefined {
  if (os === 'ios') return 'padding'
  if (os === 'android' && !inSheet) return 'padding'
  return undefined
}
