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

test('demo handles dismiss-blocked and dismiss-question without throwing', async () => {
  const before = render().team as unknown as {
    revision: number
    bots: { id: string; blocked?: { at: number } }[]
    questions?: Record<string, unknown>
  }
  const designer = before.bots.find(bot => bot.id === 'b-designer')!
  assert.ok(designer.blocked, 'fixture designer starts blocked')
  assert.ok(before.questions?.['s-researcher'], 'fixture researcher starts with an open question')
  const revisionBefore = before.revision

  // Missing both `items` array and non-empty `botId` throws bot/invalid matching host inboxRoutes.
  await assert.rejects(
    render().call('dismiss-blocked', {}),
    (err: unknown) => err instanceof Error && err.message === 'Choose a Bot first' && (err as { code?: string }).code === 'bot/invalid',
  )
  await assert.rejects(
    render().call('dismiss-blocked', { botId: '   ' }),
    (err: unknown) => err instanceof Error && err.message === 'Choose a Bot first' && (err as { code?: string }).code === 'bot/invalid',
  )
  assert.deepEqual(await render().call('dismiss-blocked', { items: [] }), { dismissed: [] })
  assert.equal((render().team as unknown as typeof before).revision, revisionBefore)

  // Stale `at` older than bot.blocked.at skips dismissal cleanly without bumping revision.
  const staleRes = await render().call('dismiss-blocked', { botId: 'b-designer', at: designer.blocked.at - 1 }) as { dismissed: string[] }
  assert.deepEqual(staleRes.dismissed, [])
  assert.ok(before.bots.find(bot => bot.id === 'b-designer')!.blocked)
  assert.equal((render().team as unknown as typeof before).revision, revisionBefore)

  // Duplicate botId in batch items respects the first entry (seen set), matching host dismissBlocked.
  const dupRes = await render().call('dismiss-blocked', {
    items: [
      { botId: 'b-designer', at: designer.blocked.at - 1 },
      { botId: 'b-designer', at: designer.blocked.at },
    ],
  }) as { dismissed: string[] }
  assert.deepEqual(dupRes.dismissed, [])
  assert.ok(before.bots.find(bot => bot.id === 'b-designer')!.blocked)
  assert.equal((render().team as unknown as typeof before).revision, revisionBefore)

  // Matching `at` clears bot.blocked and bumps revision.
  const okRes = await render().call('dismiss-blocked', { items: [{ botId: 'b-designer', at: designer.blocked.at }] }) as { dismissed: string[] }
  assert.deepEqual(okRes.dismissed, ['b-designer'])
  assert.equal(before.bots.find(bot => bot.id === 'b-designer')!.blocked, undefined)
  assert.ok((render().team as unknown as typeof before).revision > revisionBefore)

  // dismiss-question removes the pending question for the exact sessionId and bumps revision once.
  const revBeforeQ = (render().team as unknown as typeof before).revision
  const qId = (before.questions?.['s-researcher'] as { id?: string } | undefined)?.id
  assert.equal(await render().call('dismiss-question', { sessionId: 'b-researcher', questionId: qId }), true)
  assert.ok(before.questions?.['s-researcher'], 'non-session key does not match state.questions directly')
  assert.equal((render().team as unknown as typeof before).revision, revBeforeQ)

  assert.equal(await render().call('dismiss-question', { sessionId: 's-researcher', questionId: qId }), true)
  assert.equal(before.questions?.['s-researcher'], undefined)
  const revAfterQ = (render().team as unknown as typeof before).revision
  assert.ok(revAfterQ > revBeforeQ)

  // Repeating dismiss-question on an already-cleared session does not bump revision.
  assert.equal(await render().call('dismiss-question', { sessionId: 's-researcher', questionId: qId }), true)
  assert.equal((render().team as unknown as typeof before).revision, revAfterQ)
})
