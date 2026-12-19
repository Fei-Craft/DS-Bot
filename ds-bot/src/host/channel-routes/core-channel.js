// Core client channel routes: state snapshot, preferences, question/view cards, staging, and send.
import { randomUUID } from 'node:crypto'
import { failError } from '../errors.js'

const throwFailure = (res) => {
  throw failError(res?.error?.message ?? 'Request failed', res?.error?.code ?? 'bot/error', res?.error?.details)
}

export function registerCoreChannelRoutes(register, rt, ctx, helpers) {
  const { state } = rt
  const {
    view,
    liveAnswer,
    modelsKey,
    setUiLocale,
    setPrefs,
    resolveUserQuestionWait,
    staged,
    stagedFiles,
    stagedUploads,
    pruneStaged,
    decodeCanonicalBase64,
    sanitizeFileName,
    resolveSendTarget,
    confirmSendForHttp,
    isConfirmedDurableNow,
    notifySendConfirmed,
    unconfirmedSendFailure,
    STAGED_TYPES,
    STAGED_MS,
    STAGED_FILE_MAX,
  } = helpers

  register('channel-core', {
    state: {
      readOnly: true,
      handler: async ({ body, remote, readOnly }) => {
        if (typeof body.locale === 'string' && /^[a-z]{2,3}(-[\w-]+)?$/i.test(body.locale)) setUiLocale(body.locale)
        if (readOnly === undefined) await rt.bootstrap()
        await rt.prepareStateCatalog()
        await rt.loadSecrets()
        const answer = liveAnswer()
        const { api: _, telemetryPrompt: _tp, releaseNotes: _rn, userQuestions: _uq, sessionQueues: _sq, sideAppOpens: _sao, corruptSessions: _cs, ...remoteLive } = answer.value
        const liveValue = remote
          ? {
            ...remoteLive,
            ...(Array.isArray(remoteLive.work?.approvals)
              ? {
                work: {
                  ...remoteLive.work,
                  approvals: remoteLive.work.approvals.map(({ alwaysAllow: _aa, ...entry }) => entry),
                },
              }
              : {}),
          }
          : answer.value
        if (body.since === state.revision && (body.models === undefined || body.models === modelsKey())) {
          if (body.live === answer.key) return { revision: state.revision, unchanged: true, liveKey: answer.key }
          return { revision: state.revision, unchanged: true, liveKey: answer.key, ...liveValue }
        }
        // A phone asks for photos by reference and fetches each once (`avatar`).
        const out = { ...view(), liveKey: answer.key, ...liveValue }
        return body.avatars === 'ref' ? rt.slimAvatars(out) : out
      },
    },
    'set-prefs': {
      readOnly: false,
      handler: async ({ body, remote, requests }) => {
        await rt.load()
        await setPrefs(body, requests, { remote })
        return state.prefs
      },
    },
    'answer-question': {
      readOnly: false,
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string') throw failError('Nothing to send', 'bot/invalid')
        await rt.load()
        return rt.answerQuestion(body.sessionId, body.questionId, body.answer)
      },
    },
    'view-reply': {
      readOnly: false,
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string') throw failError('Nothing to send', 'bot/invalid')
        await rt.load()
        return rt.answerView(body.sessionId, body.viewId, body.action, body.values)
      },
    },
    'dismiss-question': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        if (rt.own(state.questions, body.sessionId) !== undefined) {
          const card = state.questions[body.sessionId]
          rt.closeCard(body.sessionId, card, 'dismissed')
          delete state.questions[body.sessionId]
          resolveUserQuestionWait({
            sessionId: body.sessionId,
            kind: 'question',
            cardId: card?.id,
            status: 'cancelled',
            resolution: { dismissed: true },
          })
          await rt.save()
        }
        return true
      },
    },
    'dismiss-view': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        if (rt.own(state.views, body.sessionId) !== undefined) {
          const card = state.views[body.sessionId]
          rt.closeCard(body.sessionId, card, 'dismissed')
          delete state.views[body.sessionId]
          resolveUserQuestionWait({
            sessionId: body.sessionId,
            kind: 'view',
            cardId: card?.id,
            status: 'cancelled',
            resolution: { dismissed: true },
          })
          await rt.save()
        }
        return true
      },
    },
    // A photo for the next `send`, one per call: a phone's link carries a few MB per
    // message, so photos travel one by one and the message names them.
    'stage-image': {
      readOnly: false,
      handler: ({ body, meta }) => {
        const mediaType = String(body.mediaType ?? '')
        const data = typeof body.data === 'string' ? body.data : ''
        if (!STAGED_TYPES.has(mediaType)) throw failError('This is not a photo DS Bot can send', 'bot/invalid')
        const hostImageMax = ctx.get?.('attachments')?.imageLimits?.maxImageBytes
        const maxBytes = Number.isFinite(hostImageMax) && hostImageMax > 0
          ? Math.min(hostImageMax, STAGED_FILE_MAX)
          : STAGED_FILE_MAX
        const decoded = decodeCanonicalBase64(data, maxBytes, { allowEmpty: false })
        if (decoded.tooLarge) {
          const label = maxBytes >= 1024 * 1024
            ? `${Math.round((maxBytes / (1024 * 1024)) * 10) / 10} MB`
            : `${Math.max(1, Math.round(maxBytes / 1024))} KB`
          throw failError(`This file is too large to send (max ${label})`, 'bot/refused')
        }
        if (decoded.invalid) throw failError('This is not a photo DS Bot can send', 'bot/invalid')
        const name = body.name === undefined ? '' : sanitizeFileName(body.name)
        const now = Date.now()
        const byteLength = data.length
        pruneStaged(staged, byteLength, now)
        const id = randomUUID()
        staged.set(id, { mediaType, data, byteLength, ...(name ? { name } : {}), at: now, ownerId: stagedUploads.resolveOwner(meta) })
        return { id }
      },
    },
    // Hold a file for the next `send` until `sendUser` resolves the receiving
    // Session and stages it through DSH's fileUploads.
    'stage-file': {
      readOnly: false,
      handler: ({ body, meta }) => {
        if (typeof ctx.get?.('fileUploads')?.uploadStream !== 'function') {
          throw failError('File uploads are not available on this host', 'bot/refused')
        }
        const name = sanitizeFileName(body.name)
        const data = typeof body.data === 'string' ? body.data : null
        if (name === '' || data === null) {
          throw failError('This is not a file DS Bot can send', 'bot/invalid')
        }
        const decoded = decodeCanonicalBase64(data, STAGED_FILE_MAX, { allowEmpty: true })
        if (decoded.tooLarge) throw failError('This file is too large to send (max 16 MB)', 'bot/refused')
        if (decoded.invalid) throw failError('This is not a file DS Bot can send', 'bot/invalid')
        const now = Date.now()
        pruneStaged(stagedFiles, decoded.bytes.length, now)
        const id = randomUUID()
        stagedFiles.set(id, { name, bytes: decoded.bytes, byteLength: decoded.bytes.length, at: now, ownerId: stagedUploads.resolveOwner(meta) })
        return { id }
      },
    },
    send: {
      readOnly: false,
      handler: async ({ body, signal, remote, meta }) => {
        const text = String(body.text ?? '').trim()
        const ids = Array.isArray(body.images) ? body.images.map(String) : []
        const fileIds = Array.isArray(body.files) ? body.files.map(String) : []
        if ((text === '' && ids.length === 0 && fileIds.length === 0) || typeof body.sessionId !== 'string') {
          throw failError('Nothing to send', 'bot/invalid')
        }
        if (new Set(ids).size !== ids.length || new Set(fileIds).size !== fileIds.length) {
          throw failError('Duplicate attachment reference', 'bot/invalid')
        }
        const callerRequestId = typeof body.requestId === 'string' && body.requestId.trim() !== '' ? body.requestId.trim() : undefined
        const requestId = callerRequestId ?? randomUUID()
        const freshAttempt = body.fresh === true
          && callerRequestId !== undefined
          && !callerRequestId.startsWith('im:')
          && !callerRequestId.startsWith('api:')
        const mode = body.mode === 'steer' ? 'steer' : 'queue'
        const ownerId = stagedUploads.resolveOwner(meta)
        stagedUploads.sweep(Date.now())
        const images = ids.map(id => {
          const entry = staged.get(id)
          return entry !== undefined && stagedUploads.ownerMatches(entry, ownerId) ? entry : undefined
        })
        const missingImage = images.some(entry => entry === undefined)
        const files = fileIds.map(id => {
          const entry = stagedFiles.get(id)
          return entry !== undefined && stagedUploads.ownerMatches(entry, ownerId) ? entry : undefined
        })
        const missingFile = files.some(entry => entry === undefined)
        if (missingImage || missingFile) {
          if (callerRequestId !== undefined) {
            await rt.load()
            const targetSessionId = resolveSendTarget(body.sessionId)
            const admittedBefore = await rt.findAdmittedForSend?.({
              ref: body.sessionId,
              sessionId: targetSessionId,
              requestId: callerRequestId,
              callerSupplied: true,
            })
            if (admittedBefore?.admitted === true) {
              const confirmed = await confirmSendForHttp(
                {
                  sessionId: admittedBefore.sessionId,
                  requestId: admittedBefore.requestId ?? callerRequestId,
                  durable: admittedBefore.durable === true,
                  userMessage: admittedBefore.userMessage === true,
                },
                callerRequestId,
                body.sessionId,
                signal,
                { remote },
              )
              if (isConfirmedDurableNow(confirmed)) {
                notifySendConfirmed(confirmed, callerRequestId)
                return true
              }
              throwFailure(unconfirmedSendFailure(confirmed, callerRequestId))
            }
          }
          throw missingImage
            ? failError('A photo did not arrive. Send it again.', 'bot/stale')
            : failError('A file did not arrive. Send it again.', 'bot/stale')
        }
        // Claim entries before awaiting so concurrent duplicate sends cannot replay them.
        const claimedImages = ids.map((id, i) => [id, images[i]])
        const claimedFiles = fileIds.map((id, i) => [id, files[i]])
        for (const id of ids) staged.delete(id)
        for (const id of fileIds) stagedFiles.delete(id)
        const disposeClaimed = () => {
          for (const [, entry] of claimedImages) entry.dispose?.()
          for (const [, entry] of claimedFiles) entry.dispose?.()
        }
        const restoreClaimed = () => {
          const now = Date.now()
          for (const [id, entry] of claimedImages) {
            if (entry.at >= now - STAGED_MS && !staged.has(id)) {
              pruneStaged(staged, entry.path ? 0 : (entry.byteLength ?? entry.data?.length ?? 0), now)
              staged.set(id, entry)
            } else {
              entry.dispose?.()
            }
          }
          for (const [id, entry] of claimedFiles) {
            if (entry.at >= now - STAGED_MS && !stagedFiles.has(id)) {
              pruneStaged(stagedFiles, entry.path ? 0 : (entry.byteLength ?? entry.bytes?.length ?? 0), now)
              stagedFiles.set(id, entry)
            } else {
              entry.dispose?.()
            }
          }
        }
        let delivered
        try {
          await rt.load()
          const imageBlocks = await Promise.all(images.map(async (entry) => ({
            type: 'image',
            mediaType: entry.mediaType,
            data: await stagedUploads.loadStagedImage(entry),
            ...(entry.name ? { name: entry.name } : {}),
          })))
          const rawTimeZone = typeof body.timeZone === 'string' ? body.timeZone.trim() : ''
          delivered = await rt.sendUser({
            sessionId: body.sessionId,
            requestId,
            callerSupplied: callerRequestId !== undefined,
            freshAttempt,
            ownerComposer: meta?.ownerComposer === true,
            mode,
            ...(rawTimeZone !== '' ? { timeZone: rawTimeZone } : {}),
            content: [
              ...(text === '' ? [] : [{ type: 'text', text }]),
              ...imageBlocks,
            ],
            ...(files.length > 0 ? { files } : {}),
          })
        } catch (error) {
          restoreClaimed()
          throw error
        }
        // Once DSH accepts the prompt, the attachments belong to that admitted message and
        // must not be restored to staging even if durability confirmation subsequently fails.
        // Restore only when the prompt was already admitted earlier or deferred before prompt.
        if (delivered?.alreadyAdmitted === true || delivered?.deferred === true) {
          restoreClaimed()
        } else {
          disposeClaimed()
        }
        if (delivered?.deferred === true) {
          throw failError('The message could not be confirmed saved to disk. Retry with the same requestId.', 'bot/unavailable', { requestId: callerRequestId ?? requestId })
        }
        const confirmed = await confirmSendForHttp(delivered, requestId, body.sessionId, signal, { remote })
        if (!isConfirmedDurableNow(confirmed)) {
          throwFailure(unconfirmedSendFailure(confirmed, callerRequestId ?? requestId))
        }
        notifySendConfirmed(confirmed, callerRequestId)
        return true
      },
    },
  })
}
