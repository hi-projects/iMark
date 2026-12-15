/**
 * Advanced Edit 在编辑器侧的生效配置。
 *
 * 围栏语言补全和 Mermaid init 注入都发生在渲染层（CodeMirror），但开关与参数
 * 由 Advanced Edit 扩展的设置面板维护。这里直接读渲染层缓存的扩展视图：
 * 扩展被停用 / 卸载 / 设置被改，下一次查询立刻生效，不需要重建编辑器。
 *
 * 扩展视图还没加载（启动早期、读取失败）时按「未启用」处理 —— 两个功能都
 * 不会先冒出来再消失。
 */

import { extensionStore } from '../services/extensionService'

export const ADVANCED_EDIT_ID = 'imark.advanced-edit'

export interface FenceToolsConfig {
  /** 扩展已安装且启用；false 时下面两个功能都关 */
  enabled: boolean
  /** ``` 后的语言补全 */
  completion: boolean
  /** 语言候选（已去空白、去重，保留配置顺序） */
  languages: string[]
  /** ```mermaid 回车后自动注入 frontmatter 配置块 */
  mermaidInit: boolean
  /** 注入的 fontSize（px） */
  mermaidFontSize: number
}

const FONT_SIZE_DEFAULT = 12
const FONT_SIZE_MIN = 6
const FONT_SIZE_MAX = 48

const OFF: FenceToolsConfig = {
  enabled: false,
  completion: false,
  languages: [],
  mermaidInit: false,
  mermaidFontSize: FONT_SIZE_DEFAULT
}

function clampFontSize(value: unknown): number {
  const size = Math.round(Number(value))
  if (!Number.isFinite(size)) return FONT_SIZE_DEFAULT
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, size))
}

export function fenceToolsConfig(): FenceToolsConfig {
  const extension = extensionStore.list.find(item => item.descriptor.id === ADVANCED_EDIT_ID)
  if (!extension || !extension.enabled) return OFF

  const config = extension.config ?? {}
  const rawLanguages = config[`${ADVANCED_EDIT_ID}.fenceLanguages`]
  const languages = Array.isArray(rawLanguages)
    ? [...new Set(rawLanguages.map(value => String(value).trim()).filter(Boolean))]
    : []

  return {
    enabled: true,
    // 缺字段时按开启处理：清单默认值已经由主进程补进 config，这里只是兜底
    completion: config[`${ADVANCED_EDIT_ID}.fenceCompletion`] !== false,
    languages,
    mermaidInit: config[`${ADVANCED_EDIT_ID}.mermaidInit`] !== false,
    mermaidFontSize: clampFontSize(config[`${ADVANCED_EDIT_ID}.mermaidFontSize`])
  }
}
