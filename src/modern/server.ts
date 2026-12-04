import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createRegistrar, type CreateServerOptions } from '../server.js';
import { getServerVersion } from '../version.js';
import { CaptureRegistrar } from './registrar.js';
import { parseToolArguments, toolInputSchema } from './schema.js';
import { loadSkills, readSkillFile, type SkillRecord } from './skills.js';

/** Ревизия протокола, которую обслуживает modern-режим. */
export const MODERN_PROTOCOL_VERSION = '2026-07-28';

/** Имя расширения Skills over MCP. */
export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';

const CACHE_TTL_MS = 60_000;

const INSTRUCTIONS =
  'InstantCMS 2 MCP server. Start with `get_server_capabilities` to see the available tools, ' +
  'then `get_workflow` for the ordered tool sequence of a workflow (addon, widget, template, ' +
  'audit, repair, upgrade, content_type). Skills shipped with this server describe those ' +
  'workflows and the knowledge resources; load one instead of guessing tool order. ' +
  'Resources under instantcms:// expose hooks, components and schemas.';

/** JSON-RPC запрос от клиента. */
export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** JSON-RPC ответ; при `notification` его нет вовсе. */
export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(message);
  }
}

/** Собирает `content`/`structuredContent`/`isError` из значения инструмента. */
function normalizeToolResult(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.content)) {
      return {
        content: record.content,
        ...(record.structuredContent === undefined
          ? {}
          : { structuredContent: record.structuredContent }),
        ...(record.isError === true ? { isError: true } : {}),
      };
    }
  }
  return { content: [{ type: 'text', text: JSON.stringify(value ?? null) }] };
}

/** Собирает `contents` из значения resource-хендлера. */
function normalizeResourceResult(value: unknown): unknown[] {
  if (
    value &&
    typeof value === 'object' &&
    Array.isArray((value as { contents?: unknown[] }).contents)
  ) {
    return (value as { contents: unknown[] }).contents;
  }
  return [];
}

/**
 * Modern-режим: stateless JSON-RPC по ревизии 2026-07-28.
 *
 * Обслуживает `server/discover`, инструменты, ресурсы и расширение Skills.
 * Регистрации берутся из тех же функций registry-слоя, что и у SDK-сервера,
 * поэтому набор инструментов и их схемы не расходятся между режимами.
 */
export class ModernServer {
  readonly registrar: CaptureRegistrar;
  readonly skills: SkillRecord[];

  constructor(options: CreateServerOptions = {}) {
    this.registrar = createRegistrar(options);
    this.skills = loadSkills();
  }

  /** Обрабатывает одно сообщение; для уведомлений возвращает `undefined`. */
  async handle(request: JsonRpcRequest): Promise<JsonRpcResponse | undefined> {
    if (request.id === undefined || request.id === null) return undefined;
    const id = request.id;
    try {
      const result = await this.dispatch(String(request.method ?? ''), request.params ?? {});
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      if (error instanceof RpcError) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: error.code,
            message: error.message,
            ...(error.data === undefined ? {} : { data: error.data }),
          },
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return { jsonrpc: '2.0', id, error: { code: -32603, message } };
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'server/discover':
        return this.discover();
      case 'tools/list':
        return this.listTools();
      case 'tools/call':
        return this.callTool(params);
      case 'resources/list':
        return this.listResources();
      case 'resources/templates/list':
        return this.listResourceTemplates();
      case 'resources/read':
        return this.readResource(params);
      case 'skills/list':
        return this.listSkills();
      case 'skills/get':
        return this.getSkill(params);
      default:
        throw new RpcError(-32601, `method not found: ${method}`);
    }
  }

  private discover(): Record<string, unknown> {
    return {
      resultType: 'complete',
      supportedVersions: [MODERN_PROTOCOL_VERSION],
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false, subscribe: false },
        extensions: this.skills.length > 0 ? { [SKILLS_EXTENSION]: {} } : {},
      },
      instructions: INSTRUCTIONS,
      ttlMs: CACHE_TTL_MS,
      cacheScope: 'public',
      _meta: {
        'io.modelcontextprotocol/serverInfo': {
          name: 'instantcms-mcp',
          version: getServerVersion(),
        },
      },
    };
  }

  private toolsCache?: Record<string, unknown>;

  private listTools(): Record<string, unknown> {
    if (this.toolsCache) return this.toolsCache;
    const tools = [...this.registrar.tools.values()].map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: toolInputSchema(tool.schema),
    }));
    // Набор инструментов фиксируется при старте, а `tools/list` клиент дёргает
    // на каждом подключении: конвертация 101 zod-shape в JSON Schema — самая
    // дорогая часть ответа, и повторять её незачем.
    this.toolsCache = {
      resultType: 'complete',
      tools,
      ttlMs: CACHE_TTL_MS,
      cacheScope: 'public',
    };
    return this.toolsCache;
  }

  private async callTool(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const name = String(params.name ?? '');
    const tool = this.registrar.tools.get(name);
    if (!tool) throw new RpcError(-32602, `unknown tool: ${name}`);
    const parsed = parseToolArguments(tool.schema, params.arguments ?? {});
    if (!parsed.ok) {
      return {
        resultType: 'complete',
        isError: true,
        content: [{ type: 'text', text: `Ошибка аргументов ${name}: ${parsed.message}` }],
      };
    }
    let value: unknown;
    try {
      value = await tool.handler(parsed.value);
    } catch (error) {
      // Так же, как SDK: исключение инструмента — это результат с isError, а не
      // ошибка протокола. Клиент должен увидеть текст, а не -32603.
      const message = error instanceof Error ? error.message : String(error);
      return {
        resultType: 'complete',
        isError: true,
        content: [{ type: 'text', text: `Ошибка выполнения ${name}: ${message}` }],
      };
    }
    return { resultType: 'complete', ...normalizeToolResult(value) };
  }

  private async listResources(): Promise<Record<string, unknown>> {
    const resources: Array<Record<string, unknown>> = this.registrar.resources
      .filter(resource => typeof resource.uriOrTemplate === 'string')
      .map(resource => ({
        uri: resource.uriOrTemplate as string,
        name: resource.name,
        ...(typeof resource.metadata.description === 'string'
          ? { description: resource.metadata.description }
          : {}),
        ...(typeof resource.metadata.mimeType === 'string'
          ? { mimeType: resource.metadata.mimeType }
          : {}),
      }));

    // Шаблоны с `list`-колбэком SDK разворачивает в конкретные ресурсы. Повторяем
    // это, иначе состав `resources/list` в modern-режиме расходится с legacy.
    for (const resource of this.registrar.resources) {
      if (!(resource.uriOrTemplate instanceof ResourceTemplate)) continue;
      const list = resource.uriOrTemplate.listCallback;
      if (typeof list !== 'function') continue;
      const result = await list({} as never);
      for (const item of result?.resources ?? []) {
        resources.push({ ...resource.metadata, ...item });
      }
    }

    return {
      resultType: 'complete',
      resources,
      ttlMs: CACHE_TTL_MS,
      cacheScope: 'public',
    };
  }

  private listResourceTemplates(): Record<string, unknown> {
    const templates = this.registrar.resources
      .filter(
        (
          resource
        ): resource is {
          name: string;
          uriOrTemplate: ResourceTemplate;
          metadata: Record<string, unknown>;
          handler: (uri: URL, variables: Record<string, string>) => unknown;
        } => resource.uriOrTemplate instanceof ResourceTemplate
      )
      // listCallback влияет на `resources/list`, а не на состав шаблонов: шаблон
      // без колбэка всё равно остаётся читаемым по URI (SDK, mcp.js).
      .map(resource => ({
        uriTemplate: resource.uriOrTemplate.uriTemplate.toString(),
        name: resource.name,
        ...(typeof resource.metadata.description === 'string'
          ? { description: resource.metadata.description }
          : {}),
        ...(typeof resource.metadata.mimeType === 'string'
          ? { mimeType: resource.metadata.mimeType }
          : {}),
      }));
    return {
      resultType: 'complete',
      resourceTemplates: templates,
      ttlMs: CACHE_TTL_MS,
      cacheScope: 'public',
    };
  }

  private async readResource(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const uri = String(params.uri ?? '');
    if (uri.startsWith('skill://')) {
      const file = readSkillFile(this.skills, uri);
      if (!file) throw new RpcError(-32602, `resource not found: ${uri}`);
      return {
        resultType: 'complete',
        contents: [
          file.text === undefined
            ? { uri: file.uri, mimeType: file.mimeType, blob: file.blob }
            : { uri: file.uri, mimeType: file.mimeType, text: file.text },
        ],
      };
    }
    for (const resource of this.registrar.resources) {
      if (resource.uriOrTemplate === uri) {
        const value = await resource.handler(new URL(uri), {});
        return { resultType: 'complete', contents: normalizeResourceResult(value) };
      }
    }
    for (const resource of this.registrar.resources) {
      if (!(resource.uriOrTemplate instanceof ResourceTemplate)) continue;
      const matched = resource.uriOrTemplate.uriTemplate.match(uri);
      if (!matched) continue;
      const variables: Record<string, string> = Object.fromEntries(
        Object.entries(matched).map(([key, value]) => [
          key,
          Array.isArray(value) ? value.join(',') : value,
        ])
      );
      const value = await resource.handler(new URL(uri), variables);
      return { resultType: 'complete', contents: normalizeResourceResult(value) };
    }
    throw new RpcError(-32602, `resource not found: ${uri}`);
  }

  private skillEntry(skill: SkillRecord): Record<string, unknown> {
    return {
      uri: skill.uri,
      frontmatter: { name: skill.name, description: skill.description },
      resources: skill.files.map(file => ({
        uri: file.uri,
        digest: file.digest,
        size: file.size,
      })),
    };
  }

  private listSkills(): Record<string, unknown> {
    return {
      resultType: 'complete',
      skills: this.skills.map(skill => this.skillEntry(skill)),
      ttlMs: CACHE_TTL_MS,
      cacheScope: 'public',
    };
  }

  private getSkill(params: Record<string, unknown>): Record<string, unknown> {
    const uri = String(params.uri ?? '');
    const skill = this.skills.find(
      candidate => candidate.uri === uri || candidate.files.some(file => file.uri === uri)
    );
    if (!skill) throw new RpcError(-32602, `skill not found: ${uri}`);
    return {
      resultType: 'complete',
      skill: this.skillEntry(skill),
      ttlMs: CACHE_TTL_MS,
      cacheScope: 'public',
    };
  }
}
