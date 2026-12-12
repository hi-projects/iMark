/**
 * Advanced Edit:语言候选的紧凑标签编辑。
 *
 * 覆盖:标签渲染（不是一行一个）、追加 / 删除、写回扩展配置。
 *
 * 跑法:xvfb-run -a node verify/run.mjs advanced-edit-tags
 */
import { app, dialog, protocol, type BrowserWindow } from 'electron'
import { APP_VERSION } from './appVersion'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC } from '../src/shared/ipc-channels'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { createMainWindow } from '../src/main/window'
import { installExtensionPackage } from '../src/main/extensions/installer'
import { initExtensions } from '../src/main/extensions/service'

const REPO = join(__dirname, '..', '..')
const ID = 'imark.advanced-edit'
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
  await rm(join(ud, 'plugins'), { recursive: true, force: true })
  await rm(join(ud, 'extensions-data'), { recursive: true, force: true })
  await writeFile(note, '', 'utf8')
  await writeFile(join(ud, 'settings.json'), JSON.stringify({
    skipVaultPicker: true, vaultPath: vault, vaults: [vault], lastFile: note,
    marketUrl: '', autoSave: false, autoSaveMode: 'off'
  }, null, 2), 'utf8')

  const envelope = JSON.parse(await readFile(join(REPO, 'src/main/market/builtin/imark.advanced-edit.imkpkg.json'), 'utf8')) as unknown
  await installExtensionPackage(envelope, { source: 'bundled', appVersion: APP_VERSION })
  registerIpc(); registerImarkProtocol()
  const settings = await loadSettings()
  const service = await initExtensions({ appVersion: APP_VERSION })
  buildAppMenu()
  const win: BrowserWindow = createMainWindow(settings)
  const wc = win.webContents
  service.setRendererSender(message => { if (!win.isDestroyed()) wc.send(IPC.ExtensionToRenderer, message) })
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1500)
  await service.startup()
  await sleep(1000)
  win.show(); win.focus()

  const evalJs = <T>(c: string): Promise<T> => wc.executeJavaScript(c, true) as Promise<T>
  // 打开设置 → Advanced Edit
  await evalJs(`(() => { const b = document.querySelector('button[title^="设置"]'); b?.click(); return !!b })()`)
  await sleep(600)
  const clicked = await evalJs<boolean>(`
    (() => {
      const items = [...document.querySelectorAll('.settings-nav-item')]
      const item = items.find(el => el.textContent?.includes('Advanced Edit'))
      item?.click()
      return !!item
    })()`)
  check('设置导航里有 Advanced Edit', clicked)
  await sleep(600)

  const info = await evalJs<{ tags: number; add: boolean; editing: boolean; height: number; labels: string[] }>(`
    (() => {
      const box = document.querySelector('.plugin-tags')
      return {
        tags: document.querySelectorAll('.plugin-tag').length,
        add: !!document.querySelector('.plugin-tag-add'),
        editing: !!document.querySelector('.plugin-tag-input'),
        height: box ? Math.round(box.getBoundingClientRect().height) : -1,
        labels: [...document.querySelectorAll('.plugin-tag-text')].map(el => el.textContent || '')
      }
    })()`)
  console.log('tagsInfo', JSON.stringify(info))
  check('语言候选渲染为紧凑标签', info.tags > 10 && info.add && !info.editing, JSON.stringify(info))
  check('标签容器比逐行列表矮得多', info.height > 0 && info.height < 400, String(info.height))
  const fileBtn = await evalJs<string>(`document.querySelector('.plugin-storage-file')?.getAttribute('title') ?? ''`)
  check('语言候选标题后有打开数据文件的按钮', fileBtn.includes('fence-languages.json'), JSON.stringify(fileBtn))

  // 点末尾「+」→ 出现输入框 → 输入 abc 回车
  const opened = await evalJs<boolean>(`
    (() => {
      const btn = document.querySelector('.plugin-tag-add')
      if (!btn) return false
      btn.click()
      return true
    })()`)
  await sleep(200)
  check('点 + 后出现标签输入框', opened && !!(await evalJs<boolean>(`!!document.querySelector('.plugin-tag-input')`)))
  const added = await evalJs<boolean>(`
    (() => {
      const input = document.querySelector('.plugin-tag-input')
      if (!input) return false
      input.focus()
      input.value = 'abc'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      return true
    })()`)
  check('能找到标签输入框', added)
  await sleep(800)
  const afterAdd = await evalJs<{ tags: number; has: boolean; add: boolean; editing: boolean }>(`
    (() => ({
      tags: document.querySelectorAll('.plugin-tag').length,
      has: [...document.querySelectorAll('.plugin-tag-text')].some(el => el.textContent === 'abc'),
      add: !!document.querySelector('.plugin-tag-add'),
      editing: !!document.querySelector('.plugin-tag-input')
    }))()`)
  check('回车后追加标签、收起输入框、+ 回到末尾', afterAdd.has && afterAdd.add && !afterAdd.editing, JSON.stringify(afterAdd))
  const view = await service.getExtensionView(ID)
  const langs = view?.config[`${ID}.fenceLanguages`] as string[]
  check('新标签已写入生效配置', Array.isArray(langs) && langs.includes('abc'), JSON.stringify(langs?.slice(-3)))
  const storageFile = join(ud, 'extensions-data', ID, 'fence-languages.json')
  const stored = JSON.parse(await readFile(storageFile, 'utf8')) as string[]
  check('语言列表落在独立数据文件里', Array.isArray(stored) && stored.includes('abc'), JSON.stringify(stored?.slice(-3)))
  const rawSettings = JSON.parse(await readFile(join(ud, 'settings.json'), 'utf8')) as {
    extensions?: Record<string, { config?: Record<string, unknown> }>
  }
  const inSettings = rawSettings.extensions?.[ID]?.config?.[`${ID}.fenceLanguages`]
  check('settings.json 里不再保存语言候选', inSettings === undefined, JSON.stringify(inSettings))

  // 删除刚加的标签
  await evalJs(`
    (() => {
      const tags = [...document.querySelectorAll('.plugin-tag')]
      const last = tags[tags.length - 1]
      last?.querySelector('.plugin-tag-remove')?.click()
      return true
    })()`)
  await sleep(700)
  const afterRemove = await evalJs<boolean>(`[...document.querySelectorAll('.plugin-tag-text')].some(el => el.textContent === 'abc')`)
  const view2 = await service.getExtensionView(ID)
  const langs2 = view2?.config[`${ID}.fenceLanguages`] as string[]
  const stored2 = JSON.parse(await readFile(storageFile, 'utf8')) as string[]
  check(
    '删除标签后界面、生效配置与数据文件一起消失',
    !afterRemove && Array.isArray(langs2) && !langs2.includes('abc') && Array.isArray(stored2) && !stored2.includes('abc'),
    JSON.stringify({ afterRemove, tail: langs2?.slice(-3), stored: stored2?.slice(-3) })
  )

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}
void main()
