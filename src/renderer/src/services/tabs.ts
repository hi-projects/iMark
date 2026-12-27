/**
 * 文档标签页模型。
 *
 * ## 为什么只有一个 EditorView
 *
 * 每个标签页各自持有一份 **EditorState**(文档、撤销栈、选区都在里面),
 * 切换标签时对同一个视图 `setState()`。这样:
 *   - 撤销历史天然按标签隔离,不会出现「在 B 里撤销出 A 的内容」;
 *   - 扩展拿到的始终是当前视图(它们只认 `editorHolder.view`),不用为每个标签
 *     重新注册一遍扩展;
 *   - 滚动位置用 CM6 的 `scrollSnapshot()` 随 state 一起存:它正是为
 *     「同一个视图换文档」设计的,比手动记 scrollTop 可靠。
 *
 * ## 响应式边界
 *
 * 标签的**元数据**(标题、脏标记、字数、大纲)放在 `appStore.tabs` 里由 Vue 跟踪;
 * EditorState 放在模块级 Map 里,绝不进响应式 —— 它是不可变的大对象,
 * 让 Vue 深层代理它既没必要,也会踩到 CodeMirror 的模块身份/同一性判断。
 *
 * 界面要读当前文档时走 `activeTab()`,不要在 store 里再存一份镜像。
 */
import { ChangeSet, type EditorState, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { DocumentPosition, SessionTabRef } from '@shared/types'
import {
  applyWrapping,
  buildDocumentState,
  setEditorViewActivityObserver
} from '../editor/setup'
import { clearOutlinePin, extractOutline, updateActiveOutline } from '../editor/outline'
import { flushTableEdits } from '../editor/wysiwyg/widgets'
import { activeTab, appStore, editorHolder, type OutlineItem } from '../stores/app'
import { basename, computeStats, stripMarkdownExt } from '../utils/text'
import { isInside } from '../utils/paths'
import { api } from './api'

/**
 * 标签的两类来源：
 *   - markdown：应用自己的文件/未命名文档，正文活在 EditorState 里；
 *   - webview：扩展申请的编辑区标签（presentation: 'tab'），正文活在同一 iframe 里。
 *
 * webview 标签只参与标签栏、窗口标题与关闭流程；不建 EditorState，也不进
 * 扩展的文档镜像（见 editorBridge 的 kind 守卫）。
 */
export type TabKind = 'markdown' | 'webview'

export interface DocTab {
  id: string
  kind: TabKind
  /** kind=webview 时对应的扩展面板 id */
  panelId?: string
  /** 绝对路径;未命名文档为 null */
  filePath: string | null
  /** 文件本名(含扩展名);未命名文档为「未命名」 */
  fileName: string
  eol: 'LF' | 'CRLF'
  /** 上次落盘的纯文本(LF),脏检查用字符串全等 */
  savedContent: string
  dirty: boolean
  words: number
  chars: number
  lines: number
  /** 该标签自己的大纲;切换回来时直接复用 */
  outline: OutlineItem[]
}

interface SavedScroll {
  anchor: number
  yMargin: number
  xMargin: number
}

interface TabRuntime {
  state: EditorState
  /**
   * 离开这个标签时的滚动快照。CM6 保证它只对同一份文档生效,
   * 而这个 effect 与 state 是同一次捕获的,正好成对。
   */
  scrollEffect: ReturnType<EditorView['scrollSnapshot']> | null
  /**
   * 从上次启动的会话里恢复出来、还没装进视图的滚动位置。
   * 标签第一次被激活时由 mountTabState 应用,随后清掉。
   */
  savedScroll: SavedScroll | null
}

const runtime = new Map<string, TabRuntime>()

/**
 * 文档级事件的上报口(编辑器桥订阅)。
 *
 * 表格输入、另存为、外部重载这些路径改完标签之后没必要让桥去轮询文本 ——
 * 由这里在**改动落定的那一刻**说一声,桥负责版本号与跨进程消息。
 */
export type TabDocumentEvent =
  | { kind: 'saved'; tabId: string }
  | { kind: 'replaced'; tabId: string; text: string; eol: 'LF' | 'CRLF' }

let documentObserver: ((event: TabDocumentEvent) => void) | null = null

export function setTabDocumentObserver(
  fn: ((event: TabDocumentEvent) => void) | null
): void {
  documentObserver = fn
}

function notifyDocumentEvent(event: TabDocumentEvent): void {
  try {
    documentObserver?.(event)
  } catch (err) {
    console.error('[iMark] 文档事件通知失败', err)
  }
}

// ---------- 会话标签顺序(文档页与扩展面板页混排) ----------

/**
 * 上次会话保存的完整标签顺序。恢复阶段用它决定新加入的文档/扩展标签插在哪里,
 * 避免主进程恢复扩展面板与渲染层恢复文档谁先到达就把顺序颠倒。
 * 正常用户操作(打开/关闭/拖动)后会重新同步成当前标签顺序。
 */
let desiredOrder: SessionTabRef[] = []
/** 恢复会话时希望最后激活的扩展面板;等面板标签出现后自动切过去 */
let pendingActiveRef: SessionTabRef | null = null

function tabRefOf(tab: DocTab): SessionTabRef | null {
  if (tab.kind === 'webview') {
    return tab.panelId ? { kind: 'webview', id: tab.panelId } : null
  }
  return tab.filePath ? { kind: 'file', id: tab.filePath } : null
}

function sameTabRef(a: SessionTabRef | null, b: SessionTabRef | null): boolean {
  return !!a && !!b && a.kind === b.kind && a.id === b.id
}

function orderFromTabs(): SessionTabRef[] {
  const out: SessionTabRef[] = []
  for (const tab of appStore.tabs) {
    const ref = tabRefOf(tab)
    if (ref) out.push(ref)
  }
  return out
}

function syncDesiredOrder(): void {
  desiredOrder = orderFromTabs()
}

/** 当前真正显示的标签顺序(写设置用) */
export function sessionTabOrder(): SessionTabRef[] {
  return orderFromTabs()
}

export function tabBySessionRef(ref: SessionTabRef | null): DocTab | null {
  if (!ref) return null
  return appStore.tabs.find(tab => sameTabRef(tabRefOf(tab), ref)) ?? null
}

/** 启动/恢复会话前载入上次保存的标签顺序,并让已在场的标签先按它排一次 */
export function setSessionTabOrder(
  order: readonly SessionTabRef[],
  active?: SessionTabRef | null
): void {
  pendingActiveRef =
    active && active.kind === 'webview' && typeof active.id === 'string' && active.id
      ? { kind: 'webview', id: active.id }
      : null
  desiredOrder = []
  for (const item of order) {
    if (!item || typeof item.id !== 'string' || !item.id) continue
    if (item.kind !== 'file' && item.kind !== 'webview') continue
    desiredOrder.push({ kind: item.kind, id: item.id })
  }
  const ordered: DocTab[] = []
  const used = new Set<DocTab>()
  for (const entry of desiredOrder) {
    const tab = appStore.tabs.find(t => !used.has(t) && sameTabRef(tabRefOf(t), entry))
    if (tab) {
      ordered.push(tab)
      used.add(tab)
    }
  }
  for (const tab of appStore.tabs) if (!used.has(tab)) ordered.push(tab)
  if (ordered.some((tab, i) => appStore.tabs[i] !== tab)) appStore.tabs = ordered
}

/**
 * 在期望顺序里给一个新标签找插入位置。
 * found=false 表示期望顺序里没有它(新建/新打开的标签);index=null 表示有记录但
 * 相邻的标签暂时都还没恢复,由调用方按默认位置放置,等邻居出现后再排。
 */
function desiredIndexFor(ref: SessionTabRef | null): { found: boolean; index: number | null } {
  if (!ref) return { found: false, index: null }
  const at = desiredOrder.findIndex(entry => sameTabRef(entry, ref))
  if (at < 0) return { found: false, index: null }
  for (let i = at - 1; i >= 0; i--) {
    const index = appStore.tabs.findIndex(t => sameTabRef(tabRefOf(t), desiredOrder[i]!))
    if (index >= 0) return { found: true, index: index + 1 }
  }
  for (let i = at + 1; i < desiredOrder.length; i++) {
    const index = appStore.tabs.findIndex(t => sameTabRef(tabRefOf(t), desiredOrder[i]!))
    if (index >= 0) return { found: true, index }
  }
  return { found: true, index: null }
}

let nextId = 1
let textRefreshTimer: ReturnType<typeof setTimeout> | undefined
/** 恢复会话期间逐个建标签,别每一步都写一次 settings.json */
let suspendingPersist = false
/**
 * 会话写盘的合并标记。
 *
 * 一次「关闭当前标签」会连续改两次状态(先激活邻居,再移除自己)。
 * 同一个任务里的多次调用不必各发一条 saveSettings:合并到微任务末尾只写最终状态
 * (主进程那边还有写盘串行队列,跨任务的顺序也有保证)。
 */
let persistPending = false

function freshId(): string {
  return `tab-${nextId++}`
}

// ---------- 读取 ----------

export function tabById(id: string | null): DocTab | null {
  return id ? (appStore.tabs.find(t => t.id === id) ?? null) : null
}

export function tabByPath(path: string): DocTab | null {
  return appStore.tabs.find(t => t.filePath === path) ?? null
}

/** 标签的 EditorState;当前标签要读视图里的那一份(它比 Map 里的新) */
export function tabState(id: string): EditorState | null {
  const tab = tabById(id)
  // webview 标签没有 EditorState。必须在回落到视图之前判断:当前标签是画布时,
  // 视图里装的是上一个 Markdown 标签的 state,错认会给扩展/保存流程送去别人的正文
  if (!tab || tab.kind !== 'markdown') return null
  if (id === appStore.activeTabId && editorHolder.view) return editorHolder.view.state
  return runtime.get(id)?.state ?? null
}

/**
 * 取文档文本。
 *
 * `flush` 只在当前标签上有效:表格单元格里未提交的字符活在视图的 contenteditable
 * 里,后台标签没有 DOM,自然也没有待刷新的东西。
 */
export function tabText(id: string, opts?: { flush?: boolean }): string | null {
  const state = tabState(id)
  if (!state) return null
  if (opts?.flush !== false && id === appStore.activeTabId) flushTableEdits()
  const fresh = id === appStore.activeTabId && editorHolder.view ? editorHolder.view.state : state
  return fresh.doc.toString()
}

// ---------- 新建 / 激活 / 关闭 ----------

export interface NewTabInput {
  filePath: string | null
  fileName: string
  content: string
  eol: 'LF' | 'CRLF'
  /** 不传时按 content 算(打开/恢复的文件是干净的) */
  savedContent?: string
  /** 恢复上次会话时的阅读位置(选区 + 滚动);不传用初始位置 */
  position?: DocumentPosition | null
}

export interface AddTabOptions {
  /** 不激活(恢复会话时先把标签全建出来,最后一次激活目标页) */
  activate?: boolean
  /** 插入位置;默认插在当前标签右边,没有当前标签时追加到末尾 */
  index?: number
  /** 每建一个标签都写盘没必要;恢复会话时由调用方最后统一持久化 */
  persist?: boolean
  /** 恢复会话时按上次保存的混排顺序插入;暂不覆盖期望顺序(扩展标签可能还没恢复) */
  ordered?: boolean
}

/** 创建一个标签页(含它自己的 EditorState),默认立即激活 */
export function addTab(input: NewTabInput, opts?: AddTabOptions): DocTab {
  const savedContent = input.savedContent ?? input.content
  const tab: DocTab = {
    id: freshId(),
    kind: 'markdown',
    filePath: input.filePath,
    fileName: input.fileName,
    eol: input.eol,
    savedContent,
    dirty: input.content !== savedContent,
    ...computeStats(input.content),
    outline: []
  }
  let state = buildDocumentState(input.content, v => editorHolder.onDocChange?.(v), {
    editable: true
  })
  const savedPosition = input.position ?? null
  if (savedPosition) {
    const max = state.doc.length
    const clamp = (n: number): number => Math.min(Math.max(0, Math.trunc(n)), max)
    state = state.update({
      selection: { anchor: clamp(savedPosition.anchor), head: clamp(savedPosition.head) }
    }).state
  }
  tab.outline = extractOutline(state)
  runtime.set(tab.id, {
    state,
    scrollEffect: null,
    savedScroll: savedPosition
      ? {
          anchor: Math.min(Math.max(0, Math.trunc(savedPosition.scrollAnchor)), state.doc.length),
          yMargin: savedPosition.scrollYMargin,
          xMargin: savedPosition.scrollLeft
        }
      : null
  })

  const current = activeTab()
  const ref: SessionTabRef | null = input.filePath
    ? { kind: 'file', id: input.filePath }
    : null
  const ordered = opts?.ordered === true ? desiredIndexFor(ref) : null
  const at =
    opts?.index ??
    ordered?.index ??
    (current ? appStore.tabs.findIndex(t => t.id === current.id) + 1 : appStore.tabs.length)
  appStore.tabs.splice(at, 0, tab)
  if (!opts?.ordered || !ordered?.found) syncDesiredOrder()

  if (opts?.activate !== false) activateTab(tab.id, { persist: opts?.persist })
  if (opts?.persist !== false) persistSession()
  return tab
}

// ---------- 扩展 webview 标签 ----------

export interface WebviewTabInput {
  panelId: string
  title: string
  dirty?: boolean
  /** 默认激活;恢复上次会话时传 false,不抢当前页 */
  activate?: boolean
  /** 是否立刻写会话;恢复上次会话期间传 false,避免把尚未恢复的文档会话覆盖成空 */
  persist?: boolean
}

/**
 * 扩展 webview 与标签系统的双向钩子。由 `services/webviews.ts` 注册：
 *   - onActive：当前激活的扩展标签变化（null = Markdown 或空编辑器）；
 *   - onClose：用户关闭扩展标签，需要 dispose 面板。
 *
 * tabs 不直接 import webviews：webviews 依赖 editorBridge，而 editorBridge 依赖
 * tabs，直接引用会成环。
 */
export interface WebviewTabHooks {
  onActive: (panelId: string | null) => void
  onClose: (panelId: string) => void
}

let webviewHooks: WebviewTabHooks | null = null

export function setWebviewTabHooks(hooks: WebviewTabHooks | null): void {
  webviewHooks = hooks
}

function notifyWebviewActive(panelId: string | null): void {
  try {
    webviewHooks?.onActive(panelId)
  } catch (err) {
    console.error('[iMark] 扩展标签状态同步失败', err)
  }
}

function notifyWebviewClose(panelId: string): void {
  try {
    webviewHooks?.onClose(panelId)
  } catch (err) {
    console.error('[iMark] 关闭扩展标签失败', err)
  }
}

export function webviewTabByPanel(panelId: string): DocTab | null {
  return (
    appStore.tabs.find(tab => tab.kind === 'webview' && tab.panelId === panelId) ?? null
  )
}

/** 创建/更新一个扩展标签。同一面板永远只有一个标签 */
export function addWebviewTab(input: WebviewTabInput): DocTab {
  const ref: SessionTabRef = { kind: 'webview', id: input.panelId }
  const prefersActive = sameTabRef(ref, pendingActiveRef)
  const existing = webviewTabByPanel(input.panelId)
  if (existing) {
    updateWebviewTab(input.panelId, input)
    if ((input.activate !== false || prefersActive) && appStore.activeTabId !== existing.id) {
      activateTab(existing.id, { persist: input.persist })
    }
    return existing
  }
  const tab: DocTab = {
    id: freshId(),
    kind: 'webview',
    panelId: input.panelId,
    filePath: null,
    fileName: input.title,
    eol: 'LF',
    savedContent: '',
    dirty: input.dirty === true,
    words: 0,
    chars: 0,
    lines: 0,
    outline: []
  }
  // 恢复上次会话时按保存的混排顺序插入;普通新打开的面板仍插在当前标签右边
  const ordered = desiredIndexFor(ref)
  const current = activeTab()
  const at =
    ordered.index ??
    (current ? appStore.tabs.findIndex(t => t.id === current.id) + 1 : appStore.tabs.length)
  appStore.tabs.splice(at, 0, tab)
  if (!ordered.found) syncDesiredOrder()
  // 上次关闭时正停在某个扩展标签(画布):等它恢复出来后切回去,不抢/不留在笔记
  if (input.activate !== false || prefersActive) {
    activateTab(tab.id, { persist: input.persist })
  }
  if (input.persist !== false) persistSession()
  return tab
}

export function updateWebviewTab(
  panelId: string,
  patch: { title?: string; dirty?: boolean }
): void {
  const tab = webviewTabByPanel(panelId)
  if (!tab) return
  if (patch.title !== undefined && patch.title !== tab.fileName) tab.fileName = patch.title
  if (patch.dirty !== undefined && patch.dirty !== tab.dirty) tab.dirty = patch.dirty
}

/** 面板已经不存在了：只移除标签，不再回调 dispose */
export function removeWebviewTab(panelId: string): void {
  const tab = webviewTabByPanel(panelId)
  if (tab) closeTabNow(tab.id, { disposePanel: false })
}

function scrollFromEffect(
  effect: ReturnType<EditorView['scrollSnapshot']> | null
): SavedScroll | null {
  if (!effect) return null
  const target = (
    effect as unknown as {
      value?: { range?: { head?: number }; yMargin?: number; xMargin?: number }
    }
  ).value
  if (
    !target ||
    !target.range ||
    typeof target.range.head !== 'number' ||
    typeof target.yMargin !== 'number' ||
    typeof target.xMargin !== 'number' ||
    !Number.isFinite(target.yMargin) ||
    !Number.isFinite(target.xMargin)
  ) {
    return null
  }
  return { anchor: target.range.head, yMargin: target.yMargin, xMargin: target.xMargin }
}

function captureScroll(view: EditorView): SavedScroll | null {
  try {
    return scrollFromEffect(view.scrollSnapshot())
  } catch {
    return null
  }
}

/** 把上次启动保存的滚动快照应用到刚装好的视图 */
function applySavedScroll(view: EditorView, scroll: SavedScroll): void {
  const apply = (): void => {
    if (!view.dom.isConnected) return
    const pos = Math.min(Math.max(0, Math.trunc(scroll.anchor)), view.state.doc.length)
    const top = view.lineBlockAt(pos).top - scroll.yMargin
    view.scrollDOM.scrollTop = Math.max(0, top)
    view.scrollDOM.scrollLeft = Math.max(0, scroll.xMargin)
  }
  /*
   * setState 后第一次测量 / 聚焦时会更新选区 DOM,浏览器可能顺势把滚动抢到
   * 选区附近(恢复的选区不一定在保存的视口里)。先立即落一次避免闪到顶,
   * 等 CodeMirror 量完行高再校准,再在随后两帧各兜一次,确保最终停下的是
   * 上次保存的视口而不是选区。
   */
  apply()
  view.requestMeasure({
    read: () => 0,
    write: () => apply()
  })
  let tries = 0
  const settle = (): void => {
    if (!view.dom.isConnected) return
    apply()
    if (++tries < 3) requestAnimationFrame(settle)
  }
  requestAnimationFrame(settle)
}

/** 离开当前标签前,把视图里的一切(未提交的表格输入、滚动位置)收进它的 runtime */
export function captureActiveTab(): void {
  const tab = activeTab()
  const view = editorHolder.view
  if (!tab || tab.kind !== 'markdown' || !view) return
  // 表格单元格里最后几个字还只在 contenteditable 里;setState 会换掉整块 DOM,
  // 不先刷回文档就会静默丢掉
  flushTableEdits()
  const text = view.state.doc.toString()
  tab.dirty = text !== tab.savedContent
  Object.assign(tab, computeStats(text))
  tab.outline = extractOutline(view.state)
  const rt = runtime.get(tab.id)
  if (rt) {
    rt.state = view.state
    rt.scrollEffect = view.scrollSnapshot()
    rt.savedScroll = null
  }
  clearTimers()
}

/** 把某个标签的 state 装进视图(光标、撤销栈、滚动位置都随 state 走) */
function mountTabState(id: string, view: EditorView): void {
  const rt = runtime.get(id)
  if (!rt) return
  // 换标签/换文档后,上一条笔记点击大纲留下的高亮钉子不再成立
  clearOutlinePin()
  view.setState(rt.state)
  applyWrapping(view, appStore.lineWrapping)
  if (rt.scrollEffect) {
    view.dispatch({ effects: rt.scrollEffect })
  } else if (rt.savedScroll) {
    const scroll = rt.savedScroll
    rt.savedScroll = null
    applySavedScroll(view, scroll)
  }
}

/** 激活一个标签;不存在的 id 静默忽略 */
export function activateTab(id: string, opts?: { focus?: boolean; persist?: boolean }): void {
  const tab = tabById(id)
  if (!tab) return

  if (pendingActiveRef) {
    if (sameTabRef(tabRefOf(tab), pendingActiveRef)) pendingActiveRef = null
    else if (opts?.persist !== false) pendingActiveRef = null
  }

  if (appStore.activeTabId !== id) {
    captureActiveTab()
    appStore.activeTabId = id

    const view = editorHolder.view
    if (tab.kind === 'markdown') {
      if (view) mountTabState(id, view)
      if (view) updateActiveOutline(view)
    } else if (view) {
      // 画布标签盖住了编辑器。不主动 blur 的话焦点还留在画布背后的正文里，
      // 方向键、退格这些没被菜单拦下的按键会继续改 Markdown。
      view.contentDOM.blur()
    }
    notifyWebviewActive(tab.kind === 'webview' ? (tab.panelId ?? null) : null)
    if (opts?.persist !== false) persistSession()
  }

  if (opts?.focus !== false && tab.kind === 'markdown') editorHolder.view?.focus()
}

/**
 * 编辑器视图刚挂载时把当前标签装进去。
 *
 * 正常流程里挂载发生在标签创建之前(先有编辑器,再从空状态恢复会话),
 * 但把「已存在的当前标签」也接住不需要任何额外成本 —— 否则那条顺序一旦
 * 改变,界面会停在一个空编辑器上,而标签栏说文档开着。
 */
export function attachActiveTab(): void {
  const tab = activeTab()
  const view = editorHolder.view
  if (!tab || !view) return
  mountTabState(tab.id, view)
  updateActiveOutline(view)
}

/**
 * 关闭一个标签(不含脏确认 —— 那一步要弹原生对话框,放在 fileService)。
 *
 * 关掉当前标签时先激活邻居:captureActiveTab 要把即将消失的标签里的
 * 表格输入与滚动位置收好,视图也得先切走,最后才移除数据。
 */
export function closeTabNow(id: string, opts?: { disposePanel?: boolean }): void {
  const index = appStore.tabs.findIndex(t => t.id === id)
  if (index < 0) return
  const tab = appStore.tabs[index]
  if (!tab) return
  const wasActive = appStore.activeTabId === id

  if (wasActive) {
    const next = appStore.tabs[index + 1] ?? appStore.tabs[index - 1] ?? null
    if (next) activateTab(next.id)
    else deactivateToEmpty()
  }

  appStore.tabs.splice(index, 1)
  runtime.delete(id)
  const ref = tabRefOf(tab)
  if (ref) {
    desiredOrder = desiredOrder.filter(entry => !sameTabRef(entry, ref))
  }
  // 关闭标签 = 关闭面板。面板自己 dispose（扩展主动关）时传 false，避免回声
  if (tab.kind === 'webview' && tab.panelId && opts?.disposePanel !== false) {
    notifyWebviewClose(tab.panelId)
  }
  persistSession()
}

/** 当前没有标签:编辑器回到只读空状态 */
export function deactivateToEmpty(): void {
  clearTimers()
  clearOutlinePin()
  appStore.activeTabId = null
  const view = editorHolder.view
  if (view) {
    view.setState(buildDocumentState('', v => editorHolder.onDocChange?.(v), { editable: false }))
    view.contentDOM.blur()
  }
  notifyWebviewActive(null)
  // 没有页面就没有可恢复的页面;openFiles 仍可能为空或由 clearTabs 处理
  persistSession()
}

/**
 * 清空所有 Markdown 标签(调用方负责先处理脏文档);切仓库、恢复会话时用。
 *
 * 扩展标签不是仓库里的文件，也不参与会话文件列表，因此保留：画布开着时切仓库，
 * 用户仍能看到它（与之前 overlay 面板跨仓库存在的行为一致）。真正要全部关掉
 * 走的是 `fileService.closeAllTabs`，那里会逐个 dispose 面板。
 */
export function clearTabs(opts?: { preserveOrder?: boolean }): void {
  clearTimers()
  const keep = appStore.tabs.filter(tab => tab.kind === 'webview')
  appStore.tabs = keep
  if (!opts?.preserveOrder) syncDesiredOrder()
  appStore.activeTabId = null
  runtime.clear()
  const view = editorHolder.view
  if (view) {
    view.setState(buildDocumentState('', v => editorHolder.onDocChange?.(v), { editable: false }))
    view.contentDOM.blur()
  }
  if (keep[0]) activateTab(keep[0].id)
  else notifyWebviewActive(null)
  persistSession()
}

/** 下一个/上一个标签(Ctrl+Tab / Ctrl+Shift+Tab),两端循环 */
export function stepTab(delta: 1 | -1): void {
  const n = appStore.tabs.length
  if (n < 2) return
  const current = appStore.activeTabId
  const i = current ? appStore.tabs.findIndex(t => t.id === current) : -1
  // 没有当前标签时从两端进入:下一项取第一个,上一项取最后一个
  const at = i < 0 ? (delta === 1 ? 0 : n - 1) : ((i + delta) % n + n) % n
  const target = appStore.tabs[at]
  if (target) activateTab(target.id)
}

/** 拖动排序:把 dragged 放到 target 的前面/后面 */
export function moveTab(draggedId: string, targetId: string, after: boolean): void {
  if (draggedId === targetId) return
  const from = appStore.tabs.findIndex(t => t.id === draggedId)
  if (from < 0) return
  const [tab] = appStore.tabs.splice(from, 1)
  if (!tab) return
  let to = appStore.tabs.findIndex(t => t.id === targetId)
  if (to < 0) to = appStore.tabs.length
  else if (after) to += 1
  appStore.tabs.splice(to, 0, tab)
  syncDesiredOrder()
  persistSession()
}

// ---------- 内容变化 ----------

function stateOf(id: string): EditorState | null {
  return tabState(id)
}

/**
 * 文本变化后的统计 / 脏标记 / 大纲统一刷新。
 *
 * 字数与大纲原来各排一个 250ms / 300ms 定时器,停顿后连续跑两次全文扫描;合并成
 * 一次定时器 + 一次 state 查找,两个结果在同一帧内一起提交给 Vue。
 */
function refreshTabText(id: string): void {
  const tab = tabById(id)
  const state = stateOf(id)
  if (!tab || !state) return
  const text = state.doc.toString()
  Object.assign(tab, computeStats(text))
  tab.dirty = text !== tab.savedContent
  tab.outline = extractOutline(state)
  if (id === appStore.activeTabId && editorHolder.view) updateActiveOutline(editorHolder.view)
}

/**
 * 把一批「旧坐标」的增量修改应用到某个标签。
 *
 * 当前标签走视图 dispatch —— 撤销栈、选区映射、WYSIWYG 都按正常输入处理;
 * 后台标签没有视图,只能 `state.update()`,再顺手把字数/大纲结清
 * (它下一次被激活时看到的就是新内容,不会等一次 250ms 的防抖)。
 *
 * 返回 false 表示修改不合法(越界/重叠):调用方据此回 `invalid-edit`,
 * 而不是让 ChangeSet 的异常穿到 IPC 层变成一句看不清的错误。
 */
export function applyTabChanges(
  id: string,
  changes: ReadonlyArray<{ from: number; to: number; text: string }>
): boolean {
  const state = tabState(id)
  if (!state) return false
  let set: ChangeSet
  try {
    // ChangeSet 的字段叫 `insert`；协议 DTO 用的是 `text`，这里必须显式转换。
    // 传错字段不会抛错，只会得到一份空 ChangeSet —— 症状是「扩展说改成功了，文档没动」。
    set = ChangeSet.of(
      changes.map(change => ({ from: change.from, to: change.to, insert: change.text })),
      state.doc.length
    )
  } catch {
    return false
  }
  if (id === appStore.activeTabId && editorHolder.view) {
    editorHolder.view.dispatch({ changes: set, userEvent: 'input' })
    return true
  }
  const rt = runtime.get(id)
  if (!rt) return false
  rt.state = rt.state.update({ changes: set }).state
  refreshTabText(id)
  return true
}

/**
 * 对某个标签的 state 施加一个事务(目前只用于装饰:它不产生文本变化)。
 *
 * 没有 span/撤销栈的副作用,因此不需要过滤;后台标签也只是把 runtime 里
 * 那份 state 换掉,等切回来时 `mountTabState` 会连同装饰一起装进视图。
 */
export function updateTabState(id: string, spec: TransactionSpec): boolean {
  if (id === appStore.activeTabId && editorHolder.view) {
    editorHolder.view.dispatch(spec)
    return true
  }
  const rt = runtime.get(id)
  if (!rt) return false
  rt.state = rt.state.update(spec).state
  return true
}

function clearTimers(): void {
  clearTimeout(textRefreshTimer)
  textRefreshTimer = undefined
}

/**
 * 编辑器每次内容变化时调用。
 *
 * 字数/脏标记按原节奏防抖(250ms);定时器回调按**标签 id** 取文本,
 * 所以即使回调触发前用户已经切走,也只会更新原来那个标签,不会把新标签
 * 的字数/脏标记写错。
 */
export function handleEditorDocChange(_view: EditorView): void {
  const tab = activeTab()
  // 扩展标签激活时编辑器只是被盖住，仍有可能是扩展在改视图；那些改动不该记到画布标签上
  if (tab && tab.kind !== 'markdown') return
  if (!tab) {
    // 没有当前标签却有人改了文档:只可能是扩展直接写视图。把它收编成一个
    // 未命名标签,而不是让内容停在一个「没有文档」的视图里。
    // update listener 里不能 setState,挪到微任务。
    queueMicrotask(() => {
      if (appStore.activeTabId || !editorHolder.view) return
      const text = editorHolder.view.state.doc.toString()
      if (!text) return
      addTab({ filePath: null, fileName: '未命名', content: text, eol: 'LF', savedContent: '' })
    })
    return
  }
  const id = tab.id
  // 先标脏:250ms 后才结算只是为了省下每次按键的全文比较,
  // 但「刚敲完就关窗口/关标签」不能因为这段延迟而看不到改动。
  // 结算时如果撤销回了保存时的内容,会再改回 false。
  if (!tab.dirty) tab.dirty = true
  clearTimeout(textRefreshTimer)
  textRefreshTimer = setTimeout(() => refreshTabText(id), 300)
}

// ---------- 保存 / 外部重载 ----------

/** 写完盘后更新这个标签的基准内容;只有内容仍是刚写的那份才清脏标记 */
export function markTabSaved(id: string, text: string): void {
  const tab = tabById(id)
  if (!tab) return
  tab.savedContent = text
  const current = stateOf(id)
  tab.dirty = current ? current.doc.toString() !== text : false
  notifyDocumentEvent({ kind: 'saved', tabId: id })
}

/** 另存为/重命名后更新路径与名字 */
export function setTabPath(id: string, path: string, eol: 'LF' | 'CRLF'): void {
  const tab = tabById(id)
  if (!tab) return
  tab.filePath = path
  tab.fileName = basename(path)
  tab.eol = eol
  persistSession()
}

/**
 * 用磁盘内容替换一个标签(扩展的 vault.write 改了正开着的文件)。
 * 当前标签会换掉 state;后台标签只换 Map 里那份,不打扰用户。
 */
export function replaceTabDocument(id: string, content: string, eol: 'LF' | 'CRLF'): void {
  const tab = tabById(id)
  if (!tab || tab.kind !== 'markdown') return
  const state = buildDocumentState(content, v => editorHolder.onDocChange?.(v), { editable: true })
  tab.eol = eol
  tab.savedContent = content
  tab.dirty = false
  Object.assign(tab, computeStats(content))
  tab.outline = extractOutline(state)
  runtime.set(id, { state, scrollEffect: null, savedScroll: null })

  const view = editorHolder.view
  if (id === appStore.activeTabId && view) {
    clearOutlinePin()
    view.setState(state)
    updateActiveOutline(view)
  }
  notifyDocumentEvent({ kind: 'replaced', tabId: id, text: content, eol })
}

// ---------- 文件树改名 / 删除 ----------

/** 文件树重命名后,把路径恰好是它(或位于被改名目录下)的标签一并修正 */
export function renameTabPaths(from: string, to: string, isDir: boolean): void {
  let changed = false
  for (const tab of appStore.tabs) {
    if (!tab.filePath) continue
    if (tab.filePath === from) {
      tab.filePath = to
      tab.fileName = basename(to)
      changed = true
    } else if (isDir && isInside(from, tab.filePath)) {
      const next = to + tab.filePath.slice(from.length)
      tab.filePath = next
      tab.fileName = basename(next)
      changed = true
    }
  }
  if (changed) {
    syncDesiredOrder()
    persistSession()
  }
}

/**
 * 文件/目录被删除后,直接关掉盯着它的标签。
 *
 * 删除是用户已经确认过的动作:留下带改动标记的「未命名 N」既占标签栏,
 * 又暗示还有东西待保存。
 */
export function closeDeletedPath(path: string, isDir: boolean): void {
  const doomed = appStore.tabs.filter(
    tab => tab.filePath !== null && isInside(path, tab.filePath) && (isDir || tab.filePath === path)
  )
  for (const tab of doomed) closeTabNow(tab.id)
}

// ---------- 会话持久化 ----------

/** 某个标签当前的选区 + 滚动快照(跨启动恢复用) */
function positionOfTab(id: string): DocumentPosition | null {
  const tab = tabById(id)
  if (!tab || tab.kind !== 'markdown' || !tab.filePath) return null
  const activeView = id === appStore.activeTabId ? editorHolder.view : null
  const state = activeView ? activeView.state : tabState(id)
  if (!state) return null
  const sel = state.selection.main
  const rt = runtime.get(id)
  let scroll: SavedScroll | null = null
  if (activeView) scroll = captureScroll(activeView)
  else if (rt?.scrollEffect) scroll = scrollFromEffect(rt.scrollEffect)
  else scroll = rt?.savedScroll ?? null
  return {
    anchor: sel.anchor,
    head: sel.head,
    scrollAnchor: scroll ? scroll.anchor : sel.head,
    scrollYMargin: scroll ? scroll.yMargin : 0,
    scrollLeft: scroll ? scroll.xMargin : 0
  }
}

export function sessionSnapshot(): {
  openFiles: string[]
  lastFile: string | null
  docPositions: Record<string, DocumentPosition>
  tabOrder: SessionTabRef[]
  activeTab: SessionTabRef | null
} {
  const openFiles = appStore.tabs
    .map(t => t.filePath)
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
  const docPositions: Record<string, DocumentPosition> = {}
  for (const tab of appStore.tabs) {
    if (tab.kind !== 'markdown' || !tab.filePath) continue
    const position = positionOfTab(tab.id)
    if (position) docPositions[tab.filePath] = position
  }
  const current = activeTab()
  return {
    openFiles,
    lastFile: current?.filePath ?? null,
    docPositions,
    tabOrder: orderFromTabs(),
    // 等扩展面板恢复期间保留用户上次停在的面板(避免被临时激活的笔记覆盖)
    activeTab: pendingActiveRef ?? (current ? tabRefOf(current) : null)
  }
}

/** 把当前标签会话写进 settings(openFiles + 当前页 lastFile + 各文件阅读位置),同一任务内只写一次 */
export function persistSession(): void {
  if (suspendingPersist || persistPending) return
  persistPending = true
  queueMicrotask(() => {
    persistPending = false
    if (suspendingPersist) return
    void api.saveSettings(sessionSnapshot())
  })
}

/**
 * 选区 / 滚动变化后的延迟写盘。
 *
 * 光标移动、滚轮滚动都极其频繁,不能每次都走 persistSession;防抖到停手后再写真。
 * 窗口关闭时 `flushSessionSnapshot` 会同步等这最后一笔写完。
 */
const POSITION_PERSIST_DELAY = 250
let positionPersistTimer: ReturnType<typeof setTimeout> | undefined

function noteEditorViewActivity(): void {
  if (suspendingPersist) return
  const tab = activeTab()
  if (!tab || tab.kind !== 'markdown' || !tab.filePath) return
  if (positionPersistTimer) clearTimeout(positionPersistTimer)
  positionPersistTimer = setTimeout(() => {
    positionPersistTimer = undefined
    persistSession()
  }, POSITION_PERSIST_DELAY)
}

setEditorViewActivityObserver(() => noteEditorViewActivity())

/** 关闭窗口前把最后的位置立即写盘(返回的 Promise 完成后再通知主进程放行关闭) */
export async function flushSessionSnapshot(): Promise<void> {
  if (positionPersistTimer) {
    clearTimeout(positionPersistTimer)
    positionPersistTimer = undefined
  }
  if (suspendingPersist) return
  try {
    await api.saveSettings(sessionSnapshot())
  } catch (err) {
    console.error('[iMark] 保存会话阅读位置失败', err)
  }
}

/** 恢复会话期间挂起逐次写盘,由调用方在结束时统一持久化一次 */
export function setSessionPersistSuspended(suspended: boolean): void {
  suspendingPersist = suspended
}

// ---------- 显示 ----------

/** 标签上显示的名字:去掉 .md 后缀;多个未命名按出现顺序编号 */
export function tabLabel(tab: DocTab): string {
  // 扩展标签的标题由扩展自己决定（画布这边是“未命名.svg”“diagram.svg”），
  // 不像文件标签那样去后缀；它也不是“未命名文档”，不参与编号
  if (tab.kind === 'webview') return tab.fileName || '扩展面板'
  if (tab.filePath) return stripMarkdownExt(tab.fileName)
  const untitled = appStore.tabs.filter(t => t.kind === 'markdown' && !t.filePath)
  const i = untitled.findIndex(t => t.id === tab.id)
  return i <= 0 ? '未命名' : `未命名 ${i + 1}`
}

export function tabTooltip(tab: DocTab): string {
  if (tab.kind === 'webview') return '扩展提供的编辑区标签页'
  return tab.filePath ?? '未保存到磁盘'
}
