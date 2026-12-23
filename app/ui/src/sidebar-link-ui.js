import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'
import { createChunkLoader } from './retryable-lazy.js'

const load = createChunkLoader(() => import('./sidebar-links.js'), 'sidebar-links')
let pending, links
let attempt = 0
const listeners = new Set()
const failed = error => noteClientError('sidebar-links', error)

function loadSidebarLinks() {
  pending ??= load(attempt++).catch(error => {
    failed(error)
    return load(attempt++)
  }).then(mod => {
    links = mod
    for (const listener of listeners) listener(mod)
    listeners.clear()
  }).catch(error => {
    failed(error)
    pending = undefined
  })
}

export function whenSidebarLinksReady(listener) {
  if (links) listener(links)
  else listeners.add(listener)
  loadSidebarLinks()
  return () => listeners.delete(listener)
}

export function sidebarLinkHandlers() {
  loadSidebarLinks()
  return links
}

loadSidebarLinks()
