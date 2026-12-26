// Native (iOS / Android) app-private file storage for non-secret official announcements
// cache and dismissed IDs. Avoids expo-secure-store's 2048-byte Keychain/Keystore limit.
import { File, FileMode, Paths } from 'expo-file-system'
import type { AnnouncementsStorage } from './announcements-core.ts'

const FILE_NAME = 'dsbot-announcements.json'
const MAX_READ_BYTES = 1024 * 1024

function stateFile(): File {
  return new File(Paths.document, FILE_NAME)
}

export const announcementsStorage: AnnouncementsStorage = {
  async getItemAsync(_key: string): Promise<string | null> {
    const file = stateFile()
    if (!file.exists) return null
    const size = file.size
    if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0 || size > MAX_READ_BYTES) {
      return null
    }
    const handle = file.open(FileMode.ReadOnly)
    try {
      const bytes = await handle.readBytes(size)
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    } finally {
      handle.close()
    }
  },
  async setItemAsync(_key: string, value: string): Promise<void> {
    const bytes = new TextEncoder().encode(value)
    const file = stateFile()
    if (!file.exists) file.create()
    const handle = file.open(FileMode.Truncate)
    try {
      await handle.writeBytes(bytes)
    } finally {
      handle.close()
    }
  },
}
