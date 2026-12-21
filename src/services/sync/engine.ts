import * as db from '../chat/db.js'
import {
  collectSessionFileIds,
  computeSessionContentHash,
  mergeSessions,
  stripServerFileHandles,
} from '../chat/history/mergeSessions.js'
import {
  applyRemoteSessionSync,
  getActiveSessionId,
  getStreamingSessionIds,
  useChatStore,
} from '../chat/store.js'
import type { Session, SessionSummary } from '../chat/types.js'
import { SyncBackendError, SyncConflictError } from './backends/errors.js'
import { GithubSyncBackend } from './backends/github.js'
import { S3SyncBackend } from './backends/s3.js'
import { WebDavSyncBackend } from './backends/webdav.js'
import {
  clearCachedVaultKey,
  isBackendConfigured,
  setCloudSyncRuntimeState,
  updateCloudSyncConfig,
  updateCloudSyncSecrets,
  useCloudSyncStore,
} from './config.js'
import {
  base64ToBytes,
  bytesToBase64,
  createVaultKey,
  decodeUtf8,
  randomUuidV4,
  rewrapVaultKey,
  sha256Hex,
  unlockVaultKey,
  utf8Bytes,
} from './crypto.js'
import {
  dispatchSyncFileReady,
  loadLocalSessionTombstones,
  loadSyncedSessionHashes,
  loadSyncedSessionRecords,
  pruneTombstones,
  saveLocalSessionTombstones,
  saveSyncedSessionHashes,
  saveSyncedSessionRecords,
  type SyncedSessionRecord,
} from './events.js'
import {
  SYNC_HEAD_PATH,
  canonicalFilePath,
  canonicalSecretsPath,
  canonicalSessionPath,
  canonicalSettingsPath,
  computeRetiredPaths,
  decodeSyncObject,
  encodeSyncObject,
  makeVersionedObjectKey,
  migrateRemoteVault,
  publishHead,
  readRemoteHead,
  resolveObjectKey,
} from './remoteState.js'
import {
  applyMergedSecretsSnapshot,
  applyMergedSettingsSnapshot,
  collectLocalSecretsSnapshot,
  collectLocalSettingsSnapshot,
  defaultSettingsSyncAdapter,
  hashSettingsSnapshot,
  mergeSecretsSnapshots,
  mergeSettingsSnapshots,
  type SettingsSyncAdapter,
} from './settingsSync.js'
import type { HttpTransport } from './transport.js'
import type {
  Argon2KdfParams,
  CloudSyncConfig,
  CloudSyncSecrets,
  SyncBackend,
  SyncManifest,
  SyncObjectPut,
  SyncPhase,
  SyncRunResult,
  SyncSummary,
  SyncedSecretsSnapshot,
  SyncedSettingsSnapshot,
  VaultKeyDocument,
} from './types.js'

const MAX_CAS_ATTEMPTS = 3
const ATTACHMENT_CONCURRENCY = 2
const PREFETCH_RECENT_SESSION_COUNT = 5
/** 每批最多同步的变更会话数（分批落盘检查点，防大批量卡顿与中途失败重头再来） */
const MAX_SESSIONS_PER_BATCH = 10

/** 浏览器环境下让出主线程一帧，保证动画、滚动与点击交互丝滑不被同步计算阻塞 */
const yieldToMain = (): Promise<void> =>
  typeof window !== 'undefined'
    ? new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
    : Promise.resolve()

const removeRecordKey = (record: Record<string, unknown>, key: string): void => {
  Reflect.deleteProperty(record, key)
}

/** 全局异步互斥锁：保证同一时刻最多执行一个同步/迁移/改密任务 */
class SyncMutex {
  private tail: Promise<void> = Promise.resolve()

  run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail
    let release = () => {}
    this.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    return prev.then(fn).finally(() => release())
  }
}

const globalSyncMutex = new SyncMutex()

export const createSyncBackend = (
  config: CloudSyncConfig,
  secrets: CloudSyncSecrets,
  transport?: HttpTransport
): SyncBackend => {
  if (config.backendKind === 'webdav') {
    return new WebDavSyncBackend(config.webdav, secrets.webdavPassword, transport)
  }
  if (config.backendKind === 's3') {
    return new S3SyncBackend(
      config.s3,
      secrets.s3AccessKeyId,
      secrets.s3SecretAccessKey,
      transport
    )
  }
  return new GithubSyncBackend(config.github, secrets.githubToken, transport)
}

export type SyncLocalAdapter = {
  getConfig: () => CloudSyncConfig
  updateConfig: (patch: Partial<CloudSyncConfig>) => CloudSyncConfig
  getSecrets: () => CloudSyncSecrets
  updateSecrets: (patch: Partial<CloudSyncSecrets>) => CloudSyncSecrets
  setRuntimeState: (patch: {
    syncing?: boolean
    phase?: SyncPhase
    needsUnlock?: boolean
    remoteVaultKey?: VaultKeyDocument | null
    lastSyncedAt?: number | null
    lastError?: string | null
    lastSummary?: SyncSummary | null
    syncedSessionCount?: number | null
  }) => void
  listSessionSummaries: () => Promise<SessionSummary[]>
  loadSession: (id: string) => Promise<Session | undefined>
  applyRemoteSessionSync: (changes: {
    upsertedSessions: Session[]
    deletedSessionIds: string[]
  }) => Promise<void>
  getStreamingSessionIds: () => Set<string>
  getActiveSessionId: () => string | null
  existingFileIds: (ids: string[]) => Promise<Set<string>>
  loadFile: (id: string) => Promise<Blob | undefined>
  saveFiles: (files: db.StoredFile[]) => Promise<void>
  loadTombstones: (now?: number) => Record<string, number>
  saveTombstones: (tombstones: Record<string, number>, now?: number) => void
  loadSyncedHashes: () => Record<string, string>
  saveSyncedHashes: (hashes: Record<string, string>) => void
  loadSyncedRecords?: () => Record<string, SyncedSessionRecord>
  saveSyncedRecords?: (records: Record<string, SyncedSessionRecord>) => void
  settings: SettingsSyncAdapter
  onFileReady?: (fileId: string) => void
  onSessionsPulled?: (count: number) => void
}

export const createDefaultLocalAdapter = (options?: {
  onSessionsPulled?: (count: number) => void
}): SyncLocalAdapter => ({
  getConfig: () => useCloudSyncStore.getState().config,
  updateConfig: (patch) => updateCloudSyncConfig(patch),
  getSecrets: () => useCloudSyncStore.getState().secrets,
  updateSecrets: (patch) => updateCloudSyncSecrets(patch),
  setRuntimeState: (patch) => setCloudSyncRuntimeState(patch),
  listSessionSummaries: async () => {
    const state = useChatStore.getState()
    if (state.ready) {
      return state.sessions
    }
    return db.loadSessionSummaries()
  },
  loadSession: async (id) => {
    const cache = useChatStore.getState().sessionCache
    if (Object.hasOwn(cache, id)) {
      return cache[id]
    }
    return db.loadSession(id)
  },
  applyRemoteSessionSync,
  getStreamingSessionIds,
  getActiveSessionId,
  existingFileIds: db.existingFileIds,
  loadFile: db.loadFile,
  saveFiles: db.saveFiles,
  loadTombstones: loadLocalSessionTombstones,
  saveTombstones: saveLocalSessionTombstones,
  loadSyncedHashes: loadSyncedSessionHashes,
  saveSyncedHashes: saveSyncedSessionHashes,
  loadSyncedRecords: loadSyncedSessionRecords,
  saveSyncedRecords: saveSyncedSessionRecords,
  settings: defaultSettingsSyncAdapter,
  onFileReady: dispatchSyncFileReady,
  onSessionsPulled: options?.onSessionsPulled,
})

const getCachedDek = (secrets: CloudSyncSecrets): { vaultId: string; dek: Uint8Array } | null => {
  if (!secrets.vaultId || !secrets.vaultDekBase64) {
    return null
  }
  try {
    const dek = base64ToBytes(secrets.vaultDekBase64)
    if (dek.byteLength !== 32) {
      return null
    }
    return { vaultId: secrets.vaultId, dek }
  } catch {
    return null
  }
}

const emptySummary = (): SyncSummary => ({
  pulledSessions: 0,
  pushedSessions: 0,
  deletedSessions: 0,
  uploadedFiles: 0,
  downloadedFiles: 0,
  oversizedFiles: 0,
  deferredSessions: 0,
  settingsUpdated: false,
})

const runConcurrent = async <T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> => {
  let cursor = 0
  const tasks = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor
      cursor += 1
      await worker(items[idx])
    }
  })
  await Promise.all(tasks)
}

const blobToBytes = async (blob: Blob): Promise<Uint8Array> =>
  new Uint8Array(await blob.arrayBuffer())

const verifyAndBuildBlob = (
  rawBytes: Uint8Array,
  expectedSize: number,
  expectedSha256: string,
  mimeType: string
): Blob => {
  if (rawBytes.byteLength !== expectedSize) {
    throw new SyncBackendError(
      `远端附件字节长度校验失败（期望 ${expectedSize}，实际 ${rawBytes.byteLength}）`,
      { code: 'CORRUPTED_FILE' }
    )
  }
  const actualSha = sha256Hex(rawBytes)
  if (actualSha !== expectedSha256) {
    throw new SyncBackendError('远端附件 SHA-256 完整性校验失败，已拒绝写入本地', {
      code: 'CORRUPTED_FILE',
    })
  }
  const copy = new ArrayBuffer(rawBytes.byteLength)
  new Uint8Array(copy).set(rawBytes)
  return new Blob([copy], { type: mimeType || 'application/octet-stream' })
}

const parseJsonObject = <T>(bytes: Uint8Array, label: string): T => {
  try {
    return JSON.parse(decodeUtf8(bytes)) as T
  } catch (error) {
    throw new SyncBackendError(`远端 ${label} JSON 解析失败`, {
      code: 'INVALID_PAYLOAD',
      cause: error,
    })
  }
}

export const runSyncEngine = async (params: {
  backend: SyncBackend
  adapter: SyncLocalAdapter
  signal?: AbortSignal
  /** 仅用于测试：在提交阶段一与本地写回之间插入钩子，模拟网络等待期间用户并发输入 */
  beforeHydrateHook?: () => Promise<void> | void
}): Promise<SyncRunResult> => {
  const { backend, adapter, signal, beforeHydrateHook } = params
  const summary = emptySummary()

  adapter.setRuntimeState({
    syncing: true,
    phase: 'syncing_meta',
    lastError: null,
  })

  try {
    let finalManifest: SyncManifest | null = null
    let finalVaultKey: VaultKeyDocument | null = null
    let finalDek: Uint8Array | null = null
    let finalEtag: string | null = null

    // ==================== 阶段一：元数据、会话分支树与设置同步（CAS 重试循环） ====================
    for (let attempt = 0; attempt <= MAX_CAS_ATTEMPTS; attempt += 1) {
      const config = adapter.getConfig()
      const secrets = adapter.getSecrets()
      const cachedDek = getCachedDek(secrets)

      const snapshot = await readRemoteHead(backend, cachedDek, signal)

      // 1. 锁态与加密一致性守卫
      if (snapshot.locked) {
        adapter.setRuntimeState({
          syncing: false,
          phase: 'needs_unlock',
          needsUnlock: true,
          remoteVaultKey: snapshot.vaultKey,
          lastError: null,
        })
        return { status: 'needs_unlock', remoteVaultKey: snapshot.vaultKey }
      }

      if (config.e2eeEnabled && snapshot.exists && snapshot.vaultKey === null) {
        throw new SyncBackendError(
          '本机已开启端到端加密，但云端为明文数据，为防止泄露已中止同步。请前往「端到端加密」重新确认加密状态。',
          { code: 'E2EE_MISMATCH' }
        )
      }

      if (snapshot.vaultKey !== null && !config.e2eeEnabled) {
        adapter.updateConfig({ e2eeEnabled: true })
      }

      const effectiveEncrypted = snapshot.vaultKey !== null
      const activeDek = effectiveEncrypted ? (cachedDek?.dek ?? null) : null
      if (effectiveEncrypted && !activeDek) {
        throw new SyncBackendError('缺少已解锁的加密主密钥', { code: 'MISSING_DEK' })
      }
      if (!snapshot.exists && config.e2eeEnabled) {
        throw new SyncBackendError('端到端加密尚未在云端初始化，请先在「端到端加密」页设置同步口令', {
          code: 'E2EE_UNINITIALIZED',
        })
      }

      const now = Date.now()
      const batchUuid = randomUuidV4()
      const remoteManifest = snapshot.manifest
      const nextManifest: SyncManifest = {
        version: 1,
        deviceId: config.deviceId,
        updatedAt: now,
        sessions: remoteManifest ? { ...remoteManifest.sessions } : {},
        sessionTombstones: pruneTombstones(
          remoteManifest ? { ...remoteManifest.sessionTombstones } : {},
          now
        ),
        pinnedSessions: remoteManifest?.pinnedSessions
          ? { ...remoteManifest.pinnedSessions }
          : undefined,
        files: remoteManifest ? { ...remoteManifest.files } : {},
        settings: remoteManifest?.settings ? { ...remoteManifest.settings } : undefined,
      }

      const stagedPuts: SyncObjectPut[] = []
      let remoteMutated = !snapshot.exists

      const upsertedSessions: Session[] = []
      const deletedSessionIds: string[] = []
      const mergeBases = new Map<string, string | null>()
      const syncedHashes = adapter.loadSyncedHashes()
      const nextSyncedHashes: Record<string, string> = { ...syncedHashes }
      const syncedRecords = adapter.loadSyncedRecords ? adapter.loadSyncedRecords() : {}
      const nextSyncedRecords: Record<string, SyncedSessionRecord> = { ...syncedRecords }
      const localTombstones = adapter.loadTombstones(now)
      const nextLocalTombstones: Record<string, number> = { ...localTombstones }

      let roundPushed = 0
      let roundPulled = 0
      let roundDeleted = 0
      let hasMoreChanges = false
      let processedActiveOps = 0
      let loadedFromDiskCount = 0

      // 2. 聊天记录双向合并
      if (config.syncChats) {
        const streamingIds = adapter.getStreamingSessionIds()
        const localSummaries = await adapter.listSessionSummaries()
        const localSummaryMap = new Map(localSummaries.map((s) => [s.id, s]))

        // 按最新更新时间降序排列，优先同步最近活跃的对话
        const allIds = [
          ...new Set<string>([
            ...localSummaryMap.keys(),
            ...Object.keys(nextManifest.sessions),
            ...Object.keys(localTombstones),
            ...Object.keys(nextManifest.sessionTombstones),
          ]),
        ].sort((a, b) => {
          const tsA = Math.max(
            localSummaryMap.get(a)?.updatedAt ?? 0,
            nextManifest.sessions[a]?.updatedAt ?? 0
          )
          const tsB = Math.max(
            localSummaryMap.get(b)?.updatedAt ?? 0,
            nextManifest.sessions[b]?.updatedAt ?? 0
          )
          return tsB - tsA
        })

        for (const id of allIds) {
          if (streamingIds.has(id)) {
            continue
          }

          const localSummary = localSummaryMap.get(id)
          const remoteEntry = nextManifest.sessions[id]
          const localDeletedAt = localTombstones[id]
          const remoteDeletedAt = nextManifest.sessionTombstones[id]

          // O(1) 零读盘快路径：本地摘要与远端哈希均未变化，毫秒跳过，不读 IndexedDB、不算 SHA-256
          if (localSummary && remoteEntry) {
            const cachedRec = syncedRecords[id]
            if (
              cachedRec &&
              cachedRec.hash === remoteEntry.contentHash &&
              cachedRec.updatedAt === localSummary.updatedAt &&
              cachedRec.title === localSummary.title
            ) {
              nextSyncedRecords[id] = cachedRec
              nextSyncedHashes[id] = cachedRec.hash
              continue
            }
          }

          // 单批变更上限控制：先落盘已完成的批次检查点，避免一次性大批量卡死与中途 503 丢失进度
          if (processedActiveOps >= MAX_SESSIONS_PER_BATCH) {
            hasMoreChanges = true
            continue
          }

          // Case A: 本地有墓碑（且本地目前没有该会话）
          if (!localSummary && localDeletedAt !== undefined) {
            if (remoteEntry && remoteEntry.updatedAt > localDeletedAt) {
              // 另一台设备在删除之后继续聊天 -> 续聊复活！
              removeRecordKey(nextLocalTombstones, id)
              removeRecordKey(nextManifest.sessionTombstones, id)
              remoteMutated = true
              // 继续走下方仅远端存在流程拉取复活会话
            } else {
              if (remoteEntry) {
                removeRecordKey(nextManifest.sessions, id)
                remoteMutated = true
              }
              const mergedDelAt = Math.max(localDeletedAt, remoteDeletedAt ?? 0)
              if (nextManifest.sessionTombstones[id] !== mergedDelAt) {
                nextManifest.sessionTombstones[id] = mergedDelAt
                remoteMutated = true
              }
              nextLocalTombstones[id] = mergedDelAt
              removeRecordKey(nextSyncedHashes, id)
              removeRecordKey(nextSyncedRecords, id)
              continue
            }
          }

          // Case B: 远端有墓碑且本地存在该会话
          if (localSummary && remoteDeletedAt !== undefined && !remoteEntry) {
            if (localSummary.updatedAt <= remoteDeletedAt) {
              // 远端删除较新 -> 计划删除本地会话
              const localSession = await adapter.loadSession(id)
              mergeBases.set(id, localSession ? computeSessionContentHash(localSession) : null)
              deletedSessionIds.push(id)
              nextLocalTombstones[id] = remoteDeletedAt
              removeRecordKey(nextSyncedHashes, id)
              removeRecordKey(nextSyncedRecords, id)
              roundDeleted += 1
              processedActiveOps += 1
              continue
            }
            // 本地续聊时间晚于远端删除 -> 本地续聊复活！
            removeRecordKey(nextManifest.sessionTombstones, id)
            removeRecordKey(nextLocalTombstones, id)
            remoteMutated = true
          }

          // Case C: 本地存在，远端不存在 -> 推送本地会话
          if (localSummary && !nextManifest.sessions[id]) {
            await yieldToMain()
            const localSession = await adapter.loadSession(id)
            if (!localSession) {
              continue
            }
            const stripped = stripServerFileHandles(localSession)
            const localHash = computeSessionContentHash(stripped)
            const objectKey = makeVersionedObjectKey(
              canonicalSessionPath(id, effectiveEncrypted),
              batchUuid
            )
            const encoded = encodeSyncObject(
              objectKey,
              utf8Bytes(JSON.stringify(stripped)),
              activeDek,
              { compress: true }
            )
            stagedPuts.push({
              path: objectKey,
              bytes: encoded,
              contentType: effectiveEncrypted ? 'application/octet-stream' : 'application/json',
            })
            nextManifest.sessions[id] = {
              updatedAt: stripped.updatedAt,
              contentHash: localHash,
              fileIds: collectSessionFileIds(stripped),
              objectKey,
            }
            removeRecordKey(nextManifest.sessionTombstones, id)
            removeRecordKey(nextLocalTombstones, id)
            nextSyncedHashes[id] = localHash
            nextSyncedRecords[id] = {
              hash: localHash,
              updatedAt: localSummary.updatedAt,
              title: localSummary.title,
            }
            remoteMutated = true
            roundPushed += 1
            processedActiveOps += 1
            continue
          }

          // Case D: 远端存在，本地不存在 -> 拉取远端会话
          if (!localSummary && nextManifest.sessions[id]) {
            await yieldToMain()
            const entry = nextManifest.sessions[id]
            const key = resolveObjectKey(entry.objectKey, canonicalSessionPath(id, effectiveEncrypted))
            const obj = await backend.getObject(key, signal)
            if (!obj) {
              continue
            }
            const rawBytes = decodeSyncObject(key, obj.bytes, activeDek)
            const remoteSession = parseJsonObject<Session>(rawBytes, `session ${id}`)
            const remoteHash = computeSessionContentHash(remoteSession)
            mergeBases.set(id, null)
            upsertedSessions.push(remoteSession)
            nextSyncedHashes[id] = remoteHash
            nextSyncedRecords[id] = {
              hash: entry.contentHash,
              updatedAt: remoteSession.updatedAt,
              title: remoteSession.title,
            }
            roundPulled += 1
            processedActiveOps += 1
            continue
          }

          // Case E: 双端均存在但未命中 O(1) 缓存 -> 读盘做三态比对
          if (localSummary && nextManifest.sessions[id]) {
            loadedFromDiskCount += 1
            if (loadedFromDiskCount > 1) {
              await yieldToMain()
            }
            const entry = nextManifest.sessions[id]
            const localSession = await adapter.loadSession(id)
            if (!localSession) {
              continue
            }
            const strippedLocal = stripServerFileHandles(localSession)
            const localHash = computeSessionContentHash(strippedLocal)

            // 路径 A：双端一致，记录快路径缓存，零网络跳过
            if (localHash === entry.contentHash) {
              nextSyncedHashes[id] = localHash
              nextSyncedRecords[id] = {
                hash: localHash,
                updatedAt: localSummary.updatedAt,
                title: localSummary.title,
              }
              continue
            }

            // 路径 B：仅本地变更（Fast-Forward Push），免拉远端直接推送
            if (syncedHashes[id] && syncedHashes[id] === entry.contentHash) {
              const objectKey = makeVersionedObjectKey(
                canonicalSessionPath(id, effectiveEncrypted),
                batchUuid
              )
              const encoded = encodeSyncObject(
                objectKey,
                utf8Bytes(JSON.stringify(strippedLocal)),
                activeDek,
                { compress: true }
              )
              stagedPuts.push({
                path: objectKey,
                bytes: encoded,
                contentType: effectiveEncrypted ? 'application/octet-stream' : 'application/json',
              })
              nextManifest.sessions[id] = {
                updatedAt: strippedLocal.updatedAt,
                contentHash: localHash,
                fileIds: collectSessionFileIds(strippedLocal),
                objectKey,
              }
              nextSyncedHashes[id] = localHash
              nextSyncedRecords[id] = {
                hash: localHash,
                updatedAt: localSummary.updatedAt,
                title: localSummary.title,
              }
              remoteMutated = true
              roundPushed += 1
              processedActiveOps += 1
              continue
            }

            // 路径 C：远端变更或双端并发修改 -> 拉取远端并执行消息树级无损合并
            const key = resolveObjectKey(entry.objectKey, canonicalSessionPath(id, effectiveEncrypted))
            const obj = await backend.getObject(key, signal)
            if (!obj) {
              continue
            }
            const rawBytes = decodeSyncObject(key, obj.bytes, activeDek)
            const remoteSession = parseJsonObject<Session>(rawBytes, `session ${id}`)
            const merged = mergeSessions(localSession, remoteSession)
            const strippedMerged = stripServerFileHandles(merged)
            const mergedHash = computeSessionContentHash(strippedMerged)

            if (mergedHash !== localHash) {
              mergeBases.set(id, localHash)
              upsertedSessions.push(merged)
              roundPulled += 1
            }
            if (mergedHash !== entry.contentHash) {
              const objectKey = makeVersionedObjectKey(
                canonicalSessionPath(id, effectiveEncrypted),
                batchUuid
              )
              const encoded = encodeSyncObject(
                objectKey,
                utf8Bytes(JSON.stringify(strippedMerged)),
                activeDek,
                { compress: true }
              )
              stagedPuts.push({
                path: objectKey,
                bytes: encoded,
                contentType: effectiveEncrypted ? 'application/octet-stream' : 'application/json',
              })
              nextManifest.sessions[id] = {
                updatedAt: strippedMerged.updatedAt,
                contentHash: mergedHash,
                fileIds: collectSessionFileIds(strippedMerged),
                objectKey,
              }
              remoteMutated = true
              roundPushed += 1
            }
            nextSyncedHashes[id] = mergedHash
            nextSyncedRecords[id] = {
              hash: mergedHash,
              updatedAt: merged.updatedAt,
              title: merged.title,
            }
            processedActiveOps += 1
          }
        }

        // 清理已不再被任何活跃会话引用的孤立附件索引
        const activeFileIds = new Set<string>()
        for (const entry of Object.values(nextManifest.sessions)) {
          for (const fid of entry.fileIds) {
            activeFileIds.add(fid)
          }
        }
        for (const fid of Object.keys(nextManifest.files)) {
          if (!activeFileIds.has(fid)) {
            removeRecordKey(nextManifest.files, fid)
            remoteMutated = true
          }
        }
      }

      // 3. 模型与偏好配置同步（明文模式严禁同步 API Key）
      let settingsToApply: SyncedSettingsSnapshot | null = null
      let secretsToApply: SyncedSecretsSnapshot | null = null

      if (config.syncSettings) {
        const localSettings = collectLocalSettingsSnapshot(adapter.settings)
        const localSettingsHash = hashSettingsSnapshot(localSettings)
        const remoteSettingsHash = nextManifest.settings?.contentHash
        const canSkipSettingsFetch = Boolean(
          remoteSettingsHash &&
            remoteSettingsHash === localSettingsHash &&
            (!effectiveEncrypted || !activeDek)
        )

        let remoteSettings: SyncedSettingsSnapshot | null = null
        if (!canSkipSettingsFetch && (nextManifest.settings?.objectKey || nextManifest.settings)) {
          const settingsKey = resolveObjectKey(
            nextManifest.settings.objectKey,
            canonicalSettingsPath(effectiveEncrypted)
          )
          const obj = await backend.getObject(settingsKey, signal)
          if (obj) {
            const rawBytes = decodeSyncObject(settingsKey, obj.bytes, activeDek)
            remoteSettings = parseJsonObject<SyncedSettingsSnapshot>(rawBytes, 'settings')
          }
        }

        const mergedSettingsResult = canSkipSettingsFetch
          ? { merged: localSettings, localChanged: false, remoteChanged: false }
          : mergeSettingsSnapshots(localSettings, remoteSettings)
        const mergedSettingsHash = hashSettingsSnapshot(mergedSettingsResult.merged)
        if (mergedSettingsResult.localChanged) {
          settingsToApply = mergedSettingsResult.merged
        }

        let nextSettingsObjectKey = nextManifest.settings?.objectKey
        // 仅当内容哈希真正发生变化时才写出新的 settings 对象，杜绝空同步重复上传
        if (
          !nextManifest.settings ||
          nextManifest.settings.contentHash !== mergedSettingsHash
        ) {
          nextSettingsObjectKey = makeVersionedObjectKey(
            canonicalSettingsPath(effectiveEncrypted),
            batchUuid
          )
          const encoded = encodeSyncObject(
            nextSettingsObjectKey,
            utf8Bytes(JSON.stringify(mergedSettingsResult.merged)),
            activeDek,
            { compress: true }
          )
          stagedPuts.push({
            path: nextSettingsObjectKey,
            bytes: encoded,
            contentType: effectiveEncrypted ? 'application/octet-stream' : 'application/json',
          })
          remoteMutated = true
        }

        // 安全红线：仅在 E2EE 开启（activeDek !== null）时同步 API Key 至 secrets.enc
        let hasSecrets = false
        let nextSecretsObjectKey: string | undefined
        if (effectiveEncrypted && activeDek) {
          const localSecrets = collectLocalSecretsSnapshot(adapter.settings)
          let remoteSecrets: SyncedSecretsSnapshot | null = null
          if (nextManifest.settings?.hasSecrets && nextManifest.settings.secretsObjectKey) {
            const secKey = resolveObjectKey(
              nextManifest.settings.secretsObjectKey,
              canonicalSecretsPath()
            )
            const secObj = await backend.getObject(secKey, signal)
            if (secObj) {
              const rawBytes = decodeSyncObject(secKey, secObj.bytes, activeDek)
              remoteSecrets = parseJsonObject<SyncedSecretsSnapshot>(rawBytes, 'secrets')
            }
          }
          const mergedSecretsResult = mergeSecretsSnapshots(localSecrets, remoteSecrets)
          if (mergedSecretsResult.localChanged) {
            secretsToApply = mergedSecretsResult.merged
          }
          const shouldStoreSecrets =
            mergedSecretsResult.merged.apiKey !== null ||
            (mergedSecretsResult.merged.credentialUpdatedAt['apiKey'] ?? 0) > 0

          if (shouldStoreSecrets) {
            hasSecrets = true
            if (mergedSecretsResult.remoteChanged || !nextManifest.settings?.secretsObjectKey) {
              nextSecretsObjectKey = makeVersionedObjectKey(canonicalSecretsPath(), batchUuid)
              // secrets.enc 强制不压缩
              const encoded = encodeSyncObject(
                nextSecretsObjectKey,
                utf8Bytes(JSON.stringify(mergedSecretsResult.merged)),
                activeDek,
                { compress: false }
              )
              stagedPuts.push({
                path: nextSecretsObjectKey,
                bytes: encoded,
                contentType: 'application/octet-stream',
              })
              remoteMutated = true
            } else {
              nextSecretsObjectKey = nextManifest.settings.secretsObjectKey
            }
          }
        }

        nextManifest.settings = {
          updatedAt: mergedSettingsResult.merged.updatedAt,
          contentHash: mergedSettingsHash,
          hasSecrets,
          objectKey: nextSettingsObjectKey,
          ...(hasSecrets && nextSecretsObjectKey ? { secretsObjectKey: nextSecretsObjectKey } : {}),
        }
      }

      // 4. CAS 原子提交
      let publishedEtag = snapshot.etag
      if (remoteMutated || stagedPuts.length > 0) {
        const retiredPaths = computeRetiredPaths(
          remoteManifest,
          effectiveEncrypted,
          nextManifest,
          effectiveEncrypted
        )
        try {
          const pubRes = await publishHead({
            backend,
            snapshot,
            nextManifest,
            vaultKey: snapshot.vaultKey,
            dek: activeDek,
            stagedPuts,
            retiredPaths,
            signal,
          })
          publishedEtag = pubRes.etag ?? snapshot.etag
        } catch (error) {
          if (error instanceof SyncConflictError && attempt < MAX_CAS_ATTEMPTS) {
            continue
          }
          throw error
        }
      }

      // 5. 本地无感写回前的二次并发校验（防止网络耗时期间覆盖用户刚发送的新消息）
      if (beforeHydrateHook) {
        await beforeHydrateHook()
      }

      const currentStreaming = adapter.getStreamingSessionIds()
      const safeUpserts: Session[] = []
      const safeDeletes: string[] = []
      let deferredCount = 0

      for (const session of upsertedSessions) {
        if (currentStreaming.has(session.id)) {
          deferredCount += 1
          removeRecordKey(nextSyncedHashes, session.id)
          removeRecordKey(nextSyncedRecords, session.id)
          continue
        }
        const expectedBase = mergeBases.get(session.id) ?? null
        const latestLocal = await adapter.loadSession(session.id)
        const currentHash = latestLocal ? computeSessionContentHash(latestLocal) : null
        if (currentHash !== expectedBase) {
          deferredCount += 1
          removeRecordKey(nextSyncedHashes, session.id)
          removeRecordKey(nextSyncedRecords, session.id)
          continue
        }
        safeUpserts.push(session)
      }

      for (const id of deletedSessionIds) {
        if (currentStreaming.has(id)) {
          deferredCount += 1
          removeRecordKey(nextSyncedHashes, id)
          removeRecordKey(nextSyncedRecords, id)
          continue
        }
        const expectedBase = mergeBases.get(id) ?? null
        const latestLocal = await adapter.loadSession(id)
        const currentHash = latestLocal ? computeSessionContentHash(latestLocal) : null
        if (currentHash !== expectedBase) {
          deferredCount += 1
          removeRecordKey(nextSyncedHashes, id)
          removeRecordKey(nextSyncedRecords, id)
          removeRecordKey(nextLocalTombstones, id)
          continue
        }
        safeDeletes.push(id)
      }

      await adapter.applyRemoteSessionSync({
        upsertedSessions: safeUpserts,
        deletedSessionIds: safeDeletes,
      })

      if (settingsToApply) {
        applyMergedSettingsSnapshot(settingsToApply, adapter.settings)
        summary.settingsUpdated = true
      }
      if (secretsToApply) {
        applyMergedSecretsSnapshot(secretsToApply, adapter.settings)
        summary.settingsUpdated = true
      }

      adapter.saveTombstones(nextLocalTombstones, now)
      adapter.saveSyncedHashes(nextSyncedHashes)
      adapter.saveSyncedRecords?.(nextSyncedRecords)

      summary.pushedSessions = roundPushed
      summary.pulledSessions = safeUpserts.length
      summary.deletedSessions = safeDeletes.length
      summary.deferredSessions = deferredCount
      summary.hasMoreChanges = hasMoreChanges
      if (safeUpserts.length > 0 && roundPulled > 0) {
        adapter.onSessionsPulled?.(safeUpserts.length)
      }

      finalManifest = nextManifest
      finalVaultKey = snapshot.vaultKey
      finalDek = activeDek
      finalEtag = publishedEtag
      break
    }

    // ==================== 阶段二：后台附件上传与近期活跃会话智能预下载 ====================
    const latestConfig = adapter.getConfig()
    if (finalManifest && latestConfig.syncChats && latestConfig.syncAttachments) {
      let currentManifest = finalManifest
      adapter.setRuntimeState({ phase: 'syncing_attachments' })
      const encrypted = finalVaultKey !== null

      // 2.1 找出所有活跃会话引用但远端 manifest.files 尚未登记的本地附件
      const allReferencedFileIds = new Set<string>()
      for (const entry of Object.values(currentManifest.sessions)) {
        for (const fid of entry.fileIds) {
          allReferencedFileIds.add(fid)
        }
      }

      const missingRemoteIds = [...allReferencedFileIds].filter(
        (fid) => !Object.hasOwn(currentManifest.files, fid)
      )
      const localExistingForUpload = await adapter.existingFileIds(missingRemoteIds)
      const toUploadIds = missingRemoteIds.filter((fid) => localExistingForUpload.has(fid))

      const uploadedEntries: {
        id: string
        size: number
        mimeType: string
        sha256: string
        objectKey: string
        put: SyncObjectPut
      }[] = []

      const attachmentsBatchUuid = randomUuidV4()
      await runConcurrent(toUploadIds, ATTACHMENT_CONCURRENCY, async (fileId) => {
        const blob = await adapter.loadFile(fileId)
        if (!blob) {
          return
        }
        if (blob.size > backend.maxFileBytes) {
          summary.oversizedFiles += 1
          return
        }
        const rawBytes = await blobToBytes(blob)
        const digest = sha256Hex(rawBytes)
        const objectKey = makeVersionedObjectKey(
          canonicalFilePath(fileId, encrypted),
          attachmentsBatchUuid
        )
        const encoded = encodeSyncObject(objectKey, rawBytes, finalDek, { compress: false })
        const put: SyncObjectPut = {
          path: objectKey,
          bytes: encoded,
          contentType: encrypted ? 'application/octet-stream' : blob.type || 'application/octet-stream',
        }
        uploadedEntries.push({
          id: fileId,
          size: rawBytes.byteLength,
          mimeType: blob.type || 'application/octet-stream',
          sha256: digest,
          objectKey,
          put,
        })
      })

      if (uploadedEntries.length > 0) {
        const cachedDek = getCachedDek(adapter.getSecrets())
        for (let attempt = 0; attempt <= MAX_CAS_ATTEMPTS; attempt += 1) {
          const freshSnapshot = await readRemoteHead(backend, cachedDek, signal)
          if (freshSnapshot.locked || !freshSnapshot.exists) {
            break
          }
          const freshManifest: SyncManifest = {
            ...freshSnapshot.manifest,
            updatedAt: Date.now(),
            files: { ...freshSnapshot.manifest.files },
          }
          const stagedPuts: SyncObjectPut[] = []
          for (const item of uploadedEntries) {
            if (!Object.hasOwn(freshManifest.files, item.id)) {
              freshManifest.files[item.id] = {
                size: item.size,
                mimeType: item.mimeType,
                sha256: item.sha256,
                objectKey: item.objectKey,
              }
              stagedPuts.push(item.put)
            }
          }
          if (stagedPuts.length === 0) {
            currentManifest = freshManifest
            finalManifest = freshManifest
            break
          }
          try {
            await publishHead({
              backend,
              snapshot: freshSnapshot,
              nextManifest: freshManifest,
              vaultKey: freshSnapshot.vaultKey,
              dek: finalDek,
              stagedPuts,
              retiredPaths: [],
              signal,
            })
            summary.uploadedFiles = stagedPuts.length
            currentManifest = freshManifest
            finalManifest = freshManifest
            break
          } catch (error) {
            if (error instanceof SyncConflictError && attempt < MAX_CAS_ATTEMPTS) {
              continue
            }
            throw error
          }
        }
      }

      // 2.2 智能预下载：仅预下载「当前打开会话 + 最近更新的前 5 个会话」本地缺失附件
      const activeId = adapter.getActiveSessionId()
      const recentSessionIds = Object.entries(currentManifest.sessions)
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(0, PREFETCH_RECENT_SESSION_COUNT)
        .map(([id]) => id)
      const prefetchSessionIds = new Set<string>(recentSessionIds)
      if (activeId && Object.hasOwn(currentManifest.sessions, activeId)) {
        prefetchSessionIds.add(activeId)
      }

      const candidateDownloadIds = new Set<string>()
      for (const sid of prefetchSessionIds) {
        for (const fid of currentManifest.sessions[sid]?.fileIds ?? []) {
          if (Object.hasOwn(currentManifest.files, fid)) {
            candidateDownloadIds.add(fid)
          }
        }
      }
      const alreadyLocal = await adapter.existingFileIds([...candidateDownloadIds])
      const toDownloadIds = [...candidateDownloadIds].filter((fid) => !alreadyLocal.has(fid))

      const downloadedFiles: db.StoredFile[] = []
      await runConcurrent(toDownloadIds, ATTACHMENT_CONCURRENCY, async (fileId) => {
        const entry = currentManifest.files[fileId]
        if (!entry) {
          return
        }
        const key = resolveObjectKey(entry.objectKey, canonicalFilePath(fileId, encrypted))
        const obj = await backend.getObject(key, signal)
        if (!obj) {
          return
        }
        const rawBytes = decodeSyncObject(key, obj.bytes, finalDek)
        const blob = verifyAndBuildBlob(rawBytes, entry.size, entry.sha256, entry.mimeType)
        downloadedFiles.push({ id: fileId, blob })
      })

      if (downloadedFiles.length > 0) {
        await adapter.saveFiles(downloadedFiles)
        summary.downloadedFiles = downloadedFiles.length
        for (const file of downloadedFiles) {
          adapter.onFileReady?.(file.id)
        }
      }
    }

    const syncedCount = finalManifest ? Object.keys(finalManifest.sessions).length : 0
    adapter.setRuntimeState({
      syncing: false,
      phase: 'idle',
      needsUnlock: false,
      remoteVaultKey: finalVaultKey,
      lastSyncedAt: Date.now(),
      lastError: null,
      lastSummary: summary,
      syncedSessionCount: syncedCount,
    })

    // finalEtag 仅用于调试跟踪
    void finalEtag

    return { status: 'ok', summary }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    adapter.setRuntimeState({
      syncing: false,
      phase: 'error',
      lastError: err.message,
    })
    return { status: 'error', error: err }
  }
}

export const downloadRemoteAttachmentWithAdapter = async (params: {
  fileId: string
  backend: SyncBackend
  adapter: SyncLocalAdapter
  signal?: AbortSignal
}): Promise<boolean> => {
  const { fileId, backend, adapter, signal } = params
  const config = adapter.getConfig()
  if (!config.enabled || !config.syncAttachments) {
    return false
  }
  const existing = await adapter.loadFile(fileId)
  if (existing) {
    return true
  }
  const cachedDek = getCachedDek(adapter.getSecrets())
  const snapshot = await readRemoteHead(backend, cachedDek, signal)
  if (!snapshot.exists || snapshot.locked) {
    return false
  }
  const entry = snapshot.manifest.files[fileId]
  if (!entry) {
    return false
  }
  const encrypted = snapshot.vaultKey !== null
  const dek = encrypted ? (cachedDek?.dek ?? null) : null
  const key = resolveObjectKey(entry.objectKey, canonicalFilePath(fileId, encrypted))
  const obj = await backend.getObject(key, signal)
  if (!obj) {
    return false
  }
  const rawBytes = decodeSyncObject(key, obj.bytes, dek)
  const blob = verifyAndBuildBlob(rawBytes, entry.size, entry.sha256, entry.mimeType)
  await adapter.saveFiles([{ id: fileId, blob }])
  adapter.onFileReady?.(fileId)
  return true
}

export const enableCloudSyncE2eeWithAdapter = async (params: {
  passphrase: string
  backend: SyncBackend
  adapter: SyncLocalAdapter
  kdfParams?: Argon2KdfParams
  signal?: AbortSignal
}): Promise<void> => {
  const { passphrase, backend, adapter, kdfParams, signal } = params
  if (passphrase.length < 8) {
    throw new SyncBackendError('同步口令至少需要 8 位字符', { code: 'WEAK_PASSPHRASE' })
  }
  adapter.setRuntimeState({ syncing: true, phase: 'migrating', lastError: null })
  try {
    const config = adapter.getConfig()
    const cachedDek = getCachedDek(adapter.getSecrets())
    const snapshot = await readRemoteHead(backend, cachedDek, signal)
    if (snapshot.locked) {
      throw new SyncBackendError('云端数据已开启加密，请先输入原口令解锁', { code: 'LOCKED' })
    }
    if (snapshot.vaultKey !== null) {
      throw new SyncBackendError('云端数据已开启端到端加密', { code: 'ALREADY_ENCRYPTED' })
    }

    const { document, dek } = await createVaultKey(passphrase, { kdfParams })
    // 先将主密钥持久化到本机凭据，失败则中止，绝不修改云端
    adapter.updateSecrets({
      vaultId: document.vaultId,
      vaultDekBase64: bytesToBase64(dek),
    })

    try {
      await migrateRemoteVault({
        backend,
        snapshot,
        mode: 'enable',
        currentDek: null,
        nextVaultKey: document,
        nextDek: dek,
        deviceId: config.deviceId,
        signal,
      })
    } catch (error) {
      // 迁移失败回滚本机缓存密钥
      adapter.updateSecrets({ vaultId: null, vaultDekBase64: null })
      throw error
    }

    adapter.updateConfig({ e2eeEnabled: true })
    adapter.setRuntimeState({
      syncing: false,
      phase: 'idle',
      needsUnlock: false,
      remoteVaultKey: document,
      lastError: null,
    })
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    adapter.setRuntimeState({ syncing: false, phase: 'error', lastError: err.message })
    throw err
  }
}

export const unlockCloudSyncWithAdapter = async (params: {
  passphrase: string
  backend: SyncBackend
  adapter: SyncLocalAdapter
  signal?: AbortSignal
}): Promise<SyncRunResult> => {
  const { passphrase, backend, adapter, signal } = params
  adapter.setRuntimeState({ syncing: true, phase: 'syncing_meta', lastError: null })
  try {
    const snapshot = await readRemoteHead(backend, null, signal)
    if (!snapshot.exists || snapshot.vaultKey === null) {
      adapter.setRuntimeState({
        syncing: false,
        phase: 'idle',
        needsUnlock: false,
        remoteVaultKey: null,
      })
      return runSyncEngine({ backend, adapter, signal })
    }

    const dek = await unlockVaultKey(snapshot.vaultKey, passphrase)
    adapter.updateSecrets({
      vaultId: snapshot.vaultKey.vaultId,
      vaultDekBase64: bytesToBase64(dek),
    })
    adapter.updateConfig({ e2eeEnabled: true })
    adapter.setRuntimeState({
      needsUnlock: false,
      remoteVaultKey: snapshot.vaultKey,
    })
    return runSyncEngine({ backend, adapter, signal })
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    adapter.setRuntimeState({
      syncing: false,
      phase: 'needs_unlock',
      needsUnlock: true,
      lastError: err.message,
    })
    throw err
  }
}

export const changeCloudSyncPassphraseWithAdapter = async (params: {
  oldPassphrase: string
  newPassphrase: string
  backend: SyncBackend
  adapter: SyncLocalAdapter
  kdfParams?: Argon2KdfParams
  signal?: AbortSignal
}): Promise<void> => {
  const { oldPassphrase, newPassphrase, backend, adapter, kdfParams, signal } = params
  if (newPassphrase.length < 8) {
    throw new SyncBackendError('新口令至少需要 8 位字符', { code: 'WEAK_PASSPHRASE' })
  }
  adapter.setRuntimeState({ syncing: true, phase: 'migrating', lastError: null })
  try {
    for (let attempt = 0; attempt <= MAX_CAS_ATTEMPTS; attempt += 1) {
      const cachedDek = getCachedDek(adapter.getSecrets())
      const snapshot = await readRemoteHead(backend, cachedDek, signal)
      if (!snapshot.exists || snapshot.vaultKey === null || snapshot.locked) {
        throw new SyncBackendError('当前云端未开启端到端加密或尚未解锁')
      }
      const { document: nextVaultKey, dek } = await rewrapVaultKey(
        snapshot.vaultKey,
        oldPassphrase,
        newPassphrase,
        { kdfParams }
      )
      // 仅通过 CAS 更新 sync-head.json（相同 DEK，无需重传任何会话或附件）
      try {
        await publishHead({
          backend,
          snapshot,
          nextManifest: snapshot.manifest,
          vaultKey: nextVaultKey,
          dek,
          stagedPuts: [],
          retiredPaths: [],
          signal,
        })
        adapter.updateSecrets({
          vaultId: nextVaultKey.vaultId,
          vaultDekBase64: bytesToBase64(dek),
        })
        adapter.setRuntimeState({
          syncing: false,
          phase: 'idle',
          remoteVaultKey: nextVaultKey,
          lastError: null,
        })
        return
      } catch (error) {
        if (error instanceof SyncConflictError && attempt < MAX_CAS_ATTEMPTS) {
          continue
        }
        throw error
      }
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    adapter.setRuntimeState({ syncing: false, phase: 'error', lastError: err.message })
    throw err
  }
}

export const disableCloudSyncE2eeWithAdapter = async (params: {
  backend: SyncBackend
  adapter: SyncLocalAdapter
  signal?: AbortSignal
}): Promise<void> => {
  const { backend, adapter, signal } = params
  adapter.setRuntimeState({ syncing: true, phase: 'migrating', lastError: null })
  try {
    const config = adapter.getConfig()
    const cachedDek = getCachedDek(adapter.getSecrets())
    const snapshot = await readRemoteHead(backend, cachedDek, signal)
    if (snapshot.locked || !cachedDek) {
      throw new SyncBackendError('请先解锁云端数据后再关闭端到端加密', { code: 'LOCKED' })
    }
    if (snapshot.exists && snapshot.vaultKey !== null) {
      await migrateRemoteVault({
        backend,
        snapshot,
        mode: 'disable',
        currentDek: cachedDek.dek,
        nextVaultKey: null,
        nextDek: null,
        deviceId: config.deviceId,
        signal,
      })
    }
    adapter.updateSecrets({ vaultId: null, vaultDekBase64: null })
    adapter.updateConfig({ e2eeEnabled: false })
    adapter.setRuntimeState({
      syncing: false,
      phase: 'idle',
      needsUnlock: false,
      remoteVaultKey: null,
      lastError: null,
    })
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    adapter.setRuntimeState({ syncing: false, phase: 'error', lastError: err.message })
    throw err
  }
}

// ==================== 浏览器应用层公开封装（全局互斥锁保护） ====================

let appOnSessionsPulled: ((count: number) => void) | undefined

export const setCloudSyncPullNotifier = (notifier: ((count: number) => void) | undefined): void => {
  appOnSessionsPulled = notifier
}

export const testCloudSyncConnection = async (
  config: CloudSyncConfig,
  secrets: CloudSyncSecrets,
  signal?: AbortSignal
): Promise<{ detail: string; remoteVaultKey: VaultKeyDocument | null }> => {
  const backend = createSyncBackend(config, secrets)
  const res = await backend.testConnection(signal)
  let remoteVaultKey: VaultKeyDocument | null = null
  try {
    const headObj = await backend.getObject(SYNC_HEAD_PATH, signal)
    if (headObj) {
      const parsed = JSON.parse(decodeUtf8(headObj.bytes)) as { vaultKey?: VaultKeyDocument | null }
      remoteVaultKey = parsed.vaultKey ?? null
    }
  } catch {
    // 探测头读取异常不阻塞基础连通测试结果
  }
  return { detail: res.detail, remoteVaultKey }
}

export const runCloudSync = (options?: { force?: boolean; signal?: AbortSignal }): Promise<SyncRunResult> =>
  globalSyncMutex.run(async () => {
    const { config, secrets } = useCloudSyncStore.getState()
    if (!options?.force && !config.enabled) {
      return { status: 'skipped', reason: 'disabled' }
    }
    if (!isBackendConfigured(config, secrets)) {
      return { status: 'skipped', reason: 'unconfigured' }
    }
    const backend = createSyncBackend(config, secrets)
    const adapter = createDefaultLocalAdapter({ onSessionsPulled: appOnSessionsPulled })
    return runSyncEngine({ backend, adapter, signal: options?.signal })
  })

export const enableCloudSyncE2ee = (passphrase: string): Promise<void> =>
  globalSyncMutex.run(async () => {
    const { config, secrets } = useCloudSyncStore.getState()
    if (!isBackendConfigured(config, secrets)) {
      throw new SyncBackendError('请先配置并保存存储服务')
    }
    const backend = createSyncBackend(config, secrets)
    const adapter = createDefaultLocalAdapter({ onSessionsPulled: appOnSessionsPulled })
    await enableCloudSyncE2eeWithAdapter({ passphrase, backend, adapter })
    // 开启加密后立即运行一轮同步，将本地 API Key 加密写入 secrets.enc
    if (adapter.getConfig().enabled) {
      await runSyncEngine({ backend, adapter })
    }
  })

export const unlockCloudSync = (passphrase: string): Promise<SyncRunResult> =>
  globalSyncMutex.run(async () => {
    const { config, secrets } = useCloudSyncStore.getState()
    const backend = createSyncBackend(config, secrets)
    const adapter = createDefaultLocalAdapter({ onSessionsPulled: appOnSessionsPulled })
    return unlockCloudSyncWithAdapter({ passphrase, backend, adapter })
  })

export const changeCloudSyncPassphrase = (
  oldPassphrase: string,
  newPassphrase: string
): Promise<void> =>
  globalSyncMutex.run(async () => {
    const { config, secrets } = useCloudSyncStore.getState()
    const backend = createSyncBackend(config, secrets)
    const adapter = createDefaultLocalAdapter({ onSessionsPulled: appOnSessionsPulled })
    await changeCloudSyncPassphraseWithAdapter({ oldPassphrase, newPassphrase, backend, adapter })
  })

export const disableCloudSyncE2ee = (): Promise<void> =>
  globalSyncMutex.run(async () => {
    const { config, secrets } = useCloudSyncStore.getState()
    const backend = createSyncBackend(config, secrets)
    const adapter = createDefaultLocalAdapter({ onSessionsPulled: appOnSessionsPulled })
    await disableCloudSyncE2eeWithAdapter({ backend, adapter })
  })

export const downloadRemoteAttachmentById = (fileId: string): Promise<boolean> => {
  const { config, secrets } = useCloudSyncStore.getState()
  if (!config.enabled || !config.syncAttachments || !isBackendConfigured(config, secrets)) {
    return Promise.resolve(false)
  }
  const backend = createSyncBackend(config, secrets)
  const adapter = createDefaultLocalAdapter()
  return downloadRemoteAttachmentWithAdapter({ fileId, backend, adapter })
}

export const resetLocalVaultKeyCache = (): void => {
  clearCachedVaultKey()
  setCloudSyncRuntimeState({ needsUnlock: false, remoteVaultKey: null })
}
