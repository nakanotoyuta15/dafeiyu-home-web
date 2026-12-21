import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { appendBranch, getVisibleMessages } from '../src/services/chat/branches.js'
import {
  buildContextSnippet,
  matchSessionByKeyword,
  searchSessionsByKeyword,
  selectPathToMessage,
  splitHighlightSegments,
} from '../src/services/chat/searchChats.js'
import type { AssistantMessage, Session, UserMessage } from '../src/services/chat/types.js'

const makeUser = (id: string, content: string, createdAt: number): UserMessage => ({
  id,
  role: 'user',
  content,
  files: [],
  createdAt,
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

describe('chat keyword search (3-step flow)', () => {
  it('matches sessions by title or message content (case-insensitive) and pairs Q&A turns', async () => {
    let s1: Session = {
      id: 's1',
      title: '周末旅行攻略',
      createdAt: 1000,
      updatedAt: 2000,
      messages: [],
      rootMessageId: null,
    }
    s1 = appendBranch(s1, null, [
      makeUser('u1', '推荐一个看海的周末去处', 1000),
      makeAssistant('a1', '可以考虑去青岛，那里有很棒的海岸线和啤酒。', 1050),
    ])
    s1 = appendBranch(s1, 'a1', [
      makeUser('u2', '青岛住宿选哪里？', 2000),
      makeAssistant('a2', '建议住在五四广场或者栈桥附近。', 2050),
    ])

    let s2: Session = {
      id: 's2',
      title: '青岛天气',
      createdAt: 3000,
      updatedAt: 3000,
      messages: [],
      rootMessageId: null,
    }
    s2 = appendBranch(s2, null, [
      makeUser('u3', '明天晴天吗？', 3000),
      makeAssistant('a3', '晴转多云，适合出行。', 3050),
    ])

    const hits = await searchSessionsByKeyword({
      query: '青岛',
      summaries: [
        { id: 's1', title: s1.title, createdAt: s1.createdAt, updatedAt: s1.updatedAt },
        { id: 's2', title: s2.title, createdAt: s2.createdAt, updatedAt: s2.updatedAt },
      ],
      sessionCache: { s1 },
      loadSession: async (id) => (id === 's2' ? s2 : undefined),
    })

    // s2 标题命中优先排第一，s1 有 2 组匹配的一问一答
    assert.equal(hits.length, 2)
    assert.equal(hits[0].sessionId, 's2')
    assert.equal(hits[0].titleMatched, true)
    assert.equal(hits[0].pairs.length, 0)

    assert.equal(hits[1].sessionId, 's1')
    assert.equal(hits[1].pairs.length, 2)
    assert.equal(hits[1].pairs[0].userMessage?.id, 'u2')
    assert.equal(hits[1].pairs[0].assistantMessage?.id, 'a2')
    assert.equal(hits[1].pairs[1].userMessage?.id, 'u1')
    assert.equal(hits[1].pairs[1].assistantMessage?.id, 'a1')
  })

  it('finds matches on inactive alternate branches and switches path via selectPathToMessage', () => {
    let s: Session = {
      id: 'sb',
      title: '分支测试',
      createdAt: 1000,
      updatedAt: 3000,
      messages: [],
      rootMessageId: null,
    }
    s = appendBranch(s, null, [
      makeUser('u1', '帮我写一段简介', 1000),
      makeAssistant('a1-old', '这是一个包含独角兽关键字的旧版回答。', 1050),
    ])
    // 重新生成新版回答，切换选中分支到 a1-new
    s = appendBranch(s, 'u1', [
      makeAssistant('a1-new', '这是一个新版回答，不包含那个词。', 2000),
    ])

    const hit = matchSessionByKeyword(s, '独角兽')
    assert.ok(hit)
    assert.equal(hit.pairs.length, 1)
    assert.equal(hit.pairs[0].targetMessageId, 'a1-old')
    assert.equal(hit.pairs[0].userMessage?.id, 'u1')

    // 当前可见路径不含 a1-old
    assert.equal(
      getVisibleMessages(s).some((m) => m.id === 'a1-old'),
      false
    )
    // 调用 selectPathToMessage 后，可见路径应自动切换到包含 a1-old 的分支
    const switched = selectPathToMessage(s, 'a1-old')
    assert.equal(
      getVisibleMessages(switched).some((m) => m.id === 'a1-old'),
      true
    )
  })

  it('builds context snippets around match and splits highlight segments safely', () => {
    const longText = `${'前面有很多无关文字。'.repeat(20)}核心关键词是琥珀色高亮。${'后面也有很多无关文字。'.repeat(20)}`
    const snippet = buildContextSnippet(longText, '琥珀色', 60)
    assert.ok(snippet.includes('琥珀色'))
    assert.ok(snippet.startsWith('…'))
    assert.ok(snippet.endsWith('…'))

    const segments = splitHighlightSegments('Hello DeepSeek and deepseek!', 'deepseek')
    assert.deepEqual(
      segments.filter((s) => s.highlighted).map((s) => s.text),
      ['DeepSeek', 'deepseek']
    )
  })
})
