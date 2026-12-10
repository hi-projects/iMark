/**
 * 点击表格单元格时,行首「+」不该出现。
 *
 * 复现:表格有三行,点最后一行(或任意一行)的单元格 —— 表格左侧会冒出一个
 * 行首「+」按钮,像是那一行是普通正文行。
 *
 * 期望:焦点在单元格里时 .line-plus 不存在;光标行属于表格(含上下结构空行)
 * 时也不画「+」。
 *
 * 跑法:xvfb-run -a node verify/run.mjs table-plus-click
 */
import { app, dialog, protocol } from 'electron'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { initExtensions } from '../src/main/extensions/service'
import { ensureBundledProvisioned } from '../src/main/market/bundled'
import { createMainWindow } from '../src/main/window'
import { APP_VERSION } from './appVersion'

protocol.registerSchemesAsPrivileged([
  { scheme: 'imark', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

const DOC = [
  '阿',
  '',
  '|       |       |',
  '| :---: | :---: |',
  '|       |       |',
  '|       |       |',
  '',
  '阿',
  ''
].join('\n')

let failed = 0
function check(label: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? '✓' : '✗'} ${label}${detail ? ` —— ${detail}` : ''}`)
  if (!ok) failed++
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
  const note = join(vault, 'plus.md')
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
        autoSave: false
      },
      null,
      2
    ),
    'utf8'
  )

  registerIpc()
  registerImarkProtocol()
  const settings = await loadSettings()
  const service = await initExtensions({ appVersion: APP_VERSION })
  // 「+」的菜单条目来自内置的 Advanced Edit 扩展:不 provision 就永远看不到按钮
  await ensureBundledProvisioned(service)
  buildAppMenu()
  const win = createMainWindow(settings)
  win.setContentSize(1200, 900)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1600)
  if (!win.isVisible()) win.show()
  win.focus()

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>

  interface State {
    headLine: number
    headText: string
    plus: boolean
    plusLine: string
    focusInCell: boolean
    activeClass: string
  }
  const state = (): Promise<State> =>
    evalJs<State>(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const head = v.state.selection.main.head
        const line = v.state.doc.lineAt(head)
        const plus = document.querySelector('.line-plus')
        const active = document.activeElement
        return {
          headLine: line.number,
          headText: line.text,
          plus: !!plus && plus.isConnected,
          plusLine: plus ? String(plus.dataset.line ?? '') : '',
          focusInCell: !!(active && active.closest && active.closest('.cm-md-table-widget')),
          activeClass: active ? String(active.className || active.tagName) : ''
        }
      })()`)

  const clickCell = async (row: number, col: number): Promise<void> => {
    const r = await evalJs<{ x: number; y: number } | null>(`
      (() => {
        const rows = [...document.querySelectorAll('.cm-md-table-widget tr')]
        const row = rows[${row}]
        const cell = row && row.querySelectorAll('td, th')[${col}]
        if (!cell) return null
        const b = cell.getBoundingClientRect()
        return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }
      })()`)
    if (!r) return
    wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 })
    await sleep(450)
  }

  const reset = async (): Promise<void> => {
    await writeFile(note, DOC, 'utf8')
    const done = new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
    wc.reload()
    await done
    await sleep(1200)
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(150)
  }

  for (const [label, row] of [
    ['第一行', 0],
    ['第二行', 1],
    ['最后一行', 2]
  ] as const) {
    await reset()
    await clickCell(row, 0)
    const s = await state()
    console.log(`   [${label}] head=${s.headLine} ${JSON.stringify(s.headText)} active=${s.activeClass}`)
    check(`${label}:焦点在单元格里`, s.focusInCell, s.activeClass)
    check(`${label}:没有行首「+」`, !s.plus, s.plus ? `plus line=${s.plusLine}` : '')
  }

  // 点击表格上方正文行,「+」应该正常出现(不能把整个功能藏没)
  await reset()
  const textPos = await evalJs<{ x: number; y: number } | null>(`
    (() => {
      const v = document.querySelector('.cm-content').cmTile.root.view
      const b = v.coordsAtPos(v.state.doc.line(1).from)
      return b ? { x: Math.round(b.left + 12), y: Math.round((b.top + b.bottom) / 2) } : null
    })()`)
  if (textPos) {
    wc.sendInputEvent({ type: 'mouseDown', x: textPos.x, y: textPos.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: textPos.x, y: textPos.y, button: 'left', clickCount: 1 })
    await sleep(400)
  }
  const normal = await state()
  check('点击正文行:「+」照常出现', normal.plus, `head=${normal.headLine} active=${normal.activeClass}`)

  console.log(failed === 0 ? '\n完成:全部通过。' : `\n完成:${failed} 项失败。`)
  app.exit(failed === 0 ? 0 : 1)
}

void main()
