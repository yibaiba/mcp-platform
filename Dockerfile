# Python 3.13.9 and uv 0.9.5, pinned multi-architecture image index.
FROM ghcr.io/astral-sh/uv:0.9.5-python3.13-bookworm-slim@sha256:60d8ee2c1f7ffce050822adcb44907514e39f29d2d7b37732e8fca9f4f6113af AS python
FROM node:24-bookworm-slim AS node-base

FROM node-base AS runtime-base
WORKDIR /app
ENV COREPACK_HOME=/usr/local/share/corepack
COPY --from=python /usr/local/ /usr/local/
# bubblewrap: the optional stdio sandbox (STDIO_SANDBOX=bwrap; off by default). Debian's build is
# not setuid, so it needs user namespaces; see docs/deployment.md for the container options.
RUN corepack enable && corepack prepare pnpm@10.12.4 --activate \
    && apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssh-client bubblewrap libexpat1 libsqlite3-0 libbz2-1.0 libffi8 liblzma5 libncursesw6 libreadline8 libuuid1 zlib1g \
    && rm -rf /var/lib/apt/lists/* \
    && python -c 'import sys; assert sys.version_info[:3] == (3, 13, 9)' \
    && uv --version && uvx --version \
    && bwrap --version \
    && mkdir -p /app/.data/python/cache /app/.data/python/tools /app/.data/python/bin \
    && chown -R node:node /app/.data

FROM node-base AS build
WORKDIR /app
ARG PLATFORM_COMMIT
ARG PLATFORM_RELEASE_TAG
ENV COREPACK_HOME=/usr/local/share/corepack
RUN corepack enable && corepack prepare pnpm@10.12.4 --activate
# Copy dependency manifests and patches first so source edits reuse the pnpm install layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/auth/package.json ./packages/auth/package.json
COPY packages/cli/package.json ./packages/cli/package.json
COPY packages/config/package.json ./packages/config/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/db/package.json ./packages/db/package.json
COPY packages/mcp/package.json ./packages/mcp/package.json
COPY packages/network/package.json ./packages/network/package.json
COPY integrations/pi/package.json ./integrations/pi/package.json
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm check-types \
    && node scripts/check.mjs 60 pnpm exec vitest run tests/web.test.ts \
    && PLATFORM_COMMIT="$PLATFORM_COMMIT" PLATFORM_RELEASE_TAG="$PLATFORM_RELEASE_TAG" pnpm build \
    && pnpm --filter web build:local

FROM golang:1.27.3-bookworm AS connector-build
COPY --from=node-base /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY connector/go.mod connector/go.sum ./connector/
RUN cd connector && go mod download
COPY connector ./connector
COPY scripts/build-connector.mjs ./scripts/build-connector.mjs
COPY scripts/connector-packaging ./scripts/connector-packaging
COPY packages/contracts/src/connectorDistribution.ts ./packages/contracts/src/connectorDistribution.ts
COPY --from=build /app/connector/internal/localhttp/assets ./connector/internal/localhttp/assets
RUN node scripts/build-connector.mjs --assets-built

FROM runtime-base AS app
COPY --from=build /app /app
COPY --from=connector-build /app/connector/bin /app/connector/bin
ENV NODE_ENV=production
ENV UV_CACHE_DIR=/app/.data/python/cache \
    UV_TOOL_DIR=/app/.data/python/tools \
    UV_TOOL_BIN_DIR=/app/.data/python/bin \
    UV_PYTHON=/usr/local/bin/python3.13 \
    UV_PYTHON_DOWNLOADS=never \
    PATH=/app/.data/python/bin:$PATH
LABEL org.opencontainers.image.source="https://github.com/yibaiba/mcp-platform"
USER node
EXPOSE 4300
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:4300/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "apps/server/dist/index.mjs"]
