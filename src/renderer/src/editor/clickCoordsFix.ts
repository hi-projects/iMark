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
 *
 * 原生换算放在前面、算不出才回落到 CM 原逻辑：含隔离点的行只算一次，
 * 不用「先跑一遍会被带偏的原逻辑、再跑原生换算覆盖」。拖选时每个
 * mousemove 都会调用 posAtCoords，省掉的重复扫描在富文本行上很可观。
 */

interface PosAndSide {
  pos: number
  assoc: -1 | 1
}

/**
 * 落点所在行的 DOM 里有没有符号留白隔离点。
 *
 * 先按 Y 找到行块再查 DOM,比直接调原生 caretRangeFromPoint 便宜;没有隔离点的
 * 普通行可以直接回落到 CM 原逻辑,不用白白做一次原生命中测试 + DOM 查询。
 */
function targetLineHasGapStop(
  view: EditorView,
  coords: { x: number; y: number }
): boolean {
  try {
    const contentTop = view.contentDOM.getBoundingClientRect().top
    const y = coords.y - contentTop - view.documentPadding.top
    const block = view.lineBlockAtHeight(y)
    if (!block || block.height <= 0 || block.to <= block.from) return false
    // 用行内第一个字符之后的位置取 DOM,避免 side=1 在行首落到上一行末尾
    const dom = view.domAtPos(block.from + 1, -1)
    const el = dom.node.nodeType === 1 ? (dom.node as Element) : dom.node.parentElement
    return !!el?.closest('.cm-line')?.querySelector('.cm-md-symbol-gap-stop')
  } catch {
    return false
  }
}

function refinedPosAtCoords(
  view: EditorView,
  coords: { x: number; y: number }
): PosAndSide | null {
  if (view.textDirection !== Direction.LTR) return null
  if (!targetLineHasGapStop(view, coords)) return null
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
          const refined = refinedPosAtCoords(view, coords)
          if (refined) return refined.pos
          return origAt(coords, precise as false)
        }
        raw.posAndSideAtCoords = (coords, precise = true) => {
          const refined = refinedPosAtCoords(view, coords)
          if (refined) return refined
          return origSide(coords, precise as false)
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
