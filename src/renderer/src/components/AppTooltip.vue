<script setup lang="ts">
/**
 * 全局主题化 tooltip 的展示层:读取 appTooltip 状态并贴到锚点下方/上方。
 * 鼠标事件由 services/appTooltip 统一接管所有 `[title]` 元素。
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { appTooltip, initAppTooltip } from '../services/appTooltip'

const tipEl = ref<HTMLElement | null>(null)
const style = ref<Record<string, string>>({ visibility: 'hidden' })

const GAP = 6
const EDGE = 8
const MAX_WIDTH = 320

let off: (() => void) | null = null

function place(): void {
  const el = tipEl.value
  if (!el || !appTooltip.open) return
  const { width, height } = el.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const anchorLeft = appTooltip.ax
  const anchorRight = appTooltip.ax + appTooltip.aw
  const anchorTop = appTooltip.ay
  const anchorBottom = appTooltip.ay + appTooltip.ah

  let left = anchorLeft + appTooltip.aw / 2 - width / 2
  left = Math.min(Math.max(EDGE, left), Math.max(EDGE, vw - width - EDGE))
  const below = anchorBottom + GAP
  const above = anchorTop - GAP - height
  const useAbove = below + height > vh - EDGE && above >= EDGE
  const top = useAbove ? above : Math.min(below, Math.max(EDGE, vh - height - EDGE))

  // 尽量靠锚点水平居中;左右空间不够时贴边(仍以 left 定位)
  void anchorRight
  style.value = {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
    maxWidth: `${Math.min(MAX_WIDTH, vw - EDGE * 2)}px`,
    visibility: 'visible'
  }
}

watch(
  () => [appTooltip.open, appTooltip.text, appTooltip.ax, appTooltip.ay, appTooltip.aw, appTooltip.ah],
  async () => {
    if (!appTooltip.open) {
      style.value = { visibility: 'hidden' }
      return
    }
    style.value = { visibility: 'hidden', maxWidth: `${MAX_WIDTH}px` }
    await nextTick()
    place()
  }
)

onMounted(() => {
  off = initAppTooltip()
})
onBeforeUnmount(() => {
  off?.()
  off = null
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="appTooltip.open"
      ref="tipEl"
      class="app-tooltip"
      :style="style"
      role="tooltip"
    >
      {{ appTooltip.text }}
    </div>
  </Teleport>
</template>
