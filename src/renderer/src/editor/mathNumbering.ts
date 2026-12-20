import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import type { ChangeSet, EditorState, Text } from '@codemirror/state'
import katex from 'katex'
import { mathSource } from './math'

/**
 * 全文统一的公式编号。
 *
 * KaTeX 的自动编号(align / gather 里的 (1)、(2)…)是 CSS 计数器做的:
 * .eqn-num::before 上 counter-increment: katexEqnNo,只在 body 上 reset 一次,
 * 之后按 DOM 里现存的 .eqn-num 顺序累加。编辑区是 CodeMirror WYSIWYG,
 * 只把视口放进 DOM —— 滚走的公式不入计数,同一篇文档滚一次编号就从头数。
 *
 * 所以编辑器里不再用 CSS 计数器,改为:按文档文本顺序算出每个块级公式的
 * 起始编号,渲染时把编号写进 .eqn-num(见 fillEquationNumbers)。
 * 编号规则直接采用 KaTeX 自己的判定 —— 哪些行编号(align / gather、
 * \nonumber、\tag)全由它决定,与导出侧完全一致,不必在这里复刻一套。
 * 导出 HTML 仍在同一个 DOM 里整篇渲染,CSS 计数器本来就连续,不受影响。
 */

/** tex → 该块里会自动编号的行数。编号只取决于 TeX 源码,按源码缓存 */
const countCache = new Map<string, number>()

function autoNumberedRows(tex: string): number {
  const hit = countCache.get(tex)
  if (hit !== undefined) return hit
  let count = 0
  try {
    const html = katex.renderToString(tex, {
      displayMode: true,
      throwOnError: false,
      output: 'html',
      trust: false
    })
    count = html.split('class="eqn-num"').length - 1
  } catch {
    count = 0
  }
  if (countCache.size > 2000) countCache.clear()
  countCache.set(tex, count)
  return count
}

export interface MathNumbering {
  /** MathBlock / DisplayMath 的起点 → 该块第一个自动编号 */
  starts: ReadonlyMap<number, number>
  /** 语法树是否已覆盖全文;false 时后面的块可能没算进来,调用方应安排重试 */
  complete: boolean
}

/** 只缓存完整结果:同一份 doc 上的重复调用(编辑区 + 浮动预览)共用一次扫描 */
let cachedDoc: Text | null = null
let cachedResult: MathNumbering = { starts: new Map(), complete: false }
/** 缓存结果里每个公式块的范围与起始编号(用于文档在公式之外变动时增量平移) */
let cachedBlocks: { from: number; to: number; startNo: number }[] = []

/**
 * 文档变化时尝试增量平移缓存的公式编号。
 *
 * 改动只要没碰到任何公式块内部,各块的自动编号行数就不变,只需要把各自
 * 位置按变更映射过去;命中时避免下一次重建再全文遍历语法树。碰到公式块
 * (包括同时在公式内部增删)就作废缓存,下次调用重新全文计算。
 */
export function mapMathNumberingCache(changes: ChangeSet, newDoc: Text): void {
  if (!cachedDoc || cachedDoc === newDoc || !cachedResult.complete) return
  let invalid = false
  const ranges: { from: number; to: number }[] = []
  changes.iterChangedRanges((fromA, toA) => ranges.push({ from: fromA, to: toA }))
  for (const block of cachedBlocks) {
    for (const r of ranges) {
      if (r.from === r.to) {
        if (r.from > block.from && r.from < block.to) {
          invalid = true
          break
        }
      } else if (r.from < block.to && r.to > block.from) {
        invalid = true
        break
      }
    }
    if (invalid) break
  }
  if (invalid) {
    cachedDoc = null
    cachedResult = { starts: new Map(), complete: false }
    cachedBlocks = []
    return
  }
  const starts = new Map<number, number>()
  cachedBlocks = cachedBlocks.map(block => {
    const from = changes.mapPos(block.from, 1)
    const to = changes.mapPos(block.to, -1)
    starts.set(from, block.startNo)
    return { from, to, startNo: block.startNo }
  })
  cachedDoc = newDoc
  cachedResult = { starts, complete: true }
}

/**
 * 全文块级公式的起始编号表。
 *
 * 全文解析办法与 outline.ts 的 extractOutline 相同(增量 ensureSyntaxTree,
 * 大文档多续两轮);遍历整棵语法树找公式块,不依赖视口。
 */
export function mathNumbering(state: EditorState): MathNumbering {
  if (cachedDoc === state.doc && cachedResult.complete) return cachedResult

  const len = state.doc.length
  let tree = ensureSyntaxTree(state, len, 100) ?? syntaxTree(state)
  for (let i = 0; i < 2 && tree.length < len; i++) {
    tree = ensureSyntaxTree(state, len, 100) ?? tree
  }

  const starts = new Map<number, number>()
  const blocks: { from: number; to: number; startNo: number }[] = []
  let next = 1
  tree.iterate({
    from: 0,
    to: tree.length,
    enter: node => {
      if (node.name !== 'MathBlock' && node.name !== 'DisplayMath') return
      starts.set(node.from, next)
      blocks.push({ from: node.from, to: node.to, startNo: next })
      next += autoNumberedRows(mathSource(state.doc, node.node))
    }
  })

  const result: MathNumbering = { starts, complete: tree.length >= len }
  if (result.complete) {
    cachedDoc = state.doc
    cachedResult = result
    cachedBlocks = blocks
  }
  return result
}

/**
 * 把该块的编号写进 KaTeX 产出的 .eqn-num,并给根节点挂上 cm-md-eqn-manual ——
 * editor.css 里据此把 ::before 的 CSS 计数器换成 attr(data-eqn-no)。
 * 没有自动编号的公式(没有 .eqn-num)原样返回。
 */
export function fillEquationNumbers(root: HTMLElement, startNo: number): void {
  const nums = root.querySelectorAll<HTMLElement>('.eqn-num')
  if (nums.length === 0) return
  nums.forEach((node, i) => {
    node.dataset.eqnNo = String(startNo + i)
  })
  root.classList.add('cm-md-eqn-manual')
}
