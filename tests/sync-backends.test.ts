import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SyncBackendError, SyncConflictError } from '../src/services/sync/backends/errors.js'
import { GithubSyncBackend } from '../src/services/sync/backends/github.js'
import { buildS3ObjectUrl, S3SyncBackend, signS3Request } from '../src/services/sync/backends/s3.js'
import { WebDavSyncBackend } from '../src/services/sync/backends/webdav.js'
import { base64ToBytes, bytesToBase64, decodeUtf8, utf8Bytes } from '../src/services/sync/crypto.js'
import type { HttpTransport, SyncHttpRequest, SyncHttpResponse } from '../src/services/sync/transport.js'

const jsonResp = (status: number, body: unknown, headers: Record<string, string> = {}): SyncHttpResponse => ({
  status,
  headers,
  bytes: utf8Bytes(JSON.stringify(body)),
})

describe('sync-backends: S3', () => {
  it('builds Path-style and Virtual-hosted URLs with RFC 3986 encoding and SigV4 header', () => {
    const pathStyle = buildS3ObjectUrl(
      {
        endpoint: 'https://acct.r2.cloudflarestorage.com',
        bucket: 'my-bucket',
        prefix: 'chat-demo/',
        pathStyle: true,
      },
      "objects/id/file's (1).json"
    )
    assert.equal(
      pathStyle.url,
      'https://acct.r2.cloudflarestorage.com/my-bucket/chat-demo/objects/id/file%27s%20%281%29.json'
    )

    const virtualHosted = buildS3ObjectUrl(
      {
        endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
        bucket: 'my-bucket',
        prefix: 'chat-demo/',
        pathStyle: false,
      },
      'sync-head.json'
    )
    assert.equal(virtualHosted.host, 'my-bucket.oss-cn-hangzhou.aliyuncs.com')
    assert.equal(virtualHosted.url, 'https://my-bucket.oss-cn-hangzhou.aliyuncs.com/chat-demo/sync-head.json')

    const signed = signS3Request({
      method: 'PUT',
      host: pathStyle.host,
      canonicalUri: pathStyle.canonicalUri,
      region: 'auto',
      accessKeyId: 'AKID_TEST',
      secretAccessKey: 'SECRET_TEST',
      headers: { 'if-none-match': '*', 'content-type': 'application/json' },
      payload: utf8Bytes('{"v":2}'),
      now: new Date('2026-01-02T03:04:05.000Z'),
    })
    assert.ok(signed.Authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKID_TEST/20260102/auto/s3/aws4_request'))
    assert.ok(signed.Authorization.includes('SignedHeaders=content-type;host;if-none-match;x-amz-content-sha256;x-amz-date'))
    assert.match(signed.Authorization, /Signature=[0-9a-f]{64}$/)
  })

  it('rejects 501 conditional writes and maps 412/409 to SyncConflictError', async () => {
    let nextStatus = 501
    const transport: HttpTransport = async () => ({
      status: nextStatus,
      headers: {},
      bytes: new Uint8Array(0),
    })

    const backend = new S3SyncBackend(
      {
        preset: 'custom',
        endpoint: 'https://s3.example.com',
        bucket: 'sync',
        region: 'us-east-1',
        prefix: 'chat-demo/',
        pathStyle: true,
      },
      'ak',
      'sk',
      transport
    )

    await assert.rejects(
      () => backend.putObject('sync-head.json', utf8Bytes('{}'), { ifNoneMatch: '*' }),
      (err: unknown) => err instanceof SyncBackendError && err.code === 'CONDITIONAL_NOT_SUPPORTED'
    )

    nextStatus = 412
    await assert.rejects(
      () => backend.putObject('sync-head.json', utf8Bytes('{}'), { ifMatch: '"e1"' }),
      (err: unknown) => err instanceof SyncConflictError
    )

    nextStatus = 409
    await assert.rejects(
      () => backend.putObject('sync-head.json', utf8Bytes('{}'), { ifNoneMatch: '*' }),
      (err: unknown) => err instanceof SyncConflictError
    )
  })
})

describe('sync-backends: WebDAV', () => {
  it('encodes UTF-8 Basic Auth, creates parent dirs via MKCOL with 405 tolerance and cache, and throws 412 conflict', async () => {
    const calls: SyncHttpRequest[] = []
    let putStatus = 201

    const transport: HttpTransport = async (req) => {
      calls.push(req)
      if (req.method === 'MKCOL') {
        // 根目录已存在返回 405，子目录新建返回 201
        return {
          status: req.url.endsWith('/%E8%81%8A%E5%A4%A9/') ? 405 : 201,
          headers: {},
          bytes: new Uint8Array(0),
        }
      }
      if (req.method === 'PUT') {
        return { status: putStatus, headers: { etag: '"etag-1"' }, bytes: new Uint8Array(0) }
      }
      return { status: 404, headers: {}, bytes: new Uint8Array(0) }
    }

    const backend = new WebDavSyncBackend(
      {
        preset: 'jianguoyun',
        serverUrl: 'https://dav.jianguoyun.com/dav/',
        username: '用户@example.com',
        dir: '/聊天',
      },
      '密码#123',
      transport
    )

    await backend.putObject('objects/u1/sessions/s1.json', utf8Bytes('{"a":1}'))
    const mkcolsFirst = calls.filter((c) => c.method === 'MKCOL')
    assert.equal(mkcolsFirst.length, 4)
    assert.equal(mkcolsFirst[0].url, 'https://dav.jianguoyun.com/dav/%E8%81%8A%E5%A4%A9/')
    assert.equal(mkcolsFirst[3].url, 'https://dav.jianguoyun.com/dav/%E8%81%8A%E5%A4%A9/objects/u1/sessions/')

    const putReq = calls.find((c) => c.method === 'PUT')
    assert.ok(putReq)
    const expectedAuth = `Basic ${bytesToBase64(utf8Bytes('用户@example.com:密码#123'))}`
    assert.equal(putReq.headers?.Authorization, expectedAuth)

    // 同一目录二次写入应命中缓存，不再重复 MKCOL
    calls.length = 0
    await backend.putObject('objects/u1/sessions/s2.json', utf8Bytes('{"a":2}'))
    assert.equal(calls.filter((c) => c.method === 'MKCOL').length, 0)

    // 条件写入 412 应转为 SyncConflictError
    putStatus = 412
    await assert.rejects(
      () => backend.putObject('sync-head.json', utf8Bytes('{}'), { ifMatch: '"old"' }),
      (err: unknown) => err instanceof SyncConflictError
    )
  })

  it('retries transient HTTP 503 rate limits and surfaces friendly Jianguoyun message when exhausted', async () => {
    let attempts = 0
    const transport: HttpTransport = async () => {
      attempts += 1
      if (attempts <= 2) {
        return { status: 503, headers: {}, bytes: new Uint8Array(0) }
      }
      return { status: 200, headers: { etag: '"ok"' }, bytes: utf8Bytes('{"ok":true}') }
    }

    const backend = new WebDavSyncBackend(
      {
        preset: 'jianguoyun',
        serverUrl: 'https://dav.jianguoyun.com/dav/',
        username: 'u',
        dir: '/ChatDemo',
      },
      'p',
      transport,
      { retryDelaysMs: [5, 5, 5], minRequestIntervalMs: 0 }
    )

    const res = await backend.getObject('sync-head.json')
    assert.equal(attempts, 3)
    assert.equal(decodeUtf8(res?.bytes ?? new Uint8Array(0)), '{"ok":true}')

    const always503 = new WebDavSyncBackend(
      {
        preset: 'jianguoyun',
        serverUrl: 'https://dav.jianguoyun.com/dav/',
        username: 'u',
        dir: '/ChatDemo',
      },
      'p',
      async () => ({ status: 503, headers: {}, bytes: new Uint8Array(0) }),
      { retryDelaysMs: [5, 5, 5], minRequestIntervalMs: 0 }
    )

    await assert.rejects(
      () => always503.getObject('sync-head.json'),
      (err: unknown) => err instanceof SyncBackendError && err.message.includes('坚果云 WebDAV 触发频率限制')
    )
  })
})

describe('sync-backends: GitHub', () => {
  it('initializes empty repo, batches puts/deletes atomically with force=false, rejects truncated trees and 409 conflicts', async () => {
    const requests: SyncHttpRequest[] = []
    let branchExists = false
    let headSha = 'commit-1'
    let treeSha = 'tree-1'
    let truncated = false
    let refPatchStatus = 200
    const blobs = new Map<string, string>()
    const treeEntries = new Map<string, string>()
    let seq = 0

    const transport: HttpTransport = async (req) => {
      requests.push(req)
      const url = new URL(req.url)
      const p = url.pathname
      const body = req.body ? (JSON.parse(decodeUtf8(req.body)) as Record<string, unknown>) : null

      if (req.method === 'GET' && p === '/repos/alice/sync-repo') {
        return jsonResp(200, { full_name: 'alice/sync-repo', permissions: { push: true } })
      }
      if (req.method === 'GET' && p === '/repos/alice/sync-repo/branches/main') {
        if (!branchExists) {
          return jsonResp(404, { message: 'Branch not found' })
        }
        return jsonResp(200, { commit: { sha: headSha, commit: { tree: { sha: treeSha } } } })
      }
      if (req.method === 'PUT' && p === '/repos/alice/sync-repo/contents/.sync-init') {
        branchExists = true
        headSha = 'commit-init'
        treeSha = 'tree-init'
        treeEntries.set('.sync-init', 'blob-init')
        return jsonResp(201, { commit: { sha: headSha } })
      }
      if (req.method === 'GET' && p.startsWith('/repos/alice/sync-repo/git/trees/')) {
        return jsonResp(200, {
          sha: treeSha,
          truncated,
          tree: [...treeEntries.entries()].map(([path, sha]) => ({ path, type: 'blob', sha })),
        })
      }
      if (req.method === 'POST' && p === '/repos/alice/sync-repo/git/blobs') {
        seq += 1
        const sha = `blob-${seq}`
        blobs.set(sha, String(body?.content ?? ''))
        return jsonResp(201, { sha })
      }
      if (req.method === 'GET' && p.startsWith('/repos/alice/sync-repo/git/blobs/')) {
        const sha = p.split('/').at(-1) ?? ''
        const content = blobs.get(sha)
        if (!content) {
          return jsonResp(404, { message: 'Not found' })
        }
        return jsonResp(200, { content, encoding: 'base64' })
      }
      if (req.method === 'POST' && p === '/repos/alice/sync-repo/git/trees') {
        seq += 1
        const newTreeSha = `tree-${seq}`
        const items = (body?.tree as { path: string; sha: string | null }[]) ?? []
        for (const item of items) {
          if (item.sha === null) {
            treeEntries.delete(item.path)
          } else {
            treeEntries.set(item.path, item.sha)
          }
        }
        treeSha = newTreeSha
        return jsonResp(201, { sha: newTreeSha })
      }
      if (req.method === 'POST' && p === '/repos/alice/sync-repo/git/commits') {
        seq += 1
        return jsonResp(201, { sha: `commit-${seq}` })
      }
      if (req.method === 'PATCH' && p === '/repos/alice/sync-repo/git/refs/heads/main') {
        assert.equal(body?.force, false)
        if (refPatchStatus !== 200) {
          return jsonResp(refPatchStatus, { message: 'Update is not a fast forward' })
        }
        headSha = String(body?.sha)
        return jsonResp(200, { object: { sha: headSha } })
      }
      return jsonResp(404, { message: `Unhandled ${req.method} ${p}` })
    }

    const backend = new GithubSyncBackend({ repo: 'alice/sync-repo', branch: 'main' }, 'ghp_test', transport)

    // 空仓库首次 commitBatch 应自动初始化 .sync-init 并提交文件
    await backend.commitBatch({
      puts: [
        { path: 'objects/u1/sessions/s1.json', bytes: utf8Bytes('{"id":"s1"}') },
        { path: 'sync-head.json', bytes: utf8Bytes('{"version":2}') },
      ],
      deletes: [],
      expectedHead: null,
    })
    assert.ok(requests.some((r) => r.method === 'PUT' && r.url.endsWith('/contents/.sync-init')))
    const readHead = await backend.getObject('sync-head.json')
    assert.ok(readHead)
    assert.equal(decodeUtf8(readHead.bytes), '{"version":2}')

    // 批量更新 + 删除旧对象合成单次 commit
    await backend.commitBatch({
      puts: [{ path: 'objects/u2/sessions/s1.json', bytes: utf8Bytes('{"id":"s1","v":2}') }],
      deletes: ['objects/u1/sessions/s1.json'],
      expectedHead: readHead.etag,
    })
    assert.equal(await backend.getObject('objects/u1/sessions/s1.json'), null)
    const v2 = await backend.getObject('objects/u2/sessions/s1.json')
    assert.equal(decodeUtf8(v2?.bytes ?? new Uint8Array(0)), '{"id":"s1","v":2}')
    assert.equal(decodeUtf8(base64ToBytes(blobs.get(treeEntries.get('objects/u2/sessions/s1.json') ?? '') ?? '')), '{"id":"s1","v":2}')

    // 分支移动导致 422 冲突 -> 抛 SyncConflictError 并清空缓存
    refPatchStatus = 422
    await assert.rejects(
      () =>
        backend.commitBatch({
          puts: [{ path: 'sync-head.json', bytes: utf8Bytes('{"version":2,"next":true}') }],
          deletes: [],
        }),
      (err: unknown) => err instanceof SyncConflictError
    )

    // tree.truncated === true 必须拒绝同步防止误删
    refPatchStatus = 200
    truncated = true
    await assert.rejects(
      () => backend.getObject('sync-head.json'),
      (err: unknown) => err instanceof SyncBackendError && err.code === 'TREE_TRUNCATED'
    )
  })
})
