/**
 * 复现:列表最后是一个空项(`- `),它下面已经有一条空行,再往下是正文。
 * 光标停在空项行尾按回车(退出列表),结果列表和正文之间变成两条空行
 * (图一 → 图二)。
 *
 * 期望:退出列表后列表与下面的正文之间只隔一条空行,光标落在这条空行上
 * (或新段落行首),不出现「按一次回车多一行」。
 *
 * 跑法:xvfb-run -a node verify/run.mjs list-exit-enter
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
  if (ok) { pass += 1; console.log(`  ✓ ${label}`) }
  else { fail += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
}

const CASES: { name: string; doc: string; expect: string }[] = [
  {
    name: '空项 + 已有空行 + 正文',
    doc: '- 一\n- 二\n- \n\n3、三\n',
    expect: '- 一\n- 二\n\n3、三\n'
  },
  {
    name: '空项 + 直接接正文',
    doc: '- 一\n- 二\n- \n3、三\n',
    expect: '- 一\n- 二\n\n3、三\n'
  },
  {
    name: '空项在文末',
    doc: '- 一\n- 二\n- \n',
    expect: '- 一\n- 二\n\n'
  }
]

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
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
  const note = join(vault, '测试.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, '', 'utf8')
  await writeFile(
    join(ud, 'settings.json'),
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: note,
        marketUrl: '',
        autoSave: false,
        lineWrapping: false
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
  win.setContentSize(1200, 900)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1400)
  if (!win.isVisible()) win.show()
  win.focus()

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  async function loadDoc(content: string): Promise<void> {
    await writeFile(note, content, 'utf8')
    const done = new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
    wc.reload()
    await done
    await sleep(1200)
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(60)
  }
  const key = async (keyCode: string): Promise<void> => {
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await sleep(450)
  }
  const snap = (): Promise<{ doc: string; line: number; text: string }> =>
    evalJs<{ doc: string; line: number; text: string }>(`
      (() => {
        const v = document.querySelector('.cm-content').cmTile.root.view
        const head = v.state.selection.main.head
        const line = v.state.doc.lineAt(head)
        return { doc: v.state.doc.toString(), line: line.number, text: line.text }
      })()`)

  for (const c of CASES) {
    await loadDoc(c.doc)
    // 光标放到空列表项行尾(`- ` 后面)
    await evalJs(`(() => {
      const v = document.querySelector('.cm-content').cmTile.root.view
      const doc = v.state.doc.toString()
      const at = doc.lastIndexOf('- \\n')
      const line = v.state.doc.lineAt(at)
      v.dispatch({ selection: { anchor: line.to } })
      v.focus()
      return true
    })()`)
    await sleep(200)
    const before = await snap()
    await key('Return')
    const after = await snap()
    console.log(`\n[${c.name}]`)
    console.log(`  前 doc=${JSON.stringify(before.doc)} caretLine=${before.line} text=${JSON.stringify(before.text)}`)
    console.log(`  后 doc=${JSON.stringify(after.doc)} caretLine=${after.line} text=${JSON.stringify(after.text)}`)
    check(
      `${c.name}:退出后只留一条空行`,
      after.doc === c.expect,
      JSON.stringify({ got: after.doc, want: c.expect })
    )
  }

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

void main()
