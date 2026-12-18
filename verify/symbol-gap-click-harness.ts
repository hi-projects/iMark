/**
 * 验收:带符号留白隔离点(`cm-md-symbol-gap-*` + 零宽隔离 widget)的行上,
 * 鼠标点击 / 拖选仍能落到实际点击的字符位置。
 *
 * 背景:符号留白靠 mark span 的 margin + 零宽隔离 widget 实现(防止输入法
 * 预编辑文字钻进符号 span)。但行内夹着零宽 widget / cm-widgetBuffer 时,
 * CodeMirror 的 InlineCoordsScan 二分查找会被带偏,导致点在符号左边任意
 * 文字上,光标都吸到符号前一个位置,点击和拖选都到不了前面的字。
 *
 * 跑法:xvfb-run -a node verify/run.mjs symbol-gap-click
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

const DOC = [
  '- --controller-manager-timeout：等待 CM 服务出现的超时（秒），硬件/CM 启动慢时调大；',
  '',
  '正文 load_urdf()阶段完成5件事情：',
  ''
].join('\n')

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
  await writeFile(note, DOC, 'utf8')
  await writeFile(join(ud, 'settings.json'), JSON.stringify({
    skipVaultPicker: true, vaultPath: vault, vaults: [vault], lastFile: note,
    marketUrl: '', autoSave: false, autoSaveMode: 'off', explorer: false, theme: 'dark'
  }, null, 2), 'utf8')
  registerIpc(); registerImarkProtocol()
  const settings = await loadSettings()
  const service = await initExtensions({ appVersion: APP_VERSION })
  await ensureBundledProvisioned(service)
  buildAppMenu()
  const win: BrowserWindow = createMainWindow(settings)
  win.setContentSize(1200, 900)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1200)
  await service.startup()
  await sleep(700)
  win.show(); win.focus()
  await sleep(300)
  const evalJs = <T>(c: string): Promise<T> => wc.executeJavaScript(c, true) as Promise<T>
  for (let i = 0; i < 60; i++) {
    if (await evalJs<boolean>(`!!document.querySelector('.cm-content .cm-line')`)) break
    await sleep(100)
  }
  await sleep(300)
  wc.debugger.attach('1.3')
  const mouse = async (type: string, x: number, y: number, buttons: number): Promise<void> => {
    const map: Record<string, string> = { down: 'mousePressed', move: 'mouseMoved', up: 'mouseReleased' }
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: map[type], x, y, button: 'left', buttons, clickCount: 1
    })
  }
  const click = async (x: number, y: number): Promise<void> => {
    await mouse('down', x, y, 1)
    await mouse('up', x, y, 0)
    await sleep(160)
  }
  const state = (): Promise<any> =>
    evalJs<any>(`
      (() => {
        const view = document.querySelector('.cm-content').cmTile.root.view
        const s = view.state.selection.main
        const l = view.state.doc.lineAt(s.head)
        return { anchor: s.anchor, head: s.head, line: l.number, off: s.head - l.from, from: s.from, to: s.to }
      })()`)

  const info = await evalJs<any>(`
    (() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      const doc = view.state.doc
      const lines = []
      for (let n = 1; n <= doc.lines; n++) {
        const l = doc.line(n)
        if (!l.text) continue
        const el = [...document.querySelectorAll('.cm-content .cm-line')]
          .find(e => (e.textContent || '').includes(l.text.slice(0, 8)))
        if (!el) continue
        const r = el.getBoundingClientRect()
        lines.push({ n, from: l.from, to: l.to, text: l.text, left: r.left, top: r.top, bottom: r.bottom })
      }
      return lines
    })()`)
  const listLine = info.find((l: any) => l.text.includes('等待 CM'))
  const parenLine = info.find((l: any) => l.text.includes('load_urdf()'))
  if (!listLine || !parenLine) {
    check('找到含符号留白的测试行', false)
    app.exit(1)
    return
  }

  const clickAt = async (line: any, index: number): Promise<any> => {
    const pt = await evalJs<any>(`
      (() => {
        const view = document.querySelector('.cm-content').cmTile.root.view
        const c = view.coordsAtPos(${line.from} + ${index}, 1)
        return { x: Math.round(c.left + 1), y: ${Math.round((listLine.top + listLine.bottom) / 2)} }
      })()`)
    await click(pt.x, pt.y)
    await sleep(120)
    return state()
  }

  console.log('\n【A】列表行 `硬件/CM` 左侧各位置:点击都落到实际字符,不吸到符号前')
  const targets = [
    { name: '--controller 开头', idx: listLine.text.indexOf('--controller') },
    { name: 'manager 开头', idx: listLine.text.indexOf('manager') },
    { name: '等待 开头', idx: listLine.text.indexOf('等待') },
    { name: '硬件 开头', idx: listLine.text.indexOf('硬件') },
    { name: '件', idx: listLine.text.indexOf('硬件') + 1 }
  ]
  for (const t of targets) {
    if (t.idx < 0) continue
    const st = await clickAt(listLine, t.idx)
    check(`点击「${t.name}」→ 光标在偏移 ${t.idx}`, st.head === listLine.from + t.idx, JSON.stringify(st))
  }

  console.log('\n【B】在两个符号之间的括号行:点击括号左侧文字仍落到实际位置')
  for (const needle of ['load_urdf 开头', '阶段 开头']) {
    const key = needle.startsWith('load') ? 'load_urdf' : '阶段'
    const idx = parenLine.text.indexOf(key)
    if (idx < 0) continue
    const pt = await evalJs<any>(`
      (() => {
        const view = document.querySelector('.cm-content').cmTile.root.view
        const c = view.coordsAtPos(${parenLine.from} + ${idx}, 1)
        return { x: Math.round(c.left + 1), y: ${Math.round((parenLine.top + parenLine.bottom) / 2)} }
      })()`)
    await click(pt.x, pt.y)
    await sleep(150)
    const st = await state()
    check(`点击「${needle}」→ 光标在偏移 ${idx}`, st.head === parenLine.from + idx, JSON.stringify(st))
  }

  console.log('\n【C】从符号左侧拖选:选区端点跟随鼠标,不被卡在符号前')
  const dragFrom = listLine.text.indexOf('manager')
  const dragTo = listLine.text.indexOf('硬件')
  const pts = await evalJs<any>(`
    (() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      const a = view.coordsAtPos(${listLine.from} + ${dragFrom}, 1)
      const b = view.coordsAtPos(${listLine.from} + ${dragTo}, 1)
      const y = ${Math.round((listLine.top + listLine.bottom) / 2)}
      return { ax: Math.round(a.left + 1), bx: Math.round(b.left + 1), y }
    })()`)
  await mouse('down', pts.ax, pts.y, 1)
  await sleep(60)
  for (let i = 1; i <= 6; i++) {
    await mouse('move', Math.round(pts.ax + ((pts.bx - pts.ax) * i) / 6), pts.y, 1)
    await sleep(40)
  }
  const during = await state()
  await mouse('up', pts.bx, pts.y, 0)
  await sleep(250)
  const after = await state()
  console.log(`    (拖选) during=${JSON.stringify(during)} after=${JSON.stringify(after)}`)
  const expectedFrom = listLine.from + dragFrom
  const expectedTo = listLine.from + dragTo
  check(
    '拖选起点/终点落在 manager 与 硬件 附近(不是符号前)',
    Math.abs(during.anchor - expectedFrom) <= 1 &&
      Math.abs(during.head - expectedTo) <= 2 &&
      Math.abs(after.head - expectedTo) <= 2,
    JSON.stringify({ during, after, expectedFrom, expectedTo })
  )

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}
void main()
