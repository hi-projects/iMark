/**
 * 回归:引用里敲进正文后,紧跟着的 lazy continuation 行不能掉样式。
 *
 * CommonMark 会把「`> 引用` 下一行直接写正文」算进 Blockquote。应用按正文
 * 渲染它(无竖线、不缩进),但它不是 Document 的直接子节点,旧的
 * styleParagraphTrim / styleBlockPair 碰不到它 —— 引用一有内容,这段正文
 * 就丢掉「引用 → 正文」的配对间距与段落裁边,行盒和间距再变一次。
 *
 *   A 输入 `> ` 后:下方正文按 quote-body 配对、带首末裁边;
 *   B 再输入正文:该行的 class / 行高 / 位置全部不变;
 *   C 继续多输入几个字:仍然不变。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs quote-lazy-continuation
 */

import { app, BrowserWindow, dialog, protocol } from 'electron'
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

const DOC = [
  '- 逐步加噪方程：$q(x_t|x_{t-1}) = N(x_t)$',
  '- 方差调度参数（Variance Schedule）：$\\beta_t$控制每一步加多少噪声；',
  '',
  '对原始图像$x_0$逐步加噪到第$t$步，不用实际逐步加噪，可以通过下面公式快速得到：',
  ''
].join('\n')

async function main(): Promise<void> {
  await app.whenReady()
  ;(dialog as unknown as { showSaveDialog: unknown }).showSaveDialog = async () => ({
    canceled: true,
    filePath: undefined
  })
  ;(dialog as unknown as { showMessageBoxSync: unknown }).showMessageBoxSync = () => 1
  ;(dialog as unknown as { showMessageBox: unknown }).showMessageBox = async () => ({ response: 1 })

  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  const note = join(vault, '笔记.md')
  await rm(vault, { recursive: true, force: true })
  await mkdir(vault, { recursive: true })
  await writeFile(note, DOC, 'utf8')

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
        quoteLineSpace: 1,
        // 用户实际设置:列表→正文 1.3,列表→引用 1(这一段间距差是设置本身,
        // 本用例只断言「输入正文后不再变化」)
        pairGaps: { 'list-body': 1.3, 'list-quote': 1 }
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
  const win: BrowserWindow = createMainWindow(settings)
  win.setContentSize(1000, 700)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1600)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const view = `document.querySelector('.cm-content').cmTile.root.view`

  interface Tail {
    text: string
    cls: string
    top: number
    height: number
  }
  const tail = (): Promise<Tail> =>
    evalJs<Tail>(`
      (() => {
        const el = [...document.querySelectorAll('.cm-content .cm-line')]
          .find(l => (l.textContent || '').startsWith('对原始图像'))
        const r = el.getBoundingClientRect()
        return {
          text: el.textContent,
          cls: el.className,
          top: Math.round(r.top * 100) / 100,
          height: Math.round(r.height * 100) / 100
        }
      })()`)

  const type = async (text: string): Promise<void> => {
    for (const ch of text) {
      wc.sendInputEvent({ type: 'char', keyCode: ch })
      await sleep(110)
    }
    await sleep(400)
  }

  const pos = await evalJs<number>(`${view}.state.doc.line(3).from`)
  await evalJs(`(() => { const v = ${view}; v.dispatch({ selection: { anchor: ${pos} } }); v.focus(); return true })()`)
  await sleep(350)

  const quoteInfo = () =>
    evalJs<Record<string, unknown>>(`
      (() => {
        const el = [...document.querySelectorAll('.cm-content .cm-line')]
          .find(l => (l.textContent || '').trim().startsWith('>'))
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { cls: el.className, top: Math.round(r.top*100)/100, h: Math.round(r.height*100)/100, text: el.textContent }
      })()`)

  await type('> ')
  const quoteA = await quoteInfo()
  const afterSpace = await tail()
  console.log(`\n【A】输入 > 空格后 quote=${JSON.stringify(quoteA)} tail=${JSON.stringify(afterSpace)}`)
  check('下方正文带 quote-body 配对', afterSpace.cls.includes('cm-md-quote-body'), afterSpace.cls)
  check('下方正文带首末裁边', afterSpace.cls.includes('cm-md-para-trim-top') && afterSpace.cls.includes('cm-md-para-trim-bottom'), afterSpace.cls)

  await type('阿')
  const quoteB = await quoteInfo()
  const afterFirst = await tail()
  console.log(`【B】输入第一个字后 quote=${JSON.stringify(quoteB)} tail=${JSON.stringify(afterFirst)}`)
  check('class 不变', afterFirst.cls === afterSpace.cls, `${afterSpace.cls} → ${afterFirst.cls}`)
  check('行高不变', afterFirst.height === afterSpace.height, `${afterSpace.height} → ${afterFirst.height}`)
  check('位置不变', afterFirst.top === afterSpace.top, `${afterSpace.top} → ${afterFirst.top}`)

  await type('啊测试正文内容')
  const quoteC = await quoteInfo()
  const afterMore = await tail()
  console.log(`【C】继续输入后 quote=${JSON.stringify(quoteC)} tail=${JSON.stringify(afterMore)}`)
  check('继续输入仍然不变', afterMore.cls === afterSpace.cls && afterMore.height === afterSpace.height && afterMore.top === afterSpace.top, `${JSON.stringify(afterSpace)} → ${JSON.stringify(afterMore)}`)

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
