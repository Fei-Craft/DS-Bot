// ElementResolver & ActionTarget:
// - Resolves 6 target expressions: @N / eN, loc=css:..., loc=role:..., loc=href:..., xpath=..., raw CSS.
// - Separates `transient` (waitable) vs `permanent` (fail-fast) resolution errors.
// - Checks Shadow DOM + <slot> composed-tree disabled & aria-disabled state.
// - Computes largest viewport-intersection click center via getClientRects / DOM.getContentQuads
//   with Shadow-DOM-piercing hit-test occlusion verification and OOPIF coordinate translation.
import { randomUUID } from 'node:crypto'
import { BROWSER_ERROR_CODES, BrowserEngineError } from './errors.js'
import { isMissingContextError } from './gateway.js'
import { isSessionClosedCdpError } from './transport.js'
import { parseRefToken } from './ref-registry.js'

const COMPOSED_INTERACTION_CHECK_FN = `function(checkClickability) {
  const el = this;
  if (!el || !el.isConnected) return { ok: false, reason: 'detached' };

  const composedParent = (node) => {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode ? node.getRootNode() : null;
    return (root && root.host) ? root.host : null;
  };

  const NATIVE_DISABLEABLE = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'OPTGROUP', 'FIELDSET']);
  let cur = el;
  while (cur) {
    if (cur.nodeType === 1) {
      if (cur.inert === true || (cur.hasAttribute && cur.hasAttribute('inert'))) {
        return { ok: false, reason: 'disabled', detail: 'inert' };
      }
      // Skip ancestor FIELDSET because HTML exempts controls inside its first <legend>;
      // native form controls already reflect enclosing disabled fieldsets in el.matches(':disabled').
      if ((cur === el || cur.tagName !== 'FIELDSET') && NATIVE_DISABLEABLE.has(cur.tagName) && cur.matches && cur.matches(':disabled')) {
        return { ok: false, reason: 'disabled', detail: cur.tagName.toLowerCase() + ':disabled' };
      }
      const ariaDisabled = cur.getAttribute && cur.getAttribute('aria-disabled');
      if (ariaDisabled === 'true') {
        return { ok: false, reason: 'disabled', detail: 'aria-disabled="true"' };
      }
    }
    cur = composedParent(cur);
  }

  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
    return { ok: false, reason: 'hidden' };
  }

  const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement.clientHeight || 860;
  const rects = Array.from(el.getClientRects ? el.getClientRects() : []);
  if (rects.length === 0) {
    const r = el.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) rects.push(r);
  }
  if (rects.length === 0) return { ok: false, reason: 'zero-rect' };

  let best = null;
  let bestArea = -1;
  for (const r of rects) {
    if (r.width <= 0 || r.height <= 0) continue;
    const ix0 = Math.max(0, r.left);
    const iy0 = Math.max(0, r.top);
    const ix1 = Math.min(vw, r.right);
    const iy1 = Math.min(vh, r.bottom);
    const area = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
    if (area > bestArea) {
      bestArea = area;
      best = area > 0
        ? { x: (ix0 + ix1) / 2, y: (iy0 + iy1) / 2, inViewport: true }
        : { x: r.left + r.width / 2, y: r.top + r.height / 2, inViewport: false };
    }
  }
  if (!best) return { ok: false, reason: 'zero-rect' };

  if (checkClickability && best.inViewport) {
    const deepElementFromPoint = (x, y) => {
      let root = document;
      let hit = null;
      for (let guard = 0; guard < 16; guard += 1) {
        const next = root.elementFromPoint ? root.elementFromPoint(x, y) : null;
        if (!next || next === hit) break;
        hit = next;
        if (hit.shadowRoot) root = hit.shadowRoot;
        else break;
      }
      return hit;
    };
    const isComposedDescendant = (ancestor, candidate) => {
      let n = candidate;
      while (n) {
        if (n === ancestor) return true;
        n = composedParent(n);
      }
      return false;
    };
    const isSlottedInside = (ancestor, candidate) => {
      if (!ancestor || typeof ancestor.querySelectorAll !== 'function') return false;
      for (const slot of ancestor.querySelectorAll('slot')) {
        const assigned = typeof slot.assignedNodes === 'function' ? slot.assignedNodes({ flatten: true }) : [];
        for (const node of assigned) {
          if (node === candidate || (node.contains && node.contains(candidate))) return true;
        }
      }
      return false;
    };
    const topEl = deepElementFromPoint(best.x, best.y);
    if (topEl && !isComposedDescendant(el, topEl) && !isComposedDescendant(topEl, el) && !isSlottedInside(el, topEl)) {
      const desc = (topEl.tagName || '').toLowerCase()
        + (topEl.id ? '#' + topEl.id : '')
        + (topEl.getAttribute?.('role') ? '[role="' + topEl.getAttribute('role') + '"]' : '');
      return { ok: false, reason: 'obscured', detail: desc || 'overlay', x: best.x, y: best.y };
    }
  }

  return { ok: true, x: best.x, y: best.y, inViewport: best.inViewport };
}`

// Shared role-to-CSS selector and accessible-name matching helpers compiled into both
// SnapshotEngine (`BATCH_LOCATOR_FN`) and ElementResolver (`RESOLVE_LOCATOR_EXPR`) so
// emitted `loc=role:...` locators always match resolution 1:1 without false uniqueness.
export const ROLE_MATCH_HELPERS_SOURCE = `
  const roleSelectorFor = (role, escapeAttr) => (
    role === 'button' ? 'button,[role="button"],input[type="submit"],input[type="button"]'
    : role === 'link' ? 'a[href],[role="link"]'
    : role === 'textbox' ? 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]),textarea,[role="textbox"]'
    : role === 'checkbox' ? 'input[type="checkbox"],[role="checkbox"]'
    : role === 'radio' ? 'input[type="radio"],[role="radio"]'
    : role === 'combobox' ? 'select,[role="combobox"]'
    : '[role="' + escapeAttr(role) + '"]'
  );
  const roleAccessibleName = (c) => (
    c.getAttribute('aria-label') || c.textContent || c.getAttribute('placeholder') || ''
  ).replace(/\\s+/g, ' ').trim();
`

const RESOLVE_LOCATOR_EXPR = (kind, value, slotKey) => `(() => {
  const kind = ${JSON.stringify(kind)};
  const value = ${JSON.stringify(value)};
  const slotKey = ${JSON.stringify(slotKey)};
  const attrEscape = (s) => String(s).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
  ${ROLE_MATCH_HELPERS_SOURCE}
  let matches = [];
  try {
    if (kind === 'css') {
      matches = Array.from(document.querySelectorAll(value));
    } else if (kind === 'href') {
      matches = Array.from(document.querySelectorAll('a[href="' + attrEscape(value) + '"]'));
    } else if (kind === 'xpath') {
      const snap = document.evaluate(value, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (let i = 0; i < snap.snapshotLength; i += 1) {
        const node = snap.snapshotItem(i);
        if (node && node.nodeType === 1) matches.push(node);
      }
    } else if (kind === 'role') {
      const m = /^([a-z0-9_-]+)(?:\\[name='((?:[^'\\\\]|\\\\.)*)'\\])?$/i.exec(value);
      if (!m) return { error: 'invalid', message: 'Invalid role locator syntax: ' + value };
      const role = m[1].toLowerCase();
      const wantName = m[2] !== undefined ? m[2].replace(/\\\\(['\\\\])/g, '$1') : null;
      const candidates = Array.from(document.querySelectorAll(roleSelectorFor(role, attrEscape)));
      matches = wantName === null ? candidates : candidates.filter(c => roleAccessibleName(c) === wantName);
    }
  } catch (err) {
    return { error: 'invalid', message: String(err && err.message || err) };
  }
  if (matches.length === 0) return { error: 'not-found' };
  if (matches.length > 1) return { error: 'ambiguous', count: matches.length };
  window[slotKey] = matches[0];
  return { ok: true };
})()`

/**
 * Parse any user/model target expression into a typed descriptor.
 */
export function parseTargetSpec(input) {
  const raw = String(input ?? '').trim()
  if (!raw) {
    throw new BrowserEngineError(BROWSER_ERROR_CODES.INVALID_ARGUMENT, 'Target selector/ref cannot be empty.', { retryability: 'permanent' })
  }
  if (raw.startsWith('loc=css:')) return { kind: 'css', value: raw.slice('loc=css:'.length), raw }
  if (raw.startsWith('loc=role:')) return { kind: 'role', value: raw.slice('loc=role:'.length), raw }
  if (raw.startsWith('loc=href:')) return { kind: 'href', value: raw.slice('loc=href:'.length), raw }
  if (raw.startsWith('xpath=')) return { kind: 'xpath', value: raw.slice('xpath='.length), raw }
  const ref = parseRefToken(raw)
  if (ref) return { kind: 'ref', ref, raw }
  return { kind: 'css', value: raw, raw }
}

export class ElementResolver {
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
   * Resolve a ref or locator expression to a live CDP node target.
   * Returns `{ targetId, sessionId, frameId, documentId, backendNodeId, frameProvenance, ref?, identity }`.
   */
  async resolve(targetId, targetInput) {
    const spec = parseTargetSpec(targetInput)
    const record = this.#gateway.getPageRecord(targetId) ?? await this.#gateway.attachPage(targetId)

    if (spec.kind === 'ref') {
      const entry = this.#refRegistry.resolve(targetId, spec.ref.canonical)
      // Rebind cached sessionId against currently live gateway sessions so a transient root detach
      // or >60s idle reattach (S1 -> S2) never dispatches cached refs onto a dead sessionId, while
      // refs from detached OOPIFs / detached OOPIF subframes fail permanently with STALE_REF.
      let sessionId = null
      if (!entry.sessionId || entry.sessionId === record.sessionId || record.childSessions.has(entry.sessionId)) {
        sessionId = entry.sessionId ?? record.sessionId
      } else if (entry.frameProvenance === 'oopif') {
        for (const child of record.childSessions.values()) {
          if (child.frameId === entry.frameId || child.targetId === entry.frameId) {
            sessionId = child.sessionId
            break
          }
        }
        if (!sessionId) {
          throw new BrowserEngineError(
            BROWSER_ERROR_CODES.STALE_REF,
            `No element ${entry.canonical}. Take a new snapshot; refs change when the page changes.`,
            { retryability: 'permanent', details: { ref: entry.canonical, reason: 'session-detached', frameId: entry.frameId } },
          )
        }
      } else {
        const frameInfo = entry.frameId ? record.frames?.get?.(entry.frameId) : null
        if (frameInfo?.sessionId && (frameInfo.sessionId === record.sessionId || record.childSessions.has(frameInfo.sessionId))) {
          sessionId = frameInfo.sessionId
        } else if (
          entry.frameProvenance === 'main'
          || !entry.frameId
          || entry.frameId === record.mainFrameId
          || (frameInfo && (!frameInfo.sessionId || frameInfo.sessionId === record.sessionId))
        ) {
          sessionId = record.sessionId
        } else {
          throw new BrowserEngineError(
            BROWSER_ERROR_CODES.STALE_REF,
            `No element ${entry.canonical}. Take a new snapshot; refs change when the page changes.`,
            { retryability: 'permanent', details: { ref: entry.canonical, reason: 'frame-detached', frameId: entry.frameId } },
          )
        }
      }
      return {
        targetId,
        sessionId,
        frameId: entry.frameId || record.mainFrameId || targetId,
        documentId: entry.documentId,
        backendNodeId: entry.backendNodeId,
        frameProvenance: entry.frameProvenance,
        ref: entry.canonical,
        identity: entry.identity,
        role: entry.role,
        name: entry.name,
      }
    }

    // Search main frame first, then same-origin child iframes (excluding any frameIds that
    // have migrated into OOPIF childSessions), then attached OOPIF sessions.
    const oopifFrameIds = new Set(
      [...record.childSessions.values()].map(c => c.frameId || c.targetId).filter(Boolean),
    )
    const sameOriginFrames = [...(record.frames?.values?.() ?? [])]
      .filter(f => f?.frameId && f.frameId !== record.mainFrameId && f.provenance !== 'oopif' && !oopifFrameIds.has(f.frameId))
      .map(f => ({
        sessionId: f.sessionId || record.sessionId,
        frameId: f.frameId,
        provenance: 'same-origin',
      }))
    const framesToCheck = [
      { sessionId: record.sessionId, frameId: record.mainFrameId ?? targetId, provenance: 'main' },
      ...sameOriginFrames,
      ...[...record.childSessions.values()].map(c => ({
        sessionId: c.sessionId,
        frameId: c.frameId || c.targetId,
        provenance: 'oopif',
      })),
    ]

    const isSkippableSubframeError = (error) => isMissingContextError(error)
      || isSessionClosedCdpError(error)
      || error?.code === BROWSER_ERROR_CODES.TARGET_CLOSED

    const matches = []
    for (const frame of framesToCheck) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let world
        try {
          world = await this.#gateway.ensureIsolatedWorld(targetId, {
            sessionId: frame.sessionId,
            frameId: frame.frameId,
          })
        } catch (error) {
          if (frame.provenance !== 'main' && isSkippableSubframeError(error)) break
          throw error
        }
        const slotKey = `__dsb_tmp_${randomUUID().replace(/-/g, '')}`
        let probe
        try {
          probe = await this.#gateway.send('Runtime.evaluate', {
            expression: RESOLVE_LOCATOR_EXPR(spec.kind, spec.value, slotKey),
            contextId: world.executionContextId,
            returnByValue: true,
          }, { targetId, sessionId: world.sessionId })
        } catch (error) {
          if (attempt === 0 && isMissingContextError(error)) {
            this.#gateway.invalidateIsolatedWorld?.(world.cacheKey)
            continue
          }
          if (frame.provenance !== 'main' && isSkippableSubframeError(error)) break
          throw error
        }
        const val = probe?.result?.value
        if (val?.error === 'invalid') {
          throw new BrowserEngineError(
            BROWSER_ERROR_CODES.INVALID_ARGUMENT,
            `Invalid selector "${spec.raw}": ${val.message}`,
            { retryability: 'permanent' },
          )
        }
        if (val?.error === 'ambiguous') {
          throw new BrowserEngineError(
            BROWSER_ERROR_CODES.AMBIGUOUS_TARGET,
            `Selector "${spec.raw}" matched ${val.count} elements. Narrow the selector or use an explicit [ref=eN].`,
            { retryability: 'permanent', details: { count: val.count, selector: spec.raw } },
          )
        }
        if (val?.ok) {
          // Fetch RemoteObject from per-call isolated-world slot so concurrent waitFor/resolve calls never race.
          let remote
          try {
            remote = await this.#gateway.send('Runtime.evaluate', {
              expression: `(() => { const k = ${JSON.stringify(slotKey)}; const el = window[k]; delete window[k]; return el; })()`,
              contextId: world.executionContextId,
              returnByValue: false,
            }, { targetId, sessionId: world.sessionId })
          } catch (error) {
            if (attempt === 0 && isMissingContextError(error)) {
              this.#gateway.invalidateIsolatedWorld?.(world.cacheKey)
              continue
            }
            throw error
          }
          const objectId = remote?.result?.objectId
          if (!objectId) break
          try {
            const { node } = await this.#gateway.send('DOM.describeNode', { objectId }, { targetId, sessionId: world.sessionId })
            if (Number.isInteger(node?.backendNodeId) && node.backendNodeId > 0) {
              const loaderId = frame.sessionId === record.sessionId
                ? (record.frames.get(frame.frameId)?.loaderId ?? '')
                : (record.childSessions.get(frame.sessionId)?.loaderId ?? '')
              const documentId = `${frame.frameId}:${loaderId || 'doc'}`
              matches.push({
                targetId,
                sessionId: world.sessionId,
                frameId: frame.frameId,
                documentId,
                backendNodeId: node.backendNodeId,
                frameProvenance: frame.provenance,
                ref: spec.raw,
                identity: `${frame.provenance}|${frame.frameId}|${documentId}|${node.backendNodeId}`,
              })
            }
          } finally {
            void this.#gateway.transport.send('Runtime.releaseObject', { objectId }, { sessionId: world.sessionId }).catch(() => {})
          }
        }
        break
      }
    }

    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.AMBIGUOUS_TARGET,
        `Selector "${spec.raw}" matched elements across ${matches.length} frames. Use an explicit [ref=eN] from browser_snapshot.`,
        { retryability: 'permanent', details: { count: matches.length, selector: spec.raw } },
      )
    }

    throw new BrowserEngineError(
      BROWSER_ERROR_CODES.ELEMENT_NOT_FOUND,
      `Element "${spec.raw}" was not found on the page.`,
      { retryability: 'transient', details: { selector: spec.raw } },
    )
  }

  /**
   * Scroll any enclosing OOPIF host `<iframe>` owners top-down from the root page session down to
   * `resolved.sessionId`, then scroll `resolved.backendNodeId` itself into view.
   */
  async scrollTargetIntoView(resolved) {
    if (!resolved?.backendNodeId) return
    const record = this.#gateway.getPageRecord(resolved.targetId)
    if (record && resolved.sessionId && resolved.sessionId !== record.sessionId) {
      // Collect enclosing OOPIF owner hops bottom-up, then scroll them top-down so outer
      // iframes enter the root viewport before inner frames and leaf controls scroll.
      const hops = []
      const seenSessions = new Set()
      let curSessionId = resolved.sessionId
      for (let depth = 0; depth < 8 && curSessionId && curSessionId !== record.sessionId; depth += 1) {
        if (seenSessions.has(curSessionId)) break
        seenSessions.add(curSessionId)
        const child = record.childSessions.get(curSessionId)
        if (!child) break
        const parentSessionId = child.parentSessionId || record.sessionId
        const oopifFrameId = child.frameId || child.targetId
        if (oopifFrameId) hops.push({ ownerSessionId: parentSessionId, frameId: oopifFrameId })
        curSessionId = parentSessionId
      }
      hops.reverse()
      for (const hop of hops) {
        const isRootHop = hop.ownerSessionId === record.sessionId
        const owner = await this.#gateway.send('DOM.getFrameOwner', { frameId: hop.frameId }, {
          targetId: resolved.targetId,
          sessionId: hop.ownerSessionId,
          isRootSession: isRootHop,
        }).catch((err) => {
          if (err?.code === BROWSER_ERROR_CODES.DIALOG_OPEN) throw err
          return null
        })
        if (Number.isInteger(owner?.backendNodeId)) {
          await this.#gateway.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId }, {
            targetId: resolved.targetId,
            sessionId: hop.ownerSessionId,
            isRootSession: isRootHop,
          }).catch((err) => {
            if (err?.code === BROWSER_ERROR_CODES.DIALOG_OPEN) throw err
          })
        }
      }
    }
    const liveSessionId = this.#gateway.resolveLiveSessionId(resolved.targetId, resolved.sessionId)
    await this.#gateway.send('DOM.scrollIntoViewIfNeeded', {
      backendNodeId: resolved.backendNodeId,
    }, { targetId: resolved.targetId, sessionId: liveSessionId }).catch((err) => {
      if (err?.code === BROWSER_ERROR_CODES.DIALOG_OPEN) throw err
    })
  }

  /**
   * Scroll element into view, verify composed-tree operability (disabled/aria-disabled/visibility/occlusion),
   * and compute root-viewport click coordinates (translating OOPIF iframe offsets automatically).
   */
  async computeActionPoint(resolved, { checkClickability = true } = {}) {
    await this.scrollTargetIntoView(resolved)

    const check = await this.#gateway.callFunctionOnNode(
      resolved.targetId,
      resolved.backendNodeId,
      COMPOSED_INTERACTION_CHECK_FN,
      [checkClickability],
      { sessionId: resolved.sessionId, frameId: resolved.frameId },
    )

    if (!check || !check.ok) {
      const reason = check?.reason ?? 'detached'
      if (reason === 'disabled') {
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.ELEMENT_DISABLED,
          `Element ${resolved.ref ?? ''} is disabled (not enabled: ${check.detail}).`,
          { retryability: 'permanent', details: check },
        )
      }
      if (reason === 'obscured') {
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.ELEMENT_OBSCURED,
          `Element ${resolved.ref ?? ''} is obscured by ${check.detail}.`,
          { retryability: 'transient', details: check },
        )
      }
      if (reason === 'detached') {
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.STALE_REF,
          `Element ${resolved.ref ?? ''} is detached from the DOM. Take a new snapshot.`,
          { retryability: 'permanent' },
        )
      }
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.ELEMENT_NOT_FOUND,
        `Element ${resolved.ref ?? ''} is not visible (${reason}).`,
        { retryability: 'transient', details: check },
      )
    }

    if (checkClickability && check.inViewport === false) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.ELEMENT_NOT_FOUND,
        `Element ${resolved.ref ?? ''} lies outside the visible viewport (${Math.round(check.x)}, ${Math.round(check.y)}).`,
        { retryability: 'transient', details: check },
      )
    }

    let x = check.x
    let y = check.y

    // Translate frame-local coordinates into top-level viewport coordinates for both
    // same-origin nested iframes and cross-origin OOPIFs.
    const record = this.#gateway.getPageRecord(resolved.targetId)
    const isSubframe = Boolean(record && resolved.frameId && resolved.frameId !== record.mainFrameId)
    if (isSubframe) {
      const offset = await this.#computeTotalFrameOffset(record, resolved.frameId, resolved.sessionId)
      x += offset.x
      y += offset.y
      if (checkClickability) {
        const metrics = await this.#gateway.send('Page.getLayoutMetrics', {}, {
          targetId: resolved.targetId,
          sessionId: record.sessionId,
        }).catch(() => null)
        const vp = metrics?.cssVisualViewport || metrics?.layoutViewport || null
        const vw = Number(vp?.clientWidth ?? 0)
        const vh = Number(vp?.clientHeight ?? 0)
        if (x < 0 || y < 0 || (vw > 0 && x > vw) || (vh > 0 && y > vh)) {
          throw new BrowserEngineError(
            BROWSER_ERROR_CODES.ELEMENT_NOT_FOUND,
            `Element ${resolved.ref ?? ''} in subframe lies outside the visible viewport (${Math.round(x)}, ${Math.round(y)}).`,
            { retryability: 'transient', details: { x, y, vw, vh } },
          )
        }
      }
    }

    return { x: Math.round(x), y: Math.round(y) }
  }

  /**
   * Resolve a single inner element matching `selector` inside an already-resolved container node
   * (used for wrapped editable containers such as `<div role="textbox"><input></div>`).
   */
  async resolveInner(resolved, selector) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const world = await this.#gateway.ensureIsolatedWorld(resolved.targetId, {
        sessionId: resolved.sessionId,
        frameId: resolved.frameId,
      })
      let outerObjectId = null
      let innerObjectId = null
      try {
        const res = await this.#gateway.send('DOM.resolveNode', {
          backendNodeId: resolved.backendNodeId,
          executionContextId: world.executionContextId,
        }, { targetId: resolved.targetId, sessionId: world.sessionId })
        outerObjectId = res?.object?.objectId
        if (!outerObjectId) return null
        const callRes = await this.#gateway.send('Runtime.callFunctionOn', {
          objectId: outerObjectId,
          functionDeclaration: 'function(sel) { return this.querySelector ? this.querySelector(sel) : null; }',
          arguments: [{ value: String(selector) }],
          returnByValue: false,
        }, { targetId: resolved.targetId, sessionId: world.sessionId })
        innerObjectId = callRes?.result?.objectId
        if (!innerObjectId) return null
        const { node } = await this.#gateway.send('DOM.describeNode', { objectId: innerObjectId }, {
          targetId: resolved.targetId,
          sessionId: world.sessionId,
        })
        if (!Number.isInteger(node?.backendNodeId) || node.backendNodeId <= 0) return null
        return {
          ...resolved,
          backendNodeId: node.backendNodeId,
          identity: `${resolved.frameProvenance}|${resolved.frameId}|${resolved.documentId}|${node.backendNodeId}`,
        }
      } catch (error) {
        if (attempt === 0 && isMissingContextError(error)) {
          this.#gateway.invalidateIsolatedWorld?.(world.cacheKey)
          continue
        }
        return null
      } finally {
        if (innerObjectId) {
          void this.#gateway.transport.send('Runtime.releaseObject', { objectId: innerObjectId }, { sessionId: world.sessionId }).catch(() => {})
        }
        if (outerObjectId) {
          void this.#gateway.transport.send('Runtime.releaseObject', { objectId: outerObjectId }, { sessionId: world.sessionId }).catch(() => {})
        }
      }
    }
    return null
  }

  async #computeTotalFrameOffset(record, frameId, leafSessionId) {
    let totalX = 0
    let totalY = 0
    let curFrameId = frameId
    let curSessionId = leafSessionId || record.sessionId
    for (let depth = 0; depth < 8 && curFrameId && curFrameId !== record.mainFrameId; depth += 1) {
      if (curSessionId === record.sessionId) {
        // Chromium's DOM.getContentQuads in the top-level root session already transforms through
        // all ancestor same-origin iframes up to the top-level viewport; add once and stop.
        const delta = await this.#computeFrameOffset(record.targetId, curFrameId, record.sessionId, true)
        totalX += delta.x
        totalY += delta.y
        break
      }
      const child = record.childSessions.get(curSessionId)
      if (child?.frameId && curFrameId !== child.frameId) {
        // Same-origin subframe hosted inside an OOPIF session: resolve its cumulative offset
        // inside the OOPIF's local-root viewport first, then step up to the OOPIF root frame.
        const innerDelta = await this.#computeFrameOffset(record.targetId, curFrameId, curSessionId, false)
        totalX += innerDelta.x
        totalY += innerDelta.y
        curFrameId = child.frameId
        continue
      }
      const parentSessionId = child?.parentSessionId || record.sessionId
      const delta = await this.#computeFrameOffset(record.targetId, curFrameId, parentSessionId, parentSessionId === record.sessionId)
      totalX += delta.x
      totalY += delta.y
      if (parentSessionId === record.sessionId) {
        // parentSessionId is the top-level local root, so delta already includes any
        // intermediate same-origin ancestor iframe offsets up to the top-level viewport.
        break
      }
      curFrameId = record.childSessions.get(parentSessionId)?.frameId || record.mainFrameId
      curSessionId = parentSessionId
    }
    return { x: totalX, y: totalY }
  }

  async #computeFrameOffset(targetId, frameId, ownerSessionId, isRootSession = false) {
    try {
      const { backendNodeId } = await this.#gateway.send('DOM.getFrameOwner', { frameId }, { targetId, sessionId: ownerSessionId, isRootSession })
      if (!Number.isInteger(backendNodeId)) return { x: 0, y: 0 }
      const { quads } = await this.#gateway.send('DOM.getContentQuads', { backendNodeId }, { targetId, sessionId: ownerSessionId, isRootSession })
      if (Array.isArray(quads) && quads.length > 0 && quads[0].length >= 8) {
        const q = quads[0]
        return { x: Math.min(q[0], q[2], q[4], q[6]), y: Math.min(q[1], q[3], q[5], q[7]) }
      }
    } catch {}
    return { x: 0, y: 0 }
  }
}
