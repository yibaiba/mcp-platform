import { useMemo } from 'react';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { CheckChoice } from '../../components/shared/CheckChoice.js';
import { Field } from '../../components/shared/Controls.js';

type JsonSchemaProperty = {
  type?: string | string[];
  title?: string;
  description?: string;
  enum?: unknown[];
  default?: unknown;
};

export type SchemaField = {
  name: string;
  label: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'json';
  required: boolean;
  description?: string;
  enumValues?: string[];
  defaultValue?: unknown;
};

function primaryType(raw: string | string[] | undefined): SchemaField['type'] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const nonNull = list.find((t) => t !== 'null');
  if (nonNull === 'number') return 'number';
  if (nonNull === 'integer') return 'integer';
  if (nonNull === 'boolean') return 'boolean';
  if (nonNull === 'object' || nonNull === 'array') return 'json';
  return 'string';
}

export function extractSchemaFields(inputSchema: unknown): SchemaField[] {
  if (!inputSchema || typeof inputSchema !== 'object') return [];
  const schema = inputSchema as {
    properties?: Record<string, JsonSchemaProperty>;
    required?: unknown[];
  };
  if (!schema.properties || typeof schema.properties !== 'object') return [];
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );
  return Object.entries(schema.properties).map(([name, prop]) => {
    const p = prop && typeof prop === 'object' ? prop : {};
    const enumValues =
      Array.isArray(p.enum) && p.enum.every((v) => typeof v === 'string' || typeof v === 'number')
        ? p.enum.map(String)
        : undefined;
    return {
      name,
      label: p.title ? `${p.title} (${name})` : name,
      type: primaryType(p.type),
      required: requiredSet.has(name),
      description: typeof p.description === 'string' ? p.description : undefined,
      enumValues,
      defaultValue: p.default,
    };
  });
}

export function buildArgumentsFromForm(
  fields: SchemaField[],
  values: Record<string, string | boolean>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (field.type === 'boolean') {
      if (raw === true || field.required) out[field.name] = Boolean(raw);
      continue;
    }
    const text = typeof raw === 'string' ? raw : '';
    if (text.trim() === '') {
      if (field.required) throw new Error(`请填写必填参数「${field.name}」`);
      continue;
    }
    if (field.type === 'number' || field.type === 'integer') {
      const num = Number(text);
      if (!Number.isFinite(num)) throw new Error(`参数「${field.name}」需要合法数字`);
      if (field.type === 'integer' && !Number.isInteger(num)) {
        throw new Error(`参数「${field.name}」需要整数`);
      }
      out[field.name] = num;
    } else if (field.type === 'json') {
      try {
        out[field.name] = JSON.parse(text);
      } catch {
        throw new Error(`参数「${field.name}」不是合法 JSON`);
      }
    } else {
      out[field.name] = text;
    }
  }
  return out;
}

export function seedFormValues(
  fields: SchemaField[],
  existing?: Record<string, unknown>,
): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const field of fields) {
    const source = existing && field.name in existing ? existing[field.name] : field.defaultValue;
    if (field.type === 'boolean') {
      values[field.name] = Boolean(source);
    } else if (source === undefined || source === null) {
      values[field.name] = '';
    } else if (field.type === 'json') {
      values[field.name] = typeof source === 'string' ? source : JSON.stringify(source, null, 2);
    } else {
      values[field.name] = String(source);
    }
  }
  return values;
}

export function ToolArgumentsForm({
  fields,
  values,
  onChange,
}: {
  fields: SchemaField[];
  values: Record<string, string | boolean>;
  onChange: (name: string, next: string | boolean) => void;
}) {
  const list = useMemo(() => fields, [fields]);
  if (!list.length) {
    return <p className="text-sm text-muted-foreground">此工具无需参数，可直接执行。</p>;
  }
  return (
    <div className="grid gap-3">
      {list.map((field) => {
        const label = field.required ? `${field.label} *` : field.label;
        if (field.type === 'boolean') {
          return (
            <div key={field.name} className="space-y-1">
              <CheckChoice
                name={`arg_${field.name}`}
                value="true"
                checked={Boolean(values[field.name])}
                onCheckedChange={(checked) => onChange(field.name, Boolean(checked))}
              >
                {label}
              </CheckChoice>
              {field.description ? (
                <p className="m-0 pl-6 text-xs text-muted-foreground">{field.description}</p>
              ) : null}
            </div>
          );
        }
        const text = typeof values[field.name] === 'string' ? (values[field.name] as string) : '';
        if (field.enumValues?.length) {
          return (
            <Field key={field.name} label={label} hint={field.description}>
              <SelectControl
                value={text}
                onValueChange={(next) => onChange(field.name, next)}
                required={field.required}
              >
                {!field.required ? <SelectItem value="">（不传）</SelectItem> : null}
                {field.enumValues.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectControl>
            </Field>
          );
        }
        if (field.type === 'json') {
          return (
            <Field key={field.name} label={label} hint={field.description ?? 'JSON 对象或数组'}>
              <Textarea
                rows={3}
                required={field.required}
                value={text}
                placeholder="{}"
                onChange={(event) => onChange(field.name, event.target.value)}
              />
            </Field>
          );
        }
        return (
          <Field key={field.name} label={label} hint={field.description}>
            <Input
              type={field.type === 'number' || field.type === 'integer' ? 'number' : 'text'}
              step={field.type === 'number' ? 'any' : field.type === 'integer' ? '1' : undefined}
              required={field.required}
              value={text}
              onChange={(event) => onChange(field.name, event.target.value)}
            />
          </Field>
        );
      })}
    </div>
  );
}
