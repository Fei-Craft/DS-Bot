// Shared chat item, navigation target, and binary RPC types owned by `mobile/src/team/`
// so team/store/notification modules never import upward from `mobile/src/screens/`
// or form type-level cycles through `context.tsx`.
import type { FileRef } from './file-preview.ts'

export type BinaryCall = <T = unknown>(
  endpoint: string,
  payload?: unknown,
  binary?: Uint8Array,
  options?: { signal?: AbortSignal },
) => Promise<{ value: T; binary?: Uint8Array }>

export interface ChatTarget {
  kind: 'bot' | 'room' | 'agent'
  id: string
  focus?: string
}

export interface ImageRef {
  attachmentId: string
  mime?: string
  name?: string
}

export interface SettledQuestionData {
  id?: string
  question: string
  detail?: string
  options?: (string | { label: string })[]
}

export interface RelayReplyData {
  kind?: string
  event?: string
  botId?: string
  name?: string
  color?: string
  text?: string
  code?: string
  status?: number
  idle?: boolean
  count?: number
  names?: string[]
}

export interface ChatItem {
  id?: string
  kind: 'bot' | 'user' | 'event' | 'answer' | 'view' | 'divider' | 'steps' | 'closed' | 'post' | 'relay'
  text?: string
  time?: number
  seq?: number
  turn?: number
  role?: string
  // A group round's event (mobile.js replyItem): failed, missed, approval, done…
  event?: string
  code?: string
  status?: number
  name?: string
  botId?: string
  sessionId?: string
  images?: number
  // The IM platform a user message came in over (parts.js viaOf).
  via?: string
  requestId?: string
  imageRefs?: ImageRef[]
  fileRefs?: FileRef[]
  files?: FileRef[]
  file?: FileRef
  whole?: { file?: FileRef; length?: number }
  length?: number
  title?: string
  callId?: string
  pending?: boolean
  view?: unknown
  views?: { id: string; title: string; view: unknown }[]
  closed?: string
  question?: SettledQuestionData
  questions?: SettledQuestionData[]
  handoff?: { reason?: string; note?: string; outcome?: string }
  reply?: RelayReplyData
  answers?: { id?: string; action?: string; values?: { selected?: string[]; inputs?: Record<string, unknown>; fields?: Record<string, string>; confirmed?: boolean }; selected?: string[]; custom?: string }[]
  tools?: { name: string; label?: string | null; ok?: boolean }[]
  ms?: number
  live?: boolean
  texts?: string[]
  // Photos picked on this device, shown until the computer echoes them back.
  // Picked files show as inert fileRefs chips until the echo carries their attachment ids.
  localImages?: string[]
  // A message the phone sent that the computer has not shown back yet.
  local?: 'sending' | 'failed'
  localId?: string
}
