import { MAX_FILE_BYTES_GITHUB } from '../config.js'
import { base64ToBytes, bytesToBase64, decodeUtf8, utf8Bytes } from '../crypto.js'
import { performSyncHttpRequest, type HttpTransport } from '../transport.js'
import type { GithubBackendConfig, SyncBackend, SyncObjectPut } from '../types.js'
import { SyncBackendError, SyncConflictError } from './errors.js'

const GITHUB_API_BASE = 'https://api.github.com'
const INIT_FILE_PATH = '.sync-init'
const BLOB_UPLOAD_CONCURRENCY = 3

const parseRepo = (repo: string): { owner: string; name: string } => {
  const parts = repo
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new SyncBackendError('GitHub 仓库格式必须为 owner/repo', { code: 'INVALID_CONFIG' })
  }
  return { owner: parts[0], name: parts[1] }
}

const normalizeGithubPath = (path: string): string => {
  const parts = path
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new SyncBackendError(`非法 GitHub 路径：${path}`, { code: 'INVALID_PATH' })
    }
  }
  return parts.join('/')
}

const runWithConcurrency = async <T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current])
    }
  })
  await Promise.all(runners)
  return results
}

export class GithubSyncBackend implements SyncBackend {
  readonly kind = 'github' as const
  readonly maxFileBytes = MAX_FILE_BYTES_GITHUB

  private readonly owner: string
  private readonly repo: string
  private readonly branch: string
  private readonly token: string
  private readonly transport?: HttpTransport

  private treeLoaded = false
  private headSha: string | null = null
  private baseTreeSha: string | null = null
  private treeMap = new Map<string, string>()

  constructor(config: GithubBackendConfig, token: string, transport?: HttpTransport) {
    const parsed = parseRepo(config.repo)
    this.owner = parsed.owner
    this.repo = parsed.name
    this.branch = config.branch.trim() || 'main'
    this.token = token.trim()
    this.transport = transport
  }

  invalidateCache(): void {
    this.treeLoaded = false
    this.headSha = null
    this.baseTreeSha = null
    this.treeMap.clear()
  }

  private get repoApiPrefix(): string {
    return `${GITHUB_API_BASE}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`
  }

  private async apiRequest<T>(
    method: string,
    url: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<{ status: number; data: T | null; rawText: string }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    let bodyBytes: Uint8Array | undefined
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      bodyBytes = utf8Bytes(JSON.stringify(body))
    }
    const res = await performSyncHttpRequest(
      { method, url, headers, body: bodyBytes, preferProxy: false },
      signal,
      this.transport
    )
    const rawText = res.bytes.byteLength > 0 ? decodeUtf8(res.bytes) : ''
    let data: T | null = null
    if (rawText) {
      try {
        data = JSON.parse(rawText) as T
      } catch {
        data = null
      }
    }
    return { status: res.status, data, rawText }
  }

  private async loadTree(force = false, signal?: AbortSignal): Promise<void> {
    if (this.treeLoaded && !force) {
      return
    }
    const branchUrl = `${this.repoApiPrefix}/branches/${encodeURIComponent(this.branch)}`
    const branchRes = await this.apiRequest<{
      commit?: { sha?: string; commit?: { tree?: { sha?: string } } }
    }>('GET', branchUrl, undefined, signal)

    if (branchRes.status === 404) {
      // 检查仓库是否存在（可能为空仓库尚未建立分支）
      const repoRes = await this.apiRequest<{ permissions?: { push?: boolean } }>(
        'GET',
        this.repoApiPrefix,
        undefined,
        signal
      )
      if (repoRes.status === 404) {
        throw new SyncBackendError(`GitHub 仓库 ${this.owner}/${this.repo} 不存在或 Token 无权访问`, {
          status: 404,
          code: 'NOT_FOUND',
        })
      }
      if (repoRes.status === 401 || repoRes.status === 403) {
        throw new SyncBackendError(`GitHub Token 认证失败（HTTP ${repoRes.status}）`, {
          status: repoRes.status,
          code: 'AUTH',
        })
      }
      if (repoRes.status < 200 || repoRes.status >= 300) {
        throw new SyncBackendError(`GitHub 仓库读取失败（HTTP ${repoRes.status}）`, {
          status: repoRes.status,
          retryable: repoRes.status >= 500 || repoRes.status === 429,
        })
      }
      this.headSha = null
      this.baseTreeSha = null
      this.treeMap.clear()
      this.treeLoaded = true
      return
    }

    if (branchRes.status === 401 || branchRes.status === 403) {
      throw new SyncBackendError(`GitHub Token 认证失败（HTTP ${branchRes.status}）`, {
        status: branchRes.status,
        code: 'AUTH',
      })
    }
    if (branchRes.status < 200 || branchRes.status >= 300 || !branchRes.data?.commit?.sha) {
      throw new SyncBackendError(`读取 GitHub 分支失败（HTTP ${branchRes.status}）`, {
        status: branchRes.status,
        retryable: branchRes.status >= 500 || branchRes.status === 429,
      })
    }

    const headSha = branchRes.data.commit.sha
    const treeSha = branchRes.data.commit.commit?.tree?.sha ?? headSha
    const treeUrl = `${this.repoApiPrefix}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`
    const treeRes = await this.apiRequest<{
      sha?: string
      truncated?: boolean
      tree?: { path?: string; type?: string; sha?: string }[]
    }>('GET', treeUrl, undefined, signal)

    if (treeRes.status < 200 || treeRes.status >= 300 || !treeRes.data) {
      throw new SyncBackendError(`读取 GitHub 文件树失败（HTTP ${treeRes.status}）`, {
        status: treeRes.status,
        retryable: treeRes.status >= 500 || treeRes.status === 429,
      })
    }
    if (treeRes.data.truncated === true) {
      throw new SyncBackendError('GitHub 仓库文件树已被服务端截断，为防止误删已中止同步', {
        code: 'TREE_TRUNCATED',
      })
    }

    const nextMap = new Map<string, string>()
    for (const item of treeRes.data.tree ?? []) {
      if (item.type === 'blob' && item.path && item.sha) {
        nextMap.set(item.path, item.sha)
      }
    }
    this.headSha = headSha
    this.baseTreeSha = treeRes.data.sha ?? treeSha
    this.treeMap = nextMap
    this.treeLoaded = true
  }

  private async ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (this.headSha !== null) {
      return
    }
    const initUrl = `${this.repoApiPrefix}/contents/${encodeURIComponent(INIT_FILE_PATH)}`
    const initRes = await this.apiRequest<{ commit?: { sha?: string } }>(
      'PUT',
      initUrl,
      {
        message: 'Initialize chat-demo sync repository',
        content: bytesToBase64(utf8Bytes('chat-demo sync initialized\n')),
        branch: this.branch,
      },
      signal
    )
    if (initRes.status < 200 || initRes.status >= 300) {
      throw new SyncBackendError(`初始化空 GitHub 仓库失败（HTTP ${initRes.status}）`, {
        status: initRes.status,
        retryable: initRes.status >= 500 || initRes.status === 429,
      })
    }
    await this.loadTree(true, signal)
  }

  async testConnection(signal?: AbortSignal): Promise<{ detail: string }> {
    const repoRes = await this.apiRequest<{
      full_name?: string
      permissions?: { push?: boolean }
    }>('GET', this.repoApiPrefix, undefined, signal)
    if (repoRes.status === 401 || repoRes.status === 403) {
      throw new SyncBackendError(`GitHub Token 认证失败或权限不足（HTTP ${repoRes.status}）`, {
        status: repoRes.status,
        code: 'AUTH',
      })
    }
    if (repoRes.status === 404) {
      throw new SyncBackendError(`未找到仓库 ${this.owner}/${this.repo}`, {
        status: 404,
        code: 'NOT_FOUND',
      })
    }
    if (repoRes.status < 200 || repoRes.status >= 300) {
      throw new SyncBackendError(`GitHub 连接失败（HTTP ${repoRes.status}）`, {
        status: repoRes.status,
        retryable: repoRes.status >= 500 || repoRes.status === 429,
      })
    }
    if (repoRes.data?.permissions && repoRes.data.permissions.push === false) {
      throw new SyncBackendError('当前 GitHub Token 没有该仓库的写入权限', {
        status: 403,
        code: 'AUTH',
      })
    }
    await this.loadTree(true, signal)
    return { detail: `${this.owner}/${this.repo}@${this.branch}` }
  }

  async getObject(
    path: string,
    signal?: AbortSignal
  ): Promise<{ bytes: Uint8Array; etag?: string } | null> {
    const normalized = normalizeGithubPath(path)
    // 读取 sync-head.json 时强制刷新远端分支树，确保观测到最新提交
    await this.loadTree(normalized === 'sync-head.json', signal)
    const blobSha = this.treeMap.get(normalized)
    if (!blobSha) {
      return null
    }
    const blobUrl = `${this.repoApiPrefix}/git/blobs/${encodeURIComponent(blobSha)}`
    const res = await this.apiRequest<{ content?: string; encoding?: string }>(
      'GET',
      blobUrl,
      undefined,
      signal
    )
    if (res.status === 404) {
      return null
    }
    if (res.status < 200 || res.status >= 300 || !res.data || typeof res.data.content !== 'string') {
      throw new SyncBackendError(`读取 GitHub 对象失败（HTTP ${res.status}）`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      })
    }
    const bytes =
      res.data.encoding === 'base64' ? base64ToBytes(res.data.content) : utf8Bytes(res.data.content)
    return {
      bytes,
      etag: this.headSha ?? undefined,
    }
  }

  async putObject(
    path: string,
    bytes: Uint8Array,
    options?: { contentType?: string; ifMatch?: string; ifNoneMatch?: '*' },
    signal?: AbortSignal
  ): Promise<{ etag?: string }> {
    const expectedHead =
      options?.ifNoneMatch === '*' ? null : options?.ifMatch !== undefined ? options.ifMatch : undefined
    await this.commitBatch(
      {
        puts: [{ path, bytes, contentType: options?.contentType }],
        deletes: [],
        expectedHead,
      },
      signal
    )
    return { etag: this.headSha ?? undefined }
  }

  async deleteObject(path: string, signal?: AbortSignal): Promise<void> {
    await this.commitBatch({ puts: [], deletes: [path] }, signal)
  }

  async commitBatch(
    ops: {
      puts: SyncObjectPut[]
      deletes: string[]
      expectedHead?: string | null
    },
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.treeLoaded) {
      await this.loadTree(true, signal)
    }
    if (ops.expectedHead !== undefined && ops.expectedHead !== this.headSha) {
      this.invalidateCache()
      throw new SyncConflictError('GitHub 分支已被其他设备更新', 409)
    }
    if (this.headSha === null) {
      await this.ensureInitialized(signal)
    }
    if (!this.headSha || !this.baseTreeSha) {
      throw new SyncBackendError('GitHub 分支尚未就绪')
    }

    const uploadedBlobs = await runWithConcurrency(
      ops.puts,
      BLOB_UPLOAD_CONCURRENCY,
      async (item) => {
        const normalizedPath = normalizeGithubPath(item.path)
        const res = await this.apiRequest<{ sha?: string }>(
          'POST',
          `${this.repoApiPrefix}/git/blobs`,
          {
            content: bytesToBase64(item.bytes),
            encoding: 'base64',
          },
          signal
        )
        if (res.status < 200 || res.status >= 300 || !res.data?.sha) {
          throw new SyncBackendError(`上传 GitHub Blob 失败（HTTP ${res.status}）`, {
            status: res.status,
            retryable: res.status >= 500 || res.status === 429,
          })
        }
        return { path: normalizedPath, sha: res.data.sha }
      }
    )

    const putPaths = new Set(uploadedBlobs.map((b) => b.path))
    const treeEntries: { path: string; mode: '100644'; type: 'blob'; sha: string | null }[] = []

    for (const blob of uploadedBlobs) {
      treeEntries.push({ path: blob.path, mode: '100644', type: 'blob', sha: blob.sha })
    }
    for (const rawDel of ops.deletes) {
      const delPath = normalizeGithubPath(rawDel)
      if (!putPaths.has(delPath) && this.treeMap.has(delPath)) {
        treeEntries.push({ path: delPath, mode: '100644', type: 'blob', sha: null })
      }
    }

    if (treeEntries.length === 0) {
      return
    }

    const treeRes = await this.apiRequest<{ sha?: string }>(
      'POST',
      `${this.repoApiPrefix}/git/trees`,
      {
        base_tree: this.baseTreeSha,
        tree: treeEntries,
      },
      signal
    )
    if (treeRes.status < 200 || treeRes.status >= 300 || !treeRes.data?.sha) {
      throw new SyncBackendError(`创建 GitHub Tree 失败（HTTP ${treeRes.status}）`, {
        status: treeRes.status,
        retryable: treeRes.status >= 500 || treeRes.status === 429,
      })
    }

    const commitRes = await this.apiRequest<{ sha?: string }>(
      'POST',
      `${this.repoApiPrefix}/git/commits`,
      {
        message: `chat-demo sync (${new Date().toISOString()})`,
        tree: treeRes.data.sha,
        parents: [this.headSha],
      },
      signal
    )
    if (commitRes.status < 200 || commitRes.status >= 300 || !commitRes.data?.sha) {
      throw new SyncBackendError(`创建 GitHub Commit 失败（HTTP ${commitRes.status}）`, {
        status: commitRes.status,
        retryable: commitRes.status >= 500 || commitRes.status === 429,
      })
    }

    const refRes = await this.apiRequest<{ object?: { sha?: string } }>(
      'PATCH',
      `${this.repoApiPrefix}/git/refs/heads/${encodeURIComponent(this.branch)}`,
      {
        sha: commitRes.data.sha,
        force: false,
      },
      signal
    )
    if (refRes.status === 409 || refRes.status === 422) {
      this.invalidateCache()
      throw new SyncConflictError('GitHub 分支已被其他设备更新', refRes.status)
    }
    if (refRes.status < 200 || refRes.status >= 300) {
      throw new SyncBackendError(`推进 GitHub 分支引用失败（HTTP ${refRes.status}）`, {
        status: refRes.status,
        retryable: refRes.status >= 500 || refRes.status === 429,
      })
    }

    this.headSha = commitRes.data.sha
    this.baseTreeSha = treeRes.data.sha
    for (const entry of treeEntries) {
      if (entry.sha === null) {
        this.treeMap.delete(entry.path)
      } else {
        this.treeMap.set(entry.path, entry.sha)
      }
    }
  }
}
