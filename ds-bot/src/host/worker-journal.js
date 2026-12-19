// The foreground is never a parent wait. A Worker has a durable brief, an execution
// lease, and a return address, but no row in the legacy task scheduler.
import { randomUUID } from 'node:crypto'

export const WORKER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS worker_sessions (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, session_id TEXT UNIQUE,
    status TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE, body TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workers_by_bot ON worker_sessions(bot_id);
  CREATE TABLE IF NOT EXISTS worker_actions (
    request_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES worker_sessions(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS worker_room_receipts (
    run_id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES worker_sessions(id) ON DELETE CASCADE, body TEXT NOT NULL
  );`

export const activeWorker = w => ['queued', 'starting', 'running', 'stopping'].includes(w?.status)

export function workerJournal(db, transaction) {
  // A read-only window can precede the first writer that installs the additive tables.
  const available = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_sessions'").get()
  const read = row => row && JSON.parse(row.body)
  const get = id => available ? read(db.prepare('SELECT body FROM worker_sessions WHERE id=?').get(id)) : undefined
  const list = botId => !available ? [] : (botId === undefined
    ? db.prepare('SELECT body FROM worker_sessions ORDER BY rowid DESC').all()
    : db.prepare('SELECT body FROM worker_sessions WHERE bot_id=? ORDER BY rowid DESC').all(botId)).map(read)
  const byRequest = key => key && read(db.prepare(`SELECT body FROM worker_actions a
    JOIN worker_sessions w ON w.id=a.worker_id WHERE a.request_id=?`).get(key))

  function put(w) {
    w.updatedAt = Date.now()
    db.prepare(`INSERT INTO worker_sessions (id,bot_id,session_id,status,run_id,body)
      VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      session_id=excluded.session_id, status=excluded.status, run_id=excluded.run_id, body=excluded.body`)
      .run(w.id, w.botId, w.sessionId ?? null, w.status, w.runId, JSON.stringify(w))
    return w
  }
  function once(key, action) {
    return transaction(() => {
      const existing = byRequest(key)
      if (existing) return { worker: existing, created: false }
      const worker = action()
      if (key) db.prepare('INSERT INTO worker_actions VALUES (?,?)').run(key, worker.id)
      return { worker, created: true }
    })
  }
  function accept(brief, key) {
    return once(key, () => put({
      ...brief, id: `ws_${randomUUID()}`, runId: randomUUID(), status: 'queued',
      createdAt: Date.now(), revision: 1, runCount: 1,
    }))
  }
  function acceptBatch(briefs, key) {
    return transaction(() => {
      const existing = byRequest(key)
      if (existing) return { created: false, workers: list(existing.botId).filter(w => w.batchId === existing.batchId) }
      const batchId = randomUUID()
      const workers = briefs.map((brief, index) => accept({ ...brief, batchId, delivery: 'aggregate' }, index ? undefined : key).worker)
      return { created: true, workers }
    })
  }
  function advance(w) {
    const { edits, report, finishedAt, ...current } = w
    if (w.batchClosed) current.delivery = 'direct'
    let input = edits
    if (w.status === 'needs_verification' || w.status === 'stopped') {
      // DSH can put a previously interrupted request next to a new follow-up.
      // Keep the old log inspectable, but never resume it as executable context.
      if (w.sessionId) current.previousSessions = [...w.previousSessions ?? [], w.sessionId]
      delete current.sessionId
      input = [
        'The prior execution ended with an unknown outcome. Check existing effects first. Do not repeat earlier actions without explicit authorization.',
        edits.at(-1),
      ]
      if (edits.length > 1) current.unapplied = [...w.unapplied ?? [], ...edits.slice(0, -1)]
    }
    return put({ ...current, status: 'queued', runId: randomUUID(), runCount: w.runCount + 1, input })
  }
  function amend(worker, message, key, imOrigin, expectedRevision) {
    return once(key, () => {
      const w = get(worker.id)
      if (!w || w.runId !== worker.runId || w.status === 'stopping'
        || (expectedRevision !== undefined && expectedRevision !== w.revision)) throw new Error('Worker changed; check its status first')
      // Mixing two channels must not export material from a private edit.
      if (JSON.stringify(w.imOrigin) !== JSON.stringify(imOrigin)) delete w.imOrigin
      w.revision++
      ;(w.edits ??= []).push(message)
      if (!activeWorker(w)) return advance(w)
      if (w.status === 'queued') {
        w.input = [...w.input, ...w.edits]
        delete w.edits
      }
      return put(w)
    })
  }
  function change(worker, expected, patch) {
    return transaction(() => {
      const w = get(worker.id)
      if (!w || w.botId !== worker.botId || w.runId !== worker.runId || !expected.includes(w.status)) return undefined
      return put({ ...w, ...patch })
    })
  }
  function settle(worker, report, publish) {
    return transaction(() => {
      const w = get(worker.id)
      if (!activeWorker(w) || w.botId !== worker.botId || w.runId !== worker.runId || w.sessionId !== worker.sessionId) return undefined
      if (w.status === 'stopping' && !['stopped', 'needs_verification'].includes(report.status)) return undefined
      // Never launch another execution on an uncertain previous side effect.
      if (w.edits?.length && ['completed', 'reported', 'partial', 'needs_input'].includes(report.status)) return advance(w)
      w.status = report.status
      w.report = {
        ...report,
        execution: report.status === 'needs_input' ? 'waiting' : report.status === 'stopped' ? 'stopped'
          : report.status === 'needs_verification' ? 'unknown' : report.status === 'failed' ? 'failed' : 'completed',
        outcome: report.status === 'completed' ? 'success' : ['partial', 'failed'].includes(report.status) ? report.status : 'unknown',
        confidence: report.measured ? 'verified' : report.errors ? 'contradicted'
          : report.reported ? 'self_reported' : 'unverified',
      }
      delete w.candidate
      delete w.attachments
      w.finishedAt = Date.now()
      delete w.input
      if (w.status === 'stopped') delete w.edits
      put(w)
      // The last finisher publishes exactly once, in the same transaction as
      // all member seals. Requests for input do not close the batch.
      if (w.batchId && !w.batchClosed && w.status !== 'needs_input') {
        const siblings = list(w.botId).filter(other => other.batchId === w.batchId)
        if (siblings.every(other => !activeWorker(other) && other.status !== 'needs_input')) {
          for (const sibling of siblings) put({ ...sibling, batchClosed: true })
          w.batchClosed = true
          publish(w, siblings.reverse())
        }
      } else if (w.roomId) {
        db.prepare('INSERT INTO worker_room_receipts VALUES (?,?,?)').run(w.runId, w.id, JSON.stringify(w))
      } else {
        publish(w)
      }
      return w
    })
  }
  function forget(id) {
    transaction(() => {
      db.prepare('DELETE FROM worker_actions WHERE worker_id=?').run(id)
      db.prepare('DELETE FROM worker_sessions WHERE id=?').run(id)
    })
  }
  const pendingRooms = () => db.prepare('SELECT body FROM worker_room_receipts ORDER BY rowid').all().map(read)
  const ackRoom = runId => db.prepare('DELETE FROM worker_room_receipts WHERE run_id=?').run(runId)
  return { get, list, accept, acceptBatch, amend, change, settle, forget, pendingRooms, ackRoom }
}
