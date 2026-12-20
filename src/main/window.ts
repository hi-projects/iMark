import { app, BrowserWindow, shell } from 'electron'
import { join } from 'node:path'
import { IPC } from '@shared/ipc-channels'
import type { Settings, Theme } from '@shared/types'
import { appIconPng } from './appIcon'
import { getSettingsSync, onSettingsChanged } from './settings'
import { hasPendingOpenFile } from './openFile'
import { APP_USER_MODEL_ID, newWindowLauncher } from './launchArgs'
import { taskbarIconPath } from './system'

/**
 * 窗口图标(任务栏 / Alt+Tab / 窗口列表里那个)。
 *
 * **必须显式给,Linux 上的 Electron 不会自己去读 desktop 条目的 Icon=**:
 * 不给的话窗口的 `_NET_WM_ICON` 属性就是空的(xprop 实测 `not found`),
 * 那些地方显示的是 Electron 的默认图标 —— 和应用网格里的 iMark 图标对不上。
 *
 * 路径解析(`?asset` / 源码目录 / resources)见 appIcon.ts。
 */
function windowIcon(): string | undefined {
  return appIconPng()
}

/** 各主题的窗口底色,用于首帧(渲染完成前)避免白闪 */
const WINDOW_BG: Record<Theme, string> = { light: '#ffffff', dark: '#262626' }

/**
 * 无边框窗口(WCO)的顶部配色 —— 去掉 Windows 原生那条浅色标题栏,
 * 和 Obsidian / VSCode 一样让窗口控件直接浮在应用自己的顶栏上。
 *
 * `titleBarOverlay` 只画右上角控件那一块(实测 138×36 DIP),其余顶部区域
 * 仍是网页内容,所以颜色只要跟当前视图的顶部底色一致,视觉上就不存在"标题栏"。
 * 仓库选择页铺的是 --bg-editor,编辑器是 --bg-app;符号色用 --text-secondary。
 */
const WINDOW_CHROME: Record<Theme, { app: string; editor: string; symbol: string }> = {
  light: { app: '#f8f9fb', editor: '#ffffff', symbol: '#57606a' },
  dark: { app: '#212121', editor: '#262626', symbol: '#b3b3b3' }
}

/**
 * 设置页遮罩(rgba(0,0,0,0.45))压暗页面后,WCO 控件的系统绘制背景不会跟着暗,
 * 右上角就会浮出一块比周围浅的色块。这里按 0.55 的系数把三种颜色预先混好,
 * 设置页打开时切过去,关闭时切回来。
 */
const WINDOW_CHROME_DIMMED: Record<Theme, { app: string; editor: string; symbol: string }> = {
  light: { app: '#88898a', editor: '#8c8c8c', symbol: '#30353a' },
  dark: { app: '#121212', editor: '#151515', symbol: '#626262' }
}

/** 与 .tab-bar / 两侧顶栏同高(见 tabs.css):窗口控件正好占满顶部这一行 */
const TITLE_BAR_HEIGHT = 36

/** 当前视图决定顶部底色;由 setWindowView(渲染层切换视图时调用)更新 */
let currentView: 'picker' | 'editor' = 'picker'
/** 设置页打开时页面被遮罩压暗,WCO 配色也要暗一档 */
let chromeDimmed = false

/**
 * 选择页是固定尺寸的启动视图,不允许最大化。
 *
 * 拖拽区(`-webkit-app-region: drag`)在 Windows 上就是非客户区的标题栏:
 * 双击它、Aero Snap 拖到屏幕顶、系统菜单里的「最大化」都会把窗口放大。
 * `hookWindowMessage` 只能观察、不能吞消息,拦不住这些路径;直接把窗口设为
 * 不可最大化才是可靠的做法(右上角的最大化按钮会随之变灰,这是预期效果)。
 * 进入编辑器前必须先恢复,否则 setWindowView 里的 maximize() 会被忽略。
 */
function applyMaximizable(win: BrowserWindow, value: boolean): void {
  if (win.isMaximizable() !== value) win.setMaximizable(value)
}

function applyWindowChrome(w: BrowserWindow, theme: Theme, view: 'picker' | 'editor'): void {
  w.setBackgroundColor(WINDOW_BG[theme] ?? WINDOW_BG.light)
  // Windows / Linux 用 WCO 自绘标题栏;macOS 的交通灯保持原生
  if (process.platform === 'darwin') return
  const palette = chromeDimmed ? WINDOW_CHROME_DIMMED : WINDOW_CHROME
  const c = palette[theme] ?? palette.light
  w.setTitleBarOverlay({
    color: view === 'picker' ? c.editor : c.app,
    symbolColor: c.symbol,
    height: TITLE_BAR_HEIGHT
  })
}

/**
 * 仓库选择页的窗口尺寸。打开仓库后会最大化;取消最大化会回到这个尺寸。
 * 左右结构:左侧项目列表 + 右侧动作/表单,比原来的单列卡片宽一档。
 */
const PICKER_SIZE = { width: 900, height: 640 }

/**
 * 登记任务栏的「再启动一份」命令(Windows 专用)。
 *
 * 中键 / Shift+点击任务栏图标时,Windows 不是给现有窗口发事件,而是按窗口上登记的
 * `System.AppUserModel.RelaunchCommand` 再执行一次。给它加上 `--new-window`,
 * 新进程才知道这是用户明确要的新窗口,不会去恢复上次仓库、也不会被仓库占用协调
 * 挡回去(见 launchArgs.ts / vaultHandoff.ts)。
 *
 * 两个属性必须成对设置,而 `appId` 不设则整组都会被 Windows 忽略 —— 所以三者
 * 一起给。打包版的 appId 与 electron-builder.yml 保持一致,任务栏分组才对得上;
 * 开发版带 .dev 后缀(见 launchArgs.ts),否则会复用打包版 ID 上缓存的旧图标。
 *
 * **`appIconPath` 必须指一张真正的 `.ico`**。它写的是
 * `System.AppUserModel.RelaunchIconResource`,Windows 11 拿它画任务栏按钮的图标:
 *   - 指 `process.execPath`:开发版是 electron.exe(原子图标),打包版跳过 rcedit
 *     时 exe 也还是 Electron 图标 —— 两种都会把 iMark 顶掉(2026-10-25 实测);
 *   - 完全不传:也一样回落到 exe 的图标(同一天用纯绿图标验证过);
 *   - 指 asar 里的路径:Windows 打不开。
 * 所以用 `prepareTaskbarIcon()` 预先生成在数据根的那张(见 system.ts)。
 */
/**
 * 任务栏右键菜单里「Relaunch」那一项显示的名字。
 *
 * Windows 会根据 RelaunchCommand 在任务栏右键菜单里放一个条目(用 appIconPath
 * 的图标),名字取 `System.AppUserModel.RelaunchDisplayNameResource`。命令里带的
 * 是 `--new-window`(和中键/Shift+点击同一条),点它本来就是开一个新窗口,所以
 * 显示成应用名「iMark」会误导;直接叫「新建应用（New Window）」,并且不再另建 Tasks 分类 ——
 * 否则右键菜单里会同时出现「任务 → 新建窗口」和这个条目,两个做同一件事。
 */
export const TASKBAR_RELAUNCH_NAME = '新建应用（New Window）'

/**
 * 清掉旧版本登记过的任务栏 Jump List Tasks。
 *
 * Windows 按 AppUserModelID **持久缓存**自定义 Jump List:旧版本用 `setUserTasks`
 * 登记过「任务 → 新建窗口」,只停止调用并不会让这一栏消失(实测重启进程后旧缓存
 * 仍在右键菜单里)。必须提交一次空列表(`ICustomDestinationList::CommitList`)
 * 才会把它清掉。现在右键入口由 Relaunch 条目提供,不再有 Tasks 分类。
 */
export function clearLegacyTaskbarTasks(): void {
  if (process.platform !== 'win32') return
  try {
    app.setUserTasks([])
  } catch (err) {
    console.warn('[iMark] 清理旧任务栏任务失败:', err)
  }
}

function applyTaskbarRelaunch(win: BrowserWindow): void {
  if (process.platform !== 'win32') return
  // 开发版 process.execPath 是 electron.exe,得把应用目录也带上;打包版就是 exe 自己
  const relaunchCommand = newWindowLauncher(process.execPath, app.getAppPath(), app.isPackaged)
    .command
  const iconPath = taskbarIconPath()
  try {
    win.setAppDetails({
      appId: APP_USER_MODEL_ID,
      relaunchCommand,
      relaunchDisplayName: TASKBAR_RELAUNCH_NAME,
      ...(iconPath ? { appIconPath: iconPath, appIconIndex: 0 } : {})
    })
    if (!app.isPackaged) console.log(`[iMark] 任务栏「新开一个」命令:${relaunchCommand}`)
  } catch (err) {
    // 登记失败只影响任务栏中键/右键新开窗口,不该拦住应用启动
    console.warn('[iMark] 登记任务栏重启动命令失败:', err)
  }
}

let mainWindow: BrowserWindow | null = null
let dirty = false
/** 有未保存改动的标签页名(窗口关闭提示里列出来,免得只提当前那一个) */
let dirtyNames: string[] = []
let closing = false
let pendingSave = false
let currentFileName = '未命名'
let currentVaultName: string | null = null
let forceCloseTimer: ReturnType<typeof setTimeout> | null = null

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

/** 主窗口关闭后要做的事(目前是 app.quit);由 index.ts 设置 */
let mainWindowClosedHandler: (() => void) | null = null

export function setMainWindowClosedHandler(fn: () => void): void {
  mainWindowClosedHandler = fn
}

export function createMainWindow(
  settings: Settings,
  options?: { startAtPicker?: boolean }
): BrowserWindow {
  // 勾了「启动时直接打开上次仓库」就直接最大化开窗,免得先小后大地闪一下
  // (渲染层的视图切换发生在建窗之后)。带文件启动(双击 .md)同理:
  // 渲染层会直接进编辑器打开这份文件,窗口没理由先以选择页的尺寸露一下。
  // options.startAtPicker:任务栏「新开一个」明确要的是空窗口,别恢复上次仓库。
  const startAtPicker =
    options?.startAtPicker ??
    (!hasPendingOpenFile() && !(settings.skipVaultPicker && settings.vaultPath))
  currentView = startAtPicker ? 'picker' : 'editor'
  const chrome = WINDOW_CHROME[settings.theme] ?? WINDOW_CHROME.light
  mainWindow = new BrowserWindow({
    width: PICKER_SIZE.width,
    height: PICKER_SIZE.height,
    minWidth: 620,
    minHeight: 400,
    show: false,
    title: 'iMark',
    // 窗口与任务栏图标。不设的话 Windows 会退回 exe 自带的图标,
    // 而 dev 下 exe 是 node_modules 里的 electron,于是显示 Electron 默认的原子图标。
    icon: windowIcon(),
    // 按主题预设背景色,避免启动白闪
    backgroundColor: WINDOW_BG[settings.theme] ?? WINDOW_BG.light,
    /*
     * Windows / Linux:藏掉原生标题栏。系统的最小化/最大化/关闭仍由 WCO 画在
     * 右上角,颜色跟着主题走;顶部其余区域还是网页内容,由渲染层的拖拽区负责
     * 移动窗口。Linux 上这样才不会留一条跟应用主题无关的原生标题栏(系统是
     * 浅色主题、应用是深色时尤其刺眼)。
     * macOS 保持原生标题栏 —— 交通灯位置需要单独适配。
     */
    ...(process.platform === 'win32' || process.platform === 'linux'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            color: startAtPicker ? chrome.editor : chrome.app,
            symbolColor: chrome.symbol,
            height: TITLE_BAR_HEIGHT
          }
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // 把主题交给 preload,让首帧之前就定下 data-theme;否则深色主题下
      // body 会先按默认亮色画一帧,肉眼是白闪(见 preload/index.ts)
      additionalArguments: [`--imark-theme=${settings.theme}`]
    }
  })

  // 任务栏中键/Shift+点击新开窗口靠这条命令;必须在窗口建好后登记
  applyTaskbarRelaunch(mainWindow)

  // 隐藏原生菜单栏:菜单对象仍挂在窗口上,所以菜单里的加速键(Ctrl+N/O/S/P…)照常生效,
  // 只是不占窗口高度;非 auto-hide 模式,按 Alt 也不会再把它唤回来。
  // 注意别改成 Menu.setApplicationMenu(null) —— 那样菜单加速键会一并失效。
  mainWindow.setMenuBarVisibility(false)

  // show 之前就最大化,避免窗口先以小尺寸露一下
  if (!startAtPicker) mainWindow.maximize()
  // 选择页是固定尺寸的启动视图:双击拖拽区不该把它放大(见 setWindowView)
  else applyMaximizable(mainWindow, false)

  /*
   * show 之前再显式压一次窗口底色。
   *
   * 构造参数里的 `backgroundColor` 在 Linux 上不总能及时作用到原生窗口:窗口
   * 映射出来的第一帧会露出白色,深色主题下就是一次白闪。实测在 show 前调用
   * `setBackgroundColor` 后,首个可见帧就是主题底色。
   */
  mainWindow.once('ready-to-show', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.setBackgroundColor(WINDOW_BG[settings.theme] ?? WINDOW_BG.light)
    mainWindow.show()
  })
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // 渲染层内的导航一律拒绝,外部链接走 shell
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  mainWindow.on('close', e => {
    if (!app.isPackaged) {
      console.log(`[iMark] 窗口 close 事件 closing=${closing} dirty=${dirty}`)
    }
    if (closing) return
    /*
     * 没有脏文档也要让渲染层收一次尾:把当前文档的选区 / 滚动位置写进会话设置,
     * 下次启动恢复会话时才能回到关闭前的位置。渲染层没加载完(或崩溃)时不拦,
     * 照旧直接关;加载完的正常路径等它 notifySaveDone 后再放行。
     */
    if (!dirty) {
      if (mainWindow!.webContents.isLoading()) return
      e.preventDefault()
      if (pendingSave) return
      pendingSave = true
      mainWindow!.webContents.send(IPC.SaveBeforeClose)
      forceCloseTimer = setTimeout(() => {
        forceCloseTimer = null
        pendingSave = false
        closing = true
        mainWindow?.destroy()
      }, 1500)
      return
    }
    e.preventDefault()
    // 等渲染层弹主题化确认框;重复的 close 事件在等待期间直接忽略(关闭流程已经挂起)
    if (pendingSave) return
    pendingSave = true
    // 多标签页时脏的可能不止当前这一份。提示里把名字列全,
    // 否则「是否保存对 A 的更改」会让用户以为 B 的改动已经安全了
    const names = dirtyNames.length > 0 ? dirtyNames : [currentFileName]
    mainWindow!.webContents.send(IPC.CloseConfirm, { names })
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    // 退出决策交给 index.ts
    mainWindowClosedHandler?.()
  })

  // 切换主题时窗口底色与 WCO 配色跟着换。saveSettings 是唯一漏斗,挂在它上面
  // 能覆盖状态栏快捷键、设置面板、扩展改设置等所有路径
  const offSettings = onSettingsChanged((next, prev) => {
    if (next.theme === prev.theme || !mainWindow) return
    applyWindowChrome(mainWindow, next.theme, currentView)
  })
  mainWindow.once('closed', offSettings)

  return mainWindow
}

export function setDocDirty(value: boolean, names: string[] = []): void {
  dirty = value
  dirtyNames = names
}

/**
 * 渲染层报告它**实际画出来**的主题。
 *
 * 窗口控件那块(WCO)由主进程画,但它必须和界面同色。只靠「设置变了」触发
 * 不够:渲染层可能因为启动时的某一步失败而退回默认主题(见 App.vue 的启动
 * 兜底),这时设置没变、主进程也不会收到变更通知,右上角就会留下一块深色
 * 标题区。渲染层应用主题后主动报一次,颜色永远跟界面一致。
 */
export function setWindowTheme(theme: Theme): void {
  if (!mainWindow) return
  applyWindowChrome(mainWindow, theme, currentView)
}

/**
 * 设置页打开 / 关闭时切换 WCO 配色。
 *
 * 遮罩是网页内容,WCO 控件由系统绘制在上面,不会跟着压暗;颜色必须由主进程
 * 主动换一档,右上角才不会留一块突兀的浅色区域。
 */
export function setWindowDimmed(dimmed: boolean): void {
  if (chromeDimmed === dimmed) return
  chromeDimmed = dimmed
  if (!mainWindow) return
  applyWindowChrome(mainWindow, getSettingsSync()?.theme ?? 'light', currentView)
}

/**
 * 跟随视图切换窗口状态:仓库选择页是启动尺寸,打开仓库后最大化。
 *
 * 取消最大化时 Windows 会还原到最大化之前的尺寸,也就是建窗时的 PICKER_SIZE,
 * 所以不需要在这里显式设回尺寸。
 */
export function setWindowView(view: 'picker' | 'editor'): void {
  if (!mainWindow) return
  if (view !== currentView) {
    currentView = view
    // 两个视图的顶部底色不同(选择页 --bg-editor,编辑器 --bg-app),
    // WCO 那块也要跟着换,否则选择页右上角会出现一个色块
    applyWindowChrome(mainWindow, getSettingsSync()?.theme ?? 'light', view)
  }
  if (view === 'editor') {
    // 选择页把最大化关了,这里必须先打开,否则下面的 maximize() 不生效
    applyMaximizable(mainWindow, true)
    if (!mainWindow.isMaximized()) mainWindow.maximize()
  } else {
    if (mainWindow.isMaximized()) mainWindow.unmaximize()
    // 仓库选择页不允许放大:双击拖拽区(Windows 的标题栏双击)、系统菜单、
    // Aero Snap 都会被这一条挡住
    applyMaximizable(mainWindow, false)
  }
}

/**
 * 当前打开文档的绝对路径(null = 没打开文件)。
 *
 * 主进程需要它来回答两个问题:「imark:// 这个请求读的图片能不能读」
 * (见 protocol.ts 的 allowedRoots)与「扩展要写的这个文件是不是正开着的那个」。
 * 两者都不能靠猜 —— 主进程本来只拿得到标题里的文件名,而文件名不构成路径。
 */
let docPath: string | null = null

export function setCurrentDocPath(p: string | null): void {
  docPath = p || null
}

export function currentDocPath(): string | null {
  return docPath
}

/**
 * name 传 null 表示当前没有打开的文档。
 *
 * 两种「没有文档」要分开看,区别就在 vaultName:
 * - 仓库选择页:调用方连仓库名一起传 null,标题只留应用名;
 * - 已进入编辑器但没打开页面:仓库名照常传,标题显示「仓库名 - iMark」。
 *
 * 注意别用「vaultName 为空」来代替这个判断 —— 从编辑器退回选择页时
 * (requestVaultSwitch)仓库名仍然是设着的,那样会漏掉。
 */
export function setWindowTitle(name: string | null, isDirty: boolean, vaultName?: string | null): void {
  currentVaultName = vaultName ?? null
  if (name === null) {
    mainWindow?.setTitle(currentVaultName ? `${currentVaultName} - iMark` : 'iMark')
    return
  }
  currentFileName = name
  const parts = [`${isDirty ? '● ' : ''}${name}`]
  if (currentVaultName) parts.push(currentVaultName)
  parts.push('iMark')
  mainWindow?.setTitle(parts.join(' - '))
}

/** 渲染层保存流程结束后的回调(ok=true 时关闭窗口) */
/** 渲染层在关闭确认框里点了取消:解除挂起的关闭流程 */
export function cancelClose(): void {
  pendingSave = false
}

export function handleSaveDone(ok: boolean): void {
  if (forceCloseTimer) {
    clearTimeout(forceCloseTimer)
    forceCloseTimer = null
  }
  pendingSave = false
  if (ok) {
    closing = true
    mainWindow?.close()
  }
}
