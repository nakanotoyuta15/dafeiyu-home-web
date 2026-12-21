import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildUniqueAssetFilename } from '../src/services/chat/exportMarkdownBundle.js'
import {
  buildShareHtml,
  computeRangeSelectionIds,
  extractSelectedMessages,
  formatShareMarkdown,
  formatShareText,
  sanitizeExportFilename,
} from '../src/services/chat/exportShare.js'
import type { Message } from '../src/services/chat/types.js'

const sampleMessages: Message[] = [
  {
    id: 'm1',
    role: 'user',
    content: '你好，帮我总结一下 <script>alert(1)</script>',
    files: [{ id: 'f1', serverId: null, name: '笔记.md', size: 120, isImage: false, mimeType: 'text/markdown' }],
    createdAt: 1000,
  },
  {
    id: 'm2',
    role: 'assistant',
    createdAt: 2000,
    model: 'deepseek-chat',
    prefix: false,
    status: 'done',
    blocks: [
      { type: 'thinking', thinking: '先分析用户的需求' },
      { type: 'text', text: '好的，这是总结内容。' },
    ],
  },
  {
    id: 'm3',
    role: 'user',
    content: '继续说说第二点',
    files: [],
    createdAt: 3000,
  },
  {
    id: 'm4',
    role: 'assistant',
    createdAt: 4000,
    model: 'deepseek-chat',
    prefix: false,
    status: 'done',
    blocks: [{ type: 'text', text: '第二点是区间连选非常方便。' }],
  },
]

test('computeRangeSelectionIds selects forward and backward inclusive ranges', () => {
  const ids = ['m1', 'm2', 'm3', 'm4', 'm5']
  assert.deepEqual(computeRangeSelectionIds(ids, 'm2', 'm4'), ['m2', 'm3', 'm4'])
  assert.deepEqual(computeRangeSelectionIds(ids, 'm4', 'm2'), ['m2', 'm3', 'm4'])
  assert.deepEqual(computeRangeSelectionIds(ids, 'missing', 'm3'), ['m3'])
})

test('extractSelectedMessages preserves original conversation order', () => {
  const picked = extractSelectedMessages(sampleMessages, ['m4', 'm1'])
  assert.deepEqual(
    picked.map((m) => m.id),
    ['m1', 'm4']
  )
})

test('formatShareMarkdown respects includeThinking toggle', () => {
  const withoutThinking = formatShareMarkdown('测试会话', sampleMessages, {
    includeThinking: false,
    exportedAt: new Date('2026-12-21T14:00:00+08:00'),
  })
  assert.match(withoutThinking, /# 测试会话/)
  assert.doesNotMatch(withoutThinking, /先分析用户的需求/)
  assert.match(withoutThinking, /附件：笔记\.md/)

  const withThinking = formatShareMarkdown('测试会话', sampleMessages, {
    includeThinking: true,
    exportedAt: new Date('2026-12-21T14:00:00+08:00'),
  })
  assert.match(withThinking, /<details>/)
  assert.match(withThinking, /先分析用户的需求/)
})

test('formatShareText outputs clean readable transcript', () => {
  const txt = formatShareText('文本导出', sampleMessages, { includeThinking: true })
  assert.match(txt, /【我】/)
  assert.match(txt, /【大肥鱼】/)
  assert.match(txt, /先分析用户的需求/)
  assert.match(txt, /\[附件: 笔记\.md\]/)
})

test('buildShareHtml escapes HTML to prevent XSS', () => {
  const html = buildShareHtml('安全测试', sampleMessages, { includeThinking: false, dark: true })
  assert.match(html, /data-theme="dark"/)
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
})

test('sanitizeExportFilename removes illegal characters and appends Memory timestamp', () => {
  const fixedDate = new Date(2026, 11, 21, 14, 49)
  assert.equal(
    sanitizeExportFilename('a/b:c*d?e', 'md', fixedDate),
    'a_b_c_d_e_Memory_2026_12_21_14-49.md'
  )
  assert.equal(
    sanitizeExportFilename('   ', '.txt', fixedDate),
    '大肥鱼之家对话_Memory_2026_12_21_14-49.txt'
  )
})

test('formatShareMarkdown renders relative image links and missing placeholders', () => {
  const msgs: Message[] = [
    {
      id: 'img-msg',
      role: 'user',
      content: '看看这两张图',
      files: [
        { id: 'img-1', serverId: null, name: '风景 [1].jpg', size: 100, isImage: true, mimeType: 'image/jpeg' },
        { id: 'img-2', serverId: null, name: '云端图.png', size: 200, isImage: true, mimeType: 'image/png' },
      ],
      createdAt: 1000,
    },
  ]
  const md = formatShareMarkdown('图文测试', msgs, {
    imagePaths: { 'img-1': 'assets/风景_1.jpg' },
    missingImageIds: new Set(['img-2']),
  })
  assert.match(md, /!\[风景 1\.jpg\]\(assets\/风景_1\.jpg\)/)
  assert.match(md, /- 附件：云端图\.png（本机无原件）/)
})

test('buildUniqueAssetFilename deduplicates and sanitizes filenames', () => {
  const used = new Set<string>()
  assert.equal(buildUniqueAssetFilename('my photo (1).JPG', 'image/jpeg', used), 'my_photo_1.jpg')
  assert.equal(buildUniqueAssetFilename('my photo (1).JPG', 'image/jpeg', used), 'my_photo_1-2.jpg')
  assert.equal(buildUniqueAssetFilename('noext', 'image/webp', used), 'noext.webp')
})
