/**
 * 鼠标点击文档里「看得见的空行」,再输入一个字符:
 *   - 光标是否停在点击的那条空行上;
 *   - 字符落点是否就是这条空行;
 *   - 有没有别的空行被吃掉。
 *
 * 只测 height > 0 的空行(结构空行是零高,点不到;它们由键盘/程序化选区
 * 的另一条路径负责)。
 *
 * 跑法:xvfb-run -a node verify/run.mjs blank-line-click
 */
import { app, dialog, protocol } from 'electron'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { initExtensions } from '../src/main/extensions/service'
import { createMainWindow } from '../src/main/window'
import { APP_VERSION } from './appVersion'

protocol.registerSchemesAsPrivileged([
  { scheme: 'imark', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const SRC = '/home/byd/Documents/documents/docs-robot/ros2-moveit2/MoveItCpp.md'
const MARK = '◇'

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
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
  const note = join(vault, 'MoveItCpp.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await copyFile(SRC, note)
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
        lineWrapping: false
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
  win.setContentSize(1200, 900)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1500)
  if (!win.isVisible()) win.show()
  win.focus()

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>

  interface LineInfo {
    line: number
    text: string
    height: number
    x: number
    y: number
  }
  const lines = (): Promise<LineInfo[]> =>
    evalJs<LineInfo[]>(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        return [...document.querySelectorAll('.cm-content .cm-line')].map((el, i) => {
          const r = el.getBoundingClientRect()
          return {
            line: i + 1,
            text: (el.textContent || '').slice(0, 12),
            height: Math.round(r.height),
            x: Math.round(r.left + Math.min(80, r.width / 2)),
            y: Math.round(r.top + r.height / 2)
          }
        }).filter(l => l.line <= v.state.doc.lines)
      })()`)

  /** 滚动到指定源码行,再返回该行的屏幕坐标 */
  const scrollToLine = async (lineNo: number): Promise<LineInfo | null> => {
    const info = await evalJs<LineInfo | null>(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const line = v.state.doc.line(${lineNo})
        v.dispatch({ effects: [].concat() })
        const el = document.querySelector('.cm-line:nth-child(${lineNo})')
        return null
      })()`).catch(() => null)
    void info
    return null
  }

  // 只取初始视口里的可见空行(长文档需要滚动;先测首屏 + 少量滚动)
  const first = await lines()
  console.log(`首屏 ${first.length} 行,其中可见空行:`)
  const visibleBlanks = first.filter(l => !l.text.trim() && l.height > 4 && l.text !== '')
  // textContent 为空字符串也算空行;上一条过滤不可靠,重新按文本内容判断
  const blanks = first.filter(l => l.text.trim() === '' && l.height > 4)
  for (const b of blanks) console.log(`  行 ${b.line} h=${b.height} x=${b.x} y=${b.y}`)

  async function runCase(lineNo: number, x: number, y: number): Promise<void> {
    await writeFile(note, await import('node:fs/promises').then(fs => fs.readFile(SRC, 'utf8')), 'utf8')
    const done = new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
    wc.reload()
    await done
    await sleep(1100)
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(80)
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    await sleep(300)
    const before = await evalJs<{ doc: string; line: number; text: string }>(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const head = v.state.selection.main.head
        const line = v.state.doc.lineAt(head)
        return { doc: v.state.doc.toString(), line: line.number, text: line.text }
      })()`)
    wc.sendInputEvent({ type: 'char', keyCode: MARK })
    await sleep(350)
    const after = await evalJs<{ doc: string; line: number; text: string }>(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const head = v.state.selection.main.head
        const line = v.state.doc.lineAt(head)
        return { doc: v.state.doc.toString(), line: line.number, text: line.text }
      })()`)
    const idx = after.doc.indexOf(MARK)
    const markLine = idx >= 0 ? after.doc.slice(0, idx).split('\n').length : -1
    const blankBefore = before.doc.split('\n').filter(l => !l.trim()).length
    const blankAfter = after.doc.split('\n').filter(l => !l.trim()).length
    console.log(
      `点击空行 ${lineNo}(h>0):光标停在 ${before.line} 行;输入后落点 ${markLine} 行;空行数 ${blankBefore}→${blankAfter};` +
        `落点行内容=${JSON.stringify((after.doc.split('\n')[markLine - 1] ?? '').slice(0, 16))}`
    )
  }

  for (const b of blanks) await runCase(b.line, b.x, b.y)

  console.log('\n完成。')
  app.exit(0)
}

void main()
