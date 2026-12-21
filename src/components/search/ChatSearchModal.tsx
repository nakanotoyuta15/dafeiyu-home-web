import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import * as db from '../../services/chat/db.js'
import {
  searchSessionsByKeyword,
  splitHighlightSegments,
  type SessionSearchHit,
} from '../../services/chat/searchChats.js'
import { openSessionAtMessage, selectSession, useChatStore } from '../../services/chat/store.js'
import { IconCloseFill14, IconCloseOutline16 } from '../base/icons.js'
import { IconButton } from '../base/IconButton.js'
import { closeMobileSider } from '../sider/mobileSiderState.js'
import {
  closeChatSearch,
  selectSearchSession,
  setChatSearchQuery,
  useChatSearchStore,
} from './chatSearchState.js'
import styles from './ChatSearchModal.module.css'

export const SearchIcon16 = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="7.25" cy="7.25" r="4.75" stroke="currentColor" strokeWidth="1.45" />
    <path d="M10.75 10.75L14 14" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
  </svg>
)

const ChevronRightSmall = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M6 3.5L10.5 8L6 12.5"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

const ChevronLeftSmall = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M10 3.5L5.5 8L10 12.5"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

const formatRelativeTime = (timestamp: number): string => {
  const date = new Date(timestamp)
  const month = date.getMonth() + 1
  const day = date.getDate()
  const hour = String(date.getHours()).padStart(2, '0')
  const minute = String(date.getMinutes()).padStart(2, '0')
  return `${month}/${day} ${hour}:${minute}`
}

const HighlightedText = ({ text, query }: { text: string; query: string }) => {
  const segments = splitHighlightSegments(text, query)
  return (
    <>
      {segments.map((seg, index) =>
        seg.highlighted ? (
          <mark key={index} className={styles.highlight}>
            {seg.text}
          </mark>
        ) : (
          <span key={index}>{seg.text}</span>
        )
      )}
    </>
  )
}

/**
 * 三界面关键词对话检索弹窗：
 * 界面 1：输入关键词 -> 展示匹配的会话列表
 * 界面 2：点击某会话 -> 展示该会话内一问一答（User/AI）并柔和暖琥珀高亮关键词
 * 界面 3：点击某问答 -> 跳转至原完整聊天界面并精准定位闪烁该消息
 */
export const ChatSearchModal = () => {
  const open = useChatSearchStore((s) => s.open)
  return open ? <ChatSearchDialogContent /> : null
}

const ChatSearchDialogContent = () => {
  const t = useTranslate()
  const query = useChatSearchStore((s) => s.query)
  const selectedSessionId = useChatSearchStore((s) => s.selectedSessionId)
  const sessions = useChatStore((s) => s.sessions)
  const inputRef = useRef<HTMLInputElement>(null)

  const [results, setResults] = useState<SessionSearchHit[]>([])
  const [searching, setSearching] = useState(false)

  const selectedHit = selectedSessionId
    ? results.find((item) => item.sessionId === selectedSessionId) ?? null
    : null

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (selectedSessionId) {
          selectSearchSession(null)
        } else {
          closeChatSearch()
        }
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [selectedSessionId])

  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      setResults([])
      setSearching(false)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = setTimeout(() => {
      const { sessionCache } = useChatStore.getState()
      void searchSessionsByKeyword({
        query: trimmed,
        summaries: sessions,
        sessionCache,
        loadSession: db.loadSession,
        isCancelled: () => cancelled,
      }).then((hits) => {
        if (!cancelled) {
          setResults(hits)
          setSearching(false)
        }
      })
    }, 150)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [query, sessions])

  const jumpToFullSession = (sessionId: string, messageId?: string) => {
    closeChatSearch()
    closeMobileSider()
    if (messageId) {
      void openSessionAtMessage(sessionId, messageId)
    } else {
      selectSession(sessionId)
    }
  }

  return createPortal(
    <div
      className={styles.overlay}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeChatSearch()
        }
      }}
    >
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label={t('chatSearchTitle')}>
        {/* 顶部搜索输入栏（在界面 1 与界面 2 间共享关键词） */}
        <div className={styles.topBar}>
          <div className={styles.searchInputWrap}>
            <span className={styles.searchIcon}>
              <SearchIcon16 />
            </span>
            <input
              ref={inputRef}
              className={styles.searchInput}
              type="search"
              placeholder={t('chatSearchPlaceholder')}
              value={query}
              onChange={(e) => setChatSearchQuery(e.target.value)}
            />
            {query ? (
              <button
                type="button"
                className={styles.clearBtn}
                aria-label={t('chatSearchClear')}
                onClick={() => {
                  setChatSearchQuery('')
                  inputRef.current?.focus()
                }}
              >
                <IconCloseFill14 />
              </button>
            ) : null}
          </div>
          <IconButton
            size="m"
            tone="primary"
            icon={<IconCloseOutline16 />}
            aria-label={t('close')}
            onClick={closeChatSearch}
          />
        </div>

        {/* 界面 2：某个会话内的一问一答匹配视图 */}
        {selectedHit ? (
          <>
            <div className={styles.subHeader}>
              <button
                type="button"
                className={styles.backBtn}
                onClick={() => selectSearchSession(null)}
              >
                <ChevronLeftSmall />
                <span>{t('chatSearchBack')}</span>
              </button>
              <div className={styles.subHeaderInfo}>
                <div className={styles.subHeaderTitle}>
                  <HighlightedText
                    text={selectedHit.title || t('untitledChat')}
                    query={query}
                  />
                </div>
                <div className={styles.subHeaderMeta}>
                  {t('chatSearchPairCount', { count: selectedHit.pairs.length })}
                </div>
              </div>
              <button
                type="button"
                className={styles.openFullBtn}
                onClick={() => jumpToFullSession(selectedHit.sessionId)}
              >
                {t('chatSearchOpenChat')}
              </button>
            </div>

            <div className={styles.body}>
              {selectedHit.pairs.length === 0 ? (
                <div className={styles.emptyState}>
                  <div>{t('chatSearchTitleOnlyHint')}</div>
                  <button
                    type="button"
                    className={styles.openFullBtn}
                    onClick={() => jumpToFullSession(selectedHit.sessionId)}
                  >
                    {t('chatSearchOpenChat')}
                  </button>
                </div>
              ) : (
                selectedHit.pairs.map((pair) => (
                  <button
                    key={pair.id}
                    type="button"
                    className={styles.qaCard}
                    onClick={() => jumpToFullSession(selectedHit.sessionId, pair.targetMessageId)}
                  >
                    {pair.userMessage ? (
                      <div className={styles.qaRoleRow}>
                        <span className={styles.roleTagUser}>{t('chatSearchRoleUser')}</span>
                        <div
                          className={clsx(
                            styles.qaText,
                            !pair.userMessage.matched && styles.qaTextMuted
                          )}
                        >
                          <HighlightedText text={pair.userMessage.snippet} query={query} />
                        </div>
                      </div>
                    ) : null}
                    {pair.assistantMessage ? (
                      <div className={styles.qaRoleRow}>
                        <span className={styles.roleTagAi}>
                          {pair.assistantMessage.fromThinking
                            ? t('chatSearchRoleThinking')
                            : t('chatSearchRoleAi')}
                        </span>
                        <div
                          className={clsx(
                            styles.qaText,
                            !pair.assistantMessage.matched && styles.qaTextMuted
                          )}
                        >
                          <HighlightedText text={pair.assistantMessage.snippet} query={query} />
                        </div>
                      </div>
                    ) : null}
                    <div className={styles.qaFooter}>
                      <span>{formatRelativeTime(pair.createdAt)}</span>
                      <span className={styles.qaJumpHint}>{t('chatSearchJumpHint')} →</span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </>
        ) : (
          /* 界面 1：输入关键词后匹配的会话列表 */
          <div className={styles.body}>
            {!query.trim() ? (
              <div className={styles.emptyState}>
                <div>{t('chatSearchEmptyPrompt')}</div>
                <div className={styles.emptyHint}>{t('chatSearchEmptyHint')}</div>
              </div>
            ) : searching ? (
              <div className={styles.emptyState}>{t('chatSearchSearching')}</div>
            ) : results.length === 0 ? (
              <div className={styles.emptyState}>
                <div>{t('chatSearchNoResults')}</div>
              </div>
            ) : (
              <>
                <div className={styles.resultSummary}>
                  {t('chatSearchSessionCount', { count: results.length })}
                </div>
                {results.map((hit) => (
                  <button
                    key={hit.sessionId}
                    type="button"
                    className={styles.sessionCard}
                    onClick={() => selectSearchSession(hit.sessionId)}
                  >
                    <div className={styles.sessionCardMain}>
                      <div className={styles.sessionCardHead}>
                        <span className={styles.sessionCardTitle}>
                          <HighlightedText text={hit.title || t('untitledChat')} query={query} />
                        </span>
                        <span className={styles.matchBadge}>
                          {t('chatSearchMatchBadge', { count: hit.matchCount })}
                        </span>
                      </div>
                      {hit.previewSnippet ? (
                        <div className={styles.sessionCardSnippet}>
                          <HighlightedText text={hit.previewSnippet} query={query} />
                        </div>
                      ) : null}
                      <div className={styles.sessionCardMeta}>
                        {formatRelativeTime(hit.updatedAt)}
                        {hit.pairs.length > 0
                          ? ` · ${t('chatSearchPairCount', { count: hit.pairs.length })}`
                          : ''}
                      </div>
                    </div>
                    <span className={styles.chevron}>
                      <ChevronRightSmall />
                    </span>
                  </button>
                ))}
              </>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}
