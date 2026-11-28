/**
 * Общий ответ о возможностях сервера для обоих режимов.
 *
 * Вынесено из meta-tools.ts, чтобы режим `code` мог зарегистрировать тот же
 * инструмент с информацией о песочнице, не подтягивая все десять мета-тулов.
 */
import { type ToolGroup } from '../registry/manifest.js';
import { hookCategories, hooks } from '../data/hooks.js';
import { knowledgeSummary } from '../generated/knowledge-meta.js';
import { lazyModule } from '../utils/lazy-module.js';
import { getServerVersion } from '../version.js';

const loadComponents = lazyModule<typeof import('../data/components.js')>('../data/components.js');
const loadSchemas = lazyModule<typeof import('../data/schemas.js')>('../data/schemas.js');
const loadVersionProfiles = lazyModule<typeof import('../data/version-profiles.js')>(
  '../data/version-profiles.js'
);

export interface CapabilitiesContext {
  /** Режим сервера: `tools` (101 инструмент) или `code` (скрипт в песочнице). */
  mode: 'tools' | 'code';
  /** Сколько инструментов видит клиент в `tools/list`. */
  exposedTools: number;
  /** Сколько инструментов доступно (в `code` — из скрипта). */
  availableTools: number;
  /** Только для режима `code`. */
  sandbox?: {
    engine: 'quickjs';
    limits: Record<string, number>;
    groups: Partial<Record<ToolGroup, number>>;
  };
}

export function buildCapabilities(context: CapabilitiesContext): Record<string, unknown> {
  return {
    server_version: getServerVersion(),
    mode: context.mode,
    tools_count: context.exposedTools,
    tools_available: context.availableTools,
    ...(context.sandbox ? { sandbox: context.sandbox } : {}),
    instantcms_profiles: loadVersionProfiles().instantCmsVersionProfiles,
    knowledge: {
      hooks: hooks.length,
      hook_categories: hookCategories.length,
      components: loadComponents().components.length,
      addon_types: Object.keys(loadSchemas().addonStructures),
      // Какие домены подтверждены парсером закреплённого исходника,
      // а какие написаны вручную — см. knowledge/catalog.yaml.
      sources: knowledgeSummary,
    },
  };
}
