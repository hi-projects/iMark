<script setup lang="ts">
/** 关闭未保存的扩展标签(如画布)前的主题化确认框。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { tabCloseConfirmStore, answerTabCloseConfirm } from '../services/tabCloseConfirm'

const saveButton = ref<HTMLButtonElement | null>(null)
const message = computed(() => `是否保存对「${tabCloseConfirmStore.fileName}」的更改?`)

watch(
  () => tabCloseConfirmStore.open,
  open => {
    if (open) void nextTick(() => saveButton.value?.focus())
  }
)

function onKeydown(e: KeyboardEvent): void {
  if (!tabCloseConfirmStore.open) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    answerTabCloseConfirm('cancel')
  } else if (e.key === 'Enter') {
    e.preventDefault()
    answerTabCloseConfirm('save')
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown, true))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, true))
</script>

<template>
  <Teleport to="body">
    <div
      v-if="tabCloseConfirmStore.open"
      class="line-dialog-mask close-confirm-mask"
      @mousedown.self="answerTabCloseConfirm('cancel')"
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
          <div class="close-confirm-detail">如果不保存就关闭,更改将丢失。</div>
        </div>
        <div class="line-dialog-foot">
          <button
            type="button"
            class="line-dialog-btn"
            @click="answerTabCloseConfirm('cancel')"
          >
            取消
          </button>
          <button
            type="button"
            class="line-dialog-btn"
            @click="answerTabCloseConfirm('discard')"
          >
            不保存
          </button>
          <button
            ref="saveButton"
            type="button"
            class="line-dialog-btn line-dialog-primary"
            @click="answerTabCloseConfirm('save')"
          >
            保存
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
