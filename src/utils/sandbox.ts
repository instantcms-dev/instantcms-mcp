/**
 * Супервизор песочницы режима `code`.
 *
 * Скрипт модели исполняется в отдельном процессе (`sandbox-worker.ts`), а этот
 * модуль отвечает за его жизнь и за проксирование вызовов инструментов:
 *
 *   run_code → supervisor ──IPC──► worker (QuickJS)
 *                   ▲                 │
 *                   └── handlers ─────┘  (инструменты живут в родителе)
 *
 * Почему процесс, а не VM в текущем. Динамические пробы 1.9.0 показали три
 * проблемы одного процесса:
 *
 *  1. два одновременных `run_code` смешивали вывод и результат — общий
 *     `globalThis` и общий `console` (в HTTP-режиме это утечка между
 *     запросами);
 *  2. неконфигурируемое свойство `globalThis`, созданное скриптом, было видно
 *     следующему запуску — тоже утечка;
 *  3. глубоко вложенный JSON/выражение переполняли WASM-стек внутри парсера
 *     QuickJS, и `RangeError` из wasm **убивал процесс MCP-сервера** —
 *     удалённый DoS одной строкой кода.
 *
 * Первые две закрываются очисткой и проверкой в воркере, третья — только
 * изоляцией: падение воркера супервизор переживает и поднимает новый. Плюс
 * воркер стартует с `--max-old-space-size=256`, а очередь гарантирует, что
 * одновременно исполняется ровно один скрипт.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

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
  /** Воркер попросил перезапуск (остались неконфигурируемые глобалы). */
  restart?: boolean;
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
  /**
   * Read-only инструменты, выключенные в песочнице из-за доступа к хосту
   * (БД, файловая система, сеть). Сообщение об ошибке другое: дело не в записи,
   * а в том, что доступ к хосту не включён оператором.
   */
  hostRestricted?: readonly string[];
}

interface WorkerHandle {
  child: ChildProcess;
  buffer: string;
  stderr: string;
}

let worker: WorkerHandle | null = null;

/** Очередь: одновременно в воркере исполняется ровно один скрипт. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Сколько скриптов может ждать в очереди.
 *
 * Без ограничения поток HTTP-запросов копит работу: каждый `run_code` держит
 * до 10 секунд CPU, и очередь растёт быстрее, чем пустеет. Превышение — отказ
 * сразу, а не через минуту ожидания.
 */
const MAX_QUEUED_RUNS = 8;
let queuedRuns = 0;

/**
 * Как запускать воркер.
 *
 * В собранном пакете это `node dist/utils/sandbox-worker.js`. В тестах
 * (ts-jest) рядом лежит только `.ts`, а `node --experimental-strip-types`
 * не годится: пакет объявлен CommonJS, и ESM-синтаксис в `.ts` не проходит.
 * Поэтому в тестах воркер запускается через `tsx` из devDependencies.
 */
export function resolveWorkerCommand(dir: string = __dirname): { command: string; args: string[] } {
  const jsFile = path.join(dir, 'sandbox-worker.js');
  if (existsSync(jsFile)) {
    return { command: process.execPath, args: ['--max-old-space-size=256', jsFile] };
  }
  const tsFile = path.join(dir, 'sandbox-worker.ts');
  const tsxBin = path.join(dir, '..', '..', 'node_modules', '.bin', 'tsx');
  if (existsSync(tsFile) && existsSync(tsxBin)) {
    return { command: tsxBin, args: [tsFile] };
  }
  // Последний шанс: Node без сборки (сработает в ESM-пакете или новее 22).
  return {
    command: process.execPath,
    args: ['--experimental-strip-types', '--max-old-space-size=256', tsFile],
  };
}

function spawnWorker(): WorkerHandle {
  const { command, args } = resolveWorkerCommand();
  const child = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    // Воркеру не нужны секреты родителя: инструменты вызываются через IPC,
    // а сам он исполняет только QuickJS.
    env: { PATH: process.env.PATH ?? '', NODE_OPTIONS: '' },
  });
  const handle: WorkerHandle = { child, buffer: '', stderr: '' };
  child.stderr?.on('data', chunk => {
    handle.stderr = `${handle.stderr}${chunk}`.slice(-4000);
  });
  child.on('exit', () => {
    if (worker === handle) worker = null;
  });
  return handle;
}

function ensureWorker(): WorkerHandle {
  if (!worker || worker.child.exitCode !== null || worker.child.killed) {
    worker = spawnWorker();
  }
  return worker;
}

/** Аккуратно завершает воркер (тесты, SIGINT). */
export async function shutdownSandbox(): Promise<void> {
  const current = worker;
  worker = null;
  if (!current) return;
  const { child } = current;
  if (child.exitCode !== null) return;
  await new Promise<void>(resolve => {
    /* istanbul ignore next -- эскалация SIGKILL, если воркер игнорирует SIGTERM */
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 1000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill();
  });
}

// При выходе сервера воркер не должен остаться сиротой.
/* istanbul ignore next -- хук процесса, в тестах не исполняется */
process.once('exit', () => {
  worker?.child.kill();
});

interface WorkerMessage {
  type: 'log' | 'call' | 'help' | 'done' | 'pong';
  text?: string;
  id?: number;
  name?: string;
  argsJson?: string;
  outcome?: SandboxOutcome;
}

/** Исполнение одного скрипта в уже поднятом (или новом) воркере. */
function runOnce(
  handle: WorkerHandle,
  code: string,
  api: SandboxApi,
  limits: SandboxLimits,
  startedAt: number
): Promise<SandboxOutcome> {
  const { child } = handle;
  const chunks: string[] = [];
  let settled = false;

  return new Promise<SandboxOutcome>(resolve => {
    const finish = (outcome: SandboxOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      resolve(outcome);
    };

    const fail = (message: string, extra: Partial<SandboxOutcome> = {}): void => {
      const stderr = handle.stderr.trim();
      finish({
        output: chunks.join('\n'),
        calls: [],
        error: {
          message: stderr ? `${message}\n${stderr.slice(-800)}` : message,
        },
        timedOut: false,
        truncatedOutput: false,
        durationMs: Date.now() - startedAt,
        ...extra,
      });
    };

    // Жёсткий таймаут супервизора: воркер сам ограничен дедлайном, но если он
    // завис в WASM (например, на гигантском парсинге) — убиваем принудительно.
    /* istanbul ignore next -- сработает только на зависании WASM: воркер
       сам ограничен дедлайном, и сюда мы попадаем лишь если он не ответил
       вообще (зависший WASM или забитый event loop). */
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      if (worker === handle) worker = null;
      fail('Песочница не ответила за отведённое время и была перезапущена', { timedOut: true });
    }, limits.timeoutMs + 5000);

    const onExit = (code: number | null): void => {
      if (worker === handle) worker = null;
      fail(`Песочница аварийно завершилась (код ${code ?? 'null'})`);
    };

    const onMessage = (message: WorkerMessage): void => {
      if (message.type === 'log') {
        /* istanbul ignore next -- воркер всегда присылает text */
        chunks.push(message.text ?? '');
        return;
      }
      if (message.type === 'done') {
        /* istanbul ignore next -- воркер всегда присылает outcome */
        const outcome = message.outcome ?? {
          output: chunks.join('\n'),
          calls: [],
          timedOut: false,
          truncatedOutput: false,
          durationMs: Date.now() - startedAt,
        };
        finish({ ...outcome, output: outcome.output || chunks.join('\n') });
        if (outcome.restart) {
          child.kill();
          if (worker === handle) worker = null;
        }
        return;
      }
      if (message.type === 'call') {
        /* istanbul ignore next -- id/name/argsJson формирует наш же воркер, дефолты защитные */
        const id = message.id ?? 0;
        /* istanbul ignore next -- см. выше */
        const name = message.name ?? '';
        let args: unknown;
        /* istanbul ignore next -- воркер всегда присылает валидный JSON */
        try {
          /* istanbul ignore next -- см. выше */
          args = message.argsJson?.trim() ? JSON.parse(message.argsJson) : {};
        } catch {
          /* istanbul ignore next -- воркер сериализует аргументы JSON.stringify */
          args = {};
        }
        void (async () => {
          let payload: string;
          try {
            const result = await api.invoke(name, args);
            payload = JSON.stringify(result);
            // Размер ответа ограничиваем здесь, в родителе: именно он знает
            // лимит, а воркер лишь фиксирует факт в журнале.
            if (Buffer.byteLength(payload, 'utf8') > limits.maxResultBytes) {
              payload = JSON.stringify({
                ok: false,
                error: {
                  code: 'RESULT_TOO_LARGE',
                  message: `Ответ инструмента больше ${limits.maxResultBytes} символов — запросите меньше данных (brief/limit/page).`,
                },
              });
            }
          } catch (error) {
            payload = JSON.stringify({
              ok: false,
              error: {
                code: 'TOOL_EXECUTION_ERROR',
                message: error instanceof Error ? error.message : String(error),
              },
            });
          }
          if (settled) return;
          child.send({ type: 'call-result', id, payload });
        })();
        return;
      }
      if (message.type === 'help') {
        /* istanbul ignore next -- id формирует наш же воркер */
        const id = message.id ?? 0;
        let payload: string;
        try {
          payload = JSON.stringify(api.help(message.name ?? null));
        } catch (error) {
          payload = JSON.stringify({ error: { message: String(error) } });
        }
        child.send({ type: 'help-result', id, payload });
      }
    };

    child.on('message', onMessage);
    child.on('exit', onExit);
    child.send({
      type: 'run',
      code,
      names: api.names,
      unavailable: api.unavailable ?? [],
      hostRestricted: api.hostRestricted ?? [],
      limits,
    });
  });
}

/**
 * Прогоняет скрипт в песочнице.
 *
 * Вызовы сериализуются: воркер один, второй скрипт ждёт первого. Это не
 * только про корректность (общий `globalThis`), но и про справедливость: один
 * тяжёлый скрипт не съест CPU у нескольких параллельных HTTP-запросов.
 */
export async function runSandboxScript(
  code: string,
  api: SandboxApi,
  limits: SandboxLimits = DEFAULT_LIMITS
): Promise<SandboxOutcome> {
  if (queuedRuns >= MAX_QUEUED_RUNS) {
    return {
      output: '',
      calls: [],
      error: {
        message: `Слишком много одновременных run_code (лимит очереди ${MAX_QUEUED_RUNS}). Повторите позже или разбейте работу на меньшее число вызовов.`,
      },
      timedOut: false,
      truncatedOutput: false,
      durationMs: 0,
    };
  }
  queuedRuns += 1;
  const task = queue.then(async () => {
    const startedAt = Date.now();
    try {
      const handle = ensureWorker();
      return await runOnce(handle, code, api, limits, startedAt);
    } finally {
      queuedRuns -= 1;
    }
  });
  // Очередь не должна «залипать» на отказе предыдущего скрипта.
  queue = task.catch(() => undefined);
  return task;
}

let warmed = false;

/** Прогрев: поднять воркер и загрузить WASM до первого `run_code`. */
export async function warmupSandbox(): Promise<void> {
  // В stateless HTTP createServer вызывается на каждый запрос — второй и
  // следующие прогревы ничего не дают, а дёргают IPC.
  if (warmed) return;
  warmed = true;
  const handle = ensureWorker();
  const { child } = handle;
  if (child.exitCode !== null) return;
  await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, 5000);
    const done = (): void => {
      clearTimeout(timer);
      child.off('message', done);
      child.off('exit', done);
      resolve();
    };
    child.on('message', done);
    child.on('exit', done);
    child.send({ type: 'ping' });
  });
}
