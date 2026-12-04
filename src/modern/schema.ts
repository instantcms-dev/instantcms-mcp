import { z } from 'zod';

/**
 * JSON Schema инструмента для `tools/list` в modern-режиме.
 *
 * Registry-слой регистрирует raw zod-shape, поэтому схема собирается тем же
 * `z.object(shape)` и конвертируется штатным `z.toJSONSchema`. Невыразимые
 * конструкции не должны ломать список: в худшем случае инструмент объявляет
 * открытый объект, а валидация аргументов всё равно идёт через zod.
 */
export function toolInputSchema(shape: Record<string, unknown>): Record<string, unknown> {
  try {
    const json = z.toJSONSchema(z.object(shape as z.ZodRawShape), {
      io: 'input',
      unrepresentable: 'any',
    }) as Record<string, unknown>;
    delete json.$schema;
    if (typeof json.type !== 'string') json.type = 'object';
    return json;
  } catch {
    return { type: 'object', additionalProperties: true };
  }
}

export type ParsedArguments =
  { ok: true; value: Record<string, unknown> } | { ok: false; message: string };

/** Проверка аргументов вызова по тому же zod-shape. */
export function parseToolArguments(shape: Record<string, unknown>, args: unknown): ParsedArguments {
  try {
    const parsed = z.object(shape as z.ZodRawShape).safeParse(args ?? {});
    if (parsed.success) return { ok: true, value: parsed.data as Record<string, unknown> };
    const message = parsed.error.issues
      .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return { ok: false, message };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
