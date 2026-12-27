import { ensureSyntaxTree, syntaxTree, syntaxTreeAvailable } from '@codemirror/language'
import type { SyntaxNode, Tree } from '@lezer/common'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { Transaction, type ChangeSet, type EditorState, type Line, type Range, type Text } from '@codemirror/state'
import { getPendingFence } from '../pendingFence'
import { mapMathNumberingCache, mathNumbering } from '../mathNumbering'
import { mathContentRange } from '../math'
import { autoTitleChanges, caretGroupRange, codeGroupAt, codeTabsField } from './codeTabs'
import { getEmptyParagraphs } from '../emptyParagraph'
import { clearImeComposition, isImeComposing, onStaleComposition } from '../ime'
import { applyRule, blockKindOf, cachedCodeSource, codeCopyWidget, collapseBlankRuns, isImageOnlyLineText, lineDeco, type LinkInfo, type RuleContext } from './rules'
import {
  CheckboxWidget,
  CodeCopyWidget,
  TableWidget,
  canShiftTablePositions,
  shiftTablePositions,
  caretOutsideRenderedTable,
  endTableCellEditing,
  isBlankLine,
  keepCaretOutOfTables
} from './widgets'
import {
  addConflictDecorations,
  findConflictBlocks,
  type ConflictBlock
} from '../conflict'
import { imageSizeAttr } from '../imageSize'
import { appStore, getDocDir } from '../../stores/app'
import { api } from '../../services/api'

const MAX_RETRY = 20

/**
 * pos 所在行所属的顶层语法节点。
 *
 * 不能直接 `resolveInner(line.from, 1)`:Lezer 的 Paragraph 等节点从行内第一个
 * 非空白字符开始,行首带 1–3 个空格(合法的 CommonMark 缩进)时 line.from 落在
 * 节点外,只会解析到 Document —— 空段落找相邻块会误以为那一侧没有块,裁切与
 * 配对间距都丢掉,敲进第一个字后后面的内容整片往上跳。
 */
function topBlockAt(tree: Tree, doc: Text, pos: number): SyntaxNode | null {
  const line = doc.lineAt(Math.min(Math.max(pos, 0), doc.length))
  const offset = line.text.search(/\S/)
  const probe = offset >= 0 ? line.from + offset : line.from
  let node: SyntaxNode | null = tree.resolveInner(probe, 1)
  while (node && node.parent && node.parent.name !== 'Document') node = node.parent
  return node && node.parent?.name === 'Document' ? node : null
}

/** 刚敲出来、还没回车补全的 `$$` / `\[`:不能算「在公式里」 */
function isPendingMathBlock(state: EditorState, node: SyntaxNode): boolean {
  const pending = getPendingFence(state)
  if (pending === null) return false
  const first = node.firstChild
  return !!first && first.name === 'MathMark' && state.doc.lineAt(first.from).from === pending
}

/** pos 所在的块级公式节点(MathBlock,或段落里的 DisplayMath);不在公式里返回 null */
function mathBlockAt(state: EditorState, pos: number): SyntaxNode | null {
  for (const bias of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, bias)
    while (node) {
      if (node.name === 'MathBlock') return isPendingMathBlock(state, node) ? null : node
      if (node.name === 'DisplayMath') return node
      node = node.parent
    }
  }
  return null
}

/** pos 是否落在行内公式 `$...$` 里(含紧贴 `$` 的边界) */
function inlineMathAt(state: EditorState, pos: number): boolean {
  for (const bias of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, bias)
    while (node) {
      if (node.name === 'InlineMath') return true
      node = node.parent
    }
  }
  return false
}

/**
 * pos 是否正在显示源码态的图片语法里。
 *
 * 只看 DOM 里有没有 `.cm-md-image`:渲染态是原子 widget,拖选应保持整块渲染;
 * 源码态显示的是原始 Markdown 文本,从图片语法 / 图片名上按下拖动时要留在源码态,
 * 否则第一次选区更新会把 pinRendered 置真,图片在拖动途中翻回渲染,文字选不中。
 */
function imageSourceAt(view: EditorView, state: EditorState, pos: number): boolean {
  const lineEl = domLineAt(view, pos)
  if (!lineEl || lineEl.querySelector('.cm-md-image')) return false
  const line = state.doc.lineAt(Math.min(Math.max(pos, 0), state.doc.length))
  let hit = false
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter(node) {
      if (node.name !== 'Image') return
      const sizeAttr = imageSizeAttr(state.doc, node.to)
      const end = sizeAttr ? sizeAttr.to : node.to
      if (pos >= node.from && pos <= end) {
        hit = true
        return false
      }
      return undefined
    }
  })
  return hit
}


/**
 * 光标/选区是否在块级公式里 —— 决定 wysiwyg 显示公式源码还是渲染块。
 * 鼠标拖选时公式保持渲染,与 rules 的 showsSource 保持一致。
 */
function selectionInMath(state: EditorState, pinRendered = false): boolean {
  if (pinRendered) return false
  return state.selection.ranges.some(range => mathBlockAt(state, range.head) !== null)
}

/** CJK 表意文字 / 假名 / 谚文 */
const CJK_CHAR =
  /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/

/**
 * 与中文 / 英文之间要补空隙的符号:Unicode 的数学 / 货币 / 修饰 / 其他符号,
 * 外加 % # @ & *、半角圆括号与斜杠(用户按「符号」来用;夹在中文或英文里时,
 * 没这点空隙看起来就粘在一起)。
 * 句读标点(，。！？、；：""''（）等)不在此列。
 * 下划线只和汉字之间补空隙(见 addSymbolAutospace);`snake_case` 这类英文标识符
 * 里的下划线两边不补,免得把标识符拆成 `snake _ case`。
 */
const SPACE_SYMBOL = /[\p{S}%#@&*()/％＃＠＆＊]/u
const UNDERSCORE = '_'

/** ASCII 符号查表:逐字符扫描时先走位图,非 ASCII 才落到 Unicode 正则 */
const SPACE_SYMBOL_ASCII = new Uint8Array(128)
for (let i = 0; i < 128; i++) {
  SPACE_SYMBOL_ASCII[i] = SPACE_SYMBOL.test(String.fromCharCode(i)) ? 1 : 0
}
function isSpaceSymbolChar(ch: string): boolean {
  const code = ch.charCodeAt(0)
  if (code < 128) return SPACE_SYMBOL_ASCII[code] === 1
  return SPACE_SYMBOL.test(ch)
}

/** 英文 / 数字:符号与它们之间同样补空隙(和中文一侧一致) */
const LATIN_WORD_CHAR = /[A-Za-z0-9]/

/** Markdown 标记节点(隐藏的 # / * / [ 等):不参与留白 */
const MARK_NODE = /(?:Mark|HTMLTag|Escape)$/

const NO_AUTOSPACE_NODES = new Set([
  'InlineCode',
  'FencedCode',
  'CodeBlock',
  'MathBlock',
  'DisplayMath',
  'InlineMath',
  'Table',
  'HTMLBlock',
  'Image',
  // 链接的 URL 是字面内容(源码态才显示):里面的 `/` `=` `&` 不补留白
  'URL'
])

/** 这个位置在代码 / 公式 / 表格 / 隐藏标记里:不做符号留白 */
function inNoAutospaceContext(tree: Tree, pos: number): boolean {
  let node: SyntaxNode | null = tree.resolveInner(pos, 1)
  if (!node) return true
  if (MARK_NODE.test(node.name)) return true
  for (; node; node = node.parent) {
    if (NO_AUTOSPACE_NODES.has(node.name)) return true
  }
  return false
}

const symbolGapCache = new Map<string, Decoration>()
function symbolGapDeco(cls: string): Decoration {
  let d = symbolGapCache.get(cls)
  if (!d) {
    d = Decoration.mark({ class: cls })
    symbolGapCache.set(cls, d)
  }
  return d
}

/**
 * 符号与相邻文字之间的零宽隔离点。
 *
 * 空隙本身靠符号上的 `cm-md-symbol-gap-*` 的 margin 实现;这个零宽 widget
 * 不占位置,只在 DOM 里把符号和后面的文字隔开。否则输入法组合的预编辑文字
 * 会被浏览器直接塞进符号所在的 span 文本节点(span 变成 `)阿`),空隙于是
 * 跑到 `阿` 右边;上屏重建拆开 span 后 `阿` 的位置就跳一格。
 *
 * side 决定插入点在它哪一侧(与符号的空隙在哪一侧相反):
 *   - 空隙在符号右边(符号在左):side = -1,输入的文字插在隔离点之后;
 *   - 空隙在符号左边(符号在右):side = 1,输入的文字插在隔离点之前。
 */
class SymbolGapStopWidget extends WidgetType {
  constructor(readonly side: 1 | -1) {
    super()
  }
  eq(other: WidgetType): boolean {
    return other instanceof SymbolGapStopWidget && other.side === this.side
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = 'cm-md-symbol-gap-stop'
    el.setAttribute('aria-hidden', 'true')
    return el
  }
  ignoreEvent(): boolean {
    return true
  }
}

const symbolGapStopCache = new Map<number, Decoration>()
function symbolGapStopDeco(side: 1 | -1): Decoration {
  let d = symbolGapStopCache.get(side)
  if (!d) {
    d = Decoration.widget({ widget: new SymbolGapStopWidget(side), side })
    symbolGapStopCache.set(side, d)
  }
  return d
}

/**
 * 符号与中文 / 英文之间补 1/8em 空隙(与 Chromium text-autospace 的宽度一致)。
 *
 * text-autospace 只处理汉字和拉丁字母 / 数字;`+`、`$`、`≈`、`()` 这类符号
 * 不会自动留白,英文与符号之间也没有。这里在装饰层给相邻的符号字符挂 class,
 * 不改源码。
 */
function addSymbolAutospace(
  state: EditorState,
  ctx: Pick<RuleContext, 'doc' | 'decos'>,
  from: number,
  to: number,
  inConflict: (from: number, to: number) => boolean
): void {
  if (to <= from) return
  const text = ctx.doc.sliceString(from, to)
  // 整段没有任何可留白符号 / 下划线时直接跳过:纯中文 / 英文正文不会进下面的逐字符扫描
  if (!SPACE_SYMBOL.test(text) && !text.includes(UNDERSCORE)) return
  const tree = syntaxTree(state)
  for (let i = 0; i + 1 < text.length; i++) {
    const left = text[i]!
    const right = text[i + 1]!
    if (left === '\n' || right === '\n') continue
    const leftBaseSym = isSpaceSymbolChar(left)
    const rightBaseSym = isSpaceSymbolChar(right)
    // 下划线只在另一侧是汉字时算留白符号(如 `属性_node` / `中文_中文`);
    // 与拉丁字母相邻时保持标识符原样(`snake_case`)。
    const leftSym = leftBaseSym || (left === UNDERSCORE && CJK_CHAR.test(right))
    const rightSym = rightBaseSym || (right === UNDERSCORE && CJK_CHAR.test(left))
    if (!leftSym && !rightSym) continue
    const leftPos = from + i
    const rightPos = leftPos + 1
    const symbolPos = leftSym ? leftPos : rightPos
    if (leftSym && (inConflict(leftPos, leftPos + 1) || inNoAutospaceContext(tree, leftPos))) {
      continue
    }
    if (rightSym && (inConflict(rightPos, rightPos + 1) || inNoAutospaceContext(tree, rightPos))) {
      continue
    }
    /*
     * 只要边界挨着符号就放隔离点(哪怕现在两边都是符号、还不需要留白):
     * 光标停在这里输入符号或汉字时,新字才不会并进符号的 mark span,
     * 组合期间新产生的空隙才能立刻挂在原来的符号 span 上(见 SymbolGapStopWidget)。
     */
    const boundary = from + i + 1
    ctx.decos.push({
      from: boundary,
      to: boundary,
      value: symbolGapStopDeco(leftSym ? -1 : 1)
    })
    // 留白只在「符号 ↔ 中文 / 英文」的边界补;两个符号之间、中文↔英文之间不补
    if (leftSym === rightSym) continue
    const other = leftSym ? right : left
    const otherIsCjk = CJK_CHAR.test(other)
    // 下划线类符号(本边界里是下划线而不是其它符号)只和汉字之间留白
    const symbolIsUnderscore = leftSym ? left === UNDERSCORE : right === UNDERSCORE
    if (!otherIsCjk && (symbolIsUnderscore || !LATIN_WORD_CHAR.test(other))) continue
    ctx.decos.push({
      from: symbolPos,
      to: symbolPos + 1,
      value: symbolGapDeco(leftSym ? 'cm-md-symbol-gap-right' : 'cm-md-symbol-gap-left')
    })
  }
}

/** pos 所在的渲染行 DOM;pos 不在当前已渲染的 DOM 里时返回 null */
function domLineAt(view: EditorView, pos: number): HTMLElement | null {
  try {
    const { node } = view.domAtPos(pos, 1)
    const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement
    return el?.closest<HTMLElement>('.cm-line') ?? null
  } catch {
    return null
  }
}

/**
 * 切态前钉住的一行:文档位置 + 它当时的屏幕 top。
 * 文档不变,切态只改高度,位置在切态后仍然有效。
 */
interface MathScrollAnchor {
  pos: number
  top: number
}

/** 这一批变更是否全部由输入法组合产生(CM 给组合派发的输入打的标记是 input.type.compose) */
function isCompositionChange(update: ViewUpdate): boolean {
  if (update.transactions.length === 0) return false
  return update.transactions.every(tr => !tr.docChanged || tr.isUserEvent('input.type.compose'))
}

/**
 * 丢掉「组合已断、浏览器却把上屏文字再当普通输入插一遍」的那一次提交。
 *
 * 症状(用户报告):选中行内代码 `JointState` 从后往前拖到空格,输入法打「该」,
 * 结果变成「`该该…」。机制是浏览器在组合中途单方面结束了组合却没有派发
 * compositionend(CM 仍停在组合中),随后把已经进文档的预编辑文字当作一次
 * `insertText` 再插一遍。
 *
 * 判据必须同时成立,避免误伤正常输入:
 *   - beforeinput 是 `insertText` 且 isComposing=false(浏览器说这不是组合输入);
 *   - CM 仍认为在组合中(inputState.composing >= 0)。正常上屏会先发
 *     compositionend 把 composing 归 -1,走到这里说明浏览器单方面掐断了组合;
 *   - 光标是空的,且光标前紧邻的文字与这次要插的完全相同(确实是重复)。
 *
 * 只拦这一种「完全重复」的形状;文字不同就放行,宁可多一个字也不吞真实输入。
 */
function dropBrokenCompositionCommit(event: InputEvent, view: EditorView): boolean {
  if (event.inputType !== 'insertText' || event.isComposing) return false
  const input = (view as unknown as { inputState?: { composing?: number } }).inputState
  if (!input || typeof input.composing !== 'number' || input.composing < 0) return false
  const data = event.data
  if (!data) return false
  const sel = view.state.selection.main
  if (!sel.empty) return false
  if (view.state.sliceDoc(sel.head - data.length, sel.head) !== data) return false
  event.preventDefault()
  view.plugin(wysiwygViewPlugin)?.finishBrokenComposition()
  return true
}

/**
 * 点击是不是落在「文件最后一行下方」的空白里。
 *
 * 只有文档末尾真的在视口里时才算 —— 长文档滚到中间时,下方的空白是还没滚到
 * 的内容,不是文末。点击位置在最后一行底部以下,才当作「想在文末新起一段」。
 */
function clickBelowDocEnd(view: EditorView, event: MouseEvent): boolean {
  /*
   * 先查文末坐标:文档滚动到中间时 coordsAtPos(文末) 很快返回 null,
   * 不必为每一次点击都去读滚动条的 getBoundingClientRect/offset 尺寸。
   * 查到了说明文末就在视口里,再排除点在自己滚动条上的情况。
   */
  const coords = view.coordsAtPos(view.state.doc.length)
  if (!coords) return false
  // 编辑器自己的滚动条也是「文末下方的空白」:点/拖它不能被当成把光标移到文末
  if (hitsEditorScrollbar(view, event)) return false
  const box = view.scrollDOM.getBoundingClientRect()
  if (coords.bottom < box.top || coords.top > box.bottom) return false
  return event.clientY > coords.bottom + 1
}

/**
 * 鼠标是不是按在编辑器滚动容器的滚动条上。
 *
 * 滚动条在 layout 上占掉的宽 / 高就是 `offset - client`;只有真的出现滚动条时
 * 才把对应边缘的一窄条算作滚动条。overlay 滚动条不占布局,这里自然不会误判。
 */
function hitsEditorScrollbar(view: EditorView, event: MouseEvent): boolean {
  const scroller = view.scrollDOM
  const rect = scroller.getBoundingClientRect()
  const horizontal = scroller.offsetHeight - scroller.clientHeight
  const vertical = scroller.offsetWidth - scroller.clientWidth
  return (
    (horizontal > 0 && event.clientY >= rect.bottom - horizontal) ||
    (vertical > 0 && event.clientX >= rect.right - vertical)
  )
}

/**
 * 文档最后一个非空白字符之后的位置。
 *
 * 点击最后一行下方的空白时把光标放这里:只移动光标,不往源码里补换行。
 * 文末若有空行,光标也落在最后一个字后面,而不是停在空行上。
 */
function endOfLastText(doc: Text): number {
  let pos = doc.length
  while (pos > 0 && /\s/.test(doc.sliceString(pos - 1, pos))) pos--
  return pos
}

/** pos 是否落在代码块 / 缩进代码 / 公式块里(这些块里的空行不是空段落) */
function insideCodeLikeBlockAt(tree: Tree, pos: number): boolean {
  let node: SyntaxNode | null = tree.resolveInner(pos, 1)
  while (node) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'MathBlock') {
      return true
    }
    node = node.parent
  }
  return false
}

/**
 * 文末由用户回车创建、还空着的段落位置(行尾);没有就返回 null。
 *
 * 这类空段是用户要接着输入的地方:点击文末空白时优先回到它上面,
 * 不能越过它把光标送回上一段正文。
 */
function trailingEmptyParagraphEnd(state: EditorState): number | null {
  const kept = new Set(getEmptyParagraphs(state))
  const doc = state.doc
  let best: number | null = null
  for (let n = doc.lines; n >= 1; n--) {
    const line = doc.line(n)
    if (!isBlankLine(line.text)) break
    if (kept.has(line.from)) best = line.to
  }
  return best
}

/**
 * 从源码里的连排空行还原「空段落」的行(只在渲染时用,不写回字段)。
 *
 * 「回车 = 新段」把一条空段落写成三行:**分隔空行 + 空段落行 + 分隔空行**。
 * 编辑期间 emptyParagraphsField 记着它,但重开文档后字段是空的:连排空行
 * 会被 collapseBlankRuns 当结构空行折叠,用户敲出来的空行看上去就"消失"了。
 *
 * 规则:长度 ≥ 3 的**纯空白**连排里,从第 2 条起每隔一条是空段落
 * (3 条 → 1 条,5 条 → 2 条)。两侧都要有内容 —— 文档首尾的空行是排版
 * 余量,不是用户敲出来的空段落。代码块 / 引用 / 列表等容器里的空行不算,
 * 它们有自己的行样式。
 *
 * `known` 是本次已经确认的空段落(字段记录 + 光标行)。编辑期间回车刚写出的
 * 连排空行已经被字段记着,如果再按规则还原一条,屏上会同时出现两条空段落
 * (行首回车后「多出一段」的空白)。这一段就交给字段,不再重复还原。
 */
function persistedEmptyParagraphs(
  state: EditorState,
  tree: Tree,
  known: ReadonlySet<number>
): Line[] {
  const blank = (n: number): boolean =>
    n >= 1 && n <= state.doc.lines && /^\s*$/.test(state.doc.line(n).text)
  const content = (n: number): boolean =>
    n >= 1 && n <= state.doc.lines && /\S/.test(state.doc.line(n).text)
  const inContainer = (pos: number): boolean => {
    let node: SyntaxNode | null = tree.resolveInner(pos, 1)
    while (node && node.parent && node.parent.name !== 'Document') node = node.parent
    if (!node || node.parent?.name !== 'Document') return false
    return node.name !== 'Paragraph'
  }
  const out: Line[] = []
  for (let number = 1; number <= state.doc.lines; number++) {
    if (!blank(number) || inContainer(state.doc.line(number).from)) continue
    let start = number
    while (blank(start - 1)) start -= 1
    let end = number
    while (blank(end + 1)) end += 1
    const len = end - start + 1
    const leading = start === 1
    /*
     * 只要求下面有正文，不再要求上面也有：文件开头的连续空行同样是
     * 「空段落 / 分隔空行」成对写出来的。
     *
     * 配对的含义固定：两条换行 = 一条空段落 + 一条分隔空行；单独的 \n 是
     * 段内换行，不是分隔空行。
     *   - 文首没有上一段，从第一条换行开始配对；落单的最后一条换行是段内
     *     换行的源码，显示成整行；
     *   - 正文之后，第一条空行已经是上一段的终止分隔，空段落从第二条开始配对。
     * 例如文首四条换行 = 空段落（整行高）/ 分隔（0 高）/ 空段落 / 分隔；
     * 正文之后四条换行 = 分隔 / 空段落 / 分隔（与原来的三行组一致）。
     */
    if (!content(end + 1)) {
      number = end
      continue
    }
    if (!leading && (len < 3 || !content(start - 1))) {
      number = end
      continue
    }
    let recorded = false
    for (let n = start; n <= end; n++) {
      if (known.has(state.doc.line(n).from)) {
        recorded = true
        break
      }
    }
    if (!recorded) {
      if (leading) {
        /*
         * 文首按换行配对：每两条换行 = 空段落 / 分隔空行。落单的最后一条
         * 换行是**段内换行**的源码，也要显示成一整行 —— 不能当成结构分隔
         * 收紧掉(单独的 \n 永远不是分隔空行)。
         */
        for (let i = 0; i < len; i += 2) out.push(state.doc.line(start + i))
      } else {
        // 正文之后：第一条空行是上一段的终止分隔，空段落从第二条开始配对
        for (let i = 1; i + 1 < len; i += 2) out.push(state.doc.line(start + i))
      }
    }
    number = end
  }
  return out
}

/** 这一行是不是被整行替换掉了(代码围栏、表格宿主行、公式、独占一行的图片等) */
function lineReplaced(plugin: WysiwygPlugin, line: Line): boolean {
  const iter = plugin.atomicSet.iter()
  for (; iter.value; iter.next()) {
    if (iter.from <= line.from && iter.to >= line.to) return true
  }
  return false
}

/** 这一行挂着的行装饰类 */
function lineClasses(plugin: WysiwygPlugin, line: Line): string[] {
  const out: string[] = []
  const iter = plugin.decorations.iter()
  for (; iter.value; iter.next()) {
    if (iter.from !== line.from || iter.to !== line.from) continue
    const cls = (iter.value.spec as { class?: string }).class
    if (cls) out.push(...cls.split(/\s+/))
  }
  return out
}

export class WysiwygPlugin {
  decorations: DecorationSet = Decoration.none
  atomicSet: DecorationSet = Decoration.none
  links: LinkInfo[] = []

  /** 冲突扫描结果按 Text 对象缓存:选区变化不重扫,文档一变才重扫 */
  private conflictDoc: Text | null = null
  private conflictBlocks: ConflictBlock[] = []

  private pendingRetry = false
  private retryScheduled = false
  private retryCount = 0
  /** 自动补 title 已排进微任务(连续输入只补一次) */
  private autoTitleScheduled = false
  /** 这一轮有待补的自动名(改动落在光标所在的标签组里) */
  private autoTitleWanted = false
  private guardScheduled = false
  /** 本次光标移动之前的落点(用于判断是朝表格上方还是下方走) */
  private guardFromHead: number | null = null
  /** 本次键盘移动落到的那条间距行(重建前的判断,见 gapLineLanding) */
  private guardGapLine: number | null = null
  /** 组合进行中(以 compositionstart/end 事件为准,比 view.composing 更早、更稳) */
  private composing = false
  /** 这一轮微任务里是否要用键盘方向键跳过块间距行 */
  private guardGapNav = false
  private themeObserver: MutationObserver | null = null
  /** 窗口失焦(切到别的应用):元素不会触发 blur,但组合一定已经结束;左键也必然已松开 */
  private windowBlur = (): void => {
    this.onEditorBlur()
    this.endPointerDown()
  }
  /** 选区是否在块级公式里(渲染块 ↔ 源码态);切态时要强制重绘一次 */
  private mathSource: boolean
  /**
   * 当前非空选区来自鼠标拖选(含松开左键之后)。
   * 此时行内标记 / 公式 / 图片 / 图表保持渲染态,不因选区碰到而展开源码。
   */
  private pinRendered = false
  /**
   * 最近一次选区来自指针(包括鼠标点击后留下的空光标)。
   * 这种「光标」不应把结构空行撑开:用户是在点选,不是准备在空行里输入;
   * 键盘方向键落上空行仍然按正文行展开(见 caretOnGapLine)。
   */
  private pointerSelection = false
  /** 左键按住期间:结构空行不因光标落上去而展开(拖选途中也不跳) */
  private pointerDown = false
  /** 这次按下的点击次数(2 = 双击选词),用于区分拖选和双击 */
  private pointerClickCount = 1
  /**
   * 这次拖选是从公式 / 图表的源码块内部起手的。
   *
   * 这种手势是在选源码;不能按渲染块的原子选区规则把整块选中,
   * 否则鼠标一动就全选 / 切回渲染态,全选、全不选来回闪。
   * 在按下左键时重置,松手后的最后一次修正完成后再清掉。
   */
  private pointerStartedInSource = false
  /** 从图片语法末尾的尾随空格按下时,自己接管拖选(CM 默认会把落点映射到空格后) */
  private trailingDragCleanup: (() => void) | null = null
  /** 指针选区正在排队修正(避免每个 mousemove 都叠加一次) */
  private snapScheduled = false
  /** 拖选过程中合并到下一帧的 Wysiwyg 重建 */
  private pointerRebuildFrame = 0
  private onWindowMouseUp = (): void => this.endPointerDown()
  /** 取消 ime.ts 的僵死组合通知(见构造函数) */
  private readonly offStaleComposition: () => void
  /**
   * 普通按键到达、但组合态还挂着时,确认它是不是僵死的。
   * 全局状态已经判断过并清掉了(ime.ts);这里只补「CM 自己停在 composing」的情况。
   */
  private readonly onStaleKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229) return
    if (!this.composing && !this.view.composing) return
    if (!isImeComposing()) this.endComposition()
  }

  /**
   * 鼠标点进正文 / 编辑器重新获得焦点:输入法组合必然已经结束。
   * 某些 IME 会把 compositionend 丢得干干净净(连后续 keydown 都还带
   * isComposing),按键兜底救不回来,这两个入口必须无条件收尾。
   */
  resetImeState(): void {
    clearImeComposition()
    this.endComposition()
  }
  private mathRepaintScheduled = false
  /**
   * 打开文档时按「连排空行」还原出来的空段落位置。
   *
   * 只在文档**载入后第一次重建**时算一次,之后跟着改动平移。不能在每次重建时
   * 重新扫描:编辑期间临时出现的连排空行(例如行首回车插进来的分隔空行)长得
   * 和「存盘的空段落」一模一样,重新识别会把一条结构空行撑成整行,下面内容
   * 整片往下跳(输入一个 `#` 就能触发)。
   */
  private persistedEmpty: number[] | null = null
  /** 上一次更新时视口可见范围对应的行号(用于判断只是偏移平移还是真的换了可见区) */
  private lastVisibleLines = ''
  /** 当前这次 canRemapPlainEdit 判定是否落在围栏代码块正文里(用于刷新复制按钮源码) */
  private plainEditInCode = false
  /** 改动附近有符号/插入符号时需要用完整 remap 重算符号留白 */
  private plainEditNeedsSymbols = false
  /** 当前可见装饰里是否有依赖绝对位置的 widget(表格 / 复选框),无则快速路径免扫描 */
  private hasPositionedWidget = false
  /** 当前可见装饰里是否有渲染态表格 widget(光标护栏需要它) */
  private hasTableWidget = false
  /** 拖选期间选区修正的微任务合并标志 */
  private blockSnapScheduled = false
  /**
   * 公式切态(渲染块 ↔ 源码)前钉住的那一行,重绘后把滚动条校正回来。
   * 见 captureMathScrollAnchor / restoreMathScrollAnchor。
   */
  private mathScrollAnchor: MathScrollAnchor | null = null

  constructor(readonly view: EditorView) {
    this.mathSource = selectionInMath(view.state)
    this.rebuild()
    this.scheduleCaretGuard()
    /*
     * compositionend 丢失时,CodeMirror 的 inputState.composing 会一直 > 0,
     * 之后所有 keydown 都被它当成「组合中」忽略 —— 回车 / Backspace 毫无反应。
     * 全局按键监听(ime.ts)在捕获阶段清掉僵死状态后通知这里,顺手把 CM 的
     * 内部状态也复位。另外单独监听一次 keydown,兜住「全局状态正常、只有 CM
     * 停在组合中」的情况。
     */
    this.offStaleComposition = onStaleComposition(() => this.endComposition())
    window.addEventListener('keydown', this.onStaleKeydown, true)
    /*
     * 主题切换只改 <html data-theme> 上的 CSS 变量,不会产生编辑器事务。
     * 表格/公式/图片全靠 CSS 变量就能跟着变,但 Mermaid 的配色是渲染时烘进 SVG 的 ——
     * 不重建装饰就永远是旧主题。观察属性变化,借 pendingRetry 走一次完整重建;
     * MermaidWidget.eq() 里带了 theme,旧 widget 会被新主题的替换掉。
     */
    this.themeObserver = new MutationObserver(() => {
      this.pendingRetry = true
      try {
        this.view.dispatch({})
      } catch {
        /* 视图已销毁 */
      }
    })
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme']
    })
    window.addEventListener('blur', this.windowBlur)
    window.addEventListener('mouseup', this.onWindowMouseUp, true)
  }

  destroy(): void {
    this.stopTrailingImageDrag()
    if (this.pointerRebuildFrame) {
      cancelAnimationFrame(this.pointerRebuildFrame)
      this.pointerRebuildFrame = 0
    }
    this.themeObserver?.disconnect()
    this.themeObserver = null
    this.offStaleComposition()
    window.removeEventListener('keydown', this.onStaleKeydown, true)
    window.removeEventListener('blur', this.windowBlur)
    window.removeEventListener('mouseup', this.onWindowMouseUp, true)
  }

  beginPointerDown(clickCount = 1): void {
    this.stopTrailingImageDrag()
    this.pointerDown = true
    this.pointerClickCount = clickCount
    this.pointerStartedInSource = false
  }

  stopTrailingImageDrag(): void {
    const cleanup = this.trailingDragCleanup
    this.trailingDragCleanup = null
    cleanup?.()
  }

  /**
   * 从图片语法末尾的尾随空格按下时,起点固定在括号后面(anchor),随后根据鼠标
   * 位置更新 head。不能交给 CodeMirror 默认拖选:它会把按下点映射到图片节点
   * 之后,选区不再贴住 Image,拖一下就翻回渲染态甚至拖不动。
   */
  startTrailingImageDrag(view: EditorView, anchor: number): void {
    this.stopTrailingImageDrag()
    const update = (event: MouseEvent): void => {
      if (event.type === 'mousemove' && (event.buttons & 1) === 0) return
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (pos == null) return
      let head = pos
      // 同行括号后的空白仍收回到路径末尾,避免选区端点落进不可见的尾随空格
      const line = view.state.doc.lineAt(anchor)
      if (
        pos > anchor &&
        pos <= line.to &&
        /^\s*$/.test(view.state.doc.sliceString(anchor, line.to))
      ) {
        head = anchor
      }
      const main = view.state.selection.main
      if (main.anchor === anchor && main.head === head) return
      view.dispatch({
        selection: { anchor, head },
        userEvent: 'select.pointer',
        scrollIntoView: true
      })
    }
    const onMove = (event: MouseEvent): void => update(event)
    let cleanup: () => void = () => undefined
    const onBlur = (): void => cleanup()
    const onUp = (event: MouseEvent): void => {
      update(event)
      cleanup()
      view.focus()
    }
    cleanup = (): void => {
      document.removeEventListener('mousemove', onMove, true)
      document.removeEventListener('mouseup', onUp, true)
      window.removeEventListener('blur', onBlur)
      if (this.trailingDragCleanup === cleanup) this.trailingDragCleanup = null
    }
    document.addEventListener('mousemove', onMove, true)
    document.addEventListener('mouseup', onUp, true)
    window.addEventListener('blur', onBlur)
    this.trailingDragCleanup = cleanup
  }

  /** 松开左键(可能在编辑器外):按最终选区修正一次,再重算装饰 */
  endPointerDown(): void {
    if (!this.pointerDown) {
      this.pointerStartedInSource = false
      return
    }
    this.pointerDown = false
    if (this.pointerRebuildFrame) {
      cancelAnimationFrame(this.pointerRebuildFrame)
      this.pointerRebuildFrame = 0
    }
    // 等 MouseSelection.up 把最终选区写完再处理;只靠 update 有时会漏掉这一帧
    window.setTimeout(() => {
      this.pendingRetry = true
      try {
        const snapped = this.snapPointerSelection(this.view.state)
        this.view.dispatch(snapped ? { selection: snapped, userEvent: 'select.pointer' } : {})
      } catch {
        /* 视图已销毁 */
      } finally {
        this.pointerStartedInSource = false
      }
    }, 0)
  }

  /**
   * 鼠标选区不把端点停在空行上。
   *
   * 空行在渲染态下只承担段间距 / 块间距,或者只是源码里的换行;把它纳入
   * 选区既看不到文字,又会让下面的块上下跳。键盘导航不受影响。
   */
  private isStructuralBlankLine(line: Line): boolean {
    return line.text.replace(/[\s​﻿]/g, '') === ''
  }

  /**
   * 这一行在屏幕上没有可选中的文字:空行、被 widget 整行替换的宿主行、
   * 或多行块折叠出来的 `*-void` 行(公式 / 表格 / Mermaid 的后续行)。
   */
  private isUnselectableLine(line: Line): boolean {
    if (this.isStructuralBlankLine(line)) return true
    if (lineReplaced(this, line)) return true
    return lineClasses(this, line).some(cls => cls.endsWith('-void'))
  }

  /** 选区整体落在同一个代码 / 公式 / 表格等块里:那是用户在选块本身,不要吸附 */
  private selectionInsideBlock(state: EditorState, range: { from: number; to: number }): boolean {
    const blocks = new Set([
      'MathBlock',
      'DisplayMath',
      'FencedCode',
      'CodeBlock',
      'Table',
      'HTMLBlock'
    ])
    const blockAt = (pos: number, bias: 1 | -1): { from: number; to: number } | null => {
      let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, bias)
      while (node) {
        if (blocks.has(node.name)) return node
        node = node.parent
      }
      return null
    }
    const a = blockAt(range.from, 1)
    const b = blockAt(range.to, -1)
    return a !== null && b !== null && a.from === b.from && a.to === b.to
  }

  /**
   * 端点落在段落分隔的两条换行中间时,吸到换行串边界。
   * 返回 null 表示不需要修正。
   */
  private snapBreakBoundary(
    state: EditorState,
    range: { from: number; to: number }
  ): { from: number; to: number } | null {
    const doc = state.doc
    const boundary = (pos: number, side: 'from' | 'to'): number => {
      let start = pos
      let end = pos
      // 只检查端点附近连续的换行,避免拖选时每个 mousemove 都 toString() 整篇文档
      while (start > 0 && doc.sliceString(start - 1, start) === '\n') start--
      while (end < doc.length && doc.sliceString(end, end + 1) === '\n') end++
      /*
       * 只吸恰好两条换行构成的分隔(\n\n)。更长的换行串里夹着空段落 /
       * 多条空行:端点停在其中的某条空行上是用户的真实光标位置,吸到
       * 整串边界会把选区扩到光标后面(选到下一段去)。
       */
      if (end - start !== 2 || pos <= start || pos >= end) return pos
      return side === 'to' ? end : start
    }
    const from = boundary(range.from, 'from')
    const to = boundary(range.to, 'to')
    if (from === range.from && to === range.to) return null
    return { from: Math.min(from, to), to: Math.max(from, to) }
  }

  /**
   * 渲染态的公式块是原子块:指针选区碰到它的一部分时,把端点扩到整块边界,
   * 不允许出现「只选中半块公式」的中间态。源码态的公式仍可选中片段。
   */
  private expandRenderedMath(
    state: EditorState,
    range: { from: number; to: number }
  ): { anchor: number; head: number } | null {
    const expand = (pos: number, side: 'from' | 'to'): number => {
      let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1)
      while (node) {
        if (node.name === 'MathBlock' || node.name === 'DisplayMath') {
          const host = state.doc.lineAt(node.from)
          const rendered = lineReplaced(this, host)
          if (rendered) {
            if (pos > node.from && pos < node.to) return side === 'from' ? node.from : node.to
            // 端点正好贴在块边界上:选到块前面/后面也算「碰到块」,把整块带上,
            // 避免出现「选中了块前那条空白、公式却没选中」的中间态。
            if (side === 'to' && pos === node.from) return node.to
            if (side === 'from' && pos === node.to) return node.from
          }
        }
        node = node.parent
      }
      return pos
    }
    let from = expand(range.from, 'from')
    let to = expand(range.to, 'to')
    if (from === range.from && to === range.to) return null
    if (from > to) [from, to] = [to, from]
    return { anchor: from, head: to }
  }

  /** 选区是否完整包住一个渲染中的 widget(公式 / 图片 / 表格 / 图表) */
  private selectionCoversWidget(range: { from: number; to: number }): boolean {
    for (let iter = this.atomicSet.iter(); iter.value; iter.next()) {
      if (iter.from === iter.to) continue
      if (range.from <= iter.from && range.to >= iter.to) return true
    }
    return false
  }

  /** 选区里是否已经包含屏幕上有文字的行(隐藏块 / 空行不算) */
  private selectionHasVisibleText(
    state: EditorState,
    range: { from: number; to: number }
  ): boolean {
    const first = state.doc.lineAt(range.from).number
    const last = state.doc.lineAt(range.to).number
    for (let n = first; n <= last; n++) {
      const line = state.doc.line(n)
      if (this.isUnselectableLine(line)) continue
      const from = Math.max(line.from, range.from)
      const to = Math.min(line.to, range.to)
      if (to <= from) continue
      if (state.doc.sliceString(from, to).trim() !== '') return true
    }
    return false
  }

  /**
   * 渲染态行内代码的定界反引号是隐藏的。指针拖选到代码内容的两端时,把选区
   * 扩到整段行内代码(含两个反引号),否则替换后源码里会剩一个没闭合的反引号。
   *
   * 只在端点**贴着内容边界**时扩(等于内容起点 / 内容终点),端点落在内容
   * 中间的部分选择不动 —— 那是在选代码里的几个字。
   */
  private snapInlineCodeBoundary(
    state: EditorState,
    range: { from: number; to: number; anchor: number; head: number }
  ): { anchor: number; head: number } | null {
    if (!this.pinRendered) return null
    // 双击选词只选单词本身,不把隐形的反引号一并纳入选区
    if (this.pointerClickCount === 2) return null
    const codeAt = (pos: number, bias: 1 | -1): SyntaxNode | null => {
      let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, bias)
      while (node) {
        if (node.name === 'InlineCode') return node
        node = node.parent
      }
      return null
    }
    let from = range.from
    let to = range.to
    const left = codeAt(from, 1)
    const first = left?.firstChild
    if (left && first && first.to > first.from && from <= first.to) from = left.from
    const right = codeAt(to, -1)
    const last = right?.lastChild
    if (right && last && last.to > last.from && to >= last.from) to = right.to
    if (from === range.from && to === range.to) return null
    return range.head >= range.anchor ? { anchor: from, head: to } : { anchor: to, head: from }
  }

  /**
   * 去掉选区首尾属于结构空行 / 换行的空白,但保留内容行里真正选中的空格。
   *
   * 规则与 Obsidian 的原生选区一致:
   *   - 选区以换行开头(起点在行尾/结构空行边界)时,连同下一行的缩进空白一起
   *     裁掉,选区从第一个可见字符开始;
   *   - 选区以空格开头(用户从行内/行尾空格里起手)时,这些空格是选中内容,
   *     不能用空白裁剪把它们删掉;中间的换行由选区图层跳过、不画成色块;
   *   - 结尾对称:尾部的空格保留(直到最后一个选中字符);尾部的换行(以及
   *     换行后面的缩进)裁掉。
   * 纯空白选区(只有空格 / 只有换行)仍由下面的逻辑处理。
   */
  private trimSelectionWhitespace(
    range: { from: number; to: number; anchor: number; head: number }
  ): { anchor: number; head: number } | null {
    const doc = this.view.state.doc
    const isSpace = (pos: number): boolean => /\s/.test(doc.sliceString(pos, pos + 1))
    const isBreak = (pos: number): boolean => doc.sliceString(pos, pos + 1) === '\n'
    let start = range.from
    let end = range.to
    // 只从选区两端向里看空白,不整段 sliceString 选中内容(拖选时每帧都会调用)
    let leadEnd = start
    while (leadEnd < end && isSpace(leadEnd)) leadEnd++
    if (leadEnd >= end) {
      /*
       * 纯空白选区(行尾空格 / 缩进空格 / 跨行的换行 + 缩进)整段保留:
       * 不能只把换行裁掉、留下缩进 —— 从上一行行尾拖到下一行行首前时,
       * 选区只剩下一截缩进空格,按空格/字符替换时换行没被删掉,两行合并不起来。
       * 只有换行、没有任何空格的选区同样返回 null,交给后面的相邻正文吸附。
       */
      return null
    } else {
      // 开头:只有以换行起手才裁掉换行 + 后续缩进;行内的空格保留
      if (leadEnd > start && isBreak(start)) start = leadEnd
      // 结尾:找到尾部空白段;其中有换行时裁掉从第一个换行开始的部分,
      // 保留换行前面已经选中的行尾空格
      let trailStart = end
      while (trailStart > start && isSpace(trailStart - 1)) trailStart--
      if (trailStart < end) {
        for (let pos = trailStart; pos < end; pos++) {
          if (isBreak(pos)) {
            end = pos
            break
          }
        }
      }
      if (start === range.from && end === range.to) return null
    }
    return range.head >= range.anchor
      ? { anchor: start, head: end }
      : { anchor: end, head: start }
  }

  /**
   * 指针选区不要把「只有结构空行」当成可见选区。
   *
   * 从下一段行首往上拖时,端点会先落进两段之间的空行;那段在源码里只是一条
   * 换行,选中它既看不到内容,又会让上面的公式/图片等退回源码。把端点吸到
   * 相邻正文的边界,选区至少包含一行的文字。
   */
  private snapPointerSelection(state: EditorState): { anchor: number; head: number } | null {
    const dbg = ((window as unknown as { __imarkSnapDebug?: Record<string, unknown> })
      .__imarkSnapDebug ??= {})
    const finish = (result: { anchor: number; head: number } | null): typeof result => {
      dbg.result = result
      return result
    }
    if (state.selection.ranges.length !== 1) {
      dbg.result = 'multi-range'
      return null
    }
    const range = state.selection.main
    if (range.empty) {
      dbg.result = 'empty'
      return null
    }
    const doc = state.doc
    dbg.attempt = {
      from: range.from,
      to: range.to,
      text: doc.sliceString(range.from, range.to),
      docLength: doc.length
    }
    const expandedMath = this.expandRenderedMath(state, range)
    if (expandedMath) {
      dbg.result = 'expand-math'
      return expandedMath
    }
    /*
     * 段落之间的分隔是两个换行。鼠标端点落在两条换行中间时,选区会变成
     * 「文字 + 一个 \n」这种中间态;把它吸到换行串的一个边界:终点带走
     * 整段分隔,起点则完全让开分隔。
     */
    const breakFix = this.snapBreakBoundary(state, range)
    if (breakFix) {
      const expanded = this.expandRenderedMath(state, breakFix)
      if (expanded) {
        dbg.result = 'break+math'
        return expanded
      }
      dbg.result = 'break-boundary'
      return { anchor: breakFix.from, head: breakFix.to }
    }

    /*
     * 选区首尾的空白(换行、缩进、行尾空格)不算内容:选区只包住第一个到
     * 最后一个非空白字符,选中的蓝框才会紧贴内容行。否则从上一行行尾拖到
     * 下一行行尾时,开头的换行 + 缩进、结尾的空白都会被当成选区,看起来像
     * 选中了结构空行,选区框也会落到行间的空白上。
     */
    if (this.pointerSelection) {
      const trimmed = this.trimSelectionWhitespace(range)
      if (trimmed) {
        dbg.result = 'trim-whitespace'
        return finish(trimmed)
      }
    }
    if (this.selectionInsideBlock(state, range)) {
      dbg.result = 'inside-block'
      return null
    }
    /*
     * 指针拖选渲染态的行内代码时,端点常常落在不可见的反引号后面(屏幕上看只是
     * 选中了代码文字)。替换选区时那个没被选中的反引号会留下来,在正文里变成
     * 一个孤零零的未闭合反引号。端点贴在代码内容的两端时,把定界反引号一起
     * 纳入选区(端点落在内容中间则保持用户的部分选择)。
     */
    const codeSnap = this.snapInlineCodeBoundary(state, range)
    if (codeSnap) {
      dbg.result = 'inline-code'
      return finish(codeSnap)
    }
    if (this.selectionCoversWidget(range)) {
      dbg.result = 'covers-widget'
      return null
    }
    // 已经选到可见文字:保留用户的真实选区,不再把端点吸走
    if (this.selectionHasVisibleText(state, range)) {
      dbg.result = 'has-visible-text'
      return null
    }

    /*
     * 选区里一个可见字符都没有(只框住了换行/空行)时,把光标头沿拖动方向
     * 扩到最近的非空白字符。否则屏幕上就是「只选中了空白」,还会把空行撑开。
     */
    const restText = doc.sliceString(range.from, range.to)
    if (!/\S/.test(restText) && /^\n*$/.test(restText)) {
      // 选区里只有换行 / 结构空行:从起点那一侧补文字,避免选区只框住看不见的空行
      if (range.head >= range.anchor) {
        let i = range.from
        while (i > 0 && /\s/.test(doc.sliceString(i - 1, i))) i--
        if (i > 0) return finish({ anchor: i - 1, head: range.head })
      } else {
        let i = range.to
        while (i < doc.length && /\s/.test(doc.sliceString(i, i + 1))) i++
        if (i < doc.length) return finish({ anchor: i + 1, head: range.head })
      }
    }

    const lineOf = (pos: number): Line => doc.lineAt(pos)
    const fromLine = lineOf(range.from)
    const toLine = lineOf(range.to)
    const fromGap = this.isUnselectableLine(fromLine)
    const toGap = this.isUnselectableLine(toLine)
    if (!fromGap && !toGap) return finish(null)

    const prevText = (number: number): Line | null => {
      for (let n = number - 1; n >= 1; n--) {
        const line = doc.line(n)
        if (!this.isUnselectableLine(line)) return line
      }
      return null
    }
    const nextText = (number: number): Line | null => {
      for (let n = number + 1; n <= doc.lines; n++) {
        const line = doc.line(n)
        if (!this.isUnselectableLine(line)) return line
      }
      return null
    }

    let from = range.from
    let to = range.to
    let changed = false
    if (fromGap) {
      // 起点在不可见行:尽量把上一行可见正文整个带进来(没有就带下一行)
      const prev = prevText(fromLine.number)
      const next = nextText(fromLine.number)
      if (prev) {
        from = prev.from
        changed = true
      } else if (next) {
        from = next.to
        changed = true
      }
    }
    if (toGap) {
      // 终点在不可见行:尽量把下一行可见正文整个带进来(没有就带上一行)
      const next = nextText(toLine.number)
      const prev = prevText(toLine.number)
      if (next) {
        to = next.to
        changed = true
      } else if (prev) {
        to = prev.to
        changed = true
      }
    }
    if (!changed) return finish(null)
    if (from > to) [from, to] = [to, from]
    return finish({ anchor: from, head: to })
  }

  /**
   * 方向键落到结构空行上时,把空光标移到**移动方向上**的相邻正文。
   *
   * 结构空行已经固定 gap 高度,不能再承载可编辑光标。用户创建的空段落
   * (emptyParagraphs / 文末空白)仍是内容行,不在此列。
   *
   * 必须带方向:从第 1 行按 ↓ 落到段间距时,光标应该继续往下到第 3 行;
   * 一律往上一行行尾放会把光标弹回第 1 行(见 keepCaretOutOfBlockGaps 的同向规则)。
   */
  private scheduleCaretNormalize(fromHead: number): void {
    queueMicrotask(() => {
      const state = this.view.state
      const sel = state.selection.main
      if (!sel.empty || isImeComposing()) return
      const line = state.doc.lineAt(sel.head)
      if (line.text.trim() !== '') return
      if (getEmptyParagraphs(state).includes(line.from)) return
      // 文末空白行是用户可继续输入的位置(重开文件后空段落记录会丢)
      let textAfter = false
      for (let n = line.number + 1; n <= state.doc.lines; n++) {
        if (state.doc.line(n).text.trim() !== '') {
          textAfter = true
          break
        }
      }
      if (!textAfter) return
      if (!lineClasses(this, line).includes('cm-md-structural-blank')) return
      const doc = state.doc
      const dir = sel.head > fromHead ? 1 : -1
      let target: number | null = null
      for (let n = line.number + dir; n >= 1 && n <= doc.lines; n += dir) {
        const l = doc.line(n)
        if (!this.isUnselectableLine(l)) {
          target = dir > 0 ? l.from : l.to
          break
        }
      }
      if (target === null) return
      try {
        this.view.dispatch({ selection: { anchor: target }, userEvent: 'select' })
      } catch {
        /* 视图已销毁 */
      }
    })
  }

  /**
   * 拖选途中的实时修正:
   *   1. 落在渲染态公式块内部的端点扩到整块边界,避免「选中一半」的中间态;
   *   2. 裁掉选区首尾的空白(换行 / 行尾空格 / 缩进),拖选途中就只高亮有内容
   *      的部分,和松开鼠标后的最终选区一致 —— 否则从行首文字拖到下一行行首
   *      时,行尾空白 / 换行会被画成一整条空色块。
   *
   * 仍不做「空行吸附」:拖动中端点落在结构空行上时保持随鼠标变化,松手后
   * 再由 snapPointerSelection 收尾,避免拖动方向被反复拉回。
   */
  private scheduleBlockSnap(): void {
    if (this.blockSnapScheduled) return
    this.blockSnapScheduled = true
    queueMicrotask(() => {
      this.blockSnapScheduled = false
      const state = this.view.state
      const range = state.selection.main
      if (range.empty) return
      const breakFix = this.snapBreakBoundary(state, range)
      const base = breakFix ?? { from: range.from, to: range.to }
      const expanded = this.expandRenderedMath(state, base)
      const from = expanded ? Math.min(expanded.anchor, expanded.head) : base.from
      const to = expanded ? Math.max(expanded.anchor, expanded.head) : base.to
      const forward = range.head >= range.anchor
      let anchor = forward ? from : to
      let head = forward ? to : from
      const trimmed = this.trimSelectionWhitespace({ from, to, anchor, head })
      if (trimmed) {
        anchor = trimmed.anchor
        head = trimmed.head
      }
      if (anchor === range.anchor && head === range.head) return
      try {
        this.view.dispatch({ selection: { anchor, head }, userEvent: 'select.pointer' })
      } catch {
        /* 视图已销毁 */
      }
    })
  }

  /** 排一次选区修正;执行时再按最新状态算,连续拖动不会拿旧坐标打架 */
  private scheduleSnap(): void {
    const dbg = ((window as unknown as { __imarkSnapDebug?: Record<string, unknown> })
      .__imarkSnapDebug ??= {})
    dbg.scheduled = Number(dbg.scheduled ?? 0) + 1
    dbg.pointerDown = this.pointerDown
    dbg.pointerSelection = this.pointerSelection
    const sel = this.view.state.selection.main
    dbg.selection = { empty: sel.empty, from: sel.from, to: sel.to, ranges: this.view.state.selection.ranges.length }
    if (this.snapScheduled) return
    this.snapScheduled = true
    queueMicrotask(() => {
      this.snapScheduled = false
      const snapped = this.snapPointerSelection(this.view.state)
      if (!snapped) return
      try {
        this.view.dispatch({ selection: snapped, userEvent: 'select.pointer' })
      } catch {
        /* 视图已销毁 */
      }
    })
  }

  /**
   * 按住左键拖动时,把因选区变化触发的显隐重建合并到下一帧。
   * 高回报鼠标一帧可能派发多个 mousemove;选区位置本身由 CM / 选区图层
   * 立即更新,装饰(行内源码显隐等)晚一帧生效即可。松手时 endPointerDown
   * 会取消此帧并同步按最终选区重建一次。
   */
  private schedulePointerRebuild(): void {
    if (this.pointerRebuildFrame) return
    this.pointerRebuildFrame = requestAnimationFrame(() => {
      this.pointerRebuildFrame = 0
      if (!this.view.dom.isConnected) return
      this.pendingRetry = true
      try {
        this.view.dispatch({})
      } catch {
        /* 视图已销毁 */
      }
    })
  }

  /**
   * 记住「这次非空选区是不是鼠标拖出来的」。
   *
   * CodeMirror 给鼠标选区的 userEvent 是 select.pointer;键盘 / 命令选区是 select。
   * 松开左键后不会再有新事务,标记要留到下一次选区或文档变化,
   * 这样拖选结束后公式仍然保持渲染。
   */
  private trackPointerSelection(update: ViewUpdate): void {
    if (update.docChanged) {
      this.pinRendered = false
      this.pointerSelection = false
      this.pointerStartedInSource = false
      return
    }
    if (!update.selectionSet) return
    const pointer = update.transactions.some(tr => tr.isUserEvent('select.pointer'))
    const keyboard = update.transactions.some(
      tr => tr.isUserEvent('select') && !tr.isUserEvent('select.pointer')
    )
    this.pointerSelection = pointer && !keyboard
    /*
     * 第一次指针选区就定下这次拖选从哪里起手。
     *
     * 不能用「不是 select.pointer」结束鼠标状态:鼠标按下后 CM 常先派发
     * 一次普通选区,清掉 pointerDown 会让后面的拖选判定失真。指针状态
     * 统一由 window 的 mouseup / blur 收尾(endPointerDown)。
     */
    if (this.pointerSelection && !this.pointerStartedInSource) {
      const anchor = update.state.selection.main.anchor
      /*
       * 看锚点那一行**当前**是什么样子:公式源码行 / 围栏代码(含 Mermaid)
       * 的源码行。此时还没 rebuild,DOM 反映的正是用户按下鼠标时看到的状态。
       * 渲染态的宿主行是 cm-md-math-host / cm-md-mermaid-host,不会命中这里,
       * 所以「从渲染块外面拖进来」仍走整块原子选中。
       */
      const cls = domLineAt(this.view, anchor)?.className ?? ''
      /*
       * 行内公式没有「源码行类」:点 `$...$` 左边/里面时,空光标让公式立刻
       * 翻成源码,但第一次指针更新时 DOM 还是渲染态。只看行类会漏掉它,拖选
       * 一开始被 pinRendered 压回渲染、下一次更新又翻回源码 —— 就是拖动途中
       * 一直闪的原因。这里用语法树认行内公式,整段拖动保持源码态。
       */
      if (
        /\bcm-md-math-src-line\b/.test(cls) ||
        /\bcm-md-code\b/.test(cls) ||
        inlineMathAt(update.state, anchor) ||
        imageSourceAt(this.view, update.state, anchor)
      ) {
        this.pointerStartedInSource = true
      }
    }
    this.pinRendered =
      this.pointerSelection &&
      update.state.selection.ranges.some(range => !range.empty) &&
      // 从公式 / 图表源码里起手的拖选:保持源码态,让选区跟着鼠标走
      !this.pointerStartedInSource
  }

  /**
   * 这些节点/块的装饰会随光标或选区位置变化:只要旧/新光标所在行里出现其中之一,
   * 选区变化就可能改变显隐规则,不能跳过重建。
   */
  private static readonly SELECTION_SENSITIVE = new Set([
    'FencedCode',
    'CodeBlock',
    'Blockquote',
    'QuoteMark',
    'Table',
    'TableHeader',
    'TableRow',
    'MathBlock',
    'DisplayMath',
    'InlineMath',
    'ATXHeading1',
    'ATXHeading2',
    'ATXHeading3',
    'ATXHeading4',
    'ATXHeading5',
    'ATXHeading6',
    'SetextHeading1',
    'SetextHeading2',
    'HeaderMark',
    'InlineCode',
    'Emphasis',
    'StrongEmphasis',
    'Strikethrough',
    'Link',
    'Image',
    'URL',
    'HTMLTag',
    'HTMLBlock',
    'Escape',
    'TaskMarker'
  ])

  /**
   * 光标所在行是否是「对选区完全不敏感」的普通文本行。
   *
   * 普通段落 / 列表项里没有行内标记、公式、链接、HTML、转义等节点,也没有
   * 代码块 / 表格 / 引用 / 标题这类按行判断是否显形的块;相邻行上的配对间距、
   * 段落裁切等装饰都与光标位置无关。光标只是在这种行之间移动时,装饰集合
   * 与移动前完全一致,没必要整套重建。
   */
  private topBlockNameAt(state: EditorState, pos: number): string | null {
    const line = state.doc.lineAt(Math.min(Math.max(pos, 0), state.doc.length))
    if (!syntaxTreeAvailable(state, line.to)) return null
    const tree = syntaxTree(state)
    const offset = line.text.search(/\S/)
    const probe = offset >= 0 ? line.from + offset : line.from
    let top: SyntaxNode | null = tree.resolveInner(probe, 1)
    while (top && top.parent && top.parent.name !== 'Document') top = top.parent
    return top && top.parent?.name === 'Document' ? top.name : null
  }

  /**
   * 光标在 pos 处碰到的「随选区显隐」节点名列表;所在行不是普通段落 / 列表行,
   * 或行里有整行敏感的图片 / HTML 标签时返回 null。
   *
   * 光标不碰这些节点时,移动/输入普通字母不会改变它的显隐与 mark 范围;
   * 即使同一行别处有行内代码 / 粗体 / 链接,它们也保持原样(位置随 remap 平移)。
   */
  private sensitiveNodesTouching(state: EditorState, pos: number): string[] | null {
    if (getPendingFence(state) !== null) return null
    const line = state.doc.lineAt(Math.min(Math.max(pos, 0), state.doc.length))
    // 空行(结构间距 / 空段落)的类取决于光标是否在上面,不能跳过
    if (!/\S/.test(line.text)) return null
    if (!syntaxTreeAvailable(state, line.to)) return null
    const top = this.topBlockNameAt(state, line.from)
    if (top !== 'Paragraph' && top !== 'BulletList' && top !== 'OrderedList') return null
    const tree = syntaxTree(state)
    const touched: string[] = []
    let banned = false
    tree.iterate({
      from: line.from,
      to: line.to,
      enter: node => {
        // 图片行的块类型取决于「整行是否只有图片」:行里有 Image 时任何文本改动
        // 都可能改变它的块类别(配对间距 / 裁边),一律按敏感行处理。
        // HTMLTag 的显隐按「开始标签到配对结束标签的整段」判断(见 rules 的
        // styleInlineHtmlTag),只看标签本身的范围不够,整行按敏感处理。
        if (node.name === 'Image' || node.name === 'HTMLTag') {
          banned = true
          return false
        }
        if (
          WysiwygPlugin.SELECTION_SENSITIVE.has(node.name) &&
          pos >= node.from &&
          pos <= node.to
        ) {
          touched.push(node.name)
        }
        return undefined
      }
    })
    return banned ? null : touched
  }

  private cursorClearOfSelectionNodes(state: EditorState, pos: number): boolean {
    const names = this.sensitiveNodesTouching(state, pos)
    return names !== null && names.length === 0
  }

  /**
   * 在显式语法节点(行内代码 / 粗体 / 斜体 / 删除线)的**源码态内容内部**做普通
   * 文本增删是否安全。
   *
   * 光标本来就在这些节点里(=源码态):粗体/斜体/删除线此刻不挂任何显隐装饰;
   * 行内代码只有整段的 `cm-md-inlinecode` mark。只要改动不碰定界符、不碰行内代码
   * 内容首尾字符(那会改变中文/英文相邻留白 class),装饰范围随 remap 平移即可,
   * 无需重建。
   */
  private sourceFormattingEditAllowed(
    state: EditorState,
    pos: number,
    editFrom: number,
    editTo: number
  ): boolean {
    const names = this.sensitiveNodesTouching(state, pos)
    if (!names || names.length === 0) return false
    const allowed = new Set([
      'InlineCode',
      'Emphasis',
      'StrongEmphasis',
      'Strikethrough',
      'InlineMath',
      'DisplayMath'
    ])
    if (!names.every(name => allowed.has(name))) return false
    // 改动紧邻定界符(_ * ~)时,强调的分词/边界规则可能改变,交给完整重建
    const near: string[] = []
    if (editFrom > 0) near.push(state.doc.sliceString(editFrom - 1, editFrom))
    if (editTo < state.doc.length) near.push(state.doc.sliceString(editTo, editTo + 1))
    if (near.some(ch => ch === '_' || ch === '*' || ch === '~' || ch === '`')) return false
    const line = state.doc.lineAt(pos)
    const tree = syntaxTree(state)
    const nodes: SyntaxNode[] = []
    tree.iterate({
      from: line.from,
      to: line.to,
      enter: ref => {
        if (
          allowed.has(ref.name) &&
          ref.from <= pos &&
          pos <= ref.to
        ) {
          nodes.push(ref.node)
        }
        return undefined
      }
    })
    if (nodes.length === 0) return false
    for (const node of nodes) {
      if (editFrom <= node.from || editTo >= node.to) return false
      if (node.name === 'InlineCode') {
        const first = node.firstChild
        const last = node.lastChild
        if (
          !first ||
          !last ||
          first === last ||
          first.name !== 'CodeMark' ||
          last.name !== 'CodeMark' ||
          editFrom <= first.to ||
          editTo >= last.from
        ) {
          return false
        }
      } else if (node.name === 'InlineMath' || node.name === 'DisplayMath') {
        // 行内公式源码态:只在 MathContent 内部改字,不碰 $ 定界符 / 命令结构边界;
        // 跨行公式交给完整重建
        if (
          state.doc.lineAt(node.from).number !== state.doc.lineAt(node.to).number
        ) {
          return false
        }
        const content = mathContentRange(node)
        if (!content || editFrom <= content.from || editTo >= content.to) return false
      }
    }
    return true
  }

  /**
   * 行所在的围栏代码块节点(光标行不能是开 / 闭围栏行);不在代码块里返回 null。
   */
  private fenceCodeAt(state: EditorState, pos: number): SyntaxNode | null {
    if (getPendingFence(state) !== null) return null
    const line = state.doc.lineAt(Math.min(Math.max(pos, 0), state.doc.length))
    if (!/\S/.test(line.text)) return null
    if (!syntaxTreeAvailable(state, line.to)) return null
    const tree = syntaxTree(state)
    const offset = Math.max(0, line.text.search(/\S/))
    let node: SyntaxNode | null = tree.resolveInner(line.from + offset, 1)
    while (node && node.name !== 'FencedCode') node = node.parent
    if (!node) return null
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === 'CodeMark' && state.doc.lineAt(child.from).number === line.number) {
        return null
      }
    }
    if (!syntaxTreeAvailable(state, node.to)) return null
    return node
  }

  private codeBlockEditAllowed(
    state: EditorState,
    pos: number,
    editFrom: number,
    editTo: number
  ): boolean {
    const node = this.fenceCodeAt(state, pos)
    if (!node) return false
    const line = state.doc.lineAt(pos)
    return editFrom >= line.from && editTo <= line.to
  }

  /**
   * 编辑代码块正文后,刷新可见区里 CodeCopyWidget 的源码副本。
   * 返回 null 表示语法树尚未覆盖到某个代码块末尾,放弃快速路径交给完整重建。
   */
  private refreshedCodeCopies(update: ViewUpdate): Map<number, WidgetType> | null {
    const state = update.state
    const tree = syntaxTree(state)
    const out = new Map<number, WidgetType>()
    for (let iter = this.decorations.iter(); iter.value; iter.next()) {
      const widget = iter.value.spec.widget
      if (!(widget instanceof CodeCopyWidget)) continue
      const newPos = update.changes.mapPos(iter.from, iter.value.startSide)
      let node: SyntaxNode | null = tree.resolveInner(newPos, 1)
      while (node && node.name !== 'FencedCode' && node.name !== 'CodeBlock') node = node.parent
      if (!node || !syntaxTreeAvailable(state, node.to)) return null
      const source = cachedCodeSource(state.doc, node)
      if (source !== widget.code) out.set(iter.from, codeCopyWidget(source))
    }
    return out
  }

  /**
   * 光标所碰敏感节点的稳定标识(无改动状态下用来判断移动前后是否还是同一组节点)。
   * 行不满足普通段落/列表、含整行敏感的图片/HTML、或碰到跨行节点时返回 null。
   */
  private touchedSensitiveKey(state: EditorState, pos: number): string | null {
    if (getPendingFence(state) !== null) return null
    const line = state.doc.lineAt(Math.min(Math.max(pos, 0), state.doc.length))
    if (!/\S/.test(line.text)) return null
    if (!syntaxTreeAvailable(state, line.to)) return null
    const top = this.topBlockNameAt(state, line.from)
    // 标题 / 引用也允许纯光标移动跳过:它们按「光标所在行」显隐(行级规则),
    // 在同一行内移动不改变;跨行/跨块时节点范围不同,键会不相等而回落重建。
    if (
      top !== 'Paragraph' &&
      top !== 'BulletList' &&
      top !== 'OrderedList' &&
      top !== 'Blockquote' &&
      !(top && top.startsWith('ATXHeading'))
    ) {
      return null
    }
    const tree = syntaxTree(state)
    const keys: string[] = []
    let unsafe = false
    tree.iterate({
      from: line.from,
      to: line.to,
      enter: node => {
        if (node.name === 'Image' || node.name === 'HTMLTag') {
          unsafe = true
          return false
        }
        if (
          WysiwygPlugin.SELECTION_SENSITIVE.has(node.name) &&
          pos >= node.from &&
          pos <= node.to
        ) {
          // 跨行块节点(代码块 / 表格 / 公式块等)的显隐还可能取决于光标所在行,
          // 不能只按节点身份判断,保守放弃
          if (
            state.doc.lineAt(node.from).number !== state.doc.lineAt(node.to).number
          ) {
            unsafe = true
            return false
          }
          keys.push(`${node.name}:${node.from}:${node.to}`)
        }
        return undefined
      }
    })
    return unsafe ? null : keys.join('|')
  }

  /**
   * 裸列表标记形状(含 `-`):这类行补空格 / 加减字符会改变 ListMark 是否渲染,
   * 不能走只平移装饰的快速路径(见 rules.ts 的 stylePendingListMarker / ListMark)。
   */
  private static readonly PENDING_LIST_LINE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]*$/

  /**
   * 能不能把这次纯文本增删当作「只平移已有装饰」快速处理(remap),
   * 不跑整套规则重建。
   *
   * 条件:单行、单区间、增删不跨行;增删前后光标都没碰到(或仍留在同一个)
   * 行内显隐节点、该行仍是同一类普通段落 / 列表 / 围栏代码正文行;改动附近
   * 有符号时仍可走快速路径,但改用完整 remap 重算符号留白与隔离点;可见区里
   * 依赖绝对文档位置的 widget(表格 / 复选框)会同步平移内部位置。
   */
  private canRemapPlainEdit(update: ViewUpdate, sameVisibleLines: boolean): boolean {
    this.plainEditInCode = false
    this.plainEditNeedsSymbols = false
    if (!update.docChanged || !sameVisibleLines || this.pendingRetry) return false
    if (this.composing || this.view.composing) return false
    if (this.conflictBlocks.length > 0) return false
    if (getPendingFence(update.startState) !== null || getPendingFence(update.state) !== null) {
      return false
    }
    const before = update.startState.selection
    const after = update.state.selection
    if (before.ranges.length !== 1 || after.ranges.length !== 1) return false
    if (!before.main.empty || !after.main.empty) return false
    let count = 0
    let ok = true
    update.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      count += 1
      if (count > 1 || !ok) return
      const oldDoc = update.startState.doc
      const newDoc = update.state.doc
      const oldLine = oldDoc.lineAt(fromA)
      const newLine = newDoc.lineAt(fromB)
      // 不能跨行,也不能改变行号(增删换行会改变块结构)
      if (
        oldLine.number !== newLine.number ||
        oldDoc.lineAt(toA).number !== oldLine.number ||
        newDoc.lineAt(toB).number !== newLine.number
      ) {
        ok = false
        return
      }
      const oldText = oldDoc.sliceString(fromA, toA)
      const newText = newDoc.sliceString(fromB, toB)
      // 不处理换行增删(块结构/行号已由上面的行号检查覆盖,这里再显式兜底)
      if (/[\r\n]/.test(oldText) || /[\r\n]/.test(newText)) {
        ok = false
        return
      }
      const inCode =
        this.codeBlockEditAllowed(update.startState, before.main.head, fromA, toA) &&
        this.codeBlockEditAllowed(update.state, after.main.head, fromB, toB)
      if (inCode) {
        this.plainEditInCode = true
      } else {
        // 改动区间以及紧邻的左右字符里不能出现符号:否则符号留白 / 隔离点会变
        // (代码块里的符号不参与留白,由 inNoAutospaceContext 排除)
        const near = [
          fromA > oldLine.from ? oldDoc.sliceString(fromA - 1, fromA) : '',
          toA < oldLine.to ? oldDoc.sliceString(toA, toA + 1) : '',
          fromB > newLine.from ? newDoc.sliceString(fromB - 1, fromB) : '',
          toB < newLine.to ? newDoc.sliceString(toB, toB + 1) : '',
          oldText,
          newText
        ]
        for (const ch of near) {
          // 下划线只在汉字旁参与留白,同样会让符号装饰变化;漏掉它会导致
          // 在汉字后刚打下 `_` 时走纯平移快速路径,空隙要等下一次重建才出现
          if (ch && (SPACE_SYMBOL.test(ch) || ch.includes(UNDERSCORE))) {
            this.plainEditNeedsSymbols = true
            break
          }
        }
        if (
          WysiwygPlugin.PENDING_LIST_LINE.test(oldLine.text) ||
          WysiwygPlugin.PENDING_LIST_LINE.test(newLine.text) ||
          !(
            this.cursorClearOfSelectionNodes(update.startState, before.main.head) ||
            this.sourceFormattingEditAllowed(update.startState, before.main.head, fromA, toA)
          ) ||
          !(
            this.cursorClearOfSelectionNodes(update.state, after.main.head) ||
            this.sourceFormattingEditAllowed(update.state, after.main.head, fromB, toB)
          )
        ) {
          ok = false
          return
        }
        if (this.topBlockNameAt(update.startState, oldLine.from) !== this.topBlockNameAt(update.state, newLine.from)) {
          ok = false
          return
        }
        // 行尾两空格 / 反斜杠构成硬换行,会影响紧邻表格的 tight-top 判定(跨行装饰)
        if (
          /(?: {2,}|\\)$/.test(oldLine.text) ||
          /(?: {2,}|\\)$/.test(newLine.text)
        ) {
          ok = false
          return
        }
      }
      if (after.main.head < newLine.from || after.main.head > newLine.to) ok = false
    })
    if (count !== 1 || !ok) return false
    return true
  }

  /** 当前装饰集里需要随文本平移内部源码位置的 widget(表格 / 复选框) */
  private positionedWidgets(): WidgetType[] {
    const out: WidgetType[] = []
    if (!this.hasPositionedWidget) return out
    const seen = new Set<WidgetType>()
    for (let iter = this.decorations.iter(); iter.value; iter.next()) {
      const widget = iter.value.spec.widget
      if (!(widget instanceof TableWidget || widget instanceof CheckboxWidget)) continue
      if (seen.has(widget)) continue
      seen.add(widget)
      out.push(widget)
    }
    return out
  }

  private canShiftPositionedWidgets(widgets: WidgetType[]): boolean {
    return widgets.every(
      widget => !(widget instanceof TableWidget) || canShiftTablePositions(widget)
    )
  }

  private shiftPositionedWidgets(widgets: WidgetType[], changes: ChangeSet): void {
    for (const widget of widgets) {
      if (widget instanceof TableWidget) shiftTablePositions(widget, changes)
      else if (widget instanceof CheckboxWidget) widget.shift(changes)
    }
  }

  /**
   * 选区变化只涉及普通段落 / 列表行上的行内显隐切换时,只重建受影响行的装饰,
   * 不重算整个可见区。返回 true 表示已成功局部更新。
   *
   * 条件收得很紧:无文档/视口变化、非拖选;新旧选区覆盖的行都是非空白普通
   * 段落 / 列表 / 标题 / 引用 / 普通围栏代码行(跨行选区最多覆盖 12 行,
   * 且不能跨围栏代码块);选区碰到的节点都是允许局部重算的节点(行内代码 /
   * 强调 / 行内公式 / 转义 / URL / 任务标记等);不涉及链接、行内块公式、
   * 图片、HTML、表格、公式块、Mermaid/标签组代码块。任意旧装饰跨出受影响行、
   * 或新生成的装饰跨行时放弃并回落完整重建。
   */
  private tryPartialSelectionRebuild(update: ViewUpdate): boolean {
    if (update.docChanged || update.viewportChanged || this.pendingRetry) return false
    if (!update.selectionSet || this.composing || this.view.composing) return false
    if (this.conflictBlocks.length > 0 || this.persistedEmpty === null) return false
    const before = update.startState.selection
    const after = update.state.selection
    if (before.ranges.length !== 1 || after.ranges.length !== 1) return false
    const oldRange = before.main
    const newRange = after.main
    if (
      oldRange.from === newRange.from &&
      oldRange.to === newRange.to &&
      oldRange.anchor === newRange.anchor &&
      oldRange.head === newRange.head
    ) {
      return false
    }
    const startDoc = update.startState.doc
    const endDoc = update.state.doc
    const oldFirstLine = startDoc.lineAt(oldRange.from).number
    const oldLastLine = startDoc.lineAt(oldRange.to).number
    const newFirstLine = endDoc.lineAt(newRange.from).number
    const newLastLine = endDoc.lineAt(newRange.to).number
    if (oldLastLine - oldFirstLine > 12 || newLastLine - newFirstLine > 12) return false
    const partialAllowed = new Set([
      'InlineCode',
      'Emphasis',
      'StrongEmphasis',
      'Strikethrough',
      'InlineMath',
      'Escape',
      'URL',
      'TaskMarker',
      'ATXHeading1',
      'ATXHeading2',
      'ATXHeading3',
      'ATXHeading4',
      'ATXHeading5',
      'ATXHeading6',
      'HeaderMark',
      'Blockquote',
      'QuoteMark',
      'FencedCode',
      'Link',
      'Image',
      'HTMLTag'
    ])
    const plainFence = (state: EditorState, node: SyntaxNode): boolean => {
      if (codeGroupAt(state.doc, node, getPendingFence(state)) !== null) return false
      const info = node.getChild('CodeInfo')
      if (!info) return true
      const lang = state.doc
        .sliceString(info.from, info.to)
        .trim()
        .split(/\s+/)[0]
        ?.toLowerCase()
      return lang !== 'mermaid'
    }
    const validateRange = (state: EditorState, from: number, to: number): boolean => {
      if (getPendingFence(state) !== null) return false
      const first = state.doc.lineAt(from).number
      const last = state.doc.lineAt(to).number
      if (last - first > 12) return false
      const multiLine = first !== last
      const tree = syntaxTree(state)
      for (let n = first; n <= last; n++) {
        const line = state.doc.line(n)
        if (!/\S/.test(line.text)) return false
        if (!syntaxTreeAvailable(state, line.to)) return false
        const top = this.topBlockNameAt(state, line.from)
        if (
          top !== 'Paragraph' &&
          top !== 'BulletList' &&
          top !== 'OrderedList' &&
          top !== 'Blockquote' &&
          top !== 'FencedCode' &&
          !(top && top.startsWith('ATXHeading'))
        ) {
          return false
        }
        if (top === 'FencedCode' && multiLine) return false
        let bad = false
        tree.iterate({
          from: line.from,
          to: line.to,
          enter: node => {
            if (
              WysiwygPlugin.SELECTION_SENSITIVE.has(node.name) &&
              from <= node.to &&
              to >= node.from
            ) {
              const spansLines =
                state.doc.lineAt(node.from).number !== state.doc.lineAt(node.to).number
              if (
                (spansLines && node.name !== 'Blockquote' && node.name !== 'FencedCode') ||
                !partialAllowed.has(node.name) ||
                (node.name === 'FencedCode' &&
                  (multiLine || !plainFence(state, node.node)))
              ) {
                bad = true
                return false
              }
            }
            return undefined
          }
        })
        if (bad) return false
      }
      return true
    }
    if (!validateRange(update.startState, oldRange.from, oldRange.to)) return false
    if (!validateRange(update.state, newRange.from, newRange.to)) return false
    const state = update.state
    if (selectionInMath(state, this.pinRendered) !== this.mathSource) return false
    const affected = new Map<number, Line>()
    for (let n = oldFirstLine; n <= oldLastLine; n++) {
      const line = state.doc.line(n)
      affected.set(line.from, line)
    }
    for (let n = newFirstLine; n <= newLastLine; n++) {
      const line = state.doc.line(n)
      affected.set(line.from, line)
    }
    if (affected.size > 24) return false
    for (const line of affected.values()) {
      if (!syntaxTreeAvailable(state, line.to)) return false
    }
    const tree = syntaxTree(state)
    const doc = state.doc
    // 与 rebuild 相同的空段落集合(只用于块配对判断;受影响行本身非空)
    const emptyParagraphs = new Set(getEmptyParagraphs(state))
    for (const pos of this.persistedEmpty) {
      if (pos > doc.length) continue
      const line = doc.lineAt(pos)
      if (line.from === pos && !/\S/.test(line.text)) emptyParagraphs.add(pos)
    }
    for (const pos of [...emptyParagraphs]) {
      if (insideCodeLikeBlockAt(tree, pos)) emptyParagraphs.delete(pos)
    }
    const conflicts = this.conflictsFor(doc)
    const inConflict = (from: number, to: number): boolean =>
      conflicts.some(block => from <= block.to && to >= block.from)
    const docDir = getDocDir()
    const newDecos: Range<Decoration>[] = []
    const newAtomic: Range<Decoration>[] = []
    const newLinks: LinkInfo[] = []
    for (const line of affected.values()) {
      const lineDecos: Range<Decoration>[] = []
      const lineAtomic: Range<Decoration>[] = []
      const lineLinks: LinkInfo[] = []
      const ctx: RuleContext = {
        sel: state.selection,
        doc,
        docDir,
        visibleFrom: line.from,
        visibleTo: line.to,
        pendingFence: getPendingFence(state),
        codeTabs: state.field(codeTabsField, false) ?? [],
        emptyParagraphs,
        pinRendered: this.pinRendered,
        decos: lineDecos,
        atomic: lineAtomic,
        links: lineLinks,
        decorated: new Set(),
        blockAt: pos => {
          const safe = Math.min(Math.max(pos, 0), tree.length)
          return topBlockAt(tree, doc, safe)?.name ?? null
        },
        blockKindAt: pos => {
          const safe = Math.min(Math.max(pos, 0), tree.length)
          const node = topBlockAt(tree, doc, safe)
          return node ? blockKindOf(ctx, node) : null
        },
        mathStartAt: from => {
          const { starts, complete } = mathNumbering(state)
          if (!complete) this.scheduleRetry()
          return starts.get(from) ?? 1
        }
      }
      tree.iterate({
        from: line.from,
        to: line.to,
        enter: node => {
          if (node.name !== 'Document' && inConflict(node.from, node.to)) return false
          return applyRule(node, ctx)
        }
      })
      addSymbolAutospace(state, ctx, line.from, line.to, inConflict)
      // 只保留完全落在当前行的生成结果:规则对跨行父节点(段落 / 列表)也可能
      // 产出别的行的装饰,那一行若是受影响行会由它自己的上下文生成;若不受影响
      // 旧装饰原样保留。与当前行相交却跨出当前行说明存在多行装饰,放弃局部替换。
      const keep = (range: Range<Decoration>): boolean => {
        if (range.from >= line.from && range.to <= line.to) return true
        if (range.from <= line.to && range.to >= line.from) throw new Error('partial-cross')
        return false
      }
      try {
        for (const range of lineDecos) if (keep(range)) newDecos.push(range)
        for (const range of lineAtomic) if (keep(range)) newAtomic.push(range)
      } catch {
        return false
      }
      for (const link of lineLinks) {
        if (link.from <= line.to && link.to >= line.from) {
          if (link.from < line.from || link.to > line.to) return false
          newLinks.push(link)
        }
      }
    }
    // 旧装饰:受影响行内(且完全落在行内)的丢弃,由新结果替换;跨行则放弃
    const oldDecos: Range<Decoration>[] = []
    for (let iter = this.decorations.iter(); iter.value; iter.next()) {
      const range: Range<Decoration> = { from: iter.from, to: iter.to, value: iter.value }
      let okToKeep = true
      for (const l of affected.values()) {
        if (range.from <= l.to && range.to >= l.from) {
          if (range.from >= l.from && range.to <= l.to) {
            okToKeep = false
          } else {
            return false
          }
          break
        }
      }
      if (okToKeep) oldDecos.push(range)
    }
    const oldAtomic: Range<Decoration>[] = []
    for (let iter = this.atomicSet.iter(); iter.value; iter.next()) {
      const range: Range<Decoration> = { from: iter.from, to: iter.to, value: iter.value }
      let okToKeep = true
      for (const l of affected.values()) {
        if (range.from <= l.to && range.to >= l.from) {
          if (range.from >= l.from && range.to <= l.to) {
            okToKeep = false
          } else {
            return false
          }
          break
        }
      }
      if (okToKeep) oldAtomic.push(range)
    }
    const oldLinks: LinkInfo[] = []
    for (const link of this.links) {
      let okToKeep = true
      for (const l of affected.values()) {
        if (link.from <= l.to && link.to >= l.from) {
          if (link.from >= l.from && link.to <= l.to) {
            okToKeep = false
          } else {
            return false
          }
          break
        }
      }
      if (okToKeep) oldLinks.push(link)
    }
    this.decorations = Decoration.set([...oldDecos, ...newDecos], true)
    this.atomicSet = Decoration.set([...oldAtomic, ...newAtomic], true)
    this.links = [...oldLinks, ...newLinks]
    for (const range of newDecos) {
      const widget = range.value.spec.widget
      if (widget instanceof TableWidget) {
        this.hasPositionedWidget = true
        this.hasTableWidget = true
      } else if (widget instanceof CheckboxWidget) {
        this.hasPositionedWidget = true
      }
    }
    return true
  }

  /**
   * 这次更新是否只是空光标在无标记的普通文本行之间/之内移动。
   * 是的话装饰无需重建(各种显隐规则都不会变化)。
   */
  private isPlainCursorMove(update: ViewUpdate): boolean {
    if (update.docChanged || update.viewportChanged || this.pendingRetry) return false
    if (!update.selectionSet || this.composing || this.view.composing) return false
    const before = update.startState.selection
    const after = update.state.selection
    if (before.ranges.length !== 1 || after.ranges.length !== 1) return false
    if (!before.main.empty || !after.main.empty) return false
    if (before.main.head === after.main.head) return false
    const oldKey = this.touchedSensitiveKey(update.startState, before.main.head)
    if (oldKey === null) return false
    const newKey = this.touchedSensitiveKey(update.state, after.main.head)
    return newKey !== null && oldKey === newKey
  }

  update(update: ViewUpdate): void {
    /*
     * 空段落还原记录跟着**所有**文档变更平移,包括输入法组合期间。
     *
     * 组合中的变更走下面 remap 的早退分支,不会进入后面的正常重建流程;
     * 若只在正常路径里映射,组合上屏插进来的字会让光标后面的空段落位置留在
     * 旧偏移,compositionend 后重建时 pos 对不上行首,后面的空行整片变回
     * 零高结构空行 —— 表现就是打字时空行凭空消失。
     */
    if (update.docChanged && this.persistedEmpty !== null) {
      this.persistedEmpty = this.persistedEmpty.map(pos => update.changes.mapPos(pos, -1))
    }
    // 公式块之外发生编辑时,全文编号表只需按变更平移;省掉重建时的全树扫描
    if (update.docChanged) mapMathNumberingCache(update.changes, update.state.doc)
    /*
     * 记录本次可见范围包含哪些行。docChanged 时 CM 的 viewportChanged 几乎总为真
     * (视口末尾在改动之后的偏移会 +1),不能拿它判断「视口变了」;真正要关心的是
     * 可见的行集合有没有换(滚动/尺寸变化)。行号没变说明只是偏移平移,已有装饰按
     * changes 映射就够。
     */
    const visibleLines = (() => {
      const ranges = this.view.visibleRanges
      const doc = update.state.doc
      return ranges
        .map(r => `${doc.lineAt(r.from).number}-${doc.lineAt(r.to).number}`)
        .join(',')
    })()
    const sameVisibleLines = visibleLines !== '' && visibleLines === this.lastVisibleLines
    this.lastVisibleLines = visibleLines
    // IME 组合期间不重建装饰(重建会打断中文输入),但必须把已有装饰按本次变更平移:
    // CM6 在组合中就会把上屏文字作为变更派发(userEvent input.type.compose),
    // 装饰原地不动就会与文档错位——表现为标记/widget 乱串、内容出现在错误位置,
    // 严重时平移后的 replace 恰好跨行,还会触发 CM 的
    // "Decorations that replace line breaks may not be specified via plugins" 断言,
    // 把视图内部 DOM 结构搞坏。compositionend 后的下一次 update 再整体重建。
    //
    // 用自己维护的 this.composing 而不是只看 view.composing:compositionstart 到
    // 第一笔预编辑文字合进文档之间,CM 的 composing 还是 0(见 observers.compositionstart),
    // 这段时间里任何一次选区 update 都不该重建 —— 重建会打断正在进行的组合。
    if (this.composing || this.view.composing) {
      /*
       * 组合中收到一笔**不是输入法产生**的文档变更(Agent / 扩展整篇替换、
       * 后台标签同步):这类变更会把 contenteditable 里的内容整体换掉,
       * 浏览器往往就此不再补发 compositionend。继续按"组合中"处理的话,
       * composing 永远为真,之后每次都只 remap、不重建,装饰便永久冻在
       * 替换前那一刻 —— 表现就是新内容全是 Markdown 源码,只有替换前
       * 渲染过的那部分还带着样式。
       *
       * 输入法自己派发的变更带 .compose 标记(见 CM 的 applyDefaultInsert),
       * 用它区分;其余变更说明组合其实已经结束,先把状态收尾再照常重建。
       */
      if (update.docChanged && !isCompositionChange(update)) {
        this.endComposition()
      } else {
        if (update.docChanged) this.remap(update.changes)
        return
      }
    }
    const pinBefore = this.pinRendered
    this.trackPointerSelection(update)
    // 拖选途中只保证公式块原子化;完整的空白/隐藏行吸附留到松手后,
    // 否则会和鼠标方向打架(从下往上选块会被不断拉回)。
    if (update.selectionSet && !update.docChanged) {
      // 只处理真正的键盘导航;焦点变化 / 程序化选区不能抢走用户刚落下的光标
      const keyboardSelect = update.transactions.some(
        tr => tr.isUserEvent('select') && !tr.isUserEvent('select.pointer')
      )
      const nextSel = update.state.selection
      if (
        keyboardSelect &&
        nextSel.ranges.length === 1 &&
        isBlankLine(update.state.doc.lineAt(nextSel.main.head).text)
      ) {
        // 空光标落在非空行的键盘导航不需要排微任务(原逻辑会立刻早退)
        this.scheduleCaretNormalize(update.startState.selection.main.head)
      }
      // 快照吸附只对单区间非空选区有意义;空光标 / 多选区直接跳过
      if (nextSel.ranges.length === 1 && !nextSel.main.empty) {
        if (this.pointerDown) this.scheduleBlockSnap()
        else this.scheduleSnap()
      }
    }
    const skipRebuild = pinBefore === this.pinRendered && this.isPlainCursorMove(update)
    if (update.docChanged || update.viewportChanged || update.selectionSet || this.pendingRetry) {
      const forcedRetry = this.pendingRetry
      this.pendingRetry = false
      if (skipRebuild) {
        // 只是在普通正文行之间移动光标:显隐 / 间距 / 选区相关装饰都不会变,
        // 保留上一份 DecorationSet 即可。光标护栏仍要跑(方向键跨表格等)。
        const gapNav = update.transactions.some(
          tr => tr.isUserEvent('select') && !tr.isUserEvent('select.pointer')
        )
        this.scheduleCaretGuard(update.startState.selection.main.head, gapNav, null)
        return
      }
      if (
        !forcedRetry &&
        update.selectionSet &&
        !update.docChanged &&
        !update.viewportChanged &&
        this.pointerDown
      ) {
        // 按住左键拖选:合并到下一帧再重建装饰,选区几何仍由 CM 立即更新
        this.schedulePointerRebuild()
        return
      }
      if (this.tryPartialSelectionRebuild(update)) {
        const gapNav = update.transactions.some(
          tr => tr.isUserEvent('select') && !tr.isUserEvent('select.pointer')
        )
        this.scheduleCaretGuard(update.startState.selection.main.head, gapNav, null)
        return
      }
      if (this.canRemapPlainEdit(update, sameVisibleLines)) {
        const codeCopies = this.plainEditInCode ? this.refreshedCodeCopies(update) : null
        if (!this.plainEditInCode || codeCopies) {
          const widgets = this.positionedWidgets()
          if (this.canShiftPositionedWidgets(widgets)) {
            // 普通正文 / 代码块正文里打一个字母 / 汉字 / 空格:装饰只有位置平移,按变更映射即可
            this.shiftPositionedWidgets(widgets, update.changes)
            this.remap(update.changes, !this.plainEditNeedsSymbols, codeCopies)
            const gapNav = update.transactions.some(
              tr => tr.isUserEvent('select') && !tr.isUserEvent('select.pointer')
            )
            this.scheduleCaretGuard(update.startState.selection.main.head, gapNav, null)
            this.scheduleAutoTitle(update)
            return
          }
        }
      }
      // 把"移动之前"的光标位置交给护栏:从表格上面往下走、从下面往上走
      // 都会落在隐藏源码/结构空行的边界上,护栏得知道该把光标送到表格的哪一侧。
      // 块间距空行只对**键盘方向键**做跨越;回车/输入产生的空白行要留给用户继续输入。
      const gapNav = update.transactions.some(
        tr => tr.isUserEvent('select') && !tr.isUserEvent('select.pointer')
      )
      // 方向键落点是不是间距行,必须在 rebuild 之前判断(见 gapLineLanding)
      const gapLine = gapNav && !update.docChanged ? this.gapLineLanding(update.state) : null
      // 公式切态会让整块高度骤变(渲染块 ↔ 多行源码)。锚点必须在 rebuild
      // 之前取:那一刻 DOM 还是切态前的样子,量到的 screen top 才是用户
      // 切换前看到的画面。
      const nextMathSource = selectionInMath(update.state, this.pinRendered)
      const mathToggled = nextMathSource !== this.mathSource
      // 文档同时变了的时候不能拿新位置去量旧 DOM(行号已经对不上);
      // 这时光标就在用户正在输入的地方,交给 CM 自己维持可见即可。
      const mathAnchor =
        mathToggled && !update.docChanged
          ? this.captureMathScrollAnchor(nextMathSource, this.pointerSelection)
          : null
      this.rebuild()
      if (mathToggled) {
        this.mathSource = nextMathSource
        this.mathScrollAnchor = mathAnchor
        // 公式块高度从「整块 widget」变成多行源码,先让 CM 立刻重测一次行高,
        // 再排一帧强制重绘(见 scheduleMathRepaint)。
        this.remeasureContent()
        this.scheduleMathRepaint()
      }
      this.scheduleCaretGuard(update.startState.selection.main.head, gapNav, gapLine)
      if (update.docChanged) this.scheduleAutoTitle(update)
    }
  }

  /**
   * 公式切态前,记下「应当钉住」的那一行在屏幕上的位置。
   *
   * - 鼠标点进源码态:钉**公式块首行**。点 widget 时光标映射到块内哪一行
   *   并不直观(可能是块尾),按光标钉会把整块长源码甩到视口外 —— 钉块首行,
   *   点击的公式才留在原地。
   * - 键盘移进源码态:钉**光标行**,让光标继续停在原来的屏幕位置。
   * - 回到渲染态:钉**光标行**(用户刚点的那一行)。长源码折叠后,它下面的
   *   内容会整体上移;钉住它,用户眼前的落点不动。
   *
   * 锚点行不在视口里时返回 null:程序化换文档、很远的选区变化不该动滚动条。
   */
  private captureMathScrollAnchor(
    enteringSource: boolean,
    pinBlockStart: boolean
  ): MathScrollAnchor | null {
    const view = this.view
    const head = view.state.selection.main.head
    const pos =
      enteringSource && pinBlockStart ? (mathBlockAt(view.state, head)?.from ?? head) : head
    const line = domLineAt(view, pos)
    if (!line) return null
    const rect = line.getBoundingClientRect()
    const box = view.scrollDOM.getBoundingClientRect()
    if (rect.bottom < box.top || rect.top > box.bottom) return null
    return { pos, top: rect.top }
  }

  /**
   * 把锚点行挪回切态前的屏幕位置。
   *
   * 直接改 scrollTop 的差值,而不是恢复一个绝对滚动值:块长高/变矮后,
   * 绝对滚动值对应的内容已经换了,只有「这一行还在原来的 y」才是用户要的。
   */
  private restoreMathScrollAnchor(anchor: MathScrollAnchor): boolean {
    const line = domLineAt(this.view, anchor.pos)
    if (!line) return false
    const drift = line.getBoundingClientRect().top - anchor.top
    if (Math.abs(drift) < 1) return false
    this.view.scrollDOM.scrollTop += drift
    return true
  }

  /** 让 CodeMirror 丢掉行高缓存、重新量一遍内容(公式态切换后整块高度会骤变) */
  private remeasureContent(): void {
    const view = this.view
    const viewState = (view as unknown as { viewState?: { mustMeasureContent?: boolean } })
      .viewState
    if (viewState) viewState.mustMeasureContent = true
    view.requestMeasure()
  }

  /**
   * 公式在渲染块和源码态之间切换时整块高度会骤变。
   *
   * 这里**不整份 setState**。整份重建会把可见区域里的表格 / 公式 / 图片
   * 全部重排重绘一遍,长文档上肉眼就是「内容闪一下」;浮动预览也被拆掉重建,
   * 又闪一次。旧公式 widget 的子树在 MathWidget.destroy 里已清空,残余的
   * 合成层用「滚动容器换一次合成层」清掉(下一帧还原),不动布局。
   */
  private scheduleMathRepaint(): void {
    if (this.mathRepaintScheduled) return
    this.mathRepaintScheduled = true
    requestAnimationFrame(() => {
      this.mathRepaintScheduled = false
      const view = this.view
      if (!view.dom.isConnected) return
      this.remeasureContent()
      const scroller = view.scrollDOM
      const scrollTop = scroller.scrollTop
      const scrollLeft = scroller.scrollLeft
      const focused = view.hasFocus
      const anchor = this.mathScrollAnchor
      this.mathScrollAnchor = null
      // focus() 可能把光标滚进视口(长公式的光标可能落在块尾)
      if (focused) view.focus()
      // 让这一层重建一次,把旧公式块可能残留的绘制层丢掉
      scroller.style.transform = 'translateZ(0)'
      /*
       * 滚动锚点分几帧校正:CM 重测行高时会按它自己的视口锚定微调 scrollTop,
       * 一帧可能还没稳定。每帧量一次,没偏差就停,最多试 3 帧。
       */
      const settle = (tries: number): void => {
        requestAnimationFrame(() => {
          if (!view.dom.isConnected) return
          scroller.style.transform = ''
          if (anchor) {
            const adjusted = this.restoreMathScrollAnchor(anchor)
            if (adjusted && tries > 1) settle(tries - 1)
          } else {
            scroller.scrollTop = scrollTop
            scroller.scrollLeft = scrollLeft
          }
        })
      }
      settle(3)
    })
  }

  /**
   * 未命名的代码块自动补 `title="未命名代码块N"`(见 codeTabs.ts 的
   * autoTitleChanges)。名字写进源码,标签只是跟着源码显示。
   *
   * 只有**改动本身落在光标所在的标签组里**才补:光标停在组里(刚打开文件时
   * 会停在组头围栏行上)并不代表用户在编辑这一组,点文末新起段落之类的改动
   * 也发生在组外,不该顺带改源码。
   *
   * update 里不能直接 dispatch,推到微任务;addToHistory:false —— 这是渲染层
   * 补的标注,不该在撤销栈里单独占一步(否则撤销它又会被立刻补回来)。
   */
  private scheduleAutoTitle(update: ViewUpdate): void {
    const group = caretGroupRange(update.state)
    if (!group) return
    let edited = false
    update.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
      // 新文档坐标;纯插入时 fromB === toB,端点贴着组尾(文末补空行)不算组内
      if (fromB < group.to && toB > group.from) edited = true
    })
    if (!edited) return
    this.autoTitleWanted = true
    if (this.autoTitleScheduled) return
    this.autoTitleScheduled = true
    queueMicrotask(() => {
      this.autoTitleScheduled = false
      const wanted = this.autoTitleWanted
      this.autoTitleWanted = false
      // 组合期间不插字,免得打断输入法;组合结束后还有一次 docChanged
      if (!wanted || this.composing || this.view.composing) return
      try {
        const changes = autoTitleChanges(this.view.state)
        if (changes.length === 0) return
        this.view.dispatch({
          changes,
          annotations: Transaction.addToHistory.of(false)
        })
      } catch {
        /* 视图已销毁 */
      }
    })
  }

  /**
   * 方向键的落点是不是一条被收紧的间距行(行首位置)。
   *
   * 要在 rebuild **之前**调用:光标落上去以后,collapseBlankRuns 会因为
   * caretOnGapLine 跳过这一行,原来挂着的 gap 类当场就被摘掉了,重建后再看
   * 根本认不出来。用移动前的装饰来判断,才能把「价格行」和文件末尾那种
   * 普通空行(可以正常停)区分开。
   */
  private gapLineLanding(state: EditorState): number | null {
    const sel = state.selection
    if (sel.ranges.length !== 1 || !sel.main.empty) return null
    const line = state.doc.lineAt(sel.main.head)
    if (!isBlankLine(line.text)) return null
    const classes = lineClasses(this, line)
    return classes.includes('cm-md-structural-blank') ? line.from : null
  }

  /**
   * 键盘一有动作,就把指针落在结构空行上的那道「不撑开」撤掉。
   *
   * 鼠标点进表格上下的结构空行时不撑开行(见 rebuild 的 pointerSelection
   * 判断),屏幕上不多出一行。但只要用户开始按键(打字、回车、方向键),这条
   * 空行就该按正文段落展开:打字时光标要看得见,输入法组合的预编辑文字也
   * 得落在正常行高的行里,不能缩在零高的结构行里等上屏。
   *
   * 同步派发一次空事务(带 pendingRetry)让装饰按新状态立刻重建;选区和文档
   * 都不变,只是这一行的行盒从 0 恢复成正文行。
   */
  revealGapCaretOnKey(): void {
    if (!this.pointerSelection) return
    const sel = this.view.state.selection.main
    if (!sel.empty) return
    const line = this.view.state.doc.lineAt(sel.head)
    if (/\S/.test(line.text)) return
    this.pointerSelection = false
    this.pendingRetry = true
    try {
      this.view.dispatch({ selection: { anchor: sel.head }, userEvent: 'select' })
    } catch {
      /* 视图已销毁 */
    }
  }

  onCompositionStart(): void {
    this.composing = true
  }

  onCompositionEnd(): void {
    this.composing = false
    /*
     * 组合结束本身不产生事务:上屏文字如果在组合态里已经 remap 过,之后就可能
     * 再没有任何 update —— 装饰(表格 / 公式 widget)会停在旧模型上,表现为
     * 「源码里有字,页面不显示」。
     *
     * 补一次空事务,让 update() 走完整重建。放到下一个任务:先让 CodeMirror
     * 把 compositionend 之后的上屏 / 选区收尾做完,再按最终文档重画。
     */
    window.setTimeout(() => {
      this.pendingRetry = true
      try {
        this.view.dispatch({})
      } catch {
        /* 视图已销毁 */
      }
    }, 0)
  }

  /**
   * 组合被浏览器中途掐断(compositionend 丢失),并且它已经把上屏文字当普通
   * 输入提交过一次:收掉组合态,并补一次重建让装饰回到新文档上。
   * 文档里已经有预编辑文字,这次被拦下的插入不会丢内容(见 dropBrokenCompositionCommit)。
   */
  finishBrokenComposition(): void {
    clearImeComposition()
    this.endComposition()
    this.pendingRetry = true
    try {
      this.view.dispatch({})
    } catch {
      /* 视图已销毁 */
    }
  }

  /** 编辑器失焦:组合不可能还活着,把可能丢失的 compositionend 补上 */
  onEditorBlur(): void {
    if (!this.composing && !this.view.composing) return
    this.endComposition()
    // 失焦本身不产生事务,不主动补一次重建就得等下一次输入才恢复样式
    this.pendingRetry = true
    try {
      this.view.dispatch({})
    } catch {
      /* 视图已销毁 */
    }
  }

  /**
   * 结束组合态。除了自己的标记,还要把 CM 的 inputState.composing 复位:
   * compositionend 丢失时它会一直停在 >= 0,`view.composing` 也就永远为真,
   * 光清自己的标记挡不住守卫。这个字段在 CM 的类型声明里是 @internal,
   * 但它就是"组合是否结束"的唯一来源;调用时机都限定在组合必然已经结束的时候
   * (失焦、或收到非输入法产生的变更),与 math.ts 用 Line.depth 的取舍相同。
   */
  private endComposition(): void {
    this.composing = false
    const input = (this.view as unknown as { inputState?: { composing?: number } }).inputState
    if (input && typeof input.composing === 'number') input.composing = -1
  }

  /**
   * 微任务时机纠正"光标落在渲染表格隐藏源码里"的状态。
   * 必须排在 rebuild 之后 —— 新建表格的 autoFocus 也是微任务，先让它把焦点
   * 放进单元格；这里再检查时选区通常已经被挪到表格外，不会抢走插入后的焦点。
   */
  private scheduleCaretGuard(fromHead?: number, gapNav = false, gapLine: number | null = null): void {
    // 没有表格、也不是方向键跨块间距的移动:微任务里两项检查都不会有动作
    if (!gapNav && !this.hasTableWidget) return
    // 一个微任务里可能连着跑好几轮 update;记住**最早**那个起点,
    // 它才是这次光标移动真正的来处
    if (fromHead !== undefined && this.guardFromHead === null) this.guardFromHead = fromHead
    if (gapNav) this.guardGapNav = true
    if (gapLine !== null && this.guardGapLine === null) this.guardGapLine = gapLine
    if (this.guardScheduled) return
    this.guardScheduled = true
    queueMicrotask(() => {
      this.guardScheduled = false
      const from = this.guardFromHead ?? undefined
      const gapNav = this.guardGapNav
      const gapLine = this.guardGapLine
      this.guardFromHead = null
      this.guardGapNav = false
      this.guardGapLine = null
      try {
        keepCaretOutOfTables(this.view, from)
        if (gapNav) this.keepCaretOutOfBlockGaps(from, gapLine)
      } catch {
        /* 视图已销毁 */
      }
    })
  }

  /**
   * 方向键落在结构空行上时,沿移动方向跳过它。
   *
   * 这类空行是排版用的结构行(段间距、文末空行等),本身不该成为编辑落点。
   * 鼠标点击已经由 gapLineClickAnchor 处理;键盘上下键落在上面时
   * `caretOnGapLine` 会把空行撑成一整行 —— 一段空白里凭空多出一条「段内
   * 换行」。这里在选区落定的微任务里把它跨过去:
   *   - 方向上的第一个空段落(回车创建)或正文行才是落点;
   *   - 方向上什么都没有(文末只剩空行)就留在原地。
   *
   * 只在相邻行的移动时处理(Ctrl+End 这类直接跳到文末的命令保持原样)。
   * 代码 / 表格 / 公式里的空行是块内容,不跨。
   */
  private keepCaretOutOfBlockGaps(fromHead?: number, gapLine: number | null = null): void {
    const view = this.view
    const state = view.state
    if (!state.selection.main.empty) return
    const head = state.selection.main.head
    const doc = state.doc
    const line = doc.lineAt(head)
    if (!isBlankLine(line.text)) return
    // 只有「移动前就是被收紧的间距行」才跨;文件末尾那种普通空行可以正常停
    if (gapLine === null || line.from !== gapLine) return
    // 回车创建的空段落是真正的落点
    const kept = new Set(getEmptyParagraphs(state))
    if (kept.has(line.from)) return
    // 只处理方向键的相邻移动;程序化选区 / Ctrl+End 等保持原落点
    if (fromHead === undefined) return
    const origin = doc.lineAt(fromHead)
    if (Math.abs(origin.number - line.number) !== 1) return
    const dir: 1 | -1 = head > fromHead ? 1 : -1
    let target: Line | null = null
    for (let n = line.number + dir; n >= 1 && n <= doc.lines; n += dir) {
      const candidate = doc.line(n)
      // 空段落按正文落点对待:跨过间距行后应当停在它上面
      if (kept.has(candidate.from)) {
        target = candidate
        break
      }
      if (isBlankLine(candidate.text) || lineReplaced(this, candidate)) continue
      target = candidate
      break
    }
    // 方向上没有可停的正文/空段落:留在原地,别把这条结构空行撑成整行
    if (!target) {
      if (head !== fromHead) view.dispatch({ selection: { anchor: fromHead } })
      return
    }
    // 向上跨过段间距:用户是在「回到上一段」,落到目标行行尾,而不是保持
    // 同一列、停在上一行的第一个字前面。段内上下移动不经过这里,仍按列对齐。
    const column = Math.max(0, fromHead - origin.from)
    const atEnd = dir === -1
    const anchor = atEnd ? target.to : target.from + Math.min(column, target.length)
    view.dispatch({ selection: { anchor } })
  }

  /**
   * 组合期间/普通输入快速路径的装饰平移。
   *
   * plainEdit=true 时调用方已保证改动附近没有符号边界(不会新增/删除符号留白
   * 或隔离点),跳过符号重算与去重过滤,只做位置映射。
   */
  private remap(
    changes: ChangeSet,
    plainEdit = false,
    replaceCodeCopies: Map<number, WidgetType> | null = null
  ): void {
    const state = this.view.state
    const doc = state.doc
    const decos: Range<Decoration>[] = []
    const atomic: Range<Decoration>[] = []
    /*
     * 本次变更影响到的字符范围(新文档坐标):变更区间左右各扩一个字符,
     * 用来重算符号留白。同一事务里相邻的变更合并成一段,避免重复挂装饰。
     */
    const rawRanges: { fromB: number; toB: number }[] = []
    const spans: { from: number; to: number }[] = []
    if (!plainEdit) {
      changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
        rawRanges.push({ fromB, toB })
      })
      for (const range of rawRanges) {
        const from = Math.max(0, range.fromB - 1)
        const to = Math.min(doc.length, range.toB + 1)
        const last = spans[spans.length - 1]
        if (last && from <= last.to) last.to = Math.max(last.to, to)
        else spans.push({ from, to })
      }
    }
    /**
     * 这个空隙标记的两侧字符对是否被本次变更波及。
     * 留白标记挂在符号那个字上:gap-left 来自它左边的一对,不变;gap-right
     * 来自它右边的一对。只删受影响的那一侧,另一侧原样保留。
     */
    const gapTouched = (cls: string, charPos: number): boolean => {
      if (cls === 'cm-md-symbol-gap-left') {
        return rawRanges.some(r => charPos >= r.fromB && charPos <= r.toB)
      }
      return rawRanges.some(r => charPos >= r.fromB - 1 && charPos <= r.toB - 1)
    }
    const stopTouched = (pos: number): boolean =>
      rawRanges.some(r => pos >= r.fromB && pos <= r.toB)
    const gapClassOf = (deco: Decoration): string | null => {
      const cls = deco.spec.class
      return cls === 'cm-md-symbol-gap-left' || cls === 'cm-md-symbol-gap-right' ? cls : null
    }
    const move = (set: DecorationSet, out: Range<Decoration>[], dropGaps: boolean): void => {
      for (const iter = set.iter(); iter.value; iter.next()) {
        /*
         * 行装饰(Decoration.line)是零长度点,只映射一次保持 from === to。
         *
         * 区间装饰按 CM 自己的边界语义映射:mark 两端不包含插入在边界上的字
         * (startSide 为正、endSide 为负)。过去两端都用 -1/+1,组合输入插在
         * `)` 后面时,补留白的 mark 会从 `)` 长成 `)阿`—— 空隙跑到 `阿` 右边,
         * 上屏重建后回到 `)` 与 `阿` 之间,预编辑的 `阿` 就向右跳了一格。
         */
        const isPoint = iter.from === iter.to
        const from = changes.mapPos(iter.from, iter.value.startSide)
        const to = isPoint ? from : changes.mapPos(iter.to, iter.value.endSide)
        if (from > to) continue
        const spec = iter.value.spec
        if (dropGaps) {
          const gapCls = gapClassOf(iter.value)
          if (to > from && gapCls && gapTouched(gapCls, from)) continue
          if (isPoint && spec.widget instanceof SymbolGapStopWidget && stopTouched(from)) {
            continue
          }
        }
        // replace 装饰(mark 以外的)不允许跨行,跨了就丢弃,避免触发 CM 断言
        const isReplace = spec.widget !== undefined || spec.class === undefined
        if (isReplace && doc.lineAt(from).to < to) continue
        let value = iter.value
        if (replaceCodeCopies && spec.widget instanceof CodeCopyWidget) {
          const next = replaceCodeCopies.get(iter.from)
          if (next) value = Decoration.widget({ widget: next, side: 1 })
        }
        out.push({ from, to, value })
      }
    }
    move(this.decorations, decos, true)
    move(this.atomicSet, atomic, false)
    /*
     * 组合中也要给新靠近的字符补符号留白:否则预编辑文字与上屏重建后的版式
     * 差一层 1/8em 空隙,确认候选时整段字会横向跳动。
     */
    if (spans.length > 0) {
      const conflicts = this.conflictsFor(doc)
      const inConflict = (from: number, to: number): boolean =>
        conflicts.some(block => from <= block.to && to >= block.from)
      const ctx = { doc, decos }
      for (const span of spans) addSymbolAutospace(state, ctx, span.from, span.to, inConflict)
    }
    let finalDecos = decos
    if (!plainEdit) {
      // 多处变更合并重算时可能碰到未受影响的边界,同一位置的空隙 / 隔离点只留一个
      const seen = new Set<string>()
      finalDecos = decos.filter(range => {
        const cls = gapClassOf(range.value)
        const widget = range.value.spec.widget
        const key = cls
          ? `gap:${cls}:${range.from}`
          : widget instanceof SymbolGapStopWidget
            ? `stop:${widget.side}:${range.from}`
            : null
        if (!key) return true
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
    }
    this.decorations = Decoration.set(finalDecos, true)
    this.atomicSet = Decoration.set(atomic, true)
    this.links = this.links
      .map(l => ({ ...l, from: changes.mapPos(l.from, -1), to: changes.mapPos(l.to, 1) }))
      .filter(l => l.from < l.to)
  }

  /** 冲突块只在文档对象变化时重扫;选区/滚动变化直接复用上一次的结果 */
  private conflictsFor(doc: Text): ConflictBlock[] {
    if (this.conflictDoc !== doc) {
      this.conflictDoc = doc
      this.conflictBlocks = findConflictBlocks(doc)
    }
    return this.conflictBlocks
  }

  /**
   * 全量重算可见区装饰。单一 ViewPlugin 方案:每次从事务后状态重建,
   * widget 位置天然正确,规避 undo/redo 与复杂 change 下的 RangeSet 映射问题。
   */
  private rebuild(): void {
    const view = this.view
    const state = view.state
    const decos: Range<Decoration>[] = []
    const atomic: Range<Decoration>[] = []
    const links: LinkInfo[] = []
    const docDir = getDocDir()
    const conflicts = this.conflictsFor(state.doc)
    if (appStore.activeConflicts !== conflicts.length) appStore.activeConflicts = conflicts.length
    let parsedAll = true

    // 冲突块里的内容按原样显示(两段分别着色),不再套用 Markdown 规则:
    // `=======` 很容易被当成 Setext 标题下划线,和冲突标记互相打架。
    const inConflict = (from: number, to: number): boolean =>
      conflicts.some(block => from <= block.to && to >= block.from)

    if (conflicts.length > 0) addConflictDecorations(decos, atomic, state.doc, conflicts)

    /*
     * 空文档的 visibleRanges 是空数组 —— 它不是"不需要渲染",而是压根没有
     * 可渲染区间。若因此跳过整个循环,那一行空格子既拿不到 trim 类,也拿不到
     * 其它行装饰;用户敲下第一个字后区间才出现,行盒从 (1+行间距) 缩到文字高,
     * 光标与整行往上跳一下。这里给空文档补一个 0..0 的区间。
     */
    const ranges =
      view.visibleRanges.length > 0 ? view.visibleRanges : [{ from: 0, to: 0 }]
    for (const { from, to } of ranges) {
      // 惰性行内解析:视口未解析完时先有界强解析,仍不可用则跳过并安排重试
      if (!syntaxTreeAvailable(state, to)) {
        ensureSyntaxTree(state, to, 50)
        if (!syntaxTreeAvailable(state, to)) {
          parsedAll = false
          this.scheduleRetry()
          continue
        }
      }
      // 字段里的记录(用户回车 / 删除造出来的空段落)与本次渲染的空段落分开:
      // 连排空行还原只避开**字段已知**的那些,光标行这种临时条目不算
      const recordedEmptyParagraphs = new Set(getEmptyParagraphs(state))
      const emptyParagraphs = new Set(recordedEmptyParagraphs)
      const tree = syntaxTree(state)
      /*
       * 光标停在一条空行上时,这条空行也要按正文段落撑开。
       *
       * 空行(不是回车建出的空段落)会被 collapseBlankRuns 折成
       * cm-md-structural-blank:零高度 + overflow:hidden。光标落在上面时
       * 行盒高度是 0 —— 光标不闪、行首「+」也被裁掉(空文档或多条空行点进去
       * 就是这种状态)。这里只把它加进**本次渲染**的空段落集合,不写进
       * emptyParagraphsField:方向键 / 点击的落点规则不受影响。
       *
       * 代码块 / 公式块里的空行除外:它们是块内容,已经有自己的代码行装饰。
       * 按空段落撑开会多出段落间距和边界裁切 —— 输入法上屏第一个字时行盒
       * 突然缩回代码行,字和光标一起往上跳。
       *
       * 鼠标点选落下的光标也不撑开(见 pointerSelection):点在表格上下的
       * 结构空行上只是想挪光标,一撑开屏幕上就凭空多出一行、行首还冒出
       * 「+」菜单。真正要输入时 keydown 会先清掉 pointerSelection 再重建
       * (见 revealGapCaretOnKey),那一笔输入仍落在同一行上。
       */
      const caretLine = state.doc.lineAt(state.selection.main.head)
      if (
        !this.pointerSelection &&
        !/\S/.test(caretLine.text) &&
        !insideCodeLikeBlockAt(tree, caretLine.from)
      ) {
        emptyParagraphs.add(caretLine.from)
      }
      /*
       * 文件里显式留下的空段落:重新打开文档后也要撑成整行。
       *
       * 「回车 = 新段」把一条空段落写成「分隔空行 + 空段落行 + 分隔空行」。
       * 编辑期间 emptyParagraphsField 记着它;重开文档后字段是空的、光标也
       * 不在行上,连排空行会被当结构空行折叠 —— 用户敲出来的空行看上去就
       * "消失"了(源码其实还在)。按「两个换行 = 一个空段落」认回来:
       * 文首从第一条空行开始配对(空段落 / 分隔 / 空段落…);正文之后第一条
       * 空行是上一段的终止分隔,从第二条开始配对。
       *
       * 只认载入时的那一份(第一次重建时算出来,之后跟着改动平移)。每次重建
       * 都重新扫描的话,编辑期间临时出现的连排空行(行首回车插进来的分隔空行)
       * 会被误认成存盘的空段落,结构空行突然撑成整行 —— 输入一个 `#` 就会让
       * 下面整片内容往下跳。
       */
      if (this.persistedEmpty === null) {
        this.persistedEmpty = persistedEmptyParagraphs(state, tree, recordedEmptyParagraphs).map(
          line => line.from
        )
      }
      for (const pos of this.persistedEmpty) {
        if (pos > state.doc.length) continue
        const line = state.doc.lineAt(pos)
        if (line.from !== pos || /\S/.test(line.text)) continue
        emptyParagraphs.add(pos)
      }
      /*
       * 字段 / 还原记录里落在代码块、缩进代码、公式块内的条目一律不画:
       * 那些空行是块内容(有代码行装饰)。画成空段落会多出段落间距和裁切,
       * 在代码块里按一次退格把行删空,光标和卡片高度都会跟着跳。
       */
      for (const pos of emptyParagraphs) {
        if (insideCodeLikeBlockAt(tree, pos)) emptyParagraphs.delete(pos)
      }
      const ctx: RuleContext = {
        sel: state.selection,
        doc: state.doc,
        docDir,
        visibleFrom: from,
        visibleTo: to,
        pendingFence: getPendingFence(state),
        codeTabs: state.field(codeTabsField, false) ?? [],
        emptyParagraphs,
        pinRendered: this.pinRendered,
        decos,
        atomic,
        links,
        decorated: new Set(),
        blockAt: pos => {
          const safe = Math.min(Math.max(pos, 0), tree.length)
          return topBlockAt(tree, state.doc, safe)?.name ?? null
        },
        blockKindAt: pos => {
          const safe = Math.min(Math.max(pos, 0), tree.length)
          const node = topBlockAt(tree, state.doc, safe)
          return node ? blockKindOf(ctx, node) : null
        },
        /*
         * 全文统一编号:按文档文本顺序算出每块公式的起始编号。只有真的渲染到
         * 公式块才会走到这里(mathNumbering 自己按 doc 身份缓存,选择/滚动
         * 事务不重复扫描)。语法树没覆盖全文时编号可能不全,借既有重试机制
         * 等解析追上——与视口解析未就绪时同一套办法。
         */
        mathStartAt: from => {
          const { starts, complete } = mathNumbering(state)
          if (!complete) this.scheduleRetry()
          return starts.get(from) ?? 1
        }
      }
      /*
       * 空段落行的行盒要与「敲进第一个字之后」完全一致,否则输入第一个字时
       * 整篇内容会跳一下。段落的行盒会按相邻块裁掉上 / 下侧半份行距
       * (见 rules.ts 的 styleParagraphTrim),这里按同样的邻居判断把裁切
       * 类挂上,空着的时候和变成段落以后高度相同。
       *
       * 邻居认的是「参与配对间距的顶层块」,不只是正文段落:下面那条空行
       * 敲成标题 / 代码时,空段落的这一侧同样要裁,否则行盒先长高半档,
       * 整行连同行首「+」会往下一跳。
       */
      const trimForEmpty = (line: Line): string => {
        const pairedBlockAt = (pos: number): boolean => {
          const node = topBlockAt(tree, state.doc, pos)
          return !!node && blockKindOf(ctx, node) !== null
        }
        let above = line.number - 1
        while (above >= 1 && !/\S/.test(state.doc.line(above).text)) above -= 1
        let below = line.number + 1
        while (below <= state.doc.lines && !/\S/.test(state.doc.line(below).text)) below += 1
        /*
         * 空段落以后会变成一条**普通段落**（styleParagraphTrim 对段落首末行
         * 总是裁边，与中间隔几条空行无关），所以按「最近的内容块」裁两侧。
         *
         * 例外:紧邻的那一行已经是正文且没有空行隔开时,敲进字会和它并成
         * 同一段 —— 这一侧就成了段中续行,不能裁。否则空着时多裁一侧,
         * 输入第一个字后行盒突然变高,整篇会跳一截。
         */
        const adjacentBody = (dir: 1 | -1): boolean => {
          const n = line.number + dir
          if (n < 1 || n > state.doc.lines) return false
          const target = state.doc.line(n)
          if (!/\S/.test(target.text)) return false
          /*
           * 文首行首回车拆出的空段落(src 是 `\nB`):和下面内容暂时紧贴,
           * 但往空段落里输入时 leadingBlankParagraphSeparator 会自动补分隔
           * 空行,之后它就是独立段落 —— 这里不能按「会并成同一段」跳过下侧裁切,
           * 否则空着与敲第一个字后的行盒高度差几像素,原段落会跟着跳一下。
           */
          if (line.number === 1 && !/\S/.test(line.text) && dir === 1) return false
          const kind = ctx.blockKindAt(target.from)
          // 引用里的 lazy continuation(行首没有 `>`)也按正文算
          return kind === 'body' || (kind === 'quote' && !/^[ \t]*>/.test(target.text))
        }
        const top =
          (above < 1 || pairedBlockAt(state.doc.line(above).from)) && !adjacentBody(-1)
        // 文末(new paragraph 后面什么都没有)也按正文裁下侧,与规则里一致:
        // 回车在文末起的新段,空着时和敲进字后行盒一样高。
        const bottom =
          (below > state.doc.lines || pairedBlockAt(state.doc.line(below).from)) &&
          !adjacentBody(1)
        return [top ? 'cm-md-para-trim-top' : '', bottom ? 'cm-md-para-trim-bottom' : '']
          .filter(Boolean)
          .join(' ')
      }
      // 空段落行挂一个标记类:它可能同时挨着一档段落间距,样式据此保住整行高。
      // 也方便验收直接看出「这一行被认作空段落」,而不是碰巧没被收紧。
      for (const pos of emptyParagraphs) {
        if (pos < from || pos > to) continue
        const line = state.doc.lineAt(pos)
        if (line.from === pos) {
          const trim = trimForEmpty(line)
          decos.push({
            from: pos,
            to: pos,
            value: lineDeco(trim ? `cm-md-empty-paragraph ${trim}` : 'cm-md-empty-paragraph')
          })
        }
      }
      /*
       * 空段落行的配对间距:按「上一个块 → 正文」挂类,行盒与敲进字以后一致。
       *
       * 空段落本身在语法树里不是块,所以要跳过它(以及其它空行)去找**真正**
       * 的内容块;但紧挨着的上一条如果是用户回车建出来的空段落,它就是正文
       * 段落:跳过它会让「空文档里按一次回车」的两条光标贴在一起,和第一行
       * 有字时的距离对不上。上方连空段落都没有时才是文首,不挂配对。
       */
      for (const pos of emptyParagraphs) {
        if (pos < from || pos > to) continue
        const line = state.doc.lineAt(pos)
        if (line.from !== pos) continue
        let n = line.number - 1
        let aboveIsEmpty = false
        while (n >= 1 && !/\S/.test(state.doc.line(n).text)) {
          const above = state.doc.line(n)
          if (emptyParagraphs.has(above.from)) {
            aboveIsEmpty = true
            break
          }
          n -= 1
        }
        if (aboveIsEmpty) {
          decos.push({
            from: pos,
            to: pos,
            value: lineDeco('cm-md-block-pair cm-md-body-body')
          })
          continue
        }
        if (n < 1) continue
        const node = topBlockAt(tree, state.doc, state.doc.line(n).from)
        if (!node) continue
        const kind = blockKindOf(ctx, node)
        if (!kind) continue
        decos.push({
          from: pos,
          to: pos,
          value: lineDeco(`cm-md-block-pair cm-md-${kind}-body`)
        })
      }
      syntaxTree(state).iterate({
        from,
        to,
        enter: node => {
          // 根节点必须继续下钻;其余与冲突块相交的节点整棵跳过
          if (node.name !== 'Document' && inConflict(node.from, node.to)) return false
          return applyRule(node, ctx)
        }
      })
      collapseBlankRuns(ctx, inConflict)
      addSymbolAutospace(state, ctx, from, to, inConflict)
    }

    // sort=true:自动排序 + RangeSet 校验(重叠的 replace 会在此抛错,便于开发期暴露)
    this.decorations = Decoration.set(decos, true)
    this.atomicSet = Decoration.set(atomic, true)
    this.links = links
    let positioned = false
    let hasTable = false
    for (const range of decos) {
      const widget = range.value.spec.widget
      if (widget instanceof TableWidget) {
        positioned = true
        hasTable = true
        break
      }
      if (widget instanceof CheckboxWidget) positioned = true
    }
    this.hasPositionedWidget = positioned
    this.hasTableWidget = hasTable

    if (parsedAll) this.retryCount = 0
  }

  /** 远距离滚动时行内解析可能未就绪,空事务触发下一轮重建 */
  private scheduleRetry(): void {
    if (this.retryScheduled || this.retryCount >= MAX_RETRY) return
    this.retryScheduled = true
    this.retryCount++
    setTimeout(() => {
      this.retryScheduled = false
      try {
        this.pendingRetry = true
        this.view.dispatch({})
      } catch {
        /* 视图已销毁 */
      }
    }, 120)
  }
}


/**
 * 点击落在独占一行的渲染图片的留白区域(图片卡片上方 / 下方的行盒空档,包括
 * 撑满正文宽度时被挤到下一行的尾随空格)时,光标该落到哪。
 *
 * 图片行本身的行盒比卡片高:卡片上下的 padding、以及图片后那个尾随空格换行
 * 后形成的空白行,点击都会被 CodeMirror 映射到图片语法边界(`from` 或
 * `to`)。选区一贴到图片节点就翻成源码态,图片高度瞬间塌掉;若这一次点击
 * 还没松手,鼠标松开时按原坐标重新映射就会落到下方很远的正文上,拖出一大段
 * 选区(用户实际看到的是源码从图片一路选到后面的标题 / 代码块)。
 *
 * 这类留白属于图片与相邻块之间的间隙:和点击块间距一致,上方留白落到上一段
 * 末尾,下方留白落到下一块开头。真正点在图片卡片上的点击会由 ImageWidget
 * 自己接住(进入源码态),不会走到这里。
 */
function renderedImageBlankAnchor(
  view: EditorView,
  pos: number,
  event: MouseEvent
): number | null {
  const line = view.state.doc.lineAt(pos)
  if (!isImageOnlyLineText(line.text)) return null
  const lineEl = domLineAt(view, line.from)
  if (!lineEl) return null
  const widget = lineEl.querySelector<HTMLElement>('.cm-md-image')
  if (!widget) return null
  const rect = widget.getBoundingClientRect()
  const below = event.clientY > rect.bottom
  const above = event.clientY < rect.top
  if (!below && !above) return null
  const plugin = view.plugin(wysiwygViewPlugin)
  const kept = new Set(getEmptyParagraphs(view.state))
  const doc = view.state.doc
  const find = (dir: 1 | -1): number | null => {
    for (let n = line.number + dir; n >= 1 && n <= doc.lines; n += dir) {
      const l = doc.line(n)
      if (kept.has(l.from)) return dir > 0 ? l.from : l.to
      if (isBlankLine(l.text)) continue
      if (plugin && lineReplaced(plugin, l)) continue
      return dir > 0 ? l.from : l.to
    }
    return null
  }
  return find(below ? 1 : -1) ?? find(below ? -1 : 1)
}

/**
 * 点击落点若在图片语法末尾之后的同行空白里,返回应该落到的位置(图片语法末尾)。
 *
 * 图片源码态时,末尾后面通常还留着一个插入图片时补的空格。点进这个空白会被
 * CodeMirror 映射到 `node.to + 1`,选区离开 Image 节点,图片立刻翻回渲染态,
 * 光标却还留在渲染出来的行尾(行首「+」也跟着冒出来)。
 * 这里把落点收回到右括号后面(路径末尾):既让用户点得到括号后面,又让选区
 * 仍然贴住 Image 节点,保持源码态、不翻回渲染。
 */
function imageTrailingTarget(view: EditorView, pos: number): number | null {
  const line = view.state.doc.lineAt(pos)
  let target: number | null = null
  syntaxTree(view.state).iterate({
    from: line.from,
    to: line.to,
    enter(node) {
      if (node.name !== 'Image') return
      if (node.from < line.from || node.to > line.to) return
      const sizeAttr = imageSizeAttr(view.state.doc, node.to)
      const end = sizeAttr ? sizeAttr.to : node.to
      // 正好贴在语法末尾上是右括号/属性块本身,交给 CodeMirror 正常放置光标或开始拖选。
      if (pos <= end) return
      if (/^\s*$/.test(view.state.doc.sliceString(end, line.to))) {
        target = end
        return false
      }
    }
  })
  return target
}

export const wysiwygViewPlugin = ViewPlugin.fromClass(WysiwygPlugin, {
  decorations: plugin => plugin.decorations,
  provide: plugin =>
    // atomicRanges:光标/点击在隐藏区间整体跳过,防止卡进不可见字符
    EditorView.atomicRanges.of((view: EditorView) => {
      const p = view.plugin(plugin)
      return p ? p.atomicSet : Decoration.none
    }),
  eventHandlers: {
    // 指针落在结构空行上时不撑开;真正的按键一到达就恢复(见 revealGapCaretOnKey)
    keydown(_event, view) {
      view.plugin(wysiwygViewPlugin)?.revealGapCaretOnKey()
      return false
    },
    // 组合被浏览器掐断后,重复提交的上屏文字要拦下来(见 dropBrokenCompositionCommit)
    beforeinput(event, view) {
      return dropBrokenCompositionCommit(event, view)
    },
    compositionstart(_event, view) {
      view.plugin(wysiwygViewPlugin)?.onCompositionStart()
      return false
    },
    compositionend(_event, view) {
      view.plugin(wysiwygViewPlugin)?.onCompositionEnd()
      return false
    },
    blur(_event, view) {
      // 组合进行中失焦(切窗口 / 点到侧栏):浏览器可能不补发 compositionend
      view.plugin(wysiwygViewPlugin)?.onEditorBlur()
      return false
    },
    focus(_event, view) {
      // 重新获得焦点时组合必然已经结束(IME 不会跨窗口存活)
      view.plugin(wysiwygViewPlugin)?.resetImeState()
      return false
    },
    mouseup(event, view) {
      if (event.button === 0) view.plugin(wysiwygViewPlugin)?.endPointerDown()
      return false
    },
    mousedown(event, view) {
      // 点进正文也意味着组合结束 —— 不管 compositionend 有没有补发
      view.plugin(wysiwygViewPlugin)?.resetImeState()
      if (event.button === 0) view.plugin(wysiwygViewPlugin)?.beginPointerDown(event.detail)
      if (event.button !== 0) return false
      const target = event.target instanceof Element ? event.target : null
      /*
       * 点在表格外面:先把正在编辑的那一格提交并收起。
       *
       * 单元格嵌套在 `.cm-content` 里,编辑器本身一直是"有焦点"的,浏览器
       * 不会为点别处补 blur;不主动结束的话,输入框会一直开着,再点文档
       * 其它地方也拿不到正文光标。
       */
      if (target && !target.closest('.cm-md-table-widget')) endTableCellEditing()
      if (!event.ctrlKey && !event.metaKey) {
        // 单元格/控件自己处理点击;其余落在渲染表格隐藏源码或结构空行上的点击一律挪出去
        if (target?.closest?.('.cm-md-table-widget')) return false
        // 点在最后一行下方的空白:不改源码,只把光标放到最后一个字后面
        // (旧行为会临时补出一个空段落,点一下文末就多一行,已去掉)。
        // 点在图表 / 图片这类块控件自己身上不算(控件内部各有各的点击语义)。
        if (
          !target?.closest?.('.cm-md-widget') &&
          !event.shiftKey &&
          !event.altKey &&
          clickBelowDocEnd(view, event)
        ) {
          event.preventDefault()
          view.dispatch({
            selection: {
              anchor:
                trailingEmptyParagraphEnd(view.state) ?? endOfLastText(view.state.doc)
            },
            scrollIntoView: true,
            userEvent: 'select.pointer'
          })
          view.focus()
          return true
        }
        // 精确解析对「空行正好是视口第一行」这种位置返回 null(CM 把视口起点上的
        // 空块当成视口外);退回 CM 默认点击处理用的宽松解析,才认得出点的是不是
        // 收紧的结构空行 —— 否则光标直接落在间距行上,把它撑开、把下面正文顶下去。
        const coords = { x: event.clientX, y: event.clientY }
        const pos = view.posAtCoords(coords) ?? view.posAtCoords(coords, false)
        if (pos != null) {
          const blankImageAnchor = renderedImageBlankAnchor(view, pos, event)
          if (blankImageAnchor != null) {
            event.preventDefault()
            const main = view.state.selection.main
            const anchor = event.shiftKey ? main.anchor : blankImageAnchor
            view.dispatch({
              selection: { anchor, head: blankImageAnchor },
              userEvent: 'select.pointer'
            })
            view.focus()
            return true
          }
          const imageEnd = imageTrailingTarget(view, pos)
          if (imageEnd != null) {
            event.preventDefault()
            const main = view.state.selection.main
            const anchor = event.shiftKey ? main.anchor : imageEnd
            if (main.anchor !== anchor || main.head !== imageEnd) {
              view.dispatch({
                selection: { anchor, head: imageEnd },
                userEvent: 'select.pointer'
              })
            }
            if (!event.shiftKey) {
              view.plugin(wysiwygViewPlugin)?.startTrailingImageDrag(view, imageEnd)
            }
            view.focus()
            return true
          }
          const hit = caretOutsideRenderedTable(view, pos, event.clientY)
          if (hit != null) {
            event.preventDefault()
            if (hit.insert) {
              // 表格贴着文末:补出结构空行 + 正文行,点击才能真正落到表格后面
              view.dispatch({
                changes: { from: view.state.doc.length, insert: hit.insert },
                selection: { anchor: hit.anchor },
                userEvent: 'select.pointer'
              })
            } else {
              view.dispatch({ selection: { anchor: hit.anchor }, userEvent: 'select.pointer' })
            }
            view.focus()
            return true
          }
        }
        return false
      }
      // Ctrl/Cmd + 点击链接
      const plugin = view.plugin(wysiwygViewPlugin)
      if (!plugin) return false
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (pos == null) return false
      const link = plugin.links.find(l => pos >= l.from && pos <= l.to)
      if (!link) return false
      event.preventDefault()
      void api.openExternal(link.url)
      return true
    }
  }
})
