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

// `source` is the roster: the title follows its `brand` once the first answer arrives.
export function installTitle(document, Observer = globalThis.MutationObserver, source = null) {
  const update = () => {
    const name = brandNameOf(source?.getSnapshot().brand)
    if (document.title !== name) document.title = name
  }
  update()
  const title = document.head?.querySelector('title') ?? null
  const observer = new Observer(update)
  if (title !== null) observer.observe(title, { childList: true, characterData: true, subtree: true })
  const unsubscribe = source?.subscribe(update)
  return () => { observer.disconnect(); unsubscribe?.() }
}
