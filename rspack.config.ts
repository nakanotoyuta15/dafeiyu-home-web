import { readFileSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@rspack/cli'
import { rspack, type Configuration } from '@rspack/core'

const MAX_PROXY_BODY_BYTES = 36 * 1024 * 1024
const ALLOWED_PROXY_METHODS = new Set(['GET', 'PUT', 'DELETE', 'HEAD', 'MKCOL', 'PROPFIND', 'POST'])

const isBlockedProxyHost = (hostname: string): boolean => {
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

const handleSyncProxy = (req: IncomingMessage, res: ServerResponse): void => {
  if (req.method !== 'POST') {
    res.statusCode = 405
    res.end('Method Not Allowed')
    return
  }
  const rawTarget = req.headers['x-sync-target-url']
  const rawMethod = req.headers['x-sync-method']
  const rawForwardHeaders = req.headers['x-sync-forward-headers']
  const targetStr = Array.isArray(rawTarget) ? rawTarget[0] : rawTarget
  const method = (Array.isArray(rawMethod) ? rawMethod[0] : rawMethod || 'GET').toUpperCase()
  if (!targetStr || !ALLOWED_PROXY_METHODS.has(method)) {
    res.statusCode = 400
    res.end('Invalid proxy target or method')
    return
  }
  let targetUrl: URL
  try {
    targetUrl = new URL(targetStr)
  } catch {
    res.statusCode = 400
    res.end('Malformed target URL')
    return
  }
  if (
    (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') ||
    isBlockedProxyHost(targetUrl.hostname)
  ) {
    res.statusCode = 403
    res.end('Target host is not permitted')
    return
  }

  let forwardHeaders: Record<string, string> = {}
  if (typeof rawForwardHeaders === 'string' && rawForwardHeaders) {
    try {
      const parsed: unknown = JSON.parse(rawForwardHeaders)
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

  const chunks: Uint8Array[] = []
  let totalBytes = 0
  let aborted = false
  req.on('data', (chunk: Uint8Array) => {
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
        const headerMap: Record<string, string> = {}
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

const dev = process.env.NODE_ENV !== 'production'
const targets = ['chrome >= 105', 'edge >= 105', 'safari >= 16', 'firefox >= 110']
const root = path.dirname(fileURLToPath(import.meta.url))
const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8')
) as { version: string }

const cssLoader = {
  loader: 'builtin:lightningcss-loader',
  options: { targets },
}

type ConfigOptions = {
  /** 公开 API 的地址，注入为 __API_ORIGIN__ */
  apiOrigin?: string
  /** 开发服务器配置，支持本地接口代理 */
  devServer?: Configuration['devServer']
}

/** 创建构建配置，支持自定义 API 地址和开发服务器选项 */
export const createConfig = ({
  apiOrigin = 'https://api.deepseek.com',
  devServer,
}: ConfigOptions = {}): Configuration => ({
  mode: dev ? 'development' : 'production',
  entry: './src/main.tsx',
  output: {
    path: path.resolve(root, 'dist'),
    // 运行时按当前脚本地址推导资源路径，file:// 下异步 chunk、字体都按相对位置加载
    publicPath: 'auto',
    filename: 'static/js/[name].[contenthash:8].js',
    chunkFilename: 'static/js/async/[name].[contenthash:8].js',
    cssFilename: 'static/css/[name].[contenthash:8].css',
    cssChunkFilename: 'static/css/async/[name].[contenthash:8].css',
    assetModuleFilename: 'static/media/[name].[contenthash:8][ext]',
    clean: true,
  },
  devtool: dev ? 'cheap-module-source-map' : false,
  // 开发模式预编译异步模块，保持首次加载代码高亮和公式时的页面状态
  lazyCompilation: false,
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    // 将 .js 导入路径解析到同名 .ts、.tsx 或 .js 文件
    extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
  },
  module: {
    // CSS Modules 使用默认导出：`import styles from './x.module.css'`
    parser: { 'css/module': { namedExports: false } },
    generator: { 'css/module': { localIdentName: '[local]-[hash:6]' } },
    rules: [
      { test: /\.module\.css$/, type: 'css/module', use: [cssLoader] },
      { test: /\.css$/, exclude: /\.module\.css$/, type: 'css', use: [cssLoader] },
      {
        test: /\.(j|t)sx?$/,
        exclude: /[\\/]node_modules[\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: {
            parser: { syntax: 'typescript', tsx: true },
            transform: { react: { runtime: 'automatic', development: dev } },
            externalHelpers: true,
          },
          env: { targets },
        },
        type: 'javascript/auto',
      },
      { test: /\.(woff2?|ttf)$/, type: 'asset/resource' },
    ],
  },
  plugins: [
    // 经典 defer 脚本支持 file:// 页面的资源加载
    new rspack.HtmlRspackPlugin({
      template: './src/index.html',
      scriptLoading: 'defer',
      meta: { 'application-version': version },
    }),
    new rspack.DefinePlugin({ __API_ORIGIN__: JSON.stringify(apiOrigin) }),
    new rspack.CopyRspackPlugin({
      patterns: [
        { from: path.resolve(root, 'LICENSE'), to: 'LICENSE', toType: 'file' },
        { from: path.resolve(root, 'public/favicon.png'), to: 'favicon.png', toType: 'file' },
        { from: path.resolve(root, 'public/whale-logo.png'), to: 'whale-logo.png', toType: 'file' },
      ],
    }),
  ],
  performance: { hints: false },
  devServer: {
    port: 8090,
    ...(devServer && typeof devServer === 'object' ? devServer : {}),
    setupMiddlewares(middlewares, server) {
      const customSetup =
        devServer && typeof devServer === 'object' ? devServer.setupMiddlewares : undefined
      const configured = customSetup ? customSetup(middlewares, server) : middlewares
      configured.unshift({
        name: 'chat-demo-sync-proxy',
        path: '/__sync_proxy__',
        middleware: (req: IncomingMessage, res: ServerResponse) => {
          handleSyncProxy(req, res)
        },
      })
      return configured
    },
  },
})

// eslint-disable-next-line import/no-default-export
export default defineConfig(createConfig())
