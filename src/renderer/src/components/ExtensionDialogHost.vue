<script setup lang="ts">
/**
 * 扩展模态请求的宿主界面：消息框 / 输入框 / 快速选择。
 *
 * 队列与应答都在 services/extensionUiHost.ts；这里只负责画和收键盘。
 * 样式复用行首菜单的参数对话框（`line-dialog-*`）：扩展弹的框与应用自己弹的框
 * 长得一样，用户不需要分辨「这是谁的窗口」——标题里已经写了扩展名。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import HelpTip from './HelpTip.vue'
import { quickPickIcon } from '../services/extensionUi'
import { extensionById } from '../services/extensionService'
import {
  extensionUiStore,
  pickChoiceExtensionUi,
  resolveExtensionUi,
  validateExtensionUiInput,
  type ExtensionUiPickItem,
  type ExtensionUiRequest
} from '../services/extensionUiHost'

const current = computed<ExtensionUiRequest | null>(
  () => extensionUiStore.queue[0] ?? extensionUiStore.kept ?? null
)
/** 只有少量固定动作的二选一弹窗：没有搜索框和取消/确定按钮 */
const isChoice = computed(
  () => current.value?.kind === 'pick' && current.value.presentation === 'choice'
)
/** 图库形态:带预览缩略图的窗口,点击卡片立即选中 */
const isGallery = computed(
  () => current.value?.kind === 'pick' && current.value.presentation === 'gallery'
)

function galleryPreviewSrc(path: string): string {
  if (/^(?:data:|imark:|https?:)/i.test(path)) return path
  return `imark://img/${encodeURIComponent(path)}`
}

type GalleryResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
const GALLERY_RESIZE_EDGES: GalleryResizeEdge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']
const GALLERY_MIN_WIDTH = 640
const GALLERY_MIN_HEIGHT = 420
const GALLERY_EDGE_MARGIN = 8

const gallerySize = ref<{ width: number; height: number } | null>(null)
const galleryOffset = ref({ x: 0, y: 0 })
const galleryResizing = ref(false)
let galleryResizeStart: {
  pointerX: number
  pointerY: number
  left: number
  top: number
  width: number
  height: number
  edge: GalleryResizeEdge
} | null = null

const galleryDialogStyle = computed<Record<string, string> | undefined>(() => {
  if (!isGallery.value) return undefined
  const size = gallerySize.value
  return {
    ...(size ? { width: `${size.width}px`, height: `${size.height}px` } : {}),
    transform: `translate(${galleryOffset.value.x}px, ${galleryOffset.value.y}px)`
  }
})

function galleryClamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), Math.max(min, max))
}

function onGalleryResizeStart(e: PointerEvent, edge: GalleryResizeEdge): void {
  if (e.button !== 0 || !isGallery.value || !dialogEl.value) return
  const rect = dialogEl.value.getBoundingClientRect()
  galleryResizeStart = {
    pointerX: e.clientX,
    pointerY: e.clientY,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    edge
  }
  galleryResizing.value = true
  window.addEventListener('pointermove', onGalleryResizeMove)
  window.addEventListener('pointerup', onGalleryResizeEnd)
  e.preventDefault()
  e.stopPropagation()
}

function onGalleryResizeMove(e: PointerEvent): void {
  const from = galleryResizeStart
  if (!from) return
  const viewW = window.innerWidth
  const viewH = window.innerHeight
  const maxW = Math.max(0, viewW - GALLERY_EDGE_MARGIN * 2)
  const maxH = Math.max(0, viewH - GALLERY_EDGE_MARGIN * 2)
  const minW = Math.min(GALLERY_MIN_WIDTH, maxW)
  const minH = Math.min(GALLERY_MIN_HEIGHT, maxH)
  const dx = e.clientX - from.pointerX
  const dy = e.clientY - from.pointerY
  const right0 = from.left + from.width
  const bottom0 = from.top + from.height

  let left = from.left
  let right = right0
  let top = from.top
  let bottom = bottom0
  if (from.edge.includes('e')) {
    right = galleryClamp(right0 + dx, from.left + minW, viewW - GALLERY_EDGE_MARGIN)
  }
  if (from.edge.includes('w')) {
    left = galleryClamp(from.left + dx, GALLERY_EDGE_MARGIN, right0 - minW)
  }
  if (from.edge.includes('s')) {
    bottom = galleryClamp(bottom0 + dy, from.top + minH, viewH - GALLERY_EDGE_MARGIN)
  }
  if (from.edge.includes('n')) {
    top = galleryClamp(from.top + dy, GALLERY_EDGE_MARGIN, bottom0 - minH)
  }
  const width = right - left
  const height = bottom - top
  gallerySize.value = { width, height }
  galleryOffset.value = {
    x: left - (viewW - width) / 2,
    y: top - (viewH - height) / 2
  }
  e.preventDefault()
}

function onGalleryResizeEnd(): void {
  galleryResizeStart = null
  galleryResizing.value = false
  window.removeEventListener('pointermove', onGalleryResizeMove)
  window.removeEventListener('pointerup', onGalleryResizeEnd)
}

const inputEl = ref<HTMLInputElement | null>(null)
const dialogEl = ref<HTMLElement | null>(null)
const inputValue = ref('')
const keyword = ref('')
const activeIndex = ref(0)
const pickedLabels = ref<string[]>([])
const inputError = ref<string | null>(null)
const validating = ref(false)
let validateTimer: ReturnType<typeof setTimeout> | null = null
/** 刚换成另一个输入框时的赋值不算「用户输入」，不该立刻报空值错误 */
let skipNextValidation = false

const LEVEL_LABEL: Record<'info' | 'warning' | 'error', string> = {
  info: '提示',
  warning: '警告',
  error: '错误'
}

const filteredItems = computed<ExtensionUiPickItem[]>(() => {
  const request = current.value
  if (request?.kind !== 'pick') return []
  const keywordText = keyword.value.trim().toLowerCase()
  if (!keywordText) return request.items
  return request.items.filter(item =>
    [item.label, item.description, item.detail].some(value =>
      value?.toLowerCase().includes(keywordText)
    )
  )
})

const GALLERY_ZOOM_MIN = 0.5
/** 预览为矢量 SVG,放大上限放到 1000% 以便看清密集流程图里的小字 */
const GALLERY_ZOOM_MAX = 10
const GALLERY_ZOOM_STEP = 1.15
const GALLERY_DEFAULT_ZOOM = 1
const GALLERY_LOUPE_SIZE = 180
const GALLERY_LOUPE_DEFAULT_ZOOM = 3
const GALLERY_LOUPE_MIN_ZOOM = 1.5
const GALLERY_LOUPE_MAX_ZOOM = 6

/** 与正文画布共用 iDraw 插件里的悬浮放大开关 */
function galleryLoupeEnabled(): boolean {
  const raw = extensionById('idraw.canvas')?.config['idraw.canvas.loupeEnabled']
  return raw !== false
}

/** 与正文画布共用 iDraw 插件里的放大倍数配置 */
function galleryLoupeZoom(): number {
  const raw = extensionById('idraw.canvas')?.config['idraw.canvas.loupeZoom']
  const num = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(num)) return GALLERY_LOUPE_DEFAULT_ZOOM
  return Math.min(GALLERY_LOUPE_MAX_ZOOM, Math.max(GALLERY_LOUPE_MIN_ZOOM, num))
}
const galleryLoupe = reactive({
  open: false,
  src: '',
  left: 0,
  top: 0,
  bgW: 0,
  bgH: 0,
  bgX: 0,
  bgY: 0
})

function hideGalleryLoupe(): void {
  galleryLoupe.open = false
}

function onGalleryPreviewMove(e: MouseEvent): void {
  const item = galleryActiveItem.value
  const img = e.currentTarget as HTMLImageElement | null
  if (galleryPanning.value || !galleryLoupeEnabled() || !item?.preview || !img) {
    hideGalleryLoupe()
    return
  }
  const rect = img.getBoundingClientRect()
  const x = e.clientX - rect.left
  const y = e.clientY - rect.top
  if (rect.width <= 0 || rect.height <= 0 || x < 0 || y < 0 || x > rect.width || y > rect.height) {
    hideGalleryLoupe()
    return
  }
  const size = GALLERY_LOUPE_SIZE
  const zoom = galleryLoupeZoom()
  let left = e.clientX + 40
  if (left + size > window.innerWidth - 8) left = e.clientX - size - 40
  left = Math.max(8, Math.min(left, Math.max(8, window.innerWidth - size - 8)))
  let top = e.clientY - size / 2
  top = Math.max(8, Math.min(top, Math.max(8, window.innerHeight - size - 8)))
  galleryLoupe.open = true
  galleryLoupe.src = galleryPreviewSrc(item.preview)
  galleryLoupe.left = left
  galleryLoupe.top = top
  galleryLoupe.bgW = rect.width * zoom
  galleryLoupe.bgH = rect.height * zoom
  galleryLoupe.bgX = -(x * zoom - size / 2)
  galleryLoupe.bgY = -(y * zoom - size / 2)
}
const GALLERY_STAGE_PADDING = 24
const galleryZoom = ref(GALLERY_DEFAULT_ZOOM)
const galleryNatural = ref<{ width: number; height: number } | null>(null)
const galleryStageEl = ref<HTMLElement | null>(null)
const galleryStageSize = ref({ width: 0, height: 0 })
let galleryStageObserver: ResizeObserver | null = null

/**
 * 图库卡片悬停切换预览的意图延迟:鼠标只是横穿卡片去右侧预览区时,
 * 不该顺手把正在看的预览换掉;在卡片上停留片刻才切换。
 */
const GALLERY_HOVER_DELAY = 260
let galleryHoverTimer: ReturnType<typeof setTimeout> | null = null

function clearGalleryHoverTimer(): void {
  if (galleryHoverTimer === null) return
  clearTimeout(galleryHoverTimer)
  galleryHoverTimer = null
}

function onItemHover(index: number): void {
  if (!isGallery.value) {
    activeIndex.value = index
    return
  }
  clearGalleryHoverTimer()
  if (index === activeIndex.value) return
  galleryHoverTimer = setTimeout(() => {
    galleryHoverTimer = null
    if (isGallery.value) activeIndex.value = index
  }, GALLERY_HOVER_DELAY)
}

function onItemLeave(): void {
  clearGalleryHoverTimer()
}

/** 预览区按住鼠标中键拖动 = 平移(调整滚动容器的滚动位置) */
const galleryPanning = ref(false)
let galleryPanStart: {
  pointerId: number
  pointerX: number
  pointerY: number
  scrollLeft: number
  scrollTop: number
} | null = null

function onGalleryPanStart(e: PointerEvent): void {
  if (e.button !== 1 || !isGallery.value) return
  const stage = galleryStageEl.value
  if (!stage) return
  hideGalleryLoupe()
  galleryPanStart = {
    pointerId: e.pointerId,
    pointerX: e.clientX,
    pointerY: e.clientY,
    scrollLeft: stage.scrollLeft,
    scrollTop: stage.scrollTop
  }
  galleryPanning.value = true
  try {
    // 指针捕获:拖动时鼠标移出窗口也继续收到移动/松开事件
    stage.setPointerCapture(e.pointerId)
  } catch {
    /* 合成事件没有活动指针,忽略 */
  }
  window.addEventListener('pointermove', onGalleryPanMove)
  window.addEventListener('pointerup', onGalleryPanEnd)
  window.addEventListener('pointercancel', onGalleryPanEnd)
  window.addEventListener('blur', onGalleryPanAbort)
  e.preventDefault()
  e.stopPropagation()
}

function onGalleryPanMove(e: PointerEvent): void {
  const from = galleryPanStart
  const stage = galleryStageEl.value
  if (!from || !stage || e.pointerId !== from.pointerId) return
  stage.scrollLeft = from.scrollLeft - (e.clientX - from.pointerX)
  stage.scrollTop = from.scrollTop - (e.clientY - from.pointerY)
  e.preventDefault()
}

function onGalleryPanEnd(e?: PointerEvent): void {
  const from = galleryPanStart
  if (e && from && e.pointerId !== from.pointerId) return
  if (from) {
    const stage = galleryStageEl.value
    if (stage) {
      try {
        if (stage.hasPointerCapture(from.pointerId)) stage.releasePointerCapture(from.pointerId)
      } catch {
        /* 指针已释放 */
      }
    }
  }
  galleryPanStart = null
  galleryPanning.value = false
  window.removeEventListener('pointermove', onGalleryPanMove)
  window.removeEventListener('pointerup', onGalleryPanEnd)
  window.removeEventListener('pointercancel', onGalleryPanEnd)
  window.removeEventListener('blur', onGalleryPanAbort)
}

function onGalleryPanAbort(): void {
  onGalleryPanEnd()
}

function updateGalleryStageSize(): void {
  const el = galleryStageEl.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  galleryStageSize.value = { width: rect.width, height: rect.height }
}

watch(galleryStageEl, el => {
  galleryStageObserver?.disconnect()
  galleryStageObserver = null
  if (!el) return
  galleryStageObserver = new ResizeObserver(() => updateGalleryStageSize())
  galleryStageObserver.observe(el)
  updateGalleryStageSize()
})

const galleryActiveItem = computed<ExtensionUiPickItem | null>(() => {
  if (!isGallery.value) return null
  const items = filteredItems.value
  return items[activeIndex.value] ?? items[0] ?? null
})

const galleryPreviewSize = computed(() => {
  const stage = galleryStageSize.value
  const maxW = Math.max(40, (stage.width > 0 ? stage.width : 360) - GALLERY_STAGE_PADDING)
  const maxH = Math.max(40, (stage.height > 0 ? stage.height : 420) - GALLERY_STAGE_PADDING)
  const natural = galleryNatural.value
  if (!natural || natural.width <= 0 || natural.height <= 0) {
    return { width: maxW, height: Math.min(maxH, 220) }
  }
  const scale = Math.min(maxW / natural.width, maxH / natural.height)
  return {
    width: Math.max(1, natural.width * scale),
    height: Math.max(1, natural.height * scale)
  }
})

const galleryPreviewStyle = computed(() => ({
  width: `${Math.max(1, Math.round(galleryPreviewSize.value.width * galleryZoom.value))}px`,
  height: `${Math.max(1, Math.round(galleryPreviewSize.value.height * galleryZoom.value))}px`
}))

function onGalleryPreviewLoad(e: Event): void {
  const img = e.target as HTMLImageElement | null
  galleryNatural.value =
    img && img.naturalWidth > 0 && img.naturalHeight > 0
      ? { width: img.naturalWidth, height: img.naturalHeight }
      : null
}

function onGalleryWheel(e: WheelEvent): void {
  if (!galleryActiveItem.value || e.deltaY === 0) return
  hideGalleryLoupe()
  const next =
    e.deltaY < 0 ? galleryZoom.value * GALLERY_ZOOM_STEP : galleryZoom.value / GALLERY_ZOOM_STEP
  galleryZoom.value = Math.min(GALLERY_ZOOM_MAX, Math.max(GALLERY_ZOOM_MIN, next))
}

watch(
  () => [
    isGallery.value,
    galleryActiveItem.value?.preview ?? '',
    galleryActiveItem.value?.label ?? ''
  ],
  () => {
    galleryZoom.value = GALLERY_DEFAULT_ZOOM
    galleryNatural.value = null
    hideGalleryLoupe()
    onGalleryPanEnd()
    const stage = galleryStageEl.value
    if (stage) {
      stage.scrollLeft = 0
      stage.scrollTop = 0
    }
  }
)


function clearValidateTimer(): void {
  if (!validateTimer) return
  clearTimeout(validateTimer)
  validateTimer = null
}

watch(
  current,
  async request => {
    clearValidateTimer()
    inputError.value = null
    validating.value = false
    skipNextValidation = true
    inputValue.value = request?.kind === 'input' ? request.value : ''
    keyword.value = ''
    activeIndex.value =
      request?.kind === 'pick' && request.presentation === 'choice' ? -1 : 0
    pickedLabels.value =
      request?.kind === 'pick'
        ? request.items.filter(item => item.picked).map(item => item.label)
        : []
    await nextTick()
    // 值没变时 watcher 不会触发，skip 标记要在这里收回来，否则用户第一次
    // 输入会被误当成「刚打开输入框」
    skipNextValidation = false
    if (request?.kind === 'message' || isChoice.value || isGallery.value) {
      dialogEl.value?.focus()
    } else {
      inputEl.value?.focus()
    }
  },
  { immediate: true }
)

watch(
  () => current.value?.id ?? null,
  () => {
    gallerySize.value = null
    galleryOffset.value = { x: 0, y: 0 }
    hideGalleryLoupe()
    clearGalleryHoverTimer()
    onGalleryResizeEnd()
    onGalleryPanEnd()
  }
)

// 输入时防抖回问宿主；结果回来时值可能已经变了，只采用最新一次的
watch(inputValue, () => {
  inputError.value = null
  if (skipNextValidation) {
    skipNextValidation = false
    return
  }
  const request = current.value
  if (request?.kind !== 'input' || !request.validateInput) return
  clearValidateTimer()
  validateTimer = setTimeout(() => void runInputValidation(), 180)
})

// 筛选后当前项可能已经不在列表里；不夹取的话回车会拿到 undefined
watch(filteredItems, items => {
  if (activeIndex.value >= items.length) activeIndex.value = Math.max(0, items.length - 1)
})

/**
 * 跑一次扩展的 validateInput。返回值仍属于当前输入框才采纳，避免旧请求的
 * 结果盖掉用户刚改成的新值。
 */
async function runInputValidation(): Promise<boolean> {
  const request = current.value
  if (request?.kind !== 'input' || !request.validateInput) return true
  const value = inputValue.value
  validating.value = true
  let error: string | null = null
  try {
    error = await validateExtensionUiInput(request.id, value)
  } finally {
    if (current.value === request) {
      validating.value = false
      if (inputValue.value === value) inputError.value = error
    }
  }
  return error === null
}

function confirmInput(): void {
  const request = current.value
  if (request?.kind !== 'input' || validating.value) return
  // 没有校验的输入框保持原来的即时行为
  if (!request.validateInput) {
    resolveExtensionUi(inputValue.value)
    return
  }
  clearValidateTimer()
  void (async () => {
    if (await runInputValidation()) {
      if (current.value === request) resolveExtensionUi(inputValue.value)
    }
  })()
}

function confirmPick(): void {
  const request = current.value
  if (request?.kind !== 'pick') return
  if (request === extensionUiStore.kept) return
  if (request.canPickMany) {
    resolveExtensionUi(pickedLabels.value.length > 0 ? [...pickedLabels.value] : null)
    return
  }
  const item = activeIndex.value >= 0 ? filteredItems.value[activeIndex.value] : undefined
  if (!item) {
    resolveExtensionUi(null)
    return
  }
  if (request.presentation === 'choice') pickChoiceExtensionUi(item.label)
  else resolveExtensionUi(item.label)
}

function togglePicked(label: string): void {
  const index = pickedLabels.value.indexOf(label)
  if (index >= 0) pickedLabels.value.splice(index, 1)
  else pickedLabels.value.push(label)
}

function onItemClick(item: ExtensionUiPickItem): void {
  const request = current.value
  if (request?.kind !== 'pick' || request === extensionUiStore.kept) return
  clearGalleryHoverTimer()
  if (request.canPickMany) togglePicked(item.label)
  else if (request.presentation === 'choice') pickChoiceExtensionUi(item.label)
  else resolveExtensionUi(item.label)
}

function onDialogKeydown(e: KeyboardEvent): void {
  const request = current.value
  if (!request) return
  if (request.kind === 'message') {
    // 消息框没有输入框：回车等同于点主按钮，退格/删除不做事
    if (e.key === 'Enter') {
      e.preventDefault()
      resolveExtensionUi(request.items.length > 0 ? request.items[0] : null)
    }
    return
  }
  if (request.kind === 'input') return
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    clearGalleryHoverTimer()
    if (filteredItems.value.length > 0) {
      activeIndex.value =
        activeIndex.value < 0 ? 0 : (activeIndex.value + 1) % filteredItems.value.length
    }
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    clearGalleryHoverTimer()
    if (filteredItems.value.length > 0) {
      activeIndex.value =
        activeIndex.value < 0
          ? filteredItems.value.length - 1
          : (activeIndex.value - 1 + filteredItems.value.length) % filteredItems.value.length
    }
  } else if (e.key === 'Enter') {
    e.preventDefault()
    confirmPick()
  }
}

/** Esc 必须在捕获阶段拦：焦点可能落在下面的 CodeMirror 上，冒泡阶段收不到 */
function onWindowKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && current.value) {
    e.preventDefault()
    e.stopPropagation()
    resolveExtensionUi(null)
  }
}

onMounted(() => window.addEventListener('keydown', onWindowKeydown, true))
onBeforeUnmount(() => {
  clearValidateTimer()
  clearGalleryHoverTimer()
  onGalleryResizeEnd()
  onGalleryPanEnd()
  galleryStageObserver?.disconnect()
  galleryStageObserver = null
  window.removeEventListener('keydown', onWindowKeydown, true)
})
</script>

<template>
  <div v-if="current" class="line-dialog-mask" @mousedown.self="resolveExtensionUi(null)">
    <div
      ref="dialogEl"
      class="line-dialog ext-dialog"
      :class="{
        'ext-dialog-choice': isChoice,
        'ext-dialog-gallery': isGallery,
        'ext-dialog-gallery-resizing': galleryResizing,
        'ext-dialog-message-box': current.kind === 'message'
      }"
      :style="galleryDialogStyle"
      role="dialog"
      aria-modal="true"
      :aria-label="isChoice || isGallery ? current.title : undefined"
      tabindex="-1"
      @keydown="onDialogKeydown"
    >
      <div class="line-dialog-head ext-dialog-head">
        <span class="ext-dialog-title">{{ current.title }}</span>
        <!-- promptAsHelp：说明收进标题旁的小问号，悬停用应用主题化的浮层 -->
        <HelpTip
          v-if="current.kind === 'input' && current.prompt && current.promptAsHelp"
          class="ext-dialog-help"
          :text="current.prompt"
        />
        <span
          v-if="current.kind === 'message'"
          class="ext-dialog-level"
          :class="`ext-dialog-level-${current.level}`"
          >{{ LEVEL_LABEL[current.level] }}</span
        >
      </div>

      <div class="line-dialog-body">
        <div
          v-if="isGallery && current.kind === 'pick' && current.placeHolder"
          class="ext-dialog-gallery-hint"
        >
          {{ current.placeHolder }}
        </div>
        <template v-if="current.kind === 'message'">
          <div class="ext-dialog-message">{{ current.message }}</div>
          <pre v-if="current.detail" class="ext-dialog-detail">{{ current.detail }}</pre>
        </template>

        <template v-else-if="current.kind === 'input'">
          <!-- 提示文字是标注，不是内容：字号小一点，也不让鼠标拖选 -->
          <div
            v-if="current.prompt && !current.promptAsHelp"
            class="ext-dialog-message ext-dialog-prompt"
          >
            {{ current.prompt }}
          </div>
          <input
            ref="inputEl"
            v-model="inputValue"
            class="ext-dialog-input"
            :class="{ 'ext-dialog-input-invalid': inputError }"
            :type="current.password ? 'password' : 'text'"
            :placeholder="current.placeHolder ?? ''"
            :aria-invalid="inputError ? 'true' : undefined"
            @keydown.enter.prevent="confirmInput"
          />
          <div v-if="inputError" class="ext-dialog-error" role="alert">{{ inputError }}</div>
        </template>

        <template v-else>
          <input
            v-if="!isChoice && !isGallery"
            ref="inputEl"
            v-model="keyword"
            class="ext-dialog-input"
            type="text"
            :placeholder="current.placeHolder ?? '输入以筛选…'"
          />
          <div class="ext-dialog-gallery-body">
          <div
            class="ext-dialog-list"
            :class="{
              'ext-dialog-choice-list': isChoice,
              'ext-dialog-gallery-list': isGallery
            }"
          >
            <button
              v-for="(item, i) in filteredItems"
              :key="`${item.label}\u0000${i}`"
              type="button"
              class="ext-dialog-item"
              :class="{
                'ext-dialog-item-active': i === activeIndex,
                'ext-dialog-item-picked': current.canPickMany && pickedLabels.includes(item.label),
                'ext-dialog-choice-item': isChoice,
                'ext-dialog-gallery-item': isGallery,
                'ext-dialog-gallery-item-accent': isGallery && item.tone === 'accent',
                'ext-dialog-gallery-item-warn': isGallery && item.tone === 'warn',
                'ext-dialog-gallery-item-muted': isGallery && item.tone === 'muted'
              }"
              @mouseenter="onItemHover(i)"
              @mouseleave="onItemLeave()"
              @click="onItemClick(item)"
            >
              <span
                v-if="isGallery && item.description"
                class="ext-dialog-gallery-status"
                :class="item.tone ? `is-${item.tone}` : ''"
              >
                {{ item.description }}
              </span>
              <span v-if="current.canPickMany" class="ext-dialog-check" aria-hidden="true">{{
                pickedLabels.includes(item.label) ? '✓' : ''
              }}</span>
              <span v-if="isGallery" class="ext-dialog-gallery-preview" aria-hidden="true">
                <img
                  v-if="item.preview"
                  :src="galleryPreviewSrc(item.preview)"
                  alt=""
                  draggable="false"
                />
                <component
                  v-else-if="quickPickIcon(item.icon)"
                  :is="quickPickIcon(item.icon)"
                  :size="24"
                  :stroke-width="1.7"
                />
              </span>
              <span
                v-else-if="isChoice && quickPickIcon(item.icon)"
                class="ext-dialog-choice-icon"
                aria-hidden="true"
              >
                <component :is="quickPickIcon(item.icon)" :size="20" :stroke-width="1.7" />
              </span>
              <span class="ext-dialog-item-label">{{ item.label }}</span>
              <span v-if="!isChoice && !isGallery && item.description" class="ext-dialog-item-desc">{{
                item.description
              }}</span>
              <span v-if="!isChoice && !isGallery && item.detail" class="ext-dialog-item-detail">{{
                item.detail
              }}</span>
            </button>
            <div v-if="filteredItems.length === 0" class="ext-dialog-empty">没有可选项</div>
          </div>
          <div
            v-if="isGallery && galleryActiveItem"
            class="ext-dialog-gallery-pane"
            @wheel.prevent.stop="onGalleryWheel"
          >
            <div class="ext-dialog-gallery-pane-head">
              <span class="ext-dialog-gallery-pane-title">{{ galleryActiveItem.label }}</span>
              <span class="ext-dialog-gallery-zoom">{{ Math.round(galleryZoom * 100) }}%</span>
            </div>
            <div
              ref="galleryStageEl"
              class="ext-dialog-gallery-stage"
              :class="{ 'is-panning': galleryPanning }"
              @pointerdown="onGalleryPanStart"
              @mousedown.middle.prevent
              @auxclick.middle.prevent
            >
              <div class="ext-dialog-gallery-stage-inner">
                <img
                  v-if="galleryActiveItem.preview"
                  class="ext-dialog-gallery-big"
                  :src="galleryPreviewSrc(galleryActiveItem.preview)"
                  :style="galleryPreviewStyle"
                  alt=""
                  draggable="false"
                  @load="onGalleryPreviewLoad"
                  @mousemove="onGalleryPreviewMove"
                  @mouseleave="hideGalleryLoupe()"
                />
                <component
                  v-else-if="quickPickIcon(galleryActiveItem.icon)"
                  :is="quickPickIcon(galleryActiveItem.icon)"
                  :size="48"
                  :stroke-width="1.5"
                />
              </div>
            </div>
          </div>
          </div>
        </template>
      </div>

      <div v-if="!isChoice && !isGallery" class="line-dialog-foot">
        <template v-if="current.kind === 'message'">
          <button
            v-if="current.items.length === 0"
            class="line-dialog-btn line-dialog-primary"
            @click="resolveExtensionUi(null)"
          >
            确定
          </button>
          <button
            v-for="(item, i) in current.items"
            :key="item"
            class="line-dialog-btn"
            :class="{ 'line-dialog-primary': i === 0 }"
            @click="resolveExtensionUi(item)"
          >
            {{ item }}
          </button>
        </template>
        <template v-else>
          <button class="line-dialog-btn" @click="resolveExtensionUi(null)">取消</button>
          <button
            class="line-dialog-btn line-dialog-primary"
            :disabled="current.kind === 'input' && validating"
            @click="current.kind === 'input' ? confirmInput() : confirmPick()"
          >
            确定
          </button>
        </template>
      </div>

      <template v-if="isGallery">
        <div
          v-for="edge in GALLERY_RESIZE_EDGES"
          :key="edge"
          class="ext-dialog-gallery-resize"
          :class="`is-${edge}`"
          @pointerdown="onGalleryResizeStart($event, edge)"
        ></div>
      </template>
    </div>

    <Teleport to="body">
      <div
        v-if="galleryLoupe.open"
        class="ext-dialog-gallery-loupe"
        :style="{
          left: `${galleryLoupe.left}px`,
          top: `${galleryLoupe.top}px`,
          backgroundImage: `url('${galleryLoupe.src}')`,
          backgroundSize: `${galleryLoupe.bgW}px ${galleryLoupe.bgH}px`,
          backgroundPosition: `${galleryLoupe.bgX}px ${galleryLoupe.bgY}px`
        }"
        aria-hidden="true"
      ></div>
    </Teleport>
  </div>
</template>
