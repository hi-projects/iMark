/**
 * 行首连续回车后的光标位置验证。
 *
 * 起因(用户报告,ros2/工程化.md):
 *   1. 光标停在「TARGETS功能对照」中间,回车 → 断成两行(正常);
 *   2. 光标已在「功能对照」行首,再回车 → 光标跳到了上方新插入的空段落上,
 *      屏幕上看着像「光标闪烁位置错了」。
 *
 * 按文本编辑器的通用语义,回车插在光标处、光标落在换行之后:行首回车应当
 * **把原行让到下方,光标仍留在原行行首**,新空段落出现在它上方。最近一次改动
 * 把光标偏移写成了 0,光标就停在了第一条换行后面(新空段落)上。
 *
 * 同时钉住:新空段落要被记成“空段落”(整行高、上下有段间距),并且是光标上方
 * 第二条(它和光标行之间还隔着一条分隔空行),不能把分隔空行当成段落。
 *
 * 跑法(在仓库根目录,无头,不弹窗口):
 *   xvfb-run -a node verify/run.mjs line-start-enter-caret
 */

import { app, dialog, protocol } from 'electron'
import { APP_VERSION } from './appVersion'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC } from '../src/shared/ipc-channels'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { initExtensions } from '../src/main/extensions/service'
import { createMainWindow } from '../src/main/window'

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

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

protocol.registerSchemesAsPrivileged([
  { scheme: 'imark', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

const DOC = '**参数**\nTARGETS功能对照\n'

interface Snap {
  doc: string
  head: number
  lineNo: number
  lineText: string
  lineFrom: number
  emptyLines: Array<{ text: string; top: number; h: number }>
  caretLine: { top: number; h: number } | null
  cursor: { top: number; h: number } | null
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
  const note = join(vault, '笔记.md')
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
        openFiles: [note],
        marketUrl: '',
        autoSaveMode: 'off'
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
  buildAppMenu()
  const win = createMainWindow(settings)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1400)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>

  async function focusEditor(): Promise<void> {
    if (!win.isVisible()) win.show()
    if (!win.isFocused()) win.focus()
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(80)
  }

  const snap = (): Promise<Snap> =>
    evalJs<Snap>(`(() => {
      const v = document.querySelector('.cm-content').cmTile.root.view
      const s = v.state.selection.main
      const line = v.state.doc.lineAt(s.head)
      const lineEls = [...v.contentDOM.querySelectorAll('.cm-line')]
      const rect = el => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), h: Math.round(r.height) } }
      const caretEl = lineEls.find(el => el.textContent === line.text && el.textContent !== '' ) ||
        lineEls.find(el => { const r = el.getBoundingClientRect(); return r.height > 0 && el.textContent === line.text })
      const cur = document.querySelector('.cm-cursor')
      return {
        doc: v.state.doc.toString(),
        head: s.head,
        lineNo: line.number,
        lineText: line.text,
        lineFrom: line.from,
        emptyLines: lineEls.filter(el => el.classList.contains('cm-md-empty-paragraph') && el.getBoundingClientRect().height > 0).map(rect),
        caretLine: caretEl ? rect(caretEl) : null,
        cursor: cur ? rect(cur) : null
      }
    })()`)

  async function enter(): Promise<void> {
    await focusEditor()
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    await sleep(450)
  }

  async function typeChar(ch: string): Promise<void> {
    await focusEditor()
    wc.sendInputEvent({ type: 'char', keyCode: ch })
    await sleep(350)
  }

  // 光标放到 TARGETS 与 功能对照 之间(用户图一的位置)
  await focusEditor()
  await evalJs(`(() => {
    const v = document.querySelector('.cm-content').cmTile.root.view
    const pos = v.state.doc.toString().indexOf('功能对照')
    v.dispatch({ selection: { anchor: pos } })
    return true
  })()`)
  await sleep(300)

  console.log('\n【A】行中回车:断成两行,光标落在第二行行首')
  await enter()
  {
    const s = await snap()
    check('源码:TARGETS / 空行 / 功能对照', s.doc === '**参数**\nTARGETS\n\n功能对照\n', JSON.stringify(s.doc))
    check('光标在「功能对照」行首', s.lineText === '功能对照' && s.head === s.lineFrom, JSON.stringify({ head: s.head, line: s.lineText, from: s.lineFrom }))
    check('光标画在这一行上', !!s.cursor && !!s.caretLine && s.cursor.top >= s.caretLine.top && s.cursor.top < s.caretLine.top + s.caretLine.h, JSON.stringify({ cursor: s.cursor, line: s.caretLine }))
  }

  console.log('\n【B】行首再回车:光标仍留在「功能对照」行首,空段落出现在上方')
  await enter()
  {
    const s = await snap()
    check('源码:功能对照上方多出一条空段落(共四条换行)', s.doc === '**参数**\nTARGETS\n\n\n\n功能对照\n', JSON.stringify(s.doc))
    check('光标仍在「功能对照」行首', s.lineText === '功能对照' && s.head === s.lineFrom, JSON.stringify({ lineNo: s.lineNo, head: s.head, line: s.lineText, from: s.lineFrom }))
    check('光标没有跳到上方空行', !!s.cursor && !!s.caretLine && s.cursor.top >= s.caretLine.top && s.cursor.top < s.caretLine.top + s.caretLine.h, JSON.stringify({ cursor: s.cursor, line: s.caretLine }))
    check('新空段落被认作空段落(整行高)', s.emptyLines.length === 1 && s.emptyLines[0].h > 20, JSON.stringify(s.emptyLines))
    check('空段落在光标行上方', !!s.emptyLines[0] && !!s.caretLine && s.emptyLines[0].top < s.caretLine.top, JSON.stringify({ empty: s.emptyLines[0], line: s.caretLine }))
  }

  console.log('\n【C】回车后继续输入:落在原行(功能对照)行首')
  await typeChar('X')
  {
    const s = await snap()
    check('源码:空段落仍是空的,X 落在功能对照前面', s.doc === '**参数**\nTARGETS\n\n\n\nX功能对照\n', JSON.stringify(s.doc))
    check('空段落没有变成正文', s.emptyLines.length === 1 && s.emptyLines[0].h > 20, JSON.stringify(s.emptyLines))
  }

  console.log('\n【D】围栏代码块开围栏行行首回车:在块前起新段,屏幕上立即出现空段落')
  await evalJs(`(() => {
    const v = document.querySelector('.cm-content').cmTile.root.view
    const text = '\u0060\u0060\u0060c++\\nint main() {}\\n\u0060\u0060\u0060\\n'
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, selection: { anchor: 0 } })
    v.focus()
    return true
  })()`)
  await sleep(350)
  await enter()
  {
    const s = await snap()
    check(
      '源码:代码围栏前插入新段落和分隔空行',
      s.doc === '\n\n\u0060\u0060\u0060c++\nint main() {}\n\u0060\u0060\u0060\n',
      JSON.stringify(s.doc)
    )
    check('光标仍留在开围栏行行首', s.lineText === '\u0060\u0060\u0060c++' && s.head === s.lineFrom, JSON.stringify({ lineText: s.lineText, head: s.head, from: s.lineFrom }))
    check('代码块前的新空段落可见(整行高)', s.emptyLines.length === 1 && s.emptyLines[0].h > 20, JSON.stringify(s.emptyLines))
  }

  wc.send(IPC.MenuCommand, 'file:save')
  await sleep(700)

  console.log(`\n结果:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
