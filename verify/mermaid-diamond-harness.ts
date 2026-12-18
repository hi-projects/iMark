/**
 * 回归:流程图里的菱形判断节点不能因为 Mermaid 的默认最小标签宽度被撑大。
 *
 * Mermaid 12 默认 `flowchart.minNodeWidth: 120`。菱形边长按「标签宽 + 标签高」
 * 算,短标签被撑到 120px 后,`{"找到?"}` 会画成一块接近 140px 的大菱形。
 * 应用在 `services/mermaid.ts` 统一把 minNodeWidth 默认设为 40;单个图仍可以
 * 在 frontmatter 的 `flowchart.minNodeWidth` 里覆盖回来。
 *
 *   A 默认配置:12px 字号下 `找到?` 菱形边长明显小于 120,且仍是正方形菱形;
 *   B frontmatter 显式写 `flowchart.minNodeWidth: 120`:覆盖生效,菱形恢复
 *     到 120 以上的大尺寸;
 *   C 普通节点仍照常渲染。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs mermaid-diamond
 */

import { app, BrowserWindow, dialog, protocol } from 'electron'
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

const proto = BrowserWindow.prototype as unknown as Record<string, () => void>
proto.show = () => {}
proto.maximize = () => {}
proto.unmaximize = () => {}

let pass = 0
let fail = 0

function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass += 1
    console.log(`  ✓ ${label}`)
  } else {
    fail += 1
    console.log(`  ✗ ${label}  —— ${detail}`)
  }
}

const BODY = [
  'flowchart TD',
  '    A["activate_controllers()"] --> B["遍历 activate_request_"]',
  '    B --> C["查找控制器"]',
  '    C --> D{"找到?"}',
  '    D -- 否 --> B',
  '    D -- 是 --> E["command_interface_configuration()"]',
  '    E --> F["申请命令接口"]',
  '    F --> G{"成功?"}',
  '    G -- 否 --> B',
  '    G -- 是 --> H["state_interface_configuration()"]',
  '    H --> I["申请状态接口"]',
  '    I --> J{"成功?"}',
  '    J -- 否 --> B',
  '    J -- 是 --> K["assign_interfaces()"]',
  '    K --> L["activate()"]',
  '    L --> M{"ACTIVE?"}',
  '    M -- 否 --> N["release_interfaces()"] --> B',
  '    M -- 是 --> O{"链式?"}',
  '    O -- 是 --> P["make_controller_reference_interfaces_available()"]',
  '    O -- 否 --> Q["下一个"]',
  '    P --> Q',
  '    Q --> B',
  '    B --> R["失败回滚"]',
  '    R --> S["do_switch = false"]'
]

function note(override: number | null): string {
  const lines = [
    '---',
    'config:',
    '  themeVariables:',
    '    fontSize: "12px"',
    '  markdownAutoWrap: false',
    '  flowchart:',
    '    wrappingWidth: 10000'
  ]
  if (override !== null) lines.push(`    minNodeWidth: ${override}`)
  lines.push('---', ...BODY, '')
  return '```mermaid\n' + lines.join('\n') + '```\n\n正文。\n'
}

interface NodeBox {
  text: string
  w: number
  h: number
  lw: number
  lh: number
  fs: string
  polygon: boolean
}

async function main(): Promise<void> {
  await app.whenReady()
  ;(dialog as unknown as { showSaveDialog: unknown }).showSaveDialog = async () => ({
    canceled: true,
    filePath: undefined
  })
  ;(dialog as unknown as { showMessageBoxSync: unknown }).showMessageBoxSync = () => 1

  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  const notePath = join(vault, '流程图.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(notePath, note(null), 'utf8')
  await writeFile(
    join(ud, 'settings.json'),
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: notePath,
        marketUrl: '',
        autoSave: false,
        lineWrapping: false,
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
  const service = await initExtensions({ appVersion: APP_VERSION })
  await ensureBundledProvisioned(service)
  buildAppMenu()
  const win = createMainWindow(settings)
  win.setContentSize(1200, 900)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(2200)
  if (!win.isVisible()) win.show()

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>

  const load = async (override: number | null): Promise<void> => {
    await writeFile(notePath, note(override), 'utf8')
    await wc.reload()
    await new Promise<void>(r => wc.once('did-finish-load', () => r()))
    await sleep(1500)
    // 光标移出围栏,图表才进入渲染态
    await evalJs(
      `(() => { const v = document.querySelector('.cm-content').cmTile.root.view; v.dispatch({ selection: { anchor: v.state.doc.length } }); v.focus(); return true })()`
    )
    for (let i = 0; i < 80; i++) {
      const ready = await evalJs<boolean>(`!!document.querySelector('.cm-content .cm-md-mermaid svg')`)
      if (ready) break
      await sleep(100)
    }
    await sleep(900)
  }

  const measure = (): Promise<NodeBox[]> =>
    evalJs(`
      (() => {
        const svg = document.querySelector('.cm-content .cm-md-mermaid svg')
        if (!svg) return []
        return [...svg.querySelectorAll('g.node')].map(g => {
          const r = g.getBoundingClientRect()
          const label = g.querySelector('.nodeLabel, .label')
          const lr = label?.getBoundingClientRect()
          return {
            text: (label?.textContent || '').slice(0, 24),
            w: Math.round(r.width * 10) / 10,
            h: Math.round(r.height * 10) / 10,
            lw: lr ? Math.round(lr.width * 10) / 10 : 0,
            lh: lr ? Math.round(lr.height * 10) / 10 : 0,
            fs: label ? getComputedStyle(label).fontSize : '',
            polygon: !!g.querySelector('polygon')
          }
        })
      })()`)

  console.log('\n【A】默认配置(应用设 minNodeWidth=40)')
  await load(null)
  const a = await measure()
  const diamond = a.find(n => n.text === '找到?')
  const normal = a.find(n => n.text === '查找控制器')
  console.log(`     [找到?] ${JSON.stringify(diamond)}  [查找控制器] ${JSON.stringify(normal)}`)
  check('找到了菱形节点', !!diamond && diamond.polygon, JSON.stringify(diamond))
  check('菱形边长没有被 120px 最小宽度撑大', !!diamond && diamond.w < 110 && diamond.h < 110, JSON.stringify(diamond))
  check('菱形仍是正方形(边长相等)', !!diamond && Math.abs(diamond.w - diamond.h) < 1, JSON.stringify(diamond))
  check('字号仍按 frontmatter 的 12px 渲染', diamond?.fs === '12px', diamond?.fs ?? '')
  check('普通节点仍正常渲染', !!normal && normal.w > 60 && normal.h > 28, JSON.stringify(normal))

  console.log('\n【B】frontmatter 显式写 minNodeWidth: 120(覆盖生效)')
  await load(120)
  const b = await measure()
  const big = b.find(n => n.text === '找到?')
  console.log(`     [找到?] ${JSON.stringify(big)}`)
  check('frontmatter 可以覆盖全局默认', !!big && big.w > 120, JSON.stringify(big))

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
