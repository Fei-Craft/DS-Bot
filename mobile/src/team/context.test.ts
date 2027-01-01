import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import {
  PENDING_ABORT_RETRY_BASE_MS,
  abortHostStagedAttachment,
  clearAllDraftAttachments,
  clearPendingHostAborts,
  draftAttachmentsOf,
  enqueueDraftAttachments,
  hostOutboxAttachmentCount,
  hostTeardownGeneration,
  onClearAllDraftAttachments,
  pendingHostAbortCount,
  subscribeDraftAttachments,
  takeDraftAttachments,
} from '../screens/chat/draft-attachments.ts'
import {
  clearAllChatDrafts,
  draftsForChat,
  hasChatDrafts,
  subscribeChatDrafts,
} from '../screens/chat/draft-state.ts'
import { clearAllDraftText, draftTextOf, keepDraftText } from '../screens/chat/draft-text.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'
import type { TeamLinkHooks } from './link.ts'
import type { PickedAttachment } from './upload.ts'

interface HookSlot {
  type: 'ref' | 'memo' | 'effect'
  value?: unknown
  deps?: unknown[]
  cleanup?: (() => void) | void
  fn?: () => (() => void) | void
}

interface RenderRuntime {
  slots: HookSlot[]
  index: number
  pendingEffects: { slot: HookSlot; fn: () => (() => void) | void }[]
  cloudSession: { issuer?: string; token?: string; user?: { id: string } | null } | null
  dshSession: { serverUrl?: string; account?: string | null } | null
  dshSessions?: Record<string, { serverUrl?: string; account?: string | null } | null>
  cloudAuthListeners: Set<() => void>
  dshAuthListeners: Set<() => void>
  storage: Map<string, string>
  getItemOverride?: (key: string) => Promise<string | null>
  useRef: (initial: unknown) => { current: unknown }
  useMemo: (fn: () => unknown, deps?: unknown[]) => unknown
  useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => void
  createContext: (def: unknown) => { Provider: (props: unknown) => unknown }
  useContext: (ctx: unknown) => unknown
  useTeamLink: (computer: { hostDeviceId: string; name: string }, identity: PhoneIdentity, hooks?: TeamLinkHooks) => {
    team: null
    online: boolean
    linked: boolean
    error: null
    authError: null
    call: (endpoint: string, payload?: unknown) => Promise<unknown>
    callBinary: undefined
    supportsBinary: boolean
    refresh: () => void
    hello: null
    onFeed: () => () => void
  }
}

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true
  if (prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

function createRuntime(useTeamLinkImpl: RenderRuntime['useTeamLink']): RenderRuntime {
  const runtime: RenderRuntime = {
    slots: [],
    index: 0,
    pendingEffects: [],
    cloudSession: { token: 'ok' },
    dshSession: null,
    cloudAuthListeners: new Set(),
    dshAuthListeners: new Set(),
    storage: new Map(),
    useRef(initial) {
      const idx = runtime.index++
      if (runtime.slots[idx] === undefined) {
        runtime.slots[idx] = { type: 'ref', value: { current: initial } }
      }
      return runtime.slots[idx].value as { current: unknown }
    },
    useMemo(fn, deps) {
      const idx = runtime.index++
      const slot = runtime.slots[idx]
      if (slot === undefined || depsChanged(slot.deps, deps)) {
        const value = fn()
        runtime.slots[idx] = { type: 'memo', value, deps }
        return value
      }
      return slot.value
    },
    useEffect(fn, deps) {
      const idx = runtime.index++
      const slot = runtime.slots[idx]
      if (slot === undefined) {
        const nextSlot: HookSlot = { type: 'effect', deps, fn }
        runtime.slots[idx] = nextSlot
        runtime.pendingEffects.push({ slot: nextSlot, fn })
      } else if (depsChanged(slot.deps, deps)) {
        slot.deps = deps
        slot.fn = fn
        runtime.pendingEffects.push({ slot, fn })
      }
    },
    createContext() {
      return { Provider: () => null }
    },
    useContext() {
      return null
    },
    useTeamLink: useTeamLinkImpl,
  }
  return runtime
}

function commitEffects(runtime: RenderRuntime): void {
  const pending = runtime.pendingEffects.splice(0)
  for (const item of pending) {
    item.slot.cleanup?.()
    item.slot.cleanup = undefined
  }
  for (const item of pending) {
    item.slot.cleanup = item.fn()
  }
}

function unmountRuntime(runtime: RenderRuntime): void {
  for (const slot of runtime.slots) {
    if (slot.type === 'effect') {
      slot.cleanup?.()
      slot.cleanup = undefined
    }
  }
}

function makeItem(id: string): PickedAttachment & { cleaned: boolean } {
  const item: PickedAttachment & { cleaned: boolean } = {
    id,
    kind: 'file',
    name: `${id}.txt`,
    mediaType: 'text/plain',
    size: 512,
    readSlice: async () => new Uint8Array([1, 2, 3]),
    cleaned: false,
    cleanup() {
      item.cleaned = true
    },
  }
  return item
}

let hooks: ReturnType<typeof registerHooks> | undefined
let TeamProviderFn: (props: {
  computer: SavedComputer
  identity: PhoneIdentity
  children: unknown
}) => unknown
let resetCloudAccountTrackingFn: () => void

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const mocked = new Set([
        'react',
        'react/jsx-runtime',
        'react-native',
        '../store.ts',
        '../storage',
        './link.ts',
        './cloud-auth.ts',
        './dsh-auth.ts',
        './notice-cursor-store.ts',
        './notification-bridge.ts',
        './notifications.ts',
        './notifications-native',
        './demo.ts',
      ])
      if (mocked.has(specifier)) {
        return { url: `mock:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:react') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const createContext = (...args) => globalThis.__teamCtxTest.createContext(...args)
            export const useContext = (...args) => globalThis.__teamCtxTest.useContext(...args)
            export const useEffect = (...args) => globalThis.__teamCtxTest.useEffect(...args)
            export const useMemo = (...args) => globalThis.__teamCtxTest.useMemo(...args)
            export const useRef = (...args) => globalThis.__teamCtxTest.useRef(...args)
            export const useCallback = (fn) => fn
            export const useState = (init) => [typeof init === 'function' ? init() : init, () => {}]
            export const useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot()
          `,
        }
      }
      if (url === 'mock:react/jsx-runtime') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const jsx = () => null; export const jsxs = () => null; export const Fragment = Symbol('Fragment')`,
        }
      }
      if (url === 'mock:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const Platform = { OS: 'ios' }`,
        }
      }
      if (url === 'mock:../store.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const listComputers = async () => ({ computers: [] })
            export const onPrefsChange = () => () => {}
            export const readPrefs = async () => ({})
          `,
        }
      }
      if (url === 'mock:../storage') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 0
            export const getItemAsync = async (key) => (
              globalThis.__teamCtxTest.getItemOverride
                ? globalThis.__teamCtxTest.getItemOverride(key)
                : (globalThis.__teamCtxTest.storage.get(key) ?? null)
            )
            export const setItemAsync = async (key, value) => { globalThis.__teamCtxTest.storage.set(key, value) }
            export const deleteItemAsync = async (key) => { globalThis.__teamCtxTest.storage.delete(key) }
          `,
        }
      }
      if (url === 'mock:./link.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const offline = () => Object.assign(new Error('offline'), { code: 'link/offline' })
            export const useTeamLink = (computer, identity, hooks) => globalThis.__teamCtxTest.useTeamLink(computer, identity, hooks)
          `,
        }
      }
      if (url === 'mock:./cloud-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const loadCloudSession = async () => globalThis.__teamCtxTest.cloudSession
            export const onCloudAuthChange = (fn) => {
              globalThis.__teamCtxTest.cloudAuthListeners.add(fn)
              return () => { globalThis.__teamCtxTest.cloudAuthListeners.delete(fn) }
            }
          `,
        }
      }
      if (url === 'mock:./dsh-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const DEFAULT_DSH_SERVER = 'https://dsh.r2049.cn'
            export const normalizeDshServerUrl = (server) => (typeof server === 'string' ? server.trim().replace(/\\/+$/, '').toLowerCase() : '')
            export const isDshComputer = (computer) => {
              if (!computer) return false
              if (computer.protocol === 'dsh-remote') return true
              return typeof computer.server === 'string' && /^https?:\\/\\//i.test(computer.server.trim())
            }
            export const loadDshSession = async (server) => {
              const map = globalThis.__teamCtxTest.dshSessions
              if (map) {
                const key = normalizeDshServerUrl(server ?? DEFAULT_DSH_SERVER)
                return map[key] ?? null
              }
              return globalThis.__teamCtxTest.dshSession ?? null
            }
            export const onDshAuthChange = (fn) => {
              globalThis.__teamCtxTest.dshAuthListeners.add(fn)
              return () => { globalThis.__teamCtxTest.dshAuthListeners.delete(fn) }
            }
          `,
        }
      }
      if (url === 'mock:./notice-cursor-store.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const loadNoticeCursor = async () => null
            export const saveNoticeCursor = async () => {}
          `,
        }
      }
      if (url === 'mock:./notification-bridge.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const registerHostPushEndpoint = async () => {}
            export const setForegroundLinkDialing = () => {}
            export const setForegroundLinkOnline = () => {}
            export const syncBackgroundConnectionSubtitle = async () => {}
            export const syncPushEndpointWithHost = async () => {}
            export const unregisterHostPushEndpoint = async () => {}
          `,
        }
      }
      if (url === 'mock:./notifications.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const readNotifyPrefsFromRecord = () => ({ enabled: false, bgMode: 'off' })`,
        }
      }
      if (url === 'mock:./notifications-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const onUnifiedPushEvent = () => () => {}`,
        }
      }
      if (url === 'mock:./demo.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const DEMO_HELLO = {}; export const useDemoLink = () => ({ team: null, call: async () => ({}) })`,
        }
      }
      if (url.endsWith('.tsx')) {
        const raw = readFileSync(fileURLToPath(url), 'utf8')
        const transpiled = ts.transpileModule(raw, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ESNext,
            jsx: ts.JsxEmit.ReactJSX,
          },
        })
        return {
          format: 'module',
          shortCircuit: true,
          source: transpiled.outputText,
        }
      }
      return nextLoad(url, context)
    },
  })

  // Seed minimal runtime so module top-level `createContext` succeeds.
  ;(globalThis as Record<string, unknown>).__teamCtxTest = createRuntime(() => {
    throw new Error('unexpected useTeamLink during import')
  })
  const mod = await import('./context.tsx')
  TeamProviderFn = mod.TeamProvider as typeof TeamProviderFn
  resetCloudAccountTrackingFn = mod.resetCloudAccountTrackingForTests
  resetCloudAccountTrackingFn()
})

after(() => {
  hooks?.deregister()
  delete (globalThis as Record<string, unknown>).__teamCtxTest
})

interface MockRpcClient {
  hostId: string
  closed: boolean
  pending: Set<(err: Error) => void>
  rawCall: (endpoint: string, payload?: unknown) => Promise<unknown>
  close: () => void
}

test('TeamProvider flushes async stage-upload-abort before RpcClient.close() on host switch, unmount, and cloud-auth sign-out', async () => {
  await clearAllDraftAttachments()
  clearAllChatDrafts()

  const events: string[] = []
  const resolvers: (() => void)[] = []
  const closingClients = new WeakSet<MockRpcClient>()
  let activeClient: MockRpcClient | undefined

  const makeClient = (hostId: string): MockRpcClient => {
    const client: MockRpcClient = {
      hostId,
      closed: false,
      pending: new Set(),
      rawCall: (endpoint: string, payload?: unknown) => {
        if (client.closed) {
          events.push(`rejected-closed:${hostId}:${endpoint}`)
          return Promise.reject(Object.assign(new Error('CLIENT_CLOSED'), { code: 'CLIENT_CLOSED' }))
        }
        events.push(`rpc-start:${hostId}:${endpoint}:${JSON.stringify(payload)}`)
        return new Promise((resolve, reject) => {
          const onCloseReject = (err: Error) => {
            client.pending.delete(onCloseReject)
            events.push(`rpc-rejected:${hostId}:${endpoint}`)
            reject(err)
          }
          client.pending.add(onCloseReject)
          resolvers.push(() => {
            if (!client.pending.has(onCloseReject)) return
            client.pending.delete(onCloseReject)
            events.push(`rpc-done:${hostId}:${endpoint}`)
            resolve({})
          })
        })
      },
      close() {
        if (client.closed) return
        client.closed = true
        events.push(`close:${hostId}`)
        // Mirror link/src/rpc-client.ts: close() synchronously rejects every pending RPC.
        for (const rejectPending of [...client.pending]) {
          rejectPending(Object.assign(new Error('CLIENT_CLOSED'), { code: 'CLIENT_CLOSED' }))
        }
      },
    }
    return client
  }

  const closeGracefully = (
    client: MockRpcClient,
    hooks: TeamLinkHooks | undefined,
    reason: 'host-switch' | 'unmount' | 'cloud-auth',
  ) => {
    if (closingClients.has(client)) return
    closingClients.add(client)
    const pending = hooks?.onBeforeClose?.(client.hostId, client.rawCall, reason)
    if (pending && typeof (pending as Promise<void>).then === 'function') {
      void Promise.resolve(pending).catch(() => {}).finally(() => client.close())
    } else {
      client.close()
    }
  }

  const flushResolvers = async () => {
    while (resolvers.length > 0) {
      const next = resolvers.shift()!
      next()
    }
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }

  let hostRef = 'host-a'
  const runtime = createRuntime((computer, _identity, linkHooks) => {
    // Mirror link.ts: on host switch during render, ONLY update hostRef and detach
    // clientRef — never invoke onBeforeClose synchronously during render.
    const switched = hostRef !== computer.hostDeviceId
    if (switched) {
      hostRef = computer.hostDeviceId
    }
    const boundHostId = computer.hostDeviceId
    const call = async (endpoint: string, payload?: unknown) => {
      if (activeClient === undefined || activeClient.hostId !== boundHostId || activeClient.closed) {
        events.push(`offline:${boundHostId}:${endpoint}`)
        throw Object.assign(new Error('offline'), { code: 'link/offline' })
      }
      return activeClient.rawCall(endpoint, payload)
    }

    // Mirror useTeamLink's effect: create client, single serialized cloud-auth teardown,
    // and post-commit host-switch / unmount teardown in cleanup.
    runtime.useEffect(() => {
      const boundClient = makeClient(boundHostId)
      activeClient = boundClient
      const offCloud = linkHooks?.subscribeCloudAuth?.(() => {
        if (activeClient === boundClient) {
          activeClient = undefined
          closeGracefully(boundClient, linkHooks, 'cloud-auth')
        } else {
          void linkHooks?.onBeforeClose?.(boundHostId, undefined, 'cloud-auth')
        }
      })
      return () => {
        offCloud?.()
        if (activeClient === boundClient) {
          activeClient = undefined
          const reason = hostRef !== boundHostId ? 'host-switch' : 'unmount'
          closeGracefully(boundClient, linkHooks, reason)
        }
      }
    }, [computer.hostDeviceId])

    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call,
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })

  ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const hostA = { server: 'wss://relay.dsbot.app/v1/link', hostDeviceId: 'host-a', hostKey: 'k-a', name: 'Mac A' }
  const hostB = { server: 'wss://relay.dsbot.app/v1/link', hostDeviceId: 'host-b', hostKey: 'k-b', name: 'Mac B' }

  const render = (computer: typeof hostA, onAfterRenderBeforeCommit?: () => void) => {
    runtime.index = 0
    TeamProviderFn({ computer, identity, children: null })
    onAfterRenderBeforeCommit?.()
    commitEffects(runtime)
  }

  // 1. Host switch: stage both a draft attachment and an inflightOutbox attachment on host A,
  //    plus a previously queued pendingHostAbort for host A.
  runtime.cloudSession = { token: 'ok', user: { id: 'user-1' } }
  render(hostA)
  assert.equal(runtime.cloudAuthListeners.size, 1, 'TeamProvider must register only one serialized cloud-auth listener')
  const chatA = 'host-a:bot:chief'
  const chatAOutbox = 'host-a:bot:coder'
  const fileA = makeItem('a-1')
  const outboxFileA = makeItem('a-out-1')
  enqueueDraftAttachments(chatA, [fileA], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-a-1', kind: 'file', size: 512 }),
  })
  enqueueDraftAttachments(chatAOutbox, [outboxFileA], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-a-out-1', kind: 'file', size: 512 }),
  })
  draftsForChat(chatA).set('question:s1:q1/custom', 'draft A')
  await abortHostStagedAttachment('host-a', { id: 'queued-a-pending' })
  assert.equal(pendingHostAbortCount('host-a'), 1)
  await new Promise<void>(resolve => setTimeout(resolve, 10))
  takeDraftAttachments(chatAOutbox)
  assert.equal(draftAttachmentsOf(chatA)[0]?.stagedId, 'staged-a-1')
  assert.equal(hostOutboxAttachmentCount('host-a'), 1)

  // Switch computer prop from host A to host B and verify NO store notifications or RPCs fire during render.
  let notifiedDuringRender = 0
  let inRender = true
  const unsubDrafts = subscribeChatDrafts(() => { if (inRender) notifiedDuringRender += 1 })
  const unsubAtts = subscribeDraftAttachments(chatA, () => { if (inRender) notifiedDuringRender += 1 })
  try {
    render(hostB, () => {
      inRender = false
      assert.equal(notifiedDuringRender, 0, 'host switch must not trigger store notifications during render')
      assert.equal(events.length, 0, 'host switch must not dispatch abort RPCs during render')
    })
  } finally {
    unsubDrafts()
    unsubAtts()
  }

  // Before the async abort RPCs resolve, host A's RpcClient MUST still be open (no close yet).
  assert.equal(events.includes('close:host-a'), false, 'close:host-a must wait for async abort RPCs')
  assert.equal(events.some(e => e.includes('staged-a-1')), true)
  assert.equal(events.some(e => e.includes('staged-a-out-1')), true)
  assert.equal(draftAttachmentsOf(chatA).length, 0)
  assert.equal(hostOutboxAttachmentCount('host-a'), 0)
  assert.equal(fileA.cleaned, true)
  assert.equal(outboxFileA.cleaned, false, 'in-flight outbox local file stays intact on host switch so failed bubble can retry')
  assert.equal(hasChatDrafts(chatA), false)

  // Complete the async abort RPCs; flushPendingHostAborts runs before close:host-a.
  await flushResolvers()
  await flushResolvers()
  assert.equal(events.some(e => e.includes('queued-a-pending')), true, 'onBeforeClose must flush pendingHostAborts before close()')
  assert.equal(pendingHostAbortCount('host-a'), 0)
  const doneAIdx = events.lastIndexOf('rpc-done:host-a:stage-upload-abort')
  const closeAIdx = events.indexOf('close:host-a')
  assert.ok(doneAIdx >= 0, `expected rpc-done on host-a, got: ${JSON.stringify(events)}`)
  assert.ok(closeAIdx > doneAIdx, `expected close:host-a (${closeAIdx}) after rpc-done (${doneAIdx})`)
  assert.equal(events.some(e => e.startsWith('rpc-rejected:') || e.startsWith('rejected-closed:')), false)

  // 2. Passive cloud-auth expiry on host B: stage both a draft and an in-flight outbox attachment
  //    on host B plus unrelated drafts on host C (e.g. a LAN host). Set cloudSession = null and fire
  //    listeners. Must flush stage-upload-abort on host B before close while preserving unrelated
  //    host C's drafts/text/attachments and outbox local files.
  events.length = 0
  runtime.cloudSession = { user: { id: 'user-1' } }
  const chatB = 'host-b:bot:chief'
  const chatBOutbox = 'host-b:bot:outbox'
  const chatC = 'host-c:bot:lan'
  const fileB = makeItem('b-1')
  const outboxFileB = makeItem('b-out-1')
  const fileC = makeItem('c-lan-1')
  enqueueDraftAttachments(chatB, [fileB], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-b-1', kind: 'file', size: 512 }),
  })
  enqueueDraftAttachments(chatBOutbox, [outboxFileB], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-b-out-1', kind: 'file', size: 512 }),
  })
  enqueueDraftAttachments(chatC, [fileC], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-c-1', kind: 'file', size: 512 }),
  })
  draftsForChat(chatB).set('question:s2:q2/custom', 'draft B')
  keepDraftText(chatB, 'unsent text B')
  draftsForChat(chatC).set('question:s3:q3/custom', 'draft C')
  keepDraftText(chatC, 'unsent text C')
  await new Promise<void>(resolve => setTimeout(resolve, 10))
  takeDraftAttachments(chatBOutbox)
  assert.equal(draftAttachmentsOf(chatB)[0]?.stagedId, 'staged-b-1')
  assert.equal(hostOutboxAttachmentCount('host-b'), 1)
  assert.equal(draftAttachmentsOf(chatC)[0]?.stagedId, 'staged-c-1')

  let clearOutboxFired = 0
  const unsubClearOutbox = onClearAllDraftAttachments(() => {
    clearOutboxFired += 1
    outboxFileB.cleanup?.()
  })
  const genBeforeAuthExpiry = hostTeardownGeneration('host-b')
  try {
    events.length = 0
    runtime.cloudSession = null
    for (const listener of [...runtime.cloudAuthListeners]) listener()
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    assert.equal(events.includes('close:host-b'), false, 'auth-expiry close:host-b must wait for async abort RPC')
    assert.equal(events.some(e => e.includes('staged-b-1')), true)
    assert.equal(events.some(e => e.includes('staged-b-out-1')), true)
    await flushResolvers()
    await flushResolvers()

    const doneBAuthIdx = events.lastIndexOf('rpc-done:host-b:stage-upload-abort')
    const closeBAuthIdx = events.indexOf('close:host-b')
    assert.ok(doneBAuthIdx >= 0, `expected rpc-done on host-b auth expiry, got: ${JSON.stringify(events)}`)
    assert.ok(closeBAuthIdx > doneBAuthIdx, `expected close:host-b (${closeBAuthIdx}) after rpc-done (${doneBAuthIdx})`)
    assert.equal(events.some(e => e.startsWith('rpc-rejected:') || e.startsWith('rejected-closed:')), false)
    assert.equal(hostTeardownGeneration('host-b'), genBeforeAuthExpiry, 'passive cloud-auth expiry must not bump hostTeardownGeneration')
    assert.equal(draftAttachmentsOf(chatB).length, 1, 'passive cloud-auth expiry must keep draft attachment entry on active relay host')
    assert.equal(draftAttachmentsOf(chatB)[0]?.status, 'error')
    assert.equal(draftAttachmentsOf(chatB)[0]?.stagedId, undefined)
    assert.equal(hostOutboxAttachmentCount('host-b'), 0, 'passive cloud-auth expiry must release inflightOutbox quota after aborting remote staged entry')
    assert.equal(fileB.cleaned, false, 'passive cloud-auth expiry must preserve local cached file for draft attachment')
    assert.equal(outboxFileB.cleaned, false, 'passive cloud-auth expiry must preserve outbox local file for retry')
    assert.equal(clearOutboxFired, 0, 'passive cloud-auth expiry must not clear Chat.tsx outbox rows')
    assert.equal(hasChatDrafts(chatC), true, 'passive cloud-auth expiry must preserve unrelated host card drafts')
    assert.equal(draftTextOf(chatC), 'unsent text C', 'passive cloud-auth expiry must preserve unrelated host text drafts')
    assert.equal(draftAttachmentsOf(chatC).length, 1, 'passive cloud-auth expiry must preserve unrelated host draft attachments')
    assert.equal(fileC.cleaned, false)

    // Signing back in as a DIFFERENT cloud account wipes all hosts' drafts, text, attachments, AND outbox.
    runtime.cloudSession = { user: { id: 'user-2' } }
    for (const listener of [...runtime.cloudAuthListeners]) listener()
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    await flushResolvers()
    assert.equal(clearOutboxFired, 1, 'cloud account switch must clear Chat.tsx outbox rows')
    assert.equal(hasChatDrafts(chatB), false)
    assert.equal(hasChatDrafts(chatC), false)
    assert.equal(draftTextOf(chatB), '')
    assert.equal(draftTextOf(chatC), '')
    assert.equal(draftAttachmentsOf(chatB).length, 0)
    assert.equal(hostOutboxAttachmentCount('host-b'), 0)
    assert.equal(fileB.cleaned, true)
    assert.equal(outboxFileB.cleaned, true)
    assert.equal(draftAttachmentsOf(chatC).length, 0)
    assert.equal(fileC.cleaned, true)
  } finally {
    unsubClearOutbox()
  }

  // 3. Re-mount on host A and verify unmount flushes async stage-upload-abort before close.
  events.length = 0
  runtime.cloudSession = { token: 'ok' }
  render(hostA)
  const fileUnmount = makeItem('a-unmount')
  enqueueDraftAttachments(chatA, [fileUnmount], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-a-unmount', kind: 'file', size: 512 }),
  })
  await new Promise<void>(resolve => setTimeout(resolve, 10))
  unmountRuntime(runtime)
  assert.equal(events.includes('close:host-a'), false, 'unmount close:host-a must wait for async abort RPC')
  assert.equal(events.some(e => e.includes('staged-a-unmount')), true)
  await flushResolvers()
  await flushResolvers()
  const doneUnmountIdx = events.lastIndexOf('rpc-done:host-a:stage-upload-abort')
  const closeUnmountIdx = events.indexOf('close:host-a')
  assert.ok(doneUnmountIdx >= 0, `expected rpc-done on unmount, got: ${JSON.stringify(events)}`)
  assert.ok(closeUnmountIdx > doneUnmountIdx, `expected close:host-a (${closeUnmountIdx}) after rpc-done (${doneUnmountIdx})`)
  assert.equal(events.some(e => e.startsWith('rpc-rejected:') || e.startsWith('rejected-closed:')), false)
  assert.equal(fileUnmount.cleaned, true)

  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()
})

test('TeamProvider onBeforeClose skips clearing drafts and staged attachments on same-host reconnect', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const hostA = { server: 's', hostDeviceId: 'host-a', hostKey: 'k-a', name: 'Mac A' }
  const chatA = 'host-a:bot:b1'
  let latestHooks: TeamLinkHooks | undefined
  const abortCalls: unknown[] = []

  const runtime = createRuntime((_computer, _identity, hooks) => {
    latestHooks = hooks
    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call: async () => ({}),
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })
  ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
  runtime.index = 0
  TeamProviderFn({ computer: hostA, identity, children: null })
  commitEffects(runtime)
  const drafts = draftsForChat(chatA)
  drafts.set('question:s1:q1/custom', 'keep me across reconnect')
  keepDraftText(chatA, 'draft text')
  const file = makeItem('a-reconnect')
  enqueueDraftAttachments(chatA, [file], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-reconnect', kind: 'file', size: 512 }),
  })
  await new Promise<void>(resolve => setTimeout(resolve, 10))

  await latestHooks?.onBeforeClose?.('host-a', async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') abortCalls.push(payload)
    return {}
  }, 'reconnect')

  assert.equal(abortCalls.length, 0, 'same-host reconnect must not abort staged attachments')
  assert.equal(draftAttachmentsOf(chatA).length, 1, 'same-host reconnect must keep draft attachments')
  assert.equal(file.cleaned, false, 'same-host reconnect must not delete local cached file')
  assert.equal(hasChatDrafts(chatA), true, 'same-host reconnect must keep card drafts')
  assert.equal(drafts.get('question:s1:q1/custom'), 'keep me across reconnect')
  assert.equal(draftTextOf(chatA), 'draft text', 'same-host reconnect must keep text drafts')

  unmountRuntime(runtime)
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()
})

test('TeamProvider onConnected retries failed stage-upload-abort with backoff and onDisconnected cancels retry timer', async (t) => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const hostA = { server: 's', hostDeviceId: 'host-a', hostKey: 'k-a', name: 'Mac A' }
  let latestHooks: TeamLinkHooks | undefined

  const runtime = createRuntime((_computer, _identity, hooks) => {
    latestHooks = hooks
    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call: async () => ({}),
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })
  ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
  runtime.index = 0
  TeamProviderFn({ computer: hostA, identity, children: null })
  commitEffects(runtime)

  let failAbort = true
  let abortAttempts = 0
  const rawCall = async (endpoint: string) => {
    if (endpoint === 'stage-upload-abort') {
      abortAttempts += 1
      if (failAbort) throw new Error('transient error')
    }
    return {}
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  latestHooks?.onConnected?.({ api: 1, capabilities: [], boot: 'b1', seq: 1 }, rawCall)

  // A transient abort failure on the live connection queues into pendingHostAborts.
  await abortHostStagedAttachment('host-a', { id: 'staged-live-1' }, rawCall)
  assert.equal(pendingHostAbortCount('host-a'), 1)
  assert.equal(abortAttempts, 1)

  // After base backoff, the live-link retry flushes it automatically.
  failAbort = false
  t.mock.timers.tick(PENDING_ABORT_RETRY_BASE_MS)
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(abortAttempts, 2)
  assert.equal(pendingHostAbortCount('host-a'), 0)

  // A subsequent transient failure whose link then disconnects must NOT retry while offline.
  failAbort = true
  await abortHostStagedAttachment('host-a', { id: 'staged-live-2' }, rawCall)
  assert.equal(pendingHostAbortCount('host-a'), 1)
  const attemptsBeforeDisconnect = abortAttempts
  latestHooks?.onDisconnected?.()
  t.mock.timers.tick(PENDING_ABORT_RETRY_BASE_MS * 4)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(abortAttempts, attemptsBeforeDisconnect, 'disconnected link must not run background abort retries')

  t.mock.timers.reset()
  unmountRuntime(runtime)
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()
})

test('TeamProvider cloud account identity: persists issuer+userId, preserves same-account re-login, and conservatively wipes on unknown/expired or different-issuer login', async () => {
  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const hostA = { server: 's', hostDeviceId: 'host-a', hostKey: 'k-a', name: 'Mac A' }
  const chatLan = 'host-lan:bot:b1'

  const seedLanDrafts = () => {
    draftsForChat(chatLan).set('question:s1:q1/custom', 'lan draft')
    keepDraftText(chatLan, 'lan text')
  }

  const mountWithSession = (
    session: { issuer?: string; user?: { id: string } | null } | null,
    storage = new Map<string, string>(),
  ) => {
    let latestHooks: TeamLinkHooks | undefined
    const runtime = createRuntime((_computer, _identity, h) => {
      latestHooks = h
      return {
        team: null,
        online: true,
        linked: true,
        error: null,
        authError: null,
        call: async () => ({}),
        callBinary: undefined,
        supportsBinary: false,
        refresh: () => {},
        hello: null,
        onFeed: () => () => {},
      }
    })
    runtime.cloudSession = session
    runtime.storage = storage
    ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
    runtime.index = 0
    TeamProviderFn({ computer: hostA, identity, children: null })
    commitEffects(runtime)
    return { runtime, getHooks: () => latestHooks }
  }

  // Case 1: Same issuer + userId re-login after passive expiry preserves unrelated LAN drafts & outbox.
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearAllChatDrafts()
  clearAllDraftText()
  {
    const sharedStorage = new Map<string, string>()
    const { runtime, getHooks } = mountWithSession({ issuer: 'https://auth.a.example', user: { id: 'u1' } }, sharedStorage)
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    assert.equal(sharedStorage.get('dsbot.lastCloudAccount'), 'https://auth.a.example|u1')
    seedLanDrafts()
    let clearOutbox = 0
    const unsub = onClearAllDraftAttachments(() => { clearOutbox += 1 })
    try {
      // Passive expiry
      runtime.cloudSession = null
      await getHooks()?.onBeforeClose?.('host-a', undefined, 'cloud-auth')
      assert.equal(clearOutbox, 0)
      assert.equal(draftTextOf(chatLan), 'lan text')
      assert.equal(sharedStorage.get('dsbot.lastCloudAccount'), 'https://auth.a.example|u1', 'passive expiry must retain persisted account key')

      // Re-login with SAME issuer + userId (even after in-memory reset, simulating hydration from storage)
      resetCloudAccountTrackingFn()
      runtime.cloudSession = { issuer: 'https://auth.a.example/', user: { id: 'u1' } }
      await getHooks()?.onBeforeClose?.('host-a', undefined, 'cloud-auth')
      assert.equal(clearOutbox, 0, 'same account re-login must preserve outbox')
      assert.equal(draftTextOf(chatLan), 'lan text', 'same account re-login must preserve unrelated LAN text drafts')
      assert.equal(hasChatDrafts(chatLan), true, 'same account re-login must preserve unrelated LAN card drafts')

      // Login with SAME userId on a DIFFERENT issuer must wipe all drafts & outbox.
      runtime.cloudSession = { issuer: 'https://auth.b.example', user: { id: 'u1' } }
      await getHooks()?.onBeforeClose?.('host-a', undefined, 'cloud-auth')
      assert.equal(clearOutbox, 1, 'different issuer must wipe outbox')
      assert.equal(draftTextOf(chatLan), '')
      assert.equal(hasChatDrafts(chatLan), false)
    } finally {
      unsub()
      unmountRuntime(runtime)
    }
  }

  // Case 2: Old session with user: null (missing user.id) -> signing into another account conservatively wipes.
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearAllChatDrafts()
  clearAllDraftText()
  {
    const { runtime, getHooks } = mountWithSession({ issuer: 'https://auth.a.example', user: null })
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    seedLanDrafts()
    let clearOutbox = 0
    const unsub = onClearAllDraftAttachments(() => { clearOutbox += 1 })
    try {
      runtime.cloudSession = { issuer: 'https://auth.a.example', user: { id: 'u2' } }
      await getHooks()?.onBeforeClose?.('host-a', undefined, 'cloud-auth')
      assert.equal(clearOutbox, 1, 'login after unidentified (user: null) session must conservatively wipe outbox')
      assert.equal(draftTextOf(chatLan), '')
      assert.equal(hasChatDrafts(chatLan), false)
    } finally {
      unsub()
      unmountRuntime(runtime)
    }
  }

  // Case 3: Mount loadCloudSession races with 401 passive expiry (storage empty, session already null) -> next login conservatively wipes.
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearAllChatDrafts()
  clearAllDraftText()
  {
    const { runtime, getHooks } = mountWithSession(null)
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    seedLanDrafts()
    let clearOutbox = 0
    const unsub = onClearAllDraftAttachments(() => { clearOutbox += 1 })
    try {
      // 401 passive expiry arrives before any account id was ever observed
      await getHooks()?.onBeforeClose?.('host-a', undefined, 'cloud-auth')
      assert.equal(clearOutbox, 0)
      // Subsequent login as any cloud account must conservatively wipe because prior identity is unknown
      runtime.cloudSession = { issuer: 'https://auth.a.example', user: { id: 'u2' } }
      await getHooks()?.onBeforeClose?.('host-a', undefined, 'cloud-auth')
      assert.equal(clearOutbox, 1, 'login after passive expiry with unknown prior identity must conservatively wipe outbox')
      assert.equal(draftTextOf(chatLan), '')
      assert.equal(hasChatDrafts(chatLan), false)
    } finally {
      unsub()
      unmountRuntime(runtime)
    }
  }

  // Case 4: Switching from a known account to a new session with user: null conservatively wipes.
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearAllChatDrafts()
  clearAllDraftText()
  {
    const { runtime, getHooks } = mountWithSession({ issuer: 'https://auth.a.example', user: { id: 'u1' } })
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    seedLanDrafts()
    let clearOutbox = 0
    const unsub = onClearAllDraftAttachments(() => { clearOutbox += 1 })
    try {
      runtime.cloudSession = { issuer: 'https://auth.a.example', user: null }
      await getHooks()?.onBeforeClose?.('host-a', undefined, 'cloud-auth')
      assert.equal(clearOutbox, 1, 'switching to an unidentified session must conservatively wipe outbox')
      assert.equal(draftTextOf(chatLan), '')
      assert.equal(hasChatDrafts(chatLan), false)
    } finally {
      unsub()
      unmountRuntime(runtime)
    }
  }

  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()
})

test('TeamProvider passive cloud-auth expiry leaves direct LAN host draft attachments and outbox untouched', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const lanHost = { server: 'ws://192.168.1.50:9877', hostDeviceId: 'host-lan', hostKey: 'k-lan', name: 'Studio LAN' }
  const chatLan = 'host-lan:bot:chief'
  const chatLanOutbox = 'host-lan:bot:coder'
  let latestHooks: TeamLinkHooks | undefined

  const runtime = createRuntime((_computer, _identity, h) => {
    latestHooks = h
    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call: async () => ({}),
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })
  runtime.cloudSession = { issuer: 'https://auth.a.example', user: { id: 'u1' } }
  ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
  runtime.index = 0
  TeamProviderFn({ computer: lanHost, identity, children: null })
  commitEffects(runtime)
  await new Promise<void>(resolve => setTimeout(resolve, 10))

  const lanFile = makeItem('lan-1')
  const lanOutboxFile = makeItem('lan-out-1')
  enqueueDraftAttachments(chatLan, [lanFile], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-lan-1', kind: 'file', size: 512 }),
  })
  enqueueDraftAttachments(chatLanOutbox, [lanOutboxFile], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-lan-out-1', kind: 'file', size: 512 }),
  })
  draftsForChat(chatLan).set('question:s1:q1/custom', 'lan card draft')
  keepDraftText(chatLan, 'lan text draft')
  await new Promise<void>(resolve => setTimeout(resolve, 10))
  takeDraftAttachments(chatLanOutbox)

  const abortCalls: unknown[] = []
  const genBefore = hostTeardownGeneration('host-lan')
  runtime.cloudSession = null
  await latestHooks?.onBeforeClose?.('host-lan', async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') abortCalls.push(payload)
    return {}
  }, 'cloud-auth')

  assert.equal(abortCalls.length, 0, 'passive cloud-auth expiry must not abort staged attachments on a direct LAN host')
  assert.equal(hostTeardownGeneration('host-lan'), genBefore, 'passive cloud-auth expiry must not bump LAN host teardown generation')
  assert.equal(draftAttachmentsOf(chatLan).length, 1)
  assert.equal(draftAttachmentsOf(chatLan)[0]?.status, 'ready')
  assert.equal(draftAttachmentsOf(chatLan)[0]?.stagedId, 'staged-lan-1')
  assert.equal(lanFile.cleaned, false)
  assert.equal(hostOutboxAttachmentCount('host-lan'), 1)
  assert.equal(lanOutboxFile.cleaned, false)
  assert.equal(hasChatDrafts(chatLan), true)
  assert.equal(draftTextOf(chatLan), 'lan text draft')

  unmountRuntime(runtime)
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()
})

test('TeamProvider passive cloud-auth expiry gates self-hosted wss:// aborts on actual connection cloud-auth usage', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const selfHosted = { server: 'wss://selfhosted.example.com/v1/link', hostDeviceId: 'host-self-wss', hostKey: 'k-self', name: 'Self Hosted WSS' }
  const chatSelf = 'host-self-wss:bot:chief'
  const chatSelfOutbox = 'host-self-wss:bot:coder'
  let latestHooks: TeamLinkHooks | undefined

  const runtime = createRuntime((_computer, _identity, h) => {
    latestHooks = h
    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call: async () => ({}),
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })
  runtime.cloudSession = { issuer: 'https://auth.dsbot.app', user: { id: 'u1' } }
  ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
  runtime.index = 0
  TeamProviderFn({ computer: selfHosted, identity, children: null })
  commitEffects(runtime)
  await new Promise<void>(resolve => setTimeout(resolve, 10))

  const draftFile = makeItem('self-wss-1')
  const outboxFile = makeItem('self-wss-out-1')
  enqueueDraftAttachments(chatSelf, [draftFile], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-self-wss-1', kind: 'file', size: 512 }),
  })
  enqueueDraftAttachments(chatSelfOutbox, [outboxFile], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-self-wss-out-1', kind: 'file', size: 512 }),
  })
  draftsForChat(chatSelf).set('question:s1:q1/custom', 'self-hosted card draft')
  keepDraftText(chatSelf, 'self-hosted text draft')
  await abortHostStagedAttachment('host-self-wss', { id: 'queued-self-pending' })
  await new Promise<void>(resolve => setTimeout(resolve, 10))
  takeDraftAttachments(chatSelfOutbox)
  assert.equal(pendingHostAbortCount('host-self-wss'), 1)

  // 1. Self-hosted wss:// relay that did NOT use cloud auth (authMode: 'off' / 404 / untrusted issuer):
  //    passive cloud-auth expiry must preserve healthy staged drafts & outbox while still flushing
  //    previously queued pendingHostAborts.
  const abortCalls: Array<{ id?: string; uploadId?: string }> = []
  const genBefore = hostTeardownGeneration('host-self-wss')
  runtime.cloudSession = null
  await latestHooks?.onBeforeClose?.('host-self-wss', async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') abortCalls.push(payload as { id?: string; uploadId?: string })
    return {}
  }, 'cloud-auth', { usesCloudAuth: false })

  assert.deepEqual(
    abortCalls.map(call => call.id),
    ['queued-self-pending'],
    'non-cloud-auth self-hosted wss:// relay must only flush pendingHostAborts and not abort healthy staged attachments',
  )
  assert.equal(pendingHostAbortCount('host-self-wss'), 0)
  assert.equal(hostTeardownGeneration('host-self-wss'), genBefore)
  assert.equal(draftAttachmentsOf(chatSelf).length, 1)
  assert.equal(draftAttachmentsOf(chatSelf)[0]?.status, 'ready')
  assert.equal(draftAttachmentsOf(chatSelf)[0]?.stagedId, 'staged-self-wss-1')
  assert.equal(draftFile.cleaned, false)
  assert.equal(hostOutboxAttachmentCount('host-self-wss'), 1)
  assert.equal(outboxFile.cleaned, false)
  assert.equal(hasChatDrafts(chatSelf), true)
  assert.equal(draftTextOf(chatSelf), 'self-hosted text draft')

  // 2. Self-hosted wss:// relay with unknown close info (info === undefined) also fails closed:
  //    must not abort healthy staged attachments.
  abortCalls.length = 0
  await latestHooks?.onBeforeClose?.('host-self-wss', async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') abortCalls.push(payload as { id?: string; uploadId?: string })
    return {}
  }, 'cloud-auth')
  assert.equal(abortCalls.length, 0)
  assert.equal(draftAttachmentsOf(chatSelf)[0]?.status, 'ready')
  assert.equal(draftAttachmentsOf(chatSelf)[0]?.stagedId, 'staged-self-wss-1')
  assert.equal(hostOutboxAttachmentCount('host-self-wss'), 1)

  // 3. Self-hosted wss:// relay that ACTUALLY used cloud auth (usesCloudAuth: true):
  //    passive cloud-auth expiry MUST abort remote staged attachments while keeping local files.
  abortCalls.length = 0
  await latestHooks?.onBeforeClose?.('host-self-wss', async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') abortCalls.push(payload as { id?: string; uploadId?: string })
    return {}
  }, 'cloud-auth', { usesCloudAuth: true })
  assert.equal(
    abortCalls.some(p => p.id === 'staged-self-wss-1'),
    true,
    'cloud-auth self-hosted wss:// relay must abort remote staged draft attachment',
  )
  assert.equal(
    abortCalls.some(p => p.id === 'staged-self-wss-out-1'),
    true,
    'cloud-auth self-hosted wss:// relay must abort remote staged outbox attachment',
  )
  assert.equal(draftAttachmentsOf(chatSelf)[0]?.status, 'error')
  assert.equal(draftAttachmentsOf(chatSelf)[0]?.stagedId, undefined)
  assert.equal(draftFile.cleaned, false)
  assert.equal(hostOutboxAttachmentCount('host-self-wss'), 0)
  assert.equal(outboxFile.cleaned, false)

  unmountRuntime(runtime)
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()
})

test('TeamProvider DSH auth changes do not mark cloud account unknown or wipe drafts on first cloud sign-in', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const dshHost: SavedComputer = {
    protocol: 'dsh-remote',
    server: 'https://dsh.r2049.cn',
    hostDeviceId: '00000000-0000-8000-8000-000000000001',
    hostKey: 'k-dsh',
    name: 'DSH Mac',
  }
  const chatLan = 'host-lan:bot:chief'
  let latestHooks: TeamLinkHooks | undefined

  const runtime = createRuntime((_computer, _identity, h) => {
    latestHooks = h
    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call: async () => ({}),
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })
  runtime.cloudSession = null
  ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
  runtime.index = 0
  TeamProviderFn({ computer: dshHost, identity, children: null })
  commitEffects(runtime)
  await new Promise<void>(resolve => setTimeout(resolve, 10))

  // Verify subscribeCloudAuth distinguishes cloud vs DSH notifications.
  const sources: Array<string | undefined> = []
  const unsubAuth = latestHooks?.subscribeCloudAuth?.((source) => {
    sources.push(source)
  })
  for (const fn of runtime.dshAuthListeners) fn()
  for (const fn of runtime.cloudAuthListeners) fn()
  unsubAuth?.()
  assert.deepEqual(sources, ['dsh', 'cloud'])

  // Seed unrelated LAN drafts + a queued pending abort on the DSH host.
  draftsForChat(chatLan).set('question:s1:q1/custom', 'lan card draft')
  keepDraftText(chatLan, 'lan text draft')
  await abortHostStagedAttachment(dshHost.hostDeviceId, { id: 'queued-dsh-pending' })
  assert.equal(pendingHostAbortCount(dshHost.hostDeviceId), 1)

  let clearOutbox = 0
  const unsubClear = onClearAllDraftAttachments(() => { clearOutbox += 1 })
  try {
    // DSH sign-in/sign-out fires while no cloud session exists: must flush pending aborts
    // when rawCall is present, but must NOT persist '__unknown__' or poison cloud account state.
    const abortCalls: Array<{ id?: string }> = []
    await latestHooks?.onBeforeClose?.(dshHost.hostDeviceId, async (endpoint, payload) => {
      if (endpoint === 'stage-upload-abort') abortCalls.push(payload as { id?: string })
      return {}
    }, 'cloud-auth', { usesCloudAuth: false, authSource: 'dsh' })
    assert.deepEqual(abortCalls.map(c => c.id), ['queued-dsh-pending'])
    assert.equal(runtime.storage.get('dsbot.lastCloudAccount'), undefined)

    // Subsequent first-ever cloud account sign-in must NOT wipe drafts or outbox.
    runtime.cloudSession = { issuer: 'https://auth.dsbot.app', user: { id: 'first-cloud-user' } }
    await latestHooks?.onBeforeClose?.(dshHost.hostDeviceId, undefined, 'cloud-auth', { authSource: 'cloud' })
    assert.equal(clearOutbox, 0, 'first cloud sign-in after DSH auth change must preserve outbox')
    assert.equal(draftTextOf(chatLan), 'lan text draft', 'first cloud sign-in after DSH auth change must preserve LAN text drafts')
    assert.equal(hasChatDrafts(chatLan), true, 'first cloud sign-in after DSH auth change must preserve LAN card drafts')
    assert.equal(runtime.storage.get('dsbot.lastCloudAccount'), 'https://auth.dsbot.app|first-cloud-user')
  } finally {
    unsubClear()
    unmountRuntime(runtime)
    resetCloudAccountTrackingFn()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
    clearAllChatDrafts()
    clearAllDraftText()
  }
})

test('TeamProvider account switch wipes all hosts and outbox immediately without late wipe when rawCall hangs', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const hostA: SavedComputer = {
    server: 'https://relay.dsbot.app',
    hostDeviceId: 'host-acct-a',
    hostKey: 'k-a',
    name: 'Host A',
  }
  const chatA = `${hostA.hostDeviceId}:bot:chief`
  const chatB = 'host-acct-b:bot:chief'
  let latestHooks: TeamLinkHooks | undefined

  const runtime = createRuntime((_computer, _identity, h) => {
    latestHooks = h
    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call: async () => ({}),
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })
  runtime.cloudSession = { issuer: 'https://auth.dsbot.app', user: { id: 'user-a' } }
  ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
  runtime.index = 0
  TeamProviderFn({ computer: hostA, identity, children: null })
  commitEffects(runtime)
  await new Promise<void>(resolve => setTimeout(resolve, 10))

  const fileA = makeItem('acct-a-file')
  const fileB = makeItem('acct-b-file')
  const outboxA = makeItem('acct-a-outbox')
  const unsubA = subscribeDraftAttachments(chatA, () => {})
  const unsubB = subscribeDraftAttachments(chatB, () => {})
  enqueueDraftAttachments(chatA, [fileA], {
    call: async () => ({}),
    canAttachImages: true,
    canAttachFiles: true,
    canChunkUpload: true,
    maxImageBytes: 1024 * 1024,
    maxFileBytes: 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-acct-a-1', kind: 'file', size: 512 }),
    abortFn: async () => {},
  })
  enqueueDraftAttachments(chatA, [outboxA], {
    call: async () => ({}),
    canAttachImages: true,
    canAttachFiles: true,
    canChunkUpload: true,
    maxImageBytes: 1024 * 1024,
    maxFileBytes: 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-acct-a-out', kind: 'file', size: 512 }),
    abortFn: async () => {},
  })
  enqueueDraftAttachments(chatB, [fileB], {
    call: async () => { throw new Error('offline') },
    canAttachImages: true,
    canAttachFiles: true,
    canChunkUpload: true,
    maxImageBytes: 1024 * 1024,
    maxFileBytes: 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-acct-b-1', kind: 'file', size: 512 }),
    abortFn: async () => { throw new Error('offline') },
  })
  await new Promise<void>(resolve => setTimeout(resolve, 15))
  const taken = takeDraftAttachments(chatA)
  assert.equal(taken.length, 2)
  // Re-enqueue a draft on chatA so both draft entries and inflightOutbox are present on hostA.
  const draftA2 = makeItem('acct-a-draft-2')
  enqueueDraftAttachments(chatA, [draftA2], {
    call: async () => ({}),
    canAttachImages: true,
    canAttachFiles: true,
    canChunkUpload: true,
    maxImageBytes: 1024 * 1024,
    maxFileBytes: 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-acct-a-2', kind: 'file', size: 512 }),
    abortFn: async () => {},
  })
  await new Promise<void>(resolve => setTimeout(resolve, 15))
  await abortHostStagedAttachment(hostA.hostDeviceId, { id: 'queued-pending-a' })
  draftsForChat(chatA).set('question:s1:q1/custom', 'draft-a')
  draftsForChat(chatB).set('question:s2:q2/custom', 'draft-b')
  keepDraftText(chatA, 'text-a')
  keepDraftText(chatB, 'text-b')

  let clearOutboxCalls = 0
  const unsubClear = onClearAllDraftAttachments(() => { clearOutboxCalls += 1 })
  const resolvers: Array<() => void> = []
  const abortedIds: string[] = []
  try {
    // Switch to account B with a hung rawCall that does NOT settle until manually resolved.
    runtime.cloudSession = { issuer: 'https://auth.dsbot.app', user: { id: 'user-b' } }
    const genBefore = hostTeardownGeneration(hostA.hostDeviceId)
    const closePromise = latestHooks?.onBeforeClose?.(hostA.hostDeviceId, (endpoint, payload) => {
      if (endpoint === 'stage-upload-abort') {
        const id = (payload as { id?: string } | undefined)?.id
        if (id) abortedIds.push(id)
      }
      return new Promise(resolve => {
        resolvers.push(() => resolve({}))
      })
    }, 'cloud-auth', { authSource: 'cloud', usesCloudAuth: true })

    // Allow hydrateLastCloudAccount + loadCloudSession microtasks to resolve while rawCall is still hung.
    await new Promise<void>(resolve => setTimeout(resolve, 15))

    // All hosts' drafts, attachments, and outbox MUST ALREADY be wiped while rawCall is still pending.
    assert.equal(clearOutboxCalls, 1, 'outbox must be cleared immediately on account switch without waiting for rawCall')
    assert.equal(hostTeardownGeneration(hostA.hostDeviceId) > genBefore, true, 'globalTeardownGeneration must bump immediately')
    assert.equal(draftAttachmentsOf(chatA).length, 0, 'active host drafts must be cleared immediately')
    assert.equal(draftAttachmentsOf(chatB).length, 0, 'other host drafts must be cleared immediately')
    assert.equal(hostOutboxAttachmentCount(hostA.hostDeviceId), 0, 'outbox attachments must be cleared immediately')
    assert.equal(draftA2.cleaned, true, 'active host local file must be cleaned immediately')
    assert.equal(fileB.cleaned, true, 'other host local file must be cleaned immediately')
    assert.equal(outboxA.cleaned, true, 'outbox local file must be cleaned immediately')
    assert.equal(hasChatDrafts(chatA), false)
    assert.equal(hasChatDrafts(chatB), false)
    assert.equal(draftTextOf(chatA), '')
    assert.equal(draftTextOf(chatB), '')
    assert.equal(pendingHostAbortCount('host-acct-b') >= 1, true, 'other host aborts must be queued pending')
    assert.equal(abortedIds.includes('queued-pending-a'), true, 'pre-existing pending aborts on hostA must flush via rawCall')

    // Simulate new account B session creating fresh drafts & attachments BEFORE the old hung rawCall settles.
    const genAfterWipe = hostTeardownGeneration(hostA.hostDeviceId)
    const newSessionFile = makeItem('user-b-fresh-file')
    enqueueDraftAttachments(chatA, [newSessionFile], {
      call: async () => ({}),
      canAttachImages: true,
      canAttachFiles: true,
      canChunkUpload: true,
      maxImageBytes: 1024 * 1024,
      maxFileBytes: 1024 * 1024,
      uploadFn: async () => ({ id: 'staged-user-b-fresh', kind: 'file', size: 512 }),
      abortFn: async () => {},
    })
    keepDraftText(chatA, 'user-b-draft')
    await new Promise<void>(resolve => setTimeout(resolve, 15))

    // Now settle all hung rawCall RPCs from the old session and await onBeforeClose.
    for (const resolve of resolvers) resolve()
    await closePromise

    // Late settlement of old rawCall must NOT wipe user B's newly created drafts or re-trigger clearOutbox!
    assert.equal(clearOutboxCalls, 1, 'late settlement must not trigger clearOutbox a second time')
    assert.equal(hostTeardownGeneration(hostA.hostDeviceId), genAfterWipe, 'late settlement must not bump teardown generation again')
    assert.equal(draftAttachmentsOf(chatA).length, 1, 'new session attachment must survive late old-session settlement')
    assert.equal(draftAttachmentsOf(chatA)[0]?.stagedId, 'staged-user-b-fresh')
    assert.equal(newSessionFile.cleaned, false)
    assert.equal(draftTextOf(chatA), 'user-b-draft')
  } finally {
    unsubA()
    unsubB()
    unsubClear()
    unmountRuntime(runtime)
    resetCloudAccountTrackingFn()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
    clearAllChatDrafts()
    clearAllDraftText()
  }
})

test('TeamProvider tracks DSH account identity, aborts DSH host uploads on passive expiry, and wipes all drafts/outbox on DSH account switch', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const dshHost: SavedComputer = {
    protocol: 'dsh-remote',
    server: 'https://dsh.r2049.cn',
    hostDeviceId: 'host-dsh-switch',
    hostKey: 'k-dsh',
    name: 'DSH Mac',
  }
  const chatDsh = `${dshHost.hostDeviceId}:bot:chief`
  const chatOther = 'host-other-dsh:bot:chief'
  let latestHooks: TeamLinkHooks | undefined

  const runtime = createRuntime((_computer, _identity, h) => {
    latestHooks = h
    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call: async () => ({}),
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })
  runtime.cloudSession = null
  runtime.dshSession = { serverUrl: 'https://dsh.r2049.cn', account: 'alice@example.com' }
  ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
  runtime.index = 0
  TeamProviderFn({ computer: dshHost, identity, children: null })
  commitEffects(runtime)
  await new Promise<void>(resolve => setTimeout(resolve, 15))
  assert.deepEqual(JSON.parse(runtime.storage.get('dsbot.lastDshAccount') ?? '{}'), {
    'https://dsh.r2049.cn': 'https://dsh.r2049.cn|alice@example.com',
  })
  assert.equal(runtime.storage.get('dsbot.lastCloudAccount'), undefined)

  const fileDsh = makeItem('dsh-file-1')
  const fileOther = makeItem('other-file-1')
  const unsubDsh = subscribeDraftAttachments(chatDsh, () => {})
  const unsubOther = subscribeDraftAttachments(chatOther, () => {})
  enqueueDraftAttachments(chatDsh, [fileDsh], {
    call: async () => ({}),
    canAttachImages: true,
    canAttachFiles: true,
    canChunkUpload: true,
    maxImageBytes: 1024 * 1024,
    maxFileBytes: 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-dsh-1', kind: 'file', size: 512 }),
  })
  enqueueDraftAttachments(chatOther, [fileOther], {
    call: async () => { throw new Error('offline') },
    canAttachImages: true,
    canAttachFiles: true,
    canChunkUpload: true,
    maxImageBytes: 1024 * 1024,
    maxFileBytes: 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-other-1', kind: 'file', size: 512 }),
    abortFn: async () => { throw new Error('offline') },
  })
  await new Promise<void>(resolve => setTimeout(resolve, 15))
  draftsForChat(chatDsh).set('question:s1:q1/custom', 'dsh draft')
  draftsForChat(chatOther).set('question:s2:q2/custom', 'other draft')
  keepDraftText(chatDsh, 'dsh text')
  keepDraftText(chatOther, 'other text')

  let clearOutboxCalls = 0
  const unsubClear = onClearAllDraftAttachments(() => { clearOutboxCalls += 1 })
  try {
    // 1. Passive DSH expiry: aborts remote staged upload on DSH host, preserves local drafts/outbox,
    // and does NOT contaminate cloud-auth tracking.
    runtime.dshSession = null
    const abortedOnExpiry: string[] = []
    await latestHooks?.onBeforeClose?.(dshHost.hostDeviceId, async (endpoint, payload) => {
      if (endpoint === 'stage-upload-abort') {
        const id = (payload as { id?: string } | undefined)?.id
        if (id) abortedOnExpiry.push(id)
      }
      return {}
    }, 'cloud-auth', { usesCloudAuth: false, authSource: 'dsh' })
    assert.deepEqual(abortedOnExpiry, ['staged-dsh-1'])
    assert.equal(clearOutboxCalls, 0)
    assert.equal(draftTextOf(chatDsh), 'dsh text')
    assert.equal(fileDsh.cleaned, false)
    assert.equal(runtime.storage.get('dsbot.lastCloudAccount'), undefined)

    // 2. Signing into a different DSH account wipes all hosts' drafts, text, attachments, and outbox.
    runtime.dshSession = { serverUrl: 'https://dsh.r2049.cn', account: 'bob@example.com' }
    await latestHooks?.onBeforeClose?.(dshHost.hostDeviceId, async () => ({}), 'cloud-auth', { usesCloudAuth: false, authSource: 'dsh' })
    assert.equal(clearOutboxCalls, 1)
    assert.equal(draftAttachmentsOf(chatDsh).length, 0)
    assert.equal(draftAttachmentsOf(chatOther).length, 0)
    assert.equal(fileDsh.cleaned, true)
    assert.equal(fileOther.cleaned, true)
    assert.equal(hasChatDrafts(chatDsh), false)
    assert.equal(hasChatDrafts(chatOther), false)
    assert.equal(draftTextOf(chatDsh), '')
    assert.equal(draftTextOf(chatOther), '')
    assert.deepEqual(JSON.parse(runtime.storage.get('dsbot.lastDshAccount') ?? '{}'), {
      'https://dsh.r2049.cn': 'https://dsh.r2049.cn|bob@example.com',
    })
    assert.equal(runtime.storage.get('dsbot.lastCloudAccount'), undefined)
  } finally {
    unsubDsh()
    unsubOther()
    unsubClear()
    unmountRuntime(runtime)
    resetCloudAccountTrackingFn()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
    clearAllChatDrafts()
    clearAllDraftText()
  }
})

test('TeamProvider reconciles stale persisted cloud and DSH account keys against active sessions on mount', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const host: SavedComputer = {
    protocol: 'dsh-remote',
    server: 'https://dsh.r2049.cn',
    hostDeviceId: 'host-reconcile',
    hostKey: 'k-rec',
    name: 'Reconcile Mac',
  }
  const chatKey = `${host.hostDeviceId}:bot:chief`
  let latestHooks: TeamLinkHooks | undefined

  const runtime = createRuntime((_computer, _identity, h) => {
    latestHooks = h
    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call: async () => ({}),
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })

  // Simulate an interrupted/failed persistence write on previous run: SecureStore still holds
  // Account A while the active sessions loaded on startup belong to Account B.
  runtime.storage.set('dsbot.lastCloudAccount', 'https://auth.dsbot.app|user-a')
  runtime.storage.set('dsbot.lastDshAccount', 'https://dsh.r2049.cn|alice@example.com')
  runtime.cloudSession = { issuer: 'https://auth.dsbot.app', user: { id: 'user-b' } }
  runtime.dshSession = { serverUrl: 'https://dsh.r2049.cn', account: 'bob@example.com' }

  const staleFile = makeItem('stale-a-file')
  const unsubAtt = subscribeDraftAttachments(chatKey, () => {})
  enqueueDraftAttachments(chatKey, [staleFile], {
    call: async () => ({}),
    canAttachImages: true,
    canAttachFiles: true,
    canChunkUpload: true,
    maxImageBytes: 1024 * 1024,
    maxFileBytes: 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-stale-a', kind: 'file', size: 512 }),
  })
  draftsForChat(chatKey).set('question:s1:q1/custom', 'stale draft A')
  keepDraftText(chatKey, 'stale text A')
  await new Promise<void>(resolve => setTimeout(resolve, 15))

  let clearOutboxCalls = 0
  const unsubClear = onClearAllDraftAttachments(() => { clearOutboxCalls += 1 })
  try {
    ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
    runtime.index = 0
    TeamProviderFn({ computer: host, identity, children: null })
    commitEffects(runtime)
    await new Promise<void>(resolve => setTimeout(resolve, 25))

    // Mount reconciliation must wipe stale Account A data and align SecureStore to Account B.
    assert.ok(clearOutboxCalls >= 1, 'mount reconciliation must wipe stale outbox on persisted-vs-active mismatch')
    assert.equal(draftAttachmentsOf(chatKey).length, 0)
    assert.equal(staleFile.cleaned, true)
    assert.equal(hasChatDrafts(chatKey), false)
    assert.equal(draftTextOf(chatKey), '')
    assert.equal(runtime.storage.get('dsbot.lastCloudAccount'), 'https://auth.dsbot.app|user-b')
    assert.deepEqual(JSON.parse(runtime.storage.get('dsbot.lastDshAccount') ?? '{}'), {
      'https://dsh.r2049.cn': 'https://dsh.r2049.cn|bob@example.com',
    })

    // Now Account B creates drafts, experiences passive cloud expiry, and re-signs in as B:
    // drafts MUST be preserved (not falsely wiped against stale A).
    keepDraftText(chatKey, 'user-b-text')
    const wipesBeforeExpiry = clearOutboxCalls
    runtime.cloudSession = null
    await latestHooks?.onBeforeClose?.(host.hostDeviceId, async () => ({}), 'cloud-auth', { usesCloudAuth: true, authSource: 'cloud' })
    runtime.cloudSession = { issuer: 'https://auth.dsbot.app', user: { id: 'user-b' } }
    await latestHooks?.onBeforeClose?.(host.hostDeviceId, async () => ({}), 'cloud-auth', { usesCloudAuth: true, authSource: 'cloud' })
    assert.equal(clearOutboxCalls, wipesBeforeExpiry, 'same-account B re-login after mount reconciliation must preserve drafts')
    assert.equal(draftTextOf(chatKey), 'user-b-text')

    // Switching back to Account A MUST wipe Account B's drafts (not be mistaken for same account).
    runtime.cloudSession = { issuer: 'https://auth.dsbot.app', user: { id: 'user-a' } }
    await latestHooks?.onBeforeClose?.(host.hostDeviceId, async () => ({}), 'cloud-auth', { usesCloudAuth: true, authSource: 'cloud' })
    assert.equal(clearOutboxCalls, wipesBeforeExpiry + 1, 'switching from B back to A must wipe B drafts')
    assert.equal(draftTextOf(chatKey), '')
    assert.equal(runtime.storage.get('dsbot.lastCloudAccount'), 'https://auth.dsbot.app|user-a')
  } finally {
    unsubAtt()
    unsubClear()
    unmountRuntime(runtime)
    resetCloudAccountTrackingFn()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
    clearAllChatDrafts()
    clearAllDraftText()
  }
})

test('TeamProvider retries SecureStore hydration after transient startup read failure and guards UNKNOWN_ACCOUNT against stale overwrites', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const host: SavedComputer = {
    server: 'https://relay.dsbot.app',
    hostDeviceId: 'host-hydrate-retry',
    hostKey: 'k-hr',
    name: 'Hydrate Retry Mac',
  }
  const chatKey = `${host.hostDeviceId}:bot:chief`
  let latestHooks: TeamLinkHooks | undefined

  const runtime = createRuntime((_computer, _identity, h) => {
    latestHooks = h
    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call: async () => ({}),
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })

  // Scenario 1: SecureStore transiently fails on startup while no session is loaded;
  // subsequent auth event must retry hydrate() and discover persisted Account A.
  runtime.storage.set('dsbot.lastCloudAccount', 'https://auth.dsbot.app|user-a')
  runtime.cloudSession = null
  let failCloudReads = 1
  runtime.getItemOverride = async (k) => {
    if (k === 'dsbot.lastCloudAccount' && failCloudReads > 0) {
      failCloudReads -= 1
      throw new Error('transient SecureStore read failure')
    }
    return runtime.storage.get(k) ?? null
  }

  keepDraftText(chatKey, 'account-a-draft')
  let clearOutboxCalls = 0
  const unsubClear = onClearAllDraftAttachments(() => { clearOutboxCalls += 1 })
  try {
    ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
    runtime.index = 0
    TeamProviderFn({ computer: host, identity, children: null })
    commitEffects(runtime)
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    assert.equal(failCloudReads, 0, 'mount should have attempted initial SecureStore read')
    assert.equal(draftTextOf(chatKey), 'account-a-draft')

    // Now Account B signs in and SecureStore is healthy again: hydrate() must retry and wipe A's draft.
    runtime.cloudSession = { issuer: 'https://auth.dsbot.app', user: { id: 'user-b' } }
    await latestHooks?.onBeforeClose?.(host.hostDeviceId, async () => ({}), 'cloud-auth', { usesCloudAuth: true, authSource: 'cloud' })
    assert.equal(clearOutboxCalls, 1, 'retried hydrate() must detect persisted Account A and wipe on Account B login')
    assert.equal(draftTextOf(chatKey), '')
    assert.equal(runtime.storage.get('dsbot.lastCloudAccount'), 'https://auth.dsbot.app|user-b')

    // Scenario 2: Transient read failure on startup when Account B is already active sets key & persistSeq > 0.
    // A subsequent retry reading stale '__unknown__' must NOT clobber expiredOrUnknown back to true.
    unmountRuntime(runtime)
    resetCloudAccountTrackingFn()
    runtime.slots = []
    runtime.index = 0
    runtime.pendingEffects = []
    runtime.storage.set('dsbot.lastCloudAccount', '__unknown__')
    runtime.cloudSession = { issuer: 'https://auth.dsbot.app', user: { id: 'user-b' } }
    let readCount = 0
    runtime.getItemOverride = async (k) => {
      if (k === 'dsbot.lastCloudAccount') {
        readCount += 1
        if (readCount === 1) throw new Error('transient SecureStore read failure')
        return '__unknown__'
      }
      return runtime.storage.get(k) ?? null
    }

    TeamProviderFn({ computer: host, identity, children: null })
    commitEffects(runtime)
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    assert.equal(readCount, 1)

    keepDraftText(chatKey, 'account-b-live-draft')
    const wipesBefore = clearOutboxCalls
    await latestHooks?.onBeforeClose?.(host.hostDeviceId, async () => ({}), 'cloud-auth', { usesCloudAuth: true, authSource: 'cloud' })
    assert.equal(readCount, 2, 'subsequent hydrate() should retry after initial read failure')
    assert.equal(clearOutboxCalls, wipesBefore, 'stale __unknown__ read after active session reconcile must not trigger false wipe')
    assert.equal(draftTextOf(chatKey), 'account-b-live-draft')
  } finally {
    unsubClear()
    unmountRuntime(runtime)
    resetCloudAccountTrackingFn()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
    clearAllChatDrafts()
    clearAllDraftText()
  }
})

test('TeamProvider tracks DSH accounts per server so switching across custom DSH, default DSH, and non-DSH hosts preserves drafts and outbox', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const corpDshHost: SavedComputer = {
    protocol: 'dsh-remote',
    server: 'https://corp.dsh.example',
    hostDeviceId: 'host-corp-dsh',
    hostKey: 'k-corp',
    name: 'Corp DSH',
  }
  const defaultDshHost: SavedComputer = {
    protocol: 'dsh-remote',
    server: 'https://dsh.r2049.cn',
    hostDeviceId: 'host-default-dsh',
    hostKey: 'k-def',
    name: 'Default DSH',
  }
  const lanHost: SavedComputer = {
    server: 'ws://192.168.1.20:3000',
    hostDeviceId: 'host-lan',
    hostKey: 'k-lan',
    name: 'LAN Host',
  }
  const chatCorp = `${corpDshHost.hostDeviceId}:bot:chief`
  const chatDef = `${defaultDshHost.hostDeviceId}:bot:chief`
  const chatLan = `${lanHost.hostDeviceId}:bot:chief`
  let latestHooks: TeamLinkHooks | undefined

  const runtime = createRuntime((_computer, _identity, h) => {
    latestHooks = h
    return {
      team: null,
      online: true,
      linked: true,
      error: null,
      authError: null,
      call: async () => ({}),
      callBinary: undefined,
      supportsBinary: false,
      refresh: () => {},
      hello: null,
      onFeed: () => () => {},
    }
  })
  runtime.cloudSession = null
  runtime.dshSessions = {
    'https://corp.dsh.example': { serverUrl: 'https://corp.dsh.example', account: 'alice@corp.example' },
    'https://dsh.r2049.cn': { serverUrl: 'https://dsh.r2049.cn', account: 'alice@default.example' },
  }

  let clearOutboxCalls = 0
  const unsubClear = onClearAllDraftAttachments(() => { clearOutboxCalls += 1 })
  try {
    ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime

    // 1. Mount on custom DSH server and create drafts on all three hosts.
    runtime.index = 0
    TeamProviderFn({ computer: corpDshHost, identity, children: null })
    commitEffects(runtime)
    await new Promise<void>(resolve => setTimeout(resolve, 20))

    keepDraftText(chatCorp, 'corp draft')
    keepDraftText(chatDef, 'default draft')
    keepDraftText(chatLan, 'lan draft')
    draftsForChat(chatDef).set('question:s1:q1/custom', 'default card draft')

    // 2. Switch to default DSH server computer: must NOT wipe any drafts or outbox.
    runtime.index = 0
    TeamProviderFn({ computer: defaultDshHost, identity, children: null })
    commitEffects(runtime)
    await new Promise<void>(resolve => setTimeout(resolve, 20))

    assert.equal(clearOutboxCalls, 0, 'switching from custom DSH server to default DSH server must not wipe outbox')
    assert.equal(draftTextOf(chatCorp), 'corp draft')
    assert.equal(draftTextOf(chatDef), 'default draft')
    assert.equal(draftTextOf(chatLan), 'lan draft')
    assert.equal(hasChatDrafts(chatDef), true)

    // 3. Switch to non-DSH LAN host and back to custom DSH host: must NOT wipe drafts or outbox.
    runtime.index = 0
    TeamProviderFn({ computer: lanHost, identity, children: null })
    commitEffects(runtime)
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    assert.equal(clearOutboxCalls, 0)
    assert.equal(draftTextOf(chatCorp), 'corp draft')
    assert.equal(draftTextOf(chatLan), 'lan draft')

    runtime.index = 0
    TeamProviderFn({ computer: corpDshHost, identity, children: null })
    commitEffects(runtime)
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    assert.equal(clearOutboxCalls, 0)
    assert.equal(draftTextOf(chatCorp), 'corp draft')
    assert.equal(draftTextOf(chatDef), 'default draft')
    assert.equal(draftTextOf(chatLan), 'lan draft')

    assert.deepEqual(JSON.parse(runtime.storage.get('dsbot.lastDshAccount') ?? '{}'), {
      'https://corp.dsh.example': 'https://corp.dsh.example|alice@corp.example',
      'https://dsh.r2049.cn': 'https://dsh.r2049.cn|alice@default.example',
    })

    // 4. Switching accounts on the SAME custom DSH server MUST wipe all drafts and outbox.
    runtime.dshSessions['https://corp.dsh.example'] = { serverUrl: 'https://corp.dsh.example', account: 'bob@corp.example' }
    await latestHooks?.onBeforeClose?.(corpDshHost.hostDeviceId, async () => ({}), 'cloud-auth', { usesCloudAuth: false, authSource: 'dsh' })
    assert.equal(clearOutboxCalls, 1, 'real account switch on the same DSH server must wipe all drafts/outbox')
    assert.equal(draftTextOf(chatCorp), '')
    assert.equal(draftTextOf(chatDef), '')
    assert.equal(draftTextOf(chatLan), '')
    assert.deepEqual(JSON.parse(runtime.storage.get('dsbot.lastDshAccount') ?? '{}'), {
      'https://corp.dsh.example': 'https://corp.dsh.example|bob@corp.example',
      'https://dsh.r2049.cn': 'https://dsh.r2049.cn|alice@default.example',
    })
  } finally {
    unsubClear()
    unmountRuntime(runtime)
    resetCloudAccountTrackingFn()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
    clearAllChatDrafts()
    clearAllDraftText()
  }
})

test('TeamProvider defers per-server DSH SecureStore persistence until initial hydration succeeds so other servers are not overwritten', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const corpDshHost: SavedComputer = {
    protocol: 'dsh-remote',
    server: 'https://corp.dsh.example',
    hostDeviceId: 'host-corp-dsh-defer',
    hostKey: 'k-corp',
    name: 'Corp DSH',
  }
  const defaultDshHost: SavedComputer = {
    protocol: 'dsh-remote',
    server: 'https://dsh.r2049.cn',
    hostDeviceId: 'host-default-dsh-defer',
    hostKey: 'k-def',
    name: 'Default DSH',
  }
  const chatDef = `${defaultDshHost.hostDeviceId}:bot:chief`

  const runtime = createRuntime(() => ({
    team: null,
    online: true,
    linked: true,
    error: null,
    authError: null,
    call: async () => ({}),
    callBinary: undefined,
    supportsBinary: false,
    refresh: () => {},
    hello: null,
    onFeed: () => () => {},
  }))
  runtime.cloudSession = null
  const initialPersisted = JSON.stringify({
    'https://corp.dsh.example': 'https://corp.dsh.example|alice@corp.example',
    'https://dsh.r2049.cn': 'https://dsh.r2049.cn|alice@default.example',
  })
  runtime.storage.set('dsbot.lastDshAccount', initialPersisted)
  runtime.dshSessions = {
    'https://corp.dsh.example': { serverUrl: 'https://corp.dsh.example', account: 'charlie@corp.example' },
    'https://dsh.r2049.cn': { serverUrl: 'https://dsh.r2049.cn', account: 'bob@default.example' },
  }
  let failDshReads = 1
  runtime.getItemOverride = async (k) => {
    if (k === 'dsbot.lastDshAccount' && failDshReads > 0) {
      failDshReads -= 1
      throw new Error('transient SecureStore read failure')
    }
    return runtime.storage.get(k) ?? null
  }

  let clearOutboxCalls = 0
  const unsubClear = onClearAllDraftAttachments(() => { clearOutboxCalls += 1 })
  try {
    ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime

    // 1. Mount on corp DSH while SecureStore read transiently fails.
    // Reconciling corp must NOT overwrite SecureStore with a corp-only JSON object.
    runtime.index = 0
    TeamProviderFn({ computer: corpDshHost, identity, children: null })
    commitEffects(runtime)
    await new Promise<void>(resolve => setTimeout(resolve, 25))

    assert.equal(failDshReads, 0, 'startup should have attempted DSH SecureStore read')
    assert.equal(
      runtime.storage.get('dsbot.lastDshAccount'),
      initialPersisted,
      'pre-hydration reconcile must not overwrite other servers in SecureStore',
    )

    // 2. Switch to default DSH once SecureStore is healthy: hydration merges default DSH
    // (discovering alice -> bob switch), wipes drafts, and persists both servers cleanly.
    keepDraftText(chatDef, 'stale-default-draft')
    runtime.index = 0
    TeamProviderFn({ computer: defaultDshHost, identity, children: null })
    commitEffects(runtime)
    await new Promise<void>(resolve => setTimeout(resolve, 25))

    assert.equal(clearOutboxCalls, 1, 'merged hydration must preserve default DSH prior account and detect alice -> bob switch')
    assert.equal(draftTextOf(chatDef), '')
    assert.deepEqual(JSON.parse(runtime.storage.get('dsbot.lastDshAccount') ?? '{}'), {
      'https://corp.dsh.example': 'https://corp.dsh.example|charlie@corp.example',
      'https://dsh.r2049.cn': 'https://dsh.r2049.cn|bob@default.example',
    })
  } finally {
    unsubClear()
    unmountRuntime(runtime)
    resetCloudAccountTrackingFn()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
    clearAllChatDrafts()
    clearAllDraftText()
  }
})

test('TeamProvider mount with user-less cloud session or unidentified DSH session does not wipe drafts across restarts', async () => {
  resetCloudAccountTrackingFn()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  clearAllChatDrafts()
  clearAllDraftText()

  const identity: PhoneIdentity = { deviceId: 'phone-1', publicKey: 'pk', privateKey: 'sk', accessToken: 'tok' }
  const hostA: SavedComputer = { server: 'wss://relay.example', hostDeviceId: 'host-userless-cloud', hostKey: 'k-a', name: 'A' }
  const dshHost: SavedComputer = {
    protocol: 'dsh-remote',
    server: 'https://corp.dsh.example',
    hostDeviceId: 'host-userless-dsh',
    hostKey: 'k-dsh',
    name: 'Corp DSH',
  }
  const chatLan = 'host-lan:bot:chief'

  const mount = (
    computer: SavedComputer,
    cloudSession: { issuer?: string; user?: { id: string } | null } | null,
    storage: Map<string, string>,
    dshSessions?: Record<string, { serverUrl: string; account?: string | null } | null>,
  ) => {
    let latestHooks: TeamLinkHooks | undefined
    const runtime = createRuntime((_computer, _identity, h) => {
      latestHooks = h
      return {
        team: null,
        online: true,
        linked: true,
        error: null,
        authError: null,
        call: async () => ({}),
        callBinary: undefined,
        supportsBinary: false,
        refresh: () => {},
        hello: null,
        onFeed: () => () => {},
      }
    })
    runtime.cloudSession = cloudSession
    runtime.storage = storage
    if (dshSessions !== undefined) runtime.dshSessions = dshSessions
    ;(globalThis as Record<string, unknown>).__teamCtxTest = runtime
    runtime.index = 0
    TeamProviderFn({ computer, identity, children: null })
    commitEffects(runtime)
    return { runtime, getHooks: () => latestHooks }
  }

  let clearOutboxCalls = 0
  const unsubClear = onClearAllDraftAttachments(() => { clearOutboxCalls += 1 })
  try {
    // Case 1: Persisted __unknown__ + user: null cloud session across repeated app startups must NOT wipe drafts.
    const cloudStorage = new Map<string, string>([['dsbot.lastCloudAccount', '__unknown__']])
    keepDraftText(chatLan, 'keep me across restarts')
    draftsForChat(chatLan).set('question:s1:q1/custom', 'card draft')

    const first = mount(hostA, { issuer: 'https://auth.a.example', user: null }, cloudStorage)
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    assert.equal(clearOutboxCalls, 0, 'mount with user: null and persisted __unknown__ must not wipe outbox')
    assert.equal(draftTextOf(chatLan), 'keep me across restarts')
    assert.equal(hasChatDrafts(chatLan), true)
    assert.equal(cloudStorage.get('dsbot.lastCloudAccount'), '__unknown__')
    unmountRuntime(first.runtime)

    // Simulate second cold start with the same user: null session.
    resetCloudAccountTrackingFn()
    const second = mount(hostA, { issuer: 'https://auth.a.example', user: null }, cloudStorage)
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    assert.equal(clearOutboxCalls, 0, 'repeated mount with user: null must still not wipe outbox')
    assert.equal(draftTextOf(chatLan), 'keep me across restarts')
    assert.equal(hasChatDrafts(chatLan), true)

    // A subsequent real auth-change login MUST still conservatively wipe because prior identity was unknown.
    second.runtime.cloudSession = { issuer: 'https://auth.a.example', user: { id: 'u2' } }
    await second.getHooks()?.onBeforeClose?.(hostA.hostDeviceId, undefined, 'cloud-auth')
    assert.equal(clearOutboxCalls, 1, 'real auth-change sign-in after unidentified session must conservatively wipe')
    assert.equal(draftTextOf(chatLan), '')
    assert.equal(hasChatDrafts(chatLan), false)
    assert.equal(cloudStorage.get('dsbot.lastCloudAccount'), 'https://auth.a.example|u2')
    unmountRuntime(second.runtime)

    // Case 2: Persisted known account + user: null cloud session on mount must NOT wipe on mount.
    resetCloudAccountTrackingFn()
    const knownStorage = new Map<string, string>([['dsbot.lastCloudAccount', 'https://auth.a.example|u1']])
    keepDraftText(chatLan, 'preserve with known stored key')
    draftsForChat(chatLan).set('question:s1:q2/custom', 'card draft 2')
    const third = mount(hostA, { issuer: 'https://auth.a.example', user: null }, knownStorage)
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    assert.equal(clearOutboxCalls, 1, 'mount with user: null and prior persisted key must not wipe on startup')
    assert.equal(draftTextOf(chatLan), 'preserve with known stored key')
    assert.equal(hasChatDrafts(chatLan), true)
    assert.equal(knownStorage.get('dsbot.lastCloudAccount'), 'https://auth.a.example|u1')
    unmountRuntime(third.runtime)

    // Case 3: Unidentified DSH session on mount with persisted __unknown__ must NOT wipe on startup,
    // while a subsequent DSH auth-change sign-in still conservatively wipes.
    resetCloudAccountTrackingFn()
    const dshStorage = new Map<string, string>([
      ['dsbot.lastDshAccount', JSON.stringify({ 'https://corp.dsh.example': '__unknown__' })],
    ])
    keepDraftText(chatLan, 'preserve dsh draft')
    draftsForChat(chatLan).set('question:s1:q3/custom', 'card draft 3')
    const fourth = mount(
      dshHost,
      null,
      dshStorage,
      { 'https://corp.dsh.example': { serverUrl: 'https://corp.dsh.example', account: '' } },
    )
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    assert.equal(clearOutboxCalls, 1, 'mount with unidentified DSH session must not wipe on startup')
    assert.equal(draftTextOf(chatLan), 'preserve dsh draft')
    assert.equal(hasChatDrafts(chatLan), true)

    fourth.runtime.dshSessions = { 'https://corp.dsh.example': { serverUrl: 'https://corp.dsh.example', account: 'alice@corp.example' } }
    await fourth.getHooks()?.onBeforeClose?.(dshHost.hostDeviceId, async () => ({}), 'cloud-auth', { usesCloudAuth: false, authSource: 'dsh' })
    assert.equal(clearOutboxCalls, 2, 'real DSH auth-change sign-in after unidentified session must conservatively wipe')
    assert.equal(draftTextOf(chatLan), '')
    assert.equal(hasChatDrafts(chatLan), false)
    unmountRuntime(fourth.runtime)
  } finally {
    unsubClear()
    resetCloudAccountTrackingFn()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
    clearAllChatDrafts()
    clearAllDraftText()
  }
})


