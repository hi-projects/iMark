/**
 * 表格单元格输入后的 Ctrl+Z / 列宽拖拽热区验证。
 *
 * 用户报告:
 *   1. 表格第一列输入 `install(FILES ...)` 后变宽,但列边界拖拽热区还停在
 *      输入前的位置;
 *   2. 输入完按 Ctrl+Z 没有反应,或者撤掉的是上一格输入的「阿」——
 *      单元格里的文字还没提交时,CodeMirror 的撤销栈里没有它。
 *
 * 修复:
 *   · 单元格 input 时重新排控件(见 widgets.ts beginCellEdit 的 onInput);
 *   · 单元格自己有撤销/重做栈,连续单字输入并成一笔;没有本地历史时把
 *     Ctrl+Z 交还编辑器历史,撤回上一笔已提交的单元格编辑。
 *
 * 覆盖:
 *   A 第一格输入阿并提交,第二格输入长文本:热区仍贴着列边界;
 *   B 编辑中 Ctrl+Z:整串输入被撤销,「阿」不受影响;Ctrl+Shift+Z 重做;
 *   C 回车提交后在下一格按 Ctrl+Z:撤回上一笔单元格编辑(install),
 *     而不是撤掉「阿」;Ctrl+Shift+Z 重做。
 *
 * 跑法(在仓库根目录,无头,不弹窗口):
 *   xvfb-run -a node verify/run.mjs table-cell-undo
 */

import { app, dialog, protocol } from 'electron'
import { APP_VERSION } from './appVersion'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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

const DOC = '|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |\n'
const TEXT = 'install(FILES ...)'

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
    JSON.stringify({
      skipVaultPicker: true,
      vaultPath: vault,
      vaults: [vault],
      lastFile: note,
      openFiles: [note],
      marketUrl: '',
      autoSaveMode: 'off'
    }),
    'utf8'
  )

  registerIpc()
  registerImarkProtocol()
  await loadSettings()
  await initExtensions({ appVersion: APP_VERSION })
  buildAppMenu()
  const win = createMainWindow(await loadSettings())
  win.setContentSize(700, 700)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1400)
  win.show(); win.focus()
  wc.debugger.attach('1.3')

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const docText = (): Promise<string> =>
    evalJs<string>(`document.querySelector('.cm-content').cmTile.root.view.state.doc.toString()`)
  const activeCellText = (): Promise<string | null> =>
    evalJs<string | null>(`(() => {
      const el = document.querySelector('.cm-md-table-cell-editing')
      return el ? el.innerText : null
    })()`)
  const gripGap = (): Promise<number> =>
    evalJs<number>(`(() => {
      const grip = document.querySelector('.cm-md-table-col-grip[data-boundary="1"]')
      const head = document.querySelector('.cm-content .cm-md-table-widget thead th')
      const frame = document.querySelector('.cm-md-table-frame')
      if (!grip || !head || !frame) return -1
      const fr = frame.getBoundingClientRect()
      return Math.abs(parseFloat(grip.style.left) - (head.getBoundingClientRect().right - fr.left))
    })()`)

  const click = async (x: number, y: number): Promise<void> => {
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1
    })
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1
    })
    await sleep(350)
  }
  const key = async (keyCode: string, modifiers: string[] = []): Promise<void> => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers: modifiers as never })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers: modifiers as never })
    await sleep(400)
  }
  const typeText = async (text: string): Promise<void> => {
    for (const ch of text) {
      wc.sendInputEvent({ type: 'char', keyCode: ch })
      await sleep(25)
    }
    await sleep(450)
  }

  const cellPoint = await evalJs<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector('.cm-content .cm-md-table-widget [data-row="0"][data-col="0"]')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`)
  if (!cellPoint) {
    console.log('  ✗ 找不到表格单元格')
    app.exit(1)
    return
  }
  await click(cellPoint.x, cellPoint.y)
  check('点击后进入单元格编辑', (await activeCellText()) === '')

  console.log('\n【A】第一格输入「阿」并提交,第二格输入长文本:热区跟着列边界')
  await typeText('阿')
  await key('Return') // 提交阿,进入第二行第一格
  check('「阿」写进了表格源码', (await docText()).includes('| 阿 |'), JSON.stringify(await docText()))
  await typeText(TEXT)
  check('长文本进入当前格', (await activeCellText()) === TEXT, String(await activeCellText()))
  {
    const gap = await gripGap()
    check('列边界热区贴着第一列右边', gap >= 0 && gap <= 2, `偏移 ${gap}px`)
  }

  console.log('\n【B】编辑中 Ctrl+Z:撤销刚输入的整串,不碰「阿」')
  await key('z', ['control'])
  check('单元格里的长文本被撤销', (await activeCellText()) === '', String(await activeCellText()))
  {
    const doc = await docText()
    check('源码里没有 install', !doc.includes('install'), JSON.stringify(doc))
    check('上一格的「阿」还在', doc.includes('| 阿 |'), JSON.stringify(doc))
  }
  await key('z', ['control', 'shift'])
  check('Ctrl+Shift+Z 重做回长文本', (await activeCellText()) === TEXT, String(await activeCellText()))

  console.log('\n【C】回车提交后在下一格 Ctrl+Z:撤回上一笔单元格编辑')
  await key('Return') // 提交 install,进入下一格
  {
    const doc = await docText()
    check('install 已提交进源码', doc.includes('install(FILES ...)'), JSON.stringify(doc))
  }
  await key('z', ['control'])
  {
    const doc = await docText()
    check('撤销掉的是 install,不是「阿」', !doc.includes('install') && doc.includes('| 阿 |'), JSON.stringify(doc))
  }
  await key('z', ['control', 'shift'])
  check('重做后 install 回到源码', (await docText()).includes('install(FILES ...)'), JSON.stringify(await docText()))

  console.log(`\n结果:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
