# Syno vs. Notion UI / 交互体验深度 Review 与重构路线图（U1–U6）

> **生成日期**：2026-11-22  
> **审查方式**：Chrome DevTools MCP 实时对照本地 Syno（`http://localhost:5175`，亮/暗双主题）与真实 Notion（`app.notion.com`），结合源码与样式系统做根因定位；Notion 无直接对照的企业治理/审批/权限场景，依据 `ui-ux-pro-max` 设计智能规范给出目标方案。  
> **参考实测截图**：保留在 `.tmp/review/`（含 Notion 对照图 `02-notion-share.png`、`04-notion-page-menu.png`、`05-notion-history.png`、`06-notion-updates.png`、`07-notion-search.png`、`11*-notion-settings-*.png`、`12-notion-database.png`、`26-notion-export.png` 及 Syno 现状图）。  
> **核心目标**：以「**Notion 一致体验优先，非 Notion 独有能力严格遵循 `ui-ux-pro-max` 与统一 Design Token**」为准则，系统修复 UI 割裂、交互拥挤与万级文档不可扩展问题。

---

## 一、现状基线与系统级根因诊断

### 1.1 已达标基线（改造中不得回退）
- 基础几何尺寸已与 Notion 对齐：侧栏默认宽 `270px`、顶栏高 `44px`、页面标题 `40px / 700 / 48px`、正文 `16px / 24px` 居中 `720px` 栏宽。
- 文本选中 `BubbleToolbar`、`/` 斜杠菜单、`HomePane` 概览排版及 `MiniToc` 方向正确。
- 包体积基线必须持续守住：`firstScreenJs ≤ 110 KB`、`firstScreenCss ≤ 14 KB`、`openDocJs ≤ 330 KB`。

### 1.2 五大系统级设计缺陷（S1–S5）与 D0–D7 机械断言后遗症

实测追溯发现，D0–D7 期间部分自动化脚本存在**脱离真实人因体验的机械断言**（如 `scripts/verify-design-parity.ts:32-33` 禁止任何容器出现 `overflow-x` 滚动、`scripts/design-parity-review.ts:52` 用文字描边绕过 `axe-core` 蓝底白字对比度、`scripts/verify-design-controls.ts:93` 对所有可聚焦控件一刀切要求画蓝框），间接催生了以下 5 个全站污染的系统级问题：

| 编号 | 系统级缺陷 | 现象与影响面 | 源码定位 | 目标修复策略 |
| :--- | :--- | :--- | :--- | :--- |
| **S1** | 主按钮 2px 暗蓝文字描边（WordArt 效应） | 所有中文主按钮（「保存快照」「新建」「批准」「生成公开分享链接」「开始导入」「下载全库导出包」）边缘发糊、锯齿严重 | `apps/web/src/styles/tokens.css:42`<br>`packages/ui/src/Button.css:20`<br>`apps/web/src/portability/PortabilityModal.module.css:217`<br>`apps/web/src/editor/collection/TemplateManagerModal.module.css:24` | 彻底删除 `--btn-primary-stroke` 及全部 `-webkit-text-stroke`；将 `--btn-primary-bg` 调整为自然满足白字 WCAG AA ≥ 4.5:1 的蓝色（如 `#196fd2` / `#1a73d9`，对比度 ≥ 4.7:1） |
| **S2** | `:focus-visible` 误画到文本编辑区与无边框输入框 | Chromium 中 `contenteditable`/`<textarea>`/`<input>` 鼠标点击也会命中 `:focus-visible`，导致正文区、标题、搜索框、弹窗默认 Tab 全被强蓝框包裹 | `apps/web/src/editor/EditorPane.module.css:231-234`<br>`apps/web/src/editor/TitleEditor.module.css:42-45`<br>`apps/web/src/editor/search/SearchPalette.module.css:283-286` | 移除正文编辑器、页面标题、无边框搜索框的蓝框；更新 `verify-design-controls.ts` / `verify-document-drawer-focus.ts` 豁免 `contenteditable` 与无边框文档输入区 |
| **S3** | `ColumnGroups` 列分页反模式替代横向滚动 | 数据库表格与权限矩阵均强行用 `上一组列 1/N 下一组列` 隐藏列，破坏电子表格与宽表直觉 | `apps/web/src/components/ColumnGroups.tsx:33`<br>`apps/web/src/editor/collection/TableView.tsx:713`<br>`apps/web/src/permissions/PermissionsMatrix.tsx:643` | 移除表格与权限页对 `ColumnGroups` 的依赖；将 `scripts/verify-design-parity.ts:32-33` 调整为「禁止页面主视口横向溢出，允许显式声明 `data-scroll-x="true"` 的表格容器横向滚动」 |
| **S4** | 组件设计语言碎片化（三色 Tab / 误用 Agent 绿 / 遮罩不统一 / Emoji 图标） | 审计/评论/分享抽屉激活下划线分别用 `--agent`、`--accent`、`--ink`；`授予权限` 误用 `--agent` 绿；回收站/移动弹窗带 `blur(4px)` 而其余弹窗无模糊；命令面板使用 `🌙⚙️🗑️🏠` Emoji；Linux/Windows 仍硬编码 `⌘K`/`⌥N` | `apps/web/src/permissions/NodePermissionsModal.module.css:239`<br>`apps/web/src/layout/AuditPanel.module.css:62`<br>`apps/web/src/layout/CommentsDrawer.module.css:78`<br>`apps/web/src/share/ShareModal.module.css:117`<br>`apps/web/src/layout/TrashModal.module.css:10`<br>`apps/web/src/layout/MoveNodeModal.module.css:10`<br>`apps/web/src/layout/Shell.tsx:1367-1421` | 抽屉/弹窗统一头部高度 `44px`、统一 Tab 激活色（`--ink` 或 `--accent` 全站择一贯穿）、`--agent` 严格仅用于 Agent 痕迹与身份标识、统一无模糊纯暗色遮罩、命令面板与移动弹窗 Emoji 全部替换为统一 `16px` 单色线性 SVG、引入 OS 快捷键工具自动输出 `Ctrl` / `⌘` |
| **S5** | 暗色模式局部对比度缺陷 | `tokens.dark.css` 缺失 `--code-ink` 覆写，暗色下行内代码沿用 `#cf5148`（对比度 ~3.5:1 < 4.5:1）；收件箱红色未读徽标在暗色下可读性偏低 | `apps/web/src/styles/tokens.dark.css` | 补齐暗色 `--code-ink`（如 `#ff7b72` 或 `#ff8a80`，确保 ≥ 5.0:1），并校准暗色未读徽标字色与底色 |

---

## 二、15 项具体问题清单（#1–#15）

### #1 编辑区丑陋蓝框 + 封面页图标错位
- **现状**：点击正文后 `.ProseMirror` 四周出现 `720px × 全高` 粗蓝框紧贴文字；点击标题同样出蓝框；带封面页面（如「格式演示 — 标题与段落」）图标被缩至 `32px` 并包上白底毛玻璃圆角盒漂浮在封面内部（`margin-top: -40px`）。
- **定位**：`EditorPane.module.css:231-234`、`TitleEditor.module.css:42-45`、`PageIdentityHeader.module.css:133-166`。
- **目标**：移除正文与标题的 `:focus-visible` 外框；封面页图标升级为 Notion 风格 `72px–78px` 无底框大图标（`margin-top: -39px` 自然骑跨封面底边），无封面页保持清晰 `48px` 无底盒图标。

### #2 审计侧边栏入口藏得太深、字号过小、协议名外泄 + M1 占位死 Tab
- **现状**：入口藏在 `⋯` 菜单第 16 项；Tab/摘要/时间全为 `11px`、头像却是 `32px` 2px 粗边框圆；缺少面板头部与关闭按钮；直接暴露 `node.updateProps` 和 `修改正文 · +0 ~1 -0`；「反链」「评论」两个 Tab 仍是 M1 硬编码空态。
- **定位**：`AuditPanel.tsx:35-57,124-127`、`AuditPanel.module.css:43-146`。
- **目标（对标 Notion `06-notion-updates.png`）**：
  - 顶栏右侧（`分享` 左侧）直出可点击的 `上次编辑 X 前` 入口，一键打开右侧动态/审计抽屉；抽屉补齐 `44px` 头部与 `>>` 收起按钮。
  - 字号校准为 `13px` 正文 / `12px` 元信息，头像精简为 `20px–24px` 轻样式；移除两个空壳 M1 Tab（仅保留真实有效的「更新 / 审计」视角，或在「反链」接入真实 `BacklinksPanel` 数据）。
  - 补全 `OP_LABEL`（含 `node.updateProps` 等所有 op）并用可读自然语言摘要替代 `+0 ~1 -0`，每条支持点击跳转对应版本快照。

### #3 空文档输入/换行/IME 时「开始写点什么」提示残留且遮挡光标
- **现状**：空页点击聚焦时下方 `top: 30px` 仍挂着 44px `[+]` 大卡片；按 `Enter` 换行后 `paragraphCount: 2` 但 `editor.isEmpty` 仍为 `true`，光标直接压在提示文字上；中文 IME 拼写未提交期间不触发 `update`，提示全程不消失。
- **定位**：`EditorPane.tsx:1110-1121,1314-1328`、`EditorPane.module.css:81-147`。
- **目标（对标 Notion）**：删除绝对定位覆盖式 `.emptyGuide` 卡片，改用 TipTap/ProseMirror 行内 `Placeholder` 装饰，仅在当前光标所在空段落行内淡显（`输入「/」插入块，或「[[」引用页面…`）；监听 `compositionstart` / `input` 及文档块数 `> 1` 时立刻隐藏。

### #4 页面历史 UI 割裂（320px 抽屉横分两栏导致排版崩塌）
- **现状**：`RevisionHistoryDrawer.module.css:387-393` 的 `@container (min-width: 300px)` 在 `320px` 抽屉中触发左右双栏，左栏 ~140px（时间/蓝胶囊/正文片段重叠截断）、右栏 ~160px（一句中文折成 4 行），顶部 `保存快照` 带 2px 暗蓝描边字。
- **定位**：`RevisionHistoryDrawer.tsx`、`RevisionHistoryDrawer.module.css:116-196,387-393`。
- **目标（对标 Notion `05-notion-history.png`）**：改造为 **全屏覆盖版本历史视图**：左侧 `260px` 时间轴栏（页面名、分组筛选、手动保存快照入口、清爽时间+作者列表项，不硬塞两行摘要），右侧全宽 `720px` 居中真实文档画布 + 变更块浅蓝高亮 + 顶部 `恢复此版本`（纯色无描边）与 `×` 关闭按钮。

### #5 工作区设置「权限与授权」万级文档不可扩展且拥挤混乱
- **现状**：拉平展示整个工作区全量节点树 × 主体矩阵，主体列通过 `上一组列 1/8 下一组列` 每次只露 2 列；单元格仅显示无说明图标（`👑`/`✓`）；搜索框占位文字被截断；左侧矩阵与右侧检查器展示的主体/文档脱节；继承链暴露原始 `principal:01M7H2XSW5J8KJW8YNFBK7VHKB`。万篇笔记下彻底不可用。
- **定位**：`PermissionsMatrix.tsx:214,643`、`PermissionsMatrix.module.css`。
- **目标（对标 Notion `11d-notion-settings-people.png` + `ui-ux-pro-max` `progressive-disclosure` / `large-dataset`）**：
  - 废除全局全量文档树二维矩阵，重构为三块清晰视图：
    1. **工作区与空间默认角色**：只展示「工作区级」和「各空间级」成员/Agent 默认权限（支持按主体搜索、直接行内下拉改角色、添加授权）。
    2. **显式权限例外清单**：只列出配置了显式覆盖（非纯继承）的页面/目录与块级例外（支持按空间 / 主体 / 角色 / 即将过期过滤 + 分页或虚拟滚动，万级文档依然毫秒级加载与清晰管理）。
    3. **权限诊断器（快速查某人/某文档）**：选择任意主体 + 远程模糊搜索单篇文档，立即展示生效角色、可执行动作清单与完整继承链（全部展示人类可读名称，彻底消除 `principal:01M7...` 原始 ID）。

### #6 导入 / 导出 UI 与 Notion 风格不一致
- **现状**：工作区「导入 Vault / Notion」多层嵌套卡片与裸标题混排、巨型亮蓝虚线框 + 暗蓝描边禁用按钮；「全库导出」塞入 750px 宽下拉框与整段 ASCII 目录树；单页「导出 Markdown」在已溢出的 `⋯` 菜单中原地展开手风琴把底部操作挤出视口。
- **定位**：`PortabilityModal.tsx`、`PortabilityModal.module.css:118-235`、`Shell.tsx:2022-2051`。
- **目标（对标 Notion `11b-notion-settings-import.png` & `26-notion-export.png`）**：
  - **单页导出**：点击 `⋯` → `导出` 弹出独立居中紧凑弹窗（`~380px` 宽），左标签右控件键值行（导出格式、包含子页面、高级选项中折叠块 ID 注释），右下 `取消` + 纯色 `导出`。
  - **工作区导入**：单列清爽页头 + 一个克制的浅灰虚线拖拽区（hover 变蓝）+ 下方 2~3 列来源卡片网格（Obsidian Vault / Notion ZIP / Markdown 文件夹），去除套娃卡片与段落说明。
  - **全库导出**：键值行精简布局，将 `.zip` 目录结构说明折叠到「查看导出包结构」披露区。

### #7 分享 UI 拥挤混乱、心智倒置、双层 Tab 嵌套、16 条重复继承行
- **现状**：点击「分享」全屏暗化并滑出 `600px` 大抽屉，默认进入带 SSR/OpenGraph 工程文案的公开分享创建表单；一级 4 Tab + 二级 2 Tab 嵌套；继承列表展示 16 条冗余记录且同一人（`Cheng`、`M3 提案验收` 等）重复出现多次；中英括号混排 `可编辑 (editor)`；3 个原生复选框横挤一行；「授予权限」主按钮错用 `--agent` 青绿色。
- **定位**：`ShareModal.tsx:431`、`ShareModal.module.css:13-29`、`NodePermissionsModal.tsx`、`NodePermissionsModal.module.css:234-246`。
- **目标（对标 Notion `02-notion-share.png`）**：
  - 改为**锚定在「分享」按钮下方的轻量 Popover（`~440px` 宽，点击外部/Esc 即关，无全屏压迫感）**。
  - 精简为 **2 个一级 Tab**：
    - **`共享`（默认）**：顶部单行「搜索成员或 Agent + 角色下拉 + 邀请」；下方去重展示最终生效成员列表（每人合并为一行，纯中文角色名「所有者 / 可编辑 / 可评论 / 可审批 / 只读」；上级继承默认折叠为「来自空间「笔记」的 N 位成员 ▾」按需展开）；底部「通用访问权限」+「⚙️ 高级（含块级权限例外入口）」+「🔗 复制链接」。
    - **`发布`**：一键切换「发布到网络（当前页面 / 整个空间）」，密码保护、有效期、包含子页面、允许访客评论、允许搜索引擎收录改用清晰垂直 Switch 行，删除 SSR/OpenGraph 开发术语；主按钮统一规范蓝且无描边。

### #8 ⌘K 搜索面板输入框蓝框贴字、结果行拥挤、Emoji 图标混用
- **现状**：输入框 0 垂直内边距叠加 `-2px` 内缩蓝框紧贴文字；每行固定 `32px` 单行硬塞标题+时间+空间名+摘要；选中高亮用刺眼蓝底蓝竖条；快捷命令用 `🌙⚙️🗑️🏠` Emoji；缺少右侧预览窗格与多维筛选。
- **定位**：`SearchPalette.tsx`、`SearchPalette.module.css:22-48,120-204,283-286`、`Shell.tsx:1367-1421`。
- **目标（对标 Notion `07-notion-search.png`）**：
  - 顶部改为 `48px–52px` 宽敞无框搜索栏（绝不画蓝色 `outline`）；柔和浅灰选中态（`var(--hover)`）；每行呈现 `图标 + 标题 — 上级路径`（右对齐相对时间，全文命中时下方补单行摘要）；快捷命令改用统一 `16px` 单色线性 SVG；增加筛选条（全部 / 仅标题 / 快捷命令 / 空间）与宽屏右侧可切换预览窗格 + 底部快捷键提示条（按 OS 渲染 `Ctrl` / `⌘`）。

### #9 页面右上角 `⋯` 溢出菜单严重膨胀（19 项 + 滚动条隐藏删除）
- **现状**：19 项扁平堆叠导致内部滚动条，「移动到…」「移至回收站」藏在折叠线下；内嵌 `有效期（天）[ 90 ]` 数字输入框；`复制链接` 居中不对齐；缺少操作搜索与快捷键提示。
- **定位**：`Shell.tsx:1940-2135`。
- **目标（对标 Notion `04-notion-page-menu.png`）**：顶部加 `搜索操作…` 过滤框；全部菜单项左对齐并右显快捷键；收纳二级子菜单（`外观和布局 >`、`知识治理 >`）；移除内嵌数字输入框与内联导出手风琴；底部展示最后编辑者/时间/字数；确保主菜单 ≤ 12 行且**零滚动条**，「移至回收站」默认首屏可见。

### #10 数据库表格视图：列分页反模式 + 表头/新建居中 + 分体按钮断裂
- **现状**：`上一组列 1/2 下一组列` 隐藏列且强截断字段；所有列表头和底部 `+ 新建` 因继承 `.btn { justify-content: center }` 居中；视图切换藏在单下拉内；右上角 `新建` 与 `▾` 断裂未成一体且文字带描边。
- **定位**：`TableView.tsx:713`、`TableView.module.css:124-137`、`Button.css:5`、`CollectionPane.tsx`。
- **目标（对标 Notion `12-notion-database.png`）**：移除 `ColumnGroups` 改为**冻结首列 + 平滑横向滚动**；`.thBtn` 与 `+ 新建` 强制 `justify-content: flex-start`；恢复横向视图标签栏（`表格 | 看板 | 列表 | 画廊 | +`）；修复一体化分体蓝按钮 `[ 新建 | ▾ ]`；补齐精致 1px 单元格网格线与人员列头像。

### #11 左侧边栏可扩展性与信息架构缺陷
- **现状**：数据库记录（`type === "record"`）直接作为子页面展开进左侧目录树；百篇以上文档全量平铺无上限/虚拟化；底栏占两行且左下角裸露「主题」「退出登录」小图标；缺少顶部工作区/账号下拉菜单。
- **定位**：`Shell.tsx:2616-2625`、`Shell.module.css`。
- **目标（对标 Notion `02-notion-share.png`）**：侧栏目录树默认过滤不展示数据库记录（点击数据库进入集合视图管理记录）；空间文档超过 15~20 篇支持默认折叠 + `查看全部` 或虚拟滚动；左上角增加工作区/账号菜单收纳「主题切换、个人偏好、工作区设置、退出登录」；底栏收拢为干净单行（`回收站` / `工作区设置`）。

### #12 工作区设置导航缺项、无图标、无搜索、子面板细节粗糙
- **现状**：缺失「偏好设置 / 工作区通用 / 人类成员」Tab，打开默认进「Agent 管理」且带残余蓝框；侧栏 10 项全无图标、无搜索框；计费页用 24px 粗红砖块进度条；审计导出表单撑满 750px 且日期占位符用正文黑色；Agent 页暴露过多 OAuth/PKCE 底层术语与演示按钮。
- **定位**：`WorkspaceSettingsModal.tsx:43-67`、`BillingPanel.*`、`PortabilityModal.*`、`AgentPage.*`。
- **目标（对标 Notion `11-notion-settings.png` + `ui-ux-pro-max`）**：补齐「偏好设置（外观/语言/快捷键）」「工作区通用」「成员管理」入口，为全部设置项配统一 `16px` 单色线性图标与顶部「搜索设置」输入框；优化计费细进度条（6–8px 圆角）与套餐对比卡片；审计导出改 2 列紧凑表单并将占位符改 `--ink-3`；收敛 Agent 页底层协议文案至可折叠「技术详情」。

### #13 收件箱（ProposalInbox）关闭按钮错位 + 左触发右弹出动线割裂
- **现状**：头部 `收件箱 [16] 待办工作流中心 ×` 中 `×` 贴着副标题停在左半边；点击最左侧边栏「收件箱」却从最右侧弹出全屏遮罩抽屉；提案列表窄导致标题末字孤立折行；缺少直达原文档入口；`批准`/`拒绝` 权重不协调。
- **定位**：`ProposalInbox.module.css:16-58`、`ProposalInbox.tsx`。
- **目标（`ui-ux-pro-max` 空间连续性 + Notion 收件箱模式）**：立即修复 `×` 右对齐；调整收件箱为紧贴侧栏右侧滑出（或主画布双栏视图，不再全屏黑遮罩跨屏跳跃）；扩宽列表列避免末字折行，详情页补「打开原文档 ↗」，统一「批准（纯色蓝）」与「拒绝（次级危险描边）」按钮平衡。

### #14 回收站（TrashModal）遮罩风格不一且缺少危险态区分
- **现状**：带 `backdrop-filter: blur(4px)` 与全站不统一；「还原」与「彻底删除」按钮外观无差异。
- **定位**：`TrashModal.module.css:10`、`TrashModal.tsx`。
- **目标（`ui-ux-pro-max` `destructive-emphasis` / `effects-match-style`）**：移除模糊遮罩保持全站统一；「彻底删除」使用语义危险态（红字 + 浅红 hover）并增加二次确认提示；显示被删页面的原目录路径，支持按需筛选与批量/清空操作。

### #15 页面画布与顶栏微细节
- **现状**：`添加图标`/`添加封面` 写死 `opacity: 1` 常驻占空；顶栏左侧漂浮一个 6px 无文案绿色小圆点；非 macOS 系统仍显示 `⌘K`/`⌥N`；停留在「首页」时顶栏右侧仍显示无意义的 `分享` 与 `⋯`。
- **定位**：`PageIdentityHeader.module.css:173`、`Shell.module.css:55-84`、`Shell.tsx`、`HomePane.tsx`。
- **目标**：`添加图标`/`添加封面` 改为 Notion 悬停标题区淡入（`opacity: 0 → 1`，聚焦或键盘 Tab 亦可达）；将绿色小圆点收进顶栏「上次编辑 / 同步状态」可读文案或仅在断线/保存中提示；跨平台快捷键按 `navigator.platform` 自动切换 `⌘` / `Ctrl`；首页隐藏文档专属的 `分享`/`⋯` 按钮。

---

## 三、Goal Mode 里程碑拆解与进度看板（U1–U6）

> **执行原则**：U1 为前置阻塞（统一 Token 与清除全局反模式）；U2 与 U3 互相独立，可派发子 Agent **并行实施**；U4 与 U5 依赖 U1 落地后依次或分域并行；U6 做全量双主题/多视口回归与终审。

| 里程碑 | 覆盖问题 | 核心交付 | 依赖 | 状态 | Commit |
| :--- | :--- | :--- | :--- | :---: | :---: |
| **U1 — 系统级止血与编辑器打磨** | S1, S2, S4, S5, #1, #3, #13(头部×), #14, #15 | 清除主按钮文字描边并校准主色对比度；消除编辑器/标题蓝框；替换空文档卡片为行内 Placeholder（兼容换行/IME）；修复封面图标 78px 骑边与悬停栏；修补暗色 `--code-ink` 与徽标；统一 Tab 色/遮罩/SVG 图标/OS 快捷键；修收件箱 `×` 错位、回收站危险态、首页顶栏冗余按钮；合理化 D 系列误伤断言脚本 | 无 | `[x]` | `bc9d63e` |
| **U2 — 页面级浮层重构（历史 / 审计 / ⋯菜单 / 单页导出）** | #4, #2, #9, #6(单页) | 全屏版本历史视图；顶栏「上次编辑」直达升级版审计抽屉（去 M1 死 Tab、补全 `OP_LABEL`、人话摘要、统一字号）；精简零滚动 `⋯` 菜单（含搜索与子菜单）；独立单页导出弹窗 | U1 | `[x]` | `bfff30d` |
| **U3 — 分享与 ⌘K 搜索对齐 Notion** | #7, #8 | 锚定式双 Tab 分享 Popover（默认「共享」+「发布」，去重折叠继承权限，剔除工程文案）；`⌘K` 搜索无框大输入头 + 浅灰选态 + SVG 图标 + 筛选器 + 宽屏右侧预览与底栏提示 | U1 | `[x]` | `4c65558` |
| **U4 — 数据库表格与左侧边栏扩展性升级** | S3, #10, #11 | 表格移除 `ColumnGroups` 改为冻结首列 + 横向滚动、修复表头与 `+ 新建` 左对齐、横向视图 Tab、一体化分体「新建」按钮、网格线与人员头像；侧栏隐藏 `record` 子项、大列表折叠/虚拟化、主题/退出收入顶部工作区账号菜单、单行底栏 | U1 | `[x]` | `03c3fee` |
| **U5 — 万级文档权限重构、工作区设置与导入导出/收件箱** | #5, #12, #6(工作区), #13(动线) | 权限页废除全量矩阵改三段式（工作区与空间默认角色 + 显式例外分页表 + 主体×文档即时诊断器，清理原始 ID）；工作区设置补齐偏好/通用/成员、导航图标与搜索、精简计费/审计表单、收敛 Agent 术语；导入页改为单拖拽区 + 多源卡片网格；收件箱改为左锚定/主区双栏并加「打开原文档 ↗」 | U1, U4 | `[x]` | `de7702e` |
| **U6 — 全量双主题回归、Notion 同屏终审与决断汇总** | 全量验收 | Gate A（typecheck / build / lint / 单测 / 包体积红线）+ Gate B（桌面 1440×900 & 窄屏双主题 Chrome DevTools 硬刷新实测，对比 `.tmp/review/` 与实时 Notion）+ 产出 `.tmp/ux-remediation/FINAL-REPORT.md` 与最终决断表 | U2–U5 | `[x]` | `0c90056` |

### 统一里程碑门禁（每个 U* 完成前必须全绿）
1. **Gate A（静态与构建）**：`pnpm typecheck`、`pnpm lint:design`（不得引入 `undefined-var` 或新的裸 hex/非法间距违规）、受影响单测与 `pnpm --filter @syno/web build` 全通过；包体积预算红线 `firstScreenJs ≤ 110 KB`、`firstScreenCss ≤ 14 KB`、`openDocJs ≤ 330 KB` 严禁回退。
2. **Gate B（真机浏览器验收）**：启动或复用 `http://localhost:5175`，**必须硬刷新清缓存**（遵守 `dev-server-stale-css`），使用 Chrome DevTools MCP 实测亮/暗双主题、真实点击与键盘交互（重点检验中文 IME、窄屏/宽屏、悬停与焦点的真实视觉表现），截图留档至 `.tmp/ux-remediation/uX/`，**不清理测试验收数据**（遵守 `keep-verification-data`）。
3. **Gate C（双层持久化更新）**：每完成一个 U* 立刻创建结构化 git commit（格式 `feat(UX): ...`），回写本文件第三节看板状态与 Commit SHA，更新 `.tmp/ux-remediation/STATE.md` 断点状态，并同步更新项目持久记忆 `ux-remediation-progress.md`。

---

## 三点五、D0–D7 机械断言脚本同步改造清单（严防旧脚本反噬新修复）

改造 U1–U5 时，以下自动化脚本与本次真实 UX 目标存在直接冲突，**必须在对应里程碑内同步修正脚本与 `docs/03-design.md`，切勿为了迎合旧断言把反模式写回去**：

| 脚本与位置 | 旧断言行为 | 引发的 UX 副作用 | 同步修正方案 | 归属里程碑 |
| :--- | :--- | :--- | :--- | :---: |
| `scripts/verify-design-parity.ts:45` & `88-97` | 强校验主按钮底色 === `--accent`，并用 `sampleGlyphs`（G18 像素采样）为 `-webkit-text-stroke` 兜底 | 催生 S1 主按钮 WordArt 描边字 | 将 `--btn-primary-bg`（或 `--accent` 主按钮态）调深至原生满足白字 WCAG AA ≥ 4.5:1，校验改为对照 `--btn-primary-bg`；`axe-core` 原生通过后移除描边豁免 | **U1** |
| `scripts/verify-design-parity.ts:31,44` | 禁止任何元素字号落在 `[11..40]` 外，且禁止任何 `button` 高度不在 `[24,28,32]` | 迫使封面大图标 `.pageIconBtn` 被压缩到 `32px` 悬浮小盒；限制导入卡片等非工具条交互块 | 为文档身份大图标、卡片式选择器等非工具条控件引入显式语义标记（如 `data-control-kind="canvas-icon"` / `data-control-kind="card"`）予以高度与图标字号豁免，普通工具条/表单按钮仍严守 `{24,28,32}` | **U1** |
| `scripts/verify-design-controls.ts:10,70-95` | 对 `[contenteditable="true"]`、`<textarea>`、无边框搜索 `<input>` 同样强制验证外围焦点环 | 催生 S2 正文/标题/搜索框鼠标点击现丑陋蓝框 | 保留对按钮/Tab/表单控件的 `:focus-visible` 焦点环验收；对正文画布（`.ProseMirror`）、页面标题与无边框搜索栏豁免蓝色外框（以输入光标与键盘可达性为准） | **U1** |
| `scripts/verify-design-parity.ts:32-33` | 对所有 `overflow-x: auto/scroll/overlay` 容器一刀切报错 `overflow` | 催生 S3 `ColumnGroups` 列分页反模式 | 保持对 `document.scrollingElement`（整页视口）横向溢出零容忍；允许显式声明 `data-scroll-x="true"` 的表格滚动容器横向滚动，并校验滚动可达最后一列 | **U4** |
| `scripts/design-parity-review.ts:58-100` | `navigateColumns` 硬编码点击 `上一组列`/`下一组列` 按钮验收 `table` 与 `permissions` | 锁死数据库表格与权限矩阵必须保留分页按钮 | `table` 场景改为验收冻结首列 + 横向滚动到最末列且表头菜单可操作；`permissions` 场景改为验收新的三段式可扩展权限视图与诊断器 | **U4 / U5** |
| `scripts/lint-design-tokens.ts` | 扫描 `apps/web/src/**/*.module.css` 的裸 hex、废除间距 `{3,5,7,9,10,11,14,18}` 与 `undefined-var` | 良性护栏（继续保留） | 全程严守：所有新增/修改 CSS 严格复用 `tokens.css` 变量，保证 `undefined-var === 0` 且不新增任何违规 | **U1–U6** |

---

## 四、长任务上下文管理、子 Agent 编排与断点记忆协议

为防止长周期开发发生上下文溢出或压缩失忆，Goal Mode 协调者（主会话）必须严格遵循以下编排架构：

### 4.1 角色分工（主会话轻量化，重读取/实现/验收委派子 Agent）
- **主会话（Orchestrator）**：只负责读取 `STATE.md` 与路线图、拆分任务、派发子 Agent、汇总验证结果、执行 git commit、维护 `STATE.md` 与持久记忆。**不在主会话里大面积读源码或做全仓 grep**（严格遵守 `context-management-protocol`）。
- **探索子 Agent（`Explore`）**：在每个里程碑动工前，快速定位目标文件的精确行号、关联测试、CSS Module 依赖与接口契约，返回 ≤ 30 行的结构化简报。
- **领域实现子 Agent（`general-purpose`）**：按互斥文件域派发实施。其中 **U2（历史/审计/⋯菜单/单页导出）** 与 **U3（分享 Popover / ⌘K 搜索）** 修改文件几乎零交集，U1 合入后可**并行派发**（若涉及 `Shell.tsx` 同一文件的接线点，由主会话或顺序收口合并，避免写冲突）。
- **独立 QA 验收子 Agent（`general-purpose`）**：每个里程碑构建完成后，可由独立子 Agent（或主会话按需加载 Chrome DevTools MCP）执行硬刷新截图、亮/暗主题实测与交互验证，防止实现者自我盲区。

### 4.2 双层持久化状态（防压缩断点续传）
1. **运行态断点文件**：`.tmp/ux-remediation/STATE.md`（不入 git，每次里程碑开始/完成更新），固定记录：
   - 当前阶段、已完成 U* 与 Commit SHA；
   - 当前包体积数据（`firstScreenJs` / `firstScreenCss` / `openDocJs`）；
   - 本阶段新增或调整的保留测试数据 URL；
   - 累计记录的「待用户最终决断清单」草稿条目；
   - 下一跳最小动作（确保即便发生上下文压缩，重读该文件即可 10 秒恢复）。
2. **跨会话持久记忆**：`/home/chenghongxu/.claude/projects/-home-chenghongxu-Workspace-syno/memory/ux-remediation-progress.md`（并登记于 `MEMORY.md`），每完成一个里程碑追加一行摘要，与本文件第三节看板保持一致。

---

## 五、自主决策准则与「待用户最终决断清单」

开发过程中遵循「**非阻断自主推进、争议点留档末置汇总**」原则，**全程尽量不向用户提问（严禁中途调用 `AskUserQuestion` 打断）**：
1. **第一优先级（直接执行，无需询问）**：Notion 已有明确形态的交互与视觉细节（如全屏版本历史、锚定双 Tab 分享 Popover、行内 Placeholder、冻结首列横向滚动表格、单页导出弹窗、`⋯` 菜单折叠结构），直接 1:1 对齐 Notion。
2. **第二优先级（直接执行，无需询问）**：Notion 无直接对照的 Syno 独有能力（如 Agent 信任阶梯、提案收件箱、万级文档权限例外表与诊断器、知识验证/过期治理），按 `ui-ux-pro-max` 规范与 Syno `tokens.css` 自主落定最优默认方案。
3. **第三优先级（先按默认方案落地，记录到下表，U6 终审完成后一次性呈现供用户拍板）**：涉及产品策略、入口取舍或两种均合理的 UX 形态时，采用表中「推荐默认方案」直接实现并在验收后一次性交由用户逐项确认/微调：

### 预置与动态追加的待决断清单（U6 结束时统一汇总）

| 编号 | 关联里程碑 | 决断议题 | 推荐默认方案（先落地） | 备选方案 | 切换改动成本 |
| :--- | :---: | :--- | :--- | :--- | :---: |
| **D-U1** | U1 | 全站 Tab 激活下划线统一主色 | 统一使用 `--ink`（与 Notion 极简黑白基调一致，避免和主按钮蓝/Agent 绿打架） | 统一使用 `--accent`（品牌蓝更醒目） | 极低（1 个语义 Token） |
| **D-U2** | U1 / U2 | 审计面板原 M1 占位 Tab（「反链」「评论」）处理方式 | 移除空壳占位「评论」（顶栏已有独立完整评论抽屉），将「反链」接入真实 `BacklinksPanel` 数据或收纳为单页「页面动态」面板 | 完全保留 3 Tab 但全部接入真实数据 | 低 |
| **D-U3** | U3 | 分享 Popover 内的「块级权限例外」入口形态 | 放在「共享」Tab 底部「⚙️ 高级权限（块级例外）」二级视图/抽屉，保持默认弹窗如 Notion 般清爽 | 直接作为分享 Popover 第三个一级 Tab 展示 | 低 |
| **D-U4** | U4 | 左侧边栏是否完全隐藏数据库 `record` 子节点 | 侧栏树默认隐藏 `record` 子节点（与 Notion 一致，点开数据库在集合视图内浏览与打开记录） | 在数据库节点悬停提供「在侧栏展开记录」可选开关 | 低 |
| **D-U5** | U5 | 收件箱（ProposalInbox）的空间承载形态 | 从左侧边栏紧贴右缘滑出（保留当前文档上下文，动线连贯，无全屏黑遮罩） | 作为与「首页」并列的主画布独立全宽工作台视图 | 中 |
| **D-U6** | U5 | 工作区设置新增「成员管理」「偏好设置」「工作区通用」数据范围 | 前端完整补齐 UI 与现有后端接口接线（主题/字体/快捷键等偏好持久化至本地或用户配置；无独立后端接口的字段清晰标示并平滑扩展） | 同步扩展后端 DB/API 持久化全部工作区通用配置 | 中 |
| *（执行中如有新发现的歧义决策，继续按 `D-U7`、`D-U8`… 顺序追加于此，禁止中途打断用户）* | — | — | — | — | — |
