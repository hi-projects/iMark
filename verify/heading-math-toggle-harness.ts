/**
 * 回归:标题里带行内公式时,光标进入 / 离开标题(源码态 ↔ 渲染态切换)不能让
 * 后文位置变化。
 *
 * 症状:在 `## 1、$L_T$` 上点一下,公式从 KaTeX 渲染态翻成源码态,下面正文
 * 整体上下移动。根因是 KaTeX 的 `.katex` 自带 line-height: 1.2(相对 1.21em
 * 字号),在标题(字号 1.2727em、行高 1.4)里比正文行盒还高,渲染态把整行
 * 撑高约 3px;切回源码态又缩回去。
 *
 *   A 光标在后文:记录标题行高与后文位置(基准);
 *   B 点标题文字(露出 `##`):基准不变;
 *   C 点行内公式(公式翻源码):基准不变;
 *   D 来回切换三次:不累积漂移。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs heading-math-toggle
 */

import { app, BrowserWindow, protocol } from 'electron'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { loadSettings } from '../src/main/settings'
import { initExtensions } from '../src/main/extensions/service'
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

interface Snapshot {
  scrollTop: number
  headLine: number
  heading: { top: number; docTop: number; height: number; text: string } | null
  after: { top: number; docTop: number; height: number; text: string } | null
  inlineMath: { top: number; height: number; lineHeight: string } | null
}

async function main(): Promise<void> {
  await app.whenReady()
  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  const note = join(vault, '标题公式.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  // 取真实文档里能复现的那一段:标题行内公式 + 后续正文,篇幅足够小、不用滚动
  await writeFile(
    note,
    [
      '# 二、训练网络',
      '下面逐项拆解损失函数中的三部分。',
      '',
      '## 1、$L_T$',
      '',
      '尽管加噪过程的$\\beta_t$可以学习（如VAE中），论文中将其设置为固定值。',
      ''
    ].join('\n'),
    'utf8'
  )
  await writeFile(
    join(ud, 'settings.json'),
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
        editorFontSizeVersion: 2,
        lineSpace: 1,
        listLineSpace: 1,
        quoteLineSpace: 1,
        mathLineSpace: 1,
        codeLineSpace: 1,
        pairGaps: {
          'body-body': 1,
          'body-heading': 1.8,
          'heading-body': 1.3,
          'body-math': 1,
          'math-body': 1.9
        }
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
  const win = createMainWindow(settings)
  win.setContentSize(1200, 800)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1600)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const view = `document.querySelector('.cm-content').cmTile.root.view`

  const targets = await evalJs<{ title: number; after: number }>(`
    (() => {
      const v = ${view}
      const doc = v.state.doc
      for (let n = 1; n <= doc.lines; n++) {
        const line = doc.line(n)
        if (line.text.includes('$L_T$')) {
          const title = line.from + line.text.indexOf('1、') + 1
          let after = 0
          for (let m = n + 1; m <= doc.lines; m++) {
            if (/\\S/.test(doc.line(m).text)) { after = doc.line(m).from; break }
          }
          return { title, after }
        }
      }
      return { title: 0, after: 0 }
    })()`)
  if (!targets.after) {
    console.log('文档里没有找到目标标题 / 后续正文')
    app.exit(2)
    return
  }

  const setSel = async (anchor: number): Promise<void> => {
    await evalJs(`(() => {
      const v = ${view}
      v.dispatch({ selection: { anchor: ${anchor} } })
      v.focus()
      return true
    })()`)
    await sleep(350)
  }

  const clickPoint = async (x: number, y: number): Promise<void> => {
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    await sleep(450)
  }

  /** 点标题文字(露出 `##`,公式仍是渲染态) */
  const clickTitle = async (): Promise<void> => {
    const p = await evalJs<{ x: number; y: number }>(`
      (() => {
        const v = ${view}
        const c = v.coordsAtPos(${targets.title})
        return { x: Math.round(c.left + 1), y: Math.round((c.top + c.bottom) / 2) }
      })()`)
    await clickPoint(p.x, p.y)
  }

  /** 点渲染态的行内公式(翻成源码态) */
  const clickInlineMath = async (): Promise<void> => {
    const p = await evalJs<{ x: number; y: number } | null>(`
      (() => {
        const el = document.querySelector('.cm-line.cm-md-h2 .cm-md-math-inline')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`)
    if (!p) throw new Error('找不到渲染态的行内公式 widget')
    await clickPoint(p.x, p.y)
  }

  const snap = (): Promise<Snapshot> =>
    evalJs(`
      (() => {
        const v = ${view}
        const scrollTop = v.scrollDOM.scrollTop
        const lines = [...v.contentDOM.querySelectorAll('.cm-line')]
        const box = el => {
          const r = el.getBoundingClientRect()
          return {
            top: Math.round(r.top * 100) / 100,
            docTop: Math.round((r.top + scrollTop) * 100) / 100,
            height: Math.round(r.height * 100) / 100
          }
        }
        const headingEl = lines.find(el => el.className.includes('cm-md-h2') && (el.textContent || '').includes('1、'))
        const afterEl = lines.find(el => (el.textContent || '').startsWith('尽管'))
        const mathEl = headingEl ? headingEl.querySelector('.cm-md-math-inline') : null
        return {
          scrollTop: Math.round(scrollTop * 100) / 100,
          headLine: v.state.doc.lineAt(v.state.selection.main.head).number,
          heading: headingEl ? { ...box(headingEl), text: (headingEl.textContent || '').slice(0, 20) } : null,
          after: afterEl ? { ...box(afterEl), text: (afterEl.textContent || '').slice(0, 20) } : null,
          inlineMath: mathEl
            ? { ...box(mathEl), lineHeight: getComputedStyle(mathEl).lineHeight }
            : null
        }
      })()`)

  const sameLayout = (s: Snapshot): boolean =>
    s.heading?.height === base.heading?.height &&
    s.after?.docTop === base.after?.docTop &&
    s.scrollTop === base.scrollTop

  console.log('\n【A】光标在后文(基准,标题渲染态)')
  await setSel(targets.after)
  const base = await snap()
  console.log(`     ${JSON.stringify(base)}`)
  check('找到标题行与后续正文', !!base.heading && !!base.after)
  check('标题行内公式是渲染态', !!base.inlineMath)

  console.log('\n【B】点标题文字(露出 ##)')
  await clickTitle()
  const b = await snap()
  console.log(`     ${JSON.stringify(b)}`)
  check('标题行高不变', b.heading?.height === base.heading?.height, `${base.heading?.height} → ${b.heading?.height}`)
  check('后文位置不变', b.after?.docTop === base.after?.docTop, `${base.after?.docTop} → ${b.after?.docTop}`)

  console.log('\n【C】点行内公式(公式翻源码)')
  await clickInlineMath()
  const c = await snap()
  console.log(`     ${JSON.stringify(c)}`)
  check('标题行高不变', c.heading?.height === base.heading?.height, `${base.heading?.height} → ${c.heading?.height}`)
  check('后文位置不变', c.after?.docTop === base.after?.docTop, `${base.after?.docTop} → ${c.after?.docTop}`)

  console.log('\n【D】来回切换三次不漂移')
  for (let i = 0; i < 3; i++) {
    await setSel(targets.after)
    const out = await snap()
    await clickInlineMath()
    const inn = await snap()
    console.log(`     #${i + 1} 离开=${out.after?.docTop} 进入=${inn.after?.docTop}`)
    check(
      `第 ${i + 1} 次切换后文位置不变`,
      sameLayout(out) && sameLayout(inn),
      `基准 ${base.after?.docTop} / 离开 ${out.after?.docTop} / 进入 ${inn.after?.docTop}`
    )
  }

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
