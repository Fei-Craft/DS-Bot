// Local execution trace. Only protocol enums, counts and opaque correlation keys leave the hooks.
import { createHmac, randomBytes } from 'node:crypto'
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { usageChunk } from './usage.js'

const choice = (value, allowed) => allowed.includes(value) ? value : undefined
const integer = value => Number.isSafeInteger(value) ? value : undefined
const tools = ['delegate_work', 'ask_back', 'answer_work', 'cancel_work', 'list_bots', 'read', 'edit', 'write', 'bash', 'run_code']
const workRef = value => typeof value === 'string' && /^W\d+$/.test(value) ? value : undefined
const roles = ['user', 'assistant', 'tool', 'system', 'developer']

function writer(home) {
  const dir = join(home, 'logs')
  const path = join(dir, 'turn-trace.jsonl')
  let pending = []
  let dropped = 0
  let writing
  let warned = false
  async function drain() {
    await mkdir(dir, { recursive: true })
    while (pending.length) {
      const batch = pending.splice(0)
      if (dropped) batch.push(JSON.stringify({ time: Date.now(), event: 'dropped', count: dropped }))
      dropped = 0
      const size = await stat(path).then(file => file.size, error => { if (error.code !== 'ENOENT') throw error; return 0 })
      if (size >= 4 * 1024 * 1024) await rename(path, `${path}.1`)
      await appendFile(path, batch.join('\n') + '\n', { mode: 0o600 })
    }
  }
  function start() {
    writing = drain().catch(() => {
      pending = []
      if (!warned) console.error('[ds-bot] Could not write local turn trace')
      warned = true
    }).finally(() => { writing = undefined; if (pending.length) start() })
  }
  return {
    add(row) {
      if (pending.length >= 512) { dropped++; return }
      pending.push(JSON.stringify({ time: Date.now(), ...row }))
      if (!writing) start()
    },
    async flush() { while (writing) await writing },
  }
}

export function install(rt) {
  if (rt.config.diagnosticsFile === false) return
  const log = writer(rt.home)
  const key = randomBytes(32)
  const tag = value => typeof value === 'string' && value ? createHmac('sha256', key).update(value).digest('hex').slice(0, 20) : undefined
  const turns = new Map()
  const row = (state, event, fields) => log.add({ session: state.session, turn: state.turn, step: state.step, request: state.request || undefined, event, ...fields })
  rt.traceDelegation = (sessionId, callId, outcome, { target, requestKey, work, ref, exchange } = {}) => {
    try {
      const state = turns.get(sessionId)
      if (state) row(state, 'delegation', {
        outcome, call: tag(callId), target: tag(target), requestKey: tag(requestKey),
        work: tag(work), ref: workRef(ref), exchange: tag(exchange),
      })
    } catch { /* diagnostics cannot interrupt delegation */ }
  }
  function observe(session, event) {
    const id = session?.id
    const d = event.data ?? {}
    if (event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace') return
    if (event.type === 'turn/start' && rt.isBotSession?.(id) && rt.readOnly?.() === undefined) {
      turns.set(id, { session: tag(id), turn: integer(d.turn), nextRequest: 0 })
    }
    const state = turns.get(id)
    if (!state) return
    switch (event.type) {
      case 'user/message': {
        const s = d.source ?? {}
        if (s.kind === 'user') state.userMessage = d.id
        row(state, 'input', {
          seq: integer(event.seq), message: tag(d.id),
          kind: choice(s.kind, ['user', 'bot', 'time-context', 'runtime-context', 'ds-bot-memory-update', 'ds-bot-memory-recall']) ?? 'other',
          role: choice(s.role, ['request', 'reply', 'report', 'continue', 'room', 'answer', 'ask_back']),
          work: tag(s.coordWorkId), replyTo: tag(s.replyTo), ref: workRef(s.workRef),
          exchange: tag(s.exchangeId), sender: tag(s.senderSessionId),
        })
        break
      }
      case 'step/start':
        state.step = integer(d.step)
        state.request = undefined
        break
      case 'llm/retry-started':
        state.request = undefined
        break
      case 'tool/call':
        row(state, 'tool-call', { call: tag(d.callId), tool: choice(d.name, tools) ?? 'other', toolKey: tag(d.name) })
        break
      case 'tool/result':
        row(state, 'tool-result', {
          call: tag(d.message?.toolCallId ?? d.message?.source?.callId ?? d.callId),
          failed: d.message?.isError === true || d.isError === true || d.error !== undefined,
        })
        break
      case 'assistant/message': {
        const chunks = Array.isArray(d.stream) ? d.stream : []
        const finish = chunks.findLast(frame => frame?.chunk?.type === 'finish')?.chunk
        const usage = d.usage ?? usageChunk(chunks)
        const blocks = Array.isArray(d.message?.content) ? d.message.content : []
        const step = integer(d.step) ?? state.step
        const turn = integer(d.turn) ?? state.turn
        const request = step !== undefined && step === state.step && turn === state.turn ? state.request : undefined
        row(state, 'response', {
          step, turn, request, requestObserved: request !== undefined,
          finish: choice(finish?.reason?.kind, ['stop', 'tool-calls', 'length', 'error', 'aborted', 'content-filter']),
          text: blocks.some(b => b?.type === 'text'), toolCalls: blocks.filter(b => b?.type === 'tool-call').length,
          inputTokens: integer(usage?.inputTokens), cacheReadTokens: integer(usage?.cacheReadTokens),
          cacheWriteTokens: integer(usage?.cacheWriteTokens), outputTokens: integer(usage?.outputTokens),
        })
        break
      }
      case 'turn/end': row(state, 'end', { reason: choice(d.reason?.kind, ['completed','aborted','error','failed']) }); turns.delete(id); break
    }
  }
  rt.ctx.on('session/event', (session, event) => { try { observe(session, event) } catch { /* diagnostics cannot interrupt a turn */ } })
  rt.ctx.on('llm/stream', (options, next) => {
    try {
      const state = turns.get(rt.originalSessionId?.(options) ?? options.sessionId)
      if (state && options.purpose === undefined && !rt.ownRequest?.(options)) {
        state.request = undefined
        const request = ++state.nextRequest
        const messages = Array.isArray(options.messages) ? options.messages : []
        const names = (options.tools ?? []).map(tool => tool?.name).filter(name => typeof name === 'string').sort()
        const match = state.userMessage ? messages.findLastIndex(msg => msg?.id === state.userMessage) : undefined
        row(state, 'request', {
          request,
          modelKey: tag(JSON.stringify([options.provider, options.model, options.reasoningEffort])),
          toolSet: tag(JSON.stringify(names)), toolCount: names.length, delegateAvailable: names.includes('delegate_work'),
          toolChoice: choice(options.toolChoice, ['auto', 'none', 'required']), messageCount: messages.length,
          userMessage: tag(state.userMessage), userIndex: match,
          tailRoles: messages.slice(-8).map(msg => choice(msg?.role, roles) ?? 'other'),
        })
        if (state.step !== undefined) state.request = request
      }
    } catch { /* preserve request dispatch even for unfamiliar option shapes */ }
    return next()
  })
  const off = rt.onWorkSettled?.(({ work, outcome }) => {
    if (work && rt.readOnly?.() === undefined) log.add({ event: 'work-settled', session: tag(work.sessionId), work: tag(work.workId), parent: tag(work.parentWorkId), ref: workRef(work.workRef), outcome: choice(outcome, ['done','failed','stopped','cancelled']) })
  })
  rt.ctx.effect(() => async () => {
    off?.()
    turns.clear()
    await log.flush()
  }, 'ds-bot: local turn trace')
}
