/**
 * 图片显示尺寸的持久化语法:紧跟图片 Markdown 之后的属性块。
 *
 *   ![alt](path){width=600}
 *
 * 只保存宽度(px),高度由浏览器按原始宽高比自动等比推导。
 * 例如在渲染态悬浮滚轮缩放后,把实际渲染宽度写回文档,下次打开仍是这个大小。
 */
import type { Text } from '@codemirror/state'

export interface ImageSizeAttr {
  /** 属性块 `{...}` 的起止位置(不含图片与属性之间的空白) */
  from: number
  to: number
  width: number
}

const WIDTH_DIRECTIVE =
  /(?:^|[\s,])width\s*=\s*(?:"(\d+(?:\.\d+)?)\s*(?:px)?"|'(\d+(?:\.\d+)?)\s*(?:px)?'|(\d+(?:\.\d+)?)\s*(?:px)?)(?=$|[\s,])/i

export function parseImageWidthDirective(raw: string): number | null {
  const match = WIDTH_DIRECTIVE.exec(raw)
  if (!match) return null
  const value = Number(match[1] ?? match[2] ?? match[3])
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.max(1, Math.min(20000, Math.round(value)))
}

/** 图片语法结束位置 imageTo 之后紧邻的尺寸属性块;没有或非法时返回 null */
export function imageSizeAttr(doc: Text, imageTo: number): ImageSizeAttr | null {
  if (imageTo < 0 || imageTo > doc.length) return null
  const line = doc.lineAt(imageTo)
  const rest = doc.sliceString(imageTo, line.to)
  const match = /^[ \t]*(\{[^{}\n]*\})/.exec(rest)
  if (!match) return null
  const block = match[1] ?? ''
  const width = parseImageWidthDirective(block.slice(1, -1))
  if (width == null) return null
  const from = imageTo + (match[0].length - block.length)
  return { from, to: from + block.length, width }
}

export function formatImageWidthDirective(width: number): string {
  return `{width=${Math.max(1, Math.round(width))}}`
}
