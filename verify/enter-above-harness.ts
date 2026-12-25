/**
 * 回归:在段落行首回车 = 在上方新建一个空段落,且与上下段落都用空行隔开。
 *
 * 旧实现在行首只补两条换行、光标留在原行:新空段落紧贴着原段落,用户移到
 * 上面那行输入时,两段会并成同一段 —— 原段落的行盒 / 配对间距随之变化,
 * 看起来像「第二行的字往上跳」。
 *
 *   A 文档首行行首回车:光标留在原行行首,新空段落出现在它上方;
 *   B 移到新段落输入:原来的字位置 / 行高 / class 完全不变;
 *   C 段前已有内容时:上方也保留一条空行,原段落不受影响。
 *
 * 跑法(先 `npx electron-vite build`):
 *   xvfb-run -a node verify/run.mjs enter-above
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

interface LineBox {
  text: string
  cls: string
  top: number
  height: number
}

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
  await writeFile(note, '阿\n', 'utf8')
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
  const win: BrowserWindow = createMainWindow(settings)
  win.setContentSize(1000, 700)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1600)

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  const view = `document.querySelector('.cm-content').cmTile.root.view`

  const state = (): Promise<{ doc: string; head: number; headLine: number }> =>
    evalJs(`
      (() => {
        const v = ${view}
        const head = v.state.selection.main.head
        return { doc: v.state.doc.toString(), head, headLine: v.state.doc.lineAt(head).number }
      })()`)

  const lastAbox = (): Promise<LineBox | null> =>
    evalJs<LineBox | null>(`
      (() => {
        const els = [...document.querySelectorAll('.cm-content .cm-line')]
          .filter(el => (el.textContent || '') === '阿')
        const el = els[els.length - 1]
        if (!el) return null
        const r = el.getBoundingClientRect()
        return {
          text: el.textContent,
          cls: el.className,
          top: Math.round(r.top * 100) / 100,
          height: Math.round(r.height * 100) / 100
        }
      })()`)

  const setCaret = async (lineNo: number): Promise<void> => {
    await evalJs(`(() => { const v = ${view}; v.dispatch({ selection: { anchor: v.state.doc.line(${lineNo}).from } }); v.focus(); return true })()`)
    await sleep(350)
  }
  const key = async (keyCode: string): Promise<void> => {
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await sleep(450)
  }
  const type = async (text: string): Promise<void> => {
    for (const ch of text) {
      wc.sendInputEvent({ type: 'char', keyCode: ch })
      await sleep(120)
    }
    await sleep(450)
  }

  // ---------- A 文档首行行首回车 ----------
  console.log('\n【A】文档首行行首回车')
  await setCaret(1)
  await key('Return')
  const afterEnter = await state()
  const original = await lastAbox()
  console.log(`     ${JSON.stringify(afterEnter)} 原段落=${JSON.stringify(original)}`)
  check('光标留在原行行首', afterEnter.headLine === 2 && afterEnter.head === 1, `line ${afterEnter.headLine} head ${afterEnter.head}`)
  check('按一次回车只多一行(新空段落就是第一行)', afterEnter.doc.startsWith('\n阿'), JSON.stringify(afterEnter.doc))

  // ---------- B 移到新段落输入 ----------
  console.log('\n【B】移到新段落输入')
  await setCaret(1)
  await type('阿')
  const afterType = await state()
  const originalAfter = await lastAbox()
  console.log(`     ${JSON.stringify(afterType)} 原段落=${JSON.stringify(originalAfter)}`)
  check('原文仍隔一条空行', afterType.doc === '阿\n\n阿\n', JSON.stringify(afterType.doc))
  check('原段落位置不变', originalAfter?.top === original?.top, `${original?.top} → ${originalAfter?.top}`)
  check('原段落行高不变', originalAfter?.height === original?.height, `${original?.height} → ${originalAfter?.height}`)
  check('原段落 class 不变', originalAfter?.cls === original?.cls, `${original?.cls} → ${originalAfter?.cls}`)

  // ---------- C 段前已有内容 ----------
  console.log('\n【C】第二段行首回车')
  await writeFile(note, '开头。\n阿\n', 'utf8')
  await wc.reload()
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1200)
  await setCaret(2)
  await key('Return')
  const cEnter = await state()
  const cOriginal = await lastAbox()
  console.log(`     ${JSON.stringify(cEnter)} 原段落=${JSON.stringify(cOriginal)}`)
  check('光标留在原行行首', cEnter.headLine === 5, `line ${cEnter.headLine}`)
  {
    const lines = cEnter.doc.split('\n')
    check(
      '新段落上方与下方都有空行',
      lines[1] === '' && lines[3] === '' && lines[4] === '阿',
      JSON.stringify(lines.slice(0, 6))
    )
  }
  await setCaret(3)
  await type('阿')
  const cAfter = await lastAbox()
  console.log(`     输入后原段落=${JSON.stringify(cAfter)}`)
  check('输入后原段落位置不变', cAfter?.top === cOriginal?.top, `${cOriginal?.top} → ${cAfter?.top}`)
  check('输入后原段落行高不变', cAfter?.height === cOriginal?.height, `${cOriginal?.height} → ${cAfter?.height}`)

  console.log(`\n${pass} 通过,${fail} 失败\n`)
  app.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  app.exit(1)
})
