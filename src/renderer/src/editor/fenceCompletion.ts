/**
 * 代码围栏 info string 的语言补全（Advanced Edit）。
 *
 * 输入 ``` 之后再输入至少一个字母，按已输入的前缀弹出语言候选；候选表来自
 * Advanced Edit 设置里的「语言候选」。光标不在行尾、前缀为空、候选为空、
 * 或者这一行其实是某个代码块的正文时，一律不弹。
 *
 * 补全只替换 info string 里的语言前缀，不碰围栏标记本身。
 */

import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult
} from '@codemirror/autocomplete'
import { syntaxTree } from '@codemirror/language'
import type { EditorState, Extension } from '@codemirror/state'
import type { SyntaxNode } from '@lezer/common'
import { fenceToolsConfig } from './advancedEditConfig'

/** 行首（允许引用 / 列表容器前缀）的围栏标记 + 已输入的语言前缀 */
const FENCE_PREFIX =
  /^(?:[ \t]*(?:>\s*|[-*+]\s+|\d+[.)]\s+))*[ \t]*(?:`{3,}|~{3,})([A-Za-z0-9_+#.-]*)$/

/**
 * 这一行是不是某个更早开始的代码块的**正文**。
 *
 * 在已有代码块里输入 ```xx 时，这一行会被解析成代码正文，不该弹语言候选。
 * 开围栏行自己（FencedCode 从本行开始）不受影响；语法树还没跟上时按「不是」
 * 处理，正则已经限定了行首围栏的形状。
 */
function isInsideEarlierBlock(state: EditorState, lineFrom: number): boolean {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(lineFrom + 1, 1)
  while (node) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
      return state.doc.lineAt(node.from).from < lineFrom
    }
    if (node.name === 'Document') break
    node = node.parent
  }
  return false
}

export function fenceLanguageSource(context: CompletionContext): CompletionResult | null {
  const config = fenceToolsConfig()
  if (!config.enabled || !config.completion || config.languages.length === 0) return null

  const { state, pos } = context
  const line = state.doc.lineAt(pos)
  // 只在行尾触发：从别处点回行中间时，弹窗反而挡住正文
  if (pos !== line.to) return null

  const match = FENCE_PREFIX.exec(state.sliceDoc(line.from, pos))
  if (!match) return null
  const prefix = match[1] ?? ''
  // 至少输入一个字符才弹；只敲 ``` 时不打扰
  if (prefix.length === 0) return null
  if (isInsideEarlierBlock(state, line.from)) return null

  const lower = prefix.toLowerCase()
  const matches = config.languages.filter(language => language.toLowerCase().startsWith(lower))
  /*
   * 已经完整输入某个语言、而且没有别的候选时不再弹：让下一次 Enter 直接
   * 去补全围栏（```mermaid⏎ 应该马上去插入 init，而不是先被弹窗吃掉一次
   * 回车、再按一次才生效）。有别的候选时仍然列出，方便改选更长的语言。
   */
  if (matches.length === 1 && matches[0]!.toLowerCase() === lower) return null
  if (matches.length === 0) return null

  const options: Completion[] = matches.map(language => ({
    label: language,
    type: 'keyword'
  }))
  return {
    from: pos - prefix.length,
    to: pos,
    options
  }
}

/** 装进编辑器的补全扩展；语言候选 / 开关都按查询时的配置现读 */
export function fenceLanguageCompletion(): Extension {
  return autocompletion({
    override: [fenceLanguageSource],
    activateOnTyping: true,
    /*
     * 关掉 autocompletion 自带的最高优先级键位:它的 Enter 会先把候选
     * 接受掉,我们的「接受后顺手补全围栏」就轮不到了。键位统一由
     * setup.ts 里我们自己排的 completionKeymap 处理。
     */
    defaultKeymap: false
  })
}
