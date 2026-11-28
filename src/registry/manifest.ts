/**
 * Манифест инструментов: единый источник правды о том, что сервер умеет.
 *
 * Зачем: до манифеста сведения об инструментах были размазаны по девяти
 * `src/registry/*-tools.ts` (101 `defineTool`), плюс ручной `toolCatalog` в
 * meta-tools.ts, плюс Proxy-трюк в server.ts. Режиму `code` нужен ещё один
 * потребитель: набор read-only инструментов, выставляемый в песочницу как
 * обычные функции. Собираем один раз — используем везде.
 *
 * Группы совпадают с именами `INSTANTCMS_MCP_DISABLE`,
 * `createServer().disableGroups` и секциями README, поэтому отключение группы
 * продолжает работать одинаково в обоих режимах.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';

import { DOMAIN_HANDLER } from '../utils/tool-registry.js';
import { registerDatabaseTools } from './database-tools.js';
import { registerExtensionTools } from './extension-tools.js';
import { registerGeneratorTools } from './generator-tools.js';
import { registerKnowledgeTools } from './knowledge-tools.js';
import { registerLanguageTools } from './language-tools.js';
import { registerMetaTools } from './meta-tools.js';
import { registerProjectTools } from './project-tools.js';
import { registerSourceTools } from './source-tools.js';
import { registerTemplateDevelopmentTools } from './template-development-tools.js';

/** Группа инструментов — она же ключ `INSTANTCMS_MCP_DISABLE`. */
export type ToolGroup =
  | 'meta'
  | 'generators'
  | 'knowledge'
  | 'database'
  | 'sources'
  | 'languages'
  | 'extensions'
  | 'project'
  | 'templates';

/** Классификация по побочным эффектам. */
export type ToolSafety = 'read' | 'write';

/**
 * Откуда инструмент берёт данные.
 *
 * - `knowledge` — справочники, генераторы и проверки, всё внутри пакета;
 * - `host` — база сайта, файловая система или сеть: инструмент дотягивается до
 *   данных хоста и может вернуть то, что человек в режиме `tools` увидел бы
 *   в конкретном вызове (таблицы БД, произвольные файлы, ответы GitHub).
 *
 * В режим `code` по умолчанию попадают только `knowledge`: там нет пошагового
 * одобрения вызовов, и отдавать модели произвольный доступ к хосту без явного
 * решения оператора не стоит. Включается `INSTANTCMS_MCP_CODE_ACCESS=host`.
 */
export type ToolAccess = 'knowledge' | 'host';

/** Raw-shape zod, как его принимает `server.tool`. */
export type ToolSchema = Record<string, z.ZodTypeAny>;

export interface ToolEntry {
  name: string;
  group: ToolGroup;
  description: string;
  schema: ToolSchema;
  handler: (...args: unknown[]) => unknown;
  safety: ToolSafety;
  access: ToolAccess;
}

/**
 * Инструменты, которые меняют внешнее состояние: БД, файлы, живой сайт.
 *
 * Список намеренно явный, а не «всё, что не выглядит чтением»: он проверяется
 * тестом (`code-mode.test.ts`), который падает, если появился новый
 * инструмент с побочными эффектами, но забыт здесь. В песочницу `code`-режима
 * они не попадают: там нет пошагового одобрения вызовов человеком.
 *
 * - `maria_execute_query` — SQL; запись разрешается аргументом `allow_write`.
 *
 * Инструменты-генераторы (`scaffold_*`) и `build_addon_archive` возвращают
 * содержимое/архив и ничего не пишут на диск, поэтому остаются read.
 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set<string>(['maria_execute_query']);

/**
 * `read`-инструменты, которые читают данные хоста, а не пакета.
 *
 * Список явный по той же причине, что и `WRITE_TOOLS`: тест проверяет, что
 * каждый новый инструмент либо размечен здесь, либо действительно не выходит
 * за пределы базы знаний.
 */
export const HOST_ACCESS_TOOLS: ReadonlySet<string> = new Set<string>([
  // Чтение файловой системы по произвольному пути и запросы к GitHub.
  'load_instantcms_project',
  // Прямые запросы к MariaDB: любая таблица, поиск, описание.
  'maria_execute_query',
  'maria_list_tables',
  'maria_describe_table',
  'maria_get_database_info',
  'maria_search_tables',
  'maria_get_table_data',
]);

/** Разрешён ли доступ к хосту из песочницы (по умолчанию — нет). */
export function hostAccessAllowed(): boolean {
  const raw = (process.env.INSTANTCMS_MCP_CODE_ACCESS ?? '').trim().toLowerCase();
  return raw === 'host' || raw === 'all';
}

const GROUP_ORDER: readonly ToolGroup[] = [
  'meta',
  'generators',
  'knowledge',
  'database',
  'sources',
  'languages',
  'extensions',
  'project',
  'templates',
];

export const TOOL_GROUPS: readonly ToolGroup[] = GROUP_ORDER;

/** Записывающий «сервер»: только собирает записи, ничего не регистрирует. */
function createRecorder(entries: ToolEntry[], group: ToolGroup): McpServer {
  return {
    tool(
      name: string,
      description: string,
      schema: ToolSchema,
      handler: (...args: unknown[]) => unknown
    ) {
      const toolName = String(name);
      // `defineTool` передаёт обёртку с MCP-конвертом; в песочнице нужен
      // доменный хендлер — он лежит под маркером DOMAIN_HANDLER.
      const domain =
        (handler as unknown as Record<PropertyKey, unknown>)[DOMAIN_HANDLER] ?? handler;
      entries.push({
        name: toolName,
        group,
        description: String(description ?? ''),
        schema: schema ?? {},
        handler: domain as (...args: unknown[]) => unknown,
        safety: WRITE_TOOLS.has(toolName) ? 'write' : 'read',
        access: HOST_ACCESS_TOOLS.has(toolName) ? 'host' : 'knowledge',
      });
      return undefined;
    },
  } as unknown as McpServer;
}

/**
 * Собирает манифест всех групп.
 *
 * Порядок важен: он определяет `tools/list` и порядок в API песочницы, поэтому
 * группы регистрируются по одной — так же, как они идут в `createServer`.
 */
export function buildManifest(): ToolEntry[] {
  const entries: ToolEntry[] = [];
  const byGroup: Record<ToolGroup, () => void> = {
    meta: () => registerMetaTools(createRecorder(entries, 'meta'), () => entries.length),
    generators: () => registerGeneratorTools(createRecorder(entries, 'generators')),
    knowledge: () => registerKnowledgeTools(createRecorder(entries, 'knowledge')),
    database: () => registerDatabaseTools(createRecorder(entries, 'database')),
    sources: () => registerSourceTools(createRecorder(entries, 'sources')),
    languages: () => registerLanguageTools(createRecorder(entries, 'languages')),
    extensions: () => registerExtensionTools(createRecorder(entries, 'extensions')),
    project: () => registerProjectTools(createRecorder(entries, 'project')),
    templates: () => registerTemplateDevelopmentTools(createRecorder(entries, 'templates')),
  };
  for (const group of GROUP_ORDER) byGroup[group]();
  return entries;
}

/** Все инструменты без побочных эффектов (нужны для режима `tools` и отчётов). */
export function readOnlyTools(entries: readonly ToolEntry[]): ToolEntry[] {
  return entries.filter(entry => entry.safety === 'read');
}

/**
 * Что реально попадает в песочницу: read-only и, по умолчанию, без доступа к
 * хосту. `INSTANTCMS_MCP_CODE_ACCESS=host` снимает второе ограничение.
 */
export function codeModeTools(entries: readonly ToolEntry[]): ToolEntry[] {
  const allowHost = hostAccessAllowed();
  return entries.filter(
    entry => entry.safety === 'read' && (allowHost || entry.access === 'knowledge')
  );
}
