// Shared IM chat origin helpers used across IM routing, hand-offs, and group report-back.

const sameChatAccount = (a, b) => a != null && b != null && !a.mixed && !b.mixed
  && a.connId === b.connId && a.chatKey === b.chatKey
  && (a.accountEpoch ?? 0) === (b.accountEpoch ?? 0)

// Follow-ups in a topic have different message IDs but share the thread.
export const sameImChat = (a, b) => sameChatAccount(a, b) && a.topic?.threadId === b.topic?.threadId

const sameSenderAndBinding = (a, b) => a.senderId === b.senderId && a.binding === b.binding

export const sameImOrigin = (a, b) => sameImChat(a, b) && sameSenderAndBinding(a, b)

// In ordinary groups a missing thread ID identifies the main chat.
export const isOtherImTopic = (a, b) => sameChatAccount(a, b) && sameSenderAndBinding(a, b)
  && a.topic?.threadId !== b.topic?.threadId

export const normalizeImOrigin = (entry) => (entry?.connId === undefined || entry?.chatKey === undefined
  ? undefined
  : {
      connId: entry.connId,
      chatKey: entry.chatKey,
      ...(entry.topic ? { topic: { threadId: entry.topic.threadId, messageId: entry.topic.messageId } } : {}),
      // Keep the legacy shape for epoch zero. Missing never means "any account".
      ...(entry.accountEpoch ? { accountEpoch: entry.accountEpoch } : {}),
      ...(entry.senderId !== undefined ? { senderId: entry.senderId } : {}),
      ...(entry.binding !== undefined ? { binding: entry.binding } : {}),
    })
