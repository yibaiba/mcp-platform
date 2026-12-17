<div align="center">

# MCP Platform

**自托管 MCP 网关、跨设备反向连接器与零 Electron 原生桌面中枢**

把 100+ MCP 工具的上下文 Token 压缩最高 90%+ · 一条 WSS 隧道跨电脑调用本地 stdio MCP 与 Skills · 统一管理 15 种 AI 客户端（含 Dify/FastGPT/n8n Legacy SSE 与一键写入本机 IDE）

[English](README.md) | **简体中文**

</div>

---

## 为什么选择 MCP Platform？

当你在 Cursor、Claude Code、Codex、VS Code 以及多台电脑之间管理几十上百个 MCP 服务时，手写 `mcp.json` 会很快遇到三个痛点：**上下文爆炸**（还没发消息，工具定义就吃掉 3 万+ Token）、**设备割裂**（云端或笔记本里的 Agent 调不到办公室台式机或 GPU 服务器上的本地工具）、**凭据散落与工具静默篡改（Rug-Pull）风险**。

MCP Platform 将**单容器自托管控制面**与**纯 Go 原生桌面连接器（`CGO_ENABLED=0`，无 Electron / 无 WebView）**合二为一：

- **实时全景拓扑与 Token 省钱大盘**：概览页内置交互式「Agent → Gateway → 上游 MCP / 跨设备」实时拓扑画布，支持动态脉冲流量连线、点击节点高亮权限边界与真实 `o200k_base` 省 Token / 省钱基准对比，同时展示 24h P95 延迟与防 Rug-Pull 锁定状态。
- **上下文省 Token 引擎（智能发现 + Code Mode）**：任意 Agent Profile 支持在 `direct`、`search`（免 Embedding 零配置本地 `lexical` 词法检索，或 pgvector `exact` / `hnsw` 语义检索）与 **`code` 代码编排模式**（Worker 线程 + QuickJS WebAssembly 隔离沙箱单次编排多个 MCP 工具，把 100+ 工具上下文压缩最高 90%+）间自由切换；内置结构化长结果节选（完整原文受控保存为产物）。
- **跨设备本地执行与内置 SFTP**：macOS / Windows / Linux 设备通过主动外连的 HMAC-SHA256 认证 WSS 隧道接入平台（无需暴露内网入站端口），也支持直连远端 Linux 的 **SSH Stdio** 与平台**内置 SFTP 文件传输 MCP**（零外部安装）。本地 stdio MCP、MCPB 扩展包与版本化 **Skills over MCP** 均可安全跨机运行；服务端默认关闭宿主机 stdio（`PLATFORM_STDIO_ENABLED=false`），开启后仅管理员可用并支持 Linux `bubblewrap` 沙箱隔离。
- **原生桌面连接器 & 一键写入本机 IDE 配置**：纯 Go 零 Electron 桌面端，无需部署服务端即可离线扫描、开关与管理本机各编辑器的 MCP 和 Skills；配对接入后，可在 Agent 接入页**一键原子写入 Cursor / Claude Code / Codex / Pi 本机配置文件**（自动备份、保留 JSONC/TOML 注释、同名冲突确认）。提供 6 架构原生安装包（`.dmg` / `.pkg` / `.exe` / `.deb` / `.rpm`）。
- **Skills Studio、多源市场与安全升级闭环**：
  - **Skills 全生命周期管理**：内置 `SKILL.md` 在线预览与可视化编辑器、智能 GitHub URL/仓库导入、精选 Skills 市场批量安装、单步授权给 Agent，以及带文件级 Diff 对比的升级、Agent 批量迁移与一键回滚。
  - **多源 MCP 市场、批量 `mcp.json` 导入/导出与在线 Playground**：统一整合精选预设、官方 **MCP Registry**、实时 **GitHub 插件市场**（默认接入 `cursor/plugins`，支持添加任意自定义 GitHub 仓库或 Registry 源）与 `cursor://` 导入；支持批量导入 `mcp.json` / VS Code `servers` / Windsurf `serverUrl` 与脱敏 `mcp.json` 导出、内置**在线工具/Prompt/Resource 调试台**（Schema 表单、一键填入示例、智能结果视图、耗时与 DLP 标记、历史重放）、MCP 包更新检查与 npm / PyPI / GitHub 国内镜像一键加速。
- **AI 工具安全防火墙（审批 + DLP + 配额熔断 + 实时告警）**：
  - **高危工具执行前人工审批防火墙**：命中破坏性/未声明安全等级或自定义通配符（如 `*delete*`、`sftp_write*`）的工具调用会在触达上游前自动暂停，支持概览页横幅与「工具 → 安全防火墙」一键放行/拦截（超时自动拒绝，绝不隐式重放）。
  - **返回值敏感信息 DLP 自动脱敏**：在工具结果进入大模型上下文或落盘为产物前，自动检测并打码（或阻断）AWS 密钥、各类 API Token、PEM 私钥、JWT、数据库连接串、中国大陆身份证/手机号、Luhn 校验银行卡号及自定义正则；内置实时脱敏演练场。
  - **Agent / 工具级配额限流与自动熔断器**：支持按单个 Agent 或工具通配符设置滑动 60 秒 RPM 与每日（UTC）调用配额（超限返回 `429`）；单工具连续报错达到阈值自动进入熔断冷却（快速返回 `503` 防止循环打爆上游，冷却到期单次半开探测自愈，支持控制台一键复位）。
  - **多渠道实时告警**：内置飞书交互卡片（含官方签名校验）、钉钉 Markdown（含官方加签）、Slack Block Kit 与通用 Webhook，覆盖高危审批、DLP 命中、Rug-Pull 漂移、配额超限与自动熔断事件，凭据均使用 AES-GCM 加密存储。
  - 按工具、Prompt、Resource、Skill 版本和文件产物精细授权；团队共享连接（共享/独立凭据）；**防 Rug-Pull 工具定义锁定**与字段级 Diff 复核。
- **全协议生态兼容 & 开箱即用可观测性**：
  - 支持 **MCP Streamable HTTP（`2026-07-28`）与 Legacy HTTP+SSE（`/mcp/:profileId/sse` + `/messages`）双栈网关**，无缝对接 **Dify / FastGPT / n8n / 旧版客户端**；完整支持 Form/URL Elicitation、沙箱隔离 **MCP Apps (`AppBridge`)**、**OpenAPI 3.0/3.1 导入**、**MCP → OpenAPI 3.1 / REST** 反向发布，以及 **15 种客户端配置导出预设**。
  - `/metrics` 端点暴露调用吞吐、P95 延迟、`o200k_base` 省 Token、安全审批/DLP/熔断与防 Rug-Pull 全套指标，仓库内置即拷即用的 **Grafana 大盘与 Prometheus 告警模板**（见 [deploy/monitoring](deploy/monitoring/README.md)）。

---

## 与同类方案对比

| 能力 | 手写 `mcp.json` | MCPHub | MCPX (Lunar / kwonye) | MetaMCP | **MCP Platform** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| 30 秒零配置 `docker compose` 自托管 | — | 支持 | 支持 | 支持 | **支持（PG + 自动密钥 + 自动迁移）** |
| 实时全景拓扑 + 真实 `o200k_base` 省 Token 大盘 | 无 | 无 | 仅拓扑 | 无 | **全支持（拓扑 + Token/费用基准）** |
| 智能发现（`lexical` / `pgvector`）+ **Code Mode** 沙箱 | 无 | 仅向量 | 无 | 无 | **全支持（`direct` / `search` / `code`）** |
| 跨电脑本地 stdio（WSS 隧道）+ SSH Stdio + 内置 SFTP | 不支持 | 不支持 | 不支持 | 不支持 | **全支持（Go CLI + 桌面端 + SFTP）** |
| 零 Electron 原生跨平台桌面端 | 无 | 无 | 无 | 无 | **有（纯 Go `CGO_ENABLED=0`）** |
| 版本化 Skills（在线编辑/市场/Diff 升级回滚）+ 文件产物库 | 无 | 无 | 无 | 无 | **全支持（Skills Studio）** |
| 防 Rug-Pull + **审批防火墙** + **DLP 脱敏** + **配额/自动熔断** + 飞书/钉钉/Slack | 无 | 无 | 部分 ACL | 无 | **全支持（AI 安全防火墙）** |
| 多源市场（Registry + `cursor/plugins`）+ MCP 安全升级 + **国内镜像加速** | 无 | 精选 | 无 | 无 | **全支持** |
| Streamable HTTP + **Legacy `/sse`（Dify/FastGPT/n8n）** + **一键写本机 IDE** | 手动 | 支持 SSE | 部分 | 支持 SSE | **双栈 + 一键写入配置** |
| MCP Apps (`AppBridge`)、Elicitation 与 MCP ↔ OpenAPI 3.1 | 部分 | 部分 | 无 | 无 | **全支持** |
| Prometheus `/metrics` + 开箱即用 Grafana 大盘 & 告警规则 | 无 | 基础 | 商业版 | 无 | **全支持（开源自托管）** |

---

## 快速开始

### 1. Docker Compose 一条命令部署（约 30 秒，零配置）

无需准备 `.env`、数据库密码或应用密钥：首次启动自动生成并持久化到数据卷（权限 `0600`），同时自动执行数据库迁移。

**方式 A — 直接拉取预构建镜像（最快）：**

```sh
docker compose -f docker-compose.yml up -d
```

**方式 B — 源码本地零配置体验（本地构建；空库首个账号自动成为管理员，后续注册默认 `ALLOW_REGISTRATION=false`，按需开启）：**

```sh
docker compose -f docker-compose.quickstart.yml up -d --build
```

**局域网 / 云服务器远程访问（复制即跑）：**

Compose 默认仅绑定 `127.0.0.1:4300`；如需其他机器直接访问，指定 `BIND_HOST` 与 `PUBLIC_URL`（或写入同目录 `.env`）：

```sh
BIND_HOST=0.0.0.0 PUBLIC_URL=http://<你的服务器IP>:4300 \
  docker compose -f docker-compose.quickstart.yml up -d --build
```

打开 `http://localhost:4300`（或你的 `PUBLIC_URL`），空库首次注册的账号自动成为管理员（不预设共享默认密码）。

<details>
<summary>生产 HTTPS 反向代理（Nginx 最小配置）与升级/备份命令</summary>

若使用 Nginx / Caddy 终止 HTTPS，Compose 保持默认 `BIND_HOST=127.0.0.1`，并在 `.env` 中设置 `PUBLIC_URL=https://mcp.example.com` 与 `TRUSTED_PROXIES=loopback`（或反代精确 IP/CIDR）：

```nginx
server {
    listen 443 ssl http2;
    server_name mcp.example.com;

    # ssl_certificate / ssl_certificate_key ...

    location / {
        proxy_pass http://127.0.0.1:4300;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        # 关闭缓冲，确保 MCP Streamable HTTP 与 Legacy SSE 实时流式推送
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

常用运维命令：

```sh
# 升级前备份数据库与密钥/持久目录（详见 docs/deployment.md）
pnpm backup

# 拉取最新代码并重建启动（Docker 源码部署）
git pull && docker compose -f docker-compose.quickstart.yml up -d --build
```

</details>

> **安全与运维提示**
> - 升级前请同时备份 PostgreSQL 数据库、持久目录（含 `DATA_DIR/secrets/`）与加密密钥；不要假设旧版本程序可读取新授权数据。
> - Compose 默认仅监听本机回环（`BIND_HOST=127.0.0.1`）且 `TRUSTED_PROXIES=none`。需要局域网或远程访问时，请设置 `BIND_HOST=0.0.0.0`（或经 Nginx/Caddy 反向代理并将 `TRUSTED_PROXIES` 设为精确代理网段），同时将 `PUBLIC_URL` 设为目标机器可访问的地址（设备认证签名绑定 `PUBLIC_URL`）。
> - 在平台服务器上执行本地 stdio 默认关闭；设置 `PLATFORM_STDIO_ENABLED=true` 后仅管理员可用，Linux 宿主机可配合 `STDIO_SANDBOX=bwrap` 启用沙箱（详情见 [部署说明](docs/deployment.md)）。

### 2. 源码本地开发

要求 **Node.js 22.19+**、**pnpm 10.12.4**、**PostgreSQL 17**（含 `pgvector`）；构建设备连接器需要 **Go 1.27.3+**。

```sh
git clone https://github.com/yibaiba/mcp-platform.git
cd mcp-platform
corepack pnpm@10.12.4 install --frozen-lockfile
cp .env.example .env
# 在 .env 中填写 DATABASE_URL

pnpm connector:build   # 可选：构建 6 架构设备连接器
pnpm dev               # 管理界面 http://localhost:4301 | API/MCP/Apps http://localhost:4300
```

源码生产启动（Linux / macOS）：

```sh
pnpm build
NODE_ENV=production node --import tsx apps/server/dist/index.mjs
```

Windows PowerShell：

```powershell
pnpm build
$env:NODE_ENV="production"; node --import tsx apps\server\dist\index.mjs
```

### 3. 安装原生桌面连接器

前往 **GitHub Releases** 下载对应平台安装包（macOS 通用 `.dmg` / `.pkg`、Windows `windows-setup.exe`、Linux `.deb` / `.rpm`），或本地构建：

```sh
pnpm connector:desktop:build
```

首次打开即可**完全离线**扫描和管理本机 MCP/Skills；在平台“设备”页生成配对码后即可安全接入。CLI 用户也可以通过 `connector manage` 启动独立本机管理页。

---

## 验证命令

```sh
pnpm check-types
pnpm lint
pnpm build
pnpm test                   # 使用真实 PostgreSQL；每个后端测试进程 60 秒硬超时
(cd connector && go test -timeout 60s ./... && go vet ./...)
pnpm connector:build        # macOS / Linux / Windows × amd64 / arm64
pnpm test:pi                # 真实 Pi SDK 桥接（不调用模型，60 秒硬超时）
```

详见 [测试说明](docs/testing.md)（协议夹具、交叉编译与无模型桥接不能替代真实设备、真实 OAuth 供应商或真实模型任务验收）。

---

## 详细文档

- [首次接入与使用指南](docs/getting-started.md) — 部署、添加连接、Agent 授权与客户端配置
- [部署与备份恢复](docs/deployment.md) — 自动密钥、自动迁移、请求限流、`bwrap` 沙箱与镜像部署
- [原生桌面连接器](docs/connector-desktop.md) — 纯 Go 桌面应用、七种安装包与离线管理
- [设备连接器与三平台自启动](docs/connector.md) — 配对、WSS HMAC-SHA256 通道与服务安装
- [服务市场、智能发现与 REST](docs/market-discovery-rest.md) — 官方 Registry、`lexical`/`exact`/`hnsw` 发现、Token 估算、长结果节选与 MCP → OpenAPI/REST
- [Agent 工作空间、权限与交接](docs/workspaces.md) — 逐连接设备/身份路由、临时权限审批与任务交接
- [身份、生命周期、OpenAPI、交互与 Apps](docs/capabilities.md) — 多身份会话隔离、进程管理、OpenAPI 导入、Elicitation 与 MCP Apps
- [客户端配置格式](docs/client-configurations.md) — 15 种 MCP 客户端配置与 Legacy SSE 说明
- [Prometheus & Grafana 监控模板](deploy/monitoring/README.md) — 开箱即用的 Grafana 大盘 JSON 与 6 条生产告警规则
- [内置服务预设](docs/builtin-connectors.md) — Cloudflare / GitHub / Notion / Linear 等官方远程预设
- [SSH 反向转发接入](docs/ssh-access.md) 与 [独立本机管理页](docs/local-management.md)
- [连接稳定性](docs/connection-reliability.md)、[用户与可观测性](docs/users-and-observability.md)、[发布核验清单](docs/release-checklist.md) 与 [术语表](docs/glossary.md)
