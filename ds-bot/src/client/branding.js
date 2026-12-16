export const DEFAULT_NAME = 'DS Bot'

// The profile's own product name and icon, as the host sends them in the roster
// (`brand`, null while nothing is customized).
export const brandNameOf = brand => typeof brand?.name === 'string' && brand.name !== '' ? brand.name : DEFAULT_NAME

// A mark look wearing the profile's icon. BotMark falls back to the look's own character
// when the image does not load, so a broken icon shows the whale.
export function brandLook(look, brand, base = globalThis.document?.baseURI) {
  if (brand?.icon !== true || !base) return look
  return { ...look, image: new URL('./ds-bot/icon-512.png', base).href }
}

// `source` is the roster: the title follows its `brand` once the first answer arrives. Until
// then a title the host already rendered stays, so a branded page does not flash "DS Bot".
const HOST_TITLE = 'DeepSeek Harness'
export function installTitle(document, Observer = globalThis.MutationObserver, source = null) {
  const update = () => {
    const snapshot = source?.getSnapshot()
    if (snapshot?.ready === false && document.title !== '' && document.title !== HOST_TITLE) return
    const name = brandNameOf(snapshot?.brand)
    if (document.title !== name) document.title = name
  }
  update()
  const title = document.head?.querySelector('title') ?? null
  const observer = new Observer(update)
  if (title !== null) observer.observe(title, { childList: true, characterData: true, subtree: true })
  const unsubscribe = source?.subscribe(update)
  return () => { observer.disconnect(); unsubscribe?.() }
}
