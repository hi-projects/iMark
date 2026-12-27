/**
 * 验收:iDraw 插件的「Mermaid 转为画布」。
 *
 * 1. 文档里的 Mermaid 代码块经 iMark 渲染器出 SVG → iDraw 插件转成标准画布 SVG
 * 2. 转换后询问打开方式(内嵌打开 / 应用打开),这里选内嵌打开
 * 3. 文件写到 `.assets/`、原代码块替换成图片引用,画布标签里能继续编辑
 *
 * 跑法(先 `npm run build`):
 *   IMARK_VERIFY_HIDDEN=1 node verify/run.mjs mermaid-canvas
 */

import { app, BrowserWindow, dialog, protocol, type WebFrameMain } from 'electron'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { IPC } from '../src/shared/ipc-channels'
import { EXTENSION_WEBVIEW_SCHEME } from '../src/shared/extensionProtocol'
import { registerIpc } from '../src/main/ipc'
import { fitCanvasPreview, registerImarkProtocol } from '../src/main/protocol'
import { registerExtensionWebviewProtocol } from '../src/main/extensions/webviewProtocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { createMainWindow } from '../src/main/window'
import { ensureBundledProvisioned } from '../src/main/market/bundled'
import { initExtensions, shutdownExtensions } from '../src/main/extensions/service'
import { APP_VERSION } from './appVersion'

const EXT_ID = 'idraw.canvas'
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

let pass = 0
let fail = 0
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass += 1
    console.log(`  ✓ ${label}`)
  } else {
    fail += 1
    console.log(`  ✗ ${label}${detail ? ` —— ${detail}` : ''}`)
  }
}

const NOTE = `# Mermaid 测试

| 名称 | 值 |
| --- | --- |
| 一 | 二 |

\`\`\`mermaid
flowchart LR
  A[开始] --> B{判断}
  B -->|是| C[完成]
\`\`\`

- [ ] 任务

行内公式 $x^2$ 与 \`code\`

$$
a^2 + b^2 = c^2
$$
`

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    console.error('拒绝运行：必须带 --user-data-dir（用 `node verify/run.mjs mermaid-canvas` 跑会自动带上）')
    app.exit(2)
    return
  }

  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'imark',
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
    },
    {
      scheme: EXTENSION_WEBVIEW_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true
      }
    }
  ])

  await app.whenReady()
  ;(dialog as unknown as { showMessageBox: unknown }).showMessageBox = async () => ({ response: 1 })
  ;(dialog as unknown as { showMessageBoxSync: unknown }).showMessageBoxSync = () => 1

  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  const note = join(vault, '笔记.md')
  await rm(vault, { recursive: true, force: true })
  await rm(join(ud, 'plugins'), { recursive: true, force: true })
  await rm(join(ud, 'extensions-data'), { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, NOTE, 'utf8')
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
        theme: 'dark'
      },
      null,
      2
    ),
    'utf8'
  )

  registerIpc()
  registerImarkProtocol()
  registerExtensionWebviewProtocol()
  const settings = await loadSettings()
  const service = await initExtensions({ appVersion: APP_VERSION })
  await ensureBundledProvisioned(service)
  const idrawView = service.listExtensions().find(view => view.descriptor.id === EXT_ID)
  check('内置 iDraw 扩展已补装', idrawView?.enabled === true)
  const contribs = service.getContributions()
  check(
    '命令面板里有「Mermaid 转为画布」',
    contribs.commands.some(item => item.command === 'idraw.canvas.fromMermaid')
  )
  check(
    '配置项「打开画布 → 打开方式」默认内嵌打开',
    (idrawView?.config ?? {})['idraw.canvas.openMode'] === 'embedded'
  )
  check(
    '配置项「自动保存」默认启用且间隔 1 秒',
    (idrawView?.config ?? {})['idraw.canvas.autoSave'] === true &&
      (idrawView?.config ?? {})['idraw.canvas.autoSaveDelay'] === 1,
    JSON.stringify({
      autoSave: idrawView?.config?.['idraw.canvas.autoSave'],
      autoSaveDelay: idrawView?.config?.['idraw.canvas.autoSaveDelay']
    })
  )
  buildAppMenu()
  const win: BrowserWindow = createMainWindow(settings)
  const wc = win.webContents
  service.setRendererSender(message => {
    if (!win.isDestroyed()) wc.send(IPC.ExtensionToRenderer, message)
  })
  await new Promise<void>(resolveReady => wc.once('did-finish-load', () => resolveReady()))
  await sleep(1200)
  await service.startup()

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  async function waitFor(code: string, ms = 10000): Promise<boolean> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if (await evalJs<boolean>(`(() => { try { return !!(${code}) } catch { return false } })()`)) {
        return true
      }
      await sleep(80)
    }
    return false
  }
  function frame(): WebFrameMain | null {
    return (
      wc.mainFrame.framesInSubtree.find(item =>
        item.url.startsWith(`imark-webview://${EXT_ID}`)
      ) ?? null
    )
  }
  async function waitForFrame(ms = 12000): Promise<boolean> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      const target = frame()
      if (target) {
        try {
          if (await target.executeJavaScript("!!document.querySelector('.canvas-pane')", true)) {
            return true
          }
        } catch {
          /* 页面还在加载 */
        }
      }
      await sleep(100)
    }
    return false
  }
  async function inFrame<T>(code: string): Promise<T> {
    const target = frame()
    if (!target) throw new Error('webview frame 不存在')
    return (await target.executeJavaScript(code, true)) as T
  }
  async function waitForInFrame(code: string, ms = 10000): Promise<boolean> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      try {
        if (await inFrame<boolean>(`(() => { try { return !!(${code}) } catch { return false } })()`)) {
          return true
        }
      } catch {
        /* frame 在加载 */
      }
      await sleep(100)
    }
    return false
  }
  const clickTab = (title: string): Promise<boolean> =>
    evalJs<boolean>(`(() => {
      const tab = [...document.querySelectorAll('.tab')]
        .find(item => item.querySelector('.tab-title')?.textContent?.includes(${JSON.stringify(title)}))
      if (!tab) return false
      tab.click()
      return true
    })()`)
  const pickDialogLabel = (label: string): Promise<boolean> =>
    evalJs<boolean>(`(() => {
      const item = [...document.querySelectorAll('.ext-dialog-item')]
        .find(el => el.querySelector('.ext-dialog-item-label')?.textContent?.trim() === ${JSON.stringify(label)})
      if (!item) return false
      item.click()
      return true
    })()`)

  check('笔记已加载', await waitFor("document.querySelector('.cm-content')", 12000))
  // 光标移出 Mermaid 代码块,让图表渲染成卡片(光标在块内时编辑器显示源码)
  await evalJs(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (view) {
      view.dispatch({ selection: { anchor: 0 } })
      view.focus()
    }
    return !!view
  })()`)

  check(
    'Mermaid 卡片渲染完成',
    await waitFor("document.querySelector('.cm-md-mermaid-ready')", 20000)
  )
  const clickDiagram = await evalJs<string>(`(() => {
    const wrap = document.querySelector('.cm-md-mermaid')
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!wrap || !view) return 'missing'
    const rect = wrap.getBoundingClientRect()
    wrap.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      view: window
    }))
    const sel = view.state.selection.main
    const line = view.state.doc.lineAt(sel.head)
    return JSON.stringify({
      sourceShown: !document.querySelector('.cm-md-mermaid'),
      empty: sel.empty,
      inFence: line.text.includes('mermaid')
    })
  })()`)
  const diagramClick = JSON.parse(clickDiagram) as {
    sourceShown: boolean
    empty: boolean
    inFence: boolean
  }
  check(
    '点击渲染图进入源码态,但不整块选中',
    diagramClick.sourceShown && diagramClick.empty && diagramClick.inFence,
    clickDiagram
  )
  await evalJs(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (view) view.dispatch({ selection: { anchor: 0 } })
    return true
  })()`)

  console.log('\n【1】点 Mermaid 卡片右上角「转为画布」图标')
  check(
    'Mermaid 卡片渲染完成并出现转换图标',
    await waitFor("document.querySelector('.cm-md-mermaid-ready .cm-md-mermaid-convert')", 20000)
  )
  check(
    '转换图标标题是「转为画布」',
    (await evalJs<string>(
      "document.querySelector('.cm-md-mermaid-convert')?.getAttribute('title') ?? ''"
    )) === '转为画布'
  )
  check(
    '点击转换图标',
    await evalJs<boolean>(`(() => {
      const btn = document.querySelector('.cm-md-mermaid-convert')
      if (!btn) return false
      btn.click()
      return true
    })()`)
  )
  check('iDraw 画布挂载完成', await waitForFrame())
  check(
    '不再弹出打开方式 / 名称输入框',
    await evalJs<boolean>(
      "document.querySelector('.ext-dialog-list') === null && document.querySelector('.ext-dialog-input') === null"
    )
  )
  check(
    '未命名画布标签已激活',
    await waitFor("document.querySelector('.tab-active .tab-title')?.textContent === '未命名.svg'", 8000)
  )
  check(
    '画布内已渲染转换出的 3 个可编辑节点',
    await waitForInFrame("document.querySelectorAll('.canvas-svg [data-idraw-node]').length === 3")
  )
  check('不是只读预览', await inFrame<boolean>("!document.querySelector('.canvas-readonly-img') && !!document.querySelector('.canvas-toolbar')"))

  const canvasFile = join(vault, '.assets', '流程图.svg')
  check('未手动保存前不创建画布文件', !existsSync(canvasFile), canvasFile)

  console.log('\n【2】手动保存后自动命名并替换 Mermaid 代码块')
  void service.executeCommand('idraw.canvas.save').catch(() => undefined)
  const created = await (async () => {
    const until = Date.now() + 12000
    while (Date.now() < until) {
      if (existsSync(canvasFile)) return true
      await sleep(80)
    }
    return false
  })()
  check('手动保存后自动命名为「流程图.svg」写入 .assets', created, canvasFile)
  const svg = created ? await readFile(canvasFile, 'utf8') : ''
  check('文件是标准 iDraw 画布', svg.includes('data-idraw-canvas="1"'))
  check(
    '节点/连线样式跟随深色主题(无填充 + 浅色描边文字)',
    svg.includes('fill="none"') &&
      svg.includes('stroke="#8f94a3"') &&
      svg.includes('fill="#ececf1"') &&
      !/<g data-idraw-node[\s\S]*?<rect[^>]*fill="#ffffff"/.test(svg)
  )
  check(
    '三个节点都被保留',
    (svg.match(/data-idraw-node="/g) ?? []).length === 3,
    String((svg.match(/data-idraw-node="/g) ?? []).length)
  )
  check(
    '节点形状 / 文字正确',
    svg.includes('data-idraw-shape="rect"') &&
      svg.includes('data-idraw-shape="diamond"') &&
      svg.includes('data-idraw-text="开始"') &&
      svg.includes('data-idraw-text="判断"') &&
      svg.includes('data-idraw-text="完成"')
  )
  check(
    '两条连线及标签保留',
    (svg.match(/data-idraw-edge="/g) ?? []).length === 2 &&
      svg.includes('data-idraw-label="是"')
  )
  check('画布标签标题更新为文件名', await waitFor("document.querySelector('.tab-active .tab-title')?.textContent === '流程图.svg'", 8000))

  console.log('\n【2.1】已有路径的画布编辑后自动保存')
  const beforeAutoSave = await readFile(canvasFile, 'utf8')
  const dragNodeDone = await inFrame<boolean>(`(() => {
    const surface = document.querySelector('.canvas-surface')
    const world = document.querySelector('.canvas-world')
    const node = document.querySelector('[data-idraw-node]')
    if (!surface || !world || !node) return false
    const m = /translate\\(([-\\d.]+) ([-\\d.]+)\\) scale\\(([-\\d.]+)\\)/.exec(world.getAttribute('transform'))
    const nm = /translate\\(([-\\d.]+) ([-\\d.]+)\\)/.exec(node.getAttribute('transform'))
    if (!m || !nm) return false
    const tx = +m[1], ty = +m[2], scale = +m[3]
    const box = node.getBBox()
    const r = surface.getBoundingClientRect()
    const x = r.left + tx + (+nm[1] + box.width / 2) * scale
    const y = r.top + ty + (+nm[2] + box.height / 2) * scale
    const fire = (type, px, py, buttons) => surface.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: px, clientY: py,
      button: 0, buttons, pointerId: 1, isPrimary: true, pointerType: 'mouse'
    }))
    fire('pointerdown', x, y, 1)
    fire('pointermove', x + 36 * scale, y + 18 * scale, 1)
    fire('pointerup', x + 36 * scale, y + 18 * scale, 0)
    return true
  })()`)
  check('拖动一个节点产生未保存修改', dragNodeDone)
  check(
    '停止编辑 1 秒后自动写回磁盘(无需手动保存)',
    await (async () => {
      const until = Date.now() + 6000
      while (Date.now() < until) {
        try {
          const now = await readFile(canvasFile, 'utf8')
          if (now !== beforeAutoSave && now.includes('data-idraw-node')) return true
        } catch {
          /* 写盘途中 */
        }
        await sleep(120)
      }
      return false
    })()
  )
  check(
    '自动保存后标签不再显示未保存圆点',
    await waitFor("!document.querySelector('.tab-active.tab-dirty')", 4000)
  )

  // 回归:上一次编辑排下的自动保存定时器不能在下一轮拖动中途 flush 掉手势
  const dragOne = await inFrame<boolean>(`(() => {
    const surface = document.querySelector('.canvas-surface')
    const world = document.querySelector('.canvas-world')
    const node = document.querySelector('[data-idraw-node]')
    if (!surface || !world || !node) return false
    const wm = /translate\\(([-\\d.]+) ([-\\d.]+)\\) scale\\(([-\\d.]+)\\)/.exec(world.getAttribute('transform'))
    const nm = /translate\\(([-\\d.]+) ([-\\d.]+)\\)/.exec(node.getAttribute('transform'))
    if (!wm || !nm) return false
    const tx = +wm[1], ty = +wm[2], scale = +wm[3]
    const box = node.getBBox()
    const r = surface.getBoundingClientRect()
    const x = r.left + tx + (+nm[1] + box.width / 2) * scale
    const y = r.top + ty + (+nm[2] + box.height / 2) * scale
    const fire = (type, px, py, buttons) => surface.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: px, clientY: py,
      button: 0, buttons, pointerId: 1, isPrimary: true, pointerType: 'mouse'
    }))
    fire('pointerdown', x, y, 1)
    fire('pointermove', x + 24 * scale, y + 12 * scale, 1)
    fire('pointerup', x + 24 * scale, y + 12 * scale, 0)
    return true
  })()`)
  check('回归准备:先提交一次拖动以排下自动保存', dragOne)
  await sleep(80)
  const holdStart = await inFrame<{ ok: boolean; startX: number; startY: number }>(`(() => {
    const surface = document.querySelector('.canvas-surface')
    const world = document.querySelector('.canvas-world')
    const node = document.querySelector('[data-idraw-node]')
    if (!surface || !world || !node) return { ok: false, startX: 0, startY: 0 }
    const wm = /translate\\(([-\\d.]+) ([-\\d.]+)\\) scale\\(([-\\d.]+)\\)/.exec(world.getAttribute('transform'))
    const nm = /translate\\(([-\\d.]+) ([-\\d.]+)\\)/.exec(node.getAttribute('transform'))
    if (!wm || !nm) return { ok: false, startX: 0, startY: 0 }
    const tx = +wm[1], ty = +wm[2], scale = +wm[3]
    const box = node.getBBox()
    const r = surface.getBoundingClientRect()
    const x = r.left + tx + (+nm[1] + box.width / 2) * scale
    const y = r.top + ty + (+nm[2] + box.height / 2) * scale
    const fire = (type, px, py, buttons) => surface.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: px, clientY: py,
      button: 0, buttons, pointerId: 1, isPrimary: true, pointerType: 'mouse'
    }))
    globalThis.__verifyHold = { surface, scale, x, y }
    fire('pointerdown', x, y, 1)
    fire('pointermove', x + 36 * scale, y + 18 * scale, 1)
    return { ok: true, startX: +nm[1], startY: +nm[2] }
  })()`)
  check('回归准备:按住第二个节点进入拖动', holdStart.ok)
  // 超过默认 1 秒自动保存间隔仍保持按住;旧逻辑会在这里被 rt.flush() 结束拖动
  await sleep(1450)
  const holdEnd = await inFrame<{ dx: number; dy: number }>(`(() => {
    const state = globalThis.__verifyHold
    const surface = document.querySelector('.canvas-surface')
    const node = document.querySelector('[data-idraw-node]')
    if (!state || !surface || !node) return { dx: 0, dy: 0 }
    const { scale, x, y } = state
    const fire = (type, px, py, buttons) => surface.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: px, clientY: py,
      button: 0, buttons, pointerId: 1, isPrimary: true, pointerType: 'mouse'
    }))
    fire('pointermove', x + 72 * scale, y + 36 * scale, 1)
    fire('pointerup', x + 72 * scale, y + 36 * scale, 0)
    const nm = /translate\\(([-\\d.]+) ([-\\d.]+)\\)/.exec(node.getAttribute('transform'))
    if (!nm) return { dx: 0, dy: 0 }
    return { dx: +nm[1] - ${holdStart.startX}, dy: +nm[2] - ${holdStart.startY} }
  })()`)
  check(
    '自动保存等待期间拖动不被打断',
    holdEnd.dx > 55 && holdEnd.dy > 27,
    JSON.stringify(holdEnd)
  )
  await sleep(150)
  await waitFor("!document.querySelector('.tab-active.tab-dirty')", 6000)

  // 主进程在保存完成后回原笔记把 Mermaid 代码块替换成图片引用
  await sleep(600)
  check('切回笔记', await clickTab('笔记'))
  check('编辑器可见', await waitFor("document.querySelector('.cm-content')", 8000))
  check(
    '文档里换成了图片引用',
    await (async () => {
      const until = Date.now() + 6000
      while (Date.now() < until) {
        const text = await evalJs<string>(
          "document.querySelector('.cm-content').cmTile.root.view.state.doc.toString()"
        )
        if (text.includes('![流程图](.assets/流程图.svg)') && !text.includes('```mermaid')) {
          return true
        }
        await sleep(100)
      }
      return false
    })(),
    await evalJs<string>("document.querySelector('.cm-content').cmTile.root.view.state.doc.toString()")
  )
  wc.send(IPC.MenuCommand, 'file:save')
  await sleep(900)
  const savedNote = await readFile(note, 'utf8')
  check('保存后磁盘文本同步', savedNote.includes('![流程图](.assets/流程图.svg)'), savedNote)
  check(
    '笔记里的画布图片加载出来',
    await waitFor(
      "[...document.querySelectorAll('.cm-md-image img')].some(img => decodeURIComponent(img.src || '').split(String.fromCharCode(92)).join('/').includes('.assets/流程图.svg') && img.complete && img.naturalWidth > 0)",
      8000
    )
  )

  const setSelectionAtText = (needle: string, delta: number): Promise<boolean> =>
    evalJs<boolean>(`(() => {
      const view = document.querySelector('.cm-content')?.cmTile?.root?.view
      if (!view) return false
      const text = view.state.doc.toString()
      const index = text.indexOf(${JSON.stringify(needle)})
      if (index < 0) return false
      view.dispatch({ selection: { anchor: index + ${delta} } })
      return true
    })()`)
  const clickTableCell = (): Promise<boolean> =>
    evalJs<boolean>(`(() => {
      const cell = document.querySelector('.cm-md-table-widget td, .cm-md-table-widget th')
      if (!cell) return false
      const rect = cell.getBoundingClientRect()
      const opts = {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        view: window
      }
      cell.dispatchEvent(new MouseEvent('mousedown', opts))
      window.dispatchEvent(new MouseEvent('mouseup', opts))
      return true
    })()`)
  const leaveTableCell = async (): Promise<void> => {
    await evalJs(`(() => {
      const cell = document.querySelector('.cm-md-table-cell-editing')
      if (cell) {
        // 隐藏窗口里单元格不一定真拿到焦点,blur 偶发不触发;用 Escape 结束编辑更确定
        cell.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
      }
      const active = document.activeElement
      if (active instanceof HTMLElement) active.blur()
      const view = document.querySelector('.cm-content')?.cmTile?.root?.view
      if (view) view.dispatch({ selection: { anchor: 0 } })
      return true
    })()`)
    await waitFor("!document.querySelector('.cm-md-table-cell-editing')", 2000)
    await sleep(120)
  }

  console.log('\n【2a】点击渲染图固定光标到路径末尾,点路径后空白不翻回渲染')
  const clickRenderedImage = (): Promise<boolean> =>
    evalJs<boolean>(`(() => {
      const img = document.querySelector('.cm-md-image img')
      if (!img) return false
      const rect = img.getBoundingClientRect()
      const x = rect.left + rect.width * 0.72
      const opts = {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: x,
        clientY: rect.top + rect.height * 0.4,
        view: window
      }
      img.dispatchEvent(new MouseEvent('mousedown', opts))
      return true
    })()`)
  const pathEnd = await evalJs<number>(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!view) return -1
    const text = view.state.doc.toString()
    const needle = '![流程图](.assets/流程图.svg)'
    return text.indexOf(needle) + needle.length
  })()`)
  check('渲染态点击图片', await clickRenderedImage())
  check('进入源码态', await waitFor("!document.querySelector('.cm-md-image')", 4000))
  check(
    '光标固定在路径末尾',
    await (async () => {
      const head = await evalJs<number>(
        "document.querySelector('.cm-content')?.cmTile?.root?.view?.state.selection.main.head ?? -1"
      )
      return head === pathEnd
    })(),
    `head=${await evalJs<number>("document.querySelector('.cm-content')?.cmTile?.root?.view?.state.selection.main.head ?? -1")} end=${pathEnd}`
  )
  // 像实际文档一样在图片语法后留一个尾随空格;光标先放在图片名称里,
  // 再点空格(括号后面)应落到路径末尾,而不是完全点不到或翻回渲染态
  await evalJs<boolean>(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!view) return false
    const text = view.state.doc.toString()
    const base = text.indexOf('![流程图](.assets/流程图.svg)')
    view.dispatch({
      changes: { from: ${pathEnd}, insert: ' ' },
      selection: { anchor: base + 2 }
    })
    return true
  })()`)
  await sleep(150)
  const trailingClick = await evalJs<{ pos: number; head: number } | null>(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!view) return null
    const a = view.coordsAtPos(${pathEnd})
    const b = view.coordsAtPos(${pathEnd} + 1)
    const x = Math.round(b.left - 1)
    const y = Math.round((a.top + a.bottom) / 2)
    const pos = view.posAtCoords({ x, y }) ?? -1
    const content = document.querySelector('.cm-content')
    const opts = {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: x,
      clientY: y,
      view: window
    }
    content.dispatchEvent(new MouseEvent('mousedown', opts))
    window.dispatchEvent(new MouseEvent('mouseup', opts))
    return { pos, head: -1 }
  })()`)
  check('点在括号后面的空格上', trailingClick !== null && trailingClick.pos > pathEnd, JSON.stringify(trailingClick))
  await sleep(150)
  check(
    '光标落到括号后面(路径末尾)且仍是源码态',
    (await evalJs<number>(
      "document.querySelector('.cm-content')?.cmTile?.root?.view?.state.selection.main.head ?? -1"
    )) === pathEnd &&
      (await waitFor("!document.querySelector('.cm-md-image')", 2000))
  )
  // 按住括号后面的空格往前(左)拖选名称:不能被“保护点击”拦成拖不动
  const tailDragPoints = await evalJs<{
    from: { x: number; y: number }
    to: { x: number; y: number }
  } | null>(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!view) return null
    const text = view.state.doc.toString()
    const base = text.indexOf('![流程图](.assets/流程图.svg)')
    if (base < 0) return null
    const a = view.coordsAtPos(base + 2)
    const b = view.coordsAtPos(${pathEnd} + 1)
    return {
      from: { x: Math.round(b.left - 1), y: Math.round((b.top + b.bottom) / 2) },
      to: { x: Math.round(a.left + 2), y: Math.round((a.top + a.bottom) / 2) }
    }
  })()`)
  check('找得到从括号后往左拖选的坐标', tailDragPoints !== null, JSON.stringify(tailDragPoints))
  if (tailDragPoints) {
    const tailMouse = (type: string, x: number, y: number, buttons: number): Promise<boolean> =>
      evalJs<boolean>(`
        (() => {
          const target = ${JSON.stringify(type)} === 'mousedown'
            ? document.querySelector('.cm-content')
            : document
          target?.dispatchEvent(new MouseEvent(${JSON.stringify(type)}, {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: ${x},
            clientY: ${y},
            button: 0,
            buttons: ${buttons}
          }))
          return true
        })()`)
    await tailMouse('mousedown', tailDragPoints.from.x, tailDragPoints.from.y, 1)
    await sleep(80)
    await tailMouse('mousemove', tailDragPoints.to.x, tailDragPoints.to.y, 1)
    await sleep(250)
    check(
      '按住括号后面往左拖选途中不翻回渲染态',
      await evalJs<boolean>("!document.querySelector('.cm-md-image')")
    )
    await tailMouse('mouseup', tailDragPoints.to.x, tailDragPoints.to.y, 0)
    await sleep(250)
    check(
      '按住括号后面往左可以选中图片名称',
      await evalJs<boolean>(`(() => {
        const view = document.querySelector('.cm-content')?.cmTile?.root?.view
        if (!view) return false
        const range = view.state.selection.main
        return view.state.sliceDoc(range.from, range.to).includes('流程图')
      })()`)
    )
    check(
      '括号后拖选松开后仍保持源码态',
      await evalJs<boolean>("!document.querySelector('.cm-md-image')")
    )
  }
  await evalJs<boolean>(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!view) return false
    view.dispatch({
      changes: { from: ${pathEnd}, to: ${pathEnd} + 1, insert: '' },
      selection: { anchor: ${pathEnd} }
    })
    return true
  })()`)
  await sleep(120)

  console.log('\n【2a-2】源码态拖选图片名称时保持源码态')
  const imageDragPoints = await evalJs<{
    start: { x: number; y: number }
    end: { x: number; y: number }
    tail: { x: number; y: number }
  } | null>(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!view) return null
    const text = view.state.doc.toString()
    const needle = '![流程图](.assets/流程图.svg)'
    const base = text.indexOf(needle)
    if (base < 0) return null
    const a = view.coordsAtPos(base + 2)
    const b = view.coordsAtPos(base + 5)
    const tail = view.coordsAtPos(base + needle.length)
    return {
      start: { x: Math.round(a.left + 2), y: Math.round((a.top + a.bottom) / 2) },
      end: { x: Math.round(b.left + 2), y: Math.round((b.top + b.bottom) / 2) },
      tail: { x: Math.round(tail.right + 1), y: Math.round((tail.top + tail.bottom) / 2) }
    }
  })()`)
  check('找得到图片名称的拖选坐标', imageDragPoints !== null, JSON.stringify(imageDragPoints))
  if (imageDragPoints) {
    const dragMouse = (type: string, x: number, y: number, buttons: number): Promise<boolean> =>
      evalJs<boolean>(`
        (() => {
          const target = ${JSON.stringify(type)} === 'mousedown'
            ? document.querySelector('.cm-content')
            : document
          target?.dispatchEvent(new MouseEvent(${JSON.stringify(type)}, {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: ${x},
            clientY: ${y},
            button: 0,
            buttons: ${buttons}
          }))
          return true
        })()`)
    await dragMouse('mousedown', imageDragPoints.start.x, imageDragPoints.start.y, 1)
    await sleep(80)
    await dragMouse('mousemove', imageDragPoints.end.x, imageDragPoints.end.y, 1)
    await sleep(300)
    check(
      '拖选图片名称途中不翻回渲染态',
      await evalJs<boolean>("!document.querySelector('.cm-md-image')")
    )
    await dragMouse('mouseup', imageDragPoints.end.x, imageDragPoints.end.y, 0)
    await sleep(300)
    const selectedName = await evalJs<boolean>(`(() => {
      const view = document.querySelector('.cm-content')?.cmTile?.root?.view
      if (!view) return false
      const range = view.state.selection.main
      return view.state.sliceDoc(range.from, range.to).includes('流程图')
    })()`)
    check('拖选可以选中图片名称', selectedName)
    check(
      '松开后仍保持源码态',
      await evalJs<boolean>("!document.querySelector('.cm-md-image')")
    )

    // 从路径末尾（右括号后面）按下往左拖选名称：边界点不能被当作“尾部空白”拦掉
    await dragMouse('mousedown', imageDragPoints.tail.x, imageDragPoints.tail.y, 1)
    await sleep(80)
    await dragMouse('mousemove', imageDragPoints.start.x, imageDragPoints.start.y, 1)
    await sleep(300)
    check(
      '从路径末尾往左拖选途中不翻回渲染态',
      await evalJs<boolean>("!document.querySelector('.cm-md-image')")
    )
    await dragMouse('mouseup', imageDragPoints.start.x, imageDragPoints.start.y, 0)
    await sleep(300)
    check(
      '从路径末尾往左也能选中图片名称',
      await evalJs<boolean>(`(() => {
        const view = document.querySelector('.cm-content')?.cmTile?.root?.view
        if (!view) return false
        const range = view.state.selection.main
        return view.state.sliceDoc(range.from, range.to).includes('流程图')
      })()`)
    )
    check(
      '反向拖选松开后仍保持源码态',
      await evalJs<boolean>("!document.querySelector('.cm-md-image')")
    )
  }

  console.log('\n【2b】渲染态图片行不显示行首加号')
  await evalJs<boolean>(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!view) return false
    view.dispatch({ selection: { anchor: ${pathEnd} + 1 } })
    return true
  })()`)
  check('图片进入渲染态', await waitFor("document.querySelector('.cm-md-image img')", 4000))
  await sleep(200)
  check(
    '渲染态图片行左侧没有加号',
    await evalJs<boolean>("document.querySelector('.line-plus') === null")
  )

  console.log('\n【2c】渲染态图片/画布悬浮滚轮缩放')
  check(
    '渲染态图片加载完成',
    await waitFor("document.querySelector('.cm-md-image.cm-md-image-loaded img')", 5000)
  )
  const zoomIn = await evalJs<{
    prevented: boolean
    beforeW: number
    beforeH: number
    afterW: number
    afterH: number
    beforeLeft: number
    beforeTop: number
    afterLeft: number
    afterTop: number
    beforeWrapH: number
    afterWrapH: number
    inlineWidth: string
    computedTransform: string
    zooming: boolean
    badge: string
    scrollBefore: number
    scrollAfter: number
  } | null>(`(() => {
    const wrap = document.querySelector('.cm-md-image')
    const img = wrap?.querySelector('img')
    if (!wrap || !img) return null
    const before = img.getBoundingClientRect()
    const beforeWrap = wrap.getBoundingClientRect()
    const beforeW = img.offsetWidth
    const beforeH = img.offsetHeight
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    const scroller = view?.scrollDOM
    const scrollBefore = scroller?.scrollTop ?? 0
    const event = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: -220,
      deltaMode: 0,
      clientX: before.left + before.width * 0.3,
      clientY: before.top + before.height * 0.4
    })
    img.dispatchEvent(event)
    const after = img.getBoundingClientRect()
    const afterWrap = wrap.getBoundingClientRect()
    return {
      prevented: event.defaultPrevented,
      beforeW,
      beforeH,
      afterW: img.offsetWidth,
      afterH: img.offsetHeight,
      beforeLeft: before.left,
      beforeTop: before.top,
      afterLeft: after.left,
      afterTop: after.top,
      beforeWrapH: beforeWrap.height,
      afterWrapH: afterWrap.height,
      inlineWidth: img.style.width,
      computedTransform: getComputedStyle(img).transform,
      zooming: wrap.classList.contains('cm-md-image-zooming'),
      badge: wrap.querySelector('.cm-md-image-zoom-badge')?.textContent ?? '',
      scrollBefore,
      scrollAfter: scroller?.scrollTop ?? 0
    }
  })()`)
  check(
    '悬浮滚轮按实际渲染尺寸等比放大画布',
    zoomIn !== null &&
      zoomIn.prevented &&
      zoomIn.zooming &&
      zoomIn.inlineWidth.endsWith('px') &&
      zoomIn.computedTransform === 'none' &&
      zoomIn.afterW > 0 &&
      zoomIn.afterH > 0,
    JSON.stringify(zoomIn)
  )
  check(
    '放大后是布局尺寸变化(正文让位),不是 transform 叠层',
    zoomIn !== null &&
      zoomIn.computedTransform === 'none' &&
      zoomIn.afterWrapH > zoomIn.beforeWrapH + 1,
    JSON.stringify(zoomIn)
  )
  check(
    '缩放以左上角为准',
    zoomIn !== null &&
      Math.abs(zoomIn.afterLeft - zoomIn.beforeLeft) < 1.5 &&
      Math.abs(zoomIn.afterTop - zoomIn.beforeTop) < 1.5,
    JSON.stringify(zoomIn)
  )
  const beforeRatio = zoomIn ? zoomIn.beforeW / zoomIn.beforeH : 0
  const afterRatio = zoomIn ? zoomIn.afterW / zoomIn.afterH : 0
  check(
    '放大后宽高比保持不变并显示百分比',
    zoomIn !== null &&
      Math.abs(afterRatio - beforeRatio) < 0.02 &&
      /^\d+%$/.test(zoomIn.badge),
    JSON.stringify({ beforeRatio, afterRatio, zoomIn })
  )
  const zoomOut = await evalJs<{
    w: number
    h: number
    badge: string
  } | null>(`(() => {
    const wrap = document.querySelector('.cm-md-image')
    const img = wrap?.querySelector('img')
    if (!wrap || !img) return null
    img.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: 120,
      deltaMode: 0,
      clientX: img.getBoundingClientRect().left + 20,
      clientY: img.getBoundingClientRect().top + 20
    }))
    return {
      w: img.offsetWidth,
      h: img.offsetHeight,
      badge: wrap.querySelector('.cm-md-image-zoom-badge')?.textContent ?? ''
    }
  })()`)
  check(
    '继续滚动可以等比缩小',
    zoomOut !== null &&
      zoomIn !== null &&
      zoomOut.w < zoomIn.afterW &&
      zoomOut.h < zoomIn.afterH &&
      zoomOut.w > zoomIn.beforeW &&
      Math.abs(zoomOut.w / zoomOut.h - beforeRatio) < 0.02,
    JSON.stringify({ zoomIn, zoomOut })
  )

  // 鼠标移出:不是恢复 100%,而是把当前宽度写进 Markdown `{width=...}` 并立即写盘
  await evalJs<boolean>(`(() => {
    const wrap = document.querySelector('.cm-md-image')
    if (!wrap) return false
    wrap.dispatchEvent(new MouseEvent('mouseleave'))
    return true
  })()`)
  check(
    '缩放宽度写回 Markdown 属性',
    await waitFor(
      "/\\{width=\\d+\\}/.test(document.querySelector('.cm-content')?.cmTile?.root?.view?.state.doc.toString() ?? '')",
      4000
    )
  )
  const persistedWidth = await evalJs<number>(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    const text = view?.state.doc.toString() ?? ''
    return Number(/\\{width=(\\d+)\\}/.exec(text)?.[1] ?? 0)
  })()`)
  check('写回的宽度是缩放后的实际宽度', persistedWidth > 0 && zoomOut !== null && Math.abs(persistedWidth - zoomOut.w) <= 2, JSON.stringify({ persistedWidth, zoomOut }))
  let diskHasWidth = false
  {
    const until = Date.now() + 5000
    while (Date.now() < until) {
      try {
        if ((await readFile(note, 'utf8')).includes(`{width=${persistedWidth}}`)) {
          diskHasWidth = true
          break
        }
      } catch {
        /* 文件正在写入 */
      }
      await sleep(100)
    }
  }
  check('缩放尺寸已直接落到磁盘', diskHasWidth, `width=${persistedWidth}`)
  check(
    '移出后仍保持缩放后的大小',
    (await waitFor("document.querySelector('.cm-md-image.cm-md-image-loaded img')", 5000)) &&
      (await (async () => {
        const state = await evalJs<{
          w: number
          h: number
          sized: boolean
          zooming: boolean
          badge: string
        } | null>(`(() => {
          const wrap = document.querySelector('.cm-md-image')
          const img = wrap?.querySelector('img')
          if (!wrap || !img) return null
          return {
            w: img.offsetWidth,
            h: img.offsetHeight,
            sized: wrap.classList.contains('cm-md-image-sized'),
            zooming: wrap.classList.contains('cm-md-image-zooming'),
            badge: wrap.querySelector('.cm-md-image-zoom-badge')?.textContent ?? ''
          }
        })()`)
        return (
          state !== null &&
          zoomOut !== null &&
          Math.abs(state.w - zoomOut.w) <= 2 &&
          Math.abs(state.h - zoomOut.h) <= 2 &&
          state.sized &&
          !state.zooming &&
          state.badge === ''
        )
      })())
  )

  // 源码态能看到持久化属性;再次渲染 / 重新打开都会沿用这个宽度
  await evalJs<boolean>(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!view) return false
    const base = view.state.doc.toString().indexOf('![流程图]')
    if (base < 0) return false
    view.dispatch({ selection: { anchor: base + 2 } })
    return true
  })()`)
  check(
    '源码态可以看到尺寸属性',
    (await waitFor("!document.querySelector('.cm-md-image')", 4000)) &&
      (await evalJs<boolean>(
        `/\\{width=${persistedWidth}\\}/.test(document.querySelector('.cm-content')?.textContent ?? '')`
      ))
  )
  await evalJs<boolean>(`(() => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!view) return false
    view.dispatch({ selection: { anchor: 0 } })
    return true
  })()`)
  check(
    '重新渲染仍保持缩放后的尺寸',
    (await waitFor("document.querySelector('.cm-md-image.cm-md-image-loaded img')", 5000)) &&
      (await evalJs<boolean>(`(() => {
        const img = document.querySelector('.cm-md-image img')
        return !!img && img.offsetWidth === ${persistedWidth}
      })()`))
  )

  console.log('\n【2d】外部保存画布实时回显 + 旧文件白边描边清理')
  const canvasOnDisk = await readFile(canvasFile, 'utf8')
  check(
    '新保存的 SVG 不再写死边标签白色描边',
    !/<text\b[^>]*\bdata-idraw-edge-label="[^"]*"[^>]*\sstroke="#ffffff"/.test(canvasOnDisk),
    canvasOnDisk.match(/<text\b[^>]*data-idraw-edge-label[^>]*>/)?.[0] ?? ''
  )
  const oldStyleSvg = canvasOnDisk.replace(
    /<text\b([^>]*\bdata-idraw-edge-label="[^"]*"[^>]*)>/,
    '<text$1 stroke="#ffffff" stroke-width="4" paint-order="stroke" stroke-linejoin="round">'
  )
  const previewSvg = fitCanvasPreview(Buffer.from(oldStyleSvg, 'utf8'))?.toString('utf8') ?? ''
  check(
    '旧画布预览会剥掉边标签白色描边',
    oldStyleSvg.includes('stroke="#ffffff"') &&
      previewSvg.includes('data-idraw-edge-label') &&
      !/<text\b[^>]*\bdata-idraw-edge-label="[^"]*"[^>]*\sstroke=/.test(previewSvg) &&
      previewSvg.includes('data-idraw-label="是"'),
    previewSvg.match(/<text\b[^>]*data-idraw-edge-label[^>]*>/)?.[0] ?? ''
  )
  const beforeReloadSrc = await evalJs<string>(
    "document.querySelector('.cm-md-image img')?.src ?? ''"
  )
  const modifiedCanvas = oldStyleSvg.replace(
    /data-idraw-fit="[^"]*"/,
    'data-idraw-fit="20 20 800 300"'
  )
  await writeFile(canvasFile, modifiedCanvas, 'utf8')
  check(
    'iDraw 保存画布后不切源码态也能实时刷新文档内图片',
    await waitFor(
      `(() => {
        const img = document.querySelector('.cm-md-image img')
        return !!img && img.complete && img.naturalWidth === 800 && img.src !== ${JSON.stringify(beforeReloadSrc)}
      })()`,
      6000
    ),
    await evalJs<string>("document.querySelector('.cm-md-image img')?.src ?? ''")
  )
  await writeFile(canvasFile, canvasOnDisk, 'utf8')
  await waitFor(
    "(() => { const img = document.querySelector('.cm-md-image img'); return !!img && img.complete && img.naturalWidth !== 800 })()",
    4000
  )

  console.log('\n【3】点开画布源码后再点表格,画布恢复渲染')
  check('从渲染态点击图片', await clickRenderedImage())
  check('图片源码态出现', await waitFor("!document.querySelector('.cm-md-image')", 4000))
  check('点击表格单元格', await clickTableCell())
  check('单元格进入编辑态', await waitFor("document.querySelector('.cm-md-table-cell-editing')", 4000))
  check(
    '画布图片恢复渲染',
    await waitFor(
      "[...document.querySelectorAll('.cm-md-image img')].some(img => img.complete && img.naturalWidth > 0)",
      5000
    )
  )

  console.log('\n【4】同样场景:公式块 / 行内代码 / 任务复选框')
  await leaveTableCell()
  check(
    '光标移进公式块源码,公式退回源码',
    (await setSelectionAtText('a^2', 1)) &&
      (await waitFor("document.querySelectorAll('.katex').length === 1", 4000))
  )
  check('再次点击表格', await clickTableCell())
  check('单元格进入编辑态', await waitFor("document.querySelector('.cm-md-table-cell-editing')", 4000))
  check(
    '公式块恢复渲染',
    await waitFor("document.querySelectorAll('.katex').length === 2", 5000)
  )

  await leaveTableCell()
  check(
    '光标移进行内代码,反引号显形',
    (await setSelectionAtText('\`code\`', 2)) &&
      (await waitFor(
        "document.querySelector('.cm-content')?.textContent?.includes('\`code\`')",
        4000
      ))
  )
  check('再点表格', await clickTableCell())
  check(
    '行内代码反引号重新隐藏',
    await waitFor(
      "!document.querySelector('.cm-content')?.textContent?.includes('\`code\`')",
      5000
    )
  )

  await leaveTableCell()
  check('光标移进画布源码', await setSelectionAtText('![流程图]', 2))
  check('图片退回源码', await waitFor("!document.querySelector('.cm-md-image')", 4000))
  check(
    '点击任务复选框',
    await evalJs<boolean>(`(() => {
      const box = document.querySelector('.cm-md-checkbox')
      if (!box) return false
      box.click()
      return true
    })()`)
  )
  check(
    '点复选框后画布也恢复渲染',
    await waitFor(
      "[...document.querySelectorAll('.cm-md-image img')].some(img => img.complete && img.naturalWidth > 0)",
      5000
    )
  )

  await setSelectionAtText('![流程图]', 2)
  await waitFor("!document.querySelector('.cm-md-image')", 4000)
  const transitionProbe = await evalJs<string>(`new Promise(resolve => {
    const view = document.querySelector('.cm-content')?.cmTile?.root?.view
    if (!view) return resolve('no-view')
    const samples = []
    const sample = tag => {
      const img = document.querySelector('.cm-md-image img')
      const wrap = document.querySelector('.cm-md-image')
      const rect = wrap?.getBoundingClientRect()
      samples.push({
        tag,
        t: Math.round(performance.now()),
        has: !!img,
        complete: img?.complete ?? null,
        nw: img?.naturalWidth ?? null,
        nh: img?.naturalHeight ?? null,
        w: rect ? Math.round(rect.width) : null,
        h: rect ? Math.round(rect.height) : null,
        src: img?.getAttribute('src')?.slice(-12) ?? null
      })
    }
    sample('before')
    view.dispatch({ selection: { anchor: 0 } })
    sample('sync')
    // 不用 requestAnimationFrame 等下一帧:隐藏验收窗口偶发被合成器挂起,
    // rAF 可能永远不触发;定时器采样同样能确认占位尺寸是否稳定。
    setTimeout(() => {
      sample('raf0')
      resolve(JSON.stringify(samples))
    }, 150)
  })`)
  const probeSamples = JSON.parse(transitionProbe) as Array<{
    tag: string
    w: number | null
    h: number | null
  }>
  const syncFrame = probeSamples.find(item => item.tag === 'sync')
  const settledFrame = probeSamples.find(item => item.tag === 'raf0')
  check(
    '源码态切回渲染态的第一帧已按缓存尺寸占位(不塌陷闪烁)',
    !!syncFrame &&
      !!settledFrame &&
      (syncFrame.w ?? 0) > 0 &&
      syncFrame.w === settledFrame.w &&
      syncFrame.h === settledFrame.h,
    transitionProbe
  )

  await shutdownExtensions()
  console.log(`\n${pass} 通过 / ${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

void main().catch(err => {
  console.error(err)
  app.exit(1)
})
