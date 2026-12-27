/**
 * 验收:设置 → 样式 → 标题 → 「一级标题下划线」开关。
 *
 * 断言:
 *   A 默认(settings.json 没有该字段)一级标题下方有横线,二级标题没有;
 *   B 样式页在「块内间距」和「自定义样式」之间多了「标题」模块,开关处于打开状态;
 *   C 关掉开关:根变量清除、一级标题横线消失、settings.json 落盘 false;
 *   D 重新打开:横线回来、落盘 true;
 *   E 关掉后再点「恢复全局默认样式」:开关回到默认开启、横线回来。
 *
 * 跑法(改了 src/renderer/** 之后先 `npm run build`):
 *   node verify/run.mjs h1-underline
 */

import { app, BrowserWindow, dialog, protocol } from 'electron'
import { APP_VERSION } from './appVersion'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { initExtensions } from '../src/main/extensions/service'
import { createMainWindow } from '../src/main/window'

protocol.registerSchemesAsPrivileged([
  { scheme: 'imark', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

const DOC = ['# 一级标题', '', '正文段落。', '', '## 二级标题', '', '正文段落。', ''].join('\n')

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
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

const proto = BrowserWindow.prototype as unknown as Record<string, () => void>
proto.show = () => {}
proto.maximize = () => {}
proto.unmaximize = () => {}

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    console.error('拒绝运行:必须带 --user-data-dir(用 `node verify/run.mjs h1-underline` 跑会自动带上)')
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
  const note = join(vault, '标题.md')
  const settingsFile = join(ud, 'settings.json')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, DOC, 'utf8')
  // 故意不写 h1Underline:验证旧 settings.json 缺字段时默认开启
  await writeFile(
    settingsFile,
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: note,
        marketUrl: '',
        autoSaveMode: 'off',
        lineWrapping: true,
        editorFontSize: 15,
        editorFontSizeVersion: 2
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
  win.setContentSize(1100, 900)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1500)
  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  async function waitFor(code: string, ms = 8000): Promise<boolean> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if (await evalJs<boolean>(`(() => { try { return !!(${code}) } catch { return false } })()`)) {
        return true
      }
      await sleep(80)
    }
    return false
  }
  const read = async (): Promise<{
    h1Style: string
    h1Width: string
    h2Style: string
    vars: { border: string; pad: string }
  }> =>
    evalJs(`
      (() => {
        const s = getComputedStyle(document.querySelector('.cm-md-h1'))
        const h2 = getComputedStyle(document.querySelector('.cm-md-h2'))
        const root = getComputedStyle(document.documentElement)
        return {
          h1Style: s.borderBottomStyle,
          h1Width: s.borderBottomWidth,
          h1Pad: s.paddingBottom,
          h2Style: h2.borderBottomStyle,
          vars: {
            border: root.getPropertyValue('--md-h1-underline').trim(),
            pad: root.getPropertyValue('--md-h1-underline-pad').trim()
          }
        }
      })()`)

  console.log('\n[A] 默认:一级标题下方有横线')
  const hasH1 = await waitFor(`document.querySelector('.cm-md-h1') && document.querySelector('.cm-md-h2')`)
  check('编辑器渲染出一级、二级标题', hasH1)
  const initial = await read()
  console.log(`     ${JSON.stringify(initial)}`)
  check('默认一级标题有 1px solid 下边框', initial.h1Style === 'solid' && initial.h1Width === '1px', JSON.stringify(initial))
  check('二级标题没有下边框', initial.h2Style === 'none', JSON.stringify(initial))
  check('根变量已设置', initial.vars.border.includes('solid') && initial.vars.pad === '8px', JSON.stringify(initial.vars))
  check('一级标题实际吃到下划线留白(8px)', initial.h1Pad === '8px', JSON.stringify(initial))

  console.log('\n[B] 设置 → 样式:新增「标题」模块')
  await evalJs(`document.querySelector('button[title^="设置"]')?.click()`)
  await waitFor(`document.querySelector('.settings-nav-item')`)
  await evalJs(`
    [...document.querySelectorAll('.settings-nav-item')]
      .find(b => b.textContent.trim() === '样式')
      ?.click()`)
  await waitFor(`document.querySelector('[data-h1-underline]')`)
  const layout = await evalJs<{
    sections: string[]
    title: string
    desc: string
    checked: boolean
    inCard: boolean
  }>(`
    (() => {
      const sections = [...document.querySelectorAll('.settings-section')]
      const titles = sections.map(s => s.querySelector('.settings-section-title')?.textContent.trim() ?? '')
      const section = sections.find(s => s.querySelector('.settings-section-title')?.textContent.trim() === '标题')
      const input = section?.querySelector('input[data-h1-underline]')
      return {
        sections: titles,
        title: section?.querySelector('.settings-row-title')?.textContent.trim() ?? '',
        desc: section?.querySelector('.settings-row-desc')?.textContent.trim() ?? '',
        checked: input?.checked === true,
        inCard: !!section?.querySelector('.settings-card')
      }
    })()`)
  console.log(`     ${JSON.stringify(layout)}`)
  check(
    '样式页依次包含 字号 / 块间间距 / 块内间距 / 标题 / 自定义样式',
    JSON.stringify(layout.sections) ===
      JSON.stringify(['字号', '块间间距', '块内间距', '标题', '自定义样式']),
    JSON.stringify(layout.sections)
  )
  check('「标题」在「自定义样式」上方、卡片里', layout.inCard && layout.title === '一级标题下划线', JSON.stringify(layout))
  check('开关默认打开', layout.checked)

  async function toggle(): Promise<void> {
    await evalJs(`(() => {
      const input = document.querySelector('input[data-h1-underline]')
      input.checked = !input.checked
      input.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    await sleep(500)
  }

  console.log('\n[C] 关掉开关')
  await toggle()
  const off = await read()
  console.log(`     ${JSON.stringify(off)}`)
  const savedOff = JSON.parse(await readFile(settingsFile, 'utf8')) as Record<string, unknown>
  check('关掉后一级标题下边框消失', off.h1Style === 'none' && off.h1Width === '0px', JSON.stringify(off))
  check('关掉后根变量被清掉', off.vars.border === '' && off.vars.pad === '', JSON.stringify(off.vars))
  check('关掉后落盘 h1Underline=false', savedOff.h1Underline === false, String(savedOff.h1Underline))

  console.log('\n[D] 重新打开')
  await toggle()
  const on = await read()
  const savedOn = JSON.parse(await readFile(settingsFile, 'utf8')) as Record<string, unknown>
  check('打开后一级标题下边框回来', on.h1Style === 'solid' && on.h1Width === '1px', JSON.stringify(on))
  check('打开后落盘 h1Underline=true', savedOn.h1Underline === true, String(savedOn.h1Underline))

  console.log('\n[E] 恢复全局默认样式')
  await toggle()
  await evalJs(`document.querySelector('[data-spacing-reset="all"]')?.click()`)
  await sleep(500)
  const reset = await read()
  const savedReset = JSON.parse(await readFile(settingsFile, 'utf8')) as Record<string, unknown>
  const checkedAfterReset = await evalJs<boolean>(`document.querySelector('input[data-h1-underline]')?.checked === true`)
  check('全局恢复后横线回来、开关重新打勾', reset.h1Style === 'solid' && checkedAfterReset, JSON.stringify(reset))
  check('全局恢复后落盘 h1Underline=true', savedReset.h1Underline === true, String(savedReset.h1Underline))

  console.log(`\n${pass} passed, ${fail} failed`)
  app.exit(fail ? 1 : 0)
}

void main()
