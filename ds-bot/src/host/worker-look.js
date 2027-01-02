// A Worker looks like its Bot in a color of its own, so several cards side by side read
// as several pieces of work.
import { fnv1a, lookOf } from '../shared/characters.js'

// Red says failed, and the blues sit too close to the Main Bot's own.
export const WORKER_COLORS = Object.freeze(['orange', 'yellow', 'green', 'cyan', 'violet', 'magenta'])

/** A random color none of the latest Workers wears. `recent` lists theirs, latest first. */
export function pickWorkerColor(recent, random = Math.random) {
  const worn = new Set(recent.slice(0, WORKER_COLORS.length - 1))
  const free = WORKER_COLORS.filter(color => !worn.has(color))
  return free[Math.floor(random() * free.length)]
}

/** Work from before colors were saved takes one from its ID. */
export const workerColor = worker => worker.color ?? WORKER_COLORS[fnv1a(worker.id) % WORKER_COLORS.length]

export function workerLook(worker, bot) {
  const { shape, color: own } = lookOf(bot ?? { id: worker.botId })
  const color = workerColor(worker)
  // Brown is no Worker's color, so it can stand in for the one its Bot wears.
  return { shape, color: color === own ? 'brown' : color }
}
