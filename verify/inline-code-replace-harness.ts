/**
 * 渲染态行内代码被「反向拖选 + 输入法上屏」替换时的验证。
 *
 * 起因(用户报告,ros2/数据类型.md):光标停在 `JointState` 这一段里,用鼠标
 * 从后往前选中渲染出来的行内代码,再用中文输入法打「该」,结果整行变成
 * 「`该该消息同时包含…」—— 多出两个字之间的重复,还留下一个未闭合的反引号。
 *
 * 根因有两层:
 *   1. 选区端点落在隐藏的反引号之后。浏览器在组合中途丢了 compositionend,
 *      又把已经进文档的预编辑文字当作一次普通 insertText 再插一遍(「该该」);
 *   2. 指针拖选渲染态代码时,起点在不可见的开场反引号之后 —— 替换后那个反引号
 *      留在正文里。
 *
 * 对应修复(见 editor/wysiwyg/build.ts):
 *   - dropBrokenCompositionCommit:拦掉「组合已断、内容完全重复」的假提交;
 *   - snapInlineCodeBoundary:指针选区端点在代码内容边界时,把定界反引号一起选中。
 *
 * 覆盖:
 *   A 用户手势(鼠标从右往左拖过渲染态单词)→ 单个「该」替换整段行内代码;
 *   B 程序化反向指针选区(单词 + 收尾反引号 + 空格)→ 单个「该」,无重复;
 *   C 键盘式选区(源码可见)→ 无重复提交(用户没选开场反引号,它按源码保留);
 *   D 对照组:同一行连续两次独立上屏 → 合法地得到两个「该」,修复不能吞掉。
 *
 * 跑法(在仓库根目录,无头,不弹窗口):
 *   xvfb-run -a node verify/run.mjs inline-code-replace
 */

import { app, dialog, protocol } from 'electron'
import { APP_VERSION } from './appVersion'
import { mkdir, rm, writeFile } from 'node:fs/promises'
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

const LINE = '`JointState` 消息同时包含关节空间的位姿、速度、力。消息定义如下：'
const DOC = `## 1、JointState\n\n${LINE}\n`
const PREFIX = '## 1、JointState\n\n'
const REST = ' 消息同时包含关节空间的位姿、速度、力。消息定义如下：'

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
  wc.debugger.attach('1.3')

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const docText = (): Promise<string> =>
    evalJs<string>(`document.querySelector('.cm-content').cmTile.root.view.state.doc.toString()`)

  async function focusEditor(): Promise<void> {
    if (!win.isVisible()) win.show()
    if (!win.isFocused()) win.focus()
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(80)
  }

  async function resetDoc(): Promise<void> {
    await focusEditor()
    await evalJs(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        v.dispatch({
          changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(DOC)} },
          selection: { anchor: 0 }
        })
        return true
      })()`)
    await sleep(350)
  }

  /** 按源码偏移设置反向选区(anchor 在右、head 在左) */
  async function selectBackwards(from: number, to: number, userEvent: string): Promise<void> {
    await focusEditor()
    await evalJs(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const base = v.state.doc.toString().indexOf(${JSON.stringify(LINE)})
        v.dispatch({
          selection: { anchor: base + ${to}, head: base + ${from} },
          userEvent: ${JSON.stringify(userEvent)}
        })
        return true
      })()`)
    await sleep(300)
  }

  /** 中文输入法上屏:先组合态预编辑,再提交 */
  async function imeType(text: string): Promise<void> {
    await focusEditor()
    await wc.debugger.sendCommand('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length
    })
    await sleep(250)
    await wc.debugger.sendCommand('Input.insertText', { text })
    await sleep(400)
  }

  /** 鼠标从右往左拖过渲染出来的 JointState(用户的实际手势) */
  async function dragBackwardsOverWord(): Promise<void> {
    await focusEditor()
    const rect = await evalJs<{ left: number; right: number; top: number; bottom: number } | null>(`
      (() => {
        const line = [...document.querySelectorAll('.cm-line')].find(l => l.textContent.includes('消息同时包含'))
        if (!line) return null
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
        let node = null
        while (walker.nextNode()) {
          if ((walker.currentNode.textContent || '').includes('JointState')) {
            node = walker.currentNode
            break
          }
        }
        if (!node) return null
        const idx = node.textContent.indexOf('JointState')
        const r = document.createRange()
        r.setStart(node, idx)
        r.setEnd(node, idx + 'JointState'.length)
        const b = r.getBoundingClientRect()
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }
      })()`)
    if (!rect) return
    const y = Math.round((rect.top + rect.bottom) / 2)
    const mouse = async (type: string, x: number, buttons: number): Promise<void> => {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type,
        x: Math.round(x),
        y,
        button: 'left',
        buttons,
        clickCount: 1
      })
    }
    await mouse('mousePressed', rect.right - 1, 1)
    await sleep(60)
    for (let i = 1; i <= 6; i++) {
      await mouse('mouseMoved', rect.right - ((rect.right - rect.left) * i) / 6, 1)
      await sleep(40)
    }
    await mouse('mouseReleased', rect.left + 1, 0)
    await sleep(400)
  }

  const lineOf = (doc: string): string =>
    doc.split('\n').find(line => line.includes('同时包含')) ?? '(整行消失)'

  // ---------------------------------------------------------------- A
  console.log('\n【A】鼠标反向拖过渲染态 `JointState`,输入法打「该」')
  await resetDoc()
  await dragBackwardsOverWord()
  await imeType('该')
  {
    const line = lineOf(await docText())
    check('没有重复的「该该」', !line.includes('该该'), line)
    check('没有残留反引号', !line.includes('`'), line)
    check('整段行内代码被单个「该」替换', line === `该${REST}`, JSON.stringify(line))
  }

  // ---------------------------------------------------------------- B
  console.log('\n【B】反向指针选区(单词 + 收尾反引号 + 空格)→ 无重复')
  await resetDoc()
  await selectBackwards(1, 13, 'select.pointer')
  await imeType('该')
  {
    const line = lineOf(await docText())
    check('没有重复的「该该」', !line.includes('该该'), line)
    check('选区被单个「该」替换', line === `该消息同时包含关节空间的位姿、速度、力。消息定义如下：`, JSON.stringify(line))
  }

  // ---------------------------------------------------------------- C
  console.log('\n【C】键盘式选区(源码态,未选开场反引号)→ 仍只有一个「该」')
  await resetDoc()
  await selectBackwards(1, 13, 'select')
  await imeType('该')
  {
    const line = lineOf(await docText())
    check('没有重复的「该该」', !line.includes('该该'), line)
    check('用户没选的开场反引号按源码保留', line === '`该消息同时包含关节空间的位姿、速度、力。消息定义如下：', JSON.stringify(line))
  }

  // ---------------------------------------------------------------- D
  console.log('\n【D】对照组:连续两次独立上屏(合法地得到两个「该」)')
  await resetDoc()
  await dragBackwardsOverWord()
  await imeType('该')
  await sleep(500)
  await imeType('该')
  {
    const line = lineOf(await docText())
    check('第二次上屏没有被吞掉', line === `该该${REST}`, JSON.stringify(line))
  }

  wc.send(IPC.MenuCommand, 'file:save')
  await sleep(700)

  console.log(`\n结果:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
