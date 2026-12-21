import { normalizeSession } from './branches.js'
import type { AssistantMessage, Message, Session, SessionSummary, UserMessage } from './types.js'

export type HighlightSegment = {
  text: string
  highlighted: boolean
}

export type QaMatchPair = {
  id: string
  /** 跳转至原对话时的目标定位消息 ID */
  targetMessageId: string
  createdAt: number
  userMessage: {
    id: string
    text: string
    matched: boolean
    snippet: string
  } | null
  assistantMessage: {
    id: string
    text: string
    matched: boolean
    snippet: string
    fromThinking: boolean
  } | null
  matchCount: number
}

export type SessionSearchHit = {
  sessionId: string
  title: string
  updatedAt: number
  titleMatched: boolean
  matchCount: number
  previewSnippet: string
  pairs: QaMatchPair[]
}

/** 提取消息正文文本（Assistant 优先取 text 块） */
export const extractMessageText = (message: Message): string => {
  if (message.role === 'user') {
    return message.content
  }
  return message.blocks
    .filter((block): block is Extract<AssistantMessage['blocks'][number], { type: 'text' }> =>
      block.type === 'text'
    )
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/** 提取 Assistant 思考过程文本，供正文无命中时补充检索 */
export const extractThinkingText = (message: AssistantMessage): string =>
  message.blocks
    .filter((block): block is Extract<AssistantMessage['blocks'][number], { type: 'thinking' }> =>
      block.type === 'thinking'
    )
    .map((block) => block.thinking)
    .join('\n')
    .trim()

/** 统计大小写不敏感的非重叠出现次数 */
export const countOccurrences = (text: string, query: string): number => {
  const needle = query.trim().toLowerCase()
  if (!needle || !text) {
    return 0
  }
  const haystack = text.toLowerCase()
  let count = 0
  let pos = 0
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos)
    if (idx === -1) {
      break
    }
    count += 1
    pos = idx + needle.length
  }
  return count
}

/** 折叠多余空白并围绕首个命中关键词截取上下文摘要 */
export const buildContextSnippet = (text: string, query: string, maxLength = 220): string => {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (!compact) {
    return ''
  }
  if (compact.length <= maxLength) {
    return compact
  }
  const needle = query.trim().toLowerCase()
  if (!needle) {
    return `${compact.slice(0, maxLength)}…`
  }
  const hitIndex = compact.toLowerCase().indexOf(needle)
  if (hitIndex === -1) {
    return `${compact.slice(0, maxLength)}…`
  }
  const lead = Math.max(0, Math.floor((maxLength - needle.length) * 0.35))
  let start = Math.max(0, hitIndex - lead)
  let end = Math.min(compact.length, start + maxLength)
  if (end === compact.length) {
    start = Math.max(0, end - maxLength)
  }
  const prefix = start > 0 ? '…' : ''
  const suffix = end < compact.length ? '…' : ''
  return `${prefix}${compact.slice(start, end)}${suffix}`
}

/** 将文本按关键词拆分为普通/高亮片段（纯 React 渲染，防 XSS） */
export const splitHighlightSegments = (text: string, query: string): HighlightSegment[] => {
  const needle = query.trim().toLowerCase()
  if (!text || !needle) {
    return text ? [{ text, highlighted: false }] : []
  }
  const lower = text.toLowerCase()
  const segments: HighlightSegment[] = []
  let cursor = 0
  while (cursor < text.length) {
    const idx = lower.indexOf(needle, cursor)
    if (idx === -1) {
      segments.push({ text: text.slice(cursor), highlighted: false })
      break
    }
    if (idx > cursor) {
      segments.push({ text: text.slice(cursor, idx), highlighted: false })
    }
    segments.push({ text: text.slice(idx, idx + needle.length), highlighted: true })
    cursor = idx + needle.length
  }
  return segments
}

const findChildAssistant = (
  user: UserMessage,
  childrenByParent: ReadonlyMap<string | null, Message[]>
): AssistantMessage | null => {
  const children = childrenByParent.get(user.id) ?? []
  if (children.length === 0) {
    return null
  }
  if (user.selectedChildId) {
    const selected = children.find(
      (child): child is AssistantMessage =>
        child.id === user.selectedChildId && child.role === 'assistant'
    )
    if (selected) {
      return selected
    }
  }
  return children.find((child): child is AssistantMessage => child.role === 'assistant') ?? null
}

/**
 * 检索单个会话，返回匹配标题或正文/思考内容的结果及一问一答成对卡片。
 * 兼容线性会话与多分支消息树，确保同一轮 QA 不重复出现。
 */
export const matchSessionByKeyword = (
  rawSession: Session,
  rawQuery: string
): SessionSearchHit | null => {
  const query = rawQuery.trim()
  if (!query) {
    return null
  }
  const session = normalizeSession(rawSession)
  const titleHits = countOccurrences(session.title, query)
  const titleMatched = titleHits > 0

  const byId = new Map<string, Message>()
  const childrenByParent = new Map<string | null, Message[]>()
  for (const message of session.messages) {
    byId.set(message.id, message)
    const parentKey = message.parentId ?? null
    const list = childrenByParent.get(parentKey)
    if (list) {
      list.push(message)
    } else {
      childrenByParent.set(parentKey, [message])
    }
  }

  const pairs: QaMatchPair[] = []
  const consumedAssistantIds = new Set<string>()
  let totalMessageHits = 0

  for (const message of session.messages) {
    if (message.role === 'user') {
      const userText = extractMessageText(message)
      const userHits = countOccurrences(userText, query)
      const childAssistant = findChildAssistant(message, childrenByParent)
      const assistantText = childAssistant ? extractMessageText(childAssistant) : ''
      const assistantTextHits = childAssistant ? countOccurrences(assistantText, query) : 0
      const thinkingText =
        childAssistant && assistantTextHits === 0 ? extractThinkingText(childAssistant) : ''
      const thinkingHits = childAssistant ? countOccurrences(thinkingText, query) : 0
      const assistantHits = assistantTextHits + thinkingHits

      if (userHits > 0 || assistantHits > 0) {
        if (childAssistant) {
          consumedAssistantIds.add(childAssistant.id)
        }
        const pairHits = userHits + assistantHits
        totalMessageHits += pairHits
        const fromThinking = assistantTextHits === 0 && thinkingHits > 0
        const assistantDisplaySource = fromThinking ? thinkingText : assistantText
        pairs.push({
          id: `${message.id}:${childAssistant?.id ?? 'none'}`,
          targetMessageId: assistantHits > 0 && childAssistant ? childAssistant.id : message.id,
          createdAt: childAssistant ? Math.max(message.createdAt, childAssistant.createdAt) : message.createdAt,
          userMessage: {
            id: message.id,
            text: userText,
            matched: userHits > 0,
            snippet: userHits > 0
              ? buildContextSnippet(userText, query, 160)
              : buildContextSnippet(userText, '', 140),
          },
          assistantMessage: childAssistant
            ? {
                id: childAssistant.id,
                text: assistantDisplaySource,
                matched: assistantHits > 0,
                snippet: assistantHits > 0
                  ? buildContextSnippet(assistantDisplaySource, query, 240)
                  : buildContextSnippet(assistantDisplaySource, '', 140),
                fromThinking,
              }
            : null,
          matchCount: pairHits,
        })
      }
    }
  }

  // 处理独立分支上的 Assistant 回复（例如同一问题下重新生成的第二、三个回答命中关键词）
  for (const message of session.messages) {
    if (message.role !== 'assistant' || consumedAssistantIds.has(message.id)) {
      continue
    }
    const text = extractMessageText(message)
    const textHits = countOccurrences(text, query)
    const thinkingText = textHits === 0 ? extractThinkingText(message) : ''
    const thinkingHits = countOccurrences(thinkingText, query)
    const totalHits = textHits + thinkingHits
    if (totalHits === 0) {
      continue
    }
    totalMessageHits += totalHits
    const fromThinking = textHits === 0 && thinkingHits > 0
    const parent = message.parentId ? byId.get(message.parentId) : undefined
    const parentUser = parent?.role === 'user' ? parent : null
    const parentUserText = parentUser ? extractMessageText(parentUser) : ''
    const assistantSource = fromThinking ? thinkingText : text

    pairs.push({
      id: `${parentUser?.id ?? 'orphan'}:${message.id}`,
      targetMessageId: message.id,
      createdAt: message.createdAt,
      userMessage: parentUser
        ? {
            id: parentUser.id,
            text: parentUserText,
            matched: countOccurrences(parentUserText, query) > 0,
            snippet: buildContextSnippet(parentUserText, query, 140),
          }
        : null,
      assistantMessage: {
        id: message.id,
        text: assistantSource,
        matched: true,
        snippet: buildContextSnippet(assistantSource, query, 240),
        fromThinking,
      },
      matchCount: totalHits,
    })
  }

  if (!titleMatched && pairs.length === 0) {
    return null
  }

  pairs.sort((a, b) => b.createdAt - a.createdAt)

  const firstPair = pairs[0]
  const previewSnippet = firstPair
    ? firstPair.assistantMessage?.matched
      ? firstPair.assistantMessage.snippet
      : firstPair.userMessage?.matched
        ? firstPair.userMessage.snippet
        : firstPair.assistantMessage?.snippet || firstPair.userMessage?.snippet || ''
    : ''

  return {
    sessionId: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    titleMatched,
    matchCount: titleHits + totalMessageHits,
    previewSnippet,
    pairs,
  }
}

/** 批量检索全部会话（优先读内存缓存，未命中再异步加载） */
export const searchSessionsByKeyword = async (params: {
  query: string
  summaries: SessionSummary[]
  sessionCache: Record<string, Session>
  loadSession: (id: string) => Promise<Session | undefined>
  isCancelled?: () => boolean
}): Promise<SessionSearchHit[]> => {
  const { query, summaries, sessionCache, loadSession, isCancelled } = params
  const trimmed = query.trim()
  if (!trimmed) {
    return []
  }
  const ordered = [...summaries].sort((a, b) => b.updatedAt - a.updatedAt)
  const hits: SessionSearchHit[] = []
  for (const summary of ordered) {
    if (isCancelled?.()) {
      return []
    }
    const cached = Object.hasOwn(sessionCache, summary.id) ? sessionCache[summary.id] : undefined
    const session = cached ?? (await loadSession(summary.id))
    if (isCancelled?.()) {
      return []
    }
    if (!session) {
      continue
    }
    const merged: Session = { ...session, title: summary.title || session.title }
    const hit = matchSessionByKeyword(merged, trimmed)
    if (hit) {
      hits.push(hit)
    }
  }
  return hits.sort((a, b) => {
    if (a.titleMatched !== b.titleMatched) {
      return a.titleMatched ? -1 : 1
    }
    if (a.pairs.length > 0 !== b.pairs.length > 0) {
      return a.pairs.length > 0 ? -1 : 1
    }
    return b.updatedAt - a.updatedAt
  })
}

/**
 * 切换会话的分支指针，确保从搜索结果跳转时 targetMessageId 位于当前可见分支路径上。
 * 若目标消息本来就在当前路径上，直接返回原 session 对象避免多余重绘。
 */
export const selectPathToMessage = (rawSession: Session, targetMessageId: string): Session => {
  const session = normalizeSession(rawSession)
  const byId = new Map(session.messages.map((m) => [m.id, m]))
  const target = byId.get(targetMessageId)
  if (!target) {
    return rawSession
  }

  // 从目标节点沿 parentId 向上回溯，记录需要激活的子节点映射
  const requiredChildByParent = new Map<string | null, string>()
  const visited = new Set<string>()
  let cursor: Message | undefined = target
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id)
    const parentId: string | null = cursor.parentId ?? null
    requiredChildByParent.set(parentId, cursor.id)
    cursor = parentId ? byId.get(parentId) : undefined
  }

  const nextRootId = requiredChildByParent.get(null) ?? session.rootMessageId
  let changed = nextRootId !== session.rootMessageId

  const nextMessages = session.messages.map((message) => {
    const requiredChild = requiredChildByParent.get(message.id)
    if (requiredChild && message.selectedChildId !== requiredChild) {
      changed = true
      return { ...message, selectedChildId: requiredChild }
    }
    return message
  })

  if (!changed) {
    return rawSession
  }
  return {
    ...session,
    rootMessageId: nextRootId,
    messages: nextMessages,
  }
}
