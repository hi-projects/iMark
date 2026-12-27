/**
 * 验收:iDraw 拖动连线线段时,没有其它可对齐对象时不出现「纯网格吸附」。
 *
 * 画布只有一条带手动折点的正交连线,把其中一节水平线段拖到接近网格线(20px)
 * 的位置:位移应保持精细(落在指针位置),不能被网格线吸走,也不显示参考线。
 *
 * 跑法(先 `npm run build`):
 *   IMARK_VERIFY_HIDDEN=1 node verify/run.mjs idraw-segment-snap
 */

import { app, BrowserWindow, dialog, protocol, type WebFrameMain } from 'electron'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IPC } from '../src/shared/ipc-channels'
import { EXTENSION_WEBVIEW_SCHEME } from '../src/shared/extensionProtocol'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { registerExtensionWebviewProtocol } from '../src/main/extensions/webviewProtocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { createMainWindow } from '../src/main/window'
import { ensureBundledProvisioned } from '../src/main/market/bundled'
import { initExtensions } from '../src/main/extensions/service'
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

const DIAGRAM_SVG = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000" viewBox="0 0 1600 1000" data-idraw-canvas="1" data-idraw-version="1" data-idraw-fit="60 60 700 540">
  <defs>
    <marker id="idraw-arrow-4b5563-9" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto" markerUnits="strokeWidth">
      <path d="M0,0 L8,4.5 L0,9 z" fill="#4b5563"/>
    </marker>
  </defs>
  <rect data-idraw-page="1" x="0" y="0" width="1600" height="1000" fill="#ffffff"/>
  <g data-idraw-layer="edges">
    <path data-idraw-edge="e1" data-idraw-from-node="n1" data-idraw-from-anchor="e" data-idraw-to-node="n2" data-idraw-to-anchor="w" data-idraw-routing="orthogonal" data-idraw-arrow="end" data-idraw-waypoints="300,130 300,300 500,300" d="M 220 130 L 300 130 L 300 300 L 500 300 L 500 530 L 600 530" fill="none" stroke="#4b5563" stroke-width="1.5" marker-end="url(#idraw-arrow-4b5563-9)"/>
  </g>
  <g data-idraw-layer="nodes">
    <g data-idraw-node="n1" data-idraw-shape="rect" data-idraw-x="100" data-idraw-y="100" data-idraw-w="120" data-idraw-h="60" data-idraw-align="center" data-idraw-valign="middle" transform="translate(100 100)">
      <rect width="120" height="60" fill="#ffffff" stroke="#4b5563" stroke-width="1.5"/>
      <text x="60" y="30" text-anchor="middle" font-family="'Segoe UI', sans-serif" font-size="14" fill="#1f2328" data-idraw-text="A"><tspan x="60" y="30">A</tspan></text>
    </g>
    <g data-idraw-node="n2" data-idraw-shape="rect" data-idraw-x="600" data-idraw-y="500" data-idraw-w="120" data-idraw-h="60" data-idraw-align="center" data-idraw-valign="middle" transform="translate(600 500)">
      <rect width="120" height="60" fill="#ffffff" stroke="#4b5563" stroke-width="1.5"/>
      <text x="60" y="30" text-anchor="middle" font-family="'Segoe UI', sans-serif" font-size="14" fill="#1f2328" data-idraw-text="B"><tspan x="60" y="30">B</tspan></text>
    </g>
  </g>
</svg>
`

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    console.error('拒绝运行：必须带 --user-data-dir')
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
  await mkdir(join(vault, '.assets'), { recursive: true })
  await writeFile(note, '# 图表\n\n![](.assets/diagram.svg)\n', 'utf8')
  await writeFile(join(vault, '.assets', 'diagram.svg'), DIAGRAM_SVG, 'utf8')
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
  async function waitFor(code: string, ms = 12000): Promise<boolean> {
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
  async function waitForInFrame(code: string, ms = 12000): Promise<boolean> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      try {
        const target = frame()
        if (target && (await target.executeJavaScript(code, true))) return true
      } catch {
        /* frame 还在加载 */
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

  check('笔记已加载', await waitFor("document.querySelector('.cm-content')"))
  check(
    '画布图像右上角出现「在画布中打开」',
    await waitFor("[...document.querySelectorAll('.cm-md-image')].some(el => el.querySelector('.cm-md-svg-edit'))")
  )
  check(
    '点「在画布中打开」',
    await evalJs<boolean>(`(() => {
      const btn = [...document.querySelectorAll('.cm-md-image')]
        .map(el => el.querySelector('.cm-md-svg-edit'))
        .find(Boolean)
      if (!btn) return false
      btn.click()
      return true
    })()`)
  )
  check('iDraw 画布挂载完成', await waitForInFrame("!!document.querySelector('.canvas-pane')"))
  check(
    '画布渲染出 2 个节点与 1 条连线',
    await waitForInFrame(
      "document.querySelectorAll('.canvas-svg [data-idraw-node]').length === 2 && !!document.querySelector('.canvas-svg [data-idraw-edge]')"
    )
  )

  const drag = await inFrame<{
    ok: boolean
    reason?: string
    guidesDuring: number
    segBefore: number | null
    segAfter: number | null
    pathAfter: string
  }>(`(() => {
    const surface = document.querySelector('.canvas-surface')
    const world = document.querySelector('.canvas-world')
    const edge = document.querySelector('.canvas-svg [data-idraw-edge]')
    if (!surface || !world || !edge) return { ok: false, reason: 'missing-dom', guidesDuring: 0, segBefore: null, segAfter: null, pathAfter: '' }
    const wm = /translate\\(([-\\d.]+) ([-\\d.]+)\\) scale\\(([-\\d.]+)\\)/.exec(world.getAttribute('transform') || '')
    if (!wm) return { ok: false, reason: 'no-world', guidesDuring: 0, segBefore: null, segAfter: null, pathAfter: '' }
    const tx = +wm[1], ty = +wm[2], scale = +wm[3]
    const parse = el => {
      const nums = (el.getAttribute('d') || '').match(/-?\\d+(?:\\.\\d+)?/g)?.map(Number) ?? []
      const pts = []
      for (let i = 0; i + 1 < nums.length; i += 2) pts.push({ x: nums[i], y: nums[i + 1] })
      return pts
    }
    const pts = parse(edge)
    // 目标:手动折点里 y=300 的那节水平线段(中点 400,300)
    let seg = null
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1]
      if (Math.abs(a.y - b.y) < 0.5 && Math.abs(a.y - 300) < 0.5 && Math.abs(b.x - a.x) > 50) {
        seg = { y: a.y, mid: { x: (a.x + b.x) / 2, y: a.y } }
        break
      }
    }
    if (!seg) return { ok: false, reason: 'no-segment', guidesDuring: 0, segBefore: null, segAfter: null, pathAfter: '' }
    const sr = surface.getBoundingClientRect()
    const toClient = (x, y) => ({ x: sr.left + tx + x * scale, y: sr.top + ty + y * scale })
    const start = toClient(seg.mid.x, seg.mid.y)
    // 向上拖 24 个世界单位:目标 y=276,最近的网格线是 280(差 4,在旧吸附阈值内),
    // 但附近没有任何节点/连线可对齐。旧实现会被吸到 280,新实现应停在 276。
    const targetY = 276
    const end = toClient(seg.mid.x, targetY)
    const fire = (type, px, py, buttons) => surface.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: px, clientY: py,
      button: 0, buttons, pointerId: 1, isPrimary: true, pointerType: 'mouse'
    }))
    fire('pointerdown', start.x, start.y, 1)
    fire('pointermove', end.x, end.y, 1)
    const guidesDuring = document.querySelectorAll('.canvas-guide').length
    fire('pointerup', end.x, end.y, 0)
    const edgeAfter = document.querySelector('.canvas-svg [data-idraw-edge]')
    const ptsAfter = edgeAfter ? parse(edgeAfter) : []
    let segAfter = null
    for (let i = 0; i + 1 < ptsAfter.length; i++) {
      const a = ptsAfter[i], b = ptsAfter[i + 1]
      if (Math.abs(a.y - b.y) < 0.5 && Math.abs(b.x - a.x) > 50 && Math.abs(a.y - 300) > 1 && a.y > 150 && a.y < 450) {
        segAfter = a.y
        break
      }
    }
    return {
      ok: edgeAfter !== null,
      guidesDuring,
      segBefore: seg.y,
      segAfter,
      pathAfter: edgeAfter?.getAttribute('d') ?? ''
    }
  })()`)

  check('线段拖动成功', drag.ok, JSON.stringify(drag))
  check('拖动过程中不出现网格参考线', drag.guidesDuring === 0, JSON.stringify(drag))
  check(
    '没有其它可对齐对象时保持精细移动(不被网格线吸到 280)',
    drag.segAfter !== null && Math.abs(drag.segAfter - 276) < 0.05,
    JSON.stringify(drag)
  )

  console.log(`\n${pass} 通过 / ${fail} 失败`)
  app.exit(fail > 0 ? 1 : 0)
}

void main().catch(err => {
  console.error(err)
  app.exit(1)
})
