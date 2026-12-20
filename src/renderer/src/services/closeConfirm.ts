/**
 * 关闭窗口时的未保存确认状态(主进程发来 CloseConfirm → 渲染层弹主题化对话框)。
 */
import { reactive } from 'vue'

export const closeConfirmStore = reactive<{
  open: boolean
  names: string[]
}>({ open: false, names: [] })

export function openCloseConfirm(names: string[]): void {
  closeConfirmStore.names = [...names]
  closeConfirmStore.open = true
}
