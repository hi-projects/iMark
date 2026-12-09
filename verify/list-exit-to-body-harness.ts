/**
 * 列表最后一项行尾连按两次回车退出列表后输入正文。
 *
 * 用户报告(srdf.md):
 *   光标在最后一条列表项末尾 → 回车、再回车(想退出列表) → 输入「阿」,
 *   结果「阿」被渲染成列表里的续行,而不是列表后面的正文段落。
 *
 * 根因:退出空列表项时,旧实现把光标放在列表与下方内容之间唯一那条分隔空行
 * 上。用户一输入,这条空行被写成正文,源码成了「列表项 + 单换行 + 正文」,
 * CommonMark 把它当成最后一项的懒续行 —— 渲染还在列表里。
 *
 * 期望:退出后列表与下方内容之间是一条**新的空段落行**(上下都有空行),
 * 光标在它上面;输入后的源码是 `列表项\n\n阿\n\n下方内容`,阿是独立正文段。
 *
 * 跑法(在仓库根目录,无头,不弹窗口):
 *   xvfb-run -a node verify/run.mjs list-exit-to-body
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

const ITEMS = [
  '- 相邻连杆：物理上通过关节连接的两个连杆，其几何模型在关节处可能存在轻微重叠；',
  '- 物理上不可能碰撞的连杆：运动范围内不可能碰撞的连杆，如底座和末端执行器；',
  '- 特定任务场景：例如夹爪抓住物体时，两者必然接触；'
]
const HEADING = '## 2、与 ROS2'
const DOC = `${ITEMS.join('\n')}\n${HEADING}\n`

interface LineInfo {
  text: string
  cls: string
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
      autoSaveMode: 'off'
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
          lines: [...v.contentDOM.querySelectorAll('.cm-line')].map(el => ({
            text: el.textContent ?? '',
            cls: el.className
          }))
        }
      })()`)

  const key = async (keyCode: string): Promise<void> => {
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await sleep(500)
  }

  // 光标放到最后一条列表项末尾
  await evalJs(`(() => {
    const v = document.querySelector('.cm-content').cmTile.root.view
    v.dispatch({ selection: { anchor: v.state.doc.line(3).to } })
    v.focus()
    return true
  })()`)
  await sleep(300)

  console.log('\n【A】最后一条列表项末尾连按两次回车,退出到正文')
  await key('Return') // 续一个空列表项
  await key('Return') // 在空列表项上回车 = 退出列表
  {
    const s = await snap()
    check('列表最后一项与下方标题之间留出空段落', s.doc === `${ITEMS.join('\n')}\n\n\n\n${HEADING}\n`, JSON.stringify(s.doc))
    check('光标停在新空段落行上', s.lineText === '' && s.lineNo === 5, JSON.stringify({ lineNo: s.lineNo, text: s.lineText }))
    check('光标上方有分隔空行(不直接贴着列表项)', s.head >= 2 && s.doc.slice(s.head - 2, s.head) === '\n\n', JSON.stringify(s.doc.slice(Math.max(0, s.head - 4), s.head + 2)))
  }

  console.log('\n【B】输入「阿」:落在独立正文段,不被并回列表')
  wc.sendInputEvent({ type: 'char', keyCode: '阿' })
  await sleep(600)
  {
    const s = await snap()
    check('源码:列表项 → 空行 → 阿 → 空行 → 标题', s.doc === `${ITEMS.join('\n')}\n\n阿\n\n${HEADING}\n`, JSON.stringify(s.doc))
    const aLine = s.lines.find(l => l.text.startsWith('阿'))
    check('「阿」这一行不是列表行', !!aLine && !/cm-md-list-line/.test(aLine.cls), aLine?.cls ?? 'none')
    check('列表仍只有原来的三项', s.lines.filter(l => /cm-md-list-line/.test(l.cls)).length === 3, JSON.stringify(s.lines.map(l => `${l.text}[${l.cls}]`)))
  }

  console.log(`\n结果:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
