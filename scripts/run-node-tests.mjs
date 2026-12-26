#!/usr/bin/env node
// Portable memory-aware wrapper around `node --test`.
// Computes a safe default `--test-concurrency` from the host's CPU count,
// total RAM, and platform whenever neither `--test-concurrency` nor
// `DSB_TEST_CONCURRENCY` is explicitly supplied.
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const BYTES_PER_WORKER = 5 * 1024 ** 3

// Node / `node --test` options that consume the next argv token when not written as `--flag=value`.
const VALUE_FLAGS = new Set([
  '-C',
  '-r',
  '--conditions',
  '--env-file',
  '--env-file-if-exists',
  '--experimental-loader',
  '--import',
  '--input-type',
  '--loader',
  '--max-old-space-size',
  '--require',
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-name-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-rerun-failures',
  '--test-shard',
  '--test-skip-pattern',
  '--test-timeout',
])

/**
 * Compute a portable default `--test-concurrency` without hardcoding any machine profile.
 * - Leaves one logical CPU free (`Math.max(1, availableParallelism - 1)`).
 * - Caps workers on Windows at `Math.min(2, cpus)` to avoid NTFS file-lock contention.
 * - Budgets ~5 GiB per concurrent test worker (`Math.max(2, floor(totalmem / 5 GiB))`),
 *   capped by `cpus` (16 GB -> 3, 24 GB -> 4, 32 GB -> 6, 50 GB+ -> 10+).
 * @param {{ availableParallelism?: number, totalmem?: number, platform?: string }} [system]
 * @returns {number}
 */
export function computeDefaultTestConcurrency({
  availableParallelism = os.availableParallelism(),
  totalmem = os.totalmem(),
  platform = process.platform,
} = {}) {
  const logicalCpus = Number.isFinite(availableParallelism) && availableParallelism > 0
    ? Math.floor(availableParallelism)
    : 1
  const cpus = Math.max(1, logicalCpus - 1)
  if (platform === 'win32') return Math.min(2, cpus)
  const bytes = Number.isFinite(totalmem) && totalmem > 0 ? totalmem : 0
  const memCap = Math.max(2, Math.floor(bytes / BYTES_PER_WORKER))
  return Math.min(cpus, memCap)
}

/**
 * Parse `DSB_TEST_CONCURRENCY` when present. Returns `null` when unset or blank,
 * or throws a clear error when set to an invalid value.
 * @param {Record<string, string | undefined>} [env]
 * @returns {number | null}
 */
export function parseEnvConcurrency(env = process.env) {
  const raw = env?.DSB_TEST_CONCURRENCY
  if (raw === undefined) return null
  const trimmed = String(raw).trim()
  if (trimmed === '') return null
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error(`Invalid DSB_TEST_CONCURRENCY="${raw}"; expected a positive integer`)
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid DSB_TEST_CONCURRENCY="${raw}"; expected a positive integer`)
  }
  return value
}

function partitionArgs(argv) {
  const flags = []
  const positionals = []
  let afterDashDash = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      afterDashDash = argv.slice(i + 1)
      break
    }
    if (arg.startsWith('-') && arg !== '-') {
      flags.push(arg)
      if (!arg.includes('=') && VALUE_FLAGS.has(arg) && i + 1 < argv.length) {
        flags.push(argv[i + 1])
        i += 1
      }
    } else {
      positionals.push(arg)
    }
  }

  return { flags, positionals, afterDashDash }
}

/**
 * Return true when `argv` already specifies `--test-concurrency` (either `=N` or space-separated),
 * ignoring option values belonging to other flags and anything after `--`.
 * @param {string[]} argv
 * @returns {boolean}
 */
export function hasTestConcurrencyArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') break
    if (arg === '--test-concurrency' || arg.startsWith('--test-concurrency=')) return true
    if (arg.startsWith('-') && !arg.includes('=') && VALUE_FLAGS.has(arg)) {
      i += 1
    }
  }
  return false
}

/**
 * Build the final argv passed to `process.execPath` (`node`).
 * Hoists flags passed after positional globs (e.g. `npm test -- --test-concurrency=2`)
 * before positional file/glob arguments so Node parses them instead of ignoring them.
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, system?: { availableParallelism?: number, totalmem?: number, platform?: string } }} [options]
 * @returns {string[]}
 */
export function buildNodeTestArgs(argv, { env = process.env, system } = {}) {
  const { flags, positionals, afterDashDash } = partitionArgs(argv)
  const finalFlags = [...flags]

  let testIdx = finalFlags.indexOf('--test')
  if (testIdx === -1) {
    testIdx = finalFlags.length
    finalFlags.push('--test')
  }

  if (!hasTestConcurrencyArg(finalFlags)) {
    const envConcurrency = parseEnvConcurrency(env)
    const concurrency = envConcurrency ?? computeDefaultTestConcurrency(system)
    finalFlags.splice(testIdx + 1, 0, `--test-concurrency=${String(concurrency)}`)
  }

  const out = [...finalFlags, ...positionals]
  if (afterDashDash !== null) out.push('--', ...afterDashDash)
  return out
}

/**
 * Spawn `node` with computed memory-aware `--test-concurrency` and return its exit outcome.
 * @param {string[]} argv
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, system?: object, spawnImpl?: typeof spawnSync }} [options]
 * @returns {{ status: number, signal: NodeJS.Signals | null, args: string[], error?: Error }}
 */
export function runNodeTests(argv, {
  cwd = process.cwd(),
  env = process.env,
  system,
  spawnImpl = spawnSync,
} = {}) {
  const args = buildNodeTestArgs(argv, { env, system })
  const res = spawnImpl(process.execPath, args, { cwd, env, stdio: 'inherit' })
  if (res.error) {
    return { status: 1, signal: null, args, error: res.error }
  }
  if (res.signal) {
    return { status: 1, signal: res.signal, args }
  }
  return { status: res.status ?? 1, signal: null, args }
}

function main(argv) {
  let outcome
  try {
    outcome = runNodeTests(argv)
  } catch (err) {
    console.error(`run-node-tests: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }
  if (outcome.error) {
    console.error(`run-node-tests: failed to spawn node: ${outcome.error.message}`)
    process.exit(1)
  }
  if (outcome.signal) {
    try {
      process.kill(process.pid, outcome.signal)
    } catch {
      process.exit(1)
    }
    return
  }
  process.exit(outcome.status)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
