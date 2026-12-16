# Release Checklist (`v0.1.0+`)

This checklist defines the repeatable release gates for publishing **MCP Platform** server container images (`ghcr.io/yibaiba/mcp-platform`) and the **6-target / 7-installer native Go desktop connector**.

---

## 1. Pre-Tag Verification Gates

Run all automated checks from a clean working tree on `main`:

```sh
corepack pnpm@10.12.4 install --frozen-lockfile
pnpm check-types
pnpm lint
pnpm build
pnpm --filter web build:local
pnpm test
(cd connector && go test -timeout 60s ./... && go vet ./...)
pnpm test:pi
```

Additional release checks before tagging:

- [ ] Confirm `packages/db/migrations/meta/_journal.json` matches all SQL migrations and applies cleanly to both a **fresh** PostgreSQL 17 / `pgvector` database and an **upgraded** copy of the previous release schema.
- [ ] Confirm `connector/packaging/metadata.json` metadata (`name`, `slug`, `identifier`, `homepage`, `license`) is accurate; release tag (`vX.Y.Z`) overrides package version automatically via `scripts/prepare-release.mjs`.
- [ ] Verify Docker production build and single-port Compose acceptance on Linux (`amd64` / `arm64`):
  ```sh
  docker compose -f compose.yaml build
  node scripts/verify-compose.mjs
  ```
- [ ] Smoke-test real Linux `bubblewrap` (`STDIO_SANDBOX=bwrap`) in the target Linux host/container environment (`tests/stdioSandbox.test.ts` skips real-bwrap tests on macOS).
- [ ] Note current signing status honestly in Release Notes: macOS binaries use ad-hoc signing (no Apple Developer ID / notarization yet) and Windows installers are unsigned (no Authenticode signature yet).

---

## 2. Real-Machine Desktop Smoke Checks (Recommended Before GA)

Cross-compilation and MyGo in-memory UI rendering tests do **not** replace real OS checks. Record tested OS versions in the Release Notes:

- [ ] **macOS (Apple Silicon / Intel)**: Mount universal `.dmg`, drag `MCP Platform Connector.app` to `/Applications`, launch, verify offline local MCP/Skills scan, system tray icon/menu, Chinese IME input, and pairing against an HTTPS `PUBLIC_URL` platform instance.
- [ ] **Windows (x64 / ARM64)**: Run `windows-setup.exe`, verify install to `LocalAppData/Programs`, Start Menu shortcut, window + tray rendering, offline scan, pairing, and clean uninstall (keeping `~/.mcplatform`).
- [ ] **Linux (Ubuntu / Debian / Fedora)**: Install `.deb` or `.rpm`, verify `/usr/bin/mcplatform-connector`, desktop launcher icon, GTK/AppIndicator tray, and clean removal.

---

## 3. Tagging & Automated CI Publishing

1. Create and publish a GitHub Release tagged `vX.Y.Z` (e.g., `v0.1.0` or `v0.4.0-rc.1`).
2. Two GitHub Actions workflows run automatically on `release.published`:
   - **`.github/workflows/ci.yml`**: builds and publishes multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/yibaiba/mcp-platform` with OCI labels.
   - **`.github/workflows/connector-installers.yml`**: compiles all 6 desktop targets (`darwin`/`linux`/`windows` × `amd64`/`arm64`), builds 7 native installers, generates `DESKTOP-SHA256SUMS`, and attaches them to the published GitHub Release.
3. Verify published artifacts:
   - [ ] `docker pull ghcr.io/yibaiba/mcp-platform:vX.Y.Z` succeeds and `docker compose -f docker-compose.yml up -d` passes `/health`.
   - [ ] All 7 installer files + `DESKTOP-SHA256SUMS` are attached to the GitHub Release, and `sha256sum -c DESKTOP-SHA256SUMS` passes locally.

---

## 4. Package Manager Distribution Templates

### Homebrew Cask (`yibaiba/homebrew-tap`)

Create `Casks/mcp-platform-connector.rb` in your tap repository after checking `DESKTOP-SHA256SUMS`:

```ruby
cask "mcp-platform-connector" do
  version "0.1.0"
  sha256 "<SHA256_OF_UNIVERSAL_DMG_FROM_DESKTOP-SHA256SUMS>"

  url "https://github.com/yibaiba/mcp-platform/releases/download/v#{version}/mcplatform-connector-#{version}-darwin-universal.dmg"
  name "MCP Platform Connector"
  desc "Zero-Electron native MCP & Skills manager and cross-device connector"
  homepage "https://github.com/yibaiba/mcp-platform"

  app "MCP Platform Connector.app"

  zap trash: [
    "~/.mcplatform/desktop.json",
    "~/.mcplatform/connector-desktop.log",
  ]
end
```

Users install with:

```sh
brew install --cask yibaiba/tap/mcp-platform-connector
```

### Winget Installer Manifest (Windows)

Use the `windows-setup.exe` URL and SHA-256 from `DESKTOP-SHA256SUMS` (`InstallerType: nullsoft`, `Scope: user`, `Silent: /S`) when submitting to `microsoft/winget-pkgs` under `yibaiba.MCPPlatformConnector`.
