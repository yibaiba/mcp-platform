import { BundleService } from './modules/bundles/service.js';
import { BundleDiskStore } from './modules/bundles/diskStore.js';
import { LibraryService } from './modules/library/service.js';
import { createLibraryAdapter } from './modules/library/adapter.js';
import { homedir } from 'node:os';
import { PlatformUpdateService } from './modules/updates/platformService.js';
import { SelfUpdateService } from './modules/updates/selfUpdateService.js';
import { readBuildInfo } from './modules/updates/buildInfo.js';
import { platformRoot } from './config.js';
import { PackageUpdateService } from './modules/updates/packageService.js';
import { NetworkService } from './modules/network/service.js';
import { LocalService } from './modules/local/localService.js';
import { PresentationService } from './modules/result-presentation/presentationService.js';
import { GuardrailsService } from './modules/guardrails/guardrailsService.js';
import { CliAuthService } from './modules/management-auth/cliAuthService.js';
import { RuntimeMetrics } from './modules/activity/runtimeMetrics.js';
import { HnswStore } from './modules/discovery/hnswStore.js';
import { RestService } from './modules/rest/restService.js';
import { RestCallStore } from './modules/rest/callStore.js';
import { EncryptedResultStore } from './modules/rest/resultStore.js';
import { DiscoveryService } from './modules/discovery/discoveryService.js';
import { EmbeddingClient } from './modules/discovery/embeddingClient.js';
import { VectorStore } from './modules/discovery/vectorStore.js';
import { MarketService } from './modules/market/marketService.js';
import { RegistryClient, OFFICIAL_REGISTRY } from './modules/market/registryClient.js';
import { MarketSourcesService } from './modules/market/marketSourcesService.js';
import { ConfigExportService } from './modules/configuration/exportService.js';
import { ManifestService } from './modules/configuration/manifestService.js';
import { ConfigSecrets } from './modules/configuration/secretService.js';
import { DeploymentPending } from './modules/configuration/values.js';
import { stat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { RequestService } from './modules/permissions/requestService.js';
import { requestCatalog } from './modules/permissions/requestCatalog.js';
import { HandoffService } from './modules/handoffs/handoffService.js';
import { AccessService } from './modules/permissions/accessService.js';
import { createOpenApiAdapter } from './modules/openapi/adapter.js';
import { createSftpAdapter } from './modules/sftp/adapter.js';
import { ApiCredentialStore } from './modules/openapi/credentialStore.js';
import { ApiOAuthService } from './modules/openapi/oauthService.js';
import { currentExecution } from './modules/mcp/executionContext.js';
import { RuntimeEvents } from './shared/runtimeEvents.js';
import { InteractionService } from './modules/interactions/interactionService.js';
import { AppSessionService } from './modules/apps/appSessionService.js';
import { createFrameTokens } from './modules/apps/sandbox.js';
import { MAX_BUNDLE_ARCHIVE_BYTES } from './modules/bundles/archive.js';
import { resolve } from 'node:path';
import type { Database, MigrationQueryable } from '@platform/db';
import { connectionShares, devices as deviceRows, getMigrationStatus } from '@platform/db';
import { eq, sql } from 'drizzle-orm';
import type { Config } from './config.js';
import { Vault } from './shared/crypto.js';
import { DeviceBroker } from './modules/devices/deviceBroker.js';
import { DeviceService, reportDevice } from './modules/devices/deviceService.js';
import { ConnectionService } from './modules/mcp/connectionService.js';
import { createDirectAdapter } from './modules/mcp/directAdapter.js';
import { createDeviceAdapter } from './modules/mcp/deviceAdapter.js';
import { UpstreamOAuth } from './modules/authorizations/upstreamOAuth.js';
import { deviceAuthFetch } from './modules/authorizations/deviceAuthFetch.js';
import { AgentOAuth } from './modules/authorizations/agentOAuth.js';
import { ProfileService } from './modules/agent-profiles/profileService.js';
import { InvocationService } from './modules/mcp/invocationService.js';
import { Gateway } from './modules/mcp/gateway.js';
import { ContentService } from './modules/mcp/contentService.js';
import { SkillService } from './modules/skills/skillService.js';
import { DiskFileStore } from './modules/artifacts/fileStore.js';
import { ArtifactService } from './modules/artifacts/artifactService.js';
import { PiService } from './modules/pi-runtime/piService.js';
import { ActivityService } from './modules/activity/activityService.js';
import { LogService } from './modules/activity/logService.js';
import { databaseLogger } from './modules/activity/systemLogger.js';
import { ShareService } from './modules/shares/shareService.js';
import { StdioSandbox } from './modules/mcp/stdioSandbox.js';
import { isHostStdio } from './modules/mcp/hostStdio.js';
export function createServices(db: Database, config: Config) {
  const build = readBuildInfo(platformRoot);
  const protocolVersion = build.release ? build.version : `dev-${build.commit.slice(0, 8)}`;
  const metrics = new RuntimeMetrics();
  const vault = new Vault(config.ENCRYPTION_KEY);
  const logger = databaseLogger(db);
  const sandbox = new StdioSandbox({
    mode: config.STDIO_SANDBOX,
    dataDir: config.DATA_DIR,
    bwrap: config.STDIO_SANDBOX_BWRAP,
  });
  const network = new NetworkService({
    db,
    vault,
    fetch: globalThis.fetch,
    failed: () => logger.report('NETWORK_POOL_CLOSE_FAILED'),
    files: {
      home: homedir(),
      cwd: process.cwd(),
      read: async (path) => {
        try {
          return await readFile(path, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          throw error;
        }
      },
    },
  });
  const fetch = network.fetch;
  const userFetch: typeof globalThis.fetch = (input, init) => network.userFetch(input, init);
  const noRedirectUserFetch: typeof globalThis.fetch = (input, init) =>
    network.userFetch(input, { ...init, redirect: 'error' });
  const shares: ShareService = new ShareService({
    db,
    vault,
    validate: (ownerId, input) => connections.validate(ownerId, input),
    recovery: (ownerId, id) => connections.recovery(ownerId, id),
    changed: async (shareId) => {
      const [share] = await db
        .select()
        .from(connectionShares)
        .where(eq(connectionShares.id, shareId));
      const recipients = share ? await profiles.list(share.recipientId) : [];
      const outcomes = await Promise.allSettled([
        connections.closeShare(shareId),
        access.changed(),
        ...recipients.map((profile) => gateway.permissionsChanged(profile.id)),
      ]);
      const failures = outcomes
        .filter((outcome) => outcome.status === 'rejected')
        .map((outcome) => outcome.reason);
      if (failures.length)
        throw new AggregateError(failures, '共享授权已更新；运行时清理或通知失败');
    },
  });
  const events = new RuntimeEvents();
  const broker = new DeviceBroker(async (id, message) => {
    await reportDevice(db, id, message);
    if (message.type === 'hello') {
      const [device] = await db
        .select({ ownerId: deviceRows.ownerId })
        .from(deviceRows)
        .where(eq(deviceRows.id, id));
      if (device)
        void manifests
          .deviceReady(device.ownerId, id)
          .catch(() => logger.report('MANIFEST_DEVICE_READY_FAILED', device.ownerId));
    }
  }, logger);
  const devices = new DeviceService({
    db,
    broker,
    vault: new Vault(config.DEVICE_AUTH_ENCRYPTION_KEY),
    platformOrigin: new URL(config.PUBLIC_URL).origin,
    logger,
  });
  const upstreamOAuth = new UpstreamOAuth({
    db,
    vault,
    publicUrl: config.PUBLIC_URL,
    fetch: noRedirectUserFetch,
    fetchFor: (context) =>
      context.config.adapter === 'device' ? deviceAuthFetch(context, broker) : noRedirectUserFetch,
  });
  const apiOAuth = new ApiOAuthService({
    store: new ApiCredentialStore({ db, vault }),
    fetch: noRedirectUserFetch,
    publicUrl: config.PUBLIC_URL,
  });
  const connections: ConnectionService = new ConnectionService({
    logger,
    shares,
    db,
    vault,
    devices,
    publicUrl: config.PUBLIC_URL,
    hostStdio: () => config.PLATFORM_STDIO_ENABLED === 'true',
    factory: async (context) => {
      if (context.config.source === 'library') return createLibraryAdapter(context);
      if (context.config.source === 'openapi')
        return createOpenApiAdapter(context, {
          fetch: userFetch,
          artifacts,
          oauth: apiOAuth,
          authorizeArtifact: async (id) => {
            await access.assert(
              { ownerId: context.ownerId, profileId: currentExecution()?.profileId },
              'artifactIds',
              id,
            );
          },
        });
      if (context.config.source === 'sftp')
        return createSftpAdapter(context, {
          artifacts,
          authorizeArtifact: async (id) => {
            await access.assert(
              { ownerId: context.ownerId, profileId: currentExecution()?.profileId },
              'artifactIds',
              id,
            );
          },
          persistKnownHost: async (knownHost) => {
            await connections.persistKnownHost(
              context.resourceOwnerId ?? context.ownerId,
              context.id,
              'sftp',
              knownHost,
            );
          },
        });
      if (context.config.adapter === 'device')
        return createDeviceAdapter(context, broker, async (): Promise<Record<string, string>> => {
          return upstreamOAuth.headers(context);
        });
      const processed = await network.process(context.config);
      // Platform-host stdio only (device stdio runs on the user's machine); identity when off.
      const runtimeConfig = isHostStdio(context.config)
        ? await sandbox.wrap(processed, context.runtimeKey ?? context.id, {
            ownerId: context.credentialScope?.ownerId ?? context.ownerId,
          })
        : processed;
      const runtimeContext = { ...context, config: runtimeConfig };
      if (context.config.adapter === 'pi') return pi.bridge(runtimeContext);
      return createDirectAdapter(runtimeContext, upstreamOAuth.provider(context), {
        fetch: upstreamOAuth.fetchFor(context),
        beforeCall: () => upstreamOAuth.headers(context),
        version: protocolVersion,
        logStderr: () => logger.report('MCP_STDERR', context.ownerId),
        persistKnownHost:
          context.config.transport === 'ssh-stdio'
            ? async (knownHost) => {
                await connections.persistKnownHost(
                  context.resourceOwnerId ?? context.ownerId,
                  context.id,
                  'ssh',
                  knownHost,
                );
              }
            : undefined,
      });
    },
  });
  const profiles = new ProfileService(db, connections, shares);
  const access = new AccessService({
    logger,
    db,
    shares,
    binding: async (ownerId, id) => {
      const context = await connections.context(ownerId, id);
      const binding = await connections.bindings.owned(ownerId, context.bindingId!);
      return `${binding.id}:${binding.revision}:${(await connections.accessible(ownerId, id)).revision}:${context.shareVersion ?? ''}`;
    },
  });
  profiles.access = access;
  const artifacts = new ArtifactService({
    db,
    access,
    files: new DiskFileStore(resolve(config.DATA_DIR, 'artifacts')),
    broker,
    devices,
    publicUrl: config.PUBLIC_URL,
    changed: (id) => gateway.permissionsChanged(id),
  });
  const interactions = new InteractionService({ db, vault, logger });
  const guardrails = new GuardrailsService({
    db,
    vault,
    events,
    publicUrl: config.PUBLIC_URL,
    fetch: network.strictFetch,
  });
  const invocations: InvocationService = new InvocationService({
    presentation: new PresentationService({ artifacts, profiles }),
    guardrails,
    metrics,
    logger,
    db,
    profiles,
    connections,
    interactions,
    events,
    webOrigin: config.WEB_ORIGIN,
    onResult: (input) => apps.capture(input),
  });
  const content = new ContentService({ db, profiles, connections, shares, logger });
  const sandboxOrigin = new URL(config.PUBLIC_URL).origin;
  const frameTokens = createFrameTokens();
  const apps = new AppSessionService({
    connections,
    content,
    profiles,
    invoke: (input) => invocations.call(input),
    send: (ownerId, input) => pi.start(ownerId, input),
    sandboxOrigin,
    issueFrameToken: () => frameTokens.issue(),
  });
  const requests: RequestService = new RequestService({
    logger,
    db,
    shares,
    access,
    changed: (id) => gateway.permissionsChanged(id),
    catalog: (access) => requestCatalog({ db, profiles, connections, content }, access),
  });
  const skills = new SkillService({
    db,
    broker,
    devices,
    profiles,
    changed: async (id) => {
      await access.changed();
      await gateway.permissionsChanged(id);
      await gateway.profileChanged(id);
    },
  });
  const gateway: Gateway = new Gateway({
    version: protocolVersion,
    webOrigin: config.WEB_ORIGIN,
    access,
    artifacts,
    skills,
    logger,
    profiles,
    invocations,
    content,
    connections,
    interactions,
    requests,
  });
  const local = new LocalService({
    logger,
    db,
    broker,
    devices,
    connections,
    skills,
    changed: () => access.changed(),
  });

  const agentOAuth = new AgentOAuth({ db, profiles, publicUrl: config.PUBLIC_URL });
  const pi: PiService = new PiService({
    logger,
    db,
    config,
    profiles,
    invocations,
    skills,
    content,
    artifacts,
    events,
    network,
  });
  pi.requests = requests;
  const handoffs = new HandoffService({
    db,
    fail: (id, error) => pi.store.update(id, { status: 'failed', error, endedAt: new Date() }),
    publicUrl: config.PUBLIC_URL,
    start: (ownerId, input, id) => pi.start(ownerId, input, id),
  });
  const secrets = new ConfigSecrets({
    db,
    vault,
    changed: (ownerId) => manifests.refresh(ownerId).then(() => undefined),
  });
  const manifests: ManifestService = new ManifestService({
    db,
    connections,
    profiles,
    shares,
    secrets,
    logger,
    directory: async (path) => {
      if (!isAbsolute(path)) throw new DeploymentPending('目录映射必须使用运行位置上的绝对路径');
      try {
        if ((await stat(path)).isDirectory()) return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      throw new DeploymentPending('映射目录不存在或不是目录');
    },
    changed: async (id) => {
      await access.changed();
      await connections.closeProfile(id);
      await gateway.profileChanged(id);
      await pi.revokeProfile(id);
    },
  });
  profiles.discovery = new DiscoveryService({
    metrics,
    profiles,
    connections,
    secrets,
    embeddings: new EmbeddingClient(noRedirectUserFetch),
    vectors: new VectorStore(db),
    hnsw: new HnswStore(db),
  });
  connections.watchCatalog((ownerId) => {
    manifests.schedule(ownerId);
    void connections
      .pendingToolReviews(ownerId)
      .then((reviews) => {
        const byConn = new Map<string, string[]>();
        for (const r of reviews) {
          const list = byConn.get(r.connectionName) ?? [];
          list.push(r.name);
          byConn.set(r.connectionName, list);
        }
        for (const [connectionName, toolNames] of byConn) {
          guardrails.notifyRugPull(ownerId, { connectionName, toolNames });
        }
      })
      .catch(() => {});
  });
  const rest = new RestService({
    profiles,
    invocations,
    interactions,
    logger,
    store: new RestCallStore(db, vault),
    results: new EncryptedResultStore(resolve(config.DATA_DIR, 'rest-results'), vault),
  });
  const packageUpdates = new PackageUpdateService({
    db,
    vault,
    network,
    devices,
    broker,
    connections,
    accessChanged: () => access.changed(),
    now: () => new Date(),
  });
  const schemaQueryable: MigrationQueryable = {
    query: async <R = Record<string, unknown>>(text: string) => {
      const res = await db.execute(sql.raw(text));
      return { rows: res.rows as R[] };
    },
  };
  const readSchemaStatus = () =>
    getMigrationStatus(schemaQueryable, {
      migrationsFolder: resolve(platformRoot, 'packages/db/migrations'),
    });
  return {
    sandbox,
    bundles: new BundleService({
      db,
      vault,
      sandbox,
      dataDir: config.DATA_DIR,
      changed: async (ids) => {
        await access.changed();
        for (const id of ids) {
          await gateway.permissionsChanged(id);
          await gateway.profileChanged(id);
        }
      },
      connections,
      devices,
      broker,
      files: new DiskFileStore(resolve(config.DATA_DIR, 'mcpb-archives'), MAX_BUNDLE_ARCHIVE_BYTES),
      disk: new BundleDiskStore(resolve(config.DATA_DIR, 'mcpb-installed')),
    }),
    library: new LibraryService({
      db,
      vault,
      connections,
      changed: async (ownerId, contentId, affected = []) => {
        await access.changed();
        for (const profile of await profiles.list(ownerId)) {
          if (
            affected.includes(profile.id) ||
            profile.contentIds.includes(contentId) ||
            profile.requestable.contentIds.includes(contentId)
          ) {
            await gateway.permissionsChanged(profile.id);
            await gateway.profileChanged(profile.id);
          }
        }
      },
    }),
    platformUpdates: new PlatformUpdateService({
      db,
      network,
      build,
      now: () => new Date(),
      schemaStatus: readSchemaStatus,
      selfUpdate: new SelfUpdateService({
        root: platformRoot,
        enabled: config.SELF_UPDATE_ENABLED === 'true',
        deployMode: config.PLATFORM_DEPLOY_MODE,
        dataDir: config.DATA_DIR,
        databaseUrl: config.DATABASE_URL,
        pgContainer: config.SELF_UPDATE_PG_CONTAINER,
        schemaStatus: readSchemaStatus,
      }),
    }),
    packageUpdates,
    network,
    local,
    cliAuth: new CliAuthService(db),
    metrics,
    rest,
    manifests,
    discovery: profiles.discovery,
    secrets,
    configExport: new ConfigExportService({ db, vault }),
    market: new MarketService({
      registry: new RegistryClient({
        fetch: network.marketFetch,
        baseUrl: OFFICIAL_REGISTRY,
        enforceSsrf: true,
      }),
      connections,
      sources: new MarketSourcesService({ db, vault }),
      fetch,
      registryFetch: network.marketFetch,
      source: (ownerId, config) =>
        config.command || config.deviceResourceId
          ? packageUpdates.preview(ownerId, config)
          : Promise.resolve(null),
      prepare: async (config) => {
        if (config.adapter === 'device') return config;
        const prepared = await network.process(config);
        return { ...config, args: prepared.args };
      },
    }),
    shares,
    activity: new ActivityService({ db, vault }),
    logs: new LogService({ db, vault }),
    logger,
    requests,
    handoffs,
    broker,
    access,
    events,
    devices,
    apiOAuth,
    interactions,
    guardrails,
    apps,
    frameTokens,
    sandboxOrigin,
    connections,
    upstreamOAuth,
    profiles,
    invocations,
    gateway,
    content,
    skills,
    artifacts,
    agentOAuth,
    pi,
  };
}
export type Services = ReturnType<typeof createServices>;
