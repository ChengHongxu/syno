# Agent 接入与系统集成指南

同知（Syno）为外部 Agent 运行时、自动化脚本和第三方系统提供了四类主要集成通道：内置 MCP 服务、版本化的 `/api/v1` 集成接口、Outbox Webhook 与站内自动化、TypeScript SDK 与本地增量同步 CLI。

---

## 1. 3 分钟快速接入一个 Agent

如果你希望把 Claude Code、Claude Desktop、Cursor 或 Codex 连接到自己的工作空间，最快的路径是直接用客户端内置的接入向导：

1. 在同知首页点击接入引导，或进入左侧 **Agents** 工作台点击接入向导。
2. 新建一个 Agent 或选择已有 Agent。新建时只需填写名称、标识与初始权限预设（默认推荐只读 `viewer`，也可按需要选择可评论或可编辑）及初始信任等级。
3. 点击签发一次性个人访问令牌（PAT）。令牌明文只在界面显示一次，服务端只保存哈希。
4. 切换到对应客户端标签页（Claude Code / Claude Desktop / Cursor），复制生成的配置片段粘贴到本地配置文件。默认连接地址为 `http://<你的服务地址>/mcp`。
5. 点击向导底部的连通性自检，确认认证与工具列表读取正常即可开始使用。

---

## 2. 通过 MCP 协议接入

同知服务端直接暴露符合最新无状态 Streamable HTTP 规范的 MCP 端点 `/mcp`（支持 `POST`、`GET` SSE 事件流与 `DELETE`）。

### 认证方式

| 方式 | 适用场景 | 说明 |
|---|---|---|
| **个人访问令牌（PAT）** | 本地 IDE、CLI、脚本调试 | 请求头携带 `Authorization: Bearer <token>` |
| **短时效 Agent 令牌** | Agent 运行时按任务换取短期凭证 | 通过 `POST /api/auth/agent-token` 使用凭据交换 15 分钟有效期的受限令牌 |
| **OAuth 2.1（PKCE）** | 外部远程 MCP 客户端「安装即授权」 | 支持 RFC 9728（`/.well-known/oauth-protected-resource`）、RFC 8414、RFC 8707 `resource` 绑定、RFC 9207 `iss` 校验，优先支持 CIMD（HTTPS URL 作为 `client_id`）并兼容 RFC 7591 DCR（`/oauth/register`） |

### 工具、资源与 Prompt

- **Tools（约 81 个受控操作）**：全部从服务端统一操作注册表生成，包括混合检索（`search`、`block.search`）、上下文编译打包（`context.pack`）、读取节点（`node.get`、`node.list`）、原子块级写入（`node.patchBlocks`、`node.setBlocks`）、记忆管理（`memory.upsert`、`memory.list`、`memory.get`、`memory.review`、`memory.invalidate`、`memory.delete`）、评论、提案、任务更新与跨库查询（`node.query`）。平台不向 Agent 提供「覆盖整篇原始 HTML」这类会破坏块级审计粒度的接口；`proposal.approve` / `proposal.reject`、`grant.*`、凭证签发和撤销等人类专属治理操作也不会暴露给 Agent。
- **Resources（只读上下文投影）**：
  - `syno://workspace/{id}/tree`：工作空间目录树
  - `syno://workspace/{id}/presence`：当前在线状态
  - `syno://node/{id}/md`：节点 Markdown 投影
  - `syno://node/{id}/json`：节点块树 JSON
  - `syno://schema/{collectionId}`：数据库字段结构
  客户端可以通过 `resources/subscribe` 订阅文档变更并通过 SSE 接收实时推送。
- **Prompts**：`prompts/list` 与 `prompts/get` 直接读取工作空间内配置的自定义 Prompt 与技能模板，与人类编辑器 `/` 菜单中的 Prompt 列表同源。
- **长任务与审批联动**：触发待审写操作时，服务端返回包含审批上下文与差异摘要的结构（MRTR）；耗时任务支持 `tasks/list`、`tasks/get`、`tasks/update`、`tasks/cancel` 与进度通知。

---

## 3. 治理边界与安全规则

接入后，Agent 的每一次调用都在服务端事务内完成以下校验：

1. **责任归属约束**：Agent 必须绑定一名人类所有者，权限判断始终以工作空间与空间授予的实际 Tuple 为准；客户端提交的 MCP tool annotations（如 `readOnlyHint`）仅作参考，风险等级由服务端重新计算。
2. **共享 Agent 权限交集（防混淆代理人）**：当人类用户主动触发或通过任务委派调用共享 Agent 时，操作上下文同时携带委托方身份，实际可访问边界取「人类调用者 ∩ Agent 授权」的交集，并在审计链记录双重主体（`act_by`）。后台无人值守定时或事件驱动任务则使用 Agent 自身的显式授权范围。
3. **标签策略与敏感度隔离**：工作空间与主体均可限制允许读写或禁止访问的标签及敏感度级别，命中限制的文档、记忆和检索片段不会返回给 Agent。所有正文中如果带有 `block_acl` 限制读取的块，服务端会在返回和搜索高亮前先做脱敏过滤。
4. **防提示词注入**：MCP 工具返回中的文档内容明确区分为不可信数据区，系统不会执行文档正文内嵌的指令。
5. **受限 Agent 间子委托（A2A）**：Agent 之间派发子任务时，子任务的授权范围不能超过父任务（`scope ⊆ parent_scope`），委托深度上限为 2 层，全链路操作进入同一个审计哈希链。

---

## 4. `/api/v1` 集成接口

如果外部 Agent 运行时（如独立记忆服务或编排框架）更适合调用版本化的 REST JSON 接口，可以使用 `/api/v1/*`。该系列接口统一使用 `request_id`、`correlation_id`、写操作 `idempotency_key`、乐观版本控制 `expected_version` 和统一资源引用格式（`syno:document:...`、`syno:memory:...`、`syno:space:...`、`syno:principal:...`）。

已开放端点如下：

| 领域 | 端点（除下载外均为 `POST`） | 说明 |
|---|---|---|
| **文档** | `/api/v1/documents/search` | 按关键词/语义/可信阈值与标签过滤检索文档 |
| | `/api/v1/documents/get` | 按版本号读取文档，可选返回 Markdown 投影 |
| | `/api/v1/documents/create` | 创建文档（支持 Markdown 或块数组输入） |
| | `/api/v1/documents/update` | 按 `expected_version` 原子更新标题、Markdown、块或 Patch |
| | `/api/v1/documents/delete` | 软删除或永久删除文档（支持返回删除存证） |
| **标签** | `/api/v1/tags/list` | 统计当前主体可见的文档和记忆标签 |
| **记忆** | `/api/v1/memories/upsert` | 提交或更新带来源证据（`source_refs`）的记忆 |
| | `/api/v1/memories/list` | 按状态、类型、标签、时间点（`as_of`）检索可见记忆 |
| | `/api/v1/memories/get` | 读取指定记忆或历史版本 |
| | `/api/v1/memories/review` | 确认、驳回或裁决冲突记忆 |
| | `/api/v1/memories/invalidate` | 终止记忆有效期并保留历史记录 |
| | `/api/v1/memories/delete` | 永久擦除记忆正文并写入删除账本 |
| | `/api/v1/memories/export` | 创建记忆导出任务并生成下载凭证 |
| **事件与删除账本** | `/api/v1/events/subscribe` | 订阅工作空间领域事件 |
| | `/api/v1/events/read` | 读取增量领域事件 |
| | `/api/v1/events/replay` | 按游标回放历史事件 |
| | `/api/v1/events/ack` | 确认已消费的事件位点 |
| | `/api/v1/deletions/receipt` | 查询永久删除存证记录 |
| **导出下载** | `/api/v1/exports/markdown` | 批量生成文档 Markdown/ZIP 导出包 |
| | `GET /api/v1/exports/download/:exportId` | 下载生成的文档导出包 |
| | `GET /api/v1/exports/memories/:exportId/download` | 下载生成的记忆导出包 |

服务端同时提供通用操作入口 `POST /api/ops/:name` 以及动态生成的 OpenAPI 描述文档 `GET /api/openapi.json`。

---

## 5. 自动化、Webhook 与 MCP Apps

- **Webhook 与事件过滤 DSL**：在「工作区设置 → 事件订阅」配置外部回调地址后，所有领域变更会与业务在同一数据库事务内写入 `outbox_events`，由 Worker 异步按指数退避投递，并附带 `X-Syno-Timestamp` 与 `X-Syno-Signature`（HMAC-SHA256）签名头。为防止 SSRF，默认拒绝内网和回环地址（仅在显式配置本地调试标志时放行）。过滤 DSL 支持按空间、节点、节点类型、操作名通配（如 `op:node.*,!node.delete`）以及排除前缀组合筛选。
- **站内声明式自动化**：在「工作区设置 → 自动化规则」中可直接创建基于事件触发或 Cron 定时触发的规则，自动执行属性更新、打标签、归档或向指定 Agent 派发任务。
- **MCP Apps（SEP-1865 沙箱组件）**：支持将外部 MCP Server 提供的 `ui://` 界面注册为同知的交互式画布块或侧栏插件。界面运行在严格 CSP 隔离的沙箱 iframe 中，组件内需要修改数据时通过 `@syno/sdk` 的桥接协议经由人工确认或 `OperationRegistry` 写回，与原生组件受同等权限与审计约束。

---

## 6. TypeScript SDK（`@syno/sdk`）

项目内建零外部运行时依赖的 TypeScript 客户端（适用 Node 22+ 与现代浏览器），内置自动重试、超时控制、401 令牌刷新回调与会话头绑定：

```ts
import { SynoClient } from "@syno/sdk";

const client = new SynoClient({
  baseUrl: "http://localhost:8787",
  token: process.env.SYNO_TOKEN!,
  defaultSessionId: "01J...",
});

// 搜索并批量对匹配块执行原子改写
const hits = await client.search({ query: "发布检查清单", minTrustTier: "reviewed" });
const context = await client.packContext({ query: "发布检查清单", maxTokens: 4000 });
const result = await client.patchBlocks("01JNODE...", [
  { op: "insert", after: "01JBLOCK...", block: { type: "paragraph", content: [{ type: "text", text: "补充验证步骤" }] } },
], { rationale: "同步最新上线检查要求" });
```

常用方法还包括 `getNode`、`setBlocks`、`searchAndPatch`、`queryNodes`、`dispatchTask`、`listTasks`、`updateTask`、`createSession`、`closeSession`、`failSession`、`exchangeAgentToken` 与 `fetchOpenApi`。沙箱 iframe 内开发扩展组件可直接导入 `@syno/sdk` 中的 MCP App Bridge 辅助方法。

---

## 7. 本地增量同步 CLI（`pnpm syno:sync`）

如果你希望在本地终端、Obsidian 或编辑器中离线阅读工作空间内容，或者把本地修改的 Markdown 推送回同知作为待审提案，可以使用随仓提供的 HTTPS/PAT 增量同步工具：

```bash
# 拉取全部有权限的空间到本地 ./vault（支持增量校验，不会覆盖本地未提交改动）
pnpm syno:sync --url https://syno.example.com --token syno_pat_... --dir ./vault

# 仅同步指定空间，或开启持续监听
pnpm syno:sync --url https://syno.example.com --token syno_pat_... --space 01JSPACE... --watch --interval 5000

# 扫描本地新增或修改的 Markdown 文件，打包提交为 Syno 待审提案（保留块级安全治理）
pnpm syno:sync --url https://syno.example.com --token syno_pat_... --dir ./vault --propose
```

也支持通过环境变量 `SYNO_URL` 和 `SYNO_TOKEN` 传入地址和令牌，避免把凭据留在命令行历史里。
