import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import { connectionInput, type ConnectionInput } from '../packages/contracts/src/index.js';
import {
  ConnectionStderrStore,
  STDERR_TAIL_BYTES,
  StderrRingBuffer,
  connectionStderr,
  observeStdioStderr,
} from '../apps/server/src/modules/mcp/stdioDiagnostics.js';
import { redactConnectionText } from '../apps/server/src/modules/mcp/connectionDiagnostics.js';
import {
  ConnectionService,
  type ConnectionDiagnostics,
} from '../apps/server/src/modules/mcp/connectionService.js';
import { connectionRoutes } from '../apps/server/src/modules/mcp/routes.js';
import { aggregateIsolatedUpstreams, Gateway } from '../apps/server/src/modules/mcp/gateway.js';
import { AppError } from '../apps/server/src/shared/errors.js';
import type { ApiEnv } from '../apps/server/src/shared/http.js';

const trackedIds: string[] = [];
afterEach(() => {
  for (const id of trackedIds.splice(0)) connectionStderr.clear(id);
});

describe('stderr diagnostics redaction and 32 KiB ring buffer', () => {
  test('redacts split credentials, bearer headers, and query secrets before buffering', () => {
    const config = connectionInput.parse({
      name: 'stdio-secret-test',
      adapter: 'direct',
      transport: 'stdio',
      mode: 'managed',
      command: 'node',
      args: ['server.js', '--token', 'arg-super-secret-value'],
      sensitiveArguments: [2],
      env: { API_KEY: 'env-super-secret-value' },
      headers: { 'X-Api-Key': 'header-secret-123' },
    });

    const store = new ConnectionStderrStore();
    const stderr = new PassThrough();
    const log = vi.fn();
    const connId = '11111111-1111-4111-8111-111111111111';

    observeStdioStderr(stderr, {
      redact: (text) => redactConnectionText(text, config),
      log,
      onLine: (text, meta) => store.record(connId, text, { truncated: meta.truncated }),
    });

    stderr.write('booting with env-super-');
    stderr.write('secret-value\n');
    stderr.write('Authorization: Bearer live-jwt-secret-xyz\n');
    stderr.write('callback https://example.com/cb?access_token=oauth-secret-999&ok=1\n');
    stderr.write('arg was arg-super-secret-value and header-secret-123\n');
    stderr.end();

    const snap = store.snapshot(connId);
    expect(snap.truncated).toBe(false);
    expect(snap.updatedAt).not.toBeNull();
    expect(Number.isNaN(Date.parse(snap.updatedAt!))).toBe(false);

    expect(snap.stderrTail).toContain('booting with [redacted]');
    expect(snap.stderrTail).toContain('Authorization: [redacted]');
    expect(snap.stderrTail).toContain('access_token=[redacted]');
    expect(snap.stderrTail).not.toContain('env-super-secret-value');
    expect(snap.stderrTail).not.toContain('live-jwt-secret-xyz');
    expect(snap.stderrTail).not.toContain('oauth-secret-999');
    expect(snap.stderrTail).not.toContain('arg-super-secret-value');
    expect(snap.stderrTail).not.toContain('header-secret-123');

    const logged = log.mock.calls.flat().join('\n');
    expect(logged).not.toContain('env-super-secret-value');
    expect(logged).not.toContain('live-jwt-secret-xyz');
  });

  test('enforces 32 KiB ring truncation and preserves valid UTF-8 boundaries', () => {
    const ring = new StderrRingBuffer(STDERR_TAIL_BYTES);
    expect(ring.snapshot()).toEqual({ stderrTail: '', truncated: false, updatedAt: null });

    // Write 48 KiB of multi-byte UTF-8 lines so truncation lands mid-buffer.
    for (let i = 0; i < 64; i++) {
      ring.append(`line-${String(i).padStart(3, '0')}-${'中'.repeat(250)}`);
    }

    const snap = ring.snapshot();
    expect(snap.truncated).toBe(true);
    expect(snap.updatedAt).not.toBeNull();
    expect(Buffer.byteLength(snap.stderrTail, 'utf8')).toBeLessThanOrEqual(STDERR_TAIL_BYTES);
    expect(snap.stderrTail).toContain('line-063-');
    expect(snap.stderrTail).not.toContain('line-000-');
    // No broken UTF-8 replacement character at the cut boundary.
    expect(snap.stderrTail.startsWith('\uFFFD')).toBe(false);
  });

  test('marks truncated when an overlong single line exceeds 32 KiB', () => {
    const store = new ConnectionStderrStore();
    const stderr = new PassThrough();
    const connId = '22222222-2222-4222-8222-222222222222';

    observeStdioStderr(stderr, {
      redact: (text) => text,
      log: vi.fn(),
      onLine: (text, meta) => store.record(connId, text, { truncated: meta.truncated }),
    });

    stderr.write(`${'a'.repeat(STDERR_TAIL_BYTES + 128)}\n`);
    stderr.end();

    const snap = store.snapshot(connId);
    expect(snap.truncated).toBe(true);
    expect(snap.stderrTail).toContain('单行超过 32 KiB');
  });
});

describe('GET /api/v1/connections/:id/diagnostics contract', () => {
  test('returns exact shared diagnostics payload shape and enforces owner scoping', async () => {
    const connId = '33333333-3333-4333-8333-333333333333';
    trackedIds.push(connId);
    const ownerId = 'owner-1';
    const otherOwnerId = 'owner-2';

    const parsedConfig: ConnectionInput = connectionInput.parse({
      name: 'local-stdio',
      adapter: 'direct',
      transport: 'stdio',
      mode: 'managed',
      command: 'node',
      env: { SECRET_KEY: 'top-secret-db-pass' },
      lifecycle: { startup: 'on-demand', idleTimeoutMs: 45_000, shutdownGraceMs: 5_000 },
    });

    connectionStderr.record(connId, 'worker started with top-secret-db-pass');
    connectionStderr.record(connId, 'ready on stdio');

    const fakeRow = {
      id: connId,
      ownerId,
      name: parsedConfig.name,
      adapter: 'direct',
      status: 'error',
      error: 'boom',
      revision: 1,
      deviceId: null,
      toolPrefix: null,
      config: 'sealed-config',
      createdAt: new Date(),
    };

    const dbStub = {
      select: () => ({
        from: () => ({
          where: async () => [fakeRow],
        }),
      }),
    };

    const service = new ConnectionService({
      db: dbStub as never,
      logger: { report: vi.fn() } as never,
      vault: {
        open: () => parsedConfig,
        seal: () => 'sealed-config',
      } as never,
      factory: vi.fn() as never,
      devices: { online: () => true } as never,
      publicUrl: 'http://localhost:4300',
      shares: {} as never,
    });

    // Enforce owner check cleanly via owned() stub matching real query predicate.
    vi.spyOn(service, 'owned').mockImplementation(async (reqOwner, reqId) => {
      if (reqOwner !== ownerId || reqId !== connId) {
        throw new AppError('NOT_FOUND', '资源不存在', 404);
      }
      return fakeRow as never;
    });

    // Simulate active recovery state on lifecycle.
    const lifecycle = (service as unknown as {
      lifecycle: { recovery: (id: string, o?: string) => unknown[] };
    }).lifecycle;
    vi.spyOn(lifecycle, 'recovery').mockReturnValue([
      {
        sessionId: 'gateway:cred-1:sess-1',
        status: 'scheduled',
        attempts: 2,
        nextAt: '2026-12-19T16:00:00.000Z',
      },
    ]);

    const app = new Hono<ApiEnv>();
    app.onError((err, c) => {
      if (err instanceof AppError) return c.json({ code: err.code, error: err.message }, err.status as 404);
      return c.json({ error: String(err) }, 500);
    });
    app.use('*', async (c, next) => {
      c.set('ownerId', c.req.header('x-test-owner') ?? ownerId);
      await next();
    });
    app.route('/api/v1/connections', connectionRoutes(service, async () => {}));

    const res = await app.request(`/api/v1/connections/${connId}/diagnostics`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ConnectionDiagnostics;

    expect(body).toEqual({
      connectionId: connId,
      status: 'error',
      idleSleepMs: 45_000,
      recovery: [
        {
          sessionId: 'gateway:cred-1:sess-1',
          attempts: 2,
          nextAttemptAt: '2026-12-19T16:00:00.000Z',
        },
      ],
      stderrTail: 'worker started with [redacted]\nready on stdio',
      truncated: false,
      updatedAt: expect.any(String),
    });
    expect(body.stderrTail).not.toContain('top-secret-db-pass');

    // Different owner cannot read diagnostics.
    const forbidden = await app.request(`/api/v1/connections/${connId}/diagnostics`, {
      headers: { 'x-test-owner': otherOwnerId },
    });
    expect(forbidden.status).toBe(404);
  });
});

describe('multi-upstream fault isolation', () => {
  test('aggregateIsolatedUpstreams bounds hung and failing upstreams without blocking healthy ones or replaying', async () => {
    const faults: { upstreamId: string; code: string }[] = [];
    const calls = { healthy: 0, hung: 0, failing: 0 };
    let hungAborted = false;

    const started = Date.now();
    const result = await aggregateIsolatedUpstreams(
      [
        {
          id: 'healthy-upstream',
          run: async () => {
            calls.healthy += 1;
            return [{ name: 'healthy_tool' }];
          },
        },
        {
          id: 'hung-upstream',
          timeoutMs: 60,
          run: (signal) => {
            calls.hung += 1;
            return new Promise((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  hungAborted = true;
                  reject(signal.reason);
                },
                { once: true },
              );
            });
          },
        },
        {
          id: 'failing-upstream',
          run: async () => {
            calls.failing += 1;
            throw new Error('ECONNREFUSED');
          },
        },
      ],
      {
        defaultTimeoutMs: 200,
        onFault: (fault) => faults.push({ upstreamId: fault.upstreamId, code: fault.code }),
      },
    );
    const elapsedMs = Date.now() - started;

    expect(elapsedMs).toBeLessThan(1_000);
    expect(hungAborted).toBe(true);
    expect(result.items).toEqual([{ name: 'healthy_tool' }]);
    expect(result.faults.map((f) => ({ upstreamId: f.upstreamId, code: f.code }))).toEqual([
      { upstreamId: 'hung-upstream', code: 'UPSTREAM_TIMEOUT' },
      { upstreamId: 'failing-upstream', code: 'UPSTREAM_FAILED' },
    ]);
    expect(faults).toHaveLength(2);
    expect(faults).toEqual(
      expect.arrayContaining([
        { upstreamId: 'hung-upstream', code: 'UPSTREAM_TIMEOUT' },
        { upstreamId: 'failing-upstream', code: 'UPSTREAM_FAILED' },
      ]),
    );
    // Strict no-implicit-replay invariant: each upstream invoked exactly once.
    expect(calls).toEqual({ healthy: 1, hung: 1, failing: 1 });
  });

  test('ConnectionService.catalogOrUnavailable isolates slow/hung and raw-error upstreams via withCatalogTimeout', async () => {
    const report = vi.fn();
    const service = new ConnectionService({
      db: {} as never,
      logger: { report } as never,
      vault: {} as never,
      factory: vi.fn() as never,
      devices: { online: () => true } as never,
      publicUrl: 'http://localhost:4300',
      shares: {} as never,
    });

    vi.spyOn(service, 'accessible').mockImplementation(async (_owner, id) => ({
      id,
      name: id,
      status: 'connected',
      deviceId: null,
      error: null,
    }) as never);
    vi.spyOn(service, 'snapshot').mockResolvedValue(undefined);

    let hungCalls = 0;
    let rawErrCalls = 0;
    let healthyCalls = 0;

    vi.spyOn(service, 'catalogForAccess').mockImplementation(async (_owner, id, signal) => {
      if (id === 'healthy') {
        healthyCalls += 1;
        return { tools: [{ name: 'ok', inputSchema: { type: 'object' } }], prompts: [], resources: [], resourceTemplates: [] } as never;
      }
      if (id === 'raw-error') {
        rawErrCalls += 1;
        throw new Error('socket hang up');
      }
      hungCalls += 1;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const started = Date.now();
    const results = await service.withCatalogTimeout(60, () =>
      Promise.all([
        service.catalogOrUnavailable('owner-1', 'healthy'),
        service.catalogOrUnavailable('owner-1', 'hung'),
        service.catalogOrUnavailable('owner-1', 'raw-error'),
      ]),
    );
    const elapsedMs = Date.now() - started;

    expect(elapsedMs).toBeLessThan(1_000);
    expect(results[0]!.unavailable).toBeUndefined();
    expect(results[0]!.snapshot?.tools).toHaveLength(1);
    expect(results[1]!.unavailable?.code).toBe('UPSTREAM_TIMEOUT');
    expect(results[2]!.unavailable?.code).toBe('CONNECTION_FAILED');
    expect(report).toHaveBeenCalledWith('CATALOG_DEGRADED_UPSTREAM_TIMEOUT', 'owner-1');
    expect(report).toHaveBeenCalledWith('CATALOG_DEGRADED_CONNECTION_FAILED', 'owner-1');
    // Zero implicit replay.
    expect({ healthyCalls, hungCalls, rawErrCalls }).toEqual({
      healthyCalls: 1,
      hungCalls: 1,
      rawErrCalls: 1,
    });
  });

  test('Gateway applies per-upstream list timeout scope to tools/list and resources/prompts list without wrapping tool calls', async () => {
    const observedTimeouts: number[] = [];
    const dispatch = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    const connections = {
      watch: () => () => {},
      watchClosing: () => () => {},
      withCatalogTimeout: <T>(ms: number, fn: () => T) => {
        observedTimeouts.push(ms);
        return fn();
      },
    };
    const gateway = new Gateway({
      webOrigin: 'http://localhost:4300',
      access: {} as never,
      artifacts: {} as never,
      skills: {} as never,
      requests: {} as never,
      logger: { report: vi.fn() } as never,
      profiles: {
        instructions: async () => 'inst',
        discovery: {
          exposed: async () => [],
        },
      } as never,
      invocations: { dispatch, revoke: vi.fn() } as never,
      interactions: {} as never,
      content: {
        catalog: async () => [],
      } as never,
      connections: connections as never,
      upstreamListTimeoutMs: 750,
    });

    const handlers = (gateway as unknown as {
      handlers: {
        profiles: { instructions: (o: string, p: string) => Promise<string>; discovery: { exposed: (o: string, p: string) => Promise<unknown[]> } };
        content: { catalog: (a: { ownerId: string }) => Promise<unknown[]> };
        invocations: { dispatch: typeof dispatch };
      };
    }).handlers;

    await handlers.profiles.discovery.exposed('o1', 'p1');
    await handlers.content.catalog({ ownerId: 'o1' });
    await handlers.profiles.instructions('o1', 'p1');
    expect(observedTimeouts).toEqual([750, 750, 750]);

    // Tool call dispatch runs directly without list-timeout wrapping or retries.
    await handlers.invocations.dispatch();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(observedTimeouts).toHaveLength(3);

    await gateway.close();
  });
});
