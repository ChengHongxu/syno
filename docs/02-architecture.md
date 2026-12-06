# 同知 Syno — 技术架构 v0.1

> 配套文档：`01-product-thesis.md`（为什么）、`05-decisions.md`（待你拍板的选型）。
> 本文的每条选型都尽量给出「为什么不是另一个」和「什么情况下要换」。
>
> **实现现状对齐说明（2026）**：
> - **数据与存储**：PostgreSQL 18 + 原生 `pg` 连接池 + 显式编号 SQL 迁移（`packages/db/migrations/0001`–`0027`），未引入 ORM 抽象层；附件默认本地/S3 兼容存储。
> - **接口层**：单仓 Fastify 服务统一暴露 `/api/ops/:name`（Operation Registry）、MCP Streamable HTTP（`/mcp` + OAuth 2.1/PAT + `/.well-known/oauth-protected-resource`）、Hocuspocus WebSocket（`/collab`，支持只读协作流与 `patchYDocIncremental` 块级增量同步）以及公开分享 SSR（`/s/:token`）。
> - **搜索实现**：`nodes.plain_text` 物化纯文本列 + `pg_trgm` GIN 索引，并在运行时自动检测 ParadeDB `pg_search` BM25 索引（存在时优先启用，原版 PG 18 自动平滑降级），同时在内存层对可见文本做 `block_acl` (`deny_read`) 脱敏后二次校验，避免 JSON 键名误命中与权限泄露。
> - **人机协同与治理**：块模型原生携带 `author` / `lastEdit` / `provenance`（`source` / `tool` / `rationale`），审计链支持分页哈希校验（`verifyAuditChain`）；原 M6 商业化空壳模块（billing / org-sso / plugins / desktop）已清理移除，聚焦核心协作与治理能力。

---

## 0. 决策速览

| 层 | 选型 | 一句话理由 |
|---|---|---|
| 形态 | 自研，借鉴而非 fork | Agent 一等公民要贯穿数据模型、权限、API；任何现有产品都需要改到内核 |
| 语言 | TypeScript 全栈 + 少量 Rust/Go 按需 | 编辑器在 TS；跨端与生态一致；性能瓶颈不在 API 层 |
| 编辑器内核 | **Tiptap 3 (ProseMirror)** | schema 可控、NodeView 最成熟、Yjs 绑定生产验证最多、核心 MIT |
| 文档模型 | **块树 JSON 为持久真相**，块 ID 由应用层生成 | 换 CRDT/编辑器时只需重放 JSON，历史与权限不丢 |
| 协作 | **Yjs + Hocuspocus**（自托管），收敛在一个 `SyncEngine` 接口后 | 风险最低；Loro 语义更好但绑定少，留作后续替换 |
| API | 契约优先：Zod → OpenAPI + tRPC + MCP，**同一个 Operation Registry 生成** | 保证人类 UI 与 Agent 永不漂移 |
| 存储 | **ParadeDB 镜像**（PG 17/18 + `pg_search` + `pgvector`），JSONB 存块树 | 一个库同时给 BM25、jieba 分词、向量与 RRF |
| 附件 | **Garage**（S3 兼容） | MinIO 仓库 2026-04 已归档、不再维护 |
| ORM | Drizzle | SQL 可控、迁移透明、类型好 |
| 运行时 | Node 24 + Fastify | 单线程够用，生态最全 |
| 任务队列 | **pgmq** | 无额外进程、与业务同事务入队；需要 cron/DAG 时再加 graphile-worker |
| 前端 | React 19 + Vite + TanStack Router/Query + Tailwind v4 | SPA 更贴近编辑器体验；SSR 只给公开分享页 |
| 权限 | 自研 Zanzibar 记法 tuple + PG 递归 CTE + 物化投影 | 单机不需要 OpenFGA 的运维成本，但 tuple 形状与 list-objects 语义对齐 OpenFGA |
| 搜索 | `pg_search`（`pdb.jieba`）+ pgvector + SQL 内 RRF(k=60) | 少一个中间件；> 100 万块再上 Meilisearch |
| 部署 | Docker Compose：postgres(paradedb) + api + web + worker + hocuspocus + garage，前置 Caddy | 一条命令起，6 个服务 |

---

## 1. 为什么自研，而不是 fork Colanode / Docmost / AFFiNE

调研结论（详见附录 A 的对比表）把「能否作为基座」拆成三项硬指标：**块模型是否为内核**、**权限是否资源级**、**Agent 是否可能成为主体**。

- **Docmost / Outline**：权限与空间做得好，但文档是「一篇一篇的富文本」，没有块级一等实体。要做块数据库、块级审阅、块级作者，等于把文档层重写——剩下能用的只有权限和 UI 外壳。
- **AFFiNE / AppFlowy**：块模型是对的，编辑器底子好；但它们的协作/权限模型是围绕「人类团队」建的，没有主体、会话、提案、审计这些概念。而且 AppFlowy 跨端（Flutter + Rust）意味着我要用 Dart/Rust 去实现服务端 Agent 逻辑，团队与生态成本高。
- **Colanode**：本地优先 + 自建 CRDT 的设计很接近，但成熟度和生态不足以承担长期维护（附录 A 会给活跃度数据）。
- **Huly**：重，多产品线耦合，知识模型不是块树。

**结论**：**借鉴编辑器与交互，自研内核**。具体借鉴清单：

| 借鉴对象 | 借什么 | 不借什么 |
|---|---|---|
| Notion | 块模型、斜杠菜单、数据库+多视图的交互语义 | 闭源数据模型；把 AI 做成文档内聊天 |
| Obsidian | 键盘流、`[[链接]]` + 反向链接、纯文本导出心智、命令面板 | 插件 in-process 模型、无服务端权限 |
| Docmost | 空间/权限/公开分享的 UI 组织 | 一刀切的角色制 |
| AFFiNE / AppFlowy | 块拖拽手感、块级虚拟化的工程做法 | 跨端技术栈 |
| Colanode | 同步引擎的分层、离线队列的形态 | 自研 CRDT 的路线 |

---

## 2. 分层

```
┌──────────────────────────────────────────────────────────────┐
│  Clients                                                     │
│  Web (React SPA) · Desktop (Tauri, 后期) · Mobile (后期)      │
└───────────────┬──────────────────────────────┬───────────────┘
                │ tRPC / HTTP / WS             │ MCP (Streamable HTTP)
┌───────────────▼──────────────────────────────▼───────────────┐
│  Interface Layer                                             │
│  · tRPC router（人类 UI）                                     │
│  · REST /v1（OpenAPI，外部集成）                              │
│  · MCP server（Agent 工具 + 资源）                            │
│  · WebSocket（Yjs 同步 + 在线状态 + 事件推送）                 │
└───────────────┬──────────────────────────────────────────────┘
                │ 全部只调用 Operation Registry（无旁路）
┌───────────────▼──────────────────────────────────────────────┐
│  Domain / Operation Layer  ← 产品的大脑                       │
│  · NodeService（块树、集合、记录、视图）                       │
│  · ChangeService（变更记录、diff、提案、回滚）                 │
│  · PolicyService（主体、授权、风险分级、审批规则）              │
│  · SearchService（索引与检索）                                │
│  · EventBus（领域事件 → 订阅者）                              │
└──────┬─────────────────┬──────────────────┬──────────────────┘
       │                 │                  │
┌──────▼──────┐  ┌───────▼────────┐  ┌──────▼───────────────┐
│ Postgres    │  │ SyncEngine     │  │ Object Storage       │
│ nodes/edges │  │ (Yjs/Hocuspoc.)│  │ Garage / S3          │
│ changes     │  │ 二进制缓存      │  │ 附件、缩略图、导出    │
│ policy      │  └────────────────┘  └──────────────────────┘
│ fts/vectors │
└─────────────┘
```

**关键约束（架构不变量）**：

1. 任何写操作必须经过 `OperationRegistry.execute(op, ctx)`。`ctx` 里必有 `principalId`、`workspaceId`、`sessionId?`、`riskClass`、`traceId`。
2. `OperationRegistry` 是**唯一的契约来源**：每个 op 声明输入 Zod schema、输出 schema、所需权限、风险等级、是否可逆、对应 MCP tool 名。REST/OpenAPI、tRPC、MCP 都从它生成，**不允许手写第二套**。
3. CRDT 只存在于 `SyncEngine` 内部；领域层只认 `BlockTree` JSON。这条让 CRDT 与编辑器都可替换。
4. 领域层不 import 任何 Web 框架、不 import 编辑器包。`packages/domain` 是纯 TS。

### 2.1 单仓结构

```
syno/
├── apps/
│   ├── web/                 # React 19 SPA（Vite）
│   ├── server/              # Fastify：HTTP/tRPC/MCP/WS 装配
│   └── worker/              # graphile-worker 消费者
├── packages/
│   ├── domain/              # 纯业务逻辑，无 IO 框架依赖
│   ├── operations/          # Operation Registry + Zod 契约（REST/MCP/tRPC 的来源）
│   ├── db/                  # Drizzle schema + 迁移 + 查询
│   ├── policy/              # 授权、风险分级、tuple 引擎
│   ├── sync/                # Yjs 引擎适配、Hocuspocus 扩展、快照
│   ├── editor/              # Tiptap schema、扩展、Markdown 映射
│   ├── md/                  # Markdown ↔ 块树 编解码
│   ├── ui/                  # 设计系统组件（Tailwind v4 + 自研 primitive）
│   ├── sdk-ts/              # 对外 REST SDK（从 OpenAPI 生成 + 手写糖）
│   └── shared/              # 类型、错误码、ID、时间
├── deploy/
│   ├── docker-compose.yml
│   └── Dockerfile.*
└── docs/
```

---

## 3. 数据模型

### 3.1 核心表

```sql
-- 主体：人、Agent、服务账号同一张表
create table principals (
  id            text primary key,              -- ulid
  workspace_id  text not null references workspaces(id),
  kind          text not null check (kind in ('human','agent','service')),
  handle        text not null,                 -- @name
  display_name  text not null,
  avatar_url    text,
  -- agent 专属
  owner_id      text references principals(id), -- 必须是 human 或 team，不能是 agent
  agent_kind    text,                          -- 'pi' | 'openclaw' | 'codex' | 'custom'
  trust_level   smallint not null default 0,   -- 0..4，决定自动执行阈值
  quota         jsonb,                         -- 每日写操作 / token 预算
  -- human 专属
  email         text,
  status        text not null default 'active',
  created_at    timestamptz not null default now()
);

-- 节点：所有知识的唯一载体
create table nodes (
  id            text primary key,
  workspace_id  text not null,
  space_id      text not null,
  parent_id     text references nodes(id),
  type          text not null,                 -- doc|collection|record|view|canvas|file|link
  title         text not null default '',
  props         jsonb not null default '{}',   -- 类型化属性（字段值、视图配置）
  doc           jsonb,                         -- 块树（见 3.2）；record/view 为 null
  sort_key      text not null,                 -- 排序（fractional index）
  created_by    text not null references principals(id),
  updated_by    text not null references principals(id),
  review_state  text not null default 'draft',
  deleted_at    timestamptz,                   -- 软删
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- 关系：引用块、双链、record 关系字段都落到这里（派生 + 可查询）
create table edges (
  id            bigserial primary key,
  workspace_id  text not null,
  src_node      text not null references nodes(id),
  src_block     text,                          -- 块级引用
  dst_node      text,
  dst_text      text,                          -- 未创建页的链接目标
  kind          text not null,                 -- mentions|references|relates|embeds|rel_field
  props         jsonb not null default '{}',
  created_by    text not null,
  created_at    timestamptz not null default now()
);

-- 变更：不可变、可归因
create table changes (
  id            text primary key,
  workspace_id  text not null,
  session_id    text references agent_sessions(id),
  principal_id  text not null references principals(id),
  node_id       text,
  op            text not null,                 -- 'node.set_blocks' etc.
  risk_class    smallint not null,
  payload       jsonb not null,                -- 操作参数 + 前后快照摘要（块级 diff）
  inverse       jsonb,                         -- 反向操作（可逆操作才有）
  status        text not null,                 -- applied|pending_approval|rejected|reverted
  prev_hash     text,
  hash          text not null,                 -- hash(prev_hash || payload || meta)
  created_at    timestamptz not null default now()
);

-- 提案：一组待审 change
create table proposals (
  id            text primary key,
  workspace_id  text not null,
  session_id    text references agent_sessions(id),
  author_id     text not null references principals(id),
  title         text not null,
  rationale     text,
  risk_class    smallint not null,
  status        text not null,                 -- open|approved|rejected|partial|applied
  reviewed_by   text references principals(id),
  reviewed_at   timestamptz,
  created_at    timestamptz not null default now()
);

-- 授权：Zanzibar 风格 tuple
create table grants (
  id            text primary key,
  workspace_id  text not null,
  subject       text not null,                 -- 'principal:01H..' | 'group:eng' | 'agent:*'
  relation      text not null,                 -- viewer|commenter|editor|publisher|owner|approver
  object        text not null,                 -- 'space:01H..' | 'node:01H..' | 'collection:01H..'
  condition     jsonb,                          -- 时间窗口、字段掩码、路径前缀
  expires_at    timestamptz,
  granted_by    text not null,
  created_at    timestamptz not null default now()
);
```

**为什么不把块单独建表**：块级权限与块级审计需要块 ID 稳定，但**查询模式**（拿整篇文档）是「读一个 JSON」，拆表会让每次打开文档变成 N 次 join。结论：`doc` 存 JSONB，块 ID 在 JSON 内稳定；**块级引用/权限/审计用旁路索引**（`edges`、`block_acl` 只存例外）而不是把块本体拆出去。

### 3.2 块树格式（持久真相）

```jsonc
{
  "version": 1,
  "root": ["01JB...a", "01JB...b"],
  "blocks": {
    "01JB...a": {
      "type": "paragraph",
      "author": "principal:01H...",      // 首次作者
      "lastEdit": "principal:01H...",
      "content": [{ "type": "text", "text": "正文", "marks": [] }],
      "props": { "align": "left" },
      "children": []
    },
    "01JB...b": {
      "type": "callout",
      "props": { "tone": "info", "icon": "info" },
      "children": ["01JB...c"]
    }
  },
  "meta": { "schemaVersion": 1 }
}
```

- **ID 由应用层生成（ULID）**，不用 CRDT 内建 element ID——这是换 CRDT 不丢引用的前提。
- 块只允许**浅层嵌套**（列表项、callout、toggle 内嵌），深度上限 8，防止「块中块」拖垮渲染与导出。
- `author` / `lastEdit` 是数据而不是装饰（见 design §3.3）。
- 文档级元数据（封面、图标、属性）在 `nodes` 行上，不进 `doc`。

### 3.3 集合与视图

- `collection` 的 `props.schema = { fields: [{id, name, type, options}] }`
- 记录 = `type: 'record'` 的 node，`props` 是字段值，`parent_id` 指向 collection。
- 视图 = `type: 'view'` 的 node，`props = { collectionId, filters, sorts, groupBy, columns, layout }`。
- **字段值存 JSONB**，索引按需建表达式索引（`props->>'id'`）。10 万行以内够用；超了再谈列存或物化视图。
- 视图查询走 `OperationRegistry` 的 `collection.query`，服务端分页 + 游标（按 `sort_key`），不做客户端全量。

---

## 4. Markdown 与块树

**立场**：Markdown 是一等**投影**，不是真相。块树是运行时真相。

| 内容 | 落点 |
|---|---|
| 块 ID | HTML 注释 `<!-- b:01JB...a -->`（渲染器忽略、任意位置可挂） |
| 标题/段落/列表/引用/代码/表格 | 标准 GFM，双向 |
| callout | `> [!note]` 双向，配色/图标进属性注释 |
| 图片尺寸/对齐/图注 | 尺寸与对齐进属性；图注用 `*caption*` 约定；宽度丢失时导出占位 |
| 表格合并单元格、列宽 | 导出为 HTML table；导入时降级 |
| 内嵌数据库/视图、synced block、评论、块级权限 | **不支持双向**：导出为占位块 + 链接；导入时忽略 |

**为什么不用 Obsidian 的 `^block-id`**：只能挂块尾、只能单行块、其他工具会把它当正文显示。HTML 注释没有这些限制，代价是源码里多一点噪音——而源码本来就不是主界面。

**导出形态**：
- `export/md/`：每个 node 一个 `.md`，目录结构 = 空间树，附件放 `_attachments/`，块 ID 保留在注释里。
- `export/json/`：`nodes.ndjson` + `edges.ndjson` + `grants.ndjson` + `changes.ndjson`，可直接重建。
- 两个都要有，且**json 是权威、md 是给人看的**。

---

## 5. 协作引擎

```
Client (Tiptap + Yjs)  ⇄  WS  ⇄  Hocuspocus  ⇄  SyncEngine  ⇄  Postgres/S3
                                      │
                                      └── 落库节流：每 2s 或每 200 次 update 转成
                                          canonical block JSON → 生成 change 记录
```

- **同步协议**：Yjs update 广播；服务端 holdings 二进制（`yjs_snapshots` 表存 snapshot + 最近 update 追加日志），定期压缩。
- **落库**：不把 Yjs 二进制当真相。节流任务把 `Y.XmlFragment` 投影为 block JSON，与上一版做 block 级 diff，生成 `changes`。**这样即使 CRDT 库整个换掉，历史都在。**
- **多实例**：单机只跑**一个** Hocuspocus 实例，不做 fanout（PG `LISTEN/NOTIFY` 有 8KB 负载上限，不适合转发二进制 update）。需要多实例时用官方 `@hocuspocus/extension-redis` 做房间广播——它是文档化方案，但会给单机自托管增加一个 Redis 依赖，所以推迟到确实需要横向扩展时。
- **在线状态（awareness）**：光标、选中、正在输入，以及**Agent 的「正在查看 / 正在写入」**——这是产品差异点，必须出现在协议里。

**换 CRDT 的成本**：Yjs ↔ Loro 不能转码，只能从 block JSON 重建（历史 change 与 block ID 保留，CRDT 内部历史丢失）。缓解三件套：应用层 ID、JSON 真相、`SyncEngine` 接口。

---

## 6. 身份、授权、审批、审计

### 6.1 主体与凭据

| 主体 | 认证方式 |
|---|---|
| 人类 | 邮箱+密码（Argon2id）/ OIDC；session cookie + CSRF；后期 TOTP |
| Agent | **Agent 凭据**：`client_id` + `secret`（或私钥签名），换取**短时效 access token（15min）**，绑定 `principalId + workspaceId + 授权范围` |
| 外部 Runtime（Pi/OpenClaw/Codex） | MCP Client 走 OAuth 2.1（按 spec 2026-07-28）：人工在浏览器里把该 Runtime 的 Agent 安装进工作空间，**安装即授权**（选择范围与时效）。我们只做 Resource Server，必须暴露 RFC 9728 的 `/.well-known/oauth-protected-resource`；`resource`（RFC 8707）MUST；校验 token 的 `aud`；客户端注册优先 **CIMD**，DCR 仅兜底；**禁止 token passthrough** |
| 服务账号 / 自动化 | 工作空间内 PAT，带 scope |

关键点：**Agent 不是 API Key**。API Key 换掉只影响那台机器；Agent 是一个成员，它可以被 @、被指派任务、有档案、有信誉、被暂停。凭据只是它登录的方式，一个 Agent 可以有多个凭据（多台机器），撤销其一不影响成员身份。

### 6.2 授权

Zanzibar 风格：`subject × relation × object`。角色是**命名的 tuple 包**，不是判断入口。

```
subject: principal:01H(agent:pi-1)  relation: editor   object: space:01H(项目)
subject: group:eng                  relation: viewer   object: space:01H
subject: principal:*                relation: commenter object: node:01H(公开页)
```

关系继承：`workspace.owner ⊃ space.editor ⊃ node.editor ⊃ node.commenter ⊃ node.viewer`。

实现（单机版）：
- **写**：直接查 `grants`，按 `object` 精确 + 上级链（递归 CTE，深度 ≤ 6）。
- **列表过滤（list objects）**：不用递归 CTE 每行算，做**物化投影** `principal_effective_access(principal_id, object, relation)`，由 change 消费者增量维护。这是 Zanzibar 的 reverse index 的轻量版。
- **迁移边界**：当需要「组嵌套组」「条件授权复杂化」「多区域一致性」时迁 OpenFGA，tuple 形状可以直接搬。

### 6.3 风险分级与信任阶梯

风险不由调用方声明，由 `PolicyService` 根据 op + 资源敏感度 + 影响面**计算**：

```
risk = max(baseRisk[op], sensitivity[node], blastRadius(changedNodes), reversibility)
```

- `sensitivity`：空间是否公开、是否含 `private` 字段、是否被大量引用。
- `blastRadius`：本次改动块数 / 影响记录数，超过阈值升一级。
- 信任阶梯：`trust_level` 0–4，L2 操作在 `trust_level ≥ 阈值(默认 3)` 且「该 Agent 在同空间被批准 ≥ 10 次、被驳回 < 2 次」时才自动执行。任何人类可随时把 Agent 降级。

### 6.4 审计

- `changes` 表 append-only，`hash = sha256(prev_hash || canonical(payload) || meta)`，每工作空间一条链；每日把当日链头写入 `audit_anchors`（可外部存证）。
- 最小字段：who（principal + 凭据 ID + IP/UA）、when、where（workspace/space/node/block）、what（op + diff）、why（关联 proposal 的 rationale）、session、risk、result、trace。
- **撤销**：分两级。①「撤销这次 Agent 会话」= 按 `session_id` 逆序重放 `inverse`（有 inverse 的才可逆）；②「回滚到某个时间点」= 应用文档快照 + 生成新的 `changes`（历史不删，只追加）。两者都要在 UI 里给出**是新增一次反向变更，还是删除历史**的明确表述——我们永远只追加。

### 6.5 事件与唤醒

- 领域事件写 `outbox` 表（与业务同事务），worker 投递 webhook / MCP resource notification。
- 「Agent 被知识变化唤醒」不靠 MCP 推送（MCP 的订阅能力有限且依赖会话存活），而是：**webhook → 外部 Runtime → 调用 MCP**。平台提供事件过滤 DSL（空间、节点类型、变更类型、风险等级），避免 Agent 被噪声刷屏。
- 后续可加「站内 Agent Runner」（平台自己托管执行），但那是可选部署形态，不是内核。

---

## 7. Agent 接口

### 7.1 工具面（MCP tools）

按**意图**设计，不按 REST 资源设计（REST 会诱导 Agent 做碎操作，产生无数噪声变更）：

| 工具 | 作用 | 默认风险 |
|---|---|---|
| `search` | 混合检索（关键词+语义），返回块级命中 | L0 |
| `read_node` | 读文档/集合，支持块范围 | L0 |
| `list_tree` / `describe_schema` | 空间结构、字段类型 | L0 |
| `create_node` | 新建文档/记录（可指定父节点） | L1 |
| `patch_blocks` | **按块 ID 做原子增删改**，提交一组 edit ops + rationale | L2 |
| `comment` / `reply` | 评论、@人 | L1 |
| `propose_change` | 提交提案（不直接写） | L2 |
| `link` / `move` | 建立引用、移动节点 | L2 |
| `request_approval` | 主动请求人审 | L1 |

关键设计：**`patch_blocks` 是唯一的正文写入通道**，输入是 `{nodeId, edits: [{op:'insert'|'replace'|'delete', blockId?, after?, block?}], rationale}`。它天然生成块级 diff，天然可逆，天然能落成提案。**不给 Agent「写整篇 HTML」的工具**——那会毁掉审计粒度。

**审批画在协议里，而不是让 Agent 轮询**：当 `patch_blocks` 触发的风险等级 ≥ L2 且需要人审时，server 按 MCP 的 **MRTR** 返回 `input_required`（`inputRequests` 带 diff 摘要与批准链接），Agent 带 `inputResponses` 重发原请求。长任务（批量整理、全库改写）用官方 **Tasks 扩展**：返回 `CreateTaskResult`，Agent 用 `tasks/get` 轮询、`tasks/update` 中途补充输入、`tasks/cancel` 取消。

**三条硬约束**（来自 spec，必须遵守）：
- Tool annotations（`readOnlyHint` / `destructiveHint`）**只是 hint，不可信**——风险等级一律由 `PolicyService` 按 op + 参数重新计算。
- Protocol 已无状态：没有 `initialize` 握手与 `Mcp-Session-Id`，请求在 `_meta` 带 `protocolVersion`；我们需实现 `server/discover`。
- 不要依赖 sampling / roots / logging（均已 deprecated）。

### 7.2 资源面（MCP resources）

`syno://workspace/{id}/tree`、`syno://node/{id}/md`、`syno://node/{id}/json`、`syno://schema/{collectionId}`。资源是只读投影，便于 Runtime 做上下文装配。

### 7.3 SDK 分层

1. `@syno/sdk`：手写 TS 客户端（认证、重试、分页、WebSocket 订阅），对常用流做语法糖（`ctx.searchAndPatch()`）。
2. OpenAPI 生成的多语言客户端：给非 TS 生态。
3. MCP server 本身可作为独立 npm 包，也能被平台内置（自带 OAuth）。

---

## 8. 搜索

- **索引源**：块级文本 + 节点标题 + 记录字段。块级是为了「命中并跳转到具体段落」。
- **中文分词**：ParadeDB `pg_search` 的 `pdb.jieba`。PG 内置 `tsvector` 对中文基本不可用（整句成一个词）；`pg_jieba` 末次提交 2023-10、只测到 PG11，**不要用**；`zhparser` 是备选（需编译 SCWS、维护词典）。接口抽象成 `Tokenizer`，可换。
- **向量**：pgvector HNSW，默认 `m=16, ef_construction=64, ef_search=40`。`text-embedding` 由外部 Provider 提供，**插件化**（不绑定某家）。chunk 按 H1/H2 切，前缀拼标题路径，> 500 token 再滑动窗口、15% overlap。
- **融合**：SQL 里两路 CTE + `rrf(k=60)`，ParadeDB 提供现成函数；无需分数归一化。
- **权限**：检索必须先做 ACL 过滤（用 `principal_effective_access` 投影），再做排序；**否则就是数据泄漏**。这条要有专门的测试。
- **容量**：100 万 × 1536 维 float32 裸向量约 6GB、加索引 7–8GB，**索引超过内存一半就会落盘**。届时用 `halfvec` / binary quantization，或换 Qdrant。
- **升级路径**：> 100 万块、或需要分面/拼写纠错时换 Meilisearch（charabia + jieba 词典）。Typesense 的中文只是 ICU BreakIterator，不作为首选。`SearchService` 接口不动。

---

## 9. 安全

- 多租户隔离：所有查询强制 `workspace_id`，用 PG RLS 作为第二道闸（应用层过滤 + RLS）。
- Agent 凭据：只存哈希；支持轮换与立即吊销；每个凭据记录最后使用 IP/UA。
- Prompt 注入：**平台不执行 Agent 返回的指令**；文档内容永远是数据。工具返回值里把「文档内文本」标记为不可信内容区，并在 MCP tool description 里明确。
- 出站请求（webhook）防 SSRF：白名单 + 私网地址拒绝。
- 导出与删除：导出走异步任务；删除是软删 + 保留期 + 硬删任务，审计记录保留（不含内容）。
- 备份：PG 每日全量 + WAL 归档；对象存储版本化。

---

## 10. 已识别的技术风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 中文 IME 在块级 NodeView 下的行为 | 核心体验 | 第一个月就写 IME 回归用例（拼音连打、候选框回车、撤销栈） |
| Yjs 无原生 move，块拖拽易产生重复块 | 数据正确性 | 服务端对 block JSON 做 ID 归一化；move 实现为「删+插但保留 ID」并在落库时去重 |
| ProseMirror 无虚拟滚动 | 长文档卡顿 | 块级懒渲染（IntersectionObserver）+ 折叠 + 视口外 decoration 定高 |
| 审批流拖慢 Agent 使用 | 产品失败 | 风险分级 + 信任阶梯 + 批量批准；默认 L1 直接执行 |
| 自研权限的 list 过滤性能 | 检索变慢/泄漏 | 物化投影表；ACL 先行过滤的专门测试 |
| fork 生态诱惑（想兼容 Obsidian 插件） | 架构腐化 | 明确非目标；插件走 MCP/独立进程 |

---

## 附录 A：竞品技术对比

> 核查于 2026-11-13，细节与来源见 `06-research.md`。

| 项目 | 编辑器 / CRDT | 后端 | 许可证 | 块模型 | 资源级权限 | Agent 一等 | 判决 |
|---|---|---|---|---|---|---|---|
| Colanode | Tiptap 3 / Yjs | Node Fastify | Apache-2.0 | 单 nodes 表 + ULID | 有 | 无 | 借鉴数据模型；**已休眠（2026-04 后无提交）** |
| AppFlowy | 自研 / Slate + Yrs | Rust Actix | AGPL-3.0（Cloud 归档） | 块树 + database 三元组 | 有（细节未证实） | 无 | 仅抄形态 |
| Huly | 自研 PM 系 / Yjs | 30+ 微服务 | EPL-2.0 | Card/Document | 有 | 无 | 借鉴活动流；运维劝退 |
| AFFiNE | BlockSuite / Yjs | NestJS | 前端 MIT / **后端 EE** | block 树 | **弱** | **有官方 MCP** | 借鉴 MCP 令牌设计；后端不可 fork |
| Docmost | Tiptap 3.33 / Yjs+Hocuspocus | NestJS | AGPL-3.0 | 页面 + TipTap JSON + Bases | 有（页级，付费档） | **有官方 MCP**（付费档） | **借鉴**空间/权限 UI 与装配 |
| Outline | ProseMirror / Yjs+Hocuspocus | Koa 3 | **BUSL-1.1** | documents JSON | 有（Collection+Group） | 无 | 借鉴 REST/scopes 设计 |
