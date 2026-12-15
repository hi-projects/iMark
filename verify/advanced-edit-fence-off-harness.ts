/**
 * Advanced Edit 配置生效验收:自定义语言候选、关闭 Mermaid init 注入。
 *
 * 跑法:xvfb-run -a node verify/run.mjs advanced-edit-fence-off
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
    marketUrl: '', autoSave: false, autoSaveMode: 'off',
    extensions: {
      [ID]: {
        enabled: true,
        config: {
          [`${ID}.fenceCompletion`]: true,
          // 旧版本把语言列表存在这里；启动时应迁移到独立文件并删掉旧键
          [`${ID}.fenceLanguages`]: ['ab'],
          [`${ID}.mermaidInit`]: false,
          [`${ID}.mermaidFontSize`]: 20
        }
      }
    }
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
  await sleep(800)
  win.show(); win.focus()

  const evalJs = <T>(c: string): Promise<T> => wc.executeJavaScript(c, true) as Promise<T>
  const docMirror = (): string => {
    const docs = (service as unknown as { documents: { active: string | null; get(uri: string): { text: string } | null } }).documents
    return docs.active ? docs.get(docs.active)?.text ?? '' : ''
  }
  await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
  await sleep(100)

  wc.insertText('```a')
  await sleep(600)
  const picker = await evalJs<{ open: boolean; labels: string[] }>(`
    (() => {
      const tip = document.querySelector('.cm-tooltip-autocomplete')
      const labels = tip ? [...tip.querySelectorAll('.cm-completionLabel')].map(el => el.textContent || '') : []
      return { open: !!tip, labels }
    })()`)
  check('自定义候选表生效', picker.open && picker.labels.length === 1 && picker.labels[0] === 'ab', JSON.stringify(picker))
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
  await sleep(400)
  check('接受候选后一次补全出代码块', docMirror() === '```ab\n\n```', JSON.stringify(docMirror()))

  // 重新载入空文档后输入 ```mermaid(初始化开关关闭 → 普通空块)
  await writeFile(note, '', 'utf8')
  {
    const done = new Promise<void>(r => wc.once('did-finish-load', () => r()))
    wc.reload()
    await done
    await sleep(900)
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(100)
  }
  check('文档已清空', docMirror() === '', JSON.stringify(docMirror()))
  wc.insertText('```mermaid')
  await sleep(400)
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
  await sleep(500)
  const text = docMirror()
  const languageFile = join(ud, 'extensions-data', ID, 'fence-languages.json')
  const migrated = JSON.parse(await readFile(languageFile, 'utf8')) as string[]
  check('旧配置迁移到独立文件', Array.isArray(migrated) && migrated.length === 1 && migrated[0] === 'ab', JSON.stringify(migrated))
  const settingsOnDisk = JSON.parse(await readFile(join(ud, 'settings.json'), 'utf8')) as {
    extensions?: Record<string, { config?: Record<string, unknown> }>
  }
  check(
    'settings.json 里的旧键已删除',
    settingsOnDisk.extensions?.[ID]?.config?.[`${ID}.fenceLanguages`] === undefined,
    JSON.stringify(settingsOnDisk.extensions?.[ID]?.config?.[`${ID}.fenceLanguages`])
  )

  console.log('docText', JSON.stringify(text))
  check('关闭开关后不注入 frontmatter', !text.includes('---'), JSON.stringify(text))
  check('仍按普通空块补全', text === '```mermaid\n\n```', JSON.stringify(text))

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}
void main()
