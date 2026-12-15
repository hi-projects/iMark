/**
 * 验收:代码块相关的两个选区语义。
 *
 *   1. 光标停在代码块下方的空段落行,Shift+单击代码开围栏行:选区终点必须停在
 *      光标所在的空段落行上,不能因为空行串把终点吸到下一段(选中光标之后的区域)。
 *   2. 选区跨出代码块(起点在块内 / 块边界,终点在块外):代码行挂上
 *      cm-md-code-sel-bleed,左侧 1.25em 留白跟着选区染色,与块外选区左缘对齐。
 *
 * 跑法:xvfb-run -a node verify/run.mjs codeblock-selection
 */
import { app, dialog, protocol, type BrowserWindow } from 'electron'
import { APP_VERSION } from './appVersion'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { createMainWindow } from '../src/main/window'
import { initExtensions } from '../src/main/extensions/service'
import { ensureBundledProvisioned } from '../src/main/market/bundled'

/** 末尾代码块后面留 5 条空行:其中两条是可见空段落(第 10、12 行),其余是 0 高分隔 */
const DOC = [
  '正文甲。',
  '',
  '',
  '```c++',
  'int main() {',
  '  return 0;',
  '}',
  '```',
  '',
  '',
  '',
  '',
  '',
  '# 附录',
  '',
  '正文乙。',
  ''
].join('\n')

let pass = 0
let fail = 0
const check = (label: string, ok: boolean, detail = ''): void => {
  if (ok) {
    pass += 1
    console.log(`  ✓ ${label}`)
  } else {
    fail += 1
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
  }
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
  await writeFile(note, DOC, 'utf8')
  await writeFile(join(ud, 'settings.json'), JSON.stringify({
    skipVaultPicker: true, vaultPath: vault, vaults: [vault], lastFile: note,
    marketUrl: '', autoSave: false, autoSaveMode: 'off', explorer: false
  }, null, 2), 'utf8')

  registerIpc(); registerImarkProtocol()
  const settings = await loadSettings()
  const service = await initExtensions({ appVersion: APP_VERSION })
  await ensureBundledProvisioned(service)
  buildAppMenu()
  const win: BrowserWindow = createMainWindow(settings)
  win.setContentSize(1100, 1200)
  const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r()))
  await sleep(1200)
  await service.startup()
  await sleep(700)
  win.show(); win.focus()
  await sleep(300)

  const evalJs = <T>(c: string): Promise<T> => wc.executeJavaScript(c, true) as Promise<T>
  for (let i = 0; i < 60; i++) {
    if (await evalJs<boolean>(`!!document.querySelector('.cm-content .cm-line')`)) break
    await sleep(100)
  }
  await evalJs(`(() => { document.querySelector('.cm-content')?.focus(); return true })()`)
  await sleep(150)

  const geo = await evalJs<any>(`
    (() => {
      const lines = [...document.querySelectorAll('.cm-content .cm-line')]
      const firstCode = lines.findIndex(el => el.className.includes('cm-md-code'))
      let lastCode = firstCode
      while (lastCode + 1 < lines.length && lines[lastCode + 1].className.includes('cm-md-code')) lastCode++
      const after = lines.slice(lastCode + 1)
      const cursorLine = after.find(el => !(el.textContent || '').trim() && el.getBoundingClientRect().height > 4)
      const rect = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height } }
      const heading = lines.find(el => (el.textContent || '').includes('附录'))
      return firstCode < 0 || !cursorLine ? null : {
        code: rect(lines[firstCode]),
        cursor: rect(cursorLine),
        heading: heading ? rect(heading) : null
      }
    })()`)
  if (!geo) {
    check('找到代码块与下方空段落行', false)
    app.exit(1)
    return
  }

  // ---------- 1. 从光标（下方空段落行）选到代码开围栏行 ----------
  const cx = Math.round(geo.cursor.left + geo.cursor.right) / 2
  const cy = Math.round(geo.cursor.top + geo.cursor.height / 2)
  wc.sendInputEvent({ type: 'mouseDown', x: Math.round(cx), y: cy, button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x: Math.round(cx), y: cy, button: 'left', clickCount: 1 })
  await sleep(300)

  const fx = Math.round(geo.code.left + 24)
  const fy = Math.round(geo.code.top + geo.code.height / 2)
  wc.sendInputEvent({ type: 'mouseDown', x: fx, y: fy, button: 'left', clickCount: 1, modifiers: ['shift'] })
  wc.sendInputEvent({ type: 'mouseUp', x: fx, y: fy, button: 'left', clickCount: 1, modifiers: ['shift'] })
  await sleep(400)

  const sel = await evalJs<any>(`
    (() => {
      const rects = [...document.querySelectorAll('.cm-selectionBackground')].map(el => {
        const r = el.getBoundingClientRect()
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }
      })
      const dom = window.getSelection()?.toString() ?? ''
      const code = [...document.querySelectorAll('.cm-content .cm-line.cm-md-code')]
      return {
        rects,
        domTail: dom.slice(-40),
        domLen: dom.length,
        codeCls: code.slice(0, 2).map(el => el.className),
        codeLeft: code[0] ? code[0].getBoundingClientRect().left : null
      }
    })()`)

  const state = await evalJs<any>(`
    (() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      const s = view.state.selection.main
      const a = view.state.doc.lineAt(s.anchor)
      const h = view.state.doc.lineAt(s.head)
      return { anchorLine: a.number, headLine: h.number, anchorText: a.text, headText: h.text }
    })()`)
  console.log('    (选区端点行)', JSON.stringify(state))
  check(
    '选区裁掉首尾空行：端点落在代码块首尾内容行，不扩到下方空段落 / 下一段',
    (state.anchorLine === 4 || state.headLine === 4) &&
      (state.anchorLine === 8 || state.headLine === 8) &&
      !sel.domTail.includes('附录'),
    JSON.stringify({ state, tail: sel.domTail })
  )

  // ---------- 2. 选区从代码块内跨到块外内容：代码行挂 bleed，左缘对齐 ----------
  const bleedPts = await evalJs<any>(`
    (() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      const doc = view.state.doc
      const lines = [...document.querySelectorAll('.cm-content .cm-line')]
      const codeLine = lines.find(el => el.className.includes('cm-md-code'))
      let heading = null
      for (let n = 1; n <= doc.lines; n++) {
        const l = doc.line(n)
        if (l.text.includes('附录')) { heading = l; break }
      }
      if (!codeLine || !heading) return null
      const cr = codeLine.getBoundingClientRect()
      const hx = view.coordsAtPos(heading.from + Math.max(0, heading.text.indexOf('附')) + 1).left
      const hy = (view.coordsAtPos(heading.from + Math.max(0, heading.text.indexOf('附')) + 1).top + view.coordsAtPos(heading.from + Math.max(0, heading.text.indexOf('附')) + 1).bottom) / 2
      return {
        click: { x: Math.round(cr.left + 24), y: Math.round(cr.top + cr.height / 2) },
        heading: { x: Math.round(hx), y: Math.round(hy) },
        codeLeft: cr.left
      }
    })()`)
  if (!bleedPts) {
    check('找到代码块与块外内容行', false)
  } else {
    wc.sendInputEvent({ type: 'mouseDown', x: bleedPts.click.x, y: bleedPts.click.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: bleedPts.click.x, y: bleedPts.click.y, button: 'left', clickCount: 1 })
    await sleep(250)
    wc.sendInputEvent({ type: 'mouseDown', x: bleedPts.heading.x, y: bleedPts.heading.y, button: 'left', clickCount: 1, modifiers: ['shift'] })
    wc.sendInputEvent({ type: 'mouseUp', x: bleedPts.heading.x, y: bleedPts.heading.y, button: 'left', clickCount: 1, modifiers: ['shift'] })
    await sleep(400)
    const bleed = await evalJs<any>(`
      (() => {
        const rects = [...document.querySelectorAll('.cm-selectionBackground')].map(el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right } })
        const code = [...document.querySelectorAll('.cm-content .cm-line.cm-md-code')]
        const block = rects.filter(r => code.some(c => { const b = c.getBoundingClientRect(); return r.top < b.bottom && r.bottom > b.top }))
        const left = block.length ? Math.min(...block.map(r => r.left)) : null
        return { cls: code.slice(0, 2).map(el => el.className), left }
      })()`)
    check(
      '跨出代码块的选区让代码行挂上 bleed 类',
      bleed.cls.some((c: string) => c.includes('cm-md-code-sel-bleed')),
      JSON.stringify(bleed.cls)
    )
    check(
      '代码块选区左缘与内容左缘对齐',
      bleed.left !== null && Math.abs(bleed.left - bleedPts.codeLeft) <= 1,
      JSON.stringify({ left: bleed.left, codeLeft: bleedPts.codeLeft })
    )
  }

  // ---------- 3. 整篇全选同样对齐 ----------
  const body = await evalJs<any>(`
    (() => {
      const el = [...document.querySelectorAll('.cm-content .cm-line')].find(l => (l.textContent || '').includes('正文甲'))
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + 30), y: Math.round(r.top + r.height / 2) }
    })()`)
  wc.sendInputEvent({ type: 'mouseDown', x: body.x, y: body.y, button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x: body.x, y: body.y, button: 'left', clickCount: 1 })
  await sleep(200)
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] })
  await sleep(400)
  const all = await evalJs<any>(`
    (() => {
      const rects = [...document.querySelectorAll('.cm-selectionBackground')].map(el => el.getBoundingClientRect())
      const code = [...document.querySelectorAll('.cm-content .cm-line.cm-md-code')]
      const block = rects.filter(r => code.some(c => { const b = c.getBoundingClientRect(); return r.top < b.bottom && r.bottom > b.top }))
      const left = block.length ? Math.min(...block.map(r => r.left)) : null
      return { cls: code.slice(0, 2).map(el => el.className), codeLeft: left, codeLineLeft: code[0]?.getBoundingClientRect().left ?? null }
    })()`)
  check(
    '整篇全选时代码块选区同样对齐',
    all.cls.some((c: string) => c.includes('cm-md-code-sel-bleed')) &&
      all.codeLeft !== null &&
      Math.abs(all.codeLeft - all.codeLineLeft) <= 1,
    JSON.stringify(all)
  )

  // ---------- 4. 跨行拖选裁掉首尾空白，只留内容行 ----------
  const pts = await evalJs<any>(`
    (() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      const doc = view.state.doc
      let l1 = null, l2 = null
      for (let n = 1; n <= doc.lines; n++) {
        const line = doc.line(n)
        if (!l1 && line.text.includes('int main() {')) l1 = line
        if (l1 && !l2 && line.text.includes('return 0;')) l2 = line
      }
      if (!l1 || !l2) return null
      const e1 = view.coordsAtPos(l1.to)
      const e2 = view.coordsAtPos(l2.to)
      return {
        start: { x: Math.round(e1.left), y: Math.round((e1.top + e1.bottom) / 2) },
        end: { x: Math.round(e2.left - 1), y: Math.round((e2.top + e2.bottom) / 2) },
        contentLeft: view.coordsAtPos(l2.from + l2.text.match(/^\\s*/)[0].length).left,
        lineLeft: document.querySelectorAll('.cm-content .cm-line')[doc.lineAt(l2.from).number - 1].getBoundingClientRect().left,
        lineHeight: document.querySelectorAll('.cm-content .cm-line')[doc.lineAt(l2.from).number - 1].getBoundingClientRect().height
      }
    })()`)
  if (!pts) {
    check('找到跨行拖选端点', false)
  } else {
    wc.sendInputEvent({ type: 'mouseDown', x: pts.start.x, y: pts.start.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: pts.start.x, y: pts.start.y, button: 'left', clickCount: 1 })
    await sleep(250)
    wc.sendInputEvent({ type: 'mouseDown', x: pts.end.x, y: pts.end.y, button: 'left', clickCount: 1, modifiers: ['shift'] })
    wc.sendInputEvent({ type: 'mouseUp', x: pts.end.x, y: pts.end.y, button: 'left', clickCount: 1, modifiers: ['shift'] })
    await sleep(400)
    const selected = await evalJs<any>(`
      (() => {
        const view = document.querySelector('.cm-content').cmTile.root.view
        const s = view.state.selection.main
        const rects = [...document.querySelectorAll('.cm-selectionBackground')].map(el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height } })
        return { text: view.state.doc.sliceString(s.from, s.to), from: s.from, to: s.to, rects }
      })()`)
    console.log('    (跨行选区)', JSON.stringify(selected))
    check('跨行选区裁掉开头的换行与缩进，只留内容字符', selected.text === 'return 0;', JSON.stringify(selected.text))
    check(
      '每行选区包含整条行盒：选区高度等于行盒高度（不是文字内容高度）',
      selected.rects.length === 1 && Math.abs(selected.rects[0].h - pts.lineHeight) <= 1,
      JSON.stringify({ rects: selected.rects, lineHeight: pts.lineHeight })
    )
    check(
      '选区框左缘对齐内容文字起点，不含缩进',
      Math.abs(selected.rects[0].left - pts.contentLeft) <= 2,
      JSON.stringify({ left: selected.rects[0].left, contentLeft: pts.contentLeft, lineLeft: pts.lineLeft })
    )
  }

  // ---------- 5. 行盒选区：图一（上一行行尾 → condition 的 c 前）与图二（选中 condition 内容）在 c 处重合 ----------
  await evalJs(`
    (() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      const doc = view.state.doc
      const FENCE = String.fromCharCode(96).repeat(3)
      const NEW = [
        '正文。',
        '',
        FENCE + 'c++',
        '    executable="spawner",',
        '    condition=UnlessCondition(use_fake_hardware),',
        '    arguments=[',
        FENCE,
        ''
      ].join('\\n')
      view.dispatch({ changes: { from: 0, to: doc.length, insert: NEW }, selection: { anchor: 0 } })
      return true
    })()`)
  await sleep(600)
  const figPts = await evalJs<any>(`
    (() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      const doc = view.state.doc
      let exec = null, cond = null
      for (let n = 1; n <= doc.lines; n++) {
        const l = doc.line(n)
        if (l.text.includes('executable=')) exec = l
        if (l.text.includes('condition=')) cond = l
      }
      if (!exec || !cond) return null
      const el = [...document.querySelectorAll('.cm-content .cm-line')].find(e => (e.textContent || '').includes('condition='))
      if (!el) return null
      const r = el.getBoundingClientRect()
      const cIdx = cond.text.indexOf('condition')
      const cPos = cond.from + cIdx
      const cBox = view.coordsAtPos(cPos)
      const wordEnd = view.coordsAtPos(cPos + 'condition'.length)
      const execEnd = view.coordsAtPos(exec.to)
      const mid = (b) => Math.round((b.top + b.bottom) / 2)
      return {
        execLine: exec.number,
        condLine: cond.number,
        lineBox: { top: r.top, bottom: r.bottom, height: r.height },
        cX: Math.round(cBox.left),
        condY: mid(cBox),
        execTail: { x: Math.round(execEnd.left + 4), y: mid(execEnd) },
        beforeC: { x: Math.round(cBox.left - 3), y: mid(cBox) },
        cStart: { x: Math.round(cBox.left + 2), y: mid(cBox) },
        wordEndX: Math.round(wordEnd.left)
      }
    })()`)
  if (!figPts) {
    check('找到行盒选区测试行', false)
  } else {
    // 图一：点上一行行尾，Shift+单击到 condition 的 c 之前
    wc.sendInputEvent({ type: 'mouseDown', x: figPts.execTail.x, y: figPts.execTail.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: figPts.execTail.x, y: figPts.execTail.y, button: 'left', clickCount: 1 })
    await sleep(250)
    wc.sendInputEvent({ type: 'mouseDown', x: figPts.beforeC.x, y: figPts.beforeC.y, button: 'left', clickCount: 1, modifiers: ['shift'] })
    wc.sendInputEvent({ type: 'mouseUp', x: figPts.beforeC.x, y: figPts.beforeC.y, button: 'left', clickCount: 1, modifiers: ['shift'] })
    await sleep(400)
    const fig1 = await evalJs<any>(`
      (() => {
        const view = document.querySelector('.cm-content').cmTile.root.view
        const s = view.state.selection.main
        const rects = [...document.querySelectorAll('.cm-selectionBackground')].map(el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height } })
        const cond = view.state.doc.line(${figPts.condLine})
        const box = rects.filter(r => r.top < ${figPts.lineBox.bottom} && r.bottom > ${figPts.lineBox.top})
        return { text: view.state.doc.sliceString(s.from, s.to), fromLine: view.state.doc.lineAt(s.from).number, toLine: view.state.doc.lineAt(s.to).number, condText: cond.text, rects, box }
      })()`)
    console.log('    (图一选区)', JSON.stringify(fig1))
    check(
      '图一：选区是上一行行尾到 condition 行首之间的空白，不含 c',
      /^\s+$/.test(fig1.text) && fig1.toLine === figPts.condLine && fig1.condText.startsWith('    condition=')
        ? true : fig1.text === '\n    ' || /^\n\s*$/.test(fig1.text),
      JSON.stringify({ text: fig1.text, fromLine: fig1.fromLine, toLine: fig1.toLine })
    )
    const fig1Cond = fig1.box.filter((r: any) => r.left >= figPts.cX - 80)
    check(
      '图一：condition 行的选区框右缘停在 c 左侧',
      fig1Cond.length >= 1 && Math.abs(Math.max(...fig1Cond.map((r: any) => r.right)) - figPts.cX) <= 2,
      JSON.stringify({ fig1Cond, cX: figPts.cX })
    )

    // 图二：点 c 并拖到 condition 词尾（只选代码块内容）
    wc.sendInputEvent({ type: 'mouseDown', x: figPts.cStart.x, y: figPts.cStart.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: figPts.cStart.x, y: figPts.cStart.y, button: 'left', clickCount: 1 })
    await sleep(250)
    wc.sendInputEvent({ type: 'mouseDown', x: figPts.wordEndX, y: figPts.condY, button: 'left', clickCount: 1, modifiers: ['shift'] })
    wc.sendInputEvent({ type: 'mouseUp', x: figPts.wordEndX, y: figPts.condY, button: 'left', clickCount: 1, modifiers: ['shift'] })
    await sleep(400)
    const fig2 = await evalJs<any>(`
      (() => {
        const view = document.querySelector('.cm-content').cmTile.root.view
        const s = view.state.selection.main
        const rects = [...document.querySelectorAll('.cm-selectionBackground')].map(el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height } })
        const code = [...document.querySelectorAll('.cm-content .cm-line.cm-md-code')].slice(0, 2).map(el => el.className)
        return { text: view.state.doc.sliceString(s.from, s.to), rects, codeCls: code }
      })()`)
    console.log('    (图二选区)', JSON.stringify(fig2))
    check(
      '图二：选中的是代码块里的 condition 文字，选区仅含代码块内容（不挂 bleed 类）',
      fig2.text.startsWith('condition') &&
        fig2.codeCls.every((c: string) => !c.includes('cm-md-code-sel-bleed')),
      JSON.stringify({ text: fig2.text, codeCls: fig2.codeCls })
    )
    const fig2Rect = fig2.rects[0]
    const fig1CondBox = fig1Cond[0]
    check(
      '图一、图二在 condition 的 c 处左/右边严丝合缝',
      !!fig2Rect &&
        !!fig1CondBox &&
        Math.abs(fig1CondBox.right - fig2Rect.left) <= 2,
      JSON.stringify({ fig1Right: fig1CondBox?.right, fig2Left: fig2Rect?.left, cX: figPts.cX })
    )
    check(
      '图一、图二 condition 行的选区框上下边重合，且都覆盖整条行盒',
      !!fig2Rect &&
        !!fig1CondBox &&
        Math.abs(fig1CondBox.top - fig2Rect.top) <= 1 &&
        Math.abs(fig1CondBox.bottom - fig2Rect.bottom) <= 1 &&
        Math.abs(fig1CondBox.top - figPts.lineBox.top) <= 1 &&
        Math.abs(fig2Rect.bottom - figPts.lineBox.bottom) <= 1 &&
        Math.abs(fig2Rect.h - figPts.lineBox.height) <= 1,
      JSON.stringify({ fig1: fig1CondBox, fig2: fig2Rect, lineBox: figPts.lineBox })
    )
  }

  // ---------- 6. 选区样式归类：含非代码块内容 → 全文样式；仅代码块内容 → 代码块样式 ----------
  const styleCls = await evalJs<any>(`
    (async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => r(null)))
      const view = document.querySelector('.cm-content').cmTile.root.view
      const doc = view.state.doc
      let body = null, cond = null
      for (let n = 1; n <= doc.lines; n++) {
        const l = doc.line(n)
        if (l.text.includes('正文。')) body = l
        if (l.text.includes('condition=')) cond = l
      }
      if (!body || !cond) return null
      const codeCls = () => [...document.querySelectorAll('.cm-content .cm-line.cm-md-code')].slice(0, 2).map(el => el.className)
      const snap = async (a, b) => {
        view.dispatch({ selection: { anchor: a, head: b } })
        await raf(); await raf(); await raf()
        return codeCls()
      }
      const bodyOnly = await snap(body.from + 1, body.from + 2)
      const codeOnly = await snap(cond.from + 4, cond.from + 13)
      const bodyAndCode = await snap(body.from + 1, cond.from + 8)
      return { bodyOnly, codeOnly, bodyAndCode }
    })()`)
  if (!styleCls) {
    check('找到选区样式测试行', false)
  } else {
    check(
      '选区仅含正文（不含代码块内容）时不给代码行挂 bleed 类',
      styleCls.bodyOnly.every((c: string) => !c.includes('cm-md-code-sel-bleed')),
      JSON.stringify(styleCls.bodyOnly)
    )
    check(
      '选区仅含代码块内容时走代码块选区样式（不挂 bleed 类）',
      styleCls.codeOnly.every((c: string) => !c.includes('cm-md-code-sel-bleed')),
      JSON.stringify(styleCls.codeOnly)
    )
    check(
      '选区包含非代码块内容时走全文选区样式（代码行挂 bleed 类）',
      styleCls.bodyAndCode.every((c: string) => c.includes('cm-md-code-sel-bleed')),
      JSON.stringify(styleCls.bodyAndCode)
    )
  }

  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}
void main()
