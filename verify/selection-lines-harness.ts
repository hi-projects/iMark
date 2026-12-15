/**
 * 验收:逐行选区盒与结构空行 / 纯空格选区的两个边界语义。
 *
 *   1. 只选中行尾空格时,松开鼠标后选区保留,不能被「吸附到相邻正文」取消;
 *   2. 选区拖到下一行开头(或跨过结构空行)时,行与行之间的结构留白 / 零高
 *      结构空行不染色,选区只画在内容行的行盒上,不能多出一截整宽色块。
 *
 * 跑法:xvfb-run -a node verify/run.mjs selection-lines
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

const DOC = [
  '## 2、李群、李代数',
  '李群（Lie group，源自挪威数学家 Sophus Lie） 要同时满足两个条件：' + ' '.repeat(5),
  '',
  '是群：有封闭的二元运算、单位元、逆元（上一轮讲的 (G, ·) 那套）；',
  '是光滑流形：元素可以用有限个实数参数连续描述，而且群运算和求逆都是**光滑（可微）**的。',
  '',
  '"光滑"这个条件就是关键：它让你能在群上求导，从而得到切空间 = 李代数，进而有 exp/log 映射',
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
  win.setContentSize(1100, 900)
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
  await sleep(200)

  wc.debugger.attach('1.3')
  const mouse = async (type: string, x: number, y: number, buttons: number): Promise<void> => {
    const map: Record<string, string> = { down: 'mousePressed', move: 'mouseMoved', up: 'mouseReleased' }
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: map[type], x, y, button: 'left', buttons, clickCount: 1
    })
  }
  const reset = async (): Promise<void> => {
    await evalJs(`(() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      view.dispatch({ selection: { anchor: 0 }, userEvent: 'select' })
      return true
    })()`)
    await sleep(250)
  }
  const snap = async (): Promise<any> =>
    evalJs<any>(`
      (async () => {
        const raf = () => new Promise(r => requestAnimationFrame(() => r(null)))
        await raf(); await raf(); await raf()
        const view = document.querySelector('.cm-content').cmTile.root.view
        const s = view.state.selection.main
        const rects = [...document.querySelectorAll('.cm-selectionBackground')].map(el => {
          const b = el.getBoundingClientRect()
          return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }
        })
        return { empty: s.empty, anchor: s.anchor, head: s.head, text: view.state.doc.sliceString(s.from, s.to), rects }
      })()`)

  const geo = await evalJs<any>(`
    (() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      const doc = view.state.doc
      let para = null, row = null
      for (let n = 1; n <= doc.lines; n++) {
        const l = doc.line(n)
        if (l.text.startsWith('李群')) para = l
        if (l.text.startsWith('是群')) row = l
      }
      const els = [...document.querySelectorAll('.cm-content .cm-line')]
      const pEl = els.find(e => (e.textContent || '').startsWith('李群'))
      const rEl = els.find(e => (e.textContent || '').startsWith('是群'))
      if (!para || !row || !pEl || !rEl) return null
      const box = (el) => {
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        const top = r.top + parseFloat(cs.paddingTop) + parseFloat(cs.borderTopWidth)
        const bottom = r.bottom - parseFloat(cs.paddingBottom) - parseFloat(cs.borderBottomWidth)
        return { top, bottom, height: bottom - top, left: r.left, right: r.right }
      }
      const fullBox = (el) => {
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        const top = r.top + parseFloat(cs.paddingTop) + parseFloat(cs.borderTopWidth)
        const bottom = r.bottom - parseFloat(cs.paddingBottom) - parseFloat(cs.borderBottomWidth)
        const height = bottom - top
        const lh = parseFloat(cs.lineHeight)
        const trimProp = (cs.getPropertyValue('text-box-trim') || '').toLowerCase()
        const trimTop = trimProp.includes('trim-start') || trimProp.includes('trim-both') || el.classList.contains('cm-md-para-trim-top')
        const trimBottom = trimProp.includes('trim-end') || trimProp.includes('trim-both') || el.classList.contains('cm-md-para-trim-bottom')
        const trims = (trimTop ? 1 : 0) + (trimBottom ? 1 : 0)
        const n = Math.max(1, Math.ceil((height - 0.1) / lh))
        const extra = Math.max(0, n * lh - height)
        const half = trims > 0 ? extra / trims : 0
        const ft = top - (trimTop ? half : 0)
        const fb = bottom + (trimBottom ? half : 0)
        return { top: ft, bottom: fb, height: fb - ft, left: r.left, right: r.right }
      }
      const pBox = box(pEl), rBox = box(rEl)
      const pFull = fullBox(pEl), rFull = fullBox(rEl)
      const colonEnd = para.from + para.text.indexOf('：') + 1
      const c = view.coordsAtPos(colonEnd, 1)
      const cEnd = view.coordsAtPos(para.to, 1)
      const midY = (b) => Math.round((b.top + b.bottom) / 2)
      const startText = view.coordsAtPos(para.from + 8, 1)
      const rowText = view.coordsAtPos(row.from + 6, 1)
      return {
        paraBox: pBox, rowBox: rBox, paraFull: pFull, rowFull: rFull,
        lineHeight: parseFloat(getComputedStyle(pEl).lineHeight),
        rowLineHeight: parseFloat(getComputedStyle(rEl).lineHeight),
        colonEnd: { x: Math.round(c.left + 1), y: midY(pBox) },
        tailEnd: { x: Math.round(cEnd.left), y: midY(pBox) },
        rowStart: { x: Math.round(view.coordsAtPos(row.from, 1).left + 1), y: midY(rBox) },
        paraMid: { x: Math.round((startText.left + startText.right) / 2), y: midY(pBox) },
        rowMid: { x: Math.round((rowText.left + rowText.right) / 2), y: midY(rBox) },
        para: { from: para.from, to: para.to },
        row: { from: row.from, to: row.to }
      }
    })()`)
  if (!geo) {
    check('找到测试段落与结构空行后的正文', false)
    app.exit(1)
    return
  }

  // ---------- A. 只选中行尾空格:松手后选区保留 ----------
  console.log('\n【A】只选中行尾空格,松开鼠标后选区仍在')
  await reset()
  await mouse('down', geo.colonEnd.x, geo.colonEnd.y, 1)
  await sleep(80)
  await mouse('move', geo.tailEnd.x, geo.tailEnd.y, 1)
  await sleep(80)
  await mouse('up', geo.tailEnd.x, geo.tailEnd.y, 1)
  await sleep(350)
  const a = await snap()
  console.log(`    (选区) ${JSON.stringify(a)}`)
  check('选区没有被取消,仍是选中的 5 个空格', !a.empty && a.text === '     ', JSON.stringify({ empty: a.empty, text: a.text }))
  check(
    '空格选区铺满该行行盒（高度等于完整行高，不是被 text-box-trim 裁短后的内容高度）',
    a.rects.length === 1 && Math.abs(a.rects[0].height - geo.lineHeight) <= 1,
    JSON.stringify({ rects: a.rects, lineHeight: geo.lineHeight, contentBox: geo.paraBox })
  )

  // ---------- B. 拖到下一行开头:结构留白不染色,松手后保留空格选区 ----------
  console.log('\n【B】从行尾空格拖到下一行开头:中间的结构空行 / 块间距不染色')
  await reset()
  await mouse('down', geo.colonEnd.x, geo.colonEnd.y, 1)
  await sleep(80)
  for (let i = 1; i <= 5; i++) {
    const x = Math.round(geo.colonEnd.x + ((geo.rowStart.x - geo.colonEnd.x) * i) / 5)
    const y = Math.round(geo.colonEnd.y + ((geo.rowStart.y - geo.colonEnd.y) * i) / 5)
    await mouse('move', x, y, 1)
    await sleep(40)
  }
  const bDuring = await snap()
  console.log(`    (拖动中) ${JSON.stringify({ text: bDuring.text, rects: bDuring.rects })}`)
  const gapTop = geo.paraFull.bottom
  const gapBottom = geo.rowFull.top
  const inGap = (r: any): boolean => r.width > 0.5 && r.bottom > gapTop + 0.5 && r.top < gapBottom - 0.5
  check(
    '拖动中：结构空行 / 块间距（两行行盒之间）没有任何选区矩形',
    bDuring.rects.every((r: any) => !inGap(r)),
    JSON.stringify({ gap: [gapTop, gapBottom], rects: bDuring.rects })
  )
  await mouse('up', geo.rowStart.x, geo.rowStart.y, 1)
  await sleep(350)
  const bAfter = await snap()
  console.log(`    (松手后) ${JSON.stringify({ text: bAfter.text, rects: bAfter.rects })}`)
  check(
    '松手后：保留行尾空格选区，不被取消 / 不改成选中别的字',
    !bAfter.empty && bAfter.text === '     ',
    JSON.stringify({ empty: bAfter.empty, text: bAfter.text })
  )
  check(
    '松手后：没有结构留白色块，选区只有该行行盒',
    bAfter.rects.length === 1 &&
      !inGap(bAfter.rects[0]) &&
      Math.abs(bAfter.rects[0].height - geo.lineHeight) <= 1,
    JSON.stringify({ gap: [gapTop, gapBottom], rects: bAfter.rects, lineHeight: geo.lineHeight })
  )

  // ---------- C. 跨过结构空行选两个内容行:只染内容行行盒 ----------
  console.log('\n【C】跨过结构空行选两段正文:只画两个内容行的行盒,中间不染色')
  await reset()
  await mouse('down', geo.paraMid.x, geo.paraMid.y, 1)
  await sleep(80)
  for (let i = 1; i <= 5; i++) {
    const x = Math.round(geo.paraMid.x + ((geo.rowMid.x - geo.paraMid.x) * i) / 5)
    const y = Math.round(geo.paraMid.y + ((geo.rowMid.y - geo.paraMid.y) * i) / 5)
    await mouse('move', x, y, 1)
    await sleep(40)
  }
  await mouse('up', geo.rowMid.x, geo.rowMid.y, 1)
  await sleep(350)
  const c = await snap()
  console.log(`    (选区) ${JSON.stringify({ text: c.text.slice(0, 30), rects: c.rects })}`)
  check(
    '选区包含前后两行内容，且中间结构空行处没有选中矩形',
    c.text.includes('条件') &&
      c.text.includes('是群') &&
      c.rects.length >= 2 &&
      c.rects.every((r: any) => !inGap(r)),
    JSON.stringify({ text: c.text.slice(0, 40), rects: c.rects, gap: [gapTop, gapBottom] })
  )

  // ---------- D. 拖动到下一行行首时:只画实际选中的字符,不画换行尾 / 结构空行 ----------
  console.log('\n【D】从正文拖到下一行行首:只高亮实际选中的字符（含行尾空格），不画换行尾')
  await reset()
  await mouse('down', geo.paraMid.x, geo.paraMid.y, 1)
  await sleep(80)
  for (let i = 1; i <= 5; i++) {
    const x = Math.round(geo.paraMid.x + ((geo.rowStart.x - geo.paraMid.x) * i) / 5)
    const y = Math.round(geo.paraMid.y + ((geo.rowStart.y - geo.paraMid.y) * i) / 5)
    await mouse('move', x, y, 1)
    await sleep(40)
  }
  const dDuring = await snap()
  console.log(`    (拖动中) ${JSON.stringify({ text: dDuring.text.slice(-20), rects: dDuring.rects })}`)
  const dOk = (d: any): boolean =>
    !d.text.includes('\n') &&
    /条件： {5}$/.test(d.text) &&
    d.rects.every((r: any) => !inGap(r)) &&
    d.rects.every((r: any) => r.width <= 0.5 || r.right <= geo.tailEnd.x + 1)
  check('拖动中：只画选中的内容与行尾空格，行尾空格不扩成整行空白', dOk(dDuring), JSON.stringify({ text: dDuring.text, rects: dDuring.rects, tailEnd: geo.tailEnd.x }))
  await mouse('up', geo.rowStart.x, geo.rowStart.y, 1)
  await sleep(350)
  const dAfter = await snap()
  console.log(`    (松手后) ${JSON.stringify({ text: dAfter.text.slice(-20), rects: dAfter.rects })}`)
  check('松手后选区与拖动中一致', !dAfter.empty && dOk(dAfter), JSON.stringify({ text: dAfter.text, rects: dAfter.rects, tailEnd: geo.tailEnd.x }))

  // ---------- E. 从行尾的第二个空格起手往后选:后面的空格要包含在选区里 ----------
  console.log('\n【E】从行尾第二个空格起手选到下一行内容:后面的空格也要高亮')
  await reset()
  const space2 = await evalJs<any>(`
    (() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      const doc = view.state.doc
      let para = null
      for (let n = 1; n <= doc.lines; n++) {
        const l = doc.line(n)
        if (l.text.startsWith('李群')) { para = l; break }
      }
      if (!para) return null
      const pos = para.from + para.text.indexOf('：') + 2
      const c = view.coordsAtPos(pos, 1)
      return { x: Math.round(c.left + 1), y: ${Math.round((geo.paraBox.top + geo.paraBox.bottom) / 2)} }
    })()`)
  if (!space2) {
    check('找到第二个空格位置', false)
  } else {
    await mouse('down', space2.x, space2.y, 1)
    await sleep(80)
    for (let i = 1; i <= 5; i++) {
      const x = Math.round(space2.x + ((geo.rowMid.x - space2.x) * i) / 5)
      const y = Math.round(space2.y + ((geo.rowMid.y - space2.y) * i) / 5)
      await mouse('move', x, y, 1)
      await sleep(40)
    }
    const eDuring = await snap()
    console.log(`    (拖动中) ${JSON.stringify({ text: eDuring.text.slice(0, 12), rects: eDuring.rects })}`)
    const spaceRect = (s: any): any =>
      s.rects.find(
        (r: any) =>
          r.width > 0.5 &&
          Math.abs(r.bottom - geo.paraFull.bottom) <= 1 &&
          Math.abs(r.top - geo.paraFull.top) <= 1
      )
    const rowRect = (s: any): any =>
      s.rects.find(
        (r: any) =>
          r.width > 0.5 &&
          Math.abs(r.bottom - geo.rowFull.bottom) <= 1 &&
          Math.abs(r.top - geo.rowFull.top) <= 1
      )
    const eOk = (s: any): boolean => {
      const sr = spaceRect(s)
      const rr = rowRect(s)
      return (
        s.text.startsWith('    ') &&
        s.text.includes('是群') &&
        s.rects.every((r: any) => !inGap(r)) &&
        !!sr &&
        sr.width > 8 &&
        sr.width < 17 &&
        Math.abs(sr.right - geo.tailEnd.x) <= 1.5 &&
        !!rr &&
        rr.left <= geo.rowFull.left + 2
      )
    }
    check('拖动中：起手空格之后的空格也被选中并高亮（不超过行尾空格范围，不画成整行空白）', eOk(eDuring), JSON.stringify({ text: eDuring.text.slice(0, 14), rects: eDuring.rects, tailEnd: geo.tailEnd.x, rowBox: geo.rowFull }))
    await mouse('up', geo.rowMid.x, geo.rowMid.y, 1)
    await sleep(350)
    const eAfter = await snap()
    console.log(`    (松手后) ${JSON.stringify({ text: eAfter.text.slice(0, 12), rects: eAfter.rects })}`)
    check('松手后：选区与拖动中一致，仍包含后面的空格', !eAfter.empty && eOk(eAfter), JSON.stringify({ text: eAfter.text.slice(0, 14), rects: eAfter.rects }))
  }

  // ---------- F. 同一段正文里不同位置的行(单行段/段首/段尾)选区高度一致 ----------
  console.log('\n【F】单行段、段首行、段尾行的选区框高度一致（都是完整行高）')
  const uniform = await evalJs<any>(`
    (async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => r(null)))
      const view = document.querySelector('.cm-content').cmTile.root.view
      const doc = view.state.doc
      const pick = []
      for (let n = 1; n <= doc.lines; n++) {
        const l = doc.line(n)
        if (l.text.startsWith('李群')) pick.push({ label: 'single', line: l.number, pos: l.from + 2 })
        if (l.text.startsWith('是群')) pick.push({ label: 'hardbreak-first', line: l.number, pos: l.from + 2 })
        if (l.text.startsWith('是光滑')) pick.push({ label: 'hardbreak-last', line: l.number, pos: l.from + 2 })
      }
      const out = []
      for (const p of pick) {
        view.dispatch({ selection: { anchor: p.pos, head: p.pos + 1 }, userEvent: 'select' })
        await raf(); await raf(); await raf()
        const needle = doc.line(p.line).text.slice(0, 4)
        const el = [...document.querySelectorAll('.cm-content .cm-line')].find(e => (e.textContent || '').startsWith(needle))
        const cs = el ? getComputedStyle(el) : null
        const rect = document.querySelector('.cm-selectionBackground')?.getBoundingClientRect()
        out.push({
          label: p.label,
          line: p.line,
          height: rect ? rect.height : 0,
          top: rect ? rect.top : 0,
          bottom: rect ? rect.bottom : 0,
          lineHeight: cs ? parseFloat(cs.lineHeight) : 0
        })
      }
      return out
    })()`)
  const uniformOut = uniform
  console.log(`    (各行选区) ${JSON.stringify(uniformOut)}`)
  const expectedLH = geo.lineHeight
  check(
    '单行段 / 段首行 / 段尾行的选区高度都等于完整行高，不随 text-box-trim 变短',
    uniformOut.length === 3 &&
      uniformOut.every((u: any) => Math.abs(u.height - expectedLH) <= 1 && Math.abs(u.lineHeight - expectedLH) <= 1),
    JSON.stringify({ uniform: uniformOut, expectedLH })
  )
  const uFirst = uniformOut.find((u: any) => u.label === 'hardbreak-first')
  const uLast = uniformOut.find((u: any) => u.label === 'hardbreak-last')
  check(
    '同段相邻行的选区框上下严丝合缝',
    !!uFirst &&
      !!uLast &&
      Math.abs(uFirst.bottom - uLast.top) <= 1,
    JSON.stringify({ uFirst, uLast })
  )


  console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}:${pass} 通过,${fail} 失败`)
  app.exit(fail === 0 ? 0 : 1)
}
void main()
