#!/usr/bin/env node
// Prints the reviewable routine-setup draft. Never contains real secrets:
// the answer CLI path is the only machine-specific value, everything else is
// placeholders and instructions.
import { renderSetupTemplate } from '../lib/template.js'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const defaultCli = join(here, 'answer.js')
const pathArg = process.argv[2]

process.stdout.write(renderSetupTemplate({ answerCliPath: pathArg ?? defaultCli }))
