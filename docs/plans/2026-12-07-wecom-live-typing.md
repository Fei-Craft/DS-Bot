# WeCom live typing (real streaming into the chat window)

- Date: 2026-12-07
- Related: PR #3418

## Goal

Bot replies grow in the WeCom chat window as they are generated (typewriter),
without changing any existing behavior: vote cards, approval cards, the
grey-out pipeline, chunking, watchdogs, placeholders and replay guards stay
byte-identical when typing is off or fails.

## Data flow (all pieces pre-existing except the last hop)

1. The core emits `agent/assistant-stream` frames (`start` / `chunk`
   text-delta / `end`, keyed by agent sessionId and attemptId).
2. `feed.js` already aggregates them per attempt and publishes
   `stream` events on the feed (`{ botId, sessionId, attemptId, text | phase }`).
3. `im/index.js` taps `rt.subscribeFeed`, keeps a per-session accumulator
   (reset when the attemptId changes — tool calls produce several start/end
   pairs for one reply), resolves the IM origin through `originOf`
   (sessions that never started from an IM chat have no origin and are
   skipped), and forwards `(chatKey, accumulatedText, 'chunk')` to the
   platform adapter's new `onReplyStream` hook. The tap only forwards and
   isolates adapter faults; it is purely additive.
4. The WeCom adapter throttles and emits `aibot_respond_msg`
   `msgtype:'stream'` frames on the callback's passive req_id.

## Adapter rules

- Throttle: the first frame of a stream goes out immediately whatever its
  size; later frames need no sooner than `streamThrottleMs` (default 2000)
  since the previous frame and at least 30 new characters. Every frame carries
  the accumulated text (the client replaces the message content, verified).
- Serialization: typing frames join the same per-req_id queue as every other
  passive send, so a queued typing frame can never overtake a finish frame.
- Finish: `send()` closes the stream with one `finish:true` frame holding the
  real answer and skips the chunk loop (its markdown would duplicate the
  stream). The card still rides its own `template_card` frame, built by the
  shared `buildCardFrame` so the typing and non-typing paths stay
  byte-identical.
- Over-cap replies: `STREAM_CONTENT_MAX` is 20480 UTF-8 bytes (the gateway's
  stream-frame content cap). A reply over that cap closes the open bubble with
  a safely truncated `finish:true` prefix, then re-sends the complete reply as
  the ordinary markdown chunks. A finish frame refused by the gateway (or a
  `req_id` whose passive reply window expired / was cleared by reconnect) is
  not retried on a dead `req_id`: the reply falls back to the chunk loop
  (`aibot_send_msg` once the passive window is gone). An already-opened bubble
  gets one best-effort finish first; if the gateway still refuses, the bubble
  may stay partial while the full answer still arrives as chunks.
- Degradation: no passive window, rate limits (45009/45011), a retired req_id
  or a lost socket stop typing for that chat at once — the next `send()`
  re-opens the window — and the reply takes the ordinary loop, which is
  exactly the pre-typing behavior. Typing never makes a reply less reliable.
- Config: `streamTypingEnabled` (default on) and `streamThrottleMs` (default
  2000 ms; a later frame also needs at least 30 new characters). There is no
  configurable placeholder copy and no stream watchdog: the placeholder is the
  hardcoded `STREAM_PLACEHOLDER` and is sent only when a card submission opens
  a stream; ordinary replies start with their first accumulated typing frame.

## Hard acceptance line (user requirement)

With typing off, or when typing degrades before any stream frame is sent, the
wire frame sequence is byte-identical to the previous release. Once a
streaming frame has been acknowledged, degradation follows the fallback rules
above and is not expected to be byte-identical (the open bubble and the
fallback chunks are visible). Tests compare card and approval frames
byte-for-byte across typing on/off (only the random `task_id` excluded), plus
throttling, accumulation, finish, silent degradation without a passive channel
and under rate limiting.

## Out of scope

Other platforms (Telegram/Feishu/Discord/Slack): the hook is optional and
they skip it. Token-level streaming of the model service itself is unchanged.
