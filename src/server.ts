import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { CaptureRegistrar } from './modern/registrar.js';

import { getServerVersion } from './version.js';
import { logger } from './utils/logger.js';

import { registerCodeModeTools } from './registry/code-tools.js';
import { buildManifest } from './registry/manifest.js';
import { registerMetaTools } from './registry/meta-tools.js';
import { registerGeneratorTools } from './registry/generator-tools.js';
import { registerKnowledgeTools } from './registry/knowledge-tools.js';
import { registerDatabaseTools } from './registry/database-tools.js';
import { registerSourceTools } from './registry/source-tools.js';
import { registerLanguageTools } from './registry/language-tools.js';
import { registerExtensionTools } from './registry/extension-tools.js';
import { registerResources } from './registry/resources.js';
import { registerProjectTools } from './registry/project-tools.js';
import { registerTemplateDevelopmentTools } from './registry/template-development-tools.js';
import { trackRegisteredTools } from './utils/tool-registry.js';
import { warmupSandbox, type SandboxLimits } from './utils/sandbox.js';

/**
 * Режим сервера.
 *
 * - `tools` (по умолчанию) — клиент видит все инструменты, каждый вызов
 *   проходит через контекст модели и может быть одобрен человеком.
 * - `code` — клиент видит `run_code` + `api_help` + `get_server_capabilities`,
 *   а read-only инструменты доступны из скрипта в песочнице QuickJS.
 */
export type ServerMode = 'tools' | 'code';

/** Лог режима печатаем один раз: в stateless HTTP сервер создаётся на запрос. */
let modeLogged = false;

/** Опции создания сервера. */
export interface CreateServerOptions {
  /**
   * Группы инструментов, которые не нужно регистрировать (экономия токенов
   * клиента: tools/list уходит в контекст на каждый запрос). Дефолт — все
   * группы. Через окружение: INSTANTCMS_MCP_DISABLE=templates,sources.
   */
  disableGroups?: readonly string[];
  /**
   * Режим. По умолчанию берётся из `INSTANTCMS_MCP_MODE`, иначе `tools`.
   */
  mode?: ServerMode;
  /** Переопределение лимитов песочницы (только режим `code`). */
  limits?: Partial<SandboxLimits>;
}

/** Разбирает `INSTANTCMS_MCP_MODE`; неизвестное значение — предупреждение и `tools`. */
export function parseServerMode(raw: string | undefined): ServerMode {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'tools') return 'tools';
  if (value === 'code') return 'code';
  logger.warn(`INSTANTCMS_MCP_MODE: неизвестный режим «${raw}»; используется tools`);
  return 'tools';
}

/**
 * Имена инструментов по группам.
 *
 * Список не ведётся вручную: манифест собирается из тех же registry-файлов,
 * которые регистрируют инструменты, поэтому новая группа или инструмент не
 * может разойтись с реальным набором. Ресурсы фильтрации не подлежат: они не
 * входят в контекст на каждый запрос.
 */
function collectToolGroups(): Map<string, Set<string>> {
  const groups = new Map<string, Set<string>>();
  for (const entry of buildManifest()) {
    const names = groups.get(entry.group) ?? new Set<string>();
    groups.set(entry.group, names);
    names.add(entry.name);
  }
  return groups;
}

function resolveDisabledNames(
  groups: Map<string, Set<string>>,
  requested: readonly string[]
): Set<string> {
  if (requested.length === 0) return new Set();
  const disabled = new Set<string>();
  const unknown: string[] = [];
  for (const group of requested) {
    const names = groups.get(group);
    if (!names) {
      unknown.push(group);
      continue;
    }
    for (const name of names) disabled.add(name);
  }
  if (unknown.length > 0) {
    logger.warn(
      `INSTANTCMS_MCP_DISABLE: неизвестные группы — ${unknown.join(', ')}; доступные: ${[...groups.keys()].join(', ')}`
    );
  }
  return disabled;
}

function parseDisableGroupsEnv(): string[] {
  const raw = process.env.INSTANTCMS_MCP_DISABLE;
  if (!raw?.trim()) return [];
  return raw
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'instantcms-mcp',
    version: getServerVersion(),
    description: 'MCP сервер для разработки дополнений и шаблонов InstantCMS 2',
  });
  registerAll(server, options);
  return server;
}

/**
 * Тот же набор регистраций, но в простой регистратор, а не в SDK-сервер.
 *
 * Нужен modern-режиму (протокол 2026-07-28): там свой JSON-RPC-цикл, а
 * инструменты и ресурсы объявляются теми же функциями registry-слоя.
 */
export function createRegistrar(options: CreateServerOptions = {}): CaptureRegistrar {
  const registrar = new CaptureRegistrar();
  registerAll(registrar as unknown as McpServer, options);
  return registrar;
}

/** Общая часть: регистрирует инструменты и ресурсы в любой совместимый приёмник. */
function registerAll(server: McpServer, options: CreateServerOptions = {}): void {
  const mode = options.mode ?? parseServerMode(process.env.INSTANTCMS_MCP_MODE);

  if (mode === 'code') {
    registerCodeModeTools(server, { limits: options.limits });
    // WASM-модуль песочницы компилируется один раз на процесс: прогреваем
    // заранее, чтобы первый run_code не платил ~200 мс за компиляцию.
    void warmupSandbox().catch(() => undefined);
    if (!modeLogged) {
      modeLogged = true;
      logger.info('instantcms-mcp: режим code (run_code + api_help)');
    }
    return;
  }

  const groups = collectToolGroups();
  const disabled = resolveDisabledNames(groups, options.disableGroups ?? parseDisableGroupsEnv());
  const getToolsCount = trackRegisteredTools(server, { skip: name => disabled.has(name) });

  registerMetaTools(server, getToolsCount);
  registerGeneratorTools(server);
  registerKnowledgeTools(server);
  registerDatabaseTools(server);
  registerSourceTools(server);
  registerLanguageTools(server);
  registerExtensionTools(server);
  registerResources(server);
  registerProjectTools(server);
  registerTemplateDevelopmentTools(server);
}
