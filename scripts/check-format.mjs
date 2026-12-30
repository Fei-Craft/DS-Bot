#!/usr/bin/env node
// Zero-dependency .editorconfig checker for DS-Bot.
//
// Mirrors the rules in root .editorconfig (kept zero-dependency so it runs
// cleanly in CI and pre-commit without installing packages):
//   charset = utf-8 (no BOM, valid UTF-8)
//   end_of_line = lf (no CRLF or bare CR; *.cmd enforces crlf in working tree,
//     while --staged allows LF blobs normalized by .gitattributes)
//   insert_final_newline = true
//   indent_style = space (no tab indentation, except Makefile/*.mk/*.go)
//   trim_trailing_whitespace = true (except *.md)
//
// Usage:
//   node scripts/check-format.mjs           check all tracked files
//   node scripts/check-format.mjs --staged  check staged index content only
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const GENERATED_BUNDLES = new Set([
  'ds-bot/client.js',
  'ds-bot/assets/deep-view-rich.js',
  'ds-bot/office.js',
  'ds-bot/link.js',
  'ds-bot/src/shared/release-notes-generated.js',
])

const EXCLUDED_PATTERNS = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/,
  /(^|\/)test\/fixtures\//,
  /^ds-bot\/assets\/fonts\/OFL-[^/]+\.txt$/,
]

const BINARY_EXT = /\.(png|jpe?g|gif|ico|icns|webp|bmp|svgz|woff2?|ttf|otf|eot|pdf|zip|tar|gz|tgz|7z|rar|mp3|mp4|wav|ogg|webm|exe|dll|so|dylib|node|wasm|sqlite|db|bin|dat|p12|pem|class|jar|apk|aab|dmg|deb|AppImage)$/i

// Files whose syntax or canonical formatter requires hard tabs (matches .editorconfig).
const TAB_INDENT_ALLOWED = /(^|\/)(Makefile|GNUmakefile|makefile)$|\.(mk|go)$/

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export function shouldExclude(relPath) {
  const normalized = relPath.replaceAll('\\', '/')
  if (GENERATED_BUNDLES.has(normalized)) return true
  if (BINARY_EXT.test(normalized)) return true
  return EXCLUDED_PATTERNS.some((re) => re.test(normalized))
}

function detectNonUtf8Bom(buf) {
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xfe && buf[3] === 0xff) return 'UTF-32 BE'
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0x00 && buf[3] === 0x00) return 'UTF-32 LE'
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'UTF-16 BE'
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'UTF-16 LE'
  return null
}

export function checkBuffer(relPath, buf, { staged = false, allowCrlf = false } = {}) {
  const normalized = relPath.replaceAll('\\', '/')
  const nonUtf8Bom = detectNonUtf8Bom(buf)
  if (nonUtf8Bom) {
    return [{ file: normalized, line: 1, rule: 'charset', message: `${nonUtf8Bom} BOM is not allowed (charset = utf-8)` }]
  }
  if (buf.includes(0)) return []

  const violations = []
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    violations.push({ file: normalized, line: 1, rule: 'charset', message: 'UTF-8 BOM is not allowed (charset = utf-8)' })
  }

  let text
  try {
    text = utf8Decoder.decode(buf)
  } catch {
    violations.push({ file: normalized, line: 0, rule: 'charset', message: 'file is not valid UTF-8 (charset = utf-8)' })
    return violations
  }

  const lowerPath = normalized.toLowerCase()
  const isCmd = lowerPath.endsWith('.cmd')
  if (isCmd) {
    const bareCr = text.search(/\r(?!\n)/)
    if (bareCr !== -1) {
      const crLine = text.slice(0, bareCr).split('\n').length
      violations.push({ file: normalized, line: crLine, rule: 'end_of_line', message: 'bare CR line ending found (end_of_line = crlf)' })
    } else if (!staged) {
      // In working-tree mode (CI / local full check), enforce `[*.cmd] end_of_line = crlf`.
      // In `--staged` mode, `git cat-file blob` returns Git's LF-normalized index blob
      // (per `.gitattributes` `*.cmd text eol=crlf`), so pure LF is expected there, while
      // mixed CRLF/LF is still rejected.
      const bareLf = text.search(/(?<!\r)\n/)
      if (bareLf !== -1) {
        const lfLine = text.slice(0, bareLf).split('\n').length
        violations.push({ file: normalized, line: lfLine, rule: 'end_of_line', message: 'LF line ending found (end_of_line = crlf)' })
      }
    } else if (text.includes('\r\n')) {
      const bareLf = text.search(/(?<!\r)\n/)
      if (bareLf !== -1) {
        const lfLine = text.slice(0, bareLf).split('\n').length
        violations.push({ file: normalized, line: lfLine, rule: 'end_of_line', message: 'mixed CRLF and LF line endings found (end_of_line = crlf)' })
      }
    }
  } else if (allowCrlf) {
    // Working-tree mode under core.autocrlf=true: Git converts LF blobs to CRLF
    // on checkout for text files without an explicit eol=lf attribute. Still reject
    // bare CR line endings and mixed CRLF/LF line endings.
    const bareCr = text.search(/\r(?!\n)/)
    if (bareCr !== -1) {
      const crLine = text.slice(0, bareCr).split('\n').length
      violations.push({ file: normalized, line: crLine, rule: 'end_of_line', message: 'bare CR line ending found (end_of_line = lf)' })
    } else if (text.includes('\r\n')) {
      const bareLf = text.search(/(?<!\r)\n/)
      if (bareLf !== -1) {
        const lfLine = text.slice(0, bareLf).split('\n').length
        violations.push({ file: normalized, line: lfLine, rule: 'end_of_line', message: 'mixed CRLF and LF line endings found (end_of_line = lf)' })
      }
    }
  } else if (text.includes('\r')) {
    const crLine = text.slice(0, text.indexOf('\r')).split('\n').length
    violations.push({ file: normalized, line: crLine, rule: 'end_of_line', message: 'CRLF/CR line ending found (end_of_line = lf)' })
  }

  if (!text.endsWith('\n')) {
    const lineCount = text.split('\n').length
    violations.push({ file: normalized, line: lineCount, rule: 'insert_final_newline', message: 'missing final newline (insert_final_newline = true)' })
  }

  const isMarkdown = lowerPath.endsWith('.md')
  const allowTabIndent = TAB_INDENT_ALLOWED.test(normalized)
  const rawLines = text.split('\n')
  const lines = text.endsWith('\n') ? rawLines.slice(0, -1) : rawLines

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\r$/, '')
    if (!allowTabIndent && /^[ ]*\t/.test(line)) {
      violations.push({ file: normalized, line: i + 1, rule: 'indent_style', message: 'tab indentation found (indent_style = space)' })
    }
    if (!isMarkdown && /[ \t]+$/.test(line)) {
      violations.push({ file: normalized, line: i + 1, rule: 'trim_trailing_whitespace', message: 'trailing whitespace found (trim_trailing_whitespace = true)' })
    }
  }

  return violations
}

function gitRoot(cwd) {
  const res = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim()
  return resolve(res)
}

export function parseStagedRawDiff(raw, { includeSymlinks = false } = {}) {
  const parts = raw.split('\0')
  const entries = []
  let i = 0
  while (i < parts.length) {
    const header = parts[i]
    if (!header) {
      i += 1
      continue
    }
    if (!header.startsWith(':')) {
      throw new Error(`check-format: unexpected git diff --raw record: ${JSON.stringify(header)}`)
    }
    // Format: :oldMode newMode oldSha newSha status
    const fields = header.slice(1).split(' ')
    if (fields.length < 5) {
      throw new Error(`check-format: malformed git diff --raw header: ${JSON.stringify(header)}`)
    }
    const newMode = fields[1]
    const newSha = fields[3]
    const status = fields[4] || ''
    const isSymlink = newMode === '120000'
    const allowed = newMode !== '160000' && (!isSymlink || includeSymlinks)
    if (status.startsWith('R') || status.startsWith('C')) {
      const destPath = parts[i + 2]
      if (!destPath) {
        throw new Error(`check-format: missing destination path for git diff --raw header: ${JSON.stringify(header)}`)
      }
      i += 3
      if (allowed) {
        entries.push({ path: destPath, sha: newSha, symlink: isSymlink })
      }
    } else {
      const filePath = parts[i + 1]
      if (!filePath) {
        throw new Error(`check-format: missing path for git diff --raw header: ${JSON.stringify(header)}`)
      }
      i += 2
      if (allowed) {
        entries.push({ path: filePath, sha: newSha, symlink: isSymlink })
      }
    }
  }
  return entries
}

export function getStagedEntries(root, { includeSymlinks = false } = {}) {
  const out = execFileSync('git', [
    'diff',
    '--cached',
    '--raw',
    '-z',
    '--no-abbrev',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--ita-invisible-in-index',
    '--diff-filter=ACMRT',
  ], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
  })
  return parseStagedRawDiff(out.toString('utf8'), { includeSymlinks })
}

function isAutoCrlfEnabled(root) {
  try {
    const val = execFileSync('git', ['config', '--bool', '--get', 'core.autocrlf'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return val === 'true'
  } catch {
    return false
  }
}

function getTrackedEntries(root) {
  const out = execFileSync('git', ['ls-files', '--stage', '--eol', '-z'], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
  })
  const entries = []
  const seen = new Set()
  for (const record of out.toString('utf8').split('\0')) {
    if (!record) continue
    const firstTab = record.indexOf('\t')
    if (firstTab === -1) continue
    const secondTab = record.indexOf('\t', firstTab + 1)
    if (secondTab === -1) continue
    const stageInfo = record.slice(0, firstTab)
    const mode = stageInfo.slice(0, stageInfo.indexOf(' '))
    if (mode === '120000' || mode === '160000') continue
    const meta = record.slice(firstTab + 1, secondTab)
    const path = record.slice(secondTab + 1)
    if (!path || seen.has(path)) continue
    seen.add(path)
    const indexEol = /\bi\/(\S+)/.exec(meta)?.[1] || ''
    const attrIdx = meta.indexOf('attr/')
    const attrs = attrIdx !== -1 ? meta.slice(attrIdx + 5).trim() : ''
    entries.push({ path, indexEol, attrs })
  }
  return entries
}

function main() {
  const args = process.argv.slice(2)
  if (args.includes('-h') || args.includes('--help')) {
    console.log('Usage: node scripts/check-format.mjs [--staged]')
    process.exit(0)
  }
  const unknown = args.filter((a) => a !== '--staged')
  if (unknown.length > 0) {
    console.error(`check-format: unknown option(s): ${unknown.join(', ')}`)
    console.error('Usage: node scripts/check-format.mjs [--staged]')
    process.exit(2)
  }

  const staged = args.includes('--staged')
  let root
  try {
    root = gitRoot(process.cwd())
  } catch (err) {
    console.error(`check-format: failed to locate git repository root: ${err.message}`)
    process.exit(2)
  }

  const allViolations = []
  let checkedCount = 0

  if (staged) {
    const entries = getStagedEntries(root)
    for (const { path: relPath, sha } of entries) {
      if (shouldExclude(relPath)) continue
      const buf = execFileSync('git', ['cat-file', 'blob', sha], {
        cwd: root,
        maxBuffer: 64 * 1024 * 1024,
      })
      if (!detectNonUtf8Bom(buf) && buf.includes(0)) continue
      checkedCount += 1
      allViolations.push(...checkBuffer(relPath, buf, { staged: true }))
    }
  } else {
    const autoCrlf = isAutoCrlfEnabled(root)
    const entries = getTrackedEntries(root)
    for (const { path: relPath, indexEol, attrs } of entries) {
      if (shouldExclude(relPath)) continue
      const absPath = join(root, relPath)
      let st
      try {
        st = lstatSync(absPath)
      } catch {
        continue
      }
      if (!st.isFile() || st.isSymbolicLink()) continue
      const buf = readFileSync(absPath)
      if (!detectNonUtf8Bom(buf) && buf.includes(0)) continue
      checkedCount += 1
      const allowCrlf = autoCrlf
        && !/\beol=lf\b/.test(attrs)
        && !/(^|\s)-text(\s|$)/.test(attrs)
        && indexEol !== 'crlf'
        && indexEol !== 'mixed'
      allViolations.push(...checkBuffer(relPath, buf, { staged: false, allowCrlf }))
    }
  }

  if (allViolations.length > 0) {
    console.error(`check-format: found ${allViolations.length} .editorconfig violation(s) across ${checkedCount} checked file(s):`)
    for (const v of allViolations) {
      const loc = v.line > 0 ? `${v.file}:${v.line}` : v.file
      console.error(`  ${loc}  [${v.rule}] ${v.message}`)
    }
    console.error('Fix the formatting issues above (see .editorconfig) and re-run `node scripts/check-format.mjs`.')
    process.exit(1)
  }

  console.log(`check-format: ok (${checkedCount} ${staged ? 'staged ' : ''}file(s) checked)`)
}

function canonicalPath(p) {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

function isMainModule() {
  if (!process.argv[1]) return false
  const argPath = canonicalPath(process.argv[1])
  const selfPath = canonicalPath(fileURLToPath(import.meta.url))
  return process.platform === 'win32'
    ? argPath.toLowerCase() === selfPath.toLowerCase()
    : argPath === selfPath
}

if (isMainModule()) {
  main()
}
