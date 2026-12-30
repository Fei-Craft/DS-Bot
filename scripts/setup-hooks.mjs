#!/usr/bin/env node
// Configures Git to use the repository's versioned hooks in .githooks/.
//
// Usage:
//   node scripts/setup-hooks.mjs [--force]
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

function readGitConfig(cwd, args) {
  try {
    return execFileSync('git', ['config', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

function hasEnvHooksPathOverride(env = process.env) {
  if (typeof env.GIT_CONFIG_PARAMETERS === 'string' && /core\.hookspath/i.test(env.GIT_CONFIG_PARAMETERS)) {
    return true
  }
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10)
  if (Number.isFinite(count) && count > 0) {
    for (let i = 0; i < count; i += 1) {
      if ((env[`GIT_CONFIG_KEY_${i}`] ?? '').toLowerCase() === 'core.hookspath') return true
    }
  }
  return false
}

function isCommandScopeOverride(root, effectiveHooksPath, worktreeHooksPath, localHooksPath) {
  const effectiveScopeLine = readGitConfig(root, ['--show-scope', '--get', 'core.hooksPath'])
  if (effectiveScopeLine !== null) {
    return effectiveScopeLine.split(/\s+/)[0] === 'command'
  }
  if (effectiveHooksPath === null) return false
  // Fallback for Git < 2.26 where `git config --show-scope` is unavailable:
  // compare against file scopes (worktree -> local -> global -> system) and
  // check Git command-scope environment variables so --force never mutates
  // repo config when a command/env override is active.
  const highestFileHooksPath = worktreeHooksPath
    ?? localHooksPath
    ?? readGitConfig(root, ['--global', '--get', 'core.hooksPath'])
    ?? readGitConfig(root, ['--system', '--get', 'core.hooksPath'])
  if (effectiveHooksPath !== highestFileHooksPath) return true
  return hasEnvHooksPathOverride(process.env)
}

function main() {
  const args = process.argv.slice(2)
  let force = false
  for (const arg of args) {
    if (arg === '--force') force = true
    else {
      console.error(`setup-hooks: unknown argument "${arg}" (usage: node scripts/setup-hooks.mjs [--force])`)
      process.exit(2)
    }
  }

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

  const worktreeConfigEnabled = readGitConfig(root, ['--bool', '--get', 'extensions.worktreeConfig']) === 'true'
  const worktreeHooksPath = worktreeConfigEnabled
    ? readGitConfig(root, ['--worktree', '--get', 'core.hooksPath'])
    : null
  const localHooksPath = readGitConfig(root, ['--local', '--get', 'core.hooksPath'])
  const effectiveHooksPath = readGitConfig(root, ['--get', 'core.hooksPath'])
  if (
    effectiveHooksPath !== '.githooks'
    && isCommandScopeOverride(root, effectiveHooksPath, worktreeHooksPath, localHooksPath)
  ) {
    console.error(`setup-hooks: core.hooksPath is overridden by Git command/environment config as "${effectiveHooksPath ?? ''}"; unset the override before running setup-hooks.`)
    process.exit(1)
  }

  if (!force) {
    if (worktreeHooksPath !== null && worktreeHooksPath !== '.githooks') {
      console.error(`setup-hooks: core.hooksPath is already set in worktree config to "${worktreeHooksPath}". Re-run with --force to overwrite it with .githooks.`)
      process.exit(1)
    }
    if (worktreeHooksPath === null && localHooksPath !== null && localHooksPath !== '.githooks') {
      console.error(`setup-hooks: core.hooksPath is already set locally to "${localHooksPath}". Re-run with --force to overwrite it with .githooks.`)
      process.exit(1)
    }
    if (effectiveHooksPath !== null && effectiveHooksPath !== '.githooks') {
      console.error(`setup-hooks: core.hooksPath is already configured to "${effectiveHooksPath}" (global/system Git config). Re-run with --force to set a repository-local override to .githooks.`)
      process.exit(1)
    }
  }

  if (process.platform !== 'win32') {
    chmodSync(preCommit, 0o755)
  }

  if (worktreeConfigEnabled && worktreeHooksPath !== null) {
    if (worktreeHooksPath !== '.githooks') {
      execFileSync('git', ['config', '--worktree', '--replace-all', 'core.hooksPath', '.githooks'], {
        cwd: root,
        stdio: 'inherit',
      })
    }
  } else if (localHooksPath !== '.githooks') {
    execFileSync('git', ['config', '--local', '--replace-all', 'core.hooksPath', '.githooks'], {
      cwd: root,
      stdio: 'inherit',
    })
  }

  const configured = readGitConfig(root, ['--get', 'core.hooksPath'])
  if (configured !== '.githooks') {
    console.error(`setup-hooks: core.hooksPath is still overridden as "${configured ?? ''}" after configuration; check higher-precedence Git config (e.g. --worktree or environment overrides).`)
    process.exit(1)
  }
  console.log(`setup-hooks: configured core.hooksPath=${configured} (active hook: .githooks/pre-commit)`)
  if (worktreeConfigEnabled && worktreeHooksPath !== null && localHooksPath !== null && localHooksPath !== '.githooks') {
    console.log(`setup-hooks: note: repository-local core.hooksPath="${localHooksPath}" is shadowed by worktree config and was left unchanged for other worktrees.`)
  }
}

main()
