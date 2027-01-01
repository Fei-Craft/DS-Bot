// Unified Native CDP Browser Context & Page abstraction combining:
// CdpGateway + PageRefRegistry + SnapshotEngine + ElementResolver + ActionDispatcher + PageLedgerStore.
// Exposes full native CDP capabilities AND native write-safety event streams
// (Network request lifecycle, Browser downloads, Target popups, crashes, JS dialogs)
// with zero playwright-core dependency.
import { EventEmitter } from 'node:events'
import { copyFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFile } from '../../files.js'
import { BROWSER_ERROR_CODES, BrowserEngineError } from './errors.js'
import { PageRefRegistry } from './ref-registry.js'
import { SnapshotEngine } from './snapshot.js'
import { ElementResolver } from './resolver.js'
import { ActionDispatcher } from './actions.js'
import { PageLedgerStore } from './ledger.js'

function isManualNewTabUrl(rawUrl) {
  const s = String(rawUrl ?? '').trim().toLowerCase()
  return s === ''
    || s === 'about:blank'
    || s === 'about:newtab'
    || s.startsWith('chrome://newtab')
    || s.startsWith('edge://newtab')
    || s.startsWith('brave://newtab')
    || s.startsWith('chrome-search://local-ntp')
}

function buildCdpRequestObject(entry, { frameFor }) {
  const reqObj = {
    requestId: entry.requestId,
    method: () => entry.method,
    url: () => entry.url,
    resourceType: () => entry.resourceType,
    isNavigationRequest: () => entry.isNavigation,
    frame: () => frameFor(entry.frameId, entry.documentURL),
    redirectedFrom: () => entry.redirectedFrom ?? null,
    redirectedTo: () => entry.redirectedTo ?? null,
    failure: () => (entry.errorText ? { errorText: entry.errorText } : null),
    response: async () => (entry.status !== null
      ? {
          status: () => entry.status,
          url: () => entry.responseUrl || entry.url,
          serverAddr: async () => (entry.remoteIPAddress ? { ipAddress: entry.remoteIPAddress, port: entry.remotePort ?? 0 } : null),
        }
      : null),
  }
  return reqObj
}

export class CdpPage extends EventEmitter {
  #context
  #targetId
  #closed = false
  #crashed = false
  #agentCreated = false
  #lastUrl = 'about:blank'
  #lastOpenerId = null
  #canAccessOpener = true
  #lastNavServerAddr = null
  #requests = new Map() // requestId -> entry
  #framesById = new Map()
  #mainNavState = 'idle' // 'idle' | 'loading' | 'domcontentloaded' | 'load' | 'failed'
  #mainNavRequestId = null
  #mainNavError = null
  #loadWaiters = new Set()

  constructor(context, targetId) {
    super()
    this.setMaxListeners(64)
    this.#context = context
    this.#targetId = targetId
    const rec = context.gateway.getPageRecord(targetId)
    if (rec?.url) this.#lastUrl = rec.url
    if (rec?.openerId) this.#lastOpenerId = rec.openerId
    if (rec && rec.canAccessOpener === false) this.#canAccessOpener = false
  }

  _rememberMeta({ url, openerId, canAccessOpener } = {}) {
    if (typeof url === 'string' && url) this.#lastUrl = url
    if (openerId) this.#lastOpenerId = openerId
    if (typeof canAccessOpener === 'boolean') this.#canAccessOpener = canAccessOpener
  }

  get isNativeCdp() { return true }
  get isAgentCreated() { return this.#agentCreated }
  get targetId() { return this.#targetId }
  get context() { return this.#context }
  get label() { return this.#context.ledger.labelForTarget(this.#targetId) }

  _markAgentCreated() { this.#agentCreated = true }

  setDefaultTimeout() {}
  setDefaultNavigationTimeout() {}

  // Track explicit target destruction/close/crash separately from transient root session detachment
  // so a temporarily detached live tab stays in context.pages() and transparently auto-reattaches.
  isClosed() {
    return this.#closed || this.#crashed
  }

  url() {
    const liveUrl = this.#context.gateway.getPageRecord(this.#targetId)?.url
    if (typeof liveUrl === 'string' && liveUrl) this.#lastUrl = liveUrl
    return liveUrl || this.#lastUrl || 'about:blank'
  }

  async opener() {
    const rec = this.#context.gateway.getPageRecord(this.#targetId)
    if (rec?.canAccessOpener === false || (!rec && this.#canAccessOpener === false)) return null
    const liveOpener = rec?.openerId
    if (liveOpener) this.#lastOpenerId = liveOpener
    const openerId = liveOpener ?? this.#lastOpenerId
    return openerId ? (this.#context.pageByTargetId(openerId) ?? null) : null
  }

  async title() {
    const record = this.#context.gateway.getPageRecord(this.#targetId)
    if (!record) return ''
    if (this.#context.gateway.getOpenDialog(this.#targetId)) return record.title || ''
    try {
      const live = await this.#context.gateway.evaluateInIsolatedWorld(
        this.#targetId,
        'document.title || ""',
        { awaitPromise: false, timeoutMs: 2_000 },
      )
      if (typeof live === 'string') {
        record.title = live
        return live
      }
    } catch {}
    return record.title || ''
  }

  #frameFor(frameId, fallbackUrl = '') {
    const record = this.#context.gateway.getPageRecord(this.#targetId)
    const mainId = record?.mainFrameId ?? this.#targetId
    const id = frameId || mainId
    let f = this.#framesById.get(id)
    if (!f) {
      f = {
        id,
        url: () => {
          const rec = this.#context.gateway.getPageRecord(this.#targetId)
          if (id === (rec?.mainFrameId ?? this.#targetId)) return this.url()
          return rec?.frames.get(id)?.url ?? fallbackUrl ?? ''
        },
        name: () => this.#context.gateway.getPageRecord(this.#targetId)?.frames.get(id)?.name ?? '',
        page: () => this,
        parentFrame: () => {
          const rec = this.#context.gateway.getPageRecord(this.#targetId)
          const curMain = rec?.mainFrameId ?? this.#targetId
          if (id === curMain) return null
          const parentId = rec?.frames.get(id)?.parentId
          if (parentId) return this.#frameFor(parentId)
          return this.mainFrame()
        },
        isDetached: () => {
          if (this.isClosed()) return true
          const rec = this.#context.gateway.getPageRecord(this.#targetId)
          const curMain = rec?.mainFrameId ?? this.#targetId
          if (id === curMain) return false
          return Boolean(rec && rec.frames.size > 0 && !rec.frames.has(id))
        },
      }
      this.#framesById.set(id, f)
    }
    return f
  }

  mainFrame() {
    const record = this.#context.gateway.getPageRecord(this.#targetId)
    return this.#frameFor(record?.mainFrameId ?? this.#targetId)
  }

  frames() {
    const record = this.#context.gateway.getPageRecord(this.#targetId)
    if (!record || record.frames.size === 0) return [this.mainFrame()]
    const out = []
    for (const info of record.frames.values()) {
      out.push(this.#frameFor(info.frameId, info.url))
    }
    return out.length > 0 ? out : [this.mainFrame()]
  }

  async goto(url, options = {}) {
    return this.#context._withAgentAction(this.#targetId, async () => {
      this.#lastNavServerAddr = null
      await this.#context.actions.navigate(this.#targetId, url, {
        timeoutMs: options.timeout ?? 30_000,
        waitUntil: options.waitUntil ?? 'domcontentloaded',
      })
      const addr = this.#lastNavServerAddr
      return {
        url: () => this.url(),
        serverAddr: async () => addr,
      }
    })
  }

  #notifyLoadWaiters() {
    for (const check of Array.from(this.#loadWaiters)) check()
  }

  async waitForLoadState(state = 'domcontentloaded', { timeout = 5_000 } = {}) {
    if (this.isClosed() || this.#context.gateway.getOpenDialog(this.#targetId)) return
    const wantLoad = state === 'load'
    const makeTimeoutError = (msg) => {
      const err = new Error(msg)
      err.name = 'TimeoutError'
      return err
    }
    if (this.#mainNavState === 'failed') {
      throw makeTimeoutError(this.#mainNavError || 'Navigation did not finish')
    }
    if (this.#mainNavState === 'load' || (!wantLoad && this.#mainNavState === 'domcontentloaded')) {
      return
    }
    if (this.#mainNavState === 'loading') {
      await new Promise((resolve, reject) => {
        let timer = null
        const cleanup = () => {
          if (timer !== null) clearTimeout(timer)
          this.#loadWaiters.delete(check)
        }
        const check = () => {
          if (this.isClosed() || this.#context.gateway.getOpenDialog(this.#targetId)) {
            cleanup(); resolve(); return
          }
          if (this.#mainNavState === 'failed') {
            cleanup(); reject(makeTimeoutError(this.#mainNavError || 'Navigation did not finish')); return
          }
          if (this.#mainNavState === 'load' || (!wantLoad && this.#mainNavState === 'domcontentloaded')) {
            cleanup(); resolve()
          }
        }
        timer = setTimeout(() => {
          cleanup()
          reject(makeTimeoutError(`Timed out waiting ${timeout}ms for page ${state}`))
        }, Math.min(timeout, 15_000))
        timer.unref?.()
        this.#loadWaiters.add(check)
        check()
      })
      return
    }
    const want = wantLoad ? 'complete' : 'interactive'
    const deadline = Date.now() + Math.min(timeout, 15_000)
    while (Date.now() <= deadline) {
      if (this.isClosed() || this.#context.gateway.getOpenDialog(this.#targetId)) return
      const rs = await this.#context.gateway.evaluateInIsolatedWorld(
        this.#targetId,
        'document.readyState',
        { awaitPromise: false, timeoutMs: Math.min(1_500, Math.max(200, deadline - Date.now())) },
      ).catch(() => null)
      if (rs === 'complete' || (want === 'interactive' && rs === 'interactive')) return
      await new Promise(r => setTimeout(r, 40))
    }
    throw makeTimeoutError(`Timed out waiting ${timeout}ms for page ${state}`)
  }

  async snapshot(options = {}) {
    return this.#context.snapshotEngine.capture(this.#targetId, options)
  }

  async ariaSnapshot(options = {}) {
    const snap = await this.snapshot(options)
    return snap.content
  }

  async resolveTarget(targetInput) {
    return this.#context.resolver.resolve(this.#targetId, targetInput)
  }

  async resolveInnerTarget(resolved, selector) {
    return this.#context.resolver.resolveInner(resolved, selector)
  }

  async evaluateIsolated(fn, arg) {
    const expr = `(${fn.toString()})(${JSON.stringify(arg)})`
    return this.#context.gateway.evaluateInIsolatedWorld(this.#targetId, expr, { awaitPromise: true })
  }

  async evaluateOnNode(resolved, fn, arg) {
    // Pass fn directly as CDP Runtime.callFunctionOn functionDeclaration (never eval()),
    // so strict-CSP pages omitting 'unsafe-eval' execute cleanly inside the isolated world.
    const declaration = `function(arg) { return (${fn.toString()}).call(this, this, arg); }`
    return this.#context.gateway.callFunctionOnNode(
      this.#targetId,
      resolved.backendNodeId,
      declaration,
      [arg],
      { sessionId: resolved.sessionId, frameId: resolved.frameId, awaitPromise: false },
    )
  }

  async evaluateOnBody(fn, arg) {
    const expr = `(${fn.toString()})(document.body, ${JSON.stringify(arg)})`
    return this.#context.gateway.evaluateInIsolatedWorld(this.#targetId, expr, { awaitPromise: false })
  }

  /**
   * Scroll a resolved element (and any enclosing OOPIF owner iframes top-down) into view
   * and report whether the element now intersects the visible viewport.
   */
  async scrollTargetIntoView(resolved) {
    const gw = this.#context.gateway
    const record = gw.getPageRecord(this.#targetId)
    if (!record || !resolved?.backendNodeId) return false
    await this.#context.resolver.scrollTargetIntoView(resolved)

    const localVisible = await gw.callFunctionOnNode(
      this.#targetId,
      resolved.backendNodeId,
      `function() {
        const el = this;
        if (!el || !el.isConnected || !el.getBoundingClientRect) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
        const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
        if (vw <= 0 || vh <= 0) return true;
        return r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
      }`,
      [],
      { sessionId: resolved.sessionId, frameId: resolved.frameId, awaitPromise: false },
    ).catch(() => false)
    return Boolean(localVisible)
  }

  /**
   * Inspect the currently focused element across the main frame, open shadow roots,
   * nested same-origin iframes, and attached cross-origin OOPIF child sessions without
   * enabling main-world Runtime.enable.
   */
  async evaluateFocusedWriteTarget(inspectFn, fallbackUrl) {
    const gw = this.#context.gateway
    const record = gw.getPageRecord(this.#targetId) ?? await gw.attachPage(this.#targetId)

    const inspectDeepExpr = (urlArg) => `(() => {
      let cur = document.activeElement;
      for (let depth = 0; depth < 8 && cur; depth += 1) {
        if (cur.shadowRoot && cur.shadowRoot.activeElement) {
          cur = cur.shadowRoot.activeElement;
          continue;
        }
        const tag = cur.tagName ? cur.tagName.toLowerCase() : '';
        if (tag === 'iframe' || tag === 'frame') {
          let inner = null;
          try { inner = cur.contentDocument && cur.contentDocument.activeElement; } catch { inner = null; }
          if (inner && inner !== cur) {
            cur = inner;
            continue;
          }
          return { kind: 'cross-origin-frame' };
        }
        break;
      }
      const res = (${inspectFn.toString()})(cur, { url: ${JSON.stringify(urlArg)}, mode: 'submit', active: false });
      return { kind: 'result', action: res ?? null };
    })()`

    const focusedFrameElExpr = `(() => {
      let cur = document.activeElement;
      for (let depth = 0; depth < 8 && cur; depth += 1) {
        if (cur.shadowRoot && cur.shadowRoot.activeElement) {
          cur = cur.shadowRoot.activeElement;
          continue;
        }
        const tag = cur.tagName ? cur.tagName.toLowerCase() : '';
        if (tag === 'iframe' || tag === 'frame') {
          let inner = null;
          try { inner = cur.contentDocument && cur.contentDocument.activeElement; } catch { inner = null; }
          if (inner && inner !== cur) {
            cur = inner;
            continue;
          }
          return cur;
        }
        break;
      }
      return null;
    })()`

    const visitedFrames = new Set()
    let curSessionId = record.sessionId
    let curFrameId = record.mainFrameId
    let curUrl = fallbackUrl || this.url()

    const resolveTargetForFrame = async (childFrameId, ownerBackendId) => {
      const liveRecord = gw.getPageRecord(this.#targetId) ?? record
      const isRootLookup = curSessionId === liveRecord.sessionId
      if (childFrameId) {
        for (const child of liveRecord.childSessions.values()) {
          if (child.frameId === childFrameId || child.targetId === childFrameId) {
            return {
              sessionId: child.sessionId,
              frameId: child.frameId || child.targetId,
              url: child.url,
            }
          }
        }
        const frameInfo = liveRecord.frames.get(childFrameId)
        if (frameInfo) {
          return {
            sessionId: frameInfo.sessionId || curSessionId,
            frameId: childFrameId,
            url: frameInfo.url,
          }
        }
        return { sessionId: curSessionId, frameId: childFrameId, url: '' }
      }
      if (ownerBackendId) {
        for (const child of liveRecord.childSessions.values()) {
          const fid = child.frameId || child.targetId
          if (!fid || visitedFrames.has(`${child.sessionId}:${fid}`)) continue
          const owner = await gw.send('DOM.getFrameOwner', { frameId: fid }, {
            targetId: this.#targetId,
            sessionId: curSessionId,
            isRootSession: isRootLookup,
          }).catch(() => null)
          if (owner?.backendNodeId === ownerBackendId) {
            return { sessionId: child.sessionId, frameId: fid, url: child.url }
          }
        }
        for (const [fid, frameInfo] of liveRecord.frames.entries()) {
          const sid = frameInfo.sessionId || liveRecord.sessionId
          if (fid === curFrameId || visitedFrames.has(`${sid}:${fid}`)) continue
          const owner = await gw.send('DOM.getFrameOwner', { frameId: fid }, {
            targetId: this.#targetId,
            sessionId: curSessionId,
            isRootSession: isRootLookup,
          }).catch(() => null)
          if (owner?.backendNodeId === ownerBackendId) {
            return { sessionId: sid, frameId: fid, url: frameInfo.url }
          }
        }
      }
      return null
    }

    for (let hop = 0; hop < 6; hop += 1) {
      visitedFrames.add(`${curSessionId}:${curFrameId ?? ''}`)
      const outcome = await gw.evaluateInIsolatedWorld(
        this.#targetId,
        inspectDeepExpr(curUrl),
        { sessionId: curSessionId, frameId: curFrameId, awaitPromise: false },
      ).catch(() => null)

      if (outcome?.kind === 'result') {
        return { action: outcome.action ?? null, frameId: curFrameId ?? '', sessionId: curSessionId }
      }
      if (outcome?.kind !== 'cross-origin-frame') break

      let nextTarget = null
      try {
        const world = await gw.ensureIsolatedWorld(this.#targetId, { sessionId: curSessionId, frameId: curFrameId })
        curSessionId = world.sessionId
        const isRootHop = curSessionId === gw.getPageRecord(this.#targetId)?.sessionId
        const evalRes = await gw.send('Runtime.evaluate', {
          expression: focusedFrameElExpr,
          contextId: world.executionContextId,
          returnByValue: false,
          awaitPromise: false,
        }, { targetId: this.#targetId, sessionId: curSessionId, isRootSession: isRootHop })
        const objectId = evalRes?.result?.objectId
        if (objectId) {
          try {
            const desc = await gw.send('DOM.describeNode', { objectId, depth: 0 }, {
              targetId: this.#targetId,
              sessionId: curSessionId,
              isRootSession: isRootHop,
            }).catch(() => null)
            const childFrameId = desc?.node?.frameId || desc?.node?.contentDocument?.frameId || ''
            const ownerBackendId = desc?.node?.backendNodeId
            nextTarget = await resolveTargetForFrame(childFrameId, ownerBackendId)
          } finally {
            await gw.send('Runtime.releaseObject', { objectId }, {
              targetId: this.#targetId,
              sessionId: curSessionId,
              isRootSession: isRootHop,
            }).catch(() => {})
          }
        }
      } catch {}

      if (nextTarget && !visitedFrames.has(`${nextTarget.sessionId}:${nextTarget.frameId ?? ''}`)) {
        curSessionId = nextTarget.sessionId
        curFrameId = nextTarget.frameId
        if (typeof nextTarget.url === 'string' && (nextTarget.url.startsWith('http://') || nextTarget.url.startsWith('https://'))) {
          curUrl = nextTarget.url
        }
        continue
      }

      // Fallback when DOM.describeNode/getFrameOwner cannot match the exact child:
      // probe attached OOPIF sessions and subframes whose document holds focus or a non-body activeElement.
      const liveRecord = gw.getPageRecord(this.#targetId) ?? record
      const candidates = []
      for (const child of liveRecord.childSessions.values()) {
        const fid = child.frameId || child.targetId
        if (!visitedFrames.has(`${child.sessionId}:${fid ?? ''}`)) {
          candidates.push({ sessionId: child.sessionId, frameId: fid, url: child.url })
        }
      }
      for (const [fid, frameInfo] of liveRecord.frames.entries()) {
        const sid = frameInfo.sessionId || liveRecord.sessionId
        if (fid !== liveRecord.mainFrameId && !visitedFrames.has(`${sid}:${fid}`)) {
          candidates.push({ sessionId: sid, frameId: fid, url: frameInfo.url })
        }
      }
      for (const cand of candidates) {
        const candUrl = typeof cand.url === 'string' && (cand.url.startsWith('http://') || cand.url.startsWith('https://'))
          ? cand.url
          : curUrl
        const probed = await gw.evaluateInIsolatedWorld(
          this.#targetId,
          `(() => {
            const hasFocus = Boolean(document.hasFocus && document.hasFocus());
            const active = document.activeElement;
            const hasControl = Boolean(active && active !== document.body && active !== document.documentElement);
            if (!hasFocus && !hasControl) return null;
            return (${inspectFn.toString()})(active, { url: ${JSON.stringify(candUrl)}, mode: 'submit', active: true });
          })()`,
          { sessionId: cand.sessionId, frameId: cand.frameId, awaitPromise: false },
        ).catch(() => null)
        if (probed) {
          return { action: probed, frameId: cand.frameId || '', sessionId: cand.sessionId }
        }
      }
      break
    }

    return { action: null, frameId: curFrameId ?? '', sessionId: curSessionId }
  }

  async clickTarget(resolved) {
    return this.#context._withAgentAction(this.#targetId, () => this.#context.actions.click(this.#targetId, resolved), { popupTrigger: true })
  }

  async hoverTarget(resolved) {
    return this.#context._withAgentAction(this.#targetId, () => this.#context.actions.hover(this.#targetId, resolved))
  }

  async fillTarget(resolved, text) {
    return this.#context._withAgentAction(this.#targetId, () => this.#context.actions.fill(this.#targetId, resolved, text))
  }

  async blindFillTarget(resolved, secretText) {
    return this.#context._withAgentAction(this.#targetId, () => this.#context.actions.blindFill(this.#targetId, resolved, secretText))
  }

  async selectTarget(resolved, values) {
    return this.#context._withAgentAction(this.#targetId, () => this.#context.actions.select(this.#targetId, resolved, values))
  }

  async uploadTarget(resolved, files) {
    return this.#context._withAgentAction(this.#targetId, () => this.#context.actions.upload(this.#targetId, resolved, files))
  }

  async setInterceptFileChooserDialog(enabled) {
    const gw = this.#context.gateway
    const flag = Boolean(enabled)
    const record = flag
      ? (gw.getPageRecord(this.#targetId) ?? await gw.attachPage(this.#targetId))
      : gw.getPageRecord(this.#targetId)
    if (!record) return
    const sends = [
      gw.send('Page.setInterceptFileChooserDialog', { enabled: flag }, {
        targetId: this.#targetId,
        sessionId: record.sessionId,
        isRootSession: true,
      }).catch(() => {}),
    ]
    for (const childSid of record.childSessions.keys()) {
      sends.push(gw.send('Page.setInterceptFileChooserDialog', { enabled: flag }, {
        targetId: this.#targetId,
        sessionId: childSid,
        isRootSession: false,
      }).catch(() => {}))
    }
    await Promise.all(sends)
  }

  async pressKey(keyName, opts) {
    return this.#context._withAgentAction(this.#targetId, () => this.#context.actions.pressKey(this.#targetId, keyName, opts), { popupTrigger: true })
  }

  async pressKeyOnNode(resolved, keyName) {
    return this.#context._withAgentAction(this.#targetId, () => this.#context.actions.pressKeyOnNode(this.#targetId, resolved, keyName), { popupTrigger: true })
  }

  async scroll(direction) {
    return this.#context.actions.scroll(this.#targetId, direction)
  }

  async back() {
    return this.#context.actions.back(this.#targetId)
  }

  async screenshot(options = {}) {
    return this.#context.actions.screenshot(this.#targetId, {
      format: options.type ?? 'jpeg',
      quality: options.quality ?? 32,
      skipOwnershipCheck: options.skipOwnershipCheck === true,
    })
  }

  async settle(options) {
    return this.#context.actions.settle(this.#targetId, options)
  }

  async waitFor(targetOrFn, options) {
    return this.#context.actions.waitFor(this.#targetId, targetOrFn, options)
  }

  openDialog() {
    return this.#context.gateway.getOpenDialog(this.#targetId)
  }

  async handleDialog(options) {
    return this.#context.gateway.handleDialog(this.#targetId, options)
  }

  async close() {
    if (this.#closed) return
    // Validate agent ownership and close the remote target BEFORE mutating local state so
    // DSB_BROWSER_USER_IN_CONTROL never hides a still-live tab or leaves #closed out of sync.
    await this.#context.gateway.closeTarget(this.#targetId)
    if (this.#closed) return
    this.#closed = true
    this.#requests.clear()
    this.#notifyLoadWaiters()
    this.#context._onPageClosed(this.#targetId)
    this.emit('close')
  }

  // Internal event hooks called by CdpContext
  _handleNetworkRequest(evt) {
    const requestId = evt.requestId
    if (!requestId) return
    const reqKey = evt.sessionId ? `${evt.sessionId}:${requestId}` : requestId
    const req = evt.request ?? {}
    const record = this.#context.gateway.getPageRecord(this.#targetId)
    const isMainSession = !record?.sessionId || !evt.sessionId || evt.sessionId === record.sessionId
    const isMainFrame = isMainSession && (
      record?.mainFrameId
        ? evt.frameId === record.mainFrameId
        : (evt.frameId ? evt.frameId === this.#targetId : true)
    )
    const isNavigation = evt.type === 'Document'
    const entry = {
      requestId,
      method: String(req.method ?? 'GET').toUpperCase(),
      url: String(req.url ?? ''),
      resourceType: String(evt.type ?? 'Other'),
      isNavigation,
      isMainFrame,
      frameId: evt.frameId ?? this.mainFrame().id,
      documentURL: evt.documentURL ?? '',
      status: null,
      responseUrl: null,
      remoteIPAddress: null,
      remotePort: null,
      errorText: null,
      redirectedFrom: null,
      redirectedTo: null,
      obj: null,
    }
    if (isNavigation && isMainFrame) {
      this.#mainNavState = 'loading'
      this.#mainNavRequestId = reqKey
      this.#mainNavError = null
    }
    const prev = this.#requests.get(reqKey)
    const frameFor = (fid, fallback) => this.#frameFor(fid, fallback)
    if (prev && evt.redirectResponse) {
      prev.status = evt.redirectResponse.status ?? prev.status
      prev.responseUrl = evt.redirectResponse.url ?? prev.responseUrl
      prev.remoteIPAddress = evt.redirectResponse.remoteIPAddress ?? prev.remoteIPAddress
      prev.remotePort = evt.redirectResponse.remotePort ?? prev.remotePort
      entry.redirectedFrom = prev.obj
      const nextObj = buildCdpRequestObject(entry, { frameFor })
      prev.redirectedTo = nextObj
      entry.obj = nextObj
      this.#requests.set(reqKey, entry)
      this.emit('requestfinished', prev.obj)
      this.emit('request', nextObj)
      return
    }
    entry.obj = buildCdpRequestObject(entry, { frameFor })
    this.#requests.set(reqKey, entry)
    this.emit('request', entry.obj)
  }

  _handleNetworkResponse(evt) {
    const reqKey = evt.sessionId ? `${evt.sessionId}:${evt.requestId}` : evt.requestId
    const entry = this.#requests.get(reqKey)
    if (!entry) return
    const res = evt.response ?? {}
    entry.status = typeof res.status === 'number' ? res.status : entry.status
    entry.responseUrl = res.url ?? entry.responseUrl
    entry.remoteIPAddress = res.remoteIPAddress ?? entry.remoteIPAddress
    entry.remotePort = res.remotePort ?? entry.remotePort
    if (entry.isNavigation && entry.isMainFrame && entry.remoteIPAddress) {
      this.#lastNavServerAddr = { ipAddress: entry.remoteIPAddress, port: entry.remotePort ?? 0 }
    }
    // 204 No Content and 205 Reset Content navigations commit no document and often omit
    // Network.loadingFinished in Chromium; the HTTP transaction is already complete at headers.
    if (entry.isNavigation && (entry.status === 204 || entry.status === 205)) {
      if (this.#mainNavRequestId === reqKey) {
        this.#mainNavState = 'domcontentloaded'
        this.#notifyLoadWaiters()
      }
      this.#requests.delete(reqKey)
      this.emit('requestfinished', entry.obj)
    }
  }

  _handleNetworkFinished(evt) {
    const reqKey = evt.sessionId ? `${evt.sessionId}:${evt.requestId}` : evt.requestId
    const entry = this.#requests.get(reqKey)
    if (!entry) return
    this.#requests.delete(reqKey)
    this.emit('requestfinished', entry.obj)
  }

  _handleNetworkFailed(evt) {
    const reqKey = evt.sessionId ? `${evt.sessionId}:${evt.requestId}` : evt.requestId
    const entry = this.#requests.get(reqKey)
    if (this.#mainNavRequestId === reqKey) {
      if (evt.errorText === 'net::ERR_ABORTED') {
        // An aborted non-superseded main-frame navigation leaves the prior document intact;
        // settle out of 'loading' so waitForLoadState() never stalls until timeout.
        if (this.#mainNavState === 'loading') {
          this.#mainNavState = 'domcontentloaded'
          this.#notifyLoadWaiters()
        }
      } else {
        this.#mainNavState = 'failed'
        this.#mainNavError = evt.errorText || 'net::ERR_FAILED'
        this.#notifyLoadWaiters()
        // One-shot failure notification for in-flight waiters: if a blocked navigation never
        // leaves the live document, revert to 'idle' so later waitForLoadState() calls probe
        // document.readyState instead of throwing permanently on a healthy page.
        if (this.#mainNavState === 'failed') {
          this.#mainNavState = 'idle'
          this.#mainNavError = null
        }
      }
    }
    if (!entry) return
    entry.errorText = evt.errorText || 'net::ERR_FAILED'
    this.#requests.delete(reqKey)
    this.emit('requestfailed', entry.obj)
  }

  _handleDomContentLoaded() {
    this.#mainNavState = 'domcontentloaded'
    this.#mainNavError = null
    this.#notifyLoadWaiters()
  }

  _handleLoadEvent() {
    this.#mainNavState = 'load'
    this.#mainNavError = null
    this.#notifyLoadWaiters()
  }

  _handleMainFrameErrorPage() {
    this.#mainNavState = 'domcontentloaded'
    this.#notifyLoadWaiters()
  }

  _settleDownloadNavigation(downloadUrl) {
    for (const [reqId, entry] of this.#requests.entries()) {
      if (entry.isNavigation && entry.url === downloadUrl) {
        entry.errorText = 'net::ERR_ABORTED'
        this.#requests.delete(reqId)
        if (this.#mainNavRequestId === reqId) {
          this.#mainNavState = 'domcontentloaded'
          this.#notifyLoadWaiters()
        }
        this.emit('requestfailed', entry.obj)
      }
    }
  }

  _markClosed() {
    if (this.#closed) return
    this.#closed = true
    this.#requests.clear()
    this.#notifyLoadWaiters()
    this.emit('close')
  }

  _markCrashed() {
    if (this.#crashed) return
    this.#crashed = true
    this.#requests.clear()
    this.#notifyLoadWaiters()
    this.emit('crash')
  }
}

export class CdpContext extends EventEmitter {
  #gateway
  #closeBackend
  #refRegistry
  #snapshotEngine
  #resolver
  #actions
  #ledger
  #downloadDir
  #pages = new Map() // targetId -> CdpPage (committed / surfaced tabs)
  #pendingPopups = new Map() // targetId -> { page, openerId, info, commitPromise, resolveCommit }
  #agentCreatedTargets = new Set() // targetIds explicitly created by newPage()
  #agentNewPageMeta = new Map() // targetId -> { openedBy, createdInTask }
  #inFlightNewPages = 0
  #deferredAttached = [] // openerless pageAttached infos queued while newPage() awaits Target.createTarget
  #destroyedTargets = new Set() // targetIds explicitly destroyed via Target.targetDestroyed (distinct from transient detach)
  #agentDrivingTargets = new Map() // targetId -> expiresAt timestamp (ms)
  #inFlightPopupTriggers = 0
  #lastPopupTriggerEndedAt = 0
  #downloads = new Map() // guid -> { guid, url, suggestedFilename, savePath, donePromise, resolveDone, rejectDone, state, targetId }
  #closed = false
  #closingPromise = null

  constructor({
    gateway,
    closeBackend,
    botId,
    ledgerDir,
    browserInstanceId,
    downloadDir,
  }) {
    super()
    this.setMaxListeners(64)
    this.#gateway = gateway
    this.#closeBackend = closeBackend
    this.#downloadDir = downloadDir
    this.#refRegistry = new PageRefRegistry()
    this.#snapshotEngine = new SnapshotEngine(gateway, this.#refRegistry)
    this.#resolver = new ElementResolver(gateway, this.#refRegistry)
    this.#actions = new ActionDispatcher(gateway, this.#resolver)
    this.#ledger = new PageLedgerStore({ dir: ledgerDir, botId, browserInstanceId })

    for (const record of gateway.listPageRecords()) {
      this.#ensurePage(record.targetId)
    }
    this.#wireGatewayEvents()
  }

  get isNativeCdp() { return true }
  get gateway() { return this.#gateway }
  get refRegistry() { return this.#refRegistry }
  get snapshotEngine() { return this.#snapshotEngine }
  get resolver() { return this.#resolver }
  get actions() { return this.#actions }
  get ledger() { return this.#ledger }

  async initializeLedger() {
    await this.#ledger.load().catch(() => {})
    const initialTargets = this.pages().map(p => ({
      targetId: p.targetId,
      url: p.url(),
      openedBy: 'unknown',
      createdInTask: false,
    }))
    if (initialTargets.length > 0) {
      await this.#ledger.syncTargets(initialTargets).catch(() => {})
    }
  }

  pages() {
    return [...this.#pages.values()].filter(p => !p.isClosed())
  }

  pageByTargetId(targetId) {
    return this.#pages.get(targetId)
  }

  pageByLabel(label) {
    const tid = this.#ledger.targetForLabel(label)
    return tid ? this.#pages.get(tid) : undefined
  }

  labelOf(targetId) {
    return this.#ledger.labelForTarget(targetId)
  }

  _markAgentAction(targetId, windowMs = 1_500) {
    if (targetId) this.#agentDrivingTargets.set(targetId, Date.now() + windowMs)
  }

  async _withAgentAction(targetId, fn, { popupTrigger = false } = {}) {
    this._markAgentAction(targetId)
    if (popupTrigger) this.#inFlightPopupTriggers += 1
    try {
      return await fn()
    } finally {
      if (popupTrigger) {
        this.#inFlightPopupTriggers = Math.max(0, this.#inFlightPopupTriggers - 1)
        this.#lastPopupTriggerEndedAt = Date.now()
      }
    }
  }

  #isAgentDriving(targetId) {
    if (!targetId) return false
    const until = this.#agentDrivingTargets.get(targetId)
    return typeof until === 'number' && Date.now() <= until
  }

  #isPopupTriggerRecentlyActive(graceMs = 350) {
    return this.#inFlightPopupTriggers > 0
      || (this.#lastPopupTriggerEndedAt > 0 && (Date.now() - this.#lastPopupTriggerEndedAt) <= graceMs)
  }

  async newPage(url = 'about:blank', { openedBy = 'agent', createdInTask = true, skipOwnershipCheck = false } = {}) {
    this.#inFlightNewPages += 1
    let record
    try {
      record = await this.#gateway.createTarget(url, { skipOwnershipCheck })
      if (createdInTask) this.#agentCreatedTargets.add(record.targetId)
      this.#agentNewPageMeta.set(record.targetId, { openedBy, createdInTask })
    } finally {
      this.#inFlightNewPages = Math.max(0, this.#inFlightNewPages - 1)
      this.#flushDeferredAttached()
    }
    if (this.#destroyedTargets.has(record.targetId)) {
      const closedPage = new CdpPage(this, record.targetId)
      closedPage._markAgentCreated()
      closedPage._markClosed()
      return closedPage
    }
    const page = this.#pages.get(record.targetId) ?? this.#surfacePage({ targetId: record.targetId, url, type: 'page' })
    page?._markAgentCreated()
    await this.#syncLedgerSingle(record.targetId, { url, openedBy, createdInTask, overrideProvenance: true }).catch(() => {})
    return page
  }

  async finishTask({ keep = false } = {}) {
    // Drain any pending fire-and-forget ledger writes before reading task-created target IDs.
    await this.#ledger.flush().catch(() => {})
    const closedLabels = []
    if (!keep) {
      this.#gateway.assertAgentControl()
      const taskIds = new Set(this.#ledger.taskCreatedTargetIds())
      const live = this.pages()
      // Never close the last remaining browser tab so the Bot browser remains usable.
      let remaining = live.length
      for (const page of live) {
        if (!taskIds.has(page.targetId)) continue
        if (remaining <= 1) break
        const lbl = this.labelOf(page.targetId)
        try {
          await page.close()
        } catch (err) {
          if (err?.code === BROWSER_ERROR_CODES.USER_IN_CONTROL) throw err
          continue
        }
        if (lbl) closedLabels.push(lbl)
        remaining -= 1
      }
    }
    await this.#ledger.markTaskFinished().catch(() => {})
    return { closedLabels, remaining: this.pages().length }
  }

  async importCookiesInternal(cookies) {
    return this.#gateway.importCookiesInternal(cookies)
  }

  async exportCookiesForPersistenceInternal() {
    return this.#gateway.exportCookiesForPersistenceInternal()
  }

  #teardownOpenState(reason) {
    for (const page of Array.from(this.#pages.values())) page._markClosed()
    for (const entry of Array.from(this.#pendingPopups.values())) {
      entry.page._markClosed()
      entry.resolveCommit(null)
    }
    for (const state of Array.from(this.#downloads.values())) {
      if (state.state === 'inProgress') {
        state.state = 'canceled'
        state.rejectDone(new Error(reason))
      }
    }
    this.#pages.clear()
    this.#pendingPopups.clear()
    this.#downloads.clear()
  }

  async close() {
    if (this.#closingPromise) return this.#closingPromise
    this.#closingPromise = (async () => {
      this.#closed = true
      this.#teardownOpenState('Browser closed during download.')
      await this.#closeBackend?.().catch(() => {})
      this.emit('close')
    })()
    return this.#closingPromise
  }

  async waitForPendingPopups(openerTargetId, { timeoutMs = 1_500 } = {}) {
    const matching = [...this.#pendingPopups.values()].filter(e => !openerTargetId || e.openerId === openerTargetId)
    if (matching.length === 0) return
    await Promise.race([
      Promise.all(matching.map(e => e.commitPromise)),
      new Promise(resolve => {
        const t = setTimeout(resolve, Math.max(50, timeoutMs))
        t.unref?.()
      }),
    ])
  }

  _onPageClosed(targetId) {
    this.#pages.delete(targetId)
    this.#refRegistry.forgetTarget(targetId)
    void this.#syncLedgerAll().catch(() => {})
  }

  #ensurePage(targetId) {
    let page = this.#pages.get(targetId)
    if (!page) {
      page = new CdpPage(this, targetId)
      this.#pages.set(targetId, page)
    }
    return page
  }

  async #syncLedgerSingle(targetId, meta) {
    const live = this.pages().map(p => (p.targetId === targetId
      ? {
        targetId: p.targetId,
        url: meta.url ?? p.url(),
        openedBy: meta.openedBy,
        createdInTask: meta.createdInTask,
        ...(meta.overrideProvenance ? { overrideProvenance: true } : {}),
      }
      : { targetId: p.targetId, url: p.url() }))
    await this.#ledger.syncTargets(live)
  }

  async #syncLedgerAll() {
    const live = this.pages().map(p => ({ targetId: p.targetId, url: p.url() }))
    await this.#ledger.syncTargets(live)
  }

  #surfacePage(info, existingPage = null) {
    if (this.#closed || !info?.targetId || this.#destroyedTargets.has(info.targetId)) return null
    if (this.#pages.has(info.targetId)) return this.#pages.get(info.targetId) ?? null
    const pending = this.#pendingPopups.get(info.targetId)
    if (pending) this.#pendingPopups.delete(info.targetId)
    const page = existingPage ?? pending?.page ?? this.#ensurePage(info.targetId)
    this.#pages.set(info.targetId, page)
    const explicitMeta = this.#agentNewPageMeta.get(info.targetId)
    if (explicitMeta) {
      this.#agentNewPageMeta.delete(info.targetId)
      page._markAgentCreated()
    }
    const openerId = info.openerId ?? pending?.openerId ?? null
    const explicitBotPopup = info.dsbCreatedByBot === true
    const explicitUserTab = info.dsbCreatedByBot === false
    const attributedToAgent = explicitMeta
      ? Boolean(explicitMeta.createdInTask)
      : (this.#agentCreatedTargets.has(info.targetId)
        || Boolean(pending?.attributedToAgent)
        || (Boolean(openerId) && this.#isAgentDriving(openerId))
        || (explicitBotPopup && this.#isPopupTriggerRecentlyActive())
        || (!openerId && !explicitUserTab && !isManualNewTabUrl(info.url || page.url()) && this.#isPopupTriggerRecentlyActive()))
    const openedBy = explicitMeta?.openedBy ?? (attributedToAgent ? 'agent' : 'unknown')
    void this.#syncLedgerSingle(info.targetId, {
      url: info.url || page.url(),
      openedBy,
      createdInTask: attributedToAgent,
    }).catch(() => {})
    this.emit('page', page)
    if (openerId) {
      const opener = this.#pages.get(openerId)
      if (opener) opener.emit('popup', page)
    }
    pending?.resolveCommit(page)
    return page
  }

  #flushDeferredAttached() {
    if (this.#inFlightNewPages > 0 || this.#deferredAttached.length === 0) return
    const queued = this.#deferredAttached.splice(0, this.#deferredAttached.length)
    for (const info of queued) {
      if (this.#closed || !info?.targetId || this.#destroyedTargets.has(info.targetId) || this.#pages.has(info.targetId) || this.#pendingPopups.has(info.targetId)) continue
      this.#surfacePage(info)
    }
  }

  #wireGatewayEvents() {
    const gw = this.#gateway
    const lookupPage = (targetId) => this.#pages.get(targetId) ?? this.#pendingPopups.get(targetId)?.page

    const promotePendingPopup = (targetId, url) => {
      const pending = this.#pendingPopups.get(targetId)
      if (!pending || !url) return
      const pendingUrl = pending.info?.pendingUrl
      if (url === 'about:blank' && typeof pendingUrl === 'string' && pendingUrl !== '' && pendingUrl !== 'about:blank') {
        return
      }
      this.#surfacePage({ ...pending.info, targetId, url }, pending.page)
    }

    gw.on('pageAttached', ({ info }) => {
      if (this.#closed || !info?.targetId || this.#pages.has(info.targetId) || this.#pendingPopups.has(info.targetId)) return
      // Hold uncommitted navigation popups (empty url with an openerId) until their
      // response/document commits so hanging target=_blank POSTs never hijack active tab focus,
      // while still exposing them via `pendingPopup` for byte-0 network/download observation.
      if (info.openerId && !info.url) {
        const page = new CdpPage(this, info.targetId)
        let resolveCommit
        const commitPromise = new Promise(resolve => { resolveCommit = resolve })
        // Snapshot agent attribution at creation time so slow target="_blank" responses (>1.5s)
        // keep task provenance even after #agentDrivingTargets / popup trigger grace expire.
        const attributedAtAttach = Boolean(
          this.#agentCreatedTargets.has(info.targetId)
          || this.#isAgentDriving(info.openerId)
          || (info.dsbCreatedByBot === true && this.#isPopupTriggerRecentlyActive()),
        )
        this.#pendingPopups.set(info.targetId, {
          page,
          openerId: info.openerId,
          info,
          attributedToAgent: attributedAtAttach,
          commitPromise,
          resolveCommit,
        })
        this.emit('pendingPopup', page, this.#pages.get(info.openerId) ?? null)
        return
      }
      // If newPage() is awaiting Target.createTarget, queue openerless pageAttached briefly
      // so the newly created targetId is registered in #agentCreatedTargets/#agentNewPageMeta
      // before ledger provenance is written or 'page' is emitted.
      if (!info.openerId && this.#inFlightNewPages > 0) {
        this.#deferredAttached.push(info)
        return
      }
      this.#surfacePage(info)
    })

    gw.on('targetCreated', async (info) => {
      if (this.#closed || !info?.targetId || this.#pages.has(info.targetId) || this.#pendingPopups.has(info.targetId)) return
      if (gw.browserAutoAttachActive) return
      try {
        await gw.attachPage(info.targetId, info)
      } catch {
        return
      }
      if (!info.openerId && this.#inFlightNewPages > 0) {
        this.#deferredAttached.push(info)
        return
      }
      this.#surfacePage(info)
    })

    gw.on('targetInfoChanged', (info) => {
      if (info?.targetId) {
        lookupPage(info.targetId)?._rememberMeta({
          url: info.url,
          openerId: info.openerId,
          ...(typeof info.canAccessOpener === 'boolean' ? { canAccessOpener: info.canAccessOpener } : {}),
        })
      }
      if (info?.targetId && info.url && this.#pendingPopups.has(info.targetId)) {
        promotePendingPopup(info.targetId, info.url)
      }
    })

    gw.on('targetDestroyed', ({ targetId }) => {
      if (targetId) {
        this.#destroyedTargets.add(targetId)
        if (this.#destroyedTargets.size > 500) {
          const oldest = this.#destroyedTargets.values().next().value
          if (oldest !== undefined) this.#destroyedTargets.delete(oldest)
        }
        this.#agentCreatedTargets.delete(targetId)
        this.#agentNewPageMeta.delete(targetId)
        if (this.#deferredAttached.length > 0) {
          this.#deferredAttached = this.#deferredAttached.filter(info => info?.targetId !== targetId)
        }
      }
      const pending = this.#pendingPopups.get(targetId)
      if (pending) {
        this.#pendingPopups.delete(targetId)
        this.#refRegistry.forgetTarget(targetId)
        pending.page._markClosed()
        pending.resolveCommit(null)
      }
      const page = this.#pages.get(targetId)
      if (page) {
        this.#pages.delete(targetId)
        this.#refRegistry.forgetTarget(targetId)
        page._markClosed()
        void this.#syncLedgerAll().catch(() => {})
      }
    })

    gw.on('targetCrashed', ({ targetId }) => {
      const page = lookupPage(targetId)
      if (page) {
        this.#refRegistry.forgetTarget(targetId)
        page._markCrashed()
      }
    })

    gw.on('frameNavigated', ({ targetId, frame, isMain }) => {
      if (isMain) {
        if (frame?.url) lookupPage(targetId)?._rememberMeta({ url: frame.url })
        this.#refRegistry.bumpGeneration(targetId)
        if (frame?.url && this.#pendingPopups.has(targetId)) {
          promotePendingPopup(targetId, frame.url)
        }
        if (frame?.url?.startsWith('chrome-error://')) {
          lookupPage(targetId)?._handleMainFrameErrorPage()
        }
      } else if (frame?.id) {
        this.#refRegistry.invalidateFrame(targetId, frame.id)
      }
    })

    gw.on('frameDetached', ({ targetId, frameId }) => {
      if (targetId && frameId) {
        this.#refRegistry.invalidateFrame(targetId, frameId)
      }
    })

    gw.on('childSessionDetached', ({ targetId, sessionIds, frameIds }) => {
      if (!targetId) return
      for (const sid of sessionIds ?? []) {
        this.#refRegistry.invalidateSession(targetId, sid)
      }
      for (const fid of frameIds ?? []) {
        this.#refRegistry.invalidateFrame(targetId, fid)
      }
    })

    gw.on('Page.navigatedWithinDocument', ({ targetId, frameId, url }) => {
      if (!targetId || typeof url !== 'string') return
      const rec = gw.getPageRecord(targetId)
      if (!rec || !frameId || frameId === rec.mainFrameId) {
        lookupPage(targetId)?._rememberMeta({ url })
        this.#refRegistry.clearDeleteConfirmationForTarget(targetId)
      } else {
        this.#refRegistry.clearDeleteConfirmationForTarget(targetId, frameId)
      }
    })

    gw.on('documentUpdated', ({ targetId, sessionId }) => {
      const rec = gw.getPageRecord(targetId)
      if (rec && sessionId && sessionId !== rec.sessionId) {
        const child = rec.childSessions.get(sessionId)
        if (child?.frameId) this.#refRegistry.invalidateFrame(targetId, child.frameId)
        for (const [fid, frameInfo] of rec.frames.entries()) {
          if (frameInfo?.sessionId === sessionId) {
            this.#refRegistry.invalidateFrame(targetId, fid)
          }
        }
        this.#refRegistry.invalidateSession(targetId, sessionId)
        return
      }
      this.#refRegistry.invalidateChangedDocuments(targetId, new Set())
    })

    gw.on('Page.domContentEventFired', evt => {
      const rec = evt.targetId ? gw.getPageRecord(evt.targetId) : null
      if (rec && evt.sessionId === rec.sessionId) {
        lookupPage(evt.targetId)?._handleDomContentLoaded()
      }
    })

    gw.on('Page.loadEventFired', evt => {
      const rec = evt.targetId ? gw.getPageRecord(evt.targetId) : null
      if (rec && evt.sessionId === rec.sessionId) {
        lookupPage(evt.targetId)?._handleLoadEvent()
      }
    })

    gw.on('dialogOpening', ({ targetId, dialog }) => {
      const page = lookupPage(targetId)
      if (!page) return
      page.emit('dialog', {
        type: () => dialog.type,
        message: () => dialog.message,
        defaultValue: () => dialog.defaultPrompt,
        accept: async (promptText) => gw.handleDialog(targetId, { accept: true, promptText }),
        dismiss: async () => gw.handleDialog(targetId, { accept: false }),
      })
    })

    gw.on('Page.fileChooserOpened', (evt) => {
      const page = lookupPage(evt?.targetId)
      if (!page) return
      const rec = gw.getPageRecord(evt.targetId)
      const chooserSessionId = evt.sessionId || rec?.sessionId
      const isChildSession = Boolean(chooserSessionId && rec?.sessionId && chooserSessionId !== rec.sessionId)
      const backendNodeId = evt.backendNodeId
      const mode = evt.mode
      page.emit('filechooser', {
        isMultiple: () => mode === 'selectMultiple',
        setFiles: async (filePaths) => {
          if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) {
            throw new BrowserEngineError(
              BROWSER_ERROR_CODES.ELEMENT_NOT_FOUND,
              'File chooser event did not include a file input backendNodeId.',
              { retryability: 'permanent' },
            )
          }
          const list = Array.isArray(filePaths) ? filePaths : [filePaths]
          await gw.send('DOM.setFileInputFiles', {
            backendNodeId,
            files: list,
          }, {
            targetId: evt.targetId,
            sessionId: chooserSessionId,
            ...(isChildSession ? { isRootSession: false } : {}),
          })
        },
      })
    })

    gw.on('Network.requestWillBeSent', evt => {
      lookupPage(evt.targetId)?._handleNetworkRequest(evt)
    })
    gw.on('Network.responseReceived', evt => {
      const page = lookupPage(evt.targetId)
      page?._handleNetworkResponse(evt)
      if (evt.targetId && this.#pendingPopups.has(evt.targetId) && evt.type === 'Document') {
        const status = evt.response?.status
        const url = evt.response?.url
        if (url && typeof status === 'number' && (status < 300 || status >= 400)) {
          promotePendingPopup(evt.targetId, url)
        }
      }
    })
    gw.on('Network.loadingFinished', evt => {
      lookupPage(evt.targetId)?._handleNetworkFinished(evt)
    })
    gw.on('Network.loadingFailed', evt => {
      lookupPage(evt.targetId)?._handleNetworkFailed(evt)
    })

    gw.on('Browser.downloadWillBegin', (params) => {
      const guid = params?.guid
      if (!guid) return
      let targetId = params.targetId && lookupPage(params.targetId)
        ? params.targetId
        : (params.frameId && lookupPage(params.frameId) ? params.frameId : null)
      if (!targetId && params.frameId) {
        for (const rec of gw.listPageRecords()) {
          if (rec.targetId === params.frameId || rec.mainFrameId === params.frameId || rec.frames.has(params.frameId)) {
            targetId = rec.targetId
            break
          }
          for (const child of rec.childSessions.values()) {
            if (child.frameId === params.frameId || child.targetId === params.frameId) {
              targetId = rec.targetId
              break
            }
          }
          if (targetId) break
        }
      }
      const page = targetId ? lookupPage(targetId) : undefined

      let resolveDone
      let rejectDone
      const donePromise = new Promise((resolve, reject) => {
        resolveDone = resolve
        rejectDone = reject
      })
      donePromise.catch(() => {})
      const savePath = this.#downloadDir ? join(this.#downloadDir, guid) : null
      const state = {
        guid,
        url: String(params.url ?? ''),
        suggestedFilename: String(params.suggestedFilename || 'download'),
        savePath,
        state: 'inProgress',
        donePromise,
        resolveDone,
        rejectDone,
        targetId: page ? targetId : null,
      }
      this.#downloads.set(guid, state)

      const downloadObj = {
        guid,
        url: () => state.url,
        suggestedFilename: () => state.suggestedFilename,
        saveAs: async (destPath) => {
          await donePromise
          if (!state.savePath) {
            throw new BrowserEngineError(BROWSER_ERROR_CODES.INVALID_ARGUMENT, 'Download staging directory is not configured.', { retryability: 'permanent' })
          }
          try {
            await replaceFile(state.savePath, destPath)
          } catch {
            await copyFile(state.savePath, destPath)
            await unlink(state.savePath).catch(() => {})
          }
        },
        cancel: async () => {
          state.state = 'canceled'
          this.#downloads.delete(guid)
          await gw.transport.send('Browser.cancelDownload', { guid }).catch(() => {})
          if (state.savePath) await unlink(state.savePath).catch(() => {})
          rejectDone(new Error('Download was cancelled.'))
        },
        delete: async () => {
          if (state.savePath) await unlink(state.savePath).catch(() => {})
        },
      }
      if (page) {
        page.emit('download', downloadObj)
        // Settle any in-flight navigation request handed off to the DownloadManager (Chromium
        // often omits Network.loadingFailed/loadingFinished once Browser.downloadWillBegin fires).
        page._settleDownloadNavigation(state.url)
      } else {
        // Track unmapped downloads at context level without falsely attributing them to pages()[0].
        this.emit('download', downloadObj)
      }
    })

    gw.on('Browser.downloadProgress', (params) => {
      const state = this.#downloads.get(params?.guid)
      if (!state) return
      if (params.state === 'completed') {
        state.state = 'completed'
        this.#downloads.delete(state.guid)
        state.resolveDone()
      } else if (params.state === 'canceled' || params.state === 'interrupted') {
        state.state = 'canceled'
        this.#downloads.delete(state.guid)
        state.rejectDone(new Error(`Download ${params.state}.`))
      }
    })

    gw.on('disconnected', () => {
      if (!this.#closed) {
        this.#closed = true
        this.#teardownOpenState('Browser disconnected during download.')
        this.emit('close')
      }
    })
  }
}

export function createCdpContext(options) {
  return new CdpContext(options)
}
