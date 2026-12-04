import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry, { isSkillName } from '@deepseek-ai/dsh-skill'
import { cleanDshSkills } from '../src/host/bot-skills.js'

test('Bot skill names follow the public DSH registry grammar', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SkillRegistry)
  const register = name => ctx.skills.register({ name, description: 'Sample', content: 'Sample', source: 'runtime' })
  const valid = ['42', '3d-model', 'a', 'my-skill-v2', 'x'.repeat(65)]
  for (const name of valid) {
    assert.equal(isSkillName(name), true)
    register(name)
  }
  const catalog = (await ctx.skills.list()).map(skill => skill.name)
  assert.deepEqual(cleanDshSkills([...catalog, ...valid]), [...valid].sort())
  for (const name of ['a.b', 'a_b', 'a--b', 'A', '-a', 'a-', '', 'a b', '../a']) {
    assert.equal(isSkillName(name), false)
    assert.throws(() => register(name), /invalid skill name/)
    assert.throws(() => cleanDshSkills(['a', name]), /lowercase/)
  }
  for (const invalid of ['a', {}, [42], Array(1)]) assert.throws(() => cleanDshSkills(invalid), /lowercase/)
})
