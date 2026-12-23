import type { MermaidConfig } from 'mermaid'

/**
 * Mermaid 渲染服务:编辑器 widget 与导出 HTML 共用同一条渲染路径。
 *
 * 三条纪律:
 * 1. **动态 import**:mermaid 的构建产物有几 MB,没写过 mermaid 的文档不该为它付启动成本;
 * 2. **串行队列**:mermaid.render 会在 document.body 里挂临时容器,并发渲染会互相踩;
 * 3. **结果缓存**:滚动、改一个字都会让装饰层整体重建,同一段源码会被反复要很多次。
 *
 * 主题决定的不只是颜色:`theme` 与 `themeVariables` 在 initialize 时烘进 SVG,
 * 切主题后必须重新渲染(见 wysiwyg/build.ts 的 MutationObserver),不能靠 CSS 变量。
 */

export type MermaidTheme = 'light' | 'dark'

/**
 * 流程图节点标签区域的最小宽度。
 *
 * Mermaid 12 默认是 120px;短标签会被强行撑宽,而菱形节点的边长是按
 * 「标签宽 + 标签高」算的,判断框会被放大到近 140px。用 Mermaid 自己的
 * 配置项把最小值降下来,菱形和短节点都回到正常尺寸。Advanced Edit 注入的
 * 默认 frontmatter 也写同一个值;单个图仍可在 frontmatter 里覆盖。
 */
export const MERMAID_MIN_NODE_WIDTH = 40

const MAX_CACHE = 80
const cache = new Map<string, string>()

/** 同一时刻只跑一个 render;失败也不许断链 */
let chain: Promise<void> = Promise.resolve()
let seq = 0

type Mermaid = typeof import('mermaid').default
let mermaid: Mermaid | null = null
let initializedTheme: MermaidTheme | null = null

const FONT_FAMILY = "'Segoe UI', 'Microsoft YaHei', 'PingFang SC', 'Hiragino Sans GB', sans-serif"

/**
 * 图表在编辑器里的卡片底色(与 tokens.css 的 --bg-codeblock 一致)。
 * 导出统一走亮色,取亮色那一档。
 */
const CARD_BG: Record<MermaidTheme, string> = {
  light: '#f6f8fa',
  dark: '#212121'
}

function configFor(theme: MermaidTheme): MermaidConfig {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    // 语法错的图由我们自己画错误框,不让 mermaid 往文档里塞它的 error svg
    suppressErrorRendering: true,
    theme: theme === 'dark' ? 'dark' : 'default',
    fontFamily: FONT_FAMILY,
    themeVariables: {
      fontFamily: FONT_FAMILY,
      fontSize: '15px',
      background: CARD_BG[theme]
    },
    flowchart: {
      minNodeWidth: MERMAID_MIN_NODE_WIDTH
    }
  }
}

async function loadMermaid(theme: MermaidTheme): Promise<Mermaid> {
  if (!mermaid) {
    const mod = await import('mermaid')
    mermaid = mod.default
    // 本地注册 Lucide 图标包(与应用自身的图标集同源),支持 `A@{ icon: "lucide:user" }`
    // 这类 icon shape;走 ?raw 是刻意的:600KB JSON 若让 TS 推导字面量类型会拖垮 vue-tsc
    mermaid.registerIconPacks([
      {
        name: 'lucide',
        loader: async () =>
          JSON.parse((await import('@iconify-json/lucide/icons.json?raw')).default)
      }
    ])
  }
  if (initializedTheme !== theme) {
    mermaid.initialize(configFor(theme))
    initializedTheme = theme
  }
  return mermaid
}

/** 当前界面主题下的图表配色(深色用 mermaid 的 dark 主题) */
export function currentMermaidTheme(): MermaidTheme {
  return document.documentElement.dataset.theme === 'light' || !document.documentElement.dataset.theme
    ? 'light'
    : 'dark'
}

/**
 * 缓存命中的 SVG 要换一个新 id。
 *
 * Mermaid 把图表 id 写进 SVG 的 `id="imark-mermaid-N"`,样式表也用它做作用域
 * (`#imark-mermaid-N .node …`)。同一段源码在文档里出现两次、或编辑器重建时复用
 * 缓存,直接返回同一份字符串就会产生重复 id —— 导出 HTML 里尤其明显。这里把旧 id
 * 整体替换成新分配的 id(含内部 marker 的 `id`/`url(#…)` 引用)。
 */
function withUniqueId(svg: string): string {
  const match = /\bid="([^"]+)"/.exec(svg)
  if (!match) return svg
  const oldId = match[1]!
  return svg.split(oldId).join(`imark-mermaid-${++seq}`)
}

/**
 * 流程图里的括号是语法字符(`(` 开始节点形状),不是普通文本。
 *
 * Mermaid 要求标签里出现括号时用双引号把整段标签包起来(`D{"reset() 成功?"}`),
 * 但手写或模型生成的图经常直接写 `D{reset() 成功?}`。这里在解析失败时做一次
 * 保守修复:只给「含括号、还没加引号」的节点标签补上双引号,让这类图也能渲染。
 * 已经合法的源码不会走到这里;非流程图原样返回。
 */
function repairFlowchartLabels(source: string): string {
  if (!isFlowchartSource(source)) return source
  // 先遮住引号字符串、反引号字符串和注释行,避免把已带引号的标签 / init 指令再包一层
  const saved: string[] = []
  const masked = source.replace(/"[^"\n]*"|`[^`\n]*`|%%[^\n]*/g, match => {
    const token = `\uE000${saved.length}\uE001`
    saved.push(match)
    return token
  })
  const shapes =
    /\{\{([^{}\n]*)\}\}|\(\[([^\[\]\n]*)\]\)|\[\(([^\[\]\n]*)\)\]|\[\[([^\[\]\n]*)\]\]|\{([^{}\n]*)\}|\[([^\[\]\n]*)\]/g
  const quote = (content: string): string | null => {
    if (!/[()]/.test(content)) return null
    const trimmed = content.trimStart()
    if (trimmed.startsWith('"') || trimmed.startsWith('`') || content.includes('"')) return null
    return `"${content}"`
  }
  const repaired = masked.replace(
    shapes,
    (whole, hex, stadium, cylinder, subroutine, diamond, square) => {
      if (hex !== undefined) {
        const q = quote(hex)
        return q ? `{{${q}}}` : whole
      }
      if (stadium !== undefined) {
        const q = quote(stadium)
        return q ? `([${q}])` : whole
      }
      if (cylinder !== undefined) {
        const q = quote(cylinder)
        return q ? `[(${q})]` : whole
      }
      if (subroutine !== undefined) {
        const q = quote(subroutine)
        return q ? `[[${q}]]` : whole
      }
      if (diamond !== undefined) {
        const q = quote(diamond)
        return q ? `{${q}}` : whole
      }
      if (square !== undefined) {
        const q = quote(square)
        return q ? `[${q}]` : whole
      }
      return whole
    }
  )
  return repaired.replace(/\uE000(\d+)\uE001/g, (_, index: string) => saved[Number(index)] ?? '')
}

/** 去掉 frontmatter / 注释 / 指令行后,第一行是不是 flowchart / graph */
function isFlowchartSource(source: string): boolean {
  const body = source.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('%%')) continue
    return /^(?:flowchart|graph)(?:\s|$)/i.test(line)
  }
  return false
}

/** 渲染一段 mermaid 源码,返回内联 SVG;失败时 reject(调用方负责展示错误) */
export function renderMermaid(source: string, theme: MermaidTheme): Promise<string> {
  const key = `${theme}\u0000${source}`
  const hit = cache.get(key)
  if (hit !== undefined) return Promise.resolve(withUniqueId(hit))

  const job = chain.then(async () => {
    // 排队期间可能已被别人渲染好
    const again = cache.get(key)
    if (again !== undefined) return withUniqueId(again)

    const api = await loadMermaid(theme)
    let result
    try {
      result = await api.render(`imark-mermaid-${++seq}`, source)
    } catch (err) {
      // 解析失败时尝试补引号再渲染一次;仍失败就抛原始错误,错误信息才对应源码
      const repaired = repairFlowchartLabels(source)
      if (repaired === source) throw err
      try {
        result = await api.render(`imark-mermaid-${++seq}`, repaired)
      } catch {
        throw err
      }
    }
    cache.set(key, result.svg)
    if (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    return result.svg
  })

  // 队列本身吞掉错误(否则一次语法错误会让后续所有图表都跟着 reject);
  // 但返回给调用方的 job 保留错误,由 widget / 导出层决定怎么展示
  chain = job.then(
    () => undefined,
    () => undefined
  )
  return job
}

/** 把任意异常压成一句可展示的说明(mermaid 的语法错误常常是多行) */
export function mermaidErrorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.trim() || '未知错误'
}
