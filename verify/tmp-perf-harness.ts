import { app, dialog, protocol, type BrowserWindow } from 'electron'
import { APP_VERSION } from './appVersion'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { registerIpc } from '../src/main/ipc'
import { registerImarkProtocol } from '../src/main/protocol'
import { buildAppMenu } from '../src/main/menu'
import { loadSettings } from '../src/main/settings'
import { createMainWindow } from '../src/main/window'
import { initExtensions } from '../src/main/extensions/service'
import { ensureBundledProvisioned } from '../src/main/market/bundled'

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
protocol.registerSchemesAsPrivileged([{ scheme: 'imark', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])
async function main(): Promise<void> {
  if (!app.commandLine.hasSwitch('user-data-dir')) { app.exit(2); return }
  await app.whenReady()
  ;(dialog as unknown as { showSaveDialog: unknown }).showSaveDialog = async () => ({ canceled: true, filePath: undefined })
  ;(dialog as unknown as { showMessageBoxSync: unknown }).showMessageBoxSync = () => 1
  ;(dialog as unknown as { showMessageBox: unknown }).showMessageBox = async () => ({ response: 1 })
  const DOC = await readFile(process.env.PERF_DOC || 'D:/documents/docs-robot/ros2/ros2-moveit2/MoveItCpp.md', 'utf8')
  const ud = app.getPath('userData'); const vault = join(ud, 'vault'); const note = join(vault, 'MoveItCpp.md')
  await rm(vault, { recursive: true, force: true }); await mkdir(vault, { recursive: true }); await writeFile(note, DOC, 'utf8')
  await writeFile(join(ud, 'settings.json'), JSON.stringify({ skipVaultPicker: true, vaultPath: vault, vaults: [vault], lastFile: note, marketUrl: '', autoSave: false, autoSaveMode: 'off', explorer: false, theme: 'dark' }, null, 2), 'utf8')
  registerIpc(); registerImarkProtocol()
  const settings = await loadSettings(); const service = await initExtensions({ appVersion: APP_VERSION }); await ensureBundledProvisioned(service); buildAppMenu()
  const win: BrowserWindow = createMainWindow(settings); win.setContentSize(1200, 900); const wc = win.webContents
  await new Promise<void>(r => wc.once('did-finish-load', () => r())); await sleep(1200); await service.startup(); await sleep(700); win.show(); win.focus(); await sleep(300)
  const evalJs = <T>(c: string): Promise<T> => wc.executeJavaScript(c, true) as Promise<T>
  for (let i = 0; i < 60; i++) { if (await evalJs<boolean>(`!!document.querySelector('.cm-content .cm-line')`)) break; await sleep(100) }
  await sleep(400)
  const res = await evalJs<any>(`
    (async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => r(null)))
      const view = document.querySelector('.cm-content').cmTile.root.view
      const doc = view.state.doc
      const out = {}
      // warmup
      let cur = doc.line(31).from + 10
      view.dispatch({ selection: { anchor: cur } })
      for (let i = 0; i < 10; i++) { view.dispatch({ changes: { from: cur, insert: 'a' }, selection: { anchor: cur + 1 }, userEvent: 'input.type' }); cur++ }
      for (let i = 0; i < 10; i++) { cur--; view.dispatch({ changes: { from: cur, to: cur + 1 }, selection: { anchor: cur }, userEvent: 'delete' }) }
      await raf(); await raf()
      const type = []
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now()
        view.dispatch({ changes: { from: cur, insert: i % 2 ? 'a' : 'b' }, selection: { anchor: cur + 1 }, userEvent: 'input.type' })
        type.push(performance.now() - t0); cur += 1
      }
      for (let i = 0; i < 30; i++) { cur -= 1; view.dispatch({ changes: { from: cur, to: cur + 1 }, selection: { anchor: cur }, userEvent: 'delete' }) }
      await raf(); await raf()
      const move = []
      for (let i = 0; i < 30; i++) {
        const line = view.state.doc.line(30 + (i % 5))
        const t0 = performance.now()
        view.dispatch({ selection: { anchor: line.from + 5 + (i % 7) }, userEvent: 'select' })
        move.push(performance.now() - t0)
      }
      const avg = a => a.reduce((x, y) => x + y, 0) / a.length
      return { typeAvg: +avg(type).toFixed(2), typeMax: +Math.max(...type).toFixed(2), moveAvg: +avg(move).toFixed(2), moveMax: +Math.max(...move).toFixed(2) }
    })()`)
  console.log('PERF2', JSON.stringify(res))
  app.exit(0)
}
void main()
