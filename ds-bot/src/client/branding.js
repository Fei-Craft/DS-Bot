export const DEFAULT_NAME = 'DS Bot'

// The profile's own product name and icon, as the host sends them in the roster
// (`brand`, null while nothing is customized).
export const brandNameOf = brand => typeof brand?.name === 'string' && brand.name !== '' ? brand.name : DEFAULT_NAME

// A mark look wearing the profile's icon. BotMark falls back to the look's own character
// when the image does not load, so a broken icon shows the whale.
// `brand.icon` is a short hash of the icon file, which the host serves under that name: a
// replaced file is a new address, so an open window loads it and a failed load is tried again.
export function brandLook(look, brand, base = globalThis.document?.baseURI) {
  if (typeof brand?.icon !== 'string' || !/^[0-9a-f]{12}$/.test(brand.icon) || !base) return look
  try {
    return { ...look, image: new URL(`./ds-bot/brand-${brand.icon}.png`, base).href }
  } catch {
    // A page with no address of its own (about:blank, a data: frame) has nothing to resolve against.
    return look
  }
}

// The name a branded page was served with: the host writes it into the page (`brandHtml`), so
// it is known before the first state answer arrives. Without it (an unbranded page, or a
// window that has no host page) the name before that answer is DS Bot's own.
export const servedName = (document = globalThis.document) => {
  const meta = document?.head?.querySelector?.('meta[name="ds-bot-brand"]')
  const name = typeof meta?.getAttribute === 'function' ? meta.getAttribute('content') : null
  return typeof name === 'string' && name !== '' ? name : DEFAULT_NAME
}

// The name to show for a roster: the served one until the first state answer, then the roster's.
export const shownName = (roster, document = globalThis.document) => roster?.ready === false ? servedName(document) : brandNameOf(roster?.brand)

// `source` is the roster: the title follows its `brand` once the first answer arrives.
export function installTitle(document, Observer = globalThis.MutationObserver, source = null) {
  const update = () => {
    const snapshot = source?.getSnapshot()
    const name = shownName(snapshot, document)
    if (document.title !== name) document.title = name
  }
  update()
  const title = document.head?.querySelector('title') ?? null
  const observer = new Observer(update)
  if (title !== null) observer.observe(title, { childList: true, characterData: true, subtree: true })
  const unsubscribe = source?.subscribe(update)
  return () => { observer.disconnect(); unsubscribe?.() }
}
