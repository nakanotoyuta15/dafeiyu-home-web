import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { appendBranch, getVisibleMessages } from '../src/services/chat/branches.js'
import type { StoredFile } from '../src/services/chat/db.js'
import type { AssistantMessage, Session, UserMessage } from '../src/services/chat/types.js'
import { SyncBackendError, SyncConflictError } from '../src/services/sync/backends/errors.js'
import {
  createDefaultCloudSyncConfig,
  createDefaultCloudSyncSecrets,
} from '../src/services/sync/config.js'
import { decodeUtf8, utf8Bytes } from '../src/services/sync/crypto.js'
import {
  changeCloudSyncPassphraseWithAdapter,
  disableCloudSyncE2eeWithAdapter,
  downloadRemoteAttachmentWithAdapter,
  enableCloudSyncE2eeWithAdapter,
  runSyncEngine,
  unlockCloudSyncWithAdapter,
  type SyncLocalAdapter,
} from '../src/services/sync/engine.js'
import type { SettingsDomain, SyncedSessionRecord } from '../src/services/sync/events.js'
import { SYNC_HEAD_PATH, readRemoteHead, resolveObjectKey } from '../src/services/sync/remoteState.js'
import type {
  CloudSyncConfig,
  CloudSyncSecrets,
  SyncBackend,
  SyncBackendKind,
} from '../src/services/sync/types.js'

const FAST_KDF = { m: 1024, t: 1, p: 1, dkLen: 32 }

class MemoryMockBackend implements SyncBackend {
  readonly kind: SyncBackendKind
  readonly maxFileBytes: number
  readonly objects = new Map<string, { bytes: Uint8Array; etag: string }>()
  getCalls = 0
  putCalls = 0
  private version = 0
  failNextPutPath: string | null = null

  constructor(kind: SyncBackendKind = 's3', maxFileBytes = 32 * 1024 * 1024) {
    this.kind = kind
    this.maxFileBytes = maxFileBytes
  }

  async testConnection(): Promise<{ detail: string }> {
    return { detail: `memory://${this.kind}` }
  }

  async getObject(path: string): Promise<{ bytes: Uint8Array; etag?: string } | null> {
    this.getCalls += 1
    const entry = this.objects.get(path)
    if (!entry) {
      return null
    }
    return { bytes: new Uint8Array(entry.bytes), etag: entry.etag }
  }

  async putObject(
    path: string,
    bytes: Uint8Array,
    options?: { contentType?: string; ifMatch?: string; ifNoneMatch?: '*' }
  ): Promise<{ etag?: string }> {
    this.putCalls += 1
    if (this.failNextPutPath === path) {
      this.failNextPutPath = null
      throw new SyncBackendError(`Injected write failure on ${path}`, { status: 500, retryable: true })
    }
    const existing = this.objects.get(path)
    if (options?.ifNoneMatch === '*' && existing) {
      throw new SyncConflictError('Already exists', 412)
    }
    if (options?.ifMatch && (!existing || existing.etag !== options.ifMatch)) {
      throw new SyncConflictError('ETag mismatch', 412)
    }
    this.version += 1
    const etag = `"v${this.version}"`
    this.objects.set(path, { bytes: new Uint8Array(bytes), etag })
    return { etag }
  }

  async deleteObject(path: string): Promise<void> {
    this.objects.delete(path)
  }
}

class DeviceHarness {
  config: CloudSyncConfig
  secrets: CloudSyncSecrets
  sessions = new Map<string, Session>()
  files = new Map<string, Blob>()
  tombstones: Record<string, number> = {}
  syncedHashes: Record<string, string> = {}
  syncedRecords: Record<string, SyncedSessionRecord> = {}
  loadSessionCalls = 0
  streamingIds = new Set<string>()
  activeId: string | null = null
  settingsState = {
    apiKey: null as string | null,
    locale: 'zh-CN' as 'zh-CN' | 'en-US',
    themePreference: 'system' as 'light' | 'dark' | 'system',
    location: null,
    ttsVoice: 'stella' as 'stella' | 'tide',
    thinking: false,
    search: false,
  }
  domainTimestamps: Partial<Record<SettingsDomain, number>> = {}
  credentialTimestamps: Record<string, number> = {}
  readyFileEvents: string[] = []

  readonly adapter: SyncLocalAdapter

  constructor(deviceId: string) {
    this.config = { ...createDefaultCloudSyncConfig(), enabled: true, deviceId }
    this.secrets = createDefaultCloudSyncSecrets()

    this.adapter = {
      getConfig: () => this.config,
      updateConfig: (patch) => {
        this.config = { ...this.config, ...patch }
        return this.config
      },
      getSecrets: () => this.secrets,
      updateSecrets: (patch) => {
        this.secrets = { ...this.secrets, ...patch }
        return this.secrets
      },
      setRuntimeState: () => {},
      listSessionSummaries: async () =>
        [...this.sessions.values()].map(({ id, title, createdAt, updatedAt }) => ({
          id,
          title,
          createdAt,
          updatedAt,
        })),
      loadSession: async (id) => {
        this.loadSessionCalls += 1
        const s = this.sessions.get(id)
        return s ? structuredClone(s) : undefined
      },
      applyRemoteSessionSync: async ({ upsertedSessions, deletedSessionIds }) => {
        for (const s of upsertedSessions) {
          this.sessions.set(s.id, structuredClone(s))
        }
        for (const id of deletedSessionIds) {
          this.sessions.delete(id)
        }
      },
      getStreamingSessionIds: () => new Set(this.streamingIds),
      getActiveSessionId: () => this.activeId,
      existingFileIds: async (ids) => new Set(ids.filter((id) => this.files.has(id))),
      loadFile: async (id) => this.files.get(id),
      saveFiles: async (files: StoredFile[]) => {
        for (const f of files) {
          this.files.set(f.id, f.blob)
        }
      },
      loadTombstones: () => ({ ...this.tombstones }),
      saveTombstones: (t) => {
        this.tombstones = { ...t }
      },
      loadSyncedHashes: () => ({ ...this.syncedHashes }),
      saveSyncedHashes: (h) => {
        this.syncedHashes = { ...h }
      },
      loadSyncedRecords: () => ({ ...this.syncedRecords }),
      saveSyncedRecords: (r) => {
        this.syncedRecords = { ...r }
      },
      settings: {
        getSettings: () => ({ ...this.settingsState }),
        applySettings: (patch) => {
          this.settingsState = { ...this.settingsState, ...patch }
        },
        applyApiKey: (apiKey) => {
          this.settingsState.apiKey = apiKey
        },
        getDomainTimestamps: () => ({ ...this.domainTimestamps }),
        setDomainTimestamps: (ts) => {
          this.domainTimestamps = { ...ts }
        },
        getCredentialTimestamps: () => ({ ...this.credentialTimestamps }),
        setCredentialTimestamps: (ts) => {
          this.credentialTimestamps = { ...ts }
        },
      },
      onFileReady: (fid) => {
        this.readyFileEvents.push(fid)
      },
    }
  }

  setApiKey(key: string | null, ts = Date.now()) {
    this.settingsState.apiKey = key
    this.credentialTimestamps['apiKey'] = ts
  }

  setTheme(theme: 'light' | 'dark' | 'system', ts = Date.now()) {
    this.settingsState.themePreference = theme
    this.domainTimestamps.themePreference = ts
  }

  deleteLocalSession(id: string, deletedAt = Date.now()) {
    this.sessions.delete(id)
    this.tombstones[id] = deletedAt
  }
}

const makeUser = (id: string, content: string, createdAt: number, fileId?: string): UserMessage => ({
  id,
  role: 'user',
  content,
  createdAt,
  files: fileId
    ? [{ id: fileId, serverId: 'srv-temp', name: 'note.txt', size: 11, isImage: false, mimeType: 'text/plain' }]
    : [],
})

const makeAssistant = (id: string, text: string, createdAt: number): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt,
  model: 'deepseek-flash',
  prefix: true,
  status: 'done',
  blocks: [{ type: 'text', text }],
})

const createSessionWithTurn = (
  id: string,
  title: string,
  baseTs: number,
  userText: string,
  assistantText: string,
  fileId?: string
): Session => {
  const empty: Session = {
    id,
    title,
    createdAt: baseTs,
    updatedAt: baseTs + 100,
    messages: [],
    rootMessageId: null,
  }
  return appendBranch(empty, null, [
    makeUser(`${id}-u1`, userText, baseTs, fileId),
    makeAssistant(`${id}-a1`, assistantText, baseTs + 50),
  ])
}

describe('sync-engine & security', () => {
  it('blocks malicious manifest objectKeys (path traversal, sync-head overwrite, cross-namespace)', async () => {
    assert.throws(
      () => resolveObjectKey('sync-head.json', 'sessions/s1.json'),
      (e: unknown) => e instanceof SyncBackendError && e.code === 'INVALID_OBJECT_KEY'
    )
    assert.throws(
      () => resolveObjectKey('../outside.json', 'sessions/s1.json'),
      (e: unknown) => e instanceof SyncBackendError && e.code === 'INVALID_OBJECT_KEY'
    )
    assert.throws(
      () =>
        resolveObjectKey(
          'objects/11111111-1111-4111-8111-111111111111/files/x.enc',
          'sessions/s1.enc'
        ),
      (e: unknown) => e instanceof SyncBackendError && e.code === 'INVALID_OBJECT_KEY'
    )

    const backend = new MemoryMockBackend()
    const badManifest = {
      version: 1,
      deviceId: 'evil',
      updatedAt: Date.now(),
      sessions: {
        s1: {
          updatedAt: 100,
          contentHash: 'abc',
          fileIds: [],
          objectKey: 'sync-head.json',
        },
      },
      sessionTombstones: {},
      files: {},
    }
    await backend.putObject(
      SYNC_HEAD_PATH,
      utf8Bytes(JSON.stringify({ version: 2, vaultKey: null, manifest: JSON.stringify(badManifest) }))
    )

    await assert.rejects(
      () => readRemoteHead(backend),
      (e: unknown) => e instanceof SyncBackendError && e.code === 'INVALID_OBJECT_KEY'
    )
  })

  it('syncs multi-turn chats, attachments, settings, and API Key across two devices under E2EE', async () => {
    const backend = new MemoryMockBackend()
    const devA = new DeviceHarness('device-A')
    const devB = new DeviceHarness('device-B')

    let s1 = createSessionWithTurn('s1', '旅行计划', 1000, '帮我规划行程', '好的，第 1 天...', 'f1')
    s1 = appendBranch(s1, 's1-a1', [
      makeUser('s1-u2', '第二天呢？', 2000),
      makeAssistant('s1-a2', '第 2 天去博物馆。', 2050),
    ])
    s1 = {
      ...appendBranch(s1, 's1-a2', [
        makeUser('s1-u3', '总结一下', 3000),
        makeAssistant('s1-a3', '两天行程已汇总。', 3050),
      ]),
      updatedAt: 3100,
    }
    devA.sessions.set('s1', s1)
    devA.files.set('f1', new Blob(['hello world'], { type: 'text/plain' }))
    devA.setApiKey('sk-secret-from-device-a', 4000)
    devA.setTheme('dark', 4000)

    await enableCloudSyncE2eeWithAdapter({
      passphrase: 'StrongPassword#2026',
      backend,
      adapter: devA.adapter,
      kdfParams: FAST_KDF,
    })

    const resA = await runSyncEngine({ backend, adapter: devA.adapter })
    assert.equal(resA.status, 'ok')
    assert.equal(resA.summary.pushedSessions, 1)
    assert.equal(resA.summary.uploadedFiles, 1)

    // 验证云端无明文 API Key 泄露
    for (const [key, obj] of backend.objects.entries()) {
      const raw = Buffer.from(obj.bytes).toString('utf8')
      assert.ok(!raw.includes('sk-secret-from-device-a'), `Plaintext API key leaked in ${key}`)
    }

    // 设备 B 首次同步应检测到锁态 needs_unlock
    const lockedRes = await runSyncEngine({ backend, adapter: devB.adapter })
    assert.equal(lockedRes.status, 'needs_unlock')

    // 设备 B 输入口令解锁并同步
    const unlockRes = await unlockCloudSyncWithAdapter({
      passphrase: 'StrongPassword#2026',
      backend,
      adapter: devB.adapter,
    })
    assert.equal(unlockRes.status, 'ok')
    assert.equal(devB.sessions.get('s1')?.messages.length, 6)
    assert.equal(devB.settingsState.apiKey, 'sk-secret-from-device-a')
    assert.equal(devB.settingsState.themePreference, 'dark')
    const pulledBlob = devB.files.get('f1')
    assert.ok(pulledBlob)
    assert.equal(await pulledBlob.text(), 'hello world')

    // 改密后原加密对象无需重传即可被新口令解锁
    const objectCountBeforeRewrap = backend.objects.size
    await changeCloudSyncPassphraseWithAdapter({
      oldPassphrase: 'StrongPassword#2026',
      newPassphrase: 'RotatedPass#2026',
      backend,
      adapter: devA.adapter,
      kdfParams: FAST_KDF,
    })
    assert.equal(backend.objects.size, objectCountBeforeRewrap)
    const devC = new DeviceHarness('device-C')
    const unlockC = await unlockCloudSyncWithAdapter({
      passphrase: 'RotatedPass#2026',
      backend,
      adapter: devC.adapter,
    })
    assert.equal(unlockC.status, 'ok')
    assert.equal(devC.sessions.get('s1')?.messages.length, 6)
  })

  it('losslessly merges concurrent offline conversation branches from two devices', async () => {
    const backend = new MemoryMockBackend()
    const devA = new DeviceHarness('dev-A')
    const devB = new DeviceHarness('dev-B')

    const base = createSessionWithTurn('s-branch', '讨论', 1000, '起点问题', '起点回答')
    devA.sessions.set('s-branch', base)
    assert.equal((await runSyncEngine({ backend, adapter: devA.adapter })).status, 'ok')
    assert.equal((await runSyncEngine({ backend, adapter: devB.adapter })).status, 'ok')

    // 离线状态下，设备 A 和设备 B 在同一个起点回答后各自续聊不同问题
    const aSession = devA.sessions.get('s-branch')
    const bSession = devB.sessions.get('s-branch')
    assert.ok(aSession && bSession)

    devA.sessions.set('s-branch', {
      ...appendBranch(aSession, 's-branch-a1', [
        makeUser('u-from-a', '来自设备 A 的追问', 2000),
        makeAssistant('a-from-a', '设备 A 得到的回答', 2050),
      ]),
      updatedAt: 2100,
    })
    devB.sessions.set('s-branch', {
      ...appendBranch(bSession, 's-branch-a1', [
        makeUser('u-from-b', '来自设备 B 的追问', 2200),
        makeAssistant('a-from-b', '设备 B 得到的回答', 2250),
      ]),
      updatedAt: 2300,
    })

    // A 先同步，B 再同步合并，A 再同步拉取
    assert.equal((await runSyncEngine({ backend, adapter: devA.adapter })).status, 'ok')
    assert.equal((await runSyncEngine({ backend, adapter: devB.adapter })).status, 'ok')
    assert.equal((await runSyncEngine({ backend, adapter: devA.adapter })).status, 'ok')

    const mergedA = devA.sessions.get('s-branch')
    const mergedB = devB.sessions.get('s-branch')
    assert.ok(mergedA && mergedB)
    const textsA = mergedA.messages.map((m) => (m.role === 'user' ? m.content : m.blocks[0]?.type === 'text' ? m.blocks[0].text : ''))
    assert.ok(textsA.includes('来自设备 A 的追问'))
    assert.ok(textsA.includes('来自设备 B 的追问'))
    assert.ok(textsA.includes('设备 A 得到的回答'))
    assert.ok(textsA.includes('设备 B 得到的回答'))
    // 两条追问作为同一父节点 s-branch-a1 下的兄弟分支并存
    const branchSiblings = mergedA.messages.filter((m) => m.parentId === 's-branch-a1')
    assert.equal(branchSiblings.length, 2)
    assert.ok(getVisibleMessages(mergedA).length === 4)
    assert.equal(mergedB.messages.length, mergedA.messages.length)
  })

  it('propagates tombstones and resurrects sessions continued after deletion timestamp', async () => {
    const backend = new MemoryMockBackend()
    const devA = new DeviceHarness('dev-A')
    const devB = new DeviceHarness('dev-B')

    const baseTs = Date.now() - 60_000
    devA.sessions.set('s-del', createSessionWithTurn('s-del', '待删对话', baseTs, 'hi', 'hello'))
    devA.sessions.set('s-revive', createSessionWithTurn('s-revive', '复活对话', baseTs, 'hi', 'hello'))
    await runSyncEngine({ backend, adapter: devA.adapter })
    await runSyncEngine({ backend, adapter: devB.adapter })

    // A 在删除时间点删除两个对话并同步
    const deleteTs = baseTs + 5_000
    devA.deleteLocalSession('s-del', deleteTs)
    devA.deleteLocalSession('s-revive', deleteTs)
    await runSyncEngine({ backend, adapter: devA.adapter })

    // B 未修改 s-del，但在晚于删除时间点对 s-revive 续聊了一条消息
    const reviveBase = devB.sessions.get('s-revive')
    assert.ok(reviveBase)
    const reviveTs = deleteTs + 5_000
    devB.sessions.set('s-revive', {
      ...appendBranch(reviveBase, 's-revive-a1', [
        makeUser('u-revive', '我在删除后又继续聊了', reviveTs),
        makeAssistant('a-revive', '收到，继续！', reviveTs + 50),
      ]),
      updatedAt: reviveTs + 100,
    })

    // B 同步 -> s-del 应被删除，s-revive 应胜出复活并推回云端
    await runSyncEngine({ backend, adapter: devB.adapter })
    assert.equal(devB.sessions.has('s-del'), false)
    assert.equal(devB.sessions.has('s-revive'), true)

    // A 再次同步 -> s-revive 在设备 A 上自动复活！
    await runSyncEngine({ backend, adapter: devA.adapter })
    assert.equal(devA.sessions.has('s-del'), false)
    assert.equal(devA.sessions.has('s-revive'), true)
    assert.equal(devA.sessions.get('s-revive')?.messages.length, 4)
  })

  it('skips streaming sessions and defers local hydration when user edits concurrently during sync', async () => {
    const backend = new MemoryMockBackend()
    const devA = new DeviceHarness('dev-A')
    const devB = new DeviceHarness('dev-B')

    devA.sessions.set('s-stream', createSessionWithTurn('s-stream', '流式对话', 1000, 'q', 'a'))
    devA.streamingIds.add('s-stream')
    const streamRes = await runSyncEngine({ backend, adapter: devA.adapter })
    assert.equal(streamRes.status, 'ok')
    assert.equal(streamRes.summary.pushedSessions, 0)

    // 准备一个远端更新的会话 s-race
    devA.streamingIds.clear()
    devA.sessions.set('s-race', createSessionWithTurn('s-race', '竞态对话', 1000, 'q1', 'a1'))
    await runSyncEngine({ backend, adapter: devA.adapter })
    await runSyncEngine({ backend, adapter: devB.adapter })

    // A 推进远端版本
    const aRace = devA.sessions.get('s-race')
    assert.ok(aRace)
    devA.sessions.set('s-race', {
      ...appendBranch(aRace, 's-race-a1', [makeUser('u-a2', 'A新消息', 2000), makeAssistant('a-a2', 'A回答', 2050)]),
      updatedAt: 2100,
    })
    await runSyncEngine({ backend, adapter: devA.adapter })

    // B 同步拉取期间，模拟用户在写回前一刻刚刚发送了本地新消息
    const raceRes = await runSyncEngine({
      backend,
      adapter: devB.adapter,
      beforeHydrateHook: () => {
        const latestB = devB.sessions.get('s-race')
        if (latestB) {
          devB.sessions.set('s-race', {
            ...appendBranch(latestB, 's-race-a1', [
              makeUser('u-b-live', '同步期间刚发的新消息', 3000),
            ]),
            updatedAt: 3000,
          })
        }
      },
    })
    assert.equal(raceRes.status, 'ok')
    assert.equal(raceRes.summary.deferredSessions, 1)
    // 用户刚刚发的消息绝对没有被覆盖丢失
    assert.ok(devB.sessions.get('s-race')?.messages.some((m) => m.id === 'u-b-live'))

    // 下一轮同步自动把双端分支无损合并
    const nextRes = await runSyncEngine({ backend, adapter: devB.adapter })
    assert.equal(nextRes.status, 'ok')
    assert.ok(devB.sessions.get('s-race')?.messages.some((m) => m.id === 'u-b-live'))
    assert.ok(devB.sessions.get('s-race')?.messages.some((m) => m.id === 'u-a2'))
  })

  it('never uploads API Key or secrets.enc in plaintext mode', async () => {
    const backend = new MemoryMockBackend()
    const devA = new DeviceHarness('dev-A')
    devA.setApiKey('sk-must-never-leak-plaintext', 1000)
    devA.setTheme('light', 1000)

    const res = await runSyncEngine({ backend, adapter: devA.adapter })
    assert.equal(res.status, 'ok')

    for (const [path, obj] of backend.objects.entries()) {
      assert.ok(!path.includes('secrets.enc'), `secrets.enc must not exist in plaintext mode: ${path}`)
      const content = decodeUtf8(obj.bytes)
      assert.ok(!content.includes('sk-must-never-leak-plaintext'), `API Key leaked in ${path}`)
    }
    const head = await readRemoteHead(backend)
    assert.equal(head.exists && !head.locked && head.manifest.settings?.hasSecrets, false)
  })

  it('skips oversized attachments, rejects corrupted downloads, and supports on-demand lazy attachment fetch', async () => {
    // 设小上限 100 字节模拟超限跳过（避免在测试里分配 33MB 内存）
    const backend = new MemoryMockBackend('github', 100)
    const devA = new DeviceHarness('dev-A')
    const devB = new DeviceHarness('dev-B')

    // 创建 7 个会话测试「仅预下载最近 5 个 + 老会话按需懒加载」
    for (let i = 1; i <= 7; i += 1) {
      const fid = `file-${i}`
      devA.sessions.set(`s-${i}`, createSessionWithTurn(`s-${i}`, `会话 ${i}`, i * 1000, `q${i}`, `a${i}`, fid))
      devA.files.set(fid, new Blob([`payload-${i}`], { type: 'text/plain' }))
    }
    // 给会话 7 再挂一个超限附件
    const s7 = devA.sessions.get('s-7')
    assert.ok(s7 && s7.messages[0].role === 'user')
    s7.messages[0].files.push({
      id: 'file-big',
      serverId: null,
      name: 'huge.bin',
      size: 200,
      isImage: false,
      mimeType: 'application/octet-stream',
    })
    devA.files.set('file-big', new Blob([new Uint8Array(200)], { type: 'application/octet-stream' }))

    const resA = await runSyncEngine({ backend, adapter: devA.adapter })
    assert.equal(resA.status, 'ok')
    assert.equal(resA.summary.oversizedFiles, 1)
    assert.equal(resA.summary.uploadedFiles, 7)

    // 设备 B 同步：最近 5 个（s-3..s-7）附件被预下载，老会话 s-1 的 file-1 不预下载
    const resB = await runSyncEngine({ backend, adapter: devB.adapter })
    assert.equal(resB.status, 'ok')
    assert.equal(devB.files.has('file-7'), true)
    assert.equal(devB.files.has('file-1'), false)

    // 按需懒加载 file-1 成功
    const okLazy = await downloadRemoteAttachmentWithAdapter({
      fileId: 'file-1',
      backend,
      adapter: devB.adapter,
    })
    assert.equal(okLazy, true)
    assert.equal(await devB.files.get('file-1')?.text(), 'payload-1')

    // 篡改云端 file-2 的字节 -> 下载校验必须失败并拒绝落盘
    const head = await readRemoteHead(backend)
    assert.ok(head.exists && !head.locked)
    const file2Key = head.manifest.files['file-2']?.objectKey
    assert.ok(file2Key)
    const stored = backend.objects.get(file2Key)
    assert.ok(stored)
    stored.bytes[0] ^= 0xff

    await assert.rejects(
      () =>
        downloadRemoteAttachmentWithAdapter({
          fileId: 'file-2',
          backend,
          adapter: devB.adapter,
        }),
      (e: unknown) => e instanceof SyncBackendError && e.code === 'CORRUPTED_FILE'
    )
    assert.equal(devB.files.has('file-2'), false)
  })

  it('migrates plaintext <-> E2EE atomically, rolls back on failure, and purges secrets.enc on disable', async () => {
    const backend = new MemoryMockBackend()
    const devA = new DeviceHarness('dev-A')
    devA.sessions.set('s1', createSessionWithTurn('s1', '迁移测试', 1000, 'hello', 'world'))
    devA.setApiKey('sk-top-secret', 2000)

    // 1. 先明文同步
    assert.equal((await runSyncEngine({ backend, adapter: devA.adapter })).status, 'ok')
    const plaintextKeysBefore = [...backend.objects.keys()].filter((k) => k !== SYNC_HEAD_PATH)
    assert.ok(plaintextKeysBefore.length >= 1)

    // 2. 在线开启 E2EE -> 旧明文对象全部被回收替换为密文，随后同步写入 secrets.enc
    await enableCloudSyncE2eeWithAdapter({
      passphrase: 'MigratePass#2026',
      backend,
      adapter: devA.adapter,
      kdfParams: FAST_KDF,
    })
    for (const oldKey of plaintextKeysBefore) {
      assert.equal(backend.objects.has(oldKey), false, `Old plaintext object not retired: ${oldKey}`)
    }
    assert.equal((await runSyncEngine({ backend, adapter: devA.adapter })).status, 'ok')
    const encryptedKeysSnapshot = new Set(backend.objects.keys())
    assert.ok([...encryptedKeysSnapshot].some((k) => k.endsWith('/secrets.enc')))

    // 3. 模拟关闭 E2EE 时写入新 sync-head.json 失败 -> 必须回滚清理暂存明文对象，原密文完好无损
    backend.failNextPutPath = SYNC_HEAD_PATH
    await assert.rejects(() =>
      disableCloudSyncE2eeWithAdapter({ backend, adapter: devA.adapter })
    )
    assert.deepEqual(new Set(backend.objects.keys()), encryptedKeysSnapshot)
    assert.equal(devA.config.e2eeEnabled, true)

    // 4. 正常关闭 E2EE -> 解密迁移成功，secrets.enc 被彻底清除，云端不含 API Key
    await disableCloudSyncE2eeWithAdapter({ backend, adapter: devA.adapter })
    assert.equal(devA.config.e2eeEnabled, false)
    assert.equal(devA.secrets.vaultDekBase64, null)
    for (const [k, obj] of backend.objects.entries()) {
      assert.ok(!k.includes('secrets.enc'), `secrets.enc must be purged after disabling E2EE: ${k}`)
      assert.ok(!Buffer.from(obj.bytes).toString('utf8').includes('sk-top-secret'))
    }
    const finalHead = await readRemoteHead(backend)
    assert.ok(finalHead.exists && !finalHead.locked && finalHead.vaultKey === null)
    assert.ok(finalHead.manifest.sessions['s1'])
  })

  it('chunks large initial syncs with checkpoints and skips unchanged sessions in O(1) with 0 disk reads & 0 writes', async () => {
    const backend = new MemoryMockBackend()
    const devA = new DeviceHarness('dev-A')
    const baseTs = Date.now() - 100_000

    // 创建 25 个历史会话，验证按最新优先分 3 批（10 + 10 + 5）提交检查点
    for (let i = 1; i <= 25; i += 1) {
      devA.sessions.set(
        `s-${i}`,
        createSessionWithTurn(`s-${i}`, `会话 ${i}`, baseTs + i * 1000, `q${i}`, `a${i}`)
      )
    }

    const r1 = await runSyncEngine({ backend, adapter: devA.adapter })
    assert.equal(r1.status, 'ok')
    assert.equal(r1.summary.pushedSessions, 10)
    assert.equal(r1.summary.hasMoreChanges, true)

    const r2 = await runSyncEngine({ backend, adapter: devA.adapter })
    assert.equal(r2.status, 'ok')
    assert.equal(r2.summary.pushedSessions, 10)
    assert.equal(r2.summary.hasMoreChanges, true)

    const r3 = await runSyncEngine({ backend, adapter: devA.adapter })
    assert.equal(r3.status, 'ok')
    assert.equal(r3.summary.pushedSessions, 5)
    assert.equal(r3.summary.hasMoreChanges, false)

    // 全部同步完毕后的空同步：必须 0 次 loadSession 读盘、0 次 putObject 写入、仅 1 次 getObject(sync-head.json)
    devA.loadSessionCalls = 0
    backend.getCalls = 0
    backend.putCalls = 0

    const idleRes = await runSyncEngine({ backend, adapter: devA.adapter })
    assert.equal(idleRes.status, 'ok')
    assert.equal(idleRes.summary.pushedSessions, 0)
    assert.equal(idleRes.summary.pulledSessions, 0)
    assert.equal(devA.loadSessionCalls, 0)
    assert.equal(backend.putCalls, 0)
    assert.equal(backend.getCalls, 1)
  })
})
