# 同知 Syno — 备份、恢复与向后兼容升级策略

本文档定义同知（Syno）自托管实例（推荐最低配置：2C4G VPS）的备份/恢复闭环、一条命令升级流程，以及数据库迁移的向后兼容契约。

---

## 1. 备份与恢复

### 1.1 备份包结构（`syno-backup/v1`）

执行 `pnpm backup` 后会在 `.data/backups/`（可通过 `SYNO_BACKUPS_DIR` 或 `--out-dir` 覆盖）生成一个原子写入的 `.tar.gz` 归档，内部包含：

- `manifest.json`：格式版本、时间戳、PostgreSQL 版本、当前 Schema 版本与全部已应用迁移列表、核心表行数、各工作空间审计链最新哈希头，以及所有成员文件的 SHA-256 校验和。
- `database.dump`：`pg_dump --format=custom --compress=6 --no-owner --no-privileges` 产出的事务一致性逻辑快照（自动优先使用本机 `pg_dump`，若未安装则自动定位运行中的 Postgres Docker 容器执行）。
- `files.tar`：`SYNO_FILES_DIR`（默认 `.data/files`）下的全部内容寻址附件字节。

### 1.2 常用命令

```bash
# 立即全量备份（自动保留最近 14 份）
pnpm backup --retain 14

# 带自定义标签备份（例如重大操作前）
pnpm backup --label before-migration

# 演练校验归档完整性与 SHA-256（只读，不改动任何数据）
pnpm restore .data/backups/syno-backup-2026-11-19T09-00-00Z.tar.gz --verify-only

# 正式恢复（会自动：校验 SHA-256 → 恢复 DB 与附件 → 执行向后兼容增量迁移 → 核对行数与审计哈希链）
pnpm restore .data/backups/syno-backup-2026-11-19T09-00-00Z.tar.gz --yes
```

建议通过 cron 在每日低峰执行一次 `pnpm backup --retain 14`，并将 `.data/backups/` 同步到异地对象存储（如 S3 / R2 / Backblaze B2）。

---

## 2. 数据库迁移的向后兼容策略（Expand-and-Contract）

为了保证自托管实例可以安全执行「一条命令升级」，并且允许**将旧版本备份恢复到新版本应用**、或在滚动重启窗口期内 **N-1 旧二进制短暂与新 Schema 共存**，同知的所有 SQL 迁移强制遵循以下四条契约：

1. **只增不破（Expand-Only per Release）**：
   - 新增表、新增索引、新增可空列或带 `DEFAULT` 的非空列。
   - 禁止在单次升级迁移中执行 `DROP TABLE`、`DROP COLUMN`、`TRUNCATE TABLE` 或 `RENAME COLUMN/TABLE`（除非在经历至少一个过渡大版本后显式标注 `-- syno-migration: allow-destructive`）。
2. **不可变校验和（Immutable Checksums）**：
   - 每次迁移落库时在 `schema_migrations` 记录 `checksum`（SHA-256）、`execution_ms` 与 `app_version`。
   - 严禁事后修改已发布的 `NNNN_*.sql` 文件；升级器一旦发现历史迁移校验和漂移即刻中止，防止环境隐式分叉。
   - 早期未含 `checksum` 列的实例升级时，迁移器会自动以 `ADD COLUMN IF NOT EXISTS` 扩展表结构并回填历史校验和，做到零手工干预。
3. **咨询锁与事务隔离**：
   - `migrate()` 执行前获取 PostgreSQL 会话级咨询锁（`pg_advisory_lock`），防止多副本启动或人工误操作并发迁移。
   - 每个 `.sql` 文件独立包裹在 `BEGIN ... COMMIT` 事务中，失败自动回滚。
4. **自动化静态门禁**：
   - `pnpm migrate:lint` 扫描 `packages/db/migrations/*.sql`，校验编号单调递增、命名规范、无破坏性 DDL 及 `NOT NULL` 必带 `DEFAULT`。
   - `pnpm migrate:status` 只读汇报当前 Schema 版本、待应用迁移、校验和漂移及 N-1 兼容状态。

---

## 3. 2C4G VPS 部署与一条命令升级

### 3.1 首次部署

```bash
cp .env.example .env
# 编辑 .env：设置强密码 POSTGRES_PASSWORD / SYNO_OWNER_PASSWORD，以及 PUBLIC_BASE_URL
docker compose -f docker-compose.prod.yml up -d --build
```

生产容器中 `SYNO_SERVE_WEB=1`，单个 Node 进程（内存上限 `1024MB`）同时托管 REST API、Hocuspocus `/collab` 实时协作、MCP 端点、公开分享 SSR 与 SPA 静态资源；PostgreSQL 按 2C4G VPS 预配 `shared_buffers=256MB`、`max_connections=60`。

### 3.2 一条命令升级

```bash
# 本机 / 宿主机部署：静态兼容校验 → 自动备份 → 事务迁移 → 类型检查与前端构建 → 审计链校验
pnpm syno:upgrade

# Docker 生产栈一键拉取并升级
pnpm syno:upgrade --pull --docker

# 仅预检，不做任何写入
pnpm syno:upgrade --dry-run
```

若升级过程中任意步骤失败，脚本会自动中止并打印对应 pre-upgrade 备份的一键回滚命令：

```bash
pnpm restore "<pre-upgrade 备份路径>" --yes
```
