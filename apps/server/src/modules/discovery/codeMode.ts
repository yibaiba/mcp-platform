import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import type { Tool } from '@platform/mcp';
import { AppError, errorMessage } from '../../shared/errors.js';

export const CODE_MODE_MAX_CODE_BYTES = 32 * 1024;
export const CODE_MODE_DEFAULT_TIMEOUT_MS = 15_000;
export const CODE_MODE_MAX_TIMEOUT_MS = 60_000;
export const CODE_MODE_MAX_CALLS = 15;
export const CODE_MODE_MAX_LOGS = 50;
export const CODE_MODE_MAX_LOG_BYTES = 8 * 1024;
export const CODE_MODE_MAX_RESULT_BYTES = 64 * 1024;

export const codeModeInput = z
  .object({
    code: z
      .string()
      .trim()
      .min(1, '代码不能为空')
      .max(CODE_MODE_MAX_CODE_BYTES, `代码长度不能超过 ${CODE_MODE_MAX_CODE_BYTES} 字节`),
    timeoutMs: z
      .number()
      .int()
      .min(1_000)
      .max(CODE_MODE_MAX_TIMEOUT_MS)
      .default(CODE_MODE_DEFAULT_TIMEOUT_MS),
  })
  .strict();

export const codeModeTool: Tool = {
  name: 'platform_code_execute',
  description:
    '在隔离 JS 沙箱中执行一段异步编排脚本，可在单次调用内组合搜索和调用多个已授权工具并只返回聚合结果，大幅节省多轮往返与上下文 Token。可用全局对象：mcp.search(query, limit?)、mcp.definition(toolId)、mcp.call(toolId, args?)（返回 { isError, text, json, structuredContent, content }）以及 console.log(...)；脚本最后用 return 返回可序列化 JSON 结果。单次最多 15 次工具调用，无网络/文件系统/环境变量访问权限。',
  inputSchema: {
    type: 'object' as const,
    properties: {
      code: {
        type: 'string',
        minLength: 1,
        maxLength: CODE_MODE_MAX_CODE_BYTES,
        description:
          '异步 JS 函数体，例如：const hits = await mcp.search("issue"); const res = await mcp.call(hits[0].toolId, {}); return res.json ?? res.text;',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1000,
        maximum: CODE_MODE_MAX_TIMEOUT_MS,
        default: CODE_MODE_DEFAULT_TIMEOUT_MS,
        description: '沙箱最大执行时长（毫秒，默认 15000，上限 60000）',
      },
    },
    required: ['code'],
    additionalProperties: false,
  },
};

export type CodeModeCallRecord = {
  toolId: string;
  durationMs: number;
  isError: boolean;
};

export type CodeModeOutput = {
  result: unknown;
  logs: string[];
  calls: CodeModeCallRecord[];
  durationMs: number;
};

type WorkerToHostMessage =
  | { type: 'rpc'; id: number; op: 'search' | 'definition' | 'call'; payload: Record<string, unknown> }
  | { type: 'done'; result: unknown; logs: string[] }
  | { type: 'error'; message: string };

/**
 * Worker script runs inside a dedicated Worker thread with empty `env: {}`,
 * bounded V8 heap (`resourceLimits`), and a `vm` context with dynamic codegen disabled.
 * All MCP operations cross back to the host strictly as plain structured-cloned JSON RPC messages.
 */
const WORKER_SCRIPT = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

const pending = new Map();
let nextRpcId = 1;
const logs = [];
let logBytes = 0;

function formatArg(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function appendLog(...args) {
  if (logs.length >= workerData.maxLogs) return;
  const line = args.map(formatArg).join(' ').slice(0, 1024);
  if (logBytes + line.length > workerData.maxLogBytes) return;
  logBytes += line.length;
  logs.push(line);
}

function rpc(op, payload) {
  return new Promise((resolve, reject) => {
    const id = nextRpcId++;
    pending.set(id, { resolve, reject });
    parentPort.postMessage({ type: 'rpc', id, op, payload });
  });
}

parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'rpc-result') return;
  const waiter = pending.get(msg.id);
  if (!waiter) return;
  pending.delete(msg.id);
  if (msg.ok) waiter.resolve(msg.value);
  else waiter.reject(new Error(msg.error || 'RPC failed'));
});

(async () => {
  try {
    const mcp = Object.freeze({
      search: (query, limit) => rpc('search', { query, limit }),
      definition: (toolId) => rpc('definition', { toolId }),
      call: (toolId, args) => rpc('call', { toolId, arguments: args ?? {} }),
    });
    const safeConsole = Object.freeze({
      log: appendLog,
      info: appendLog,
      warn: appendLog,
      error: appendLog,
    });
    const sandbox = Object.create(null);
    sandbox.mcp = mcp;
    sandbox.console = safeConsole;
    sandbox.process = undefined;
    sandbox.require = undefined;
    sandbox.module = undefined;
    sandbox.exports = undefined;
    sandbox.Buffer = undefined;
    sandbox.fetch = undefined;
    sandbox.setTimeout = undefined;
    sandbox.setInterval = undefined;
    sandbox.setImmediate = undefined;

    const context = vm.createContext(sandbox, {
      name: 'mcp-code-mode',
      codeGeneration: { strings: false, wasm: false },
    });
    const wrapped = '(async function(mcp, console) {\\n"use strict";\\n' + workerData.code + '\\n})';
    const script = new vm.Script(wrapped, { filename: 'code-mode.js' });
    const runner = script.runInContext(context, { timeout: workerData.timeoutMs });
    const rawResult = await runner(mcp, safeConsole);
    const normalized = rawResult === undefined ? null : JSON.parse(JSON.stringify(rawResult));
    parentPort.postMessage({ type: 'done', result: normalized, logs });
  } catch (err) {
    parentPort.postMessage({
      type: 'error',
      message: err && typeof err.message === 'string' ? err.message : String(err),
    });
  }
})();
`;

export function parseToolTextAndJson(result: unknown): {
  isError: boolean;
  text: string;
  json: unknown;
  structuredContent: unknown;
  content: unknown;
} {
  const obj = (result && typeof result === 'object' ? result : {}) as {
    isError?: boolean;
    content?: unknown[];
    structuredContent?: unknown;
  };
  const blocks = Array.isArray(obj.content) ? obj.content : [];
  const text = blocks
    .filter(
      (block): block is { type: string; text: string } =>
        Boolean(block) &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    .map((block) => block.text)
    .join('\n');
  let json: unknown;
  if (obj.structuredContent !== undefined) {
    json = obj.structuredContent;
  } else if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return {
    isError: Boolean(obj.isError),
    text,
    json,
    structuredContent: obj.structuredContent,
    content: blocks,
  };
}

export async function executeCodeMode(input: {
  code: string;
  timeoutMs?: number;
  maxCalls?: number;
  signal?: AbortSignal;
  search: (query: string, limit?: number) => Promise<unknown>;
  definition: (toolId: string) => Promise<unknown>;
  call: (toolId: string, args: Record<string, unknown>) => Promise<unknown>;
}): Promise<CodeModeOutput> {
  const parsed = codeModeInput.parse({ code: input.code, timeoutMs: input.timeoutMs });
  const maxCalls = input.maxCalls ?? CODE_MODE_MAX_CALLS;
  const started = performance.now();
  const calls: CodeModeCallRecord[] = [];
  input.signal?.throwIfAborted();

  return new Promise<CodeModeOutput>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(WORKER_SCRIPT, {
      eval: true,
      env: {},
      execArgv: [],
      workerData: {
        code: parsed.code,
        timeoutMs: parsed.timeoutMs,
        maxLogs: CODE_MODE_MAX_LOGS,
        maxLogBytes: CODE_MODE_MAX_LOG_BYTES,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: 64,
        maxYoungGenerationSizeMb: 16,
        codeRangeSizeMb: 16,
      },
    });

    const finish = (outcome: { ok: true; value: CodeModeOutput } | { ok: false; error: Error }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.error);
    };

    const onAbort = () =>
      finish({ ok: false, error: new AppError('CODE_MODE_CANCELLED', '代码编排执行已取消', 499) });
    input.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: new AppError(
          'CODE_MODE_TIMEOUT',
          `代码编排执行超时（超过 ${parsed.timeoutMs} ms），已强制终止沙箱`,
          504,
        ),
      });
    }, parsed.timeoutMs);

    worker.on('error', (error) => {
      finish({
        ok: false,
        error: new AppError('CODE_MODE_ERROR', `沙箱执行异常：${errorMessage(error)}`, 400),
      });
    });

    worker.on('exit', (exitCode) => {
      if (!settled) {
        finish({
          ok: false,
          error: new AppError(
            'CODE_MODE_ERROR',
            `沙箱进程提前退出（exit code ${exitCode}，可能超出内存限制）`,
            400,
          ),
        });
      }
    });

    worker.on('message', (msg: WorkerToHostMessage) => {
      if (settled || !msg || typeof msg !== 'object') return;
      if (msg.type === 'error') {
        finish({ ok: false, error: new AppError('CODE_MODE_ERROR', msg.message, 400) });
        return;
      }
      if (msg.type === 'done') {
        const serialized = JSON.stringify(msg.result);
        if (serialized && Buffer.byteLength(serialized, 'utf8') > CODE_MODE_MAX_RESULT_BYTES) {
          finish({
            ok: false,
            error: new AppError(
              'CODE_MODE_RESULT_TOO_LARGE',
              `脚本返回结果超过 ${CODE_MODE_MAX_RESULT_BYTES / 1024} KiB 上限，请在脚本中先过滤或汇总数据`,
              413,
            ),
          });
          return;
        }
        finish({
          ok: true,
          value: {
            result: msg.result,
            logs: Array.isArray(msg.logs) ? msg.logs : [],
            calls,
            durationMs: Math.round(performance.now() - started),
          },
        });
        return;
      }
      if (msg.type === 'rpc') {
        void handleRpc(msg);
      }
    });

    async function handleRpc(msg: Extract<WorkerToHostMessage, { type: 'rpc' }>) {
      try {
        let value: unknown;
        if (msg.op === 'search') {
          const query = z.string().trim().min(1).parse(msg.payload.query);
          const limit =
            msg.payload.limit === undefined
              ? undefined
              : z.number().int().min(1).max(50).parse(msg.payload.limit);
          value = await input.search(query, limit);
        } else if (msg.op === 'definition') {
          const toolId = z.string().min(1).parse(msg.payload.toolId);
          value = await input.definition(toolId);
        } else if (msg.op === 'call') {
          if (calls.length >= maxCalls)
            throw new AppError(
              'CODE_MODE_CALL_LIMIT',
              `单次代码编排最多允许调用 ${maxCalls} 次工具`,
              429,
            );
          const toolId = z.string().min(1).parse(msg.payload.toolId);
          const args = z.record(z.string(), z.unknown()).default({}).parse(msg.payload.arguments);
          const callStart = performance.now();
          const raw = await input.call(toolId, args);
          const formatted = parseToolTextAndJson(raw);
          calls.push({
            toolId,
            durationMs: Math.round(performance.now() - callStart),
            isError: formatted.isError,
          });
          value = formatted;
        } else {
          throw new Error(`Unsupported RPC operation: ${String(msg.op)}`);
        }
        if (!settled) {
          // Ensure strictly plain structured-cloneable JSON crosses back into the worker.
          const plain = value === undefined ? null : JSON.parse(JSON.stringify(value));
          worker.postMessage({ type: 'rpc-result', id: msg.id, ok: true, value: plain });
        }
      } catch (error) {
        if (!settled) {
          worker.postMessage({
            type: 'rpc-result',
            id: msg.id,
            ok: false,
            error: errorMessage(error),
          });
        }
      }
    }
  });
}
