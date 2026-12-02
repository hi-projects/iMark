/**
 * 验收:大纲侧栏里的标题要显示行内公式的渲染结果,而不是裸的 `$…$`。
 *
 * 复现:标题 `## 1、$L_T$`,大纲原来逐字显示 `1、$L_T$`。
 * 期望:侧栏显示渲染后的 L_T,不出现 `$`;工具提示(title)里也不带 `$`。
 *
 * 跑法:xvfb-run -a node verify/run.mjs outline-math
 * ⚠️ 改了 src/renderer/** 之后先跑一次 `npx electron-vite build`。
 */
import { app, dialog, protocol } from 'electron'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { initExtensions } from '../src/main/extensions/service'
import { ensureBundledProvisioned } from '../src/main/market/bundled'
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

const DOC = [
  '# 一、扩散模型',
  '',
  '正文',
  '',
  '## 1、$L_T$',
  '',
  '正文',
  '',
  '## 2、$\\frac{1}{2}$ 阿',
  '',
  '正文',
  '',
  '### 3、**粗体** $x^2$',
  ''
].join('\n')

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
        outline: true,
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
  const service = await initExtensions({ appVersion: APP_VERSION })
  await ensureBundledProvisioned(service)
  buildAppMenu()
  const win = createMainWindow(settings)
  win.setContentSize(1200, 900)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1600)
  if (!win.isVisible()) win.show()
  win.focus()

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  async function waitFor(code: string, ms = 8000): Promise<boolean> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if (await evalJs<boolean>(`(() => { try { return !!(${code}) } catch { return false } })()`)) return true
      await sleep(80)
    }
    return false
  }

  check('大纲出现四条标题', await waitFor(`document.querySelectorAll('.outline-item').length === 4`))

  interface Item {
    text: string
    title: string
    katexCount: number
    html: string
  }
  const items = (): Promise<Item[]> =>
    evalJs<Item[]>(`(() => [...document.querySelectorAll('.outline-item')].map(el => ({
      text: (el.textContent || '').trim(),
      title: el.getAttribute('title') || '',
      katexCount: el.querySelectorAll('.katex').length,
      html: (el.querySelector('.outline-title')?.innerHTML || '').slice(0, 160)
    })))()`)

  const list = await items()
  console.log('  大纲条目 =', JSON.stringify(list, null, 2))
  check('大纲里不再出现 $ 符号', list.every(it => !it.text.includes('$')), JSON.stringify(list.map(i => i.text)))
  check('工具提示里也不带 $', list.every(it => !it.title.includes('$')), JSON.stringify(list.map(i => i.title)))
  check(
    '带公式的三个标题都渲染成了 .katex',
    list.length === 4 && list.slice(1).every(it => it.katexCount >= 1),
    JSON.stringify(list.map(i => i.katexCount))
  )
  check(
    '文本内容还在(1、L_T / 2、1/2 阿 / 3、粗体 x²)',
    list[1]?.text.startsWith('1、') &&
      list[1]?.text.includes('L') &&
      list[2]?.text.includes('阿') &&
      list[3]?.text.includes('粗体'),
    JSON.stringify(list.map(i => i.text))
  )

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

void main()
