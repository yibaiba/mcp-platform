import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import type { Tool } from '@platform/mcp';
import { AppError, errorMessage } from '../../shared/errors.js';

export const CODE_MODE_MAX_CODE_BYTES = 32 * 1024;
export const CODE_MODE_DEFAULT_TIMEOUT_MS = 15_000;
export const CODE_MODE_MAX_TIMEOUT_MS = 60_000;
export const CODE_MODE_MAX_CALLS = 15;
export const CODE_MODE_MAX_DISCOVERY_RPCS = 30;
export const CODE_MODE_MAX_CONCURRENT_RPCS = 8;
const CODE_MODE_MAX_RPC_PAYLOAD_BYTES = 256 * 1024;
const CODE_MODE_MAX_CONCURRENT_WORKERS = 4;
const CODE_MODE_MAX_CONCURRENT_WORKERS_PER_SCOPE = 2;

let activeWorkersGlobal = 0;
const activeWorkersByScope = new Map<string, number>();
export const CODE_MODE_MAX_LOGS = 50;
export const CODE_MODE_MAX_LOG_BYTES = 8 * 1024;
export const CODE_MODE_MAX_RESULT_BYTES = 64 * 1024;
const CODE_MODE_WASM_MEMORY_BYTES = 32 * 1024 * 1024;
const CODE_MODE_WASM_STACK_BYTES = 512 * 1024;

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
    '在独立线程 + WebAssembly（QuickJS）双层隔离沙箱中执行一段异步编排脚本，可在单次调用内组合搜索和调用多个已授权工具并只返回聚合结果，大幅节省多轮往返与上下文 Token。可用全局对象：mcp.search(query, limit?)、mcp.definition(toolId)、mcp.call(toolId, args?)（返回 { isError, text, json, structuredContent, content }）以及 console.log(...)；脚本最后用 return 返回可序列化 JSON 结果。单次最多 15 次工具调用，无网络/文件系统/环境变量访问权限。',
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
  | { type: 'done'; resultJson: string; logs: string[] }
  | { type: 'error'; code?: string; message: string };

/**
 * Worker script executes untrusted JS strictly inside a QuickJS WebAssembly runtime on a dedicated
 * worker thread (`env: {}`, bounded V8 heap, 32 MiB QuickJS linear memory, 512 KiB stack).
 *
 * Defense-in-depth properties:
 * 1. Main HTTP event loop is never blocked by guest CPU loops (`while (true) {}`).
 * 2. True WebAssembly linear memory isolation (zero Node.js/V8 host objects enter QuickJS).
 * 3. Pristine `JSON.parse` / `JSON.stringify` handles are captured BEFORE user code runs so
 *    guest clobbering of `globalThis.JSON` cannot break marshaling or leak handles.
 * 4. Bootstrap runs in a separate `evalCode` and deletes all bridge globals BEFORE user code is
 *    compiled, eliminating template-interpolation scope breakout.
 * 5. `eval`, `Function`, `AsyncFunction`, `GeneratorFunction`, and `AsyncGeneratorFunction`
 *    constructors are all locked down inside the guest realm.
 */
const QUICKJS_WORKER_SCRIPT = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { createRequire } = require('node:module');

const hostRequire = createRequire(workerData.resolveFrom);
const { getQuickJS } = hostRequire('quickjs-emscripten');

(async () => {
  const logs = [];
  let logBytes = 0;
  let disposed = false;
  let settled = false;
  let timedOut = false;
  const deadline = Date.now() + workerData.timeoutMs;
  const pendingRpcs = new Map();
  let nextRpcId = 1;

  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(workerData.wasmMemoryBytes);
  runtime.setMaxStackSize(workerData.wasmStackBytes);
  runtime.setInterruptHandler(() => {
    if (Date.now() > deadline) {
      timedOut = true;
      return true;
    }
    return false;
  });

  const vm = runtime.newContext();
  const pristineJsonObj = vm.getProp(vm.global, 'JSON');
  const pristineJsonParse = vm.getProp(pristineJsonObj, 'parse');
  let observePromiseFn = null;

  function formatGuestError(errHandle) {
    try {
      const dumped = vm.dump(errHandle);
      if (dumped && typeof dumped === 'object' && typeof dumped.message === 'string' && dumped.message.trim()) {
        return dumped.message;
      }
      return typeof dumped === 'string' ? dumped : String(dumped);
    } catch {
      return '沙箱脚本执行异常';
    }
  }

  function marshalJsonToGuest(jsonText) {
    const strHandle = vm.newString(jsonText);
    try {
      const parsed = vm.callFunction(pristineJsonParse, pristineJsonObj, strHandle);
      if (parsed.error) {
        const errText = formatGuestError(parsed.error);
        parsed.error.dispose();
        throw new Error(errText);
      }
      return parsed.value;
    } finally {
      strHandle.dispose();
    }
  }

  function cleanup() {
    if (disposed) return;
    disposed = true;
    for (const deferred of pendingRpcs.values()) {
      try { deferred.dispose(); } catch {}
    }
    pendingRpcs.clear();
    if (observePromiseFn) {
      try { observePromiseFn.dispose(); } catch {}
      observePromiseFn = null;
    }
    try { pristineJsonParse.dispose(); } catch {}
    try { pristineJsonObj.dispose(); } catch {}
    try { vm.dispose(); } catch {}
    try { runtime.dispose(); } catch {}
  }

  function reportError(message, code) {
    if (settled) return;
    settled = true;
    cleanup();
    parentPort.postMessage({ type: 'error', code, message });
  }

  function reportDone(resultJson) {
    if (settled) return;
    settled = true;
    cleanup();
    parentPort.postMessage({ type: 'done', resultJson, logs });
  }

  function pumpJobs() {
    if (settled || disposed) return;
    const jobRes = runtime.executePendingJobs();
    if (jobRes.error) {
      const msg = formatGuestError(jobRes.error);
      jobRes.error.dispose();
      if (timedOut || msg.toLowerCase().includes('interrupted')) {
        reportError('代码编排执行超时（超过 ' + workerData.timeoutMs + ' ms），已强制终止沙箱', 'CODE_MODE_TIMEOUT');
      } else {
        reportError(msg, 'CODE_MODE_ERROR');
      }
    }
  }

  parentPort.on('message', (msg) => {
    if (settled || disposed || !msg || msg.type !== 'rpc-result') return;
    const deferred = pendingRpcs.get(msg.id);
    if (!deferred) return;
    pendingRpcs.delete(msg.id);

    setImmediate(() => {
      if (settled || disposed) return;
      try {
        if (msg.ok) {
          let guestVal = null;
          try {
            guestVal = marshalJsonToGuest(msg.valueJson);
          } catch (marshalErr) {
            const errHandle = vm.newError(marshalErr && marshalErr.message ? marshalErr.message : '沙箱结果反序列化失败');
            try {
              deferred.reject(errHandle);
            } finally {
              errHandle.dispose();
            }
            pumpJobs();
            return;
          }
          try {
            deferred.resolve(guestVal);
          } finally {
            guestVal.dispose();
          }
        } else {
          const errHandle = vm.newError(msg.error || 'RPC failed');
          try {
            deferred.reject(errHandle);
          } finally {
            errHandle.dispose();
          }
        }
        pumpJobs();
      } catch (err) {
        reportError(err && err.message ? err.message : String(err), 'CODE_MODE_ERROR');
      }
    });
  });

  try {
    const logFn = vm.newFunction('__log', (lineHandle) => {
      if (logs.length >= workerData.maxLogs) return;
      const line = vm.getString(lineHandle).slice(0, 1024);
      if (logBytes + line.length > workerData.maxLogBytes) return;
      logBytes += line.length;
      logs.push(line);
    });
    vm.setProp(vm.global, '__log', logFn);
    logFn.dispose();

    const doneFn = vm.newFunction('__done', (jsonHandle) => {
      const resultJson = vm.getString(jsonHandle);
      if (Buffer.byteLength(resultJson || '', 'utf8') > workerData.maxResultBytes) {
        setImmediate(() =>
          reportError(
            '脚本返回结果超过 ' + Math.round(workerData.maxResultBytes / 1024) + ' KiB 上限，请在脚本中先过滤或汇总数据',
            'CODE_MODE_RESULT_TOO_LARGE',
          ),
        );
        return;
      }
      setImmediate(() => reportDone(resultJson));
    });
    vm.setProp(vm.global, '__done', doneFn);
    doneFn.dispose();

    const failFn = vm.newFunction('__fail', (msgHandle) => {
      const msg = vm.getString(msgHandle) || '沙箱脚本执行异常';
      setImmediate(() => {
        if (timedOut || msg.toLowerCase().includes('interrupted')) {
          reportError('代码编排执行超时（超过 ' + workerData.timeoutMs + ' ms），已强制终止沙箱', 'CODE_MODE_TIMEOUT');
        } else {
          reportError(msg, 'CODE_MODE_ERROR');
        }
      });
    });
    vm.setProp(vm.global, '__fail', failFn);
    failFn.dispose();

    const rpcFn = vm.newFunction('__rpc', (opHandle, payloadJsonHandle) => {
      const op = vm.getString(opHandle);
      const payloadRaw = vm.getString(payloadJsonHandle);
      const deferred = vm.newPromise();
      if (pendingRpcs.size >= workerData.maxConcurrentRpcs) {
        setImmediate(() => {
          if (settled || disposed) return;
          const errHandle = vm.newError('单次代码编排并发 RPC 请求不能超过 ' + workerData.maxConcurrentRpcs + ' 个');
          try { deferred.reject(errHandle); } finally { errHandle.dispose(); }
          pumpJobs();
        });
        return deferred.handle;
      }
      if (Buffer.byteLength(payloadRaw || '', 'utf8') > workerData.maxRpcPayloadBytes) {
        setImmediate(() => {
          if (settled || disposed) return;
          const errHandle = vm.newError('单次 RPC 参数体积超过上限');
          try { deferred.reject(errHandle); } finally { errHandle.dispose(); }
          pumpJobs();
        });
        return deferred.handle;
      }
      const id = nextRpcId++;
      pendingRpcs.set(id, deferred);

      let payload = {};
      try {
        payload = JSON.parse(payloadRaw || '{}') || {};
      } catch {
        setImmediate(() => {
          if (settled || disposed || !pendingRpcs.has(id)) return;
          pendingRpcs.delete(id);
          const errHandle = vm.newError('RPC 参数序列化无效');
          try { deferred.reject(errHandle); } finally { errHandle.dispose(); }
          pumpJobs();
        });
        return deferred.handle;
      }

      parentPort.postMessage({ type: 'rpc', id, op, payload });
      return deferred.handle;
    });
    vm.setProp(vm.global, '__rpc', rpcFn);
    rpcFn.dispose();

    // Phase 1: Bootstrap sandbox in an isolated closure, delete all bridge globals,
    // lock down all dynamic codegen constructors, and return an internal promise-observer handle.
    const bootstrapCode = \`
(function() {
  "use strict";
  const __callRpc = globalThis.__rpc;
  const __writeLog = globalThis.__log;
  const __reportDone = globalThis.__done;
  const __reportFail = globalThis.__fail;
  const __stringify = JSON.stringify;
  delete globalThis.__rpc;
  delete globalThis.__log;
  delete globalThis.__done;
  delete globalThis.__fail;

  const formatArg = (v) => {
    if (typeof v === 'string') return v;
    try { return __stringify(v); } catch { return String(v); }
  };
  const log = (...args) => __writeLog(args.map(formatArg).join(' '));
  const safeConsole = Object.freeze({ log, info: log, warn: log, error: log });
  const safeMcp = Object.freeze({
    search: (query, limit) => __callRpc('search', __stringify({ query, limit })),
    definition: (toolId) => __callRpc('definition', __stringify({ toolId })),
    call: (toolId, args) => __callRpc('call', __stringify({ toolId, arguments: args ?? {} })),
  });
  Object.defineProperty(globalThis, 'console', { value: safeConsole, writable: false, configurable: false });
  Object.defineProperty(globalThis, 'mcp', { value: safeMcp, writable: false, configurable: false });

  const blockCodegen = function() {
    throw new Error('Code generation from strings disallowed in sandbox');
  };
  try {
    Object.defineProperty(globalThis, 'eval', { value: blockCodegen, writable: false, configurable: false });
    Object.defineProperty(globalThis, 'Function', { value: blockCodegen, writable: false, configurable: false });
    const ctors = [
      Function.prototype,
      Object.getPrototypeOf(async function(){}),
      Object.getPrototypeOf(function*(){}),
      Object.getPrototypeOf(async function*(){}),
    ];
    for (const proto of ctors) {
      if (proto) {
        Object.defineProperty(proto, 'constructor', { value: blockCodegen, writable: false, configurable: false });
      }
    }
  } catch {}

  return function __observeUserFn(userFn) {
    if (typeof userFn !== 'function') {
      __reportFail('沙箱脚本语法无效');
      return;
    }
    Promise.resolve()
      .then(() => userFn(safeMcp, safeConsole))
      .then((res) => {
        let serialized;
        try {
          serialized = res === undefined ? 'null' : __stringify(res);
        } catch (serErr) {
          __reportFail(serErr && typeof serErr.message === 'string' ? serErr.message : '返回值无法序列化为 JSON');
          return;
        }
        __reportDone(serialized === undefined ? 'null' : serialized);
      })
      .catch((err) => {
        __reportFail(err && typeof err.message === 'string' ? err.message : String(err));
      });
  };
})();
\`;

    const bootRes = vm.evalCode(bootstrapCode, 'sandbox-bootstrap.js');
    if (bootRes.error) {
      const msg = formatGuestError(bootRes.error);
      bootRes.error.dispose();
      reportError(msg, 'CODE_MODE_ERROR');
      return;
    }
    observePromiseFn = bootRes.value;

    // Phase 2: Compile & evaluate user code in a completely separate evalCode AFTER all bridge globals
    // have been deleted. Even if user code attempts syntax breakout, zero bridge symbols exist in scope.
    const wrappedUserCode = '(async function(mcp, console) {\\n"use strict";\\n' + workerData.code + '\\n})';
    const userRes = vm.evalCode(wrappedUserCode, 'code-mode.js');
    if (userRes.error) {
      const msg = formatGuestError(userRes.error);
      userRes.error.dispose();
      if (timedOut || msg.toLowerCase().includes('interrupted')) {
        reportError('代码编排执行超时（超过 ' + workerData.timeoutMs + ' ms），已强制终止沙箱', 'CODE_MODE_TIMEOUT');
      } else {
        reportError(msg, 'CODE_MODE_ERROR');
      }
      return;
    }

    const userFnHandle = userRes.value;
    try {
      const invokeRes = vm.callFunction(observePromiseFn, vm.undefined, userFnHandle);
      if (invokeRes.error) {
        const msg = formatGuestError(invokeRes.error);
        invokeRes.error.dispose();
        reportError(msg, 'CODE_MODE_ERROR');
        return;
      }
      invokeRes.value.dispose();
    } finally {
      userFnHandle.dispose();
    }

    pumpJobs();
  } catch (err) {
    reportError(err && err.message ? err.message : String(err), 'CODE_MODE_ERROR');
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
  maxDiscoveryRpcs?: number;
  scopeKey?: string;
  signal?: AbortSignal;
  search: (query: string, limit?: number) => Promise<unknown>;
  definition: (toolId: string) => Promise<unknown>;
  call: (toolId: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
}): Promise<CodeModeOutput> {
  const parsed = codeModeInput.parse({ code: input.code, timeoutMs: input.timeoutMs });
  const maxCalls = input.maxCalls ?? CODE_MODE_MAX_CALLS;
  const maxDiscoveryRpcs = input.maxDiscoveryRpcs ?? CODE_MODE_MAX_DISCOVERY_RPCS;
  const scopeKey = input.scopeKey ?? 'default';
  const started = performance.now();
  const calls: CodeModeCallRecord[] = [];
  let reservedCalls = 0;
  let reservedDiscoveryRpcs = 0;
  let inFlightRpcs = 0;

  input.signal?.throwIfAborted();

  const scopeCount = activeWorkersByScope.get(scopeKey) ?? 0;
  if (
    activeWorkersGlobal >= CODE_MODE_MAX_CONCURRENT_WORKERS ||
    scopeCount >= CODE_MODE_MAX_CONCURRENT_WORKERS_PER_SCOPE
  ) {
    throw new AppError('CODE_MODE_BUSY', '代码编排沙箱并发任务已满，请稍后重试', 429);
  }
  activeWorkersGlobal += 1;
  activeWorkersByScope.set(scopeKey, scopeCount + 1);
  let slotReleased = false;
  const releaseWorkerSlot = () => {
    if (slotReleased) return;
    slotReleased = true;
    activeWorkersGlobal = Math.max(0, activeWorkersGlobal - 1);
    const current = activeWorkersByScope.get(scopeKey) ?? 0;
    if (current <= 1) activeWorkersByScope.delete(scopeKey);
    else activeWorkersByScope.set(scopeKey, current - 1);
  };

  const execAbort = new AbortController();

  return new Promise<CodeModeOutput>((resolve, reject) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(QUICKJS_WORKER_SCRIPT, {
        eval: true,
        env: {},
        execArgv: [],
        workerData: {
          resolveFrom: import.meta.url,
          code: parsed.code,
          timeoutMs: parsed.timeoutMs,
          maxLogs: CODE_MODE_MAX_LOGS,
          maxLogBytes: CODE_MODE_MAX_LOG_BYTES,
          maxConcurrentRpcs: CODE_MODE_MAX_CONCURRENT_RPCS,
          maxRpcPayloadBytes: CODE_MODE_MAX_RPC_PAYLOAD_BYTES,
          maxResultBytes: CODE_MODE_MAX_RESULT_BYTES,
          wasmMemoryBytes: CODE_MODE_WASM_MEMORY_BYTES,
          wasmStackBytes: CODE_MODE_WASM_STACK_BYTES,
        },
        resourceLimits: {
          maxOldGenerationSizeMb: 96,
          maxYoungGenerationSizeMb: 16,
          codeRangeSizeMb: 16,
        },
      });
    } catch (error) {
      releaseWorkerSlot();
      reject(error);
      return;
    }

    const finish = (outcome: { ok: true; value: CodeModeOutput } | { ok: false; error: Error }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      execAbort.abort();
      releaseWorkerSlot();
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
        const status =
          msg.code === 'CODE_MODE_TIMEOUT'
            ? 504
            : msg.code === 'CODE_MODE_RESULT_TOO_LARGE'
              ? 413
              : 400;
        finish({
          ok: false,
          error: new AppError(msg.code || 'CODE_MODE_ERROR', msg.message, status),
        });
        return;
      }
      if (msg.type === 'done') {
        const serialized = msg.resultJson ?? 'null';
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
      if (inFlightRpcs >= CODE_MODE_MAX_CONCURRENT_RPCS) {
        if (!settled) {
          worker.postMessage({
            type: 'rpc-result',
            id: msg.id,
            ok: false,
            error: `单次代码编排并发 RPC 请求不能超过 ${CODE_MODE_MAX_CONCURRENT_RPCS} 个`,
          });
        }
        return;
      }
      inFlightRpcs += 1;
      try {
        let value: unknown;
        if (msg.op === 'search') {
          if (reservedDiscoveryRpcs >= maxDiscoveryRpcs) {
            throw new AppError(
              'CODE_MODE_DISCOVERY_LIMIT',
              `单次代码编排最多允许执行 ${maxDiscoveryRpcs} 次工具检索/定义查询`,
              429,
            );
          }
          reservedDiscoveryRpcs += 1;
          const query = z.string().trim().min(1).parse(msg.payload.query);
          const limit =
            msg.payload.limit === undefined
              ? undefined
              : z.number().int().min(1).max(50).parse(msg.payload.limit);
          value = await input.search(query, limit);
        } else if (msg.op === 'definition') {
          if (reservedDiscoveryRpcs >= maxDiscoveryRpcs) {
            throw new AppError(
              'CODE_MODE_DISCOVERY_LIMIT',
              `单次代码编排最多允许执行 ${maxDiscoveryRpcs} 次工具检索/定义查询`,
              429,
            );
          }
          reservedDiscoveryRpcs += 1;
          const toolId = z.string().min(1).parse(msg.payload.toolId);
          value = await input.definition(toolId);
        } else if (msg.op === 'call') {
          // Reserve call budget synchronously BEFORE awaiting upstream to block parallel bypasses.
          if (reservedCalls >= maxCalls) {
            throw new AppError(
              'CODE_MODE_CALL_LIMIT',
              `单次代码编排最多允许调用 ${maxCalls} 次工具`,
              429,
            );
          }
          reservedCalls += 1;
          const toolId = z.string().min(1).parse(msg.payload.toolId);
          const args = z.record(z.string(), z.unknown()).default({}).parse(msg.payload.arguments);
          const callStart = performance.now();
          const raw = await input.call(toolId, args, execAbort.signal);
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
          const valueJson = JSON.stringify(value === undefined ? null : value);
          worker.postMessage({ type: 'rpc-result', id: msg.id, ok: true, valueJson });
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
      } finally {
        inFlightRpcs = Math.max(0, inFlightRpcs - 1);
      }
    }
  });
}
