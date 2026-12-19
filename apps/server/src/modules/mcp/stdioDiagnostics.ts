import { StringDecoder } from 'node:string_decoder';
import type { Stream } from 'node:stream';
import { errorMessage } from '../../shared/errors.js';

// Diagnostics retain a 32 KiB tail; overlong lines are explicitly omitted.
export const STDERR_TAIL_BYTES = 32 * 1024;
const omittedLine = '[stderr 单行超过 32 KiB，内容已省略]';
const MAX_TRACKED_CONNECTIONS = 500;

export type StderrDiagnosticsSnapshot = {
  stderrTail: string;
  truncated: boolean;
  updatedAt: string | null;
};

function sliceUtf8Tail(buffer: Buffer, maxBytes: number): Buffer {
  if (buffer.length <= maxBytes) return buffer;
  let start = buffer.length - maxBytes;
  // Skip UTF-8 continuation bytes (10xxxxxx) so the ring tail never begins mid-codepoint.
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) {
    start++;
  }
  return buffer.subarray(start);
}

/** Bounded UTF-8 ring buffer that retains only the most recent 32 KiB of already-redacted stderr. */
export class StderrRingBuffer {
  private buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private truncated = false;
  private updatedAt: string | null = null;

  constructor(private readonly maxBytes = STDERR_TAIL_BYTES) {}

  append(redactedLine: string, options?: { truncated?: boolean; timestamp?: string }) {
    if (!redactedLine && !options?.truncated) return;
    if (redactedLine) {
      const chunk = Buffer.from(`${redactedLine}\n`, 'utf8');
      const combined = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      if (combined.length > this.maxBytes) {
        this.truncated = true;
        this.buf = Buffer.from(sliceUtf8Tail(combined, this.maxBytes));
      } else {
        this.buf = combined;
      }
    }
    if (options?.truncated) this.truncated = true;
    this.updatedAt = options?.timestamp ?? new Date().toISOString();
  }

  snapshot(): StderrDiagnosticsSnapshot {
    const raw = this.buf.toString('utf8');
    return {
      stderrTail: raw.endsWith('\n') ? raw.slice(0, -1) : raw,
      truncated: this.truncated,
      updatedAt: this.updatedAt,
    };
  }

  clear() {
    this.buf = Buffer.alloc(0);
    this.truncated = false;
    this.updatedAt = null;
  }
}

/** In-memory per-connection store of redacted stderr tails for live diagnostics. */
export class ConnectionStderrStore {
  private readonly buffers = new Map<string, StderrRingBuffer>();

  constructor(
    private readonly maxConnections = MAX_TRACKED_CONNECTIONS,
    private readonly maxBytes = STDERR_TAIL_BYTES,
  ) {}

  record(connectionId: string, redactedLine: string, options?: { truncated?: boolean }) {
    let ring = this.buffers.get(connectionId);
    if (!ring) {
      if (this.buffers.size >= this.maxConnections) {
        const oldest = this.buffers.keys().next().value;
        if (oldest !== undefined) this.buffers.delete(oldest);
      }
      ring = new StderrRingBuffer(this.maxBytes);
      this.buffers.set(connectionId, ring);
    } else {
      // Refresh insertion order for LRU eviction.
      this.buffers.delete(connectionId);
      this.buffers.set(connectionId, ring);
    }
    ring.append(redactedLine, options);
  }

  snapshot(connectionId: string): StderrDiagnosticsSnapshot {
    return (
      this.buffers.get(connectionId)?.snapshot() ?? {
        stderrTail: '',
        truncated: false,
        updatedAt: null,
      }
    );
  }

  clear(connectionId: string) {
    this.buffers.delete(connectionId);
  }
}

export const connectionStderr = new ConnectionStderrStore();

export function observeStdioStderr(
  stream: Stream,
  effects: {
    redact: (text: string) => string;
    log: (text: string) => void;
    onLine?: (text: string, meta: { truncated: boolean; omitted: boolean }) => void;
  },
) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let omitted = false;
  let tail = '';
  let truncated = false;
  function line() {
    const wasOmitted = omitted;
    const text = wasOmitted ? omittedLine : effects.redact(pending.replace(/\r$/, ''));
    pending = '';
    omitted = false;
    if (!text) return;
    effects.log(text);
    const buffer = Buffer.from(`${tail}${text}\n`, 'utf8');
    const lineTruncated = wasOmitted || buffer.length > STDERR_TAIL_BYTES;
    truncated ||= lineTruncated;
    tail = sliceUtf8Tail(buffer, STDERR_TAIL_BYTES).toString('utf8');
    effects.onLine?.(text, { truncated: lineTruncated, omitted: wasOmitted });
  }
  function consume(text: string) {
    const parts = text.split('\n');
    parts.forEach((part, index) => {
      if (!omitted) {
        pending += part;
        if (Buffer.byteLength(pending) > STDERR_TAIL_BYTES) {
          pending = '';
          omitted = true;
        }
      }
      if (index < parts.length - 1) line();
    });
  }
  stream.on('data', (chunk: Buffer) => consume(decoder.write(chunk)));
  stream.on('end', () => {
    consume(decoder.end());
    line();
  });
  return (error: unknown) => {
    const text = `${tail}${omitted ? omittedLine : effects.redact(pending)}`.trim();
    const prefix = truncated ? '[仅显示最近 32 KiB stderr]\n' : '';
    return new Error(`${errorMessage(error)}${text ? `\n上游 stderr：\n${prefix}${text}` : ''}`, {
      cause: error,
    });
  };
}
