/**
 * 回归:文档第一行行首回车只多出一行,不再一按回车就补出「空段落 + 分隔」两行。
 *
 * 用户报告(D:\documents\docs-robot\测试.md,单行图片 ):
 *   `![流程图-9](.assets/流程图-9.svg){width=1044} `
 * 光标在行首按回车会不止出现一行。修复后:
 *   A 文档第一行行首回车:源码只多一条换行 `\nB`,新空段落就是第一行,
 *     光标仍在原行行首;屏幕上仍是「一个空段落 + 原行下移」,与原先视觉一致;
 *   B 往新空段落里输入内容:自动补上分隔空行(`X\n\nB`),原段落独立,
 *     位置 / 行高 / class 在输入前后完全不变;
 *   C 图片行(单行图片文档)同样成立;输入后图片按原位置继续渲染,不被并进同一段。
 *
 * 跑法(改了 src/renderer/** 之后先 `npm run build`):
 *   node verify/run.mjs first-line-enter
 */

import { app, BrowserWindow, dialog, protocol } from 'electron'
import { APP_VERSION } from './appVersion'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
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

const proto = BrowserWindow.prototype as unknown as Record<string, () => void>
proto.show = () => {}
proto.maximize = () => {}
proto.unmaximize = () => {}

const IMAGE_DOC = '![流程图-9](.assets/流程图-9.svg){width=1044} '

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    console.error('拒绝运行:必须带 --user-data-dir(用 `node verify/run.mjs first-line-enter` 跑会自动带上)')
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
  const settingsFile = join(ud, 'settings.json')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, IMAGE_DOC, 'utf8')
  await mkdir(join(vault, '.assets'), { recursive: true })
  // 真实图片让「图片行」按块渲染;不存在时只是源码行,行盒不同
  await copyFile(
    'D:/documents/docs-robot/.assets/流程图-9.svg',
    join(vault, '.assets/流程图-9.svg')
  ).catch(() => undefined)
  await writeFile(
    settingsFile,
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: note,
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
  const snap = (): Promise<{
    doc: string
    head: number
    headLine: number
    lines: Array<{ text: string; cls: string; h: number; top: number }>
  }> =>
    evalJs(`
      (() => {
        const v = ${view}
        const head = v.state.selection.main.head
        const lines = [...document.querySelectorAll('.cm-content .cm-line')].map(el => ({
          text: el.textContent || '',
          cls: el.className,
          h: Math.round(el.getBoundingClientRect().height),
          top: Math.round(el.getBoundingClientRect().top)
        }))
        return { doc: v.state.doc.toString(), head, headLine: v.state.doc.lineAt(head).number, lines }
      })()`)
  const keyEnter = async (): Promise<void> => {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    await sleep(600)
  }
  const type = async (text: string): Promise<void> => {
    for (const ch of text) {
      wc.sendInputEvent({ type: 'char', keyCode: ch })
      await sleep(120)
    }
    await sleep(500)
  }
  const setCaretLine = async (lineNo: number): Promise<void> => {
    await evalJs(`(() => { const v = ${view}; v.dispatch({ selection: { anchor: v.state.doc.line(${lineNo}).from } }); v.focus(); return true })()`)
    await sleep(200)
  }

  async function setDoc(doc: string): Promise<void> {
    await evalJs(`(() => {
      const v = ${view}
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(doc)} }, selection: { anchor: 0 } })
      v.focus()
      return true
    })()`)
    await sleep(500)
  }

  console.log('\n[A] 单行图片文档:第一行行首回车只多一行')
  await setDoc(IMAGE_DOC)
  await setCaretLine(1)
  const before = await snap()
  await keyEnter()
  const afterEnter = await snap()
  console.log(`     doc=${JSON.stringify(afterEnter.doc)}`)
  check('源码:只多一条换行', afterEnter.doc === `\n${IMAGE_DOC}`, JSON.stringify(afterEnter.doc))
  check('光标留在图片行行首(第 2 行)', afterEnter.headLine === 2 && afterEnter.head === 1, JSON.stringify({ line: afterEnter.headLine, head: afterEnter.head }))
  check(
    '屏幕上是一个新空段落在上、图片行整体下移一行',
    afterEnter.lines.length === 2 &&
      afterEnter.lines[0]!.text === '' &&
      /cm-md-empty-paragraph/.test(afterEnter.lines[0]!.cls) &&
      afterEnter.lines[1]!.top === before.lines[0]!.top + afterEnter.lines[0]!.h - 0 &&
      afterEnter.lines[1]!.top > before.lines[0]!.top,
    JSON.stringify({ before: before.lines.map(l => [l.top, l.h]), after: afterEnter.lines.map(l => [l.top, l.h, l.cls]) })
  )

  console.log('\n[B] 往新空段落里输入:自动补分隔空行,原行不跳')
  await setCaretLine(1)
  await type('X')
  const afterType = await snap()
  console.log(`     doc=${JSON.stringify(afterType.doc)}`)
  check('源码自动补成两段:X\\n\\n图片', afterType.doc === `X\n\n${IMAGE_DOC}`, JSON.stringify(afterType.doc))
  check('光标停在 X 后面', afterType.headLine === 1 && afterType.head === 1, JSON.stringify({ line: afterType.headLine, head: afterType.head }))
  check(
    '原图片行位置不变',
    afterType.lines[2]?.top === afterEnter.lines[1]?.top,
    JSON.stringify({ before: afterEnter.lines[1]?.top, after: afterType.lines[2]?.top })
  )

  console.log('\n[C] 普通文字行同样只多一行')
  await setDoc('阿\n')
  await setCaretLine(1)
  const textBefore = await snap()
  await keyEnter()
  const textAfter = await snap()
  check('源码只多一条换行', textAfter.doc === '\n阿\n', JSON.stringify(textAfter.doc))
  check('光标留在阿行行首', textAfter.headLine === 2 && textAfter.head === 1)
  await setCaretLine(1)
  await type('阿')
  const textTyped = await snap()
  check('输入后成为两段', textTyped.doc === '阿\n\n阿\n', JSON.stringify(textTyped.doc))
  check(
    '原阿行位置 / 行高 / class 输入前后一致',
    textTyped.lines[2]?.top === textAfter.lines[1]?.top &&
      textTyped.lines[2]?.h === textAfter.lines[1]?.h &&
      textTyped.lines[2]?.cls === textAfter.lines[1]?.cls,
    JSON.stringify({
      before: textAfter.lines[1],
      after: textTyped.lines[2],
      origTop: textBefore.lines[0]?.top
    })
  )

  console.log(`\n${pass} passed, ${fail} failed`)
  app.exit(fail ? 1 : 0)
}

void main()
