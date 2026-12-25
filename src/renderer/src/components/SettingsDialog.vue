<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { Brush, Cpu, Images, Info, PackageCheck, Palette, RotateCcw, Settings2, Store, TextCursorInput, X } from 'lucide-vue-next'
import HelpTip from './HelpTip.vue'
import { computed } from 'vue'
import type { AutoSaveMode } from '@shared/types'
import {
  AUTO_SAVE_DELAY_MIN,
  CODE_INDENT_OPTIONS,
  delayLabel,
  EDITOR_DEFAULTS,
  EDITOR_FONT_SIZE_MAX,
  EDITOR_FONT_SIZE_MIN,
  LINE_SPACE_MAX,
  LINE_SPACE_MIN,
  LINE_SPACE_STEP,
  PAIR_SPACE_DEFAULT
} from '@shared/editorSettings'
import { appStore, closeSettings, setTheme, THEME_LABELS, THEME_ORDER } from '../stores/app'
import {
  previewCodeLineSpace,
  previewFontSize,
  previewListLineSpace,
  previewMathLineSpace,
  previewQuoteLineSpace,
  resetBlockSpacingSettings,
  resetSpacingSelection,
  resetSpacingSettings,
  setAutoSaveDelay,
  setAutoSaveMode,
  setCodeIndentSize,
  setCodeLineSpace,
  setEditorFontSize,
  setH1Underline,
  setLineWrapping,
  setListLineSpace,
  setMathLineSpace,
  setQuoteLineSpace
} from '../services/editorSettings'
import { remoteStore } from '../services/marketService'
import { openMarketSettings, settingsNav, type MarketNav } from '../services/settingsNav'
import { extensionStore, selectExtensionSettings } from '../services/extensionService'
import { extensionTone } from '../services/extensionUi'
import PluginIcon from './plugins/PluginIcon.vue'
import ExtensionSettings from './plugins/ExtensionSettings.vue'
import SystemSettings from './SystemSettings.vue'
import AboutSettings from './AboutSettings.vue'
import AssetsSettings from './AssetsSettings.vue'
import UserStyleSettings from './UserStyleSettings.vue'
import SpacingSettings from './SpacingSettings.vue'
import SettingsSelect from './SettingsSelect.vue'
import type { PairView } from '../services/spacingPairs'
import MarketPage from './market/MarketPage.vue'
import MarketHosts from './market/MarketHosts.vue'
import MarketInstalled from './market/MarketInstalled.vue'
import InstallConfirmDialog from './market/InstallConfirmDialog.vue'
import MarketSource from './market/MarketSource.vue'

/**
 * 「扩展」分组标题旁那个问号的内容。
 *
 * 信任模型是这一版最重要的一件事:扩展代码不是沙箱代码,它以当前用户权限运行。
 * 这句话放在设置页入口,而不是只写在安装确认框里。
 */
const LAYER_HELP = [
  '扩展代码以你的用户权限运行，能读写文件、执行命令、访问网络 —— 安装前请确认来源可信。',
  '默认所有扩展跑在同一个共享扩展进程中（省内存）；需要隔离时可在 扩展 → 扩展分配 切换为独立进程，或按分组编号拆开。'
].join('\n')

const selectedExtension = computed(() =>
  settingsNav.page === 'plugin'
    ? extensionStore.list.find(ext => ext.descriptor.id === settingsNav.pluginId)
    : undefined
)

/** 右侧标题:选中的是扩展就显示扩展名,市场页则跟着它的页签走 */
const title = computed(() => {
  if (settingsNav.page === 'hosts') return '扩展分配'
  if (settingsNav.page === 'installed') return '已安装扩展'
  if (settingsNav.page === 'market') {
    const tab: MarketNav['tab'] = settingsNav.market.tab
    if (tab === 'browse') return settingsNav.market.detailId ? '扩展详情' : '浏览市场'
    return '发布扩展'
  }
  if (settingsNav.page === 'style') return '样式'
  if (settingsNav.page === 'editor') return '编辑器'
  if (settingsNav.page === 'system') return '系统'
  if (settingsNav.page === 'about') return '关于'
  if (settingsNav.page === 'assets') return '资产管理'
  if (settingsNav.page === 'plugin') return selectedExtension.value?.descriptor.displayName ?? '扩展'
  return '外观'
})

/** 保存方式:名称与 VS Code 的 files.autoSave 对齐,「定时保存」含 1 秒档(即实时保存) */
const AUTO_SAVE_MODE_OPTIONS: { mode: AutoSaveMode; label: string; title: string }[] = [
  { mode: 'afterDelay', label: '定时保存', title: '停止输入一段时间后保存' },
  { mode: 'onFocusChange', label: '切换焦点时', title: '编辑器失去焦点时保存' },
  { mode: 'onWindowChange', label: '切换窗口时', title: '切换到其他窗口时保存' },
  { mode: 'off', label: '关闭', title: '只能手动保存（Ctrl+S）' }
]

/** 每个保存方式下面那句「什么时候触发」;定时保存直接显示当前延迟 */
function modeDescription(mode: AutoSaveMode): string {
  if (mode === 'afterDelay') return `停止输入 ${delayLabel(appStore.autoSaveDelay)}后保存`
  return AUTO_SAVE_MODE_OPTIONS.find(option => option.mode === mode)?.title ?? ''
}

/** 延迟的常用档位。1 秒档适合边写边落盘的场景 */
const DELAY_PRESETS = [
  { label: '1 秒', sec: 1 },
  { label: '5 秒', sec: 5 },
  { label: '30 秒', sec: 30 },
  { label: '1 分钟', sec: 60 },
  { label: '5 分钟', sec: 300 },
  { label: '10 分钟', sec: 600 }
]

/**
 * 手打延迟:越界由 clampAutoSaveDelay 夹到上下限,输入框会跟着回弹。
 * 清空时按「没输入」而不是 0 处理 —— 否则一顿删除反而落到最短的 1 秒,
 * 成了最激进的档位,显然不是清空的人想要的。
 */
function onDelayChange(e: Event): void {
  const raw = (e.target as HTMLInputElement).value.trim()
  void setAutoSaveDelay(raw === '' ? Number.NaN : Number(raw))
}

/** 读数就是滑块值本身:正文字号所见即所得(与 tokens.css 一致) */
const bodyFontLabel = computed(() => `${appStore.editorFontSize} px`)

/** 圆环里当前选中的边界;没选全时为 null,「恢复默认样式」不可点 */
const spacingSelection = ref<PairView | null>(null)

/** 选中的这条边界是否偏离默认(没偏离时恢复按钮同样不可点) */
const selectionChanged = computed(() => {
  const selection = spacingSelection.value
  if (!selection) return false
  return selection.groups.some(group =>
    group.rows.some(row =>
      row.target.kind === 'pair'
        ? (appStore.pairGaps[row.target.key] ?? PAIR_SPACE_DEFAULT) !== PAIR_SPACE_DEFAULT
        : appStore.lineSpace !== EDITOR_DEFAULTS.lineSpace
    )
  )
})

/** 块内间距是否有改动 */
const blockSpacingChanged = computed(
  () =>
    appStore.codeLineSpace !== EDITOR_DEFAULTS.codeLineSpace ||
    appStore.mathLineSpace !== EDITOR_DEFAULTS.mathLineSpace ||
    appStore.listLineSpace !== EDITOR_DEFAULTS.listLineSpace ||
    appStore.quoteLineSpace !== EDITOR_DEFAULTS.quoteLineSpace
)

/** 「间距」模块里是否还有非默认值(决定「恢复全局默认样式」是否可点) */
const globalSpacingChanged = computed(
  () =>
    appStore.editorFontSize !== EDITOR_DEFAULTS.editorFontSize ||
    appStore.lineSpace !== EDITOR_DEFAULTS.lineSpace ||
    blockSpacingChanged.value ||
    appStore.h1Underline !== EDITOR_DEFAULTS.h1Underline ||
    Object.values(appStore.pairGaps).some(value => value !== PAIR_SPACE_DEFAULT)
)

function resetCurrentSpacing(): void {
  if (spacingSelection.value) void resetSpacingSelection(spacingSelection.value)
}

/** 拖滑块时即时预览字号(只改画面),松手才写盘 */
function onFontSizeInput(e: Event): void {
  previewFontSize(Number((e.target as HTMLInputElement).value))
}

function onFontSizeCommit(e: Event): void {
  void setEditorFontSize(Number((e.target as HTMLInputElement).value))
}

/** 代码块 Tab 缩进的下拉选项 */
const CODE_INDENT_SELECT_OPTIONS = CODE_INDENT_OPTIONS.map(size => ({
  value: size,
  label: `${size} 个空格`
}))

/** 块内间距读数:一档 = 一个正文字号,与块间距用同一把尺子 */
const codeLineSpaceLabel = computed(
  () =>
    `${appStore.codeLineSpace.toFixed(1)} 档 · ` +
    `${Math.round(appStore.codeLineSpace * appStore.editorFontSize)} px`
)
const mathLineSpaceLabel = computed(
  () =>
    `${appStore.mathLineSpace.toFixed(1)} 档 · ` +
    `${Math.round(appStore.mathLineSpace * appStore.editorFontSize)} px`
)
const listLineSpaceLabel = computed(
  () =>
    `${appStore.listLineSpace.toFixed(1)} 档 · ` +
    `${Math.round(appStore.listLineSpace * appStore.editorFontSize)} px`
)
const quoteLineSpaceLabel = computed(
  () =>
    `${appStore.quoteLineSpace.toFixed(1)} 档 · ` +
    `${Math.round(appStore.quoteLineSpace * appStore.editorFontSize)} px`
)

function onCodeLineSpaceInput(e: Event): void {
  previewCodeLineSpace(Number((e.target as HTMLInputElement).value))
}

function onCodeLineSpaceCommit(e: Event): void {
  void setCodeLineSpace(Number((e.target as HTMLInputElement).value))
}

function onMathLineSpaceInput(e: Event): void {
  previewMathLineSpace(Number((e.target as HTMLInputElement).value))
}

function onMathLineSpaceCommit(e: Event): void {
  void setMathLineSpace(Number((e.target as HTMLInputElement).value))
}

function onListLineSpaceInput(e: Event): void {
  previewListLineSpace(Number((e.target as HTMLInputElement).value))
}

function onListLineSpaceCommit(e: Event): void {
  void setListLineSpace(Number((e.target as HTMLInputElement).value))
}

function onQuoteLineSpaceInput(e: Event): void {
  previewQuoteLineSpace(Number((e.target as HTMLInputElement).value))
}

function onQuoteLineSpaceCommit(e: Event): void {
  void setQuoteLineSpace(Number((e.target as HTMLInputElement).value))
}

/**
 * 行间距 / 标题 / 块 / 图片间距的滑块都搬进了 SpacingSettings 的圆环:
 * 选一个中心块,再选第二个块,面板里才出现这一对真正生效的字段。
 */

/** 市场入口在左栏「扩展」分组里排第一项(与 Obsidian 的心智一致) */
function openMarket(): void {
  openMarketSettings()
}

/** Esc 关闭:捕获阶段先于 CodeMirror 处理,面板打开时不会被编辑器吃掉 */
function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && appStore.settingsOpen) {
    // 资产管理页的确认框自己处理 Esc,不能顺手把整个设置面板关掉
    if (document.querySelector('.assets-confirm-mask')) return
    e.preventDefault()
    e.stopPropagation()
    closeSettings()
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown, true))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true))

/**
 * 点遮罩关闭面板 —— 但只认「遮罩已经出现之后才按下的」那一下。
 *
 * 主线程卡顿时,点设置图标的 click 和用户随手点的下一处会一起堆在输入队列里:
 * 前者先派发,click 把面板打开、Vue 立刻把遮罩挂进 DOM;后者的 mousedown
 * 紧接着落到刚出现的遮罩上,面板当场被关掉。用户看到的就是「点设置没反应,
 * 再点别处才弹出来,还秒退」。
 *
 * 输入事件的 timeStamp 是**按下那一刻**(与 performance.now() 同一时钟),
 * 而 maskShownAt 是遮罩真正挂载的时刻。卡在队列里的那一下总是早于挂载,忽略它;
 * 人看着面板点外面时按下的一定晚于挂载,照常关闭。
 */
let maskShownAt = 0
watch(
  () => appStore.settingsOpen,
  open => {
    if (open) maskShownAt = performance.now()
  },
  { flush: 'post' }
)

function onMaskDown(e: MouseEvent): void {
  if (e.timeStamp < maskShownAt) return
  closeSettings()
}

// ---------- 拖动面板 ----------
//
// 只改**相对居中位置的位移**(transform),不改 layout:这样窗口尺寸一变,基准位置
// 仍然跟着居中走,不会因为一次拖动就把面板永久偏到一边。关闭面板时归零 ——
// 下次打开还是一个居中、完整的面板(而不是上次随手拖到的某个角落)。

const dialogEl = ref<HTMLElement | null>(null)
const dragOffset = reactive({ x: 0, y: 0 })
const dragging = ref(false)
/** 用户拖右下角调整过的尺寸;null = 用 CSS 里的默认尺寸(90vw / 86vh 且封顶) */
const dialogSize = ref<{ width: number; height: number } | null>(null)
const resizing = ref(false)
/** 一次拖动的起点;base* 是「没拖动时面板在视口里的位置」,用来算边界 */
let dragStart: {
  pointerX: number
  pointerY: number
  originX: number
  originY: number
  baseLeft: number
  baseTop: number
  width: number
  height: number
} | null = null

/** 面板与视口边缘至少留这么多,怎么拖都整块留在视线里 */
const DRAG_MARGIN = 8

/** 最小尺寸取默认尺寸(1080×760)的 85%,长宽比与默认一致;
 *  缩得更小左侧导航 + 内容就挤得没法用了(窗口更小时以视口为准) */
const MIN_DIALOG_WIDTH = 918
const MIN_DIALOG_HEIGHT = 646

const dialogStyle = computed(() => {
  const size = dialogSize.value
  return {
    transform: `translate(${dragOffset.x}px, ${dragOffset.y}px)`,
    ...(size ? { width: `${size.width}px`, height: `${size.height}px` } : {})
  }
})

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), Math.max(min, max))
}

function onDragStart(e: PointerEvent): void {
  if (e.button !== 0 || !dialogEl.value) return
  // 标题栏里的按钮(关闭)不参与拖动
  if ((e.target as HTMLElement).closest('button, input, a')) return
  const rect = dialogEl.value.getBoundingClientRect()
  dragStart = {
    pointerX: e.clientX,
    pointerY: e.clientY,
    originX: dragOffset.x,
    originY: dragOffset.y,
    baseLeft: rect.left - dragOffset.x,
    baseTop: rect.top - dragOffset.y,
    width: rect.width,
    height: rect.height
  }
  dragging.value = true
  window.addEventListener('pointermove', onDragMove)
  window.addEventListener('pointerup', onDragEnd)
  e.preventDefault()
}

function onDragMove(e: PointerEvent): void {
  const from = dragStart
  if (!from) return
  const minX = DRAG_MARGIN - from.baseLeft
  const maxX = window.innerWidth - DRAG_MARGIN - from.baseLeft - from.width
  const minY = DRAG_MARGIN - from.baseTop
  const maxY = window.innerHeight - DRAG_MARGIN - from.baseTop - from.height
  dragOffset.x = clamp(from.originX + (e.clientX - from.pointerX), minX, maxX)
  dragOffset.y = clamp(from.originY + (e.clientY - from.pointerY), minY, maxY)
}

function onDragEnd(): void {
  dragStart = null
  dragging.value = false
  window.removeEventListener('pointermove', onDragMove)
  window.removeEventListener('pointerup', onDragEnd)
}

// ---------- 调整面板大小 ----------
//
// 四条边 + 四个角各有一条透明热区(贴在面板外侧,不压滚动条)。拖动时只移动
// 被拖的那条边:对边钉住。面板本身是 flex 居中的,宽高变化会把基准位置推走,
// 所以这里直接由目标 left/top 反算 translate,对边自然不动。
// 上限是视口减两倍边距,下限见 MIN_DIALOG_*。

/** 八个方向:边 n/s/e/w 改一个维度,角改两个维度 */
type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
const RESIZE_EDGES: ResizeEdge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

let resizeStart: {
  pointerX: number
  pointerY: number
  left: number
  top: number
  width: number
  height: number
  edge: ResizeEdge
} | null = null

function onResizeStart(e: PointerEvent, edge: ResizeEdge): void {
  if (e.button !== 0 || !dialogEl.value) return
  const rect = dialogEl.value.getBoundingClientRect()
  resizeStart = {
    pointerX: e.clientX,
    pointerY: e.clientY,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    edge
  }
  resizing.value = true
  window.addEventListener('pointermove', onResizeMove)
  window.addEventListener('pointerup', onResizeEnd)
  e.preventDefault()
}

function onResizeMove(e: PointerEvent): void {
  const from = resizeStart
  if (!from) return

  const viewW = window.innerWidth
  const viewH = window.innerHeight
  const maxW = Math.max(0, viewW - DRAG_MARGIN * 2)
  const maxH = Math.max(0, viewH - DRAG_MARGIN * 2)
  const minW = Math.min(MIN_DIALOG_WIDTH, maxW)
  const minH = Math.min(MIN_DIALOG_HEIGHT, maxH)
  const dx = e.clientX - from.pointerX
  const dy = e.clientY - from.pointerY
  const right0 = from.left + from.width
  const bottom0 = from.top + from.height

  let left = from.left
  let right = right0
  let top = from.top
  let bottom = bottom0
  if (from.edge.includes('e')) right = clamp(right0 + dx, from.left + minW, viewW - DRAG_MARGIN)
  if (from.edge.includes('w')) left = clamp(from.left + dx, DRAG_MARGIN, right0 - minW)
  if (from.edge.includes('s')) bottom = clamp(bottom0 + dy, from.top + minH, viewH - DRAG_MARGIN)
  if (from.edge.includes('n')) top = clamp(from.top + dy, DRAG_MARGIN, bottom0 - minH)

  const width = right - left
  const height = bottom - top
  dialogSize.value = { width, height }
  // 居中基准 + 位移 = 目标 left/top;这样没被拖的边保持不动
  dragOffset.x = left - (viewW - width) / 2
  dragOffset.y = top - (viewH - height) / 2
  e.preventDefault()
}

function onResizeEnd(): void {
  resizeStart = null
  resizing.value = false
  window.removeEventListener('pointermove', onResizeMove)
  window.removeEventListener('pointerup', onResizeEnd)
}

/** 窗口变小 / 拖动中改了尺寸:把面板重新夹回视口,别让它有一半在屏幕外 */
function clampIntoView(): void {
  const el = dialogEl.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const baseLeft = rect.left - dragOffset.x
  const baseTop = rect.top - dragOffset.y
  dragOffset.x = clamp(
    dragOffset.x,
    DRAG_MARGIN - baseLeft,
    window.innerWidth - DRAG_MARGIN - baseLeft - rect.width
  )
  dragOffset.y = clamp(
    dragOffset.y,
    DRAG_MARGIN - baseTop,
    window.innerHeight - DRAG_MARGIN - baseTop - rect.height
  )
}

// 关掉面板就还原位置:Esc / 点遮罩 / 关闭按钮都会走到这里
watch(
  () => appStore.settingsOpen,
  open => {
    if (open) return
    dragOffset.x = 0
    dragOffset.y = 0
    onDragEnd()
    onResizeEnd()
  }
)

/** 窗口变小:尺寸与位移一起夹回视口(尺寸改完要等 Vue 落到 DOM 再量位置) */
function onWindowResize(): void {
  const size = dialogSize.value
  if (size) {
    const width = Math.min(size.width, Math.max(0, window.innerWidth - DRAG_MARGIN * 2))
    const height = Math.min(size.height, Math.max(0, window.innerHeight - DRAG_MARGIN * 2))
    if (width !== size.width || height !== size.height) {
      dialogSize.value = { width, height }
    }
  }
  void nextTick(clampIntoView)
}

onMounted(() => window.addEventListener('resize', onWindowResize))
onBeforeUnmount(() => {
  window.removeEventListener('resize', onWindowResize)
  onDragEnd()
  onResizeEnd()
})
</script>

<template>
  <div v-if="appStore.settingsOpen" class="settings-mask" @mousedown.self="onMaskDown">
    <!--
      外框只负责尺寸、位移与边缘热区;真正的面板(.settings-dialog)铺满外框。
      四条边/四个角的热区放在面板**外侧**:面板右缘就是内容滚动条,热区若压在
      里面会把滚动条抢走。
    -->
    <div
      ref="dialogEl"
      class="settings-dialog-frame"
      :class="{ 'settings-dialog-dragging': dragging, 'settings-dialog-resizing': resizing }"
      :style="dialogStyle"
    >
      <div class="settings-dialog">
      <aside class="settings-nav">
        <div class="settings-nav-group">选项</div>
        <button
          class="settings-nav-item"
          :class="{ 'settings-nav-active': settingsNav.page === 'appearance' }"
          @click="settingsNav.page = 'appearance'"
        >
          <Palette :size="15" />
          <span>外观</span>
        </button>
        <button
          class="settings-nav-item"
          :class="{ 'settings-nav-active': settingsNav.page === 'style' }"
          @click="settingsNav.page = 'style'"
        >
          <Brush :size="15" />
          <span>样式</span>
        </button>
        <button
          class="settings-nav-item"
          :class="{ 'settings-nav-active': settingsNav.page === 'editor' }"
          @click="settingsNav.page = 'editor'"
        >
          <TextCursorInput :size="15" />
          <span>编辑器</span>
        </button>
        <button
          class="settings-nav-item"
          :class="{ 'settings-nav-active': settingsNav.page === 'assets' }"
          @click="settingsNav.page = 'assets'"
        >
          <Images :size="15" />
          <span>资产管理</span>
        </button>
        <button
          class="settings-nav-item"
          :class="{ 'settings-nav-active': settingsNav.page === 'system' }"
          @click="settingsNav.page = 'system'"
        >
          <Settings2 :size="15" />
          <span>系统</span>
        </button>
        <button
          class="settings-nav-item"
          :class="{ 'settings-nav-active': settingsNav.page === 'about' }"
          @click="settingsNav.page = 'about'"
        >
          <Info :size="15" />
          <span>关于</span>
        </button>
        <!-- 扩展单独一行分组:市场、扩展分配与已安装在前,下面直接列出每个已安装扩展 -->
        <div class="settings-nav-group">
          <span>扩展</span>
          <HelpTip :text="LAYER_HELP" :size="12" class="settings-nav-help" />
        </div>
        <button
          class="settings-nav-item"
          :class="{ 'settings-nav-active': settingsNav.page === 'market' }"
          @click="openMarket()"
        >
          <Store :size="15" />
          <span>浏览市场</span>
        </button>
        <button
          class="settings-nav-item"
          :class="{ 'settings-nav-active': settingsNav.page === 'hosts' }"
          @click="settingsNav.page = 'hosts'"
        >
          <Cpu :size="15" />
          <span>扩展分配</span>
        </button>
        <button
          class="settings-nav-item"
          :class="{ 'settings-nav-active': settingsNav.page === 'installed' }"
          @click="settingsNav.page = 'installed'"
        >
          <PackageCheck :size="15" />
          <span>已安装</span>
          <!-- 有可用更新时挂个角标:更新最终是在这一页装回去的 -->
          <span v-if="remoteStore.updates.length > 0" class="settings-nav-badge">
            {{ remoteStore.updates.length }}
          </span>
        </button>
        <button
          v-for="ext in extensionStore.list"
          :key="ext.descriptor.id"
          class="settings-nav-item"
          :class="{
            'settings-nav-active':
              settingsNav.page === 'plugin' && settingsNav.pluginId === ext.descriptor.id
          }"
          @click="selectExtensionSettings(ext.descriptor.id)"
        >
          <span
            class="plugin-status-dot"
            :class="`plugin-status-${extensionTone(ext.descriptor.id)}`"
            :title="
              ext.enabled
                ? `进程 ${ext.runtime.hostId ?? '未启动'} · ${ext.runtime.status}`
                : '已停用'
            "
          />
          <span class="settings-nav-label">{{ ext.descriptor.displayName }}</span>
        </button>
        <div v-if="extensionStore.list.length === 0" class="settings-nav-empty">没有可用的扩展</div>
      </aside>

      <section class="settings-main">
        <!-- 标题栏就是拖动把手:标题文字上按下并拖动即可挪动整个面板 -->
        <header class="settings-main-header" @pointerdown="onDragStart">
          <PluginIcon
            v-if="selectedExtension?.descriptor.icon"
            :id="selectedExtension.descriptor.id"
            :size="22"
          />
          <h1>{{ title }}</h1>
          <button class="settings-close" title="关闭（Esc）" @click="closeSettings()">
            <X :size="16" />
          </button>
        </header>

        <div v-if="settingsNav.page === 'market'" class="settings-body">
          <MarketPage />
        </div>

        <div v-else-if="settingsNav.page === 'hosts'" class="settings-body">
          <MarketHosts />
        </div>

        <div v-else-if="settingsNav.page === 'installed'" class="settings-body">
          <MarketInstalled />
        </div>

        <div v-else-if="settingsNav.page === 'plugin'" class="settings-body">
          <ExtensionSettings />
        </div>

        <div v-else-if="settingsNav.page === 'system'" class="settings-body">
          <SystemSettings />
        </div>

        <div v-else-if="settingsNav.page === 'about'" class="settings-body">
          <AboutSettings />
        </div>
        <div v-else-if="settingsNav.page === 'assets'" class="settings-body">
          <AssetsSettings />
        </div>

        <div v-else-if="settingsNav.page === 'editor'" class="settings-body">
          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">自动保存</div>
              <div class="settings-section-desc">触发自动保存的时刻</div>
            </div>

            <div class="settings-card">
              <div
                v-for="option in AUTO_SAVE_MODE_OPTIONS"
                :key="option.mode"
                class="settings-mode"
                :class="{ 'settings-mode-active': appStore.autoSaveMode === option.mode }"
              >
                <button
                  type="button"
                  class="settings-mode-pick"
                  :data-autosave-mode="option.mode"
                  :aria-pressed="appStore.autoSaveMode === option.mode"
                  @click="setAutoSaveMode(option.mode)"
                >
                  <span class="settings-mode-radio" aria-hidden="true"></span>
                  <span class="settings-mode-body">
                    <span class="settings-mode-title">{{ option.label }}</span>
                    <span class="settings-mode-desc">{{ modeDescription(option.mode) }}</span>
                  </span>
                </button>

                <div
                  v-if="option.mode === 'afterDelay' && appStore.autoSaveMode === 'afterDelay'"
                  class="settings-mode-delay"
                >
                  <span class="settings-presets">
                    <button
                      v-for="p in DELAY_PRESETS"
                      :key="p.sec"
                      class="settings-preset"
                      :class="{ 'settings-preset-active': appStore.autoSaveDelay === p.sec }"
                      @click="setAutoSaveDelay(p.sec)"
                    >
                      {{ p.label }}
                    </button>
                  </span>
                  <label class="settings-number-wrap">
                    <input
                      class="settings-number"
                      type="number"
                      :min="AUTO_SAVE_DELAY_MIN"
                      step="1"
                      :value="appStore.autoSaveDelay"
                      @change="onDelayChange"
                    />
                    <span class="settings-unit">秒</span>
                  </label>
                </div>
              </div>
            </div>
          </div>

          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">显示</div>
            </div>

            <div class="settings-card">
              <div class="settings-row">
                <div class="settings-row-info">
                  <div class="settings-row-title">自动换行</div>
                  <div class="settings-row-desc">
                    关闭/开启长段落自动折行
                  </div>
                </div>
                <label
                  class="settings-switch"
                  :title="appStore.lineWrapping ? '关闭自动换行' : '开启自动换行'"
                >
                  <input type="checkbox" :checked="appStore.lineWrapping" @change="setLineWrapping(!appStore.lineWrapping)" />
                  <span class="settings-switch-track" />
                </label>
              </div>
            </div>
          </div>

          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">编辑</div>
            </div>

            <div class="settings-card">
              <div class="settings-row">
                <div class="settings-row-info">
                  <div class="settings-row-title">代码块 Tab 缩进</div>
                  <div class="settings-row-desc">
                    代码块中 Tab 插入的空格数，正文中 Tab 用于切换焦点
                  </div>
                </div>
                <div class="settings-control settings-control-center">
                  <SettingsSelect
                    data-code-indent="codeIndentSize"
                    :model-value="appStore.codeIndentSize"
                    :options="CODE_INDENT_SELECT_OPTIONS"
                    @update:model-value="setCodeIndentSize(Number($event))"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>

        <div v-else-if="settingsNav.page === 'appearance'" class="settings-body">
          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">主题</div>
              <div class="settings-section-desc">设置界面主题，选择后立即生效。</div>
            </div>
            <div class="settings-card settings-card-pad">
              <div class="settings-themes">
                <button
                  v-for="t in THEME_ORDER"
                  :key="t"
                  class="settings-theme"
                  :class="{ 'settings-theme-active': appStore.theme === t }"
                  :title="`${THEME_LABELS[t]}主题`"
                  @click="setTheme(t)"
                >
                  <span class="settings-theme-swatch" :data-preview="t">
                    <span class="settings-theme-swatch-bar"></span>
                    <span class="settings-theme-swatch-line"></span>
                    <span class="settings-theme-swatch-line settings-theme-swatch-line-short"></span>
                  </span>
                  <span class="settings-theme-label">{{ THEME_LABELS[t] }}</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        <div v-else-if="settingsNav.page === 'style'" class="settings-body">
          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">字号</div>
            </div>

            <div class="settings-card settings-card-compact">
              <div class="settings-row">
                <div class="settings-row-info">
                  <div class="settings-row-title">正文字号</div>
                  <div class="settings-row-desc">调整正文字号。其他各类文字根据正文字号等比缩放，只影响显示，不影响导出</div>
                </div>
                <div class="settings-control">
                  <input
                    class="settings-range"
                    type="range"
                    :min="EDITOR_FONT_SIZE_MIN"
                    :max="EDITOR_FONT_SIZE_MAX"
                    step="1"
                    :value="appStore.editorFontSize"
                    @input="onFontSizeInput"
                    @change="onFontSizeCommit"
                  />
                  <span class="settings-readout">{{ bodyFontLabel }}</span>
                </div>
              </div>
            </div>

            <div class="settings-reset-row">
              <button
                class="settings-reset"
                data-spacing-reset="all"
                :disabled="!globalSpacingChanged"
                :title="globalSpacingChanged ? '恢复全部间距默认' : '间距已经是默认样式'"
                @click="resetSpacingSettings()"
              >
                <RotateCcw :size="13" />
                <span>恢复全局默认样式</span>
              </button>
            </div>
          </div>

          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">块间间距</div>
              <div class="settings-section-desc">
                调整块与块之间的距离，先后点击上下块
              </div>
            </div>

            <SpacingSettings @selection="spacingSelection = $event" />

            <div class="settings-reset-row">
              <button
                class="settings-reset"
                data-spacing-reset="selection"
                :disabled="!spacingSelection || !selectionChanged"
                :title="
                  !spacingSelection
                    ? '先在左侧选择一个块或一对块'
                    : selectionChanged
                      ? '只恢复当前选中部分的默认样式'
                      : '当前边界已经是默认样式'
                "
                @click="resetCurrentSpacing"
              >
                <RotateCcw :size="13" />
                <span>恢复默认样式</span>
              </button>
            </div>
          </div>

          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">块内间距</div>
              <div class="settings-section-desc">
                调整块内行距
              </div>
            </div>

            <div class="settings-card settings-card-compact">
              <div class="settings-row">
                <div class="settings-row-info">
                  <div class="settings-row-title">代码块行距</div>
                  <div class="settings-row-desc">
                    调整代码块内行距
                  </div>
                </div>
                <div class="settings-control">
                  <input
                    class="settings-range"
                    type="range"
                    data-code-line-space="codeLineSpace"
                    :min="LINE_SPACE_MIN"
                    :max="LINE_SPACE_MAX"
                    :step="LINE_SPACE_STEP"
                    :value="appStore.codeLineSpace"
                    @input="onCodeLineSpaceInput"
                    @change="onCodeLineSpaceCommit"
                  />
                  <span class="settings-readout">{{ codeLineSpaceLabel }}</span>
                </div>
              </div>

              <div class="settings-row">
                <div class="settings-row-info">
                  <div class="settings-row-title">公式块行距</div>
                  <div class="settings-row-desc">
                    调整公式块内行距
                  </div>
                </div>
                <div class="settings-control">
                  <input
                    class="settings-range"
                    type="range"
                    data-math-line-space="mathLineSpace"
                    :min="LINE_SPACE_MIN"
                    :max="LINE_SPACE_MAX"
                    :step="LINE_SPACE_STEP"
                    :value="appStore.mathLineSpace"
                    @input="onMathLineSpaceInput"
                    @change="onMathLineSpaceCommit"
                  />
                  <span class="settings-readout">{{ mathLineSpaceLabel }}</span>
                </div>
              </div>

              <div class="settings-row">
                <div class="settings-row-info">
                  <div class="settings-row-title">列表行距</div>
                  <div class="settings-row-desc">
                    调整列表内行距
                  </div>
                </div>
                <div class="settings-control">
                  <input
                    class="settings-range"
                    type="range"
                    data-list-line-space="listLineSpace"
                    :min="LINE_SPACE_MIN"
                    :max="LINE_SPACE_MAX"
                    :step="LINE_SPACE_STEP"
                    :value="appStore.listLineSpace"
                    @input="onListLineSpaceInput"
                    @change="onListLineSpaceCommit"
                  />
                  <span class="settings-readout">{{ listLineSpaceLabel }}</span>
                </div>
              </div>

              <div class="settings-row">
                <div class="settings-row-info">
                  <div class="settings-row-title">引用行距</div>
                  <div class="settings-row-desc">
                    调整引用内行距
                  </div>
                </div>
                <div class="settings-control">
                  <input
                    class="settings-range"
                    type="range"
                    data-quote-line-space="quoteLineSpace"
                    :min="LINE_SPACE_MIN"
                    :max="LINE_SPACE_MAX"
                    :step="LINE_SPACE_STEP"
                    :value="appStore.quoteLineSpace"
                    @input="onQuoteLineSpaceInput"
                    @change="onQuoteLineSpaceCommit"
                  />
                  <span class="settings-readout">{{ quoteLineSpaceLabel }}</span>
                </div>
              </div>
            </div>

            <div class="settings-reset-row">
              <button
                class="settings-reset"
                :disabled="!blockSpacingChanged"
                :title="blockSpacingChanged ? '恢复块内间距默认' : '块内间距已经是默认样式'"
                @click="resetBlockSpacingSettings()"
              >
                <RotateCcw :size="13" />
                <span>恢复默认样式</span>
              </button>
            </div>
          </div>

          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">标题</div>
              <div class="settings-section-desc">调整标题显示样式</div>
            </div>

            <div class="settings-card settings-card-compact">
              <div class="settings-row">
                <div class="settings-row-info">
                  <div class="settings-row-title">一级标题下划线</div>
                  <div class="settings-row-desc">在一级标题下方显示一条横线</div>
                </div>
                <label
                  class="settings-switch"
                  :title="appStore.h1Underline ? '关闭一级标题下划线' : '开启一级标题下划线'"
                >
                  <input
                    type="checkbox"
                    data-h1-underline
                    :checked="appStore.h1Underline"
                    @change="setH1Underline(!appStore.h1Underline)"
                  />
                  <span class="settings-switch-track" />
                </label>
              </div>
            </div>
          </div>

          <UserStyleSettings />
        </div>
      </section>
      </div>

      <!-- 四条边 + 四个角:鼠标贴边即可拖动改大小(热区在面板外侧) -->
      <div
        v-for="edge in RESIZE_EDGES"
        :key="edge"
        class="settings-resize-edge"
        :class="`settings-resize-${edge}`"
        @pointerdown.stop.prevent="onResizeStart($event, edge)"
      />
    </div>
  </div>

  <!--
    确认框放在设置面板**外面**:它是由市场页发起的,而关闭设置面板不该顺手把
    一个待确认的安装丢掉(那会让人以为「点了取消」,但主进程那边其实还留着)。
    它自带 v-if,没有待确认项时什么都不渲染。
  -->
  <InstallConfirmDialog />

  <!-- 源码查看器同样放在外面:它是个全屏浮层,不该受设置面板的滚动区域与关闭逻辑约束 -->
  <MarketSource />
</template>
