/**
 * 回归:Mermaid 节点里的中英文混排标签不能被裁掉右半截。
 *
 * 症状(用户报告):`从CM节点参数中读取 name.type` 这类标签右侧显示不全。
 *
 * 根因:Mermaid 按「不带 text-autospace」的字体度量算出 foreignObject 宽度
 * (186px);SVG 放进 `.cm-content` 后继承了正文的 `text-autospace: normal`,
 * 中文与英文之间又被浏览器撑宽约 3px,超出 foreignObject 视口的文字被裁掉。
 * 修法:`.cm-md-mermaid svg` 设 `text-autospace: no-autospace`(导出 HTML 同步),
 * 让渲染宽度与测量宽度一致。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs mermaid-clip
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

const NOTE = [
  '# 二、加载控制器',
  '下面是',
  '',
  '```mermaid',
  '---',
  'config:',
  '  themeVariables:',
  '    fontSize: "12px"',
  '  markdownAutoWrap: false',
  '  flowchart:',
  '    wrappingWidth: 10000',
  '    minNodeWidth: 40',
  '---',
  'flowchart LR',
  '    A["~/load_controller 服务"] --> B["从CM节点参数中读取 name.type，<br/>获取控制器类型？"]',
  '    ',
  '    B --> C["load_controller(name, type)<br/>pluginlib 实例化"]',
  '    C --> D["读取 name.params_file<br/>可选参数文件"]',
  '    D --> E["add_controller_impl<br/>重名校验"]',
  '    E --> F["determine_controller_node_options"]',
  '    F --> G["controller->init()<br/>创建 LifecycleNode + on_init()"]',
  '    G --> H["executor_->add_node()<br/>加入实时控制器列表"]',
  '    H --> I["返回控制器指针<br/>状态 Unconfigured"]',
  '```',
  '',
  '',
  '',
  '# 附录',
  ''
].join('\n')

interface NodeInfo {
  text: string
  boxW: number
  boxH: number
  labelW: number
  labelH: number
  labelScrollW: number
  labelScrollH: number
  labelClientW: number
  labelClientH: number
  labelOverflow: string
  textAutospace: string
  foW: number
  foH: number
  boxLeft: number
  boxRight: number
  boxTop: number
  boxBottom: number
  labelLeft: number
  labelRight: number
  labelTop: number
  labelBottom: number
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
  const notePath = join(vault, '加载控制器.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(notePath, NOTE, 'utf8')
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
  wc.on('console-message', (_e, ...args: unknown[]) => {
    const first = args[0]
    if (first && typeof first === 'object') {
      const d = first as { level?: string; message?: string }
      console.log(`[renderer:${d.level}] ${d.message}`)
    } else if (typeof args[1] === 'string') {
      console.log(`[renderer:${String(first)}] ${args[1]}`)
    }
  })
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(2000)
  if (!win.isVisible()) win.show()

  const evalJs = <T,>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  await evalJs(
    `(() => { const v = document.querySelector('.cm-content').cmTile.root.view; v.dispatch({ selection: { anchor: v.state.doc.length } }); v.focus(); return true })()`
  )
  for (let i = 0; i < 80; i++) {
    const ready = await evalJs<boolean>(`!!document.querySelector('.cm-content .cm-md-mermaid svg')`)
    if (ready) break
    await sleep(100)
  }
  await sleep(1000)

  const svgInfo = await evalJs<{ svg: string; outer: string; nodes: NodeInfo[] }>(`
    (() => {
      const svg = document.querySelector('.cm-content .cm-md-mermaid svg')
      if (!svg) return { svg: '', outer: '', nodes: [] }
      const nodes = [...svg.querySelectorAll('g.node')].map(g => {
        const box = g.getBoundingClientRect()
        const shape = g.querySelector('rect, polygon')?.getBoundingClientRect() ?? box
        const fo = g.querySelector('foreignObject')
        const label = fo ? fo.querySelector('div, span') : g.querySelector('.nodeLabel, .label')
        const lr = label?.getBoundingClientRect()
        return {
          text: (label?.textContent || '').trim(),
          boxW: Math.round(shape.width * 10) / 10,
          boxH: Math.round(shape.height * 10) / 10,
          labelW: lr ? Math.round(lr.width * 10) / 10 : 0,
          labelH: lr ? Math.round(lr.height * 10) / 10 : 0,
          labelScrollW: label ? label.scrollWidth : 0,
          labelScrollH: label ? label.scrollHeight : 0,
          labelClientW: label ? label.clientWidth : 0,
          labelClientH: label ? label.clientHeight : 0,
          labelOverflow: label ? getComputedStyle(label).overflow : '',
          textAutospace: label ? getComputedStyle(label).textAutospace : '',
          foW: fo ? parseFloat(fo.getAttribute('width') || '0') : 0,
          foH: fo ? parseFloat(fo.getAttribute('height') || '0') : 0,
          boxLeft: Math.round(shape.left * 10) / 10,
          boxRight: Math.round(shape.right * 10) / 10,
          boxTop: Math.round(shape.top * 10) / 10,
          boxBottom: Math.round(shape.bottom * 10) / 10,
          labelLeft: lr ? Math.round(lr.left * 10) / 10 : 0,
          labelRight: lr ? Math.round(lr.right * 10) / 10 : 0,
          labelTop: lr ? Math.round(lr.top * 10) / 10 : 0,
          labelBottom: lr ? Math.round(lr.bottom * 10) / 10 : 0
        }
      })
      return {
        svg: svg.outerHTML.slice(0, 1500),
        outer: JSON.stringify({
          width: svg.getAttribute('width'),
          height: svg.getAttribute('height'),
          style: svg.getAttribute('style'),
          viewBox: svg.getAttribute('viewBox'),
          rect: svg.getBoundingClientRect().toJSON()
        }),
        nodes
      }
    })()`)

  for (const n of svgInfo.nodes) console.log('     ' + JSON.stringify(n))

  const target = svgInfo.nodes.find(n => n.text.includes('name.type'))
  check('找到目标节点', !!target, JSON.stringify(svgInfo.nodes.map(n => n.text)))
  if (target) {
    const clippedX = target.labelLeft < target.boxLeft - 0.5 || target.labelRight > target.boxRight + 0.5
    const clippedY = target.labelTop < target.boxTop - 0.5 || target.labelBottom > target.boxBottom + 0.5
    check('标签没有横向超出节点框', !clippedX, JSON.stringify(target))
    check(
      '标签文字没有超出 foreignObject 视口(否则右侧被裁掉)',
      target.labelScrollW <= target.foW + 0.5,
      `label=${target.labelScrollW}, foreignObject=${target.foW}`
    )
    check(
      '标签文字没有超出 foreignObject 高度',
      target.labelScrollH <= target.foH + 0.5,
      `label=${target.labelScrollH}, foreignObject=${target.foH}`
    )
    check(
      '标签没有继承正文的 text-autospace 自动留白',
      target.textAutospace === 'no-autospace',
      String(target.textAutospace)
    )
    check('标签包含两行内容(含<br>)', target.labelScrollH > 20, String(target.labelScrollH))
  }

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  for (const w of BrowserWindow.getAllWindows()) w.destroy()
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
