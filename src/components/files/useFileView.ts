import { useEffect, useState } from 'react'
import { getFileViewType, isImage } from '../../services/attachments.js'
import { loadFile } from '../../services/chat/db.js'
import { ensureRemoteAttachmentDownloaded } from '../../services/sync/attachmentLoader.js'
import { SYNC_FILE_READY_EVENT } from '../../services/sync/events.js'

const createViewUrl = (original: Blob, type: string) => {
  const blob = original.slice(0, original.size, type || 'application/octet-stream')
  if (type !== 'image/svg+xml') {
    return URL.createObjectURL(blob)
  }
  // SVG 缩略图用 data: 地址，单独打开图片时也与应用隔离。
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

/** 草稿传 File，已发送的附件传 IndexedDB 原件 ID。 */
export const useFileView = (source: File | string, name: string) => {
  const type = getFileViewType(name)
  const [state, setState] = useState<{ source: File | string; type: string; url: string | null }>()
  const [syncVersion, setSyncVersion] = useState(0)

  useEffect(() => {
    if (typeof source !== 'string' || typeof window === 'undefined') {
      return undefined
    }
    const onFileReady = (event: Event) => {
      const detail = (event as CustomEvent<{ fileId?: string }>).detail
      if (detail?.fileId === source) {
        setSyncVersion((v) => v + 1)
      }
    }
    window.addEventListener(SYNC_FILE_READY_EVENT, onFileReady)
    return () => {
      window.removeEventListener(SYNC_FILE_READY_EVENT, onFileReady)
    }
  }, [source])

  useEffect(() => {
    let active = true
    const loadOriginal = async (): Promise<Blob | undefined> => {
      if (typeof source !== 'string') {
        return source
      }
      const local = await loadFile(source)
      if (local) {
        return local
      }
      const downloaded = await ensureRemoteAttachmentDownloaded(source)
      if (!active || !downloaded) {
        return undefined
      }
      return loadFile(source)
    }
    const pending = loadOriginal()
      .then((blob) => (active && blob ? createViewUrl(blob, type) : null))
      .catch(() => null)
    void pending.then((url) => {
      if (active) {
        setState({ source, type, url })
      }
    })
    return () => {
      active = false
      void pending.then((url) => {
        if (url?.startsWith('blob:')) {
          URL.revokeObjectURL(url)
        }
      })
    }
  }, [source, type, syncVersion])

  const url = state?.source === source && state.type === type ? state.url : undefined
  const image = isImage(type)
  const openInTab = type === 'application/pdf' || (image && type !== 'image/svg+xml')
  const action = openInTab ? { target: '_blank', rel: 'noreferrer' } : { download: name }
  return { url, image, link: url ? { href: url, ...action } : undefined }
}
