export const isHtmlFile = path => /\.html?$/iu.test(path)
export const isMediaFile = path => /\.(?:mp3|m4a|aac|wav|ogg|opus|flac|mp4|m4v|webm|mov)$/iu.test(path)

export function chatFileAttributes(target) {
  return {
    'data-dsb-chat-file': target.path,
    'data-dsb-chat-file-session': target.sessionId ?? undefined,
    'data-dsb-chat-file-seq': target.seq ?? undefined,
    'data-dsb-chat-file-index': target.index ?? undefined,
    'data-dsb-chat-file-dir': target.isDir ? '' : undefined,
  }
}
