# 数据库迁移开发与自动升级规范

本目录保存由 Drizzle Kit 生成或按统一规则手工维护的版本化 PostgreSQL 迁移文件（登记于 `meta/_journal.json`）。平台在每次启动（`AUTO_MIGRATE` 默认开启）、Docker Compose `migrate` 服务、手动 `pnpm db:migrate` 以及源码在线自更新（`SelfUpdateService` 的 `migrate` 阶段）中均通过同一套迁移器 [`packages/db/src/migrations.ts`](../src/migrations.ts) 自动完成表与字段演进。

## 1. 核心原则（Expand-and-Contract / 向前演进）

为了保证平台在线自动更新及短时灰度/双实例平滑过渡时不中断业务，新增或修改字段请遵循以下规则：

1. **向前只增、先扩后缩**：
   - 新增字段必须先设为 `NULL` 可空或提供安全的 `DEFAULT` 值，避免锁表重写或让尚未重启的旧进程写入报错。
   - 不要在同一个版本里直接删除或重命名仍在被旧代码读写的列；如需废弃，先在代码停止读取一个稳定版后，再在下个版本清理。
2. **语句尽量幂等**：
   - 建表/建索引优先使用 `CREATE TABLE IF NOT EXISTS`、`ADD COLUMN IF NOT EXISTS`、`CREATE INDEX IF NOT EXISTS`。
3. **历史迁移文件不可变**：
   - 已合入 `main` 并发布过的 `.sql` 文件禁止事后修改。`drizzle.__drizzle_migrations` 会记录每个迁移文件的 SHA-256 哈希；`/api/v1/version` 与顶部版本徽章会自动审计并提示历史校验和漂移。
   - 需要调整结构时，始终新增更高编号的新迁移文件。

## 2. 非事务并发索引迁移（`*_notx.sql`）

PostgreSQL 要求 `CREATE INDEX CONCURRENTLY` 与 `DROP INDEX CONCURRENTLY` 不能在事务块内执行（否则报错 `SQLSTATE 25001`）。

- 如需在大表上无锁建/删并发索引，将迁移标签命名为以 `_notx` 结尾（例如 `0029_hot_idx_notx`，对应文件 `0029_hot_idx_notx.sql` 并登记到 `meta/_journal.json`）。
- 迁移器遇到 `*_notx` 文件时，会先提交前序常规事务迁移，再在事务外逐条执行该文件内的语句，完成后立即写入 `drizzle.__drizzle_migrations`。
- **硬性约束**：
  - `*_notx.sql` 内禁止包含 `BEGIN` / `COMMIT` / `ROLLBACK` / `START TRANSACTION` 等显式事务语句（读取阶段会直接拒绝）。
  - 若单个 `*_notx.sql` 包含多条语句，必须使用 `--> statement-breakpoint` 分隔，确保每条语句单独发送执行。
  - 并发索引语句必须使用 `IF NOT EXISTS` / `IF EXISTS`；若中途失败，PostgreSQL 不会自动回滚，可能残留 `INVALID` 索引，清理后重跑 `pnpm db:migrate` 即可。

## 3. 回退与 Schema 领先检测（`schemaAhead`）

- 平台数据库迁移采用**仅向前（forward-only）**策略，不执行自动 `down` 删表/删列操作，避免误删生产数据。
- 若管理员回退代码到更早的 Release 但未同步恢复数据库备份，`getMigrationStatus()` 与启动日志会检测到 `schemaAhead: true`（数据库已应用的迁移时间戳晚于当前代码已知最新迁移），并在顶部 `VersionBadge` 及「关于与更新」页面醒目提示。
- 跨数据结构变更回退版本时，请使用在线自更新自动生成的 `pre-update-*` 备份目录（包含 `database.dump`、`platform.env` 与 `secrets`）执行恢复：

```sh
pg_restore --clean --if-exists --dbname "$DATABASE_URL" "<backupPath>/database.dump"
```

## 4. 常用命令

```sh
# 修改 packages/db/src/schema/* 后生成迁移文件
pnpm --filter @platform/db exec drizzle-kit generate --name <migration_name>

# 手动执行待应用迁移（幂等，与启动自动迁移共用同一把 PostgreSQL advisory lock）
pnpm db:migrate
```
