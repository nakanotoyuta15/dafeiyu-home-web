import { SyncBackendError, SyncCorsProxyError } from './backends/errors.js'
import { base64ToBytes, bytesToBase64 } from './crypto.js'

export const SYNC_PROXY_ENDPOINT = '/__sync_proxy__'
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * 原生宿主 HTTP 桥接接口（供 Android APK 壳注入，绕开 WebView 跨域限制，
 * 使坚果云/NAS WebDAV、S3/R2、GitHub 与网页版完全同源互通）。
 * 网页端运行时该对象不存在，零运行时开销。
 */
export type NativeHttpBridge = {
  request(requestId: string, payloadJson: string): void
}

export type NativeHttpCallbackPayload = {
  ok: boolean
  status?: number
  headers?: Record<string, string>
  bodyBase64?: string
  error?: string
  code?: 'TIMEOUT' | 'NETWORK'
}

declare global {
  interface Window {
    __CHAT_DEMO_NATIVE_HTTP__?: NativeHttpBridge
    __CHAT_DEMO_NATIVE_HTTP_CALLBACK__?: (requestId: string, responseJson: string) => void
  }
}

type PendingNativeRequest = {
  resolve: (res: SyncHttpResponse) => void
  reject: (err: Error) => void
  cleanup: () => void
}

let nativeReqSeq = 0
const pendingNativeRequests = new Map<string, PendingNativeRequest>()

const ensureNativeCallbackRegistered = (): void => {
  if (typeof window === 'undefined') {
    return
  }
  if (!window.__CHAT_DEMO_NATIVE_HTTP_CALLBACK__) {
    window.__CHAT_DEMO_NATIVE_HTTP_CALLBACK__ = (requestId: string, responseJson: string) => {
      const pending = pendingNativeRequests.get(requestId)
      if (!pending) {
        return
      }
      pendingNativeRequests.delete(requestId)
      pending.cleanup()
      try {
        const payload = JSON.parse(responseJson) as NativeHttpCallbackPayload
        if (!payload.ok) {
          pending.reject(
            new SyncBackendError(payload.error || '原生网络请求失败', {
              code: payload.code ?? 'NETWORK',
              retryable: true,
            })
          )
          return
        }
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries(payload.headers ?? {})) {
          headers[k.toLowerCase()] = v
        }
        const bytes = payload.bodyBase64 ? base64ToBytes(payload.bodyBase64) : new Uint8Array(0)
        pending.resolve({
          status: payload.status ?? 200,
          headers,
          bytes,
        })
      } catch (error) {
        pending.reject(
          new SyncBackendError(error instanceof Error ? error.message : '原生网络响应解析失败', {
            code: 'NETWORK',
            retryable: true,
          })
        )
      }
    }
  }
}

const getNativeHttpBridge = (): NativeHttpBridge | null => {
  if (typeof window === 'undefined') {
    return null
  }
  const bridge = window.__CHAT_DEMO_NATIVE_HTTP__
  return bridge && typeof bridge.request === 'function' ? bridge : null
}

const performNativeBridgeFetch = (
  bridge: NativeHttpBridge,
  request: SyncHttpRequest,
  timeoutMs: number,
  externalSignal?: AbortSignal
): Promise<SyncHttpResponse> => {
  ensureNativeCallbackRegistered()
  return new Promise<SyncHttpResponse>((resolve, reject) => {
    if (externalSignal?.aborted) {
      reject(externalSignal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    nativeReqSeq += 1
    const requestId = `sync-native-${Date.now()}-${nativeReqSeq}`

    const onAbort = () => {
      const entry = pendingNativeRequests.get(requestId)
      if (!entry) {
        return
      }
      pendingNativeRequests.delete(requestId)
      entry.cleanup()
      reject(externalSignal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }

    const timer = setTimeout(() => {
      const entry = pendingNativeRequests.get(requestId)
      if (!entry) {
        return
      }
      pendingNativeRequests.delete(requestId)
      entry.cleanup()
      reject(
        new SyncBackendError(`请求超时（${Math.round(timeoutMs / 1000)}s）`, {
          code: 'TIMEOUT',
          retryable: true,
        })
      )
    }, timeoutMs + 2_000)

    const cleanup = () => {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onAbort)
    }

    externalSignal?.addEventListener('abort', onAbort, { once: true })
    pendingNativeRequests.set(requestId, { resolve, reject, cleanup })

    try {
      bridge.request(
        requestId,
        JSON.stringify({
          method: request.method.toUpperCase(),
          url: request.url,
          headers: request.headers ?? {},
          bodyBase64: request.body && request.body.byteLength > 0 ? bytesToBase64(request.body) : '',
          timeoutMs,
        })
      )
    } catch (error) {
      pendingNativeRequests.delete(requestId)
      cleanup()
      reject(
        new SyncBackendError(error instanceof Error ? error.message : '原生网络调用失败', {
          code: 'NETWORK',
          retryable: true,
          cause: error,
        })
      )
    }
  })
}

export type SyncHttpRequest = {
  method: string
  url: string
  headers?: Record<string, string>
  body?: Uint8Array
  timeoutMs?: number
  /** 为 true 时在浏览器跨域场景优先通过同源 /__sync_proxy__ 转发（WebDAV 及可选 S3） */
  preferProxy?: boolean
}

export type SyncHttpResponse = {
  status: number
  headers: Record<string, string>
  bytes: Uint8Array
}

export type HttpTransport = (
  request: SyncHttpRequest,
  signal?: AbortSignal
) => Promise<SyncHttpResponse>

const normalizeHeaders = (input: Headers | Record<string, string>): Record<string, string> => {
  const out: Record<string, string> = {}
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      out[key.toLowerCase()] = value
    })
    return out
  }
  for (const [key, value] of Object.entries(input)) {
    out[key.toLowerCase()] = value
  }
  return out
}

const toBodyBuffer = (bytes?: Uint8Array): ArrayBuffer | undefined => {
  if (!bytes) {
    return undefined
  }
  const copy = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(copy).set(bytes)
  return copy
}

const shouldUseSameOriginProxy = (url: string, preferProxy?: boolean): boolean => {
  if (!preferProxy) {
    return false
  }
  if (typeof window === 'undefined' || !window.location?.origin) {
    return false
  }
  if (!window.location.origin.startsWith('http://') && !window.location.origin.startsWith('https://')) {
    return false
  }
  try {
    const parsed = new URL(url)
    return parsed.origin !== window.location.origin
  } catch {
    return false
  }
}

const createTimeoutSignal = (
  timeoutMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } => {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason)
  }

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason)
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    },
  }
}

const performDirectFetch = async (
  request: SyncHttpRequest,
  signal: AbortSignal
): Promise<SyncHttpResponse> => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: toBodyBuffer(request.body),
    signal,
    cache: 'no-store',
  })
  const bytes = new Uint8Array(await response.arrayBuffer())
  return {
    status: response.status,
    headers: normalizeHeaders(response.headers),
    bytes,
  }
}

const performProxyFetch = async (
  request: SyncHttpRequest,
  signal: AbortSignal
): Promise<SyncHttpResponse | null> => {
  const proxyHeaders: Record<string, string> = {
    'x-sync-target-url': request.url,
    'x-sync-method': request.method.toUpperCase(),
    'x-sync-forward-headers': JSON.stringify(request.headers ?? {}),
  }
  if (request.body && request.body.byteLength > 0) {
    proxyHeaders['content-type'] = 'application/octet-stream'
  }
  const response = await fetch(SYNC_PROXY_ENDPOINT, {
    method: 'POST',
    headers: proxyHeaders,
    body: toBodyBuffer(request.body),
    signal,
    cache: 'no-store',
  })

  const upstreamStatusHeader = response.headers.get('x-sync-upstream-status')
  if (!upstreamStatusHeader) {
    // 静态托管无代理接口时通常会返回 404/405，交由上层尝试直连并给出 CORS 诊断提示
    if (response.status === 404 || response.status === 405) {
      return null
    }
    const text = new TextDecoder().decode(new Uint8Array(await response.arrayBuffer()))
    throw new SyncBackendError(text || `同步代理请求失败（HTTP ${response.status}）`, {
      status: response.status,
      retryable: response.status >= 500,
    })
  }

  const upstreamStatus = Number.parseInt(upstreamStatusHeader, 10)
  const rawUpstreamHeaders = response.headers.get('x-sync-upstream-headers')
  let parsedHeaders: Record<string, string> = {}
  if (rawUpstreamHeaders) {
    try {
      const json: unknown = JSON.parse(rawUpstreamHeaders)
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        for (const [k, v] of Object.entries(json)) {
          if (typeof v === 'string') {
            parsedHeaders[k.toLowerCase()] = v
          } else if (Array.isArray(v)) {
            parsedHeaders[k.toLowerCase()] = v.join(', ')
          }
        }
      }
    } catch {
      parsedHeaders = {}
    }
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  return {
    status: Number.isFinite(upstreamStatus) ? upstreamStatus : response.status,
    headers: parsedHeaders,
    bytes,
  }
}

export const defaultHttpTransport: HttpTransport = async (
  request: SyncHttpRequest,
  externalSignal?: AbortSignal
): Promise<SyncHttpResponse> => {
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const nativeBridge = getNativeHttpBridge()
  if (nativeBridge) {
    return performNativeBridgeFetch(nativeBridge, request, timeoutMs, externalSignal)
  }
  const { signal, cleanup, didTimeout } = createTimeoutSignal(timeoutMs, externalSignal)
  try {
    if (shouldUseSameOriginProxy(request.url, request.preferProxy)) {
      const proxied = await performProxyFetch(request, signal)
      if (proxied) {
        return proxied
      }
      // 静态站点无 /__sync_proxy__，尝试直连；若被 CORS 拦截则给出明确诊断文案
      try {
        return await performDirectFetch(request, signal)
      } catch (directError) {
        if (directError instanceof TypeError) {
          throw new SyncCorsProxyError()
        }
        throw directError
      }
    }
    return await performDirectFetch(request, signal)
  } catch (error) {
    if (error instanceof SyncBackendError) {
      throw error
    }
    if (didTimeout()) {
      throw new SyncBackendError(`请求超时（${Math.round(timeoutMs / 1000)}s）`, {
        code: 'TIMEOUT',
        retryable: true,
        cause: error,
      })
    }
    if (externalSignal?.aborted) {
      throw error
    }
    if (error instanceof TypeError && request.preferProxy) {
      throw new SyncCorsProxyError()
    }
    throw new SyncBackendError(error instanceof Error ? error.message : '网络请求失败', {
      code: 'NETWORK',
      retryable: true,
      cause: error,
    })
  } finally {
    cleanup()
  }
}

export const performSyncHttpRequest = (
  request: SyncHttpRequest,
  signal?: AbortSignal,
  transport: HttpTransport = defaultHttpTransport
): Promise<SyncHttpResponse> => transport(request, signal)
