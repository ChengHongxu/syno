# Syno 产品用户体验评审报告与修复路线图（R1–R5）

> **评审日期**：2026-11-23（落盘与路线图编排：2026-11-24）  
> **评审方式**：基于 Chrome DevTools MCP 对运行中的 Syno Web 应用（`http://localhost:5175`）执行全链路实测（深/浅双主题、桌面 1440/1280 与 390×844 移动端、真实新建/重命名/直接粘贴 Markdown/导入 Markdown/斜杠菜单/数据库/⌘K 搜索/收件箱/快速捕获/回收站/工作区设置），并结合前端与 `@syno/editor` 源码逐项定位根因。  
> **实测证据留存**：`.tmp/review-2026-11-23/`（含 10 张复现截图及原始评审报告 `syno-ux-review-report.md`）。  
> **核心目标**：以「**用户直觉优先、零线上调试残留、高频路径零断层、不回退 U1–U6 视觉与包体积基线**」为准则，分 5 个里程碑（R1–R5）闭环修复全部 15 项问题。

---

## 一、现状基线与工作区前置注意事项

### 1.1 必须守住的既有基线（改造中严禁回退）
- **视觉与设计系统基线（U1–U6）**：严守 `apps/web/src/styles/tokens.css` 真实变量，文案全中文，`pnpm lint:design` 保持 `undefined-var === 0` 且不新增裸 hex/非法间距违规；既有 D/U 系列自动化回归脚本（`verify-design-parity` 48/48、`verify-design-controls` 48/48、`verify-document-drawer-focus` 6/6）必须保持全绿。
- **包体积红线**：`firstScreenJs ≤ 110 KB`、`firstScreenCss ≤ 14 KB`、`openDocJs ≤ 330 KB`（当前基线约 `101.2 / 10.2 / 296.3 KB`）。
- **已验证的产品优势**：双主题层次清晰、30 类 `/` 斜杠块、数据库四视图、L1–L3 提案审批收件箱、`Ctrl+K` 双栏实时预览与无损导入导出；修复过程不得破坏上述交互。

### 1.2 工作区既有未提交改动保护（重要！）
在启动 R1–R5 之前，仓库工作区已存在以下 7 个用户本地未提交修改（涉及块句柄、作者栏与链接悬停预览）：
- `apps/web/src/editor/AuthorGutter.module.css`
- `apps/web/src/editor/EditorPane.module.css`
- `apps/web/src/editor/EditorPane.tsx`
- `apps/web/src/editor/blocks/BlockHandle.module.css`
- `apps/web/src/editor/blocks/BlockHandle.tsx`
- `apps/web/src/editor/nodelink/LinkGraph.module.css`
- `apps/web/src/editor/nodelink/LinkHoverPreview.tsx`

**执行铁律**：
1. 严禁执行 `git checkout -- .`、`git reset --hard` 或 `git clean` 破坏已有本地改动；
2. 里程碑提交时必须按文件精准 `git add`（对于 `EditorPane.tsx` 这类与现有改动重叠的文件，须先检查 `git diff` 并仅暂存相关变更或采用 `git add -p` / 明确说明，严禁误删原有改动）。

---

## 二、问题总览与完整根因清单（#1–#15）

### 2.1 优先级总览表

| 优先级 | 编号 | 问题摘要 | 影响面 | 核心根因位置 | 归属里程碑 |
| :---: | :---: | :--- | :--- | :--- | :---: |
| **P0** | #1 | 侧栏 `+` 菜单缺少 `top` 定位导致「新建文档」被顶部裁切消失，且「空间」无快捷 `+` | 找不到新建空白笔记入口 | `apps/web/src/layout/Shell.module.css:94`<br>`apps/web/src/layout/Shell.tsx:1748` | **R1** |
| **P0** | #2 | 生产代码残留黑底荧光绿 `#paste-debug` 调试浮层，任意粘贴后永久遮挡页面 | 所有用户每次粘贴都会触发 | `packages/editor/src/clipboard-extension.ts:273` | **R1** |
| **P0** | #3 | 直接粘贴 Markdown 在常见来源（GitHub/Raw/VS Code）变成巨型代码块，单行不识别，且有异步选区竞态与移动端覆写风险 | 粘贴 Markdown 核心体验失效 | `packages/editor/src/clipboard-extension.ts:174,213,294,308,331` | **R2** |
| **P0** | #4 | 标题「双向不同步」（编辑器↔侧栏/收藏夹/⌘K），且 500ms 内切页会写回旧标题覆盖改名 | 高频改名混乱、数据回退 | `apps/web/src/layout/Shell.tsx:2219,1088`<br>`apps/web/src/editor/TitleEditor.tsx:45,62` | **R1** |
| **P1** | #5 | Markdown 解析引擎（导入 & 粘贴共用）格式损失：单行 `$$` 与 `math`/`katex` 围栏不渲染、表头变 `<td>` 且丢列对齐、常见 HTML 变源码、提示文案过时 | 导入/粘贴排版失真 | `packages/editor/src/markdown.ts:498,773,1261,1546` | **R2** |
| **P1** | #6 | `StarterKit` 未关闭 `undoRedo`，与 Yjs `Collaboration` 协作历史冲突并持续报警告 | 多人/Agent 协同下撤销栈冲突风险 | `apps/web/src/editor/EditorPane.tsx:646`<br>`packages/editor/src/extensions.ts:205` | **R1** |
| **P1** | #7 | 首页「过期知识提醒 → 查看复盘清单」跳错页签，且侧栏「收件箱」无选中高亮 | 治理闭环断裂、导航迷失 | `apps/web/src/layout/HomePane.tsx:410`<br>`apps/web/src/proposals/ProposalInbox.tsx:171`<br>`apps/web/src/layout/Shell.tsx:1686` | **R3** |
| **P1** | #8 | 新建空白文档后「三连失焦」：标题不自动聚焦、侧栏不滚入视野、浏览器 `<title>` 永不更新 | 每次新建都要多点一次、多标签不可区分 | `apps/web/src/layout/Shell.tsx:920`<br>`apps/web/src/editor/TitleEditor.tsx` | **R1** |
| **P2** | #9 | 术语与概念冲突：「集合 / 数据库」混用；「收件箱 / 收集箱」一字之差极易混淆 | 新手认知负担与找不到捕获内容 | `apps/web/src/layout/Shell.tsx:959,1446,1636`<br>`apps/web/src/capture/QuickCapture.tsx:227,243` | **R3** |
| **P2** | #10 | 「导入 Markdown」藏在单页 `⋯` 菜单、「新建空间」缺失于空间切换器、「移至回收站」夹在菜单中部 | 核心入口难找、易误触删除 | `apps/web/src/layout/Shell.tsx:1600,1634`<br>`apps/web/src/layout/PageOverflowMenu.tsx:879` | **R3** |
| **P2** | #11 | 首页「最近编辑」无封面卡片占位过大、高度雷同且缺少正文摘要与类型标签 | 首页信息密度与回溯效率偏低 | `apps/web/src/layout/HomePane.tsx` | **R3** |
| **P2** | #12 | 回收站硬编码 `limit: 100` 无分页、无真实总数与截断提示 | 大工作区下计数与清空行为具误导性 | `apps/web/src/layout/TrashModal.tsx:57`（及服务端 `node.listTrash`） | **R4** |
| **P2** | #13 | 390px 移动窄屏顶栏按钮仅 `28×28px`，且「上次编辑」把页面标题挤成 `width: 0` | 移动端看不清当前页、触控困难 | `apps/web/src/layout/Shell.module.css`<br>`apps/web/src/layout/Shell.tsx` | **R4** |
| **P3** | #14 | `/api/presence` 后台每 4 秒无限轮询，未感知标签页可见性 | 后台持续网络与电量开销 | `apps/web/src/layout/Shell.tsx:420-438` | **R4** |
| **P3** | #15 | PWA Manifest / Meta 废弃警告与表单无障碍 `id/name` 提示 | 控制台噪声与无障碍合规 | `apps/web/index.html:7`<br>`apps/web/public/manifest.webmanifest`<br>`TitleEditor.tsx` / `TableView.tsx` | **R4** |

---

### 2.2 P0 严重问题详解

#### #1 侧栏 `+` 菜单「新建文档」被顶部裁切消失，且「空间」缺少快捷 `+` 按钮
- **用户现象**：
  1. 点击侧栏顶部 `+` 按钮，弹出菜单只能看到「新建集合」「快速捕获」两项并压在下方搜索框上，「新建文档」不可见（复现截图：`.tmp/review-2026-11-23/02-create-menu-open.png`）。
  2. 侧栏「空间」标题行右侧无 `+` 快捷新建按钮，无法直观在当前空间根目录新建空白文档。
- **实测数据**：`.createMenu` 计算值 `top: -42px`（实际 `top: -32.29px`）；第一项「新建文档」位于 `top: -20.29px ~ 7.71px`（72% 冲出视口顶边并被 `.rail { overflow: hidden }` 切掉）；第三项直接盖住 `top: 56px` 的 `.searchBox`。
- **源码根因**：
  - `apps/web/src/layout/Shell.module.css:53,94-103`：`.createWrap` 为 `display: flex; align-items: center`，而 `.createMenu` 设置了 `position: absolute; inset-inline-end: 0;` 却漏写 `top`，导致交叉轴居中于 24px 高按钮并被 `.rail { overflow: hidden }`（`Shell.module.css:39`）裁切。
  - `apps/web/src/layout/Shell.tsx:1747-1748`：「空间」标题仅为纯 `<p className={styles.navLabel}>空间</p>`。
- **目标修复**：
  1. 修复 `.createMenu` 定位（`top: calc(100% + var(--space-xs))` 或采用 Portal 锚定渲染，确保绝不被 `.rail { overflow: hidden }` 裁切且不遮挡搜索框上方区域，点击外部与 `Esc` 正常关闭）。
  2. 在「空间」分组标题行右侧增加 `+` 图标按钮（`aria-label="在当前空间新建空白文档"`，`title="新建空白文档"`），一键直达 `createDoc()`。

#### #2 编辑器生产代码残留 `#paste-debug` 调试浮层，任意粘贴后永久遮挡界面
- **用户现象**：在编辑器中粘贴任意内容后，页面右上角永久弹出黑底荧光绿字框（`z-index: 9999`，无关闭按钮，直接挂在 `document.body` 上，切换至数据库/首页也不消失，复现截图：`.tmp/review-2026-11-23/12-paste-debug-overlay.png`）。
- **源码根因**：`packages/editor/src/clipboard-extension.ts:273-287` 无条件输出 `console.log(debugInfo)` 并向 `document.body` 插入 `<div id="paste-debug">`。
- **目标修复**：彻底移除 `#paste-debug` DOM 注入与无条件 `console.log`，全仓排查确保无同类调试浮层残留。

#### #3 直接粘贴 Markdown 无法渲染（变成巨型代码块或源码），且存在异步选区竞态与移动端全文覆写风险
- **用户现象**：
  1. 从 GitHub Gist / Chrome Raw `.md` / VS Code / 聊天工具复制 Markdown 并粘贴：整篇 Markdown 变成一个巨大 `codeBlock` 或塞进表格单元格，而同一份文件走「导入 Markdown」渲染正常（复现截图：`.tmp/review-2026-11-23/08-pasted-markdown.png`）。
  2. 粘贴单行/短段 Markdown（如 `### 三级标题 **加粗** 与 [Syno](https://example.com)`）：保持源码文本不渲染。
- **4 重源码根因**：
  1. **`isFlatSlice` 误杀带 `<pre>`/HTML 包装的 Markdown**（`packages/editor/src/clipboard-extension.ts:213-223,294-299`）：剪贴板同时含 `text/plain` 与 `text/html`（`<pre>` 或带语法高亮 `<span>`）时，ProseMirror 先解析出 `codeBlock`，导致 `isFlatSlice` 返回 `false`，直接绕过 Markdown 管线。
  2. **`looksLikeMarkdown` 门槛过死**（`packages/editor/src/clipboard-extension.ts:174-193`）：要求至少命中 2 处块级标记，单行标题、单条引用、或含标准 `[text](url)` / `**bold**` / `$math$` 片段全部判 `false`。
  3. **首次粘贴异步加载选区竞态**（`packages/editor/src/clipboard-extension.ts:308-327`）：首次动态 `import("./clipboard-markdown.js")` 期间同步返回 `true`，解析完毕后再用彼时 `view.state.tr.replaceSelection(...)` 写入，用户若已移光标或切页会插错位置或抛异常。
  4. **移动端兜底逻辑危险覆盖全文**（`packages/editor/src/clipboard-extension.ts:331-409`）：当 `doc.childCount >= 10` 且 `sizeDelta > 500` 时直接 `replaceWith(0, curDoc.content.size, nodes)` 重写整篇文档。
- **目标修复**：
  1. 识别 Markdown 时放行以下合法包装场景：`isEmpty`、`isFlatSlice`、或 **slice 仅包含单个未显式标定非 Markdown 编程语言的 `codeBlock` / `<pre>` 容器**（同时排除携带 Syno 内部富文本剪贴板标记的切片，避免破坏站内复制代码块）。
  2. 优化 `looksLikeMarkdown` 启发式：支持明确单行块级语法（如 `^#{1,6}\s+\S`、单行 `$$...$$`、任务列表 `- [ ]`）以及明确行内 Markdown 语法（标准 `[label](https?://...)`、`**bold**`、`~~strike~~`、行内 `$latex$` 等），避免对普通自然语言误触发。
  3. 在编辑器空闲时预加载 `clipboard-markdown` 模块（或捕获初始选区位置并在回调校验 `view.isDestroyed` 与文档版本），彻底消除首次粘贴异步竞态。
  4. 移除对整篇文档执行 `replaceWith(0, curDoc.content.size, ...)` 的破坏性移动端兜底，改为仅针对本次插入区间增量转换（或安全检测）。
  5. 提供轻量非阻塞的粘贴后回退提示（「已按 Markdown 粘贴 · `改为纯文本`」，自动 6s 淡出，见 D-R2）。

#### #4 标题编辑「双向不同步」+ 500ms 内切换文档写回旧标题覆盖改名
- **用户现象**：
  1. 编辑器内改标题 → 顶栏面包屑变了，但侧栏树、收藏夹仍显示「无标题」；`Ctrl+K` 左侧列表显示「无标题」而右侧同一条目预览显示新标题（同屏自相矛盾）。
  2. 侧栏 `⋯ → 重命名` 改当前打开文档的标题 → 侧栏和面包屑更新了，但正文顶部 `TitleEditor` 输入框仍停在旧值/空值。
  3. 改完标题 500ms 内切走页面 → 卸载清理写回挂载时的旧标题，覆盖新改名！
- **源码根因**：
  1. `apps/web/src/layout/Shell.tsx:2219`：`<EditorPaneComponent>` 仅传 `onTitleChange={setLiveTitle}`，漏更新 `nodes` 与 `activeNode`（对比 `CollectionPane` `Shell.tsx:2159-2167` 与 `RecordFullPage` `Shell.tsx:2196-2204`）。
  2. `apps/web/src/layout/Shell.tsx:1088-1096`：`renameNode` 更新 `nodes`/`activeNode` 时未更新 `liveTitle` 且未向 `EditorPane` 同步最新外部标题。
  3. `apps/web/src/editor/TitleEditor.tsx:45,62-71`：卸载清理 `useEffect(..., [])` 捕获陈旧的初始 `title`；`val !== initialTitle` 判断在父组件未同步刷新时失效；缺少注释声称的 `onBlur` 立即落库，且 `.catch(() => {})` 静默吞错。
- **目标修复**：
  1. 在 `Shell.tsx` 抽出统一 `syncNodeTitle(nodeId, nextTitle)` 同步 `liveTitle`、`nodes`、`activeNode`，三类视图与侧栏重命名统一复用。
  2. `renameNode` 修改当前打开节点时同步推送给 `EditorPane` / `TitleEditor`（区分用户正在输入与外部重命名，避免光标跳动）。
  3. `TitleEditor.tsx` 使用 `latestTitleRef`、`lastSavedTitleRef` 与 `dirtyRef` 管理落库：补齐 `onBlur` 立即落库、卸载提交最新未保存值、防止切回初始值跳过保存，保存失败通过轻量错误提示回显（不吞错）。

---

### 2.3 P1 高优体验与功能缺陷

#### #5 Markdown 解析引擎（导入 & 粘贴共用）的 4 项格式损失与过时提示
- **现状（实测 `markdown格式测试.md`）**：
  1. **单行 `$$E=mc^2$$` 公式不渲染**：`packages/editor/src/markdown.ts:773` 仅匹配独占多行的 `$$\n...\n$$`；单行 `$$...$$` 落入 `markdown.ts:1549-1556` 原样保留，且 `markdown.ts:498-501` 仍输出已过时的「数学公式（$$）不支持」警告。同时 ```` ```math ```` / ```` ```katex ```` 代码围栏也未识别为 `mathBlock`。
  2. **表格表头变 `<td>` 且丢失列对齐**：`packages/editor/src/markdown.ts:1261-1287` 首行构造为 `tableCell` 而非 `tableHeader`，分隔行 `:---:` / `---:` 对齐信息解析后丢弃，数据行列数与表头不等时未截断/补齐。
  3. **常见内联 HTML 变原始源码**：`packages/editor/src/markdown.ts:1546-1548` 仅处理 `<u>`/`<mark>`，技术文档常见的 `<a href>`、`<img>`、`<b>`/`<strong>`、`<i>`/`<em>`、`<br>`、`<code>`、`<s>`/`<del>` 均按原样尖括号文本输出。
- **目标修复**：
  1. 支持独占单行 `$$latex$$`、行内 `$latex$`（对接 `inlineMath`）与 ```` ```math ````/```` ```katex ```` 块（对接 `mathBlock`），更新/清除过时警告文案；同时验证 `docToMarkdown` 导出往返不损坏公式。
  2. 表格首行输出 `tableHeader`（`<th>`），提取并保留列对齐（`left`/`center`/`right`），对不等长数据行按表头列数安全补齐空单元格或截断多余列，并确保编辑与导出往返正常。
  3. 在安全白名单内解析常见内联 HTML 语义标签（严禁原样 HTML 注入防 XSS，见 D-R3）。

#### #6 `StarterKit` 未关闭 `undoRedo`，与 Yjs `Collaboration` 协作历史冲突
- **现状**：每次打开文档控制台报 `[tiptap warn]: "@tiptap/extension-collaboration" comes with its own history support and is not compatible with "@tiptap/extension-undo-redo".`。
- **源码根因**：`apps/web/src/editor/EditorPane.tsx:646-649` 与 `packages/editor/src/extensions.ts:205` 未在协同编辑模式下配置 `StarterKit.configure({ undoRedo: false })`（Tiptap v3 已将 `history` 更名为 `undoRedo`）。
- **目标修复**：协同模式显式设置 `undoRedo: false`（若 `extensions.ts` 供非协同场景复用，通过参数如 `collaborative?: boolean` 精准控制，不破坏离线/单测编辑器的本地撤销），验证打开文档控制台零 Tiptap 冲突警告且 `Ctrl+Z`/`Ctrl+Shift+Z` 正常工作。

#### #7 首页「过期知识提醒 → 查看复盘清单」跳错页签 + 侧栏「收件箱」无选中高亮
- **现状**：点击首页底部「过期知识提醒」卡片的「查看复盘清单 →」，收件箱始终停在「待批提案」页签（复现截图：`.tmp/review-2026-11-23/07-inbox-from-stale-card.png`）；收件箱展开期间侧栏「收件箱」按钮无激活高亮。
- **源码根因**：`HomePane.tsx:410-416` / `Shell.tsx:2278-2281` 的 `onOpenInbox` 不带目标页签参数；`ProposalInbox.tsx:162-171` 固定 `useState("proposals")`；`Shell.tsx:1686-1699` 漏写 `aria-selected={inboxOpen}`。
- **目标修复**：`ProposalInbox` 支持 `initialTab?: CategoryTab`（并在已打开状态接收外部切换时同步更新）；首页「过期知识提醒」传 `"stale"`（顺便检查其他卡片如提案/提及/任务是否也能精准定位对应页签）；侧栏「收件箱」按钮补齐 `aria-selected={inboxOpen}` 及统一激活态样式。

#### #8 新建空白文档后的「三连失焦」体验断层
- **现状**：新建文档后（1）焦点落空在 `document.body`，不能直接打字输标题；（2）新文档位于空间树底部时侧栏不自动滚动入视口；（3）浏览器 `<title>` 全站固定为 `"同知 Syno"`，多标签无法区分。
- **目标修复**：
  1. `createDoc` 新建并打开空白页时自动聚焦 `TitleEditor`（注意不要破坏打开已有文档时的默认阅读/焦点行为）；
  2. `activeNode` 变化时，若侧栏树节点在展开态或超出可视区（若被 `SIDEBAR_ROOT_LIMIT` 折叠时确保选中项可见），执行 `scrollIntoView({ block: "nearest" })`；
  3. 在 `Shell.tsx` 同步 `document.title`（文档/数据库页显示 `${docTitle || "无标题"} — 同知 Syno`，首页显示 `首页 — 同知 Syno`）。

---

### 2.4 P2 信息架构、文案一致性与交互细节

#### #9 核心产品概念命名冲突
1. **「集合 / 数据库」混用**：统一全站文案为「**数据库**」（涵盖 `Shell.tsx:959,1446-1447,1636`、提示文案及新建动作），仅内部代码标识符保留兼容。
2. **「收件箱 / 收集箱」一字之差极易混淆**：将 `Alt+N` 快速捕获界面文案与新建默认落点页改名为「**速记本**」（向后兼容老空间已存在的「收集箱」节点，见 D-R4），并在捕获成功提示条增加「立即打开查看 →」跳转按钮。

#### #10 高频入口位置违背直觉与高危菜单项缺少隔离
1. **「导入 Markdown」补齐全局入口**：在侧栏 `+` 菜单与首页快捷操作区增加「导入 Markdown」入口，支持一键选 `.md` 文件在当前空间新建文档（见 D-R5）。
2. **空间切换器补齐「+ 新建空间」**：在侧栏左上角工作区/空间菜单的「空间切换」分组底部增加「+ 新建空间」快捷入口（复用现有新建空间流程）。
3. **页面 `⋯` 菜单隔离危险操作**：将 `PageOverflowMenu.tsx` 中的「移至回收站」移至菜单底部（或独立危险分组带上方分割线），远离「移动到…」「外观与布局」等常规项。

#### #11 首页「最近编辑」无封面卡片辨识度偏低
- 实测 `.tmp/review-2026-11-23/06-home.png`：无封面卡片顶部空白占位过高且缺少内容预览。
- **目标修复**：为无封面卡片压缩占位头高度，补充 1–2 行正文首段摘要（若已有摘要字段或轻取）与「文档 / 数据库」轻标签，保持深/浅双主题视觉协调。

#### #12 回收站固定 `limit: 100` 无分页与截断提示
- `apps/web/src/layout/TrashModal.tsx:57` 写死 `limit: 100`，角标展示 `items.length` 会误导用户认为总数恰好 100，且清空操作按已加载条目分批删除无提示。
- **目标修复**：扩展 `node.listTrash` 返回真实 `total` 与分页支持（`offset` 或 `cursor`），前端展示真实总数与「加载更多」，并在「清空回收站」二次确认中清晰展示待清空数量与范围（见 D-R6）。

#### #13 移动端窄屏（390px）顶栏按钮触控区偏小且标题被挤没
- 实测 `390×844` 无横向溢出（`scrollWidth === 390`），但顶栏图标按钮仅 `28×28px`，且「上次编辑 11月22日」（116px）把左侧标题挤压至 `width: 0`。
- **目标修复**：在窄屏 media query（如 `≤ 640px`）下隐藏顶栏「上次编辑 xx」文本（保留在 `⋯` 菜单中查看），保证左侧页面标题最小可读宽度，并将窄屏顶栏按钮热区扩大至 `36–40px`（同时注意不破坏桌面端 `verify-design-parity` 对桌面按钮 `{24,28,32}` 的校验）。

---

### 2.5 P3 性能、PWA 与无障碍细节

#### #14 `/api/presence` 后台每 4 秒无限轮询
- `apps/web/src/layout/Shell.tsx:420-438` 未监听 `document.visibilitychange`，标签页在后台仍每 4s 发一次请求。
- **目标修复**：监听 `visibilitychange`，`document.hidden === true` 时暂停轮询，切回前台时立即补拉一次并恢复定时器。

#### #15 PWA Meta / Manifest 警告与表单无障碍 `id/name`
- `apps/web/index.html:7`：补充 `<meta name="mobile-web-app-capable" content="yes">` 与现有 apple meta 并存或替代，消除 Chrome 废弃警告；
- `apps/web/public/manifest.webmanifest`：`share_target` 显式补充 `"enctype": "application/x-www-form-urlencoded"`；
- 为 `TitleEditor` `<textarea>` 及数据库 `TableView` / 表单控件补齐稳定的 `id`/`name` 属性，清零 Chrome DevTools Issues 中的表单无障碍提示。

---

## 三、Goal Mode 里程碑拆解与进度看板（R1–R5）

> **并行编排策略**：**R1** 为前置基础（止血 + 标题状态架构 + 编辑器协作历史）；R1 合入后，**R2（纯 `packages/editor/` 核心引擎域）** 与 **R3（纯 `apps/web/src/layout/` + `proposals/` + `capture/` 导航与交互域）** 修改文件域几乎完全互斥，由主会话派发两个子 Agent **并行实施**；随后执行 **R4**（回收站分页 + 移动端 + 性能/PWA）与 **R5**（全量双主题/多视口回归 + 待决断清单终审交付）。

| 里程碑 | 覆盖问题 | 核心交付 | 主要文件域 | 依赖 | 状态 | Commit |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: |
| **R1 — P0 紧急止血与编辑/导航闭环** | #1, #2, #4, #6, #8 | 修复侧栏 `+` 菜单定位裁切 + 空间标题 `+` 新建空白页；彻底删除 `#paste-debug`；统一 `syncNodeTitle` 双向同步 + 修 `TitleEditor` 卸载旧闭包/blur 落库/失败提示；`StarterKit` 协作模式设 `undoRedo: false`；新建文档自动聚焦标题 + 侧栏滚入视野 + 动态 `document.title` | `Shell.tsx`, `Shell.module.css`, `TitleEditor.tsx`, `EditorPane.tsx`, `extensions.ts`, `clipboard-extension.ts`(仅删 debug) | 无 | `[x]` | `74615ec` |
| **R2 — Markdown 粘贴与解析引擎升级** | #3, #5 | 升级 `clipboard-extension.ts` 支持 `<pre>`/无语言 `codeBlock` 包裹的 Markdown、优化 `looksLikeMarkdown`、预加载/防异步选区竞态、移除全文覆写兜底、加轻量「改为纯文本」回退提示；升级 `markdown.ts` 支持单行 `$$` 与 `math`/`katex` 围栏、表格 `<th>` 与列对齐及列数兜底、安全白名单解析常见内联 HTML、更新过时提示；补全单测 | `packages/editor/src/clipboard-extension.ts`, `clipboard-markdown.ts`, `markdown.ts`, `codec.ts`, `*.test.ts`（及最小 Web Toast 接线） | R1 | `[x]` | `ddc1f30` |
| **R3 — 首页、收件箱、术语与高频入口精修** | #7, #9, #10, #11 | 首页「过期知识提醒」直达收件箱 `stale` 页签 + 侧栏「收件箱」补 `aria-selected`；全站统一「数据库」命名，快速捕获改名「速记本」（兼容老数据）+ 成功直达链接；侧栏 `+` 与首页补「导入 Markdown」，空间切换器补「+ 新建空间」，`⋯` 菜单底部隔离「移至回收站」；首页无封面最近编辑卡片加正文摘要与类型标签 | `HomePane.tsx/.css`, `ProposalInbox.tsx`, `QuickCapture.tsx`, `PageOverflowMenu.tsx/.css`, `Shell.tsx` | R1 | `[x]` | `a5b9fd6` |
| **R4 — 回收站扩展性、移动端窄屏与性能/PWA** | #12, #13, #14, #15 | `node.listTrash` 补真实 `total` 与分页游标 + 前端加载更多与明确清空范围；390px 窄屏顶栏隐藏编辑时间保标题宽度 + 扩大触控热区（不破桌面端校验）；`/api/presence` 监听 `visibilitychange` 后台暂停；修复 PWA meta/manifest 警告与表单 `id`/`name` | `apps/server`/`packages/core` (`listTrash`), `TrashModal.tsx`, `Shell.tsx/.css`, `index.html`, `manifest.webmanifest`, `TitleEditor.tsx`, `TableView.tsx` | R1, R3 | `[x]` | `af9a4a1` |
| **R5 — 全量回归终审与待决断清单交付** | 全量验收 (#1–#15) | Gate A 全绿（typecheck / lint:design / 全量测试 / build / 包体积红线 / D 系列 48+48+6 回归脚本）+ Gate B 真机浏览器硬刷新实测（1440 深浅双主题 + 390 窄屏，逐条复测 15 项问题，控制台零报错零警告）+ 产出 `.tmp/review-fix/FINAL-REPORT.md` 与完整待用户决断表（D-R1 ~ D-Rn） | 全仓验收 + `.tmp/review-fix/` | R2, R3, R4 | `[x]` | `af9a4a1`（零回退，本提交封板） |

### 统一里程碑门禁（每个 R* 完成前必须全部满足）
1. **Gate A（静态、测试与体积）**：
   - `pnpm typecheck` 通过；
   - `pnpm lint:design` 零 `undefined-var` 且不新增违规；
   - 相关包单测（尤其是 `packages/editor` 新增的粘贴/解析单测）与 `pnpm --filter @syno/web build` 全通过；
   - 包体积预算红线 `firstScreenJs ≤ 110 KB`、`firstScreenCss ≤ 14 KB`、`openDocJs ≤ 330 KB` 严禁超标。
2. **Gate B（Chrome DevTools 真机验收）**：
   - 启动或复用 `http://localhost:5175`，**验收前必须硬刷新清缓存**（遵守 `dev-server-stale-css`）；
   - 使用 Chrome DevTools MCP 真实操作对应场景（建空白笔记、双向重命名+500ms 内快速切页、真实派发带 `text/html` `<pre>` 与纯文本的 paste 事件、导入 `markdown格式测试.md`、首页跳收件箱、390px 视口与深/浅双主题），检查控制台零 error/warn；
   - 截图留档至 `.tmp/review-fix/rX/`，**保留验收测试数据供用户复核**（遵守 `keep-verification-data`）。
3. **Gate C（结构化提交与双层记忆持久化）**：
   - 精准暂存本次里程碑改动（保护第 1.2 节既有 7 个本地改动文件）并提交 `fix(RX): ...` 或 `feat(RX): ...`；
   - 回写本文件第三节看板状态与 Commit SHA；
   - 更新运行态断点文件 `.tmp/review-fix/STATE.md` 与跨会话持久记忆 `/home/chenghongxu/.claude/projects/-home-chenghongxu-Workspace-syno/memory/review-fix-progress.md`。

---

## 四、长任务上下文管理、子 Agent 编排与断点记忆协议

为保证 R1–R5 长任务全程不发生上下文膨胀、遗忘或失焦，主会话（Orchestrator）必须严格遵守以下编排纪律：

### 4.1 角色分层（主会话只做编排与收口，重读/实现/独立验收委派子 Agent）
- **主会话（Orchestrator）**：
  - 负责读取 `.tmp/review-fix/STATE.md` 与本蓝图、拆解子任务、派发子 Agent、汇总 Gate A/B 结果、执行精准 git commit、更新双层持久化文件、最终整理待决断清单；
  - **严禁在主会话中整文件通读大文件（如 `Shell.tsx`、`markdown.ts`、`EditorPane.tsx`）或做全仓 grep**，严格遵守 `context-management-protocol`。
- **探索子 Agent（`Explore`）**：
  - 每个里程碑开始前（或并行派发前），快速侦察目标符号精确行号、调用链、已有测试模式与潜在冲突点，仅向主会话返回 **≤ 35 行** 的结构化简报。
- **领域实现子 Agent（`general-purpose`）**：
  - R1 完成后，将 **R2（`packages/editor/`）** 与 **R3（`apps/web/src/layout/` + `proposals/` + `capture/`）** 拆分给两个独立子 Agent **并行实施**；若 R2 需要向 `EditorPane.tsx` 挂载轻量粘贴回退 Toast，先在独立组件中实现并由主会话在 R2/R3 汇总后统一接线，杜绝并发写同一文件。
  - 每个实现子 Agent 完成后必须自带其作用域内的 Gate A（typecheck / 单测 / build）通过报告与修改文件清单。
- **独立 QA 验收子 Agent（或主会话隔离验收轮次）**：
  - 每个里程碑代码合入后执行浏览器真机硬刷新验收与截图，严防实现者盲区。

### 4.2 双层持久化状态（防上下文压缩断点续传）
1. **运行态断点文件**：`.tmp/review-fix/STATE.md`（不入 git，每进入/完成一个里程碑即时覆盖更新），固定结构：
   - 当前进行中的里程碑与下一跳最小可执行动作；
   - 已完成 R* 列表与对应 Commit SHA；
   - 最新包体积指标（`firstScreenJs` / `firstScreenCss` / `openDocJs`）；
   - 本次留存供用户复核的测试文档/场景 URL 与截图目录；
   - 动态累计的「待用户最终决断清单」草稿条目（在 R5 终审汇总）。
2. **跨会话持久记忆**：`/home/chenghongxu/.claude/projects/-home-chenghongxu-Workspace-syno/memory/review-fix-progress.md`（已登记于 `MEMORY.md`），每个里程碑 Gate C 通过后更新一行完成记录与 Commit SHA，确保即便跨会话或压缩后也能零损耗无缝续跑。

---

## 五、自主决策准则与「待用户最终决断清单」（末置集中决策）

开发全程严格遵循「**非阻断自主推进、争议点按默认方案先落地、R5 结束一次性交由用户拍板**」原则：
- **禁止中途调用 `AskUserQuestion` 打断用户**（除非遇到无法绕过的环境故障，例如服务彻底起不来、凭据失效或破坏性不可逆操作）。
- 凡涉及产品命名、交互取舍或双方案皆合理的设计点，**直接按表中「推荐默认方案」实现并验收**，把确认项与动态新发现的取舍（`D-R8`、`D-R9`…）统一追加记录到 `.tmp/review-fix/STATE.md` 和 `.tmp/review-fix/FINAL-REPORT.md`，在 R5 全部完成后一次性呈现给用户集中决断。

| 编号 | 关联里程碑 | 待决断议题 | 推荐默认方案（先直接落地） | 备选方案 | 后续切换成本 |
| :--- | :---: | :--- | :--- | :--- | :---: |
| **D-R1** | R1 | 侧栏顶部 `+` 与「空间」标题 `+` 的职责分工 | 顶部 `+` 保留修复定位后的聚合菜单（新建文档/新建数据库/导入 Markdown/快速捕获）；「空间」标题右侧新增一键直达「新建空白文档」的 `+` 按钮 | 顶部 `+` 改为一键直接新建空白文档，其余入口收进首页/工作区 | 极低 |
| **D-R2** | R2 | 直接粘贴带 `<pre>` 的 Markdown 后的用户提示方式 | 自动按 Markdown 富文本渲染，同时在画布底角弹出 6 秒轻量可忽略操作条「已按 Markdown 粘贴 · `[转为纯文本/代码块]`」 | 静默渲染不弹提示条（依赖 `Ctrl+Z` 回退为原始粘贴内容） | 低 |
| **D-R3** | R2 | Markdown 解析遇到非白名单复杂 HTML 标签的处理策略 | 白名单安全解析 `<a>`/`<img>`/`<b>`/`<strong>`/`<i>`/`<em>`/`<u>`/`<mark>`/`<br>`/`<code>`/`<s>`/`<del>`，其余危险或复杂标签按纯文本安全转义保留（防 XSS）并给汇总提示 | 非白名单标签直接剥离标签体，仅保留内部纯文本 | 低 |
| **D-R4** | R3 | 快速捕获（`Alt+N`）落点页新命名（解决「收件箱 / 收集箱」混淆） | 界面文案与新建默认落点页改名为「**速记本**」（向后兼容老空间已存在的「收集箱」页面，不破坏存量数据），成功提示新增「立即打开查看 →」 | 改名为「闪念箱」或「临时草稿」，或自动迁移重命名存量「收集箱」页面 | 极低 |
| **D-R5** | R3 | 侧栏 `+` 与首页「导入 Markdown」的交互形态 | 点击直接唤起 `.md` 文件选择器并在当前空间一键创建新文档（单文件最短路径），批量导入仍走工作区设置「导入」 | 点击统一打开工作区设置「导入」弹层由用户选择导入方式 | 低 |
| **D-R6** | R4 | 回收站超过单页（>100 条）时的「清空回收站」行为 | 后端返回真实 `total` 并支持分页加载；无筛选清空时调用服务端全量清空并在二次确认写明真实总数，有筛选时明确标注「清空当前筛选结果（M 项）」 | 前端维持按已加载条目分批删除，但在按钮与弹窗文案显式写明「清空当前已加载的 100 项」 | 中 |
| **D-R7** | R4 | 390px 移动窄屏顶栏按钮密度与触控区大小 | 隐藏「上次编辑 xx」文本（收进 `⋯` 菜单），保障左侧页面标题最小可读宽度，窄屏下顶栏按钮热区扩至 `36–40px` | 窄屏下同时将「收藏」「评论」收进 `⋯` 菜单，顶栏仅保留 4 个 `44×44px` 大按钮 | 低 |
| *（执行期间如遇新的 UX/技术取舍，按 `D-R8`、`D-R9`… 持续追加至 `STATE.md` 与终审报告，绝不中途打断）* | — | — | — | — | — |
