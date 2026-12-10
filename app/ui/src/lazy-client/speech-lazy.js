// Desktop-only lazy wrapper for speech.js (~5.6 KB): loads microphone capture and WAV
// encoding only when the user invokes voice dictation or speech preparation.
import { createChunkLoader } from '../retryable-lazy.js'

const loadChunk = createChunkLoader(
  () => import('../../../../ds-bot/src/client/speech.js'),
  /\/speech(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedPromise = null
let attempt = 0

function loadSpeech() {
  if (cachedPromise) return cachedPromise
  const currentAttempt = attempt
  cachedPromise = loadChunk(currentAttempt).catch((error) => {
    attempt = currentAttempt + 1
    cachedPromise = null
    throw error
  })
  return cachedPromise
}

export const requestPreparation = (...args) => loadSpeech().then(m => m.requestPreparation(...args))
export const openCapture = (...args) => loadSpeech().then(m => m.openCapture(...args))
export const speechCatalog = (...args) => loadSpeech().then(m => m.speechCatalog(...args))
export const transcribeWave = (...args) => loadSpeech().then(m => m.transcribeWave(...args))
