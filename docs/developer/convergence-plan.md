# 同知 Syno 架构收敛与全量缺陷修复实施计划（Convergence Plan）

> **目标**：以 [领域概念模型与信息架构契约](./concept-and-ia.md) 和 [设计系统规范](./design-system.md) 为准绳，通过 **3 个可独立验证交付的阶段**，从根源重构前端路由/状态/原语底座并补齐后端空间模型缺口，同时 **100% 清零** [盲测缺陷台账](./blind-test-audit-2026-12-15.md) 中的全部 36 项问题（`BT-001` ~ `BT-036`）。
>
> **工程约束**：
> - 严守首屏体积预算（首屏 JS `<= 110 KB`、CSS `<= 14 KB`、打开文档 `<= 330 KB` gzip）；
> - 严守数据库 Expand-and-Contract 迁移规范（不修改任何历史迁移文件 `0001`–`0036`）；
> - 每个阶段结束必须全部通过 `pnpm typecheck`、`pnpm lint:design --strict`、`pnpm migrate:lint`、`pnpm --filter @syno/web build`、`pnpm test` 及对应服务端集成测试。

---

## Phase 1：前端底座重构与 `@syno/ui` 原语加固（立骨架）

**阶段目标**：在不破坏现有业务功能的前提下，先立起 Router、QueryStore、PresenceStore、OverlayStack 与生产级 `@syno/ui` 原语，并把 1,676 行的 `Shell.tsx` 拆解瘦身。

### Task 1.1 — 极简 Typed History Router 与语义壳层（关闭 `BT-001`, `BT-002`, `BT-022`）
- **新增**：`apps/web/src/router/router.ts`（约 1.5KB gzip，基于 `History API` + `useSyncExternalStore`）与 `apps/web/src/router/AppLink.tsx`（渲染原生 `<a href>`，正确放行 `Ctrl/Cmd/Shift/Alt/中键` 与 `target="_blank"`）。
- **规范路由**：`/home`、`/inbox/:category?`、`/agents`、`/agents/:agentId/:tab?`、`/graph`、`/spaces/:spaceId`、`/spaces/:spaceId/pages/:nodeId`、`/spaces/:spaceId/settings`、`/settings/:section?`、`/p/:nodeId`；保留 `/?n=<id>` 与 `/?showcase` 向下兼容。
- **语义地标**：将 `Shell` 壳层拆分为 `<aside>`（导航 Rail）与 `<main>`（路由工作区），并把原 `Shell.tsx` 中 `inboxOpen / agentsOpen / settingsState / graphState / activeNode / activeSpaceId` 全部收归 URL 路由驱动。

### Task 1.2 — 统一 `QueryStore` 与单一 `PresenceStore`（关闭 `BT-021` 前端部分）
- **升级** `apps/web/src/lib/api.ts` + 新增 `apps/web/src/state/queryStore.ts`：
  - 将 `principal.whoami` 改为同 `authEpoch` 会话级单例缓存（彻底消除冷启动 3 次 + 切页 3 次重复请求）；
  - 为 `node.list`、`agent.list`、`agent.listTasks`、`inbox.summary` 补齐在途并发去重与短 TTL，并通过 `useOpQuery` 统一订阅写后失效事件；
- **升级** `apps/web/src/layout/shell/useShellPresence.ts` → `apps/web/src/state/presenceStore.ts`：
  - 全局单一订阅实例，合并 Yjs awareness 与节流 HTTP 轮询；定时/切页不再用 `force = true` 击穿缓存，消灭 2 秒内 8 次 `/api/presence`。
- **拆解状态**：新增 `apps/web/src/state/workspaceStore.ts`，把 57 个 `ShellRailProps` 压减至 `< 15` 个核心回调与只读投影。

### Task 1.3 — `@syno/ui` 原语补全、OverlayStack 与高优直修（关闭 `BT-003`, `BT-008`, `BT-020`, `BT-023`, `BT-024`, `BT-025` 部分, `BT-026` 部分）
- **全局 OverlayStack**：在 `packages/ui/src/overlayStack.ts` 实现弹层栈；改造 `packages/ui/src/Modal.tsx`（单次 `Esc` 仅关闭栈顶弹层，尊重焦点栈）。
- **补全原语**：
  - 修复 `packages/ui/src/Primitives.tsx` 中 `Menu / MenuItem`（左对齐、图标槽、右侧快捷键槽、危险项变体，移除继承居中 Button 样式）及带 Portal 定位的 `DropdownMenu`；
  - 新增 `DialogFooter`（固定次左主右、靠右对齐）、`RadioGroup`、`Checkbox`、`Badge`、`Tabs`、`SpaceFilterControl`；
- **快捷键统一外显**：封装 `ShortcutHint` 原语读取 `commands.ts` 自定义快捷键配置，在菜单、按钮 Tooltip 与 `Ctrl+K` 统一露出。
- **高优直修 `BT-003`**：修复 [PagePropertiesBar.tsx](file:///home/chenghongxu/Workspace/syno/apps/web/src/editor/PagePropertiesBar.tsx#L377-L380)，将空态判断改为 `entries.length === 0 && tags.length === 0 && !adding`，确保已有标签常驻可见并消除标题下 100px 空白断层。

**Phase 1 验收门禁**：`pnpm typecheck && pnpm lint:design --strict && pnpm --filter @syno/web build && pnpm test` 全绿；浏览器验证刷新 `/inbox`、`/agents`、`/settings/preferences` 不回跳首页，中键/Ctrl+Click 侧栏可开新标签页，冷启动 `whoami` 仅 1 次、打开文档 `/api/presence` `<= 1` 次。

---

## Phase 2：后端缺口补齐与核心信息架构（IA）重构（换格局）

**阶段目标**：补齐空间完整生命周期与批量查询接口，全面落地新版术语词典、单栏多空间侧边栏、右侧统一 Inspector、独立全页知识图谱与精简系统设置树。

### Task 2.1 — 全局术语词典与概念对齐（关闭 `BT-004` 术语部分, `BT-005`, `BT-006`, `BT-007` 术语部分）
- 新增共享术语映射模块 `apps/web/src/lib/domain-labels.ts`（统一输出）：
  - 全站彻底替换「工作空间」→ 明确区分「工作区」与「空间」（含后端 [spaces.ts](file:///home/chenghongxu/Workspace/syno/packages/operations/src/ops/spaces.ts) 报错文案同步）；
  - 双轴命名落地：Agent 信任阶梯统一为 `T0 观察者 / T1 建议者 / T2 协作者 / T3 自主代理`；操作风险统一为 `低风险 / 常规 / 中风险 / 高风险`（审计导出下拉框改为 `0–3`）；
  - 主体状态统一为 `已启用 / 已暂停` + 独立 `在线 / 离线` 圆点；
  - 快速捕获目标页统一命名为 **`速记本`**（兼容既有 `synoCaptureInbox` 属性页自动展示为速记本，并在快速捕获弹窗提供直达入口）；
  - 全站动词统一为 **`派发任务`**。

### Task 2.2 — 后端契约与数据库增量补齐（关闭 `BT-011` 后端, `BT-021` 批量查询）
- **新增迁移** `packages/db/migrations/0037_space_lifecycle_and_identity.sql`（严格 Expand-and-Contract，全可空或带默认值）：
  - `spaces` 表新增 `icon text`、`archived_at timestamptz`、`deleted_at timestamptz`；
- **扩展 `packages/operations/src/ops/spaces.ts`**：
  - 扩展 `space.update` 支持 `name`、`icon`、`sortKey`、`defaultTags`、`defaultSensitivity`；
  - 新增 `space.archive` / `space.restore` / `space.delete`（带权限校验、最后空间保护与审计记录）；
  - 新增 `workspace.update`（支持工作区 `name` 修改，供工作区概览页编辑）；
- **扩展 `packages/operations/src/ops/nodes.ts`**：
  - 新增 `node.getBatch`（按权限投影一次拉取多个节点元数据与祖先链），消除打开文档时 7 次串行 `node.get`；
- **扩展 `packages/operations/src/ops/inbox.ts` / `tasks.ts`**：
  - 为收件箱异常会话提供「一键重试（转为派发任务 / 复查）」能力，并补充服务端集成测试（`pnpm test:server`）。

### Task 2.3 — 新版侧边栏与多空间体验重构（关闭 `BT-010`, `BT-011` 前端, `BT-012`, `BT-013`, `BT-014`, `BT-015`, `BT-016`, `BT-018` 入口部分）
- 修复 [Shell.module.css](file:///home/chenghongxu/Workspace/syno/apps/web/src/layout/Shell.module.css#L33) `.rail` 缺失 `position: relative` 导致拖拽手柄飞出视口的 Bug，并持久化调宽宽度；
- 顶部改为「工作区身份（`同知`）+ 搜索 + 快速捕获（含快捷键提示）+ 折叠」；
- 主导航：`<AppLink>` 链接 `首页`、`收件箱`、`知识图谱`、`Agents`；
- 收藏夹改为**工作区全局**，附微小空间徽标，切空间不消失，且修复侧栏双处同时高亮；
- **单栏可折叠多空间列表**：直接列出全部空间（>8 个时底部折叠「更多空间」），每个空间支持悬停筛选 / 新建（含「从模板新建」）/ 空间设置齿轮（直达 `/spaces/:spaceId/settings`）；
- 树形目录：根级与子级统一支持行内加载全部页面、统一左对齐与柔和缩进引导线、为所有树节点补齐 `title` 截断提示与**右键上下文菜单**（复用 `@syno/ui` `<DropdownMenu>`）、支持跨空间拖拽移动页面；
- 底部常驻：`回收站` + `设置` + `个人账号菜单`；
- 修复折叠态 `48px` Rail：收件箱角标精准右上偏移不遮挡图标、与展开态功能对等（保留空间切页与设置/账号入口）。

### Task 2.4 — 首页全局作用域对齐 + 文档右侧统一 Inspector 抽屉（关闭 `BT-004` 首页部分, `BT-017`）
- 首页（`/home`）全面统一为**工作区全局**：「继续编辑」卡片附空间徽标并提供统一空间筛选 Pill，移除首页与当前空间的隐式耦合；
- 新增 `apps/web/src/layout/DocumentInspector.tsx`：统一收口 **`大纲 | 反链 | 评论 | 动态 | 历史`** 5 个清晰 Tab，彻底移除“点修改时间戳看反链”的反直觉入口，并精简文档 `...` 菜单（去除重复按钮、将 `锁定页面` 迁至「知识治理与权限」）。

### Task 2.5 — 独立全页知识图谱重构（关闭 `BT-009`）
- 将 `GraphViewModal` 升格为路由级全页组件 `apps/web/src/features/graph/GraphPage.tsx`（`/graph`）；
- 改进力导向布局：默认隐藏孤立节点（提供开关，开启时将孤立节点分列排布在独立网格/外环，不再贴矩形四边挤成文字墙）；增加碰撞半径、按缩放级别渐显标签、高区分度图例色（文档 vs 已验证）、空间筛选与焦点页 1–2 跳邻域模式；修正页面计数口径。

### Task 2.6 — 系统设置树与空间设置页重构（关闭 `BT-018` 模板部分, `BT-019`）
- 将 `WorkspaceSettingsModal` 重构为路由驱动的 `/settings/:section` 页面，按 `concept-and-ia.md §4.4` 四分组落盘：
  - **砍除**重复的 `Agent 管理`、工作区通用里的重复急停与重复导入导出卡片；
  - 补全 `个人资料与安全`、`工作区概览`（可改工作区名）、`空间管理`、`成员管理`（增邀请/角色/停用）；
  - 将 `事件订阅` 迁入「开发者与运维」，合并 `数据导入与导出` 并为导入补齐**目标空间选择器**；
  - 空间「协作准则」内嵌到独立页 `/spaces/:spaceId/settings`，彻底消灭 Modal 叠 Modal；
  - `全局急停` 收敛为 `/agents` 顶栏唯一 `variant="danger"` 隔离按钮 + 触发后全站顶部冻结状态横幅。

---

## Phase 3：核心工作流精修与 36 项缺陷全量清零（臻细节）

### Task 3.1 — 宽屏布局与首页可读性精修（关闭 `BT-027`）
- 收件箱、数据库、Agents 改为流式宽屏布局（充分利用 1920/2048px 视口，不再挤压左侧列表）；
- 首页「待我处理」改为紧凑主副标题同行/上下成组，消除横向跨屏视距断裂，弱化 `0` 条项噪音；收件箱侧栏橙点加明确 Tooltip 说明。

### Task 3.2 — 收件箱体验一致性与闭环升级（关闭 `BT-007` 失败任务闭环, `BT-026` 横幅部分, `BT-028`, `BT-029`）
- 统一 5 个 Tab 的列表卡片规范：复选框一律在**左侧**、默认**不勾选**（取消过期知识默认全选），统一子筛选 Pill 样式与计数；
- 过期知识右侧增加正文摘要预览，支持真正核对后再确认；
- 异常执行 / 失败任务增加 **「一键重试 / 派发复查」**、对齐 `涉及页面` 按钮文字、将原始操作名折叠至技术详情、柔化告警横幅配色；
- 提案 Diff 增加前后文段落预览、词级增删高亮，以及多目标提案每组各自独立「打开原文档 ↗」链接。

### Task 3.3 — 编辑器与数据库画布精修（关闭 `BT-030`, `BT-031`, `BT-032`）
- 修复 CalloutView 图标与正文同一基线对齐；
- 修复 [EditorPane.module.css](file:///home/chenghongxu/Workspace/syno/apps/web/src/editor/EditorPane.module.css#L310-L318) 正文超链接色值与 hover 态，提高辨识度；
- 修复 Markdown 表格列对齐（`left / center / right`）与表格内行内 Markdown/公式块解析；
- 深色模式封面横幅增加柔和暗化遮罩；提高面包屑 `/` 对比度；修正顶部星标按钮多余焦点盒感；在文档顶栏展示「已验证 / 已过期」徽章；统一字体切换器文案（`无 / 衬 / 等`）；
- 数据库全视图统一空记录默认名为 `无标题`、新建按钮文案统一、看板卡片补齐轻量字段名标签、修复分组胶囊箭头贴边、避免新建即落库空草稿污染首页「继续编辑」。

### Task 3.4 — Agents、派发任务、快速捕获、搜索与细节收尾（关闭 `BT-025` 回收站预览, `BT-026` 原生 radio, `BT-033`, `BT-034`, `BT-035`, `BT-036`）
- Agent 详情页拆分为 4 个 URL 子 Tab（`概览 / 权限与信任 / 凭据 / 活动`），强化信任卡片选中态，将 `← 返回` 移至左上角面包屑，替换原生蓝色 radio，Agents 列表增加搜索/信任级筛选并去掉 13 个重复 `派发任务` 按钮；
- 派发任务弹窗改用可搜索 Agent 下拉框、展示实时在线态并在 0 在线时给出温和提示、根据上下文（首页 vs 文档）动态匹配推荐指令、移除底部 `Outbox` 底层术语；
- 快速捕获在「闪念」模式折叠隐藏来源链接/标题，增强分段控件激活对比度；
- 命令面板（`Ctrl+K`）统一搜索文案、去除预览窗首段重复、底部固定「打开页面 Enter」、优化中文词组权重与 `MyVault` 冗余路径展示；
- 回收站增加条目内容预览弹窗；偏好设置主题缩略图同步暗色模式、关键词搜索唯一命中时自动定位 Tab；页面动态抽屉合并同分钟连续属性变更；分享弹窗明确区分成员与 Agent 计数。

### Task 3.5 — Browser MCP 端到端全量回归验收
- 重新启动本地服务并通过 Browser MCP 逐项复测 `BT-001` ~ `BT-036`（亮/暗双主题、宽屏/窄屏、折叠/展开侧栏、刷新/前进后退、性能与 API 抓包），逐条勾选关闭 [blind-test-audit-2026-12-15.md](file:///home/chenghongxu/Workspace/syno/docs/developer/blind-test-audit-2026-12-15.md)。

---

## 全量缺陷 1:1 追溯矩阵（36 / 36）

| 编号 | 归属任务 | 编号 | 归属任务 | 编号 | 归属任务 |
|---|---|---|---|---|---|
| `BT-001` | Phase 1 · Task 1.1 | `BT-013` | Phase 2 · Task 2.3 | `BT-025` | Phase 1.3 + Phase 3.4 |
| `BT-002` | Phase 1 · Task 1.1 | `BT-014` | Phase 2 · Task 2.3 | `BT-026` | Phase 1.3 + Phase 3.2/3.4 |
| `BT-003` | Phase 1 · Task 1.3 | `BT-015` | Phase 2 · Task 2.3 | `BT-027` | Phase 3 · Task 3.1 |
| `BT-004` | Phase 2 · Task 2.1/2.4 | `BT-016` | Phase 2 · Task 2.3 | `BT-028` | Phase 3 · Task 3.2 |
| `BT-005` | Phase 2 · Task 2.1 | `BT-017` | Phase 2 · Task 2.4 | `BT-029` | Phase 3 · Task 3.2 |
| `BT-006` | Phase 2 · Task 2.1/2.3 | `BT-018` | Phase 2 · Task 2.3/2.6 | `BT-030` | Phase 3 · Task 3.3 |
| `BT-007` | Phase 2.1 + Phase 3.2 | `BT-019` | Phase 2 · Task 2.6 | `BT-031` | Phase 3 · Task 3.3 |
| `BT-008` | Phase 1 · Task 1.3 | `BT-020` | Phase 1.3 + Phase 2.3 | `BT-032` | Phase 3 · Task 3.3 |
| `BT-009` | Phase 2 · Task 2.5 | `BT-021` | Phase 1.2 + Phase 2.2 | `BT-033` | Phase 3 · Task 3.4 |
| `BT-010` | Phase 2 · Task 2.3 | `BT-022` | Phase 1 · Task 1.1 | `BT-034` | Phase 3 · Task 3.4 |
| `BT-011` | Phase 2 · Task 2.2/2.3 | `BT-023` | Phase 1.3 + Phase 2.3 | `BT-035` | Phase 3 · Task 3.4 |
| `BT-012` | Phase 2 · Task 2.3 | `BT-024` | Phase 1 · Task 1.3 | `BT-036` | Phase 3 · Task 3.4 |
