import {
  clearShareSelection,
  closeShareMode,
  openShareModal,
  selectAllShareMessages,
  useChatShareStore,
} from '../../services/chat/chatShareState.js'
import styles from './ShareSelectionBar.module.css'

export const ShareSelectionBar = ({ visibleIds }: { visibleIds: string[] }) => {
  const selectedIds = useChatShareStore((state) => state.selectedIds)
  const count = selectedIds.length
  const allSelected = visibleIds.length > 0 && count === visibleIds.length

  return (
    <div className={styles.bar}>
      <div className={styles.left}>
        <span className={styles.count}>已选 {count} 条</span>
        <button
          type="button"
          className={styles.linkBtn}
          onClick={() => (allSelected ? clearShareSelection() : selectAllShareMessages(visibleIds))}
        >
          {allSelected ? '清空' : '全选'}
        </button>
      </div>
      <div className={styles.right}>
        <button type="button" className={styles.cancelBtn} onClick={closeShareMode}>
          取消
        </button>
        <button
          type="button"
          className={styles.primaryBtn}
          disabled={count === 0}
          onClick={openShareModal}
        >
          分享 / 导出 ({count})
        </button>
      </div>
    </div>
  )
}
