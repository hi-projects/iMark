/**
 * 扩展的模态请求：消息框、输入框、快速选择。
 *
 * 这些请求由主进程代扩展发出，**必须回一个值**：宿主进程里的 Promise 在等它，
 * 不回就是三百秒超时。界面这边排成队列逐个显示 —— 同时弹三个模态框，用户只看得到
 * 最上面那个，另外两个在背后吞点击。
 *
 * 没有按钮、非模态的 `showInformationMessage` 不进队列：它不需要用户做决定，
 * 走右下角气泡即可，然后立刻回 null（扩展拿到的语义与 VS Code 一致）。
 */

import { reactive } from 'vue'
import type { MainToRendererMessage } from '@shared/extensionProtocol'
import { api } from './api'
import { extensionById } from './extensionService'
import { pushNotice } from './notice'

export interface ExtensionUiMessageRequest {
  id: string
  kind: 'message'
  title: string
  level: 'info' | 'warning' | 'error'
  message: string
  detail?: string
  items: string[]
}

export interface ExtensionUiInputRequest {
  id: string
  kind: 'input'
  title: string
  prompt?: string
  /** prompt 画成标题旁的小问号（完整文字在悬停提示里） */
  promptAsHelp: boolean
  placeHolder?: string
  value: string
  password: boolean
  /** 扩展提供了 validateInput：输入时向宿主回问，错误直接画在输入框下方 */
  validateInput: boolean
}

export interface ExtensionUiPickItem {
  label: string
  description?: string
  detail?: string
  picked?: boolean
  icon?: string
  preview?: string
  tone?: 'accent' | 'warn' | 'muted'
}

export interface ExtensionUiPickRequest {
  id: string
  kind: 'pick'
  title: string
  placeHolder?: string
  canPickMany: boolean
  presentation: 'list' | 'choice' | 'gallery'
  items: ExtensionUiPickItem[]
}

export type ExtensionUiRequest =
  | ExtensionUiMessageRequest
  | ExtensionUiInputRequest
  | ExtensionUiPickRequest

export const extensionUiStore = reactive<{
  queue: ExtensionUiRequest[]
  /**
   * 卡片式选择点选后先留在原处：扩展随后弹出的系统文件框/输入框期间，
   * 这张框不能消失；等主进程通知 `ui.dismiss` 或下一个界面请求到来再移除。
   */
  kept: ExtensionUiPickRequest | null
}>({ queue: [], kept: null })

interface PendingInputValidation {
  resolve(error: string | null): void
  timer: ReturnType<typeof setTimeout>
}

const pendingInputValidations = new Map<string, PendingInputValidation>()
let validationSeq = 0

/**
 * 请宿主跑一次扩展的 validateInput。
 *
 * 只对带 `validateInput` 的输入框有意义。校验要绕 main → 宿主一个来回，
 * 8 秒不回按通过处理 —— 对话框不能因为校验超时变成死框，扩展在真正动手前
 * 本来也还有自己的兜底检查。
 */
export function validateExtensionUiInput(
  requestId: string,
  value: string
): Promise<string | null> {
  const validationId = `val-${++validationSeq}`
  return new Promise<string | null>(resolve => {
    const timer = setTimeout(() => {
      pendingInputValidations.delete(validationId)
      resolve(null)
    }, 8000)
    pendingInputValidations.set(validationId, { resolve, timer })
    try {
      api.sendExtensionMessage({ type: 'ui.validateInput', requestId, validationId, value })
    } catch (err) {
      // 窗口正在关闭：与 ui.response 一样，随它去
      pendingInputValidations.delete(validationId)
      clearTimeout(timer)
      console.error('[iMark] 扩展输入校验请求失败', err)
      resolve(null)
    }
  })
}

function settleInputValidation(validationId: string, error: string | null): void {
  const pending = pendingInputValidations.get(validationId)
  if (!pending) return
  pendingInputValidations.delete(validationId)
  clearTimeout(pending.timer)
  pending.resolve(error)
}

/** 请求本身不带显示名（主进程只传 ID）；查不到就退回一个中性称呼 */
function titleFor(extensionId: string | undefined): string {
  return (extensionId && extensionById(extensionId)?.descriptor.displayName) || '扩展'
}

function respond(requestId: string, value: string | string[] | null): void {
  try {
    api.sendExtensionMessage({ type: 'ui.response', requestId, value })
  } catch (err) {
    // 窗口正在关闭：主进程收不到应答，随它超时即可
    console.error('[iMark] 扩展界面请求应答失败', err)
  }
}

/**
 * 关闭队列最前面的请求，把结果回给主进程。
 *
 * `value` 为 null 表示用户取消 / 直接关掉。快速选择单选的返回值是标签字符串，
 * 多选是标签数组；主进程会按标签映射回扩展传进来的原始对象。
 */
export function resolveExtensionUi(value: string | string[] | null): void {
  const request = extensionUiStore.queue.shift()
  if (!request) return
  respond(request.id, value)
}

/**
 * 卡片式二选一：点选后把结果立刻回给扩展，但窗口先留在屏幕上，
 * 等扩展的下一步（系统文件选择框 / 输入框）结束再关闭。
 */
export function pickChoiceExtensionUi(value: string): void {
  const request = extensionUiStore.queue[0]
  if (!request || request.kind !== 'pick' || request.presentation !== 'choice') return
  extensionUiStore.queue.shift()
  extensionUiStore.kept = request
  respond(request.id, value)
}

function pushModalRequest(request: ExtensionUiRequest): void {
  extensionUiStore.kept = null
  extensionUiStore.queue.push(request)
}

function noticeLevel(level: 'info' | 'warning' | 'error'): 'info' | 'warn' | 'error' {
  return level === 'warning' ? 'warn' : level
}

export function handleExtensionUiMessage(message: MainToRendererMessage): boolean {
  switch (message.type) {
    case 'ui.showMessage': {
      const title = titleFor(message.extensionId)
      // 纯通知：不打断用户，也不占队列
      if (!message.options.modal && message.options.items.length === 0) {
        pushNotice(message.options.message, {
          title,
          level: noticeLevel(message.options.level),
          // 通知中心据此区分「扩展说的」与「应用自己说的」
          source: message.extensionId ? 'plugin' : 'app'
        })
        respond(message.requestId, null)
        return true
      }
      pushModalRequest({
        id: message.requestId,
        kind: 'message',
        title,
        level: message.options.level,
        message: message.options.message,
        ...(message.options.detail !== undefined ? { detail: message.options.detail } : {}),
        items: [...message.options.items]
      })
      return true
    }
    case 'ui.showInputBox': {
      pushModalRequest({
        id: message.requestId,
        kind: 'input',
        title: message.options.title || titleFor(message.extensionId),
        ...(message.options.prompt !== undefined ? { prompt: message.options.prompt } : {}),
        promptAsHelp: message.options.promptAsHelp === true,
        ...(message.options.placeHolder !== undefined
          ? { placeHolder: message.options.placeHolder }
          : {}),
        value: message.options.value ?? '',
        password: message.options.password === true,
        validateInput: message.options.validateInput === true
      })
      return true
    }
    case 'ui.showQuickPick': {
      pushModalRequest({
        id: message.requestId,
        kind: 'pick',
        title: message.options.title || titleFor(message.extensionId),
        ...(message.options.placeHolder !== undefined
          ? { placeHolder: message.options.placeHolder }
          : {}),
        canPickMany: message.options.canPickMany === true,
        presentation:
          message.options.presentation === 'choice'
            ? 'choice'
            : message.options.presentation === 'gallery'
              ? 'gallery'
              : 'list',
        items: message.options.items.map(item => ({
          label: item.label,
          ...(item.description !== undefined ? { description: item.description } : {}),
          ...(item.detail !== undefined ? { detail: item.detail } : {}),
          ...(item.picked !== undefined ? { picked: item.picked } : {}),
          ...(item.icon !== undefined ? { icon: item.icon } : {}),
          ...(item.preview !== undefined ? { preview: item.preview } : {}),
          ...(item.tone !== undefined ? { tone: item.tone } : {})
        }))
      })
      return true
    }
    case 'ui.validateInputResult':
      settleInputValidation(message.validationId, message.error)
      return true
    case 'ui.dismiss':
      extensionUiStore.kept = null
      return true
    default:
      return false
  }
}

/** 由 main.ts 在挂载后调用；返回取消订阅函数 */
export function initExtensionUiHost(): () => void {
  return api.onExtensionMessage(message => {
    handleExtensionUiMessage(message)
  })
}
