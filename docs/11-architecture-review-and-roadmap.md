# 同知 Syno 产品定位与源码实现深度评审报告与实施蓝本（2026-12）

> **评审基线**：Commit `2acd4fc`（`master` 分支，146,228 LOC across `apps/` & `packages/`，28 个 SQL 迁移，83 个注册操作，56 个 MCP 工具）  
> **评审方法**：设计论纲（`docs/01`–`10`）× 源码逐行实证 × 2025–2026 行业标杆横评（Linear Agents、Notion 3.0 Custom Agents、GitHub Copilot Coding Agent、Microsoft Entra Agent ID、Slack Agentforce、Obsidian Bases & MCP Apps SEP-1865）  
> **最新验收**为 2026-12-11 三分支合流后的全仓 CI 快照，见 §0。

---

## 0. 已拍板产品决策与实时执行进度看板

### 已确认战略决策（2026-12-09）

| 编号 | 决策议题 | 最终拍板结论 |
| :---: | :--- | :--- |
| **D11** | 共享 Agent 防混淆代理人（Confused Deputy）策略 | **权限交集模式（`Invoker ∩ Agent`）**：人类主动触发共享 Agent 时采用双主体委托（`act_by` + 权限交集）；仅后台定时/事件驱动的自治任务使用 Agent 显式授权范围 |
| **D12** | Obsidian 级扩展性首发切入点 | **先 Layer 1 声明式零代码底座**（页面属性一等编辑 + 跨库 `node.query` Syno Bases + 站内自动化 + 自定义 Prompt/Skill 库），**随后落地 Layer 3 MCP Apps（SEP-1865 沙箱 iframe）人机同源扩展** + Layer 4 SDK 与认证本地同步 |
| **D13** | 多 Agent 协作与防审阅疲劳边界 | **开放受限 Agent-to-Agent 子委托**（`scope ⊆ parent_scope`、`delegation_depth <= 2`、全链路审计）+ **Critic Agent 只读批注初审**（人类保留终审批准权） |
| **D14** | 执行节奏 | 报告落盘至 `docs/11-architecture-review-and-roadmap.md`，按 Phase 0 → Phase 3 分波次并行开发，每阶段通过全量 CI 门禁并原子提交 |

### 实时执行进度看板

| 阶段 | 名称 | 状态 | Commit SHA | 核心验收门禁与交付指标 |
| :--- | :--- | :---: | :--- | :--- |
| **Doc** | 评审报告与蓝本落盘 | `[x]` | `ffc9517` | `docs/11-architecture-review-and-roadmap.md` |
| **Phase 0** | P0 安全与数据正确性止血（P0-1 ~ P0-6） | `[x]` | `2a0c9ee` | Migration `0029` + 全量 CI 全绿（`diffTrees` 溯源落库、`space.create` 防提权、Yjs `/collab` 加固、提案基线 3-way 冲突检出、CIMD 真校验、`agent.create` 默认 `viewer`） |
| **Phase 1** | Notion 级深水区体验补齐与上帝组件拆解 | `[x]` | `b084e0a` | 持久化多视图 + 全视图游标分页 + Gallery/Timeline + 公式/OR 筛选/双向关联 + 实时光标 + 统一 `@mention` + 查找替换 + 富媒体/HTML&PDF 导出 + 离线 IndexedDB 缓存 + `Shell`/`TableView`/`EditorPane` 拆解 |
| **Phase 2** | 人机同权 2.0 与面向未来 AI 时代的协同内核 | `[x]` | `0311f89` | Migration `0030` + `principal_effective_access` + PG RLS + `Invoker ∩ Agent` + 空间级信任与熔断 + 全局急停 + 受限 A2A 任务 + Critic 初审 + Space Guidelines + 3-way 撤销 + H1/H2 分块 + 认识论检索 + 级联过期 + `context.pack` + MCP 防注入/MRTR/Tasks + 独立 Worker |
| **Phase 3** | Obsidian 级四层安全扩展生态（Declarative + MCP Apps + SDK + Sync） | `[x]` | `7e3514c` | Migration `0031` + 跨库 `node.query` + 知识图谱 + 自动化引擎 + 模板变量 + 自定义 Prompt/MCP 同步 + `BlockDescriptorRegistry` + `OperationRegistry` 运行时扩展 + MCP Apps SEP-1865 沙箱 iframe + 页面属性栏 + 主题包/快捷键 + `@syno/sdk` + HTTPS/PAT 增量同步 CLI |

#### 最终全仓 CI 验收快照（2026-12-11）

| 门禁 | 验收结果 |
| :--- | :--- |
| `pnpm install --frozen-lockfile --offline` | PASS，11 个工作区项目 |
| `pnpm migrate && pnpm migrate:lint` | PASS，非超级用户 `syno_owner` 在 PostgreSQL 18.7 空库顺序应用 `0001`–`0034`，迁移 lint 无违规 |
| `pnpm typecheck` | PASS，0 个类型错误 |
| `pnpm lint:design --strict` | PASS，扫描 90 个 `.module.css` 模块，0 违规 |
| `pnpm test` | PASS，7 个包共 **414/414**，0 失败、0 跳过 |
| `pnpm test:server` | PASS，PostgreSQL 18.7 集成测试 **153/153**，0 失败、0 跳过，含 13 条拆角色专项用例 |
| `pnpm --filter @syno/web build` | PASS，gzip 首屏 JS **108.9 / 110 KB**，首屏 CSS **11.1 / 14 KB**，打开文档增量 JS **326.0 / 330 KB** |


### 当前实现与后续修复

- Web 的六种集合视图共用游标查询。保存后的排序和筛选按内容复用，查询序号阻止旧响应覆盖新条件。IndexedDB 读缓存按已确认的工作区与主体分区，登录纪元变更会阻止旧请求回填。网络故障下离线队列按退避重试，协作服务明确拒绝鉴权时卸载编辑器与本地镜像。
- 人类编辑器的 `/` 菜单调用 `prompt.list` 加载并检索当前空间与工作区的自定义 Prompt/Skill。选中后按原文插入模板，保留参数占位符。MCP `prompts/list` 读取同一套自定义 Prompt 定义。
- MCP App 沙箱初始化返回主机版本、操作授权与主题。`syno/callOp` 通过 Syno 操作注册表，`tools/call` 经人工确认后才转发至注册的 MCP Server。宿主先写入 CSP，再解析远端 HTML。SDK 块协议类型来自 `@syno/blocks`，待审批提案单独列出。
- `BlockDescriptorRegistry` 为扩展块提供描述符注册入口，`queryView` 和 `mcpAppWidget` 已接入。核心内置块仍沿用现有 schema、转换和渲染代码，后续按块逐步收敛。
- 迁移 `0030` 引入物化权限与工作区 RLS。并行的 `0033` 加固使用 `FORCE ROW LEVEL SECURITY`、工作区上下文缺失时默认拒绝和独立应用数据库角色，系统引导与跨工作区任务通过显式上下文执行。
- 并行的 `0034` 为 Cron 规则持久化 `next_run_at`，由独立 Worker 领取到期规则并重算下一次执行时间。Critic 在提案创建时执行内置确定性预检，并向满足条件的已配置审阅 Agent 自动派发只读任务。Agent 运行时负责领取任务与追加初审意见，批准与驳回由人类执行。
- 合流验收使用实际 `syno_app` 数据库账号验证首次注册、密码登录和吊销、委托令牌、公开分享与评论、WebSocket 协作和 `node_collab` 写入。独立 Worker 消费 Outbox，执行 Webhook、事件自动化、Cron 与到期巡检，向量同步也在拆角色配置下通过。测试同时确认跨工作区访问和缺少事务上下文的查询按 RLS 拒绝。
- `node.get` 和 `node.list` 摘要应用双方块级读取拒绝规则。Web 写入成功后清理在途读请求的去重记录，同一游标的后续请求会重新读取。

---

## 1. 执行摘要（Executive Summary）

### 一句话总评

Syno 的**产品立意与核心数据模型在当前行业极具稀缺性**——以 `Principal`（主体一等）、`Change`（变更一等）、`Node`（知识一等）为底座，叠加单一 `OperationRegistry` 闸口、四维风险分级、信任阶梯、文档内行内提案与块级 `provenance` 溯源，在「文档级人机协同治理」这一细分命题上**领先于 Notion 3.0 Custom Agents 与 AFFiNE/Docmost**。仓库工程量也非常扎实（M0–M5、N1–N7、R1–R5、U1–U6、Phase A–C 均已落入代码）。

但源码级审计揭示了三个必须正视的现实：
1. **核心护城河上藏着 6 个 P0 级真实代码缺陷**——其中最致命的是 `diffTrees` 遗漏 `lastEdit` 与 `provenance` 导致人类点击「标记已复核」**静默丢弃不落库**、Agent 通过 `space.create` 直接拿 `owner` 权限、Yjs `/collab` 未拦截 Agent 与 `deny_write` 导致未审批写入毒化协作文档，以及提案缺乏乐观锁基线导致静默覆盖人类并发编辑。
2. **「人类体验替代 Notion」已达 80% 视觉与高频交互，但深水区存在若干「假完成」项**——数据库自定义多视图仅存 `localStorage`、全数据库视图硬编码 200 行静默截断、协同编辑器未挂多人光标、`@mention` 搜不到人和 Agent、离线 Service Worker 对 `POST /api/ops/*` 全失效。
3. **「Obsidian 级扩展性」目前是最大短板（几乎为空白）**——M6 插件壳删除后仅留孤儿表，编辑器/操作层/视图/Prompt 全部编译期写死；但这也是一次战略机会：Syno 不必背负 Obsidian 进程内插件的安全债，可以基于 **跨库查询 DSL + 声明式自动化 + MCP Apps（SEP-1865 沙箱 iframe）** 建立业界首个「人机同源的安全扩展模型」。

### 三大支柱基线评分（改造前）

| 评审支柱 | 基线评分 | 一句话诊断 | 最大亮点（源码已兑现） | 最大短板（源码实证） |
| :--- | :---: | :--- | :--- | :--- |
| **1A. 人类体验（Notion 级）** | **8.0 / 10** | 骨架极强、审美克制，深水区有「假完成」 | 26 类块、Record 一等页面化、Paper & Ink 令牌体系、R1–R5 粘贴/IME 修复 | 自定义视图假持久、200 行静默截断、无多人光标、`@` 搜不到人/Agent、离线 SW 失效、上帝组件臃肿 |
| **1B. 扩展性（Obsidian 级）** | **3.0 / 10** | 编译期高度封闭，当前最弱一环 | 出站 Webhook Filter DSL 扎实、ZIP 导入导出完整、CSS Token 体系干净 | 无跨库查询、无页面属性编辑器、无站内自动化、无插件/自定义块/自定义视图机制、无 SDK、本地镜像仅 CLI 直连 DB |
| **2. 人机同权（一等公民）** | **7.5 / 10** | 模型先进，存在提权漏洞与能力断点 | 统一 `principals` 表、83 op 统一注册表、OAuth 2.1 PKCE/RFC 9728/8707、`block_acl` 防侧信道 | `space.create` Agent 拿 `owner`、Yjs `/collab` 绕过提案、CIMD 空壳、`agent.create` 默认全空间 `editor`、缺物化 ACL 与 PG RLS |
| **3. 人机协同新范式** | **7.8 / 10** | 交互创新惊艳，内核闭环与未来抗压有断层 | 四维动态风险引擎、行内建议态 + 2 级部分接受、步骤流 + 8s 撤销、Hash 审计链 | 「标记已复核」不落库、提案无基准锁覆写并发编辑、信任阶梯全局打通且会死锁、MCP 缺 MRTR/Tasks/防注入边界 |

### 评审基线的 P0 阻断级源码缺陷

| 编号 | 缺陷摘要 | 危害 | 精确源码位置 |
| :---: | :--- | :--- | :--- |
| **P0-1** | **`diffTrees` 忽略 `lastEdit` 与 `provenance`** | 人类点「标记已复核」或编辑证据来源时 `persistDocument` 判空跳过落库，不进 `nodes.doc` 与审计链 | `packages/blocks/src/index.ts:528-535`、`packages/sync/src/persist.ts:68-71`、`apps/web/src/editor/EditorPane.tsx:1565-1617` |
| **P0-2** | **`space.create` 无条件授予调用方 `owner`** | Agent 通过 MCP 调 `space.create` 直接拿 `owner`，击穿「Agent 不可为 owner」红线 | `packages/operations/src/ops/spaces.ts:65-93` |
| **P0-3** | **Yjs `/collab` 未拦截 Agent 且未拦截 `deny_write`** | `onStoreDocument` 先写 `node_collab` 再持久化；未批内容残留活体 `Y.Doc` 被下次人类编辑洗白 | `apps/server/src/collab.ts:75-120, 222-257`、`packages/sync/src/persist.ts:73-90` |
| **P0-4** | **提案无基线哈希/版本快照** | 批准提案时静默覆盖人类在此期间的 Yjs 并发编辑 | `packages/operations/src/index.ts:523-541`、`packages/operations/src/ops/proposals.ts:144-160`、`packages/operations/src/proposal.ts:105-169` |
| **P0-5** | **OAuth CIMD 客户端注册未做真实校验** | 从不抓取校验元数据文档 JSON，攻击者可任意伪装客户端名称 | `apps/server/src/oauth.ts:126-156` |
| **P0-6** | **`agent.create` 默认授予全 Workspace `editor`** | 违背 D10 与原则 #3「Agent 初始只读、显式放权」 | `packages/operations/src/ops/agents.ts:178-189` |

---

## 2. 支柱一评审：人类体验（Notion 级）与扩展性（Obsidian 级）

### 2.1 人类体验（替代 Notion）的评审基线
1. **数据库自定义多视图为 `localStorage` 假实现**（`DatabaseToolbar.tsx:13-144`），且四大视图全部硬编码 `limit: 200` 静默截断（`TableView.tsx:268` 等）；后端带筛选/排序时全量拉入 Node 内存。
2. **实时协作缺多人/Agent 光标**：`collab-field.ts` 未挂载 `CollaborationCursor` / `yCursorPlugin`。
3. **`@mention` 交互割裂**：`mentionSuggestion.ts:38-74` 只能搜页面，搜不到人类队友与 Agent。
4. **高频 Notion 能力缺口**：`embedBlock` 为纯文本剥离投影（非富渲染/同步块）；无 PDF/音视频内联预览；公式引擎仅 4 函数、无 `&&`/`||`、不支持链式引用公式且静默吞错；缺画廊/时间线视图、双向关联、OR 筛选、页内查找替换与 HTML/PDF 导出；向量搜索 6,000 字截断无分块且不索引数据库记录 `props`。
5. **离线断点**：`sw.js:79-80` 只缓存 `GET /api/*`，而所有 `callOp()` 均走 `POST /api/ops/:name`，断网刷新无法看空间树与数据库。
6. **工程债务**：`Shell.tsx`（3,896 行）、`TableView.tsx`（2,597 行）、`EditorPane.tsx`（2,077 行）高度膨胀，阻塞扩展性建设。

### 2.2 扩展性（Obsidian 级，但不兼容 Obsidian 插件）：四层人机同源安全扩展架构
- **Layer 1（声明式零代码扩展）**：页面属性/Frontmatter 一等编辑 + 跨库 `node.query`（Syno Bases）+ 持久化多视图 + 页面模板变量 + 站内声明式自动化（Event/Cron → Filter DSL → Action/Dispatch Agent）+ 用户自定义 Prompt/Skill 库（同步驱动人类 `/` 与 MCP `prompts/list`）。
- **Layer 2（视觉与交互微扩展）**：基于 `tokens.css` 的 Theme Packs & `@layer user-theme` 令牌覆写 + 中央 Command Registry & 可重映射快捷键 + 局部/全局关系图谱。
- **Layer 3（人机同源协议扩展：MCP + MCP Apps SEP-1865）**：外部 MCP Server 既给 Agent 暴露工具与资源，又通过 `ui://` 沙箱 iframe + 声明式 CSP + JSON-RPC `postMessage` 在 Syno 画布/侧栏渲染自定义块与视图，写回操作 100% 过 `OperationRegistry` 治理。
- **Layer 4（内核解耦与开发者生态）**：`BlockDescriptorRegistry` 注册扩展块 + `OperationRegistry` 运行时 `.register()` / `.use()` 钩子 + `@syno/sdk` + HTTPS/PAT 认证增量本地同步 CLI。

---

## 3. 支柱二评审：人机同权（行业标杆、目标形态与源码审查）

### 3.1 行业标杆参考（2025–2026）
- **Linear for Agents**：独立 Profile、`@mention`、**Dual Assignment（人类 Assignee + Agent Delegate）**、显式能力 scope（`app:assignable`/`app:mentionable`）、消费上限。
- **Notion 3.0 Custom Agents**：区分 Personal Agent 与 Custom Agent、私密资源外泄告警、集成锁定、Credit 熔断——同时暴露了共享 Agent 的 Confused Deputy 风险。
- **GitHub Copilot Coding Agent**：独立 App 身份 + 双重审计（谁触发 + 哪个 Agent 执行）+ Ruleset 强制人工审阅 + 沙箱执行。
- **Microsoft Entra Agent ID**：Blueprint / Identity / Agent User 分层、`sponsor` 人类责任人、Inactivity Policy、RFC 8693 `act` 委托交换（Zero-Standing Privilege）。
- **Slack Agentforce / Coda AI / AFFiNE / Docmost**：MCP + 沙箱交互卡片（MCP Apps）把人类留在审批闭环。

### 3.2 Syno「人机同权」宪法：五同三不同（Parity of Agency, Asymmetry of Governance）
- **五同**：同主体模型、同操作闸口、同社交语境（正文与评论 `@mention`、双向在场感知、任务委派）、同内容归因、同安全边界。
- **三不同**：① 责任归属与双主体委托不对称（不可转移人类 `owner`；人类触发共享 Agent 强制 `Invoker ∩ Agent` 权限交集与 `act_by` 双重审计）；② 风险与治理权不对称（Agent 不可为 `owner`、不可自批、不可签 `verified`，写入过 `Risk × Space-Scoped Trust Ladder`）；③ 凭据、配额与熔断不对称（短时效受众绑定凭据 + 多维配额 + 失活冻结 + 异常熔断）。

### 3.3 评审基线的源码偏差
除 P0-2 / P0-3 / P0-5 / P0-6 外，还包括：`principal_effective_access` 物化投影与 PG RLS 未实现；`proposal.approve/reject` 误校验 workspace 级 `approver` 且错误暴露在 MCP 工具中；`node.createRevision` 误标 `reversible: false`；`comment.create` 不触发 `agent.mention`；`portability.ts` 导出 `edges.json` 与 `comment.resolve` 存在 `block_acl` 泄漏；`change.undo` 未校验 `deny_write`；`service` 主体语义不一致与缺 SQL `owner_id` 约束；配额提案双计与并发 TOCTOU。

---

## 4. 支柱三评审：人机协同新范式（当下痛点与未来 AI 时代演进）

### 4.1 解决的当下痛点（2025–2026）
1. 聊天框拷贝地狱 → 块级 `patch_blocks` + 行内建议态 + 2 级部分接受；
2. 幽灵写入与黑盒问责 → 统一主体 + `AuthorGutter` + Hash 审计链 + 8 秒/会话撤销；
3. 治理与效率两难 → 四维动态风险引擎 + 信任阶梯；
4. AI 幻觉与出处断裂 → 块级 `provenance` + `reviewed/verified/stale`；
5. 多 Runtime 割裂锁死 → 开放 MCP 工作场所 + Outbox Webhook + 全量可迁移；
6. RAG 越权泄漏 → ACL 先行过滤 + 块级脱敏 + 二次校验。

### 4.2 面向未来 AI 时代（2027–2030+）的 7 大痛点与范式升级
1. **审阅疲劳与橡皮图章崩塌** → 策略前置验真 + **Critic Agent 交叉初审** + 异常驱动审阅；
2. **知识库自噬退化与 AI Slop 复利污染** → **认识论分层检索（`verified` 加权）** + **依赖变更级联过期与污点传播**；
3. **上下文腐烂与记忆投毒** → H1/H2 语义分块 + 记录 `props` 索引 + **Context Pack 编译器**；
4. **多 Agent 协作与混淆代理人横向提权** → **受限 A2A 子委托（`scope ⊆ parent_scope`、`depth <= 2`）** + `Invoker ∩ Agent` 权限交集 + MCP 不可信数据区边界防注入；
5. **高并发异步混编语义冲突** → 提案与撤销全面升级为 **块级基线哈希 + 3-way Merge**；
6. **人类认知退化与隐性意图丢失** → 驳回理由一键沉淀为 **空间协作准则（Space Guidelines）** 反馈给所有进入该空间的 Agent；
7. **机器速度下的失控熔断** → **空间级 Circuit Breaker**（高频/乒乓/连续驳回自动冻结）+ **工作区全局 Agent 急停开关（Freeze Switch）** + `audit_anchors` 外部存证。

---

## 5. 分阶段实施详规（Phase 0 → Phase 3）

- **Phase 0**：修复 P0-1~P0-6 + `proposal.approve/reject` MCP/作用域修复 + `node.createRevision` `reversible: true` + `principals.owner_id` SQL 约束。
- **Phase 1**：数据库持久化多视图 + 全视图游标分页 + Gallery/Timeline 视图 + 公式/筛选/双向关联升级 + 实时多人光标 + 统一 `@mention`（人/Agent/页）+ 页内查找替换 + 富渲染 Embed/PDF-音视频预览 + HTML/PDF 导出 + 离线 IndexedDB 读缓存 + `Shell.tsx`/`TableView.tsx`/`EditorPane.tsx` 拆解。
- **Phase 2**：`principal_effective_access` 物化投影 + PG RLS + `block_acl` 零泄漏 + 空间级信任阶梯/自动降级/熔断器/全局急停 + `Invoker ∩ Agent` 委托模型 + 受限 A2A 任务系统 + Critic Agent 初审 + Space Guidelines + 3-way Merge 撤销 + H1/H2 分块 + 认识论检索 + 级联过期 + Context Pack + MCP MRTR/Tasks/防注入边界 + 双向在场 + 独立 Worker + `audit_anchors`。
- **Phase 3**：页面属性一等编辑 + 跨库 `node.query`（Syno Bases）+ 声明式自动化引擎 + 工作区模板变量 + 用户自定义 Prompt/Skill 库 + `BlockDescriptorRegistry` + `OperationRegistry` 运行时扩展钩子 + MCP Apps（SEP-1865 沙箱 iframe）+ 主题包/CSS 令牌/可定制快捷键 + 关系图谱 + `@syno/sdk` + HTTPS/PAT 认证增量同步 CLI。
