/**
 * 图片显示尺寸的持久化语法:紧跟图片 Markdown 之后的属性块。
 *
 *   ![alt](path){width=600}
 *   ![alt](path){zoom=75%}
 *
 * `width` 保存显示宽度(px),高度由浏览器按原始宽高比自动等比推导;
 * `zoom` 保存竖长画布的卡片内内容缩放比例(25%–800%),卡片本身不动。
 */
import type { Text } from '@codemirror/state'

export interface ImageSizeAttr {
  /** 属性块 `{...}` 的起止位置(不含图片与属性之间的空白) */
  from: number
  to: number
  /** 显示宽度(px);属性块里没有 width 时为 null */
  width: number | null
  /** 竖长画布内容缩放比例(1 = 100%);属性块里没有 zoom 时为 null */
  zoom: number | null
}

const WIDTH_DIRECTIVE =
  /(?:^|[\s,])width\s*=\s*(?:"(\d+(?:\.\d+)?)\s*(?:px)?"|'(\d+(?:\.\d+)?)\s*(?:px)?'|(\d+(?:\.\d+)?)\s*(?:px)?)(?=$|[\s,])/i
const ZOOM_DIRECTIVE =
  /(?:^|[\s,])zoom\s*=\s*(?:"(\d+(?:\.\d+)?)\s*(?:%)?"|'(\d+(?:\.\d+)?)\s*(?:%)?'|(\d+(?:\.\d+)?)\s*(?:%)?)(?=$|[\s,])/i

export function parseImageWidthDirective(raw: string): number | null {
  const match = WIDTH_DIRECTIVE.exec(raw)
  if (!match) return null
  const value = Number(match[1] ?? match[2] ?? match[3])
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.max(1, Math.min(20000, Math.round(value)))
}

/** 解析 `{zoom=75%}`;返回内部使用的比例(0.25–8),非法返回 null */
export function parseImageZoomDirective(raw: string): number | null {
  const match = ZOOM_DIRECTIVE.exec(raw)
  if (!match) return null
  const value = Number(match[1] ?? match[2] ?? match[3])
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.min(8, Math.max(0.25, value / 100))
}

/** 图片语法结束位置 imageTo 之后紧邻的尺寸属性块;没有或非法时返回 null */
export function imageSizeAttr(doc: Text, imageTo: number): ImageSizeAttr | null {
  if (imageTo < 0 || imageTo > doc.length) return null
  const line = doc.lineAt(imageTo)
  const rest = doc.sliceString(imageTo, line.to)
  const match = /^[ \t]*(\{[^{}\n]*\})/.exec(rest)
  if (!match) return null
  const block = match[1] ?? ''
  const body = block.slice(1, -1)
  const width = parseImageWidthDirective(body)
  const zoom = parseImageZoomDirective(body)
  if (width == null && zoom == null) return null
  const from = imageTo + (match[0].length - block.length)
  return { from, to: from + block.length, width, zoom }
}

export function formatImageWidthDirective(width: number): string {
  return `{width=${Math.max(1, Math.round(width))}}`
}

/** 组合尺寸属性块;两项都为空(或 zoom 为 100%)时返回 null 表示不需要属性块 */
export function formatImageSizeDirective(attrs: {
  width?: number | null
  zoom?: number | null
}): string | null {
  const parts: string[] = []
  if (attrs.width != null) parts.push(`width=${Math.max(1, Math.round(attrs.width))}`)
  if (attrs.zoom != null && Math.abs(attrs.zoom - 1) > 0.005) {
    // 保留一位小数:整数百分比来回换算会差出 1~2px
    const pct = Math.round(attrs.zoom * 1000) / 10
    parts.push(`zoom=${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`)
  }
  return parts.length > 0 ? `{${parts.join(' ')}}` : null
}
