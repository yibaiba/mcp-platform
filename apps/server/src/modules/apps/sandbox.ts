import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { framePolicy, MAX_APP_FRAME_BYTES, resourceInput } from './sandboxPolicy.js';

export const APP_FRAME_TOKEN_HEADER = 'X-App-Frame-Token';
const DEFAULT_FRAME_TTL_MS = 60_000;
const DEFAULT_MAX_FRAMES = 64;
const DEFAULT_MAX_TOKENS = 256;

export type FrameTokenStore = {
  issue(): string;
  consume(token: string | undefined): boolean;
  close(): void;
};

export function createFrameTokens(
  options: { ttlMs?: number; maxEntries?: number } = {},
): FrameTokenStore {
  const ttlMs = options.ttlMs ?? DEFAULT_FRAME_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_TOKENS;
  const tokens = new Map<string, number>();
  const sweep = (now = Date.now()) => {
    for (const [token, expiresAt] of tokens) if (expiresAt <= now) tokens.delete(token);
  };
  const timer = setInterval(() => sweep(), ttlMs);
  timer.unref();
  return {
    issue() {
      const now = Date.now();
      sweep(now);
      while (tokens.size >= maxEntries) {
        const oldest = tokens.keys().next().value;
        if (oldest === undefined) break;
        tokens.delete(oldest);
      }
      const token = randomBytes(32).toString('base64url');
      tokens.set(token, now + ttlMs);
      return token;
    },
    consume(token) {
      if (!token) return false;
      const now = Date.now();
      sweep(now);
      const expiresAt = tokens.get(token);
      if (!expiresAt || expiresAt <= now) return false;
      tokens.delete(token);
      return true;
    },
    close() {
      clearInterval(timer);
      tokens.clear();
    },
  };
}

// These routes serve only the trusted proxy and one-use sandbox documents.
export function sandboxApp(
  parentOrigins: readonly string[],
  publicOrigin: string,
  basePath = '',
  options: {
    tokens?: FrameTokenStore;
    maxBodyBytes?: number;
    maxFrames?: number;
    frameTtlMs?: number;
  } = {},
) {
  const origin = new URL(publicOrigin).origin;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_APP_FRAME_BYTES;
  const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  const frameTtlMs = options.frameTtlMs ?? DEFAULT_FRAME_TTL_MS;
  const app = new Hono();
  const frames = new Map<string, { resource: z.infer<typeof resourceInput>; expiresAt: number }>();
  const sweepFrames = (now = Date.now()) => {
    for (const [id, entry] of frames) if (entry.expiresAt <= now) frames.delete(id);
  };
  const sweeper = setInterval(() => sweepFrames(), frameTtlMs);
  sweeper.unref();

  app.options('/frames', (c) => {
    if (c.req.header('Origin') !== 'null') return c.text('Invalid origin', 403);
    c.header('Access-Control-Allow-Origin', 'null');
    c.header('Access-Control-Allow-Methods', 'POST');
    c.header('Access-Control-Allow-Headers', `Content-Type, ${APP_FRAME_TOKEN_HEADER}`);
    c.header('Vary', 'Origin');
    return c.body(null, 204);
  });
  app.post('/frames', async (c) => {
    if (c.req.header('Origin') !== 'null') return c.text('Invalid origin', 403);
    c.header('Access-Control-Allow-Origin', 'null');
    c.header('Vary', 'Origin');
    c.header('Cache-Control', 'no-store');
    if (options.tokens && !options.tokens.consume(c.req.header(APP_FRAME_TOKEN_HEADER)))
      return c.text('App frame token required', 401);
    const contentLength = Number(c.req.header('Content-Length'));
    if (Number.isFinite(contentLength) && contentLength > maxBodyBytes)
      return c.text('App frame too large', 413);
    const raw = await readBoundedText(c.req.raw, maxBodyBytes);
    if (raw === null) return c.text('App frame too large', 413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return c.text('Invalid JSON', 400);
    }
    const result = resourceInput.safeParse(parsed);
    if (!result.success) return c.text('Invalid frame payload', 400);
    const now = Date.now();
    sweepFrames(now);
    if (frames.size >= maxFrames) return c.text('Too many pending app frames', 503);
    const id = randomUUID();
    frames.set(id, { resource: result.data, expiresAt: now + frameTtlMs });
    return c.json({ path: `${basePath}/frames/${id}` });
  });
  app.get('/frames/:id', (c) => {
    const now = Date.now();
    sweepFrames(now);
    const entry = frames.get(c.req.param('id'));
    if (!entry || entry.expiresAt <= now) return c.text('App frame ended', 410);
    frames.delete(c.req.param('id'));
    c.header('Content-Security-Policy', framePolicy(entry.resource.csp));
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), clipboard-write=()');
    c.header('Cache-Control', 'no-store');
    return c.html(entry.resource.html);
  });
  app.get('/sandbox', (c) => {
    const parent = c.req.query('parent');
    if (!parent || !parentOrigins.includes(parent)) return c.text('Unrecognized host origin', 403);
    const script = proxyScript(parent, `${origin}${basePath}/frames`);
    const requester = c.req.header('Origin');
    if (requester && parentOrigins.includes(requester)) {
      c.header('Access-Control-Allow-Origin', requester);
      c.header('Vary', 'Origin');
    }
    const hash = createHash('sha256').update(script).digest('base64');
    const policy = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src ${origin}; frame-src ${origin}; base-uri 'none'; form-action 'none'`;
    c.header('Content-Security-Policy', `${policy}; frame-ancestors ${parentOrigins.join(' ')}`);
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), clipboard-write=()');
    c.header('Cache-Control', 'no-store');
    return c.html(
      `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0}</style><script>${script}</script>`,
    );
  });
  return app;
}
async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}
function proxyScript(parentOrigin: string, framesUrl: string) {
  return `(() => {
    const hostOrigin = ${JSON.stringify(parentOrigin)};
    let frame;
    let frameToken;
    const ready = () => window.parent.postMessage({jsonrpc:'2.0', method:'ui/notifications/sandbox-proxy-ready', params:{}}, hostOrigin);
    window.addEventListener('message', async event => {
      try {
      if (event.source === window.parent && event.origin === hostOrigin) {
        if (event.data?.method === 'platform/proxy-check') {
          if (typeof event.data.params?.token === 'string') frameToken = event.data.params.token;
          ready();
          return;
        }
        if (event.data?.method === 'ui/notifications/sandbox-resource-ready') {
          const headers = {'Content-Type':'application/json'};
          if (frameToken) headers[${JSON.stringify(APP_FRAME_TOKEN_HEADER)}] = frameToken;
          frameToken = undefined;
          const response = await fetch(${JSON.stringify(framesUrl)}, {method:'POST', credentials:'omit', headers, body:JSON.stringify(event.data.params)});
          if (!response.ok) throw new Error('App frame creation failed: ' + response.status);
          const {path} = await response.json();
          frame?.remove();
          frame = document.createElement('iframe');
          frame.setAttribute('sandbox', 'allow-scripts allow-forms');
          frame.setAttribute('referrerpolicy','no-referrer');
          frame.src = new URL(path, ${JSON.stringify(framesUrl)}).href;
          document.body.append(frame);
          return;
        }
        frame?.contentWindow?.postMessage(event.data, '*');
        return;
      }
      if (frame && event.source === frame.contentWindow && event.origin === 'null' && !event.data?.method?.startsWith('ui/notifications/sandbox-')) window.parent.postMessage(event.data, hostOrigin);
      } catch (error) {
        window.parent.postMessage({jsonrpc:'2.0',method:'platform/proxy-error',params:{message:String(error)}},hostOrigin);
      }
    });
    ready();
  })();`;
}
