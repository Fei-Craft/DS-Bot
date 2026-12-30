// Controlled CDP gateway enforcing:
// 1. Zero main-world `Runtime.enable` (anti-detection) with lazy per-frame isolated worlds.
// 2. Default-deny Cookie reads and chrome-extension:// target isolation.
// 3. OOPIF auto-attach with immediate resume+detach for non-iframe workers (anti-deadlock).
// 4. Cross-Round JS dialog state & dialog-open method allowlist (fast-fail, never hang).
// 5. 4-state Ownership hard write gate (`idle` | `agent` | `user` | `agentDelegatedToUser`).
import { EventEmitter } from 'node:events'
import { BROWSER_ERROR_CODES, BrowserEngineError, redactSensitiveText } from './errors.js'
import { isSessionClosedCdpError, SESSION_SETUP_WAIT_MS } from './transport.js'

const BLOCKED_COOKIE_READ_METHODS = new Set([
  'Storage.getCookies',
  'Network.getCookies',
  'Network.getAllCookies',
  'Page.getCookies',
])

const DIALOG_OPEN_ALLOWED_METHODS = new Set([
  'Page.handleJavaScriptDialog',
  'Page.setDownloadBehavior',
  'Browser.setDownloadBehavior',
  'Browser.cancelDownload',
])

// Only idempotent read/setup methods may be transparently replayed after an automatic
// root-session reattach; side-effecting Input.* / Page.navigate / Runtime.* never replay.
const IDEMPOTENT_REATTACH_METHODS = new Set([
  'DOM.getDocument',
  'DOM.describeNode',
  'DOM.getContentQuads',
  'DOM.getBoxModel',
  'DOM.getFrameOwner',
  'DOM.resolveNode',
  'DOM.scrollIntoViewIfNeeded',
  'DOMSnapshot.captureSnapshot',
  'Page.getFrameTree',
  'Page.getLayoutMetrics',
  'Page.captureScreenshot',
  'Page.getNavigationHistory',
  'Page.createIsolatedWorld',
  'Accessibility.getFullAXTree',
  'Target.getTargetInfo',
])

function isBrowserLevelMethod(method) {
  return method.startsWith('Target.') || method.startsWith('Browser.')
}

function isExtensionUrl(url) {
  return typeof url === 'string' && /^chrome-extension:\/\//i.test(url.trim())
}

export function isMissingContextError(error) {
  const msg = String(error?.cdpMessage ?? error?.message ?? '')
  return /cannot find context|execution context was destroyed|no frame for given id|inspected target navigated or closed/i.test(msg)
}

export class CdpGateway extends EventEmitter {
  #transport
  #allowCookieReads
  #allowExtensionTargets
  #allowDebugRuntimeEnable
  #getOwnership
  #pageSessions = new Map() // targetId -> { targetId, sessionId, url, title, openerId, mainFrameId, frames: Map<frameId, frameInfo>, childSessions: Map<childSessionId, childInfo> }
  #sessionToTarget = new Map() // sessionId -> targetId (both root and child OOPIF sessions)
  #isolatedWorlds = new Map() // `${sessionId}:${frameId}:${loaderId}` -> executionContextId
  #openDialogs = new Map() // targetId -> { type, message, url, defaultPrompt, hasBrowserHandler, sessionId, openedAt }
  #attachingPages = new Map() // targetId -> Promise<record>
  #destroyedTargets = new Set() // bounded set of destroyed targetIds (blocks reattach after Target.targetDestroyed)
  #detachedRootSessions = new Map() // bounded sessionId -> targetId of recently detached root sessions
  #workerSessions = new Map() // sessionId -> { targetId, parentSessionId, ownerPageTargetId, type, url }
  #browserAutoAttach = false
  #onNavigationGuard = null
  #onWorkerGuard = null

  /**
   * @param {import('./transport.js').CdpTransport} transport
   * @param {{ allowCookieReads?: boolean, allowExtensionTargets?: boolean, allowDebugRuntimeEnable?: boolean, getOwnership?: () => ('idle' | 'agent' | 'user' | 'agentDelegatedToUser') }} [options]
   */
  constructor(transport, {
    allowCookieReads = false,
    allowExtensionTargets = false,
    allowDebugRuntimeEnable = false,
    getOwnership = () => 'agent',
  } = {}) {
    super()
    this.setMaxListeners(128)
    this.#transport = transport
    this.#allowCookieReads = allowCookieReads
    this.#allowExtensionTargets = allowExtensionTargets
    this.#allowDebugRuntimeEnable = allowDebugRuntimeEnable
    this.#getOwnership = getOwnership

    transport.on('event', evt => this.#onTransportEvent(evt))
    transport.on('disconnected', err => {
      this.#isolatedWorlds.clear()
      this.#openDialogs.clear()
      this.#workerSessions.clear()
      this.#detachedRootSessions.clear()
      this.emit('disconnected', err)
    })
  }

  get transport() { return this.#transport }
  get browserAutoAttachActive() { return this.#browserAutoAttach }

  setNavigationGuard(fn) {
    this.#onNavigationGuard = fn
  }

  setWorkerGuard(fn) {
    this.#onWorkerGuard = fn
  }

  getWorkerSession(sessionId) {
    return this.#workerSessions.get(sessionId) ?? null
  }

  getOpenDialog(targetId) {
    return this.#openDialogs.get(targetId) ?? null
  }

  getPageRecord(targetId) {
    return this.#pageSessions.get(targetId) ?? null
  }

  listPageRecords() {
    return [...this.#pageSessions.values()]
  }

  targetIdForSession(sessionId) {
    return this.#sessionToTarget.get(sessionId) ?? null
  }

  /**
   * Rebind a stale detached root sessionId (S1) onto the target's currently live root
   * sessionId (S2), while leaving OOPIF child sessionIds strictly untouched.
   */
  resolveLiveSessionId(targetId, sessionId) {
    if (!targetId) return sessionId
    const record = this.#pageSessions.get(targetId)
    if (!sessionId) return record?.sessionId
    if (record && sessionId === record.sessionId) return sessionId
    if (this.#detachedRootSessions.get(sessionId) === targetId) {
      return record?.sessionId ?? sessionId
    }
    return sessionId
  }

  targetIdForFrame(frameId) {
    if (!frameId) return null
    for (const record of this.#pageSessions.values()) {
      if (record.targetId === frameId || record.mainFrameId === frameId || record.frames.has(frameId)) {
        return record.targetId
      }
      for (const child of record.childSessions.values()) {
        if (child.frameId === frameId || child.targetId === frameId) return record.targetId
      }
    }
    return null
  }

  assertAgentControl({ allowWhenIdle = true } = {}) {
    const owner = this.#getOwnership?.() ?? 'agent'
    if (owner === 'user' || owner === 'agentDelegatedToUser') {
      const msg = owner === 'user'
        ? 'The user has taken over this browser. Wait for them to give it back.'
        : 'The browser is waiting for the user to complete a handoff. Wait for the user and then call browser_resume.'
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.USER_IN_CONTROL,
        msg,
        { retryability: 'permanent', details: { ownership: owner } },
      )
    }
    if (!allowWhenIdle && owner === 'idle') {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.USER_IN_CONTROL,
        'Browser automation control is currently idle.',
        { retryability: 'permanent', details: { ownership: owner } },
      )
    }
  }

  /**
   * Initialize target discovery and attach existing non-extension page targets.
   */
  async initialize() {
    await this.#transport.send('Target.setDiscoverTargets', { discover: true }).catch(() => {})
    // Auto-attach new page targets (such as target=_blank popups) paused on start so
    // Page/Network/Fetch domains and write-safety listeners wire up before the first HTTP request.
    try {
      await this.#transport.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: typeof this.#onWorkerGuard === 'function'
          ? [{ type: 'page' }, { type: 'shared_worker' }, { type: 'service_worker' }]
          : [{ type: 'page' }],
      })
      this.#browserAutoAttach = true
    } catch (err) {
      this.#browserAutoAttach = false
      // In pacOnly mode (worker guard installed, no local TCP guardProxy), browser-level
      // Target.setAutoAttach is mandatory to intercept SharedWorkers and ServiceWorkers; fail closed.
      if (typeof this.#onWorkerGuard === 'function') throw err
    }
    const { targetInfos = [] } = await this.#transport.send('Target.getTargets', {})
    const pages = targetInfos.filter(info => info.type === 'page' && (!isExtensionUrl(info.url) || this.#allowExtensionTargets))
    for (const info of pages) {
      const rec = await this.attachPage(info.targetId, info).catch(() => null)
      if (rec && !rec.mainFrameId) {
        await this.refreshFrameTree(info.targetId).catch(() => {})
      }
    }
    return this.listPageRecords()
  }

  /**
   * Attach to a page target, enable safe domains (NEVER main-world Runtime.enable),
   * configure OOPIF auto-attach, and index its initial frame tree.
   */
  async attachPage(targetId, targetInfo = {}, { closeOnGuardFailure = false } = {}) {
    if (!this.#allowExtensionTargets && isExtensionUrl(targetInfo.url)) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.EXTENSION_TARGET_BLOCKED,
        'Access to browser extension targets is disabled by default.',
        { retryability: 'permanent', details: { targetId } },
      )
    }
    const inflight = this.#attachingPages.get(targetId)
    if (inflight) {
      const rec = await inflight
      if (!this.#pageSessions.has(targetId)) {
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.TARGET_CLOSED,
          `Target ${targetId} closed during session setup.`,
          { retryability: 'transient' },
        )
      }
      return rec
    }
    const existing = this.#pageSessions.get(targetId)
    if (existing) {
      if (existing._setupPromise) {
        const rec = await existing._setupPromise
        if (!this.#pageSessions.has(targetId)) {
          throw new BrowserEngineError(
            BROWSER_ERROR_CODES.TARGET_CLOSED,
            `Target ${targetId} closed during session setup.`,
            { retryability: 'transient' },
          )
        }
        return rec
      }
      if (this.#transport.isSessionFresh(existing.sessionId, 60_000) || this.#openDialogs.has(targetId)) {
        return existing
      }
      // Probe an idle (>60s) session before tearing down its childSessions / state:
      // if it is still attached, keep it intact; only detach + re-attach if genuinely dead.
      try {
        await this.#transport.send('Page.getFrameTree', {}, {
          sessionId: existing.sessionId,
          timeoutMs: SESSION_SETUP_WAIT_MS,
        })
        return existing
      } catch (probeErr) {
        if (!isSessionClosedCdpError(probeErr)) return existing
      }
      // Guard against concurrent idle probes: if a sibling caller already replaced or started
      // reattaching `existing`, coalesce onto its in-flight attach instead of tearing it down.
      if (this.#pageSessions.get(targetId) !== existing || this.#attachingPages.has(targetId)) {
        return this.attachPage(targetId, targetInfo, { closeOnGuardFailure })
      }
    }

    const staleSessionId = existing?.sessionId ?? null
    let run
    run = (async () => {
      if (staleSessionId && this.#pageSessions.get(targetId) === existing) {
        this.#cleanupTarget(targetId)
        await this.#transport.send('Target.detachFromTarget', { sessionId: staleSessionId }, {
          timeoutMs: SESSION_SETUP_WAIT_MS,
        }).catch(() => {})
      }
      if (this.#destroyedTargets.has(targetId)) {
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.TARGET_CLOSED,
          `Target ${targetId} was already destroyed.`,
          { retryability: 'transient' },
        )
      }
      const { sessionId } = await this.#transport.send(
        'Target.attachToTarget',
        { targetId, flatten: true },
        { timeoutMs: SESSION_SETUP_WAIT_MS },
      )
      // If Target.targetDestroyed arrived while Target.attachToTarget was in flight,
      // detach immediately rather than registering a ghost pageSession.
      if (this.#destroyedTargets.has(targetId)) {
        await this.#transport.send('Target.detachFromTarget', { sessionId }, {
          timeoutMs: SESSION_SETUP_WAIT_MS,
        }).catch(() => {})
        throw new BrowserEngineError(
          BROWSER_ERROR_CODES.TARGET_CLOSED,
          `Target ${targetId} was destroyed while attaching.`,
          { retryability: 'transient' },
        )
      }
      // Guard against the race where browser-level Target.setAutoAttach (or BotViews' synchronous
      // Target.attachedToTarget notification before replying to Target.attachToTarget) already
      // registered this targetId while Target.attachToTarget was in flight.
      const raced = this.#pageSessions.get(targetId)
      if (raced) {
        if (raced.sessionId !== sessionId) {
          await this.#transport.send('Target.detachFromTarget', { sessionId }, {
            timeoutMs: SESSION_SETUP_WAIT_MS,
          }).catch(() => {})
        }
        if (raced._setupPromise) await raced._setupPromise
        if (!this.#pageSessions.has(targetId)) {
          throw new BrowserEngineError(
            BROWSER_ERROR_CODES.TARGET_CLOSED,
            `Target ${targetId} closed during session setup.`,
            { retryability: 'transient' },
          )
        }
        return raced
      }
      const record = {
        targetId,
        sessionId,
        url: targetInfo.url || 'about:blank',
        isErrorPage: String(targetInfo.url ?? '').startsWith('chrome-error://'),
        title: targetInfo.title || '',
        openerId: targetInfo.openerId ?? null,
        canAccessOpener: targetInfo.canAccessOpener !== false,
        mainFrameId: null,
        frames: new Map(),
        childSessions: new Map(),
        _setupPromise: run,
        _guardPromise: null,
        _pausedDuplicate: false,
      }
      this.#pageSessions.set(targetId, record)
      this.#sessionToTarget.set(sessionId, targetId)
      this.#detachedRootSessions.delete(sessionId)

      try {
        const strictWorkerAutoAttach = typeof this.#onWorkerGuard === 'function'
        const autoAttachParams = {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{}],
        }
        // Run mandatory navigation/WS guard (and Target.setAutoAttach in pacOnly mode) FIRST
        // on record._guardPromise so any racing paused Target.attachedToTarget can await guard
        // completion without deadlocking behind renderer-side Page.enable / getFrameTree.
        const guardPhase = (async () => {
          const guardCmds = []
          if (strictWorkerAutoAttach) {
            guardCmds.push(this.#transport.send('Target.setAutoAttach', autoAttachParams, {
              sessionId,
              timeoutMs: SESSION_SETUP_WAIT_MS,
            }))
          }
          if (typeof this.#onNavigationGuard === 'function') {
            guardCmds.push(this.#onNavigationGuard(record, sessionId))
          }
          if (guardCmds.length > 0) await Promise.all(guardCmds)
        })()
        record._guardPromise = guardPhase
        try {
          await guardPhase
        } catch (guardErr) {
          const shouldClose = closeOnGuardFailure || record._pausedDuplicate || strictWorkerAutoAttach
          if (shouldClose) this.#markTargetDestroyed(targetId)
          this.#cleanupTarget(targetId)
          if (shouldClose) {
            await this.#transport.send('Target.closeTarget', { targetId }, {
              timeoutMs: SESSION_SETUP_WAIT_MS,
            }).catch(() => {})
          }
          await this.#transport.send('Target.detachFromTarget', { sessionId }, {
            timeoutMs: SESSION_SETUP_WAIT_MS,
          }).catch(() => {})
          throw guardErr
        } finally {
          if (record._guardPromise === guardPhase) record._guardPromise = null
        }

        // Enable Page, DOM, Network (for write/popup observation), and OOPIF iframe auto-attach.
        // Explicitly NEVER send Runtime.enable on the main world!
        const enableCmds = [
          this.#transport.send('Page.enable', {}, { sessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}),
          this.#transport.send('DOM.enable', {}, { sessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}),
          this.#transport.send('Network.enable', {}, { sessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}),
        ]
        if (!strictWorkerAutoAttach) {
          enableCmds.push(
            this.#transport.send('Target.setAutoAttach', autoAttachParams, {
              sessionId,
              timeoutMs: SESSION_SETUP_WAIT_MS,
            }).catch(() => {}),
          )
        }
        await Promise.all(enableCmds)
        await this.refreshFrameTree(targetId).catch(() => {})
        return record
      } finally {
        if (record._setupPromise === run) record._setupPromise = null
      }
    })()

    this.#attachingPages.set(targetId, run)
    try {
      return await run
    } finally {
      if (this.#attachingPages.get(targetId) === run) {
        this.#attachingPages.delete(targetId)
      }
    }
  }

  async refreshFrameTree(targetId) {
    const record = this.#pageSessions.get(targetId)
    if (!record) return null
    const { frameTree } = await this.#transport.send('Page.getFrameTree', {}, { sessionId: record.sessionId })
    if (!frameTree?.frame) return null
    const preservedOopifFrames = new Map()
    for (const [fid, frameInfo] of record.frames.entries()) {
      if (frameInfo?.sessionId && frameInfo.sessionId !== record.sessionId && record.childSessions.has(frameInfo.sessionId)) {
        preservedOopifFrames.set(fid, frameInfo)
      }
    }
    const oopifSessionByFrameId = new Map()
    for (const [childSid, childInfo] of record.childSessions.entries()) {
      if (childInfo?.frameId) oopifSessionByFrameId.set(childInfo.frameId, childSid)
      if (childInfo?.targetId) oopifSessionByFrameId.set(childInfo.targetId, childSid)
    }
    record.frames.clear()
    record.mainFrameId = frameTree.frame.id
    const walk = (node, provenance) => {
      const f = node.frame
      const childSessionId = oopifSessionByFrameId.get(f.id) ?? null
      record.frames.set(f.id, {
        frameId: f.id,
        parentId: f.parentId ?? null,
        loaderId: f.loaderId ?? '',
        url: f.url ?? '',
        name: f.name ?? '',
        sessionId: childSessionId ?? record.sessionId,
        provenance: childSessionId ? 'oopif' : provenance,
      })
      for (const child of node.childFrames ?? []) {
        const sameOrigin = !f.securityOrigin || !child.frame?.securityOrigin
          || f.securityOrigin === child.frame.securityOrigin
        walk(child, sameOrigin ? 'same-origin' : 'oopif')
      }
    }
    walk(frameTree, 'main')
    for (const [fid, frameInfo] of preservedOopifFrames.entries()) {
      if (!record.frames.has(fid)) {
        record.frames.set(fid, frameInfo)
      }
    }
    if (frameTree.frame.url) record.url = frameTree.frame.url
    return frameTree
  }

  /**
   * Throw `DSB_BROWSER_DIALOG_OPEN` immediately if `targetId` currently has an unhandled JS dialog.
   */
  assertNoOpenDialog(targetId, actionName = 'action') {
    if (!targetId) return
    const dlg = this.#openDialogs.get(targetId)
    if (!dlg) return
    throw new BrowserEngineError(
      BROWSER_ERROR_CODES.DIALOG_OPEN,
      `A JavaScript ${dlg.type} dialog is open ("${redactSensitiveText(dlg.message).slice(0, 140)}"). Handle it with browser_dialog or dialog.accept()/dismiss() before ${actionName}.`,
      { retryability: 'permanent', details: { dialog: dlg, action: actionName } },
    )
  }

  /**
   * Gateway-guarded CDP command dispatch.
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {{ targetId?: string, sessionId?: string, timeoutMs?: number, signal?: AbortSignal, internal?: boolean, skipOwnershipCheck?: boolean }} [options]
   */
  async send(method, params = {}, {
    targetId,
    sessionId,
    timeoutMs,
    signal,
    internal = false,
    skipOwnershipCheck = false,
    isRootSession: explicitRoot,
  } = {}) {
    if (!skipOwnershipCheck) this.assertAgentControl()

    // Hard anti-detection rule: never allow main-world Runtime.enable unless explicitly opted in for debugging.
    if (method === 'Runtime.enable' && !this.#allowDebugRuntimeEnable) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.INVALID_ARGUMENT,
        'Runtime.enable is blocked by default to avoid anti-bot detection. Use isolated worlds instead.',
        { retryability: 'permanent' },
      )
    }

    // Default-deny Cookie reads over controlled CDP.
    if (!internal && !this.#allowCookieReads && BLOCKED_COOKIE_READ_METHODS.has(method)) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.COOKIE_READ_BLOCKED,
        `CDP method ${method} is blocked by default to protect browser cookies.`,
        { retryability: 'permanent', details: { method } },
      )
    }

    // Block explicit extension target attachment.
    if (!this.#allowExtensionTargets && method === 'Target.createTarget' && isExtensionUrl(params?.url)) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.EXTENSION_TARGET_BLOCKED,
        'Opening chrome-extension:// targets is blocked by default.',
        { retryability: 'permanent' },
      )
    }

    let resolvedSessionId = sessionId
    let resolvedTargetId = targetId ?? (sessionId ? this.#sessionToTarget.get(sessionId) : undefined)
    if (!resolvedSessionId && resolvedTargetId) {
      let record = this.#pageSessions.get(resolvedTargetId)
      if (!record) {
        record = await this.attachPage(resolvedTargetId)
      } else if (record._setupPromise) {
        record = await record._setupPromise
        if (!this.#pageSessions.has(resolvedTargetId)) {
          throw new BrowserEngineError(
            BROWSER_ERROR_CODES.TARGET_CLOSED,
            `Target ${resolvedTargetId} closed during session setup.`,
            { retryability: 'transient' },
          )
        }
      }
      resolvedSessionId = record.sessionId
    } else if (resolvedTargetId && !isBrowserLevelMethod(method)) {
      const record = this.#pageSessions.get(resolvedTargetId)
      if (record?._setupPromise) {
        await record._setupPromise
        if (!this.#pageSessions.has(resolvedTargetId)) {
          throw new BrowserEngineError(
            BROWSER_ERROR_CODES.TARGET_CLOSED,
            `Target ${resolvedTargetId} closed during session setup.`,
            { retryability: 'transient' },
          )
        }
      }
    }

    // Dialog-open allowlist: never hang renderer commands behind an open JS dialog.
    if (resolvedTargetId && this.#openDialogs.has(resolvedTargetId)) {
      if (!isBrowserLevelMethod(method) && !DIALOG_OPEN_ALLOWED_METHODS.has(method)) {
        this.assertNoOpenDialog(resolvedTargetId, `sending ${method}`)
      }
    }

    const currentRec = resolvedTargetId ? this.#pageSessions.get(resolvedTargetId) : null
    const isDetachedRoot = Boolean(resolvedTargetId && sessionId && this.#detachedRootSessions.get(sessionId) === resolvedTargetId)
    const isRootSession = typeof explicitRoot === 'boolean'
      ? explicitRoot
      : (Boolean(resolvedTargetId)
        && (!sessionId
          || sessionId === currentRec?.sessionId
          || isDetachedRoot))

    if (
      isRootSession
      && resolvedTargetId
      && !isBrowserLevelMethod(method)
      && IDEMPOTENT_REATTACH_METHODS.has(method)
      && !this.#destroyedTargets.has(resolvedTargetId)
      && !this.#transport.closed
    ) {
      if (!currentRec) {
        const reattached = await this.attachPage(resolvedTargetId)
        resolvedSessionId = reattached.sessionId
      } else if (isDetachedRoot && resolvedSessionId !== currentRec.sessionId) {
        resolvedSessionId = currentRec.sessionId
      }
    }

    try {
      return await this.#transport.send(method, params, {
        sessionId: resolvedSessionId,
        timeoutMs,
        signal,
      })
    } catch (error) {
      // Auto-reattach once on closed session for root page targets (whether sessionId was
      // resolved implicitly or passed explicitly as record.sessionId; OOPIF child sessions stay isolated).
      // Only clean up / detach if the live page record still points at the failed resolvedSessionId
      // (so a concurrent caller's already-recovered live session is never torn down or detached),
      // and only replay idempotent read/setup methods (never Input.* or Page.navigate).
      if (resolvedTargetId && isRootSession && isSessionClosedCdpError(error) && !this.#transport.closed) {
        const record = this.#pageSessions.get(resolvedTargetId)
        if (record && record.sessionId === resolvedSessionId) {
          const staleSessionId = record.sessionId
          const meta = { url: record.url, title: record.title, openerId: record.openerId, canAccessOpener: record.canAccessOpener }
          this.#cleanupTarget(resolvedTargetId)
          await this.#transport.send('Target.detachFromTarget', { sessionId: staleSessionId }, {
            timeoutMs: SESSION_SETUP_WAIT_MS,
          }).catch(() => {})
          if (!IDEMPOTENT_REATTACH_METHODS.has(method)) throw error
          try {
            const reattached = await this.attachPage(resolvedTargetId, meta)
            return await this.#transport.send(method, params, {
              sessionId: reattached.sessionId,
              timeoutMs,
              signal,
            })
          } catch {
            throw error
          }
        }
        if (IDEMPOTENT_REATTACH_METHODS.has(method) && !this.#destroyedTargets.has(resolvedTargetId)) {
          try {
            let liveRecord = record
            if (liveRecord?._setupPromise) await liveRecord._setupPromise
            else if (!liveRecord && this.#attachingPages.has(resolvedTargetId)) {
              liveRecord = await this.#attachingPages.get(resolvedTargetId)
            } else if (!liveRecord) {
              liveRecord = await this.attachPage(resolvedTargetId)
            }
            if (liveRecord && liveRecord.sessionId !== resolvedSessionId) {
              return await this.#transport.send(method, params, {
                sessionId: liveRecord.sessionId,
                timeoutMs,
                signal,
              })
            }
          } catch {
            throw error
          }
        }
      }
      throw error
    }
  }

  /**
   * Privileged host-only cookie injection (for one-time migration / authorized import).
   * Never exposed to QuickJS scripts or external CDP callers.
   */
  async importCookiesInternal(cookies) {
    if (!Array.isArray(cookies) || cookies.length === 0) return true
    try {
      await this.#transport.send('Storage.setCookies', { cookies })
      return true
    } catch (storageErr) {
      const first = this.listPageRecords()[0]
      if (!first) throw storageErr
      await this.#transport.send('Network.setCookies', { cookies }, { sessionId: first.sessionId })
      return true
    }
  }

  /**
   * Privileged host-only cookie export used strictly by standalone session shutdown
   * to persist session-only login cookies to the Bot's local profile directory.
   * Never exposed to agent tools, QuickJS scripts, or external CDP callers.
   */
  async exportCookiesForPersistenceInternal() {
    const res = await this.#transport.send('Storage.getCookies', {}).catch(async () => {
      const first = this.listPageRecords()[0]
      if (!first) return null
      return this.#transport.send('Network.getAllCookies', {}, { sessionId: first.sessionId }).catch(() => null)
    })
    return Array.isArray(res?.cookies) ? res.cookies : undefined
  }

  /**
   * Lazily create (or reuse) an isolated V8 world for `(sessionId, frameId)` WITHOUT calling Runtime.enable.
   */
  async ensureIsolatedWorld(targetId, { sessionId, frameId } = {}) {
    const wasDetachedRoot = Boolean(sessionId && this.#detachedRootSessions.get(sessionId) === targetId)
    const record = this.#pageSessions.get(targetId) ?? await this.attachPage(targetId)
    const effectiveSession = (!sessionId || wasDetachedRoot || this.#detachedRootSessions.get(sessionId) === targetId)
      ? record.sessionId
      : sessionId
    let effectiveFrameId = frameId
    if (!effectiveFrameId) {
      if (effectiveSession === record.sessionId) {
        if (!record.mainFrameId) await this.refreshFrameTree(targetId)
        effectiveFrameId = record.mainFrameId
      } else {
        const child = record.childSessions.get(effectiveSession)
        effectiveFrameId = child?.frameId
        if (!effectiveFrameId) {
          const { frameTree } = await this.send('Page.getFrameTree', {}, { targetId, sessionId: effectiveSession })
          effectiveFrameId = frameTree?.frame?.id
          if (child && effectiveFrameId) {
            child.frameId = effectiveFrameId
            child.loaderId = frameTree.frame.loaderId ?? ''
          }
        }
      }
    }
    if (!effectiveFrameId) {
      throw new BrowserEngineError(BROWSER_ERROR_CODES.TARGET_CLOSED, 'Unable to resolve frameId for isolated world.', { retryability: 'transient' })
    }
    const loaderId = effectiveSession === record.sessionId
      ? (record.frames.get(effectiveFrameId)?.loaderId ?? '')
      : (effectiveFrameId === record.childSessions.get(effectiveSession)?.frameId
        ? (record.childSessions.get(effectiveSession)?.loaderId ?? '')
        : (record.frames.get(effectiveFrameId)?.loaderId ?? record.childSessions.get(effectiveSession)?.loaderId ?? ''))
    const cacheKey = `${effectiveSession}:${effectiveFrameId}:${loaderId}`
    const cached = this.#isolatedWorlds.get(cacheKey)
    if (cached !== undefined) return { executionContextId: cached, sessionId: effectiveSession, frameId: effectiveFrameId, cacheKey }

    const targetedRoot = effectiveSession === record.sessionId
    const res = await this.send('Page.createIsolatedWorld', {
      frameId: effectiveFrameId,
      worldName: '__dsb_iso',
      grantUniveralAccess: false,
    }, { targetId, sessionId: effectiveSession, isRootSession: targetedRoot })
    const executionContextId = res?.executionContextId
    if (!Number.isInteger(executionContextId)) {
      throw new BrowserEngineError(BROWSER_ERROR_CODES.TARGET_CLOSED, 'Page.createIsolatedWorld did not return executionContextId.', { retryability: 'transient' })
    }
    const liveRecord = targetedRoot ? this.#pageSessions.get(targetId) : null
    const liveSession = liveRecord?.sessionId ?? effectiveSession
    const liveLoaderId = liveRecord
      ? (liveRecord.frames.get(effectiveFrameId)?.loaderId ?? loaderId)
      : loaderId
    const liveCacheKey = `${liveSession}:${effectiveFrameId}:${liveLoaderId}`
    this.#isolatedWorlds.set(liveCacheKey, executionContextId)
    return { executionContextId, sessionId: liveSession, frameId: effectiveFrameId, cacheKey: liveCacheKey }
  }

  invalidateIsolatedWorld(cacheKey) {
    if (typeof cacheKey === 'string' && cacheKey) {
      this.#isolatedWorlds.delete(cacheKey)
    }
  }

  /**
   * Evaluate a JS expression inside the frame's isolated world, self-healing once if the context rotated.
   */
  async evaluateInIsolatedWorld(targetId, expression, { sessionId, frameId, awaitPromise = true, timeoutMs } = {}) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const world = await this.ensureIsolatedWorld(targetId, { sessionId, frameId })
      try {
        const res = await this.send('Runtime.evaluate', {
          expression,
          contextId: world.executionContextId,
          returnByValue: true,
          awaitPromise,
        }, { targetId, sessionId: world.sessionId, timeoutMs })
        if (res?.exceptionDetails) {
          const text = res.exceptionDetails.exception?.description
            || res.exceptionDetails.text
            || 'Isolated world evaluation failed.'
          throw new Error(redactSensitiveText(text))
        }
        return res?.result?.value
      } catch (error) {
        if (attempt === 0 && isMissingContextError(error)) {
          this.#isolatedWorlds.delete(world.cacheKey)
          continue
        }
        throw error
      }
    }
    return undefined
  }

  /**
   * Resolve a `backendNodeId` into the frame's isolated world and run `fn(el, ...args)`
   * without touching the page's main world or invoking Runtime.enable.
   */
  async callFunctionOnNode(targetId, backendNodeId, functionDeclaration, args = [], { sessionId, frameId, awaitPromise = false, timeoutMs } = {}) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const world = await this.ensureIsolatedWorld(targetId, { sessionId, frameId })
      let objectId
      try {
        const resolved = await this.send('DOM.resolveNode', {
          backendNodeId,
          executionContextId: world.executionContextId,
        }, { targetId, sessionId: world.sessionId, timeoutMs })
        objectId = resolved?.object?.objectId
        if (!objectId) {
          throw new BrowserEngineError(
            BROWSER_ERROR_CODES.STALE_REF,
            'Element could not be resolved in the live DOM. Take a new snapshot.',
            { retryability: 'permanent' },
          )
        }
        const callRes = await this.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration,
          arguments: args.map(value => ({ value })),
          returnByValue: true,
          awaitPromise,
        }, { targetId, sessionId: world.sessionId, timeoutMs })
        if (callRes?.exceptionDetails) {
          const text = callRes.exceptionDetails.exception?.description
            || callRes.exceptionDetails.text
            || 'Element function call failed.'
          throw new Error(redactSensitiveText(text))
        }
        return callRes?.result?.value
      } catch (error) {
        if (attempt === 0 && isMissingContextError(error)) {
          this.#isolatedWorlds.delete(world.cacheKey)
          continue
        }
        throw error
      } finally {
        if (objectId) {
          void this.#transport.send('Runtime.releaseObject', { objectId }, { sessionId: world.sessionId }).catch(() => {})
        }
      }
    }
    return undefined
  }

  /**
   * Handle an open JS dialog (`alert`/`confirm`/`prompt`/`beforeunload`).
   */
  async handleDialog(targetId, { accept = true, promptText } = {}) {
    const dlg = this.#openDialogs.get(targetId)
    if (!dlg) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.INVALID_ARGUMENT,
        'No JavaScript dialog is currently open on this tab.',
        { retryability: 'permanent' },
      )
    }
    try {
      await this.send('Page.handleJavaScriptDialog', {
        accept: Boolean(accept),
        ...(promptText !== undefined ? { promptText: String(promptText) } : {}),
      }, { targetId, sessionId: dlg.sessionId })
    } catch (error) {
      const msg = String(error?.cdpMessage ?? error?.message ?? '')
      if (this.#openDialogs.get(targetId) === dlg
        && (error?.code === BROWSER_ERROR_CODES.TARGET_CLOSED || /no dialog is showing|unknown target session|session with given id not found/i.test(msg))) {
        this.#openDialogs.delete(targetId)
        this.emit('dialogClosed', { targetId, result: false, userInput: '' })
      }
      throw error
    }
    // Only clear #openDialogs if the same dialog is still recorded (a chained alert/confirm
    // opened synchronously by Chromium before this await resumed must NOT be erased).
    if (this.#openDialogs.get(targetId) === dlg) this.#openDialogs.delete(targetId)
    return dlg
  }

  async createTarget(url = 'about:blank', { skipOwnershipCheck = false } = {}) {
    if (!skipOwnershipCheck) this.assertAgentControl()
    if (!this.#allowExtensionTargets && isExtensionUrl(url)) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.EXTENSION_TARGET_BLOCKED,
        'Opening chrome-extension:// targets is blocked by default.',
        { retryability: 'permanent' },
      )
    }
    const { targetId } = await this.send('Target.createTarget', { url }, { skipOwnershipCheck })
    return this.attachPage(targetId, { url, type: 'page' }, { closeOnGuardFailure: true })
  }

  async closeTarget(targetId) {
    this.assertAgentControl()
    const record = this.#pageSessions.get(targetId)
    try {
      await this.send('Target.closeTarget', { targetId })
    } catch (error) {
      const msg = String(error?.cdpMessage ?? error?.message ?? '')
      const alreadyGone = error?.code === BROWSER_ERROR_CODES.TARGET_CLOSED
        || isSessionClosedCdpError(error)
        || /no target with given id|target closed/i.test(msg)
      if (!alreadyGone) throw error
    }
    if (record) this.#cleanupTarget(targetId)
  }

  async activateTarget(targetId, { focusWindow = false } = {}) {
    this.assertAgentControl()
    // Never steal OS window focus unless explicitly requested (e.g. user takeover).
    if (focusWindow) {
      await this.send('Target.activateTarget', { targetId }).catch(() => {})
    }
  }

  #invalidateIsolatedWorldsFor(sessionId, frameId) {
    const prefix = frameId ? `${sessionId}:${frameId}:` : `${sessionId}:`
    for (const key of Array.from(this.#isolatedWorlds.keys())) {
      if (key.startsWith(prefix)) this.#isolatedWorlds.delete(key)
    }
  }

  #cleanupWorkerDescendants(seedSessionIds, err) {
    const removed = new Set(seedSessionIds)
    let changed = true
    while (changed) {
      changed = false
      for (const [workerSessionId, info] of Array.from(this.#workerSessions.entries())) {
        if (removed.has(info.parentSessionId)) {
          this.#workerSessions.delete(workerSessionId)
          this.#invalidateIsolatedWorldsFor(workerSessionId)
          if (err) this.#transport.rejectSessionPending?.(workerSessionId, err)
          this.#transport.forgetSession(workerSessionId)
          removed.add(workerSessionId)
          changed = true
        }
      }
    }
  }

  #cleanupChildSession(sessionId, ownerRecord = null, ownerTargetId = null) {
    const detachErr = new BrowserEngineError(
      BROWSER_ERROR_CODES.TARGET_CLOSED,
      `CDP child session ${sessionId} detached while command was in flight.`,
      { retryability: 'transient' },
    )
    const detachedSessions = new Set([sessionId])
    if (ownerRecord) {
      let changed = true
      while (changed) {
        changed = false
        for (const [childSid, childInfo] of ownerRecord.childSessions.entries()) {
          if (!detachedSessions.has(childSid) && childInfo?.parentSessionId && detachedSessions.has(childInfo.parentSessionId)) {
            detachedSessions.add(childSid)
            changed = true
          }
        }
      }
    }
    const detachedFrameIds = new Set()
    for (const sid of detachedSessions) {
      const childInfo = ownerRecord?.childSessions.get(sid)
      if (childInfo?.frameId) detachedFrameIds.add(childInfo.frameId)
      if (childInfo?.targetId) detachedFrameIds.add(childInfo.targetId)
      ownerRecord?.childSessions.delete(sid)
      this.#sessionToTarget.delete(sid)
      this.#workerSessions.delete(sid)
      this.#invalidateIsolatedWorldsFor(sid)
      this.#transport.rejectSessionPending?.(sid, detachErr)
      this.#transport.forgetSession(sid)
    }
    if (ownerRecord?.frames) {
      for (const [fid, frameInfo] of Array.from(ownerRecord.frames.entries())) {
        if (frameInfo?.sessionId && detachedSessions.has(frameInfo.sessionId)) {
          ownerRecord.frames.delete(fid)
          detachedFrameIds.add(fid)
        }
      }
    }
    this.#cleanupWorkerDescendants([...detachedSessions], detachErr)
    const resolvedOwnerTargetId = ownerTargetId ?? ownerRecord?.targetId ?? null
    if (resolvedOwnerTargetId) {
      const openDlg = this.#openDialogs.get(resolvedOwnerTargetId)
      if (openDlg && detachedSessions.has(openDlg.sessionId)) {
        this.#openDialogs.delete(resolvedOwnerTargetId)
        this.emit('dialogClosed', { targetId: resolvedOwnerTargetId, result: false, userInput: '' })
      }
      this.emit('childSessionDetached', {
        targetId: resolvedOwnerTargetId,
        sessionIds: [...detachedSessions],
        frameIds: [...detachedFrameIds],
      })
    }
  }

  #rememberDetachedRootSession(sessionId, targetId) {
    if (!sessionId || !targetId) return
    this.#detachedRootSessions.delete(sessionId)
    this.#detachedRootSessions.set(sessionId, targetId)
    if (this.#detachedRootSessions.size > 200) {
      const oldest = this.#detachedRootSessions.keys().next().value
      if (oldest !== undefined) this.#detachedRootSessions.delete(oldest)
    }
  }

  #clearDetachedRootSessionsFor(targetId) {
    if (!targetId) return
    for (const [sid, tid] of Array.from(this.#detachedRootSessions.entries())) {
      if (tid === targetId) this.#detachedRootSessions.delete(sid)
    }
  }

  #resolveOwnerPageTargetId(sessionId) {
    let cur = sessionId
    for (let depth = 0; depth < 16 && cur; depth += 1) {
      const directTarget = this.#sessionToTarget.get(cur)
      if (directTarget) return directTarget
      const workerInfo = this.#workerSessions.get(cur)
      if (!workerInfo) break
      if (workerInfo.ownerPageTargetId) return workerInfo.ownerPageTargetId
      cur = workerInfo.parentSessionId
    }
    return null
  }

  #markTargetDestroyed(targetId) {
    if (!targetId) return
    this.#clearDetachedRootSessionsFor(targetId)
    this.#destroyedTargets.add(targetId)
    if (this.#destroyedTargets.size > 500) {
      const oldest = this.#destroyedTargets.values().next().value
      if (oldest !== undefined) this.#destroyedTargets.delete(oldest)
    }
  }

  #cleanupTarget(targetId) {
    const record = this.#pageSessions.get(targetId)
    if (!record) return
    const closedErr = new BrowserEngineError(
      BROWSER_ERROR_CODES.TARGET_CLOSED,
      `Target ${targetId} closed while CDP command was in flight.`,
      { retryability: 'transient' },
    )
    this.#pageSessions.delete(targetId)
    if (!this.#destroyedTargets.has(targetId)) {
      this.#rememberDetachedRootSession(record.sessionId, targetId)
    }
    const hadOpenDialog = this.#openDialogs.delete(targetId)
    if (hadOpenDialog) {
      this.emit('dialogClosed', { targetId, result: false, userInput: '' })
    }
    this.#sessionToTarget.delete(record.sessionId)
    this.#invalidateIsolatedWorldsFor(record.sessionId)
    this.#transport.rejectSessionPending?.(record.sessionId, closedErr)
    this.#transport.forgetSession(record.sessionId)
    const seedSessions = [record.sessionId]
    for (const childId of record.childSessions.keys()) {
      seedSessions.push(childId)
      this.#sessionToTarget.delete(childId)
      this.#invalidateIsolatedWorldsFor(childId)
      this.#transport.rejectSessionPending?.(childId, closedErr)
      this.#transport.forgetSession(childId)
    }
    this.#cleanupWorkerDescendants(seedSessions, closedErr)
  }

  #onTransportEvent(evt) {
    const { method, params, sessionId } = evt
    if (method === 'Target.attachedToTarget') {
      void this.#handleAttachedToTarget(params, sessionId)
      return
    }
    if (method === 'Target.detachedFromTarget') {
      const detachedSessionId = params?.sessionId
      if (detachedSessionId) {
        const ownerTargetId = this.#sessionToTarget.get(detachedSessionId)
        const record = ownerTargetId ? this.#pageSessions.get(ownerTargetId) : null
        if (ownerTargetId && record?.sessionId === detachedSessionId) {
          // Root page session detached: evict stale record, children, and open-dialog state
          // so the next command cleanly auto-reattaches via attachPage().
          this.#cleanupTarget(ownerTargetId)
        } else {
          // Tear down detached child session, nested OOPIFs, stale subframe entries in record.frames,
          // and notify CdpContext so refs from detached OOPIF subframes are immediately tombstoned.
          this.#cleanupChildSession(detachedSessionId, record, ownerTargetId)
        }
      }
      return
    }
    if (method === 'Target.targetCreated') {
      const info = params?.targetInfo
      if (info?.targetId) this.#destroyedTargets.delete(info.targetId)
      if (info?.type === 'page') {
        if (!this.#allowExtensionTargets && isExtensionUrl(info.url)) return
        this.emit('targetCreated', info)
      }
      return
    }
    if (method === 'Target.targetInfoChanged') {
      const info = params?.targetInfo
      if (info?.targetId) {
        const record = this.#pageSessions.get(info.targetId)
        if (record) {
          if (typeof info.url === 'string' && (!record.isErrorPage || info.url.startsWith('chrome-error://'))) {
            record.url = info.url
          }
          if (typeof info.title === 'string') record.title = info.title
          if (typeof info.canAccessOpener === 'boolean') record.canAccessOpener = info.canAccessOpener
        }
        this.emit('targetInfoChanged', info)
      }
      return
    }
    if (method === 'Target.targetDestroyed') {
      const targetId = params?.targetId
      if (targetId) {
        this.#markTargetDestroyed(targetId)
        this.#cleanupTarget(targetId)
        this.emit('targetDestroyed', { targetId })
      }
      return
    }
    if (method === 'Inspector.targetCrashed') {
      const targetId = sessionId ? this.#sessionToTarget.get(sessionId) : null
      if (targetId) this.emit('targetCrashed', { targetId, sessionId })
      return
    }
    if (method === 'Page.frameDetached') {
      const targetId = sessionId ? this.#sessionToTarget.get(sessionId) : null
      const detachedFrameId = params?.frameId
      // Cross-process OOPIF swap (`reason === 'swap'`) only detaches the proxy frame from
      // the parent renderer while the live frame moves into its OOPIF child session.
      if (params?.reason === 'swap') return
      if (targetId && detachedFrameId) {
        const record = this.#pageSessions.get(targetId)
        if (record && detachedFrameId !== record.mainFrameId) {
          for (const [childSid, childInfo] of record.childSessions.entries()) {
            if ((childInfo?.frameId === detachedFrameId || childInfo?.targetId === detachedFrameId) && childSid !== sessionId) {
              return
            }
          }
          const removed = new Set([detachedFrameId])
          let changed = true
          while (changed) {
            changed = false
            for (const [fid, fmeta] of record.frames.entries()) {
              if (!removed.has(fid) && fmeta?.parentId && removed.has(fmeta.parentId)) {
                removed.add(fid)
                changed = true
              }
            }
          }
          for (const fid of removed) {
            record.frames.delete(fid)
            this.#invalidateIsolatedWorldsFor(sessionId, fid)
            this.emit('frameDetached', { targetId, frameId: fid, sessionId })
          }
        }
      }
      return
    }
    if (method === 'Page.frameAttached') {
      const targetId = sessionId ? this.#sessionToTarget.get(sessionId) : null
      if (targetId && params?.frameId) {
        const record = this.#pageSessions.get(targetId)
        if (record && !record.frames.has(params.frameId)) {
          record.frames.set(params.frameId, {
            frameId: params.frameId,
            parentId: params.parentFrameId ?? null,
            loaderId: '',
            url: '',
            name: '',
            sessionId,
            provenance: params.parentFrameId ? 'same-origin' : 'main',
          })
        }
        this.emit('frameAttached', { targetId, sessionId, frameId: params.frameId, parentFrameId: params.parentFrameId ?? null })
      }
      return
    }
    if (method === 'Page.frameNavigated') {
      const targetId = sessionId ? this.#sessionToTarget.get(sessionId) : null
      const frame = params?.frame
      if (targetId && frame) {
        const record = this.#pageSessions.get(targetId)
        if (record) {
          const isMain = !frame.parentId && sessionId === record.sessionId
          if (isMain) {
            record.mainFrameId = frame.id
            if (typeof frame.url === 'string') {
              record.url = frame.url
              record.isErrorPage = frame.url.startsWith('chrome-error://')
            }
          }
          if (sessionId === record.sessionId) {
            record.frames.set(frame.id, {
              frameId: frame.id,
              parentId: frame.parentId ?? null,
              loaderId: frame.loaderId ?? '',
              url: frame.url ?? '',
              name: frame.name ?? '',
              sessionId,
              provenance: isMain ? 'main' : 'same-origin',
            })
          } else {
            const child = record.childSessions.get(sessionId)
            if (child) {
              const isOopifRoot = !frame.parentId || frame.id === child.targetId || frame.id === child.frameId
              if (isOopifRoot) {
                child.frameId = frame.id
                child.loaderId = frame.loaderId ?? ''
                child.url = frame.url ?? child.url
                const prevFrame = record.frames.get(frame.id)
                record.frames.set(frame.id, {
                  frameId: frame.id,
                  parentId: prevFrame?.parentId ?? frame.parentId ?? null,
                  loaderId: frame.loaderId ?? '',
                  url: frame.url ?? child.url,
                  name: frame.name ?? prevFrame?.name ?? '',
                  sessionId,
                  provenance: 'oopif',
                })
              } else {
                record.frames.set(frame.id, {
                  frameId: frame.id,
                  parentId: frame.parentId ?? child.frameId,
                  loaderId: frame.loaderId ?? '',
                  url: frame.url ?? '',
                  name: frame.name ?? '',
                  sessionId,
                  provenance: 'same-origin',
                })
              }
            }
          }
          this.#invalidateIsolatedWorldsFor(sessionId, frame.id)
          this.emit('frameNavigated', { targetId, sessionId, frame, isMain })
        }
      }
      return
    }
    if (method === 'Page.navigatedWithinDocument') {
      const targetId = sessionId ? this.#sessionToTarget.get(sessionId) : null
      if (targetId && typeof params?.url === 'string') {
        const record = this.#pageSessions.get(targetId)
        if (record && params.frameId === record.mainFrameId) {
          record.url = params.url
          record.isErrorPage = params.url.startsWith('chrome-error://')
        }
      }
      this.emit(method, { ...params, targetId, sessionId })
      return
    }
    if (method === 'DOM.documentUpdated') {
      const targetId = sessionId ? this.#sessionToTarget.get(sessionId) : null
      if (targetId) {
        this.#invalidateIsolatedWorldsFor(sessionId)
        this.emit('documentUpdated', { targetId, sessionId })
      }
      return
    }
    if (method === 'Page.javascriptDialogOpening') {
      const targetId = sessionId ? this.#sessionToTarget.get(sessionId) : null
      if (targetId) {
        const dlg = {
          type: params?.type || 'alert',
          message: String(params?.message ?? ''),
          url: String(params?.url ?? ''),
          defaultPrompt: String(params?.defaultPrompt ?? ''),
          hasBrowserHandler: Boolean(params?.hasBrowserHandler),
          sessionId,
          openedAt: Date.now(),
        }
        this.#openDialogs.set(targetId, dlg)
        this.emit('dialogOpening', { targetId, dialog: dlg })
      }
      return
    }
    if (method === 'Page.javascriptDialogClosed') {
      const targetId = sessionId ? this.#sessionToTarget.get(sessionId) : null
      if (targetId) {
        const openDlg = this.#openDialogs.get(targetId)
        if (openDlg && openDlg.sessionId === sessionId) {
          this.#openDialogs.delete(targetId)
          this.emit('dialogClosed', { targetId, result: Boolean(params?.result), userInput: params?.userInput ?? '' })
        }
      }
      return
    }
    if (method === 'Browser.downloadWillBegin' || method === 'Browser.downloadProgress') {
      const targetId = method === 'Browser.downloadWillBegin'
        ? (this.targetIdForFrame(params?.frameId) ?? (sessionId ? this.#sessionToTarget.get(sessionId) : null))
        : (sessionId ? this.#sessionToTarget.get(sessionId) : null)
      this.emit(method, targetId ? { ...params, targetId } : params, sessionId)
      return
    }
    if (method === 'Network.requestWillBeSent'
      || method === 'Network.responseReceived'
      || method === 'Network.loadingFinished'
      || method === 'Network.loadingFailed'
      || method === 'Network.webSocketCreated'
      || method === 'Fetch.requestPaused'
      || method === 'Page.fileChooserOpened'
      || method === 'Page.loadEventFired'
      || method === 'Page.domContentEventFired') {
      const targetId = sessionId ? this.#sessionToTarget.get(sessionId) : null
      this.emit(method, { ...params, targetId, sessionId })
    }
  }

  async #handleAttachedToTarget(params, parentSessionId) {
    const childSessionId = params?.sessionId
    const info = params?.targetInfo
    const waiting = Boolean(params?.waitingForDebugger)
    if (!childSessionId || !info) return

    const resumeAndDetach = async () => {
      if (waiting) {
        await this.#transport.send('Runtime.runIfWaitingForDebugger', {}, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {})
      }
      await this.#transport.send('Target.detachFromTarget', { sessionId: childSessionId }, {
        sessionId: parentSessionId ?? undefined,
        timeoutMs: SESSION_SETUP_WAIT_MS,
      }).catch(() => {})
    }

    // Isolate browser extension targets by default.
    if (!this.#allowExtensionTargets && isExtensionUrl(info.url)) {
      await resumeAndDetach()
      return
    }

    // Immediately resume and detach non-iframe workers so background threads never deadlock.
    if (info.type !== 'iframe') {
      if (info.type === 'page') {
        if (this.#destroyedTargets.has(info.targetId)) {
          await this.#transport.send('Target.detachFromTarget', { sessionId: childSessionId }, {
            sessionId: parentSessionId ?? undefined,
            timeoutMs: SESSION_SETUP_WAIT_MS,
          }).catch(() => {})
          this.emit('targetDestroyed', { targetId: info.targetId })
          return
        }
        if (!this.#pageSessions.has(info.targetId)) {
          const record = {
            targetId: info.targetId,
            sessionId: childSessionId,
            url: info.url || '',
            isErrorPage: String(info.url ?? '').startsWith('chrome-error://'),
            title: info.title || '',
            openerId: info.openerId ?? null,
            canAccessOpener: info.canAccessOpener !== false,
            mainFrameId: null,
            frames: new Map(),
            childSessions: new Map(),
          }
          this.#pageSessions.set(info.targetId, record)
          this.#sessionToTarget.set(childSessionId, info.targetId)
          this.#detachedRootSessions.delete(childSessionId)

          // Notify CdpContext synchronously BEFORE resuming the paused popup so write-safety
          // listeners (request/requestfailed/download) are wired before the first byte leaves.
          this.emit('pageAttached', { info, record })

          // Start renderer domain enables without awaiting them before Runtime.runIfWaitingForDebugger
          // (avoiding DevToolsThrottle deadlock when renderer-side enables wait on resume), but
          // ALWAYS await mandatory #onNavigationGuard (and Target.setAutoAttach in pacOnly mode)
          // BEFORE sending Runtime.runIfWaitingForDebugger so a paused target is never resumed unguarded.
          const setupPromise = (async () => {
            const strictWorkerAutoAttach = typeof this.#onWorkerGuard === 'function'
            const autoAttachParams = {
              autoAttach: true,
              waitForDebuggerOnStart: true,
              flatten: true,
              filter: [{}],
            }
            const cmds = [
              this.#transport.send('Page.enable', {}, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}),
              this.#transport.send('DOM.enable', {}, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}),
              this.#transport.send('Network.enable', {}, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}),
            ]
            if (!strictWorkerAutoAttach) {
              cmds.push(this.#transport.send('Target.setAutoAttach', autoAttachParams, {
                sessionId: childSessionId,
                timeoutMs: SESSION_SETUP_WAIT_MS,
              }).catch(() => {}))
            }
            const guardPhase = (async () => {
              const guardCmds = []
              if (strictWorkerAutoAttach) {
                guardCmds.push(this.#transport.send('Target.setAutoAttach', autoAttachParams, {
                  sessionId: childSessionId,
                  timeoutMs: SESSION_SETUP_WAIT_MS,
                }))
              }
              if (typeof this.#onNavigationGuard === 'function') {
                guardCmds.push(this.#onNavigationGuard(record, childSessionId))
              }
              if (guardCmds.length > 0) await Promise.all(guardCmds)
            })()
            record._guardPromise = guardPhase
            try {
              await guardPhase
            } catch {
              this.#markTargetDestroyed(info.targetId)
              this.#cleanupTarget(info.targetId)
              // Fail closed sequentially: close the target BEFORE detaching so a paused
              // waitForDebuggerOnStart target can never resume unguarded upon detach.
              await this.#transport.send('Target.closeTarget', { targetId: info.targetId }, {
                timeoutMs: SESSION_SETUP_WAIT_MS,
              }).catch(() => {})
              await this.#transport.send('Target.detachFromTarget', { sessionId: childSessionId }, {
                sessionId: parentSessionId ?? undefined,
                timeoutMs: SESSION_SETUP_WAIT_MS,
              }).catch(() => {})
              // Emit targetDestroyed explicitly so CdpContext evicts any early pageAttached
              // entry even if Target.closeTarget fails silently on a flaky transport.
              this.emit('targetDestroyed', { targetId: info.targetId })
              return record
            } finally {
              if (record._guardPromise === guardPhase) record._guardPromise = null
            }
            if (waiting) {
              cmds.push(this.#transport.send('Runtime.runIfWaitingForDebugger', {}, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}))
            }
            await Promise.all(cmds)
            if (!waiting && this.#pageSessions.get(info.targetId) === record) {
              await this.refreshFrameTree(info.targetId).catch(() => {})
              const hasNonBlankPending = typeof info.pendingUrl === 'string'
                && info.pendingUrl !== ''
                && info.pendingUrl !== 'about:blank'
              const isBlankPendingCommit = hasNonBlankPending && (!record.url || record.url === 'about:blank')
              if (record.url && !isBlankPendingCommit) {
                this.emit('targetInfoChanged', { ...info, url: record.url, title: record.title })
              }
            }
            return record
          })()
          record._setupPromise = setupPromise
          if (!this.#attachingPages.has(info.targetId)) {
            this.#attachingPages.set(info.targetId, setupPromise)
          }
          try {
            await setupPromise
          } finally {
            if (record._setupPromise === setupPromise) record._setupPromise = null
            if (this.#attachingPages.get(info.targetId) === setupPromise) {
              this.#attachingPages.delete(info.targetId)
            }
          }
          return
        }
        // Page target is already attached under another session (e.g. attachPage raced ahead of
        // browser-level Target.attachedToTarget). NEVER resume a paused target before the owning
        // record's mandatory guard phase succeeds; if the guard fails or target is destroyed,
        // close and detach without sending Runtime.runIfWaitingForDebugger.
        const existing = this.#pageSessions.get(info.targetId)
        const isSameRootSession = Boolean(existing && existing.sessionId === childSessionId)
        if (existing) {
          if (waiting) existing._pausedDuplicate = true
          if (existing._guardPromise) {
            await existing._guardPromise.catch(() => {})
          }
        }
        const stillGuarded = existing
          && this.#pageSessions.get(info.targetId) === existing
          && !this.#destroyedTargets.has(info.targetId)
        if (!stillGuarded) {
          this.#markTargetDestroyed(info.targetId)
          await this.#transport.send('Target.closeTarget', { targetId: info.targetId }, {
            timeoutMs: SESSION_SETUP_WAIT_MS,
          }).catch(() => {})
          await this.#transport.send('Target.detachFromTarget', { sessionId: childSessionId }, {
            sessionId: parentSessionId ?? undefined,
            timeoutMs: SESSION_SETUP_WAIT_MS,
          }).catch(() => {})
          this.emit('targetDestroyed', { targetId: info.targetId })
          return
        }
        if (isSameRootSession) {
          if (waiting) {
            await this.#transport.send('Runtime.runIfWaitingForDebugger', {}, {
              sessionId: childSessionId,
              timeoutMs: SESSION_SETUP_WAIT_MS,
            }).catch(() => {})
          }
          return
        }
        await resumeAndDetach()
        return
      }
      if (typeof this.#onWorkerGuard === 'function'
        && (info.type === 'worker' || info.type === 'shared_worker' || info.type === 'service_worker')) {
        const ownerPageTargetId = this.#resolveOwnerPageTargetId(parentSessionId)
        this.#workerSessions.set(childSessionId, {
          targetId: info.targetId,
          parentSessionId: parentSessionId ?? null,
          ownerPageTargetId,
          type: info.type,
          url: info.url || '',
        })
        // Await nested-worker Target.setAutoAttach and the mandatory worker guard while the
        // worker stays paused. Dedicated workers fail closed on Target.setAutoAttach errors
        // (matching page/OOPIF strict auto-attach); shared_worker/service_worker only tolerate
        // explicit unsupported-method rejections on Chromium builds that do not expose
        // nested Target.setAutoAttach on those target types.
        const isUnsupportedAutoAttachErr = (err) => /wasn't found|method not found|not allowed|not implemented/i
          .test(String(err?.cdpMessage ?? err?.message ?? ''))
        const nestedAutoAttach = this.#transport.send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{}],
        }, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS })
        const nestedAutoAttachGuarded = info.type === 'worker'
          ? nestedAutoAttach
          : nestedAutoAttach.catch((err) => {
              if (!isUnsupportedAutoAttachErr(err)) throw err
            })
        let workerGuardFailed = false
        try {
          await Promise.all([
            nestedAutoAttachGuarded,
            this.#onWorkerGuard(info, childSessionId),
          ])
        } catch {
          workerGuardFailed = true
        }
        if (workerGuardFailed) {
          this.#cleanupChildSession(childSessionId)
          // Fail closed sequentially: NEVER detach concurrently with terminate/close because
          // Target.detachFromTarget unpauses a waitForDebuggerOnStart target.
          await this.#transport.send('Runtime.terminateExecution', {}, {
            sessionId: childSessionId,
            timeoutMs: SESSION_SETUP_WAIT_MS,
          }).catch(() => {})
          if (info.type === 'shared_worker' || info.type === 'service_worker') {
            if (info.targetId) {
              await this.#transport.send('Target.closeTarget', { targetId: info.targetId }, {
                timeoutMs: SESSION_SETUP_WAIT_MS,
              }).catch(() => {})
            }
          } else if (ownerPageTargetId) {
            // Dedicated workers cannot be closed independently via Target.closeTarget; close
            // the owning page target to guarantee the unguarded worker cannot resume on detach.
            this.#markTargetDestroyed(ownerPageTargetId)
            this.#cleanupTarget(ownerPageTargetId)
            await this.#transport.send('Target.closeTarget', { targetId: ownerPageTargetId }, {
              timeoutMs: SESSION_SETUP_WAIT_MS,
            }).catch(() => {})
            this.emit('targetDestroyed', { targetId: ownerPageTargetId })
          } else if (info.targetId) {
            await this.#transport.send('Target.closeTarget', { targetId: info.targetId }, {
              timeoutMs: SESSION_SETUP_WAIT_MS,
            }).catch(() => {})
          }
          await this.#transport.send('Target.detachFromTarget', { sessionId: childSessionId }, {
            sessionId: parentSessionId ?? undefined,
            timeoutMs: SESSION_SETUP_WAIT_MS,
          }).catch(() => {})
          this.emit('targetDestroyed', { targetId: info.targetId })
          return
        }
        if (waiting) {
          await this.#transport.send('Runtime.runIfWaitingForDebugger', {}, {
            sessionId: childSessionId,
            timeoutMs: SESSION_SETUP_WAIT_MS,
          }).catch(() => {})
        }
        return
      }
      await resumeAndDetach()
      return
    }

    // Register OOPIF iframe child session under its owning root page target.
    const ownerTargetId = parentSessionId ? this.#sessionToTarget.get(parentSessionId) : null
    const record = ownerTargetId ? this.#pageSessions.get(ownerTargetId) : null
    if (!record) {
      await resumeAndDetach()
      return
    }

    const childInfo = {
      sessionId: childSessionId,
      targetId: info.targetId,
      frameId: info.targetId, // In Chromium OOPIFs, iframe targetId equals its frameId
      url: info.url || '',
      title: info.title || '',
      loaderId: '',
      parentSessionId,
      provenance: 'oopif',
    }
    record.childSessions.set(childSessionId, childInfo)
    this.#sessionToTarget.set(childSessionId, ownerTargetId)
    const markFrameAsOopif = (fid) => {
      const existingFrame = fid ? record.frames.get(fid) : null
      if (existingFrame) {
        existingFrame.provenance = 'oopif'
        existingFrame.sessionId = childSessionId
      }
    }
    markFrameAsOopif(childInfo.frameId)

    // Start domain enables without awaiting them before resume, but ALWAYS await mandatory
    // #onNavigationGuard (and Target.setAutoAttach in pacOnly mode) BEFORE sending
    // Runtime.runIfWaitingForDebugger so an unguarded paused OOPIF is never resumed.
    const strictOopifAutoAttach = typeof this.#onWorkerGuard === 'function'
    const oopifAutoAttachParams = {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: [{}],
    }
    const oopifCmds = [
      this.#transport.send('Page.enable', {}, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}),
      this.#transport.send('DOM.enable', {}, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}),
      this.#transport.send('Network.enable', {}, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}),
    ]
    if (!strictOopifAutoAttach) {
      oopifCmds.push(this.#transport.send('Target.setAutoAttach', oopifAutoAttachParams, {
        sessionId: childSessionId,
        timeoutMs: SESSION_SETUP_WAIT_MS,
      }).catch(() => {}))
    }
    if (strictOopifAutoAttach || typeof this.#onNavigationGuard === 'function') {
      try {
        const oopifGuardCmds = []
        if (strictOopifAutoAttach) {
          oopifGuardCmds.push(this.#transport.send('Target.setAutoAttach', oopifAutoAttachParams, {
            sessionId: childSessionId,
            timeoutMs: SESSION_SETUP_WAIT_MS,
          }))
        }
        if (typeof this.#onNavigationGuard === 'function') {
          oopifGuardCmds.push(this.#onNavigationGuard(record, childSessionId))
        }
        await Promise.all(oopifGuardCmds)
      } catch {
        this.#cleanupChildSession(childSessionId, record)
        // Fail closed sequentially: terminate execution and close the owning page target BEFORE
        // detaching the paused OOPIF session (via parent/browser session, never childSessionId),
        // because Target.detachFromTarget unpauses waitForDebuggerOnStart targets.
        await this.#transport.send('Runtime.terminateExecution', {}, {
          sessionId: childSessionId,
          timeoutMs: SESSION_SETUP_WAIT_MS,
        }).catch(() => {})
        this.#markTargetDestroyed(ownerTargetId)
        this.#cleanupTarget(ownerTargetId)
        await this.#transport.send('Target.closeTarget', { targetId: ownerTargetId }, {
          timeoutMs: SESSION_SETUP_WAIT_MS,
        }).catch(() => {})
        await this.#transport.send('Target.detachFromTarget', { sessionId: childSessionId }, {
          sessionId: parentSessionId ?? undefined,
          timeoutMs: SESSION_SETUP_WAIT_MS,
        }).catch(() => {})
        this.emit('targetDestroyed', { targetId: ownerTargetId })
        return
      }
    }
    if (waiting) {
      oopifCmds.push(this.#transport.send('Runtime.runIfWaitingForDebugger', {}, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}))
    }
    await Promise.all(oopifCmds)
    const tree = await this.#transport.send('Page.getFrameTree', {}, { sessionId: childSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => null)
    const oopifFrame = tree?.frameTree?.frame
    if (oopifFrame?.id) {
      childInfo.frameId = oopifFrame.id
      childInfo.loaderId = oopifFrame.loaderId ?? ''
      markFrameAsOopif(oopifFrame.id)
    }
    this.emit('oopifAttached', { targetId: ownerTargetId, child: childInfo })
  }
}
