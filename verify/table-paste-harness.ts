/**
 * 正文粘贴的表格误判验证。
 *
 * 起因:用户把家目录下 `quick-start.md` 全选 Ctrl+C,贴进另一份笔记,整篇
 * 变成了一张三列表 —— 源文件里有几十行是当年从 Excel 贴进来的 TSV,但其余
 * 全是正文。旧逻辑只要剪贴板文本里**出现一个 tab** 就当表格,于是 169 行
 * 每一行都成了表格的一行。
 *
 * 钉住的事:
 *   A 正文夹杂少量 tab 行(真实 quick-start.md 的形状)→ 原样粘贴,不转表;
 *   B 真正的多行多列 TSV(Excel)→ 仍然转成 Markdown 表格;
 *   C 单行多列 TSV → 仍然转成 Markdown 表格(复制一行表格数据);
 *   D 多行纯正文 → 原样粘贴;
 *   E 整段 tab 缩进的代码(每行一个前导 tab)→ 原样粘贴,不转表。
 *
 * 跑法(在仓库根目录,无头,不弹窗口):
 *   xvfb-run -a node verify/run.mjs table-paste
 */

import { app, dialog, protocol } from 'electron'
import { APP_VERSION } from './appVersion'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC } from '../src/shared/ipc-channels'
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

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    console.error('拒绝运行:必须带 --user-data-dir(用 `node verify/run.mjs <名字>` 跑会自动带上)')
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
  await writeFile(note, '\n# 起始\n\n正文\n', 'utf8')
  await writeFile(
    join(ud, 'settings.json'),
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: note,
        marketUrl: '',
        autoSaveMode: 'off'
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
  buildAppMenu()
  const win = createMainWindow(settings)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1400)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const docText = (): Promise<string> =>
    evalJs<string>(
      `document.querySelector('.cm-content').cmTile.root.view.state.doc.toString()`
    )

  async function focusEditor(): Promise<void> {
    if (!win.isVisible()) win.show()
    if (!win.isFocused()) win.focus()
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(80)
  }

  /** 清空文档并把光标放回开头,每个用例从同一状态出发 */
  async function resetDoc(): Promise<void> {
    await focusEditor()
    await evalJs(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        v.dispatch({
          changes: { from: 0, to: v.state.doc.length, insert: '' },
          selection: { anchor: 0 }
        })
        return true
      })()`)
    await sleep(150)
  }

  /** 在页面里合成一次纯文本粘贴(同 image-paste harness 的做法) */
  function pasteScript(text: string): string {
    return `(() => {
      const dt = new DataTransfer()
      dt.setData('text/plain', ${JSON.stringify(text)})
      let ev = null
      try {
        ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
        if (!ev.clipboardData) ev = null
      } catch { ev = null }
      if (!ev) {
        ev = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(ev, 'clipboardData', { value: dt })
      }
      const target = document.querySelector('.cm-content')
      if (!target) return false
      target.dispatchEvent(ev)
      return ev.defaultPrevented
    })()`
  }

  async function pasteText(text: string): Promise<boolean> {
    await focusEditor()
    const prevented = await evalJs<boolean>(pasteScript(text))
    await sleep(250)
    return prevented
  }

  const TABLE_DELIMITER = '| --- |'
  const isMarkdownTable = (doc: string): boolean => doc.includes(TABLE_DELIMITER)

  // ---------------------------------------------------------------- A
  console.log('\n【A】正文夹杂少量 tab 行 → 原样粘贴,不转表格')
  const mixed = [
    '# 标题',
    '正文段落,没有制表符。',
    '操作\t对当前舞台的影响',
    'File → Import → URDF\t替换当前舞台',
    '再来一段正文。'
  ].join('\n')
  await resetDoc()
  await pasteText(mixed)
  {
    const doc = await docText()
    check('粘贴后不是表格', !isMarkdownTable(doc), doc.split('\n').slice(0, 3).join(' ⏎ '))
    check('内容逐字一致', doc === mixed, `实际 ${JSON.stringify(doc.slice(0, 80))}`)
  }

  // ---------------------------------------------------------------- A2
  // 用户报的真实文件:整篇笔记里混着几十行 Excel TSV
  const realPath = join(homedir(), 'quick-start.md')
  if (existsSync(realPath)) {
    console.log('\n【A2】家目录 quick-start.md 全文 → 原样粘贴')
    const real = await readFile(realPath, 'utf8')
    await resetDoc()
    await pasteText(real)
    const doc = await docText()
    check('全部 169 行仍在(没有被合成一行)', doc.split('\n').length === real.split('\n').length, `${doc.split('\n').length} 行`)
    check('没有被铺成表格', !isMarkdownTable(doc))
    check('内容逐字一致', doc === real)
  }

  // ---------------------------------------------------------------- B
  console.log('\n【B】真正的多行多列 TSV → Markdown 表格')
  await resetDoc()
  await pasteText('名字\t年龄\n张三\t30\n李四\t28')
  {
    const doc = await docText().catch(() => '')
    check('生成了表格分隔行', isMarkdownTable(doc), doc)
    check('表头/表体保留', doc.includes('| 名字 | 年龄 |') && doc.includes('| 张三 | 30 |'), doc)
  }

  // ---------------------------------------------------------------- C
  console.log('\n【C】单行多列 TSV → Markdown 表格(复制一行表格数据)')
  await resetDoc()
  await pasteText('甲\t乙')
  {
    const doc = await docText().catch(() => '')
    check('生成了表头与分隔行', doc.includes('| 甲 | 乙 |') && isMarkdownTable(doc), doc)
  }

  // ---------------------------------------------------------------- D
  console.log('\n【D】多行纯正文 → 原样粘贴')
  const prose = '第一段\n第二段\n第三段'
  await resetDoc()
  await pasteText(prose)
  {
    const doc = await docText()
    check('不是表格', !isMarkdownTable(doc))
    check('内容逐字一致', doc === prose, JSON.stringify(doc))
  }

  // ---------------------------------------------------------------- E
  console.log('\n【E】整段 tab 缩进的代码 → 原样粘贴,不转表格')
  const indented = '\tif (a) {\n\t\treturn b\n\t}'
  await resetDoc()
  await pasteText(indented)
  {
    const doc = await docText()
    check('不是表格', !isMarkdownTable(doc))
    check('内容逐字一致', doc === indented, JSON.stringify(doc))
  }

  // 保存一次,确认落盘的就是编辑器里的文本(顺手覆盖「粘贴后未保存」路径)
  wc.send(IPC.MenuCommand, 'file:save')
  await sleep(700)

  console.log(`\n结果:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
