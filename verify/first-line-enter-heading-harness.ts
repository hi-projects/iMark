/**
 * 回归:首行回车建出的空段落里输入 `## ` 后,需要按两次 Delete 才能把下一行的
 * 文字并进标题。
 *
 * 复现步骤(用户报告):
 *   1. 第一行输入 `啊`,光标移到该行行首,回车;
 *      —— 源码变成 `\n啊`,光标留在 `啊` 行行首(§1)。
 *   2. 在上方新建的空段落里输入 `## `;
 *      —— 自动补分隔空行:源码 `## \n\n啊`,`## ` 是空二级标题行、`啊` 仍是下方正文;
 *   3. 按一次 Delete:
 *      —— 跳过被折叠成零高的分隔空行,把 `啊` 直接并入标题行(`## 啊`),
 *         整行成为二级标题;不再需要按两次(第一次删看不见的换行)。
 *
 * 跑法(改了 src/renderer/** 之后先 `npm run build`;后台隐藏窗口):
 *   IMARK_VERIFY_HIDDEN=1 node verify/run.mjs first-line-enter-heading
 */

import { app, BrowserWindow, dialog, protocol } from 'electron'
import { APP_VERSION } from './appVersion'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { loadSettings } from '../src/main/settings'
import { initExtensions } from '../src/main/extensions/service'
import { createMainWindow } from '../src/main/window'

protocol.registerSchemesAsPrivileged([
  { scheme: 'imark', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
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

// 窗口始终不可见:harness 不调用 win.show(),窗口只在后台渲染 / 接收输入事件
const proto = BrowserWindow.prototype as unknown as Record<string, () => void>
proto.show = () => {}
proto.maximize = () => {}
proto.unmaximize = () => {}

interface Snap {
  doc: string
  head: number
  lineNo: number
  lineText: string
  lines: Array<{ text: string; cls: string; top: number; h: number }>
}

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    console.error('拒绝运行:必须带 --user-data-dir')
    app.exit(2)
    return
  }
  await app.whenReady()
  ;(dialog as unknown as { showSaveDialog: unknown }).showSaveDialog = async () => ({
    canceled: true,
    filePath: undefined
  })
  ;(dialog as unknown as { showMessageBoxSync: unknown }).showMessageBoxSync = () => 1
  ;(dialog as unknown as { showMessageBox: unknown }).showMessageBox = async () => ({ response: 1 })

  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  const note = join(vault, '测试.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, '', 'utf8')
  await writeFile(
    join(ud, 'settings.json'),
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: note,
        openFiles: [note],
        marketUrl: '',
        autoSaveMode: 'off',
        lineWrapping: true,
        editorFontSize: 14,
        editorFontSizeVersion: 2,
        theme: 'dark'
      },
      null,
      2
    ),
    'utf8'
  )

  registerIpc()
  registerImarkProtocol()
  const settings = await loadSettings()
  await initExtensions({ appVersion: APP_VERSION })
  const win = createMainWindow(settings)
  win.setContentSize(1100, 700)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1800)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const view = `document.querySelector('.cm-content').cmTile.root.view`

  async function focusEditor(): Promise<void> {
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(80)
  }

  const snap = (): Promise<Snap> =>
    evalJs<Snap>(`(() => {
      const v = ${view}
      const sel = v.state.selection.main
      const line = v.state.doc.lineAt(sel.head)
      return {
        doc: v.state.doc.toString(),
        head: sel.head,
        lineNo: line.number,
        lineText: line.text,
        lines: [...document.querySelectorAll('.cm-content .cm-line')].map(el => ({
          text: el.textContent || '',
          cls: el.className,
          top: Math.round(el.getBoundingClientRect().top),
          h: Math.round(el.getBoundingClientRect().height)
        }))
      }
    })()`)

  async function key(keyCode: string): Promise<void> {
    await focusEditor()
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await sleep(450)
  }

  async function type(text: string): Promise<void> {
    await focusEditor()
    for (const ch of text) {
      wc.sendInputEvent({ type: 'char', keyCode: ch })
      await sleep(120)
    }
    await sleep(500)
  }

  await focusEditor()
  await evalJs(`(() => {
    const v = ${view}
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: '' }, selection: { anchor: 0 } })
    v.focus()
    return true
  })()`)
  await sleep(200)

  console.log('\n[A] 第一行输入「啊」,行首回车')
  await type('啊')
  await key('Home')
  await key('Return')
  {
    const s = await snap()
    check('源码只多一条换行,光标留在「啊」行行首', s.doc === '\n啊' && s.lineNo === 2 && s.head === 1, JSON.stringify({ doc: s.doc, lineNo: s.lineNo, head: s.head }))
    check('上方出现整行高的新空段落', s.lines.length === 2 && s.lines[0]!.text === '' && /cm-md-empty-paragraph/.test(s.lines[0]!.cls) && s.lines[0]!.h > 15, JSON.stringify(s.lines))
  }

  // 光标移到上方新建的空段落(第一行),再输入 ## 空格
  await evalJs(`(() => {
    const v = ${view}
    v.dispatch({ selection: { anchor: 0 }, scrollIntoView: true })
    v.focus()
    return true
  })()`)
  await sleep(200)

  console.log('\n[B] 空段落里输入 ## 空格')
  await type('## ')
  const typed = await snap()
  console.log(`     doc=${JSON.stringify(typed.doc)}`)
  check('输入标题标记后自动补分隔空行', typed.doc === '## \n\n啊', JSON.stringify(typed.doc))
  check('光标停在标题标记行尾', typed.lineNo === 1 && typed.head === 3, JSON.stringify({ lineNo: typed.lineNo, head: typed.head }))
  {
    const heading = typed.lines.find(l => /cm-md-h2/.test(l.cls))
    const body = typed.lines.find(l => l.text === '啊')
    const gap = typed.lines.find(l => /cm-md-structural-blank/.test(l.cls))
    check('## 行按二级标题渲染', !!heading && heading.text === '## ', JSON.stringify(typed.lines))
    check('「啊」仍是标题下方独立正文行', !!body && !/cm-md-h2/.test(body.cls) && !!heading && body.top >= heading.top, JSON.stringify({ heading, body }))
    check('中间有一条零高结构空行', !!gap && gap.h === 0, JSON.stringify(gap))
  }

  console.log('\n[C] Delete 一次:跳过折叠空行,直接把「啊」并进标题行')
  await key('Delete')
  const del1 = await snap()
  console.log(`     doc=${JSON.stringify(del1.doc)}`)
  check('源码一次变成 ## 啊(分隔空行一起跳过)', del1.doc === '## 啊', JSON.stringify(del1.doc))
  check('光标仍在 ## 后面', del1.lineNo === 1 && del1.head === 3, JSON.stringify({ lineNo: del1.lineNo, head: del1.head }))
  {
    const heading = del1.lines.find(l => /cm-md-h2/.test(l.cls))
    check(
      '整行成为包含「啊」的二级标题,不再有单独正文行',
      !!heading &&
        /cm-md-h2/.test(heading.cls) &&
        del1.lines.filter(l => l.h > 0).length === 1 &&
        !del1.lines.some(l => l.text === '啊'),
      JSON.stringify(del1.lines)
    )
  }

  console.log('\n[D] 再 Delete 一次:按普通删字删掉光标后的「啊」')
  await key('Delete')
  const del2 = await snap()
  console.log(`     doc=${JSON.stringify(del2.doc)}`)
  check('源码为 ## (只删掉「啊」)', del2.doc === '## ', JSON.stringify(del2.doc))
  check('光标留在 ## 后面', del2.lineNo === 1 && del2.head === 3, JSON.stringify({ lineNo: del2.lineNo, head: del2.head }))

  console.log('\n[E] ControllerInterface 场景:空标题标记与下一段之间有多条折叠空行')
  await evalJs(`(() => {
    const v = ${view}
    const doc = '段落\\n\\n\\n\\n\\n1、init()\\n'
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: doc }, selection: { anchor: 0 } })
    v.focus()
    return true
  })()`)
  await sleep(400)
  // 光标放到段落与 1、init() 之间的第二条空行(对应原文档第 28 行)
  await evalJs(`(() => {
    const v = ${view}
    v.dispatch({ selection: { anchor: v.state.doc.line(3).from }, scrollIntoView: true })
    v.focus()
    return true
  })()`)
  await sleep(250)
  await type('## ')
  const multiTyped = await snap()
  console.log(`     doc after type=${JSON.stringify(multiTyped.doc)}`)
  check(
    '输入 ## 空格后源码是「段落 + 空行 + ## 标记 + 两条空行 + 1、init()」',
    multiTyped.doc === '段落\n\n## \n\n\n1、init()\n',
    JSON.stringify(multiTyped.doc)
  )
  {
    const heading = multiTyped.lines.find(l => /cm-md-h2/.test(l.cls))
    const next = multiTyped.lines.find(l => l.text === '1、init()')
    check(
      '## 行是二级标题,1、init() 仍是标题下方的独立正文行',
      !!heading && heading.text === '## ' && !!next && !/cm-md-h2/.test(next.cls),
      JSON.stringify(multiTyped.lines)
    )
  }
  {
    const outline = await evalJs<string[]>(`
      [...document.querySelectorAll('.outline-item')].map(el => el.textContent || '')`)
    check(
      '空标题标记行不进入大纲(不出现「(无标题文本)」)',
      !outline.some(t => t.includes('无标题文本')),
      JSON.stringify(outline)
    )
  }
  await key('Delete')
  const multiDel = await snap()
  console.log(`     doc after Delete=${JSON.stringify(multiDel.doc)}`)
  check(
    '按一次 Delete 就跳过全部折叠空行,1、init() 并入标题行',
    multiDel.doc === '段落\n\n## 1、init()\n',
    JSON.stringify(multiDel.doc)
  )
  check('光标仍在 ## 后面', multiDel.lineNo === 3 && multiDel.head === 7, JSON.stringify({ lineNo: multiDel.lineNo, head: multiDel.head }))
  {
    const heading = multiDel.lines.find(l => /cm-md-h2/.test(l.cls))
    check(
      '整行成为包含 1、init() 的二级标题,不再有单独正文行',
      !!heading && /cm-md-h2/.test(heading.cls) && !multiDel.lines.some(l => l.text === '1、init()'),
      JSON.stringify(multiDel.lines)
    )
  }
  {
    const outline = await evalJs<string[]>(`
      [...document.querySelectorAll('.outline-item')].map(el => el.textContent || '')`)
    check(
      '标题有文字后(1、init())才出现在大纲',
      outline.some(t => t.includes('1、init()')),
      JSON.stringify(outline)
    )
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  app.exit(fail ? 1 : 0)
}

void main()
