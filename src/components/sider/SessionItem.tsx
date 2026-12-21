import clsx from 'clsx'
import { memo, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  IconEditOutline16,
  IconEllipsisOutline16,
  IconPinOffOutline16,
  IconPinOutline16,
  IconTrashOutline16,
} from '../base/icons.js'
import { renameSession, selectSession, setSessionPinned } from '../../services/chat/store.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { IconButton } from '../base/IconButton.js'
import { Menu } from '../base/Menu.js'
import { closeMobileSider } from './mobileSiderState.js'
import styles from './SessionItem.module.css'

const LONG_PRESS_MS = 420
const LONG_PRESS_MOVE_PX = 10

export const SessionItem = memo(function SessionItem({
  session,
  active,
  onDelete,
}: {
  session: SessionSummary
  active: boolean
  onDelete: () => void
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const startPointRef = useRef<{ x: number; y: number } | null>(null)
  const suppressClickRef = useRef(false)
  const displayTitle = session.title || t('untitledChat')
  const isPinned = Boolean(session.pinned)

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
    startPointRef.current = null
  }

  if (editing) {
    const finish = (title: string) => {
      setEditing(false)
      if (title.trim() && title.trim() !== displayTitle) {
        renameSession(session.id, title.trim())
      }
    }
    return (
      <input
        className={styles.renameInput}
        defaultValue={displayTitle}
        autoFocus
        onFocus={(event) => event.target.select()}
        onBlur={(event) => finish(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            finish(event.currentTarget.value)
          } else if (event.key === 'Escape') {
            setEditing(false)
          }
        }}
      />
    )
  }

  return (
    <div
      className={clsx(styles.item, active && styles.active, menuOpen && styles.menuOpen)}
      onPointerDown={(event) => {
        if (event.button !== 0 || (event.target as HTMLElement).closest(`.${styles.action}`)) {
          return
        }
        clearLongPress()
        suppressClickRef.current = false
        startPointRef.current = { x: event.clientX, y: event.clientY }
        longPressTimerRef.current = setTimeout(() => {
          longPressTimerRef.current = null
          suppressClickRef.current = true
          setMenuOpen(true)
          if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            navigator.vibrate(10)
          }
        }, LONG_PRESS_MS)
      }}
      onPointerMove={(event) => {
        const start = startPointRef.current
        if (!start) {
          return
        }
        if (
          Math.abs(event.clientX - start.x) > LONG_PRESS_MOVE_PX ||
          Math.abs(event.clientY - start.y) > LONG_PRESS_MOVE_PX
        ) {
          clearLongPress()
        }
      }}
      onPointerUp={clearLongPress}
      onPointerCancel={clearLongPress}
      onPointerLeave={clearLongPress}
      onContextMenu={(event) => {
        event.preventDefault()
        clearLongPress()
        setMenuOpen(true)
      }}
      onClick={() => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false
          return
        }
        if (menuOpen) {
          setMenuOpen(false)
          return
        }
        selectSession(session.id)
        closeMobileSider()
      }}
    >
      {isPinned ? (
        <span className={styles.pinBadge} aria-hidden="true">
          <IconPinOutline16 />
        </span>
      ) : null}
      <div className={styles.title}>{displayTitle}</div>
      <div className={styles.action} onClick={(event) => event.stopPropagation()}>
        <Menu
          open={menuOpen}
          onOpenChange={setMenuOpen}
          options={[
            {
              key: 'rename',
              label: t('sessionItemMenuRenameOption'),
              icon: <IconEditOutline16 />,
              onSelect: () => setEditing(true),
            },
            {
              key: 'pin',
              label: t(isPinned ? 'sessionItemMenuUnpinOption' : 'sessionItemMenuPinOption'),
              icon: isPinned ? <IconPinOffOutline16 /> : <IconPinOutline16 />,
              onSelect: () => setSessionPinned(session.id, !isPinned),
            },
            {
              key: 'delete',
              label: t('delete'),
              icon: <IconTrashOutline16 />,
              danger: true,
              onSelect: onDelete,
            },
          ]}
        >
          {({ toggle }) => (
            <IconButton icon={<IconEllipsisOutline16 />} aria-label={t('more')} onClick={toggle} />
          )}
        </Menu>
      </div>
    </div>
  )
})
