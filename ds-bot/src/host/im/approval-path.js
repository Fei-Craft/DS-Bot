// The tool's primary argument (rt.callDetail hands detail.code over verbatim and,
// since the source-field tag was added, names which argument it came from):
// file_path/path are shortened for IM card budgets; commands, queries and URLs keep
// their whole value. Only a pure path may lose its head segments — a command line
// carries its meaning in the verb/head and a query in its full text, so cutting to
// the last segments could hide what is being approved. A JSON body keeps its
// legacy `file_path` shortcut; a body that is not JSON or has no file_path falls
// back to the original text and continues through the same rules (never '').
// Returns '' only when no code is present.
const PURE_PATH_UNSAFE = /[$`{}()[\];|&<>*?!"']/
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

const shortenPath = value => value.split(/[\\/]/).filter(Boolean).slice(-2).join('/')

export const approvalDetailPath = (entry) => {
  try {
    const detail = entry?.detail
    const code = detail?.code
    if (typeof code !== 'string' || code.length === 0) return ''
    const trimmed = code.trim()
    if (trimmed === '') return ''
    const source = typeof detail?.codeField === 'string' ? detail.codeField : ''
    let value = trimmed
    let fromJsonFile = false
    // The legacy JSON `file_path` shortcut only applies when the source field is
    // unset or itself a path: an explicit command/query/url whose JSON text
    // happens to contain a file_path key must be kept verbatim.
    const jsonPathAllowed = source === '' || source === 'file_path' || source === 'path'
    if (trimmed.startsWith('{') && jsonPathAllowed) {
      let parsed
      try { parsed = JSON.parse(trimmed) } catch { parsed = undefined }
      if (parsed !== undefined && typeof parsed?.file_path === 'string' && parsed.file_path !== '') {
        value = parsed.file_path
        fromJsonFile = true
      }
      // A non-JSON `{` command / JSON without a string file_path keeps `value`
      // as the original text and continues below.
    }
    if (value === '') return ''
    const knownPath = fromJsonFile || source === 'file_path' || source === 'path'
    if (!knownPath && source !== '') return value
    if (/\s/.test(value)) return value
    // URLs are not filesystem paths; keep them whole.
    if (URL_SCHEME.test(value)) return value
    // With no source-field tag, shell expansions/braces/quotes show this is not a
    // pure path: keep the command whole instead of cutting off its verb.
    if (!knownPath && PURE_PATH_UNSAFE.test(value)) return value
    if (/[\\/]/.test(value)) {
      const shortened = shortenPath(value)
      // '/' , '//' or '\' have no segments to keep: falling through with ''
      // would drop the primary argument from the card.
      return shortened === '' ? value : shortened
    }
    return value
  } catch { return '' }
}
