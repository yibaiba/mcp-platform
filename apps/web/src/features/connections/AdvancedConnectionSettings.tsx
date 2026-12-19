import { useContext, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { Connection } from '../../lib/api.js';
import { Field } from '../../components/shared/Controls.js';
import { FormChanges } from '../../components/shared/formChanges.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../components/ui/collapsible.js';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { CheckChoice } from '../../components/shared/CheckChoice.js';
import { Disclosure } from '../../components/shared/Disclosure.js';

const IDLE_PRESETS = [
  { label: '5 分钟', seconds: '300' },
  { label: '15 分钟', seconds: '900' },
  { label: '关闭', seconds: '' },
] as const;

export function AdvancedConnectionSettings({ connection }: { connection: Connection }) {
  const formChanged = useContext(FormChanges);
  const [startup, setStartup] = useState(connection.lifecycle?.startup ?? 'eager');
  const [idleSec, setIdleSec] = useState(
    connection.lifecycle?.idleTimeoutMs ? String(connection.lifecycle.idleTimeoutMs / 1000) : '',
  );
  const [healthEnabled, setHealthEnabled] = useState(Boolean(connection.health?.enabled));
  const [recoverEnabled, setRecoverEnabled] = useState(Boolean(connection.health?.recover));
  const [renewEnabled, setRenewEnabled] = useState(
    Boolean(connection.requestOptions?.resetTimeoutOnProgress),
  );
  const [connectTimeout, setConnectTimeout] = useState(
    String((connection.connectTimeoutMs ?? 60000) / 1000),
  );
  const [requestTimeout, setRequestTimeout] = useState(
    String((connection.requestOptions?.timeoutMs ?? 60000) / 1000),
  );
  const [totalTimeout, setTotalTimeout] = useState(
    connection.requestOptions?.maxTotalTimeoutMs
      ? String(connection.requestOptions.maxTotalTimeoutMs / 1000)
      : '',
  );
  const [grace, setGrace] = useState(String((connection.lifecycle?.shutdownGraceMs ?? 5000) / 1000));
  const [forwardHeaders, setForwardHeaders] = useState(connection.forwardHeaders?.join(', ') ?? '');

  const forwardCount = forwardHeaders
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean).length;
  const hasCustomTimeouts =
    connectTimeout !== '60' ||
    requestTimeout !== '60' ||
    Boolean(totalTimeout.trim()) ||
    grace !== '5' ||
    renewEnabled;

  const activeOverrides: string[] = [];
  if (startup === 'on-demand') activeOverrides.push('按需唤醒');
  if (idleSec.trim()) activeOverrides.push(`闲置 ${idleSec.trim()}s 休眠`);
  if (healthEnabled) activeOverrides.push('健康检查');
  if (recoverEnabled) activeOverrides.push('自动恢复');
  if (hasCustomTimeouts) activeOverrides.push('自定义超时');
  if (forwardCount > 0) activeOverrides.push(`转发 ${forwardCount} 个请求头`);

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-muted/20 px-3 py-2 text-xs">
        <span className="font-medium text-muted-foreground">当前生效项：</span>
        {activeOverrides.length > 0 ? (
          activeOverrides.map((item) => (
            <Badge key={item} variant="secondary" className="font-normal">
              {item}
            </Badge>
          ))
        ) : (
          <span className="text-muted-foreground">全部使用推荐默认值</span>
        )}
      </div>

      <div className="form-grid">
        <Field label="启动方式" hint="按需唤醒在首次工具调用时启动上游，降低空闲资源占用。">
          <SelectControl name="startup" value={startup} onValueChange={setStartup}>
            <SelectItem value="eager">保持现有连接行为</SelectItem>
            <SelectItem value="on-demand">按需唤醒</SelectItem>
          </SelectControl>
        </Field>
        <div className="space-y-1.5">
          <Field
            label="闲置休眠（秒，留空关闭）"
            hint="Scale-to-Zero：无活动超过此时长自动休眠释放进程与内存，下次调用时自动唤醒。"
          >
            <Input
              name="idle"
              type="number"
              min="1"
              placeholder="例如：300"
              value={idleSec}
              onChange={(event) => setIdleSec(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap gap-1.5">
            {IDLE_PRESETS.map((preset) => (
              <Button
                key={preset.label}
                type="button"
                size="xs"
                variant={idleSec === preset.seconds ? 'secondary' : 'outline'}
                onClick={() => {
                  setIdleSec(preset.seconds);
                  formChanged?.();
                }}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        </div>
      </div>

      <Collapsible
        defaultOpen={healthEnabled || recoverEnabled}
        className="rounded-md border border-border/70 px-3 py-2"
      >
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              className="group flex h-auto w-full items-center justify-between gap-2 px-0 py-1 text-left"
            />
          }
        >
          <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
            <ChevronDown
              className="size-4 -rotate-90 text-muted-foreground transition-transform group-data-panel-open:rotate-0"
              aria-hidden="true"
            />
            健康检查与自动恢复
          </span>
          <Badge variant={healthEnabled || recoverEnabled ? 'secondary' : 'outline'} className="font-normal">
            {healthEnabled && recoverEnabled
              ? '检查 + 自动恢复'
              : healthEnabled
                ? '仅健康检查'
                : recoverEnabled
                  ? '仅自动恢复'
                  : '未开启'}
          </Badge>
        </CollapsibleTrigger>
        <CollapsibleContent keepMounted className="grid gap-3 pt-3 data-closed:hidden">
          <CheckChoice
            name="health"
            value="true"
            checked={healthEnabled}
            onCheckedChange={setHealthEnabled}
          >
            启用健康检查
          </CheckChoice>
          <CheckChoice
            name="recover"
            value="true"
            checked={recoverEnabled}
            onCheckedChange={setRecoverEnabled}
          >
            首次连接失败或断线后自动恢复连接（不重放工具）
          </CheckChoice>
          <div className="form-grid">
            <Field label="健康检查间隔（秒）">
              <Input
                name="interval"
                type="number"
                min="1"
                defaultValue={(connection.health?.intervalMs ?? 60000) / 1000}
                required
              />
            </Field>
            <Field label="探测超时（秒）">
              <Input
                name="timeout"
                type="number"
                min="1"
                defaultValue={(connection.health?.timeoutMs ?? 5000) / 1000}
                required
              />
            </Field>
            <Field label="恢复初始间隔（秒）">
              <Input
                name="recoverInitial"
                type="number"
                min="1"
                defaultValue={(connection.health?.initialIntervalMs ?? 5000) / 1000}
                required
              />
            </Field>
            <Field label="恢复最大间隔（秒）" hint="失败后间隔倍增，并加入 20% 随机抖动。">
              <Input
                name="recoverMax"
                type="number"
                min="1"
                defaultValue={(connection.health?.maxIntervalMs ?? 300000) / 1000}
                required
              />
            </Field>
          </div>
        </CollapsibleContent>
      </Collapsible>

      <Collapsible
        defaultOpen={hasCustomTimeouts || forwardCount > 0}
        className="rounded-md border border-border/70 px-3 py-2"
      >
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              className="group flex h-auto w-full items-center justify-between gap-2 px-0 py-1 text-left"
            />
          }
        >
          <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
            <ChevronDown
              className="size-4 -rotate-90 text-muted-foreground transition-transform group-data-panel-open:rotate-0"
              aria-hidden="true"
            />
            超时与请求头转发
          </span>
          <Badge variant={hasCustomTimeouts || forwardCount > 0 ? 'secondary' : 'outline'} className="font-normal">
            {hasCustomTimeouts || forwardCount > 0 ? '已自定义' : '默认值'}
          </Badge>
        </CollapsibleTrigger>
        <CollapsibleContent keepMounted className="grid gap-3 pt-3 data-closed:hidden">
          <div className="form-grid">
            <Field label="连接初始化超时（秒）">
              <Input
                name="connectTimeout"
                type="number"
                min="1"
                value={connectTimeout}
                onChange={(event) => setConnectTimeout(event.target.value)}
                required
              />
            </Field>
            <Field label="单次执行等待（秒）">
              <Input
                name="requestTimeout"
                type="number"
                min="1"
                value={requestTimeout}
                onChange={(event) => setRequestTimeout(event.target.value)}
                required
              />
            </Field>
            <Field
              label="最长总执行时间（秒）"
              hint="开启进度续期时必填，不能小于单次等待；等待回答不计入执行时间。"
            >
              <Input
                name="totalTimeout"
                type="number"
                min="1"
                value={totalTimeout}
                onChange={(event) => setTotalTimeout(event.target.value)}
              />
            </Field>
            <Field label="进程退出宽限期（秒）">
              <Input
                name="grace"
                type="number"
                min="0"
                value={grace}
                onChange={(event) => setGrace(event.target.value)}
                required
              />
            </Field>
          </div>
          <CheckChoice
            name="renew"
            value="true"
            checked={renewEnabled}
            onCheckedChange={setRenewEnabled}
          >
            有效进度延长等待时间
          </CheckChoice>
          <Field
            label="动态转发请求头"
            hint="逗号分隔；平台 Cookie、Authorization 及协议控制头禁止转发。"
          >
            <Input
              name="forwardHeaders"
              value={forwardHeaders}
              onChange={(event) => setForwardHeaders(event.target.value)}
            />
          </Field>
        </CollapsibleContent>
      </Collapsible>

      <Disclosure keepMounted title="开发者选项：其他连接字段（JSON 增量）">
        <Field
          label="其他连接字段（JSON 增量）"
          hint="可选。用于 oauth 等表单没有的字段；地址、命令、参数、请求头和环境变量请用上方表单。未填写的字段保留原值。"
        >
          <Textarea name="patch" defaultValue="{}" rows={5} />
        </Field>
      </Disclosure>
    </div>
  );
}
