import { useState } from 'react'
import { useTheme } from '../../app/theme.js'
import {
  closeShareModal,
  closeShareMode,
  setShareIncludeThinking,
  useChatShareStore,
} from '../../services/chat/chatShareState.js'
import { exportMarkdownZipBundle } from '../../services/chat/exportMarkdownBundle.js'
import {
  buildShareHtml,
  downloadBlob,
  extractSelectedMessages,
  formatShareMarkdown,
  formatShareText,
  sanitizeExportFilename,
} from '../../services/chat/exportShare.js'
import { renderShareImageBlob } from '../../services/chat/renderShareImage.js'
import { useChatStore } from '../../services/chat/store.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import styles from './ChatShareModal.module.css'

export const ChatShareModal = () => {
  const modalOpen = useChatShareStore((state) => state.modalOpen)
  const sessionId = useChatShareStore((state) => state.sessionId)
  const selectedIds = useChatShareStore((state) => state.selectedIds)
  const includeThinking = useChatShareStore((state) => state.includeThinking)
  const sessionCache = useChatStore((state) => state.sessionCache)
  const theme = useTheme()
  const [renderingImage, setRenderingImage] = useState(false)
  const [bundlingZip, setBundlingZip] = useState(false)

  if (!modalOpen || !sessionId) {
    return null
  }

  const session = sessionCache[sessionId]
  if (!session) {
    return null
  }

  const visibleMessages = getVisibleMessages(session)
  const selectedMessages = extractSelectedMessages(visibleMessages, selectedIds)
  const title = session.title || '新对话'
  const isDark = theme === 'dark'

  const finishDownload = (blob: Blob, ext: string) => {
    downloadBlob(blob, sanitizeExportFilename(title, ext))
    showToast(`已导出 .${ext} 文件`)
  }

  const onExportMarkdown = () => {
    const content = formatShareMarkdown(title, selectedMessages, { includeThinking })
    finishDownload(new Blob([content], { type: 'text/markdown;charset=utf-8' }), 'md')
  }

  const onExportMarkdownBundle = async () => {
    if (bundlingZip) {
      return
    }
    setBundlingZip(true)
    try {
      const result = await exportMarkdownZipBundle(title, selectedMessages, { includeThinking })
      downloadBlob(result.blob, result.filename)
      if (result.missingImageCount > 0) {
        showToast(
          `已导出图文包（含 ${result.imageCount} 张图片，${result.missingImageCount} 张本地无原件）`
        )
      } else {
        showToast(
          result.imageCount > 0
            ? `已导出图文包（含 ${result.imageCount} 张图片）`
            : '已导出 Markdown 图文包（当前选中消息无图片）'
        )
      }
    } catch {
      showToast('导出图文包失败，请重试')
    } finally {
      setBundlingZip(false)
    }
  }

  const onExportText = () => {
    const content = formatShareText(title, selectedMessages, { includeThinking })
    finishDownload(new Blob([content], { type: 'text/plain;charset=utf-8' }), 'txt')
  }

  const onExportHtml = () => {
    const html = buildShareHtml(title, selectedMessages, { includeThinking, dark: isDark })
    finishDownload(new Blob([html], { type: 'text/html;charset=utf-8' }), 'html')
  }

  const onPreviewHtml = () => {
    const html = buildShareHtml(title, selectedMessages, { includeThinking, dark: isDark })
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
    const popup = window.open(url, '_blank', 'noopener,noreferrer')
    if (!popup) {
      showToast('浏览器拦截了新窗口，请改为下载分享页 (.html)')
    }
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  const onExportImage = async () => {
    if (renderingImage) {
      return
    }
    setRenderingImage(true)
    try {
      const blob = await renderShareImageBlob(title, selectedMessages, {
        includeThinking,
        dark: isDark,
      })
      finishDownload(blob, 'png')
    } catch {
      showToast('生成对话图片失败，请尝试导出 Markdown 或 HTML')
    } finally {
      setRenderingImage(false)
    }
  }

  return (
    <Modal
      title="分享与导出对话"
      onClose={closeShareModal}
    >
      <div className={styles.body}>
        <div className={styles.summary}>
          <span className={styles.summaryTitle}>{title}</span>
          <span className={styles.summaryCount}>已选 {selectedMessages.length} 条消息</span>
        </div>

        <label className={styles.toggleRow}>
          <span>包含思考过程</span>
          <input
            type="checkbox"
            checked={includeThinking}
            onChange={(event) => setShareIncludeThinking(event.target.checked)}
          />
        </label>

        <div className={styles.grid}>
          <button
            type="button"
            className={`${styles.card} ${styles.cardFull}`}
            disabled={bundlingZip}
            onClick={() => void onExportMarkdownBundle()}
          >
            <span className={styles.cardBadge}>.ZIP 图文包</span>
            <span className={styles.cardTitle}>
              {bundlingZip ? '正在打包图文...' : '导出 Markdown 图文包（推荐）'}
            </span>
            <span className={styles.cardDesc}>
              内含 .md 文档与 assets/ 图片目录，解压后用 Typora / Obsidian 可直接看图
            </span>
          </button>

          <button type="button" className={styles.card} onClick={onExportMarkdown}>
            <span className={styles.cardBadge}>.MD</span>
            <span className={styles.cardTitle}>导出 Markdown</span>
            <span className={styles.cardDesc}>保留标题与格式，适合笔记整理</span>
          </button>

          <button type="button" className={styles.card} onClick={onExportText}>
            <span className={styles.cardBadge}>.TXT</span>
            <span className={styles.cardTitle}>导出纯文本</span>
            <span className={styles.cardDesc}>简洁无符号，适合直接复制粘贴</span>
          </button>

          <button
            type="button"
            className={styles.card}
            disabled={renderingImage}
            onClick={() => void onExportImage()}
          >
            <span className={styles.cardBadge}>.PNG</span>
            <span className={styles.cardTitle}>
              {renderingImage ? '正在生成图片...' : '保存对话长图'}
            </span>
            <span className={styles.cardDesc}>离线高清长图，适配当前主题</span>
          </button>

          <button type="button" className={styles.card} onClick={onExportHtml}>
            <span className={styles.cardBadge}>.HTML</span>
            <span className={styles.cardTitle}>离线分享网页</span>
            <span className={styles.cardDesc}>双击即可像官网一样独立浏览</span>
          </button>
        </div>

        <div className={styles.footerActions}>
          <button type="button" className={styles.secondaryBtn} onClick={onPreviewHtml}>
            预览分享网页
          </button>
          <button
            type="button"
            className={styles.doneBtn}
            onClick={() => {
              closeShareModal()
              closeShareMode()
            }}
          >
            完成并退出选择
          </button>
        </div>

        <p className={styles.hint}>
          本应用为纯本地架构，不将对话上传至第三方服务器；生成的 HTML 分享页可发给他人离线打开查看。
        </p>
      </div>
    </Modal>
  )
}
