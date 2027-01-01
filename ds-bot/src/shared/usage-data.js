// The Usage page's numbers: the host's hourly rows, summed by hour, day, week, or month.
import {
  CLOUD_REFERENCE_MODELS,
  DEFAULT_BUDGET_WARN_AT,
  DEFAULT_MODEL_PRICING,
  DEFAULT_PRICING_UPDATED_AT,
  ZERO_RATES,
  calculateTokenCost,
  formatUsd,
  isLocalProvider,
  matchDefaultPricing,
  mergeUsagePricing,
  normalizeUsageBudget,
  normalizeUsagePricingEntry,
  resolveModelPricing,
} from './usage-pricing.js'

export {
  CLOUD_REFERENCE_MODELS,
  DEFAULT_BUDGET_WARN_AT,
  DEFAULT_MODEL_PRICING,
  DEFAULT_PRICING_UPDATED_AT,
  ZERO_RATES,
  calculateTokenCost,
  formatUsd,
  isLocalProvider,
  matchDefaultPricing,
  mergeUsagePricing,
  normalizeUsageBudget,
  normalizeUsagePricingEntry,
  resolveModelPricing,
}

// A view row: [hour, owner, model, kind, input, cacheRead, cacheWrite, output, calls].
export const HOUR = 0
export const OWNER = 1
export const MODEL = 2
export const KIND = 3

export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

// `stride`: every how many buckets the time axis prints a label, counted back from now.
export const RANGES = [
  { id: '24h', unit: 'hour', count: 24, stride: 6 },
  { id: '7d', unit: 'day', count: 7, stride: 1 },
  { id: '30d', unit: 'day', count: 30, stride: 5 },
  { id: '12w', unit: 'week', count: 12, stride: 2 },
  { id: '12m', unit: 'month', count: 12, stride: 1 },
]

// Hour keys are wall-clock times in the browser's zone. Reading them as UTC keeps every
// calendar step exact, whatever the zone's daylight saving does.
export const hourMs = key => Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10)), Number(key.slice(11, 13)) || 0)
export const dayKey = ms => new Date(ms).toISOString().slice(0, 10)
const hourKey = ms => new Date(ms).toISOString().slice(0, 13).replace('T', ' ')
// Weeks start on Monday.
export const mondayOf = ms => ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS

// A span of whole days the user picks, `from` to `to` inclusive, as day keys. The unit
// keeps the bars between about 7 and 60.
export function spanRange(from, to) {
  if (to < from) [from, to] = [to, from]
  const days = Math.round((hourMs(to) - hourMs(from)) / DAY_MS) + 1
  const unit = days <= 2 ? 'hour' : days <= 62 ? 'day' : days <= 182 ? 'week' : 'month'
  const range = { id: 'custom', unit, from, to, days }
  const count = spanBuckets(range).length
  const stride = unit === 'hour' ? 6 : [1, 2, 3, 5, 7, 10, 14].find(step => count / step <= 12) ?? Math.ceil(count / 12)
  return { ...range, count, stride }
}

// A picked span's buckets. The first and last week or month are cut to the span, so a
// bucket's `end` (exclusive) can fall before the calendar's.
function spanBuckets(range) {
  const first = hourMs(range.from)
  const end = hourMs(range.to) + DAY_MS
  const buckets = []
  if (range.unit === 'hour' || range.unit === 'day') {
    const step = range.unit === 'hour' ? HOUR_MS : DAY_MS
    for (let start = first; start < end; start += step) buckets.push({ start, end: start + step, key: range.unit === 'hour' ? hourKey(start) : dayKey(start) })
  } else if (range.unit === 'week') {
    for (let monday = mondayOf(first); monday < end; monday += 7 * DAY_MS) {
      buckets.push({ start: Math.max(monday, first), end: Math.min(monday + 7 * DAY_MS, end), key: dayKey(monday) })
    }
  } else {
    const year = new Date(first).getUTCFullYear()
    for (let month = new Date(first).getUTCMonth(); Date.UTC(year, month, 1) < end; month += 1) {
      const start = Date.UTC(year, month, 1)
      buckets.push({ start: Math.max(start, first), end: Math.min(Date.UTC(year, month + 1, 1), end), key: dayKey(start).slice(0, 7) })
    }
  }
  return buckets
}

// The range's buckets, oldest first, and the hour keys that bound it: `from` and `to`
// for the range itself, `before` for the same span just before it.
export function spanOf(range, now) {
  if (range.from) {
    return { buckets: spanBuckets(range), from: `${range.from} 00`, to: `${range.to} 23`, before: hourKey(hourMs(range.from) - range.days * DAY_MS) }
  }
  const buckets = bucketsOf(range, now)
  return { buckets: buckets.slice(range.count), from: hourKey(buckets[range.count].start), to: now, before: hourKey(buckets[0].start) }
}

// The range's buckets, oldest first, after as many before them for the comparison.
export function bucketsOf(range, now) {
  const end = hourMs(now)
  const today = end - (end % DAY_MS)
  const buckets = []
  for (let back = range.count * 2 - 1; back >= 0; back -= 1) {
    let start
    if (range.unit === 'hour') start = end - back * HOUR_MS
    else if (range.unit === 'day') start = today - back * DAY_MS
    else if (range.unit === 'week') start = mondayOf(today) - back * 7 * DAY_MS
    else start = Date.UTC(new Date(end).getUTCFullYear(), new Date(end).getUTCMonth() - back, 1)
    buckets.push({ start, key: range.unit === 'hour' ? hourKey(start) : range.unit === 'month' ? dayKey(start).slice(0, 7) : dayKey(start) })
  }
  return buckets
}

export const tokensOf = row => row[4] + row[5] + row[6] + row[7]
const blank = () => ({ input: 0, cacheRead: 0, output: 0, calls: 0, total: 0 })
const blankWithCost = () => ({
  input: 0,
  cacheRead: 0,
  output: 0,
  calls: 0,
  total: 0,
  cost: 0,
  avoidedCost: 0,
  localTokens: 0,
  unpricedTokens: 0,
  unpricedCalls: 0,
  inputCost: 0,
  cacheReadCost: 0,
  outputCost: 0,
})
// Cache writes are billed as input, so they show as input.
function addRow(sum, row, costInfo) {
  sum.input += row[4] + row[6]
  sum.cacheRead += row[5]
  sum.output += row[7]
  sum.calls += row[8]
  sum.total += tokensOf(row)
  if (costInfo !== undefined) {
    if (costInfo.cost !== null) sum.cost += costInfo.cost
    else {
      sum.unpricedTokens += tokensOf(row)
      sum.unpricedCalls += row[8]
    }
    sum.avoidedCost += costInfo.avoidedCost
    if (costInfo.local) sum.localTokens += tokensOf(row)
    sum.inputCost += costInfo.inputCost
    sum.cacheReadCost += costInfo.cacheReadCost
    sum.outputCost += costInfo.outputCost
  }
  return sum
}
function addTo(map, key, row, costInfo, factory = blank) {
  map.set(key, addRow(map.get(key) ?? factory(), row, costInfo))
}

export function rowCostOf(row, modelPricing) {
  const pricing = modelPricing?.[row[MODEL]]
  const result = calculateTokenCost({ input: row[4], cacheRead: row[5], cacheWrite: row[6], output: row[7] }, pricing)
  if (result.priced && !result.local && pricing?.rates) {
    return {
      ...result,
      inputCost: (row[4] * pricing.rates.input + row[6] * pricing.rates.cacheWrite) / 1_000_000,
      cacheReadCost: (row[5] * pricing.rates.cacheRead) / 1_000_000,
      outputCost: (row[7] * pricing.rates.output) / 1_000_000,
    }
  }
  return { ...result, inputCost: 0, cacheReadCost: 0, outputCost: 0 }
}

// One range of the view, narrowed by `keep`. `seriesOf` names the stack a row joins in
// its bucket's bar. `previous` is the total of the same span just before the range.
export function summarize(view, range, keep = () => true, seriesOf = () => 'all', options = undefined) {
  const { buckets, from, to, before } = spanOf(range, view.now)
  const index = new Map(buckets.map((bucket, at) => [bucket.key, at]))
  const weeks = new Map()
  const keyOf = (hour) => {
    if (range.unit === 'hour') return hour
    if (range.unit === 'day') return hour.slice(0, 10)
    if (range.unit === 'month') return hour.slice(0, 7)
    const day = hour.slice(0, 10)
    let week = weeks.get(day)
    if (week === undefined) weeks.set(day, week = dayKey(mondayOf(hourMs(day))))
    return week
  }
  const withCost = options !== undefined && options !== null
  const metric = withCost && options.metric === 'cost' ? 'cost' : 'tokens'
  const factory = withCost ? blankWithCost : blank
  const modelPricing = withCost
    ? (view.models ?? []).map(model => resolveModelPricing(model.key, options.pricing, model))
    : null
  const current = buckets.map(bucket => ({ ...bucket, sum: factory(), stacks: new Map() }))
  const result = {
    buckets: current,
    total: factory(),
    previous: 0,
    owners: new Map(),
    models: new Map(),
    kinds: new Map(),
    ...(withCost ? { previousCost: 0, unpricedModels: new Set() } : {}),
  }
  for (const row of view.rows) {
    const hour = row[HOUR]
    if (hour < before || hour > to || !keep(row)) continue
    const costInfo = withCost ? rowCostOf(row, modelPricing) : undefined
    if (hour < from) {
      result.previous += tokensOf(row)
      if (withCost && costInfo.cost !== null) result.previousCost += costInfo.cost
      continue
    }
    const at = index.get(keyOf(hour))
    if (at === undefined) continue
    const bucket = current[at]
    addRow(bucket.sum, row, costInfo)
    addRow(result.total, row, costInfo)
    if (withCost && !costInfo.priced && tokensOf(row) > 0) result.unpricedModels.add(row[MODEL])
    const series = seriesOf(row)
    const stackDelta = metric === 'cost' ? (costInfo?.cost ?? 0) : tokensOf(row)
    bucket.stacks.set(series, (bucket.stacks.get(series) ?? 0) + stackDelta)
    addTo(result.owners, row[OWNER], row, costInfo, factory)
    addTo(result.models, row[MODEL], row, costInfo, factory)
    addTo(result.kinds, row[KIND], row, costInfo, factory)
  }
  return result
}

function trimmed(value) {
  const text = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text
}
// 999,999 reads 1M, not 1000K.
export function compact(count) {
  for (const [size, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) {
    if (count >= size * 0.9995) return `${trimmed(count / size)}${unit}`
  }
  return String(Math.round(count))
}

export function percent(part, whole) {
  if (!(whole > 0) || !(part > 0)) return '0'
  const value = (part / whole) * 100
  return value < 1 ? '<1' : String(Math.round(value))
}
