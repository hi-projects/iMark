<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { ChevronDown, ChevronUp, FileJson, FolderOpen, Plus, RotateCcw, X } from 'lucide-vue-next'
import HelpTip from '../HelpTip.vue'
import SettingsSelect from '../SettingsSelect.vue'
import type { PluginEndpoint, PluginField, PluginTarget, PluginTargetResult } from '@shared/plugins'
import type { KnownProjectGitRemote } from '@shared/types'
import { api } from '../../services/api'
import { notifyError } from '../../services/notice'
import EndpointsField from './EndpointsField.vue'
import ExternalField from './ExternalField.vue'
import TargetsField from './TargetsField.vue'

const props = withDefaults(
  defineProps<{
    /** 外部设置字段需要;行首菜单对话框也复用本组件,那里不传 */
    extensionId?: string
    field: PluginField
    value: unknown
    /** password 字段的密钥掩码('' = 未配置) */
    hint: string
    /** targets 字段:目标 id → 密钥掩码 */
    targetSecrets: Record<string, string>
    /** targets 字段:每一行自己的动作(如「测试连接」) */
    targetActions: { id: string; label: string }[]
    /** targets 字段:每个目标的最近一次操作结果(id → ok/error;没有条目 = 还没操作过) */
    targetResults?: Record<string, PluginTargetResult>
    /** targets 字段(projectGit):所有已配置过的项目远程 */
    knownRemotes?: KnownProjectGitRemote[]
    /** directory 字段:留空时实际使用的目录(作为占位文字与选择器的起始位置) */
    defaultDirectory?: string
  }>(),
  { targetResults: () => ({}), extensionId: '', defaultDirectory: '' }
)

const emit = defineEmits<{
  (e: 'change', value: unknown): void
  (e: 'save-secret', value: string): void
  (e: 'clear-secret'): void
  (e: 'save-target-secret', targetId: string, value: string): void
  (e: 'clear-target-secret', targetId: string): void
  (e: 'run-action', targetId: string, actionId: string): void
  (e: 'use-known-remote', remote: KnownProjectGitRemote): void
}>()

/** 已配置的密钥默认收起输入框,点「更换」才展开 */
const replacing = ref(false)

/**
 * textarea 的本地草稿。
 *
 * 不能直接用 props.value 判断「是否改过默认值」:配置要经过 IPC 回写宿主再传回来,
 * 期间恢复图标会一直保持旧状态。草稿在每次 input 时同步,图标因此立即响应。
 */
const draft = ref(String(props.value ?? ''))
watch(
  () => props.value,
  value => {
    draft.value = String(value ?? '')
  }
)
const isDefault = computed(() => draft.value === String(props.field.default ?? ''))

function text(e: Event): string {
  return (e.target as HTMLInputElement | HTMLSelectElement).value
}

function onTextareaInput(e: Event): void {
  draft.value = (e.target as HTMLTextAreaElement).value
}

/**
 * 多行文本失焦提交。
 *
 * required 字段不允许空值:清空后直接还原成默认值并写回 DOM —— 只 emit 默认值不够,
 * 因为 prop 可能本来就是默认值,Vue 不会重新渲染这个 textarea。
 */
function onTextareaChange(e: Event): void {
  const input = e.target as HTMLTextAreaElement
  let value = input.value
  if (props.field.required && !value.trim()) {
    value = String(props.field.default ?? '')
    input.value = value
  }
  draft.value = value
  emit('change', value)
}

function resetToDefault(): void {
  draft.value = String(props.field.default ?? '')
  emit('change', props.field.default)
}

function clampNumber(value: number): number {
  let n = value
  if (typeof props.field.min === 'number') n = Math.max(props.field.min, n)
  if (typeof props.field.max === 'number') n = Math.min(props.field.max, n)
  return n
}

function numberValue(e: Event): number {
  const input = e.target as HTMLInputElement
  const raw = Number(input.value)
  if (!Number.isFinite(raw)) return props.field.default as number
  const next = clampNumber(raw)
  if (input.value !== String(next)) input.value = String(next)
  return next
}

/** 数值输入框右侧的上下微调按钮(与下拉框的箭头同一套图标样式) */
function stepNumber(delta: number): void {
  const raw = Number(props.value ?? props.field.default)
  const current = Number.isFinite(raw) ? raw : Number(props.field.default ?? 0)
  const step = typeof props.field.step === 'number' && props.field.step > 0 ? props.field.step : 1
  const next = clampNumber(Math.round((current + delta * step) * 1e6) / 1e6)
  emit('change', next)
}

function bool(e: Event): boolean {
  return (e.target as HTMLInputElement).checked
}

/**
 * 目录字段:点输入区弹系统文件夹选择器。
 *
 * 选中的正是默认目录时写回空串 —— 保持「跟随默认」,以后默认位置变了也能跟着走。
 */
async function pickDirectory(): Promise<void> {
  const current = String(props.value ?? '')
  const picked = await api.pickDirectory(current || props.defaultDirectory || null)
  if (!picked) return
  emit('change', picked === props.defaultDirectory ? '' : picked)
}

/** 目录字段:在系统文件管理器里打开当前生效的目录(留空时是默认目录) */
async function openDirectory(): Promise<void> {
  const dir = String(props.value ?? '') || props.defaultDirectory
  if (!dir) return
  const error = await api.openDirectory(dir)
  if (error) notifyError(`打开${props.field.label}`, new Error(error))
}

function onSecretInput(e: Event): void {
  const input = e.target as HTMLInputElement
  const value = input.value.trim()
  if (!value) return
  emit('save-secret', value)
  input.value = ''
  replacing.value = false
}

/**
 * 字符串列表字段(kind: 'list')的本地草稿。
 *
 * 与 textarea 同理:新增一行为空时不立刻提交,失焦/回车时才把非空项写回,
 * 避免配置里留下空字符串;外部值变化(保存回写、别的窗口改动)会重置草稿。
 */
const listDraft = ref<string[]>(normalizeList(props.value))
const listEl = ref<HTMLElement | null>(null)
watch(
  () => props.value,
  value => {
    listDraft.value = normalizeList(value)
  }
)

function normalizeList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(item => String(item ?? ''))
}

function emitList(): void {
  emit(
    'change',
    listDraft.value.map(item => item.trim()).filter(Boolean)
  )
}

function onListInput(index: number, e: Event): void {
  const next = [...listDraft.value]
  next[index] = (e.target as HTMLInputElement).value
  listDraft.value = next
}

function addListItem(): void {
  listDraft.value = [...listDraft.value, '']
  void nextTick(() => {
    const inputs = listEl.value?.querySelectorAll<HTMLInputElement>('input')
    const last = inputs?.[inputs.length - 1]
    last?.focus()
  })
}

function removeListItem(index: number): void {
  listDraft.value = listDraft.value.filter((_, i) => i !== index)
  emitList()
}

/** 紧凑标签列表(kind: 'tags')末尾的待添加值;平时只显示一个「+」 */
const tagDraft = ref('')
const tagInputEl = ref<HTMLInputElement | null>(null)
const tagEditing = ref(false)

function startAddTag(): void {
  tagEditing.value = true
  void nextTick(() => tagInputEl.value?.focus())
}

function cancelTag(): void {
  tagDraft.value = ''
  tagEditing.value = false
}

/**
 * 回车 / 失焦把草稿追加成标签，然后收起输入框、把「+」放回末尾。
 *
 * 空值不提交；重复值直接丢弃(语言候选重复没有意义)。
 */
function addTag(): void {
  const value = tagDraft.value.trim()
  tagDraft.value = ''
  tagEditing.value = false
  if (!value || listDraft.value.includes(value)) return
  listDraft.value = [...listDraft.value, value]
  emitList()
}

/** 打开该字段的独立数据文件（imark.storageFile） */
async function openStorageFile(): Promise<void> {
  if (!props.extensionId || !props.field.storageFile) return
  try {
    await api.openExtensionStorageFile(props.extensionId, props.field.key)
  } catch (err) {
    notifyError(`打开${props.field.label}文件`, err)
  }
}
</script>

<template>
  <!-- 外部 JSON 设置:值的唯一事实是目标文件 -->
  <ExternalField
    v-if="field.kind === 'external'"
    :extension-id="extensionId"
    :field="field"
  />

  <!-- 目标列表自带整块布局 -->
  <div v-else-if="field.kind === 'targets'" class="plugin-field">
    <TargetsField
      :field="field"
      :targets="Array.isArray(value) ? (value as PluginTarget[]) : []"
      :secrets="targetSecrets"
      :target-actions="targetActions"
      :target-results="targetResults"
      :known-remotes="knownRemotes ?? []"
      @change="emit('change', $event)"
      @save-secret="(id, v) => emit('save-target-secret', id, v)"
      @clear-secret="id => emit('clear-target-secret', id)"
      @run-action="(id, actionId) => emit('run-action', id, actionId)"
      @use-remote="(_id, remote) => emit('use-known-remote', remote)"
    />
  </div>

  <!-- 地址列表:一行一张卡片,卡片里是地址 + 模型 + 该行自己的密钥 -->
  <div v-else-if="field.kind === 'endpoints'" class="plugin-field">
    <EndpointsField
      :field="field"
      :endpoints="Array.isArray(value) ? (value as PluginEndpoint[]) : []"
      :secrets="targetSecrets"
      :target-actions="targetActions"
      :target-results="targetResults"
      @change="emit('change', $event)"
      @save-secret="(id, v) => emit('save-target-secret', id, v)"
      @clear-secret="id => emit('clear-target-secret', id)"
      @run-action="(id, actionId) => emit('run-action', id, actionId)"
    />
  </div>

  <!-- 多行文本:标签在上、控件占满整行;标题旁始终有恢复默认图标 -->
  <div v-else-if="field.kind === 'textarea'" class="plugin-field plugin-field-block">
    <div class="plugin-field-head">
      <span class="plugin-field-label">
        {{ field.label }}
        <HelpTip v-if="field.description" :text="field.description" />
      </span>
      <div v-if="field.resettable" class="plugin-field-actions">
        <button
          type="button"
          class="plugin-icon-btn plugin-icon-btn-accent"
          :title="isDefault ? '当前已是默认提示词' : '恢复默认提示词'"
          aria-label="恢复默认提示词"
          :disabled="isDefault"
          @click="resetToDefault"
        >
          <RotateCcw :size="14" />
        </button>
      </div>
    </div>
    <textarea
      class="plugin-input plugin-textarea"
      :rows="field.rows ?? 8"
      :value="draft"
      :placeholder="field.placeholder"
      @input="onTextareaInput"
      @change="onTextareaChange"
    />
  </div>

  <!-- 字符串列表:标签在上,点 + 追加一行输入框 -->
  <div v-else-if="field.kind === 'list'" class="plugin-field plugin-field-block">
    <div class="plugin-field-head">
      <span class="plugin-field-label">
        {{ field.label }}
        <HelpTip v-if="field.description" :text="field.description" />
      </span>
      <div class="plugin-field-actions">
        <button
          type="button"
          class="plugin-icon-btn plugin-icon-btn-accent"
          title="添加参数"
          aria-label="添加参数"
          @click="addListItem"
        >
          <Plus :size="14" />
        </button>
      </div>
    </div>
    <div ref="listEl" class="plugin-list">
      <div v-for="(item, index) in listDraft" :key="index" class="plugin-list-row">
        <input
          class="plugin-input"
          type="text"
          :value="item"
          :placeholder="field.placeholder"
          spellcheck="false"
          @input="onListInput(index, $event)"
          @change="emitList"
          @keydown.enter.prevent="emitList"
        />
        <button
          type="button"
          class="plugin-icon-btn"
          title="删除"
          aria-label="删除"
          @click="removeListItem(index)"
        >
          <X :size="13" />
        </button>
      </div>
      <p v-if="listDraft.length === 0" class="plugin-list-empty">
        还没有参数。点右上角的 + 添加。
      </p>
    </div>
  </div>

  <!-- 紧凑字符串列表:值以标签形式换行排列,末尾输入框回车 / 失焦追加 -->
  <div v-else-if="field.kind === 'tags'" class="plugin-field plugin-field-block">
    <div class="plugin-field-head">
      <span class="plugin-field-label">
        {{ field.label }}
        <HelpTip v-if="field.description" :text="field.description" />
      </span>
      <button
        v-if="field.storageFile && extensionId"
        type="button"
        class="plugin-icon-btn plugin-storage-file"
        :title="`打开 ${field.storageFile}`"
        aria-label="打开数据文件"
        @click="openStorageFile"
      >
        <FileJson :size="13" />
      </button>
    </div>
    <div class="plugin-tags">
      <span v-for="(item, index) in listDraft" :key="`${item}-${index}`" class="plugin-tag">
        <span class="plugin-tag-text">{{ item }}</span>
        <button
          type="button"
          class="plugin-tag-remove"
          aria-label="删除"
          @click.stop="removeListItem(index)"
        >
          <X :size="11" />
        </button>
      </span>
      <input
        v-if="tagEditing"
        ref="tagInputEl"
        v-model="tagDraft"
        class="plugin-tag-input"
        type="text"
        spellcheck="false"
        @keydown.enter.prevent="addTag"
        @keydown.esc.prevent="cancelTag"
        @blur="addTag"
      />
      <button
        v-else
        type="button"
        class="plugin-tag-add"
        title="添加"
        aria-label="添加"
        @click.stop="startAddTag"
      >
        <Plus :size="13" />
      </button>
    </div>
  </div>

  <!-- 其余字段统一「标签在左、控件在右」一行 -->
  <div v-else class="plugin-field plugin-field-row">
    <!-- 标签与问号占固定宽度的一格,后面的控件(输入框/开关)因此左边缘对齐 -->
    <span class="plugin-field-label">
      {{ field.label }}
      <HelpTip v-if="field.description" :text="field.description" />
    </span>

    <label v-if="field.kind === 'boolean'" class="plugin-switch">
      <input type="checkbox" :checked="Boolean(value)" @change="emit('change', bool($event))" />
      <span class="plugin-switch-track" />
    </label>

    <div v-else-if="field.kind === 'directory'" class="plugin-dir-control">
      <button
        type="button"
        class="plugin-input plugin-dir-trigger"
        :class="{ 'plugin-dir-placeholder': !String(value ?? '') }"
        :title="
          String(value ?? '') ||
          (defaultDirectory ? `默认目录：${defaultDirectory}` : '点击选择文件夹')
        "
        @click="pickDirectory"
      >
        {{ String(value ?? '') || defaultDirectory || '点击选择文件夹…' }}
      </button>
      <button
        v-if="String(value ?? '') || defaultDirectory"
        type="button"
        class="plugin-icon-btn"
        :title="`打开${field.label}`"
        :aria-label="`打开${field.label}`"
        @click="openDirectory"
      >
        <FolderOpen :size="14" />
      </button>
      <button
        v-if="String(value ?? '')"
        type="button"
        class="plugin-btn"
        @click="emit('change', '')"
      >
        使用默认
      </button>
    </div>

    <input
      v-else-if="field.kind === 'text'"
      class="plugin-input plugin-field-control"
      type="text"
      :value="String(value ?? '')"
      :placeholder="field.placeholder"
      @change="emit('change', text($event))"
    />

    <div v-else-if="field.kind === 'number'" class="plugin-num-control">
      <input
        class="plugin-input plugin-input-num"
        type="number"
        :value="Number(value ?? field.default)"
        :min="field.min"
        :max="field.max"
        :step="field.step ?? 'any'"
        @change="emit('change', numberValue($event))"
      />
      <span class="plugin-num-steps">
        <button
          type="button"
          class="plugin-num-step"
          title="增加"
          aria-label="增加"
          @click="stepNumber(1)"
        >
          <ChevronUp :size="11" />
        </button>
        <button
          type="button"
          class="plugin-num-step"
          title="减少"
          aria-label="减少"
          @click="stepNumber(-1)"
        >
          <ChevronDown :size="11" />
        </button>
      </span>
    </div>

    <div v-else-if="field.kind === 'select'" class="plugin-select-control">
      <SettingsSelect
        :model-value="String(value ?? '')"
        :options="field.options ?? []"
        @update:model-value="emit('change', $event)"
      />
    </div>

    <template v-else-if="field.kind === 'password'">
      <b v-if="hint && !replacing" class="plugin-secret-mask plugin-secret-on">{{ hint }}</b>
      <input
        v-if="!hint || replacing"
        class="plugin-input plugin-field-control"
        type="password"
        :placeholder="field.placeholder ?? '粘贴令牌后回车或失焦保存'"
        @change="onSecretInput($event)"
      />
      <button v-if="hint && replacing" class="plugin-btn" @click="replacing = false">取消</button>
      <button v-if="hint && !replacing" class="plugin-btn" @click="replacing = true">更换</button>
      <button v-if="hint" class="plugin-btn" @click="emit('clear-secret')">清除</button>
    </template>
  </div>
</template>
