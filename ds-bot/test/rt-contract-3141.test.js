import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../scripts/ui-architecture-guard.mjs'

// #3141: two helpers were called on `rt` but never existed — `rt.hasPendingSilent` and
// `rt.injectSilent`. Both sat behind `?.` or a truthy check, so a missing implementation only
// skipped the branch silently. A call like that reads as working code, so this scans the source
// instead of waiting for a test to exercise it. Comments are stripped first (the guard script's
// own stripper, which keeps line numbers) so prose that names the helpers does not trip it.
const SOURCE_ROOT = join(fileURLToPath(new URL('..', import.meta.url)), 'src')
const SOURCE_EXTENSIONS = ['.js', '.mjs', '.cjs']
const DANGLING = /\brt\s*\??\s*\.\s*(hasPendingSilent|injectSilent)\b/gu

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, out)
    else if (SOURCE_EXTENSIONS.some(extension => entry.name.endsWith(extension))) out.push(path)
  }
  return out
}

test('the source never calls a helper `rt` does not define (#3141)', () => {
  const files = walk(SOURCE_ROOT)
  assert.ok(files.length > 50, 'the scan really walked the source tree')
  assert.ok(files.some(file => file.endsWith('.mjs')), 'the scan covers .mjs files too')
  const offenders = []
  for (const file of files) {
    const lines = stripComments(readFileSync(file, 'utf8')).split(/\r?\n/u)
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(DANGLING)) {
        offenders.push(`${file}:${index + 1}: rt.${match[1]} — ${line.trim()}`)
      }
    }
  }
  assert.deepEqual(offenders, [], 'no dangling rt helper is called any more')
})
