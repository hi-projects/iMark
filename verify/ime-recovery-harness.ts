/**
 * 回归:输入法组合态卡死(compositionend 丢失)后,回车 / Backspace 还能工作。
 *
 * 症状:浏览器没补发 compositionend,CodeMirror 的 inputState.composing
 * 一直 > 0,之后所有 keydown 都被当成「组合中」忽略 —— 光标在文档里,
 * 但回车、退格按了没反应。与具体文档内容无关,只是那次输入法组合被打断。
 *
 *   A 正常状态:回车 / 退格照常;
 *   B 全局组合态 + CM 组合态都卡住:第一次按键就应恢复并生效;
 *   C 只有 CM 自己卡住(全局状态正常):同样恢复。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs ime-recovery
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
  await writeFile(note, '第一段。\n\n第二段。\n', 'utf8')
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
  await sleep(1600)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const view = `document.querySelector('.cm-content').cmTile.root.view`

  const pos = await evalJs<number>(`
    (() => {
      const v = ${view}
      const doc = v.state.doc
      for (let n = 1; n <= doc.lines; n++) {
        if (doc.line(n).text.includes('第二段')) return doc.line(n).to
      }
      return 0
    })()`)
  const caret = async (): Promise<{ head: number; len: number }> =>
    evalJs(`(() => ({ head: ${view}.state.selection.main.head, len: ${view}.state.doc.length }))()`)
  const setCaret = async (): Promise<void> => {
    await evalJs(`(() => { const v = ${view}; v.dispatch({ selection: { anchor: ${pos} } }); v.focus(); return true })()`)
    await sleep(300)
  }
  const key = async (keyCode: string): Promise<void> => {
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await sleep(450)
  }
  const enterWorks = async (): Promise<boolean> => {
    const before = await caret()
    await key('Return')
    const afterEnter = await caret()
    if (afterEnter.len <= before.len) return false
    await key('Backspace')
    const afterBack = await caret()
    return afterBack.len === before.len && afterBack.head === before.head
  }

  // ---------- A 正常 ----------
  console.log('\n【A】正常状态')
  await setCaret()
  check('回车 / 退格正常', await enterWorks())

  // ---------- B 全局 + CM 组合态都卡住 ----------
  console.log('\n【B】compositionend 丢失(全局组合态 + CM 组合态卡住)')
  await setCaret()
  await evalJs(`(() => {
    const v = ${view}
    document.querySelector('.cm-content')
      ?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    if (v.inputState) v.inputState.composing = 1
    return true
  })()`)
  await sleep(200)
  check('卡住后第一次回车 / 退格就能恢复并生效', await enterWorks())

  // ---------- D 卡住后鼠标点回正文,再按键 ----------
  console.log('\n【D】compositionend 丢失后先点一下正文')
  await setCaret()
  await evalJs(`(() => {
    const v = ${view}
    document.querySelector('.cm-content')
      ?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    if (v.inputState) v.inputState.composing = 1
    return true
  })()`)
  await sleep(200)
  const point = await evalJs<{ x: number; y: number }>(`
    (() => {
      const v = ${view}
      const c = v.coordsAtPos(v.state.selection.main.head)
      return { x: Math.round(c.left + 2), y: Math.round((c.top + c.bottom) / 2) }
    })()`)
  wc.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await sleep(350)
  check('点过正文后回车 / 退格正常', await enterWorks())

  // ---------- C 只有 CM 卡在组合中 ----------
  console.log('\n【C】只有 CodeMirror 自己停在组合中')
  await setCaret()
  await evalJs(`(() => {
    const v = ${view}
    if (v.inputState) v.inputState.composing = 1
    return true
  })()`)
  await sleep(200)
  check('CM 单独卡住时回车 / 退格也能恢复', await enterWorks())

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
