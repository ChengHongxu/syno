# 同知 Syno 自托管部署与运维指南

本文档说明同知（Syno）自托管实例的部署架构、环境变量配置、可选搜索增强、备份与恢复操作、一条命令升级流程，以及数据库迁移兼容性契约。

---

## 1. 部署架构与硬件要求

生产编排文件 `docker-compose.prod.yml` 面向 **2 核 4GB 内存（2C4G）的 Linux VPS** 做了资源预配，默认拉起三个协同容器：

1. **`postgres`（PostgreSQL 18）**：配置 `shared_buffers=256MB`、`effective_cache_size=1GB`、`work_mem=8MB`、`max_connections=60`，在 4GB 主机上为应用和系统文件缓存留足内存。初始化脚本 `docker/initdb/01-create-database.sql` 会自动建立两个隔离角色：负责建表迁移的 `syno_owner` 和运行业务查询的受限非特权角色 `syno_app`（受 PostgreSQL 强制行级安全策略约束）。
2. **`migrate`**：一次性迁移容器，使用 `syno_owner` 顺序校验并执行未应用的 SQL 迁移，成功后退出。
3. **`syno`**：单进程生产应用容器（`NODE_OPTIONS=--max-old-space-size=1024`，内存上限 `1536M`），以 `syno_app` 连接数据库，同时承载 REST API、MCP `/mcp`、OAuth 2.1、Hocuspocus `/collab` 实时协作、公开分享 SSR 页面以及编译后的前端静态资源。端口默认只绑定宿主机回环地址 `127.0.0.1:8787`，前面配合 Caddy 或 Nginx 终止 TLS 并转发 WebSocket 与 HTTP 流量。

---

## 2. 首次部署

### 2.1 准备配置与启动

```bash
cp .env.example .env
```

编辑 `.env` 设置生产环境变量（至少替换全部 `CHANGE_ME` 占位符）：

```bash
# 生成 32 字节十六进制分享签名密钥
openssl rand -hex 32
```

注意 `SYNO_APP_PASSWORD` 应只使用 URL 安全字符（字母、数字、`-`、`_` 等），避免连接串解析异常。完成配置后启动生产栈：

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

启动完成后验证健康检查接口：

```bash
curl -fsS http://127.0.0.1:8787/health
```

### 2.2 账号初始化

首次部署没有预设账号。你可以通过以下两种方式之一完成初始化：
- **浏览器引导**：在浏览器打开站点地址，系统检测到未初始化后会自动进入首次注册页（对应后端 `POST /api/auth/bootstrap`），创建第一个工作空间、默认空间和人类管理员账号。
- **脚本初始化**：如果在无界面环境搭建测试实例，也可以在配置好 `DATABASE_URL` 后运行 `pnpm bootstrap`，脚本会生成初始工作空间、管理员账号与一个示例 Agent 并输出两枚一次性 PAT。

### 2.3 反向代理注意事项

如果前面挂接了 Caddy 或 Nginx，请确保：
- 正确转发 WebSocket 升级头（`Upgrade`、`Connection`）以支持 `/collab` 实时协作。
- 保留 `Host` 与 `X-Forwarded-Proto` 头，确保公开链接和 OAuth 2.1 元数据接口返回正确的 HTTPS 域名（并与 `PUBLIC_BASE_URL` 保持一致）。
- 若使用 `MCP` SSE 推送或 `/api/v1` 事件流，关闭对 `text/event-stream` 响应的代理缓冲。

---

## 3. 环境变量参考

### 核心服务与数据库

| 变量名 | 默认值 / 示例 | 说明 |
|---|---|---|
| `DATABASE_URL` | `postgres://syno_owner:...@127.0.0.1:55432/syno_core` | 应用连接串；生产编排中自动注入为受 RLS 约束的 `syno_app` 连接串 |
| `MIGRATION_DATABASE_URL` | 未设置时回退到 `DATABASE_URL` | 执行迁移、备份、恢复时的数据库所有者（`syno_owner`）连接串 |
| `POSTGRES_PASSWORD` | 必填（生产编排） | PostgreSQL 超级用户密码 |
| `SYNO_OWNER_PASSWORD` | 必填 | `syno_owner` 角色密码，首次初始化容器时创建 |
| `SYNO_APP_PASSWORD` | 必填（生产编排） | `syno_app` 应用角色密码 |
| `PORT` | `8787` | HTTP 与 WebSocket 监听端口 |
| `SYNO_BIND_ADDR` | `127.0.0.1` | Docker 生产编排的宿主机绑定地址 |
| `PUBLIC_BASE_URL` | `http://localhost:8787` | 对外访问根 URL，同时作为 MCP 资源标识符（`aud`）与公开分享链接前缀 |
| `SYNO_SHARE_SECRET` | 生产环境强烈建议必填 | 公开分享密码验证 Cookie 的 HMAC 签名密钥 |
| `PG_POOL_MAX` | `25` | PostgreSQL 连接池最大连接数 |

### 存储、协作与安全行为

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `SYNO_SERVE_WEB` | 镜像内 `1` | 设为 `1` 时由 Fastify 直接托管 `apps/web/dist`（或 `SYNO_WEB_DIST_DIR` 指定目录）静态前端 |
| `SYNO_AUTO_MIGRATE` | 镜像内 `true`，`compose.prod` 设为 `false` | 容器启动入口是否自动执行 `pnpm migrate`；生产编排交由独立 `migrate` 容器处理 |
| `SYNO_FILES_DIR` | `.data/files`（容器内 `/data/files`） | 上传图片与文件附件的内容寻址存储目录 |
| `SYNO_BACKUPS_DIR` | `.data/backups`（容器内 `/data/backups`） | `pnpm backup` 备份包默认输出目录 |
| `SYNO_DELETION_LEDGER_PATH` | `.data/deletion-ledger.ndjson` | 永久删除存证账本追加文件路径 |
| `SYNO_ALLOW_LOCAL_WEBHOOKS` | `false` | 是否允许向回环或内网地址投递 Webhook（仅本地联调时设为 `true`） |
| `SYNO_COLLAB_PATH` | `/collab` | Hocuspocus 实时协作 WebSocket 路径 |
| `SYNO_COLLAB_DEBOUNCE_MS` | `2000` | 协同文档更新节流持久化到 `nodes.doc` 与审计链的毫秒间隔 |
| `SYNO_COLLAB_VERBOSE` | `0` | 设为 `1` 输出协同连接调试日志 |

### 后台任务与混合向量检索（可选）

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `SYNO_DISABLE_INPROCESS_WORKER` | 未设置（默认启用内嵌循环） | 当额外启动独立 `pnpm worker` 进程时可设为 `1`，避免主 Web 进程重复调度 |
| `SYNO_OUTBOX_INTERVAL_MS` | 默认轮询间隔 | Outbox 投递器扫描间隔（毫秒） |
| `SYNO_SWEEP_INTERVAL_MS` | `600000`（10 分钟） | 知识有效期到期巡检间隔（毫秒） |
| `SYNO_EMBEDDING_PROVIDER` | `none` | 可选 `none`、`openai`、`ollama`；默认 `none` 仅使用关键词检索，不产生外部依赖 |
| `SYNO_EMBEDDING_BASE_URL` | 按 Provider 取默认地址 | OpenAI 兼容接口或本地 Ollama API 地址 |
| `SYNO_EMBEDDING_API_KEY` | 空 | 向量服务 API Key（Ollama 本地通常留空） |
| `SYNO_EMBEDDING_MODEL` | 空 | 向量模型名称 |
| `SYNO_EMBEDDING_TIMEOUT_MS` | `8000` | 向量请求超时时间（毫秒） |
| `SYNO_EMBEDDING_SYNC_INTERVAL_MS` | `5000` | 后台增量生成文档块向量的同步间隔（毫秒） |

### 启用 ParadeDB 中文 BM25 与向量混合检索

默认编排使用轻量 `postgres:18-alpine`，依靠 `nodes.plain_text` 物化列和 `pg_trgm` 索引提供零额外依赖的关键词检索。如果希望获得更高精度的新闻/长文中文 BM25（`pg_search` 的 `pdb.jieba` 分词）和基于 `pgvector` + SQL `RRF(k=60)` 的混合检索：

1. 使用可选 ParadeDB 配置启动数据库容器（开发期可直接执行 `pnpm db:up:paradedb`；生产环境将 `docker-compose.prod.yml` 的 Postgres 镜像切换为 `paradedb/paradedb:0.26.6-pg17` 并配合独立数据卷迁移）。
2. 在 `.env` 中设置 `SYNO_EMBEDDING_PROVIDER=openai` 或 `ollama` 及对应模型地址。
3. 服务端在运行时会自动探测 `pg_search` 与向量配置是否存在，无需手动开关或重建业务表。

---

## 4. 备份与恢复

### 4.1 备份包结构（`syno-backup/v1`）

运行 `pnpm backup` 会在 `SYNO_BACKUPS_DIR`（默认 `.data/backups/`）原子生成一个 `.tar.gz` 归档，内部包含：

- `manifest.json`：格式版本、时间戳、PostgreSQL 版本、当前 Schema 版本与已应用迁移列表、核心表行数、各工作空间审计链最新哈希头，以及归档内全部文件的 SHA-256 校验和。
- `database.dump`：通过 `pg_dump --format=custom --compress=6 --no-owner --no-privileges` 导出的事务一致性快照（脚本优先调用本机 `pg_dump`，如未安装则自动查找运行中的 Postgres Docker 容器执行）。
- `files.tar`：`SYNO_FILES_DIR` 下的全部上传附件字节。

### 4.2 常用备份与恢复命令

```bash
# 立即全量备份，并自动清理仅保留最近 14 份
pnpm backup --retain 14

# 带自定义标签备份（例如重大操作前）
pnpm backup --label before-migration

# 只读校验归档完整性和 SHA-256（不修改任何数据）
pnpm restore .data/backups/syno-backup-2026-12-14T09-00-00Z.tar.gz --verify-only

# 正式恢复：自动校验 SHA-256 → 恢复数据库与附件 → 执行增量迁移 → 核对行数与审计哈希链
pnpm restore .data/backups/syno-backup-2026-12-14T09-00-00Z.tar.gz --yes
```

建议通过系统 `cron` 在每日低峰执行一次 `pnpm backup --retain 14`，并将 `.data/backups/` 同步到异地对象存储（如 S3、Cloudflare R2 或 Backblaze B2）。如果是在 Docker 生产栈内操作，可通过 `docker compose -f docker-compose.prod.yml run --rm --no-deps --entrypoint pnpm migrate backup --retain 14` 在容器卷内生成备份。

---

## 5. 一键升级与回滚

```bash
# 本机 / 宿主机部署：迁移兼容性检查 → 自动备份 → 事务迁移 → 类型检查与构建 → 审计链校验
pnpm syno:upgrade

# Docker 生产栈拉取并一键重建升级
pnpm syno:upgrade --pull --docker

# 仅执行只读预检，不做任何写入或停机操作
pnpm syno:upgrade --dry-run
```

如果升级过程中任意一步失败，脚本会自动中止并打印对应升级前备份的恢复命令，直接运行即可回滚：

```bash
pnpm restore "<升级前自动生成的备份文件路径>" --yes
```

---

## 6. 数据库迁移向后兼容契约

为了保证旧版本备份可以安全恢复到新版本应用，同时在滚动重启期间让旧版应用进程与新 Schema 短暂共存，所有写在 `packages/db/migrations/` 下的 SQL 迁移强制遵循 Expand-and-Contract 四条规则：

1. **只增不破**：单次发布只允许新增表、新增索引、新增可空列或带 `DEFAULT` 的非空列。禁止在一次升级里直接 `DROP TABLE`、`DROP COLUMN`、`TRUNCATE TABLE` 或重命名表和列（除非经历至少一个过渡版本并显式标注 `-- syno-migration: allow-destructive`）。
2. **不可变 SHA-256 校验和**：每次迁移落库都会在 `schema_migrations` 记录文件校验和。已合入的 `NNNN_*.sql` 文件严禁事后修改（包括注释），否则迁移检查会立即报错中止，防止环境隐式分叉。
3. **咨询锁与事务隔离**：迁移器启动前先申请 PostgreSQL 会话级咨询锁（`pg_advisory_lock`），防止多副本并发迁移；每个 `.sql` 文件包裹在独立事务中，失败即自动回滚。
4. **静态门禁与状态巡检**：随时运行 `pnpm migrate:lint` 检查迁移文件规范，运行 `pnpm migrate:status` 查看已应用版本、待迁移清单和校验和一致性。
