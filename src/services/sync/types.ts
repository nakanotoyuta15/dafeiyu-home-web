import type { Locale, ThemePreference } from '../settings.js'
import type { UserLocation } from '../location.js'
import type { TtsVoice } from '../api/speech.js'
import type { SettingsDomain } from './events.js'

export type { SettingsDomain }

export type SyncBackendKind = 's3' | 'webdav' | 'github'

export type WebDavPreset = 'jianguoyun' | 'nas' | 'custom'
export type S3Preset = 'r2' | 'oss' | 'custom'

export type WebDavBackendConfig = {
  preset: WebDavPreset
  serverUrl: string
  username: string
  dir: string
}

export type S3BackendConfig = {
  preset: S3Preset
  endpoint: string
  bucket: string
  region: string
  prefix: string
  pathStyle: boolean
  useProxy?: boolean
}

export type GithubBackendConfig = {
  repo: string
  branch: string
}

export type CloudSyncConfig = {
  enabled: boolean
  autoSync: boolean
  backendKind: SyncBackendKind
  deviceId: string
  e2eeEnabled: boolean
  syncChats: boolean
  syncAttachments: boolean
  syncSettings: boolean
  webdav: WebDavBackendConfig
  s3: S3BackendConfig
  github: GithubBackendConfig
}

export type CloudSyncSecrets = {
  webdavPassword: string
  s3AccessKeyId: string
  s3SecretAccessKey: string
  githubToken: string
  vaultId: string | null
  vaultDekBase64: string | null
}

export type Argon2KdfParams = {
  m: number
  t: number
  p: number
  dkLen: number
}

export type VaultKeyDocument = {
  version: 1
  vaultId: string
  kdf: 'argon2id'
  kdfParams: Argon2KdfParams
  saltBase64: string
  cipher: 'xchacha20poly1305'
  nonceBase64: string
  wrappedDekBase64: string
}

export type WireHead = {
  version: 2
  vaultKey: VaultKeyDocument | null
  manifest: string
}

export type SyncManifestSessionEntry = {
  updatedAt: number
  contentHash: string
  fileIds: string[]
  objectKey?: string
}

export type SyncManifestFileEntry = {
  size: number
  mimeType: string
  sha256: string
  objectKey?: string
}

export type SyncManifestSettingsEntry = {
  updatedAt: number
  contentHash: string
  hasSecrets: boolean
  objectKey?: string
  secretsObjectKey?: string
}

export type SyncManifest = {
  version: 1
  deviceId: string
  updatedAt: number
  sessions: Record<string, SyncManifestSessionEntry>
  sessionTombstones: Record<string, number>
  pinnedSessions?: {
    ids: string[]
    updatedAt: number
  }
  files: Record<string, SyncManifestFileEntry>
  settings?: SyncManifestSettingsEntry
}

export type SyncedSettingsSnapshot = {
  version: 1
  updatedAt: number
  domainUpdatedAt: Partial<Record<SettingsDomain, number>>
  themePreference?: ThemePreference
  locale?: Locale
  location?: UserLocation | null
  ttsVoice?: TtsVoice
  thinking?: boolean
  search?: boolean
  accountProfile?: {
    nickname?: string
    avatar?: string
  } | null
}

export type SyncedSecretsSnapshot = {
  version: 1
  updatedAt: number
  credentialUpdatedAt: Record<string, number>
  apiKey: string | null
}

export type SyncObjectPut = {
  path: string
  bytes: Uint8Array
  contentType?: string
}

export interface SyncBackend {
  readonly kind: SyncBackendKind
  readonly maxFileBytes: number
  testConnection(signal?: AbortSignal): Promise<{ detail: string }>
  getObject(path: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; etag?: string } | null>
  putObject(
    path: string,
    bytes: Uint8Array,
    options?: { contentType?: string; ifMatch?: string; ifNoneMatch?: '*' },
    signal?: AbortSignal
  ): Promise<{ etag?: string }>
  deleteObject(path: string, signal?: AbortSignal): Promise<void>
  commitBatch?(
    ops: {
      puts: SyncObjectPut[]
      deletes: string[]
      expectedHead?: string | null
    },
    signal?: AbortSignal
  ): Promise<void>
}

export type SyncPhase =
  | 'idle'
  | 'syncing_meta'
  | 'syncing_attachments'
  | 'migrating'
  | 'needs_unlock'
  | 'error'

export type SyncSummary = {
  pulledSessions: number
  pushedSessions: number
  deletedSessions: number
  uploadedFiles: number
  downloadedFiles: number
  oversizedFiles: number
  deferredSessions: number
  hasMoreChanges?: boolean
  settingsUpdated: boolean
}

export type SyncRunResult =
  | { status: 'ok'; summary: SyncSummary }
  | { status: 'needs_unlock'; remoteVaultKey: VaultKeyDocument }
  | { status: 'skipped'; reason: string }
  | { status: 'error'; error: Error }
