// Talking over the Bot: while a reply is read aloud the microphone stays open,
// and a rise over the reading's own loudness stops it. What the user started
// saying is kept from just before that moment, transcribed, and submitted; the
// reading is not resumed. A transcript that matches the part of the reply being
// read is the Bot's own voice coming back through the speaker, so it is dropped
// instead of submitted — two such misses switch the listener off for the pane.
//
// This is loudness plus text matching, not speaker recognition: an echo and the
// user's voice are the same signal at the microphone. The pairing is what makes
// it usable — a false hit on the reading itself costs one dropped transcript,
// never a submitted one.
import { useEffect, useRef } from 'react'
import { t } from './i18n.js'
import { openCapture, transcribeWave } from './speech.js'

const CAPTURE_NOTES = {
  blocked: 'Microphone access is blocked',
  unavailable: 'Voice chat is not available in this browser',
  'too-long': 'That was too long to recognize',
  service: "Couldn't reach the speech service",
}

// Both engines can report where a reading got to — the system engine through
// boundary events, the cloud player through the position() it derives from
// each clip's own clock. Where neither has answered yet, how long the text
// has played estimates it instead: Chinese is read at roughly four characters
// a second, which is close enough for a window match.
const READ_CHARS_PER_SECOND = 4.2

// Speaker output reaching the microphone and the user speaking are both just
// loudness. What separates them is when: the reading is steady, a person
// starting to talk is a sudden sustained rise above it. The reference is a
// peak-hold with a slow release, not an average: an average needs about a
// second to converge, so the first few hundred milliseconds of every reading
// look like a rise over it and the reading trips itself.
const QUIET = 0.12
const FLOOR_MIN = 0.08
const PEAK_RELEASE = 0.985
const PEAK_RATIO = 1.15
const PEAK_MARGIN = 0.03
// A loud speaker can push the reference above anything the user can produce
// through the same microphone; this absolute line is a second way in.
const ABSOLUTE_HOT = 0.35
const HOT_MS = 160
const WARM_MS = 250
const PREROLL_SECONDS = 0.3
const END_SILENCE_MS = 1100

// One frame of the trigger, kept pure so the order is checkable: loudness is
// judged against the previous peak — updating the peak first would pin it at
// or above the level and the relative line could never trip. And while a rise
// already looks like speech the peak holds: letting the user's own voice into
// the reference would reset the sustained-hit timer on the very next frame.
export const bargeTrigger = (level, peak, ready) => {
  const hot = ready && (level > Math.max(FLOOR_MIN, peak * PEAK_RATIO + PEAK_MARGIN) || level > ABSOLUTE_HOT)
  return { hot, peak: !ready || !hot ? Math.max(level, peak * PEAK_RELEASE) : peak }
}

// Both sides of the echo check are transcripts of speech: whitespace and
// punctuation are artifacts of the recognizer, not words. Normalizing them the
// same way on both sides is what keeps a punctuated reply from matching badly
// and then being submitted as the user's.
export const plainText = text => String(text ?? '').replace(/[\s，。、！？,.!?；;：:“”"'’‘（）()\[\]【】…—–-]+/g, '')
const plain = plainText

// The reading's own words coming back: the transcript overlaps the stretch of
// the reply that was being read when the hit landed. A single shared trigram is
// not enough — the preroll keeps a little of the reading in every real
// interruption — so coverage has to be the majority of the transcript.
export const echoMatch = (reading, heard, at) => {
  if (!reading || !heard) return false
  const around = reading.slice(Math.max(0, at - 6), at + heard.length + 16)
  if (around.includes(heard)) return true
  if (heard.length < 4) return false
  let hits = 0
  let total = 0
  for (let index = 0; index + 3 <= heard.length; index += 1) {
    total += 1
    if (around.includes(heard.slice(index, index + 3))) hits += 1
  }
  return total > 0 && hits / total >= 0.6
}

/**
 * Listen while a reply is read aloud and turn that reading into an interruption.
 * Inert unless `phase` is 'speaking', the Voice Input plugin is on, and the pane
 * has not switched the listener off after two misses.
 *
 * `ctl` is the pane's shared transcription slot: the abort that pause, close and
 * unmount send lands on the interruption's own request instead of on a
 * throwaway controller nothing can reach.
 */
export function useVoiceBarge({ speech, catalog, phase, said, barge, stopSpeech, submit, setPhase, setNote, turn, ctl, level: levelRef }) {
  // The reply being read, read when the listener starts. A ref keeps the effect
  // from re-running on every render of the text it already captured, while the
  // value it reads is always the current reply — never the previous one.
  const saidRef = useRef(said)
  saidRef.current = said
  useEffect(() => {
    if (!speech || !catalog || phase !== 'speaking' || !barge.current.armed) return undefined
    const own = turn.current
    const reading = plain(saidRef.current)
    let capture = null
    let frame = 0
    let stopped = false
    let settled = false
    let began = 0
    let peak = 0
    let hotSince = 0
    let quietSince = 0
    let hitFrom = -1
    // Where the reading was when the hit landed, frozen then: after the stop
    // the engines' positions are gone (the cloud player zeroes its clip), so a
    // later readAt() would place the echo window past what was actually read.
    let hitAt = -1
    let smooth = 0
    let lastLevel = ''
    // The user's own voice on the orb while the reading plays: the first frame
    // of a hit already looks like the Bot hearing them, before the transcript.
    const writeLevel = (value) => {
      const next = String(value)
      if (next === lastLevel) return
      lastLevel = next
      levelRef?.current?.style.setProperty('--bt-level', next)
    }
    const limit = Math.max(1, catalog.maxDurationSeconds - 1) * 1000
    // Both engines index the reply differently: the system engine reports a
    // character position in the raw text (punctuation included), the cloud
    // player reports an exact position in the chunks it was handed. Only when
    // neither is available does the elapsed-time estimate take over. The window
    // is cut in plain() coordinates, so the raw position is converted first.
    const readAt = () => {
      if (barge.current.boundary) return plain(String(saidRef.current ?? '').slice(0, barge.current.pos)).length
      const exact = barge.current.readPos?.()
      if (typeof exact === 'number' && Number.isFinite(exact)) return Math.min(reading.length, plain(String(saidRef.current ?? '').slice(0, Math.max(0, Math.round(exact)))).length)
      return Math.min(reading.length, Math.floor((performance.now() - barge.current.start) / 1000 * READ_CHARS_PER_SECOND))
    }
    const isEcho = (raw) => echoMatch(reading, plain(raw), hitAt)
    // A miss is a dropped transcript: empty, or the Bot's own voice. A service
    // or capture failure is not the listener mishearing, so it does not count
    // toward disarming; a submitted utterance clears the count.
    const miss = () => {
      if (++barge.current.fails < 2) return
      barge.current.armed = false
    }
    const finish = async (from) => {
      const current = capture
      capture = null
      if (!current) return
      settled = true
      writeLevel(0)
      setPhase('transcribing')
      // The slot may still hold a transcription the listening leg started:
      // orphaning it would leave a paid request nothing can abort.
      ctl.current?.abort()
      const controller = new AbortController()
      ctl.current = controller
      try {
        const wave = await current.finish(catalog.maxDurationSeconds, from)
        if (turn.current !== own || controller.signal.aborted) return
        const text = wave ? await transcribeWave(speech, catalog, wave, controller.signal) : ''
        if (turn.current !== own || controller.signal.aborted) return
        if (!text || isEcho(text)) { miss(); setPhase('listening'); return }
        barge.current.fails = 0
        submit(text)
      } catch (error) {
        if (turn.current !== own || controller.signal.aborted) return
        setPhase('listening')
        setNote(t(CAPTURE_NOTES[error?.kind] ?? "Couldn't hear that"))
      } finally {
        if (ctl.current === controller) ctl.current = null
      }
    }
    openCapture().then((opened) => {
      if (stopped) { opened.cancel(); return }
      capture = opened
      began = performance.now()
      const tick = () => {
        if (!capture || stopped) return
        const now = performance.now()
        const level = capture.level()
        smooth = smooth * 0.8 + level * 0.2
        writeLevel(Math.round(smooth * 100) / 100)
        if (hitFrom < 0) {
          const ready = now - barge.current.start >= WARM_MS && reading.length >= 10
          const gate = bargeTrigger(level, peak, ready)
          peak = gate.peak
          if (gate.hot) hotSince ||= now
          else hotSince = 0
          if (hotSince && now - hotSince >= HOT_MS) {
            hitFrom = Math.max(0, (hotSince - began - PREROLL_SECONDS * 1000) / 1000)
            hitAt = readAt()
            barge.current.hit = true
            stopSpeech()
          }
        } else {
          if (level >= QUIET) quietSince = 0
          else quietSince ||= now
          // The recognizer's limit runs on the audio that is actually kept. A
          // late interruption discards everything read before the hit, so its
          // own window starts there instead of at the first frame.
          const kept = now - began - hitFrom * 1000
          if ((quietSince && now - quietSince >= END_SILENCE_MS) || kept >= limit) {
            void finish(hitFrom)
            return
          }
        }
        frame = requestAnimationFrame(tick)
      }
      tick()
    }, (error) => {
      if (!stopped) setNote(t(CAPTURE_NOTES[error?.kind] ?? "Couldn't hear that"))
    })
    return () => {
      stopped = true
      cancelAnimationFrame(frame)
      writeLevel(0)
      // A finished recording owns its own teardown; the state change that ends
      // this effect must not cancel the transcript it just started.
      if (!settled) capture?.cancel()
    }
  }, [speech, catalog, phase])
}
