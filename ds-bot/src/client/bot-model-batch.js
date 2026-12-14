// Changing several Bots to one model or local agent from Settings. Kept free of React
// so the rules are testable: by default (without explicit confirmation) a cross-engine
// change is skipped; once confirmed (`allowEngineSwitch: true`), cross-engine moves send
// `engineSwitchPatch` so the host rolls each Bot cleanly into a new part.
import { isEngineSwitch, isLocalRoute } from './agent-routes.js'
import { engineSwitchPatch } from './bot-draft.js'

export const SKIP_LOCAL_AGENT = 'local-agent'
export const SKIP_UNAVAILABLE = 'unavailable'

// What a Bot runs on: its pick, else the model it last ran on.
export const modelRefOf = bot => bot?.model ?? bot?.appliedModel

// Bots in `bots` whose move to `ref` crosses engines and therefore requires confirmation.
export const batchEngineSwitches = (bots, ref) => (bots ?? []).filter(bot => bot.model !== ref && isEngineSwitch(bot, ref))

// One entry per Bot. `keep` means it already runs on the target, `skip` means a rule
// leaves it alone, and `change` is what the user asked for.
export function planModelChange(bots, ref, models, { allowEngineSwitch = false } = {}) {
  const localTarget = isLocalRoute(ref)
  const served = (models ?? []).some(model => model.ref === ref) || (allowEngineSwitch && localTarget)
  return (bots ?? []).map((bot) => {
    const current = modelRefOf(bot)
    const crossing = isEngineSwitch(bot, ref)
    if (!allowEngineSwitch && (isLocalRoute(current) || localTarget)) return { bot, action: 'skip', reason: SKIP_LOCAL_AGENT }
    if (!served) return { bot, action: 'skip', reason: SKIP_UNAVAILABLE }
    if (bot.model === ref) return { bot, action: 'keep' }
    return { bot, action: 'change', changeEngine: crossing }
  })
}

// One Bot at a time, so two host calls cannot land at once, and one failure never stops
// the Bots after it. Returns one result per Bot, in the order given.
export async function runModelChange({ bots, ref, models, updateBot, allowEngineSwitch = false }) {
  const results = []
  for (const entry of planModelChange(bots, ref, models, { allowEngineSwitch })) {
    const { bot } = entry
    if (entry.action === 'skip') {
      results.push({ id: bot.id, name: bot.name, status: 'skipped', reason: entry.reason })
      continue
    }
    if (entry.action === 'keep') {
      results.push({ id: bot.id, name: bot.name, status: 'unchanged' })
      continue
    }
    try {
      const patch = entry.changeEngine ? engineSwitchPatch(bot, ref) : { model: ref }
      await updateBot(bot.id, patch)
      results.push({ id: bot.id, name: bot.name, status: 'updated' })
    } catch (failure) {
      results.push({ id: bot.id, name: bot.name, status: 'failed', message: failure?.message ?? String(failure) })
    }
  }
  return results
}

export function summarizeModelChange(results) {
  const count = status => (results ?? []).filter(entry => entry.status === status).length
  return { total: (results ?? []).length, updated: count('updated'), unchanged: count('unchanged'), skipped: count('skipped'), failed: count('failed') }
}
