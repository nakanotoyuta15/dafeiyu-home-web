type AttachmentDownloader = (fileId: string) => Promise<boolean>

let activeDownloader: AttachmentDownloader | null = null
const inflightDownloads = new Map<string, Promise<boolean>>()

export const registerAttachmentDownloader = (downloader: AttachmentDownloader | null): void => {
  activeDownloader = downloader
}

/** 按 fileId 归并并发请求，按需从云端懒加载缺失的历史附件 */
export const ensureRemoteAttachmentDownloaded = (fileId: string): Promise<boolean> => {
  if (!activeDownloader) {
    return Promise.resolve(false)
  }
  const existing = inflightDownloads.get(fileId)
  if (existing) {
    return existing
  }
  const downloader = activeDownloader
  const task = downloader(fileId)
    .catch(() => false)
    .finally(() => {
      if (inflightDownloads.get(fileId) === task) {
        inflightDownloads.delete(fileId)
      }
    })
  inflightDownloads.set(fileId, task)
  return task
}
