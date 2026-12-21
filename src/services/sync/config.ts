import { create } from 'zustand'
import { randomUuidV4 } from './crypto.js'
import type {
  CloudSyncConfig,
  CloudSyncSecrets,
  S3Preset,
  SyncBackendKind,
  SyncPhase,
  SyncSummary,
  VaultKeyDocument,
  WebDavPreset,
} from './types.js'

export const MAX_FILE_BYTES_OBJECT_STORE = 32 * 1024 * 1024 // 32 MiB (S3 & WebDAV)
export const MAX_FILE_BYTES_GITHUB = 10 * 1024 * 1024 // 10 MiB (GitHub)

export const WEBDAV_PRESETS: Record<
  WebDavPreset,
  { serverUrl: string; dir: string; labelZh: string; labelEn: string }
> = {
  jianguoyun: {
    serverUrl: 'https://dav.jianguoyun.com/dav/',
    dir: '/ChatDemo',
    labelZh: '坚果云',
    labelEn: 'Jianguoyun',
  },
  nas: {
    serverUrl: 'https://',
    dir: '/ChatDemo',
    labelZh: '飞牛 OS / NAS',
    labelEn: 'fnOS / NAS',
  },
  custom: {
    serverUrl: 'https://',
    dir: '/ChatDemo',
    labelZh: '自定义',
    labelEn: 'Custom',
  },
}

export const S3_PRESETS: Record<
  S3Preset,
  { region: string; pathStyle: boolean; prefix: string; labelZh: string; labelEn: string }
> = {
  r2: {
    region: 'auto',
    pathStyle: true,
    prefix: 'chat-demo/',
    labelZh: 'Cloudflare R2',
    labelEn: 'Cloudflare R2',
  },
  oss: {
    region: 'oss-cn-hangzhou',
    pathStyle: false,
    prefix: 'chat-demo/',
    labelZh: '阿里云 OSS',
    labelEn: 'Alibaba OSS',
  },
  custom: {
    region: 'us-east-1',
    pathStyle: true,
    prefix: 'chat-demo/',
    labelZh: '自定义 S3',
    labelEn: 'Custom S3',
  },
}

const CONFIG_STORAGE_KEY = 'chat-demo:cloud-sync-config-v1'
const SECRETS_STORAGE_KEY = 'chat-demo:cloud-sync-secrets-v1'

const memoryFallback = new Map<string, string>()

const readRaw = (key: string): string | null => {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(key)
    }
  } catch {
    // 忽略受限存储
  }
  return memoryFallback.get(key) ?? null
}

const writeRaw = (key: string, value: string): void => {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value)
      return
    }
  } catch {
    // 忽略受限存储
  }
  memoryFallback.set(key, value)
}

export const createDefaultCloudSyncConfig = (): CloudSyncConfig => ({
  enabled: false,
  autoSync: true,
  backendKind: 'webdav',
  deviceId: randomUuidV4(),
  e2eeEnabled: false,
  syncChats: true,
  syncAttachments: true,
  syncSettings: true,
  webdav: {
    preset: 'jianguoyun',
    serverUrl: WEBDAV_PRESETS.jianguoyun.serverUrl,
    username: '',
    dir: WEBDAV_PRESETS.jianguoyun.dir,
  },
  s3: {
    preset: 'r2',
    endpoint: '',
    bucket: '',
    region: S3_PRESETS.r2.region,
    prefix: S3_PRESETS.r2.prefix,
    pathStyle: S3_PRESETS.r2.pathStyle,
    useProxy: false,
  },
  github: {
    repo: '',
    branch: 'main',
  },
})

export const createDefaultCloudSyncSecrets = (): CloudSyncSecrets => ({
  webdavPassword: '',
  s3AccessKeyId: '',
  s3SecretAccessKey: '',
  githubToken: '',
  vaultId: null,
  vaultDekBase64: null,
})

const loadInitialConfig = (): CloudSyncConfig => {
  const defaults = createDefaultCloudSyncConfig()
  const raw = readRaw(CONFIG_STORAGE_KEY)
  if (!raw) {
    writeRaw(CONFIG_STORAGE_KEY, JSON.stringify(defaults))
    return defaults
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CloudSyncConfig>
    const syncChats = parsed.syncChats ?? defaults.syncChats
    const config: CloudSyncConfig = {
      ...defaults,
      ...parsed,
      deviceId: typeof parsed.deviceId === 'string' && parsed.deviceId ? parsed.deviceId : defaults.deviceId,
      syncChats,
      syncAttachments: syncChats ? (parsed.syncAttachments ?? defaults.syncAttachments) : false,
      webdav: { ...defaults.webdav, ...(parsed.webdav ?? {}) },
      s3: { ...defaults.s3, ...(parsed.s3 ?? {}) },
      github: { ...defaults.github, ...(parsed.github ?? {}) },
    }
    return config
  } catch {
    return defaults
  }
}

const loadInitialSecrets = (): CloudSyncSecrets => {
  const defaults = createDefaultCloudSyncSecrets()
  const raw = readRaw(SECRETS_STORAGE_KEY)
  if (!raw) {
    return defaults
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CloudSyncSecrets>
    return {
      ...defaults,
      ...parsed,
      vaultId: typeof parsed.vaultId === 'string' ? parsed.vaultId : null,
      vaultDekBase64: typeof parsed.vaultDekBase64 === 'string' ? parsed.vaultDekBase64 : null,
    }
  } catch {
    return defaults
  }
}

export const getMaxFileBytesForKind = (kind: SyncBackendKind): number =>
  kind === 'github' ? MAX_FILE_BYTES_GITHUB : MAX_FILE_BYTES_OBJECT_STORE

export const isBackendConfigured = (
  config: CloudSyncConfig,
  secrets: CloudSyncSecrets
): boolean => {
  if (config.backendKind === 'webdav') {
    return Boolean(
      config.webdav.serverUrl.trim() &&
        config.webdav.serverUrl.trim() !== 'https://' &&
        config.webdav.username.trim() &&
        secrets.webdavPassword.trim()
    )
  }
  if (config.backendKind === 's3') {
    return Boolean(
      config.s3.endpoint.trim() &&
        config.s3.bucket.trim() &&
        secrets.s3AccessKeyId.trim() &&
        secrets.s3SecretAccessKey.trim()
    )
  }
  return Boolean(
    config.github.repo.trim().includes('/') &&
      config.github.branch.trim() &&
      secrets.githubToken.trim()
  )
}

export const getBackendDisplayLabel = (
  config: CloudSyncConfig,
  secrets: CloudSyncSecrets,
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): string => {
  if (!isBackendConfigured(config, secrets)) {
    return locale === 'zh-CN' ? '未配置' : 'Not configured'
  }
  if (config.backendKind === 'webdav') {
    const preset = WEBDAV_PRESETS[config.webdav.preset] ?? WEBDAV_PRESETS.custom
    return locale === 'zh-CN' ? `${preset.labelZh} WebDAV` : `${preset.labelEn} WebDAV`
  }
  if (config.backendKind === 's3') {
    const preset = S3_PRESETS[config.s3.preset] ?? S3_PRESETS.custom
    return locale === 'zh-CN' ? preset.labelZh : preset.labelEn
  }
  return 'GitHub'
}

export type CloudSyncStoreState = {
  config: CloudSyncConfig
  secrets: CloudSyncSecrets
  syncing: boolean
  phase: SyncPhase
  needsUnlock: boolean
  remoteVaultKey: VaultKeyDocument | null
  lastSyncedAt: number | null
  lastError: string | null
  lastSummary: SyncSummary | null
  syncedSessionCount: number | null
}

export const useCloudSyncStore = create<CloudSyncStoreState>(() => ({
  config: loadInitialConfig(),
  secrets: loadInitialSecrets(),
  syncing: false,
  phase: 'idle',
  needsUnlock: false,
  remoteVaultKey: null,
  lastSyncedAt: null,
  lastError: null,
  lastSummary: null,
  syncedSessionCount: null,
}))

export const persistCloudSyncConfig = (config: CloudSyncConfig): void => {
  writeRaw(CONFIG_STORAGE_KEY, JSON.stringify(config))
  useCloudSyncStore.setState({ config })
}

export const updateCloudSyncConfig = (
  updater: Partial<CloudSyncConfig> | ((prev: CloudSyncConfig) => CloudSyncConfig)
): CloudSyncConfig => {
  const prev = useCloudSyncStore.getState().config
  const draft = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }
  const next: CloudSyncConfig = {
    ...draft,
    syncAttachments: draft.syncChats ? draft.syncAttachments : false,
  }
  persistCloudSyncConfig(next)
  return next
}

export const persistCloudSyncSecrets = (secrets: CloudSyncSecrets): void => {
  writeRaw(SECRETS_STORAGE_KEY, JSON.stringify(secrets))
  useCloudSyncStore.setState({ secrets })
}

export const updateCloudSyncSecrets = (
  updater: Partial<CloudSyncSecrets> | ((prev: CloudSyncSecrets) => CloudSyncSecrets)
): CloudSyncSecrets => {
  const prev = useCloudSyncStore.getState().secrets
  const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }
  persistCloudSyncSecrets(next)
  return next
}

export const clearCachedVaultKey = (): void => {
  updateCloudSyncSecrets({ vaultId: null, vaultDekBase64: null })
}

export const setCloudSyncRuntimeState = (
  patch: Partial<Omit<CloudSyncStoreState, 'config' | 'secrets'>>
): void => {
  useCloudSyncStore.setState(patch)
}
