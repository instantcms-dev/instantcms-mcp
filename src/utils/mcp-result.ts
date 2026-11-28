/**
 * Формат ответов инструментов.
 *
 * Текст ответа уходит клиенту в контекст модели на КАЖДЫЙ вызов и остаётся в
 * истории диалога, поэтому по умолчанию он компактный: `JSON.stringify` без
 * отступов. Отступы `JSON.stringify(data, null, 2)` стоят +13…+58% размера
 * (замер на 1.8.0: `list_hooks` 23 720 симв. против 17 129), а `structuredContent`
 * дублирует те же данные объектом — клиент, читающий `content` (DSH читает
 * именно его), платит за pretty-print в каждом запросе.
 *
 * Для отладки и для клиентов, которым отступы нужны глазами:
 * `MCP_PRETTY_JSON=1`.
 */
const prettyJson = process.env.MCP_PRETTY_JSON === '1';

function serialize(data: Record<string, unknown>): string {
  return prettyJson ? JSON.stringify(data, null, 2) : JSON.stringify(data);
}

export function successResult(data: Record<string, unknown>, summary?: string) {
  return {
    content: [{ type: 'text' as const, text: summary ?? serialize(data) }],
    structuredContent: data,
  };
}

export function errorResult(code: string, message: string, details: Record<string, unknown> = {}) {
  const data = { code, message, ...details };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: serialize(data) }],
    structuredContent: data,
  };
}
