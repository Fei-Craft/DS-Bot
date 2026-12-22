import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import {
  clearAllDraftAttachments,
  draftAttachmentsOf,
  enqueueDraftAttachments,
} from '../screens/chat/draft-attachments.ts'
import {
  clearAllChatDrafts,
  draftsForChat,
  hasChatDrafts,
} from '../screens/chat/draft-state.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'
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
  useRef: (initial: unknown) => { current: unknown }
  useMemo: (fn: () => unknown, deps?: unknown[]) => unknown
  useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => void
  createContext: (def: unknown) => { Provider: (props: unknown) => unknown }
  useContext: (ctx: unknown) => unknown
  useTeamLink: (computer: { hostDeviceId: string; name: string }) => {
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
          source: `export const setItemAsync = async () => {}`,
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
            export const loadCloudSession = async () => ({ token: 'ok' })
            export const onCloudAuthChange = () => () => {}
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
          source: `export const DEMO_HELLO = {}; export const demoLink = () => ({ team: null, call: async () => ({}) })`,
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
})

after(() => {
  hooks?.deregister()
  delete (globalThis as Record<string, unknown>).__teamCtxTest
})

test('TeamProvider aborts staged attachments on previous host BEFORE useTeamLink closes it on host switch', async () => {
  clearAllDraftAttachments()
  clearAllChatDrafts()

  const events: string[] = []
  const closedHosts = new Set<string>()
  let activeHost: string | undefined

  const runtime = createRuntime((computer) => {
    // Mirror link.ts:137-142: synchronously close the previous host's client during render on host switch.
    if (activeHost !== undefined && activeHost !== computer.hostDeviceId) {
      closedHosts.add(activeHost)
      events.push(`close:${activeHost}`)
    }
    activeHost = computer.hostDeviceId
    const boundHost = computer.hostDeviceId
    const call = async (endpoint: string, payload?: unknown) => {
      if (closedHosts.has(boundHost) || activeHost !== boundHost) {
        events.push(`offline:${boundHost}:${endpoint}`)
        throw Object.assign(new Error('offline'), { code: 'link/offline' })
      }
      events.push(`rpc:${boundHost}:${endpoint}:${JSON.stringify(payload)}`)
      return {}
    }
    // Register useEffect cleanup mirroring useTeamLink's own unmount teardown.
    runtime.useEffect(() => () => {
      closedHosts.add(boundHost)
      events.push(`unmount-close:${boundHost}`)
    }, [boundHost])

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
  const hostA = { server: 's', hostDeviceId: 'host-a', hostKey: 'k-a', name: 'Mac A' }
  const hostB = { server: 's', hostDeviceId: 'host-b', hostKey: 'k-b', name: 'Mac B' }

  const render = (computer: typeof hostA) => {
    runtime.index = 0
    TeamProviderFn({ computer, identity, children: null })
    commitEffects(runtime)
  }

  // Initial mount on host A.
  render(hostA)

  // Stage an attachment and a card draft on host A.
  const chatA = 'host-a:bot:chief'
  const fileA = makeItem('a-1')
  enqueueDraftAttachments(chatA, [fileA], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-a-1', kind: 'file', size: 512 }),
  })
  draftsForChat(chatA).set('question:s1:q1/custom', 'draft A')
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  assert.equal(draftAttachmentsOf(chatA)[0]?.stagedId, 'staged-a-1')

  // Switch computer prop from host A to host B on the same TeamProvider.
  render(hostB)

  // Verify stage-upload-abort was dispatched to host A's STILL-OPEN client BEFORE useTeamLink closed host A.
  const abortIdx = events.findIndex(e => e.startsWith('rpc:host-a:stage-upload-abort:'))
  const closeIdx = events.indexOf('close:host-a')
  assert.ok(abortIdx >= 0, `expected stage-upload-abort on host-a, got: ${JSON.stringify(events)}`)
  assert.ok(closeIdx > abortIdx, `expected stage-upload-abort (${abortIdx}) before close:host-a (${closeIdx})`)
  assert.equal(events.some(e => e.startsWith('offline:')), false)
  assert.equal(events.some(e => e.includes('host-b:stage-upload-abort')), false)
  assert.equal(draftAttachmentsOf(chatA).length, 0)
  assert.equal(fileA.cleaned, true)
  assert.equal(hasChatDrafts(chatA), false)

  // Stage an attachment and a card draft on host B, then unmount TeamProvider.
  const chatB = 'host-b:bot:chief'
  const fileB = makeItem('b-1')
  enqueueDraftAttachments(chatB, [fileB], {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-b-1', kind: 'file', size: 512 }),
  })
  draftsForChat(chatB).set('question:s2:q2/custom', 'draft B')
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  assert.equal(draftAttachmentsOf(chatB)[0]?.stagedId, 'staged-b-1')

  unmountRuntime(runtime)

  const abortBIdx = events.findIndex(e => e.startsWith('rpc:host-b:stage-upload-abort:'))
  const unmountCloseBIdx = events.indexOf('unmount-close:host-b')
  assert.ok(abortBIdx >= 0, `expected stage-upload-abort on host-b unmount, got: ${JSON.stringify(events)}`)
  assert.ok(unmountCloseBIdx > abortBIdx, `expected stage-upload-abort (${abortBIdx}) before unmount-close:host-b (${unmountCloseBIdx})`)
  assert.equal(draftAttachmentsOf(chatB).length, 0)
  assert.equal(fileB.cleaned, true)
  assert.equal(hasChatDrafts(chatB), false)

  clearAllDraftAttachments()
  clearAllChatDrafts()
})
