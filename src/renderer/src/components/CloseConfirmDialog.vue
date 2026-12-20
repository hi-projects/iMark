<script setup lang="ts">
/**
 * 关闭窗口时的未保存更改确认框。
 *
 * 主进程不再用系统 messageBox:原生弹窗不跟随主题,深色主题下会跳出一块
 * 浅色系统对话框。改用应用自己的 `.line-dialog` 外观,按钮顺序与语义保持不变。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { closeConfirmStore } from '../services/closeConfirm'
import { saveBeforeClose } from '../services/fileService'
import { api } from '../services/api'

const busy = ref(false)
const saveButton = ref<HTMLButtonElement | null>(null)

const names = computed(() => closeConfirmStore.names)
const multiple = computed(() => names.value.length > 1)
const message = computed(() =>
  multiple.value
    ? `有 ${names.value.length} 个文档有未保存的更改`
    : `是否保存对「${names.value[0] ?? ''}」的更改?`
)
const detail = computed(() =>
  multiple.value
    ? `${names.value.join('\n')}\n\n如果不保存就关闭,这些更改将丢失。`
    : '如果不保存就关闭,更改将丢失。'
)

watch(
  () => closeConfirmStore.open,
  open => {
    if (!open) return
    busy.value = false
    void nextTick(() => saveButton.value?.focus())
  }
)

function cancel(): void {
  if (busy.value) return
  closeConfirmStore.open = false
  api.cancelClose()
}

function discard(): void {
  if (busy.value) return
  closeConfirmStore.open = false
  api.notifySaveDone(true)
}

async function save(): Promise<void> {
  if (busy.value) return
  busy.value = true
  closeConfirmStore.open = false
  try {
    await saveBeforeClose()
  } finally {
    busy.value = false
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (!closeConfirmStore.open) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    cancel()
  } else if (e.key === 'Enter') {
    e.preventDefault()
    void save()
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown, true))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true))
</script>

<template>
  <Teleport to="body">
    <div
      v-if="closeConfirmStore.open"
      class="line-dialog-mask close-confirm-mask"
      @mousedown.self="cancel()"
    >
      <div
        class="line-dialog close-confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label="未保存的更改"
      >
        <div class="line-dialog-head">未保存的更改</div>
        <div class="line-dialog-body">
          <div class="close-confirm-message">{{ message }}</div>
          <div class="close-confirm-detail">{{ detail }}</div>
        </div>
        <div class="line-dialog-foot">
          <button type="button" class="line-dialog-btn" :disabled="busy" @click="cancel()">
            取消
          </button>
          <button type="button" class="line-dialog-btn" :disabled="busy" @click="discard()">
            不保存
          </button>
          <button
            ref="saveButton"
            type="button"
            class="line-dialog-btn line-dialog-primary"
            :disabled="busy"
            @click="save()"
          >
            {{ busy ? '正在保存…' : '保存' }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
