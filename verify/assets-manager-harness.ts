/**
 * 资产管理(设置 → 资产管理)验收。
 *
 * 断言:
 *   A 文件树工具栏已去掉资产管理按钮;设置左栏有「资产管理」入口且排在「系统」上方,
 *     页面标题为「资产管理」
 *   B 内容在设置卡片内;刷新 / 移除未关联 / 打开资产目录都是图标按钮;
 *     列出仓库 .assets/ 里的每个资产及大小 / 引用数,行内不直接显示关联文档,
 *     悬停资产行才浮出关联文档位置与预览图(滚动滚轮可缩放);未关联资产有标记
 *   C 在悬停浮层里点击文档引用 → 关闭设置、打开对应文档并跳转到引用所在行
 *   D 单个未关联资产可移除;批量移除只移除未关联的资产,有引用的资产保留
 *
 * 跑法(先 `npm run build`,后台不弹窗):
 *   IMARK_VERIFY_HIDDEN=1 node verify/run.mjs assets-manager
 */

import { app, BrowserWindow, protocol, shell } from 'electron'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { loadSettings } from '../src/main/settings'
import { createMainWindow } from '../src/main/window'

protocol.registerSchemesAsPrivileged([
  { scheme: 'imark', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

// 验收窗口一律不显示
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

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    console.error('拒绝运行:必须带 --user-data-dir(用 `node verify/run.mjs assets-manager` 跑会自动带上)')
    app.exit(2)
    return
  }

  app.on('window-all-closed', () => {})
  await app.whenReady()

  // 回收站用 rm 模拟,不依赖系统桌面环境
  ;(shell as unknown as { trashItem: unknown }).trashItem = async (p: string) => {
    await rm(p, { force: true })
  }
  let openedDir: string | null = null
  ;(shell as unknown as { openPath: unknown }).openPath = async (p: string) => {
    openedDir = p
    return ''
  }

  registerIpc()
  registerImarkProtocol()

  const ud = app.getPath('userData')
  const vault = join(ud, 'vault')
  await rm(vault, { recursive: true, force: true })
  await mkdir(join(vault, '.assets'), { recursive: true })
  await mkdir(join(vault, 'sub'), { recursive: true })

  const assets = join(vault, '.assets')
  const image1 = 'image-20260101-010101-abcdef01.png'
  const image2 = 'image-20260101-010102-abcdef02.png'
  const manual = 'manual.png'
  const orphan1 = 'orphan-one.png'
  const orphan2 = 'orphan-two.png'
  for (const name of [image1, image2, manual, orphan1, orphan2]) {
    await writeFile(join(assets, name), PNG)
  }

  const noteText = [
    '# 笔记',
    '',
    '正文第一行',
    '',
    `![图](${image1})`,
    `![另一张](${image2})`,
    ''
  ].join('\n')
  const note = join(vault, '笔记.md')
  await writeFile(note, noteText, 'utf8')

  const subText = ['# 子目录', '', `![手册](../.assets/${manual})`, ''].join('\n')
  const subNote = join(vault, 'sub', '另一篇.md')
  await writeFile(subNote, subText, 'utf8')

  await writeFile(
    join(ud, 'settings.json'),
    JSON.stringify(
      {
        skipVaultPicker: true,
        vaultPath: vault,
        vaults: [vault],
        lastFile: note,
        marketUrl: '',
        autoSaveMode: 'off'
      },
      null,
      2
    ),
    'utf8'
  )

  const settings = await loadSettings()
  const win = createMainWindow(settings)
  win.setContentSize(1100, 820)
  const wc = win.webContents
  await new Promise<void>(resolve => wc.once('did-finish-load', () => resolve()))

  const evalJs = <T>(code: string): Promise<T> => wc.executeJavaScript(code, true) as Promise<T>
  async function waitFor(code: string, ms = 8000): Promise<boolean> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      if (await evalJs<boolean>(`(() => { try { return !!(${code}) } catch { return false } })()`)) return true
      await sleep(60)
    }
    return false
  }

  check('仓库树已加载', await waitFor(`document.querySelector('.explorer-list .explorer-name')`))
  await sleep(300)

  // ---------- 主题化 tooltip(替代原生 title) ----------
  console.log('\n【T】全局 tooltip 适配主题')
  check(
    '悬停带 title 的元素弹出主题化 tooltip',
    await evalJs<boolean>(`(() => {
      const btn = document.querySelector('.explorer-header button[title="刷新"]')
      if (!btn) return false
      btn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      return true
    })()`)
  )
  check('tooltip 出现且文字为「刷新」', await waitFor(`document.querySelector('.app-tooltip')?.textContent?.trim() === '刷新'`))
  check(
    '显示期间移除了原生 title,避免双提示',
    await evalJs<boolean>(`!document.querySelector('.explorer-header button[title="刷新"]')`)
  )
  check(
    'tooltip 使用主题变量着色(不是原生白框)',
    await evalJs<boolean>(`(() => {
      const tip = document.querySelector('.app-tooltip')
      if (!tip) return false
      const style = getComputedStyle(tip)
      return style.position === 'fixed' && style.pointerEvents === 'none' && style.backgroundColor !== 'rgb(255, 255, 255)' || getComputedStyle(document.documentElement).getPropertyValue('--bg-editor').trim() === '#ffffff' && style.borderStyle === 'solid'
    })()`)
  )
  await evalJs(`(() => {
    const btn = document.querySelector('.explorer-header button:not([title])')
    btn?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: null }))
    return true
  })()`)
  check('移出后 tooltip 消失并恢复 title', await waitFor(`!document.querySelector('.app-tooltip') && !!document.querySelector('.explorer-header button[title="刷新"]')`))

  // ---------- A ----------
  console.log('\n【A】设置页入口与位置')
  check(
    '文件树工具栏不再有资产管理按钮',
    await evalJs<boolean>(`!document.querySelector('.explorer-header button[title="资产管理器"], .explorer-header button[data-explorer-assets]')`)
  )
  await evalJs(`(() => { document.querySelector('.status-bar button[title^="设置"]')?.click(); return true })()`)
  check('打开设置面板', await waitFor(`document.querySelector('.settings-dialog')`))
  const navInfo = await evalJs<{ texts: string[]; index: number; systemIndex: number }>(`(() => {
    const items = [...document.querySelectorAll('.settings-nav-item')]
    return {
      texts: items.map(el => el.textContent.trim()),
      index: items.findIndex(el => el.textContent.trim() === '资产管理'),
      systemIndex: items.findIndex(el => el.textContent.trim() === '系统')
    }
  })()`)
  check(
    '设置左栏有「资产管理」入口',
    navInfo.index >= 0,
    JSON.stringify(navInfo.texts)
  )
  check(
    '「资产管理」排在「系统」上方',
    navInfo.index >= 0 && navInfo.systemIndex >= 0 && navInfo.index < navInfo.systemIndex,
    `${navInfo.index} vs ${navInfo.systemIndex}`
  )
  await evalJs(`(() => {
    const item = [...document.querySelectorAll('.settings-nav-item')].find(el => el.textContent.trim() === '资产管理')
    item?.click()
    return true
  })()`)
  check('打开设置面板的资产管理页', await waitFor(`document.querySelector('.assets-settings')`))
  check(
    '设置页标题为「资产管理」',
    (await evalJs<string>(`document.querySelector('.settings-main-header h1')?.textContent ?? ''`)) ===
      '资产管理'
  )
  check(
    '资产内容分成关联/未关联两个模块,各自放在设置卡片内',
    await evalJs<boolean>(`(() => {
      const linked = document.querySelector('[data-group="linked"]')
      const orphan = document.querySelector('[data-group="orphan"]')
      return !!linked?.querySelector('.settings-card.assets-card') &&
        !!orphan?.querySelector('.settings-card.assets-card') &&
        linked.querySelector('.settings-section-title')?.textContent?.includes('关联文档资产') &&
        orphan.querySelector('.settings-section-title')?.textContent?.includes('未关联文档资产') &&
        !document.querySelector('.assets-settings')?.textContent?.includes('管理仓库资产，包含图像、画布等')
    })()`)
  )

  // ---------- B ----------
  console.log('\n【B】资产列表与文档引用')
  check(
    '资产列表加载完成',
    await waitFor(`document.querySelectorAll('.assets-item').length === 5`)
  )
  check(
    '刷新 / 移除未关联 / 打开资产目录都是图标按钮(无文字)',
    await evalJs<boolean>(`(() => {
      const pick = sel => document.querySelector(sel)
      const refresh = pick('[data-assets-refresh]')
      const clean = pick('[data-assets-clean]')
      const openDir = pick('[data-assets-open-dir]')
      return !!refresh && !!clean && !!openDir &&
        refresh.textContent.trim() === '' && clean.textContent.trim() === '' && openDir.textContent.trim() === '' &&
        !!refresh.querySelector('svg') && !!clean.querySelector('svg') && !!openDir.querySelector('svg') &&
        refresh.title === '刷新' && openDir.title === '打开资产目录'
    })()`)
  )
  openedDir = null
  await evalJs(`(() => { document.querySelector('[data-assets-open-dir]')?.click(); return true })()`)
  const dirOpened = await (async () => {
    for (let i = 0; i < 80; i++) {
      if (openedDir) return true
      await sleep(60)
    }
    return false
  })()
  check('点击打开资产目录图标调用系统打开 .assets', dirOpened && openedDir === join(vault, '.assets'), String(openedDir))
  const listed = await evalJs<
    {
      name: string
      badge: string
      inlineRefs: number
      hasRemove: boolean
    }[]
  >(`[...document.querySelectorAll('.assets-item')].map(item => ({
    name: item.dataset.assetName,
    badge: item.querySelector('.assets-badge')?.textContent?.trim() ?? '',
    inlineRefs: item.querySelectorAll('.assets-ref').length,
    hasRemove: !!item.querySelector('[data-asset-remove]')
  }))`)
  const byName = new Map(listed.map(item => [item.name, item]))
  check(
    '列出全部 5 个资产',
    listed.length === 5 && listed.every(item => item.name.endsWith('.png')),
    JSON.stringify(listed.map(i => i.name))
  )
  const groups = await evalJs<{ linked: string[]; orphan: string[]; heads: string[] }>(`(() => {
    const names = sel => [...document.querySelectorAll(sel + ' .assets-item')].map(el => el.dataset.assetName)
    return {
      linked: names('[data-group="linked"]'),
      orphan: names('[data-group="orphan"]'),
      heads: [...document.querySelectorAll('.assets-section .settings-section-title')].map(el => el.textContent.trim())
    }
  })()`)
  check(
    '已关联文档与未关联文档分成两组',
    groups.linked.length === 3 &&
      groups.linked.includes(image1) &&
      groups.linked.includes(image2) &&
      groups.linked.includes(manual) &&
      groups.orphan.length === 2 &&
      groups.orphan.includes(orphan1) &&
      groups.orphan.includes(orphan2),
    JSON.stringify(groups)
  )
  check(
    '两个模块标题分别为「关联文档资产」与「未关联文档资产」',
    groups.heads.some(t => t.includes('关联文档资产')) && groups.heads.some(t => t.includes('未关联文档资产')),
    JSON.stringify(groups.heads)
  )
  check(
    '资产行内不直接显示关联文档',
    listed.every(item => item.inlineRefs === 0) &&
      (await evalJs<boolean>(`!document.querySelector('.assets-ref-popover')`))
  )

  type RefInfo = { docRel: string; line: string; column: string }
  const hoverRefs = async (name: string): Promise<RefInfo[]> => {
    await evalJs(`(() => {
      const item = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(name)}]')
      item?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      return !!item
    })()`)
    const ready = await waitFor(
      `document.querySelector('.assets-ref-popover') && getComputedStyle(document.querySelector('.assets-ref-popover')).visibility !== 'hidden'`
    )
    if (!ready) {
      await evalJs(`(() => {
        const item = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(name)}]')
        item?.dispatchEvent(new MouseEvent('mouseleave'))
        return true
      })()`)
      await sleep(220)
      return []
    }
    const refs = await evalJs<RefInfo[]>`[...document.querySelectorAll('.assets-ref-popover .assets-ref')].map(r => ({
      docRel: r.textContent.trim(),
      line: r.dataset.line,
      column: r.dataset.column
    }))`
    await evalJs(`(() => {
      const item = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(name)}]')
      item?.dispatchEvent(new MouseEvent('mouseleave'))
      return true
    })()`)
    await sleep(220)
    return refs
  }

  const refs1 = await hoverRefs(image1)
  check(
    '悬停资产行浮现关联文档: 笔记.md:5',
    refs1.length === 1 && refs1[0]!.docRel === '笔记.md:5' && !byName.get(image1)?.hasRemove,
    JSON.stringify(refs1)
  )
  // 悬停浮层里还要有资产预览图
  await evalJs(`(() => {
    const item = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(image1)}]')
    item?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    return !!item
  })()`)
  check(
    '悬停浮层显示资产预览图',
    await waitFor(`document.querySelector('.assets-ref-popover .assets-ref-preview')?.src?.includes(${JSON.stringify(encodeURIComponent(join(vault, '.assets', image1)))})`)
  )
  check(
    '预览图默认缩放为 200%',
    await evalJs<boolean>(`document.querySelector('.assets-ref-preview-zoom')?.textContent?.trim() === '200%'`)
  )
  check(
    '资产预览图成功加载',
    await waitFor(`(() => {
      const img = document.querySelector('.assets-ref-popover .assets-ref-preview')
      return !!img && img.complete && img.naturalWidth > 0
    })()`)
  )
  check(
    '悬浮框为左右结构:预览图在左,关联文档在右',
    await evalJs<boolean>(`(() => {
      const wrap = document.querySelector('.assets-ref-preview-wrap')
      const info = document.querySelector('.assets-ref-info')
      if (!wrap || !info) return false
      const a = wrap.getBoundingClientRect()
      const b = info.getBoundingClientRect()
      return a.left < b.left && a.right <= b.left + 1 && a.top < b.bottom && b.top < a.bottom + 40
    })()`)
  )
  // 悬停到预览图上滚动滚轮支持缩放,且悬浮框跟着图片一起缩放
  const measurePreview = (): Promise<{
    imgW: number
    boxW: number
    boxH: number
    popW: number
    popH: number
    popRight: number
    boxRight: number
    boxLeft: number
    popLeft: number
    label: string
  }> =>
    evalJs(`(() => {
      const wrap = document.querySelector('.assets-ref-preview-wrap')
      const img = wrap?.querySelector('.assets-ref-preview')
      const pop = document.querySelector('.assets-ref-popover')
      const wr = wrap?.getBoundingClientRect()
      const ir = img?.getBoundingClientRect()
      const pr = pop?.getBoundingClientRect()
      return {
        imgW: ir?.width ?? 0,
        boxW: wr?.width ?? 0,
        boxH: wr?.height ?? 0,
        popW: pr?.width ?? 0,
        popH: pr?.height ?? 0,
        popRight: pr?.right ?? 0,
        boxRight: wr?.right ?? 0,
        boxLeft: wr?.left ?? 0,
        popLeft: pr?.left ?? 0,
        label: document.querySelector('.assets-ref-preview-zoom')?.textContent?.trim() ?? ''
      }
    })()`)
  const before = await measurePreview()
  await evalJs(`(() => {
    const wrap = document.querySelector('.assets-ref-preview-wrap')
    wrap?.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }))
    return true
  })()`)
  await sleep(120)
  const zoomedIn = await measurePreview()
  check(
    '预览图上滚轮向上放大,并显示缩放比例',
    zoomedIn.imgW > before.imgW + 0.5 && zoomedIn.label.includes('%'),
    JSON.stringify({ before, zoomedIn })
  )
  check(
    '缩放时预览悬浮框跟着一起变大',
    zoomedIn.boxW > before.boxW + 0.5 &&
      zoomedIn.boxH > before.boxH + 0.5 &&
      zoomedIn.popW > before.popW + 0.5,
    JSON.stringify({ before, zoomedIn })
  )
  check(
    '放大后图像仍在悬浮框内(不超出)',
    zoomedIn.boxLeft >= zoomedIn.popLeft - 1 && zoomedIn.boxRight <= zoomedIn.popRight + 1,
    JSON.stringify(zoomedIn)
  )
  await evalJs(`(() => {
    const wrap = document.querySelector('.assets-ref-preview-wrap')
    wrap?.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }))
    return true
  })()`)
  await sleep(120)
  const zoomedOut = await measurePreview()
  check(
    '预览图上滚轮向下缩小,悬浮框跟着变小',
    zoomedOut.imgW < zoomedIn.imgW - 0.5 &&
      zoomedOut.boxW < zoomedIn.boxW - 0.5 &&
      zoomedOut.popW <= zoomedIn.popW,
    JSON.stringify({ zoomedIn, zoomedOut })
  )
  // 连续放大到上限,确认极端比例下同样不溢出
  for (let i = 0; i < 14; i++) {
    await evalJs(`(() => {
      document.querySelector('.assets-ref-preview-wrap')?.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }))
      return true
    })()`)
  }
  await sleep(120)
  const maxZoom = await measurePreview()
  check(
    '放大到最大比例后图像仍被悬浮框容纳',
    maxZoom.boxLeft >= maxZoom.popLeft - 1 &&
      maxZoom.boxRight <= maxZoom.popRight + 1 &&
      maxZoom.popW >= maxZoom.boxW,
    JSON.stringify(maxZoom)
  )

  await evalJs(`(() => {
    document.querySelector('.assets-item[data-asset-name=${JSON.stringify(image1)}]')?.dispatchEvent(new MouseEvent('mouseleave'))
    return true
  })()`)
  await sleep(320)

  // 模拟从资产行穿过相邻行移进浮层:浮层不能被路径上的其他行(尤其是未关联行)顶掉
  await evalJs(`(() => {
    const item = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(image1)}]')
    item?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    return !!item
  })()`)
  await waitFor(`document.querySelector('.assets-ref-popover .assets-ref')`)
  await evalJs(`(() => {
    const orphan = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(orphan1)}]')
    orphan?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    return true
  })()`)
  await sleep(60)
  await evalJs(`(() => {
    document.querySelector('.assets-ref-popover')?.dispatchEvent(new MouseEvent('mouseenter'))
    return true
  })()`)
  await sleep(320)
  const stayed = await evalJs<boolean>(`!!document.querySelector('.assets-ref-popover') && document.querySelector('.assets-ref-popover .assets-ref')?.textContent?.includes('笔记.md:5')`)
  check('从资产行移入浮层途中经过其他行,浮层仍保留', stayed)
  await evalJs(`(() => {
    document.querySelector('.assets-ref-popover')?.dispatchEvent(new MouseEvent('mouseleave'))
    document.querySelector('.assets-item[data-asset-name=${JSON.stringify(image1)}]')?.dispatchEvent(new MouseEvent('mouseleave'))
    return true
  })()`)
  await sleep(320)
  check('离开后浮层消失', await evalJs<boolean>(`!document.querySelector('.assets-ref-popover')`))

  const refs2 = await hoverRefs(image2)
  check(
    '同一文档第二处引用定位到 笔记.md:6',
    refs2.length === 1 && refs2[0]!.docRel === '笔记.md:6',
    JSON.stringify(refs2)
  )
  const refsManual = await hoverRefs(manual)
  check(
    '子目录笔记的 `../.assets/` 引用显示为 sub/另一篇.md:3',
    refsManual.length === 1 && refsManual[0]!.docRel === 'sub/另一篇.md:3',
    JSON.stringify(refsManual)
  )
  const o1 = byName.get(orphan1)
  const o2 = byName.get(orphan2)
  check(
    '未关联资产不显示「未关联文档」标签,并提供移除按钮',
    !!o1 &&
      !!o2 &&
      o1.inlineRefs === 0 &&
      o1.badge === '' &&
      o1.hasRemove &&
      o2.hasRemove &&
      !(await evalJs<boolean>(`!!document.querySelector('[data-group="orphan"] .assets-badge')`)),
    JSON.stringify([o1, o2])
  )
  await evalJs(`(() => {
    const item = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(orphan1)}]')
    item?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    return !!item
  })()`)
  check(
    '悬停未关联资产也显示资产预览图(不含关联文档)',
    await waitFor(`(() => {
      const pop = document.querySelector('.assets-ref-popover')
      const img = pop?.querySelector('.assets-ref-preview')
      return !!img && img.complete && img.naturalWidth > 0 &&
        !pop.querySelector('.assets-ref') &&
        !pop.querySelector('.assets-ref-info')
    })()`)
  )
  await evalJs(`(() => {
    const item = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(orphan1)}]')
    const btn = item?.querySelector('[data-asset-remove]')
    btn?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    return !!btn
  })()`)
  check(
    '鼠标移到移除按钮附近时预览浮层不生效并收起',
    await waitFor(`!document.querySelector('.assets-ref-popover')`, 3000)
  )
  await evalJs(`(() => {
    document.querySelector('.assets-item[data-asset-name=${JSON.stringify(orphan1)}]')?.dispatchEvent(new MouseEvent('mouseleave'))
    return true
  })()`)
  await sleep(320)
  check(
    '模块标题旁不再显示数量角标',
    await evalJs<boolean>(`(() => {
      const titles = [...document.querySelectorAll('.assets-section .settings-section-title')].map(el => el.textContent.trim())
      return !document.querySelector('.assets-section-count') &&
        titles.length === 2 &&
        titles.includes('关联文档资产') &&
        titles.includes('未关联文档资产')
    })()`)
  )

  // ---------- C ----------
  console.log('\n【C】点击引用位置 → 打开文档并跳到对应行')
  await evalJs(`(() => {
    const item = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(manual)}]')
    item?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    return !!item
  })()`)
  check(
    '悬停后出现跨文档引用浮层',
    await waitFor(`document.querySelector('.assets-ref-popover .assets-ref')`)
  )
  const clickedRef = await evalJs<boolean>(`(() => {
    const btn = document.querySelector('.assets-ref-popover .assets-ref')
    if (!btn) return false
    btn.click()
    return true
  })()`)
  check('点击 sub/另一篇.md:3 引用', clickedRef)
  check('设置面板已关闭', await waitFor(`!document.querySelector('.settings-mask')`))
  check(
    '激活了被引用的文档标签',
    await waitFor(
      `document.querySelector('.tab-active .tab-title')?.textContent?.includes('另一篇')`
    )
  )
  await sleep(300)
  const caretInfo = await evalJs<{ line: string | null; activeTab: string | null }>(`(() => {
    const sel = window.getSelection()
    const anchor = sel && sel.anchorNode
    const el = anchor ? (anchor.nodeType === 3 ? anchor.parentElement : anchor) : null
    const lineEl = el ? el.closest('.cm-line') : null
    return {
      line: lineEl ? lineEl.textContent : null,
      activeTab: document.querySelector('.tab-active .tab-title')?.textContent ?? null
    }
  })()`)
  check(
    '光标落在引用所在行(第 3 行含 manual.png)',
    !!caretInfo.line && caretInfo.line.includes('manual.png'),
    JSON.stringify(caretInfo)
  )

  // ---------- D ----------
  console.log('\n【D】移除未关联资产')
  await evalJs(`(() => {
    window.__nativeConfirmCalled = false
    window.confirm = () => {
      window.__nativeConfirmCalled = true
      return true
    }
    document.querySelector('.status-bar button[title^="设置"]')?.click()
    return true
  })()`)
  check('重新打开资产管理页', await waitFor(`document.querySelectorAll('.assets-item').length === 5`))

  check(
    '点击单个未关联资产的移除按钮',
    await evalJs<boolean>(`(() => {
      const item = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(orphan1)}]')
      const btn = item?.querySelector('[data-asset-remove]')
      if (!btn) return false
      btn.click()
      return true
    })()`)
  )
  check(
    '点击移除按钮弹出主题化确认框',
    await waitFor(`document.querySelector('.assets-confirm-mask .assets-confirm-dialog')`)
  )
  check(
    '确认框走应用样式而不是原生 confirm',
    await evalJs<boolean>(`(() => {
      const el = document.querySelector('.assets-confirm-dialog')
      if (!el) return false
      const style = getComputedStyle(el)
      return window.__nativeConfirmCalled === false &&
        el.classList.contains('line-dialog') &&
        style.backgroundColor !== 'rgb(255, 255, 255)' || getComputedStyle(document.documentElement).getPropertyValue('--bg-editor').trim() === '#ffffff' && style.borderStyle === 'solid'
    })()`)
  )
  check(
    '确认框里说明待移除对象',
    await evalJs<boolean>(`document.querySelector('.assets-confirm-message')?.textContent?.includes(${JSON.stringify(orphan1)})`)
  )
  check(
    '点取消关闭确认框且不删除',
    await evalJs<boolean>(`(() => {
      const btn = [...document.querySelectorAll('.assets-confirm-dialog .line-dialog-btn')].find(el => el.textContent.trim() === '取消')
      if (!btn) return false
      btn.click()
      return true
    })()`) &&
      (await waitFor(`!document.querySelector('.assets-confirm-mask')`)) &&
      existsSync(join(assets, orphan1))
  )
  check(
    '再次点击移除按钮',
    await evalJs<boolean>(`(() => {
      const item = document.querySelector('.assets-item[data-asset-name=${JSON.stringify(orphan1)}]')
      const btn = item?.querySelector('[data-asset-remove]')
      if (!btn) return false
      btn.click()
      return true
    })()`) && (await waitFor(`document.querySelector('.assets-confirm-dialog')`))
  )
  check(
    '点击确认框里的移除按钮',
    await evalJs<boolean>(`(() => {
      const btn = document.querySelector('.assets-confirm-dialog .assets-confirm-danger')
      if (!btn) return false
      btn.click()
      return true
    })()`)
  )
  check(
    '单个未关联资产从列表消失',
    await waitFor(`!document.querySelector('.assets-item[data-asset-name=${JSON.stringify(orphan1)}]')`)
  )
  check('单个未关联资产已从磁盘移除', !existsSync(join(assets, orphan1)))
  check('其他资产仍在磁盘上', existsSync(join(assets, image1)) && existsSync(join(assets, orphan2)))

  check(
    '批量「移除未关联资产」按钮可用',
    await evalJs<boolean>(`(() => {
      const btn = document.querySelector('[data-assets-clean]')
      if (!btn || btn.disabled) return false
      btn.click()
      return true
    })()`)
  )
  check(
    '批量移除同样弹出主题化确认框',
    await waitFor(`document.querySelector('.assets-confirm-dialog')`)
  )
  check(
    '确认批量移除',
    await evalJs<boolean>(`(() => {
      const btn = document.querySelector('.assets-confirm-dialog .assets-confirm-danger')
      if (!btn) return false
      btn.click()
      return true
    })()`)
  )
  check(
    '剩余未关联资产也从列表消失',
    await waitFor(`document.querySelectorAll('.assets-item').length === 3 && !document.querySelector('.assets-item[data-asset-name=${JSON.stringify(orphan2)}]')`)
  )
  check('全程没有调用原生 window.confirm', await evalJs<boolean>(`window.__nativeConfirmCalled === false`))
  check('剩余未关联资产已从磁盘移除', !existsSync(join(assets, orphan2)))
  check(
    '未关联模块保留但清空,显示空状态,关联模块仍有 3 项',
    await waitFor(`document.querySelectorAll('[data-group="orphan"] .assets-item').length === 0 && (document.querySelector('[data-group="orphan"] .assets-notice')?.textContent?.includes('没有未关联文档的资产') ?? false)`) &&
      (await evalJs<boolean>(`document.querySelectorAll('[data-group="linked"] .assets-item').length === 3`))
  )
  check(
    '有文档引用的资产全部保留(磁盘与列表)',
    existsSync(join(assets, image1)) &&
      existsSync(join(assets, image2)) &&
      existsSync(join(assets, manual)) &&
      (await evalJs<number>(`document.querySelectorAll('.assets-item').length`)) === 3
  )
  check(
    '清理后按钮置灰(没有未关联资产)',
    await evalJs<boolean>(`document.querySelector('[data-assets-clean]')?.disabled === true`)
  )

  console.log(`\n结果:${pass} 通过,${fail} 失败`)
  for (const w of BrowserWindow.getAllWindows()) w.destroy()
  app.exit(fail === 0 ? 0 : 1)
}

void main()
