import type { LocalBinding, LocalRequest, LocalResource, LocalState } from '@platform/contracts';
export type Inventory = LocalState & {
  bindings?: (LocalBinding & { localContent?: LocalBinding['content'] })[];
  platformOperations?: {
    id: string;
    action: string;
    phase: string;
    error: string | null;
    createdAt: string;
  }[];
};
export type ManagementApi = {
  remote: boolean;
  load: () => Promise<Inventory>;
  request: (input: LocalRequest) => Promise<unknown>;
  versions?: (resource: LocalResource) => Promise<{ id: string; label: string }[]>;
  version?: (id: string) => Promise<Record<string, string>>;
  sync?: () => Promise<unknown>;
  binding?: (
    binding: LocalBinding,
    input: { action: string; content?: unknown; choice?: string; confirm?: boolean },
  ) => Promise<unknown>;
};
export function localApi(csrf: string): ManagementApi {
  const request = async <T = unknown>(input: LocalRequest): Promise<T> => {
    const response = await fetch('/local-api/v1/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify(input),
    });
    const raw = await response.text();
    let result: Record<string, unknown> = {};
    if (raw) {
      try {
        result = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        throw new Error(`请求失败 (${response.status})`);
      }
    }
    if (!response.ok || ['failed', 'conflict', 'interrupted'].includes(String(result.phase ?? '')))
      throw new Error(
        typeof result.error === 'string' ? result.error : `请求失败 (${response.status})`,
      );
    return result as T;
  };
  return {
    remote: false,
    request,
    load: () => request<Inventory>({ action: 'state' }),
    versions: async (resource) => {
      const state = await request<LocalState>({ action: 'state' });
      return Object.values(state.operations)
        .filter((op) => op.resourceId === resource.id && op.backup && op.action !== 'delete')
        .map((op) => ({
          id: op.id,
          label: `${new Date(op.createdAt).toLocaleString()} · 修改前副本`,
        }));
    },
    version: (id) => request<Record<string, string>>({ action: 'backup', id }),
  };
}

export function operationResult<T>(value: T): T {
  if (
    value &&
    typeof value === 'object' &&
    'phase' in value &&
    ['failed', 'conflict', 'interrupted'].includes(String(value.phase))
  ) {
    throw new Error('error' in value ? String(value.error) : `操作未完成：${String(value.phase)}`);
  }
  return value;
}
