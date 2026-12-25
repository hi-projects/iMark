import {
  Annotation,
  ChangeSet,
  EditorState,
  StateEffect,
  StateField,
  Transaction
} from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import type { SyntaxNode } from '@lezer/common'

/**
 * 这次事务是「回车 = 新段」补出来的(见 commands.ts 的 breakAt)。
 *
 * 只有它会在光标落在空行上时留下空段落;方向键在空行之间移动、Shift+回车、
 * 代码块里回车都不算。
 */
export const paragraphBreak = Annotation.define<boolean>()

/**
 * 同 paragraphBreak,但**不**留下回车前的那条空行。
 *
 * 退出列表时,空项行会被删成空行,再在下面补一条分隔空行;前一条是结构
 * 分隔,不是用户的空段落,记下来会让列表后凭空多出一整行。
 */
export const paragraphBreakAfter = Annotation.define<boolean>()

/**
 * 这是 Shift+回车(段内硬换行)的事务。
 *
 * 硬换行也会把光标留在一行空行(续行)上,但它属于上一段的内容,不是用户
 * 想留下的空段落 —— 记下来会给续行挂上段间距和边界裁切,行盒跟着变。
 */
export const hardBreak = Annotation.define<boolean>()

/**
 * 回车创建、还空着的段落行首位置(升序)。没有空段落时是空数组。
 *
 * 「回车 = 新段」在源码里补出来的新段是一条空行。光标停上去时靠
 * caretOnGapLine 撑成整行;光标一离开,这条空行就和相邻的结构空行一起被
 * collapseBlankRuns 收紧成段间距,点击又会落进 `cm-md-block-gap` 的点击
 * 重定向 —— 第二段既看不见也点不回去,像是被第一段吞掉了。
 *
 * 所以**回车时**把光标落到的空行记下来(在空行上回车时,回车前那条空段落
 * 也一并留下:它也是一段)。这些行在渲染时继续按整行留出(见 rules 的
 * collapseBlankRuns / addGapBefore),点击和方向键也把它们当作正文落点。
 * 行里一旦有字、或者这一行被删掉,记录自动清掉。
 *
 * 刻意不从「光标离开空行」反推:方向键在结构空行(段间距)上会短暂停留,
 * 那样会把纯排版用的空行也记成段落,走一圈下来满屏都是「段内换行」。
 */
export const emptyParagraphsField = StateField.define<readonly number[]>({
  create: () => [],
  update(prev, tr) {
    const kept = new Set<number>()
    const add = (pos: number): void => {
      if (isBlankLineStart(tr.state, pos)) kept.add(pos)
    }
    // 旧记录跟着文档平移;行里已经有字 / 行被删掉 → 不再是空段落
    for (const pos of prev) add(tr.changes.mapPos(pos, -1))
    if (tr.annotation(paragraphBreak) === true) {
      const before = tr.startState.selection
      if (before.ranges.length === 1 && before.main.empty) {
        const line = tr.startState.doc.lineAt(before.main.head)
        // 在空行上回车:回车前这条空段落也要留下
        if (!/\S/.test(line.text)) add(tr.changes.mapPos(line.from, -1))
      }
      const after = tr.state.selection
      if (after.ranges.length === 1 && after.main.empty) {
        const line = tr.state.doc.lineAt(after.main.head)
        // 光标落在空行上:这是刚起的新空段落
        if (!/\S/.test(line.text)) add(line.from)
        // 在块 / 段的行首回车:光标按普通编辑器的习惯留在原来那一行的行首,
        // 新段是它上面那条空行 —— 换行插在光标前,光标没落上去也得记下来。
        // 不记的话它会被当成结构空行收紧成块间距,点击又被重定向到上一块,
        // 新段看着在那儿却点不进去(见 rules 的 collapseBlankRuns /
        // markHeadingSpaceBefore 与 build 的 gapLineClickAnchor)。
        //
        // 新空段落和光标行之间隔着一条**分隔空行**,所以空段落是光标上方第二条:
        //   TARGETS / 空分隔 / 空段落 / 空分隔 / 功能对照(光标)
        // 只记紧挨光标的那条会把分隔空行当成段落,用户往空段落里输入时反而
        // 和下一段并成同一段。
        // 前提是回车前光标就在行首:段中回车会把一行断成两行,光标同样落在
        // 新一行的行首,但上面那条空行只是段落分隔 —— 记成空段落会把段间距
        // 撑成整行(并段后在接缝处回车就能撞上)。
        else if (
          after.main.head === line.from &&
          line.number > 1 &&
          before.main.head === tr.startState.doc.lineAt(before.main.head).from
        ) {
          const above = tr.state.doc.line(line.number - 1)
          if (!/\S/.test(above.text)) {
            const para = line.number > 2 ? tr.state.doc.line(line.number - 2) : null
            add(para && !/\S/.test(para.text) ? para.from : above.from)
          }
        }
      }
    } else if (tr.annotation(paragraphBreakAfter) === true) {
      const after = tr.state.selection
      if (after.ranges.length === 1 && after.main.empty) {
        const line = tr.state.doc.lineAt(after.main.head)
        if (!/\S/.test(line.text)) add(line.from)
      }
    } else if (
      /*
       * 引用 / 列表的续写与退出交给 CodeMirror 的 markdown keymap,那些回车
       * 事务没有 paragraphBreak 标注。退出引用时它会把光标留在一条空行上:
       * 不记下来的话,光标一移开这条空行就被 collapseBlankRuns 收紧成结构
       * 空行 —— 用户刚按回车看到的空行"消失了"。
       *
       * 只认普通输入事务:粘贴 / 拖放、输入法组合、Shift+回车(硬换行)以及
       * 代码 / 公式块里的空行都不是用户想留下的空段落。
       */
      tr.docChanged &&
      tr.isUserEvent('input') &&
      !tr.isUserEvent('input.paste') &&
      !tr.isUserEvent('input.drop') &&
      !tr.isUserEvent('input.type.compose') &&
      tr.annotation(hardBreak) !== true
    ) {
      const after = tr.state.selection
      if (after.ranges.length === 1 && after.main.empty) {
        const line = tr.state.doc.lineAt(after.main.head)
        if (!/\S/.test(line.text) && !insideCodeLikeBlock(tr.state, line.from)) add(line.from)
      }
    }
    // 删除把光标所在行清空时,它又成了空段落(例如敲了 `-` 再删掉、
    // 或把整行正文删光)。只认删除事务:方向键移动、回车命令(比如退出列表
    // 时默认命令先删掉标记)都不会走到这里,免得把结构空行记成用户空段落。
    if (tr.docChanged && tr.isUserEvent('delete')) {
      const after = tr.state.selection
      if (after.ranges.length === 1 && after.main.empty) {
        const line = tr.state.doc.lineAt(after.main.head)
        // 代码块 / 公式块里的空行是块内容,不是用户空段落:记下来会让这一行
        // 额外拿到段落间距和裁切,下一次重绘时行盒缩回、光标跟着跳
        if (!/\S/.test(line.text) && !insideCodeLikeBlock(tr.state, line.from)) add(line.from)
      }
    }
    return [...kept].sort((a, b) => a - b)
  }
})

/**
 * 文档第一行行首回车会先只补一条换行(源码 `\nB`),让「按一次回车只出现一行」;
 * 新空段落和下面的内容之间还没有分隔空行。用户往这条空段落里输入内容时,
 * 在这里顺手在它下面补一条空行,变成 `X\n\nB`,保持两个段落互相独立 ——
 * 否则 `X\nB` 会被 Markdown 当成同一段,原段落的行盒 / 配对间距会跟着跳。
 *
 * 只处理「第一行为空、第二行已有内容」且这次输入后原第二行仍紧跟在下一行
 * 的结构;删除 / 拖放 / 撤销不触发,已有多行输入(粘贴)则在原内容前补空行。
 */
export const leadingBlankParagraphSeparator = EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged || !tr.isUserEvent('input')) return tr
  if (tr.isUserEvent('input.delete') || tr.isUserEvent('input.drop')) return tr
  const start = tr.startState
  if (start.doc.lines < 2) return tr
  const first = start.doc.line(1)
  if (/\S/.test(first.text)) return tr
  const oldSecond = start.doc.line(2)
  if (!/\S/.test(oldSecond.text)) return tr

  const newDoc = tr.newDoc
  const newFirst = newDoc.line(1)
  if (!/\S/.test(newFirst.text)) return tr
  // 原来第二行的行首在新文档里还在哪里:它必须落在一个有内容的行首,
  // 且上面一行也有内容(中间还没有空行分隔)
  const mapped = tr.changes.mapPos(oldSecond.from, 1)
  if (mapped > newDoc.length) return tr
  const target = newDoc.lineAt(mapped)
  if (target.from !== mapped || !/\S/.test(target.text)) return tr
  if (target.number < 2) return tr
  const prev = newDoc.line(target.number - 1)
  if (!/\S/.test(prev.text)) return tr

  const extra = ChangeSet.of({ from: mapped, insert: start.lineBreak }, newDoc.length)
  return start.update({
    changes: tr.changes.compose(extra),
    selection: tr.newSelection.map(extra),
    effects: StateEffect.mapEffects(tr.effects, extra),
    userEvent: tr.annotation(Transaction.userEvent) ?? undefined,
    scrollIntoView: tr.scrollIntoView,
    // 已在 filter 里改好,不再递归过一遍
    filter: false
  })
})

/** 行首位置 pos 真的是一行的行首,且整行只有空白 */
function isBlankLineStart(state: EditorState, pos: number): boolean {
  if (pos < 0 || pos > state.doc.length) return false
  const line = state.doc.lineAt(pos)
  return line.from === pos && !/\S/.test(line.text)
}

/**
 * pos 是否落在代码块 / 缩进代码 / 公式块里。
 *
 * 这些块里的空行是块内容,有自己的代码行装饰,不是「回车建出的空段落」。
 */
function insideCodeLikeBlock(state: EditorState, pos: number): boolean {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1)
  while (node) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'MathBlock') {
      return true
    }
    node = node.parent
  }
  return false
}

export function getEmptyParagraphs(state: EditorState): readonly number[] {
  return state.field(emptyParagraphsField, false) ?? []
}
