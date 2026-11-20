# Syno → Notion 体验对齐改造 Roadmap（Goal Mode 执行蓝本）

> **定位**：本文档既是 N1–N7 的详细需求与验收规格，也是 Goal Mode 自主执行的**进度真源（Source of Truth）**。
> **对标基准**：Chrome DevTools 中打开的 Notion 页面（`Syno 度量用` 排版与混合文档页、`度量-属性` 13 列数据库页）与 Syno 本地站点（`http://localhost:5175`）。
> **制定日期**：2026-11-19

---

## 0. 实时进度看板（每完成一个里程碑必须同步更新）

| 里程碑 | 名称 | 状态 | Commit SHA | Playwright 脚本 | 保留验收页面 / 备注 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **N1** | 排版体系、页面样式控制与信息架构重整 | `[x]` 已验收交付 | `1417c18` | `.tmp/notion-parity/verify-n1.ts` | `01M7TA1VZ3J38M0ECTZH047E23`（副本 `01M7TAAMPEFMK1P80JPEM0S23D`） |
| **N2** | 编辑器核心 Bug 清零与高频块交互对齐 | `[x]` 已验收交付 | `17b4739` | `.tmp/notion-parity/verify-n2.ts` | `01M7TE2A27PZF4CG6125NAM1K7` |
| **N3** | 页面身份、侧栏页面树与工作台升级 | `[x]` 已验收交付 | `8cb7920` | `.tmp/notion-parity/verify-n3.ts` | `01M7TJB3MZRQQ7MQPACWAXX8HS`（子页 `01M7TJB3NZYCJYY8RA4YQDP393`） |
| **N4** | 数据库 UI 校准、属性系统升级与视图对齐 | `[x]` 已验收交付 | `98feedb` | `.tmp/notion-parity/verify-n4.ts` | `01M7V75EVYWS0WE14DNV5M58W3`（关联目标 `01M7V75EV6ADSHC4SDD64D9PEW`） |
| **N5** | 数据库记录一等页面化与文档内联数据库 | `[x]` 已验收交付 | `cbbd31a` | `.tmp/notion-parity/verify-n5.ts` | 文档 `01M7VDQFCQFAM7GRAT8Y27393B`（内联库 `01M7VDR685CD42JGXKZDQSQRP4`）；记录 `01M7VDQF9G5P6QRQKYDM1730NF`（库 `01M7VDQF8D9D860CPQHKDHE8NR`） |
| **N6** | 进阶 Notion 块生态、评论与页面历史版本 | `[x]` 已验收交付 | `d2d7def` | `.tmp/notion-parity/verify-n6.ts` | 主文档 `01M7VKN61875WHBJNRCT868BA0`（子页 `01M7VKNRSWSHJJRVM0TRT7YYGT`） |
| **N7** | 1:1 Notion 基准对照验收与最终交付 | `[x]` 已验收交付 | `d7e90c5` | `.tmp/notion-parity/verify-n7.ts` | `Syno 基准对照页` `01M7VMMS6N6QWGMHEP7KVFQED3`（内联 13 列 `度量-属性` `01M7VMMSBM2S6PW4A06V8777R8`、内联 `度量-关联目标` `01M7VMMS7V8PKPET0FH0EMZ6ED`） |

> 状态图例：`[ ]` 待开始 / `[~]` 进行中 / `[x]` 已验收交付

---

## 1. 上下文控制、多子 Agent 编排与防遗忘协议

本路线图横跨 7 个里程碑、涉及前后端与多轮浏览器截图验收。**单个主上下文直接从头写到尾极易触发上下文压缩、遗忘细节或被截图撑爆**。必须采用 **「轻主控编排 + 子 Agent 隔离执行 + 双层持久化记忆」** 模式：

### 1.1 主 Agent（Orchestrator）职责边界
主 Agent 只保留高层状态与验收决策，**不在主上下文直接通读大文件或堆叠调试日志**：
1. **启动/恢复**：只读本文档第 0 节进度看板 + 当前里程碑章节 + memory `notion-parity-progress.md`，立即定位当前未完成的第一个里程碑 `NX`。
2. **调研外包**：派发 `Explore` 子 Agent 扫描目标文件与精确行号、现有测试与 API 签名，只回收精炼的结构化摘要。
3. **实现外包**：每个里程碑派发 `general-purpose` 子 Agent 负责编码、静态检查、单元测试与编写/运行 Playwright 验收脚本（上下文隔离，编完即销毁，不污染主会话）。
   - **子 Agent 并行规则**：仅当任务触及**完全不重叠的文件集合**（例如后端 op/schema 与独立新前端组件）时才可并发派发；**严禁两个子 Agent 同时编辑同一文件**（如 `Shell.tsx`、`EditorPane.tsx`、`extensions.ts`、`tokens.css`）。
   - **里程碑级并行**：N1 完成后，N2 与 N4 的编码阶段互不冲突（文档编辑器 vs 集合视图），可在不同文件集上谨慎并行，但必须各自独立验收、顺序合入/提交。
4. **浏览器 MCP 独占串行规则**：Chrome DevTools MCP 连接的是单一共享浏览器实例，**严禁多个子 Agent 并发调用 Chrome DevTools MCP**。所有视觉截图对照统一由主 Agent（或单个串行验收子 Agent）执行，且切换 Tab 截图前务必先 `select_page(..., bringToFront: true)`，避免后台 Tab 节流超时。
5. **里程碑收口（防遗忘 Checkpoint）**：每个里程碑通过全部三道门禁后，主 Agent 必须立刻执行 3 件事再进入下一里程碑：
   - 更新本文档第 0 节「实时进度看板」（状态改 `[x]`、填 Commit SHA 与保留页面 URL/ID）；
   - 更新持久化记忆 `/home/chenghongxu/.claude/projects/-home-chenghongxu-Workspace-syno/memory/notion-parity-progress.md`（记录已完成项、关键 Schema/API 变更、新发现的坑点与下一步入口）；
   - 创建清晰的 `git commit`（每里程碑至少 1 个原子提交，不含 `.tmp/` 临时文件）。

### 1.2 硬性工程护栏
1. **Schema 单一来源铁律**：凡新增/修改 Tiptap 节点或 Mark，必须同步维护 `packages/editor/src/extensions.ts`、`packages/editor/src/codec.ts`、`packages/editor/src/markdown.ts` 与服务端 Yjs 校验，确保前后端解析 100% 一致。
2. **设计系统复用铁律**：所有样式必须复用 `apps/web/src/styles/tokens.css` 变量（禁止写死脱离主题的色值）；**暗色与浅色双主题**都必须验收；UI 文案全中文。
3. **迁移规范**：如新增 SQL 迁移，必须执行 `pnpm migrate` 与 `pnpm migrate:lint`；优先复用现有 `nodes.props` / `collections.schema` JSONB 字段。
4. **登录与鉴权约定**：Playwright 脚本允许读取项目根目录 `.tokens` 中的 `HUMAN_PAT` 进行登录/API 初始化；**绝不读取或使用 `AGENT_PAT`**。
5. **产物与数据约定**：
   - 所有临时验收脚本、截图与日志统一放 `syno/.tmp/notion-parity/nX/`（不放 `/tmp`，不入 git）。
   - 浏览器实测创建的基准文档、测试数据库与记录**一律保留不删除**，供人工复核。

### 1.3 每个里程碑的三道验收门禁（缺一不可）
1. **门禁 A（静态与单测）**：`pnpm typecheck` 零错误、`pnpm verify:editor` 通过、涉及服务端变更则跑受影响的 `apps/server/src/*.test.ts`。
2. **门禁 B（Playwright 自动化 E2E）**：运行 `pnpm tsx .tmp/notion-parity/verify-nX.ts`，必须覆盖：完整交互闭环、**页面刷新后持久化断言**、暗/浅色主题无崩溃、核心计算样式数值断言，且全程 **0 `console.error`、0 `pageerror`、0 个 `5xx` 网络响应**。
3. **门禁 C（Chrome DevTools MCP 视觉与体验对照）**：在真实浏览器打开 `http://localhost:5175` 对应页面，对照 Notion 参考 Tab 截图与 `evaluate_script` 实测数据，检查布局对齐、对比度、悬停态与弹层定位；若发现视觉或手感偏差，立刻修补并重跑门禁 A/B/C 直至闭环。

---

## 2. 里程碑详规（N1 → N7）

### N1：排版体系、页面样式控制与信息架构重整
- **目标**：消除第一眼最明显的「不像 Notion」问题——默认宋体割裂、侧栏顶部过度膨胀、文档 `⋯` 菜单塞满全库运维功能。
- **核心文件**：`apps/web/src/styles/tokens.css`、`apps/web/src/editor/EditorPane.module.css`、`apps/web/src/editor/EditorPane.tsx`、`apps/web/src/layout/Shell.tsx`、`apps/web/src/layout/Shell.module.css`
- **任务清单**：
  1. **默认无衬线排版校准**：`tokens.css` 将 `--font-body` 默认改为 `ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`；保留 `--font-serif`、`--font-mono` 变量；正文由 `17px / 27.2px` 校准为 `16px / 24px`（1.5）；H1/H2/H3 保持 `30/24/20px` + `weight: 600`；调高 `<hr>` 暗色可见度。
  2. **页面级排版控制与页面锁定**：文档右上角 `⋯` 菜单顶部增加 Notion 同款控件：三态字体（`默认` / `衬线` / `等宽`）、`小字号`（14px）、`全宽页面`（解除 `720px` 限宽）、`锁定页面`（只读锁定，替代易误触的「沉浸阅读」割裂体验），持久化到节点 `props.pageStyle`（刷新不丢）。
  3. **侧栏与顶栏 IA 瘦身**：
     - 侧栏顶部「导航」精简为高频 4 项：`搜索 ⌘K`、`首页`、`快速捕获`、`收件箱`。
     - 将 `Agent 管理`、`权限与授权`、`事件订阅`、`计费与套餐`、`组织与 SSO`、`插件管理` 以及全库运维项（`导入 Vault / Notion`、`全库导出`、`备份与升级`、`审计导出`）收敛到侧栏底部统一的 **「工作区设置」弹窗（左侧分 Tab）**，保证既有功能 100% 可达。
     - 文档 `⋯` 菜单回归页面级高频项：`字体/小字号/全宽/锁定`、`复制链接`、`创建副本`、`导出 Markdown`、`移至回收站`、`字数与上次编辑时间`。
     - 文档顶栏补齐：`上次编辑时间`、`一键复制链接`、`加到最爱 ☆`（先落按钮与状态持久化，N3 联动侧栏收藏夹）。
- **Playwright 验收（`verify-n1.ts`）**：
  - 断言 `.ProseMirror p` 的 `fontFamily` 含 `sans-serif`、`fontSize === "16px"`、`lineHeight === "24px"`。
  - 依次切换 `衬线 / 等宽 / 小字号 / 全宽 / 锁定`，验证样式实时生效、锁定时编辑器不可写入、刷新后状态保留。
  - 断言侧栏顶部导航区 ≤ 5 项；点开底部「工作区设置」弹窗可切入所有原管理面板无报错。
- **Chrome DevTools MCP 验收**：
  - 同屏对比 Syno `块类型全量夹具 v2` 与 Notion `Syno 度量用`（暗色 + 浅色）：字体锐利度、`<hr>` 分隔线、侧栏页面树可用高度、顶栏与 `⋯` 菜单排版。

---

### N2：编辑器核心 Bug 清零与高频块交互对齐
- **目标**：修复已确认的 4 类编辑器硬伤，补齐 Notion 高频写作手感（浮动工具条、代码块、强调块、折叠块、图片块）。
- **核心文件**：`packages/editor/src/extensions.ts`、`packages/editor/src/blocks/toggle.ts`、`packages/editor/src/blocks/callout.ts`、`packages/editor/src/markdown.ts`、`apps/web/src/editor/BubbleToolbar.tsx`、`apps/web/src/editor/blocks/BlockActionMenu.tsx`、`apps/web/src/editor/slash/SlashMenu.ts`、`apps/web/src/editor/EditorPane.tsx`
- **子 Agent 建议**：先由 1 个子 Agent 完成 `packages/editor` schema/codec/markdown 升级并跑通 `pnpm verify:editor`，再由前端子 Agent 完成 NodeView、BubbleToolbar、BlockActionMenu、SlashMenu 与 Playwright 验证。
- **任务清单**：
  1. **折叠块（Toggle）内联可编辑标题**：重构 `toggle.ts`，让标题行直接内联输入与编辑（移除写死 `"折叠内容"` 与 `contenteditable="false"`），支持点击三角展开/折叠、按 Enter 进入正文、兼容旧 `attrs.summary` 与 Markdown 编解码。
  2. **强调块（Callout）图标与色调切换**：`callout.ts` 增加 `icon` 属性（默认 `💡`），前端提供可点击 Emoji 选择器 + 悬停色调切换（10 色 / 5 语义色调），持久化并兼容 Markdown。
  3. **修复 `BlockActionMenu` 转换崩溃**：修复 `BlockActionMenu.tsx:205` 对容器块（`blockquote/callout/toggle/list`）与文本块互转直接调用 `setNodeMarkup` 抛 `RangeError` 的 Bug；「转换为」补齐 H1/H2/H3 与全部基础块；菜单补齐 `文字与背景颜色`、`复制块链接`、`移动到…`、`创建副本`、`删除`。
  4. **浮动格式工具条（BubbleToolbar）升级**：接入 `Underline`、`TextStyle`、`Color`、`Highlight`；工具条补齐 `转换为 ▾`、`粗体`、`斜体`、`下划线`、`删除线`、`行内代码`、`链接`、`文字/背景 10 色选择器 A ▾`。
  5. **代码块升级**：接入 `@tiptap/extension-code-block-lowlight` 语法高亮，顶部增加语言搜索下拉、自动换行开关、一键复制按钮（带「已复制」状态反馈）。
  6. **图片块升级**：移除 `SlashMenu.ts:217` 的 `window.prompt()` / `window.alert()`；`/image` 弹出内联上传/粘贴/URL 浮层，支持剪贴板粘贴与拖拽上传至服务端文件接口，支持左右拖拽调宽、对齐与底部图注（Caption）。
- **Playwright 验收（`verify-n2.ts`）**：
  - `/toggle` 内联修改标题并折叠/展开 + 刷新持久化。
  - `/callout` 更换图标与色调 + 刷新持久化。
  - 遍历 `BlockActionMenu` 全类型互转（段落 ↔ H1/H2/H3/Quote/Callout/Toggle/Code/TaskList）断言 0 报错且内容保留。
  - `BubbleToolbar` 应用 `粗体 + 下划线 + 删除线 + 红色文字 + 黄色高亮` 并刷新验证。
  - 代码块切 `typescript` 断言高亮渲染与复制按钮可用。
  - `/image` 弹层上传测试图片（无 native prompt）、调整宽度并填写图注，刷新后 `img.naturalWidth > 0`。
- **Chrome DevTools MCP 验收**：
  - 截图对照 Notion `Syno 度量用`：代码块着色与操作栏、Callout 图标质感、Toggle 标题与缩进、BubbleToolbar 悬浮样式与暗色对比度。

---

### N3：页面身份、侧栏页面树与工作台升级
- **目标**：补齐 Notion 页面个性化与知识组织闭环（图标、封面、收藏夹、拖拽嵌套、回收站、浮动目录、真实首页与真命令面板）。
- **核心文件**：`apps/web/src/editor/TitleEditor.tsx`、`apps/web/src/editor/EditorPane.tsx`、`apps/web/src/layout/Shell.tsx`、`apps/web/src/editor/search/SearchPalette.tsx`、`packages/operations`（如软删/还原/排序接口需补齐）
- **任务清单**：
  1. **页面图标与封面**：标题上方悬停浮现 `添加图标` / `添加封面`；支持 Emoji 选择器（与侧栏同步）与封面（内置纯色/渐变/上传/URL + 位置拖拽 Reposition），持久化到节点 `props`。
  2. **侧栏页面树升级**：
     - 展示自定义页面 Emoji 图标。
     - 新增置顶 **「收藏夹（Favorites）」** 分组，与顶栏 `☆` 双向同步。
     - 支持指针 **拖拽排序与拖入嵌套（Reparent）**，带清晰落点提示并持久化。
     - 节点 `⋯` 菜单补齐：`收藏`、`复制链接`、`创建副本`、`重命名`、`移动到…`、`移至回收站`。
     - 侧栏底部新增 **「回收站（Trash）」** 弹层：支持搜索软删页面、一键还原、彻底删除。
  3. **右侧悬浮迷你目录（Mini TOC）与 `/toc` 块**：复用已有 `TocIcon`，文档 ≥2 标题时右侧显示 Notion 极简横线指示器，悬停展开大纲并支持跳转与当前章高亮；斜杠菜单新增 `/toc`。
  4. **真实「首页」工作台与真 `⌘K` 命令面板**：
     - 首页展示问候语、「最近访问」卡片（带图标/封面缩略图/时间）、「待办与近期修改」、快捷新建。
     - `SearchPalette.tsx` 修正高亮色（不再误用 Agent 青绿），结果补充页面图标、父路径面包屑、更新时间与筛选 Chip；补齐真正可执行的快捷命令（新建文档/数据库、切主题、开设置、开回收站、切全宽）。
- **Playwright 验收（`verify-n3.ts`）**：
  - 设置图标+封面并刷新验证头部与侧栏同步；加入/移出收藏夹验证；拖拽页面成为另一页子页面并刷新验证；删除→回收站搜索→还原完整闭环；多标题页点击 Mini TOC 跳转；`⌘K` 执行命令与搜索面包屑验证。
- **Chrome DevTools MCP 验收**：
  - 截图核对：带封面/图标的页面、侧栏收藏夹与嵌套树、右侧悬浮 Mini TOC、首页工作台、`⌘K` 命令与搜索结果弹层。

---

### N4：数据库 UI 校准、属性系统升级与视图对齐 Notion「度量-属性」
- **目标**：使表格 / 看板 / 日历 / 列表在视觉、工具栏一致性、属性类型与录入效率上全面对齐 Notion `度量-属性`。
- **核心文件**：`apps/web/src/editor/collection/CollectionPane.tsx`、`TableView.tsx`、`KanbanView.tsx`、`CalendarView.tsx`、`ListView.tsx`、`PropertyCells.tsx`、`defaultSchema.ts` 及对应 CSS
- **任务清单**：
  1. **统一单行工具栏与全宽画布**：将 `toolbarSlot` 统一抽象进 `CollectionPane`，4 视图共享同一行工具栏（视图 Tab + `筛选` / `排序` / `表内搜索` / `属性设置` / 蓝色主按钮 `新建 ▾`）；移除 `TableView` 分裂双行工具栏与重复设置按钮；数据库视图默认全宽铺满；数据库标题改为可内联编辑。
  2. **主标题列保护与标识**：首列图标改 `Aa`、单元格带页面图标 `📄` + 悬停 `打开` 按钮、空标题显示 `"无标题"` 浅灰占位；字段设置中禁止隐藏/删除主标题列。
  3. **属性系统对齐 Notion 13 列**：
     - **选项自定义颜色**：Schema 持久化 `{ label, color }`，默认按鲜明色序循环（修复前 3 项永远灰/棕问题），下拉支持点选改 10 色。
     - **新增独立 `状态（Status）` 属性**：内置「待办 / 进行中 / 已完成」三阶段分组与彩色圆点胶囊（`● 未开始`、`● 进行中`、`● 已完成`）。
     - **自绘日期时间+区间选择器**：替换原生 `<input type="date">`，支持月历、开关「包含时间（HH:mm）」、开关「结束日期」、清空。
     - **轻量表头 `+` 添加字段 Popover**：点 `+` 在表头下方弹出类型列表浮层，点选即建列并内联重命名，替代全屏阻断大弹窗。
  4. **表格与看板高频能力**：
     - 表格左侧行勾选复选框 + 底部批量操作条（批量删除 / 批量修改属性）。
     - 表格底部 **列尾统计行（Calculate）**（计数 / 非空 / 空值 / 求和 / 平均 / 最小 / 最大）。
     - 表格支持 **按字段分组（Group by）** 折叠。
     - 看板列头显示卡片计数角标，并支持切换分组字段。
- **Playwright 验收（`verify-n4.ts`）**：
  - 建立与 Notion `度量-属性` 同构的 13 列测试数据库（名称/文本/数字/单选/多选/状态/日期时间/复选框/人员/文件/关系/Rollup/公式）。
  - 验证 4 视图单行工具栏统一无重复按钮；表头 `+` Popover 一步建列；状态三阶段胶囊；选项改色持久化；日期含时间保存；列尾 `求和` 数值准确；多选批量删除生效；看板列头计数准确。
- **Chrome DevTools MCP 验收**：
  - 同屏对比 Notion `度量-属性` Tab 与 Syno 13 列测试库截图（表格视图 + 看板视图）：单行工具栏、行高、状态圆点胶囊、多选标签色彩、数字右对齐、列尾统计与暗/浅色一致性。

---

### N5：数据库记录「一等页面化」与文档内联数据库（架构级对齐）
- **目标**：实现 Notion 最核心的「万物皆页面」心智——数据库记录自带完整块编辑器、侧栏可直达整页、普通文档正文可嵌入数据库。
- **核心文件**：`apps/server/src/collab.ts`、`apps/web/src/editor/collection/RecordPeek.tsx`、`apps/web/src/layout/Shell.tsx`、`packages/editor/src/blocks/inline-database.ts`（新增）、`apps/web/src/editor/slash/SlashMenu.ts`、`apps/web/src/editor/EditorPane.tsx`
- **任务清单**：
  1. **记录一等页面化**：
     - 后端 `collab.ts` 放开 `type === "record"` 节点的 Yjs 协作文档读写（继承所属集合 ACL），兼容已有记录正文迁移。
     - `RecordPeek.tsx` 彻底移除原生 `<textarea>`，嵌入真正的 `EditorPane`；顶部工具栏新增 **「在整页中打开」** 与 **「侧边预览 / 居中预览」** 切换；属性表下方新增 `+ 添加属性`。
     - 修复 `Shell.tsx:763` 死链 Bug：侧栏点击数据库记录节点打开**完整记录页**（面包屑 `空间 / 数据库 / 记录` + 图标/封面/标题 + 属性表 + 完整 `EditorPane` 正文）。
  2. **文档内联数据库（Inline Database）与链接视图（Linked View）**：
     - `packages/editor` 新增 `inlineDatabase` 块节点（存 `collectionId`、`viewType`、`viewConfig`），同步更新 `extensions.ts` / `codec.ts` / `markdown.ts`。
     - 斜杠菜单新增 `/database`（就地新建内联数据库）与 `/linked-db`（嵌入已有数据库链接视图）。
     - `EditorPane` 通过 NodeView 挂载轻量化 `CollectionPane`，支持就地切视图、筛选排序、新建行与打开 Side Peek。
- **Playwright 验收（`verify-n5.ts`）**：
  - 打开数据库记录 `RecordPeek`，在正文内插入 `/h2` + `/todo` + `/callout`，刷新后块结构完整保留。
  - 点击「在整页中打开」验证整页模式；点击侧栏另一条记录节点验证正常跳转（不再无响应）。
  - 在普通文档输入 `/database` 创建内联数据库、加 2 条记录并切换看板，刷新后文档正文与内联库同时完整渲染。
- **Chrome DevTools MCP 验收**：
  - 对照 Notion `Syno 度量用` 混合页截图：检查正文与内联数据库融合排版、RecordPeek 侧边/居中模式与整页记录模式。

---

### N6：进阶 Notion 块生态、评论与页面历史版本
- **目标**：补齐 Notion 高阶排版与团队协作闭环。
- **核心文件**：`packages/editor/src/blocks/`（`columns.ts`、`math.ts`、`bookmark.ts`、`file-block.ts`、`subpage.ts`）、`apps/web/src/editor/blocks/BlockHandle.tsx`、`apps/web/src/editor/BubbleToolbar.tsx`、评论与历史版本面板组件
- **任务清单**：
  1. **多栏分栏布局（Columns）与嵌套块把手**：新增 `columnList` + `column` 节点；斜杠菜单支持 `/2col`、`/3col`；支持通过 `BlockHandle` 将块拖至另一块右侧蓝线处自动生成分栏；放开 `BlockHandle` 支持嵌套块（折叠块/强调块/分栏内部块）。
  2. **进阶块补齐**：折叠标题（Toggle H1/H2/H3）、子页面块（`/page`）、KaTeX 数学公式（行内 `$...$` + 块级 `/math`）、网页书签（`/bookmark`）、文件附件块（`/file`）。
  3. **行内与页面评论线程**：`BubbleToolbar` 增加「评论」按钮，页面头部增加「添加评论」；右侧评论抽屉支持回复、解决（Resolve）与重新打开。
  4. **页面历史版本（Version History）**：复用后端快照/审计能力，在页面 `⋯` 菜单提供「页面历史」抽屉，按时间轴预览历史内容并支持一键恢复。
- **Playwright 验收（`verify-n6.ts`）**：
  - 2 栏布局验证左右并排几何坐标（`box2.x >= box1.x + box1.width`）且刷新保留；验证嵌套块把手可拖拽；验证 `/page`、`/math`（KaTeX DOM）、`/file` 上传下载、行内评论创建→回复→解决、页面历史恢复旧版本。
- **Chrome DevTools MCP 验收**：
  - 截图核对多栏对齐、KaTeX 暗/浅色清晰度、评论高亮与抽屉、历史版本对比抽屉。

---

### N7：1:1 Notion 基准对照验收与最终交付
- **目标**：全量回归 + 1:1 复刻 Notion 参考页像素级终审 + 输出最终交付报告。
- **执行清单**：
  1. 在 Syno 永久创建 `Syno 基准对照页`（1:1 复刻 Notion `Syno 度量用`：图标、封面、H1~H3、段落、三类列表、引用、TS 高亮代码块、分隔线、内联可编辑折叠块、带图标强调块、全行内样式、内联 13 列 `度量-属性` 数据库、内联 `度量-关联目标` 数据库）——保留在库中供用户复核。
  2. 跑全量回归：`pnpm typecheck`、`pnpm verify:editor`、`pnpm verify:all` 及 `.tmp/notion-parity/verify-n1..n6.ts` + `verify-n7.ts`（覆盖暗/浅双主题 + 1440×900 桌面与 390×844 移动端无横向溢出与遮挡）。
  3. Chrome DevTools MCP 逐页同屏对照 Notion Tab 截图终审（文档页、13 列数据库表格/看板/RecordPeek、侧栏/首页/`⌘K`/设置弹窗），确认 0 console error、0 failed API。
  4. 更新本文档第 0 节看板全部为 `[x]`，更新 memory `notion-parity-progress.md`，输出最终 Markdown 交付报告。
