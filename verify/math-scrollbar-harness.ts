/**
 * 验收:宽公式的横向滚动条要能点、能拖。
 *
 * 块级公式由 KaTeX 排版,不能像文字一样折行 —— 超宽时保留横向滚动
 * (自动换行只作用于正文段落)。但渲染态的公式是一个 replace widget:
 * 鼠标按在它自己的滚动条上时,CodeMirror 默认会把坐标映射成源码位置,
 * 于是「点滚动条 → 切进源码 → 滚动条消失」,根本没法拖。
 *
 *   A 宽公式块确实有内部横向滚动条;
 *   B 点它的滚动条:不改变选区、不切源码;
 *   C 点滚动条轨道能横向滚动;
 *   D 点公式正文仍然进入源码编辑(保留原来的点击语义);
 *   E 编辑器自己的竖向滚动条同样不把光标挪到文末。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs math-scrollbar
 */

import { app, BrowserWindow, dialog, protocol } from 'electron'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { loadSettings } from '../src/main/settings'
import { initExtensions } from '../src/main/extensions/service'
import { createMainWindow } from '../src/main/window'
import { APP_VERSION } from './appVersion'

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

const FORMULA = [
  '$$',
  'B = \\sum_{t=2}^T log( \\frac{p(x_{t-1}|x_t) q(x_{t-1}|x_0)}{q(x_{t-1}|x_t,x_0) q(x_t|x_0)} )',
  '= \\sum_{t=2}^T log( \\frac{p(x_{t-1}|x_t)}{q(x_{t-1}|x_t,x_0)} )',
  '+ \\sum_{t=2}^T log( \\frac{q(x_{t-1}|x_0)}{q(x_t|x_0)} )',
  '$$'
].join('\n')

async function main(): Promise<void> {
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
  // 公式前后都有正文,初始光标停在上方正文上 → 公式按渲染态显示
  const filler = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 行填充正文。`).join('\n')
  await writeFile(note, ['开头正文。', '', FORMULA, '', filler, ''].join('\n'), 'utf8')
  await writeFile(
    join(ud, 'settings.json'),
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: note,
        marketUrl: '',
        autoSaveMode: 'off',
        lineWrapping: true,
        editorFontSize: 16,
        editorFontSizeVersion: 2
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
  const win: BrowserWindow = createMainWindow(settings)
  win.setContentSize(1000, 700)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1800)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>

  const view = `document.querySelector('.cm-content').cmTile.root.view`
  const mode = (): Promise<{ display: number; src: number; head: number }> =>
    evalJs(`(() => ({
      display: document.querySelectorAll('.cm-md-math-display').length,
      src: document.querySelectorAll('.cm-md-math-src').length,
      head: ${view}.state.selection.main.head
    }))()`)
  const setHead = async (head: number): Promise<void> => {
    await evalJs(`(() => {
      const v = ${view}
      v.dispatch({ selection: { anchor: ${head} } })
      v.focus()
      return true
    })()`)
    await sleep(400)
  }
  const click = async (x: number, y: number): Promise<void> => {
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    await sleep(450)
  }

  const mathBox = await evalJs<{
    left: number
    top: number
    width: number
    height: number
    scrollWidth: number
    clientWidth: number
    bar: number
  } | null>(`
    (() => {
      const el = document.querySelector('.cm-md-math-display')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return {
        left: r.left, top: r.top, width: r.width, height: r.height,
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
        bar: el.offsetHeight - el.clientHeight
      }
    })()`)

  console.log(`\n【宽公式】${JSON.stringify(mathBox)}`)
  check('宽公式按渲染态出现', (await mode()).display === 1)
  check(
    '公式块有内部横向溢出与滚动条',
    !!mathBox && mathBox.scrollWidth > mathBox.clientWidth && mathBox.bar > 0,
    JSON.stringify(mathBox)
  )
  if (!mathBox) {
    console.log(`\n${pass} 通过,${fail} 失败\n`)
    app.exit(1)
    return
  }

  // 点在滚动条上:选区不变、仍渲染
  const before = await mode()
  await click(Math.round(mathBox.left + mathBox.width / 2), Math.round(mathBox.top + mathBox.height - 3))
  const afterBar = await mode()
  check(
    '点公式块横向滚动条不切源码',
    afterBar.display === 1 && afterBar.src === 0,
    JSON.stringify(afterBar)
  )
  check('点公式块横向滚动条不移动选区', afterBar.head === before.head, `${before.head} → ${afterBar.head}`)

  // 点轨道右端应该能横向滚动(原生滚动条行为没被 preventDefault 掉)
  const scrolled = await evalJs<number>(`
    (() => {
      const el = document.querySelector('.cm-md-math-display')
      el.scrollLeft = 0
      return el.scrollLeft
    })()`)
  await click(Math.round(mathBox.left + mathBox.width - 8), Math.round(mathBox.top + mathBox.height - 3))
  const scrollLeft = await evalJs<number>(`document.querySelector('.cm-md-math-display').scrollLeft`)
  check('点滚动条轨道能滚动公式', scrollLeft > scrolled, `${scrolled} → ${scrollLeft}`)

  // 点公式正文仍然进入源码(保留点击编辑语义)
  await click(Math.round(mathBox.left + 40), Math.round(mathBox.top + mathBox.height / 2))
  const afterBody = await mode()
  check('点公式正文仍进入源码编辑', afterBody.display === 0 && afterBody.src > 0, JSON.stringify(afterBody))

  // 回到渲染态,滚到文末后点编辑器自己的竖向滚动条
  await setHead(0)
  await evalJs(`(() => {
    const s = document.querySelector('.cm-scroller')
    s.scrollTop = s.scrollHeight
    return true
  })()`)
  await sleep(400)
  const scroller = await evalJs<{
    left: number
    top: number
    right: number
    bottom: number
    bar: number
    head: number
  }>(`
    (() => {
      const s = document.querySelector('.cm-scroller')
      const r = s.getBoundingClientRect()
      return {
        left: r.left, top: r.top, right: r.right, bottom: r.bottom,
        bar: s.offsetWidth - s.clientWidth,
        head: ${view}.state.selection.main.head
      }
    })()`)
  console.log(`\n【编辑器滚动条】${JSON.stringify(scroller)}`)
  check('编辑器出现竖向滚动条', scroller.bar > 0, String(scroller.bar))
  if (scroller.bar > 0) {
    await click(Math.round(scroller.right - scroller.bar / 2), Math.round(scroller.bottom - 16))
    const afterEditor = await mode()
    check(
      '点编辑器竖向滚动条不把光标挪到文末',
      afterEditor.head === scroller.head,
      `${scroller.head} → ${afterEditor.head}`
    )
  }

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
