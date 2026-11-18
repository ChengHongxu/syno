# 实现计划进度 - Week 1-2

## ✅ Week 1 完成（2026-11-14）

### 1. 组件库基础架构
- ✅ 创建 `packages/ui` 目录结构
- ✅ 配置 package.json 和 tsconfig.json
- ✅ 设置 monorepo workspace 依赖链接

### 2. 设计 Token 集成
- ✅ 更新 `apps/web/src/styles/tokens.css` 完整版
- ✅ 添加完整的间距系统（--space-*）
- ✅ 添加完整的圆角系统（--radius-*）
- ✅ 修复深色模式支持（`:root:not([data-theme="light"])` + `:root[data-theme="dark"]`）
- ✅ 确保向后兼容（--font-prose、--radius）

### 3. 基础组件实现（5/5）

#### Button ✅
- 三种样式（default / primary / danger）
- 三种尺寸（sm / md / lg）
- 完整五态（default / hover / active / focus-visible / disabled）
- 支持 loading 状态和图标槽位
- 移动端 44px 最小触摸目标
- prefers-reduced-motion 支持

#### Input ✅
- 标签 + 必填标记
- 错误提示 + 辅助文字
- 左右图标槽位
- 三种尺寸
- 完整 ARIA 标签（aria-invalid、aria-describedby）
- iOS 防自动缩放（移动端 16px）

#### Select ✅
- 基于原生 select 的简化版本
- 标签 + 错误提示 + 辅助文字
- 禁用选项支持
- 完整 ARIA 支持
- 注释建议生产环境使用 Radix UI

#### Modal ✅
- Portal 渲染到 body
- 焦点陷阱（Escape 关闭）
- 四种尺寸（sm / md / lg / xl）
- 点击遮罩关闭（可配置）
- 防止 body 滚动
- 淡入 + 缩放动画

#### Toast ✅
- 四种类型（info / success / warning / error）
- 自动关闭（可配置持续时间）
- 堆叠显示（右下角）
- 命令式 API（`toast.success()` 等）
- ToastContainer 容器组件
- 滑入滑出动画

### 4. 文档与示例
- ✅ 创建 `packages/ui/README.md` 使用文档
- ✅ 创建组件展示页面 `ComponentShowcase.tsx`
- ✅ 集成到 App.tsx（`?showcase` 参数访问）

### 5. 验证
- ✅ TypeScript 类型检查通过
- ✅ pnpm install 成功链接依赖
- ✅ 开发服务器启动（http://localhost:5175/）

---

## ✅ Week 2 完成（2026-11-15）

### 编辑器 UI 优化

#### 1. Slash 菜单优化 ✅
**文件**: `apps/web/src/editor/slash/SlashMenuList.module.css`

**改动**:
- 最小宽度从 220px 增至 280px（更宽阔）
- 内边距使用设计 token（`--space-xs` / `--space-md`）
- 图标容器从 28px 增至 32px，圆角统一用 `--radius-sm`
- 选中态使用 `--agent-wash` 背景，标题变为 `--agent-ink` + 字重 600
- 选中态图标背景变为 `--agent` 纯色，文字白色
- 添加 `:active` 微缩放反馈（transform: scale(0.98)）
- 描述文字从 11px 增至 12px，行高 1.4
- 空状态文字居中，内边距增加
- 添加完整的响应式和 prefers-reduced-motion 支持

**效果**: 菜单更接近 Notion 风格，视觉层次更清晰，选中反馈更明显

#### 2. 块拖拽手柄优化 ✅
**文件**: `apps/web/src/editor/blocks/BlockHandle.module.css`

**改动**:
- 手柄圆角从 `--radius` 改为 `--radius-sm`（更精致）
- 添加完整过渡（background / color / opacity）
- 悬停态颜色从 `--ink-2` 提升到 `--ink`（更明显）
- 添加 `:active` 态（背景 `--hairline`）
- 拖拽态使用 `--agent-wash` 背景 + `--agent-ink` 文字
- 动画从简单淡入改为淡入+微缩放（scale 0.9→1）
- 插入线添加发光效果（box-shadow）
- 插入线圆点从 6px 增至 8px，更醒目

**块选中态优化**:
- 背景从 `--surface-sunk` 改为 `--agent-wash`（更突出）
- 左侧标记线从 2px 增至 3px，圆角 2px
- 标记线位置调整（left: -10px, top/bottom: 2px）

**操作条优化**:
- 内边距统一使用 `--space-xs`
- 圆角从 `--radius-lg` 改为 `--radius-md`（更紧凑）
- 添加独立的 barIn 动画（淡入+缩放）
- 翻转态（data-flip）使用独立动画 barInFlip
- 按钮最小尺寸 32×32px（更好的触摸目标）
- 按钮添加 `:active` 微缩放和 `:focus-visible` 焦点环
- 危险操作悬停背景改为半透明红色（rgba）
- 危险操作按下态背景加深（rgba 0.15）
- 计数文字字重 500，字号从 11px 增至 12px
- 分隔线高度从 14px 增至 16px

**效果**: 
- 拖拽手柄交互反馈更丰富
- 选中态更醒目（Agent 色系）
- 操作条视觉更统一，按钮触摸目标更大

#### 3. 编辑器正文区优化 ✅
**文件**: `apps/web/src/editor/EditorPane.module.css`

**Callout 块**:
- 内边距改用 token（`--space-md` / `--space-lg`）
- 圆角统一为 `--radius-md`
- 左侧边框从 2px 增至 3px
- 添加悬停态（背景提亮 + 微阴影）
- 添加 150ms 过渡

**代码块**:
- 圆角统一为 `--radius-md`
- 内边距改用 `--space-lg`
- 字号从 14px 调至 13px
- 行高从 1.5 增至 1.6（更透气）
- 添加微阴影 + 悬停态阴影加深

**行内代码**:
- 字号从 0.95em 调至 0.9em（更紧凑）
- 添加细边框（1px solid `--hairline`）
- 圆角统一为 `--radius-sm`
- 颜色使用 `--agent-ink`
- 字重 500

**块悬停效果**:
- 背景从硬编码 rgba 改为 `--surface-sunk`
- 圆角统一为 `--radius-sm`
- 过渡从 200ms 调至 150ms

**表格**:
- 单元格内边距改用 token（`--space-sm` / `--space-md`）
- 最小宽度从 60px 增至 80px
- 表头字重从 500 增至 600，字号 13px
- 表头添加字间距（0.01em）
- 单元格添加悬停态（背景 `--surface-sunk`）
- 添加 150ms 过渡

**图片**:
- 圆角统一为 `--radius-md`
- 添加微阴影（0 1px 3px rgba）
- 悬停态阴影加深 + 微上移（translateY -1px）
- 选中态边框从 2px 增至 3px，偏移 3px
- 选中态添加 Agent 色阴影
- 添加 150ms 过渡

**引用块**:
- 内边距改用 token（`--space-md` / `--space-lg`）
- 右侧添加圆角（0 `--radius-sm` `--radius-sm` 0）
- 添加 150ms 过渡

**待办事项**:
- 复选框边框从 1.5px 增至 2px
- 圆角统一为 `--radius-sm`
- 添加悬停态（边框变 Agent 色 + 背景 `--agent-wash`）
- 选中态添加微缩放（scale 1.05）
- 勾选标记位置微调（top: 1px, width: 4px, height: 9px）
- 添加 150ms 过渡

**效果**:
- 所有编辑器元素视觉统一（圆角、间距、过渡）
- 交互反馈更丰富（悬停、选中）
- 颜色语义化（Agent 色用于强调元素）

#### 4. 标题编辑器优化 ✅
**文件**: `apps/web/src/editor/TitleEditor.module.css`

**改动**:
- 标题包装器添加 `position: relative`
- 输入框添加 `--space-sm` 上下内边距
- 圆角 `--radius-sm`
- 添加 150ms 颜色过渡
- Placeholder 悬停态颜色提升（`--ink-3` → `--ink-2`）
- 聚焦态 placeholder 透明度 0.7
- 所有交互态添加平滑过渡

**效果**: 标题输入更有层次感，交互反馈更清晰

#### 5. 搜索面板优化 ✅
**文件**: `apps/web/src/editor/search/SearchPalette.module.css`

**背景遮罩**:
- 透明度从 0.4 增至 0.5
- 模糊从 4px 增至 6px
- 动画时长从 120ms 增至 150ms

**面板**:
- 最大宽度从 600px 增至 640px
- 最大高度从 460px 增至 480px
- 阴影从单层 `--shadow-pop` 改为双层（更有深度）
- 动画时长从 140ms 增至 200ms

**输入区**:
- 间距改用 `--space-md` 和 `--space-lg`
- 输入框字重 500
- Placeholder 字重 400
- 背景显式设为 `--surface`

**ESC 提示**:
- 颜色从 `--ink-3` 提升到 `--ink-2`
- 圆角统一为 `--radius-sm`
- 内边距从 2px 6px 增至 3px 7px
- 字重 500，字间距 0.02em

**结果列表**:
- 内边距改用 `--space-sm`
- 提示文字内边距改用 `--space-xl` / `--space-lg`
- 提示文字行高 1.5

**结果项**:
- 间距从 2px 增至 4px
- 内边距改用 `--space-md`
- 圆角统一为 `--radius-sm`
- 标题字号从 13.5px 增至 14px，字重从 500 增至 600
- 选中态背景从 `--surface-sunk` 改为 `--agent-wash`
- 选中态标题颜色使用 `--agent-ink`
- 添加悬停态（背景 `--surface-sunk`）
- 添加 `:active` 微缩放
- 添加 100ms 过渡
- prefers-reduced-motion 支持

**效果**:
- 搜索面板视觉更精致（阴影、模糊、动画）
- 选中态使用 Agent 色系，更突出
- 所有交互态有平滑反馈

#### 6. 数据表格视图优化 ✅
**文件**: `apps/web/src/editor/collection/TableView.module.css`

**布局与间距**:
- 包装器间距改用 `--space-md`
- 提示文字内边距改用 `--space-3xl`
- 工具栏间距改用 `--space-md`

**表头**:
- 字重从 500 增至 600
- 字号 12px，字间距 0.01em
- 颜色从 `--ink-2` 改为 `--ink`（更明显）
- 底部边框从 1px 增至 2px

**表头按钮**:
- 间距改用 `--space-xs`
- 内边距改用 `--space-sm` / `--space-md`
- 悬停颜色改为 `--agent-ink`
- 添加 `:active` 微缩放
- 排序标记字重 600

**表格行**:
- 悬停背景从 `--surface-sunk` 改为 `--agent-wash`（更醒目）
- 添加 100ms 过渡

**输入框与选择器**:
- 内边距统一改用 token（`--space-sm` / `--space-md`）
- 添加悬停态过渡
- 添加 120ms 完整过渡

**标签芯片**:
- 间距改用 `--space-xs` 和 `--space-sm`
- 内边距从 1px 7px 增至 2px 8px
- 字重 500
- 颜色从 `--ink-3` 改为 `--ink-2`
- 悬停态边框变为 Agent 色
- 添加 `:active` 微缩放
- 选中态字重 600，悬停时背景完全变为 Agent 色 + 白字

**复选框**:
- 尺寸从 15px 增至 16px
- 添加悬停微缩放（scale 1.1）

**工具栏按钮**:
- 内边距改用 token（`--space-xs` / `--space-md`）
- 圆角从 `--radius` 改为 `--radius-sm`
- 字重 500
- 悬停边框变为 Agent 色
- 添加 `:active` 微缩放

**清除排序按钮**:
- 悬停颜色从 `--ink-2` 改为 `--agent-ink`
- 添加 `:active` 微缩放

**效果**:
- 表格视觉层次更清晰（表头加粗、边框加厚）
- Agent 色系统一应用（悬停行、选中芯片、边框）
- 所有交互元素有微缩放反馈
- 间距和圆角统一使用 token

#### 7. 审计面板优化 ✅
**文件**: `apps/web/src/layout/AuditPanel.module.css`

**标签页**:
- 内边距改用 `--space-sm`
- 字重从 500 增至 600，添加字间距 0.01em
- 悬停态添加背景（`--surface-sunk`）
- 添加 `:active` 微缩放
- 选中态颜色改为 `--agent-ink`

**内容区**:
- 内边距改用 token（`--space-sm` / `--space-lg`）
- 列表项间距改用 `--space-md`
- 列表项悬停态添加背景 + 圆角动画

**头像**:
- 尺寸从 28px 增至 32px
- 添加 2px 边框（默认 `--hairline`）
- 颜色从 `--ink-3` 改为 `--ink-2`
- 悬停态边框变 Agent 色 + 微缩放
- Agent 头像字重 700，边框固定为 Agent 色

**文本**:
- 用户名字重从 500 增至 600
- 操作描述颜色从 `--ink-3` 改为 `--ink-2`
- 时间戳添加 tabular-nums
- 空状态文本居中

**效果**: 审计面板交互反馈更丰富，Agent 身份更突出

#### 8. 主布局 Shell 优化 ✅
**文件**: `apps/web/src/layout/Shell.module.css`

**图标按钮**:
- 尺寸从 24px 增至 28px
- 圆角改为 `--radius-sm`
- 悬停背景改为 `--surface`，颜色改为 `--agent-ink`
- 悬停态添加微缩放（scale 1.05）
- 添加 `:active` 微缩放（scale 0.95）

**搜索框**:
- 间距改用 token（`--space-md` / `--space-xs` / `--space-sm`）
- 圆角改为 `--radius-sm`
- 悬停边框变 Agent 色 + 背景变 `--agent-wash`
- kbd 标签圆角改为 `--radius-sm`，字重 500

**导航项**:
- 间距改用 `--space-sm` / `--space-lg`
- 悬停背景改为 `--surface`（更明显）
- 选中态颜色改为 `--agent-ink`，字重 500
- 添加 `:active` 右移动画

**顶栏按钮**:
- 间距改用 token（`--space-xs` / `--space-md`）
- 圆角改为 `--radius-sm`
- 悬停背景改为 `--surface-sunk`，颜色改为 `--agent-ink`
- 添加 `:active` 微缩放

**效果**: 
- 整体布局交互反馈统一（微缩放、Agent 色）
- 按钮触摸目标更大（28px）
- 视觉层次更清晰

#### 9. 提案系统优化 ✅
**文件**: `apps/web/src/proposals/ProposalInbox.module.css`, `ProposalDiff.module.css`

**ProposalInbox 优化**:
- 容器阴影加强（-4px 0 24px）
- 间距全部改用 token
- 标题字间距 -0.01em
- 徽章改用 Agent 色，圆角 999px
- 关闭按钮尺寸从 28px 增至 32px，添加微缩放
- 列表项选中态背景改为 `--agent-wash` + 左侧 3px Agent 色标记
- 标题字重从 500 增至 600
- 风险标签圆角改为 `--radius-sm`，字间距 0.02em
- 时间戳改用等宽数字
- 元数据字段标签字重从 500 增至 600
- 批准按钮悬停添加微上移 + 绿色阴影
- 拒绝按钮悬停边框变红色

**ProposalDiff 优化**:
- 间距全部改用 token
- 标题和标签字间距 0.01em
- 差异容器圆角改为 `--radius-md`
- 块类型字重从 500 增至 600，颜色改为 `--agent-ink`
- 代码块添加边框
- 块项悬停态添加背景
- 原始负载行高从 1 增至 1.6

**效果**: 提案系统视觉与主编辑器统一，交互反馈更丰富

---

## ✅ Week 3 完成（2026-11-15，已浏览器验收）

### Kanban 看板视图实现

#### 1. 基础架构 ✅
**文件**: `apps/web/src/editor/collection/KanbanView.tsx`, `KanbanView.module.css`

**功能**:
- 按单选字段自动分组显示
- 水平滚动容器，列宽固定 280px
- 列间距 16px，响应式支持
- 未分组列自动显示

**组件结构**:
- KanbanView: 主容器，管理数据加载和状态
- KanbanColumn: 列组件，包含标题、计数、卡片列表
- KanbanCard: 卡片组件，显示记录信息

**交互**:
- 列折叠/展开功能
- 分组字段选择器
- 卡片拖拽支持（原生 HTML5 Drag & Drop）
- 拖拽时列高亮反馈
- 新建卡片表单（内联快速创建）

**样式特点**:
- 列背景 `--surface-sunk`，悬停微阴影
- 拖拽悬停时 Agent 色高亮 + 发光阴影
- 卡片悬停上移 2px + 边框变 Agent 色
- 拖拽中卡片半透明 + 轻微旋转
- 新建按钮虚线边框，悬停实线 Agent 色
- 折叠按钮微缩放反馈

**响应式**:
- 移动端（< 768px）列垂直堆叠
- 桌面端水平滚动

**状态**:
- 加载态、错误态、空状态
- 分组字段为空时提示添加单选字段

#### 2. Shell 集成 ✅
**文件**: `apps/web/src/layout/Shell.tsx`

**改动**:
- 导入 KanbanView 组件
- 添加 `collectionView` 状态管理（table | kanban）
- 顶栏添加视图切换按钮（表格/看板）
- 集合渲染根据 collectionView 状态切换组件
- 新增 TableIcon 和 KanbanIcon 图标组件
- 视图切换按钮使用 `aria-pressed` 表示选中态

**效果**:
- 集合类型节点顶栏自动显示视图切换器
- 点击切换在表格视图和看板视图间无缝切换
- 切换按钮选中态使用 Agent 色高亮
- 图标清晰表达视图类型

#### 3. 浏览器验收（2026-11-15）✅
测试集合「看板验收任务板」：字段 名称(text) / 状态(select: 待办·进行中·完成) / 优先级(select: 高·中·低)，6 条记录。

| 项目 | 结果 |
|---|---|
| 按状态分组，列与计数正确，含「未分组」列 | ✅ |
| 拖拽 待办→完成、完成→未分组（清空字段），刷新后保持 | ✅ 后端确认 status 已更新/清空 |
| 列折叠/展开：卡片与新建按钮隐藏，箭头 ▾/▸、aria-label 切换 | ✅ |
| 分组依据切到「优先级」：高/中/低/未分组 列与卡片正确 | ✅ |
| 列内新建：Enter 提交，卡片落在该列，表单收起，刷新后保持 | ✅ |
| 新建时 Esc 取消 | ✅ |
| 新建失败（模拟 500）：顶栏 role=alert 显示错误，输入保留，按钮恢复可点；恢复后重试成功 | ✅ |
| 深色 / 浅色主题截图 | ✅ |
| 窄屏（396px iframe）：列垂直堆叠，页面无横向滚动 | ✅ |

**验收中发现并修复**：列内新建的卡片不出现在侧栏树里（记录也是节点）。KanbanView 新增 `onRecordsChanged` 回调，Shell 传入 `refreshNodes`；复测新建后侧栏立即出现。

**局限**：Orca 浏览器无法驱动原生 HTML5 拖拽（dragstart 后立即 dragend），拖拽是通过调用组件真实的 onDragStart/onDrop 处理函数验证的，真实鼠标拖拽手感未自动化验证，需人工试一次。设备模拟在本机不可用，窄屏用 400px 同源 iframe 验证。

**已知遗留**：切换集合时 collectionView 不重置；表格视图新增行同样不刷新侧栏（未改）。

---

## 📋 下一步（Week 4-5）

### Kanban 视图完善
- [x] 实现创建记录 API 调用（列内新建，已验收）
- [x] 卡片点击打开详情弹窗（2026-11-15 浏览器验收）
- [x] 卡片显示更多字段（标签、日期等，2026-11-15 浏览器验收）

#### 4. 卡片详情弹窗 + 字段标签（2026-11-15）✅

在测试集合「看板验收任务板」里实测：

| 检查 | 结果 |
|---|---|
| 卡片显示分组字段以外的选择字段标签（优先级 高/中/低 三个色调） | ✅ |
| 点击卡片打开详情弹窗，显示全部字段（名称/状态/优先级） | ✅ |
| 弹窗里改优先级（高→中），卡片实时更新标签 | ✅ |
| 刷新页面后改动仍在（已持久化） | ✅ |
| Esc 关闭弹窗 | ✅ |
| 点击遮罩关闭弹窗 | ✅ |
| 保存失败：拦截 record.update 返回 500，顶栏提示「模拟保存失败」，选择框回退到已保存值，卡片不变 | ✅ |
| 深色 / 浅色主题下标签与弹窗对比度正常 | ✅ |

已知限制：卡片上的日期字段目前测试集合没有日期字段，日期渲染分支未在浏览器里实测（代码已写，待有日期字段时验证）。
- [x] 拖拽性能优化（放回原列不发请求、乐观移动 + 失败回滚、列高亮不闪烁）
- [x] 长按触摸设备拖拽支持（长按 400ms 开始拖，松手放到手指下的列）
- [x] 拖拽到边缘自动滚动（看板左右 64px 内，越靠边越快，按时间计算速度）
- [x] 列排序功能（列头 ‹ › 按钮调整列顺序，按集合 + 分组字段记在本地）
- [x] 隐藏空列选项（按集合记在本地，拖拽时临时显示空列）

### Week 5: List 视图与筛选器
- [x] 紧凑列表视图实现
- [x] 筛选器 UI 组件（单字段筛选：单选 / 多选 / 复选框，含「为空」）
- [x] 排序控制优化（字段选择 + 升序/降序，空值永远排最后）
- [x] 批量操作支持（批量修改单选字段 + 批量删除，删除后 8 秒内可撤销）

#### 1. 列表视图 + 搜索 + 筛选 + 批量修改（2026-11-15）✅

实现：
- `ListView.tsx` / `ListView.module.css`：32px 行，复选框 + 标题 + 单选/多选/日期标签 + 更新时间
- 顶部搜索框按标题和文本字段本地过滤；字段筛选走 `collection.query` 的 filters（eq / contains / empty），和 Agent 读到的结果一致
- 选中行后出现批量条：把某个单选字段统一设为某值（逐条 `record.update`，部分失败时提示「N 条修改失败，其余 M 条已保存」，失败行保持选中可重试）
- 点行打开记录详情弹窗；`RecordPeek`、`CardBadge`、`toneOf` 从 KanbanView 拆到 `RecordPeek.tsx` / `RecordPeek.module.css`，看板和列表共用
- Shell 视图切换新增「列表」按钮

浏览器验收（「看板验收任务板」，9 条记录）：

| 检查项 | 结果 |
|---|---|
| 切到列表，9 行，行高 32px，标签与看板同色 | ✅ |
| 看板拆分后回归：9 张卡片、标签正常 | ✅ |
| 搜索「测试」→ 3 / 9 条；搜索「zzz」→ 空状态 +「清除筛选」，点击恢复 9 条 | ✅ |
| 筛选 状态=进行中 → 2 条；状态=为空 → 4 条 | ✅ |
| 为空筛选下选 2 条，批量设 状态=待办 → 两行移出筛选结果，后端确认已落库 | ✅ |
| 失败路径：模拟第一条 record.update 返回 500 → 提示「1 条修改失败，其余 1 条已保存」，失败行仍选中 | ✅ |
| 点行打开弹窗，改优先级 → 行内标签即时更新；Esc 关闭 | ✅ |
| 加载失败显示错误 +「重试」，恢复后点重试加载出 9 行 | ✅ |
| 浅色 / 深色主题截图 | ✅ |
| 400px 窄屏：无横向滚动，搜索框占满一行，隐藏更新时间列 | ✅ |

已知限制：
- 一次最多读 200 条，没做分页
- 筛选只支持单个字段；排序只支持单个字段
- 测试数据被改动：写文档、空状态任务 → 状态=待办；失败重试测试 → 状态=完成（写周报优先级已恢复为「高」）

#### 2. 排序控制（2026-11-15）✅

实现：工具栏新增「排序字段」下拉（集合的全部字段）和升序/降序切换按钮，选中后通过 `collection.query` 的 `sorts` 排序，和 Agent 读到的顺序一致。后端约定空值永远排最后，不论升降序。排序与筛选可叠加；切换排序会重新查询。

浏览器验收（「看板验收任务板」，9 条记录）：

| 检查项 | 结果 |
|---|---|
| 排序字段下拉列出 名称 / 状态 / 优先级 | ✅ |
| 按状态升序：待办(4) → 进行中(2) → 完成(2) → 空值排最后 | ✅ |
| 切降序：完成 → 进行中 → 待办 → 空值仍排最后 | ✅ |
| 叠加筛选 优先级=中（降序按状态）：列内新建测试(空) → 评审PR(完成) → 设计看板(进行中)，计数 3 / 9 | ✅ |
| 失败路径：拦截 collection.query 返回 500 → 顶栏提示「模拟排序查询失败」，已有行保留不闪空 | ✅ |
| 恢复后改筛选条件重新查询，错误提示消失，9 行按名称降序 | ✅ |
| 浅色 / 深色主题截图 | ✅ |
| 400px 窄屏：排序控件可见，无横向滚动 | ✅ |

#### 3. 批量删除 + 撤销（2026-11-15）✅

交互（用户选定）：点「删除 N 条」立即软删除，底部出现「已删除 N 条记录 · 撤销」提示条，8 秒后自动消失；点撤销逐条恢复并重新查询。

实现：
- 后端新增 `node.restore`（`packages/operations/src/ops/nodes.ts`，baseRisk 1，写审计，逆操作是 node.delete）。它恢复根节点，以及和根节点 `deleted_at` 相同的子孙节点（同一次删除），之前单独删掉的子孙保持删除。节点未被删除时返回 bad_request。
- 权限检查新增 `Target.includeDeleted`，只有恢复类操作可以指向已删除节点（`policy.ts`）。
- 人类 PAT 调用 node.delete 直接执行，不转提案；只有 trust_level < 2 的 Agent 调用 baseRisk ≥ 2 的操作才转提案（`index.ts:89`）。
- 前端：批量操作条加「删除 N 条」按钮（danger 描边）；用 `Promise.allSettled` 逐条调用 node.delete，部分失败时提示「X 条删除失败，其余 Y 条已删除」，失败的行保留并保持选中；撤销只恢复删除成功的那些。删除和撤销都会通知侧栏刷新。审计面板加了「恢复」标签。

验收环境：main checkout 的后端（8787）没有新操作，所以本 worktree 的后端单独起在 8797，Vite 起在 5176（`apps/web/vite.acceptance.config.ts`，临时文件），两者共用同一个数据库。测试数据是新建的「删除验收A/B/C」，验收结束后已删除，集合恢复为 9 条。

| 检查项 | 结果 |
|---|---|
| API：delete → restore → 再 restore 返回 bad_request「节点未被删除」→ delete | ✅ |
| 搜索「删除验收」全选 3 条，批量条出现「删除 3 条」 | ✅ |
| 点删除：行消失，计数 0 / 9，提示条「已删除 3 条记录 撤销」 | ✅ |
| 点撤销：提示条消失，3 行恢复，计数 3 / 12，选中状态清空 | ✅ |
| 不操作：提示条 8102ms 后消失，记录保持删除 | ✅ |
| 部分失败（拦截第一条 node.delete 返回 500）：提示「1 条删除失败，其余 2 条已删除」，失败行留下并保持选中，提示条显示「已删除 2 条」；撤销后 3 条都在 | ✅ |
| 侧栏同步：删除后侧栏子节点 3 → 0，撤销后 0 → 3 | ✅ |
| 浅色 / 深色主题截图 | ✅ |
| 400px 窄屏：无横向滚动（scrollWidth 396），提示条在屏幕内（114–282px），撤销可用 | ✅ |

已知限制：撤销只在提示条显示期间可用；刷新页面或切换视图后只能通过 API 或审计记录恢复。

#### 4. 看板隐藏空列（2026-11-15）✅

实现：看板头部右侧加「隐藏空列」复选框，开启后不渲染 0 张卡片的列，并显示「（已隐藏 N 列）」。这个设置是个人显示偏好，按集合存在 localStorage（`syno:kanban-hide-empty:<集合 id>`），不写进集合数据。拖拽卡片时临时显示全部列，这样卡片仍能拖进空列。所有列都为空时显示「所有列都是空的」和「显示空列」按钮。

浏览器验收：新建测试集合「空列验收板」，字段「阶段」有 想法 / 进行中 / 已发布 / 已归档 四个选项，其中两列各有 1 张卡片。验收结束后集合已删除（软删除）。

| 检查项 | 结果 |
|---|---|
| 默认关闭：4 列全显示（想法 1 / 进行中 0 / 已发布 1 / 已归档 0） | ✅ |
| 勾选：只剩 想法、已发布，提示「（已隐藏 2 列）」，localStorage 写入 1 | ✅ |
| 刷新页面后仍保持隐藏 | ✅ |
| 其他集合（看板验收任务板）不受影响，复选框未勾选 | ✅ |
| 拖拽中 4 列全部出现；把卡片一拖进「进行中」后保存成功，放下后显示 进行中 1 / 已发布 1 | ✅ |
| 两张卡片都删掉：显示「所有列都是空的」，提示「已隐藏 4 列」；点「显示空列」恢复 4 列，并取消勾选、清除 localStorage | ✅ |
| 浅色 / 深色主题截图 | ✅ |
| 400px 窄屏：无横向滚动（scrollWidth 396），复选框在屏幕内，列纵向排列 | ✅ |

#### 5. 看板列排序（2026-11-15）✅

实现：每个列头有「往前移 / 往后移」两个按钮，鼠标悬停或键盘聚焦到列头时出现，触屏上常驻。第一列不能往前移，最后一列不能往后移。点击后与相邻的可见列交换位置；隐藏的空列不参与交换，保持原来的相对位置。顺序按「集合 + 分组字段」存在 localStorage（`syno:kanban-col-order:<集合 id>:<字段 id>`），有自定义顺序时头部出现「恢复默认列顺序」。之后新增的选项排在最后。

为什么不改字段选项顺序：后端没有修改字段定义的操作，而且改选项顺序会影响所有人和 Agent，不应该由一次列拖动顺手完成。所以这里做成个人显示偏好。窄屏（≤768px）列纵向排列，按钮常驻，箭头旋转成上 / 下。

浏览器验收：新建测试集合「列排序验收板」，阶段有 想法 / 进行中 / 已发布 / 已归档 四个选项，前三列各 1 张卡片。验收结束后集合已删除（软删除）。

| 检查项 | 结果 |
|---|---|
| 初始顺序：想法 / 进行中 / 已发布 / 已归档，没有恢复按钮 | ✅ |
| 第一列往前移、最后一列往后移的按钮禁用 | ✅ |
| 想法往后移 → 进行中 / 想法 / 已发布 / 已归档，localStorage 写入，出现恢复按钮 | ✅ |
| 已发布往前移 → 进行中 / 已发布 / 想法 / 已归档 | ✅ |
| 刷新后顺序保持 | ✅ |
| 开启隐藏空列后已发布往后移：可见列变为 进行中 / 想法 / 已发布；关闭隐藏后已归档仍在最后 | ✅ |
| 键盘聚焦按钮时按钮组可见（opacity 1） | ✅ |
| 点「恢复默认列顺序」：回到选项顺序，清除 localStorage，按钮消失 | ✅ |
| 400px 窄屏：无横向滚动（scrollWidth 396），按钮常驻并显示为上 / 下箭头，在窄屏中移动成功 | ✅ |
| 浅色 / 深色主题截图 | ✅ |

#### 6. 看板拖拽：边缘自动滚动 + 性能（2026-11-15）✅

实现（`KanbanView.tsx`）：
- 边缘自动滚动：拖拽时指针进入看板左右 64px 内就横向滚动，越靠边越快（最高约 1000px/s）。位移按经过的时间计算，所以帧率被节流时速度不变。指针回到中间、离开看板、放下或 dragend 时停止。看板没有横向溢出时不横向滚动。窄屏列纵向排列时，靠近外层滚动容器上下边缘会纵向滚动（见第 7 节）。
- 放回原列：值没变就不发 `record.update`，也不产生审计记录。
- 乐观移动：放下后卡片立即出现在目标列；请求失败时回到原列，并在顶栏提示错误。
- 列高亮：dragover 时只设一次状态（值相同 React 不会重新渲染）。指针移到列内子元素触发的 dragleave 不再清除高亮，解决了拖过卡片时高亮闪烁的问题。

「防抖、节流」没有单独加：dragover 里只做一次比较和赋值，滚动由 requestAnimationFrame 驱动，本身就是按帧节流的。

浏览器验收：新建测试集合「拖拽验收板」（8 个选项，看板宽 2352px，可视宽 1104px），用合成 DragEvent 测试。验收结束后集合已删除（软删除）。

| 检查项 | 结果 |
|---|---|
| 拖到右边缘：scrollLeft 0 → 187（约 0.5 秒） | ✅ |
| 指针回到中间：滚动停止（前后两次读数相同） | ✅ |
| 拖到左边缘：scrollLeft 600 → 287（约 1 秒） | ✅ |
| dragend 后不再滚动 | ✅ |
| 放回原列：record.update 请求数 0，卡片仍在原列 | ✅ |
| 进入列内子元素触发的 dragleave 不清除高亮；真正离开列才清除 | ✅ |
| 失败路径（record.update 延迟 800ms 后返回 500）：放下后 100ms 内卡片已在目标列；失败后回到原列，提示「模拟移动失败」 | ✅ |
| 成功移动：卡片在目标列，无提示，审计记录 stage 已更新 | ✅ |

已知限制：
- 浏览器验收使用合成拖拽事件，没有用真实鼠标拖拽。
- 这个后台标签页的 requestAnimationFrame 只有约 32 帧/秒，所以测到的滚动距离偏小。
- 触摸设备的长按拖拽见第 7 节。

#### 7. 看板触摸设备长按拖拽（2026-11-15）✅

实现（`KanbanView.tsx`）：
- 用 Pointer Events 识别触摸长按。只处理 `pointerType === "touch"`，鼠标仍走原生 HTML5 拖放。
- 按住 400ms 开始拖拽。触发前手指移动超过 8px 就取消，这时浏览器正常滚动页面。快速点按仍然打开记录详情。
- 长按触发后：卡片显示拖拽样式，并轻微震动（`navigator.vibrate`，设备支持时）。卡片的 touchmove 改为非 passive 监听并 preventDefault，所以页面不会跟着手指滚动。长按期间屏蔽系统菜单，卡片设 `user-select: none` 和 `-webkit-touch-callout: none`。
- 手指移动时在 window 上跟踪，用 `elementFromPoint` 找带 `data-col-id` 的列并高亮。自动滚动和鼠标拖拽共用 `updateAutoScroll`：靠近左右边缘横向滚，靠近外层滚动容器上下边缘纵向滚。
- 松手在列上时调用与鼠标相同的 `handleDrop`，所以同列不发请求、乐观移动、失败回滚这些行为一致。松手在列外，或收到 pointercancel，都会取消拖拽。松手后浏览器补发的 click 不会打开详情。

浏览器验收：新建测试集合「触摸拖拽验收板」（名称 + 阶段：待办/进行中/已完成，卡片「触摸卡」「普通卡」），用合成 PointerEvent（`pointerType: "touch"`）测试。验收结束后集合已删除（软删除）。

| 检查项 | 结果 |
|---|---|
| 快速点按（120ms）：打开详情，不进入拖拽 | ✅ |
| 长按前移动 20px：不进入拖拽 | ✅ |
| 鼠标按住 500ms：不触发触摸拖拽 | ✅ |
| 长按 500ms：卡片进入拖拽样式（截图确认半透明、倾斜，目标列高亮） | ✅ |
| 手指移到「进行中」：只高亮该列 | ✅ |
| 松手：卡片到「进行中」，详情未打开，高亮和拖拽样式都清除；后台 collection.query 显示 stage=进行中 | ✅ |
| 松手在列外：卡片留在原列 | ✅ |
| pointercancel：拖拽取消，卡片不动 | ✅ |
| 400px 宽 iframe：列纵向排列；手指到底部边缘时外层容器 scrollTop 0 → 179，回到中间后停止；放到「已完成」成功 | ✅ |
| 回归：鼠标原生拖放（DragEvent）仍能移动卡片 | ✅ |

已知限制：
- 只用合成 PointerEvent 验收，没有在真机或触摸模拟器上测试。真机上 touchmove 的 preventDefault 能否阻止页面滚动，需要真机确认。
- 拖拽时卡片不会跟着手指移动（没有拖拽影像），只靠卡片样式和列高亮提示。

## Week 7：字段系统

### 1. 字段管理（2026-11-15）✅

- 后端新增 `collection.updateSchema`（editor 权限，风险 1，可撤销，写审计）。一次提交完整字段列表，服务端负责：
  - 校验字段 id 格式、id 和名称不重复、选项类型至少一个选项；
  - 删除字段时从所有记录里去掉这个字段的值；
  - 改类型或改选项时逐条转换已有值，能转换的保留，不能转换的清空。
- 字段新增 `hidden` 属性。隐藏只影响显示，数据仍保留在记录里。
- 表格工具栏新增「字段设置」面板：改名、改类型、编辑选项（每行一个）、隐藏/显示、删除（需二次确认「删除后数据不可恢复」）、新增字段。改动先进草稿，点「保存」才提交；「取消」和 Esc 不保存。
- 表格、看板、列表、记录详情弹窗都不显示隐藏字段。字段设置面板仍列出隐藏字段，名称显示为删除线。

浏览器验收：新建测试集合「W7字段管理验收」（名称/数量/编号/阶段/备注，记录甲、乙、丙），验收后已软删除。

| 检查 | 结果 |
|---|---|
| API 校验：重复名称、非法 id（`Bad-Id`）、单选没有选项，都返回 400 和中文说明 | ✅ |
| API 转换：数量 数字→文本（12→"12"）；编号 文本→数字（"42"→42，"abc"→清空）；阶段删掉「完成」选项，乙的「完成」被清空；删掉「备注」，记录里的 memo 值也被删掉 | ✅ |
| 面板：把「数量」改名为「件数」并改回数字类型，值变回 12 / 0 / 3.5 | ✅ |
| 面板：删除「阶段」先出现确认，确认后表头和数据里都没有阶段了 | ✅ |
| 面板：新增「主页」（链接）、「优先级」（单选 高/中/低），保存后表头出现 | ✅ |
| 隐藏「编号」后，表格、看板、列表的筛选和排序下拉、记录详情弹窗都不显示编号 | ✅ |
| 重新显示「编号」后旧值还在（丙=7，甲=42） | ✅ |
| 取消 / Esc 关闭面板，不保存草稿里的改名 | ✅ |
| 只剩一个可见字段时，它的「隐藏」按钮禁用 | ✅ |
| 字段名重复时，面板底部显示「字段名不能重复」 | ✅（修复后）|

验收中发现并修复的问题：
- 校验错误原来显示在表格工具栏，被弹窗遮罩挡住。现在改为显示在面板底部。
- 新字段的自动 id 在重名时会生成 `f_2`，丢掉了前缀。现在生成 `f_field_2` 这样的 id。

已知限制：
- 字段设置入口只在表格视图里，看板和列表视图没有。
- 字段不能拖动排序。
- 类型转换会立即改写所有记录。撤销要通过审计记录里的 inverse 完成，界面上还没有撤销按钮。

### 2. 链接（URL）字段（2026-11-15）✅

- 后端规范化：去掉首尾空格；没写协议、看起来像域名的（含点、无空格）自动补 `https://`；只接受 http/https，最长 2000 字符。
- 表格单元格和记录详情弹窗里，链接字段旁边有打开按钮。按钮在新窗口打开（`target="_blank"`，`rel="noopener noreferrer"`），图标用网站的 `/favicon.ico`，加载失败时换成 ↗。只有合法的 http(s) 地址才显示按钮。
- 修复：文本类单元格（表格和详情弹窗）保存被服务端拒绝时，输入框退回上次保存的值，不再显示没存进去的内容。Enter 改为只触发 blur 提交，不会重复请求。

浏览器验收：新建测试集合「W7链接字段验收」（名称 + 网址），验收后已软删除。

| 检查 | 结果 |
|---|---|
| API：`example.com/path?q=1` 存成 `https://example.com/path?q=1`；带空格的地址去掉空格；`javascript:alert(1)`、`ftp://x.org` 返回「只接受 http/https 链接」；「你好」返回「不是合法 URL」 | ✅ |
| 表格：3 条记录都有打开按钮，`target=_blank`、`rel=noopener noreferrer`；github、mozilla 显示 favicon，example.com 没有 favicon，显示 ↗ | ✅ |
| 表格：输入 `wikipedia.org` 后保存为 `https://wikipedia.org`，按钮地址同步更新 | ✅ |
| 表格：输入 `not a url` 显示错误「字段「网址」不是合法 URL」，单元格退回 `https://wikipedia.org` | ✅（修复后）|
| 详情弹窗：显示 favicon 按钮；非法地址退回原值；`mozilla.org/zh-CN/` 补全为 https；清空后按钮消失 | ✅（修复后）|
| 详情弹窗：按 Enter 只发 1 次 `record.update` | ✅ |
| 回归：表格文本单元格改名、Enter 保存正常，后端数据一致 | ✅ |

已知限制：
- favicon 直接从目标网站的 `/favicon.ico` 加载。不认 `<link rel="icon">` 指定的图标，访问链接所在网站会被对方看到（已设 `no-referrer`）。
- 没有做链接预览卡片（计划里是可选项）。
- 普通文本字段里的网址不会自动识别成链接。

---

### 完成项（9 个主要模块）
1. ✅ Slash 菜单 - Notion 风格优化
2. ✅ 块拖拽手柄 - 交互反馈增强
3. ✅ 编辑器正文区 - 所有块类型优化
4. ✅ 标题编辑器 - 输入体验提升
5. ✅ 搜索面板 - 视觉精致化
6. ✅ 数据表格视图 - 表格交互优化
7. ✅ 审计面板 - 时间轴样式
8. ✅ 主布局框架 - 导航与顶栏
9. ✅ 提案系统 - 收件箱与差异对比

### 核心改进
1. **颜色语义化**: Agent 色 (#0F7A6C) 统一用于选中、悬停、强调
2. **间距标准化**: 全面使用 CSS 变量（--space-*）
3. **圆角统一**: 三级圆角系统（--radius-sm / md / lg）
4. **动画克制**: 150ms 标准过渡，微缩放增强反馈感
5. **触摸友好**: 关键按钮最小 32px，表格行悬停区域足够大
6. **无障碍完整**: 焦点环、prefers-reduced-motion、ARIA 标签
7. **深色模式**: 所有组件完整支持双主题

### 统计
- 修改文件: 10 个 CSS Module
- 新增优化点: ~120 处
- 统一使用 token: 间距、圆角、颜色全覆盖
- 添加交互反馈: 微缩放、颜色过渡、发光效果

---

## 技术要点

### 本次优化原则
1. **颜色语义化**：Agent 色用于交互元素的选中态
2. **间距统一**：全部使用 CSS 变量（--space-*）
3. **动画克制**：150ms 标准过渡，微缩放增强反馈感
4. **触摸友好**：最小 32px 触摸目标
5. **无障碍完整**：焦点环、prefers-reduced-motion

### 验证方式
访问 http://localhost:5175/ 登录后：
1. 输入 `/` 查看 Slash 菜单新样式
2. 悬停块左侧查看拖拽手柄
3. 点击拖拽手柄进入多选态，查看操作条
4. 拖拽块查看插入线发光效果

---

## 文件变更记录

### 新增文件
- `packages/ui/` 整个目录（5 个组件 + 样式）
- `apps/web/src/pages/ComponentShowcase.tsx`
- `apps/web/src/pages/ComponentShowcase.css`
- `design-system/syno/progress.md`（本文件）

### 修改文件（Week 2 完成）
- `apps/web/src/editor/slash/SlashMenuList.module.css` - Notion 风格
- `apps/web/src/editor/blocks/BlockHandle.module.css` - 手柄&操作条优化
- `apps/web/src/editor/EditorPane.module.css` - 正文区所有元素优化
- `apps/web/src/editor/TitleEditor.module.css` - 标题输入优化
- `apps/web/src/editor/search/SearchPalette.module.css` - 搜索面板优化
- `apps/web/src/editor/collection/TableView.module.css` - 数据表格视图优化
- `apps/web/src/layout/AuditPanel.module.css` - 审计面板优化
- `apps/web/src/layout/Shell.module.css` - 主布局框架优化
- `apps/web/src/proposals/ProposalInbox.module.css` - 提案收件箱优化
- `apps/web/src/proposals/ProposalDiff.module.css` - 提案差异对比优化

### Git 状态
所有改动在 `chenghongxu/rearch` 分支，未提交。
明早可通过 `git diff` 查看所有变更。

---

## Week 7：公式字段 + 关联字段（完成）

### 公式字段（formula）
- **服务端计算**：`evalFormula(formula, getProp)` 在 `collectionQuery` 每行求值，结果不落库、不进 props 存储
- **支持语法**：`prop("fieldId")`、`sum()`、`count()`、`concat()`、`if()`、四则运算 `+ - * /`
- **只读保护**：`normalizeFieldValue` / `normalizeRecordProps` 拒绝对 formula 字段的直接写入
- **关键 bug 修复**：`_eval` 里二元运算符扫描必须排在函数调用正则之前，否则 `prop("a") * prop("b")` 会被贪婪匹配成单个 `prop(...)` 调用

### 关联字段（relation）
- 记录 props 里存目标记录 id 字符串，schema 用 `relationTarget` 指向目标集合
- 当前 UI 为文本输入（可编辑记录 id），下一版替换为搜索下拉
- `convertValue` 处理字段类型变更时的关联值保留

### 验收记录（2026-11-15）
| 检查项 | 结果 |
|---|---|
| 公式求值 苹果 10×5 | 50 ✓ |
| 公式求值 香蕉 3.5×20 | 70 ✓ |
| 公式字段直接写入被拒 | 400 bad_request ✓ |
| 关联字段写入 / 读回 | ✓ |
| 表格视图渲染计算列 / 关联列 | ✓ |
| 字段设置里 formula/relation 编辑器回填 | ✓ |
| 计算列排序 | ✓ |
| 软删除测试集合 + 记录 | count=3 ✓ |
| 前端构建 | ✓ built in 2.00s |

### 涉及文件
- `packages/operations/src/ops/collections.ts`：FIELD_TYPES、FieldSchema、evalFormula/_eval、collectionQuery、convertValue
- `apps/web/src/editor/collection/TableView.tsx`：Cell formula/relation 分支、FieldEditor 公式/目标集合输入
- `apps/web/src/editor/collection/RecordPeek.tsx`：RecordPeek 的 formula/relation 控件
- `apps/web/src/editor/collection/TableView.module.css`：`.formulaCell`
- `apps/web/src/editor/collection/RecordPeek.module.css`：`.peekFormula`

### 已知限制
- 字段暂不支持拖拽重排
- 关联字段尚未做记录搜索选择器，需手填 id

---

## Week 7：文件字段（完成）

### 存储设计
- **字节本地落盘**：`SYNO_FILES_DIR`（默认 `<repo>/.data/files`，已加入 .gitignore）
- **内容寻址**：路径 = `sha256[0:2]/sha256[2:4]/sha256`，天然去重、不含用户输入、无路径穿越
- **元数据入库**：迁移 `0004_files.sql` 建 `files` 表（id / workspace_id / name / mime / size / sha256 / storage_path / uploaded_by / deleted_at）
- **为什么不用 multipart**：当前只有 3 个 op，base64 + JSON 复用现有 `/api/ops` 通道，不引入新依赖；代价是体积 +33%，所以上限设 4MB（服务端 bodyLimit 8MB）

### 新增操作
| 操作 | 风险 | 说明 |
|---|---|---|
| `file.upload` | 1 | base64 上传，sha256 去重命中时直接复用已有行（但仍写审计） |
| `file.get` | 0 | 读元数据 |
| `file.delete` | 1 | 软删除，磁盘字节保留（可能被其他引用共用） |

### 读取时补全
- `collectionQuery` / `recordCreate` / `recordUpdate` 统一走 `hydrateFileFields()`，
  把 props 里的 file id 数组补成 `[{id,name,mime,size,url}]` —— 前端不用逐格打 `file.get`
- 已删除或跨工作空间的文件在读取时被过滤掉，而不是报错

### 下载鉴权
- 路由 `GET /api/files/:id` 要求 Bearer，按 `workspace_id` 隔离
- `<img>` / `<a href>` 带不了头，所以 `FileCell` 先 fetch 成 blob，再点临时 blob URL 触发保存

### 前端控件
- `FileCell.tsx`：文件 chip（点名字下载、点 ✕ 移除）+ 添加按钮；`<input type=file multiple>`
- 表格单元格与详情弹窗（RecordPeek）共用同一个组件
- 4MB 前端预检，超限直接提示不发起请求

### 验收记录（2026-11-15）
| 检查项 | 结果 |
|---|---|
| API 上传 hello.txt（21B） | ✓ |
| 无 token 访问下载路由 | 401 ✓ |
| 带 token 下载，内容正确 | `hello syno file field` ✓ |
| 同内容二次上传去重 | 返回同一 file id ✓ |
| 记录写入 file id 后查询补全 | ✓ |
| `record.update` 返回同样补全 | ✓ |
| 清空文件字段 `[]` | ✓ |
| 浏览器 UI 上传（真实 File 对象） | chip 出现并持久化 ✓ |
| 浏览器 UI 移除文件 | 持久化后只剩 hello.txt ✓ |
| 详情弹窗文件控件渲染 | ✓ |
| 构建 | ✓ built in 1.97s |

### 涉及文件（新增）
- `packages/db/migrations/0004_files.sql`
- `packages/operations/src/ops/files.ts`
- `apps/web/src/editor/collection/FileCell.tsx`
- `apps/web/src/editor/collection/FileCell.module.css`

### 涉及文件（修改）
- `packages/operations/src/ops/collections.ts`：FIELD_TYPES 加 `file`、normalizeFieldValue、convertValue、`hydrateFileFields()`
- `packages/operations/src/index.ts`：注册 3 个文件操作
- `apps/server/src/http.ts`：`GET /api/files/:id`
- `apps/web/src/editor/collection/TableView.tsx`：file 单元格
- `apps/web/src/editor/collection/RecordPeek.tsx`：file 控件 + token/onError 透传
- `.gitignore`：`.data/`

### 已知限制
- 文件不可预览（图片缩略图、PDF 内嵌），只能下载
- 删除为软删除，磁盘字节不回收；需要后续加 GC
- 4MB 上限对设计稿/视频不够，需要分片上传或对象存储

---

## Week 8：双链与反向链接（完成）

### 链接形态
- 内部链接就是普通的 `link` mark，`href` 用 `/p/<nodeId>`
- 不新造内联节点类型的理由：编解码 / 剪贴板 / markdown 往返都已支持 link mark，
  外部链接与页面引用共用一条通路，粘贴一个 `/p/` 地址也能变成引用
- markdown 导出为 `[标题](/p/<id>)`，回读后 mark 与 href 完整保留（已验证往返）

### 索引
- 新表 `node_links(workspace_id, source_node_id, target_node_id, block_id)`（迁移 `0005_links.sql`）
- 粒度到块：同一篇文档两处引用同一页面就是两行，反链面板能定位到具体段落
- `node.setBlocks` 后整体重建该文档的出链（先删后插），删链接自然消失
- 写入时校验目标存在且未删除、忽略自引用；同一块内同目标只记一次
- **软删除不清行**：目标文档删了再恢复，入链自动回来（已实测）
- 源文档删除时清掉它的出链，避免指向已删文档的幽灵条目

### 新操作
| 操作 | 风险 | 说明 |
|---|---|---|
| `node.backlinks` | 0 | 列出引用某文档的文档 + 块级片段；目标与来源各自过一遍 ACL |

### 前端
- `[[` 触发页面选择器（`handleTextInput` 拦截第二个 `[`，把两个方括号都删掉再开弹窗）
- 斜杠菜单新增「页面引用」，与 `[[` 共用同一个选择器
- 选择器走 `search` 检索，同空间的命中排在前面；↑↓ / ↵ / esc 键盘可操作
- 正文里的 `/p/` 链接在编辑态直接点击跳转（外部链接不拦）
- 正文末尾自动出现「反向链接」面板：文档标题 + 引用片段，点击跳到来源文档
- 没有引用时面板不渲染，不占版面

### 验收记录（2026-11-15）
| 检查项 | 结果 |
|---|---|
| A 引用 B 后查询 B 反链 | ✓ 返回 A 与块级片段 |
| 两条不同块引用同一目标 | ✓ 两行分别返回 |
| 单块内引用两个目标 | ✓ 两个目标各一行 |
| 自引用 `/p/<自己>` | ✓ 被忽略 |
| 指向不存在的节点 | ✓ 不产生索引行 |
| `https://…/p/<id>` 外链 | ✓ 不算内链 |
| 删除链接后反链清空 | ✓ |
| 目标删除再恢复，入链回来 | ✓ |
| 源删除后出链清空 | ✓ |
| 浏览器输入 `[[` 弹出选择器 | ✓ |
| 选择器插入链接（href `/p/<id>`） | ✓ |
| 斜杠「页面引用」入口 | ✓ 斜杠串被删、选择器打开 |
| 点击正文内链跳转 | ✓ |
| 反链面板渲染与点击跳转 | ✓ 截图确认 |
| 无引用文档不渲染面板 | ✓ |
| markdown 导出 / 回读 | ✓ href 保留 |
| 块级抽取单元测试 | ✓ 6/6 |

### 涉及文件（新增）
- `packages/db/migrations/0005_links.sql`
- `packages/operations/src/links.ts`（syncNodeLinks / clearOutgoingLinks / queryBacklinks）
- `apps/web/src/editor/nodelink/NodeLink.tsx`（`[[` 插件 + href 助手 + 插入逻辑）
- `apps/web/src/editor/nodelink/PagePicker.tsx` / `.module.css`
- `apps/web/src/editor/nodelink/BacklinksPanel.tsx` / `.module.css`

### 涉及文件（修改）
- `packages/blocks/src/index.ts`：`NODE_REF_PREFIX` / `nodeRefTarget` / `extractNodeRefs`
- `packages/blocks/src/index.test.ts`：3 个抽取测试
- `packages/operations/src/ops/nodes.ts`：setBlocks 重建索引、delete 清出链、新增 `node.backlinks`
- `packages/operations/src/index.ts`：注册
- `apps/web/src/editor/EditorPane.tsx`：选择器状态、内链点击、反链面板
- `apps/web/src/editor/slash/SlashMenu.ts`：「页面引用」命令
- `apps/web/src/layout/Shell.tsx`：把 `openById` 传给编辑器

### 已知限制
- 输入 `[[` 只在输入法/键盘产生 beforeinput 的路径下触发；粘贴 `[[` 不触发
- 反链面板只列「直接引用」，没有两跳/未链接提及（untitled mention）
- 重命名页面不会更新已插入链接的显示文字（链接文字是插入时的快照）
- 无「未链接的提及」提示（Notion 会扫描纯文本标题匹配）

---

## Week 9：搜索体验（完成）

Week 8 的检索只按 `updated_at` 排序，标题命中排在正文命中后面；输入「设计 看板」时因为两个词分处不同段落，整篇会被漏掉；面板里没有任何高亮，用户得自己在一行文字里找关键词。

### 检索（服务端）

`packages/operations/src/ops/search.ts` 重写 `execute`：

1. **多词 AND**：按空白切成最多 5 个词，每个词一组 `(n.title ilike $i or n.doc::text ilike $i)`，组间 `and`。中文不做词形归并（本机只有 pg_trgm，对中文无效），仍然是子串匹配，但至少多词不再互相排斥。
2. **候选池 + 内存排序**：SQL 取 `min(limit*10, 200)` 条按 `updated_at desc` 的候选，再在 JS 里打分——
   - 标题完全等于查询：100
   - 标题前缀：60
   - 标题包含：40
   - 只在正文命中：10
   同分按 `updated_at` 倒序，最后截到 `limit`。
3. **输出新增 `matchIn: "title" | "body"`**：前端据此分组和打标，不必自己再猜一遍。
4. **片段去重**：正文片段等于标题时返回空串。之前标题命中的结果会把标题原样打印两遍（标题 + 片段）。

ACL 仍然在 SQL 里先过滤再排序，顺序没有变。

### 检索面板（前端）

`apps/web/src/editor/search/SearchPalette.tsx`：

- **空查询显示「最近编辑」**：打开时并行取一次 `node.list`（8 条），按 `updatedAt` 倒序。之前空查询只有一句「输入关键词」，而 ⌘K 打开面板的那一刻用户往往还没想好搜什么。
- **列表顺序只算一次**：`rows = empty ? recents : orderHits(hits)`，键盘 ↑↓、Enter、渲染都读同一个数组。此前分组渲染用计数器自增，键盘却直接索引平铺的 `hits`，两者只靠「标题分数一定更高」隐式对齐。
- **分组标签**：标题命中一组、正文命中一组；只有正文命中时首标签写「正文命中」而不是空的「标题命中」。
- **命中词高亮**：`highlight()` 按词做字面匹配，区间排序合并后包 `<mark>`，标题和片段都高亮；多词在同一处合并成一个 `<mark>`。
- **正文徽章**：`matchIn === "body"` 的行在标题右侧显示「正文」；标题过长时截断的是内层 span，徽章不会被挤掉。
- **键盘可见性**：选中项变化后 `scrollIntoView({ block: "nearest" })`，长列表里方向键跑到视野外的情况没有了。
- 过渡从 `transition: all` 收窄到 `background-color`。

### 打开搜索结果

搜索会命中集合里的**记录**（record）。记录没有自己的正文，`openById` 把它交给 EditorPane 时协作连接被拒，界面显示「没有权限打开这篇文档」。`Shell.tsx` 的 `openById` 现在两处都判类型（侧栏已知列表 + `node.get` 回源）：`type === "record"` 且有 `parentId` 时打开所属集合。递归调用走 `openRef`，避免 `useCallback` 闭包拿到旧的 `nodes`。

### 验收（浏览器，端口 5177）

| 项 | 结果 |
|---|---|
| 空查询显示「最近编辑」8 条 | ✓ 按更新时间倒序 |
| `测试` → 标题命中 4 条、正文命中 2 条 | ✓ 分组标签正确 |
| 命中词高亮（标题 + 片段） | ✓ `<mark>` 数量与位置正确 |
| 多词 `验收 看板` 的 AND 语义 | ✓ 只出同时含两词的那篇 |
| 相邻多词合并为一个 `<mark>` | ✓ 「看板验收」 |
| 只有正文命中时首标签 | ✓ 显示「正文命中」 |
| ↑↓ 连续移动与渲染索引一致 | ✓ |
| Enter 打开当前项 | ✓ |
| 空查询 Enter 打开最近第一条 | ✓ |
| 记录命中 → 打开所属集合 | ✓ 落到「看板验收任务板」 |
| 深色 / 浅色主题下的分组、徽章、高亮 | ✓ 截图确认 |
| 标题命中不再重复打印标题 | ✓ snippet 为空 |
| `findBlock` 等纯函数测试 | ✓ 13/13 |

### 涉及文件

- `packages/operations/src/ops/search.ts`：多词 AND、相关性排序、`matchIn`、片段去重
- `apps/web/src/editor/search/SearchPalette.tsx`：最近编辑、统一顺序、分组、高亮、滚动跟随
- `apps/web/src/editor/search/SearchPalette.module.css`：`.groupLabel` / `.badge` / `.hitTitleText` / `mark`
- `apps/web/src/layout/Shell.tsx`：记录节点解析到所属集合

### 已知限制

- 中文没有分词：`设计看板` 搜不到 `设计 看板` 那种中间隔了空格的写法，反之亦然
- 没有模糊匹配和拼音/错字容错
- 正文片段只取「第一个命中的块」，多词分处不同块时只展示其中一处
- 结果不显示所属空间（跨空间同名文档只能靠上下文分辨）
- 记录命中会跳到集合首页，不会定位到那一行

---

## Week 10：视觉打磨（进行中）

巡检方式：orca 浏览器逐屏截图（集合表格 / 看板 / 列表 / 记录弹窗 / 文档 / 审计面板，浅色与深色各一遍），另用 Playwright 在 400×860 视口跑窄屏检查并测量横向溢出。

### 已修

| 问题 | 原因 | 处理 |
|---|---|---|
| 检索面板按 Esc 关不掉 | 键盘监听只挂在 input 上，焦点一落到结果项就失效 | 改挂 `document`，与记录弹窗一致 |
| 集合表格底部恒有一条横向滚动条 | 列宽拖拽手柄 `right: -4px` 伸出单元格，撑出 4px 溢出 | 手柄收进单元格内（`right: 0`，竖线贴右缘） |
| 宽屏下表格右侧大片留白 | `.collectionPane` 限 1120px，`.wrap` 又限 1100px，两层各卡一次 | 两层上限统一为 1440px，常规窗口铺满；实测 1423px 无溢出 |
| 记录弹窗关闭按钮像裸文字 | 32×32 点击区在，但 `✕` 字号继承 13px | 字号提到 16px |
| 窄屏检索结果行只有 28px | 桌面密度直接搬到触屏 | `max-width: 640px` 下结果行 `min-height: 44px` |

### 窄屏实测（400px）

| 界面 | 结果 |
|---|---|
| 首页 | `scrollWidth === 400`，无横向滚动 |
| 集合表格 | 滚动容器 350/350，无溢出 |
| 看板 | 列纵向堆叠，无横向滚动 |
| 文档 | 正文单栏，无横向滚动 |
| 检索面板 | 宽 368，左右各 16px，结果行 44px |

### 待办

- 看板列在窄屏是纵向堆叠，用户要横向滑看多列时没有入口
- 记录弹窗在 400px 下接近满屏，`85vh` 上限下的滚动区域还没实测

## Week 11：响应式与性能（进行中）

### 拆包

生产构建原本是**单个 1.16 MB 的 chunk**，编辑器栈（Tiptap / ProseMirror / Yjs / Hocuspocus）连同它带来的体积，登录页和只读视图都要一起下载。现在按依赖分组：

| chunk | 体积（gzip） | 何时加载 |
|---|---|---|
| `index` | 122 kB（42 kB） | 首屏 |
| `react` | 223 kB（69 kB） | 首屏 |
| `vendor` | 82 kB（33 kB） | 首屏 |
| `zod` | 88 kB（25 kB） | 首屏 |
| `editor` | 603 kB（184 kB） | 打开文档时 |
| `EditorPane` | 27 kB（10 kB） | 打开文档时 |
| `ComponentShowcase` | 9 kB（3 kB） | 仅 `?showcase` |

首屏从 1.16 MB 降到约 515 kB（未压缩），其中编辑器的 630 kB 完全移出首屏路径。

拆包规则在 `manualChunks` 里把编辑器栈**连同传递依赖**一起归组。第一版只列了 `@tiptap|prosemirror-|yjs@|y-protocols@|@hocuspocus`，Rollup 报 `Circular chunk: editor -> vendor -> editor`：`orderedmap`、`rope-sequence`、`w3c-keyname`、`lib0` 落进 vendor，又反向静态引用 editor。补齐这批之后警告仍在，用 Vite JS API 打印各 chunk 的模块构成才看到剩下的 `y-prosemirror`、`y-indexeddb` 也在 vendor —— 它们由 `packages/editor/src/ydoc.ts` 引入，同时又与 `@tiptap/y-tiptap` 双向引用。补全后警告消失，vendor 从 115 kB 降到 82 kB。

### 按需加载引发的回归（已修）

把 `EditorPane` 换成 `React.lazy` 后，打开任何文档都是**空白画布，随后整页变白**——侧栏、导航全没了。

| 现象 | 根因 |
|---|---|
| `.tiptap` 不出现，`root` 被清空 | `BlockHandle` 读 `editor.view.dom` 时 view 已不存在，抛错冒到 root，又没有错误边界，React 卸载整棵树 |
| `editor` 非空但 view 为空 | `useEditor` 的 `immediatelyRender` 默认 `true`，会在**渲染阶段**就 `new Editor()` 并挂一个游离 div，同时起一个 **1 ms 定时器**：若组件还没提交完就销毁它。按需加载下 chunk 解析把这段窗口拉长，定时器先跑，`editorView` 被置空 |

两处一起处理：

- `EditorPane` 设 `immediatelyRender: false`，实例改在挂载后才创建，从出生起就是活的；顺带也符合 React 并发渲染（渲染阶段不该产生副作用）
- `BlockHandle` 所有 `editor.view` 读取改为 `live(editor)` 判断（`isDestroyed` 在 view 为空时也为 `true`），交给一个已销毁的实例时安静退出而不是抛错

### 错误边界

编辑器栈里任何一处抛错原本都会白屏。新增 `EditorBoundary` 包住编辑区：显示「编辑区出错了 / 换一篇再回来通常就好了 / 重试」，侧栏和标题栏保持可用。切换文档时清空错误状态，避免上一篇的错粘到下一篇。

验证方式：临时在 `EditorPane` 渲染前按 `sessionStorage` 标记抛错，确认 `role="alert"` 出现、重试按钮可点、侧栏 17 个入口仍在、`root` 仍有 19 KB 内容、`pageerror` 为空；验完即撤回探针。

### 浏览器验收（1440×900，Playwright）

| 检查项 | 结果 |
|---|---|
| 打开 README | `.tiptap` 出现，949 个块，控制台零错误 |
| 正文输入 | 输入可见并同步到协作端，验后已删除测试文字 |
| ⌘K 空查询 | 23 条最近编辑 |
| ⌘K 输入关键词 | 16 条命中，`<mark>` 高亮正常 |
| Esc 关闭面板 | 关闭成功 |
| 切到集合 | 表格正常渲染，整页未刷新 |
| 注入异常 | 错误边界接管，页面其余部分可用 |

### 文件变更

- `apps/web/src/editor/EditorPane.tsx`：`immediatelyRender: false`
- `apps/web/src/editor/blocks/BlockHandle.tsx`：新增 `live()`，替换全部 `editor.view` 前置判断
- `apps/web/src/editor/EditorBoundary.tsx`、`EditorBoundary.module.css`：新增
- `apps/web/src/layout/Shell.tsx`：`EditorBoundary` + `Suspense` 包住懒加载的 `EditorPane`
- `apps/web/src/App.tsx`：`ComponentShowcase` 改懒加载
- `apps/web/src/layout/Shell.tsx`：侧栏行改走 `openById`
- `apps/web/src/editor/collection/KanbanView.module.css`：窄屏保留横向滑看 + scroll-snap
- `apps/web/src/editor/collection/RecordPeek.module.css`：窄屏改为底部抽屉
- `apps/web/vite.config.ts`、`vite.acceptance.config.ts`：`manualChunks` 分组（含 `y-prosemirror`、`y-indexeddb` 等传递依赖）

### 窄屏（承接 Week 10）

| 问题 | 原因 | 处理 |
|---|---|---|
| 侧栏点记录节点打不开集合 | 侧栏行的 `onSelect` 是 `selectNode`，绕过了 Week 9 加的记录→集合路由；记录没有正文，只能得到空白编辑区 | 侧栏行改走 `openById`，与检索面板、双链共用同一套解析 |
| 400px 下看板纵向堆叠，看不出还有几列 | `max-width: 768px` 把 `.board` 改成 `flex-direction: column; overflow-x: visible` | 窄屏保持横排：列固定 280px，容器 `overflow-x: auto` + `scroll-snap-type: x proximity`，露出一截下一列作为可滑动提示 |
| 400px 下记录弹窗是居中卡片，上下漏背景 | 只调了内边距和 `max-height` | 改成底部抽屉：贴底、只有上圆角、`92dvh` 上限、`env(safe-area-inset-bottom)` 让出 Home 条，入场改为上行 |

窄屏实测（400×860）：

| 界面 | 结果 |
|---|---|
| 首页 / 文档 / 集合 | `scrollWidth === 400`，无横向滚动 |
| 文档状态栏 | 67px 宽，落在视口内，无溢出 |
| 看板 | 20 列，容器 352px / 内容 1168px，`overflow-x: auto`，`scrollLeft=592` 后页面本身不横移 |
| 记录弹窗 | 宽 400、贴底（底部间隙 0）、`border-radius: 10px 10px 0 0`、无横向溢出 |

桌面回归（1440×900）：文档 949 块正常渲染、侧栏点记录正确打开集合、看板 20 列横排、记录弹窗仍是 520px 居中卡片，控制台零错误。

### 窄屏触屏：块拖拽与多选操作条

实测发现的问题不在「落点」，而是**触屏根本进不去**：把手只由 `pointermove` 悬停驱动，手指没有 hover，点正文后把手与操作条都不出现，块拖拽和多选在手机上完全不可达。鼠标口径下（400px 悬停）位置本来就正常。

| 问题 | 原因 | 处理 |
|---|---|---|
| 触屏点正文不出把手 | 悬停监听只认 `pointermove` | 触屏 `pointerup` 时按点击位置定位顶层块，直接把把手落到那一块；抬手位移 >8px 视为滚动，不冒把手 |
| 触屏没有 Shift，无法进多选 | 入口只有「Shift+点把手」和 `⌘⇧A` | 触屏点把手 = 选中该块；已在多选时，点别的块 = 把「头」挪过去。扩展动作推迟到 `click`——触屏的 `mousedown` 在 `pointerup` 之后补发，它带来的文本选区会把刚设好的块选区清掉（第一版就栽在这里，点第二块直接退出多选） |
| 把手 22px、操作条按钮 32px，够不到 44px | 内联尺寸要跟块首行对齐，不能放大 | 把手用 `::after` 向左、向上下各借 11px（右侧只借 2px，避免盖住正文误触），实测命中区 35×44；操作条按钮触屏下 40×40 |
| 选区一长，操作条跟着第一块滚出屏幕 | 条锚在**第一块**上，没有可视带约束 | 按正文滚动容器的可视带钳制，留 8px 内缩；向上展开时占 `[top-barH, top]`，向下时占 `[top, top+barH]`，两种朝向分开算边界 |
| 滚动后操作条不再重算 | `scrollParent()` 只看 `scrollHeight > clientHeight`，而它在正文加载完之前就跑了，那时容器还没超出高度，于是被跳过、绑到了 `document` | 只看 `overflow` 声明；滚动监听改挂 `document` 捕获阶段（滚动不冒泡，捕获能收到），不再猜谁是滚动容器 |
| 操作条高度按桌面 34px 估，触屏按钮变大后会顶到容器上沿 | 翻转阈值与钳制都要真实高度 | 读到 `offsetHeight` 后补算一次（依赖只取 `run.count`/`run.flip` 两个原始值，避免依赖对象无限重跑） |

触屏验收（400×860，`hasTouch` + `isMobile`，Playwright）：

| 检查项 | 结果 |
|---|---|
| 点正文唤出把手 | 22×22 视觉尺寸，命中区 35×44，x=18 不越左沿 |
| 点把手进多选 | 1 块，操作条 251×50，按钮 40×40，右沿 297 < 400 |
| 连点正文扩展 | 1 → 2 → 3 → 5 → 9 块，操作条始终在可视带内（y 117 → 53） |
| 点「整段上移」 | 块序变化，块选区保留（9 块） |
| 滚动 700px | 操作条重新钳制在 y=53，可见 |
| 点「退出多选」 | 操作条消失 |
| 拖动把手 | 块从 1 位移到 3 位，插入线清除 |
| pageerror | 0 |

桌面回归（1440×900）：悬停把手仍是 22px、操作条按钮仍 32×32、位置正常，鼠标拖拽仍能移动块，pageerror 0。

验收写了真实数据又拖动了 README 的块，验后已确认块序复原、55 块 7256 字符无丢失；临时脚本放在 `misc/`（已 gitignore），已删除。

`tsc --noEmit` 干净，单测 13/13 通过，生产构建无循环 chunk（`EditorPane` 29.08 kB、`vendor` 82.49 kB、`editor` 603.39 kB）。

### 待办

- 触屏多选只能连点扩展，没有「拖选一段」的手势；拖拽把手时也没有触感反馈（`navigator.vibrate` 未接）
- 触屏下移动块用拖拽，但长文档里没有自动滚动，拖到屏幕边缘不会跟着滚
- 抽屉侧滑只按位移判定，没有速度判定：快速轻扫一小段不会关闭
- 空状态没有「示例文档模板」；计划里的「视频教程（可选）」不做

### 窄屏抽屉侧滑 / 编辑器骨架屏 / 空状态入口

Week 11 剩下三项。验收脚本 26 项全过（1440×900 鼠标 + 400×860 触屏）。

**侧滑关闭**（仅窄屏，仅手指）

| 问题 | 原因 | 处理 |
|---|---|---|
| 横向拖动到第一个 `pointermove` 就收到 `pointercancel`，手势丢失 | 侧栏内层的 `.navTree`（`overflow: auto`）先认领了这次滑动；只在 `.rail` 上写 `touch-action` 不管用——浏览器取的是命中元素到滚动容器这一串的交集，而且按下那一刻就定好了 | 在 `@media (max-width: 1023px)` 里给抽屉**和它的每个后代**声明 `touch-action: pan-y pinch-zoom`。纵向仍归浏览器，横向才到 `pointermove` |
| 短滑（40px）也把抽屉关掉 | `pointercancel` 的 `clientX/clientY` 都是 0，拿它算位移得到「滑了 240px」 | 取消一律按弹回处理，不读坐标 |
| 松开后抽屉先弹回原位再消失 | 先清内联 `transform` 再调 `closeOverlays()`，中间渲染了一帧打开态 | 自己先 `transition` 到关闭位，等 React 提交 `data-drawer-open` 后再撤内联样式（170ms 定时器） |
| 手势挂错元素 | 顶栏的面包屑也是 `<nav>`，`closest("nav")` 会命中它 | 按 `aria-label` 精确匹配「工作区导航」/「详情面板」 |
| 滑完手指落点补发 `click`，顺手选中了一个文档 | 触屏在 `pointerup` 之后补发 click | 记录 `lastSwipeEnd`，300ms 内的 click 在捕获阶段拦掉 |
| 鼠标拖拽会不会误触发 | — | 入口判 `pointerType === "mouse"` 直接返回，实测不触发 |

阈值：`max(56, 抽屉宽 × 0.3)`（264px 侧栏 → 79px，320px 面板 → 96px）。方向不对（左滑面板、右滑侧栏）与纵向分量更大时都不接管。

**骨架屏**：`Suspense` 的 fallback 从一行文字换成标题 + 7 条占位行（ARIA `aria-busy="true"`），实测 720×384，与最终正文同宽，替换时不跳。呼吸动画逐行错开 80ms，`prefers-reduced-motion` 下不动画。

**空状态三入口**：新建文档 / 导入 Markdown / 检索已有文档。第三项原计划是「连接 Agent」，但产品里没有这个流程——Agent 通过 MCP 接入，界面上只有状态指示，所以换成真实存在的检索。文案按「空间空 / 有文档但未选中」分两套。窄屏下折成两行（176×34 + 360×34），触控高度 34，全在首屏内。

**顺带修掉的测试脚手架问题**：`packages/sync` 的集成测试手写了 `["0001_init.sql", "0002_collab.sql"]` 迁移清单，落库代码开始写 `node_links`（0005 才建表）之后就挂了。改成按目录内全部 `.sql` 顺序执行，并且每次 `drop database ... with (force)` 重建——0003 的建表不带 `if not exists`，复用旧库会在第一条就炸。

验证：`tsc --noEmit` 干净；单测 153 项通过（blocks 6 / editor 112 / operations 17 / sync 18）；生产构建通过，chunk 划分无变化。


### 首屏预取 / 去 lazy / 相邻预取 / 虚拟化评估（2026-11-15）

**起因**：Week 11 最后三项性能工作。先在**生产包**上量基线（vite preview 5177，Playwright 1440×900），因为 dev 服务器每模块一个请求，数字会被放大一倍以上。

#### 1. 发现真实瓶颈：`lazy()` 的白等

5000 块文档的生产冷开是 **604ms**。逐段时间线（fetch / XHR / WS / MutationObserver 打点）显示点击后 **0→305ms 主线程空闲、无请求、无长任务**——不是加载，也不是解析。

继续打点定位：`import()` 在 **7ms** 就 resolve，`EditorPane` 的首次 render 也在 **7ms** 就开始，但 React 直到 **307ms** 才 commit。原因是 `lazy()` 的 payload 是异步解析的：**即使 chunk 已经预取好，首次读取仍会让 React 挂起一次再重试**，这一等就是 300ms。

处理：不用 `lazy()`，改成模块到手后把组件本身放进 state（`useEditorPaneComponent`），打开文档时同步挂载。`Suspense` 换成三元：组件未到位时显示原来的骨架屏。

结果：5000 块冷开 **621ms → 280ms**。

#### 2. 顺带修掉一个更严重的问题：编辑器栈进了首屏

`Shell.tsx` 静态 import `lib/doc-io.ts`，而 `doc-io` 静态 import `@syno/editor`（`getSchema` / `markdownToInputWithReport` / `treeToMarkdown`）。这条静态边让 **603 kB 的编辑器 chunk 在首屏第 5ms 就开始下载**，`EditorPane` 的懒加载等于白做。

处理：`doc-io` 改成 `loadEditor()` 缓存同一个 `import("@syno/editor")` Promise，导入/导出这些用户动作触发时才取模块。`prepareImport` 随之变成 async（6 处测试调用加 `await`）。类型改用 `import type`，不产生运行时代码。

结果：入口 chunk **125.03 kB → 94.89 kB**（gzip 42.70 → 31.51 kB），首屏不再请求编辑器栈。

#### 3. 空闲预取

`useIdleEditorPrefetch()` 在首帧后 `requestIdleCallback`（Safari 无此 API 时退化成 1200ms timeout）里预热 `EditorPane` chunk。实测在落页后 **278ms** 触发。A/B（各三轮）：**278/278/280ms 对 286/286/286ms**，稳定省 6–8ms。首开时省得不多（浏览器并行下载已经够快），但慢网络下这段就是纯赚，保留。

#### 4. 相邻文档预取 + 缓存先行

新增 `lib/doc-cache.ts`：进程内的文档元信息表。两个用途：

- `EditorPane` 的 `nodeMeta` 初值直接取缓存。点开的那一下侧栏本来就有标题，先画出来，`node.get` 回来再覆盖——不再「点开之后标题先空一下」。
- 打开一篇文档后，空闲时取侧栏顺序里前后各两篇的 `node.get`（`includeDoc: false`），写进同一张表。

实测（面包屑校验归属，避免读到上一篇的 textarea）：

| 场景 | 标题出现 | 正文就绪 |
|---|---|---|
| 冷开（无缓存） | 36ms | 23ms |
| 相邻预取命中 | **13ms** | **13ms** |

热切（同一会话里在有缓存的文档间来回切）**25–51ms**，均远低于 200ms 目标。

#### 5. 块级虚拟化：评估后不做

计划里写的是 react-window + 视口外占位。实测结论是不值得：

| 方案 | 打开 | 全程滚动 989 帧 p50 / max | >20ms 帧 | scrollHeight |
|---|---|---|---|---|
| 不做 | 280ms | 16.7 / 18.4ms | **0** | 212318（真实） |
| `content-visibility: auto` + 1px 占位 | 280ms | 16.7 / 20.9ms | 2 | 82614（估低） |
| `content-visibility: auto` + 44px 占位 | 280ms | 16.7 / 23.3ms | 8 | 293243（估高） |

5000 块（5001 个 DOM 节点）**本来就跑满 60fps**，打开耗时也不变——ProseMirror 照样为每块建节点，`content-visibility` 只省布局与绘制。它反而让滚动条长度来回跳（占位高度估不准），并把掉帧数从 0 抬到 8。

换成 react-window 式的真虚拟化，代价是文档模型与 DOM 不再一一对应：光标映射、输入法、块拖拽、协同远端选区全要重写——为了一个已经 60fps 的场景。**真正的长文档成本在打开那一刻建 5000 个节点（约 140ms）**，这部分靠上面的加载方式优化，不靠虚拟化。

#### 顺带：写入点结构校验（上一轮遗留）

`node.create` / `node.setBlocks` 之前只做 `normalizeTree`（结构自洽），不知道哪种块允许为空。生成器把列表子项写在 `items` 上被 zod 静默丢弃，落库一个空 `bulletList`，直到打开文档才报错。现在两处都调 `validateTree(tree, getSchema())`，三条拒绝路径都返回 400 并带块 ID。

#### 验证

- `tsc --noEmit` 干净
- 单测 176 项通过（blocks 6 / editor 112 / operations 17 / sync 18 / web 23）
- 浏览器验收 7/7：打开文档、协作已同步、正文可编辑（输入后字数 95→99）、切另一篇、切回内容仍在、刷新后冷开、pageerror 0
- 生产构建通过，`editor` chunk 608.27 kB（gzip 186.13）、入口 94.89 kB

### 待办

- 相邻预取只取元信息（标题/空间），不预热 Y.Doc：正文仍要等 IndexedDB + 协作同步，这一段的优化空间在协作层，不在 UI
- 冷开 280ms 的构成：约 20ms 挂载、约 40ms 请求 + IndexedDB、约 60ms WS 同步、约 140ms 建 5000 个块

## 协作二进制里的重复块 ID（2026-11-15 发现并修复）

### 现象

新增的保存回执让一个一直静默的问题露了出来：文档 `01M7CA1BAX3XP1YGVH93AZPEH4` 每次节流落库都失败，
`persist failed ... 文档里出现重复的块 ID: 01M7CA1BAXYAZRE6974854DZ6V`。编辑器里它看起来完全正常——
DOM 里 24 个块、6 个块 ID，每个出现三次。

### 定位

`node.get` 的块树是干净的（6 块、无重复），所以坏的不是真相，是协作二进制。把它单独载进 Y.Doc 再投影，
直接抛重复 ID：

- 二进制里有 12 个不同 clientID 的结构，其中三个各写了 32 个 struct —— 正好是三次完整的 6 块播种
- 也就是说，「协作态缺失 → 用 `nodes.doc` 播种」跑了三次，三棵一模一样的树被当成三个客户端
  的并发插入合并进了同一篇文档

根因是 `treeToYDoc` 每次 `new Y.Doc()` 拿随机 clientID。三个连接在二进制还没写进库时同时 load，
都读到空、都播种；三份结构 ID 不同、内容相同，合并后块 ID 重复，此后投影永远失败，
二进制却照样每次被写回去（`store` 在 `persistDocument` 之前），越修越坏。

### 修复

1. **播种用固定 clientID**：`treeToYDoc(tree, schema, { clientId })` + `seedClientId(nodeId)`（FNV-1a）。
   重播出来的结构与库里已有的 `(client, clock)` 完全重合，合并是空操作。
   注意 Yjs 13.6.33 的 `Doc` 构造函数只接受 `guid/gc/meta/...`，**不认 `clientID`**，
   必须在构造之后、写入内容之前赋值——先播种再改 ID 无效，这点实测过。
2. **播种后立刻落一次二进制**：否则播种只活在内存里，第二个连接照样读不到。
3. **自愈**：`onLoadDocument` 载入二进制后调 `dedupeTopLevelBlocks`，删掉重复的顶层块并立刻落库。
   删除是 delete set，会同步给所有连接方，客户端 IndexedDB 镜像里的旧副本因此失效，
   不会再合并回来。`onStoreDocument` 落库前也清一次，防止内存里已被污染的文档继续写坏。
4. **回执补全**：`persistDocument` 返回 null（投影与库里逐块一致）时也回 `persisted`。
   之前这种情况不发回执，状态条永远停在「保存中」。
5. **客户端状态**：本地镜像回灌 IndexedDB 副本时 origin 是 persistence 实例，
   不是 provider，也不是用户改动——按 origin 跳过，避免刷新后误报「保存中」。

### 验证

- 中毒文档 `01M7CA1BAX3XP1YGVH93AZPEH4`：服务端日志
  `协作二进制里有 12 个重复块，已就地删除` → `persisted +6 -0 ~1`，之后二进制顶层 12、投影 12 块，无重复
- 浏览器：打开 → 12 块 → 编辑 → 「已保存」→ 刷新重开 → 内容与编辑都在、无重复、状态「已同步」
- 新建文档正常路径：3 块，打开/刷新重开都是 3 块、「已同步」、0 pageerror
- 单测 162 项通过（blocks 6 / editor 115 / operations 17 / sync 18 / server 6）；新增 3 项：
  固定 clientID 重复播种不叠、随机 clientID 会叠（记录失败模式）、`seedClientId` 稳定性
- `tsc -b` 除 `packages/ui` 的历史报错外干净

---

## 边注作者标记 + 手机底部抽屉（2026-11-15）

### 边注作者标记

正文左侧的 64px 边注此前一直空着：`AuthorTrace` 只往块上挂一条内嵌的 2px 边线，
段落一长就看不见，也说不清是谁写的。

- 新增 `apps/web/src/editor/AuthorGutter.tsx`（+ `.module.css`）：读顶层块的
  `author`，连续同作者合成一段，段首 18px 圆牌（Agent 实色 `--agent`、他人描边）
  + 2px 竖轨，悬停显示「名字（Agent 编辑）」
- 只标别人。本人写的块不标；`author` 为空的块既不画也**断开**前后段，
  否则竖轨会跨过整段来路不明的文字
- 名字来自 `principal.list`（`displayName || handle`），取不到时退回 id 尾号
- 重测由 rAF 合并，块位置签名不变就不 `setState`，按键期间不重建节点
- 窄画布（`@container canvas (max-width: 600px)`）整层隐藏，退回块内边线，标记不丢

实测（`01M7CA1BAX3XP1YGVH93AZPEH4`，混合作者文档）：

| 登录身份 | 标记 | 圆牌 | 位置 |
|---|---|---|---|
| 人类 | Agent 的 3 段合为一条 | `P` / Agent 实色 | top 332、高 106 |
| Agent | 人类的 3 段合为一条 | `C` / 他人描边 | top 202、高 116 |

`.body` 左边 466px，边注层 `left: -52px` → x=414，与拖拽把手（-28 ~ -6）不重叠。
560px 视口下边注层隐藏，3 个 `is-agent` 块仍带内嵌边线。

### 手机底部抽屉（Panel）

`≤767px` 时详情面板从右侧抽屉改成底部抽屉：`inset: auto 0 0 0`，
高 `min(75dvh, 640px)`，上缘 10px 圆角 + 36×4 抓握条，入场 `sheetIn` 200ms
（`prefers-reduced-motion` 关闭）。理由：375px 屏上右侧抽屉把正文盖掉大半，
底部抽屉只占下半屏，还能边看正文边翻审计记录。

关键的一处坑：面板内的 `touch-action: pan-y`（原本为侧滑关闭设的）会让浏览器
先接走竖直拖动，指针事件直接 cancel，拖不动。所以抓握条是一个独立元素
`data-grab`，自带 `touch-action: none`，竖向下滑只从它起算；列表区域仍是滚动。

CDP 真触摸实测：375×812 下拖 240px 松手 → 卸载关闭；拖 30px → 弹回
（拖动中 `translateY(240)`）。断点实测：

| 视口宽 | 形态 |
|---|---|
| 1440 / 900px | 右侧 320px 栏，圆角 0，无抓握条 |
| 767 / 600px | 底部抽屉，x=0、高 640、圆角 10px、抓握条可见 |

### 未做，且有依赖

「块引用计数显示在边注」卡在数据缺失：`node_links` 只有「文档 → 文档」，
没有目标块列，正文也只有 `/p/<nodeId>` 页面链接。需要先做块级引用
（`((blockId))` → 链接带 `#<blockId>` → `node_links.target_block_id`），
不做假计数。

## Week 1/2 计划核对（2026-11-15）

计划里 Week 1/2 的勾选停在零，但组件与编辑器交互大半早已在跑。逐条对代码核了
一遍，把「已做」勾上、把「做了一半」标成 `[~]` 并写清缺哪一半，避免以后再按
零状态重做一遍。

### 已经完整可用的

- **Button**：三变体 × 五态 × 三尺寸、左右图标、loading（spinner 同时置
  `disabled`）。Storybook 不引入，视觉验收走 `/?showcase`。
- **Input**：图标槽、错误态（`aria-invalid` + `aria-describedby` +
  `role="alert"`）、原生 `disabled` / `autoFocus` 透传。
- **Toast**：四类型、`duration` 可配（0 = 不自动关）、可关闭、堆叠、右侧滑入。
- **tokens.css**：35 个 token 与 MASTER.md 对齐；`global.css` 的最小 reset、
  Google Fonts、滚动条、`:focus-visible`（故意排除 `contenteditable`）都在。
- **斜杠菜单**：图标 + 描述、过滤、↑↓ 循环 + Enter + Esc。
- **块拖拽**：自研指针拖放（原生 DnD 会让块换 ID），handle 淡入、`.dropLine`
  放置线、根层互拖天然挡住「拖进自己的子块」。
- **块 hover**：背景 100ms 过渡，手柄绝对定位在边注，不动行高。

### 真缺的，按代价排序

1. **Modal 没有焦点锁定**（`Modal.tsx` 只接了 Esc）。打开后 Tab 会穿到遮罩
   后的页面。这是无障碍硬伤，比下面几条都优先。
2. **深色模式阴影不可见**：`--shadow-sm/md/pop` 三档全是 `rgba(25,26,23,…)`，
   深色纸面 `#16171A` 上等于没有。13 处 `var(--shadow-*)` 现在纯靠 1px
   `--hairline` 分界。要在两个深色块里重定义。
3. **没有主题切换入口**：`data-theme` 只在 CSS 里被读，没有任何代码写它。
   只能跟系统，`[data-theme="light"]` 分支等于死代码。
4. **Select 是原生 `<select>` 的皮**：搜索过滤 / 多选 / 虚拟滚动都没有，
   键盘导航是浏览器给的。这三项要一起换成自绘 combobox，不单独补。
5. 编辑器图片没有 `loading="lazy"`（Tiptap 默认 renderHTML），懒加载整条没做。
6. 斜杠菜单没分组、没入场动画；拖拽没有跟随指针的 ghost，被拖的块也不变透明。

### 决定不做的

- **Tailwind 配置**：全项目 CSS Modules，没有依赖也没有 `tailwind.config.js`。
  token 以 CSS 变量被 `var()` 直接消费，再映射一层 Tailwind 是净负担。
- **长文档虚拟化**：`progress.md` 已有实测结论（5000 块本就 60fps，
  `content-visibility` 把掉帧从 0 抬到 8），成本在打开时建节点，已由预取解决。

### 本轮补上的三处（2026-11-15）

1. **Modal 焦点锁定**。打开时把焦点送进弹层，Tab / Shift+Tab 在首个与末个
   可聚焦元素之间环绕，焦点若已在弹层外则一律拉回第一个；关闭后归还给触发
   元素（否则焦点随 portal 丢掉，键盘用户从 document.body 起算）。
   浏览器实测：打开落在「关闭」→ 连按 5 次 Tab「取消 / 确认 / 关闭 / 取消 /
   确认」，`contains(activeElement)` 全程为 true，0 次漏出；Esc 关闭后焦点
   回到「打开模态框」。
2. **深色阴影**。`--shadow-sm/md/pop` 在 `prefers-color-scheme: dark` 与
   `[data-theme="dark"]` 两处各重定义一次（纯黑 + 更高不透明度）。实测深色
   `.modal-content` 的计算值是 `rgba(0,0,0,.45) 0 1px 2px, rgba(0,0,0,.7)
   0 8px 24px -8px`，亮色仍是原值。
3. **正文图片懒加载**。`Image.extend({ renderHTML })` 补 `loading="lazy"` 与
   `decoding="async"`，属性集不变（`src/alt/title`），Yjs 与 Markdown 不受影响。
   实测不能只看属性：新插入的图永远在光标处（在视口内），必然立刻加载。
   改成导入一篇「400 段 + 末尾图片」的文档，图落在 10788px 处、网络请求数
   为 **0**；`scrollIntoView` 之后请求数变 1，`naturalWidth` 600、高 300。
   另一种坑：距首屏只差 1115px 的图片仍会被 Chrome 提前预取（`loading=lazy`
   的阈值随视口与 `effectiveType` 放大，4g 下约 1250px），所以验证必须把图
   推得足够远，否则会误判成「懒加载没生效」。

`packages/editor` 115 个测试全过；`packages/ui`、`packages/editor`、`apps/web`
三处 `tsc --noEmit` 均 exit 0。

### 本轮补上的两处（2026-11-15，续）

4. **图片加载失败占位**。`packages/editor/src/image-fallback.ts` 的
   `ImageFallback` 扩展，已加进 `synoExtensions()`。
   关键是不能改 `src`：它是 schema 属性，ProseMirror 的 `registerMutation`
   对 `attributes` 类型的 mutation 不做忽略（`src/alt/title` 都算内容），
   重新解析后会把改过的值写回 state —— 占位图会变成「一次真实编辑」，
   进 Yjs、进历史、触发保存。所以只打 schema 里没有的 `data-broken="1"`，
   原地址另存 `data-broken-src`（不能放 `title`，它同样是 schema 属性）。
   `img` 的 `error` 不冒泡，监听必须挂在编辑器根的**捕获阶段**；监听挂上
   之前就已失败的图（缓存命中、首屏同步解码）靠 `complete && naturalWidth
   === 0` 补扫，每次 update 也扫一遍。
   浏览器实测（一篇里同时放 200 与 404 两张图）：正常图 `data-broken` 为
   null、`border: none`、高 24px；404 图 `data-broken="1"`、`border: dashed`、
   高 120px、`data-broken-src` 是原地址。`node.get` 回读块树，`broken`
   字段出现 **0** 次，存的是 `props.src` 原地址。切走再切回（EditorPane
   重挂载）占位重新出现；把地址改成可访问后标记自动清除。
   踩到的假失败：一开始手拼的 base64 PNG 是坏的，`network 200` 但浏览器
   解码失败（`naturalWidth` 0），正常图被误判成失败——用 Python 现生成一张
   40×24 的真 PNG 后判定才准。验证「不误标」时图片源本身必须先证明能解码。

5. **新文档空状态引导**。`EditorPane.tsx` 里一层 `.emptyGuide` 覆盖层：
   44px 图标框 + 「开始写点什么」+ `/`、`[[`、`⌘K` 三个 `<kbd>`，条件是
   `editor.isEmpty && !loadError`。刻意做成 DOM 覆盖层而不是文档节点：
   绝对定位 + `pointer-events: none`，不进 Yjs、不参与协同、不触发保存，
   点击直接穿透到编辑区。
   实测：新建文档出现（796×71，图标 44×44，3 个 kbd），点引导区正中光标
   落进编辑区，输入一个字后消失，`Ctrl+A`+Backspace 清空后回来，重载已有
   内容的文档不显示（不闪）。

### 顺带发现的缺口（未做）

- **没有 URL 路由**：`activeNode` 只是 `Shell.tsx` 里的 `useState`
  （`Shell.tsx:149`），没有 `pushState` / `pathname`。刷新或从外部链接进来
  一律回到首页，当前文档丢失。深链、分享、浏览器后退都依赖它，属于
  Week 3 之前的底座，不在本轮的「UI 细节」范围内，先记下。

### 本轮补上的两处（2026-11-15，再续）

6. **主题切换 UI**。`apps/web/src/lib/theme.ts` 定义三态（`system` / `light` /
   `dark`）与读写，侧栏底部放主题按钮（与退出登录并列，折叠成 48px 图标条时
   仍可用），点一次换下一个，`data-theme-pref` 供测试定位。
   无闪烁的关键不在 React：模块要等 bundle 下载执行完，那时已经画过一帧，
   所以 `apps/web/index.html` 里加了一段同步内联脚本，在加载 `/src/main.tsx`
   之前就把 `localStorage['syno-theme']` 写成 `<html data-theme>`。
   实测：点为暗后刷新，`readystatechange:interactive` 时刻（15ms）`data-theme`
   已是 `dark`；从 `DOMContentLoaded` 起逐帧采 body 背景色，整个绘制期间只
   出现过 `rgb(22,23,26)` 一种，没有亮色帧。另测三态语义：系统模式跟随
   `emulateMedia` 在 `rgb(22,23,26)` / `rgb(251,250,247)` 间切换；强制亮时把
   OS 设成暗仍是亮色（`data-theme="light"` 让 `:root:not([data-theme="light"])`
   那段不生效）；点回系统时属性被移除、`localStorage` 记 `system`。

7. **showcase 的受控字段警告**。`/?showcase` 上那条「`value` prop without an
   `onChange` handler」来自「错误示例」和「禁用状态」两个只读展示的 `Input` ——
   它们传 `value` 只是给样式看。改成 `defaultValue` + `readOnly`，警告消失
   （复跑后 console error/warning 共 0 条）。

## sort_key 排序规则修复（2026-11-15，已验证）

### 修复范围

| 步骤 | 文件 | 内容 |
|------|------|------|
| 迁移 0006 | `packages/db/migrations/0006_sort_key_collation.sql` | `nodes.sort_key` / `spaces.sort_key` 列改 `COLLATE "C"`，重建索引 |
| 迁移 0007 | `packages/db/migrations/0007_sort_key_rekey.sql` | 修复 2 个被删除行与活行共享键 `V` 的情况 |
| 迁移 0008 | `packages/db/migrations/0008_sort_key_rekey_all.sql` | 修复剩余 7 个重复键组（全是已删除行，键均为 `l`）；按创建顺序重新编为两位 base62 |
| 查询侧 | `nodes.ts` / `collections.ts` / `spaces.ts` / `mirror.ts` / `scripts/mirror.ts` | 所有 `order by sort_key` 改为 `order by sort_key collate "C"` |

### 验证数据（Playwright + DB 直查，2026-11-15）

集合「排序键验收」（5 行预填 + 新增 2 行）：

| 行 | sort_key | 状态 |
|----|----------|------|
| 行1 | `V`  | live |
| 行2 | `l`  | live |
| 行3 | `t`  | live |
| 行4 | `x`  | live |
| 行5 | `z`  | live |
| (新增 1) | `zV` | live |
| (新增 2) | `zl` | live |

- 字节序：`V(0x56) < l(0x6C) < t(0x74) < x(0x78) < z(0x7A) < zV < zl` ✅
- 全库重复键组：**0** ✅
- 浏览器展示顺序与 DB 顺序一致 ✅
- 新增行持续追加到末尾 ✅

## Week 3 表格：筛选 / 多字段排序 / 单元格键盘（2026-11-15）

- 服务端 `collection.query`：新增 `notContains`；`matchesFilter` 改为导出并加
  单测（`packages/operations` 20/20）。修了日期比较：原来 `Number("2026-11-15")`
  是 NaN，日期的 gt/lt 永远不命中。
- **API 服务要手动重启**：8787 上跑的是不带 watch 的 `tsx src/main.ts`，改
  `packages/operations` 后旧 schema 还在，`notContains` 被拒。
- 前端：`FilterPanel.tsx`（只做 AND）、Shift+点击多字段排序、Enter 下一行 /
  Esc 撤销编辑。实测数字记在 `implementation-plan.md` Week 3。

### 发现的数据层 bug（未修，等确认）：sort_key 排序规则不一致

`keyBetween`（`packages/shared/src/index.ts`）按**字节序**生成键（`0-9 < A-Z < a-z`），
但库的排序规则是 `en_US.utf8`，大小写字母交错比较。`nextSortKey` 用
`order by sort_key desc limit 1` 取「最大键」，在这个规则下取到的不是字节序最大的键，
生成的新键就会和已有兄弟撞上。实测：54 个活节点里 51 个落在重复键组里（4 组），
2 个兄弟组在两种规则下顺序不同；`spaces` 也有 1 组重复。后果：新增行不一定排在末尾，
同键的行靠 id 决定先后。游标分页用的是 `(sort_key, id) >`，重复键本身不丢行，
但前端（字节序）和数据库（en_US）对顺序的理解不一致。
修复需要迁移：`sort_key` 列改为 `collate "C"`（nodes、spaces，连同索引），并给
现有重复键重新排键。这会改变现有数据的顺序，先停下等确认。

## M3-B 信任阶梯 + 驳回理由回传（2026-11-18，已验收）

对应 `docs/04-roadmap.md` M3 的「信任阶梯：批准 N 次后自动执行；可一键降级」和验收条「驳回理由回传给 Agent」。

### 做了什么

- migration 0011：`proposals.reject_reason`（驳回理由单独存，不覆盖 Agent 写的 rationale）、`principals.trust_reset_at`（统计窗口起点）。
- `packages/operations/src/trust.ts`：规则集中在一处——自上次降级以来被批准 ≥ 10 次且被驳回 < 2 次 → 自动升到 L3；L3 起 L2 操作免审批，L3 操作无论等级一律审批。
- `proposal.approve` 返回 `promoted`，升级写 `agent.trust.promote` 审计；`agent.update` 调低等级写 `agent.trust.demote` 并重置统计窗口。
- 新 op `agent.trustStatus`（人类和 Agent 自己都能查进度）；`proposal.list` 支持 `mine`，返回 `rejectReason`。
- `humanOnly`：审批、改信任等级只允许人类，检查放在提案闸门之前（否则 Agent 的调用会先变成提案）。
- 批准以提案作者身份重放；作者被暂停时批准失败、提案保持待审。
- 前端：收件箱批准后提示升级；驳回时填理由。Agent 详情页显示进度条、统计窗口和「一键降级到 L0」。

### 验收

- ✅ 集成测试 `apps/server/src/trust-ladder.test.ts`（临时库，8/8）：L0 时 L2 进提案；L3 删除进提案，驳回后文档仍在、理由回传；Agent 不能批准、不能改自己的等级；作者被暂停时批准失败；批准满 10 次升到 L3；L3 时 L2 直接执行、L3 仍进提案；降级后计数清零；审计链完整。server 14/14、operations 27/27、typecheck 通过。
- ✅ 浏览器（Playwright，`.tmp/test-m3b.mjs`，21/21，截图在 `.tmp/shots/m3b/`）：进度条 9/10 → 收件箱批准第 10 次提示「从 L0 升到 L3」→ 驳回「删除高引用文档」并填理由（库里 `reject_reason` 有值，文档未删）→ 详情页「已获自动执行资格」→ 一键降级后显示 0/10、「统计自上次降级…起」，审计有 `agent.trust.demote`。
- 验收数据保留：Agent @trust-ladder（`01M7PS6772K8M3GF5ZH04X6951`），侧栏「信任阶梯验收」文件夹；造数脚本 `.tmp/seed-m3b-trust.ts`。

### 未做

- 收件箱里提案标题用的是 op 名（「删除节点」），看不出目标是哪篇文档；之后把目标标题拼进去。
- M3 其余项：风险分级引擎（敏感度 × 影响面）、部分接受、收件箱四类、授权矩阵 UI、OAuth、事件订阅。

## M3 提案理由透传 + 收件箱可读变更说明（2026-11-18，已验收）

补齐 M3 验收标准「人类在收件箱里 30 秒内看懂」的最后两块拼图：所有可转提案的操作统一支持 `rationale`，且收件箱详情不再裸露 JSON / `nodeId` 或横向溢出。

### 做了什么

- `packages/operations/src/index.ts`：注册表 `withRationale()` 自动为所有非 `humanOnly` 的 L2/L3 操作注入可选 `rationale` 字段，Zod 不再剥掉 `node.delete` / `node.move` / `space.create` 等操作的理由，MCP 工具契约同步暴露。
- `packages/operations/src/ops/nodes.ts`：修复 `node.create` 创建带初始块树的文档时漏调 `syncNodeLinks` 的问题（否则初始外链/内链不会进入反向链接索引）。
- `packages/operations/src/proposal-describe.ts` + `ops/proposals.ts`：为待审提案生成逐条中文影响说明 `changes[].effects`（`node.delete` 连带子页面与审阅人可见的反向链接失效告警、`node.move` 原位置→目标位置、`node.setBlocks` / `node.patchBlocks` 块级增删改前后对比、容器块提取子块摘要、`space.create` / `grant.create`）。
- `apps/web/src/proposals/ProposalInbox.tsx` + `ProposalDiff.tsx` 及对应样式：去掉详情区原始 JSON 与额外请求，直接渲染中文「变更说明」卡片（`+` / `−` / `~` / `→` / `!` 标记 + 语义底色），打开收件箱默认选中首条待审提案，全部颜色/圆角/字号复用 `tokens.css` 变量，消除横向滚动溢出。

### 验收

- ✅ 单元与集成测试：`@syno/operations` 27/27、`@syno/server` 17/17（含 `trust-ladder.test.ts` 新增理由透传、逐条影响说明、MCP `rationale` 契约用例）、`pnpm typecheck`、`pnpm --filter @syno/web build` 全部通过。
- ✅ 浏览器验收（Playwright，`.tmp/test-m3-describe.mjs`，21/21，截图在 `.tmp/shots/m3-describe/`）：1440×900 与 760×900 窄视口均无横向溢出、无 `nodeId`/JSON 裸露、无控制台报错；逐一核验删除（含子页面 + 反向链接失效告警）、块级补丁（删容器块 + 改文字 + 插入）、移动节点及历史遗留提案。
- 验收数据保留（全程走 `OperationRegistry`，未读 `AGENT_PAT`）：「笔记」空间下目录「M3 验收 · 变更说明」（`01M7Q300H4C9V2NCEB7H2H5YVG`）及 `@m3-proposal-test` 发起的 3 条待审提案；造数脚本 `.tmp/seed-m3-describe.ts`。

