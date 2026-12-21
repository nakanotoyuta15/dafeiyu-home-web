import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergeSessions } from '../src/services/chat/history/mergeSessions.js'
import { bytesToBase64 } from '../src/services/sync/crypto.js'
import type { Message, Session } from '../src/services/chat/types.js'

const buildDeepChain = (
  count: number,
  prefix: string,
  extraTail?: string,
  contentPrefix = ''
): Session => {
  const messages: Message[] = []
  let prevId: string | null = null
  for (let i = 0; i < count; i += 1) {
    const id = `${prefix}-${i}`
    const nextId = i + 1 < count ? `${prefix}-${i + 1}` : undefined
    if (i % 2 === 0) {
      messages.push({
        id,
        role: 'user',
        content: `${contentPrefix}u-${i}`,
        files: [],
        createdAt: 1000 + i,
        parentId: prevId,
        ...(nextId ? { selectedChildId: nextId } : {}),
      })
    } else {
      messages.push({
        id,
        role: 'assistant',
        model: 'deepseek-chat',
        prefix: false,
        status: 'done',
        blocks: [{ type: 'text', text: `${contentPrefix}a-${i}` }],
        createdAt: 1000 + i,
        parentId: prevId,
        ...(nextId ? { selectedChildId: nextId } : {}),
      })
    }
    prevId = id
  }
  if (extraTail) {
    const tailId = `${prefix}-tail`
    const last = messages.at(-1)
    if (last) {
      last.selectedChildId = tailId
    }
    messages.push({
      id: tailId,
      role: 'user',
      content: extraTail,
      files: [],
      createdAt: 1000 + count,
      parentId: prevId,
    })
  }
  return {
    id: 'deep-session',
    title: '超长对话测试',
    createdAt: 1000,
    updatedAt: 1000 + count,
    rootMessageId: messages[0]?.id ?? null,
    messages,
  }
}

test('mergeSessions handles 12000-message deep chain without stack overflow', () => {
  const local = buildDeepChain(12_000, 'm')
  const remote = buildDeepChain(12_000, 'm', 'remote-only-tail')
  const merged = mergeSessions(local, remote)
  assert.equal(merged.messages.length, 12_001)
  assert.equal(merged.rootMessageId, 'm-0')
  assert.equal(merged.messages.at(-1)?.id, 'm-tail')
})

test('mergeSessions handles completely disjoint 5000-message subtrees (cloneSubtree path)', () => {
  const local = buildDeepChain(5_000, 'local', undefined, 'L-')
  const remote = buildDeepChain(5_000, 'remote', undefined, 'R-')
  const merged = mergeSessions(local, remote)
  assert.equal(merged.messages.length, 10_000)
})

test('bytesToBase64 pure-JS path matches Buffer for large payloads without spread', () => {
  const sizes = [0, 1, 2, 3, 4, 100, 100_003]
  const origBuffer = globalThis.Buffer
  for (const size of sizes) {
    const sample = new Uint8Array(size)
    for (let i = 0; i < size; i += 1) {
      sample[i] = (i * 37 + 13) & 0xff
    }
    const expected = origBuffer.from(sample).toString('base64')
    try {
      ;(globalThis as unknown as { Buffer: undefined }).Buffer = undefined
      const actual = bytesToBase64(sample)
      assert.equal(actual, expected)
    } finally {
      globalThis.Buffer = origBuffer
    }
  }
})
