/**
 * 敲第三个反引号时,围栏行不能发生位移。
 *
 * 复现:标题 / 正文 / 列表 / 引用 / 代码块等块之后,在新行输入 `` 再补一个
 * 反引号;第三个反引号让这一行从段落变成待定围栏,行盒的顶部裁切必须和
 * 变成围栏之前一致。
 *
 * 跑法:xvfb-run -a node verify/run.mjs fence-typing-jump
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

const REPO = join(__dirname, '..', '..')
let pass = 0, fail = 0
const check = (label: string, ok: boolean, detail = ''): void => {
  if (ok) { pass += 1; console.log(`  ✓ ${label}`) } else { fail += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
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
  await writeFile(note, '', 'utf8')
  await writeFile(join(ud, 'settings.json'), JSON.stringify({
    skipVaultPicker: true, vaultPath: vault, vaults: [vault], lastFile: note,
    marketUrl: '', autoSave: false, autoSaveMode: 'off', lineWrapping: false
  }, null, 2), 'utf8')

  registerIpc(); registerImarkProtocol()
  const settings = await loadSettings()
  const service = await initExtensions({ appVersion: APP_VERSION })
  await ensureBundledProvisioned(service)
  buildAppMenu()
  const win: BrowserWindow = createMainWindow(settings)
  win.setContentSize(900, 900)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1200)
  await service.startup()
  win.show(); win.focus()

  const evalJs = <T>(c: string): Promise<T> => wc.executeJavaScript(c, true) as Promise<T>

  const focus = async (): Promise<void> => {
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(80)
  }
  const key = async (keyCode: string, modifiers: string[] = []): Promise<void> => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers: modifiers as never })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers: modifiers as never })
    await sleep(120)
  }
  const loadDoc = async (content: string): Promise<void> => {
    await writeFile(note, content, 'utf8')
    const done = new Promise<void>(r => wc.once('did-finish-load', () => r()))
    wc.reload()
    await done
    await sleep(800)
    await focus()
  }

  const measure = (): Promise<{ text: string; top: number | null; cls: string } | null> =>
    evalJs(`
      (() => {
        const bt = String.fromCharCode(96)
        const lines = [...document.querySelectorAll('.cm-content .cm-line')]
        const line = [...lines].reverse().find(el => (el.textContent || '').includes(bt))
        if (!line) return null
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
        let node = null, n
        while ((n = walker.nextNode())) {
          if ((n.data || '').includes(bt)) { node = n; break }
        }
        if (!node) return { text: line.textContent, top: null, cls: line.className }
        const range = document.createRange()
        range.selectNodeContents(node)
        const r = range.getBoundingClientRect()
        return { text: line.textContent, top: Math.round(r.top * 100) / 100, cls: line.className }
      })()`)

  const cases: { name: string; doc: string }[] = [
    { name: '文档开头', doc: '' },
    { name: '标题后', doc: '# 阿\n' },
    { name: '正文后(无空行)', doc: '正文甲\n' },
    { name: '正文后(空行)', doc: '正文甲\n\n' },
    { name: '列表后', doc: '- 项目\n' },
    { name: '引用后', doc: '> 引用\n' },
    { name: '代码块后', doc: '```js\nconst x = 1\n```\n' },
    { name: '公式块后', doc: '$$\nx\n$$\n' },
    { name: '表格后', doc: '| a | b |\n| --- | --- |\n| 1 | 2 |\n' }
  ]

  for (const item of cases) {
    await loadDoc(item.doc)
    await key('End', ['control'])
    wc.insertText('``')
    await sleep(300)
    const before = await measure()
    wc.insertText('`')
    await sleep(350)
    const after = await measure()
    const delta =
      before?.top !== null && before?.top !== undefined && after?.top !== null && after?.top !== undefined
        ? Math.round((after.top - before.top) * 100) / 100
        : null
    console.log(`  [${item.name}] before=${JSON.stringify(before)} after=${JSON.stringify(after)} delta=${delta}`)
    check(
      `${item.name}: 第三个反引号不引起位移`,
      delta !== null && Math.abs(delta) <= 0.6,
      `delta=${delta}`
    )
    check(`${item.name}: 第三个反引号后仍是围栏行`, (after?.text ?? '').includes('```'), JSON.stringify(after?.text))
  }

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}
void main()
