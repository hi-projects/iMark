import { EditorSelection, Prec } from '@codemirror/state'
import { Direction, EditorView, RectangleMarker, layer, type LayerMarker } from '@codemirror/view'

/**
 * 选区矩形按「行盒」画,而不是按文字内容的行内盒画。
 *
 * CodeMirror 的 drawSelection 取 `coordsAtPos` 的矩形当选区高度:
 * 文字范围返回的是字形内容高度(约 15px),行尾/缩进的空白范围返回的更宽,
 * 两者放在同一行上对不齐;相邻两行之间还会留出半份行距的缝。iMark 里
 * 代码块、公式源码这些行盒较高,问题尤其明显。
 *
 * 这里接管选区图层:水平位置和分段仍由 CodeMirror 的 RectangleMarker 算,
 * 只把每个矩形的上/下边吸附到所在行的行盒(行元素的内容区,不含块间距
 * padding 与 border)。每一行都覆盖整个行盒,相邻行的选区在行界处严丝合缝;
 * 跨行选区的首/尾行取各自行盒,中间行仍由整宽矩形覆盖(含块间留白——
 * 选区包含块外内容时走全文选区样式)。
 */

interface Band {
  top: number
  bottom: number
}

interface LineBands {
  contentTop: number
  bounds: Band[]
}


function px(value: string): number {
  const n = parseFloat(value)
  return Number.isFinite(n) ? n : 0
}

/** 一行(可能是软换行后的多视觉行)的行盒带,视口坐标 */
function lineBands(el: HTMLElement, defaultLineHeight: number): LineBands | null {
  const rect = el.getBoundingClientRect()
  const cs = getComputedStyle(el)
  const contentTop = rect.top + px(cs.borderTopWidth) + px(cs.paddingTop)
  const contentBottom = rect.bottom - px(cs.borderBottomWidth) - px(cs.paddingBottom)
  const height = contentBottom - contentTop
  if (height <= 0.5) return null

  let lh = parseFloat(cs.lineHeight)
  if (!Number.isFinite(lh) || lh <= 0) lh = defaultLineHeight
  if (!Number.isFinite(lh) || lh <= 0) {
    return { contentTop, bounds: [{ top: contentTop, bottom: contentBottom }] }
  }

  const n = Math.max(1, Math.ceil((height - 0.1) / lh))

  /*
   * 每一行(包括软换行拆出的每个视觉行)的选区都要画成**完整行高**的
   * 行盒,不受 text-box-trim 影响。段落首/末行的 text-box-trim 只是为
   * 了收紧块间留白把半行距裁掉(单行段落 17px、首末行 23~24px、中间行
   * 30px),选区如果跟着裁,同一段正文里每行选中的框大小就不一样。
   *
   * 行元素内容区的高度 = N 个完整行高 N*lh 减去被裁掉的半行距;反推每侧
   * 裁掉多少,再把第一/最后一个视觉行盒补回完整行高。
   */
  const trimProp = (cs.getPropertyValue('text-box-trim') || '').toLowerCase()
  const trimTop =
    trimProp.includes('trim-start') ||
    trimProp.includes('trim-both') ||
    el.classList.contains('cm-md-para-trim-top')
  const trimBottom =
    trimProp.includes('trim-end') ||
    trimProp.includes('trim-both') ||
    el.classList.contains('cm-md-para-trim-bottom')
  const trims = (trimTop ? 1 : 0) + (trimBottom ? 1 : 0)
  const extra = Math.max(0, n * lh - height)
  const halfLead = trims > 0 ? extra / trims : 0
  const start = contentTop - (trimTop ? halfLead : 0)
  const end = contentBottom + (trimBottom ? halfLead : 0)

  const bounds: Band[] = []
  let y = start
  for (let i = 0; i < n; i++) {
    const next = i === n - 1 ? end : Math.min(end, y + lh)
    if (next > y + 0.5) bounds.push({ top: y, bottom: next })
    y = next
  }
  return { contentTop: start, bounds }
}

interface LineGeom {
  left: number
  right: number
  bounds: Band[]
}

interface Geometry {
  bands: Band[]
  byLine: Map<number, LineGeom>
  widgetLines: Set<number>
}

function collectGeometry(view: EditorView): Geometry {
  const bands: Band[] = []
  const byLine = new Map<number, LineGeom>()
  const widgetLines = new Set<number>()
  const doc = view.state.doc
  const lines = view.contentDOM.querySelectorAll<HTMLElement>('.cm-line')
  for (const el of lines) {
    const info = lineBands(el, view.defaultLineHeight)
    const bounds = info ? info.bounds : []
    if (bounds.length) bands.push(...bounds)
    const isWidget = /(?:^|\s)cm-md-[^\s]*(?:host|void)(?:\s|$)/.test(el.className)
    try {
      const pos = view.posAtDOM(el, 0)
      const num = doc.lineAt(pos).number
      if (isWidget) widgetLines.add(num)
      const rect = el.getBoundingClientRect()
      byLine.set(num, { left: rect.left, right: rect.right, bounds })
    } catch {
      /* 视口之外 / 已卸载的行 */
    }
  }
  bands.sort((a, b) => a.top - b.top)
  return { bands, byLine, widgetLines }
}

function overlapLength(a: Band, top: number, bottom: number): number {
  return Math.max(0, Math.min(a.bottom, bottom) - Math.max(a.top, top))
}

function adjustMarker(
  marker: RectangleMarker,
  bands: Band[],
  baseTop: number,
  className: string
): LayerMarker[] {
  if (marker.width === null) return [marker]
  const vTop = marker.top + baseTop
  const vBottom = vTop + marker.height
  if (marker.height <= 0.5) return [marker]

  // 找出与这个矩形有实际重叠的行盒
  let maxBand: Band | null = null
  let maxOverlap = 0
  for (const b of bands) {
    const o = overlapLength(b, vTop, vBottom)
    if (o > maxOverlap) {
      maxOverlap = o
      maxBand = b
    }
  }
  /*
   * 1. 单行上的片段(单行选区、跨行选区的首/尾片段):整个矩形落在同一个
   *    行盒里(允许 CodeMirror 中点校正带来的 ±4px 越界),直接铺满该行盒。
   */
  const center = (vTop + vBottom) / 2
  const inMax = maxBand !== null && center >= maxBand.top && center <= maxBand.bottom
  if (maxBand && inMax && vTop >= maxBand.top - 4 && vBottom <= maxBand.bottom + 4) {
    const newTop = maxBand.top
    const newBottom = maxBand.bottom
    if (Math.abs(newTop - vTop) < 0.01 && Math.abs(newBottom - vBottom) < 0.01) return [marker]
    return [new RectangleMarker(className, marker.left, newTop - baseTop, marker.width, newBottom - newTop)]
  }

  /*
   * 2. 跨行选区的中间整宽矩形:CodeMirror 用一个整块矩形铺满首尾之间,
   *    会把块间距 padding / 被收紧的结构空行也一起染色(表现为行间多出一
   *    截莫名其妙的选区)。这里只保留**完整落在矩形范围内**的行盒,按行盒
   *    逐段画;紧挨着的行盒合并成一块,行盒之间的结构留白不染色。矩形范围
   *    内一个完整行盒都没有(例如从上一行行尾拖到下一行行首,中间只是
   *    结构空行)时整块丢弃。
   */
  const covered: Band[] = []
  for (const b of bands) {
    if (b.top >= vTop - 1 && b.bottom <= vBottom + 1) covered.push(b)
  }
  if (covered.length === 0) return []
  const merged: Band[] = []
  for (const b of covered) {
    const last = merged[merged.length - 1]
    if (last && Math.abs(last.bottom - b.top) < 0.5) last.bottom = b.bottom
    else merged.push({ top: b.top, bottom: b.bottom })
  }
  return merged.map(
    b => new RectangleMarker(className, marker.left, b.top - baseTop, marker.width, b.bottom - b.top)
  )
}

const lineBoxSelectionLayer = layer({
  above: false,
  class: 'cm-selectionLayer',
  update(update) {
    return update.docChanged || update.selectionSet || update.viewportChanged
  },
  markers(view) {
    const ranges = view.state.selection.ranges
    let any = false
    for (const r of ranges) {
      if (!r.empty) {
        any = true
        break
      }
    }
    if (!any) return []
    const sRect = view.scrollDOM.getBoundingClientRect()
    const baseLeft =
      (view.textDirection === Direction.LTR
        ? sRect.left
        : sRect.right - view.scrollDOM.clientWidth * view.scaleX) -
      view.scrollDOM.scrollLeft * view.scaleX
    const baseTop = sRect.top - view.scrollDOM.scrollTop * view.scaleY
    const { bands, byLine, widgetLines } = collectGeometry(view)
    const markers: LayerMarker[] = []
    const doc = view.state.doc
    /*
     * 选区逐行展开成「该行内真正被选中的字符区间」再画:
     *   - 整行都被选中:铺满该行行盒的整宽(与原来的整行选区一致,左边距 /
     *     代码块留白对齐都靠它);
     *   - 只选中行内一段(含行尾空格):按实际字符的水平范围画,不把换行符
     *     画成行尾整宽色块;
     *   - 换行符本身不画,结构空行不画。
     * 渲染态块级 widget(宿主行 / void 行)仍交回 CodeMirror 原有整块选区逻辑。
     */
    const push = (list: readonly RectangleMarker[]): void => {
      for (const m of list) {
        for (const adjusted of adjustMarker(m, bands, baseTop, 'cm-selectionBackground')) {
          markers.push(adjusted)
        }
      }
    }
    for (const r of ranges) {
      if (r.empty) continue
      const first = doc.lineAt(r.from).number
      const last = doc.lineAt(r.to).number
      let fallback = false
      for (let n = first; n <= last; n++) {
        if (widgetLines.has(n)) {
          fallback = true
          break
        }
      }
      if (fallback) {
        push(RectangleMarker.forRange(view, 'cm-selectionBackground', r))
        continue
      }
      for (let n = first; n <= last; n++) {
        const line = doc.line(n)
        const from = Math.max(r.from, line.from)
        const to = Math.min(r.to, line.to)
        if (to <= from) continue
        if (from === line.from && to === line.to) {
          const geom = byLine.get(n)
          if (geom) {
            for (const b of geom.bounds) {
              markers.push(
                new RectangleMarker(
                  'cm-selectionBackground',
                  geom.left - baseLeft,
                  b.top - baseTop,
                  geom.right - geom.left,
                  b.bottom - b.top
                )
              )
            }
          }
          continue
        }
        push(
          RectangleMarker.forRange(
            view,
            'cm-selectionBackground',
            EditorSelection.range(from, to)
          )
        )
      }
    }
    return markers
  }
})

/**
 * 光标图层:与 CodeMirror drawSelection 的光标部分一致(光标仍按文字行盒画),
 * 因为 drawSelection() 会把选区图层一起装上,而选区由这里自己画。
 */
const cursorLayer = layer({
  above: true,
  class: 'cm-cursorLayer',
  markers(view) {
    const cursors: LayerMarker[] = []
    const ranges = view.state.selection.ranges
    for (const r of ranges) {
      const prim = r === view.state.selection.main
      const className = prim ? 'cm-cursor cm-cursor-primary' : 'cm-cursor cm-cursor-secondary'
      const cursor = r.empty ? r : EditorSelection.cursor(r.head, r.assoc)
      for (const piece of RectangleMarker.forRange(view, className, cursor)) cursors.push(piece)
    }
    return cursors
  },
  update(update, dom) {
    if (update.transactions.some(tr => tr.selection)) {
      dom.style.animationName = dom.style.animationName === 'cm-blink' ? 'cm-blink2' : 'cm-blink'
    }
    return update.docChanged || update.selectionSet
  },
  mount(dom) {
    dom.style.animationDuration = '1200ms'
  }
})

/** 隐藏浏览器原生选区与光标,交给图层绘制(与 drawSelection 的做法一致) */
const hideNativeSelection = Prec.highest(
  EditorView.theme({
    '.cm-line': {
      '& ::selection, &::selection': { backgroundColor: 'transparent !important' },
      caretColor: 'transparent !important'
    },
    '.cm-content': {
      caretColor: 'transparent !important',
      '& :focus': {
        caretColor: 'initial !important',
        '&::selection, & ::selection': { backgroundColor: 'Highlight !important' }
      }
    }
  })
)

/**
 * 替代 drawSelection():光标图层 + 按行盒绘制的选区图层 + 原生选区隐藏。
 */
export function lineBoxSelection() {
  return [cursorLayer, lineBoxSelectionLayer, hideNativeSelection]
}
