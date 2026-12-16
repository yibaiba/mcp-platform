import { Hono } from 'hono';
import { z } from 'zod';
import { owner, paramId, type ApiEnv } from '../../shared/http.js';
import type { ConnectionService } from '../mcp/connectionService.js';
import type { UpstreamOAuth } from './upstreamOAuth.js';
import type { PiService } from '../pi-runtime/piService.js';
import { withExecution } from '../mcp/executionContext.js';
import { AppError } from '../../shared/errors.js';
import type { ConnectionContext } from '../mcp/adapter.js';
import { finishBrowserAuthorization, oauthCallbackUrl } from './browserFlow.js';
import { assertCredentialManager } from './credentialScope.js';
export function authorizationRoutes(
  deps: {
    connections: ConnectionService;
    oauth: UpstreamOAuth;
    pi: PiService;
    publicUrl: string;
    webOrigin: string;
    changed?: () => Promise<void>;
    authorized?: (ownerId: string, connectionId: string) => Promise<unknown>;
  },
  binding = false,
) {
  const app = new Hono<ApiEnv>();
  const prefix = binding ? '/:id/bindings/:bindingId/oauth' : '/:id/oauth';
  if (binding)
    app.use('/:id/bindings/:bindingId/*', async (c, next) => {
      const id = paramId(c);
      await deps.connections.accessible(owner(c), id);
      const row = (await deps.connections.bindings.list(owner(c), id)).find(
        (item) => item.id === c.req.param('bindingId'),
      );
      if (!row) throw new AppError('NOT_FOUND', '授权绑定不存在', 404);
      await withExecution(
        {
          identity: row.identity,
          ownerId: owner(c),
          bindingIdentity: row.identity,
          entry: 'dashboard',
          sessionId: 'authorization',
          capabilities: {},
        },
        next,
      );
    });
  async function httpContext(ownerId: string, connectionId: string) {
    const context = await deps.connections.context(ownerId, connectionId);
    assertCredentialManager(context);
    if (context.config.transport === 'stdio' || context.config.transport === 'ssh-stdio')
      throw new AppError(
        'OAUTH_NOT_APPLICABLE',
        context.config.transport === 'ssh-stdio'
          ? 'ssh-stdio 使用 SSH 密钥与远端环境变量认证，不使用上游 HTTP OAuth'
          : 'stdio 不使用上游 HTTP OAuth；请通过进程环境变量配置凭证',
      );
    if (context.config.source === 'library')
      throw new AppError('OAUTH_NOT_APPLICABLE', '内容库连接不使用上游 HTTP OAuth');
    if (context.config.source === 'sftp')
      throw new AppError('OAUTH_NOT_APPLICABLE', '内置 SFTP 文件传输连接使用 SSH 密钥认证，不使用上游 HTTP OAuth');
    if (context.config.source === 'openapi')
      throw new AppError(
        'OAUTH_NOT_APPLICABLE',
        'OpenAPI 连接请使用对应认证方案的 OAuth 接口进行授权',
      );
    if (!context.config.url)
      throw new AppError('OAUTH_NOT_APPLICABLE', '当前连接由设备本地解析或未配置远程地址，不使用上游 HTTP OAuth');
    return context;
  }
  async function identityChanged(context: ConnectionContext) {
    await deps.connections.closeBinding(context);
    await deps.connections.bindings.invalidate(context);
    await deps.changed?.();
  }
  app.get(`${prefix}`, async (c) => {
    const context = await httpContext(owner(c), paramId(c));
    if (context.config.adapter === 'pi') {
      const status = (await deps.pi.action(context, { action: 'status' })) as Record<
        string,
        unknown
      >;
      return c.json({ ...status, redirectUrl: oauthCallbackUrl(context, deps.publicUrl) });
    }
    return c.json(await deps.oauth.status(context));
  });
  app.post(`${prefix}/start`, async (c) => {
    const context = await httpContext(owner(c), paramId(c));
    await identityChanged(context);
    return Response.json(
      context.config.adapter === 'pi'
        ? await deps.pi.action(context, { action: 'auth-start' })
        : await deps.oauth.start(context),
    );
  });
  app.post(`${prefix}/discover`, async (c) => {
    await httpContext(owner(c), paramId(c));
    return c.json(await deps.connections.discover(owner(c), paramId(c)));
  });
  app.post(`${prefix}/complete`, async (c) => {
    const context = await httpContext(owner(c), paramId(c));
    const input = z
      .object({ redirectUrl: z.url() })
      .strict()
      .parse(await c.req.json());
    if (context.config.adapter === 'pi') {
      const result = await deps.pi.action(context, { action: 'auth-complete', args: input });
      await identityChanged(context);
      await deps.authorized?.(context.ownerId, context.id);
      return Response.json(result);
    }
    const url = new URL(input.redirectUrl);
    if (url.origin + url.pathname !== deps.oauth.provider(context).redirectUrl)
      return c.json({ error: '回调地址不匹配' }, 400);
    await deps.oauth.complete(context, {
      code: url.searchParams.get('code') ?? '',
      state: url.searchParams.get('state') ?? '',
      issuer: url.searchParams.get('iss') ?? undefined,
    });
    await identityChanged(context);
    await deps.authorized?.(context.ownerId, context.id);
    return c.json({ authorized: true });
  });
  app.get(`${prefix}/callback`, async (c) => {
    const context = await httpContext(owner(c), paramId(c));
    const input = z
      .object({ code: z.string().min(1), state: z.string().min(1), iss: z.string().optional() })
      .transform((v) => ({ code: v.code, state: v.state, issuer: v.iss }))
      .parse(c.req.query());
    if (context.config.adapter === 'pi') {
      const redirect = new URL(oauthCallbackUrl(context, deps.publicUrl));
      redirect.search = new URL(c.req.url).search;
      await deps.pi.action(context, {
        action: 'auth-complete',
        args: { redirectUrl: redirect.href },
      });
    } else {
      await deps.oauth.complete(context, input);
    }
    await identityChanged(context);
    await deps.authorized?.(context.ownerId, context.id);
    return finishBrowserAuthorization({
      context,
      connections: deps.connections,
      webOrigin: deps.webOrigin,
    });
  });
  app.delete(`${prefix}`, async (c) => {
    const context = await httpContext(owner(c), paramId(c));
    await deps.connections.closeBinding(context);
    const result =
      context.config.adapter === 'pi'
        ? await deps.pi.action(context, { action: 'logout' })
        : await deps.oauth.revoke(context);
    await deps.connections.bindings.invalidate(context);
    await deps.changed?.();
    return Response.json(result);
  });
  return app;
}
