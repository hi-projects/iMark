/**
 * 验收:代码块右上角的删除按钮。
 *
 * 点击后删除整块源码(围栏 / 缩进块),文档其余内容保留,可一次撤销恢复;
 * 删除按钮与复制按钮并排放在代码块首行右上角。
 *
 * 跑法(先 `npx electron-vite build`):
 *   IMARK_VERIFY_HIDDEN=1 node verify/run.mjs code-block-delete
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

const DOC = [
  '# 删代码块',
  '',
  '```ts',
  'const a = 1',
  '```',
  '',
  '中间段落',
  '',
  '    indented line',
  '    second',
  '',
  '末尾',
  ''
].join('\n')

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
  const note = join(vault, '代码块.md')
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
  win.setContentSize(900, 800)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1500)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const hasButtons = (): Promise<boolean> =>
    evalJs<boolean>("document.querySelectorAll('.cm-md-code-delete').length >= 2")
  for (let i = 0; i < 120 && !(await hasButtons()); i++) await sleep(80)
  check('编辑器加载出两个代码块的删除按钮', await hasButtons())

  const docText = (): Promise<string> =>
    evalJs<string>("document.querySelector('.cm-content').cmTile.root.view.state.doc.toString()")

  console.log('\n【1】按钮位置')
  const geometry = await evalJs<{
    count: number
    sameLine: boolean
    copyRightGap: number
    deleteLeftOfCopy: boolean
    gap: number
    topGap: number
  }>(`(() => {
    const copy = document.querySelector('.cm-md-code-copy')
    const del = document.querySelector('.cm-md-code-delete')
    const line = del?.closest('.cm-line')
    if (!copy || !del || !line) return { count: 0, sameLine: false, copyRightGap: -1, deleteLeftOfCopy: false, gap: -1, topGap: -1 }
    const lr = line.getBoundingClientRect()
    const cr = copy.getBoundingClientRect()
    const dr = del.getBoundingClientRect()
    return {
      count: document.querySelectorAll('.cm-md-code-delete').length,
      sameLine: copy.closest('.cm-line') === line,
      copyRightGap: Math.round(lr.right - cr.right),
      deleteLeftOfCopy: dr.right <= cr.left + 0.5,
      gap: Math.round(cr.left - dr.right),
      topGap: Math.round(Math.min(cr.top, dr.top) - lr.top)
    }
  })()`)
  check('每个代码块都有删除按钮', geometry.count === 2, JSON.stringify(geometry))
  check(
    '删除按钮与复制按钮并排贴在代码行右上角',
    geometry.sameLine &&
      geometry.deleteLeftOfCopy &&
      geometry.copyRightGap >= 0 &&
      geometry.copyRightGap <= 16 &&
      geometry.topGap >= 0 &&
      geometry.topGap <= 12 &&
      geometry.gap >= 2 &&
      geometry.gap <= 10,
    JSON.stringify(geometry)
  )

  async function clickDelete(index: number): Promise<boolean> {
    const spot = await evalJs<{ x: number; y: number } | null>(`(() => {
      const btn = document.querySelectorAll('.cm-md-code-delete')[${index}]
      if (!btn) return null
      const r = btn.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    if (!spot) return false
    wc.sendInputEvent({ type: 'mouseMove', x: spot.x, y: spot.y })
    wc.sendInputEvent({ type: 'mouseDown', x: spot.x, y: spot.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: spot.x, y: spot.y, button: 'left', clickCount: 1 })
    await sleep(350)
    return true
  }

  console.log('\n【2】删除围栏代码块')
  const original = await docText()
  check('点击第一个代码块的删除按钮', await clickDelete(0))
  const afterFenced = await docText()
  check(
    '围栏代码块整块从文档中删除',
    !afterFenced.includes('const a = 1') && !afterFenced.includes('```'),
    JSON.stringify(afterFenced)
  )
  check(
    '文档其余内容保留,段落间仍只隔一条空行',
    afterFenced === '# 删代码块\n\n中间段落\n\n    indented line\n    second\n\n末尾\n',
    JSON.stringify(afterFenced)
  )
  check(
    '剩下的代码块仍有删除按钮',
    (await evalJs<number>("document.querySelectorAll('.cm-md-code-delete').length")) === 1
  )

  console.log('\n【3】撤销恢复')
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Z', modifiers: ['control'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Z', modifiers: ['control'] })
  await sleep(400)
  check('一次撤销恢复被删代码块', (await docText()) === original, JSON.stringify(await docText()))

  console.log('\n【4】删除缩进代码块')
  const buttonsAfterUndo = await evalJs<number>("document.querySelectorAll('.cm-md-code-delete').length")
  check('撤销后两个代码块的按钮都回来', buttonsAfterUndo === 2, String(buttonsAfterUndo))
  check('点击第二个(缩进)代码块的删除按钮', await clickDelete(1))
  const afterIndented = await docText()
  check(
    '缩进代码块整块删除',
    !afterIndented.includes('indented line') && !afterIndented.includes('second'),
    JSON.stringify(afterIndented)
  )
  check(
    '围栏代码块与其余段落保持不变',
    afterIndented === '# 删代码块\n\n```ts\nconst a = 1\n```\n\n中间段落\n\n末尾\n',
    JSON.stringify(afterIndented)
  )

  console.log('\n【5】文末代码块')
  await writeFile(note, '# 末尾\n\n```js\nx = 1\n```\n', 'utf8')
  const reloaded = new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  wc.reload()
  await reloaded
  await sleep(1200)
  for (let i = 0; i < 80; i++) {
    if (await evalJs<boolean>("!!document.querySelector('.cm-md-code-delete')")) break
    await sleep(80)
  }
  check('文末代码块有删除按钮', await evalJs<boolean>("!!document.querySelector('.cm-md-code-delete')"))
  check('点击文末代码块删除按钮', await clickDelete(0))
  const afterEnd = await docText()
  check('文末代码块删除后不留下多余空行', afterEnd === '# 末尾\n', JSON.stringify(afterEnd))

  console.log(`\n${pass} 通过 / ${fail} 失败`)
  app.exit(fail > 0 ? 1 : 0)
}

void main().catch(err => {
  console.error(err)
  app.exit(1)
})
