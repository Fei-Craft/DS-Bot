// Desktop-only lazy wrapper for header-spend-popover.js so provider-logo-data.js
// (~92 KiB) and usage-pricing.js/usage-data.js stay out of the eager cold-start bundle.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/header-spend-popover.js'),
  'header-spend-popover',
)

const LazyHeaderSpendPill = createRetryableLazy(loadMod, m => m.HeaderSpendPill)
const LazyHeaderSpendPopover = createRetryableLazy(loadMod, m => m.HeaderSpendPopover)

export function HeaderSpendPill(props) {
  return h(Suspense, { fallback: null }, h(LazyHeaderSpendPill, props))
}

export function HeaderSpendPopover(props) {
  return h(Suspense, { fallback: null }, h(LazyHeaderSpendPopover, props))
}
