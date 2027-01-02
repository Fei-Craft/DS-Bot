// The tool's primary argument (rt.callDetail hands detail.code over verbatim:
// file_path for write-like tools, the command line for shells, a URL for
// fetchers; a JSON body is the legacy fallback), shortened for IM card budgets.
// Only a pure path — no whitespace, on path syntax — may lose its head
// segments: a command line like `/bin/sh -c "rm -rf …"` carries its meaning in
// the tail, and cutting to the last segments could hide the dangerous verb, so
// a value with whitespace is kept whole (the card shortens it for display, the
// full text stays readable in the plain-message detail). Returns '' when
// absent.
export const approvalDetailPath = (entry) => {
  try {
    const code = entry?.detail?.code
    if (typeof code !== 'string' || code.length === 0) return ''
    let value
    if (code.trim().startsWith('{')) {
      // Parse the legacy JSON body so the top-level file_path wins over nested
      // fields (edits[].file_path) and escaped quotes unescape correctly.
      try {
        const parsed = JSON.parse(code)
        value = typeof parsed?.file_path === 'string' ? parsed.file_path : ''
      } catch { value = '' }
    } else {
      value = code.trim()
    }
    if (value === '') return ''
    if (/\s/.test(value)) return value
    return /^(\/|~|[A-Za-z]:\\)/.test(value)
      ? value.split(/[\\/]/).filter(Boolean).slice(-2).join('/')
      : value
  } catch { return '' }
}
