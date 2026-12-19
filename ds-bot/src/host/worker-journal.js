// Durable SQLite journal for Router + Worker Sessions.
// Stores worker lifecycle state and idempotent action keys inside coordination.sqlite
// so creation, revision, settlement, and primary-thread receipt notes commit atomically.
import { randomUUID } from 'node:crypto'

export const WORKER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS worker_sessions (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    room_id TEXT,
    session_id TEXT UNIQUE,
    status TEXT NOT NULL,
    run_id TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workers_by_bot ON worker_sessions(bot_id);
  CREATE INDEX IF NOT EXISTS workers_by_bot_room ON worker_sessions(bot_id, room_id);
  CREATE TABLE IF NOT EXISTS worker_actions (
    request_id TEXT PRIMARY KEY,
    worker_id TEXT NOT NULL REFERENCES worker_sessions(id) ON DELETE CASCADE
  );
`

export const ACTIVE_WORKER_STATUSES = new Set(['queued', 'starting', 'running', 'stopping'])
export const activeWorker = w => ACTIVE_WORKER_STATUSES.has(w?.status)

export function workerJournal(db, transaction) {
  const hasTable = () => Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_sessions'").get(),
  )
  const read = row => (row ? JSON.parse(row.body) : undefined)
  const get = id => (hasTable() ? read(db.prepare('SELECT body FROM worker_sessions WHERE id=?').get(id)) : undefined)

  const list = (botId, roomId) => {
    if (!hasTable()) return []
    let rows
    if (botId === undefined) {
      rows = db.prepare('SELECT body FROM worker_sessions ORDER BY rowid DESC').all()
    } else if (roomId === undefined) {
      rows = db.prepare('SELECT body FROM worker_sessions WHERE bot_id=? ORDER BY rowid DESC').all(botId)
    } else if (roomId === null || roomId === '') {
      rows = db.prepare('SELECT body FROM worker_sessions WHERE bot_id=? AND room_id IS NULL ORDER BY rowid DESC').all(botId)
    } else {
      rows = db.prepare('SELECT body FROM worker_sessions WHERE bot_id=? AND room_id=? ORDER BY rowid DESC').all(botId, roomId)
    }
    return rows.map(read).filter(Boolean)
  }

  const byRequest = key => (key && hasTable()
    ? read(db.prepare(`SELECT w.body FROM worker_actions a
        JOIN worker_sessions w ON w.id=a.worker_id WHERE a.request_id=?`).get(key))
    : undefined)

  function put(w) {
    w.updatedAt = Date.now()
    db.prepare(`INSERT INTO worker_sessions (id, bot_id, room_id, session_id, status, run_id, body)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        room_id=excluded.room_id,
        session_id=excluded.session_id,
        status=excluded.status,
        run_id=excluded.run_id,
        body=excluded.body`)
      .run(w.id, w.botId, w.roomId ?? null, w.sessionId ?? null, w.status, w.runId, JSON.stringify(w))
    return w
  }

  function once(key, action) {
    return transaction(() => {
      const existing = byRequest(key)
      if (existing) return { worker: existing, created: false }
      const worker = action()
      if (key) db.prepare('INSERT INTO worker_actions (request_id, worker_id) VALUES (?, ?)').run(key, worker.id)
      return { worker, created: true }
    })
  }

  function accept(brief, key) {
    return once(key, () => put({
      ...brief,
      id: `ws_${randomUUID().slice(0, 12)}`,
      runId: randomUUID(),
      status: 'queued',
      createdAt: Date.now(),
      revision: 1,
      runCount: 1,
    }))
  }

  function advance(w) {
    const { edits, report, finishedAt, pendingQuestion, error, candidate, ...current } = w
    let input = Array.isArray(edits) ? edits : []
    if (w.status === 'needs_verification') {
      // Keep the interrupted session log readable, but start fresh so uncertain
      // prior tool state is never silently replayed as trusted context.
      if (w.sessionId) current.previousSessions = [...(w.previousSessions ?? []), w.sessionId]
      delete current.sessionId
      const latest = input.at(-1)
      if (input.length > 1) current.unapplied = [...(w.unapplied ?? []), ...input.slice(0, -1)]
      input = [
        'The prior execution ended with an unknown outcome. Verify current state on disk before acting; do not blindly repeat side effects.',
        ...(latest ? [latest] : []),
      ]
    }
    return put({
      ...current,
      status: 'queued',
      runId: randomUUID(),
      runCount: (w.runCount ?? 1) + 1,
      input,
    })
  }

  function amend(worker, message, key, imOrigin) {
    return once(key, () => {
      const w = get(worker.id)
      if (!w || w.runId !== worker.runId || w.status === 'stopping') {
        throw new Error('Worker changed; check its status first')
      }
      if (JSON.stringify(w.imOrigin ?? null) !== JSON.stringify(imOrigin ?? null)) {
        delete w.imOrigin
      }
      w.revision = (w.revision ?? 1) + 1
      ;(w.edits ??= []).push(message)
      if (!activeWorker(w)) return advance(w)
      if (w.status === 'queued') {
        w.input = [...(w.input ?? []), ...w.edits]
        delete w.edits
      }
      return put(w)
    })
  }

  function change(worker, expected, patch) {
    return transaction(() => {
      const w = get(worker.id)
      if (!w || w.botId !== worker.botId || w.runId !== worker.runId || !expected.includes(w.status)) {
        return undefined
      }
      return put({ ...w, ...patch })
    })
  }

  function settle(worker, report, publish) {
    return transaction(() => {
      const w = get(worker.id)
      if (!w || !activeWorker(w) || w.botId !== worker.botId || w.runId !== worker.runId) return undefined
      if (w.sessionId !== undefined && worker.sessionId !== undefined && w.sessionId !== worker.sessionId) return undefined
      if (w.status === 'stopping' && !['stopped', 'needs_verification'].includes(report.status)) return undefined
      // If follow-up revisions arrived while running and this run ended cleanly, advance immediately.
      if (w.edits?.length && ['completed', 'partial', 'blocked', 'needs_input'].includes(report.status)) {
        return advance(w)
      }
      w.status = report.status
      w.report = report
      if (report.status === 'needs_input' && (report.question || report.summary)) {
        w.pendingQuestion = {
          question: report.question || report.summary,
          ...(Array.isArray(report.options) && report.options.length > 0 ? { options: report.options } : {}),
          askedAt: Date.now(),
        }
      } else {
        delete w.pendingQuestion
      }
      if (report.status === 'failed' && report.errorCode) {
        w.error = { code: report.errorCode, message: report.summary }
      } else {
        delete w.error
      }
      delete w.candidate
      delete w.attachments
      delete w.input
      w.finishedAt = Date.now()
      if (w.status === 'stopped') delete w.edits
      put(w)
      publish?.(w)
      return w
    })
  }

  function forget(id) {
    transaction(() => {
      db.prepare('DELETE FROM worker_actions WHERE worker_id=?').run(id)
      db.prepare('DELETE FROM worker_sessions WHERE id=?').run(id)
    })
  }

  return { get, list, accept, amend, change, settle, forget }
}
