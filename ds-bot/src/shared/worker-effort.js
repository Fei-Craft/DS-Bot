// The level a Worker starts on when its order names none. A profile or the team's default says
// it for its own model, or leaves it to that model, which is what Settings shows; only a Worker
// on the Bot's own model works at the Bot's level.
export function workerEffort({ profile, model, primary, bot, config }) {
  if (profile) return profile.effort
  if (model && model === config?.defaultModel) return config.defaultEffort
  return model && model === primary ? bot.effort : undefined
}
