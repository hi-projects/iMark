/**
 * 资产管理(设置 → 资产管理)的数据装配与跳转。
 *
 * 主进程按磁盘扫描 `.assets/` 与仓库笔记;渲染层再把**有未保存改动的打开标签**
 * 合并进来 —— 刚粘贴、还没保存的图片在磁盘笔记里还没有引用,不合并就会被误判为
 * 未关联资产。清理时只把合并后确实无引用的名字交给主进程,主进程还会再复核一遍。
 */

import { nextTick } from 'vue'
import { EditorSelection } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { VaultAsset, VaultAssetReference } from '@shared/types'
import { findAssetReferences } from '@shared/imageAssets'
import { appStore, closeSettings, editorHolder } from '../stores/app'
import { isInside, relativeTo } from '../utils/paths'
import { activateTab, tabByPath, tabText } from './tabs'
import { openFileByPath } from './fileService'
import { api } from './api'

/** 把打开标签(有未保存改动)的引用合并进主进程返回的资产列表 */
function mergeOpenTabs(vaultPath: string, disk: VaultAsset[]): VaultAsset[] {
  if (disk.length === 0) return disk
  const names = disk.map(asset => asset.name)
  const dirtyDocs: { path: string; byAsset: Map<string, VaultAssetReference[]> }[] = []
  const openDocPaths = new Set<string>()

  for (const tab of appStore.tabs) {
    if (tab.kind !== 'markdown' || !tab.filePath || !tab.dirty) continue
    if (!isInside(vaultPath, tab.filePath)) continue
    const text = tabText(tab.id, { flush: false }) ?? ''
    const rel = relativeTo(vaultPath, tab.filePath)?.replace(/\\/g, '/') ?? tab.fileName
    const byAsset = new Map<string, VaultAssetReference[]>()
    for (const hit of findAssetReferences(text, names)) {
      const list = byAsset.get(hit.name) ?? []
      list.push({ docPath: tab.filePath, docRel: rel, line: hit.line, column: hit.column })
      byAsset.set(hit.name, list)
    }
    openDocPaths.add(tab.filePath)
    dirtyDocs.push({ path: tab.filePath, byAsset })
  }

  if (dirtyDocs.length === 0) return disk

  return disk.map(asset => {
    const references = asset.references.filter(ref => !openDocPaths.has(ref.docPath))
    for (const doc of dirtyDocs) {
      const hit = doc.byAsset.get(asset.name)
      if (hit) references.push(...hit)
    }
    references.sort(
      (a, b) => a.docRel.localeCompare(b.docRel, 'zh-CN') || a.line - b.line || a.column - b.column
    )
    return { ...asset, references }
  })
}

/** 列出当前仓库的资产(合并打开标签里未保存的引用) */
export async function listAssets(vaultPath: string): Promise<VaultAsset[]> {
  const disk = await api.listVaultAssets(vaultPath)
  return mergeOpenTabs(vaultPath, disk)
}

/**
 * 打开引用所在的文档并定位到对应行列,然后关闭设置面板让编辑器露出来。
 * 返回是否成功打开并定位。
 */
export async function openAssetReference(ref: VaultAssetReference): Promise<boolean> {
  const opened = await openFileByPath(ref.docPath)
  if (!opened) return false
  closeSettings()
  await nextTick()

  const tab = tabByPath(ref.docPath)
  const view = editorHolder.view
  if (!tab || !view) return true
  if (appStore.activeTabId !== tab.id) activateTab(tab.id)
  const state = editorHolder.view?.state
  if (!state) return true
  const lineNo = Math.min(Math.max(1, Math.trunc(ref.line)), state.doc.lines)
  const line = state.doc.line(lineNo)
  const pos = Math.min(
    Math.max(line.from, line.from + Math.max(0, Math.trunc(ref.column) - 1)),
    line.to
  )
  editorHolder.view?.dispatch({
    selection: EditorSelection.cursor(pos),
    effects: EditorView.scrollIntoView(pos, { y: 'center' })
  })
  editorHolder.view?.focus()
  return true
}
