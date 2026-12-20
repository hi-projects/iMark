/**
 * 关闭脏标签页前的主题化确认框(画布等扩展标签走这里,不再弹系统原生提示)。
 */
import { reactive } from 'vue'

export type TabCloseChoice = 'save' | 'discard' | 'cancel'

export const tabCloseConfirmStore = reactive<{
  open: boolean
  fileName: string
}>({ open: false, fileName: '' })

let resolver: ((choice: TabCloseChoice) => void) | null = null

export function askTabCloseConfirm(fileName: string): Promise<TabCloseChoice> {
  if (resolver) {
    const previous = resolver
    resolver = null
    previous('cancel')
  }
  return new Promise<TabCloseChoice>(resolve => {
    resolver = resolve
    tabCloseConfirmStore.fileName = fileName
    tabCloseConfirmStore.open = true
  })
}

export function answerTabCloseConfirm(choice: TabCloseChoice): void {
  const resolve = resolver
  resolver = null
  tabCloseConfirmStore.open = false
  if (resolve) resolve(choice)
}
