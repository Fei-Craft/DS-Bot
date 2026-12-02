// Records the proxy-relevant child environment and exits; protocol tests do not
// need a live CLI when they only verify how the engine spawned it.
import { renameSync, writeFileSync } from 'node:fs'

const out = process.argv[2]
const env = {}
for (const [key, value] of Object.entries(process.env)) {
  const upper = key.toUpperCase()
  if (upper === 'NO_PROXY' || upper === 'HTTP_PROXY' || upper === 'HTTPS_PROXY' || upper === 'ALL_PROXY' || key === 'ENGINE_MARKER') env[key] = value
}
const tmp = `${out}.tmp`
writeFileSync(tmp, JSON.stringify(env))
renameSync(tmp, out)
