#!/usr/bin/env node
// Configures Git to use the repository's versioned hooks in .githooks/.
//
// Usage:
//   node scripts/setup-hooks.mjs
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

function main() {
  let root
  try {
    root = resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    }).trim())
  } catch (err) {
    console.error(`setup-hooks: failed to locate git repository root: ${err.message}`)
    process.exit(1)
  }

  const preCommit = join(root, '.githooks', 'pre-commit')
  if (!existsSync(preCommit)) {
    console.error(`setup-hooks: missing hook file at ${preCommit}`)
    process.exit(1)
  }

  if (process.platform !== 'win32') {
    chmodSync(preCommit, 0o755)
  }

  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
    cwd: root,
    stdio: 'inherit',
  })

  const configured = execFileSync('git', ['config', '--get', 'core.hooksPath'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()

  console.log(`setup-hooks: configured core.hooksPath=${configured} (active hook: .githooks/pre-commit)`)
}

main()
