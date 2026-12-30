// Strict-lifecycle element reference registry with monotonic ref IDs,
// document-generation invalidation, tombstone protection, and host-side delete nonces.
import { randomUUID } from 'node:crypto'
import { BROWSER_ERROR_CODES, BrowserEngineError } from './errors.js'

export const MAX_INVALIDATED_TOMBSTONES = 10_000
export const MAX_SUPERSEDED_RECORDS = 500

/**
 * Compute stable node identity key across snapshots within the same live document.
 * When frameProvenance is 'unknown', returns null to forbid cross-snapshot reuse.
 * @param {{ frameProvenance?: string, frameId?: string, documentId?: string, backendNodeId?: number }} ref
 */
export function nodeIdentityOf(ref) {
  if (!ref || ref.frameProvenance === 'unknown') return null
  if (!Number.isInteger(ref.backendNodeId) || ref.backendNodeId <= 0) return null
  return `${ref.frameProvenance ?? 'main'}|${ref.frameId ?? ''}|${ref.documentId ?? ''}|${ref.backendNodeId}`
}

/**
 * Normalize user/model ref expressions (`@12`, `[@12]`, `e12`, `[ref=e12]`, `[ref=@12]`, `12`, `f2e12`, `@f2e12`).
 * Returns `{ canonical: 'e12', numeric: 12, raw }` or `null` if not a ref expression.
 */
export function parseRefToken(input) {
  let value = String(input ?? '').trim()
  if (!value) return null
  const wrapped = /^\[?ref=([^\]]+)\]?$/i.exec(value)
  if (wrapped) value = wrapped[1].trim()
  const bracketed = /^\[(@?(?:f\d+e\d+|e?\d+))\]$/i.exec(value)
  if (bracketed) value = bracketed[1]
  const framed = /^@?(f\d+e\d+)$/i.exec(value)
  if (framed) {
    const canonical = framed[1].toLowerCase()
    const num = Number.parseInt(canonical.split('e')[1], 10)
    if (!Number.isSafeInteger(num) || num <= 0) return null
    return { canonical, numeric: num, raw: String(input ?? '').trim(), bareNumeric: false, frameQualified: true }
  }
  const bare = /^(\d+)$/.exec(value)
  if (bare) {
    const num = Number.parseInt(bare[1], 10)
    if (!Number.isSafeInteger(num) || num <= 0) return null
    return { canonical: `e${num}`, numeric: num, raw: String(input ?? '').trim(), bareNumeric: true, frameQualified: false }
  }
  const direct = /^(?:@e?|e)(\d+)$/i.exec(value)
  if (direct) {
    const num = Number.parseInt(direct[1], 10)
    if (!Number.isSafeInteger(num) || num <= 0) return null
    return { canonical: `e${num}`, numeric: num, raw: String(input ?? '').trim(), bareNumeric: false, frameQualified: false }
  }
  return null
}

function capMapOldest(map, maxEntries) {
  if (map.size <= maxEntries) return
  const drop = map.size - maxEntries
  let removed = 0
  for (const key of map.keys()) {
    map.delete(key)
    removed += 1
    if (removed >= drop) break
  }
}

export class PageRefRegistry {
  #targets = new Map()
  #pendingDelete = null

  #ensureTarget(targetId) {
    let state = this.#targets.get(targetId)
    if (!state) {
      state = {
        docGen: 1,
        nextId: 1,
        active: new Map(), // canonical ('e1' | 'f2e1') -> entry
        byIdentity: new Map(), // nodeIdentity -> canonical
        invalidated: new Map(), // canonical -> { reason, documentId, role, name, ts }
        superseded: new Map(), // oldCanonical -> newCanonical
      }
      this.#targets.set(targetId, state)
    }
    return state
  }

  #formatCanonical(state, num) {
    return state.docGen <= 1 ? `e${num}` : `f${state.docGen}e${num}`
  }

  /**
   * Advance the document generation for `targetId` (called on main-frame navigation).
   * Invalidates all active refs into tombstones and moves to a disjoint `f<gen>e<N>` namespace
   * so prior-document refs can never collide with or be recycled by new-document nodes.
   */
  bumpGeneration(targetId) {
    const state = this.#ensureTarget(targetId)
    const now = Date.now()
    for (const [canonical, entry] of Array.from(state.active)) {
      state.invalidated.set(canonical, {
        reason: 'frame-navigated',
        documentId: entry.documentId ?? '',
        role: entry.role ?? '',
        name: entry.name ?? '',
        ts: now,
      })
    }
    state.active.clear()
    state.byIdentity.clear()
    capMapOldest(state.invalidated, MAX_INVALIDATED_TOMBSTONES)
    if (state.nextId > 1 || state.docGen > 1) {
      state.docGen += 1
      state.nextId = 1
    }
    if (this.#pendingDelete?.targetId === targetId) this.#pendingDelete = null
  }

  /**
   * Full or viewport snapshot: preserve existing active ref IDs for identical live DOM nodes
   * in the same document generation, tombstone vanished nodes, and allocate strictly monotonic
   * new ref IDs for newly seen nodes (never reusing vanished or prior-document ref IDs).
   * @param {string} targetId
   * @param {Array<{ backendNodeId: number, frameId?: string, sessionId?: string|null, documentId?: string, frameProvenance?: string, role?: string, name?: string, loc?: string }>} refs
   */
  replace(targetId, refs) {
    const state = this.#ensureTarget(targetId)
    const now = Date.now()
    const priorActive = new Map(state.active)
    const priorByIdentity = new Map(state.byIdentity)

    state.active.clear()
    state.byIdentity.clear()

    const assigned = []
    const keptCanonicals = new Set()
    for (const rawRef of refs) {
      const identity = nodeIdentityOf(rawRef)
      const reusableCanonical = identity ? priorByIdentity.get(identity) : undefined
      const reusable = reusableCanonical ? priorActive.get(reusableCanonical) : undefined
      let entry
      if (reusable && !keptCanonicals.has(reusable.canonical)) {
        keptCanonicals.add(reusable.canonical)
        entry = {
          ...reusable,
          sessionId: rawRef.sessionId ?? reusable.sessionId,
          role: rawRef.role ?? reusable.role,
          name: rawRef.name ?? reusable.name,
          ...(rawRef.loc ? { loc: rawRef.loc } : {}),
        }
      } else {
        const num = state.nextId
        state.nextId += 1
        const canonical = this.#formatCanonical(state, num)
        entry = {
          refId: num,
          canonical,
          backendNodeId: rawRef.backendNodeId,
          frameId: rawRef.frameId ?? '',
          sessionId: rawRef.sessionId ?? null,
          documentId: rawRef.documentId ?? '',
          frameProvenance: rawRef.frameProvenance ?? 'main',
          role: rawRef.role ?? '',
          name: rawRef.name ?? '',
          ...(rawRef.loc ? { loc: rawRef.loc } : {}),
          identity,
        }
      }
      state.active.set(entry.canonical, entry)
      if (identity) state.byIdentity.set(identity, entry.canonical)
      assigned.push(entry)
    }

    for (const [canonical, oldEntry] of priorActive) {
      if (keptCanonicals.has(canonical)) continue
      state.invalidated.set(canonical, {
        reason: 'replaced',
        documentId: oldEntry.documentId ?? '',
        role: oldEntry.role ?? '',
        name: oldEntry.name ?? '',
        ts: now,
      })
    }
    capMapOldest(state.invalidated, MAX_INVALIDATED_TOMBSTONES)
    capMapOldest(state.superseded, MAX_SUPERSEDED_RECORDS)
    return assigned
  }

  /**
   * Subtree / incremental snapshot: reuse existing active refId for identical nodeIdentity,
   * allocate strictly monotonic new refIds for unseen nodes, without invalidating sibling refs.
   * @param {string} targetId
   * @param {Array<{ backendNodeId: number, frameId?: string, sessionId?: string|null, documentId?: string, frameProvenance?: string, role?: string, name?: string, loc?: string }>} refs
   */
  merge(targetId, refs) {
    const state = this.#ensureTarget(targetId)
    const assigned = []
    for (const rawRef of refs) {
      const identity = nodeIdentityOf(rawRef)
      const existingCanonical = identity ? state.byIdentity.get(identity) : undefined
      if (existingCanonical && state.active.has(existingCanonical)) {
        const existing = state.active.get(existingCanonical)
        if (rawRef.loc) existing.loc = rawRef.loc
        if (rawRef.role) existing.role = rawRef.role
        if (rawRef.name !== undefined) existing.name = rawRef.name
        assigned.push(existing)
        continue
      }
      const num = state.nextId
      state.nextId += 1
      const canonical = this.#formatCanonical(state, num)
      const entry = {
        refId: num,
        canonical,
        backendNodeId: rawRef.backendNodeId,
        frameId: rawRef.frameId ?? '',
        sessionId: rawRef.sessionId ?? null,
        documentId: rawRef.documentId ?? '',
        frameProvenance: rawRef.frameProvenance ?? 'main',
        role: rawRef.role ?? '',
        name: rawRef.name ?? '',
        ...(rawRef.loc ? { loc: rawRef.loc } : {}),
        identity,
      }
      state.active.set(canonical, entry)
      if (identity) state.byIdentity.set(identity, canonical)
      assigned.push(entry)
    }
    return assigned
  }

  /**
   * Invalidate all active refs whose documentId is no longer in `liveDocumentIds`
   * (or all refs for a frameId if `frameId` is specified without liveDocumentIds).
   */
  invalidateChangedDocuments(targetId, liveDocumentIds) {
    const state = this.#targets.get(targetId)
    if (!state) return 0
    const live = liveDocumentIds instanceof Set ? liveDocumentIds : new Set(liveDocumentIds ?? [])
    const now = Date.now()
    let count = 0
    for (const [canonical, entry] of Array.from(state.active)) {
      if (!entry.documentId || !live.has(entry.documentId)) {
        state.active.delete(canonical)
        if (entry.identity && state.byIdentity.get(entry.identity) === canonical) {
          state.byIdentity.delete(entry.identity)
        }
        state.invalidated.set(canonical, {
          reason: 'document-changed',
          documentId: entry.documentId ?? '',
          role: entry.role ?? '',
          name: entry.name ?? '',
          ts: now,
        })
        count += 1
      }
    }
    capMapOldest(state.invalidated, MAX_INVALIDATED_TOMBSTONES)
    if (this.#pendingDelete?.targetId === targetId && this.#pendingDelete.documentId && !live.has(this.#pendingDelete.documentId)) {
      this.#pendingDelete = null
    }
    return count
  }

  /**
   * Invalidate all active refs belonging to a specific frame (e.g. on Page.frameNavigated).
   */
  invalidateFrame(targetId, frameId) {
    const state = this.#targets.get(targetId)
    if (!state || !frameId) return 0
    const now = Date.now()
    let count = 0
    for (const [canonical, entry] of Array.from(state.active)) {
      if (entry.frameId === frameId) {
        state.active.delete(canonical)
        if (entry.identity && state.byIdentity.get(entry.identity) === canonical) {
          state.byIdentity.delete(entry.identity)
        }
        state.invalidated.set(canonical, {
          reason: 'frame-navigated',
          documentId: entry.documentId ?? '',
          role: entry.role ?? '',
          name: entry.name ?? '',
          ts: now,
        })
        count += 1
      }
    }
    capMapOldest(state.invalidated, MAX_INVALIDATED_TOMBSTONES)
    if (this.#pendingDelete?.targetId === targetId && this.#pendingDelete.frameId === frameId) {
      this.#pendingDelete = null
    }
    return count
  }

  /**
   * Invalidate all active refs associated with a specific CDP sessionId (e.g. OOPIF
   * DOM.documentUpdated invalidating both the OOPIF root and nested same-origin subframes).
   */
  invalidateSession(targetId, sessionId) {
    const state = this.#targets.get(targetId)
    if (!state || !sessionId) return 0
    const now = Date.now()
    let count = 0
    const invalidatedIdentities = new Set()
    for (const [canonical, entry] of Array.from(state.active)) {
      if (entry.sessionId === sessionId) {
        state.active.delete(canonical)
        if (entry.identity) {
          invalidatedIdentities.add(entry.identity)
          if (state.byIdentity.get(entry.identity) === canonical) {
            state.byIdentity.delete(entry.identity)
          }
        }
        state.invalidated.set(canonical, {
          reason: 'document-changed',
          documentId: entry.documentId ?? '',
          role: entry.role ?? '',
          name: entry.name ?? '',
          ts: now,
        })
        count += 1
      }
    }
    capMapOldest(state.invalidated, MAX_INVALIDATED_TOMBSTONES)
    if (this.#pendingDelete?.targetId === targetId && invalidatedIdentities.has(this.#pendingDelete.nodeIdentity)) {
      this.#pendingDelete = null
    }
    return count
  }

  /**
   * Resolve a ref token for `targetId`. Never falls back to fuzzy matching.
   * Throws `DSB_BROWSER_STALE_REF` (permanent) when tombstoned or unknown.
   */
  resolve(targetId, refInput) {
    const parsed = parseRefToken(refInput)
    if (!parsed) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.INVALID_ARGUMENT,
        `Invalid element reference "${refInput}".`,
        { retryability: 'permanent' },
      )
    }
    const state = this.#targets.get(targetId)
    const active = state?.active.get(parsed.canonical)
    if (active) return active

    const tomb = state?.invalidated.get(parsed.canonical)
    const supersededBy = state?.superseded.get(parsed.canonical)
    if (tomb) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.STALE_REF,
        `No element ${parsed.canonical}. Take a new snapshot; refs change when the page changes.`,
        { retryability: 'permanent', details: { ref: parsed.canonical, reason: tomb.reason, supersededBy: supersededBy ?? null } },
      )
    }
    throw new BrowserEngineError(
      BROWSER_ERROR_CODES.STALE_REF,
      `No element ${parsed.canonical}. Take a new snapshot; refs change when the page changes.`,
      { retryability: 'permanent', details: { ref: parsed.canonical, reason: 'unknown' } },
    )
  }

  listActive(targetId) {
    const state = this.#targets.get(targetId)
    return state ? [...state.active.values()] : []
  }

  hasActive(targetId, refInput) {
    const parsed = parseRefToken(refInput)
    if (!parsed) return false
    return Boolean(this.#targets.get(targetId)?.active.has(parsed.canonical))
  }

  forgetTarget(targetId) {
    this.#targets.delete(targetId)
    if (this.#pendingDelete?.targetId === targetId) this.#pendingDelete = null
  }

  // Host-side two-step delete confirmation bound to (targetId, url, nodeIdentity, label)
  // so untrusted page scripts cannot spoof or mutate a DOM attribute nonce.
  armDeleteConfirmation({ targetId, url, nodeIdentity, frameId, documentId, label }) {
    const record = {
      nonce: randomUUID(),
      targetId,
      url,
      nodeIdentity: nodeIdentity ?? null,
      frameId: frameId ?? '',
      documentId: documentId ?? '',
      label,
      armedAt: Date.now(),
    }
    this.#pendingDelete = record
    return record
  }

  matchesDeleteConfirmation({ targetId, url, nodeIdentity, label }) {
    const pending = this.#pendingDelete
    if (!pending) return false
    if (pending.targetId !== targetId || pending.url !== url || pending.label !== label) return false
    if (!pending.nodeIdentity || !nodeIdentity) return false
    return pending.nodeIdentity === nodeIdentity
  }

  clearDeleteConfirmation() {
    this.#pendingDelete = null
  }

  clearDeleteConfirmationForTarget(targetId, frameId = null) {
    if (!this.#pendingDelete || this.#pendingDelete.targetId !== targetId) return
    if (frameId && this.#pendingDelete.frameId && this.#pendingDelete.frameId !== frameId) return
    this.#pendingDelete = null
  }
}
