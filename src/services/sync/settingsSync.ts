import type { TtsVoice } from '../api/speech.js'
import type { UserLocation } from '../location.js'
import {
  setApiKey,
  setLocale,
  setLocation,
  setSearch,
  setThemePreference,
  setThinking,
  setTtsVoice,
  useSettings,
  type Locale,
  type ThemePreference,
} from '../settings.js'
import { sha256Hex } from './crypto.js'
import {
  getCredentialTimestamps,
  getSettingsDomainTimestamps,
  setCredentialTimestamps,
  setSettingsDomainTimestamps,
  withSyncSuppressed,
  type SettingsDomain,
} from './events.js'
import type { SyncedSecretsSnapshot, SyncedSettingsSnapshot } from './types.js'

const SYNCED_SETTINGS_DOMAINS: SettingsDomain[] = [
  'themePreference',
  'locale',
  'location',
  'ttsVoice',
  'thinking',
  'search',
  'accountProfile',
]

export type SettingsSyncAdapter = {
  getSettings: () => {
    apiKey: string | null
    locale: Locale
    themePreference: ThemePreference
    location: UserLocation | null
    ttsVoice: TtsVoice
    thinking: boolean
    search: boolean
  }
  applySettings: (patch: Partial<{
    locale: Locale
    themePreference: ThemePreference
    location: UserLocation | null
    ttsVoice: TtsVoice
    thinking: boolean
    search: boolean
  }>) => void
  applyApiKey: (apiKey: string | null) => void
  getDomainTimestamps: () => Partial<Record<SettingsDomain, number>>
  setDomainTimestamps: (timestamps: Partial<Record<SettingsDomain, number>>) => void
  getCredentialTimestamps: () => Record<string, number>
  setCredentialTimestamps: (timestamps: Record<string, number>) => void
}

export const defaultSettingsSyncAdapter: SettingsSyncAdapter = {
  getSettings: () => {
    const s = useSettings.getState()
    return {
      apiKey: s.apiKey,
      locale: s.locale,
      themePreference: s.themePreference,
      location: s.location,
      ttsVoice: s.ttsVoice,
      thinking: s.thinking,
      search: s.search,
    }
  },
  applySettings: (patch) => {
    withSyncSuppressed(() => {
      if (patch.themePreference !== undefined) {
        setThemePreference(patch.themePreference)
      }
      if (patch.locale !== undefined) {
        setLocale(patch.locale)
      }
      if (patch.location !== undefined) {
        setLocation(patch.location)
      }
      if (patch.ttsVoice !== undefined) {
        setTtsVoice(patch.ttsVoice)
      }
      if (patch.thinking !== undefined) {
        setThinking(patch.thinking)
      }
      if (patch.search !== undefined) {
        setSearch(patch.search)
      }
    })
  },
  applyApiKey: (apiKey) => {
    withSyncSuppressed(() => {
      setApiKey(apiKey)
    })
  },
  getDomainTimestamps: getSettingsDomainTimestamps,
  setDomainTimestamps: setSettingsDomainTimestamps,
  getCredentialTimestamps,
  setCredentialTimestamps,
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** 采集非敏感设置快照（严格不含 API Key） */
export const collectLocalSettingsSnapshot = (
  adapter: SettingsSyncAdapter = defaultSettingsSyncAdapter
): SyncedSettingsSnapshot => {
  const s = adapter.getSettings()
  const domainUpdatedAt = { ...adapter.getDomainTimestamps() }
  const maxDomainTs = Object.values(domainUpdatedAt).reduce<number>(
    (max, ts) => (typeof ts === 'number' && ts > max ? ts : max),
    0
  )
  return {
    version: 1,
    updatedAt: maxDomainTs,
    domainUpdatedAt,
    themePreference: s.themePreference,
    locale: s.locale,
    location: s.location,
    ttsVoice: s.ttsVoice,
    thinking: s.thinking,
    search: s.search,
  }
}

export const hashSettingsSnapshot = (snapshot: SyncedSettingsSnapshot): string =>
  sha256Hex(
    JSON.stringify({
      version: snapshot.version,
      themePreference: snapshot.themePreference,
      locale: snapshot.locale,
      location: snapshot.location ?? null,
      ttsVoice: snapshot.ttsVoice,
      thinking: snapshot.thinking,
      search: snapshot.search,
      accountProfile: snapshot.accountProfile ?? null,
      domainUpdatedAt: Object.fromEntries(
        SYNCED_SETTINGS_DOMAINS.filter((d) => snapshot.domainUpdatedAt[d] !== undefined).map((d) => [
          d,
          snapshot.domainUpdatedAt[d],
        ])
      ),
    })
  )

const readDomainValue = (snapshot: SyncedSettingsSnapshot, domain: SettingsDomain): unknown => {
  switch (domain) {
    case 'themePreference':
      return snapshot.themePreference
    case 'locale':
      return snapshot.locale
    case 'location':
      return snapshot.location
    case 'ttsVoice':
      return snapshot.ttsVoice
    case 'thinking':
      return snapshot.thinking
    case 'search':
      return snapshot.search
    case 'accountProfile':
      return snapshot.accountProfile
  }
}

const writeDomainValue = (
  target: SyncedSettingsSnapshot,
  domain: SettingsDomain,
  value: unknown
): void => {
  switch (domain) {
    case 'themePreference':
      if (value === 'light' || value === 'dark' || value === 'system') {
        target.themePreference = value
      }
      break
    case 'locale':
      if (value === 'zh-CN' || value === 'en-US') {
        target.locale = value
      }
      break
    case 'location':
      if (value === null || (typeof value === 'object' && value !== null)) {
        target.location = value as UserLocation | null
      }
      break
    case 'ttsVoice':
      if (value === 'stella' || value === 'tide') {
        target.ttsVoice = value
      }
      break
    case 'thinking':
      if (typeof value === 'boolean') {
        target.thinking = value
      }
      break
    case 'search':
      if (typeof value === 'boolean') {
        target.search = value
      }
      break
    case 'accountProfile':
      if (value === null || (typeof value === 'object' && value !== null)) {
        target.accountProfile = value as SyncedSettingsSnapshot['accountProfile']
      }
      break
  }
}

/** 按子域时间戳执行 LWW 双向合并 */
export const mergeSettingsSnapshots = (
  local: SyncedSettingsSnapshot,
  remote: SyncedSettingsSnapshot | null
): {
  merged: SyncedSettingsSnapshot
  localChanged: boolean
  remoteChanged: boolean
} => {
  if (!remote) {
    return { merged: local, localChanged: false, remoteChanged: true }
  }
  const merged: SyncedSettingsSnapshot = {
    version: 1,
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
    domainUpdatedAt: {},
    themePreference: local.themePreference,
    locale: local.locale,
    location: local.location,
    ttsVoice: local.ttsVoice,
    thinking: local.thinking,
    search: local.search,
    accountProfile: local.accountProfile,
  }
  let localChanged = false
  let remoteChanged = false

  for (const domain of SYNCED_SETTINGS_DOMAINS) {
    const localTs = local.domainUpdatedAt[domain] ?? 0
    const remoteTs = remote.domainUpdatedAt[domain] ?? 0
    const localVal = readDomainValue(local, domain)
    const remoteVal = readDomainValue(remote, domain)

    if (remoteVal !== undefined && (remoteTs > localTs || (remoteTs === localTs && localTs === 0 && remoteTs > 0))) {
      writeDomainValue(merged, domain, remoteVal)
      merged.domainUpdatedAt[domain] = remoteTs
      if (!sameValue(localVal, remoteVal) || localTs !== remoteTs) {
        localChanged = true
      }
    } else if (localVal !== undefined && localTs > remoteTs) {
      writeDomainValue(merged, domain, localVal)
      merged.domainUpdatedAt[domain] = localTs
      if (!sameValue(remoteVal, localVal) || remoteTs !== localTs) {
        remoteChanged = true
      }
    } else if (remoteVal !== undefined && localVal === undefined) {
      writeDomainValue(merged, domain, remoteVal)
      if (remoteTs > 0) {
        merged.domainUpdatedAt[domain] = remoteTs
      }
      localChanged = true
    } else {
      const winnerVal = remoteVal !== undefined && remoteTs > 0 ? remoteVal : localVal
      const winnerTs = Math.max(localTs, remoteTs)
      if (winnerVal !== undefined) {
        writeDomainValue(merged, domain, winnerVal)
      }
      if (winnerTs > 0) {
        merged.domainUpdatedAt[domain] = winnerTs
      }
      if (!sameValue(localVal, winnerVal)) {
        localChanged = true
      }
      if (!sameValue(remoteVal, winnerVal)) {
        remoteChanged = true
      }
    }
  }

  merged.updatedAt = Object.values(merged.domainUpdatedAt).reduce<number>(
    (max, ts) => (typeof ts === 'number' && ts > max ? ts : max),
    merged.updatedAt
  )

  return { merged, localChanged, remoteChanged }
}

export const applyMergedSettingsSnapshot = (
  merged: SyncedSettingsSnapshot,
  adapter: SettingsSyncAdapter = defaultSettingsSyncAdapter
): void => {
  adapter.applySettings({
    themePreference: merged.themePreference,
    locale: merged.locale,
    location: merged.location,
    ttsVoice: merged.ttsVoice,
    thinking: merged.thinking,
    search: merged.search,
  })
  adapter.setDomainTimestamps(merged.domainUpdatedAt)
}

/** 仅在 E2EE 模式下采集 API Key 凭据快照 */
export const collectLocalSecretsSnapshot = (
  adapter: SettingsSyncAdapter = defaultSettingsSyncAdapter
): SyncedSecretsSnapshot => {
  const apiKey = adapter.getSettings().apiKey
  const credentialUpdatedAt = { ...adapter.getCredentialTimestamps() }
  const ts = credentialUpdatedAt['apiKey'] ?? (apiKey ? 1 : 0)
  if (apiKey && !credentialUpdatedAt['apiKey']) {
    credentialUpdatedAt['apiKey'] = ts
  }
  return {
    version: 1,
    updatedAt: ts,
    credentialUpdatedAt,
    apiKey,
  }
}

export const mergeSecretsSnapshots = (
  local: SyncedSecretsSnapshot,
  remote: SyncedSecretsSnapshot | null
): {
  merged: SyncedSecretsSnapshot
  localChanged: boolean
  remoteChanged: boolean
} => {
  if (!remote) {
    const shouldPush = local.apiKey !== null || (local.credentialUpdatedAt['apiKey'] ?? 0) > 0
    return { merged: local, localChanged: false, remoteChanged: shouldPush }
  }
  const localTs = local.credentialUpdatedAt['apiKey'] ?? 0
  const remoteTs = remote.credentialUpdatedAt['apiKey'] ?? 0

  let winnerKey: string | null
  let winnerTs: number
  if (remoteTs > localTs) {
    winnerKey = remote.apiKey
    winnerTs = remoteTs
  } else if (localTs > remoteTs) {
    winnerKey = local.apiKey
    winnerTs = localTs
  } else {
    winnerKey = remote.apiKey ?? local.apiKey
    winnerTs = Math.max(localTs, remoteTs)
  }

  const merged: SyncedSecretsSnapshot = {
    version: 1,
    updatedAt: winnerTs,
    credentialUpdatedAt: winnerTs > 0 ? { apiKey: winnerTs } : {},
    apiKey: winnerKey,
  }

  return {
    merged,
    localChanged: local.apiKey !== winnerKey || localTs !== winnerTs,
    remoteChanged: remote.apiKey !== winnerKey || remoteTs !== winnerTs,
  }
}

export const applyMergedSecretsSnapshot = (
  merged: SyncedSecretsSnapshot,
  adapter: SettingsSyncAdapter = defaultSettingsSyncAdapter
): void => {
  adapter.applyApiKey(merged.apiKey)
  adapter.setCredentialTimestamps(merged.credentialUpdatedAt)
}
