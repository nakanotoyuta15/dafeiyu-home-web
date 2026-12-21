import { loadFile } from './db.js'
import { formatShareMarkdown, sanitizeExportFilename } from './exportShare.js'
import { writeArchive } from './history/zipWriter.js'
import type { Message } from './types.js'

const MIME_EXT_MAP: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
}

/** 为 Markdown 相对路径生成安全且唯一的图片文件名 */
export const buildUniqueAssetFilename = (
  rawName: string,
  mimeType: string,
  usedNames: Set<string>
): string => {
  const safeBase = rawName
    .trim()
    .replaceAll(/[\\/:*?"<>|#[\]()\s\r\n]+/g, '_')
    .replaceAll(/_+/g, '_')
    .replaceAll(/^_+|_+$/g, '')
    .slice(0, 64)

  const fallbackExt = MIME_EXT_MAP[mimeType.toLowerCase()] ?? '.png'
  const dotIndex = safeBase.lastIndexOf('.')
  let stem = (dotIndex > 0 ? safeBase.slice(0, dotIndex) : safeBase).replaceAll(/^_+|_+$/g, '') || 'image'
  let ext = dotIndex > 0 ? safeBase.slice(dotIndex).toLowerCase() : fallbackExt
  if (!/^\.[a-z0-9]{1,8}$/.test(ext)) {
    stem = safeBase.replaceAll(/^_+|_+$/g, '') || 'image'
    ext = fallbackExt
  }

  let candidate = `${stem}${ext}`
  let counter = 2
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${stem}-${counter}${ext}`
    counter += 1
  }
  usedNames.add(candidate.toLowerCase())
  return candidate
}

export type MarkdownZipBundleResult = {
  blob: Blob
  filename: string
  imageCount: number
  missingImageCount: number
}

/** 将所选对话与本地图片原件打包为标准 Markdown 图文 ZIP 包 */
export const exportMarkdownZipBundle = async (
  title: string,
  messages: Message[],
  options: { includeThinking?: boolean; exportedAt?: Date } = {}
): Promise<MarkdownZipBundleResult> => {
  const imagePaths: Record<string, string> = {}
  const missingImageIds = new Set<string>()
  const usedNames = new Set<string>()
  const processedIds = new Set<string>()
  const entries: { name: string; blob: Blob }[] = []

  for (const message of messages) {
    if (message.role !== 'user') {
      continue
    }
    for (const file of message.files) {
      if (!file.isImage || processedIds.has(file.id)) {
        continue
      }
      processedIds.add(file.id)
      const blob = await loadFile(file.id)
      if (!blob) {
        missingImageIds.add(file.id)
        continue
      }
      const assetName = buildUniqueAssetFilename(file.name, blob.type || file.mimeType, usedNames)
      const relPath = `assets/${assetName}`
      imagePaths[file.id] = relPath
      entries.push({ name: relPath, blob })
    }
  }

  const exportedAt = options.exportedAt ?? new Date()
  const mdContent = formatShareMarkdown(title, messages, {
    includeThinking: options.includeThinking,
    exportedAt,
    imagePaths,
    missingImageIds,
  })
  const mdFilename = sanitizeExportFilename(title, 'md', exportedAt)
  entries.unshift({
    name: mdFilename,
    blob: new Blob([mdContent], { type: 'text/markdown;charset=utf-8' }),
  })

  const zipBlob = await writeArchive(entries)
  return {
    blob: zipBlob,
    filename: sanitizeExportFilename(title, 'zip', exportedAt),
    imageCount: Object.keys(imagePaths).length,
    missingImageCount: missingImageIds.size,
  }
}
