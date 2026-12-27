/**
 * 验收:双击英文只选中英文单词本身。
 *
 * 之前 CodeMirror 默认按 \p{Alphabetic} 给字符分类,中英混排且没有空格时会
 * 把整段中文和英文一起选中;行内代码里的单词还会把藏起来的反引号一起选上。
 *
 * 跑法(先 `npx electron-vite build`):
 *   IMARK_VERIFY_HIDDEN=1 node verify/run.mjs dblclick-word
 */

import { app, dialog, protocol } from 'electron'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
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
    console.log(`  ✗ ${label}${detail ? ` —— ${detail}` : ''}`)
  }
}

const LINES = [
  'ControllerInterfaceBase和LifecycleNode都继承LifecycleNodeInterface。 其中:',
  'LifecycleNode 前面有空格。',
  '`LifecycleNodeInterface`。',
  '`ControllerInterfaceBase和LifecycleNode都继承LifecycleNodeInterface。`'
]
const TEXT = LINES.join('\n\n') + '\n'

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    app.exit(2)
    return
  }
  await app.whenReady()
  ;(dialog as unknown as { showMessageBoxSync: unknown }).showMessageBoxSync = () => 1
  ;(dialog as unknown as { showMessageBox: unknown }).showMessageBox = async () => ({ response: 1 })

  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  const note = join(vault, '笔记.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, TEXT, 'utf8')
  await writeFile(
    join(ud, 'settings.json'),
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: note,
        marketUrl: '',
        autoSave: false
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
  await sleep(1500)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const hasView = (): Promise<boolean> =>
    evalJs<boolean>("!!document.querySelector('.cm-content')?.cmTile?.root?.view")
  for (let i = 0; i < 120 && !(await hasView()); i++) await sleep(80)
  check('编辑器已加载', await hasView())

  async function dblclickOn(
    docLine: number,
    needle: string,
    occurrence = 0
  ): Promise<{ from: number; to: number; selected: string } | null> {
    const coords = await evalJs<{ left: number; right: number; top: number; bottom: number } | null>(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const line = v.state.doc.line(${docLine})
        let idx = -1
        for (let i = 0; i <= ${occurrence}; i++) {
          const next = line.text.indexOf(${JSON.stringify(needle)}, idx + 1)
          if (next < 0) return null
          idx = next
        }
        const mid = line.from + idx + Math.floor(${JSON.stringify(needle)}.length / 2)
        const c = v.coordsAtPos(mid)
        return c ? { left: c.left, right: c.right, top: c.top, bottom: c.bottom } : null
      })()`)
    if (!coords) return null
    const x = Math.round((coords.left + coords.right) / 2)
    const y = Math.round((coords.top + coords.bottom) / 2)
    // 先清掉上一轮选区，复现真实单击 + 双击
    await evalJs(
      "document.querySelector('.cm-content').cmTile.root.view.dispatch({ selection: { anchor: 0 } })"
    )
    await sleep(40)
    wc.sendInputEvent({ type: 'mouseMove', x, y })
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    await sleep(50)
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 2 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 2 })
    await sleep(160)
    return evalJs<{ from: number; to: number; selected: string }>(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const sel = v.state.selection.main
        return { from: sel.from, to: sel.to, selected: v.state.doc.sliceString(sel.from, sel.to) }
      })()`)
  }

  console.log('\n【1】中英混排没有空格')
  const noSpaceEnglish = await dblclickOn(1, 'LifecycleNode')
  check(
    '双击英文只选中该英文单词，不连带前面的中文',
    noSpaceEnglish?.selected === 'LifecycleNode',
    JSON.stringify(noSpaceEnglish)
  )
  const lineStartEnglish = await dblclickOn(1, 'ControllerInterfaceBase')
  check(
    '双击行首后的英文只选中该单词，不连带后面的中文「和」',
    lineStartEnglish?.selected === 'ControllerInterfaceBase',
    JSON.stringify(lineStartEnglish)
  )
  const lastEnglish = await dblclickOn(1, 'LifecycleNodeInterface')
  check(
    '双击句末长英文单词只选中单词本身',
    lastEnglish?.selected === 'LifecycleNodeInterface',
    JSON.stringify(lastEnglish)
  )
  const chinese = await dblclickOn(1, '都继承')
  check(
    '双击中文只选中连续中文，不连带英文',
    chinese?.selected === '都继承',
    JSON.stringify(chinese)
  )

  console.log('\n【2】空格分隔的普通正文')
  const spaced = await dblclickOn(3, 'LifecycleNode')
  check('双击空格旁的英文仍只选中单词', spaced?.selected === 'LifecycleNode', JSON.stringify(spaced))

  console.log('\n【3】行内代码')
  const inlineCode = await dblclickOn(5, 'LifecycleNodeInterface')
  check(
    '双击行内代码里的单词不选中两侧反引号',
    inlineCode?.selected === 'LifecycleNodeInterface',
    JSON.stringify(inlineCode)
  )
  const inlineCodeMixed = await dblclickOn(7, 'LifecycleNode')
  check(
    '行内代码里的中英混排也只选中英文单词',
    inlineCodeMixed?.selected === 'LifecycleNode',
    JSON.stringify(inlineCodeMixed)
  )

  console.log(`\n${pass} 通过 / ${fail} 失败`)
  app.exit(fail > 0 ? 1 : 0)
}

void main().catch(err => {
  console.error(err)
  app.exit(1)
})
