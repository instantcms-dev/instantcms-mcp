import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/**
 * Маркер доменного хендлера на обёртке `defineTool`.
 *
 * `defineTool` регистрирует в MCP обёртку, возвращающую `successResult`/`errorResult`.
 * Режиму `code` нужны данные без конверта, поэтому обёртка носит исходный
 * хендлер под этим ключом.
 */
export const DOMAIN_HANDLER = Symbol.for('instantcms-mcp.domainHandler');

function withStructuredContent(result: unknown): unknown {
  if (!result || typeof result !== 'object' || 'structuredContent' in result) return result;
  const value = result as { content?: Array<{ type?: string; text?: string }> };
  if (!Array.isArray(value.content) || value.content.length !== 1) return result;
  const block = value.content[0];
  if (block.type !== 'text' || typeof block.text !== 'string') return result;
  try {
    const parsed: unknown = JSON.parse(block.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    return { ...result, structuredContent: parsed };
  } catch {
    return result;
  }
}

/**
 * Запись о зарегистрированном инструменте.
 *
 * `schema` — это raw-shape zod (как его принимает `server.tool`), а не
 * `z.object(...)`: регистрация передаёт его в MCP SDK как есть. Для валидации
 * в песочнице и для `z.toJSONSchema` он оборачивается в `z.object(...)`.
 */
export interface CapturedTool {
  name: string;
  description: string;
  schema: unknown;
  handler: (...args: unknown[]) => unknown;
}

/** Опции учёта и регистрации. */
export interface TrackOptions {
  /** Предикат отказа: true — инструмент не регистрируется вовсе. */
  skip?: (name: string) => boolean;
  /**
   * Наблюдатель регистрации. Нужен режиму `code`: из него собирается манифест
   * (имя → схема → хендлер), выставляемый в песочницу. Сбои наблюдателя не
   * должны ломать регистрацию — поэтому вызов обёрнут в try/catch.
   */
  capture?: (tool: CapturedTool) => void;
}

/** Учёт и формат ответов / Registration and result shape / 注册与结果格式。 */
export function trackRegisteredTools(server: McpServer, options: TrackOptions = {}): () => number {
  const names = new Set<string>();
  const register = server.tool.bind(server);
  server.tool = ((name: string, ...args: unknown[]) => {
    if (options.skip?.(name)) return undefined;
    const parameters = [...args];
    const last = parameters.length - 1;
    const handler = parameters[last];
    if (typeof handler === 'function') {
      parameters[last] = async (...values: unknown[]) =>
        withStructuredContent(await handler(...values));
      if (options.capture) {
        try {
          const domain =
            (handler as unknown as Record<PropertyKey, unknown>)[DOMAIN_HANDLER] ?? handler;
          options.capture({
            name: String(name),
            description: typeof parameters[0] === 'string' ? parameters[0] : '',
            schema: parameters[1] ?? {},
            handler: domain as (...args: unknown[]) => unknown,
          });
        } catch {
          // Наблюдатель не должен ломать регистрацию инструментов.
        }
      }
    }
    const result = (register as (...values: unknown[]) => unknown)(name, ...parameters);
    names.add(name);
    return result;
  }) as typeof server.tool;
  return () => names.size;
}
