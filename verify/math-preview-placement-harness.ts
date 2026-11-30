/**
 * 验收:编辑公式时的浮动预览不能压住源码。
 *
 * 多行公式的源码行会铺满正文栏、纵向也很高;右侧、下方、上方都放不下时,
 * 旧实现会把预览 clamp 到编辑区左上角,正好盖住正在编辑的源码。
 * 现在的规则:四个方向都放不下就隐藏预览 —— 源码可见优先。
 *
 *   A 又高又宽的行内块公式:预览要么不显示,要么与源码矩形不相交;
 *   B 短公式:预览仍正常显示(不因为 A 的保守策略把预览关掉)。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs math-preview-placement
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

const SHORT = '$a+b$ 是一小段行内公式。'
const TALL = [
  '$$',
  '\\begin{aligned}',
  'B &= \\sum_{t=2}^{T}\\log\\left(\\frac{p(x_{t-1}\\mid x_t)\\,q(x_{t-1}\\mid x_0)}{q(x_{t-1}\\mid x_t,x_0)\\,q(x_t\\mid x_0)}\\right)',
  '= \\sum_{t=2}^{T}\\log\\left(\\frac{p(x_{t-1}\\mid x_t)}{q(x_{t-1}\\mid x_t,x_0)}\\right) + \\sum_{t=2}^{T}\\log\\left(\\frac{q(x_{t-1}\\mid x_0)}{q(x_t\\mid x_0)}\\right)',
  '= \\sum_{t=2}^{T}\\log\\left(\\frac{p(x_{t-1}\\mid x_t)}{q(x_{t-1}\\mid x_t,x_0)}\\right) + \\log\\left(\\frac{q(x_1\\mid x_0)}{q(x_T\\mid x_0)}\\right)',
  '= \\sum_{t=2}^{T}\\log\\left(\\frac{p(x_{t-1}\\mid x_t)}{q(x_{t-1}\\mid x_t,x_0)}\\right) + \\log\\left(\\frac{q(x_1\\mid x_0)}{q(x_T\\mid x_0)}\\right)',
  '= \\sum_{t=2}^{T}\\log\\left(\\frac{p(x_{t-1}\\mid x_t)}{q(x_{t-1}\\mid x_t,x_0)}\\right) + \\log\\left(\\frac{q(x_1\\mid x_0)}{q(x_T\\mid x_0)}\\right)',
  '= \\sum_{t=2}^{T}\\log\\left(\\frac{p(x_{t-1}\\mid x_t)}{q(x_{t-1}\\mid x_t,x_0)}\\right) + \\log\\left(\\frac{q(x_1\\mid x_0)}{q(x_T\\mid x_0)}\\right)',
  '\\end{aligned}',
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
  await writeFile(note, [SHORT, '', TALL, ''].join('\n'), 'utf8')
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
  const setHead = async (pos: number): Promise<void> => {
    await evalJs(`(() => { const v = ${view}; v.dispatch({ selection: { anchor: ${pos} } }); v.focus(); return true })()`)
    await sleep(600)
  }

  interface Placement {
    source: { left: number; top: number; right: number; bottom: number } | null
    preview: { left: number; top: number; right: number; bottom: number } | null
    previewShown: boolean
    overlap: boolean
  }
  const measure = (): Promise<Placement> =>
    evalJs<Placement>(`
      (() => {
        const lines = [...document.querySelectorAll('.cm-md-math-src-line')]
        let source = null
        for (const el of lines) {
          const r = el.getBoundingClientRect()
          if (!source) source = { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
          else {
            source.left = Math.min(source.left, r.left)
            source.top = Math.min(source.top, r.top)
            source.right = Math.max(source.right, r.right)
            source.bottom = Math.max(source.bottom, r.bottom)
          }
        }
        const el = document.querySelector('.cm-md-math-preview')
        const shown = !!el && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility === 'visible'
        let preview = null
        if (shown && el) {
          const r = el.getBoundingClientRect()
          preview = { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
        }
        const overlap = !!(source && preview &&
          source.left < preview.right && source.right > preview.left &&
          source.top < preview.bottom && source.bottom > preview.top)
        return { source, preview, previewShown: shown, overlap }
      })()`)

  const doc = await evalJs<string>(`${view}.state.doc.toString()`)
  const tallStart = doc.indexOf(TALL)
  const shortStart = doc.indexOf('$a+b$')

  // ---------- A 又高又宽的多行公式 ----------
  console.log('\n【A】又高又宽的多行公式源码')
  await setHead(tallStart + 5)
  const tall = await measure()
  console.log(`     [实测] ${JSON.stringify(tall)}`)
  check('源码行确实渲染成源码态', !!tall.source)
  check(
    '预览要么隐藏,要么不与源码相交',
    !tall.previewShown || !tall.overlap,
    JSON.stringify(tall)
  )

  // ---------- B 短公式 ----------
  console.log('\n【B】短公式的预览仍然正常出现')
  await setHead(shortStart + 2)
  const short = await measure()
  console.log(`     [实测] ${JSON.stringify(short)}`)
  check('短公式预览正常显示', short.previewShown, JSON.stringify(short))

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
