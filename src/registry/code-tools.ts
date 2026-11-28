/**
 * Инструменты режима `code`.
 *
 * Регистрируются только при `INSTANTCMS_MCP_MODE=code` (или
 * `createServer({ mode: 'code' })`). Клиент видит три инструмента вместо 101:
 * `run_code`, `api_help`, `get_server_capabilities`.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { buildManifest, codeModeTools, TOOL_GROUPS, type ToolEntry } from './manifest.js';
import { createCodeApi, describeCodeMode, runCode } from '../tools/code-tool.js';
import { buildCapabilities } from '../tools/capabilities-tool.js';
import { defineTool } from '../utils/define-tool.js';
import { DEFAULT_LIMITS, type SandboxLimits } from '../utils/sandbox.js';

const MAX_CODE_LENGTH = 20_000;

export interface CodeModeOptions {
  /** Манифест; по умолчанию собирается из всех групп. */
  entries?: readonly ToolEntry[];
  /** Переопределение лимитов песочницы (для тестов и настройки на месте). */
  limits?: Partial<SandboxLimits>;
}

/** Текст-подсказка для `api_help`. */
const API_HELP_DESCRIPTION =
  'Справка по инструментам, доступным из скрипта: без аргументов — имена по группам, с name — описание и JSON Schema аргументов, с group/query — выборка. / Reference for the tools available inside run_code: no arguments lists names by group, with name returns the description and argument JSON Schema, with group/query filters the list.';

export function registerCodeModeTools(server: McpServer, options: CodeModeOptions = {}): void {
  const entries = options.entries ? [...options.entries] : buildManifest();
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
  const allowed = codeModeTools(entries);
  const api = createCodeApi(entries);

  defineTool(
    server,
    'run_code',
    describeCodeMode(entries),
    {
      code: z
        .string()
        .min(1)
        .max(MAX_CODE_LENGTH)
        .describe(
          'JavaScript (ES2020) без import/require. Доступен объект instantcms с read-only инструментами, console.log, стандартные объекты. Видимое — только напечатанное.'
        ),
      timeout_ms: z
        .number()
        .int()
        .min(500)
        .max(60_000)
        .optional()
        .describe(`Дедлайн скрипта в мс (по умолчанию ${limits.timeoutMs}, максимум 60000)`),
    },
    async args => {
      const code = (args as { code: string }).code;
      const timeout = (args as { timeout_ms?: number }).timeout_ms;
      return runCode(code, entries, {
        limits: timeout ? { timeoutMs: timeout } : undefined,
      }) as unknown as Record<string, unknown>;
    }
  );

  defineTool(
    server,
    'api_help',
    API_HELP_DESCRIPTION,
    {
      name: z.string().optional().describe('Имя инструмента, например list_hooks'),
      group: z.enum(TOOL_GROUPS as unknown as [string, ...string[]]).optional(),
      query: z.string().min(2).optional().describe('Поиск по имени и описанию'),
    },
    args => {
      const { name, group, query } = args as {
        name?: string;
        group?: string;
        query?: string;
      };
      if (name) return api.help(name) as Record<string, unknown>;
      if (!group && !query) return api.help() as Record<string, unknown>;

      const needle = query?.toLowerCase();
      const filtered = allowed
        .filter(entry => (group ? entry.group === group : true))
        .filter(entry =>
          needle ? `${entry.name} ${entry.description}`.toLowerCase().includes(needle) : true
        )
        .map(entry => ({
          name: entry.name,
          group: entry.group,
          summary: entry.description.split(/\s+\/\s+/)[0],
        }));
      return {
        total: allowed.length,
        matched: filtered.length,
        ...(group ? { group } : {}),
        ...(query ? { query } : {}),
        tools: filtered,
        hint: 'instantcms.help("имя") или api_help с name — описание и JSON Schema',
      } as Record<string, unknown>;
    }
  );

  defineTool(
    server,
    'get_server_capabilities',
    'Версии, режим, лимиты песочницы и объём базы знаний MCP-сервера. / Server versions, mode, sandbox limits, and knowledge base size.',
    {},
    () => {
      const groups: Record<string, number> = {};
      for (const entry of allowed) groups[entry.group] = (groups[entry.group] ?? 0) + 1;
      return buildCapabilities({
        mode: 'code',
        exposedTools: 3,
        availableTools: allowed.length,
        sandbox: {
          engine: 'quickjs',
          limits: {
            timeout_ms: limits.timeoutMs,
            max_calls: limits.maxCalls,
            max_output_bytes: limits.maxOutputBytes,
            max_result_bytes: limits.maxResultBytes,
            memory_limit_bytes: limits.memoryLimitBytes,
          },
          groups,
        },
      });
    }
  );
}
