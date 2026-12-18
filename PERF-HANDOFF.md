# 编辑/光标切换性能调查交接

日期：2026-12-18
目标：用户反馈“编辑过程中（包含光标位置切换），这些都比 Obsidian 慢”。本文记录已经做过的定位工作、当前基线数据、尚未实施的方向，以及如何在另一台机器复现/继续测量。

## 0. 当前代码状态

- HEAD：`3dc71fc 符号留白隔离点、Mermaid 节点最小宽度与点击坐标修复`
- 性能调查**没有留下任何源码改动**：所有实验都是临时 CSS 注入、临时测量或尝试（见 §2），工作树源码是干净的。
- 工作树当前只有未跟踪文件：
  - `verify/tmp-perf-harness.ts`：本次用的性能测量 harness（未提交，另一台机器若走 git 同步需要单独拷贝或按 §4 重建）
  - `-.xwd`、`tsconfig.web.tsbuildinfo`：与本问题无关
- `out/` 已用当前源码构建过（含 `clickCoordsFix` 等 3dc71fc 的内容）。
- 最后一次想做的实验是“临时在 `setup.ts` 去掉 `wysiwyg()` 测 CodeMirror 基线”，但该命令被拒绝了，**没有执行**；`setup.ts` 中 `wysiwyg()` 仍然启用，没有 `EXPERIMENT` 残留。

## 1. 当前基线数据（本机、xvfb、生产构建）

测试文档：`/home/byd/Documents/documents/docs-robot/ros2/ros2-moveit2/MoveItCpp.md`（392 行、15040 字符），
窗口 1200×900，深色主题，`explorer:false`，其余默认（`lineWrapping:true`、15px 字号等）。
测量的是 `view.dispatch(...)` 同步返回时间（毫秒），先做 10 次 insert/delete + 两次 rAF 预热，再计时，**不使用整篇重置文档**（重置会触发全量解析/定时器，第一轮数据明显偏高）。

最近一次无 profiler 数据：

```json
{"typeAvg":9.04,"typeMax":11.6,"moveAvg":6.79,"moveMax":9.9}
```

- `typeAvg`：在正文列表行内连续插入字符（`input.type`，每次 `dispatch` 同时改文档+选区）。
- `moveAvg`：在 30~34 行（都是带行内代码的列表项）之间移动光标（`userEvent: 'select'`，位置落在行内代码附近，会触发 Markdown 源码显示/隐藏切换）。

之前一轮带 DevTools `Performance.getMetrics` 的分解（30 次同步插入）：

- `ScriptDuration` 约 **5.1 ms/键**
- `LayoutDuration` 约 **3.7 ms/键**
- `RecalcStyleDuration` 约 **0.6 ms/键**
- `LayoutCount` 31 次 / `RecalcStyleCount` 35 次（基本每键一次 layout）

Chrome CPU Profiler（40 次同步插入，MoveItCpp 富文本行）的 inclusive 观察：

- `dispatch` 12.9 ms/键（带 profiler 开销，绝对值偏高，看相对占比）
- `updateSelection` 6.2 ms/键，其中原生 `Selection.collapse` 约 5.6 ms/键 —— 大部分不是 JS，而是 collapse 之前 DOM 被修改后触发 style/layout flush（`LayoutDuration` 也在这一段）
- `WysiwygPlugin.update / rebuild` 约 1.5 ms/键（其中 `rebuild` inclusive ~1.5 ms，内部 `applyRule` / `addSymbolAutospace` / `parseInline` / `ensureSyntaxTree` 各占零点几 ms）
- Language 解析 `Language.state.update` 约 1.5 ms/键
- `onEditorUpdate`（extension bridge）约 0.3 ms/键，`sendSelection`/`sendContext` 约 0.1 ms/键
- `handleEditorDocChange`（只挂 250ms/300ms 定时器）约 0.05 ms/键
- `updateActiveOutline` 约 0.1 ms/键
- 输出/字体渲染相关原生命名：`(program)`、`collapse`、`getClientRects`、`get bidiLevel` 占大头；说明主要成本在浏览器 layout/style/原生 selection 更新，而不只是某段 JS。

纯正文文档对比（40 段普通中文、无行内代码/列表，同一环境带 profiler 的旧数据）：输入约 7.3 ms/键，说明富文本行内 markdown 的源码显隐与 decoration 变化会再明显增加成本。

## 2. 已经试过的实验（未保留代码）

1. **CSS 覆写实验**（通过页面注入 `<style>`，不动源码）：
   - `text-autospace: no-autospace`
   - `text-box-trim: none`
   - `.cm-line { contain: layout style }`
   - `.cm-scroller { overflow-anchor: none }`
   - 以及组合关闭
   结果：**首轮/整篇重置文档后的轮次噪声很大**（首轮经常 10~20ms/键，后续轮次降到 6~8ms），反复/倒序跑后各种 CSS 开关的差异不稳定，没有发现单独靠某条 CSS 能稳定大幅改善；不建议直接关掉这些语义（`text-autospace` / `text-box-trim` 都是已有功能需求）。
2. **DOM MutationObserver 观察**：
   - 纯打字：内容区通常只有 ~3 个 mutation（文本节点、`.cm-content` 的 style、光标层 style）。
   - 在含行内代码的列表行之间移动光标：每个 move 会出现多个 `childList` mutation（`.cm-md-list-line`、`.cm-md-inlinecode`、`tok-meta`、symbol-gap 等），是选区进入/离开行内格式时 Markdown 语法源码显隐的正常结果；这也是 layout/collapse 成本高的直接诱因之一。
   - 普通非空行之间移动且不触碰语法标记时，DOM 基本无 mutation，单次 dispatch 约 1.5~2.5ms（无 profiler 时）。
3. **原生 collapse 对照**：直接对文本节点 `window.getSelection().collapse(node, 2)` 跨行调用 40 次，平均 0.02ms、几乎 0 layout；说明慢不是 `Selection.collapse` API 本身，而是它之前本次 dispatch 造成的 DOM 变更后 flush layout/style 的成本。
4. **未完成的关键对照**：临时禁用 `wysiwyg()`（或全部自定义扩展）测 CodeMirror 6 本体的同场景基线；上次工具调用被拒绝未执行。

## 3. 怀疑的主要瓶颈与待做事项

按优先级：

### A. 先补基线对照（最重要）
- 在另一台机器/副本上：
  1. 用纯正文文档（无 Markdown 标记、无行内代码）跑同一测量，得到“CodeMirror + 基础扩展”基线；
  2. 临时注释 `setup.ts` 里的 `wysiwyg()`（以及可选 `lineMenu()`、`outlineFollower`/outline update listener、`extensionDecorationsExtension`、keymap 等）分组测量，确定自定义扩展各自贡献多少 ms；测完恢复。
  3. 用真实用户设置（`.imark/settings.json`：theme dark、explorer 345、outline 362、autoSave afterDelay 1s、lineWrapping true 等）和真实窗口大小（用户屏幕 2490×1413 物理）再测一遍；当前 harness 是 explorer:false、1200×900。
- 需要先确认用户感受的“慢”是：
  - 按键后字符/光标延迟（同步 dispatch + layout）；
  - 连续按方向键时掉帧（rAF measure/绘制/侧栏更新）；
  - 还是鼠标点击/拖选选区延迟（`clickCoordsFix` 每次 mousemove 做原 `posAtCoords` + `caretRangeFromPoint`，`selection.ts` 每个 marker 多次 `getBoundingClientRect/getComputedStyle`）。
  目前只测了同步 `dispatch`，**还没有测连续真实按键的事件到下一帧时间/掉帧**。

### B. WYSIWYG 重建优化（当前每次 docChanged / selectionSet 都全量重建可见区）
位置：`src/renderer/src/editor/wysiwyg/build.ts` 的 `update()` 和 `rebuild()`（约 1177 / 1716 行）。
- 目前 `update()` 只要 `docChanged || viewportChanged || selectionSet || pendingRetry` 就进入 `rebuild()`：
  - 遍历 `view.visibleRanges`，对每个 range 跑 `syntaxTree(state).iterate(...)` + 所有规则 + `collapseBlankRuns` + `addSymbolAutospace` + `Decoration.set(decos, true)`。
  - 纯光标切换也会走完整套，虽然大部分 decoration 与选区无关。
- 可选方向：
  1. 选区变化（无 docChanged / viewportChanged）时，计算本次选区变化是否会改变“选区相关 decoration”：
     - `rules.ts` 中选区相关项很少：`showsSource/touches`（行内标记/行内代码/公式显隐）、`selectionLeavesBlock`（代码/公式 bleed 类）、`resolveGroupActive`（代码标签组激活）、`fullySelected`（表格选择态）、空段落 `caretLine`（光标在空行上）。
     - 若旧/新选区都在无 Markdown 内联标记的普通正文行上，且没有跨越块/表格/代码标签/空行，可以安全跳过 `rebuild()`；或只重建受影响的行/块并复用其余 Decoration。
     - 需要先用 harness 覆盖语义（inline-code-selection、codeblock-selection、table-cells、code-tabs、empty-line-persist 等），确保显示语义不变。
  2. 若不能安全跳过，考虑把选区触发的重建**合并到下一帧**（光标/选区本身由 CodeMirror 立即画，行内源码显隐延后一帧；连续方向键只重建一次）。注意现有测试有些在 dispatch 后同步读 DOM，需改/验证。
  3. 小优化（低风险）：
     - `rules.ts` 的 `addLine` 每次 `Decoration.line({ class })` 新对象；按 class 缓存 `LineDecoration`；`hide` 里空 `Decoration.replace({})` 也可复用缓存。
     - `build.ts` 的 `conflictsFor` 已有按 doc 缓存；`addSymbolAutospace` 可在文本无候选符号时快速跳过整段；`appStore.activeConflicts = conflicts.length` 只在值变化时赋值。
     - `rebuild()` 里 `new Set(getEmptyParagraphs(state))`、`persistedEmpty` 循环、`trimForEmpty` 等每次全扫可见区，仍以可见区为限，先 profile 后决定。

### C. 行内 Markdown 源码显隐引起的 DOM/layout 抖动
- 光标在带 `` `inline code` ``、`**粗体**`、`$公式$` 等行之间移动时，当前活动行的语法标记显隐会修改多个 DOM 节点，导致 `Selection.collapse`/layout 3~5ms。
- 观察到的 mutation 集中在 `.cm-md-list-line` / `.cm-md-inlinecode` / `tok-meta` / symbol gap。可进一步分析是否每次重建都重复创建了不必要的包裹节点（例如 mark span/widget 是否可复用；`Decoration.replace`、symbol gap stop、`CodeCopyWidget` 等的 `eq` 是否命中），避免未变化的节点被替换。
- 注意：`SymbolGapStopWidget` 和 `cm-md-symbol-gap-*` 是 `ime-gap-shift` 回归依赖，不能为了性能随意删；它们还会引入零宽 tile（见 `clickCoordsFix.ts`）。

### D. selection layer / 鼠标交互成本
- `src/renderer/src/editor/selection.ts`：`drawSelectionAligned()` 的 `selectionMarkers()` 每次选区变化对每个 `RectangleMarker` 调 `normalizeMarker → rowBoxAt`，内部 `lineBlockAtHeight`、`domAtPos`、`getBoundingClientRect`、`getComputedStyle` 多次（有选区时）。
- `clickCoordsFix.ts`：对含 `.cm-md-symbol-gap-stop` 的行，每次 `posAtCoords/posAndSideAtCoords` 都先跑 CodeMirror 原逻辑，再跑 `caretRangeFromPoint + posAtDOM + coordsAtPos`；拖选时 mousemove 频繁。
- 优化思路：
  - `normalizeMarker` 按行缓存一次行盒（一次选区更新内同一行多 marker 复用）；或缓存 lineElement/style/lineHeight。
  - `clickCoordsFix` 可以先用坐标/DOM 查行再决定是否调原逻辑，含 gap-stop 行避免重复 `InlineCoordsScan`；只在需要时求 assoc。
  - 测鼠标拖选/点击的 rAF 耗时，而不只看同步 dispatch。

### E. 选区变化时的外围工作
- `setup.ts` updateListener 每次 `docChanged || selectionSet` 调 `updateObserver`（`editorBridge.onEditorUpdate`：`sendSelection` + `sendContext` IPC）和 `viewActivityObserver`（重置 1s 持久化定时器）。
- `updateActiveOutline` 每次 selectionSet 遍历大纲项并写 `appStore.outlineActive`（跨标题时触发侧栏 Vue 更新）。
- `lineMenu` ViewPlugin 每次 selectionSet 会按新行重新测「+」位置（`requestMeasure`/rAF）。
- 这些单项在 profile 里很小（合计不到 ~0.5ms/键），但如果用户慢在连续方向键掉帧，需用 rAF 连续按键测试确认是否叠加后超过帧预算；可考虑合并、空闲时处理或仅在值实际变化时更新。

### F. CSS / 布局
- 之前 CSS 实验受预热影响，结论不可靠；如继续，必须：
  - 每个 variant 用独立页面/至少长时间预热 + 多轮交替测量；
  - 用 `Performance.getMetrics` 看 `LayoutDuration/ScriptDuration`；
  - 不要为性能破坏 `text-autospace` / `text-box-trim` / 选区行盒语义。
- 可试 `content-visibility`/`contain` 等仅在确认不破坏折行/选区/高度测量后再采用；`cursor`/`paragraph-selection` 已有旧失败项，别误判为本次引入（`cursor` 的“末行空行行内/下方点击光标矩形一致”一项、`paragraph-selection` 的“松开左键后空光标落在空行上也不改变行高”一项）。

## 4. 复现测量方法

现有临时 harness：`verify/tmp-perf-harness.ts`（未跟踪）。
它做的事：
- 用 Electron 启动主窗口，打开 `MoveItCpp.md`（路径硬编码 `/home/byd/Documents/...`，另一台机器需改路径或改成内嵌生成 DOC），窗口 1200×900，深色，explorer:false。
- 等编辑器就绪，在页面里先预热 10 次 insert/delete，再用 `performance.now()` 包住 30 次同步 `view.dispatch({ changes, selection, userEvent: 'input.type' })` 和 30 次 `view.dispatch({ selection, userEvent: 'select' })`，最后打印 `PERF2`。
- 运行：
  ```bash
  xvfb-run -a node verify/run.mjs tmp-perf
  ```
  （会先 esbuild 打包 harness 到 `out/main/`；渲染层源码改了要先 `npx electron-vite build`，否则跑的是旧 `out/renderer`。）

建议扩展的测量脚本（另一台机器可新建）：
```js
// 在 renderer 页面 eval 内
const raf = () => new Promise(r => requestAnimationFrame(() => r(null)))
const view = document.querySelector('.cm-content').cmTile.root.view
// 连续真实按键/命令时统计：
// - 每次 dispatch 同步耗时
// - requestAnimationFrame 间隔（看掉帧）
// - 用 CDP Performance.getMetrics 前后差看 ScriptDuration/LayoutDuration/RecalcStyleDuration
// 注意：不要每轮整篇替换文档，会触发全量解析/定时器导致首轮数据偏高
// 每轮用 insert 后再 delete 恢复，先预热；样本至少 30 次，排除前 2~3 次
```
CDP 获取分解：
```js
await wc.debugger.sendCommand('Performance.enable')
const m0 = await getMetrics()
await wc.debugger.sendCommand('Profiler.enable')
await wc.debugger.sendCommand('Profiler.setSamplingInterval', { interval: 50 })
await wc.debugger.sendCommand('Profiler.start')
// ... 在 evalJs 中进行连续 dispatch ...
const prof = await wc.debugger.sendCommand('Profiler.stop')
```
注意 profiler 会让绝对值变慢，比较相对占比即可；判断真实用户体验同时看同步耗时与 rAF 间隔。

## 5. 相关源码索引

- `src/renderer/src/editor/setup.ts`：`buildExtensions` 扩展清单、updateListener（通知 bridge/outline/activity）。
- `src/renderer/src/editor/wysiwyg/build.ts`：`WysiwygPlugin.update` / `rebuild` / `remap` / `symbolGapStopDeco` / `addSymbolAutospace` / `scheduleCaretGuard`。
- `src/renderer/src/editor/wysiwyg/rules.ts`：`applyRule`、`addLine`、`markDeco/markCache`、`hide`、`showsSource`、`touches`。
- `src/renderer/src/editor/wysiwyg/inline.ts`：行内渲染。
- `src/renderer/src/editor/selection.ts`：`drawSelectionAligned`、`selectionMarkers`、`normalizeMarker`、`rowBoxAt`。
- `src/renderer/src/editor/clickCoordsFix.ts`：`refinePos`、`clickCoordsFix`。
- `src/renderer/src/editor/lineMenu.ts`：行首「+」测量/更新。
- `src/renderer/src/editor/outline.ts`：`updateActiveOutline` / `outlineFollower`。
- `src/renderer/src/services/editorBridge.ts`：`onEditorUpdate`、`sendSelection`、`sendContext`。
- `src/renderer/src/services/tabs.ts`：`handleEditorDocChange`（meta/outline 定时器）、`noteEditorViewActivity`。
- `src/renderer/src/editor/wysiwyg/widgets.ts`：`keepCaretOutOfTables`、各类 widget `eq()`。
- 测试回归命令（当前环境）：
  ```bash
  xvfb-run -a node verify/run.mjs ime-gap-shift
  xvfb-run -a node verify/run.mjs symbol-gap-click
  xvfb-run -a node verify/run.mjs inline-code-selection
  xvfb-run -a node verify/run.mjs codeblock-selection
  xvfb-run -a node verify/run.mjs table-cells
  xvfb-run -a node verify/run.mjs paragraph-selection   # 有 1 个既存失败
  xvfb-run -a node verify/run.mjs cursor                # 有 1 个既存失败
  ```

## 6. 下一步建议（接手顺序）

1. 到另一台机器先跑 §4 基线，补“禁用自定义扩展”的对照，确认主要成本在 WYSIWYG rebuild、选区/鼠标层、外围监听还是浏览器 layout。
2. 若确认 `wysiwyg` rebuild + 行内源码显隐是主因：
   - 先做 §3B 的低风险缓存（LineDecoration/ReplaceDecoration 缓存、减少重复分配/扫描）。
   - 再做选区变化跳过/合并重建，配全部已有 selection/code/table/IME harness 回归。
3. 若同步 dispatch 看起来可接受但用户仍觉得慢：测连续按键/鼠标拖选的 rAF 帧时间，优化 `selection.ts`/`clickCoordsFix.ts`/lineMenu/outline/bridge 的每帧工作。
4. 每次优化都用固定文档、预热后多轮测量对比（当前基线：MoveItCpp 输入 `typeAvg 9.04ms`、光标切换 `moveAvg 6.79ms`），并保留功能回归。
