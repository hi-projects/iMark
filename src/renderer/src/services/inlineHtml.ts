import type MarkdownIt from 'markdown-it'

/**
 * 行内 HTML 白名单。
 *
 * 只收"只影响排版、不能执行任何东西"的标签，属性只放行白名单里的展示属性
 * (见下方 STYLE_PROPERTIES 与 font 的 color / face / size)，其余一律丢弃 ——
 * 导出的 HTML 是要发给别人看的，事件属性 / href / 任意 CSS 都可能成为注入点。
 * 不在名单里的标签继续按字面转义显示(和 html:false 时代一致)：`<div>` /
 * `<script>` 不会被当成 HTML 渲染。
 *
 * 编辑器(editor/wysiwyg/rules.ts)与导出(services/exportHtml.ts)共用这一份
 * 名单与同一套属性校验,两边看到的标签集合和样式必须完全一致。
 */
export const INLINE_HTML_TAGS = [
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'sub',
  'sup',
  'kbd',
  'code',
  'span',
  'font',
  'br'
] as const

const INLINE_HTML_TAG_SET = new Set<string>(INLINE_HTML_TAGS)

/** 空元素:没有结束标签。目前只有 <br> 需要。 */
const VOID_HTML_TAGS = new Set(['br'])

export interface ParsedInlineTag {
  name: string
  closing: boolean
  /** 空元素(<br>),没有结束标签 */
  void: boolean
  /** 已校验并规范化成 CSS 的属性(`color:red;font-size:large`)；无属性时为空串 */
  style: string
}

/**
 * 从字符串**开头**匹配一个完整的开始/结束标签。
 *
 * 属性部分只用来定位 `>` 与提取白名单属性；含 `<` / `>` / 换行的"属性"直接不认 ——
 * 宁可让它按源码显示，也不做模糊猜测。
 */
const TAG_AT_START = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^<>\n]*?)?)\s*(\/?)\s*>/

// ---------- 属性解析与校验 ----------

/**
 * 解析标签里的属性串。只做词法切分：`name`、`name=value`、`name="value"`、
 * `name='value'`；重复属性保留第一次出现的值(与 HTML 解析器一致)。
 */
function parseAttributes(source: string): Map<string, string> {
  const attrs = new Map<string, string>()
  let i = 0
  const n = source.length
  while (i < n) {
    while (i < n && /\s/.test(source[i]!)) i++
    if (i >= n) break
    const nameMatch = /^[^\s=/>"']+/.exec(source.slice(i))
    if (!nameMatch) {
      i++
      continue
    }
    const name = nameMatch[0].toLowerCase()
    i += nameMatch[0].length
    while (i < n && /\s/.test(source[i]!)) i++
    let value = ''
    if (source[i] === '=') {
      i++
      while (i < n && /\s/.test(source[i]!)) i++
      if (source[i] === '"' || source[i] === "'") {
        const quote = source[i]!
        i++
        const start = i
        while (i < n && source[i] !== quote) i++
        value = source.slice(start, i)
        if (i < n) i++ // 跳过收尾引号
      } else {
        const start = i
        while (i < n && !/\s/.test(source[i]!)) i++
        value = source.slice(start, i)
      }
    }
    if (!attrs.has(name)) attrs.set(name, value)
  }
  return attrs
}

/** CSS 颜色:命名色、#hex(3/4/6/8 位)、rgb()/rgba()/hsl()/hsla() 纯数字写法 */
const COLOR_VALUE =
  /^(?:#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|[a-zA-Z]{3,20}|(?:rgb|rgba|hsl|hsla)\(\s*[0-9.%+,\s/-]+\s*\))$/

/** CSS 字号:绝对单位或关键字 */
const FONT_SIZE_VALUE =
  /^(?:(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|%|pt|vw|vh)|xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|smaller|larger)$/i

/** 字体族:字母/数字/中文/空格/逗号/连字符/下划线,不允许引号与 CSS 元字符 */
const FONT_FAMILY_VALUE = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff ,_-]*$/

const FONT_WEIGHT_VALUE = /^(?:normal|bold|bolder|lighter|[1-9]00)$/i
const FONT_STYLE_VALUE = /^(?:normal|italic|oblique)$/i
const TEXT_DECORATION_VALUE =
  /^(?:none|underline|overline|line-through)(?:\s+(?:underline|overline|line-through))*$/i
const VERTICAL_ALIGN_VALUE = /^(?:baseline|sub|super|top|middle|bottom|text-top|text-bottom)$/i

/** `style` 属性里允许出现的 CSS 属性 → 该属性值的合法格式 */
const STYLE_PROPERTIES: Record<string, RegExp> = {
  color: COLOR_VALUE,
  'background-color': COLOR_VALUE,
  'font-size': FONT_SIZE_VALUE,
  'font-family': FONT_FAMILY_VALUE,
  'font-weight': FONT_WEIGHT_VALUE,
  'font-style': FONT_STYLE_VALUE,
  'text-decoration': TEXT_DECORATION_VALUE,
  'vertical-align': VERTICAL_ALIGN_VALUE
}

function addStyleDeclaration(decls: Map<string, string>, prop: string, value: string): void {
  const rule = STYLE_PROPERTIES[prop]
  if (!rule || !value || /[!{}<>\\]/.test(value) || !rule.test(value)) return
  decls.delete(prop)
  decls.set(prop, value)
}

/** `style="..."` → 只保留白名单属性与合法值，后面的声明覆盖前面的 */
function parseStyleAttribute(source: string, decls: Map<string, string>): void {
  for (const part of source.split(';')) {
    const colon = part.indexOf(':')
    if (colon < 0) continue
    const prop = part.slice(0, colon).trim().toLowerCase()
    const value = part.slice(colon + 1).trim()
    addStyleDeclaration(decls, prop, value)
  }
}

/** HTML `<font size>` 的 1–7 档(及相对 ±n，基准 3)→ CSS 关键字 */
const FONT_SIZE_KEYWORDS = [
  'x-small',
  'small',
  'medium',
  'large',
  'x-large',
  'xx-large',
  'xxx-large'
] as const

function legacyFontSizeToCss(value: string): string | null {
  const v = value.trim()
  if (/^[1-7]$/.test(v)) return FONT_SIZE_KEYWORDS[Number(v) - 1] ?? null
  const relative = /^([+-])(\d{1,2})$/.exec(v)
  if (!relative) return null
  const delta = Number(relative[2]) * (relative[1] === '+' ? 1 : -1)
  const level = Math.min(7, Math.max(1, 3 + delta))
  return FONT_SIZE_KEYWORDS[level - 1] ?? null
}

/**
 * 标签属性 → 规范化的 CSS 声明串。
 *
 * - `<font>` 的 `color` / `face` / `size` 换成 `color` / `font-family` / `font-size`；
 * - 所有白名单标签的 `style` 只保留白名单属性；
 * - 其余属性(事件、class、href...)一律丢弃。
 * `font` 的展示属性先写入，`style` 后写入，因此 `style` 里的同名属性优先。
 */
function composeInlineStyle(attrs: Map<string, string>, tagName: string): string {
  const decls = new Map<string, string>()
  if (tagName === 'font') {
    const color = attrs.get('color')?.trim()
    if (color) addStyleDeclaration(decls, 'color', color)
    const face = attrs.get('face')?.trim()
    if (face) addStyleDeclaration(decls, 'font-family', face)
    const size = attrs.get('size')?.trim()
    if (size) {
      const cssSize = legacyFontSizeToCss(size)
      if (cssSize) addStyleDeclaration(decls, 'font-size', cssSize)
    }
  }
  const style = attrs.get('style')
  if (style) parseStyleAttribute(style, decls)
  return [...decls].map(([prop, value]) => `${prop}:${value}`).join(';')
}

function fromMatch(m: RegExpExecArray): ParsedInlineTag | null {
  const name = m[2]!.toLowerCase()
  const closing = m[1] === '/'
  const selfClosing = m[4] === '/'
  const attrText = m[3] ?? ''
  if (VOID_HTML_TAGS.has(name)) {
    // </br> 不是合法标签,自闭合与否都算 <br>
    if (closing) return null
    return { name, closing: false, void: true, style: '' }
  }
  // <b/> 这类"自闭合的非空元素"没有意义,交给源码态显示
  if (selfClosing) return null
  if (!INLINE_HTML_TAG_SET.has(name)) return null
  if (closing) {
    // 结束标签不允许带属性
    if (attrText.trim() !== '') return null
    return { name, closing: true, void: false, style: '' }
  }
  return { name, closing: false, void: false, style: composeInlineStyle(parseAttributes(attrText), name) }
}

/** 整段字符串恰好是一个白名单标签时返回解析结果(编辑器语法树里的 HTMLTag 节点用) */
export function parseInlineTag(source: string): ParsedInlineTag | null {
  const m = TAG_AT_START.exec(source)
  if (!m || m[0].length !== source.length) return null
  return fromMatch(m)
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** 规范化后的输出(去掉所有非白名单属性,标签名小写,样式统一成 style="...") */
export function canonicalInlineTag(tag: ParsedInlineTag): string {
  if (tag.closing) return `</${tag.name}>`
  if (tag.void) return `<${tag.name}>`
  return tag.style
    ? `<${tag.name} style="${escapeAttr(tag.style)}">`
    : `<${tag.name}>`
}

/**
 * 给 markdown-it 装一条行内规则,只把白名单标签转成 html_inline token。
 *
 * 刻意**不打开** `html: true`:那会让 markdown-it 自带的 html_block 规则生效,
 * `<div>` 开头的段落会把后面的 Markdown 整段吞成原始 HTML 块,现有文档的
 * 渲染结果会跟着变。这里只补行内识别,块级 HTML 维持"按字面显示"。
 */
export function installInlineHtml(md: MarkdownIt): void {
  md.inline.ruler.before('text', 'imark_inline_html', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x3c /* < */) return false
    const m = TAG_AT_START.exec(state.src.slice(state.pos))
    if (!m) return false
    const tag = fromMatch(m)
    if (!tag) return false
    if (!silent) {
      const token = state.push('html_inline', '', 0)
      token.content = canonicalInlineTag(tag)
    }
    state.pos += m[0].length
    return true
  })
}
