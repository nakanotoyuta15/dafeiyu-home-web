import { getMessageAnswerText, getMessageThinkingText } from './exportShare.js'
import type { Message } from './types.js'

type Palette = {
  bg: string
  card: string
  border: string
  title: string
  sub: string
  text: string
  userBubble: string
  userText: string
  thinkBg: string
  thinkText: string
  accent: string
}

const LIGHT_PALETTE: Palette = {
  bg: '#f2f4f8',
  card: '#ffffff',
  border: 'rgba(15, 23, 42, 0.08)',
  title: '#111827',
  sub: '#6b7280',
  text: '#1f2937',
  userBubble: '#e8effe',
  userText: '#111827',
  thinkBg: '#f3f4f6',
  thinkText: '#52525b',
  accent: '#4d6bfe',
}

const DARK_PALETTE: Palette = {
  bg: '#0f1012',
  card: '#1a1b1e',
  border: 'rgba(255, 255, 255, 0.1)',
  title: '#f4f4f5',
  sub: '#a1a1aa',
  text: '#e4e4e7',
  userBubble: '#24324e',
  userText: '#f4f4f5',
  thinkBg: '#25262b',
  thinkText: '#a1a1aa',
  accent: '#6b8aff',
}

const FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'

const wrapText = (ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] => {
  const result: string[] = []
  const paragraphs = text.replaceAll('\r\n', '\n').split('\n')
  for (const para of paragraphs) {
    if (!para) {
      result.push('')
      continue
    }
    let line = ''
    for (const ch of para) {
      const candidate = line + ch
      if (ctx.measureText(candidate).width > maxWidth && line.length > 0) {
        result.push(line)
        line = ch
      } else {
        line = candidate
      }
    }
    if (line) {
      result.push(line)
    }
  }
  return result
}

const drawRoundedRect = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) => {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + w - r, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + r)
  ctx.lineTo(x + w, y + h - r)
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
  ctx.lineTo(x + r, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

type LayoutBlock =
  | {
      kind: 'user'
      lines: string[]
      bubbleW: number
      bubbleH: number
      y: number
    }
  | {
      kind: 'assistant'
      thinkLines: string[]
      answerLines: string[]
      thinkH: number
      answerH: number
      y: number
    }

const MAX_CANVAS_HEIGHT = 15_000

/** 客户端离线渲染对话长图（PNG Blob），兼容深浅色主题与 Android 保存。 */
export const renderShareImageBlob = async (
  title: string,
  messages: Message[],
  {
    includeThinking = false,
    dark = false,
  }: {
    includeThinking?: boolean
    dark?: boolean
  } = {}
): Promise<Blob> => {
  const palette = dark ? DARK_PALETTE : LIGHT_PALETTE
  const width = 750
  const outerPad = 24
  const cardX = outerPad
  const cardW = width - outerPad * 2
  const innerPad = 28
  const contentW = cardW - innerPad * 2
  const userMaxW = Math.floor(contentW * 0.84)
  const lineH = 26
  const thinkLineH = 22

  const measureCanvas = document.createElement('canvas')
  const mctx = measureCanvas.getContext('2d')
  if (!mctx) {
    throw new Error('无法初始化画布')
  }

  mctx.font = `bold 24px ${FONT_STACK}`
  const titleLines = wrapText(mctx, title.trim() || '大肥鱼之家对话', contentW)
  const headerH = 28 + titleLines.length * 32 + 26 + 18

  const blocks: LayoutBlock[] = []
  let y = outerPad + headerH + 20

  for (const message of messages) {
    if (message.role === 'user') {
      const filesSuffix =
        message.files.length > 0
          ? `\n${message.files.map((f) => `[附件: ${f.name}]`).join(' ')}`
          : ''
      const raw = `${message.content.trim()}${filesSuffix}`.trim() || ' '
      mctx.font = `16px ${FONT_STACK}`
      const lines = wrapText(mctx, raw, userMaxW - 28)
      const widest = lines.reduce((max, line) => Math.max(max, mctx.measureText(line).width), 0)
      const bubbleW = Math.min(userMaxW, Math.max(84, Math.ceil(widest) + 28))
      const bubbleH = lines.length * lineH + 22
      blocks.push({ kind: 'user', lines, bubbleW, bubbleH, y })
      y += 22 + bubbleH + 22
    } else {
      let thinkLines: string[] = []
      let thinkH = 0
      if (includeThinking) {
        const thinking = getMessageThinkingText(message)
        if (thinking) {
          mctx.font = `13px ${FONT_STACK}`
          thinkLines = wrapText(mctx, thinking, contentW - 28)
          thinkH = thinkLines.length * thinkLineH + 34
        }
      }
      const answer = getMessageAnswerText(message) || ' '
      mctx.font = `16px ${FONT_STACK}`
      const answerLines = wrapText(mctx, answer, contentW)
      const answerH = answerLines.length * lineH
      blocks.push({ kind: 'assistant', thinkLines, answerLines, thinkH, answerH, y })
      y += 22 + (thinkH > 0 ? thinkH + 12 : 0) + answerH + 24
    }
  }

  const footerH = 58
  const rawHeight = y + footerH + outerPad
  const clipped = rawHeight > MAX_CANVAS_HEIGHT
  const totalHeight = Math.min(rawHeight, MAX_CANVAS_HEIGHT)
  const scale = totalHeight > 9000 ? 1.5 : 2

  const canvas = document.createElement('canvas')
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(totalHeight * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('无法创建绘图上下文')
  }
  ctx.scale(scale, scale)

  // 背景与主卡片
  ctx.fillStyle = palette.bg
  ctx.fillRect(0, 0, width, totalHeight)

  const cardH = totalHeight - outerPad * 2
  drawRoundedRect(ctx, cardX, outerPad, cardW, cardH, 20)
  ctx.fillStyle = palette.card
  ctx.fill()
  ctx.strokeStyle = palette.border
  ctx.lineWidth = 1
  ctx.stroke()

  // 顶部标题栏
  let cursorY = outerPad + 30
  ctx.fillStyle = palette.title
  ctx.font = `bold 24px ${FONT_STACK}`
  ctx.textBaseline = 'top'
  for (const line of titleLines) {
    ctx.fillText(line, cardX + innerPad, cursorY)
    cursorY += 32
  }
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const dateText = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  ctx.fillStyle = palette.sub
  ctx.font = `13px ${FONT_STACK}`
  ctx.fillText(`大肥鱼之家 · ${dateText} · 共 ${messages.length} 条消息`, cardX + innerPad, cursorY + 6)

  // 顶部分隔线
  ctx.strokeStyle = palette.border
  ctx.beginPath()
  ctx.moveTo(cardX + innerPad, outerPad + headerH)
  ctx.lineTo(cardX + cardW - innerPad, outerPad + headerH)
  ctx.stroke()

  // 绘制消息块
  for (const block of blocks) {
    if (block.y > totalHeight - footerH) {
      break
    }
    if (block.kind === 'user') {
      ctx.fillStyle = palette.sub
      ctx.font = `12px ${FONT_STACK}`
      const roleW = ctx.measureText('我').width
      ctx.fillText('我', cardX + cardW - innerPad - roleW, block.y)

      const bx = cardX + cardW - innerPad - block.bubbleW
      const by = block.y + 20
      drawRoundedRect(ctx, bx, by, block.bubbleW, block.bubbleH, 14)
      ctx.fillStyle = palette.userBubble
      ctx.fill()

      ctx.fillStyle = palette.userText
      ctx.font = `16px ${FONT_STACK}`
      block.lines.forEach((line, idx) => {
        ctx.fillText(line, bx + 14, by + 11 + idx * lineH)
      })
    } else {
      ctx.fillStyle = palette.accent
      ctx.font = `600 12px ${FONT_STACK}`
      ctx.fillText('大肥鱼', cardX + innerPad, block.y)

      let msgY = block.y + 22
      if (block.thinkH > 0) {
        drawRoundedRect(ctx, cardX + innerPad, msgY, contentW, block.thinkH, 10)
        ctx.fillStyle = palette.thinkBg
        ctx.fill()
        ctx.fillStyle = palette.thinkText
        ctx.font = `600 12px ${FONT_STACK}`
        ctx.fillText('思考过程', cardX + innerPad + 14, msgY + 10)
        ctx.font = `13px ${FONT_STACK}`
        block.thinkLines.forEach((line, idx) => {
          ctx.fillText(line, cardX + innerPad + 14, msgY + 28 + idx * thinkLineH)
        })
        msgY += block.thinkH + 12
      }

      ctx.fillStyle = palette.text
      ctx.font = `16px ${FONT_STACK}`
      block.answerLines.forEach((line, idx) => {
        ctx.fillText(line, cardX + innerPad, msgY + idx * lineH)
      })
    }
  }

  // 底部分隔线与角标
  const footerLineY = totalHeight - outerPad - footerH
  ctx.strokeStyle = palette.border
  ctx.beginPath()
  ctx.moveTo(cardX + innerPad, footerLineY)
  ctx.lineTo(cardX + cardW - innerPad, footerLineY)
  ctx.stroke()

  ctx.fillStyle = palette.sub
  ctx.font = `12px ${FONT_STACK}`
  const footerText = clipped
    ? '大肥鱼之家 · 内容过长已自动截断，完整内容请导出 Markdown 或 HTML'
    : '大肥鱼之家 · 由本地离线生成'
  const fw = ctx.measureText(footerText).width
  ctx.fillText(footerText, cardX + (cardW - fw) / 2, footerLineY + 22)

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob)
      } else {
        reject(new Error('生成图片失败'))
      }
    }, 'image/png')
  })
}
