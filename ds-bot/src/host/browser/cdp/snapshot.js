// Native-grade SnapshotEngine:
// 1. Parallel Accessibility.getFullAXTree + DOMSnapshot.captureSnapshot + Page.getLayoutMetrics
//    across main frame and every attached cross-origin OOPIF session.
// 2. Supports `only_within_viewport` (default), `full_page`, and `subtree` (with strict arg validation).
// 3. Single isolated-world batch pass per frame computing zero-second-pass proven unique `loc=` locators
//    (`loc=css:...`, `loc=role:...`, `loc=href:...`), omitting `loc=` whenever uniqueness cannot be proven.
// 4. Applies the 5 text-tree compaction rules + password/sensitive redaction + PageRefRegistry binding.
import { BROWSER_ERROR_CODES, BrowserEngineError } from './errors.js'
import { ROLE_MATCH_HELPERS_SOURCE } from './resolver.js'
import { parseRefToken } from './ref-registry.js'

const VIEWPORT_PADDING_PX = 48
const MAX_LOCATOR_BATCH = 240
const ZERO_WIDTH_RE = /^[\s\u00A0\u200B-\u200D\uFEFF]+$/

export const INTERACTIVE_AX_ROLES = new Set([
  'link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
  'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem', 'gridcell',
  'input', 'select', 'textarea', 'summary', 'iframe',
])

const SEMANTIC_PROTECTED_ROLES = new Set([
  'image', 'img', 'svgroot', 'svg_root', 'canvas', 'iframe', 'root', 'rootwebarea',
  'listitem', 'cell', 'gridcell', 'columnheader', 'rowheader', 'dialog', 'alertdialog',
  'alert', 'status', 'heading', 'navigation', 'main', 'form', 'table', 'list',
])

const ANONYMOUS_CONTAINER_ROLES = new Set([
  'generic', 'genericcontainer', 'none', 'presentation', 'group', 'container',
  'section', 'div', 'layouttable', 'layouttablerow', 'layouttablecell', 'ignored',
])

const SENSITIVE_AUTOCOMPLETE_RE = /\b(?:cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|current-password|new-password|one-time-code)\b/i

const AX_ROLE_ALIAS = Object.freeze({
  RootWebArea: 'document',
  StaticText: 'text',
  InlineTextBox: 'text',
  GenericContainer: 'generic',
  LayoutTable: 'generic',
  LayoutTableRow: 'generic',
  LayoutTableCell: 'generic',
  Iframe: 'iframe',
  IframePresentational: 'iframe',
  Image: 'img',
  image: 'img',
  SVGRoot: 'svg_root',
  ListItem: 'listitem',
  ListMarker: 'ignored',
  LineBreak: 'ignored',
  ComboBoxGrouping: 'combobox',
  ComboBoxMenuButton: 'combobox',
  TextField: 'textbox',
  TextFieldWithComboBox: 'combobox',
  SearchBox: 'searchbox',
  CheckBox: 'checkbox',
  RadioButton: 'radio',
  ToggleButton: 'button',
  PopUpButton: 'combobox',
  MenuListPopup: 'listbox',
  MenuListOption: 'option',
  DisclosureTriangle: 'button',
  Tab: 'tab',
  Link: 'link',
  Button: 'button',
  Heading: 'heading',
  Paragraph: 'paragraph',
  Navigation: 'navigation',
  Main: 'main',
  Form: 'form',
  Dialog: 'dialog',
  AlertDialog: 'dialog',
  Alert: 'alert',
  Status: 'status',
  Table: 'table',
  Row: 'row',
  Cell: 'cell',
  GridCell: 'gridcell',
  ColumnHeader: 'columnheader',
  RowHeader: 'rowheader',
  List: 'list',
  Slider: 'slider',
  SpinButton: 'spinbutton',
  Switch: 'switch',
  MenuItem: 'menuitem',
  MenuItemCheckBox: 'menuitemcheckbox',
  MenuItemRadio: 'menuitemradio',
  TreeItem: 'treeitem',
  Canvas: 'canvas',
})

function normalizeAxRole(rawRole) {
  if (!rawRole) return 'generic'
  const mapped = AX_ROLE_ALIAS[rawRole] ?? AX_ROLE_ALIAS[String(rawRole).toLowerCase()]
  if (mapped) return mapped
  return String(rawRole).toLowerCase()
}

function getAxProp(node, propName) {
  for (const prop of node?.properties ?? []) {
    if (prop.name === propName) return prop.value?.value
  }
  return undefined
}

function extractLayoutGeometry(domSnapshot) {
  // Maps backendNodeId -> { rect: [x,y,w,h], isPassword, isClickable, hidden, href, value }
  const map = new Map()
  if (!domSnapshot || !Array.isArray(domSnapshot.documents)) return map
  const strings = domSnapshot.strings ?? []
  const str = idx => (typeof idx === 'number' && idx >= 0 && idx < strings.length ? strings[idx] : '')

  for (const doc of domSnapshot.documents) {
    const nodes = doc.nodes ?? {}
    const layout = doc.layout ?? {}
    const backendIds = nodes.backendNodeId ?? []
    const nodeNames = nodes.nodeName ?? []
    const attrsList = nodes.attributes ?? []
    const inputValues = new Map()
    if (nodes.inputValue?.index) {
      for (let i = 0; i < nodes.inputValue.index.length; i += 1) {
        inputValues.set(nodes.inputValue.index[i], str(nodes.inputValue.value[i]))
      }
    }
    const clickableSet = new Set(nodes.isClickable?.index ?? [])
    const layoutByNodeIdx = new Map()
    const nodeIndices = layout.nodeIndex ?? []
    const bounds = layout.bounds ?? []
    const styles = layout.styles ?? []
    for (let i = 0; i < nodeIndices.length; i += 1) {
      layoutByNodeIdx.set(nodeIndices[i], {
        rect: bounds[i] ?? null,
        styleIndices: styles[i] ?? [],
      })
    }

    for (let idx = 0; idx < backendIds.length; idx += 1) {
      const backendNodeId = backendIds[idx]
      if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) continue
      const tag = str(nodeNames[idx]).toLowerCase()
      const attrPairs = attrsList[idx] ?? []
      let typeAttr = ''
      let autocompleteAttr = ''
      let hrefAttr = ''
      let hasInteractiveTabindex = false
      for (let a = 0; a + 1 < attrPairs.length; a += 2) {
        const k = str(attrPairs[a]).toLowerCase()
        const v = str(attrPairs[a + 1])
        if (k === 'type') typeAttr = v.toLowerCase()
        else if (k === 'autocomplete') autocompleteAttr = v
        else if (k === 'href') hrefAttr = v
        else if (k === 'tabindex') {
          const parsedTab = Number.parseInt(v.trim(), 10)
          if (Number.isInteger(parsedTab) && parsedTab >= 0) hasInteractiveTabindex = true
        }
      }
      const isPassword = (tag === 'input' && typeAttr === 'password') || SENSITIVE_AUTOCOMPLETE_RE.test(autocompleteAttr)
      const lo = layoutByNodeIdx.get(idx)
      let displayNone = false
      let visibilityHidden = false
      if (lo?.styleIndices?.length >= 2) {
        const display = str(lo.styleIndices[0])
        const visibility = str(lo.styleIndices[1])
        // Do NOT treat opacity: 0 alone as hidden so accessible custom checkboxes, switches,
        // and styled <input type="file"> controls remain discoverable in snapshots.
        // Distinguish display:none (hides entire subtree) from visibility:hidden/collapse
        // (allows visibility:visible descendants per CSS inheritance).
        if (display === 'none') displayNone = true
        if (visibility === 'hidden' || visibility === 'collapse') visibilityHidden = true
      }
      map.set(backendNodeId, {
        rect: lo?.rect ?? null,
        isPassword,
        isClickable: clickableSet.has(idx),
        isFocusable: hasInteractiveTabindex,
        displayNone,
        visibilityHidden,
        href: hrefAttr,
        inputValue: inputValues.get(idx),
      })
    }
  }
  return map
}

function rectsIntersectViewport(rect, viewport, pad = VIEWPORT_PADDING_PX) {
  if (!Array.isArray(rect) || rect.length < 4) return false
  const [x, y, w, h] = rect
  if (w <= 0 || h <= 0) return false
  const vx0 = (viewport.pageX ?? 0) - pad
  const vy0 = (viewport.pageY ?? 0) - pad
  const vx1 = (viewport.pageX ?? 0) + (viewport.clientWidth ?? 1280) + pad
  const vy1 = (viewport.pageY ?? 0) + (viewport.clientHeight ?? 860) + pad
  return (x + w) >= vx0 && x <= vx1 && (y + h) >= vy0 && y <= vy1
}

function escapeQuoted(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s+/g, ' ').trim()
}

function formatInlineUrl(rawUrl, truncateUrls) {
  const url = String(rawUrl ?? '').trim()
  if (!url) return ''
  if (/^data:/i.test(url) && url.length > 64) {
    return `${url.slice(0, 32)}...(${Buffer.byteLength(url, 'utf8')}B)`
  }
  if (truncateUrls && url.length > 84) return `${url.slice(0, 81)}...`
  return url
}

/**
 * Isolated-world pure function computing zero-second-pass proven unique locators
 * for a batch of elements resolved in the same frame.
 */
const BATCH_LOCATOR_FN = `function(elements, roles) {
  const cssEscape = (s) => {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
    return String(s).replace(/([^\\w-])/g, '\\\\$1');
  };
  const attrEscape = (s) => String(s).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
  const roleNameEscape = (s) => String(s).replace(/\\\\/g, '\\\\\\\\').replace(/'/g, "\\\\'");
  const rootOf = (el) => {
    const r = el.getRootNode ? el.getRootNode() : document;
    return (r && typeof r.querySelectorAll === 'function') ? r : document;
  };
  const isUniqueCss = (root, sel, el) => {
    try {
      const list = root.querySelectorAll(sel);
      return list.length === 1 && list[0] === el;
    } catch { return false; }
  };
  const out = [];
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    if (!el || el.nodeType !== 1) { out.push(null); continue; }
    const root = rootOf(el);
    // Locators are only document-scoped if the element lives in the light document root.
    const inLightDoc = root === document;
    let loc = null;
    if (inLightDoc) {
      const id = el.getAttribute('id');
      if (id && !/^\\d/.test(id) && id.length <= 64) {
        const sel = '#' + cssEscape(id);
        if (isUniqueCss(document, sel, el)) loc = 'css:' + sel;
      }
      if (!loc) {
        for (const attr of ['data-testid', 'data-test-id', 'data-cy', 'name', 'aria-label']) {
          const val = el.getAttribute(attr);
          if (!val || val.length > 80 || /[\\r\\n]/.test(val)) continue;
          const sel = el.tagName.toLowerCase() + '[' + attr + '="' + attrEscape(val) + '"]';
          if (isUniqueCss(document, sel, el)) { loc = 'css:' + sel; break; }
        }
      }
      if (!loc && el.tagName === 'A') {
        const href = el.getAttribute('href');
        if (href && href.length > 0 && href.length <= 120 && !/^javascript:/i.test(href) && !/^data:/i.test(href)) {
          const sel = 'a[href="' + attrEscape(href) + '"]';
          if (isUniqueCss(document, sel, el)) loc = 'href:' + href;
        }
      }
      if (!loc) {
        const role = (roles[i] || '').toLowerCase();
        ${ROLE_MATCH_HELPERS_SOURCE}
        const text = roleAccessibleName(el);
        if (role && text && text.length <= 60) {
          const candidates = Array.from(document.querySelectorAll(roleSelectorFor(role, attrEscape)));
          const hits = candidates.filter(c => roleAccessibleName(c) === text);
          if (hits.length === 1 && hits[0] === el) {
            loc = 'role:' + role + "[name='" + roleNameEscape(text) + "']";
          }
        }
      }
    }
    out.push(loc);
  }
  return out;
}`

/**
 * Compact an internal semantic node tree using the 5 deterministic tree compaction rules.
 */
export function compactSemanticTree(node) {
  if (!node) return null

  const compactedChildren = []
  for (const child of node.children ?? []) {
    const c = compactSemanticTree(child)
    if (!c) continue
    if (Array.isArray(c)) {
      for (const item of c) compactedChildren.push(item)
    } else {
      compactedChildren.push(c)
    }
  }
  node.children = compactedChildren

  // Deduplicate child plain-text nodes whose label exactly repeats their parent's accessible name.
  if (node.name && node.children.length > 0) {
    const parentNorm = node.name.trim().toLowerCase()
    node.children = node.children.filter(child => {
      if (child.ref || child.states.length > 0 || child.children.length > 0) return true
      if (child.role !== 'text' && child.role !== 'generic') return true
      return child.name.trim().toLowerCase() !== parentNorm
    })
  }

  // Rule 1: Drop empty / whitespace-only / NBSP / zero-width text nodes.
  if (node.role === 'text') {
    if (!node.name || ZERO_WIDTH_RE.test(node.name)) return null
    return node
  }

  const isSemanticProtected = Boolean(node.ref)
    || Boolean(node.name)
    || Boolean(node.url)
    || node.states.length > 0
    || SEMANTIC_PROTECTED_ROLES.has(node.role)

  if (!isSemanticProtected && ANONYMOUS_CONTAINER_ROLES.has(node.role)) {
    // Rule 2: Drop empty anonymous containers.
    if (node.children.length === 0) return null
    // Rule 3: Recursively unwrap single-child anonymous containers.
    if (node.children.length === 1) return node.children[0]
    // Rule 4: Preserve multi-child anonymous containers to keep visual grouping.
    return node
  }

  // Rule 5: Semantic boundary nodes stay intact.
  return node
}

function buildAxTreeFromFlat(axNodes, geometryByBackendId, {
  sessionId,
  frameId,
  documentId,
  provenance,
  resolveChildTree,
  stitchedOwners,
  clippedOwners,
  viewport,
  clipViewport,
}) {
  if (!Array.isArray(axNodes) || axNodes.length === 0) return null
  const byId = new Map()
  for (const n of axNodes) byId.set(n.nodeId, n)

  const rootAx = axNodes[0]
  const convert = (axNode, ancestorInViewport = true, ctx = { frameId, documentId, provenance, clipViewport, visibilityHidden: false }) => {
    if (!axNode) return null
    const rawRole = axNode.role?.value ?? ''
    const role = normalizeAxRole(rawRole)
    const backendNodeId = axNode.backendDOMNodeId
    const geo = Number.isInteger(backendNodeId) ? geometryByBackendId.get(backendNodeId) : undefined

    if (geo?.displayNone) return null
    const selfVisibilityHidden = geo ? Boolean(geo.visibilityHidden) : Boolean(ctx.visibilityHidden)

    // If Chromium inlines a nested same-origin document inside an AX tree without a separate
    // stitched capture, propagate its child frame identity and disable parent-viewport clipping
    // so frame-local geometry is never mis-attributed to mainFrameId or dropped offscreen.
    let nodeCtx = ctx
    if (role === 'document' && axNode !== rootAx) {
      const childFrameId = typeof axNode.frameId === 'string' && axNode.frameId ? axNode.frameId : ctx.frameId
      const childDocumentId = childFrameId !== ctx.frameId ? `${childFrameId}:inline` : ctx.documentId
      nodeCtx = {
        frameId: childFrameId,
        documentId: childDocumentId,
        provenance: childFrameId !== frameId ? 'same-origin' : ctx.provenance,
        clipViewport: false,
        visibilityHidden: false,
      }
    } else if (selfVisibilityHidden !== Boolean(ctx.visibilityHidden)) {
      nodeCtx = { ...ctx, visibilityHidden: selfVisibilityHidden }
    }

    if (role === 'ignored' || selfVisibilityHidden) {
      // An iframe box with visibility:hidden hides its whole child document in CSS.
      if (selfVisibilityHidden && role === 'iframe') return null
      const lifted = []
      for (const cid of axNode.childIds ?? []) {
        const sub = convert(byId.get(cid), ancestorInViewport, nodeCtx)
        if (!sub) continue
        if (Array.isArray(sub)) lifted.push(...sub)
        else lifted.push(sub)
      }
      return lifted.length === 0 ? null : lifted
    }

    let name = typeof axNode.name?.value === 'string' ? axNode.name.value.replace(/\s+/g, ' ').trim() : ''
    let value = typeof axNode.value?.value === 'string' ? axNode.value.value : (geo?.inputValue ?? '')
    const isPassword = Boolean(geo?.isPassword) || getAxProp(axNode, 'editable') === 'password'
    if (isPassword) {
      value = value ? '[redacted]' : ''
    }

    const states = []
    if (getAxProp(axNode, 'disabled') === true) states.push('disabled')
    const checked = getAxProp(axNode, 'checked')
    if (checked === 'true' || checked === true) states.push('checked')
    if (checked === 'mixed') states.push('checked=mixed')
    if (getAxProp(axNode, 'selected') === true) states.push('selected')
    const expanded = getAxProp(axNode, 'expanded')
    if (expanded === true) states.push('expanded')
    if (expanded === false) states.push('collapsed')
    if (getAxProp(axNode, 'pressed') === 'true' || getAxProp(axNode, 'pressed') === true) states.push('pressed')
    if (getAxProp(axNode, 'required') === true) states.push('required')
    if (getAxProp(axNode, 'invalid') === 'true' || getAxProp(axNode, 'invalid') === true) states.push('invalid')
    if (getAxProp(axNode, 'readonly') === true) states.push('readonly')
    if (getAxProp(axNode, 'focused') === true) states.push('focused')
    const level = getAxProp(axNode, 'level')
    if (role === 'heading' && Number.isInteger(level)) states.push(`level=${level}`)
    const url = getAxProp(axNode, 'url') || geo?.href || ''

    const hasOwnRect = Boolean(geo?.rect && geo.rect.length >= 4 && geo.rect[2] > 0 && geo.rect[3] > 0)
    const ownInViewport = !nodeCtx.clipViewport
      || role === 'document'
      || (hasOwnRect ? rectsIntersectViewport(geo.rect, viewport) : (role === 'text' ? ancestorInViewport : false))
    const nextAncestorInViewport = hasOwnRect ? ownInViewport : ancestorInViewport

    // Stitch attached cross-origin OOPIF or same-origin iframe subtree under its host iframe node
    // via DOM.getFrameOwner's session-qualified backendNodeId (supports arbitrary nesting depth).
    // Always prefer the dedicated per-frame capture over Chromium's inlined same-origin AX subtree
    // so child nodes receive their true child frameId, documentId, geometry, provenance, and unclipped viewport.
    const ownerKey = role === 'iframe' && Number.isInteger(backendNodeId) ? `${sessionId}:${backendNodeId}` : null
    const children = []
    let handledIframeChildren = false
    if (ownerKey && resolveChildTree) {
      if (nodeCtx.clipViewport && !ownInViewport) {
        clippedOwners?.add(ownerKey)
        handledIframeChildren = true
      } else {
        const stitched = resolveChildTree(ownerKey)
        if (stitched) {
          stitchedOwners?.add(ownerKey)
          children.push(stitched)
          handledIframeChildren = true
        }
      }
    }
    if (!handledIframeChildren) {
      const childCtx = role === 'iframe'
        ? { ...nodeCtx, clipViewport: false }
        : nodeCtx
      if (!(role === 'iframe' && nodeCtx.clipViewport && !ownInViewport)) {
        for (const cid of axNode.childIds ?? []) {
          const sub = convert(byId.get(cid), nextAncestorInViewport, childCtx)
          if (!sub) continue
          if (Array.isArray(sub)) children.push(...sub)
          else children.push(sub)
        }
      }
    }

    const interactive = Boolean(Number.isInteger(backendNodeId) && backendNodeId > 0)
      && (INTERACTIVE_AX_ROLES.has(role) || ((geo?.isClickable === true || geo?.isFocusable === true) && role !== 'document' && role !== 'text'))
      && role !== 'iframe'

    if (nodeCtx.clipViewport && !ownInViewport && children.length === 0) {
      return null
    }

    if (axNode.ignored) {
      return children.length === 0 ? null : children
    }

    return {
      role,
      name,
      value: value ? String(value).slice(0, 200) : '',
      url: typeof url === 'string' ? url : '',
      states,
      interactive,
      backendNodeId: Number.isInteger(backendNodeId) ? backendNodeId : null,
      frameId: axNode.frameId || nodeCtx.frameId,
      sessionId,
      documentId: nodeCtx.documentId,
      provenance: nodeCtx.provenance,
      rect: geo?.rect ?? null,
      ref: null,
      loc: null,
      children,
    }
  }

  const built = convert(rootAx)
  if (Array.isArray(built)) {
    return {
      role: 'document',
      name: '',
      value: '',
      url: '',
      states: [],
      interactive: false,
      backendNodeId: null,
      frameId,
      sessionId,
      documentId,
      provenance,
      rect: null,
      ref: null,
      loc: null,
      children: built,
    }
  }
  return built
}

function findSubtreeByBackendNodeId(node, targetBackendNodeId, targetFrameId) {
  if (!node) return null
  if (node.backendNodeId === targetBackendNodeId && (!targetFrameId || node.frameId === targetFrameId)) {
    return node
  }
  for (const child of node.children ?? []) {
    const found = findSubtreeByBackendNodeId(child, targetBackendNodeId, targetFrameId)
    if (found) return found
  }
  return null
}

function collectInteractiveNodes(node, out = []) {
  if (!node) return out
  if (node.interactive && Number.isInteger(node.backendNodeId)) out.push(node)
  for (const child of node.children ?? []) collectInteractiveNodes(child, out)
  return out
}

function renderSemanticTree(node, { truncateUrls = false, depth = 0, lines = [] } = {}) {
  if (!node) return lines
  const isRootDoc = depth === 0 && node.role === 'document'
  if (isRootDoc) {
    for (const child of node.children ?? []) renderSemanticTree(child, { truncateUrls, depth: 0, lines })
    return lines
  }

  const indent = '  '.repeat(depth)
  if (node.role === 'text') {
    lines.push(`${indent}- text: ${node.name}`)
    return lines
  }

  let head = `${indent}- ${node.role}`
  if (node.name) head += ` "${escapeQuoted(node.name)}"`
  if (node.ref) head += ` [ref=${node.ref}]`
  for (const st of node.states) head += ` [${st}]`
  if (node.value) head += ` [value="${escapeQuoted(node.value)}"]`
  if (node.loc) head += ` loc=${node.loc}`
  if (node.url && (node.role === 'link' || node.role === 'iframe')) {
    head += ` -> ${formatInlineUrl(node.url, truncateUrls)}`
  }
  if (node.provenance === 'oopif' && node.role === 'iframe') head += ' (oopif)'

  if (node.children.length > 0) {
    if (node.children.length === 1
      && node.children[0].role === 'text'
      && !node.children[0].ref
      && node.children[0].children.length === 0
      && node.children[0].name
      && !node.name
      && !node.url
      && !node.value) {
      lines.push(`${head}: ${node.children[0].name}`)
      return lines
    }
    lines.push(`${head}:`)
    for (const child of node.children) renderSemanticTree(child, { truncateUrls, depth: depth + 1, lines })
  } else {
    lines.push(head)
  }
  return lines
}

export class SnapshotEngine {
  #gateway
  #refRegistry

  /**
   * @param {import('./gateway.js').CdpGateway} gateway
   * @param {import('./ref-registry.js').PageRefRegistry} refRegistry
   */
  constructor(gateway, refRegistry) {
    this.#gateway = gateway
    this.#refRegistry = refRegistry
  }

  /**
   * Capture a native-grade structured semantic snapshot.
   * @param {string} targetId
   * @param {{ scope?: 'only_within_viewport' | 'viewport' | 'full_page' | 'subtree', root?: number | string, frameId?: string, includeStableLocator?: boolean, interactiveOnly?: boolean, maxResultLength?: number }} [options]
   */
  async capture(targetId, options = {}) {
    const rawScope = options.scope ?? 'only_within_viewport'
    const scope = rawScope === 'viewport' ? 'only_within_viewport' : rawScope
    if (scope !== 'only_within_viewport' && scope !== 'full_page' && scope !== 'subtree') {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.INVALID_ARGUMENT,
        `Invalid snapshot scope "${options.scope}". Use "only_within_viewport", "full_page", or "subtree".`,
        { retryability: 'permanent' },
      )
    }

    let rootBackendNodeId = null
    let rootFrameId = options.frameId
    if (scope === 'subtree') {
      if (options.root === undefined || options.root === null || options.root === '') {
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.INVALID_ARGUMENT,
          'Snapshot scope "subtree" requires a valid root (@N ref or positive integer backendNodeId).',
          { retryability: 'permanent' },
        )
      }
      if (typeof options.root === 'number') {
        if (!Number.isInteger(options.root) || options.root <= 0) {
          throw new BrowserEngineError(BROWSER_ERROR_CODES.INVALID_ARGUMENT, 'Snapshot subtree root must be a positive integer backendNodeId.', { retryability: 'permanent' })
        }
        rootBackendNodeId = options.root
      } else {
        const parsed = parseRefToken(options.root)
        if (!parsed) {
          throw new BrowserEngineError(BROWSER_ERROR_CODES.INVALID_ARGUMENT, `Invalid subtree root "${options.root}".`, { retryability: 'permanent' })
        }
        const resolved = this.#refRegistry.resolve(targetId, parsed.canonical)
        rootBackendNodeId = resolved.backendNodeId
        rootFrameId = rootFrameId || resolved.frameId
      }
    } else if (options.root !== undefined || options.frameId !== undefined) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.INVALID_ARGUMENT,
        'Options "root" and "frameId" are only allowed when scope is "subtree".',
        { retryability: 'permanent' },
      )
    }

    const record = this.#gateway.getPageRecord(targetId) ?? await this.#gateway.attachPage(targetId)
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : undefined
    if (!record.mainFrameId) await this.#gateway.refreshFrameTree(targetId).catch(() => {})

    // Gather layout metrics + main session AXTree & DOMSnapshot + all attached OOPIFs in parallel.
    const metricsPromise = this.#gateway.send('Page.getLayoutMetrics', {}, { targetId, ...(timeoutMs ? { timeoutMs } : {}) }).catch(() => ({}))

    const captureFrameSession = async (sessionId, frameId, provenance) => {
      const isRootSession = sessionId === record.sessionId
      const [axRes, domRes] = await Promise.all([
        this.#gateway.send('Accessibility.getFullAXTree', { depth: -1 }, { targetId, sessionId, isRootSession, ...(timeoutMs ? { timeoutMs } : {}) }).catch(() => ({ nodes: [] })),
        this.#gateway.send('DOMSnapshot.captureSnapshot', {
          computedStyles: ['display', 'visibility', 'opacity'],
          includeDOMRects: true,
          includePaintOrder: true,
        }, { targetId, sessionId, isRootSession, ...(timeoutMs ? { timeoutMs } : {}) }).catch(() => null),
      ])
      const loaderId = sessionId === record.sessionId
        ? (record.frames.get(frameId)?.loaderId ?? '')
        : (record.childSessions.get(sessionId)?.loaderId ?? '')
      const documentId = `${frameId}:${loaderId || 'doc'}`
      return {
        sessionId,
        frameId,
        documentId,
        provenance,
        axNodes: axRes?.nodes ?? [],
        geometry: extractLayoutGeometry(domRes),
      }
    }

    const oopifEntries = [...record.childSessions.values()]
    const oopifFrameIds = new Set(oopifEntries.map(c => c.frameId || c.targetId))
    const sameOriginFrames = [...record.frames.values()].filter(f =>
      f.frameId !== record.mainFrameId && !oopifFrameIds.has(f.frameId),
    )

    const resolveFrameOwner = async (cid, preferredSessionId) => {
      const probeSessions = []
      if (preferredSessionId) probeSessions.push(preferredSessionId)
      if (!probeSessions.includes(record.sessionId)) probeSessions.push(record.sessionId)
      for (const entry of oopifEntries) {
        if ((entry.frameId || entry.targetId) === cid) continue
        if (!probeSessions.includes(entry.sessionId)) probeSessions.push(entry.sessionId)
      }
      for (const ownerSessionId of probeSessions) {
        const owner = await this.#gateway.send(
          'DOM.getFrameOwner',
          { frameId: cid },
          { targetId, sessionId: ownerSessionId, ...(timeoutMs ? { timeoutMs } : {}) },
        ).catch(() => null)
        if (Number.isInteger(owner?.backendNodeId)) {
          return { ownerSessionId, ownerBackendNodeId: owner.backendNodeId }
        }
      }
      return { ownerSessionId: null, ownerBackendNodeId: null }
    }

    const mainFrameId = record.mainFrameId ?? targetId
    const [metrics, mainCapture, ...childCaptures] = await Promise.all([
      metricsPromise,
      captureFrameSession(record.sessionId, mainFrameId, 'main'),
      ...oopifEntries.map(async child => {
        const cid = child.frameId || child.targetId
        const [cap, owner] = await Promise.all([
          captureFrameSession(child.sessionId, cid, 'oopif'),
          resolveFrameOwner(cid, child.parentSessionId || record.sessionId),
        ])
        const ownerFrameId = owner.ownerSessionId === record.sessionId
          ? (record.frames.get(cid)?.parentId ?? mainFrameId)
          : (oopifEntries.find(e => e.sessionId === owner.ownerSessionId)?.frameId ?? record.frames.get(cid)?.parentId ?? null)
        return { ...cap, ...owner, parentFrameId: ownerFrameId }
      }),
      ...sameOriginFrames.map(async child => {
        const frameSessionId = child.sessionId || record.sessionId
        const [axRes, owner] = await Promise.all([
          this.#gateway.send('Accessibility.getFullAXTree', { depth: -1, frameId: child.frameId }, { targetId, sessionId: frameSessionId, ...(timeoutMs ? { timeoutMs } : {}) }).catch(() => ({ nodes: [] })),
          resolveFrameOwner(child.frameId, frameSessionId),
        ])
        const documentId = `${child.frameId}:${child.loaderId || 'doc'}`
        return {
          sessionId: frameSessionId,
          frameId: child.frameId,
          documentId,
          provenance: 'same-origin',
          axNodes: axRes?.nodes ?? [],
          geometry: null, // populated from owning session DOMSnapshot below
          ...owner,
          parentFrameId: child.parentId ?? mainFrameId,
        }
      }),
    ])

    const viewport = metrics?.cssVisualViewport ?? metrics?.visualViewport ?? {
      pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 860,
    }
    const contentSize = metrics?.cssContentSize ?? metrics?.contentSize ?? {
      width: viewport.clientWidth ?? 1280,
      height: viewport.clientHeight ?? 860,
    }

    const liveDocumentIds = new Set([mainCapture.documentId])
    const collectInlinedDocuments = (axNodes, parentFrameId) => {
      if (!Array.isArray(axNodes)) return
      for (let i = 1; i < axNodes.length; i += 1) {
        const n = axNodes[i]
        if (!n) continue
        if (normalizeAxRole(n.role?.value ?? '') === 'document' && typeof n.frameId === 'string' && n.frameId && n.frameId !== parentFrameId) {
          liveDocumentIds.add(`${n.frameId}:inline`)
        }
      }
    }
    collectInlinedDocuments(mainCapture.axNodes, mainCapture.frameId)
    const childCapturesByOwnerKey = new Map()
    const geometryBySessionId = new Map([[mainCapture.sessionId, mainCapture.geometry]])
    const parentFrameIdByFrameId = new Map()
    const unownedChildCaptures = []
    for (const oc of childCaptures) {
      liveDocumentIds.add(oc.documentId)
      collectInlinedDocuments(oc.axNodes, oc.frameId)
      if (oc.sessionId && oc.geometry) geometryBySessionId.set(oc.sessionId, oc.geometry)
      if (oc.frameId && oc.parentFrameId) parentFrameIdByFrameId.set(oc.frameId, oc.parentFrameId)
      if (oc.ownerSessionId && Number.isInteger(oc.ownerBackendNodeId)) {
        childCapturesByOwnerKey.set(`${oc.ownerSessionId}:${oc.ownerBackendNodeId}`, oc)
      } else {
        unownedChildCaptures.push(oc)
      }
    }

    // Reconcile document generations in PageRefRegistry before allocating refs.
    this.#refRegistry.invalidateChangedDocuments(targetId, liveDocumentIds)

    const buildCompleteTree = (clip) => {
      const stitchedOwners = new Set()
      const clippedOwners = new Set()
      const visitedFrames = new Set([mainCapture.frameId])
      const buildChildCapture = (oc) => {
        if (!oc || visitedFrames.has(oc.frameId)) return null
        visitedFrames.add(oc.frameId)
        const sessionGeometry = oc.geometry ?? geometryBySessionId.get(oc.sessionId) ?? new Map()
        return buildAxTreeFromFlat(oc.axNodes, sessionGeometry, {
          sessionId: oc.sessionId,
          frameId: oc.frameId,
          documentId: oc.documentId,
          provenance: oc.provenance,
          resolveChildTree,
          stitchedOwners,
          clippedOwners,
          viewport,
          clipViewport: false,
        })
      }
      const resolveChildTree = (ownerKey) => {
        const oc = childCapturesByOwnerKey.get(ownerKey)
        return oc ? buildChildCapture(oc) : null
      }
      const rootTree = buildAxTreeFromFlat(mainCapture.axNodes, mainCapture.geometry, {
        sessionId: mainCapture.sessionId,
        frameId: mainCapture.frameId,
        documentId: mainCapture.documentId,
        provenance: 'main',
        resolveChildTree,
        stitchedOwners,
        clippedOwners,
        viewport,
        clipViewport: clip,
      })
      if (rootTree && scope !== 'subtree') {
        const appendOrphan = (oc) => {
          const orphan = buildChildCapture(oc)
          if (!orphan) return
          rootTree.children.push({
            role: 'iframe',
            name: '',
            value: '',
            url: '',
            states: [],
            interactive: false,
            backendNodeId: null,
            frameId: orphan.frameId,
            sessionId: orphan.sessionId,
            documentId: orphan.documentId,
            provenance: orphan.provenance,
            rect: null,
            ref: null,
            loc: null,
            children: [orphan],
          })
        }
        // Preserve any owned iframe trees that were not stitched into the host AX tree,
        // while excluding captures clipped below the viewport (including their nested descendants).
        const clippedFrameIds = new Set()
        for (const ownerKey of clippedOwners) {
          const clippedCap = childCapturesByOwnerKey.get(ownerKey)
          if (clippedCap?.frameId) clippedFrameIds.add(clippedCap.frameId)
        }
        const hasClippedAncestor = (fid) => {
          if (!clip || clippedFrameIds.size === 0 || !fid) return false
          const seen = new Set()
          let cur = fid
          while (cur && !seen.has(cur)) {
            if (clippedFrameIds.has(cur)) return true
            seen.add(cur)
            cur = parentFrameIdByFrameId.get(cur) ?? null
          }
          return false
        }
        for (const [ownerKey, oc] of childCapturesByOwnerKey) {
          if (stitchedOwners.has(ownerKey) || clippedOwners.has(ownerKey) || hasClippedAncestor(oc.frameId)) continue
          appendOrphan(oc)
        }
        for (const oc of unownedChildCaptures) {
          if (hasClippedAncestor(oc.frameId)) continue
          appendOrphan(oc)
        }
      }
      return rootTree
    }

    const clipViewport = scope === 'only_within_viewport'
    let tree = buildCompleteTree(clipViewport)

    // If viewport clipping yields an empty tree on a tiny/unlaid-out page, retry unclipped cleanly.
    if (clipViewport && (!tree || (tree.children?.length ?? 0) === 0)) {
      tree = buildCompleteTree(false)
    }

    if (scope === 'subtree' && tree) {
      const sub = findSubtreeByBackendNodeId(tree, rootBackendNodeId, rootFrameId)
      if (!sub) {
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.STALE_REF,
          'Subtree root element is no longer present in the document. Take a new full snapshot.',
          { retryability: 'permanent' },
        )
      }
      tree = sub
    }

    // Collect interactive nodes before compaction so refs protect them from container collapse.
    const interactiveNodes = collectInteractiveNodes(tree)

    // Batch-compute proven unique `loc=` locators for main-frame interactive nodes only
    // (iframe/OOPIF nodes stay uniquely addressed by [ref=eN] without cross-frame selector collision).
    if (options.includeStableLocator !== false && interactiveNodes.length > 0) {
      const mainNodes = interactiveNodes.filter(n => n.provenance === 'main').slice(0, MAX_LOCATOR_BATCH)
      if (mainNodes.length > 0) await this.#populateProvenLocators(targetId, mainNodes)
    }

    const rawRefs = interactiveNodes.map(n => ({
      backendNodeId: n.backendNodeId,
      frameId: n.frameId,
      sessionId: n.sessionId,
      documentId: n.documentId,
      frameProvenance: n.provenance,
      role: n.role,
      name: n.name,
      ...(n.loc ? { loc: n.loc } : {}),
    }))

    const assignedRefs = scope === 'subtree'
      ? this.#refRegistry.merge(targetId, rawRefs)
      : this.#refRegistry.replace(targetId, rawRefs)

    for (let i = 0; i < interactiveNodes.length; i += 1) {
      interactiveNodes[i].ref = assignedRefs[i].canonical
    }

    if (options.interactiveOnly) {
      tree = {
        role: 'document',
        name: '',
        value: '',
        url: '',
        states: [],
        interactive: false,
        backendNodeId: null,
        frameId: mainCapture.frameId,
        sessionId: mainCapture.sessionId,
        documentId: mainCapture.documentId,
        provenance: 'main',
        rect: null,
        ref: null,
        loc: null,
        children: interactiveNodes.map(n => ({ ...n, children: [] })),
      }
    }

    const compacted = compactSemanticTree(tree)
    const lines = renderSemanticTree(compacted, { truncateUrls: false })
    let content = lines.join('\n')
    if (content.length > 20_000) {
      content = renderSemanticTree(compacted, { truncateUrls: true }).join('\n')
    }
    if (Number.isInteger(options.maxResultLength) && options.maxResultLength > 0 && content.length > options.maxResultLength) {
      content = `${content.slice(0, options.maxResultLength)}\n...(truncated at ${options.maxResultLength} chars)`
    }

    const scrollTop = Math.max(0, Math.round(viewport.pageY ?? 0))
    const viewportHeight = Math.max(1, Math.round(viewport.clientHeight ?? 860))
    const contentHeight = Math.max(viewportHeight, Math.round(contentSize.height ?? viewportHeight))
    const scrollBottom = Math.min(contentHeight, scrollTop + viewportHeight)
    const percentVisible = Math.min(100, Math.round((scrollBottom / contentHeight) * 100))

    return {
      content,
      refs: assignedRefs,
      scope,
      viewport: {
        scrollTop,
        scrollBottom,
        viewportHeight,
        contentHeight,
        percentVisible,
        hasMoreBelow: scrollBottom + 16 < contentHeight,
        hasMoreAbove: scrollTop > 16,
      },
    }
  }

  async #populateProvenLocators(targetId, nodes) {
    const groups = new Map()
    for (const node of nodes) {
      const key = `${node.sessionId ?? ''}|${node.frameId ?? ''}`
      let list = groups.get(key)
      if (!list) {
        list = { sessionId: node.sessionId, frameId: node.frameId, nodes: [] }
        groups.set(key, list)
      }
      list.nodes.push(node)
    }

    await Promise.all([...groups.values()].map(async group => {
      let world
      try {
        world = await this.#gateway.ensureIsolatedWorld(targetId, {
          sessionId: group.sessionId,
          frameId: group.frameId,
        })
      } catch {
        return
      }

      const resolved = await Promise.all(group.nodes.map(async node => {
        try {
          const r = await this.#gateway.send('DOM.resolveNode', {
            backendNodeId: node.backendNodeId,
            executionContextId: world.executionContextId,
          }, { targetId, sessionId: world.sessionId })
          return r?.object?.objectId ?? null
        } catch {
          return null
        }
      }))

      // Build an array inside the isolated world using a single call per batch by attaching resolved objectIds.
      // Because CDP callFunctionOn takes arguments as RemoteObjectIds, we pass them as rest arguments directly.
      const validIndices = []
      const objectIds = []
      const roles = []
      for (let i = 0; i < resolved.length; i += 1) {
        if (!resolved[i]) continue
        validIndices.push(i)
        objectIds.push(resolved[i])
        roles.push(group.nodes[i].role)
      }
      if (objectIds.length === 0) return

      // Chunk to <= 64 args per call to stay well inside V8 argument limits.
      const CHUNK = 64
      try {
        for (let start = 0; start < objectIds.length; start += CHUNK) {
          const sliceIds = objectIds.slice(start, start + CHUNK)
          const sliceRoles = roles.slice(start, start + CHUNK)
          const sliceIdx = validIndices.slice(start, start + CHUNK)
          const callRes = await this.#gateway.send('Runtime.callFunctionOn', {
            objectId: sliceIds[0],
            functionDeclaration: `function(roles, ...els) { return (${BATCH_LOCATOR_FN})(els, roles); }`,
            arguments: [
              { value: sliceRoles },
              ...sliceIds.map(objectId => ({ objectId })),
            ],
            returnByValue: true,
          }, { targetId, sessionId: world.sessionId }).catch(() => null)
          const locs = callRes?.result?.value
          if (Array.isArray(locs)) {
            for (let j = 0; j < locs.length; j += 1) {
              if (typeof locs[j] === 'string' && locs[j]) {
                group.nodes[sliceIdx[j]].loc = locs[j]
              }
            }
          }
        }
      } finally {
        for (const objectId of objectIds) {
          void this.#gateway.transport.send('Runtime.releaseObject', { objectId }, { sessionId: world.sessionId }).catch(() => {})
        }
      }
    }))
  }
}
