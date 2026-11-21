# Syno 设计系统统一与 Notion 对齐 Roadmap（D1–D7）

> **定位**：N1–N7 解决的是"像不像 Notion 的功能与排版"，本文档解决的是"**像不像 Notion 的语言**"——同一套间距、字号、控件高度、主色与层级规则，贯穿文档、数据库、设置、协作四类面。
> **对标基准**：Chrome DevTools 中 Notion 页面（`Syno 度量用`，含内联 `度量-属性` 13 列库）与 Syno `http://localhost:5175`，两者均用 **1000×760 视口**截图对照（窄屏是密度问题最容易暴露的宽度）。
> **制定日期**：2026-11-20　**状态**：待执行

---

## 0. 一句话诊断

Syno 不缺设计 token，缺的是**把 token 接进组件的中间层**：颜色有 5291 处 `var()` 消费，字号却有 **0 个 token**（裸值 12px 出现 259 次、半像素字号 69 处），间距有 **45% 落在 4px 栅格外**（6px 140 次、10px 80 次），按钮有 **115 个类名**、弹层背景有 **17 套**、空状态有 **18 套**。于是每个面板都是"用着同一套颜色的另一套设计"，观感自然分裂。

`packages/ui` 其实就是那个缺的中间层，但它**只被开发页引用 2 次**，主应用零引用——这是"设计系统建了没接线"，不是"没有设计系统"。

---

## 1. 实测对照：Notion vs Syno

### 1.1 全局框架

| 项 | Notion（1000×760 实测） | Syno（1000×760 实测） | 判定 |
| :--- | :--- | :--- | :---: |
| 顶栏右侧控件数 | 4（分享 / 链接 / 星标 / ⋯） | **9**（28分钟前编辑 / 🔗 / 分享 / 权限 / 评论+1 / ☆ / ⋯ / 已验证徽标 / 面包屑图标） | ❌ |
| 侧栏导航项 | 5 个图标行（主页/对话/日历…）+ 页面树 | 4 个文字行（首页/快速捕获/收件箱/收件箱双徽标） | ⚠️ |
| 侧栏分组标题 | `即将开始的活动`、`私人`，12px muted | `导航`、`收藏夹`、`空间`，12px muted | ✅ |
| 页面标题 | 40px / 700 | 40px / 700 | ✅ |
| 正文 | 16px / 24px | 16px / 24px | ✅ |
| 顶部留白（标题上方） | ≈96px + 页面图标 | ≈96px + 页面图标 | ✅ |
| 额外浮层装饰 | 无 | 右下 `已同步` 药丸 + 闪电 FAB | ❌ |

> 正文与标题在 N1 之后基本对齐，**问题集中在外围控件层**。

### 1.2 数据库视图

| 项 | Notion | Syno | 判定 |
| :--- | :--- | :--- | :---: |
| 视图切换 | **1 个下拉**（`▦ 表格 ⌄`，96×26） | **4 个 tab**（58×28 ×4 = 232px） | ❌ |
| 工具条控件 | **7 个图标按钮 22×22**（筛选/排序/公式/计算/搜索/全屏/⋯） | **5 个文字按钮 56×26**（筛选/排序/分组/搜索/属性，12.5px 字） | ❌ |
| 表格行高 | **恒定 36px** | CSS 声明 35px，**实测 35 / 55 / 36 / 50 四种** | ❌ |
| 表头行高 | 36px | 35px | ⚠️ |
| 全页库宽度 | 铺满内容区 | **固定 742px**（视口 2048 时右侧留白 1300px） | ❌ |
| 容器语义 | 无边框，与页面同底 | **1px 描边卡片**（内联库） | ❌ |
| 列宽 | 默认 140px，可拖 | 硬编码 | ⚠️ |
| 计算行 | hover 才出 | 常驻 `计算 ▾` 行 | ⚠️ |
| 标签 pill | 12px / pad 2×6 / r4，10 色 | pad 各视图自定，存在多套 | ⚠️ |
| 看板列 | 无底色，列头 `▶ 组名 计数` | **整列染色**（蓝/绿底），列头带圆点药丸 + 计数药丸 | ⚠️ |

### 1.3 设置 / 协作面

| 项 | 问题 |
| :--- | :--- |
| 设置弹层 | 弹层 1120px 宽，`计费与套餐` 内容仅 540px 且左对齐，**右侧空 353px**；`审计导出` 在弹层之上再开右侧抽屉，形成 **底页 → modal → drawer 三层叠加** |
| 主按钮 | 同一"主操作"存在三种颜色：teal `#0F7A6C`（ShareModal:249、PortabilityModal:226，**大小写还分叉**）、蓝 `--accent`（Billing「专业版」、数据库「新建」）、中性（插件/组织面板） |
| 权限矩阵 | 每个单元格重复渲染 `所有者 / 自笔记` 两行文本，15 主体 × N 资源的表格成为噪声墙；首列不 sticky |
| 审计仪表 | 原生 `<input type="date">`（`年/月/日 --:--`）+ 原生 `<select>`，与全局自绘下拉不同语言 |
| 计费仪表 | 三张用量卡进度条三种颜色（蓝/红/灰）、进度条高度不一；套餐卡信息 `席位上限: 5 Agent 上限: 10 每日写入上限: 2000 月费: ¥29` 挤在一行 |
| 评论抽屉 | 顶部 `评论 1` + 三段 tab（未解决/已解决/全部）+ 卡片内 `解决 | 删除` 下划线文字链 + 底部蓝色主按钮，控件密度高于正文 |

---

## 2. 缺陷台账（按优先级）

> 每条都给了可验证的定位，供实现 agent 直接跳转。

### P0 — 阻断一致性，必须先做

| ID | 问题 | 证据 |
| :--- | :--- | :--- |
| **P0-1** | 主按钮三色并存；teal 主色被硬编码绕过 token | `share/ShareModal.module.css:249-250`（`#0F7A6C`）、`portability/PortabilityModal.module.css:226-227`（`#0f7a6c`）、`styles/tokens.css:25`（`--agent: #0F7A6C`） |
| **P0-2** | 零字号 token，半像素字号 69 处 | `grep -c "font-size" tokens.css` = 0；裸值 12px×259、13px×174、11px×151；12.5/11.5/13.5/10.5 共 69 处 |
| **P0-3** | 间距未栅格化，45% 裸值落在 4/8 栅格外 | 6px×140、10px×80、5px×39、7px×27、3px×30、9px×5、11px、14px、18px |
| **P0-4** | 原语缺失导致的重复实现 | 115 个按钮类名 / 49 个文件；`closeBtn` 37 套、`primaryBtn` 28 套、`iconBtn` 14 套；17 套 backdrop；18 套 EmptyState；`packages/ui` 仅被 `pages/ComponentShowcase.tsx:2-3` 引用 |
| **P0-5** | tokens 双源与静默失效 | 暗色在 `@media (prefers-color-scheme: dark)`（tokens.css:117-185）与 `[data-theme="dark"]`（:187-241）**逐字复制两份**，`--block-selected` 只在暗色存在；3 个未定义变量：`Shell.module.css:606 var(--ink-1)`、`LoginPage.module.css:115 var(--font-sans)`、`RecordFullPage.module.css:13 var(--dur-base)` |

### P1 — 观感直接受影响

| ID | 问题 | 证据 |
| :--- | :--- | :--- |
| **P1-1** | 表格行高不统一 | `TableView.module.css:49/129/147/187` 写 35px；DOM 实测 35/55/36/50（带标签/关联的行被内容撑高） |
| **P1-2** | 全页数据库限宽 | 视口 2048 时 `<table>` 宽度 742px |
| **P1-3** | 工具条信息密度反了（文字标签 vs 图标） | Syno 5×56×26 文字按钮；Notion 7×22×22 图标 |
| **P1-4** | 视图切换占 4 个 tab | `TableView/看板/日历/列表` 各 58×28 |
| **P1-5** | 内联库套描边卡片 | 与 Notion "无边框" 相反，形成卡片套卡片 |
| **P1-6** | 顶栏控件 9 个 | 面包屑 + 编辑时间 + 链接 + 分享 + 权限 + 评论 + 星标 + 更多 + `已验证` 徽标 |
| **P1-7** | 设置弹层内容不撑满 | 计费面板内容 540px / 弹层 1120px |
| **P1-8** | 三层浮层叠加 | 设置 modal 内再开审计 drawer |

### P2 — 打磨项

| ID | 问题 |
| :--- | :--- |
| **P2-1** | 权限矩阵单元格重复文本、首列不 sticky |
| **P2-2** | 焦点视觉三种：全局 `--agent` 环、`FilterPanel:248` `--focus` 蓝环、`PropertyCells:171` inset box-shadow；另有 49 处 `outline: none` |
| **P2-3** | 仅 17/64 个 module 处理 `prefers-reduced-motion` |
| **P2-4** | 侧栏双徽标（`3` / `16` 两种样式）、`已同步` 药丸、闪电 FAB 等非体系装饰 |
| **P2-5** | 表单控件语言不一：原生 date/select 与自绘菜单并存 |
| **P2-6** | 中英混排标点：`席位上限: 5` 半角冒号与全角中文并列 |

> **环境噪声（不是缺陷）**：本地 `localhost:5175` 的 Vite 进程自 11-16 起未热更新，会渲染出**衬线正文**（`--font-body` 取到旧值）。硬刷新即恢复无衬线。**所有验收必须先 `navigate_page(ignoreCache: true)`**，否则会误判排版回归。

---

## 3. 设计基准（D0 产出，全里程碑共同遵守）

### 3.1 字号阶梯（新增 token，禁止裸值）

```css
--text-2xs: 11px;   /* 徽标、计数、极小元信息 */
--text-xs:  12px;   /* 表格属性名、次要标签 */
--text-sm:  13px;   /* 工具条、菜单项、卡片副文本 */
--text-md:  14px;   /* UI 正文（默认） */
--text-lg:  16px;   /* 文档正文、输入框大号 */
--text-xl:  20px;   /* H3、区块标题 */
--text-2xl: 24px;   /* H2 */
--text-3xl: 30px;   /* H1 */
--text-4xl: 40px;   /* 页面标题 */
```

**禁止半像素字号**（12.5 / 11.5 / 13.5 / 10.5 一律归并到上表）。同一屏最多使用 4 档字号。编辑器与评论并排显示时，编辑区和评论区分别最多使用 4 档。

### 3.2 间距阶梯（4px 栅格）

保留现有 `--space-2xs(2) / xs(4) / sm(8) / md(12) / lg(16) / xl(24) / 2xl(32) / 3xl(48)`，**新增**：

```css
--space-6: 6px;   /* 仅用于图标与文字的间隙、紧凑按钮内边距 */
```

规则：
- `6px` 只允许出现在 `gap` 与图标内边距，**不允许**出现在容器 padding / 卡片间距；
- 废除 10 / 14 / 18px（→ 8 / 12 / 16），废除 3 / 5 / 7 / 9 / 11px（→ 4 / 8）；
- 卡片内边距统一 `12px`，卡片间距统一 `8px`，区块间距统一 `24px`，页面左右留白统一 `clamp(32px, 5vw, 96px)`。

### 3.3 尺寸与控件高度

```css
--row-h: 36px;            /* 表格行、列表行（唯一值，不再 34/35 混用） */
--row-h-header: 36px;
--control-sm: 24px;       /* 紧凑图标按钮 */
--control-md: 28px;       /* 工具条按钮、普通按钮 */
--control-lg: 32px;       /* 表单主控件、弹层底部主按钮 */
--icon-sm: 14px;
--icon-md: 16px;
--icon-lg: 20px;
--radius-xs: 3px;
--radius-sm: 4px;
--radius-md: 6px;
--radius-lg: 8px;
```

### 3.4 颜色语义（收敛主色）

```css
--accent:        #2383e2;   /* 唯一主操作色：主按钮、选中视图、聚焦强调 */
--on-accent:     #ffffff;   /* 替换全仓 22 个文件里的 #fff/#ffffff */
--btn-primary-bg:   var(--accent);
--btn-primary-ink:  var(--on-accent);
```

规则：
1. **一个面板内只能有一个主色按钮**；
2. teal `--agent`（`#0F7A6C`）**只用于 Agent 身份标识**（头像环、@handle、Agent 痕迹高亮），不得再当主按钮色；
3. 全仓禁止新增 hex，存量 73 处逐步改为 token（`CodeBlockView` 的 33 处语法色保留，但要集中到 `--code-syntax-*`）。

### 3.5 层级与浮层规则

```css
--z-header: 10; --z-popover: 100; --z-modal: 300; --z-toast: 500;
```

1. 浮层**最多两级**：`modal` 或 `drawer`，**禁止 modal 上叠 drawer**（审计导出必须改为 modal 内 tab 或独立全屏页）；
2. 弹层主内容区必须 `width: 100%`，不得出现 540px 内容躺在 1120px 弹层里的情况；
3. 所有弹层共用 `ModalShell`（backdrop + 焦点陷阱 + Esc + 滚动锁），删除 17 套自写 backdrop；
4. 焦点环**唯一实现**：`outline: 2px solid var(--accent); outline-offset: 2px`，删除 49 处 `outline: none`（除非同时提供替代可见焦点）。

---

## 4. 里程碑

### D0 — 基线与度量（0.5 天，阻塞后续所有里程碑）

- **目标**：把"什么算不像 Notion"变成可断言的数字。
- **产出**：
  1. `scripts/lint-design-tokens.ts`：扫描 `apps/web/src/**/*.module.css`，报错项——
     - 出现 `#hex`（白名单：`tokens.css`、`CodeBlockView`）；
     - `font-size` 非 token 且不在 `{11,12,13,14,16,20,24,30,40}`；
     - `padding|gap|margin` 裸值落在 `{3,5,7,9,10,11,14,18}`；
     - 出现 `var(--ink-1)|var(--font-sans)|var(--dur-base)` 等未定义变量。
     输出 `PASS/FAIL` + 违规计数，接入 `pnpm verify:all`。
  2. `.tmp/design-parity/baseline/` 下存 8 张 1000×760 基线截图（文档页 / 全页表格 / 内联看板 / 设置-权限 / 设置-审计 / 设置-计费 / 评论抽屉 / 搜索面板），暗色为主、浅色各一张。
  3. 记录当前违规基线数字（作为 D1–D7 的下降曲线）。
- **验收**：`pnpm tsx scripts/lint-design-tokens.ts` 能跑通并输出当前 5 类违规的真实计数；两次运行结果一致。

---

### D1 — Token 收口与双主题单源

- **范围**：`apps/web/src/styles/tokens.css`、`global.css`、`scripts/lint-design-tokens.ts`
- **任务**：
  1. 按 §3.1–§3.5 补齐字号 / 尺寸 / 控件高 / 圆角 / 层级 / `--on-accent` 全部 token；
  2. 把暗色主题拆成 `tokens.dark.css`，由 `@media` 与 `[data-theme="dark"]` **共同 import 同一份声明**（用 `@import` 或构建期拼装），消灭两份逐字复制；补齐浅色缺失的 `--block-selected`；
  3. 新增 `--code-syntax-*` 一组，迁移 `CodeBlockView.module.css:200-240` 的 33 个 hex；
  4. 修正 3 个未定义变量（`--ink-1`→`--ink-2`、`--font-sans`→`--font-ui`、`--dur-base`→`--dur-mid`）；
     D0 实测共有 4 个变量、5 处引用。用户已确认 D1 在 `FileCell.module.css` 两处直接使用各自的回退值 `--surface-sunk` 和 `--ink-3`。
  5. 强制 `:root { color-scheme: light dark }`，保证原生 date/select 跟随主题（顺带修审计面板的原生控件穿帮）。
- **验收**：
  - `pnpm typecheck` 0 错误；lint 脚本中 "未定义变量" 计数 = 0；
  - Playwright 断言：`getComputedStyle(document.documentElement).getPropertyValue('--text-md') === '14px'`；
  - 暗 / 浅两主题下 `document.body` 背景与 `--paper` 一致，且截图无一处纯白块；
  - **硬刷新后**正文 `fontFamily` 含 `sans-serif`。

---

### D2 — 原语层接线（`packages/ui` → 主应用）

- **范围**：扩展 `packages/ui`。主应用通过工作区依赖 `@syno/ui` 引用。全局焦点与动效工具接入 `apps/web/src/styles/global.css`，统一在 `ComponentShowcase` 验收。
- **任务**：
  1. 在 `packages/ui` 定稿 11 个原语，全部消费 D1 token：
     `Button`（variant: primary / secondary / ghost / danger；size: sm / md / lg）、`IconButton`、`Menu`（含 `MenuItem`/`MenuSeparator`/`MenuLabel`）、`Popover`（含定位与 arrow）、`Tooltip`、`ModalShell`（backdrop + 焦点陷阱 + Esc + 滚动锁 + `aria-modal`）、`Drawer`、`Input`/`Textarea`、`Select`（统一自绘，替换原生）、`Tag`（`--tag-*` 十色 × sm/md）、`EmptyState`、`Toast`；
  2. 每个原语写 `stories` 或更新 `ComponentShowcase`，作为唯一视觉裁决点；
  3. 先替换**最脏的 5 处**验证机制：`share/ShareModal`（主按钮）、`plugins/PluginPanel`（primaryBtn/empty）、`orgs/OrgPanel`（primaryBtn）、`layout/TrashModal`（closeBtn）、`editor/LinkDialog`（backdrop）；
     用户已批准将 `TableView` 和 `ProposalInbox` 的按钮接入提前至 D2，由同一实现 agent 串行处理。两者联合覆盖 20 个可消除的全局唯一类名。
  4. 在 `packages/ui` 增加 `focusVisible` / `reducedMotion` 工具，组件内部统一处理。
- **验收**：
  - `grep -rho "^\.[A-Za-z0-9_-]*[Bb]tn[A-Za-z0-9_-]*" --include="*.module.css" | sort -u | wc -l` 从 115 降至 ≤ 95（D2 阶段目标）；
  - 5 处替换后，截图与替换前逐像素差异**只允许出现在按钮/弹层本体**；
  - 键盘 Tab 走查：焦点环在所有原语上可见且颜色一致；
  - lint：新增 backdrop 类 = 0。

---

### D3 — 框架层：顶栏、侧栏、状态条

已确认顶栏常驻分享、评论计数、收藏、更多四项，复制链接移入更多菜单。

- **范围**：`apps/web/src/layout/Shell.tsx`、`Shell.module.css`、`HomePane.*`
- **任务**：
  1. **顶栏控件 9 → 4**：保留 `分享`、`复制链接`、`☆ 收藏`、`⋯`（更多）；把 `上次编辑时间` 收进 `⋯` 菜单首行；`权限` 并入 `分享` 弹层的 tab；`评论 1` 保留为图标 + 计数（与 Notion 一致）；`已验证` 徽标改为只在 hover 时以 tooltip 出现；
  2. 面包屑只保留 `父级 / 当前页`，去掉图标噪声与多余分隔符；
  3. 侧栏：`首页 / 收件箱` 改为图标行（对齐 Notion 的 主页/对话/日历 行），`快速捕获` 收进 `＋` 菜单；`收件箱` 的双徽标统一为**一个** `--tag-red` 计数；`收藏夹` 与 `空间` 分组标题保持 12px muted，间距 24px；
  4. 去掉右下 `已同步` 药丸与闪电 FAB（或把它们收进 `⋯`；若产品上必须保留，改为 32px 内的极简状态点 + tooltip）；
  5. 撤销/同步类状态统一到顶栏右侧的一个状态点。
- **验收**：
  - Playwright：顶栏叶子控件数 ≤ 4；侧栏首屏行数 ≤ 6；
  - 1024 / 1280 / 1440 / 1920 四档宽度下顶栏不换行、不重叠（延续 N7 的窄屏修复）；
  - 深浅两主题截图对照 Notion 同宽度截图，控件纵向中线误差 ≤ 1px。

---

### D4 — 数据库视图族（观感差距最大）

- **范围**：`editor/collection/CollectionPane.*`、`TableView.*`、`KanbanView.*`、`ListView.*`、`CalendarView.*`、`PropertyCells.*`、`blocks/InlineDatabaseView.*`、`blocks/InlineDatabaseCard.*`
- **任务**：
  1. **视图切换**：4 个 tab → 1 个 `视图下拉`（`▦ 当前视图名 ⌄`，高 28，`--control-md`），下拉内并列 4 种视图 + `＋ 新建视图`；删除 4 tab 的选中下划线，改用下拉的 `aria-selected`；
  2. **工具条密度反转**：文字按钮改为 **图标按钮 24×24 + Tooltip**（筛选 / 排序 / 含条件的分组 / 搜索 / 属性 / 全屏 / ⋯），每个 `--control-sm`，`gap: 2px`；已生效的筛选/排序/分组以**蓝色小药丸**形式接在图标后（如 `分组: 状态 ×`），替代当前彩色文字块；
  3. **行高归一**：所有行 `height: var(--row-h)` = 36px，内容溢出走 `text-overflow`/`min-width: 0`，**禁止**用行高自适应内容（修 P1-1 的 55/50px 行）；
  4. **宽度**：全页数据库 `width: 100%`，仅内联库受文档栏宽约束；列宽默认 140，最小 80，可拖拽并持久化；
  5. **容器**：内联库去掉 1px 描边卡片，改为与页面同底 + 顶部一条 `--hairline-soft` 分隔；标题行改为 `数据库标题（14px 600）` + 右侧 hover 才出现的 `↗ 打开`；
  6. **计算行**：默认隐藏，hover 表格底部才出现 `＋ 计算`；
  7. **看板**：去掉整列染色，改为列头左侧 8px 色点 + 计数 muted；卡片 `padding: 12px`、`radius: var(--radius-md)`、hover 显示 `⋯`，卡片描边改为 `box-shadow: var(--shadow-card)`（删掉 `KanbanView.module.css:198-233` 的局部 `--card-ring`）；
  8. **内联 vs 全页一致性**：`InlineDatabaseView` 与 `CollectionPane` 必须共用同一个 `DatabaseToolbar` 组件，禁止第四套表格外观。
- **验收**：
  - Playwright 断言：所有 `tr[data-row]` 高度 === 36；工具条按钮 `getBoundingClientRect().width === 24`；
  - 视口 2048 下全页 `<table>` 宽度 ≥ 0.95 × 内容区；
  - 1000px 窄屏下工具条**不换行**（当前用户截图里的"筛\n选"竖排文字必须彻底消失）；
  - 暗/浅/窄屏 6 张截图与 Notion 同结构页逐区块对照。

---

### D5 — 设置族七面板统一

2026-11-21 确认以右栏可用宽度验收。1000px 视口下，968px 弹层扣除 220px 导航和边框后，右栏约 746–748px。

- **范围**：`settings/WorkspaceSettingsModal.*`、`agents/AgentPage.*`、`permissions/PermissionsMatrix.*`、`webhooks/WebhookPanel.*`、`billing/BillingPanel.*`、`orgs/OrgPanel.*`、`plugins/PluginPanel.*`、`portability/PortabilityModal.*`、`share/ShareModal.*`
- **任务**：
  1. **外壳统一**：统一为 `ModalShell` + 左导航 220px + 右内容 `width: 100%`（修 P1-7）；左导航项 28px 高、选中态为 `--hover` 圆角块；内容区最大宽 880px 左对齐；关闭按钮移到弹层右上角；
  2. **删除三层叠加**：`审计导出` 改为设置内 tab，禁止再开 drawer（修 P1-8）；
  3. **权限矩阵降噪**：单元格只显示**权限等级图标**（无权限时留空），悬停显示 `所有者 / 自笔记`；首列 `position: sticky; left: 0`；表头主体列宽 120px 固定、溢出省略；图例上移到工具条一行；
  4. **计费**：用量卡统一 3 列等宽、进度条统一 `--control-sm` 高度与同色（超限才变 `--danger`）；套餐卡信息改为两行两列 grid；套餐切换用 `Button variant=secondary` + 选中 `--accent` 描边，不再用蓝色文字块；
  5. **审计**：`Select` 换自绘组件，日期区间换 `DatePickerPopover`（复用数据库的日期弹层），字段全部 32px 高、标签 12px muted；
  6. **Webhook / 插件 / SSO**：列表统一 `--row-h`，按钮降为 secondary/ghost，空状态换 `EmptyState` 原语。
- **验收**：
  - 七个面板的内容区均满足 `scrollWidth === clientWidth`。桌面布局下左导航宽 220px，内容左对齐，宽度等于 `min(右栏可用宽度, 880px)`。
  - 每个面板主按钮数 ≤ 1，且背景色 === `var(--accent)`；
  - 权限矩阵 1000px 宽度下首列固定、无单元格换行溢出；
  - 深浅两主题截图 × 7 张归档。

---

### D6 — 协作面：评论、历史、分享、收件箱

- **范围**：`layout/CommentsDrawer.*`、`layout/RevisionHistoryDrawer.*`、`share/ShareModal.*`、`proposals/ProposalInbox.*`、`proposals/ProposalDiff.*`、`editor/search/SearchPalette.*`
- **任务**：
  1. **评论抽屉**（当前最拥挤）：
     - 顶部标题行 40px：`评论` + 计数徽标 + 关闭按钮，三者用 `gap: 8px`；
     - 三段 tab 改为 **下划线 tab**（28px 高，12px 字），删除块状背景；
     - 评论卡：`padding: 12px`、卡片间距 8px、作者行 28px（头像 20px + 名称 13px 500 + 时间 12px muted）、正文 14/21；
     - 卡片内操作 `解决 / 删除` 改为 13px muted 文字链，hover 才高亮，取消常驻下划线；
     - 底部回复框 + 发送按钮 28px 高，主按钮仅保留一个（发评论）；`⌘/Ctrl + Enter` 提示 11px muted 右对齐；
  2. **历史版本**：列表行 `--row-h`，选中项 `--hover`，右侧预览用统一 `pre` 样式，时间用相对时间（`3 小时前`）；
  3. **分享弹窗**：成员行 36px，权限下拉换 `Select`，`复制链接` 用 `Input` + 右侧 `ghost` 按钮；主按钮改 `--accent`（删除 `#0F7A6C`）；
  4. **收件箱/提案**：卡片统一 `--shadow-card`，状态徽标改用 `Tag`，删除自定义状态 pill；
  5. **搜索面板**：结果行 32px，高亮色用 `--selection`，快捷键提示统一 11px muted 右侧。
- **验收**：
  - 评论抽屉在 1000×760 下无需横向滚动，全部内容可读；
  - 抽屉内可见控件数 ≤ 12（当前明显超标）；
  - 分享弹窗主按钮 computed background === `#2383e2`（`--accent`）。

---

### D7 — 全量一致性验收

- **范围**：全仓
- **任务**：
  1. 跑 `scripts/lint-design-tokens.ts`，目标：hex（除白名单）= 0、半像素字号 = 0、栅格外间距 ≤ 20 处、未定义变量 = 0；
  2. 写 `scripts/verify-design-parity.ts`（Playwright）：
     - 遍历 12 个主要面 × 深/浅两主题 × 1280/1000 两宽度；
     - 断言：每面 `console.error === 0`、`pageerror === 0`、`5xx === 0`；
     - 断言：所有 `button` 高度 ∈ {24,28,32}；所有可见 `font-size` ∈ 阶梯；无元素 `overflow-x` 产生横向滚动条；
     - 断言：每面主按钮数 ≤ 1 且颜色一致；
  3. 生成对照报告 `.tmp/design-parity/D7-report.md`：每面 "Notion 截图 / Syno 截图 / 差异说明" 三列；
  4. 更新 `docs/03-design.md` 为唯一设计真源，删除 `design-system/syno/MASTER.md` 里过期的 `--font-body: "Source Serif 4"` 等旧声明（它与 tokens.css 冲突，已造成过一次误判）。
- **验收**：上述脚本全绿 + 人工按 §5 清单走查签字。

---

## 5. 逐面走查清单（每个面板收口时逐条打勾）

- [ ] 只有一个主色按钮，且为 `--accent`
- [ ] 没有裸 hex、没有半像素字号、没有 10/14/18px 间距
- [ ] 控件高度 ∈ {24,28,32}，行高 == 36
- [ ] 弹层用 `ModalShell`/`Drawer`，无自写 backdrop，无三层叠加
- [ ] 焦点环可见且为 `--accent`，Tab 顺序合理
- [ ] 空状态用 `EmptyState` 原语
- [ ] 深/浅主题均无穿帮（纯白块、低对比文字）
- [ ] 1000px 窄屏无横向滚动、无文字竖排换行
- [ ] 文案全中文，中英混排标点统一（`席位上限：5`，全角冒号）
- [ ] hover / active / disabled 三态齐备且过渡 100ms

---

## 6. 多 Agent 执行约束

1. **文件所有权（禁止并发编辑同一文件）**

   | 里程碑 | 独占文件 |
   | :--- | :--- |
   | D1 | `styles/tokens.css`、`scripts/lint-design-tokens.ts` |
   | D2 | `packages/ui/**`、`components/primitives/**` |
   | D3 | `layout/Shell.tsx`、`Shell.module.css`、`HomePane.*` |
   | D4 | `editor/collection/**`、`editor/blocks/InlineDatabase*` |
   | D5 | `settings/**`、`permissions/**`、`billing/**`、`webhooks/**`、`orgs/**`、`plugins/**`、`portability/**` |
   | D6 | `layout/CommentsDrawer.*`、`layout/RevisionHistoryDrawer.*`、`share/**`、`proposals/**`、`editor/search/**` |

   并行规则：D2 完成后，D3 / D4 / D5 / D6 文件集互不重叠，可 4 路并行；但 **D2 必须先合入**，否则各面板会再次各写一套按钮。

2. **浏览器 MCP 串行**：同一时刻只允许一个 agent 操作 Chrome DevTools MCP；截图前先 `select_page(bringToFront)`，并**必须 `navigate_page(ignoreCache: true)` 硬刷新**（否则会撞上 §2 结尾说的本地 Vite 陈旧样式）。

3. **每里程碑原子提交**：`feat(Dn): ...`，不含 `.tmp/`；提交前跑 `pnpm typecheck` + lint 脚本 + 该里程碑的 Playwright。

4. **验收数据保留**：浏览器实测创建的页面、数据库、评论不清理，供人工复核。

5. **不许顺手改功能**：D1–D7 只动视觉、布局与交互反馈，不改数据模型、接口与权限语义；如发现功能性 Bug，记入缺陷台账交给后续里程碑，不在本路线内修。

---

## 7. 进度看板（每完成一个里程碑同步更新）

| 里程碑 | 名称 | 状态 | Commit | 验收脚本 | 备注 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **D0** | 基线与度量（lint 脚本 + 截图基线） | `[x]` | `5b3c365` | `.tmp/design-parity/verify-d0.ts` | 64 个模块，违规 406 条（hex 39、字号 150、内外边距 181、gap 31、未定义变量引用 5）。八场景双主题共 16 张截图。 |
| **D1** | Token 收口与双主题单源 | `[x]` | `5537c48` | `.tmp/design-parity/verify-d1.ts` | 浅色画布及面板采用暖白 `#fdfcfb`。未定义变量引用归零，总违规 401。 |
| **D2** | 原语层接线（`@syno/ui` → 主应用） | `[x]` | `261471f` | `.tmp/design-parity/verify-d2.ts` | 按钮类 95，存量违规 383，五处双主题共十组边界外像素差异均为零。 |
| **D3** | 框架层：顶栏 / 侧栏 / 状态条 | `[x]` | `8340353` | `.tmp/design-parity/verify-d3.ts` | 双主题五档视口，四个动作中心均距顶 22px。 |
| **D4** | 数据库视图族（密度与工具条） | `[x]` | `ff7ee8a` | `.tmp/design-parity/verify-d4.ts` | 表格和看板双主题参考已归档。1000px 下七个工具同排，记录行高 36px。 |
| **D5** | 设置族七面板统一 | `[x]` | `2c61152` | `.tmp/design-parity/verify-d5.ts` | 三档视口共 42 组通过，14 张双主题截图已归档。权限详情在窄右栏内单独展示。 |
| **D6** | 协作面：评论 / 历史 / 分享 / 收件箱 | `[x]` | `4f0a2b4` | `.tmp/design-parity/verify-d6.ts` | 六面视觉记录已归档。双主题下评论可见控件 12 个，无横向溢出，包含待审批提案和键盘操作复测。 |
| **D7** | 全量一致性验收与文档收口 | `[x]` | `feat(D7)` | `scripts/verify-design-parity.ts` | 令牌违规从 250 条降至 0 条。48/48 组通过。窄屏抽屉焦点已修复，受委派的独立验收人完成 8 组专项复验并按 §5 签字。 |

> 状态图例：`[ ]` 待开始 / `[~]` 进行中 / `[x]` 已验收
