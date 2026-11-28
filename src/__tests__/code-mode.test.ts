import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createServer } from '../server.js';
import { shutdownSandbox } from '../utils/sandbox.js';

/**
 * Контракт режима `code`.
 *
 * Проверяем то, что нельзя проверить юнит-тестами домена: клиент видит три
 * инструмента, read-only доступно из скрипта, запись — нет, лимиты срабатывают,
 * состояние между запусками не протекает.
 */

type CodeResult = {
  output: string;
  calls: Array<{ tool: string; ok: boolean; ms: number; bytes: number; error?: string }>;
  error?: { message: string; code?: string };
  timed_out: boolean;
  output_truncated: boolean;
  duration_ms: number;
};

async function withCodeClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ mode: 'code' });
  const client = new Client({ name: 'code-mode', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function runCode(client: Client, code: string, timeoutMs?: number): Promise<CodeResult> {
  const response = (await client.callTool({
    name: 'run_code',
    arguments: { code, ...(timeoutMs ? { timeout_ms: timeoutMs } : {}) },
  })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
  const text = response.content
    .filter(block => block.type === 'text')
    .map(block => block.text ?? '')
    .join('');
  return JSON.parse(text) as CodeResult;
}

describe('режим code', () => {
  test('tools/list содержит только run_code, api_help и capabilities', async () => {
    await withCodeClient(async client => {
      const { tools } = await client.listTools();
      expect(tools.map(tool => tool.name).sort()).toEqual([
        'api_help',
        'get_server_capabilities',
        'run_code',
      ]);
    });
  });

  test('get_server_capabilities сообщает режим, песочницу и число доступных инструментов', async () => {
    await withCodeClient(async client => {
      const response = (await client.callTool({
        name: 'get_server_capabilities',
        arguments: {},
      })) as { content: Array<{ text?: string }> };
      const data = JSON.parse(response.content[0]?.text ?? '{}') as {
        mode: string;
        tools_count: number;
        tools_available: number;
        sandbox: { engine: string; limits: Record<string, number> };
      };
      expect(data.mode).toBe('code');
      expect(data.tools_count).toBe(3);
      expect(data.tools_available).toBeGreaterThan(90);
      expect(data.sandbox.engine).toBe('quickjs');
      expect(data.sandbox.limits.timeout_ms).toBeGreaterThan(0);
    });
  });

  test('скрипт фильтрует справочник внутри песочницы и печатает только итог', async () => {
    await withCodeClient(async client => {
      const result = await runCode(
        client,
        `const hooks = await instantcms.list_hooks({ brief: true, limit: 200 });
         const categories = new Set(hooks.hooks.map(h => h.category));
         console.log('total', hooks.total);
         console.log('categories', categories.size);`
      );
      expect(result.error).toBeUndefined();
      expect(result.output).toMatch(/^total \d+\ncategories \d+$/);
      expect(result.calls.map(call => call.tool)).toEqual(['list_hooks']);
      // В контекст модели попал только напечатанный итог, а не весь справочник.
      expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThan(100);
    });
  });

  test('запись недоступна: понятная ошибка вместо «not a function»', async () => {
    await withCodeClient(async client => {
      const result = await runCode(
        client,
        `await instantcms.maria_execute_query({ sql: 'DELETE 1' });`
      );
      expect(result.error?.message).toContain('maria_execute_query');
      expect(result.error?.message).toContain('режиме tools');
    });
  });

  test('неизвестное имя подсказывает help()', async () => {
    await withCodeClient(async client => {
      const result = await runCode(client, `await instantcms.nope({});`);
      expect(result.error?.message).toContain('instantcms.help()');
    });
  });

  test('аргументы валидируются с путём поля', async () => {
    await withCodeClient(async client => {
      const result = await runCode(client, `await instantcms.list_hooks({ limit: 'много' });`);
      expect(result.error?.message).toContain('list_hooks');
      expect(result.error?.message).toContain('limit');
    });
  });

  test('api_help отдаёт имя, группу и JSON Schema аргументов', async () => {
    await withCodeClient(async client => {
      const response = (await client.callTool({
        name: 'api_help',
        arguments: { name: 'scaffold_crud' },
      })) as { content: Array<{ text?: string }> };
      const data = JSON.parse(response.content[0]?.text ?? '{}') as {
        name: string;
        group: string;
        args_schema: { properties?: Record<string, unknown> };
      };
      expect(data.name).toBe('scaffold_crud');
      expect(data.group).toBe('generators');
      expect(Object.keys(data.args_schema.properties ?? {})).toContain('addon_name');
    });
  });

  test('busy-loop прерывается по дедлайну и режим остаётся работоспособным', async () => {
    await withCodeClient(async client => {
      const hung = await runCode(client, `while (true) {}`, 500);
      expect(hung.timed_out).toBe(true);

      const after = await runCode(client, `console.log('alive');`);
      expect(after.error).toBeUndefined();
      expect(after.output).toBe('alive');
    });
  });

  test('ожидание никогда не разрешающегося промиса тоже упирается в дедлайн', async () => {
    await withCodeClient(async client => {
      const result = await runCode(client, `await new Promise(() => {});`, 500);
      expect(result.timed_out).toBe(true);
      expect(result.error?.message).toContain('мс');
    });
  });

  test('лимит вывода обрезает печать', async () => {
    await withCodeClient(async client => {
      const result = await runCode(
        client,
        `for (let i = 0; i < 3000; i++) console.log('строка ' + i);`
      );
      expect(result.output_truncated).toBe(true);
      expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(8000);
    });
  });

  test('глобалы скрипта не протекают в следующий запуск', async () => {
    await withCodeClient(async client => {
      await runCode(client, `globalThis.leak = 42;`);
      const second = await runCode(client, `console.log(typeof globalThis.leak);`);
      expect(second.output).toBe('undefined');
    });
  });

  test('в песочнице нет require, process и fetch', async () => {
    await withCodeClient(async client => {
      const result = await runCode(
        client,
        `console.log(typeof require, typeof process, typeof fetch);`
      );
      expect(result.output).toBe('undefined undefined undefined');
    });
  });

  test('help() внутри скрипта печатает индекс по группам', async () => {
    await withCodeClient(async client => {
      const result = await runCode(
        client,
        `const index = await instantcms.help();
         console.log(index.tools_available > 0, Object.keys(index.groups).join(',') !== '');`
      );
      expect(result.output).toBe('true true');
    });
  });
});

// Воркер песочницы живёт в отдельном процессе: закрываем его, иначе jest
// сообщит о незакрытых хендлах.
afterAll(async () => {
  await shutdownSandbox();
});
