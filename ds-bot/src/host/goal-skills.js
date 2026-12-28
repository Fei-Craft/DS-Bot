// Registers the bundled goal-grill, report-ds-bot-issue, and import-from-other-bots
// skills when the skills service is available.
import { readFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROVIDER = 'ds-bot-goal'
const SKILLS = ['goal-grill', 'report-ds-bot-issue', 'import-from-other-bots']
const ROOT = join(dirname(fileURLToPath(import.meta.url)), 'skills')

export function unpackedPath(path) {
  return path.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
}

export function goalSkillPath(name, root = ROOT) {
  return unpackedPath(join(root, name, 'SKILL.md'))
}

function parseSkill(raw, path) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  const metadata = frontmatter?.[1] ? Object.fromEntries(
    frontmatter[1].split('\n').map(line => /^(\w[\w-]*):\s*(.+)$/.exec(line.trim())?.slice(1) ?? []).filter(p => p.length === 2)) : {}
  if (typeof metadata.description !== 'string' || metadata.description.length === 0) {
    throw new Error(`${PROVIDER}: ${path} has no description`)
  }
  return { description: metadata.description, content: raw.slice(frontmatter[0].length).trim() }
}

function resolveSkill(item, root = ROOT) {
  if (typeof item?.name === 'string' && item.name) {
    return SKILLS.includes(item.name) ? item.name : undefined
  }
  if (typeof item?.locator === 'string' && item.locator) {
    const normalized = unpackedPath(item.locator.replaceAll('/', sep))
    return SKILLS.find(name => goalSkillPath(name, root) === item.locator || goalSkillPath(name, root) === normalized)
  }
  return undefined
}

function loadSkill(name, root = ROOT) {
  const locator = goalSkillPath(name, root)
  const directory = dirname(locator)
  const { description, content } = parseSkill(readFileSync(locator, 'utf8'), locator)
  return {
    entry: {
      name, description,
      invocation: { modelInvocable: true, userInvocable: true },
      provider: PROVIDER, source: 'bundled', rank: 550,
      resourceBase: { kind: 'directory', path: directory.split(sep).join('/') },
      locator,
    },
    content,
  }
}

export function goalProvider(root = ROOT) {
  const all = SKILLS.map(name => loadSkill(name, root).entry)
  return {
    name: PROVIDER,
    list: () => Promise.resolve(all),
    async get(item) {
      const name = resolveSkill(item, root)
      if (!name) return undefined
      const { entry, content } = loadSkill(name, root)
      return { ...item, ...entry, content }
    },
  }
}

export function install(rt) {
  rt.ctx.inject?.({ skills: null }, ctx => ctx.skills.registerProvider(() => goalProvider()))
}
