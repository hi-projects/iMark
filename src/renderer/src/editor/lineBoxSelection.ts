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
  left: number
  right: number
  contentTop: number
  bounds: Band[]
}


function px(value: string): number {
  const n = parseFloat(value)
  return Number.isFinite(n) ? n : 0
}

interface LineStyle {
  borderTop: number
  paddingTop: number
  borderBottom: number
  paddingBottom: number
  lineHeight: number
  trimTop: boolean
  trimBottom: boolean
}

/**
 * 行元素的样式度量缓存:
 * 拖选时每一帧都重画选区,但换行 / 行距 / 裁边 / padding 在光标拖选的同一份
 * 布局里不会变;getComputedStyle 是每帧每个可见行都要付的固定成本。按
 * (doc, cmTile, className, 高度, 布局代次) 缓存,布局 / 类名 / 文档变化即失效。
 */
let geometryEpoch = 0
const lineStyleCache = new WeakMap<
  HTMLElement,
  { doc: unknown; tile: unknown; epoch: number; className: string; height: number; style: LineStyle }
>()

function lineStyleOf(el: HTMLElement, rect: DOMRect, doc: unknown): LineStyle {
  const tile = (el as unknown as { cmTile?: unknown }).cmTile
  const className = el.className
  const hit = lineStyleCache.get(el)
  if (
    hit &&
    hit.doc === doc &&
    hit.tile === tile &&
    hit.epoch === geometryEpoch &&
    hit.className === className &&
    Math.abs(hit.height - rect.height) < 0.01
  ) {
    return hit.style
  }
  const cs = getComputedStyle(el)
  const trimProp = (cs.getPropertyValue('text-box-trim') || '').toLowerCase()
  const style: LineStyle = {
    borderTop: px(cs.borderTopWidth),
    paddingTop: px(cs.paddingTop),
    borderBottom: px(cs.borderBottomWidth),
    paddingBottom: px(cs.paddingBottom),
    lineHeight: parseFloat(cs.lineHeight),
    trimTop:
      trimProp.includes('trim-start') ||
      trimProp.includes('trim-both') ||
      el.classList.contains('cm-md-para-trim-top'),
    trimBottom:
      trimProp.includes('trim-end') ||
      trimProp.includes('trim-both') ||
      el.classList.contains('cm-md-para-trim-bottom')
  }
  lineStyleCache.set(el, { doc, tile, epoch: geometryEpoch, className, height: rect.height, style })
  return style
}

/** 一行(可能是软换行后的多视觉行)的行盒带,视口坐标 */
function lineBands(
  el: HTMLElement,
  defaultLineHeight: number,
  doc: unknown
): LineBands {
  const rect = el.getBoundingClientRect()
  const style = lineStyleOf(el, rect, doc)
  const left = rect.left
  const right = rect.right
  const contentTop = rect.top + style.borderTop + style.paddingTop
  const contentBottom = rect.bottom - style.borderBottom - style.paddingBottom
  const height = contentBottom - contentTop
  if (height <= 0.5) return { left, right, contentTop, bounds: [] }

  let lh = style.lineHeight
  if (!Number.isFinite(lh) || lh <= 0) lh = defaultLineHeight
  if (!Number.isFinite(lh) || lh <= 0) {
    return { left, right, contentTop, bounds: [{ top: contentTop, bottom: contentBottom }] }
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
  const trimTop = style.trimTop
  const trimBottom = style.trimBottom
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
  return { left, right, contentTop: start, bounds }
}

interface LineGeom {
  left: number
  right: number
  bounds: Band[]
}

interface Geometry {
  /** 按需量某一行(首次调用才读 rect/样式并计算行盒带) */
  lineGeom(n: number): LineGeom | null
  /** 全部可见行的行盒带(仅 widget 行回退 CM 整块选区时需要) */
  allBands(): Band[]
  widgetLines: Set<number>
}

/**
 * DOM 行元素 → 行号缓存。
 *
 * 拖选时每一帧都会重算选区图层,但可见行的 DOM 元素与行号在同一次文档版本里
 * 不变;按 (doc, cmTile) 缓存,避免每个 mousemove 都对 40 个可见行重跑
 * posAtDOM。文档变化(Tile 重建)或元素被复用给别的行时自动失效。
 */
const lineNumberCache = new WeakMap<
  HTMLElement,
  { doc: unknown; tile: unknown; num: number }
>()

function cachedLineNumber(view: EditorView, el: HTMLElement, doc: EditorView['state']['doc']): number {
  const tile = (el as unknown as { cmTile?: unknown }).cmTile
  const hit = lineNumberCache.get(el)
  if (hit && hit.doc === doc && hit.tile === tile) return hit.num
  const num = doc.lineAt(view.posAtDOM(el, 0)).number
  lineNumberCache.set(el, { doc, tile, num })
  return num
}

function collectGeometry(view: EditorView): Geometry {
  const widgetLines = new Set<number>()
  const elByNum = new Map<number, HTMLElement>()
  const doc = view.state.doc
  const lines = view.contentDOM.querySelectorAll<HTMLElement>('.cm-line')
  for (const el of lines) {
    const isWidget = /(?:^|\s)cm-md-[^\s]*(?:host|void)(?:\s|$)/.test(el.className)
    try {
      const num = cachedLineNumber(view, el, doc)
      if (isWidget) widgetLines.add(num)
      elByNum.set(num, el)
    } catch {
      /* 视口之外 / 已卸载的行 */
    }
  }
  const geomCache = new Map<number, LineGeom | null>()
  let allBandsCache: Band[] | null = null
  return {
    lineGeom(n) {
      if (geomCache.has(n)) return geomCache.get(n) ?? null
      const el = elByNum.get(n)
      if (!el) {
        geomCache.set(n, null)
        return null
      }
      const info = lineBands(el, view.defaultLineHeight, doc)
      const geom = { left: info.left, right: info.right, bounds: info.bounds }
      geomCache.set(n, geom)
      return geom
    },
    allBands() {
      if (allBandsCache) return allBandsCache
      const bands: Band[] = []
      for (const el of elByNum.values()) {
        const info = lineBands(el, view.defaultLineHeight, doc)
        if (info.bounds.length) bands.push(...info.bounds)
      }
      bands.sort((a, b) => a.top - b.top)
      allBandsCache = bands
      return bands
    },
    widgetLines
  }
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
    if (update.docChanged || update.viewportChanged || update.geometryChanged) {
      geometryEpoch += 1
    }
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
    const geom = collectGeometry(view)
    const { widgetLines } = geom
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
    const push = (list: readonly RectangleMarker[], bands: Band[]): void => {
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
        push(RectangleMarker.forRange(view, 'cm-selectionBackground', r), geom.allBands())
        continue
      }
      for (let n = first; n <= last; n++) {
        const line = doc.line(n)
        const from = Math.max(r.from, line.from)
        const to = Math.min(r.to, line.to)
        if (to <= from) continue
        if (from === line.from && to === line.to) {
          const lineGeom = geom.lineGeom(n)
          if (lineGeom) {
            for (const b of lineGeom.bounds) {
              markers.push(
                new RectangleMarker(
                  'cm-selectionBackground',
                  lineGeom.left - baseLeft,
                  b.top - baseTop,
                  lineGeom.right - lineGeom.left,
                  b.bottom - b.top
                )
              )
            }
          }
          continue
        }
        const lineGeom = geom.lineGeom(n)
        push(
          RectangleMarker.forRange(
            view,
            'cm-selectionBackground',
            EditorSelection.range(from, to)
          ),
          lineGeom ? lineGeom.bounds : []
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
