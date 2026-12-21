import { IconMenuOutline20, IconNewChatOutline20, IconShareOutline20 } from '../base/icons.js'
import { useTranslate } from '../../i18n/index.js'
import {
  closeShareMode,
  openShareMode,
  useChatShareStore,
} from '../../services/chat/chatShareState.js'
import { newChat } from '../../services/chat/store.js'
import { IconButton } from '../base/IconButton.js'
import { SearchIcon16 } from '../search/ChatSearchModal.js'
import { openChatSearch } from '../search/chatSearchState.js'
import { openMobileSider } from '../sider/mobileSiderState.js'
import styles from './MobileHeader.module.css'

/** 移动端顶栏：左侧菜单打开侧边栏；会话页再显示标题、分享与开启新对话；右侧快捷搜索 */
export const MobileHeader = ({ title, sessionId }: { title?: string; sessionId?: string }) => {
  const t = useTranslate()
  const shareActive = useChatShareStore(
    (state) => Boolean(sessionId) && state.active && state.sessionId === sessionId
  )
  return (
    <div className={styles.header}>
      <IconButton
        size="xl"
        tone="primary"
        icon={<IconMenuOutline20 />}
        aria-label={t('expandSiderbarButton')}
        onClick={openMobileSider}
      />
      {title === undefined ? (
        <div className={styles.title} />
      ) : (
        <div className={styles.title}>{title}</div>
      )}
      {sessionId ? (
        <IconButton
          size="xl"
          tone="primary"
          icon={<IconShareOutline20 />}
          aria-label={shareActive ? '退出分享选择' : '选择对话分享'}
          onClick={() => (shareActive ? closeShareMode() : openShareMode(sessionId))}
        />
      ) : null}
      <IconButton
        size="xl"
        tone="primary"
        icon={<SearchIcon16 />}
        aria-label={t('chatSearchButton')}
        onClick={openChatSearch}
      />
      {title === undefined ? null : (
        <IconButton
          size="xl"
          tone="primary"
          icon={<IconNewChatOutline20 />}
          aria-label={t('newChat')}
          onClick={newChat}
        />
      )}
    </div>
  )
}
