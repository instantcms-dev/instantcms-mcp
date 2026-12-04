import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ModernServer, MODERN_PROTOCOL_VERSION, SKILLS_EXTENSION } from '../modern/server.js';
import { decodeLine } from '../modern/stdio.js';

/**
 * Контракт modern-режима (ревизия 2026-07-28): один stateless JSON-RPC,
 * `server/discover`, инструменты, ресурсы и расширение Skills.
 *
 * Тест идёт через `handle()`, то есть через ту же точку, в которую пишет
 * stdio-цикл: транспорт отдельно не мокается, проверяется протокольный слой.
 */
describe('modern server (2026-07-28)', () => {
  const server = new ModernServer();

  /** Отправляет запрос и возвращает результат, падая на JSON-RPC-ошибке. */
  const call = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await server.handle({ jsonrpc: '2.0', id: 1, method, params });
    expect(response).toBeDefined();
    if (response?.error) {
      throw new Error(`${method}: ${response.error.code} ${response.error.message}`);
    }
    return response?.result as Record<string, unknown>;
  };

  test('server/discover объявляет ревизию, инструменты, ресурсы и Skills', async () => {
    const result = await call('server/discover');
    expect(result.resultType).toBe('complete');
    expect(result.supportedVersions).toContain(MODERN_PROTOCOL_VERSION);
    const capabilities = result.capabilities as Record<string, unknown>;
    expect(capabilities.tools).toBeDefined();
    expect(capabilities.resources).toBeDefined();
    expect((capabilities.extensions as Record<string, unknown>)[SKILLS_EXTENSION]).toBeDefined();
    expect(String(result.instructions)).toContain('get_server_capabilities');
  });

  test('tools/list отдаёт все инструменты с JSON Schema', async () => {
    const result = await call('tools/list');
    const tools = result.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>;
    expect(tools.length).toBe(101);
    const capabilities = tools.find(tool => tool.name === 'get_server_capabilities');
    expect(capabilities).toBeDefined();
    expect(capabilities?.inputSchema.type).toBe('object');
    expect(result.ttlMs).toBeGreaterThan(0);
    expect(result.cacheScope).toBe('public');
  });

  test('tools/call выполняет инструмент и возвращает content', async () => {
    const result = await call('tools/call', {
      name: 'get_server_capabilities',
      arguments: {},
    });
    expect(result.resultType).toBe('complete');
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0].type).toBe('text');
    expect(content[0].text).toContain('"server_version"');
    expect(result.structuredContent).toBeDefined();
  });

  test('tools/call отклоняет неверные аргументы как tool error, а неизвестный инструмент — как JSON-RPC', async () => {
    // find_tool требует query: string; число не пройдёт zod-валидацию.
    const invalid = await call('tools/call', { name: 'find_tool', arguments: { query: 123 } });
    expect(invalid.isError).toBe(true);

    await expect(call('tools/call', { name: 'no_such_tool', arguments: {} })).rejects.toThrow(
      /unknown tool/
    );
  });

  test('skills/list и skills/get отдают каталог skills/', async () => {
    const result = await call('skills/list');
    const skills = result.skills as Array<{
      uri: string;
      frontmatter: { name: string; description: string };
    }>;
    expect(skills.length).toBeGreaterThanOrEqual(10);
    const siteBuild = skills.find(skill => skill.frontmatter.name === 'instantcms-site-build');
    expect(siteBuild).toBeDefined();
    expect(siteBuild?.uri).toBe('skill://instantcms-site-build/SKILL.md');
    expect(siteBuild?.frontmatter.description.length).toBeGreaterThan(10);

    const single = await call('skills/get', { uri: siteBuild?.uri });
    const skill = single.skill as { uri: string; resources: Array<{ uri: string }> };
    expect(skill.uri).toBe('skill://instantcms-site-build/SKILL.md');
    expect(skill.resources.some(file => file.uri.endsWith('/SKILL.md'))).toBe(true);
  });

  test('resources/read отдаёт файл скилла и обычный ресурс', async () => {
    const skillFile = await call('resources/read', {
      uri: 'skill://instantcms-site-build/SKILL.md',
    });
    const contents = skillFile.contents as Array<{ text: string; mimeType: string }>;
    expect(contents[0].mimeType).toBe('text/markdown');
    expect(contents[0].text).toContain('name: instantcms-site-build');

    const hooks = await call('resources/read', { uri: 'instantcms://hooks/summary' });
    const hookContents = hooks.contents as Array<{ text: string }>;
    expect(hookContents[0].text.length).toBeGreaterThan(100);

    await expect(call('resources/read', { uri: 'instantcms://missing' })).rejects.toThrow(
      /resource not found/
    );
  });

  test('resources/list показывает статические ресурсы', async () => {
    const result = await call('resources/list');
    const resources = result.resources as Array<{ uri: string }>;
    expect(resources.some(resource => resource.uri === 'instantcms://hooks/all')).toBe(true);
  });

  test('resources/templates/list отдаёт шаблоны и без list-колбэка', async () => {
    // Регресс: фильтр по listCallback скрывал все шаблоны сразу, хотя
    // resources/read по ним работает (SDK листит шаблоны независимо от колбэка).
    const result = await call('resources/templates/list');
    const templates = result.resourceTemplates as Array<{ uriTemplate: string }>;
    const uris = templates.map(template => template.uriTemplate).sort();
    expect(uris).toEqual([
      'instantcms://components/page/{cursor}',
      'instantcms://hooks/page/{cursor}',
    ]);
  });

  test('resources/list разворачивает шаблоны с list-колбэком, как SDK', async () => {
    const local = new ModernServer();
    local.registrar.resources.push({
      name: 'synthetic-list',
      uriOrTemplate: new ResourceTemplate('instantcms://synthetic/{id}', {
        list: async () => ({
          resources: [{ uri: 'instantcms://synthetic/one', name: 'one' }],
        }),
      }),
      metadata: {},
      handler: () => ({ contents: [] }),
    });

    const response = await local.handle({ jsonrpc: '2.0', id: 1, method: 'resources/list' });
    const result = response?.result as Record<string, unknown> | undefined;
    const resources = (result?.resources ?? []) as Array<{ uri: string }>;
    expect(resources.some(resource => resource.uri === 'instantcms://synthetic/one')).toBe(true);
  });

  test('исключение инструмента отдаётся как tool error, а не как ошибка протокола', async () => {
    const local = new ModernServer();
    local.registrar.tool('boom', 'взрывается', {}, () => {
      throw new Error('сломалось');
    });

    const response = await local.handle({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'boom', arguments: {} },
    });
    const result = response?.result as Record<string, unknown> | undefined;
    expect(response?.error).toBeUndefined();
    expect(result?.isError).toBe(true);
    const content = (result?.content ?? []) as Array<{ text: string }>;
    expect(String(content[0]?.text)).toContain('сломалось');
  });

  test('decodeLine отбивает битые кадры JSON-RPC', () => {
    expect(decodeLine('   ').kind).toBe('skip');
    expect(decodeLine('{oops')).toEqual({
      kind: 'error',
      response: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: expect.stringContaining('parse error') },
      },
    });
    expect(decodeLine('[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]')).toEqual({
      kind: 'error',
      response: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: expect.stringContaining('batch') },
      },
    });
    expect(decodeLine('42').kind).toBe('error');
    expect(decodeLine('{"jsonrpc":"2.0","id":1,"method":"tools/list"}').kind).toBe('request');
  });

  test('неизвестный метод — JSON-RPC method not found', async () => {
    await expect(call('prompts/list')).rejects.toThrow(/method not found/);
  });

  test('уведомление без id не получает ответа', async () => {
    const response = await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(response).toBeUndefined();
  });
});
