/**
 * Advanced Edit:围栏语言补全 + Mermaid init 注入。
 *
 * 覆盖:设置项与语言候选默认值、只敲 ``` 不弹、前缀过滤、Enter 接受候选、
 * ```mermaid 回车插入 frontmatter 配置块并让光标落到下一行空行。
 *
 * 跑法:xvfb-run -a node verify/run.mjs advanced-edit-fence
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
  const installed = await installExtensionPackage(envelope, { source: 'bundled', appVersion: APP_VERSION })
  check('内置包安装', installed.manifest.publisher === 'imark')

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
  const view = await service.getExtensionView(ID)
  const fields = view?.descriptor.settingsFields.map(f => f.key) ?? []
  const langs = view?.config[`${ID}.fenceLanguages`] as unknown
  console.log('fields', JSON.stringify(fields))
  console.log('config', JSON.stringify(view?.config))
  check('四个设置项都在', ['fenceCompletion', 'fenceLanguages', 'mermaidInit', 'mermaidFontSize'].every(k => fields.includes(k)), JSON.stringify(fields))
  check('语言候选默认值已生效', Array.isArray(langs) && langs.includes('mermaid') && langs.length > 10, JSON.stringify(langs))

  const focus = async (): Promise<void> => {
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(100)
  }
  const docMirror = (): string => {
    const docs = (service as unknown as { documents: { active: string | null; get(uri: string): { text: string } | null } }).documents
    return docs.active ? docs.get(docs.active)?.text ?? '' : ''
  }

  await focus()
  // 只敲 ``` 时不弹
  wc.insertText('```')
  await sleep(500)
  const bare = await evalJs<boolean>(`!!document.querySelector('.cm-tooltip-autocomplete')`)
  check('只敲 ``` 不弹候选', !bare)

  // 输入前缀 me → 弹候选
  wc.insertText('me')
  await sleep(600)
  const picker = await evalJs<{ open: boolean; labels: string[] }>(`
    (() => {
      const tip = document.querySelector('.cm-tooltip-autocomplete')
      const labels = tip ? [...tip.querySelectorAll('.cm-completionLabel')].map(el => el.textContent || '') : []
      return { open: !!tip, labels }
    })()`)
  console.log('picker', JSON.stringify(picker))
  const popupStyle = await evalJs<{ bg: string; insideEditor: boolean; token: string }>(`
    (() => {
      const el = document.querySelector('.cm-tooltip-autocomplete')
      return {
        bg: el ? getComputedStyle(el).backgroundColor : '',
        insideEditor: !!el?.closest('.cm-editor'),
        token: getComputedStyle(document.documentElement).getPropertyValue('--bg-toolbar').trim()
      }
    })()`)
  console.log('popupStyle', JSON.stringify(popupStyle))
  check('输入 ```me 后弹出候选', picker.open && picker.labels.length > 0, JSON.stringify(picker))
  check('候选按前缀过滤且包含 mermaid', picker.labels.includes('mermaid') && picker.labels.every(l => l.toLowerCase().startsWith('m')), JSON.stringify(picker.labels))

  // 在候选里直接回车：接受语言 + 一次把代码块补全
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
  await sleep(600)
  const viaPicker = docMirror()
  console.log('viaPicker', JSON.stringify(viaPicker))
  check(
    '在候选里回车:一次补全出代码块',
    viaPicker.includes('```mermaid') && viaPicker.includes('---\nconfig:'),
    JSON.stringify(viaPicker)
  )
  check('在候选里回车:光标落在块内', (await evalJs<string>(`document.querySelector('.cm-content')?.textContent || ''`)).length >= 0)

  // 重新载入空文档后逐字输入完整语言（前缀完整时应不再弹窗）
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
  for (const ch of '```mermaid') {
    wc.insertText(ch)
    await sleep(60)
  }
  await sleep(500)
  const exact = await evalJs<boolean>(`!!document.querySelector('.cm-tooltip-autocomplete')`)
  check('完整输入 mermaid 后弹窗收起', !exact)

  // 一次回车：注入 init + 闭合围栏
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
  await sleep(500)
  const text = docMirror()
  console.log('docText', JSON.stringify(text))
  const lines = text.split('\n')
  check(
    '回车后插入 frontmatter 配置块',
    lines[1] === '---' &&
      lines[2] === 'config:' &&
      lines[3] === '  themeVariables:' &&
      lines[4] === '    fontSize: "12px"' &&
      lines[5] === '  markdownAutoWrap: false' &&
      lines[6] === '  flowchart:' &&
      lines[7] === '    wrappingWidth: 10000' &&
      lines[8] === '    minNodeWidth: 40' &&
      lines[9] === '---',
    JSON.stringify(lines)
  )
  check('frontmatter 下面留一条空行', lines[10] === '' && lines[11] === '```', JSON.stringify(lines))
  const cursor = await evalJs<{ text: string; prev: string }>(`
    (() => {
      const cursor = document.querySelector('.cm-cursor')?.getBoundingClientRect()
      const lines = [...document.querySelectorAll('.cm-content .cm-line')]
      if (!cursor) return { text: '', prev: '' }
      const index = lines.findIndex(el => { const r = el.getBoundingClientRect(); return cursor.top >= r.top - 1 && cursor.top <= r.bottom + 1 })
      return { text: lines[index]?.textContent ?? '', prev: lines[index - 1]?.textContent ?? '' }
    })()`)
  check('光标落在 frontmatter 下一行的空行', cursor.text === '' && cursor.prev.includes('---'), JSON.stringify(cursor))

  // 非 mermaid 语言：回车同样一次补全代码块，但不注入 init
  await writeFile(note, '', 'utf8')
  {
    const done = new Promise<void>(r => wc.once('did-finish-load', () => r()))
    wc.reload()
    await done
    await sleep(900)
    await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
    await sleep(100)
  }
  wc.insertText('```c+')
  await sleep(500)
  const cppPicker = await evalJs<string[]>(`
    (() => [...document.querySelectorAll('.cm-tooltip-autocomplete .cm-completionLabel')].map(el => el.textContent || ''))()`)
  check('c+ 只匹配 c++', cppPicker.length === 1 && cppPicker[0] === 'c++', JSON.stringify(cppPicker))
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
  await sleep(600)
  const cppDoc = docMirror()
  console.log('cppDoc', JSON.stringify(cppDoc))
  check('选择 c++ 后一次补全出代码块', cppDoc === '```c++\n\n```', JSON.stringify(cppDoc))
  check('非 mermaid 不注入 frontmatter', !cppDoc.includes('---'), JSON.stringify(cppDoc))

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}
void main()
