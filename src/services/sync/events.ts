export type SettingsDomain =
  | 'themePreference'
  | 'locale'
  | 'location'
  | 'ttsVoice'
  | 'thinking'
  | 'search'
  | 'accountProfile'

export type SyncLocalChangeDomain = 'chats' | 'settings'
type SyncLocalChangeListener = (domain: SyncLocalChangeDomain) => void

export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
export const SYNC_FILE_READY_EVENT = 'chat-demo-sync-file-ready'

const TOMBSTONES_STORAGE_KEY = 'chat-demo:sync-tombstones-v1'
const SETTINGS_META_STORAGE_KEY = 'chat-demo:sync-settings-meta-v1'
const CREDENTIAL_META_STORAGE_KEY = 'chat-demo:sync-credential-meta-v1'
const SESSION_HASHES_STORAGE_KEY = 'chat-demo:sync-session-hashes-v1'
const SESSION_RECORDS_STORAGE_KEY = 'chat-demo:sync-session-records-v2'

export type SyncedSessionRecord = {
  hash: string
  updatedAt: number
  title: string
}

const memoryFallbackStorage = new Map<string, string>()

const readStorage = (key: string): string | null => {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(key)
    }
  } catch {
    // 忽略存储不可用
  }
  return memoryFallbackStorage.get(key) ?? null
}

const writeStorage = (key: string, value: string | null): void => {
  try {
    if (typeof localStorage !== 'undefined') {
      if (value === null) {
        localStorage.removeItem(key)
      } else {
        localStorage.setItem(key, value)
      }
      return
    }
  } catch {
    // 忽略存储不可用
  }
  if (value === null) {
    memoryFallbackStorage.delete(key)
  } else {
    memoryFallbackStorage.set(key, value)
  }
}

const readNumberRecord = (key: string): Record<string, number> => {
  const raw = readStorage(key)
  if (!raw) {
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        out[k] = v
      }
    }
    return out
  } catch {
    return {}
  }
}

const writeNumberRecord = (key: string, record: Record<string, number>): void => {
  writeStorage(key, JSON.stringify(record))
}

let suppressionDepth = 0
const listeners = new Set<SyncLocalChangeListener>()

export const isSyncSuppressed = (): boolean => suppressionDepth > 0

/** 在远端回写本地期间抑制本地变更广播，避免触发死循环同步 */
export const withSyncSuppressed = <T>(fn: () => T): T => {
  suppressionDepth += 1
  try {
    return fn()
  } finally {
    suppressionDepth -= 1
  }
}

export const runWithSyncSuppressed = async <T>(fn: () => Promise<T>): Promise<T> => {
  suppressionDepth += 1
  try {
    return await fn()
  } finally {
    suppressionDepth -= 1
  }
}

export const emitSyncLocalChange = (domain: SyncLocalChangeDomain): void => {
  if (suppressionDepth > 0) {
    return
  }
  for (const listener of listeners) {
    listener(domain)
  }
}

export const onSyncLocalChange = (listener: SyncLocalChangeListener): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const pruneTombstones = (
  tombstones: Record<string, number>,
  now = Date.now()
): Record<string, number> => {
  const cutoff = now - TOMBSTONE_RETENTION_MS
  const next: Record<string, number> = {}
  for (const [id, deletedAt] of Object.entries(tombstones)) {
    if (typeof deletedAt === 'number' && Number.isFinite(deletedAt) && deletedAt >= cutoff) {
      next[id] = deletedAt
    }
  }
  return next
}

export const loadLocalSessionTombstones = (now = Date.now()): Record<string, number> =>
  pruneTombstones(readNumberRecord(TOMBSTONES_STORAGE_KEY), now)

export const saveLocalSessionTombstones = (
  tombstones: Record<string, number>,
  now = Date.now()
): void => {
  writeNumberRecord(TOMBSTONES_STORAGE_KEY, pruneTombstones(tombstones, now))
}

export const recordLocalSessionTombstone = (sessionId: string, deletedAt = Date.now()): void => {
  if (suppressionDepth > 0) {
    return
  }
  const current = loadLocalSessionTombstones(deletedAt)
  current[sessionId] = Math.max(current[sessionId] ?? 0, deletedAt)
  writeNumberRecord(TOMBSTONES_STORAGE_KEY, current)
}

export const clearLocalSessionTombstone = (sessionId: string): void => {
  const current = readNumberRecord(TOMBSTONES_STORAGE_KEY)
  if (!Object.hasOwn(current, sessionId)) {
    return
  }
  const next = Object.fromEntries(Object.entries(current).filter(([id]) => id !== sessionId))
  writeNumberRecord(TOMBSTONES_STORAGE_KEY, next)
}

export const getSettingsDomainTimestamps = (): Partial<Record<SettingsDomain, number>> =>
  readNumberRecord(SETTINGS_META_STORAGE_KEY) as Partial<Record<SettingsDomain, number>>

export const setSettingsDomainTimestamps = (
  timestamps: Partial<Record<SettingsDomain, number>>
): void => {
  const clean: Record<string, number> = {}
  for (const [k, v] of Object.entries(timestamps)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      clean[k] = v
    }
  }
  writeNumberRecord(SETTINGS_META_STORAGE_KEY, clean)
}

export const touchSettingsDomain = (domain: SettingsDomain, at = Date.now()): void => {
  if (suppressionDepth > 0) {
    return
  }
  const current = readNumberRecord(SETTINGS_META_STORAGE_KEY)
  current[domain] = Math.max(current[domain] ?? 0, at)
  writeNumberRecord(SETTINGS_META_STORAGE_KEY, current)
}

export const getCredentialTimestamps = (): Record<string, number> =>
  readNumberRecord(CREDENTIAL_META_STORAGE_KEY)

export const setCredentialTimestamps = (timestamps: Record<string, number>): void => {
  writeNumberRecord(CREDENTIAL_META_STORAGE_KEY, timestamps)
}

export const touchCredential = (credentialKey: string, at = Date.now()): void => {
  if (suppressionDepth > 0) {
    return
  }
  const current = readNumberRecord(CREDENTIAL_META_STORAGE_KEY)
  current[credentialKey] = Math.max(current[credentialKey] ?? 0, at)
  writeNumberRecord(CREDENTIAL_META_STORAGE_KEY, current)
}

export const loadSyncedSessionHashes = (): Record<string, string> => {
  const raw = readStorage(SESSION_HASHES_STORAGE_KEY)
  if (!raw) {
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') {
        out[k] = v
      }
    }
    return out
  } catch {
    return {}
  }
}

export const saveSyncedSessionHashes = (hashes: Record<string, string>): void => {
  writeStorage(SESSION_HASHES_STORAGE_KEY, JSON.stringify(hashes))
}

export const loadSyncedSessionRecords = (): Record<string, SyncedSessionRecord> => {
  const raw = readStorage(SESSION_RECORDS_STORAGE_KEY)
  if (!raw) {
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const out: Record<string, SyncedSessionRecord> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (
        v &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        typeof (v as SyncedSessionRecord).hash === 'string' &&
        typeof (v as SyncedSessionRecord).updatedAt === 'number' &&
        typeof (v as SyncedSessionRecord).title === 'string'
      ) {
        out[k] = {
          hash: (v as SyncedSessionRecord).hash,
          updatedAt: (v as SyncedSessionRecord).updatedAt,
          title: (v as SyncedSessionRecord).title,
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

export const saveSyncedSessionRecords = (records: Record<string, SyncedSessionRecord>): void => {
  writeStorage(SESSION_RECORDS_STORAGE_KEY, JSON.stringify(records))
}

export const dispatchSyncFileReady = (fileId: string): void => {
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SYNC_FILE_READY_EVENT, { detail: { fileId } }))
  }
}

export const resetSyncEventStorage = (): void => {
  writeStorage(TOMBSTONES_STORAGE_KEY, null)
  writeStorage(SETTINGS_META_STORAGE_KEY, null)
  writeStorage(CREDENTIAL_META_STORAGE_KEY, null)
  writeStorage(SESSION_HASHES_STORAGE_KEY, null)
  writeStorage(SESSION_RECORDS_STORAGE_KEY, null)
}
