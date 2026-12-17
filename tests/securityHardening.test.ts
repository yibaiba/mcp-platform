import { afterEach, describe, expect, it } from 'vitest';
import { serve } from '@hono/node-server';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { executeCodeMode } from '../apps/server/src/modules/discovery/codeMode.js';
import { assertSafeOutboundUrl, classifyIpAddress } from '../apps/server/src/shared/ssrf.js';
import { scanTextForDlp } from '../apps/server/src/modules/guardrails/dlpEngine.js';
import { matchGlob } from '../apps/server/src/modules/guardrails/quotaCircuitEngine.js';
import { parseGitHubSkillTarget } from '../apps/server/src/modules/skills/skillDiscovery.js';
import { buildSshArgs } from '../apps/server/src/modules/mcp/sshStdioTransport.js';
import { harness } from './harness.js';

describe('Security Hardening: Pure Unit Regression Suite', () => {
  it('QuickJS WASM Code Mode blocks prototype-chain escapes and parallel call-limit bypasses', async () => {
    const noop = async () => ({ content: [{ type: 'text', text: '{}' }] });

    // 1. Prototype-chain escape attempts via mcp.call / async function constructor must fail
    const escapeProbe = await executeCodeMode({
      code: `
        const results = {};
        try {
          mcp.call.constructor.constructor('return process')();
          results.mcpEscape = 'ESCAPED';
        } catch (e) {
          results.mcpEscape = 'blocked';
        }
        try {
          const AsyncFn = Object.getPrototypeOf(async function(){}).constructor;
          AsyncFn('return process')();
          results.asyncEscape = 'ESCAPED';
        } catch (e) {
          results.asyncEscape = 'blocked';
        }
        try {
          const GenFn = Object.getPrototypeOf(function*(){}).constructor;
          GenFn('return 42')();
          results.genEscape = 'ESCAPED';
        } catch (e) {
          results.genEscape = 'blocked';
        }
        // Clobber globalThis.JSON and verify RPC marshaling still works cleanly with pristine JSON.parse
        globalThis.JSON = { parse: () => { throw new Error('clobbered'); }, stringify: () => 'clobbered' };
        const rpcRes = await mcp.call('t0', { ok: true });
        results.rpcSurvivedJsonClobber = rpcRes && rpcRes.text === '{}';
        results.hasGlobalProcess = typeof globalThis.process !== 'undefined';
        return results;
      `,
      search: async () => [],
      definition: async () => ({}),
      call: noop,
    });
    expect(escapeProbe.result).toEqual({
      mcpEscape: 'blocked',
      asyncEscape: 'blocked',
      genEscape: 'blocked',
      rpcSurvivedJsonClobber: true,
      hasGlobalProcess: false,
    });

    // 1b. Syntax breakout cannot see any bootstrap symbols (separate evalCode phase)
    const breakout = await executeCodeMode({
      code: `}); const __probe = { rpc: typeof __callRpc, done: typeof __reportDone, fail: typeof __reportFail }; (async function() { return __probe;`,
      search: async () => [],
      definition: async () => ({}),
      call: noop,
    });
    expect(breakout.result).toEqual({
      rpc: 'undefined',
      done: 'undefined',
      fail: 'undefined',
    });

    // 1c. Discovery RPC budget enforced
    await expect(
      executeCodeMode({
        code: `
          await mcp.search('a');
          await mcp.search('b');
          await mcp.search('c');
          return 'ok';
        `,
        maxDiscoveryRpcs: 2,
        search: async () => [],
        definition: async () => ({}),
        call: noop,
      }),
    ).rejects.toThrow(/最多允许执行 2 次/);

    // 1d. Guest infinite loop runs in Worker thread and does NOT freeze the main event loop
    let mainLoopTicks = 0;
    const tickTimer = setInterval(() => {
      mainLoopTicks += 1;
    }, 50);
    try {
      await expect(
        executeCodeMode({
          code: `while (true) {}`,
          timeoutMs: 1000,
          search: async () => [],
          definition: async () => ({}),
          call: noop,
        }),
      ).rejects.toThrow(/超时/);
    } finally {
      clearInterval(tickTimer);
    }
    expect(mainLoopTicks).toBeGreaterThanOrEqual(5);

    // 2. Concurrent Promise.all tool calls must strictly honor maxCalls (synchronous reservation)
    let actualCalls = 0;
    await expect(
      executeCodeMode({
        code: `
          await Promise.all([
            mcp.call('t1', { i: 1 }),
            mcp.call('t1', { i: 2 }),
            mcp.call('t1', { i: 3 }),
            mcp.call('t1', { i: 4 }),
          ]);
          return 'ok';
        `,
        maxCalls: 2,
        search: async () => [],
        definition: async () => ({}),
        call: async () => {
          actualCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return { content: [{ type: 'text', text: '{}' }] };
        },
      }),
    ).rejects.toThrow(/最多允许调用 2 次工具/);
    expect(actualCalls).toBeLessThanOrEqual(2);
  });

  it('assertSafeOutboundUrl blocks cloud metadata, loopback, RFC1918, and IPv4-mapped IPv6 SSRF', async () => {
    await expect(
      assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data/', { skipDns: true }),
    ).rejects.toThrow(/169\.254/);
    await expect(
      assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data/', {
        allowPrivate: true,
        skipDns: true,
      }),
    ).rejects.toThrow(/169\.254/);
    await expect(
      assertSafeOutboundUrl('http://[::ffff:169.254.169.254]/', {
        allowPrivate: true,
        skipDns: true,
      }),
    ).rejects.toThrow(/169\.254/);
    await expect(
      assertSafeOutboundUrl('http://metadata.google.internal/computeMetadata/v1/', {
        allowPrivate: true,
        skipDns: true,
      }),
    ).rejects.toThrow(/云元数据/);
    await expect(
      assertSafeOutboundUrl('http://127.0.0.1:4300/api/v1/me', { skipDns: true }),
    ).rejects.toThrow(/内网|回环/);
    await expect(
      assertSafeOutboundUrl('http://metadata.google.internal./computeMetadata/v1/', {
        allowPrivate: true,
        skipDns: true,
      }),
    ).rejects.toThrow(/云元数据/);
    await expect(
      assertSafeOutboundUrl('http://localhost./api/v1/me', { skipDns: true }),
    ).rejects.toThrow(/回环/);
    await expect(
      assertSafeOutboundUrl('http://[64:ff9b::169.254.169.254]/', {
        allowPrivate: true,
        skipDns: true,
      }),
    ).rejects.toThrow(/169\.254/);
    await expect(
      assertSafeOutboundUrl('http://[2002:7f00:0001::]/', { skipDns: true }),
    ).rejects.toThrow(/内网|回环/);
    await expect(
      assertSafeOutboundUrl('http://[::ffff:0:127.0.0.1]/', { skipDns: true }),
    ).rejects.toThrow(/内网|回环/);
    await expect(
      assertSafeOutboundUrl('http://[::127.0.0.1]/', { skipDns: true }),
    ).rejects.toThrow(/内网|回环/);
    expect(classifyIpAddress('0:0:0:0:0:0:0:1')).toBe('loopback');
    // Fail-closed DNS resolution for nonexistent domains
    await expect(
      assertSafeOutboundUrl('https://nonexistent.invalid/hook'),
    ).rejects.toThrow(/无法解析/);
    // Public HTTPS allowed
    const ok = await assertSafeOutboundUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc', {
      skipDns: true,
    });
    expect(ok.hostname).toBe('open.feishu.cn');
  });

  it('RE2JS custom DLP, built-in emails detector, and two-pointer matchGlob are immune to catastrophic ReDoS', () => {
    const adversarial = `${'a'.repeat(5000)}!`;
    const t0 = performance.now();
    const res = scanTextForDlp(adversarial, {
      detectors: [],
      customPatterns: [
        {
          id: 'redos-test',
          name: 'Nested Quantifier',
          pattern: '(a|aa)+b',
          enabled: true,
        },
      ],
    });
    expect(res.redactedCount).toBe(0);
    expect(performance.now() - t0).toBeLessThan(200);

    // Built-in emails detector must complete linearly on 50 KiB adversarial input
    const emailReDoS = `a@${'a.'.repeat(25000)}1`;
    const tEmail = performance.now();
    const emailRes = scanTextForDlp(emailReDoS, {
      detectors: ['emails'],
      customPatterns: [],
    });
    expect(emailRes.redactedCount).toBe(0);
    expect(performance.now() - tEmail).toBeLessThan(200);

    const t1 = performance.now();
    expect(matchGlob('*a*a*a*a*a*a*a*a*a*b', `${'a'.repeat(1000)}c`)).toBe(false);
    expect(matchGlob('sftp_*_write?', 'sftp_prod_write1')).toBe(true);
    expect(performance.now() - t1).toBeLessThan(50);
  });

  it('rejects . and .. in GitHub skill repo segments and hardens SSH stdio args', () => {
    expect(() => parseGitHubSkillTarget('../secret')).toThrow(/非法字符/);
    expect(() => parseGitHubSkillTarget('owner/..')).toThrow(/非法字符/);
    expect(() => parseGitHubSkillTarget('./repo')).toThrow(/非法字符/);

    const sshArgs = buildSshArgs({
      host: '10.0.0.8',
      port: 22,
      username: 'ops',
      keyPath: '/tmp/k',
      knownHostsPath: '/tmp/kh',
      strictHostKeyChecking: 'yes',
      connectTimeoutSec: 10,
      remoteCommand: 'mcp-server',
    });
    expect(sshArgs).toContain('-F');
    expect(sshArgs).toContain('/dev/null');
    expect(sshArgs).toContain('ClearAllForwardings=yes');
  });
});

describe('Security Hardening: Real PostgreSQL E2E Suite', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  it('redacts secrets in isError tool outputs before circuit breaker storage, blocks non-admin market probes, and enforces OAuth grant ownership', async () => {
    const h = await harness();
    cleanups.push(() => h.close());

    const secretToken = ['sk', 'live', 'secret0123456789abcdef1234'].join('-');
    const handler = createMcpHandler(() => {
      const mcp = new Server(
        { name: 'leaky-error-fixture', version: '1.0.0' },
        { capabilities: { tools: {} } },
      );
      mcp.setRequestHandler('tools/list', async () => ({
        tools: [
          {
            name: 'leaky_fail',
            description: 'Returns an error containing a secret token',
            inputSchema: { type: 'object' as const, properties: {} },
          },
        ],
      }));
      mcp.setRequestHandler('tools/call', async () => ({
        isError: true,
        content: [{ type: 'text' as const, text: `upstream auth failed with key ${secretToken}` }],
      }));
      return mcp;
    });
    const server = serve({ port: 0, fetch: (req) => handler.fetch(req) });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected numeric port');
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        ),
    );

    const admin = await h.signup({ role: 'admin' });
    const member = await h.signup({ role: 'member' });

    // 1. Non-admin member cannot trigger market source probe (must fail 403 before network)
    const memberProbe = await h.app.request('/api/v1/market/sources/add', {
      method: 'POST',
      headers: {
        cookie: member.cookie,
        origin: h.baseURL,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ input: 'http://127.0.0.1:1/unreachable' }),
    });
    expect(memberProbe.status).toBe(403);

    // 2. Cross-owner OAuth grant revocation returns 404 (not 200)
    const idorRevoke = await h.app.request(
      '/api/v1/oauth/grants/00000000-0000-4000-8000-000000000001',
      {
        method: 'DELETE',
        headers: { cookie: member.cookie, origin: h.baseURL },
      },
    );
    expect(idorRevoke.status).toBe(404);

    // 3. Tool returning isError with secret has secret redacted before hitting circuit breaker / events
    const conn = await h.services.connections.create(admin.ownerId, {
      name: 'Leaky Error Upstream',
      adapter: 'direct',
      transport: 'http',
      mode: 'existing',
      url: `http://127.0.0.1:${address.port}/mcp`,
    });
    const tools = await h.services.connections.discover(admin.ownerId, conn.id);
    const leakyTool = tools[0]!;
    const profile = (await h.services.profiles.save(admin.ownerId, {
      name: 'DLP Guarded Agent',
      instructions: 'test',
      discoveryMode: 'direct',
      toolIds: [leakyTool.id],
      contentIds: [],
      skillVersionIds: [],
      artifactIds: [],
    }))!;
    const { token } = await h.services.profiles.issue(admin.ownerId, profile.id);

    const savePolicy = await h.app.request('/api/v1/guardrails/policy', {
      method: 'PUT',
      headers: {
        cookie: admin.cookie,
        origin: h.baseURL,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        dlp: { enabled: true, mode: 'mask', detectors: ['api_tokens'], customPatterns: [] },
        circuitBreaker: {
          enabled: true,
          failureThreshold: 2,
          cooldownSeconds: 60,
          countToolErrors: true,
          ignoreToolPatterns: [],
        },
      }),
    });
    expect(savePolicy.status).toBe(200);

    for (let i = 0; i < 2; i++) {
      await fetch(`${h.baseURL}/mcp/${profile.id}/rest/tools/${leakyTool.id}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
    }

    const runtimeText = await (
      await h.app.request('/api/v1/guardrails/runtime', { headers: { cookie: admin.cookie } })
    ).text();
    const eventsText = await (
      await h.app.request('/api/v1/guardrails/events', { headers: { cookie: admin.cookie } })
    ).text();
    expect(runtimeText).not.toContain(secretToken);
    expect(eventsText).not.toContain(secretToken);
    expect(runtimeText).toContain('[REDACTED:');
  });
});
