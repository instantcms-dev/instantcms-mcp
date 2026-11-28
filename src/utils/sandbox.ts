/**
 * Песочница режима `code`: исполнение скрипта модели в изоляции QuickJS.
 *
 * Почему QuickJS, а не `node:vm` и не дочерний процесс:
 *  - `node:vm` — не граница безопасности (побег в одну строку), для режима,
 *    где код пишет LLM, этого мало;
 *  - `node --permission` на Node 22 блокирует fs и child_process, но НЕ сеть
 *    (проверено на 22.23.4), то есть дырка остаётся;
 *  - QuickJS собран в WASM и по построению не имеет ни `fs`, ни `net`, ни
 *    `process` — наружу видны только функции, которые мы положим сами.
 *
 * Изоляция здесь не самоцель, а способ не тащить в контекст модели всё, что
 * вернули промежуточные вызовы: скрипт перебирает справочники внутри
 * песочницы и печатает только итог.
 *
 * Почему SYNC-вариант, а не ASYNCIFY. Проверено на quickjs-emscripten 0.32:
 * asyncify-вариант ломается, когда в одном процессе за жизнь модуля делается
 * несколько приостановок подряд (второй `await` в скрипте возвращается
 * отказом/зависанием), а освобождение рантайма роняет WASM с assertion
 * `ref_count == 0`. Поэтому:

 *  - модуль/рантайм/контекст создаются ОДИН раз и переиспользуются;
 *  - хост-функция возвращает не значение, а `newPromise()`, который
 *    разрешается, когда хендлер инструмента отработает;
 *  - между разрешением промиса и продолжением скрипта прокручивается очередь
 *    задач VM (`runtime.executePendingJobs`), как и описано в README библиотеки.
 *
 * Рантайм не освобождается: у QuickJS это assertions при живых объектах, а
 * переиспользование одного контекста дешевле и безопаснее. Плата — состояние
 * `globalThis` между запусками; после каждого скрипта мы убираем свои свойства,
 * а переменные внутри скрипта умирают вместе с его функцией.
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

/** Лимиты исполнения. */
export interface SandboxLimits {
  /** Общий дедлайн скрипта, мс. */
  timeoutMs: number;
  /** Сколько символов вывода отдаём модели. */
  maxOutputBytes: number;
  /** Сколько вызовов API разрешено за скрипт. */
  maxCalls: number;
  /** Предел размера одного ответа инструмента, символов. */
  maxResultBytes: number;
  /** Предел памяти изолята, байт. */
  memoryLimitBytes: number;
}

export const DEFAULT_LIMITS: SandboxLimits = {
  timeoutMs: 10_000,
  maxOutputBytes: 8_000,
  maxCalls: 200,
  maxResultBytes: 1_000_000,
  memoryLimitBytes: 64 * 1024 * 1024,
};

/** Запись о вызове инструмента из скрипта — единственная наблюдаемость режима. */
export interface SandboxCallRecord {
  tool: string;
  ok: boolean;
  ms: number;
  bytes: number;
  error?: string;
}

export interface SandboxFailure {
  message: string;
  stack?: string;
  code?: string;
}

export interface SandboxOutcome {
  output: string;
  calls: SandboxCallRecord[];
  error?: SandboxFailure;
  timedOut: boolean;
  truncatedOutput: boolean;
  durationMs: number;
}

/** Минимальный контракт API, который видит скрипт. */
export interface SandboxApi {
  /** Имена доступных функций (1:1 с именами инструментов). */
  names: readonly string[];
  /** Вызов инструмента. Возвращает конверт, а не исключение. */
  invoke(
    name: string,
    args: unknown
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: { code: string; message: string } }>;
  /** Справка: без аргумента — индекс, с именем — описание и JSON Schema. */
  help(name?: string | null): unknown;
  /**
   * Инструменты, которые существуют, но недоступны в песочнице (write).
   * Нужны, чтобы обращение к ним давало внятную ошибку, а не `not a function`.
   */
  unavailable?: readonly string[];
}

interface SandboxState {
  module: QuickJSWASMModule;
  runtime: QuickJSRuntime;
  context: QuickJSContext;
  /** После прерывания/OOM контекст может быть непригоден — тогда берём новый. */
  poisoned: boolean;
}

let statePromise: Promise<SandboxState> | null = null;

async function createState(limits: SandboxLimits): Promise<SandboxState> {
  const module = await newQuickJSWASMModule(RELEASE_SYNC);
  const runtime = module.newRuntime({ memoryLimitBytes: limits.memoryLimitBytes });
  const context = runtime.newContext();
  return { module, runtime, context, poisoned: false };
}

async function getState(limits: SandboxLimits): Promise<SandboxState> {
  if (statePromise) {
    const current = await statePromise;
    if (!current.poisoned && current.runtime.alive && current.context.alive) return current;
    statePromise = createState(limits);
  } else {
    statePromise = createState(limits);
  }
  return statePromise;
}

const json = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return JSON.stringify(String(value));
  }
};

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Строковое представление хендла для `console.*`. */
function formatHandle(context: QuickJSContext, handle: QuickJSHandle): string {
  const value = context.dump(handle);
  if (typeof value === 'string') return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (typeof value === 'undefined') return 'undefined';
  if (value === null) return 'null';
  try {
    return JSON.stringify(value);
  } catch {
    /* istanbul ignore next -- dump() уже сериализует объекты в строку */
    return String(value);
  }
}

/**
 * Скрипт-обвязка внутри изолята: превращает `__call`/`__help` в удобный
 * `instantcms.*`. Имена инструментов — валидные идентификаторы, поэтому
 * плоский объект работает без Proxy.
 */
function bootstrapCode(names: readonly string[], unavailable: readonly string[]): string {
  return `(function(){
  const names = ${json(names)};
  const forbidden = ${json(unavailable)};
  // Хост-функции возвращают промис, который разрешается, когда инструмент
  // отработает, поэтому вызовы асинхронные и требуют await.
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
  // Отсутствующее имя — не undefined, а понятная ошибка: иначе модель получает
  // «instantcms.maria_execute_query is not a function» и не понимает, что дело
  // в режиме, а не в опечатке.
  const explain = (name) => {
    if (forbidden.indexOf(name) >= 0) {
      return 'Инструмент «' + name + '» изменяет состояние и в режиме code недоступен — он работает в режиме tools, где каждый вызов одобряется отдельно.';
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

/** Имена собственных свойств globalThis внутри изолята. */
function readGlobalNames(context: QuickJSContext): string[] {
  const probe = context.evalCode('Object.getOwnPropertyNames(globalThis)');
  /* istanbul ignore if -- eval не падает на живом контексте */
  if (probe.error) {
    probe.error.dispose();
    return [];
  }
  const names = context.dump(probe.value);
  probe.value.dispose();
  return Array.isArray(names) ? names.map(String) : [];
}

/** Удаляет глобалы, появившиеся за время скрипта (состояние между запусками). */
function dropNewGlobals(context: QuickJSContext, baseline: readonly string[]): void {
  if (baseline.length === 0) return;
  const result = context.evalCode(`(() => {
  const keep = new Set(${json(baseline)});
  let removed = 0;
  for (const key of Object.getOwnPropertyNames(globalThis)) {
    if (keep.has(key)) continue;
    try { if (delete globalThis[key]) removed++; } catch (error) { /* non-configurable */ }
  }
  return removed;
})()`);
  /* istanbul ignore if -- eval не падает на живом контексте */
  if (result.error) {
    result.error.dispose();
    return;
  }
  result.value.dispose();
}

export async function runSandboxScript(
  code: string,
  api: SandboxApi,
  limits: SandboxLimits = DEFAULT_LIMITS
): Promise<SandboxOutcome> {
  const started = Date.now();
  const deadline = started + limits.timeoutMs;
  const calls: SandboxCallRecord[] = [];
  const chunks: string[] = [];
  let bytes = 0;
  let truncatedOutput = false;
  let callCount = 0;
  let timedOut = false;

  const { runtime, context } = await getState(limits);
  const handles: QuickJSHandle[] = [];
  const deferreds: QuickJSDeferredPromise[] = [];

  const append = (kind: string, args: QuickJSHandle[]): void => {
    if (truncatedOutput) return;
    const line = args.map(handle => formatHandle(context, handle)).join(' ');
    const text = kind === 'log' ? line : `[${kind}] ${line}`;
    const size = Buffer.byteLength(text, 'utf8') + 1;
    if (bytes + size > limits.maxOutputBytes) {
      truncatedOutput = true;
      return;
    }
    bytes += size;
    chunks.push(text);
  };

  /** Разрешение/отклонение отложенного промиса + прокрутка очереди задач VM. */
  const settleDeferred = (
    deferred: QuickJSDeferredPromise,
    payload: { ok: true; text: string } | { ok: false; message: string }
  ): void => {
    try {
      if (payload.ok) {
        deferred.resolve(context.newString(payload.text));
      } else {
        deferred.reject(context.newError(new Error(payload.message)));
      }
    } catch {
      /* istanbul ignore next -- контекст умирает только при прерывании/OOM */
      return;
    }
    // Продолжение скрипта лежит в очереди задач: без прокрутки await не
    // проснётся. Планируем вне стека VM, чтобы не переиспользовать контекст
    // во время исполнения хост-функции.
    setImmediate(() => {
      try {
        if (runtime.alive) runtime.executePendingJobs();
      } catch {
        // см. выше
      }
    });
  };

  const dispatch = (name: string, rawArgs: string, deferred: QuickJSDeferredPromise): void => {
    callCount += 1;
    const callStarted = Date.now();
    if (callCount > limits.maxCalls) {
      calls.push({ tool: name, ok: false, ms: 0, bytes: 0, error: 'CALL_LIMIT' });
      settleDeferred(deferred, {
        ok: false,
        message: `Превышен лимит вызовов API: ${limits.maxCalls} за скрипт. Разбейте работу на несколько run_code.`,
      });
      return;
    }
    let args: unknown;
    try {
      args = rawArgs.trim() === '' ? {} : JSON.parse(rawArgs);
    } catch {
      args = {};
    }
    void (async () => {
      try {
        const result = await api.invoke(name, args);
        const serialized = json(result);
        if (Buffer.byteLength(serialized, 'utf8') > limits.maxResultBytes) {
          calls.push({
            tool: name,
            ok: false,
            ms: Date.now() - callStarted,
            bytes: 0,
            error: 'RESULT_TOO_LARGE',
          });
          settleDeferred(deferred, {
            ok: false,
            message: `Ответ инструмента больше ${limits.maxResultBytes} символов — запросите меньше данных (brief/limit/page).`,
          });
          return;
        }
        calls.push({
          tool: name,
          ok: (result as { ok: boolean }).ok,
          ms: Date.now() - callStarted,
          bytes: Buffer.byteLength(serialized, 'utf8'),
        });
        settleDeferred(deferred, { ok: true, text: serialized });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        calls.push({
          tool: name,
          ok: false,
          ms: Date.now() - callStarted,
          bytes: 0,
          error: message.slice(0, 200),
        });
        settleDeferred(deferred, { ok: false, message });
      }
    })();
  };

  try {
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));

    // console.* внутри изолята пишет в буфер, а не в stdout процесса.
    const consoleHandle = context.newObject();
    for (const kind of ['log', 'info', 'warn', 'error'] as const) {
      const fn = context.newFunction(kind, (...args: QuickJSHandle[]) => {
        append(kind, args);
      });
      context.setProp(consoleHandle, kind, fn);
      handles.push(fn);
    }
    handles.push(consoleHandle);
    context.setProp(context.global, 'console', consoleHandle);

    const callHandle = context.newFunction('__call', (nameHandle, argsHandle) => {
      const name = context.getString(nameHandle);
      const rawArgs = context.getString(argsHandle);
      const deferred = context.newPromise();
      deferreds.push(deferred);
      dispatch(name, rawArgs, deferred);
      return deferred.handle;
    });
    handles.push(callHandle);
    context.setProp(context.global, '__call', callHandle);

    const helpHandle = context.newFunction('__help', nameHandle => {
      const name = context.getString(nameHandle);
      return context.newString(json(api.help(name === '' ? null : name)));
    });
    handles.push(helpHandle);
    context.setProp(context.global, '__help', helpHandle);

    const bootstrap = context.evalCode(
      bootstrapCode(api.names, api.unavailable ?? []),
      'bootstrap.js'
    );
    /* istanbul ignore if -- bootstrap-код генерируется здесь же и валиден */
    if (bootstrap.error) {
      const failure = context.dump(bootstrap.error) as { message?: string; stack?: string };
      bootstrap.error.dispose();
      return {
        output: chunks.join('\n'),
        calls,
        error: {
          message: failure?.message ?? 'Ошибка инициализации песочницы',
          stack: failure?.stack,
        },
        timedOut: false,
        truncatedOutput,
        durationMs: Date.now() - started,
      };
    }
    bootstrap.value.dispose();

    // Снимок глобалов до запуска: после скрипта удаляем всё, что он завёл в
    // globalThis, иначе состояние протекает между запусками (проверено:
    // `globalThis.leak = 42` было видно в следующем run_code).
    const baseline = readGlobalNames(context);

    // Скрипт оборачивается в async-функцию: `await` — обычная практика модели,
    // а верхний промис мы дождёмся сами через очередь задач VM.
    const userCode = `(async () => {\n"use strict";\n${code}\n})()`;
    const result = context.evalCode(userCode, 'run-code.js');
    if (result.error) {
      const failure = context.dump(result.error) as {
        message?: string;
        stack?: string;
        name?: string;
      };
      result.error.dispose();
      const message = failure?.message ?? 'Неизвестная ошибка исполнения';
      timedOut = /interrupted|out of memory/i.test(message);
      if (timedOut) statePromise = Promise.resolve({ ...(await statePromise!), poisoned: true });
      return {
        output: chunks.join('\n'),
        calls,
        error: {
          message: timedOut
            ? `Скрипт прерван: превышен дедлайн ${limits.timeoutMs} мс или лимит памяти.`
            : message,
          stack: failure?.stack,
        },
        timedOut,
        truncatedOutput,
        durationMs: Date.now() - started,
      };
    }

    const topHandle = result.value;
    let state = context.getPromiseState(topHandle);
    while (state.type === 'pending') {
      if (Date.now() > deadline) {
        timedOut = true;
        break;
      }
      const jobs = runtime.executePendingJobs();
      /* istanbul ignore if -- ошибка задач ловится только на OOM/прерывании */
      if (jobs.error) {
        const dumped = context.dump(jobs.error) as { message?: string; stack?: string };
        jobs.error.dispose();
        topHandle.dispose();
        return {
          output: chunks.join('\n'),
          calls,
          error: {
            message: dumped?.message ?? 'Ошибка в очереди задач песочницы',
            stack: dumped?.stack,
          },
          timedOut: /interrupted/i.test(dumped?.message ?? ''),
          truncatedOutput,
          durationMs: Date.now() - started,
        };
      }
      await tick();
      state = context.getPromiseState(topHandle);
    }

    let failure: SandboxFailure | undefined;
    if (state.type === 'rejected') {
      const dumped = context.dump(state.error) as {
        message?: string;
        stack?: string;
        name?: string;
      };
      state.error.dispose();
      const message = dumped?.message ?? 'Скрипт завершился отказом промиса';
      timedOut = timedOut || /interrupted/i.test(message);
      failure = { message, stack: dumped?.stack, code: dumped?.name };
    } else if (state.type === 'fulfilled' && !state.notAPromise) {
      state.value.dispose();
    }
    topHandle.dispose();

    if (timedOut && !failure) {
      failure = { message: `Скрипт не завершился за ${limits.timeoutMs} мс` };
    }
    dropNewGlobals(context, baseline);
    if (failure) {
      statePromise = Promise.resolve({ ...(await statePromise!), poisoned: true });
    }

    return {
      output: chunks.join('\n'),
      calls,
      ...(failure ? { error: failure } : {}),
      timedOut,
      truncatedOutput,
      durationMs: Date.now() - started,
    };
  } finally {
    // Снимаем ссылки из globalThis и освобождаем хендлы — иначе следующий
    // запуск получит мусор, а контекст будет расти.
    for (const key of ['console', '__call', '__help', 'instantcms']) {
      try {
        context.setProp(context.global, key, context.undefined);
      } catch {
        // Контекст мог умереть — чистим, что можем.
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
      runtime.removeInterruptHandler();
    } catch {
      // см. выше
    }
  }
}

/** Прогрев WASM: полезно вызвать при старте сервера в режиме `code`. */
export async function warmupSandbox(): Promise<void> {
  await getState(DEFAULT_LIMITS);
}
