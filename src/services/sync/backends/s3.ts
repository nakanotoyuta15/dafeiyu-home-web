import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { MAX_FILE_BYTES_OBJECT_STORE } from '../config.js'
import { decodeUtf8, sha256Hex, utf8Bytes } from '../crypto.js'
import { performSyncHttpRequest, type HttpTransport } from '../transport.js'
import type { S3BackendConfig, SyncBackend } from '../types.js'
import { SyncBackendError, SyncConflictError } from './errors.js'

const PROBE_FILENAME = '.chat-demo-probe'

/** RFC 3986 URI 编码（AWS SigV4 要求额外转义 !'()*） */
export const encodeRfc3986 = (value: string): string =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  )

const splitSafeKeySegments = (raw: string): string[] => {
  const parts = raw
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new SyncBackendError(`非法 S3 对象路径：${raw}`, { code: 'INVALID_PATH' })
    }
  }
  return parts
}

const formatAmzDates = (date: Date): { amzDate: string; dateStamp: string } => {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  }
}

export const buildS3ObjectUrl = (
  config: Pick<S3BackendConfig, 'endpoint' | 'bucket' | 'prefix' | 'pathStyle'>,
  relativePath: string
): { url: string; host: string; canonicalUri: string } => {
  const endpointUrl = new URL(config.endpoint.trim())
  const bucket = config.bucket.trim()
  if (!bucket) {
    throw new SyncBackendError('S3 存储桶名称不能为空', { code: 'INVALID_CONFIG' })
  }
  const basePathSegments = splitSafeKeySegments(endpointUrl.pathname)
  const keySegments = [...splitSafeKeySegments(config.prefix), ...splitSafeKeySegments(relativePath)]

  if (config.pathStyle) {
    const uriSegments = [...basePathSegments, bucket, ...keySegments]
    const canonicalUri = `/${uriSegments.map(encodeRfc3986).join('/')}`
    const host = endpointUrl.host
    return {
      url: `${endpointUrl.protocol}//${host}${canonicalUri}`,
      host,
      canonicalUri,
    }
  }

  const host = `${bucket}.${endpointUrl.host}`
  const uriSegments = [...basePathSegments, ...keySegments]
  const canonicalUri = `/${uriSegments.map(encodeRfc3986).join('/')}`
  return {
    url: `${endpointUrl.protocol}//${host}${canonicalUri}`,
    host,
    canonicalUri,
  }
}

export const signS3Request = (params: {
  method: string
  host: string
  canonicalUri: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  headers?: Record<string, string>
  payload?: Uint8Array
  now?: Date
}): Record<string, string> => {
  const { amzDate, dateStamp } = formatAmzDates(params.now ?? new Date())
  const payloadHash = sha256Hex(params.payload ?? new Uint8Array(0))

  const lowerHeaders: Record<string, string> = {
    host: params.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    lowerHeaders[k.toLowerCase()] = v.trim()
  }

  const sortedKeys = Object.keys(lowerHeaders).sort()
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${lowerHeaders[k]}\n`).join('')
  const signedHeaders = sortedKeys.join(';')

  const canonicalRequest = [
    params.method.toUpperCase(),
    params.canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const scope = `${dateStamp}/${params.region}/s3/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const kDate = hmac(sha256, utf8ToBytes(`AWS4${params.secretAccessKey}`), utf8ToBytes(dateStamp))
  const kRegion = hmac(sha256, kDate, utf8ToBytes(params.region))
  const kService = hmac(sha256, kRegion, utf8ToBytes('s3'))
  const kSigning = hmac(sha256, kService, utf8ToBytes('aws4_request'))
  const signature = bytesToHex(hmac(sha256, kSigning, utf8ToBytes(stringToSign)))

  const outHeaders: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    outHeaders[k] = v
  }
  return outHeaders
}

export class S3SyncBackend implements SyncBackend {
  readonly kind = 's3' as const
  readonly maxFileBytes = MAX_FILE_BYTES_OBJECT_STORE

  private readonly config: S3BackendConfig
  private readonly accessKeyId: string
  private readonly secretAccessKey: string
  private readonly transport?: HttpTransport

  constructor(
    config: S3BackendConfig,
    accessKeyId: string,
    secretAccessKey: string,
    transport?: HttpTransport
  ) {
    this.config = {
      ...config,
      region: config.region.trim() || 'auto',
    }
    this.accessKeyId = accessKeyId.trim()
    this.secretAccessKey = secretAccessKey.trim()
    this.transport = transport
  }

  private request(
    method: string,
    relativePath: string,
    options?: {
      headers?: Record<string, string>
      body?: Uint8Array
    },
    signal?: AbortSignal
  ) {
    const { url, host, canonicalUri } = buildS3ObjectUrl(this.config, relativePath)
    const signedHeaders = signS3Request({
      method,
      host,
      canonicalUri,
      region: this.config.region,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      headers: options?.headers,
      payload: options?.body,
    })
    return performSyncHttpRequest(
      {
        method,
        url,
        headers: signedHeaders,
        body: options?.body,
        preferProxy: Boolean(this.config.useProxy),
      },
      signal,
      this.transport
    )
  }

  async testConnection(signal?: AbortSignal): Promise<{ detail: string }> {
    const probeBytes = utf8Bytes(`chat-demo-s3-probe:${Date.now()}`)
    await this.putObject(PROBE_FILENAME, probeBytes, { contentType: 'text/plain; charset=utf-8' }, signal)
    const fetched = await this.getObject(PROBE_FILENAME, signal)
    if (!fetched || fetched.bytes.byteLength !== probeBytes.byteLength) {
      throw new SyncBackendError('S3 连接探测读回校验失败')
    }
    await this.deleteObject(PROBE_FILENAME, signal)
    return { detail: `${this.config.bucket}/${this.config.prefix.replace(/^\/+/, '')}` }
  }

  async getObject(
    path: string,
    signal?: AbortSignal
  ): Promise<{ bytes: Uint8Array; etag?: string } | null> {
    const res = await this.request('GET', path, undefined, signal)
    if (res.status === 404) {
      return null
    }
    if (res.status === 401 || res.status === 403) {
      throw new SyncBackendError(`S3 认证失败或无读权限（HTTP ${res.status}）`, {
        status: res.status,
        code: 'AUTH',
      })
    }
    if (res.status < 200 || res.status >= 300) {
      throw new SyncBackendError(`S3 读取失败（HTTP ${res.status}）`, {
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
    const headers: Record<string, string> = {
      'content-type': options?.contentType ?? 'application/octet-stream',
    }
    const isConditional = Boolean(options?.ifMatch || options?.ifNoneMatch)
    if (options?.ifMatch) {
      headers['if-match'] = options.ifMatch
    }
    if (options?.ifNoneMatch) {
      headers['if-none-match'] = options.ifNoneMatch
    }

    const res = await this.request('PUT', path, { headers, body: bytes }, signal)

    if (isConditional) {
      if (res.status === 501) {
        throw new SyncBackendError('当前 S3 服务不支持条件写入，无法安全同步', {
          status: 501,
          code: 'CONDITIONAL_NOT_SUPPORTED',
        })
      }
      if (res.status === 400) {
        const text = decodeUtf8(res.bytes)
        if (/NotImplemented|Conditional/i.test(text)) {
          throw new SyncBackendError('当前 S3 服务不支持条件写入，无法安全同步', {
            status: 400,
            code: 'CONDITIONAL_NOT_SUPPORTED',
          })
        }
      }
      if (res.status === 412 || res.status === 409) {
        throw new SyncConflictError('S3 远端对象条件写入冲突', res.status)
      }
    }

    if (res.status === 401 || res.status === 403) {
      throw new SyncBackendError(`S3 认证失败或无写权限（HTTP ${res.status}）`, {
        status: res.status,
        code: 'AUTH',
      })
    }
    if (res.status < 200 || res.status >= 300) {
      throw new SyncBackendError(`S3 写入失败（HTTP ${res.status}）`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      })
    }
    return { etag: res.headers['etag'] || undefined }
  }

  async deleteObject(path: string, signal?: AbortSignal): Promise<void> {
    const res = await this.request('DELETE', path, undefined, signal)
    if (res.status === 404 || (res.status >= 200 && res.status < 300)) {
      return
    }
    if (res.status === 401 || res.status === 403) {
      throw new SyncBackendError(`S3 认证失败（HTTP ${res.status}）`, {
        status: res.status,
        code: 'AUTH',
      })
    }
    throw new SyncBackendError(`S3 删除失败（HTTP ${res.status}）`, {
      status: res.status,
      retryable: res.status >= 500 || res.status === 429,
    })
  }
}
