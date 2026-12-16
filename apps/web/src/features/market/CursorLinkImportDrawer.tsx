import { useMemo, useState, type FormEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { parseCursorMcpInput, type ParsedCursorServer } from '@platform/contracts';
import { AlertTriangle, Check, Link2, LoaderCircle } from 'lucide-react';
import { api, json, type Device } from '../../lib/api.js';
import { useMe } from '../../lib/me.js';
import { toast } from '../../components/shared/Toast.js';
import { Button } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/badge.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { Feedback, Field } from '../../components/shared/Controls.js';
import { SheetDescription, SheetHeader, SheetTitle } from '../../components/ui/sheet.js';

export function CursorLinkImportDrawer() {
  const queryClient = useQueryClient();
  const hostStdio = Boolean(useMe().data?.hostStdio);
  const devicesQuery = useQuery({
    queryKey: ['devices'],
    queryFn: () => api<Device[]>('/devices'),
  });
  const activeDevices = (devicesQuery.data ?? []).filter((device) => !device.revoked);

  const [rawInput, setRawInput] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [customName, setCustomName] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [adapter, setAdapter] = useState<'direct' | 'device'>('direct');
  const [deviceId, setDeviceId] = useState('');
  const [envOverrides, setEnvOverrides] = useState<Record<string, string>>({});
  const [headerOverrides, setHeaderOverrides] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<Error | null>(null);
  const [outcome, setOutcome] = useState<{
    status: 'connected' | 'saved_error';
    name: string;
    message?: string;
  }>();

  const parsed = useMemo<{ servers: ParsedCursorServer[]; error: string | null }>(() => {
    if (!rawInput.trim()) return { servers: [], error: null };
    try {
      return { servers: parseCursorMcpInput(rawInput), error: null };
    } catch (err) {
      return {
        servers: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [rawInput]);

  const current = parsed.servers[selectedIndex] ?? parsed.servers[0];
  const isStdio = current?.transport === 'stdio';
  const hostAllowed = !isStdio || hostStdio;
  const effectiveAdapter: 'direct' | 'device' = hostAllowed ? adapter : 'device';
  const effectiveDeviceId =
    activeDevices.find((device) => device.id === deviceId)?.id ?? activeDevices[0]?.id ?? '';
  const missingDevice = effectiveAdapter === 'device' && !effectiveDeviceId;

  const resetFormOverrides = () => {
    setSelectedIndex(0);
    setCustomName('');
    setCustomUrl('');
    setEnvOverrides({});
    setHeaderOverrides({});
    setSubmitError(null);
    setOutcome(undefined);
  };

  const handleImport = async (event: FormEvent) => {
    event.preventDefault();
    if (!current) return;
    setBusy(true);
    setSubmitError(null);
    setOutcome(undefined);

    const finalName = (customName || current.name).trim();
    const finalUrl = (customUrl || current.url || '').trim();
    const mergedEnv = Object.fromEntries(
      Object.entries(current.env).map(([k, v]) => [k, envOverrides[k] ?? v]),
    );
    const mergedHeaders = Object.fromEntries(
      Object.entries(current.headers).map(([k, v]) => [k, headerOverrides[k] ?? v]),
    );

    const payload =
      current.transport === 'stdio'
        ? {
            name: finalName,
            adapter: effectiveAdapter,
            deviceId: effectiveAdapter === 'device' ? effectiveDeviceId : undefined,
            transport: 'stdio' as const,
            mode: 'managed' as const,
            command: current.command,
            args: current.args,
            env: mergedEnv,
            ...(current.cwd ? { cwd: current.cwd } : {}),
          }
        : {
            name: finalName,
            adapter: effectiveAdapter,
            deviceId: effectiveAdapter === 'device' ? effectiveDeviceId : undefined,
            transport: current.transport,
            mode: 'existing' as const,
            url: finalUrl,
            headers: mergedHeaders,
          };

    try {
      const created = await api<{ id: string }>('/connections', {
        method: 'POST',
        body: json(payload),
      });
      try {
        await api(`/connections/${created.id}/discover`, { method: 'POST' });
        await queryClient.invalidateQueries({ queryKey: ['connections'] });
        setOutcome({ status: 'connected', name: finalName });
        toast.success(`已导入并连接「${finalName}」`);
      } catch (discoverErr) {
        await queryClient.invalidateQueries({ queryKey: ['connections'] });
        setOutcome({
          status: 'saved_error',
          name: finalName,
          message: discoverErr instanceof Error ? discoverErr.message : String(discoverErr),
        });
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <SheetHeader>
        <SheetTitle className="flex items-center gap-2">
          <Link2 size={18} aria-hidden="true" />
          从 Cursor 链接 / 配置一键导入
        </SheetTitle>
        <SheetDescription>
          在 Cursor 市场（cursor.directory / cursor.com）右键复制「Add to Cursor」按钮链接，或直接粘贴
          mcp.json 配置片段即可自动解析安装。
        </SheetDescription>
      </SheetHeader>

      <Field
        label="粘贴 Cursor 安装链接或 mcp.json"
        hint="支持 cursor://anysphere.cursor-deeplink/mcp/install?...、cursor.com/install-mcp?... 或 JSON 配置。"
      >
        <Textarea
          rows={5}
          spellCheck={false}
          value={rawInput}
          onChange={(event) => {
            setRawInput(event.target.value);
            resetFormOverrides();
          }}
          placeholder="cursor://anysphere.cursor-deeplink/mcp/install?name=context7&config=..."
        />
      </Field>

      {parsed.error ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive"
        >
          {parsed.error}
        </div>
      ) : null}

      <Feedback error={devicesQuery.error ?? submitError} />

      {current ? (
        <form onSubmit={(event) => void handleImport(event)} className="space-y-3 border-t pt-3">
          {parsed.servers.length > 1 ? (
            <Field label={`检测到 ${parsed.servers.length} 个服务，选择要导入的服务`}>
              <SelectControl
                value={String(selectedIndex)}
                onValueChange={(value) => {
                  setSelectedIndex(Number(value));
                  setCustomName('');
                  setCustomUrl('');
                  setEnvOverrides({});
                  setHeaderOverrides({});
                }}
              >
                {parsed.servers.map((srv, idx) => (
                  <SelectItem key={`${srv.name}-${idx}`} value={String(idx)}>
                    {srv.name}（{srv.transport}）
                  </SelectItem>
                ))}
              </SelectControl>
            </Field>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary">解析成功</Badge>
            <Badge variant="outline">
              {current.transport === 'stdio'
                ? '本地进程 (stdio)'
                : current.transport === 'sse'
                  ? '远程 SSE'
                  : '远程 Streamable HTTP'}
            </Badge>
          </div>

          {current.warnings.length > 0 ? (
            <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-300">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              <ul className="m-0 list-disc pl-4">
                {current.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <Field label="连接名称">
            <Input
              value={customName || current.name}
              onChange={(event) => setCustomName(event.target.value)}
              required
            />
          </Field>

          {current.transport === 'stdio' ? (
            <Field label="启动命令与参数（只读预览）">
              <Input
                value={[current.command, ...current.args].filter(Boolean).join(' ')}
                readOnly
                className="font-mono text-xs"
              />
            </Field>
          ) : (
            <Field label="远程 MCP 地址">
              <Input
                type="url"
                value={customUrl || current.url || ''}
                onChange={(event) => setCustomUrl(event.target.value)}
                required
              />
            </Field>
          )}

          <Field
            label="运行位置"
            hint={
              hostAllowed
                ? undefined
                : '本地 stdio 服务需在已配对设备上运行（管理员启用 PLATFORM_STDIO_ENABLED 后可直接在平台运行）。'
            }
          >
            <SelectControl
              value={effectiveAdapter}
              onValueChange={(value) => setAdapter(value as 'direct' | 'device')}
            >
              {hostAllowed ? <SelectItem value="direct">平台服务器</SelectItem> : null}
              <SelectItem value="device">我的本地设备</SelectItem>
            </SelectControl>
          </Field>

          {effectiveAdapter === 'device' ? (
            activeDevices.length ? (
              <Field label="目标设备">
                <SelectControl value={effectiveDeviceId} onValueChange={setDeviceId} required>
                  {activeDevices.map((device) => (
                    <SelectItem key={device.id} value={device.id}>
                      {device.name} · {device.online ? '在线' : '离线'}
                    </SelectItem>
                  ))}
                </SelectControl>
              </Field>
            ) : (
              <p role="status" className="attention text-sm">
                还没有可用设备 ·{' '}
                <Link to="/devices" hash="download-client" className="underline">
                  下载客户端并配对设备
                </Link>
              </p>
            )
          ) : null}

          {Object.entries(current.headers).length > 0 ? (
            <div className="space-y-2 rounded-md border bg-muted/20 p-3">
              <p className="m-0 text-xs font-medium">请求头（可替换为真实 Token）</p>
              {Object.entries(current.headers).map(([key, initialVal]) => (
                <Field key={key} label={key}>
                  <Input
                    value={headerOverrides[key] ?? initialVal}
                    onChange={(event) =>
                      setHeaderOverrides((prev) => ({ ...prev, [key]: event.target.value }))
                    }
                    autoComplete="off"
                  />
                </Field>
              ))}
            </div>
          ) : null}

          {Object.entries(current.env).length > 0 ? (
            <div className="space-y-2 rounded-md border bg-muted/20 p-3">
              <p className="m-0 text-xs font-medium">环境变量（可替换为真实 API Key）</p>
              {Object.entries(current.env).map(([key, initialVal]) => (
                <Field key={key} label={key}>
                  <Input
                    value={envOverrides[key] ?? initialVal}
                    onChange={(event) =>
                      setEnvOverrides((prev) => ({ ...prev, [key]: event.target.value }))
                    }
                    autoComplete="off"
                  />
                </Field>
              ))}
            </div>
          ) : null}

          <div className="pt-1">
            <Button type="submit" disabled={busy || missingDevice}>
              {busy ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : null}
              {busy ? '正在导入并连接…' : '导入并连接'}
            </Button>
          </div>
        </form>
      ) : null}

      {outcome?.status === 'connected' ? (
        <div
          role="status"
          className="space-y-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs"
        >
          <p className="m-0 flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-300">
            <Check size={14} aria-hidden="true" />
            已成功导入并连接「{outcome.name}」
          </p>
          <div className="flex flex-wrap gap-3">
            <Link to="/connections" className="font-medium text-primary hover:underline">
              查看连接和工具 →
            </Link>
            <Link to="/profiles" className="font-medium text-primary hover:underline">
              去分配给 Agent →
            </Link>
          </div>
        </div>
      ) : null}

      {outcome?.status === 'saved_error' ? (
        <div
          role="status"
          className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs"
        >
          <p className="m-0 font-medium text-amber-700 dark:text-amber-300">
            「{outcome.name}」配置已保存，但初始化探测失败
          </p>
          {outcome.message ? <p className="m-0 text-muted-foreground">{outcome.message}</p> : null}
          <Link to="/connections" className="inline-block font-medium text-primary hover:underline">
            前往连接页查看或完成 OAuth 授权 →
          </Link>
        </div>
      ) : null}
    </div>
  );
}
