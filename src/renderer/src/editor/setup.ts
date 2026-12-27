import { Compartment, EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap, type ViewUpdate } from '@codemirror/view'
import { lineBoxSelection } from './lineBoxSelection'
import { clickCoordsFix } from './clickCoordsFix'
import { wordSelection } from './wordSelection'
import { completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { syntaxHighlighting } from '@codemirror/language'
import { markdown, markdownKeymap, markdownLanguage } from '@codemirror/lang-markdown'
import { languages } from '@codemirror/language-data'
import { classHighlighter } from '@lezer/highlight'
import { wysiwyg } from './wysiwyg'
import { enterAboveTable, selectAdjacentTable, tableInputFilter } from './wysiwyg/widgets'
import { lineMenu } from './lineMenu'
import { mathPreview } from './mathPreview'
import { extensionDecorationsExtension } from './extensionDecorations'
import { acceptCompletionAndFinishFence, editorKeymap } from './keymap'
import { fenceLanguageCompletion } from './fenceCompletion'
import { mathExtension } from './math'
import { pendingFenceField } from './pendingFence'
import { emptyParagraphsField, leadingBlankParagraphSeparator } from './emptyParagraph'
import { codeTabsField, codeTabsStripField } from './wysiwyg/codeTabs'
import { emptyFenceDeleteFilter, emptyMathBlockDeleteFilter } from './fenceCleanup'
import { imagePaste } from './imagePaste'
import { imageRestore } from './imageRestore'
import { clearOutlinePin, outlineFollower, scheduleActiveOutline } from './outline'
import { tablePaste } from './tablePaste'
import { installImeTracking } from './ime'

// 输入法组合状态只在这里记录一次,按键命令统一问它
installImeTracking()

/**
 * 光标颜色等外观覆盖。
 *
 * base theme 的选择器带生成作用域类(编译成 `.ͼN .cm-xxx`,特异度 0-2-0),
 * editor.css 里的裸类(0-1-0)覆盖不到。这里的规则由 EditorView.theme 注入,
 * 挂载顺序在 base theme 之后,可以稳定压过它。
 * (`.cm-cursor` 的 `&dark` 分支只在用 EditorView.darkTheme 标记暗色主题时生效,
 * 本项目靠 CSS 变量换肤、不设该 facet,所以光标颜色必须显式写出来。)
 *
 * 布局类规则(行高、正文栏宽度、行 padding 等)不在这里,见 editor.css 的
 * 「编辑器布局覆盖」一节:它们需要热更新时立即作用到已经建好的视图。
 */
const editorTheme = EditorView.theme({
  '.cm-cursor': { borderLeft: '2px solid var(--caret-color)', marginLeft: '-1px' },
  '.cm-dropCursor': { borderLeft: '2px solid var(--caret-color)', marginLeft: '-1px' }
})

/*
 * 布局类覆盖(字号/行高、正文栏宽度、行 padding、引用缩进)不放在上面这个
 * theme 里,而是放在 styles/editor.css,用提高特异度的选择器盖掉 base theme。
 *
 * 原因:
 *   1. 行 padding 参与 drawSelection 的选区矩形计算,布局规则和别的编辑器
 *      样式待在同一份 CSS 里更好维护;
 *   2. EditorView.theme 的规则在创建视图时注入,开发模式下改了不会作用于
 *      已经建好的编辑器 —— 表现就是"改了没生效,重启才好"。放进全局 CSS
 *      后,HMR 能立刻作用到现有视图上。
 * 详见 editor.css 顶部的「编辑器布局覆盖」一节。
 */

/**
 * 软换行是唯一一个要能**运行时**改的扩展(设置面板里就一个开关,不该为它重建 state、
 * 丢光标和撤销栈),所以单独装进 compartment。其余扩展都随 state 重建。
 */
const wrapCompartment = new Compartment()
let wrapping = true

/** 切开关时立即改当前文档 */
export function applyWrapping(view: EditorView, on: boolean): void {
  wrapping = on
  view.dispatch({ effects: wrapCompartment.reconfigure(on ? EditorView.lineWrapping : []) })
}

/**
 * 记住换行偏好:打开/新建文件会重建整个 state,新 state 得跟当前开关一致,
 * 否则切一次文件就悄悄弹回默认值。
 */
export function setWrappingPreference(on: boolean): void {
  wrapping = on
}

/**
 * 空状态(没有打开任何文档)下编辑器应当是**只读**的:能显示、能拖放,但光标不闪、
 * 打字也不会把一片空白悄悄变成「未命名」文档。开始一份文档只能来自明确动作
 * (选中文件 / Ctrl+N / 拖入文件)。
 */
export interface EditorOptions {
  editable?: boolean
}

/**
 * 编辑器更新观察者(扩展桥订阅)。
 *
 * 放在模块级而不是 buildExtensions 的参数里:每个标签的 state 都由同一组
 * 监听器构建,而桥只有一个 —— 参数化会让"哪个 state 属于哪个标签"这件事
 * 散到每个创建点。
 */
let updateObserver: ((update: ViewUpdate) => void) | null = null

export function setEditorUpdateObserver(fn: ((update: ViewUpdate) => void) | null): void {
  updateObserver = fn
}

/**
 * 阅读位置(选区 / 滚动)变化观察者,用于会话位置写盘的防抖。
 * 与 updateObserver 分开:桥只关心文档/选区协议,位置持久化不依赖桥是否就绪。
 */
let viewActivityObserver: ((view: EditorView) => void) | null = null

export function setEditorViewActivityObserver(fn: ((view: EditorView) => void) | null): void {
  viewActivityObserver = fn
}

/** 扩展组装:换行 / 历史 / markdown(GFM+嵌套语言) / WYSIWYG / 键位 */
export function buildExtensions(
  onDocChange: (view: EditorView) => void,
  opts?: EditorOptions
): Extension[] {
  return [
    wrapCompartment.of(wrapping ? EditorView.lineWrapping : []),
    EditorView.editable.of(opts?.editable ?? true),
    // 用户输入绝不能落进渲染表格的隐藏源码(输入法组合也在这一层兜底)
    EditorState.transactionFilter.of(tr => tableInputFilter(tr)),
    // 删掉空代码块的开围栏时,自动写的收围栏也跟着删(见 fenceCleanup.ts)
    EditorState.transactionFilter.of(tr => emptyFenceDeleteFilter(tr)),
    // 空公式块的 `$$` / `\[` 定界符删掉一个字符,整块一起删
    EditorState.transactionFilter.of(tr => emptyMathBlockDeleteFilter(tr)),
    // 文首行首回车拆出的空段落:往里面输入时自动补上段落分隔空行
    leadingBlankParagraphSeparator,
    lineBoxSelection(),
    clickCoordsFix(),
    wordSelection(),
    editorTheme,
    history(),
    // base 必须显式给 markdownLanguage:markdown() 默认 base 是 commonmarkLanguage,
    // 那样任务列表 / 删除线 / 表格这些 GFM 节点根本不会出现在语法树里。
    // addKeymap:false:markdown() 默认会把 markdownKeymap 以 Prec.high 再装一遍,
    // 那样本文件后面自己排的 Enter / Backspace 自定义键位永远轮不到(例如删空
    // 列表项后清掉对齐空格、围栏回车补闭合围栏)。这里只保留下面统一排的那一份。
    markdown({
      base: markdownLanguage,
      codeLanguages: languages,
      extensions: mathExtension,
      addKeymap: false
    }),
    syntaxHighlighting(classHighlighter),
    // 围栏 info string 的语言补全(Advanced Edit 设置里的候选表)
    fenceLanguageCompletion(),
    // 刚敲出来的开围栏:回车补全与渲染抑制都要读它(见 pendingFence.ts)
    pendingFenceField,
    // 回车创建的空段落:继续按整行渲染,点得回去(见 emptyParagraph.ts)
    emptyParagraphsField,
    // 相邻代码块标签组当前选中的文件(见 wysiwyg/codeTabs.ts)
    codeTabsField,
    // 组头上方的文件标签条(块级 widget,只能由 StateField 提供)
    codeTabsStripField,
    wysiwyg(),
    // 剪贴板图片:先于 CM 自带的 paste handler 拦下图片数据
    imagePaste(),
    // 正文里粘贴表格数据(整表 Ctrl+C 后贴到别处)→ Markdown 表格
    tablePaste(),
    // 撤销删除时把图片文件从应用回收区搬回来
    imageRestore(),
    // 光标进入公式后源码态旁边浮一块实时预览
    mathPreview(),
    lineMenu(),
    // 扩展的文本装饰随 state 走:切换标签后装饰还在,后台标签的偏移量也跟着变化映射。
    // 扩展代码只跑在独立的宿主进程,不能往渲染层注入 CM6 扩展 —— 装饰统一走
    // 主进程的 extension bridge(见 services/editorBridge.ts / extensionDecorations.ts)。
    ...extensionDecorationsExtension,
    keymap.of([
      // 补全弹窗开着时 Enter 先接受候选,并顺手把待定围栏补全。必须排在
      // completionKeymap 前面 —— 否则接受完候选就停了,代码块不会出现。
      { key: 'Enter', run: acceptCompletionAndFinishFence },
      // 补全弹窗开着时先由它消费 Enter / 方向键 / Esc。没有弹窗时这些命令
      // 返回 false,会继续落到下面的自定义键位(例如 Enter 新建段落)。
      ...completionKeymap,
      // 光标贴在表格上一行行尾 / 下一行行首时:第一次选中整表,第二次才删。
      // 必须排在默认删除之前 —— 否则第一次按键就把表格和正文间的换行删了
      { key: 'Delete', run: view => selectAdjacentTable(view, 'after') },
      { key: 'Backspace', run: view => selectAdjacentTable(view, 'before') },
      // 上一行行尾回车:自己插空行,防止表格 autoFocus 把光标带进单元格
      { key: 'Enter', run: view => enterAboveTable(view) },
      ...editorKeymap,
      ...markdownKeymap,
      ...historyKeymap,
      ...defaultKeymap
    ]),
    EditorView.updateListener.of(update => {
      if (update.docChanged) onDocChange(update.view)
      // 桥只关心「文档变了」与「选区变了」;一次事务里两者都发生也只通知一次
      if (update.docChanged || update.selectionSet) {
        updateObserver?.(update)
        viewActivityObserver?.(update.view)
      }
    }),
    // 滚动不产生事务,单独监听滚动容器的 scroll 事件
    EditorView.domEventHandlers({
      scroll(_event, view) {
        viewActivityObserver?.(view)
        return false
      }
    }),
    // 滚动/选区变化时跟随高亮大纲激活项。
    // 滚动本身由 outlineFollower 逐帧结算;这里管的是视口范围/文档/选区变化。
    outlineFollower,
    EditorView.updateListener.of(update => {
      // 文档一变,大纲里的偏移量就重排了,点击留下的高亮钉子作废
      if (update.docChanged) clearOutlinePin()
      // 光标/选区在视口内移动不改变视口顶部所在章节;纯文档输入也不改
      // (大纲条目与位置由停手后的 refreshTabText 统一重算并刷新高亮,滚动由
      // outlineFollower 逐帧结算)。这里只处理非编辑造成的视口范围变化。
      if (update.viewportChanged && !update.docChanged) {
        // 推到下一帧再读布局:同步读会在事务中强制跑一遍整屏 measure(见 outline.ts)
        scheduleActiveOutline(update.view)
      }
    })
  ]
}

/**
 * 打开文档时的初始光标:跳过开头连排的空行,落到第一条有内容的行首。
 *
 * 文件开头留着空行(常见于「回车 = 新段」在文件最前面补出来的分隔)时,
 * 这些行平时被收紧成一档间距;光标一落上去就撑成整行,第一次点击别处又
 * 缩回去 —— 看着像凭空多出一行、文章整体上下跳(见 rules 的 caretOnGapLine)。
 * 初始光标不是用户自己放的,不该触发这种撑开,直接落到正文起点上。
 *
 * 整篇没有正文(空文档 / 只有空白)时返回 undefined,仍停在文档开头 ——
 * 新文档本来就要能在第一行接着写。
 */
function initialCaret(content: string): { anchor: number } | undefined {
  const first = content.search(/\S/)
  if (first <= 0) return undefined
  const lineStart = content.lastIndexOf('\n', first - 1) + 1
  return lineStart > 0 ? { anchor: lineStart } : undefined
}

/**
 * 新建一份文档的 EditorState。
 *
 * 标签页各自持有一份:撤销栈、选区都随 state 走,切换标签不会串历史,
 * 也不需要为每个标签建一个 EditorView(重、且扩展只认当前那个视图)。
 */
export function buildDocumentState(
  content: string,
  onDocChange: (view: EditorView) => void,
  opts?: EditorOptions
): EditorState {
  return EditorState.create({
    doc: content,
    selection: initialCaret(content),
    extensions: buildExtensions(onDocChange, opts)
  })
}

export function createEditor(
  parent: HTMLElement,
  onDocChange: (view: EditorView) => void,
  opts?: EditorOptions
): EditorView {
  return new EditorView({
    parent,
    state: buildDocumentState('', onDocChange, opts)
  })
}

