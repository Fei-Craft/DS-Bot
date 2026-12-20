#!/usr/bin/env node
// Prints the reviewable routine-setup draft. Never contains real secrets:
// the answer CLI path and state dir are the only machine-specific
// values, everything else is placeholders and instructions.
import { renderSetupTemplate } from '../lib/template.js'
import { STATE_DIR_ENV } from '../lib/config.js'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const defaultCli = join(here, 'answer.js')

let pathArg = null
let stateDirArg = null
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--state-dir') {
    i += 1
    if (i >= argv.length) {
      process.stderr.write('--state-dir needs a value\n')
      process.exit(2)
    }
    stateDirArg = argv[i]
  } else if (arg.startsWith('--state-dir=')) {
    stateDirArg = arg.slice('--state-dir='.length)
  } else if (!arg.startsWith('--') && pathArg === null) {
    pathArg = arg
  }
}

const stateDir = stateDirArg?.trim() ?? process.env[STATE_DIR_ENV]?.trim()
if (!stateDir) {
  process.stderr.write(`Set --state-dir or ${STATE_DIR_ENV} to the Bot's private state directory\n`)
  process.exit(2)
}
process.stdout.write(renderSetupTemplate({
  answerCliPath: pathArg ?? defaultCli,
  stateDir: resolve(stateDir),
}))
