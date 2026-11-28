import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createServer } from '../server.js';
import {
  DEFAULT_LIMITS,
  runSandboxScript,
  shutdownSandbox,
  type SandboxApi,
} from '../utils/sandbox.js';

/**
 * Регрессионные тесты безопасности песочницы.
 *
 * Каждый тест соответствует находке аудита перед 1.9.0 — все три были
 * воспроизведены на одной VM в процессе сервера:
 *
 *  1. два одновременных скрипта смешивали вывод и результат (общий globalThis);
 *  2. неконфигурируемое свойство globalThis переживало запуск и было видно
 *     следующему скрипту;
 *  3. глубоко вложенный JSON/рекурсия переполняли WASM-стек и роняли процесс
 *     MCP-сервера.
 *
 * Плюс проверяется разделение доступа: read-only инструменты, читающие хост
 * (БД, файлы, сеть), в режиме code по умолчанию выключены.
 */

const limits = { ...DEFAULT_LIMITS, timeoutMs: 3000, maxCalls: 50 };

const echoApi = (): SandboxApi => ({
  names: ['echo'],
  async invoke(_name, args) {
    await new Promise(resolve => setTimeout(resolve, 20));
    return { ok: true, data: { args } };
  },
  help: () => ({ index: true }),
});

async function withCodeClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ mode: 'code' });
  const client = new Client({ name: 'sandbox-security', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function runCode(
  client: Client,
  code: string
): Promise<{ output: string; error?: { message: string } }> {
  const response = (await client.callTool({ name: 'run_code', arguments: { code } })) as {
    content: Array<{ text?: string }>;
  };
  return JSON.parse(response.content[0]?.text ?? '{}') as {
    output: string;
    error?: { message: string };
  };
}

afterAll(async () => {
  await shutdownSandbox();
});

describe('безопасность песочницы', () => {
  test('два параллельных скрипта не смешивают вывод и результаты', async () => {
    const api = echoApi();
    const [first, second] = await Promise.all([
      runSandboxScript(
        `const r = await instantcms.echo({ who: 'A' }); console.log('A', r.args.who);`,
        api,
        limits
      ),
      runSandboxScript(
        `const r = await instantcms.echo({ who: 'B' }); console.log('B', r.args.who);`,
        api,
        limits
      ),
    ]);
    expect(first.output).toBe('A A');
    expect(second.output).toBe('B B');
    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
  });

  test('неконфигурируемый глобал не переживает запуск', async () => {
    const api = echoApi();
    const sticky = await runSandboxScript(
      `Object.defineProperty(globalThis, 'sticky', { value: 'SECRET', configurable: false }); console.log('set');`,
      api,
      limits
    );
    expect(sticky.error?.message).toContain('перезапущена');

    const next = await runSandboxScript(
      `console.log('sticky' in globalThis, typeof globalThis.sticky);`,
      api,
      limits
    );
    expect(next.output).toBe('false undefined');
  });

  test('бесконечная рекурсия — обычная ошибка, а не падение процесса', async () => {
    const api = echoApi();
    const recursion = await runSandboxScript(`function f() { return f(); } f();`, api, limits);
    expect(recursion.error?.message).toMatch(/stack overflow/i);

    const after = await runSandboxScript(`console.log('жива');`, api, limits);
    expect(after.output).toBe('жива');
  });

  test('глубокий JSON роняет только воркер: сервер отвечает и восстанавливается', async () => {
    const api = echoApi();
    const crash = await runSandboxScript(
      `JSON.parse('['.repeat(200000) + ']'.repeat(200000));`,
      api,
      { ...limits, timeoutMs: 5000 }
    );
    // Ожидаем именно отказ с указанием на аварию воркера, а не зависание.
    expect(crash.error?.message).toMatch(/аварийно|перезапущена|stack/i);

    const after = await runSandboxScript(`console.log('восстановлена');`, api, limits);
    expect(after.output).toBe('восстановлена');
  });

  test('изменяющие инструменты недоступны из скрипта', async () => {
    await withCodeClient(async client => {
      const result = await runCode(
        client,
        `await instantcms.maria_execute_query({ sql: 'SELECT 1' });`
      );
      expect(result.error?.message).toContain('режиме tools');
    });
  });

  test('инструменты доступа к хосту выключены по умолчанию с подсказкой', async () => {
    await withCodeClient(async client => {
      const result = await runCode(
        client,
        `await instantcms.load_instantcms_project({ source: { type: 'local', path: '/' } });`
      );
      expect(result.error?.message).toContain('INSTANTCMS_MCP_CODE_ACCESS=host');
      expect(result.error?.message).not.toContain('изменяет состояние');
    });
  });

  test('INSTANTCMS_MCP_CODE_ACCESS=host включает инструменты хоста', async () => {
    process.env.INSTANTCMS_MCP_CODE_ACCESS = 'host';
    try {
      await withCodeClient(async client => {
        const help = await runCode(
          client,
          `const h = await instantcms.help(); console.log(h.access, (h.host_tools_disabled || []).length);`
        );
        expect(help.output).toBe('knowledge+host 0');

        const response = (await client.callTool({
          name: 'get_server_capabilities',
          arguments: {},
        })) as { content: Array<{ text?: string }> };
        const capabilities = JSON.parse(response.content[0]?.text ?? '{}') as {
          tools_available: number;
        };
        expect(capabilities.tools_available).toBeGreaterThan(94);
      });
    } finally {
      delete process.env.INSTANTCMS_MCP_CODE_ACCESS;
    }
  });

  test('очередь не пускает больше лимита параллельных скриптов', async () => {
    const api = echoApi();
    const slow = `await instantcms.echo({});`;
    const runs = Array.from({ length: 12 }, () => runSandboxScript(slow, api, limits));
    const outcomes = await Promise.all(runs);
    const rejected = outcomes.filter(outcome =>
      outcome.error?.message.includes('Слишком много одновременных')
    );
    expect(rejected.length).toBeGreaterThan(0);
    // Отказы мгновенные, а не по таймауту: сервер не копит работу.
    for (const outcome of rejected) expect(outcome.durationMs).toBeLessThan(100);
  });
});
