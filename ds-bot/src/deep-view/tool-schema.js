// The show_view wire shape, upgraded for Deep View 0.4.0 (23 native components +
// DS Bot confirm/form/html compatibility, deepui-lang strings, and statement patches).
// Keeps the always-resident schema concise while attaching exact component-level
// property specs on validation failure so complex views self-correct in one step.

export const DEEP_VIEW_COMPONENT_SPECS = /* @__PURE__ */ Object.freeze({
  stack: 'stack: { type: "stack", children: [...], let?: { var: val }, label? } (1-16 children; outermost may define let)',
  row: 'row: { type: "row", children: [...], let?: { var: val }, label? } (1-16 children)',
  tabs: 'tabs: { type: "tabs", label?, children: [stack|row with label] } (2-8 panels)',
  text: 'text: { type: "text", text, tone?: "neutral"|"good"|"warn"|"bad"|"accent" }',
  callout: 'callout: { type: "callout", text, tone?: "neutral"|"good"|"warn"|"bad"|"accent" }',
  badge: 'badge: { type: "badge", text, tone?: "neutral"|"good"|"warn"|"bad"|"accent" } (also valid in table cells)',
  metric: 'metric: { type: "metric", label, value, unit?, tone?, caption?, delta?, deltaLabel?, deltaTone?, trend?, target? }',
  progress: 'progress: { type: "progress", label?, percent | (value + max) | segments, valueLabel?, tone?, variant?: "bar"|"ring" }',
  table: 'table: { type: "table", columns: [{ key, label, format?, currency? }], rows, caption?, sortable?, highlightRows?, freezeFirstColumn? }',
  chart: 'chart: { type: "chart", kind?: "bar"|"hbar"|"line"|"area"|"donut"|"scatter"|"sparkline"|"histogram"|"waterfall", categories, series, unit?, caption?, stacked?, target?, annotations? } or scatter { id?, data, xKey, yKey, colorKey?, select? }',
  steps: 'steps: { type: "steps", items: [{ label, status?: "done"|"active"|"pending"|"blocked", detail?, time? }], collapsible? }',
  sources: 'sources: { type: "sources", items: [{ label, url }], numbered? }',
  image: 'image: { type: "image", src, alt, caption? }',
  html: 'html: { type: "html", html, summary, height? }',
  flow: 'flow: { type: "flow", id?, nodes, edges?, direction?, groups?, caption? }',
  math: 'math: { type: "math", id?, mathPoints, curves?, domain?, range?, panZoom?, vectors?, intervals?, caption? }',
  map: 'map: { type: "map", id?, locations, center?, zoom?, routes?, caption? }',
  slider: 'slider: { type: "slider", id?, label?, min, max, value, step?, unit? }',
  number: 'number: { type: "number", id?, label?, value, min?, max?, step?, unit? }',
  choice: 'choice: { type: "choice", id?, label?, options, value?, multi?, allowCustom?, customPlaceholder? }',
  toggle: 'toggle: { type: "toggle", id?, label?, value? }',
  input: 'input: { type: "input", id?, label, placeholder?, value?, multiline?, readOnly?, maxLength? }',
  options: 'options: { type: "options", id?, options, multi?, allowCustom?, customPlaceholder? } (ends turn)',
  confirm: 'confirm: { type: "confirm", id?, confirmLabel?, cancelLabel? } (ends turn)',
  form: 'form: { type: "form", id?, fields, submitLabel?, cancelLabel? } (ends turn)',
  submit: 'submit: { type: "submit", id?, label? } (ends turn)',
  formula: 'Formulas ({ "=": "expr" } or inline DSL): + - * / % ** ^, comparisons, && || !, ? :, PI, E, min max abs floor ceil sqrt pow round clamp fixed format percent count sum mean avg join contains length sin cos tan exp ln log log2',
})

const LAYOUT_TYPES = /* @__PURE__ */ new Set(['stack', 'row', 'tabs'])

// Follow validator error paths like `root.children[4].categories` or `view.children[1]`
// back to the exact failing component in `rawView` so its spec is always placed first.
function resolveFailingPathTypes(rawView, errorText) {
  const types = new Set()
  if (rawView === null || typeof rawView !== 'object') return types
  const pathMatch = /\b(?:root|view)((?:\.[a-zA-Z0-9_]+|\[\d+\])+)/.exec(String(errorText ?? ''))
  if (!pathMatch) return types
  let cur = rawView
  let lastType = typeof cur?.type === 'string' && Object.hasOwn(DEEP_VIEW_COMPONENT_SPECS, cur.type) ? cur.type : undefined
  const segments = [...pathMatch[1].matchAll(/\.([a-zA-Z0-9_]+)|\[(\d+)\]/g)]
  for (const seg of segments) {
    if (cur === null || typeof cur !== 'object') break
    const key = seg[1] !== undefined ? seg[1] : Number(seg[2])
    if (!Object.hasOwn(cur, key)) break
    cur = cur[key]
    if (cur !== null && typeof cur === 'object' && typeof cur.type === 'string' && Object.hasOwn(DEEP_VIEW_COMPONENT_SPECS, cur.type)) {
      lastType = cur.type
    }
  }
  if (lastType !== undefined) types.add(lastType)
  return types
}

function collectMentionedTypes(rawView, errorText) {
  const fromPath = resolveFailingPathTypes(rawView, errorText)
  const fromError = new Set()
  const errLower = String(errorText ?? '').toLowerCase()
  for (const key of Object.keys(DEEP_VIEW_COMPONENT_SPECS)) {
    if (new RegExp(`\\b${key}\\b`, 'i').test(errLower)) fromError.add(key)
  }

  const fromView = new Set()
  const scan = (node, depth = 0) => {
    if (depth > 8 || node === null || typeof node !== 'object') return
    if (typeof node.type === 'string' && Object.hasOwn(DEEP_VIEW_COMPONENT_SPECS, node.type)) {
      fromView.add(node.type)
    }
    if (Object.hasOwn(node, '=')) fromView.add('formula')
    for (const val of Object.values(node)) {
      if (Array.isArray(val)) for (const item of val) scan(item, depth + 1)
      else if (val !== null && typeof val === 'object') scan(val, depth + 1)
    }
  }
  scan(rawView)
  if (typeof rawView === 'string') {
    const viewLower = rawView.toLowerCase()
    for (const key of Object.keys(DEEP_VIEW_COMPONENT_SPECS)) {
      if (new RegExp(`\\b${key}\\b`, 'i').test(viewLower)) fromView.add(key)
    }
  }

  // Prioritize: (1) exact failing node resolved from validator path, (2) non-layout
  // types named in the error, (3) layout types named in the error, (4) non-layout
  // leaf types from the view, (5) layout containers.
  const ordered = [
    ...fromPath,
    ...[...fromError].filter(t => !fromPath.has(t) && !LAYOUT_TYPES.has(t)),
    ...[...fromError].filter(t => !fromPath.has(t) && LAYOUT_TYPES.has(t)),
    ...[...fromView].filter(t => !fromPath.has(t) && !fromError.has(t) && !LAYOUT_TYPES.has(t)),
    ...[...fromView].filter(t => !fromPath.has(t) && !fromError.has(t) && LAYOUT_TYPES.has(t)),
  ]
  return ordered.slice(0, 4)
}

const NON_SCHEMA_ERROR_RE = /\b(?:the limit is \d+|cannot be an id|too deep|too many)\b/i

export function deepViewErrorHint(errorMessage, rawView) {
  const base = String(errorMessage ?? 'Invalid view.')
  if (NON_SCHEMA_ERROR_RE.test(base)) return base
  const types = collectMentionedTypes(rawView, base)
  if (types.length === 0) return base
  const specs = types.map(name => `- ${DEEP_VIEW_COMPONENT_SPECS[name]}`).join('\n')
  return `${base}\n\nComponent spec reference:\n${specs}`
}

export const showViewParameters = {
  title: { type: 'string', description: 'Optional short heading above the view' },
  view: {
    oneOf: [
      { type: 'object', additionalProperties: true, description: 'Component { type, ...props } following Deep View.' },
      { type: 'string', description: 'deepui-lang lines (root = Stack([...]), one statement per line); with view_id, only changed statements.' },
    ],
    required: true,
    description: 'Deep View JSON { type, ...props } or deepui-lang string (<=8 KB). Layout: stack, row (1-16 children; outermost supports let), tabs (2-8 panels). Display: text, callout, badge, metric, progress, table ({ columns, rows }), chart (bar|hbar|line|area|donut|scatter|sparkline|histogram|waterfall), steps, sources, image, html. Interactive/diagrams: flow, math, map, slider, number, choice, toggle, input, plus live formulas ({ "=": "expr" }). Answer controls (end turn): options, confirm, form, submit.',
  },
  await_reply: { type: 'boolean', description: 'Wait for submission; answer controls always wait, display-only views cannot.' },
  view_id: { type: 'string', description: 'Existing viewId to patch in place (deepui-lang); omit for a new card.' },
  base_revision: { type: 'integer', description: 'Positive revision being replaced; required with view_id.' },
}

export function showViewDescription({ where = 'the chat', placement = 'Text before/after the call shows around it.' } = {}) {
  return `Render an interactive or visual view in ${where} (charts, metrics, tables, flows, math, maps, calculators, or choices/confirmations/forms). ${placement} Accepts JSON or deepui-lang (plus view_id/base_revision patches; for display-only Markdown panels you may also emit a \`\`\`deepui or \`\`\`deepui-html fence). Never invent data or collect secrets. Answer controls end your turn. Keep view under 8 KB.`
}
