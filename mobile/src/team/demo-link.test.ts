import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'

let hooks: ReturnType<typeof registerHooks> | undefined
let demoLinkFn: () => { team: { bots: { id: string; name: string; workDir?: string; instructions?: string; permission?: string }[] }; call: (endpoint: string, payload?: unknown) => Promise<unknown> }

// useDemoLink() is a hook; React never runs here, so each hook keeps one slot.
before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' || specifier === './gate') return { url: `mock:${specifier}`, shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:react') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const slots = []
            let cursor = 0
            globalThis.__demoLinkReset = () => { cursor = 0 }
            const slot = (make) => { const i = cursor++; if (!(i in slots)) slots[i] = make(); return slots[i] }
            export const useMemo = (fn) => slot(() => ({ value: fn() })).value
            export const useRef = (init) => slot(() => ({ current: init }))
            export const useState = (init) => [slot(() => init), () => {}]
          `,
        }
      }
      if (url === 'mock:./gate') return { format: 'module', shortCircuit: true, source: 'export const ensureUnlock = async () => {}' }
      return nextLoad(url, context)
    },
  })
  demoLinkFn = (await import('./demo.ts')).useDemoLink as unknown as typeof demoLinkFn
})

after(() => {
  hooks?.deregister()
  delete (globalThis as { __demoLinkReset?: unknown }).__demoLinkReset
})

const render = () => {
  ;(globalThis as { __demoLinkReset?: () => void }).__demoLinkReset?.()
  return demoLinkFn()
}

test('a demo permission pick changes only the permission, and every Bot keeps its name', async () => {
  const before = render().team.bots.find(bot => bot.id === 'b-chief')!
  const kept = { name: before.name, workDir: before.workDir, instructions: before.instructions }
  assert.ok(kept.name && kept.workDir && kept.instructions, 'the fixture Bot has a name, a folder and instructions')
  await render().call('update-bot', { id: 'b-chief', permission: 'read-only' })
  const after = render().team.bots.find(bot => bot.id === 'b-chief')!
  assert.equal(after.permission, 'read-only')
  assert.deepEqual({ name: after.name, workDir: after.workDir, instructions: after.instructions }, kept)
  // The new Bot sheet's name check reads every Bot's name; none may be gone.
  const bots = render().team.bots
  assert.ok(bots.every(bot => typeof bot.name === 'string' && bot.name !== ''))
  assert.equal(bots.some(bot => bot.name.toLowerCase() === 'chief'), true)
  assert.equal(bots.some(bot => bot.name.toLowerCase() === 'new bot'), false)
})

test('a demo Bot write still clears a folder on an empty path', async () => {
  await render().call('update-bot', { id: 'b-writer', workDir: '' })
  const writer = render().team.bots.find(bot => bot.id === 'b-writer')!
  assert.equal('workDir' in writer, false)
  assert.equal(writer.name, 'Writer')
})

test('the demo refuses an auto preset for a Bot or a group and keeps the revision and the state as they were', async () => {
  const team = render().team as unknown as { revision: number; bots: Record<string, unknown>[]; rooms: Record<string, unknown>[] }
  const bot = structuredClone(team.bots.find(entry => entry.id === 'b-chief'))
  const room = structuredClone(team.rooms[0])
  const revision = team.revision
  await assert.rejects(render().call('update-bot', { id: 'b-chief', permission: 'auto' }), /unknown preset/)
  await assert.rejects(render().call('update-room', { id: room.id, permission: 'auto', name: 'Renamed' }), /unknown preset/)
  const now = render().team as unknown as typeof team
  assert.deepEqual(now.bots.find(entry => entry.id === 'b-chief'), bot)
  assert.deepEqual(now.rooms[0], room)
  assert.equal(now.revision, revision)
  await render().call('update-room', { id: room.id, permission: 'workspace-write' })
  assert.equal((render().team as unknown as typeof team).rooms[0].permission, 'workspace-write')
})

test('demo handles dismiss-question and dismiss-blocked without throwing', async () => {
  const before = render().team as unknown as {
    bots: { id: string; blocked?: { at: number } }[]
    questions?: Record<string, { id: string; question: string }>
  }
  assert.ok(before.questions?.['s-researcher'], 'demo fixture starts with an open question on s-researcher')
  assert.ok(before.bots.find(bot => bot.id === 'b-designer')?.blocked, 'demo fixture starts with blocked b-designer')

  // Non-string sessionId rejects like the host route, and passing a botId does not coerce/dismiss.
  await assert.rejects(render().call('dismiss-question', { sessionId: 123 }), /Nothing to dismiss/)
  await render().call('dismiss-question', { sessionId: 'b-researcher' })
  assert.ok((render().team as unknown as typeof before).questions?.['s-researcher'], 'botId must not dismiss question keyed by sessionId')

  // Dismissing the open question clears state.questions and appends a closed item to chat.
  await render().call('dismiss-question', { sessionId: 's-researcher' })
  const afterQuestion = render().team as unknown as typeof before
  assert.equal(afterQuestion.questions?.['s-researcher'], undefined)
  const chat = await render().call('chat', { botId: 'b-researcher' }) as { items: { kind: string; closed?: string }[] }
  assert.equal(chat.items.at(-1)?.kind, 'closed')
  assert.equal(chat.items.at(-1)?.closed, 'dismissed')

  // Stale `at` on dismiss-blocked skips the bot and returns { dismissed: [] }.
  const blockedAt = before.bots.find(bot => bot.id === 'b-designer')!.blocked!.at
  const staleRes = await render().call('dismiss-blocked', { botId: 'b-designer', at: blockedAt - 1 }) as { dismissed: string[] }
  assert.deepEqual(staleRes, { dismissed: [] })
  assert.ok((render().team as unknown as typeof before).bots.find(bot => bot.id === 'b-designer')?.blocked)

  // Matching `at` clears bot.blocked and returns { dismissed: ['b-designer'] }.
  const okRes = await render().call('dismiss-blocked', { items: [{ botId: 'b-designer', at: blockedAt }] }) as { dismissed: string[] }
  assert.deepEqual(okRes, { dismissed: ['b-designer'] })
  assert.equal((render().team as unknown as typeof before).bots.find(bot => bot.id === 'b-designer')?.blocked, undefined)
})

test('what the demo makes is listed anew and opens on an empty chat', async () => {
  for (const [endpoint, body] of [['create-bot', { name: 'Fresh' }], ['duplicate-bot', { id: 'b-writer' }], ['create-room', { members: ['b-chief'] }]] as const) {
    const listed = render().team
    const { id } = await render().call(endpoint, body) as { id: string }
    const list = (team: unknown) => (team as Record<string, { id: string }[]>)[endpoint === 'create-room' ? 'rooms' : 'bots']!
    assert.notEqual(list(render().team), list(listed), `${endpoint}: a memo on the list must see the change`)
    assert.ok(list(render().team).some(entry => entry.id === id))
    const chat = await render().call(endpoint === 'create-room' ? 'room-chat' : 'chat', endpoint === 'create-room' ? { roomId: id } : { botId: id }) as { items: unknown[] }
    assert.deepEqual(chat.items, [], endpoint)
  }
})
