/**
 * 回归:引用里按回车造出来的空行,光标移走后不能消失。
 *
 * 引用 / 列表的续写和退出由 CodeMirror 的 markdown keymap 处理,不经过
 * commands.ts 的 paragraphBreak 标注。退出引用时 keymap 会把光标留在一条
 * 新空行上;旧实现不把这条空行记进 emptyParagraphsField,光标一移开,
 * collapseBlankRuns 就把它收紧成零高的结构空行 —— 用户按完回车看到的空行
 * 「消失了」。
 *
 *   A 引用行尾连按回车(直到退出引用):点下一段前后,引用与下一段之间的
 *     可见空行数量、位置都不变;
 *   B 只按两次回车(引用内空行):点下一段前后同样不变;
 *   C 两种情况源码都不被改动。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs quote-exit-empty-line
 */

import { app, BrowserWindow, protocol } from 'electron'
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

const proto = BrowserWindow.prototype as unknown as Record<string, () => void>
proto.show = () => {}
proto.maximize = () => {}
proto.unmaximize = () => {}

let pass = 0
let fail = 0

function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass += 1
    console.log(`  ✓ ${label}`)
  } else {
    fail += 1
    console.log(`  ✗ ${label}  —— ${detail}`)
  }
}

/** 引用和下一段之间的可见行(高度 > 0),按文档顺序 */
interface Row {
  text: string
  cls: string
  top: number
  height: number
}

const NOTE = [
  '1）损失函数。',
  '',
  '$$',
  'L_{t-1} = x + C',
  '$$',
  '',
  '> 闭式解推导过程见附录的"5、推导$L_{t-1}$"。',
  '',
  '',
  '',
  '',
  '',
  '',
  '',
  '2）重参数化损失函数：',
  '',
  '$$',
  'L_{t-1} = x',
  '$$',
  ''
].join('\n')

async function main(): Promise<void> {
  await app.whenReady()
  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  const note = join(vault, '空行.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, NOTE, 'utf8')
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
        editorFontSize: 15,
        editorFontSizeVersion: 2,
        lineSpace: 1,
        quoteLineSpace: 1,
        listLineSpace: 1,
        pairGaps: { 'body-body': 1, 'body-math': 1, 'math-body': 1.9, 'body-quote': 1.6, 'quote-body': 1 }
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
  const win = createMainWindow(settings)
  win.setContentSize(1200, 800)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1600)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const view = `document.querySelector('.cm-content').cmTile.root.view`

  const reload = async (): Promise<void> => {
    await writeFile(note, NOTE, 'utf8')
    await wc.reload()
    await new Promise<void>(r => wc.once('did-finish-load', () => r()))
    await sleep(1500)
  }

  const findDocPos = (prefix: string, atEnd = false): Promise<number> =>
    evalJs<number>(`
      (() => {
        const v = ${view}, doc = v.state.doc
        for (let n = 1; n <= doc.lines; n++) {
          const line = doc.line(n)
          if (line.text.startsWith(${JSON.stringify(prefix)})) return ${atEnd ? 'line.to' : 'line.from'}
        }
        return -1
      })()`)

  const setSel = async (pos: number): Promise<void> => {
    await evalJs(`(() => { const v = ${view}; v.dispatch({ selection: { anchor: ${pos} } }); v.focus(); return true })()`)
    await sleep(350)
  }

  const pressEnter = async (times: number): Promise<void> => {
    for (let i = 0; i < times; i++) {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      await sleep(220)
    }
    await sleep(350)
  }

  const clickLine = async (prefix: string): Promise<void> => {
    const pos = await findDocPos(prefix)
    const point = await evalJs<{ x: number; y: number }>(`
      (() => {
        const v = ${view}
        const c = v.coordsAtPos(${pos})
        return { x: Math.round(c.left + 2), y: Math.round((c.top + c.bottom) / 2) }
      })()`)
    wc.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    await sleep(500)
  }

  /** 引用行和「2）重参数化…」之间的所有可见行 + 当前源码 */
  const snapshot = (): Promise<{ doc: string; rows: Row[] }> =>
    evalJs(`
      (() => {
        const v = ${view}
        const lines = [...v.contentDOM.querySelectorAll('.cm-line')]
        const quote = lines.findIndex(el => (el.textContent || '').includes('闭式解推导过程'))
        const next = lines.findIndex(el => (el.textContent || '').startsWith('2）重参数化'))
        const rows = []
        if (quote >= 0 && next > quote) {
          for (let i = quote + 1; i < next; i++) {
            const el = lines[i]
            const r = el.getBoundingClientRect()
            if (r.height <= 0) continue
            rows.push({
              text: (el.textContent || '').slice(0, 12),
              cls: el.className,
              top: Math.round(r.top * 100) / 100,
              height: Math.round(r.height * 100) / 100
            })
          }
        }
        return { doc: v.state.doc.toString(), rows }
      })()`)

  const sameRows = (a: Row[], b: Row[]): boolean =>
    a.length === b.length &&
    a.every((row, i) => row.top === b[i].top && row.height === b[i].height && row.text === b[i].text)

  const run = async (label: string, enters: number): Promise<void> => {
    console.log(`\n【${label}】引用行尾连按 ${enters} 次回车`)
    await reload()
    const quoteEnd = await findDocPos('> 闭式解', true)
    await setSel(quoteEnd)
    await pressEnter(enters)
    const before = await snapshot()
    console.log(`     [光标离开前] ${JSON.stringify(before.rows)}`)
    check(`${label} 光标所在处确实出现空行`, before.rows.length > 0, JSON.stringify(before.rows))
    await clickLine('2）重参数化')
    const after = await snapshot()
    console.log(`     [点下一段后] ${JSON.stringify(after.rows)}`)
    check(`${label} 源码没有被改动`, after.doc === before.doc)
    check(
      `${label} 可见空行数量 / 位置不变`,
      sameRows(before.rows, after.rows),
      JSON.stringify({ before: before.rows, after: after.rows })
    )
  }

  await run('A', 3)
  await run('B', 2)

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
