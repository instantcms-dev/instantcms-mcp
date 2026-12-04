import type { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';

/** Захваченный инструмент: то, что registry-слой передал в `server.tool`. */
export interface CapturedTool {
  name: string;
  description: string;
  /** Raw zod-shape, как его принимает `server.tool`. */
  schema: Record<string, unknown>;
  handler: (...args: unknown[]) => unknown;
}

/** Захваченный ресурс: статический URI или шаблон. */
export interface CapturedResource {
  name: string;
  uriOrTemplate: string | ResourceTemplate;
  metadata: Record<string, unknown>;
  handler: (uri: URL, variables: Record<string, string>) => unknown;
}

/**
 * Приёмник регистраций с тем же минимальным API, что использует registry-слой:
 * `tool(name, description, schema, handler)` и `resource(name, uri, meta, handler)`.
 *
 * Нужен modern-режиму: инструменты и ресурсы объявляются теми же функциями, что
 * и для SDK-сервера, но попадают в обычные структуры, которые рассылает наш
 * собственный JSON-RPC-цикл.
 */
export class CaptureRegistrar {
  readonly tools = new Map<string, CapturedTool>();
  readonly resources: CapturedResource[] = [];

  tool(
    name: string,
    description: string,
    schema: Record<string, unknown>,
    handler: (...args: unknown[]) => unknown
  ): void {
    this.tools.set(String(name), {
      name: String(name),
      description: String(description ?? ''),
      schema: (schema ?? {}) as Record<string, unknown>,
      handler,
    });
  }

  resource(
    name: string,
    uriOrTemplate: string | ResourceTemplate,
    metadata: Record<string, unknown>,
    handler: (uri: URL, variables: Record<string, string>) => unknown
  ): void {
    this.resources.push({
      name: String(name),
      uriOrTemplate,
      metadata: metadata ?? {},
      handler,
    });
  }
}
