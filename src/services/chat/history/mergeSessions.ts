import { normalizeSession } from '../branches.js'
import { settleReply } from '../reply.js'
import type { AssistantMessage, FileAttachment, Message, Session, UserMessage } from '../types.js'
import { sha256Hex } from '../../sync/crypto.js'

const stripAttachmentServerHandle = (file: FileAttachment): FileAttachment => ({
  id: file.id,
  serverId: null,
  name: file.name,
  size: file.size,
  isImage: file.isImage,
  mimeType: file.mimeType,
})

/** 剥离不可跨设备复用的服务端临时文件句柄，并规范化树结构 */
export const stripServerFileHandles = (session: Session): Session => {
  const normalized = normalizeSession(session)
  return {
    id: normalized.id,
    title: normalized.title,
    createdAt: normalized.createdAt,
    updatedAt: normalized.updatedAt,
    ...(normalized.pinned !== undefined ? { pinned: normalized.pinned } : {}),
    ...(normalized.pinnedAt !== undefined ? { pinnedAt: normalized.pinnedAt } : {}),
    rootMessageId: normalized.rootMessageId ?? null,
    messages: normalized.messages.map((message) => {
      if (message.role === 'user') {
        return {
          ...message,
          files: message.files.map(stripAttachmentServerHandle),
        }
      }
      if (message.status === 'pending' || message.status === 'streaming') {
        return settleReply(message, 'stopped', normalized.updatedAt)
      }
      return message
    }),
  }
}

const sortKeysDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep)
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key]
      if (val !== undefined) {
        out[key] = sortKeysDeep(val)
      }
    }
    return out
  }
  return value
}

export const canonicalizeSession = (session: Session): string =>
  JSON.stringify(sortKeysDeep(stripServerFileHandles(session)))

export const computeSessionContentHash = (session: Session): string =>
  sha256Hex(canonicalizeSession(session))

export const collectSessionFileIds = (session: Session): string[] => [
  ...new Set(
    session.messages.flatMap((message) =>
      message.role === 'user' ? message.files.map((file) => file.id) : []
    )
  ),
]

const extractAssistantText = (message: AssistantMessage): string =>
  message.blocks
    .map((block) => {
      if (block.type === 'text') {
        return block.text
      }
      if (block.type === 'thinking') {
        return block.thinking
      }
      return block.type
    })
    .join('\n')
    .trim()

const messageMatchKey = (message: Message): string => {
  if (message.role === 'user') {
    const filesKey = [...message.files.map((f) => f.id)].sort().join(',')
    return `u|${message.createdAt}|${message.content.trim()}|${filesKey}`
  }
  return `a|${message.createdAt}|${extractAssistantText(message)}`
}

const assistantCompletenessScore = (message: AssistantMessage): number => {
  let score = 0
  if (message.status === 'done') {
    score += 1000
  } else if (message.status === 'stopped') {
    score += 500
  } else if (message.status === 'error') {
    score += 100
  }
  score += extractAssistantText(message).length
  score += message.blocks.length * 10
  return score
}

const pickBetterMessage = (a: Message, b: Message): Message => {
  if (a.role === 'user' && b.role === 'user') {
    const mergedFiles = new Map<string, FileAttachment>()
    for (const file of b.files) {
      mergedFiles.set(file.id, file)
    }
    for (const file of a.files) {
      const existing = mergedFiles.get(file.id)
      mergedFiles.set(file.id, {
        ...(existing ?? file),
        ...file,
        serverId: file.serverId ?? existing?.serverId ?? null,
        mimeType: file.mimeType || existing?.mimeType || '',
      })
    }
    return {
      ...a,
      files: [...mergedFiles.values()],
    }
  }
  if (a.role === 'assistant' && b.role === 'assistant') {
    const winner = assistantCompletenessScore(b) > assistantCompletenessScore(a) ? b : a
    return { ...winner, id: a.id }
  }
  return a
}

const isUpgradeableAssistantPair = (a: Message, b: Message): boolean => {
  if (a.role !== 'assistant' || b.role !== 'assistant') {
    return false
  }
  if (a.createdAt !== b.createdAt) {
    return false
  }
  const textA = extractAssistantText(a)
  const textB = extractAssistantText(b)
  if (!textA || !textB) {
    return true
  }
  if (textA === textB) {
    return true
  }
  // 一方出错/中断且另一方包含其前缀，视为同一回复的更完整版本
  const oneIncomplete = a.status !== 'done' || b.status !== 'done'
  return oneIncomplete && (textA.startsWith(textB) || textB.startsWith(textA))
}

type ChildrenIndex = Map<string | null, Message[]>

const buildChildrenIndex = (session: Session): ChildrenIndex => {
  const index: ChildrenIndex = new Map()
  for (const message of session.messages) {
    const parentId = message.parentId ?? null
    const list = index.get(parentId)
    if (list) {
      list.push(message)
    } else {
      index.set(parentId, [message])
    }
  }
  return index
}

const computeSubtreeMaxTime = (
  messageId: string,
  byId: ReadonlyMap<string, Message>,
  childrenMap: ReadonlyMap<string | null, Message[]>
): number => {
  const visited = new Set<string>()
  const stack = [messageId]
  let maxTime = 0
  while (stack.length > 0) {
    const id = stack.pop()
    if (!id || visited.has(id)) {
      continue
    }
    visited.add(id)
    const msg = byId.get(id)
    if (msg && msg.createdAt > maxTime) {
      maxTime = msg.createdAt
    }
    for (const child of childrenMap.get(id) ?? []) {
      stack.push(child.id)
    }
  }
  return maxTime
}

/**
 * 消息树级无损合并算法：
 * - 同 ID 或同 (createdAt + role + 规范化内容) 节点自动对齐合并，更完整的回答覆盖未完成/出错版本；
 * - 两台设备离线在同一父节点下产生的不同提问或不同回答，作为同一父节点下的并列兄弟分支完整保留；
 * - 绝不丢弃任何一端的消息或分支。
 */
export const mergeSessions = (localRaw: Session, remoteRaw: Session): Session => {
  const local = normalizeSession(localRaw)
  const remote = normalizeSession(remoteRaw)

  const localChildren = buildChildrenIndex(local)
  const remoteChildren = buildChildrenIndex(remote)

  const mergedMessages: Message[] = []
  const mergedById = new Map<string, Message>()
  const mergedChildren = new Map<string | null, Message[]>()
  const usedIds = new Set<string>()

  const pushMergedNode = (node: Message, targetParentId: string | null) => {
    mergedMessages.push(node)
    mergedById.set(node.id, node)
    const list = mergedChildren.get(targetParentId)
    if (list) {
      list.push(node)
    } else {
      mergedChildren.set(targetParentId, [node])
    }
  }

  const allocateUniqueId = (preferred: string): string => {
    if (!usedIds.has(preferred)) {
      usedIds.add(preferred)
      return preferred
    }
    let suffix = 2
    while (usedIds.has(`${preferred}-m${suffix}`)) {
      suffix += 1
    }
    const next = `${preferred}-m${suffix}`
    usedIds.add(next)
    return next
  }

  // 迭代版子树克隆，避免超长对话链在移动 WebView 中触发调用栈溢出
  const cloneSubtree = (
    sourceChildren: ChildrenIndex,
    rootSourceNode: Message,
    rootTargetParentId: string | null
  ): string => {
    type CloneFrame =
      | {
          phase: 'enter'
          sourceNode: Message
          targetParentId: string | null
          onDone?: (newId: string) => void
        }
      | {
          phase: 'exit'
          sourceNode: Message
          cloned: Message
          firstChildNewId?: string
          selectedChildNewId?: string
        }

    let rootNewId = ''
    const stack: CloneFrame[] = [
      {
        phase: 'enter',
        sourceNode: rootSourceNode,
        targetParentId: rootTargetParentId,
        onDone: (id) => {
          rootNewId = id
        },
      },
    ]

    while (stack.length > 0) {
      const frame = stack.pop()
      if (!frame) {
        continue
      }
      if (frame.phase === 'enter') {
        const newId = allocateUniqueId(frame.sourceNode.id)
        const cloned: Message = {
          ...frame.sourceNode,
          id: newId,
          parentId: frame.targetParentId,
          selectedChildId: undefined,
        }
        pushMergedNode(cloned, frame.targetParentId)
        frame.onDone?.(newId)

        const kids = sourceChildren.get(frame.sourceNode.id) ?? []
        if (kids.length === 0) {
          continue
        }
        const exitFrame: CloneFrame = {
          phase: 'exit',
          sourceNode: frame.sourceNode,
          cloned,
        }
        stack.push(exitFrame)
        for (let i = kids.length - 1; i >= 0; i -= 1) {
          const kid = kids[i]
          stack.push({
            phase: 'enter',
            sourceNode: kid,
            targetParentId: newId,
            onDone: (kidNewId) => {
              if (i === 0) {
                exitFrame.firstChildNewId = kidNewId
              }
              if (frame.sourceNode.selectedChildId === kid.id) {
                exitFrame.selectedChildNewId = kidNewId
              }
            },
          })
        }
      } else {
        frame.cloned.selectedChildId = frame.selectedChildNewId ?? frame.firstChildNewId
      }
    }

    return rootNewId
  }

  // 迭代版层级合并，保持 O(1) 调用栈深度
  const mergeTreeIterative = (
    initialLocalSelectedId: string | undefined,
    initialRemoteSelectedId: string | undefined
  ): string | null => {
    type MergedChildEntry = { id: string; fromLocal?: string; fromRemote?: string }
    type MergeFrame =
      | {
          phase: 'enter'
          localParentId: string | null
          remoteParentId: string | null
          targetParentId: string | null
          localSelectedId: string | undefined
          remoteSelectedId: string | undefined
          onDone: (selectedId: string | undefined) => void
        }
      | {
          phase: 'exit'
          mergedChildIds: MergedChildEntry[]
          localSelectedId: string | undefined
          remoteSelectedId: string | undefined
          onDone: (selectedId: string | undefined) => void
        }

    let rootMessageId: string | undefined
    const stack: MergeFrame[] = [
      {
        phase: 'enter',
        localParentId: null,
        remoteParentId: null,
        targetParentId: null,
        localSelectedId: initialLocalSelectedId,
        remoteSelectedId: initialRemoteSelectedId,
        onDone: (selectedId) => {
          rootMessageId = selectedId
        },
      },
    ]

    const preferRemoteSelection = remote.updatedAt > local.updatedAt

    while (stack.length > 0) {
      const frame = stack.pop()
      if (!frame) {
        continue
      }

      if (frame.phase === 'exit') {
        const { mergedChildIds, localSelectedId, remoteSelectedId } = frame
        if (mergedChildIds.length === 0) {
          frame.onDone(undefined)
          continue
        }
        const localMatch = localSelectedId
          ? mergedChildIds.find((c) => c.fromLocal === localSelectedId)?.id
          : undefined
        const remoteMatch = remoteSelectedId
          ? mergedChildIds.find((c) => c.fromRemote === remoteSelectedId)?.id
          : undefined

        if (preferRemoteSelection && remoteMatch) {
          frame.onDone(remoteMatch)
          continue
        }
        if (!preferRemoteSelection && localMatch) {
          frame.onDone(localMatch)
          continue
        }
        if (remoteMatch) {
          frame.onDone(remoteMatch)
          continue
        }
        if (localMatch) {
          frame.onDone(localMatch)
          continue
        }

        let newestId = mergedChildIds[0].id
        let newestTs = -1
        for (const child of mergedChildIds) {
          const ts = computeSubtreeMaxTime(child.id, mergedById, mergedChildren)
          if (ts >= newestTs) {
            newestTs = ts
            newestId = child.id
          }
        }
        frame.onDone(newestId)
        continue
      }

      const lKids = localChildren.get(frame.localParentId) ?? []
      const rKids = remoteChildren.get(frame.remoteParentId) ?? []
      const matchedRemoteIndices = new Set<number>()
      const mergedChildIds: MergedChildEntry[] = []
      const childEnterFrames: MergeFrame[] = []

      for (const lKid of lKids) {
        const lKey = messageMatchKey(lKid)
        let matchIdx = rKids.findIndex(
          (rKid, idx) => !matchedRemoteIndices.has(idx) && rKid.id === lKid.id
        )
        if (matchIdx === -1) {
          matchIdx = rKids.findIndex(
            (rKid, idx) => !matchedRemoteIndices.has(idx) && messageMatchKey(rKid) === lKey
          )
        }
        if (matchIdx === -1) {
          matchIdx = rKids.findIndex(
            (rKid, idx) => !matchedRemoteIndices.has(idx) && isUpgradeableAssistantPair(lKid, rKid)
          )
        }

        if (matchIdx !== -1) {
          matchedRemoteIndices.add(matchIdx)
          const rKid = rKids[matchIdx]
          const chosen = pickBetterMessage(lKid, rKid)
          const nodeId = allocateUniqueId(chosen.id)
          const mergedNode: Message = {
            ...chosen,
            id: nodeId,
            parentId: frame.targetParentId,
            selectedChildId: undefined,
          }
          pushMergedNode(mergedNode, frame.targetParentId)
          mergedChildIds.push({ id: nodeId, fromLocal: lKid.id, fromRemote: rKid.id })
          childEnterFrames.push({
            phase: 'enter',
            localParentId: lKid.id,
            remoteParentId: rKid.id,
            targetParentId: nodeId,
            localSelectedId: lKid.selectedChildId,
            remoteSelectedId: rKid.selectedChildId,
            onDone: (selectedId) => {
              mergedNode.selectedChildId = selectedId
            },
          })
        } else {
          const nodeId = cloneSubtree(localChildren, lKid, frame.targetParentId)
          mergedChildIds.push({ id: nodeId, fromLocal: lKid.id })
        }
      }

      for (let idx = 0; idx < rKids.length; idx += 1) {
        if (matchedRemoteIndices.has(idx)) {
          continue
        }
        const rKid = rKids[idx]
        const nodeId = cloneSubtree(remoteChildren, rKid, frame.targetParentId)
        mergedChildIds.push({ id: nodeId, fromRemote: rKid.id })
      }

      stack.push({
        phase: 'exit',
        mergedChildIds,
        localSelectedId: frame.localSelectedId,
        remoteSelectedId: frame.remoteSelectedId,
        onDone: frame.onDone,
      })
      for (let i = childEnterFrames.length - 1; i >= 0; i -= 1) {
        stack.push(childEnterFrames[i])
      }
    }

    return rootMessageId ?? null
  }

  const rootMessageId = mergeTreeIterative(
    local.rootMessageId ?? undefined,
    remote.rootMessageId ?? undefined
  )

  const title =
    local.title && remote.title
      ? remote.updatedAt > local.updatedAt
        ? remote.title
        : local.title
      : local.title || remote.title

  // 按创建顺序稳定排序，保留兄弟版本顺序清晰
  const orderedMessages = [...mergedMessages].sort((a, b) => a.createdAt - b.createdAt)

  const localPinnedAt = local.pinnedAt ?? 0
  const remotePinnedAt = remote.pinnedAt ?? 0
  const hasPinState =
    local.pinned !== undefined ||
    remote.pinned !== undefined ||
    local.pinnedAt !== undefined ||
    remote.pinnedAt !== undefined
  const useRemotePin =
    remotePinnedAt !== localPinnedAt
      ? remotePinnedAt > localPinnedAt
      : remote.updatedAt > local.updatedAt
  const mergedPinned = useRemotePin ? remote.pinned : local.pinned
  const mergedPinnedAt = hasPinState ? Math.max(localPinnedAt, remotePinnedAt) || undefined : undefined

  return {
    id: local.id,
    title,
    createdAt: Math.min(local.createdAt, remote.createdAt),
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
    ...(hasPinState && mergedPinned !== undefined ? { pinned: mergedPinned } : {}),
    ...(mergedPinnedAt !== undefined ? { pinnedAt: mergedPinnedAt } : {}),
    rootMessageId,
    messages: orderedMessages,
  }
}

export const isUserMessage = (message: Message): message is UserMessage => message.role === 'user'
