/**
 * 编辑器选区背景层。
 *
 * CodeMirror 自带的 drawSelection 用文字的字体内容盒(Range.getClientRects)
 * 拼选区矩形;正文/代码的行高被「行间距」撑大后,内容盒只占行盒中间一小条:
 *   - 选中整行(含行尾换行)时,首行选区从内容盒顶开始,向下延伸半个行间空隙,
 *     于是选区底色上面贴着字、下面多出一截,看起来上窄下宽不均匀;
 *   - 只选中一行里的一段文字时,选区只包住内容盒,同样比行盒偏小。
 *
 * 这里保留 drawSelection()(光标层、隐藏原生选区仍由它负责),把它的选区层用
 * CSS 隐藏,自己画一层:矩形仍借用 RectangleMarker 算横向位置,纵向则吸附到
 * 所在视觉行的行盒边界。吸附规则是「离哪条边界近就贴哪条」——内容盒边 / 相邻
 * 两行之间的中点都比另一侧边界更靠近本行边界,吸附后相邻选区正好首尾相接,
 * 既不留缝也不重叠(选区半透明,重叠会变深)。
 */

import type { Extension } from '@codemirror/state'
import {
  RectangleMarker,
  drawSelection,
  layer,
  type EditorView,
  type LayerMarker,
  type ViewUpdate
} from '@codemirror/view'

interface RowBox {
  top: number
  bottom: number
}

/** pos 所在行的 DOM 元素 */
function lineElementAt(view: EditorView, pos: number): HTMLElement | null {
  try {
    const { node } = view.domAtPos(pos, 1)
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement
    return el?.closest<HTMLElement>('.cm-line') ?? null
  } catch {
    return null
  }
}

/**
 * y(相对 contentDOM 顶边,与 RectangleMarker.top 同一坐标系)所在的视觉行行盒。
 *
 * 行元素的高度包含块间距 padding(挂在行上的 padding-top / padding-bottom),
 * 不属于行盒本身,先扣掉。折行后的长行由多个等高视觉行组成,按行高切分;
 * 行内夹杂高公式 / 图片等导致各行不等高(除不尽)时返回 null,该选区退回原样。
 */
function rowBoxAt(
  view: EditorView,
  contentRect: DOMRect,
  paddingTop: number,
  y: number
): RowBox | null {
  const block = view.lineBlockAtHeight(y - paddingTop)
  if (!block || block.height <= 0) return null
  const lineEl = lineElementAt(view, block.from)
  if (!lineEl) return null
  const rect = lineEl.getBoundingClientRect()
  const style = getComputedStyle(lineEl)
  const padTop = parseFloat(style.paddingTop) || 0
  const padBottom = parseFloat(style.paddingBottom) || 0
  const top = rect.top - contentRect.top + padTop
  const bottom = rect.bottom - contentRect.top - padBottom
  if (!(bottom > top)) return null
  const lineHeight = parseFloat(style.lineHeight)
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return { top, bottom }
  const rows = (bottom - top) / lineHeight
  if (rows <= 1.35) return { top, bottom }
  const count = Math.round(rows)
  // 折行后的行高应是行高的整数倍;段落首末行带 text-box-trim 会少掉半份行距,
  // 除不尽时不要猜(猜错会把选区拉到错误的视觉行),退回原矩形。
  if (count < 2 || Math.abs(bottom - top - count * lineHeight) > 0.75) return null
  const index = Math.min(count - 1, Math.max(0, Math.floor((y - top) / lineHeight)))
  const rowTop = top + index * lineHeight
  return { top: rowTop, bottom: rowTop + lineHeight }
}

function nearestBoundary(y: number, box: RowBox): number {
  return Math.abs(y - box.top) <= Math.abs(y - box.bottom) ? box.top : box.bottom
}

/** 把一个选区矩形的上下边吸附到所在视觉行的行盒边界 */
function normalizeMarker(
  view: EditorView,
  contentRect: DOMRect,
  paddingTop: number,
  marker: RectangleMarker
): LayerMarker {
  const top = marker.top
  const bottom = marker.top + marker.height
  const topBox = rowBoxAt(view, contentRect, paddingTop, top)
  const bottomBox = rowBoxAt(view, contentRect, paddingTop, bottom)
  if (!topBox || !bottomBox) return marker
  const nextTop = nearestBoundary(top, topBox)
  const nextBottom = nearestBoundary(bottom, bottomBox)
  if (!(nextBottom - nextTop > 0)) return marker
  return new RectangleMarker(
    'cm-selectionBackground',
    marker.left,
    nextTop,
    marker.width,
    nextBottom - nextTop
  )
}

function selectionMarkers(view: EditorView): LayerMarker[] {
  const contentRect = view.contentDOM.getBoundingClientRect()
  const paddingTop = view.documentPadding.top
  const markers: LayerMarker[] = []
  for (const range of view.state.selection.ranges) {
    if (range.empty) continue
    for (const marker of RectangleMarker.forRange(view, 'cm-selectionBackground', range)) {
      markers.push(normalizeMarker(view, contentRect, paddingTop, marker))
    }
  }
  return markers
}

export function drawSelectionAligned(): Extension {
  /*
   * drawSelection() 依次返回五项:[选区配置, 光标层, 选区层, 隐藏原生选区,
   * 原生选区标记]。前两项、后两项照旧保留,只去掉第三项(自带的选区层),
   * 换成下面自己画的层 —— 不能只是 CSS 隐藏它,否则 DOM 里仍留着一份旧几何
   * 的选区矩形,测距 / 取色 / 辅助技术都会看到两份。
   */
  const parts = drawSelection() as unknown as unknown[]
  const kept = Array.isArray(parts) && parts.length === 5
    ? parts.filter((_, index) => index !== 2)
    : parts
  return [
    ...((Array.isArray(kept) ? kept : [kept]) as Extension[]),
    layer({
      above: false,
      class: 'cm-selectionLayer',
      markers: selectionMarkers,
      update(update: ViewUpdate): boolean {
        return update.docChanged || update.selectionSet || update.viewportChanged
      }
    })
  ]
}
