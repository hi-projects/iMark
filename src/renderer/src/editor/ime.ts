/**
 * 输入法组合状态的统一来源。
 *
 * CodeMirror 的 `view.composing` 在 keydown 时不一定已经置位;各命令自己判断
 * 容易漏。这里在 window 捕获阶段记录 composition 与 isComposing/keyCode 229,
 * 所有「按键类」交互统一问 `isImeComposing()`。
 */
let composing = false
let changedAt = 0
let installed = false

/**
 * compositionend 丢失时的收尾回调。
 *
 * 浏览器在某些情况下(焦点切换、DOM 被外部整体替换)不会补发 compositionend,
 * 组合态就永远停在 true;CodeMirror 会把之后的 keydown 全部当成「组合中」忽略,
 * 表现是回车 / Backspace 按了没反应。全局按键监听在捕获阶段先纠正状态,
 * 再让这次按键照常走命令。
 */
const staleListeners = new Set<() => void>()

/** 订阅「组合态已经僵死、刚被本次按键清掉」;返回取消订阅 */
export function onStaleComposition(listener: () => void): () => void {
  staleListeners.add(listener)
  return () => {
    staleListeners.delete(listener)
  }
}

function mark(on: boolean): void {
  composing = on
  changedAt = performance.now()
}

/**
 * 立即结束组合态(鼠标点进正文 / 编辑器重新获得焦点时用)。
 *
 * 这些动作发生时,浏览器里的输入法组合必然已经结束 —— 不管 compositionend
 * 有没有补发,都不该再让后续按键被当成「组合中」。和僵死检测不同,这里把
 * `changedAt` 拨到过去,下一枚按键立刻就能被处理。
 */
export function clearImeComposition(): void {
  if (!composing) return
  composing = false
  changedAt = 0
  for (const listener of staleListeners) {
    try {
      listener()
    } catch {
      /* 单个订阅者出错不能影响输入 */
    }
  }
}

/** 组合中(或刚刚结束的一小段时间:回车上屏的 keydown 可能早于 compositionend) */
export function isImeComposing(viewComposing = false): boolean {
  return viewComposing || composing || performance.now() - changedAt < 30
}

/** 全局安装一次;返回清理函数主要给测试/热重载用 */
export function installImeTracking(): () => void {
  if (installed) return () => {}
  installed = true
  const start = (): void => mark(true)
  const end = (): void => mark(false)
  const down = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229) {
      mark(true)
      return
    }
    /*
     * 非组合按键:组合早该结束了。留 30ms 宽限给「回车上屏的 keydown 早于
     * compositionend」这条路径;宽限之外还挂着组合态,就是 compositionend
     * 丢了,立刻清掉(把 changedAt 拨回过去,这枚按键马上就能被处理)。
     */
    if (composing && performance.now() - changedAt >= 30) clearImeComposition()
  }
  window.addEventListener('compositionstart', start, true)
  window.addEventListener('compositionend', end, true)
  window.addEventListener('keydown', down, true)
  return () => {
    installed = false
    window.removeEventListener('compositionstart', start, true)
    window.removeEventListener('compositionend', end, true)
    window.removeEventListener('keydown', down, true)
  }
}
