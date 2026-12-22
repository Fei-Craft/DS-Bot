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

// The name a branded page was served with: the host writes it into the page (`brandHtml`), so
// it is known before the first state answer arrives. Without it (an unbranded page, or a
// window that has no host page) the title before that answer is DS Bot's own.
const servedName = (document) => {
  const meta = document.head?.querySelector?.('meta[name="ds-bot-brand"]')
  const name = typeof meta?.getAttribute === 'function' ? meta.getAttribute('content') : null
  return typeof name === 'string' && name !== '' ? name : DEFAULT_NAME
}

// `source` is the roster: the title follows its `brand` once the first answer arrives.
export function installTitle(document, Observer = globalThis.MutationObserver, source = null) {
  const update = () => {
    const snapshot = source?.getSnapshot()
    const name = snapshot?.ready === false ? servedName(document) : brandNameOf(snapshot?.brand)
    if (document.title !== name) document.title = name
  }
  update()
  const title = document.head?.querySelector('title') ?? null
  const observer = new Observer(update)
  if (title !== null) observer.observe(title, { childList: true, characterData: true, subtree: true })
  const unsubscribe = source?.subscribe(update)
  return () => { observer.disconnect(); unsubscribe?.() }
}
