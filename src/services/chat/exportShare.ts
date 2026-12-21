import type { AssistantMessage, Message, ReplyBlock, ThinkingPart } from './types.js'

export type ShareFormatOptions = {
  includeThinking?: boolean
  exportedAt?: Date
  dark?: boolean
  /** 附件 file.id -> 相对路径（如 assets/photo.jpg），用于 Markdown 图文包 */
  imagePaths?: Record<string, string>
  /** 本机缺失原件的图片 file.id 集合 */
  missingImageIds?: Set<string>
}

/** 提取某条 AI 回复中的思考文本 */
export const getMessageThinkingText = (message: AssistantMessage): string =>
  message.blocks
    .filter((block): block is ThinkingPart => block.type === 'thinking')
    .map((block) => block.thinking.trim())
    .filter(Boolean)
    .join('\n\n')

/** 提取某条 AI 回复中的正文文本 */
export const getMessageAnswerText = (message: AssistantMessage): string =>
  message.blocks
    .filter((block): block is Extract<ReplyBlock, { type: 'text' }> => block.type === 'text')
    .filter((block) => !block.isTemplate)
    .map((block) => block.text)
    .join('')
    .trim()

/** 按原对话顺序筛选出已勾选的消息 */
export const extractSelectedMessages = (
  messages: Message[],
  selectedIds: Iterable<string>
): Message[] => {
  const selected = new Set(selectedIds)
  return messages.filter((message) => selected.has(message.id))
}

/** 计算区间连选：包含 anchorId 与 targetId 以及两者之间的全部可见消息 */
export const computeRangeSelectionIds = (
  visibleIds: string[],
  anchorId: string,
  targetId: string
): string[] => {
  const start = visibleIds.indexOf(anchorId)
  const end = visibleIds.indexOf(targetId)
  if (start === -1 || end === -1) {
    return [targetId]
  }
  const low = Math.min(start, end)
  const high = Math.max(start, end)
  return visibleIds.slice(low, high + 1)
}

const formatFilenameTimestamp = (date: Date): string => {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}_${pad(date.getMonth() + 1)}_${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}`
}

/** 清理导出文件名，并按 会话主题_Memory_YYYY_MM_DD_HH-MM 格式拼接时间戳 */
export const sanitizeExportFilename = (
  title: string,
  ext: string,
  exportedAt: Date = new Date()
): string => {
  const cleaned = title
    .trim()
    .replaceAll(/[\\/:*?"<>|\r\n]+/g, '_')
    .replaceAll(/\s+/g, ' ')
    .slice(0, 60)
  const base = cleaned || '大肥鱼之家对话'
  const normalizedExt = ext.startsWith('.') ? ext : `.${ext}`
  return `${base}_Memory_${formatFilenameTimestamp(exportedAt)}${normalizedExt}`
}

const formatTimestamp = (date: Date): string => {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const escapeHtml = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

/** 导出为 Markdown 文档 */
export const formatShareMarkdown = (
  title: string,
  messages: Message[],
  options: ShareFormatOptions = {}
): string => {
  const includeThinking = Boolean(options.includeThinking)
  const exportedAt = options.exportedAt ?? new Date()
  const lines: string[] = [
    `# ${title.trim() || '大肥鱼之家对话'}`,
    '',
    `> 导出自「大肥鱼之家」 · ${formatTimestamp(exportedAt)} · 共 ${messages.length} 条消息`,
    '',
    '---',
    '',
  ]

  for (const message of messages) {
    if (message.role === 'user') {
      lines.push('### 我')
      lines.push('')
      const content = message.content.trim()
      if (content) {
        lines.push(content)
      }
      if (message.files.length > 0) {
        if (content) {
          lines.push('')
        }
        const fileLines = message.files.map((file) => {
          const assetPath = file.isImage ? options.imagePaths?.[file.id] : undefined
          if (assetPath) {
            const alt = file.name.replaceAll(/[[\]]/g, '') || '图片'
            return `![${alt}](${assetPath})`
          }
          if (file.isImage && options.missingImageIds?.has(file.id)) {
            return `- 附件：${file.name}（本机无原件）`
          }
          return `- 附件：${file.name}`
        })
        lines.push(fileLines.join('\n\n'))
      }
      lines.push('', '---', '')
    } else {
      lines.push('### 大肥鱼')
      lines.push('')
      if (includeThinking) {
        const thinking = getMessageThinkingText(message)
        if (thinking) {
          lines.push('<details>', '<summary>思考过程</summary>', '', thinking, '', '</details>', '')
        }
      }
      const answer = getMessageAnswerText(message)
      if (answer) {
        lines.push(answer)
      }
      lines.push('', '---', '')
    }
  }

  return lines.join('\n').trim() + '\n'
}

/** 导出为纯文本 TXT 文档 */
export const formatShareText = (
  title: string,
  messages: Message[],
  options: ShareFormatOptions = {}
): string => {
  const includeThinking = Boolean(options.includeThinking)
  const exportedAt = options.exportedAt ?? new Date()
  const lines: string[] = [
    title.trim() || '大肥鱼之家对话',
    `导出自「大肥鱼之家」 | ${formatTimestamp(exportedAt)} | 共 ${messages.length} 条消息`,
    '='.repeat(40),
    '',
  ]

  for (const message of messages) {
    if (message.role === 'user') {
      lines.push('【我】')
      const content = message.content.trim()
      if (content) {
        lines.push(content)
      }
      if (message.files.length > 0) {
        lines.push(message.files.map((file) => `[附件: ${file.name}]`).join(' '))
      }
    } else {
      lines.push('【大肥鱼】')
      if (includeThinking) {
        const thinking = getMessageThinkingText(message)
        if (thinking) {
          lines.push('--- 思考过程 ---', thinking, '--- 思考结束 ---')
        }
      }
      const answer = getMessageAnswerText(message)
      if (answer) {
        lines.push(answer)
      }
    }
    lines.push('', '-'.repeat(32), '')
  }

  return lines.join('\n').trim() + '\n'
}

/** 生成可独立打开浏览的离线 HTML 分享页 */
export const buildShareHtml = (
  title: string,
  messages: Message[],
  options: ShareFormatOptions = {}
): string => {
  const includeThinking = Boolean(options.includeThinking)
  const exportedAt = options.exportedAt ?? new Date()
  const dark = Boolean(options.dark)
  const safeTitle = escapeHtml(title.trim() || '大肥鱼之家对话')

  const itemsHtml = messages
    .map((message) => {
      if (message.role === 'user') {
        const content = escapeHtml(message.content.trim()).replaceAll('\n', '<br />')
        const files =
          message.files.length > 0
            ? `<div class="files">${message.files.map((file) => `<span class="file">附件：${escapeHtml(file.name)}</span>`).join('')}</div>`
            : ''
        return `<section class="msg user"><div class="role">我</div><div class="bubble">${content}${files}</div></section>`
      }
      const thinking = includeThinking ? getMessageThinkingText(message) : ''
      const thinkingHtml = thinking
        ? `<details class="thinking"><summary>思考过程</summary><div class="thinking-body">${escapeHtml(thinking).replaceAll('\n', '<br />')}</div></details>`
        : ''
      const answer = escapeHtml(getMessageAnswerText(message)).replaceAll('\n', '<br />')
      return `<section class="msg assistant"><div class="role">大肥鱼</div>${thinkingHtml}<div class="answer">${answer}</div></section>`
    })
    .join('\n')

  return `<!doctype html>
<html lang="zh-CN"${dark ? ' data-theme="dark"' : ''}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle} - 大肥鱼之家分享</title>
<style>
  :root {
    --bg: #f6f7f9;
    --card: #ffffff;
    --text: #18181b;
    --sub: #6b7280;
    --user-bg: #eef2ff;
    --border: rgba(0, 0, 0, 0.08);
    --think-bg: #f3f4f6;
  }
  [data-theme="dark"] {
    --bg: #151517;
    --card: #1f1f22;
    --text: #f4f4f5;
    --sub: #a1a1aa;
    --user-bg: #26324d;
    --border: rgba(255, 255, 255, 0.1);
    --think-bg: #27272a;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 24px 16px 48px;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    line-height: 1.65;
  }
  .wrap {
    max-width: 760px;
    margin: 0 auto;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 18px;
    padding: 24px 20px;
  }
  header {
    padding-bottom: 16px;
    margin-bottom: 20px;
    border-bottom: 1px solid var(--border);
  }
  h1 {
    margin: 0 0 6px;
    font-size: 20px;
    line-height: 1.4;
  }
  .meta {
    font-size: 13px;
    color: var(--sub);
  }
  .msg { margin: 18px 0; }
  .role {
    font-size: 12px;
    font-weight: 600;
    color: var(--sub);
    margin-bottom: 6px;
  }
  .user { display: flex; flex-direction: column; align-items: flex-end; }
  .bubble {
    max-width: 88%;
    padding: 10px 14px;
    border-radius: 14px;
    background: var(--user-bg);
    word-break: break-word;
  }
  .files { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 6px; }
  .file {
    font-size: 12px;
    padding: 2px 8px;
    border-radius: 6px;
    border: 1px solid var(--border);
  }
  .thinking {
    margin: 0 0 10px;
    padding: 8px 12px;
    border-radius: 10px;
    background: var(--think-bg);
    font-size: 13px;
    color: var(--sub);
  }
  .thinking summary { cursor: pointer; font-weight: 500; }
  .thinking-body { margin-top: 8px; white-space: normal; word-break: break-word; }
  .answer { word-break: break-word; }
  footer {
    margin-top: 24px;
    padding-top: 14px;
    border-top: 1px solid var(--border);
    font-size: 12px;
    color: var(--sub);
    text-align: center;
  }
</style>
</head>
<body>
  <article class="wrap">
    <header>
      <h1>${safeTitle}</h1>
      <div class="meta">大肥鱼之家分享 · ${formatTimestamp(exportedAt)} · 共 ${messages.length} 条消息</div>
    </header>
    ${itemsHtml}
    <footer>本页面由「大肥鱼之家」离线生成，无需联网即可浏览。</footer>
  </article>
</body>
</html>`
}

/** 触发文件下载，兼容桌面浏览器和 Android WebView BlobDownloadBridge */
export const downloadBlob = (blob: Blob, filename: string): void => {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
