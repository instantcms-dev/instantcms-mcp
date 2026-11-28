/**
 * Дефолты «экономного» ответа.
 *
 * Замеры 1.9.0: `list_hooks` без `brief` — 17 119 симв. ≈ 5 035 токенов на
 * вызов, и это остаётся в истории диалога навсегда. Для навигации достаточно
 * имени/типа/категории, а полное описание хука доступно через
 * `get_hook_details` — поэтому обзорный режим включён по умолчанию.
 *
 * Кому нужны полные описания (свой скрипт, индексация, отладка):
 * `INSTANTCMS_MCP_BRIEF=full` возвращает прежнее поведение. Явный аргумент
 * `brief: false` в вызове тоже работает — переменная задаёт только дефолт.
 */
const FULL_VALUES = new Set(['full', 'off', '0', 'false', 'no']);

/** true — обзорный ответ по умолчанию (если аргумент не задан явно). */
export function briefByDefault(explicit?: boolean): boolean {
  if (typeof explicit === 'boolean') return explicit;
  const raw = (process.env.INSTANTCMS_MCP_BRIEF ?? '').trim().toLowerCase();
  return !FULL_VALUES.has(raw);
}
