// The browser cannot load the DSH host service. Keep this predicate in step with
// @deepseek-ai/dsh-skill's public isSkillName() grammar.
export const isDshSkillName = name => typeof name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)

// Only an absent field inherits. A malformed saved restriction grants no extra skills.
export function storedDshSkills(value) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return []
  const names = [...new Set(value.filter(isDshSkillName))].sort()
  return names.length === value.length && names.every((name, i) => name === value[i]) ? value : names
}
