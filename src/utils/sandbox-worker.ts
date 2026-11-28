/**
 * Воркер песочницы: единственное место, где исполняется код модели.
 *
 * Зачем отдельный процесс. Проверки на 1.9.0 показали три проблемы одного
 * процесса с VM:
 *
 *  1. два одновременных `run_code` смешивали вывод и результат (общий
 *     `globalThis` и общий `console`);
 *  2. скрипт мог объявить неконфигурируемое свойство `globalThis` и его
 *     значение было видно следующему запуску — утечка между запросами;
 *  3. глубоко вложенный JSON или выражение переполняли WASM-стек внутри
 *     парсера QuickJS, и `RangeError` из wasm **убивал весь процесс
 *     MCP-сервера** — одна строка кода роняла сервер.
 *
 * Первые две лечатся очисткой и проверкой, третья — только изоляцией:
 * падение воркера супервизор переживает и перезапускает его. Заодно воркер
 * получает жёсткие `--max-old-space-size` и один активный скрипт за раз.
 *
 * Протокол IPC (родитель ↔ воркер) описан в `sandbox.ts`.
 */
import {
  RELEASE_SYNC,
  newQuickJSWASMModule,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSRuntime,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten';

interface WorkerLimits {
  timeoutMs: number;
  maxOutputBytes: number;
  maxCalls: number;
  maxResultBytes: number;
  memoryLimitBytes: number;
}

interface CallRecord {
  tool: string;
  ok: boolean;
  ms: number;
  bytes: number;
  error?: string;
}

interface RunRequest {
  type: 'run';
  code: string;
  names: readonly string[];
  unavailable: readonly string[];
  hostRestricted?: readonly string[];
  limits: WorkerLimits;
}

interface ParentReply {
  type: 'call-result' | 'help-result';
  id: number;
  payload: string;
}

const send = (message: unknown): void => {
  if (process.send) process.send(message);
};

let modulePromise: Promise<QuickJSWASMModule> | null = null;
let runtime: QuickJSRuntime | null = null;
let context: QuickJSContext | null = null;

const getRuntime = async (limits: WorkerLimits): Promise<QuickJSRuntime> => {
  if (!modulePromise) modulePromise = newQuickJSWASMModule(RELEASE_SYNC);
  const module = await modulePromise;
  if (!runtime || !runtime.alive) {
    runtime = module.newRuntime({
      memoryLimitBytes: limits.memoryLimitBytes,
      // Лимит стека QuickJS. 512 КБ уже переполняют WASM-стек и роняют
      // процесс fatal-RangeError'ом (проверено на 0.32: 512 → FATAL,
      // 256 и ниже → обычная ошибка «stack overflow»). Поэтому 256 КБ:
      // бесконечная рекурсия становится отказом скрипта, а не падением воркера.
      maxStackSizeBytes: 256 * 1024,
    });
  }
  return runtime;
};

const getContext = (rt: QuickJSRuntime): QuickJSContext => {
  if (!context || !context.alive) context = rt.newContext();
  return context;
};

/** Запрос к родителю: инструменты и справка живут там. */
const pendingRequests = new Map<number, (payload: string) => void>();
let requestId = 0;

const askParent = (type: 'call' | 'help', payload: Record<string, unknown>): Promise<string> =>
  new Promise(resolve => {
    const id = ++requestId;
    pendingRequests.set(id, resolve);
    send({ type, id, ...payload });
  });

const json = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return JSON.stringify(String(value));
  }
};

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

function formatHandle(ctx: QuickJSContext, handle: QuickJSHandle): string {
  const value = ctx.dump(handle);
  if (typeof value === 'string') return value;
  if (typeof value === 'undefined') return 'undefined';
  if (value === null) return 'null';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function bootstrapCode(
  names: readonly string[],
  unavailable: readonly string[],
  hostRestricted: readonly string[]
): string {
  return `(function(){
  const names = ${json(names)};
  const forbidden = ${json(unavailable)};
  const hostOff = ${json(hostRestricted)};
  const call = (name) => async (args) => {
    const payload = JSON.stringify(args === undefined ? {} : args);
    const raw = await __call(name, payload);
    const res = JSON.parse(raw);
    if (!res.ok) { const err = new Error(res.error.message); err.name = res.error.code; err.code = res.error.code; throw err; }
    return res.data;
  };
  const api = {};
  for (const name of names) api[name] = call(name);
  api.help = async (name) => JSON.parse(await __help(typeof name === 'string' ? name : ''));
  const explain = (name) => {
    if (forbidden.indexOf(name) >= 0) {
      return 'Инструмент «' + name + '» изменяет состояние и в режиме code недоступен — он работает в режиме tools, где каждый вызов одобряется отдельно.';
    }
    if (hostOff.indexOf(name) >= 0) {
      return 'Инструмент «' + name + '» читает данные хоста (БД, файлы, сеть) и в режиме code выключен по умолчанию. Включить: INSTANTCMS_MCP_CODE_ACCESS=host (или вызывать в режиме tools).';
    }
    return 'Нет инструмента «' + name + '». Список доступного: instantcms.help()';
  };
  globalThis.instantcms = new Proxy(api, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (prop === 'help') return target.help;
      const fn = target[prop];
      if (fn) return fn;
      return function missing() { throw new Error(explain(prop)); };
    },
  });
})();`;
}

function readGlobalNames(ctx: QuickJSContext): string[] {
  const probe = ctx.evalCode('Object.getOwnPropertyNames(globalThis)');
  if (probe.error) {
    probe.error.dispose();
    return [];
  }
  const names = ctx.dump(probe.value);
  probe.value.dispose();
  return Array.isArray(names) ? names.map(String) : [];
}

async function handleRun(request: RunRequest): Promise<void> {
  const started = Date.now();
  const deadline = started + request.limits.timeoutMs;
  const chunks: string[] = [];
  let bytes = 0;
  let truncatedOutput = false;
  let callCount = 0;
  const calls: CallRecord[] = [];

  let rt: QuickJSRuntime;
  try {
    rt = await getRuntime(request.limits);
  } catch (error) {
    send({
      type: 'done',
      outcome: {
        output: '',
        calls: [],
        error: { message: `Не удалось инициализировать песочницу: ${String(error)}` },
        timedOut: false,
        truncatedOutput: false,
        durationMs: Date.now() - started,
      },
    });
    return;
  }
  const ctx = getContext(rt);
  const handles: QuickJSHandle[] = [];
  const deferreds: QuickJSDeferredPromise[] = [];

  const append = (kind: string, args: QuickJSHandle[]): void => {
    if (truncatedOutput) return;
    const line = args.map(handle => formatHandle(ctx, handle)).join(' ');
    const text = kind === 'log' ? line : `[${kind}] ${line}`;
    const size = Buffer.byteLength(text, 'utf8') + 1;
    if (bytes + size > request.limits.maxOutputBytes) {
      truncatedOutput = true;
      return;
    }
    bytes += size;
    chunks.push(text);
    // Дублируем в родитель: если воркер упадёт посреди скрипта (WASM-стек),
    // частичный вывод не потеряется.
    send({ type: 'log', text });
  };

  const settle = (
    deferred: QuickJSDeferredPromise,
    payload: { ok: true; text: string } | { ok: false; message: string }
  ): void => {
    try {
      if (payload.ok) deferred.resolve(ctx.newString(payload.text));
      else deferred.reject(ctx.newError(new Error(payload.message)));
    } catch {
      return;
    }
    setImmediate(() => {
      try {
        if (rt.alive) rt.executePendingJobs();
      } catch {
        // Контекст уже не годится — супервизор это увидит по результату.
      }
    });
  };

  const dispatch = (name: string, rawArgs: string, deferred: QuickJSDeferredPromise): void => {
    callCount += 1;
    const callStarted = Date.now();
    if (callCount > request.limits.maxCalls) {
      calls.push({ tool: name, ok: false, ms: 0, bytes: 0, error: 'CALL_LIMIT' });
      settle(deferred, {
        ok: false,
        message: `Превышен лимит вызовов API: ${request.limits.maxCalls} за скрипт. Разбейте работу на несколько run_code.`,
      });
      return;
    }
    void (async () => {
      try {
        const raw = await askParent('call', { name, argsJson: rawArgs });
        const envelope = JSON.parse(raw) as {
          ok: boolean;
          data?: unknown;
          error?: { code?: string; message: string };
        };
        const serialized = raw;
        calls.push({
          tool: name,
          ok: envelope.ok,
          ms: Date.now() - callStarted,
          bytes: Buffer.byteLength(serialized, 'utf8'),
          ...(envelope.ok
            ? {}
            : { error: (envelope.error?.code ?? envelope.error?.message ?? '').slice(0, 200) }),
        });
        settle(deferred, { ok: true, text: serialized });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        calls.push({
          tool: name,
          ok: false,
          ms: Date.now() - callStarted,
          bytes: 0,
          error: message.slice(0, 200),
        });
        settle(deferred, { ok: false, message });
      }
    })();
  };

  let timedOut = false;
  let failure: { message: string; stack?: string; code?: string } | undefined;

  try {
    rt.setInterruptHandler(shouldInterruptAfterDeadline(deadline));

    const consoleHandle = ctx.newObject();
    for (const kind of ['log', 'info', 'warn', 'error'] as const) {
      const fn = ctx.newFunction(kind, (...args: QuickJSHandle[]) => {
        append(kind, args);
      });
      ctx.setProp(consoleHandle, kind, fn);
      handles.push(fn);
    }
    handles.push(consoleHandle);
    ctx.setProp(ctx.global, 'console', consoleHandle);

    const callHandle = ctx.newFunction('__call', (nameHandle, argsHandle) => {
      const name = ctx.getString(nameHandle);
      const rawArgs = ctx.getString(argsHandle);
      const deferred = ctx.newPromise();
      deferreds.push(deferred);
      dispatch(name, rawArgs, deferred);
      return deferred.handle;
    });
    handles.push(callHandle);
    ctx.setProp(ctx.global, '__call', callHandle);

    const helpHandle = ctx.newFunction('__help', nameHandle => {
      const name = ctx.getString(nameHandle);
      // help запрашивается у родителя синхронно нельзя — отдаём промис.
      const deferred = ctx.newPromise();
      deferreds.push(deferred);
      void (async () => {
        try {
          const payload = await askParent('help', { name });
          settle(deferred, { ok: true, text: payload });
        } catch (error) {
          settle(deferred, { ok: false, message: String(error) });
        }
      })();
      return deferred.handle;
    });
    handles.push(helpHandle);
    ctx.setProp(ctx.global, '__help', helpHandle);

    const bootstrap = ctx.evalCode(
      bootstrapCode(request.names, request.unavailable, request.hostRestricted ?? []),
      'bootstrap.js'
    );
    if (bootstrap.error) {
      const dumped = ctx.dump(bootstrap.error) as { message?: string };
      bootstrap.error.dispose();
      failure = { message: dumped?.message ?? 'Ошибка инициализации песочницы' };
    } else {
      bootstrap.value.dispose();

      const baseline = readGlobalNames(ctx);
      const userCode = `(async () => {\n"use strict";\n${request.code}\n})()`;
      const result = ctx.evalCode(userCode, 'run-code.js');

      if (result.error) {
        const dumped = ctx.dump(result.error) as {
          message?: string;
          stack?: string;
          name?: string;
        };
        result.error.dispose();
        const message = dumped?.message ?? 'Неизвестная ошибка исполнения';
        timedOut = /interrupted|out of memory/i.test(message);
        failure = {
          message: timedOut
            ? `Скрипт прерван: превышен дедлайн ${request.limits.timeoutMs} мс или лимит памяти.`
            : message,
          ...(dumped?.stack ? { stack: dumped.stack } : {}),
          ...(dumped?.name ? { code: dumped.name } : {}),
        };
      } else {
        const topHandle = result.value;
        let state = ctx.getPromiseState(topHandle);
        while (state.type === 'pending') {
          if (Date.now() > deadline) {
            timedOut = true;
            break;
          }
          const jobs = rt.executePendingJobs();
          if (jobs.error) {
            const dumped = ctx.dump(jobs.error) as { message?: string; stack?: string };
            jobs.error.dispose();
            failure = { message: dumped?.message ?? 'Ошибка в очереди задач песочницы' };
            break;
          }
          await tick();
          state = ctx.getPromiseState(topHandle);
        }

        if (state.type === 'rejected') {
          const dumped = ctx.dump(state.error) as {
            message?: string;
            stack?: string;
            name?: string;
          };
          state.error.dispose();
          const message = dumped?.message ?? 'Скрипт завершился отказом промиса';
          timedOut = timedOut || /interrupted/i.test(message);
          failure = {
            message,
            ...(dumped?.stack ? { stack: dumped.stack } : {}),
            ...(dumped?.name ? { code: dumped.name } : {}),
          };
        } else if (state.type === 'fulfilled' && !state.notAPromise) {
          state.value.dispose();
        }
        topHandle.dispose();
        if (timedOut && !failure) {
          failure = { message: `Скрипт не завершился за ${request.limits.timeoutMs} мс` };
        }

        // Очистка состояния: удаляем всё, чего не было до скрипта. Если
        // остались неконфигурируемые свойства — контекст больше не годится
        // для следующих запусков, воркер завершает себя, супервизор поднимет
        // новый процесс.
        const leftover = dropNewGlobals(ctx, baseline);
        if (leftover > 0) {
          send({
            type: 'done',
            outcome: {
              output: chunks.join('\n'),
              calls,
              error: {
                message:
                  'Скрипт оставил неконфигурируемые свойства globalThis; песочница перезапущена. Перезапустите скрипт.',
              },
              timedOut: false,
              truncatedOutput,
              durationMs: Date.now() - started,
              restart: true,
            },
          });
          process.exit(0);
        }
      }
    }
  } finally {
    for (const key of ['console', '__call', '__help', 'instantcms']) {
      try {
        ctx.setProp(ctx.global, key, ctx.undefined);
      } catch {
        // контекст мог умереть
      }
    }
    for (const deferred of deferreds) {
      try {
        deferred.dispose();
      } catch {
        // см. выше
      }
    }
    for (const handle of handles) {
      try {
        if (handle.alive) handle.dispose();
      } catch {
        // см. выше
      }
    }
    try {
      rt.removeInterruptHandler();
    } catch {
      // см. выше
    }
  }

  send({
    type: 'done',
    outcome: {
      output: chunks.join('\n'),
      calls,
      ...(failure ? { error: failure } : {}),
      timedOut,
      truncatedOutput,
      durationMs: Date.now() - started,
    },
  });
}

/** Удаляет глобалы, появившиеся за время скрипта. Возвращает число оставшихся. */
function dropNewGlobals(ctx: QuickJSContext, baseline: readonly string[]): number {
  if (baseline.length === 0) return 0;
  const result = ctx.evalCode(`(() => {
  const keep = new Set(${json(baseline)});
  let kept = 0;
  for (const key of Object.getOwnPropertyNames(globalThis)) {
    if (keep.has(key)) continue;
    try { if (!delete globalThis[key]) kept++; } catch (error) { kept++; }
  }
  return kept;
})()`);
  if (result.error) {
    result.error.dispose();
    return 0;
  }
  const leftover = ctx.dump(result.value);
  result.value.dispose();
  return typeof leftover === 'number' ? leftover : 0;
}

process.on('message', (message: ParentReply | { type: 'ping' } | RunRequest) => {
  if (message.type === 'run') {
    void handleRun(message);
    return;
  }
  if (message.type === 'ping') {
    void getRuntime({
      timeoutMs: 0,
      maxOutputBytes: 0,
      maxCalls: 0,
      maxResultBytes: 0,
      memoryLimitBytes: 64 * 1024 * 1024,
    }).then(() => send({ type: 'pong' }));
    return;
  }
  if (message.type === 'call-result' || message.type === 'help-result') {
    const resolve = pendingRequests.get(message.id);
    if (resolve) {
      pendingRequests.delete(message.id);
      resolve(message.payload);
    }
  }
});

// Родитель закрыл канал — выходим, чтобы не остаться сиротой.
process.on('disconnect', () => process.exit(0));
