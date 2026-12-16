<div align="center">

# MCP Platform

**Self-hosted MCP Gateway, Cross-Device Tunnel & Zero-Electron Native Desktop Hub**

Cut MCP tool context tokens by up to 90%+ · Invoke local stdio MCPs & Skills across your machines over WSS · Manage 14 AI clients from one control plane

**English** | [简体中文](README_CN.md)

</div>

---

## Why MCP Platform?

When you connect dozens of MCP servers across Cursor, Claude Code, Codex, VS Code, and multiple machines, raw `mcp.json` files quickly hit three walls: **context bloat** (100+ tools consuming 30k+ tokens before a single user prompt), **device silos** (cloud or laptop agents cannot reach local stdio tools on your workstation or GPU box), and **credential & rug-pull risk**.

MCP Platform combines a **single-container self-hosted control plane** with a **pure Go native desktop connector (`CGO_ENABLED=0`, zero Electron / zero WebView)**:

- **Context Token Compression**: Switch any Agent Profile from `direct` to `search` discovery (zero-config local `lexical` BM25/token matching, or pgvector `exact` / `hnsw` embeddings) + `o200k_base` Token Footprint estimation + structured long-result excerpting (`resultPresentation`) that stores full originals safely as authorized artifacts.
- **Cross-Device Local Execution**: Pair macOS, Windows, and Linux machines over outbound HMAC-SHA256 authenticated WSS (no inbound firewall ports needed). Run local stdio MCP servers, MCPB bundles, and versioned Skills on your own device while keeping `PLATFORM_STDIO_ENABLED` off by default on the server (with optional Linux `bubblewrap` sandboxing).
- **Native Go Desktop Connector**: Works offline out of the box to scan and manage local MCP servers, Skills, and config sources across editors; pair with your server anytime for remote routing and team sync. Native `.dmg` / `.pkg` / `.exe` / `.deb` / `.rpm` installers for 6 targets (`darwin`/`linux`/`windows` × `amd64`/`arm64`).
- **Security & Governance Built In**:
  - Per-tool, Prompt, Resource, Skill-version, and Artifact authorization; team connection sharing with shared or per-member independent credentials.
  - Tool safety classification (`readOnly` / `additive` / `destructive` / `undeclared`) + **Anti-Rug-Pull tool definition pinning** with field-level diff review.
  - User-approved temporary permissions (approval strictly decoupled from execution; never silently replays failed or disconnected tool calls).
- **Full MCP Protocol Stack**: Dual-stack MCP (`2026-07-28` + legacy), Form/URL Elicitation, sandboxed **MCP Apps (`AppBridge`)**, official **MCP Registry** marketplace with preview digest verification, **OpenAPI 3.0/3.1 import**, **MCP → OpenAPI 3.1 / REST** export with idempotency, and **14 client config presets**.

---

## Comparison

| Capability | Raw `mcp.json` | MetaMCP | Docker MCP Gateway | MCP Manager | **MCP Platform** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Self-hosted single `docker compose` | — | Yes | Local Docker | Commercial | **Yes (PG + auto-migrate)** |
| Cross-device local stdio via WSS tunnel | No | No | Local only | Server-focused | **Yes (Go CLI + Native Desktop)** |
| Zero-Electron native desktop manager | No | No | Docker Desktop | No | **Yes (`CGO_ENABLED=0` Go)** |
| Zero-config lexical + pgvector tool search & token footprint | No | No | No | Basic filtering | **Yes (`lexical` / `exact` / `hnsw`)** |
| Anti-Rug-Pull definition pinning & diff review | No | No | No | Yes | **Yes** |
| MCP Apps (`AppBridge`), Elicitation & MCP ↔ OpenAPI | Partial | No | No | Partial | **Yes** |
| Team sharing (shared & independent credentials) | No | Basic | No | Yes | **Yes** |
| 14 AI client config presets + OAuth PKCE | Manual | Partial | Partial | Yes | **Yes** |

---

## Quick Start

### 1. Run the Platform Server (Docker Compose — 30 seconds)

No manual database password or encryption keys required: on first boot, missing secrets are generated with `0600` permissions in the persistent data volume and database migrations run automatically.

```sh
docker compose -f docker-compose.yml up -d
```

Open `http://localhost:4300` — the first registered account automatically becomes the admin (no default shared password is ever created).

> **Important Security Notes**
> - Back up your PostgreSQL database, persistent `DATA_DIR` (including `DATA_DIR/secrets/`), and encryption keys together before upgrading.
> - If clients connect directly to port `4300` on a LAN **without** a reverse proxy, set `TRUSTED_PROXIES=none` so `X-Forwarded-For` cannot be spoofed to bypass IP rate limits.
> - Before pairing remote machines, set `PUBLIC_URL` to the HTTPS origin reachable by those devices.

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

Production start from source:

```sh
pnpm build
NODE_ENV=production pnpm start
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
- [Client Configurations](docs/client-configurations.md) — Supported formats across 14 MCP clients
- [Users & Observability](docs/users-and-observability.md) — Roles, system logs, and diagnostics
- [Release Checklist](docs/release-checklist.md) — Pre-tag gates, GHCR images, desktop installers, and Homebrew/Winget templates
- [Glossary](docs/glossary.md) — UI terminology and API field mapping
