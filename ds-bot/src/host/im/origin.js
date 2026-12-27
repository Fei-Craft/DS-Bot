// Shared IM chat origin helpers used across IM routing, hand-offs, and group report-back.

// Two topics can share a chat binding, but must never share a turn's replies.
// Follow-ups within one topic have different message IDs.
export const sameImChat = (a, b) => a !== undefined && b !== undefined
  && a.connId === b.connId && a.chatKey === b.chatKey
  && a.topic?.threadId === b.topic?.threadId

export const sameImOrigin = (a, b) => sameImChat(a, b)
  && a.senderId === b.senderId && a.binding === b.binding

export const normalizeImOrigin = (entry) => (entry?.connId === undefined || entry?.chatKey === undefined
  ? undefined
  : {
      connId: entry.connId,
      chatKey: entry.chatKey,
      ...(entry.topic ? { topic: { threadId: entry.topic.threadId, messageId: entry.topic.messageId } } : {}),
      ...(entry.senderId !== undefined ? { senderId: entry.senderId } : {}),
      ...(entry.binding !== undefined ? { binding: entry.binding } : {}),
    })
