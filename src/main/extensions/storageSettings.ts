/**
 * 独立数据文件里的配置项。
 *
 * `imark.storageFile` 声明的字段（目前是 list / tags）把值写到扩展数据目录
 * 下的一个 JSON 文件，而不是 settings.json。这样语言候选这类长列表可以单独
 * 查看 / 备份，主配置文件只留开关和标量。
 */

import { existsSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from '../files'
import { extensionStorageDir } from './paths'

export function storageFilePath(id: string, file: string): string {
  return join(extensionStorageDir(id), file)
}

/** 同步读取：configFor 在构建扩展视图时是同步的，文件很小，读不到就回退默认值 */
export function readStorageValue(id: string, file: string): unknown {
  try {
    return JSON.parse(readFileSync(storageFilePath(id, file), 'utf8')) as unknown
  } catch {
    return undefined
  }
}

export async function writeStorageValue(id: string, file: string, value: unknown): Promise<void> {
  const path = storageFilePath(id, file)
  await mkdir(dirname(path), { recursive: true })
  await writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`)
}

/** 打开文件前确保它存在：还没有编辑过时，把当前生效值落盘 */
export async function ensureStorageValue(
  id: string,
  file: string,
  value: unknown
): Promise<string> {
  const path = storageFilePath(id, file)
  if (!existsSync(path)) await writeStorageValue(id, file, value)
  return path
}
