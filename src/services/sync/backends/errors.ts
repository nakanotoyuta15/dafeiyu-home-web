export class SyncBackendError extends Error {
  readonly status?: number
  readonly code?: string
  readonly retryable: boolean

  constructor(
    message: string,
    options?: { status?: number; code?: string; retryable?: boolean; cause?: unknown }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'SyncBackendError'
    this.status = options?.status
    this.code = options?.code
    this.retryable = options?.retryable ?? false
  }
}

export class SyncConflictError extends SyncBackendError {
  constructor(message = '远端数据已被其他设备更新，需要重新合并', status = 412) {
    super(message, { status, code: 'CONFLICT', retryable: true })
    this.name = 'SyncConflictError'
  }
}

export class SyncCorsProxyError extends SyncBackendError {
  constructor(
    message = '浏览器跨域限制：坚果云/NAS WebDAV 不支持网页直连，请使用 pnpm dev 本地服务，或在静态站点网关配置 /__sync_proxy__ 反向代理（GitHub 与已配置 CORS 的 S3/R2 支持纯静态网页直连）'
  ) {
    super(message, { code: 'CORS_BLOCKED', retryable: false })
    this.name = 'SyncCorsProxyError'
  }
}

export const isNetworkLikeError = (error: unknown): boolean => {
  if (error instanceof SyncConflictError) {
    return false
  }
  if (error instanceof SyncCorsProxyError) {
    return false
  }
  if (error instanceof SyncBackendError) {
    if (error.retryable) {
      return true
    }
    if (error.status !== undefined) {
      return error.status === 429 || error.status === 408 || error.status >= 500
    }
    return error.code === 'NETWORK' || error.code === 'TIMEOUT'
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return false
  }
  if (error instanceof TypeError) {
    return true
  }
  return false
}
