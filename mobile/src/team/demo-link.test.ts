import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import type { TeamState } from '../connection.ts'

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

test('demo sections round trip through the same endpoints as a paired team', async () => {
  const read = () => render().team as unknown as TeamState
  const { call } = render()
  assert.deepEqual(read().sections?.map(section => !!section.collapsed), [false, true])
  const launch = read().sections![0].id
  const { id } = await call('section-save', { name: 'Mobile', color: 'green' }) as { id: string }
  await call('section-save', { id, name: 'Mobile tools', color: null })
  await call('section-save', { id, collapsed: true, add: ['b-chief', 'b-writer', 'r-launch'] })
  assert.equal(read().bots.find(bot => bot.id === 'b-chief')?.sectionId, undefined)
  assert.equal(read().bots.find(bot => bot.id === 'b-writer')?.sectionId, id)
  assert.equal(read().rooms?.find(room => room.id === 'r-launch')?.sectionId, id)
  assert.deepEqual(read().sections?.find(section => section.id === id), { id, name: 'Mobile tools', collapsed: true })
  await call('section-order', { ids: [id, launch] })
  assert.deepEqual(read().sections?.map(section => section.id), [id, launch, 'sec-studio'])
  await call('set-flags', { id: 'r-launch', sectionId: null })
  assert.equal(read().rooms?.find(room => room.id === 'r-launch')?.sectionId, undefined)
  await call('set-flags', { id: 'r-launch', sectionId: id })
  await call('section-save', { id, remove: ['b-writer'], collapsed: false })
  assert.equal(read().bots.find(bot => bot.id === 'b-writer')?.sectionId, undefined)
  assert.equal(read().sections?.find(section => section.id === id)?.collapsed, undefined)
  const revision = read().revision
  await assert.rejects(call('section-save', { id, name: 'launch' }), /already called/)
  await assert.rejects(call('section-save', { id, color: 'purple' }), /Unknown section color/)
  await assert.rejects(call('set-flags', { id: 'r-launch', sectionId: 'missing' }), /Unknown section/)
  assert.equal(read().revision, revision)
  await call('section-delete', { id })
  assert.equal(read().rooms?.find(room => room.id === 'r-launch')?.sectionId, undefined)
  assert.equal(read().sections?.some(section => section.id === id), false)
  await assert.rejects(call('section-delete', { id }), /Unknown section/)
})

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
