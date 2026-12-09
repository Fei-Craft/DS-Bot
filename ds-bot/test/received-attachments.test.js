import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { receivedAttachmentAtPath } from '../src/host/received-attachments.js'

test('#3542 R2: received attachment paths work with an alias above the data directory', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-attachment-alias-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const storage = join(base, 'storage')
  const alias = join(base, 'alias')
  mkdirSync(storage)
  symlinkSync(storage, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const dshHome = join(alias, 'dsh')
  const hostPath = join(dshHome, 'attachments', 'v1', 'upload')
  mkdirSync(dirname(hostPath), { recursive: true })
  writeFileSync(hostPath, 'attachment fixture')
  const ref = { attachmentId: 'fixture', name: 'report.txt' }
  const owner = { id: 'writer' }
  const session = {
    id: 'writer-chat',
    surface: { nodes: [1] },
    eventAt: () => ({ type: 'user/message', data: { content: [{ type: 'file', attachment: ref }] } }),
  }
  const rt = {
    dshHome,
    ctx: { get: name => name === 'attachments' ? { fileHostPath: item => item === ref ? hostPath : undefined } : undefined },
    botOf: id => id === owner.id ? owner : undefined,
    selfOf: id => id === session.id ? owner.id : undefined,
    partsOfThread: () => [],
    async* eventsBackwards() {},
  }
  const exec = { agent: { id: session.id, session } }
  const physicalPath = realpathSync.native(hostPath)
  const received = path => receivedAttachmentAtPath(rt, exec, path, owner.id)
  assert.deepEqual(await Promise.all([received(hostPath), received(physicalPath)]), [
    { kind: 'file', ref }, { kind: 'file', ref },
  ], 'the service path and its physical spelling identify the same received file')

  const link = join(dirname(hostPath), 'upload-link')
  try {
    symlinkSync(physicalPath, link, 'file')
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error
    t.diagnostic('Creating file links requires privileges unavailable on this Windows host.')
    return
  }
  assert.equal(await received(link), undefined, 'the leaf must be a regular file')
})
