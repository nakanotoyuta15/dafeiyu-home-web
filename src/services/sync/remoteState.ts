import { SyncBackendError } from './backends/errors.js'
import {
  base64ToBytes,
  bytesToBase64,
  decodeUtf8,
  decryptObject,
  encryptObject,
  randomUuidV4,
  utf8Bytes,
} from './crypto.js'
import type {
  SyncBackend,
  SyncManifest,
  SyncObjectPut,
  VaultKeyDocument,
  WireHead,
} from './types.js'

export const SYNC_HEAD_PATH = 'sync-head.json'

const VERSIONED_PREFIX_RE =
  /^objects\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//

const assertSafeId = (id: string, label: string): string => {
  if (!id || id === '.' || id === '..' || id.includes('/') || id.includes('\\')) {
    throw new SyncBackendError(`非法 ${label} ID：${id}`, { code: 'INVALID_OBJECT_KEY' })
  }
  return id
}

const assertSafePathSegments = (raw: string): void => {
  if (!raw || raw.startsWith('/') || raw.endsWith('/') || raw.includes('\\')) {
    throw new SyncBackendError(`非法远端对象路径：${raw}`, { code: 'INVALID_OBJECT_KEY' })
  }
  const parts = raw.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw new SyncBackendError(`检测到路径穿越或空路径段：${raw}`, { code: 'INVALID_OBJECT_KEY' })
    }
  }
}

export const canonicalSessionPath = (sessionId: string, encrypted: boolean): string =>
  `sessions/${assertSafeId(sessionId, 'session')}.${encrypted ? 'enc' : 'json'}`

export const canonicalFilePath = (fileId: string, encrypted: boolean): string =>
  `files/${assertSafeId(fileId, 'file')}.${encrypted ? 'enc' : 'bin'}`

export const canonicalSettingsPath = (encrypted: boolean): string =>
  encrypted ? 'settings.enc' : 'settings.json'

export const canonicalSecretsPath = (): string => 'secrets.enc'

/**
 * 严格防路径注入校验：
 * objectKey 必须严格等于 canonicalPath，或严格匹配 `objects/<uuid-v4>/<canonicalPath>`。
 * 严禁指向 sync-head.json、含 `.`/`..`、或跨类型命名空间指向其他对象。
 */
export const resolveObjectKey = (
  objectKey: string | undefined,
  canonicalPath: string
): string => {
  assertSafePathSegments(canonicalPath)
  if (canonicalPath === SYNC_HEAD_PATH) {
    throw new SyncBackendError('对象路径禁止指向 sync-head.json', { code: 'INVALID_OBJECT_KEY' })
  }
  if (objectKey === undefined) {
    return canonicalPath
  }
  assertSafePathSegments(objectKey)
  if (objectKey === SYNC_HEAD_PATH) {
    throw new SyncBackendError('恶意 Manifest：objectKey 禁止指向 sync-head.json', {
      code: 'INVALID_OBJECT_KEY',
    })
  }
  if (objectKey === canonicalPath) {
    return objectKey
  }
  const match = VERSIONED_PREFIX_RE.exec(objectKey)
  if (match && objectKey.slice(match[0].length) === canonicalPath) {
    return objectKey
  }
  throw new SyncBackendError(
    `恶意或损坏的 Manifest 对象路径：期望 ${canonicalPath}，实际为 ${objectKey}`,
    { code: 'INVALID_OBJECT_KEY' }
  )
}

export const makeVersionedObjectKey = (
  canonicalPath: string,
  batchUuid?: string
): string => {
  assertSafePathSegments(canonicalPath)
  if (canonicalPath === SYNC_HEAD_PATH) {
    throw new SyncBackendError('对象路径禁止指向 sync-head.json', { code: 'INVALID_OBJECT_KEY' })
  }
  const uuid = batchUuid ?? randomUuidV4()
  return `objects/${uuid}/${canonicalPath}`
}

export const collectManifestObjectKeys = (
  manifest: SyncManifest,
  encrypted: boolean
): Set<string> => {
  const keys = new Set<string>()
  for (const [id, entry] of Object.entries(manifest.sessions)) {
    const canonical = canonicalSessionPath(id, encrypted)
    keys.add(resolveObjectKey(entry.objectKey, canonical))
  }
  for (const [id, entry] of Object.entries(manifest.files)) {
    const canonical = canonicalFilePath(id, encrypted)
    keys.add(resolveObjectKey(entry.objectKey, canonical))
  }
  if (manifest.settings) {
    keys.add(resolveObjectKey(manifest.settings.objectKey, canonicalSettingsPath(encrypted)))
    if (manifest.settings.hasSecrets || manifest.settings.secretsObjectKey) {
      if (!encrypted) {
        throw new SyncBackendError('明文模式下禁止引用 secrets.enc', {
          code: 'INVALID_OBJECT_KEY',
        })
      }
      keys.add(resolveObjectKey(manifest.settings.secretsObjectKey, canonicalSecretsPath()))
    }
  }
  return keys
}

export type RemoteHeadSnapshot =
  | {
      exists: false
      etag: null
      vaultKey: null
      locked: false
      manifest: null
    }
  | {
      exists: true
      etag: string | null
      vaultKey: VaultKeyDocument
      locked: true
      manifest: null
    }
  | {
      exists: true
      etag: string | null
      vaultKey: VaultKeyDocument | null
      locked: false
      manifest: SyncManifest
    }

const parseManifestObject = (rawJson: string): SyncManifest => {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (error) {
    throw new SyncBackendError('远端同步清单 JSON 解析失败', {
      code: 'INVALID_MANIFEST',
      cause: error,
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyncBackendError('远端同步清单格式无效', { code: 'INVALID_MANIFEST' })
  }
  const obj = parsed as Partial<SyncManifest>
  if (obj.version !== 1 || typeof obj.deviceId !== 'string' || typeof obj.updatedAt !== 'number') {
    throw new SyncBackendError('不支持的远端同步清单版本', { code: 'INVALID_MANIFEST' })
  }
  return {
    version: 1,
    deviceId: obj.deviceId,
    updatedAt: obj.updatedAt,
    sessions: obj.sessions && typeof obj.sessions === 'object' ? obj.sessions : {},
    sessionTombstones:
      obj.sessionTombstones && typeof obj.sessionTombstones === 'object'
        ? obj.sessionTombstones
        : {},
    pinnedSessions: obj.pinnedSessions,
    files: obj.files && typeof obj.files === 'object' ? obj.files : {},
    settings: obj.settings,
  }
}

export const encodeWireHead = (
  manifest: SyncManifest,
  vaultKey: VaultKeyDocument | null,
  dek: Uint8Array | null
): Uint8Array => {
  const manifestJson = JSON.stringify(manifest)
  let manifestPayload: string
  if (vaultKey !== null) {
    if (!dek) {
      throw new SyncBackendError('缺少加密主密钥，无法编码加密同步头', { code: 'MISSING_DEK' })
    }
    const encrypted = encryptObject(dek, SYNC_HEAD_PATH, utf8Bytes(manifestJson), {
      compress: true,
    })
    manifestPayload = bytesToBase64(encrypted)
  } else {
    manifestPayload = manifestJson
  }
  const wire: WireHead = {
    version: 2,
    vaultKey,
    manifest: manifestPayload,
  }
  return utf8Bytes(JSON.stringify(wire))
}

export const readRemoteHead = async (
  backend: SyncBackend,
  cachedDek?: { vaultId: string; dek: Uint8Array } | null,
  signal?: AbortSignal
): Promise<RemoteHeadSnapshot> => {
  const fetched = await backend.getObject(SYNC_HEAD_PATH, signal)
  if (!fetched) {
    return {
      exists: false,
      etag: null,
      vaultKey: null,
      locked: false,
      manifest: null,
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(decodeUtf8(fetched.bytes))
  } catch (error) {
    throw new SyncBackendError('远端 sync-head.json 已损坏', {
      code: 'INVALID_HEAD',
      cause: error,
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyncBackendError('远端 sync-head.json 格式无效', { code: 'INVALID_HEAD' })
  }
  const head = parsed as Partial<WireHead>
  if (head.version !== 2 || typeof head.manifest !== 'string') {
    throw new SyncBackendError('不支持的 sync-head.json 协议版本', { code: 'INVALID_HEAD' })
  }

  const vaultKey = head.vaultKey ?? null
  if (vaultKey !== null) {
    if (!cachedDek || cachedDek.vaultId !== vaultKey.vaultId) {
      return {
        exists: true,
        etag: fetched.etag ?? null,
        vaultKey,
        locked: true,
        manifest: null,
      }
    }
    const decryptedBytes = decryptObject(cachedDek.dek, SYNC_HEAD_PATH, base64ToBytes(head.manifest))
    const manifest = parseManifestObject(decodeUtf8(decryptedBytes))
    // 提前校验全部路径键，防止恶意 Manifest 注入
    collectManifestObjectKeys(manifest, true)
    return {
      exists: true,
      etag: fetched.etag ?? null,
      vaultKey,
      locked: false,
      manifest,
    }
  }

  const manifest = parseManifestObject(head.manifest)
  collectManifestObjectKeys(manifest, false)
  return {
    exists: true,
    etag: fetched.etag ?? null,
    vaultKey: null,
    locked: false,
    manifest,
  }
}

export const encodeSyncObject = (
  objectKey: string,
  rawBytes: Uint8Array,
  dek: Uint8Array | null,
  options?: { compress?: boolean }
): Uint8Array => {
  if (!dek) {
    return rawBytes
  }
  return encryptObject(dek, objectKey, rawBytes, options)
}

export const decodeSyncObject = (
  objectKey: string,
  storedBytes: Uint8Array,
  dek: Uint8Array | null
): Uint8Array => {
  if (!dek) {
    return storedBytes
  }
  return decryptObject(dek, objectKey, storedBytes)
}

const cleanupObjectsBestEffort = async (
  backend: SyncBackend,
  paths: Iterable<string>
): Promise<void> => {
  for (const path of paths) {
    if (path === SYNC_HEAD_PATH) {
      continue
    }
    try {
      await backend.deleteObject(path)
    } catch {
      // 垃圾回收失败不覆盖主流程错误
    }
  }
}

export const computeRetiredPaths = (
  previousManifest: SyncManifest | null,
  previousEncrypted: boolean,
  nextManifest: SyncManifest,
  nextEncrypted: boolean
): string[] => {
  if (!previousManifest) {
    return []
  }
  const prevKeys = collectManifestObjectKeys(previousManifest, previousEncrypted)
  const nextKeys = collectManifestObjectKeys(nextManifest, nextEncrypted)
  const retired: string[] = []
  for (const key of prevKeys) {
    if (!nextKeys.has(key) && key !== SYNC_HEAD_PATH) {
      retired.push(key)
    }
  }
  return retired
}

export const publishHead = async (params: {
  backend: SyncBackend
  snapshot: RemoteHeadSnapshot
  nextManifest: SyncManifest
  vaultKey: VaultKeyDocument | null
  dek: Uint8Array | null
  stagedPuts: SyncObjectPut[]
  retiredPaths: string[]
  signal?: AbortSignal
}): Promise<{ etag?: string }> => {
  const { backend, snapshot, nextManifest, vaultKey, dek, stagedPuts, retiredPaths, signal } = params
  const nextEncrypted = vaultKey !== null
  const nextActiveKeys = collectManifestObjectKeys(nextManifest, nextEncrypted)

  for (const item of stagedPuts) {
    assertSafePathSegments(item.path)
    if (item.path === SYNC_HEAD_PATH) {
      throw new SyncBackendError('stagedPuts 不允许包含 sync-head.json', {
        code: 'INVALID_OBJECT_KEY',
      })
    }
  }

  const safeRetired = retiredPaths.filter(
    (path) => path !== SYNC_HEAD_PATH && !nextActiveKeys.has(path)
  )
  for (const path of safeRetired) {
    assertSafePathSegments(path)
  }

  const headBytes = encodeWireHead(nextManifest, vaultKey, dek)

  if (backend.commitBatch) {
    await backend.commitBatch(
      {
        puts: [
          ...stagedPuts,
          { path: SYNC_HEAD_PATH, bytes: headBytes, contentType: 'application/json' },
        ],
        deletes: safeRetired,
        expectedHead: snapshot.exists ? snapshot.etag : null,
      },
      signal
    )
    return {}
  }

  // 对象存储后端（S3 / WebDAV）：两步 Copy-on-Write + CAS 条件更新
  const writtenPaths: string[] = []
  try {
    for (const item of stagedPuts) {
      await backend.putObject(
        item.path,
        item.bytes,
        { contentType: item.contentType ?? 'application/octet-stream' },
        signal
      )
      writtenPaths.push(item.path)
    }

    if (snapshot.exists && !snapshot.etag) {
      throw new SyncBackendError('远端存储未返回 ETag，拒绝无条件覆盖 sync-head.json', {
        code: 'MISSING_ETAG',
      })
    }

    const headRes = await backend.putObject(
      SYNC_HEAD_PATH,
      headBytes,
      snapshot.exists
        ? { contentType: 'application/json', ifMatch: snapshot.etag ?? undefined }
        : { contentType: 'application/json', ifNoneMatch: '*' },
      signal
    )

    // 仅在 head 发布成功后精确回收退役对象
    await cleanupObjectsBestEffort(backend, safeRetired)
    return headRes
  } catch (error) {
    // 若提交失败（包括 412 CAS 冲突），仅尽力清理本轮新暂存的对象，绝不触碰旧数据
    await cleanupObjectsBestEffort(backend, writtenPaths)
    throw error
  }
}

/**
 * 端到端加密状态在线原子迁移：
 * - enable: 将云端现存明文对象全部加密写入新 UUID 路径，CAS 发布加密头并回收旧明文对象；
 * - disable: 将云端密文（会话/附件/非敏感设置）解密写出至新明文路径，强制丢弃 secrets.enc，CAS 发布明文头并回收旧密文对象；
 *   任何步骤失败时自动清理暂存对象，云端原数据毫发无损。
 */
export const migrateRemoteVault = async (params: {
  backend: SyncBackend
  snapshot: RemoteHeadSnapshot
  mode: 'enable' | 'disable'
  currentDek: Uint8Array | null
  nextVaultKey: VaultKeyDocument | null
  nextDek: Uint8Array | null
  deviceId: string
  signal?: AbortSignal
}): Promise<SyncManifest> => {
  const { backend, snapshot, mode, currentDek, nextVaultKey, nextDek, deviceId, signal } = params
  if (snapshot.locked) {
    throw new SyncBackendError('请先解锁云端数据后再更改加密设置', { code: 'LOCKED' })
  }

  const fromEncrypted = snapshot.vaultKey !== null
  const toEncrypted = mode === 'enable'
  if (toEncrypted && !nextVaultKey) {
    throw new SyncBackendError('开启加密缺少 VaultKeyDocument')
  }
  if (toEncrypted && !nextDek) {
    throw new SyncBackendError('开启加密缺少 DEK')
  }
  if (fromEncrypted && !currentDek) {
    throw new SyncBackendError('解密现有云端数据缺少 DEK')
  }

  const prevManifest = snapshot.manifest
  const now = Date.now()
  const stagedPuts: SyncObjectPut[] = []
  const nextManifest: SyncManifest = {
    version: 1,
    deviceId,
    updatedAt: now,
    sessions: {},
    sessionTombstones: prevManifest ? { ...prevManifest.sessionTombstones } : {},
    pinnedSessions: prevManifest?.pinnedSessions ? { ...prevManifest.pinnedSessions } : undefined,
    files: {},
  }

  if (prevManifest) {
    const migrateBatchUuid = randomUuidV4()
    // 迁移会话对象
    for (const [sessionId, entry] of Object.entries(prevManifest.sessions)) {
      const oldKey = resolveObjectKey(entry.objectKey, canonicalSessionPath(sessionId, fromEncrypted))
      const obj = await backend.getObject(oldKey, signal)
      if (!obj) {
        continue
      }
      const rawBytes = decodeSyncObject(oldKey, obj.bytes, fromEncrypted ? currentDek : null)
      const newKey = makeVersionedObjectKey(
        canonicalSessionPath(sessionId, toEncrypted),
        migrateBatchUuid
      )
      const encoded = encodeSyncObject(newKey, rawBytes, toEncrypted ? nextDek : null, {
        compress: true,
      })
      stagedPuts.push({
        path: newKey,
        bytes: encoded,
        contentType: toEncrypted ? 'application/octet-stream' : 'application/json',
      })
      nextManifest.sessions[sessionId] = {
        ...entry,
        objectKey: newKey,
      }
    }

    // 迁移附件对象（附件二进制不压缩）
    for (const [fileId, entry] of Object.entries(prevManifest.files)) {
      const oldKey = resolveObjectKey(entry.objectKey, canonicalFilePath(fileId, fromEncrypted))
      const obj = await backend.getObject(oldKey, signal)
      if (!obj) {
        continue
      }
      const rawBytes = decodeSyncObject(oldKey, obj.bytes, fromEncrypted ? currentDek : null)
      const newKey = makeVersionedObjectKey(
        canonicalFilePath(fileId, toEncrypted),
        migrateBatchUuid
      )
      const encoded = encodeSyncObject(newKey, rawBytes, toEncrypted ? nextDek : null, {
        compress: false,
      })
      stagedPuts.push({
        path: newKey,
        bytes: encoded,
        contentType: toEncrypted ? 'application/octet-stream' : entry.mimeType || 'application/octet-stream',
      })
      nextManifest.files[fileId] = {
        ...entry,
        objectKey: newKey,
      }
    }

    // 迁移非敏感设置；关闭加密时强制丢弃 secrets.enc，绝不将 API Key 转为明文
    if (prevManifest.settings) {
      const oldSettingsKey = resolveObjectKey(
        prevManifest.settings.objectKey,
        canonicalSettingsPath(fromEncrypted)
      )
      const obj = await backend.getObject(oldSettingsKey, signal)
      if (obj) {
        const rawBytes = decodeSyncObject(oldSettingsKey, obj.bytes, fromEncrypted ? currentDek : null)
        const newSettingsKey = makeVersionedObjectKey(
          canonicalSettingsPath(toEncrypted),
          migrateBatchUuid
        )
        const encoded = encodeSyncObject(newSettingsKey, rawBytes, toEncrypted ? nextDek : null, {
          compress: true,
        })
        stagedPuts.push({
          path: newSettingsKey,
          bytes: encoded,
          contentType: toEncrypted ? 'application/octet-stream' : 'application/json',
        })
        nextManifest.settings = {
          updatedAt: prevManifest.settings.updatedAt,
          contentHash: prevManifest.settings.contentHash,
          hasSecrets: false,
          objectKey: newSettingsKey,
        }
      }
    }
  }

  const retiredPaths = computeRetiredPaths(prevManifest, fromEncrypted, nextManifest, toEncrypted)

  await publishHead({
    backend,
    snapshot,
    nextManifest,
    vaultKey: toEncrypted ? nextVaultKey : null,
    dek: toEncrypted ? nextDek : null,
    stagedPuts,
    retiredPaths,
    signal,
  })

  return nextManifest
}
