import { EditorView, WidgetType } from '@codemirror/view'
import { type ChangeSet, type Line, type Text, type Transaction, type TransactionSpec } from '@codemirror/state'
import { redo, undo } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import type { SyntaxNode } from '@lezer/common'
import katex from 'katex'
import { mathForKatex } from '../math'
import { fillEquationNumbers } from '../mathNumbering'
import { renderInline } from './inline'
import { mermaidErrorMessage, renderMermaid, type MermaidTheme } from '../../services/mermaid'
import { extensionById, runExtensionCommand } from '../../services/extensionService'
import { copyRichText, copyText } from '../../utils/clipboard'
import { formatWidthsDirective, normalizeWidths } from '../../services/tableWidths'
import { formatImageSizeDirective, imageSizeAttr } from '../imageSize'
import { api } from '../../services/api'

/** 单元格对齐方式,取自 GFM 分隔行里的冒号;null = 文档没声明,交给 CSS */
export type TableAlign = 'left' | 'center' | 'right' | null

/**
 * 鼠标是不是按在元素**自己的**横向滚动条上。
 *
 * 只有真的横向溢出(滚动条可见)时才算;`offsetHeight - clientHeight` 就是
 * 横向滚动条占掉的高度(元素没有边框)。公式块 / 表格这类可横向滚动的 widget
 * 用它区分「点内容(该进源码编辑)」与「拖滚动条」。
 */
function hitsHorizontalScrollbar(el: HTMLElement, event: MouseEvent): boolean {
  if (el.scrollWidth <= el.clientWidth) return false
  const bar = el.offsetHeight - el.clientHeight
  if (bar <= 0) return false
  return event.clientY >= el.getBoundingClientRect().bottom - bar
}

/** LaTeX 公式:用 KaTeX 渲染成静态 HTML。throwOnError:false 时错误公式由 KaTeX 自己标红显示 */
export class MathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly displayMode: boolean,
    /**
     * 该块第一个自动编号(全文统一编号,见 editor/mathNumbering.ts);
     * 块里没有自动编号时填 1。必须参与 eq():同一段 TeX 出现在两个位置时
     * CodeMirror 会复用 DOM,不比较它会留下上一处的旧编号。
     */
    readonly startNo = 1
  ) {
    super()
  }

  eq(other: MathWidget): boolean {
    return (
      other.tex === this.tex &&
      other.displayMode === this.displayMode &&
      other.startNo === this.startNo
    )
  }

  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = this.displayMode
      ? 'cm-md-math cm-md-math-display cm-md-widget'
      : 'cm-md-math cm-md-math-inline cm-md-widget'
    try {
      katex.render(mathForKatex(this.tex, this.displayMode), el, {
        displayMode: this.displayMode,
        throwOnError: false,
        output: 'html',
        trust: false
      })
      // 编号由编辑器按全文顺序写入(CSS 计数器在虚拟化 DOM 里会随滚动重置)
      if (this.displayMode) fillEquationNumbers(el, this.startNo)
    } catch {
      el.textContent = this.displayMode ? `$$${this.tex}$$` : `$${this.tex}$`
      el.classList.add('cm-md-math-error')
    }
    if (this.displayMode) {
      /*
       * 公式太宽时块内会出现横向滚动条。按在滚动条上的 mousedown 不能让
       * CodeMirror 按坐标映射到源码 —— 那会立刻「点进公式」把渲染态切成源码,
       * 滚动条在拖动开始前就消失了。只拦住事件传播,不 preventDefault:
       * 浏览器自带的滚动条拖动还要继续工作。
       */
      el.addEventListener('mousedown', event => {
        if (hitsHorizontalScrollbar(el, event)) event.stopPropagation()
      })
    }
    return el
  }

  // 点击交给 CodeMirror 映射到文档位置 → 光标进入公式区间 → 自动翻回源码
  ignoreEvent(): boolean {
    return false
  }

  /**
   * 移除前把 KaTeX 子树清空。
   *
   * 公式块是可横向滚动的独立盒子;直接连内容一起移除时,部分 GPU 合成状态会
   * 把旧的绘制层留在原地(看起来多了一个点不动的公式)。先清空再让 CM 拆节点。
   */
  destroy(dom: HTMLElement): void {
    dom.replaceChildren()
  }
}

/**
 * 行内 HTML 的 `<br>`:返回一个真正的 <br> 元素。
 *
 * CM 把 inline widget 的 DOM 原样插进 .cm-line,浏览器会把它当行内换行处理 ——
 * 同一条源码行在视觉上断成两行,而文档里仍然只有一个换行符(表格单元格里
 * 换行只能这么写)。后面的字照样按 DOM Range 计算坐标,光标映射不受影响。
 */
export class HtmlBreakWidget extends WidgetType {
  eq(_other: HtmlBreakWidget): boolean {
    return true
  }

  toDOM(): HTMLElement {
    const br = document.createElement('br')
    br.className = 'cm-md-html-br'
    return br
  }

  // 点换行处要能把光标落到 <br> 的源码位置,交给 CodeMirror 处理
  ignoreEvent(): boolean {
    return false
  }
}

/** 任务复选框:点击直接改写文档中的 [ ]/[x],undo 栈自然记录 */
export class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    public pos: number,
    public len: number
  ) {
    super()
  }

  // pos 必须参与比较:若忽略 pos,文档变化后装饰虽重建但旧 DOM(携带旧 pos)被复用,点击会写错位置
  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked && other.pos === this.pos && other.len === this.len
  }

  /**
   * 文档在别处增删字符时平移自己的源码位置(普通输入快速路径用)。
   * DOM 点击处理器闭包读的是 this.pos/this.len,平移后仍然指向正确位置。
   */
  shift(changes: ChangeSet): void {
    const pos = changes.mapPos(this.pos, 1)
    const end = changes.mapPos(this.pos + this.len, -1)
    this.pos = pos
    this.len = Math.max(0, end - pos)
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = this.checked
    box.className = 'cm-md-checkbox cm-md-widget'
    box.setAttribute('aria-label', '任务')
    box.addEventListener('mousedown', e => e.preventDefault())
    box.addEventListener('click', e => {
      e.preventDefault()
      view.dispatch({
        changes: { from: this.pos, to: this.pos + this.len, insert: this.checked ? '[ ]' : '[x]' },
        // 复选框接管了点击,CodeMirror 不会自己更新选区;把光标放到复选框所在位置,
        // 否则点击前停在图片 / 公式 / 图表源码里的旧选区会让那些块一直保持源码态
        selection: { anchor: this.pos }
      })
    })
    return box
  }

  ignoreEvent(): boolean {
    return true
  }
}

/** 撤销恢复的文件由主进程异步搬回,本地图片加载失败时短暂重试几次再报错 */
const IMAGE_RETRY_LIMIT = 10
const IMAGE_RETRY_DELAY_MS = 200

/**
 * 本地 SVG 图片的绝对路径;远程 / data 图片没有可交给画布编辑的文件。
 * `resolveImageSrc` 生成的本地图片 URL 是 `imark://img/<encodeURIComponent(绝对路径)>`。
 */
function localImagePathFromSrc(src: string): string | null {
  const prefix = 'imark://img/'
  if (!src.startsWith(prefix)) return null
  try {
    return decodeURIComponent(src.slice(prefix.length))
  } catch {
    return null
  }
}

function localSvgPath(src: string): string | null {
  const path = localImagePathFromSrc(src)
  return path && /\.svg$/i.test(path) ? path : null
}

/**
 * 当前渲染态里活着的本地图片 → 重新读盘回调。
 *
 * iDraw 独立应用保存画布后磁盘文件变了,主进程 watcher 推来路径,
 * 这里让对应的 `<img>` 换查询串重新加载,不需要源码态/渲染态来回切。
 */
const localImageReloaders = new Map<string, Set<() => void>>()
let imageChangeSubscribed = false

function localImageWatchKey(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase()
}

function registerLocalImageReloader(path: string, reload: () => void): () => void {
  if (!imageChangeSubscribed) {
    imageChangeSubscribed = true
    api.onImageChanged(changed => {
      const set = localImageReloaders.get(localImageWatchKey(changed))
      if (!set) return
      for (const fn of [...set]) fn()
    })
  }
  const key = localImageWatchKey(path)
  let set = localImageReloaders.get(key)
  if (!set) {
    set = new Set()
    localImageReloaders.set(key, set)
    api.watchImage(path)
  }
  set.add(reload)
  return () => {
    const current = localImageReloaders.get(key)
    if (!current) return
    current.delete(reload)
    if (current.size === 0) {
      localImageReloaders.delete(key)
      api.unwatchImage(path)
    }
  }
}

/** 图片右上角「在画布中打开」的铅笔图标 */
const SVG_EDIT_ICON =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>'

/** 图片右上角「修改画布名称」的文件改名图标 */
const SVG_RENAME_ICON =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.659 22H18a2 2 0 0 0 2-2V8a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 14 2H6a2 2 0 0 0-2 2v9.34"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/><path d="M10.378 12.622a1 1 0 0 1 3 3.003L8.36 20.637a2 2 0 0 1-.854.506l-2.867.837a.5.5 0 0 1-.62-.62l.836-2.869a2 2 0 0 1 .506-.853z"/></svg>'

/** 图片右上角「删除画布」的垃圾桶图标 */
const SVG_DELETE_ICON =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>'

/**
 * 本地图片的加载版本号。
 *
 * 同一个路径的内容会在编辑器之外变掉(iDraw 保存画布、撤销把图片搬回来),
 * 而 Blink 的图片缓存只看 URL —— 不换 URL 的话,切回笔记/重建 widget 后
 * 拿到的仍是上一版。每次创建 `<img>` 加一个不同的版本串,强制重新读盘。
 */
let imageLoadVersion = 0

/* ---------- 画布悬浮局部放大镜(正文里本地 SVG 画布) ---------- */

const IMAGE_LOUPE_SIZE = 180
const IMAGE_LOUPE_DEFAULT_ZOOM = 3
const IMAGE_LOUPE_MIN_ZOOM = 1.5
const IMAGE_LOUPE_MAX_ZOOM = 6

/** 是否启用画布悬浮局部放大:来自 iDraw 扩展设置,默认开启 */
function canvasLoupeEnabled(): boolean {
  const raw = extensionById('idraw.canvas')?.config['idraw.canvas.loupeEnabled']
  return raw !== false
}

/** 局部放大倍数:来自 iDraw 扩展设置 idraw.canvas.loupeZoom,缺省 3 倍 */
function canvasLoupeZoom(): number {
  const raw = extensionById('idraw.canvas')?.config['idraw.canvas.loupeZoom']
  const num = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(num)) return IMAGE_LOUPE_DEFAULT_ZOOM
  return Math.min(IMAGE_LOUPE_MAX_ZOOM, Math.max(IMAGE_LOUPE_MIN_ZOOM, num))
}
let imageLoupeEl: HTMLElement | null = null
let imageLoupeDismissBound = false

function ensureImageLoupe(): HTMLElement {
  if (!imageLoupeEl || !imageLoupeEl.isConnected) {
    const el = document.createElement('div')
    el.className = 'cm-md-image-loupe'
    el.setAttribute('aria-hidden', 'true')
    document.body.appendChild(el)
    imageLoupeEl = el
  }
  if (!imageLoupeDismissBound) {
    imageLoupeDismissBound = true
    window.addEventListener('scroll', hideImageLoupe, true)
  }
  return imageLoupeEl
}

function hideImageLoupe(): void {
  if (imageLoupeEl) imageLoupeEl.style.display = 'none'
}

function showImageLoupe(img: HTMLImageElement, e: MouseEvent): void {
  if (!canvasLoupeEnabled() || !img.isConnected || img.naturalWidth <= 0) {
    hideImageLoupe()
    return
  }
  const rect = img.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) {
    hideImageLoupe()
    return
  }
  const x = e.clientX - rect.left
  const y = e.clientY - rect.top
  if (x < 0 || y < 0 || x > rect.width || y > rect.height) {
    hideImageLoupe()
    return
  }
  const src = img.currentSrc || img.src
  if (!src) {
    hideImageLoupe()
    return
  }
  const el = ensureImageLoupe()
  const size = IMAGE_LOUPE_SIZE
  const zoom = canvasLoupeZoom()
  let left = e.clientX + 40
  if (left + size > window.innerWidth - 8) left = e.clientX - size - 40
  left = Math.max(8, Math.min(left, Math.max(8, window.innerWidth - size - 8)))
  let top = e.clientY - size / 2
  top = Math.max(8, Math.min(top, Math.max(8, window.innerHeight - size - 8)))
  el.style.left = `${left}px`
  el.style.top = `${top}px`
  el.style.backgroundImage = `url("${src.replace(/"/g, '%22')}")`
  el.style.backgroundSize = `${rect.width * zoom}px ${rect.height * zoom}px`
  el.style.backgroundPosition = `${-(x * zoom - size / 2)}px ${-(y * zoom - size / 2)}px`
  el.style.display = 'block'
}

/**
 * 图片加载完成后量到的显示尺寸(含上下 margin 的 wrap 外框)。
 *
 * 源码态切回渲染态时 ImageWidget 会重新创建,`<img>` 在磁盘图片异步读回来之前
 * 是 0×0,行高先塌成一行再瞬间撑开 —— 用户看到的就是一次闪烁/跳动。记住上次
 * 的真实尺寸,新 widget 先按这个尺寸占位,加载完成后再交还给正常的 CSS 约束。
 */
const imageDisplaySizes = new Map<string, { w: number; h: number }>()

function imageDisplayKey(src: string, width: number | null): string {
  return width == null ? src : `${src}|width=${width}`
}

/**
 * 图片 widget DOM 的可变位置状态。
 *
 * 文档上方增删文字时图片前后的偏移量会变,CodeMirror 会换一个新的 ImageWidget
 * 实例;如果直接重建 DOM,`<img>` 要重新读盘,用户看到的就是「删个字画布闪一下」。
 * 这里让新实例通过 updateDOM 复用旧 DOM,只把闭包里用到的语法结束位置改掉。
 */
const imageWidgetAnchors = new WeakMap<HTMLElement, { to: number }>()

/** 图片缩放落盘后的清理回调(widget DOM 被移除时取消待提交的定时器) */
const imageZoomCleanups = new WeakMap<HTMLElement, () => void>()

let persistImageSizeChain: Promise<void> = Promise.resolve()

/**
 * 缩放尺寸写回 Markdown 后立即静默写盘(不依赖是否开启自动保存),
 * 这样下次打开、或者鼠标移走后,画布/图片都还是缩放后的大小。
 */
function persistActiveNoteToDisk(): void {
  persistImageSizeChain = persistImageSizeChain
    .then(async () => {
      const [{ activeTab }, fileService] = await Promise.all([
        import('../../stores/app'),
        import('../../services/fileService')
      ])
      const tab = activeTab()
      if (!tab || tab.kind !== 'markdown' || !tab.filePath) return
      await fileService.writeTabInPlace(tab.id, tab.filePath)
    })
    .catch(err => {
      console.error('[iMark] 保存图片缩放尺寸失败:', err)
    })
}

/**
 * 图片:光标在节点内时显示原始语法,节点外渲染真图。
 *
 * 点击渲染图统一进入源码态,并把光标固定放在图片语法末尾 —— 不再交给
 * CodeMirror 按点击坐标映射:同一张图点左边/中间/右边会落到路径里的不同
 * 位置,编辑时每次都要重新找光标。点击右侧空白区域由 build.ts 的 mousedown
 * 拦下,避免把光标落进源码末尾后面又翻回渲染态。
 */
export class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly from: number,
    readonly to: number,
    /** 文档里持久化的显示宽度(px);null = 按 CSS 默认上限显示 */
    readonly width: number | null = null,
    /** 文档里持久化的竖长画布内容缩放比例(1 = 100%);null = 默认 100% */
    readonly initialZoom: number | null = null
  ) {
    super()
  }

  eq(other: ImageWidget): boolean {
    return (
      other.src === this.src &&
      other.alt === this.alt &&
      other.from === this.from &&
      other.to === this.to &&
      other.width === this.width &&
      other.initialZoom === this.initialZoom
    )
  }

  /** 只有位置变了(文档上方被编辑):复用旧 DOM,只更新语法结束位置 */
  updateDOM(dom: HTMLElement, _view: EditorView, from: ImageWidget): boolean {
    if (
      from.src !== this.src ||
      from.alt !== this.alt ||
      from.width !== this.width ||
      from.initialZoom !== this.initialZoom
    ) {
      return false
    }
    const anchor = imageWidgetAnchors.get(dom)
    if (!anchor) return false
    anchor.to = this.to
    return true
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('span')
    wrap.className = 'cm-md-image cm-md-widget'
    const anchor = { to: this.to }
    imageWidgetAnchors.set(wrap, anchor)
    const img = document.createElement('img')
    const local = this.src.startsWith('imark://')
    const initialWidth = this.width
    const initialZoom = this.initialZoom
    if (initialWidth != null) {
      wrap.classList.add('cm-md-image-sized')
      img.style.width = `${initialWidth}px`
    }
    // 缓存过显示尺寸就先占位,避免 `<img>` 还没读完时行高塌陷再弹开
    const cachedSize = imageDisplaySizes.get(imageDisplayKey(this.src, initialWidth))
    if (cachedSize) {
      wrap.style.width = `${cachedSize.w}px`
      wrap.style.height = `${cachedSize.h}px`
    }
    const releasePlaceholder = (): void => {
      if (wrap.style.width || wrap.style.height) {
        wrap.style.width = ''
        wrap.style.height = ''
      }
    }
    // 见 imageLoadVersion:本地图片每次出现都当新内容去读
    let loadBase = local ? `${this.src}?v=${++imageLoadVersion}` : this.src
    let loadGeneration = 0
    let retries = 0
    const clearErrorLabel = (): void => {
      for (const el of wrap.querySelectorAll('.cm-md-image-error-label')) el.remove()
    }
    /** 上下结构(竖长)画布标上专用 class:卡片不铺满页宽并居中显示(见 editor.css) */
    const syncPortraitCanvas = (): void => {
      if (!wrap.classList.contains('cm-md-image-canvas')) return
      wrap.classList.toggle(
        'cm-md-image-canvas-portrait',
        img.naturalWidth > 0 && img.naturalHeight > img.naturalWidth
      )
    }
    const startLoad = (url: string, resetRetries = true): void => {
      loadGeneration += 1
      if (resetRetries) retries = 0
      loadBase = url
      img.src = url
    }
    startLoad(loadBase)
    if (this.alt) {
      img.alt = this.alt
    }
    img.addEventListener('load', () => {
      wrap.classList.add('cm-md-image-loaded')
      wrap.classList.remove('cm-md-image-error')
      clearErrorLabel()
      syncPortraitCanvas()
      releasePlaceholder()
      if (wrap.classList.contains('cm-md-image-canvas-portrait') && wrap.isConnected) {
        setupPortraitViewport()
      } else {
        teardownPortraitViewport()
      }
      // 立即量一次:后台标签 / ResizeObserver 回调迟到时也要把尺寸记下来,
      // 否则下一次从源码态切回来仍然没有占位尺寸
      if (wrap.isConnected) {
        const rect = wrap.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) {
          imageDisplaySizes.set(imageDisplayKey(this.src, initialWidth), {
            w: rect.width,
            h: rect.height
          })
        }
      }
    })
    img.addEventListener('error', () => {
      // 撤销删除时文件是异步搬回来的:本地图片在最初两秒里重试,
      // 而不是把第一次「文件还没到位」当成永久失败。加查询串是为了绕开失败缓存。
      if (local && retries < IMAGE_RETRY_LIMIT) {
        retries += 1
        const generation = loadGeneration
        const retryUrl = `${loadBase}&retry=${retries}`
        setTimeout(() => {
          if (img.isConnected && generation === loadGeneration) {
            loadGeneration += 1
            img.src = retryUrl
          }
        }, IMAGE_RETRY_DELAY_MS)
        return
      }
      releasePlaceholder()
      syncPortraitCanvas()
      teardownPortraitViewport()
      wrap.classList.add('cm-md-image-error')
      clearErrorLabel()
      const label = document.createElement('span')
      label.className = 'cm-md-image-error-label'
      label.textContent = this.alt || this.src
      wrap.appendChild(label)
    })
    wrap.appendChild(img)

    /*
     * 渲染态悬浮滚轮缩放:图片(包括 .svg 画布)按实际渲染尺寸等比放大/缩小,
     * 不是 transform 叠在正文上面。改的是 img 的布局宽高并放开 max-width/max-height,
     * 后面的正文会正常让出空间;CodeMirror 通过 ResizeObserver 重新量行高。
     *
     * 缩放结果不是临时预览:滚轮停下/鼠标移出时把宽度写回图片后的
     * `{width=...}` 属性并立即静默写盘,下次打开仍是这个大小;源码态也能看到/编辑它。
     */
    const zoomBadge = document.createElement('span')
    zoomBadge.className = 'cm-md-image-zoom-badge'
    zoomBadge.setAttribute('aria-hidden', 'true')
    wrap.appendChild(zoomBadge)
    let zoom = 1
    let baseSize: { w: number; h: number } | null = null
    let persistTimer: ReturnType<typeof setTimeout> | null = null
    const clearPersistTimer = (): void => {
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
    }
    const restoreBaseLayout = (): void => {
      if (initialWidth != null) {
        wrap.classList.add('cm-md-image-sized')
        img.style.width = `${initialWidth}px`
        img.style.height = ''
      } else {
        wrap.classList.remove('cm-md-image-sized')
        img.style.width = ''
        img.style.height = ''
      }
    }
    const finishLiveZoom = (): void => {
      zoom = 1
      baseSize = null
      wrap.classList.remove('cm-md-image-zooming')
      zoomBadge.textContent = ''
      restoreBaseLayout()
    }
    const persistZoom = (): void => {
      clearPersistTimer()
      if (!baseSize || zoom === 1) return
      if (!wrap.isConnected || !view.dom.isConnected) return
      const nextWidth = Math.max(1, Math.round(baseSize.w * zoom))
      if (initialWidth != null && nextWidth === Math.round(initialWidth)) {
        finishLiveZoom()
        return
      }
      const doc = view.state.doc
      if (anchor.to < 0 || anchor.to > doc.length) return
      // 新 widget 建出来时先用当前缩放后的占位尺寸,避免图片重新加载时行高跳一下
      const currentWrap = wrap.getBoundingClientRect()
      imageDisplaySizes.set(imageDisplayKey(this.src, nextWidth), {
        w: currentWrap.width,
        h: currentWrap.height
      })
      const existing = imageSizeAttr(doc, anchor.to)
      const insert = formatImageSizeDirective({ width: nextWidth, zoom: existing?.zoom ?? null })!
      const changes = existing
        ? { from: existing.from, to: existing.to, insert }
        : { from: anchor.to, insert }
      finishLiveZoom()
      view.dispatch({ changes, userEvent: 'input' })
      persistActiveNoteToDisk()
    }
    /** 把竖长画布的卡片内内容缩放比例写回文档的 `{zoom=...}` */
    const persistPortraitZoom = (): void => {
      clearPersistTimer()
      if (!portraitViewport || !wrap.isConnected || !view.dom.isConnected) return
      const doc = view.state.doc
      if (anchor.to < 0 || anchor.to > doc.length) return
      const existing = imageSizeAttr(doc, anchor.to)
      const nextZoom = Math.abs(zoom - 1) < 0.005 ? null : zoom
      const existingZoom = existing?.zoom ?? null
      if (nextZoom === null && existingZoom === null) return
      if (nextZoom !== null && existingZoom !== null && Math.abs(existingZoom - nextZoom) < 0.005) {
        return
      }
      const insert = formatImageSizeDirective({ width: existing?.width ?? null, zoom: nextZoom })
      let changes: { from: number; to?: number; insert: string } | null = null
      if (insert) {
        changes = existing
          ? { from: existing.from, to: existing.to, insert }
          : { from: anchor.to, insert }
      } else if (existing) {
        changes = { from: existing.from, to: existing.to, insert: '' }
      }
      if (!changes) return
      view.dispatch({ changes, userEvent: 'input' })
      persistActiveNoteToDisk()
    }
    const schedulePersist = (): void => {
      clearPersistTimer()
      persistTimer = setTimeout(() => {
        persistTimer = null
        if (portraitViewport) persistPortraitZoom()
        else persistZoom()
      }, 600)
    }

    /*
     * 上下结构(竖长)画布:「卡片定宽 + 缩放内容」。
     *
     * 卡片尺寸固定在 100% 时的样子,滚轮只缩放卡片内部的画布内容(不再改卡片宽度,
     * 也不把宽度写回 {width=...});放大后超出卡片的部分裁剪掉,按住鼠标中键拖动平移。
     */
    let portraitViewport: {
      w: number
      h: number
      x: number
      y: number
      /** 100% 时卡片总高度(含内边距与边框),缩小到 100% 以下时按内容高度收缩 */
      cardHeight: number
    } | null = null
    let portraitPan: {
      pointerId: number
      startClientX: number
      startClientY: number
      startX: number
      startY: number
    } | null = null

    const endPortraitPan = (): void => {
      if (!portraitPan) return
      portraitPan = null
      wrap.classList.remove('cm-md-image-canvas-panning')
    }

    /** 把卡片与图片恢复到 100% 布局(清除定宽卡片和内容缩放) */
    const resetPortraitLayout = (): void => {
      clearPersistTimer()
      endPortraitPan()
      portraitViewport = null
      zoom = 1
      baseSize = null
      wrap.classList.remove(
        'cm-md-image-zooming',
        'cm-md-image-canvas-viewport',
        'cm-md-image-canvas-panning'
      )
      wrap.style.width = ''
      wrap.style.height = ''
      zoomBadge.textContent = ''
      img.style.transform = ''
      img.style.height = ''
      img.style.width = ''
      // 竖长画布按卡片内宽铺满(100%),历史写入的 {width=...} 不再决定它的显示宽度
      wrap.classList.remove('cm-md-image-sized')
    }

    /** 按 100% 时的实际渲染尺寸量出固定卡片大小 */
    const setupPortraitViewport = (): void => {
      if (!wrap.classList.contains('cm-md-image-canvas-portrait')) return
      resetPortraitLayout()
      const imgRect = img.getBoundingClientRect()
      const w = imgRect.width
      const h = imgRect.height
      if (w <= 0 || h <= 0) return
      const wrapRect = wrap.getBoundingClientRect()
      if (wrapRect.width <= 0 || wrapRect.height <= 0) return
      portraitViewport = { w, h, x: 0, y: 0, cardHeight: wrapRect.height }
      wrap.style.width = `${wrapRect.width}px`
      wrap.style.height = `${wrapRect.height}px`
      wrap.classList.add('cm-md-image-canvas-viewport')
      // 文档里持久化的 {zoom=...}:恢复打开前的缩放比例(居中显示)
      if (initialZoom != null && Math.abs(initialZoom - 1) > 0.005) {
        // 水平居中、贴顶显示,方便从流程图顶部继续看
        applyPortraitZoom(initialZoom, w / 2, 0)
      }
    }

    const teardownPortraitViewport = (): void => {
      if (!portraitViewport) return
      resetPortraitLayout()
    }

    /** 卡片高度:100% 及以上固定在基准高度;缩小时随内容高度收缩,不留下大片空白 */
    const syncPortraitCardHeight = (): void => {
      const vp = portraitViewport
      if (!vp) return
      const chrome = vp.cardHeight - vp.h
      const contentH = zoom < 1 ? vp.h * zoom : vp.h
      wrap.style.height = `${(contentH + chrome).toFixed(2)}px`
    }

    /** 平移偏移夹在合理范围:放大后不露出卡片空白,缩小时居中 */
    const applyPortraitOffset = (): void => {
      const vp = portraitViewport
      if (!vp) return
      const imgW = vp.w * zoom
      const imgH = vp.h * zoom
      if (zoom < 1) {
        // 缩小状态下卡片高度已跟随内容,只需水平居中、顶部对齐
        vp.x = (vp.w - imgW) / 2
        vp.y = 0
      } else {
        vp.x = Math.min(0, Math.max(vp.w - imgW, vp.x))
        vp.y = Math.min(0, Math.max(vp.h - imgH, vp.y))
      }
      img.style.transform =
        vp.x === 0 && vp.y === 0 ? '' : `translate(${vp.x.toFixed(2)}px, ${vp.y.toFixed(2)}px)`
    }

    /** 返回是否真的改变了缩放状态;cursorX/Y 是相对卡片内容区左上角的坐标 */
    const applyPortraitZoom = (next: number, cursorX: number, cursorY: number): boolean => {
      const vp = portraitViewport
      if (!vp) return false
      // 下限 25%,与其它图片一致;低于 100% 时卡片高度跟随内容收缩,避免空白
      const clamped = Math.min(8, Math.max(0.25, next))
      const normalized = Math.abs(clamped - 1) < 0.005 ? 1 : clamped
      if (Math.abs(normalized - zoom) < 0.0001) return false
      // 保持鼠标下的内容点不动
      const ux = (cursorX - vp.x) / zoom
      const uy = (cursorY - vp.y) / zoom
      zoom = normalized
      if (zoom === 1) {
        wrap.classList.remove('cm-md-image-zooming')
        img.style.width = ''
        img.style.height = ''
        img.style.transform = ''
        vp.x = 0
        vp.y = 0
        syncPortraitCardHeight()
        zoomBadge.textContent = ''
        return true
      }
      wrap.classList.add('cm-md-image-zooming')
      img.style.width = `${(vp.w * zoom).toFixed(2)}px`
      img.style.height = `${(vp.h * zoom).toFixed(2)}px`
      vp.x = cursorX - ux * zoom
      vp.y = cursorY - uy * zoom
      syncPortraitCardHeight()
      applyPortraitOffset()
      zoomBadge.textContent = `${Math.round(zoom * 100)}%`
      return true
    }

    const portraitViewportPoint = (e: MouseEvent): { x: number; y: number } => {
      const rect = wrap.getBoundingClientRect()
      const cs = getComputedStyle(wrap)
      return {
        x:
          e.clientX -
          rect.left -
          (parseFloat(cs.borderLeftWidth) || 0) -
          (parseFloat(cs.paddingLeft) || 0),
        y:
          e.clientY -
          rect.top -
          (parseFloat(cs.borderTopWidth) || 0) -
          (parseFloat(cs.paddingTop) || 0)
      }
    }
    /** 画布卡片内图片能占的最大宽度(卡片 max-width 扣掉内边距和边框) */
    const canvasMaxImageWidth = (): number => {
      const line = wrap.closest<HTMLElement>('.cm-line')
      const host = line ?? view.contentDOM
      const hostStyle = getComputedStyle(host)
      const available =
        host.clientWidth -
        (parseFloat(hostStyle.paddingLeft) || 0) -
        (parseFloat(hostStyle.paddingRight) || 0)
      const wrapStyle = getComputedStyle(wrap)
      const chrome =
        (parseFloat(wrapStyle.paddingLeft) || 0) +
        (parseFloat(wrapStyle.paddingRight) || 0) +
        (parseFloat(wrapStyle.borderLeftWidth) || 0) +
        (parseFloat(wrapStyle.borderRightWidth) || 0)
      return Math.max(1, available - chrome)
    }
    /** 返回是否真的改变了缩放状态 */
    const applyZoom = (next: number): boolean => {
      const clamped = Math.min(8, Math.max(0.25, next))
      const normalized = Math.abs(clamped - 1) < 0.005 ? 1 : clamped
      if (normalized === zoom) return false
      if (normalized === 1) {
        finishLiveZoom()
        return true
      }
      if (!baseSize) {
        const w = img.offsetWidth
        const h = img.offsetHeight
        if (w <= 0 || h <= 0) return false
        baseSize = { w, h }
      }
      // 画布卡片:放大到超过卡片内宽时滚轮不生效,内容不撑出卡片
      if (
        normalized > zoom &&
        wrap.classList.contains('cm-md-image-canvas') &&
        baseSize.w * normalized > canvasMaxImageWidth() + 0.5
      ) {
        return false
      }
      zoom = normalized
      wrap.classList.add('cm-md-image-zooming')
      img.style.width = `${(baseSize.w * zoom).toFixed(2)}px`
      zoomBadge.textContent = `${Math.round(zoom * 100)}%`
      return true
    }
    wrap.addEventListener(
      'wheel',
      e => {
        if (!wrap.classList.contains('cm-md-image-loaded')) return
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1
        const delta = e.deltaY * unit
        if (!delta) return
        const next = zoom * Math.exp(-delta * 0.0015)
        if (portraitViewport) {
          // 竖长画布:滚轮缩放卡片内的画布内容(不写回宽度)。
          // 缩到最小(25%)后继续向下滚时不再拦截,让滚轮正常滚动编辑器页面。
          if (zoom <= 0.25 && next < zoom) return
          hideImageLoupe()
          e.preventDefault()
          e.stopPropagation()
          const pt = portraitViewportPoint(e)
          const changed = applyPortraitZoom(next, pt.x, pt.y)
          if (changed) schedulePersist()
          return
        }
        hideImageLoupe()
        // 其它图片/横宽画布:悬停滚轮归缩放使用,不滚动编辑器
        e.preventDefault()
        e.stopPropagation()
        const changed = applyZoom(next)
        if (changed && baseSize && zoom !== 1) schedulePersist()
      },
      { passive: false }
    )
    wrap.addEventListener('mouseleave', () => {
      hideImageLoupe()
      if (portraitViewport) persistPortraitZoom()
      else if (baseSize) persistZoom()
    })

    // 本地 SVG 右上角给三个入口:在画布中打开、修改画布名称、删除画布。
    // 显隐交给 CSS :hover(见 editor.css 的 .cm-md-svg-actions),这里不再用 JS 跟踪,
    // 避免指针离开/切窗口后 class 残留导致图标常驻。
    // 远程 SVG 没有本地文件可开;普通 SVG 在画布里是只读预览。
    let svgPath = localSvgPath(this.src)
    if (svgPath) {
      const svgBasePath = svgPath
      wrap.classList.add('cm-md-image-canvas')
      syncPortraitCanvas()
      if (wrap.classList.contains('cm-md-image-canvas-portrait') && wrap.isConnected) {
        setupPortraitViewport()
      }
      const actions = document.createElement('span')
      actions.className = 'cm-md-svg-actions'
      const addAction = (
        className: string,
        title: string,
        icon: string,
        command: string
      ): void => {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = className
        button.title = title
        button.setAttribute('aria-label', title)
        button.innerHTML = icon
        // 别让编辑器把这次点击当成「进入图片源码」
        button.addEventListener('mousedown', e => {
          e.preventDefault()
          e.stopPropagation()
        })
        button.addEventListener('click', e => {
          e.preventDefault()
          e.stopPropagation()
          void (async () => {
            // 笔记挪过目录时 svgPath 是旧相对路径算出来的绝对路径;交给扩展前
            // 按文件名回退成真实存在的那个文件,避免「找不到文件」。
            let target = svgBasePath
            try {
              const resolved = await api.resolveImagePath(target)
              if (resolved) target = resolved
            } catch {
              /* 解析失败就按原路径试 */
            }
            await runExtensionCommand(command, [{ path: target }], 'action')
          })()
        })
        actions.appendChild(button)
      }
      addAction('cm-md-svg-edit', '在画布中打开', SVG_EDIT_ICON, 'idraw.canvas.open')
      addAction(
        'cm-md-svg-rename',
        '修改画布名称',
        SVG_RENAME_ICON,
        'idraw.canvas.rename'
      )
      addAction('cm-md-svg-delete', '从文档中移除', SVG_DELETE_ICON, 'idraw.canvas.delete')
      wrap.appendChild(actions)
      // 鼠标悬停在画布上时:浮出局部放大镜,显示指针附近的放大内容
      img.addEventListener('mousemove', e => showImageLoupe(img, e))
      img.addEventListener('mouseleave', hideImageLoupe)
    }

    // 竖长画布缩放后按住鼠标中键拖动平移内容
    wrap.addEventListener('pointerdown', e => {
      if (e.button !== 1 || !portraitViewport) return
      const vp = portraitViewport
      hideImageLoupe()
      portraitPan = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startX: vp.x,
        startY: vp.y
      }
      wrap.classList.add('cm-md-image-canvas-panning')
      try {
        wrap.setPointerCapture(e.pointerId)
      } catch {
        /* 合成事件没有活动指针 */
      }
      e.preventDefault()
      e.stopPropagation()
    })
    wrap.addEventListener('pointermove', e => {
      if (!portraitPan || !portraitViewport || e.pointerId !== portraitPan.pointerId) return
      const vp = portraitViewport
      vp.x = portraitPan.startX + (e.clientX - portraitPan.startClientX)
      vp.y = portraitPan.startY + (e.clientY - portraitPan.startClientY)
      applyPortraitOffset()
      e.preventDefault()
    })
    const endPortraitPanEvent = (e: PointerEvent): void => {
      if (!portraitPan || e.pointerId !== portraitPan.pointerId) return
      endPortraitPan()
    }
    wrap.addEventListener('pointerup', endPortraitPanEvent)
    wrap.addEventListener('pointercancel', endPortraitPanEvent)

    // 点击图片本体(不是右上角按钮):进入源码态,光标固定落在语法末尾
    wrap.addEventListener('mousedown', e => {
      if (e.button === 1) {
        if (portraitViewport) e.preventDefault()
        return
      }
      if (e.button !== 0) return
      hideImageLoupe()
      if (e.target instanceof Element && e.target.closest('button, .cm-md-svg-actions')) return
      e.preventDefault()
      e.stopPropagation()
      // 进入源码态前先把当前缩放尺寸落盘,别把刚滚出来的大小丢掉
      if (portraitViewport) persistPortraitZoom()
      else if (baseSize) persistZoom()
      // 拦下冒泡后 build.ts 的 mousedown 收不到,正在编辑的表格单元格要自己先收尾
      endTableCellEditing()
      view.focus()
      view.dispatch({
        selection: { anchor: anchor.to },
        scrollIntoView: true
      })
    })

    /*
     * 图片尺寸是异步落定的(加载完成、失败重试、画布保存后重读),而行高缓存
     * 不会自己更新。不通知 CodeMirror 的话,之后插入的代码块等块级 widget 会
     * 先按旧高度落在图片的位置上,等测量完成再被挪到正确位置 —— 看上去就是
     * 「在画布位置闪一下」。ResizeObserver 在尺寸真正变化后补一次测量。
     */
    const observer = new ResizeObserver(() => {
      if (
        wrap.classList.contains('cm-md-image-loaded') &&
        !wrap.classList.contains('cm-md-image-zooming')
      ) {
        const rect = wrap.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) {
          imageDisplaySizes.set(imageDisplayKey(this.src, initialWidth), {
            w: rect.width,
            h: rect.height
          })
        }
      }
      remeasureWidget(view)
    })
    observer.observe(wrap)
    resizeObservers.set(wrap, observer)

    // 本地图片文件在磁盘上变化(iDraw 保存画布等):直接重新读盘,不切源码态
    const reloadFromDisk = (): void => {
      if (!wrap.isConnected || !local) return
      clearPersistTimer()
      if (portraitViewport) resetPortraitLayout()
      else if (baseSize || zoom !== 1) finishLiveZoom()
      wrap.classList.remove('cm-md-image-error')
      clearErrorLabel()
      startLoad(`${this.src}?v=${++imageLoadVersion}`)
    }
    const localPath = localImagePathFromSrc(this.src)
    const releaseWatch = localPath ? registerLocalImageReloader(localPath, reloadFromDisk) : null
    // 笔记挪目录后旧路径监听不到真实文件变化:解析出实际路径后补一份监听,
    // 画布保存时渲染态图片仍能实时刷新。
    let releaseResolvedWatch: (() => void) | null = null
    if (localPath) {
      void api
        .resolveImagePath(localPath)
        .then(resolved => {
          if (!resolved || resolved === localPath || !wrap.isConnected) return
          if (svgPath && svgPath !== resolved) svgPath = resolved
          releaseResolvedWatch = registerLocalImageReloader(resolved, reloadFromDisk)
        })
        .catch(() => {
          /* 无法解析时保持原监听 */
        })
    }
    imageZoomCleanups.set(wrap, () => {
      clearPersistTimer()
      hideImageLoupe()
      releaseWatch?.()
      releaseResolvedWatch?.()
    })
    return wrap
  }

  destroy(dom: HTMLElement): void {
    resizeObservers.get(dom)?.disconnect()
    resizeObservers.delete(dom)
    imageZoomCleanups.get(dom)?.()
    imageZoomCleanups.delete(dom)
  }

  ignoreEvent(): boolean {
    return false
  }
}

/**
 * 找到按钮所在行对应的代码块语法节点(FencedCode / CodeBlock)。
 *
 * 按钮是挂在装饰上的零长度 widget,拖选/滚动都会重建装饰,位置由 DOM 反查
 * 比把绝对坐标存进 widget 更稳(同一段代码可能出现在多个位置,缓存还会复用
 * widget 实例)。
 */
function enclosingCodeBlock(view: EditorView, lineEl: Element): SyntaxNode | null {
  const doc = view.state.doc
  let lineNo: number
  try {
    const pos = view.posAtDOM(lineEl, 0)
    lineNo = doc.lineAt(Math.min(Math.max(pos, 0), doc.length)).number
  } catch {
    return null
  }
  let found: SyntaxNode | null = null
  syntaxTree(view.state).iterate({
    enter(ref) {
      if (ref.name !== 'FencedCode' && ref.name !== 'CodeBlock') return
      const first = doc.lineAt(ref.from).number
      const lastPos = ref.to > ref.from ? ref.to - 1 : ref.to
      const last = doc.lineAt(Math.min(Math.max(lastPos, 0), doc.length)).number
      if (lineNo >= first && lineNo <= last) {
        found = ref.node
        return false
      }
    }
  })
  return found
}

/**
 * 删除按钮所在的一整个代码块(围栏 / 缩进块都按整块源码行删掉)。
 *
 * 顺手带走跟在块后面的那条空行(如果存在):代码块前后通常各有一条空行
 * 把段落隔开,只删块会留下连续两条空行;留前面那条当段落分隔即可。
 */
function deleteEnclosingCodeBlock(btn: HTMLElement): void {
  const editor = btn.closest<HTMLElement>('.cm-editor')
  const view = editor ? EditorView.findFromDOM(editor) : null
  const lineEl = btn.closest('.cm-line')
  if (!view || !lineEl || view.state.readOnly) return
  const node = enclosingCodeBlock(view, lineEl)
  if (!node) return
  const doc = view.state.doc
  const firstLine = doc.lineAt(node.from)
  const lastPos = node.to > node.from ? node.to - 1 : node.to
  const lastLine = doc.lineAt(Math.min(Math.max(lastPos, 0), doc.length))
  let from = firstLine.from
  let to: number
  if (doc.sliceString(lastLine.to).trim() === '') {
    // 代码块在文末(后面只剩空白 / 换行):连同它前面的分隔换行一起删掉
    to = doc.length
    if (from > 0) from -= 1
  } else {
    to = lastLine.to + 1
    const next = doc.line(lastLine.number + 1)
    if (next.text.trim() === '' && next.number < doc.lines) to = next.to + 1
  }
  if (to <= from) return
  view.dispatch({
    changes: { from, to, insert: '' },
    selection: { anchor: from },
    userEvent: 'delete'
  })
  view.focus()
}

/**
 * 代码块右上角的操作按钮:复制 + 删除。
 *
 * 是**零长度 widget**,不是替换装饰:代码本身留在文档里照常可编辑、可选中,
 * 按钮只是绝对定位到首行右上角(定位参照是 .cm-line 的 position: relative)。
 * 因此它挂在代码块首行上 —— 首行滚出视口时,按钮跟着一起走。
 *
 * eq() 比的是代码正文:文档没改到这块时,重建装饰会复用同一个 DOM,
 * 按钮上的「copied」不会因为一次无关的光标移动被重置。
 */
export class CodeCopyWidget extends WidgetType {
  constructor(readonly code: string) {
    super()
  }

  eq(other: CodeCopyWidget): boolean {
    return other.code === this.code
  }

  toDOM(): HTMLElement {
    const actions = document.createElement('div')
    actions.className = 'cm-md-code-actions'

    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'cm-md-code-delete'
    delBtn.title = '删除代码块'
    delBtn.setAttribute('aria-label', '删除代码块')
    delBtn.replaceChildren(trashIcon())
    delBtn.addEventListener('mousedown', e => e.preventDefault())
    delBtn.addEventListener('click', e => {
      e.preventDefault()
      e.stopPropagation()
      deleteEnclosingCodeBlock(delBtn)
    })

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'cm-md-code-copy'
    btn.textContent = 'copy'
    btn.title = '复制代码'
    btn.setAttribute('aria-label', '复制代码')
    let timer: ReturnType<typeof setTimeout> | null = null
    const flash = (label: string): void => {
      btn.textContent = label
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        if (btn.isConnected) btn.textContent = 'copy'
      }, 1500)
    }
    // 按住按钮别让编辑器丢焦点:丢了选区会跳,代码块还会翻回源码态
    btn.addEventListener('mousedown', e => e.preventDefault())
    btn.addEventListener('click', e => {
      e.preventDefault()
      e.stopPropagation()
      void copyText(this.code).then(ok => flash(ok ? 'copied' : 'failed'))
    })

    actions.append(delBtn, btn)
    return actions
  }

  ignoreEvent(): boolean {
    return true
  }

  /**
   * 不参与行内坐标计算。按钮是绝对定位的,视觉上不占位;但 CM 仍会把它当行内
   * 节点测量,点击行尾空白时可能把光标坐标算到按钮上(与 lineMenu 的「+」同一问题)。
   */
  get isHidden(): boolean {
    return true
  }
}

// ---------- 可编辑的表格 ----------

/** 单元格:语义文本(`\|` 已还原成 `|`,渲染与编辑都用它)与它在文档里的位置 */
export interface TableCellSpec {
  text: string
  from: number
  to: number
}

/** 一行表格:整行源码范围 + 各单元格。提交编辑时按**整行**重写。 */
export interface TableRowSpec {
  from: number
  to: number
  /** 这一行此刻在文档里的原文。文档在编辑期间被整个换掉时(切文件),靠它拦下误写。 */
  raw: string
  cells: TableCellSpec[]
}

/**
 * 表格上方那行列宽指令在源码里的位置。
 *
 * 渲染态要把这一行藏起来(别人看到的是渲染出来的表格),但它仍然属于文档:
 * 拖动列边界、增删列、删除整表都直接改写这行源码。
 */
export interface TableWidthLine {
  /** 整行范围(含容器前缀),改写/删除时用 */
  from: number
  to: number
  /** 指令文本本身的范围,渲染态隐藏用 */
  textFrom: number
  textTo: number
  /** 行首的容器前缀(`> ` / 缩进),原地改写时保留 */
  prefix: string
}

export interface TableSpec {
  from: number
  to: number
  columns: number
  align: TableAlign[]
  /** 自定义列宽(百分比,总和 100);null = 内容自适应 */
  widths: number[] | null
  /** 上方那行 `<!-- imark:table-widths ... -->`;没有自定义宽度时为 null */
  widthLine: TableWidthLine | null
  head: TableRowSpec
  body: TableRowSpec[]
  /** 表头下面那条分隔行(插/删列时必须同步重写) */
  delimiter: { from: number; to: number }
  /**
   * 渲染态下连表格一起"圈起来"的范围:表格上下紧邻的空行也算在内。
   *
   * Markdown 用这两条空行把表格与正文隔开(表格下面尤其不能少:GFM 会把紧贴
   * 表格的非空行读成表格行),所以源码里必须留着它们。渲染态下它们被折成零高度,
   * 由 frame 的 --md-table-gap 提供视觉间距;光标和点击也一律越过这段范围,
   * 不会停在看不见的分隔行上。
   *
   * 没有相邻空行时就等于表格自身的 from/to。
   */
  protectFrom: number
  protectTo: number
}

/**
 * 表格选区:整张表 / 一块矩形单元格。
 *
 * 矩形由鼠标按住左键拖动产生 —— 起点格与当前指针所在格围出的范围。
 * 横向拖 = 一行里的若干格,纵向拖 = 一列里的若干格,斜着拖 = 一块矩形;
 * 不再按拖动方向扩张成整行/整列。选中后按 Backspace / Delete 清空这些格的内容。
 */
type TableSelection =
  | { kind: 'table' }
  | { kind: 'range'; rowFrom: number; rowTo: number; colFrom: number; colTo: number }
  | null

/** 结构选区里直接输入:这一块里的每一格都写同一段文字(见 startTypingInSelection) */
interface TableEditRange {
  rowFrom: number
  rowTo: number
  colFrom: number
  colTo: number
}

/** 围绕表格的浮动控件(插行/删行/插列/删列/复制整表/删整表/整表对齐) */
interface TableControls {
  copyTable: HTMLButtonElement
  deleteTable: HTMLButtonElement
  rowDeletes: HTMLButtonElement[]
  /** 下标 = 在这一**模型行**之后插入(0 是表头) */
  addRows: HTMLButtonElement[]
  colDeletes: HTMLButtonElement[]
  /** 下标 = 在第几列之前插入(columns = 最右侧) */
  addCols: HTMLButtonElement[]
  /** 整张表格的文字对齐;点开弹出 alignMenu */
  alignTable: HTMLButtonElement
  alignMenu: HTMLElement
  /** 列宽拖拽热区;下标 = 第 i 列与第 i+1 列之间的边界(1..columns-1) */
  colGrips: HTMLElement[]
}

/** widget DOM 与模型的对应关系;事件委托与「当前在编辑哪一格」都挂在这里 */
interface TableDomState {
  wrap: HTMLElement
  frame: HTMLElement
  table: HTMLTableElement
  layer: HTMLElement
  /** 行 → 单元格 DOM;下标 0 是表头 */
  rows: HTMLElement[][]
  /** 每格最近一次**渲染**的语义文本,用来跳过没变的格(每次事务都会重建装饰,
      不跳过的话在文档任何地方打字都会把整张表的 innerHTML 重刷一遍) */
  rendered: string[][]
  aligns: TableAlign[]
  /** 当前 DOM 上实际应用的列宽(百分比);null = 内容自适应 */
  widths: number[] | null
  view: EditorView
  model: TableSpec
  /** 上一轮模型的表首位置。DOM 被复用给**另一张**表时用它识别 */
  tableFrom: number
  active: {
    cell: HTMLElement
    row: number
    col: number
    /** 多格直接输入的目标块;提交时这段文字写进块里每一格(见 flushActive) */
    mirror?: TableEditRange
    /** 输入法组字进过这一格(决定"空内容别提交"的安全网) */
    touched?: boolean
    /** 输入时把文字同步给镜像格 / 刷新控件位置;releaseActive 时摘掉 */
    onInput?: (event?: Event) => void
    /**
     * 这一格自己的撤销 / 重做栈(初始值 = 进入编辑时的已提交文本)。
     *
     * 格子里正在输入的文字还没写进文档,CM 的 history 里只有上一笔已提交的
     * 编辑;Ctrl+Z 若不在这里接管,要么毫无反应,要么把上一格的输入撤掉。
     */
    undoStack: string[]
    redoStack: string[]
  } | null
  selection: TableSelection
  controls: TableControls | null
  layoutScheduled: boolean
  /** 上一次鼠标位置(视口坐标);结构重建后据此恢复控件的按需显隐 */
  hover: { x: number; y: number } | null
  /** 正在拖拽选择单元格 / 调整列宽时,用来在 destroy 时解绑 window 监听 */
  cancelDrag: (() => void) | null
  /** 正在拖动列边界:此时 DOM 上的宽度是临时值,别被模型同步覆盖 */
  resizing: boolean
  /** 刚创建、autoFocus 还没跑完:这段时间不要让"光标别停进表格"的守卫抢先挪走选区 */
  autoFocusPending: boolean
}

const tableStates = new WeakMap<HTMLElement, TableDomState>()
/** 某个 TableSpec 对应的已渲染表格状态(快速平移 widget 位置时用来同步 tableFrom) */
const tableStateBySpec = new WeakMap<TableSpec, TableDomState>()
/** 当前以渲染态呈现的表格。光标贴边按 Delete/Backspace 时要先找到它,整表选中 */
const renderedTables = new Set<TableDomState>()
/**
 * 正在编辑的表格。保存/切文件时宿主会来这里先把输入框里的文字刷回文档 ——
 * 单元格里的字在提交前只存在于 DOM 里,不刷一遍的话保存动作拿到的是旧文档。
 */
const activeTableStates = new Set<TableDomState>()

function allRows(model: TableSpec): TableRowSpec[] {
  return [model.head, ...model.body]
}

function rowOf(model: TableSpec, index: number): TableRowSpec | undefined {
  return index === 0 ? model.head : model.body[index - 1]
}

function sameWidths(a: number[] | null, b: number[] | null): boolean {
  if (a === null || b === null) return a === b
  return a.length === b.length && a.every((w, i) => w === b[i])
}

function sameWidthLine(a: TableWidthLine | null, b: TableWidthLine | null): boolean {
  if (a === null || b === null) return a === b
  return (
    a.from === b.from &&
    a.to === b.to &&
    a.textFrom === b.textFrom &&
    a.textTo === b.textTo &&
    a.prefix === b.prefix
  )
}

/**
 * 两份表格模型是不是同一张表(忽略绝对位置)。
 *
 * 在表格上方打字只会让整张表平移,行的源码内容一字未变;这时 DOM 可以继续用。
 * 内容不一致才可能是复用池拿来了**另一张**表的 DOM,必须拒绝。
 */
function sameTableSource(a: TableSpec, b: TableSpec): boolean {
  if (a.columns !== b.columns || a.align.length !== b.align.length) return false
  if (a.align.some((align, i) => align !== b.align[i])) return false
  if (!sameWidths(a.widths, b.widths)) return false
  const rowsA = allRows(a)
  const rowsB = allRows(b)
  if (rowsA.length !== rowsB.length) return false
  return rowsA.every((row, r) => row.raw === rowsB[r].raw)
}

/**
 * 两份表格模型是否**逐项完全一致**,包括所有绝对位置。
 *
 * 这是 widget 的 `eq` 判据:一致时 CM 会整块复用旧 tile(连 updateDOM 都不调)。
 * 只有位置也完全相同,旧 DOM 里挂的 TableDomState 才和新模型等价 —— 少比一个
 * 位置就会把过期的 DOM 状态留在原地,之后提交单元格会写到错误的偏移上。
 */
function sameTableModel(a: TableSpec, b: TableSpec): boolean {
  if (a.from !== b.from || a.to !== b.to) return false
  if (a.protectFrom !== b.protectFrom || a.protectTo !== b.protectTo) return false
  if (a.delimiter.from !== b.delimiter.from || a.delimiter.to !== b.delimiter.to) return false
  if (!sameWidthLine(a.widthLine, b.widthLine)) return false
  if (!sameTableSource(a, b)) return false
  const rowsA = allRows(a)
  const rowsB = allRows(b)
  return rowsA.every((row, r) => {
    const other = rowsB[r]
    if (row.from !== other.from || row.to !== other.to) return false
    if (row.cells.length !== other.cells.length) return false
    return row.cells.every(
      (cell, i) => cell.from === other.cells[i].from && cell.to === other.cells[i].to
    )
  })
}

/** 单元格里只允许单行:换行一律折成空格(Markdown 表格没法表示换行) */
function normalizeCellText(raw: string): string {
  return raw.replace(/\u00a0/g, ' ').replace(/[\r\n]+/g, ' ').trim()
}

/** 语义文本 → 源码。竖线必须转义,否则一格会被拆成两格 */
export function escapeCell(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\' && text[i + 1] === '|') {
      // 文本本身是「反斜杠 + 竖线」:反斜杠和竖线都要转义,得到 `\\\|`
      out += '\\\\\\|'
      i++
    } else if (ch === '|') {
      out += '\\|'
    } else {
      out += ch
    }
  }
  return out
}

function serializeRow(cells: { text: string }[], columns: number): string {
  const parts: string[] = []
  for (let i = 0; i < columns; i++) parts.push(escapeCell(cells[i]?.text ?? ''))
  return `| ${parts.join(' | ')} |`
}

/** 分隔行 → 源码。对齐方式跟着列一起走,删掉一列不能把其余列的对齐弄丢 */
function serializeDelimiter(align: TableAlign[]): string {
  const cell = (a: TableAlign): string =>
    a === 'center' ? ':---:' : a === 'right' ? '---:' : a === 'left' ? ':---' : '---'
  return `| ${align.map(cell).join(' | ')} |`
}

/**
 * 新增列该用什么对齐。
 *
 * 对齐是按列写在分隔行里的,新列没有"自己的"标记,不主动挑一个就会落到
 * `---`(左对齐)。而 Advanced Edit 插出来的表整张都是 `:---:`,用户看到的是
 * "默认居中",用「+」加一列却左对齐 —— 同一张表里两种对齐,很割裂。
 * 规则:
 *   - 全表对齐一致时跟着它(最常见的情况:整张表居中);
 *   - 否则继承相邻列(优先左邻);
 *   - 邻列没有标记(`---`)、但其余列的显式对齐一致时,按其余列补回 ——
 *     旧版本插列会在居中表里留下一个 `---` 列,继续在它旁边加列时不能
 *     一直继承这个空标记,否则新列永远左对齐;
 *   - 全都没有标记(普通 `---` 表)时仍是 null,维持左对齐。
 */
function preferredColumnAlign(align: TableAlign[], before: number): TableAlign {
  if (align.length === 0) return null
  const first = align[0]
  if (align.every(a => a === first)) return first
  const left = before > 0 ? align[before - 1] : undefined
  const neighbor = left ?? align[before]
  if (neighbor != null) return neighbor
  const explicit = align.filter((a): a is Exclude<TableAlign, null> => a !== null)
  if (explicit.length > 0 && explicit.every(a => a === explicit[0])) return explicit[0]!
  return null
}

function renderCell(el: HTMLElement, text: string, align: TableAlign): void {
  el.innerHTML = renderInline(text)
  /*
   * 没有对齐标记(`---`)时必须显式写 left。留空的话 <th> 会落到浏览器默认的
   * text-align:center,同一行里表头居中、表身左对齐 —— 看起来像"只有新列
   * 没对齐",其实是整张表都没对齐。GFM 对 `---` 的定义就是左对齐。
   */
  el.style.textAlign = align ?? 'left'
}

function caretOffsetAt(cell: HTMLElement, x: number, y: number): number | null {
  const range = document.caretRangeFromPoint(x, y)
  if (!range) return null
  const before = document.createRange()
  before.selectNodeContents(cell)
  try {
    before.setEnd(range.startContainer, range.startOffset)
  } catch {
    return null
  }
  return before.toString().length
}

function setCaret(cell: HTMLElement, offset: number): void {
  const sel = window.getSelection()
  if (!sel) return
  const range = document.createRange()
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
  let remaining = Math.max(0, offset)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const len = node.textContent?.length ?? 0
    if (remaining <= len) {
      range.setStart(node, remaining)
      range.collapse(true)
      sel.removeAllRanges()
      sel.addRange(range)
      return
    }
    remaining -= len
  }
  range.selectNodeContents(cell)
  range.collapse(false)
  sel.removeAllRanges()
  sel.addRange(range)
}

/** 把光标所在的文档位置映射到 (行, 列);落点在竖线或空格上时取最近的一格 */
function locateCell(model: TableSpec, pos: number): { row: number; col: number } | null {
  const rows = allRows(model)
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]
    if (pos < row.from || pos > row.to) continue
    for (let c = 0; c < row.cells.length; c++) {
      const cell = row.cells[c]
      if (pos >= cell.from && pos <= cell.to) return { row: r, col: c }
    }
    for (let c = row.cells.length - 1; c >= 0; c--) {
      if (row.cells[c].from <= pos) return { row: r, col: c }
    }
    return { row: r, col: 0 }
  }
  return null
}

/** 结束编辑态(不写文档) */
function releaseActive(state: TableDomState): void {
  const active = state.active
  if (!active) return
  state.active = null
  activeTableStates.delete(state)
  if (active.onInput) active.cell.removeEventListener('input', active.onInput)
  active.cell.removeAttribute('contenteditable')
  active.cell.classList.remove('cm-md-table-cell-editing')
}

/** 把选区范围夹进当前表格(编辑期间表格可能被增删行/列) */
function clampRange(state: TableDomState, range: TableEditRange): TableEditRange {
  const rows = allRows(state.model).length
  const cols = state.model.columns
  const rowFrom = Math.max(0, Math.min(range.rowFrom, rows - 1))
  const rowTo = Math.max(rowFrom, Math.min(range.rowTo, rows - 1))
  const colFrom = Math.max(0, Math.min(range.colFrom, cols - 1))
  const colTo = Math.max(colFrom, Math.min(range.colTo, cols - 1))
  return { rowFrom, rowTo, colFrom, colTo }
}

/**
 * 输入过程中把正在编辑那一格的文字同步到选中块里的其余格。
 * 只改 DOM:模型在提交时一次性写(见 flushActive),中途取消按模型重画即可还原。
 */
function paintMirror(state: TableDomState): void {
  const active = state.active
  if (!active?.mirror) return
  const range = clampRange(state, active.mirror)
  const text = active.cell.innerText ?? ''
  for (let r = range.rowFrom; r <= range.rowTo; r++) {
    for (let c = range.colFrom; c <= range.colTo; c++) {
      if (r === active.row && c === active.col) continue
      const cell = state.rows[r]?.[c]
      if (cell && cell.textContent !== text) cell.textContent = text
    }
  }
}

/** 按模型重画一块格子:取消编辑、或者空输入没有落盘时,把镜像文字收回去 */
function repaintRange(state: TableDomState, range: TableEditRange): void {
  const rows = allRows(state.model)
  const clamped = clampRange(state, range)
  for (let r = clamped.rowFrom; r <= clamped.rowTo; r++) {
    for (let c = clamped.colFrom; c <= clamped.colTo; c++) {
      if (!state.rows[r]?.[c]) continue
      paintCell(state, r, c, rows[r]?.cells[c]?.text ?? '')
    }
  }
}

/**
 * 把当前单元格里的文字刷回文档,但**保持编辑态**。
 *
 * 保存、切换文件这类动作发生在用户还停在单元格里的时候:不刷一遍,写盘拿到的
 * 是旧文档。刷完不能收起输入框 —— 用户还得接着打字。返回是否真的改了文档。
 */
function flushActive(state: TableDomState): boolean {
  const active = state.active
  if (!active) return false
  const rows = allRows(state.model)
  const row = rows[active.row]
  const cell = row?.cells[active.col]
  const text = normalizeCellText(active.cell.innerText ?? '')
  if (!row || !cell) return false
  // 编辑期间文档可能已被整个换掉(setState):位置对不上就绝不落笔
  if (state.view.state.doc.sliceString(row.from, row.to) !== row.raw) return false

  // 单击进入编辑:只改这一格
  if (!active.mirror) {
    if (text === cell.text) return false
    cell.text = text
    state.view.dispatch({
      changes: { from: row.from, to: row.to, insert: serializeRow(row.cells, state.model.columns) }
    })
    return true
  }

  /*
   * 多格直接输入:同一段文字写进选区的每一格。
   * 只对内容真的变了的行各发一次整行重写 —— 放进同一个 dispatch,
   * 一次撤销就能整体收回。
   *
   * 输入法那一路(first key 是 Process)可能一个字都没组进来就失焦:
   * 此时不落盘,免得把整块选中格清空。
   */
  if (text === '' && !active.touched) return false
  const range = clampRange(state, active.mirror)
  const columns = state.model.columns
  const doc = state.view.state.doc
  const changes: Array<{ from: number; to: number; insert: string }> = []
  for (let r = range.rowFrom; r <= range.rowTo; r++) {
    const spec = rows[r]
    if (!spec) continue
    if (doc.sliceString(spec.from, spec.to) !== spec.raw) continue
    // 缺的尾列补成空单元格:与表头同一条规则,序列化时一并写全
    while (spec.cells.length < columns) {
      spec.cells.push({ text: '', from: spec.to, to: spec.to })
    }
    let changed = false
    for (let c = range.colFrom; c <= range.colTo; c++) {
      const target = spec.cells[c]
      if (target && target.text !== text) {
        target.text = text
        changed = true
      }
    }
    if (changed) {
      changes.push({ from: spec.from, to: spec.to, insert: serializeRow(spec.cells, columns) })
    }
  }
  if (changes.length === 0) return false
  state.view.dispatch({ changes })
  return true
}

/**
 * 单格粘贴:只改这一格的内容,不动表格形状。
 *
 * 与 pasteGrid 的区别是这里**没有**"剪贴板有几行就铺几行"的语义:外部复制来的
 * 多行列表/段落默认就该落进选中的那一个格子里。
 */
function writeCellText(state: TableDomState, rowIndex: number, colIndex: number, text: string): void {
  const row = rowOf(state.model, rowIndex)
  const cell = row?.cells[colIndex]
  if (!row || !cell) return
  const next = normalizeCellText(text)
  if (next === cell.text) return
  // 拖选之后文档可能已被整体换掉:位置对不上就绝不落笔
  if (state.view.state.doc.sliceString(row.from, row.to) !== row.raw) return
  cell.text = next
  state.view.dispatch({
    changes: { from: row.from, to: row.to, insert: serializeRow(row.cells, state.model.columns) }
  })
}

function finishEdit(state: TableDomState, rerender: boolean): void {
  const active = state.active
  if (!active) return
  const mirror = active.mirror
  flushActive(state)
  releaseActive(state)
  if (!rerender) return
  // 多格输入:整块按模型重画(空输入没落盘时也要把镜像文字收回去)
  if (mirror) {
    repaintRange(state, mirror)
    return
  }
  // 模型在 flush 的 dispatch 里已经换过一份;仍在使用同一个 DOM 时按新模型重画
  if (state.rows[active.row]?.[active.col] !== active.cell) return
  const row = rowOf(state.model, active.row)
  paintCell(state, active.row, active.col, row?.cells[active.col]?.text ?? '')
}

/**
 * 把某一格切成输入框并记为当前编辑格。
 *
 * 初始文字与「多格同步」由调用方决定:单击进入沿用原文;结构选区里直接输入
 * 则换成第一枚字符,并把选区记成镜像范围(见 startTypingInSelection)。
 */
function beginCellEdit(
  state: TableDomState,
  cell: HTMLElement,
  row: number,
  col: number,
  text: string,
  mirror?: TableEditRange
): void {
  cell.textContent = text
  cell.setAttribute('contenteditable', 'plaintext-only')
  cell.classList.add('cm-md-table-cell-editing')
  /*
   * 输入回调做三件事:
   *   1. 多格输入时同步镜像格;
   *   2. 记一格自己的撤销栈(输入法组合中的预编辑先不记,等 compositionend
   *      之后那笔 input 再落下最终文本);
   *   3. 重新排一次控件:文字变长/换行会改变列宽或行高,列边界拖拽热区
   *      不能停在输入前的位置。
   */
  const onInput = (event?: Event): void => {
    const active = state.active
    if (!active) return
    active.touched = true
    if (active.mirror) paintMirror(state)
    if (!(event instanceof InputEvent && event.isComposing)) {
      /*
       * 格子级撤销:栈里只有「进入编辑时的原文」和「当前文本」两档。
       * 输入法组合中的预编辑不记;一次 Ctrl+Z 把这一格整个编辑收回原文,
       * 再按才是编辑器的上一笔撤销 —— 比逐字撤销更符合「撤销刚才输入的内容」。
       */
      const current = normalizeCellText(active.cell.innerText ?? '')
      const base = active.undoStack[0]
      active.undoStack = current === base ? [base] : [base, current]
      active.redoStack = []
    }
    scheduleLayout(state)
  }
  cell.addEventListener('input', onInput)
  const committed = rowOf(state.model, row)?.cells[col]?.text ?? text
  state.active = { cell, row, col, mirror, onInput, undoStack: [committed], redoStack: [] }
  activeTableStates.add(state)
  // 直接挂在单元格上:切文件时 DOM 被移除,委托到 wrap 的监听可能已经收不到,
  // 而挂在目标上的 blur 监听一定会响。此时 stale 检查会拦下对**新**文档的误写。
  cell.addEventListener(
    'blur',
    () => {
      if (state.active?.cell === cell) finishEdit(state, true)
    },
    { once: true }
  )
}

/**
 * 单元格内 Ctrl+Z / Ctrl+Shift+Z(或 Ctrl+Y)。
 *
 * 有本地历史时只改 cell 的 DOM 文本(还没进文档),不改源码;提交/失焦时
 * 照常写回。栈里存的是每次 input 之后的文本,所以一次撤销退一笔输入。
 */
function cellUndoRedo(state: TableDomState, redoStep: boolean): void {
  const active = state.active
  if (!active) return
  const base = active.undoStack[0]
  if (redoStep) {
    const next = active.redoStack.pop()
    if (next === undefined) return
    active.undoStack = [base, next]
    setCellText(active.cell, next)
  } else {
    const current = normalizeCellText(active.cell.innerText ?? '')
    if (current === base) return
    active.redoStack.push(current)
    active.undoStack = [base]
    setCellText(active.cell, base)
  }
  if (active.mirror) paintMirror(state)
  scheduleLayout(state)
}

/** 把文字写回正在编辑的格子,光标放到末尾 */
function setCellText(cell: HTMLElement, text: string): void {
  cell.textContent = text
  const range = document.createRange()
  range.selectNodeContents(cell)
  range.collapse(false)
  const selection = window.getSelection()
  if (!selection) return
  selection.removeAllRanges()
  selection.addRange(range)
}

function startEdit(state: TableDomState, row: number, col: number, x?: number, y?: number): void {
  if (state.active) finishEdit(state, true)
  const cell = state.rows[row]?.[col]
  const spec = rowOf(state.model, row)?.cells[col]
  if (!cell || !spec) return

  beginCellEdit(state, cell, row, col, spec.text)
  cell.focus()
  // 光标位置要在**换成源码文本之后**再按坐标算:点的是渲染后的字,落点该落在源码里
  const offset = x != null && y != null ? caretOffsetAt(cell, x, y) : null
  setCaret(cell, offset ?? spec.text.length)
}

/**
 * 结构选区里按下第一枚字符:直接进入编辑态。
 *
 * 与单击进入不同,这里**替换**原有内容(和电子表格一致:选中格子再打字就是输入新值)。
 * 多格选中时这一格是输入源:输入过程中其余格实时同步,提交时同一段文字写进每一格。
 *
 * `initial` 通常就是按下的那枚字符;输入法那一路先传空串进入编辑态,
 * 让组字在单元格里继续(空组字失焦不会落盘,见 flushActive)。
 */
function startTypingInSelection(state: TableDomState, sel: TableEditRange, initial: string): void {
  if (state.active) finishEdit(state, true)
  const range = clampRange(state, sel)
  const cell = state.rows[range.rowFrom]?.[range.colFrom]
  if (!cell) return
  beginCellEdit(state, cell, range.rowFrom, range.colFrom, initial, range)
  cell.focus({ preventScroll: true })
  setCaret(cell, initial.length)
  paintMirror(state)
}

/**
 * 增删行/列之后进入某一格编辑。
 *
 * 结构改动会让 widget 重建网格,而重建不一定发生在本次 dispatch 的同一个栈里:
 * 立刻 startEdit 拿到的还是旧网格(新格子还不存在),它会静默返回,焦点留在
 * 编辑器正文上。所以等网格里真的出现目标格再进编辑。
 *
 * 不能按表首位置找回 state:增删列会顺带改写上方的列宽指令,指令长度一变整张
 * 表就平移了;而且内容变了 CM 往往直接重建 DOM(旧 state 已断开)。`before` 是
 * 派发前就在渲染的表格集合,「同一个 state 或这次新造出来的那张」就是要编辑的表。
 */
function startEditAfterChange(
  prev: TableDomState,
  before: ReadonlySet<TableDomState>,
  row: number,
  col: number
): void {
  let attempts = 0
  const run = (): void => {
    for (const state of renderedTables) {
      if (state.view !== prev.view || !state.wrap.isConnected) continue
      if (state !== prev && before.has(state)) continue
      if (state.rows[row]?.[col]) {
        startEdit(state, row, col)
        return
      }
    }
    // 一帧内没等到就放弃,免得用户已经点去别处了还被抢焦点
    if (attempts++ < 20) setTimeout(run, 16)
  }
  run()
}

function cancelEdit(state: TableDomState): void {
  const active = state.active
  if (!active) return
  const mirror = active.mirror
  releaseActive(state)
  if (mirror) {
    repaintRange(state, mirror)
    return
  }
  const row = rowOf(state.model, active.row)
  paintCell(state, active.row, active.col, row?.cells[active.col]?.text ?? '')
}

/** 在表格最后一行下面追加一行空行(Tab/回车走到末行时),并进入第一格 */
function appendRow(state: TableDomState): void {
  insertRowAfter(state, allRows(state.model).length - 1)
}

function buildStructure(state: TableDomState): void {
  const model = state.model
  const thead = document.createElement('thead')
  const tbody = document.createElement('tbody')
  const rows: HTMLElement[][] = []
  const rendered: string[][] = []

  const buildRow = (rowSpec: TableRowSpec, tag: 'th' | 'td', rowIndex: number): HTMLTableRowElement => {
    const tr = document.createElement('tr')
    const cells: HTMLElement[] = []
    const texts: string[] = []
    for (let c = 0; c < model.columns; c++) {
      const el = document.createElement(tag)
      const text = rowSpec.cells[c]?.text ?? ''
      el.dataset.row = String(rowIndex)
      el.dataset.col = String(c)
      renderCell(el, text, model.align[c])
      tr.appendChild(el)
      cells.push(el)
      texts.push(text)
    }
    rows.push(cells)
    rendered.push(texts)
    return tr
  }

  thead.appendChild(buildRow(model.head, 'th', 0))
  model.body.forEach((row, i) => tbody.appendChild(buildRow(row, 'td', i + 1)))
  state.table.replaceChildren(thead, tbody)
  state.rows = rows
  state.rendered = rendered
  state.aligns = [...model.align]
  applyColumnWidths(state, model.widths)
  buildControlLayer(state)
  scheduleLayout(state)
}

/**
 * 把列宽应用到 DOM:百分比交给 `<colgroup>`,表格同时切成固定布局。
 *
 * 固定布局需要一个确定的表格宽度才有意义 —— 自定义过列宽的表格铺满正文宽度,
 * 拖动出来的比例才能跟着窗口一起缩放。没有宽度(null)时移除 colgroup,
 * 回到原来的内容自适应(见 editor.css 的 .cm-md-table-fixed)。
 *
 * 拖动过程中也直接调它:此时模型还没写回源码,所以只动 DOM,不派发事务。
 */
function applyColumnWidths(state: TableDomState, widths: number[] | null): void {
  const table = state.table
  const usable = widths && widths.length === state.model.columns ? widths : null
  const existing = table.querySelector<HTMLElement>(':scope > colgroup')
  if (!usable) {
    existing?.remove()
    table.classList.remove('cm-md-table-fixed')
    state.frame.classList.remove('cm-md-table-frame-sized')
    state.widths = null
    return
  }
  let colgroup = existing
  if (!colgroup) {
    colgroup = document.createElement('colgroup')
    table.insertBefore(colgroup, table.firstChild)
  }
  const cols = Array.from(colgroup.children) as HTMLElement[]
  while (cols.length < usable.length) {
    const col = document.createElement('col')
    colgroup.appendChild(col)
    cols.push(col)
  }
  while (cols.length > usable.length) cols.pop()?.remove()
  usable.forEach((w, i) => {
    cols[i].style.width = `${Math.round(w * 10) / 10}%`
  })
  table.classList.add('cm-md-table-fixed')
  state.frame.classList.add('cm-md-table-frame-sized')
  state.widths = usable.slice()
}

function paintCell(state: TableDomState, row: number, col: number, text: string): void {
  const el = state.rows[row]?.[col]
  if (!el) return
  const align = state.model.align[col] ?? null
  renderCell(el, text, align)
  state.rendered[row][col] = text
  state.aligns[col] = align
}

function syncCells(state: TableDomState): void {
  const model = state.model
  const shapes = allRows(model)
  const sameShape =
    state.rows.length === shapes.length &&
    state.rows.every((cells, i) => cells.length === shapes[i].cells.length)
  if (!sameShape) {
    releaseActive(state)
    buildStructure(state)
    return
  }
  /*
   * 对齐是**按列**的:同一列的所有行必须看到同一个"旧对齐"才能各自判断要不要重画。
   * 若在逐格循环里立刻写回 state.aligns[c],第一行(表头)画完就把旧值覆盖了,
   * 后面的正文行会以为对齐没变而跳过 —— 整表对齐时表头变了、正文没变。
   * 所以先拿一份旧值做比较,循环结束后再整体更新。
   */
  const prevAligns = state.aligns
  let changed = prevAligns.length !== model.align.length
  if (!changed) {
    for (let c = 0; c < model.align.length; c++) {
      if (prevAligns[c] !== model.align[c]) {
        changed = true
        break
      }
    }
  }
  for (let r = 0; r < shapes.length; r++) {
    for (let c = 0; c < shapes[r].cells.length; c++) {
      const el = state.rows[r][c]
      // 正在输入的那一格保持原样:重画会把光标和输入法组合状态一起冲掉
      if (state.active?.cell === el) continue
      const text = shapes[r].cells[c]?.text ?? ''
      const align = model.align[c] ?? null
      if (state.rendered[r]?.[c] === text && prevAligns[c] === align) continue
      renderCell(el, text, align)
      state.rendered[r][c] = text
      changed = true
    }
  }
  state.aligns = model.align.slice()
  // 拖动过程中 DOM 上是临时宽度,别被还没写回源码的旧模型冲掉
  if (!state.resizing && !sameWidths(state.widths, model.widths)) {
    applyColumnWidths(state, model.widths)
    changed = true
  }
  applySelectionClasses(state)
  // 内容/对齐/列宽变了才可能改行高或控件落点;仅位置平移时不必再排布局
  if (changed) scheduleLayout(state)
}

/**
 * 表格以渲染态出现时,光标可能在它里面(刚插入、重做、打开文档)。
 *
 * 此时不能把光标留在隐藏的源码区:渲染态下那几行是不可见的,聚焦编辑器再打字
 * 会**悄悄改到看不见的地方**。所以做两件事:
 *   1. 把编辑器选区挪到表格外面(表格前的换行或表格后的下一行);
 *   2. 如果光标原来在表内,把焦点放进对应的单元格,接着输入。
 * 顺序不能反:先挪选区,再让单元格拿走焦点。
 */
/**
 * 扩展刚做过一次程序化编辑的时间点。
 *
 * 扩展插入表格走「先 edit、再 setSelection」两条 RPC:edit 落下后表格 widget
 * 立刻创建,而选区还停在编辑插入点(表内),autoFocus 会先把焦点塞进第一个
 * 单元格;紧接着 setSelection 又把光标挪到表外 —— 用户看到的就是光标在第一格
 * 闪一下。程序化编辑后的这个小窗口里先别抢单元格:扩展马上会给最终选区。
 * 窗口过后照常执行,没有 setSelection 的扩展仍能落进单元格。
 */
let programmaticEditUntil = 0

/** 编辑桥在应用扩展的程序化编辑前调用(配合 autoFocus) */
export function noteProgrammaticEdit(ms = 200): void {
  programmaticEditUntil = Date.now() + ms
}

function autoFocus(state: TableDomState): void {
  if (state.active) return
  state.autoFocusPending = true
  const run = (attempt = 0): void => {
    if (state.active) {
      state.autoFocusPending = false
      return
    }
    if (!state.wrap.isConnected) {
      // widget DOM 还没插进编辑器(或这一轮被重建了):稍后再试。
      // 不用 requestAnimationFrame 等首帧 —— 窗口被遮挡时它可能一直不触发。
      if (attempt < 20) setTimeout(() => run(attempt + 1), 32)
      else state.autoFocusPending = false
      return
    }
    /*
     * 扩展的程序化编辑刚落下(典型:插入表格):它紧接着会用 setSelection 把
     * 光标放到最终位置。先等这个小窗口结束 —— 此刻选区还停在表内的插入点,
     * 直接抢第一格会让光标闪一下。窗口过后照常处理。
     */
    if (Date.now() < programmaticEditUntil) {
      setTimeout(() => run(attempt), Math.max(16, programmaticEditUntil - Date.now()))
      return
    }
    const view = state.view
    const head = view.state.selection.main.head
    const model = state.model
    state.autoFocusPending = false
    if (head < model.protectFrom || head > model.protectTo) return
    /*
     * 表格正上 / 正下的结构空行是源文件里的真实空行,用户可以把光标停上去
     * 输入(见 tableInputFilter)。autoFocus 每次重建都会跑,不能把这些空行
     * 上的光标当成「落在隐藏源码里」挪走,否则刚点上去准备输入就被弹回上一段。
     */
    if (!/\S/.test(view.state.doc.lineAt(head).text)) return
    const loc = locateCell(model, head)
    // 表格前后各有一个可用落点时优先用**前面**那个:它不依赖表格后面有没有空行
    const docLength = view.state.doc.length
    let safe = -1
    if (model.protectFrom > 0) {
      safe = walkOutOfTables(view, model.protectFrom - 1, -1, docLength)
    }
    if (safe < 0 && model.protectTo < docLength) {
      safe = walkOutOfTables(view, model.protectTo + 1, 1, docLength)
    }
    if (safe >= 0) view.dispatch({ selection: { anchor: safe } })
    if (loc) startEdit(state, loc.row, loc.col)
  }
  // 微任务时机:CM 已在同一个任务里把 widget DOM 插进文档,焦点能立刻落进单元格
  queueMicrotask(() => run())
}

// ---------- 表格结构控件(插/删行、列、整表) ----------

/** 让 CodeMirror 知道 widget 的高度变了(加行/删行后行高缓存不能停在旧值) */
function remeasureWidget(view: EditorView): void {
  requestAnimationFrame(() => {
    const viewState = (view as unknown as { viewState?: { mustMeasureContent?: boolean } })
      .viewState
    if (viewState) viewState.mustMeasureContent = true
    view.requestMeasure()
  })
}

/** 内置 SVG 图标:不依赖字体里有没有对应字形 */
function svgIcon(body: string, size = 14): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.innerHTML = body
  return svg
}

/** 垃圾桶图标 */
function trashIcon(): SVGSVGElement {
  return svgIcon(
    '<path d="M3 6h18"/>' +
      '<path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/>' +
      '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>' +
      '<path d="M10 11v6"/><path d="M14 11v6"/>'
  )
}

/** 复制图标(两张叠起来的纸) */
function copyIcon(): SVGSVGElement {
  return svgIcon(
    '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/>' +
      '<path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    13
  )
}

/** 复制成功时短暂显示的勾 */
function checkIcon(): SVGSVGElement {
  return svgIcon('<path d="M20 6 9 17l-5-5"/>', 13)
}

/** 所有控件都由 applyHoverControls 按鼠标位置显隐(整表三枚与行列增删一样) */
function controlButton(
  act: string,
  cls: string,
  glyph: string,
  title: string
): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = `cm-md-table-ctl ${cls}`
  btn.dataset.act = act
  btn.textContent = glyph
  btn.title = title
  btn.setAttribute('aria-label', title)
  return btn
}

/** 所有控件按钮:按下时别把焦点/选区弄丢,点击时先提交正在编辑的格子 */
function bindControl(state: TableDomState, btn: HTMLButtonElement, action: () => void): void {
  btn.addEventListener('mousedown', e => e.preventDefault())
  btn.addEventListener('click', e => {
    e.preventDefault()
    e.stopPropagation()
    if (state.active) finishEdit(state, true)
    action()
    parkCaretAfterTableAction(state.view)
  })
}

type TableAlignValue = Exclude<TableAlign, null>

const ALIGN_OPTIONS: Array<{ align: TableAlignValue; label: string }> = [
  { align: 'left', label: '左对齐' },
  { align: 'center', label: '居中' },
  { align: 'right', label: '右对齐' }
]

function isAlignMenuOpen(state: TableDomState): boolean {
  return state.controls?.alignMenu.classList.contains('is-open') ?? false
}

/** 收起对齐菜单;返回收起之前它是否开着 */
function closeAlignMenu(state: TableDomState): boolean {
  const menu = state.controls?.alignMenu
  if (!menu?.classList.contains('is-open')) return false
  menu.classList.remove('is-open')
  return true
}

/** 打开菜单前按模型刷新勾选:只有每一列都对得齐时,才认为整张表有一个统一对齐 */
function syncAlignMenu(state: TableDomState): void {
  const menu = state.controls?.alignMenu
  if (!menu) return
  const align = state.model.align
  const shared = align.length > 0 && align.every(a => a === align[0]) ? align[0] : null
  for (const item of menu.querySelectorAll<HTMLElement>('[data-align]')) {
    const on = item.dataset.align === shared
    item.classList.toggle('is-active', on)
    item.setAttribute('aria-checked', String(on))
  }
}

/**
 * 整表对齐 = 把分隔行里**每一列**的对齐标记改成同一个值。
 *
 * GFM 的对齐是按列存在分隔行上的,没有"整张表对齐"这个语法;想统一整张表,
 * 只能逐列重写 `:---` / `:---:` / `---:`。表头和数据行读的是同一份 model.align,
 * 所以一次改动同时作用于表头与正文。已是该对齐时不派发,免得留下空的撤销步骤。
 */
function setTableAlign(state: TableDomState, align: TableAlignValue): void {
  const model = state.model
  if (model.align.length > 0 && model.align.every(a => a === align)) return
  state.view.dispatch({
    changes: {
      from: model.delimiter.from,
      to: model.delimiter.to,
      insert: serializeDelimiter(Array.from({ length: model.columns }, () => align))
    }
  })
}

function buildControlLayer(state: TableDomState): void {
  const model = state.model
  const rows = allRows(model)
  const layer = state.layer
  layer.replaceChildren()

  const copyTableBtn = controlButton('copy-table', 'cm-md-table-copy', '', '复制表格')
  copyTableBtn.replaceChildren(copyIcon())
  let copyFlashTimer: ReturnType<typeof setTimeout> | null = null
  bindControl(state, copyTableBtn, () => {
    void copyTable(state).then(ok => {
      if (!copyTableBtn.isConnected) return
      copyTableBtn.replaceChildren(ok ? checkIcon() : copyIcon())
      copyTableBtn.title = ok ? '已复制' : '复制失败'
      copyTableBtn.setAttribute('aria-label', copyTableBtn.title)
      copyTableBtn.classList.toggle('is-copied', ok)
      if (copyFlashTimer) clearTimeout(copyFlashTimer)
      copyFlashTimer = setTimeout(() => {
        if (!copyTableBtn.isConnected) return
        copyTableBtn.replaceChildren(copyIcon())
        copyTableBtn.title = '复制表格'
        copyTableBtn.setAttribute('aria-label', '复制表格')
        copyTableBtn.classList.remove('is-copied')
      }, 1500)
    })
  })

  const deleteTableBtn = controlButton(
    'delete-table',
    'cm-md-table-del cm-md-table-trash',
    '',
    '删除表格'
  )
  deleteTableBtn.replaceChildren(trashIcon())
  bindControl(state, deleteTableBtn, () => deleteTable(state))

  const rowDeletes: HTMLButtonElement[] = []
  const addRows: HTMLButtonElement[] = []

  rows.forEach((_, r) => {
    // 边框上只留「删除整行」;要选中一块格子,直接在表格里按住左键拖
    const del = controlButton(
      'delete-row',
      'cm-md-table-del',
      '×',
      r !== 0 ? '删除整行' : rows.length === 1 ? '删除整张表格' : '删除表头行（下一行接替表头）'
    )
    del.dataset.row = String(r)
    bindControl(state, del, () => deleteRow(state, r))
    rowDeletes.push(del)

    const add = controlButton(
      'add-row',
      'cm-md-table-add',
      '+',
      r === 0 ? '在表头下方插入行' : '在此行下方插入行'
    )
    add.dataset.after = String(r)
    bindControl(state, add, () => insertRowAfter(state, r))
    addRows.push(add)
  })

  const colDeletes: HTMLButtonElement[] = []
  for (let c = 0; c < model.columns; c++) {
    // 与行一样:列选中靠拖动,控件只负责删整列
    const del = controlButton(
      'delete-col',
      'cm-md-table-del',
      '×',
      model.columns === 1 ? '删除整张表格（仅剩一列）' : '删除整列'
    )
    del.dataset.col = String(c)
    bindControl(state, del, () => deleteColumn(state, c))
    colDeletes.push(del)
  }

  const addCols: HTMLButtonElement[] = []
  for (let b = 0; b <= model.columns; b++) {
    const add = controlButton(
      'add-col',
      'cm-md-table-add',
      '+',
      b === 0 ? '在最左侧插入列' : b === model.columns ? '在最右侧插入列' : '在此处插入列'
    )
    add.dataset.before = String(b)
    bindControl(state, add, () => insertColumnBefore(state, b))
    addCols.push(add)
  }

  /*
   * 列宽拖拽热区:每两条列边界一个(左右边缘不拖 —— 拖表格外沿等于改整表宽度,
   * 与"列宽"是两件事)。放在控件层里,绝对定位跟着单元格边界走。
   */
  const colGrips: HTMLElement[] = []
  for (let b = 1; b < model.columns; b++) {
    const grip = document.createElement('div')
    grip.className = 'cm-md-table-col-grip'
    grip.dataset.boundary = String(b)
    grip.title = '拖动调整列宽（双击恢复内容自适应）'
    grip.setAttribute('aria-hidden', 'true')
    grip.addEventListener('mousedown', e => beginColumnResize(state, b, e))
    grip.addEventListener('dblclick', e => {
      e.preventDefault()
      e.stopPropagation()
      clearColumnWidths(state)
    })
    colGrips.push(grip)
  }

  /*
   * 整表对齐:按钮和「复制整表 / 删除整表」一起放在右上角,点开从按钮左侧展开菜单。
   * 对齐是整张表的属性,所以入口不挂在某一格/某一行上。
   */
  const alignTable = controlButton(
    'align-table',
    'cm-md-table-align',
    '≡',
    '表格对齐方式'
  )
  const alignMenu = document.createElement('div')
  alignMenu.className = 'cm-md-table-align-menu'
  alignMenu.setAttribute('role', 'menu')
  alignMenu.setAttribute('aria-label', '整张表格文字对齐')
  for (const { align, label } of ALIGN_OPTIONS) {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'cm-md-table-align-option'
    item.dataset.align = align
    item.setAttribute('role', 'menuitemradio')
    item.textContent = label
    // 和控件按钮一样:按下别把焦点从 frame / 输入框上抢走
    item.addEventListener('mousedown', e => e.preventDefault())
    item.addEventListener('click', e => {
      e.preventDefault()
      e.stopPropagation()
      setTableAlign(state, align)
      closeAlignMenu(state)
      parkCaretAfterTableAction(state.view)
    })
    alignMenu.appendChild(item)
  }
  bindControl(state, alignTable, () => {
    const menu = state.controls?.alignMenu
    if (!menu) return
    if (isAlignMenuOpen(state)) {
      closeAlignMenu(state)
      return
    }
    syncAlignMenu(state)
    menu.classList.add('is-open')
    scheduleLayout(state)
  })

  layer.append(
    copyTableBtn,
    deleteTableBtn,
    alignTable,
    alignMenu,
    ...rowDeletes,
    ...addRows,
    ...colDeletes,
    ...addCols,
    ...colGrips
  )
  state.controls = {
    copyTable: copyTableBtn,
    deleteTable: deleteTableBtn,
    rowDeletes,
    addRows,
    colDeletes,
    addCols,
    alignTable,
    alignMenu,
    colGrips
  }
  applySelectionClasses(state)
  // 重建后按上一次鼠标位置恢复"只在生效范围内显示"的状态
  applyHoverControls(state)
}

/**
 * 控件按鼠标位置显隐(整表三枚按钮与行列增删走同一套):
 *   - 鼠标在表格附近(含四周放控件的留白带)时,显示整表选择 / 对齐 / 删除;
 *   - 鼠标在哪一行/哪一列,只显示那一行/那一列的删除 ×;
 *   - 鼠标靠近某条行/列边界线(10px 内),才显示那条线对应的插入 +。
 */
function applyHoverControls(state: TableDomState): void {
  const ctl = state.controls
  if (!ctl) return
  const group = [ctl.copyTable, ctl.alignTable, ctl.deleteTable]
  const hideAll = (): void => {
    for (const b of group) b.classList.remove('is-shown')
    for (const b of ctl.rowDeletes) b.classList.remove('is-shown')
    for (const b of ctl.addRows) b.classList.remove('is-shown')
    for (const b of ctl.colDeletes) b.classList.remove('is-shown')
    for (const b of ctl.addCols) b.classList.remove('is-shown')
  }
  const hover = state.hover
  if (!hover || !state.wrap.isConnected) {
    hideAll()
    return
  }
  const headRow = state.table.tHead?.rows[0]
  if (!headRow) {
    hideAll()
    return
  }
  const tableRect = state.table.getBoundingClientRect()
  const { x, y } = hover
  /*
   * 整表三枚按钮跟着"鼠标是否在表格附近"走。判定用 frame 而不是 table:
   * frame 是表格 + 四周给控件留的 padding,按钮就浮在这圈留白里;
   * 再向外放 CTL_SHOW_MARGIN,鼠标从表格移向按钮的途中不会先把它藏起来。
   */
  const frameRect = state.frame.getBoundingClientRect()
  const nearTable =
    x >= frameRect.left - CTL_SHOW_MARGIN &&
    x <= frameRect.right + CTL_SHOW_MARGIN &&
    y >= frameRect.top - CTL_SHOW_MARGIN &&
    y <= frameRect.bottom + CTL_SHOW_MARGIN
  for (const b of group) b.classList.toggle('is-shown', nearTable)

  const trs = [headRow, ...Array.from(state.table.tBodies[0]?.rows ?? [])]
  const headCells = Array.from(headRow.cells)

  /*
   * 行列控件只在**表格本身的响应带**里算,不能只看单轴:
   * 鼠标停在表格右侧的空白处时,y 仍可能正好落在某一行上,只看 y 会让
   * 左侧行删除 × 与右侧行插入 + 凭空亮起来;列控件同理。
   * 响应带覆盖控件自己的外沿,所以"从表格移向控件"的途中不会闪没。
   */
  const rowBand =
    x >= tableRect.left - ROW_CTL_BAND_LEFT && x <= tableRect.right + ROW_CTL_BAND_RIGHT
  const colBand = y >= tableRect.top - COL_CTL_BAND_TOP && y <= tableRect.bottom

  let hoverRow = -1
  if (rowBand) {
    for (let r = 0; r < trs.length; r++) {
      const rect = trs[r].getBoundingClientRect()
      if (y >= rect.top && y <= rect.bottom) {
        hoverRow = r
        break
      }
    }
  }
  let hoverCol = -1
  if (colBand) {
    for (let c = 0; c < headCells.length; c++) {
      const rect = headCells[c].getBoundingClientRect()
      if (x >= rect.left && x <= rect.right) {
        hoverCol = c
        break
      }
    }
  }

  const EDGE = 10
  let nearRow = -1
  let bestRow = EDGE + 0.01
  if (rowBand) {
    for (let r = 0; r < trs.length; r++) {
      const d = Math.abs(y - trs[r].getBoundingClientRect().bottom)
      if (d < bestRow) {
        bestRow = d
        nearRow = r
      }
    }
  }
  let nearCol = -1
  if (colBand) {
    const boundaries = [
      tableRect.left,
      ...headCells.map(cell => cell.getBoundingClientRect().right)
    ]
    let bestCol = EDGE + 0.01
    boundaries.forEach((bx, b) => {
      const d = Math.abs(x - bx)
      if (d < bestCol) {
        bestCol = d
        nearCol = b
      }
    })
  }

  ctl.rowDeletes.forEach((b, r) => b.classList.toggle('is-shown', hoverRow === r))
  ctl.colDeletes.forEach((b, c) => b.classList.toggle('is-shown', hoverCol === c))
  ctl.addRows.forEach((b, r) => b.classList.toggle('is-shown', nearRow === r))
  ctl.addCols.forEach((b, bnd) => b.classList.toggle('is-shown', nearCol === bnd))
}

/**
 * 控件放在表格四周。顶部控件浮在表格顶边之上(负坐标),
 * 底边正好贴住表格上沿 —— 和表格之间没有空隙,鼠标移上去不会先掉出去。
 */
/** 行插入 + 在左留白居中(表格前方) */
const CTL_LEFT = 12
/** 右侧留白里行删除 × 的中心(表格后方) */
const CTL_RIGHT = 14
/**
 * 右上角整表按钮组:相对表格右边缘的横向偏移、组内纵向间距。
 * 横向偏移 32 是为了让开行删除 × (中心 +14,占 6..22),两组按钮不会叠在一起。
 */
const CTL_GROUP_X = 32
const CTL_GROUP_GAP = 20
/** 整表按钮的悬停判定在 frame 外再放宽多少(按钮本身浮在 frame 留白之外一点点) */
const CTL_SHOW_MARGIN = 16
/**
 * 行列控件的响应带(以表格边缘为基准):
 *   - 左:行插入 + 的外沿(frame 左留白 24 - 控件中心 12 - 半宽 8);
 *   - 右:行删除 × 的外沿(中心 14 + 半宽 8);
 *   - 上:顶部列按钮的外沿(中心 8 + 半宽 8)。
 * 鼠标在更远的空白处时,即使 x / y 恰好与某一行列对齐,也不点亮控件。
 */
const ROW_CTL_BAND_LEFT = 20
const ROW_CTL_BAND_RIGHT = CTL_RIGHT + 8
const COL_CTL_BAND_TOP = 16

/** 拖动列宽时每列的下限:百分比与像素取更严的那个,免得把列拖成一条缝 */
const MIN_COL_PERCENT = 4
const MIN_COL_PX = 56

function layoutControls(state: TableDomState): void {
  const { frame, table, controls } = state
  const headRow = table.tHead?.rows[0]
  if (!controls || !headRow || !table.isConnected) return
  const frameRect = frame.getBoundingClientRect()
  if (frameRect.width === 0) return
  const tableRect = table.getBoundingClientRect()
  const trs = [headRow, ...Array.from(table.tBodies[0]?.rows ?? [])]
  const place = (el: HTMLElement, x: number, y: number): void => {
    el.style.left = `${Math.round(x)}px`
    el.style.top = `${Math.round(y)}px`
  }
  const tableRight = tableRect.right - frameRect.left

  // 顶部控件底边贴住表格上沿(控件高度 16 → 中心再上移 8),不占用上下留白
  const topY = tableRect.top - frameRect.top - 8
  // 整表级三枚按钮统一放在右上角,纵向排一列:复制 → 对齐 → 删除
  const groupX = tableRight + CTL_GROUP_X
  place(controls.copyTable, groupX, topY)
  place(controls.alignTable, groupX, topY + CTL_GROUP_GAP)
  place(controls.deleteTable, groupX, topY + CTL_GROUP_GAP * 2)

  // 对齐菜单从按钮左侧展开;这里给的是菜单右上角坐标(见 .cm-md-table-align-menu)
  controls.alignMenu.style.left = `${Math.round(groupX - 10)}px`
  controls.alignMenu.style.top = `${Math.round(topY + CTL_GROUP_GAP - 10)}px`

  trs.forEach((tr, r) => {
    const rect = tr.getBoundingClientRect()
    const centerY = rect.top + rect.height / 2 - frameRect.top
    // 加号在前(左)、叉在后(右):插入贴着行下边界,删除对着行中线
    place(controls.addRows[r], CTL_LEFT, rect.bottom - frameRect.top)
    place(controls.rowDeletes[r], tableRight + CTL_RIGHT, centerY)
  })

  const headCells = Array.from(headRow.cells)
  headCells.forEach((cell, c) => {
    const rect = cell.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2 - frameRect.left
    place(controls.colDeletes[c], centerX, topY)
  })
  controls.addCols.forEach((btn, b) => {
    const x = b === 0 ? tableRect.left : headCells[b - 1]?.getBoundingClientRect().right ?? tableRect.right
    // 与列删除 × 同一带,紧贴表格上沿:列 × 不再悬得老远
    place(btn, x - frameRect.left, topY)
  })

  // 列宽拖拽热区:盖在第 i 列与第 i+1 列之间的边界上,高度跟整张表走
  controls.colGrips.forEach((grip, i) => {
    const leftCell = headCells[i]
    if (!leftCell) return
    grip.style.left = `${Math.round(leftCell.getBoundingClientRect().right - frameRect.left)}px`
    grip.style.top = `${Math.round(tableRect.top - frameRect.top)}px`
    grip.style.height = `${Math.round(tableRect.height)}px`
  })
}

/**
 * 拖动列边界调宽。
 *
 * 拖动期间只改 DOM 里的 `<colgroup>`,松手才把结果写回表格上方那行指令 ——
 * 每移动一像素就派发一次文档事务会把撤销栈和输入法状态搅乱,表格越大也越卡。
 *
 * 第一次真正拖动时表格会从「内容自适应」切成「铺满正文宽度 + 固定布局」:
 * 百分比列宽必须有一个参照宽度才有意义。这个切换会让各列按比例整体放大一次,
 * 属于预期内的视觉跳变。
 */
function beginColumnResize(state: TableDomState, boundary: number, event: MouseEvent): void {
  if (event.button !== 0) return
  const head = state.table.tHead?.rows[0]
  if (!head) return
  event.preventDefault()
  event.stopPropagation()
  if (state.active) finishEdit(state, true)
  state.cancelDrag?.()
  clearSelection(state)

  const cells = Array.from(head.cells)
  const px = cells.map(cell => cell.getBoundingClientRect().width)
  const total = px.reduce((sum, w) => sum + w, 0)
  if (!(total > 0)) return

  const startWidths = px.map(w => (w / total) * 100)
  let current = startWidths.slice()
  let moved = false
  const startX = event.clientX
  const grip = state.controls?.colGrips[boundary - 1]
  state.resizing = true
  grip?.classList.add('is-active')
  state.wrap.classList.add('is-resizing')

  const cleanup = (): void => {
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
    window.removeEventListener('blur', cancel)
    state.cancelDrag = null
    state.resizing = false
    grip?.classList.remove('is-active')
    state.wrap.classList.remove('is-resizing')
  }
  const cancel = (): void => cleanup()

  const move = (ev: MouseEvent): void => {
    if (!moved) {
      if (Math.abs(ev.clientX - startX) < 3) return
      moved = true
      // 先切到固定布局,后面的像素增量才有稳定的百分比参照
      applyColumnWidths(state, startWidths)
      state.model = { ...state.model, widths: startWidths }
    }
    const tableWidth = state.table.getBoundingClientRect().width || total
    const min = Math.max(MIN_COL_PERCENT, (MIN_COL_PX / tableWidth) * 100)
    const left = startWidths[boundary - 1]!
    const right = startWidths[boundary]!
    const delta = Math.max(
      min - left,
      Math.min(right - min, ((ev.clientX - startX) / tableWidth) * 100)
    )
    const next = startWidths.slice()
    next[boundary - 1] = left + delta
    next[boundary] = right - delta
    current = next
    applyColumnWidths(state, next)
    // 模型也换成拖动中的宽度:期间若有事务重建装饰,别用旧值把 DOM 冲回去
    state.model = { ...state.model, widths: next }
    scheduleLayout(state)
  }

  const up = (): void => {
    cleanup()
    if (!moved) return
    commitColumnWidths(state, current)
  }

  state.cancelDrag = cleanup
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
  window.addEventListener('blur', cancel)
}

/** 双击拖拽热区:删掉指令行,回到内容自适应 */
function clearColumnWidths(state: TableDomState): void {
  const model = state.model
  const view = state.view
  const doc = view.state.doc
  const widthLine = model.widthLine
  if (!widthLine) return
  // 行位置来自上一次解析;文档变过就放弃,交给下一轮装饰重建
  if (doc.sliceString(model.head.from, model.head.to) !== model.head.raw) return
  const line = doc.lineAt(widthLine.from)
  const from = line.number < doc.lines ? line.from : Math.max(0, line.from - 1)
  const to = line.number < doc.lines ? line.to + 1 : line.to
  view.dispatch({ changes: { from, to, insert: '' } })
  remeasureWidget(view)
}

/** 松手后把拖动结果写回源码;已有指令行就原地改,没有就插在表格正上方 */
function commitColumnWidths(state: TableDomState, widths: number[]): void {
  const model = state.model
  const view = state.view
  const doc = view.state.doc
  // 拖动期间文档可能被整体换掉(切文件):位置对不上就绝不落笔
  if (doc.sliceString(model.head.from, model.head.to) !== model.head.raw) return
  const normalized = normalizeWidths(widths)
  if (!normalized) return
  const line = formatWidthsDirective(normalized)
  if (model.widthLine) {
    const sourceLine = doc.lineAt(model.widthLine.from)
    view.dispatch({
      changes: { from: sourceLine.from, to: sourceLine.to, insert: `${model.widthLine.prefix}${line}` }
    })
  } else {
    const tableLine = doc.lineAt(model.from)
    const prefix = doc.sliceString(tableLine.from, model.from)
    view.dispatch({ changes: { from: tableLine.from, insert: `${prefix}${line}\n` } })
  }
  remeasureWidget(view)
}

/** 指针的 y 落在第几行(超出表格时夹到首/末行)—— 拖动时算矩形选区的下边界 */
function rowAtPointer(state: TableDomState, y: number): number | null {
  const head = state.table.tHead?.rows[0]
  if (!head) return null
  const trs = [head, ...Array.from(state.table.tBodies[0]?.rows ?? [])]
  for (let r = 0; r < trs.length; r++) {
    if (y <= trs[r].getBoundingClientRect().bottom) return r
  }
  return trs.length - 1
}

/** 指针的 x 落在第几列(超出表格时夹到首/末列)—— 拖动时算矩形选区的右边界 */
function colAtPointer(state: TableDomState, x: number): number | null {
  const head = state.table.tHead?.rows[0]
  if (!head) return null
  const cells = Array.from(head.cells)
  for (let c = 0; c < cells.length; c++) {
    if (x <= cells[c].getBoundingClientRect().right) return c
  }
  return cells.length - 1
}

function scheduleLayout(state: TableDomState): void {
  if (state.layoutScheduled) return
  state.layoutScheduled = true
  requestAnimationFrame(() => {
    state.layoutScheduled = false
    if (state.wrap.isConnected) layoutControls(state)
  })
}

function applySelectionClasses(state: TableDomState): void {
  const sel = state.selection
  if (
    sel?.kind === 'range' &&
    (sel.rowFrom < 0 ||
      sel.rowTo >= state.rows.length ||
      sel.colFrom < 0 ||
      sel.colTo >= state.model.columns)
  ) {
    state.selection = null
  }
  const active = state.selection
  for (let r = 0; r < state.rows.length; r++) {
    for (let c = 0; c < state.rows[r].length; c++) {
      const on =
        !!active &&
        (active.kind === 'table' ||
          (active.kind === 'range' &&
            r >= active.rowFrom &&
            r <= active.rowTo &&
            c >= active.colFrom &&
            c <= active.colTo))
      state.rows[r][c].classList.toggle('cm-md-table-selected', on)
    }
  }
  const ctl = state.controls
  if (!ctl) return
  // 只有整表选区给整圈描边;选一块单元格时高亮那些格子,别让人误以为整张表被选中
  state.frame.classList.toggle('is-selected', active?.kind === 'table')
}

function selectStructure(state: TableDomState, sel: TableSelection): void {
  state.selection = sel
  applySelectionClasses(state)
  state.frame.focus({ preventScroll: true })
}

function clearSelection(state: TableDomState): void {
  if (!state.selection) return
  state.selection = null
  applySelectionClasses(state)
}

function containerPrefix(doc: Text, model: TableSpec): string {
  const line = doc.lineAt(model.head.from)
  return doc.sliceString(line.from, model.head.from)
}

/** 删除一整行源码(连同容器前缀与一个换行) */
function lineRemoval(doc: Text, row: TableRowSpec): { from: number; to: number } {
  const line = doc.lineAt(row.from)
  if (line.number < doc.lines) return { from: line.from, to: line.to + 1 }
  return { from: line.from > 0 ? line.from - 1 : line.from, to: line.to }
}

function sortedChanges<T extends { from: number }>(changes: T[]): T[] {
  return changes.slice().sort((a, b) => a.from - b.from)
}

function deleteTable(state: TableDomState): void {
  const view = state.view
  const doc = view.state.doc
  const first = doc.lineAt(state.model.from)
  const last = doc.lineAt(state.model.to)
  // 列宽指令行跟着表格一起删,否则会留下一行指向不存在表格的注释
  let from = state.model.widthLine?.from ?? first.from
  let to = last.to
  if (to < doc.length) to += 1
  else if (from > 0) from -= 1
  state.selection = null
  if (from >= to) return
  /*
   * userEvent 标成 delete:emptyParagraphsField 会把光标落到的这条空行记成
   * 「用户空段落」,删表后原位置留下的那条空行才不会在光标移走时被当成结构
   * 空行收紧掉(用户看到的是第二行凭空消失、两个段落贴在一起)。
   */
  view.dispatch({
    changes: { from, to, insert: '' },
    selection: { anchor: from },
    userEvent: 'delete'
  })
  view.focus()
}

function deleteRow(state: TableDomState, index: number): void {
  deleteRows(state, [index])
}

/**
 * 删除连续/多行(点某一行的 ×;拖动选中的矩形只清空内容,不动表格结构)。
 *
 * 表头是 Markdown 表格的必需行:
 *   - 选中了表头且有没被选中的数据行 → 让第一条没被选中的数据行接替表头;
 *   - 所有行都被选中(或选中表头但已经没有数据行)→ 整张表删掉。
 */
function deleteRows(state: TableDomState, indices: number[]): void {
  const model = state.model
  const doc = state.view.state.doc
  const rows = allRows(model)
  const selected = [...new Set(indices)]
    .filter(i => Number.isInteger(i) && i >= 0 && i < rows.length)
    .sort((a, b) => a - b)
  if (selected.length === 0) return
  if (selected.length === rows.length) {
    deleteTable(state)
    return
  }

  const isSelected = new Set(selected)
  const headerSelected = isSelected.has(0)
  let promote: number | null = null
  if (headerSelected) {
    promote = rows.findIndex((_, i) => i > 0 && !isSelected.has(i))
    if (promote < 0) {
      deleteTable(state)
      return
    }
  }

  state.selection = null
  const changes: Array<{ from: number; to: number; insert: string }> = []
  if (promote !== null) {
    changes.push({
      from: model.head.from,
      to: model.head.to,
      insert: serializeRow(rows[promote].cells, model.columns)
    })
  }
  for (const i of selected) {
    if (i === 0) continue
    changes.push({ ...lineRemoval(doc, rows[i]), insert: '' })
  }
  if (promote !== null) {
    // 接替表头的那一行原来那行也要删掉(内容已经搬到表头上了)
    changes.push({ ...lineRemoval(doc, rows[promote]), insert: '' })
  }
  state.view.dispatch({ changes: sortedChanges(changes) })
}

function deleteColumn(state: TableDomState, col: number): void {
  deleteColumns(state, [col])
}

/** 删列后的宽度:去掉对应条目后重新归一化 */
function widthsAfterDelete(widths: number[], selected: Set<number>): number[] | null {
  return normalizeWidths(widths.filter((_, i) => !selected.has(i)))
}

/**
 * 插列后的宽度:把相邻列(插在最右端时是最后一列)的份额对半分给新列。
 * 不重新平均分配 —— 用户已经调好的其他列不该被一次插入打乱。
 */
function widthsAfterInsert(widths: number[], before: number): number[] | null {
  if (widths.length === 0) return null
  const index = Math.min(Math.max(before, 0), widths.length - 1)
  const next = widths.slice()
  const share = next[index]! / 2
  next[index] = share
  next.splice(before, 0, share)
  return normalizeWidths(next)
}

/** 删除连续/多列(点某一列的 ×;拖动选中的矩形只清空内容,不动表格结构) */
function deleteColumns(state: TableDomState, cols: number[]): void {
  const model = state.model
  const selected = [...new Set(cols)]
    .filter(i => Number.isInteger(i) && i >= 0 && i < model.columns)
    .sort((a, b) => a - b)
  if (selected.length === 0) return
  // 一列都不剩的表格不成立:所有列都被选中 = 删整张表
  if (selected.length === model.columns) {
    deleteTable(state)
    return
  }
  const isSelected = new Set(selected)
  const remaining = model.columns - selected.length
  const nextAlign = model.align.filter((_, i) => !isSelected.has(i))
  const changes: Array<{ from: number; to: number; insert: string }> = []
  for (const row of allRows(model)) {
    const cells: Array<{ text: string }> = []
    for (let i = 0; i < model.columns; i++) {
      if (!isSelected.has(i)) cells.push({ text: row.cells[i]?.text ?? '' })
    }
    changes.push({ from: row.from, to: row.to, insert: serializeRow(cells, remaining) })
  }
  changes.push({
    from: model.delimiter.from,
    to: model.delimiter.to,
    insert: serializeDelimiter(nextAlign)
  })
  if (model.widthLine && model.widths) {
    const nextWidths = widthsAfterDelete(model.widths, isSelected)
    if (nextWidths) {
      changes.push({
        from: model.widthLine.from,
        to: model.widthLine.to,
        insert: `${model.widthLine.prefix}${formatWidthsDirective(nextWidths)}`
      })
    }
  }
  state.selection = null
  state.view.dispatch({ changes: sortedChanges(changes) })
}

function insertRowAfter(state: TableDomState, after: number): void {
  const model = state.model
  const doc = state.view.state.doc
  const rows = allRows(model)
  if (after < 0 || after >= rows.length) return
  const empty = Array.from({ length: model.columns }, () => ({ text: '' }))
  const text = serializeRow(empty, model.columns)
  let change: { from: number; insert: string }
  if (after + 1 < rows.length) {
    const target = rows[after + 1]
    const line = doc.lineAt(target.from)
    const prefix = doc.sliceString(line.from, target.from)
    change = { from: line.from, insert: `${prefix}${text}\n` }
  } else {
    const line = doc.lineAt(model.to)
    change = { from: line.to, insert: `\n${containerPrefix(doc, model)}${text}` }
  }
  state.selection = null
  const before = new Set(renderedTables)
  state.view.dispatch({ changes: change })
  startEditAfterChange(state, before, after + 1, 0)
}

function insertColumnBefore(state: TableDomState, before: number): void {
  const model = state.model
  if (before < 0 || before > model.columns) return
  const align = preferredColumnAlign(model.align, before)
  const nextAlign = [...model.align.slice(0, before), align, ...model.align.slice(before)]
  const changes: Array<{ from: number; to: number; insert: string }> = []
  for (const row of allRows(model)) {
    const cells: Array<{ text: string }> = []
    for (let i = 0; i < model.columns; i++) {
      if (i === before) cells.push({ text: '' })
      cells.push({ text: row.cells[i]?.text ?? '' })
    }
    if (before === model.columns) cells.push({ text: '' })
    changes.push({ from: row.from, to: row.to, insert: serializeRow(cells, model.columns + 1) })
  }
  changes.push({
    from: model.delimiter.from,
    to: model.delimiter.to,
    insert: serializeDelimiter(nextAlign)
  })
  if (model.widthLine && model.widths) {
    const nextWidths = widthsAfterInsert(model.widths, before)
    if (nextWidths) {
      changes.push({
        from: model.widthLine.from,
        to: model.widthLine.to,
        insert: `${model.widthLine.prefix}${formatWidthsDirective(nextWidths)}`
      })
    }
  }
  state.selection = null
  const known = new Set(renderedTables)
  state.view.dispatch({ changes: sortedChanges(changes) })
  startEditAfterChange(state, known, 0, before)
}

/**
 * 清空矩形选区里所有单元格的内容(格子本身留在表里)。
 *
 * 选区现在是"一块格子"而不是"整行/整列":删掉行/列会把表格结构改掉,
 * 与用户在选中的那几格上按 Delete 的预期不符。删行/列仍走行/列控件上的 ×。
 * 空行也重写一遍没有意义,所以只提交真正有内容的行;整块都空时一个事务都不派发。
 */
function clearRange(
  state: TableDomState,
  sel: { rowFrom: number; rowTo: number; colFrom: number; colTo: number }
): void {
  const model = state.model
  const rows = allRows(model)
  const changes: Array<{ from: number; to: number; insert: string }> = []
  for (let r = sel.rowFrom; r <= sel.rowTo; r++) {
    const row = rows[r]
    if (!row) continue
    let changed = false
    const cells = row.cells.map((cell, c) => {
      if (c < sel.colFrom || c > sel.colTo || cell.text === '') return { text: cell.text }
      changed = true
      return { text: '' }
    })
    if (!changed) continue
    changes.push({ from: row.from, to: row.to, insert: serializeRow(cells, model.columns) })
  }
  if (changes.length === 0) return
  state.view.dispatch({ changes: sortedChanges(changes) })
}

function deleteSelection(state: TableDomState): void {
  const sel = state.selection
  if (!sel) return
  if (sel.kind === 'table') deleteTable(state)
  else clearRange(state, sel)
}

// ---------- 单元格区域:复制 / 粘贴 ----------

/**
 * 选区里的单元格文字(表格源码里的语义文本,Markdown 标记原样保留)。
 *
 * 复制的是 `cell.text` 而不是 DOM 的 textContent:渲染态下 `**粗体**` 已经变成
 * `<strong>粗体</strong>`,按 DOM 取字会丢掉标记;而粘贴回表格时我们写的正是
 * 源码,两边必须对称。整表选区按全部列展开(表头也包含在内)。
 */
function selectionGrid(state: TableDomState): string[][] | null {
  const sel = state.selection
  if (!sel) return null
  const model = state.model
  const rows = allRows(model)
  if (rows.length === 0) return null
  const cols = model.columns
  const cellText = (r: number, c: number): string => rows[r]?.cells[c]?.text ?? ''
  if (sel.kind === 'table') {
    return rows.map((_, r) => Array.from({ length: cols }, (_, c) => cellText(r, c)))
  }
  const rowFrom = Math.max(0, Math.min(sel.rowFrom, rows.length - 1))
  const rowTo = Math.max(rowFrom, Math.min(sel.rowTo, rows.length - 1))
  const colFrom = Math.max(0, Math.min(sel.colFrom, cols - 1))
  const colTo = Math.max(colFrom, Math.min(sel.colTo, cols - 1))
  const grid: string[][] = []
  for (let r = rowFrom; r <= rowTo; r++) {
    const line: string[] = []
    for (let c = colFrom; c <= colTo; c++) line.push(cellText(r, c))
    grid.push(line)
  }
  return grid
}

/** 选区覆盖的列各自的对齐方式(复制到 HTML 时带上,贴回正文才不会丢) */
function selectionAligns(state: TableDomState): TableAlign[] {
  const sel = state.selection
  if (!sel) return []
  if (sel.kind === 'table') return state.model.align
  const cols = state.model.columns
  const colFrom = Math.max(0, Math.min(sel.colFrom, cols - 1))
  const colTo = Math.max(colFrom, Math.min(sel.colTo, cols - 1))
  return state.model.align.slice(colFrom, colTo + 1)
}

/**
 * 复制整张表:全部行 × 全部列(含表头)。
 *
 * 纯文本用 TSV、同时写一份 HTML,与「选中整表 Ctrl+C」同格式 ——
 * 贴进 Excel / 文档是表格,贴回正文也能被 tablePaste 还原成 Markdown 表格。
 */
function copyTable(state: TableDomState): Promise<boolean> {
  const model = state.model
  const rows = allRows(model)
  const grid = rows.map(row =>
    Array.from({ length: model.columns }, (_, c) => row.cells[c]?.text ?? '')
  )
  return copyRichText(gridToTsv(grid), gridToHtml(grid, model.align))
}

function gridToTsv(grid: string[][]): string {
  return grid.map(row => row.join('\t')).join('\n')
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * 给表格外的应用(Excel / 文档)一份 HTML,纯文本仍是 TSV —— 两边都贴得进去。
 *
 * 每格带上 `data-align`:贴回正文时(见 editor/tablePaste.ts)要靠它把列对齐
 * 还原成分隔行里的 `:---:` / `---:`,否则复制粘贴一圈后居中会变成左对齐。
 */
function gridToHtml(grid: string[][], aligns: TableAlign[] = []): string {
  const rows = grid
    .map(
      row =>
        `<tr>${row
          .map((cell, c) => {
            const align = aligns[c] ? ` data-align="${aligns[c]}"` : ''
            return `<td${align}>${escapeHtmlText(cell)}</td>`
          })
          .join('')}</tr>`
    )
    .join('')
  return `<table>${rows}</table>`
}

/**
 * 把矩形选区写进这次 copy 事件。
 *
 * 不能等 keydown 里自己调 `execCommand('copy')`:实测 Chromium 处理 Ctrl+C 时
 * 会**先**派发 copy 事件、再把它送到目标的 keydown 监听器,keydown 里再发一次
 * 也不会产生新的 copy 事件。所以唯一可靠的时机是监听这个原生 copy 事件。
 *
 * 监听必须挂在 widget 上并用**捕获**阶段:CodeMirror 在 contentDOM 上也有 copy
 * 处理器,文档里没有选中文本时它会 preventDefault 且不写任何数据,冒泡到
 * document 时已经晚了。捕获阶段先于祖先/目标的冒泡处理器。
 */
function copySelectionTo(event: ClipboardEvent, state: TableDomState): boolean {
  // 正在编辑某一格:按浏览器的常规行为复制格内选中的文字
  if (state.active) return false
  const grid = selectionGrid(state)
  if (!grid) return false
  const data = event.clipboardData
  // 拿不到 clipboardData 时别拦:让浏览器的默认复制去处理,至少不会吞掉按键
  if (!data) return false
  data.setData('text/plain', gridToTsv(grid))
  data.setData('text/html', gridToHtml(grid, selectionAligns(state)))
  event.preventDefault()
  /*
   * 必须在捕获阶段截住整个事件:CodeMirror 在 contentDOM 上的 copy 处理器会
   * `clearData()` 再按它自己的文档选区重写剪贴板。焦点在表格 frame 上时那个
   * 选区是空的 —— 不 stopPropagation 的话,我们刚写进去的 TSV 会被它抹掉。
   */
  event.stopPropagation()
  return true
}

/**
 * 剪贴板文本 → 矩形网格。行用换行、列用制表符分隔(Excel / 表格软件的通用格式)。
 *
 * 末尾单个空行不算一行(Excel 复制时总是带一个),否则每次粘贴都会多出一行空行。
 */
export function parseClipboardGrid(text: string): string[][] | null {
  if (!text) return null
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) return null
  return lines.map(line => line.split('\t'))
}

/** 剪贴板 HTML 里有没有真表格(iMark 自己复制表格、Excel 都会带) */
export function htmlHasTable(html: string): boolean {
  return /<table[\s>]/i.test(html)
}

/** HTML 行内标签 → Markdown。只处理格子里用得上的几种,不认识的标签取文字 */
export function inlineMarkdown(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (!(node instanceof Element)) return ''
  const children = (): string => Array.from(node.childNodes, inlineMarkdown).join('')
  switch (node.tagName) {
    case 'STRONG':
    case 'B': {
      const text = children().trim()
      return text ? `**${text}**` : ''
    }
    case 'EM':
    case 'I': {
      const text = children().trim()
      return text ? `*${text}*` : ''
    }
    case 'CODE': {
      const code = node.textContent ?? ''
      return code ? `\`${code}\`` : ''
    }
    case 'A': {
      const text = children().trim()
      const href = node.getAttribute('href') ?? ''
      return href && text ? `[${text}](${href})` : text
    }
    case 'BR':
      return ' '
    case 'UL':
    case 'OL':
      // 嵌套列表不折进上一条
      return ''
    case 'P':
    case 'DIV':
    case 'LI':
      return `${children()} `
    default:
      return children()
  }
}

interface ClipboardList {
  ordered: boolean
  start: number
  items: string[]
}

/** 浏览器复制渲染列表时,text/plain 里通常没有 `-`/序号,从 HTML 的 <li> 找回来 */
function clipboardHtmlList(html: string): ClipboardList | null {
  if (!html || !/<li[\s>]/i.test(html)) return null
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(html, 'text/html')
  } catch {
    return null
  }
  const list = doc.querySelector('ul, ol')
  if (!list) return null
  const items = Array.from(list.querySelectorAll(':scope > li'))
    .map(li => inlineMarkdown(li).replace(/\s+/g, ' ').trim())
    .filter(item => item.length > 0)
  if (items.length === 0) return null
  const ordered = list.tagName === 'OL'
  const start = Number.parseInt(list.getAttribute('start') ?? '1', 10)
  return { ordered, start: Number.isFinite(start) && start > 0 ? start : 1, items }
}

/** 一行文字是不是已经带着列表标记(`- ` / `1. ` / `• `) */
const CELL_LIST_LINE = /^\s*(?:[-+*•]|\d{1,9}[.)、])\s+/

/**
 * 多行剪贴板文本 → **一格**的源码。
 *
 * 表格格子的源码只能占一行,但换行/列表在剪贴板里都是结构信息:
 *   1. 原文已经带列表标记 → 保留标记,用 `；` 隔开(单元格列表语法,见 cellList.ts);
 *   2. 从渲染态列表复制(text/plain 没有标记)→ 从 HTML 的 <li> 把标记找回来,
 *      粗体/斜体/代码/链接也顺手转回行内 Markdown;
 *   3. 普通多行文本 → 折成一段,和旧行为一致。
 */
function clipboardTextForCell(raw: string, html: string): string {
  const text = raw.replace(/\r\n?/g, '\n').trim()
  if (!text) return ''
  const lines = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
  if (lines.length === 0) return ''
  if (CELL_LIST_LINE.test(lines[0]!)) {
    return lines.map(line => line.replace(/[;；]\s*$/, '')).join('；')
  }
  const list = clipboardHtmlList(html)
  if (list && list.items.length === lines.length && list.items.length > 1) {
    return list.items
      .map((item, index) => (list.ordered ? `${list.start + index}. ${item}` : `- ${item}`))
      .join('；')
  }
  return lines.join(' ')
}

/**
 * 把一块网格从 `(anchorRow, anchorCol)` 起写进表格。
 *
 * 与逐格调用编辑不同,这里**一次性重写整张表的源码**:粘贴可能同时要加列
 * (分隔行得跟着改)和加行,分成多笔事务既难排序也容易让中间态落进一次
 * 装饰重建里。整表替换只有一个变更范围,行前缀(引用块 / 缩进)按原样补回。
 *
 * 超出表格右/下边界的部分会让表格长大;新增列的对齐沿用
 * preferredColumnAlign,与「+」插列保持一致。
 */
function pasteGrid(state: TableDomState, anchorRow: number, anchorCol: number, grid: string[][]): void {
  if (grid.length === 0) return
  const model = state.model
  const rows = allRows(model)
  if (rows.length === 0) return
  const anchorR = Math.max(0, anchorRow)
  const anchorC = Math.max(0, anchorCol)
  const gridWidth = Math.max(...grid.map(row => row.length), 1)
  const columns = Math.max(model.columns, anchorC + gridWidth)
  const rowCount = Math.max(rows.length, anchorR + grid.length)

  const align = model.align.slice()
  // 用**正在生长**的 align 判断:一次粘贴可能加好几列,后加的要跟上前一列
  while (align.length < columns) align.push(preferredColumnAlign(align, align.length))

  const matrix: string[][] = []
  for (let r = 0; r < rowCount; r++) {
    const line: string[] = []
    for (let c = 0; c < columns; c++) line.push(rows[r]?.cells[c]?.text ?? '')
    matrix.push(line)
  }
  for (let r = 0; r < grid.length; r++) {
    const row = grid[r]
    for (let c = 0; c < row.length; c++) {
      matrix[anchorR + r][anchorC + c] = normalizeCellText(row[c])
    }
  }

  const doc = state.view.state.doc
  const prefix = containerPrefix(doc, model)
  const serialize = (cells: string[]): string =>
    serializeRow(cells.map(text => ({ text })), columns)
  const lines = [serialize(matrix[0])]
  lines.push(serializeDelimiter(align))
  for (let r = 1; r < matrix.length; r++) lines.push(`${prefix}${serialize(matrix[r])}`)

  state.selection = null
  const before = new Set(renderedTables)
  state.view.dispatch({
    changes: { from: model.from, to: model.to, insert: lines.join('\n') }
  })
  startEditAfterChange(state, before, anchorR, anchorC)
}

/**
 * GFM 表格:整块渲染成真表格,并支持**在渲染态直接编辑单元格**。
 *
 * 这个 widget 只替换**表头那一行**,其余行由 cm-md-table-void 折叠成零高度
 * (与块级公式同一套做法 —— CM 不允许扩展提供跨行 replace)。
 *
 * 与 Math/Image 那些 widget 不同,这里 `ignoreEvent` 为真:点击不再交给 CodeMirror
 * 映射进源码区(那会整张表翻回 Markdown),而是自己把单元格切成 contenteditable。
 * 提交(回车/Tab/失焦)时按**整行**重写源码里的那一行 —— 单元格里的 `|` 会被转义,
 * 空单元格、缺列都由序列化统一补齐。
 */
export class TableWidget extends WidgetType {
  constructor(readonly spec: TableSpec) {
    super()
  }

  /**
   * 只有**位置和内容逐项完全一致**时才认为相等(见 sameTableModel)。
   *
   * 相等时 CM 整块复用旧 tile,连 updateDOM 都不调用 —— 因为两个模型连绝对
   * 偏移都相同,DOM 里挂的旧 TableDomState 依然正确,跳过更新不会让模型过期。
   * 只要内容或任何一个位置变了就返回 false,走 updateDOM 就地刷新。
   *
   * 不能只比内容:在表格上方打字会让整张表平移,内容没变但偏移全变了,
   * 复用旧状态会让之后的单元格提交写到错误的偏移上。
   */
  eq(other: TableWidget): boolean {
    return sameTableModel(this.spec, other.spec)
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-md-table-widget cm-md-widget'
    // 表格四周要留出放控件的位置:顺序是「上留白 → 表格 → 右留白」,左留白在 frame 的 padding 里
    const frame = document.createElement('div')
    frame.className = 'cm-md-table-frame'
    frame.tabIndex = -1
    const table = document.createElement('table')
    const layer = document.createElement('div')
    layer.className = 'cm-md-table-ctl-layer'
    frame.append(table, layer)
    wrap.appendChild(frame)

    const state: TableDomState = {
      wrap,
      frame,
      table,
      layer,
      rows: [],
      rendered: [],
      aligns: [],
      widths: null,
      view,
      model: this.spec,
      tableFrom: this.spec.from,
      active: null,
      selection: null,
      controls: null,
      layoutScheduled: false,
      hover: null,
      cancelDrag: null,
      resizing: false,
      autoFocusPending: false
    }
    tableStates.set(wrap, state)
    tableStateBySpec.set(this.spec, state)
    renderedTables.add(state)
    bindTableEvents(state)
    buildStructure(state)
    /*
     * 表格高度会随内容/增删行变化。CM 的行高缓存按 DOM 实测,不通知它就还按旧高度
     * 算滚动与点击位置(点表格中心会把光标映射到别处)。Mermaid 那块也用了同一套。
     */
    const observer = new ResizeObserver(() => {
      scheduleLayout(state)
      remeasureWidget(view)
    })
    observer.observe(wrap)
    // 列宽变化会改变表格自身的盒子(列边界随之移动),热区/控件要重新量
    observer.observe(state.table)
    resizeObservers.set(wrap, observer)
    autoFocus(state)
    return wrap
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const state = tableStates.get(dom)
    if (!state) return false
    /*
     * 表首位置是这块 DOM 的**身份**。CM 的 widget 复用池是跨位置共享的:
     * 文档里有两张表时,它可能拿 B 的 DOM 来问"能不能改成 A"。位置对不上就
     * 直接拒绝(返回 false,CM 会给这张表新造 DOM)—— 否则两张表的 DOM 会互换,
     * 正在输入的那一格会被整块抽走。
     *
     * 但位置变化**不等于换了一张表**:在表格上方打字时,整张表只是往后平移,
     * 源码一字未改。如果位置不同就一律拒绝,每敲一个字 CM 都要把整块表格 DOM
     * (所有行/单元格/控件)重新造一遍 —— 表格越大,打字越卡。所以位置不同时
     * 再比一次内容:完全一致就是同一张表平移了,接受它并更新位置。
     * 内容不同才可能真的是别的表,仍然拒绝。
     */
    if (state.tableFrom !== this.spec.from && !sameTableSource(state.model, this.spec)) return false
    state.tableFrom = this.spec.from
    state.view = view
    state.model = this.spec
    tableStateBySpec.set(this.spec, state)
    syncCells(state)
    return true
  }

  // 点击由单元格自己处理;返回 true 让 CodeMirror 不要把它映射成文档位置
  ignoreEvent(): boolean {
    return true
  }

  destroy(dom: HTMLElement): void {
    const state = tableStates.get(dom)
    if (!state) return
    /*
     * widget 在编辑过程中被销毁:宿主行滚出视口、同一行上的别的装饰变化让
     * 这一行重建,都会走到这里。此时单元格里的字还只在 DOM 里 —— 直接
     * releaseActive 会把刚输入的内容一起丢掉。
     *
     * CodeMirror 的更新过程里不能 dispatch,推到微任务;flushActive 自带
     * 「行源码没变才落笔」的守卫,文档被整个换掉时会拒绝写入。
     */
    const pending = state.active
    state.cancelDrag?.()
    releaseActive(state)
    if (pending) {
      queueMicrotask(() => {
        if (state.active) return
        state.active = pending
        try {
          flushActive(state)
        } catch {
          /* 视图已销毁 */
        }
        state.active = null
        activeTableStates.delete(state)
      })
    }
    state.selection = null
    resizeObservers.get(dom)?.disconnect()
    resizeObservers.delete(dom)
    tableStates.delete(dom)
    renderedTables.delete(state)
  }
}

/** 表格源模型里的所有绝对位置按变更平移 */
function shiftTableSpec(spec: TableSpec, changes: ChangeSet): void {
  const map = (pos: number): number => changes.mapPos(pos, 1)
  spec.from = map(spec.from)
  spec.to = map(spec.to)
  spec.protectFrom = map(spec.protectFrom)
  spec.protectTo = map(spec.protectTo)
  spec.delimiter.from = map(spec.delimiter.from)
  spec.delimiter.to = map(spec.delimiter.to)
  if (spec.widthLine) {
    spec.widthLine.from = map(spec.widthLine.from)
    spec.widthLine.to = map(spec.widthLine.to)
    spec.widthLine.textFrom = map(spec.widthLine.textFrom)
    spec.widthLine.textTo = map(spec.widthLine.textTo)
  }
  const rows = [spec.head, ...spec.body]
  for (const row of rows) {
    row.from = map(row.from)
    row.to = map(row.to)
    for (const cell of row.cells) {
      cell.from = map(cell.from)
      cell.to = map(cell.to)
    }
  }
}

/**
 * 表格 widget 能否走「只平移位置」的快速路径。
 *
 * 正在编辑单元格 / 拖列宽时内部状态与模型不一致,交给完整重建的 updateDOM 处理。
 */
export function canShiftTablePositions(widget: TableWidget): boolean {
  const state = tableStateBySpec.get(widget.spec)
  if (!state) return true
  return !state.resizing && !state.active && state.model === widget.spec
}

/** 平移表格 widget 的源码位置;已渲染的 DOM 状态共用同一个 TableSpec 对象,随之生效 */
export function shiftTablePositions(widget: TableWidget, changes: ChangeSet): void {
  const spec = widget.spec
  shiftTableSpec(spec, changes)
  const state = tableStateBySpec.get(spec)
  if (state) state.tableFrom = spec.from
}

/**
 * 进入单元格编辑后把 CodeMirror 选区收进表格自己的源码范围。
 *
 * 表格自己接管点击(`ignoreEvent` 为真),不会触发编辑器的选区更新。如果点表格
 * 之前光标停在图片 / Mermaid / 公式 / 行内代码等块的源码态(例如先点了画布图片),
 * 选区会一直留在那块上,点完表格后那张图仍然显示 Markdown 源码。
 *
 * 这里要等单元格已经拿到焦点后再调用(此时 `keepCaretOutOfTables` 会跳过表格内
 * 选区),并把选区放到表格首行而不是旁边的结构空行:结构空行被当作当前空段落会
 * 改变表格宿主行的行装饰,CodeMirror 会连带重建整块表格 DOM,把刚打开的单元格
 * 冲掉。表格自身源码行非空,选区停在这里不会改变行类,表格照常渲染,旧选区也
 * 不再压着图片 / 公式保持源码态。
 */
function parkCaretInTable(state: TableDomState): void {
  const view = state.view
  const model = state.model
  const head = view.state.selection.main.head
  if (head >= model.protectFrom && head <= model.protectTo) return
  view.dispatch({ selection: { anchor: model.from } })
}

/**
 * 表格结构控件(加/删行列、对齐、复制、删表等)执行完之后同样把选区收进表格。
 * 这些按钮也走 preventDefault + 自己处理点击,不会让 CM 更新选区;动作可能已经
 * 改过文档,所以从当前仍挂载的表格状态里取最新模型,而不是闭包里那份旧 state。
 */
function parkCaretAfterTableAction(view: EditorView): void {
  const head = view.state.selection.main.head
  for (const state of renderedTables) {
    if (state.view !== view || !state.wrap.isConnected) continue
    const model = state.model
    if (head >= model.protectFrom && head <= model.protectTo) return
    view.dispatch({ selection: { anchor: model.from } })
    return
  }
}

function bindTableEvents(state: TableDomState): void {
  const wrap = state.wrap

  // 鼠标位置决定哪个控件该出现(见 applyHoverControls)
  wrap.addEventListener('mousemove', (e: MouseEvent) => {
    state.hover = { x: e.clientX, y: e.clientY }
    applyHoverControls(state)
  })
  wrap.addEventListener('mouseleave', () => {
    state.hover = null
    closeAlignMenu(state)
    applyHoverControls(state)
  })

  wrap.addEventListener('mousedown', (e: MouseEvent) => {
    if (e.button !== 0) return
    const target = e.target instanceof Element ? e.target : null
    // 点到对齐菜单/对齐按钮以外的地方 → 收起菜单(按钮自身由 click 负责开合)
    const keepAlignMenu =
      !!target?.closest('.cm-md-table-align-menu') ||
      !!target?.closest('[data-act="align-table"]')
    if (!keepAlignMenu) closeAlignMenu(state)
    // 结构控件自己处理点击;别让它触发单元格编辑,也别让焦点从表格上跑掉
    if (target?.closest('[data-act]')) {
      e.preventDefault()
      return
    }
    const cell = target?.closest<HTMLElement>('th, td')
    if (!cell || !wrap.contains(cell)) return
    const startRow = Number(cell.dataset.row)
    const startCol = Number(cell.dataset.col)
    if (!Number.isFinite(startRow) || !Number.isFinite(startCol)) return
    /*
     * 正在编辑的那一格:按下先交给浏览器做选词/选字。只有指针拖**出**这一格
     * (用户是在跨行/跨列拖)才接管成表格选区 —— 否则从刚点过的格子开始拖,
     * 永远只能选中格内的文字,拖选在编辑态下就成了死操作。
     */
    const editingHere = state.active?.cell === cell
    if (!editingHere) e.preventDefault()
    state.cancelDrag?.()

    /*
     * 单击 = 编辑这一格;按住拖动 = 选中「起点格 ↔ 当前指针所在格」围出的矩形。
     * 编辑推迟到 mouseup 才发生 —— 否则 mousedown 一进 contenteditable,
     * 拖动就变成了在格子里选字。窗口级的 mousemove/mouseup 保证拖出表格
     * (甚至拖到窗口边缘)也能继续选中。
     */
    const downX = e.clientX
    const downY = e.clientY
    let moved = false
    // 编辑态下先不接管拖动;拖出单元格时 claimDrag 会把它切换成表格选区
    let claimed = !editingHere
    const leaveCell = (ev: MouseEvent): { x: boolean; y: boolean } => {
      const rect = cell.getBoundingClientRect()
      return {
        x: ev.clientX < rect.left || ev.clientX > rect.right,
        y: ev.clientY < rect.top || ev.clientY > rect.bottom
      }
    }
    const claimDrag = (): void => {
      claimed = true
      moved = true
      if (state.active?.cell === cell) {
        // 先把这一格的文字刷回文档、收起输入框,再画表格选区
        finishEdit(state, true)
        window.getSelection()?.removeAllRanges()
      }
    }
    const move = (ev: MouseEvent): void => {
      const dx = ev.clientX - downX
      const dy = ev.clientY - downY
      if (!claimed) {
        const out = leaveCell(ev)
        if (!out.x && !out.y) return
        claimDrag()
      } else if (!moved) {
        if (Math.abs(dx) + Math.abs(dy) < 5) return
        moved = true
      }
      const row = rowAtPointer(state, ev.clientY)
      const col = colAtPointer(state, ev.clientX)
      if (row === null || col === null) return
      state.selection = {
        kind: 'range',
        rowFrom: Math.min(startRow, row),
        rowTo: Math.max(startRow, row),
        colFrom: Math.min(startCol, col),
        colTo: Math.max(startCol, col)
      }
      applySelectionClasses(state)
    }
    const cleanup = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      window.removeEventListener('blur', cancel)
      state.cancelDrag = null
    }
    const cancel = (): void => cleanup()
    const up = (ev: MouseEvent): void => {
      cleanup()
      if (moved) {
        const sel = state.selection
        /*
         * 只拖选了一格**空格子**:直接进入编辑,而不是停在结构选区。
         *
         * frame 本身不可编辑、只拿到焦点时,输入法会把组字写进最近的
         * contenteditable 祖先(`.cm-content`),也就是表格背后的隐藏源码:
         * 字进了文档、格子里却没有。空格子没有可复制的内容,选区在这里没有
         * 意义;直接进编辑,中文输入才有落点。有内容的格子仍保留选区,
         * 复制 / 粘贴整格照旧可用;多格选区也保持原样(整块同步输入)。
         */
        if (
          sel?.kind === 'range' &&
          sel.rowFrom === sel.rowTo &&
          sel.colFrom === sel.colTo &&
          !(rowOf(state.model, sel.rowFrom)?.cells[sel.colFrom]?.text ?? '')
        ) {
          clearSelection(state)
          startEdit(state, sel.rowFrom, sel.colFrom, ev.clientX, ev.clientY)
          parkCaretInTable(state)
          return
        }
        // 其余情况:把焦点交给 frame,接下来按 Delete 就能清空这些格
        state.frame.focus({ preventScroll: true })
        parkCaretInTable(state)
        return
      }
      // 编辑态里的单击/选字:光标位置和选区由浏览器已经处理好,别再重进一次编辑
      if (editingHere) return
      clearSelection(state)
      startEdit(state, startRow, startCol, ev.clientX, ev.clientY)
      parkCaretInTable(state)
    }
    state.cancelDrag = cleanup
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    window.addEventListener('blur', cancel)
  })

  // Ctrl+C:拖选出来的矩形写成 TSV / HTML(见 copySelectionTo)
  wrap.addEventListener('copy', (e: ClipboardEvent) => copySelectionTo(e, state), true)

  wrap.addEventListener('keydown', (e: KeyboardEvent) => {
    const active = state.active
    if (active) {
      // 单元格里的按键不要再冒泡给 CodeMirror —— 否则 Backspace/Delete
      // 可能落到编辑器那个**被隐藏的**选区上,删掉看不见的源码
      e.stopPropagation()
      if (e.isComposing) return
      /*
       * Ctrl/Cmd+Z(重做是 Ctrl+Shift+Z / Ctrl+Y)。
       *
       * 格子里的文字还没提交时,CM 的撤销栈里没有它 —— 必须先用格子自己的
       * 撤销栈把刚打的字退掉,否则 Ctrl+Z 要么没反应,要么把上一笔已提交的
       * 编辑(比如上一行的「阿」)撤掉。
       *
       * 格子没有本地历史时(典型:回车提交后自动落在下一格),先结束这次
       * 编辑,再把撤销交还编辑器历史,撤回上一笔单元格编辑。
       */
      const key = e.key.toLowerCase()
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === 'z' || key === 'y')) {
        const redoStep = key === 'y' || (key === 'z' && e.shiftKey)
        const current = normalizeCellText(active.cell.innerText ?? '')
        const local = redoStep
          ? active.redoStack.length > 0
          : current !== active.undoStack[0]
        e.preventDefault()
        if (local) {
          cellUndoRedo(state, redoStep)
        } else {
          finishEdit(state, true)
          ;(redoStep ? redo : undo)(state.view)
          /*
           * 撤销会改写表格源码,CM 重建 widget 时焦点会掉到 body 上;
           * 交还编辑器焦点,下一次 Ctrl+Z / 输入才有落点。
           */
          state.view.contentDOM.focus({ preventScroll: true })
        }
        return
      }
      /*
       * Ctrl/Cmd+A:只选中当前单元格的内容。
       *
       * 单元格是嵌套在外层 contenteditable 里的 plaintext-only 区域,浏览器的
       * 默认全选会落到外层编辑器上(整篇被选中、单元格失焦)。这里自己把
       * Range 设成整格内容,焦点留在单元格里,继续输入可直接替换。
       */
      if (!e.altKey && !e.shiftKey && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        const selection = window.getSelection()
        if (selection) {
          const range = document.createRange()
          range.selectNodeContents(active.cell)
          selection.removeAllRanges()
          selection.addRange(range)
        }
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        cancelEdit(state)
        return
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        // 多格输入:提交后就地结束,不再按单格编辑的规则跳到下一行
        if (active.mirror) {
          finishEdit(state, true)
          clearSelection(state)
          state.frame.focus({ preventScroll: true })
          return
        }
        const row = active.row
        const col = active.col
        if (row + 1 < allRows(state.model).length) {
          finishEdit(state, true)
          startEdit(state, row + 1, col)
        } else {
          finishEdit(state, true)
          appendRow(state)
        }
        return
      }
      if (e.key === 'Tab') {
        e.preventDefault()
        if (active.mirror) {
          finishEdit(state, true)
          clearSelection(state)
          state.frame.focus({ preventScroll: true })
          return
        }
        const row = active.row
        const col = active.col
        const columns = state.model.columns
        const total = allRows(state.model).length
        if (e.shiftKey) {
          if (col > 0) {
            finishEdit(state, true)
            startEdit(state, row, col - 1)
          } else if (row > 0) {
            finishEdit(state, true)
            startEdit(state, row - 1, columns - 1)
          }
          return
        }
        finishEdit(state, true)
        if (col + 1 < columns) startEdit(state, row, col + 1)
        else if (row + 1 < total) startEdit(state, row + 1, 0)
        else appendRow(state)
      }
      return
    }

    /*
     * 撤销/重做:焦点在 frame/控件上时,CM 的 keymap 不会处理(事件来自 widget,
     * ignoreEvent 为真),所以直接调 CM 的命令。删了行/列之后按 Ctrl+Z 是刚需。
     */
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const key = e.key.toLowerCase()
      if (key === 'z' || key === 'y') {
        e.preventDefault()
        e.stopPropagation()
        if (key === 'z' && !e.shiftKey) undo(state.view)
        else redo(state.view)
        return
      }
    }
    /*
     * 没有正在编辑的格子:焦点可能在 frame(选中了行/列/整表)或某个控件按钮上。
     * 这些位置在 CM 的 contentDOM 里,不拦住的话字符/Backspace 会落到编辑器那个
     * **看不见的**选区上。
     */
    e.stopPropagation()
    // 菜单开着时 Esc 先只收菜单,和普通弹出菜单一致
    if (e.key === 'Escape' && closeAlignMenu(state)) {
      e.preventDefault()
      return
    }
    if (state.selection && (e.key === 'Backspace' || e.key === 'Delete')) {
      e.preventDefault()
      deleteSelection(state)
      return
    }
    if (state.selection && e.key === 'Escape') {
      e.preventDefault()
      clearSelection(state)
      state.view.focus()
      return
    }
    // 按钮不拦:Enter / Space 要能触发它的 click
    if (e.target instanceof HTMLButtonElement) return
    /*
     * 结构选区上直接打字:第一枚字符进入编辑态(替换原内容),多格选中时同一段
     * 文字同步写进每一格(见 startTypingInSelection)。焦点在 frame 上才接 ——
     * 控件按钮自己处理按键。
     */
    const sel = state.selection
    if (
      sel?.kind === 'range' &&
      e.target === state.frame &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !isAlignMenuOpen(state)
    ) {
      if (e.key.length === 1 && !e.isComposing) {
        e.preventDefault()
        startTypingInSelection(state, sel, e.key)
        return
      }
      // 输入法:Windows 上组字键是 Process / 229。先进入编辑态,不拦默认行为,
      // 让组合输入落到刚聚焦的单元格里;一个字都没组进来就失焦不会落盘。
      if (e.key === 'Process' || e.keyCode === 229) {
        startTypingInSelection(state, sel, '')
        return
      }
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) e.preventDefault()
  })

  // 焦点离开表格(点到正文/其它面板)→ 结构选区作废
  state.frame.addEventListener('focusout', e => {
    if (e.relatedTarget instanceof Node && wrap.contains(e.relatedTarget)) return
    clearSelection(state)
  })

  wrap.addEventListener('paste', (e: ClipboardEvent) => {
    const raw = e.clipboardData?.getData('text/plain') ?? ''
    const html = e.clipboardData?.getData('text/html') ?? ''
    /*
     * 只有**真正的表格数据**才按矩形铺开:带 <table> 的 HTML(从 iMark 表格
     * 或 Excel 复制)或带制表符的文本。外部复制来的多行散文/列表没有表格结构,
     * 只该落进一个格子 —— 否则选一格粘贴两行,表格会莫名多出一行。
     */
    const structured = htmlHasTable(html) || raw.includes('\t')
    const active = state.active
    if (active) {
      if (!(e.target instanceof Node) || !active.cell.contains(e.target)) return
      e.preventDefault()
      const grid = parseClipboardGrid(raw)
      if (structured && grid && (grid.length > 1 || grid[0].length > 1)) {
        // 多格表格数据:先提交当前格,再以它左上角为锚点整块粘贴
        const row = active.row
        const col = active.col
        finishEdit(state, true)
        pasteGrid(state, row, col, grid)
        return
      }
      // 单格内容(含多行列表)→ 折成该格的一行源码,插到光标处
      const text = clipboardTextForCell(raw, html)
      const sel = window.getSelection()
      if (!sel || sel.rangeCount === 0 || !text) return
      const range = sel.getRangeAt(0)
      range.deleteContents()
      const node = document.createTextNode(text)
      range.insertNode(node)
      range.setStartAfter(node)
      range.collapse(true)
      sel.removeAllRanges()
      sel.addRange(range)
      return
    }
    /*
     * 没有正在编辑的格子、但选中了一块矩形:粘贴从这块的左上角开始。
     * 复制时 Ctrl+C 把焦点留在 frame 上,紧接着 Ctrl+V 就是这条路径。
     */
    const sel = state.selection
    if (!sel) return
    const grid = parseClipboardGrid(raw)
    if (!grid) return
    e.preventDefault()
    /*
     * 只选中了**一个**格子:外部多行文本留在这一格里(列表会就地渲染);
     * 真正的表格数据仍按矩形铺开。选中多格时维持原来的矩形粘贴语义。
     */
    const single =
      sel.kind === 'range' &&
      sel.rowFrom === sel.rowTo &&
      sel.colFrom === sel.colTo
    if (single && !structured) {
      writeCellText(state, sel.rowFrom, sel.colFrom, clipboardTextForCell(raw, html))
      return
    }
    if (sel.kind === 'table') pasteGrid(state, 0, 0, grid)
    else pasteGrid(state, sel.rowFrom, sel.colFrom, grid)
  })
}

/**
 * 把还在编辑中的单元格文字刷回文档(不收起输入框)。
 * 保存、导出、切换文件前调用 —— 否则这些动作读到的是没有最后一笔的旧文档。
 */
export function flushTableEdits(): void {
  for (const state of [...activeTableStates]) flushActive(state)
}

/**
 * 结束所有正在编辑的单元格:先把文字写回文档,再收起输入框。
 *
 * 点击表格外的位置时调用。CodeMirror 只在编辑器**没有焦点**时才会调
 * `contentDOM.focus()`;单元格本身位于 `.cm-content` 内部,`view.hasFocus`
 * 一直为真,嵌套的 contenteditable 收不到 blur —— 点了别处人还留在编辑态。
 * 这里在 mousedown 里主动提交,并把焦点交还正文。
 */
export function endTableCellEditing(): void {
  let view: EditorView | null = null
  for (const state of [...activeTableStates]) {
    if (!view) view = state.view
    if (state.active) finishEdit(state, true)
  }
  const active = document.activeElement
  if (view && active instanceof Element && active.closest('.cm-md-table-widget')) {
    view.contentDOM.focus({ preventScroll: true })
  }
}

/**
 * 光标在表格**上一行行尾**按回车:自己插入空行,光标停在上面那条。
 *
 * 表格上方紧邻的空行是 Markdown 的结构行,渲染态下折成零高度、不接受光标
 * (见 TableSpec.protectFrom)。表格上方还没有结构行时,只插一个换行的话,
 * 光标刚落到的就是这条结构行,守卫会立刻把它送出表格 —— 用户按一次回车却
 * "跳"到了别处;这时要一起插两条(可编辑行 + 结构行)。
 * 已经有结构行时,光标落点不会挨着表格,照常只插一条。
 * 引用块/缩进前缀照抄,新行仍留在同一个容器里。
 */
export function enterAboveTable(view: EditorView): boolean {
  const sel = view.state.selection
  if (!sel.main.empty) return false
  const line = view.state.doc.lineAt(sel.main.head)
  if (sel.main.head !== line.to) return false
  const nextNo = line.number + 1
  if (nextNo > view.state.doc.lines) return false
  const next = view.state.doc.line(nextNo)
  for (const state of renderedTables) {
    const model = state.model
    if (model.protectFrom < next.from || model.protectFrom > next.to) continue
    const prefix = /^[\s>]*/.exec(line.text)?.[0] ?? ''
    // 下一行本身就是表格上方的结构空行时,一条新行就够
    const insert = model.protectFrom > model.from ? `\n${prefix}` : `\n${prefix}\n${prefix}`
    const pos = sel.main.head
    view.dispatch({
      changes: { from: pos, insert },
      /*
       * 光标要落到插入内容**之后**的新行上。只偏移第一行时(两条换行只跨一条),
       * 光标会停在与上一行紧贴的空行里 —— 接着敲 `-` 会把上一行变成 Setext
       * 标题,屏幕上看就是「第一行往下移动了」。prefix 是引用/列表前缀时,
       * 偏移量恰好也是 insert 的长度。
       */
      selection: { anchor: pos + insert.length },
      scrollIntoView: true
    })
    return true
  }
  return false
}

/** 只含空白 / `>` 的行视为空行(引用块里的空行看起来就是一根 `>`) */
export function isBlankLine(text: string): boolean {
  return /^[\s>]*$/.test(text)
}

/**
 * 表格贴着文末、下面没有正文行时,算出让光标可以停靠的补行。
 *
 * 表格下面必须空一行(GFM 否则会把新行读成表格行),所以:
 *   - 已经有一条结构空行(protectTo > to)时补一条换行即可;
 *   - 表格行就是文末时,结构空行和正文行要一起补。
 * 返回的 anchor 落在补出的**正文行**上,不会又落回结构空行。
 */
function tailLineAfterTable(
  model: TableSpec,
  docLength: number
): { anchor: number; insert: string } {
  const insert = model.protectTo > model.to ? '\n' : '\n\n'
  return { anchor: docLength + insert.length, insert }
}

/**
 * 从 `from` 出发沿 `dir` 走,直到停在所有渲染态表格的保护范围之外。
 *
 * 两张表中间只隔一条结构空行时,这条空行同时算进两张表的 protect 范围:
 * 跨过 A 的 protectTo + 1 正好落进 B,只跨一张表会让光标在两张表之间
 * 来回弹,渲染进程空转。这里按方向连续跨过整条相邻表格链,返回第一个
 * 真正能停的位置;`-1` 表示那个方向已经到文档边界。
 */
function walkOutOfTables(
  view: EditorView,
  from: number,
  dir: 1 | -1,
  docLength: number
): number {
  let pos = from
  // 每一步都严格朝一个方向移动,表格数量有限,循环必然结束
  for (;;) {
    if (pos < 0 || pos > docLength) return -1
    let hit: TableSpec | null = null
    for (const state of renderedTables) {
      if (state.view !== view) continue
      const model = state.model
      if (pos >= model.protectFrom && pos <= model.protectTo) {
        hit = model
        break
      }
    }
    if (!hit) return pos
    pos = dir > 0 ? hit.protectTo + 1 : hit.protectFrom - 1
  }
}

/**
 * 表格上方紧邻的结构空行(protectFrom 那一条;没有或不是空行时 null)。
 *
 * 这些行在源码里是真实存在的空行,用户可以停上去输入 —— 只是紧挨着表格,
 * 以前被一起划进了保护范围。
 */
function blankAboveTable(doc: Text, model: TableSpec): Line | null {
  if (model.protectFrom >= model.from) return null
  const line = doc.lineAt(model.protectFrom)
  return line.from === model.protectFrom && !/\S/.test(line.text) ? line : null
}

/** 表格下方紧邻的结构空行(protectTo 那一条;没有或不是空行时 null) */
function blankBelowTable(doc: Text, model: TableSpec): Line | null {
  if (model.protectTo <= model.to) return null
  const line = doc.lineAt(model.protectTo)
  return !/\S/.test(line.text) ? line : null
}

/**
 * 渲染态表格的光标护栏。
 *
 * [protectFrom, protectTo] 是整张表连同上下紧邻的结构空行(见 TableSpec):
 *   - 隐藏源码行不能停光标,否则打字/删除会改到看不见的内容,表格当场散架;
 *   - 结构空行被折成零高度(见 .cm-md-table-gap),光标停上去就"消失"了,
 *     方向键也会卡住。
 * 所以这里把这段范围当成一整块,按光标来向送到另一侧真正可见的正文行。
 *
 * 表格贴着文末、下面没有可落的行时,补一个换行让光标有地方可去 ——
 * 否则用户永远走不到表格下面。
 */
export function keepCaretOutOfTables(view: EditorView, fromHead?: number): void {
  const sel = view.state.selection
  if (!sel.main.empty) return
  // 单元格正在编辑时,CM 选区只是备份:不要在表格里主动改文档
  const active = document.activeElement
  if (active instanceof Element && active.closest('.cm-md-table-widget')) return
  const head = sel.main.head
  const doc = view.state.doc
  for (const state of renderedTables) {
    if (state.view !== view) continue
    // 刚插入的表格:autoFocus 正准备把焦点放进单元格,别在这里先把选区挪走
    if (state.autoFocusPending) continue
    const model = state.model
    if (head < model.protectFrom || head > model.protectTo) continue
    /*
     * 表格正上 / 正下那条结构空行是源文件里的真实空行:光标停上去是合法的
     * (输入时由 tableInputFilter 兜底 —— 上方直接成段,下方补分隔空行)。
     * 以前把光标弹走,用户点这条空行准备输入时,空行撑开一下又消失、字还
     * 跑进上一段/下一段。
     */
    if (!/\S/.test(doc.lineAt(head).text)) continue
    /*
     * 往哪一侧挪,取决于光标**从哪边来**:
     *   - 从表格上方往下(方向键/回车后继续下移):送到表格后面,否则永远翻不过表格;
     *   - 从表格下方往上:送到表格前面;
     *   - 其它情况(比如落在隐藏源码中间):维持向后规则。
     * 只看 head 是分不出上下的 —— 表格首行起点既可能是"从上面下来",
     * 也可能是"从下面上去"的落点。
     */
    const fromAbove = fromHead !== undefined && fromHead < model.protectFrom
    const fromBelow = fromHead !== undefined && fromHead > model.protectTo
    const forward = fromBelow ? false : fromAbove ? true : head > model.protectFrom
    // 先朝来向走;相邻表格共用的结构空行由 walkOutOfTables 连续跨过
    const primary = forward ? model.protectTo + 1 : model.protectFrom - 1
    let safe = walkOutOfTables(view, primary, forward ? 1 : -1, doc.length)
    if (safe < 0 && forward && fromAbove) {
      /*
       * 往下翻但表格(或相邻表格链)贴着文末:补出结构空行 + 正文行,
       * 光标落到正文行。补几行要看链的**最后一张** —— 两张表共用的结构
       * 空行记在前一张表的 protectTo 里,拿当前这张表判断会少补一行。
       */
      let tailModel = model
      for (const other of renderedTables) {
        if (other.view === view && other.model.protectTo > tailModel.protectTo) {
          tailModel = other.model
        }
      }
      const tail = tailLineAfterTable(tailModel, doc.length)
      view.dispatch({
        changes: { from: doc.length, insert: tail.insert },
        selection: { anchor: tail.anchor }
      })
      return
    }
    if (safe < 0) {
      const secondary = forward ? model.protectFrom - 1 : model.protectTo + 1
      safe = walkOutOfTables(view, secondary, forward ? -1 : 1, doc.length)
    }
    if (safe >= 0 && safe !== head) {
      view.dispatch({ selection: { anchor: safe } })
    }
    return
  }
}

/**
 * 硬护栏:用户输入(打字/输入法组合/粘贴)如果要落进渲染态表格的
 * [protectFrom, protectTo] 范围,直接丢弃这次文字变更,只把光标挪到表格外。
 *
 * 光标守卫已经不让光标停进去;但输入法组合(start→update→commit)有自己的
 * 时序,万一组合目标落在隐藏行上,等守卫下一次执行就晚了 —— 这里在事务层面兜底。
 * 只拦 `input` 类用户事件:表格自己的单元格提交、增删行列都是程序派发的
 * 事务(没有 userEvent),不会误伤。
 */
export function tableInputFilter(tr: Transaction): TransactionSpec | readonly TransactionSpec[] {
  // 放行:把原事务原样返回 —— 运行时按 `instanceof Transaction` 处理,类型声明里没有它
  const pass = tr as unknown as TransactionSpec
  if (!tr.docChanged || !tr.isUserEvent('input')) return pass

  const startDoc = tr.startState.doc
  const hits: Array<{ model: TableSpec; line: Line }> = []
  tr.changes.iterChangedRanges(fromA => {
    if (hits.length) return
    for (const state of renderedTables) {
      const model = state.model
      if (fromA >= model.protectFrom && fromA <= model.protectTo) {
        hits.push({ model, line: startDoc.lineAt(Math.min(fromA, startDoc.length)) })
        return
      }
    }
  })
  if (hits.length === 0) return pass

  /*
   * 输入落在表格正上 / 正下的结构空行上:那是可以编辑的源行。
   *   - 上方:文字直接留在这一行,表格后面照样解析,不用补东西;
   *   - 下方:紧贴表格的行会被当成表格行(一条竖线都没有也算) —— 给输入行
   *     上下各补一条换行,让它在源码里是独立段落。
   */
  const hitModel = hits[0]!.model
  const hitLine = hits[0]!.line
  if (!/\S/.test(hitLine.text) && (hitLine.from < hitModel.from || hitLine.from > hitModel.to)) {
    if (hitLine.from < hitModel.from) return pass
    let inserted = ''
    let count = 0
    let simple = true
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, ins) => {
      count++
      if (fromA !== toA || fromA !== hitLine.from) simple = false
      inserted += ins.toString()
    })
    if (simple && count === 1 && inserted) {
      return {
        changes: { from: hitLine.from, insert: `\n${inserted}\n` },
        selection: { anchor: hitLine.from + 1 + inserted.length },
        userEvent: 'input'
      }
    }
  }

  const head = tr.startState.selection.main.head
  const docLen = tr.startState.doc.length
  let safe = -1
  for (const state of renderedTables) {
    const model = state.model
    if (head < model.protectFrom || head > model.protectTo) continue
    const before = model.protectFrom > 0 ? model.protectFrom - 1 : -1
    const after = model.protectTo < docLen ? model.protectTo + 1 : -1
    safe =
      head <= model.protectFrom ? (before >= 0 ? before : after) : after >= 0 ? after : before
    break
  }
  return safe >= 0 ? { selection: { anchor: safe } } : []
}

/**
 * 程序化选区落进渲染态表格时(例如扩展插入表格后调用 `setSelection`),
 * 把 CM 选区挪到表格外并进入对应单元格的编辑态。
 *
 * `autoFocus` 只在 widget 首次创建时跑一次;插入表格走的是「先 edit、再 setSelection」
 * 两条 RPC,等选区到达时 widget 已经建好,不会再触发 autoFocus。
 */
export function focusRenderedTableAtPosition(view: EditorView, position: number): boolean {
  for (const state of renderedTables) {
    if (state.view !== view) continue
    const model = state.model
    if (position < model.protectFrom || position > model.protectTo) continue
    if (!state.wrap.isConnected) continue
    // 先把 CM 选区挪出隐藏源码,再让单元格接管焦点(顺序与 autoFocus 一致)
    const docLength = view.state.doc.length
    let safe = -1
    if (model.protectFrom > 0) {
      safe = walkOutOfTables(view, model.protectFrom - 1, -1, docLength)
    }
    if (safe < 0 && model.protectTo < docLength) {
      safe = walkOutOfTables(view, model.protectTo + 1, 1, docLength)
    }
    if (safe >= 0) view.dispatch({ selection: { anchor: safe } })
    const loc = locateCell(model, position)
    if (loc) startEdit(state, loc.row, loc.col)
    return true
  }
  return false
}

/**
 * 鼠标点在渲染态表格的 [protectFrom, protectTo] 区间时,返回表格外最近的落点
 * (否则 null)。insert 非空表示表格贴着文末、下方没有可落的行,
 * 调用方需要在同一笔事务里插入它,点击才能真正落到表格后面。
 *
 * 隐藏的表头行/末尾行以及上下结构空行在文档里仍然是 CM 行,按坐标点击可能
 * 把光标放进去;这里在 CM 处理 mousedown 之前把它改成表格外的正文行,
 * 所以这些行实际上点不进去。
 */
export function caretOutsideRenderedTable(
  view: EditorView,
  pos: number,
  clientY: number
): { anchor: number; insert: string } | null {
  const doc = view.state.doc
  for (const state of renderedTables) {
    if (state.view !== view) continue
    const model = state.model
    const aboveBlank = blankAboveTable(doc, model)
    const belowBlank = blankBelowTable(doc, model)
    // 落点不在受保护范围、又没有相邻结构空行时,不可能命中这张表,先别读布局
    if (!aboveBlank && !belowBlank && (pos < model.protectFrom || pos > model.protectTo)) {
      continue
    }
    const rect = state.table.getBoundingClientRect()
    /*
     * 点在表格正上 / 正下的结构空行上:光标就停在这条空行(和普通空行一样
     * 可以输入),不再跳到上一段末尾 / 下一段中间。
     *
     * 这两条空行只有 0 高,posAtCoords 常常直接解析到相邻正文行,所以这里按
     * 坐标判断:点在上一条正文底边与表格顶边之间 / 表格底边与下一条正文顶边
     * 之间,就落在这条空行上。
     */
    if (aboveBlank && clientY < rect.top) {
      const prev = doc.line(aboveBlank.number - 1)
      const prevBottom = view.coordsAtPos(prev.to, -1)?.bottom ?? Number.NEGATIVE_INFINITY
      if (clientY > prevBottom || pos >= model.protectFrom) {
        return { anchor: aboveBlank.from, insert: '' }
      }
    }
    if (belowBlank && clientY > rect.bottom) {
      const next = doc.line(belowBlank.number + 1)
      const nextTop = view.coordsAtPos(next.from, 1)?.top ?? Number.POSITIVE_INFINITY
      if (clientY < nextTop || pos <= model.protectTo) {
        return { anchor: belowBlank.from, insert: '' }
      }
    }
    if (pos < model.protectFrom || pos > model.protectTo) continue
    const before = model.protectFrom > 0 ? model.protectFrom - 1 : -1
    const after = model.protectTo < doc.length ? model.protectTo + 1 : -1
    // 点在表格可见区域上方 → 光标落到表格前;否则落到表格后
    const preferBefore = clientY <= rect.top
    if (!preferBefore) {
      const safe = after >= 0 ? walkOutOfTables(view, after, 1, doc.length) : -1
      if (safe >= 0) return { anchor: safe, insert: '' }
      return tailLineAfterTable(model, doc.length)
    }
    if (before >= 0) {
      const safe = walkOutOfTables(view, before, -1, doc.length)
      if (safe >= 0) return { anchor: safe, insert: '' }
    }
    const safe = after >= 0 ? walkOutOfTables(view, after, 1, doc.length) : -1
    if (safe >= 0) return { anchor: safe, insert: '' }
  }
  return null
}

export function selectAdjacentTable(view: EditorView, side: 'after' | 'before'): boolean {
  const sel = view.state.selection
  if (!sel.main.empty) return false
  const doc = view.state.doc
  const line = doc.lineAt(sel.main.head)
  if (side === 'after' ? sel.main.head !== line.to : sel.main.head !== line.from) return false

  /*
   * 只认**紧贴表格的那一行**:
   *   - after(光标行行尾按 Delete):光标行的下一行就是表格受保护范围的第一行;
   *   - before(光标行行首按 Backspace):光标行的上一行就是受保护范围的最后一行。
   * 中间还隔着空行时把按键还给编辑器 —— 用户是在合并/删除那几行空行,不是想删表。
   */
  for (const state of renderedTables) {
    if (state.selection?.kind === 'table') continue
    const model = state.model
    const hit =
      side === 'after'
        ? doc.lineAt(model.protectFrom).number === line.number + 1
        : doc.lineAt(model.protectTo).number === line.number - 1
    if (!hit) continue
    selectStructure(state, { kind: 'table' })
    state.frame.focus({ preventScroll: true })
    return true
  }
  /*
   * 兜底:表格没有对应的渲染态 widget(比如它正以源码呈现、或渲染层刚重建过)。
   * 仍然不让默认删除把表格前的换行删掉 —— 直接把整张表的源码选中,
   * 第二次 Delete 就会删掉这段选区。选区覆盖整表时规则表仍按渲染态画出
   * 表格并打上整表选中标记,所以用户看到的是"渲染出来的表格被选中"。
   */
  const adjacentNumber = line.number + (side === 'after' ? 1 : -1)
  if (adjacentNumber < 1 || adjacentNumber > doc.lines) return false
  const table = tableNodeIn(view.state, doc.line(adjacentNumber))
  if (table) {
    const first = doc.lineAt(table.from)
    const last = doc.lineAt(table.to)
    view.dispatch({ selection: { anchor: first.from, head: last.to }, scrollIntoView: true })
    return true
  }
  return false
}

/** 某一行里是否含有一个完整的 Table 语法节点(用于没找到渲染态 widget 时的兜底) */
function tableNodeIn(state: EditorView['state'], line: Line): { from: number; to: number } | null {
  let found: { from: number; to: number } | null = null
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter: node => {
      if (node.name === 'Table') {
        found = { from: node.from, to: node.to }
        return false
      }
      return undefined
    }
  })
  return found
}

/**
 * Mermaid 图表:源码在光标移出代码块后整块渲染成 SVG。
 *
 * 渲染是异步的(而且首次还要动态 import mermaid),所以 toDOM 先给出占位框,
 * 结果回来再替换。写入前必须确认 DOM 还挂在文档上:用户可能已经滚动离开、
 * 光标也可能已经移进代码块,这块 DOM 早被 CodeMirror 丢弃 —— 往废弃节点里写
 * 只会得到一张永远看不见的 SVG。主题同理:eq() 带上 theme,切主题后旧 widget
 * 整个作废,新 widget 用新配色重渲染。
 *
 * 尺寸变化只能靠 ResizeObserver 通知 CodeMirror:一次 requestMeasure 可能赶在
 * SVG 完成布局之前。高图从 48px 占位框长到几百 px,行高缓存若没更新,鼠标点击
 * 会按旧高度把坐标映射到后面几行(点图却把光标送进文末)。observer 在尺寸真正
 * 落定后再触发一次测量,这条路径与首帧时序无关。
 */
const resizeObservers = new WeakMap<HTMLElement, ResizeObserver>()

export class MermaidWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly theme: MermaidTheme
  ) {
    super()
  }

  eq(other: MermaidWidget): boolean {
    return other.source === this.source && other.theme === this.theme
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-md-mermaid cm-md-widget cm-md-mermaid-loading'
    const placeholder = document.createElement('span')
    placeholder.className = 'cm-md-mermaid-placeholder'
    placeholder.textContent = '正在渲染图表…'
    wrap.appendChild(placeholder)

    /*
     * 卡片右上角的「转为画布」入口。转换逻辑在 iDraw 插件里,这里只把当前块的
     * 源码与位置交给扩展命令;插件把结果写进 `.assets/` 并替换回原代码块。
     * 与图片右上角按钮同一套交互:拦下 mousedown,别让编辑器把点击当成进入源码。
     */
    const convert = document.createElement('button')
    convert.type = 'button'
    convert.className = 'cm-md-mermaid-convert'
    convert.title = '转为画布'
    convert.setAttribute('aria-label', '转为画布')
    convert.innerHTML = SVG_EDIT_ICON
    convert.addEventListener('mousedown', e => {
      e.preventDefault()
      e.stopPropagation()
    })
    convert.addEventListener('click', e => {
      e.preventDefault()
      e.stopPropagation()
      let pos = -1
      try {
        pos = view.posAtDOM(wrap)
      } catch {
        /* 位置取不到时插件按源码匹配代码块 */
      }
      void runExtensionCommand(
        'idraw.canvas.fromMermaid',
        [{ source: this.source, pos }],
        'action'
      )
    })

    /*
     * 点击渲染图进入源码态时自己接管 mousedown。
     *
     * 交给 CodeMirror 按坐标映射的话:mousedown 把光标放进围栏、装饰立刻切回
     * 源码态(多行源码高度与渲染图完全不同),随后同一次点击的 mouseup 又按新
     * 布局映射到另一个位置,整块 Mermaid 源码被拉成一个选区。这里固定把光标
     * 放在图表块起始处,并拦下事件不让 CM 开始拖选。
     */
    wrap.addEventListener('mousedown', e => {
      if (e.button !== 0) return
      hideImageLoupe()
      if (e.target instanceof Element && e.target.closest('.cm-md-mermaid-convert')) return
      e.preventDefault()
      e.stopPropagation()
      endTableCellEditing()
      let pos = -1
      try {
        pos = view.posAtDOM(wrap)
      } catch {
        pos = -1
      }
      if (pos >= 0) {
        view.dispatch({ selection: { anchor: pos }, scrollIntoView: true })
      }
      view.focus()
    })

    /*
     * 异步撑高 widget 后必须把"需要重新读取内容高度"的旗标立起来。
     *
     * 只调 requestMeasure() 不够:measure() 只有在 `contentDOMHeight != domRect.height`
     * 时才重新测量各行高度。而短文档里 `.cm-content` 的总高度被视口/40vh 内边距托住,
     * 图表从 48px 占位框长到几百 px 时总高度可能纹丝不动 —— 于是 CodeMirror 认为
     * "没有变化",行高缓存一直停在占位框的旧值(实测 113px vs 实际 284px)。
     * 后果不是视觉错位,而是鼠标点击按旧高度映射,点图表中心却把光标送到文末。
     *
     * mustMeasureContent 是 CodeMirror 自己 DOM 重绘时用的同一个开关;这里没有
     * 公开 API 可用,只能显式置位。延后一帧是避开自己正处在测量周期的情况
     * (measureScheduled === 0 时 requestMeasure 不会再排帧)。
     */
    const remeasure = (): void => {
      requestAnimationFrame(() => {
        const viewState = (view as unknown as { viewState?: { mustMeasureContent?: boolean } })
          .viewState
        if (viewState) viewState.mustMeasureContent = true
        view.requestMeasure()
      })
    }
    // 占位框 → SVG 的尺寸变化(以及 SVG 内部字体/布局引起的二次变化)都交给它
    const observer = new ResizeObserver(remeasure)
    observer.observe(wrap)
    resizeObservers.set(wrap, observer)

    const commit = (paint: (el: HTMLElement) => void): void => {
      if (!wrap.isConnected) return
      paint(wrap)
      remeasure()
    }

    void renderMermaid(this.source, this.theme).then(
      svg =>
        commit(el => {
          el.classList.remove('cm-md-mermaid-loading')
          el.classList.add('cm-md-mermaid-ready')
          el.innerHTML = svg
          // innerHTML 会清掉占位子节点,按钮必须在 SVG 写完之后挂回去
          el.appendChild(convert)
        }),
      err =>
        commit(el => {
          el.classList.remove('cm-md-mermaid-loading')
          el.classList.add('cm-md-mermaid-error')
          el.textContent = `Mermaid 渲染失败：${mermaidErrorMessage(err)}`
        })
    )
    return wrap
  }

  // 点击交给 CodeMirror 映射成文档位置 → 光标进入代码块 → 自动翻回源码
  ignoreEvent(): boolean {
    return false
  }

  destroy(dom: HTMLElement): void {
    resizeObservers.get(dom)?.disconnect()
    resizeObservers.delete(dom)
  }
}

/** 水平线 widget;点击由 CM 映射到行边缘,翻回原始语法可编辑 */
export class HrWidget extends WidgetType {
  eq(other: HrWidget): boolean {
    return other instanceof HrWidget
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-md-hr cm-md-widget'
    return span
  }

  ignoreEvent(): boolean {
    return false
  }
}
