/**
 * 回归:空段落行输入 `>`(还没补空格变成引用)时,下方正文不能跳。
 *
 * 空段落行的上下裁切必须和「敲进第一个字之后」的段落行一致。下面直接贴着
 * 正文时,它其实不是段尾;旧实现只按「最近的内容块」判断、多裁了下侧,
 * 输入 `>` 后裁切被摘掉,行盒长高半档,下面内容整片下移。
 *
 *   A 标题 / 空行 / 首先:光标在空行,输入 `>` 后「首先」位置不变;
 *   B 再补空格进入引用态,位置仍然不变;
 *   C 同一位置输入普通字,位置也不变(对照）。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs quote-typing-jump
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
  await writeFile(note, '# 3、损失函数\n\n\n首先：\n', 'utf8')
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

  interface Shot {
    tailTop: number
    typedTop: number
    typedHeight: number
    head: number
  }
  const snap = (): Promise<Shot> =>
    evalJs<Shot>(`
      (() => {
        const v = ${view}
        const lines = [...document.querySelectorAll('.cm-content .cm-line')]
        const typed = lines.find(el => el.textContent === '>' || el.textContent === '> ' || el.textContent === '阿')
          ?? lines.filter(el => el.textContent === '')[1]
        const tail = lines.find(el => (el.textContent || '').startsWith('首先'))
        return {
          tailTop: tail ? Math.round(tail.getBoundingClientRect().top * 100) / 100 : -1,
          typedTop: typed ? Math.round(typed.getBoundingClientRect().top * 100) / 100 : -1,
          typedHeight: typed ? Math.round(typed.getBoundingClientRect().height * 100) / 100 : -1,
          head: v.state.selection.main.head
        }
      })()`)

  const setCaret = async (): Promise<void> => {
    const pos = await evalJs<number>(`${view}.state.doc.line(3).from`)
    await evalJs(`(() => { const v = ${view}; v.dispatch({ selection: { anchor: ${pos} } }); v.focus(); return true })()`)
    await sleep(350)
  }
  const type = async (text: string): Promise<void> => {
    for (const ch of text) {
      wc.sendInputEvent({ type: 'char', keyCode: ch })
      await sleep(120)
    }
    await sleep(450)
  }

  // ---------- A 输入 > ----------
  console.log('\n【A】空段落行输入 `>`')
  await setCaret()
  const a0 = await snap()
  await type('>')
  const a1 = await snap()
  console.log(`     [实测] ${JSON.stringify(a0)} → ${JSON.stringify(a1)}`)
  check('「首先」没有下移', a1.tailTop === a0.tailTop, `${a0.tailTop} → ${a1.tailTop}`)
  check('行盒高度没有变化', a1.typedHeight === a0.typedHeight, `${a0.typedHeight} → ${a1.typedHeight}`)

  // ---------- B 补空格进入引用 ----------
  console.log('\n【B】再补一个空格进入引用态')
  await type(' ')
  const b1 = await snap()
  console.log(`     [实测] ${JSON.stringify(b1)}`)
  check('进入引用态时「首先」也没有移动', b1.tailTop === a1.tailTop, `${a1.tailTop} → ${b1.tailTop}`)

  // ---------- C 对照:输入普通字 ----------
  console.log('\n【C】对照:同一位置输入普通字')
  await wc.reload()
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1200)
  await setCaret()
  const c0 = await snap()
  await type('阿')
  const c1 = await snap()
  console.log(`     [实测] ${JSON.stringify(c0)} → ${JSON.stringify(c1)}`)
  check('输入普通字「首先」也不移动', c1.tailTop === c0.tailTop, `${c0.tailTop} → ${c1.tailTop}`)

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
