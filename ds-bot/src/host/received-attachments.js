import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { HISTORY_TIMEOUT_MS } from './constants.js'
import { within } from './folders.js'
import { serviceOf } from './services.js'

function receivedBlocks(event) {
  if (event?.type !== 'user/message') return []
  const content = event.data?.content
  return Array.isArray(content) ? content : []
}

function earlierParts(rt, sessionId, botId) {
  const group = rt.groupOwners?.get(sessionId)
  const parts = group?.botId === botId
    ? rt.partsOf(botId, group.roomId)
    : rt.selfOf(sessionId) === botId ? rt.partsOfThread(botId, sessionId) : []
  const index = parts.findIndex(part => part.sessionId === sessionId)
  return index > 0 ? parts.slice(0, index).reverse() : []
}

// A path or digest supplied by a tool carries no authority. The ref must come from
// a user/message event visible to this session, including a relay. The attachment
// service must name this exact file.
export async function receivedAttachmentAtPath(rt, exec, path, botId) {
  const session = exec.agent?.session
  if (typeof session?.id !== 'string' || typeof session.eventAt !== 'function' || rt.botOf(botId) === undefined) return undefined
  const attachments = serviceOf(rt.ctx, 'attachments')
  if (attachments === undefined || typeof rt.dshHome !== 'string') return undefined
  const root = join(rt.dshHome, 'attachments')
  if (!isAbsolute(path) || resolve(path) !== path || path === root || !within(path, root)) return undefined

  const fs = serviceOf(rt.ctx, 'fs')
  const match = (blocks) => {
    for (const block of blocks) {
      const kind = block?.type
      const ref = block?.attachment
      if ((kind !== 'file' && kind !== 'image') || typeof ref?.attachmentId !== 'string') continue
      const hostPath = kind === 'image' ? attachments.imageHostPath?.(ref) : attachments.fileHostPath?.(ref)
      // A differently mapped execution world cannot verify the host file by this path.
      if (hostPath === path && (typeof fs?.processPathFromHostPath !== 'function' || fs.processPathFromHostPath(hostPath) === path)) {
        return { kind, ref }
      }
    }
    return undefined
  }
  const signal = exec.signal === undefined
    ? AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    : AbortSignal.any([exec.signal, AbortSignal.timeout(HISTORY_TIMEOUT_MS)])
  const verify = async (found) => {
    if (found === undefined || signal.aborted || rt.botOf(botId) === undefined) return undefined
    if (await realpath(path) !== path || !(await stat(path)).isFile()) return undefined
    return signal.aborted || rt.botOf(botId) === undefined ? undefined : found
  }
  try {
    for (const seq of session.surface?.nodes ?? []) {
      if (signal.aborted) return undefined
      const found = match(receivedBlocks(session.eventAt(seq)))
      if (found !== undefined) return await verify(found)
    }
    // Subagents can use their own visible uploads. Only a registered thread
    // can extend that scope to previous parts, within any inherited cut-off.
    for (const part of earlierParts(rt, session.id, botId)) {
      for await (const event of rt.eventsBackwards(part.sessionId, signal, undefined, undefined, part.throughSeq)) {
        if (signal.aborted) return undefined
        if (Number.isInteger(part.throughSeq) && (!Number.isInteger(event?.seq) || event.seq > part.throughSeq)) continue
        const found = match(receivedBlocks(event))
        if (found !== undefined) return await verify(found)
      }
    }
  } catch {
    // An unavailable history, path, or service provides no authorization.
  }
  return undefined
}
