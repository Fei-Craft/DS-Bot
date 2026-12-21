import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { HISTORY_PAGES_MAX, HISTORY_TIMEOUT_MS } from './constants.js'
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

const samePath = (a, b) => within(a, b) && within(b, a)

// A path or digest supplied by a tool carries no authority. The ref must come from
// a user/message event visible to this session, including a relay. The attachment
// service must name this exact file.
export async function receivedAttachmentAtPath(rt, exec, path, botId) {
  const session = exec.agent?.session
  if (typeof session?.id !== 'string' || typeof session.eventAt !== 'function' || rt.botOf(botId) === undefined) return undefined
  const attachments = serviceOf(rt.ctx, 'attachments')
  if (attachments === undefined || typeof rt.dshHome !== 'string' || !isAbsolute(path)) return undefined
  const root = join(rt.dshHome, 'attachments')
  const target = resolve(path)
  const fs = serviceOf(rt.ctx, 'fs')
  const signal = exec.signal === undefined
    ? AbortSignal.timeout(HISTORY_TIMEOUT_MS)
    : AbortSignal.any([exec.signal, AbortSignal.timeout(HISTORY_TIMEOUT_MS)])
  try {
    if (signal.aborted) return undefined
    const realRoot = await realpath(root)
    if (!within(target, root) && !within(target, realRoot)) return undefined
    const realTarget = await realpath(target)
    if (samePath(realTarget, realRoot) || !within(realTarget, realRoot)) return undefined

    const realHostCache = new Map()
    const match = async (blocks) => {
      for (const block of blocks) {
        if (signal.aborted) return undefined
        const kind = block?.type
        const ref = block?.attachment
        if ((kind !== 'file' && kind !== 'image') || typeof ref?.attachmentId !== 'string') continue
        const hostPath = kind === 'image' ? attachments.imageHostPath?.(ref) : attachments.fileHostPath?.(ref)
        if (typeof hostPath !== 'string' || !isAbsolute(hostPath)) continue
        // A differently mapped execution world cannot verify its file against this host path.
        if (typeof fs?.processPathFromHostPath === 'function') {
          const mapped = fs.processPathFromHostPath(hostPath)
          if (typeof mapped !== 'string' || !isAbsolute(mapped) || !samePath(resolve(mapped), resolve(hostPath))) continue
        }
        const resolvedHost = resolve(hostPath)
        if (!within(resolvedHost, root) && !within(resolvedHost, realRoot)) continue
        let realHostPath
        if (samePath(resolvedHost, target)) {
          realHostPath = realTarget
        } else if (realHostCache.has(resolvedHost)) {
          realHostPath = realHostCache.get(resolvedHost)
        } else {
          realHostPath = await realpath(hostPath).catch(() => undefined)
          realHostCache.set(resolvedHost, realHostPath)
        }
        if (realHostPath !== undefined && samePath(realTarget, realHostPath)) return { kind, ref }
      }
      return undefined
    }
    const verify = async (found) => {
      if (signal.aborted || rt.botOf(botId) === undefined) return undefined
      if (!(await lstat(target)).isFile() || !samePath(await realpath(target), realTarget)) return undefined
      return signal.aborted || rt.botOf(botId) === undefined ? undefined : found
    }

    const nodes = session.surface?.nodes ?? []
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      if (signal.aborted) return undefined
      const found = await match(receivedBlocks(session.eventAt(nodes[index])))
      if (found !== undefined) return await verify(found)
    }
    // Registered threads can look up uploads hidden by current-part compaction
    // and then previous parts, within any inherited cut-off and one shared page budget.
    const group = rt.groupOwners?.get(session.id)
    if (group?.botId !== botId && rt.selfOf(session.id) !== botId) return undefined
    let remainingPages = HISTORY_PAGES_MAX
    for (const part of [{ sessionId: session.id }, ...earlierParts(rt, session.id, botId)]) {
      if (remainingPages <= 0) {
        rt.warn?.('ds-bot: received attachment lookup hit %d-page history budget on %s', HISTORY_PAGES_MAX, session.id)
        break
      }
      const read = {}
      for await (const event of rt.eventsBackwards(part.sessionId, signal, remainingPages, read, part.throughSeq)) {
        if (signal.aborted) return undefined
        if (Number.isInteger(part.throughSeq) && (!Number.isInteger(event?.seq) || event.seq > part.throughSeq)) continue
        const found = await match(receivedBlocks(event))
        if (found !== undefined) return await verify(found)
      }
      const used = Number.isInteger(read.pages) && read.pages >= 0
        ? read.pages
        : (read.capped === true ? remainingPages : 1)
      remainingPages -= used
      if (read.capped === true && remainingPages <= 0) {
        rt.warn?.('ds-bot: received attachment lookup hit %d-page history budget on %s', HISTORY_PAGES_MAX, session.id)
        break
      }
    }
  } catch {
    if (exec.signal?.aborted !== true && signal.aborted) {
      rt.warn?.('ds-bot: received attachment lookup timed out on %s', session.id)
    }
    // An unavailable history, path, or service provides no authorization.
  }
  return undefined
}
