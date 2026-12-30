// On-demand chunked download helper for Bot-presented files in group/earlier rows.
// Separated from user-message.js so desktop cold-start JS never pulls shared/file-chunks.js
// until a user actually clicks a presented file download fallback.
import { fileChunks } from '../shared/file-chunks.js'
import { call } from './api.js'

export async function savePresentedFile(target) {
  const parts = []
  let saved
  for await (const part of fileChunks(call, target)) { parts.push(part.data); saved = part }
  const url = URL.createObjectURL(new Blob(parts, { type: saved.mime }))
  const link = Object.assign(document.createElement('a'), { href: url, download: saved.name })
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
