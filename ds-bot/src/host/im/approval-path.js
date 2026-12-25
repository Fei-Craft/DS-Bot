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
    const trimmed = code.trim()
    let value = trimmed
    if (trimmed.startsWith('{')) {
      let parsed
      try { parsed = JSON.parse(trimmed) } catch { return '' }
      value = typeof parsed?.file_path === 'string' ? parsed.file_path : ''
    }
    if (value === '') return ''
    if (/\s/.test(value)) return value
    // URLs are not filesystem paths; keep them whole. Everything else with a
    // path separator (POSIX, Windows drive with either slash, or a relative
    // path) shortens to its last two segments.
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)) return value
    if (/[\\/]/.test(value)) return value.split(/[\\/]/).filter(Boolean).slice(-2).join('/')
    return value
  } catch { return '' }
}
