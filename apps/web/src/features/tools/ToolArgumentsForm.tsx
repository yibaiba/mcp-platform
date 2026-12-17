import { useMemo } from 'react';
import { Input } from '../../components/ui/input.js';
import { Textarea } from '../../components/ui/textarea.js';
import { SelectControl } from '../../components/shared/SelectControl.js';
import { SelectItem } from '../../components/ui/select.js';
import { CheckChoice } from '../../components/shared/CheckChoice.js';
import { Field } from '../../components/shared/Controls.js';
import type { SchemaField } from './toolSchema.js';

export {
  buildArgumentsFromForm,
  extractSchemaFields,
  generateSampleArguments,
  seedFormValues,
  type SchemaField,
} from './toolSchema.js';

function fieldTypeTag(field: SchemaField) {
  if (field.enumValues?.length) return 'enum';
  if (field.type === 'json') return field.rawType ?? 'json';
  return field.type;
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
        const label = `${field.label}${field.required ? ' *' : ''} [${fieldTypeTag(field)}]`;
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
                placeholder={field.rawType === 'array' ? '[]' : '{}'}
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
              min={field.minimum}
              max={field.maximum}
              placeholder={
                field.exampleValue !== undefined
                  ? String(field.exampleValue)
                  : field.format
                    ? `格式：${field.format}`
                    : undefined
              }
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
