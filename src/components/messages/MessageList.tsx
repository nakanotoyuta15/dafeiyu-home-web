import clsx from 'clsx'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { clearJumpTarget, useChatSearchStore } from '../search/chatSearchState.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import {
  selectShareRangeTo,
  toggleShareMessage,
  useChatShareStore,
} from '../../services/chat/chatShareState.js'
import { ShareSelectionBar } from '../share/ShareSelectionBar.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'
import type { Message } from '../../services/chat/types.js'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}
import styles from './MessageList.module.css'

/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

export const MessageList = ({
  session,
  streaming,
  footer,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
}) => {
  const isMobile = useIsMobile()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const userInteractingRef = useRef(false)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const jumpTarget = useChatSearchStore((state) => state.jumpTarget)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const shareActive = useChatShareStore(
    (state) => state.active && state.sessionId === session.id
  )
  const shareActiveRef = useRef(shareActive)
  const prevShareActiveRef = useRef(shareActive)
  const pendingShareAnchorRef = useRef<{ messageId: string; offset: number } | null>(null)
  shareActiveRef.current = shareActive

  // 在 shareActive 切换的瞬间（旧 DOM 尚未重排时）捕获当前视口第一条可见消息作为锚点
  if (prevShareActiveRef.current !== shareActive) {
    prevShareActiveRef.current = shareActive
    const scroll = scrollRef.current
    if (scroll) {
      const scrollRect = scroll.getBoundingClientRect()
      const items = scroll.querySelectorAll<HTMLElement>('[data-message-id]')
      let found: { messageId: string; offset: number } | null = null
      for (const el of items) {
        const rect = el.getBoundingClientRect()
        if (rect.bottom > scrollRect.top + 8) {
          const id = el.getAttribute('data-message-id')
          if (id) {
            found = { messageId: id, offset: rect.top - scrollRect.top }
            break
          }
        }
      }
      pendingShareAnchorRef.current = found
    }
    stickyRef.current = false
    userInteractingRef.current = true
  }

  const shareSelectedIds = useChatShareStore((state) => state.selectedIds)
  const shareAnchorId = useChatShareStore((state) => state.anchorId)
  const messages = getVisibleMessages(session)
  const visibleIds = useMemo(() => messages.map((item) => item.id), [messages])
  const selectedIdSet = useMemo(() => new Set(shareSelectedIds), [shareSelectedIds])
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const lastMessageId = messages.at(-1)?.id
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current && !shareActiveRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 切换分享选择模式时精确恢复原阅读锚点，避免滚动条跳动
  useLayoutEffect(() => {
    const anchor = pendingShareAnchorRef.current
    const scroll = scrollRef.current
    if (!anchor || !scroll) {
      return
    }
    const restore = () => {
      const targetEl = scroll.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(anchor.messageId)}"]`
      )
      if (!targetEl) {
        return
      }
      const scrollRect = scroll.getBoundingClientRect()
      const targetRect = targetEl.getBoundingClientRect()
      const delta = targetRect.top - scrollRect.top - anchor.offset
      if (Math.abs(delta) > 0.5) {
        scroll.scrollTop = Math.max(0, scroll.scrollTop + delta)
        scrollTopRef.current = scroll.scrollTop
      }
    }
    restore()
    const raf = requestAnimationFrame(() => {
      restore()
      pendingShareAnchorRef.current = null
    })
    return () => cancelAnimationFrame(raf)
  }, [shareActive])

  // 切换会话或新增消息后贴底；若存在搜索跳转目标则优先定位至目标消息。
  useLayoutEffect(() => {
    const activeJump = useChatSearchStore.getState().jumpTarget
    if (activeJump && activeJump.sessionId === session.id) {
      stickyRef.current = false
      return
    }
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      return
    }
    // 切换会话时重置交互与历史滚动记录，避免旧会话 scrollTop 触发 onScroll 误判为“用户上滑”
    userInteractingRef.current = false
    scrollTopRef.current = 0
    stickyRef.current = true
    scrollToBottom()
    // 补一帧确保超长对话在移动端 WebView 首次布局与异步渲染完成后依然稳稳落在最底部
    let raf2 = 0
    const raf1 = requestAnimationFrame(() => {
      scrollToBottom()
      raf2 = requestAnimationFrame(scrollToBottom)
    })
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
    }
  }, [session.id, lastMessageId, scrollToBottom])

  // 处理来自关键词检索界面 2 -> 界面 3 的精准消息定位与柔和琥珀高亮脉冲
  useEffect(() => {
    if (!jumpTarget || jumpTarget.sessionId !== session.id) {
      return
    }
    const targetId = jumpTarget.messageId
    const token = jumpTarget.token
    let highlightTimer = 0
    let rafId = 0
    let attempts = 0

    const tryScrollToTarget = () => {
      const scroll = scrollRef.current
      if (!scroll) {
        return
      }
      const targetEl = scroll.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(targetId)}"]`
      )
      if (targetEl) {
        stickyRef.current = false
        userInteractingRef.current = true
        const scrollRect = scroll.getBoundingClientRect()
        const targetRect = targetEl.getBoundingClientRect()
        const desiredTop =
          scroll.scrollTop + (targetRect.top - scrollRect.top) - Math.max(24, scroll.clientHeight * 0.22)
        scroll.scrollTop = Math.max(0, desiredTop)
        scrollTopRef.current = scroll.scrollTop
        setHighlightedId(targetId)
        clearJumpTarget(token)
        highlightTimer = window.setTimeout(() => {
          setHighlightedId((prev) => (prev === targetId ? null : prev))
        }, 2300)
        return
      }
      attempts += 1
      if (attempts < 12) {
        rafId = requestAnimationFrame(tryScrollToTarget)
      }
    }

    rafId = requestAnimationFrame(tryScrollToTarget)
    return () => {
      cancelAnimationFrame(rafId)
      window.clearTimeout(highlightTimer)
    }
  }, [jumpTarget, session.id, messages.length])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }
    const markUserInteracting = () => {
      userInteractingRef.current = true
    }
    const onScroll = () => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      // 仅在用户主动触摸/滚轮向上滚动时停止跟随底部，防止切换会话或内容撑高误杀 stickyRef
      if (nearBottom) {
        stickyRef.current = true
      } else if (userInteractingRef.current && el.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = el.scrollTop
    }
    el.addEventListener('touchstart', markUserInteracting, { passive: true })
    el.addEventListener('wheel', markUserInteracting, { passive: true })
    el.addEventListener('pointerdown', markUserInteracting, { passive: true })
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('touchstart', markUserInteracting)
      el.removeEventListener('wheel', markUserInteracting)
      el.removeEventListener('pointerdown', markUserInteracting)
      el.removeEventListener('scroll', onScroll)
    }
  }, [isMobile, scrollToBottom])

  const lastIndex = messages.length - 1
  const uploadRetryId = getUploadRetryId(messages, streaming)
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <div ref={contentRef} className={styles.column}>
            {messages.map((message, index) => {
              const isSelected = shareActive && selectedIdSet.has(message.id)
              const canRangeSelect =
                shareActive && Boolean(shareAnchorId) && shareAnchorId !== message.id && !isSelected
              return (
                <div
                  key={message.id}
                  data-message-id={message.id}
                  className={clsx(
                    styles.messageAnchor,
                    highlightedId === message.id && styles.messageJumpHighlight,
                    shareActive && styles.shareRow,
                    isSelected && styles.shareRowSelected
                  )}
                  onClick={
                    shareActive
                      ? (event) => toggleShareMessage(message.id, event.shiftKey, visibleIds)
                      : undefined
                  }
                >
                  {shareActive ? (
                    <>
                      <div className={styles.shareControls}>
                        <button
                          type="button"
                          className={clsx(
                            styles.shareCheckbox,
                            isSelected && styles.shareCheckboxChecked
                          )}
                          aria-label={isSelected ? '取消勾选此消息' : '勾选此消息'}
                          aria-pressed={isSelected}
                          onClick={(event) => {
                            event.stopPropagation()
                            toggleShareMessage(message.id, event.shiftKey, visibleIds)
                          }}
                        >
                          {isSelected ? '✓' : ''}
                        </button>
                      </div>
                      {canRangeSelect ? (
                        <button
                          type="button"
                          className={styles.rangeBtn}
                          onClick={(event) => {
                            event.stopPropagation()
                            selectShareRangeTo(message.id, visibleIds)
                          }}
                        >
                          连选到此
                        </button>
                      ) : null}
                    </>
                  ) : null}
                  <div className={clsx(shareActive && styles.shareMessageBody)}>
                    {message.role === 'user' ? (
                      <UserMessage
                        sessionId={session.id}
                        message={message}
                        retryUploadId={uploadRetryId}
                        isFirst={index === 0}
                        isLast={index === lastIndex || index === lastIndex - 1}
                        busy={streaming}
                        versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                        onSelectVersion={selectVersion}
                      />
                    ) : (
                      <AssistantMessage
                        sessionId={session.id}
                        message={message}
                        isLast={index === lastIndex}
                        streaming={streaming && index === lastIndex}
                        busy={streaming}
                        versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                        onSelectVersion={selectVersion}
                      />
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
        {shareActive ? (
          <div className={styles.shareFooterWrap}>
            <ShareSelectionBar visibleIds={visibleIds} />
          </div>
        ) : (
          footer
        )}
      </div>
    </ScrollToBottomContext.Provider>
  )
}
