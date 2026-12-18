import { Direction, EditorView, ViewPlugin } from '@codemirror/view'

/**
 * 修正含符号留白隔离点的行上「坐标 → 文档位置」的换算。
 *
 * 符号留白（`cm-md-symbol-gap-*`）旁放了零宽的隔离 widget
 * （`SymbolGapStopWidget`）防止输入法预编辑文字钻进符号的 span。但
 * CodeMirror 的 InlineCoordsScan 用子 tile 数量二分查找，行内夹着零长
 * widget / cm-widgetBuffer + 列表圆点的零高 rect 时，二分会被带偏：
 * 点在符号左边的任意文字上都会落到符号前一个位置（点击/拖选都到不了
 * 前面的字）。这里在 view 的坐标查询上包一层，仅对含隔离点的行改用
 * 浏览器原生的 `caretRangeFromPoint` + `posAtDOM` 求位置，其余行/块
 * widget 仍走 CodeMirror 原逻辑。
 */

interface PosAndSide {
  pos: number
  assoc: -1 | 1
}

function refinePos(
  view: EditorView,
  coords: { x: number; y: number },
  original: PosAndSide | null
): PosAndSide | null {
  if (!original) return null
  if (view.textDirection !== Direction.LTR) return null
  const doc = view.contentDOM.ownerDocument as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  if (typeof doc.caretRangeFromPoint !== 'function') return null
  let range: Range | null
  try {
    range = doc.caretRangeFromPoint(coords.x, coords.y)
  } catch {
    return null
  }
  if (!range) return null
  const node = range.startContainer
  if (node.nodeType !== 3) return null
  const parent = node.parentElement
  if (!parent || !view.contentDOM.contains(parent)) return null
  const lineEl = parent.closest<HTMLElement>('.cm-line')
  if (!lineEl || !lineEl.querySelector('.cm-md-symbol-gap-stop')) return null
  // 列表圆点、块 / 行内 widget 内部有自己的点击语义，保持 CM 原映射
  if (parent.closest('.cm-md-widget, .cm-widgetBuffer, .cm-md-symbol-gap-stop')) {
    return null
  }
  let pos: number
  try {
    pos = view.posAtDOM(node, range.startOffset)
  } catch {
    return null
  }
  if (!Number.isFinite(pos)) return null
  const line = view.state.doc.lineAt(pos)
  let assoc: -1 | 1 = 1
  if (pos >= line.to) {
    assoc = -1
  } else {
    const next = view.coordsAtPos(pos, 1)
    if (next && coords.x > (next.left + next.right) / 2) assoc = -1
  }
  return { pos, assoc }
}

export function clickCoordsFix() {
  return ViewPlugin.fromClass(
    class {
      private readonly restore: () => void
      constructor(view: EditorView) {
        const origAt = view.posAtCoords.bind(view)
        const origSide = view.posAndSideAtCoords.bind(view)
        const raw = view as unknown as {
          posAtCoords: (coords: { x: number; y: number }, precise?: boolean) => number | null
          posAndSideAtCoords: (
            coords: { x: number; y: number },
            precise?: boolean
          ) => PosAndSide | null
        }
        raw.posAtCoords = (coords, precise = true) => {
          const original = origAt(coords, precise as false)
          if (original == null) return original
          const refined = refinePos(view, coords, { pos: original, assoc: 1 })
          return refined ? refined.pos : original
        }
        raw.posAndSideAtCoords = (coords, precise = true) => {
          const original = origSide(coords, precise as false)
          const refined = refinePos(view, coords, original)
          return refined ?? original
        }
        this.restore = () => {
          const props = view as unknown as Record<string, unknown>
          delete props.posAtCoords
          delete props.posAndSideAtCoords
        }
      }
      destroy(): void {
        this.restore()
      }
    }
  )
}
