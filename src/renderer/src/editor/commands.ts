import { selectAll } from '@codemirror/commands'
import { deleteMarkupBackward, insertNewlineContinueMarkup } from '@codemirror/lang-markdown'
import { syntaxTree } from '@codemirror/language'
import { EditorSelection, type ChangeSpec, type EditorState, type Line, type Text } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import type { MenuCommandId } from '@shared/ipc-channels'
import { getPendingFence, pendingFenceCanComplete } from './pendingFence'
import { getEmptyParagraphs, hardBreak, paragraphBreak, paragraphBreakAfter } from './emptyParagraph'
import { isImeComposing } from './ime'
import { fenceToolsConfig } from './advancedEditConfig'
import { MERMAID_MIN_NODE_WIDTH } from '../services/mermaid'

/**
 * 格式命令:工具栏 / 键位 / 原生菜单三端共用。
 * 全部围绕选区操作文档,只动必要字符,undo 记录干净。
 */

// ---------- 包裹类(粗体 / 斜体 / 删除线 / 行内代码) ----------

/**
 * 切换包裹标记:已被同 marker 包裹 → 解开;否则包裹。
 * 选区为空时作用于光标处单词。
 * 选区映射用 ChangeSet.mapPos:包裹时 assoc=1(取插入标记之后),解开时 assoc=-1(取删除区间之前)。
 */
export function toggleWrap(view: EditorView, marker: string): boolean {
  const state = view.state
  const m = marker.length

  interface Target {
    from: number
    to: number
    unwrap: boolean
  }
  const targets: Target[] = []
  for (const r of state.selection.ranges) {
    let range = r
    if (r.empty) {
      const word = state.wordAt(r.from)
      if (!word) continue
      range = EditorSelection.range(word.from, word.to)
    }
    const before = state.sliceDoc(Math.max(0, range.from - m), range.from)
    const after = state.sliceDoc(range.to, Math.min(state.doc.length, range.to + m))
    targets.push({ from: range.from, to: range.to, unwrap: before === marker && after === marker })
  }
  if (targets.length === 0) return false

  const changes: { from: number; to?: number; insert?: string }[] = []
  for (const t of targets) {
    if (t.unwrap) {
      changes.push({ from: t.from - m, to: t.from })
      changes.push({ from: t.to, to: t.to + m })
    } else {
      changes.push({ from: t.from, insert: marker })
      changes.push({ from: t.to, insert: marker })
    }
  }
  changes.sort((a, b) => (a.from ?? 0) - (b.from ?? 0))

  const tr = state.update({ changes })
  const newRanges = targets.map(t => {
    if (t.unwrap) {
      return EditorSelection.range(
        tr.changes.mapPos(t.from, -1),
        tr.changes.mapPos(t.to, -1)
      )
    }
    return EditorSelection.range(tr.changes.mapPos(t.from, 1), tr.changes.mapPos(t.to, 1))
  })

  view.dispatch({
    changes: tr.changes,
    selection: EditorSelection.create(newRanges),
    scrollIntoView: true
  })
  return true
}

export function toggleBold(view: EditorView): boolean {
  return toggleWrap(view, '**')
}
export function toggleItalic(view: EditorView): boolean {
  return toggleWrap(view, '*')
}
export function toggleStrikethrough(view: EditorView): boolean {
  return toggleWrap(view, '~~')
}
export function toggleInlineCode(view: EditorView): boolean {
  return toggleWrap(view, '`')
}

// ---------- 行前缀类(列表 / 引用 / 任务) ----------

type PrefixKind = 'bullet' | 'ordered' | 'task' | 'quote'

interface ParsedLine {
  lineFrom: number
  indentEnd: number
  /** 现有前缀结束位置(无前缀时等于 indentEnd) */
  prefixEnd: number
  kind: PrefixKind | null
  prefixText: string
}

function parseLinePrefix(state: EditorState, lineNo: number): ParsedLine {
  const line = state.doc.line(lineNo)
  const text = line.text
  const indentMatch = /^\s*/.exec(text)!
  const indentEnd = indentMatch[0].length
  const rest = text.slice(indentEnd)

  let kind: PrefixKind | null = null
  let prefixLen = 0
  let m: RegExpExecArray | null

  if ((m = /^>\s?/.exec(rest))) {
    kind = 'quote'
    prefixLen = m[0].length
  } else if ((m = /^[-*+]\s(?:\[[ xX]\]\s)?/.exec(rest)) && /\[[ xX]\]/.test(m[0])) {
    kind = 'task'
    prefixLen = m[0].length
  } else if ((m = /^[-*+]\s/.exec(rest))) {
    kind = 'bullet'
    prefixLen = m[0].length
  } else if ((m = /^\d+[.)]\s(?:\[[ xX]\]\s)?/.exec(rest)) && /\[[ xX]\]/.test(m[0])) {
    kind = 'task'
    prefixLen = m[0].length
  } else if ((m = /^\d+[.)]\s/.exec(rest))) {
    kind = 'ordered'
    prefixLen = m[0].length
  }

  return {
    lineFrom: line.from,
    indentEnd: line.from + indentEnd,
    prefixEnd: line.from + indentEnd + prefixLen,
    kind,
    prefixText: prefixLen > 0 ? rest.slice(0, prefixLen) : ''
  }
}

function makePrefix(kind: PrefixKind, n: number): string {
  switch (kind) {
    case 'bullet':
      return '- '
    case 'ordered':
      return `${n}. `
    case 'task':
      return '- [ ] '
    case 'quote':
      return '> '
  }
}

/** 行前缀切换:全部已带目标前缀 → 移除;否则统一替换/插入目标前缀 */
export function toggleLinePrefix(view: EditorView, kind: PrefixKind): boolean {
  const state = view.state
  const sel = state.selection.main
  const fromLine = state.doc.lineAt(sel.from).number
  const toLine = state.doc.lineAt(sel.to).number

  const parsed: ParsedLine[] = []
  for (let n = fromLine; n <= toLine; n++) parsed.push(parseLinePrefix(state, n))
  if (parsed.length === 0) return false

  const allHave = parsed.every(p => p.kind === kind)
  const changes: ChangeSpec[] = []
  let counter = 1
  for (const p of parsed) {
    if (allHave) {
      if (p.prefixEnd > p.indentEnd) {
        changes.push({ from: p.indentEnd, to: p.prefixEnd })
      }
    } else {
      const target = makePrefix(kind, kind === 'ordered' ? counter++ : 1)
      // 任务列表转换时保留原有序号形态;其余行从 1 递增
      changes.push({
        from: p.indentEnd,
        to: p.prefixEnd,
        insert: p.kind === 'ordered' && kind === 'task' ? `${counter++}. [ ] ` : target
      })
    }
  }

  view.dispatch({ changes, scrollIntoView: true })
  return true
}

export function toggleBulletList(view: EditorView): boolean {
  return toggleLinePrefix(view, 'bullet')
}
export function toggleOrderedList(view: EditorView): boolean {
  return toggleLinePrefix(view, 'ordered')
}

/**
 * 删除空的列表项时,把标记和 CodeMirror 补出来的对齐空格一起清掉。
 *
 * `deleteMarkupBackward` 对**非首个**列表项会把标记换成等宽空格,让转成正文的
 * 内容保持缩进;但列表项已经空了时,这些空格只会让光标停在内容列,看起来像
 * 没有顶格。先让它处理(有序列表的重新编号也归它),再把整行只剩空白的缩进清掉。
 *
 * 只处理顶格的空列表项:嵌套列表/引用里的标记仍交给 CodeMirror 逐级反缩进。
 */
export function deleteEmptyListMarkup(view: EditorView): boolean {
  const state = view.state
  const sel = state.selection.main
  if (!sel.empty) return false
  const line = state.doc.lineAt(sel.head)
  const before = line.text.slice(0, sel.head - line.from)
  const after = line.text.slice(sel.head - line.from)
  if (!/^(?:[-+*]|\d{1,9}[.)])[ \t]*$/.test(before) || /\S/.test(after)) return false
  if (!deleteMarkupBackward(view)) return false

  const next = view.state
  const nextSel = next.selection.main
  if (!nextSel.empty) return true
  const nextLine = next.doc.lineAt(nextSel.head)
  if (nextSel.head === nextLine.to && /^[ \t]+$/.test(nextLine.text)) {
    view.dispatch({
      changes: { from: nextLine.from, to: nextLine.to },
      selection: { anchor: nextLine.from },
      userEvent: 'delete'
    })
  }
  return true
}

/**
 * 空的列表项上按回车 = 退出列表。默认的 `insertNewlineContinueMarkup`
 * 只把 `- ` 标记删掉,光标留在原地;如果列表下面紧接着正文(中间没有空行),
 * 用户接下来输入的内容在 CommonMark 里仍算最后一项的懒续行,别的
 * Markdown 编辑器会把这段正文排进列表。
 *
 * 这里在默认命令退出列表之后,让列表和光标之间始终隔一条空行:光标落到
 * 空行**下面**一行,输入的第一个字从新段落开始。源码因此是标准 Markdown,
 * 不依赖 iMark 的显示规则。
 *
 * 只处理顶格列表的最后一项;嵌套列表 / 引用里的空项仍交给默认命令逐级
 * 处理。
 *
 * 紧凑的两项列表(第二项是空项)上,默认命令会先把它改成松散列表 ——
 * 空项连同标记往下挪一行,再按一次才退出。用户按回车的意图就是「退出」,
 * 所以这里把下移后的标记行直接清空,一次回车就回到列表后的空段落。
 */
/** 从第 n 行起往下找第一条有内容的行(没有则 null) */
function nextNonBlankLine(doc: Text, n: number): Line | null {
  for (let i = n; i <= doc.lines; i++) {
    const line = doc.line(i)
    if (/\S/.test(line.text)) return line
  }
  return null
}

export function exitListOnEmptyItem(view: EditorView): boolean {
  if (isImeComposing()) return false
  const state = view.state
  const sel = state.selection.main
  if (!sel.empty) return false
  const line = state.doc.lineAt(sel.head)
  if (!isLastTopLevelEmptyListItem(state, line)) return clearPendingListMarker(view, line)
  if (!insertNewlineContinueMarkup(view)) return false

  const next = view.state
  const caretLine = next.doc.lineAt(next.selection.main.head)
  /*
   * 列表下面还有正文:退出后列表与正文之间只留一条空行。
   *
   * 默认命令退出空项时,原来那条空项会留成空行,列表和正文之间原有的分隔
   * 空行也在 —— 两条都留下,屏幕上就是「按一次回车多出一行」(用户报告)。
   * 这里把空项行和多余的分隔一起收掉,只保留紧贴正文的那一条空行,光标停在
   * 上面;正文直接跟在空项下面(没有分隔)时,清掉标记就地当那条空行。
   * 列表在文末(下面没有正文)仍走原来的逻辑:留一条分隔 + 光标所在的新段落。
   */
  const contentLine = nextNonBlankLine(next.doc, caretLine.number + 1)
  const markerOnly = /^(?:[-+*]|\d{1,9}[.)])[ \t]*$/.test(caretLine.text)
  if (contentLine) {
    /*
     * 列表下面还有内容:在列表和内容之间留出一条**新的空段落行**,光标放在
     * 它上面。源码形如:
     *
     *   最后一项
     *   (空行)
     *   ▮        ← 新段落,待输入
     *   (空行)
     *   下面的内容
     *
     * 旧实现把光标放在列表与内容之间唯一那条分隔空行上;用户一输入,这条
     * 空行被写成正文,源码就成了「列表项 + 单换行 + 正文」——正文被当成
     * 列表项的懒续行,渲染出来还在列表里(用户报告)。
     *
     * 多留一条换行(这里共四条,n-1 与 n-2 都是分隔),输入后新段落与列表、
     * 与下面的内容都隔着一行,任何 Markdown 解析器都不会把它并回列表。
     */
    let k = caretLine.number - 1
    while (k >= 1 && !/\S/.test(next.doc.line(k).text)) k--
    if (k >= 1) {
      const prev = next.doc.line(k)
      const lb = next.lineBreak
      view.dispatch({
        changes: { from: prev.to, to: contentLine.from, insert: lb.repeat(4) },
        selection: { anchor: prev.to + lb.length * 2 },
        scrollIntoView: true,
        userEvent: 'delete',
        annotations: paragraphBreakAfter.of(true)
      })
      return true
    }
  }
  // 默认命令把空项改成松散列表、标记还留在行上:清掉它,一次退出。
  // 上面已经补好了分隔空行,光标留在这一条空行上。
  if (markerOnly) {
    view.dispatch({
      changes: { from: caretLine.from, to: caretLine.to },
      selection: { anchor: caretLine.from },
      scrollIntoView: true,
      userEvent: 'delete',
      annotations: paragraphBreakAfter.of(true)
    })
    return true
  }
  // 光标行上还有别的内容:没有在退出列表,保持原有行为
  if (/\S/.test(caretLine.text)) return true
  // 光标这行上面已经是一条空行(松散列表再退一次):已经隔开了,不用再补
  if (caretLine.number > 1 && !/\S/.test(next.doc.line(caretLine.number - 1).text)) return true
  const after = caretLine.number < next.doc.lines ? next.doc.line(caretLine.number + 1) : null
  if (after && !/\S/.test(after.text)) {
    // 下面已经是一条空行:它留作分隔,光标移过去
    view.dispatch({
      selection: { anchor: after.from },
      scrollIntoView: true,
      annotations: paragraphBreakAfter.of(true)
    })
  } else {
    // 下面直接是正文(或已经是文末):补一条空行,光标落到新空行的行首
    view.dispatch({
      changes: { from: caretLine.to, insert: next.lineBreak },
      selection: { anchor: caretLine.to + next.lineBreak.length },
      scrollIntoView: true,
      annotations: paragraphBreakAfter.of(true)
    })
  }
  return true
}

/**
 * 还没被解析成列表项、只渲染成占位圆点/编号的标记行回车 = 取消这个空标记。
 *
 * 段内硬换行后的续行上敲 `- ` 时,CommonMark 会把它读成上一行的 Setext 下划线
 * (空的列表项不能打断段落),没有 ListItem 节点;默认回车只会在下面新开一行,
 * 标记留在原地。用户按回车的意图是「取消这个空列表项」,这里直接把标记行清空。
 * 真正的列表项、代码 / 引用 / 表格里的行都不走这里。
 */
function clearPendingListMarker(view: EditorView, line: Line): boolean {
  if (!/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+$/.test(line.text)) return false
  const state = view.state
  const node = nodeAtLineStart(state, line)
  if (hasAncestor(node, ATOMIC_BLOCKS) || hasAncestor(node, QUOTE_NODES)) return false
  for (let cur: SyntaxNode | null = node; cur; cur = cur.parent) {
    if (cur.name === 'ListItem') return false
  }
  view.dispatch({
    changes: { from: line.from, to: line.to },
    selection: { anchor: line.from },
    scrollIntoView: true,
    userEvent: 'delete'
  })
  return true
}

/** 顶格列表里最后一个、且只剩标记的空项(`- ` / `1. `) */
function isLastTopLevelEmptyListItem(state: EditorState, line: Line): boolean {
  if (!/^(?:[-+*]|\d{1,9}[.)])[ \t]+$/.test(line.text)) return false
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(line.from + 1, 1); node; node = node.parent) {
    if (node.name !== 'ListItem') continue
    const list = node.parent
    if (!list || (list.name !== 'BulletList' && list.name !== 'OrderedList')) return false
    if (list.parent?.name !== 'Document') return false
    return !node.nextSibling
  }
  return false
}

// ---------- 段落回车 / 段内换行 ----------

/**
 * 这些节点里的回车不该改文档结构:代码块、表格、公式、HTML 块、分隔线。
 * 光标在这些地方回车,仍走原来的命令(补普通换行)。
 */
const ATOMIC_BLOCKS = new Set([
  'FencedCode',
  'CodeBlock',
  'CodeText',
  'Table',
  'TableHeader',
  'TableRow',
  'TableCell',
  'MathBlock',
  'DisplayMath',
  'InlineMath',
  'HTMLBlock',
  'HorizontalRule'
])

const QUOTE_NODES = new Set(['Blockquote'])

const HEADING_NODES = new Set([
  'ATXHeading1',
  'ATXHeading2',
  'ATXHeading3',
  'ATXHeading4',
  'ATXHeading5',
  'ATXHeading6',
  'SetextHeading1',
  'SetextHeading2'
])

/**
 * 正文里回车 = 新段。
 *
 * Markdown 的段落由空行分隔。界面上把回车理解成「换段」,所以源码里补一个
 * 换行符 —— 行尾多出的那条空行就是段落分隔,光标落在空行下面,敲下的第一个
 * 字直接开始新段。导出的文件在任何 Markdown 编辑器里都是两段,不依赖 iMark
 * 自己的显示规则。
 *
 * 空行上回车同样是新段:空行就是当前这段(还空着)的载体,回车把它结束掉、
 * 在下面起一段新的。补两条换行 —— 第一条结束当前空段落,第二条做新段和它
 * 之间的分隔,光标落在第二条换行之后;下面紧接正文时再多补一条,否则新段
 * 会和下文并成同一段(别的编辑器看到的就是段内换行)。
 *
 * 标题行尾回车也按新段,但标题本身就是块边界,新段不需要再和它隔空行 ——
 * 比正文少补一条,否则标题后面一按回车同样会连出三条空行。
 * 代码 / 表格 / 引用 / 列表标记行 / 缩进行返回 false,交给原有命令
 * (继续列表、继续引用、代码里换行等),那个方向上的语义不变。
 * 块级公式的开头行是例外:光标在 `$$` 前面回车时,要在公式**前面**起新段,
 * 而不是把换行插进公式内容里(那只会把公式往下挪一点)。
 */
export function insertParagraph(view: EditorView): boolean {
  // 输入法组合中的回车是「上屏/选词」,不是新段。用统一组合状态判断:
  // 不能只看 view.composing —— 组合结束后它可能一直停在 true,反而吞掉
  // 用户真正的回车,块末尾只补出一个 \n。
  if (isImeComposing()) return false
  const state = view.state
  const sel = state.selection
  // 多光标 / 有选区:交给默认回车,先删选区再断行
  if (sel.ranges.length > 1 || !sel.main.empty) return false
  const pos = sel.main.head
  const line = state.doc.lineAt(pos)
  const lb = state.lineBreak
  if (atMathBlockStart(state, line, pos)) {
    // 光标落到公式上面的新段里(不是在 $$ 行首):停在开标记前继续输入会把
    // `$$` 变成普通文本。文档最前面没有上一段要分隔,新段就是第一行。
    return breakAt(view, pos, lb + lb, pos === 0 ? 0 : lb.length)
  }
  if (atFencedCodeStart(state, line, pos)) {
    // 围栏代码块开围栏行行首回车:和正文行首一样在块前起一个新段,
    // 不能把换行直接插进围栏源码(否则只是块前多一条被折叠的空行)
    const prevBlank =
      line.number === 1 || !/\S/.test(state.doc.line(line.number - 1).text)
    return prevBlank
      ? breakAt(view, pos, lb + lb, lb.length * 2)
      : breakAt(view, pos, lb + lb + lb, lb.length * 3)
  }
  const kind = bodyLineKind(state, line)
  if (kind === 'other') {
    // 代码块 / 公式块最后一行末尾回车:光标落到块后面那条新段落的行首。
    // 不能沿用默认换行,否则光标会停在「块与文末之间」那条分隔空行上,
    // 后面再点空白又会被挪到文档最后一行,看起来像光标自己跳了位置。
    if (terminalBlockEnd(state, line, pos) && !hasContentAfter(state, line)) {
      return startParagraphAfterBlock(view, state, line)
    }
    return false
  }

  // 空行上回车也是新段(见上面的说明)
  if (kind === 'blank') {
    const next = line.number < state.doc.lines ? state.doc.line(line.number + 1) : null
    const gapBelow = next !== null && /\S/.test(next.text)
    return breakAt(view, pos, gapBelow ? lb + lb + lb : lb + lb, lb.length * 2)
  }

  const next = line.number < state.doc.lines ? state.doc.line(line.number + 1) : null
  // 标题到行尾就自己结束了:下面接正文不需要空行分隔,新段可以紧贴着标题。
  // 所以比正文少补一个换行 —— 少补的正是「标题和它下面那条空行之间」那条,
  // 不然标题后面一按回车,屏幕上就连出三条空行。段中回车是断标题,仍按正文处理。
  const selfEnding = kind === 'heading' && pos === line.to

  // 光标在行尾、下一行还是同一段(源码里的软换行):从中间断段,光标落到
  // 断点之后的文字上 —— 和普通编辑器「段落中间回车」一致。这里只需要补一个
  // 换行:原来的行尾换行就是新段和前一段之间的空行。
  if (pos === line.to && next && /\S/.test(next.text)) {
    if (inSameParagraph(state, line, next)) return breakAt(view, pos, lb, lb.length * 2)
    // 下一行已经是另一个块的开头:新段两边都得留空行,否则会并进相邻段落。
    // 标题上面那一侧不用留,少补一条。
    return selfEnding
      ? breakAt(view, pos, lb + lb, lb.length)
      : breakAt(view, pos, lb + lb + lb, lb.length * 2)
  }
  // 标题后面只剩空行(文末):直接把光标挪到下面那条空行上。文件末尾本来
  // 就有换行,再补就是往源码里堆空行。敲下的字紧接在标题下面,仍是新段。
  if (selfEnding && next && !hasContentAfter(state, next)) {
    view.dispatch({
      selection: EditorSelection.cursor(next.from),
      scrollIntoView: true,
      annotations: paragraphBreak.of(true)
    })
    return true
  }
  /*
   * 行首回车:在光标**上方**插入新空段落,光标仍留在原行行首(和其它编辑器的
   * 文本插入语义一致:回车插在光标处,光标落在换行之后)。新段落与相邻内容
   * 之间都要留空行:
   *   - 只在上面补一条时,用户在新行里输入的字会和下面原段落并成同一段,
   *     原段落的行盒 / 配对间距随之改变,看起来"第二行往上跳";
   *   - 新段落紧贴上一段时又会并进上一段。
   * 上一行本来就是空行(或文首)时,上面那条空行已经在,只补下面一条。
   *
   * 光标必须落到原行行首(两条/三条换行的末尾),不能停在第一条换行后面 ——
   * 那会落到新插入的空段落上,屏幕上光标从原行跳到了上方空行,像是位置错了。
   */
  if (pos === line.from) {
    /*
     * 文首行首(第一行有内容、光标在行首):只补一条换行。新空段落与下面的
     * 原行先相邻,视觉上和补两条换行一样(空段落整行 + 原行下移);用户开始
     * 往新段落里输入时,leadingBlankParagraphSeparator 会自动补上分隔空行。
     * 这样按一次回车在源码里只多出一行,而不是一上来就多出空段落 + 分隔两行
     * (用户报告「按回车会不止出现一行」)。
     */
    if (line.number === 1) return breakAt(view, pos, lb, lb.length)
    const prevBlank = !/\S/.test(state.doc.line(line.number - 1).text)
    return prevBlank
      ? breakAt(view, pos, lb + lb, lb.length * 2)
      : breakAt(view, pos, lb + lb + lb, lb.length * 3)
  }
  // 段尾(下一行是空行或文末)/ 行中间:补一条空行,光标落到空行下面
  return selfEnding
    ? breakAt(view, pos, lb, lb.length)
    : breakAt(view, pos, lb + lb, lb.length * 2)
}

/** 光标是否在代码块 / 公式块的结束行末尾 */
function terminalBlockEnd(state: EditorState, line: Line, pos: number): boolean {
  if (pos !== line.to) return false
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(line.from, 1)
  for (; node; node = node.parent) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'MathBlock') {
      return node.to <= line.to
    }
  }
  return false
}

/**
 * 在代码块 / 公式块末尾回车:确保块后至少有两条换行(一条分隔 + 一条新段落),
 * 光标落到最后那条空行上。
 */
function startParagraphAfterBlock(view: EditorView, state: EditorState, line: Line): boolean {
  const lb = state.lineBreak
  const tail = state.doc.sliceString(line.to)
  const breaks = (tail.match(/\r\n|\r|\n/g) ?? []).length
  const needed = Math.max(0, 2 - breaks)
  if (needed) {
    view.dispatch({
      changes: { from: line.to, insert: lb.repeat(needed) },
      userEvent: 'input'
    })
  }
  /*
   * 选区单独设:把它和 changes 放在同一次 dispatch 里时,CM 会按**旧文档**
   * 映射这个位置(旧长度 + needed 已越界),结果落到分隔空行上 —— 用户接着
   * 打字就把分隔空行写成了新段落,公式和正文贴在一起,点一下还会位移。
   * change 落完后再取 doc.length,才是最后那条空行的行首。
   */
  view.dispatch({
    selection: EditorSelection.cursor(view.state.doc.length),
    scrollIntoView: true,
    userEvent: 'input',
    annotations: paragraphBreak.of(true)
  })
  return true
}

/**
 * Enter 的唯一入口:按优先级查一次转移,而不是散在三个 keybinding 里。
 *
 * 返回 false 时交还 CodeMirror / markdown keymap 处理(列表续写、代码内换行等)。
 */
export function handleEnter(view: EditorView): boolean {
  if (isImeComposing()) return false
  if (completeFenceOnEnter(view)) return true
  if (exitListOnEmptyItem(view)) return true
  if (unlistAtContentStart(view)) return true
  return insertParagraph(view)
}

/**
 * 「- 内容」这一行的正文起点(列表标记、任务复选框和随后的空白之后)。
 * 不是完整的顶层列表项、或者标记后面还没敲空格时返回 null。
 */
function listItemContentStart(state: EditorState, line: Line): number | null {
  const offset = line.text.search(/\S/)
  if (offset < 0) return null
  let mark: SyntaxNode | null = syntaxTree(state).resolveInner(line.from + offset, 1)
  while (mark && mark.name !== 'ListMark') mark = mark.parent
  if (!mark || mark.name !== 'ListMark') return null
  const item = mark.parent
  const list = item?.parent
  if (!item || item.name !== 'ListItem' || !list) return null
  if (list.name !== 'BulletList' && list.name !== 'OrderedList') return null
  // 只处理顶格列表:嵌套项退出外层列表会把缩进和层级一起带走,行为不直观
  if (list.parent?.name !== 'Document') return null
  const charAt = (pos: number): string =>
    state.doc.sliceString(pos, Math.min(pos + 1, state.doc.length))
  // 标记后必须有空格 / Tab:只敲了 `-` 的行还是正文(见 rules.ts 的 markerComplete)
  if (charAt(mark.to) !== ' ' && charAt(mark.to) !== '\t') return null
  let pos = mark.to
  // 任务项的复选框也属于标记
  const task = item.getChild('TaskMarker')
  if (task) {
    if (charAt(task.to) !== ' ' && charAt(task.to) !== '\t') return null
    pos = task.to
  }
  while (pos < line.to) {
    const ch = charAt(pos)
    if (ch !== ' ' && ch !== '\t') break
    pos++
  }
  return pos
}

/**
 * 列表项正文开头回车:把这一项从列表里摘出来,变成正文。
 *
 * 默认的 `insertNewlineContinueMarkup` 会在光标前拆出一个新的空标记行,
 * 那条源码是「-」后面没有空格 —— wysiwyg 只把完整标记画成圆点
 * (见 rules.ts 的 markerComplete),屏幕上就是一条光秃秃的横线,既不是
 * 正文也不是列表项。按 iMark「回车 = 新段」的语义,这里直接删掉标记,
 * 并在列表与正文之间补一条分隔空行:这一行成为普通段落,上面的列表到此
 * 结束,光标停在正文开头。
 *
 * 列表和这一行之间必须有空行,否则输入法 / Markdown 都会把正文当成最后
 * 一项的懒续行(别的编辑器打开还是列表)。上方已经是空行 / 文档开头时
 * 不再多补。
 *
 * 只处理顶格列表项(见 listItemContentStart);嵌套列表 / 引用仍交给默认命令。
 */
function unlistAtContentStart(view: EditorView): boolean {
  const state = view.state
  const sel = state.selection
  if (sel.ranges.length > 1 || !sel.main.empty) return false
  const pos = sel.main.head
  const line = state.doc.lineAt(pos)
  const start = listItemContentStart(state, line)
  // 空列表项(内容起点就是行尾)交给 exitListOnEmptyItem / 默认命令,行为不变
  if (start === null || start !== pos || start >= line.to) return false
  const prev = line.number > 1 ? state.doc.line(line.number - 1) : null
  const insert = prev && /\S/.test(prev.text) ? state.lineBreak : ''
  view.dispatch({
    changes: { from: line.from, to: pos, insert },
    selection: EditorSelection.cursor(line.from + insert.length),
    scrollIntoView: true,
    userEvent: 'input'
  })
  return true
}

/** 这一行往下还有没有正文(标题后面全是空行 = 文末) */
function hasContentAfter(state: EditorState, line: Line): boolean {
  for (let n = line.number + 1; n <= state.doc.lines; n++) {
    if (/\S/.test(state.doc.line(n).text)) return true
  }
  return false
}

function breakAt(view: EditorView, pos: number, insert: string, caretOffset: number): boolean {
  view.dispatch({
    changes: { from: pos, insert },
    selection: EditorSelection.cursor(pos + caretOffset),
    scrollIntoView: true,
    userEvent: 'input',
    // 空段落的记录只认这一条路径(见 emptyParagraph.ts)
    annotations: paragraphBreak.of(true)
  })
  return true
}

/**
 * 光标是不是停在围栏代码块的开围栏行行首。
 *
 * 行首回车要在代码块前面起一个新段(和正文行首一致),不能把换行插进
 * 代码块源码里 —— 那样源码里多出的空行会被渲染层当成结构空行折叠掉,
 * 屏幕上什么都看不到,重新打开文件却凭空多出一条空行。
 */
function atFencedCodeStart(state: EditorState, line: Line, pos: number): boolean {
  if (pos !== line.from) return false
  let node: SyntaxNode | null = nodeAtLineStart(state, line)
  while (node && node.name !== 'FencedCode') node = node.parent
  if (!node || node.from !== line.from) return false
  const first = node.firstChild
  return !!first && first.name === 'CodeMark' && first.from >= line.from && first.from <= line.to
}

/**
 * 光标这一行和下一行是不是同一个段落 —— 也就是源码里的软换行。
 * 段落节点跨过两行时,下一行的行首还落在同一个 Paragraph 的范围内。
 */
function inSameParagraph(state: EditorState, line: Line, next: Line): boolean {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(line.to - 1, -1)
  while (node && node.name !== 'Paragraph') node = node.parent
  return !!node && next.from < node.to
}

/**
 * 段内硬换行的续行行首退格:连硬换行标记一起删。
 *
 * 光标停在 Shift+回车出来的下一行行首时,默认退格只删掉换行,上一行末尾的
 * `\`(或旧写法的两个空格)会留下来变成正文 —— 光标回到上一行末尾,反斜杠
 * 就露出来了。这里把标记和换行一起删掉,两行接回一行。
 *
 * 只处理正文段落(硬换行标记由 insertHardBreak 写在行尾);列表 / 引用 / 代码
 * 里的续行有自己的前缀或语义,仍交给默认命令。
 */
export function deleteHardBreakBackward(view: EditorView): boolean {
  const state = view.state
  const sel = state.selection.main
  if (state.selection.ranges.length > 1 || !sel.empty) return false
  const line = state.doc.lineAt(sel.head)
  if (sel.head !== line.from || line.number <= 1) return false
  const prev = state.doc.line(line.number - 1)
  if (bodyLineKind(state, prev) !== 'plain') return false
  // 行尾单个反斜杠(双反斜杠是转义的字面反斜杠),或旧写法的两个以上空格
  const backslash = /\\+$/.exec(prev.text)
  const spaces = / {2,}$/.exec(prev.text)
  let markerLen = 0
  if (backslash && backslash[0].length % 2 === 1) markerLen = 1
  else if (spaces) markerLen = spaces[0].length
  if (markerLen === 0) return false
  const from = prev.to - markerLen
  view.dispatch({
    changes: { from, to: line.from },
    selection: EditorSelection.cursor(from),
    scrollIntoView: true,
    userEvent: 'delete'
  })
  return true
}

/**
 * 空段落上退格 = 收回这一次分段,光标回到上一段的行尾。
 *
 * 「回车 = 新段」在源码里补出的段落分隔是一条空行 + 一条换行:光标所在的空行
 * 和上一段之间隔着两条换行。默认退格只删掉光标前的那一条,光标落到空行上,
 * 屏幕上段间距还在,要再按一次才回到正文 —— 比别处「退格一下回到上一行」多走
 * 一步。
 *
 * 这里只处理**回车创建的空段落**(见 emptyParagraph.ts),一次收回一段:
 *   - 上一行是段间距(空行):上一段在它再上面一行,删掉「间距 + 当前空段落」,
 *     光标落到那一行的行尾(它可能还是另一条空段落);
 *   - 上一行就是正文:直接把它和当前行接起来。
 *
 * 文末那条空行即使没有记录(重新打开文件后记录会丢)也按空段落处理:它后面
 * 什么都没有,只可能是留给用户接着写的一行;若按默认退格只删一条换行,光标
 * 会停在一条空行上,看起来像凭空多出一个段内换行。
 *
 * 这样连按多次回车生成的多条空段落,退格会一条一条往回退,不会一下退到最初的
 * 正文。手写的空行 / 代码块、引用、列表、表格里的空行仍走默认退格逐字符删。
 */
export function deleteParagraphBreakBackward(view: EditorView): boolean {
  const state = view.state
  const sel = state.selection.main
  if (state.selection.ranges.length > 1 || !sel.empty) return false
  const line = state.doc.lineAt(sel.head)
  // 光标要在空行行首:这一行没有字可删,退格删的是它上面的段落分隔
  if (sel.head !== line.from || /\S/.test(line.text)) return false
  if (line.number <= 1) return false
  // 只认回车建出来的空段落,别把手写空行 / 容器里的结构空行一起吃掉。
  // 文末空行是例外:它没有下文可分隔,重开文件丢了记录也该能整段收回。
  const recorded = getEmptyParagraphs(state).includes(line.from)
  const atDocEnd = line.number === state.doc.lines && bodyLineKind(state, line) === 'blank'
  if (!recorded && !atDocEnd) return false
  const prev = state.doc.line(line.number - 1)
  // 上一行是段落分隔:上一段在它再上面一行;否则上一行本身就是上一段。
  // 再上面已经没有行时(文首的空段落)就接到这一条空行上。
  const target =
    /\S/.test(prev.text) || line.number <= 2 ? prev : state.doc.line(line.number - 2)
  view.dispatch({
    changes: { from: target.to, to: line.to },
    // 落点是另一条空段落时停在行首(方便继续退);落到正文时停在行尾
    selection: EditorSelection.cursor(/\S/.test(target.text) ? target.to : target.from),
    scrollIntoView: true,
    userEvent: 'delete'
  })
  return true
}

/**
 * 正文 / 标题行首退格 = 收回这一次分段,把这一行并回上一段。
 *
 * 空段落由 deleteParagraphBreakBackward 整段收回;这一段已经敲了字(最常见的是
 * 回车后把它写成了标题)时,光标停在行首按退格,默认命令只删掉一条换行 ——
 * 标题就直接贴在上一段下面,看着像段内换行;再按一次也只是把 `#` 变成正文,
 * 永远并不回上一段。这里一次删掉「段落分隔 + 块标记」,标题文字接在上一段
 * 行尾,光标落到接缝处,继续退格就是正常删字。
 *
 * 上面有回车建出的空段落时先把它收掉(一次一条,光标行整体上移一行);两行
 * 已经相邻时再把这一行并回上一段。列表、引用、代码、表格里的行首有自己的
 * 语义;源码里本来就是同一段的软换行不是分段,也交给默认命令。
 */
export function deleteBlockStartBackward(view: EditorView): boolean {
  const state = view.state
  const sel = state.selection.main
  if (state.selection.ranges.length > 1 || !sel.empty) return false
  const line = state.doc.lineAt(sel.head)
  if (sel.head !== line.from || !/\S/.test(line.text) || line.number <= 1) return false
  const kind = bodyLineKind(state, line)
  if (kind !== 'plain' && kind !== 'heading') return false
  /*
   * 光标行上面那串空行里有回车建出的空段落(屏幕上看得见的那条空行):一次
   * 退格把它连同它到光标行之间的空行一起收掉,只留上面那条换行,光标行整体
   * 上移一行;多条空段落则一次收一条,与回车建段的节奏一致。
   *
   * 空段落和光标行之间可能隔着零高的纯分隔空行,扫描时跳过;表格 / 代码块
   * 后面的结构空行没有记录,仍交给下面的块边界逻辑。手写的空行也走默认逻辑。
   */
  const kept = getEmptyParagraphs(state)
  let above: Line | null = null
  for (let k = line.number - 1; k >= 1; k--) {
    const cand = state.doc.line(k)
    if (/\S/.test(cand.text)) break
    if (kept.includes(cand.from)) {
      above = cand
      break
    }
  }
  if (above) {
    /*
     * 删到光标行行首,只留上面那条换行:空段落(以及它和光标行之间那些零高
     * 分隔行)一次收掉,光标行整体上移一行 —— 再按一次才是把两行接成一行。
     */
    const from = Math.max(0, above.from - 1)
    view.dispatch({
      changes: { from, to: line.from },
      selection: EditorSelection.cursor(from),
      scrollIntoView: true,
      userEvent: 'delete'
    })
    return true
  }
  // ATX 标题的 `#` / `# ` 是块语法,并段时一起删掉。`#` 后面还没有空格、
  // 整行就是标记本身(光标停在 # 前面准备接着敲)时也是合法的空标题 ——
  // 标记后面允许直接行尾,不能因为没空格就当成正文留下来。
  // 没有这种标记的标题行(setext 下划线等)不在这里处理。
  let markerLen = 0
  if (kind === 'heading') {
    const m = /^#{1,6}(?:[ \t]+|$)/.exec(line.text)
    if (!m) return false
    markerLen = m[0].length
  }
  // 上一块:跳过段落分隔空行
  let n = line.number - 1
  while (n >= 1 && !/\S/.test(state.doc.line(n).text)) n--
  if (n < 1) {
    /*
     * 文档开头:上面只有分段空行(空文档回车 → 新段写成标题时的常见形态)。
     * 默认退格一次只删掉一条换行,要按两次才能把第一行删掉;这里一次把开头
     * 连续的空行全部收掉,当前块直接成为第一行,光标停在行首。
     */
    if (line.from === 0) return false
    view.dispatch({
      changes: { from: 0, to: line.from },
      selection: EditorSelection.cursor(0),
      scrollIntoView: true,
      userEvent: 'delete'
    })
    return true
  }
  const target = state.doc.line(n)
  const targetKind = bodyLineKind(state, target)
  if (targetKind !== 'plain') {
    /*
     * 引用 / 列表的末尾还能继续接字:一次退格直接把这一行并进容器的最后一行
     * (标题的 `#` 标记一起删掉),不先删空行再按一次。用户把光标放到引用后面
     * 的正文 / 标题行首时,意图就是「并回引用」。
     */
    if (isContainerBlockAt(state, target)) {
      view.dispatch({
        changes: { from: target.to, to: line.from + markerLen },
        selection: EditorSelection.cursor(target.to),
        scrollIntoView: true,
        userEvent: 'delete'
      })
      return true
    }
    /*
     * 其余非正文块(围栏 / 表格 / 分隔线 / HTML 等)行末自结束,不能把文字塞
     * 进行末:一次删掉全部「分隔空行」,只留一条换行,文字落到块后面;已经
     * 紧贴的块(围栏 / 表格)原地不动,免得把公式、代码、表格写坏。
     */
    const from = target.to + 1
    if (from >= line.from) return isSelfEndingBlockAt(state, target)
    // 中间必须全是空白,别误删别的块
    if (/\S/.test(state.doc.sliceString(from, line.from))) return false
    view.dispatch({
      changes: { from, to: line.from },
      selection: EditorSelection.cursor(from),
      scrollIntoView: true,
      userEvent: 'delete'
    })
    return true
  }
  // 紧贴着的上一行是同一段的软换行续行:两行本来就在一段里,不是分段
  if (n === line.number - 1 && inSameParagraph(state, target, line)) return false
  view.dispatch({
    changes: { from: target.to, to: line.from + markerLen },
    selection: EditorSelection.cursor(target.to),
    scrollIntoView: true,
    userEvent: 'delete'
  })
  return true
}

/**
 * 光标在空行上时,Delete 一次删掉一条**看得见**的空行。
 *
 * 源码里连续的空行在渲染时会被折叠 / 每隔一条恢复成空段落(见
 * emptyParagraph.ts 与 wysiwyg/build.ts 的 persistedEmptyParagraphs):
 * 用户屏幕上看到一条空行,底下可能压着好几条源码换行。默认 Delete 一次只删
 * 一个换行,视觉上要按好几次;这里按 DOM 里**真正渲染出来的下一行**来删,
 * 一次让下一条可见行(另一条空段落或正文)顶到光标处。
 *
 * 只处理顶层空行:列表 / 引用 / 代码块里的空行是容器内容,交给默认命令。
 */
function deleteVisibleBlankRow(view: EditorView, line: Line): boolean {
  const state = view.state
  const content = view.contentDOM
  const lineEl = [...content.querySelectorAll<HTMLElement>('.cm-line')].find(
    el => el.getBoundingClientRect().height > 1 &&
      view.posAtDOM(el, 0) >= 0 &&
      state.doc.lineAt(view.posAtDOM(el, 0)).from === line.from
  )
  if (!lineEl) return false
  let next: Element | null = lineEl.nextElementSibling
  while (next) {
    if (next.classList.contains('cm-line') && next.getBoundingClientRect().height > 1) break
    next = next.nextElementSibling
  }
  if (!next) return false
  const nextPos = view.posAtDOM(next, 0)
  if (nextPos < 0) return false
  const target = state.doc.lineAt(nextPos).from
  if (target <= line.from) return false
  view.dispatch({
    changes: { from: line.from, to: target },
    selection: EditorSelection.cursor(line.from),
    scrollIntoView: true,
    userEvent: 'delete'
  })
  return true
}

/**
 * 正文行尾 Delete = 收回下一段(与行首退格方向相反,效果对称)。
 *
 * 回车建出的新段在源码里是「段落分隔空行 + 新段」。光标停在上一段行尾按
 * Delete,默认命令只删掉一条换行:段落分隔没了,空段落却仍紧贴着上一段,
 * 屏幕上看起来像把分段改成了段内换行。这里一次删掉「段落分隔 + 下一段」:
 *   - 下一段还空着(回车建出来的空段落):整条空段落收回,光标留在行尾;
 *   - 下一段已经敲了字 / 是标题:文字接上来(标题的 `# ` 一起删掉),与行首
 *     退格并段的结果一致。
 *
 * 只处理光标在当前行行尾、当前行是正文段落或标题的情况。段内软换行 / 硬换行、
 * 列表 / 引用 / 代码 / 表格、下一块不是正文或标题时都交给默认 Delete;
 * 文件里手写的结尾空行也不当成段落,仍走默认命令。
 *
 * 标题行同样接管(之前交给默认命令,一次只删一条换行):源码里的连续空行在
 * 屏幕上会折叠成零高的结构空行,按多次 Delete 视觉上毫无变化;「空标题标记
 * + 空行 + 下一段」要按 Delete 把下一段并入标题时,一次跳过全部折叠空行并
 * 并进来,和正文段落的 Delete 一致。当前行标题标记保留,并进来的是下一段文
 * 字(不再是合并两段正文)。
 */
export function deleteParagraphBreakForward(view: EditorView): boolean {
  const state = view.state
  const sel = state.selection.main
  if (state.selection.ranges.length > 1 || !sel.empty) return false
  const line = state.doc.lineAt(sel.head)
  const kind = bodyLineKind(state, line)
  /*
   * 空行(含只有空白字符的行):按「用户看得见的一行」删。光标在行首或行尾
   * 都算 —— 空行没有字符可删,Delete 的意图就是去掉这条空行。
   * 文档第一行是空行时同样走这里:一次把开头连续空行收掉。
   */
  if (kind === 'blank' && !isContainerBlockAt(state, line)) {
    return deleteVisibleBlankRow(view, line)
  }
  if (sel.head !== line.to) return false
  if (kind !== 'plain' && kind !== 'heading') return false

  // 跳过段落分隔空行,找下一块
  let n = line.number + 1
  while (n <= state.doc.lines && !/\S/.test(state.doc.line(n).text)) n++

  /*
   * 光标行和下一块正文之间如果夹着回车建出的空段落,Delete 只收回这一段
   * (一次一段,与行首退格对称),不能跳过它把后面的正文一次并上来。
   * 源码形如 `A ¶ ⟨空段⟩ ¶ B`:空段落记录在中间那条空行上,删掉它和下面
   * 一条分隔空行即可回到 `A ¶ B`,光标仍停在 A 行尾。
   */
  if (n <= state.doc.lines) {
    const nextContentPos = state.doc.line(n).from
    const emptyPara = getEmptyParagraphs(state).find(p => p > line.to && p < nextContentPos)
    if (emptyPara !== undefined) {
      const end = emptyPara + state.lineBreak.length * 2
      if (end <= nextContentPos) {
        view.dispatch({
          changes: { from: emptyPara, to: end },
          selection: EditorSelection.cursor(line.to),
          scrollIntoView: true,
          userEvent: 'delete'
        })
        return true
      }
    }
  }

  if (n <= state.doc.lines) {
    const next = state.doc.line(n)
    const kind = bodyLineKind(state, next)
    if (kind !== 'plain' && kind !== 'heading') return false
    // 紧挨着的一行且是正文 = 同一段里的软换行,不是分段;标题本身是块边界,
    // 贴着上一段也照并(与行首退格并标题的结果一致)。
    if (n === line.number + 1 && kind !== 'heading') return false
    let markerLen = 0
    if (kind === 'heading') {
      const m = /^#{1,6}(?:[ \t]+|$)/.exec(next.text)
      if (!m) return false
      markerLen = m[0].length
    }
    view.dispatch({
      changes: { from: line.to, to: next.from + markerLen },
      selection: EditorSelection.cursor(line.to),
      scrollIntoView: true,
      userEvent: 'delete'
    })
    return true
  }

  // 文末只剩空行:只收回回车建出来的空段落(和行首退格的判断一致),
  // 文件带进来的结尾空行不动
  const targetPos = getEmptyParagraphs(state).find(p => p > line.to)
  if (targetPos === undefined) return false
  const target = state.doc.lineAt(targetPos)
  view.dispatch({
    changes: { from: line.to, to: target.to },
    selection: EditorSelection.cursor(line.to),
    scrollIntoView: true,
    userEvent: 'delete'
  })
  return true
}

/**
 * Shift+回车 = 段内换行。源码写成硬换行(行尾反斜杠 + 换行),别的编辑器
 * 渲染成同一段里的一次换行;iMark 里两行仍是同一个段落(行间距,不是段间距)。
 * 不用「行尾两个空格」的写法:保存/格式化工具经常顺手把行尾空白删掉,
 * 硬换行会悄悄退化成段内软换行。
 *
 * 列表项 / 引用里要留在原来的容器里:把容器前缀复制到下一行(列表换成等宽
 * 缩进,引用保留 `> `),否则下一行会掉出列表或引用。
 *
 * 代码块 / 标题行没有「段内」可言,只插普通换行;正文空行上则什么都不做 ——
 * 空行没有内容可断,再补一条换行只会多出一条空行,之后输入的字被推下去,
 * 看起来像另起了一段。
 *
 * 块级公式的开头行例外:光标在 `$$` 前面时还没进入公式内容,按正文行首处理,
 * 补硬换行标记而不是把普通换行塞进公式里(否则只会把公式整体往下挪)。
 */
export function insertHardBreak(view: EditorView): boolean {
  if (isImeComposing()) return false
  const state = view.state
  const sel = state.selection
  if (sel.ranges.length > 1 || !sel.main.empty) return false
  const pos = sel.main.head
  const line = state.doc.lineAt(pos)
  const node = nodeAtLineStart(state, line)
  const atMathStart = atMathBlockStart(state, line, pos)
  const plainBlock =
    hasAncestor(node, HEADING_NODES) ||
    (hasAncestor(node, ATOMIC_BLOCKS) && !atMathStart) ||
    codeBlockCovering(state, pos) !== null
  if (!plainBlock && !/\S/.test(line.text)) return true
  const insert = plainBlock ? state.lineBreak : '\\' + state.lineBreak + continuationPrefix(line.text)
  // 行首 Shift+回车:硬换行标记要留在新行的**行尾**,光标放在标记之前。
  // 否则用户上移/回落新行一输入,字符就接在反斜杠后面,标记变成正文里可见的
  // `\啊`(它不是行尾了,藏标记的规则也就管不到)。
  const caret = pos === line.from && !plainBlock ? pos : pos + insert.length
  view.dispatch({
    changes: { from: pos, insert },
    selection: EditorSelection.cursor(caret),
    scrollIntoView: true,
    userEvent: 'input',
    annotations: hardBreak.of(true)
  })
  return true
}

/**
 * 光标所在行在 Markdown 结构里算什么。
 *
 * plain 是正文段落行(含列表下面没带标记的懒续行),heading 是标题行,
 * blank 是段落之间的空行;代码 / 表格 / 公式 / HTML 块 / 分隔线、引用里的人
 * 任何一行、列表标记行、缩进行都算 other,回车交给原有命令。
 */
/**
 * 光标是否在块级公式的开头行、且停在开标记之前?
 *
 * MathBlock 是原子块,普通回车会被当成「公式内换行」;但光标在 `$$` 前面时
 * 其实还没进入公式内容,应该像普通段落行首一样在公式上面起一个新段。
 */
function atMathBlockStart(state: EditorState, line: Line, pos: number): boolean {
  if (pos !== line.from) return false
  let node: SyntaxNode | null = nodeAtLineStart(state, line)
  while (node && node.name !== 'MathBlock') node = node.parent
  // MathBlock 从这一行开始(而不是光标落在公式中间的某一行)
  return !!node && node.from >= line.from && node.from <= line.to
}

function bodyLineKind(state: EditorState, line: Line): 'plain' | 'heading' | 'blank' | 'other' {
  const node = nodeAtLineStart(state, line)
  if (hasAncestor(node, ATOMIC_BLOCKS) || codeBlockCovering(state, line.from)) return 'other'
  if (!/\S/.test(line.text)) return 'blank'
  // 引用:行首带 `>`,或者是引用里的懒续行(祖先里有 Blockquote)
  if (/^[ \t]*>/.test(line.text) || hasAncestor(node, QUOTE_NODES)) return 'other'
  // 列表标记行(列表项之间的回车由 markdownKeymap 负责)。
  // 标记后面必须已经有空格 / Tab:单敲的 `-` / `1.` 按正文显示,回车也该分段,
  // 不能交给列表续写命令(那样只会在同一段里换一行)。
  if (/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]/.test(line.text)) return 'other'
  // 缩进行:缩进代码块已经排除,剩下的是列表 / 引用的续行
  if (/^[ \t]/.test(line.text)) return 'other'
  if (hasAncestor(node, HEADING_NODES)) return 'heading'
  return 'plain'
}

/** 行首第一个非空白字符处的语法节点;整行空白时取行首 */
function nodeAtLineStart(state: EditorState, line: Line): SyntaxNode | null {
  const offset = line.text.search(/\S/)
  return syntaxTree(state).resolveInner(line.from + (offset < 0 ? 0 : offset), 1)
}

/** 这一行所属的顶层块的节点名(不在顶层块里时返回 null) */
function topBlockNameAt(state: EditorState, line: Line): string | null {
  let node: SyntaxNode | null = nodeAtLineStart(state, line)
  while (node && node.parent && node.parent.name !== 'Document') node = node.parent
  return node && node.parent?.name === 'Document' ? node.name : null
}

/** 行末自结束、后面可直接接新段落的块(围栏 / 公式 / 表格 / 分隔线 / HTML) */
function isSelfEndingBlockAt(state: EditorState, line: Line): boolean {
  const name = topBlockNameAt(state, line)
  return (
    name === 'FencedCode' ||
    name === 'CodeBlock' ||
    name === 'MathBlock' ||
    name === 'Table' ||
    name === 'HorizontalRule' ||
    name === 'HTMLBlock'
  )
}

/** 末尾还能继续接字的容器块(引用 / 列表) */
function isContainerBlockAt(state: EditorState, line: Line): boolean {
  const name = topBlockNameAt(state, line)
  return name === 'Blockquote' || name === 'BulletList' || name === 'OrderedList'
}

function hasAncestor(node: SyntaxNode | null, names: ReadonlySet<string>): boolean {
  for (let cur = node; cur; cur = cur.parent) if (names.has(cur.name)) return true
  return false
}

/**
 * 段内换行后下一行的行首前缀。
 *
 * 引用标记原样保留(可以多层);列表标记换成内容列的等宽空格,下一行仍是
 * 同一项的内容;普通缩进行保留缩进。懒续行 / 正文返回空串。
 */
function continuationPrefix(text: string): string {
  let i = 0
  let quote = ''
  for (;;) {
    const m = /^[ \t]*>[ \t]?/.exec(text.slice(i))
    if (!m) break
    quote += m[0]
    i += m[0].length
  }
  const rest = text.slice(i)
  const list = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/.exec(rest)
  if (list) {
    const contentCol = i + list[0].length
    return quote + ' '.repeat(Math.max(0, contentCol - quote.length))
  }
  if (quote) return quote
  return /^[ \t]*/.exec(text)![0]
}

export function toggleTaskList(view: EditorView): boolean {
  return toggleLinePrefix(view, 'task')
}
export function toggleBlockQuote(view: EditorView): boolean {
  return toggleLinePrefix(view, 'quote')
}

// ---------- 标题 ----------

export function setHeading(view: EditorView, level: number): boolean {
  const state = view.state
  const sel = state.selection.main
  const fromLine = state.doc.lineAt(sel.from).number
  const toLine = state.doc.lineAt(sel.to).number
  const changes: ChangeSpec[] = []
  let touched = false

  for (let n = fromLine; n <= toLine; n++) {
    const line = state.doc.line(n)
    const m = /^(\s*)(#{1,6}\s+)?/.exec(line.text)!
    const indentEnd = line.from + m[1].length
    const currentLevel = m[2] ? m[2].trim().length : 0
    const target = level === 0 || currentLevel === level ? '' : `${'#'.repeat(level)} `
    if ((m[2] ?? '') !== target) {
      changes.push({ from: indentEnd, to: indentEnd + (m[2]?.length ?? 0), insert: target })
      touched = true
    }
  }
  if (!touched) return false
  view.dispatch({ changes, scrollIntoView: true })
  return true
}

// ---------- 插入类 ----------

export function insertCodeBlock(view: EditorView): boolean {
  const state = view.state
  const sel = state.selection.main
  const text = state.sliceDoc(sel.from, sel.to)
  const insert = '```\n' + text + (text === '' || text.endsWith('\n') ? '' : '\n') + '```\n'
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert },
    selection: EditorSelection.cursor(sel.from + 4),
    scrollIntoView: true
  })
  return true
}

/**
 * 围栏行尾回车:把「刚敲出来的半个代码块 / 公式块」一次性补完整。
 *
 * 在空行上敲 ``` 时,CommonMark 立刻把后面所有内容都读成代码;敲 `$$` 时
 * 块解析器同样会吞到文档末尾 —— 光标还在开标记行上,下面的正文却已经变成
 * 块内容。这里在回车时补一条空行和收尾标记(``` / $$ / \]),块里只留一行
 * 可写的空行,后面的内容仍是正文。
 *
 * 只对 pendingFence.ts 记下的「刚敲出来的开标记行」生效,而且光标必须还在
 * 行尾:已有代码块 / 公式块的开围栏行、闭合围栏行、光标停在行中间,回车都
 * 照常断行——在已有开标记上回车不该凭空多出一条闭合标记。
 *
 * 这里刻意不要求语法树里围栏「未闭合」:笔记下方可能本来就有一条没写完的
 * 围栏,新敲的这条会和它配成对,树看到的是已闭合的块。用户要的是在光标处
 * 新建一个空代码块,不该和远处那条围栏扯上关系。
 */
interface FenceOpener {
  /** 开标记原文(` ``` ` / `$$` / `\[`) */
  fence: string
  /** 回车补全时要写回的收尾标记(``` 与 $$ 同形,\[ 要写成 \]) */
  close: string
  /** 开标记前面的容器前缀(缩进 / `> ` / `- `) */
  prefix: string
}

function fenceAtLineStart(state: EditorState, line: Line): FenceOpener | null {
  let found: FenceOpener | null = null
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter(ref) {
      if (ref.name === 'FencedCode') {
        const first = ref.node.firstChild
        // 开围栏必须在这一行上;块从上一行开始时,这一行是代码正文
        if (!first || first.name !== 'CodeMark' || first.from < line.from) return false
        const fence = state.sliceDoc(first.from, first.to)
        found = { fence, close: fence, prefix: state.sliceDoc(line.from, first.from) }
        return false
      }
      if (ref.name === 'MathBlock') {
        const first = ref.node.firstChild
        // 与代码围栏同理:块从更早的行开始时,这一行已经是公式体内
        if (!first || first.name !== 'MathMark' || first.from < line.from) return false
        const fence = state.sliceDoc(first.from, first.to)
        found = {
          fence,
          close: fence === '\\[' ? '\\]' : fence,
          prefix: state.sliceDoc(line.from, first.from)
        }
        return false
      }
      return undefined
    }
  })
  if (found) return found
  // 未闭合的 $$ / \[ 已不再产出 MathBlock 节点(见 math.ts),按行文本兜底识别
  const match = /^((?:[ \t]*(?:>\s*|[-*+]\s+|\d+[.)]\s+))*[ \t]*)(\$\$|\\\[)[ \t]*$/.exec(
    line.text
  )
  if (!match) return null
  const fence = match[2]!
  return {
    fence,
    close: fence === '\\[' ? '\\]' : fence,
    prefix: match[1]!
  }
}

/**
 * 补出来的空行和闭合围栏要用的行首前缀。
 *
 * 顶栏围栏(只带缩进)一律顶格:闭合围栏允许 0–3 空格,空行更不该平白往代码
 * 里塞两个空格。引用 / 列表里的围栏必须留在容器里:引用标记原样保留,列表标记
 * 换成等宽空格(与内容列对齐),否则新行会掉出容器,围栏也闭合不到块里。
 */
function fencePrefix(prefix: string): string {
  return /^\s*$/.test(prefix) ? '' : prefix.replace(/[^\s>]/g, ' ')
}

/**
 * ```mermaid 的回车补全:在开围栏与光标空行之间插入 Mermaid frontmatter。
 *
 * 只有 Advanced Edit 启用且打开「Mermaid 自动注入 frontmatter」时返回内容；字号
 * 也来自同一份设置。字号用 frontmatter 的 config.themeVariables 设置，
 * 同时关掉 markdown 自动换行并放宽流程图节点宽度，让英文标签保持在一行内；
 * minNodeWidth 与应用全局默认一致（见 services/mermaid.ts），避免判断菱形被
 * Mermaid 默认的 120px 最小标签宽度撑大。
 * 返回 null 时沿用原来的空块补全。
 */
function mermaidFrontmatterLines(line: Line, opener: FenceOpener): string[] | null {
  const config = fenceToolsConfig()
  if (!config.enabled || !config.mermaidInit) return null
  const rest = line.text.slice(opener.prefix.length)
  if (!rest.startsWith(opener.fence)) return null
  const info = rest.slice(opener.fence.length).trim()
  if (!info) return null
  const language = info.split(/\s+/)[0]?.toLowerCase()
  if (language !== 'mermaid') return null
  return [
    '---',
    'config:',
    '  themeVariables:',
    `    fontSize: "${config.mermaidFontSize}px"`,
    '  markdownAutoWrap: false',
    '  flowchart:',
    '    wrappingWidth: 10000',
    `    minNodeWidth: ${MERMAID_MIN_NODE_WIDTH}`,
    '---'
  ]
}

export function completeFenceOnEnter(view: EditorView): boolean {
  if (isImeComposing()) return false
  const state = view.state
  const sel = state.selection
  // 多光标 / 有选区:交给默认回车,别替用户决定在哪儿补围栏
  if (sel.ranges.length > 1 || !sel.main.empty) return false
  const pos = sel.main.head
  const line = state.doc.lineAt(pos)
  if (pos !== line.to) return false
  // 只认刚敲出来、光标还停着的围栏行(见 pendingFence.ts)
  if (getPendingFence(state) !== line.from || !pendingFenceCanComplete(state)) return false
  const opener = fenceAtLineStart(state, line)
  if (!opener) return false
  const prefix = fencePrefix(opener.prefix)
  const frontmatter = mermaidFrontmatterLines(line, opener)
  if (frontmatter) {
    /*
     * ```mermaid 的块里先写 frontmatter,再留一条空行给图表正文:
     *   开围栏 / --- … --- / ▮ / 闭合围栏
     * 光标落在 frontmatter 下面那条空行上,用户直接开始写流程图。
     */
    const block = frontmatter.map(text => `${prefix}${text}`).join('\n')
    const insert = `\n${block}\n${prefix}\n${prefix}${opener.close}`
    view.dispatch({
      changes: { from: pos, insert },
      selection: EditorSelection.cursor(pos + 1 + block.length + 1 + prefix.length),
      scrollIntoView: true,
      userEvent: 'input'
    })
    return true
  }
  const insert = `\n${prefix}\n${prefix}${opener.close}`
  view.dispatch({
    changes: { from: pos, insert },
    // 光标落在开围栏和闭合围栏中间的那条空行上
    selection: EditorSelection.cursor(pos + 1 + prefix.length),
    scrollIntoView: true,
    userEvent: 'input'
  })
  return true
}

export function insertHorizontalRule(view: EditorView): boolean {
  const state = view.state
  const line = state.doc.lineAt(state.selection.main.to)
  view.dispatch({
    changes: { from: line.to, insert: '\n\n---\n\n' },
    selection: EditorSelection.cursor(line.to + 7),
    scrollIntoView: true
  })
  return true
}

export function insertLink(view: EditorView): boolean {
  return insertLinkLike(view, '[', ']($0)', 'https://')
}

export function insertImage(view: EditorView): boolean {
  return insertLinkLike(view, '![', ']($0)', 'https://')
}

/**
 * 插入链接/图片并选中 URL 占位文本。
 * $0 表示 URL 占位:生成 `[label](url)`,选中 url 部分。
 */
function insertLinkLike(view: EditorView, head: string, tail: string, urlPlaceholder: string): boolean {
  const state = view.state
  const sel = state.selection.main
  const label = state.sliceDoc(sel.from, sel.to) || '链接'
  const insert = head + label + tail.replace('$0', urlPlaceholder)
  // head + label 之后,跳过 tail 中 $0 之前的字符(如 '(',得到 URL 起始位置
  const urlStart = sel.from + head.length + label.length + tail.indexOf('$0')
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert },
    selection: EditorSelection.range(urlStart, urlStart + urlPlaceholder.length),
    scrollIntoView: true
  })
  return true
}

// ---------- 菜单命令分发 ----------

export function runFormatCommand(view: EditorView, id: MenuCommandId): void {
  view.focus()
  switch (id) {
    case 'format:bold':
      toggleBold(view)
      break
    case 'format:italic':
      toggleItalic(view)
      break
    case 'format:strike':
      toggleStrikethrough(view)
      break
    case 'format:inline-code':
      toggleInlineCode(view)
      break
    case 'format:code-block':
      insertCodeBlock(view)
      break
    case 'format:quote':
      toggleBlockQuote(view)
      break
    case 'format:bullet-list':
      toggleBulletList(view)
      break
    case 'format:ordered-list':
      toggleOrderedList(view)
      break
    case 'format:task-list':
      toggleTaskList(view)
      break
    case 'format:hr':
      insertHorizontalRule(view)
      break
    case 'format:h1':
      setHeading(view, 1)
      break
    case 'format:h2':
      setHeading(view, 2)
      break
    case 'format:h3':
      setHeading(view, 3)
      break
    case 'format:h4':
      setHeading(view, 4)
      break
    case 'format:h5':
      setHeading(view, 5)
      break
    case 'format:h6':
      setHeading(view, 6)
      break
    case 'format:plain':
      setHeading(view, 0)
      break
    case 'format:link':
      insertLink(view)
      break
    case 'format:image':
      insertImage(view)
      break
    default:
      break
  }
}

// ---------- 全选 ----------

/**
 * 覆盖这一行的代码块节点(FencedCode / 缩进 CodeBlock)。
 *
 * 按行遍历而不是只看光标位置:缩进代码块的节点从第 5 列才开始,
 * 光标停在行首那 4 个空格里时 resolveInner 找不到它(和 codeIndent 同一个原因)。
 */
function codeBlockCovering(state: EditorState, pos: number): SyntaxNode | null {
  const line = state.doc.lineAt(pos)
  let found: SyntaxNode | null = null
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter(ref) {
      if (ref.name === 'FencedCode' || ref.name === 'CodeBlock') {
        found = ref.node
        return false
      }
      return undefined
    }
  })
  return found
}

/**
 * 代码块正文的范围。
 *
 * 围栏块:只取 CodeText 子节点 —— 围栏行本身,以及引用 / 列表的容器前缀
 * (`> ` / `- `)都不算正文,和右上角复制按钮取的是同一段源码
 * (见 wysiwyg/rules.ts 的 readCodeSource)。
 * 缩进块:选整行(含行首的 4 个空格),复制出去仍是合法的缩进代码块。
 */
function codeContentRange(state: EditorState, block: SyntaxNode): { from: number; to: number } | null {
  if (block.name === 'CodeBlock') {
    return { from: state.doc.lineAt(block.from).from, to: state.doc.lineAt(block.to).to }
  }
  let from = -1
  let to = -1
  for (let child = block.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'CodeText') continue
    if (from < 0) from = child.from
    to = child.to
  }
  return from < 0 ? null : { from, to }
}

/**
 * Ctrl+A:光标 / 选区在代码块里时,永远只选这一块代码(重复按也不扩大)。
 * 要选整篇得先把光标移出代码块。
 *
 * 不在代码块里返回 false,全选行为完全交给默认 keymap。
 */
export function selectAllInCodeBlock(view: EditorView): boolean {
  const state = view.state
  // 多光标:按常规全选处理,别只改主选区
  if (state.selection.ranges.length > 1) return false
  const sel = state.selection.main
  const block = codeBlockCovering(state, sel.from)
  if (!block) return false
  // 选区另一头已经跨出这个代码块(例如上一次已是整篇):交给整篇全选
  const tail = codeBlockCovering(state, sel.to)
  if (!tail || tail.from !== block.from || tail.to !== block.to) return false
  const content = codeContentRange(state, block)
  if (!content) return false
  // 已经正好选中这块:不重复派发事务,直接吃掉这次按键
  if (sel.from === content.from && sel.to === content.to) return true
  view.dispatch({
    selection: { anchor: content.from, head: content.to },
    scrollIntoView: true,
    userEvent: 'select'
  })
  return true
}

/**
 * 覆盖这一行的块级公式节点(MathBlock / 段落里的 DisplayMath)。
 *
 * 按行遍历而不是只 resolveInner:MathBlock 的节点从行首标记之后开始
 * (引用 / 列表里还隔着容器前缀),光标停在 `> ` 或列表缩进里时
 * resolveInner 会先落在容器的其他节点上。DisplayMath 可能只占一行的一段,
 * 所以要求光标确实落在节点区间内。
 */
function mathBlockCovering(state: EditorState, pos: number): SyntaxNode | null {
  const line = state.doc.lineAt(pos)
  let found: SyntaxNode | null = null
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter(ref) {
      if (ref.name === 'MathBlock') {
        // 行首块级公式:整行都属于它,容器前缀里也算
        found = ref.node
        return false
      }
      if (ref.name === 'DisplayMath' && ref.from <= pos && pos <= ref.to) {
        found = ref.node
        return false
      }
      return undefined
    }
  })
  return found
}

/**
 * 公式源码(不含定界符)的范围。
 *
 * MathBlock 每行一个 MathContent,开标记所在行的片段可能为空(`$$\n...`),
 * 收标记所在行的片段也可能为空(`...\n$$`)。首尾的空片段要跳过,否则选出
 * 来的正文会多出一头一尾的换行。中间的空行属于公式体,不额外处理。
 */
function mathSelectRange(node: SyntaxNode): { from: number; to: number } | null {
  let first: SyntaxNode | null = null
  let last: SyntaxNode | null = null
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'MathContent' || child.to <= child.from) continue
    if (!first) first = child
    last = child
  }
  return first && last ? { from: first.from, to: last.to } : null
}

/**
 * Ctrl+A:光标 / 选区在块级公式里时,选中公式源码(不含 `$$` / `\[` 定界符,
 * 与代码块全选一致),重复按也不扩到整篇。
 *
 * 只处理块级公式(MathBlock / DisplayMath);行内 `$...$` 不拦,否则在
 * 普通段落里按全选会意外只选中公式。不在公式里返回 false。
 */
export function selectAllInMathBlock(view: EditorView): boolean {
  const state = view.state
  if (state.selection.ranges.length > 1) return false
  const sel = state.selection.main
  const block = mathBlockCovering(state, sel.from)
  if (!block) return false
  // 选区另一头已经跨出这个公式(例如上一次已是整篇):交给整篇全选
  const tail = mathBlockCovering(state, sel.to)
  if (!tail || tail.from !== block.from || tail.to !== block.to) return false
  const content = mathSelectRange(block)
  if (!content) return false
  if (sel.from === content.from && sel.to === content.to) return true
  view.dispatch({
    selection: { anchor: content.from, head: content.to },
    scrollIntoView: true,
    userEvent: 'select'
  })
  return true
}

/** 编辑器里的「选当前块」:代码块优先,其次块级公式 */
export function selectAllInBlock(view: EditorView): boolean {
  return selectAllInCodeBlock(view) || selectAllInMathBlock(view)
}

/** 菜单「全选」:编辑器拿着焦点时先按块选,其余情况用 CM 的整篇全选 */
export function selectAllSmart(view: EditorView): void {
  if (selectAllInBlock(view)) return
  selectAll(view)
}
