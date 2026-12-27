<script setup lang="ts">
/**
 * 设置 → 资产管理。
 *
 * 列出仓库 `.assets/` 里的每个资产:点击资产名或引用位置可打开对应文档并跳到
 * 引用那一行;没有任何文档引用的资产可以直接移除(移到系统回收站)。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { FileText, FolderOpen, Images, RefreshCw, Trash2 } from 'lucide-vue-next'
import type { VaultAsset, VaultAssetReference } from '@shared/types'
import { appStore } from '../stores/app'
import { api } from '../services/api'
import { listAssets, openAssetReference } from '../services/assetService'
import { notifyError, pushNotice } from '../services/notice'
import { joinPath } from '../utils/paths'

const assets = ref<VaultAsset[]>([])
const loading = ref(false)
const busy = ref(false)
const error = ref('')
let loadSeq = 0

/** 悬停在资产行上时,浮层显示它关联的文档位置 */
const hoveredAsset = ref<VaultAsset | null>(null)
const popoverEl = ref<HTMLElement | null>(null)
const popoverStyle = ref<Record<string, string>>({})
const popoverReady = ref(false)
/** 预览图缩放倍数(滚轮控制,换资产或收起浮层时重置) */
const DEFAULT_PREVIEW_ZOOM = 2
const previewZoom = ref(DEFAULT_PREVIEW_ZOOM)
/** 预览图的原始尺寸(图片加载完成后拿到,用来算适配框大小) */
const previewNatural = ref<{ width: number; height: number } | null>(null)
/** 主题化的移除确认框;null 表示没有待确认的移除 */
const confirmState = ref<{ list: VaultAsset[]; prompt: string } | null>(null)
const confirmCancelEl = ref<HTMLButtonElement | null>(null)
let anchorRect: DOMRect | null = null
let hideTimer: ReturnType<typeof setTimeout> | undefined
let showTimer: ReturnType<typeof setTimeout> | undefined

function cancelPopoverHide(): void {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = undefined
  }
}

function cancelPopoverShow(): void {
  if (showTimer) {
    clearTimeout(showTimer)
    showTimer = undefined
  }
}

/** 鼠标进入浮层时调用:取消一切待执行的显示/隐藏(经过其他行也不会把浮层顶掉) */
function keepPopover(): void {
  cancelPopoverHide()
  cancelPopoverShow()
}

function hidePopover(): void {
  cancelPopoverHide()
  cancelPopoverShow()
  hoveredAsset.value = null
  popoverReady.value = false
  previewZoom.value = DEFAULT_PREVIEW_ZOOM
  previewNatural.value = null
}

/**
 * 浮层消失留一段缓冲:从资产行移到浮层的路上会经过相邻行(它们的 mouseenter
 * 会重置计时器),只要在这段时间内到达浮层就能保留下来。
 */
function schedulePopoverHide(): void {
  cancelPopoverShow()
  cancelPopoverHide()
  hideTimer = setTimeout(() => {
    hideTimer = undefined
    hoveredAsset.value = null
    popoverReady.value = false
    previewZoom.value = DEFAULT_PREVIEW_ZOOM
    previewNatural.value = null
  }, 220)
}

function positionPopover(): void {
  const el = popoverEl.value
  const rect = anchorRect
  if (!el || !rect) return
  const margin = 8
  const { width, height } = el.getBoundingClientRect()
  const left = Math.min(Math.max(margin, rect.left + 37), Math.max(margin, window.innerWidth - width - margin))
  let top = rect.bottom + 4
  if (top + height > window.innerHeight - margin) {
    top = Math.max(margin, rect.top - height - 4)
  }
  popoverStyle.value = { left: `${left}px`, top: `${top}px` }
  popoverReady.value = true
}

/** 鼠标在行内移动:落在移除按钮上时不显示预览,避免预览挡住操作按钮 */
function onItemMouseOver(asset: VaultAsset, event: MouseEvent): void {
  const target = event.target as Element | null
  if (target?.closest('.assets-remove')) {
    schedulePopoverHide()
    return
  }
  showPopover(asset, event)
}

function onItemFocusIn(asset: VaultAsset, event: FocusEvent): void {
  const target = event.target as Element | null
  if (target?.closest('.assets-remove')) {
    schedulePopoverHide()
    return
  }
  showPopover(asset, event)
}

function showPopover(asset: VaultAsset, event: Event): void {
  cancelPopoverHide()
  cancelPopoverShow()
  if (asset.references.length === 0 && !canPreview(asset)) {
    // 既没有关联文档也不能预览:经过时不立刻收起浮层,可能只是鼠标正往浮层上移
    schedulePopoverHide()
    return
  }
  const target = event.currentTarget as HTMLElement | null
  anchorRect = target ? target.getBoundingClientRect() : null
  if (hoveredAsset.value === asset) {
    void nextTick(positionPopover)
    return
  }
  // 短暂停留才切换浮层:快速划过其他资产行去够浮层时不会把当前浮层换掉
  showTimer = setTimeout(() => {
    showTimer = undefined
    popoverReady.value = false
    popoverStyle.value = { left: '0px', top: '0px' }
    previewZoom.value = DEFAULT_PREVIEW_ZOOM
    previewNatural.value = null
    hoveredAsset.value = asset
    void nextTick(positionPopover)
  }, 90)
}

const vaultPath = computed(() => appStore.vaultPath)

const referenced = computed(() => assets.value.filter(a => a.references.length > 0))
const unreferenced = computed(() => assets.value.filter(a => a.references.length === 0))

/** 页面分成「关联文档资产」与「未关联文档资产」两个模块分别展示 */
const assetSections = computed(() => [
  {
    key: 'linked' as const,
    title: '关联文档资产',
    desc: '已关联文档的资产，悬浮可预览资产、查看关联文档，滚动可缩放资产',
    empty: '暂无关联文档的资产',
    assets: referenced.value
  },
  {
    key: 'orphan' as const,
    title: '未关联文档资产',
    desc: '尚未关联文档的资产，可被删除、在文档中插入关联',
    empty: '没有未关联文档的资产',
    assets: unreferenced.value
  }
])

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function refresh(): Promise<void> {
  const path = appStore.vaultPath
  if (!path) {
    assets.value = []
    error.value = ''
    loading.value = false
    return
  }
  const seq = ++loadSeq
  loading.value = true
  error.value = ''
  try {
    const list = await listAssets(path)
    if (seq === loadSeq) assets.value = list
  } catch (err) {
    if (seq === loadSeq) {
      assets.value = []
      error.value = message(err)
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

const PREVIEW_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'])

/** 资产能否在浮层里预览(按扩展名判断,与 imark:// 协议支持的图片类型一致) */
function canPreview(asset: VaultAsset | null): boolean {
  if (!asset) return false
  const dot = asset.name.lastIndexOf('.')
  if (dot < 0) return false
  return PREVIEW_EXTS.has(asset.name.slice(dot + 1).toLowerCase())
}

/** 资产预览图地址:走主进程 imark:// 协议,仓库根在允许范围内 */
function previewSrc(asset: VaultAsset): string {
  return `imark://img/${encodeURIComponent(asset.path)}`
}

const ZOOM_MIN = 0.5
/** 与插入画布图库一致:矢量 SVG 放大上限 1000%,看清密集流程图里的小字 */
const ZOOM_MAX = 10
const ZOOM_STEP = 1.15

/** 鼠标在预览图上滚动滚轮:放大 / 缩小,并阻止外层页面跟着滚动 */
function zoomPreview(e: WheelEvent): void {
  if (!hoveredAsset.value || e.deltaY === 0) return
  const next = e.deltaY < 0 ? previewZoom.value * ZOOM_STEP : previewZoom.value / ZOOM_STEP
  previewZoom.value = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next))
  void nextTick(positionPopover)
}

const PREVIEW_MAX_W = 244
const PREVIEW_MAX_H = 134
const PREVIEW_PAD = 8

/** 预览图在 100% 时的适配尺寸(在预览框内按比例完整显示) */
const previewBase = computed(() => {
  const natural = previewNatural.value
  if (!natural || natural.width <= 0 || natural.height <= 0) {
    return { width: PREVIEW_MAX_W, height: PREVIEW_MAX_H }
  }
  const scale = Math.min(PREVIEW_MAX_W / natural.width, PREVIEW_MAX_H / natural.height)
  return { width: Math.max(1, natural.width * scale), height: Math.max(1, natural.height * scale) }
})

/** 缩放时预览图与悬浮框一起变化,框随图片尺寸伸缩 */
const previewImageStyle = computed(() => {
  const base = previewBase.value
  return {
    width: `${Math.max(1, Math.round(base.width * previewZoom.value))}px`,
    height: `${Math.max(1, Math.round(base.height * previewZoom.value))}px`
  }
})
const previewBoxStyle = computed(() => {
  const base = previewBase.value
  return {
    width: `${Math.max(1, Math.round(base.width * previewZoom.value)) + PREVIEW_PAD * 2}px`,
    height: `${Math.max(1, Math.round(base.height * previewZoom.value)) + PREVIEW_PAD * 2}px`
  }
})

function onPreviewLoad(e: Event): void {
  const img = e.target as HTMLImageElement | null
  previewNatural.value =
    img && img.naturalWidth > 0 && img.naturalHeight > 0
      ? { width: img.naturalWidth, height: img.naturalHeight }
      : null
  void nextTick(positionPopover)
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function openAssetsDir(): Promise<void> {
  const path = appStore.vaultPath
  if (!path) return
  const failure = await api.openDirectory(joinPath(path, '.assets'))
  if (failure) notifyError('打开资产目录', new Error(failure))
}

async function openReference(ref: VaultAssetReference): Promise<void> {
  await openAssetReference(ref)
}

async function openAsset(asset: VaultAsset): Promise<void> {
  const first = asset.references[0]
  if (first) await openReference(first)
}

function removeAssets(list: VaultAsset[], prompt: string): void {
  const path = appStore.vaultPath
  if (!path || busy.value || list.length === 0) return
  confirmState.value = { list: [...list], prompt }
  void nextTick(() => confirmCancelEl.value?.focus())
}

function cancelRemoveAssets(): void {
  if (busy.value) return
  confirmState.value = null
}

async function confirmRemoveAssets(): Promise<void> {
  const pending = confirmState.value
  const path = appStore.vaultPath
  if (!pending || !path || busy.value || pending.list.length === 0) return
  confirmState.value = null
  busy.value = true
  try {
    const result = await api.trashUnreferencedAssets(
      path,
      pending.list.map(asset => asset.name)
    )
    if (result.failed.length > 0) {
      notifyError('移除资产', new Error(result.failed.map(item => `${item.name}: ${item.error}`).join('; ')))
    }
    if (result.removed.length > 0) {
      pushNotice(`已移除 ${result.removed.length} 个未关联资产`, {
        title: '资产',
        level: 'success'
      })
    }
    await refresh()
  } catch (err) {
    notifyError('移除资产', err)
  } finally {
    busy.value = false
  }
}

function removeUnreferenced(): void {
  const list = unreferenced.value
  removeAssets(
    list,
    `确定移除 ${list.length} 个未关联文档的资产吗？`
  )
}

function removeOne(asset: VaultAsset): void {
  removeAssets(
    [asset],
    `确定移除「${asset.name}」吗？`
  )
}

function onConfirmKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && confirmState.value) {
    e.preventDefault()
    e.stopPropagation()
    cancelRemoveAssets()
  }
}

watch(vaultPath, () => void refresh())
onMounted(() => {
  void refresh()
  window.addEventListener('scroll', hidePopover, true)
  window.addEventListener('resize', hidePopover)
  window.addEventListener('keydown', onConfirmKeydown, true)
})
onBeforeUnmount(() => {
  hidePopover()
  window.removeEventListener('scroll', hidePopover, true)
  window.removeEventListener('resize', hidePopover)
  window.removeEventListener('keydown', onConfirmKeydown, true)
})
</script>

<template>
  <div class="assets-settings">
    <div v-if="!vaultPath" class="settings-section">
      <div class="settings-card assets-card">
        <div class="assets-notice">请先打开一个仓库。</div>
      </div>
    </div>

    <template v-else>
      <div
        v-for="section in assetSections"
        :key="section.key"
        class="settings-section assets-section"
        :class="`assets-section-${section.key}`"
        :data-group="section.key"
      >
        <div class="settings-section-head assets-section-head">
          <div class="assets-section-head-text">
            <div class="settings-section-title">{{ section.title }}</div>
            <div v-if="section.desc" class="settings-section-desc">{{ section.desc }}</div>
          </div>
          <span class="assets-section-actions">
            <template v-if="section.key === 'linked'">
              <button
                class="plugin-icon-btn plugin-icon-btn-accent assets-icon-btn"
                data-assets-refresh
                title="刷新"
                aria-label="刷新"
                :disabled="loading || busy"
                @click="refresh()"
              >
                <RefreshCw :size="14" />
              </button>
              <button
                class="plugin-icon-btn plugin-icon-btn-accent assets-icon-btn"
                data-assets-open-dir
                title="打开资产目录"
                aria-label="打开资产目录"
                @click="openAssetsDir()"
              >
                <FolderOpen :size="14" />
              </button>
            </template>
            <button
              v-else
              class="plugin-icon-btn assets-icon-btn"
              data-assets-clean
              :title="
                unreferenced.length === 0
                  ? '没有未关联文档的资产'
                  : `移除未关联资产 (${unreferenced.length})`
              "
              :aria-label="`移除未关联资产 (${unreferenced.length})`"
              :disabled="busy || loading || unreferenced.length === 0"
              @click="removeUnreferenced()"
            >
              <Trash2 :size="14" />
            </button>
          </span>
        </div>

        <div class="settings-card assets-card">
          <div v-if="error" class="assets-notice assets-notice-error">{{ error }}</div>
          <div v-else-if="loading" class="assets-notice">正在扫描资产…</div>
          <div v-else-if="section.assets.length === 0" class="assets-notice">
            {{ section.empty }}
          </div>
          <div v-else class="assets-list">
            <div
              v-for="asset in section.assets"
              :key="asset.path"
              class="assets-item"
              :class="{ 'assets-item-orphan': asset.references.length === 0 }"
              :data-asset-name="asset.name"
              @mouseover="onItemMouseOver(asset, $event)"
              @mouseleave="schedulePopoverHide()"
              @focusin="onItemFocusIn(asset, $event)"
              @focusout="schedulePopoverHide()"
            >
              <div class="assets-item-head">
                <span class="assets-item-icon" aria-hidden="true"><Images :size="15" /></span>
                <button
                  class="assets-name"
                  :disabled="asset.references.length === 0"
                  :aria-label="asset.name"
                  @click="openAsset(asset)"
                >
                  {{ asset.name }}
                </button>
                <span class="assets-size">{{ formatSize(asset.size) }}</span>
                <span v-if="asset.references.length > 0" class="assets-badge">
                  {{ asset.references.length }} 处引用
                </span>
                <button
                  v-if="asset.references.length === 0"
                  class="assets-remove"
                  data-asset-remove
                  :disabled="busy"
                  title="移除"
                  aria-label="移除"
                  @click="removeOne(asset)"
                >
                  <Trash2 :size="13" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>

    <Teleport to="body">
      <div
        v-if="hoveredAsset"
        ref="popoverEl"
        class="assets-ref-popover"
        :class="{ 'assets-ref-popover-with-preview': canPreview(hoveredAsset) }"
        role="tooltip"
        :style="[popoverStyle, popoverReady ? null : { visibility: 'hidden' }]"
        @mouseenter="keepPopover()"
        @mouseleave="schedulePopoverHide()"
      >
        <div class="assets-ref-popover-body">
          <div
            v-if="canPreview(hoveredAsset)"
            class="assets-ref-preview-wrap"
            :style="previewBoxStyle"
            @wheel.prevent.stop="zoomPreview"
          >
            <img
              class="assets-ref-preview"
              :src="previewSrc(hoveredAsset)"
              :style="previewImageStyle"
              alt=""
              draggable="false"
              @load="onPreviewLoad"
            />
            <span v-if="previewZoom !== 1" class="assets-ref-preview-zoom">
              {{ Math.round(previewZoom * 100) }}%
            </span>
          </div>
          <div v-if="hoveredAsset.references.length > 0" class="assets-ref-info">
            <div class="assets-ref-popover-title">关联文档</div>
            <div class="assets-ref-popover-list">
              <button
                v-for="ref in hoveredAsset.references"
                :key="`${ref.docPath}:${ref.line}:${ref.column}`"
                class="assets-ref"
                :data-doc-path="ref.docPath"
                :data-line="ref.line"
                :data-column="ref.column"
                :title="`${ref.docPath} 第 ${ref.line} 行第 ${ref.column} 列`"
                @click="openReference(ref)"
              >
                <FileText :size="12" class="assets-ref-icon" aria-hidden="true" /><span class="assets-ref-text">{{ ref.docRel }}:{{ ref.line }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div
        v-if="confirmState"
        class="line-dialog-mask assets-confirm-mask"
        @mousedown.self="cancelRemoveAssets()"
      >
        <div
          class="line-dialog assets-confirm-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-label="移除资产"
        >
          <div class="line-dialog-head">移除资产</div>
          <div class="line-dialog-body">
            <div class="assets-confirm-message">{{ confirmState.prompt }}</div>
          </div>
          <div class="line-dialog-foot">
            <button
              ref="confirmCancelEl"
              type="button"
              class="line-dialog-btn"
              :disabled="busy"
              @click="cancelRemoveAssets()"
            >
              取消
            </button>
            <button
              type="button"
              class="line-dialog-btn assets-confirm-danger"
              :disabled="busy"
              @click="confirmRemoveAssets()"
            >
              {{ busy ? '正在移除…' : '移除' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>
