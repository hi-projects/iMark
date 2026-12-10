/**
 * 复现用户说的「空行输入后消失」:表格上/下紧邻的空行以前被表格的保护范围
 * 一起吞掉 —— 点在表格上方的空白处再输入,字符跑到上一段末尾;下方同理。
 *
 * 期望:
 *   - 点表格上方的空行:光标停在这条空行,输入的文字就留在这里;
 *   - 点表格下方的空行:光标停在空行,输入后它成为表格后的独立段落(表格与
 *     文字之间保留一条空行,文字不会变成表格行)。
 *
 * 跑法:xvfb-run -a node verify/run.mjs table-gap-click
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

let pass = 0
let fail = 0
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) { pass += 1; console.log(`  ✓ ${label}`) }
  else { fail += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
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
  await copyFile(SRC, note)
  await writeFile(
    join(ud, 'settings.json'),
    JSON.stringify(
      { skipVaultPicker: true, vaultPath: vault, vaults: [vault], lastFile: note, marketUrl: '', autoSave: false, lineWrapping: false },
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
  await sleep(1600)
  if (!win.isVisible()) win.show()
  win.focus()

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>

  async function reload(): Promise<void> {
    await copyFile(SRC, note)
    const done = new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
    wc.reload()
    await done
    await sleep(1200)
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(80)
  }
  const scrollToTable = async (): Promise<void> => {
    await evalJs(`(() => {
      const v = document.querySelector('.cm-content').cmTile.root.view
      const pos = v.state.doc.toString().indexOf('| 步骤 | 做什么 |')
      if (pos >= 0) {
        const block = v.lineBlockAt(pos)
        v.scrollDOM.scrollTop = Math.max(0, block.top - 220)
      }
      v.focus()
      return true
    })()`)
    await sleep(500)
  }
  const snap = (): Promise<{ doc: string; line: number; text: string }> =>
    evalJs<{ doc: string; line: number; text: string }>(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const head = v.state.selection.main.head
        const line = v.state.doc.lineAt(head)
        return { doc: v.state.doc.toString(), line: line.number, text: line.text }
      })()`)

  async function clickGap(side: 'above' | 'below'): Promise<{ x: number; y: number } | null> {
    const r = await evalJs<{ left: number; top: number; bottom: number } | null>(`
      (() => {
        const w = document.querySelector('.cm-md-table-widget')
        if (!w) return null
        const b = w.getBoundingClientRect()
        return { left: b.left, top: b.top, bottom: b.bottom }
      })()`)
    if (!r) return null
    const x = Math.round(r.left + 60)
    const y = side === 'above' ? Math.round(r.top - 4) : Math.round(r.bottom + 4)
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    await sleep(350)
    return { x, y }
  }
  /**
   * 点击前后的渲染度量:源码、结构空行数、空段落行数、内容总高度。
   * 用来钉住「点一下空行不能凭空多出一行」——空行被撑成正文行时,后三项都会变。
   */
  const metrics = (): Promise<{
    doc: string
    structural: number
    emptyParas: number
    height: number
  }> =>
    evalJs(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        return {
          doc: v.state.doc.toString(),
          structural: document.querySelectorAll(
            '.cm-content .cm-line.cm-md-structural-blank'
          ).length,
          emptyParas: document.querySelectorAll(
            '.cm-content .cm-line.cm-md-empty-paragraph'
          ).length,
          height: Math.round(v.contentDOM.getBoundingClientRect().height)
        }
      })()`)

  const typeMark = async (): Promise<void> => {
    wc.sendInputEvent({ type: 'char', keyCode: MARK })
    await sleep(350)
  }

  // ---- 表格上方 ----
  await reload()
  await scrollToTable()
  const aboveMetrics = await metrics()
  const aboveHit = await clickGap('above')
  check('找到表格上方空白并点击', aboveHit !== null, JSON.stringify(aboveHit))
  const aboveClicked = await metrics()
  check('表格上方:点击不改源码', aboveClicked.doc === aboveMetrics.doc)
  check(
    '表格上方:点击不撑开空行(不多出一行)',
    aboveClicked.emptyParas === aboveMetrics.emptyParas &&
      aboveClicked.structural === aboveMetrics.structural &&
      Math.abs(aboveClicked.height - aboveMetrics.height) <= 1,
    JSON.stringify({ before: aboveMetrics, after: aboveClicked })
  )
  /*
   * 点击不撑开,但按键一到达就要展开:否则输入法组合的预编辑文字会落在
   * 零高的结构行里,上屏前什么都看不见(见 revealGapCaretOnKey)。
   */
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Shift' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Shift' })
  await sleep(300)
  const aboveKey = await metrics()
  check(
    '表格上方:按键后空行恢复成正文行',
    aboveKey.emptyParas > aboveMetrics.emptyParas &&
      Math.abs(aboveKey.height - aboveMetrics.height) > 1,
    JSON.stringify({ before: aboveMetrics.height, after: aboveKey.height })
  )
  const aboveBefore = await snap()
  console.log(`  [上方] 点击后光标停在 ${aboveBefore.line} 行 ${JSON.stringify(aboveBefore.text.slice(0, 16))}`)
  await typeMark()
  const aboveAfter = await snap()
  const aboveIdx = aboveAfter.doc.indexOf(MARK)
  const aboveMarkLine = aboveIdx >= 0 ? aboveAfter.doc.slice(0, aboveIdx).split('\n').length : -1
  check(
    '表格上方:输入的文字留在光标所在的空行上',
    aboveMarkLine === aboveBefore.line && aboveAfter.doc.split('\n')[aboveMarkLine - 1] === MARK,
    JSON.stringify({ caret: aboveBefore.line, mark: aboveMarkLine, text: aboveAfter.doc.split('\n')[aboveMarkLine - 1] })
  )
  check(
    '表格上方:上一段没有被改到',
    (() => {
      const ls = aboveAfter.doc.split('\n')
      return (ls[aboveBefore.line - 2] ?? '').startsWith('### MoveItCpp')
    })(),
    JSON.stringify(aboveAfter.doc.split('\n').slice(aboveBefore.line - 2, aboveBefore.line))
  )

  // ---- 表格下方 ----
  await reload()
  await scrollToTable()
  const belowMetrics = await metrics()
  const belowHit = await clickGap('below')
  check('找到表格下方空白并点击', belowHit !== null, JSON.stringify(belowHit))
  const belowClicked = await metrics()
  check('表格下方:点击不改源码', belowClicked.doc === belowMetrics.doc)
  check(
    '表格下方:点击不撑开空行(不多出一行)',
    belowClicked.emptyParas === belowMetrics.emptyParas &&
      belowClicked.structural === belowMetrics.structural &&
      Math.abs(belowClicked.height - belowMetrics.height) <= 1,
    JSON.stringify({ before: belowMetrics, after: belowClicked })
  )
  const belowBefore = await snap()
  console.log(`  [下方] 点击后光标停在 ${belowBefore.line} 行 ${JSON.stringify(belowBefore.text.slice(0, 16))}`)
  await typeMark()
  const belowAfter = await snap()
  const belowIdx = belowAfter.doc.indexOf(MARK)
  const belowMarkLine = belowIdx >= 0 ? belowAfter.doc.slice(0, belowIdx).split('\n').length : -1
  const belowLines = belowAfter.doc.split('\n')
  check(
    '表格下方:输入的文字成为表格后的独立段落',
    belowMarkLine === belowBefore.line + 1 && belowLines[belowMarkLine - 1] === MARK,
    JSON.stringify({ caret: belowBefore.line, mark: belowMarkLine, text: belowLines[belowMarkLine - 1] })
  )
  check(
    '表格下方:文字与表格之间保留一条空行(不会被当成表格行)',
    belowLines[belowMarkLine - 2] === '',
    JSON.stringify(belowLines.slice(belowMarkLine - 3, belowMarkLine + 1))
  )

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

void main()
