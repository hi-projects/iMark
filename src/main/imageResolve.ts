/**
 * 本地图片路径回退解析。
 *
 * 笔记移动目录后(例如把文件挪进更深一级文件夹),Markdown 里的相对路径
 * `../.assets/xxx.svg` 会指向一个不存在的目录,但文件本身仍在仓库的 `.assets/`
 * 里(或者仓库其它目录)。编辑/渲染态都不该因为这种目录调整直接坏掉:
 *
 *   - `imark://img` 协议读盘失败时,按文件名回退找到真实文件再返回;
 *   - 渲染层点画布右上角按钮时,通过 IPC 拿到真实路径交给扩展命令。
 *
 * 回退只在原路径不存在时触发,并且只允许落在当前文档目录 / 仓库根内,
 * 不扩大 imark:// 原本的文件读取范围。
 */
import { promises as fs } from 'node:fs'
import { basename, dirname, join, normalize } from 'node:path'
import { getSettingsSync } from './settings'
import { currentDocPath } from './window'
import { isInside, isInsideAny } from './paths'

const SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', 'out', 'dist', 'build', '.cache'])

function sameName(a: string, b: string): boolean {
  if (a === b) return true
  // Windows / macOS 文件系统大小写不敏感,Linux 上仍先认精确名,再做宽松匹配
  return process.platform !== 'linux' && a.toLowerCase() === b.toLowerCase()
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isFile()
  } catch {
    return false
  }
}

async function searchByname(dir: string, name: string, depth: number): Promise<string | null> {
  if (depth > 8) return null
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (entry.isFile() && sameName(entry.name, name)) return join(dir, entry.name)
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
    const hit = await searchByname(join(dir, entry.name), name, depth + 1)
    if (hit) return hit
  }
  return null
}

/** 允许回退搜索的根目录:当前文档所在目录与仓库根(与 imark:// 的允许范围一致) */
export function imageSearchRoots(): string[] {
  const roots: string[] = []
  const vault = getSettingsSync()?.vaultPath
  if (vault) roots.push(vault)
  const doc = currentDocPath()
  if (doc) {
    const dir = dirname(doc)
    if (dir && dir !== '.' && !roots.includes(dir)) roots.push(dir)
  }
  return roots
}

/**
 * 把请求的绝对路径解析成一个真实存在的图片文件路径。
 * 原路径存在时原样返回;否则按文件名先在 `.assets/` 里找,再在允许的根目录里搜。
 */
export async function resolveImageFile(raw: string): Promise<string | null> {
  if (!raw) return null
  const requested = normalize(raw)
  if (await isFile(requested)) return requested

  const name = basename(requested)
  if (!name) return null
  const roots = imageSearchRoots()
  if (roots.length === 0) return null

  // 最常见的情况:笔记被挪到别的目录,图片还在仓库根的 .assets/ 里
  const direct: string[] = []
  const vault = getSettingsSync()?.vaultPath
  if (vault) direct.push(join(vault, '.assets', name))
  const doc = currentDocPath()
  if (doc) direct.push(join(dirname(doc), '.assets', name))
  for (const candidate of direct) {
    if (roots.some(root => isInside(root, candidate)) && (await isFile(candidate))) {
      return candidate
    }
  }

  for (const root of roots) {
    const hit = await searchByname(root, name, 0)
    if (hit && isInsideAny(roots, hit)) return hit
  }
  return null
}
