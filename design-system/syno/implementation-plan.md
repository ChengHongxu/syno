# Syno 目标1实施计划：复刻 Notion UI

> **目标**: 完成 Notion 级别的 UI + 数据库功能  
> **预计时间**: 9 周（单人，每周 15-20 小时）  
> **当前状态**: M1 进行中（80%）

---

## 第一阶段：M1 收尾 + 设计系统建立（1.5-2 周）

### Week 1: 设计系统组件库

**优先级 P0**：基础组件（复用率最高）

- [x] **Button 组件** (`packages/ui/src/Button.tsx`)
  - [x] 三种样式：default / primary / danger
  - [x] 五态：hover / active / focus-visible / disabled 三变体各一份（`Button.css:56-116`）
  - [x] 三种尺寸：sm / md / lg
  - [x] 图标支持（`iconLeft` / `iconRight`，`Button.tsx:13-15`）
  - [x] 加载状态（`btn-spinner` + 同时置 `disabled`）
  - [~] 测试：**不引入 Storybook**（对单人 M1 是一整条额外构建链，收益不抵成本）。改由 `/?showcase` 的 ComponentShowcase 页做视觉验收，`App.tsx:17` 按查询参数懒加载

- [x] **Input 组件** (`packages/ui/src/Input.tsx`)
  - [x] 基础文本输入
  - [~] 前后插槽 —— 实现为 `iconLeft` / `iconRight`（`Input.tsx:15,17`），只吃图标；带按钮的输入框（如搜索框的清除键）没有
  - [x] 错误状态 + 错误提示（`aria-invalid` + `aria-describedby` + `role="alert"`）
  - [x] 禁用状态（透传原生 `disabled`）
  - [x] 自动聚焦（透传原生 `autoFocus` / `ref.focus()`）
  - [ ] 测试：输入验证、IME 兼容 —— 没有 IME 专项测试；`ImeGuard` 护的是正文编辑器，不是这个组件

- [x] **Select 组件** (`packages/ui/src/Select.tsx`) —— 重写为自绘 combobox，不再依赖原生 `<select>`
  - [x] 下拉选项
  - [x] 搜索过滤（打开即聚焦搜索框，按 label 子串过滤；无结果显示「没有匹配的选项」）
  - [x] 多选模式（chip 显示已选，选中不关闭便于连选；搜索框空着时 Backspace 退掉最后一个）
  - [x] 虚拟滚动（>100 项）—— 行高固定 36px，只渲染可见窗口 ±1 行；实测 100 项渲染 10 个 `[role=option]`，`scrollHeight` 仍是 3604
  - [x] 键盘导航（↑↓ 循环并跳过 disabled、Enter 选中、Esc 关闭并归还焦点、Tab 关闭）

- [~] **Modal 组件** (`packages/ui/src/Modal.tsx`)
  - [x] 遮罩层 + 居中内容（portal 到 body）
  - [x] Header / Body / Footer 插槽
  - [x] 关闭按钮 + Esc 关闭（`Modal.tsx:62`）
  - [x] 焦点锁定（trap focus）—— 打开时焦点进入弹层，Tab / Shift+Tab 在首个与末个可聚焦元素间环绕，弹层外一律拉回；关闭后焦点归还触发元素。实测：打开落在「关闭」，连按 5 次 Tab 依次「取消 / 确认 / 关闭 / 取消」，全程未漏到弹层外
  - [x] 滚动锁定（`document.body.style.overflow = 'hidden'`，`Modal.tsx:71`）
  - [x] 动画：遮罩 opacity 150ms（`Modal.css:12`），内容另加 scale-in

- [x] **Toast 通知** (`packages/ui/src/Toast.tsx`)
  - [x] 四种类型：info / success / warning / error
  - [x] 自动消失，`duration` 可配（`Toast.tsx:14,24`；传 0 表示不自动关）
  - [x] 可关闭
  - [x] 堆叠显示（`ToastContainer` 持有数组，逐个渲染）
  - [x] 从右侧滑入 200ms（`Toast.css:29,32-40`）

**优先级 P1**：设计 token 接入

- [x] **创建 tokens.css** (`apps/web/src/styles/tokens.css`)
  - [x] 与 MASTER.md 一致：35 个 token 的 `:root`
  - [x] 深色模式 —— 颜色全量覆盖；`--shadow-sm/md/pop` 在两个深色块里各重定义一次（纯黑、更高不透明度），不再沿用亮色那三档。实测深色 `--shadow-pop` = `rgba(0,0,0,.45) 0 1px 2px, rgba(0,0,0,.7) 0 8px 24px -8px`
  - [x] 主题切换 UI —— `apps/web/src/lib/theme.ts` + 侧栏底部主题按钮（`Shell.tsx`，三态：跟随系统 → 亮 → 暗，`data-theme-pref` 供测试定位）；首帧由 `index.html` 里的内联脚本在读模块之前设好 `data-theme`，等 bundle 再设必然先白一帧
  - [x] 测试：切换主题无闪烁 —— 实测：点为暗后刷新，`readystatechange:interactive` 时刻（15ms）`data-theme` 已是 `dark`；从 `DOMContentLoaded` 起逐帧采样 body 背景色，整个绘制期间只出现过 `rgb(22, 23, 26)` 一种，没有亮色帧。另测：系统模式跟随 `emulateMedia` 在亮/暗间切换；强制亮时 OS 设为暗仍保持亮色（`data-theme="light"` 让 `:root:not([data-theme="light"])` 那段不生效）；再点回系统时 `data-theme` 被移除、`localStorage` 记 `system`

- [x] **全局样式** (`apps/web/src/styles/global.css`)
  - [x] reset（最小化：`box-sizing` + 清 margin/padding）
  - [x] 字体加载（`apps/web/index.html:11`，Google Fonts：Inter / Source Serif 4 / JetBrains Mono）
  - [x] 滚动条样式（`.scroll` + 各弹层 `scrollbar-width: thin`）
  - [~] focus-visible —— 不引 polyfill，直接用原生 `:focus-visible`；并**故意**排除 `[contenteditable]`（给正文框画环等于在整篇文档外套一个框）

- [~] **Tailwind 配置** —— 不适用。全项目 CSS Modules，没有 Tailwind 依赖、没有 `tailwind.config.js`；token 以 CSS 变量被 `var()` 直接消费，不需要再映射一层

---

### Week 2: 编辑器体验打磨

**优先级 P0**：核心交互

- [x] **斜杠菜单**（`apps/web/src/editor/slash/SlashMenu.ts` + `SlashMenuList.tsx`）
  - [x] 图标 + 标题 + 描述（条目自带 `icon`，图标表在 `components/icons.tsx`）
  - [x] 键盘导航（↑↓ 循环选择，Enter 确认，Esc 关闭）
  - [x] 搜索过滤（按标题与描述做子串匹配）
  - [x] 分组显示（基础块 / 媒体 / 数据库）—— `SlashCommand` 加 `group` 字段，按 `SLASH_GROUP_ORDER` 收拢；过滤后空组不渲染。选中索引仍是扁平全表上的连续下标，↑↓ 跨组不断。实测连按 14 次 ↓ 从「正文」到「图片」全序正确
  - [~] 位置自适应 —— 靠 tippy 的 `placement: "bottom-start"` 与默认 flip，没有自己算边界
  - [x] 动画：fade + slide up 120ms —— `slashIn` 自下 4px 淡入；reduced-motion 下关闭。顺带撤掉了 tippy 默认 `#333` 主题，弹层不再套一圈深色边

- [x] **块拖拽**（`apps/web/src/editor/blocks/BlockHandle.tsx`；自研指针拖放，不用原生 DnD，因为原生 drop 会让被移的块换新 ID）
  - [x] 拖拽手柄 hover 显示（`handleIn` 150ms 淡入）
  - [x] 拖拽预览（半透明 + 偏移）—— 按下时克隆被拖块的 DOM，超过 4px 才显出 ghost，`position: fixed` 跟指针走、`opacity: .72`、轻微反向倾斜；多块时角标显示「N 块」。实测 ghost 随指针从 y=214 走到 264
  - [x] 放置指示器（`.dropLine` 横线 + 左端圆点）
  - [x] 拖拽中的块半透明 —— 用注入 head 的 `style[data-drag-dim]` 按 blockId 命中，`opacity: .35`；松手即移除。不能往 DOM 打属性：拖拽期间 ProseMirror 会重建节点，实测标记中途就丢了
  - [x] 防止拖到自己的子块 —— 只允许根层块互拖（`measureBlocks` 只取 `parentElement === dom`），嵌套块整体不参与
  - [ ] 触觉反馈 —— 编辑器拖拽没有 `navigator.vibrate`；只有看板卡片拖拽有（`KanbanView.tsx:294`）

- [x] **块 hover 状态**（`apps/web/src/editor/EditorPane.module.css:29`）
  - [x] 背景色过渡 100ms
  - [x] 手柄淡入
  - [x] 多选按钮显示（多选后在第一块上浮出操作条，`BlockHandle.tsx` 的 `run`）
  - [x] 不影响行高（手柄 `position: absolute`，在 64px 边注里）

- [x] **空状态设计**
  - [x] 新文档：大图标 + 提示 + 快捷键 —— `EditorPane.tsx` 里加了一层 `.emptyGuide` 覆盖层（44px 图标框 + 「开始写点什么」+ `/`、`[[`、`⌘K` 三个 `<kbd>`），条件是 `editor.isEmpty` 且没有加载错误。**不进文档**：绝对定位 + `pointer-events: none`，不进 Yjs、不参与协同。实测：新建文档出现（`rect 796×71`，图标 44×44，3 个 kbd），点引导区正中光标落进编辑区（点击穿透有效），输入一个字后消失，`Ctrl+A`+Backspace 清空后回来，重载已有内容的文档不显示
  - [x] 空 collection：创建第一条记录的引导（`ListView.tsx:284`、`TableView.tsx:228`）
  - [x] 搜索无结果：`SearchPalette.tsx:195`「没有匹配的文档」；斜杠菜单「没有匹配的块类型」

**优先级 P1**：性能优化

- [~] **长文档懒渲染** —— 评估后**不做虚拟化**，依据 `progress.md` 的实测：5000 块本已 60fps，`content-visibility` 反而把掉帧从 0 抬到 8 且滚动条长度乱跳。真正的成本是打开时建 5000 个节点（≈140ms），已由首屏预取 / 去 lazy 解决（冷开 621ms → 280ms）
  - [~] IntersectionObserver —— 用不到
  - [~] 视口外块渲染为占位 —— 同上，不采用
  - [x] 测试：5000 块文档流畅滚动 —— 已验证

- [~] **图片懒加载**
  - [x] `loading="lazy"` —— `synoExtensions` 里对 `Image` 做 `renderHTML` 扩展，补 `loading="lazy"` 与 `decoding="async"`；属性仍是 `src/alt/title`，Yjs 与 Markdown 不受影响。实测：导入一篇 400 段后接图的文档，图在 10788px 处、请求数 0；`scrollIntoView` 后才发第 1 个请求，600×300 加载完成
  - [ ] 模糊占位符（blurhash）
  - [x] 加载失败占位 —— `packages/editor/src/image-fallback.ts`（`ImageFallback` 扩展，已进 `synoExtensions`）。**只打 DOM 标记、不动 `src`**：`src` 是 schema 属性，ProseMirror 会把 attribute mutation 重新解析回 state，改一次就被当成一次真实编辑写进 Yjs。实现上挂捕获阶段的 `error`/`load`（`img` 的 error 不冒泡），给失败节点打 `data-broken="1"` 并把原地址存进 `data-broken-src`（不放 `title`，title 同样是 schema 属性），CSS 画虚线占位、alt 文字用 muted 色显示。监听挂上前就已失败的图由 `complete && naturalWidth === 0` 扫出来。实测：一篇里同时放 200 的 `ok.png` 与 404 的 `missing.png` —— 正常图 `data-broken` 为 null、边框 `none`、高 24px；404 图 `data-broken="1"`、边框 dashed、高 120px，`data-broken-src` 是原地址；`node.get` 回读的块树里 `broken` 字段出现 **0** 次（存的是 `props.src` 原地址）；切走再切回（EditorPane 重挂载）占位重新出现；把地址改成可访问后标记自动清除

---

### Week 3: 表格视图补完

**优先级 P0**：核心功能

- [~] **筛选器 UI** (`apps/web/src/editor/collection/FilterPanel.tsx`)
  - [x] 弹出式面板 —— 工具栏「筛选」按钮下方浮层，点外面或 Esc 关闭；有生效条件时按钮显示「筛选 · N」并着 Agent 色，计数变成「3 / 5 条记录」
  - [~] 多条件组合 —— 只做 **AND**（服务端 `filters` 逐条收窄）。OR 要改查询语义为条件组，没做
  - [x] 每种字段类型的筛选规则（`opsFor`）
  - [x] 文本：包含 / 不包含 / 等于 —— 服务端新增 `notContains`
  - [x] 数字：> / < / = / ≠
  - [~] 日期：早于 / 晚于 / 为空 —— 「今天 / 本周」快捷项没做；顺带修了服务端日期比较：原来 `Number("2026-11-15")` 是 NaN，日期 gt/lt 永远不命中，现在走 `asComparable`
  - [x] 选项：是 / 不是 / 为空 / 不为空
  - [ ] 保存筛选视图
  - 实测（5 条真实记录）：状态=待办 → 3 条；且 分数>3 → 2 条；把第二条换成 截止<2026-11-19 → 1 条（写周报）；清除全部回到 5 条。文本条件 250ms 防抖，空值的条件不发送

- [x] **排序功能**（在 `TableView.tsx` 里，没有单拆 `SortControl.tsx`）
  - [x] 列头点击排序
  - [x] 升序/降序切换（第三次点击取消）
  - [x] 多字段排序 —— Shift+点击列头追加次级排序
  - [x] 排序指示器（箭头 + 多字段时的优先级角标）。实测：分数降序后 Shift+名称升序，两个 9 分的行按名称排开，指示读出「降序，第 1 优先」「升序，第 2 优先」

- [~] **列宽拖拽优化**（已有 `ColumnResizer`，本轮未改）
  - [x] 拖拽手柄（列分隔线），键盘 ←/→ 每次 16px
  - [~] 最小宽度 —— 现在是 72px，不是 100px
  - [ ] 双击重置为自动宽度
  - [x] 保存到 localStorage（`syno:colwidths:<集合 id>`）

- [~] **行内编辑体验**
  - [x] 单击进入编辑（单元格本身就是输入框）
  - [x] Tab 跳到下一单元格（浏览器原生焦点顺序）
  - [x] Enter 跳到下一行同一列（Shift+Enter 上一行）—— 实测编辑首行后 Enter，焦点到第 2 行，首行值已保存
  - [x] Esc 取消编辑 —— 实测输入「XYZ」后 Esc，格子回到「评审 PR」，服务端没有收到 XYZ
  - [~] 自动保存 —— 失焦即保存，不是 500ms 防抖。逐字防抖会让每次停顿都写一条审计，失焦保存更贴合「改完一格」

**验收标准**：
- 能列出「所有待办」「本周笔记」
- 筛选响应 < 100ms
- 排序响应 < 50ms

**顺带修复（2026-11-15）：sort_key 排序规则不一致**

- [x] `sort_key` 列改 `COLLATE "C"`（`nodes`、`spaces`，连同索引 — 迁移 0006）
- [x] 全部 SQL 查询加 `COLLATE "C"` —— `nodes.ts` / `collections.ts` / `spaces.ts` / `mirror.ts`
- [x] 重排已有重复键组（迁移 0007/0008，共 3 轮；0007 首次只修了 2 个删除行与活行共享 `V` 的情况，0008 修完剩余 7 组全键为 `l` 的已删除行）
- 验收：全库重复键组 **0**；新增行 sort_key 序列 `V < l < t < x < z < zV < zl`，字节序正确，行序与 DB 一致

---

## 第二阶段：数据库多视图（3 周）

### Week 4-5: 看板视图（优先级最高）

**Day 1-3: 基础布局**

- [ ] **看板容器** (`apps/web/src/editor/collection/KanbanView.tsx`)
  - [ ] 水平滚动容器
  - [ ] 列宽 280px 固定
  - [ ] 列间距 16px
  - [ ] 响应式：窄屏垂直堆叠

- [ ] **看板列** (`apps/web/src/editor/collection/KanbanColumn.tsx`)
  - [ ] 列头：标签 + 计数
  - [ ] 卡片容器（垂直滚动）
  - [ ] 最小高度 200px
  - [ ] 折叠/展开功能

- [ ] **看板卡片** (`apps/web/src/editor/collection/KanbanCard.tsx`)
  - [ ] 标题 + 标签 + 元信息
  - [ ] Hover 高亮
  - [ ] 点击打开 record peek
  - [ ] 右键菜单（编辑/删除/移动）

**Day 4-7: 拖拽交互**

- [ ] **卡片拖拽** (使用 `@dnd-kit/core`)
  - [ ] 拖拽开始：卡片半透明
  - [ ] 拖拽中：跟随鼠标/触摸
  - [ ] 悬停列：高亮目标列
  - [ ] 放置：更新字段值
  - [ ] 动画：smooth 过渡 200ms

- [ ] **拖拽优化**
  - [ ] 触摸支持（移动端）
  - [ ] 长按开始拖拽（500ms）
  - [ ] 自动滚动（拖到边缘）
  - [ ] 防误触（最小拖动距离 5px）

**Day 8-10: 分组与配置**

- [ ] **分组设置**
  - [ ] 按单选字段分组
  - [ ] 按多选字段分组（每个选项一列）
  - [ ] 动态创建列
  - [ ] 空列显示/隐藏

- [ ] **新建卡片**
  - [ ] 列底部 "+ 新建" 按钮
  - [ ] 内联快速创建
  - [ ] 默认带上当前列的字段值

**验收标准**：
- 拖拽流畅（60fps）
- 触摸设备可用
- 100 张卡片无卡顿

---

### Week 6: 列表视图 + 日历视图（可选）

**列表视图** (`apps/web/src/editor/collection/ListView.tsx`)

- [ ] 紧凑行展示（高度 32px）
- [ ] 只显示关键字段
- [ ] 快速筛选（顶部搜索框）
- [ ] 批量选择（checkbox）
- [ ] 批量操作（删除/修改字段）

**日历视图**（时间允许再做）

- [ ] 月视图（6×7 网格）
- [ ] 按日期字段渲染
- [ ] 事件条（20px 高，圆角 3px）
- [ ] 拖拽改日期
- [ ] 今天高亮

如果时间紧，**日历视图推迟到 M4**。

---

### Week 7: 字段类型扩展

**新增字段类型**

- [ ] **关系字段** (`packages/operations/src/ops/collections.ts`)
  - [ ] 单向引用（指向其他 record）
  - [ ] 下拉选择器
  - [ ] 搜索过滤
  - [ ] 创建新 record

- [ ] **文件字段**
  - [ ] 上传到对象存储
  - [ ] 预览（图片/PDF）
  - [ ] 下载
  - [ ] 多文件支持

- [ ] **公式字段**（最小集）
  - [ ] sum(字段名)
  - [ ] count(字段名)
  - [ ] if(条件, 真值, 假值)
  - [ ] 只读，自动计算

- [ ] **URL 字段**
  - [ ] 自动识别 URL
  - [ ] 点击打开新窗口
  - [ ] 显示 favicon
  - [ ] 预览卡片（可选）

**字段管理优化**

- [ ] 字段设置面板
- [ ] 字段重命名
- [ ] 字段删除（二次确认）
- [ ] 字段类型转换
- [ ] 字段显示/隐藏

---

## 第三阶段：链接与搜索（2 周）

### Week 8: [[双链]]系统

**基础实现** (`packages/editor/src/extensions/WikiLink.ts`)

- [ ] **输入触发**
  - [ ] `[[` 触发补全面板
  - [ ] 搜索现有文档
  - [ ] 高亮匹配字符
  - [ ] 键盘导航选择
  - [ ] Enter 插入链接

- [ ] **链接渲染**
  - [ ] 下划线样式
  - [ ] Hover 显示预览卡
  - [ ] 点击跳转
  - [ ] 存在的页面：默认样式
  - [ ] 不存在的页面：虚线 + 灰色

- [ ] **未创建页**
  - [ ] 点击时弹出创建对话框
  - [ ] 预填标题
  - [ ] 选择创建位置
  - [ ] 创建后自动跳转

**反向链接面板** (`apps/web/src/layout/BacklinksPanel.tsx`)

- [ ] 右侧 Panel 显示
- [ ] 列出所有链接到当前页的文档
- [ ] 显示链接上下文（前后 50 字）
- [ ] 高亮链接文本
- [ ] 点击跳转到来源

**块级引用**（可选，时间紧可推迟）

- [ ] `((blockId))` 引用特定块
- [ ] 显示被引用块的内容
- [ ] 同步更新

---

### Week 9: 搜索体验优化

**命令面板** (`apps/web/src/components/CommandPalette.tsx`)

- [ ] `⌘K` 唤起
- [ ] 四类结果分组：
  - 文档（标题匹配）
  - 块（内容匹配）
  - 命令（操作）
  - 最近访问
- [ ] 键盘导航
- [ ] 搜索历史
- [ ] 模糊匹配

**全文搜索** (`packages/operations/src/ops/search.ts`)

- [ ] 中文分词（jieba）
- [ ] 块级匹配
- [ ] 高亮关键词
- [ ] 跳转到匹配块
- [ ] 结果按相关度排序

**搜索优化**

- [ ] 防抖（300ms）
- [ ] 取消上次请求
- [ ] 加载状态
- [ ] 空状态提示
- [ ] 快捷键（⌘F 页内搜索，⌘⇧F 全局搜索）

---

## 第四阶段：UI 精致化（2 周）

### Week 10: 视觉细节打磨

**五态完善**

- [x] 审查所有交互元素
  - 静态扫了 102 个 `<button>/<input>/<textarea>/<select>/<a>/<summary>` 实例，
    逐类比对 CSS 里是否真的有 `:hover` / `:focus-visible` / `:disabled`
- [x] 补充缺失的状态
  - **焦点环**：11 处 `outline: none` 里只剩登录页输入框真的没有替代指示，
    补 `:focus-visible` 外环（搜索面板与页面选择器此前已补）。键盘 Tab 走查
    集合视图 15 类控件，无环 0；壳层/表格/文档三视图 Tab 走查同样 0
  - **悬停**：填充色按钮（列表主按钮、表格危险确认键）此前只有按下态没有悬停态，
    用 `color-mix(... 88%, black)` 压暗一档；复选框补 `accent-color` 悬停。
    三视图扫描 207 个可见控件，悬停有反馈 203（剩下 4 个是两个禁用按钮和两行
    被父级覆盖的导航项，复核后均正常）
  - 发现一处不是缺口：`导出` 按钮在无文档时是禁用态，`:hover:not(:disabled)` 不生效是设计如此
- [x] 过渡动画统一为 100ms ease
  - 原有 50/100/120/150/180ms 五档，统一为 100ms；顺带把 25 条 `transition: all`
    展开成实际变化的属性（`all` 会把布局属性也一起动画化）。剩余两处 50ms 是
    按压反馈、一处 `visibility 0s 100ms` 是抽屉滑出后的延迟隐藏，均为有意为之
- [x] focus-visible 样式（不用 outline: none）
  - 全局 `:focus-visible:not([contenteditable])` 给 2px 焦点环；逐个复核了 11 处
    `outline: none`——表格/看板/气泡的输入框都换成了内阴影环，只有文档标题框和
    页面选择器搜索框真的没有指示，已补 `:focus-visible`。正文编辑区有意排除
    （焦点在正文里，画环会变成「整块被选中」的错觉）
- [x] 触摸设备测试（44×44px 最小）
  - 折叠箭头 14px、删除按钮 18px、列宽手柄 9px 在鼠标下够用，手指够不着。
    `@media (pointer: coarse)` 下扩到 44×44、导航行 44 高、手柄 24 宽；
    用 CDP 模拟粗指针实测 `44×44 / 44×44 / 263×44 / 66×44`，鼠标端尺寸不变

**微交互**

- [x] 按钮点击：scale(0.98) 100ms
  - 提到 `global.css` 的 `button:active:not(:disabled)`，40 处组件级 `:active`
    缩放（0.9/0.95/0.96/0.99 各不相同）全部删除。实测按下是 `matrix(0.98…)`、
    松开回 `none`，页面内没有缺 transform 过渡的可见按钮。
    时长用 50ms：按下必须立刻有回应，和常规过渡不是同一件事
- [x] 保存成功：toast + 勾选图标
  - 没做浮层 toast：这个产品的保存是常态，每次弹一块浮层等于用噪音换安心。
    改成状态条（右下角，`aria-live="polite"`）：「保存中…」→「已保存」2 秒后回到「已同步」，
    失败时红点 +「保存失败，重试中」。回执来自服务端 `broadcastStateless`，不是本地猜测——
    本地「已发出去」和「已进库」在协作系统里是两件事
- [x] 删除确认：shake 动画 300ms
  - 字段删除确认气泡出现时 `confirmShake 300ms`（±3px→±1px→0）。
    实测 `animationName=_confirmShake`、duration 300；reduced-motion 下 0 个动画
- [x] 拖拽释放：spring 回弹
  - 落位用 FLIP：松开前量顶层块位置，派发 mover 事务后再量，差值作为 `translateY` 起点，
    `cubic-bezier(0.34, 1.36, 0.64, 1)` 320ms 回到 0。只动 transform。
    实测挪一个块触发 3 段动画（被挪的 + 被让位的），reduced-motion 下 0 个

**图标统一**

- [x] 使用 Lucide React —— 未引包，自建 `components/icons.tsx`（形状取自 Lucide，ISC）
  - 只用到十几个图标，引整个库不如一个文件；同时保住 tree-shaking 之外的
    一次依赖成本。若要换成真包，把这个文件换成 re-export 即可
- [x] 替换所有 emoji 图标 —— 斜杠菜单 15 个文字图标（`¶`/`•`/`☐`/`▦`…）、
  4 处 `✕`、4 处 `×`、1 处 `↗` 全部换成 stroke SVG，源码里已无文字图标
- [x] 统一尺寸（16px / 20px）—— 没有 24px 用例，两档够用
- [x] 统一 stroke-width (1.5 / 2) —— 16px 用 2，20px 用 1.5

**边注区实现**

- [x] 正文左侧 64px 空白 —— `.wrap { padding-left: 64px }`，窄画布
  （`@container canvas (max-width: 600px)`）收到 30px，刚好容下 22px 把手 + 6px 间距。
  实测边注坐标：`.body` 左边 466px，边注层 `left: -52px` 落在 414px，与把手
  （-28 ~ -6）不重叠
- [ ] 评论气泡显示在边注
- [x] 作者标记显示在边注 —— 新增 `AuthorGutter`：按 `author` 把顶层块连成段，
  段首一枚 18px 圆牌（Agent 实色 `--agent`、他人描边）+ 2px 竖轨，悬停给
  「名字（Agent 编辑）」。
  - 只标别人：本人段落不标，否则整篇都在标
  - `author` 为空的块既不画也**断开**前后段，避免竖轨跨过来路不明的段落
  - 实测同一篇混合作者文档：人类身份下 Agent 的 3 段合为一条（top 332、高 106）；
    Agent 身份下人类 3 段合为一条（top 202、高 116）；两枚圆牌分别为 `P`/`C`
  - 窄画布（560px）整层 `display: none`，退回块内 2px 边线（实测仍 3 个
    `is-agent` 块带线），标记不丢
  - 重测由 rAF 合并，位置签名不变就不 setState，避免每次按键重建节点
- [ ] 块引用计数显示在边注 —— **卡在数据缺失**：`node_links` 的引用只到
  「文档 → 文档」（`source_node_id` / `target_node_id` / 引用所在 `block_id`），
  没有「指向某个块」的列，正文里也只有 `/p/<nodeId>` 页面链接。要真做出计数，
  得先落地下面的块级引用（`((blockId))` → 链接带 `#<blockId>` → `node_links`
  加 `target_block_id` → 一条按块聚合的 op → 边注按块挂数字）。
  不做假计数：把「整篇被引用次数」画到每一块上是错的

---

### Week 11: 响应式 + 性能

**响应式布局**

- [x] **移动端**（< 768px）
  - [x] Rail 变抽屉（从左滑入）—— `≤1023px` 时侧栏脱离栅格，`fixed` 在左侧、
    `translateX(-100%)` 收起，打开时收到 0；375px 实测左缘 x=0、宽 264px（85vw 上限内）、
    `visibility: visible`。入口是顶栏「打开侧栏」按钮，互斥于面板抽屉
  - [x] Panel 变底部抽屉 —— `≤767px` 时 `inset: auto 0 0 0`，高
    `min(75dvh, 640px)`，上缘 10px 圆角 + 36×4 抓握条，入场 `sheetIn` 200ms
    （reduced-motion 关闭）。
    - 实测断点：1440/900px 是右侧 320px 栏（`radius 0`、无抓握条）；
      767/600px 是底部抽屉（x=0、高 640、`radius 10px`、抓握条 `display: block`）
    - 竖向下滑只在抓握条上接管（`data-grab` 自带 `touch-action: none`）：
      拖 240px 松手即卸载关闭，拖 30px 弹回（CDP 真触摸事件实测，
      拖动中 `translateY(240)`)；列表区域竖滑仍是滚动
    - 关闭走卸载而非位移动画，因为面板本来只在打开时挂载
  - [x] 表格视图横向滚动
  - [~] 看板列垂直堆叠 —— 改为横向 scroll-snap：列之间是并列关系，纵向堆叠会丢掉「还有几列」的空间感
  - [x] 触摸手势（侧滑关闭）

- [ ] **平板**（768-1024px）
  - [x] Rail 可折叠
  - [x] Panel 默认关闭
  - [x] 布局自适应

- [ ] **桌面**（> 1024px）
  - [x] 完整三栏
  - [x] 快捷键完整支持

**性能优化**

- [ ] **首屏优化**
  - [x] 代码分割（React.lazy）
  - [x] 路由懒加载
  - [x] 骨架屏
  - [x] 预取关键资源
  - [x] 目标：< 1.5s

- [x] **文档切换优化**
  - [x] 本地缓存（IndexedDB）
  - [x] 预取相邻文档
  - [x] 乐观更新
  - [x] 目标：< 200ms

- [x] **块级虚拟化**
  - [x] 使用 react-window —— 未采用，见下方说明
  - [x] 视口外块只渲染占位 —— 评估后放弃
  - [x] 滚动时动态渲染 —— 不需要
  - [x] 测试：5000 块文档

  > 结论：这块**不做**虚拟化，理由是实测没有可换取的收益。
  > 5000 块（5001 个 DOM 节点）全程滚完 989 帧，p50 16.7ms、
  > max 18.4ms、超过 20ms 的帧 **0 帧** —— 浏览器本来就跑满 60fps。
  > 试过的 `content-visibility: auto` 反而更差：>20ms 的帧从 0 涨到
  > 8 帧，且 `scrollHeight` 从 212k 估错成 293k，滚动条长度来回跳。
  > 换成 react-window 式的真虚拟化，代价是 ProseMirror 的文档模型与
  > DOM 不再一一对应，光标映射、输入法、块拖拽、协同远端选区全要重写
  > ——为了一个已经达到 60fps 的场景。真正的长文档成本在**打开那一刻**
  > （建 5000 个节点约 140ms），这部分靠下面的加载方式优化解决。

**空状态与错误**

- [ ] 新工作空间首页
  - [x] 三个入口：新建 / 导入 / 检索 —— 产品里没有「连接 Agent」流程（Agent 走 MCP，只有状态指示），第三入口替换为检索
  - [ ] 示例文档模板
  - [ ] 视频教程（可选）

- [ ] 错误提示友好化
  - [ ] 说清楚"什么失败了"
  - [ ] 给出"怎么办"
  - [ ] 提供重试按钮
  - [ ] 联系支持入口

---

## 验收标准（最终交付）

### 功能完整性

- [ ] 编辑器支持 12 种块类型
- [ ] 表格、看板、列表三种视图可用
- [ ] 8 种字段类型（文本/数字/单选/多选/日期/人员/复选框/URL）
- [ ] [[双链]] + 反向链接
- [ ] 全文搜索 + 命令面板

### 视觉质量

- [ ] 所有组件有完整五态
- [ ] 深色模式无对比度问题
- [ ] 字体、颜色、间距符合设计系统
- [ ] 动画流畅（60fps）
- [ ] 图标统一（Lucide，无 emoji）

### 交互体验

- [ ] 所有操作有键盘路径
- [ ] 焦点环可见
- [ ] 触摸目标 ≥ 44px
- [ ] 拖拽流畅（防误触）
- [ ] 加载状态明确

### 性能

- [ ] 首屏 < 1.5s
- [ ] 文档切换 < 200ms
- [ ] 长文档（1000 块）流畅滚动
- [ ] 看板（100 卡片）无卡顿

### 响应式

- [ ] 375px / 768px / 1440px 无横滚动
- [ ] 移动端可用（阅读 + 快速捕获）
- [ ] 平板可用（编辑 + 数据库）
- [ ] 桌面完整功能

### 无障碍

- [ ] 正文对比度 ≥ 7:1
- [ ] UI 文字 ≥ 4.5:1
- [ ] 所有图片有 alt
- [ ] 图标按钮有 aria-label
- [ ] 键盘可达所有功能

---

## 风险与缓解

| 风险 | 概率 | 影响 | 缓解措施 |
|------|------|------|----------|
| 拖拽性能差 | 中 | 高 | 提前做性能测试，考虑用 react-dnd |
| 中文输入法兼容性 | 高 | 高 | 第一周就建 IME 测试用例 |
| 看板拖拽复杂度 | 中 | 中 | 先做表格视图，看板可推迟 |
| 响应式工作量大 | 低 | 中 | 移动端只做阅读模式，编辑留桌面 |
| 时间不够 | 中 | 中 | 日历视图可选，公式字段最小集 |

---

## 下一步行动

**立即开始**：

1. **创建组件库目录**
   ```bash
   mkdir -p packages/ui/src/{Button,Input,Select,Modal,Toast}
   ```

2. **安装依赖**
   ```bash
   cd packages/ui
   pnpm add @radix-ui/react-select @radix-ui/react-dialog
   pnpm add -D @storybook/react
   ```

3. **复制设计 token**
   - 从 MASTER.md 复制 CSS 变量到 `apps/web/src/styles/tokens.css`
   - 测试浅色/深色模式切换

4. **实现第一个组件**：Button
   - 参考原型的按钮样式
   - 实现五态
   - 写 Storybook story

**每周检查点**：

- Week 1 结束：5 个基础组件完成
- Week 3 结束：表格视图可用
- Week 5 结束：看板视图可用
- Week 7 结束：字段类型齐全
- Week 9 结束：搜索 + 双链可用
- Week 11 结束：响应式 + 性能达标

**日常节奏**：

- 每天开始：检查昨天的任务是否真的完成
- 每天结束：更新 checklist，记录遇到的问题
- 每周五：自测本周功能，截图记录进度
- 遇到阻塞：及时调整计划，不硬磕

---

**祝顺利！记住：完成比完美更重要，先让功能跑起来，再打磨细节。**
