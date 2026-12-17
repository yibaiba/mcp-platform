export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    credentials: 'include',
    ...options,
    headers: {
      ...(options?.body && typeof options.body === 'string'
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...options?.headers,
    },
  });
  const raw = await response.text();
  let value: unknown;
  if (raw) {
    try {
      value = JSON.parse(raw);
    } catch {
      if (!response.ok) throw new ApiError(`请求失败 (${response.status})`, response.status);
      throw new ApiError('服务返回了非 JSON 响应', response.status);
    }
  }
  if (!response.ok) {
    const obj = value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
    const nestedError =
      obj?.error && typeof obj.error === 'object'
        ? (obj.error as { message?: unknown }).message
        : obj?.error;
    const message =
      (typeof nestedError === 'string' && nestedError) ||
      (typeof obj?.message === 'string' && obj.message) ||
      `请求失败 (${response.status})`;
    throw new ApiError(
      message,
      response.status,
      typeof obj?.code === 'string' ? obj.code : undefined,
    );
  }
  return value as T;
}
/** Carries the HTTP status so screens can tell permission failures from other errors. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
export const isForbidden = (error: unknown) =>
  error instanceof ApiError && (error.status === 403 || error.code === 'ADMIN_REQUIRED');
export const json = (value: unknown) => JSON.stringify(value);
export type Device = {
  id: string;
  name: string;
  online: boolean;
  revoked: boolean;
  pairingRequired: boolean;
  credentialVersion: number;
  os: string | null;
  hostname: string | null;
  version: string | null;
  lastSeen: string | null;
  services: { id: string; status: string; error?: string }[];
};
/** A connection another account shared with me (`GET /shares`). */
export type IncomingShare = {
  id: string;
  connectionId: string;
  name: string;
  credentialMode: 'independent' | 'owner';
  status: string;
  error?: string | null;
  pendingReason?: string | null;
};
export type Connection = {
  /** User-set English tool-name prefix; null/absent uses the name-derived one. */
  toolPrefix?: string | null;
  presetId?: string;
  revision: number;
  identityMode?: string;
  pinToolDefinitions?: boolean;
  sessions?: string[];
  lifecycle?: { startup: string; idleTimeoutMs?: number; shutdownGraceMs: number };
  health?: {
    enabled: boolean;
    intervalMs: number;
    timeoutMs: number;
    recover: boolean;
    initialIntervalMs?: number;
    maxIntervalMs?: number;
  };
  connectTimeoutMs?: number;
  requestOptions?: {
    timeoutMs: number;
    resetTimeoutOnProgress: boolean;
    maxTotalTimeoutMs?: number;
  };
  recovery?: {
    sessionId?: string;
    status: string;
    attempts: number;
    nextAt?: string;
    error?: string;
  }[];
  forwardHeaders?: string[];
  source?: string;
  id: string;
  name: string;
  adapter: string;
  transport: string;
  mode: string;
  deviceId: string | null;
  deviceResourceId?: string;
  /** The connection's device is offline, so its tools cannot run until the connector is back. */
  deviceOffline?: boolean;
  status: string;
  error: string | null;
  url?: string;
  /** The stored URL has a query string; it is hidden here because it may carry credentials. */
  urlHasQuery?: boolean;
  command?: string;
  /** Sensitive arguments come back as `hiddenArgument`; saving the placeholder keeps the value. */
  args?: string[];
  cwd?: string;
  ssh?: {
    host: string;
    port: number;
    username: string;
    hasPrivateKey: boolean;
    knownHost?: string;
    trustFirstUse: boolean;
  };
  sftp?: {
    host: string;
    port: number;
    username: string;
    hasPrivateKey: boolean;
    knownHost?: string;
    trustFirstUse: boolean;
    rootDir: string;
    readOnly: boolean;
    maxFileBytes: number;
  };
  protocolVersion?: string | null;
  capabilities?: Record<string, unknown>;
  registry?: {
    provider: string;
    serverName: string;
    version: string;
    distribution: string;
    index: number;
    identifier?: string;
    packageVersion?: string;
  };
};
export type Tool = {
  id: string;
  name: string;
  connectionId: string;
  /** The name MCP clients see in tools/list (`prefix__tool` by default). */
  exposedName?: string;
  /** Present when the tool's connection or device is down; Agents do not see it in tools/list. */
  unavailable?: { code: string; message: string };
  definitionHash?: string | null;
  approvedDefinitionHash?: string | null;
  previousDefinition?: Record<string, unknown> | null;
  definitionChangedAt?: string | null;
  definition: {
    description?: string;
    inputSchema: unknown;
    outputSchema?: unknown;
    [key: string]: unknown;
  };
};
export type ContentEntry = {
  id: string;
  connectionId: string;
  kind: 'prompt' | 'resource' | 'template';
  name: string;
  locator: string;
  definition: {
    description?: string;
    arguments?: { name: string; description?: string; required?: boolean }[];
    [key: string]: unknown;
  };
};
export type Profile = {
  discoveryMode: 'direct' | 'search' | 'code';
  searchOptions: import('@platform/contracts').SearchOptions;
  resultPresentation: import('@platform/contracts').ResultPresentation;
  pinnedTools: string[];
  embedding: import('@platform/contracts').EmbeddingConfig | null;
  deploymentState: string;
  catalog: import('@platform/contracts').CatalogOptions;
  revision: number;
  requestable: { toolIds: string[]; contentIds: string[]; artifactIds: string[] };
  connectionIdentities: Record<string, string>;
  instructions?: string;
  id: string;
  name: string;
  toolIds: string[];
  contentIds: string[];
  skillVersionIds: string[];
  artifactIds: string[];
};
export type Skill = {
  id: string;
  name: string;
  digest: string;
  source: string;
  revision: string | null;
  createdAt: string;
  dependencies: string[];
  usedByProfiles?: { id: string; name: string }[];
};
export type Artifact = {
  id: string;
  name: string;
  sha256: string;
  size: number;
  createdAt: string;
};
export type Call = {
  profileId?: string;
  taskId?: string;
  bindingId?: string;
  credentialId?: string;
  entry?: string;
  phase?: string;
  correlationId?: string;
  revision: number;
  id: string;
  toolId: string;
  adapter: string;
  connectionId: string;
  deviceId: string | null;
  status: string;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
};

export type ContextFootprint = {
  encoding: string;
  estimated: boolean;
  billing: boolean;
  mode?: 'direct' | 'search' | 'code';
  strategy?: 'lexical' | 'exact' | 'hnsw';
  full: { tools: number; tokens: number };
  exposed: { tools: number; tokens: number };
  savedTokens?: number;
  savedPercent?: number;
};

export type PendingToolReview = {
  id: string;
  connectionId: string;
  connectionName: string;
  pinToolDefinitions: boolean;
  name: string;
  definition: Record<string, unknown>;
  previousDefinition: Record<string, unknown> | null;
  definitionHash: string;
  approvedDefinitionHash: string | null;
  definitionChangedAt: string;
  diff: {
    field: 'title' | 'description' | 'inputSchema' | 'outputSchema' | 'annotations';
    before: unknown;
    after: unknown;
  }[];
};

export const profileUpdate = (profile: Profile, patch: Partial<Profile>) => ({
  name: profile.name,
  instructions: profile.instructions,
  toolIds: profile.toolIds,
  contentIds: profile.contentIds,
  skillVersionIds: profile.skillVersionIds,
  artifactIds: profile.artifactIds,
  revision: profile.revision,
  requestable: profile.requestable,
  connectionIdentities: profile.connectionIdentities,
  ...patch,
});
