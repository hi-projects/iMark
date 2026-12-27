/**
 * 验收:中文与英文 / 符号之间的自动留白。
 *
 * 需求是「渲染时留出空隙,源码里不要多出空格」:
 *   1. `.cm-content` 开启 `text-autospace`,处理中文 ↔ 英文 / 数字;
 *   2. 中文 ↔ 符号(数学 / 货币 / 符号类)由 `cm-md-symbol-gap-*` 补 1/8em,
 *      句读标点(，。！？等)不补;
 *   3. 行内代码 / 代码块 / 公式源码仍是字面内容,不自动留白;
 *   4. 文档文本与磁盘内容里没有多出来的空格。
 *
 * 跑法(先 `npx electron-vite build`):
 *   node verify/run.mjs autospace
 */

import { app, BrowserWindow, protocol } from 'electron'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { loadSettings } from '../src/main/settings'
import { createMainWindow } from '../src/main/window'

protocol.registerSchemesAsPrivileged([
  { scheme: 'imark', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

// 验收窗口一律不显示
const proto = BrowserWindow.prototype as unknown as Record<string, () => void>
proto.show = () => {}
proto.maximize = () => {}
proto.unmaximize = () => {}

const DOC = [
  '默认abc间距',
  '这是a中文',
  '这是a',
  '默认`abc`间距',
  '中文+符号',
  '中文，符号',
  '中文≈符号',
  '中文$符号',
  '',
  '```text',
  '中文abc',
  '```',
  '',
  '属性_node',
  '中文_中文',
  '_中文',
  'snake_case',
  ''
].join('\n')

let pass = 0
let fail = 0

function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass += 1
    console.log(`  ✓ ${label}`)
  } else {
    fail += 1
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    console.error('拒绝运行:必须带 --user-data-dir(用 `node verify/run.mjs autospace` 跑会自动带上)')
    app.exit(2)
    return
  }

  await app.whenReady()
  registerIpc()
  registerImarkProtocol()

  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  const note = join(vault, 'probe.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, DOC, 'utf8')
  await writeFile(
    join(ud, 'settings.json'),
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: note,
        marketUrl: '',
        autoSave: false,
        lineWrapping: true,
        editorFontSize: 14,
        editorFontSizeVersion: 2
      },
      null,
      2
    ),
    'utf8'
  )

  const settings = await loadSettings()
  const win = createMainWindow(settings)
  win.setContentSize(1000, 700)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1500)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>

  console.log('\n【A】自动留白全部关闭')
  const styles = await evalJs<{
    supported: boolean
    content: string
    inlineCode: string
    codeBlock: string
    texts: string[]
  }>(`
    (() => {
      const content = document.querySelector('.cm-content')
      const code = document.querySelector('.cm-md-inlinecode')
      const block = document.querySelector('.cm-md-code')
      return {
        supported: CSS.supports('text-autospace', 'normal'),
        content: content ? getComputedStyle(content).textAutospace : '',
        inlineCode: code ? getComputedStyle(code).textAutospace : '',
        codeBlock: block ? getComputedStyle(block).textAutospace : '',
        texts: [...document.querySelectorAll('.cm-content .cm-line')].map(el => el.textContent ?? '')
      }
    })()`)
  check('浏览器支持 text-autospace', styles.supported, JSON.stringify(styles))
  check('正文开启自动留白', styles.content === 'normal', styles.content)
  check('行内代码关闭自动留白', styles.inlineCode === 'no-autospace', styles.inlineCode)
  check('代码块关闭自动留白', styles.codeBlock === 'no-autospace', styles.codeBlock)

  const noSpaceLines = styles.texts.filter(text => text.includes('默认abc间距'))
  check(
    'DOM 文本里没有自动插入的空格',
    noSpaceLines.length >= 2 && noSpaceLines.every(text => text === '默认abc间距'),
    JSON.stringify(noSpaceLines)
  )

  console.log('\n【B】中文与英文之间保留浏览器自动留白')
  const widths = await evalJs<{ on: number; off: number; codeMargin: number; codePadding: number }>(`
    (() => {
      const content = document.querySelector('.cm-content')
      const lines = [...document.querySelectorAll('.cm-content .cm-line')]
      const plain = lines.find(
        el => el.textContent === '默认abc间距' && !el.querySelector('.cm-md-inlinecode')
      )
      const code = lines
        .find(el => el.querySelector('.cm-md-inlinecode'))
        ?.querySelector('.cm-md-inlinecode')
      if (!content || !plain) return { on: 0, off: 0, codeMargin: 0, codePadding: 0 }
      const width = () => {
        const r = document.createRange()
        r.selectNodeContents(plain)
        return r.getBoundingClientRect().width
      }
      const on = width()
      content.style.textAutospace = 'no-autospace'
      const off = width()
      content.style.removeProperty('text-autospace')
      const cs = code ? getComputedStyle(code) : null
      return {
        on,
        off,
        codeMargin: cs ? parseFloat(cs.marginLeft) + parseFloat(cs.marginRight) : 0,
        codePadding: cs ? parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) : 0
      }
    })()`)
  check(
    '中文与英文之间确实多出排版间距',
    widths.on > widths.off + 1,
    JSON.stringify(widths)
  )
  check(
    '行内代码没有左右内边距,只在紧邻中文的一侧补自动留白',
    widths.codePadding === 0 && widths.codeMargin > 0,
    JSON.stringify(widths)
  )

  const inlineSpace = await evalJs<{ cls: string; left: number; right: number } | null>(`
    (() => {
      const code = document.querySelector('.cm-md-inlinecode')
      if (!code) return null
      const cs = getComputedStyle(code)
      return {
        cls: code.className,
        left: parseFloat(cs.marginLeft),
        right: parseFloat(cs.marginRight)
      }
    })()`)
  check(
    '紧贴中文的行内代码两侧都挂了留白类',
    !!inlineSpace &&
      inlineSpace.cls.includes('cm-md-inlinecode-space-before') &&
      inlineSpace.cls.includes('cm-md-inlinecode-space-after') &&
      inlineSpace.left > 0 &&
      inlineSpace.right > 0,
    JSON.stringify(inlineSpace)
  )

  console.log('\n【B2】中文与符号之间补空隙;句读标点不补')
  const symbolGaps = await evalJs<{
    plus: { left: number; right: number; text: string } | null
    approx: { left: number; right: number; text: string } | null
    dollar: { left: number; right: number; text: string } | null
    punctuationMarked: boolean
    texts: string[]
  }>(`
    (() => {
      const lineOf = text =>
        [...document.querySelectorAll('.cm-content .cm-line')]
          .find(el => (el.textContent || '').includes(text))
      const gap = (text, cls) => {
        const el = lineOf(text)?.querySelector('.' + cls)
        if (!el) return null
        const cs = getComputedStyle(el)
        return {
          left: parseFloat(cs.marginLeft),
          right: parseFloat(cs.marginRight),
          text: el.textContent || ''
        }
      }
      return {
        plus: gap('中文+符号', 'cm-md-symbol-gap-left'),
        approx: gap('中文≈符号', 'cm-md-symbol-gap-left'),
        dollar: gap('中文$符号', 'cm-md-symbol-gap-left'),
        punctuationMarked: !!lineOf('中文，符号')?.querySelector(
          '.cm-md-symbol-gap-left, .cm-md-symbol-gap-right'
        ),
        texts: ['中文+符号', '中文，符号', '中文≈符号', '中文$符号'].map(text =>
          lineOf(text)?.textContent ?? ''
        )
      }
    })()`)
  console.log(`     ${JSON.stringify(symbolGaps)}`)
  check('中文与 `+` 之间补了空隙', !!symbolGaps.plus && symbolGaps.plus.left > 0, JSON.stringify(symbolGaps.plus))
  check('中文与 `≈` 之间补了空隙', !!symbolGaps.approx && symbolGaps.approx.left > 0, JSON.stringify(symbolGaps.approx))
  check('中文与 `$` 之间补了空隙', !!symbolGaps.dollar && symbolGaps.dollar.left > 0, JSON.stringify(symbolGaps.dollar))
  check('句读标点（，）不补空隙', !symbolGaps.punctuationMarked)
  check(
    '符号行文本没有被写入空格',
    symbolGaps.texts.every(text => !/\\s/.test(text)),
    JSON.stringify(symbolGaps.texts)
  )

  console.log('\n【B3】下划线与汉字之间补空隙;与英文之间保持标识符原样')
  const underscoreGaps = await evalJs<{
    cjkBefore: { left: number; right: number; cls: string } | null
    cjkBoth: { left: number; right: number; cls: string } | null
    cjkAfter: { left: number; right: number; cls: string } | null
    snakeMarked: boolean
    snakeUnderscore: { left: number; right: number } | null
    texts: string[]
  }>(`
    (() => {
      const lineOf = text =>
        [...document.querySelectorAll('.cm-content .cm-line')]
          .find(el => (el.textContent || '') === text)
      const underscore = text => {
        const line = lineOf(text)
        if (!line) return null
        const spans = [...line.querySelectorAll('span')].filter(s => (s.textContent || '').includes('_'))
        if (!spans.length) return { left: 0, right: 0, cls: '' }
        // 多个 mark 可能形成嵌套 span:逐层累加 margin
        const all = spans.flatMap(s => [s, ...s.querySelectorAll('span')])
        const cs = all.map(s => getComputedStyle(s))
        const cls = spans.map(s => s.className).join(' ')
        return {
          left: Math.max(0, ...cs.map(c => parseFloat(c.marginLeft) || 0)),
          right: Math.max(0, ...cs.map(c => parseFloat(c.marginRight) || 0)),
          cls
        }
      }
      const snakeLine = lineOf('snake_case')
      return {
        cjkBefore: underscore('属性_node'),
        cjkBoth: underscore('中文_中文'),
        cjkAfter: underscore('_中文'),
        snakeMarked: !!snakeLine?.querySelector('.cm-md-symbol-gap-left, .cm-md-symbol-gap-right'),
        snakeUnderscore: underscore('snake_case'),
        texts: [...document.querySelectorAll('.cm-content .cm-line')].map(el => el.textContent ?? '')
      }
    })()`)
  console.log(`     ${JSON.stringify(underscoreGaps)}`)
  check(
    '汉字与下划线之间(属性_node)左侧补空隙',
    !!underscoreGaps.cjkBefore && underscoreGaps.cjkBefore.left > 0,
    JSON.stringify(underscoreGaps.cjkBefore)
  )
  check(
    '汉字与下划线之间(属性_node)右侧与英文不补',
    !!underscoreGaps.cjkBefore && underscoreGaps.cjkBefore.right === 0,
    JSON.stringify(underscoreGaps.cjkBefore)
  )
  check(
    '下划线两侧都是汉字(中文_中文)时两侧都补空隙',
    !!underscoreGaps.cjkBoth && underscoreGaps.cjkBoth.left > 0 && underscoreGaps.cjkBoth.right > 0,
    JSON.stringify(underscoreGaps.cjkBoth)
  )
  check(
    '下划线在汉字前(_中文)右侧补空隙',
    !!underscoreGaps.cjkAfter && underscoreGaps.cjkAfter.right > 0,
    JSON.stringify(underscoreGaps.cjkAfter)
  )
  check(
    '英文标识符 snake_case 的下划线两侧不补空隙',
    !underscoreGaps.snakeMarked &&
      !!underscoreGaps.snakeUnderscore &&
      underscoreGaps.snakeUnderscore.left === 0 &&
      underscoreGaps.snakeUnderscore.right === 0,
    JSON.stringify({ marked: underscoreGaps.snakeMarked, u: underscoreGaps.snakeUnderscore })
  )
  check(
    '下划线行文本没有被写入空格',
    underscoreGaps.texts.some(t => t === '属性_node') &&
      underscoreGaps.texts.some(t => t === 'snake_case') &&
      underscoreGaps.texts.filter(t => /属性|中文_|snake/.test(t)).every(t => !/\\s/.test(t)),
    JSON.stringify(underscoreGaps.texts.filter(t => /属性|中文_|snake/.test(t)))
  )

  console.log('\n【D】光标停在中文与英文交界处仍然留白')
  const boundary = await evalJs<{
    atStart: number
    atBoundary: number
    selectA: number
    selectLeft: number
    off: number
  }>(`
    (() => {
      const content = document.querySelector('.cm-content')
      const view = content.cmTile.root.view
      const line = [...document.querySelectorAll('.cm-content .cm-line')]
        .find(el => el.textContent === '这是a')
      if (!line) return { atStart: -1, atBoundary: -1, selectA: -1, selectLeft: -1, off: -1 }
      const width = () => {
        const r = document.createRange()
        r.selectNodeContents(line)
        return r.getBoundingClientRect().width
      }
      const pos = view.state.doc.toString().indexOf('这是a')
      view.dispatch({ selection: { anchor: pos } })
      const atStart = width()
      view.dispatch({ selection: { anchor: pos + 2 } })
      const atBoundary = width()
      view.dispatch({ selection: { anchor: pos + 2, head: pos + 3 } })
      const selectA = width()
      view.dispatch({ selection: { anchor: pos, head: pos + 2 } })
      const selectLeft = width()
      view.dispatch({ selection: { anchor: pos } })
      content.style.textAutospace = 'no-autospace'
      const off = width()
      content.style.removeProperty('text-autospace')
      return { atStart, atBoundary, selectA, selectLeft, off }
    })()`)
  check('光标不在交界处时留白', boundary.atStart > boundary.off + 1, JSON.stringify(boundary))
  check('光标停在交界处时仍留白', boundary.atBoundary > boundary.off + 1, JSON.stringify(boundary))
  check('选中英文时留白仍在', boundary.selectA > boundary.off + 1, JSON.stringify(boundary))
  check('选中中文时留白仍在', boundary.selectLeft > boundary.off + 1, JSON.stringify(boundary))

  console.log('\n【E】拖选过程中正文位置不抖动')
  interface LineBox {
    text: string
    left: number
    width: number
    top: number
  }
  const measureLines = (): Promise<LineBox[]> =>
    evalJs(`
      (() => {
        const round = n => Math.round(n * 100) / 100
        return [...document.querySelectorAll('.cm-content .cm-line')]
          .slice(0, 3)
          .map(el => {
            const r = document.createRange()
            r.selectNodeContents(el)
            const b = r.getBoundingClientRect()
            return { text: el.textContent ?? '', left: round(b.left), width: round(b.width), top: round(b.top) }
          })
      })()`)
  const dragPoints = await evalJs<{
    start: { x: number; y: number }
    end: { x: number; y: number }
  } | null>(`
    (() => {
      const lines = [...document.querySelectorAll('.cm-content .cm-line')]
      const first = lines.find(el => el.textContent === '这是a中文')
      const second = lines.find(el => el.textContent === '这是a')
      if (!first || !second) return null
      const a = first.getBoundingClientRect()
      const b = second.getBoundingClientRect()
      return {
        start: { x: Math.round(a.left + 2), y: Math.round(a.top + a.height / 2) },
        end: { x: Math.round(b.right - 2), y: Math.round(b.top + b.height / 2) }
      }
    })()`)
  check('找得到两行待选正文', dragPoints !== null, JSON.stringify(dragPoints))
  if (dragPoints) {
    const before = await measureLines()
    const mouse = (type: string, x: number, y: number, buttons: number): Promise<boolean> =>
      evalJs<boolean>(`
        (() => {
          const target = ${JSON.stringify(type)} === 'mousedown'
            ? document.querySelector('.cm-content')
            : document
          target?.dispatchEvent(new MouseEvent(${JSON.stringify(type)}, {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: ${x},
            clientY: ${y},
            button: 0,
            buttons: ${buttons}
          }))
          return true
        })()`)
    const mid = {
      x: Math.round((dragPoints.start.x + dragPoints.end.x) / 2),
      y: Math.round((dragPoints.start.y + dragPoints.end.y) / 2)
    }
    await mouse('mousedown', dragPoints.start.x, dragPoints.start.y, 1)
    await sleep(80)
    await mouse('mousemove', mid.x, mid.y, 1)
    await sleep(80)
    await mouse('mousemove', dragPoints.end.x, dragPoints.end.y, 1)
    await sleep(400)
    const during = await measureLines()
    await mouse('mouseup', dragPoints.end.x, dragPoints.end.y, 0)
    await sleep(400)
    const after = await measureLines()
    const stable = (a: LineBox[], b: LineBox[]): boolean =>
      a.length === b.length &&
      a.every(
        (line, i) =>
          Math.abs(line.left - b[i].left) < 0.2 &&
          Math.abs(line.width - b[i].width) < 0.2 &&
          Math.abs(line.top - b[i].top) < 0.2
      )
    check('拖选过程中行位置不变', stable(before, during), JSON.stringify({ before, during }))
    check('松开鼠标后行位置不变', stable(before, after), JSON.stringify({ before, after }))
  }

  console.log('\n【B4】汉字后输入下划线时立即出现留白(不等下一次重建)')
  const typeUnderscore = await evalJs<{
    ok: boolean
    gap: boolean
    margin: number
    restored: boolean
  }>(`
    (() => {
      const content = document.querySelector('.cm-content')
      const view = content.cmTile.root.view
      const text = '默认abc间距'
      const line = view.state.doc.lineAt(view.state.doc.toString().indexOf(text))
      view.dispatch({ selection: { anchor: line.to } })
      view.dispatch({
        changes: { from: line.to, insert: '_' },
        selection: { anchor: line.to + 1 }
      })
      const target = [...document.querySelectorAll('.cm-content .cm-line')]
        .find(el => el.textContent === text + '_')
      const gap = target?.querySelector('.cm-md-symbol-gap-left')
      const margin = gap ? parseFloat(getComputedStyle(gap).marginLeft) : 0
      view.dispatch({
        changes: { from: line.to, to: line.to + 1, insert: '' },
        selection: { anchor: line.to }
      })
      const back = view.state.doc.lineAt(line.from).text
      return { ok: !!target, gap: !!gap, margin, restored: back === text }
    })()`)
  check(
    '汉字后刚输入下划线就补左空隙',
    typeUnderscore.ok && typeUnderscore.gap && typeUnderscore.margin > 0,
    JSON.stringify(typeUnderscore)
  )
  check('删除下划线后正文恢复', typeUnderscore.restored, JSON.stringify(typeUnderscore))

  console.log('\n【C】磁盘上的源码没有被改写')
  const disk = await readFile(note, 'utf8')
  check('源码与写入时完全一致', disk === DOC, JSON.stringify(disk))

  console.log(`\n结果:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

void main().catch(err => {
  console.error('[autospace] 意外失败:', err)
  app.exit(1)
})
