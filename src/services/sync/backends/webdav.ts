import { MAX_FILE_BYTES_OBJECT_STORE } from '../config.js'
import { bytesToBase64, utf8Bytes } from '../crypto.js'
import {
  performSyncHttpRequest,
  type HttpTransport,
  type SyncHttpRequest,
  type SyncHttpResponse,
} from '../transport.js'
import type { SyncBackend, WebDavBackendConfig } from '../types.js'
import { SyncBackendError, SyncConflictError } from './errors.js'

const PROBE_FILENAME = '.chat-demo-probe'
const MAX_RATE_LIMIT_RETRIES = 3
const RATE_LIMIT_BACKOFF_MS = [1_200, 3_000, 6_000]
const JIANGUOYUN_MIN_INTERVAL_MS = 180
const MAX_SHARED_DIR_CACHE = 200

/** 跨同步周期复用的已创建目录缓存（按 serverUrl 分隔，避免重复向坚果云发送 MKCOL 消耗配额） */
const sharedEnsuredDirsByServer = new Map<string, Set<string>>()

const getSharedDirCache = (serverKey: string): Set<string> => {
  let set = sharedEnsuredDirsByServer.get(serverKey)
  if (!set) {
    set = new Set<string>()
    sharedEnsuredDirsByServer.set(serverKey, set)
  }
  if (set.size > MAX_SHARED_DIR_CACHE) {
    set.clear()
  }
  return set
}

const isJianguoyunHost = (serverUrl: string): boolean => {
  try {
    return new URL(serverUrl).hostname.toLowerCase().includes('jianguoyun.com')
  } catch {
    return false
  }
}

const sleepWithAbort = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

const parseRetryAfterMs = (retryAfterHeader: string | undefined): number | null => {
  if (!retryAfterHeader) {
    return null
  }
  const seconds = Number.parseFloat(retryAfterHeader.trim())
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 15_000)
  }
  const dateMs = Date.parse(retryAfterHeader)
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now()
    if (delta > 0) {
      return Math.min(delta, 15_000)
    }
  }
  return null
}

const splitSafeSegments = (rawPath: string): string[] => {
  const segments = rawPath
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new SyncBackendError(`非法同步路径段：${rawPath}`, { code: 'INVALID_PATH' })
    }
  }
  return segments
}

export const buildWebDavUrl = (baseUrl: string, segments: string[], trailingSlash = false): string => {
  let normalizedBase = baseUrl.trim()
  if (!normalizedBase) {
    throw new SyncBackendError('WebDAV 服务器地址不能为空', { code: 'INVALID_CONFIG' })
  }
  if (!normalizedBase.endsWith('/')) {
    normalizedBase += '/'
  }
  const encodedPath = segments.map((seg) => encodeURIComponent(seg)).join('/')
  const suffix = encodedPath ? `${encodedPath}${trailingSlash ? '/' : ''}` : ''
  return `${normalizedBase}${suffix}`
}

export class WebDavSyncBackend implements SyncBackend {
  readonly kind = 'webdav' as const
  readonly maxFileBytes = MAX_FILE_BYTES_OBJECT_STORE

  private readonly serverUrl: string
  private readonly rootSegments: string[]
  private readonly authHeader: string
  private readonly transport?: HttpTransport
  private readonly ensuredDirs: Set<string>
  private readonly isJianguoyun: boolean
  private readonly minRequestIntervalMs: number
  private readonly retryDelaysMs: number[]
  private lastRequestAt = 0

  constructor(
    config: WebDavBackendConfig,
    password: string,
    transport?: HttpTransport,
    options?: { retryDelaysMs?: number[]; minRequestIntervalMs?: number }
  ) {
    this.serverUrl = config.serverUrl.trim()
    this.rootSegments = splitSafeSegments(config.dir || '/ChatDemo')
    this.authHeader = `Basic ${bytesToBase64(utf8Bytes(`${config.username}:${password}`))}`
    this.transport = transport
    this.isJianguoyun = isJianguoyunHost(this.serverUrl)
    // 注入自定义 transport（单元测试）时保持独立缓存与零节流，真实运行态跨同步复用目录缓存并温和节流防 503
    this.ensuredDirs = transport
      ? new Set<string>()
      : getSharedDirCache(`${this.serverUrl}|${config.username}`)
    this.minRequestIntervalMs =
      options?.minRequestIntervalMs ?? (transport ? 0 : this.isJianguoyun ? JIANGUOYUN_MIN_INTERVAL_MS : 0)
    this.retryDelaysMs = options?.retryDelaysMs ?? (transport ? [10, 20, 30] : RATE_LIMIT_BACKOFF_MS)
  }

  private formatHttpError(action: string, status: number): string {
    if (status === 503 || status === 429) {
      if (this.isJianguoyun) {
        return `坚果云 WebDAV 触发频率限制（HTTP ${status}），请稍等几分钟后再试（免费版限制每 30 分钟约 600 次请求）`
      }
      return `WebDAV 服务繁忙或触发限流（HTTP ${status}），请稍后重试`
    }
    return `${action}（HTTP ${status}）`
  }

  private async sendWithRetry(
    request: SyncHttpRequest,
    signal?: AbortSignal
  ): Promise<SyncHttpResponse> {
    for (let attempt = 0; ; attempt += 1) {
      if (this.minRequestIntervalMs > 0) {
        const waitMs = this.lastRequestAt + this.minRequestIntervalMs - Date.now()
        if (waitMs > 0) {
          await sleepWithAbort(waitMs, signal)
        }
      }
      this.lastRequestAt = Date.now()
      const res = await performSyncHttpRequest(request, signal, this.transport)
      if ((res.status === 503 || res.status === 429) && attempt < MAX_RATE_LIMIT_RETRIES) {
        const retryAfterMs = parseRetryAfterMs(res.headers['retry-after'])
        const fallbackMs =
          this.retryDelaysMs[Math.min(attempt, this.retryDelaysMs.length - 1)] ?? 1_200
        await sleepWithAbort(retryAfterMs ?? fallbackMs, signal)
        continue
      }
      return res
    }
  }

  private async ensureDirectoryChain(dirSegments: string[], signal?: AbortSignal): Promise<void> {
    if (dirSegments.length === 0) {
      return
    }
    const accumulated: string[] = []
    for (const seg of dirSegments) {
      accumulated.push(seg)
      const cacheKey = accumulated.join('/')
      if (this.ensuredDirs.has(cacheKey)) {
        continue
      }
      const url = buildWebDavUrl(this.serverUrl, accumulated, true)
      const res = await this.sendWithRetry(
        {
          method: 'MKCOL',
          url,
          headers: { Authorization: this.authHeader },
          preferProxy: true,
        },
        signal
      )
      if (res.status === 201 || res.status === 405 || res.status === 200 || res.status === 301) {
        this.ensuredDirs.add(cacheKey)
        continue
      }
      if (res.status === 401 || res.status === 403) {
        throw new SyncBackendError(`WebDAV 认证失败或无写权限（HTTP ${res.status}）`, {
          status: res.status,
          code: 'AUTH',
        })
      }
      throw new SyncBackendError(this.formatHttpError('创建 WebDAV 目录失败', res.status), {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      })
    }
  }

  private resolveObjectSegments(path: string): string[] {
    return [...this.rootSegments, ...splitSafeSegments(path)]
  }

  async testConnection(signal?: AbortSignal): Promise<{ detail: string }> {
    const probeBytes = utf8Bytes(`chat-demo-probe:${Date.now()}`)
    await this.putObject(PROBE_FILENAME, probeBytes, { contentType: 'text/plain; charset=utf-8' }, signal)
    const fetched = await this.getObject(PROBE_FILENAME, signal)
    if (!fetched || fetched.bytes.byteLength !== probeBytes.byteLength) {
      throw new SyncBackendError('WebDAV 连接探测读回校验失败')
    }
    await this.deleteObject(PROBE_FILENAME, signal)
    const dirLabel = `/${this.rootSegments.join('/')}`
    return { detail: `${this.serverUrl.replace(/\/+$/, '')}${dirLabel}` }
  }

  async getObject(
    path: string,
    signal?: AbortSignal
  ): Promise<{ bytes: Uint8Array; etag?: string } | null> {
    const url = buildWebDavUrl(this.serverUrl, this.resolveObjectSegments(path))
    const res = await this.sendWithRetry(
      {
        method: 'GET',
        url,
        headers: { Authorization: this.authHeader },
        preferProxy: true,
      },
      signal
    )
    if (res.status === 404) {
      return null
    }
    if (res.status === 401 || res.status === 403) {
      throw new SyncBackendError(`WebDAV 认证失败（HTTP ${res.status}）`, {
        status: res.status,
        code: 'AUTH',
      })
    }
    if (res.status < 200 || res.status >= 300) {
      throw new SyncBackendError(this.formatHttpError('WebDAV 读取失败', res.status), {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      })
    }
    return {
      bytes: res.bytes,
      etag: res.headers['etag'] || undefined,
    }
  }

  async putObject(
    path: string,
    bytes: Uint8Array,
    options?: { contentType?: string; ifMatch?: string; ifNoneMatch?: '*' },
    signal?: AbortSignal
  ): Promise<{ etag?: string }> {
    const fullSegments = this.resolveObjectSegments(path)
    const parentSegments = fullSegments.slice(0, -1)
    await this.ensureDirectoryChain(parentSegments, signal)

    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      'Content-Type': options?.contentType ?? 'application/octet-stream',
    }
    if (options?.ifMatch) {
      headers['If-Match'] = options.ifMatch
    }
    if (options?.ifNoneMatch) {
      headers['If-None-Match'] = options.ifNoneMatch
    }

    const url = buildWebDavUrl(this.serverUrl, fullSegments)
    const res = await this.sendWithRetry(
      {
        method: 'PUT',
        url,
        headers,
        body: bytes,
        preferProxy: true,
      },
      signal
    )
    if (res.status === 412 || res.status === 409) {
      throw new SyncConflictError('WebDAV 远端文件版本冲突', res.status)
    }
    if (res.status === 401 || res.status === 403) {
      throw new SyncBackendError(`WebDAV 认证失败或无写权限（HTTP ${res.status}）`, {
        status: res.status,
        code: 'AUTH',
      })
    }
    if (res.status < 200 || res.status >= 300) {
      throw new SyncBackendError(this.formatHttpError('WebDAV 写入失败', res.status), {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      })
    }
    return { etag: res.headers['etag'] || undefined }
  }

  async deleteObject(path: string, signal?: AbortSignal): Promise<void> {
    const url = buildWebDavUrl(this.serverUrl, this.resolveObjectSegments(path))
    const res = await this.sendWithRetry(
      {
        method: 'DELETE',
        url,
        headers: { Authorization: this.authHeader },
        preferProxy: true,
      },
      signal
    )
    if (res.status === 404 || (res.status >= 200 && res.status < 300)) {
      return
    }
    if (res.status === 401 || res.status === 403) {
      throw new SyncBackendError(`WebDAV 认证失败（HTTP ${res.status}）`, {
        status: res.status,
        code: 'AUTH',
      })
    }
    throw new SyncBackendError(this.formatHttpError('WebDAV 删除失败', res.status), {
      status: res.status,
      retryable: res.status >= 500 || res.status === 429,
    })
  }
}
