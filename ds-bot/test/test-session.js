import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService, createUnpublishedSession, replaySessionFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'

export async function createTestSession(t, id, { header, events, meta } = {}) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  const options = { id: SessionId(id), header, meta }
  return events === undefined
    ? createUnpublishedSession(ctx, options)
    : replaySessionFixture(ctx, { ...options, events, eventState: 'snapshot' })
}
