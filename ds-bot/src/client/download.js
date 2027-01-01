// Shared browser download helper for base64-encoded exports (used by both
// Settings → Backup & export and the conversation details drawer).

export function triggerBase64Download({ dataBase64, mime, filename }) {
  if (typeof document === 'undefined' || typeof atob !== 'function') return
  const binary = atob(dataBase64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  const blob = new Blob([bytes], { type: mime || 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  const link = Object.assign(document.createElement('a'), { href: url, download: filename || 'export' })
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
