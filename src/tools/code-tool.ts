/**
 * Режим `code`: API песочницы, справка и прогон скрипта.
 *
 * Смысл режима — не «меньше инструментов в списке» само по себе, а то, что
 * промежуточные ответы справочников не попадают в контекст модели: скрипт
 * перебирает их внутри изолята и печатает только итог.
 *
 * Доступны только read-only инструменты (`safety: 'read'`): в этом режиме
 * человек не одобряет каждый вызов, поэтому запись в БД и прочие побочные
 * эффекты остаются в режиме `tools`.
 */
import { z } from 'zod';

import {
  codeModeTools,
  hostAccessAllowed,
  TOOL_GROUPS,
  type ToolEntry,
  type ToolGroup,
} from '../registry/manifest.js';
import {
  DEFAULT_LIMITS,
  runSandboxScript,
  type SandboxApi,
  type SandboxCallRecord,
  type SandboxFailure,
  type SandboxLimits,
  type SandboxOutcome,
} from '../utils/sandbox.js';

/** Тип ошибки, когда инструмент существует, но не разрешён в режиме `code`. */
export const NOT_AVAILABLE = 'TOOL_NOT_AVAILABLE';

function schemaOf(entry: ToolEntry): unknown {
  try {
    const json = z.toJSONSchema(z.object(entry.schema as z.ZodRawShape), {
      io: 'input',
      // $schema в ответе — лишние 60 символов в каждом вызове help().
      unrepresentable: 'any',
    }) as Record<string, unknown>;
    delete json.$schema;
    return json;
  } catch (error) {
    return {
      note: 'Схему не удалось вывести автоматически — смотрите описание.',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function formatIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map(issue => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(аргумент)';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

export interface CodeApi extends SandboxApi {
  /** Инструменты, доступные из скрипта (read-only и, по умолчанию, без хоста). */
  allowed: readonly ToolEntry[];
}

export function createCodeApi(entries: readonly ToolEntry[]): CodeApi {
  const allowed = codeModeTools(entries);
  const byName = new Map(allowed.map(entry => [entry.name, entry]));
  const names = allowed.map(entry => entry.name);

  const index = () => {
    const groups: Record<string, string[]> = {};
    for (const group of TOOL_GROUPS as readonly ToolGroup[]) {
      const inGroup = allowed.filter(entry => entry.group === group).map(entry => entry.name);
      if (inGroup.length > 0) groups[group] = inGroup;
    }
    return {
      mode: 'code',
      sandbox: 'quickjs',
      tools_available: allowed.length,
      groups,
      // Существуют, но недоступны из песочницы: человек их не одобряет пошагово.
      write_only: entries.filter(entry => entry.safety === 'write').map(entry => entry.name),
      access: hostAccessAllowed() ? 'knowledge+host' : 'knowledge',
      ...(hostAccessAllowed()
        ? {}
        : {
            host_tools_disabled: entries
              .filter(entry => entry.safety === 'read' && entry.access === 'host')
              .map(entry => entry.name),
            host_hint:
              'Инструменты доступа к хосту (БД, файловая система, GitHub) выключены в режиме code: INSTANTCMS_MCP_CODE_ACCESS=host включает их.',
          }),
      next: 'instantcms.help("имя_инструмента") — описание и JSON Schema аргументов',
    };
  };

  const help = (name?: string | null): unknown => {
    if (!name) return index();
    const entry = byName.get(name);
    if (!entry) {
      const known = names.filter(candidate => candidate.includes(name.split('_')[0] ?? ''));
      return {
        error: 'UNKNOWN_TOOL',
        name,
        message: `Инструмента «${name}» нет в режиме code.`,
        similar: known.slice(0, 10),
        hint: 'instantcms.help() — полный список доступного',
      };
    }
    return {
      name: entry.name,
      group: entry.group,
      description: entry.description,
      args_schema: schemaOf(entry),
    };
  };

  const invoke = async (name: string, args: unknown) => {
    const entry = byName.get(name);
    if (!entry) {
      const exists = entries.some(candidate => candidate.name === name);
      if (exists) {
        return {
          ok: false as const,
          error: {
            code: NOT_AVAILABLE,
            message: `Инструмент «${name}» изменяет состояние и в режиме code недоступен. Он работает в режиме tools, где каждый вызов одобряется отдельно.`,
          },
        };
      }
      return {
        ok: false as const,
        error: {
          code: 'UNKNOWN_TOOL',
          message: `Нет инструмента «${name}». Список: instantcms.help()`,
        },
      };
    }

    const parsed = z.object(entry.schema as z.ZodRawShape).safeParse(args ?? {});
    if (!parsed.success) {
      return {
        ok: false as const,
        error: {
          code: 'INVALID_ARGUMENTS',
          message: `${name}: ${formatIssues(parsed.error.issues)}`,
        },
      };
    }

    const data = await entry.handler(parsed.data);
    return { ok: true as const, data };
  };

  const unavailable = entries.filter(entry => entry.safety === 'write').map(entry => entry.name);
  const hostRestricted = hostAccessAllowed()
    ? []
    : entries
        .filter(entry => entry.safety === 'read' && entry.access === 'host')
        .map(entry => entry.name);
  return { names, invoke, help, allowed, unavailable, hostRestricted };
}

export interface RunCodeOptions {
  limits?: Partial<SandboxLimits>;
}

export interface RunCodeResult {
  output: string;
  calls: SandboxCallRecord[];
  error?: SandboxFailure;
  timed_out: boolean;
  output_truncated: boolean;
  duration_ms: number;
  limits: SandboxLimits;
  hint?: string;
}

/** Прогоняет скрипт модели и упаковывает результат в ответ инструмента. */
export async function runCode(
  code: string,
  entries: readonly ToolEntry[],
  options: RunCodeOptions = {}
): Promise<RunCodeResult> {
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const api = createCodeApi(entries);
  const outcome: SandboxOutcome = await runSandboxScript(code, api, limits);

  const payload: RunCodeResult = {
    output: outcome.output,
    calls: outcome.calls,
    timed_out: outcome.timedOut,
    output_truncated: outcome.truncatedOutput,
    duration_ms: outcome.durationMs,
    limits,
  };
  if (outcome.error) {
    payload.error = outcome.error;
  } else if (outcome.output.trim() === '') {
    payload.hint =
      'Скрипт выполнился, но ничего не напечатал. Всё, что нужно увидеть, выводите через console.log(...).';
  }
  return payload;
}

/** Текст для описания `run_code`: группы, количество, лимиты, пример. */
export function describeCodeMode(entries: readonly ToolEntry[]): string {
  const allowed = codeModeTools(entries);
  const groups = TOOL_GROUPS.map(group => {
    const count = allowed.filter(entry => entry.group === group).length;
    return count > 0 ? `${group} ${count}` : null;
  }).filter((value): value is string => value !== null);

  return [
    `Режим code: исполняет JavaScript в изолированной песочнице (QuickJS, без fs/net/process) и даёт доступ к ${allowed.length} read-only инструментам InstantCMS как к функциям.`,
    `Группы: ${groups.join(', ')}.`,
    `Изоляция нужна, чтобы промежуточные ответы не попадали в контекст: перебирайте данные ВНУТРИ скрипта и печатайте только итог через console.log.`,
    `Справка: instantcms.help() — имена по группам; instantcms.help("имя") — описание и схема аргументов.`,
    `Изменяющие инструменты (SQL с allow_write) в этом режиме недоступны — они работают в режиме tools.`,
    `Лимиты: ${DEFAULT_LIMITS.timeoutMs} мс, ${DEFAULT_LIMITS.maxCalls} вызовов API, ${DEFAULT_LIMITS.maxOutputBytes} символов вывода. Переменные между вызовами run_code не сохраняются.`,
    `Пример: const hooks = await instantcms.list_hooks({ category: "content", brief: true }); console.log(hooks.hooks.filter(h => h.name.includes("review")).map(h => h.name).join("\\n"));`,
    `Сообщения об ошибках содержат имя/путь аргумента — исправляйте и запускайте снова.`,
  ].join(' ');
}
