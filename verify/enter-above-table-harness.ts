/**
 * 表格上方段落行尾回车:光标要落到新段落的正确行上。
 *
 * 用户报告:
 *   1. 输入「阿」→ 回车;
 *   2. 点行首「+」创建表格(表格落在新段落的空行位置);
 *   3. 光标回到第一行「阿」末尾按回车,再输入 `-` ——
 *      第一行变成 Setext 标题,整行往下移动。
 *
 * 根因:`enterAboveTable` 为了避开表格 autoFocus 自己插空行,但光标偏移只跨过
 * 第一条换行,落在紧贴「阿」的空行上。接着输入 `-` 时源码是 `阿\⏎-`,被解析成
 * SetextHeading2(上一行成了二级标题)。
 *
 * 期望:光标落在**两条换行之后**的新段落行上,源码里 `阿` 与新段落之间隔着
 * 一条空行;输入 `-` 只是新段落里的普通字符,`阿` 的字体/行高不变。
 *
 * 跑法(在仓库根目录,无头,不弹窗口):
 *   xvfb-run -a node verify/run.mjs enter-above-table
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

const BLANK = '|       |       |       |'
const SEP = '| :---: | :---: | :---: |'
/** 与 advanced-edit 插件在「阿→回车→＋插表」之后留下的文档一致 */
const DOC = `阿\n\n${BLANK}\n${SEP}\n${BLANK}\n${BLANK}\n\n`

interface LineInfo {
  text: string
  cls: string
  top: number
  height: number
}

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
      autoSaveMode: 'off',
      // 用户设置里正文→表格(list→table 更小)的段间距不同,是表格跳动的触发条件
      editorFontSize: 15,
      pairGaps: { 'body-table': 1.5, 'list-table': 1 }
    }),
    'utf8'
  )

  registerIpc()
  registerImarkProtocol()
  await loadSettings()
  await initExtensions({ appVersion: APP_VERSION })
  buildAppMenu()
  const win = createMainWindow(await loadSettings())
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1400)
  win.show(); win.focus()

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const snap = (): Promise<{ doc: string; head: number; lineNo: number; lineText: string; lines: LineInfo[] }> =>
    evalJs(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const s = v.state.selection.main
        const line = v.state.doc.lineAt(s.head)
        return {
          doc: v.state.doc.toString(),
          head: s.head,
          lineNo: line.number,
          lineText: line.text,
          lines: [...v.contentDOM.querySelectorAll('.cm-line')].map(el => {
            const r = el.getBoundingClientRect()
            return { text: el.textContent ?? '', cls: el.className, top: Math.round(r.top), height: Math.round(r.height) }
          })
        }
      })()`)

  async function setCaretToFirstLineEnd(): Promise<void> {
    await evalJs(`(() => {
      const v = document.querySelector('.cm-content').cmTile.root.view
      v.dispatch({ selection: { anchor: v.state.doc.line(1).to } })
      v.focus()
      return true
    })()`)
    await sleep(300)
  }
  async function key(keyCode: string): Promise<void> {
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await sleep(450)
  }

  const before = await snap()
  const beforeALine = before.lines.find(l => l.text.startsWith('阿'))
  const tableTop = (s: { lines: LineInfo[] }): number | undefined =>
    s.lines.find(l => /cm-md-table-host/.test(l.cls))?.top
  const beforeTableTop = tableTop(before)
  let afterEnterTableTop: number | undefined
  check('起始文档是「阿 + 表格」', before.doc.startsWith('阿\n\n') && before.doc.includes(BLANK), JSON.stringify(before.doc.slice(0, 20)))

  console.log('\n【A】第一行「阿」末尾回车:光标落到新段落行,不与阿贴在一起')
  await setCaretToFirstLineEnd()
  await key('Return')
  {
    const s = await snap()
    check('光标所在行是空行', s.lineText === '', JSON.stringify({ lineNo: s.lineNo, text: s.lineText }))
    check(
      '光标前面隔着两条换行(阿与新段落之间有空行)',
      s.head >= 2 && s.doc.slice(s.head - 2, s.head) === '\n\n',
      JSON.stringify(s.doc.slice(Math.max(0, s.head - 4), s.head + 2))
    )
    check('表格仍在文档里', s.doc.includes(BLANK), JSON.stringify(s.doc.slice(-30)))
    afterEnterTableTop = tableTop(s)
    check(
      '插入新段落时表格没有往上跑',
      beforeTableTop !== undefined && afterEnterTableTop !== undefined && afterEnterTableTop >= beforeTableTop,
      `${beforeTableTop} → ${afterEnterTableTop}`
    )
  }

  console.log('\n【B】输入 -:是新段落里的普通字符,不是 Setext 标题')
  wc.sendInputEvent({ type: 'char', keyCode: '-' })
  await sleep(500)
  {
    const s = await snap()
    check('源码:阿 与 - 之间有一条空行', s.doc.startsWith('阿\n\n-'), JSON.stringify(s.doc.slice(0, 8)))
    const aLine = s.lines.find(l => l.text.startsWith('阿'))
    check('「阿」没有被渲染成标题', !!aLine && !/cm-md-h[1-6]/.test(aLine.cls), aLine?.cls ?? 'none')
    check('「阿」的行高没有变大', !!aLine && aLine.height === beforeALine?.height, `${aLine?.height} vs ${beforeALine?.height}`)
    check('表格仍在 - 下方', s.doc.includes(BLANK), JSON.stringify(s.doc.slice(0, 20)))
    const typedTableTop = tableTop(s)
    check(
      '输入 - 时表格位置不跳动',
      afterEnterTableTop !== undefined && typedTableTop === afterEnterTableTop,
      `${afterEnterTableTop} → ${typedTableTop}`
    )
  }

  console.log(`\n结果:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
