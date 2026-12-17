import { randomUUID } from 'node:crypto';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/server';

const SSE_KEEPALIVE_MS = 25_000;
const encoder = new TextEncoder();

/**
 * Web-Standard MCP Legacy HTTP+SSE Server Transport (MCP spec 2024-11-05).
 * Enables legacy SSE clients (Dify, FastGPT, n8n, older Cherry Studio / Cline)
 * to connect via `GET /mcp/:profileId/sse` and send JSON-RPC messages via
 * `POST /mcp/:profileId/messages?sessionId=<id>`.
 */
export class WebStandardLegacySseTransport implements Transport {
  readonly sessionId: string;
  private readonly endpointUrl: string;
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private keepalive: NodeJS.Timeout | null = null;
  private closed = false;
  private started = false;
  private readonly stream: ReadableStream<Uint8Array>;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(messagesPath: string, signal?: AbortSignal) {
    this.sessionId = randomUUID();
    const sep = messagesPath.includes('?') ? '&' : '?';
    this.endpointUrl = `${messagesPath}${sep}sessionId=${encodeURIComponent(this.sessionId)}`;
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
        this.enqueueRaw(`event: endpoint\ndata: ${this.endpointUrl}\n\n`);
        this.keepalive = setInterval(() => {
          this.enqueueRaw(': keepalive\n\n');
        }, SSE_KEEPALIVE_MS);
        this.keepalive.unref();
      },
      cancel: () => {
        void this.close();
      },
    });
    if (signal) {
      if (signal.aborted) {
        void this.close();
      } else {
        signal.addEventListener(
          'abort',
          () => {
            void this.close();
          },
          { once: true },
        );
      }
    }
  }

  response(): Response {
    return new Response(this.stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed) {
      throw new Error('Legacy SSE transport is closed');
    }
    this.enqueueRaw(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  }

  receive(message: JSONRPCMessage): void {
    if (this.closed) {
      throw new Error('Legacy SSE transport is closed');
    }
    this.onmessage?.(message);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.keepalive) {
      clearInterval(this.keepalive);
      this.keepalive = null;
    }
    const ctrl = this.controller;
    this.controller = null;
    if (ctrl) {
      try {
        ctrl.close();
      } catch {
        // Stream already closed by peer.
      }
    }
    this.onclose?.();
  }

  private enqueueRaw(chunk: string): void {
    if (this.closed || !this.controller) return;
    try {
      this.controller.enqueue(encoder.encode(chunk));
    } catch {
      void this.close();
    }
  }
}
