/**
 * 回归:输入法组合的预编辑文字与上屏后的文字不能横向跳动。
 *
 * 症状(用户报告):正文 `load_urdf()` 后面输入法敲 `a` 出现预编辑 `阿`,
 * 回车上屏后 `阿` 的位置变了(实测偏右约 2px)。
 *
 * 根因有两层:
 *   1. 符号与汉字的 1/8em 空隙挂在符号的 mark span 上(`cm-md-symbol-gap-*`)。
 *      浏览器会把预编辑文字直接塞进 `)` 所在的 text node,span 变成 `)阿`——
 *      空隙于是跑到 `阿` 右边;上屏重建拆开 span 后 `阿` 向左/右跳一格。
 *      修法:符号旁放零宽隔离 widget(SymbolGapStopWidget),预编辑文字落在
 *      span 外。
 *   2. 组合期间装饰只 remap 不重建。重算受影响边界时,既要按 CM 自己的
 *      非包含边界语义映射区间装饰,也要把新出现的符号留白立刻补上(包括
 *      夹在两个符号之间输入时新产生的两侧留白)。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs ime-gap-shift
 */

import { app, BrowserWindow, protocol } from 'electron'
import { APP_VERSION } from './appVersion'
import { join } from 'node:path'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { loadSettings, saveSettings } from '../src/main/settings'
import { initExtensions } from '../src/main/extensions/service'
import { createMainWindow } from '../src/main/window'

protocol.registerSchemesAsPrivileged([
  { scheme: 'imark', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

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

const proto = BrowserWindow.prototype as unknown as Record<string, () => void>
proto.show = () => {}
proto.maximize = () => {}
proto.unmaximize = () => {}

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    console.error('拒绝运行:必须带 --user-data-dir(用 `node verify/run.mjs ime-gap-shift` 跑会自动带上)')
    app.exit(2)
    return
  }
  app.on('window-all-closed', () => {})
  await app.whenReady()
  registerIpc()
  registerImarkProtocol()

  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  const note = join(vault, 'note.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, '## 1、load_urdf()阶段\n\nload_urdf()阶段完成5件事情：\n', 'utf8')

  await loadSettings()
  await saveSettings({
    skipVaultPicker: true,
    vaultPath: vault,
    vaults: [vault],
    lastFile: note,
    openFiles: [note],
    autoSaveMode: 'off',
    marketUrl: '',
    marketAutoCheck: false,
    lineWrapping: true,
    editorFontSize: 16,
    editorFontSizeVersion: 2
  })
  await initExtensions({ appVersion: APP_VERSION })

  const win = createMainWindow(await loadSettings())
  win.setContentSize(1000, 700)
  win.webContents.setBackgroundThrottling(false)
  win.webContents.on('console-message', d => { if (d.level === 'error' || d.level === 'warning') console.log(`     [渲染层 ${d.level}] ${d.message}`) })
  await new Promise<void>(r => win.webContents.once('did-finish-load', () => r()))
  await sleep(1600)

  const wc = win.webContents
  const evalJs = <T,>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const view = `document.querySelector('.cm-content').cmTile.root.view`

  // 光标放到正文第二段 `load_urdf()` 的 `)` 后面
  await evalJs(`(() => {
    const v = ${view}
    const doc = v.state.doc
    for (let n = 1; n <= doc.lines; n++) {
      const line = doc.line(n)
      const i = line.text.indexOf('load_urdf()')
      if (i >= 0 && n > 1) {
        const pos = line.from + i + 'load_urdf()'.length
        v.dispatch({ selection: { anchor: pos } })
        v.focus()
        return pos
      }
    }
    return -1
  })()`)
  await sleep(300)

  /**
   * 量出 `ch` 的屏幕左边缘、它与前一个字符之间的实际空隙,以及所在行 DOM。
   * 只看正文段落那一行(按 `阶段完成` 定位),避免匹配到上面的标题。
   */
  const measure = (
    ch: string
  ): Promise<{ left: number; gap: number; cls: string; text: string; html: string }> =>
    evalJs(`(() => {
      const line = [...document.querySelectorAll('.cm-line')].find(el =>
        el.textContent.includes('阶段完成')
      )
      if (!line) return { left: -1, gap: -1, cls: '', text: '', html: '' }
      const textNodes = []
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) textNodes.push(node)
      const full = line.textContent
      const rectAt = index => {
        let offset = 0
        for (const n of textNodes) {
          const len = n.textContent.length
          if (index < offset + len) {
            const range = document.createRange()
            const start = index - offset
            range.setStart(n, start)
            range.setEnd(n, start + 1)
            return { rect: range.getBoundingClientRect(), cls: n.parentElement ? n.parentElement.className : '' }
          }
          offset += len
        }
        return null
      }
      const i = full.indexOf(${JSON.stringify(ch)})
      if (i < 0) return { left: -1, gap: -1, cls: '', text: full, html: line.innerHTML }
      const cur = rectAt(i)
      const prev = i > 0 ? rectAt(i - 1) : null
      if (!cur) return { left: -1, gap: -1, cls: '', text: full, html: line.innerHTML }
      return {
        left: cur.rect.left,
        gap: prev ? cur.rect.left - prev.rect.right : -1,
        cls: cur.cls,
        text: full,
        html: line.innerHTML
      }
    })()`)

  wc.debugger.attach('1.3')
  const cdp = (method: string, params?: unknown): Promise<unknown> =>
    wc.debugger.sendCommand(method, params)

  console.log('\n【A】输入法组合中出现预编辑 `阿`,上屏后位置不变')
  await cdp('Input.imeSetComposition', { text: '阿', selectionStart: 1, selectionEnd: 1 })
  await sleep(300)
  const during = await measure('阿')
  console.log(`     [组合中] ${JSON.stringify(during)}`)
  check('组合中已插入预编辑文字', during.left > 0 && during.text.includes('()阿'), JSON.stringify(during))
  check(
    '组合中 `)` 与 `阿` 之间已有 1/8em 符号空隙(与上屏后一致)',
    during.gap > 1.5,
    `gap=${during.gap}`
  )

  await cdp('Input.insertText', { text: '阿' })
  await sleep(500)
  const after = await measure('阿')
  console.log(`     [上屏后] ${JSON.stringify(after)}`)
  check(
    '上屏后 `阿` 的水平位置与组合中一致',
    during.left > 0 && after.left > 0 && Math.abs(after.left - during.left) < 0.5,
    `组合中 left=${during.left}, 上屏后 left=${after.left}`
  )

  console.log('\n【B】组合中继续改写预编辑文字(组合替换)同样不跳')
  // 删掉上屏的 `阿`,重新在 `)` 后起一轮组合
  await evalJs(`(() => {
    const v = ${view}
    const doc = v.state.doc
    for (let n = 1; n <= doc.lines; n++) {
      const line = doc.line(n)
      const i = line.text.indexOf('()阿')
      if (i >= 0) v.dispatch({ changes: { from: line.from + i + 2, to: line.from + i + 3 }, selection: { anchor: line.from + i + 2 } })
    }
    v.focus()
    return true
  })()`)
  await sleep(300)
  await cdp('Input.imeSetComposition', { text: 'a', selectionStart: 1, selectionEnd: 1 })
  await sleep(300)
  const latinDuring = await measure('a')
  console.log(`     [组合中 a] ${JSON.stringify(latinDuring)}`)
  await cdp('Input.imeSetComposition', { text: '阿', selectionStart: 1, selectionEnd: 1 })
  await sleep(300)
  const again = await measure('阿')
  console.log(`     [组合替换为 阿] ${JSON.stringify(again)}`)
  check('组合替换成汉字后 `)` 与 `阿` 的空隙立即到位', again.gap > 1.5, `gap=${again.gap}`)
  await cdp('Input.insertText', { text: '阿' })
  await sleep(500)
  const committed = await measure('阿')
  console.log(`     [上屏后] ${JSON.stringify(committed)}`)
  check(
    '组合替换后上屏位置仍与预编辑一致',
    again.left > 0 && committed.left > 0 && Math.abs(committed.left - again.left) < 0.5,
    `预编辑 left=${again.left}, 上屏后 left=${committed.left}`
  )

  console.log('\n【C】在两个符号之间起组合:两侧新补的空隙也在组合中生效')
  // 整篇换成干净的 `load_urdf()阶段完成`,光标放到 `(` 与 `)` 之间
  await evalJs(`(() => {
    const v = ${view}
    const text = '## 1、load_urdf()阶段\\n\\nload_urdf()阶段完成5件事情：\\n'
    const old = v.state.doc.toString()
    v.dispatch({ changes: { from: 0, to: old.length, insert: text } })
    return true
  })()`)
  await sleep(300)
  await evalJs(`(() => {
    const v = ${view}
    const doc = v.state.doc
    for (let n = 1; n <= doc.lines; n++) {
      const line = doc.line(n)
      if (line.number > 1 && line.text.includes('load_urdf()')) {
        const pos = line.from + line.text.indexOf('()') + 1
        v.dispatch({ selection: { anchor: pos } })
        v.focus()
        return pos
      }
    }
    return -1
  })()`)
  await sleep(300)
  await cdp('Input.imeSetComposition', { text: '阿', selectionStart: 1, selectionEnd: 1 })
  await sleep(300)
  const betweenDuring = await measure('阿')
  console.log(`     [括号之间·组合中] ${JSON.stringify(betweenDuring)}`)
  check(
    '括号之间组合时预编辑 `阿` 两侧都有 1/8em 空隙',
    betweenDuring.left > 0 && betweenDuring.gap > 1.5,
    `gap=${betweenDuring.gap}`
  )
  await cdp('Input.insertText', { text: '阿' })
  await sleep(500)
  const betweenAfter = await measure('阿')
  console.log(`     [括号之间·上屏后] ${JSON.stringify(betweenAfter)}`)
  check(
    '括号之间上屏后 `阿` 位置与预编辑一致',
    betweenAfter.left > 0 && Math.abs(betweenAfter.left - betweenDuring.left) < 0.5,
    `预编辑 left=${betweenDuring.left}, 上屏后 left=${betweenAfter.left}`
  )
  const parenGap = (await measure(')')).gap
  check('上屏后 `阿` 与 `)` 之间也保留空隙', parenGap > 1.5, `gap=${parenGap}`)

  console.log('\n【D】符号旁有隔离 widget 时,普通打字 / 退格仍正常')
  await evalJs(`(() => {
    const v = ${view}
    const text = 'load_urdf()阶段完成5件事情：\\n'
    const old = v.state.doc.toString()
    v.dispatch({
      changes: { from: 0, to: old.length, insert: text },
      selection: { anchor: text.indexOf('()') + 2 }
    })
    v.focus()
    return true
  })()`)
  await sleep(400)
  wc.sendInputEvent({ type: 'char', keyCode: 'x' })
  await sleep(250)
  const typed = await evalJs<string>(`${view}.state.doc.toString()`)
  check('光标在 `)` 后时普通字符仍能插入', typed.includes('()x阶段'), JSON.stringify(typed))
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
  await sleep(250)
  const back1 = await evalJs<string>(`${view}.state.doc.toString()`)
  check('退格删掉刚输入的字符', back1.includes('()阶段') && !back1.includes('()x'), JSON.stringify(back1))
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
  await sleep(250)
  const back2 = await evalJs<string>(`${view}.state.doc.toString()`)
  check('再退格能删掉符号 `)` 本身', back2.includes('load_urdf(阶段'), JSON.stringify(back2))

  wc.debugger.detach()
  console.log(`\n结果:${pass} 通过,${fail} 失败`)
  for (const w of BrowserWindow.getAllWindows()) w.destroy()
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error('[ime-gap-shift] 未捕获异常:', err)
  app.exit(1)
})
