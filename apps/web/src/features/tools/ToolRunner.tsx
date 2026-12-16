import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { InteractionPanel } from '../interactions/InteractionPanel.js';
import { Disclosure } from '../../components/shared/Disclosure.js';
import { Code, Field, Form, value } from '../../components/shared/Controls.js';
import { Textarea } from '../../components/ui/textarea.js';
import { Input } from '../../components/ui/input.js';
import { Button } from '../../components/ui/button.js';
import { Hint } from '../../components/ui/tooltip.js';
import { AlertTriangle, Check, Copy, History } from 'lucide-react';
import { api, json, type Tool } from '../../lib/api.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { toast } from '../../components/shared/Toast.js';
import {
  buildArgumentsFromForm,
  extractSchemaFields,
  seedFormValues,
  ToolArgumentsForm,
} from './ToolArgumentsForm.js';
const AppHost = lazy(() =>
  import('../apps/AppHost.js').then((module) => ({ default: module.AppHost })),
);
export function ToolRunner({
  selected,
  profileId,
  location,
  identity,
}: {
  selected: Tool;
  profileId?: string;
  location: string;
  identity: string;
}) {
  const root = profileId ? `/profiles/${profileId}/agent` : '';
  const schemaFields = useMemo(
    () => extractSchemaFields(selected.definition.inputSchema),
    [selected.definition.inputSchema],
  );
  const [inputMode, setInputMode] = useState<'form' | 'json'>('form');
  const [formValues, setFormValues] = useState<Record<string, string | boolean>>(() =>
    seedFormValues(schemaFields),
  );
  const [rawArgs, setRawArgs] = useState('{}');
  const [result, setResult] = useState<unknown>();
  const [running, setRunning] = useState(false);
  const [copied, setCopied] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const switchMode = (next: 'form' | 'json') => {
    if (next === inputMode) return;
    if (next === 'json') {
      try {
        const built = buildArgumentsFromForm(schemaFields, formValues);
        setRawArgs(JSON.stringify(built, null, 2));
      } catch {
        // Keep partial values by serializing only populated fields cleanly.
        const partial: Record<string, unknown> = {};
        for (const field of schemaFields) {
          const v = formValues[field.name];
          if (field.type === 'boolean' && v === true) partial[field.name] = true;
          else if (typeof v === 'string' && v.trim() !== '') partial[field.name] = v;
        }
        setRawArgs(JSON.stringify(partial, null, 2));
      }
    } else {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          setFormValues(seedFormValues(schemaFields, parsed as Record<string, unknown>));
        }
      } catch {
        // Keep previous form values if raw JSON is incomplete.
      }
    }
    setInputMode(next);
  };
  const appSession = (result as { _meta?: Record<string, unknown> } | undefined)?._meta?.[
    'platform/appSession'
  ];
  const interactionId = (result as { interactionId?: string } | undefined)?.interactionId;
  return (
    <>
      <div className="runner-title">
        <h2 className="truncate">{selected.name}</h2>
        <Hint content={copied ? '已复制' : `复制标识 ${selected.id}`}>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="复制工具标识"
            onClick={() =>
              void copyToClipboard(selected.id)
                .then(() => {
                  setCopied(true);
                  toast.success('工具标识已复制');
                  setTimeout(() => setCopied(false), 1500);
                })
                .catch(() => setCopied(false))
            }
          >
            {copied ? (
              <Check aria-hidden="true" className="copy-done" />
            ) : (
              <Copy aria-hidden="true" />
            )}
          </Button>
        </Hint>
        <Hint content="调用记录">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="查看此工具的调用记录"
            render={<Link to="/activity" search={{ profileId, toolId: selected.id }} />}
          >
            <History aria-hidden="true" />
          </Button>
        </Hint>
      </div>
      <p className="runner-meta">
        {location} · {identity}
      </p>
      {selected.unavailable ? (
        <p className="attention" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <span className="grow">
            {selected.unavailable.message}。现在执行会失败并记入调用记录。
          </span>
        </p>
      ) : null}
      {selected.definition.description ? <p>{selected.definition.description}</p> : null}
      <Disclosure title="定义">
        <h3>参数结构</h3>
        <Code value={selected.definition.inputSchema} />
        <h3>完整定义</h3>
        <Code value={selected.definition} />
      </Disclosure>
      <div className="segmented" role="group" aria-label="参数填写方式">
        <Button
          type="button"
          size="sm"
          variant={inputMode === 'form' ? 'secondary' : 'ghost'}
          aria-pressed={inputMode === 'form'}
          onClick={() => switchMode('form')}
        >
          表单
        </Button>
        <Button
          type="button"
          size="sm"
          variant={inputMode === 'json' ? 'secondary' : 'ghost'}
          aria-pressed={inputMode === 'json'}
          onClick={() => switchMode('json')}
        >
          JSON
        </Button>
      </div>
      <Form
        key={`${selected.id}:${selected.definitionChangedAt ?? ''}`}
        label="执行工具"
        submit={async (data) => {
          const parsedArgs =
            inputMode === 'form'
              ? buildArgumentsFromForm(schemaFields, formValues)
              : JSON.parse(rawArgs);
          controller.current = new AbortController();
          setRunning(true);
          try {
            setResult(
              await api(`${root}/tools/${selected.id}/call`, {
                method: 'POST',
                body: json({
                  arguments: parsedArgs,
                  interactionDeadline: value(data, 'deadline')
                    ? new Date(value(data, 'deadline')).toISOString()
                    : undefined,
                }),
                signal: controller.current.signal,
              }),
            );
          } finally {
            controller.current = null;
            setRunning(false);
          }
        }}
      >
        {inputMode === 'form' ? (
          <ToolArgumentsForm
            fields={schemaFields}
            values={formValues}
            onChange={(name, next) =>
              setFormValues((prev) => ({
                ...prev,
                [name]: next,
              }))
            }
          />
        ) : (
          <Field label="参数（JSON 对象）">
            <Textarea
              name="args"
              value={rawArgs}
              onChange={(event) => setRawArgs(event.target.value)}
              rows={8}
              required
            />
          </Field>
        )}
        <Disclosure keepMounted title="高级">
          <Field label="交互等待截止时间" hint="留空不限制等待用户补充信息的时间。">
            <Input name="deadline" type="datetime-local" />
          </Field>
        </Disclosure>
      </Form>
      {running ? (
        <Button variant="outline" onClick={() => controller.current?.abort()}>
          取消请求
        </Button>
      ) : null}
      {result !== undefined ? (
        <>
          <h3>返回结果</h3>
          <Code value={result} />
          {interactionId ? <InteractionPanel id={interactionId} onResult={setResult} /> : null}
          {typeof appSession === 'string' ? (
            <Suspense fallback={<p>加载 App…</p>}>
              <AppHost key={appSession} sessionId={appSession} />
            </Suspense>
          ) : null}
        </>
      ) : null}
    </>
  );
}
