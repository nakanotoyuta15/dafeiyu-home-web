import { spawn } from 'node:child_process'
import { createReadStream, existsSync, statSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = process.env.DIST_DIR ? path.resolve(process.env.DIST_DIR) : path.join(rootDir, 'dist')
const port = Number.parseInt(process.env.PORT ?? '8090', 10)
const host = process.env.HOST ?? '127.0.0.1'

const MAX_PROXY_BODY_BYTES = 36 * 1024 * 1024
const ALLOWED_PROXY_METHODS = new Set(['GET', 'PUT', 'DELETE', 'HEAD', 'MKCOL', 'PROPFIND', 'POST'])

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
}

const isBlockedHost = (hostname) => {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '0.0.0.0' ||
    lower === '169.254.169.254' ||
    lower.endsWith('.localhost')
  ) {
    return true
  }
  return lower.startsWith('127.') || lower.startsWith('169.254.')
}

const handleSyncProxy = (req, res) => {
  if (req.method !== 'POST') {
    res.statusCode = 405
    res.end('Method Not Allowed')
    return
  }
  const targetStr = req.headers['x-sync-target-url']
  const method = String(req.headers['x-sync-method'] || 'GET').toUpperCase()
  if (typeof targetStr !== 'string' || !ALLOWED_PROXY_METHODS.has(method)) {
    res.statusCode = 400
    res.end('Invalid proxy target or method')
    return
  }
  let targetUrl
  try {
    targetUrl = new URL(targetStr)
  } catch {
    res.statusCode = 400
    res.end('Malformed target URL')
    return
  }
  if (
    (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') ||
    isBlockedHost(targetUrl.hostname)
  ) {
    res.statusCode = 403
    res.end('Target host is not permitted')
    return
  }

  const forwardHeaders = {}
  const rawForward = req.headers['x-sync-forward-headers']
  if (typeof rawForward === 'string' && rawForward) {
    try {
      const parsed = JSON.parse(rawForward)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const lower = k.toLowerCase()
          if (lower !== 'host' && lower !== 'content-length' && typeof v === 'string') {
            forwardHeaders[k] = v
          }
        }
      }
    } catch {
      res.statusCode = 400
      res.end('Invalid forward headers JSON')
      return
    }
  }

  const chunks = []
  let totalBytes = 0
  let aborted = false
  req.on('data', (chunk) => {
    totalBytes += chunk.byteLength
    if (totalBytes > MAX_PROXY_BODY_BYTES) {
      aborted = true
      res.statusCode = 413
      res.end('Payload Too Large')
      req.destroy()
      return
    }
    chunks.push(chunk)
  })
  req.on('end', () => {
    if (aborted) {
      return
    }
    const body = Buffer.concat(chunks)
    if (body.byteLength > 0) {
      forwardHeaders['Content-Length'] = String(body.byteLength)
    }
    const client = targetUrl.protocol === 'https:' ? https : http
    const upstreamReq = client.request(
      targetUrl,
      { method, headers: forwardHeaders },
      (upstreamRes) => {
        const headerMap = {}
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (typeof v === 'string') {
            headerMap[k.toLowerCase()] = v
          } else if (Array.isArray(v)) {
            headerMap[k.toLowerCase()] = v.join(', ')
          }
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/octet-stream')
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Sync-Upstream-Status', String(upstreamRes.statusCode ?? 502))
        res.setHeader('X-Sync-Upstream-Headers', JSON.stringify(headerMap))
        upstreamRes.on('error', () => {
          if (!res.writableEnded) {
            res.end()
          }
        })
        upstreamRes.pipe(res)
      }
    )
    upstreamReq.on('error', (error) => {
      if (!res.headersSent) {
        res.statusCode = 502
        res.end(error.message || 'Upstream request failed')
      }
    })
    if (body.byteLength > 0) {
      upstreamReq.write(body)
    }
    upstreamReq.end()
  })
}

const serveStatic = (req, res) => {
  const reqPath = decodeURIComponent((req.url || '/').split('?')[0])
  const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '')
  const resolved = path.resolve(distDir, relPath)
  if (!resolved.startsWith(distDir)) {
    res.statusCode = 403
    res.end('Forbidden')
    return
  }
  const filePath = existsSync(resolved) && statSync(resolved).isFile()
    ? resolved
    : path.join(distDir, 'index.html')
  if (!existsSync(filePath)) {
    res.statusCode = 404
    res.end('dist/ not found. Run pnpm build first.')
    return
  }
  const ext = path.extname(filePath).toLowerCase()
  res.statusCode = 200
  res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream')
  if (ext === '.html') {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
  }
  createReadStream(filePath).pipe(res)
}

const server = http.createServer((req, res) => {
  if ((req.url || '').split('?')[0] === '/__sync_proxy__') {
    handleSyncProxy(req, res)
    return
  }
  serveStatic(req, res)
})

const shouldOpen = process.argv.includes('--open')
const appUrl = `http://${host}:${port}`

const openBrowser = (url) => {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
  }
}

process.on('uncaughtException', (err) => {
  process.stderr.write(`[serve-dist] uncaughtException: ${err.message}\n`)
})

process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[serve-dist] unhandledRejection: ${String(reason)}\n`)
})

server.on('error', (error) => {
  if (error && error.code === 'EADDRINUSE' && shouldOpen) {
    process.stdout.write(`chat-demo server is already running at ${appUrl}, opening browser...\n`)
    openBrowser(appUrl)
    process.exit(0)
  }
  process.stderr.write(`Server error: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})

server.listen(port, host, () => {
  process.stdout.write(`chat-demo static server with /__sync_proxy__ listening on ${appUrl}\n`)
  if (shouldOpen) {
    openBrowser(appUrl)
  }
})
