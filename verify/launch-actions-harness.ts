/**
 * 验收:任务栏图标右键菜单的「新建窗口/新建应用」(Linux Desktop Actions 与 Windows
 * Relaunch 条目)和任务栏中键共用同一条 `--new-window` 命令。
 *
 * 两段(全程不建任何 BrowserWindow,不会在桌面上弹窗):
 *   [A] 启动命令构造(纯函数):打包版 / 开发版的 program·arguments·command 一致,
 *       与中键的 RelaunchCommand 用的是同一个构造函数;Windows 任务栏右键菜单的
 *       重启动条目显示名为「新建应用」(不再额外登记 Jump List Tasks)。
 *   [B] Linux .desktop 动作注入(纯函数):合并 Actions=、保留其他动作、
 *       重复执行幂等、替换旧的同名动作组、路径含空格时加引号、不破坏主条目解析。
 *
 * 跑法:node verify/run.mjs launch-actions
 */

import { app } from 'electron'
import { newWindowLauncher, NEW_WINDOW_FLAG } from '../src/main/launchArgs'
import {
  LINUX_NEW_WINDOW_ACTION,
  desktopExecArg,
  parseDesktopEntry,
  withNewWindowAction
} from '../src/main/system'
import { TASKBAR_RELAUNCH_NAME } from '../src/main/window'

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

async function main(): Promise<void> {
  console.log('[A] 新建窗口启动命令')
  {
    const exe = 'C:\\Program Files\\iMark\\iMark.exe'
    const packaged = newWindowLauncher(exe, 'C:\\Program Files\\iMark\\resources\\app.asar', true)
    check('打包版 program 就是 exe 自己', packaged.program === exe, packaged.program)
    check('打包版 arguments 只有 --new-window', packaged.arguments === NEW_WINDOW_FLAG, packaged.arguments)
    check(
      '打包版完整命令行与原有 RelaunchCommand 一致',
      packaged.command === `"${exe}" ${NEW_WINDOW_FLAG}`,
      packaged.command
    )

    const devExe = 'D:\\workspace\\iMark\\node_modules\\electron\\dist\\electron.exe'
    const devApp = 'D:\\workspace\\iMark'
    const dev = newWindowLauncher(devExe, devApp, false)
    check('开发版 arguments 带上应用目录', dev.arguments === `"${devApp}" ${NEW_WINDOW_FLAG}`, dev.arguments)
    check(
      '开发版完整命令行与原有 RelaunchCommand 一致',
      dev.command === `"${devExe}" "${devApp}" ${NEW_WINDOW_FLAG}`,
      dev.command
    )
    check(
      '完整命令行 = 带引号的 program + arguments',
      dev.command === `"${dev.program}" ${dev.arguments}`
    )
    check(
      'Windows 任务栏右键的重启动条目显示为「新建应用（New Window）」',
      TASKBAR_RELAUNCH_NAME === '新建应用（New Window）',
      TASKBAR_RELAUNCH_NAME
    )
  }

  console.log('\n[B] Linux 桌面动作(.desktop Actions)')
  {
    const entry = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=iMark',
      'Exec=/opt/iMark/imark %U',
      'Icon=imark',
      'Terminal=false',
      'Categories=Office;',
      'MimeType=text/markdown;text/x-markdown;',
      ''
    ].join('\n')

    const out = withNewWindowAction(entry, '/opt/iMark/imark')
    const lines = out.split('\n')
    const entryActionIdx = lines.findIndex(l => l === '[Desktop Action NewWindow]')
    const actionsLineIdx = lines.findIndex(l => l.startsWith('Actions='))
    check('主条目写入 Actions=NewWindow;', lines[actionsLineIdx] === 'Actions=NewWindow;')
    check('Actions= 在主条目内、动作组之前', actionsLineIdx > 0 && actionsLineIdx < entryActionIdx)
    check(
      '动作组有标题与 Exec',
      out.includes(`[Desktop Action ${LINUX_NEW_WINDOW_ACTION}]`) &&
        out.includes('Name=新建窗口') &&
        out.includes('Exec=/opt/iMark/imark --new-window')
    )
    check('动作沿用主条目的 Icon', out.includes('\nIcon=imark\n'))
    check('主条目仍可被 parseDesktopEntry 正确解析', parseDesktopEntry(out).exec === '/opt/iMark/imark %U' && parseDesktopEntry(out).name === 'iMark')
    check('重复执行结果不变(幂等)', withNewWindowAction(out, '/opt/iMark/imark') === out)

    const withOther = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=iMark',
      'Exec=/opt/iMark/imark %U',
      'Actions=Other;NewWindow;',
      '',
      '[Desktop Action Other]',
      'Name=Other',
      'Exec=/opt/iMark/imark --other',
      '',
      '[Desktop Action NewWindow]',
      'Name=旧标题',
      'Exec=/old/exec --new-window'
    ].join('\n')
    const merged = withNewWindowAction(withOther, '/opt/iMark/imark')
    check('保留已有 Actions 的其他动作', merged.includes('Actions=Other;NewWindow;'))
    check('保留其他动作组原文', merged.includes('[Desktop Action Other]\nName=Other\nExec=/opt/iMark/imark --other'))
    check('替换旧的同名动作组(不重复)', merged.split('[Desktop Action NewWindow]').length === 2 && !merged.includes('/old/exec'))
    check('旧动作组里的旧标题被替换', !merged.includes('Name=旧标题') && merged.includes('Name=新建窗口'))

    const appImage = withNewWindowAction(entry, '/home/me/My Apps/iMark-1.0.0.AppImage')
    check(
      'AppImage 路径含空格时加引号',
      appImage.includes('Exec="/home/me/My Apps/iMark-1.0.0.AppImage" --new-window'),
      appImage.split('\n').slice(-1)[0]
    )
    check(
      'Exec 引用保留 $ / 反引号 转义',
      desktopExecArg('/opt/My$App') === '"/opt/My\\$App"' && desktopExecArg('/opt/plain') === '/opt/plain',
      desktopExecArg('/opt/My$App')
    )
    check('Exec 里的字面 % 写成 %%', desktopExecArg('/opt/100%') === '/opt/100%%', desktopExecArg('/opt/100%'))

    const crlf = entry.replace(/\n/g, '\r\n')
    const crlfOut = withNewWindowAction(crlf, '/opt/iMark/imark')
    check('保留 CRLF 换行风格', crlfOut.includes('\r\n') && !/[^\r]\n/.test(crlfOut))
    check('非桌面条目原样返回', withNewWindowAction('not a desktop entry\n', '/x') === 'not a desktop entry\n')
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  app.exit(fail ? 1 : 0)
}

void main()
