import {
  EditorSelection,
  type EditorState,
  type Extension,
  type SelectionRange
} from '@codemirror/state'
import { EditorView, type ViewUpdate } from '@codemirror/view'

/**
 * 双击选词:只选当前这一种文字里的连续单词,不把相邻的中文/西文连在一起。
 *
 * CodeMirror 默认的 groupAt 按 `\p{Alphabetic}` 给字符分类,中文和拉丁字母
 * 同属 Word 类别。中英混排又没有空格时(例如「ControllerInterfaceBase和
 * LifecycleNode都继承LifecycleNodeInterface」),双击英文单词会把整段连着的
 * 中英文一起选中。这里把 CJK 字符单独当成一类,双击哪类字符就只选哪一类的
 * 连续段落;标点、空白仍按原样成段选中。
 */

const CJK_CHAR =
  /[\u2E80-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF\u{20000}-\u{2FA1F}]/u
const WORD_CHAR = /[\p{L}\p{N}_]/u

type CharKind = 'cjk' | 'word' | 'space' | 'other'

function kindOf(ch: string): CharKind {
  if (!/\S/.test(ch)) return 'space'
  if (CJK_CHAR.test(ch)) return 'cjk'
  if (WORD_CHAR.test(ch)) return 'word'
  return 'other'
}

/** 与 CodeMirror 的 groupAt 同义,但中文与其它字母分成两类 */
function wordGroupAt(state: EditorState, pos: number, bias: 1 | -1): SelectionRange {
  const line = state.doc.lineAt(pos)
  if (line.length === 0) return EditorSelection.cursor(pos)
  const local = Math.min(Math.max(pos - line.from, 0), line.length)
  if (local === 0) bias = 1
  else if (local === line.length) bias = -1
  const chars = Array.from(line.text)
  const offsets: number[] = [0]
  for (const ch of chars) offsets.push(offsets[offsets.length - 1]! + ch.length)
  let index = 0
  if (bias < 0) {
    while (index < chars.length - 1 && offsets[index + 1]! < local) index++
  } else {
    while (index < chars.length - 1 && offsets[index + 1]! <= local) index++
  }
  const kind = kindOf(chars[index]!)
  let from = index
  let to = index + 1
  while (from > 0 && kindOf(chars[from - 1]!) === kind) from--
  while (to < chars.length && kindOf(chars[to]!) === kind) to++
  return EditorSelection.undirectionalRange(
    line.from + offsets[from]!,
    line.from + offsets[to]!
  )
}

function wordSelectionStyle(view: EditorView, event: MouseEvent): {
  get: (event: MouseEvent, extend: boolean, multiple: boolean) => EditorSelection
  update: (update: ViewUpdate) => void
} | null {
  // 只接管双击;三击选行等仍交给 CodeMirror 默认逻辑
  if (event.detail !== 2) return null
  const start = view.posAndSideAtCoords(
    { x: event.clientX, y: event.clientY },
    false
  )
  if (!start) return null
  let startPos = start.pos
  let startAssoc = start.assoc
  let startSel = view.state.selection
  return {
    update(update) {
      if (update.docChanged) {
        startPos = update.changes.mapPos(startPos)
        startSel = startSel.map(update.changes)
      }
    },
    get(curEvent, extend, multiple) {
      const cur =
        view.posAndSideAtCoords({ x: curEvent.clientX, y: curEvent.clientY }, false) ?? {
          pos: startPos,
          assoc: startAssoc
        }
      let range = wordGroupAt(view.state, cur.pos, cur.assoc)
      if (startPos !== cur.pos && !extend) {
        const startRange = wordGroupAt(view.state, startPos, startAssoc)
        const from = Math.min(startRange.from, range.from)
        const to = Math.max(startRange.to, range.to)
        range =
          from < range.from
            ? EditorSelection.range(from, to, range.assoc)
            : EditorSelection.range(to, from, range.assoc)
      }
      if (extend) return startSel.replaceRange(startSel.main.extend(range.from, range.to, range.assoc))
      if (multiple) return startSel.addRange(range)
      return EditorSelection.create([range])
    }
  }
}

export function wordSelection(): Extension {
  return EditorView.mouseSelectionStyle.of(wordSelectionStyle)
}
