/**
 * 编辑公式时的浮动预览。
 *
 * 光标进入 $...$ / $$...$$ 后,wysiwyg 会把公式翻回源码态(不翻就没法改)。
 * 这里在源码的右侧(放不下时退到下方/上方)浮一块 KaTeX 实时预览:改一个字,
 * 预览跟着变,不用把光标移出公式才能看到结果。
 *
 * 与 wysiwyg/widgets.ts 的 MathWidget 保持同一套 KaTeX 选项(html 输出、信任关闭、
 * 语法错误由 KaTeX 自己标红),这样预览与渲染态长得一致。
 */

import { syntaxTree } from '@codemirror/language'
import type { SyntaxNode } from '@lezer/common'
import type { Extension } from '@codemirror/state'
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view'
import katex from 'katex'
import { mathForKatex, mathSource } from './math'
import { fillEquationNumbers, mathNumbering } from './mathNumbering'
import { getPendingFence } from './pendingFence'

/** 源码与预览之间、预览与编辑区边缘之间的距离(px) */
const GAP = 10
const EDGE = 8

interface MathHit {
  /** 公式节点(含前后 $ 标记)在文档里的范围 */
  from: number
  to: number
  /** 不带 $ 标记的 TeX 源码 */
  tex: string
  display: boolean
}

/** 三种公式节点:行内 $...$、段落内的 $$...$$、块解析器产出的行首 $$...$$ */
function isMathNode(name: string): boolean {
  return name === 'InlineMath' || name === 'DisplayMath' || name === 'MathBlock'
}

/** 光标所在的公式节点 */
function mathAtCursor(view: EditorView): MathHit | null {
  const state = view.state
  const head = state.selection.main.head
  const tree = syntaxTree(state)
  /*
   * 光标恰好贴在节点边界时,bias 决定 resolveInner 落到节点里还是外。
   * wysiwyg 那边把「贴着 $」也算在公式内(touches 是闭区间),这里两个方向都试,
   * 免得在公式首尾出现「源码态却没有预览」的空档。
   */
  const pending = getPendingFence(state)
  for (const bias of [-1, 1] as const) {
    let node = tree.resolveInner(head, bias)
    while (node.parent && !isMathNode(node.name)) {
      node = node.parent
    }
    if (!isMathNode(node.name)) continue
    if (head < node.from || head > node.to) continue
    /*
     * 刚敲出来的 `$$` 先按普通文本显示(见 editor/pendingFence.ts),这时
     * 块解析器已经把下面的正文吞进 MathContent —— 不跳过的话预览会把
     * 后面一整段正文当 TeX 渲染出来。
     */
    if (node.name === 'MathBlock' && pending !== null) {
      const first = node.firstChild
      if (first && first.name === 'MathMark' && state.doc.lineAt(first.from).from === pending) continue
    }
    const tex = mathSource(state.doc, node)
    if (!tex.trim()) continue
    return { from: node.from, to: node.to, tex, display: node.name !== 'InlineMath' }
  }
  return null
}

/** 一个盒子的屏幕坐标 */
interface Box {
  left: number
  right: number
  top: number
  bottom: number
}

/**
 * 一条文档行在屏幕上实际占到的文字矩形。
 *
 * 开了自动换行后,一条源码行会折成好几段。`coordsAtPos(line.from/to)` 只给出
 * 首段起点和末段终点,中间更宽的那几段量不到 —— 预览会以为右侧空着,正好压
 * 在折行后的源码上。这里用 Range 把每一段折行的文字矩形都取出来。
 */
function lineTextBoxes(view: EditorView, pos: number): Box[] {
  const dom = view.domAtPos(pos)
  const node = dom.node
  const host = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  const line = host?.closest('.cm-line')
  if (!line) return []
  const range = document.createRange()
  range.selectNodeContents(line)
  const out: Box[] = []
  for (const r of Array.from(range.getClientRects())) {
    if (r.width > 0 && r.height > 0) {
      out.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom })
    }
  }
  return out
}

/** 公式源码在屏幕上的包围盒;逐行、逐折行取文字矩形,多行公式才不会算偏 */
function sourceBox(view: EditorView, hit: MathHit): Box | null {
  const doc = view.state.doc
  let left = Infinity
  let right = -Infinity
  let top = Infinity
  let bottom = -Infinity
  const expand = (b: Box): void => {
    left = Math.min(left, b.left)
    right = Math.max(right, b.right)
    top = Math.min(top, b.top)
    bottom = Math.max(bottom, b.bottom)
  }
  const fromEndpoints = (from: number, to: number): void => {
    const a = view.coordsAtPos(from)
    const b = view.coordsAtPos(to)
    if (a) expand({ left: a.left, right: a.right, top: a.top, bottom: a.bottom })
    if (b) expand({ left: b.left, right: b.right, top: b.top, bottom: b.bottom })
  }
  if (hit.display) {
    // 块级公式可能跨多条源码行,每条源码行还可能折行:逐段量
    const first = doc.lineAt(hit.from).number
    const last = doc.lineAt(hit.to).number
    for (let n = first; n <= last; n++) {
      const line = doc.line(n)
      const boxes = lineTextBoxes(view, line.from)
      if (boxes.length) boxes.forEach(expand)
      else fromEndpoints(line.from, line.to)
    }
  } else {
    fromEndpoints(hit.from, hit.to)
  }
  if (!isFinite(left)) return null
  return { left, right, top, bottom }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max))
}

/** 文档里是否可能含有公式定界符(没有时不必每键查语法树) */
function hasMathMarker(text: string): boolean {
  return text.includes('$') || text.includes('\\[') || text.includes('\\(')
}

const mathPreviewPlugin = ViewPlugin.fromClass(
  class {
    private readonly el: HTMLElement
    /** 当前文档是否出现过公式定界符;false 时可跳过 cursorInMath 的语法树查询 */
    private mayHaveMath: boolean
    /** 当前预览的公式(文档一变位置就可能变,滚动时靠它重算坐标) */
    private hit: MathHit | null = null
    /** 上一次真正渲染的源码;光移光标不重渲染 KaTeX */
    private rendered: { tex: string; display: boolean } | null = null
    private scrollRaf = 0
    private refreshTimer: ReturnType<typeof setTimeout> | undefined
    /** 浮层当前是否处于隐藏态(display:none),避免每次选区变化都重写 style */
    private hiddenBox = true

    constructor(readonly view: EditorView) {
      this.mayHaveMath = hasMathMarker(view.state.doc.toString())
      this.el = document.createElement('div')
      this.el.className = 'cm-md-math-preview'
      this.el.setAttribute('aria-hidden', 'true')
      this.el.style.display = 'none'
      view.dom.appendChild(this.el)
      this.scheduleRefresh()
      // 滚动不产生事务(视口没跨出可见区时),预览得自己跟着源码走
      view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true })
      window.addEventListener('resize', this.onScroll)
    }

    update(update: ViewUpdate): void {
      if (update.docChanged && !this.mayHaveMath) {
        update.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
          if (!this.mayHaveMath && hasMathMarker(inserted.toString())) this.mayHaveMath = true
        })
      }
      if (
        update.docChanged ||
        update.selectionSet ||
        update.focusChanged ||
        update.viewportChanged
      ) {
        if (this.needsRefresh(update)) this.scheduleRefresh()
      }
    }

    /** 当前光标是否落在某个公式节点里(只查语法树,不读布局、不渲染 KaTeX) */
    private cursorInMath(): boolean {
      const state = this.view.state
      const head = state.selection.main.head
      const tree = syntaxTree(state)
      for (const bias of [-1, 1] as const) {
        let node: SyntaxNode | null = tree.resolveInner(head, bias)
        while (node.parent && !isMathNode(node.name)) node = node.parent
        if (isMathNode(node.name) && head >= node.from && head <= node.to) return true
      }
      return false
    }

    /**
     * 没有公式在附近时不必排刷新:普通文档里每一次按键/光标移动之前都会
     * setTimeout(0) 再写一遍 style,白白增加定时器与样式重算。
     */
    private needsRefresh(update: ViewUpdate): boolean {
      if (!this.view.hasFocus) return !this.hiddenBox || this.hit !== null
      if (this.hit !== null) return true
      if (!this.mayHaveMath) return false
      if (
        !update.docChanged &&
        !update.selectionSet &&
        !update.focusChanged &&
        !update.viewportChanged
      ) {
        return false
      }
      return this.cursorInMath()
    }

    private showBox(): void {
      if (!this.hiddenBox) return
      this.hiddenBox = false
      this.el.style.display = 'block'
      this.el.style.visibility = 'hidden'
    }

    private hideBox(): void {
      if (this.hiddenBox) return
      this.hiddenBox = true
      this.el.style.visibility = 'hidden'
      this.el.style.display = 'none'
    }

    destroy(): void {
      this.view.scrollDOM.removeEventListener('scroll', this.onScroll)
      window.removeEventListener('resize', this.onScroll)
      if (this.scrollRaf) cancelAnimationFrame(this.scrollRaf)
      clearTimeout(this.refreshTimer)
      this.el.remove()
    }

    /**
     * update() 跑在 CodeMirror 的事务里,此刻 coordsAtPos() 会报
     * "Reading the editor layout isn't allowed during an update" 并把扩展打崩。
     * 推到本轮更新结束后的任务里再做(顺带合并同一轮里的多次变化)。
     */
    private scheduleRefresh(): void {
      if (this.refreshTimer !== undefined) return
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = undefined
        this.refresh()
      }, 0)
    }

    private readonly onScroll = (): void => {
      if (this.scrollRaf) return
      this.scrollRaf = requestAnimationFrame(() => {
        this.scrollRaf = 0
        this.reposition()
      })
    }

    /** 文档/选区变了:重新找公式、必要时重渲染 */
    private refresh(): void {
      // 焦点离开编辑器(点设置、切窗口)时不该留一个悬空预览
      const hit = this.view.hasFocus ? mathAtCursor(this.view) : null
      this.hit = hit
      this.el.style.visibility = 'hidden'
      if (!hit) {
        // 只藏 visibility 在某些合成层上会留下「幽灵」副本(看起来像多了一个
        // 公式块、点它却没反应)。整块从绘制树里拿掉才稳。
        this.hideBox()
        return
      }
      this.showBox()
      if (this.rendered?.tex !== hit.tex || this.rendered.display !== hit.display) {
        this.render(hit)
      }
      this.place(hit)
    }

    /** 只滚动了:内容没变,按旧位置重算坐标 */
    private reposition(): void {
      const hit = this.hit
      this.el.style.visibility = 'hidden'
      if (!hit) {
        this.hideBox()
        return
      }
      this.showBox()
      this.place(hit)
    }

    private render(hit: MathHit): void {
      this.el.classList.remove('cm-md-math-preview-error')
      try {
        katex.render(mathForKatex(hit.tex, hit.display), this.el, {
          displayMode: hit.display,
          throwOnError: false,
          output: 'html',
          trust: false
        })
      } catch {
        // MathWidget 同款兜底:KaTeX 自己都抛了,至少把源码露出来
        this.el.textContent = hit.display ? `$${hit.tex}$$` : `$${hit.tex}$`
        this.el.classList.add('cm-md-math-preview-error')
      }
      /*
       * 编号与正文走同一套全文编号(见 editor/mathNumbering.ts)。不写的话,
       * 浮层里的公式会显示 (1),而且它的 .eqn-num 混在 body 级的 CSS 计数器
       * 里,还可能把别处的编号带偏。
       */
      if (hit.display) {
        const { starts } = mathNumbering(this.view.state)
        fillEquationNumbers(this.el, starts.get(hit.from) ?? 1)
      }
      this.rendered = { tex: hit.tex, display: hit.display }
    }

    /**
     * 优先放右侧;右边放不下放下方,再放上方 / 左侧。
     *
     * 关键是**不能压住源码**:多行公式的源码行往往铺满正文栏,右侧放不下、上下
     * 又不够高时,旧实现会把卡片 clamp 进编辑区左上角,正好盖住正在编辑的源码。
     * 四个方向都放不下、或者无论如何都会与源码相交时,宁可不显示预览。
     */
    private place(hit: MathHit): void {
      const box = sourceBox(this.view, hit)
      if (!box) return
      const pane = this.view.dom.getBoundingClientRect()
      // 公式已经滚出编辑区(或本来就在视口外):没有参照物,不显示
      if (box.bottom < pane.top || box.top > pane.bottom) {
        this.hideBox()
        return
      }

      const w = this.el.offsetWidth
      const h = this.el.offsetHeight
      const minX = pane.left + EDGE
      const maxX = Math.max(minX, pane.right - EDGE - w)
      const minY = pane.top + EDGE
      const maxY = Math.max(minY, pane.bottom - EDGE - h)
      const clampX = (x: number): number => clamp(x, minX, maxX)
      const clampY = (y: number): number => clamp(y, minY, maxY)

      let x: number | null = null
      let y: number | null = null
      if (box.right + GAP + w <= pane.right - EDGE) {
        // 右侧:与源码只可能在水平方向相邻,纵向随便夹
        x = box.right + GAP
        y = clampY(box.top)
      } else if (box.bottom + GAP + h <= pane.bottom - EDGE) {
        x = clampX(box.left)
        y = box.bottom + GAP
      } else if (box.top - GAP - h >= pane.top + EDGE) {
        x = clampX(box.left)
        y = box.top - GAP - h
      } else if (box.left - GAP - w >= pane.left + EDGE) {
        x = box.left - GAP - w
        y = clampY(box.top)
      }
      if (x === null || y === null) {
        // 四个方向都没有不压住源码的位置:让源码保持完整可见更重要
        this.hideBox()
        return
      }
      this.el.style.left = `${Math.round(x)}px`
      this.el.style.top = `${Math.round(y)}px`
      /*
       * 只有比卡片宽、确实要横向滚动时才让卡片接收指针事件 —— 否则滚动条
       * 根本收不到鼠标(pointer-events:none),看得到却拖不动。拖滚动条本身
       * 不会让编辑器失焦(实测),所以预览不会在拖动途中消失;窄公式则保持
       * 穿透,不挡住背后编辑区的点击。
       */
      this.el.classList.toggle(
        'cm-md-math-preview-scrollable',
        this.el.scrollWidth - this.el.clientWidth > 1
      )
      this.el.style.visibility = 'visible'
    }
  }
)

export function mathPreview(): Extension {
  return mathPreviewPlugin
}
