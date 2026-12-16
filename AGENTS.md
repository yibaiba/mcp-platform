# MCP Platform — 项目维护说明

仓库根目录即项目根目录。应用代码、共享包、Pi 集成和 Go 设备连接器均在本仓库内。

- 使用 pnpm 10.12.4，在根目录安装依赖和运行脚本，保留冻结锁文件安装能力。
- `apps/` 包含前后端，`packages/` 包含共享模块与数据库，`integrations/pi/` 包含 Pi 集成，`connector/` 包含 Go 设备连接器。
- 环境配置使用根目录 `.env`，迁移位于 `packages/db/`，运行数据使用配置的数据目录。凭证明文不得进入源码、日志或导出配置。
- Docker Compose 和 Dockerfile 的构建上下文是仓库根目录。项目必须能够独立安装、构建和运行。
- 修改与提交仅包含当前任务涉及的文件，保留已有的其他工作区改动。不要手工编辑生成产物。
- 权限判断使用统一服务；身份、运行会话和任务分别关联。工具失败、断线和重启不得通过隐式重放掩盖真实结果。
- 升级前备份数据库、持久目录和加密密钥。回退使用升级前备份，不能假设旧程序可读取新授权数据。

验证命令见 [测试说明](docs/testing.md)。每个后端测试进程必须保持 60 秒硬超时。测试结论须注明实际环境；协议夹具、交叉编译和无模型桥接不能替代真实设备、供应商授权或模型任务验证。

<!-- lattice:start -->
## Lattice Harness

This repository uses **Lattice** (progressive CLI + real-time Hooks + 3 Skills; zero always-on MCP overhead).
- Ground before editing: `lt map [query]` / `lt slice <file#symbol>` / `lt blast <file#symbol>`.
- Task sizing: tiny 1–2 file fixes stay L0; for new features, refactors, or 3+ file changes, load `lattice-spec` to create/claim an L1 task before coding.
- Autopilot & work queue: `lt next` / `lt task ready` / `lt status`.
- Follow micro-steps, never leave stubs/TODOs/skipped or fake tests, and pass `lt gate <id>` before submitting.
- On repeated identical errors, stop blind edits: run `lt mem search <query>` / `lt diff` / `lt rollback`.
- Load skills on demand: `lattice-spec` (draft & validate specs/DAGs), `lattice-dev` (implement, wave, gate), `lattice-audit` (independent review & verify).
<!-- lattice:end -->
