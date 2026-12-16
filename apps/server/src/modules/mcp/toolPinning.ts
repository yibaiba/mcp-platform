import { digest } from '../../shared/crypto.js';

export type ToolDefinitionDiffField =
  | 'title'
  | 'description'
  | 'inputSchema'
  | 'outputSchema'
  | 'annotations';

export type ToolDefinitionDiffEntry = {
  field: ToolDefinitionDiffField;
  before: unknown;
  after: unknown;
};

const TRACKED_FIELDS: readonly ToolDefinitionDiffField[] = [
  'title',
  'description',
  'inputSchema',
  'outputSchema',
  'annotations',
];

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** Canonical SHA-256 digest of security-relevant MCP tool definition fields. */
export function toolDefinitionHash(definition: Record<string, unknown>): string {
  const tracked: Record<string, unknown> = {
    name: definition.name ?? null,
    title: definition.title ?? null,
    description: definition.description ?? null,
    inputSchema: definition.inputSchema ?? null,
    outputSchema: definition.outputSchema ?? null,
    annotations: definition.annotations ?? null,
  };
  return digest(canonicalJson(tracked));
}

/** Computes a deterministic field-level diff between the last approved and current tool definitions. */
export function diffToolDefinition(
  previous: Record<string, unknown> | null | undefined,
  current: Record<string, unknown>,
): ToolDefinitionDiffEntry[] {
  if (!previous) return [];
  const diffs: ToolDefinitionDiffEntry[] = [];
  for (const field of TRACKED_FIELDS) {
    const before = previous[field] ?? null;
    const after = current[field] ?? null;
    if (canonicalJson(before) !== canonicalJson(after)) {
      diffs.push({ field, before, after });
    }
  }
  return diffs;
}
