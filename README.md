# 同知 Syno

同知（Syno）是一个面向人类与 AI Agent 共同协作的知识工作空间。笔记、结构化数据库、受控记忆和工作区标签在同一套权限和审计模型下运行。Agent 在这里有独立身份、人类责任人、受控的权限范围和完整的修改记录。

## 核心能力

- **写作与知识组织**：基于块树模型的富文本编辑器，支持斜杠菜单、`[[双链]]`、反向链接、知识图谱、多栏分栏、KaTeX 数学公式、Mermaid 图表、代码语法高亮、折叠块、行内评论与全屏版本历史。已访问文档缓存在本地，断网时可以阅读，也能把快速捕获或草稿写入离线队列等待重连同步。
- **结构化数据库**：提供表格、看板、日历、列表、画廊、时间线 6 种视图，支持筛选、排序、分组、列尾统计、关系字段、Rollup 和公式。每条数据库记录本身就是完整页面，既能侧边预览，也能直接嵌入正文作为内联数据库或跨库查询视图。
- **人机协作与治理**：编辑器左侧边注直接标出哪些段落由 Agent 写入、依据什么来源，以及是否经过人类复核。所有写操作经过统一风险分级（L0–L3）：低风险动作留痕直接执行，高影响修改生成文档内行内建议态与收件箱提案，支持按块部分接受、8 秒内快捷撤销、按会话整体回滚，以及空间熔断与全局 Agent 急停开关。
- **开放接入与数据可迁移**：内置 MCP Streamable HTTP（支持 PAT、短时效令牌和 OAuth 2.1）、面向集成方的 `/api/v1` 接口、Outbox Webhook 与站内自动化、MCP Apps 沙箱扩展组件、`@syno/sdk`，以及 Obsidian Vault / Notion ZIP 导入、全库 Markdown + JSON 导出和增量本地同步 CLI。

## 快速开始

### 方式一：Docker Compose 自托管部署（推荐）

环境要求：安装有 Docker 与 Docker Compose 的 Linux 主机（建议 2 核 4GB 内存以上）。

```bash
cp .env.example .env
```

编辑 `.env`，至少修改以下配置：
- `POSTGRES_PASSWORD`、`SYNO_OWNER_PASSWORD`、`SYNO_APP_PASSWORD`：分别设置强随机密码（注意 `SYNO_APP_PASSWORD` 使用 URL 安全字符）。
- `SYNO_SHARE_SECRET`：通过 `openssl rand -hex 32` 生成，用于公开分享链接解锁会话签名。
- `PUBLIC_BASE_URL`：填写实际访问地址（例如 `https://syno.example.com`）。

启动服务：

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

容器就绪后，服务默认监听在 `127.0.0.1:8787`。建议前置 Caddy 或 Nginx 配置 HTTPS 反向代理，随后在浏览器访问初始化页面创建第一个工作空间与管理员账号。更多运维、备份与升级命令见[自托管部署与运维](docs/self-hosting.md)。

### 方式二：本地源码运行

环境要求：Node.js >= 22、pnpm、Docker。

```bash
pnpm install
cp .env.example .env
```

确认 `.env` 中 `DATABASE_URL` 和 `SYNO_OWNER_PASSWORD` 密码一致后，初始化数据库并启动前后端：

```bash
pnpm db:up          # 启动 PostgreSQL 18 容器（映射本地 55432 端口）
pnpm migrate        # 应用全部 SQL 迁移
pnpm bootstrap      # 可选：创建一个示例工作空间、人类账号与示例 Agent，并打印初始 PAT
```

在两个终端中分别启动服务（Vite 开发服务器会自动将 `/api`、`/collab`、`/mcp`、`/oauth` 等请求代理到后端）：

```bash
pnpm dev            # 后端 API、MCP 与协作服务（http://localhost:8787）
pnpm dev:web        # Web 前端（http://localhost:5173）
```

如需独立进程处理 Webhook 投递、定时自动化规则、过期知识巡检或向量索引同步，可再启动后台 Worker：

```bash
pnpm worker
```

## 文档导航

### 产品与使用文档

- [使用指南](docs/user-guide.md)：工作空间概念、编辑器与数据库用法、人机审阅流程、记忆管理与快捷键速查
- [Agent 接入与集成](docs/agent-integration.md)：3 分钟接入向导、MCP 协议、`/api/v1` 集成接口、Webhook、自动化、`@syno/sdk` 与同步 CLI
- [自托管部署与运维](docs/self-hosting.md)：生产部署、环境变量参考、ParadeDB 语义检索开关、备份恢复与升级策略

### 开发者文档

- [技术架构与本地开发](docs/developer/architecture.md)：单仓模块职责、数据模型、安全隔离与 CI 门禁
- [设计系统规范](docs/developer/design-system.md)：Paper & Ink 视觉规范、令牌约束与静态扫描规则
- [架构决策记录](docs/developer/decisions.md)：核心技术选型与权衡依据
- [`@syno/ui` 组件库](packages/ui/README.md)：基础 UI 原语使用说明
