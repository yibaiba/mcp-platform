import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten';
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
const CODE_MODE_WASM_MEMORY_BYTES = 32 * 1024 * 1024;
const CODE_MODE_WASM_STACK_BYTES = 512 * 1024;

let quickJsModulePromise: Promise<QuickJSWASMModule> | undefined;
function loadQuickJs(): Promise<QuickJSWASMModule> {
  quickJsModulePromise ??= getQuickJS();
  return quickJsModulePromise;
}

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
    '在隔离 WebAssembly（QuickJS）JS 沙箱中执行一段异步编排脚本，可在单次调用内组合搜索和调用多个已授权工具并只返回聚合结果，大幅节省多轮往返与上下文 Token。可用全局对象：mcp.search(query, limit?)、mcp.definition(toolId)、mcp.call(toolId, args?)（返回 { isError, text, json, structuredContent, content }）以及 console.log(...)；脚本最后用 return 返回可序列化 JSON 结果。单次最多 15 次工具调用，无网络/文件系统/环境变量访问权限。',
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

/**
 * Marshals a plain JSON-serializable host value into QuickJS guest memory exclusively
 * via `JSON.parse` inside the WASM realm — zero host V8 objects ever cross into QuickJS.
 */
function marshalJsonToGuest(vm: QuickJSContext, value: unknown): QuickJSHandle {
  const jsonText = JSON.stringify(value === undefined ? null : value);
  const jsonGlobal = vm.getProp(vm.global, 'JSON');
  const parseFn = vm.getProp(jsonGlobal, 'parse');
  const strHandle = vm.newString(jsonText);
  try {
    const parsed = vm.callFunction(parseFn, jsonGlobal, strHandle);
    if (parsed.error) {
      const errText = formatGuestError(vm, parsed.error);
      parsed.error.dispose();
      throw new Error(errText);
    }
    return parsed.value;
  } finally {
    strHandle.dispose();
    parseFn.dispose();
    jsonGlobal.dispose();
  }
}

function formatGuestError(vm: QuickJSContext, errHandle: QuickJSHandle): string {
  try {
    const dumped = vm.dump(errHandle) as unknown;
    if (dumped && typeof dumped === 'object' && 'message' in dumped) {
      const msg = (dumped as { message?: unknown }).message;
      if (typeof msg === 'string' && msg.trim()) return msg;
    }
    return typeof dumped === 'string' ? dumped : String(dumped);
  } catch {
    return '沙箱脚本执行异常';
  }
}

/**
 * Executes untrusted JavaScript orchestration code inside an isolated QuickJS WebAssembly runtime.
 *
 * Security properties:
 * - True WebAssembly linear-memory isolation (no Node.js V8 realm, no host object prototypes).
 * - Hard memory cap (32 MiB), stack cap (512 KiB), and interrupt-driven CPU/wall-clock timeout.
 * - Dynamic code generation (`eval` / `Function` / `AsyncFunction`) disabled inside guest.
 * - Synchronous call-budget reservation before awaiting upstream calls (prevents parallel cap bypass).
 * - All RPC inputs/outputs cross the boundary exclusively as serialized JSON strings.
 */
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
  const logs: string[] = [];
  let logBytes = 0;
  let reservedCalls = 0;

  input.signal?.throwIfAborted();
  const QuickJS = await loadQuickJs();
  input.signal?.throwIfAborted();

  return new Promise<CodeModeOutput>((resolve, reject) => {
    let settled = false;
    let disposed = false;
    let timedOut = false;
    let aborted = false;
    const deadline = Date.now() + parsed.timeoutMs;
    const activeDeferreds = new Set<QuickJSDeferredPromise>();

    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(CODE_MODE_WASM_MEMORY_BYTES);
    runtime.setMaxStackSize(CODE_MODE_WASM_STACK_BYTES);
    runtime.setInterruptHandler(() => {
      if (aborted) return true;
      if (Date.now() > deadline) {
        timedOut = true;
        return true;
      }
      return false;
    });
    const vm = runtime.newContext();

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      for (const deferred of activeDeferreds) {
        try {
          deferred.dispose();
        } catch {
          // ignore
        }
      }
      activeDeferreds.clear();
      try {
        vm.dispose();
      } catch {
        // ignore
      }
      try {
        runtime.dispose();
      } catch {
        // ignore
      }
    };

    const finish = (outcome: { ok: true; value: CodeModeOutput } | { ok: false; error: Error }) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.error);
    };

    const onAbort = () => {
      aborted = true;
      finish({ ok: false, error: new AppError('CODE_MODE_CANCELLED', '代码编排执行已取消', 499) });
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      finish({
        ok: false,
        error: new AppError(
          'CODE_MODE_TIMEOUT',
          `代码编排执行超时（超过 ${parsed.timeoutMs} ms），已强制终止沙箱`,
          504,
        ),
      });
    }, parsed.timeoutMs);

    const pumpJobs = () => {
      if (settled || disposed) return;
      const jobResult = runtime.executePendingJobs();
      if (jobResult.error) {
        const msg = formatGuestError(vm, jobResult.error);
        jobResult.error.dispose();
        if (aborted) {
          finish({ ok: false, error: new AppError('CODE_MODE_CANCELLED', '代码编排执行已取消', 499) });
        } else if (timedOut || msg.toLowerCase().includes('interrupted')) {
          finish({
            ok: false,
            error: new AppError(
              'CODE_MODE_TIMEOUT',
              `代码编排执行超时（超过 ${parsed.timeoutMs} ms），已强制终止沙箱`,
              504,
            ),
          });
        } else {
          finish({ ok: false, error: new AppError('CODE_MODE_ERROR', msg, 400) });
        }
      }
    };

    try {
      // 1. Bind __log(line)
      const logFn = vm.newFunction('__log', (lineHandle) => {
        if (logs.length >= CODE_MODE_MAX_LOGS) return;
        const line = vm.getString(lineHandle).slice(0, 1024);
        if (logBytes + line.length > CODE_MODE_MAX_LOG_BYTES) return;
        logBytes += line.length;
        logs.push(line);
      });
      vm.setProp(vm.global, '__log', logFn);
      logFn.dispose();

      // 2. Bind __done(jsonText) and __fail(message)
      // Defer finish() with setImmediate so QuickJS completely unwinds evalCode / executePendingJobs
      // before vm.dispose() and runtime.dispose() run (avoids JS_FreeRuntime live-handle aborts).
      const doneFn = vm.newFunction('__done', (jsonHandle) => {
        const serialized = vm.getString(jsonHandle);
        setImmediate(() => {
          if (Buffer.byteLength(serialized, 'utf8') > CODE_MODE_MAX_RESULT_BYTES) {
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
          let result: unknown = null;
          try {
            result = JSON.parse(serialized);
          } catch {
            result = null;
          }
          finish({
            ok: true,
            value: {
              result,
              logs,
              calls,
              durationMs: Math.round(performance.now() - started),
            },
          });
        });
      });
      vm.setProp(vm.global, '__done', doneFn);
      doneFn.dispose();

      const failFn = vm.newFunction('__fail', (msgHandle) => {
        const msg = vm.getString(msgHandle) || '沙箱脚本执行异常';
        setImmediate(() => {
          if (aborted) {
            finish({
              ok: false,
              error: new AppError('CODE_MODE_CANCELLED', '代码编排执行已取消', 499),
            });
          } else if (timedOut || msg.toLowerCase().includes('interrupted')) {
            finish({
              ok: false,
              error: new AppError(
                'CODE_MODE_TIMEOUT',
                `代码编排执行超时（超过 ${parsed.timeoutMs} ms），已强制终止沙箱`,
                504,
              ),
            });
          } else {
            finish({ ok: false, error: new AppError('CODE_MODE_ERROR', msg, 400) });
          }
        });
      });
      vm.setProp(vm.global, '__fail', failFn);
      failFn.dispose();

      // 3. Bind __rpc(op, payloadJson) returning a guest QuickJS Promise
      const rpcFn = vm.newFunction('__rpc', (opHandle, payloadHandle) => {
        const op = vm.getString(opHandle);
        const payloadRaw = vm.getString(payloadHandle);
        const deferred = vm.newPromise();
        activeDeferreds.add(deferred);

        const settleDeferred = (
          outcome: { ok: true; value: unknown } | { ok: false; error: string },
        ) => {
          if (settled || disposed || !activeDeferreds.has(deferred)) return;
          activeDeferreds.delete(deferred);
          if (outcome.ok) {
            const guestVal = marshalJsonToGuest(vm, outcome.value);
            try {
              deferred.resolve(guestVal);
            } finally {
              guestVal.dispose();
            }
          } else {
            const guestErr = vm.newError(outcome.error);
            try {
              deferred.reject(guestErr);
            } finally {
              guestErr.dispose();
            }
          }
          pumpJobs();
        };

        void (async () => {
          try {
            const payload = (JSON.parse(payloadRaw || '{}') ?? {}) as Record<string, unknown>;
            let value: unknown;
            if (op === 'search') {
              const query = z.string().trim().min(1).parse(payload.query);
              const limit =
                payload.limit === undefined
                  ? undefined
                  : z.number().int().min(1).max(50).parse(payload.limit);
              value = await input.search(query, limit);
            } else if (op === 'definition') {
              const toolId = z.string().min(1).parse(payload.toolId);
              value = await input.definition(toolId);
            } else if (op === 'call') {
              // Reserve call budget synchronously BEFORE awaiting upstream to block parallel bypasses.
              if (reservedCalls >= maxCalls) {
                throw new AppError(
                  'CODE_MODE_CALL_LIMIT',
                  `单次代码编排最多允许调用 ${maxCalls} 次工具`,
                  429,
                );
              }
              reservedCalls += 1;
              const toolId = z.string().min(1).parse(payload.toolId);
              const args = z.record(z.string(), z.unknown()).default({}).parse(payload.arguments);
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
              throw new Error(`Unsupported RPC operation: ${op}`);
            }
            settleDeferred({ ok: true, value });
          } catch (error) {
            settleDeferred({ ok: false, error: errorMessage(error) });
          }
        })();

        return deferred.handle;
      });
      vm.setProp(vm.global, '__rpc', rpcFn);
      rpcFn.dispose();

      // 4. Bootstrap guest environment, lock down dynamic codegen, and launch user script.
      const guestProgram = `
(function() {
  "use strict";
  const __callRpc = globalThis.__rpc;
  const __writeLog = globalThis.__log;
  const __reportDone = globalThis.__done;
  const __reportFail = globalThis.__fail;
  delete globalThis.__rpc;
  delete globalThis.__log;
  delete globalThis.__done;
  delete globalThis.__fail;

  const formatArg = (v) => {
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v); } catch { return String(v); }
  };
  const log = (...args) => __writeLog(args.map(formatArg).join(' '));
  const console = Object.freeze({ log, info: log, warn: log, error: log });
  const mcp = Object.freeze({
    search: (query, limit) => __callRpc('search', JSON.stringify({ query, limit })),
    definition: (toolId) => __callRpc('definition', JSON.stringify({ toolId })),
    call: (toolId, args) => __callRpc('call', JSON.stringify({ toolId, arguments: args ?? {} })),
  });
  Object.defineProperty(globalThis, 'console', { value: console, writable: false, configurable: false });
  Object.defineProperty(globalThis, 'mcp', { value: mcp, writable: false, configurable: false });

  // Disable dynamic code generation inside the guest realm as defense-in-depth.
  const blockCodegen = function() {
    throw new Error('Code generation from strings disallowed in sandbox');
  };
  try {
    Object.defineProperty(globalThis, 'eval', { value: blockCodegen, writable: false, configurable: false });
    Object.defineProperty(globalThis, 'Function', { value: blockCodegen, writable: false, configurable: false });
    const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
    Object.defineProperty(Function.prototype, 'constructor', { value: blockCodegen, writable: false, configurable: false });
    Object.defineProperty(AsyncFunction.prototype, 'constructor', { value: blockCodegen, writable: false, configurable: false });
  } catch {}

  const __run = async function(mcp, console) {
    "use strict";
    ${parsed.code}
  };

  Promise.resolve()
    .then(() => __run(mcp, console))
    .then((res) => {
      const normalized = res === undefined ? 'null' : JSON.stringify(res);
      __reportDone(normalized === undefined ? 'null' : normalized);
    })
    .catch((err) => {
      __reportFail(err && typeof err.message === 'string' ? err.message : String(err));
    });
})();
`;
      const evalRes = vm.evalCode(guestProgram, 'code-mode.js');
      if (evalRes.error) {
        const msg = formatGuestError(vm, evalRes.error);
        evalRes.error.dispose();
        if (aborted) {
          finish({ ok: false, error: new AppError('CODE_MODE_CANCELLED', '代码编排执行已取消', 499) });
        } else if (timedOut || msg.toLowerCase().includes('interrupted')) {
          finish({
            ok: false,
            error: new AppError(
              'CODE_MODE_TIMEOUT',
              `代码编排执行超时（超过 ${parsed.timeoutMs} ms），已强制终止沙箱`,
              504,
            ),
          });
        } else {
          finish({ ok: false, error: new AppError('CODE_MODE_ERROR', msg, 400) });
        }
        return;
      }
      evalRes.value.dispose();
      pumpJobs();
    } catch (error) {
      finish({
        ok: false,
        error: new AppError('CODE_MODE_ERROR', `沙箱执行异常：${errorMessage(error)}`, 400),
      });
    }
  });
}
