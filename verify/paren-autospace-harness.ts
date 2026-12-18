/**
 * 复现:半角括号 `()` 与汉字之间没有自动留白(行内代码 `install()` 后接汉字也一样)。
 *
 * 期望:
 *   - 正文里紧邻汉字的 `(` / `)` 与中英文一样补 1/8em 空隙;
 *   - 行内代码以 `)` 结尾、后面紧接汉字时,代码块外侧补同样的空隙;
 *   - 括号后面本来就有空格 / 行首行尾时不补,别把文字推离位置。
 *
 * 跑法:xvfb-run -a node verify/run.mjs paren-autospace
 */
import { app, dialog, protocol } from 'electron'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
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
  if (ok) { pass += 1; console.log(`  ✓ ${label}`) }
  else { fail += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
}

const DOC = [
  '括号()后接汉字',
  '',
  '`install()`通过类型区分',
  '',
  '中文`(x)`甲乙',
  '',
  '括号 () 后面本来就有空格',
  '',
  '英文install()后接汉字',
  '',
  '订阅/joint_states，创建 /collision_object'
].join('\n')

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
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
  const note = join(vault, '测试.md')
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
        autoSave: false,
        lineWrapping: false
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
  win.setContentSize(900, 700)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))
  await sleep(1600)
  if (!win.isVisible()) win.show()
  win.focus()

  const result = await wc.executeJavaScript(
    `(() => {
      const lines = [...document.querySelectorAll('.cm-content .cm-line')]
      const line = n => lines[n]
      const gapRight = [...line(0).querySelectorAll('.cm-md-symbol-gap-right')].map(e => e.textContent)
      const gapLeft = [...line(0).querySelectorAll('.cm-md-symbol-gap-left')].map(e => e.textContent)
      const code2 = line(2).querySelector('.cm-md-inlinecode')
      const code4 = line(4).querySelector('.cm-md-inlinecode')
      // 括号 ) 与后面汉字的实际水平间距(按源码位置量:第 1 行 "括号()后接汉字")
      let gapParen = null
      const v = document.querySelector('.cm-content').cmTile.root.view
      const l0 = v.state.doc.line(1)
      const left = v.coordsAtPos(l0.from + 3, 1)
      const right = v.coordsAtPos(l0.from + 4, -1)
      if (left && right) gapParen = right.left - left.right
      // 斜杠与正文 / 英文之间
      const slashGaps = [...line(10).querySelectorAll('.cm-md-symbol-gap-right,.cm-md-symbol-gap-left')]
        .map(e => e.textContent)
      let gapSlash = null
      let gapSlashWord = null
      const l10 = v.state.doc.line(11)
      // 边界处量:左边取前一个字的右沿,右边取后一个字的左沿。
      // 符号旁的零宽隔离 widget(SymbolGapStopWidget)会让 coordsAtPos 在边界上
      // 返回 widget 本身的位置,这里直接按 DOM 字符的 Range 矩形量字形间距。
      const rectAt = (lineEl, index) => {
        const walker = document.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT)
        let offset = 0
        let node
        while ((node = walker.nextNode())) {
          const len = node.textContent.length
          if (index < offset + len) {
            const range = document.createRange()
            range.setStart(node, index - offset)
            range.setEnd(node, index - offset + 1)
            return range.getBoundingClientRect()
          }
          offset += len
        }
        return null
      }
      const gapAt = (lineEl, lineObj, pos) => {
        const a = rectAt(lineEl, pos - lineObj.from - 1)
        const b = rectAt(lineEl, pos - lineObj.from)
        return a && b ? b.left - a.right : null
      }
      gapSlash = gapAt(line(10), l10, l10.from + 2) // 阅|/
      gapSlashWord = gapAt(line(10), l10, l10.from + 3) // /|j
      // 英文 + 括号:两边都要有符号留白
      const englishGaps = [...line(8).querySelectorAll('.cm-md-symbol-gap-right,.cm-md-symbol-gap-left')]
        .map(e => e.textContent)
      let gapEnglish = null
      const l8 = v.state.doc.line(9)
      const eLeft = v.coordsAtPos(l8.from + 8, 1)
      const eRight = v.coordsAtPos(l8.from + 9, -1)
      if (eLeft && eRight) gapEnglish = eRight.left - eLeft.right
      return {
        line0: [...line(0).querySelectorAll('.cm-md-symbol-gap-right,.cm-md-symbol-gap-left')].map(e => e.textContent),
        code2: code2 ? [...code2.classList] : [],
        code4: code4 ? [...code4.classList] : [],
        line6: [...line(6).querySelectorAll('.cm-md-symbol-gap-right,.cm-md-symbol-gap-left')].map(e => e.textContent),
        gapParen,
        englishGaps,
        gapEnglish,
        slashGaps,
        gapSlash,
        gapSlashWord
      }
    })()`,
    true
  )

  const r = result as {
    line0: string[]
    code2: string[]
    code4: string[]
    line6: string[]
    gapParen: number | null
    englishGaps: string[]
    gapEnglish: number | null
    slashGaps: string[]
    gapSlash: number | null
    gapSlashWord: number | null
  }

  // 光标进到行内代码里(源代码态:反引号露出来),反引号与汉字之间也要有那一格
  await wc.executeJavaScript(
    `(() => {
      const v = document.querySelector('.cm-content').cmTile.root.view
      const line = v.state.doc.line(3)
      v.dispatch({ selection: { anchor: line.from + 3 } })
      v.focus()
      return true
    })()`,
    true
  )
  await sleep(400)
  const src = (await wc.executeJavaScript(
    `(() => {
      const v = document.querySelector('.cm-content').cmTile.root.view
      const line = v.state.doc.line(3)
      const left = v.coordsAtPos(line.from + 10, 1)
      const right = v.coordsAtPos(line.from + 11, -1)
      const nudge = document.querySelectorAll('.cm-md-paren-align').length
      const codeEl = [...document.querySelectorAll('.cm-md-inlinecode')]
        .find(el => (el.textContent || '').includes('install')) || null
      return {
        gapTick: left && right ? right.left - left.right : null,
        nudge,
        codeText: codeEl ? codeEl.textContent : null,
        codeCls: codeEl ? [...codeEl.classList] : []
      }
    })()`,
    true
  )) as { gapTick: number | null; nudge: number; codeText: string | null; codeCls: string[] }
  console.log('源码态 =', JSON.stringify(src))
  console.log('结果 =', JSON.stringify(r))
  check(
    '正文里 ) 后接汉字:括号挂了留白类',
    r.line0.includes(')') || r.line0.includes('('),
    JSON.stringify(r.line0)
  )
  check('正文里括号与汉字的间距大于 0', (r.gapParen ?? 0) > 0.5, String(r.gapParen))
  check(
    '行内代码以 ) 结尾后接汉字:代码块右侧挂 space-after',
    r.code2.includes('cm-md-inlinecode-space-after'),
    JSON.stringify(r.code2)
  )
  check(
    '行内代码以 ( 开头前接汉字:代码块左侧挂 space-before',
    r.code4.includes('cm-md-inlinecode-space-before'),
    JSON.stringify(r.code4)
  )
  check('括号后本来就有空格的行不补留白', r.line6.length === 0, JSON.stringify(r.line6))
  check(
    '光标在代码里(反引号露出)时,反引号与汉字之间也有留白',
    src.codeCls.includes('cm-md-inlinecode-space-after') && (src.gapTick ?? 0) > 1.5,
    JSON.stringify(src)
  )
  check('括号不做垂直微调', src.nudge === 0, String(src.nudge))
  check(
    '英文与括号之间也补空隙',
    r.englishGaps.includes('(') && r.englishGaps.includes(')') && (r.gapEnglish ?? 0) > 0.5,
    JSON.stringify({ gaps: r.englishGaps, gap: r.gapEnglish })
  )
  check(
    '斜杠与汉字之间补空隙',
    r.slashGaps.includes('/') && (r.gapSlash ?? 0) > 0.5,
    JSON.stringify({ gaps: r.slashGaps, gap: r.gapSlash })
  )
  check(
    '斜杠与英文之间也补空隙',
    (r.gapSlashWord ?? 0) > 0.5,
    JSON.stringify({ gap: r.gapSlashWord })
  )

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}

void main()
