# 同知 Syno 技术架构与开发指南

本文面向参与同知（Syno）研发与扩展的工程师，说明当前代码仓的模块边界、数据模型、安全隔离与 CI 质量门禁。关于部署运维与自托管配置，参见[自托管部署与运维](../self-hosting.md)；关于核心选型背景，参见[架构决策记录](./decisions.md)。

---

## 1. 总体分层与核心不变量

同知服务端由单仓 Fastify 进程统一装配 HTTP、WebSocket、MCP 和公开分享渲染，前端为 React 19 + Vite 单页应用，数据库统一使用 PostgreSQL 18（支持通过 Docker Profile 启用 ParadeDB 与 `pgvector`）。

```
Clients
  Web SPA (apps/web) · TypeScript SDK (@syno/sdk) · 同步 CLI (scripts/sync-cli.ts) · 外部 MCP 客户端
        │                                                            │
        │ HTTP /api/ops/:name · /api/v1/* · /collab WS              │ MCP Streamable HTTP (/mcp)
        ▼                                                            ▼
Interface Layer (apps/server)
  · http.ts        /api/ops/:name, /api/openapi.json, /api/files/*, /api/credentials, /api/presence, /mcp
  · v1-api.ts      版本化集成契约 /api/v1/*（幂等键、乐观版本、记忆与事件流）
  · oauth.ts       OAuth 2.1 + PKCE + CIMD/DCR + RFC 9728/8414/8707/9207
  · collab.ts      Hocuspocus WebSocket (/collab，增量持久化与只读协同流)
  · portability.ts 工作空间 ZIP 导入导出 (/api/export/workspace.zip, /api/import/notion)
  · share.ts       公开分享只读 SSR (/s/:token) 与访客评论
  · worker.ts      独立后台 Worker（Outbox Webhook 投递、自动化、Cron、过期巡检、向量同步）
        │
        ▼  统一经过 OperationRegistry.execute(name, input, ctx)
Domain & Operation Layer (packages/operations)
  · 135 个注册操作，其中 81 个暴露为 MCP Tool
  · policy.ts（Zanzibar Tuple + 物化投影 + 标签策略 + Invoker ∩ Agent 委托交集）
  · risk.ts / trust.ts / proposal*.ts（四维风险引擎 + 空间信任阶梯 + 3-way 合并与冲突校验）
  · audit.ts（不可变 SHA-256 哈希链 + 外部锚点 + 事务 Outbox）
  · epistemic.ts / ops/search.ts（可信层级权重 + 级联过期 + 块级 ACL 脱敏 + 混合检索）
        │
        ├──────────────────────────┬──────────────────────────┐
        ▼                          ▼                          ▼
PostgreSQL 18 (@syno/db)     Yjs SyncEngine (@syno/sync)   内容寻址附件存储
  · pg 连接池 + 显式 SQL 迁移   · Y.XmlFragment ↔ BlockTree   · SYNO_FILES_DIR
  · FORCE ROW LEVEL SECURITY   · 节流增量投影与本地镜像
```

系统运行依赖三条核心不变量：

1. **单一写入闸口**：所有业务状态变更都必须经由 `OperationRegistry.execute()` 执行。HTTP `/api/ops/:name`、`/api/openapi.json` 描述以及 MCP 工具定义均由同一套 Zod Schema 派生，禁止绕过注册表手写第二套写逻辑。
2. **块树 JSON 为持久真相**：正文的持久真相存储在 `nodes.doc`（JSONB）中，块 ID 为应用层生成的 ULID，嵌套深度上限为 8（`packages/blocks`）。`author`、`lastEdit` 和 `provenance` 字段随块本身持久化；CRDT 二进制仅存在于协同缓存和 `SyncEngine`（`packages/sync`）中，Markdown 仅作为导入导出和本地镜像的投影格式。
3. **强制租户与角色隔离**：所有业务表启用 PostgreSQL `FORCE ROW LEVEL SECURITY`（缺失 `app.workspace_id` 上下文时默认拒绝）。数据库区分迁移维护角色 `syno_owner` 与应用运行角色 `syno_app`；普通业务查询通过 `withWorkspaceClient` / `withReadClient` 设置事务内局部上下文，仅系统引导与跨工作区调度任务通过 `withSystemClient` / `withSystemRead` 显式开启旁路。

---

## 2. 单仓目录结构

| 路径 | 职责说明 |
|---|---|
| `apps/server` | Fastify 服务入口、HTTP/v1/OAuth/MCP/SSR/导入导出路由、Hocuspocus 协同网关与后台 Worker |
| `apps/web` | React 19 + Vite 前端，CSS Modules 样式系统，通过构建期包体积预算检查 |
| `packages/shared` | 基础类型、ULID 生成、`AppError` 错误码、Canonical JSON 与 SHA-256 工具 |
| `packages/db` | 原生 `pg` 连接池封装、RLS 事务包装（`withWorkspaceClient` 等）与 36 个显式编号 SQL 迁移（`0001`–`0036`） |
| `packages/blocks` | 块树结构定义、校验归一化、`patchBlocks` 原子补丁应用与 `diffTrees` 变更对比 |
| `packages/editor` | Tiptap 3 / ProseMirror Schema、节点编码转换、Markdown 双向编解码、剪贴板处理、IME 保护与 `BlockDescriptorRegistry` |
| `packages/operations` | `OperationRegistry`、26 个操作模块（135 个注册操作）、权限/风险/信任/提案/审计/搜索/记忆/自动化/Outbox 实现 |
| `packages/sync` | `SyncEngine`（Yjs 增量持久化）、本地单向镜像及基于 HTTPS/PAT 的远程增量双向提案同步逻辑 |
| `packages/sdk` | 零运行时依赖的 `@syno/sdk` 客户端（支持重试、令牌刷新、会话绑定）与 MCP App 沙箱桥接协议（SEP-1865） |
| `packages/ui` | 基于 CSS 变量令牌的 React 基础 UI 原语组件库 |
| `scripts/` | 数据库迁移与检查、备份恢复、一键升级、初始化引导、本地镜像/同步 CLI、设计令牌扫描与 Playwright 校验脚本 |

---

## 3. 核心数据模型

持久化结构由 `packages/db/migrations/0001_init.sql` 至 `0036_memories_events_and_deletion_ledger.sql` 维护，主要实体可分为七组：

- **工作空间与主体**：`workspaces`、`spaces`、`space_guidelines`、`principals`（人类、`agent`、`service` 同表，`agent` 必须绑定非 Agent 的 `owner_id`）、`credentials`、`human_sessions`、`sso_connections`、`sso_sessions`、`user_appearance_prefs`。
- **知识图谱与文档**：`nodes`（承载 `doc`/`collection`/`record`/`view`，含 `props` JSONB、`doc` 块树、`plain_text` 物化纯文本、`tags`、`sensitivity`、`review_state`、`review_due_at`、`tainted_by_node_id`）、`edges` 与 `node_links`（双链、块引用、嵌入与集合关系边）、`block_acl`（块级 `deny_read` / `deny_write` 例外表）、`files`、`node_comments`、`node_revisions`、`node_collab`（协同 Yjs 快照与增量状态）。
- **审计与变更治理**：`changes`（只增不改，按工作空间维护 SHA-256 哈希链，记录操作、前后 diff 与逆操作）、`audit_anchors`（链头存证锚点）、`proposals`、`proposal_reviews`（Critic 初审批注）、`agent_sessions`、`agent_space_trust`、`agent_tasks`。
- **授权与 OAuth**：`grants`（Zanzibar 风格 `subject × relation × object` Tuple）、`principal_effective_access`（增量维护的有效权限物化投影表）、`oauth_clients`、`oauth_authorization_codes`、`oauth_tokens`。
- **受控记忆、领域事件与删除账本**：`memories`、`memory_revisions`、`domain_events`、`event_subscriptions`、`deleted_resources`（永久删除后的可验证收据账本）、`idempotency_records`（`/api/v1` 写操作幂等存储）。
- **扩展、自动化与分享**：`outbox_events`、`webhook_subscriptions`、`webhook_deliveries`、`automation_rules`、`automation_runs`、`custom_prompts`、`workspace_templates`、`mcp_app_extensions`、`share_links`、`share_comments`、`sync_checkpoints`。

> **注意事项**：数据库曾遗留过少量商业化早期原型表（如 `billing_*`、`organization_*`、`plugins`），现已不再面向核心产品暴露模块；历史迁移文件一经合入即保持不可变，禁止修改历史 SQL 文件以防破坏 `schema_migrations` 校验和检查。

---

## 4. 关键子系统说明

### 4.1 协同与增量落库

浏览器客户端通过 Tiptap 3 + Yjs 连接 Hocuspocus（`/collab`）。为防止未受监管的写入绕过提案流，`/collab` 在鉴权与入站阶段拦截 Agent 主体及标记为 `deny_write` 的块写入，所有 Agent 正文改写统一通过 `node.patchBlocks` 或 `node.setBlocks` 经 `OperationRegistry` 进入提案或审计链。服务端对协同更新做节流（默认 `2000ms`），通过 `SyncEngine` 投影为块树 JSON 并计算块级 diff 写入 `changes`。

### 4.2 授权、风险引擎与信任阶梯

- **关系判定**：Zanzibar 记法授权覆盖 `workspace` → `space` → `node` 继承链，列表与搜索查询通过 `principal_effective_access` 投影过滤，避免逐行递归查询带来的性能与权限泄漏问题。
- **委托交集与标签策略**：当人类委托或通过 `@mention` 触发共享 Agent 时，运行时取 `Invoker ∩ Agent` 的权限交集并在审计记录保留 `act_by`；同时校验工作空间与主体的允许/禁止标签集合及敏感度上限。
- **风险与信任**：`assessOpRisk` 在服务端事务内根据操作基础风险、节点敏感度、变更影响半径和可逆性重新计算风险级别（L0–L3），完全不信任客户端或 MCP 工具注解声明的风险等级。L2 修改默认进入 `proposals`（携带块级基线哈希以在批准时进行 3-way 合并冲突检测），在某空间累计批准 ≥ 10 次且驳回 < 2 次后自动免审；同一空间连续驳回 2 次自动降级、3 次触发 30 分钟熔断。L3 操作强制人工审批。

### 4.3 检索管线与可信权重

- **文本索引**：写入或重命名节点时同步更新 `nodes.plain_text`（记录字段与块正文纯文本）。基础部署使用 PostgreSQL `pg_trgm` GIN 索引；当检测到 ParadeDB `pg_search` 扩展可用时优先走 `pdb.jieba` BM25 索引。
- **向量与混合融合**：配置 `SYNO_EMBEDDING_PROVIDER` 后，后台按 H1/H2 切分语义块并写入 `node_chunks` / `node_embeddings`，查询时在 SQL 内用 `RRF(k=60)` 融合关键词与向量召回结果。
- **安全与认识论排序**：检索先在 SQL 层用有效权限投影过滤，再对命中文档按 `block_acl` 脱敏隐蔽块并复核匹配，避免通过搜索片段泄露无权读取的块内容。排序权重综合 `verified`（1.35）/`reviewed`（1.15）/`human_draft`（1.0）/`agent_unreviewed`（0.72）/`stale`（0.55）系数，并支撑 `context.pack` 上下文编译器打包高信噪比证据。

### 4.4 扩展架构

同知不提供类似 Obsidian 的进程内插件 API，而是通过四层受控机制提供扩展能力：
1. **声明式扩展**：页面属性、跨库 `node.query`（查询视图）、站内自动化规则（事件/Cron）、页面模板变量、自定义 Prompt/Skill 库。
2. **外观与命令定制**：基于 `@layer user-theme` 的样式覆盖与中央 Command Registry 快捷键映射。
3. **MCP Apps（SEP-1865）**：将外部 MCP Server 的 `ui://` 界面放进声明式 CSP 隔离的沙箱 iframe，通过 JSON-RPC `postMessage` 通信，需要操作数据时经用户确认后走 `OperationRegistry` 落库。
4. **运行时扩展与 SDK**：服务端提供 `OperationRegistry.register()` / `.use()` 扩展点，编辑器提供 `BlockDescriptorRegistry`（`defaultBlockRegistry`），对外开放 `@syno/sdk` 与本地同步 CLI（`scripts/sync-cli.ts`）。

---

## 5. 本地开发与质量门禁

### 常用开发命令

```bash
pnpm db:up          # 启动本地 PostgreSQL 18 容器（55432 端口）
pnpm db:up:paradedb # 可选：启动含 pg_search 与 pgvector 的 ParadeDB 容器
pnpm migrate        # 应用数据库迁移
pnpm migrate:status # 检查迁移状态与校验和
pnpm dev            # 启动 Fastify 后端（8787 端口）
pnpm dev:web        # 启动 Vite 前端开发服务器（5173 端口）
pnpm worker         # 启动独立后台 Worker
```

### CI 强制门禁（`.github/workflows/ci.yml`）

每次提交合入前需要保证以下校验全部通过：

```bash
pnpm typecheck                  # 全仓 TypeScript 类型检查（root + @syno/ui + @syno/web + @syno/sdk）
pnpm lint:design --strict       # 严格校验 apps/web/src/**/*.module.css 令牌合规性
pnpm migrate:lint               # 校验 SQL 迁移命名、递增编号与 Expand-and-Contract 兼容性
pnpm --filter @syno/web build   # 前端生产构建 + 首屏 JS (<=110KB) / CSS (<=14KB) / 打开文档 JS (<=330KB) gzip 预算
pnpm test                       # 7 个子包的单元测试（shared, blocks, editor, operations, sync, sdk, web）
pnpm test:server                # PostgreSQL 18 服务端集成测试（含 syno_owner / syno_app 拆角色 RLS 隔离用例）
```

如需运行全套本地验证或浏览器视觉/控件验证脚本，可按需使用 `scripts/verify-all.ts`、`scripts/verify-editor.ts`、`scripts/verify-design-parity.ts` 与 `scripts/verify-design-controls.ts`。
