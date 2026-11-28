/**
 * Юнит-контракт песочницы: то, что не видно через MCP-инструмент `run_code`.
 *
 * Здесь проверяются ветки, которые в сквозных тестах достаются редко:
 * печать значений разных типов, результат слишком большого размера, падение
 * хендлера, круговые ссылки в данных, отказ и повторное использование после
 * таймаута.
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DEFAULT_LIMITS,
  resolveWorkerCommand,
  runSandboxScript,
  shutdownSandbox,
  warmupSandbox,
  type SandboxApi,
  type SandboxLimits,
} from '../utils/sandbox.js';

const limits = (overrides: Partial<SandboxLimits> = {}): SandboxLimits => ({
  ...DEFAULT_LIMITS,
  ...overrides,
});

function api(
  entries: Record<string, (args: unknown) => unknown> = {},
  extra: Partial<SandboxApi> = {}
): SandboxApi {
  const names = Object.keys(entries);
  return {
    names,
    async invoke(name, args) {
      const handler = entries[name];
      if (!handler) {
        return { ok: false, error: { code: 'UNKNOWN_TOOL', message: `нет ${name}` } };
      }
      return { ok: true, data: handler(args) };
    },
    help: (name?: string | null) => ({ name: name ?? null }),
    ...extra,
  };
}

describe('sandbox', () => {
  test('warmupSandbox идемпотентен', async () => {
    await expect(warmupSandbox()).resolves.toBeUndefined();
    await expect(warmupSandbox()).resolves.toBeUndefined();
  });

  test('печатает значения разных типов в console.log', async () => {
    const outcome = await runSandboxScript(
      `console.log('строка', 42, undefined, null, { a: 1 }, [1, 2]);
       console.warn('предупреждение');
       console.error(new Error('бум'));`,
      api()
    );
    expect(outcome.error).toBeUndefined();
    const lines = outcome.output.split('\n');
    expect(lines[0]).toBe('строка 42 undefined null {"a":1} [1,2]');
    expect(lines[1]).toBe('[warn] предупреждение');
    expect(lines[2]).toContain('[error]');
    expect(lines[2]).toContain('бум');
  });

  test('круговые ссылки в результате инструмента не роняют песочницу', async () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;
    const outcome = await runSandboxScript(
      `const r = await instantcms.demo({}); console.log(JSON.parse(r).ok);`,
      api({ demo: () => circular })
    );
    // json() уходит в fallback String(value), поэтому скрипт получает строку
    // и падает на JSON.parse; важно, что песочница жива и вернула ошибку.
    expect(outcome.error?.message).toBeTruthy();
    expect(outcome.calls[0]?.tool).toBe('demo');
  });

  test('падение хендлера попадает в журнал вызовов и в текст ошибки', async () => {
    const outcome = await runSandboxScript(
      `await instantcms.broken({});`,
      api({
        broken: () => {
          throw new Error('внутренний сбой');
        },
      })
    );
    expect(outcome.error?.message).toContain('внутренний сбой');
    // В журнале — код отказа (он же уходит модели в тексте ошибки инструмента),
    // а человекочитаемое сообщение модель видит через error.message.
    expect(outcome.calls).toEqual([
      expect.objectContaining({ tool: 'broken', ok: false, error: 'TOOL_EXECUTION_ERROR' }),
    ]);
  });

  test('ответ больше лимита не проходит в песочницу', async () => {
    const outcome = await runSandboxScript(
      `await instantcms.big({});`,
      api({ big: () => ({ data: 'x'.repeat(5000) }) }),
      limits({ maxResultBytes: 1000 })
    );
    expect(outcome.error?.message).toContain('больше 1000');
    expect(outcome.calls[0]).toMatchObject({ tool: 'big', ok: false, error: 'RESULT_TOO_LARGE' });
  });

  test('синтаксическая ошибка возвращается с сообщением', async () => {
    const outcome = await runSandboxScript(`const = ;`, api());
    expect(outcome.error?.message).toBeTruthy();
    expect(outcome.timedOut).toBe(false);
  });

  test('отказ промиса верхнего уровня возвращает сообщение', async () => {
    const outcome = await runSandboxScript(`throw new Error('явный отказ');`, api());
    expect(outcome.error?.message).toContain('явный отказ');
  });

  test('лимит вызовов: третий вызов отклоняется, журнал это показывает', async () => {
    const outcome = await runSandboxScript(
      `for (let i = 0; i < 3; i++) { try { await instantcms.one({}); } catch (error) { console.log('caught', error.message.slice(0, 12)); } }`,
      api({ one: () => ({ ok: 1 }) }),
      limits({ maxCalls: 2 })
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.calls.map(call => call.ok)).toEqual([true, true, false]);
    expect(outcome.calls[2]?.error).toBe('CALL_LIMIT');
    expect(outcome.output).toContain('caught Превышен лим');
  });

  test('лимит вывода помечает truncated и обрезает печать', async () => {
    const outcome = await runSandboxScript(
      `for (let i = 0; i < 100; i++) console.log('0123456789');`,
      api(),
      limits({ maxOutputBytes: 50 })
    );
    expect(outcome.truncatedOutput).toBe(true);
    expect(Buffer.byteLength(outcome.output, 'utf8')).toBeLessThanOrEqual(50);
  });

  test('неизвестный инструмент объясняет, что делать', async () => {
    const outcome = await runSandboxScript(`await instantcms.nope({});`, api());
    expect(outcome.error?.message).toContain('instantcms.help()');
  });

  test('unavailable: изменяющий инструмент отбивается с указанием на tools', async () => {
    const outcome = await runSandboxScript(
      `await instantcms.maria_execute_query({ sql: 'SELECT 1' });`,
      api({ read_only: () => ({}) }, { unavailable: ['maria_execute_query'] })
    );
    expect(outcome.error?.message).toContain('режиме tools');
  });

  test('help() доступен из скрипта', async () => {
    const outcome = await runSandboxScript(
      `const info = await instantcms.help('read_only'); console.log(info.name);`,
      api({ read_only: () => ({}) })
    );
    expect(outcome.output).toBe('read_only');
  });

  test('после таймаута песочница остаётся работоспособной', async () => {
    const hung = await runSandboxScript(`while (true) {}`, api(), limits({ timeoutMs: 300 }));
    expect(hung.timedOut).toBe(true);

    const after = await runSandboxScript(`console.log('жива');`, api());
    expect(after.error).toBeUndefined();
    expect(after.output).toBe('жива');
  });

  test('после отказа «вечного» промиса следующий запуск работает', async () => {
    const hung = await runSandboxScript(
      `await new Promise(() => {});`,
      api(),
      limits({ timeoutMs: 300 })
    );
    expect(hung.timedOut).toBe(true);

    const after = await runSandboxScript(`console.log(1 + 1);`, api());
    expect(after.output).toBe('2');
  });

  test('неизвестное имя в instantcms — функция-заглушка, а имена остаются прежними', async () => {
    const outcome = await runSandboxScript(
      `console.log(typeof instantcms.extra, Object.keys(instantcms).join(','));`,
      api({ read_only: () => ({}) })
    );
    // Proxy отдаёт функцию-заглушку на любое имя: модель получает внятную
    // ошибку при вызове, а не `undefined is not a function`.
    expect(outcome.output).toBe('function read_only,help');
  });

  test('circular-объект в console.log печатается через fallback', async () => {
    const outcome = await runSandboxScript(
      `const o = { a: 1 }; o.self = o; console.log(o);`,
      api()
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.output).toContain('object');
  });

  test('прямой вызов __call с битым JSON не роняет диспетчер', async () => {
    // Модель может дёрнуть внутреннюю функцию напрямую — это не должно
    // превращаться в падение песочницы: аргументы трактуются как {}.
    const outcome = await runSandboxScript(
      `const raw = await __call('demo', '{битый json'); console.log(JSON.parse(raw).ok);`,
      api({ demo: (args: unknown) => ({ ok: true, args }) })
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.output).toBe('true');
    expect(outcome.calls[0]).toMatchObject({ tool: 'demo', ok: true });
  });

  test('исключение в задаче VM возвращается как ошибка очереди', async () => {
    const outcome = await runSandboxScript(
      `Promise.resolve().then(() => { throw new Error('сбой в задаче'); }); await new Promise(r => setTimeout === undefined ? r() : r());`,
      api()
    );
    // Главное — песочница не виснет и следующий запуск работает.
    expect(outcome.calls).toEqual([]);
    const after = await runSandboxScript(`console.log('ok');`, api());
    expect(after.output).toBe('ok');
  });

  test('падающий help не ломает песочницу (ошибка приходит объектом)', async () => {
    const outcome = await runSandboxScript(
      `const info = await instantcms.help('x'); console.log('error' in info ? 'error-object' : 'ok');`,
      api(
        { read_only: () => ({}) },
        {
          help: () => {
            throw new Error('справка недоступна');
          },
        }
      )
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.output).toBe('error-object');
  });

  test('resolveWorkerCommand: собранный .js идёт в node, исходник — через tsx', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'icms-worker-cmd-'));
    try {
      // Собранный пакет: рядом с супервизором лежит sandbox-worker.js.
      writeFileSync(path.join(dir, 'sandbox-worker.js'), '// stub');
      const built = resolveWorkerCommand(dir);
      expect(built.command).toBe(process.execPath);
      expect(built.args).toContain(path.join(dir, 'sandbox-worker.js'));

      // Исходник без сборки и без tsx: последний шанс — strip-types.
      rmSync(path.join(dir, 'sandbox-worker.js'));
      writeFileSync(path.join(dir, 'sandbox-worker.ts'), '// stub');
      const fallback = resolveWorkerCommand(dir);
      expect(fallback.command).toBe(process.execPath);
      expect(fallback.args).toContain('--experimental-strip-types');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test('падение api.invoke на стороне супервизора не вешает скрипт', async () => {
    const outcome = await runSandboxScript(
      `try { await instantcms.echo({}); } catch (error) { console.log('caught:', error.message.slice(0, 10)); }`,
      {
        names: ['echo'],
        async invoke() {
          throw new Error('супервизор упал');
        },
        help: () => ({}),
      }
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.output).toContain('caught:');
    expect(outcome.calls[0]).toMatchObject({ tool: 'echo', ok: false });
  });
  test('частичный вывод не теряется при аварии воркера', async () => {
    const outcome = await runSandboxScript(
      `console.log('до аварии'); JSON.parse('['.repeat(200000) + ']'.repeat(200000));`,
      api(),
      { ...DEFAULT_LIMITS, timeoutMs: 5000 }
    );
    expect(outcome.error?.message).toMatch(/аварийно|перезапущена/i);
    expect(outcome.output).toContain('до аварии');
  });

  test('shutdownSandbox идемпотентен и переживает уже умерший воркер', async () => {
    await runSandboxScript(`console.log('жив');`, api());
    await shutdownSandbox();
    await shutdownSandbox();
    const after = await runSandboxScript(`console.log('поднят');`, api());
    expect(after.output).toBe('поднят');
  });

  test('не-Error отказ api.invoke превращается в текст ошибки', async () => {
    const outcome = await runSandboxScript(
      `try { await instantcms.echo({}); } catch (error) { console.log('caught'); }`,
      {
        names: ['echo'],
        async invoke(): Promise<never> {
          throw 'строка вместо ошибки';
        },
        help: () => ({}),
      }
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.output).toBe('caught');
    expect(outcome.calls[0]).toMatchObject({ tool: 'echo', ok: false });
  });
});

// Воркер песочницы живёт в отдельном процессе: закрываем его, иначе jest
// сообщит о незакрытых хендлах.
afterAll(async () => {
  await shutdownSandbox();
});
