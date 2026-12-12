import { acceptCompletion, completionStatus } from '@codemirror/autocomplete'
import type { EditorView, KeyBinding } from '@codemirror/view'
import { insertCodeIndent } from './codeIndent'
import {
  completeFenceOnEnter,
  deleteEmptyListMarkup,
  deleteBlockStartBackward,
  deleteHardBreakBackward,
  deleteParagraphBreakForward,
  deleteParagraphBreakBackward,
  handleEnter,
  insertCodeBlock,
  insertHardBreak,
  insertHorizontalRule,
  insertImage,
  insertLink,
  selectAllInBlock,
  setHeading,
  toggleBlockQuote,
  toggleBold,
  toggleBulletList,
  toggleInlineCode,
  toggleItalic,
  toggleOrderedList,
  toggleStrikethrough,
  toggleTaskList
} from './commands'

/**
 * 编辑器兜底键位。原生菜单加速键会在 keydown 到达渲染层之前被拦截,
 * 这里主要作为菜单缺失场景的兜底;标点键同时绑定原始键与 shift 后的键名。
 */
/**
 * 补全弹窗开着的 Enter:先接受候选;如果光标还在刚敲出的围栏行尾,紧接着
 * 把代码块补全(插入闭合围栏 / Mermaid init)。
 *
 * 必须排在 completionKeymap 之前,否则 Enter 会被它先消费掉,用户选完
 * 语言还得再按一次回车才会出现代码块。
 */
export function acceptCompletionAndFinishFence(view: EditorView): boolean {
  if (completionStatus(view.state) !== 'active') return false
  if (!acceptCompletion(view)) return false
  completeFenceOnEnter(view)
  return true
}

export const editorKeymap: KeyBinding[] = [
  // Enter 统一入口:输入法 → 围栏补全 → 退出空列表 → 新段
  { key: 'Enter', run: handleEnter },
  // Shift+回车 = 段内换行(行尾反斜杠)
  { key: 'Shift-Enter', run: insertHardBreak },
  // 硬换行续行行首退格:把上一行末尾的 `\` 连同换行一起删掉,两行接回一行
  { key: 'Backspace', run: deleteHardBreakBackward },
  // 新段里退格:把「回车 = 新段」补出来的空行连同段落分隔一起删掉,光标回到上一段行尾
  { key: 'Backspace', run: deleteParagraphBreakBackward },
  // 新段里已经敲了字(标题等)再在行首退格:连同块标记一起并回上一段,别变成段内换行
  { key: 'Backspace', run: deleteBlockStartBackward },
  // 删除空列表项时别留下 CodeMirror 补的对齐空格(光标要顶格)
  { key: 'Backspace', run: deleteEmptyListMarkup },
  // 正文行尾 Delete:把下一段连同段落分隔一起收回,别让分段变成段内换行
  { key: 'Delete', run: deleteParagraphBreakForward },
  // 代码块里 Tab 插入空格(可在设置里选 2 / 4);其余位置不拦,Tab 仍用来切换焦点
  { key: 'Tab', run: insertCodeIndent },
  // 代码块 / 块级公式里 Ctrl+A 只选这一块(不扩到整篇;整篇全选在默认 keymap 里)
  { key: 'Mod-a', run: selectAllInBlock },
  { key: 'Mod-b', run: toggleBold },
  { key: 'Mod-i', run: toggleItalic },
  { key: 'Mod-e', run: toggleInlineCode },
  { key: 'Alt-Shift-5', run: toggleStrikethrough },
  { key: 'Alt-%', run: toggleStrikethrough },
  { key: 'Mod-Shift-k', run: insertCodeBlock },
  { key: 'Mod-Shift-q', run: toggleBlockQuote },
  { key: 'Mod-Shift-]', run: toggleBulletList },
  { key: 'Mod-}', run: toggleBulletList },
  { key: 'Mod-Shift-[', run: toggleOrderedList },
  { key: 'Mod-{', run: toggleOrderedList },
  { key: 'Mod-Shift-x', run: toggleTaskList },
  { key: 'Mod-Shift--', run: insertHorizontalRule },
  { key: 'Mod-_', run: insertHorizontalRule },
  { key: 'Mod-1', run: v => setHeading(v, 1) },
  { key: 'Mod-2', run: v => setHeading(v, 2) },
  { key: 'Mod-3', run: v => setHeading(v, 3) },
  { key: 'Mod-4', run: v => setHeading(v, 4) },
  { key: 'Mod-5', run: v => setHeading(v, 5) },
  { key: 'Mod-6', run: v => setHeading(v, 6) },
  { key: 'Mod-0', run: v => setHeading(v, 0) },
  { key: 'Mod-k', run: insertLink },
  { key: 'Mod-Shift-i', run: insertImage }
]
