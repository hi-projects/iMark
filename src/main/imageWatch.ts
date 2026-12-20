/**
 * 本地图片文件监听(渲染层 ImageWidget 登记当前显示中的图片路径)。
 *
 * 典型场景:笔记里嵌着 iDraw 画布 .svg,在独立 iDraw 应用里保存后文件发生变化;
 * 主进程监听到同一路径写入,通知渲染层换查询串重新读盘,不用切换源码/渲染态。
 *
 * 监听的是图片所在的**目录**而不是单个文件:保存常用临时文件 + rename 原子替换,
 * 直接 watch 文件在 Windows 上会在 rename 后失效。多个图片同目录共享一个 watcher。
 */
import { watch, type FSWatcher } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { IPC } from '@shared/ipc-channels'
import { getMainWindow } from './window'

interface WatchedFile {
  refs: number
  timer: ReturnType<typeof setTimeout> | null
  path: string
}

interface WatchedDir {
  watcher: FSWatcher
  files: Map<string, WatchedFile>
}

const dirs = new Map<string, WatchedDir>()
/** 规范化绝对路径 → 所属目录与目录内文件名 key */
const fileIndex = new Map<string, { dirKey: string; nameKey: string }>()

const NOTIFY_DEBOUNCE_MS = 120

function normPath(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function normName(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name
}

function notify(path: string): void {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return
  win.webContents.send(IPC.ImageChanged, path)
}

function scheduleNotify(entry: WatchedFile): void {
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = setTimeout(() => {
    entry.timer = null
    notify(entry.path)
  }, NOTIFY_DEBOUNCE_MS)
}

function closeDir(dirKey: string): void {
  const dir = dirs.get(dirKey)
  if (!dir) return
  for (const file of dir.files.values()) {
    if (file.timer) clearTimeout(file.timer)
  }
  try {
    dir.watcher.close()
  } catch {
    /* ignore */
  }
  dirs.delete(dirKey)
}

/** 渲染层显示了一张本地图片:登记监听(同路径按引用计数复用) */
export function watchImage(raw: string): void {
  if (typeof raw !== 'string' || !raw) return
  const abs = resolve(raw)
  const key = normPath(abs)
  const existing = fileIndex.get(key)
  if (existing) {
    const dir = dirs.get(existing.dirKey)
    const file = dir?.files.get(existing.nameKey)
    if (file) {
      file.refs += 1
      return
    }
    fileIndex.delete(key)
  }
  const dirPath = dirname(abs)
  const dirKey = normPath(dirPath)
  const nameKey = normName(basename(abs))
  let dir = dirs.get(dirKey)
  if (!dir) {
    try {
      const watcher = watch(dirPath, { persistent: false }, (_event, filename) => {
        const current = dirs.get(dirKey)
        if (!current) return
        if (filename != null) {
          const name = normName(basename(String(filename)))
          const file = current.files.get(name)
          if (file) scheduleNotify(file)
          return
        }
        // 某些文件系统不提供 filename:同目录下登记的图片都通知一次
        for (const file of current.files.values()) scheduleNotify(file)
      })
      watcher.on('error', () => closeDir(dirKey))
      dir = { watcher, files: new Map() }
      dirs.set(dirKey, dir)
    } catch {
      return
    }
  }
  dir.files.set(nameKey, { refs: 1, timer: null, path: abs })
  fileIndex.set(key, { dirKey, nameKey })
}

/** 图片不再显示(切到源码态 / 面板关闭):释放引用,目录里没人看了就关掉 watcher */
export function unwatchImage(raw: string): void {
  if (typeof raw !== 'string' || !raw) return
  const key = normPath(raw)
  const index = fileIndex.get(key)
  if (!index) return
  const dir = dirs.get(index.dirKey)
  const file = dir?.files.get(index.nameKey)
  if (!dir || !file) {
    fileIndex.delete(key)
    return
  }
  file.refs -= 1
  if (file.refs > 0) return
  if (file.timer) clearTimeout(file.timer)
  dir.files.delete(index.nameKey)
  fileIndex.delete(key)
  if (dir.files.size === 0) closeDir(index.dirKey)
}

export function stopImageWatchers(): void {
  for (const dirKey of [...dirs.keys()]) closeDir(dirKey)
  fileIndex.clear()
}
