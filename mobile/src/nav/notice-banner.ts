// Pure model of the in-app notice banner: which chat a notice opens, the copy it
// shows, and which avatar sits on its right. React-Native-free so it runs under Node.

import type { Bot, Room } from '../connection.ts'
import type { ChatTarget } from '../screens/TeamList.tsx'
import { ALL_NOTICE_KINDS, formatNoticeNotification, readNotifyPrefsFromRecord, type NoticeEntry } from '../team/notifications.ts'

// In-app banners are controlled independently of system notifications on every
// platform, matching the standalone "In-app banners" toggle in NotificationsSettings.
export function inAppBannersEnabled(prefs: Record<string, string>): boolean {
  return readNotifyPrefsFromRecord(prefs).banners
}

export type NoticeRoute =
  | { kind: 'ignore' }
  | { kind: 'system'; target: ChatTarget }
  | { kind: 'banner'; target: ChatTarget }

// Pure routing decision for incoming feed notices:
// - Backgrounded app routes to native system notification delivery (which enforces notifyEnabled).
// - Foreground app shows an in-app banner only when banners are enabled and the notice is for another chat.
export function routeIncomingNotice(
  entry: NoticeEntry,
  ctx: { appActive: boolean; bannersEnabled: boolean; activeChat?: ChatTarget | null },
): NoticeRoute {
  if (!ALL_NOTICE_KINDS.has(String(entry.kind ?? ''))) return { kind: 'ignore' }
  const target = noticeTarget(entry)
  if (target === null) return { kind: 'ignore' }
  if (!ctx.appActive) return { kind: 'system', target }
  if (!ctx.bannersEnabled) return { kind: 'ignore' }
  if (ctx.activeChat?.kind === target.kind && ctx.activeChat.id === target.id) return { kind: 'ignore' }
  return { kind: 'banner', target }
}

export interface NoticeCopy { title: string; body: string }

export interface BannerNotice {
  entry: NoticeEntry
  copy: NoticeCopy
  target: ChatTarget
  seq: number
}

export type NoticeSender =
  | { kind: 'bot'; bot: Bot }
  | { kind: 'room'; room: Room }
  | { kind: 'none' }

export function noticeTarget(entry: NoticeEntry): ChatTarget | null {
  const target: ChatTarget = entry.roomId !== undefined && entry.roomId !== null && entry.roomId !== ''
    ? { kind: 'room', id: entry.roomId }
    : { kind: 'bot', id: entry.botId ?? '' }
  return target.id ? target : null
}

// The banner keeps the preview text; the system notification applies the privacy
// preference itself (notification-bridge).
export function noticeCopy(entry: NoticeEntry): NoticeCopy {
  const { title, body } = formatNoticeNotification(entry, { preview: true })
  return { title, body }
}

export function bannerNotice(entry: NoticeEntry, seq: number): BannerNotice | null {
  const target = noticeTarget(entry)
  return target === null ? null : { entry, copy: noticeCopy(entry), target, seq }
}

// The sender is whoever raised the notice, also in a group; a sender the team no
// longer has falls back to the group's own avatar, and then to an empty seat.
export function noticeSender(notice: BannerNotice, bots: Bot[], rooms: Room[]): NoticeSender {
  const bot = bots.find(candidate => candidate.id === notice.entry.botId)
  if (bot !== undefined) return { kind: 'bot', bot }
  if (notice.target.kind === 'room') {
    const room = rooms.find(candidate => candidate.id === notice.target.id)
    if (room !== undefined) return { kind: 'room', room }
  }
  return { kind: 'none' }
}

export function noticeAccessibilityLabel(copy: NoticeCopy): string {
  return [copy.title, copy.body].map(part => part.trim()).filter(Boolean).join('. ')
}

// A newer notice replaces the one on screen; an older timer must not clear it.
export function dismissNotice(current: BannerNotice | null, seq: number): BannerNotice | null {
  return current?.seq === seq ? null : current
}
