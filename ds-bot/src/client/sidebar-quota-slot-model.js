// Sidebar quota slot model: derived by the quota store on write so the eager slot
// component only reads a prepared value and stays tiny.
import { quotaTone, windowLabel } from './quota-format.js'

const WINDOW_RANK = { '5h': 0, weekly: 1, monthly: 2 }
const windowRank = entry => WINDOW_RANK[entry?.window] ?? 3

// The tightest window of a view: smallest remainingFraction, ties by 5h → weekly →
// monthly. Disabled/unknown windows do not compete; a null value never reads as 0%.
export function tightestSidebarQuotaWindow(view) {
  if (view?.status !== 'ok' || !Array.isArray(view.groups)) return null
  let best = null
  for (const group of view.groups) for (const entry of group?.windows ?? []) {
    const fraction = entry?.remainingFraction
    if (entry?.disabled === true || typeof fraction !== 'number' || !(fraction >= 0 && fraction <= 1)) continue
    if (best === null || fraction < best.fraction || (fraction === best.fraction && windowRank(entry) < windowRank(best.entry))) best = { entry, fraction }
  }
  return best
}

// What the 52px/64px slot shows for a route state: null means no content. An
// unresolved state (view and meta both null) is not a failure: it draws nothing.
export const SIDEBAR_QUOTA_MUTED = { tone: 'muted', text: '—', width: 0, aria: null }

export function sidebarQuotaSlotModel(state) {
  const view = state?.view ?? null
  const meta = state?.meta ?? null
  if (view === null || view.status === 'unsupported' || meta?.exists === false || meta?.reason === 'no-capability' || meta?.reason === 'not-signed-in' || meta?.reason === 'custom-provider') return null
  if (view.status === 'error') return SIDEBAR_QUOTA_MUTED
  if (view.status !== 'ok') return null
  const best = tightestSidebarQuotaWindow(view)
  if (best === null) return (view.groups ?? []).some(group => (group?.windows?.length ?? 0) > 0) ? SIDEBAR_QUOTA_MUTED : null
  const pct = Math.round(best.fraction * 100)
  return { tone: quotaTone(best.fraction, false), text: `${pct}%`, width: pct, aria: `${windowLabel(best.entry)} ${pct}%` }
}
