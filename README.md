<div align="center">

# MCP Platform

**Self-hosted MCP Gateway, Cross-Device Tunnel & Zero-Electron Native Desktop Hub**

Cut MCP tool context tokens by up to 90%+ · Invoke local stdio MCPs & Skills across your machines over WSS · Manage 15 AI clients (including Legacy `/sse` for Dify/FastGPT/n8n & 1-click local IDE config push)

**English** | [简体中文](README_CN.md)

</div>

---

## Why MCP Platform?

When you connect dozens of MCP servers across Cursor, Claude Code, Codex, VS Code, and multiple machines, raw `mcp.json` files quickly hit three walls: **context bloat** (100+ tools consuming 30k+ tokens before a single user prompt), **device silos** (cloud or laptop agents cannot reach local stdio tools on your workstation or GPU box), and **credential & rug-pull risk**.

MCP Platform combines a **single-container self-hosted control plane** with a **pure Go native desktop connector (`CGO_ENABLED=0`, zero Electron / zero WebView)**:

- **Live Topology & Token Savings Dashboard**: Real-time interactive Agent → Gateway → Upstream/Device topology map on the Overview page with animated traffic flows, click-to-highlight permission boundaries, exact `o200k_base` Token Savings & 24h cost-savings telemetry, and P95 latency / Rug-Pull guard status.
- **Context Token Compression (Search + Code Mode)**: Switch any Agent Profile from `direct` to `search` discovery (zero-config local `lexical` BM25/token matching, or pgvector `exact` / `hnsw` embeddings) or **`code` mode** (isolated Worker Thread + QuickJS WebAssembly sandbox chaining multiple MCP tools in a single call to cut context tokens by up to 90%+), plus structured long-result excerpting (`resultPresentation`) that stores full originals safely as authorized artifacts.
- **Cross-Device Local Execution & Built-in SFTP**: Pair macOS, Windows, and Linux machines over outbound HMAC-SHA256 authenticated WSS (no inbound firewall ports needed), or connect remote Linux hosts directly via **SSH Stdio** and the **built-in SFTP MCP server** (zero external MCP install needed). Run local stdio MCP servers, MCPB bundles, and versioned **Skills over MCP** while keeping `PLATFORM_STDIO_ENABLED` off by default on the server (with optional Linux `bubblewrap` sandboxing).
- **Native Go Desktop Connector & 1-Click Local IDE Config Push**: Pure Go (`CGO_ENABLED=0`) desktop app works offline out of the box to scan and manage local MCP servers and Skills; once paired, push Agent gateway configs directly into **Cursor / Claude Code / Codex / Pi** in 1 click (atomic write, automatic backup, JSONC/TOML comment preservation, and conflict confirmation). Native `.dmg` / `.pkg` / `.exe` / `.deb` / `.rpm` installers for 6 targets (`darwin`/`linux`/`windows` × `amd64`/`arm64`).
- **Skills Studio, Multi-Source Marketplace & Safe Update Loops**:
  - **Full Skills lifecycle**: Built-in online `SKILL.md` preview/editor, smart GitHub URL/repo import, Skills Marketplace batch import, direct Skill-to-Agent grants, and diff-backed version upgrades with Agent migration & 1-click rollback.
  - **Unified MCP Market, Batch `mcp.json` Import/Export & Online Playground**: Browse curated presets, the official **MCP Registry**, and live **GitHub Plugin Marketplaces** (`cursor/plugins` + custom repos/registries) with `cursor://` deeplink import, 1-click batch `mcp.json` / `servers` / `serverUrl` import & secret-redacted `mcp.json` export, an **Online Tool & Prompt/Resource Playground** (schema-driven form, sample generator, smart result renderer, latency & DLP telemetry, and run history), safe MCP package update checks, and 1-click npm / PyPI / GitHub mirror presets.
- **AI Tool Security Guardrails (Approval Firewall + DLP + Quotas/Circuit Breaker + Alerts)**:
  - **Pre-execution human approval firewall**: Pause destructive, undeclared, or wildcard-matched tool calls *before* they reach any upstream MCP server; approve or deny in 1 click from the Overview banner or `/tools?tab=guardrails` (with strict timeout & zero silent replay).
  - **Response DLP auto-redaction**: Automatically scan and mask (or block) AWS keys, API tokens, PEM private keys, JWTs, DB URIs, phone/ID numbers, Luhn-verified payment cards, and custom regexes in tool outputs before they reach the LLM or artifact vault.
  - **Per-Agent & Per-Tool Quotas + Automatic Circuit Breaker**: Enforce sliding 60s RPM and daily (UTC) call quotas per Agent or tool wildcard (`429 RATE_LIMIT_EXCEEDED`), and automatically trip per-tool circuit breakers on consecutive upstream failures (`503 CIRCUIT_OPEN`) with half-open auto-recovery and 1-click manual reset.
  - **Feishu / DingTalk / Slack / Custom Webhook alerts**: Signed real-time interactive cards (Feishu HMAC, DingTalk timestamp+sign, Slack Block Kit) covering approvals, DLP hits, Rug-Pull drift, quota limits, and circuit opens — stored encrypted with AES-GCM at rest.
  - Per-tool, Prompt, Resource, Skill-version, and Artifact authorization; team connection sharing with shared or per-member independent credentials; **Anti-Rug-Pull tool definition pinning** with field-level diff review.
- **Full MCP Ecosystem & Production Observability**:
  - Dual-stack **MCP Streamable HTTP (`2026-07-28`) + Legacy HTTP+SSE (`/mcp/:profileId/sse` + `/messages`)** gateway for seamless **Dify / FastGPT / n8n** compatibility; Form/URL Elicitation, sandboxed **MCP Apps (`AppBridge`)**, **OpenAPI 3.0/3.1 import**, **MCP → OpenAPI 3.1 / REST** export with idempotency, and **15 client config presets**.
  - Prometheus `/metrics` exporting throughput, P95 latency, `o200k_base` token savings, Guardrails approvals/DLP/circuits, and Rug-Pull status — paired with ready-to-import **Grafana Dashboard JSON & Prometheus Alerting Rules** in [deploy/monitoring](deploy/monitoring/README.md).

---

## Comparison

| Capability | Raw `mcp.json` | MCPHub | MCPX (Lunar / kwonye) | MetaMCP | **MCP Platform** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Self-hosted 30s zero-config `docker compose` | — | Yes | Yes | Yes | **Yes (PG + auto-secrets + auto-migrate)** |
| Live interactive Topology & real `o200k_base` Token Savings UI | No | No | Topology only | No | **Yes (Topology + Token/USD benchmark)** |
| Smart Discovery (`lexical` / `pgvector`) + **Code Mode** JS sandbox | No | Vector only | No | No | **Yes (`direct` / `search` / `code`)** |
| Cross-device local stdio via WSS tunnel + SSH Stdio + built-in SFTP | No | No | No | No | **Yes (Go CLI + Native Desktop + SFTP)** |
| Zero-Electron native desktop manager | No | No | No | No | **Yes (`CGO_ENABLED=0` Go)** |
| Versioned Skills Studio (Editor/Market/Diff Rollback) + Artifact Vault | No | No | No | No | **Yes (Full Skills Studio)** |
| Anti-Rug-Pull + **Approval Firewall** + **DLP** + **Quotas/Circuit Breaker** + Webhooks | No | No | Partial ACL | No | **Yes (Full Guardrails)** |
| Multi-source Market (Registry + `cursor/plugins`) + Safe Updates + **Mirror Presets** | No | Curated | No | No | **Yes** |
| Streamable HTTP + **Legacy `/sse` (Dify/FastGPT/n8n)** + **1-Click IDE Config Push** | Manual | SSE | Partial | SSE | **Dual-stack + 1-Click Push** |
| MCP Apps (`AppBridge`), Elicitation & MCP ↔ OpenAPI 3.1 | Partial | Partial | No | No | **Yes** |
| Prometheus `/metrics` + Ready-to-Import Grafana Dashboard & Alerts | No | Basic | Enterprise | No | **Yes (Open-source)** |

---

## Quick Start

### 1. Run the Platform Server (Docker Compose — 30 seconds, Zero Config)

No `.env`, database password, or encryption keys required: on first boot, missing secrets are generated with `0600` permissions in persistent volumes and PostgreSQL migrations run automatically.

**Option A — Prebuilt image (fastest):**

```sh
docker compose -f docker-compose.yml up -d
```

**Option B — Local source zero-config quickstart (builds locally; first account becomes admin, subsequent sign-ups default to `ALLOW_REGISTRATION=false`):**

```sh
docker compose -f docker-compose.quickstart.yml up -d --build
```

**LAN / Remote Server Access (copy & run):**

Compose binds `127.0.0.1:4300` by default. To expose directly on a LAN or server IP, set `BIND_HOST` and `PUBLIC_URL` (inline or in `.env`):

```sh
BIND_HOST=0.0.0.0 PUBLIC_URL=http://<YOUR_SERVER_IP>:4300 \
  docker compose -f docker-compose.quickstart.yml up -d --build
```

Open `http://localhost:4300` (or your `PUBLIC_URL`) — the first registered account automatically becomes the admin (no default shared password is ever created).

<details>
<summary>Production HTTPS Reverse Proxy (Minimal Nginx) & Backup / Upgrade Commands</summary>

When fronting with Nginx/Caddy, keep Compose bound to `127.0.0.1` and set `PUBLIC_URL=https://mcp.example.com` and `TRUSTED_PROXIES=loopback` (or your exact proxy IP/CIDR) in `.env`:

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
        # Disable buffering for MCP Streamable HTTP & Legacy SSE streams
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

Common operational commands:

```sh
# Back up database + DATA_DIR/secrets before upgrading (see docs/deployment.md)
pnpm backup

# Pull latest source and rebuild (Docker source deployment)
git pull && docker compose -f docker-compose.quickstart.yml up -d --build
```

</details>

> **Important Security Notes**
> - Back up your PostgreSQL database, persistent `DATA_DIR` (including `DATA_DIR/secrets/`), and encryption keys together before upgrading.
> - Compose files bind `127.0.0.1:4300` by default (`BIND_HOST=127.0.0.1`) and default `TRUSTED_PROXIES=none`. For LAN/remote access, set `BIND_HOST=0.0.0.0` (or front with Nginx/Caddy and set `TRUSTED_PROXIES` to your proxy IP/CIDR) and set `PUBLIC_URL` to the actual reachable origin.

### 2. Run Locally from Source

Requires **Node.js 22.19+**, **pnpm 10.12.4**, **PostgreSQL 17** (with `pgvector`), and **Go 1.27.3+** (for building connectors).

```sh
git clone https://github.com/yibaiba/mcp-platform.git
cd mcp-platform
corepack pnpm@10.12.4 install --frozen-lockfile
cp .env.example .env
# Edit .env and set DATABASE_URL

pnpm connector:build   # Optional: build 6-target device connectors
pnpm dev               # Web UI: http://localhost:4301 | API/MCP/Apps: http://localhost:4300
```

Production start from source (Linux / macOS):

```sh
pnpm build
NODE_ENV=production node --import tsx apps/server/dist/index.mjs
```

Windows PowerShell:

```powershell
pnpm build
$env:NODE_ENV="production"; node --import tsx apps\server\dist\index.mjs
```

### 3. Install the Native Desktop Connector

Download the installer for your OS from **GitHub Releases** (`.dmg` / `.pkg` for macOS Universal, `windows-setup.exe` for Windows x64/ARM64, `.deb` / `.rpm` for Linux x64/ARM64), or build locally:

```sh
pnpm connector:desktop:build
```

Use it **completely offline** to manage local MCP servers & Skills, or paste a pairing code from the platform **Devices** page to bridge local tools into any Agent Profile. You can also run `connector manage` from the CLI for a standalone local management UI.

---

## Verification

```sh
pnpm check-types
pnpm lint
pnpm build
pnpm test                   # Real PostgreSQL; 60s hard timeout per test process
(cd connector && go test -timeout 60s ./... && go vet ./...)
pnpm connector:build        # macOS / Linux / Windows × amd64 / arm64
pnpm test:pi                # Real Pi SDK bridge (no LLM calls, 60s hard timeout)
```

See [docs/testing.md](docs/testing.md) for test boundaries (protocol fixtures, cross-compilation, and model-free bridges do not replace real-device, live OAuth provider, or live model verification).

---

## Documentation

- [Getting Started](docs/getting-started.md) — First deployment, connections, Agent permissions, and client setup
- [Deployment & Backup](docs/deployment.md) — Secrets, auto-migration, rate limits, `bwrap` stdio sandbox, Docker & upgrades
- [Native Desktop Connector](docs/connector-desktop.md) — Pure Go desktop app, installers, and offline management
- [Device Connector & Auto-Start](docs/connector.md) — Pairing, HMAC-SHA256 WSS channel, and service installation
- [Marketplace, Smart Discovery & REST](docs/market-discovery-rest.md) — Official MCP Registry, `lexical`/`exact`/`hnsw` search, token footprint, result excerpting, and MCP → OpenAPI/REST
- [Agent Workspaces, Permissions & Handoffs](docs/workspaces.md) — Per-connection identity/device routing and temporary approval workflows
- [Capabilities Overview](docs/capabilities.md) — Identity binding, process lifecycle, OpenAPI import, Elicitation, and MCP Apps
- [Client Configurations](docs/client-configurations.md) — Supported formats across 15 MCP clients & Legacy SSE
- [Prometheus & Grafana Templates](deploy/monitoring/README.md) — Ready-to-import Grafana dashboard JSON & 6 production alerting rules
- [Users & Observability](docs/users-and-observability.md) — Roles, system logs, and diagnostics
- [Release Checklist](docs/release-checklist.md) — Pre-tag gates, GHCR images, desktop installers, and Homebrew/Winget templates
- [Glossary](docs/glossary.md) — UI terminology and API field mapping
