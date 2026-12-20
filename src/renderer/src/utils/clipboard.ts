/**
 * 复制纯文本。
 *
 * 渲染层是 secure 的自定义协议,`navigator.clipboard` 通常可用;万一不可用就退回
 * 临时 textarea + execCommand —— 这是唯一一条不依赖权限的退路。
 *
 * 返回是否成功,调用方据此决定给什么反馈(市场里的 hash、代码块的「已复制」)。
 */
/**
 * 复制富文本(纯文本 + HTML 同时写入剪贴板)。
 *
 * 表格复制靠它:贴进 Excel / Word 用 HTML 保持表格形状,贴回正文用 TSV 也能
 * 被 tablePaste 认成表格;只写纯文本会丢掉列对齐等信息。
 */
export async function copyRichText(text: string, html: string): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/plain': new Blob([text], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' })
        })
      ])
      return true
    }
  } catch {
    // 权限 / 文档失焦时退回 execCommand
  }
  const onCopy = (event: ClipboardEvent): void => {
    const data = event.clipboardData
    if (!data) return
    data.setData('text/plain', text)
    data.setData('text/html', html)
    event.preventDefault()
    event.stopPropagation()
  }
  document.addEventListener('copy', onCopy, true)
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    document.removeEventListener('copy', onCopy, true)
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const el = document.createElement('textarea')
      el.value = text
      el.style.position = 'fixed'
      el.style.opacity = '0'
      document.body.appendChild(el)
      el.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(el)
      return ok
    } catch {
      return false
    }
  }
}
