type JsonSchemaProperty = {
  type?: string | string[];
  title?: string;
  description?: string;
  enum?: unknown[];
  default?: unknown;
  examples?: unknown[];
  example?: unknown;
  format?: string;
  minimum?: number;
  maximum?: number;
  items?: unknown;
};

export type SchemaField = {
  name: string;
  label: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'json';
  rawType?: 'object' | 'array';
  required: boolean;
  description?: string;
  enumValues?: string[];
  defaultValue?: unknown;
  exampleValue?: unknown;
  format?: string;
  minimum?: number;
  maximum?: number;
};

function primaryType(raw: string | string[] | undefined): {
  type: SchemaField['type'];
  rawType?: 'object' | 'array';
} {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const nonNull = list.find((t) => t !== 'null');
  if (nonNull === 'number') return { type: 'number' };
  if (nonNull === 'integer') return { type: 'integer' };
  if (nonNull === 'boolean') return { type: 'boolean' };
  if (nonNull === 'array') return { type: 'json', rawType: 'array' };
  if (nonNull === 'object') return { type: 'json', rawType: 'object' };
  return { type: 'string' };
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
    const kind = primaryType(p.type);
    const exampleValue =
      Array.isArray(p.examples) && p.examples.length > 0 ? p.examples[0] : p.example;
    return {
      name,
      label: p.title ? `${p.title} (${name})` : name,
      type: kind.type,
      rawType: kind.rawType,
      required: requiredSet.has(name),
      description: typeof p.description === 'string' ? p.description : undefined,
      enumValues,
      defaultValue: p.default,
      exampleValue,
      format: typeof p.format === 'string' ? p.format : undefined,
      minimum: typeof p.minimum === 'number' ? p.minimum : undefined,
      maximum: typeof p.maximum === 'number' ? p.maximum : undefined,
    };
  });
}

export function generateSampleArguments(fields: SchemaField[]): Record<string, unknown> {
  const sample: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      sample[field.name] = field.defaultValue;
      continue;
    }
    if (field.exampleValue !== undefined) {
      sample[field.name] = field.exampleValue;
      continue;
    }
    if (field.enumValues?.length) {
      sample[field.name] =
        field.type === 'number' || field.type === 'integer'
          ? Number(field.enumValues[0])
          : field.enumValues[0];
      continue;
    }
    if (field.type === 'boolean') {
      sample[field.name] = false;
    } else if (field.type === 'integer' || field.type === 'number') {
      sample[field.name] = field.minimum !== undefined ? field.minimum : 1;
    } else if (field.type === 'json') {
      sample[field.name] = field.rawType === 'array' ? [] : {};
    } else if (field.format === 'uri' || field.format === 'url') {
      sample[field.name] = 'https://example.com';
    } else if (field.format === 'email') {
      sample[field.name] = 'user@example.com';
    } else if (field.format === 'date') {
      sample[field.name] = '2026-01-01';
    } else if (field.format === 'date-time') {
      sample[field.name] = new Date().toISOString();
    } else {
      sample[field.name] = field.name;
    }
  }
  return sample;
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
