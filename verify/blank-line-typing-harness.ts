/**
 * 逐条检查文档里的空行:把光标放到每条空行上,输入一个字符,看空行是否
 * 「消失」(输入落到别处 / 相邻空行被吃掉 / 段落结构变了)。
 *
 * 用户报告:MoveItCpp.md 里某些空行里输入字符后,该空行消失了。
 *
 * 跑法:xvfb-run -a node verify/run.mjs blank-line-typing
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

interface Snap {
  doc: string
  head: number
  line: number
  text: string
}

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

  const source = await import('node:fs/promises').then(fs => fs.readFile(SRC, 'utf8'))
  const lines = source.split('\n')
  const blanks: number[] = []
  for (let i = 0; i < lines.length; i++) if (!lines[i]!.trim()) blanks.push(i + 1)
  console.log(`文档 ${lines.length} 行,空行 ${blanks.length} 条`)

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
  async function loadDoc(content: string): Promise<void> {
    await writeFile(note, content, 'utf8')
    const done = new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
    wc.reload()
    await done
    await sleep(1100)
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(60)
  }
  const snap = (): Promise<Snap> =>
    evalJs<Snap>(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const head = v.state.selection.main.head
        const line = v.state.doc.lineAt(head)
        return { doc: v.state.doc.toString(), head, line: line.number, text: line.text }
      })()`)
  const setCaret = async (lineNo: number): Promise<Snap> => {
    await evalJs(`(() => {
      const v = document.querySelector('.cm-content').cmTile.root.view
      const line = v.state.doc.line(${lineNo})
      v.dispatch({ selection: { anchor: line.from }, scrollIntoView: true })
      v.focus()
      return true
    })()`)
    await sleep(220)
    return snap()
  }
  const typeChar = async (ch: string): Promise<void> => {
    wc.sendInputEvent({ type: 'char', keyCode: ch })
    await sleep(350)
  }

  /** 同一段连续空行的长度 */
  function blankRunAt(doc: string, lineNo: number): { start: number; len: number } {
    const ls = doc.split('\n')
    let start = lineNo
    while (start > 1 && !ls[start - 2]!.trim()) start--
    let len = 0
    while (start + len <= ls.length && !ls[start + len - 1]!.trim()) len++
    return { start, len }
  }

  const countBlanks = (doc: string): number =>
    doc.split('\n').filter(l => !l.trim()).length

  interface Row {
    line: number
    prev: string
    next: string
    caretLine: number
    markLine: number
    blankBefore: number
    blankAfter: number
    gain: number
    lineAfter: string
    around: string
  }
  const rows: Row[] = []

  for (const lineNo of blanks) {
    await loadDoc(source)
    const base = await snap()
    const blankBefore = countBlanks(base.doc)
    await setCaret(lineNo)
    const before = await snap()
    await typeChar(MARK)
    const after = await snap()
    const idx = after.doc.indexOf(MARK)
    const markLine = idx >= 0 ? after.doc.slice(0, idx).split('\n').length : -1
    const blankAfter = countBlanks(after.doc)
    const gain = after.doc.length - before.doc.length
    const prev = lines[lineNo - 2] ?? '(BOF)'
    const next = lines[lineNo] ?? '(EOF)'
    const ls = after.doc.split('\n')
    const around = ls
      .slice(Math.max(0, markLine - 3), Math.min(ls.length, markLine + 2))
      .map(l => l.slice(0, 14))
      .join(' / ')
    rows.push({
      line: lineNo,
      prev: prev.slice(0, 26),
      next: next.slice(0, 26),
      caretLine: before.line,
      markLine,
      blankBefore,
      blankAfter,
      gain,
      lineAfter: ls[markLine - 1] ?? '',
      around
    })
    console.log(
      `#${String(lineNo).padStart(3)} ${JSON.stringify(prev.slice(0, 16))}|${JSON.stringify(next.slice(0, 16))}` +
        ` 光标 ${before.line} → 落点 ${markLine};空行数 ${blankBefore}→${blankAfter};Δ=${gain}`
    )
  }

  console.log('\n===== 可疑项 =====')
  for (const r of rows) {
    const lostBlanks = r.blankBefore - r.blankAfter
    const suspicious =
      r.gain !== MARK.length ||
      r.markLine !== r.caretLine ||
      lostBlanks > 1 ||
      r.lineAfter.trim() !== MARK
    if (suspicious) {
      console.log(
        `#${r.line} 光标行 ${r.caretLine} 落点行 ${r.markLine} 空行 ${r.blankBefore}→${r.blankAfter} Δ=${r.gain} 行内容=${JSON.stringify(r.lineAfter.slice(0, 20))}\n    前 ${JSON.stringify(r.prev)} 后 ${JSON.stringify(r.next)}\n    周围 ${JSON.stringify(r.around)}`
      )
    }
  }
  app.exit(0)
}

void main()
