/**
 * 回归:光标在空行上时,Delete 应一次删掉一条「看得见」的空行。
 *
 * 源码里连续的空行在渲染时会被折叠 / 隔行恢复成空段落;屏幕上看到一条空行,
 * 底下可能压着多条源码换行。默认 Delete 一次只删一个换行,视觉上要按好几次。
 *
 *   A 连排空行形成的可见空段落:按一次 Delete 少一条;
 *   B 光标落在折叠的结构空行上(被光标撑成一行):也一次少一条;
 *   C 只剩一个视觉空行(2 条源码空行):一次 Delete 直接让下文顶上来。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs blank-delete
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

/** 8 条源码空行:屏幕上会被恢复成若干条可见空段落 */
const DOC = ['$$', 'x = 1', '$$', '', '', '', '', '', '', '', '', '从而', '', 'K = 2', ''].join(
  '\n'
)
/** 只有 2 条源码空行:屏幕上就是一条空行 */
const SHORT = ['$$', 'x = 1', '$$', '', '', '从而', ''].join('\n')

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

  const key = async (keyCode: string): Promise<void> => {
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await sleep(400)
  }
  const state = () =>
    evalJs<{ len: number; headLine: number; emptyRows: number; blankLines: number; congY: number }>(`
      (() => {
        const v = ${view}
        const head = v.state.selection.main.head
        const cong = [...document.querySelectorAll('.cm-line')]
          .find(l => (l.textContent || '') === '从而')
        return {
          len: v.state.doc.length,
          headLine: v.state.doc.lineAt(head).number,
          emptyRows: [...document.querySelectorAll('.cm-line.cm-md-empty-paragraph')]
            .filter(l => l.getBoundingClientRect().height > 1).length,
          blankLines: (v.state.doc.toString().match(/^$/gm) || []).length,
          congY: cong ? Math.round(cong.getBoundingClientRect().top) : -1
        }
      })()`)

  /** 把光标放到 DOM 里第 index 条可见空段落(或结构空行)的行首 */
  const setCaretInBlankRow = async (selector: string, index: number): Promise<number> =>
    evalJs<number>(`
      (() => {
        const v = ${view}
        const lines = [...document.querySelectorAll(${JSON.stringify(selector)})]
          .filter(l => l.getBoundingClientRect().height > 1)
        const el = lines[${index}]
        if (!el) return -1
        const pos = v.posAtDOM(el, 0)
        const from = v.state.doc.lineAt(pos).from
        v.dispatch({ selection: { anchor: from } })
        v.focus()
        return from
      })()`)

  // ---------- A 可见空段落 ----------
  console.log('\n【A】连续空行还原出的可见空段落')
  const posA = await setCaretInBlankRow('.cm-line.cm-md-empty-paragraph', 0)
  await sleep(300)
  check('能定位到一条可见空段落', posA >= 0, String(posA))
  const a0 = await state()
  console.log(`     [before] ${JSON.stringify(a0)}`)
  await key('Delete')
  const a1 = await state()
  console.log(`     [after1] ${JSON.stringify(a1)}`)
  check('按一次 Delete 少一条可见空行', a1.emptyRows === a0.emptyRows - 1, `${a0.emptyRows} → ${a1.emptyRows}`)
  check('源码也确实变短了', a1.len < a0.len)
  await key('Delete')
  const a2 = await state()
  check('再按一次再少一条', a2.emptyRows <= a1.emptyRows, `${a1.emptyRows} → ${a2.emptyRows}`)

  // ---------- B 光标落在折叠的结构空行上 ----------
  console.log('\n【B】光标把结构空行撑成一行时')
  await wc.reload()
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1200)
  const posB = await evalJs<number>(`
    (() => {
      const v = ${view}
      // 第 6 条源码空行:夹在两条可见空段落之间
      const from = v.state.doc.line(6).from
      v.dispatch({ selection: { anchor: from } })
      v.focus()
      return from
    })()`)
  await sleep(300)
  const b0 = await state()
  console.log(`     [before] ${JSON.stringify(b0)} (pos=${posB})`)
  await key('Delete')
  const b1 = await state()
  console.log(`     [after] ${JSON.stringify(b1)}`)
  check('一次 Delete 让上方的可见空行消失', b1.emptyRows === b0.emptyRows - 1, `${b0.emptyRows} → ${b1.emptyRows}`)

  // ---------- C 只有一个视觉空行 ----------
  console.log('\n【C】只有一条可见空行时')
  await writeFile(note, SHORT, 'utf8')
  await wc.reload()
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1200)
  const posC = await evalJs<number>(`
    (() => {
      const v = ${view}
      const from = v.state.doc.line(4).from
      v.dispatch({ selection: { anchor: from } })
      v.focus()
      return from
    })()`)
  await sleep(300)
  const c0 = await state()
  await key('Delete')
  const c1 = await state()
  console.log(`     [before] ${JSON.stringify(c0)} → [after] ${JSON.stringify(c1)} (pos=${posC})`)
  check('一次 Delete 后空行消失、下文顶上', c1.len < c0.len && c1.congY < c0.congY, `${c0.congY} → ${c1.congY}`)

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
