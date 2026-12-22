import type { ChatItem } from './items.tsx'

// A Bot message can carry several blocks that share one seq, and the feed numbers each
// block: each one is its own bubble. A saved page lists the same rows in the same order
// without block numbers, so compare against how many rows already share the seq. Dropping
// every row of a known seq would hide a later block (an inline card) until the next refresh.
export function withFeedItem(items: ChatItem[], item: ChatItem): ChatItem[] {
  let sameSeq = 0
  for (const existing of items) {
    if (existing.seq !== undefined && existing.seq === item.seq) sameSeq += 1
  }
  return sameSeq > (item.block ?? 0) ? items : [...items, item]
}
