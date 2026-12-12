/**
 * 验收:
 *   1. 文件开头的连续空行按「两个换行 = 一个空段落」还原:文首四条换行
 *      渲染为空段落 / 分隔 / 空段落 / 分隔(前两条可见,分隔 0 高);
 *   2. 单独一条前导换行是段内换行的源码，也显示成整行;
 *      点击正文行时「+」照常出现在该行。
 *
 * 跑法:xvfb-run -a node verify/run.mjs line-plus-leading-blank
 */
import { app, dialog, protocol, type BrowserWindow } from 'electron'
import { APP_VERSION } from './appVersion'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { createMainWindow } from '../src/main/window'
import { initExtensions } from '../src/main/extensions/service'
import { ensureBundledProvisioned } from '../src/main/market/bundled'

/** 文首四条换行(两对) + 正文第一行(第 5 行) */
const DOC_FOUR = '\n\n\n\n本文介绍 ROS2 生态。\n\n# 附录\n'
/** 只有一条前导换行:它是段内换行的源码,要显示成整行 */
const DOC_ONE = '\n本文介绍 ROS2 生态。\n'

let pass = 0
let fail = 0
const check = (label: string, ok: boolean, detail = ''): void => {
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

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) { app.exit(2); return }
  await app.whenReady()
  ;(dialog as unknown as { showSaveDialog: unknown }).showSaveDialog = async () => ({ canceled: true, filePath: undefined })
  ;(dialog as unknown as { showMessageBoxSync: unknown }).showMessageBoxSync = () => 1
  ;(dialog as unknown as { showMessageBox: unknown }).showMessageBox = async () => ({ response: 1 })

  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  const note = join(vault, '笔记.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, DOC_FOUR, 'utf8')
  await writeFile(join(ud, 'settings.json'), JSON.stringify({
    skipVaultPicker: true, vaultPath: vault, vaults: [vault], lastFile: note,
    marketUrl: '', autoSave: false, autoSaveMode: 'off', explorer: false
  }, null, 2), 'utf8')

  registerIpc(); registerImarkProtocol()
  const settings = await loadSettings()
  const service = await initExtensions({ appVersion: APP_VERSION })
  await ensureBundledProvisioned(service)
  buildAppMenu()
  const win: BrowserWindow = createMainWindow(settings)
  win.setContentSize(900, 800)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1200)
  await service.startup()
  await sleep(700)
  win.show(); win.focus()
  await sleep(300)

  const evalJs = <T>(c: string): Promise<T> => wc.executeJavaScript(c, true) as Promise<T>
  const focus = async (): Promise<void> => {
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(120)
  }
  const loadDoc = async (content: string): Promise<void> => {
    await writeFile(note, content, 'utf8')
    const done = new Promise<void>(r => wc.once('did-finish-load', () => r()))
    wc.reload()
    await done
    await sleep(900)
    await focus()
  }
  const lineInfo = (): Promise<{ h: number[]; first: { top: number; left: number; height: number } | null }> =>
    evalJs(`
      (() => {
        const lines = [...document.querySelectorAll('.cm-content .cm-line')]
        const first = lines.find(el => (el.textContent || '').includes('本文介绍'))
        const fr = first?.getBoundingClientRect()
        return {
          h: lines.slice(0, 4).map(el => Math.round(el.getBoundingClientRect().height)),
          first: fr ? { top: fr.top, left: fr.left, height: fr.height } : null
        }
      })()`)
  const plusInfo = (): Promise<{ line: string; top: number } | null> =>
    evalJs(`
      (() => {
        const plus = document.querySelector('.line-plus')
        const r = plus?.getBoundingClientRect()
        return plus && r ? { line: plus.dataset.line ?? '', top: Math.round(r.top) } : null
      })()`)

  // ---------- 1. 文首四条换行:两个空段落 ----------
  for (let i = 0; i < 60; i++) {
    if (await evalJs<boolean>(`!!document.querySelector('.cm-content .cm-line')`)) break
    await sleep(100)
  }
  const four = await lineInfo()
  console.log('four', JSON.stringify(four))
  check(
    '文首四条换行还原成「空段落 / 分隔 / 空段落 / 分隔」',
    four.h.length === 4 && four.h[0]! > 0 && four.h[1] === 0 && four.h[2]! > 0 && four.h[3] === 0,
    JSON.stringify(four.h)
  )
  if (!four.first) {
    check('找得到正文第一行', false)
    app.exit(1)
    return
  }
  const x = Math.round(four.first.left + 30)
  wc.sendInputEvent({ type: 'mouseDown', x, y: Math.round(four.first.top - 12), button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x, y: Math.round(four.first.top - 12), button: 'left', clickCount: 1 })
  await sleep(350)
  const aboveFour = await plusInfo()
  check(
    '点空段落区域时「+」挂在实际有高度的行上',
    aboveFour === null || aboveFour.line === '1' || aboveFour.line === '3',
    JSON.stringify(aboveFour)
  )

  // ---------- 2. 单条前导换行:段内换行源码,显示成整行 ----------
  await loadDoc(DOC_ONE)
  const one = await lineInfo()
  console.log('one', JSON.stringify(one))
  check('单条前导换行显示成整行', one.h[0]! > 0, JSON.stringify(one.h))
  if (!one.first) {
    check('找得到正文第一行', false)
    app.exit(1)
    return
  }
  const x2 = Math.round(one.first.left + 30)
  wc.sendInputEvent({ type: 'mouseDown', x: x2, y: Math.round(one.first.top - 8), button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x: x2, y: Math.round(one.first.top - 8), button: 'left', clickCount: 1 })
  await sleep(350)
  const aboveOne = await plusInfo()
  check(
    '点前导换行区域时「+」挂在实际有高度的行上',
    aboveOne === null || aboveOne.line === '1',
    JSON.stringify(aboveOne)
  )

  wc.sendInputEvent({ type: 'mouseDown', x: x2, y: Math.round(one.first.top + one.first.height / 2), button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x: x2, y: Math.round(one.first.top + one.first.height / 2), button: 'left', clickCount: 1 })
  await sleep(350)
  const onLine = await plusInfo()
  check('点正文行时「+」出现在第 2 行', onLine?.line === '2', JSON.stringify(onLine))

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}
void main()
