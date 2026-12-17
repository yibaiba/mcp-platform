import { Link } from '@tanstack/react-router';
import { Card } from '../../components/ui/card.js';
import { useQuery } from '@tanstack/react-query';
import { api, json } from '../../lib/api.js';
import { PageHeader } from '../../components/shared/PageHeader.js';
import { Action, Code, Feedback, ListSkeleton } from '../../components/shared/Controls.js';
import { Disclosure } from '../../components/shared/Disclosure.js';

type ConsentDetails = {
  clientName: string;
  redirectUri: string;
  profile: { id: string; name: string };
  tools: { name: string; description?: string; unavailable: boolean }[];
};
function parseRedirectMeta(raw?: string) {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
    return {
      href: raw,
      origin: parsed.origin === 'null' ? `${parsed.protocol}//${parsed.host}` : parsed.origin,
      isLoopback,
      isHttp: parsed.protocol === 'http:' || parsed.protocol === 'https:',
    };
  } catch {
    return null;
  }
}

export default function ConsentPage() {
  const search = window.location.search;
  const input = Object.fromEntries(new URLSearchParams(search));
  const details = useQuery({
    queryKey: ['oauth-consent', search],
    queryFn: () => api<ConsentDetails>(`/oauth/consent${search}`),
  });
  const data = details.data;
  const redirectMeta = parseRedirectMeta(data?.redirectUri);
  return (
    <>
      <PageHeader title="授权确认" />
      <Card className="panel padded">
        <h2>允许「{data?.clientName ?? '客户端'}」接入 Agent</h2>
        <Feedback error={details.error} />
        {details.isPending ? <ListSkeleton rows={3} /> : null}
        {data ? (
          <>
            <p>
              授权后，「{data.clientName}」可以调用 Agent「{data.profile.name}
              」当前及以后获准的工具。随时可在「服务授权」页面撤销。
            </p>
            <div className="rounded-md border border-border/70 bg-muted/40 px-3 py-2 text-xs">
              <div className="font-medium text-foreground">
                授权完成后将跳转至回调地址：<code>{redirectMeta?.origin ?? data.redirectUri}</code>
              </div>
              <div className="mt-1 break-all text-muted-foreground">
                完整回调：<code>{data.redirectUri}</code>
              </div>
              {redirectMeta && redirectMeta.isHttp && !redirectMeta.isLoopback ? (
                <div className="mt-1 font-medium text-amber-600 dark:text-amber-400">
                  注意：该回调地址指向外部远端域名，请确认这是您信任的客户端后再点击允许。
                </div>
              ) : null}
            </div>
            <h3 className="text-sm">现在可用的 {data.tools.length} 个工具</h3>
            {data.tools.length ? (
              <ul className="consent-tools">
                {data.tools.map((tool) => (
                  <li key={tool.name}>
                    <code>{tool.name}</code>
                    {tool.unavailable ? <small>（暂不可用）</small> : null}
                    {tool.description ? <small> · {tool.description}</small> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">这个 Agent 还没有获准的工具。</p>
            )}
          </>
        ) : null}
        <Disclosure title="技术详情">
          <Code
            value={{
              clientId: input.client_id,
              redirectUri: data?.redirectUri ?? input.redirect_uri,
              resource: input.resource,
              scope: input.scope ?? 'mcp',
            }}
          />
        </Disclosure>
        <Action
          disabled={!data || details.isPending || details.isError}
          action={async () => {
            const result = await api<{ redirect: string }>('/oauth/consent', {
              method: 'POST',
              body: json(input),
            });
            const target = new URL(result.redirect);
            if (['javascript:', 'data:', 'vbscript:', 'file:'].includes(target.protocol)) {
              throw new Error('回调地址协议不安全，已阻止跳转');
            }
            window.location.assign(result.redirect);
          }}
        >
          允许并返回客户端
        </Action>
        <Link className="cancel-link" to="/">
          取消授权
        </Link>
      </Card>
    </>
  );
}
