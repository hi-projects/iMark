/**
 * 验收:文件树右键菜单里的「复制绝对路径 / 复制相对路径」。
 *
 *   A 文件和文件夹都有这两项,且被两条分隔线与其它功能隔开;
 *   B 复制绝对路径 = 节点在磁盘上的绝对路径;
 *   C 复制相对路径 = 相对于当前仓库根(子目录要带上目录段);
 *   D 失败不影响菜单关闭(成功路径不弹提示,这里只验剪贴板内容)。
 *
 * 剪贴板在渲染层被替换成记录函数:验的是应用交给 clipboard 的字符串,
 * 不依赖 Xvfb 下系统剪贴板能否跨进程读回。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs explorer-copy-path
 */

import { app, BrowserWindow, dialog, protocol } from 'electron'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { loadSettings } from '../src/main/settings'
import { createMainWindow } from '../src/main/window'

protocol.registerSchemesAsPrivileged([
  { scheme: 'imark', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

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

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    console.error('拒绝运行:必须带 --user-data-dir(用 `node verify/run.mjs explorer-copy-path` 跑会自动带上)')
    app.exit(2)
    return
  }

  await app.whenReady()
  ;(dialog as unknown as { showMessageBoxSync: unknown }).showMessageBoxSync = () => 1
  ;(dialog as unknown as { showMessageBox: unknown }).showMessageBox = async () => ({ response: 1 })

  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  await rm(vault, { recursive: true, force: true })
  await mkdir(join(vault, '第一章'), { recursive: true })
  await writeFile(join(vault, '根文件.md'), '# 根文件\n', 'utf8')
  await writeFile(join(vault, '第一章', '1.1.md'), '# 1.1\n', 'utf8')
  await writeFile(
    join(ud, 'settings.json'),
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: null,
        marketUrl: '',
        explorer: true,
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
  const win: BrowserWindow = createMainWindow(settings)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1500)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>

  async function waitFor(code: string, ms = 8000): Promise<boolean> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if (await evalJs<boolean>(`(() => { try { return !!(${code}) } catch { return false } })()`)) return true
      await sleep(80)
    }
    return false
  }

  // 记录应用写进剪贴板的文本;成功路径不弹提示,这里只看内容
  await evalJs(`
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => { window.__copiedPath = text } }
    })
    window.__copiedPath = null
    true`)

  const rowOf = (name: string): string =>
    `[...document.querySelectorAll('.explorer-item')]
      .find(el => (el.querySelector('.explorer-name')?.textContent || '').trim() === ${JSON.stringify(name)})`

  async function openMenu(name: string): Promise<boolean> {
    const opened = await evalJs<boolean>(`
      (() => {
        const row = ${rowOf(name)}
        if (!row) return false
        row.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, clientX: 180, clientY: 200
        }))
        return true
      })()`)
    if (!opened) return false
    return waitFor(`document.querySelector('.explorer-menu')`, 3000)
  }

  /** 菜单结构:分隔线记成 `---`,普通条目记成标签文本 */
  const menuShape = (): Promise<string[]> =>
    evalJs<string[]>(`
      [...document.querySelector('.explorer-menu')?.children ?? []].map(el =>
        el.classList.contains('explorer-menu-sep')
          ? '---'
          : (el.querySelector('.explorer-menu-label')?.textContent ?? '').trim()
      )`)

  async function clickMenu(label: string): Promise<boolean> {
    const clicked = await evalJs<boolean>(`
      (() => {
        const item = [...document.querySelectorAll('.explorer-menu-item')]
          .find(el => el.querySelector('.explorer-menu-label')?.textContent === ${JSON.stringify(label)})
        if (!item) return false
        item.click()
        return true
      })()`)
    await sleep(250)
    return clicked
  }

  const copied = (): Promise<string | null> => evalJs<string | null>(`window.__copiedPath ?? null`)

  const COPY = ['复制绝对路径', '复制相对路径']
  /** 这两项两侧都得是分隔线 */
  function separated(shape: string[]): boolean {
    const at = shape.indexOf(COPY[0]!)
    return (
      at > 0 &&
      shape[at + 1] === COPY[1] &&
      shape[at - 1] === '---' &&
      shape[at + 2] === '---'
    )
  }

  // ---------- A 文件 ----------
  console.log('\n【A】文件:菜单项 / 分隔线 / 两种路径')
  check('右键根目录下的文件能打开菜单', await openMenu('根文件.md'))
  {
    const shape = await menuShape()
    console.log(`     [菜单] ${JSON.stringify(shape)}`)
    check('文件菜单有「复制绝对路径 / 复制相对路径」', COPY.every(l => shape.includes(l)), JSON.stringify(shape))
    check('两项被前后两条分隔线夹住', separated(shape), JSON.stringify(shape))
  }
  check('点「复制绝对路径」', await clickMenu('复制绝对路径'))
  check(
    '文件的绝对路径正确',
    (await copied()) === join(vault, '根文件.md'),
    JSON.stringify(await copied())
  )

  check('再次打开文件菜单', await openMenu('根文件.md'))
  check('点「复制相对路径」', await clickMenu('复制相对路径'))
  check('文件的相对路径正确', (await copied()) === '根文件.md', JSON.stringify(await copied()))

  // ---------- B 文件夹 ----------
  console.log('\n【B】文件夹:菜单项 / 分隔线 / 两种路径')
  check('右键文件夹能打开菜单', await openMenu('第一章'))
  {
    const shape = await menuShape()
    console.log(`     [菜单] ${JSON.stringify(shape)}`)
    check('文件夹菜单有「复制绝对路径 / 复制相对路径」', COPY.every(l => shape.includes(l)), JSON.stringify(shape))
    check('两项被前后两条分隔线夹住', separated(shape), JSON.stringify(shape))
  }
  check('点「复制绝对路径」', await clickMenu('复制绝对路径'))
  check('文件夹的绝对路径正确', (await copied()) === join(vault, '第一章'), JSON.stringify(await copied()))

  check('再次打开文件夹菜单', await openMenu('第一章'))
  check('点「复制相对路径」', await clickMenu('复制相对路径'))
  check('文件夹的相对路径正确', (await copied()) === '第一章', JSON.stringify(await copied()))

  // ---------- C 子目录里的文件 ----------
  console.log('\n【C】子目录里的文件:相对路径要带目录段')
  check('展开「第一章」', await evalJs<boolean>(`(() => {
    const row = ${rowOf('第一章')}
    row?.querySelector('.explorer-name')?.click()
    return true
  })()`))
  check(
    '子文件出现',
    await waitFor(`${rowOf('1.1.md')}`, 3000)
  )
  check('右键子文件', await openMenu('1.1.md'))
  check('点「复制相对路径」', await clickMenu('复制相对路径'))
  check('子文件的相对路径带目录段', (await copied()) === '第一章/1.1.md', JSON.stringify(await copied()))

  check('菜单点完后关闭', !(await evalJs<boolean>(`!!document.querySelector('.explorer-menu')`)))

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
