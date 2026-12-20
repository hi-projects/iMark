/**
 * 全局主题化 tooltip:接管界面里所有元素的 `title` 提示。
 *
 * 原生 `title` 弹出的白底黑字提示由 Chromium/系统绘制,不跟随应用主题(深色
 * 主题下尤其扎眼),字号和换行宽度也无法控制。这里在鼠标悬停 `[title]` 元素时
 * 接管:暂时移除 `title` 阻止原生提示弹出,改用应用自己的浮层展示同样的文字,
 * 鼠标离开或滚轮/点击时恢复 `title` 并收起。
 */
import { reactive } from 'vue'

export const appTooltip = reactive<{
  open: boolean
  text: string
  /** 锚点元素在视口里的矩形快照 */
  ax: number
  ay: number
  aw: number
  ah: number
}>({
  open: false,
  text: '',
  ax: 0,
  ay: 0,
  aw: 0,
  ah: 0
})

const SHOW_DELAY = 320

let showTimer: ReturnType<typeof setTimeout> | undefined
/** 待展示(还没显示)的锚点 */
let pendingAnchor: Element | null = null
let pendingText = ''
/** 当前正在展示的锚点与它被拿走前的 title 原文 */
let shownAnchor: Element | null = null
let shownTitle = ''

function clearShowTimer(): void {
  if (showTimer) {
    clearTimeout(showTimer)
    showTimer = undefined
  }
}

function restoreShownTitle(): void {
  if (shownAnchor && shownTitle) {
    shownAnchor.setAttribute('title', shownTitle)
  }
  shownAnchor = null
  shownTitle = ''
}

export function hideAppTooltip(): void {
  clearShowTimer()
  pendingAnchor = null
  pendingText = ''
  if (appTooltip.open) appTooltip.open = false
  appTooltip.text = ''
  restoreShownTitle()
}

function showAnchor(anchor: Element, text: string): void {
  if (!anchor.isConnected) return
  const rect = anchor.getBoundingClientRect()
  shownAnchor = anchor
  shownTitle = text
  // 移除属性,原生 title 提示就不会再弹出来
  anchor.removeAttribute('title')
  appTooltip.text = text
  appTooltip.ax = rect.left
  appTooltip.ay = rect.top
  appTooltip.aw = rect.width
  appTooltip.ah = rect.height
  appTooltip.open = true
}

function onMouseOver(e: MouseEvent): void {
  const target = e.target as Node | null
  if (!target) return
  // 还在当前/待展示锚点内部:保持现状
  if (shownAnchor && shownAnchor.contains(target)) return
  if (pendingAnchor && pendingAnchor.contains(target)) return

  const el = (target instanceof Element ? target : target.parentElement)?.closest('[title]') ?? null
  if (!el || el === shownAnchor || el === pendingAnchor) return

  const title = el.getAttribute('title')?.trim() ?? ''
  hideAppTooltip()
  if (!title) return
  pendingAnchor = el
  pendingText = title
  clearShowTimer()
  showTimer = setTimeout(() => {
    showTimer = undefined
    if (pendingAnchor !== el) return
    const text = pendingText
    pendingAnchor = null
    pendingText = ''
    showAnchor(el, text)
  }, SHOW_DELAY)
}

function onMouseOut(e: MouseEvent): void {
  const anchor = shownAnchor ?? pendingAnchor
  if (!anchor) return
  const related = e.relatedTarget as Node | null
  if (related && anchor.contains(related)) return
  // 鼠标移出的是锚点(或其子元素)才收起;在别处移动不影响
  const target = e.target as Node | null
  if (target && !anchor.contains(target)) return
  hideAppTooltip()
}

function onScroll(): void {
  hideAppTooltip()
}

function onPointerDown(): void {
  hideAppTooltip()
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Escape') hideAppTooltip()
}

function onWindowBlur(): void {
  hideAppTooltip()
}

export function initAppTooltip(): () => void {
  document.addEventListener('mouseover', onMouseOver, true)
  document.addEventListener('mouseout', onMouseOut, true)
  window.addEventListener('scroll', onScroll, true)
  document.addEventListener('mousedown', onPointerDown, true)
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('blur', onWindowBlur)
  return () => {
    hideAppTooltip()
    document.removeEventListener('mouseover', onMouseOver, true)
    document.removeEventListener('mouseout', onMouseOut, true)
    window.removeEventListener('scroll', onScroll, true)
    document.removeEventListener('mousedown', onPointerDown, true)
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('blur', onWindowBlur)
  }
}
