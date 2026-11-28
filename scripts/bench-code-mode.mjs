#!/usr/bin/env node
/**
 * Замер стоимости режимов `tools` и `code` в токенах.
 *
 * Считает то, что реально уходит модели:
 *  1. `tools/list` — постоянный оверхед на КАЖДЫЙ запрос сессии;
 *  2. ответы типовых сценариев — они остаются в истории диалога.
 *
 * Токены оцениваются эвристикой из `src/__tests__/token-budget.test.ts`
 * (ASCII ≈3.4 симв./токен, не-ASCII ≈1.6; точность ±25%, важна относительная
 * величина). Внешних зависимостей нет: сервер поднимается как дочерний процесс
 * и общается JSON-RPC по stdio — ровно как настоящий MCP-клиент.
 *
 * Запуск: `npm run bench:code` (нужен собранный `dist/`: `npm run build`).
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const entry = path.join(root, 'dist', 'index.js');

if (!existsSync(entry)) {
  console.error('Нет dist/index.js — сначала `npm run build`.');
  process.exit(1);
}

const ASCII = 3.4;
const NON_ASCII = 1.6;

/** Оценка токенов: та же формула, что в token-budget.test.ts. */
function estimateTokens(text) {
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / ASCII) + Math.ceil(nonAscii / NON_ASCII);
}

const tokens = value => estimateTokens(typeof value === 'string' ? value : JSON.stringify(value));
const format = value => value.toLocaleString('ru-RU');
const pad = (value, width) => String(value).padEnd(width);

class McpProcess {
  constructor(env) {
    this.child = spawn(process.execPath, [entry], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    this.buffer = '';
    this.pending = new Map();
    this.nextId = 0;
    this.child.stdout.on('data', chunk => this.onData(chunk));
    this.child.stderr.on('data', () => {});
  }

  onData(chunk) {
    this.buffer += chunk.toString();
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && this.pending.has(message.id)) {
        this.pending.get(message.id)(message);
        this.pending.delete(message.id);
      }
    }
  }

  request(method, params) {
    const id = ++this.nextId;
    return new Promise(resolve => {
      this.pending.set(id, resolve);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async initialize() {
    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'bench-code-mode', version: '1.0.0' },
    });
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
    );
  }

  async callTool(name, args) {
    const response = await this.request('tools/call', { name, arguments: args });
    const result = response.result ?? response.error ?? {};
    const text = (result.content ?? [])
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('');
    return { text, isError: Boolean(result.isError) };
  }

  close() {
    this.child.kill();
  }
}

/**
 * Сценарии: одинаковые по смыслу, но в `tools` это последовательность вызовов,
 * а в `code` — один скрипт, который делает то же внутри песочницы.
 */
const SCENARIOS = [
  {
    id: 'audit',
    title: 'Аудит: хуки + контроллеры + события БД',
    tools: [
      ['list_hooks', { brief: true }],
      ['list_controllers', {}],
      ['list_database_events', {}],
    ],
    code: `const hooks = await instantcms.list_hooks({ brief: true, limit: 200 });
const controllers = await instantcms.list_controllers({});
const events = await instantcms.list_database_events({});
console.log('хуков:', hooks.total, '| контроллеров:', controllers.total, '| событий:', events.totalEvents);
console.log('категории хуков:', hooks.categories.length);`,
  },
  {
    id: 'search',
    title: 'Поиск: хуки про content + API компонента',
    tools: [
      ['search_hooks', { query: 'content' }],
      ['get_component_api', { component_name: 'cmsModel', brief: true }],
    ],
    code: `const found = await instantcms.search_hooks({ query: 'content' });
const api = await instantcms.get_component_api({ component_name: 'cmsModel', brief: true });
console.log('совпадений:', found.total);
console.log('методов:', api.methods.length, 'из', api.methods_page.total);
console.log('первые:', found.results.slice(0, 5).map(h => h.name).join(', '));`,
  },
  {
    id: 'design',
    title: 'Проектирование: типы полей + шаблон структуры',
    tools: [
      ['list_field_types', {}],
      ['get_template_structure', {}],
    ],
    code: `const fields = await instantcms.list_field_types({});
const tpl = await instantcms.get_template_structure({});
console.log('типов полей:', fields.total);
console.log('ключи структуры шаблона:', Object.keys(tpl).join(', '));`,
  },
];

async function measure(mode) {
  const client = new McpProcess(
    mode === 'code' ? { INSTANTCMS_MCP_MODE: 'code' } : { INSTANTCMS_MCP_MODE: 'tools' }
  );
  await client.initialize();
  const list = await client.request('tools/list', {});
  const tools = list.result?.tools ?? [];
  const schemaTokens = tokens(tools);
  const rows = [];
  for (const scenario of SCENARIOS) {
    let total = 0;
    let chars = 0;
    if (mode === 'code') {
      const started = Date.now();
      const result = await client.callTool('run_code', { code: scenario.code });
      total = tokens(result.text);
      chars = result.text.length;
      rows.push({ ...scenario, total, chars, ms: Date.now() - started, calls: 1 });
      continue;
    }
    const started = Date.now();
    let calls = 0;
    for (const [name, args] of scenario.tools) {
      const result = await client.callTool(name, args);
      total += tokens(result.text);
      chars += result.text.length;
      calls += 1;
    }
    rows.push({ ...scenario, total, chars, ms: Date.now() - started, calls });
  }
  client.close();
  return { tools: tools.length, schemaTokens, rows };
}

const toolsMode = await measure('tools');
const codeMode = await measure('code');

console.log('\nСхема (постоянный оверхед на каждый запрос)');
console.log(
  `  tools: ${pad(format(toolsMode.schemaTokens) + ' ток.', 14)} ${toolsMode.tools} инструментов`
);
console.log(
  `  code:  ${pad(format(codeMode.schemaTokens) + ' ток.', 14)} ${codeMode.tools} инструмента`
);
console.log(`  экономия схемы: ${(toolsMode.schemaTokens / codeMode.schemaTokens).toFixed(1)}×\n`);

console.log('Сценарии (всё, что остаётся в истории диалога)');
console.log(
  `  ${pad('сценарий', 44)} ${pad('tools', 13)} ${pad('code', 12)} ${pad('выигрыш', 9)} вызовов`
);
for (const [index, scenario] of toolsMode.rows.entries()) {
  const codeRow = codeMode.rows[index];
  const gain = (scenario.total / codeRow.total).toFixed(1);
  console.log(
    `  ${pad(scenario.title, 44)} ${pad(format(scenario.total) + ' ток.', 13)} ` +
      `${pad(format(codeRow.total) + ' ток.', 12)} ${pad(gain + '×', 9)} ` +
      `${scenario.calls}t / ${codeRow.calls}c`
  );
}
const toolsTotal = toolsMode.rows.reduce((acc, row) => acc + row.total, 0);
const codeTotal = codeMode.rows.reduce((acc, row) => acc + row.total, 0);
console.log(
  `  ${pad('ИТОГО по трём сценариям', 44)} ${pad(format(toolsTotal) + ' ток.', 13)} ` +
    `${pad(format(codeTotal) + ' ток.', 12)} ${pad((toolsTotal / codeTotal).toFixed(1) + '×', 9)}`
);
console.log('\nВ режиме code в контекст модели попадает только вывод console.log;');
console.log('промежуточные ответы справочников остаются внутри песочницы.\n');
