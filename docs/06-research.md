# 同知 Syno — 调研纪要（2026-11-13）

> 所有事实核查于 2026-11-13。标注「未证实」的条目不要作为决策依据。
> 这份文档的作用是：半年后有人问「为什么不用 X」，答案在这里。

---

## 1. 竞品横评

### 1.1 技术栈真相

| 项目 | 前端 / 编辑器 | 协作 | 后端 | 中间件 | 离线 |
|---|---|---|---|---|---|
| Colanode | React + Vite；Tiptap 3 | Yjs | Node Fastify | PG(+pgvector)、Redis、S3、BullMQ | 原生 local-first（SQLite / wasm+OPFS） |
| AppFlowy | Flutter + React Web；自研 editor / Slate | Yrs (Rust) | Rust Actix + SQLx | PG、Redis、MinIO、GoTrue、AI、Worker、Search | 部分 |
| Huly | TS/Svelte；自研 ProseMirror 系 | Yjs（collaborator 服务） | 30+ TS 微服务，transactor 为核心 | CockroachDB、Elasticsearch、MinIO、Redpanda、Redis | 弱 |
| AFFiNE | React；BlockSuite（Yjs） | Yjs | NestJS | PG(Prisma)、Redis、S3 | 部分（IndexedDB） |
| Docmost | React + Mantine；Tiptap 3.33 | Yjs + Hocuspocus 4.8 | NestJS | PG18、Redis8 | y-indexeddb |
| Outline | React + MobX；ProseMirror 自研 schema | Yjs + Hocuspocus | Koa 3 | PG、Redis、S3 | 弱 |

### 1.2 数据模型与导出

| 项目 | 模型 | 块 ID | Markdown 导出现状 |
|---|---|---|---|
| Colanode | **单 `nodes` 表**（ULID + type + parent），正文分表 | 稳定（客户端生成） | 有导出，保真未证实 |
| AppFlowy | `BlockPB` 树 + Database/Field/Row | 稳定 | 弱，20+ open issue |
| Huly | Card/Document + class schema | 稳定 | MD 导入导出仍在 FR |
| AFFiNE | BlockSuite block 树（`sys:id`） | 稳定 | 18+ open issue（database block 报错、复制丢样式） |
| Docmost | `pages` + TipTap JSON + `fractional-indexing` | 稳定（unique-id 扩展） | 有；`<br>` 丢失、空表头等 issue |
| Outline | `documents` + ProseMirror JSON | 稳定 | 有，issue 少 |

**结论**：Markdown 导出在块模型产品里普遍是「有，但不完美」。这印证了我们的立场——导出要做，但不承诺往返无损。

### 1.3 权限 / 接口 / 许可 / 活跃度

| 项目 | 资源级权限 | 官方 MCP | 许可证 | 近 6 月 | 自托管依赖 |
|---|---|---|---|---|---|
| Colanode | 有（collaborator） | 无 | Apache-2.0 | **0 提交（2026-04 后休眠）** | 3 |
| AppFlowy | 有（细节未证实） | 无 | AGPL-3.0（Cloud 已归档） | 主仓 2 | 8+ |
| Huly | 有（角色+空间） | 无 | EPL-2.0 | release 停于 2026-07 | 10+ |
| AFFiNE | **弱**（无页级 ACL） | **有**（`/api/workspaces/{id}/mcp`，Streamable HTTP） | 前端 MIT / **后端 EE** | 每日 | 3–4 |
| Docmost | 有（页级，Business 起） | **有**（OAuth 2.0，需 Business/Enterprise） | AGPL-3.0 | 100+ | **2** |
| Outline | 有（Collection + Group） | 无 | **BUSL-1.1**（禁 Document Service） | 100+ | 3 |

### 1.4 对「是否 fork」的判决

| 候选 | 判决 | 理由 |
|---|---|---|
| Docmost | **借鉴**，不 fork | 唯一依赖少 + AGPL + 有 MCP 先例；但块模型、Agent 主体、治理都要重写，且关键能力在付费档 |
| AFFiNE | **借鉴 MCP 设计** | 后端 EE 许可，fork 违约；BlockSuite 学习曲线陡；权限薄 |
| Colanode | **借鉴数据模型** | 单 nodes 表 + ULID 是最优雅的 Agent 友好模型；项目已休眠 |
| Huly | **借鉴活动流** | 运维成本劝退 |
| AppFlowy | **仅抄形态** | 服务端闭源 |
| Outline | **借鉴 REST/scopes 设计** | BUSL 禁止平台化使用 |

---

## 2. MCP 现状（spec 2026-07-28）

### 2.1 协议层

- **无状态化**：删除 `initialize` 握手与 `Mcp-Session-Id`；每个请求在 `_meta` 带 `protocolVersion` / `clientCapabilities`；新增 `server/discover` 做能力发现。`ping`、`logging/setLevel`、`roots/list_changed` 被删。
- **传输**：仅 `stdio` 与 `Streamable HTTP`。后者**删除 SSE 断线重放**（`Last-Event-ID` 移除），断流需用新 request id 重发。
- **授权**：`resource` 参数（RFC 8707）**MUST** 出现在 authorization 与 token 请求；RFC 9728 Protected Resource Metadata 为 MUST；RFC 9207 `iss` 严格比对。客户端注册优先级：pre-registered → **CIMD**（Client ID Metadata Document）→ DCR（**deprecated**）。**禁止 token passthrough**。
- **OAuth 2.1 仍是 draft**（`draft-ietf-oauth-v2-1-13`），不是 RFC。

### 2.2 对我们最有价值的两件事

1. **MRTR（Multi Round-Trip Requests）**：server 返回 `input_required` + `inputRequests`，client 带 `inputResponses` 重发原请求。官方措辞就是 "approval gates, review steps"。
   → **审批可以直接发生在一次 tool call 内**，不必让 Agent 轮询「我的提案批了吗」。
2. **Tasks 扩展**（`io.modelcontextprotocol/tasks`）：`CreateTaskResult` + `tasks/get` / `update` / `cancel`，含 TTL 与轮询间隔，支持 `input_required` 状态。
   → 长任务（批量改写、全库整理）有协议级承载。

### 2.3 三条必须遵守的负面约束

- **Tool annotations 全是 hint，不可信**（`readOnlyHint` 默认 false、`destructiveHint` 默认 true）。风险分级必须由平台侧按 tool name + 参数二次判定，不能信声明。
- **MCP 订阅不能当唤醒机制**：`subscriptions/listen` 绑在 client 连接上、删除断线重放、按 URI 而非查询条件订阅。跨 Agent 唤醒必须走 webhook/队列 + 外部 runtime。
- **Sampling / roots / logging 均已 deprecated**，不要在设计里依赖。

### 2.4 Agent 身份

业界已收敛到「Agent 是独立主体」：
- **Entra Agent ID**：agent identity 与 user/application identity 分开；引入 blueprint（模板）、sponsor（人类责任人）、inactivity policy。
- **A2A**：`/.well-known/agent-card.json` 发布身份与能力，支持卡片签名；`TASK_STATE_AUTH_REQUIRED` 做任务内授权。
- **RFC 8693 Token Exchange**：`act` claim 表达**委托**（A 代表 B，但 A 仍是 A），与 impersonation 严格区分。
- **DPoP（RFC 9449）**：sender-constrained token，防复制。

**落地模型**：Agent 用自己的 client credentials 换短 TTL token，token 内 `sub=agent:<id>`、`act.sub=<owner>`、`aud=<mcp-server>`、`scope`。审计同时归属人与 Agent。

---

## 3. 授权模型

- **Zanzibar**：`document:readme#editor@user:emilia`，subject 可为 userset（`team:eng#member`），递归继承是模型内建的。生产规模 2 万亿 ACL、p95 < 10ms。
- **Leopard 索引**：把 group→group 关系扁平化（`GROUP2GROUP` / `MEMBER2GROUP`），把可达性变成集合运算。代价：一次 tuple 变更可能触发上万条事件。——**这就是「物化投影」的原始出处**。
- **List objects 三种实现**（OpenFGA 官方）：search-then-check / 本地反向索引 / ListObjects 取 ID 集。官方明确警告 ListObjects 性能 "vary drastically"，有采用者（OpenLane）改用 overfetch + BatchCheck。
- **迁 OpenFGA 的边界**：权限是图状、需要 list filtering、需要解释「为什么有权限」→ 值；单机、规则 < 10 条、层级 ≤ 2 → 不值。**我们处在后者，但 tuple 形状对齐前者。**

---

## 4. 审计与回滚

- **Hash chain = Merkle 树的 append-only log**（RFC 6962 CT 是最成熟范式）。单链只能证「未篡改」，**防不了整条替换**，所以必须有外部锚点（另一存储 / WORM 桶）。不要把可变字段（`updated_at`）放进 hash。
- **撤销会话的改动**：默认**快照回滚 + 3-way merge**（session 前 vs session 后 vs 当前，只回退该 session 触及的字段）；**反操作**用于外部副作用（发邮件、调外部 API）。撤销本身进审计链（`undo_of`）。

---

## 5. 基础设施

- **中文检索**：PG 内置 `tsvector` 对中文基本不可用。`pg_jieba` 末次提交 2023-10、只测到 PG11，**勿用**。`pg_bigm` 活跃但只有二 gram。`zhparser` 活跃（CI 已过 PG18）但需编译 SCWS。**ParadeDB `pg_search`** 内置 `pdb.jieba`，同一扩展提供 BM25 + 向量 + RRF 函数，官方镜像覆盖 PG15–18 → 首选。
- **Typesense 的中文**只是 ICU BreakIterator，无专用分词；Meilisearch 用 charabia + jieba 词典，百万级再考虑。
- **向量**：pgvector 默认 `m=16, ef_construction=64, ef_search=40`；100 万 × 1536 维 float32 裸向量约 6GB，加索引 7–8GB，**索引超过内存一半就落盘**。`halfvec` / binary quantization 可降到 1/2–1/32。
- **融合**：RRF（k=60），无需分数归一化。
- **分块**：按 H1/H2 切，chunk 前缀拼标题路径；> 500 token 再滑动窗口，15% overlap。
- **队列**：pgmq（PG14–18、无后台进程、同事务），按 `webhook` / `export` / `reindex` 分队列。
- **协作横向扩展**：Hocuspocus 官方 `extension-redis` 做 fanout；单机不要 Redis。PG LISTEN/NOTIFY 有 8KB 负载与连接数限制。
- **对象存储**：**MinIO 仓库 2026-04 归档、README 写明不再维护** → Garage（定位中小自托管、轻量、AGPL）。
- **最小部署**：`postgres(paradedb)`、`api`、`web`、`worker`（同镜像不同命令）、`hocuspocus`、`garage`，前置 Caddy。

---

## 6. 未证实 / 需实测

| 项 | 状态 | 处理 |
|---|---|---|
| 中文 IME 在块级 NodeView 下的具体缺陷 | 未证实 | M1 第一周建回归用例 |
| ProseMirror 生产级虚拟滚动方案 | 未证实 | 默认块级懒渲染，不做真虚拟滚动 |
| Loro 的 ProseMirror 绑定成熟度 | 未证实 | 只在 Yjs 拖拽压测失败时启用 |
| Huly 编辑器底层库 / AFFiNE 是否用 ES | 未证实 | 不影响决策 |
| ParadeDB 中文长文档 BM25 相关性实测 | 未证实 | M1 用真实笔记做一次对比 |
| 「信任阶梯」的 N 值与阈值 | 经验值，无公开 A/B | 按自身审计量调参 |
